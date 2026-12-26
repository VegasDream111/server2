// GiftsUP «Ракетка»: общий раунд для всех игроков.
// Запуск: npm i && PORT=8080 BOT_TOKEN=123:abc ADMIN_KEY=секрет node server.js   (за nginx/Caddy с TLS → wss://)
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = +process.env.PORT || 8080;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const SPEED = 0.17;                 // тот же CR_SPEED, что в index.html
const WAIT_MS = +process.env.WAIT_MS || 6000, PAUSE_MS = 3500;
const MIN_BET = 1, MAX_BET = 100000;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
// Точка вылета выводится из seed; клиенту заранее отдаётся только sha256(seed).
function crashFrom(seed) {
  const r = parseInt(sha(seed + ':crash').slice(0, 13), 16) / 2 ** 52;
  return Math.min(500, Math.max(1.01, Math.floor(.99 / (1 - r) * 100) / 100));
}
function verifyInit(initData) {       // проверка подписи Telegram initData
  try {
    if (!BOT_TOKEN || !initData) return null;
    const p = new URLSearchParams(initData), hash = p.get('hash'); p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    if (crypto.createHmac('sha256', key).update(str).digest('hex') !== hash) return null;
    const u = JSON.parse(p.get('user')); return { id: 'tg' + u.id, nm: u.username || u.first_name || 'user' };
  } catch { return null; }
}

// ===================================================================
//  HTTP API: промокоды, админ-панель, статистика, рефералы
//  Переменные окружения (Render → Environment):
//    ADMIN_KEY     — секретный ключ входа в админ-панель (обязательно, длинный и случайный)
//    BOT_TOKEN     — токен бота (проверка подписи Telegram)
//    BOT_USERNAME  — имя бота без @ (для реферальной ссылки)
//    APP_SHORT_NAME— (необязательно) short name мини-приложения для ссылки t.me/бот/приложение
//    DATA_DIR      — папка для db.json (на Render подключите Disk и укажите его путь, иначе данные сотрутся при перезапуске)
//    ALLOWED_ORIGIN— (необязательно) адрес сайта игры для CORS, по умолчанию *
//    WEB_ONE_PER_IP— 1 (по умолчанию): с сайта один и тот же промокод активируется один раз с одного IP; 0 — выключить
// ===================================================================
const fs = require('fs');
const path = require('path');
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const BOT_USERNAME = (process.env.BOT_USERNAME || '').replace(/^@/, '');
const APP_SHORT_NAME = process.env.APP_SHORT_NAME || '';
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const WEB_ONE_PER_IP = process.env.WEB_ONE_PER_IP !== '0';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SPENT_MAX_STEP = 50e6;                  // максимум роста «потрачено» за один запрос, ₽
const REF_REWARD = 100;                       // GRAM рефереру и приглашённому
const ADMIN_TTL = 12 * 3600 * 1000;

// ---------- хранилище (JSON-файл, запись атомарная) ----------
let db = { promos: {}, players: {}, events: [] };
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
try { const d = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); db = Object.assign(db, d); } catch {}
let saveT = null;
function saveNow() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(DB_FILE + '.tmp', JSON.stringify(db)); fs.renameSync(DB_FILE + '.tmp', DB_FILE); }
  catch (e) { console.error('db save error:', e.message); }
}
function save() { if (!saveT) saveT = setTimeout(() => { saveT = null; saveNow(); }, 1000); }
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { saveNow(); process.exit(0); });

// ---------- вспомогательное ----------
function verifyInitFull(initData) {           // подпись Telegram + свежесть (7 суток)
  try {
    if (!BOT_TOKEN || !initData) return null;
    const p = new URLSearchParams(initData), hash = p.get('hash'); p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', key).update(str).digest('hex');
    if (!hash || calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
    const ad = +p.get('auth_date'); if (!ad || Date.now() / 1000 - ad > 7 * 86400) return null;
    const u = JSON.parse(p.get('user'));
    const name = u.username ? '@' + u.username : [u.first_name, u.last_name].filter(Boolean).join(' ') || 'user';
    const dn = String(u.first_name || u.username || 'Игрок').slice(0, 20);
    return { id: 'tg' + u.id, raw: String(u.id), name, dn, web: false };
  } catch { return null; }
}
function identify(body) {
  const init = typeof body.initData === 'string' ? body.initData : '';
  if (init) {
    if (!BOT_TOKEN) return { err: 'На сервере не задан BOT_TOKEN' };
    const u = verifyInitFull(init); return u || { err: 'Не удалось проверить аккаунт Telegram. Откройте игру заново' };
  }
  const w = body.webId;
  if (typeof w === 'string' && /^[A-Za-z0-9]{8,64}$/.test(w)) return { id: 'web:' + w, raw: 'web:' + w.slice(0, 10), name: 'Web ' + w.slice(0, 6), dn: 'Web ' + w.slice(0, 4), web: true };
  return { err: 'Не удалось определить игрока. Обновите страницу' };
}
function player(u) {
  let p = db.players[u.id];
  if (!p) p = db.players[u.id] = { id: u.id, raw: u.raw, name: u.name, web: !!u.web, visits: 0, caseOpens: 0, invited: 0, earned: 0, pending: 0, promoUses: 0, firstSeen: Date.now(), lastSeen: Date.now(), referredBy: null, refClaimed: false, spent: 0, dn: u.dn || u.name };
  p.name = u.name; p.dn = u.dn || p.dn || u.name; if (typeof p.spent !== 'number') p.spent = 0; p.lastSeen = Date.now(); return p;
}
function logEvent(p, event) { db.events.unshift({ id: p.raw, name: p.name, event, at: Date.now() }); if (db.events.length > 300) db.events.length = 300; }
const rl = new Map();
function limited(ip, key, max, ms) {
  const k = key + ':' + ip, now = Date.now(); let e = rl.get(k);
  if (!e || e.reset < now) e = { n: 0, reset: now + ms }; e.n++; rl.set(k, e); return e.n > max;
}
setInterval(() => { const now = Date.now(); for (const [k, e] of rl) if (e.reset < now) rl.delete(k); }, 60000).unref();
const clientIp = req => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// ---------- админ-токен (подписанный, переживает перезапуск) ----------
const adminSecret = () => crypto.createHash('sha256').update('admin-token:' + ADMIN_KEY).digest();
function makeToken() { const pl = Buffer.from(JSON.stringify({ exp: Date.now() + ADMIN_TTL, n: crypto.randomBytes(8).toString('hex') })).toString('base64url'); return pl + '.' + crypto.createHmac('sha256', adminSecret()).update(pl).digest('base64url'); }
function checkToken(tok) {
  try {
    if (!ADMIN_KEY || !tok) return false;
    const [pl, sig] = tok.split('.'), exp = crypto.createHmac('sha256', adminSecret()).update(pl).digest('base64url');
    if (!sig || sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return false;
    return JSON.parse(Buffer.from(pl, 'base64url').toString()).exp > Date.now();
  } catch { return false; }
}

// ---------- маршруты ----------
const routes = {};
const ok = (extra) => Object.assign({ ok: true }, extra || {});
const fail = (status, error) => ({ status, body: { ok: false, error } });

routes['POST /api/promo/redeem'] = (req, b, ip) => {
  if (limited(ip, 'redeem', 20, 60000)) return fail(429, 'Слишком много попыток. Подождите минуту');
  const u = identify(b); if (u.err) return fail(400, u.err);
  const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const pr = db.promos[code];
  if (!code || !pr) return fail(404, 'Промокод не найден');
  pr.redeemedBy = pr.redeemedBy || [];
  if (pr.redeemedBy.includes(u.id)) return ok({ rewardType: pr.rewardType, amount: pr.amount, alreadyRedeemed: true });
  if (!pr.active) return fail(400, 'Промокод отключён');
  if (pr.used >= pr.limit) return fail(400, 'Лимит активаций исчерпан');
  if (u.web && WEB_ONE_PER_IP) {
    pr.ips = pr.ips || [];
    const h = sha('ip:' + ip).slice(0, 16);
    if (pr.ips.includes(h)) return fail(400, 'С этого устройства промокод уже активирован');
    pr.ips.push(h);
  }
  const p = player(u);
  pr.redeemedBy.push(u.id); pr.used++; p.promoUses++; save();
  return ok({ rewardType: pr.rewardType, amount: pr.amount, alreadyRedeemed: false });
};

routes['POST /api/track'] = (req, b, ip) => {
  if (limited(ip, 'track', 60, 60000)) return fail(429, 'Слишком часто');
  const u = identify(b); if (u.err) return fail(400, u.err);
  const ev = b.event === 'case_open' ? 'case_open' : b.event === 'sync' ? 'sync' : 'visit';
  const p = player(u);
  const sp = Math.round(+b.spent * 100) / 100;      // всего потрачено в ₽ (считает клиент; растёт только вверх)
  if (Number.isFinite(sp) && sp > p.spent) p.spent = Math.min(sp, p.spent + SPENT_MAX_STEP, 1e12);
  if (ev === 'visit') p.visits++; else if (ev === 'case_open') p.caseOpens++;
  if (ev !== 'sync') logEvent(p, ev);
  save(); return ok();
};

routes['POST /api/top'] = (req, b, ip) => {                 // публичный топ по сумме трат (₽)
  if (limited(ip, 'top', 30, 60000)) return fail(429, 'Слишком часто');
  const me = identify(b), meId = me.err ? '' : me.id;
  const sorted = Object.values(db.players).filter(p => p.spent > 0).sort((a, c) => c.spent - a.spent);
  const top = sorted.slice(0, 20).map((p, i) => ({ rank: i + 1, name: p.dn || p.name, spent: Math.round(p.spent), me: p.id === meId }));
  const idx = sorted.findIndex(p => p.id === meId);
  return ok({ top, me: idx < 0 ? null : { rank: idx + 1, spent: Math.round(sorted[idx].spent) }, total: sorted.length });
};

routes['POST /api/referral/register'] = (req, b, ip) => {
  if (limited(ip, 'ref', 40, 60000)) return fail(429, 'Слишком часто');
  const u = identify(b); if (u.err) return fail(400, u.err);
  if (u.web) return fail(400, 'Рефералы доступны только в Telegram');
  const p = player(u);
  const m = /^ref_?(\d{3,15})$/.exec(String(b.startParam || ''));
  if (m && !p.referredBy && !p.refClaimed && p.caseOpens === 0 && 'tg' + m[1] !== u.id) {
    const r = db.players['tg' + m[1]];
    if (r) { p.referredBy = r.raw; r.invited++; save(); }
  }
  const link = BOT_USERNAME ? `https://t.me/${BOT_USERNAME}${APP_SHORT_NAME ? '/' + APP_SHORT_NAME : ''}?startapp=ref_${u.raw}` : '';
  return ok({ link, invited: p.invited, earned: p.earned });
};
routes['POST /api/referral/claim'] = (req, b, ip) => {       // друг открыл первый кейс
  if (limited(ip, 'ref', 40, 60000)) return fail(429, 'Слишком часто');
  const u = identify(b); if (u.err) return fail(400, u.err);
  const p = db.players[u.id];
  if (!p || u.web || !p.referredBy || p.refClaimed) return ok({ granted: false });
  p.refClaimed = true;
  const r = db.players['tg' + p.referredBy];
  if (r) { r.pending += REF_REWARD; r.earned += REF_REWARD; }
  save(); return ok({ granted: true, amount: REF_REWARD });
};
routes['POST /api/referral/collect'] = (req, b, ip) => {     // реферер забирает накопленное
  if (limited(ip, 'ref', 40, 60000)) return fail(429, 'Слишком часто');
  const u = identify(b); if (u.err) return fail(400, u.err);
  const p = db.players[u.id]; if (!p || !p.pending) return ok({ amount: 0 });
  const amount = p.pending; p.pending = 0; save(); return ok({ amount });
};

// ===== АДВЕНТ-КАЛЕНДАРЬ И «ХВАТАЙКА»: дату, лимиты и удачу решает сервер =====
const TZ_HOURS = +process.env.TZ_HOURS || 3;                 // часовой пояс календаря (3 = Москва)
const dayStart = (y, m, d) => Date.UTC(y, m, d) - TZ_HOURS * 3600000;
const ADVENT_DAYS = 8, ADVENT_END = dayStart(2027, 0, 2);
const CLAW_FREE = 3, CLAW_STAKES = [50, 100, 200, 500];

routes['POST /api/advent'] = (req, b, ip) => {
  if (limited(ip, 'advent', 40, 60000)) return fail(429, 'Слишком часто');
  const u = identify(b); if (u.err) return fail(400, u.err);
  const p = player(u); p.advent = p.advent || [];
  const now = Date.now();
  if (b.claim !== undefined) {
    const i = b.claim;
    if (!Number.isInteger(i) || i < 0 || i >= ADVENT_DAYS) return fail(400, 'Неверный день');
    if (now >= ADVENT_END) return fail(400, 'Календарь уже закрыт');
    if (now < dayStart(2026, 11, 25 + i)) return fail(400, 'Это окошко ещё закрыто');
    if (p.advent.includes(i)) return fail(400, 'Подарок уже получен');
    p.advent.push(i); logEvent(p, 'advent'); save();
  }
  return ok({ claimed: p.advent, now });
};

routes['POST /api/claw'] = (req, b, ip) => {
  if (limited(ip, 'claw', 120, 60000)) return fail(429, 'Слишком часто');
  const u = identify(b); if (u.err) return fail(400, u.err);
  const p = player(u), today = Math.floor((Date.now() + TZ_HOURS * 3600000) / 86400000);
  if (!p.claw || p.claw.day !== today) p.claw = { day: today, used: 0 };
  let lucky = true;
  if (b.grab) {
    const stake = +b.stake || 0, price = +b.price || 0;
    if (!stake) {
      if (p.claw.used >= CLAW_FREE) return fail(400, 'Бесплатные попытки кончились');
      p.claw.used++;
    } else {
      if (!CLAW_STAKES.includes(stake)) return fail(400, 'Неверная ставка');
      // price = 0: клешня промахнулась, выигрывать нечего
      lucky = price > 0 && crypto.randomInt(1000000) / 10000 < Math.min(90, 90 * stake / price);
    }
    save();
  }
  return ok({ lucky, free: CLAW_FREE - p.claw.used });
};

routes['GET /api/version'] = () => ok({ version: 3, arena: A.phase, players: A.bets.size, timer: AR_BET / 1000 });

// ----- админка -----
routes['POST /api/admin/login'] = (req, b, ip) => {
  if (!ADMIN_KEY) return fail(500, 'ADMIN_KEY не задан на сервере (Render → Environment)');
  if (limited(ip, 'adminfail', 8, 15 * 60000)) return fail(429, 'Слишком много попыток. Попробуйте позже');
  const a = crypto.createHash('sha256').update(String(b.key || '')).digest(), k = crypto.createHash('sha256').update(ADMIN_KEY).digest();
  if (!crypto.timingSafeEqual(a, k)) return fail(403, 'Неверный ключ');
  rl.delete('adminfail:' + ip); return ok({ token: makeToken() });
};
const adminRoutes = {};
adminRoutes['GET /api/admin/stats'] = () => {
  const now = Date.now(), pl = Object.values(db.players);
  const online = Math.max(clients.size, pl.filter(p => now - p.lastSeen < 5 * 60000).length);
  return ok({
    online, totalPlayers: pl.length,
    activeDay: pl.filter(p => now - p.lastSeen < 86400000).length,
    activeWeek: pl.filter(p => now - p.lastSeen < 7 * 86400000).length,
    caseOpens: pl.reduce((a, p) => a + p.caseOpens, 0),
    promoCount: Object.keys(db.promos).length,
    referrals: pl.reduce((a, p) => a + p.invited, 0),
    events: db.events.slice(0, 30)
  });
};
adminRoutes['GET /api/admin/players'] = (req, b, ip, url) => {
  const q = (url.searchParams.get('q') || '').trim().toLowerCase().replace(/^@/, '');
  let pl = Object.values(db.players);
  if (q) pl = pl.filter(p => p.raw.toLowerCase().includes(q) || p.name.toLowerCase().replace(/^@/, '').includes(q));
  pl.sort((a, b2) => b2.lastSeen - a.lastSeen);
  return ok({ players: pl.slice(0, 30).map(p => ({ id: p.raw, name: p.name, visits: p.visits, caseOpens: p.caseOpens, invited: p.invited, promoUses: p.promoUses, firstSeen: p.firstSeen, lastSeen: p.lastSeen, referredBy: p.referredBy })) });
};
adminRoutes['GET /api/admin/promos'] = () => ok({
  promos: Object.values(db.promos).sort((a, b2) => b2.createdAt - a.createdAt).map(p => ({ code: p.code, rewardType: p.rewardType, amount: p.amount, limit: p.limit, used: p.used, active: p.active }))
});
adminRoutes['POST /api/admin/promos/create'] = (req, b) => {
  const code = String(b.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const type = b.rewardType === 'chest' ? 'chest' : b.rewardType === 'gram' ? 'gram' : '';
  const amount = +b.amount, limit = +b.limit;
  if (!/^[A-Z0-9]{3,24}$/.test(code)) return fail(400, 'Код: 3–24 символа, латиница и цифры');
  if (!type) return fail(400, 'Неверный тип награды');
  if (!(amount > 0) || amount > (type === 'chest' ? 1000 : 1000000) || (type === 'chest' && !Number.isInteger(amount))) return fail(400, 'Неверная сумма награды');
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000000) return fail(400, 'Лимит активаций: целое число от 1');
  if (db.promos[code]) return fail(400, 'Такой промокод уже существует');
  db.promos[code] = { code, rewardType: type, amount, limit, used: 0, active: true, createdAt: Date.now(), redeemedBy: [] };
  save(); return ok();
};
adminRoutes['POST /api/admin/promos/disable'] = (req, b) => {
  const p = db.promos[String(b.code || '').toUpperCase()]; if (!p) return fail(404, 'Промокод не найден');
  p.active = false; save(); return ok();
};

function handleHttp(req, res) {
  const cors = { 'access-control-allow-origin': ALLOWED_ORIGIN, 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type,authorization', 'access-control-max-age': '86400' };
  const out = (status, body) => { res.writeHead(status, Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, cors)); res.end(JSON.stringify(body)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  let url; try { url = new URL(req.url, 'http://x'); } catch { return out(400, { ok: false, error: 'bad url' }); }
  if (!url.pathname.startsWith('/api/')) { res.writeHead(200, Object.assign({ 'content-type': 'text/plain' }, cors)); return res.end('ok'); }
  const key = req.method + ' ' + url.pathname, ip = clientIp(req);
  const admin = adminRoutes[key], h = routes[key] || admin;
  if (!h) return out(404, { ok: false, error: 'Not found' });
  if (admin && !checkToken((req.headers.authorization || '').replace(/^Bearer /, ''))) return out(401, { ok: false, error: 'Сессия истекла. Войдите снова' });
  let size = 0, chunks = [];
  req.on('data', c => { size += c.length; if (size > 20000) { req.destroy(); } else chunks.push(c); });
  req.on('end', () => {
    let b = {}; if (chunks.length) { try { b = JSON.parse(Buffer.concat(chunks).toString()); } catch { return out(400, { ok: false, error: 'Неверный запрос' }); } }
    try { const r = h(req, b || {}, ip, url); r.body ? out(r.status, r.body) : out(200, r); }
    catch (e) { console.error('api error:', e); out(500, { ok: false, error: 'Ошибка сервера' }); }
  });
}

const http = require('http');
// HTTP-эндпоинт для проверки живости (Render/UptimeRobot) + WebSocket на том же порту
const httpServer = http.createServer(handleHttp);
const wss = new WebSocketServer({ server: httpServer });
httpServer.listen(PORT, '0.0.0.0');
let round = null, hist = [];
const clients = new Set();
const send = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const all = o => clients.forEach(c => send(c, o));
const list = () => round ? [...round.bets.values()].map(b => ({ id: b.id, nm: b.nm, bet: b.amount, gb: b.gb, m: b.m })) : [];
let pt = null; const pushPlayers = () => { if (!pt) pt = setTimeout(() => { pt = null; all({ t: 'players', list: list() }); }, 250); };

function startRound() {
  const seed = crypto.randomBytes(16).toString('hex');
  round = { seed, hash: sha(seed), point: crashFrom(seed), phase: 'wait', bets: new Map(), startAt: Date.now() + WAIT_MS };
  all({ t: 'wait', hash: round.hash, startAt: round.startAt });
  setTimeout(fly, WAIT_MS);
}
function fly() {
  round.phase = 'fly'; round.flyAt = Date.now();
  all({ t: 'fly', startAt: round.flyAt });
  setTimeout(crash, Math.log(round.point) / SPEED * 1000);
}
function crash() {
  round.phase = 'crash';
  hist = [round.point, ...hist].slice(0, 14);
  all({ t: 'crash', point: round.point, seed: round.seed, hist });
  setTimeout(startRound, PAUSE_MS);
}

// ===== ОНЛАЙН: сколько разных игроков подключено прямо сейчас =====
const onlineCount = () => new Set([...clients].map(c => c.user.id)).size;
let ot = null;
const pushOnline = () => { if (!ot) ot = setTimeout(() => { ot = null; all({ t: 'online_count', count: onlineCount() }); }, 500); };

// ===== АРЕНА: только реальные игроки, победитель выбирается по хешу =====
const AR_BET = +process.env.AR_BET_MS || 30000, AR_SPIN = +process.env.AR_SPIN_MS || 6500, AR_RES = +process.env.AR_RES_MS || 5500;
const AR_PRIZE = .85, AR_JP = .10, AR_MIN = 1, AR_MAX = 100000, AR_PLAYERS = 40; // 5% комиссия + 10% в джекпот
const A = { n: 0, jp: 0, phase: 'bet', bets: new Map(), seed: '', hash: '', end: 0, off: 0, winner: null };
const arList = () => [...A.bets.values()].map(b => ({ id: b.id, nm: b.nm, bet: b.bet, c: b.c }));
const arState = () => ({ t: 'ar_state', phase: A.phase, n: A.n, off: A.off, end: A.end, hash: A.hash, jp: A.jp, list: arList(), winner: A.winner });
let apt = null; const arPush = () => { if (!apt) apt = setTimeout(() => { apt = null; all({ t: 'ar_players', jp: A.jp, list: arList() }); }, 250); };
function arStart() {
  A.n++; A.seed = crypto.randomBytes(16).toString('hex'); A.hash = sha(A.seed);
  A.phase = 'waiting'; A.bets = new Map(); A.winner = null; A.off = Math.random() * 4; A.end = 0;
  all(arState());                              // таймер не идёт, пока не поставят двое
}
let arTimer = null;
function arCheck() {                           // двое есть: пуск таймера; стало меньше: снова ждём
  if (A.phase === 'waiting' && A.bets.size >= 2) { A.phase = 'bet'; A.end = Date.now() + AR_BET; arTimer = setTimeout(arClose, AR_BET); all(arState()); }
  else if (A.phase === 'bet' && A.bets.size < 2) { clearTimeout(arTimer); A.phase = 'waiting'; A.end = 0; all(arState()); }
  else arPush();
}
function arClose() {
  const list = arList(), pot = list.reduce((a, p) => a + p.bet, 0);
  const r = parseInt(sha(A.seed + ':arena').slice(0, 13), 16) / 2 ** 52 * pot;
  let acc = 0, w = list[list.length - 1];
  for (const p of list) { acc += p.bet; if (r < acc) { w = p; break; } }
  A.winner = w.id; A.phase = 'spin'; A.jp += pot * AR_JP;
  all({ t: 'ar_spin', n: A.n, list, winner: w.id, jp: A.jp, seed: A.seed });
  if (A.n % 100 === 0) A.jp = 0;               // джекпот уходит победителю раунда №100, 200, …
  setTimeout(arStart, AR_SPIN + AR_RES);
}
function arBet(ws, m) {
  const a = Math.round(+m.amount * 100) / 100, id = ws.user.id;
  const err = msg => { send(ws, { t: 'ar_err', refund: a > 0 ? a : 0, msg }); send(ws, { t: 'ar_players', jp: A.jp, list: arList() }); };
  if (!(a >= AR_MIN && a <= AR_MAX)) return err('Ставка отклонена');
  if (A.phase === 'bet' && Date.now() >= A.end) { clearTimeout(arTimer); arClose(); }   // таймер не сработал вовремя
  if (A.phase !== 'waiting' && A.phase !== 'bet') return err('Идёт розыгрыш, подождите несколько секунд');
  let b = A.bets.get(id);
  if (!b) {
    if (A.bets.size >= AR_PLAYERS) return err('В раунде максимум ' + AR_PLAYERS + ' игроков');
    const used = new Set([...A.bets.values()].map(x => x.c)); let c = 0; while (used.has(c)) c++;
    b = { id, nm: ws.user.nm, bet: 0, c }; A.bets.set(id, b);
  }
  b.bet = Math.round((b.bet + a) * 100) / 100; arCheck();
}

wss.on('connection', ws => {
  ws.user = { id: 'g' + crypto.randomBytes(4).toString('hex') }; ws.user.nm = 'Guest_' + ws.user.id.slice(1, 5);
  ws.msgs = 0; const rl = setInterval(() => ws.msgs = 0, 1000);
  clients.add(ws);
  pushOnline();
  send(ws, { t: 'hi', id: ws.user.id, now: Date.now(), hist });
  if (round) {
    send(ws, { t: 'wait', hash: round.hash, startAt: round.startAt });
    if (round.phase === 'fly') send(ws, { t: 'fly', startAt: round.flyAt });
    send(ws, { t: 'players', list: list() });
  }
  send(ws, arState());
  ws.on('message', raw => {
    if (++ws.msgs > 20) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    const id = ws.user.id;
    if (m.t === 'ar_bet') return arBet(ws, m);
    if (m.t === 'ar_sync') return send(ws, arState());
    if (m.t === 'hello') {
      const u = verifyInit(m.initData); if (u) { clients.forEach(c => { if (c !== ws && c.user.id === u.id) c.close(); }); ws.user = u; send(ws, { t: 'hi', id: u.id, now: Date.now(), hist }); send(ws, arState()); pushOnline(); }
    } else if (m.t === 'bet') {
      const a = Math.round(+m.amount * 100) / 100;
      if (!round || round.phase !== 'wait') return send(ws, { t: 'err', refund: 1, msg: 'Раунд уже начался' });
      if (round.bets.has(id) || !(a >= MIN_BET && a <= MAX_BET)) return send(ws, { t: 'err', refund: 1, msg: 'Ставка отклонена' });
      round.bets.set(id, { id, nm: ws.user.nm, amount: a, gb: typeof m.gb === 'string' ? m.gb.slice(0, 8) : null, m: 0 });
      pushPlayers();
    } else if (m.t === 'cancel') {
      if (round && round.phase === 'wait') { round.bets.delete(id); pushPlayers(); }
    } else if (m.t === 'cash') {
      const b = round && round.bets.get(id);
      if (!b || b.m || round.phase !== 'fly') return;
      const el = (Date.now() - round.flyAt) / 1000, mult = Math.floor(Math.exp(SPEED * el) * 100) / 100;
      if (mult >= round.point) return;            // опоздал: ракета уже улетела
      b.m = mult; send(ws, { t: 'cashed', m: mult }); all({ t: 'out', id, m: mult });
    }
  });
  ws.on('close', () => {
    clients.delete(ws); clearInterval(rl); pushOnline();
    // при обрыве связи игра сама возвращает ставку, поэтому убираем её и из раунда
    const gone = ws.user.id;
    if ((A.phase === 'waiting' || A.phase === 'bet') && ![...clients].some(c => c.user.id === gone) && A.bets.delete(gone)) arCheck();
  });
});

startRound(); arStart();
// страховка: если раунд арены где-то застрял, запускаем его дальше
let arSpinAt = 0;
setInterval(() => {
  if (A.phase === 'bet' && Date.now() > A.end + 2000) { clearTimeout(arTimer); arClose(); }
  if (A.phase !== 'spin') arSpinAt = 0; else if (!arSpinAt) arSpinAt = Date.now(); else if (Date.now() - arSpinAt > AR_SPIN + AR_RES + 5000) arStart();
}, 2000);
console.log('арена: версия 3 (ждёт 2 игроков, таймер ' + AR_BET / 1000 + ' с)');
console.log('crash server on :' + PORT);
