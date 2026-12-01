'use strict';
// Charlas: servidor de chat sin dependencias externas (solo Node.js 18+).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUB = path.join(__dirname, 'public');
const DAY30 = 30 * 24 * 3600 * 1000;

let db = { users: {}, chats: {}, sessions: {} };
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch (e) {}
// Limpia los datos de Upstash aunque se hayan pegado con comillas o con el bloque .env entero
const unq = v => String(v || '').trim().replace(/^["']+|["']+$/g, '').trim();
const rawU = String(process.env.UPSTASH_REDIS_REST_URL || cfg.url || ''), rawT = String(process.env.UPSTASH_REDIS_REST_TOKEN || cfg.token || '');
const mU = /https?:\/\/[^\s"']+/.exec(rawU);
const mT = /UPSTASH_REDIS_REST_TOKEN\s*=\s*["']?([^\s"']+)/.exec(rawU + '\n' + rawT);
const RURL = mU ? mU[0] : unq(rawU);
const RTOK = mT ? mT[1] : unq(rawT.split(/\s+/)[0]);
let REDIS = !!(RURL && RTOK);
let redisError = null;
const last = {}; // clave -> último texto guardado en Redis

async function rcmd(cmds) {
  const base = RURL.replace(/\/+$/, '');
  const hdr = { Authorization: 'Bearer ' + RTOK, 'Content-Type': 'application/json' };
  const r = await fetch(base + '/pipeline', { method: 'POST', headers: hdr, body: JSON.stringify(cmds) });
  if (r.status === 404) { // plan B: un comando cada vez, por la dirección base
    const out = [];
    for (const c of cmds) {
      const r2 = await fetch(base, { method: 'POST', headers: hdr, body: JSON.stringify(c) });
      if (!r2.ok) throw new Error('Redis HTTP ' + r2.status + ' ' + (await r2.text()).slice(0, 100));
      const j = await r2.json();
      if (j.error) throw new Error(j.error);
      out.push(j.result);
    }
    return out;
  }
  if (!r.ok) throw new Error('Redis HTTP ' + r.status + ' ' + (await r.text()).slice(0, 100));
  return (await r.json()).map(x => { if (x.error) throw new Error(x.error); return x.result; });
}

async function loadDb() {
  if (REDIS) {
    const [u, se, meta] = await rcmd([['GET', 'cd:users'], ['GET', 'cd:sessions'], ['GET', 'cd:chats']]);
    if (u) db.users = JSON.parse(u);
    if (se) db.sessions = JSON.parse(se);
    last['cd:users'] = u; last['cd:sessions'] = se; last['cd:chats'] = meta;
    const codes = meta ? JSON.parse(meta) : [];
    if (codes.length) {
      const arr = await rcmd(codes.map(c => ['GET', 'cd:chat:' + c]));
      codes.forEach((c, i) => { if (arr[i]) { db.chats[c] = JSON.parse(arr[i]); last['cd:chat:' + c] = arr[i]; } });
    }
  } else {
    try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA, 'utf8'))); } catch (e) {}
  }
  Object.keys(db.sessions).forEach(t => { if (Date.now() - db.sessions[t].t > DAY30) delete db.sessions[t]; });
}

let timer = null, busy = false, again = false;
function save() { clearTimeout(timer); timer = setTimeout(flush, REDIS ? 1500 : 200); }
async function flush() {
  if (!REDIS) { const tmp = DATA + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DATA); return; }
  if (busy) { again = true; return; }
  busy = true;
  try {
    const now = { 'cd:users': JSON.stringify(db.users), 'cd:sessions': JSON.stringify(db.sessions) }, codes = Object.keys(db.chats);
    now['cd:chats'] = JSON.stringify(codes);
    codes.forEach(c => { now['cd:chat:' + c] = JSON.stringify(db.chats[c]); });
    const cmds = [];
    Object.keys(now).forEach(k => { if (last[k] !== now[k]) cmds.push(['SET', k, now[k]]); });
    Object.keys(last).forEach(k => { if (/^cd:chat:/.test(k) && !(k in now)) cmds.push(['DEL', k]); });
    if (cmds.length) { await rcmd(cmds); cmds.forEach(c => { if (c[0] === 'SET') last[c[1]] = c[2]; else delete last[c[1]]; }); }
  } catch (e) { console.error('Error guardando en Redis:', e.message); timer = setTimeout(flush, 5000); }
  busy = false;
  if (again) { again = false; save(); }
}
async function shutdown() {
  clearTimeout(timer);
  setTimeout(() => process.exit(0), 8000).unref();
  while (busy) await new Promise(r => setTimeout(r, 100));
  try { await flush(); while (busy) await new Promise(r => setTimeout(r, 100)); } catch (e) {}
  process.exit(0);
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);

async function putImg(id, buf) {
  if (REDIS) await rcmd([['SET', 'cd:img:' + id, buf.toString('base64')]]);
  else fs.writeFileSync(path.join(UPLOADS, id + '.jpg'), buf);
}
async function getImg(id) {
  if (REDIS) { const v = (await rcmd([['GET', 'cd:img:' + id]]))[0]; return v ? Buffer.from(v, 'base64') : null; }
  try { return fs.readFileSync(path.join(UPLOADS, id + '.jpg')); } catch (e) { return null; }
}

// IndexNow: la web avisa sola a Bing, Yandex y otros buscadores cuando cambia (no usa cuentas)
const INDEXNOW_KEY = '20d3b0d773ac557346ee9af63ec16f4c';
const INDEXNOW_URL = process.env.INDEXNOW_URL || 'https://api.indexnow.org/indexnow';
const SITE = (process.env.SITE_URL || process.env.RENDER_EXTERNAL_URL || 'https://chat-web-fqzl.onrender.com').replace(/\/+$/, '');
let indexnowStatus = 'sin enviar';
async function pingIndexNow() {
  try {
    const file = [path.join(PUB, 'index.html'), path.join(__dirname, 'index.html')].find(f => fs.existsSync(f));
    const h = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
    let prev = '';
    try { prev = REDIS ? ((await rcmd([['GET', 'cd:indexnow']]))[0] || '') : fs.readFileSync(DATA + '.indexnow', 'utf8'); } catch (e) {}
    if (prev === h) { indexnowStatus = 'ya enviado (la página no ha cambiado)'; return; }
    const r = await fetch(INDEXNOW_URL, {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ host: new URL(SITE).host, key: INDEXNOW_KEY, keyLocation: SITE + '/' + INDEXNOW_KEY + '.txt', urlList: [SITE + '/'] })
    });
    indexnowStatus = 'enviado, respuesta ' + r.status;
    console.log('IndexNow: ' + indexnowStatus);
    if (r.status === 200 || r.status === 202) {
      try { if (REDIS) await rcmd([['SET', 'cd:indexnow', h]]); else fs.writeFileSync(DATA + '.indexnow', h); } catch (e) {}
    }
  } catch (e) { indexnowStatus = 'error: ' + e.message; console.error('IndexNow: ' + e.message); }
}

// Contraseñas: scrypt con sal. Nunca se guardan en claro.
const hash = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
function mkpw(pw) { const salt = crypto.randomBytes(16).toString('hex'); return { salt, hash: hash(pw, salt) }; }
function chkpw(pw, r) {
  return crypto.timingSafeEqual(Buffer.from(hash(pw, r.salt), 'hex'), Buffer.from(r.hash, 'hex'));
}

// Límite de intentos (por IP) para registro y login.
const tries = new Map();
function limited(ip, max) {
  const now = Date.now(), r = tries.get(ip) || { n: 0, t: now };
  if (now - r.t > 10 * 60 * 1000) { r.n = 0; r.t = now; }
  r.n++; tries.set(ip, r);
  return r.n > (max || 15);
}
// Límite de mensajes por usuario.
const flood = new Map();
function flooded(user) {
  const now = Date.now(), a = (flood.get(user) || []).filter(t => now - t < 10000);
  a.push(now); flood.set(user, a);
  return a.length > 20;
}

const streams = {}; // código de chat -> conjunto de conexiones SSE
const UPLOADS = path.join(path.dirname(DATA), 'uploads');
try { fs.mkdirSync(UPLOADS, { recursive: true }); } catch (e) {}
function bcast(code, obj) {
  const line = 'data: ' + JSON.stringify(obj) + '\n\n';
  (streams[code] || []).forEach(r => r.write(line));
}
function dropImg(url) {
  const mm = /^\/img\/([a-f0-9]{32})\.jpg$/.exec(url || '');
  if (!mm) return;
  if (REDIS) rcmd([['DEL', 'cd:img:' + mm[1]]]).catch(() => {});
  else fs.unlink(path.join(UPLOADS, mm[1] + '.jpg'), () => {});
}

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
const fail = (res, code, msg) => send(res, code, { error: msg });

function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', c => { s += c; if (s.length > (max || 10000)) { reject(new Error('big')); req.destroy(); } });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

function newSession(name) {
  const t = crypto.randomBytes(24).toString('hex');
  db.sessions[t] = { name, t: Date.now() };
  save();
  return t;
}
function auth(req, u) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, '') || u.searchParams.get('token');
  const s = t && db.sessions[t];
  if (!s) return null;
  if (Date.now() - s.t > DAY30) { delete db.sessions[t]; return null; }
  return s.name;
}

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 6; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!db.chats[c]) return c;
  }
}
const info = c => ({ code: c.code, title: c.title, description: c.description, owner: c.owner, locked: !!c.pw, members: c.members.length, status: c.status || 'active' });

async function api(req, res, u) {
  const parts = u.pathname.slice(5).split('/').filter(Boolean), m = req.method;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  let b = {};
  if (m === 'POST' && parts[2] !== 'videos') b = await readBody(req, parts[2] === 'images' ? 600000 : 10000);

  if (parts[0] === 'health') {
    let host = null; try { host = new URL(RURL).host; } catch (e) {}
    return send(res, 200, { ok: true, almacenamiento: REDIS ? 'redis' : 'archivo', redisConfigurado: !!(RURL && RTOK), host, error: redisError, indexnow: indexnowStatus });
  }

  if (parts[0] === 'manager' && m === 'POST') {
    if (limited('mgr:' + ip, 12) || limited('mgr:all', 60)) return fail(res, 429, 'Demasiados intentos. Espera unos minutos.');
    if (!mgrCodeOk(b.code)) return fail(res, 403, 'Código incorrecto.');
    if (parts[1] === 'check') return send(res, 200, { ok: true });
    if (parts[1] === 'login') {
      const user = db.users[String(b.name || '').trim().toLowerCase()];
      if (!user || user.role !== 'manager' || !chkpw(String(b.password || ''), user.pw)) return fail(res, 400, 'Nombre o contraseña de gerente incorrectos.');
      return send(res, 200, { token: newSession(user.name), name: user.name, role: 'manager' });
    }
    if (parts[1] === 'register') {
      const name = String(b.name || '').trim(), pw = String(b.password || '');
      if (!/^[\p{L}\p{N}_ .-]{3,20}$/u.test(name)) return fail(res, 400, 'El nombre debe tener de 3 a 20 caracteres (letras, números, espacios, _ . -).');
      if (pw.length < 6 || pw.length > 100) return fail(res, 400, 'La contraseña debe tener al menos 6 caracteres.');
      if (db.users[name.toLowerCase()]) return fail(res, 409, 'Ese nombre ya está en uso.');
      if (Object.values(db.users).filter(u => u.role === 'manager').length >= 3) return fail(res, 400, 'Ya existe el máximo de cuentas de gerente (3).');
      db.users[name.toLowerCase()] = { name, pw: mkpw(pw), created: Date.now(), role: 'manager' };
      return send(res, 200, { token: newSession(name), name, role: 'manager' });
    }
    return fail(res, 404, 'No encontrado.');
  }

  if (parts[0] === 'register' && m === 'POST') {
    if (limited(ip)) return fail(res, 429, 'Demasiados intentos. Espera unos minutos.');
    const name = String(b.name || '').trim(), pw = String(b.password || '');
    if (!/^[\p{L}\p{N}_ .-]{3,20}$/u.test(name)) return fail(res, 400, 'El nombre debe tener de 3 a 20 caracteres (letras, números, espacios, _ . -).');
    if (pw.length < 6 || pw.length > 100) return fail(res, 400, 'La contraseña debe tener al menos 6 caracteres.');
    const key = name.toLowerCase();
    if (db.users[key]) return fail(res, 409, 'Ese nombre ya está en uso.');
    db.users[key] = { name, pw: mkpw(pw), created: Date.now() };
    return send(res, 200, { token: newSession(name), name });
  }
  if (parts[0] === 'login' && m === 'POST') {
    if (limited(ip, 60) || limited('n:' + String(b.name || '').trim().toLowerCase())) return fail(res, 429, 'Demasiados intentos. Espera unos minutos.');
    const user = db.users[String(b.name || '').trim().toLowerCase()];
    if (!user || !chkpw(String(b.password || ''), user.pw)) return fail(res, 400, 'Nombre o contraseña incorrectos.');
    if (user.role === 'manager') return fail(res, 400, 'Esta cuenta es de gerente. Usa el botón «Gerente».');
    return send(res, 200, { token: newSession(user.name), name: user.name });
  }

  const me = auth(req, u);
  if (!me) return fail(res, 401, 'Inicia sesión para continuar.');

  if (parts[0] === 'me') return send(res, 200, { name: me, role: isMgr(me) ? 'manager' : 'user' });

  if (parts[0] === 'admin') {
    if (!isMgr(me)) return fail(res, 403, 'Solo para el gerente.');
    if (parts[1] === 'stream' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(':ok\n\n');
      mgrStreams.add(res);
      const hb = setInterval(() => res.write(':hb\n\n'), 25000);
      req.on('close', () => { clearInterval(hb); mgrStreams.delete(res); });
      return;
    }
    if (parts[1] === 'chats' && parts.length === 2 && m === 'GET') {
      const list = Object.values(db.chats).map(c => ({ code: c.code, title: c.title, owner: c.owner, status: c.status || 'active', members: c.members.length, messages: c.messages.length, created: c.created })).sort((a, z) => z.created - a.created);
      return send(res, 200, { chats: list });
    }
    if (parts[1] === 'chats' && parts[2] && m === 'POST') {
      const chat = db.chats[parts[2].toUpperCase()];
      if (!chat) return fail(res, 404, 'Chat no encontrado.');
      if (parts[3] === 'approve') { chat.status = 'active'; save(); return send(res, 200, { ok: true }); }
      if (parts[3] === 'reject' || parts[3] === 'delete') { removeChat(chat); return send(res, 200, { ok: true }); }
      if (parts[3] === 'messages' && parts[5] === 'delete') {
        const i = chat.messages.findIndex(x => String(x.id) === parts[4]);
        if (i < 0) return fail(res, 404, 'Mensaje no encontrado.');
        const msg = chat.messages.splice(i, 1)[0];
        dropMedia(msg); save(); bcast(chat.code, { type: 'del', id: msg.id });
        return send(res, 200, { ok: true });
      }
    }
    return fail(res, 404, 'No encontrado.');
  }

  if (parts[0] === 'logout' && m === 'POST') {
    const t = (req.headers.authorization || '').replace(/^Bearer /, '');
    delete db.sessions[t]; save();
    return send(res, 200, { ok: true });
  }

  if (parts[0] === 'chats' && parts.length === 1 && m === 'GET') {
    const list = Object.values(db.chats).filter(c => c.members.includes(me)).map(c => {
      const last = c.messages[c.messages.length - 1];
      return Object.assign(info(c), { last: last ? last.t : c.created });
    }).sort((a, z) => z.last - a.last);
    return send(res, 200, { chats: list });
  }

  if (parts[0] === 'chats' && parts.length === 1 && m === 'POST') {
    const title = String(b.title || '').trim(), desc = String(b.description || '').trim(), pw = String(b.password || '');
    if (title.length < 1 || title.length > 50) return fail(res, 400, 'El nombre del chat debe tener de 1 a 50 caracteres.');
    if (desc.length > 200) return fail(res, 400, 'La descripción admite hasta 200 caracteres.');
    if (pw && (pw.length < 4 || pw.length > 50)) return fail(res, 400, 'La contraseña del chat debe tener de 4 a 50 caracteres.');
    if (Object.values(db.chats).filter(c => c.owner === me).length >= 20) return fail(res, 400, 'Has alcanzado el máximo de 20 chats creados.');
    if (!isMgr(me) && Object.values(db.chats).filter(c => c.owner === me && c.status === 'pending').length >= 3) return fail(res, 400, 'Ya tienes 3 chats esperando la aprobación del gerente.');
    const code = newCode();
    db.chats[code] = { code, title, description: desc, owner: me, pw: pw ? mkpw(pw) : null, members: [me], messages: [], next: 1, created: Date.now(), status: isMgr(me) ? 'active' : 'pending' };
    save();
    if (db.chats[code].status === 'pending') mgrBcast({ type: 'request', chat: { code, title, owner: me } });
    return send(res, 200, { chat: info(db.chats[code]) });
  }

  if (parts[0] === 'join' && m === 'POST') {
    if (limited(ip + 'j', 60)) return fail(res, 429, 'Demasiados intentos. Espera unos minutos.');
    const chat = db.chats[String(b.code || '').trim().toUpperCase()];
    if (!chat) return fail(res, 404, 'No existe ningún chat con ese código. Revisa que lo hayas escrito entero (6 letras y números).');
    if (chat.status === 'pending') return fail(res, 403, 'Este chat todavía no ha sido aprobado por el gerente.');
    if (!chat.members.includes(me)) {
      if (chat.pw && !chkpw(String(b.password || ''), chat.pw)) return fail(res, 403, b.password ? 'La contraseña del chat es incorrecta.' : 'Este chat tiene contraseña. Escríbela en la casilla de abajo.');
      if (chat.members.length >= 200) return fail(res, 400, 'El chat está lleno.');
      chat.members.push(me); save();
      bcast(chat.code, { type: 'join', user: me, members: chat.members.length });
    }
    return send(res, 200, { chat: info(chat) });
  }

  if (parts[0] === 'chats' && parts[1]) {
    const chat = db.chats[parts[1].toUpperCase()];
    if (!chat) return fail(res, 404, 'Chat no encontrado.');
    const mgr = isMgr(me);
    if (chat.status === 'pending' && !mgr) return fail(res, 403, 'Este chat está esperando la aprobación del gerente.');
    if (!chat.members.includes(me) && !mgr) return fail(res, 403, 'No eres miembro de este chat.');

    if (parts.length === 2 && m === 'GET') return send(res, 200, { chat: Object.assign(info(chat), { memberNames: chat.members }), messages: chat.messages.slice(-200) });

    const pushMsg = msg => {
      chat.messages.push(msg);
      if (chat.messages.length > 500) dropMedia(chat.messages.shift());
      save();
      bcast(chat.code, { type: 'msg', msg });
    };

    if (parts[2] === 'messages' && parts.length === 3 && m === 'POST') {
      const text = String(b.text || '').trim();
      if (!text || text.length > 1000) return fail(res, 400, 'El mensaje debe tener de 1 a 1000 caracteres.');
      if (flooded(me)) return fail(res, 429, 'Vas demasiado rápido. Espera un momento.');
      pushMsg({ id: chat.next++, user: me, text, t: Date.now(), likes: [] });
      return send(res, 200, { ok: true });
    }

    if (parts[2] === 'images' && parts.length === 3 && m === 'POST') {
      const d = String(b.data || ''), text = String(b.text || '').trim().slice(0, 300), pre = 'data:image/jpeg;base64,';
      if (d.indexOf(pre) !== 0) return fail(res, 400, 'Formato de imagen no válido.');
      const buf = Buffer.from(d.slice(pre.length), 'base64');
      if (buf.length < 100 || buf.length > 320000 || buf[0] !== 0xFF || buf[1] !== 0xD8) return fail(res, 400, 'La imagen no es válida o es demasiado grande.');
      if (flooded(me)) return fail(res, 429, 'Vas demasiado rápido. Espera un momento.');
      const id = crypto.randomBytes(16).toString('hex');
      try { await putImg(id, buf); } catch (e) { return fail(res, 500, 'No se pudo guardar la imagen.'); }
      pushMsg({ id: chat.next++, user: me, text, img: '/img/' + id + '.jpg', t: Date.now(), likes: [] });
      return send(res, 200, { ok: true });
    }

    if (parts[2] === 'videos' && parts.length === 3 && m === 'POST') {
      const LIM = 5300000, MSG = 'El vídeo es demasiado grande (máximo 5 MB, unos 10 a 15 segundos).';
      if ((+req.headers['content-length'] || 0) > LIM) return fail(res, 413, MSG);
      if (flooded(me)) return fail(res, 429, 'Vas demasiado rápido. Espera un momento.');
      let buf; try { buf = await readRaw(req, LIM); } catch (e) { return fail(res, 413, MSG); }
      const ftyp = buf.length > 12 && buf.slice(4, 8).toString('latin1') === 'ftyp';
      const webm = buf.length > 4 && buf[0] === 0x1A && buf[1] === 0x45 && buf[2] === 0xDF && buf[3] === 0xA3;
      if (!ftyp && !webm) return fail(res, 400, 'Formato de vídeo no válido (usa MP4, MOV o WebM).');
      const ext = webm ? 'webm' : (buf.slice(8, 12).toString('latin1') === 'qt  ' ? 'mov' : 'mp4');
      const name = crypto.randomBytes(16).toString('hex') + '.' + ext;
      try { await putVid(name, buf); } catch (e) { return fail(res, 500, 'No se pudo guardar el vídeo.'); }
      let text = ''; try { text = decodeURIComponent(String(req.headers['x-caption'] || '')).trim().slice(0, 300); } catch (e) {}
      pushMsg({ id: chat.next++, user: me, text, vid: '/vid/' + name, t: Date.now(), likes: [] });
      return send(res, 200, { ok: true });
    }

    if (parts[2] === 'messages' && parts[4] === 'like' && m === 'POST') {
      const msg = chat.messages.find(x => String(x.id) === parts[3]);
      if (!msg) return fail(res, 404, 'Mensaje no encontrado.');
      if (!msg.img && !msg.vid) return fail(res, 400, 'Solo se puede dar me gusta a imágenes y vídeos.');
      msg.likes = msg.likes || [];
      const i = msg.likes.indexOf(me);
      if (i >= 0) msg.likes.splice(i, 1); else msg.likes.push(me);
      save();
      bcast(chat.code, { type: 'like', id: msg.id, likes: msg.likes });
      return send(res, 200, { likes: msg.likes });
    }

    if (parts[2] === 'stream' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(':ok\n\n');
      const set = streams[chat.code] || (streams[chat.code] = new Set());
      set.add(res);
      const hb = setInterval(() => res.write(':hb\n\n'), 25000);
      req.on('close', () => { clearInterval(hb); set.delete(res); });
      return;
    }

    if (parts[2] === 'leave' && m === 'POST') {
      chat.members = chat.members.filter(x => x !== me);
      if (!chat.members.length) { chat.messages.forEach(dropMedia); delete db.chats[chat.code]; }
      save();
      return send(res, 200, { ok: true });
    }
  }
  fail(res, 404, 'No encontrado.');
}

const MIME = { '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const STATIC = ['index.html', 'robots.txt'];
function serve(p, res) {
  const name = p === '/' ? 'index.html' : p.replace(/^\//, '');
  if (STATIC.indexOf(name) < 0) return fail(res, 404, 'No encontrado.');
  const f = [path.join(PUB, name), path.join(__dirname, name)].find(x => fs.existsSync(x));
  if (!f) return fail(res, 404, 'No encontrado.');
  fs.readFile(f, (e, d) => {
    if (e) return fail(res, 404, 'No encontrado.');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' });
    res.end(d);
  });
}

// ---- Gerente ----
const MGR_SALT = 'bfd16af23226a598577cc3aa7915e99d';
const MGR_HASH = '6ab010f97c2801d9f3bdbbb92cb16db65d939d3e71a8c110afba1d811f588fa4';
function mgrCodeOk(c) {
  c = String(c || '');
  if (process.env.MANAGER_CODE) { const a = Buffer.from(c), b = Buffer.from(process.env.MANAGER_CODE); return a.length === b.length && crypto.timingSafeEqual(a, b); }
  return crypto.timingSafeEqual(crypto.scryptSync(c, MGR_SALT, 32), Buffer.from(MGR_HASH, 'hex'));
}
const isMgr = name => { const u = db.users[String(name || '').toLowerCase()]; return !!(u && u.role === 'manager'); };
const mgrStreams = new Set();
function mgrBcast(obj) { const line = 'data: ' + JSON.stringify(obj) + '\n\n'; mgrStreams.forEach(r => r.write(line)); }

// ---- Vídeos ----
const vcache = new Map();
function vcacheSet(k, b) {
  vcache.set(k, b);
  let tot = 0; vcache.forEach(v => { tot += v.length; });
  while (tot > 40e6 && vcache.size > 1) { const k0 = vcache.keys().next().value; tot -= vcache.get(k0).length; vcache.delete(k0); }
}
async function putVid(name, buf) {
  if (REDIS) await rcmd([['SET', 'cd:vid:' + name, buf.toString('base64')]]);
  else fs.writeFileSync(path.join(UPLOADS, name), buf);
}
async function getVid(name) {
  if (vcache.has(name)) return vcache.get(name);
  let b = null;
  if (REDIS) { const v = (await rcmd([['GET', 'cd:vid:' + name]]))[0]; b = v ? Buffer.from(v, 'base64') : null; }
  else { try { b = fs.readFileSync(path.join(UPLOADS, name)); } catch (e) {} }
  if (b) vcacheSet(name, b);
  return b;
}
function dropVid(url) {
  const mm = /^\/vid\/([a-f0-9]{32}\.(?:mp4|mov|webm))$/.exec(url || '');
  if (!mm) return;
  vcache.delete(mm[1]);
  if (REDIS) rcmd([['DEL', 'cd:vid:' + mm[1]]]).catch(() => {}); else fs.unlink(path.join(UPLOADS, mm[1]), () => {});
}
function dropMedia(m) { if (m) { dropImg(m.img); dropVid(m.vid); } }
function removeChat(chat) {
  chat.messages.forEach(dropMedia);
  bcast(chat.code, { type: 'chatdeleted' });
  const set = streams[chat.code]; if (set) { set.forEach(r => r.end()); delete streams[chat.code]; }
  delete db.chats[chat.code]; save();
}
function readRaw(req, max) {
  return new Promise((resolve, reject) => {
    const parts = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > max) { reject(new Error('big')); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}
async function serveVid(req, p, res) {
  const mm = /^\/vid\/([a-f0-9]{32}\.(mp4|mov|webm))$/.exec(p);
  if (!mm) return fail(res, 404, 'No encontrado.');
  let buf; try { buf = await getVid(mm[1]); } catch (e) { return fail(res, 500, 'Error al leer el vídeo.'); }
  if (!buf) return fail(res, 404, 'No encontrado.');
  const type = mm[2] === 'webm' ? 'video/webm' : mm[2] === 'mov' ? 'video/quicktime' : 'video/mp4';
  const base = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' };
  const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (rg && (rg[1] || rg[2])) {
    const a = rg[1] === '' ? Math.max(0, buf.length - +rg[2]) : +rg[1];
    const z = rg[1] !== '' && rg[2] !== '' ? Math.min(+rg[2], buf.length - 1) : buf.length - 1;
    if (a >= buf.length || a > z) { res.writeHead(416, { 'Content-Range': 'bytes */' + buf.length }); return res.end(); }
    res.writeHead(206, Object.assign({ 'Content-Range': 'bytes ' + a + '-' + z + '/' + buf.length, 'Content-Length': z - a + 1 }, base));
    return res.end(buf.slice(a, z + 1));
  }
  res.writeHead(200, Object.assign({ 'Content-Length': buf.length }, base));
  res.end(buf);
}

function serveImg(p, res) {
  const mm = /^\/img\/([a-f0-9]{32})\.jpg$/.exec(p);
  if (!mm) return fail(res, 404, 'No encontrado.');
  getImg(mm[1]).then(d => {
    if (!d) return fail(res, 404, 'No encontrado.');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    res.end(d);
  }).catch(() => fail(res, 500, 'Error al leer la imagen.'));
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    api(req, res, u).catch(() => { if (!res.headersSent) fail(res, 400, 'Petición no válida.'); });
  } else if (u.pathname === '/' + INDEXNOW_KEY + '.txt') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(INDEXNOW_KEY);
  } else if (u.pathname.startsWith('/vid/')) serveVid(req, u.pathname, res);
  else if (u.pathname.startsWith('/img/')) serveImg(u.pathname, res);
  else serve(u.pathname, res);
});
loadDb().catch(async e => {
  if (!REDIS) throw e;
  redisError = e.message;
  console.error('No se pudo conectar con Redis (' + e.message + '). Se usan archivos: los datos se perderán al reiniciar.');
  REDIS = false;
  db = { users: {}, chats: {}, sessions: {} };
  await loadDb();
}).then(() => server.listen(PORT, () => { console.log('CHAT DGP escuchando en http://localhost:' + PORT + (REDIS ? ' (datos en Redis)' : ' (datos en archivo)')); if (process.env.RENDER || process.env.INDEXNOW) setTimeout(pingIndexNow, +process.env.INDEXNOW_DELAY_MS || 15000); }))
  .catch(e => { console.error('No se pudo cargar la base de datos:', e.message); process.exit(1); });
