// Authentification Google (chrome.identity.getAuthToken) et appels à
// l'API Google Calendar v3.

const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

async function isGoogleConnected() {
  const { googleConnected } = await chrome.storage.local.get('googleConnected');
  return googleConnected === true;
}

async function getGoogleToken() {
  if (!(await isGoogleConnected())) {
    throw new Error('Google Agenda n’est pas connecté.');
  }
  try {
    const { token } = await chrome.identity.getAuthToken({ interactive: false });
    if (!token) throw new Error('aucun jeton reçu');
    return token;
  } catch (error) {
    // Accès retiré depuis le compte Google : on repasse à l'état « non connecté ».
    if (/not granted or revoked/i.test(error.message)) {
      await chrome.storage.local.set({ googleConnected: false });
      await chrome.storage.local.remove(['googleAccount', 'googleCalendars']);
      throw new Error('Accès Google Agenda révoqué : reconnectez Google Agenda.');
    }
    throw new Error(`Jeton Google indisponible : ${error.message}`);
  }
}

async function connectGoogle() {
  const problem = configProblems().google;
  if (problem) throw new Error(problem);

  const { token, grantedScopes } = await chrome.identity.getAuthToken({ interactive: true });
  if (!token) throw new Error('Connexion Google annulée.');

  // L'écran de consentement Google permet de décocher certains accès.
  const required = chrome.runtime.getManifest().oauth2.scopes;
  const missing = grantedScopes ? required.filter((scope) => !grantedScopes.includes(scope)) : [];
  if (missing.length) {
    await chrome.identity.removeCachedAuthToken({ token });
    throw new Error(`Autorisations Google incomplètes, cochez tous les accès demandés (manquant : ${missing.join(', ')}).`);
  }

  await chrome.storage.local.set({ googleConnected: true });
  // L'ID de l'agenda principal est l'adresse du compte.
  const primary = await googleRequest('GET', '/users/me/calendarList/primary');
  await chrome.storage.local.set({ googleAccount: { email: primary.id } });
}

async function disconnectGoogle() {
  await chrome.storage.local.set({ googleConnected: false });
  await chrome.storage.local.remove(['googleAccount', 'googleCalendars']);

  let token = null;
  try {
    ({ token } = await chrome.identity.getAuthToken({ interactive: false }));
  } catch (error) {
    // Aucun jeton en cache : rien à révoquer.
  }
  if (token) {
    await chrome.identity.removeCachedAuthToken({ token });
    const response = await fetch(GOOGLE_REVOKE_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token }),
    }).catch((error) => ({ ok: false, statusText: error.message }));
    if (!response.ok) {
      await logError('Google', `Révocation du jeton Google refusée (${response.statusText}). Retirez l’accès depuis votre compte Google si besoin.`);
    }
  }
  await chrome.identity.clearAllCachedAuthTokens();
}

// Nouvelles tentatives espacées pour les erreurs passagères.
const GOOGLE_RETRY_DELAYS_MS = [1000, 2000, 4000];

function isGoogleRateLimit(status, data) {
  const reason = data?.error?.errors?.[0]?.reason;
  return status === 429 || (status === 403 && (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded'));
}

async function googleRequest(method, path, { query, body } = {}) {
  const url = new URL(GOOGLE_CALENDAR_API + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }
  // Une création (POST) coupée en route a peut-être abouti : on ne la rejoue
  // que si Google l'a explicitement refusée (limite de requêtes).
  const replayable = method !== 'POST';
  let retries = 0;
  let tokenRefreshed = false;

  for (;;) {
    const token = await getGoogleToken();
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (networkError) {
      if (replayable && retries < GOOGLE_RETRY_DELAYS_MS.length) {
        await sleep(GOOGLE_RETRY_DELAYS_MS[retries++]);
        continue;
      }
      throw new Error(`Google Agenda injoignable : ${networkError.message}`);
    }

    // Jeton expiré côté serveur : on vide le cache et on réessaie une fois.
    if (response.status === 401 && !tokenRefreshed) {
      tokenRefreshed = true;
      await chrome.identity.removeCachedAuthToken({ token });
      continue;
    }
    if (response.status === 204) return null;

    const data = await response.json().catch(() => null);
    const transient = isGoogleRateLimit(response.status, data) || (replayable && response.status >= 500);
    if (transient && retries < GOOGLE_RETRY_DELAYS_MS.length) {
      await sleep(GOOGLE_RETRY_DELAYS_MS[retries++]);
      continue;
    }
    if (!response.ok) {
      const error = new Error(`Google Agenda ${response.status} : ${data?.error?.message || response.statusText}`);
      // Limite de requêtes (parfois un 403) : passagère, jamais prise pour un refus durable.
      error.status = isGoogleRateLimit(response.status, data) ? 429 : response.status;
      throw error;
    }
    return data;
  }
}

async function googleGetAll(path, query = {}) {
  const items = [];
  let pageToken;
  do {
    const page = await googleRequest('GET', path, { query: { ...query, pageToken } });
    items.push(...(page.items || []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return items;
}
