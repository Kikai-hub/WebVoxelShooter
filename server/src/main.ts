// HTTP API (аккаунты, снаряжение, статус), WebSocket комнаты и раздача собранного клиента.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer, type WebSocket, type RawData } from 'ws';
import { decodeCmds, DT, type ClientMsg } from '../../shared/src/index';
import { AccountStore, emptyStats, type Account } from './accounts';
import { mmLevel, wmRankLabel } from '../../shared/src/index';
import { preloadMaps, type Conn, type Room } from './room';
import { RoomManager, type RankedMode } from './rooms';
import { PARTY_MAX, PartyStore } from './party';
import { execFileSync } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';

// ---------- Версия и новости ----------
// Версия: из переменных сборки (Docker, см. deploy/update.sh), иначе — из git (разработка).
function gitInfo(): { commit: string; date: string } {
  if (process.env.GIT_COMMIT && process.env.GIT_COMMIT !== 'dev') return { commit: process.env.GIT_COMMIT.slice(0, 7), date: process.env.GIT_DATE ?? '' };
  try {
    const out = execFileSync('git', ['log', '-1', '--format=%h|%cI'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const [commit, date] = out.split('|');
    return { commit, date };
  } catch {
    return { commit: 'dev', date: '' };
  }
}
const VERSION = gitInfo();
interface NewsItem {
  date: string;
  title: string;
  items: string[];
}
/** Новости — из news.json в корне проекта (пишутся вручную при каждом обновлении). */
function loadNews(): NewsItem[] {
  try {
    const raw = JSON.parse(readFileSync(resolve(process.env.NEWS_FILE ?? 'news.json'), 'utf8'));
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((n) => n && typeof n.title === 'string' && Array.isArray(n.items))
      .map((n) => ({ date: String(n.date ?? ''), title: String(n.title).slice(0, 80), items: n.items.slice(0, 6).map((s: unknown) => String(s).slice(0, 200)) }))
      .slice(0, 12);
  } catch {
    return [];
  }
}
const NEWS = loadNews();

const PORT = Number(process.env.GAME_PORT ?? 8080);
const DATA_DIR = resolve(process.env.DATA_DIR ?? 'data');
const STATIC_DIR = resolve(process.env.STATIC_DIR ?? 'dist/client');
const BOT_LEVEL = process.env.BOT_LEVEL ?? 'medium';
const ADMIN_SECRET = process.env.ADMIN_SECRET ?? '';
// админ-команды выключены, если секрет пустой, короткий или остался из примера .env.example
const ADMIN_ENABLED = ADMIN_SECRET.length >= 24 && !/change-me/i.test(ADMIN_SECRET);
if (ADMIN_SECRET && !ADMIN_ENABLED) console.warn('ADMIN_SECRET слишком короткий или из примера — админ-команды выключены');
function adminSecretOk(given: unknown): boolean {
  if (!ADMIN_ENABLED || typeof given !== 'string') return false;
  const a = Buffer.from(given),
    b = Buffer.from(ADMIN_SECRET);
  return a.length === b.length && timingSafeEqual(a, b);
}
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

// аккаунты — в PostgreSQL (DATABASE_URL); в продакшене без базы не стартуем, чтобы не потерять данные
const DATABASE_URL = process.env.DATABASE_URL || undefined;
if (!DATABASE_URL && process.env.NODE_ENV === 'production') {
  console.error('DATABASE_URL не задан: в продакшене аккаунты хранятся только в PostgreSQL');
  process.exit(1);
}
const accounts = await AccountStore.open(DATA_DIR, DATABASE_URL);
preloadMaps();
// комнаты создаются по требованию: паблик — при входе первого игрока, рейтинговые — когда поиск собрал матч
const rooms = new RoomManager(accounts, BOT_LEVEL, Math.max(0, Math.min(100, Number(process.env.MAX_SPECTATORS ?? 20))));
// лобби: онлайн — кто в меню (спрашивает лобби) или сейчас в любой комнате
/** когда аккаунт последний раз загружал аватарку (не чаще раза в 5 с) */
const avatarUploads = new Map<string, number>();
const parties = new PartyStore((id) => [...rooms.rooms.values()].some((r) => [...r.conns].some((c) => c.accountId === id)));

/** Состояние лобби для меню: участники с рейтингами, входящие приглашения, запуск паблика лидером. */
function partyView(acc: Account) {
  parties.touch(acc.id);
  const p = parties.of(acc.id);
  const member = (id: string) => {
    const a = accounts.get(id);
    if (!a) return null;
    const r = accounts.ratings(a);
    const lv = mmLevel(r.mm.elo);
    return { login: a.login, avatar: accounts.avatarUrl(a), leader: p ? p.leader === id : true, online: parties.online(id), mm: r.mm.matches > 0 ? { elo: r.mm.elo, level: lv.level, color: lv.color } : null, wm: wmRankLabel(r.wm) };
  };
  return {
    party: p && p.members.length > 1 ? { leader: accounts.get(p.leader)?.login ?? '', members: p.members.map(member).filter(Boolean), go: p.go ?? null } : null,
    leader: parties.isLeader(acc.id),
    invites: parties.invitesFor(acc.id).map((i) => ({ id: i.id, from: accounts.get(i.from)?.login ?? '?' })),
    queue: rooms.queueState(acc.id),
  };
}

// ---------- Игровой цикл 64 Гц с поправкой на дрейф ----------
let nextTick = performance.now();
const tickMs = DT * 1000;
let lastTickAt = Date.now();
function loop() {
  const now = performance.now();
  let n = 0;
  while (now >= nextTick && n < 8) {
    rooms.step();
    nextTick += tickMs;
    n++;
  }
  if (now - nextTick > 500) nextTick = now; // после долгой паузы не догоняем
  lastTickAt = Date.now();
  setTimeout(loop, Math.max(0, nextTick - performance.now() - 1));
}
loop();

// ---------- HTTP ----------

function clientIp(req: IncomingMessage): string {
  if (TRUST_PROXY) {
    const xf = req.headers['x-forwarded-for'];
    if (typeof xf === 'string' && xf) return xf.split(',')[0].trim();
  }
  return req.socket.remoteAddress ?? '?';
}

function json(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage, limit = 16 * 1024): Promise<any> {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        fail(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        ok({});
      }
    });
    req.on('error', fail);
  });
}

function bearer(req: IncomingMessage): string {
  const h = req.headers.authorization ?? '';
  return h.startsWith('Bearer ') ? h.slice(7) : '';
}

function publicAccount(a: Account) {
  const r = accounts.ratings(a);
  const lv = mmLevel(r.mm.elo);
  return {
    login: a.login,
    loadout: a.loadout,
    settings: a.settings,
    created: a.created,
    avatar: accounts.avatarUrl(a),
    ratings: {
      mm: { elo: r.mm.elo, level: lv.level, color: lv.color, matches: r.mm.matches, wins: r.mm.wins },
      // скрытый рейтинг союзников не показываем — только звание
      wm: { rank: r.wm.rank, name: wmRankLabel(r.wm), matches: r.wm.matches, wins: r.wm.wins },
    },
  };
}

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.obj': 'text/plain; charset=utf-8',
  '.mtl': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://x');
  let p = normalize(decodeURIComponent(url.pathname)).replace(/^([\\/])+/, '');
  if (p.includes('..')) return json(res, 400, { error: 'bad path' });
  let file = join(STATIC_DIR, p);
  if (!p || !existsSync(file) || statSync(file).isDirectory()) file = join(STATIC_DIR, 'index.html');
  if (!existsSync(file)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Клиент не собран: выполните npm run build или используйте npm run dev');
    return;
  }
  const ext = extname(file);
  res.writeHead(200, {
    'content-type': MIME[ext] ?? 'application/octet-stream',
    // вечный кэш — только для файлов сборки с хэшем в имени; звуки и модели могут обновляться
    'cache-control': ext === '.html' ? 'no-cache' : p.replace(/\\/g, '/').startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'public, max-age=3600',
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(readFileSync(file));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const path = url.pathname;
  const ip = clientIp(req);
  try {
    if (path === '/healthz') {
      const ok = Date.now() - lastTickAt < 2000;
      return json(res, ok ? 200 : 503, { ok, tick: rooms.tick, tickMs: rooms.tickTimeMs, rooms: rooms.rooms.size });
    }
    if (!path.startsWith('/api/')) return serveStatic(req, res);
    if (req.method === 'GET' && path === '/api/status') return json(res, 200, { ...rooms.status(), accounts: accounts.count });
    if (req.method === 'GET' && path === '/api/news') return json(res, 200, { version: VERSION, news: NEWS });
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'PUT' && req.method !== 'DELETE') return json(res, 405, { error: 'method' });
    // аватарка: картинка без входа (её видят все), долгий кэш — у каждой новой загрузки свой адрес
    const av = /^\/api\/avatar\/([a-f0-9]{24})\.jpg$/.exec(path);
    if (av && req.method === 'GET') {
      const file = accounts.avatarFile(av[1]);
      if (!file) return json(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'" });
      return res.end(readFileSync(file));
    }
    const body = req.method === 'GET' || req.method === 'DELETE' ? {} : await readBody(req, path === '/api/avatar' ? 160 * 1024 : 16 * 1024);

    if (path === '/api/register' && req.method === 'POST') {
      const r = await accounts.register(String(body.login ?? ''), String(body.password ?? ''), ip);
      if ('error' in r) return json(res, 400, r);
      return json(res, 200, { token: r.token, recovery: r.recovery, account: publicAccount(r.account) });
    }
    if (path === '/api/login' && req.method === 'POST') {
      const r = await accounts.login(String(body.login ?? ''), String(body.password ?? ''), ip);
      if ('error' in r) return json(res, 401, r);
      return json(res, 200, { token: r.token, account: publicAccount(r.account) });
    }
    if (path === '/api/recover' && req.method === 'POST') {
      const r = await accounts.recover(String(body.login ?? ''), String(body.code ?? ''), String(body.password ?? ''), ip);
      if ('error' in r) return json(res, 400, r);
      return json(res, 200, r);
    }
    if (path === '/api/admin' && req.method === 'POST') {
      if (!adminSecretOk(body.secret)) return json(res, 403, { error: 'forbidden' });
      if (body.cmd === 'ban') accounts.ban(String(body.login ?? ''), String(body.reason ?? ''), body.ip ? String(body.ip) : undefined);
      if (body.cmd === 'drain') {
        // после конца текущего матча процесс завершится, Docker перезапустит контейнер
        rooms.draining = true;
        console.log('drain: сервер перезапустится, когда закончатся текущие матчи');
        rooms.onDrained = () => void shutdown();
      }
      return json(res, 200, { ok: true });
    }

    // Ниже — только для вошедших
    const token = bearer(req);
    const acc = accounts.byToken(token);
    if (!acc) return json(res, 401, { error: 'Нужно войти' });
    if (path === '/api/me' && req.method === 'GET') return json(res, 200, { account: publicAccount(acc) });
    if (path === '/api/stats' && req.method === 'GET') return json(res, 200, { stats: acc.stats ?? emptyStats() });
    // таблица лидеров: топ-50 и своё место (если вне топа — отдельной строкой)
    if (path === '/api/top' && req.method === 'GET') {
      const mode = url.searchParams.get('mode') === 'wm' ? 'wm' : 'mm';
      const { list, ranked } = accounts.top(mode, 50);
      const idx = ranked.indexOf(acc);
      return json(res, 200, { mode, list, me: idx >= 0 ? accounts.topRow(acc, idx + 1, mode) : null, total: ranked.length });
    }
    // Поиск рейтингового матча: встать в очередь, узнать состояние (клиент спрашивает каждые 2 с), выйти
    if (path === '/api/queue') {
      if (req.method === 'POST') {
        const mode = body.mode;
        if (mode !== 'mm' && mode !== 'wm') return json(res, 400, { error: 'Неизвестный режим' });
        if (rooms.draining) return json(res, 503, { error: 'Сервер обновляется, поиск откроется через минуту' });
        // в лобби поиск запускает лидер — за всех; в союзники — не больше двоих
        if (!parties.isLeader(acc.id)) return json(res, 403, { error: 'Поиск запускает лидер лобби' });
        const ids = parties.members(acc.id);
        const size = mode === 'wm' ? 2 : PARTY_MAX;
        if (ids.length > size) return json(res, 400, { error: `В «${mode === 'wm' ? 'Союзники' : 'Матчмейкинг'}» лобби — не больше ${size} игроков` });
        const lead = [acc.id, ...ids.filter((id) => id !== acc.id)];
        return json(res, 200, rooms.enqueue(lead.map((id) => ({ accountId: id, login: accounts.get(id)?.login ?? '?' })), mode as RankedMode));
      }
      if (req.method === 'DELETE') {
        rooms.dequeue(acc.id);
        return json(res, 200, { state: 'idle' });
      }
      return json(res, 200, rooms.queueState(acc.id));
    }
    // ---- Аватарка: JPEG до 64 КБ (браузер сам ужимает до 128×128) ----
    if (path === '/api/avatar') {
      if (req.method === 'DELETE') {
        accounts.clearAvatar(acc);
        return json(res, 200, { avatar: null });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'method' });
      const now = Date.now();
      const last = avatarUploads.get(acc.id) ?? 0;
      if (now - last < 5000) return json(res, 429, { error: 'Слишком часто — подождите пару секунд' });
      const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.data ?? ''));
      const buf = m ? Buffer.from(m[1], 'base64') : null;
      // настоящий JPEG: начинается с FF D8 FF, кончается FF D9
      const isJpeg = !!buf && buf.length > 100 && buf.length <= 64 * 1024 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff && buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9;
      if (!buf || !isJpeg) return json(res, 400, { error: 'Нужна картинка JPEG до 64 КБ' });
      avatarUploads.set(acc.id, now);
      accounts.setAvatar(acc, buf);
      return json(res, 200, { avatar: accounts.avatarUrl(acc) });
    }
    // ---- Лобби ----
    if (path === '/api/party' && req.method === 'GET') return json(res, 200, partyView(acc));
    if (path.startsWith('/api/party/') && req.method === 'POST') {
      const cmd = path.slice('/api/party/'.length);
      let err: string | null = null;
      if (cmd === 'invite') {
        const to = accounts.findByLogin(String(body.login ?? ''));
        err = !to ? 'Игрок с таким ником не найден' : parties.invite(acc.id, to.id);
      } else if (cmd === 'accept') {
        rooms.dequeue(acc.id);
        err = parties.accept(acc.id, String(body.id ?? ''));
      } else if (cmd === 'decline') parties.decline(acc.id, String(body.id ?? ''));
      else if (cmd === 'leave') {
        rooms.dequeue(acc.id);
        parties.leave(acc.id);
      } else if (cmd === 'kick') {
        const t = accounts.findByLogin(String(body.login ?? ''));
        err = t ? parties.kick(acc.id, t.id) : 'Игрок не найден';
        if (!err && t) rooms.dequeue(t.id);
      } else if (cmd === 'play') {
        // лидер запускает паблик: комната, где хватит мест на всё лобби
        if (!parties.isLeader(acc.id)) err = 'Играть начинает лидер лобби';
        else {
          const r = rooms.publicFor(parties.members(acc.id).length);
          if (typeof r === 'string') err = r;
          else {
            parties.go(acc.id, r.id);
            return json(res, 200, { room: r.id, ...partyView(acc) });
          }
        }
      } else return json(res, 404, { error: 'not found' });
      return err ? json(res, 400, { error: err, ...partyView(acc) }) : json(res, 200, partyView(acc));
    }
    if (path === '/api/logout' && req.method === 'POST') {
      accounts.logout(token);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/logout-all' && req.method === 'POST') {
      accounts.logoutAll(acc.id);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/password' && req.method === 'POST') {
      const err = await accounts.changePassword(acc, String(body.old ?? ''), String(body.password ?? ''));
      return err ? json(res, 400, { error: err }) : json(res, 200, { ok: true });
    }
    if (path === '/api/delete' && req.method === 'POST') {
      const err = await accounts.deleteAccount(acc, String(body.password ?? ''));
      return err ? json(res, 400, { error: err }) : json(res, 200, { ok: true });
    }
    if (path === '/api/loadout' && req.method === 'PUT') {
      accounts.setLoadout(acc, body.loadout);
      return json(res, 200, { loadout: acc.loadout });
    }
    if (path === '/api/settings' && req.method === 'PUT') {
      accounts.setSettings(acc, body.settings);
      return json(res, 200, { settings: acc.settings });
    }
    return json(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return json(res, 500, { error: 'Ошибка сервера' });
  }
});

// ---------- WebSocket ----------

const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
const wsPerIp = new Map<string, number>();
let connIds = 1;

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const ip = clientIp(req);
  const origin = req.headers.origin ?? '';
  const host = req.headers.host ?? '';
  const originOk = !origin || ALLOWED_ORIGINS.includes(origin) || origin.endsWith('//' + host) || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  if (url.pathname !== '/ws' || !originOk || accounts.isIpBanned(ip) || (wsPerIp.get(ip) ?? 0) >= 4) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => onSocket(ws, ip));
});

function onSocket(ws: WebSocket, ip: string) {
  wsPerIp.set(ip, (wsPerIp.get(ip) ?? 0) + 1);
  let conn: Conn | null = null;
  let room: Room | null = null;
  let budget = 0;
  let budgetReset = Date.now();
  const authTimer = setTimeout(() => ws.close(4001, 'auth timeout'), 5000);

  ws.on('message', (data: RawData, isBinary: boolean) => {
    // лимит пакетов: не больше ~200 в секунду
    const now = Date.now();
    if (now - budgetReset > 1000) {
      budget = 0;
      budgetReset = now;
    }
    if (++budget > 200) return;
    if (isBinary) {
      if (!conn) return;
      const buf = data instanceof Buffer ? data : Buffer.concat(data as Buffer[]);
      const cmds = decodeCmds(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      if (cmds && room) room.onCmds(conn, cmds);
      return;
    }
    let msg: ClientMsg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (!conn) {
      if (msg.t !== 'auth') return;
      const acc = accounts.byToken(msg.token);
      if (!acc) {
        ws.send(JSON.stringify({ t: 'kick', msg: 'Сессия истекла, войдите снова' }));
        ws.close(4002, 'auth');
        return;
      }
      clearTimeout(authTimer);
      conn = {
        id: connIds++,
        accountId: acc.id,
        login: acc.login,
        loadout: acc.loadout,
        avatar: accounts.avatarUrl(acc) ?? undefined,
        slot: -1,
        pendingSlot: -1,
        lastChat: -10,
        sendJson: (m) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
        },
        sendBin: (b) => {
          if (ws.readyState === ws.OPEN) ws.send(b, { binary: true });
        },
        buffered: () => ws.bufferedAmount,
        close: (reason) => {
          try {
            ws.close(4003, reason.slice(0, 100));
          } catch {
            /* уже закрыт */
          }
        },
      };
      const mode = msg.mode === 'mm' || msg.mode === 'wm' ? msg.mode : 'public';
      const target = rooms.route(acc.id, mode, typeof msg.room === 'string' ? msg.room.slice(0, 40) : undefined);
      if (typeof target === 'string') {
        conn.sendJson({ t: 'kick', msg: target, end: true });
        conn.close('no room');
        conn = null;
        return;
      }
      room = target;
      // к друзьям из лобби — в их команду
      const mates = parties.members(acc.id).filter((id) => id !== acc.id);
      const mate = target.players.find((p) => !p.isBot && p.accountId && mates.includes(p.accountId));
      room.join(conn, mate ? mate.team : undefined);
      return;
    }
    if (!room) return;
    switch (msg.t) {
      case 'buy':
        if (conn.slot >= 0 && typeof msg.item === 'string') room.buy(room.players[conn.slot], msg.item);
        break;
      case 'chat':
        if (typeof msg.text === 'string') room.chat(conn, msg.text, msg.team === true);
        break;
      case 'vote':
        if (typeof msg.map === 'string') room.vote(conn, msg.map);
        break;
      case 'sell':
        if (conn.slot >= 0 && typeof msg.item === 'string') room.sell(room.players[conn.slot], msg.item);
        break;
      case 'team':
        if (msg.team === 0 || msg.team === 1) room.switchTeam(conn, msg.team);
        break;
      case 'ping':
        ws.send(JSON.stringify({ t: 'pong', c: msg.c }));
        break;
    }
  });

  ws.on('close', () => {
    clearTimeout(authTimer);
    wsPerIp.set(ip, Math.max(0, (wsPerIp.get(ip) ?? 1) - 1));
    if (conn && room) room.leave(conn);
  });
  ws.on('error', () => {});
}

server.listen(PORT, () => {
  console.log(`Voxel Tactical Shooter: сервер на порту ${PORT}, боты: ${BOT_LEVEL}, данные: ${DATA_DIR}`);
});

let stopping = false;
/** Записать несохранённое в базу и выйти (не дольше 10 с). */
async function shutdown() {
  if (stopping) return;
  stopping = true;
  const timer = setTimeout(() => {
    console.error('Не успели сохранить данные за 10 с — выход');
    process.exit(1);
  }, 10000);
  try {
    await accounts.close();
  } catch (e) {
    console.error('Ошибка при сохранении перед выходом', e);
  }
  clearTimeout(timer);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
