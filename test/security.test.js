// Testes de ataque contra o Worker rodando localmente (npm run dev).
import { test, before } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import crypto from 'node:crypto';

const B = process.env.BASE || 'http://127.0.0.1:8787';
const ADMIN = fs.readFileSync(new URL('../.dev.vars', import.meta.url), 'utf8').match(/ADMIN_TOKEN=(.+)/)[1].trim();
const uniq = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const H = (key) => ({ Authorization: 'Bearer ' + key });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const room = async (name) => (await fetch(`${B}/v1/rooms${name ? '?name=' + name : ''}`, { method: 'POST', headers: H(ADMIN) })).json();

before(async () => {
  const r = await fetch(B + '/v1/health').catch(() => null);
  assert.ok(r?.ok, `wrangler dev não está rodando em ${B}`);
});

test('força bruta: chaves e tokens aleatórios nunca passam', async () => {
  const { topic } = await room();
  const tries = await Promise.all(Array.from({ length: 60 }, () => fetch(`${B}/${topic}/json`, { headers: H('sk_' + crypto.randomBytes(24).toString('base64url')) })));
  assert.ok(tries.every((r) => r.status === 403));
  const admin = await Promise.all(Array.from({ length: 20 }, () => fetch(`${B}/v1/rooms`, { method: 'POST', headers: H(crypto.randomBytes(16).toString('hex')) })));
  assert.ok(admin.every((r) => r.status === 401));
  assert.equal((await fetch(`${B}/v1/rooms`, { method: 'POST', headers: H(ADMIN.slice(0, -1)) })).status, 401, 'token quase certo');
  assert.equal((await fetch(`${B}/${topic}/json?auth=`)).status, 403, 'chave vazia');
});

test('cabeçalhos internos forjados não criam nem apagam salas', async () => {
  const name = uniq('forja');
  const myKey = 'sk_atacante';
  // tenta se passar pelo Worker para criar uma sala com uma chave escolhida
  const r1 = await fetch(`${B}/${name}`, { method: 'POST', body: 'x', headers: { 'x-op': 'room', 'x-hash': sha(myKey), 'x-topic': name, ...H(myKey) } });
  assert.equal(r1.status, 403);
  assert.equal((await fetch(`${B}/${name}/json`, { headers: H(myKey) })).status, 403, 'sala não foi criada');
  // tenta apagar uma sala alheia
  const { topic, key } = await room();
  await fetch(`${B}/${topic}`, { method: 'PUT', body: 'importante', headers: H(key) });
  assert.equal((await fetch(`${B}/${topic}/json`, { headers: { 'x-op': 'delete' } })).status, 403);
  assert.equal((await fetch(`${B}/${topic}`, { method: 'DELETE', headers: { 'x-op': 'delete' } })).status, 403);
  assert.equal((await (await fetch(`${B}/${topic}/json`, { headers: H(key) })).text()).includes('importante'), true);
  // tenta ler anexo pelo atalho interno
  assert.equal((await fetch(`${B}/${topic}/json`, { headers: { 'x-op': 'file', 'x-file': 'qualquer' } })).status, 403);
});

test('URLs malformadas, traversal e métodos inesperados', async () => {
  const { topic, key } = await room();
  assert.equal((await fetch(`${B}/%E0%A4%A`)).status, 400);
  for (const p of ['/../etc/passwd', '/a/b/c', '/v1/qualquer', `/${topic}/json/extra`, '/file/x', `/file/${topic}/..%2F..%2Fx`, `/${topic}%2F..%2Fjson`]) {
    assert.ok([400, 403, 404].includes((await fetch(B + p, { headers: H(key) })).status), p);
  }
  assert.equal((await fetch(`${B}/${topic}`, { method: 'PATCH', headers: H(key) })).status, 404);
  assert.equal((await fetch(`${B}/${'a'.repeat(65)}/json`)).status, 404, 'nome longo demais');
  assert.equal((await fetch(`${B}/leia-me`, { method: 'PUT', body: 'x' })).status, 404, 'nome reservado');
});

test('JSON hostil e tamanhos acima do limite', async () => {
  const { topic, key } = await room();
  for (const body of ['null', '"x"', '[]', '{', '{"topic":{"a":1}}', JSON.stringify({ topic, message: 'x'.repeat(20000) })]) {
    const r = await fetch(`${B}/`, { method: 'POST', body, headers: H(key) });
    assert.ok([400, 413].includes(r.status), `${body.slice(0, 30)} → ${r.status}`);
  }
  const r = await fetch(`${B}/`, { method: 'POST', headers: H(key), body: JSON.stringify({ topic, message: 'ok', tags: [{ a: 1 }], title: { x: 1 }, __proto__: { admin: true } }) });
  assert.equal(r.status, 200, 'campos de tipo estranho viram texto, sem quebrar');
  assert.equal((await fetch(`${B}/${topic}`, { method: 'PUT', body: Buffer.alloc(16 * 1024 * 1024), headers: H(key) })).status, 413);
  const acts = 'view, a, https://x; view, b, https://x; view, c, https://x; view, d, https://x';
  assert.equal((await fetch(`${B}/${topic}`, { method: 'PUT', body: 'x', headers: { ...H(key), Actions: acts } })).status, 400);
});

test('XSS: o servidor devolve o conteúdo como dado, e a página tem CSP com hash do script', async () => {
  const { topic, key } = await room();
  const payload = '<img src=x onerror=alert(1)><script>alert(2)</script>';
  const m = await (await fetch(`${B}/${topic}?title=${encodeURIComponent('"><svg onload=alert(3)>')}&click=javascript:alert(4)`, { method: 'PUT', body: payload, headers: H(key) })).json();
  assert.equal(m.message, payload);
  const page = await fetch(`${B}/${topic}`);
  const csp = page.headers.get('content-security-policy');
  const html = await page.text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  assert.ok(csp.includes(`'sha256-${crypto.createHash('sha256').update(script).digest('base64')}'`), 'hash da CSP bate com o script');
  assert.ok(!csp.includes("'unsafe-inline'") || !/script-src[^;]*unsafe-inline/.test(csp), 'sem unsafe-inline em scripts');
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
});

test('cabeçalhos de segurança, ícone, robots e leia-me', async () => {
  for (const p of ['/', '/v1/health', '/favicon.ico']) {
    const r = await fetch(B + p);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', p);
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer', p);
    assert.match(r.headers.get('x-robots-tag'), /noindex/, p);
  }
  const ico = await fetch(`${B}/favicon.ico`);
  assert.equal(ico.status, 200);
  assert.equal(ico.headers.get('content-type'), 'image/svg+xml');
  assert.match(await (await fetch(`${B}/robots.txt`)).text(), /Disallow: \//);
  for (const p of ['/leia-me', '/llms.txt']) {
    const r = await fetch(B + p);
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/markdown/);
    assert.ok(text.includes(B) && !text.includes('SEU-SITE'), 'troca todos os endereços de exemplo pelo endereço real');
    assert.ok(!text.includes(ADMIN), 'leia-me não expõe o token');
  }
});
