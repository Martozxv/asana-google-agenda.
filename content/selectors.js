// Tous les sélecteurs DOM de Google Agenda utilisés par l'extension.
// Google modifie régulièrement son interface : si la liste « Projet Asana »
// n'apparaît plus, c'est ce fichier qu'il faut mettre à jour.
//
// On évite les classes CSS générées (illisibles et changeantes) au profit des
// identifiants connus, des rôles d'accessibilité et des libellés FR/EN.

const CALENDAR_SELECTORS = {
  // Fenêtre rapide de création (et toute autre boîte de dialogue).
  dialog: '[role="dialog"]',

  // Champ titre de l'événement (fenêtre rapide et page complète).
  titleInput: [
    '#xTiIn',
    'input[aria-label="Ajouter un titre"]',
    'input[aria-label="Ajouter un titre et une heure"]',
    'input[aria-label="Titre"]',
    'input[aria-label="Add title"]',
    'input[aria-label="Add title and time"]',
    'input[aria-label="Title"]',
    'input[placeholder="Ajouter un titre"]',
    'input[placeholder="Add title"]',
  ].join(', '),

  // Bouton « Enregistrer » : identifiants connus, sinon recherche par texte.
  saveButton: '#xSaveBu, [jsname="x8hlje"]',
  saveButtonTexts: ['Enregistrer', 'Save'],
  clickable: 'button, [role="button"]',

  // Onglets de la fenêtre rapide (Événement, Tâche, Absent du bureau…) :
  // la liste n'est proposée que pour un « Événement ».
  selectedTab: '[role="tab"][aria-selected="true"]',
  eventTabTexts: ['Événement', 'Event'],
  // Types pour lesquels les champs Asana sont toujours masqués (fenêtre
  // rapide et page complète).
  hiddenEventTypeTexts: [
    'Absent du bureau', 'Besoin de concentration', 'Emplacement de travail',
    'Out of office', 'Focus time', 'Working location',
  ],
  // Bouton de la fenêtre rapide qui ouvre la page complète : les choix suivent.
  moreOptionsTexts: ['Autres options', 'More options'],

  // Heures de début et de fin (page complète) : durée estimée préremplie. À
  // défaut (fenêtre rapide), une plage « 10:00 – 11:00 » est lue dans le texte.
  startTimeInput: '[aria-label="Heure de début"], [aria-label="Start time"]',
  endTimeInput: '[aria-label="Heure de fin"], [aria-label="End time"]',

  // Fenêtre de détail d'un événement existant (clic sur l'événement) : son
  // bloc porte l'identifiant « eid », et elle a un bouton « Modifier ».
  eventIdAttribute: 'data-eventid',
  editEventLabels: ["Modifier l'événement", 'Edit event'],

  // Page complète d'édition. Groupe 1 : identifiant « eid » d'un événement
  // existant (absent pour un nouvel événement).
  editPagePath: /\/r\/eventedit(?:\/([^/?#]+))?/,
};
