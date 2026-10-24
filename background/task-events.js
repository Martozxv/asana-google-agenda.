// Asana → Google Agenda : une tâche d'un projet coché qui a une valeur
// « Agenda », une échéance AVEC heure (due_at) mais pas encore de ligne GCAL-ID
// donne un événement dans l'agenda choisi (heures : timesFromTask, sync.js).
// Échéance sans heure : pas d'événement, un commentaire une seule fois. Appelé par le cycle de synchronisation (sync.js).
// Sans agenda choisi (« — »), une tâche ne va dans aucun agenda.
//
// Stockage (chrome.storage.local) :
//   pendingEventCreations { [taskGid]: { projectGid, name, since, attempted?, attempts?, failedVersion? } } :
//     créations à retenter ; failedVersion (modified_at) : en échec, plus retentée avant une modification de la tâche
//   dueReminders          { [taskGid]: date } : commentaire « échéance » déjà ajouté
//   taskCalendarChoices   agenda choisi dans la page Asana (voir asana-page.js)
//
// Agenda retenu, par priorité : colonne « Agenda » de la tâche, puis agenda
// choisi dans la liste « Agenda Google » de la page Asana.

const DUE_DATE_REMINDER = 'Ajoutez une échéance avec une heure pour créer l’événement';
const TASK_CREATE_FIELDS = 'name,notes,html_notes,completed,due_on,due_at,start_at,modified_at,workspace,custom_fields.gid,custom_fields.enum_value.gid,custom_fields.number_value,'
  + TASK_CONTEXT_FIELDS;

// Version (modified_at) de chaque tâche déjà examinée sans rien à créer : le
// mode rapide ne la relit pas tant qu'elle ne change pas (mémoire du service worker).
const examinedTaskVersions = new Map();
// Échecs passagers (réseau, 429, 5xx) retentés à chaque passage, au plus ce nombre de fois par version de la tâche.
const MAX_CREATION_ATTEMPTS = 5;

function escapeXml(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function newEventTimes(times) {
  const result = eventTimesFor(times);
  for (const part of [result.start, result.end]) {
    for (const key of Object.keys(part)) if (part[key] === null) delete part[key];
  }
  return result;
}

// Valeur de la colonne « Agenda » pour un agenda Google, si la tâche a cette
// colonne (projet coché) ; sinon null (rien à remplir).
async function agendaValueOnTask(task, calendarId) {
  const { agendaFields = {}, excludedCalendars = [] } = await chrome.storage.local.get(['agendaFields', 'excludedCalendars']);
  // Agenda décoché dans la popup : son option est désactivée, Asana la refuserait.
  if (excludedCalendars.includes(calendarId)) return null;
  const entry = agendaFields[task.workspace?.gid];
  if (!entry || !(task.custom_fields || []).some((field) => field.gid === entry.fieldGid)) return null;
  const optionGid = Object.entries(entry.optionToCalendar || {})
    .find(([, linkedCalendarId]) => linkedCalendarId === calendarId)?.[0];
  return optionGid ? { fieldGid: entry.fieldGid, optionGid } : null;
}

// Événement déjà créé pour cette tâche (tentative précédente interrompue avant
// l'ajout de la ligne GCAL-ID) : retrouvé par asanaTaskId, jamais par titre.
// L'agenda visé d'abord, puis les autres, un par un.
async function findEventForTask(taskGid, preferredCalendarId) {
  const calendars = await writableCalendars();
  const ordered = [
    ...calendars.filter((calendar) => calendar.id === preferredCalendarId),
    ...calendars.filter((calendar) => calendar.id !== preferredCalendarId),
  ];
  for (const calendar of ordered) {
    if (syncBudgetExhausted()) {
      const error = new Error('limite d’appels atteinte, nouvel essai au passage suivant.');
      error.budget = true;
      throw error;
    }
    const items = await googleGetAll(`/calendars/${encodeURIComponent(calendar.id)}/events`, {
      privateExtendedProperty: `asanaTaskId=${taskGid}`,
    });
    const event = items.find((item) => item.status !== 'cancelled');
    if (event) return { event, calendarId: calendar.id };
  }
  return null;
}

// Tentatives de création en cours ou à retenter (lues et écrites une à une :
// plusieurs traitements peuvent s'en servir).
async function updatePendingCreations(change) {
  const { pendingEventCreations = {} } = await chrome.storage.local.get('pendingEventCreations');
  const before = JSON.stringify(pendingEventCreations);
  change(pendingEventCreations);
  if (JSON.stringify(pendingEventCreations) !== before) await chrome.storage.local.set({ pendingEventCreations });
  return pendingEventCreations;
}

// Ligne GCAL-ID ajoutée à la fin de la description, en gardant sa mise en
// forme ; avec un agenda choisi dans la page Asana, la colonne « Agenda » (si
// le projet l'a) est remplie en même temps. visio : lien Meet créé (R3), ligne
// « Visio : <lien> » ajoutée avant ; extra : autres champs de la même écriture (R8).
async function linkTaskToEvent(task, eventId, agendaValue, { visio = null, extra = {} } = {}) {
  const line = [visio && `Visio : ${visio}`, `GCAL-ID: ${eventId}`].filter(Boolean).join('\n');
  const html = task.html_notes || '';
  const inner = /^\s*<body>[\s\S]*<\/body>\s*$/.test(html)
    ? html.replace(/^\s*<body>/, '').replace(/<\/body>\s*$/, '')
    : null;
  const body = inner !== null
    ? { html_notes: `<body>${inner.trim() ? `${inner}\n` : ''}${escapeXml(line)}</body>` }
    : { notes: task.notes ? `${task.notes}\n\n${line}` : line };
  if (agendaValue) body.custom_fields = { [agendaValue.fieldGid]: agendaValue.optionGid };
  await asanaRequest('PUT', `/tasks/${task.gid}`, { body: { ...body, ...extra } });
}

// Commentaire ajouté une seule fois, même si la tâche est modifiée plusieurs fois.
async function remindDueDate(task) {
  const { dueReminders = {} } = await chrome.storage.local.get('dueReminders');
  if (dueReminders[task.gid]) return 0;
  const stories = await asanaGetAll(`/tasks/${task.gid}/stories`, { opt_fields: 'text,resource_subtype' });
  const alreadyThere = stories.some((story) =>
    story.resource_subtype === 'comment_added' && story.text?.trim() === DUE_DATE_REMINDER);
  if (!alreadyThere) {
    await asanaRequest('POST', `/tasks/${task.gid}/stories`, { body: { text: DUE_DATE_REMINDER } });
  }
  dueReminders[task.gid] = new Date().toISOString();
  await chrome.storage.local.set({ dueReminders });
  return alreadyThere ? 0 : 1;
}

// Renvoie le nombre de modifications faites ; lève une erreur pour retenter.
// seen.version : version (modified_at) relue, pour noter un échec.
async function createEventForTask(taskGid, projectGid, pairs, seen = {}) {
  // Une tâche qui a déjà été liée ne recrée jamais d'événement d'elle-même.
  if (pairs[taskGid]) return 0;
  // Relecture : état à jour et description en texte enrichi.
  const task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: TASK_CREATE_FIELDS } });
  seen.version = task.modified_at;
  if (task.completed || parseGcalId(task.notes)) return 0;

  // D2 : seulement avec une échéance qui a une heure.
  const times = task.due_at ? timesFromTask(task) : null;
  const agenda = await agendaOptionOfTask(task);
  let calendarId = agenda.calendarId;
  let agendaToSet = null;
  if (agenda.optionGid) {
    if (!calendarId) {
      throw new Error('la valeur « Agenda » ne correspond à aucun agenda Google connu : cliquez sur « Actualiser » dans la popup.');
    }
    if (!times) return remindDueDate(task);
  } else {
    // Sans « Agenda » : seulement un agenda choisi dans la page Asana, et avec
    // une échéance. Rien de choisi : aucun agenda.
    const { taskCalendarChoices = {} } = await chrome.storage.local.get('taskCalendarChoices');
    calendarId = taskCalendarChoices[taskGid]?.calendarId;
    if (!calendarId || !times) return 0;
    const calendars = await writableCalendars();
    if (!calendars.some((calendar) => calendar.id === calendarId)) {
      throw new Error('l’agenda choisi n’existe plus ou n’est plus modifiable : choisissez-en un autre.');
    }
    agendaToSet = await agendaValueOnTask(task, calendarId);
  }

  // Un événement n'a pu être créé que si une tentative précédente est allée
  // jusqu'à la création : c'est seulement dans ce cas qu'on le cherche.
  const { pendingEventCreations = {}, addMeetToAsanaEvents } = await chrome.storage.local.get(['pendingEventCreations', 'addMeetToAsanaEvents']);
  let found = pendingEventCreations[taskGid]?.attempted ? await findEventForTask(task.gid, calendarId) : null;
  // R4 : responsable autre que la personne connectée → invité (sendUpdatesFor prévient).
  const guest = await assigneeGuestEmail(task);
  if (!found) {
    // Tentative notée avant la création : si le traitement s'arrête juste
    // après, la tentative suivante cherchera l'événement au lieu d'en créer un second.
    await updatePendingCreations((pending) => {
      pending[taskGid] = { ...(pending[taskGid] || { projectGid, name: task.name, since: new Date().toISOString() }), attempted: true };
    });
    // D2 : titre « <projet> – <tâche> », description complète ; couleur de l'agenda (jamais de colorId).
    const eventBody = {
      summary: eventTitleForTask(task, { origin: 'asana', projectGid }),
      description: asanaEventDescription(task, projectGid),
      ...newEventTimes(times),
      ...(guest ? { attendees: [{ email: guest }] } : {}),
      // R3 (réglage addMeetToAsanaEvents, désactivé par défaut) : lien Google Meet.
      ...(addMeetToAsanaEvents === true
        ? { conferenceData: { createRequest: { requestId: `asana-${task.gid}-${Date.now()}`, conferenceSolutionKey: { type: 'hangoutsMeet' } } } }
        : {}),
      extendedProperties: { private: { asanaTaskId: task.gid } },
    };
    const sendUpdates = await sendUpdatesFor(eventBody, calendarId);
    const path = `/calendars/${encodeURIComponent(calendarId)}/events`;
    let event;
    try {
      event = await googleRequest('POST', path, {
        query: { sendUpdates, ...(eventBody.conferenceData ? { conferenceDataVersion: 1 } : {}) },
        body: eventBody,
      });
    } catch (error) {
      if (error.status !== 400 || !eventBody.conferenceData) throw error;
      // Agenda qui refuse Google Meet : une seule nouvelle tentative, sans visio.
      delete eventBody.conferenceData;
      event = await googleRequest('POST', path, { query: { sendUpdates }, body: eventBody });
    }
    found = { event, calendarId };
  }
  // shortcut: lien Meet encore « en préparation » dans la réponse de Google : pas de ligne Visio, à relire au passage suivant si cela arrive en vrai.
  const visio = addMeetToAsanaEvents === true ? eventVideoLink(found.event) : null;
  await linkTaskToEvent(task, found.event.id, agendaToSet, { visio });

  // Choix fait dans la page Asana : réalisé, il n'a plus à être gardé.
  const { taskCalendarChoices = {} } = await chrome.storage.local.get('taskCalendarChoices');
  if (taskCalendarChoices[task.gid]) {
    delete taskCalendarChoices[task.gid];
    await chrome.storage.local.set({ taskCalendarChoices });
  }

  await updatePendingCreations((pending) => {
    delete pending[task.gid];
  });

  const optionGid = agenda.optionGid || agendaToSet?.optionGid || null;
  pairs[task.gid] = {
    eventId: found.event.id,
    calendarId: found.calendarId,
    projectGid,
    workspaceGid: task.workspace?.gid ?? null,
    name: task.name,
    origin: 'asana',
    // Sous-tâche hors projet trouvée par la découverte (R6) : suivie par tâche (webhook du serveur).
    ...(!projectGid && task.parent?.gid ? { parentGid: task.parent.gid } : {}),
    // R4 : invité ajouté par l'extension (seul retiré si le responsable change).
    invitedEmail: guest && (found.event.attendees || []).some((attendee) => attendee.email?.toLowerCase() === guest) ? guest : null,
    // Si l'événement retrouvé n'est pas dans l'agenda choisi, le cycle suivant le déplacera.
    // Nom et description notés tels qu'écrits : rien n'est réécrit au passage suivant.
    synced: {
      date: timesKey(timesFromEvent(found.event)),
      agendaOptionGid: found.calendarId === calendarId ? optionGid : null,
      estimate: estimateHoursOf(task),
      name: task.name,
      completed: false,
      notesHash: await hashText(asanaEventDescription(task, projectGid)),
      ...(guest !== undefined ? { guest } : {}),
    },
  };
  return 1;
}

// Traite les tâches détectées par le cycle ({ [taskGid]: { projectGid, name, version } })
// et celles à retenter.
async function createEventsForTasks(detected, pairs) {
  const { pendingEventCreations = {} } = await chrome.storage.local.get('pendingEventCreations');
  // Échec noté (failedVersion) : retentée seulement quand la tâche a changé.
  const toProcess = new Map(Object.entries(pendingEventCreations).filter(([, entry]) => !entry.failedVersion));
  for (const [taskGid, info] of detected) {
    const entry = pendingEventCreations[taskGid];
    if (entry?.failedVersion) {
      if (!info.version || info.version === entry.failedVersion) continue;
    // Déjà examinée dans cet état (mode rapide) : rien de neuf.
    } else if (info.version && examinedTaskVersions.get(taskGid) === info.version && !entry) continue;
    toProcess.set(taskGid, info);
  }

  let updates = 0;
  const queue = [...toProcess];
  for (let index = 0; index < queue.length; index++) {
    const [taskGid, { projectGid, name, version }] = queue[index];
    // Limite d'appels (serveur) : les tâches restantes sont gardées pour le traitement suivant.
    if (syncBudgetExhausted()) {
      await updatePendingCreations((pending) => {
        for (const [restGid, rest] of queue.slice(index)) {
          pending[restGid] = pending[restGid] || { projectGid: rest.projectGid, name: rest.name, since: new Date().toISOString() };
        }
      });
      requestSyncContinuation();
      break;
    }
    const seen = {};
    try {
      const made = await createEventForTask(taskGid, projectGid, pairs, seen);
      updates += made;
      await updatePendingCreations((pending) => {
        delete pending[taskGid];
      });
      if (version) examinedTaskVersions.set(taskGid, version);
      if (made) await chrome.storage.local.set({ pairs });
    } catch (error) {
      if (error.budget) {
        await updatePendingCreations((pending) => {
          pending[taskGid] = pending[taskGid] || { projectGid, name, since: new Date().toISOString() };
        });
        requestSyncContinuation();
        continue;
      }
      // Passager (réseau, 429, 5xx) : retenté au passage suivant, au plus MAX_CREATION_ATTEMPTS fois.
      // Sinon (400, 403, 404, 410, réglage à corriger…) : retenté seulement après une modification de la tâche.
      const transient = error.status === 429 || error.status >= 500 || (!error.status && error.name === 'TypeError');
      const failedVersion = seen.version || version || 'inconnue';
      let capped = false;
      await updatePendingCreations((pending) => {
        const entry = pending[taskGid] || { projectGid, name, since: new Date().toISOString() };
        // Tâche supprimée ou inaccessible avant toute création : rien à retrouver, oubliée.
        if (!entry.attempted && [403, 404, 410].includes(error.status)) {
          delete pending[taskGid];
          return;
        }
        // Une tentative est allée jusqu'à la création (attempted) : jamais oubliée, le passage
        // suivant cherchera l'événement déjà créé au lieu d'en créer un second.
        const attempts = (entry.failedVersion ? 0 : entry.attempts || 0) + 1;
        capped = transient && attempts >= MAX_CREATION_ATTEMPTS;
        pending[taskGid] = { ...entry, attempts, failedVersion: transient && !capped ? undefined : failedVersion };
        if (!pending[taskGid].failedVersion) delete pending[taskGid].failedVersion;
      });
      if (version) examinedTaskVersions.set(taskGid, version);
      if (capped) {
        await logError('Asana → Google Agenda', `Tâche « ${name || taskGid} » : ${MAX_CREATION_ATTEMPTS} essais sans succès (${error.message}). Plus de nouvel essai tant que la tâche n’est pas modifiée.`);
      } else if (error.status !== 404) {
        await logError('Asana → Google Agenda', `Tâche « ${name || taskGid} » : ${error.message}`);
      }
    }
  }
  return updates;
}
