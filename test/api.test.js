// Testes de integração contra o Worker rodando localmente (npm run dev, que lê o ADMIN_TOKEN de .dev.vars).
import { test, before } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';

const B = process.env.BASE || 'http://127.0.0.1:8787';
const ADMIN = fs.readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').match(/ADMIN_TOKEN=(.+)/)[1].trim();
const uniq = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const H = (key) => ({ Authorization: 'Bearer ' + key });
const lines = async (r) => (await r.text()).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const room = async (name) => (await fetch(`${B}/v1/rooms${name ? '?name=' + name : ''}`, { method: 'POST', headers: H(ADMIN) })).json();

before(async () => {
  const r = await fetch(B + '/v1/health').catch(() => null);
  assert.ok(r?.ok, `wrangler dev não está rodando em ${B}`);
});

test('só o administrador cria salas', async () => {
  assert.equal((await fetch(`${B}/v1/rooms`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${B}/v1/rooms`, { method: 'POST', headers: H('errado') })).status, 401);
  const name = uniq('sala');
  assert.equal((await room(name)).topic, name);
  assert.equal((await fetch(`${B}/v1/rooms?name=${name}`, { method: 'POST', headers: H(ADMIN) })).status, 409);
});

test('sala inexistente e chave errada não acessam nada', async () => {
  const a = await room(), b = await room();
  assert.equal((await fetch(`${B}/${uniq('nada')}`, { method: 'POST', body: 'x', headers: H(a.key) })).status, 403, 'não revela se a sala existe');
  assert.equal((await fetch(`${B}/${a.topic}`, { method: 'POST', body: 'x' })).status, 403);
  assert.equal((await fetch(`${B}/${a.topic}`, { method: 'POST', body: 'x', headers: H(b.key) })).status, 403);
  assert.equal((await fetch(`${B}/${a.topic}/json`, { headers: H(b.key) })).status, 403);
  assert.equal((await fetch(`${B}/${a.topic}/ws`)).status, 403);
  assert.equal((await fetch(`${B}/`, { method: 'POST', body: JSON.stringify({ topic: a.topic, message: 'x' }) })).status, 403);
});

test('publica (cabeçalhos, query, JSON) e o agente lê com since', async () => {
  const { topic: t, key } = await room();
  let r = await fetch(`${B}/${t}`, { method: 'PUT', body: 'oi', headers: { ...H(key), Title: 'T', Priority: 'urgent', Tags: 'warning,a', Click: 'https://x.com', Markdown: 'yes' } });
  assert.equal(r.status, 200);
  r = await fetch(`${B}/${t}?auth=${key}&title=Título com acento&p=2`, { method: 'POST', body: 'via query' });
  assert.equal(r.status, 200);
  r = await fetch(`${B}/`, { method: 'POST', headers: H(key), body: JSON.stringify({ topic: t, message: 'json', priority: 4, actions: [{ action: 'view', label: 'Ver', url: 'https://y' }] }) });
  assert.equal(r.status, 200);
  const all = await lines(await fetch(`${B}/${t}/json`, { headers: H(key) }));
  assert.deepEqual(all.map((m) => m.message), ['oi', 'via query', 'json']);
  assert.deepEqual([all[0].priority, all[0].click, all[0].content_type, all[1].title, all[2].actions[0].label], [5, 'https://x.com', 'text/markdown', 'Título com acento', 'Ver']);
  assert.deepEqual((await lines(await fetch(`${B}/${t}/json?since=${all[0].id}`, { headers: H(key) }))).map((m) => m.message), ['via query', 'json']);
  assert.deepEqual((await lines(await fetch(`${B}/${t}/json?since=latest`, { headers: H(key) }))).map((m) => m.message), ['json']);
});

test('removidos: e-mail, chamadas e extras não fazem mais nada', async () => {
  const { topic: t, key } = await room();
  await fetch(`${B}/${t}`, { method: 'PUT', body: 'x', headers: { ...H(key), Email: 'a@b.com', Icon: 'https://i', 'X-Sequence-ID': 'abc' } });
  const [m] = await lines(await fetch(`${B}/${t}/json`, { headers: H(key) }));
  assert.equal(m.icon, undefined);
  assert.equal(m.sequence_id, undefined);
  assert.equal((await fetch(`${B}/${t}/sse`, { headers: H(key) })).status, 404);
  assert.equal((await fetch(`${B}/v1/stats`)).status, 404);
});

test('validações', async () => {
  const { topic: t, key } = await room();
  assert.equal((await fetch(`${B}/${t}?message=${'x'.repeat(5000)}`, { method: 'PUT', headers: H(key) })).status, 413);
  assert.equal((await fetch(`${B}/${t}`, { method: 'PUT', body: 'x', headers: { ...H(key), Priority: '9' } })).status, 400);
  assert.equal((await fetch(`${B}/${t}`, { method: 'PUT', body: 'x', headers: { ...H(key), Delay: '2s' } })).status, 400);
});

test('anexos: exigem a chave e HTML nunca abre inline', async () => {
  const { topic: t, key } = await room();
  const sent = await (await fetch(`${B}/${t}`, { method: 'PUT', body: Buffer.from([0, 1, 2, 255]), headers: { ...H(key), Filename: 'dados.bin' } })).json();
  assert.equal((await fetch(sent.attachment.url)).status, 403);
  assert.deepEqual([...new Uint8Array(await (await fetch(sent.attachment.url + '?auth=' + key)).arrayBuffer())], [0, 1, 2, 255]);
  const html = await (await fetch(`${B}/${t}`, { method: 'PUT', body: '<script>alert(1)</script>', headers: { ...H(key), Filename: 'x.html' } })).json();
  const r = await fetch(html.attachment.url, { headers: H(key) });
  assert.equal(r.headers.get('content-type'), 'application/octet-stream');
  assert.equal(r.headers.get('content-security-policy'), 'sandbox');
  const img = await (await fetch(`${B}/${t}`, { method: 'PUT', body: Buffer.alloc(3 * 1024 * 1024, 7), headers: { ...H(key), Filename: 'foto.png', Message: 'veja' } })).json();
  assert.equal(img.message, 'veja');
  assert.equal((await (await fetch(img.attachment.url, { headers: H(key) })).arrayBuffer()).byteLength, 3 * 1024 * 1024);
});

test('WebSocket em tempo real e apagar sala', async () => {
  const { topic: t, key } = await room();
  const ws = new WebSocket(`${B.replace('http', 'ws')}/${t}/ws?auth=${key}`);
  const got = [];
  ws.onmessage = (e) => got.push(JSON.parse(e.data));
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  await fetch(`${B}/${t}`, { method: 'POST', body: 'ao vivo', headers: H(key) });
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(got.map((m) => m.event + ':' + (m.message || '')), ['open:', 'message:ao vivo']);
  const closed = new Promise((res) => { ws.onclose = res; });
  assert.equal((await fetch(`${B}/${t}`, { method: 'DELETE' })).status, 403);
  assert.equal((await fetch(`${B}/${t}`, { method: 'DELETE', headers: H(key) })).status, 200);
  await closed;
  assert.equal((await fetch(`${B}/${t}/json`, { headers: H(key) })).status, 403);
});

test('agendamento entregue pelo alarme do Durable Object', { timeout: 30000 }, async () => {
  const { topic: t, key } = await room();
  const m = await (await fetch(`${B}/${t}`, { method: 'PUT', body: 'depois', headers: { ...H(key), In: '10s' } })).json();
  assert.ok(m.time > Date.now() / 1000 + 8);
  assert.equal((await lines(await fetch(`${B}/${t}/json`, { headers: H(key) }))).length, 0);
  assert.equal((await lines(await fetch(`${B}/${t}/json?scheduled=1`, { headers: H(key) }))).length, 1);
  await new Promise((r) => setTimeout(r, 12000));
  assert.deepEqual((await lines(await fetch(`${B}/${t}/json`, { headers: H(key) }))).map((x) => x.message), ['depois']);
});

test('anexo por URL: o corpo vira a mensagem, Filename só nomeia', async () => {
  const { topic: t, key } = await room();
  const m = await (await fetch(`${B}/${t}`, { method: 'PUT', body: 'veja a foto', headers: { ...H(key), Attach: 'https://example.com/a.png', Filename: 'foto.png' } })).json();
  assert.deepEqual([m.message, m.attachment.url, m.attachment.name], ['veja a foto', 'https://example.com/a.png', 'foto.png']);
});
