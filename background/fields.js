// Fuseau et champs personnalisés Asana utilisés par le moteur (extension et
// serveur : chargé par background.js et assemblé par server/build.mjs).
//
// shortcut: gids propres à l'espace Asana de l'entreprise, à déplacer en configuration si l'outil sert ailleurs.

// Toutes les heures d'événement et tout « jour local » : ce fuseau, jamais un
// décalage fixe (le serveur tourne en UTC).
const TIME_ZONE = 'America/Toronto';

// « Durée estimé » (« Temps restant ») : nombre, en heures, 2 décimales.
const DURATION_FIELD_GID = '1203259631486527';
// « Estimated time » (« Temps estimé ») : durée Asana en minutes, recopiée de
// « Durée estimé » à chaque écriture (jamais lue).
const ESTIMATED_TIME_FIELD_GID = '1208272702878157';
// « Priorité » : liste (Prioritaire · Tâche Prioritaire · Faible peut être repoussé · Projet Prioritaire).
const PRIORITY_FIELD_GID = '1209417472274777';
// « Agenda » : liste, une option par agenda Google (agenda-field.js).
const AGENDA_FIELD_GID = '1219329140572378';

// « Temps effectif » (R7) : gid inconnu, cherché par ce nom exact parmi les champs de la tâche.
const ACTUAL_TIME_FIELD_NAME = 'Temps effectif';

// Projet, tâche parente, responsable (email : invitation R4) et priorité : titre
// et description des événements créés depuis Asana (D2).
const TASK_CONTEXT_FIELDS = 'assignee.name,assignee.email,memberships.project.name,parent.name,parent.memberships.project.name,custom_fields.enum_value.name';

function customFieldOf(fields, gid) {
  return (fields || []).find((field) => field?.gid === gid) || null;
}

// Valeur de « Durée estimé » d'une tâche (heures) ; null si vide, absente ou nulle.
function estimateHoursOf(task) {
  const value = customFieldOf(task?.custom_fields, DURATION_FIELD_GID)?.number_value;
  return typeof value === 'number' && value > 0 ? value : null;
}

// Valeurs à écrire pour « Durée estimé » = hours ; aussi « Estimated time » (minutes)
// si withEstimatedTime : la tâche ou son projet porte ce champ (sinon Asana refuse la requête).
function durationFieldsFor(hours, withEstimatedTime) {
  return { [DURATION_FIELD_GID]: hours, ...(withEstimatedTime ? { [ESTIMATED_TIME_FIELD_GID]: Math.round(hours * 60) } : {}) };
}

// Minutes → heures à 2 décimales (0,25 = 15 min, 1,5 = 1 h 30).
function hoursFromMinutes(minutes) {
  return Math.round((minutes / 60) * 100) / 100;
}

// Nom de l'option « Priorité » de la tâche ; null si vide ou absente.
function priorityNameOf(task) {
  return customFieldOf(task?.custom_fields, PRIORITY_FIELD_GID)?.enum_value?.name || null;
}

function asanaTaskUrl(taskGid) {
  return `https://app.asana.com/0/0/${taskGid}`;
}
