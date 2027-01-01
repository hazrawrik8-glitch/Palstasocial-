/* =====================================================================
   PALSTASOCIAL — main server (real app)
   Zero dependencies. Needs Node.js 18 or newer.  Start:  node server.js
   All settings live in the .env file (copy .env.example to .env).
   ===================================================================== */
'use strict';
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

/* ---------- settings (.env) ---------- */
(function loadEnv() {
  const f = path.join(__dirname, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
})();
const ENV = process.env;
const PORT = +ENV.PORT || 3000;
const PUBLIC_URL = (ENV.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const DATA_DIR = path.resolve(ENV.DATA_DIR || path.join(__dirname, 'data'));
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const OWNER_U = 'palstasocial';
const OWNER_PASSWORD = ENV.OWNER_PASSWORD || '';
const OWNER_EMAIL = (ENV.OWNER_EMAIL || '').trim().toLowerCase();
const OWNER_CONFIGURED = OWNER_PASSWORD.length >= 16 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(OWNER_EMAIL);
const CF = { id: ENV.CF_APP_ID || '', secret: ENV.CF_SECRET || '', env: ENV.CF_ENV === 'sandbox' ? 'sandbox' : 'production' };
CF.base = CF.env === 'sandbox' ? 'https://sandbox.cashfree.com/pg' : 'https://api.cashfree.com/pg';
if (ENV.CF_BASE) CF.base = ENV.CF_BASE; // only for testing
CF.on = !!(CF.id && CF.secret);
const RATE = +ENV.INR_PER_USD || 85;
/* UPI IDs (money goes straight to the bank linked to them) */
const UPI_GPAY = ENV.UPI_ID_GPAY || '', UPI_PHONEPE = ENV.UPI_ID_PHONEPE || '';
const UPI_MAIN = ENV.UPI_ID || UPI_GPAY;
const PAYEE = ENV.PAYEE_NAME || 'Palstasocial.in';
const SECURE = PUBLIC_URL.startsWith('https://');
if (!OWNER_CONFIGURED) console.warn('OWNER LOGIN DISABLED: configure OWNER_PASSWORD (16+ characters) and OWNER_EMAIL in environment variables.');
const DAY = 864e5, HR = 36e5;

/* ---------- prices (the server decides, never the browser) ---------- */
const PRICES = {
  plus: { usd: 199, inr: 169, label: 'Plus · 1 month' },
  pro: { usd: 599, inr: 509, label: 'Creator Pro · 1 month' },
  boost1: { usd: 99, inr: 84, days: 1, label: 'Boost · 1 day' },
  boost3: { usd: 249, inr: 212, days: 3, label: 'Boost · 3 days' },
  boost7: { usd: 499, inr: 424, days: 7, label: 'Boost · 7 days' },
  intlBoost: { usd: 2100, inr: 1785 }
};

/* ---------- durable database: Supabase in production, local JSON for development ---------- */
fs.mkdirSync(MEDIA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SB_URL = (ENV.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = ENV.SUPABASE_SERVICE_ROLE_KEY || '';
const SB_BUCKET = ENV.SUPABASE_STORAGE_BUCKET || 'media';
if (!!SB_URL !== !!SB_KEY) throw new Error('Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or leave both empty.');
const REMOTE_STORAGE = !!(SB_URL && SB_KEY);
let db;
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) } catch { db = null }
if (!db || typeof db !== 'object') db = {};
function normalizeDb(value) {
  const x = value && typeof value === 'object' ? value : {};
  for (const k of ['users', 'accounts', 'sessions', 'chats', 'orders', 'uploads', 'utrs']) if (!x[k] || typeof x[k] !== 'object') x[k] = {};
  for (const k of ['posts', 'comments', 'notes', 'ledger', 'banned', 'reports']) if (!Array.isArray(x[k])) x[k] = [];
  x.ads = x.ads || { views: 0, clicks: 0 }; x.cfg = x.cfg || { freshHours: 24 }; x.rev = x.rev || 1;
  return x;
}
db = normalizeDb(db);
async function sbRequest(resource, options = {}) {
  const r = await fetch(`${SB_URL}${resource}`, { ...options, headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, ...(options.headers || {}) } });
  if (!r.ok) throw new Error(`Supabase request failed (${r.status}): ${(await r.text()).slice(0, 300)}`);
  if (r.status === 204) return null;
  const text = await r.text(); return text ? JSON.parse(text) : null;
}
let remoteSave = Promise.resolve();
async function persistDb() {
  const snapshot = JSON.stringify(db);
  const tmp = DB_FILE + '.tmp';
  try { fs.writeFileSync(tmp, snapshot); fs.renameSync(tmp, DB_FILE) } catch (e) { console.error('Local backup save failed', e.message) }
  if (REMOTE_STORAGE) {
    remoteSave = remoteSave.then(() => sbRequest('/rest/v1/palsta_state?on_conflict=id', { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ id: 'main', data: JSON.parse(snapshot), updated_at: new Date().toISOString() }) })).catch(e => console.error('Supabase database save failed:', e.message));
    await remoteSave;
  }
}
let saveT = null;
function save() {
  db.rev++;
  if (saveT) return;
  saveT = setTimeout(() => { saveT = null; persistDb().catch(e => console.error('Save failed:', e.message)); }, 300);
}
async function flushSave() {
  if (saveT) { clearTimeout(saveT); saveT = null; }
  await persistDb();
}
async function initializeDatabase() {
  if (REMOTE_STORAGE) {
    const rows = await sbRequest('/rest/v1/palsta_state?select=data&id=eq.main');
    if (rows && rows.length && rows[0].data) db = normalizeDb(rows[0].data);
    else await sbRequest('/rest/v1/palsta_state?on_conflict=id', { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ id: 'main', data: db, updated_at: new Date().toISOString() }) });
  }
  db = normalizeDb(db);
  if (!db.users[OWNER_U]) db.users[OWNER_U] = { ...blankUser('Palstasocial'), bio: 'Official Palstasocial account 👑', onboarded: true };
  Object.assign(db.users[OWNER_U], { plan: 'pro', planUntil: Date.now() + 3650 * DAY });
  db.accounts[OWNER_U] = db.accounts[OWNER_U] || { email: OWNER_EMAIL };
  if (OWNER_CONFIGURED) db.accounts[OWNER_U].email = OWNER_EMAIL;
  await persistDb();
}
process.on('SIGTERM', () => { flushSave().finally(() => process.exit(0)); });
process.on('SIGINT', () => { flushSave().finally(() => process.exit(0)); });

const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const dk = t => { const d = new Date(t); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') };
const str = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const cleanName = s => String(s || '').trim().toLowerCase().replace(/\s+/g, '.').replace(/[^a-z0-9._]/g, '').replace(/\.{2,}/g, '.').replace(/^\.|\.$/g, '').slice(0, 20);
const emailOk = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e);
const blankUser = n => ({ name: n, bio: '', website: '', location: '', pic: '', follows: [], followAt: {}, saved: [], plan: 'free', planUntil: 0, seenStories: [], joined: Date.now(), onboarded: false, hideBanner: 0, alertsSeen: 0 });
const post = id => db.posts.find(p => p.id === id);
const totalViews = p => Object.values(p.views || {}).reduce((a, b) => a + b, 0);
const note = (u, icon, text, pid) => { db.notes.unshift({ id: uid(), u, t: Date.now(), icon, text, pid }); if (db.notes.length > 5000) db.notes.length = 5000 };
const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K' : String(n);

/* owner account always exists and is always monetised */
if (!db.users[OWNER_U]) db.users[OWNER_U] = { ...blankUser('Palstasocial'), bio: 'Official Palstasocial account 👑', onboarded: true };
Object.assign(db.users[OWNER_U], { plan: 'pro', planUntil: Date.now() + 3650 * DAY });
db.accounts[OWNER_U] = db.accounts[OWNER_U] || { email: OWNER_EMAIL };
if (OWNER_CONFIGURED) db.accounts[OWNER_U].email = OWNER_EMAIL;

/* ---------- passwords & sessions ---------- */
function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) { return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex') }
function checkPw(pw, h) { if (!h) return false; const [s, k] = h.split(':'); const a = Buffer.from(crypto.scryptSync(pw, s, 32).toString('hex')), b = Buffer.from(k); return a.length === b.length && crypto.timingSafeEqual(a, b) }
const same = (a, b) => { a = Buffer.from(String(a)); b = Buffer.from(String(b)); return a.length === b.length && crypto.timingSafeEqual(a, b) };
function cookies(req) { const o = {}; for (const c of (req.headers.cookie || '').split(';')) { const i = c.indexOf('='); if (i > 0) try { o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()) } catch { } } return o }
function session(req) { const sid = cookies(req).sid; const s = sid && db.sessions[sid]; if (!s) return null; if (Date.now() - s.t > 60 * DAY) { delete db.sessions[sid]; return null } s.sid = sid; return s }
function startSession(res, u, extra = {}) {
  const sid = crypto.randomBytes(24).toString('hex');
  db.sessions[sid] = { u, t: Date.now(), ...extra }; save();
  res.setHeader('Set-Cookie', `sid=${sid}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 86400}${SECURE ? '; Secure' : ''}`);
}
function endSession(req, res) { const s = session(req); if (s) delete db.sessions[s.sid]; res.setHeader('Set-Cookie', `sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${SECURE ? '; Secure' : ''}`); save() }
// clean very old sessions daily
setInterval(() => { const now = Date.now(); for (const k in db.sessions) if (now - db.sessions[k].t > 60 * DAY) delete db.sessions[k] }, DAY);

/* simple attempt limiter */
const tries = new Map();
function limited(key, max, ms) { const now = Date.now(); const t = (tries.get(key) || []).filter(x => now - x < ms); tries.set(key, t); return t.length >= max }
function fail(key) { const t = tries.get(key) || []; t.push(Date.now()); tries.set(key, t) }
const ipOf = req => (String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || req.socket.remoteAddress || '?');

/* ---------- Google & Apple sign-in (ID token verification) ---------- */
const jwksCache = {};
async function jwks(url) { const c = jwksCache[url]; if (c && Date.now() - c.t < 6 * HR) return c.keys; const r = await fetch(url); if (!r.ok) throw new Error('Could not reach the sign-in service'); const j = await r.json(); jwksCache[url] = { t: Date.now(), keys: j.keys }; return j.keys }
async function verifyJwt(token, url, issuers, aud) {
  const parts = String(token || '').split('.'); if (parts.length !== 3) throw new Error('Bad sign-in token');
  const head = JSON.parse(Buffer.from(parts[0], 'base64url')), body = JSON.parse(Buffer.from(parts[1], 'base64url'));
  if (head.alg !== 'RS256') throw new Error('Bad sign-in token');
  const jwk = (await jwks(url)).find(k => k.kid === head.kid); if (!jwk) throw new Error('Sign-in key not found, try again');
  const ok = crypto.verify('RSA-SHA256', Buffer.from(parts[0] + '.' + parts[1]), crypto.createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('Sign-in token signature is invalid');
  if (!issuers.includes(body.iss)) throw new Error('Sign-in token is from the wrong issuer');
  if ((Array.isArray(body.aud) ? !body.aud.includes(aud) : body.aud !== aud)) throw new Error('Sign-in token is for another app');
  if (!body.exp || body.exp * 1000 < Date.now() - 60e3) throw new Error('Sign-in expired, try again');
  return body;
}
function freeUsername(base) { let u = cleanName(base); if (u.length < 3) u = (u + 'user').slice(0, 8); if (u === OWNER_U) u = u + '1'; let n = u, i = 1; while (db.users[n]) n = (u.slice(0, 16) + (++i)); return n }
function ssoUser(kind, sub, email, name) {
  for (const [u, a] of Object.entries(db.accounts)) if (a[kind] === sub) return u;
  if (email) for (const [u, a] of Object.entries(db.accounts)) if (u !== OWNER_U && a.email === email) { a[kind] = sub; save(); return u }
  const u = freeUsername(email ? email.split('@')[0] : kind + sub.slice(-6));
  db.users[u] = blankUser(name || u); db.accounts[u] = { email: email || '', [kind]: sub };
  note(u, '👋', 'Welcome to Palstasocial! Post your first reel — it gets shown first for ' + db.cfg.freshHours + ' hours.'); save();
  return u;
}

/* ---------- effects of a confirmed payment ---------- */
function applyPay(e) {
  if (e.applied) return; e.applied = true;
  if (e.kind === 'plan') { const u = db.users[e.u]; if (u) e.prev = { plan: u.plan, planUntil: u.planUntil } }
  if (e.kind === 'boost') { const p = post(e.meta.pid); if (p) e.prev = { boostUntil: p.boostUntil || 0 } }
  if (e.kind === 'plan') { const u = db.users[e.u]; if (!u) return; const active = u.planUntil > Date.now(), rank = { free: 0, plus: 1, pro: 2 }; const keep = active && (rank[u.plan] || 0) >= rank[e.meta.plan]; if (!keep) u.plan = e.meta.plan; u.planUntil = Math.max(Date.now(), keep ? u.planUntil : 0) + 30 * DAY; note(e.u, '⭐', `${e.title} is active. Thank you!`) }
  if (e.kind === 'boost') { const p = post(e.meta.pid); if (!p) return; const now = Date.now(); if (!(p.boostUntil > now)) { p.boostStart = now; p.boostBase = totalViews(p) } p.boostUntil = Math.max(now, p.boostUntil || 0) + e.meta.days * DAY; p.boostDone = false; note(e.u, '🚀', `Your boost is live for ${e.meta.days} day${e.meta.days > 1 ? 's' : ''}.`, p.id) }
}
function undoPay(e) {
  if (!e.applied) return; e.applied = false;
  if (e.kind === 'plan') { const u = db.users[e.u]; if (u) Object.assign(u, e.prev || { plan: 'free', planUntil: 0 }) }
  if (e.kind === 'boost') { const p = post(e.meta.pid); if (p) p.boostUntil = (e.prev && e.prev.boostUntil) || 0 }
}
/* what is being bought → server price */
function priceItem(u, it, region) {
  it = it || {};
  if (it.kind === 'plan') { const pl = PRICES[it.plan]; if (!pl || !['plus', 'pro'].includes(it.plan)) throw new Error('Unknown plan');
    return { kind: 'plan', title: pl.label, meta: { plan: it.plan }, usd: pl.usd, inr: region === 'intl' ? Math.round(pl.usd / 100 * RATE) : pl.inr } }
  if (it.kind === 'boost') { const b = PRICES[it.boost]; if (!b || !/^boost[137]$/.test(it.boost)) throw new Error('Unknown boost'); const p = post(it.pid); if (!p || p.u !== u) throw new Error('Pick one of your own posts to boost');
    const pr = region === 'intl' ? PRICES.intlBoost : b; return { kind: 'boost', title: b.label, meta: { pid: p.id, days: b.days }, usd: pr.usd, inr: pr.inr } }
  throw new Error('Unknown item');
}

/* ---------- Cashfree ---------- */
async function cfApi(method, p, body) {
  const r = await fetch(CF.base + p, { method, headers: { 'Content-Type': 'application/json', 'x-api-version': '2025-01-01', 'x-client-id': CF.id, 'x-client-secret': CF.secret }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.message || ('Cashfree error ' + r.status));
  return j;
}
async function cfCheck(orderId) {
  const o = db.orders[orderId]; if (!o) throw new Error('Unknown order');
  if (o.status === 'paid') return 'paid';
  const j = await cfApi('GET', '/orders/' + encodeURIComponent(orderId));
  if (j.order_status === 'PAID') {
    o.status = 'paid';
    if (!db.ledger.some(e => e.ref === 'CF:' + orderId)) { const e = { id: uid(), t: Date.now(), kind: o.kind, u: o.u, usd: o.usd, inr: o.inr, cur: o.cur, status: 'paid', ref: 'CF:' + orderId, gw: 'cashfree', meta: o.meta, title: o.title }; db.ledger.unshift(e); applyPay(e) }
    save(); return 'paid';
  }
  if (['EXPIRED', 'TERMINATED'].includes(j.order_status)) { o.status = 'failed'; save(); return 'failed' }
  return 'pending';
}

/* ---------- what each person is allowed to see ---------- */
const PUBLIC_FIELDS = ['name', 'bio', 'website', 'location', 'pic', 'plan', 'planUntil', 'follows', 'followAt', 'joined'];
function stateFor(s) {
  const me = s && db.users[s.u] ? s.u : null, owner = !!(s && s.owner && me === OWNER_U);
  const now = Date.now();
  const posts = db.posts.filter(p => p.kind !== 'story' || now - p.t < DAY).slice(0, 800);
  const ids = new Set(posts.map(p => p.id));
  const users = {};
  for (const [u, x] of Object.entries(db.users)) {
    if (!owner && u !== me && db.banned.includes(u)) continue;
    const o = {}; for (const k of PUBLIC_FIELDS) o[k] = x[k];
    o.saved = []; o.seenStories = []; o.supporting = []; o.payoutUpi = '';
    if (u === me) Object.assign(o, { saved: x.saved || [], seenStories: x.seenStories || [], onboarded: !!x.onboarded, hideBanner: x.hideBanner || 0, alertsSeen: x.alertsSeen || 0, email: (db.accounts[u] || {}).email || '' });
    if (owner) o.email = (db.accounts[u] || {}).email || '';
    users[u] = o;
  }
  const chats = {};
  if (me) for (const [k, v] of Object.entries(db.chats)) if (k.split('|').includes(me)) chats[k] = v.slice(-300);
  return {
    v: 4, srv: true, rev: db.rev, me, ownerOn: owner, ownerReturn: !!(s && s.ret),
    users,
    posts: posts.filter(p => users[p.u]).map(p => ({ ...p, viewers: me && (p.viewers || []).includes(me) ? [me] : [], sim: 0 })),
    comments: db.comments.filter(c => ids.has(c.pid)),
    chats,
    notes: me ? db.notes.filter(n => n.u === me).slice(0, 100) : [],
    ledger: owner ? db.ledger.slice(0, 1000) : db.ledger.filter(e => e.u === me).slice(0, 100),
    payouts: [],
    ads: owner ? db.ads : { views: 0, clicks: 0 },
    banned: owner ? db.banned : [],
    reports: owner ? db.reports.slice(0, 200) : [],
    cfg: { freshHours: db.cfg.freshHours, demoAudience: false }
  };
}

/* ---------- actions ---------- */
const viewSeen = new Map();
function milestone(p) { const tot = totalViews(p); const m = [100, 500, 1000, 5000, 10000, 50000, 100000, 1e6].filter(x => tot >= x).pop() || 0; if (m > (p.ms || 0)) { p.ms = m; note(p.u, '🎉', `Your ${p.kind === 'reel' ? 'reel' : 'post'} just passed ${fmt(m)} views!`, p.id) } }
function addViews(p, n) { const k = dk(Date.now()); p.views = p.views || {}; p.views[k] = (p.views[k] || 0) + n; milestone(p) }
function removeMedia(m) { if (m && m.startsWith('/m/')) { const name = path.basename(m), meta = db.uploads[name]; if (meta && meta.remote && REMOTE_STORAGE) { sbRequest('/storage/v1/object/' + encodeURIComponent(SB_BUCKET), { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [name] }) }).catch(e => console.error('Remote media delete failed:', e.message)); } else { const f = path.join(MEDIA_DIR, name); fs.unlink(f, () => {}); } delete db.uploads[name]; } }
function deleteUser(v) {
  for (const p of db.posts) if (p.u === v) removeMedia(p.media);
  const gone = new Set(db.posts.filter(p => p.u === v).map(p => p.id));
  db.posts = db.posts.filter(p => p.u !== v); db.comments = db.comments.filter(c => c.u !== v && !gone.has(c.pid));
  for (const x of Object.values(db.users)) { x.follows = (x.follows || []).filter(f => f !== v); if (x.followAt) delete x.followAt[v] }
  for (const p of db.posts) { if (p.reacts) delete p.reacts[v]; if (p.poll && p.poll.votes) delete p.poll.votes[v] }
  for (const k of Object.keys(db.chats)) if (k.split('|').includes(v)) delete db.chats[k];
  for (const [sid, s] of Object.entries(db.sessions)) if (s.u === v) delete db.sessions[sid];
  db.notes = db.notes.filter(n => n.u !== v);
  delete db.users[v]; delete db.accounts[v];
}
const ck = (a, b) => [a, b].sort().join('|');

const ACT = {
  prefs(u, b) { const x = db.users[u]; if (b.hideBanner) x.hideBanner = Date.now(); if (b.onboarded) x.onboarded = true; if (b.alertsSeen) x.alertsSeen = Date.now(); if (Array.isArray(b.seenStories)) x.seenStories = b.seenStories.filter(v => db.users[v]).slice(-200) },
  react(u, b) { const p = post(b.id); if (!p) throw 404; p.reacts = p.reacts || {}; if (b.on) p.reacts[u] = { e: 'heart', t: Date.now() }; else delete p.reacts[u] },
  vote(u, b) { const p = post(b.id); if (!p || !p.poll) throw 404; const i = +b.i; if (!(i >= 0 && i < p.poll.opts.length)) throw 400; p.poll.votes[u] = i },
  save(u, b) { const x = db.users[u], p = post(b.id); if (!p) throw 404; x.saved = (x.saved || []).filter(v => v !== b.id); if (b.on) x.saved.push(b.id) },
  comment(u, b) { const p = post(b.id), t = str(b.text, 300); if (!p) throw 404; if (!t) throw 400; db.comments.push({ id: uid(), pid: p.id, u, text: t, t: Date.now() }) },
  delComment(u, b, own) { const c = db.comments.find(c => c.id === b.id); if (!c) return; const p = post(c.pid); if (c.u !== u && !own && !(p && p.u === u)) throw 403; db.comments = db.comments.filter(x => x.id !== b.id) },
  follow(u, b) { const x = db.users[u], v = b.u; if (!db.users[v] || v === u) throw 400; x.follows = (x.follows || []).filter(f => f !== v); x.followAt = x.followAt || {}; if (b.on) { x.follows.push(v); x.followAt[v] = Date.now() } },
  send(u, b) { const t = str(b.text, 1000); if (!t || !db.users[b.to] || b.to === u) throw 400; if (db.banned.includes(b.to) && u !== OWNER_U) throw 400; const k = ck(u, b.to); (db.chats[k] = db.chats[k] || []).push({ u, text: t, t: Date.now() }); if (db.chats[k].length > 2000) db.chats[k].splice(0, db.chats[k].length - 2000) },
  view(u, b) { const p = post(b.id); if (!p || p.u === u || p.kind === 'story') return false; const k = u + '|' + p.id, now = Date.now(); if (now - (viewSeen.get(k) || 0) < 30 * 60e3) return false; viewSeen.set(k, now); p.viewers = p.viewers || []; if (!p.viewers.includes(u)) { p.viewers.push(u); p.uniq = p.viewers.length } addViews(p, 1) },
  post(u, b) {
    const kind = ['post', 'reel', 'story', 'poll'].includes(b.kind) ? b.kind : 'post';
    let media = '', mtype = '';
    if (b.media && kind !== 'poll') { const f = path.basename(String(b.media)); const up = db.uploads[f]; if (!up || up.u !== u) throw new Error('Upload not found, try again'); media = '/m/' + f; mtype = up.type }
    const text = str(b.text, 2200);
    if (kind === 'reel' && mtype !== 'video') throw new Error('A reel needs a video');
    let poll = null;
    if (kind === 'poll') { const opts = (Array.isArray(b.poll && b.poll.opts) ? b.poll.opts : []).map(x => str(x, 80)).filter(Boolean).slice(0, 4); const q = str(b.poll && b.poll.q, 200); if (!q || opts.length < 2) throw new Error('A poll needs a question and 2 options'); poll = { q, opts, votes: {} } }
    if ((kind === 'post' || kind === 'story') && !text && !media) throw new Error('Write something or add a photo/video');
    const p = { id: uid(), u, kind: kind === 'post' && mtype === 'video' ? 'reel' : kind, text, media, mtype, bg: media ? 0 : Math.max(0, Math.min(9, +b.bg || 0)), motion: 1 + Math.floor(Math.random() * 5), poll, t: Date.now(), views: {}, uniq: 0, viewers: [], reacts: {}, sim: 0, simT: Date.now(), boostUntil: 0, boostStart: 0, boostBase: 0, ms: 0 };
    db.posts.unshift(p); if (db.uploads[path.basename(media)]) db.uploads[path.basename(media)].used = true; return { id: p.id, kind: p.kind };
  },
  editCap(u, b, own) { const p = post(b.id); if (!p) throw 404; if (p.u !== u && !own) throw 403; p.text = str(b.text, 2200) },
  delPost(u, b, own) { const p = post(b.id); if (!p) return; if (p.u !== u && !own) throw 403; removeMedia(p.media); db.posts = db.posts.filter(x => x.id !== p.id); db.comments = db.comments.filter(c => c.pid !== p.id) },
  report(u, b) { const p = post(b.id); if (!p) return; db.reports.unshift({ id: uid(), t: Date.now(), by: u, pid: p.id, of: p.u, reason: str(b.reason, 40) }); if (db.reports.length > 1000) db.reports.length = 1000 },
  profile(u, b) {
    const x = db.users[u]; const name = str(b.name, 40), web = str(b.website, 200);
    if (!name) throw new Error('Please enter your name.'); if (web && !/^https?:\/\/\S+\.\S+/i.test(web)) throw new Error('Website should start with https://');
    Object.assign(x, { name, bio: str(b.bio, 300), website: web, location: str(b.location, 60) });
    if (b.pic === '') x.pic = '';
    else if (b.pic) { const f = path.basename(String(b.pic)); const up = db.uploads[f]; if (!up || up.u !== u || up.type !== 'image') throw new Error('Photo upload not found'); if (x.pic && x.pic !== '/m/' + f) removeMedia(x.pic); x.pic = '/m/' + f; up.used = true }
  },
  adView() { db.ads.views++ }, adClick() { db.ads.clicks++ },
  deleteAccount(u) { if (u === OWNER_U) throw new Error('The owner account cannot be deleted'); deleteUser(u); return { loggedOut: true } },
  upiClaim(u, b) {
    if (!UPI_MAIN) throw new Error('UPI payments are not set up yet');
    const utr = String(b.utr || '').replace(/\D/g, ''); if (utr.length !== 12) throw new Error('Please enter the 12-digit UPI reference number.');
    if (db.utrs[utr]) throw new Error('This reference number was already used.');
    const it = priceItem(u, b.item, 'in'); db.utrs[utr] = u;
    db.ledger.unshift({ id: uid(), t: Date.now(), kind: it.kind, u, usd: it.usd, inr: it.inr, cur: 'INR', status: 'pending', ref: utr, gw: 'upi', meta: it.meta, title: it.title });
    note(OWNER_U, '💸', `New UPI payment to check: ₹${it.inr} from @${u} (UTR ${utr})`);
  },
  /* ----- owner only ----- */
  o_verify(u, b) { const e = db.ledger.find(x => x.id === b.id); if (!e) throw 404; if (b.st === 'paid') { e.status = 'paid'; applyPay(e); note(e.u, '✅', `Your payment for ${e.title} was confirmed.`) } else { e.status = 'rejected'; undoPay(e); if (e.gw === 'upi') delete db.utrs[e.ref]; note(e.u, '⚠️', `Your payment for ${e.title} could not be confirmed. Contact support if you paid.`) } },
  o_ban(u, b) { if (b.u === OWNER_U || !db.users[b.u]) throw 400; const i = db.banned.indexOf(b.u); if (i >= 0) db.banned.splice(i, 1); else { db.banned.push(b.u); for (const [sid, s] of Object.entries(db.sessions)) if (s.u === b.u && !s.ret) delete db.sessions[sid] } },
  o_pro(u, b) { const x = db.users[b.u]; if (!x || b.u === OWNER_U) throw 400; if (x.plan === 'pro' && x.planUntil > Date.now()) { x.plan = 'free'; x.planUntil = 0 } else { x.plan = 'pro'; x.planUntil = Date.now() + 3650 * DAY; note(b.u, '🎁', 'Palstasocial gave you Creator Pro for free ✓') } },
  o_delUser(u, b) { if (b.u === OWNER_U || !db.users[b.u]) throw 400; deleteUser(b.u) },
  o_freeBoost(u, b) { const p = post(b.id); if (!p) throw 404; const e = { kind: 'boost', u: p.u, meta: { pid: p.id, days: Math.max(1, Math.min(30, +b.days || 7)) }, title: 'Free boost' }; applyPay(e) },
  o_views(u, b) { const p = post(b.id); if (!p) throw 404; addViews(p, 1000) },
  o_broadcast(u, b) { const t = str(b.text, 500); if (!t) throw 400; for (const v in db.users) if (v !== OWNER_U) note(v, '📢', 'Palstasocial: ' + t); return { sent: Object.keys(db.users).length - 1 } },
  o_fresh(u, b) { const h = +b.h; if (![12, 24, 48, 72].includes(h)) throw 400; db.cfg.freshHours = h },
  o_reportDone(u, b) { db.reports = db.reports.filter(r => r.id !== b.id) }
};

/* ---------- HTTP helpers ---------- */
function send(res, code, obj, headers = {}) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(b) }
function readBody(req, max = 1e6) { return new Promise((ok, no) => { let n = 0; const ch = []; req.on('data', c => { n += c.length; if (n > max) { no(Object.assign(new Error('Too big'), { code: 413 })); req.destroy() } else ch.push(c) }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', no) }) }
async function json(req) { const b = await readBody(req); try { return JSON.parse(b.toString('utf8') || '{}') } catch { return {} } }
const MIME = { '.jpg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4', '.3gp': 'video/3gpp', '.html': 'text/html; charset=utf-8' };
const EXT_OF = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/webm': '.webm', 'video/quicktime': '.mov', 'video/x-m4v': '.m4v', 'video/3gpp': '.3gp' };

function serveMedia(req, res, name) {
  const f = path.join(MEDIA_DIR, path.basename(name));
  fs.stat(f, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end() }
    const type = MIME[path.extname(f).toLowerCase()] || 'application/octet-stream';
    const range = req.headers.range, h = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff' };
    if (range) {
      const m = range.match(/bytes=(\d*)-(\d*)/); let s = m && m[1] ? +m[1] : 0, e = m && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
      if (m && !m[1] && m[2]) { s = Math.max(0, st.size - +m[2]); e = st.size - 1 }
      if (s >= st.size || e >= st.size || s > e) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); return res.end() }
      res.writeHead(206, { ...h, 'Content-Range': `bytes ${s}-${e}/${st.size}`, 'Content-Length': e - s + 1 });
      return fs.createReadStream(f, { start: s, end: e }).pipe(res);
    }
    res.writeHead(200, { ...h, 'Content-Length': st.size }); fs.createReadStream(f).pipe(res);
  });
}

let indexCache = null;
function indexHtml() {
  if (!indexCache || ENV.NODE_ENV !== 'production') {
    const raw = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');
    const cfg = { upi: UPI_MAIN, upiGpay: UPI_GPAY, upiPhonePe: UPI_PHONEPE, payeeName: PAYEE, cashfree: CF.on, cfMode: CF.env, google: ENV.GOOGLE_CLIENT_ID || '', apple: ENV.APPLE_SERVICES_ID || '', url: PUBLIC_URL, rate: RATE };
    indexCache = raw.replace('<script>', `<script>window.SERVER_CFG=${JSON.stringify(cfg).replace(/</g, '\\u003c')};</script>\n<script>`);
  }
  return indexCache;
}

/* ---------- routes ---------- */
async function handle(req, res) {
  const u = new URL(req.url, 'http://x'), p = u.pathname, M = req.method;
  res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  if (M === 'GET' && p === '/manifest.webmanifest') { res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'manifest.webmanifest'))); }
  if (M === 'GET' && p === '/sw.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'sw.js'))); }
  if (M === 'GET' && p === '/icon.svg') { res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'public, max-age=86400' }); return res.end(fs.readFileSync(path.join(__dirname, 'public', 'icon.svg'))); }
  if (M === 'GET' && (p === '/' || p === '/index.html')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' }); return res.end(indexHtml()) }
  if (M === 'GET' && p.startsWith('/m/')) {
    const name = path.basename(p.slice(3)), meta = db.uploads[name];
    if (meta && meta.remote && REMOTE_STORAGE) {
      // The existing Supabase `media` bucket is private. Issue a short-lived
      // signed URL instead of redirecting to a public URL that cannot work.
      try {
        const signed = await sbRequest('/storage/v1/object/sign/' + encodeURIComponent(SB_BUCKET) + '/' + encodeURIComponent(name), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expiresIn: 3600 })
        });
        const signedPath = signed && (signed.signedURL || signed.signedUrl);
        if (!signedPath) throw new Error('Supabase did not return a signed media URL');
        const storagePath = signedPath.startsWith('/storage/v1/') ? signedPath : '/storage/v1' + (signedPath.startsWith('/') ? signedPath : '/' + signedPath);
        const location = new URL(storagePath, SB_URL).toString();
        res.writeHead(302, { Location: location, 'Cache-Control': 'private, no-store' }); return res.end();
      } catch (e) { console.error('Media URL signing failed:', e.message); res.writeHead(502, { 'Cache-Control': 'no-store' }); return res.end('Media temporarily unavailable'); }
    }
    return serveMedia(req, res, name);
  }
  if (M === 'GET' && p === '/health') return send(res, 200, { ok: true });
  if (!p.startsWith('/api/')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('Not found') }

  // block cross-site form posts (CSRF): browser requests must come from our own site
  if (M === 'POST' && p !== '/api/cashfree/webhook') { const o = req.headers.origin; if (o && o !== PUBLIC_URL && o !== `http://${req.headers.host}` && o !== `https://${req.headers.host}`) return send(res, 403, { error: 'Bad origin' }) }

  const s = session(req), ip = ipOf(req);
  const meU = s && db.users[s.u] ? s.u : null;

  if (M === 'GET' && p === '/api/state') { if (meU) s.t = Date.now(); const since = +u.searchParams.get('rev'); if (since && since === db.rev) return send(res, 200, { same: true, rev: db.rev }); return send(res, 200, stateFor(meU ? s : null)) }

  /* ----- sign up / log in ----- */
  if (M === 'POST' && p === '/api/auth/register') {
    if (limited('reg' + ip, 10, HR)) return send(res, 429, { error: 'Too many sign-ups from here. Try again later.' });
    const b = await json(req); const email = str(b.email, 120).toLowerCase(), pw = String(b.password || ''), un = cleanName(b.username), name = str(b.name, 40);
    if (!emailOk(email)) return send(res, 400, { error: 'Please enter a valid email.' });
    if (pw.length < 8) return send(res, 400, { error: 'Password must be at least 8 characters.' });
    if (un.length < 3) return send(res, 400, { error: 'Username needs at least 3 letters or numbers.' });
    if (un === OWNER_U || db.users[un]) return send(res, 400, { error: 'That username is taken.' });
    if (email === OWNER_EMAIL || Object.values(db.accounts).some(a => a.email === email)) return send(res, 400, { error: 'An account with this email already exists. Log in instead.' });
    fail('reg' + ip);
    db.users[un] = blankUser(name || un); db.accounts[un] = { email, pass: hashPw(pw) };
    note(un, '👋', 'Welcome to Palstasocial! Post your first reel — it gets shown first for ' + db.cfg.freshHours + ' hours.');
    startSession(res, un); return send(res, 200, { ok: true });
  }
  if (M === 'POST' && p === '/api/auth/login') {
    if (limited('login' + ip, 10, 15 * 60e3)) return send(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
    const b = await json(req); const id = str(b.id, 120).toLowerCase(), pw = String(b.password || '');
    let un = db.accounts[cleanName(id)] && !id.includes('@') ? cleanName(id) : Object.keys(db.accounts).find(k => db.accounts[k].email === id);
    if (un === OWNER_U) un = null; // owner uses Owner login
    if (!un || !checkPw(pw, db.accounts[un].pass)) { fail('login' + ip); return send(res, 400, { error: 'Wrong email/username or password.' }) }
    if (db.banned.includes(un)) return send(res, 403, { error: 'This account has been blocked by Palstasocial.' });
    startSession(res, un); return send(res, 200, { ok: true });
  }
  if (M === 'POST' && p === '/api/auth/google') {
    if (!ENV.GOOGLE_CLIENT_ID) return send(res, 400, { error: 'Google login is not set up yet.' });
    const b = await json(req);
    try { const t = await verifyJwt(b.credential, 'https://www.googleapis.com/oauth2/v3/certs', ['accounts.google.com', 'https://accounts.google.com'], ENV.GOOGLE_CLIENT_ID);
      const email = t.email_verified ? String(t.email || '').toLowerCase() : ''; const un = ssoUser('google', t.sub, email === OWNER_EMAIL ? '' : email, str(t.name, 40));
      if (db.banned.includes(un)) return send(res, 403, { error: 'This account has been blocked by Palstasocial.' });
      if (db.users[un] && t.picture && !db.users[un].pic) db.users[un].pic = String(t.picture);
      startSession(res, un); return send(res, 200, { ok: true });
    } catch (e) { return send(res, 400, { error: e.message }) }
  }
  if (M === 'POST' && p === '/api/auth/apple') {
    if (!ENV.APPLE_SERVICES_ID) return send(res, 400, { error: 'Apple login is not set up yet.' });
    const b = await json(req);
    try { const t = await verifyJwt(b.id_token, 'https://appleid.apple.com/auth/keys', ['https://appleid.apple.com'], ENV.APPLE_SERVICES_ID);
      const email = String(t.email || '').toLowerCase(); const name = str([b.firstName, b.lastName].filter(Boolean).join(' '), 40);
      const un = ssoUser('apple', t.sub, email === OWNER_EMAIL ? '' : email, name);
      if (db.banned.includes(un)) return send(res, 403, { error: 'This account has been blocked by Palstasocial.' });
      startSession(res, un); return send(res, 200, { ok: true });
    } catch (e) { return send(res, 400, { error: e.message }) }
  }
  if (M === 'POST' && p === '/api/auth/owner') {
    if (!OWNER_CONFIGURED) return send(res, 503, { error: 'Owner login is not configured. Set OWNER_PASSWORD (16+ characters) and OWNER_EMAIL in your hosting environment.' });
    if (limited('owner' + ip, 5, 10 * 60e3) || limited('ownerAll', 30, HR)) return send(res, 429, { error: 'Too many wrong tries. Wait and try again later.' });
    const b = await json(req);
    if (b.step === 1) { if (!same(String(b.password || ''), OWNER_PASSWORD)) { fail('owner' + ip); fail('ownerAll'); return send(res, 400, { error: 'Wrong password.' }) } return send(res, 200, { ok: true }) }
    const pwOk = same(String(b.password || ''), OWNER_PASSWORD), emOk = same(String(b.email || '').trim().toLowerCase(), OWNER_EMAIL);
    if (!pwOk) { fail('owner' + ip); fail('ownerAll'); return send(res, 400, { error: 'Wrong password.' }) }
    if (!emOk) { fail('owner' + ip); fail('ownerAll'); return send(res, 403, { error: '⛔ This email is not the owner. Access denied.' }) }
    if (s) delete db.sessions[s.sid];
    startSession(res, OWNER_U, { owner: true }); return send(res, 200, { ok: true });
  }
  if (M === 'POST' && p === '/api/auth/logout') {
    if (s && s.ret && db.sessions[s.ret]) { const back = s.ret; delete db.sessions[s.sid]; res.setHeader('Set-Cookie', `sid=${back}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 86400}${SECURE ? '; Secure' : ''}`); save(); return send(res, 200, { ok: true, owner: true }) }
    endSession(req, res); return send(res, 200, { ok: true });
  }

  /* ----- Cashfree webhook (Cashfree → us) ----- */
  if (M === 'POST' && p === '/api/cashfree/webhook') {
    const raw = (await readBody(req)).toString('utf8');
    if (!CF.on) return send(res, 200, { ok: true });
    const ts = req.headers['x-webhook-timestamp'] || '', sig = req.headers['x-webhook-signature'] || '';
    const exp = crypto.createHmac('sha256', CF.secret).update(ts + raw).digest('base64');
    if (!sig || !same(sig, exp)) return send(res, 401, { error: 'Bad signature' });
    let id = ''; try { const j = JSON.parse(raw); id = j && j.data && j.data.order && j.data.order.order_id } catch { }
    if (id && db.orders[id]) { try { await cfCheck(id) } catch (e) { console.error('Webhook check failed', e.message) } }
    return send(res, 200, { ok: true });
  }

  /* ----- everything below needs a logged-in person ----- */
  if (!meU) return send(res, 401, { error: 'Please log in again.' });
  if (db.banned.includes(meU) && !s.ret) { endSession(req, res); return send(res, 403, { error: 'This account has been blocked by Palstasocial.' }) }
  const isOwner = !!(s.owner && meU === OWNER_U);

  if (M === 'POST' && p === '/api/upload') {
    if (limited('up' + meU, 60, HR)) return send(res, 429, { error: 'Too many uploads. Try again in a while.' });
    const type = String(req.headers['content-type'] || '').split(';')[0].toLowerCase(); const ext = EXT_OF[type];
    if (!ext) return send(res, 400, { error: 'Only photos (JPG, PNG, WebP, GIF) and videos (MP4, MOV, WebM) can be uploaded.' });
    const max = type.startsWith('video/') ? 50 * 1048576 : 15 * 1048576;
    if (+req.headers['content-length'] > max) return send(res, 413, { error: type.startsWith('video/') ? 'Videos must be 50 MB or less.' : 'Photos must be 15 MB or less.' });
    const name = uid() + ext, f = path.join(MEDIA_DIR, name), tmp = f + '.part';
    let n = 0, tooBig = false; const out = fs.createWriteStream(tmp);
    req.on('data', c => { n += c.length; if (n > max && !tooBig) { tooBig = true; req.unpipe(out); out.destroy(); fs.unlink(tmp, () => { }); send(res, 413, { error: 'File is too big.' }) } });
    req.pipe(out);
    out.on('finish', async () => { if (tooBig) return; if (!n) { fs.unlink(tmp, () => {}); return send(res, 400, { error: 'Empty file' }); } try { if (REMOTE_STORAGE) { const bytes = fs.readFileSync(tmp); await sbRequest('/storage/v1/object/' + encodeURIComponent(SB_BUCKET) + '/' + encodeURIComponent(name), { method: 'POST', headers: { 'Content-Type': type, 'x-upsert': 'false' }, body: bytes }); fs.unlink(tmp, () => {}); } else { fs.renameSync(tmp, f); } fail('up' + meU); db.uploads[name] = { u: meU, type: type.startsWith('video/') ? 'video' : 'image', t: Date.now(), size: n, ...(REMOTE_STORAGE ? { remote: true } : {}) }; save(); send(res, 200, { media: '/m/' + name }); } catch (e) { fs.unlink(tmp, () => {}); console.error('Media upload failed:', e.message); send(res, 502, { error: 'Could not save media to permanent storage. Please try again.' }); } });
    out.on('error', () => { if (!tooBig) send(res, 500, { error: 'Upload failed' }) });
    return;
  }

  if (M === 'POST' && p === '/api/act') {
    const b = await json(req); const a = String(b.a || '');
    const fn = Object.prototype.hasOwnProperty.call(ACT, a) ? ACT[a] : null; if (!fn) return send(res, 400, { error: 'Unknown action' });
    if (a.startsWith('o_') && !isOwner) return send(res, 403, { error: 'Owner only' });
    if (limited('act' + meU, 600, 60e3) && !isOwner) return send(res, 429, { error: 'Slow down a little.' });
    fail('act' + meU);
    try { const out = fn(meU, b, isOwner); if (out === false) return send(res, 200, { ok: true }); save();
      if (out && out.loggedOut) endSession(req, res);
      return send(res, 200, { ok: true, ...(out || {}) }) }
    catch (e) { const code = typeof e === 'number' ? e : 400; return send(res, code, { error: typeof e === 'number' ? ({ 400: 'Not allowed', 403: 'You can’t do that', 404: 'It was deleted' })[e] || 'Error' : e.message }) }
  }

  if (M === 'POST' && p === '/api/owner/as') {
    if (!isOwner) return send(res, 403, { error: 'Owner only' });
    const b = await json(req); if (!db.users[b.u] || b.u === OWNER_U) return send(res, 400, { error: 'User not found' });
    startSession(res, b.u, { ret: s.sid }); return send(res, 200, { ok: true });
  }

  /* ----- payments ----- */
  if (M === 'POST' && p === '/api/pay/cf-create') {
    if (!CF.on) return send(res, 400, { error: 'Card payments are not set up yet.' });
    if (limited('cf' + meU, 20, HR)) return send(res, 429, { error: 'Too many payment attempts. Try later.' });
    fail('cf' + meU);
    const b = await json(req); const region = b.region === 'intl' ? 'intl' : 'in';
    if (region === 'intl') return send(res, 400, { error: 'International payments are coming soon.' });
    try {
      const it = priceItem(meU, b.item, region); const id = 'PS_' + uid();
      const cur = region === 'intl' ? 'USD' : 'INR', amount = region === 'intl' ? it.usd / 100 : it.inr;
      const phone = String(b.phone || '').replace(/\D/g, '').slice(-10);
      const o = await cfApi('POST', '/orders', {
        order_id: id, order_amount: +amount.toFixed(2), order_currency: cur,
        customer_details: { customer_id: ('u_' + meU).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 50), customer_phone: phone.length === 10 ? phone : '9999999999', ...((db.accounts[meU] || {}).email ? { customer_email: db.accounts[meU].email } : {}) },
        order_meta: { return_url: PUBLIC_URL + '/?cf_order={order_id}', ...(SECURE ? { notify_url: PUBLIC_URL + '/api/cashfree/webhook' } : {}) },
        order_note: (it.title + ' @' + meU).slice(0, 200)
      });
      db.orders[id] = { u: meU, kind: it.kind, meta: it.meta, title: it.title, usd: it.usd, inr: it.inr, cur, t: Date.now(), status: 'created' }; save();
      return send(res, 200, { order_id: id, payment_session_id: o.payment_session_id, mode: CF.env });
    } catch (e) { return send(res, 400, { error: e.message }) }
  }
  if (M === 'POST' && p === '/api/pay/cf-status') {
    const b = await json(req); const o = db.orders[b.order_id];
    if (!o || (o.u !== meU && !isOwner)) return send(res, 404, { error: 'Order not found' });
    try { return send(res, 200, { status: await cfCheck(b.order_id) }) } catch (e) { return send(res, 400, { error: e.message }) }
  }
  return send(res, 404, { error: 'Not found' });
}

/* ---------- background jobs ---------- */
setInterval(() => { const now = Date.now(); let ch = false;
  for (const p of db.posts) if (p.boostUntil && p.boostUntil < now && !p.boostDone) { p.boostDone = true; ch = true; note(p.u, '🚀', `Your boost finished: +${fmt(totalViews(p) - (p.boostBase || 0))} views.`, p.id) }
  db.posts = db.posts.filter(p => { if (p.kind === 'story' && now - p.t > 2 * DAY) { removeMedia(p.media); ch = true; return false } return true });
  for (const [f, up] of Object.entries(db.uploads)) if (!up.used && now - up.t > DAY) { if (up.remote && REMOTE_STORAGE) sbRequest('/storage/v1/object/' + encodeURIComponent(SB_BUCKET), { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prefixes: [f] }) }).catch(e => console.error('Remote cleanup failed:', e.message)); else fs.unlink(path.join(MEDIA_DIR, f), () => {}); delete db.uploads[f]; ch = true }
  for (const [k, t] of viewSeen) if (now - t > HR) viewSeen.delete(k);
  if (ch) save() }, 60e3);

(async () => {
  if (REMOTE_STORAGE) console.log('Persistent Supabase database and media storage enabled.');
  await initializeDatabase();
  http.createServer((req, res) => handle(req, res).catch(e => { console.error(e); if (!res.headersSent) send(res, e.code === 413 ? 413 : 500, { error: e.code === 413 ? 'Too big' : 'Server error' }) }))
    .listen(PORT, () => console.log(`Palstasocial running on ${PUBLIC_URL} (port ${PORT}) · Storage: ${REMOTE_STORAGE ? 'Supabase' : 'local disk'} · Owner login: ${OWNER_CONFIGURED ? 'configured' : 'disabled'} · Cashfree: ${CF.on ? CF.env : 'off'} · UPI: ${UPI_MAIN ? 'configured' : 'off'} · Google: ${ENV.GOOGLE_CLIENT_ID ? 'on' : 'off'} · Apple: ${ENV.APPLE_SERVICES_ID ? 'on' : 'off'}`));
})().catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
