// Connexion Google et Asana du serveur. Le serveur garde ses propres accès
// durables (jetons de rafraîchissement) pour synchroniser même Chrome fermé.
// Déroulé : la popup demande un lien à usage unique (ticket) → page du serveur
// → page de connexion Google ou Asana → retour sur le serveur (callback).

import { chrome, fetch, saveGoogleAuth, clearGoogleAuth, GOOGLE_SCOPES } from './shim.js';
import {
  ASANA_SCOPES, asanaRequest, asanaTokenRequest, disconnectAsana, googleRequest, logError,
  pkceChallenge, randomUrlSafeString, saveAsanaTokens,
} from '../dist/engine.js';

const TICKET_TTL_MS = 10 * 60 * 1000;
const STATE_TTL_MS = 15 * 60 * 1000;
// Le serveur s'abonne aux notifications des projets Asana (webhooks).
export const SERVER_ASANA_SCOPES = [...ASANA_SCOPES, 'webhooks:read', 'webhooks:write', 'webhooks:delete'];
const PROVIDERS = { google: 'Google Agenda', asana: 'Asana' };

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[char]);
}

export function htmlPage(title, message, status = 200) {
  const body = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:560px;margin:15vh auto;padding:0 16px;color:#1f2328}h1{font-size:22px}p{color:#57606a}</style>
</head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`;
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

// Valeur à usage unique et à durée limitée (ticket, état OAuth).
async function takeOnce(storage, key) {
  const value = await storage.get(key);
  if (value) await storage.delete(key);
  return value && value.expiresAt > Date.now() ? value : null;
}

export async function createOAuthTicket(storage, origin, provider) {
  if (!PROVIDERS[provider]) throw new Error('Service inconnu.');
  const ticket = randomUrlSafeString(24);
  await storage.put(`server:ticket:${ticket}`, { provider, expiresAt: Date.now() + TICKET_TTL_MS });
  return { url: `${origin}/oauth/${provider}/start?ticket=${ticket}` };
}

export async function startOAuth(storage, env, origin, provider, ticket) {
  const valid = ticket ? await takeOnce(storage, `server:ticket:${ticket}`) : null;
  if (!valid || valid.provider !== provider) {
    return htmlPage('Lien de connexion expiré', 'Recommencez depuis la popup de l’extension (bouton « Connecter »).', 400);
  }
  const state = randomUrlSafeString(24);
  const verifier = randomUrlSafeString(32);
  await storage.put(`server:oauthState:${state}`, { provider, verifier, expiresAt: Date.now() + STATE_TTL_MS });
  const redirectUri = `${origin}/oauth/${provider}/callback`;
  const challenge = await pkceChallenge(verifier);

  if (provider === 'google') {
    const params = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_SCOPES.join(' '),
      // Accès durable : jeton de rafraîchissement pour travailler Chrome fermé.
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`, 302);
  }
  const params = new URLSearchParams({
    client_id: env.ASANA_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    state,
    code_challenge_method: 'S256',
    code_challenge: challenge,
    scope: SERVER_ASANA_SCOPES.join(' '),
  });
  // Asana attend des espaces encodés en %20 dans « scope ».
  return Response.redirect(`https://app.asana.com/-/oauth_authorize?${params.toString().replace(/\+/g, '%20')}`, 302);
}

async function connectGoogleServer(env, code, redirectUri, verifier) {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`échange de jeton Google refusé (${response.status}) : ${data?.error_description || data?.error || ''}`);
  const granted = String(data.scope || '').split(' ');
  const missing = GOOGLE_SCOPES.filter((scope) => !granted.includes(scope));
  if (missing.length) throw new Error(`autorisations incomplètes, cochez tous les accès demandés (manquant : ${missing.join(', ')}).`);
  if (!data.refresh_token) {
    throw new Error('Google n’a pas fourni d’accès durable : retirez l’accès de l’application dans votre compte Google, puis recommencez.');
  }
  await saveGoogleAuth({
    refreshToken: data.refresh_token,
    accessToken: data.access_token,
    expiresAt: Date.now() + ((data.expires_in || 3600) - 60) * 1000,
  });
  await chrome.storage.local.set({ googleConnected: true });
  // L'ID de l'agenda principal est l'adresse du compte.
  const primary = await googleRequest('GET', '/users/me/calendarList/primary');
  await chrome.storage.local.set({ googleAccount: { email: primary.id } });
}

async function connectAsanaServer(env, code, redirectUri, verifier) {
  const tokens = await asanaTokenRequest({
    grant_type: 'authorization_code',
    client_id: env.ASANA_CLIENT_ID,
    client_secret: env.ASANA_CLIENT_SECRET,
    redirect_uri: redirectUri,
    code,
    code_verifier: verifier,
  });
  await saveAsanaTokens(tokens);
  const me = await asanaRequest('GET', '/users/me', { query: { opt_fields: 'name,email' } });
  await chrome.storage.local.set({ asanaAccount: { gid: me.gid, name: me.name, email: me.email } });
}

export async function finishOAuth(storage, env, origin, provider, url, afterConnect) {
  const state = url.searchParams.get('state');
  const saved = state ? await takeOnce(storage, `server:oauthState:${state}`) : null;
  if (!saved || saved.provider !== provider) {
    return htmlPage('Connexion refusée', 'Lien expiré ou invalide : recommencez depuis la popup de l’extension.', 400);
  }
  const refused = url.searchParams.get('error');
  if (refused) return htmlPage('Connexion annulée', `${PROVIDERS[provider]} a répondu : ${refused}.`, 400);

  const redirectUri = `${origin}/oauth/${provider}/callback`;
  try {
    const code = url.searchParams.get('code') || '';
    if (provider === 'google') await connectGoogleServer(env, code, redirectUri, saved.verifier);
    else await connectAsanaServer(env, code, redirectUri, saved.verifier);
  } catch (error) {
    await logError(`${PROVIDERS[provider]} (serveur)`, error);
    return htmlPage('Connexion impossible', error.message, 500);
  }
  await afterConnect?.();
  return htmlPage(`${PROVIDERS[provider]} est connecté au serveur`, 'Vous pouvez fermer cet onglet et revenir à la popup de l’extension.');
}

export async function disconnectServer(provider) {
  if (provider === 'asana') {
    await disconnectAsana();
    return;
  }
  const auth = await clearGoogleAuth();
  await chrome.storage.local.set({ googleConnected: false });
  await chrome.storage.local.remove(['googleAccount', 'googleCalendars']);
  if (auth?.refreshToken) {
    const response = await fetch('https://oauth2.googleapis.com/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: auth.refreshToken }),
    }).catch((error) => ({ ok: false, statusText: error.message }));
    if (!response.ok) {
      await logError('Google (serveur)', `Révocation de l’accès Google refusée (${response.statusText}). Retirez l’accès depuis votre compte Google si besoin.`);
    }
  }
}
