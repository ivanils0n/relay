// Um Durable Object por sala: guarda mensagens, anexos, agendamentos e o hash da chave.
// Pensado para o plano gratuito: sem conexões que mantêm o objeto acordado (WebSocket com hibernação)
// e sem alarmes de limpeza (a limpeza acontece a cada publicação); alarme só para entrega agendada.
import { DurableObject } from 'cloudflare:workers';
import {
  CACHE_TTL, FILE_TTL, MAX_MSG, MAX_FILE, MIME, INLINE, CORS, HttpError,
  json, yes, now, randomId, isUtf8, sha256, safeEqual, keyFrom, optsFromRequest, buildMessage, applySince,
} from './lib.js';

const CACHE_MAX = 500;            // mensagens por sala
const CHUNK = 1024 * 1024;        // anexos em pedaços de 1 MB (limite de linha do SQLite do DO é 2 MB)
const ROOM_FILES_MAX = 200 * 1024 * 1024; // espaço total de anexos por sala
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
  CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, time INTEGER, pending INTEGER DEFAULT 0, body TEXT);
  CREATE TABLE IF NOT EXISTS files(id TEXT, part INTEGER, data BLOB, PRIMARY KEY(id, part));
  CREATE TABLE IF NOT EXISTS file_meta(id TEXT PRIMARY KEY, type TEXT, name TEXT, size INTEGER, expires INTEGER);`;

export class TopicDO extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // as tabelas só são criadas quando a sala é criada: acessar um nome qualquer não grava nada
    // (bots varrendo nomes aleatórios não gastam a cota de escrita do plano gratuito)
  }

  meta(k, v) {
    if (v === undefined) {
      try { return this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0]?.v; } catch { return undefined; } // sem tabela = sala não existe
    }
    this.sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', k, String(v));
  }

  async fetch(request) {
    try {
      return await this.route(request);
    } catch (e) {
      return json(e instanceof HttpError ? e.code : 400, { error: e.message });
    }
  }

  async route(request) {
    const url = new URL(request.url);
    const op = request.headers.get('x-op');
    const name = request.headers.get('x-topic');
    const base = request.headers.get('x-base');

    if (op === 'room') {
      if (this.meta('room')) return json(409, { error: 'nome já em uso' });
      this.sql.exec(SCHEMA);
      this.meta('room', request.headers.get('x-hash'));
      return json(201, { topic: name });
    }

    const hash = this.meta('room');
    // mesma resposta para "não existe" e "chave errada": não dá para descobrir quais salas existem
    const keyHash = await sha256(keyFrom(request, url)); // calcula sempre, para o tempo de resposta não revelar se a sala existe
    if (!hash || !safeEqual(keyHash, hash)) return json(403, { error: 'sala não existe ou chave inválida' });

    if (op === 'file') return this.serveFile(request.headers.get('x-file'));
    if (op === 'json') return this.publish(name, base, await request.json(), null);
    if (op === 'delete') {
      for (const ws of this.ctx.getWebSockets()) { try { ws.close(1000, 'sala apagada'); } catch {} }
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      return json(200, { deleted: name });
    }

    const [, sub, third] = url.pathname.split('/').filter(Boolean);
    const m = request.method;
    if (third) return json(404, { error: 'não encontrado' });
    if (m === 'GET' && sub === 'ws') return this.websocket(url, name);
    if (m === 'GET' && sub === 'json') return this.poll(url);
    if (m === 'GET' && sub === 'auth') return json(200, { success: true });
    if ((m === 'PUT' || m === 'POST') && !sub) {
      const body = await request.arrayBuffer();
      return this.publish(name, base, optsFromRequest(request, url), body);
    }
    return json(404, { error: 'não encontrado' });
  }

  // ---------- publicação ----------
  async publish(name, base, o, body) {
    if (body?.byteLength > MAX_FILE) throw new HttpError(413, 'conteúdo muito grande (máx 15 MB)');
    this.cleanup();
    let file = null;
    if (body?.byteLength) {
      // com Attach (anexo por URL) o corpo é sempre a mensagem; Filename aí só dá nome ao anexo da URL
      if (!o.attach && (o.filename || body.byteLength > MAX_MSG || !isUtf8(body) || o.message)) file = body;
      else o.message = new TextDecoder().decode(body);
    }
    const { msg, at } = buildMessage(name, o);
    if (file) msg.attachment = this.saveFile(file, o.filename, name, base);
    if (!msg.message) msg.message = msg.attachment ? `Você recebeu um arquivo: ${msg.attachment.name}` : 'triggered';

    if (at) {
      this.sql.exec('INSERT INTO messages (id, time, pending, body) VALUES (?, ?, 1, ?)', msg.id, msg.time, JSON.stringify(msg));
      await this.reschedule();
    } else this.deliver(msg);
    return json(200, msg);
  }

  deliver(msg) {
    this.sql.exec('INSERT INTO messages (id, time, body) VALUES (?, ?, ?)', msg.id, msg.time, JSON.stringify(msg));
    this.sql.exec(`DELETE FROM messages WHERE pending = 0 AND seq NOT IN (SELECT seq FROM messages WHERE pending = 0 ORDER BY seq DESC LIMIT ${CACHE_MAX})`);
    const data = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) { try { ws.send(data); } catch {} }
  }

  // apaga mensagens e anexos vencidos; roda a cada publicação, sem precisar de alarme
  cleanup() {
    this.sql.exec('DELETE FROM messages WHERE pending = 0 AND time < ?', now() - CACHE_TTL / 1000);
    for (const { id } of this.sql.exec('SELECT id FROM file_meta WHERE expires < ?', Date.now()).toArray()) {
      this.sql.exec('DELETE FROM files WHERE id = ?', id);
      this.sql.exec('DELETE FROM file_meta WHERE id = ?', id);
    }
  }

  // ---------- anexos ----------
  saveFile(buf, filename, name, base) {
    const used = this.sql.exec('SELECT COALESCE(SUM(size), 0) AS n FROM file_meta').one().n;
    if (used + buf.byteLength > ROOM_FILES_MAX) throw new HttpError(413, 'espaço de anexos da sala cheio (200 MB); aguarde os anexos antigos expirarem');
    const id = randomId(12);
    const ext = (filename || '').toLowerCase().match(/\.[a-z0-9]{1,8}$/)?.[0] || '';
    for (let i = 0, part = 0; i < buf.byteLength; i += CHUNK, part++) this.sql.exec('INSERT INTO files VALUES (?, ?, ?)', id, part, buf.slice(i, i + CHUNK));
    const type = MIME[ext.slice(1)] || (isUtf8(buf) ? 'text/plain' : 'application/octet-stream');
    const expires = Date.now() + FILE_TTL;
    const fname = filename || 'attachment' + (ext || (type === 'text/plain' ? '.txt' : '.bin'));
    this.sql.exec('INSERT INTO file_meta VALUES (?, ?, ?, ?, ?)', id, type, fname, buf.byteLength, expires);
    return { name: fname, type, size: buf.byteLength, expires: Math.floor(expires / 1000), url: `${base}/file/${encodeURIComponent(name)}/${id}${ext}` };
  }

  serveFile(idWithExt) {
    const id = (idWithExt || '').split('.')[0];
    const meta = this.sql.exec('SELECT * FROM file_meta WHERE id = ?', id).toArray()[0];
    if (!meta || meta.expires < Date.now()) return json(404, { error: 'anexo não existe ou expirou' });
    const parts = this.sql.exec('SELECT data FROM files WHERE id = ? ORDER BY part', id).toArray().map((r) => new Uint8Array(r.data));
    const inline = INLINE.has(meta.type);
    return new Response(new Blob(parts), {
      headers: {
        'Content-Type': inline ? meta.type + (meta.type === 'text/plain' ? '; charset=utf-8' : '') : 'application/octet-stream',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(meta.name)}`,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': 'sandbox',
        ...CORS,
      },
    });
  }

  // ---------- leitura ----------
  history(since, scheduled) {
    const seq = new Map();
    const msgs = this.sql.exec('SELECT seq, body FROM messages WHERE pending = 0 AND time >= ? ORDER BY seq', now() - CACHE_TTL / 1000).toArray()
      .map((r) => { const m = JSON.parse(r.body); seq.set(m, r.seq); return m; });
    const list = applySince(msgs, since, (m) => seq.get(m));
    if (!scheduled) return list;
    return list.concat(this.sql.exec('SELECT body FROM messages WHERE pending = 1 ORDER BY time').toArray().map((r) => JSON.parse(r.body)));
  }

  // GET /sala/json: devolve o histórico (uma mensagem JSON por linha) e fecha. É o que o agente usa.
  poll(url) {
    const q = url.searchParams;
    const list = this.history(q.get('since') || 'all', yes(q.get('scheduled')));
    return new Response(list.map((m) => JSON.stringify(m) + '\n').join(''), { headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', ...CORS } });
  }

  // WebSocket com hibernação: o DO dorme enquanto a conexão fica aberta (não consome duração)
  websocket(url, name) {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.send(JSON.stringify({ id: randomId(), time: now(), event: 'open', topic: name }));
    for (const m of this.history(url.searchParams.get('since') || 'all', false)) server.send(JSON.stringify(m));
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage() {}
  // 1005/1006 são reservados e não podem ser reenviados: responde 1000 para completar o fechamento
  webSocketClose(ws, code) { try { ws.close(code === 1005 || code === 1006 ? 1000 : code); } catch {} }

  // ---------- alarme: só para mensagens agendadas ----------
  async alarm() {
    for (const r of this.sql.exec('SELECT id, body FROM messages WHERE pending = 1 AND time <= ?', now()).toArray()) {
      this.sql.exec('DELETE FROM messages WHERE id = ?', r.id);
      this.deliver(JSON.parse(r.body));
    }
    await this.reschedule();
  }

  async reschedule() {
    const next = this.sql.exec('SELECT MIN(time) * 1000 AS t FROM messages WHERE pending = 1').one().t;
    if (next) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 500));
    else await this.ctx.storage.deleteAlarm();
  }
}
