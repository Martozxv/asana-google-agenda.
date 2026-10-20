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
    createAgendaField: {
      source: 'Champ Agenda',
      run: ({ workspaceGid }) => createAgendaField(String(workspaceGid)),
    },
  },

  // Script injecté dans Google Agenda.
  calendar: {
    // Modification probable dans Google Agenda : synchronisation sans attendre.
    calendarActivity: {
      source: 'Synchronisation',
      run: () => {
        inBackground('Synchronisation', runSyncCycle);
      },
    },
    // Événement enregistré avec un « Projet Asana », déjà retrouvé par
    // l'extension (mode serveur) : le serveur crée la tâche et la liaison.
    // sectionGid : section choisie ; move : événement déjà lié dont la tâche
    // change de projet ou de section (jamais supprimée).
    createLinkedTaskFromEvent: {
      source: 'Google Agenda → Asana',
      run: async ({ eventId, calendarId, projectGid, sectionGid = null, parentGid = null, move = false }) => {
        if (!isShortString(eventId, 1024) || !/^[A-Za-z0-9_]+$/.test(eventId)
          || !isShortString(calendarId, 300) || !isGid(projectGid)
          || (sectionGid !== null && !isGid(sectionGid)) || (parentGid !== null && !isGid(parentGid))) {
          throw new Error('Événement invalide.');
        }
        const { asanaProjects = [] } = await chrome.storage.local.get('asanaProjects');
        const project = asanaProjects.find((candidate) => candidate.gid === projectGid);
        if (!project) throw new Error('projet Asana introuvable : cliquez sur « Actualiser » dans la popup.');
        const event = await getEventOrNull(calendarId, eventId);
        if (!event || event.status === 'cancelled') throw new Error('événement introuvable dans Google Agenda.');
        await withPairsLock(() => createLinkedTask({ event, calendarId }, project, `event:${eventId}`, {
          sectionGid,
          parentGid,
          move: move === true,
        }));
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
        if (typeof eventLinkInfo !== 'function') return { linked: false, projectGid: null, sectionGid: null };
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
        inBackground('Synchronisation', runSyncCycle);
      },
    },
    // Projet affiché dans Asana : relu à chaque passage pendant 10 minutes.
    asanaViewing: {
      source: 'Synchronisation',
      run: ({ projectGid }) => {
        if (isGid(projectGid)) markProjectHot(projectGid);
      },
    },
  },
};
