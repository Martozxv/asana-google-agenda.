# Serveur de synchronisation (facultatif)

Sans serveur, l'extension synchronise Asana et Google Agenda **tant que Chrome est ouvert**. Ce serveur, installé sur **votre propre compte Cloudflare** (offre gratuite), prend le relais :

- la synchronisation continue **Chrome fermé**, même ordinateur éteint ;
- tous vos ordinateurs partagent **les mêmes liaisons** : pas de doublon, même si plusieurs ordinateurs sont allumés ;
- l'extension reste indispensable : elle affiche la popup et les listes « Projet Asana » (dans Google Agenda) et « Agenda Google » (dans Asana), et transmet vos actions au serveur.

Le serveur utilise le même moteur que l'extension (les fichiers `background/*.js`, assemblés à chaque déploiement) : mêmes règles, liaison uniquement par la ligne `GCAL-ID`, aucune tâche n'est jamais supprimée.

Comptez environ 45 minutes la première fois. Aucune connaissance en programmation n'est nécessaire : il suffit de copier-coller quelques commandes.

---

## Sommaire

1. [Ce que fait le serveur](#ce-que-fait-le-serveur)
2. [Avant de commencer](#avant-de-commencer)
3. [Installation, étapes 1 à 6](#installation)
4. [Mettre à jour le serveur](#mettre-à-jour-le-serveur)
5. [Consulter le journal du serveur](#consulter-le-journal-du-serveur)
6. [Revenir au mode sans serveur](#revenir-au-mode-sans-serveur)
7. [Limites de l'offre gratuite](#limites-de-loffre-gratuite)
8. [Sécurité et données](#sécurité-et-données)
9. [Dépannage](#dépannage)
10. [Contenu du dossier server](#contenu-du-dossier-server)

---

## Ce que fait le serveur

- **Notifications instantanées** : le serveur s'abonne aux notifications d'Asana (un webhook par projet suivi) et de Google Agenda (un canal par agenda qui contient des événements liés). Un changement fait n'importe où (téléphone, autre navigateur, collègue) lui est signalé, et il le reporte en général en quelques secondes. Les abonnements sont créés, vérifiés et renouvelés automatiquement (le canal de chaque agenda est remplacé une fois par semaine, comme Google l'exige).
- **Un passage chaque minute**, que Chrome soit ouvert ou non (déclencheur planifié de Cloudflare) : il traite ce qui a été signalé, puis reporte les changements (dates, agenda, nom, description, tâche terminée…). Par sécurité, il relit aussi tous les projets cochés et les agendas concernés : toutes les 10 minutes quand les notifications du service fonctionnent, chaque minute sinon (au plus environ un projet par seconde : avec 120 projets, chacun toutes les 2 minutes).
- **Un passage juste après vos actions** : une action dans un onglet Google Agenda ou Asana ouvert dans Chrome, ou dans la popup, est transmise au serveur, qui lance un passage environ 1,5 seconde plus tard.
- **Agendas et options du champ « Agenda »** : rafraîchis toutes les 5 minutes, et juste après la connexion de Google ou d'Asana au serveur. **Liste des projets Asana** : relue toutes les 30 minutes, ou tout de suite avec **Actualiser** dans la popup.
- **Gros volumes** : le travail est découpé en lots (voir [Limites](#limites-de-loffre-gratuite)) et la suite est enchaînée automatiquement 2 secondes plus tard.
- **Un seul exemplaire** : toute la synchronisation passe par un objet unique chez Cloudflare (un « Durable Object »). Deux traitements de la même liaison ne peuvent donc jamais avoir lieu en même temps.
- **Reprise de l'existant** : au branchement, l'extension envoie au serveur ses liaisons et ses réglages (projets cochés ou décochés, agendas proposés, colonne « Agenda » automatique, choix d'agenda en attente). En cas de doublon entre plusieurs ordinateurs, les données déjà présentes sur le serveur l'emportent.
- **L'extension ne synchronise plus elle-même** pendant ce temps (le mode rapide est coupé) : elle recopie l'état du serveur chaque minute pour l'afficher dans la popup.

Délai habituel : quelques secondes, pour une action dans un onglet ouvert comme pour un changement fait ailleurs, Chrome fermé compris. Ni Asana ni Google ne garantissent le délai de leurs notifications : si l'une se perd, la relecture de sécurité rattrape le changement en 10 minutes au plus (1 à 2 minutes quand les notifications du service ne fonctionnent pas).

> **Mise en route des notifications.** Le serveur ne connaît son adresse publique qu'à la première requête de l'extension (**Utiliser ce serveur**, [étape 6](#étape-6--brancher-lextension-sur-le-serveur)) : aucun abonnement n'est créé avant. Ensuite, les abonnements sont créés au fil des passages (10 projets Asana au plus par passage). La section du serveur de la popup affiche par exemple « notifications instantanées : Asana 5/5, Google 2/3 » (abonnements actifs / voulus). Au bout de quelques minutes, chaque service doit atteindre N/N. Tant qu'un service reste en dessous, il est synchronisé par la relecture de chaque minute : rien n'est perdu, c'est seulement moins rapide. Google n'envoie de notifications que pour les agendas qui contiennent déjà un événement lié ; la ligne Google n'apparaît donc qu'à partir de la première liaison.

---

## Avant de commencer

Il vous faut :

- l'extension installée **et fonctionnelle** sur cet ordinateur (Google Agenda et Asana connectés dans la popup) ;
- le **dossier complet de l'extension**, avec le dossier `server` **à côté du dossier `background`** : le serveur réutilise le moteur de l'extension, ne déplacez donc pas le dossier `server` ailleurs. S'il manque, récupérez la dernière version complète de l'extension ;
- l'accès à la console Google Cloud (le **même projet** que pour l'extension) et à l'Asana Developer Console (la **même application** que pour l'extension), où se trouvent le **Client ID** et le **Client secret** Asana ;
- un gestionnaire de mots de passe, ou un autre endroit sûr, pour noter la clé du serveur.

### Ouvrir un terminal dans le dossier server

Les commandes de ce guide se tapent (ou se collent) dans un terminal ouvert **dans le dossier `server`**, puis se valident avec **Entrée**.

- **Windows** : dans l'Explorateur de fichiers, ouvrez le dossier de l'extension, puis le dossier `server`. Cliquez dans la barre d'adresse en haut de la fenêtre, effacez son contenu, tapez `powershell` et appuyez sur **Entrée** : une fenêtre PowerShell s'ouvre directement dans ce dossier. Sous Windows 11, vous pouvez aussi faire un clic droit dans le dossier › **Ouvrir dans le Terminal**. Pour coller dans PowerShell : **Ctrl+V** ou clic droit.
- **macOS** : ouvrez l'application **Terminal**, tapez `cd ` (avec une espace après), faites glisser le dossier `server` du Finder vers la fenêtre du Terminal, puis appuyez sur **Entrée**.

> **Windows : « l'exécution de scripts est désactivée sur ce système »**
> Si PowerShell répond par une erreur rouge qui mentionne `npx.ps1` (ou `npm.ps1`) et « l'exécution de scripts est désactivée sur ce système », tapez `npx.cmd` au lieu de `npx` et `npm.cmd` au lieu de `npm` dans toutes les commandes de ce guide (par exemple `npx.cmd wrangler login`). Le reste ne change pas.

---

## Installation

### Étape 1 — Compte Cloudflare, Node.js et Wrangler

1. **Compte Cloudflare** : créez un compte gratuit sur [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up), puis confirmez votre adresse e-mail (lien reçu par e-mail). L'offre gratuite suffit ; inutile d'ajouter un site ou un nom de domaine.
2. **Node.js** : téléchargez la version **LTS** sur [nodejs.org/fr/download](https://nodejs.org/fr/download) (Windows : « Windows Installer (.msi) » ; macOS : « macOS Installer (.pkg) »), lancez l'installation et gardez les choix proposés. Il faut Node.js 22 ou plus récent.
3. Fermez les terminaux déjà ouverts, puis [ouvrez un terminal dans le dossier `server`](#ouvrir-un-terminal-dans-le-dossier-server) et vérifiez la version :
   ```
   node --version
   ```
   La réponse doit commencer par `v22`, `v24` ou un nombre plus grand.
4. Installez Wrangler, l'outil de Cloudflare (sa version est fixée dans `package.json`) :
   ```
   npm install
   ```
   Cela prend environ une minute et crée un dossier `node_modules` dans `server` : n'y touchez pas (il n'est pas enregistré dans le dépôt). Les avertissements `npm warn` éventuels sont sans importance.
5. Reliez Wrangler à votre compte Cloudflare :
   ```
   npx wrangler login
   ```
   Une page Cloudflare s'ouvre dans le navigateur : connectez-vous, puis cliquez sur **Allow** (Autoriser). Le terminal affiche `Successfully logged in.` Si la page ne s'ouvre pas, copiez dans Chrome le lien affiché dans le terminal.

### Étape 2 — Premier déploiement : l'adresse du serveur

On déploie d'abord le serveur, encore incomplet, pour connaître son adresse : Google et Asana la demandent aux étapes 4 et 5.

1. Dans le même terminal :
   ```
   npx wrangler deploy
   ```
   Wrangler assemble d'abord le moteur de l'extension (ligne `[custom build] dist/engine.js assemblé.`), puis envoie le serveur chez Cloudflare.
2. **La première fois**, Wrangler peut vous faire choisir votre sous-domaine `workers.dev` :
   - à la question `Would you like to register a workers.dev subdomain now?`, tapez `y` puis **Entrée** ;
   - à la question `What would you like your workers.dev subdomain to be?`, tapez un nom en lettres minuscules, chiffres et tirets (par exemple le nom de votre entreprise), puis **Entrée**.
3. À la fin, Wrangler affiche l'**adresse du serveur**, de la forme :
   ```
   https://asana-google-agenda-sync.<sous-domaine>.workers.dev
   ```
   suivie de la ligne `schedule: * * * * *` (le passage de chaque minute). **Notez cette adresse.** Dans la suite du guide, remplacez `<sous-domaine>` par le vôtre.
4. Vérification : ouvrez dans Chrome `https://asana-google-agenda-sync.<sous-domaine>.workers.dev/api/state`. La page doit afficher `{"ok":false,"error":"Clé du serveur refusée."}`. C'est normal : le serveur répond, mais il n'a pas encore de clé. Une adresse `workers.dev` toute neuve peut mettre quelques minutes à répondre.

### Étape 3 — Clé du serveur et secrets Asana

La **clé du serveur** le protège : seule une extension qui la connaît peut s'en servir. Elle doit être longue et aléatoire (au moins 32 caractères ; les commandes ci-dessous en produisent 64).

1. Générez la clé :
   - **Windows (PowerShell)** : collez cette ligne entière, puis **Entrée**.
     ```powershell
     $o = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($o); $k = -join ($o | ForEach-Object { $_.ToString('x2') }); $k | Set-Clipboard; $k
     ```
     La clé s'affiche et elle est déjà copiée dans le presse-papiers.
   - **macOS (Terminal)** :
     ```
     openssl rand -hex 32
     ```
     Sélectionnez la clé affichée et copiez-la (**Cmd+C**).

   Vous obtenez 64 caractères (chiffres et lettres de a à f). **Enregistrez-la dans votre gestionnaire de mots de passe** : vous la saisirez dans la popup de chaque ordinateur. Ne l'envoyez pas par e-mail et ne l'écrivez dans aucun fichier du dossier de l'extension.

2. Enregistrez les secrets du serveur, une commande à la fois. Chaque commande affiche `Enter a secret value:` : collez la valeur (**Ctrl+V** ou clic droit sous Windows, **Cmd+V** sur macOS). Rien ne s'affiche, c'est normal. Appuyez ensuite sur **Entrée** ; le terminal confirme par `Success! Uploaded secret …`.

   | Commande | Valeur à coller |
   |---|---|
   | `npx wrangler secret put API_KEY` | la clé du serveur générée ci-dessus |
   | `npx wrangler secret put ASANA_CLIENT_ID` | le **Client ID** de votre application Asana (le même que dans `config.js`) |
   | `npx wrangler secret put ASANA_CLIENT_SECRET` | le **Client secret** de cette application (Asana Developer Console › votre application › OAuth) |

   Les deux secrets Google viennent à l'étape 4.

> Les secrets partent chiffrés chez Cloudflare. Ensuite, personne ne peut les relire, pas même vous dans le tableau de bord : on peut seulement les remplacer, en relançant la même commande. Chaque `secret put` s'applique immédiatement au serveur, sans nouveau déploiement.

### Étape 4 — Google Cloud : client « Application Web » pour le serveur

Le serveur a besoin de son **propre** client OAuth Google, de type « Application Web » : le client « Extension Chrome » existant ne sert qu'à l'extension. Sur [console.cloud.google.com](https://console.cloud.google.com), sélectionnez **le même projet** que pour l'extension.

1. **Audience** : Menu ☰ › **Google Auth Platform** › **Audience**.
   - **Si possible, passez en « Interne »** avec le bouton **Rendre interne** (*Make internal*). C'est possible avec un compte Google Workspace (le domaine de votre entreprise) lorsque le projet appartient à votre organisation. Seuls les comptes de votre organisation peuvent alors se connecter, sans liste d'utilisateurs test ni écran « application non validée », et l'accès du serveur n'expire pas.
   - **Sinon**, gardez « Externe » et cliquez sur **Publier l'application** (*Publish app*) pour passer « En production ». À la connexion, Google affichera « Google n'a pas validé cette application » : cliquez sur **Paramètres avancés**, puis sur **Accéder à … (non sécurisé)**. Pour votre propre usage, aucune validation par Google n'est nécessaire.
   - **Pourquoi** : en mode « Test » (audience Externe), Google fait expirer l'accès durable du serveur **7 jours** après la connexion ([source](https://developers.google.com/identity/protocols/oauth2#expiration)), et le serveur s'arrêterait chaque semaine. Ce réglage vaut pour tout le projet, donc aussi pour l'extension.
2. **Client** : Google Auth Platform › **Clients** › **Créer un client**.
   - Type d'application : **Application Web**.
   - Nom : par exemple « Serveur de synchronisation ».
   - **Origines JavaScript autorisées** : laissez vide.
   - **URI de redirection autorisés** › **Ajouter un URI** :
     ```
     https://asana-google-agenda-sync.<sous-domaine>.workers.dev/oauth/google/callback
     ```
     Exactement ainsi : `https`, sans barre oblique à la fin.
   - **Créer**. Une fenêtre affiche l'**ID client** et le **Code secret du client** : copiez-les tout de suite. Google n'affiche le code secret qu'à la création ; en cas de perte, ouvrez le client et ajoutez-en un nouveau (*Add secret*).
3. **Accès aux données** : rien à ajouter. Les deux champs d'application déjà déclarés dans ce projet pour l'extension sont exactement ceux que demande le serveur :
   ```
   https://www.googleapis.com/auth/calendar.events
   https://www.googleapis.com/auth/calendar.calendarlist.readonly
   ```
4. Dans le terminal (dossier `server`), comme à l'étape 3 :

   | Commande | Valeur à coller |
   |---|---|
   | `npx wrangler secret put GOOGLE_CLIENT_ID` | l'**ID client** du nouveau client « Application Web » (pas celui de `manifest.json`) |
   | `npx wrangler secret put GOOGLE_CLIENT_SECRET` | son **Code secret du client** |

> Google prévient qu'une modification de ces réglages peut mettre de 5 minutes à quelques heures à s'appliquer. Si l'étape 6 échoue juste après, patientez un peu.

### Étape 5 — Asana : compléter la même application

Sur [app.asana.com/0/my-apps](https://app.asana.com/0/my-apps), ouvrez **l'application de l'extension** (pas de nouvelle application) :

1. Onglet **OAuth** › **Redirect URLs** : ajoutez
   ```
   https://asana-google-agenda-sync.<sous-domaine>.workers.dev/oauth/asana/callback
   ```
   **Gardez** l'URL existante `https://<identifiant-de-l-extension>.chromiumapp.org/`, qui sert à l'extension.
2. **Permission scopes** : gardez les dix portées de l'extension (`users:read`, `workspaces:read`, `projects:read`, `projects:write`, `custom_fields:read`, `custom_fields:write`, `tasks:read`, `tasks:write`, `stories:read`, `stories:write`) et cochez en plus :
   `webhooks:read`, `webhooks:write`, `webhooks:delete`.
   Soit treize portées au total. Ne cochez toujours **pas** « Full permissions ».
3. Enregistrez si la page propose un bouton d'enregistrement.

L'extension continue de demander ses dix portées ; le serveur demande les treize.

### Étape 6 — Brancher l'extension sur le serveur

Dans la popup de l'extension :

1. Dépliez la section **Serveur de synchronisation** (en bas ; mention « non utilisé »).
2. **Adresse du serveur** : `https://asana-google-agenda-sync.<sous-domaine>.workers.dev`
3. **Clé du serveur** : la clé de l'étape 3.
4. Cliquez sur **Utiliser ce serveur** (« Vérification… »). L'extension vérifie l'adresse et la clé, envoie au serveur ses liaisons et réglages existants, puis le serveur prend le relais. La section affiche « actif », avec l'adresse et « état reçu le … ». En cas de problème, un message s'affiche sous le bouton (voir [Dépannage](#dépannage)).
5. Section **Connexions** : les lignes **Google Agenda** et **Asana** montrent maintenant les connexions **du serveur** (« Non connecté au serveur »).
   - **Google Agenda › Connecter** : un onglet s'ouvre sur le serveur, puis sur Google. Choisissez votre compte de l’entreprise, acceptez et **cochez les deux accès** demandés. La page « Google Agenda est connecté au serveur » s'affiche : fermez l'onglet.
   - **Asana › Connecter** : autorisez l'accès sur la page d'Asana. La page « Asana est connecté au serveur » s'affiche : fermez l'onglet.
   - Rouvrez la popup : les deux lignes indiquent « Connecté au serveur ». Le lien de connexion n'est valable que 10 minutes et ne sert qu'une fois : en cas de « Lien de connexion expiré », cliquez de nouveau sur **Connecter**.
6. Ligne **Google sur cet ordinateur** : elle doit indiquer « Connecté » (sinon, cliquez sur **Connecter**). Cette connexion de l'ordinateur reste nécessaire pour la liste « Projet Asana » dans Google Agenda : l'extension y repère le nouvel événement avec cette connexion, puis le serveur crée la tâche. La connexion Asana de l'ordinateur et le champ « Secret client Asana » ne servent plus en mode serveur (le champ est masqué).
7. Rechargez les onglets Google Agenda et Asana (**F5**).

Les listes de la popup (projets, agendas proposés, encadré « Créer le champ « Agenda » », bouton **Actualiser**) agissent désormais sur le serveur.

**Vérification** :
1. Après quelques minutes, rouvrez la popup : la section du serveur doit afficher « notifications instantanées : Asana N/N » (et « Google N/N » dès qu'un événement est lié), voir [Mise en route des notifications](#ce-que-fait-le-serveur).
2. Fermez Chrome, puis changez depuis votre téléphone l'échéance d'une tâche liée dans un projet coché. L'événement Google doit se déplacer en quelques secondes, ou en une à deux minutes si les notifications d'Asana ne sont pas encore actives.

**Autres ordinateurs** : sur chacun, refaites seulement les points 1 à 4 (même adresse, même clé), puis vérifiez la ligne « Google sur cet ordinateur » et rechargez les onglets. Les connexions Google et Asana du serveur sont communes : inutile de les refaire.

---

## Mettre à jour le serveur

Quand vous installez une nouvelle version de l'extension, mettez aussi le serveur à jour : il reprend le moteur de l'extension au moment du déploiement.

1. Remplacez les fichiers de l'extension comme d'habitude (voir le [mode d’emploi de l’extension](../docs/GUIDE.md#mettre-à-jour-lextension)).
2. [Ouvrez un terminal dans le dossier `server`](#ouvrir-un-terminal-dans-le-dossier-server), puis :
   ```
   npm install
   npx wrangler deploy
   ```

Les liaisons, réglages et connexions du serveur sont conservés : ils sont stockés chez Cloudflare, pas dans les fichiers. Les secrets aussi.

## Consulter le journal du serveur

```
npx wrangler tail
```

Le terminal affiche `Connected to asana-google-agenda-sync, waiting for logs...`, puis chaque requête, chaque passage planifié et les erreurs, en direct. **Ctrl+C** pour arrêter.

Les erreurs du serveur apparaissent aussi dans la popup, dans « Dernières erreurs », avec la mention « (serveur) ».

## Revenir au mode sans serveur

Popup › **Serveur de synchronisation** › **Ne plus utiliser le serveur**, puis confirmez.

- Le serveur est **mis en pause** : il ne fait plus ses passages planifiés, mais garde ses données et ses connexions. Cet ordinateur reprend la synchronisation lui-même (mode rapide compris).
- Sur cet ordinateur, les connexions **Google Agenda** et **Asana** de l'extension doivent indiquer « Connecté ». Sinon, reconnectez-les comme au premier jour (avec le secret client Asana).
- **La pause vaut pour tous les ordinateurs.** Sur un autre ordinateur resté en mode serveur, la popup affiche « en pause » dans la section du serveur et rien n'y est plus synchronisé. Gardez tous vos ordinateurs dans le même mode : soit tous avec le serveur, soit tous sans. Sinon, deux synchronisations tourneraient en même temps, avec un risque de doublons.
- **Reprendre le serveur plus tard** : sur chaque ordinateur, saisissez de nouveau l'adresse et la clé, puis cliquez sur **Utiliser ce serveur**. La pause est levée et les liaisons de l'ordinateur sont renvoyées au serveur. Sur un ordinateur resté en mode serveur, la section affiche un bouton **Reprendre** : il lève la pause, à condition qu'aucun ordinateur ne synchronise plus lui-même (une confirmation le rappelle).
- Les liaisons et réglages du serveur sont **recopiés sur cet ordinateur** au moment de la pause (y compris les séries récurrentes liées et les travaux en attente) : l'ordinateur continue avec les mêmes liaisons, sans doublon. Si cette copie échoue (serveur injoignable), un message dans « Dernières erreurs » explique comment la refaire : réutilisez le serveur, puis cliquez de nouveau sur **Ne plus utiliser le serveur**.

**Arrêter définitivement le serveur** : avant **Ne plus utiliser le serveur**, cliquez sur **Déconnecter** pour Google Agenda et pour Asana (connexions du serveur) : le serveur rend ses accès et efface ses jetons. Vous pouvez ensuite supprimer le Worker `asana-google-agenda-sync` dans le tableau de bord Cloudflare (Workers & Pages).

---

## Limites de l'offre gratuite

| Limite de l'offre gratuite de Cloudflare | Ce que fait le serveur |
|---|---|
| 50 appels vers l'extérieur (Asana, Google) par traitement | Il travaille par lots d'environ 45 appels et enchaîne la suite 2 secondes plus tard. Une première synchronisation de nombreux projets peut demander plusieurs lots. |
| 100 000 requêtes par jour pour le Worker, et autant pour le Durable Object (alarmes comprises) | Il en consomme quelques milliers par jour : 1 440 passages planifiés, environ une requête par minute et par ordinateur où Chrome est ouvert (copie de l'état pour la popup), et vos actions. |
| Durable Objects : stockage SQLite uniquement, 5 Go au total, 100 000 lignes écrites par jour | C'est le stockage qu'utilise le serveur (migration `new_sqlite_classes`) ; ses données pèsent très peu. |
| 5 déclencheurs planifiés par compte | Il en utilise un (chaque minute). |

Au-delà d'une limite quotidienne, les requêtes échouent jusqu'à minuit UTC (la popup indique alors « injoignable ») ; la synchronisation reprend d'elle-même ensuite.

Sources : [limites de Cloudflare Workers](https://developers.cloudflare.com/workers/platform/limits/), [offre gratuite des Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/).

---

## Sécurité et données

- **Les secrets restent chez Cloudflare** : `API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ASANA_CLIENT_ID` et `ASANA_CLIENT_SECRET` sont des secrets chiffrés de votre compte Cloudflare. Ils ne figurent dans aucun fichier : ni dans le dépôt, ni dans le zip de l'extension. `wrangler.toml` ne contient aucun secret.
- **La clé du serveur** n'existe qu'à deux endroits : le secret `API_KEY` chez Cloudflare et le stockage local de l'extension sur chaque ordinateur (`chrome.storage.local`, en clair, comme le secret Asana). L'extension l'envoie avec chaque requête, toujours en HTTPS. Sans la bonne clé, le serveur répond « Clé du serveur refusée. ». Une clé de moins de 16 caractères est refusée. Traitez-la comme un mot de passe : avec l'adresse et la clé, on peut piloter votre synchronisation.
- **Ce que garde le serveur**, dans le stockage du Durable Object de votre compte Cloudflare : ses accès durables à Google et à Asana (jetons), les liaisons, les réglages, la liste des projets et des agendas, et les 20 dernières erreurs. Les jetons ne sont jamais renvoyés à l'extension : la popup ne reçoit que l'état (connexions, listes, liaisons, erreurs).
- **Connexions du serveur** : chaque lien de connexion est à usage unique et valable 10 minutes, et seule l'extension peut l'obtenir (avec la clé). Les échanges avec Google et Asana sont protégés (paramètre d'état valable 15 minutes, PKCE), et les deux services n'acceptent que les adresses de retour déclarées aux étapes 4 et 5.
- Les adresses internes du serveur ne sont pas accessibles de l'extérieur. L'API n'accepte les appels venant d'un navigateur que depuis une extension Chrome, et toujours avec la clé.
- **Notifications instantanées** : les adresses `/webhooks/asana` et `/webhooks/google` sont publiques (Asana et Google doivent pouvoir les joindre), mais n'acceptent que des messages vérifiés. Asana : signature HMAC-SHA256 avec un secret propre à chaque abonnement, reçu à sa création. Google : jeton aléatoire propre à chaque canal. Une notification ne transporte aucune donnée utilisée telle quelle : elle indique seulement quel projet ou quel agenda relire, avec les accès du serveur. Les abonnements sont ceux du serveur ; les retirer (projet décoché, déconnexion) ne supprime aucune tâche ni aucun événement.
- **Aucune donnée dans le dépôt** : `.gitignore` exclut `node_modules/`, `.wrangler/`, `server/dist/` (moteur assemblé) et `.dev.vars` (secrets locaux de test).
- **Retirer les accès du serveur** : en mode serveur, popup › **Déconnecter** sur Google Agenda ou Asana. En secours : [myaccount.google.com/connections](https://myaccount.google.com/connections) pour Google, et Asana › Paramètres › Applications.
- **Changer la clé** (si quelqu'un d'autre a pu la voir) :
  1. générez une nouvelle clé ([étape 3](#étape-3--clé-du-serveur-et-secrets-asana)) ;
  2. `npx wrangler secret put API_KEY`, puis collez la nouvelle clé ;
  3. sur chaque ordinateur : **Ne plus utiliser le serveur** (le message « Mise en pause du serveur impossible… » qui apparaît alors est normal, car l'ancienne clé est refusée), puis saisissez la nouvelle clé et cliquez sur **Utiliser ce serveur**.

---

## Dépannage

| Symptôme | Que faire |
|---|---|
| PowerShell : « … `npx.ps1` … l'exécution de scripts est désactivée sur ce système » | Tapez `npx.cmd` et `npm.cmd` au lieu de `npx` et `npm`. |
| « 'npx' n'est pas reconnu… » / « command not found: npx » | Node.js n'est pas installé, ou le terminal a été ouvert avant son installation : installez Node.js LTS, puis rouvrez le terminal. |
| `npx wrangler deploy` : erreur sur le sous-domaine `workers.dev` | Relancez la commande et répondez `y` à `Would you like to register a workers.dev subdomain now?`, puis choisissez un nom. |
| `npx wrangler deploy` : erreur `ENOENT` sur `background/…` | Le dossier `server` doit rester dans le dossier de l'extension, à côté de `background`. |
| « Clé du serveur refusée. » (sous le bouton, ou dans la section du serveur) | La clé saisie ne correspond pas au secret `API_KEY`, ou ce secret n'a jamais été enregistré. Relancez `npx wrangler secret put API_KEY` avec votre clé, puis saisissez-la de nouveau dans la popup. |
| « Clé du serveur trop courte (16 caractères au moins). » | La clé a été mal collée : recollez-la en entier (64 caractères). |
| « L'adresse du serveur doit commencer par https:// » | Recopiez l'adresse complète affichée par `npx wrangler deploy`. |
| « Serveur injoignable : … » ou section du serveur « injoignable » | Adresse erronée, adresse `workers.dev` toute neuve (patientez quelques minutes) ou pas d'Internet. Test : `https://asana-google-agenda-sync.<sous-domaine>.workers.dev/api/state` doit afficher « Clé du serveur refusée. ». |
| Page « Serveur incomplet » ou, dans la popup, « GOOGLE_CLIENT_ID ou GOOGLE_CLIENT_SECRET manquant sur le serveur. » (ou ASANA_…) | Enregistrez le secret manquant avec `npx wrangler secret put NOM`, en respectant le nom exact (majuscules). |
| Google : « Erreur 400 : redirect_uri_mismatch » | L'URI `https://asana-google-agenda-sync.<sous-domaine>.workers.dev/oauth/google/callback` doit être déclarée, exactement, dans le client « Application Web » dont l'ID est dans `GOOGLE_CLIENT_ID` (pas dans le client de l'extension). Google peut mettre plusieurs minutes à prendre en compte un nouvel URI. |
| Google : « Erreur 401 : invalid_client », ou page « Connexion impossible » avec « échange de jeton Google refusé (401) » | `GOOGLE_CLIENT_ID` ou `GOOGLE_CLIENT_SECRET` est faux ou inversé : relancez les deux `secret put` de l'étape 4. |
| Google : « Accès bloqué » ou « access_denied » | Audience Externe en mode Test et compte absent des utilisateurs test : passez en « Interne » ou « En production » ([étape 4](#étape-4--google-cloud--client--application-web--pour-le-serveur)). Si le message parle de l'administrateur, l'accès est bloqué par la console d'administration Google Workspace. |
| « autorisations incomplètes, cochez tous les accès demandés » | Recommencez **Connecter** et cochez les deux accès. |
| « Google n'a pas fourni d'accès durable » | Retirez l'accès de l'application sur [myaccount.google.com/connections](https://myaccount.google.com/connections), puis recommencez **Connecter**. |
| Après environ 7 jours, Google « Non connecté au serveur » et l'erreur « accès Google révoqué ou expiré : reconnectez Google Agenda sur le serveur. » | L'application Google est encore en mode « Test » : passez en « Interne » ou « En production » ([étape 4](#étape-4--google-cloud--client--application-web--pour-le-serveur)), puis **Connecter** de nouveau. |
| Asana : « forbidden_scopes » ou « Your app is not allowed to request user authorization for '…' scopes » | Ajoutez `webhooks:read`, `webhooks:write` et `webhooks:delete` dans l'application Asana, avec « Full permissions » décoché ([étape 5](#étape-5--asana--compléter-la-même-application)). |
| Asana : erreur sur `redirect_uri` | Ajoutez l'URL `https://asana-google-agenda-sync.<sous-domaine>.workers.dev/oauth/asana/callback` dans l'application Asana ([étape 5](#étape-5--asana--compléter-la-même-application)). |
| « Échec de l'échange de jeton Asana (401) … Vérifiez le secret ASANA_CLIENT_SECRET du serveur. » | `ASANA_CLIENT_ID` ou `ASANA_CLIENT_SECRET` est faux : relancez les `secret put` de l'étape 3. Sur le serveur, le secret utilisé est `ASANA_CLIENT_SECRET`, pas celui de la popup. |
| « Session Asana expirée, reconnectez Asana. » | Popup › Asana › **Connecter** (connexion du serveur). |
| Page « Lien de connexion expiré » ou « Connexion refusée » | Le lien est à usage unique (10 minutes ; 15 minutes pour revenir de Google ou d'Asana) : recommencez depuis la popup avec **Connecter**. |
| Page « Connexion annulée » | Vous avez refusé l'accès, ou le service a répondu par l'erreur affichée : recommencez **Connecter**. |
| Section du serveur « en pause » | Un ordinateur a cliqué sur **Ne plus utiliser le serveur** : voir [Revenir au mode sans serveur](#revenir-au-mode-sans-serveur). Si plus aucun ordinateur ne synchronise lui-même, cliquez sur **Reprendre**. |
| « Serveur en pause : un ordinateur synchronise lui-même… » (sous une liste, ou dans « Dernières erreurs ») | Même cause : en pause, le serveur refuse les actions qui le feraient synchroniser. |
| Rien ne se synchronise | Vérifiez dans la popup : section du serveur (« actif », sans « en pause »), Google Agenda et Asana « Connecté au serveur », « Dernières erreurs » (mention « (serveur) »). Puis `npx wrangler tail`. |
| « notifications instantanées » reste en dessous de N/N (par exemple « Asana 4/5 ») | Lisez « Dernières erreurs » : « Notifications instantanées : Abonnement impossible (projet Asana « … ») : … ». Un projet dont votre compte ne peut pas suivre les changements (accès refusé) n'aura pas de webhook. Ce service reste synchronisé par la relecture de chaque minute. Nouvel essai automatique après 5 minutes, puis de plus en plus espacé (6 heures au plus). |
| Pas de ligne « notifications instantanées » dans la popup | Normal tant qu'aucun projet n'est coché et qu'aucun événement n'est lié, quand le serveur est en pause ou injoignable, ou dans la minute qui suit **Utiliser ce serveur**. |

---

## Contenu du dossier server

```
wrangler.toml   Configuration Cloudflare : nom du serveur, Durable Object, passage chaque minute (aucun secret)
package.json    Version fixée de Wrangler (npm install)
build.mjs       Assemble le moteur de l'extension (background/*.js) dans dist/engine.js ; lancé par wrangler deploy
src/index.js    Point d'entrée : relaie les requêtes au Durable Object et déclenche le passage de chaque minute
src/hub.js      Durable Object unique (SyncHub) : synchronisation, API de l'extension, pause
src/oauth.js    Connexion Google et Asana du serveur (pages /oauth/…)
src/webhooks.js Notifications instantanées : abonnements Asana (webhooks) et Google (canaux), vérification, renouvellement
src/shim.js     Équivalents, sur le serveur, des fonctions de Chrome utilisées par le moteur
dist/engine.js  Moteur assemblé (fichier généré, non enregistré dans le dépôt)
```

Adresses du serveur :

| Adresse | Rôle |
|---|---|
| `/api/state`, `/api/action` | API de l'extension (clé obligatoire) |
| `/oauth/google/start`, `/oauth/google/callback` | Connexion Google du serveur |
| `/oauth/asana/start`, `/oauth/asana/callback` | Connexion Asana du serveur |
| `/webhooks/asana`, `/webhooks/google` | Notifications instantanées d'Asana et de Google (messages vérifiés, voir [Sécurité](#sécurité-et-données)) |
