// Cycle de synchronisation, toutes les minutes et peu après une modification
// faite dans Google Agenda :
// - tâches des projets cochés avec « Agenda » et sans GCAL-ID → événement créé (task-events.js) ;
// Puis, pour les paires déjà liées seulement :
// - heures : début et fin de l'événement ↔ start_at, due_at et « Durée estimé »
//   de la tâche, dans les deux sens (règles D1, voir « Heures » plus bas) ;
// - valeur « Agenda » d'une tâche liée modifiée → événement déplacé (events.move) ;
// - nom, description et état « terminée » de la tâche → titre et description
//   de l'événement (Asana → Google uniquement) ;
// - événement supprimé → la tâche reste, sans dates, sans « Agenda » ni ligne
//   GCAL-ID, avec un commentaire daté (D3) ; tâche supprimée → événement supprimé ;
// - réglage removeEventWhenUnscheduled (popup, désactivé par défaut) : heure ou
//   « Agenda » retiré dans Asana → événement retiré de l'agenda (D4).
// - tâches à déplacer (série liée passée à un autre projet ou une autre
//   section depuis Google Agenda, file pendingTaskMoves, calendar-tasks.js) ;
// - séries liées (calendar-tasks.js) : tâches des occurrences qui entrent dans
//   l'horizon de 4 semaines.
// La correspondance se fait uniquement par la ligne GCAL-ID de la tâche et
// l'identifiant d'événement enregistré, jamais par titre.
//
// Occurrences d'événements récurrents : chaque paire est liée à une seule
// occurrence (identifiant « <série>_<début d'origine> ») ; une modification
// d'un côté ne touche que cette occurrence (Google en fait une exception). Si
// l'heure de toute la série change, Google renumérote les occurrences : une
// occurrence introuvable alors que la série existe est rattachée à
// l'occurrence du même jour (locateOccurrence) au lieu d'être signalée supprimée.
//
// Stockage (chrome.storage.local) :
//   pairs { [taskGid]: { eventId, calendarId, projectGid, workspaceGid, name,
//                        sectionGid? (section choisie depuis Google Agenda),
//                        parentGid?, parentProjectGid? (sous-tâche créée ou déplacée depuis Google Agenda),
//                        origin? ('asana' : événement créé depuis Asana, titre et description D2),
//                        synced: { date, agendaOptionGid, name, completed, notesHash, estimate } | null,
//                        (dernier état commun ; name/completed/notesHash absents = à mémoriser ;
//                        date : timesKey, « dateTime:<début>/<fin> » ou « date:<jour> » (ancienne
//                        forme « dateTime:<début> » : paire d'avant la 1.9) ;
//                        estimate : « Durée estimé » de la tâche en heures, null si vide, absent = inconnu)
//                        seriesId?, originalStart? (occurrence : série et début d'origine),
//                        pendingDeletion?: { side, since }, broken?: { side, at, message },
//                        invitedEmail? (responsable invité par l'extension, R4 ; synced.guest : responsable
//                        à inviter au dernier état commun), actualTimeDone? (« Temps effectif » traité, R7) } }
//   removedPairs      { [taskGid]: paire sans état commun + removedAt } : événements retirés (D3), 30 jours (R8)
//   seriesLinks       séries liées (voir calendar-tasks.js)
//   lastSyncCycleAt   début du dernier passage complet (ms)
//   lastSync          { at, updates } affiché dans la popup

const SYNC_ALARM = 'sync-cycle';
const SYNC_PERIOD_MINUTES = 1;
// Marge pour le décalage d'horloge entre le PC, Google et Asana.
const SYNC_CLOCK_MARGIN_MS = 10 * 60 * 1000;
// Fenêtre maximale de recherche des modifications (premier passage, longue
// coupure) : borne la durée d'un passage.
const SYNC_MAX_LOOKBACK_MS = 24 * 60 * 60 * 1000;
// Vérification complète de toutes les paires (tâche déplacée hors de son
// projet, tâche supprimée…) : toutes les 30 minutes.
const SYNC_FULL_CHECK_MS = 30 * 60 * 1000;
// Une suppression n'est traitée que si elle se confirme au moins 2 minutes plus
// tard (laisse le temps d'un « Annuler »).
const SYNC_DELETION_CONFIRM_MS = 2 * 60 * 1000;
// Champs personnalisés : « Agenda » (choix) et « Durée estimé » (nombre, fields.js).
const TASK_SYNC_FIELDS = 'name,notes,completed,due_on,due_at,start_at,modified_at,workspace,memberships.project.gid,'
  + `custom_fields.gid,custom_fields.name,custom_fields.resource_subtype,custom_fields.enum_value.gid,custom_fields.number_value,${TASK_CONTEXT_FIELDS}`;

// Erreur durable (projet supprimé, accès retiré…) : réessayer au passage
// suivant ne servirait à rien, elle ne doit pas bloquer le point de reprise.
function isPermanentError(error) {
  return [400, 402, 403, 404, 410].includes(error.status);
}

// Toutes les écritures de « pairs » (création depuis Google Agenda et cycle)
// passent par ce verrou.
let pairsLock = Promise.resolve();

function withPairsLock(task) {
  const run = pairsLock.then(task);
  pairsLock = run.catch(() => {});
  return run;
}

// Dernière mention « GCAL-ID: <id> » de la description. Volontairement pas
// limitée au début de ligne : le passage du texte enrichi au texte brut
// d'Asana ne doit pas faire perdre la liaison.
function parseGcalId(notes) {
  const matches = [...(notes || '').matchAll(/GCAL-ID:\s*([A-Za-z0-9_]+)/g)];
  return matches.length ? matches.at(-1)[1] : null;
}

// --- Titre et description (Asana → Google) -------------------------------------

const COMPLETED_PREFIX = '✓ ';

// Événement créé depuis Asana (pair.origin === 'asana', D2) : « <projet> – <tâche> »,
// ou « <projet> – <tâche parente> › <sous-tâche> ».
function eventTitleForTask(task, pair = null) {
  let name = task.name;
  if (pair?.origin === 'asana') {
    const { project, parent } = asanaContextOf(task, pair.projectGid);
    if (parent) name = `${parent.name} › ${name}`;
    if (project) name = `${project} – ${name}`;
  }
  return task.completed ? `${COMPLETED_PREFIX}${name}` : name;
}

// Projet de la tâche (celui de la paire de préférence), sinon de sa tâche parente.
function asanaContextOf(task, projectGid) {
  const projectOf = (item) => {
    const memberships = (item?.memberships || []).filter((membership) => membership.project?.name);
    return (memberships.find((membership) => membership.project.gid === projectGid) || memberships[0])?.project.name || null;
  };
  return { project: projectOf(task) || projectOf(task.parent), parent: task.parent?.gid && task.parent.name ? task.parent : null };
}

// Description d'un événement créé depuis Asana (D2) : lien, projet, tâche
// parente, responsable, durée, priorité, puis les notes sans la ligne GCAL-ID.
function asanaEventDescription(task, projectGid) {
  const { project, parent } = asanaContextOf(task, projectGid);
  const estimate = estimateHoursOf(task);
  const priority = priorityNameOf(task);
  const header = [
    `Ouvrir dans Asana : ${asanaTaskUrl(task.gid)}`,
    project && `Projet : ${project}`,
    parent && `Tâche parente : ${parent.name} — ${asanaTaskUrl(parent.gid)}`,
    task.assignee?.name && `Responsable : ${task.assignee.name}`,
    estimate && `Durée estimée : ${String(estimate).replace('.', ',')} h`,
    priority && `Priorité : ${priority}`,
  ].filter(Boolean).join('\n');
  // Ligne « Visio : » du lien Meet créé (R3) : déjà dans l'événement, et sans
  // effet sur l'empreinte (pas de réécriture ni d'avis après son ajout).
  const notes = withoutGcalId(task.notes).replace(/^Visio : https:\/\/meet\.google\.com\/\S+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return [header, notes].filter(Boolean).join('\n\n');
}

function withoutGcalId(notes) {
  return (notes || '').replace(/[ \t]*GCAL-ID:\s*[A-Za-z0-9_]+[ \t]*/g, '').replace(/\n{3,}/g, '\n\n').trim();
}

// Description de l'événement : celle de la tâche sans la ligne GCAL-ID, ni
// l'en-tête ajouté depuis Google Agenda (taskNotesFromEvent : date, lieu,
// visio, invités, lien), qui reprend des champs que l'événement a déjà.
const EVENT_HEADER_LINE = /^(Date|Lieu|Visio|Invités|Événement Google Agenda) : /;

function eventDescriptionFromTask(notes) {
  const lines = withoutGcalId(notes).split('\n');
  while (lines.length && EVENT_HEADER_LINE.test(lines[0])) lines.shift();
  return lines.join('\n').trim();
}

// Empreinte de la description (évite de stocker le texte de chaque tâche).
async function hashText(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 12).map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

// --- Heures (D1) -------------------------------------------------------------
// Asana → Google : fin = due_at ; début = start_at s'il est avant, sinon
// due_at − « Durée estimé », sinon due_at − 1 h. Google → Asana : start_at =
// début, due_at = fin, « Durée estimé » = durée. Toute la journée : due_on.

const HOUR_MS = 60 * 60 * 1000;

// À la minute près : Asana et Google n'arrondissent pas les secondes de la
// même façon, ce qui ne doit pas passer pour un changement de date.
function toMinuteIso(value) {
  const ms = Date.parse(value);
  return new Date(ms - (ms % 60000)).toISOString();
}

function addMinutesIso(iso, minutes) {
  return new Date(Date.parse(iso) + minutes * 60000).toISOString();
}

function minutesBetween(startIso, endIso) {
  return Math.round((Date.parse(endIso) - Date.parse(startIso)) / 60000);
}

// Heures d'une tâche : { kind: 'dateTime', start, end } (ISO UTC à la minute),
// { kind: 'date', value } (échéance sans heure) ou null.
function timesFromTask(task) {
  if (task.due_at) {
    const end = toMinuteIso(task.due_at);
    const startAt = task.start_at ? toMinuteIso(task.start_at) : null;
    if (startAt && Date.parse(startAt) < Date.parse(end)) return { kind: 'dateTime', start: startAt, end };
    const hours = estimateHoursOf(task);
    // « Durée estimé » à 0 (événement de durée nulle reporté) : début = fin, pas 1 h.
    if (customFieldOf(task.custom_fields, DURATION_FIELD_GID)?.number_value === 0) return { kind: 'dateTime', start: end, end };
    return { kind: 'dateTime', start: addMinutesIso(end, hours ? -Math.round(hours * 60) : -60), end };
  }
  if (task.due_on) return { kind: 'date', value: task.due_on };
  return null;
}

function timesFromEvent(event) {
  if (event.start?.dateTime) {
    const start = toMinuteIso(event.start.dateTime);
    return { kind: 'dateTime', start, end: event.end?.dateTime ? toMinuteIso(event.end.dateTime) : start };
  }
  if (event.start?.date) return { kind: 'date', value: event.start.date };
  return null;
}

// Clé comparable (état commun d'une paire, pair.synced.date).
function timesKey(times) {
  if (!times) return 'none';
  return times.kind === 'dateTime' ? `dateTime:${times.start}/${times.end}` : `date:${times.value}`;
}

// Clé « dateTime:<début> » sans fin : paire d'avant la version 1.9 (échéance =
// début de l'événement), gardée telle quelle tant que rien ne change.
function isLegacyTimesKey(key) {
  return typeof key === 'string' && key.startsWith('dateTime:') && !key.includes('/');
}

function startOfTimesKey(key) {
  if (typeof key !== 'string' || key === 'none') return null;
  return key.slice(key.indexOf(':') + 1).split('/')[0];
}

// Jour (AAAA-MM-JJ) d'un instant dans un fuseau (par défaut TIME_ZONE) : le
// serveur tourne en UTC, jamais de découpage de la chaîne ISO.
function localDay(start, timeZone = TIME_ZONE) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start;
  const format = (zone) => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(new Date(start));
    const part = (type) => parts.find((entry) => entry.type === type).value;
    return `${part('year')}-${part('month')}-${part('day')}`;
  };
  try {
    return format(timeZone || TIME_ZONE);
  } catch (error) {
    return format(TIME_ZONE); // fuseau inconnu
  }
}

// Début d'origine d'une occurrence (inchangé si l'occurrence seule est déplacée).
function occurrenceStartOf(event) {
  return event.originalStartTime?.dateTime || event.originalStartTime?.date || null;
}

// À défaut, la fin de l'identifiant de l'occurrence : « _20261012T140000Z »
// (UTC) ou « _20261012 » (toute la journée).
function occurrenceStartFromId(eventId) {
  const match = /_(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec(eventId || '');
  if (!match) return null;
  const [, year, month, day, hours, minutes, seconds] = match;
  return hours ? `${year}-${month}-${day}T${hours}:${minutes}:${seconds}Z` : `${year}-${month}-${day}`;
}

// Champs d'une paire liée à une occurrence d'événement récurrent.
function occurrenceFields(event) {
  return event.recurringEventId
    ? { seriesId: event.recurringEventId, originalStart: occurrenceStartOf(event) || occurrenceStartFromId(event.id) }
    : {};
}

// Début d'une série (son événement principal). Chaque paire d'occurrence note
// celui qui correspondait à son identifiant (seriesStart) : si toute la série
// change d'heure, l'écart donne l'occurrence de remplacement.
function seriesStartOf(master) {
  return master.start?.dateTime || master.start?.date || null;
}

// Décalage de toute la série depuis que l'identifiant de la paire était valide
// (ms) ; null si son début d'alors n'est pas connu (paire plus ancienne).
function seriesShift(pair, master) {
  const now = seriesStartOf(master);
  return pair.seriesStart && now ? Date.parse(now) - Date.parse(pair.seriesStart) : null;
}

// Occurrence qui remplace celle d'une paire dont l'identifiant a disparu (Google
// renumérote les occurrences quand l'heure de toute la série change) : l'ancien
// début d'origine décalé comme la série (à une heure près, pour un changement
// d'heure été/hiver entre les deux), ou à défaut une occurrence du même jour
// (fuseau de la série). Jamais une occurrence annulée ou déjà liée (`linked`).
function renumberedOccurrence(pair, master, instances, linked) {
  const start = pair.originalStart || occurrenceStartFromId(pair.eventId);
  if (!start || !master.recurrence) return null;
  const origin = (instance) => occurrenceStartOf(instance) || instance.start?.dateTime || instance.start?.date;
  const candidates = instances.filter((instance) => instance.status !== 'cancelled' && !linked.has(instance.id));
  const shift = seriesShift(pair, master);
  if (shift !== null) {
    const expected = Date.parse(start) + shift;
    let best = null;
    for (const instance of candidates) {
      const gap = Math.abs(Date.parse(origin(instance)) - expected);
      if (gap <= 60 * 60 * 1000 && (!best || gap < best.gap)) best = { instance, gap };
    }
    return best ? best.instance : null;
  }
  const timeZone = master.start?.timeZone || null;
  const day = localDay(start, timeZone);
  return candidates.find((instance) => localDay(origin(instance), timeZone) === day) || null;
}

function addDays(isoDate, days) {
  const date = new Date(`${isoDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

// Heures de l'événement pour des heures de tâche (timesFromTask), dans le
// fuseau TIME_ZONE ; une échéance sans heure donne un événement sur toute la
// journée (même nombre de jours qu'avant).
function eventTimesFor(times, event = {}) {
  if (times.kind === 'dateTime') {
    return {
      start: { dateTime: times.start, date: null, timeZone: TIME_ZONE },
      end: { dateTime: times.end, date: null, timeZone: TIME_ZONE },
    };
  }
  const days = event.start?.date && event.end?.date
    ? Math.max(1, Math.round((Date.parse(event.end.date) - Date.parse(event.start.date)) / 86400000))
    : 1;
  return {
    start: { date: times.value, dateTime: null, timeZone: null },
    end: { date: addDays(times.value, days), dateTime: null, timeZone: null },
  };
}

// --- Avis aux invités -------------------------------------------------------------

function normalizedFieldName(name) {
  return (name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}

// sendUpdates de toute écriture d'événement : 'all' si l'événement a des
// invités autres que l'organisateur et que l'agenda n'est pas un agenda de
// « tâches à faire » (d'après son nom), sinon 'none'.
async function sendUpdatesFor(event, calendarId) {
  const guests = (event?.attendees || []).some((attendee) => !attendee.organizer && !attendee.resource);
  if (!guests) return 'none';
  const { googleCalendars = [] } = await chrome.storage.local.get('googleCalendars');
  const name = googleCalendars.find((calendar) => calendar.id === calendarId)?.name || '';
  return normalizedFieldName(name).includes('taches a faire') ? 'none' : 'all';
}

// Invitation (événement organisé par quelqu'un d'autre, guestsCanModify ou
// non) : seul l'organisateur change titre, description, heures, invités ou
// agenda. L'extension n'y écrit que la couleur (propre à cet agenda) ; ses
// heures suivent toujours de Google vers Asana. Sans « organizer » (réponse
// partielle) : traité comme un événement de la personne.
function isOrganizedByOther(event) {
  return Boolean(event?.organizer) && event.organizer.self !== true;
}

// Avis unique (pair.notice) : modification d'Asana non reportée dans une invitation.
async function noteInvitation(pair, task) {
  if (pair.notice === 'invitation') return;
  pair.notice = 'invitation';
  await logError('Synchronisation', `Tâche « ${task.name} » : l’événement lié est une invitation (organisé par quelqu’un d’autre), il n’est pas modifié depuis Asana ; ses heures suivent toujours dans la tâche.`);
}

// R4 : email du responsable à inviter. null : aucun responsable ou la personne
// connectée ; undefined : inconnu (email absent, compte non lu) → rien à faire.
async function assigneeGuestEmail(task) {
  const { asanaAccount } = await chrome.storage.local.get('asanaAccount');
  if (!asanaAccount?.gid) return undefined;
  if (!task.assignee?.gid || task.assignee.gid === asanaAccount.gid) return null;
  return task.assignee.email ? task.assignee.email.toLowerCase() : undefined;
}

// --- Accès aux éléments liés ---------------------------------------------------

function eventPath(calendarId, eventId) {
  return `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(eventId)}`;
}

async function getEventOrNull(calendarId, eventId) {
  try {
    return await googleRequest('GET', eventPath(calendarId, eventId));
  } catch (error) {
    if (error.status === 404 || error.status === 410) return null;
    throw error;
  }
}

// Retrouve l'événement : dans son agenda, sinon dans un autre (déplacé depuis
// Google Agenda). null s'il a été supprimé. otherCalendars: false limite la
// recherche à son agenda (suppression en attente de confirmation).
async function locateEvent(pair, listedEvent, { otherCalendars = true } = {}) {
  // Les listes d'événements sont allégées (id, état, date de modification) :
  // un événement listé sans ses dates est relu en entier ci-dessous.
  if (listedEvent && listedEvent.status !== 'cancelled' && listedEvent.start) {
    return { event: listedEvent, calendarId: pair.calendarId };
  }
  if (pair.calendarId) {
    const event = await getEventOrNull(pair.calendarId, pair.eventId);
    if (event && event.status !== 'cancelled') return { event, calendarId: pair.calendarId };
  }
  if (!otherCalendars) return null;
  const { googleCalendars = [] } = await chrome.storage.local.get('googleCalendars');
  for (const calendar of googleCalendars) {
    if (calendar.id === pair.calendarId) continue;
    const event = await getEventOrNull(calendar.id, pair.eventId);
    if (event && event.status !== 'cancelled') return { event, calendarId: calendar.id };
  }
  return null;
}

// --- Occurrences d'événements récurrents -------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;

// Événement principal de la série (lu une fois par passage). null : série supprimée.
function seriesMaster(pair, context) {
  if (!context.seriesMasters.has(pair.seriesId)) {
    const lookup = locateEvent({ eventId: pair.seriesId, calendarId: pair.calendarId }, null);
    lookup.catch(() => {}); // erreur lue par chaque appelant
    context.seriesMasters.set(pair.seriesId, lookup);
  }
  return context.seriesMasters.get(pair.seriesId);
}

// Occurrences de la série autour d'un instant (ms). Une requête couvre aussi
// les 4 semaines suivantes : les paires d'une même série se suivent dans le passage.
async function seriesInstancesNear(series, seriesId, at, context) {
  const cached = context.seriesInstances.get(seriesId);
  if (cached && at - 2 * DAY_MS >= cached.from && at + 2 * DAY_MS <= cached.to) return cached.items;
  const from = at - 2 * DAY_MS;
  const to = at + 30 * DAY_MS;
  const items = await googleGetAll(`${eventPath(series.calendarId, seriesId)}/instances`, {
    timeMin: new Date(from).toISOString(),
    timeMax: new Date(to).toISOString(),
  });
  context.seriesInstances.set(seriesId, { from, to, items });
  return items;
}

// Tâche liée dont l'occurrence a changé d'identifiant : seule sa ligne GCAL-ID
// change, la mise en forme de la description est conservée.
async function replaceTaskGcalId(taskGid, oldId, newId) {
  const task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: 'notes,html_notes' } });
  const replace = (text) => text.replace(new RegExp(`(GCAL-ID:(?:\\s|&nbsp;)*)${oldId}(?![A-Za-z0-9_])`, 'g'), `$1${newId}`);
  const html = task.html_notes || '';
  const body = replace(html) !== html ? { html_notes: replace(html) } : { notes: replace(task.notes || '') };
  await asanaRequest('PUT', `/tasks/${taskGid}`, { body });
}

// Occurrence introuvable alors que sa série existe : si Google l'a renumérotée
// (heure de toute la série changée), la paire et la ligne GCAL-ID de la tâche
// suivent l'occurrence de remplacement (renumberedOccurrence). Sinon null :
// l'occurrence a bien été supprimée.
async function reattachOccurrence(taskGid, pair, series, pairs, context) {
  const start = pair.originalStart || occurrenceStartFromId(pair.eventId);
  if (!start || !series.event.recurrence) return null;
  const linked = new Set(Object.values(pairs).map((other) => other.eventId));
  const target = Date.parse(start) + (seriesShift(pair, series.event) ?? 0);
  const instances = await seriesInstancesNear(series, pair.seriesId, target, context);
  const match = renumberedOccurrence(pair, series.event, instances, linked);
  if (!match) return null;
  await replaceTaskGcalId(taskGid, pair.eventId, match.id);
  pair.eventId = match.id;
  pair.originalStart = occurrenceStartOf(match) || occurrenceStartFromId(match.id);
  pair.seriesStart = seriesStartOf(series.event);
  return { event: match, calendarId: series.calendarId };
}

// Occurrence liée : cherchée dans l'agenda de sa série (une série change
// d'agenda d'un bloc), puis rattachée si Google l'a renumérotée. null : supprimée.
async function locateOccurrence(taskGid, pair, listedEvent, pairs, context) {
  if (listedEvent && listedEvent.status !== 'cancelled' && listedEvent.start) {
    return { event: listedEvent, calendarId: pair.calendarId };
  }
  if (pair.calendarId) {
    const event = await getEventOrNull(pair.calendarId, pair.eventId);
    if (event && event.status !== 'cancelled') return { event, calendarId: pair.calendarId };
  }
  const series = await seriesMaster(pair, context);
  if (!series) return null; // série supprimée : flux de suppression habituel
  if (series.calendarId !== pair.calendarId) {
    const event = await getEventOrNull(series.calendarId, pair.eventId);
    if (event && event.status !== 'cancelled') return { event, calendarId: series.calendarId };
  }
  const reattached = await reattachOccurrence(taskGid, pair, series, pairs, context);
  if (reattached) return reattached;
  // Série raccourcie (« cet événement et les suivants ») : l'occurrence n'est pas supprimée, la paire sera arrêtée.
  return (await seriesEndedBefore(pair, series, context)) ? { seriesEnded: true } : null;
}

// La série existe mais ne produit plus l'occurrence : répétition retirée, UNTIL
// avant son début, ou COUNT sans plus aucune occurrence active à partir de ce début.
async function seriesEndedBefore(pair, series, context) {
  const rule = (series.event.recurrence || []).find((line) => line.startsWith('RRULE:'));
  if (!rule) return !series.event.recurrence?.length;
  const start = Date.parse(pair.originalStart || occurrenceStartFromId(pair.eventId));
  if (!Number.isFinite(start)) return false;
  const until = /UNTIL=(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/.exec(rule);
  if (until) {
    const [, year, month, day, hours = '23', minutes = '59', seconds = '59'] = until;
    return Date.parse(`${year}-${month}-${day}T${hours}:${minutes}:${seconds}Z`) < start;
  }
  if (!/COUNT=/.test(rule)) return false;
  const instances = await seriesInstancesNear(series, pair.seriesId, start, context);
  return !instances.some((instance) => instance.status !== 'cancelled'
    && Date.parse(occurrenceStartOf(instance) || instance.start?.dateTime || instance.start?.date) >= start);
}

async function agendaOptionOfTask(task, preloadedAgendaFields) {
  const agendaFields = preloadedAgendaFields || (await chrome.storage.local.get('agendaFields')).agendaFields || {};
  const entry = agendaFields[task.workspace?.gid];
  const optionGid = entry
    ? (task.custom_fields || []).find((field) => field.gid === entry.fieldGid)?.enum_value?.gid ?? null
    : null;
  // hasField : la tâche porte le champ (« — » compris) ; sans lui (tâche sortie
  // du projet), une valeur absente ne veut pas dire « Agenda vidé ».
  const hasField = Boolean(entry && (task.custom_fields || []).some((field) => field.gid === entry.fieldGid));
  return { optionGid, calendarId: optionGid ? entry.optionToCalendar?.[optionGid] ?? null : null, hasField };
}

// --- Retrait d'un événement (D3, D4) ------------------------------------------------

const UNSCHEDULE_TASK_FIELDS = 'name,notes,html_notes,due_on,due_at,start_on,start_at,workspace,custom_fields.gid,custom_fields.enum_value.gid';

// Date du jour en toutes lettres (« 19 octobre 2026 »), dans le fuseau TIME_ZONE.
function frenchDate(ms) {
  return new Intl.DateTimeFormat('fr-CA', { timeZone: TIME_ZONE, dateStyle: 'long' }).format(new Date(ms));
}

// Corps d'écriture qui retire la ligne « GCAL-ID: <eventId> » de la
// description, en gardant sa mise en forme (texte enrichi) si possible.
function notesWithoutGcalId(task, eventId) {
  const pattern = new RegExp(`[ \\t]*GCAL-ID:(?:\\s|&nbsp;)*${eventId}(?![A-Za-z0-9_])[ \\t]*`, 'g');
  const html = task.html_notes || '';
  const cleaned = html.replace(pattern, '');
  if (cleaned !== html) return { html_notes: cleaned.replace(/\n{3,}/g, '\n\n').replace(/\s+<\/body>\s*$/, '</body>') };
  return { notes: (task.notes || '').replace(pattern, '').replace(/\n{3,}/g, '\n\n').trim() };
}

// D3 : événement lié supprimé (suppression confirmée). La tâche reste à sa
// place, non cochée : start_at, due_at, due_on retirés, « Agenda » vidé, ligne
// GCAL-ID retirée ; « Durée estimé », responsable, priorité et le reste de la
// description sont gardés ; commentaire daté. Rien n'est écrit si la ligne
// GCAL-ID désigne déjà un autre événement (ou la tâche a disparu).
async function unscheduleTaskAfterEventDeletion(taskGid, pair) {
  let task;
  try {
    task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: UNSCHEDULE_TASK_FIELDS } });
  } catch (error) {
    if (error.status === 404) return false;
    throw error;
  }
  if (parseGcalId(task.notes) !== pair.eventId) return false;
  const body = notesWithoutGcalId(task, pair.eventId);
  // Asana : une date de début ne s'efface qu'avec l'échéance dans la même requête.
  if (task.due_at) body.due_at = null;
  else if (task.due_on) body.due_on = null;
  if (task.start_at) body.start_at = null;
  else if (task.start_on) body.start_on = null;
  const { agendaFields = {} } = await chrome.storage.local.get('agendaFields');
  const agendaGid = agendaFields[task.workspace?.gid]?.fieldGid;
  if (agendaGid && (task.custom_fields || []).some((field) => field.gid === agendaGid && field.enum_value)) {
    body.custom_fields = { [agendaGid]: null };
  }
  await asanaRequest('PUT', `/tasks/${taskGid}`, { body });
  await asanaRequest('POST', `/tasks/${taskGid}/stories`, {
    body: { text: `Événement retiré de l’agenda le ${frenchDate(Date.now())} – échéance enlevée` },
  });
  return true;
}

// D4 (réglage removeEventWhenUnscheduled de la popup, désactivé par défaut) :
// heure ou « Agenda » retiré dans Asana → la tâche est d'abord déliée (ligne
// GCAL-ID retirée, rien d'autre), puis l'événement est supprimé, avec un
// commentaire daté. Un échec après la déliaison laisse l'événement en place,
// jamais la tâche sans ses dates. Série entière (liaison ancienne) : jamais.
async function removeEventForUnscheduledTask(taskGid, task, pair, pairs, event, calendarId, reason) {
  if (event.recurrence && !event.recurringEventId) {
    if (pair.notice !== 'recurring-remove') {
      pair.notice = 'recurring-remove';
      await logError('Synchronisation', `Tâche « ${task.name} » : l’événement lié est récurrent, il n’est pas retiré de l’agenda depuis Asana.`);
    }
    return 0;
  }
  // Supprimer sa copie d'une invitation reviendrait à la refuser.
  if (isOrganizedByOther(event)) {
    await noteInvitation(pair, task);
    return 0;
  }
  const notes = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: 'notes,html_notes' } });
  if (parseGcalId(notes.notes) === event.id) {
    await asanaRequest('PUT', `/tasks/${taskGid}`, { body: notesWithoutGcalId(notes, event.id) });
  }
  delete pairs[taskGid];
  await googleRequest('DELETE', eventPath(calendarId, event.id), {
    query: { sendUpdates: await sendUpdatesFor(event, calendarId) },
  });
  await asanaRequest('POST', `/tasks/${taskGid}/stories`, {
    body: { text: `Événement retiré de l’agenda le ${frenchDate(Date.now())} – ${reason}` },
  });
  await logError('Synchronisation', `Tâche « ${task.name} » : ${reason}, l’événement a été retiré de l’agenda.`);
  return 1;
}

// Élément lié introuvable : confirmé à un passage ultérieur (le temps d'un
// « Annuler »). Événement supprimé : D3 (unscheduleTaskAfterEventDeletion),
// puis la paire est oubliée (la tâche pourra recevoir un nouvel événement).
// Tâche supprimée : l'événement lié est supprimé, puis la paire oubliée ;
// série entière (liaison ancienne) : note dans l'événement, une seule fois, et
// la paire n'est plus synchronisée (signalée dans la popup).
async function handleMissingSide(taskGid, pair, side, pairs, seriesEnded = false) {
  // Déjà signalée (commentaire ou note) : jamais une seconde fois.
  if (pair.broken) return 0;
  const now = Date.now();
  if (pair.pendingDeletion?.side !== side) {
    pair.pendingDeletion = { side, since: now };
    return 0;
  }
  if (now - pair.pendingDeletion.since < SYNC_DELETION_CONFIRM_MS) {
    pair.pendingDeletion.checkedAt = now;
    return 0;
  }

  const name = pair.name || taskGid;
  // Événement seulement inaccessible (jamais synchronisé, agenda inconnu ou
  // retiré, série raccourcie) : paire arrêtée, la tâche garde dates et GCAL-ID.
  const stop = side === 'event' && await eventStopReason(pair, seriesEnded);
  if (stop) {
    const message = `Tâche « ${name} » : ${stop} ; elle n’est plus synchronisée (dates, « Agenda » et ligne GCAL-ID gardés).`;
    delete pair.pendingDeletion;
    pair.broken = { side: 'unreachable', at: new Date(now).toISOString(), message };
    await logError('Synchronisation', message);
    return 0;
  }
  if (side === 'event') {
    const done = await unscheduleTaskAfterEventDeletion(taskGid, pair);
    delete pairs[taskGid];
    // R8 : trace gardée 30 jours, pour un événement récupéré de la corbeille.
    if (done) {
      const { removedPairs = {} } = await chrome.storage.local.get('removedPairs');
      const { synced, pendingDeletion, notice, ...kept } = pair;
      removedPairs[taskGid] = { ...kept, removedAt: now };
      await chrome.storage.local.set({ removedPairs });
    }
    await logError('Synchronisation', done
      ? `Tâche « ${name} » : l’événement Google Agenda lié a été supprimé ; échéance, « Agenda » et ligne GCAL-ID retirés de la tâche (commentaire ajouté).`
      : `Tâche « ${name} » : l’événement Google Agenda lié a été supprimé ; la tâche n’était plus liée à cet événement, elle n’a pas été modifiée.`);
    return done ? 1 : 0;
  }
  // Tâche supprimée (404 confirmé ; un 403 ou une panne n'arrive jamais ici).
  // shortcut: seul l'agenda de la paire est relu (comme avant) ; un événement changé d'agenda juste avant n'est pas supprimé, chercher partout si cela arrive en vrai.
  const event = pair.calendarId ? await getEventOrNull(pair.calendarId, pair.eventId) : null;
  const found = Boolean(event && event.status !== 'cancelled');
  // Invitation d'une autre personne : jamais supprimée (l'organisateur serait
  // prévenu d'un refus) ; seule la liaison est oubliée.
  if (found && isOrganizedByOther(event)) {
    delete pairs[taskGid];
    await logError('Synchronisation', `Tâche « ${name} » supprimée dans Asana : l’invitation liée reste dans l’agenda (événement d’une autre personne).`);
    return 0;
  }
  // L'événement, ou sa seule occurrence, va dans la corbeille de Google ; une série
  // entière liée à une seule tâche (liaison ancienne) jamais : note seulement.
  if (!found || !event.recurrence || event.recurringEventId) {
    if (found) {
      try {
        await googleRequest('DELETE', eventPath(pair.calendarId, pair.eventId), {
          query: { sendUpdates: await sendUpdatesFor(event, pair.calendarId) },
        });
      } catch (error) {
        if (error.status !== 404 && error.status !== 410) throw error;
      }
    }
    delete pairs[taskGid];
    await logError('Synchronisation', `Tâche « ${name} » supprimée dans Asana : ${found ? 'l’événement lié a été supprimé de l’agenda' : 'l’événement lié n’existait plus'}.`);
    return found ? 1 : 0;
  }
  const note = 'Note : la tâche Asana liée à cet événement a été supprimée. La synchronisation est arrêtée.';
  await googleRequest('PATCH', eventPath(pair.calendarId, pair.eventId), {
    query: { sendUpdates: await sendUpdatesFor(event, pair.calendarId) },
    body: { description: [event.description, note].filter(Boolean).join('\n\n') },
  });
  const message = `Événement lié à « ${name} » : la tâche Asana a été supprimée (note ajoutée dans l’événement).`;
  delete pair.pendingDeletion;
  pair.broken = { side, at: new Date(now).toISOString(), message };
  await logError('Synchronisation', message);
  return 1;
}

// Raison de ne pas appliquer D3 à un événement introuvable, ou null (suppression confirmée).
async function eventStopReason(pair, seriesEnded) {
  if (seriesEnded) return 'la série Google Agenda s’arrête désormais avant cette occurrence';
  if (!pair.synced) return 'l’événement Google Agenda lié est introuvable (jamais synchronisé)';
  // Même liste que writableCalendars() (calendar-tasks.js) ; vide ou illisible : agenda inconnu.
  const calendars = await writableCalendars().catch(() => []);
  if (!pair.calendarId || !calendars.some((calendar) => calendar.id === pair.calendarId)) {
    return 'l’agenda de l’événement lié n’est plus accessible';
  }
  return null;
}

// R8 : événement retiré (D3) puis récupéré de la corbeille de Google (même id,
// de nouveau actif, dans les 30 jours) : la tâche retrouve ses dates (celles
// de l'événement), son « Agenda » et sa ligne GCAL-ID, en une écriture, avec un
// commentaire ; la paire repart sans état commun. Rien si la tâche a disparu
// ou est déjà liée à un autre événement.
const REMOVED_PAIR_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

async function restoreRemovedPair(taskGid, removed, pairs) {
  if (pairs[taskGid]) return 0;
  const event = await getEventOrNull(removed.calendarId, removed.eventId);
  if (!event || event.status === 'cancelled') return 0;
  let task;
  try {
    task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: UNSCHEDULE_TASK_FIELDS } });
  } catch (error) {
    if (error.status === 404) return 0;
    throw error;
  }
  if (parseGcalId(task.notes)) return 0;
  const times = timesFromEvent(event);
  const dates = times?.kind === 'dateTime' ? taskTimesBody(task, times.start, times.end) : times ? { due_on: times.value } : {};
  await linkTaskToEvent(task, event.id, await agendaValueOnTask(task, removed.calendarId), { extra: dates });
  const { removedAt, ...pair } = removed;
  pairs[taskGid] = { ...pair, name: task.name, synced: null };
  await asanaRequest('POST', `/tasks/${taskGid}/stories`, {
    body: { text: `Événement récupéré dans l’agenda le ${frenchDate(Date.now())} – échéance remise` },
  });
  return 1;
}

// --- Une paire --------------------------------------------------------------------

// Doublon : paire arrêtée (signalée dans la popup), rien n'est écrit dans Google ni Asana.
async function stopDuplicatePair(pair, task) {
  const message = `Tâche « ${task.name} » : sa ligne GCAL-ID désigne l’événement d’une autre tâche (tâche dupliquée ?) ; elle n’est pas synchronisée. Retirez cette ligne de la copie.`;
  delete pair.pendingDeletion;
  pair.broken = { side: 'duplicate', at: new Date().toISOString(), message };
  await logError('Synchronisation', message);
  return 0;
}

// `context` : réglages du passage et mémoire des séries lues pendant ce passage
// ({ agendaFields, checkedProjects, seriesMasters, seriesInstances }).
async function syncPair(taskGid, candidate, pairs, context) {
  const { agendaFields, checkedProjects } = context;
  let pair = pairs[taskGid];

  let task = candidate.task;
  if (!task) {
    try {
      task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: TASK_SYNC_FIELDS } });
    } catch (error) {
      if (error.status === 404 && pair) return handleMissingSide(taskGid, pair, 'task', pairs);
      throw error;
    }
  }

  const eventId = parseGcalId(task.notes);
  if (!eventId) {
    // Ligne GCAL-ID retirée : liaison rompue (signalée dans la popup), et la
    // tâche ne recrée pas d'événement d'elle-même.
    if (pair && !pair.broken) {
      const message = `Tâche « ${task.name} » : ligne GCAL-ID retirée, elle n’est plus synchronisée.`;
      pair.broken = { side: 'unlinked', at: new Date().toISOString(), message };
      await logError('Synchronisation', message);
    }
    return 0;
  }
  // Liaison arrêtée (doublon, événement inaccessible…) : plus rien n'est écrit tant que la ligne GCAL-ID ne change pas.
  if (pair?.broken && pair.broken.side !== 'unlinked' && pair.eventId === eventId) return 0;
  if (!pair || pair.eventId !== eventId) {
    // Paire découverte dans un projet coché (créée ailleurs) : pas encore d'état commun.
    pair = { eventId, calendarId: null, projectGid: candidate.projectGid ?? pair?.projectGid ?? null, synced: null };
    // Sous-tâche hors projet (R6) : parentGid lui vaut son abonnement webhook par tâche (server/src/webhooks.js).
    if (!(task.memberships || []).length && task.parent?.gid) pair.parentGid = task.parent.gid;
    pairs[taskGid] = pair;
  }
  pair.name = task.name;
  pair.workspaceGid = task.workspace?.gid ?? pair.workspaceGid;
  // Tâche déplacée vers un autre projet : ses modifications sont cherchées là.
  const memberProjects = (task.memberships || []).map((membership) => membership.project?.gid).filter(Boolean);
  if (memberProjects.length && !memberProjects.includes(pair.projectGid)) {
    pair.projectGid = memberProjects.find((gid) => checkedProjects.has(gid)) || memberProjects[0];
  }
  // Tâche dupliquée dans Asana (« Dupliquer », modèle) : la ligne GCAL-ID copiée désigne l'événement d'une autre paire.
  if (!pair.synced && Object.entries(pairs).some(([gid, other]) => gid !== taskGid && !other.broken && other.eventId === eventId)) {
    return stopDuplicatePair(pair, task);
  }

  const listed = candidate.listed?.calendarId === pair.calendarId ? candidate.listed.event : null;
  // Événement déjà introuvable partout, suppression pas encore confirmable :
  // seul son agenda est relu ; la recherche dans tous les agendas est refaite
  // au moment de confirmer (un déplacement est alors encore repéré).
  // Recherche dans tous les agendas (déplacement dans Google) : seulement s'il
  // reste assez d'appels (serveur) ; sinon au passage suivant, rien n'est conclu.
  const budgetAllowsAllCalendars = async () => {
    if (typeof self.syncBudgetLeft !== 'function') return true;
    const { googleCalendars = [] } = await chrome.storage.local.get('googleCalendars');
    return self.syncBudgetLeft() >= googleCalendars.length + 5;
  };
  const awaitingDeletion = pair.pendingDeletion?.side === 'event'
    && Date.now() - pair.pendingDeletion.since < SYNC_DELETION_CONFIRM_MS;
  // Suppression à confirmer (D3) : recherche dans tous les agendas, puis
  // écriture et commentaire sans coupure par la limite d'appels du serveur.
  if (pair.pendingDeletion?.side === 'event' && !awaitingDeletion && typeof self.syncBudgetLeft === 'function') {
    const { googleCalendars = [] } = await chrome.storage.local.get('googleCalendars');
    if (self.syncBudgetLeft() < googleCalendars.length + 5) return 0;
  }
  const located = pair.seriesId
    ? await locateOccurrence(taskGid, pair, listed, pairs, context)
    : await locateEvent(pair, listed, { otherCalendars: !awaitingDeletion && await budgetAllowsAllCalendars() });
  if (!located) {
    // Versions vues : l'événement annulé, encore listé quelques minutes, n'est
    // pas retraité à chaque passage ; la confirmation suit sa propre cadence
    // (étape 2 du cycle). Un événement restauré change de version.
    candidate.processed = { task: task.modified_at ?? null, event: candidate.listed?.event.updated ?? null };
    return handleMissingSide(taskGid, pair, 'event', pairs);
  }
  if (located.seriesEnded) {
    candidate.processed = { task: task.modified_at ?? null, event: candidate.listed?.event.updated ?? null };
    return handleMissingSide(taskGid, pair, 'event', pairs, true);
  }
  // Événement créé depuis Asana pour une autre tâche (asanaTaskId) : doublon aussi.
  const ownerTaskGid = located.event.extendedProperties?.private?.asanaTaskId;
  if (!pair.synced && ownerTaskGid && ownerTaskGid !== taskGid) return stopDuplicatePair(pair, task);
  delete pair.pendingDeletion; // réapparu (suppression annulée)
  let { event, calendarId } = located;
  const previousCalendarId = pair.calendarId;
  pair.calendarId = calendarId;
  // Occurrence d'une série (y compris liée seule ou avant cette version) :
  // série et début d'origine mémorisés pour la retrouver si Google la renumérote.
  if (event.recurringEventId) {
    Object.assign(pair, occurrenceFields(event));
    // Toute la série a changé et l'identifiant de l'occurrence est toujours
    // valable : le début actuel de la série lui correspond.
    if (candidate.forced === 'series') {
      const series = await seriesMaster(pair, context);
      if (series) pair.seriesStart = seriesStartOf(series.event);
    }
  }
  let updates = 0;

  let agenda = await agendaOptionOfTask(task, agendaFields);
  // Événement déplacé dans un autre agenda depuis Google : l'emporte sauf si
  // « Agenda » a aussi changé dans Asana plus récemment (le plus récent gagne).
  const googleMoveWins = Boolean(pair.synced && previousCalendarId && previousCalendarId !== calendarId)
    && (agenda.optionGid === pair.synced.agendaOptionGid || Date.parse(event.updated) >= Date.parse(task.modified_at));

  // D4 (réglage activé) : heure ou « Agenda » retiré dans Asana depuis le
  // dernier état commun → événement retiré de l'agenda. Réglage désactivé :
  // « — » ne fait rien, une échéance sans heure donne un événement sur toute la journée.
  if (pair.synced && context.removeEventWhenUnscheduled) {
    const timeRemoved = !task.due_at && String(pair.synced.date || '').startsWith('dateTime:');
    const agendaCleared = agenda.hasField && !agenda.optionGid && Boolean(pair.synced.agendaOptionGid);
    if (timeRemoved || agendaCleared) {
      return removeEventForUnscheduledTask(taskGid, task, pair, pairs, event, calendarId,
        timeRemoved ? 'heure retirée dans Asana' : 'agenda retiré dans Asana');
    }
  }

  // « Agenda » modifié dans Asana → l'événement change d'agenda.
  if (pair.synced && !googleMoveWins && agenda.optionGid !== pair.synced.agendaOptionGid
    && agenda.calendarId && agenda.calendarId !== calendarId) {
    if (event.recurringEventId) {
      // Google ne déplace pas une occurrence seule dans un autre agenda.
      if (pair.notice !== 'occurrence-agenda') {
        pair.notice = 'occurrence-agenda';
        await logError('Synchronisation', `Tâche « ${task.name} » : l’événement lié est une occurrence d’une série, il ne change pas d’agenda depuis Asana (déplacez toute la série dans Google Agenda).`);
      }
    } else if (isOrganizedByOther(event)) {
      await noteInvitation(pair, task);
    } else {
      event = await googleRequest('POST', `${eventPath(calendarId, event.id)}/move`, {
        query: { destination: agenda.calendarId, sendUpdates: await sendUpdatesFor(event, agenda.calendarId) },
      });
      calendarId = pair.calendarId = agenda.calendarId;
      updates++;
    }
  }

  // Agenda changé dans Google → « Agenda » de la tâche suit (si l'option existe
  // et que la tâche porte le champ ; sinon rien). Écriture Asana seule, aucun avis aux invités.
  if (googleMoveWins && agenda.calendarId !== calendarId) {
    const value = await agendaValueOnTask(task, calendarId);
    if (value) {
      await asanaRequest('PUT', `/tasks/${taskGid}`, { body: { custom_fields: { [value.fieldGid]: value.optionGid } } });
      agenda = { optionGid: value.optionGid, calendarId, hasField: true };
      updates++;
    }
  }

  // Nom, état « terminée » et description : reportés dans Google seulement
  // quand ils ont changé dans Asana depuis le dernier passage. Sans état
  // mémorisé (paire existante avant cette version), ils sont d'abord mémorisés
  // sans rien modifier.
  // Événement créé depuis Asana : description complète (D2), son empreinte
  // couvre aussi projet, responsable, durée et priorité.
  const description = pair.origin === 'asana' ? asanaEventDescription(task, pair.projectGid) : eventDescriptionFromTask(task.notes);
  let notesHash = await hashText(pair.origin === 'asana' ? description : withoutGcalId(task.notes));
  const previous = pair.synced;
  const patch = {};
  // État « terminée » connu seul (tâche créée depuis Google Agenda, newPair) :
  // le « ✓ » suit dès le premier passage, le nom et la description sont mémorisés.
  const title = eventTitleForTask(task, pair);
  const nameChanged = previous?.name !== undefined && task.name !== previous.name;
  const completedChanged = previous?.completed !== undefined && Boolean(task.completed) !== previous.completed;
  if ((nameChanged || completedChanged) && event.summary !== title) patch.summary = title;
  if (previous?.name !== undefined && notesHash !== previous.notesHash && (event.description || '') !== description) {
    patch.description = description;
  }
  // R4 (événement créé depuis Asana) : responsable changé depuis le dernier état
  // commun → le nouveau est invité, l'ancien retiré seulement si l'extension
  // l'avait ajouté. Sans état connu (paire plus ancienne) : mémorisé sans rien écrire.
  const guest = pair.origin === 'asana' ? await assigneeGuestEmail(task) : undefined;
  let nextInvited;
  if (guest !== undefined && previous?.guest !== undefined && guest !== previous.guest) {
    const sameEmail = (attendee, email) => Boolean(email) && attendee.email?.toLowerCase() === email;
    const attendees = (event.attendees || []).filter((attendee) => !sameEmail(attendee, pair.invitedEmail));
    const add = guest && !attendees.some((attendee) => sameEmail(attendee, guest));
    if (add) attendees.push({ email: guest });
    if (add || attendees.length !== (event.attendees || []).length) patch.attendees = attendees;
    nextInvited = add ? guest : null;
  }
  if (isOrganizedByOther(event) && Object.keys(patch).length) {
    for (const name of Object.keys(patch)) delete patch[name];
    nextInvited = undefined;
    await noteInvitation(pair, task);
  }
  if (Object.keys(patch).length) {
    // Invité ajouté ou retiré : prévenu selon la liste avant et après.
    const notified = patch.attendees ? { attendees: [...(event.attendees || []), ...patch.attendees] } : event;
    event = await googleRequest('PATCH', eventPath(calendarId, event.id), {
      query: { sendUpdates: await sendUpdatesFor(notified, calendarId) },
      body: patch,
    });
    // Écrit seulement après le PATCH réussi : sinon l'ancien invité reste reconnu comme ajouté par l'extension.
    if (nextInvited !== undefined) pair.invitedEmail = nextInvited;
    updates++;
  }

  // Heures (D1) : le côté qui a changé depuis le dernier état commun l'emporte ;
  // si les deux ont changé (ou sans état commun), la modification la plus récente.
  const estimate = estimateHoursOf(task);
  const base = pair.synced?.date;
  const legacy = isLegacyTimesKey(base);
  let taskTimes = timesFromTask(task);
  // Seule « Durée estimé » a changé dans Asana : fin = début + durée (le début
  // reste celui de l'état commun), et due_at de la tâche suit.
  let durationOnly = false;
  if (taskTimes?.kind === 'dateTime' && !legacy && base?.startsWith('dateTime:')
    && previous.estimate !== undefined && estimate && estimate !== previous.estimate) {
    const [baseStart, baseEnd] = base.slice('dateTime:'.length).split('/');
    const startAt = task.start_at ? toMinuteIso(task.start_at) : null;
    if (taskTimes.end === baseEnd && (!startAt || startAt === baseStart)) {
      taskTimes = { kind: 'dateTime', start: baseStart, end: addMinutesIso(baseStart, Math.round(estimate * 60)) };
      durationOnly = true;
    }
  }
  const eventTimes = timesFromEvent(event);
  const taskKey = timesKey(taskTimes);
  const eventKey = timesKey(eventTimes);
  // Paire d'avant la 1.9 (échéance = début de l'événement) : chaque côté est
  // comparé à son ancienne valeur ; tant que rien ne change, rien n'est réécrit.
  const taskChanged = base === undefined || (legacy
    ? (task.due_at ? `dateTime:${toMinuteIso(task.due_at)}` : taskKey) !== base
    : taskKey !== base);
  // Durée de l'événement au dernier état commun (minutes) ; paire ancienne : synced.duration.
  const baseMinutes = legacy ? previous.duration ?? null
    : base?.startsWith('dateTime:') ? minutesBetween(...base.slice('dateTime:'.length).split('/')) : null;
  const eventMinutes = eventTimes?.kind === 'dateTime' ? minutesBetween(eventTimes.start, eventTimes.end) : null;
  const eventChanged = base === undefined || (legacy
    ? (eventTimes?.kind === 'dateTime' ? `dateTime:${eventTimes.start}` : eventKey) !== base
      || (baseMinutes !== null && eventMinutes !== null && eventMinutes !== baseMinutes)
    : eventKey !== base);
  let syncedKey = legacy && !taskChanged && !eventChanged ? base : eventKey;
  let syncedEstimate = estimate;
  if (taskKey !== eventKey && (taskChanged || eventChanged)) {
    let winner;
    if (taskChanged && !eventChanged) winner = 'task';
    else if (eventChanged && !taskChanged) winner = 'event';
    // Invitation : l'heure de l'organisateur l'emporte toujours.
    else winner = !isOrganizedByOther(event) && Date.parse(task.modified_at) > Date.parse(event.updated) ? 'task' : 'event';

    if (winner === 'event' && eventTimes) {
      // Une seule écriture, seulement de ce qui diffère (pas de ping-pong).
      const body = eventTimes.kind === 'dateTime'
        ? taskTimesBody(task, eventTimes.start, eventTimes.end)
        : (task.due_on === eventTimes.value && !task.due_at ? {} : { due_on: eventTimes.value });
      // Passage en « toute la journée » d'une tâche avec start_at : Asana veut
      // due_at dans la requête qui retire start_at, donc deux requêtes sûres.
      // shortcut: une coupure entre les deux laisse la tâche sans échéance (l'événement garde sa date), à fusionner si Asana admet { start_at: null, due_on } en une requête.
      if (eventTimes.kind === 'date' && task.start_at) {
        await asanaRequest('PUT', `/tasks/${taskGid}`, { body: { start_at: null, due_at: null } });
        updates++;
      }
      // « Durée estimé » seulement si la durée a changé (allonger, raccourcir) :
      // un événement glissé garde la durée choisie dans Asana.
      const field = customFieldOf(task.custom_fields, DURATION_FIELD_GID);
      if (field && eventMinutes !== null && (baseMinutes === null || eventMinutes !== baseMinutes)) {
        const hours = hoursFromMinutes(eventMinutes);
        if (hours !== estimate) body.custom_fields = durationFieldsFor(hours, Boolean(customFieldOf(task.custom_fields, ESTIMATED_TIME_FIELD_GID)));
        syncedEstimate = hours > 0 ? hours : null;
        field.number_value = hours; // description et empreinte ci-dessous
      }
      if (Object.keys(body).length) {
        await asanaRequest('PUT', `/tasks/${taskGid}`, { body });
        updates++;
      }
    } else if (winner === 'task' && taskTimes) {
      // Tâche liée à toute la série (liaison antérieure aux tâches par
      // occurrence) : déplacer l'événement principal décalerait toute la
      // série. Une occurrence, elle, se déplace seule (exception Google).
      if (event.recurrence && !event.recurringEventId) {
        if (pair.notice !== 'recurring') {
          pair.notice = 'recurring';
          await logError('Synchronisation', `Tâche « ${task.name} » : l’événement lié est récurrent, sa date n’est pas modifiée depuis Asana.`);
        }
      } else if (isOrganizedByOther(event)) {
        await noteInvitation(pair, task);
      } else {
        event = await googleRequest('PATCH', eventPath(calendarId, event.id), {
          query: { sendUpdates: await sendUpdatesFor(event, calendarId) },
          body: eventTimesFor(taskTimes, event),
        });
        syncedKey = taskKey;
        updates++;
      }
    }
    // Échéance retirée d'un côté : rien à reporter, l'autre côté reste tel quel.
  }
  // Durée seule changée et reportée (ou déjà juste) dans l'événement : due_at suit.
  if (durationOnly && syncedKey === taskKey) {
    const body = taskTimesBody(task, taskTimes.start, taskTimes.end);
    if (Object.keys(body).length) {
      await asanaRequest('PUT', `/tasks/${taskGid}`, { body });
      updates++;
    }
  }

  // R7 (réglage fillActualTime, désactivé par défaut) : événement terminé depuis
  // moins de 7 jours (pas de rattrapage massif à l'activation) et champ « Temps
  // effectif » vide → durée réelle écrite une seule fois (pair.actualTimeDone).
  const finalTimes = timesFromEvent(event);
  if (context.fillActualTime && !pair.actualTimeDone && finalTimes?.kind === 'dateTime'
    && Date.parse(finalTimes.end) <= Date.now() && Date.now() - Date.parse(finalTimes.end) < 7 * DAY_MS) {
    const field = (task.custom_fields || []).find((item) => item.name === ACTUAL_TIME_FIELD_NAME && item.resource_subtype === 'number');
    const minutes = minutesBetween(finalTimes.start, finalTimes.end);
    if (field) {
      if (field.number_value == null && minutes > 0) {
        await asanaRequest('PUT', `/tasks/${taskGid}`, { body: { custom_fields: { [field.gid]: hoursFromMinutes(minutes) } } });
        updates++;
      }
      pair.actualTimeDone = true;
    }
  }

  // Empreinte après les heures : la « Durée estimée » écrite ici ne fait pas
  // réécrire la description (ni prévenir les invités) au passage suivant.
  if (pair.origin === 'asana') notesHash = await hashText(asanaEventDescription(task, pair.projectGid));

  pair.synced = {
    date: syncedKey,
    agendaOptionGid: agenda.optionGid,
    name: task.name,
    completed: Boolean(task.completed),
    notesHash,
    estimate: syncedEstimate,
    ...(pair.origin === 'asana' && (guest !== undefined ? guest : previous?.guest) !== undefined
      ? { guest: guest !== undefined ? guest : previous.guest } : {}),
    // Paire ancienne : durée gardée pour repérer un allongement (M2).
    ...(legacy ? { duration: previous.duration } : {}),
  };
  candidate.processed = { task: task.modified_at ?? null, event: event.updated ?? null };
  return updates;
}

// start_at et due_at d'une tâche à écrire pour ces heures ; {} s'ils sont déjà
// justes. Asana veut due_at dans la requête qui change start_at.
function taskTimesBody(task, start, end) {
  const same = (value, expected) => Boolean(value) && toMinuteIso(value) === expected;
  // Durée nulle : Asana refuse start_at = due_at, seule l'échéance est écrite.
  if (Date.parse(start) >= Date.parse(end)) return !task.start_at && same(task.due_at, end) ? {} : { start_at: null, due_at: end };
  if (same(task.start_at, start) && same(task.due_at, end)) return {};
  return { start_at: start, due_at: end };
}

// --- Cycle ------------------------------------------------------------------------

// Alarme, bouton « Actualiser » et activité dans Google Agenda demandent un
// passage ; une demande arrivée pendant qu'un passage attend son tour est
// couverte par celui-ci (pas d'empilement).
let queuedSyncCycle = null;

function runSyncCycle() {
  if (!queuedSyncCycle) {
    queuedSyncCycle = withPairsLock(() => {
      queuedSyncCycle = null;
      return syncCycle();
    });
  }
  return queuedSyncCycle;
}

// Dernières versions traitées de chaque paire (mémoire du service worker) :
// avec la marge d'horloge, chaque passage revoit les modifications des 10
// dernières minutes ; une paire inchangée depuis n'est pas retraitée.
const processedPairVersions = new Map();

// Projets lus à deux vitesses : le projet affiché dans Asana ou actif
// récemment à chaque passage (5 s en mode rapide ; 1 min seulement sur un
// serveur prévenu par Asana, self.syncSettings.hotProjectMs), les autres une
// fois par minute. Chaque projet garde son propre point de reprise (mémoire du service
// worker ; au redémarrage, le point de reprise global sert pour tous).
const HOT_PROJECT_MS = 10 * 60 * 1000;
const hotProjectsUntil = new Map();
const projectPolledAt = new Map();

function markProjectHot(projectGid) {
  if (projectGid) hotProjectsUntil.set(projectGid, Date.now() + (self.syncSettings?.hotProjectMs ?? HOT_PROJECT_MS));
}

// Agendas lus de la même façon : chacun a son point de reprise ; un agenda
// signalé (notification Google sur le serveur) est relu au passage suivant.
const calendarPolledAt = new Map();
const dirtyCalendars = new Set();

function markCalendarDirty(calendarId) {
  if (calendarId) dirtyCalendars.add(calendarId);
}

// Action dans l'onglet Google Agenda signalée au serveur (sans canal Google
// pour elle) : tous les agendas ayant des paires sont relus au passage suivant.
let allCalendarsDirty = false;

function markAllCalendarsDirty() {
  allCalendarsDirty = true;
}

// Tâches annoncées par une notification Asana (supprimée, retirée ou ajoutée à
// un projet) : vérifiées au passage suivant si elles sont liées, sans attendre
// la vérification complète. Un gid sans paire est oublié sans aucun appel.
const suspectTasks = new Set();

function markTaskSuspect(taskGid) {
  if (taskGid) suspectTasks.add(String(taskGid));
}

// Cadences : dans l'extension, projets calmes une fois par minute et agendas à
// chaque passage. Le serveur, prévenu par Asana et Google, les espace
// (self.syncSettings).
function quietProjectPollMs() {
  return self.syncSettings?.quietProjectPollMs ?? 60 * 1000;
}

function quietCalendarPollMs() {
  return self.syncSettings?.quietCalendarPollMs ?? 0;
}

// Marge sous ces cadences : un passage planifié qui arrive un peu avant la
// minute (déclencheur, alarme) relit quand même au lieu d'attendre le suivant.
const QUIET_POLL_TOLERANCE_MS = 5000;

// Serveur (offre gratuite de Cloudflare, nombre d'appels limité par
// traitement) : un passage s'arrête avant la limite et reprend juste après
// (self.syncBudgetLeft, self.requestSyncContinuation). Dans l'extension, aucune limite.
const SYNC_BUDGET_RESERVE = 8;

function syncBudgetExhausted() {
  return typeof self.syncBudgetLeft === 'function' && self.syncBudgetLeft() < SYNC_BUDGET_RESERVE;
}

function requestSyncContinuation() {
  const hook = self.requestSyncContinuation;
  // Dans le service worker, cette fonction est elle-même
  // self.requestSyncContinuation : sans ce contrôle, elle s'appellerait sans fin.
  if (typeof hook === 'function' && hook !== requestSyncContinuation) hook();
}

// Vérification complète en cours : paires déjà vérifiées (elle peut s'étaler
// sur plusieurs passages côté serveur).
const fullCheckDone = new Set();

// R6 : découverte des sous-tâches hors projet créées dans Asana (les listes des
// projets ne les contiennent pas), repli de searchSubtasks quand la recherche
// d'Asana est refusée (offre gratuite). Tour par tour : une liste des tâches
// ouvertes d'un projet coché à la fois, puis les sous-tâches (et
// sous-sous-tâches) de ses tâches qui en ont, au plus SUBTASK_PARENTS_PER_PASS
// lectures par passage, au plus une fois par minute ; un nouveau tour ne
// commence que 15 minutes après le précédent (chaque parente lue au plus
// toutes les 15 min). Seules les sous-tâches sans projet sont retenues ; elles
// ne servent que si elles portent une valeur « Agenda » ou une ligne GCAL-ID
// (une sous-tâche hors projet garde les champs du projet de sa parente, vérifié en vrai).
const SUBTASK_PARENTS_PER_PASS = 4;
const SUBTASK_RUN_INTERVAL_MS = 60 * 1000;
const SUBTASK_ROUND_MS = 15 * 60 * 1000;
const SUBTASK_FIELDS = `${TASK_SYNC_FIELDS},num_subtasks`;
let subtaskSweep = { index: Infinity, queue: [], roundAt: 0, runAt: 0 };

async function discoverSubtasks(projectGids, onSubtask, now) {
  const sweep = subtaskSweep;
  if (!projectGids.length || now - sweep.runAt < SUBTASK_RUN_INTERVAL_MS) return;
  sweep.runAt = now;
  for (let reads = 0; reads < SUBTASK_PARENTS_PER_PASS && !syncBudgetExhausted(); reads++) {
    if (!sweep.queue.length) {
      if (!(sweep.index < projectGids.length)) {
        if (now - sweep.roundAt < SUBTASK_ROUND_MS) return;
        Object.assign(sweep, { index: 0, roundAt: now });
      }
      const open = await asanaGetAll('/tasks', { project: projectGids[sweep.index++], completed_since: 'now', opt_fields: 'num_subtasks' });
      sweep.queue = open.filter((task) => task.num_subtasks > 0).map((task) => task.gid);
      continue;
    }
    const subtasks = await asanaGetAll(`/tasks/${sweep.queue.shift()}/subtasks`, { opt_fields: SUBTASK_FIELDS });
    for (const subtask of subtasks) {
      if (!subtask.completed && subtask.num_subtasks > 0) sweep.queue.push(subtask.gid);
      if (!(subtask.memberships || []).length) await onSubtask(subtask);
    }
  }
}

// Sous-tâches hors projet modifiées, par la recherche d'Asana : une requête par
// espace qui a la colonne « Agenda », au plus une fois par minute (même quand
// le serveur espace les projets : aucun webhook de projet ne les couvre),
// limitée aux sous-tâches qui ont une valeur « Agenda ». Point de reprise par
// espace, gardé avec ceux des projets (clé « subtasks:<espace> »). Recherche
// refusée (402 : offre gratuite ; 403) : l'espace passe à discoverSubtasks.
// shortcut: une seule page de 100 résultats, les plus récents (la recherche n'a pas de pages), à découper par modified_at si plus de 100 sous-tâches changent entre deux recherches.
const subtaskSearchRefused = new Set();

async function searchSubtasks(agendaFields, onSubtask, startedAt, sinceIso) {
  for (const [workspaceGid, entry] of Object.entries(agendaFields)) {
    const key = `subtasks:${workspaceGid}`;
    const polledAt = projectPolledAt.get(key);
    if (!entry?.fieldGid || subtaskSearchRefused.has(workspaceGid)
      || (polledAt && startedAt - polledAt < SUBTASK_RUN_INTERVAL_MS - QUIET_POLL_TOLERANCE_MS)) continue;
    if (syncBudgetExhausted()) return;
    const since = polledAt
      ? new Date(Math.max(polledAt - SYNC_CLOCK_MARGIN_MS, startedAt - SYNC_MAX_LOOKBACK_MS)).toISOString()
      : sinceIso;
    let found;
    try {
      found = await asanaGetAll(`/workspaces/${workspaceGid}/tasks/search`, {
        is_subtask: true,
        [`custom_fields.${entry.fieldGid}.is_set`]: true,
        'modified_at.after': since,
        sort_by: 'modified_at',
        opt_fields: TASK_SYNC_FIELDS,
      });
    } catch (error) {
      if (error.status !== 402 && error.status !== 403) throw error;
      subtaskSearchRefused.add(workspaceGid);
      continue;
    }
    projectPolledAt.set(key, startedAt);
    // Sous-tâche ajoutée à un projet : vue par la liste de ce projet.
    for (const subtask of found) if (!(subtask.memberships || []).length) await onSubtask(subtask);
  }
}

// Séries dont des occurrences sont liées : version (date de modification) de
// leur événement principal déjà traitée, et revérification de toutes leurs
// paires quand toute la série a changé (elle peut s'étaler sur plusieurs
// passages côté serveur). Mémoire du service worker.
const seriesVersions = new Map();
const seriesRechecks = new Map();

// Liste allégée des événements modifiés : de quoi repérer ce qui a changé.
const CHANGED_EVENT_FIELDS = 'items(id,status,updated),nextPageToken';
const LAST_SYNC_DISPLAY_INTERVAL_MS = 30 * 1000;
let lastSyncShownAt = 0;

// Vérification complète dans l'extension : au plus 30 paires par passage, pour
// ne pas retenir longtemps le verrou des paires (une tâche créée depuis Google
// Agenda l'attend). Sur le serveur, la limite d'appels découpe déjà le travail.
const FULL_CHECK_CHUNK = 30;
// Les paires dont l'événement a commencé il y a plus de 30 jours n'y entrent
// qu'une fois par jour : leurs modifications restent vues par les listes des
// projets et des agendas, seule une suppression est signalée plus tard. Une
// tâche sans projet, qu'aucune liste ne couvre, reste vérifiée à chaque fois.
const OLD_PAIR_AGE_MS = 30 * DAY_MS;
const OLD_PAIRS_CHECK_MS = DAY_MS;
// Suppression à confirmer : revérifiée au plus toutes les 30 s, et dès que la
// confirmation est possible.
const DELETION_RECHECK_MS = 30 * 1000;
// Écritures de « pairs » groupées pendant le traitement des paires.
const PAIRS_WRITE_BATCH = 25;
const PAIRS_WRITE_INTERVAL_MS = 2000;

function isOldPair(pair, now) {
  const start = Date.parse(startOfTimesKey(pair.synced?.date));
  return Number.isFinite(start) && now - start > OLD_PAIR_AGE_MS;
}

// Paires oubliées (stockage borné, ~2 Mo par valeur sur le serveur) : signalées
// depuis 60 jours, ou tâche terminée dont l'événement est fini depuis 60 jours.
// Rien n'est écrit ailleurs : la ligne GCAL-ID reste, une tâche modifiée est redécouverte.
const PAIR_PRUNE_AGE_MS = 60 * DAY_MS;

function prunePairs(pairs, now) {
  let pruned = 0;
  for (const [taskGid, pair] of Object.entries(pairs)) {
    if (pair.pendingDeletion) continue;
    const key = pair.synced?.date;
    const end = typeof key === 'string' && key !== 'none' ? Date.parse(key.slice(key.indexOf(':') + 1).split('/').pop()) : NaN;
    const brokenAt = Date.parse(pair.broken?.at);
    if ((now - brokenAt > PAIR_PRUNE_AGE_MS) || (pair.synced?.completed === true && now - end > PAIR_PRUNE_AGE_MS)) {
      delete pairs[taskGid];
      pruned++;
    }
  }
  return pruned;
}

function deletionCheckDue(pair, now) {
  const pending = pair.pendingDeletion;
  if (!pending) return false;
  return now - pending.since >= SYNC_DELETION_CONFIRM_MS || now - (pending.checkedAt || pending.since) >= DELETION_RECHECK_MS;
}

// Ordre de traitement : vraies modifications d'abord, puis paires à vérifier.
function candidateRank(found) {
  if (found.task || found.listed) return 0;
  return { state: 1, series: 2, full: 3 }[found.forced] ?? 4;
}

// --- Mémoire du passage -----------------------------------------------------------
// Points de reprise par projet et par agenda, versions déjà traitées, projets
// actifs, agendas et tâches signalés, vérification complète et séries en
// cours : gardés entre deux passages. Sans cela, tout serait relu après chaque
// arrêt du service worker (une trentaine de secondes d'inactivité) ou mise en
// sommeil du Durable Object du serveur. Dans l'extension, zone session
// (mémoire de Chrome, qui survit au redémarrage du service worker) ; sur le
// serveur, son stockage. Mémoire absente ou illisible : on repart de zéro.
const SYNC_MEMO_KEY = 'syncMemo';
// Versions traitées gardées le temps qu'une modification reste dans les listes
// (marge d'horloge de 10 min, relectures espacées de 10 min sur le serveur).
const PROCESSED_VERSION_TTL_MS = 40 * 60 * 1000;
let savedSyncMemo = null;

function syncMemoArea() {
  return onSyncServer() ? chrome.storage.local : (chrome.storage.session || chrome.storage.local);
}

// Fusion sans rien effacer de ce qui est déjà en mémoire (un signal arrivé
// avant le passage, par exemple) : une valeur déjà en mémoire est plus récente.
function mergeMissing(map, entries) {
  for (const [key, value] of Object.entries(entries || {})) {
    if (typeof value === 'number' && !map.has(key)) map.set(key, value);
  }
}

function mergeInto(set, values) {
  if (!Array.isArray(values)) return;
  for (const value of values) if (typeof value === 'string') set.add(value);
}

async function loadSyncMemo() {
  try {
    const { [SYNC_MEMO_KEY]: memo } = await syncMemoArea().get(SYNC_MEMO_KEY);
    if (!memo || typeof memo !== 'object' || memo.v !== 1) return;
    if (savedSyncMemo === null) savedSyncMemo = JSON.stringify(memo);
    mergeMissing(projectPolledAt, memo.projects);
    mergeMissing(calendarPolledAt, memo.calendars);
    mergeMissing(hotProjectsUntil, memo.hot);
    mergeInto(dirtyCalendars, memo.dirty);
    mergeInto(suspectTasks, memo.suspects);
    mergeInto(fullCheckDone, memo.fullDone);
    if (memo.allCalendarsDirty === true) allCalendarsDirty = true;
    const sweep = memo.subtasks;
    if (sweep && typeof sweep === 'object' && Array.isArray(sweep.queue) && subtaskSweep.runAt === 0) {
      subtaskSweep = { index: Number(sweep.index ?? Infinity), queue: sweep.queue.filter(isGid), roundAt: Number(sweep.roundAt) || 0, runAt: Number(sweep.runAt) || 0 };
    }
    for (const [taskGid, version] of Object.entries(memo.versions || {})) {
      if (version && typeof version === 'object' && !processedPairVersions.has(taskGid)) processedPairVersions.set(taskGid, version);
    }
    for (const [seriesId, version] of Object.entries(memo.series || {})) {
      if (!seriesVersions.has(seriesId)) seriesVersions.set(seriesId, version);
    }
    for (const [seriesId, recheck] of Object.entries(memo.rechecks || {})) {
      if (recheck && typeof recheck === 'object' && !seriesRechecks.has(seriesId)) {
        seriesRechecks.set(seriesId, { version: recheck.version, done: new Set(Array.isArray(recheck.done) ? recheck.done : []) });
      }
    }
  } catch (error) {
    // Mémoire illisible : ignorée, tout est relu comme avant.
  }
}

// Écrite en fin de passage, seulement si elle a changé.
async function saveSyncMemo(now) {
  for (const [taskGid, version] of processedPairVersions) {
    if (!(now - (version.at || 0) < PROCESSED_VERSION_TTL_MS)) processedPairVersions.delete(taskGid);
  }
  for (const [projectGid, until] of hotProjectsUntil) if (until <= now) hotProjectsUntil.delete(projectGid);
  for (const polled of [projectPolledAt, calendarPolledAt]) {
    for (const [key, at] of polled) if (now - at > SYNC_MAX_LOOKBACK_MS) polled.delete(key);
  }
  const memo = {
    v: 1,
    projects: Object.fromEntries(projectPolledAt),
    calendars: Object.fromEntries(calendarPolledAt),
    hot: Object.fromEntries(hotProjectsUntil),
    dirty: [...dirtyCalendars],
    suspects: [...suspectTasks],
    fullDone: [...fullCheckDone],
    allCalendarsDirty,
    subtasks: { ...subtaskSweep, index: Number.isFinite(subtaskSweep.index) ? subtaskSweep.index : null },
    versions: Object.fromEntries(processedPairVersions),
    series: Object.fromEntries(seriesVersions),
    rechecks: Object.fromEntries([...seriesRechecks].map(([seriesId, { version, done }]) => [seriesId, { version, done: [...done] }])),
  };
  const json = JSON.stringify(memo);
  if (json === savedSyncMemo) return;
  try {
    await syncMemoArea().set({ [SYNC_MEMO_KEY]: memo });
    savedSyncMemo = json;
  } catch (error) {
    // Mémoire facultative : un échec d'écriture ne bloque pas la synchronisation.
  }
}

async function syncCycle() {
  const data = await chrome.storage.local.get(['asanaAuth', 'googleConnected', 'lastSyncCycleAt', 'lastFullCheckAt', 'lastOldPairsCheckAt', 'syncedProjects', 'pairs', 'agendaFields', 'taskCalendarChoices', 'dueReminders', 'seriesLinks', 'removeEventWhenUnscheduled', 'fillActualTime', 'removedPairs']);
  if (!data.asanaAuth || data.googleConnected !== true) return;
  await loadSyncMemo();

  const startedAt = Date.now();
  const since = Math.max(
    data.lastSyncCycleAt ? data.lastSyncCycleAt - SYNC_CLOCK_MARGIN_MS : 0,
    startedAt - SYNC_MAX_LOOKBACK_MS,
  );
  const sinceIso = new Date(since).toISOString();
  const pairs = data.pairs || {};
  const agendaFields = data.agendaFields || {};
  // Agendas choisis dans la page Asana pour des tâches encore sans échéance.
  const choices = data.taskCalendarChoices || {};
  // Tâches terminées : leur choix d'agenda et leur rappel « échéance » sont oubliés.
  const dueReminders = data.dueReminders || {};
  const finished = new Set();
  const checkedProjects = new Set(data.syncedProjects || []);
  const fullCheck = !data.lastFullCheckAt || startedAt - data.lastFullCheckAt > SYNC_FULL_CHECK_MS;
  const active = Object.entries(pairs).filter(([, pair]) => !pair.broken);
  // Si une recherche échoue pour une raison passagère, le prochain passage
  // repart du même point.
  let complete = true;

  const candidates = new Map();
  const candidate = (taskGid) => {
    if (!candidates.has(taskGid)) candidates.set(taskGid, {});
    return candidates.get(taskGid);
  };
  // Tâches sans GCAL-ID à transformer en événement (task-events.js) : avec
  // « Agenda », ou avec échéance et un agenda choisi dans la page Asana.
  // Rien de choisi : aucun agenda.
  const toCreate = new Map();

  // 0. Tâches à déplacer (série liée passée à un autre projet ou une autre
  //    section depuis Google Agenda, calendar-tasks.js) : avant la lecture des
  //    projets, pour que chaque tâche déplacée y soit lue dans son nouveau projet.
  const moved = await processPendingTaskMoves(pairs);
  let budgetStop = moved.stopped;

  // 1. Tâches modifiées depuis le dernier passage, une requête par projet :
  //    projets cochés (créations et paires), projets des paires existantes et
  //    des tâches qui attendent une échéance.
  const projects = new Set([
    ...checkedProjects,
    ...active.map(([, pair]) => pair.projectGid),
    ...Object.values(choices).map((choice) => choice.projectGid),
  ].filter(Boolean));
  // Projets calmes : au plus environ un relu par seconde (limite d'Asana : 150
  // requêtes par minute sur l'offre gratuite), même avec beaucoup de projets.
  const quietMs = Math.max(quietProjectPollMs(), projects.size * 1000);
  let asanaBlocked = false;
  for (const projectGid of projects) {
    const polledAt = projectPolledAt.get(projectGid);
    const hot = (hotProjectsUntil.get(projectGid) || 0) > startedAt;
    if (polledAt && !hot && startedAt - polledAt < quietMs - QUIET_POLL_TOLERANCE_MS) continue;
    if (syncBudgetExhausted()) {
      budgetStop = true;
      break;
    }
    const projectSince = polledAt
      ? new Date(Math.max(polledAt - SYNC_CLOCK_MARGIN_MS, startedAt - SYNC_MAX_LOOKBACK_MS)).toISOString()
      : sinceIso;
    try {
      const tasks = await asanaGetAll('/tasks', { project: projectGid, modified_since: projectSince, opt_fields: TASK_SYNC_FIELDS });
      projectPolledAt.set(projectGid, startedAt);
      for (const task of tasks) {
        // Modification vue dans les dernières minutes : projet actif, relu à chaque passage.
        if (Date.parse(task.modified_at) > startedAt - 2 * 60 * 1000) markProjectHot(projectGid);
        if (parseGcalId(task.notes)) {
          Object.assign(candidate(task.gid), { task, projectGid });
        } else if (pairs[task.gid]) {
          // Tâche déjà liée dont la ligne GCAL-ID a disparu : liaison à rompre.
          if (!pairs[task.gid].broken) Object.assign(candidate(task.gid), { task, projectGid });
        } else if (!task.completed && (
          (checkedProjects.has(projectGid) && (await agendaOptionOfTask(task, agendaFields)).optionGid)
          || (choices[task.gid] && task.due_at))) {
          toCreate.set(task.gid, { projectGid, name: task.name, version: task.modified_at });
        } else if (task.completed && (choices[task.gid] || dueReminders[task.gid])) {
          finished.add(task.gid);
        }
      }
    } catch (error) {
      // Projet supprimé dans Asana : décoché (réglage de l'extension seulement),
      // sinon il renvoie la même erreur à chaque passage. Rien n'est supprimé dans Asana.
      if (error.status === 404 && checkedProjects.has(projectGid)) {
        const { syncedProjects = [] } = await chrome.storage.local.get('syncedProjects');
        await chrome.storage.local.set({ syncedProjects: syncedProjects.filter((gid) => gid !== projectGid) });
        projectPolledAt.set(projectGid, startedAt);
        continue;
      }
      if (!isPermanentError(error)) complete = false;
      await logError('Synchronisation', `Projet Asana ${projectGid} : ${error.message}`);
      // Asana bloqué : les projets suivants (et la recherche des sous-tâches) le seraient aussi.
      if (error.status === 429) {
        asanaBlocked = true;
        break;
      }
    }
  }

  // Tâches sans projet qui attendent une échéance : relues une à une (rare).
  for (const [taskGid, choice] of Object.entries(choices)) {
    if (choice.projectGid || toCreate.has(taskGid)) continue;
    if (syncBudgetExhausted()) {
      budgetStop = true;
      break;
    }
    try {
      const task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: TASK_SYNC_FIELDS } });
      if (task.completed) finished.add(taskGid);
      else if (!parseGcalId(task.notes) && task.due_at) {
        toCreate.set(taskGid, { projectGid: null, name: task.name, version: task.modified_at });
      }
    } catch (error) {
      if (error.status === 404) finished.add(taskGid);
    }
  }
  if (finished.size) {
    for (const taskGid of finished) {
      delete choices[taskGid];
      delete dueReminders[taskGid];
    }
    await chrome.storage.local.set({ taskCalendarChoices: choices, dueReminders });
  }
  // Rappels « échéance » de plus de 60 jours oubliés (tâches supprimées) ; remindDueDate relit les commentaires.
  const staleReminders = Object.keys(dueReminders).filter((taskGid) => startedAt - Date.parse(dueReminders[taskGid]) > PAIR_PRUNE_AGE_MS);
  if (staleReminders.length) {
    for (const taskGid of staleReminders) delete dueReminders[taskGid];
    await chrome.storage.local.set({ dueReminders });
  }

  // 1 bis. Sous-tâches hors projet (R6), après les projets et avec de la marge
  //    sous la limite d'appels du serveur, comme les tâches des projets : liées
  //    → vérifiées comme une paire ; « Agenda » (parente dans un projet coché,
  //    ou elle-même hors projet) → événement à créer (paire sans projet, suivie
  //    par tâche ; échéance sans heure : commentaire, task-events.js).
  if (!budgetStop && !asanaBlocked && (typeof self.syncBudgetLeft !== 'function' || self.syncBudgetLeft() >= SYNC_BUDGET_RESERVE + 12)) {
    const onSubtask = async (subtask) => {
      const parentProjects = (subtask.parent?.memberships || []).map((membership) => membership.project?.gid);
      if (parseGcalId(subtask.notes) || (pairs[subtask.gid] && !pairs[subtask.gid].broken)) {
        candidate(subtask.gid).task = subtask;
      } else if (!pairs[subtask.gid] && !subtask.completed
        && (!parentProjects.length || parentProjects.some((gid) => checkedProjects.has(gid)))
        && (await agendaOptionOfTask(subtask, agendaFields)).optionGid) {
        toCreate.set(subtask.gid, { projectGid: null, name: subtask.name, version: subtask.modified_at });
      }
    };
    try {
      await searchSubtasks(agendaFields, onSubtask, startedAt, sinceIso);
      if (subtaskSearchRefused.size) await discoverSubtasks([...checkedProjects], onSubtask, startedAt);
    } catch (error) {
      await logError('Synchronisation', `Sous-tâches : ${error.message}`);
    }
  }

  // 2. Paires vérifiées sans attendre une modification : sans état commun,
  //    annoncées par une notification Asana, suppression à confirmer (au plus
  //    toutes les 30 s), et toutes les 30 minutes (vérification complète, par
  //    tranches dans l'extension ; paires anciennes une fois par jour).
  if (!fullCheck) fullCheckDone.clear();
  for (const taskGid of suspectTasks) {
    if (!pairs[taskGid] || pairs[taskGid].broken) suspectTasks.delete(taskGid);
  }
  const includeOldPairs = !data.lastOldPairsCheckAt || startedAt - data.lastOldPairsCheckAt > OLD_PAIRS_CHECK_MS;
  const fullChunk = onSyncServer() ? Infinity : FULL_CHECK_CHUNK;
  let fullQueued = 0;
  let fullLeft = 0;
  for (const [taskGid, pair] of active) {
    if (!pair.synced || suspectTasks.has(taskGid) || deletionCheckDue(pair, startedAt)) {
      candidate(taskGid).forced = 'state';
    } else if (!pair.pendingDeletion && fullCheck && !fullCheckDone.has(taskGid)
      && (includeOldPairs || !pair.projectGid || !isOldPair(pair, startedAt))) {
      if (fullQueued < fullChunk) {
        candidate(taskGid).forced = 'full';
        fullQueued++;
      } else {
        fullLeft++;
      }
    }
  }

  // 3. Événements modifiés (ou supprimés), une requête allégée par agenda.
  //    L'événement principal d'une série dont des occurrences sont liées y
  //    figure quand toute la série change (heure, répétition, suppression…).
  const located = active.filter(([, pair]) => pair.calendarId);
  const taskByEvent = new Map(located.map(([taskGid, pair]) => [`${pair.calendarId} ${pair.eventId}`, taskGid]));
  const seriesLinks = data.seriesLinks || {};
  const seriesKeys = new Set(located.filter(([, pair]) => pair.seriesId).map(([, pair]) => `${pair.calendarId} ${pair.seriesId}`));
  for (const [seriesId, link] of Object.entries(seriesLinks)) if (!link.broken) seriesKeys.add(`${link.calendarId} ${seriesId}`);
  let seriesLinksChanged = false;
  // Relecture de tous les agendas demandée (markAllCalendarsDirty). Arrêt sur
  // la limite d'appels : seuls les agendas pas encore lus restent à relire
  // (marques par agenda), sinon le passage suivant relirait les mêmes premiers
  // agendas et n'atteindrait jamais les suivants ni les paires.
  const allDirty = allCalendarsDirty;
  allCalendarsDirty = false;
  // Événements retirés (D3) dans les 30 jours : leur agenda est relu aussi, un
  //    événement récupéré de la corbeille y réapparaît (R8).
  const removedPairs = data.removedPairs || {};
  const removedPairsBefore = JSON.stringify(removedPairs);
  for (const [taskGid, removed] of Object.entries(removedPairs)) {
    if (!(startedAt - removed.removedAt < REMOVED_PAIR_KEEP_MS)) delete removedPairs[taskGid];
  }
  const removedByEvent = new Map(Object.entries(removedPairs).map(([taskGid, removed]) => [`${removed.calendarId} ${removed.eventId}`, taskGid]));
  const toRestore = new Set();
  const calendarIds = [...new Set([...located.map(([, pair]) => pair.calendarId), ...Object.values(removedPairs).map((removed) => removed.calendarId)])];
  for (const [index, calendarId] of calendarIds.entries()) {
    const polledAt = calendarPolledAt.get(calendarId);
    if (polledAt && !allDirty && !dirtyCalendars.has(calendarId)
      && startedAt - polledAt < quietCalendarPollMs() - QUIET_POLL_TOLERANCE_MS) continue;
    if (syncBudgetExhausted()) {
      budgetStop = true;
      if (allDirty) for (const rest of calendarIds.slice(index)) dirtyCalendars.add(rest);
      break;
    }
    dirtyCalendars.delete(calendarId);
    const calendarSince = polledAt
      ? new Date(Math.max(polledAt - SYNC_CLOCK_MARGIN_MS, startedAt - SYNC_MAX_LOOKBACK_MS)).toISOString()
      : sinceIso;
    try {
      const events = await googleGetAll(`/calendars/${encodeURIComponent(calendarId)}/events`, {
        updatedMin: calendarSince,
        showDeleted: true,
        fields: CHANGED_EVENT_FIELDS,
      });
      calendarPolledAt.set(calendarId, startedAt);
      for (const event of events) {
        const taskGid = taskByEvent.get(`${calendarId} ${event.id}`);
        if (taskGid) candidate(taskGid).listed = { event, calendarId };
        const removedGid = removedByEvent.get(`${calendarId} ${event.id}`);
        if (removedGid && event.status !== 'cancelled') toRestore.add(removedGid);
        // Toute la série modifiée : ses paires sont revérifiées et ses
        // occurrences recherchées sans attendre l'heure, une fois par version.
        if (seriesKeys.has(`${calendarId} ${event.id}`) && seriesVersions.get(event.id) !== event.updated
          && seriesRechecks.get(event.id)?.version !== event.updated) {
          seriesRechecks.set(event.id, { version: event.updated, done: new Set() });
          const link = seriesLinks[event.id];
          if (link && !link.broken && link.checkedAt) {
            link.checkedAt = null;
            seriesLinksChanged = true;
          }
        }
      }
    } catch (error) {
      dirtyCalendars.add(calendarId);
      if (!isPermanentError(error)) complete = false;
      await logError('Synchronisation', `Agenda ${calendarId} : ${error.message}`);
    }
  }
  if (seriesLinksChanged) await chrome.storage.local.set({ seriesLinks });
  for (const [seriesId, recheck] of seriesRechecks) {
    for (const [taskGid, pair] of active) {
      if (pair.seriesId !== seriesId || recheck.done.has(taskGid)) continue;
      const found = candidate(taskGid);
      found.forced = found.forced || 'series';
    }
  }

  // 4. Créations, puis seulement les paires qui ont réellement changé depuis
  //    leur dernier traitement, vraies modifications d'abord. Le stockage
  //    n'est réécrit que si une paire a changé, par lots (tout de suite pour
  //    une liaison rompue ou une occurrence rattachée : un commentaire ou une
  //    note n'est jamais publié deux fois, même si le passage est coupé).
  let updates = moved.updates + await createEventsForTasks(toCreate, pairs);
  for (const taskGid of toRestore) {
    if (syncBudgetExhausted()) break; // revu à la prochaine modification de l'événement
    try {
      updates += await restoreRemovedPair(taskGid, removedPairs[taskGid], pairs);
      delete removedPairs[taskGid];
      await chrome.storage.local.set({ pairs });
    } catch (error) {
      await logError('Synchronisation', `Tâche « ${removedPairs[taskGid].name || taskGid} » : ${error.message}`);
    }
  }
  // Avant le traitement des paires : une suppression confirmée y ajoute sa trace.
  if (JSON.stringify(removedPairs) !== removedPairsBefore) await chrome.storage.local.set({ removedPairs });
  const context = {
    agendaFields, checkedProjects, seriesMasters: new Map(), seriesInstances: new Map(),
    removeEventWhenUnscheduled: data.removeEventWhenUnscheduled === true,
    fillActualTime: data.fillActualTime === true,
  };
  let unsavedPairs = 0;
  let pairsSavedAt = Date.now();
  const savePairs = async () => {
    if (!unsavedPairs) return;
    unsavedPairs = 0;
    pairsSavedAt = Date.now();
    await chrome.storage.local.set({ pairs });
  };
  const ordered = [...candidates].sort(([, a], [, b]) => candidateRank(a) - candidateRank(b));
  for (const [taskGid, found] of ordered) {
    if (syncBudgetExhausted()) {
      budgetStop = true;
      break;
    }
    const seen = processedPairVersions.get(taskGid);
    const taskVersion = found.task?.modified_at;
    const eventVersion = found.listed?.event.updated;
    if (!found.forced && seen
      && (taskVersion === undefined || taskVersion === seen.task)
      && (eventVersion === undefined || eventVersion === seen.event)) {
      continue;
    }
    const before = JSON.stringify(pairs[taskGid] ?? null);
    try {
      updates += await syncPair(taskGid, found, pairs, context);
      if (found.processed) processedPairVersions.set(taskGid, { ...found.processed, at: startedAt });
      if (found.forced === 'full') fullCheckDone.add(taskGid);
      suspectTasks.delete(taskGid);
      seriesRechecks.get(pairs[taskGid]?.seriesId)?.done.add(taskGid);
    } catch (error) {
      // Échec pendant la vérification complète : nouvel essai à la suivante
      // (sinon les mêmes paires en échec occuperaient chaque tranche et la
      // vérification ne finirait jamais).
      if (found.forced === 'full') fullCheckDone.add(taskGid);
      await logError('Synchronisation', `Tâche « ${pairs[taskGid]?.name || taskGid} » : ${error.message}`);
    }
    const after = pairs[taskGid] ?? null;
    if (JSON.stringify(after) !== before) {
      unsavedPairs++;
      const previous = JSON.parse(before);
      const critical = Boolean(after?.broken) !== Boolean(previous?.broken) || after?.eventId !== previous?.eventId;
      if (critical || unsavedPairs >= PAIRS_WRITE_BATCH || Date.now() - pairsSavedAt >= PAIRS_WRITE_INTERVAL_MS) await savePairs();
    }
  }
  await savePairs();

  // 5. Séries liées : tâches des occurrences qui entrent dans l'horizon de 4
  //    semaines (calendar-tasks.js), après les paires.
  if (!budgetStop) {
    const extended = await extendLinkedSeries(pairs);
    updates += extended.updates;
    if (extended.stopped) budgetStop = true;
  }

  // « Dernière synchronisation » : écrite s'il y a eu des mises à jour, sinon
  // au plus toutes les 30 s (le mode rapide passe toutes les 5 s).
  const showLastSync = updates > 0 || Date.now() - lastSyncShownAt > LAST_SYNC_DISPLAY_INTERVAL_MS;
  if (showLastSync) lastSyncShownAt = Date.now();
  // Limite d'appels atteinte (serveur) : la suite au traitement suivant, sans
  // avancer les points de reprise.
  if (budgetStop) {
    complete = false;
    requestSyncContinuation();
  }
  // Vérification complète terminée seulement quand toutes ses tranches sont passées.
  const fullCheckFinished = fullCheck && !budgetStop && fullLeft === 0;
  if (fullCheckFinished) fullCheckDone.clear();
  // Revérifications de séries menées à leur terme : version retenue.
  if (!budgetStop) {
    for (const [seriesId, recheck] of seriesRechecks) seriesVersions.set(seriesId, recheck.version);
    seriesRechecks.clear();
  }
  if (prunePairs(pairs, startedAt)) await chrome.storage.local.set({ pairs });
  await saveSyncMemo(Date.now());
  await chrome.storage.local.set({
    ...(complete ? { lastSyncCycleAt: startedAt } : {}),
    ...(fullCheckFinished ? { lastFullCheckAt: startedAt } : {}),
    ...(fullCheckFinished && includeOldPairs ? { lastOldPairsCheckAt: startedAt } : {}),
    ...(showLastSync ? { lastSync: { at: new Date().toISOString(), updates } } : {}),
  });
}

// --- Mode rapide ------------------------------------------------------------
// Tant que la personne est active sur l'ordinateur (chrome.idle), un passage
// toutes les 5 s ; inactif ou écran verrouillé, l'alarme d'une minute prend
// le relais. Chaque passage appelle des API d'extension, ce qui garde le
// service worker actif entre deux passages.

const FAST_SYNC_INTERVAL_MS = 5000;
const IDLE_DETECTION_SECONDS = 60;
let fastSyncActive = false;
let fastSyncTimer = null;

function scheduleFastSync() {
  clearTimeout(fastSyncTimer);
  if (!fastSyncActive) return;
  fastSyncTimer = setTimeout(async () => {
    try {
      await runSyncCycle();
    } catch (error) {
      await logError('Synchronisation', error);
    }
    scheduleFastSync();
  }, FAST_SYNC_INTERVAL_MS);
}

function setFastSync(active) {
  if (active === fastSyncActive) return;
  fastSyncActive = active;
  if (active) scheduleFastSync();
  else clearTimeout(fastSyncTimer);
}

async function startFastSyncIfActive() {
  if (!chrome.idle) return;
  chrome.idle.setDetectionInterval(IDLE_DETECTION_SECONDS);
  setFastSync((await chrome.idle.queryState(IDLE_DETECTION_SECONDS)) === 'active');
}

// Liaisons créées par la version 0.3.0 (clé eventLinks) : reprises sans état
// commun, la modification la plus récente l'emportera au premier passage.
function migrateEventLinks() {
  return withPairsLock(async () => {
    const { eventLinks, pairs = {}, asanaProjects = [] } = await chrome.storage.local.get(['eventLinks', 'pairs', 'asanaProjects']);
    if (!eventLinks) return;
    for (const [eventId, link] of Object.entries(eventLinks)) {
      if (pairs[link.taskGid]) continue;
      pairs[link.taskGid] = {
        eventId,
        calendarId: link.calendarId,
        projectGid: link.projectGid,
        workspaceGid: asanaProjects.find((project) => project.gid === link.projectGid)?.workspaceGid ?? null,
        synced: null,
      };
    }
    await chrome.storage.local.set({ pairs });
    await chrome.storage.local.remove('eventLinks');
  });
}
