'use strict';
// Charlas: servidor de chat sin dependencias externas (solo Node.js 18+).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA = process.env.DATA_FILE || path.join(__dirname, 'data.json');
const PUB = path.join(__dirname, 'public');
const DAY30 = 30 * 24 * 3600 * 1000;

let db = { users: {}, chats: {}, sessions: {} };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA, 'utf8'))); } catch (e) {}

let timer = null;
function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    const tmp = DATA + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db));
    fs.renameSync(tmp, DATA);
  }, 200);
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
  if (mm) fs.unlink(path.join(UPLOADS, mm[1] + '.jpg'), () => {});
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
const info = c => ({ code: c.code, title: c.title, description: c.description, owner: c.owner, locked: !!c.pw, members: c.members.length });

async function api(req, res, u) {
  const parts = u.pathname.slice(5).split('/').filter(Boolean), m = req.method;
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress).split(',')[0].trim();
  let b = {};
  if (m === 'POST') b = await readBody(req, parts[2] === 'images' ? 1000000 : 10000);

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
    return send(res, 200, { token: newSession(user.name), name: user.name });
  }

  const me = auth(req, u);
  if (!me) return fail(res, 401, 'Inicia sesión para continuar.');

  if (parts[0] === 'me') return send(res, 200, { name: me });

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
    const code = newCode();
    db.chats[code] = { code, title, description: desc, owner: me, pw: pw ? mkpw(pw) : null, members: [me], messages: [], next: 1, created: Date.now() };
    save();
    return send(res, 200, { chat: info(db.chats[code]) });
  }

  if (parts[0] === 'join' && m === 'POST') {
    if (limited(ip + 'j', 60)) return fail(res, 429, 'Demasiados intentos. Espera unos minutos.');
    const chat = db.chats[String(b.code || '').trim().toUpperCase()];
    if (!chat) return fail(res, 404, 'No existe ningún chat con ese código.');
    if (!chat.members.includes(me)) {
      if (chat.pw && !chkpw(String(b.password || ''), chat.pw)) return fail(res, 403, 'La contraseña del chat es incorrecta.');
      if (chat.members.length >= 200) return fail(res, 400, 'El chat está lleno.');
      chat.members.push(me); save();
      bcast(chat.code, { type: 'join', user: me, members: chat.members.length });
    }
    return send(res, 200, { chat: info(chat) });
  }

  if (parts[0] === 'chats' && parts[1]) {
    const chat = db.chats[parts[1].toUpperCase()];
    if (!chat) return fail(res, 404, 'Chat no encontrado.');
    if (!chat.members.includes(me)) return fail(res, 403, 'No eres miembro de este chat.');

    if (parts.length === 2 && m === 'GET') return send(res, 200, { chat: Object.assign(info(chat), { memberNames: chat.members }), messages: chat.messages.slice(-200) });

    const pushMsg = msg => {
      chat.messages.push(msg);
      if (chat.messages.length > 500) dropImg(chat.messages.shift().img);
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
      if (buf.length < 100 || buf.length > 600000 || buf[0] !== 0xFF || buf[1] !== 0xD8) return fail(res, 400, 'La imagen no es válida o es demasiado grande.');
      if (flooded(me)) return fail(res, 429, 'Vas demasiado rápido. Espera un momento.');
      const id = crypto.randomBytes(16).toString('hex');
      fs.writeFileSync(path.join(UPLOADS, id + '.jpg'), buf);
      pushMsg({ id: chat.next++, user: me, text, img: '/img/' + id + '.jpg', t: Date.now(), likes: [] });
      return send(res, 200, { ok: true });
    }

    if (parts[2] === 'messages' && parts[4] === 'like' && m === 'POST') {
      const msg = chat.messages.find(x => String(x.id) === parts[3]);
      if (!msg) return fail(res, 404, 'Mensaje no encontrado.');
      if (!msg.img) return fail(res, 400, 'Solo se puede dar me gusta a las imágenes.');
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
      if (!chat.members.length) { chat.messages.forEach(x => dropImg(x.img)); delete db.chats[chat.code]; }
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

function serveImg(p, res) {
  const mm = /^\/img\/([a-f0-9]{32})\.jpg$/.exec(p);
  if (!mm) return fail(res, 404, 'No encontrado.');
  fs.readFile(path.join(UPLOADS, mm[1] + '.jpg'), (e, d) => {
    if (e) return fail(res, 404, 'No encontrado.');
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' });
    res.end(d);
  });
}

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    api(req, res, u).catch(() => { if (!res.headersSent) fail(res, 400, 'Petición no válida.'); });
  } else if (u.pathname.startsWith('/img/')) serveImg(u.pathname, res);
  else serve(u.pathname, res);
}).listen(PORT, () => console.log('Charlas escuchando en http://localhost:' + PORT));
