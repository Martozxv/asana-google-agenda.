// Champ personnalisé Asana « Agenda » (choix unique) : création après
// confirmation dans la popup, options synchronisées avec les agendas Google
// modifiables, ajout aux projets cochés.
//
// Stockage (chrome.storage.local) :
//   agendaFields       { [workspaceGid]: { fieldGid, workspaceName, optionToCalendar: { [optionGid]: calendarId } } }
//   agendaFieldPending { [workspaceGid]: { workspaceName, optionNames } } : champ absent, création à confirmer

const AGENDA_FIELD_NAME = 'Agenda';
const AGENDA_FIELD_OPT_FIELDS = 'name,resource_subtype,enum_options.name,enum_options.enabled';

function isAgendaFieldName(name) {
  return (name || '').trim().toLowerCase() === AGENDA_FIELD_NAME.toLowerCase();
}

// Une option par agenda ; un nom porté par plusieurs agendas est complété par l'ID.
function desiredAgendaOptions(calendars) {
  const counts = {};
  for (const calendar of calendars) counts[calendar.name] = (counts[calendar.name] || 0) + 1;
  return calendars.map((calendar) => ({
    calendarId: calendar.id,
    name: counts[calendar.name] > 1 ? `${calendar.name} (${calendar.id})` : calendar.name,
  }));
}

// Agendas proposés dans la liste « Agenda » : tous les agendas modifiables,
// sauf ceux décochés dans la popup (leur option est désactivée, jamais supprimée).
// Sans liste d'agendas fiable (Google déconnecté), on ne touche à aucune
// option : une liste vide désactiverait tout.
async function agendaCalendars() {
  const { googleConnected, googleCalendars, excludedCalendars = [] } =
    await chrome.storage.local.get(['googleConnected', 'googleCalendars', 'excludedCalendars']);
  if (googleConnected !== true || !googleCalendars?.length) return null;
  const offered = googleCalendars.filter((calendar) => !excludedCalendars.includes(calendar.id));
  return offered.length ? offered : null;
}

async function syncedProjectsByWorkspace() {
  const { syncedProjects = [], asanaProjects = [] } = await chrome.storage.local.get(['syncedProjects', 'asanaProjects']);
  const synced = new Set(syncedProjects);
  const groups = new Map();
  for (const project of asanaProjects) {
    if (!synced.has(project.gid)) continue;
    if (!groups.has(project.workspaceGid)) {
      groups.set(project.workspaceGid, { workspaceName: project.workspaceName, projects: [] });
    }
    groups.get(project.workspaceGid).projects.push(project);
  }
  return groups;
}

async function saveAgendaField(workspaceGid, entry) {
  const { agendaFields = {} } = await chrome.storage.local.get('agendaFields');
  if (entry) agendaFields[workspaceGid] = entry;
  else delete agendaFields[workspaceGid];
  await chrome.storage.local.set({ agendaFields });
}

// Espaces déjà vérifiés sans le champ « Agenda » connu (AGENDA_FIELD_GID) :
// pas de nouvelle lecture de la liste des champs (mémoire du service worker).
const workspacesWithoutKnownAgenda = new Set();

// Renvoie le champ « Agenda » de l'espace (déjà lié, ou existant à rattacher),
// ou null s'il n'existe pas encore. Dans l'espace qui a le champ connu
// (AGENDA_FIELD_GID, fields.js), c'est toujours lui ; ailleurs, recherche par nom.
async function findAgendaField(workspaceGid, workspaceName, stored) {
  let listed = null;
  if (stored?.fieldGid && stored.fieldGid !== AGENDA_FIELD_GID && !workspacesWithoutKnownAgenda.has(workspaceGid)) {
    listed = await asanaGetAll(`/workspaces/${workspaceGid}/custom_fields`, { opt_fields: AGENDA_FIELD_OPT_FIELDS });
    const known = listed.find((field) => field.gid === AGENDA_FIELD_GID);
    if (known) return known;
    workspacesWithoutKnownAgenda.add(workspaceGid);
  }
  if (stored?.fieldGid) {
    try {
      return await asanaRequest('GET', `/custom_fields/${stored.fieldGid}`, {
        query: { opt_fields: AGENDA_FIELD_OPT_FIELDS },
      });
    } catch (error) {
      if (error.status !== 404) throw error;
      await saveAgendaField(workspaceGid, null);
      await logError('Champ Agenda', `Le champ « Agenda » de l’espace « ${workspaceName} » a été supprimé dans Asana : sa recréation devra être confirmée dans la popup.`);
    }
  }

  const fields = listed || await asanaGetAll(`/workspaces/${workspaceGid}/custom_fields`, {
    opt_fields: AGENDA_FIELD_OPT_FIELDS,
  });
  const known = fields.find((field) => field.gid === AGENDA_FIELD_GID);
  if (known) return known;
  const matches = fields.filter((field) => isAgendaFieldName(field.name));
  if (matches.length > 1) {
    throw new Error(`plusieurs champs « Agenda » existent : renommez ceux qui ne doivent pas servir à l’extension.`);
  }
  if (matches.length === 1 && matches[0].resource_subtype !== 'enum') {
    throw new Error(`le champ « ${matches[0].name} » existant n’est pas de type « Choix unique » : renommez-le pour que l’extension puisse créer le sien.`);
  }
  return matches[0] || null;
}

async function syncAgendaOptions(field, storedMapping, desired, persist) {
  const options = new Map(field.enum_options.map((option) => [option.gid, option]));
  const mapping = {};
  for (const [optionGid, calendarId] of Object.entries(storedMapping)) {
    if (options.has(optionGid)) mapping[optionGid] = calendarId;
  }

  // Options sans liaison dont le nom est celui d'un agenda : champ existant
  // rattaché, ou création interrompue avant l'enregistrement de la liaison.
  const linkedCalendars = new Set(Object.values(mapping));
  for (const option of field.enum_options) {
    if (option.gid in mapping) continue;
    const match = desired.find((d) => d.name === option.name && !linkedCalendars.has(d.calendarId));
    if (match) {
      mapping[option.gid] = match.calendarId;
      linkedCalendars.add(match.calendarId);
    }
  }
  await persist(mapping);

  const optionByCalendar = new Map(Object.entries(mapping).map(([optionGid, calendarId]) => [calendarId, optionGid]));
  for (const { calendarId, name } of desired) {
    // Limite d'appels (serveur) : la suite au rafraîchissement suivant.
    if (syncBudgetExhausted()) return;
    try {
      const optionGid = optionByCalendar.get(calendarId);
      if (!optionGid) {
        const created = await asanaRequest('POST', `/custom_fields/${field.gid}/enum_options`, { body: { name } });
        mapping[created.gid] = calendarId;
        await persist(mapping);
        continue;
      }
      const option = options.get(optionGid);
      const changes = {};
      if (!option.enabled) changes.enabled = true;
      if (option.name !== name) changes.name = name;
      if (Object.keys(changes).length) {
        await asanaRequest('PUT', `/enum_options/${optionGid}`, { body: changes });
      }
    } catch (error) {
      await logError('Champ Agenda', `Option « ${name} » : ${error.message}`);
    }
  }

  // Agenda disparu : l'option est désactivée, jamais supprimée, et la liaison
  // est gardée pour la réactiver si l'agenda revient.
  const wanted = new Set(desired.map((d) => d.calendarId));
  for (const [optionGid, calendarId] of Object.entries(mapping)) {
    if (syncBudgetExhausted()) return;
    const option = options.get(optionGid);
    if (wanted.has(calendarId) || !option?.enabled) continue;
    try {
      await asanaRequest('PUT', `/enum_options/${optionGid}`, { body: { enabled: false } });
    } catch (error) {
      await logError('Champ Agenda', `Désactivation de l’option « ${option.name} » : ${error.message}`);
    }
  }
}

// Projets où la colonne a été vue ou ajoutée : revérifiés une fois par jour
// seulement (sinon, avec beaucoup de projets, la limite d'appels du serveur
// couperait toujours la liste au même endroit). Gardé entre deux
// démarrages du service worker (zone session de Chrome) et, sur le serveur,
// dans son stockage. Mémoire absente ou illisible : revérification, comme avant.
const AGENDA_FIELD_RECHECK_MS = 24 * 60 * 60 * 1000;
const AGENDA_FIELD_CHECKS_KEY = 'agendaFieldChecks';
const agendaFieldConfirmedAt = new Map();
let savedAgendaFieldChecks = null;

function agendaFieldChecksArea() {
  return onSyncServer() ? chrome.storage.local : (chrome.storage.session || chrome.storage.local);
}

async function loadAgendaFieldChecks() {
  try {
    const { [AGENDA_FIELD_CHECKS_KEY]: checks } = await agendaFieldChecksArea().get(AGENDA_FIELD_CHECKS_KEY);
    if (!checks || typeof checks !== 'object') return;
    if (savedAgendaFieldChecks === null) savedAgendaFieldChecks = JSON.stringify(checks);
    for (const [key, at] of Object.entries(checks)) {
      if (typeof at === 'number' && !agendaFieldConfirmedAt.has(key)) agendaFieldConfirmedAt.set(key, at);
    }
  } catch (error) {
    // Mémoire illisible : ignorée.
  }
}

// Écrite une fois par synchronisation du champ, seulement si elle a changé.
async function saveAgendaFieldChecks() {
  const now = Date.now();
  for (const [key, at] of agendaFieldConfirmedAt) if (now - at >= AGENDA_FIELD_RECHECK_MS) agendaFieldConfirmedAt.delete(key);
  const checks = Object.fromEntries(agendaFieldConfirmedAt);
  const json = JSON.stringify(checks);
  if (json === savedAgendaFieldChecks) return;
  try {
    await agendaFieldChecksArea().set({ [AGENDA_FIELD_CHECKS_KEY]: checks });
    savedAgendaFieldChecks = json;
  } catch (error) {
    // Mémoire facultative : un échec d'écriture ne bloque rien.
  }
}

async function ensureAgendaFieldOnProject(project, fieldGid) {
  const key = `${project.gid} ${fieldGid}`;
  if (Date.now() - (agendaFieldConfirmedAt.get(key) || 0) < AGENDA_FIELD_RECHECK_MS) return;
  await addAgendaFieldIfMissing(project, fieldGid);
  agendaFieldConfirmedAt.set(key, Date.now());
}

async function addAgendaFieldIfMissing(project, fieldGid) {
  const settings = await asanaGetAll(`/projects/${project.gid}/custom_field_settings`, {
    opt_fields: 'custom_field.gid,custom_field.name',
  });
  if (settings.some((setting) => setting.custom_field?.gid === fieldGid)) return;
  if (settings.some((setting) => isAgendaFieldName(setting.custom_field?.name))) {
    throw new Error('ce projet a déjà un autre champ nommé « Agenda » : renommez-le ou retirez-le du projet.');
  }
  // is_important : le champ s'affiche comme colonne dans la vue liste.
  await asanaRequest('POST', `/projects/${project.gid}/addCustomFieldSetting`, {
    body: { custom_field: fieldGid, is_important: true },
  });
}

// Renvoie { pending } quand le champ n'existe pas et que la création n'est pas autorisée.
async function syncAgendaWorkspace(workspaceGid, workspaceName, projects, { allowCreate }) {
  const { agendaFields = {} } = await chrome.storage.local.get('agendaFields');
  const stored = agendaFields[workspaceGid];
  const calendars = await agendaCalendars();
  const desired = calendars ? desiredAgendaOptions(calendars) : null;

  let field = await findAgendaField(workspaceGid, workspaceName, stored);
  if (!field) {
    if (!allowCreate) {
      return { pending: { workspaceName, optionNames: desired ? desired.map((d) => d.name) : [] } };
    }
    if (!desired) {
      throw new Error('connectez Google Agenda : les options du champ « Agenda » sont vos agendas.');
    }
    field = await asanaRequest('POST', '/custom_fields', {
      query: { opt_fields: AGENDA_FIELD_OPT_FIELDS },
      body: {
        workspace: workspaceGid,
        name: AGENDA_FIELD_NAME,
        resource_subtype: 'enum',
        enum_options: desired.map((d) => ({ name: d.name })),
      },
    });
  }

  // Autre champ « Agenda » que celui des liaisons : les options mémorisées des
  // paires ne se comparent plus (sinon « Agenda vidé » en masse), elles sont
  // oubliées sans rien écrire, sous le verrou des paires (aucun passage entre-temps).
  const fieldChanged = Boolean(stored?.fieldGid) && stored.fieldGid !== field.gid;
  const persist = (optionToCalendar) => withPairsLock(async () => {
    await saveAgendaField(workspaceGid, { fieldGid: field.gid, workspaceName, optionToCalendar });
    if (!fieldChanged) return;
    const { pairs = {} } = await chrome.storage.local.get('pairs');
    for (const pair of Object.values(pairs)) {
      if (pair.workspaceGid === workspaceGid && pair.synced) pair.synced.agendaOptionGid = null;
    }
    await chrome.storage.local.set({ pairs });
  });
  const storedMapping = stored?.fieldGid === field.gid ? stored.optionToCalendar || {} : {};
  if (desired) await syncAgendaOptions(field, storedMapping, desired, persist);
  else await persist(storedMapping);

  // Projets les plus récents d'abord (gid croissant avec le temps) : un projet
  // tout juste créé reçoit la colonne avant que la limite d'appels coupe la liste.
  const newestFirst = [...projects].sort((a, b) => b.gid.length - a.gid.length || (b.gid > a.gid ? 1 : b.gid < a.gid ? -1 : 0));
  for (const project of newestFirst) {
    if (syncBudgetExhausted()) break;
    try {
      await ensureAgendaFieldOnProject(project, field.gid);
    } catch (error) {
      await logError('Champ Agenda', `Projet « ${project.name} » : ${error.message}`);
    }
  }
  return { pending: null };
}

// Toutes les opérations sur le champ passent par cette file : jamais deux en
// parallèle, donc pas de double création ni d'écritures concurrentes.
let agendaQueue = Promise.resolve();
let agendaSyncQueued = null;

function enqueueAgenda(task) {
  const run = agendaQueue.then(task);
  agendaQueue = run.catch(() => {});
  return run;
}

function syncAgendaFields() {
  // Une synchronisation déjà en attente verra l'état le plus récent.
  if (!agendaSyncQueued) {
    agendaSyncQueued = enqueueAgenda(async () => {
      agendaSyncQueued = null;
      const { asanaAuth } = await chrome.storage.local.get('asanaAuth');
      if (!asanaAuth) return;
      await loadAgendaFieldChecks();
      const pending = {};
      const { agendaFieldPending: previous = {} } = await chrome.storage.local.get('agendaFieldPending');
      for (const [workspaceGid, { workspaceName, projects }] of await syncedProjectsByWorkspace()) {
        // Limite d'appels (serveur) : les espaces non traités gardent leur état.
        if (syncBudgetExhausted()) {
          if (previous[workspaceGid]) pending[workspaceGid] = previous[workspaceGid];
          continue;
        }
        try {
          const result = await syncAgendaWorkspace(workspaceGid, workspaceName, projects, { allowCreate: false });
          if (result.pending) pending[workspaceGid] = result.pending;
        } catch (error) {
          await logError('Champ Agenda', `Espace « ${workspaceName} » : ${error.message}`);
        }
      }
      await chrome.storage.local.set({ agendaFieldPending: pending });
      await saveAgendaFieldChecks();
    });
  }
  return agendaSyncQueued;
}

// Appelée uniquement depuis le bouton de confirmation de la popup.
function createAgendaField(workspaceGid) {
  return enqueueAgenda(async () => {
    const group = (await syncedProjectsByWorkspace()).get(workspaceGid);
    if (!group) throw new Error('Aucun projet coché dans cet espace de travail.');
    await loadAgendaFieldChecks();
    try {
      await syncAgendaWorkspace(workspaceGid, group.workspaceName, group.projects, { allowCreate: true });
    } catch (error) {
      throw new Error(`Espace « ${group.workspaceName} » : ${error.message}`);
    } finally {
      await saveAgendaFieldChecks();
    }
    const { agendaFieldPending = {} } = await chrome.storage.local.get('agendaFieldPending');
    delete agendaFieldPending[workspaceGid];
    await chrome.storage.local.set({ agendaFieldPending });
  });
}
