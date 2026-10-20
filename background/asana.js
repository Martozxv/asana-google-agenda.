// Authentification Asana (OAuth PKCE via chrome.identity.launchWebAuthFlow)
// et appels à l'API REST Asana, avec gestion des réponses 429.
//
// Asana exige le secret client en plus de PKCE. Il est saisi dans la popup,
// conservé uniquement dans chrome.storage.local et envoyé seulement aux
// points d'accès OAuth d'Asana (jamais dans le code ni dans config.js).

const ASANA_API = 'https://app.asana.com/api/1.0';
const ASANA_AUTHORIZE_URL = 'https://app.asana.com/-/oauth_authorize';
const ASANA_TOKEN_URL = 'https://app.asana.com/-/oauth_token';
const ASANA_REVOKE_URL = 'https://app.asana.com/-/oauth_revoke';

// À déclarer à l'identique dans l'Asana Developer Console (onglet OAuth).
const ASANA_SCOPES = [
  'users:read',
  'workspaces:read',
  'projects:read',
  'projects:write',
  'custom_fields:read',
  'custom_fields:write',
  'tasks:read',
  'tasks:write',
  'stories:read',
  'stories:write',
];

// Au-delà de cette attente, le cycle s'arrête et reprend au passage suivant.
const ASANA_MAX_INLINE_WAIT_SECONDS = 20;
const ASANA_MAX_RATE_LIMIT_RETRIES = 3;
// Nouvelles tentatives espacées pour les erreurs passagères (réseau, 5xx).
const ASANA_RETRY_DELAYS_MS = [1000, 2000, 4000];

function asanaClientId() {
  const problem = configProblems().asana;
  if (problem) throw new Error(problem);
  return self.EXTENSION_CONFIG.ASANA_CLIENT_ID;
}

// Sur le serveur (server/src/shim.js), le secret client est la variable
// secrète ASANA_CLIENT_SECRET de Cloudflare, et non la saisie de la popup.
function onSyncServer() {
  return chrome.runtime?.id === 'serveur';
}

async function asanaClientSecret() {
  const { asanaClientSecret: secret } = await chrome.storage.local.get('asanaClientSecret');
  if (!secret) {
    throw new Error(onSyncServer()
      ? 'Secret ASANA_CLIENT_SECRET manquant sur le serveur (npx wrangler secret put ASANA_CLIENT_SECRET).'
      : 'Secret client Asana manquant : collez-le dans la popup avant de vous connecter.');
  }
  return secret;
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomUrlSafeString(byteLength) {
  return base64Url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

async function pkceChallenge(verifier) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectAsana(newClientSecret) {
  const clientId = asanaClientId();
  if (newClientSecret) await chrome.storage.local.set({ asanaClientSecret: newClientSecret });
  const clientSecret = await asanaClientSecret();
  const redirectUri = chrome.identity.getRedirectURL();
  const verifier = randomUrlSafeString(32);
  const state = randomUrlSafeString(16);

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    state,
    code_challenge_method: 'S256',
    code_challenge: await pkceChallenge(verifier),
    scope: ASANA_SCOPES.join(' '),
  });
  // Asana attend des espaces encodés en %20 dans « scope ».
  const authorizeUrl = `${ASANA_AUTHORIZE_URL}?${params.toString().replace(/\+/g, '%20')}`;

  const responseUrl = await chrome.identity.launchWebAuthFlow({ url: authorizeUrl, interactive: true });
  if (!responseUrl) throw new Error('Connexion Asana annulée.');

  const result = new URL(responseUrl).searchParams;
  if (result.get('error')) {
    throw new Error(`Asana a refusé l’autorisation : ${result.get('error_description') || result.get('error')}`);
  }
  if (result.get('state') !== state) {
    throw new Error('Réponse OAuth Asana invalide (paramètre state différent).');
  }
  const code = result.get('code');
  if (!code) throw new Error('Réponse OAuth Asana sans code d’autorisation.');

  const tokens = await asanaTokenRequest({
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    code,
    code_verifier: verifier,
  });
  await saveAsanaTokens(tokens);

  const me = await asanaRequest('GET', '/users/me', { query: { opt_fields: 'name,email' } });
  await chrome.storage.local.set({ asanaAccount: { gid: me.gid, name: me.name, email: me.email } });
}

async function disconnectAsana() {
  const { asanaAuth } = await chrome.storage.local.get('asanaAuth');
  await chrome.storage.local.remove(['asanaAuth', 'asanaAccount', 'asanaProjects']);
  if (!asanaAuth?.refreshToken) return;

  // Asana ne révoque que les jetons de rafraîchissement.
  const response = await fetch(ASANA_REVOKE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: asanaClientId(),
      client_secret: await asanaClientSecret(),
      token: asanaAuth.refreshToken,
    }),
  }).catch((error) => ({ ok: false, status: error.message }));
  if (!response.ok) {
    await logError('Asana', `Révocation du jeton Asana refusée (${response.status}). Retirez l’accès dans Asana > Paramètres > Applications.`);
  }
}

async function asanaTokenRequest(params) {
  const response = await fetch(ASANA_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const secretSource = onSyncServer() ? 'le secret ASANA_CLIENT_SECRET du serveur' : 'le secret client Asana saisi dans la popup';
    const hint = response.status === 401 ? ` Vérifiez ${secretSource}.` : '';
    const error = new Error(`Échec de l’échange de jeton Asana (${response.status}) : ${data?.error_description || data?.error || response.statusText}${hint}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function saveAsanaTokens(tokens, previousRefreshToken) {
  const asanaAuth = {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token || previousRefreshToken,
    // Marge d'une minute avant l'expiration réelle.
    expiresAt: Date.now() + ((tokens.expires_in || 3600) - 60) * 1000,
  };
  await chrome.storage.local.set({ asanaAuth });
  return asanaAuth;
}

// Un seul rafraîchissement à la fois, même si plusieurs requêtes en ont besoin.
let asanaRefreshInFlight = null;

function refreshAsanaToken() {
  if (!asanaRefreshInFlight) {
    asanaRefreshInFlight = (async () => {
      const { asanaAuth } = await chrome.storage.local.get('asanaAuth');
      if (!asanaAuth?.refreshToken) throw new Error('Asana n’est pas connecté.');
      try {
        const tokens = await asanaTokenRequest({
          grant_type: 'refresh_token',
          client_id: asanaClientId(),
          client_secret: await asanaClientSecret(),
          refresh_token: asanaAuth.refreshToken,
        });
        return (await saveAsanaTokens(tokens, asanaAuth.refreshToken)).accessToken;
      } catch (error) {
        // Jeton de rafraîchissement refusé : la personne doit se reconnecter.
        if (error.status === 400 || error.status === 401) {
          await chrome.storage.local.remove(['asanaAuth', 'asanaAccount', 'asanaProjects']);
          throw new Error(`Session Asana expirée, reconnectez Asana. ${error.message}`);
        }
        throw error;
      }
    })().finally(() => {
      asanaRefreshInFlight = null;
    });
  }
  return asanaRefreshInFlight;
}

async function getAsanaAccessToken() {
  const { asanaAuth } = await chrome.storage.local.get('asanaAuth');
  if (!asanaAuth) throw new Error('Asana n’est pas connecté.');
  if (Date.now() < asanaAuth.expiresAt) return asanaAuth.accessToken;
  return refreshAsanaToken();
}

// Asana bloqué jusqu'à until : status 429 (la boucle des projets s'arrête,
// sync.js), heure dans TIME_ZONE (le serveur tourne en UTC).
function asanaBlockedError(until) {
  const error = new Error(`Limite de requêtes Asana atteinte : reprise après ${new Date(until).toLocaleTimeString('fr-FR', { timeZone: TIME_ZONE })}.`);
  error.status = 429;
  return error;
}

// Renvoie la réponse JSON complète ({ data, next_page, ... }).
async function asanaFetch(method, path, { query, body } = {}) {
  const { asanaBlockedUntil = 0 } = await chrome.storage.local.get('asanaBlockedUntil');
  if (Date.now() < asanaBlockedUntil) throw asanaBlockedError(asanaBlockedUntil);

  const url = new URL(ASANA_API + path);
  for (const [key, value] of Object.entries(query || {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, value);
  }

  // Une création (POST) coupée en route a peut-être abouti : pas rejouée.
  const replayable = method !== 'POST';
  let tokenRefreshed = false;
  let transientRetries = 0;
  for (let rateLimitRetries = 0; ; ) {
    const token = await getAsanaAccessToken();
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify({ data: body }) : undefined,
      });
    } catch (networkError) {
      if (replayable && transientRetries < ASANA_RETRY_DELAYS_MS.length) {
        await sleep(ASANA_RETRY_DELAYS_MS[transientRetries++]);
        continue;
      }
      throw new Error(`Asana injoignable : ${networkError.message}`);
    }

    if (replayable && response.status >= 500 && transientRetries < ASANA_RETRY_DELAYS_MS.length) {
      await sleep(ASANA_RETRY_DELAYS_MS[transientRetries++]);
      continue;
    }

    if (response.status === 401 && !tokenRefreshed) {
      tokenRefreshed = true;
      await refreshAsanaToken();
      continue;
    }

    if (response.status === 429) {
      const retryAfter = Number(response.headers.get('Retry-After')) || 60;
      if (retryAfter <= ASANA_MAX_INLINE_WAIT_SECONDS && rateLimitRetries < ASANA_MAX_RATE_LIMIT_RETRIES) {
        rateLimitRetries++;
        await sleep(retryAfter * 1000);
        continue;
      }
      const blockedUntil = Date.now() + retryAfter * 1000;
      await chrome.storage.local.set({ asanaBlockedUntil: blockedUntil });
      throw asanaBlockedError(blockedUntil);
    }

    if (response.status === 204) return null;
    const json = await response.json().catch(() => null);
    if (!response.ok) {
      const detail = json?.errors?.map((e) => e.message).join(' ; ') || response.statusText;
      const error = new Error(`Asana ${response.status} : ${detail}`);
      error.status = response.status;
      throw error;
    }
    return json;
  }
}

async function asanaRequest(method, path, options) {
  const json = await asanaFetch(method, path, options);
  return json?.data;
}

async function asanaGetAll(path, query = {}) {
  const items = [];
  let offset;
  do {
    const page = await asanaFetch('GET', path, { query: { ...query, limit: 100, offset } });
    items.push(...(page.data || []));
    offset = page.next_page?.offset;
  } while (offset);
  return items;
}
