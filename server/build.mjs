// Assemble le moteur de l'extension (background/*.js, scripts classiques) en
// un module ES pour le serveur : dist/engine.js. Lancé automatiquement par
// Wrangler avant chaque déploiement (wrangler.toml, [build]).
//   node build.mjs

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

// Ordre de chargement identique à importScripts() dans background.js.
const ENGINE_FILES = [
  'log', 'fields', 'google', 'asana', 'cache', 'agenda-field', 'calendar-tasks', 'task-events', 'asana-page', 'sync', 'actions',
];

// Fonctions du moteur utilisées par le serveur (server/src/*.js).
const EXPORTS = [
  'ASANA_SCOPES', 'asanaRequest', 'asanaTokenRequest', 'disconnectAsana', 'getEventOrNull', 'googleRequest',
  'logError', 'markAllCalendarsDirty', 'markCalendarDirty', 'markProjectHot', 'markTaskSuspect', 'parseGcalId', 'pkceChallenge',
  'randomUrlSafeString',
  'refreshAll', 'refreshCache', 'runSyncCycle', 'saveAsanaTokens', 'sharedActions', 'syncAgendaFields', 'withPairsLock',
];

const parts = [
  '// Fichier généré par server/build.mjs à partir de background/*.js : ne pas modifier.',
  "import { chrome, configProblems, fetch } from '../src/shim.js';",
  // Dans le moteur, self désigne l'espace global (comme dans le service worker).
  'const self = globalThis;',
  ...ENGINE_FILES.map((name) => `// ----- background/${name}.js -----\n${readFileSync(join(here, '..', 'background', `${name}.js`), 'utf8')}`),
  `export { ${EXPORTS.join(', ')} };`,
];

mkdirSync(join(here, 'dist'), { recursive: true });
writeFileSync(join(here, 'dist', 'engine.js'), `${parts.join('\n\n')}\n`);
console.log('dist/engine.js assemblé.');
