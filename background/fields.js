// Fuseau et champs personnalisés Asana utilisés par le moteur (extension et
// serveur : chargé par background.js et assemblé par server/build.mjs).
//
// shortcut: gids propres à l'espace L&M Design, à déplacer en configuration si l'outil sert ailleurs.

// Toutes les heures d'événement et tout « jour local » : ce fuseau, jamais un
// décalage fixe (le serveur tourne en UTC).
const TIME_ZONE = 'America/Toronto';

// « Durée estimé » : nombre, en heures, 2 décimales.
const DURATION_FIELD_GID = '1203259631486527';
// « L&M Priorité » : liste (Prioritaire · Tâche Prioritaire · Faible peut être repoussé · Projet Prioritaire).
const PRIORITY_FIELD_GID = '1209417472274777';
// « Agenda » : liste, une option par agenda Google (agenda-field.js).
const AGENDA_FIELD_GID = '1219329140572378';

// « Temps effectif » (R7) : gid inconnu, cherché par ce nom exact parmi les champs de la tâche.
const ACTUAL_TIME_FIELD_NAME = 'Temps effectif';

// Projet, tâche parente, responsable (email : invitation R4) et priorité : titre
// et description des événements créés depuis Asana (D2) et couleur selon la priorité.
const TASK_CONTEXT_FIELDS = 'assignee.name,assignee.email,memberships.project.name,parent.name,parent.memberships.project.name,custom_fields.enum_value.name';

function customFieldOf(fields, gid) {
  return (fields || []).find((field) => field?.gid === gid) || null;
}

// Valeur de « Durée estimé » d'une tâche (heures) ; null si vide, absente ou nulle.
function estimateHoursOf(task) {
  const value = customFieldOf(task?.custom_fields, DURATION_FIELD_GID)?.number_value;
  return typeof value === 'number' && value > 0 ? value : null;
}

// Minutes → heures à 2 décimales (0,25 = 15 min, 1,5 = 1 h 30).
function hoursFromMinutes(minutes) {
  return Math.round((minutes / 60) * 100) / 100;
}

// Nom de l'option « L&M Priorité » de la tâche ; null si vide ou absente.
function priorityNameOf(task) {
  return customFieldOf(task?.custom_fields, PRIORITY_FIELD_GID)?.enum_value?.name || null;
}

// Couleur de l'événement lié selon « L&M Priorité » (colorId Google) ; null :
// couleur de l'agenda. Noms comparés sans accents ni casse (normalizedFieldName, sync.js).
const PRIORITY_COLORS = { prioritaire: '11', 'tache prioritaire': '6', 'projet prioritaire': '3', 'faible peut etre repousse': '8' };

function priorityColorOf(task) {
  return PRIORITY_COLORS[normalizedFieldName(priorityNameOf(task))] || null;
}

function asanaTaskUrl(taskGid) {
  return `https://app.asana.com/0/0/${taskGid}`;
}
