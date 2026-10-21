# Plan de test de la version 1.9

Ce plan vérifie la version 1.9 (branche `ameliorations-melanie`) sur un **agenda Google de test** et un **projet Asana de test**, avant de l'utiliser pour vrai. Il reprend, section par section, la liste d'améliorations du 19 octobre 2026. L'état de chaque demande est résumé dans [SUIVI-DEMANDES-1.9.md](SUIVI-DEMANDES-1.9.md).

Comptez environ 1 h 30. Notez au fur et à mesure ce qui ne va pas (capture d'écran, heure, nom de la tâche) et copiez les messages de « Dernières erreurs » de la popup.

**Délais à prévoir** : sans serveur, un changement est reporté en 5 à 10 secondes (jusqu'à 1 minute si l'ordinateur n'est pas utilisé) ; avec le serveur, en quelques secondes à 1 minute. Une suppression d'événement n'est appliquée qu'**au moins 2 minutes** après (le temps d'un « Annuler »). Dans Google Agenda, **F5** force l'affichage d'un changement venu d'Asana.

---

## 1. Mise en place

### 1.1 Agendas Google de test

Dans Google Agenda, à gauche : **+** à côté de « Autres agendas » › **Créer un agenda**.

- [ ] Créez l'agenda **« Test synchro »**.
- [ ] Créez un 2e agenda **« Test tâches à faire »** (le nom doit contenir « tâches à faire » : il sert à vérifier que les invités n'y reçoivent pas d'avis).

### 1.2 Projet Asana de test

Dans l'espace **L&M Design** (les champs sont repérés par leur identifiant dans cet espace, pas par leur nom) :

- [ ] Créez le projet **« TEST synchro »** et vérifiez que vous en êtes membre.
- [ ] Créez deux sections, par exemple « À faire » et « En cours ».
- [ ] Ajoutez au projet les champs **existants** de l'espace : **Durée estimé** et **L&M Priorité** (Personnaliser › Champs › Ajouter un champ, puis choisissez-les dans la liste des champs de l'espace). **Ne créez pas** de nouveaux champs du même nom : l'extension ne les reconnaîtrait pas. N'utilisez pas non plus « Priorité », « Priority » ou « Estimated time ».
- [ ] Le champ **Agenda** sera ajouté par l'extension quand le projet sera coché (étape 1.4). Vérifiez ensuite que ses options contiennent « Test synchro » et « Test tâches à faire » (sinon : popup › **Actualiser**, puis attendez quelques minutes).
- [ ] Créez une tâche **« Tâche parente test »** (sans échéance ni agenda) : elle servira aux sous-tâches.
- [ ] Ayez sous la main l'adresse courriel d'une 2e personne (ou une 2e adresse à vous) pour les tests d'invitation.

### 1.3 Installer la version 1.9 dans Chrome

- [ ] Dans le dossier de l'extension (le même dossier qu'aujourd'hui, pour garder le même identifiant), passez sur la branche `ameliorations-melanie` (`git checkout ameliorations-melanie`), en gardant votre `config.js`.
- [ ] `chrome://extensions` › **↻** sous l'extension.
- [ ] Rechargez les onglets Google Agenda et Asana (F5).

### 1.4 Popup : ne suivre que le projet de test

- [ ] **Décochez** « Colonne « Agenda » dans tous mes projets » (sinon tous vos projets restent suivis).
- [ ] Dans **Projets Asana synchronisés**, ne cochez **que « TEST synchro »**.
- [ ] Section **Synchronisation** : laissez **décochée** la case « Retirer l'événement de l'agenda quand l'heure ou l'agenda est retiré dans Asana » (elle est testée au point 5.8).
- [ ] Pendant tout le test, ne choisissez la liste « Projet Asana » de Google Agenda que pour « TEST synchro », et la liste « Agenda Google » d'Asana que dans des tâches de ce projet.

> Les éléments **déjà liés** dans vos vrais projets restent synchronisés par la version 1.9, même décochés : leur couleur n'est plus jamais changée, et au premier changement d'heure la nouvelle règle (début, fin, durée) s'applique. Ils ne sont pas réécrits tant que rien ne change.

### 1.5 Si vous utilisez le serveur de synchronisation

Le serveur fait tourner sa propre copie du moteur : tant qu'il n'est pas redéployé, il garde l'ancienne version, même avec l'extension 1.9. Deux possibilités :

- **Tester sans le serveur** (le plus simple) : popup › Serveur de synchronisation › **Ne plus utiliser le serveur**. Attention, la pause vaut pour tous les ordinateurs : voir [Revenir au mode sans serveur](../server/README.md#revenir-au-mode-sans-serveur).
- **Tester avec le serveur** : après relecture des changements, lancez vous-même, dans un terminal :
  ```
  cd server
  npm install
  npx wrangler deploy
  ```
  Les liaisons, réglages et connexions du serveur sont conservés. Les cases de la popup (projets cochés, case « Retirer l'événement… ») sont alors des réglages **du serveur**, communs à tous les ordinateurs.

### 1.6 Revenir en arrière

- **Extension** : dans le dossier de l'extension, `git checkout main`, puis **↻** dans `chrome://extensions` et F5 dans les onglets.
- **Serveur** (s'il a été redéployé) : depuis le dossier revenu sur `main`, relancez `cd server && npx wrangler deploy` ; ou `npx wrangler rollback` (dans le dossier `server`) pour revenir à la version précédente déjà déployée.
- **Réglages** : recochez « Colonne « Agenda » dans tous mes projets » si vous l'utilisiez. La case « Retirer l'événement… » n'existe pas dans l'ancienne version : elle y est ignorée.
- **Données de test** : les liaisons créées pendant le test restent. Supprimez à la main le projet « TEST synchro » et les deux agendas de test une fois terminé (l'extension ne supprime rien elle-même), puis décochez le projet dans la popup.

---

## 2. À corriger en priorité (section 1 de la liste)

- [ ] **2.1 Heures Asana → Agenda.** Dans « TEST synchro », tâche « Réviser le calendrier des livrables » : date de début demain 16 h, échéance demain 16 h 30, Agenda « Test synchro ».
  *Attendu* : un événement **16 h – 16 h 30** (et non 16 h 30 – 17 h 30).
- [ ] **2.2 Sans date de début.** Tâche avec échéance demain 11 h, Durée estimé 1,5, Agenda « Test synchro », sans date de début.
  *Attendu* : événement 9 h 30 – 11 h.
- [ ] **2.3 Sans début ni durée.** Tâche avec échéance demain 14 h et Agenda, sans début ni Durée estimé.
  *Attendu* : événement 13 h – 14 h.
- [ ] **2.4 Changement d'heure du 1er novembre (Asana → Agenda).** Tâche avec début **2 novembre 10 h** et échéance **2 novembre 11 h**, Agenda « Test synchro ».
  *Attendu* : événement le 2 novembre **10 h – 11 h** (et non 9 h – 10 h ou 11 h – 12 h).
- [ ] **2.5 Changement d'heure (Agenda → Asana).** Dans Google Agenda, créez un rendez-vous le **2 novembre 14 h – 15 h** dans « Test synchro », Projet Asana « TEST synchro ».
  *Attendu* : tâche avec début 2 novembre 14 h, échéance 15 h, Durée estimé 1.
- [ ] **2.6 À cheval sur le changement d'heure.** Créez un rendez-vous le **31 octobre 10 h – 11 h**, puis glissez-le au **3 novembre 10 h**.
  *Attendu* : la tâche passe au 3 novembre 10 h – 11 h, sans décalage d'une heure.
- [ ] **2.7 Libellés.** Ouvrez la fenêtre de création d'un événement (fenêtre étroite comprise).
  *Attendu* : « Projet Asana », « Sous-tâche de », « Section », « Responsable », « Durée estimée », « L&M Priorité » s'affichent en entier (jamais « rojet Asana » ou « ous-tâche de »).
- [ ] **2.8 Projet par défaut.** Créez un nouvel événement.
  *Attendu* : « Projet Asana » affiche **« Aucun – ne pas créer de tâche »** ; aucun projet n'est présélectionné, même juste après une création dans un projet. Enregistré avec « Aucun », aucune tâche n'est créée.
- [ ] **2.9 Deux systèmes en parallèle.** Voir [SUIVI-DEMANDES-1.9.md](SUIVI-DEMANDES-1.9.md#deux-systèmes-en-parallèle) : retirez l'application Google Calendar intégrée d'Asana avant de brancher pour vrai.

## 3. Création d'un rendez-vous dans Google Agenda (section 2)

- [ ] **3.1 Recherche de projet.** Dans « Rechercher un projet Asana », tapez « TEST ».
  *Attendu* : la liste ne garde que les projets qui contiennent ce texte ; choisissez « TEST synchro ».
- [ ] **3.2 Champs affichés.** Une fois le projet choisi.
  *Attendu* : apparaissent Section (le projet a 2 sections), Sous-tâche de (avec recherche), Responsable (vous par défaut), Durée estimée (préremplie avec la durée du rendez-vous, par exemple 1 pour 10 h – 11 h), L&M Priorité (les 4 choix et « Aucune »).
- [ ] **3.3 Création complète.** Rendez-vous demain 10 h – 11 h 30 dans « Test synchro », avec un lieu, un invité, une description et un lien Meet ; projet « TEST synchro », section « En cours », responsable une collègue, Durée estimée 2, L&M Priorité « Tâche Prioritaire ». Enregistrez.
  *Attendu* :
  - en bas de la page, un message **« Tâche créée : <nom> »** avec un lien **« Ouvrir dans Asana »** (environ 6 secondes) ;
  - la tâche est dans la section « En cours », avec ce responsable, début 10 h, échéance 11 h 30, Durée estimé **2** (la valeur choisie), L&M Priorité « Tâche Prioritaire », Agenda « Test synchro » ;
  - sa description contient la date et l'heure, le lieu, les invités, la description, le lien Meet, le lien vers l'événement, puis une ligne `GCAL-ID: …` ;
  - l'événement devient **orange** (Tâche Prioritaire).
- [ ] **3.4 Message d'échec.** Coupez le Wi-Fi, créez un rendez-vous avec un projet, enregistrez, puis rétablissez le réseau.
  *Attendu* : un message **« Échec : … »** clair (ou une création réussie au passage suivant, sans doublon).
- [ ] **3.5 « Autres options ».** Dans la fenêtre rapide, choisissez projet, section, responsable, durée et priorité, puis cliquez sur **« Autres options »**.
  *Attendu* : la page complète affiche les mêmes champs avec les mêmes choix ; enregistrez : la tâche les reprend.
- [ ] **3.6 Champs masqués.** Dans la fenêtre de création, passez sur les onglets **Absent du bureau**, **Besoin de concentration**, **Emplacement de travail**, puis **Tâche**.
  *Attendu* : aucun champ Asana. Même chose en cliquant sur un événement existant de ces types (fenêtre de détail).
- [ ] **3.7 Sous-tâche.** Rendez-vous avec projet « TEST synchro » et « Sous-tâche de » = « Tâche parente test » (utilisez la recherche).
  *Attendu* : la sous-tâche est sous « Tâche parente test » **et** apparaît dans le projet, avec les colonnes Agenda, Durée estimé et L&M Priorité remplies.
- [ ] **3.8 Événement rouvert.** Cliquez sur l'événement de 3.3.
  *Attendu* : la fenêtre de détail affiche **« Tâche liée : <nom> »** avec un lien vers Asana, le bouton **« Marquer terminée »**, et « Inchangé » dans Responsable, Durée estimée et L&M Priorité. Ouvrez-le aussi en page complète : « Tâche liée » s'affiche.
- [ ] **3.9 Modifier depuis la fenêtre de détail.** Sur cet événement, changez L&M Priorité pour « Prioritaire », puis la Durée estimée pour 3 et **cliquez ailleurs** dans la fenêtre.
  *Attendu* : la tâche passe à « Prioritaire » (événement rouge) et Durée estimé 3. Seuls ces champs changent.
- [ ] **3.10 Déplacer la tâche.** Page complète de l'événement : choisissez la section « À faire », enregistrez ; puis rouvrez et choisissez « Sous-tâche de » = « Tâche parente test ».
  *Attendu* : la tâche change de section, puis devient sous-tâche de la parente, sans être supprimée ni dupliquée.

## 4. Création depuis Asana (section 3)

- [ ] **4.1 Date seule.** Tâche avec Agenda « Test synchro » et une échéance **sans heure**.
  *Attendu* : aucun événement ; un seul commentaire « Ajoutez une échéance avec une heure pour créer l'événement ».
- [ ] **4.2 Ajout de l'heure.** Ajoutez une heure à cette échéance (15 h).
  *Attendu* : l'événement est créé (14 h – 15 h).
- [ ] **4.3 Titre et description.** Ouvrez l'événement de 2.1.
  *Attendu* : titre **« TEST synchro – Réviser le calendrier des livrables »** ; description avec « Ouvrir dans Asana : <lien> », « Projet : TEST synchro », « Responsable : … », « Durée estimée : 0,5 h », « Priorité : … » (si remplie), puis les notes de la tâche, **sans** la ligne GCAL-ID. La tâche reçoit la ligne `GCAL-ID: …`.
- [ ] **4.4 Couleur inchangée.** Sur la tâche de 2.1, choisissez successivement L&M Priorité : Prioritaire, Tâche Prioritaire, Projet Prioritaire, Faible peut être repoussé, puis vide.
  *Attendu* : la couleur de l'événement ne change jamais ; seule la ligne « Priorité : … » de la description suit.
- [ ] **4.5 Temps estimé.** Allongez l'événement de 2.1 d'une demi-heure dans Google Agenda.
  *Attendu* : « Durée estimé » (Temps restant) passe à 1 et « Estimated time » (Temps estimé) à 1 h (60 min), si le projet a ces deux colonnes.
- [ ] **4.6 « Marquer terminée ».** Cliquez sur un événement lié, puis **« Marquer terminée »**.
  *Attendu* : la tâche est cochée dans Asana ; le titre de l'événement prend « ✓ » ; l'événement reste.
- [ ] **4.7 Responsable autre que vous.** Tâche avec Agenda, échéance avec heure et responsable une collègue.
  *Attendu* : l'événement est créé dans votre agenda et la description indique ce responsable. Personne n'est invité (invitation du responsable reportée).
- [ ] **4.8 Sous-tâche créée dans Asana.** Créez une sous-tâche de « Tâche parente test » dans Asana.
  *Attendu* : sans être ajoutée au projet, elle n'a pas de champ Agenda. Ajoutez-la au projet « TEST synchro », choisissez un Agenda et une échéance avec heure : l'événement est créé avec le titre « TEST synchro – Tâche parente test › <sous-tâche> » et, dans la description, « Tâche parente : <nom> — <lien> ».

## 5. Déplacements dans les deux sens (sections 4 et 5)

Faites chaque point sur une **tâche** et sur une **sous-tâche** liées.

- [ ] **5.1 Glisser l'événement** d'une heure plus tard.
  *Attendu* : début et échéance de la tâche décalés d'une heure ; Durée estimé **inchangée**.
- [ ] **5.2 Allonger l'événement** de 30 minutes (tirer le bas).
  *Attendu* : échéance + 30 min ; Durée estimé + 0,5 ; début inchangé.
- [ ] **5.3 Raccourcir l'événement** de 30 minutes.
  *Attendu* : échéance − 30 min ; Durée estimé − 0,5.
- [ ] **5.4 Changer la date de début ou l'échéance dans Asana.**
  *Attendu* : l'événement se déplace selon la règle du point 2.1.
- [ ] **5.5 Changer seulement Durée estimé dans Asana** (par exemple 1 → 2).
  *Attendu* : la fin de l'événement = début + 2 h, et l'échéance de la tâche suit.
- [ ] **5.6 Changer Agenda dans Asana** (« Test synchro » → « Test tâches à faire »).
  *Attendu* : l'événement passe dans l'autre agenda, sans doublon.
- [ ] **5.7 Changer l'agenda de l'événement dans Google.**
  *Attendu* : l'événement reste lié (aucune suppression, aucun commentaire de retrait). Le champ Agenda de la tâche prend l'option du nouvel agenda (au passage suivant de la synchro), sans avis aux invités ; rien n'est réécrit ensuite. Agenda sans option (ou projet sans champ Agenda) : le champ ne change pas.
- [ ] **5.8 Retirer l'heure ou vider Agenda dans Asana.**
  - Case de la popup **décochée** (par défaut) : *attendu* : l'événement reste (sans heure : il passe sur toute la journée).
  - Cochez la case « Retirer l'événement de l'agenda quand l'heure ou l'agenda est retiré dans Asana », puis videz Agenda d'une tâche liée : *attendu* : l'événement est retiré, la ligne GCAL-ID disparaît de la tâche, un commentaire daté est ajouté, le reste de la tâche est gardé. Recommencez en retirant l'heure de l'échéance. **Décochez** ensuite la case si vous ne voulez pas ce comportement.
- [ ] **5.9 Événement passé en « toute la journée » (à vérifier en vrai).** Dans Google, cochez « Toute la journée » sur un événement lié dont la tâche a une date de début avec heure.
  *Attendu* : la tâche n'a plus que la date d'échéance (sans heure, sans début), sans erreur répétée dans la popup.
- [ ] **5.10 Durée nulle (à vérifier en vrai).** Dans la page complète d'un événement lié, mettez la fin égale au début (par exemple 10 h – 10 h).
  *Attendu* : la tâche garde une échéance à 10 h sans date de début, sans erreur répétée dans la popup.
- [ ] **5.11 Sortie du champ Durée (à vérifier en vrai).** Dans la fenêtre de détail d'un événement lié, changez Durée estimée puis fermez **directement** la fenêtre (Échap ou croix) sans cliquer ailleurs.
  *Attendu à noter* : la valeur est-elle envoyée ? Si elle ne l'est pas, la règle est de cliquer ailleurs (ou Tab) avant de fermer. Vérifiez aussi que les flèches du champ n'envoient pas une mise à jour à chaque clic (une seule mise à jour à la fin).
- [ ] **5.12 Pas de ping-pong.** Après 5.1 à 5.6, attendez 2 minutes sans rien toucher.
  *Attendu* : plus aucun changement des deux côtés (l'historique de la tâche ne s'allonge plus, l'événement ne bouge plus).
- [ ] **5.13 Conflit.** Changez l'heure dans Asana, puis tout de suite (moins de 5 s) une autre heure dans Google.
  *Attendu* : la modification la plus récente gagne des deux côtés.
- [ ] **5.14 Avis aux invités.** Sur un événement lié avec un invité dans « Test synchro », changez l'échéance dans Asana ; puis faites de même dans « Test tâches à faire ».
  *Attendu* : l'invité reçoit un avis pour le premier, **aucun** pour le second.
- [ ] **5.15 Récurrent.** Créez dans Google une série hebdomadaire avec Projet « TEST synchro », puis changez l'échéance d'une seule des tâches créées.
  *Attendu* : une tâche par occurrence des 4 semaines à venir ; seule l'occurrence correspondante bouge.

## 6. Suppression d'un événement (section 6)

- [ ] **6.1 Supprimer un événement lié** (tâche avec responsable, priorité, Durée estimé et description), puis attendre au moins 2 minutes.
  *Attendu* : la tâche reste à sa place, **non cochée** ; date de début et échéance retirées ; Agenda vidé ; ligne GCAL-ID retirée ; Durée estimé, responsable, priorité et le reste de la description gardés ; commentaire **« Événement retiré de l'agenda le <date> – échéance enlevée »**.
- [ ] **6.2 Effacement des dates (à vérifier en vrai).** Sur la tâche de 6.1 (puis sur une tâche qui n'avait qu'une échéance), vérifiez qu'Asana a bien effacé les dates et que « Dernières erreurs » ne montre pas d'erreur qui se répète.
- [ ] **6.3 Annuler.** Supprimez un événement lié puis cliquez aussitôt sur « Annuler ».
  *Attendu* : rien ne change dans la tâche.
- [ ] **6.4 Supprimer une sous-tâche liée** (son événement).
  *Attendu* : même résultat que 6.1 pour la sous-tâche.
- [ ] **6.5 Invitation refusée.** Depuis la 2e adresse, invitez votre compte à un rendez-vous ; liez-le à une tâche (fenêtre de détail › Projet Asana) ; puis refusez l'invitation.
  *Attendu* : la tâche n'est **pas** touchée (pas de commentaire de retrait).
- [ ] **6.6 Changer l'agenda** de l'événement dans Google (voir 5.7).
  *Attendu* : pas traité comme une suppression.
- [ ] **6.7 Occurrence d'une série.** Supprimez une seule occurrence de la série de 5.15.
  *Attendu* : seule sa tâche reçoit le traitement 6.1 ; les autres sont intactes.
- [ ] **6.8 Tâche terminée.** Cochez une tâche liée dans Asana.
  *Attendu* : l'événement reste, avec « ✓ » devant son titre.
- [ ] **6.9 Tâche supprimée dans Asana.**
  *Attendu* : l'événement **n'est pas** supprimé ; une note est ajoutée à la fin de sa description et la popup le signale (« Éléments liés supprimés »).

## 7. Fiabilité (section 7)

- [ ] **7.1 Aucun doublon.** Après tous les tests, comptez les tâches du projet et les événements des agendas de test.
  *Attendu* : une tâche par événement lié (une par occurrence pour une série), aucun double.
- [ ] **7.2 Rendez-vous créé depuis le téléphone.** Créez un rendez-vous dans « Test synchro » depuis le téléphone, puis cliquez dessus dans Google Agenda sur l'ordinateur.
  *Attendu* : la fenêtre de détail propose « Projet Asana » ; choisir « TEST synchro » crée la tâche.
- [ ] **7.3 Journal des erreurs.** Ouvrez la popup.
  *Attendu* : « Dernières erreurs » ne contient pas d'erreur inexpliquée ; notez toutes celles qui apparaissent.
- [ ] **7.4 Chrome fermé (mode serveur seulement).** Fermez Chrome, changez l'échéance d'une tâche liée depuis le téléphone.
  *Attendu* : l'événement se déplace en quelques secondes à une ou deux minutes.

## 8. Libellés réels de Google Agenda (à vérifier en vrai)

L'extension reconnaît certains éléments de Google Agenda par leur texte exact. Vérifiez que l'interface affiche bien ces mots, en français (ou en anglais si Google est en anglais) :

- [ ] Onglets de la fenêtre de création : **Événement**, **Tâche**, **Absent du bureau**, **Besoin de concentration**, **Emplacement de travail** (anglais : Event, Task, Out of office, Focus time, Working location). Si un libellé diffère, les champs Asana ne sont pas masqués pour cet onglet (point 3.6) : notez le libellé exact.
- [ ] Bouton **« Autres options »** (anglais : More options) de la fenêtre rapide. S'il diffère, les choix ne suivent pas vers la page complète (point 3.5) : notez le libellé exact.
- [ ] Champs **« Heure de début »** et **« Heure de fin »** de la page complète : si la Durée estimée n'est pas préremplie en page complète, notez-le.

Les libellés se corrigent dans `content/selectors.js`.

---

## Avant de brancher pour vrai

- [ ] Tous les points cochés, ou les écarts notés et compris.
- [ ] L'application Google Calendar intégrée d'Asana est retirée (voir le suivi).
- [ ] Dans la popup, recochez vos vrais projets (ou « Colonne « Agenda » dans tous mes projets »).
- [ ] Mode serveur : le serveur a été redéployé avec cette version (point 1.5).
