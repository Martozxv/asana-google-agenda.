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
