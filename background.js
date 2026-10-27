// Service worker : fait tous les appels API de l'extension.
// Script classique (et non module) pour pouvoir charger config.js de façon
// facultative et signaler son absence dans la popup au lieu d'empêcher
// l'extension de démarrer.

try {
  importScripts('config.js');
} catch (error) {
  // self.EXTENSION_CONFIG reste indéfini : voir configProblems().
}

importScripts(
  'background/log.js',
  'background/fields.js',
  'background/google.js',
  'background/asana.js',
  'background/cache.js',
  'background/agenda-field.js',
  'background/calendar-tasks.js',
  'background/task-events.js',
  'background/asana-page.js',
  'background/sync.js',
  'background/actions.js',
  'background/server-client.js'
);

function configProblems() {
  const googleClientId = chrome.runtime.getManifest().oauth2?.client_id || '';
  const asanaClientId = self.EXTENSION_CONFIG?.ASANA_CLIENT_ID || '';

  let asana = null;
  if (!self.EXTENSION_CONFIG) {
    asana = 'config.js introuvable : copiez config.example.js en config.js, puis rechargez l’extension.';
  } else if (!asanaClientId || asanaClientId.startsWith('VOTRE_')) {
    asana = 'ID client Asana manquant : renseignez ASANA_CLIENT_ID dans config.js.';
  }

  const google = !googleClientId || googleClientId.startsWith('VOTRE_')
    ? 'ID client Google manquant : renseignez oauth2.client_id dans manifest.json.'
    : null;

  return { google, asana };
}

// --- Mode serveur : la synchronisation locale se met en veille -----------------

// Création de la tâche après détection dans Google Agenda : confiée au serveur
// en mode serveur (seul à enregistrer les liaisons).
// options : { sectionGid } (section choisie), { move } (événement déjà lié :
// la tâche change de projet ou de section, sans jamais être supprimée) et
// { taskFields } (responsable, durée, priorité). Renvoie { taskGid, taskName }.
const createLinkedTaskLocally = linkFoundEvent;
setLinkFoundEvent(async (found, projectGid, token, options = {}) => {
  if (!serverModeActive) return createLinkedTaskLocally(found, projectGid, token, options);
  const result = await forwardAction('calendar', {
    type: 'createLinkedTaskFromEvent',
    eventId: found.event.id,
    calendarId: found.calendarId,
    projectGid,
    ...(options.sectionGid ? { sectionGid: options.sectionGid } : {}),
    ...(options.parentGid ? { parentGid: options.parentGid } : {}),
    ...(options.move ? { move: true } : {}),
    ...options.taskFields,
  });
  const record = await getSaveRecord(token);
  await setSaveRecord(token, { ...record, consumed: true });
  return result;
});

// Mode serveur relu avant de décider : au réveil du service worker,
// serverModeActive vaut encore false le temps de la lecture du stockage.
function updateFastSync(userActive) {
  loadServerMode().then((active) => setFastSync(userActive && !active));
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !('serverConfig' in changes)) return;
  loadServerMode().then((active) => {
    if (active) setFastSync(false);
    else startFastSyncIfActive().catch((error) => logError('Synchronisation', error));
  });
});

// Jetons, secret client et clé du serveur : stockage réservé à l'extension, pas
// aux scripts des pages (Chrome récent ; sinon le réglage par défaut reste).
try {
  chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' })?.catch?.(() => {});
} catch (error) {
  // Réglage refusé par cette version de Chrome : rien ne change.
}

// --- Alarmes ---------------------------------------------------------------

async function ensureAlarm(name, periodInMinutes) {
  // Recréer une alarme existante décalerait son prochain déclenchement : on ne
  // le fait que si elle manque ou si sa fréquence a changé (mise à jour).
  const existing = await chrome.alarms.get(name);
  if (!existing || existing.periodInMinutes !== periodInMinutes) {
    await chrome.alarms.create(name, { periodInMinutes, delayInMinutes: periodInMinutes });
  }
}

ensureAlarm(CACHE_ALARM, CACHE_PERIOD_MINUTES);
ensureAlarm(SYNC_ALARM, SYNC_PERIOD_MINUTES);
migrateEventLinks().catch((error) => logError('Synchronisation', error));
// « Agenda par défaut d'un projet » (version 1.3) retiré : une tâche sans agenda
// choisi ne va dans aucun agenda. Réglages éventuels effacés.
chrome.storage.local.remove('projectDefaultCalendars');

chrome.alarms.onAlarm.addListener(async (alarm) => {
  const serverMode = await loadServerMode();
  if (alarm.name === SYNC_ALARM && serverMode) {
    // Le serveur synchronise : on recopie seulement son état pour la popup.
    pullServerState().catch(() => {});
    return;
  }
  if (serverMode) return;
  if (alarm.name === CACHE_ALARM) refreshAll().catch((error) => logError('Cache', error));
  if (alarm.name === SYNC_ALARM) runSyncCycle().catch((error) => logError('Synchronisation', error));
});

// Mode rapide (sync.js) : actif tant que la personne utilise l'ordinateur,
// sauf en mode serveur. Relancé à chaque réveil du service worker.
if (chrome.idle) {
  chrome.idle.onStateChanged.addListener((state) => updateFastSync(state === 'active'));
}
loadServerMode().then((active) => {
  if (active) setFastSync(false);
  else startFastSyncIfActive().catch((error) => logError('Synchronisation', error));
});

// --- Actions propres à l'extension -----------------------------------------------

const CALENDAR_ORIGIN = 'https://calendar.google.com';
const ASANA_ORIGIN = 'https://app.asana.com';

// Mode serveur : le serveur relit ses listes, puis sa copie locale est
// reprise tout de suite (la page relit aussitôt projets et agendas).
function refreshListsAction(scope) {
  return {
    source: 'Cache',
    run: async ({ projectGid }) => {
      if (!(await loadServerMode())) return sharedActions[scope].refreshLists.run({ projectGid });
      const refreshed = await forwardAction(scope, { type: 'refreshLists', ...(isGid(projectGid) ? { projectGid } : {}) });
      if (refreshed) await pullServerState();
      return refreshed;
    },
  };
}

const localActions = {
  popup: {
    getConfig: {
      source: 'Configuration',
      run: async () => {
        const { serverConfig } = await chrome.storage.local.get('serverConfig');
        if (serverConfig) schedulePull(0);
        return { ...configProblems(), server: serverConfig ? { url: serverConfig.url } : null };
      },
    },
    connectGoogle: {
      source: 'Google',
      run: async () => {
        await connectGoogle();
        if (!serverModeActive) await refreshAll({ forceProjects: true });
      },
    },
    disconnectGoogle: { source: 'Google', run: () => disconnectGoogle() },
    connectAsana: {
      source: 'Asana',
      run: async ({ clientSecret }) => {
        await connectAsana(typeof clientSecret === 'string' ? clientSecret.trim() : '');
        await refreshAll({ forceProjects: true });
      },
    },
    disconnectAsana: { source: 'Asana', run: () => disconnectAsana() },
    // Serveur de synchronisation (facultatif).
    setServerConfig: {
      source: 'Serveur',
      run: async ({ url, key }) => {
        await enableServerMode(url, key);
        setFastSync(false);
      },
    },
    removeServerConfig: {
      source: 'Serveur',
      run: async () => {
        await disableServerMode();
        startFastSyncIfActive().catch((error) => logError('Synchronisation', error));
      },
    },
    serverConnect: {
      source: 'Serveur',
      run: ({ provider }) => {
        if (provider !== 'google' && provider !== 'asana') throw new Error('Service inconnu.');
        return openServerOAuth(provider);
      },
    },
    serverDisconnect: {
      source: 'Serveur',
      run: ({ provider }) => {
        if (provider !== 'google' && provider !== 'asana') throw new Error('Service inconnu.');
        return forwardAction('server', { type: 'serverDisconnect', provider });
      },
    },
    refreshServerState: { source: 'Serveur', run: () => pullServerState() },
    resumeServer: { source: 'Serveur', run: () => resumeServer() },
  },

  calendar: {
    refreshLists: refreshListsAction('calendar'),
    // R2 : projets récents de la liste « Projet Asana » (gardés ici, jamais lus par la page).
    getRecentProjects: {
      source: 'Google Agenda (page)',
      run: async () => (await chrome.storage.local.get('recentProjectGids')).recentProjectGids || [],
    },
    rememberRecentProject: {
      source: 'Google Agenda (page)',
      run: async ({ projectGid }) => {
        if (!isGid(projectGid)) throw new Error('Projet invalide.');
        const { recentProjectGids = [] } = await chrome.storage.local.get('recentProjectGids');
        const gids = [projectGid, ...recentProjectGids.filter((gid) => gid !== projectGid)].slice(0, 5);
        await chrome.storage.local.set({ recentProjectGids: gids });
        return gids;
      },
    },
    getProjectsForPicker: {
      source: 'Google Agenda (page)',
      run: async () => {
        // Mode serveur : projets et connexions du serveur (copie locale).
        if (serverModeActive) {
          const { serverState, googleConnected } = await chrome.storage.local.get(['serverState', 'googleConnected']);
          const view = serverState?.view || {};
          return {
            asanaConnected: Boolean(view.asanaAuth),
            // La détection du nouvel événement utilise la connexion Google de cet ordinateur.
            googleConnected: googleConnected === true && view.googleConnected === true,
            projects: view.asanaProjects || [],
          };
        }
        const { asanaAuth, googleConnected, asanaProjects = [] } =
          await chrome.storage.local.get(['asanaAuth', 'googleConnected', 'asanaProjects']);
        // Liste ancienne : relue par refreshLists, que la page envoie à l'ouverture.
        return { asanaConnected: Boolean(asanaAuth), googleConnected: googleConnected === true, projects: asanaProjects };
      },
    },
    prepareCalendarSave: {
      source: 'Google Agenda → Asana',
      run: ({ token, eventRef }) => {
        if (!isShortString(token, 100) || (eventRef != null && !isShortString(eventRef, 500))) {
          throw new Error('Message de préparation invalide.');
        }
        return prepareCalendarSave(token, eventRef || null);
      },
    },
    calendarEventSaved: {
      source: 'Google Agenda → Asana',
      run: (message, sender) => {
        const { token, projectGid, sectionGid = null, parentGid = null, eventRef, savedAt, linked, alreadySaved } = message;
        if (!isShortString(token, 100) || !isGid(projectGid) || typeof savedAt !== 'number'
          || (sectionGid !== null && !isGid(sectionGid)) || (parentGid !== null && !isGid(parentGid))
          || (eventRef !== null && !isShortString(eventRef, 500))) {
          throw new Error('Message d’enregistrement invalide.');
        }
        const taskFields = taskFieldsFrom(message);
        // Sans attendre : la page n'a pas à patienter ; le résultat lui est
        // renvoyé (message calendarSaveResult) et ses erreurs vont au journal.
        // linked : la page a vu l'événement déjà lié (getEventLink), ce qui
        // permet de déplacer la tâche sans attendre la confirmation de Google.
        handleCalendarSave({
          token, projectGid, sectionGid, parentGid, taskFields, eventRef, savedAt,
          linked: linked === true, alreadySaved: alreadySaved === true && Boolean(eventRef), tabId: sender?.tab?.id ?? null,
        });
      },
    },
    reportInjectionError: {
      source: 'Google Agenda (page)',
      run: ({ message }) => logError('Google Agenda (page)', String(message).slice(0, 500)),
    },
  },

  asana: {
    refreshLists: refreshListsAction('asana'),
    reportInjectionError: {
      source: 'Asana (page)',
      run: ({ message }) => logError('Asana (page)', String(message).slice(0, 500)),
    },
  },
};

// Demandes venant d'une page déjà retrouvée (createLinkedTaskFromEvent) :
// réservées au service worker lui-même, pas aux scripts des pages.
const INTERNAL_ONLY = new Set(['createLinkedTaskFromEvent']);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // La popup, l'onglet Google Agenda et l'onglet Asana ont chacun leurs
  // actions ; tout autre expéditeur est ignoré.
  const scope = !sender.tab ? 'popup'
    : sender.origin === CALENDAR_ORIGIN ? 'calendar'
      : sender.origin === ASANA_ORIGIN ? 'asana'
        : null;
  if (!scope || INTERNAL_ONLY.has(message?.type)) return false;
  const local = localActions[scope];
  const shared = sharedActions[scope];
  const action = Object.hasOwn(local, message?.type) ? local[message.type]
    : Object.hasOwn(shared, message?.type) ? shared[message.type]
      : null;
  if (!action) return false;
  const remote = action === shared[message.type];

  loadServerMode()
    .then((serverMode) => (remote && serverMode ? forwardAction(scope, message) : action.run(message, sender)))
    .then(
      (result) => sendResponse({ ok: true, result }),
      async (error) => {
        await logError(action.source, error);
        sendResponse({ ok: false, error: error.message });
      }
    );
  return true;
});
