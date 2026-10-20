// Popup : affiche l'état stocké par le service worker et lui délègue toutes
// les actions (connexion, déconnexion, actualisation, choix des projets).
// En mode serveur, l'état affiché est celui du serveur (copie serverState).

const STORAGE_KEYS = [
  'googleConnected',
  'googleAccount',
  'googleCalendars',
  'asanaAuth',
  'asanaAccount',
  'asanaProjects',
  // Lu uniquement pour savoir s'il est déjà enregistré ; jamais affiché.
  'asanaClientSecret',
  'syncedProjects',
  'autoAgendaMyProjects',
  'removeEventWhenUnscheduled',
  'addMeetToAsanaEvents',
  'fillActualTime',
  'appointmentsCalendarId',
  'excludedCalendars',
  'agendaFieldPending',
  'cacheRefreshedAt',
  'lastSync',
  'pairs',
  'errors',
  'serverState',
  'serverLive',
];

let configProblems = { google: null, asana: null };
// Serveur de synchronisation configuré ({ url }) ou null.
let serverInfo = null;
let hasAsanaSecret = false;
// Espaces de travail dont la création du champ est en cours.
const creatingWorkspaces = new Set();

async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error || 'Erreur inconnue.');
  return response.result;
}

// Un seul formateur (toLocaleString en recrée un à chaque appel).
const DATE_FORMAT = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short' });

function formatDate(value) {
  return DATE_FORMAT.format(new Date(value));
}

function renderConfigProblems() {
  const banner = document.getElementById('config-problems');
  const problems = [configProblems.google, configProblems.asana].filter(Boolean);
  banner.replaceChildren(...problems.map((problem) => {
    const item = document.createElement('li');
    item.textContent = problem;
    return item;
  }));
  banner.hidden = problems.length === 0;
}

// element : « google », « asana » ou « google-local » ; provider : service
// connecté par le serveur (mode serveur) ou null (connexion de cet ordinateur).
function renderAccount(element, { connected, label, problem, provider = null }) {
  const status = document.getElementById(`${element}-status`);
  const button = document.getElementById(`${element}-button`);
  const where = provider ? ' au serveur' : '';
  status.textContent = connected ? `Connecté${where}${label ? ` · ${label}` : ''}` : `Non connecté${where}`;
  status.classList.toggle('connected', connected);
  status.title = status.textContent;
  button.textContent = connected ? 'Déconnecter' : 'Connecter';
  button.className = connected ? 'secondary' : '';
  button.disabled = !connected && Boolean(problem);
  const service = element === 'asana' ? 'Asana' : 'Google';
  button.dataset.action = provider
    ? (connected ? 'serverDisconnect' : 'serverConnect')
    : `${connected ? 'disconnect' : 'connect'}${service}`;
  button.dataset.provider = provider || '';
}

// Copie de l'état du serveur : la dernière vue complète (serverState) avec ses
// parties vivantes les plus récentes (serverLive : heures, pause, notifications).
function serverStateOf(local) {
  const state = local.serverState;
  if (!state || state.ok === false) return state;
  const { at, ...live } = local.serverLive || {};
  return { ...state, at: at || state.at, view: { ...state.view, ...live } };
}

// Mode serveur : connexions, projets, agendas et liaisons du serveur ; les
// erreurs du serveur s'ajoutent à celles de l'extension.
// Clés que seul le serveur fait foi en mode serveur : absentes de sa vue
// (service non connecté au serveur), elles ne reprennent jamais la valeur de
// cet ordinateur.
const SERVER_OWNED_KEYS = [
  'googleConnected', 'googleAccount', 'googleCalendars', 'asanaAuth', 'asanaAccount', 'asanaProjects',
  'syncedProjects', 'autoAgendaMyProjects', 'removeEventWhenUnscheduled', 'excludedCalendars', 'agendaFieldPending', 'cacheRefreshedAt',
  'addMeetToAsanaEvents', 'fillActualTime', 'appointmentsCalendarId', 'lastSync', 'pairs',
];

function withServerView(local) {
  const view = serverStateOf(local)?.view || {};
  const serverErrors = (view.errors || []).map((entry) => ({
    ...entry,
    source: /\(serveur\)/.test(entry.source) ? entry.source : `${entry.source} (serveur)`,
  }));
  return {
    ...local,
    ...Object.fromEntries(SERVER_OWNED_KEYS.map((key) => [key, undefined])),
    ...view,
    asanaClientSecret: undefined,
    localGoogleConnected: local.googleConnected === true,
    localGoogleAccount: local.googleAccount,
    errors: [...(local.errors || []), ...serverErrors].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 20),
  };
}

function renderServer(local) {
  document.getElementById('server-form').hidden = Boolean(serverInfo);
  document.getElementById('server-active').hidden = !serverInfo;
  const badge = document.getElementById('server-badge');
  const status = document.getElementById('server-status');
  if (!serverInfo) {
    badge.textContent = 'non utilisé';
    return;
  }
  const state = serverStateOf(local);
  badge.textContent = state?.ok === false ? 'injoignable' : 'actif';
  const problems = Object.values(state?.view?.server?.problems || {}).filter(Boolean);
  const paused = state?.ok !== false && state?.view?.server?.paused === true;
  if (paused) problems.push('en pause : un ordinateur synchronise lui-même');
  document.getElementById('server-resume').hidden = !paused;
  // Abonnements aux notifications instantanées : vivants / voulus, par service.
  const notifications = state?.ok !== false && !paused ? state?.view?.server?.notifications : null;
  const counts = notifications && ['asana', 'google']
    .filter((service) => notifications[service]?.wanted > 0)
    .map((service) => `${service === 'asana' ? 'Asana' : 'Google'} ${notifications[service].live}/${notifications[service].wanted}`);
  status.textContent = [
    serverInfo.url,
    state?.ok === false ? `Serveur injoignable : ${state.error}` : state?.at ? `état reçu le ${formatDate(state.at)}` : 'connexion…',
    ...problems,
    ...(counts?.length ? [`notifications instantanées : ${counts.join(', ')}`] : []),
  ].join(' · ');
}

function renderAsanaSecret(data) {
  const block = document.getElementById('asana-secret');
  const input = document.getElementById('asana-secret-input');
  hasAsanaSecret = Boolean(data.asanaClientSecret);
  // En mode serveur, le secret Asana est sur le serveur.
  block.hidden = Boolean(serverInfo) || Boolean(data.asanaAuth) || Boolean(configProblems.asana);
  input.placeholder = hasAsanaSecret
    ? 'Enregistré · laisser vide pour le conserver'
    : 'Collez le secret client';
}

// Confirmation demandée avant de créer le champ « Agenda » dans un espace.
function renderAgendaPending(data) {
  const container = document.getElementById('agenda-pending');
  const pending = data.asanaAuth ? Object.entries(data.agendaFieldPending || {}) : [];
  container.replaceChildren(...pending.map(([workspaceGid, { workspaceName, optionNames }]) => {
    const notice = document.createElement('div');
    notice.className = 'notice';

    const text = document.createElement('p');
    text.textContent = optionNames.length
      ? `Le champ « Agenda » n’existe pas encore dans l’espace « ${workspaceName} ». Le créer avec ${optionNames.length} options (vos agendas modifiables) et l’ajouter aux projets cochés de cet espace ? Il sera visible par les membres de l’espace.`
      : `Le champ « Agenda » n’existe pas encore dans l’espace « ${workspaceName} ». Connectez Google Agenda pour le créer : ses options sont vos agendas.`;
    notice.append(text);

    if (optionNames.length) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Voir les options';
      const list = document.createElement('ul');
      list.append(...optionNames.map((name) => {
        const item = document.createElement('li');
        item.textContent = name;
        return item;
      }));
      details.append(summary, list);
      notice.append(details);
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.workspaceGid = workspaceGid;
    const creating = creatingWorkspaces.has(workspaceGid);
    button.textContent = creating ? 'Création…' : 'Créer le champ « Agenda »';
    button.disabled = creating || optionNames.length === 0;
    notice.append(button);
    return notice;
  }));
}

function renderProjects(data) {
  const container = document.getElementById('projects');
  const scrollTop = container.scrollTop;
  const projects = data.asanaProjects || [];
  const synced = new Set(data.syncedProjects || []);

  if (!data.asanaAuth) {
    const message = document.createElement('p');
    message.className = 'hint';
    message.textContent = 'Connectez Asana pour choisir les projets.';
    container.replaceChildren(message);
    return;
  }
  if (projects.length === 0) {
    const message = document.createElement('p');
    message.className = 'hint';
    message.textContent = 'Aucun projet en cache : cliquez sur « Actualiser ».';
    container.replaceChildren(message);
    return;
  }

  const groups = new Map();
  for (const project of projects) {
    if (!groups.has(project.workspaceGid)) {
      const fieldset = document.createElement('fieldset');
      const legend = document.createElement('legend');
      legend.textContent = project.workspaceName;
      fieldset.append(legend);
      groups.set(project.workspaceGid, fieldset);
    }
    const row = document.createElement('div');
    row.className = 'project-row';
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = project.gid;
    checkbox.checked = synced.has(project.gid);
    const name = document.createElement('span');
    name.className = 'project-name';
    name.textContent = project.name;
    name.title = project.name;
    label.append(checkbox, name);
    row.append(label);
    groups.get(project.workspaceGid).append(row);
  }
  container.replaceChildren(...groups.values());
  container.scrollTop = scrollTop;
}

// Agendas proposés dans la liste « Agenda » d'Asana (cases décochables).
function renderCalendars(data) {
  const container = document.getElementById('calendars');
  const calendars = data.googleConnected === true ? data.googleCalendars || [] : [];
  const excluded = new Set(data.excludedCalendars || []);
  const offered = calendars.filter((calendar) => !excluded.has(calendar.id)).length;
  document.getElementById('calendars-count').textContent = calendars.length ? `${offered} sur ${calendars.length}` : '';
  if (!calendars.length) {
    const message = document.createElement('p');
    message.className = 'hint';
    message.textContent = 'Connectez Google Agenda pour choisir les agendas.';
    container.replaceChildren(message);
    return;
  }
  const scrollTop = container.scrollTop;
  container.replaceChildren(...calendars.map((calendar) => {
    const label = document.createElement('label');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.value = calendar.id;
    checkbox.checked = !excluded.has(calendar.id);
    const name = document.createElement('span');
    name.className = 'project-name';
    name.textContent = calendar.name;
    name.title = calendar.name;
    label.append(checkbox, name);
    return label;
  }));
  container.scrollTop = scrollTop;
}

function renderCacheInfo(data) {
  const info = document.getElementById('cache-info');
  if (!data.cacheRefreshedAt) {
    info.textContent = 'Projets et agendas jamais actualisés.';
    return;
  }
  const parts = [];
  const plural = (count, singular, pluralForm) => `${count} ${count > 1 ? pluralForm : singular}`;
  if (data.asanaAuth) parts.push(plural((data.asanaProjects || []).length, 'projet', 'projets'));
  if (data.googleConnected) {
    parts.push(plural((data.googleCalendars || []).length, 'agenda modifiable', 'agendas modifiables'));
  }
  parts.push(`actualisé le ${formatDate(data.cacheRefreshedAt)}`);
  info.textContent = parts.join(' · ');
}

function renderLastSync(data) {
  const updates = data.lastSync?.updates || 0;
  const linked = Object.values(data.pairs || {}).filter((pair) => !pair.broken).length;
  document.getElementById('last-sync').textContent = data.lastSync?.at
    ? `Dernière synchronisation : ${formatDate(data.lastSync.at)} · ${updates} mise${updates > 1 ? 's' : ''} à jour · ${linked} élément${linked > 1 ? 's' : ''} lié${linked > 1 ? 's' : ''}`
    : 'Dernière synchronisation : jamais';

  const broken = Object.values(data.pairs || {})
    .filter((pair) => pair.broken)
    .sort((a, b) => b.broken.at.localeCompare(a.broken.at));
  document.getElementById('broken-block').hidden = broken.length === 0;
  document.getElementById('broken-pairs').replaceChildren(...broken.map((pair) => {
    const item = document.createElement('li');
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = formatDate(pair.broken.at);
    const message = document.createElement('span');
    message.className = 'message';
    message.textContent = pair.broken.message;
    item.append(meta, message);
    return item;
  }));
}

function renderErrors(data) {
  const list = document.getElementById('errors');
  const errors = data.errors || [];
  if (errors.length === 0) {
    const item = document.createElement('li');
    item.className = 'hint';
    item.textContent = 'Aucune erreur.';
    list.replaceChildren(item);
    return;
  }
  list.replaceChildren(...errors.map((entry) => {
    const item = document.createElement('li');
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = `${formatDate(entry.at)} · ${entry.source}`;
    const message = document.createElement('span');
    message.className = 'message';
    message.textContent = entry.message;
    item.append(meta, message);
    return item;
  }));
}

// R5 « Rendez-vous sans tâche » : lu une fois à l'ouverture (et après un
// changement d'agenda), jamais en boucle. null : pas encore lu.
let appointments = null;
const APPOINTMENT_DATE_TIME = new Intl.DateTimeFormat('fr-CA', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'America/Toronto' });
// Journée entière (AAAA-MM-JJ) : lue en UTC pour ne pas changer de jour.
const APPOINTMENT_DATE = new Intl.DateTimeFormat('fr-CA', { dateStyle: 'medium', timeZone: 'UTC' });

function formatAppointmentStart(start) {
  if (!start) return '';
  return /^\d{4}-\d{2}-\d{2}$/.test(start) ? APPOINTMENT_DATE.format(new Date(`${start}T00:00:00Z`)) : APPOINTMENT_DATE_TIME.format(new Date(start));
}

function hintItem(text) {
  const item = document.createElement('li');
  item.className = 'hint';
  item.textContent = text;
  return item;
}

function renderAppointments(data) {
  const select = document.getElementById('appointments-calendar');
  const calendars = data.googleConnected === true ? data.googleCalendars || [] : [];
  // Pendant une relecture : le choix affiché est gardé.
  const chosen = appointments ? appointments.calendarId || '' : select.value;
  select.replaceChildren(new Option('Par défaut (« Melanie travail »)', ''), ...calendars.map((calendar) => new Option(calendar.name, calendar.id)));
  select.value = calendars.some((calendar) => calendar.id === chosen) ? chosen : '';
  select.disabled = !calendars.length;
  const list = document.getElementById('appointments');
  if (!calendars.length) return list.replaceChildren(hintItem('Connectez Google Agenda pour voir les rendez-vous.'));
  if (!appointments) return list.replaceChildren(hintItem('Chargement…'));
  if (appointments.error) return list.replaceChildren(hintItem(`Liste indisponible : ${appointments.error}`));
  if (!appointments.calendarId) return list.replaceChildren(hintItem('Choisissez l’agenda des rendez-vous.'));
  if (!appointments.items.length) return list.replaceChildren(hintItem('Aucun rendez-vous sans tâche dans les 14 prochains jours.'));
  list.replaceChildren(...appointments.items.map((event) => {
    const item = document.createElement('li');
    const meta = document.createElement('span');
    meta.className = 'meta';
    meta.textContent = formatAppointmentStart(event.start);
    const title = document.createElement('span');
    title.className = 'message';
    title.textContent = event.summary || '(Sans titre)';
    item.append(meta, title);
    if (typeof event.htmlLink === 'string' && event.htmlLink.startsWith('https://calendar.google.com/')) {
      const link = document.createElement('a');
      link.href = event.htmlLink;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Ouvrir dans Google Agenda';
      item.append(link);
    }
    return item;
  }));
}

async function loadAppointments() {
  try {
    appointments = await send('getUnlinkedAppointments', {});
  } catch (error) {
    appointments = { error: error.message };
  }
  renderAppointments(serverInfo ? withServerView(stored) : stored);
}

// Clés dont dépend chaque partie de la popup : une mise à jour ne redessine
// que ce qui la concerne (sinon une liste ouverte se refermerait).
const PROJECT_KEYS = ['asanaAuth', 'asanaProjects', 'syncedProjects'];
const PENDING_KEYS = ['asanaAuth', 'agendaFieldPending'];
const CALENDAR_KEYS = ['googleConnected', 'googleCalendars', 'excludedCalendars'];

// Copie du stockage lue une fois à l'ouverture, puis tenue à jour par
// chrome.storage.onChanged : un rendu ne relit pas tout le stockage.
let stored = null;

// Mode serveur : parties de la vue du serveur dont dépendent les listes
// (projets, agendas, champ en attente), pour ne redessiner que celles qui ont
// changé quand une nouvelle copie de l'état arrive.
const VIEW_LIST_KEYS = [...new Set([...PROJECT_KEYS, ...PENDING_KEYS, ...CALENDAR_KEYS])];
let shownViewParts = null;

function changedViewKeys() {
  const view = stored?.serverState?.view || {};
  const parts = Object.fromEntries(VIEW_LIST_KEYS.map((key) => [key, JSON.stringify(view[key] ?? null)]));
  const changed = shownViewParts ? VIEW_LIST_KEYS.filter((key) => parts[key] !== shownViewParts[key]) : VIEW_LIST_KEYS;
  shownViewParts = parts;
  return changed;
}

async function render(changedKeys) {
  if (!stored) stored = await chrome.storage.local.get(STORAGE_KEYS);
  // Nouvelle copie de l'état du serveur : seules les listes qui ont changé
  // sont redessinées (une liste ouverte ne se referme pas pour rien).
  if (changedKeys?.includes('serverState')) changedKeys = [...changedKeys, ...changedViewKeys()];
  else if (serverInfo && !changedKeys) changedViewKeys();
  const touches = (keys) => !changedKeys || keys.some((key) => changedKeys.includes(key));
  const local = stored;
  const data = serverInfo ? withServerView(local) : local;
  renderConfigProblems();
  renderAccount('google', {
    connected: data.googleConnected === true,
    label: data.googleAccount?.email,
    problem: serverInfo ? null : configProblems.google,
    provider: serverInfo ? 'google' : null,
  });
  renderAccount('asana', {
    connected: Boolean(data.asanaAuth),
    label: data.asanaAccount?.name || data.asanaAccount?.email,
    problem: serverInfo ? null : configProblems.asana,
    provider: serverInfo ? 'asana' : null,
  });
  document.getElementById('google-local-row').hidden = !serverInfo;
  if (serverInfo) {
    renderAccount('google-local', {
      connected: data.localGoogleConnected,
      label: data.localGoogleAccount?.email,
      problem: configProblems.google,
    });
  }
  renderServer(local);
  renderAsanaSecret(data);
  document.getElementById('refresh-button').disabled = !data.asanaAuth && data.googleConnected !== true;
  const autoProjects = document.getElementById('auto-projects');
  autoProjects.checked = data.autoAgendaMyProjects !== false;
  autoProjects.disabled = !data.asanaAuth;
  document.getElementById('remove-unscheduled').checked = data.removeEventWhenUnscheduled === true;
  document.getElementById('add-meet').checked = data.addMeetToAsanaEvents === true;
  document.getElementById('fill-actual-time').checked = data.fillActualTime === true;
  if (touches(PENDING_KEYS)) renderAgendaPending(data);
  if (touches(PROJECT_KEYS)) renderProjects(data);
  if (touches(CALENDAR_KEYS)) renderCalendars(data);
  if (touches(CALENDAR_KEYS)) renderAppointments(data);
  renderCacheInfo(data);
  renderLastSync(data);
  renderErrors(data);
}

async function runAction(button, type, busyLabel, payload) {
  button.disabled = true;
  button.textContent = busyLabel;
  try {
    await send(type, payload);
    return true;
  } catch (error) {
    // Déjà journalisée par le service worker et affichée dans « Dernières erreurs ».
    return false;
  } finally {
    await render();
  }
}

for (const element of ['google', 'asana', 'google-local']) {
  const button = document.getElementById(`${element}-button`);
  button.addEventListener('click', async () => {
    const action = button.dataset.action;
    if (action === 'serverConnect' || action === 'serverDisconnect') {
      runAction(button, action, action === 'serverConnect' ? 'Ouverture…' : 'Déconnexion…', { provider: button.dataset.provider });
      return;
    }
    if (action !== 'connectAsana') {
      runAction(button, action, action.startsWith('connect') ? 'Connexion…' : 'Déconnexion…');
      return;
    }

    const secretInput = document.getElementById('asana-secret-input');
    const clientSecret = secretInput.value.trim();
    if (!clientSecret && !hasAsanaSecret) {
      secretInput.classList.add('invalid');
      secretInput.focus();
      return;
    }
    if (await runAction(button, action, 'Connexion…', { clientSecret })) secretInput.value = '';
  });
}

async function reloadConfig() {
  const config = await send('getConfig');
  configProblems = { google: config.google ?? null, asana: config.asana ?? null };
  serverInfo = config.server || null;
}

document.getElementById('server-save').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const error = document.getElementById('server-form-error');
  const url = document.getElementById('server-url').value;
  const key = document.getElementById('server-key');
  error.hidden = true;
  button.disabled = true;
  button.textContent = 'Vérification…';
  try {
    await send('setServerConfig', { url, key: key.value });
    key.value = '';
    await reloadConfig();
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = 'Utiliser ce serveur';
    await render();
  }
});

document.getElementById('server-resume').addEventListener('click', async (event) => {
  if (!window.confirm('Reprendre la synchronisation par le serveur ? Faites-le seulement si plus aucun ordinateur ne synchronise lui-même (sinon risque de doublons) : sur chacun, utilisez de nouveau le serveur.')) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await send('resumeServer');
  } finally {
    button.disabled = false;
    await render();
  }
});

document.getElementById('server-remove').addEventListener('click', async (event) => {
  if (!window.confirm('Ne plus utiliser le serveur ? Il est mis en pause et cet ordinateur reprend la synchronisation lui-même. Vous pourrez le réutiliser plus tard.')) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await send('removeServerConfig');
    await reloadConfig();
  } finally {
    button.disabled = false;
    await render();
  }
});

document.getElementById('asana-secret-input').addEventListener('input', (event) => {
  event.currentTarget.classList.remove('invalid');
});

document.getElementById('refresh-button').addEventListener('click', (event) => {
  runAction(event.currentTarget, 'refreshCache', 'Actualisation…');
});

document.getElementById('agenda-pending').addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-workspace-gid]');
  if (!button) return;
  const { workspaceGid } = button.dataset;
  creatingWorkspaces.add(workspaceGid);
  try {
    await runAction(button, 'createAgendaField', 'Création…', { workspaceGid });
  } finally {
    creatingWorkspaces.delete(workspaceGid);
    await render();
  }
});

// Listes de projets et d'agendas : un envoi à la fois, dans l'ordre des clics
// (en mode serveur, deux envois parallèles pourraient arriver dans le désordre).
let listQueue = Promise.resolve();

function sendInOrder(type, payload) {
  listQueue = listQueue.then(() => send(type, payload)).catch(() => render());
}

document.getElementById('calendars').addEventListener('change', (event) => {
  const boxes = [...document.querySelectorAll('#calendars input[type="checkbox"]')];
  // Au moins un agenda reste proposé dans Asana.
  if (!boxes.some((box) => box.checked)) {
    event.target.checked = true;
    return;
  }
  const calendarIds = boxes.filter((box) => !box.checked).map((box) => box.value);
  sendInOrder('setExcludedCalendars', { calendarIds });
});

document.getElementById('auto-projects').addEventListener('change', (event) => {
  send('setAutoAgendaProjects', { enabled: event.currentTarget.checked }).catch(() => render());
});

document.getElementById('remove-unscheduled').addEventListener('change', (event) => {
  send('setRemoveEventWhenUnscheduled', { enabled: event.currentTarget.checked }).catch(() => render());
});

document.getElementById('add-meet').addEventListener('change', (event) => {
  send('setAddMeetToAsanaEvents', { enabled: event.currentTarget.checked }).catch(() => render());
});

document.getElementById('fill-actual-time').addEventListener('change', (event) => {
  send('setFillActualTime', { enabled: event.currentTarget.checked }).catch(() => render());
});

document.getElementById('appointments-calendar').addEventListener('change', async (event) => {
  const calendarId = event.currentTarget.value || null;
  appointments = null;
  renderAppointments(serverInfo ? withServerView(stored) : stored);
  try {
    await send('setAppointmentsCalendar', { calendarId });
  } catch (error) {
    // Déjà journalisée ; la liste relue montre l'agenda gardé.
  }
  await loadAppointments();
});

document.getElementById('projects').addEventListener('change', () => {
  const projectGids = [...document.querySelectorAll('#projects input:checked')].map((input) => input.value);
  sendInOrder('setSyncedProjects', { projectGids });
});

function applyChanges(changes, keys) {
  for (const key of keys) {
    if ('newValue' in changes[key]) stored[key] = changes[key].newValue;
    else delete stored[key];
  }
}

// Changements reçus pendant la première lecture du stockage : appliqués
// ensuite, dans l'ordre (ils sont au moins aussi récents que la lecture).
let changesDuringFirstRead = [];
// Plusieurs écritures rapprochées (un passage de synchronisation) : un seul
// rendu, à l'image suivante.
let pendingKeys = null;

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const changedKeys = STORAGE_KEYS.filter((key) => key in changes);
  if (!changedKeys.length) return;
  if (stored) applyChanges(changes, changedKeys);
  else {
    changesDuringFirstRead?.push([changes, changedKeys]);
    return;
  }
  if (pendingKeys) {
    for (const key of changedKeys) pendingKeys.add(key);
    return;
  }
  pendingKeys = new Set(changedKeys);
  requestAnimationFrame(() => {
    const keys = [...pendingKeys];
    pendingKeys = null;
    render(keys);
  });
});

// Premier rendu dès la lecture du stockage, sans attendre le réveil du service
// worker (getConfig) : le mode serveur est déduit de serverConfig, puis
// confirmé par getConfig, qui redessine seulement si quelque chose diffère.
(async () => {
  let configDone = false;
  const config = reloadConfig()
    .catch((error) => {
      configProblems = { google: null, asana: `Service worker indisponible : ${error.message}` };
    })
    .finally(() => {
      configDone = true;
    });
  const { serverConfig, ...data } = await chrome.storage.local.get([...STORAGE_KEYS, 'serverConfig']);
  stored = data;
  for (const [changes, keys] of changesDuringFirstRead) applyChanges(changes, keys);
  changesDuringFirstRead = null;
  if (!configDone) serverInfo = serverConfig?.url ? { url: serverConfig.url } : null;
  const shownServer = JSON.stringify(serverInfo);
  const shownProblems = JSON.stringify(configProblems);
  await render();
  await config;
  // Mode serveur différent : tout est redessiné. Seul un problème de
  // configuration en plus : bandeau et boutons, sans reconstruire les listes
  // (un clic déjà fait dans une liste n'est pas annulé).
  if (JSON.stringify(serverInfo) !== shownServer) await render();
  else if (JSON.stringify(configProblems) !== shownProblems) await render([]);
  await loadAppointments();
})();
