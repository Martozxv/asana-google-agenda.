// Mode serveur (facultatif). Quand un serveur de synchronisation est configuré
// dans la popup, il synchronise seul, même Chrome fermé, et il est le seul à
// enregistrer les liaisons (aucun doublon entre plusieurs ordinateurs).
// L'extension garde la détection dans les pages Google Agenda et Asana et lui
// transmet les actions. Sans serveur, tout se fait ici comme avant (secours).
//
// Stockage (chrome.storage.local, cet ordinateur seulement) :
//   serverConfig        { url, key }             adresse et clé du serveur
//   serverState         { ok, at, error, view }  copie de l'état du serveur pour la popup
//   serverLive          { at, ...LIVE_KEYS }     ses parties vivantes, relues à chaque fois
//   serverStateVersion  empreinte de la vue copiée (le serveur ne la renvoie que si elle change)

// Données locales envoyées au serveur au premier branchement : il reprend les
// liaisons et réglages existants (les siens priment en cas de doublon).
const LOCAL_STATE_KEYS = [
  'pairs', 'taskCalendarChoices', 'dueReminders', 'pendingEventCreations', 'agendaFields', 'seriesLinks', 'pendingTaskMoves', 'removedPairs',
  'syncedProjects', 'excludedProjects', 'excludedCalendars', 'autoAgendaMyProjects', 'removeEventWhenUnscheduled',
  'addMeetToAsanaEvents', 'fillActualTime', 'appointmentsCalendarId',
];

// Retour au mode local : données du serveur recopiées ici (voir mergeServerState).
// Travaux en attente : l'état du serveur remplace celui, ancien, de cet ordinateur.
const SERVER_REPLACED_KEYS = ['pendingEventCreations', 'pendingTaskMoves'];
// Liaisons et mémoires : réunies, celles du serveur priment.
const SERVER_MERGED_KEYS = ['pairs', 'taskCalendarChoices', 'dueReminders', 'agendaFields', 'seriesLinks', 'removedPairs'];
// Réglages : ceux du serveur sont les plus récents (la popup les lui envoyait).
const SERVER_SETTING_KEYS = [
  'syncedProjects', 'excludedProjects', 'excludedCalendars', 'autoAgendaMyProjects', 'removeEventWhenUnscheduled',
  'addMeetToAsanaEvents', 'fillActualTime', 'appointmentsCalendarId',
];

let serverModeActive = false;

async function loadServerMode() {
  const { serverConfig } = await chrome.storage.local.get('serverConfig');
  serverModeActive = Boolean(serverConfig?.url && serverConfig?.key);
  return serverModeActive;
}

function normalizeServerUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch (error) {
    throw new Error('Adresse du serveur invalide.');
  }
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new Error('L’adresse du serveur doit commencer par https://');
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

async function serverRequestWith(config, path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`${config.url}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.key}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (error) {
    throw new Error(`Serveur injoignable : ${error.message}`);
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401) throw new Error('Clé du serveur refusée.');
  if (!response.ok || data?.ok === false) throw new Error(data?.error || `Serveur ${response.status}`);
  return data?.result;
}

async function serverRequest(path, options) {
  const { serverConfig } = await chrome.storage.local.get('serverConfig');
  if (!serverConfig?.url) throw new Error('Serveur non configuré.');
  return serverRequestWith(serverConfig, path, options);
}

// Parties de l'état du serveur qui changent à chaque passage (heures, pause,
// notifications) : petites, réécrites à chaque relecture.
const SERVER_LIVE_KEYS = ['cacheRefreshedAt', 'asanaProjectsRefreshedAt', 'lastSync', 'server'];

function liveOf(view, at) {
  const live = { at };
  for (const key of SERVER_LIVE_KEYS) if (view?.[key] !== undefined) live[key] = view[key];
  return live;
}

// Copie de l'état du serveur (connexions, projets, agendas, liaisons, erreurs)
// lue par la popup et par la liste « Projet Asana ». La vue complète n'est
// recopiée que si elle a changé ; sinon seules ses parties vivantes.
async function pullServerState() {
  const at = new Date().toISOString();
  try {
    const { serverStateVersion } = await chrome.storage.local.get('serverStateVersion');
    const query = serverStateVersion ? `?version=${encodeURIComponent(serverStateVersion)}` : '';
    const result = await serverRequest(`/api/state${query}`);
    if (result?.unchanged === true && serverStateVersion && result.version === serverStateVersion) {
      await chrome.storage.local.set({ serverLive: liveOf(result.live, at) });
      return;
    }
    const { version, ...view } = result || {};
    // Agendas recopiés aussi à part : la détection de l'événement enregistré
    // (calendar-tasks.js) les lit ici, sinon un agenda créé après le branchement est ignoré.
    await chrome.storage.local.set({
      serverState: { ok: true, at, view },
      serverLive: liveOf(view, at),
      ...(Array.isArray(view.googleCalendars) && view.googleCalendars.length ? { googleCalendars: view.googleCalendars } : {}),
    });
    if (typeof version === 'string') await chrome.storage.local.set({ serverStateVersion: version });
    else await chrome.storage.local.remove('serverStateVersion');
  } catch (error) {
    const { serverState = {} } = await chrome.storage.local.get('serverState');
    await chrome.storage.local.set({ serverState: { ...serverState, ok: false, at, error: error.message } });
    // De nouveau joignable : copie complète (l'état repasse « actif »).
    await chrome.storage.local.remove('serverStateVersion');
  }
}

let pullTimer = null;

function schedulePull(delayMs = 1500) {
  clearTimeout(pullTimer);
  pullTimer = setTimeout(() => {
    pullServerState().catch(() => {});
  }, delayMs);
}

async function forwardAction(scope, message) {
  const result = await serverRequest('/api/action', { method: 'POST', body: { ...message, scope } });
  schedulePull();
  return result;
}

async function enableServerMode(url, key) {
  const config = { url: normalizeServerUrl(url), key: String(key || '').trim() };
  if (config.key.length < 16) throw new Error('Clé du serveur trop courte (16 caractères au moins).');
  // Vérifie l'adresse et la clé avant de les garder.
  await serverRequestWith(config, '/api/state');
  const localState = await chrome.storage.local.get(LOCAL_STATE_KEYS);
  await serverRequestWith(config, '/api/action', {
    method: 'POST',
    body: { scope: 'server', type: 'importLocalState', state: localState },
  });
  // Le serveur reprend la synchronisation (s'il était en pause).
  await serverRequestWith(config, '/api/action', { method: 'POST', body: { scope: 'server', type: 'setPaused', paused: false } });
  await chrome.storage.local.set({ serverConfig: config });
  await chrome.storage.local.remove('serverStateVersion');
  serverModeActive = true;
  await pullServerState();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function mergeServerState(state) {
  if (!isPlainObject(state)) throw new Error('réponse invalide');
  const local = await chrome.storage.local.get(SERVER_MERGED_KEYS);
  const update = {};
  for (const key of SERVER_REPLACED_KEYS) {
    if (isPlainObject(state[key])) update[key] = state[key];
  }
  for (const key of SERVER_MERGED_KEYS) {
    if (isPlainObject(state[key])) update[key] = { ...(local[key] || {}), ...state[key] };
  }
  for (const key of SERVER_SETTING_KEYS) {
    if (state[key] !== undefined) update[key] = state[key];
  }
  await chrome.storage.local.set(update);
}

// Cet ordinateur reprend la synchronisation : le serveur est mis en pause, pour
// ne jamais synchroniser à deux (risque de doublons), puis ses liaisons et
// réglages sont recopiés ici (après la pause : ils ne changent plus).
async function disableServerMode() {
  try {
    await serverRequest('/api/action', { method: 'POST', body: { scope: 'server', type: 'setPaused', paused: true } });
  } catch (error) {
    await logError('Serveur', `Mise en pause du serveur impossible (${error.message}) : arrêtez-le depuis Cloudflare pour éviter une double synchronisation.`);
  }
  try {
    await mergeServerState(await serverRequest('/api/action', { method: 'POST', body: { scope: 'server', type: 'exportState' } }));
  } catch (error) {
    await logError('Serveur', `Liaisons du serveur non recopiées sur cet ordinateur (${error.message}). Pour les récupérer : `
      + 'réutilisez le serveur, puis cliquez de nouveau sur « Ne plus utiliser le serveur ».');
  }
  await chrome.storage.local.remove(['serverConfig', 'serverState', 'serverLive', 'serverStateVersion']);
  serverModeActive = false;
}

// « Reprendre » : le serveur synchronise de nouveau (à faire seulement si plus
// aucun ordinateur ne synchronise lui-même).
async function resumeServer() {
  await forwardAction('server', { type: 'setPaused', paused: false });
  await pullServerState();
}

// Connexion Google ou Asana du serveur : page de connexion du serveur ouverte
// dans un onglet (lien à usage unique, sur l'adresse configurée seulement).
async function openServerOAuth(provider) {
  const { serverConfig } = await chrome.storage.local.get('serverConfig');
  const { url } = await forwardAction('server', { type: 'oauthTicket', provider });
  if (!serverConfig?.url || new URL(url).origin !== new URL(serverConfig.url).origin) {
    throw new Error('Lien de connexion refusé : il ne vient pas du serveur configuré.');
  }
  await chrome.tabs.create({ url });
}
