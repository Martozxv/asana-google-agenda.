// Outils communs aux scripts des pages (content.js pour Google Agenda,
// asana.js pour Asana), chargé avant eux (manifest.json).

function extensionAlive() {
  return Boolean(chrome.runtime?.id);
}

async function send(type, payload = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...payload });
  if (!response?.ok) throw new Error(response?.error || 'Erreur inconnue.');
  return response.result;
}

// Chaque message n'est journalisé (popup) qu'une fois par page.
const reportedErrors = new Set();

function reportError(message) {
  if (reportedErrors.has(message) || !extensionAlive()) return;
  reportedErrors.add(message);
  console.warn('[Asana ↔ Google Agenda]', message);
  send('reportInjectionError', { message }).catch(() => {});
}

function commonAncestor(a, b) {
  const ancestors = new Set();
  for (let node = a; node; node = node.parentElement) ancestors.add(node);
  for (let node = b; node; node = node.parentElement) if (ancestors.has(node)) return node;
  return null;
}

function childContaining(ancestor, node) {
  while (node && node.parentElement !== ancestor) node = node.parentElement;
  return node;
}
