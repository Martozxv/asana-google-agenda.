// Actions de synchronisation partagées par le service worker de l'extension et
// par le serveur (server/). En mode serveur, l'extension transmet ces actions
// au serveur au lieu de les exécuter. Les actions propres à l'extension
// (connexion locale, détection dans la page, configuration) sont dans background.js.

function isShortString(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
}

function isGid(value) {
  return typeof value === 'string' && /^\d{1,30}$/.test(value);
}

// Responsable, « Durée estimé » et « L&M Priorité » choisis dans la page Google
// Agenda : seules les clés présentes sont gardées (absente = rien à changer).
// assigneeGid : gid ou null ; estimateHours : nombre ≥ 0 ou null ;
// priorityOptionGid : gid ou null. Toute autre valeur : message refusé.
function taskFieldsFrom(message) {
  const taskFields = {};
  for (const key of ['assigneeGid', 'priorityOptionGid']) {
    if (message[key] === undefined) continue;
    if (message[key] !== null && !isGid(message[key])) throw new Error('Champ de tâche invalide.');
    taskFields[key] = message[key];
  }
  if (message.estimateHours !== undefined) {
    const hours = message.estimateHours;
    if (hours !== null && !(typeof hours === 'number' && Number.isFinite(hours) && hours >= 0 && hours <= 10000)) {
      throw new Error('Durée estimée invalide.');
    }
    taskFields.estimateHours = hours;
  }
  return taskFields;
}

function checkTaskGid(taskGid) {
  if (!isGid(taskGid)) throw new Error('Tâche invalide.');
}

// Travail lancé sans attendre : la page ou la popup n'a pas à patienter. Sur le
// serveur, self.trackBackground le rattache au traitement en cours (même
// limite d'appels réseau).
function inBackground(source, task) {
  const promise = task().catch((error) => logError(source, error));
  if (typeof self.trackBackground === 'function') self.trackBackground(promise);
}

// Les options du champ « Agenda » suivent la liste des agendas en cache.
async function refreshAll(options) {
  await refreshCache(options);
  await syncAgendaFields();
  // Listes relues (agenda ajouté, accès rendu…) : les créations en échec sont
  // retentées une fois ; un événement déjà créé est retrouvé, jamais recréé.
  await updatePendingCreations((pending) => {
    for (const entry of Object.values(pending)) delete entry.failedVersion;
  });
}

// Fenêtre de création ouverte dans Google Agenda, projet affiché dans Asana :
// projets, agendas et colonne « Agenda » relus aussitôt, pour qu'un agenda ou
// un projet tout juste créé soit pris en compte sans attendre. Au plus une
// fois par minute, sauf pour un projet affiché encore inconnu.
const LISTS_REFRESH_MIN_MS = 60 * 1000;

// Projets inconnus déjà relus une fois (archivés : jamais dans la liste) : pas
// de nouvelle relecture complète à chaque ouverture.
const listsRefreshedForUnknown = new Set();

function listsRefreshAction() {
  return {
    source: 'Cache',
    run: async ({ projectGid } = {}) => {
      const { asanaProjects = [], asanaProjectsRefreshedAt = 0 } =
        await chrome.storage.local.get(['asanaProjects', 'asanaProjectsRefreshedAt']);
      const unknownProject = isGid(projectGid) && !listsRefreshedForUnknown.has(projectGid)
        && !asanaProjects.some((project) => project.gid === projectGid);
      if (!unknownProject && Date.now() - asanaProjectsRefreshedAt < LISTS_REFRESH_MIN_MS) return false;
      if (unknownProject) listsRefreshedForUnknown.add(projectGid);
      await refreshAll({ forceProjects: true });
      return true;
    },
  };
}

const sharedActions = {
  // Popup de l'extension.
  popup: {
    // « Actualiser » : projets, agendas, champ « Agenda », puis synchronisation immédiate.
    refreshCache: {
      source: 'Cache',
      run: async () => {
        await refreshAll({ forceProjects: true, forceSections: true });
        await runSyncCycle();
      },
    },
    setSyncedProjects: {
      source: 'Projets',
      run: async ({ projectGids }) => {
        const syncedProjects = Array.isArray(projectGids) ? projectGids.filter((gid) => typeof gid === 'string') : [];
        // Un projet décoché à la main n'est plus recoché automatiquement ; le recocher lève l'exclusion.
        const { syncedProjects: before = [], excludedProjects = [] } =
          await chrome.storage.local.get(['syncedProjects', 'excludedProjects']);
        const excluded = new Set(excludedProjects);
        for (const gid of before) if (!syncedProjects.includes(gid)) excluded.add(gid);
        for (const gid of syncedProjects) excluded.delete(gid);
        await chrome.storage.local.set({ syncedProjects, excludedProjects: [...excluded] });
        // Sans attendre : la popup n'a pas à bloquer pendant les appels Asana.
        inBackground('Champ Agenda', syncAgendaFields);
      },
    },
    // Agendas décochés dans la popup : retirés de la liste « Agenda » d'Asana
    // (option désactivée, jamais supprimée). Au moins un agenda reste proposé.
    setExcludedCalendars: {
      source: 'Agendas',
      run: async ({ calendarIds }) => {
        const { googleCalendars = [] } = await chrome.storage.local.get('googleCalendars');
        const known = new Set(googleCalendars.map((calendar) => calendar.id));
        const excludedCalendars = Array.isArray(calendarIds) ? calendarIds.filter((id) => known.has(id)) : [];
        if (googleCalendars.length && excludedCalendars.length >= googleCalendars.length) {
          throw new Error('Gardez au moins un agenda proposé dans Asana.');
        }
        await chrome.storage.local.set({ excludedCalendars });
        inBackground('Champ Agenda', syncAgendaFields);
      },
    },
    // Interrupteur « Colonne « Agenda » dans tous mes projets ».
    setAutoAgendaProjects: {
      source: 'Projets',
      run: async ({ enabled }) => {
        await chrome.storage.local.set({ autoAgendaMyProjects: enabled === true });
        if (enabled === true) {
          const { asanaProjects = [] } = await chrome.storage.local.get('asanaProjects');
          await addMyProjectsToSynced(asanaProjects);
          inBackground('Champ Agenda', syncAgendaFields);
        }
      },
    },
    // D4 : heure ou « Agenda » retiré dans Asana → événement retiré (désactivé par défaut, sync.js).
    setRemoveEventWhenUnscheduled: {
      source: 'Synchronisation',
      run: ({ enabled }) => chrome.storage.local.set({ removeEventWhenUnscheduled: enabled === true }),
    },
    // R3 : lien Google Meet aux événements créés depuis Asana (désactivé par défaut, task-events.js).
    setAddMeetToAsanaEvents: {
      source: 'Synchronisation',
      run: ({ enabled }) => chrome.storage.local.set({ addMeetToAsanaEvents: enabled === true }),
    },
    // R7 : « Temps effectif » rempli après le rendez-vous (désactivé par défaut, sync.js).
    setFillActualTime: {
      source: 'Synchronisation',
      run: ({ enabled }) => chrome.storage.local.set({ fillActualTime: enabled === true }),
    },
    // R5 : « Agenda des rendez-vous » ; null : retour au défaut (« Melanie travail »).
    setAppointmentsCalendar: {
      source: 'Rendez-vous sans tâche',
      run: async ({ calendarId }) => {
        const { googleCalendars = [] } = await chrome.storage.local.get('googleCalendars');
        if (calendarId !== null && !googleCalendars.some((calendar) => calendar.id === calendarId)) throw new Error('Agenda inconnu.');
        await chrome.storage.local.set({ appointmentsCalendarId: calendarId });
      },
    },
    // R5 : liste « Rendez-vous sans tâche » (lecture seule) : { calendarId, items }.
    getUnlinkedAppointments: {
      source: 'Rendez-vous sans tâche',
      run: () => unlinkedAppointments(),
    },
    createAgendaField: {
      source: 'Champ Agenda',
      run: ({ workspaceGid }) => createAgendaField(String(workspaceGid)),
    },
  },

  // Script injecté dans Google Agenda.
  calendar: {
    refreshLists: listsRefreshAction(),
    // Modification probable dans Google Agenda : synchronisation sans attendre
    // (mode rapide actif : son passage suivant arrive déjà dans les 5 s).
    calendarActivity: {
      source: 'Synchronisation',
      run: () => {
        if (!fastSyncActive) inBackground('Synchronisation', runSyncCycle);
      },
    },
    // Événement enregistré avec un « Projet Asana », déjà retrouvé par
    // l'extension (mode serveur) : le serveur crée la tâche et la liaison.
    // sectionGid : section choisie ; move : événement déjà lié dont la tâche
    // change de projet ou de section (jamais supprimée) ; assigneeGid,
    // estimateHours, priorityOptionGid : voir taskFieldsFrom. Renvoie { taskGid, taskName }.
    createLinkedTaskFromEvent: {
      source: 'Google Agenda → Asana',
      run: async (message) => {
        const { eventId, calendarId, projectGid, sectionGid = null, parentGid = null, move = false } = message;
        if (!isShortString(eventId, 1024) || !/^[A-Za-z0-9_]+$/.test(eventId)
          || !isShortString(calendarId, 300) || !isGid(projectGid)
          || (sectionGid !== null && !isGid(sectionGid)) || (parentGid !== null && !isGid(parentGid))) {
          throw new Error('Événement invalide.');
        }
        const taskFields = taskFieldsFrom(message);
        const { asanaProjects = [] } = await chrome.storage.local.get('asanaProjects');
        const project = asanaProjects.find((candidate) => candidate.gid === projectGid);
        if (!project) throw new Error('projet Asana introuvable : cliquez sur « Actualiser » dans la popup.');
        const event = await getEventOrNull(calendarId, eventId);
        if (!event || event.status === 'cancelled') throw new Error('événement introuvable dans Google Agenda.');
        return withPairsLock(() => createLinkedTask({ event, calendarId }, project, `event:${eventId}`, {
          sectionGid,
          parentGid,
          move: move === true,
          taskFields,
        }));
      },
    },
    // Listes « Responsable » et « L&M Priorité » de la page (lecture seule).
    getPickerOptions: {
      source: 'Google Agenda (page)',
      run: ({ projectGid }) => {
        if (!isGid(projectGid)) throw new Error('Projet invalide.');
        return pickerOptions(projectGid);
      },
    },
    // « Marquer terminée » : coche la tâche liée (après vérification GCAL-ID).
    completeLinkedTask: {
      source: 'Google Agenda → Asana',
      run: ({ eventRef }) => {
        if (!isShortString(eventRef, 500)) throw new Error('Événement invalide.');
        return completeLinkedTask(eventRef);
      },
    },
    // Liste « Sous-tâche de » : tâches ouvertes de premier niveau du projet.
    getParentTasks: {
      source: 'Google Agenda (page)',
      run: ({ projectGid }) => {
        if (!isGid(projectGid)) throw new Error('Projet invalide.');
        return parentTasksForProject(projectGid);
      },
    },
    // Événement ouvert dans la page complète d'édition : projet et section de
    // sa tâche liée, pour présélectionner la liste « Projet Asana ».
    getEventLink: {
      source: 'Google Agenda (page)',
      run: async ({ eventRef }) => {
        if (!isShortString(eventRef, 500)) throw new Error('Événement invalide.');
        return eventLinkInfo(eventRef);
      },
    },
  },

  // Script injecté dans Asana.
  asana: {
    getAsanaTaskCalendar: {
      source: 'Asana (page)',
      run: ({ taskGid }) => {
        checkTaskGid(taskGid);
        return asanaTaskCalendarState(taskGid);
      },
    },
    setAsanaTaskCalendar: {
      source: 'Asana → Google Agenda',
      run: ({ taskGid, calendarId }) => {
        checkTaskGid(taskGid);
        if (calendarId !== null && !isShortString(calendarId, 300)) throw new Error('Agenda invalide.');
        return setAsanaTaskCalendar(taskGid, calendarId);
      },
    },
    // Modification probable dans Asana : synchronisation sans attendre, en
    // commençant par le projet affiché.
    asanaActivity: {
      source: 'Synchronisation',
      run: ({ projectGid }) => {
        if (isGid(projectGid)) markProjectHot(projectGid);
        if (!fastSyncActive) inBackground('Synchronisation', runSyncCycle);
      },
    },
    refreshLists: listsRefreshAction(),
    // Projet affiché dans Asana : relu à chaque passage pendant 10 minutes.
    asanaViewing: {
      source: 'Synchronisation',
      run: ({ projectGid }) => {
        if (isGid(projectGid)) markProjectHot(projectGid);
      },
    },
  },
};
