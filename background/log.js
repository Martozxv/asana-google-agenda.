// Journal des dernières erreurs, affiché dans la popup.

const MAX_LOGGED_ERRORS = 20;
// Erreur identique déjà en tête depuis moins de 10 minutes : rien n'est
// réécrit (une erreur répétée à chaque passage réécrirait le stockage chaque
// minute, voire toutes les 5 s). Son heure avance donc par pas de 10 minutes.
const REPEATED_ERROR_REWRITE_MS = 10 * 60 * 1000;

// Les écritures sont enchaînées pour ne pas perdre d'entrée quand plusieurs
// erreurs arrivent en même temps (lecture-modification-écriture du stockage).
let logQueue = Promise.resolve();

function logError(source, error) {
  const message = error instanceof Error ? error.message : String(error);
  console.warn(`[${source}]`, error);
  logQueue = logQueue
    .then(async () => {
      const { errors = [] } = await chrome.storage.local.get('errors');
      const first = errors[0];
      if (first?.source === source && first.message === message
        && Date.now() - Date.parse(first.at) < REPEATED_ERROR_REWRITE_MS) return;
      // Une erreur qui se répète à chaque cycle remonte en tête au lieu de
      // remplir la liste.
      const others = errors.filter((entry) => entry.source !== source || entry.message !== message);
      others.unshift({ at: new Date().toISOString(), source, message });
      await chrome.storage.local.set({ errors: others.slice(0, MAX_LOGGED_ERRORS) });
    })
    .catch((storageError) => console.warn('[Journal]', storageError));
  return logQueue;
}
