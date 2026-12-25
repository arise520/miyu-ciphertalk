#!/usr/bin/env node
/**
 * 密语 CipherTalk · 零依赖 Node.js 服务端
 *
 * 服务器只做四件事：
 *   1. 保管房间的访问凭证哈希（不保存房间密钥，也看不到明文）；
 *   2. 用 SSE 把端到端加密后的密文信封转发给房间成员，并在内存/磁盘暂存密文历史；
 *   3. 用加密后的信令帮助房间成员建立 WebRTC 点对点通话（服务器不接触音视频）；
 *   4. 到期自动删除房间及密文。
 *
 * 依赖：Node.js 20+，无任何第三方运行时依赖。
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_NAME = '密语 CipherTalk';
const APP_VERSION = '1.0.0';

const ROOM_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
const PEER_ID_RE = /^[A-Za-z0-9_-]{12,32}$/;
const PEER_KEY_RE = /^[A-Za-z0-9_-]{24,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function intFromEnv(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function numberFromEnv(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function splitList(value) {
  return String(value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildIceServers(env) {
  if (env.ICE_SERVERS_JSON) {
    try {
      const parsed = JSON.parse(env.ICE_SERVERS_JSON);
      if (Array.isArray(parsed)) return parsed;
      console.error('[miyu] ICE_SERVERS_JSON 不是数组，已忽略');
    } catch {
      console.error('[miyu] ICE_SERVERS_JSON 不是合法 JSON，已忽略');
    }
  }
  const servers = [];
  const stunUrls = splitList(env.STUN_URLS ?? 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302');
  if (stunUrls.length) servers.push({ urls: stunUrls });
  const turnUrls = splitList(env.TURN_URL || env.TURN_URLS);
  if (turnUrls.length) {
    const turn = { urls: turnUrls };
    if (env.TURN_USERNAME) turn.username = env.TURN_USERNAME;
    if (env.TURN_CREDENTIAL) turn.credential = env.TURN_CREDENTIAL;
    servers.push(turn);
  }
  return servers;
}

export function loadConfig(env = process.env) {
  const minTtlHours = numberFromEnv(env.MIN_TTL_HOURS, 1, 0.0001, 720);
  const maxTtlHours = numberFromEnv(env.MAX_TTL_HOURS, 720, minTtlHours, 8760);
  const defaultTtlHours = numberFromEnv(env.DEFAULT_TTL_HOURS, 168, minTtlHours, maxTtlHours);
  const publicDir = path.resolve(env.PUBLIC_DIR || path.join(ROOT, 'public'));
  const dataDir = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
  let publicUrl = String(env.PUBLIC_URL || '').trim();
  if (publicUrl) {
    try {
      const parsed = new URL(publicUrl);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        publicUrl = '';
      } else {
        if (!parsed.pathname.endsWith('/')) parsed.pathname += '/';
        parsed.search = '';
        parsed.hash = '';
        publicUrl = parsed.toString();
      }
    } catch {
      publicUrl = '';
    }
  }
  let port = 4321;
  if (env.PORT !== undefined && env.PORT !== '') {
    const parsedPort = Number(env.PORT);
    port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 4321;
  }
  return {
    appName: APP_NAME,
    version: APP_VERSION,
    port,
    host: env.HOST || '0.0.0.0',
    publicDir,
    dataDir,
    dataFile: path.join(dataDir, 'rooms.json'),
    publicUrl,
    trustProxy: env.TRUST_PROXY === '1',
    leaveGraceMs: intFromEnv(env.LEAVE_GRACE_MS, 5000, 0, 120000),
    cleanupIntervalMs: intFromEnv(env.CLEANUP_INTERVAL_MS, 15000, 200, 3600000),
    pingIntervalMs: intFromEnv(env.PING_INTERVAL_MS, 15000, 2000, 120000),
    maxPeers: intFromEnv(env.MAX_PEERS, 16, 2, 64),
    maxRooms: intFromEnv(env.MAX_ROOMS, 2000, 1, 100000),
    historyLimit: intFromEnv(env.HISTORY_LIMIT, 200, 10, 500),
    maxEnvelopeBytes: intFromEnv(env.MAX_ENVELOPE_BYTES, 32768, 1024, 131072),
    maxTextLength: 4000,
    defaultTtlHours,
    maxTtlHours,
    minTtlHours,
    createLimitPerHour: intFromEnv(env.CREATE_LIMIT_PER_HOUR, 60, 1, 100000),
    authLimitPerMinute: intFromEnv(env.AUTH_LIMIT_PER_MINUTE, 120, 1, 100000),
    sendBurst: intFromEnv(env.SEND_BURST, 80, 1, 5000),
    sendRatePerSecond: numberFromEnv(env.SEND_RATE, 5, 0.1, 1000),
    iceServers: buildIceServers(env),
  };
}

/* -------------------------------------------------------------------------- */
/* 小型工具                                                                    */
/* -------------------------------------------------------------------------- */

function httpError(status, code, message, headers = {}) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.expose = true;
  err.headers = headers;
  return err;
}

function setCommonHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(self), display-capture=(), geolocation=(), payment=(), usb=()');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : json);
}

function sendText(res, status, text, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(res.req?.method === 'HEAD' ? undefined : body);
}

function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        fail(httpError(413, 'body_too_large', '请求内容过大'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      if (size === 0) return fail(httpError(400, 'empty_body', '请求内容为空'));
      let parsed;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return fail(httpError(400, 'invalid_json', '请求格式不正确'));
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fail(httpError(400, 'invalid_json', '请求格式不正确'));
      }
      settled = true;
      resolve(parsed);
    });
    req.on('error', () => fail(httpError(400, 'request_aborted', '请求已中断')));
    req.on('aborted', () => fail(httpError(400, 'request_aborted', '请求已中断')));
  });
}

function sha256B64url(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('base64url');
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function cookieNameFor(roomId) {
  return 'ct_' + crypto.createHash('sha256').update(roomId, 'utf8').digest('hex').slice(0, 16);
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = Object.create(null);
  if (typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key && !(key in out)) {
      try {
        out[key] = decodeURIComponent(value);
      } catch {
        out[key] = value;
      }
    }
  }
  return out;
}

function clientIp(req, trustProxy) {
  if (trustProxy) {
    // 取最右侧一项：它是紧邻的受信反向代理追加的真实对端地址；
    // 客户端自己伪造的 X-Forwarded-For 前缀在左侧，不参与限流键。
    const forwarded = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (forwarded.length) return forwarded[forwarded.length - 1];
    const real = String(req.headers['x-real-ip'] || '').trim();
    if (real) return real;
  }
  return req.socket.remoteAddress || 'unknown';
}

function isSecureRequest(req, trustProxy) {
  if (req.socket && req.socket.encrypted) return true;
  if (trustProxy) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto === 'https') return true;
  }
  return false;
}

function roomCookie(req, config, roomId, token, maxAgeSeconds) {
  const parts = [
    `${cookieNameFor(roomId)}=${token}`,
    `Path=/api/rooms/${roomId}`,
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
  ];
  if (isSecureRequest(req, config.trustProxy)) parts.push('Secure');
  return parts.join('; ');
}

function roomAuthToken(req, roomId) {
  return parseCookies(req)[cookieNameFor(roomId)] || '';
}

/* -------------------------------------------------------------------------- */
/* 限流器                                                                      */
/* -------------------------------------------------------------------------- */

class WindowLimiter {
  constructor({ limit, windowMs }) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.hits = new Map();
  }

  take(key, now = Date.now()) {
    let bucket = this.hits.get(key);
    if (!bucket || now - bucket.start >= this.windowMs) {
      bucket = { start: now, count: 0 };
      this.hits.set(key, bucket);
    }
    if (bucket.count >= this.limit) {
      return { ok: false, retryAfterMs: bucket.start + this.windowMs - now };
    }
    bucket.count += 1;
    return { ok: true };
  }

  prune(now = Date.now()) {
    for (const [key, bucket] of this.hits) {
      if (now - bucket.start >= this.windowMs) this.hits.delete(key);
    }
  }
}

class TokenBucketLimiter {
  constructor({ capacity, refillPerSecond }) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerSecond;
    this.buckets = new Map();
  }

  take(key, now = Date.now()) {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(this.capacity, bucket.tokens + ((now - bucket.updatedAt) / 1000) * this.refillPerSecond);
    bucket.updatedAt = now;
    if (bucket.tokens < 1) {
      return { ok: false, retryAfterMs: Math.ceil(((1 - bucket.tokens) / this.refillPerSecond) * 1000) };
    }
    bucket.tokens -= 1;
    return { ok: true };
  }

  prune(now = Date.now(), keepRoomIds = null, maxSize = 20000) {
    if (this.buckets.size <= maxSize) return;
    for (const [key, bucket] of this.buckets) {
      const roomId = key.split('|')[0];
      if (now - bucket.updatedAt > 10 * 60 * 1000 || (keepRoomIds && !keepRoomIds.has(roomId))) {
        this.buckets.delete(key);
      }
      if (this.buckets.size <= maxSize / 2) break;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 应用工厂                                                                    */
/* -------------------------------------------------------------------------- */

export function createApp(overrides = {}) {
  const config = { ...loadConfig(process.env), ...overrides };
  fs.mkdirSync(config.dataDir, { recursive: true });

  /** @type {Map<string, any>} */
  const rooms = new Map();

  const createLimiter = new WindowLimiter({ limit: config.createLimitPerHour, windowMs: 60 * 60 * 1000 });
  const authLimiter = new WindowLimiter({ limit: config.authLimitPerMinute, windowMs: 60 * 1000 });
  const sendLimiter = new TokenBucketLimiter({ capacity: config.sendBurst, refillPerSecond: config.sendRatePerSecond });

  /* ------------------------------ 持久化 ------------------------------ */

  let saveTimer = null;
  let saveInFlight = false;
  let saveDirty = false;

  function serializeRooms(now = Date.now()) {
    const list = [];
    for (const room of rooms.values()) {
      if (room.expiresAt <= now) continue;
      list.push({
        id: room.id,
        authHash: room.authHash,
        createdAt: room.createdAt,
        expiresAt: room.expiresAt,
        events: room.events,
      });
    }
    return JSON.stringify({ version: 1, app: 'miyu', savedAt: now, rooms: list });
  }

  function validateStoredEvent(ev) {
    return (
      ev &&
      typeof ev.id === 'string' &&
      ev.id.length >= 6 &&
      ev.id.length <= 64 &&
      typeof ev.from === 'string' &&
      PEER_ID_RE.test(ev.from) &&
      typeof ev.ts === 'number' &&
      Number.isFinite(ev.ts) &&
      ev.data &&
      typeof ev.data.iv === 'string' &&
      typeof ev.data.ct === 'string' &&
      B64URL_RE.test(ev.data.iv) &&
      B64URL_RE.test(ev.data.ct)
    );
  }

  function loadRooms() {
    let raw;
    try {
      raw = fs.readFileSync(config.dataFile, 'utf8');
    } catch (err) {
      if (err.code !== 'ENOENT') console.error('[miyu] 读取房间数据失败：', err.message);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.rooms)) throw new Error('格式不正确');
    } catch (err) {
      console.error('[miyu] 房间数据损坏，已备份并重新开始：', err.message);
      try {
        fs.renameSync(config.dataFile, `${config.dataFile}.corrupt-${Date.now()}`);
      } catch {
        /* ignore */
      }
      return;
    }
    const now = Date.now();
    let dirty = false;
    for (const stored of parsed.rooms) {
      if (
        !stored ||
        typeof stored.id !== 'string' ||
        !ROOM_ID_RE.test(stored.id) ||
        typeof stored.authHash !== 'string' ||
        !TOKEN_RE.test(stored.authHash) ||
        typeof stored.createdAt !== 'number' ||
        typeof stored.expiresAt !== 'number' ||
        stored.expiresAt <= now ||
        !Array.isArray(stored.events)
      ) {
        dirty = true;
        continue;
      }
      const validEvents = stored.events.filter(validateStoredEvent);
      if (validEvents.length !== stored.events.length || validEvents.length > config.historyLimit) dirty = true;
      const events = validEvents
        .slice(-config.historyLimit)
        .map((ev) => ({ id: ev.id, from: ev.from, ts: ev.ts, data: { iv: ev.data.iv, ct: ev.data.ct } }));
      if (rooms.has(stored.id)) dirty = true;
      rooms.set(stored.id, {
        id: stored.id,
        authHash: stored.authHash,
        createdAt: stored.createdAt,
        expiresAt: stored.expiresAt,
        events,
        clients: new Map(),
      });
    }
    // 服务停机期间到期的房间不会进入内存；立刻安排一次写入，把它们从磁盘上也清掉。
    if (dirty) {
      console.log('[miyu] 已清理过期或无效的房间记录');
      scheduleSave();
    }
  }

  function scheduleSave() {
    saveDirty = true;
    if (saveTimer || saveInFlight) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void flushSave();
    }, 250);
    if (saveTimer.unref) saveTimer.unref();
  }

  async function flushSave() {
    if (saveInFlight) {
      saveDirty = true;
      return;
    }
    saveInFlight = true;
    saveDirty = false;
    const tmpFile = `${config.dataFile}.${process.pid}.tmp`;
    try {
      const json = serializeRooms();
      await fsp.mkdir(config.dataDir, { recursive: true });
      await fsp.writeFile(tmpFile, json, { encoding: 'utf8', mode: 0o600 });
      await fsp.rename(tmpFile, config.dataFile);
    } catch (err) {
      console.error('[miyu] 保存房间数据失败：', err.message);
      try {
        await fsp.rm(tmpFile, { force: true });
      } catch {
        /* ignore */
      }
    } finally {
      saveInFlight = false;
      if (saveDirty) scheduleSave();
    }
  }

  function flushSaveSync() {
    try {
      fs.mkdirSync(config.dataDir, { recursive: true });
      const tmpFile = `${config.dataFile}.${process.pid}.exit.tmp`;
      fs.writeFileSync(tmpFile, serializeRooms(), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpFile, config.dataFile);
    } catch (err) {
      console.error('[miyu] 退出前保存失败：', err.message);
    }
  }

  loadRooms();

  /* ------------------------------ SSE ------------------------------ */

  function sseWrite(client, event, data) {
    if (client.superseded || client.res.writableEnded || client.res.destroyed) return false;
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  function sseEndWithEvent(res, event, data) {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      res.end();
    } catch {
      try {
        res.end();
      } catch {
        /* ignore */
      }
    }
  }

  function broadcast(room, event, data, exceptPeerId = null) {
    for (const client of room.clients.values()) {
      if (client.peerId === exceptPeerId) continue;
      sseWrite(client, event, data);
    }
  }

  function stopClientTimers(client) {
    if (client.leaveTimer) {
      clearTimeout(client.leaveTimer);
      client.leaveTimer = null;
    }
    if (client.pingTimer) {
      clearInterval(client.pingTimer);
      client.pingTimer = null;
    }
  }

  function expireRoom(room) {
    for (const client of room.clients.values()) {
      stopClientTimers(client);
      if (!client.superseded) {
        sseWrite(client, 'room', { type: 'expired' });
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
      }
    }
    room.clients.clear();
    rooms.delete(room.id);
    scheduleSave();
  }

  function cleanupExpired(now = Date.now()) {
    for (const room of [...rooms.values()]) {
      if (room.expiresAt <= now) expireRoom(room);
    }
  }

  function getLiveRoom(roomId, now = Date.now()) {
    const room = rooms.get(roomId);
    if (!room) return null;
    if (room.expiresAt <= now) {
      expireRoom(room);
      return null;
    }
    return room;
  }

  function verifyRoomCookie(req, room) {
    const token = roomAuthToken(req, room.id);
    if (!TOKEN_RE.test(token)) return false;
    return safeEqualText(sha256B64url(token), room.authHash);
  }

  function sseHeaders() {
    return {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    };
  }

  /* ------------------------------ 静态文件 ------------------------------ */

  async function serveStatic(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendText(res, 405, 'Method Not Allowed', { Allow: 'GET, HEAD' });
    }
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return sendText(res, 400, 'Bad Request');
    }
    if (pathname.includes('\0')) return sendText(res, 400, 'Bad Request');
    if (pathname === '/') pathname = '/index.html';
    const segments = pathname.split('/').filter(Boolean);
    if (segments.some((seg) => seg.startsWith('.') || seg === '..')) return sendText(res, 404, 'Not Found');
    const filePath = path.resolve(config.publicDir, `.${pathname}`);
    if (filePath !== config.publicDir && !filePath.startsWith(config.publicDir + path.sep)) {
      return sendText(res, 403, 'Forbidden');
    }
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return sendText(res, 404, 'Not Found');
    }
    if (!stat.isFile()) return sendText(res, 404, 'Not Found');
    const ext = path.extname(filePath).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    let body;
    try {
      body = await fsp.readFile(filePath);
    } catch {
      return sendText(res, 404, 'Not Found');
    }
    const headers = {
      'Content-Type': type,
      'Content-Length': body.length,
      'Cache-Control': 'no-cache',
    };
    if (path.basename(filePath) === 'sw.js') headers['Service-Worker-Allowed'] = '/';
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  /* ------------------------------ API ------------------------------ */

  function roomFromPathOrThrow(roomId) {
    if (!ROOM_ID_RE.test(roomId)) throw httpError(404, 'invalid_room', '房间不存在或已过期');
    const room = getLiveRoom(roomId);
    if (!room) throw httpError(410, 'room_expired', '房间不存在或已过期');
    return room;
  }

  async function handleCreateRoom(req, res) {
    const ip = clientIp(req, config.trustProxy);
    const limited = createLimiter.take(ip);
    if (!limited.ok) {
      const retryAfter = Math.ceil(limited.retryAfterMs / 1000);
      throw httpError(429, 'rate_limited', '创建房间太频繁，请稍后再试', { 'Retry-After': String(retryAfter) });
    }
    const body = await readJson(req, 4096);
    const { roomId, authHash, authToken } = body;
    if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) throw httpError(400, 'invalid_room_id', '房间编号格式不正确');
    if (typeof authHash !== 'string' || !TOKEN_RE.test(authHash) || typeof authToken !== 'string' || !TOKEN_RE.test(authToken)) {
      throw httpError(400, 'invalid_credentials', '房间凭证格式不正确');
    }
    if (!safeEqualText(sha256B64url(authToken), authHash)) {
      throw httpError(400, 'invalid_credentials', '房间凭证不匹配');
    }
    cleanupExpired();
    if (rooms.has(roomId)) throw httpError(409, 'room_exists', '房间编号已存在，请重新创建');
    if (rooms.size >= config.maxRooms) throw httpError(503, 'room_limit', '服务器房间数量已达上限，请稍后再试');
    let ttlHours = Number(body.ttlHours);
    if (!Number.isFinite(ttlHours)) ttlHours = config.defaultTtlHours;
    ttlHours = Math.min(config.maxTtlHours, Math.max(config.minTtlHours, ttlHours));
    const now = Date.now();
    const expiresAt = now + Math.round(ttlHours * 3600 * 1000);
    rooms.set(roomId, {
      id: roomId,
      authHash,
      createdAt: now,
      expiresAt,
      events: [],
      clients: new Map(),
    });
    scheduleSave();
    res.setHeader('Set-Cookie', roomCookie(req, config, roomId, authToken, Math.ceil((expiresAt - now) / 1000)));
    sendJson(res, 201, { ok: true, roomId, expiresAt, now, serverNow: now });
  }

  async function handleAuthRoom(req, res, roomId) {
    const ip = clientIp(req, config.trustProxy);
    const limited = authLimiter.take(`${ip}|${roomId}`);
    if (!limited.ok) {
      const retryAfter = Math.ceil(limited.retryAfterMs / 1000);
      throw httpError(429, 'rate_limited', '尝试太频繁，请稍后再试', { 'Retry-After': String(retryAfter) });
    }
    const body = await readJson(req, 4096);
    const room = roomFromPathOrThrow(roomId);
    const token = body.authToken;
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw httpError(401, 'invalid_token', '邀请链接无效，或房间密钥不匹配');
    if (!safeEqualText(sha256B64url(token), room.authHash)) {
      throw httpError(401, 'invalid_token', '邀请链接无效，或房间密钥不匹配');
    }
    const now = Date.now();
    res.setHeader('Set-Cookie', roomCookie(req, config, roomId, token, Math.ceil((room.expiresAt - now) / 1000)));
    sendJson(res, 200, {
      ok: true,
      roomId,
      expiresAt: room.expiresAt,
      now,
      maxPeers: config.maxPeers,
      maxTextLength: config.maxTextLength,
      historyLimit: config.historyLimit,
    });
  }

  function handleStream(req, res, url, roomId) {
    // 读取 cookie 并先做一次存在性检查，再以 SSE 事件告诉浏览器端原因：
    // EventSource 无法读取普通 HTTP 错误体，这样客户端可以正确区分过期/无权限/满员。
    res.writeHead(200, sseHeaders());
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(': connected\n\n');

    if (!ROOM_ID_RE.test(roomId)) return sseEndWithEvent(res, 'room', { type: 'expired' });
    const room = getLiveRoom(roomId);
    if (!room) return sseEndWithEvent(res, 'room', { type: 'expired' });
    if (!verifyRoomCookie(req, room)) return sseEndWithEvent(res, 'room', { type: 'unauthorized' });
    const peerId = url.searchParams.get('peer') || '';
    const peerKey = url.searchParams.get('pt') || '';
    if (!PEER_ID_RE.test(peerId)) return sseEndWithEvent(res, 'room', { type: 'bad-request' });

    const now = Date.now();
    const existing = room.clients.get(peerId) || null;
    if (existing) {
      // 同一个 peerId 只能由持有该连接 peerKey 的客户端重连 / 替换；
      // 房间 Cookie 是所有成员共享的，不能单凭它顶掉别人的在线连接。
      if (!PEER_KEY_RE.test(peerKey) || !existing.peerKeyHash || !safeEqualText(sha256B64url(peerKey), existing.peerKeyHash)) {
        return sseEndWithEvent(res, 'room', { type: 'peer_conflict' });
      }
    } else if (!PEER_KEY_RE.test(peerKey)) {
      return sseEndWithEvent(res, 'room', { type: 'bad-request' });
    }
    if (!existing && room.clients.size >= config.maxPeers) return sseEndWithEvent(res, 'room', { type: 'full' });

    const peers = [];
    for (const c of room.clients.values()) {
      if (c.peerId !== peerId && !c.superseded) peers.push(c.peerId);
    }
    const history = room.events.slice();
    const client = {
      peerId,
      // 客户端生成的连接级 peerKey（只存哈希）：用于证明「我是这个 peerId 的原来那个连接」。
      peerKeyHash: sha256B64url(peerKey),
      // 服务端为每个 SSE 连接签发的发送令牌：/send 必须同时持有它和房间 Cookie。
      // 注意：房间成员共享房间密钥，这只能阻止普通客户端用别人的 peerId 走发送接口，
      // 不能提供成员级身份认证（详见 README 的安全边界）。
      sendToken: crypto.randomBytes(24).toString('base64url'),
      res,
      connectedAt: now,
      leaveTimer: null,
      pingTimer: null,
      superseded: false,
    };

    res.on('error', () => {});
    res.write('retry: 2000\n\n');
    sseWrite(client, 'welcome', {
      type: 'welcome',
      peers,
      history,
      expiresAt: room.expiresAt,
      now,
      historyLimit: config.historyLimit,
      maxPeers: config.maxPeers,
      sendToken: client.sendToken,
    });

    if (existing) {
      if (existing.leaveTimer) {
        clearTimeout(existing.leaveTimer);
        existing.leaveTimer = null;
      }
      existing.superseded = true;
      stopClientTimers(existing);
      try {
        existing.res.end();
      } catch {
        /* ignore */
      }
    }
    room.clients.set(peerId, client);

    if (!existing) broadcast(room, 'presence', { type: 'join', peer: peerId }, peerId);

    client.pingTimer = setInterval(() => {
      if (client.superseded || res.writableEnded || res.destroyed) return;
      try {
        res.write(': ping\n\n');
      } catch {
        /* close 事件会负责清理 */
      }
    }, config.pingIntervalMs);
    if (client.pingTimer.unref) client.pingTimer.unref();

    let cleaned = false;
    const onClose = () => {
      if (cleaned) return;
      cleaned = true;
      if (client.pingTimer) {
        clearInterval(client.pingTimer);
        client.pingTimer = null;
      }
      if (client.superseded) return;
      if (room.clients.get(peerId) !== client) return;
      // 宽限期：短暂断线重连（同一 peerId）不触发 leave/join，避免通话被误结束。
      client.leaveTimer = setTimeout(() => {
        client.leaveTimer = null;
        if (room.clients.get(peerId) !== client) return;
        room.clients.delete(peerId);
        broadcast(room, 'presence', { type: 'leave', peer: peerId });
      }, config.leaveGraceMs);
      if (client.leaveTimer.unref) client.leaveTimer.unref();
    };
    res.on('close', onClose);
  }

  async function handleSend(req, res, roomId) {
    if (req.headers['x-ciphertalk'] !== '1') {
      throw httpError(403, 'csrf_rejected', '缺少客户端标识');
    }
    const room = roomFromPathOrThrow(roomId);
    if (!verifyRoomCookie(req, room)) throw httpError(401, 'invalid_token', '房间凭证已失效');
    const peerId = String(req.headers['x-peer-id'] || '');
    const peerClient = room.clients.get(peerId);
    if (!PEER_ID_RE.test(peerId) || !peerClient) {
      throw httpError(409, 'peer_not_connected', '连接尚未就绪，请稍后再试');
    }
    if (!safeEqualText(String(req.headers['x-peer-token'] || ''), peerClient.sendToken || '')) {
      throw httpError(403, 'invalid_peer_token', '连接凭证已更新，请重试');
    }
    const bodyLimit = Math.max(16384, Math.ceil(config.maxEnvelopeBytes / 3) * 4 * 2 + 4096);
    const body = await readJson(req, bodyLimit);
    const data = body.data;
    if (!data || typeof data !== 'object' || typeof data.iv !== 'string' || typeof data.ct !== 'string') {
      throw httpError(400, 'invalid_envelope', '密文信封格式不正确');
    }
    if (!B64URL_RE.test(data.iv) || !B64URL_RE.test(data.ct)) {
      throw httpError(400, 'invalid_envelope', '密文信封格式不正确');
    }
    const ivBytes = Buffer.from(data.iv, 'base64url');
    const ctBytes = Buffer.from(data.ct, 'base64url');
    if (ivBytes.length !== 12 || ctBytes.length < 16) {
      throw httpError(400, 'invalid_envelope', '密文信封格式不正确');
    }
    if (ctBytes.length > config.maxEnvelopeBytes) {
      throw httpError(413, 'envelope_too_large', '密文内容超出大小限制');
    }
    const limited = sendLimiter.take(`${roomId}|${peerId}`);
    if (!limited.ok) {
      const retryAfter = Math.max(1, Math.ceil(limited.retryAfterMs / 1000));
      throw httpError(429, 'rate_limited', '发送太快了，请稍后再试', { 'Retry-After': String(retryAfter) });
    }
    // ephemeral=true 的信封（资料交换、通话信令、未来的 typing 等）只实时广播，不写入历史。
    // 服务器仍然只看到密文，但需要区分「是否暂存」；聊天消息使用 ephemeral=false。
    const ephemeral = body.ephemeral === true;
    const event = {
      id: crypto.randomBytes(9).toString('base64url'),
      from: peerId,
      ts: Date.now(),
      data: { iv: data.iv, ct: data.ct },
    };
    if (ephemeral) {
      event.ephemeral = true;
    } else {
      room.events.push(event);
      if (room.events.length > config.historyLimit) room.events.splice(0, room.events.length - config.historyLimit);
      scheduleSave();
    }
    broadcast(room, 'event', event);
    sendJson(res, 202, { ok: true, id: event.id, ts: event.ts, ephemeral });
  }

  function handleIce(req, res, roomId) {
    const room = roomFromPathOrThrow(roomId);
    if (!verifyRoomCookie(req, room)) throw httpError(401, 'invalid_token', '房间凭证已失效');
    sendJson(res, 200, { ok: true, iceServers: config.iceServers });
  }

  async function handleApi(req, res, url) {
    const rawSegments = url.pathname.split('/').filter(Boolean);
    const segments = rawSegments.map((seg) => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return seg;
      }
    });
    const method = req.method || 'GET';

    if (segments[0] !== 'api') return sendJson(res, 404, { ok: false, error: 'not_found', message: '接口不存在' });

    if (segments.length === 2 && segments[1] === 'health') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '不支持的请求方法' }, { Allow: 'GET, HEAD' });
      return sendJson(res, 200, { ok: true, app: 'miyu', name: config.appName, version: config.version, time: Date.now() });
    }

    if (segments.length === 2 && segments[1] === 'config') {
      if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '不支持的请求方法' }, { Allow: 'GET, HEAD' });
      const ttlOptions = [24, 168, 720].filter((h) => h >= config.minTtlHours && h <= config.maxTtlHours);
      if (!ttlOptions.length) ttlOptions.push(Math.round(config.defaultTtlHours * 100) / 100);
      return sendJson(res, 200, {
        ok: true,
        app: 'miyu',
        name: config.appName,
        version: config.version,
        publicUrl: config.publicUrl,
        maxPeers: config.maxPeers,
        maxTextLength: config.maxTextLength,
        historyLimit: config.historyLimit,
        defaultTtlHours: config.defaultTtlHours,
        ttlOptions,
        iceConfigured: Boolean(config.iceServers.some((s) => String(s.urls || '').includes('turn'))),
      });
    }

    if (segments.length === 2 && segments[1] === 'rooms') {
      if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '不支持的请求方法' }, { Allow: 'POST' });
      return handleCreateRoom(req, res);
    }

    if (segments.length === 4 && segments[1] === 'rooms') {
      const roomId = segments[2];
      const action = segments[3];
      if (!ROOM_ID_RE.test(roomId)) throw httpError(404, 'invalid_room', '房间不存在或已过期');
      if (action === 'auth') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '不支持的请求方法' }, { Allow: 'POST' });
        return handleAuthRoom(req, res, roomId);
      }
      if (action === 'stream') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '不支持的请求方法' }, { Allow: 'GET' });
        return handleStream(req, res, url, roomId);
      }
      if (action === 'send') {
        if (method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '不支持的请求方法' }, { Allow: 'POST' });
        return handleSend(req, res, roomId);
      }
      if (action === 'ice') {
        if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '不支持的请求方法' }, { Allow: 'GET' });
        return handleIce(req, res, roomId);
      }
    }

    return sendJson(res, 404, { ok: false, error: 'not_found', message: '接口不存在' });
  }

  const server = http.createServer((req, res) => {
    setCommonHeaders(res);
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      return sendText(res, 400, 'Bad Request');
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      handleApi(req, res, url).catch((err) => {
        if (res.headersSent) {
          try {
            res.end();
          } catch {
            /* ignore */
          }
          return;
        }
        if (err && err.expose) {
          sendJson(res, err.status || 400, { ok: false, error: err.code || 'bad_request', message: err.message }, err.headers || {});
        } else {
          console.error('[miyu] 未处理的请求错误：', err && err.message ? err.message : err);
          sendJson(res, 500, { ok: false, error: 'internal_error', message: '服务器开小差了，请稍后再试' });
        }
      });
      return;
    }
    serveStatic(req, res, url).catch((err) => {
      console.error('[miyu] 静态资源错误：', err && err.message ? err.message : err);
      if (!res.headersSent) sendText(res, 500, 'Internal Server Error');
      else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    });
  });

  server.headersTimeout = 20000;
  server.requestTimeout = 30000;
  server.keepAliveTimeout = 65000;

  const cleanupTimer = setInterval(() => {
    try {
      cleanupExpired();
      createLimiter.prune();
      authLimiter.prune();
      sendLimiter.prune(Date.now(), new Set(rooms.keys()));
    } catch (err) {
      console.error('[miyu] 定时清理出错：', err.message);
    }
  }, config.cleanupIntervalMs);
  if (cleanupTimer.unref) cleanupTimer.unref();

  async function close() {
    clearInterval(cleanupTimer);
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
    }
    for (const room of rooms.values()) {
      for (const client of room.clients.values()) {
        stopClientTimers(client);
        client.superseded = true;
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
      }
      room.clients.clear();
    }
    await new Promise((resolve) => server.close(() => resolve()));
    await flushSave();
  }

  return {
    config,
    rooms,
    server,
    close,
    flushSave,
    flushSaveSync,
    expireRoom,
    cleanupExpired,
  };
}

/* -------------------------------------------------------------------------- */
/* 入口                                                                        */
/* -------------------------------------------------------------------------- */

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMain) {
  let app;
  try {
    app = createApp();
  } catch (err) {
    console.error('[miyu] 启动失败：', err.message);
    process.exit(1);
  }
  const { server, config } = app;
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') console.error(`[miyu] 端口 ${config.port} 已被占用，请设置 PORT 后重试`);
    else console.error('[miyu] 服务错误：', err.message);
    process.exit(1);
  });
  server.listen(config.port, config.host, () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : config.port;
    const shownHost = config.host === '0.0.0.0' || config.host === '::' ? '127.0.0.1' : config.host;
    console.log(`[miyu] ${APP_NAME} v${APP_VERSION}`);
    console.log(`[miyu] listening on http://${shownHost}:${port}`);
    if (config.publicUrl) console.log(`[miyu] public url: ${config.publicUrl}`);
    console.log(`[miyu] 房间密文保存在 ${config.dataFile}（不含任何明文或密钥）`);
  });

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[miyu] 收到 ${signal}，正在安全退出…`);
    try {
      app.flushSaveSync();
    } catch {
      /* ignore */
    }
    const force = setTimeout(() => process.exit(0), 800);
    if (force.unref) force.unref();
    try {
      await app.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
