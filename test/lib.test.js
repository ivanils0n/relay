import { test } from 'node:test';
import assert from 'node:assert';
import { parseActions, parseDelay, parsePrio, applySince, split } from '../src/lib.js';

test('ações no formato simples, com aspas e cabeçalhos', () => {
  const [a, b] = parseActions('view, Abrir, https://x.com?a=b, clear=true; http, "Fechar, já", https://api.x, method=PUT, headers.Auth=abc, body={"k":1}');
  assert.deepEqual([a.action, a.label, a.url, a.clear], ['view', 'Abrir', 'https://x.com?a=b', true]);
  assert.deepEqual([b.label, b.method, b.headers.Auth, b.body], ['Fechar, já', 'PUT', 'abc', '{"k":1}']);
  assert.throws(() => parseActions('view, A, u; view, B, u; view, C, u; view, D, u'), /3 ações/);
  assert.throws(() => parseActions('broadcast, A, x'), /inválida/);
  assert.equal(parseActions('[{"action":"view","label":"X","url":"https://y"}]')[0].url, 'https://y');
  assert.deepEqual(split('a,"b;c",d', ','), ['a', 'b;c', 'd']);
});

test('delay e prioridade', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(parseDelay('30m', t0), t0 + 30 * 60e3);
  assert.equal(parseDelay('2 hours', t0), t0 + 2 * 3600e3);
  assert.throws(() => parseDelay('5s', t0), /mínimo/);
  assert.throws(() => parseDelay('4d', t0), /máximo/);
  assert.throws(() => parseDelay('amanhã', t0), /inválido/);
  assert.equal(parsePrio('urgent'), 5);
  assert.throws(() => parsePrio('9'));
});

test('since: por id, id expirado, latest', () => {
  const msgs = [{ id: '000000001aaaa', time: 1 }, { id: '000000002bbbb', time: 2 }];
  assert.deepEqual(applySince(msgs, '000000001aaaa', (m) => m.time).map((m) => m.id), ['000000002bbbb']);
  assert.deepEqual(applySince(msgs, '000000001zzzz').map((m) => m.id), ['000000002bbbb']);
  assert.equal(applySince(msgs, 'latest').length, 1);
  assert.equal(applySince(msgs, 'all').length, 2);
});
