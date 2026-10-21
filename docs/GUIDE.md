# Asana ↔ Google Agenda — mode d’emploi

Extension Chrome (Manifest V3) qui relie Google Agenda et Asana dans les deux sens.

- **Google Agenda → Asana** : dans la fenêtre de création d'un événement (ou sa page complète d'édition), une liste **« Projet Asana »** (avec recherche et les projets récents en tête, puis Section, « Créer comme » Tâche / Sous-tâche, Responsable, Durée estimée, L&M Priorité) permet de créer la tâche correspondante à l'enregistrement ; pour un événement déjà lié, elle permet de déplacer sa tâche dans un autre projet, ou sous une autre tâche. La même liste apparaît dans la petite fenêtre de détail d'un événement (clic sur l'événement) : le choix s'y applique tout de suite. La durée de l'événement remplit le champ « Durée estimé ».
- **Asana → Google Agenda** : dans le panneau de n'importe quelle tâche Asana, une liste **« Agenda Google »** (sous « Échéance ») choisit l'agenda où créer l'événement. Dans les projets cochés dans la popup, un champ personnalisé **« Agenda »** (choix unique, options = vos agendas Google) apparaît comme colonne dans les projets choisis. Une tâche avec un « Agenda » et une échéance **avec heure** crée l'événement dans cet agenda. Sans agenda choisi (« — »), une tâche ne va dans aucun agenda.
- **Synchronisation** : pour les éléments liés, un changement d'heure (début, fin, durée) d'un côté est reporté de l'autre. Dans Asana, changer l'« Agenda » déplace l'événement ; renommer la tâche, modifier sa description ou la terminer met à jour l'événement. Les événements récurrents sont liés occurrence par occurrence.
- **Serveur facultatif** (Cloudflare, offre gratuite) : la synchronisation continue Chrome fermé, avec des notifications instantanées, et plusieurs ordinateurs partagent les mêmes liaisons. Voir [Serveur de synchronisation](#serveur-de-synchronisation-facultatif).

JavaScript pur, sans framework ni étape de build. Interface en français.

---

## Sommaire

1. [Prérequis](#prérequis)
2. [Installation](#installation)
3. [Créer le client OAuth Google](#créer-le-client-oauth-google-google-cloud)
4. [Créer le client OAuth Asana](#créer-le-client-oauth-asana-asana-developer-console)
5. [Première utilisation](#première-utilisation)
6. [Fonctionnement](#fonctionnement)
7. [Mettre à jour l'extension](#mettre-à-jour-lextension)
8. [Serveur de synchronisation (facultatif)](#serveur-de-synchronisation-facultatif)
9. [Limites connues](#limites-connues)
10. [Dépannage](#dépannage)
11. [Sécurité et données](#sécurité-et-données)
12. [Structure des fichiers](#structure-des-fichiers)

---

## Prérequis

- **Google Chrome** (Windows, macOS ou Linux). Les autres navigateurs Chromium (Edge, Brave…) ne sont pas pris en charge : la connexion Google utilise `chrome.identity.getAuthToken`, propre à Chrome.
- Le **compte Google connecté au profil Chrome** : c'est celui qu'utilise l'extension.
- Un compte **Asana avec un forfait payant** dans l'espace de travail utilisé : les champs personnalisés en dépendent.
- Chrome doit rester **ouvert** pour que la synchronisation tourne, sauf avec le [serveur facultatif](#serveur-de-synchronisation-facultatif).

## Installation

1. **Placez le dossier de l'extension à son emplacement définitif**, par exemple `Documents\asana-google-agenda`. Ne le laissez pas dans Téléchargements.
   > L'identifiant d'une extension non empaquetée dépend du chemin de son dossier. Si vous le déplacez ou le renommez, l'identifiant change et les clients OAuth (étapes suivantes) ne fonctionnent plus.
2. Ouvrez `chrome://extensions`, activez le **Mode développeur** (en haut à droite), puis cliquez sur **Charger l'extension non empaquetée** et choisissez le dossier qui contient directement `manifest.json`.
   > Avec « Extraire tout » sous Windows, un dossier en double est souvent créé (`asana-google-agenda\asana-google-agenda`) : prenez celui qui contient `manifest.json`.
3. **Notez l'identifiant** de l'extension affiché sous son nom (32 lettres, par exemple `bfedopgilcegpeikcpklilgckgpijkjl`). Il sert aux deux étapes suivantes.
4. Copiez `config.example.js` en **`config.js`** (dans le même dossier). Sous Windows, vérifiez que le fichier ne s'appelle pas `config.js.txt` (Explorateur › Affichage › Extensions de noms de fichiers).
5. Faites les deux sections suivantes (Google, puis Asana), renseignez les identifiants, puis cliquez sur **↻** sous l'extension dans `chrome://extensions`.

Tant qu'un identifiant manque, la popup de l'extension affiche un bandeau jaune qui indique lequel.

## Créer le client OAuth Google (Google Cloud)

Sur [console.cloud.google.com](https://console.cloud.google.com), avec votre compte Google :

1. **Projet** : sélecteur de projet (en haut à gauche) › **Nouveau projet** › Créer, puis sélectionnez-le.
2. **API** : Menu ☰ › **API et services** › **Bibliothèque** › « Google Calendar API » › **Activer**.
3. **Écran de consentement** : Menu ☰ › **Google Auth Platform** (bouton **Commencer** la première fois).
   - **Branding** : nom de l'application et votre e-mail.
   - **Audience** : **Externe** ; dans **Utilisateurs test**, ajoutez votre adresse Google.
   - **Accès aux données** : **Ajouter ou supprimer des champs d'application**, puis ajoutez manuellement :
     ```
     https://www.googleapis.com/auth/calendar.events
     https://www.googleapis.com/auth/calendar.calendarlist.readonly
     ```
4. **Client** : Google Auth Platform › **Clients** › **Créer un client**.
   - Type d'application : **Extension Chrome**.
   - ID de l'élément : **l'identifiant de l'extension** noté à l'installation.
   - **Créer**, puis copiez l'**ID client** (`…apps.googleusercontent.com`).
5. Collez-le dans **`manifest.json`**, clé `oauth2.client_id` (enregistrez le fichier en UTF-8).

> Pourquoi dans `manifest.json` et pas dans `config.js` ? Chrome lit l'ID client de `getAuthToken` exclusivement dans le manifeste. Ce n'est pas un secret.

## Créer le client OAuth Asana (Asana Developer Console)

Sur [app.asana.com/0/my-apps](https://app.asana.com/0/my-apps) :

1. **Create new app**, donnez-lui un nom.
2. Onglet **OAuth** › **Redirect URLs** : ajoutez
   ```
   https://<identifiant-de-l-extension>.chromiumapp.org/
   ```
   (avec la barre oblique finale).
3. **Permission scopes** : ne cochez **pas** « Full permissions » ; cochez ces dix portées :
   `users:read`, `workspaces:read`, `projects:read`, `projects:write`, `custom_fields:read`, `custom_fields:write`, `tasks:read`, `tasks:write`, `stories:read`, `stories:write`.
4. Copiez le **Client ID** dans **`config.js`** (`ASANA_CLIENT_ID`).
5. Le **Client secret** ne va dans **aucun fichier** : vous le collerez dans la popup de l'extension (voir ci-dessous).
6. Si vos projets sont dans plusieurs espaces de travail, vérifiez la section **Manage distribution** de l'application.

> Asana exige le secret client à l'échange de jeton, même avec PKCE. Pour qu'il ne soit ni dans le code ni dans le dépôt, il est saisi dans la popup et conservé uniquement dans le stockage local de Chrome.

## Première utilisation

Ouvrez la popup de l'extension (icône 🧩 puis l'extension) :

1. **Google Agenda › Connecter** : choisissez votre compte et acceptez. En mode Test, Google affiche « Google n'a pas validé cette application » : **Continuer**, et cochez bien les deux accès.
2. **Asana** : collez le **Secret client Asana** dans le champ, puis **Connecter** et autorisez l'accès.
3. **Projets Asana synchronisés** : la colonne « Agenda » est ajoutée automatiquement à **tous les projets dont vous êtes membre** (case « Colonne « Agenda » dans tous mes projets », cochée par défaut), y compris ceux que vous rejoindrez. Vous pouvez aussi cocher ou décocher un projet à la main : un projet décoché à la main n'est plus recoché automatiquement. Les projets de vos collègues dont vous n'êtes pas membre ne sont pas touchés.
4. Facultatif : dans **Agendas proposés dans Asana**, décochez les agendas que vous ne voulez pas voir dans la liste d'Asana.
5. Un encadré jaune propose de **créer le champ « Agenda »** dans l'espace de travail (une seule fois). Vérifiez la liste des options (« Voir les options »), puis cliquez sur **Créer le champ « Agenda »**.
   - L'extension ne crée jamais ce champ sans ce clic. S'il existe déjà un champ « Agenda » de type choix unique, il est réutilisé.
   - Le champ est visible par les membres de l'espace de travail.
6. Rechargez l'onglet Google Agenda (F5) : la liste « Projet Asana » apparaît dans la fenêtre de création d'événement.

Le bouton **Actualiser** de la popup n'est pas nécessaire au quotidien : il force une actualisation immédiate.

## Fonctionnement

### Google Agenda → Asana

Dans la fenêtre rapide de création (onglet « Événement ») ou dans la page complète d'édition, choisissez un **Projet Asana** puis enregistrez. Par défaut : **« Aucun – ne pas créer de tâche »** (aucun projet n'est jamais présélectionné pour un nouvel événement) ; le champ **Rechercher…** à côté filtre la liste des projets. En tête de la liste, le groupe **« Récents »** reprend les 5 derniers projets utilisés (enregistrés avec succès depuis cet ordinateur ; ils sont aussi dans leur espace de travail), sans jamais être présélectionnés. Une fois un projet choisi, apparaissent :

- **Section** (seulement si le projet a au moins deux sections ; facultatif) : la tâche est créée directement dans cette section ;
- **Créer comme** : **Tâche** (par défaut) ou **Sous-tâche** ; pour un événement lié à une sous-tâche, « Sous-tâche » est déjà choisi. Revenir à « Tâche » retire la tâche parente choisie ;
- **Sous-tâche de** (seulement avec « Sous-tâche », avec une recherche) : les tâches ouvertes du projet ; sans tâche parente choisie, une tâche normale est créée ; en choisir une crée la tâche en **sous-tâche** de celle-ci, **ajoutée aussi au projet** (et à la section choisie) pour qu'elle porte les colonnes « Agenda », « Durée estimé » et « L&M Priorité » (une série ne peut pas être mise en sous-tâche) ;
- **Responsable** : membres de l'espace Asana, affichés « Nom — courriel » (le courriel seul si Asana n'a pas d'autre nom), triés par nom, la personne connectée par défaut (« Aucun responsable » possible) ;
- **Durée estimée (h)** : préremplie avec la durée du rendez-vous lue dans la fenêtre (par pas de 0,25 h), modifiable ; vide ou non modifiée, la tâche reçoit la durée réelle de l'événement ;
- **L&M Priorité** : les options du champ, ou « Aucune ».

Ces champs n'apparaissent pas pour **Absent du bureau**, **Besoin de concentration**, **Emplacement de travail** (ni pour « Tâche »), y compris dans la fenêtre de détail d'un tel événement. Les choix faits dans la fenêtre rapide **suivent** le passage à **« Autres options »** (mêmes champs dans la page complète) ; une fenêtre fermée ou enregistrée ne laisse rien de présélectionné. Quelques secondes après « Enregistrer », une tâche est créée, et un petit message en bas de la page (environ 6 s) confirme **« Tâche créée : <nom> »** avec un lien **« Ouvrir dans Asana »**, ou affiche **« Échec : <raison> »** :

| Tâche Asana | Valeur |
|---|---|
| Nom | titre de l'événement |
| Projet | projet choisi (et section choisie, le cas échéant ; une sous-tâche y est aussi ajoutée) |
| Responsable | personne choisie (aucune si rien n'est choisi) |
| L&M Priorité | option choisie (si le projet a ce champ) |
| Date de début (start_at) | début de l'événement |
| Échéance | fin de l'événement (date seule pour un événement sur toute la journée) |
| Agenda | agenda de l'événement (si le projet a la colonne « Agenda ») |
| Durée estimé | valeur choisie, sinon durée de l'événement en heures (si le projet a ce champ, voir plus bas) |
| Description | date et heures (fuseau America/Toronto), lieu, lien de visio, invités (nom ou courriel), lien vers l'événement, description, puis une ligne `GCAL-ID: <id de l'événement>` |

L'événement Google n'est pas modifié.

**Événement déjà lié** : en le rouvrant (fenêtre de détail ou page complète), la page affiche « Tâche liée : <nom> » avec un lien vers Asana ; la fenêtre de détail propose **« Marquer terminée »**, qui coche la tâche dans Asana après avoir vérifié que sa ligne `GCAL-ID` désigne bien cet événement. Pour un événement déjà lié, Responsable, Durée estimée et L&M Priorité affichent **« Inchangé »** : seul un champ modifié par la personne est envoyé et met à jour la tâche (seulement ce qui diffère) ; dans la fenêtre de détail, le changement s'applique aussitôt (pour la Durée estimée, en quittant le champ : cliquez ailleurs ou Tab avant de fermer la fenêtre). Pour une occurrence d'une série liée qui n'a pas sa propre tâche, ces trois champs ne sont pas proposés.

**Changer le projet d'un événement déjà lié** : rouvrez l'événement dans la page complète d'édition, ou ouvrez sa fenêtre de détail (un clic sur l'événement). La liste montre le projet actuel de sa tâche, et sa section si elle est connue ; une infobulle rappelle que la tâche est liée. Choisissez un autre projet ou une autre section, puis enregistrez (dans la fenêtre de détail, le choix s'applique aussitôt) : la tâche est **déplacée** (ajoutée au nouveau projet, puis retirée de l'ancien ; ou changée de section dans le même projet), **jamais supprimée**. Garder le même projet, ou choisir « Aucun », ne change rien : une tâche liée n'est jamais déliée. Pour une occurrence d'une série liée, le changement vaut pour **toute la série** : les occurrences suivantes sont créées dans le nouveau projet (et la nouvelle section), et les tâches déjà créées sont déplacées une à une aux passages de synchronisation suivants. Asana ne déplace pas une tâche d'un espace de travail à un autre : un projet d'un autre espace est refusé (erreur dans la popup) et rien n'est modifié.

**Champ « Durée estimé »** (espace L&M Design, repéré par son identifiant, jamais par son nom) : il reçoit la durée de l'événement **en heures**, à 2 décimales (0,25 = 15 min, 1,5 = 1 h 30), à la création de la tâche puis chaque fois que la durée de l'événement change dans Google. Il sert aussi dans l'autre sens (voir « Heures » plus bas). L'extension ne crée jamais ce champ : sans lui, rien n'est fait. Un événement sur toute la journée n'a pas de durée : le champ n'est pas rempli. Chaque fois que l'extension écrit « Durée estimé », elle écrit aussi la même durée dans **« Estimated time »** (Temps estimé, en minutes : 1,5 h → 90 min) si la tâche ou son projet porte ce champ ; « Estimated time » n'est jamais lu.

### Rendez-vous sans tâche (popup)

La section **« Rendez-vous sans tâche »** de la popup liste les événements des 14 prochains jours de l'**Agenda des rendez-vous** qui n'ont pas encore de tâche Asana (rendez-vous pris au téléphone, invitations), avec leur date et un lien **« Ouvrir dans Google Agenda »** : la fenêtre de l'événement y propose « Projet Asana » pour créer la tâche. Par défaut, l'agenda nommé « Melanie travail » ; la liste déroulante en choisit un autre. La liste est lue à l'ouverture de la popup (et après un changement d'agenda) ; les invitations refusées et les événements « Absent du bureau », « Besoin de concentration », « Emplacement de travail » n'y sont pas.

### Asana → Google Agenda

Dans un **projet coché**, une tâche modifiée qui a une valeur **« Agenda »** mais pas encore de ligne `GCAL-ID` :

- **avec une échéance qui a une heure** : un événement est créé dans l'agenda choisi (fuseau America/Toronto) : **fin = échéance** ; **début = date de début** de la tâche si elle a une heure et vient avant l'échéance, sinon échéance − « Durée estimé », sinon échéance − 1 h. Exemple : début 16 h, échéance 16 h 30 → événement 16 h – 16 h 30. Titre : **« <projet> – <tâche> »** (sous-tâche : « <projet> – <tâche parente> › <sous-tâche> », projet de la sous-tâche, sinon de sa tâche parente). Description : « Ouvrir dans Asana : <lien> », « Projet : … », pour une sous-tâche « Tâche parente : <nom> — <lien> », « Responsable : … », « Durée estimée : 1,5 h », « Priorité : … », puis les notes de la tâche (sans la ligne `GCAL-ID`). Couleur : celle de l'agenda (l'extension ne change jamais la couleur d'un événement). L'ID de la tâche est stocké dans `extendedProperties.private.asanaTaskId`, puis la ligne `GCAL-ID: <id>` est ajoutée à la fin de la description de la tâche. **Responsable** autre que la personne connectée à Asana : invité à l'événement (son courriel Asana ; rien si Asana ne donne pas son courriel), avec avis selon la règle des avis aux invités. **Lien Google Meet** : avec la case de la popup « Ajouter un lien Google Meet aux rendez-vous créés depuis Asana » (désactivée par défaut), l'événement reçoit un lien Meet et la ligne « Visio : <lien> » est ajoutée une seule fois à la description de la tâche (avant `GCAL-ID`) ;
- **sans échéance, ou échéance sans heure** : aucun événement ; le commentaire « Ajoutez une échéance avec une heure pour créer l'événement » est ajouté une seule fois.

### Dans Asana : liste « Agenda Google »

Ouvrez une tâche dans Asana : sous la ligne **Échéance** du panneau, la liste **« Agenda Google »** propose vos agendas Google modifiables.

- **Tâche avec échéance et heure** : choisir un agenda crée l'événement tout de suite (titre, date, description de la tâche) et ajoute la ligne `GCAL-ID` à la tâche.
- **Tâche sans échéance avec heure** : le choix est gardé (« Créé dès qu'une échéance avec heure sera ajoutée ») ; l'événement est créé quelques secondes après l'ajout de l'heure d'échéance (l'indication sous la liste se met à jour à la prochaine action dans la page).
- **Tâche déjà liée** : choisir un autre agenda y déplace l'événement. « Aucun » ne supprime jamais l'événement.
- Aucune configuration : cela fonctionne pour toutes les tâches, dans tous les projets, sans rien cocher dans la popup.
- Dans un projet coché dans la popup, la colonne « Agenda » d'Asana joue ce rôle : la liste de l'extension s'efface pour ne pas faire doublon.

Ensuite, la tâche et l'événement sont synchronisés comme les autres éléments liés (date, nom, description…).

### Champ « Agenda »

La colonne arrive **vide (« — ») partout** : l'ajouter à un projet ne remplit aucune tâche et ne crée ni ne modifie aucun événement. **« — » = aucun agenda.** Seul votre choix manuel d'un agenda, tâche par tâche, crée (ou déplace) l'événement.

Ses options sont **tous vos agendas Google où vous pouvez créer des événements**, y compris ceux masqués dans la liste de Google Agenda (les agendas en lecture seule, comme les anniversaires ou les jours fériés, ne peuvent pas recevoir d'événement et ne sont pas proposés). Quand vos agendas changent : un nouvel agenda ajoute une option, un agenda disparu voit son option **désactivée** (jamais supprimée), un agenda renommé renomme son option. La correspondance option ↔ agenda est enregistrée dans `chrome.storage.local`.

**Retirer des agendas de la liste** : dans la popup, section **« Agendas proposés dans Asana »** (cliquez pour la déplier), décochez les agendas non voulus. Leur option est désactivée dans Asana : elle n'est plus proposée, mais les tâches qui l'ont déjà la gardent et leurs événements restent en place. Les recocher les rend de nouveau disponibles. Au moins un agenda reste toujours proposé.

### Synchronisation des éléments liés

- **Quand** (sans serveur ; avec le serveur, voir [server/README.md](../server/README.md#ce-que-fait-le-serveur)) : toutes les **5 secondes tant que vous utilisez l'ordinateur** (mode rapide ; il se met en pause quand vous êtes absent ou que l'écran est verrouillé, et l'extension vérifie alors toutes les minutes), et environ 1,5 seconde après une action dans l'onglet Google Agenda. Chaque passage ne cherche que ce qui a changé : le projet affiché dans Asana (et ceux modifiés récemment) est relu à chaque passage, les autres projets une fois par minute (au plus environ un projet par seconde : avec 120 projets suivis, chacun toutes les 2 minutes) ; une requête par agenda concerné. Puis une vérification complète de toutes les paires a lieu toutes les 30 minutes, par tranches de 30 paires pour ne pas retarder le reste (les paires de plus de 30 jours, une fois par jour). Ce qui a été relu est retenu même quand Chrome met l'extension en veille, pour ne pas tout relire à son réveil. Agendas et options du champ « Agenda » sont rafraîchis toutes les 5 minutes ; la liste des projets toutes les 30 minutes, et dès l'ouverture de la liste « Projet Asana » si elle date de plus de 10 minutes.
- **Fiabilité** : en cas de coupure réseau, d'erreur serveur ou de limite de requêtes, l'opération est retentée (jusqu'à 3 fois, espacées). Une création qui a pu aboutir n'est jamais rejouée à l'aveugle : elle est vérifiée puis retentée au passage suivant, sans doublon. Dans Google Agenda, les événements existants sont notés dès l'ouverture de la fenêtre de création, pour reconnaître le nouvel événement même après un enregistrement très rapide ; en cas de doute, aucune tâche n'est créée plutôt qu'une tâche mal liée.
- **Liaison** : uniquement par la ligne `GCAL-ID` de la tâche et l'identifiant d'événement enregistré (`asanaTaskId` pour les événements créés depuis Asana). **Jamais par titre.**
- **Heures** (fuseau America/Toronto, changement d'heure compris) : le côté modifié depuis la dernière synchronisation l'emporte ; si les deux ont changé, la modification la plus récente. Rien n'est écrit si la valeur est déjà la bonne.
  - glisser l'événement : date de début et échéance de la tâche changent, même durée ;
  - allonger ou raccourcir l'événement : échéance et « Durée estimé » changent ;
  - changer la date de début ou l'échéance dans Asana : l'événement se déplace (règle de création ci-dessus) ;
  - changer seulement « Durée estimé » dans Asana : la fin de l'événement = début + durée, et l'échéance de la tâche suit ;
  - événement sur toute la journée : échéance sans heure (date seule), date de début retirée ;
  - événement dont la fin égale le début : échéance à cette heure, sans date de début.
  - Une liaison créée avant la version 1.9 (échéance = début de l'événement) n'est pas réécrite tant que rien ne change ; au premier changement, la nouvelle règle s'applique.
- **Agenda** : changer la valeur « Agenda » d'une tâche liée déplace l'événement vers le nouvel agenda. Dans l'autre sens, déplacer l'événement dans un autre agenda de Google change « Agenda » de la tâche (si cet agenda a son option et que le projet a le champ). Les deux changés : le plus récent l'emporte.
- **Retirer l'heure ou vider « Agenda » dans Asana** : par défaut, l'événement reste (une échéance sans heure le passe sur toute la journée). Avec la case de la popup **« Retirer l'événement de l'agenda quand l'heure ou l'agenda est retiré dans Asana »** (section Synchronisation, désactivée par défaut), l'événement est supprimé, la ligne `GCAL-ID` retirée de la tâche et un commentaire daté ajouté (le reste de la tâche est gardé).
- **Responsable changé** (événement créé depuis Asana) : le nouveau responsable est invité ; l'ancien n'est retiré des invités que si l'extension l'avait ajouté. Responsable retiré ou devenu la personne connectée : l'invité ajouté par l'extension est retiré. Nouveau responsable sans courriel connu : rien ne change. Les liaisons créées avant cette version ne reçoivent pas d'invitation tant que le responsable ne change pas.
- **« Temps effectif »** : avec la case de la popup « Remplir « Temps effectif » avec la durée réelle après le rendez-vous » (désactivée par défaut), une fois l'événement terminé (dans les 7 jours, vérifié au plus tard à la vérification complète, environ toutes les 30 minutes), si la tâche a un champ nombre nommé exactement « Temps effectif » et qu'il est vide, la durée de l'événement y est écrite en heures (2 décimales), une seule fois par liaison.
- **Avis aux invités** : toute modification d'un événement envoie un avis à ses invités s'il en a (autres que l'organisateur), sauf dans un agenda dont le nom contient « tâches à faire ».
- **Nom, description, tâche terminée** (d'Asana vers Google uniquement) :
  - renommer la tâche renomme l'événement (un événement créé depuis Asana garde la forme « <projet> – <tâche> ») ;
  - terminer la tâche ajoute « ✓ » devant le titre de l'événement, la rouvrir le retire ;
  - modifier la description de la tâche remplace celle de l'événement, sans la ligne `GCAL-ID` ni l'en-tête copié depuis Google (lignes « Date : », « Lieu : », « Visio : », « Invités : », « Événement Google Agenda : ») ; pour un événement créé depuis Asana, la description complète (lien, projet, responsable, durée, priorité, notes) est tenue à jour.
- **Couleur** : jamais changée par l'extension, quelle que soit « L&M Priorité » (la priorité reste dans la description) ; une couleur choisie dans Google est gardée. Les événements colorés par une version précédente gardent leur couleur.

  Ces changements ne sont reportés que lorsqu'ils sont faits dans Asana : un titre ou une description modifiés dans Google restent tels quels (sans remonter dans Asana) jusqu'à la prochaine modification de la tâche. Les éléments déjà liés ne sont pas réécrits lors de la mise à jour de l'extension.
- **Événement supprimé** (confirmé au moins 2 minutes plus tard, le temps d'un « Annuler ») : la tâche reste à sa place, non cochée ; sa date de début et son échéance sont retirées, « Agenda » est vidé et la ligne `GCAL-ID` retirée ; « Durée estimé », responsable, priorité et le reste de la description sont gardés ; le commentaire « Événement retiré de l'agenda le <date> – échéance enlevée » est ajouté. La tâche peut ensuite recevoir un nouvel événement (« Agenda » + échéance avec heure). Ne sont **pas** des suppressions : déplacer l'événement dans un autre agenda, refuser une invitation. Pour une occurrence d'une série, seule sa tâche est concernée. **Événement récupéré de la corbeille** de Google dans les 30 jours (même événement, de nouveau actif) : la tâche retrouve les dates de l'événement, sa valeur « Agenda » et sa ligne `GCAL-ID`, avec le commentaire « Événement récupéré dans l'agenda le <date> – échéance remise » (rien si la tâche a été liée entre-temps à un autre événement ou supprimée).
- **Tâche ou sous-tâche supprimée** (Asana répond « introuvable » deux fois, à au moins 2 minutes d'intervalle ; un accès refusé ou une panne ne supprime jamais rien) : l'événement lié est supprimé (Google le met dans sa corbeille) et la liaison est oubliée. Pour une occurrence d'une série, seule cette occurrence est supprimée. Une série entière liée à une seule tâche (liaison d'avant les tâches par occurrence) n'est jamais supprimée : une note est ajoutée à la fin de sa description et la paire est signalée dans la popup (« Éléments liés supprimés »).
- **Rien d'autre n'est jamais supprimé**, ni tâche, ni champ, ni option ; un événement seulement dans le cas ci-dessus ou avec la case de la popup décrite plus haut.

## Mettre à jour l'extension

1. Remplacez les fichiers **dans le même dossier** (pour garder le même identifiant), en conservant votre `config.js`.
2. `chrome://extensions` › **↻** sous l'extension.
3. Rechargez l'onglet Google Agenda (F5).
4. Avec le serveur facultatif, redéployez-le aussi ([Mettre à jour le serveur](../server/README.md#mettre-à-jour-le-serveur)) : sinon il garde l'ancien moteur.

Version 1.9 : suivez d'abord le [plan de test](PLAN-DE-TEST.md) sur un agenda et un projet de test ; l'état de chaque demande est dans le [suivi des demandes](SUIVI-DEMANDES-1.9.md).

## Serveur de synchronisation (facultatif)

Sans serveur, la synchronisation s'arrête quand Chrome est fermé. Un serveur facultatif, que vous installez sur votre propre compte Cloudflare (offre gratuite), prend le relais : la synchronisation continue Chrome fermé, et tous vos ordinateurs partagent les mêmes liaisons. L'extension reste nécessaire (popup, listes « Projet Asana » et « Agenda Google »).

Il demande en plus un client OAuth Google de type « Application Web » (dans le même projet Google Cloud), une URL de redirection et trois portées `webhooks:*` dans l'application Asana, ainsi que quelques commandes à copier-coller. Une fois le serveur installé, branchez-le dans la popup, section **Serveur de synchronisation**.

Guide pas à pas (Windows et macOS), mise à jour et dépannage : **[server/README.md](../server/README.md)**.

## Limites connues

**Navigateur et comptes**
- Chrome uniquement, avec le compte Google du profil Chrome.
- Sans serveur, Chrome doit être ouvert : rien ne se synchronise quand il est fermé ; le retard est rattrapé à la réouverture. Avec le [serveur facultatif](#serveur-de-synchronisation-facultatif), la synchronisation continue Chrome fermé.
- L'identifiant d'une extension non empaquetée dépend du chemin du dossier : déplacer le dossier oblige à refaire les clients OAuth.
- En mode Test, l'application Google est limitée aux utilisateurs test déclarés ; Google peut demander de se reconnecter périodiquement.

**Délais**
- Asana → Google : environ 5 à 10 secondes pour une modification dans le projet affiché dans Asana ; jusqu'à environ 1 minute pour les autres projets ou quand vous n'utilisez pas l'ordinateur (environ 1 seconde par projet suivi au-delà de 60 projets). Sans serveur, Asana ne peut pas prévenir l'extension instantanément (ses notifications exigent une adresse publique) ; avec le serveur facultatif, les notifications d'Asana et de Google arrivent en général en quelques secondes, Chrome fermé compris.
- Google → Asana : 2 à 3 secondes après une action dans l'onglet Google Agenda ; 5 à 10 secondes pour une modification faite ailleurs (téléphone…) quand vous utilisez l'ordinateur, jusqu'à 1 minute sinon.
- La page Google Agenda peut mettre un moment à afficher une modification venue d'Asana : F5 force l'affichage.
- Le mode rapide garde le service worker de l'extension actif et multiplie les requêtes (une par projet et par agenda concernés toutes les 5 s) ; elles restent bien sous les limites d'Asana et de Google.
- Une tâche supprimée dans Asana (ou retirée de tous ses projets) est repérée à la vérification complète, soit au plus environ 30 minutes plus tard ; avec le serveur, la notification d'Asana la fait repérer en 2 à 3 minutes (le temps de confirmer la suppression). Pour un élément dont la date est passée depuis plus de 30 jours, cette vérification n'a lieu qu'une fois par jour ; si sa tâche a en plus été déplacée dans un projet qui n'est pas suivi, une modification faite dans Asana n'est reprise qu'à ce contrôle quotidien.
- Un nouveau projet Asana apparaît dans la liste « Projet Asana » en quelques minutes (ou tout de suite avec **Actualiser**).

**Asana (page)**
- La liste « Agenda Google » se repère aux libellés du panneau de tâche (« Échéance », « Projets », « Dépendances »… en français ou en anglais) et à l'adresse de la page. Une refonte d'Asana peut la faire disparaître : l'erreur est signalée dans la popup et Asana continue de fonctionner normalement. Les repères sont tous dans `content/asana-selectors.js`.

**Google Agenda (page)**
- La liste « Projet Asana » dépend de l'interface de Google Agenda (libellés « Ajouter un titre », « Enregistrer », « Événement » en français ou en anglais). Une refonte de Google peut la faire disparaître : l'erreur est alors signalée dans la popup et Google Agenda continue de fonctionner normalement. Les sélecteurs sont tous dans `content/selectors.js`.
- Le nouvel événement est reconnu comme le seul événement apparu dans vos agendas depuis le choix du projet : si deux événements sont créés au même moment, aucune tâche n'est créée (erreur signalée).
- Pour un événement existant pas encore lié, l'extension attend que Google ait enregistré la modification, au plus environ 6 secondes : si Google est plus lent, la date est corrigée au passage de synchronisation suivant, mais un nouveau titre n'est pas repris dans la tâche.
- Sous-tâches : une sous-tâche créée (ou déplacée sous une autre tâche) depuis Google Agenda est mise aussi dans le projet choisi, et suivie comme une tâche de ce projet ; elle n'en est plus retirée en devenant sous-tâche. Une sous-tâche liée restée hors de tout projet (créée avant la 1.9, ou ajout au projet refusé) : avec le serveur, il s'abonne à ses notifications ; sans serveur, elle n'est reprise qu'à la vérification complète (environ toutes les 30 minutes). Sous-tâches créées dans Asana hors de tout projet : elles sont cherchées tour par tour (une liste des tâches ouvertes d'un projet coché à la fois, puis au plus 4 lectures de sous-tâches par minute, et un nouveau tour au plus toutes les 15 minutes), donc une telle sous-tâche peut mettre longtemps à être vue avec beaucoup de projets ; seule une sous-tâche qui porte une valeur « Agenda » et une échéance avec heure reçoit un événement. Asana ne semble donner la colonne « Agenda » qu'aux tâches présentes dans un projet (non vérifié en vrai, voir le plan de test) : **ajoutez la sous-tâche au projet pour avoir le champ Agenda** ; elle est alors suivie tout de suite comme une tâche. Choisir « Créer comme : Tâche » pour une sous-tâche liée la détache de sa tâche parente et la garde dans le projet choisi (elle n'est jamais supprimée).
- Un renommage de projet ou de tâche parente ne change le titre d'un événement créé depuis Asana qu'à la prochaine modification du nom de la tâche (sa description, elle, suit au plus tard à la vérification complète).
- Sections : les autorisations demandées à Asana ne permettent pas de lire la liste des sections d'un projet ; elle est déduite des tâches **non terminées** du projet. Une section vide, ou dont toutes les tâches sont terminées, n'est donc pas proposée tant qu'elle n'a pas de tâche ouverte ; dans un projet de plus de 300 tâches ouvertes, des sections peuvent manquer. Les sections sont relues par lots de 25 projets toutes les 5 minutes : chaque projet coché ou dont vous êtes membre au plus toutes les 30 minutes, les projets de vos collègues toutes les 6 heures. Une nouvelle section peut donc mettre une demi-heure (ou jusqu'à 6 heures dans le projet d'un collègue) à apparaître ; **Actualiser** dans la popup les fait toutes relire.
- Changer le projet d'un événement déjà lié : la tâche est déplacée en une à deux secondes après l'enregistrement. Pour une série, ses tâches sont ensuite déplacées une à une aux passages de synchronisation suivants.
- Une tâche placée dans plusieurs projets : seul le projet montré dans la liste est remplacé, les autres sont gardés.

**Synchronisation**
- Événements récurrents : choisir un « Projet Asana » pour une série crée une tâche par occurrence des 4 semaines à venir, puis celles des occurrences suivantes au fil du temps (vérification au plus une fois par heure, ou dès que la série change). Chaque tâche n'est liée qu'à son occurrence : la modifier (échéance, nom, description, terminée) ne change que cette occurrence, et une occurrence modifiée dans Google met à jour sa seule tâche ; une occurrence ne peut pas changer d'agenda depuis Asana (avertissement dans la popup). Si l'heure de toute la série change, chaque tâche suit son occurrence décalée d'autant ; une occurrence supprimée, ou la série entière, suit le flux de suppression habituel (commentaire dans la tâche). Une modification « cette occurrence et les suivantes » scinde la série dans Google : les occurrences suivantes sont signalées supprimées et la nouvelle série n'est pas liée. Enregistrer une seule occurrence (page d'édition d'une occurrence) crée une seule tâche. Une série liée à une seule tâche avant cette version le reste : changer son échéance dans Asana ne déplace pas la série (avertissement dans la popup).
- Changer l'agenda, le titre ou la description d'un événement dans Google ne met pas à jour la tâche Asana (seul le sens Asana → Google est géré pour ces champs).
- Champs « Durée estimé », « L&M Priorité » et « Agenda » : repérés par leur identifiant dans l'espace L&M Design (`background/fields.js`). Dans un autre espace, « Agenda » est retrouvé (ou créé) par son nom et « Durée estimé » n'est pas rempli.
- Une description reportée depuis Asana est du texte simple : la mise en forme (gras, liens cliquables) de la description de l'événement est remplacée.
- Retirer l'échéance d'une tâche ne modifie pas l'événement (sauf avec la case « Retirer l'événement… » de la popup).
- Effacer la ligne `GCAL-ID` d'une tâche rompt la liaison (signalé dans la popup) ; la tâche ne recrée pas d'événement d'elle-même.
- Seules les tâches **modifiées** sont examinées pour créer un événement : une tâche ancienne qui a déjà « Agenda » et une échéance doit être modifiée une fois (par exemple en rechoisissant son agenda).
- Les tâches terminées ne créent pas d'événement.
- Sans serveur, le registre des liaisons est propre à chaque ordinateur ; si l'extension tourne sur deux ordinateurs à la fois, un doublon reste possible dans de rares cas. Avec le serveur, les liaisons sont communes à tous les ordinateurs.

**Asana**
- Champs personnalisés : forfait payant requis ; le champ « Agenda » est visible des membres de l'espace de travail ; un champ verrouillé par une autre personne ne peut plus recevoir de nouvelles options.
- Deux agendas Google de même nom donnent des options complétées par l'identifiant de l'agenda.
- L'application Google Calendar intégrée d'Asana (« Ajouter un événement Google Agenda ») ne connaît pas les liaisons de l'extension : la garder active crée des doublons. Comment la retirer : [suivi des demandes](SUIVI-DEMANDES-1.9.md#deux-systèmes-en-parallèle).
- Les limites de requêtes d'Asana (réponses 429) sont respectées : attente courte selon `Retry-After`, sinon reprise au passage suivant.

## Dépannage

| Symptôme | Que faire |
|---|---|
| Bandeau jaune dans la popup | L'identifiant indiqué manque : `manifest.json` (Google) ou `config.js` (Asana), puis ↻. |
| « Échec de l'échange de jeton Asana (401) » | Secret client Asana incorrect : collez-le à nouveau dans la popup, puis **Connecter**. |
| Erreur `redirect_uri` côté Asana | L'URL de redirection Asana ne correspond pas à l'identifiant actuel de l'extension (dossier déplacé ?). |
| Erreur `bad client id` côté Google | L'ID de l'élément du client Google ne correspond pas à l'identifiant de l'extension. |
| La liste « Projet Asana » n'apparaît pas | Rechargez l'onglet Google Agenda ; lisez « Dernières erreurs » dans la popup (sélecteurs à mettre à jour dans `content/selectors.js`). |
| La liste « Agenda Google » n'apparaît pas dans Asana | Rechargez l'onglet Asana (F5) ; dans un projet coché, c'est la colonne « Agenda » qui s'affiche à sa place ; sinon lisez « Dernières erreurs » (repères dans `content/asana-selectors.js`). |
| Pas de colonne « Agenda » | Vérifiez que le projet est coché et que l'encadré « Créer le champ » a été validé. |
| Rien ne se synchronise | Vérifiez les deux connexions et « Dernière synchronisation » dans la popup. |
| Problème avec le serveur de synchronisation | Voir le [dépannage du serveur](../server/README.md#dépannage). |

Les 20 dernières erreurs sont affichées dans la popup ; une erreur qui se répète n'y apparaît qu'une fois, remontée en tête (son heure est mise à jour au plus toutes les 10 minutes).

## Sécurité et données

- **Aucun secret dans le dépôt** : `config.js` (ignoré par git) ne contient que l'ID client Asana ; `manifest.json` contient l'ID client Google. Les ID clients OAuth sont publics par nature.
- Le **secret client Asana**, les jetons Asana et l'état de synchronisation sont stockés dans `chrome.storage.local`, **en clair** sur l'ordinateur, comme pour toute extension. Les jetons Google sont gérés par Chrome.
- Le secret Asana n'est envoyé qu'aux adresses OAuth d'Asana (`/-/oauth_token`, `/-/oauth_revoke`).
- Les scripts ajoutés aux pages Google Agenda et Asana ne font aucun appel d'API : ils demandent au service worker, qui n'accepte de chaque site qu'une liste fermée d'actions.
- Permissions : `identity`, `storage`, `alarms`, `idle` (savoir si vous utilisez l'ordinateur, pour le mode rapide), et l'accès aux seules adresses utilisées (`www.googleapis.com/calendar/v3`, révocation Google, API et OAuth d'Asana, pages `calendar.google.com` et `app.asana.com`).
- **Déconnecter** révoque l'accès (Google et Asana) et efface les jetons ; le secret Asana est conservé pour se reconnecter.
- **Serveur facultatif** : ses secrets (clé du serveur, clients OAuth) sont des secrets Cloudflare, dans aucun fichier. L'extension contacte seulement l'adresse configurée dans la popup, avec la clé, sans permission supplémentaire. Détails : [sécurité du serveur](../server/README.md#sécurité-et-données).

## Structure des fichiers

```
manifest.json            Manifeste MV3 (ID client Google dans oauth2.client_id)
config.example.js        Modèle à copier en config.js (ID client Asana)
background.js            Service worker : configuration, alarmes, messages
background/
  log.js                 Journal des dernières erreurs
  fields.js              Fuseau (America/Toronto) et identifiants des champs Asana (Durée estimé, L&M Priorité, Agenda)
  google.js              Connexion Google et appels Calendar API v3
  asana.js               Connexion Asana (OAuth PKCE) et appels API, gestion des 429
  cache.js               Cache des projets et des agendas
  agenda-field.js        Champ « Agenda » : création confirmée, options, ajout aux projets
  calendar-tasks.js      Google Agenda → Asana : création de la tâche
  task-events.js         Asana → Google Agenda : création de l'événement
  asana-page.js          Liste « Agenda Google » d'Asana : choix, création, déplacement
  sync.js                Cycle de synchronisation des éléments liés
  actions.js             Actions communes à l'extension et au serveur
  server-client.js       Mode serveur : branchement, transmission des actions, copie de l'état
content/
  common.js              Outils communs aux deux pages (envoi au service worker, journal des erreurs)
  selectors.js           Tous les sélecteurs DOM de Google Agenda
  content.js             Liste « Projet Asana » dans Google Agenda
  content.css            Style de la liste
  asana-selectors.js     Tous les repères DOM d'Asana
  asana.js               Liste « Agenda Google » dans le panneau de tâche Asana
  asana.css              Style de la liste
popup/
  popup.html, popup.css, popup.js   Popup : connexions, projets, synchronisation, serveur, erreurs
server/                  Serveur de synchronisation facultatif (Cloudflare) : voir server/README.md
docs/                    Ce mode d’emploi, le plan de test, le suivi des demandes 1.9 et l’aperçu animé du README
motion-design/           Motion design de présentation (page animée et vidéo MP4)
```
