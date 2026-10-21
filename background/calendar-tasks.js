// Google Agenda → Asana : création d'une tâche quand un événement est
// enregistré avec un « Projet Asana » choisi dans la page Google Agenda.
//
// L'identifiant d'un nouvel événement n'est pas visible dans la page : au
// choix du projet, on note les événements récents de la personne ; après
// l'enregistrement, le seul nouvel événement apparu est celui à lier. Pour un
// événement existant, on note sa date de modification et on attend qu'elle
// change. Les données de la tâche viennent de l'API Calendar, pas de la page.
//
// Événement récurrent (événement principal, avec `recurrence`) : une tâche par
// occurrence des 4 semaines à venir, chacune liée à l'identifiant de son
// occurrence (« <série>_20261012T140000Z »). Le lien de série permet au cycle
// de synchronisation de créer au fil du temps les tâches des occurrences qui
// entrent dans ces 4 semaines (extendLinkedSeries). Une seule occurrence
// enregistrée (recurringEventId, sans `recurrence`) donne une seule tâche.
//
// Section choisie (« Projet › Section ») : la tâche est créée dans le projet,
// puis ajoutée à la section (POST /sections/{gid}/addTask, couvert par
// l'autorisation tasks:write ; « memberships » à la création n'est pas
// documenté avec les autorisations demandées). Si l'ajout échoue, la tâche
// reste dans le projet, liée, et l'erreur est signalée.
//
// Événement déjà lié, enregistré depuis la page complète avec un autre projet
// ou une autre section : la tâche est DÉPLACÉE, jamais supprimée (ajoutée au
// nouveau projet, puis retirée de l'ancien ; ou changée de section). Pour une
// occurrence d'une série liée, le changement vaut pour toute la série : le lien
// de série prend le nouveau projet et chaque tâche d'occurrence est mise dans
// la file pendingTaskMoves, traitée par le cycle de synchronisation (sync.js)
// dans la limite d'appels.
//
// Stockage :
//   chrome.storage.session  calendarSaves { [token]: { since, knownIds, edited, consumed, at } }
//   chrome.storage.local    pairs         paires tâche ↔ événement (voir sync.js)
//   chrome.storage.local    seriesLinks   { [id de la série]: { calendarId, projectGid, projectName, workspaceGid, sectionGid?, name, since,
//                                           checkedAt, pendingDeletion?: { since }, broken?: { at, message } } }
//                           checkedAt : dernier passage terminé ou en échec (ms), null = à faire au prochain cycle ;
//                           sectionGid : section des tâches des occurrences créées ensuite ;
//                           taskFields? : responsable, durée, priorité choisis à la création (taskFieldsFrom).
//   chrome.storage.local    pendingTaskMoves { [taskGid]: { projectGid, sectionGid, fromProjectGid, workspaceGid,
//                                           eventId, name, since, attempts } } : tâches à déplacer (objet simple)

// Fenêtre large pour tolérer un décalage entre l'horloge du PC et Google.
const SAVE_BASELINE_WINDOW_MS = 10 * 60 * 1000;
const SAVE_FALLBACK_WINDOW_MS = 60 * 1000;
// Vérifications rapprochées au début : l'événement apparaît en général en ~1 s.
const SAVED_EVENT_POLL_DELAYS_MS = [700, 800, 1000, 1500, 2000, 2500, 3000, 4000];
// Événement existant non lié : enregistrement attendu au plus environ 6 s.
const EDITED_EVENT_POLL_DELAYS_MS = SAVED_EVENT_POLL_DELAYS_MS.slice(0, 5);
const SAVE_RECORD_TTL_MS = 60 * 60 * 1000;
// Réponses allégées : seuls ces champs servent à repérer le nouvel événement.
const RECENT_EVENT_FIELDS = 'items(id,status,created,creator(self,email),extendedProperties(private)),nextPageToken';
// Série liée : tâches des occurrences des 4 semaines à venir, horizon prolongé
// au plus une fois par heure.
const SERIES_HORIZON_MS = 28 * 24 * 60 * 60 * 1000;
const SERIES_EXTEND_INTERVAL_MS = 60 * 60 * 1000;

async function writableCalendars() {
  const { googleCalendars: local = [], serverState } = await chrome.storage.local.get(['googleCalendars', 'serverState']);
  // Mode serveur (extension) : la liste du serveur, tenue à jour ; la copie
  // locale n'est plus relue et ignorerait un agenda créé depuis.
  const googleCalendars = serverState?.view?.googleCalendars?.length ? serverState.view.googleCalendars : local;
  if (!googleCalendars.length) {
    throw new Error('aucun agenda Google en cache : connectez Google Agenda puis cliquez sur « Actualiser ».');
  }
  return googleCalendars;
}

async function getSaveRecord(token) {
  const { calendarSaves = {} } = await chrome.storage.session.get('calendarSaves');
  return calendarSaves[token] || null;
}

async function setSaveRecord(token, record) {
  const { calendarSaves = {} } = await chrome.storage.session.get('calendarSaves');
  for (const [key, value] of Object.entries(calendarSaves)) {
    if (Date.now() - value.at > SAVE_RECORD_TTL_MS) delete calendarSaves[key];
  }
  calendarSaves[token] = { ...record, at: Date.now() };
  await chrome.storage.session.set({ calendarSaves });
}

// Événements créés par la personne et modifiés depuis `since`, tous agendas
// confondus (identifiants seulement).
async function recentOwnEvents(calendars, since) {
  // creator.self n'est vrai que sur l'agenda principal (« le créateur est cet
  // agenda ») : sur un agenda secondaire, le créateur se reconnaît à l'adresse
  // du compte (= ID de l'agenda principal).
  const { googleAccount } = await chrome.storage.local.get('googleAccount');
  const ownEmails = new Set([googleAccount?.email, ...calendars.filter((calendar) => calendar.primary).map((calendar) => calendar.id)].filter(Boolean));
  const isOwn = (creator) => creator?.self === true || ownEmails.has(creator?.email);
  const results = await Promise.allSettled(calendars.map(async (calendar) => {
    const items = await googleGetAll(`/calendars/${encodeURIComponent(calendar.id)}/events`, {
      updatedMin: new Date(since).toISOString(),
      showDeleted: false,
      fields: RECENT_EVENT_FIELDS,
    });
    return items
      .filter((event) => isOwn(event.creator) && event.status !== 'cancelled')
      .map((event) => ({ event, calendarId: calendar.id }));
  }));
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length === results.length) throw failures[0].reason;
  return results.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
}

// Événements et séries déjà liés (une série liée compte par son événement principal).
async function linkedEventIds() {
  const { pairs = {}, seriesLinks = {} } = await chrome.storage.local.get(['pairs', 'seriesLinks']);
  return new Set([...Object.values(pairs).map((pair) => pair.eventId), ...Object.keys(seriesLinks)]);
}

// « eid » des adresses Google Agenda : base64 de « <id événement> <agenda> »,
// l'agenda étant parfois abrégé (@m = @gmail.com, @g = @group.calendar.google.com).
function decodeEventEid(eid) {
  const base64 = eid.replace(/-/g, '+').replace(/_/g, '/');
  const decoded = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const [eventId, calendarRef = ''] = decoded.split(' ');
  if (!eventId) throw new Error('identifiant d’événement illisible dans l’adresse de la page.');
  const expandedRef = calendarRef.replace(/@m$/, '@gmail.com').replace(/@g$/, '@group.calendar.google.com');
  return { eventId, calendarRefs: [calendarRef, expandedRef] };
}

// Événement existant ouvert dans la page complète d'édition.
async function locateEditedEvent(eid) {
  const { eventId, calendarRefs } = decodeEventEid(eid);
  const calendars = await writableCalendars();
  // L'agenda inscrit dans l'adresse d'abord, même absent de la liste gardée
  // (agenda tout juste créé) ; puis les autres agendas modifiables.
  const ordered = [
    ...[...new Set(calendarRefs.filter((ref) => ref.includes('@') || calendars.some((calendar) => calendar.id === ref)))].map((id) => ({ id })),
    ...calendars.filter((calendar) => !calendarRefs.includes(calendar.id)),
  ];
  for (const calendar of ordered) {
    let event;
    try {
      event = await getEventOrNull(calendar.id, eventId);
    } catch (error) {
      // Agenda de l'adresse non accessible (lecture seule, autre compte) : on passe aux suivants.
      if (error.status === 403) continue;
      throw error;
    }
    if (event && event.status !== 'cancelled') return { event, calendarId: calendar.id };
  }
  return null;
}

// Relevé fait à l'ouverture de l'éditeur, bien avant l'enregistrement. Une
// demande de création arrivée avant la fin du relevé l'attend (voir
// handleCalendarSave).
const preparingSaves = new Map();

function prepareCalendarSave(token, eventRef) {
  const run = (async () => {
    // Relevé Google seulement : en mode serveur, Asana n'est connecté que sur le serveur.
    const { googleConnected } = await chrome.storage.local.get('googleConnected');
    if (googleConnected !== true) return;
    if (eventRef) {
      const found = await locateEditedEvent(eventRef);
      await setSaveRecord(token, {
        edited: found ? { eventId: found.event.id, calendarId: found.calendarId, updated: found.event.updated } : null,
        consumed: false,
      });
      return;
    }
    const calendars = await writableCalendars();
    const since = Date.now() - SAVE_BASELINE_WINDOW_MS;
    const existing = await recentOwnEvents(calendars, since);
    await setSaveRecord(token, {
      since,
      knownIds: existing.map(({ event }) => event.id),
      // Fin du relevé : s'il s'est terminé après l'enregistrement, il peut
      // contenir le nouvel événement (voir handleCalendarSave).
      preparedAt: Date.now(),
      consumed: false,
    });
  })();
  preparingSaves.set(token, run);
  run.catch(() => {}).then(() => {
    if (preparingSaves.get(token) === run) preparingSaves.delete(token);
  });
  return run;
}

async function findCreatedEvent(record, savedAt) {
  let calendars = await writableCalendars();
  let listRefreshed = false;
  // Sans relevé préalable (préparation échouée), on se limite aux événements très récents.
  const since = record?.since ?? savedAt - SAVE_FALLBACK_WINDOW_MS;
  const known = new Set(record?.knownIds || []);
  const linked = await linkedEventIds();

  for (const delay of SAVED_EVENT_POLL_DELAYS_MS) {
    await sleep(delay);
    const candidates = new Map();
    for (const found of await recentOwnEvents(calendars, since)) {
      const { event } = found;
      // Les événements créés par l'extension depuis Asana portent asanaTaskId.
      if (known.has(event.id) || linked.has(event.id) || event.extendedProperties?.private?.asanaTaskId) continue;
      if (Date.parse(event.created) < since) continue;
      candidates.set(event.id, found);
    }
    if (candidates.size > 1) {
      throw new Error('plusieurs événements viennent d’être créés : impossible de savoir lequel lier, aucune tâche créée.');
    }
    if (candidates.size === 1) {
      // Relecture complète (titre, lieu, description…) du seul événement retenu.
      const [{ event, calendarId }] = candidates.values();
      const full = await getEventOrNull(calendarId, event.id);
      if (full && full.status !== 'cancelled') return { event: full, calendarId };
    }
    // Rien encore : l'événement est peut-être dans un agenda tout juste créé,
    // absent de la liste gardée. Liste relue chez Google, une fois.
    if (!candidates.size && !listRefreshed) {
      listRefreshed = true;
      calendars = await fetchGoogleCalendars().catch(() => calendars);
    }
  }
  throw new Error('événement enregistré introuvable dans Google Agenda : aucune tâche créée.');
}

// Événement existant non lié : on attend que sa date de modification change
// (la modification est enregistrée), au plus environ 6 s, puis on prend son
// état actuel (enregistré sans changement : seul le projet a été choisi). Si
// Google mettait plus longtemps à enregistrer un nouveau titre, la tâche
// garderait l'ancien.
async function findEditedEvent(eid, record) {
  const edited = record?.edited;
  if (!edited) {
    await sleep(3000);
    const found = await locateEditedEvent(eid);
    if (!found) throw new Error('événement modifié introuvable dans vos agendas modifiables : aucune tâche créée.');
    return found;
  }
  let latest = null;
  for (const delay of EDITED_EVENT_POLL_DELAYS_MS) {
    await sleep(delay);
    const event = await getEventOrNull(edited.calendarId, edited.eventId);
    if (event && event.status !== 'cancelled') latest = { event, calendarId: edited.calendarId };
    if (latest && latest.event.updated !== edited.updated) return latest;
  }
  // Enregistré sans changement (seul le projet a été choisi) : état actuel.
  if (latest) return latest;
  const found = await locateEditedEvent(eid);
  if (!found) throw new Error('événement modifié introuvable dans vos agendas modifiables : aucune tâche créée.');
  return found;
}

function isLinkedForSave(eventRef, linked) {
  if (typeof serverModeActive !== 'undefined' && serverModeActive) return linked === true;
  return isLinkedEventRef(eventRef);
}

// Événement de la page d'édition déjà lié d'après les liaisons enregistrées
// ici (mode local ; en mode serveur, elles sont sur le serveur et la page le
// signale avec « linked »).
async function isLinkedEventRef(eventRef) {
  try {
    const { eventId } = decodeEventEid(eventRef);
    const { pairs = {}, seriesLinks = {} } = await chrome.storage.local.get(['pairs', 'seriesLinks']);
    if (Object.values(pairs).some((pair) => !pair.broken && pair.eventId === eventId)) return true;
    const seriesId = eventId.replace(/_\d{8}(T\d{6}Z)?$/, '');
    return [seriesLinks[seriesId], seriesLinks[eventId]].some((link) => link && !link.broken);
  } catch (error) {
    return false;
  }
}

// Événement lié : son état après l'enregistrement est inutile au déplacement
// de sa tâche (la date suit par la synchronisation, le titre n'est jamais
// reporté de Google vers Asana) : une seule lecture, sans attendre Google.
async function currentEditedEvent(eid, record) {
  const edited = record?.edited;
  if (edited) {
    const event = await getEventOrNull(edited.calendarId, edited.eventId);
    if (event && event.status !== 'cancelled') return { event, calendarId: edited.calendarId };
  }
  const found = await locateEditedEvent(eid);
  if (!found) throw new Error('événement modifié introuvable dans vos agendas modifiables : aucune tâche créée.');
  return found;
}

// Les descriptions saisies dans Google Agenda sont en HTML ; Asana reçoit du texte.
function htmlToText(html) {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<a\s[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (match, href, text) => {
      const label = text.replace(/<[^>]+>/g, '').trim();
      return !label || label === href ? href : `${label} (${href})`;
    })
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, '\'')
    .replace(/&#(\d+);/g, (match, code) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function eventVideoLink(event) {
  return event.hangoutLink
    || event.conferenceData?.entryPoints?.find((entry) => entry.entryPointType === 'video')?.uri
    || null;
}

// Date et heures de l'événement, en toutes lettres, dans le fuseau TIME_ZONE.
function eventWhenText(event) {
  const times = timesFromEvent(event);
  if (!times) return null;
  const day = (iso, timeZone = TIME_ZONE) => new Intl.DateTimeFormat('fr-CA', { timeZone, dateStyle: 'full' }).format(new Date(iso));
  if (times.kind === 'date') return `${day(`${times.value}T12:00:00Z`, 'UTC')} (toute la journée)`;
  const hour = (iso) => new Intl.DateTimeFormat('fr-CA', { timeZone: TIME_ZONE, timeStyle: 'short' }).format(new Date(iso));
  return day(times.start) === day(times.end)
    ? `${day(times.start)}, ${hour(times.start)} – ${hour(times.end)}`
    : `${day(times.start)}, ${hour(times.start)} – ${day(times.end)}, ${hour(times.end)}`;
}

// En-tête (repris par EVENT_HEADER_LINE, sync.js) : date, lieu, visio, invités,
// lien vers l'événement ; puis la description et la ligne GCAL-ID.
function taskNotesFromEvent(event) {
  const header = [];
  const when = eventWhenText(event);
  if (when) header.push(`Date : ${when}`);
  if (event.location) header.push(`Lieu : ${event.location}`);
  const videoLink = eventVideoLink(event);
  if (videoLink) header.push(`Visio : ${videoLink}`);
  const guests = (event.attendees || []).filter((attendee) => !attendee.self && !attendee.resource)
    .map((attendee) => attendee.displayName || attendee.email).filter(Boolean);
  if (guests.length) header.push(`Invités : ${guests.join(', ')}`);
  if (event.htmlLink) header.push(`Événement Google Agenda : ${event.htmlLink}`);
  return [header.join('\n'), htmlToText(event.description || ''), `GCAL-ID: ${event.id}`]
    .filter(Boolean)
    .join('\n\n');
}

// Colonnes « Agenda », « Durée estimé », « Estimated time » et « L&M Priorité » du
// projet, lues en un seul appel. Renvoie { agenda, duration, estimatedTime, priority } :
// agenda = { fieldGid, optionGid } si le projet porte le champ et que l'agenda a son
// option ; duration / estimatedTime / priority = true si le projet a ce champ (fields.js).
async function projectFieldsForTask(project, calendarId, taskName) {
  const { agendaFields = {}, excludedCalendars = [] } = await chrome.storage.local.get(['agendaFields', 'excludedCalendars']);
  let fields;
  try {
    const settings = await asanaGetAll(`/projects/${project.gid}/custom_field_settings`, {
      opt_fields: 'custom_field.gid',
    });
    fields = settings.map((setting) => setting.custom_field).filter(Boolean);
  } catch (error) {
    // Colonnes illisibles : la tâche est créée quand même, sans ces valeurs.
    await logError('Google Agenda → Asana', `Tâche « ${taskName} » créée sans « Agenda » ni « Durée estimé » : colonnes du projet « ${project.name} » illisibles (${error.message}).`);
    return { agenda: null, duration: false, priority: false };
  }

  let agenda = null;
  // Agenda décoché dans la popup : son option est désactivée dans Asana.
  if (!excludedCalendars.includes(calendarId)) {
    const entry = agendaFields[project.workspaceGid];
    const optionGid = entry && Object.entries(entry.optionToCalendar || {})
      .find(([, linkedCalendarId]) => linkedCalendarId === calendarId)?.[0];
    if (entry && optionGid && fields.some((field) => field.gid === entry.fieldGid)) {
      agenda = { fieldGid: entry.fieldGid, optionGid };
    } else {
      await logError('Google Agenda → Asana', `Tâche « ${taskName} » créée sans valeur « Agenda » : le projet « ${project.name} » n’a pas encore la colonne « Agenda » (cochez-le dans la popup) ou l’agenda n’a pas d’option.`);
    }
  }
  return {
    agenda,
    duration: fields.some((field) => field.gid === DURATION_FIELD_GID),
    estimatedTime: fields.some((field) => field.gid === ESTIMATED_TIME_FIELD_GID),
    priority: fields.some((field) => field.gid === PRIORITY_FIELD_GID),
  };
}

// Tâche ajoutée à une section de son projet. Un échec ne recrée rien : la
// tâche est déjà dans le projet et reste liée.
async function addTaskToSection(taskGid, sectionGid, taskName) {
  try {
    await asanaRequest('POST', `/sections/${sectionGid}/addTask`, { body: { task: taskGid } });
    return true;
  } catch (error) {
    await logError('Google Agenda → Asana', `Tâche « ${taskName} » créée hors de la section choisie : ${error.message}`);
    return false;
  }
}

// `fields` déjà calculé (occurrences d'une même série) : le projet n'est pas
// relu. `sectionGid` : section choisie (la tâche y est ajoutée après sa création).
// `taskFields` (choix de la page, seulement les clés présentes, voir
// taskFieldsFrom) : assigneeGid, estimateHours (à défaut la durée de
// l'événement), priorityOptionGid.
async function createTaskFromEvent(event, calendarId, project, fields, sectionGid = null, parentGid = null, taskFields = {}) {
  const name = event.summary?.trim() || '(Sans titre)';
  const body = { name, projects: [project.gid], notes: taskNotesFromEvent(event) };
  if (Object.hasOwn(taskFields, 'assigneeGid')) body.assignee = taskFields.assigneeGid;
  // D1 : start_at = début, due_at = fin ; toute la journée : due_on seulement.
  const times = timesFromEvent(event);
  if (times?.kind === 'dateTime') {
    if (times.start < times.end) body.start_at = times.start;
    body.due_at = times.end;
  } else if (times) body.due_on = times.value;

  if (fields === undefined) fields = await projectFieldsForTask(project, calendarId, name);
  const customFields = {};
  if (fields.agenda) customFields[fields.agenda.fieldGid] = fields.agenda.optionGid;
  // « Durée estimé » en heures : celle choisie, sinon celle d'un événement avec heure.
  const hours = typeof taskFields.estimateHours === 'number' ? Math.round(taskFields.estimateHours * 100) / 100
    : times?.kind === 'dateTime' ? hoursFromMinutes(minutesBetween(times.start, times.end)) : null;
  if (fields.duration && hours !== null) Object.assign(customFields, durationFieldsFor(hours, fields.estimatedTime));
  if (fields.priority && taskFields.priorityOptionGid) customFields[PRIORITY_FIELD_GID] = taskFields.priorityOptionGid;
  const estimate = customFields[DURATION_FIELD_GID] > 0 ? customFields[DURATION_FIELD_GID] : null;

  if (parentGid) {
    // D5 : sous-tâche créée sous sa tâche parente, puis ajoutée aussi au projet
    // (colonnes « Agenda », « Durée estimé », « L&M Priorité »). Un échec la
    // laisse sous sa tâche parente, liée, et il est signalé.
    delete body.projects;
    const task = await asanaRequest('POST', `/tasks/${parentGid}/subtasks`, { body, query: { opt_fields: 'gid,name' } });
    let inProject = false;
    try {
      await asanaRequest('POST', `/tasks/${task.gid}/addProject`, {
        body: { project: project.gid, ...(sectionGid ? { section: sectionGid } : {}) },
      });
      inProject = true;
      if (Object.keys(customFields).length) await asanaRequest('PUT', `/tasks/${task.gid}`, { body: { custom_fields: customFields } });
    } catch (error) {
      await logError('Google Agenda → Asana', inProject
        ? `Sous-tâche « ${name} » ajoutée au projet sans ses colonnes (« Agenda », « Durée estimé », « L&M Priorité ») : ${error.message}`
        : `Sous-tâche « ${name} » créée sous sa tâche parente mais pas ajoutée au projet « ${project.name} » : ${error.message}`);
    }
    return {
      task,
      parentGid,
      inProject,
      agendaOptionGid: inProject ? fields.agenda?.optionGid ?? null : null,
      sectionGid: inProject ? sectionGid : null,
      estimate: inProject ? estimate : null,
    };
  }

  if (Object.keys(customFields).length) body.custom_fields = customFields;
  const task = await asanaRequest('POST', '/tasks', { body, query: { opt_fields: 'gid,name' } });
  const inSection = sectionGid ? await addTaskToSection(task.gid, sectionGid, name) : false;
  return { task, agendaOptionGid: fields.agenda?.optionGid ?? null, sectionGid: inSection ? sectionGid : null, estimate };
}

// Paire d'un événement (ou d'une occurrence) et de sa nouvelle tâche.
// `created` : résultat de createTaskFromEvent ; `seriesStart` : début de la
// série d'une occurrence, s'il est connu.
function newPair(event, calendarId, project, created, seriesStart) {
  return {
    eventId: event.id,
    calendarId,
    // Sous-tâche : dans le projet de sa tâche parente (D5) ; hors de tout projet
    // seulement si l'ajout a échoué (vérifiée par la vérification complète).
    projectGid: created.parentGid && !created.inProject ? null : project.gid,
    ...(created.parentGid ? { parentGid: created.parentGid, parentProjectGid: project.gid } : {}),
    workspaceGid: project.workspaceGid,
    ...(created.sectionGid ? { sectionGid: created.sectionGid } : {}),
    name: event.summary?.trim() || '(Sans titre)',
    // Occurrence d'une série : série, début d'origine et début de la série (voir sync.js).
    ...occurrenceFields(event),
    ...(event.recurringEventId && seriesStart ? { seriesStart } : {}),
    // État commun de départ : heures de l'événement, « Durée estimé » écrite et
    // tâche non terminée (le « ✓ » suit même avant le premier passage, sync.js).
    synced: { date: timesKey(timesFromEvent(event)), agendaOptionGid: created.agendaOptionGid, estimate: created.estimate ?? null, completed: false },
  };
}

// Création de la tâche (ou des tâches d'une série) et enregistrement des
// paires, sous le verrou des paires (pas d'écriture concurrente avec le cycle
// de synchronisation). Options : sectionGid (section choisie) ; move
// (événement existant, page complète) : un événement déjà lié voit sa tâche
// déplacée au lieu d'être refusé ; taskFields (responsable, durée, priorité,
// voir taskFieldsFrom) : à la création, ou mis à jour sur la tâche déjà liée.
// Renvoie { taskGid, taskName } (taskGid null pour une série).
async function createLinkedTask({ event, calendarId }, project, token, { sectionGid = null, move = false, parentGid = null, taskFields = {} } = {}) {
  const title = event.summary?.trim() || '(Sans titre)';
  const link = await existingLink(event, calendarId);
  if (parentGid && (event.recurrence || link?.seriesLink)) {
    throw new Error(`« ${title} » est une série : elle ne peut pas être mise en sous-tâche (choisissez « Aucune » dans « Sous-tâche de »).`);
  }
  let result = { taskGid: null, taskName: title };
  if (link && move) {
    await moveLinkedTask(link, event, project, sectionGid, parentGid);
    if (link.taskGid) {
      result = { taskGid: link.taskGid, taskName: title };
      if (Object.keys(taskFields).length) result.taskName = await updateLinkedTaskFields(link.taskGid, event.id, taskFields);
    }
  } else {
    // Sans move, une paire rompue compte aussi : jamais de seconde tâche pour
    // un même événement envoyé deux fois (plusieurs ordinateurs). Avec move,
    // une liaison rompue (tâche supprimée, ligne GCAL-ID retirée) laisse créer
    // une nouvelle tâche, à la demande de la personne.
    const refused = link || event.extendedProperties?.private?.asanaTaskId
      || (!move && (await linkedEventIds()).has(event.id));
    if (refused) {
      throw new Error(event.recurrence
        ? `la série « ${title} » est déjà liée à Asana : aucune nouvelle tâche créée.`
        : `l’événement « ${title} » est déjà lié à une tâche Asana : aucune nouvelle tâche créée.`);
    }
    if (event.recurrence) {
      await linkSeries({ event, calendarId }, project, sectionGid, taskFields);
    } else {
      // Une seule occurrence d'une série : début de la série noté (sans bloquer
      // la création s'il est illisible), pour la retrouver si Google la renumérote.
      const master = event.recurringEventId
        ? await getEventOrNull(calendarId, event.recurringEventId).catch(() => null)
        : null;
      const created = await createTaskFromEvent(event, calendarId, project, undefined, sectionGid, parentGid, taskFields);
      const { pairs = {} } = await chrome.storage.local.get('pairs');
      pairs[created.task.gid] = newPair(event, calendarId, project, created, master && seriesStartOf(master));
      await chrome.storage.local.set({ pairs });
      result = { taskGid: created.task.gid, taskName: created.task.name || title };
    }
  }
  const record = await getSaveRecord(token);
  await setSaveRecord(token, { ...record, consumed: true });
  return result;
}

// Responsable, « Durée estimé » et « L&M Priorité » choisis dans la page pour
// un événement déjà lié : la tâche est relue (sa ligne GCAL-ID doit désigner
// l'événement), seules les valeurs différentes sont écrites. Un champ absent
// de la tâche (projet sans cette colonne) est ignoré ; estimateHours null ne
// change rien. Renvoie le nom de la tâche.
async function updateLinkedTaskFields(taskGid, eventId, taskFields) {
  const task = await asanaRequest('GET', `/tasks/${taskGid}`, {
    query: { opt_fields: 'name,notes,assignee.gid,custom_fields.gid,custom_fields.enum_value.gid,custom_fields.number_value' },
  });
  if (parseGcalId(task.notes) !== eventId) {
    throw permanentError(`tâche « ${task.name || taskGid} » : sa ligne GCAL-ID ne désigne pas cet événement, elle n’est pas modifiée.`);
  }
  const body = {};
  const customFields = {};
  if (Object.hasOwn(taskFields, 'assigneeGid') && (task.assignee?.gid ?? null) !== taskFields.assigneeGid) body.assignee = taskFields.assigneeGid;
  const duration = customFieldOf(task.custom_fields, DURATION_FIELD_GID);
  if (duration && typeof taskFields.estimateHours === 'number') {
    const hours = Math.round(taskFields.estimateHours * 100) / 100;
    if (duration.number_value !== hours) Object.assign(customFields, durationFieldsFor(hours, Boolean(customFieldOf(task.custom_fields, ESTIMATED_TIME_FIELD_GID))));
  }
  const priority = customFieldOf(task.custom_fields, PRIORITY_FIELD_GID);
  if (priority && Object.hasOwn(taskFields, 'priorityOptionGid') && (priority.enum_value?.gid ?? null) !== taskFields.priorityOptionGid) {
    customFields[PRIORITY_FIELD_GID] = taskFields.priorityOptionGid;
  }
  if (Object.keys(customFields).length) body.custom_fields = customFields;
  if (Object.keys(body).length) await asanaRequest('PUT', `/tasks/${taskGid}`, { body });
  return task.name || taskGid;
}

// --- Événement déjà lié : déplacement de la tâche ------------------------------------

// Liaison d'un événement : série liée (événement principal ou occurrence), paire
// active (de préférence dans son agenda) ou événement créé depuis Asana
// (asanaTaskId). null : pas lié.
async function existingLink(event, calendarId) {
  const { pairs = {}, seriesLinks = {} } = await chrome.storage.local.get(['pairs', 'seriesLinks']);
  const seriesId = event.recurringEventId || event.id;
  if (seriesLinks[seriesId] && !seriesLinks[seriesId].broken) return { seriesId, seriesLink: seriesLinks[seriesId] };
  const matches = Object.entries(pairs).filter(([, pair]) => !pair.broken && pair.eventId === event.id);
  const [taskGid] = matches.find(([, pair]) => pair.calendarId === calendarId) || matches[0] || [];
  if (taskGid) return { taskGid };
  const asanaTaskId = event.extendedProperties?.private?.asanaTaskId;
  return asanaTaskId && /^\d{1,30}$/.test(asanaTaskId) ? { taskGid: asanaTaskId } : null;
}

// Erreur qui ne se corrigera pas d'elle-même (liaison absente, autre espace).
function permanentError(message) {
  const error = new Error(message);
  error.permanent = true;
  return error;
}

// Déplace la tâche liée à l'événement `eventId` vers target = { projectGid,
// sectionGid, workspaceGid }, sans jamais la supprimer : ajoutée au nouveau
// projet (dans la section choisie), puis retirée de l'ancien seulement ensuite ;
// déjà dans ce projet, elle change de section. La tâche est d'abord relue : sa
// ligne GCAL-ID doit désigner l'événement, et Asana ne déplace pas une tâche
// d'un espace de travail à l'autre. `fromProjectGid` : projet de la liaison.
// Renvoie { changed, sectionGid, parentGid } (section connue après coup, tâche parente actuelle).
async function moveTaskTo(taskGid, target, { eventId, fromProjectGid = null, name = '' }) {
  let task;
  try {
    task = await asanaRequest('GET', `/tasks/${taskGid}`, {
      query: { opt_fields: 'name,notes,workspace.gid,parent.gid,memberships.project.gid,memberships.section.gid' },
    });
  } catch (error) {
    if (error.status === 404) throw permanentError(`tâche « ${name || taskGid} » introuvable dans Asana (supprimée ?) : elle n’est pas déplacée.`);
    throw error;
  }
  const label = task.name || name || taskGid;
  if (parseGcalId(task.notes) !== eventId) {
    throw permanentError(`tâche « ${label} » : sa ligne GCAL-ID ne désigne pas cet événement, elle n’est pas déplacée.`);
  }
  if (target.workspaceGid && task.workspace?.gid && task.workspace.gid !== target.workspaceGid) {
    throw permanentError(`tâche « ${label} » : le projet choisi est dans un autre espace de travail, et Asana ne déplace pas une tâche d’un espace à l’autre. Rien n’a été modifié.`);
  }
  const memberships = (task.memberships || []).filter((membership) => membership.project?.gid);
  const projects = memberships.map((membership) => membership.project.gid);
  const current = memberships.find((membership) => membership.project.gid === target.projectGid);
  // Projet quitté : celui de la liaison s'il y figure, sinon le premier autre.
  const from = projects.includes(fromProjectGid) ? fromProjectGid : projects.find((gid) => gid !== target.projectGid);
  let changed = false;
  if (!current) {
    await asanaRequest('POST', `/tasks/${taskGid}/addProject`, {
      body: { project: target.projectGid, ...(target.sectionGid ? { section: target.sectionGid } : {}) },
    });
    changed = true;
  } else if (target.sectionGid && current.section?.gid !== target.sectionGid) {
    await asanaRequest('POST', `/sections/${target.sectionGid}/addTask`, { body: { task: taskGid } });
    changed = true;
  }
  if (from && from !== target.projectGid) {
    // Seulement après l'ajout : la tâche n'est jamais hors de tout projet. Un
    // échec la laisse dans les deux projets (signalé), jamais supprimée.
    try {
      await asanaRequest('POST', `/tasks/${taskGid}/removeProject`, { body: { project: from } });
    } catch (error) {
      await logError('Google Agenda → Asana', `Tâche « ${label} » ajoutée au nouveau projet mais pas retirée de l’ancien : ${error.message}`);
    }
    changed = true;
  }
  return { changed, sectionGid: target.sectionGid || current?.section?.gid || null, parentGid: task.parent?.gid ?? null };
}

// Paire mise à jour après un déplacement ; le projet est relu sans attendre.
function applyMoveToPair(pair, target, sectionGid) {
  pair.projectGid = target.projectGid;
  if (target.workspaceGid) pair.workspaceGid = target.workspaceGid;
  if (sectionGid) pair.sectionGid = sectionGid;
  else delete pair.sectionGid;
  markProjectHot(target.projectGid);
}

async function moveLinkedTask(link, event, project, sectionGid, parentGid = null) {
  if (link.seriesLink) {
    await moveLinkedSeries(link.seriesId, link.seriesLink, project, sectionGid);
    return;
  }
  const { pairs = {} } = await chrome.storage.local.get('pairs');
  const pair = pairs[link.taskGid] || null;
  if (parentGid || pair?.parentGid) {
    await moveLinkedSubtask(link.taskGid, pair, pairs, event, project, sectionGid, parentGid);
    return;
  }
  const target = { projectGid: project.gid, sectionGid, workspaceGid: project.workspaceGid };
  // La tâche est relue : même projet, et même section ou section non précisée,
  // rien n'est écrit (la paire a pu vieillir si la tâche a été déplacée dans Asana).
  const result = await moveTaskTo(link.taskGid, target, {
    eventId: event.id,
    fromProjectGid: pair?.projectGid ?? null,
    name: pair?.name || event.summary,
  });
  if (!pair) return;
  const before = JSON.stringify(pair);
  applyMoveToPair(pair, target, result.sectionGid);
  if (JSON.stringify(pair) !== before) await chrome.storage.local.set({ pairs });
}

// Tâche parente choisie (ou retirée) pour la tâche liée, jamais supprimée.
// D5 : sous-tâche ou non, la tâche est d'abord mise dans le projet choisi (et sa
// section) par moveTaskTo, qui la relit (ligne GCAL-ID, espace de travail) ;
// sa tâche parente change seulement ensuite. Elle ne quitte plus le projet en
// devenant sous-tâche.
async function moveLinkedSubtask(taskGid, pair, pairs, event, project, sectionGid, parentGid) {
  if (parentGid === taskGid) throw permanentError(`tâche « ${pair?.name || taskGid} » : elle ne peut pas être sa propre sous-tâche.`);
  const target = { projectGid: project.gid, sectionGid, workspaceGid: project.workspaceGid };
  const result = await moveTaskTo(taskGid, target, {
    eventId: event.id,
    fromProjectGid: pair?.projectGid ?? pair?.parentProjectGid ?? null,
    name: pair?.name || event.summary,
  });
  if (result.parentGid !== (parentGid || null)) {
    await asanaRequest('POST', `/tasks/${taskGid}/setParent`, { body: { parent: parentGid || null } });
  }
  if (!pair) return;
  if (parentGid) Object.assign(pair, { parentGid, parentProjectGid: project.gid });
  else {
    delete pair.parentGid;
    delete pair.parentProjectGid;
  }
  applyMoveToPair(pair, target, result.sectionGid);
  await chrome.storage.local.set({ pairs });
}

// Tâches ouvertes de premier niveau d'un projet, proposées comme tâches
// parentes dans Google Agenda (liste « Sous-tâche de »). Lecture seule.
const PARENT_TASKS_LIMIT = 300;

async function parentTasksForProject(projectGid) {
  const tasks = [];
  let offset;
  do {
    const page = await asanaFetch('GET', `/projects/${projectGid}/tasks`, {
      query: { completed_since: 'now', opt_fields: 'name,parent.gid', limit: 100, offset },
    });
    tasks.push(...(page.data || []).filter((task) => !task.parent && task.name?.trim()));
    offset = page.next_page?.offset;
  } while (offset && tasks.length < PARENT_TASKS_LIMIT);
  return tasks.slice(0, PARENT_TASKS_LIMIT).map((task) => ({ gid: task.gid, name: task.name.trim() }));
}

// Série liée : le changement vaut pour toute la série. Le lien prend d'abord le
// nouveau projet et la section (occurrences créées ensuite), puis chaque tâche
// d'occurrence liée rejoint la file des déplacements, traitée par le cycle de
// synchronisation dans la limite d'appels (processPendingTaskMoves).
async function moveLinkedSeries(seriesId, link, project, sectionGid) {
  if (link.workspaceGid && project.workspaceGid && link.workspaceGid !== project.workspaceGid) {
    throw new Error(`série « ${link.name} » : le projet choisi est dans un autre espace de travail, et Asana ne déplace pas une tâche d’un espace à l’autre. Rien n’a été modifié.`);
  }
  if (link.projectGid === project.gid && (!sectionGid || link.sectionGid === sectionGid)) return;
  await saveSeriesLink(seriesId, {
    ...link,
    projectGid: project.gid,
    projectName: project.name,
    workspaceGid: project.workspaceGid,
    sectionGid: sectionGid || null,
  });
  const { pairs = {} } = await chrome.storage.local.get('pairs');
  const since = new Date().toISOString();
  await updatePendingTaskMoves((pending) => {
    for (const [taskGid, pair] of Object.entries(pairs)) {
      if (pair.seriesId !== seriesId || pair.broken) continue;
      if (pair.projectGid === project.gid && (!sectionGid || pair.sectionGid === sectionGid)) continue;
      pending[taskGid] = {
        projectGid: project.gid,
        sectionGid: sectionGid || null,
        fromProjectGid: pair.projectGid ?? null,
        workspaceGid: project.workspaceGid,
        eventId: pair.eventId,
        name: pair.name || link.name,
        since,
        attempts: 0,
      };
    }
  });
  markProjectHot(project.gid);
  requestSyncContinuation();
}

// File des déplacements, lue et réécrite à chaque changement (même principe
// que pendingEventCreations).
async function updatePendingTaskMoves(change) {
  const { pendingTaskMoves = {} } = await chrome.storage.local.get('pendingTaskMoves');
  const before = JSON.stringify(pendingTaskMoves);
  change(pendingTaskMoves);
  if (JSON.stringify(pendingTaskMoves) !== before) await chrome.storage.local.set({ pendingTaskMoves });
}

// Appelé par le cycle de synchronisation (sync.js), sous le verrou des paires,
// avec son objet `pairs`. Une tâche à la fois ; limite d'appels atteinte
// (serveur) : la suite au traitement suivant. Erreur durable (tâche supprimée,
// liaison retirée, accès refusé, autre espace) : retirée de la file et
// signalée ; erreur passagère : nouvel essai au passage suivant.
async function processPendingTaskMoves(pairs) {
  const { pendingTaskMoves = {} } = await chrome.storage.local.get('pendingTaskMoves');
  let updates = 0;
  for (const [taskGid, move] of Object.entries(pendingTaskMoves)) {
    if (syncBudgetExhausted()) {
      requestSyncContinuation();
      return { updates, stopped: true };
    }
    const pair = pairs[taskGid];
    try {
      const result = await moveTaskTo(taskGid, move, {
        eventId: pair?.eventId ?? move.eventId,
        fromProjectGid: move.fromProjectGid,
        name: move.name,
      });
      if (pair) {
        applyMoveToPair(pair, move, result.sectionGid);
        await chrome.storage.local.set({ pairs });
      }
      if (result.changed) updates++;
      await updatePendingTaskMoves((pending) => {
        delete pending[taskGid];
      });
    } catch (error) {
      const permanent = error.permanent || isPermanentError(error);
      await updatePendingTaskMoves((pending) => {
        if (permanent) delete pending[taskGid];
        else if (pending[taskGid]) pending[taskGid].attempts = (pending[taskGid].attempts || 0) + 1;
      });
      await logError('Google Agenda → Asana', permanent
        ? `Déplacement de la tâche « ${move.name || taskGid} » abandonné : ${error.message}`
        : `Déplacement de la tâche « ${move.name || taskGid} » : ${error.message} (nouvel essai au passage suivant)`);
      // Panne ou limite de requêtes : inutile d'insister pendant ce passage.
      if (!permanent) return { updates, stopped: false };
    }
  }
  return { updates, stopped: false };
}

// --- Séries liées (événements récurrents) ---------------------------------------

async function saveSeriesLink(seriesId, link) {
  const { seriesLinks = {} } = await chrome.storage.local.get('seriesLinks');
  seriesLinks[seriesId] = link;
  await chrome.storage.local.set({ seriesLinks });
}

// Lien enregistré avant toute tâche : un second enregistrement de la même
// série est refusé, et si la création s'interrompt (limite d'appels côté
// serveur, erreur), le cycle suivant termine le travail sans doublon.
// `sectionGid` : section où vont les tâches de toutes les occurrences ;
// `taskFields` : responsable, durée, priorité de ces tâches (taskFieldsFrom).
async function linkSeries(found, project, sectionGid = null, taskFields = {}) {
  const link = {
    calendarId: found.calendarId,
    projectGid: project.gid,
    projectName: project.name,
    workspaceGid: project.workspaceGid,
    ...(sectionGid ? { sectionGid } : {}),
    ...(Object.keys(taskFields).length ? { taskFields } : {}),
    name: found.event.summary?.trim() || '(Sans titre)',
    since: new Date().toISOString(),
    checkedAt: null,
  };
  await saveSeriesLink(found.event.id, link);
  const { pairs = {} } = await chrome.storage.local.get('pairs');
  await extendSeries(found.event.id, link, pairs, found);
}

// Une date seule (toute la journée) se lit comme minuit UTC.
function eventStartMs(event) {
  return Date.parse(event.start?.dateTime || event.start?.date);
}

// Tâches des occurrences de la série qui commencent dans les 4 semaines à venir
// (ou sont en cours) et n'ont pas encore de tâche. `pairs` est l'objet du
// cycle (ou de la création) : chaque nouvelle paire y est ajoutée et enregistrée
// aussitôt. Renvoie { created, stopped } (stopped : limite d'appels atteinte).
async function extendSeries(seriesId, link, pairs, knownMaster = null) {
  const now = Date.now();
  const master = knownMaster || await locateEvent({ eventId: seriesId, calendarId: link.calendarId }, null);
  if (!master) {
    // Série supprimée : confirmé au moins 2 minutes plus tard (le temps d'un
    // « Annuler »), puis plus aucune tâche n'est créée. Ses occurrences liées
    // suivent le flux de suppression habituel (sync.js).
    if (!link.pendingDeletion) {
      link.pendingDeletion = { since: now };
    } else if (now - link.pendingDeletion.since >= SYNC_DELETION_CONFIRM_MS) {
      delete link.pendingDeletion;
      const message = `Série « ${link.name} » : l’événement récurrent a été supprimé dans Google Agenda, plus aucune tâche n’est créée pour ses occurrences.`;
      link.broken = { at: new Date(now).toISOString(), message };
      await logError('Google Agenda → Asana', message);
    }
    await saveSeriesLink(seriesId, link);
    return { created: 0, stopped: false };
  }
  delete link.pendingDeletion; // réapparue (suppression annulée)
  link.calendarId = master.calendarId; // série déplacée d'un bloc dans un autre agenda
  // Événement qui ne se répète plus : aucune occurrence à ajouter.
  if (!master.event.recurrence) {
    link.checkedAt = now;
    await saveSeriesLink(seriesId, link);
    return { created: 0, stopped: false };
  }

  const until = now + SERIES_HORIZON_MS;
  // timeMin porte sur la fin des occurrences : une occurrence en cours compte.
  const instances = (await googleGetAll(`${eventPath(master.calendarId, seriesId)}/instances`, {
    timeMin: new Date(now).toISOString(),
    timeMax: new Date(until).toISOString(),
  }))
    .filter((instance) => instance.status !== 'cancelled')
    .sort((a, b) => eventStartMs(a) - eventStartMs(b));

  // Paires de la série : celles dont l'occurrence est listée notent le début
  // actuel de la série ; les autres ont pu être renumérotées par Google (heure
  // de toute la série changée) : le cycle les rattache (sync.js) et, d'ici là,
  // leur occurrence de remplacement est réservée si elle est dans la fenêtre
  // (pas de seconde tâche, même pour une occurrence en cours).
  const masterStart = seriesStartOf(master.event);
  const listed = new Set(instances.map((instance) => instance.id));
  const linked = new Set(Object.values(pairs).map((pair) => pair.eventId));
  let pairsChanged = false;
  for (const pair of Object.values(pairs)) {
    if (pair.seriesId !== seriesId || pair.broken) continue;
    if (listed.has(pair.eventId)) {
      if (masterStart && pair.seriesStart !== masterStart) {
        pair.seriesStart = masterStart;
        pairsChanged = true;
      }
      continue;
    }
    const replacement = renumberedOccurrence(pair, master.event, instances, linked);
    if (replacement) linked.add(replacement.id);
  }
  if (pairsChanged) await chrome.storage.local.set({ pairs });

  const project = { gid: link.projectGid, name: link.projectName || link.projectGid, workspaceGid: link.workspaceGid };
  let fields;
  let created = 0;
  for (const instance of instances) {
    if (linked.has(instance.id)) continue;
    if (syncBudgetExhausted()) {
      // Limite d'appels (serveur) : la suite au passage suivant, à partir de cette occurrence.
      await saveSeriesLink(seriesId, link);
      requestSyncContinuation();
      return { created, stopped: true };
    }
    // Mêmes colonnes « Agenda » et « Durée estimé » pour toutes les occurrences : une
    // seule lecture du projet. Section du lien (choisie ou changée depuis Google Agenda).
    if (fields === undefined) fields = await projectFieldsForTask(project, master.calendarId, link.name);
    const createdTask = await createTaskFromEvent(instance, master.calendarId, project, fields, link.sectionGid || null, null, link.taskFields || {});
    pairs[createdTask.task.gid] = newPair(instance, master.calendarId, project, createdTask, masterStart);
    await chrome.storage.local.set({ pairs });
    linked.add(instance.id);
    created++;
  }
  link.checkedAt = now;
  await saveSeriesLink(seriesId, link);
  return { created, stopped: false };
}

// Appelé par le cycle de synchronisation (sync.js), sous le verrou des paires,
// avec son objet `pairs`. Chaque série est revue au plus une fois par heure ;
// plus tôt si elle a été modifiée dans Google (sync.js), si sa suppression est
// à confirmer ou si un passage a été interrompu.
async function extendLinkedSeries(pairs) {
  const { seriesLinks = {} } = await chrome.storage.local.get('seriesLinks');
  let updates = 0;
  for (const [seriesId, link] of Object.entries(seriesLinks)) {
    if (link.broken) continue;
    if (!link.pendingDeletion && link.checkedAt && Date.now() - link.checkedAt < SERIES_EXTEND_INTERVAL_MS) continue;
    if (syncBudgetExhausted()) {
      requestSyncContinuation();
      return { updates, stopped: true };
    }
    try {
      const result = await extendSeries(seriesId, link, pairs);
      updates += result.created;
      if (result.stopped) return { updates, stopped: true };
    } catch (error) {
      // Nouvel essai dans une heure (projet supprimé, accès retiré, panne…) ;
      // les tâches déjà créées ont leur paire.
      link.checkedAt = Date.now();
      await saveSeriesLink(seriesId, link);
      await logError('Google Agenda → Asana', `Série « ${link.name} » : ${error.message}`);
    }
  }
  return { updates, stopped: false };
}

// Un même jeton n'est traité qu'une fois en parallèle. La recherche de
// l'événement (quelques secondes) se fait hors verrou : elle ne bloque pas la
// synchronisation et n'attend pas après elle.
const runningCalendarSaves = new Set();

// Création de la tâche liée à l'événement retrouvé (ou déplacement, options :
// { sectionGid, move }). En mode serveur, background.js remplace cette
// fonction : l'événement est transmis au serveur, seul à enregistrer les
// liaisons (aucun doublon entre plusieurs ordinateurs) et seul à savoir si
// l'événement est déjà lié. Renvoie { taskGid, taskName } (createLinkedTask).
let linkFoundEvent = async (found, projectGid, token, options = {}) => {
  const { asanaProjects = [] } = await chrome.storage.local.get('asanaProjects');
  const project = asanaProjects.find((candidate) => candidate.gid === projectGid);
  if (!project) throw new Error('projet Asana introuvable dans le cache : cliquez sur « Actualiser » dans la popup.');
  return withPairsLock(() => createLinkedTask(found, project, token, options));
};

function setLinkFoundEvent(handler) {
  linkFoundEvent = handler;
}

// Événement ouvert dans la page complète d'édition (« eid » de l'adresse) :
// projet et section de sa tâche liée, pour présélectionner la liste « Projet
// Asana ». Lecture seule ; tourne aussi sur le serveur (stockage local et API
// Asana seulement). La tâche est relue : elle a pu être déplacée dans Asana.
async function eventLinkInfo(eventRef) {
  const unlinked = { linked: false, projectGid: null, sectionGid: null, taskGid: null, taskName: null, taskUrl: null, completed: false };
  const { eventId, calendarRefs } = decodeEventEid(eventRef);
  const { pairs = {}, seriesLinks = {}, asanaProjects = [] } = await chrome.storage.local.get(['pairs', 'seriesLinks', 'asanaProjects']);
  const matches = Object.entries(pairs).filter(([, pair]) => !pair.broken && pair.eventId === eventId);
  let [taskGid, pair] = matches.find(([, candidate]) => calendarRefs.includes(candidate.calendarId)) || matches[0] || [];
  // Occurrence d'une série liée (« <série>_AAAAMMJJ[THHMMSSZ] ») ou événement principal.
  const seriesId = pair?.seriesId || eventId.replace(/_\d{8}(T\d{6}Z)?$/, '');
  const series = [seriesLinks[seriesId], seriesLinks[eventId]].find((link) => link && !link.broken);
  // Sans paire ni série ici : lié peut-être par asanaTaskId de l'événement
  // (comme completeLinkedTask), confirmé par la ligne GCAL-ID de la tâche.
  const byEventOnly = !pair && !series;
  if (byEventOnly) {
    const asanaTaskId = (await locateEditedEvent(eventRef))?.event.extendedProperties?.private?.asanaTaskId;
    if (!isGid(asanaTaskId)) return unlinked;
    taskGid = asanaTaskId;
  }

  const source = pair || series || {};
  const info = {
    projectGid: source.projectGid || source.parentProjectGid || null,
    sectionGid: source.sectionGid || null,
    projectName: pair ? null : series?.projectName ?? null,
    sectionName: null,
    parentGid: pair?.parentGid || null,
    parentName: null,
    taskName: pair?.name || null,
    completed: false,
  };
  if (taskGid) {
    try {
      const task = await asanaRequest('GET', `/tasks/${taskGid}`, {
        query: { opt_fields: 'name,notes,completed,parent.gid,parent.name,memberships.project.gid,memberships.project.name,memberships.section.gid,memberships.section.name' },
      });
      if (byEventOnly && parseGcalId(task.notes) !== eventId) return unlinked;
      Object.assign(info, { taskName: task.name || info.taskName, completed: task.completed === true });
      if (task.parent?.gid) Object.assign(info, { parentGid: task.parent.gid, parentName: task.parent.name || null });
      const memberships = (task.memberships || []).filter((membership) => membership.project?.gid);
      const membership = memberships.find((candidate) => candidate.project.gid === pair?.projectGid) || memberships[0];
      if (membership) {
        Object.assign(info, {
          projectGid: membership.project.gid,
          projectName: membership.project.name || null,
          sectionGid: membership.section?.gid || null,
          sectionName: membership.section?.name || null,
        });
      }
    } catch (error) {
      // Tâche illisible : projet et section enregistrés avec la liaison.
      if (byEventOnly) return unlinked;
    }
  }
  const cached = asanaProjects.find((project) => project.gid === info.projectGid);
  return {
    linked: true,
    projectGid: info.projectGid,
    sectionGid: info.sectionGid,
    projectName: info.projectName || cached?.name || null,
    sectionName: info.sectionName || cached?.sections?.find((section) => section.gid === info.sectionGid)?.name || null,
    parentGid: info.parentGid,
    parentName: info.parentName,
    // Tâche liée (null pour une série liée sans tâche propre à cet événement).
    taskGid: taskGid || null,
    taskName: taskGid ? info.taskName : null,
    taskUrl: taskGid ? asanaTaskUrl(taskGid) : null,
    completed: info.completed,
  };
}

// R5 « Rendez-vous sans tâche » (popup) : événements des 14 prochains jours de
// l'agenda des rendez-vous (réglage appointmentsCalendarId, sinon l'agenda
// nommé « Melanie travail »), sans liaison (paire, série liée, asanaTaskId),
// hors invitations refusées et « Absent du bureau », « Besoin de concentration »,
// « Emplacement de travail ». Une requête, gardée 60 s ; lecture seule, tourne
// aussi sur le serveur.
const APPOINTMENTS_CACHE_MS = 60 * 1000;
let appointmentsCache = null;

async function appointmentsCalendarId() {
  const { appointmentsCalendarId: chosen, googleCalendars = [] } = await chrome.storage.local.get(['appointmentsCalendarId', 'googleCalendars']);
  return (googleCalendars.find((calendar) => calendar.id === chosen)
    || googleCalendars.find((calendar) => normalizedFieldName(calendar.name) === 'melanie travail'))?.id || null;
}

async function unlinkedAppointments() {
  const calendarId = await appointmentsCalendarId();
  if (!calendarId) return { calendarId: null, items: [] };
  const now = Date.now();
  if (appointmentsCache?.calendarId !== calendarId || now - appointmentsCache.at > APPOINTMENTS_CACHE_MS) {
    const { items = [] } = await googleRequest('GET', `/calendars/${encodeURIComponent(calendarId)}/events`, {
      query: {
        timeMin: new Date(now).toISOString(),
        timeMax: new Date(now + 14 * DAY_MS).toISOString(),
        singleEvents: true,
        orderBy: 'startTime',
        maxResults: 250,
        fields: 'items(id,status,eventType,summary,start,htmlLink,recurringEventId,attendees(self,responseStatus),extendedProperties)',
      },
    });
    appointmentsCache = { calendarId, at: now, items };
  }
  const linked = await linkedEventIds();
  const items = appointmentsCache.items.filter((event) => event.status !== 'cancelled'
    && !['outOfOffice', 'focusTime', 'workingLocation'].includes(event.eventType)
    && !linked.has(event.id) && !linked.has(event.recurringEventId)
    && !event.extendedProperties?.private?.asanaTaskId
    && !(event.attendees || []).some((attendee) => attendee.self && attendee.responseStatus === 'declined'));
  return {
    calendarId,
    items: items.map((event) => ({
      eventId: event.id, calendarId, summary: event.summary || '', start: event.start?.dateTime || event.start?.date || null, htmlLink: event.htmlLink || null,
    })),
  };
}

// « Marquer terminée » (fenêtre de détail) : tâche liée retrouvée par les
// paires, sinon par asanaTaskId de l'événement ; relue, elle n'est cochée que
// si sa ligne GCAL-ID désigne bien cet événement. Tourne aussi sur le serveur.
async function completeLinkedTask(eventRef) {
  const { eventId, calendarRefs } = decodeEventEid(eventRef);
  const { pairs = {} } = await chrome.storage.local.get('pairs');
  const matches = Object.entries(pairs).filter(([, pair]) => !pair.broken && pair.eventId === eventId);
  let [taskGid] = matches.find(([, pair]) => calendarRefs.includes(pair.calendarId)) || matches[0] || [];
  if (!taskGid) {
    const asanaTaskId = (await locateEditedEvent(eventRef))?.event.extendedProperties?.private?.asanaTaskId;
    if (isGid(asanaTaskId)) taskGid = asanaTaskId;
  }
  if (!taskGid) throw new Error('aucune tâche Asana liée à cet événement.');
  const task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: 'name,notes,completed' } });
  if (parseGcalId(task.notes) !== eventId) {
    throw new Error(`tâche « ${task.name || taskGid} » : sa ligne GCAL-ID ne désigne pas cet événement, elle n’est pas cochée.`);
  }
  if (!task.completed) await asanaRequest('PUT', `/tasks/${taskGid}`, { body: { completed: true } });
  return { ok: true, taskName: task.name || taskGid };
}

// Listes « Responsable » et « L&M Priorité » de la page Google Agenda : membres
// de l'espace du projet (nom et courriel : deux homonymes se distinguent ; sans
// nom, le courriel), triés par nom, et options activées du champ PRIORITY_FIELD_GID, gardés
// une heure en mémoire (service worker ou serveur). Lecture seule.
const PICKER_OPTIONS_TTL_MS = 60 * 60 * 1000;
const pickerOptionsCache = new Map();

async function cachedPickerList(key, load) {
  const cached = pickerOptionsCache.get(key);
  if (cached && Date.now() - cached.at < PICKER_OPTIONS_TTL_MS) return cached.value;
  const value = await load();
  pickerOptionsCache.set(key, { at: Date.now(), value });
  return value;
}

async function pickerOptions(projectGid) {
  const { asanaProjects = [], asanaAccount } = await chrome.storage.local.get(['asanaProjects', 'asanaAccount']);
  const project = asanaProjects.find((candidate) => candidate.gid === projectGid);
  if (!project) throw new Error('projet Asana introuvable dans le cache : cliquez sur « Actualiser » dans la popup.');
  const account = asanaAccount?.gid ? asanaAccount : await asanaRequest('GET', '/users/me', { query: { opt_fields: 'name,email' } });
  const members = await cachedPickerList(`members:${project.workspaceGid}`, async () =>
    (await asanaGetAll('/users', { workspace: project.workspaceGid, opt_fields: 'name,email' }))
      .filter((user) => user.name?.trim() || user.email)
      .map((user) => ({ gid: user.gid, name: user.name?.trim() || user.email, email: user.email || null }))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr') || (a.email || '').localeCompare(b.email || '')));
  const priorityOptions = await cachedPickerList('priority', async () => {
    const field = await asanaRequest('GET', `/custom_fields/${PRIORITY_FIELD_GID}`, {
      query: { opt_fields: 'enum_options.name,enum_options.color,enum_options.enabled' },
    });
    return (field.enum_options || []).filter((option) => option.enabled !== false)
      .map((option) => ({ gid: option.gid, name: option.name, color: option.color || null }));
  });
  return { me: { gid: account.gid, name: account.name || '', email: account.email || null }, members, priorityOptions };
}

// Résultat de l'enregistrement renvoyé à l'onglet Google Agenda d'origine
// (extension seulement ; onglet fermé : sans erreur).
function sendCalendarSaveResult(tabId, message) {
  if (typeof tabId !== 'number' || typeof chrome.tabs?.sendMessage !== 'function') return;
  Promise.resolve(chrome.tabs.sendMessage(tabId, { type: 'calendarSaveResult', ...message })).catch(() => {});
}

async function handleCalendarSave({ token, projectGid, sectionGid = null, parentGid = null, taskFields = {}, eventRef, savedAt, linked = false, alreadySaved = false, tabId = null }) {
  if (runningCalendarSaves.has(token)) return;
  runningCalendarSaves.add(token);
  try {
    await preparingSaves.get(token)?.catch(() => {});
    const record = await getSaveRecord(token);
    if (record?.consumed) return;

    // Relevé terminé après l'enregistrement : il peut déjà contenir le nouvel
    // événement, on s'en passe (règle prudente : le seul événement très récent).
    const baseline = record && !(record.preparedAt > savedAt) ? record : null;
    let found;
    if (!eventRef) found = await findCreatedEvent(baseline, savedAt);
    // Déjà lié : une seule lecture, sans attendre Google. Une seule source
    // selon le mode : en mode serveur, le drapeau « linked » obtenu du serveur
    // (les liaisons gardées ici datent d'avant le serveur) ; en mode local, les
    // liaisons relues ici (le drapeau de la page peut être périmé).
    // Choix fait dans la fenêtre de détail (événement déjà enregistré) : aussi.
    else if (alreadySaved || await isLinkedForSave(eventRef, linked)) found = await currentEditedEvent(eventRef, record);
    else found = await findEditedEvent(eventRef, record);
    // Événement existant (page complète) : le lier, ou déplacer sa tâche s'il l'est déjà.
    const result = await linkFoundEvent(found, projectGid, token, { sectionGid, move: Boolean(eventRef), parentGid, taskFields });
    const taskGid = result?.taskGid || null;
    sendCalendarSaveResult(tabId, {
      token, ok: true, taskGid, taskName: result?.taskName || null, taskUrl: taskGid ? asanaTaskUrl(taskGid) : null, error: null,
    });
  } catch (error) {
    sendCalendarSaveResult(tabId, { token, ok: false, taskGid: null, taskName: null, taskUrl: null, error: error.message });
    await logError('Google Agenda → Asana', `Projet Asana : ${error.message}`);
  } finally {
    runningCalendarSaves.delete(token);
  }
}
