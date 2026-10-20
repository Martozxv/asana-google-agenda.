// Liste « Agenda Google » du panneau de tâche Asana (content/asana.js).
// Choisir un agenda :
// - tâche déjà liée : l'événement est déplacé dans cet agenda (jamais supprimé) ;
// - tâche avec échéance et heure : l'événement est créé tout de suite ;
// - tâche sans échéance avec heure : le choix est gardé, l'événement est créé par le
//   cycle de synchronisation dès qu'une échéance est ajoutée.
//
// Stockage (chrome.storage.local) :
//   taskCalendarChoices { [taskGid]: { calendarId, projectGid, since } }

const ASANA_PAGE_TASK_FIELDS = 'name,notes,completed,due_on,due_at,workspace,memberships.project.gid,custom_fields.gid,custom_fields.enum_value.gid';

function firstProjectOf(task) {
  return (task.memberships || []).map((membership) => membership.project?.gid).find(Boolean) || null;
}

// La tâche a-t-elle la colonne « Agenda » de l'extension (projet coché) ?
async function hasNativeAgendaField(task) {
  const { agendaFields = {} } = await chrome.storage.local.get('agendaFields');
  const entry = agendaFields[task.workspace?.gid];
  return Boolean(entry && (task.custom_fields || []).some((field) => field.gid === entry.fieldGid));
}

async function asanaTaskCalendarState(taskGid) {
  const { asanaAuth, googleConnected, googleCalendars = [], pairs = {}, taskCalendarChoices = {}, excludedCalendars = [] } =
    await chrome.storage.local.get(['asanaAuth', 'googleConnected', 'googleCalendars', 'pairs', 'taskCalendarChoices', 'excludedCalendars']);
  const connected = Boolean(asanaAuth) && googleConnected === true;
  if (!connected) return { connected: false, calendars: [] };

  const task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: ASANA_PAGE_TASK_FIELDS } });
  const eventId = parseGcalId(task.notes);
  const pair = pairs[taskGid];
  const choice = taskCalendarChoices[taskGid];
  const calendarId = eventId
    ? (pair && pair.eventId === eventId && !pair.broken ? pair.calendarId : null)
    : choice?.calendarId ?? null;
  return {
    connected: true,
    // Agendas décochés dans la popup retirés, sauf celui où est déjà la tâche.
    calendars: googleCalendars
      .filter((calendar) => !excludedCalendars.includes(calendar.id) || calendar.id === calendarId)
      .map(({ id, name }) => ({ id, name })),
    linked: Boolean(eventId),
    calendarId,
    pending: !eventId && Boolean(choice),
    hasDue: Boolean(task.due_at),
    completed: Boolean(task.completed),
    nativeField: await hasNativeAgendaField(task),
  };
}

function setAsanaTaskCalendar(taskGid, calendarId) {
  return withPairsLock(async () => {
    const { googleCalendars = [], pairs = {}, taskCalendarChoices = {} } =
      await chrome.storage.local.get(['googleCalendars', 'pairs', 'taskCalendarChoices']);
    if (calendarId && !googleCalendars.some((calendar) => calendar.id === calendarId)) {
      throw new Error('Agenda inconnu : cliquez sur « Actualiser » dans la popup.');
    }
    const task = await asanaRequest('GET', `/tasks/${taskGid}`, { query: { opt_fields: ASANA_PAGE_TASK_FIELDS } });
    const eventId = parseGcalId(task.notes);

    if (eventId) {
      // Tâche liée : l'événement change d'agenda.
      if (!calendarId) {
        throw new Error('L’événement existe déjà : choisissez un autre agenda pour le déplacer (il n’est jamais supprimé).');
      }
      let pair = pairs[taskGid];
      if (!pair || pair.eventId !== eventId || pair.broken) {
        const located = await locateEvent({ eventId, calendarId: pair?.calendarId ?? null }, null);
        if (!located) throw new Error('événement lié introuvable dans vos agendas modifiables.');
        pair = {
          eventId,
          calendarId: located.calendarId,
          projectGid: firstProjectOf(task),
          workspaceGid: task.workspace?.gid ?? null,
          name: task.name,
          synced: null,
        };
        pairs[taskGid] = pair;
      }
      if (pair.calendarId !== calendarId) {
        // Google ne déplace pas une occurrence seule dans un autre agenda.
        if (pair.seriesId || occurrenceStartFromId(eventId)) {
          throw new Error('Cet événement est une occurrence d’une série : il ne change pas d’agenda depuis Asana (déplacez toute la série dans Google Agenda).');
        }
        // Invités prévenus selon la même règle que le cycle (sendUpdatesFor).
        const event = await googleRequest('GET', eventPath(pair.calendarId, eventId));
        await googleRequest('POST', `${eventPath(pair.calendarId, eventId)}/move`, {
          query: { destination: calendarId, sendUpdates: await sendUpdatesFor(event, calendarId) },
        });
        pair.calendarId = calendarId;
      }
      // Colonne « Agenda » présente : mise à la même valeur, pour rester cohérente.
      const agendaValue = await agendaValueOnTask(task, calendarId);
      if (agendaValue) {
        await asanaRequest('PUT', `/tasks/${taskGid}`, { body: { custom_fields: { [agendaValue.fieldGid]: agendaValue.optionGid } } });
        if (pair.synced) pair.synced.agendaOptionGid = agendaValue.optionGid;
      }
      await chrome.storage.local.set({ pairs });
    } else if (!calendarId) {
      delete taskCalendarChoices[taskGid];
      await chrome.storage.local.set({ taskCalendarChoices });
    } else {
      // Choix explicite : une ancienne liaison rompue de cette tâche n'empêche plus la création.
      if (pairs[taskGid]?.broken) delete pairs[taskGid];
      taskCalendarChoices[taskGid] = { calendarId, projectGid: firstProjectOf(task), since: new Date().toISOString() };
      await chrome.storage.local.set({ pairs, taskCalendarChoices });
      if (task.due_at && !task.completed) {
        await createEventForTask(taskGid, firstProjectOf(task), pairs);
        await chrome.storage.local.set({ pairs });
      }
    }
    return asanaTaskCalendarState(taskGid);
  });
}
