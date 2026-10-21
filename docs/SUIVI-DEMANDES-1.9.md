# Suivi des demandes — version 1.9

Point par point, la liste d'améliorations du 19 octobre 2026 et ce que la version 1.9 en fait. Chaque point se vérifie avec le [plan de test](PLAN-DE-TEST.md).

**Légende** : **Fait** · **Option désactivée par défaut** (réglage de la popup) · **Reporté** (à confirmer ou pour une version suivante) · **Non fait** · **À faire par vous** (réglage hors de l'extension).

## 1. À corriger en priorité

| Demande | État | Explication |
|---|---|---|
| Heures Asana → Agenda (début = start_at, fin = due_at, sinon due_at − Durée estimé) | Fait | Sans date de début ni Durée estimé, le rendez-vous dure 1 h et finit à l'échéance. |
| Fuseau America/Toronto, changement d'heure du 1er novembre | Fait | Tous les calculs et les événements utilisent ce fuseau, jamais un décalage fixe. |
| Deux systèmes en parallèle | À faire par vous | Voir [plus bas](#deux-systèmes-en-parallèle) : l'application intégrée d'Asana se retire dans les réglages d'Asana. |
| Libellés coupés (« rojet Asana », « ous-tâche de ») | Fait | Les libellés ne sont plus coupés, même dans une fenêtre étroite. |
| Projet par défaut | Fait | Par défaut : « Aucun – ne pas créer de tâche » ; aucun projet n'est présélectionné. Le « dernier projet utilisé » n'a pas été retenu (risque de créer une tâche sans le vouloir). |

## 2. Création d'un rendez-vous dans Google Agenda

| Demande | État | Explication |
|---|---|---|
| Projet Asana avec recherche | Fait | Un champ « Rechercher un projet Asana » filtre la liste. |
| Projets récents en haut | Fait | Groupe « Récents » en tête de la liste « Projet Asana » : les 5 derniers projets enregistrés avec succès depuis cet ordinateur, en plus de la recherche ; jamais présélectionnés. |
| Créer comme : Tâche ou Sous-tâche de… | Fait | Liste « Créer comme » (Tâche / Sous-tâche) ; « Sous-tâche de » n'apparaît qu'avec « Sous-tâche ». Revenir à « Tâche » retire la tâche parente. Événement lié à une sous-tâche : « Sous-tâche » déjà choisi. Le choix suit « Autres options ». |
| Sous-tâche de : recherche limitée au projet | Fait | Liste des tâches ouvertes du projet choisi, avec recherche. |
| Responsable (membres de l'espace, vous par défaut) | Fait | « Aucun responsable » possible. |
| Durée estimée préremplie, modifiable | Fait | Préremplie avec la durée du rendez-vous, en heures. |
| L&M Priorité (4 choix + vide) | Fait | Options lues dans le champ Asana. |
| Section (facultative) | Fait | Liste séparée, affichée si le projet a au moins deux sections. |
| Choix gardés avec « Autres options », champs dans la page complète | Fait | À vérifier en vrai : le libellé exact du bouton (plan de test, section 8). |
| Masquer pour Absent du bureau, Besoin de concentration, Emplacement de travail | Fait | Aussi dans la fenêtre de détail. À vérifier en vrai : les libellés exacts des onglets Google. |
| Copier dans la tâche : date et heure, lieu, invités, description, lien Meet, lien vers l'événement | Fait | Dans la description de la tâche, suivis de la ligne GCAL-ID. |
| Confirmation « Tâche créée » avec lien, ou message clair si échec | Fait | Message en bas de la page Google Agenda, aussi en mode serveur. |
| Afficher la tâche liée en rouvrant un événement | Fait | « Tâche liée : <nom> » avec un lien vers Asana (fenêtre de détail et page complète). |

## 3. Création depuis Asana

| Demande | État | Explication |
|---|---|---|
| Seulement si Agenda rempli ET échéance avec heure | Fait | Date seule : pas d'événement, un commentaire unique le rappelle. |
| Début et fin selon la règle de la section 1 | Fait | |
| Titre avec le client (« Girard/Rioux – … ») | Fait | Titre « <projet> – <tâche> » : le nom du projet sert de nom de client. |
| Description : lien « Ouvrir dans Asana », projet, notes | Fait | |
| Afficher responsable, durée estimée, L&M Priorité | Fait | Dans la description de l'événement, tenue à jour. |
| Responsable autre que vous : l'inviter | Fait | Invité avec son courriel Asana (rien si Asana ne le donne pas). Responsable changé : le nouveau est invité, l'ancien retiré seulement si l'extension l'avait ajouté. Avis envoyé, sauf dans un agenda « tâches à faire ». Les liaisons existantes ne reçoivent pas d'invitation tant que le responsable ne change pas. |
| Option lien Meet (« Visio : … » dans la tâche) | Option désactivée par défaut | Case de la popup « Ajouter un lien Google Meet aux rendez-vous créés depuis Asana » : l'événement reçoit un lien Meet et la ligne « Visio : <lien> » est ajoutée une seule fois à la tâche. |
| Couleur selon L&M Priorité | Fait | Rouge = Prioritaire, orange = Tâche Prioritaire, violet = Projet Prioritaire, gris = Faible peut être repoussé ; vide = couleur de l'agenda. |
| Bouton « Marquer terminée » dans l'événement | Fait | Dans la fenêtre de détail ; vérifie la ligne GCAL-ID avant de cocher la tâche. |
| GCAL-ID dans la tâche dès la création | Fait | Comme avant. |
| Changer le projet ou la sous-tâche dans la fenêtre de l'agenda déplace la tâche | Fait | La tâche est déplacée, jamais supprimée ; la section d'une sous-tâche liée suit aussi. |

## 4. Sous-tâches

| Demande | État | Explication |
|---|---|---|
| Sous-tâche créée depuis l'agenda : ajoutée aussi au projet | Fait | Elle porte alors les colonnes Agenda, Durée estimé et L&M Priorité et suit les mêmes règles qu'une tâche. |
| Mêmes règles qu'une tâche, dans les deux sens | Fait | Pour toute sous-tâche présente dans un projet suivi. |
| Remonter à la parente pour le client ; titre « … › sous-tâche » ; liens vers la sous-tâche et la parente | Fait | Projet de la sous-tâche, sinon de sa tâche parente. |
| Surveiller les sous-tâches créées dans Asana (hors projet) | Fait (à vérifier en vrai) | Recherche tour par tour, bornée (au plus 4 lectures par minute, chaque tâche parente au plus toutes les 15 minutes) : une sous-tâche hors projet avec « Agenda » et une échéance avec heure reçoit un événement et est suivie. Incertain : Asana ne semble pas donner la colonne « Agenda » à une sous-tâche hors projet (non vérifié faute d'accès à l'API ici) ; dans ce cas la recherche ne trouve rien. **Ajoutez la sous-tâche au projet pour avoir le champ Agenda** : elle est alors suivie tout de suite. Avec beaucoup de projets cochés, un tour complet peut prendre plusieurs heures. |

## 5. Déplacements dans les deux sens

| Demande | État | Explication |
|---|---|---|
| Glisser l'événement → début et échéance changent, même durée | Fait | Durée estimé n'est pas modifiée. |
| Allonger / raccourcir → échéance et Durée estimé changent | Fait | |
| Changer l'événement d'agenda → champ Agenda change | Fait | L'événement reste lié (pas une suppression) et le champ Agenda de la tâche prend l'option du nouvel agenda. Rien ne change si cet agenda n'a pas d'option ou si le projet n'a pas le champ. Si Agenda a aussi été changé dans Asana, la modification la plus récente l'emporte. |
| Changer début ou échéance dans Asana → l'événement se déplace | Fait | |
| Changer Durée estimé dans Asana → la fin s'ajuste | Fait | L'échéance de la tâche suit. |
| Changer Agenda dans Asana → l'événement change d'agenda | Fait | Sauf une occurrence seule d'une série (Google ne le permet pas ; avertissement dans la popup). |
| Retirer l'heure ou vider Agenda → l'événement est retiré | Option désactivée par défaut | Case de la popup « Retirer l'événement de l'agenda quand l'heure ou l'agenda est retiré dans Asana ». Désactivée par défaut, car une consigne antérieure demandait que « — » ne retire jamais l'événement. |
| Notifications plutôt que vérification ponctuelle | Fait (avec le serveur) | Le serveur reçoit les notifications d'Asana et de Google ; sans serveur, l'extension vérifie toutes les 5 secondes. Le serveur doit être redéployé avec cette version. |
| Anti ping-pong ; conflit : le plus récent gagne | Fait | Rien n'est écrit si la valeur est déjà la bonne. |
| Avis aux invités pour les rendez-vous, pas pour « tâches à faire » | Fait | Aucun avis dans un agenda dont le nom contient « tâches à faire ». |
| Récurrent : une occurrence ne touche que sa tâche | Fait | Comme avant. |

## 6. Suppression d'un événement

| Demande | État | Explication |
|---|---|---|
| La tâche reste, non cochée ; début et échéance retirés ; Agenda vidé ; GCAL-ID retiré ; le reste gardé ; commentaire daté | Fait | Après environ 2 minutes, le temps d'un « Annuler ». |
| Pas une suppression : changer d'agenda, refuser une invitation | Fait | |
| Récurrent : seulement la tâche liée | Fait | |
| Bonus : événement récupéré de la corbeille → remettre la date | Fait | Dans les 30 jours : dates de l'événement, « Agenda » et ligne GCAL-ID remis dans la tâche, avec le commentaire « Événement récupéré dans l'agenda le <date> – échéance remise ». Rien si la tâche a été liée entre-temps à un autre événement. |
| Tâche supprimée → événement supprimé | Fait | Demandé par la cliente. Tâche ou sous-tâche introuvable dans Asana (404 constaté deux fois, à 2 minutes d'intervalle ; jamais sur 403 ni panne) : l'événement lié va dans la corbeille de Google, seulement l'occurrence pour une série. |
| À confirmer : tâche terminée → l'événement reste | Fait | L'événement reste, avec « ✓ » devant le titre. |

## 7. Fiabilité

| Demande | État | Explication |
|---|---|---|
| Aucun doublon (GCAL-ID) | Fait | Liaison uniquement par identifiant, jamais par titre. |
| Rendez-vous du téléphone et invitations : les repérer dans « Melanie travail » et proposer une tâche | Fait | Section « Rendez-vous sans tâche » de la popup : réglage « Agenda des rendez-vous » (« Melanie travail » par défaut) et liste des événements des 14 prochains jours sans tâche, avec un lien « Ouvrir dans Google Agenda » où la fenêtre de l'événement propose « Projet Asana ». Lue à l'ouverture de la popup. |
| Journal des erreurs | Fait | « Dernières erreurs » dans la popup. |
| Courriel d'avertissement | Non fait | Il faudrait une permission Gmail ou un service de courriel externe ; les erreurs restent visibles dans la popup. |
| OAuth, aucune clé dans le code | Fait | Comme avant. |
| Tester sur agenda test et projet test | À faire par vous | Suivre le [plan de test](PLAN-DE-TEST.md), dont le changement d'heure du 1er novembre. |
| Bonus : « Temps effectif » après le rendez-vous | Option désactivée par défaut | Case de la popup « Remplir « Temps effectif » avec la durée réelle après le rendez-vous » : champ nombre trouvé par son nom exact ; une fois l'événement terminé (dans les 7 jours, vu dans la demi-heure), s'il est vide, la durée y est écrite (heures, 2 décimales), une seule fois. |

## 8. Champs Asana

| Demande | État | Explication |
|---|---|---|
| Durée estimé, L&M Priorité, Agenda repérés par identifiant | Fait | Jamais par nom : « Priorité », « Priority » et « Estimated time » ne sont pas utilisés. |
| Responsable = assignee | Fait | |
| Chargée du projet | Non fait | Aucune demande ne l'utilise. |

---

## Deux systèmes en parallèle

**Pourquoi** : Asana propose sa propre application Google Calendar (bouton « Ajouter un événement Google Agenda » dans une tâche). Elle ne connaît pas la ligne GCAL-ID ni les règles de cette extension. Si les deux restent actives, un même rendez-vous peut être créé deux fois (doublons), avec des heures différentes (l'application d'Asana ne suit pas la règle début / fin / Durée estimé), et seul l'événement créé par l'extension reste synchronisé.

**Comment la retirer** : le chemin exact des menus d'Asana change souvent et n'a pas pu être vérifié ici. La démarche générale :

1. Dans Asana, cliquez sur votre photo de profil › **Paramètres** (Settings) › onglet **Applications** (Apps). Repérez **Google Calendar** et retirez son accès (« Retirer l'accès » / « Deauthorize »).
2. Si l'application est activée pour toute l'organisation, une personne administratrice de l'espace L&M Design la désactive depuis la **Console d'administration** › **Applications** (Admin console › Apps). Chaque membre de l'équipe qui l'a autorisée doit sinon faire l'étape 1.
3. Si un module Asana est installé dans Google Agenda (icône Asana dans le panneau latéral de droite) : ouvrez-le › menu ⋮ › **Gérer le module complémentaire** › **Désinstaller**, ou passez par Google Workspace Marketplace › **Gérer les applications**.
4. Rechargez Asana (F5) et vérifiez qu'une tâche n'affiche plus « Ajouter un événement Google Agenda ».

En cas de doute, l'aide d'Asana (recherche « Google Calendar integration ») donne le chemin à jour. Les événements déjà créés par l'application d'Asana ne sont pas liés par l'extension : supprimez-les à la main s'ils font doublon. L'extension ne masque pas cette application par script : ce serait fragile et contournerait un réglage d'Asana.
