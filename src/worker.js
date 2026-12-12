// Worker: serve a página e roteia cada sala para o seu Durable Object.
import page from '../index.html';
import { TOPIC_RE, RESERVED, CORS, MAX_MSG, HttpError, json, randomId, sha256, safeEqual, keyFrom } from './lib.js';

export { TopicDO } from './topic.js';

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
    try {
      return await route(request, env);
    } catch (e) {
      return json(e instanceof HttpError ? e.code : 400, { error: e.message });
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const m = request.method;
  const isWs = (request.headers.get('upgrade') || '').toLowerCase() === 'websocket';
  const validName = (n) => TOPIC_RE.test(n || '') && !RESERVED.has(n);

  if (m === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'Access-Control-Allow-Methods': 'GET,PUT,POST,DELETE', 'Access-Control-Allow-Headers': '*' } });

  // página web (home ou /<sala> aberta no navegador)
  if (m === 'GET' && !isWs && (parts.length === 0 || (parts.length === 1 && validName(parts[0])))) {
    return new Response(page, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
  }
  if (m === 'GET' && url.pathname === '/v1/health') return json(200, { healthy: true });

  // cria sala: só o dono (ADMIN_TOKEN) pode; devolve a chave da sala UMA vez (o DO guarda só o hash)
  if (m === 'POST' && url.pathname === '/v1/rooms') {
    if (!env.ADMIN_TOKEN) return json(503, { error: 'defina o segredo ADMIN_TOKEN para poder criar salas' });
    if (!safeEqual(await sha256(keyFrom(request, url)), await sha256(env.ADMIN_TOKEN))) return json(401, { error: 'token de administrador inválido' });
    const wanted = url.searchParams.get('name');
    if (wanted && !validName(wanted)) return json(400, { error: 'nome inválido (letras, números, - e _)' });
    const name = wanted || randomId();
    const key = 'sk_' + randomId(24);
    const res = await forward(env, name, request, { op: 'room', extra: { 'x-hash': await sha256(key) }, body: null });
    if (res.status !== 201) return res;
    return json(201, { topic: name, key, link: `/${name}#key=${key}` });
  }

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
    if (!validName(body.topic)) return json(400, { error: 'sala inválida' });
    return forward(env, body.topic, request, { op: 'json', body: text });
  }

  if (!validName(parts[0]) || parts.length > 2) return json(404, { error: 'não encontrado' });
  if (m === 'DELETE' && parts.length === 1) return forward(env, parts[0], request, { op: 'delete' });
  return forward(env, parts[0], request);
}
