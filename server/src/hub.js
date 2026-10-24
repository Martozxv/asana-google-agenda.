// Durable Object unique (« main ») qui porte toute la synchronisation : un seul
// exemplaire, donc jamais deux traitements de la même liaison en même temps,
// même avec plusieurs ordinateurs. Le moteur est celui de l'extension
// (dist/engine.js, assemblé par build.mjs à partir de background/*.js).

import { bindHub, chrome, configProblems, resetBudget } from './shim.js';
import * as engine from '../dist/engine.js';
import { createOAuthTicket, disconnectServer, finishOAuth, htmlPage, startOAuth } from './oauth.js';
import {
  handleAsanaWebhook, handleGoogleNotification, reconcileSubscriptions, rememberPublicOrigin, sameSecret, subscriptionCadence,
  subscriptionStatus,
} from './webhooks.js';

// Offre gratuite de Cloudflare : 50 appels réseau par traitement ; on garde une marge.
const DEFAULT_SUBREQUEST_BUDGET = 45;
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const CONTINUATION_DELAY_MS = 2000;
const FOLLOW_UP_DELAY_MS = 1500;
const ACTIVITY_DELAY_MS = 500;
const PAUSED_MESSAGE = 'Serveur en pause : un ordinateur synchronise lui-même. Cliquez sur « Reprendre » dans la popup '
  + '(si plus aucun ordinateur ne synchronise seul) ou sur « Ne plus utiliser le serveur ».';

// Cadences du moteur sur le serveur (voir sync.js) : projets et agendas
// calmes relus une fois par minute, toutes les 10 minutes quand les
// notifications instantanées fonctionnent (subscriptionCadence, à chaque passage,
// qui règle aussi la durée « chaude » d'un projet signalé).
globalThis.syncSettings = { quietProjectPollMs: 60 * 1000, quietCalendarPollMs: 60 * 1000 };

// État renvoyé à l'extension (copie pour la popup) : jamais les jetons.
const STATE_KEYS = [
  'googleConnected', 'googleAccount', 'googleCalendars', 'asanaAuth', 'asanaAccount', 'asanaProjects',
  'asanaProjectsRefreshedAt', 'syncedProjects', 'excludedProjects', 'autoAgendaMyProjects', 'removeEventWhenUnscheduled', 'excludedCalendars',
  'addMeetToAsanaEvents', 'fillActualTime', 'appointmentsCalendarId', 'agendaFieldPending', 'cacheRefreshedAt', 'lastSync', 'pairs', 'errors',
];

// Parties de l'état qui changent à chaque passage (heures, état du serveur) :
// renvoyées seules quand le reste n'a pas changé (GET /api/state?version=…).
const LIVE_KEYS = ['cacheRefreshedAt', 'asanaProjectsRefreshedAt', 'lastSync', 'server'];

// Données de l'extension reprises au premier branchement (voir importLocalState).
const IMPORT_OBJECT_KEYS = [
  'pairs', 'taskCalendarChoices', 'dueReminders', 'pendingEventCreations', 'agendaFields', 'seriesLinks', 'pendingTaskMoves', 'removedPairs',
];
const IMPORT_LIST_KEYS = ['syncedProjects', 'excludedProjects'];
// Données recopiées sur l'ordinateur qui cesse d'utiliser le serveur (voir exportState).
// Réglages booléens de la popup (repris s'ils n'existent pas encore sur le serveur).
const IMPORT_FLAG_KEYS = ['autoAgendaMyProjects', 'removeEventWhenUnscheduled', 'addMeetToAsanaEvents', 'fillActualTime'];
const EXPORT_KEYS = [...IMPORT_OBJECT_KEYS, ...IMPORT_LIST_KEYS, 'excludedCalendars', ...IMPORT_FLAG_KEYS, 'appointmentsCalendarId'];

// Actions de simple lecture : permises en pause, sans passage de synchronisation après elles.
const READ_ONLY_ACTIONS = new Set(['getEventLink', 'getAsanaTaskCalendar', 'getParentTasks', 'getPickerOptions', 'getUnlinkedAppointments', 'asanaViewing', 'refreshLists']);
// Signaux d'activité des pages : un passage dans une alarme (avec sa propre
// limite d'appels), et plusieurs signaux rapprochés n'en font qu'un.
const ACTIVITY_ACTIONS = new Set(['calendarActivity', 'asanaActivity']);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pick(object, keys) {
  const picked = {};
  for (const key of keys) if (object[key] !== undefined) picked[key] = object[key];
  return picked;
}

// Empreinte de l'état sans ses parties vivantes : l'extension ne recopie la
// vue complète (projets, sections, agendas, liaisons, erreurs) que si elle change.
async function viewVersion(view) {
  const stable = { ...view };
  for (const key of LIVE_KEYS) delete stable[key];
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(stable)));
  return [...new Uint8Array(digest).slice(0, 12)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export class SyncHub {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.storage = state.storage;
    this.budget = Number(env.SUBREQUEST_BUDGET) || DEFAULT_SUBREQUEST_BUDGET;
    // Traitements en cours : ils partagent une même limite d'appels (prudent).
    this.active = 0;
    // Travail lancé sans attendre par une action (inBackground, actions.js).
    this.background = new Set();
    globalThis.trackBackground = (promise) => this.background.add(promise);
    bindHub(state.storage, env, { onContinuation: () => this.scheduleSoon(CONTINUATION_DELAY_MS) });
  }

  // Chaque traitement (requête, alarme) repart avec sa limite d'appels. Le
  // travail qu'il a lancé sans attendre compte avec lui jusqu'à sa fin.
  async run(task) {
    if (this.active === 0) resetBudget(this.budget);
    this.active++;
    try {
      return await task();
    } finally {
      const pending = [...this.background];
      this.background.clear();
      if (pending.length) Promise.allSettled(pending).finally(() => { this.active--; });
      else this.active--;
    }
  }

  async fetch(request) {
    return this.run(async () => {
      const url = new URL(request.url);
      try {
        if (url.pathname === '/internal/tick') {
          await this.tick();
          return new Response('ok');
        }
        // Notifications instantanées d'Asana et de Google (webhooks.js) :
        // réponse immédiate, puis passage proche comme pour un signal
        // d'activité (rien en pause).
        const notified = {
          onActivity: async () => {
            if (!(await this.storage.get('server:paused'))) await this.scheduleSoon(ACTIVITY_DELAY_MS);
          },
        };
        if (url.pathname === '/webhooks/asana') return await handleAsanaWebhook(request, url, this.storage, notified);
        if (url.pathname === '/webhooks/google') return await handleGoogleNotification(request, this.storage, notified);
        const oauth = url.pathname.match(/^\/oauth\/(google|asana)\/(start|callback)$/);
        if (oauth && request.method === 'GET') return await this.oauth(oauth[1], oauth[2], url);
        if (url.pathname.startsWith('/api/')) return await this.api(request, url);
        return new Response('Introuvable', { status: 404 });
      } catch (error) {
        await engine.logError('Serveur', error);
        return json({ ok: false, error: error.message }, 500);
      }
    });
  }

  async alarm() {
    await this.run(() => this.tick());
  }

  async scheduleSoon(delayMs) {
    const at = Date.now() + delayMs;
    const current = await this.storage.getAlarm();
    if (!current || current > at) await this.storage.setAlarm(at);
  }

  // Passage régulier (toutes les minutes, et après une notification ou une
  // action) : agendas, projets et champ « Agenda » toutes les 5 minutes, puis
  // synchronisation.
  async tick() {
    // En pause (un ordinateur a repris la synchronisation lui-même) : rien à
    // faire, pour ne jamais synchroniser à deux.
    if (await this.storage.get('server:paused')) return;
    try {
      // Relecture de secours : espacée quand les notifications instantanées
      // fonctionnent (webhooks.js), à la minute sinon.
      globalThis.syncSettings = await subscriptionCadence(this.storage);
      // Abonnements incomplets (beaucoup de projets suivis) : leur création
      // passe d'abord, au plus 10 par passage, sinon la synchronisation
      // prendrait tous les appels du passage et ils ne seraient jamais créés.
      const status = await subscriptionStatus(this.storage);
      if (status.origin && (status.asana.live < status.asana.wanted || status.google.live < status.google.wanted)) {
        await this.reconcileNow();
      }
      const lastRefresh = (await this.storage.get('server:lastRefreshAt')) || 0;
      if (Date.now() - lastRefresh > REFRESH_INTERVAL_MS) {
        await this.storage.put('server:lastRefreshAt', Date.now());
        await engine.refreshAll();
      }
      // Pause posée pendant la relecture des listes : pas de synchronisation.
      if (await this.storage.get('server:paused')) return;
      await engine.runSyncCycle();
    } catch (error) {
      await engine.logError('Serveur', error);
    }
    // Abonnements aux notifications : après la synchronisation, avec les
    // appels restants.
    await this.reconcileNow();
    await this.storage.put('server:lastTickAt', Date.now());
  }

  async reconcileNow() {
    try {
      await reconcileSubscriptions(this.storage);
    } catch (error) {
      await engine.logError('Notifications instantanées', error);
    }
  }

  // --- Connexion Google / Asana du serveur ---------------------------------------

  async oauth(provider, step, url) {
    const problem = configProblems()[provider];
    if (problem) return htmlPage('Serveur incomplet', problem, 500);
    if (step === 'start') return startOAuth(this.storage, this.env, url.origin, provider, url.searchParams.get('ticket'));
    return finishOAuth(this.storage, this.env, url.origin, provider, url, async () => {
      // Projets, agendas et synchronisation dès la connexion.
      await this.storage.put('server:lastRefreshAt', 0);
      await this.scheduleSoon(FOLLOW_UP_DELAY_MS);
    });
  }

  // --- API de l'extension ---------------------------------------------------------

  authorized(request) {
    const key = this.env.API_KEY;
    if (typeof key !== 'string' || key.length < 16) return false;
    const header = request.headers.get('Authorization') || '';
    return sameSecret(header, `Bearer ${key}`);
  }

  async api(request, url) {
    if (!this.authorized(request)) return json({ ok: false, error: 'Clé du serveur refusée.' }, 401);
    // Adresse publique du serveur, pour les abonnements aux notifications (le
    // passage planifié ne reçoit qu'une adresse interne).
    await rememberPublicOrigin(this.storage, url);
    if (request.method === 'GET' && url.pathname === '/api/state') {
      const view = await this.view();
      const version = await viewVersion(view);
      if (url.searchParams.get('version') === version) {
        return json({ ok: true, result: { unchanged: true, version, live: pick(view, LIVE_KEYS) } });
      }
      return json({ ok: true, result: { ...view, version } });
    }
    if (request.method === 'POST' && url.pathname === '/api/action') {
      const message = await request.json().catch(() => null);
      if (!isPlainObject(message) || typeof message.type !== 'string' || typeof message.scope !== 'string') {
        return json({ ok: false, error: 'Requête invalide.' }, 400);
      }
      try {
        const result = await this.action(message, url.origin);
        return json({ ok: true, result: result ?? null });
      } catch (error) {
        await engine.logError('Serveur', error);
        return json({ ok: false, error: error.message }, 400);
      }
    }
    return json({ ok: false, error: 'Introuvable.' }, 404);
  }

  async action(message, origin) {
    const { scope, type } = message;
    if (scope === 'server') {
      if (type === 'oauthTicket') return createOAuthTicket(this.storage, origin, message.provider);
      if (type === 'serverDisconnect') {
        if (message.provider !== 'google' && message.provider !== 'asana') throw new Error('Service inconnu.');
        return disconnectServer(message.provider);
      }
      if (type === 'importLocalState') return this.importLocalState(message.state);
      if (type === 'exportState') return chrome.storage.local.get(EXPORT_KEYS);
      if (type === 'setPaused') {
        await this.storage.put('server:paused', message.paused === true);
        // Pause : on attend la fin du passage en cours (verrou des paires), sinon
        // il pourrait encore créer une liaison après l'export de l'état.
        if (message.paused === true) await engine.withPairsLock(() => {});
        else await this.scheduleSoon(FOLLOW_UP_DELAY_MS);
        return { paused: message.paused === true };
      }
      throw new Error('Action inconnue.');
    }
    const actions = Object.hasOwn(engine.sharedActions, scope) ? engine.sharedActions[scope] : null;
    const action = actions && Object.hasOwn(actions, type) ? actions[type] : null;
    if (!action) throw new Error('Action inconnue.');
    // En pause, rien ne doit faire synchroniser le serveur (un ordinateur le fait).
    const paused = Boolean(await this.storage.get('server:paused'));
    if (ACTIVITY_ACTIONS.has(type)) {
      if (paused) return null;
      if (type === 'asanaActivity' && /^\d{1,30}$/.test(message.projectGid ?? '')) engine.markProjectHot(message.projectGid);
      // Activité dans Google Agenda : tous les agendas qui ont des paires sont
      // relus au passage (sans canal Google, sinon jusqu'à la relecture calme).
      if (type === 'calendarActivity') engine.markAllCalendarsDirty();
      await this.scheduleSoon(ACTIVITY_DELAY_MS);
      return null;
    }
    if (paused && !READ_ONLY_ACTIONS.has(type)) throw new Error(PAUSED_MESSAGE);
    const result = await action.run(message);
    // Les actions lancent parfois un travail en arrière-plan : un passage suit.
    if (!READ_ONLY_ACTIONS.has(type)) await this.scheduleSoon(FOLLOW_UP_DELAY_MS);
    return result;
  }

  async view() {
    const data = await chrome.storage.local.get(STATE_KEYS);
    const pairs = {};
    for (const [taskGid, pair] of Object.entries(data.pairs || {})) pairs[taskGid] = { name: pair.name, broken: pair.broken };
    return {
      ...data,
      asanaAuth: data.asanaAuth ? { server: true } : undefined,
      // Heure de lecture des sections : interne au serveur (elle changerait la
      // version de l'état à chaque relecture, sans rien changer pour l'extension).
      asanaProjects: data.asanaProjects?.map(({ sectionsAt, ...project }) => project),
      pairs,
      server: {
        lastTickAt: (await this.storage.get('server:lastTickAt')) || null,
        paused: Boolean(await this.storage.get('server:paused')),
        problems: configProblems(),
        notifications: await subscriptionStatus(this.storage),
      },
    };
  }

  // Liaisons et réglages de l'extension repris au premier branchement : ceux du
  // serveur priment en cas de doublon (plusieurs ordinateurs).
  async importLocalState(state) {
    if (!isPlainObject(state)) throw new Error('État local invalide.');
    const current = await chrome.storage.local.get(EXPORT_KEYS);
    const update = {};
    for (const key of IMPORT_OBJECT_KEYS) {
      if (isPlainObject(state[key])) update[key] = { ...state[key], ...(current[key] || {}) };
    }
    for (const key of IMPORT_LIST_KEYS) {
      if (Array.isArray(state[key])) {
        update[key] = [...new Set([...(current[key] || []), ...state[key].filter((gid) => typeof gid === 'string')])];
      }
    }
    // Projet décoché sur cet ordinateur : pas réactivé par l'union avec le serveur.
    if (update.syncedProjects && Array.isArray(state.excludedProjects)) {
      update.syncedProjects = update.syncedProjects.filter((gid) => !state.excludedProjects.includes(gid));
    }
    if (current.excludedCalendars === undefined && Array.isArray(state.excludedCalendars)) {
      update.excludedCalendars = state.excludedCalendars.filter((id) => typeof id === 'string');
    }
    for (const key of IMPORT_FLAG_KEYS) {
      if (current[key] === undefined && typeof state[key] === 'boolean') update[key] = state[key];
    }
    if (current.appointmentsCalendarId === undefined && typeof state.appointmentsCalendarId === 'string') {
      update.appointmentsCalendarId = state.appointmentsCalendarId;
    }
    await chrome.storage.local.set(update);
    await this.scheduleSoon(FOLLOW_UP_DELAY_MS);
    return { imported: Object.keys(update) };
  }
}
