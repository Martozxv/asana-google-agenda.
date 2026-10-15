// Équivalent, sur le serveur, des API chrome.* utilisées par le moteur de
// l'extension (background/*.js, assemblé tel quel par build.mjs) :
// - chrome.storage.local : stockage du Durable Object ;
// - chrome.storage.session : mémoire du Durable Object ;
// - chrome.identity.getAuthToken : jeton Google obtenu avec le jeton de
//   rafraîchissement du serveur ;
// - fetch : compté, pour rester sous la limite d'appels par traitement de
//   l'offre gratuite de Cloudflare.

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
];

const LOCAL_PREFIX = 'local:';
const GOOGLE_AUTH_KEY = 'server:googleAuth';

const state = {
  storage: null,
  env: {},
  session: new Map(),
  budget: { used: 0, limit: Infinity },
  onContinuation: null,
};

export function bindHub(storage, env, { onContinuation } = {}) {
  state.storage = storage;
  state.env = env;
  state.onContinuation = onContinuation || null;
  globalThis.EXTENSION_CONFIG = { ASANA_CLIENT_ID: env.ASANA_CLIENT_ID };
}

// --- Limite d'appels par traitement ------------------------------------------

export function resetBudget(limit) {
  state.budget.used = 0;
  state.budget.limit = limit;
}

export function budgetUsed() {
  return state.budget.used;
}

globalThis.syncBudgetLeft = () => state.budget.limit - state.budget.used;
globalThis.requestSyncContinuation = () => state.onContinuation?.();

// Remplace fetch dans le moteur : chaque appel compte.
export function fetch(...args) {
  state.budget.used++;
  return globalThis.fetch(...args);
}

// --- chrome.storage ---------------------------------------------------------------

function keyList(keys) {
  return typeof keys === 'string' ? [keys] : [...keys];
}

const local = {
  async get(keys) {
    const list = keyList(keys);
    const result = {};
    // Secret client Asana : variable secrète du serveur, jamais stockée.
    const stored = list.filter((key) => key !== 'asanaClientSecret');
    if (stored.length) {
      const values = await state.storage.get(stored.map((key) => LOCAL_PREFIX + key));
      for (const key of stored) {
        const value = values.get(LOCAL_PREFIX + key);
        if (value !== undefined) result[key] = value;
      }
    }
    if (list.includes('asanaClientSecret') && state.env.ASANA_CLIENT_SECRET) {
      result.asanaClientSecret = state.env.ASANA_CLIENT_SECRET;
    }
    return result;
  },
  async set(items) {
    const entries = Object.entries(items).filter(([key]) => key !== 'asanaClientSecret');
    if (entries.length) await state.storage.put(Object.fromEntries(entries.map(([key, value]) => [LOCAL_PREFIX + key, value])));
  },
  async remove(keys) {
    await state.storage.delete(keyList(keys).map((key) => LOCAL_PREFIX + key));
  },
};

const session = {
  async get(keys) {
    const result = {};
    for (const key of keyList(keys)) if (state.session.has(key)) result[key] = structuredClone(state.session.get(key));
    return result;
  },
  async set(items) {
    for (const [key, value] of Object.entries(items)) state.session.set(key, structuredClone(value));
  },
  async remove(keys) {
    for (const key of keyList(keys)) state.session.delete(key);
  },
};

// --- Jeton Google du serveur --------------------------------------------------------

export async function saveGoogleAuth(auth) {
  await state.storage.put(GOOGLE_AUTH_KEY, auth);
}

export async function clearGoogleAuth() {
  const auth = await state.storage.get(GOOGLE_AUTH_KEY);
  await state.storage.delete(GOOGLE_AUTH_KEY);
  return auth;
}

async function googleAccessToken() {
  const auth = await state.storage.get(GOOGLE_AUTH_KEY);
  if (!auth?.refreshToken) throw new Error('Google Agenda n’est pas connecté au serveur.');
  if (auth.accessToken && Date.now() < auth.expiresAt) return auth.accessToken;

  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: auth.refreshToken,
      client_id: state.env.GOOGLE_CLIENT_ID,
      client_secret: state.env.GOOGLE_CLIENT_SECRET,
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    if (data?.error === 'invalid_grant') {
      await state.storage.delete(GOOGLE_AUTH_KEY);
      await local.set({ googleConnected: false });
      throw new Error('accès Google révoqué ou expiré : reconnectez Google Agenda sur le serveur.');
    }
    throw new Error(`${response.status} ${data?.error_description || data?.error || ''}`.trim());
  }
  const updated = { ...auth, accessToken: data.access_token, expiresAt: Date.now() + ((data.expires_in || 3600) - 60) * 1000 };
  await state.storage.put(GOOGLE_AUTH_KEY, updated);
  return updated.accessToken;
}

// --- chrome.* -----------------------------------------------------------------------

export const chrome = {
  storage: { local, session },
  identity: {
    async getAuthToken() {
      return { token: await googleAccessToken() };
    },
    async removeCachedAuthToken({ token }) {
      const auth = await state.storage.get(GOOGLE_AUTH_KEY);
      if (auth?.accessToken === token) await state.storage.put(GOOGLE_AUTH_KEY, { ...auth, accessToken: null, expiresAt: 0 });
    },
    async clearAllCachedAuthTokens() {},
    getRedirectURL() {
      return '';
    },
  },
  runtime: {
    id: 'serveur',
    getManifest() {
      return { oauth2: { client_id: state.env.GOOGLE_CLIENT_ID, scopes: GOOGLE_SCOPES } };
    },
  },
};

export function configProblems() {
  return {
    google: state.env.GOOGLE_CLIENT_ID && state.env.GOOGLE_CLIENT_SECRET ? null : 'GOOGLE_CLIENT_ID ou GOOGLE_CLIENT_SECRET manquant sur le serveur.',
    asana: state.env.ASANA_CLIENT_ID && state.env.ASANA_CLIENT_SECRET ? null : 'ASANA_CLIENT_ID ou ASANA_CLIENT_SECRET manquant sur le serveur.',
  };
}
