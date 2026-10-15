// Cache des projets Asana et des agendas Google modifiables (chrome.storage.local).
// Les agendas (liste courte) sont rafraîchis toutes les 5 minutes ; la liste
// des projets, plus lourde, toutes les 30 minutes, à la demande (popup,
// connexion) ou quand la liste « Projet Asana » s'ouvre avec un cache ancien.
// Les sections des projets (proposées dans la liste « Projet Asana » de Google
// Agenda) sont lues par lots à chaque rafraîchissement (refreshProjectSections).
//
// Stockage (chrome.storage.local) :
//   asanaProjects [{ gid, name, workspaceGid, workspaceName, member,
//                    sections?: [{ gid, name }], sectionsAt?: ms (dernière lecture des sections) }]
//   sectionsScopeWarnedAt  dernier signalement d'un refus lié aux autorisations (ms)
//   sectionsForcedAt       dernière actualisation demandée : sections lues avant à relire (ms)

const CACHE_ALARM = 'refresh-cache';
const CACHE_PERIOD_MINUTES = 5;
const PROJECTS_MAX_AGE_MS = 30 * 60 * 1000;
// Sections relues au-delà de 30 minutes pour les projets cochés ou dont la
// personne est membre, de 6 heures pour les autres (projets de collègues,
// rarement choisis), 25 projets au plus par passage : l'alarme du cache passant
// toutes les 5 minutes, tout est couvert peu à peu, sans rafale d'appels vers
// Asana. Le bouton « Actualiser » les rend toutes à relire (forceSections,
// sectionsForcedAt).
const SECTIONS_MAX_AGE_MS = 30 * 60 * 1000;
const OTHER_SECTIONS_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const SECTIONS_PER_PASS = 25;
// Tâches lues par projet pour en déduire les sections : 3 pages de 100.
const SECTIONS_TASK_PAGES = 3;
// Section par défaut d'un projet : seule, elle compte comme aucune section.
const DEFAULT_SECTION_NAMES = ['untitled section', 'sans titre'];
// Serveur : appels gardés pour la synchronisation qui suit dans le même traitement.
const SECTIONS_BUDGET_RESERVE = 25;
const SECTIONS_SCOPE_WARNING_MS = 24 * 60 * 60 * 1000;

async function fetchAsanaProjects() {
  const { asanaAccount } = await chrome.storage.local.get('asanaAccount');
  const me = asanaAccount?.gid;
  const workspaces = await asanaGetAll('/workspaces', { opt_fields: 'name' });
  const projects = [];
  for (const workspace of workspaces) {
    const list = await asanaGetAll('/projects', {
      workspace: workspace.gid,
      archived: false,
      opt_fields: 'name,owner.gid,members.gid',
    });
    for (const project of list) {
      projects.push({
        gid: project.gid,
        name: project.name,
        workspaceGid: workspace.gid,
        workspaceName: workspace.name,
        // Projet dont la personne est membre (ou propriétaire).
        member: Boolean(me) && (project.owner?.gid === me || (project.members || []).some((user) => user.gid === me)),
      });
    }
  }
  return projects.sort((a, b) =>
    a.workspaceName.localeCompare(b.workspaceName, 'fr') || a.name.localeCompare(b.name, 'fr'));
}

async function fetchGoogleCalendars() {
  // Tous les agendas où l'on peut créer des événements, y compris ceux masqués
  // dans la liste de Google Agenda (les agendas en lecture seule sont exclus).
  const items = await googleGetAll('/users/me/calendarList', { minAccessRole: 'writer', showHidden: true });
  return items
    .map((calendar) => ({
      id: calendar.id,
      name: calendar.summaryOverride || calendar.summary,
      primary: calendar.primary === true,
    }))
    .sort((a, b) => b.primary - a.primary || a.name.localeCompare(b.name, 'fr'));
}

// « Colonne « Agenda » dans tous mes projets » (activé par défaut) : les projets
// dont la personne est membre sont cochés, sauf ceux décochés à la main dans
// la popup. Rien n'est jamais décoché automatiquement.
async function addMyProjectsToSynced(projects) {
  const { autoAgendaMyProjects = true, syncedProjects = [], excludedProjects = [] } =
    await chrome.storage.local.get(['autoAgendaMyProjects', 'syncedProjects', 'excludedProjects']);
  if (!autoAgendaMyProjects) return;
  const synced = new Set(syncedProjects);
  const excluded = new Set(excludedProjects);
  const missing = projects.filter((project) => project.member && !synced.has(project.gid) && !excluded.has(project.gid));
  if (missing.length) {
    await chrome.storage.local.set({ syncedProjects: [...synced, ...missing.map((project) => project.gid)] });
  }
}

// --- Sections des projets --------------------------------------------------------

// Sections déjà lues, gardées quand la liste des projets est relue.
function withKnownSections(projects, previous = []) {
  const known = new Map(previous.map((project) => [project.gid, project]));
  return projects.map((project) => {
    const old = known.get(project.gid);
    return old?.sectionsAt ? { ...project, sections: old.sections, sectionsAt: old.sectionsAt } : project;
  });
}

// Projets dont les sections sont à lire : d'abord ceux qui n'en ont pas encore
// (mes projets et les projets cochés en tête), puis les plus anciennement lus.
function projectsDueForSections(projects, syncedProjects, now, forcedAt = 0) {
  const synced = new Set(syncedProjects);
  const mine = (project) => project.member || synced.has(project.gid);
  const rank = (project) => {
    if (project.sectionsAt) return 2;
    return mine(project) ? 0 : 1;
  };
  const maxAge = (project) => (mine(project) ? SECTIONS_MAX_AGE_MS : OTHER_SECTIONS_MAX_AGE_MS);
  return projects
    .filter((project) => !project.sectionsAt || project.sectionsAt < forcedAt || now - project.sectionsAt > maxAge(project))
    .sort((a, b) => rank(a) - rank(b) || (a.sectionsAt || 0) - (b.sectionsAt || 0))
    .slice(0, SECTIONS_PER_PASS);
}

// Sections d'un projet déduites de ses tâches non terminées (tasks:read) : la
// liste des sections (GET /projects/{gid}/sections) n'est couverte par aucune
// des autorisations OAuth demandées. Ordre de première apparition (les tâches
// arrivent dans l'ordre du projet). Une section sans tâche ouverte n'apparaît
// pas ; au-delà de 300 tâches ouvertes, des sections peuvent manquer.
async function fetchProjectSections(projectGid) {
  const sections = new Map();
  let offset;
  for (let page = 0; page < SECTIONS_TASK_PAGES; page++) {
    // asanaFetch : mêmes nouvelles tentatives et limites de requêtes que asanaGetAll.
    const json = await asanaFetch('GET', `/projects/${projectGid}/tasks`, {
      query: {
        completed_since: 'now',
        opt_fields: 'memberships.project.gid,memberships.section.gid,memberships.section.name',
        limit: 100,
        offset,
      },
    });
    for (const task of json?.data || []) {
      for (const { project, section } of task.memberships || []) {
        if (project?.gid !== projectGid || !section?.gid || !section.name?.trim() || sections.has(section.gid)) continue;
        sections.set(section.gid, { gid: section.gid, name: section.name });
      }
    }
    offset = json?.next_page?.offset;
    if (!offset) break;
  }
  const list = [...sections.values()];
  if (list.length === 1 && DEFAULT_SECTION_NAMES.includes(list[0].name.trim().toLowerCase())) return [];
  return list;
}

function sectionsBudgetExhausted() {
  return typeof self.syncBudgetLeft === 'function' && self.syncBudgetLeft() < SECTIONS_BUDGET_RESERVE;
}

// Refus lié aux autorisations OAuth : signalé au plus une fois par jour.
async function warnSectionsScopeRefused() {
  const { sectionsScopeWarnedAt = 0 } = await chrome.storage.local.get('sectionsScopeWarnedAt');
  if (Date.now() - sectionsScopeWarnedAt < SECTIONS_SCOPE_WARNING_MS) return;
  await chrome.storage.local.set({ sectionsScopeWarnedAt: Date.now() });
  await logError('Asana', 'Sections Asana illisibles avec les autorisations actuelles : la liste ne propose que les projets.');
}

async function refreshProjectSections() {
  const { asanaProjects = [], syncedProjects = [], sectionsForcedAt = 0 } =
    await chrome.storage.local.get(['asanaProjects', 'syncedProjects', 'sectionsForcedAt']);
  const fetched = new Map();
  let failure = null;
  let scopeRefused = false;
  for (const project of projectsDueForSections(asanaProjects, syncedProjects, Date.now(), sectionsForcedAt)) {
    // Limite d'appels (serveur) : la suite au rafraîchissement suivant.
    if (sectionsBudgetExhausted()) break;
    try {
      fetched.set(project.gid, { sections: await fetchProjectSections(project.gid), sectionsAt: Date.now() });
    } catch (error) {
      if (error.status === 403 || error.status === 404) {
        // Projet inaccessible (accès retiré, projet supprimé) : aucune section, sans erreur.
        fetched.set(project.gid, { sections: [], sectionsAt: Date.now() });
        if (/scope/i.test(error.message)) scopeRefused = true;
        continue;
      }
      failure = failure || { project, error };
      // Panne, limite de requêtes, session expirée : inutile d'insister pendant ce passage.
      if (!isPermanentError(error)) break;
    }
  }
  if (fetched.size) {
    // Relu juste avant l'écriture et fusionné par projet : une écriture faite
    // entre-temps (liste relue, Asana déconnecté) n'est pas écrasée.
    const { asanaProjects: current = [] } = await chrome.storage.local.get('asanaProjects');
    if (current.length) {
      await chrome.storage.local.set({
        asanaProjects: current.map((project) => (fetched.has(project.gid) ? { ...project, ...fetched.get(project.gid) } : project)),
      });
    }
  }
  if (scopeRefused) await warnSectionsScopeRefused();
  // Une seule ligne par passage dans le journal ; ces projets sont relus au passage suivant.
  if (failure) await logError('Asana', `Sections du projet « ${failure.project.name} » : ${failure.error.message}`);
}

async function doRefreshCache({ forceProjects = false, forceSections = false } = {}) {
  const { asanaAuth, asanaProjectsRefreshedAt = 0, asanaProjects: cached = [] } =
    await chrome.storage.local.get(['asanaAuth', 'asanaProjectsRefreshedAt', 'asanaProjects']);
  // Cache d'une version précédente, sans l'information « membre » : relu.
  const outdated = cached.some((project) => project.member === undefined);
  let asanaReachable = Boolean(asanaAuth);
  // « Actualiser » (popup) : toutes les sections sont à relire, par lots. Pas
  // pour les autres relectures forcées de la liste des projets (connexion,
  // liste « Projet Asana » ancienne), qui sont fréquentes.
  if (forceSections) await chrome.storage.local.set({ sectionsForcedAt: Date.now() });
  if (asanaAuth && (forceProjects || outdated || Date.now() - asanaProjectsRefreshedAt > PROJECTS_MAX_AGE_MS)) {
    try {
      const fresh = await fetchAsanaProjects();
      // Relu après la lecture (plusieurs secondes) : sections connues gardées.
      const { asanaProjects: previous } = await chrome.storage.local.get('asanaProjects');
      const projects = withKnownSections(fresh, previous);
      await chrome.storage.local.set({ asanaProjects: projects, asanaProjectsRefreshedAt: Date.now() });
      await addMyProjectsToSynced(projects);
    } catch (error) {
      asanaReachable = false;
      await logError('Asana', error);
    }
  }
  if (await isGoogleConnected()) {
    try {
      await chrome.storage.local.set({ googleCalendars: await fetchGoogleCalendars() });
    } catch (error) {
      await logError('Google', error);
    }
  }
  // Sections après les agendas (indispensables au champ « Agenda »), et pas
  // quand la lecture des projets vient d'échouer.
  if (asanaReachable) {
    try {
      await refreshProjectSections();
    } catch (error) {
      await logError('Asana', error);
    }
  }
  await chrome.storage.local.set({ cacheRefreshedAt: new Date().toISOString() });
}

// Un seul rafraîchissement à la fois ; une demande forcée (bouton, connexion)
// pendant un rafraîchissement ordinaire est faite juste après.
let cacheRefreshInFlight = null;

function refreshCache(options = {}) {
  if (cacheRefreshInFlight && !options.forceProjects) return cacheRefreshInFlight;
  const run = (cacheRefreshInFlight || Promise.resolve())
    .catch(() => {})
    .then(() => doRefreshCache(options))
    .finally(() => {
      if (cacheRefreshInFlight === run) cacheRefreshInFlight = null;
    });
  cacheRefreshInFlight = run;
  return run;
}
