// Tous les repères DOM de la page Asana utilisés par l'extension.
// Asana modifie régulièrement son interface : si la liste « Agenda Google »
// n'apparaît plus dans le panneau d'une tâche, c'est ce fichier qu'il faut
// mettre à jour.
//
// Asana génère ses classes CSS : on se repère aux libellés visibles du panneau
// de tâche (français et anglais) et à leur position, pas aux classes.

const ASANA_SELECTORS = {
  // Libellé de la ligne après laquelle la liste est insérée.
  dueDateLabels: ['Échéance', 'Due date'],
  // Libellés d'autres lignes du même panneau : ils confirment qu'il s'agit du
  // panneau de la tâche (et non, par exemple, de l'en-tête « Échéance » de la
  // vue Liste) quand ils sont alignés à gauche avec la ligne « Échéance ».
  paneLabels: ['Projets', 'Projects', 'Dépendances', 'Dependencies', 'Responsable', 'Assignee'],

  // Identifiant de la tâche ouverte, dans l'adresse de la page :
  //   …/1/<espace>/project/<projet>/task/<tâche>   (adresses récentes)
  //   …/0/<projet>/<tâche>                          (anciennes adresses)
  taskUrlPatterns: [/\/task\/(\d+)/, /^\/0\/\d+\/(\d+)(?:\/|$)/],
  // Projet affiché : …/project/<projet>/…   ou   …/0/<projet>/…
  projectUrlPatterns: [/\/project\/(\d+)/, /^\/0\/(\d+)(?:\/|$)/],
};
