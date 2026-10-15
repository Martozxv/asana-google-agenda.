// Point d'entrée du Worker Cloudflare : transmet tout au Durable Object unique
// (SyncHub) et lance un passage chaque minute (déclencheur planifié).

export { SyncHub } from './hub.js';

function hub(env) {
  return env.HUB.get(env.HUB.idFromName('main'));
}

// L'API n'est appelée que par l'extension (origine chrome-extension://).
function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  if (!origin.startsWith('chrome-extension://')) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    // Routes internes : seulement depuis le déclencheur planifié ci-dessous.
    if (url.pathname.startsWith('/internal/')) return new Response('Introuvable', { status: 404 });
    const isApi = url.pathname.startsWith('/api/');
    if (isApi && request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request) });

    const response = await hub(env).fetch(request);
    if (!isApi) return response;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(corsHeaders(request))) headers.set(name, value);
    return new Response(response.body, { status: response.status, headers });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(hub(env).fetch('https://hub.internal/internal/tick', { method: 'POST' }));
  },
};
