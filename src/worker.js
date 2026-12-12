// Worker: serve a página, o leia-me e o ícone, e roteia cada sala para o seu Durable Object.
import page from '../index.html';
import readme from '../README.md';
import { TOPIC_RE, RESERVED, CORS, MAX_MSG, MAX_FILE, HttpError, json, randomId, sha256, safeEqual, keyFrom } from './lib.js';

export { TopicDO } from './topic.js';

const MIN_ADMIN_TOKEN = 24; // token curto seria adivinhável por força bruta
const FAVICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#2f6f5e"/>'
  + '<path d="M13 17h38a3 3 0 0 1 3 3v21a3 3 0 0 1-3 3H29l-10 8v-8h-6a3 3 0 0 1-3-3V20a3 3 0 0 1 3-3z" fill="#fff"/>'
  + '<circle cx="22" cy="30.5" r="3.2" fill="#2f6f5e"/><circle cx="32" cy="30.5" r="3.2" fill="#2f6f5e"/><circle cx="42" cy="30.5" r="3.2" fill="#2f6f5e"/></svg>';

// cabeçalhos de segurança em todas as respostas
const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Strict-Transport-Security': 'max-age=31536000',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

// CSP da página: só roda o script inline cujo hash bate (bloqueia qualquer script injetado)
let pageHeaders;
async function htmlHeaders() {
  if (!pageHeaders) {
    const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script));
    const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
    pageHeaders = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': [
        "default-src 'none'", `script-src 'sha256-${hash}'`, "style-src 'unsafe-inline'",
        "img-src 'self' https: data: blob:", "media-src 'self' https: blob:", "connect-src 'self' https: wss:",
        "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'",
      ].join('; '),
      'X-Frame-Options': 'DENY',
    };
  }
  return pageHeaders;
}

const stub = (env, name) => env.TOPIC.get(env.TOPIC.idFromName(name));

// repassa ao DO da sala; cabeçalhos internos (x-op, x-topic...) vindos do cliente são descartados
function forward(env, name, request, { op, extra = {}, body = request.body } = {}) {
  const h = new Headers(request.headers);
  for (const k of ['x-op', 'x-topic', 'x-base', 'x-file', 'x-hash']) h.delete(k);
  h.set('x-topic', name);
  h.set('x-base', new URL(request.url).origin);
  if (op) h.set('x-op', op);
  for (const [k, v] of Object.entries(extra)) h.set(k, v);
  const method = request.method;
  return stub(env, name).fetch(new Request(request.url, { method, headers: h, body: method === 'GET' ? null : body }));
}

export default {
  async fetch(request, env) {
    let res;
    try {
      res = await route(request, env);
    } catch (e) {
      res = json(e instanceof HttpError ? e.code : 400, { error: e.message });
    }
    if (res.status === 101) return res; // WebSocket: resposta não pode ser recriada
    const out = new Response(res.body, res);
    for (const [k, v] of Object.entries(SECURITY)) out.headers.set(k, v);
    return out;
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  let parts;
  try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { return json(400, { error: 'URL inválida' }); }
  const m = request.method;
  const isWs = (request.headers.get('upgrade') || '').toLowerCase() === 'websocket';
  const validName = (n) => TOPIC_RE.test(n || '') && !RESERVED.has(n);

  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'Access-Control-Allow-Methods': 'GET,PUT,POST,DELETE', 'Access-Control-Allow-Headers': '*', 'Access-Control-Max-Age': '86400' } });

  if (m === 'GET') {
    if (url.pathname === '/favicon.ico' || url.pathname === '/favicon.svg') {
      return new Response(FAVICON, { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=604800' } });
    }
    if (url.pathname === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain' } });
    // leia-me para pessoas e IAs (mesmo conteúdo do README do repositório)
    if (url.pathname === '/leia-me' || url.pathname === '/llms.txt') {
      const text = readme.replaceAll('https://SEU-SITE', url.origin).replaceAll('wss://SEU-SITE', url.origin.replace(/^http/, 'ws'));
      return new Response(text, { headers: { 'Content-Type': 'text/markdown; charset=utf-8', ...CORS } });
    }
    if (url.pathname === '/v1/health') return json(200, { healthy: true });
    // página web (home ou /<sala> aberta no navegador)
    if (!isWs && (parts.length === 0 || (parts.length === 1 && validName(parts[0])))) {
      return new Response(page, { headers: await htmlHeaders() });
    }
  }

  // cria sala: só o dono (ADMIN_TOKEN) pode; devolve a chave da sala UMA vez (o DO guarda só o hash)
  if (m === 'POST' && url.pathname === '/v1/rooms') {
    if (!env.ADMIN_TOKEN) return json(503, { error: 'defina o segredo ADMIN_TOKEN para poder criar salas' });
    if (env.ADMIN_TOKEN.length < MIN_ADMIN_TOKEN) return json(503, { error: `ADMIN_TOKEN muito curto: use pelo menos ${MIN_ADMIN_TOKEN} caracteres aleatórios` });
    if (!safeEqual(await sha256(keyFrom(request, url)), await sha256(env.ADMIN_TOKEN))) return json(401, { error: 'token de administrador inválido' });
    const wanted = url.searchParams.get('name');
    if (wanted && !validName(wanted)) return json(400, { error: 'nome inválido (letras, números, - e _)' });
    const name = wanted || randomId();
    const key = 'sk_' + randomId(24);
    const res = await forward(env, name, request, { op: 'room', extra: { 'x-hash': await sha256(key) }, body: null });
    if (res.status !== 201) return res;
    return json(201, { topic: name, key, link: `/${name}#key=${key}` });
  }

  // recusa uploads grandes antes de chegar ao Durable Object
  if (+(request.headers.get('content-length') || 0) > MAX_FILE) return json(413, { error: 'conteúdo muito grande (máx 15 MB)' });

  // /file/<sala>/<id>
  if (m === 'GET' && parts[0] === 'file' && parts.length === 3 && validName(parts[1])) {
    return forward(env, parts[1], request, { op: 'file', extra: { 'x-file': parts[2] } });
  }

  // publicar via JSON no "/": {"topic": "...", "message": "...", ...}
  if ((m === 'POST' || m === 'PUT') && parts.length === 0) {
    const text = await request.text();
    if (text.length > MAX_MSG * 4) return json(413, { error: 'JSON muito grande' });
    let body;
    try { body = JSON.parse(text || '{}'); } catch { return json(400, { error: 'JSON inválido' }); }
    if (!body || typeof body !== 'object' || !validName(body.topic)) return json(400, { error: 'sala inválida' });
    return forward(env, body.topic, request, { op: 'json', body: text });
  }

  if (!validName(parts[0]) || parts.length > 2) return json(404, { error: 'não encontrado' });
  if (m === 'DELETE' && parts.length === 1) return forward(env, parts[0], request, { op: 'delete' });
  return forward(env, parts[0], request);
}
