// Notifications instantanées : le serveur s'abonne aux changements des projets
// Asana (webhooks) et des agendas Google (canaux « watch ») au lieu d'attendre
// le passage de chaque minute. Une notification ne transmet au moteur que ce
// qu'il faut relire (markProjectHot, markCalendarDirty) et demande un passage
// proche. La relecture régulière reste le filet de sécurité
// (subscriptionCadence) : toutes les 10 minutes quand tous les abonnements
// voulus fonctionnent, toutes les minutes sinon.
//
// Utilisé par le hub (hub.js) :
//   rememberPublicOrigin       requêtes /api (adresse publique du serveur) ;
//   handleAsanaWebhook         POST /webhooks/asana ;
//   handleGoogleNotification   POST /webhooks/google ;
//   subscriptionCadence        avant chaque passage (globalThis.syncSettings) ;
//   reconcileSubscriptions     après chaque passage, avec les appels restants ;
//   subscriptionStatus         état affiché (abonnements voulus / vivants).
//
// Stockage du Durable Object :
//   server:publicOrigin    adresse publique (le passage planifié ne voit que hub.internal)
//   server:asanaHooks      { [projectGid | 't' + gid de sous-tâche]: { state: 'creating' | 'active', nonce, origin, since,
//                            secret?, gid?, lastSeenAt?, checkedAt? } }
//   server:googleChannels  { [channelId]: { state: 'creating' | 'active' | 'stopping', calendarId,
//                            token, origin, since, expiration, resourceId?, confirmedAt?, stoppingSince? } }
//   server:subscriptionRetries  { asana: { [projectGid]: { count, at } }, google: { [calendarId]: … } }
// « nonce » : jeton aléatoire placé dans l'adresse de chaque webhook Asana. La
// poignée de main n'est acceptée que pour la création en cours, et un webhook
// inconnu ou remplacé reçoit 410 : Asana le supprime alors de lui-même.

import { chrome } from './shim.js';
import {
  asanaRequest, googleRequest, logError, markCalendarDirty, markProjectHot, markTaskSuspect, randomUrlSafeString,
} from '../dist/engine.js';

const ORIGIN_KEY = 'server:publicOrigin';
const ASANA_HOOKS_KEY = 'server:asanaHooks';
const GOOGLE_CHANNELS_KEY = 'server:googleChannels';
const RETRIES_KEY = 'server:subscriptionRetries';

// Relecture des projets et agendas calmes (sync.js, self.syncSettings).
const NOTIFIED_POLL_MS = 10 * 60 * 1000;
const FALLBACK_POLL_MS = 60 * 1000;

// Asana envoie une pulsation toutes les 8 heures : sans nouvelles depuis 9
// heures, un webhook est suspect (relecture à la minute, et vérification au
// plus une fois par heure).
const ASANA_SILENCE_MS = 9 * 60 * 60 * 1000;
const ASANA_CHECK_INTERVAL_MS = 60 * 60 * 1000;
// Chaque création attend la poignée de main d'Asana : 10 au plus par passage.
const MAX_ASANA_CREATIONS_PER_PASS = 10;
const ASANA_TASK_FILTERS = ['changed', 'added', 'removed', 'deleted', 'undeleted']
  .map((action) => ({ resource_type: 'task', action }));
// Signe de vie d'un webhook écrit au plus une fois par minute.
const ASANA_SEEN_WRITE_MS = 60 * 1000;
// Lot d'événements accepté (Asana envoie des événements compacts).
const MAX_BODY_BYTES = 4 * 1024 * 1024;
// Tâche supprimée, retirée d'un projet ou ajoutée à un autre : vérifiée tout
// de suite si elle est liée (markTaskSuspect), sans attendre la vérification complète.
const SUSPECT_TASK_ACTIONS = new Set(['deleted', 'removed', 'added', 'undeleted']);

// Canaux Google : demandés pour 7 jours, remplacés moins de 24 heures avant
// leur fin (Google ne les prolonge pas).
const GOOGLE_CHANNEL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const GOOGLE_RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;
// Canal à arrêter dont Google n'a jamais donné l'identifiant de ressource
// (création coupée en route) : oublié après ce délai, il s'éteindra seul.
const GOOGLE_STOP_WAIT_MS = 10 * 60 * 1000;

// Création en cours (poignée de main, réponse de Google) : abandonnée au-delà.
const CREATION_TIMEOUT_MS = 2 * 60 * 1000;
// Échec : nouvel essai après 5 min, 10 min, 20 min… puis toutes les 6 heures.
const RETRY_BASE_MS = 5 * 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
// Même réserve que le moteur (sync.js) avant la limite d'appels d'un traitement.
const BUDGET_RESERVE = 8;

const FAILURE_ACTIONS = {
  create: 'Abonnement impossible',
  check: 'Vérification de l’abonnement impossible',
  remove: 'Retrait de l’abonnement impossible',
  stop: 'Arrêt de l’ancien canal impossible',
};

// --- Outils ---------------------------------------------------------------------------

function text(message, status) {
  return new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
}

function received() {
  return new Response(null, { status: 200 });
}

// Enregistrement propre à l'objet (jamais une propriété héritée comme « constructor »).
function own(records, key) {
  return typeof key === 'string' && Object.hasOwn(records, key) ? records[key] : null;
}

// Comparaison à durée constante (jetons, secrets, signatures).
function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Erreur durable (déjà supprimé, accès refusé…) : réessayer ne servirait à rien.
function isPermanentError(error) {
  return [400, 402, 403, 404, 410].includes(error.status);
}

// Limite d'appels du traitement en cours (shim.js) : on garde la réserve.
function budgetExhausted() {
  return typeof globalThis.syncBudgetLeft === 'function' && globalThis.syncBudgetLeft() < BUDGET_RESERVE;
}

// Modification d'un groupe d'enregistrements relu juste avant, sans attente
// réseau entre lecture et écriture (le Durable Object ne traite alors aucune
// autre requête) : une notification arrivée pendant un appel n'est jamais
// écrasée. change() renvoie false quand il n'y a rien à écrire.
async function updateRecords(storage, key, change) {
  const records = (await storage.get(key)) || {};
  if (change(records) !== false) await storage.put(key, records);
}

// --- Adresse publique -----------------------------------------------------------------

// Vue sur les requêtes de l'extension : le passage planifié ne reçoit qu'une
// adresse interne, inutilisable par Asana et Google (HTTPS obligatoire).
export async function rememberPublicOrigin(storage, url) {
  if (url.protocol !== 'https:' || url.hostname === 'hub.internal') return;
  if ((await storage.get(ORIGIN_KEY)) !== url.origin) await storage.put(ORIGIN_KEY, url.origin);
}

// --- Ressources à suivre ----------------------------------------------------------------

// Les mêmes que le cycle de sync.js : projets cochés, projets des paires
// actives et des tâches qui attendent une échéance ; agendas des paires actives.
async function wantedResources() {
  const data = await chrome.storage.local.get([
    'asanaAuth', 'asanaBlockedUntil', 'googleConnected', 'syncedProjects', 'pairs', 'taskCalendarChoices',
  ]);
  const active = Object.values(data.pairs || {}).filter((pair) => !pair.broken);
  const pairs = data.pairs || {};
  const projects = [
    ...(data.syncedProjects || []),
    ...active.map((pair) => pair.projectGid),
    ...Object.values(data.taskCalendarChoices || {}).map((choice) => choice?.projectGid),
  ];
  const wanted = {
    asanaConnected: Boolean(data.asanaAuth),
    asanaBlocked: Date.now() < (data.asanaBlockedUntil || 0),
    googleConnected: data.googleConnected === true,
    projects: new Set(projects.filter((gid) => typeof gid === 'string' && /^\d+$/.test(gid))),
    calendars: new Set(active.map((pair) => pair.calendarId).filter((id) => typeof id === 'string' && id)),
  };
  wanted.asanaKeys = asanaResources(wanted, pairs);
  return wanted;
}

// Abonnements Asana voulus : un par projet suivi, et un par sous-tâche liée
// hors de tout projet (aucune notification de projet ne la couvre ; une
// sous-tâche ajoutée au projet de sa tâche parente, D5, est couverte par celui-ci).
// Clé d'une sous-tâche : « t » suivi de son gid.
const SUBTASK_PREFIX = 't';

function asanaResources(wanted, pairs) {
  const keys = new Set(wanted.projects);
  for (const [taskGid, pair] of Object.entries(pairs || {})) {
    if (!pair.broken && pair.parentGid && !pair.projectGid && /^\d+$/.test(taskGid)) keys.add(SUBTASK_PREFIX + taskGid);
  }
  return keys;
}

function resourceOf(key) {
  return key.startsWith(SUBTASK_PREFIX) ? { gid: key.slice(1), subtask: true } : { gid: key, subtask: false };
}

// --- État et cadence --------------------------------------------------------------------

function asanaHookLive(hook, origin, now) {
  return hook?.state === 'active' && hook.origin === origin && now - (hook.lastSeenAt || 0) < ASANA_SILENCE_MS;
}

// Google n'envoie pas de pulsation : un canal a donné signe de vie quand son
// message « sync » de départ (ou une notification) est arrivé.
function googleChannelLive(channel, origin, now) {
  return channel.state === 'active' && channel.origin === origin && channel.expiration > now && Boolean(channel.confirmedAt);
}

// Canal à remplacer moins de 24 heures avant sa fin, ou passé la moitié de sa
// durée si Google l'a accordé pour moins longtemps (jamais un canal par passage).
function googleChannelNeedsRenewal(channel, now) {
  return channel.expiration - now <= Math.min(GOOGLE_RENEW_BEFORE_MS, (channel.expiration - channel.since) / 2);
}

// Abonnements voulus et abonnements vivants, par service.
export async function subscriptionStatus(storage) {
  const now = Date.now();
  const wanted = await wantedResources();
  const origin = (await storage.get(ORIGIN_KEY)) || null;
  const hooks = (await storage.get(ASANA_HOOKS_KEY)) || {};
  const channels = Object.values((await storage.get(GOOGLE_CHANNELS_KEY)) || {});
  const projects = [...wanted.asanaKeys];
  const calendars = [...wanted.calendars];
  const calendarLive = (id) => channels.some((channel) => channel.calendarId === id && googleChannelLive(channel, origin, now));
  return {
    origin,
    asana: { wanted: projects.length, live: projects.filter((gid) => asanaHookLive(own(hooks, gid), origin, now)).length },
    google: { wanted: calendars.length, live: calendars.filter(calendarLive).length },
  };
}

// Cadences à appliquer (globalThis.syncSettings) : espacées pour un service
// dont tous les abonnements voulus sont actifs et vivants.
// Sans notifications, beaucoup de projets : au plus environ un projet relu par
// seconde (la limite d'Asana est de 150 requêtes par minute sur l'offre
// gratuite), sinon le serveur serait bloqué par Asana et ne pourrait même plus
// créer les abonnements qui le soulagent.
const PROJECT_POLL_SPACING_MS = 1000;

export async function subscriptionCadence(storage) {
  const { asana, google } = await subscriptionStatus(storage);
  const unnotifiedProjects = Math.max(0, asana.wanted - asana.live);
  return {
    quietProjectPollMs: asana.live === asana.wanted
      ? NOTIFIED_POLL_MS
      : Math.max(FALLBACK_POLL_MS, Math.min(NOTIFIED_POLL_MS, unnotifiedProjects * PROJECT_POLL_SPACING_MS)),
    quietCalendarPollMs: google.live === google.wanted ? NOTIFIED_POLL_MS : FALLBACK_POLL_MS,
  };
}

// --- Notifications Asana ----------------------------------------------------------------

function asanaTarget(origin, key, nonce) {
  const { gid, subtask } = resourceOf(key);
  return `${origin}/webhooks/asana?${subtask ? 'task' : 'project'}=${gid}&hook=${nonce}`;
}

// X-Hook-Signature : HMAC-SHA256 (hexadécimal) du corps brut, avec le secret
// reçu à la poignée de main.
async function validAsanaSignature(secret, body, signature) {
  if (!signature) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, body));
  const expected = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return sameSecret(expected, signature.trim().toLowerCase());
}

// Événements du lot, ou null si le corps est illisible (traité comme une activité).
function asanaEvents(body) {
  try {
    const events = JSON.parse(new TextDecoder().decode(body))?.events;
    return Array.isArray(events) ? events : null;
  } catch {
    return null;
  }
}

// Poignée de main : acceptée seulement pendant une création lancée par ce
// serveur (jeton « hook » de l'adresse) ; le secret sert ensuite à vérifier
// chaque notification.
async function asanaHandshake(storage, projectGid, hook, secret) {
  if (hook?.state !== 'creating' || Date.now() - hook.since > CREATION_TIMEOUT_MS) {
    return text('Poignée de main inattendue.', 403);
  }
  if (!/^[\w+/=-]{16,512}$/.test(secret)) return text('Secret invalide.', 400);
  let stored = false;
  await updateRecords(storage, ASANA_HOOKS_KEY, (hooks) => {
    const current = own(hooks, projectGid);
    if (current?.nonce !== hook.nonce) return false;
    current.secret = secret;
    stored = true;
  });
  if (!stored) return text('Poignée de main inattendue.', 403);
  return new Response(null, { status: 200, headers: { 'X-Hook-Secret': secret } });
}

// Signe de vie (pulsation ou événements).
async function noteAsanaActivity(storage, projectGid, hook) {
  if (Date.now() - (hook.lastSeenAt || 0) < ASANA_SEEN_WRITE_MS) return;
  await updateRecords(storage, ASANA_HOOKS_KEY, (hooks) => {
    const current = own(hooks, projectGid);
    if (current?.nonce !== hook.nonce) return false;
    current.lastSeenAt = Date.now();
  });
}

// POST /webhooks/asana?project=…&hook=… : poignée de main, pulsation (lot
// vide) ou lot d'événements d'un projet. Réponse immédiate : le projet est
// relu au passage demandé (onActivity).
export async function handleAsanaWebhook(request, url, storage, { onActivity } = {}) {
  if (request.method !== 'POST') return text('Méthode non autorisée.', 405);
  // Abonnement d'un projet (?project=) ou d'une sous-tâche liée (?task=).
  const taskParam = url.searchParams.get('task');
  const gid = (taskParam ?? url.searchParams.get('project')) || '';
  const projectGid = taskParam !== null ? SUBTASK_PREFIX + gid : gid;
  const nonce = url.searchParams.get('hook') || '';
  const stored = /^\d+$/.test(gid) ? own((await storage.get(ASANA_HOOKS_KEY)) || {}, projectGid) : null;
  const hook = stored && sameSecret(nonce, stored.nonce) ? stored : null;

  const handshakeSecret = request.headers.get('X-Hook-Secret');
  if (handshakeSecret !== null) return asanaHandshake(storage, projectGid, hook, handshakeSecret);

  // Webhook inconnu, remplacé ou retiré : 410 demande à Asana de le supprimer.
  if (!hook?.secret) return text('Abonnement inconnu.', 410);
  if (Number(request.headers.get('Content-Length')) > MAX_BODY_BYTES) return text('Notification trop volumineuse.', 413);
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > MAX_BODY_BYTES) return text('Notification trop volumineuse.', 413);
  if (!(await validAsanaSignature(hook.secret, body, request.headers.get('X-Hook-Signature')))) {
    return text('Signature refusée.', 401);
  }

  await noteAsanaActivity(storage, projectGid, hook);
  const events = asanaEvents(body);
  // Pulsation (lot vide) : seulement un signe de vie.
  if (events === null || events.length) {
    // Sous-tâche : vérifiée au passage suivant ; projet : relu.
    if (taskParam !== null) markTaskSuspect(gid);
    else markProjectHot(projectGid);
    for (const event of events || []) {
      if (event?.resource?.resource_type === 'task' && SUSPECT_TASK_ACTIONS.has(event.action)) markTaskSuspect(event.resource.gid);
    }
    await onActivity?.();
  }
  return received();
}

// --- Notifications Google ---------------------------------------------------------------

// POST /webhooks/google : aucun corps, seulement le canal (X-Goog-Channel-ID),
// son jeton et l'état (« sync » au départ du canal, « exists » à chaque
// changement). Réponse immédiate : l'agenda est relu au passage demandé.
export async function handleGoogleNotification(request, storage, { onActivity } = {}) {
  if (request.method !== 'POST') return text('Méthode non autorisée.', 405);
  const channelId = request.headers.get('X-Goog-Channel-ID') || '';
  const channel = own((await storage.get(GOOGLE_CHANNELS_KEY)) || {}, channelId);
  // Canal inconnu (ancien canal déjà oublié, requête étrangère) : rien à faire.
  // Pas d'arrêt d'ici : une requête non vérifiable ne déclenche aucun appel.
  if (!channel) return received();
  if (!sameSecret(request.headers.get('X-Goog-Channel-Token') || '', channel.token)) return text('Jeton refusé.', 401);

  const resourceId = request.headers.get('X-Goog-Resource-ID') || null;
  if (!channel.confirmedAt || (!channel.resourceId && resourceId)) {
    await updateRecords(storage, GOOGLE_CHANNELS_KEY, (channels) => {
      const current = own(channels, channelId);
      if (!current) return false;
      current.confirmedAt ||= Date.now();
      // Utile pour arrêter un canal dont la création a été coupée en route.
      current.resourceId ||= resourceId;
    });
  }
  if (request.headers.get('X-Goog-Resource-State') !== 'sync') {
    markCalendarDirty(channel.calendarId);
    await onActivity?.();
  }
  return received();
}

// --- Réconciliation ---------------------------------------------------------------------

// Appelée après chaque passage du hub : crée les abonnements manquants, retire
// ceux qui ne servent plus, vérifie les webhooks silencieux et renouvelle les
// canaux. Seulement avec les appels restants : à la limite, la suite au
// passage suivant. Une seule réconciliation à la fois.
let reconcileInFlight = null;

export function reconcileSubscriptions(storage) {
  if (!reconcileInFlight) {
    reconcileInFlight = reconcile(storage).finally(() => {
      reconcileInFlight = null;
    });
  }
  return reconcileInFlight;
}

async function reconcile(storage) {
  // En pause (un ordinateur synchronise lui-même) : rien à créer ni à modifier.
  if (await storage.get('server:paused')) return;
  // Adresse publique encore inconnue (aucune requête de l'extension depuis la
  // mise en service) : rien à créer.
  const origin = await storage.get(ORIGIN_KEY);
  if (!origin) return;
  const retries = (await storage.get(RETRIES_KEY)) || {};
  const pass = {
    origin,
    wanted: await wantedResources(),
    retries: { asana: retries.asana || {}, google: retries.google || {} },
    calls: 0,
    stopped: false,
    failures: [],
  };
  const before = JSON.stringify(pass.retries);
  await reconcileAsana(storage, pass);
  await reconcileGoogle(storage, pass);
  await saveRetries(storage, pass, before);
  await reportFailures(pass.failures);
  // Arrêtée par la limite d'appels ou de créations après avoir avancé : la
  // suite tout de suite (sinon au passage suivant).
  if (pass.stopped && pass.calls > 0) globalThis.requestSyncContinuation?.();
}

// Appel réseau possible sans entamer la réserve.
function canCall(pass) {
  if (!budgetExhausted()) return true;
  pass.stopped = true;
  return false;
}

function retryDue(pass, service, id) {
  const entry = own(pass.retries[service], id);
  return !entry || Date.now() >= entry.at;
}

// Création ou vérification en échec : nouvel essai de plus en plus espacé.
function delayRetry(pass, service, id) {
  const count = (own(pass.retries[service], id)?.count || 0) + 1;
  pass.retries[service][id] = { count, at: Date.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (count - 1)) };
}

// Les essais en attente de ressources qui ne sont plus suivies sont oubliés.
async function saveRetries(storage, pass, before) {
  for (const id of Object.keys(pass.retries.asana)) if (!pass.wanted.asanaKeys.has(id)) delete pass.retries.asana[id];
  for (const id of Object.keys(pass.retries.google)) if (!pass.wanted.calendars.has(id)) delete pass.retries.google[id];
  if (JSON.stringify(pass.retries) !== before) await storage.put(RETRIES_KEY, pass.retries);
}

// Échecs du passage, regroupés : sans abonnement, la synchronisation continue
// (relecture à la minute), inutile d'encombrer le journal de la popup.
async function reportFailures(failures) {
  if (!failures.length) return;
  const { asanaProjects = [], googleCalendars = [] } = await chrome.storage.local.get(['asanaProjects', 'googleCalendars']);
  const subject = ({ service, id }) => (service === 'asana'
    ? (resourceOf(id).subtask ? `sous-tâche Asana ${resourceOf(id).gid}` : `projet Asana « ${asanaProjects.find((project) => project.gid === id)?.name || id} »`)
    : `agenda « ${googleCalendars.find((calendar) => calendar.id === id)?.name || id} »`);
  const groups = new Map();
  for (const failure of failures) {
    const key = `${failure.service} ${failure.action} ${failure.message}`;
    groups.set(key, [...(groups.get(key) || []), failure]);
  }
  for (const [first, ...others] of groups.values()) {
    const who = others.length ? `${subject(first)} et ${others.length} autre(s)` : subject(first);
    const reason = first.message.replace(/\.$/, '');
    await logError('Notifications instantanées', `${FAILURE_ACTIONS[first.action]} (${who}) : ${reason} — la synchronisation continue, nouvel essai plus tard.`);
  }
}

// --- Réconciliation Asana ---------------------------------------------------------------

async function reconcileAsana(storage, pass) {
  const { origin, wanted } = pass;
  const hooks = (await storage.get(ASANA_HOOKS_KEY)) || {};
  if (!wanted.asanaConnected) {
    // Asana déconnecté : abonnements oubliés ; s'ils existent encore, Asana
    // les supprimera à leur prochaine notification (réponse 410).
    if (Object.keys(hooks).length) await storage.delete(ASANA_HOOKS_KEY);
    return;
  }
  // Limite de requêtes Asana atteinte : plus tard.
  if (wanted.asanaBlocked) return;

  // 1. À retirer : projet plus suivi, adresse du serveur changée, création
  //    interrompue (redémarrage du serveur pendant la poignée de main).
  for (const [projectGid, hook] of Object.entries(hooks)) {
    const keep = hook.state === 'creating'
      ? Date.now() - hook.since <= CREATION_TIMEOUT_MS
      : wanted.asanaKeys.has(projectGid) && hook.origin === origin;
    if (keep) continue;
    if (hook.gid) {
      if (!canCall(pass)) return;
      pass.calls++;
    }
    try {
      await removeAsanaHook(storage, projectGid, hook);
    } catch (error) {
      pass.failures.push({ service: 'asana', id: projectGid, action: 'remove', message: error.message });
    }
  }

  // 2. Silencieux depuis plus de 9 heures (aucune pulsation) : toujours là ?
  for (const [projectGid, hook] of Object.entries(hooks)) {
    if (hook.state !== 'active' || !wanted.asanaKeys.has(projectGid) || hook.origin !== origin) continue;
    if (asanaHookLive(hook, origin, Date.now()) || Date.now() - (hook.checkedAt || 0) < ASANA_CHECK_INTERVAL_MS) continue;
    if (!retryDue(pass, 'asana', projectGid)) continue;
    if (!canCall(pass)) return;
    pass.calls++;
    try {
      await checkAsanaHook(storage, projectGid, hook);
      delete pass.retries.asana[projectGid];
    } catch (error) {
      delayRetry(pass, 'asana', projectGid);
      pass.failures.push({ service: 'asana', id: projectGid, action: 'check', message: error.message });
    }
  }

  // 3. Projets sans webhook : créés.
  const current = (await storage.get(ASANA_HOOKS_KEY)) || {};
  let created = 0;
  for (const projectGid of wanted.asanaKeys) {
    if (own(current, projectGid) || !retryDue(pass, 'asana', projectGid)) continue;
    if (created >= MAX_ASANA_CREATIONS_PER_PASS) {
      pass.stopped = true;
      return;
    }
    if (!canCall(pass)) return;
    created++;
    pass.calls++;
    try {
      await createAsanaHook(storage, origin, projectGid);
      delete pass.retries.asana[projectGid];
    } catch (error) {
      delayRetry(pass, 'asana', projectGid);
      pass.failures.push({ service: 'asana', id: projectGid, action: 'create', message: error.message });
    }
  }
}

// Création : Asana envoie la poignée de main (X-Hook-Secret) pendant la
// requête ; handleAsanaWebhook garde le secret si le jeton de l'adresse est
// celui de la création en cours.
async function createAsanaHook(storage, origin, projectGid) {
  const nonce = randomUrlSafeString(18);
  await updateRecords(storage, ASANA_HOOKS_KEY, (hooks) => {
    hooks[projectGid] = { state: 'creating', nonce, origin, since: Date.now() };
  });
  let webhook;
  try {
    webhook = await asanaRequest('POST', '/webhooks', {
      body: { resource: resourceOf(projectGid).gid, target: asanaTarget(origin, projectGid, nonce), filters: ASANA_TASK_FILTERS },
    });
  } catch (error) {
    // Refusée, ou coupée en route : si elle a abouti malgré tout, ce webhook
    // inconnu recevra 410 et Asana le supprimera.
    await forgetAsanaHook(storage, projectGid, nonce);
    throw error;
  }
  let ready = false;
  await updateRecords(storage, ASANA_HOOKS_KEY, (hooks) => {
    const hook = own(hooks, projectGid);
    if (hook?.nonce !== nonce || !hook.secret || !webhook?.gid) return false;
    const now = Date.now();
    Object.assign(hook, { state: 'active', gid: webhook.gid, lastSeenAt: now, checkedAt: now });
    ready = true;
  });
  if (!ready) {
    // Sans secret, ses notifications seraient invérifiables : oublié (410).
    await forgetAsanaHook(storage, projectGid, nonce);
    throw new Error('poignée de main d’Asana non reçue');
  }
}

async function forgetAsanaHook(storage, projectGid, nonce) {
  await updateRecords(storage, ASANA_HOOKS_KEY, (hooks) => {
    if (own(hooks, projectGid)?.nonce !== nonce) return false;
    delete hooks[projectGid];
  });
}

// Retrait d'un de nos webhooks (un abonnement, pas une donnée de la personne).
async function deleteRemoteAsanaHook(webhookGid) {
  try {
    await asanaRequest('DELETE', `/webhooks/${encodeURIComponent(webhookGid)}`);
  } catch (error) {
    // Déjà supprimé, ou refus durable : oublié quand même (s'il existe encore,
    // sa prochaine notification recevra 410).
    if (!isPermanentError(error)) throw error;
  }
}

async function removeAsanaHook(storage, projectGid, hook) {
  if (hook.gid) await deleteRemoteAsanaHook(hook.gid);
  await forgetAsanaHook(storage, projectGid, hook.nonce);
}

// Webhook silencieux : Asana supprime un webhook après 24 heures d'échecs et
// garde l'heure du dernier envoi réussi ou raté. Disparu, désactivé ou en
// échec : oublié (et supprimé chez Asana s'il existe encore), puis recréé
// dans la foulée (étape 3).
async function checkAsanaHook(storage, projectGid, hook) {
  let remote = null;
  try {
    remote = await asanaRequest('GET', `/webhooks/${encodeURIComponent(hook.gid)}`, {
      query: { opt_fields: 'active,last_success_at,last_failure_at' },
    });
  } catch (error) {
    if (error.status !== 404) throw error;
  }
  const failing = Boolean(remote?.last_failure_at) && !(Date.parse(remote.last_success_at) > Date.parse(remote.last_failure_at));
  if (remote?.active && !failing) {
    await updateRecords(storage, ASANA_HOOKS_KEY, (hooks) => {
      const current = own(hooks, projectGid);
      if (current?.nonce !== hook.nonce) return false;
      current.checkedAt = Date.now();
    });
    return;
  }
  if (remote) await deleteRemoteAsanaHook(hook.gid);
  await forgetAsanaHook(storage, projectGid, hook.nonce);
}

// --- Réconciliation Google --------------------------------------------------------------

async function reconcileGoogle(storage, pass) {
  const { origin, wanted } = pass;
  if (!wanted.googleConnected) {
    // Google déconnecté : canaux oubliés, ils s'éteindront à leur expiration.
    if (await storage.get(GOOGLE_CHANNELS_KEY)) await storage.delete(GOOGLE_CHANNELS_KEY);
    return;
  }
  // 1. Tri, sans appel réseau.
  await updateRecords(storage, GOOGLE_CHANNELS_KEY, (channels) => sortGoogleChannels(channels, pass));

  // 2. Agendas sans canal valable, ou dont le canal expire dans moins de 24
  //    heures : nouveau canal, puis arrêt de l'ancien (étape 3).
  for (const calendarId of wanted.calendars) {
    const channels = Object.values((await storage.get(GOOGLE_CHANNELS_KEY)) || {}).filter((channel) => channel.calendarId === calendarId);
    const covered = channels.some((channel) => channel.state === 'creating'
      || (channel.state === 'active' && !googleChannelNeedsRenewal(channel, Date.now())));
    if (covered || !retryDue(pass, 'google', calendarId)) continue;
    if (!canCall(pass)) return;
    pass.calls++;
    try {
      await createGoogleChannel(storage, origin, calendarId);
      delete pass.retries.google[calendarId];
    } catch (error) {
      delayRetry(pass, 'google', calendarId);
      pass.failures.push({ service: 'google', id: calendarId, action: 'create', message: error.message });
    }
  }

  // 3. Canaux remplacés ou devenus inutiles : arrêtés.
  for (const [channelId, channel] of Object.entries((await storage.get(GOOGLE_CHANNELS_KEY)) || {})) {
    if (channel.state !== 'stopping' || !channel.resourceId) continue;
    if (!canCall(pass)) return;
    pass.calls++;
    try {
      await stopGoogleChannel(storage, channelId, channel);
    } catch (error) {
      pass.failures.push({ service: 'google', id: channel.calendarId, action: 'stop', message: error.message });
    }
  }
}

// Canaux expirés oubliés ; à arrêter : agenda plus suivi, adresse du serveur
// changée, création interrompue (Google a peut-être créé le canal). Renvoie
// false si rien n'a changé.
function sortGoogleChannels(channels, { origin, wanted }) {
  const now = Date.now();
  let changed = false;
  for (const [channelId, channel] of Object.entries(channels)) {
    const forgotten = !(channel.expiration > now)
      || (channel.state === 'stopping' && !channel.resourceId && now - channel.stoppingSince > GOOGLE_STOP_WAIT_MS);
    const toStop = channel.state === 'creating'
      ? now - channel.since > CREATION_TIMEOUT_MS
      : channel.state === 'active' && (!wanted.calendars.has(channel.calendarId) || channel.origin !== origin);
    if (forgotten) delete channels[channelId];
    else if (toStop) Object.assign(channel, { state: 'stopping', stoppingSince: now });
    changed ||= forgotten || toStop;
  }
  return changed;
}

// Nouveau canal, enregistré avant l'appel pour reconnaître le message « sync »
// que Google peut envoyer avant même de répondre.
async function createGoogleChannel(storage, origin, calendarId) {
  const channelId = crypto.randomUUID();
  const token = randomUrlSafeString(32);
  const expiration = Date.now() + GOOGLE_CHANNEL_TTL_MS;
  await updateRecords(storage, GOOGLE_CHANNELS_KEY, (channels) => {
    channels[channelId] = { state: 'creating', calendarId, token, origin, since: Date.now(), expiration };
  });
  let channel;
  try {
    channel = await googleRequest('POST', `/calendars/${encodeURIComponent(calendarId)}/events/watch`, {
      body: { id: channelId, type: 'web_hook', address: `${origin}/webhooks/google`, token, expiration },
    });
  } catch (error) {
    // Refus de Google (4xx) : rien n'a été créé. Sinon (réseau, 5xx), le canal
    // existe peut-être : arrêté dès qu'une notification en donne l'identifiant.
    const refused = error.status >= 400 && error.status < 500;
    await updateRecords(storage, GOOGLE_CHANNELS_KEY, (channels) => {
      const record = own(channels, channelId);
      if (!record) return false;
      if (refused) delete channels[channelId];
      else Object.assign(record, { state: 'stopping', stoppingSince: Date.now() });
    });
    throw error;
  }
  await updateRecords(storage, GOOGLE_CHANNELS_KEY, (channels) => {
    const now = Date.now();
    // Renouvellement : l'ancien canal de l'agenda est arrêté ensuite.
    for (const other of Object.values(channels)) {
      if (other.calendarId === calendarId && other.state === 'active') Object.assign(other, { state: 'stopping', stoppingSince: now });
    }
    const record = own(channels, channelId) || { since: now };
    channels[channelId] = {
      ...record,
      state: 'active',
      calendarId,
      token,
      origin,
      resourceId: channel?.resourceId || record.resourceId || null,
      expiration: Number(channel?.expiration) || expiration,
    };
  });
}

async function stopGoogleChannel(storage, channelId, channel) {
  try {
    await googleRequest('POST', '/channels/stop', { body: { id: channelId, resourceId: channel.resourceId } });
  } catch (error) {
    // Déjà arrêté ou expiré, ou refus durable : oublié, il s'éteindra seul.
    if (!isPermanentError(error)) throw error;
  }
  await updateRecords(storage, GOOGLE_CHANNELS_KEY, (channels) => {
    if (!own(channels, channelId)) return false;
    delete channels[channelId];
  });
}
