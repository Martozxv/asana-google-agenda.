# Asana ↔ Google Agenda

Une extension Chrome qui relie **Google Agenda** et **Asana** dans les deux sens : vos rendez-vous deviennent des tâches, vos tâches deviennent des rendez-vous, et les dates restent synchronisées. Un serveur facultatif, hébergé sur votre propre compte Cloudflare (offre gratuite), continue la synchronisation même quand Chrome est fermé.

<p align="center">
  <a href="motion-design/asana-google-agenda.mp4">
    <img src="docs/apercu.webp" alt="Aperçu : un événement créé dans Google Agenda avec un projet Asana devient une tâche Asana" width="860">
  </a>
  <br>
  <sub>Aperçu animé. <a href="motion-design/asana-google-agenda.mp4">Voir la vidéo complète (1 min, avec voix off)</a>.</sub>
</p>

## Ce que fait l'extension

**De Google Agenda vers Asana**
- Une liste **« Projet Asana »**, avec recherche, apparaît quand vous créez un événement (par défaut : « Aucun – ne pas créer de tâche »). Une fois un projet choisi : **Section**, **Sous-tâche de**, **Responsable**, **Durée estimée** (préremplie avec la durée du rendez-vous) et **L&M Priorité**. Ces champs sont masqués pour Absent du bureau, Besoin de concentration et Emplacement de travail, et suivent le passage à « Autres options ».
- La tâche est créée avec le titre, le début, l'échéance (= fin de l'événement), l'agenda, la durée et la description de l'événement ; un message « Tâche créée » avec un lien s'affiche dans la page. Une sous-tâche est aussi ajoutée au projet, pour porter ses colonnes.
- En rouvrant un événement lié : « Tâche liée » avec un lien vers Asana, et, dans la fenêtre de détail (un clic sur l'événement), un bouton **« Marquer terminée »**.
- Pour un événement déjà lié, la même liste, dans la fenêtre de détail ou la page de modification, **déplace la tâche** vers un autre projet, une autre section ou une autre tâche parente.

**D'Asana vers Google Agenda**
- Une colonne **« Agenda »** dans vos projets Asana, ou la liste « Agenda Google » dans le panneau d'une tâche : choisissez un agenda, et l'événement est créé, à condition que l'échéance ait une heure. Il finit à l'échéance et commence à la date de début, sinon à l'échéance moins « Durée estimé », sinon une heure avant (fuseau America/Toronto).
- Titre « Projet – Tâche », description avec lien vers Asana, responsable, durée et priorité ; la couleur de l'événement n'est jamais changée.
- Changer d'agenda déplace l'événement. Renommer la tâche, modifier sa description ou la marquer comme terminée met l'événement à jour.

**Dans les deux sens**
- Début, fin et durée changés d'un côté sont reportés de l'autre (glisser l'événement garde la durée, l'allonger change l'échéance et « Durée estimé »).
- Un événement supprimé dans Google retire les dates, l'agenda et la ligne `GCAL-ID` de la tâche, qui reste en place avec un commentaire.
- Une tâche (ou sous-tâche) supprimée dans Asana supprime son événement lié (corbeille de Google ; pour une série, seulement l'occurrence liée).
- Les événements récurrents sont liés occurrence par occurrence.

**Garanties**
- **Aucune tâche n'est jamais supprimée.** Un événement n'est supprimé que si sa tâche liée a été supprimée dans Asana (constaté deux fois, à au moins 2 minutes d'intervalle ; jamais sur un accès refusé ou une panne), ou avec la case de la popup « Retirer l'événement de l'agenda quand l'heure ou l'agenda est retiré dans Asana » (désactivée par défaut).
- **Liaison par identifiant, jamais par titre.** La ligne `GCAL-ID` dans la tâche et l'identifiant de tâche caché dans l'événement relient les deux.
- Aucun élément non lié n'est modifié, en dehors de la création demandée.

## Comment ça marche

```mermaid
flowchart LR
  subgraph Navigateur["Chrome (Mac, PC…)"]
    GA["Pages Google Agenda<br/>liste « Projet Asana »"]
    AS["Pages Asana<br/>liste « Agenda Google »"]
    SW["Service worker<br/>moteur de synchronisation"]
    GA --> SW
    AS --> SW
  end
  SW <--> GAPI[("API Google Agenda")]
  SW <--> AAPI[("API Asana")]
  SRV["Serveur facultatif<br/>Cloudflare Workers"] <-.-> GAPI
  SRV <-.-> AAPI
  SW -.->|mode serveur| SRV
```

- **Sans serveur**, l'extension synchronise toutes les 5 secondes quand vous utilisez l'ordinateur, et toutes les minutes sinon. Il faut que Chrome soit ouvert.
- **Avec le serveur**, le même moteur tourne sur Cloudflare. Il reçoit les notifications d'Asana et de Google et réagit en quelques secondes, même ordinateur éteint, y compris pour des changements faits depuis un téléphone. Tous vos ordinateurs partagent alors les mêmes liaisons, sans doublon.

## Installation rapide

En vidéo (1 min, avec voix off) : [motion-design/installation.mp4](motion-design/installation.mp4), version légère : [installation-leger.mp4](motion-design/installation-leger.mp4).

1. Téléchargez le zip de la dernière version, [asana-google-agenda-1.9.11.zip](https://github.com/Bomboclqte/asana-google-agenda./releases/download/v1.9.11/asana-google-agenda-1.9.11.zip) (voir la [page de la release](https://github.com/Bomboclqte/asana-google-agenda./releases/tag/v1.9.11)), décompressez-le et placez le dossier à son emplacement définitif.
2. Dans `chrome://extensions`, activez le **Mode développeur**, puis cliquez sur **Charger l'extension non empaquetée** et choisissez le dossier.
3. Copiez `config.example.js` en `config.js` (déjà fait dans le zip de la release).
4. Créez les identifiants de connexion Google (Google Cloud) et Asana (Asana Developer Console), puis connectez les deux comptes dans la popup de l'extension.

Toutes les étapes, pour Windows comme pour macOS, sont dans le **[mode d'emploi](docs/GUIDE.md)**.

**Serveur facultatif** : le **[guide du serveur](server/README.md)** explique le déploiement sur Cloudflare avec Wrangler, en une vingtaine de minutes.

## Prérequis

- Google Chrome. Les autres navigateurs Chromium ne sont pas pris en charge, car la connexion Google passe par `chrome.identity`.
- Un compte Asana avec un forfait payant, pour les champs personnalisés.
- Pour le serveur : un compte Cloudflare gratuit et Node.js 22 ou plus récent.

## Sécurité

- **Aucun secret dans ce dépôt.** Les ID clients présents dans `manifest.json` et `config.example.js` sont publics par nature. `config.js` est ignoré par Git.
- Le secret client Asana se saisit dans la popup et reste dans le stockage local de Chrome. Sur le serveur, tous les secrets sont des secrets Cloudflare, enregistrés avec `wrangler secret put`, et n'apparaissent dans aucun fichier.
- Permissions limitées au nécessaire : `identity`, `storage`, `alarms`, `idle`, plus l'accès aux seules adresses Google Agenda et Asana utilisées.

Détails : [sécurité et données](docs/GUIDE.md#sécurité-et-données) et [sécurité du serveur](server/README.md#sécurité-et-données).

## Contenu du dépôt

| Dossier | Contenu |
|---|---|
| `background/`, `background.js` | Moteur de synchronisation (service worker) |
| `content/` | Listes ajoutées aux pages Google Agenda et Asana |
| `popup/` | Popup : connexions, projets, agendas, serveur, erreurs |
| `server/` | Serveur de synchronisation facultatif (Cloudflare Workers et Durable Object) |
| `docs/` | Mode d'emploi complet, plan de test et suivi des demandes de la 1.9 |
| `motion-design/` | Animation de présentation (page HTML et vidéo MP4) |

JavaScript pur, sans framework ni étape de build. Interface en français.

## Limites

Les principales :
- Les listes ajoutées aux pages dépendent de l'interface de Google Agenda et d'Asana. Une refonte de ces sites peut les faire disparaître : l'erreur s'affiche alors dans la popup, sans jamais bloquer la page.
- Les sections d'un projet sont déduites de ses tâches ouvertes : une section vide n'est pas proposée.

La liste complète est dans le [mode d'emploi](docs/GUIDE.md#limites-connues).

## Version 1.9

- **[Plan de test](docs/PLAN-DE-TEST.md)** : à suivre sur un agenda et un projet de test avant de l'utiliser pour vrai (le serveur, s'il est utilisé, doit être redéployé).
- **[Suivi des demandes](docs/SUIVI-DEMANDES-1.9.md)** : ce qui est fait, reporté ou à faire de votre côté.
