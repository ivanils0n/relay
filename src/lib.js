// Funções puras compartilhadas pelo Worker e pelo Durable Object (sem APIs da Cloudflare: testáveis no Node).

export const TOPIC_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const RESERVED = new Set(['v1', 'file', 'leia-me']); // outros caminhos especiais (favicon, robots, llms.txt) têm ponto e já não são nomes válidos
export const MAX_MSG = 4096;                  // texto maior que isso vira anexo
export const MAX_FILE = 15 * 1024 * 1024;     // 15 MB por anexo
export const CACHE_TTL = 7 * 86400e3;         // mensagens ficam 7 dias (uso pessoal: dá tempo do agente ler)
export const FILE_TTL = 3 * 86400e3;          // anexos ficam 3 dias
export const MIN_DELAY = 10e3, MAX_DELAY = 3 * 86400e3;

const PRIO = { min: 1, low: 2, default: 3, high: 4, max: 5, urgent: 5 };
export const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', pdf: 'application/pdf',
  txt: 'text/plain', log: 'text/plain', json: 'application/json', zip: 'application/zip', html: 'text/html' };
// só estes tipos abrem inline; o resto é forçado a download (evita XSS com HTML/SVG)
export const INLINE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/mp4', 'video/webm', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'application/pdf', 'text/plain']);

export class HttpError extends Error { constructor(code, message) { super(message); this.code = code; } }
const fail = (code, message) => { throw new HttpError(code, message); };

export const yes = (v) => /^(1|yes|true|on)$/i.test(v || '');
export const now = () => Math.floor(Date.now() / 1000);
export const randomId = (bytes = 9) => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
// ids começam com o tempo em base36: ordenáveis, e since=<id> funciona mesmo se a mensagem já expirou
export const messageId = () => Date.now().toString(36).padStart(9, '0') + randomId(3);
export const isUtf8 = (buf) => { try { new TextDecoder('utf-8', { fatal: true }).decode(buf); return true; } catch { return false; } };

export async function sha256(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export function keyFrom(request, url) {
  const h = request.headers.get('authorization') || '';
  if (/^Bearer /i.test(h)) return h.slice(7).trim();
  return url.searchParams.get('auth') || '';
}

export function parsePrio(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = PRIO[String(v).toLowerCase()] ?? parseInt(v, 10);
  if (!(n >= 1 && n <= 5)) fail(400, 'prioridade inválida (1-5 ou min/low/default/high/max)');
  return n;
}

export function parseDelay(v, at0 = Date.now()) {
  if (!v) return 0;
  v = String(v).trim();
  let at;
  const dur = v.match(/^(\d+)\s*([smhd])[a-z]*$/i);
  if (/^\d{9,}$/.test(v)) at = +v * 1000;
  else if (dur) at = at0 + +dur[1] * { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[dur[2].toLowerCase()];
  else at = Date.parse(v);
  if (Number.isNaN(at)) fail(400, 'delay inválido: use 30m, 2h, 1d, timestamp unix ou data ISO');
  if (at - at0 < MIN_DELAY - 1000) fail(400, 'delay mínimo é 10 segundos');
  if (at - at0 > MAX_DELAY) fail(400, 'delay máximo é 3 dias');
  return at;
}

// divide respeitando aspas; keep=true preserva as aspas para um segundo split
export function split(s, sep, keep) {
  const out = [];
  let cur = '', q = null;
  for (const c of s) {
    if (q) { if (c === q) { q = null; if (keep) cur += c; } else cur += c; }
    // aspas só abrem no início do campo ou logo após "chave=" (assim body={"k":1} fica intacto)
    else if ((c === '"' || c === "'") && (!cur.trim() || cur.endsWith('='))) { q = c; if (keep) cur += c; }
    else if (c === sep) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

// formato simples do ntfy: "view, Abrir, https://x; http, Desligar, https://api, method=PUT, headers.Auth=abc, body=..."
export function parseActions(v) {
  if (!v) return undefined;
  let list;
  if (Array.isArray(v)) list = v;
  else if (String(v).trim().startsWith('[')) { try { list = JSON.parse(v); } catch { fail(400, 'ações em JSON inválido'); } }
  else list = split(String(v), ';', true).map((s) => {
    const [action, label, ...rest] = split(s, ',');
    const a = { action, label };
    for (const r of rest) {
      const kv = r.match(/^([A-Za-z][\w.-]*)=([\s\S]*)$/);
      if (!kv) { a.url = r; continue; }
      const [, k, val] = kv;
      if (k.startsWith('headers.')) (a.headers ||= {})[k.slice(8)] = val;
      else a[k] = k === 'clear' ? yes(val) : val;
    }
    return a;
  });
  if (list.length > 3) fail(400, 'máximo de 3 ações');
  return list.map((a) => {
    if (!['view', 'http'].includes(a.action)) fail(400, `ação inválida: ${a.action} (use view ou http)`);
    if (!a.label) fail(400, 'ação sem rótulo');
    if (!a.url) fail(400, `ação "${a.label}" precisa de URL`);
    return { id: randomId(6), ...a, clear: !!a.clear };
  });
}

// opções vindas de cabeçalhos (X-Title, Title...) ou da query (?title=, ?t=), como no ntfy
export function optsFromRequest(request, url) {
  const p = (...names) => {
    for (const n of names) {
      const h = request.headers.get(n);
      // navegadores mandam "Priority: u=1, i" (RFC 9218) em HTTPS; isso não é a prioridade da mensagem
      if (n === 'priority' && /(^|,)\s*(u=\d|i)\s*(,|$)/.test(h || '')) continue;
      // cabeçalhos chegam como latin1; curl manda UTF-8 cru
      if (h !== null) { try { return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(h, (c) => c.charCodeAt(0))); } catch { return h; } }
    }
    for (const n of names) { const v = url.searchParams.get(n); if (v !== null) return v; }
    return undefined;
  };
  return {
    message: p('x-message', 'message', 'm'),
    title: p('x-title', 'title', 't'),
    priority: p('x-priority', 'priority', 'prio', 'p'),
    tags: p('x-tags', 'tags', 'tag', 'ta'),
    delay: p('x-delay', 'delay', 'x-at', 'at', 'x-in', 'in'),
    actions: p('x-actions', 'actions', 'action'),
    click: p('x-click', 'click'),
    attach: p('x-attach', 'attach', 'a'),
    markdown: p('x-markdown', 'markdown', 'md') || ((request.headers.get('content-type') || '').startsWith('text/markdown') ? 'yes' : ''),
    filename: p('x-filename', 'filename', 'file', 'f'),
  };
}

// monta a mensagem (sem anexo de arquivo, que o Durable Object grava) e valida tudo
export function buildMessage(topic, o, at0 = Date.now()) {
  const at = parseDelay(o.delay, at0);
  const msg = { id: messageId(), time: Math.floor((at || at0) / 1000), event: 'message', topic };
  if (o.title) msg.title = String(o.title);
  const prio = parsePrio(o.priority);
  if (prio) msg.priority = prio;
  const tags = o.tags && (Array.isArray(o.tags) ? o.tags : String(o.tags).split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (tags?.length) msg.tags = tags;
  if (o.click) msg.click = String(o.click);
  const actions = parseActions(o.actions);
  if (actions?.length) msg.actions = actions;
  if (o.attach) {
    if (!/^https?:\/\//i.test(o.attach)) fail(400, 'attach precisa ser uma URL http(s)');
    msg.attachment = { name: o.filename || decodeURIComponent(new URL(o.attach).pathname.split('/').pop() || 'anexo'), url: String(o.attach) };
  }
  if (o.message !== undefined && o.message !== null && o.message !== '') msg.message = String(o.message);
  if (msg.message && new TextEncoder().encode(msg.message).length > MAX_MSG) fail(413, 'mensagem muito grande (máx 4096 bytes); envie como anexo');
  if (yes(o.markdown)) msg.content_type = 'text/markdown';
  return { msg, at };
}

// filtra o histórico por since=all|latest|<id>|<unix>|<duração>; seqOf dá a ordem local exata
export function applySince(messages, since, seqOf = () => 0) {
  if (!since || since === 'all') return messages;
  if (since === 'latest') return messages.slice(-1);
  const dur = since.match(/^(\d+)([smhd])$/);
  if (dur) return messages.filter((m) => m.time >= now() - +dur[1] * { s: 1, m: 60, h: 3600, d: 86400 }[dur[2]]);
  if (/^\d+$/.test(since)) return messages.filter((m) => m.time >= +since);
  const ref = messages.find((m) => m.id === since);
  if (ref) return messages.filter((m) => seqOf(m) > seqOf(ref));
  return messages.filter((m) => m.id.slice(0, 9) > since.slice(0, 9)); // id já expirado: compara pelo prefixo de tempo
}

export const CORS = { 'Access-Control-Allow-Origin': '*' };
export const json = (code, obj, headers = {}) => new Response(JSON.stringify(obj) + '\n', { status: code, headers: { 'Content-Type': 'application/json', ...CORS, ...headers } });
