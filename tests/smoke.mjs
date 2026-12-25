#!/usr/bin/env node
/**
 * 密语 CipherTalk · 服务端 API / SSE / 加密信封集成测试
 * 零测试框架依赖；真实启动 server.mjs，用 fetch + SSE 走完整流程。
 * 运行：node tests/smoke.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROTOCOL_VERSION,
  b64urlEncode,
  createAuthorId,
  createRoomSecret,
  deriveRoomCredentials,
  openEnvelope,
  randomBytes,
  randomId,
  sealEnvelope,
  sha256B64url,
} from '../public/crypto.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const children = new Set();
const tempDirs = new Set();

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  const started = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name} (${Date.now() - started}ms)`);
  } catch (err) {
    failed += 1;
    failures.push({ name, err });
    console.log(`  ✗ ${name}`);
    console.log(`    ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n    ') : err}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function once(child, event) {
  return new Promise((resolve) => child.once(event, (...args) => resolve(args)));
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function makeTempDir(prefix = 'miyu-test-') {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

async function startServer(extraEnv = {}) {
  const port = await freePort();
  const dataDir = extraEnv.DATA_DIR || (await makeTempDir());
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    PUBLIC_URL: 'https://chat.example.com',
    TRUST_PROXY: '1',
    STUN_URLS: '',
    CLEANUP_INTERVAL_MS: '100',
    LEAVE_GRACE_MS: '600',
    PING_INTERVAL_MS: '3000',
    MIN_TTL_HOURS: '0.0002',
    ...extraEnv,
  };
  delete env.NODE_OPTIONS;
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  const deadline = Date.now() + 8000;
  while (!stdout.includes('listening on http://127.0.0.1:')) {
    if (child.exitCode !== null) throw new Error(`服务器提前退出：${stderr || stdout}`);
    if (Date.now() > deadline) throw new Error(`服务器启动超时：${stdout}\n${stderr}`);
    await sleep(25);
  }
  const base = `http://127.0.0.1:${port}`;
  const state = { base, port, dataDir, child };
  state.logs = () => ({ stdout, stderr });
  state.rawGet = (rawPath) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      });
      req.on('error', reject);
      req.end();
    });
  state.stop = async ({ keepData = false } = {}) => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), sleep(3000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    children.delete(child);
    if (!keepData) {
      await fs.promises.rm(dataDir, { recursive: true, force: true });
      tempDirs.delete(dataDir);
    }
  };
  return state;
}

function cookieNameFor(roomId) {
  return `ct_${crypto.createHash('sha256').update(roomId, 'utf8').digest('hex').slice(0, 16)}`;
}

function cookieFromResponse(res) {
  const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie')].filter(Boolean);
  if (!setCookies.length) return '';
  return setCookies[0].split(';')[0];
}

async function api(base, method, pathname, { body, cookie, headers = {}, rawBody } = {}) {
  const finalHeaders = { Accept: 'application/json', ...headers };
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';
  if (cookie) finalHeaders.Cookie = cookie;
  const res = await fetch(base + pathname, {
    method,
    headers: finalHeaders,
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 保留 text */
  }
  return { res, status: res.status, json, text };
}

async function createRoom(base, { ttlHours = 1, headers = {}, secretOverride = null, roomIdOverride = null } = {}) {
  const generated = createRoomSecret();
  const roomId = roomIdOverride || generated.roomId;
  const secret = secretOverride || generated.secret;
  const creds = await deriveRoomCredentials({ roomId, secret });
  const result = await api(base, 'POST', '/api/rooms', {
    body: { roomId, authHash: creds.authHash, authToken: creds.authToken, ttlHours },
    headers,
  });
  return { roomId, secret, creds, result, cookie: cookieFromResponse(result.res) };
}

async function authRoom(base, room, { token = room.creds.authToken, headers = {} } = {}) {
  const result = await api(base, 'POST', `/api/rooms/${room.roomId}/auth`, { body: { authToken: token }, headers });
  return { ...result, cookie: cookieFromResponse(result.res) };
}

class SseClient {
  constructor(base, roomId, cookie, peerId, peerKey = randomId(24)) {
    this.base = base;
    this.roomId = roomId;
    this.cookie = cookie;
    this.peerId = peerId;
    this.peerKey = peerKey;
    this.events = [];
    this.waiters = [];
    this.closed = false;
    this.buffer = '';
    this.sendToken = null;
    this.controller = null;
  }

  async open() {
    this.controller = new AbortController();
    const response = await fetch(`${this.base}/api/rooms/${this.roomId}/stream?peer=${this.peerId}&pt=${this.peerKey}`, {
      headers: { Accept: 'text/event-stream', Cookie: this.cookie },
      signal: this.controller.signal,
    });
    this.response = response;
    if (!response.ok || !response.body) throw new Error(`SSE HTTP ${response.status}`);
    this.reader = response.body.getReader();
    this.decoder = new TextDecoder();
    void this.readLoop();
    return this;
  }

  async readLoop() {
    try {
      while (true) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buffer += this.decoder.decode(value, { stream: true });
        let index;
        while ((index = this.buffer.indexOf('\n\n')) >= 0) {
          const block = this.buffer.slice(0, index);
          this.buffer = this.buffer.slice(index + 2);
          this.handleBlock(block);
        }
      }
    } catch (err) {
      if (!this.closed) this.readError = err;
    } finally {
      this.closed = true;
      this.notify();
    }
  }

  handleBlock(block) {
    let event = 'message';
    const dataLines = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!dataLines.length) return;
    let data;
    try {
      data = JSON.parse(dataLines.join('\n'));
    } catch {
      return;
    }
    if (event === 'welcome' && typeof data.sendToken === 'string') this.sendToken = data.sendToken;
    this.events.push({ event, data });
    this.notify();
  }

  notify() {
    for (const waiter of [...this.waiters]) {
      const found = this.events.slice(waiter.from).find(waiter.predicate);
      if (found) {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        waiter.resolve(found);
      } else if (this.closed) {
        clearTimeout(waiter.timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        waiter.reject(new Error('SSE 已关闭，但未等到期望的事件'));
      }
    }
  }

  waitFor(predicate, { timeout = 5000, from = 0 } = {}) {
    const found = this.events.slice(from).find(predicate);
    if (found) return Promise.resolve(found);
    if (this.closed) return Promise.reject(new Error('SSE 已关闭，但未等到期望的事件'));
    return new Promise((resolve, reject) => {
      const waiter = {
        from,
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          reject(new Error('等待 SSE 事件超时'));
        }, timeout),
      };
      this.waiters.push(waiter);
    });
  }

  waitForEvent(event, predicate = () => true, options = {}) {
    return this.waitFor((item) => item.event === event && predicate(item.data), options);
  }

  async openAndWelcome() {
    await this.open();
    const welcome = await this.waitForEvent('welcome');
    return welcome.data;
  }

  mark() {
    return this.events.length;
  }

  close() {
    this.closed = true;
    if (this.controller) this.controller.abort();
  }
}

function peer(prefix = 'peer') {
  return `${prefix}-${randomId(9)}`;
}

async function sendPayload(base, room, sse, payload, { ephemeral = false, peerId = sse.peerId, sendToken = sse.sendToken, cookie = room.cookie, headers = {} } = {}) {
  const envelope = await sealEnvelope(room.creds.encKey, { roomId: room.roomId, from: peerId, payload });
  const result = await api(base, 'POST', `/api/rooms/${room.roomId}/send`, {
    cookie,
    headers: { 'X-CipherTalk': '1', 'X-Peer-Id': peerId, 'X-Peer-Token': sendToken || '', ...headers },
    body: { data: envelope, ephemeral },
  });
  return { ...result, envelope };
}

function chatPayload(text, { mid = randomId(12), aid = createAuthorId(), nick = '林夏' } = {}) {
  return { v: PROTOCOL_VERSION, kind: 'chat', mid, aid, nick, text };
}

async function readDataFile(dataDir, waitMs = 450) {
  await sleep(waitMs);
  const raw = await fs.promises.readFile(path.join(dataDir, 'rooms.json'), 'utf8');
  return { raw, json: JSON.parse(raw) };
}

function expectStatus(result, status, label = '') {
  assert.equal(result.status, status, `${label} 期望 HTTP ${status}，实际 ${result.status}：${result.text.slice(0, 200)}`);
}

/* ========================================================================== */

console.log('密语 CipherTalk · 服务端 API / SSE 集成测试');
console.log(`Node ${process.version}`);

const main = await startServer();
let special = null;
let persistence = null;
let sseA = null;
let sseB = null;
let sseC = null;

try {
  /* ---------------------------- 静态资源与配置 ---------------------------- */

  await test('健康检查、配置与 PWA 资源可用', async () => {
    const health = await api(main.base, 'GET', '/api/health');
    expectStatus(health, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.app, 'miyu');

    const config = await api(main.base, 'GET', '/api/config');
    expectStatus(config, 200);
    assert.equal(config.json.publicUrl, 'https://chat.example.com/');
    assert.deepEqual(config.json.ttlOptions, [24, 168, 720]);
    assert.equal(config.json.maxPeers, 16);
    assert.equal(config.json.iceConfigured, false);
    assert.equal('iceServers' in config.json, false, '配置接口不应提前泄露 TURN 凭证');

    const index = await fetch(`${main.base}/`);
    expectStatus({ status: index.status, text: '' }, 200);
    const html = await index.text();
    assert.match(html, /密语 CipherTalk/);
    assert.match(html, /id="createForm"/);
    const csp = index.headers.get('content-security-policy');
    assert.match(csp, /default-src 'self'/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(index.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(index.headers.get('x-frame-options'), 'DENY');
    assert.match(index.headers.get('permissions-policy'), /camera=\(self\)/);

    const manifest = await fetch(`${main.base}/manifest.webmanifest`);
    expectStatus({ status: manifest.status, text: '' }, 200);
    assert.match(manifest.headers.get('content-type'), /manifest\+json/);
    const manifestJson = await manifest.json();
    assert.equal(manifestJson.name, '密语 CipherTalk');
    assert.equal(manifestJson.icons.some((icon) => icon.purpose === 'maskable'), true);

    const sw = await fetch(`${main.base}/sw.js`);
    expectStatus({ status: sw.status, text: '' }, 200);
    assert.equal(sw.headers.get('service-worker-allowed'), '/');
    assert.match(await sw.text(), /miyu-shell-v/);

    const icon = await fetch(`${main.base}/icons/icon-192.png`);
    expectStatus({ status: icon.status, text: '' }, 200);
    assert.equal(icon.headers.get('content-type'), 'image/png');

    const appJs = await fetch(`${main.base}/app.js`);
    expectStatus({ status: appJs.status, text: '' }, 200);
    assert.match(appJs.headers.get('content-type'), /javascript/);
  });

  await test('静态文件服务阻止路径穿越与隐藏文件', async () => {
    for (const rawPath of [
      '/..%2fserver.mjs',
      '/..%2f..%2fserver.mjs',
      '/%2e%2e/server.mjs',
      '/icons/..%2f..%2fserver.mjs',
      '/.env',
      '/.git/config',
      '/icons/.hidden',
    ]) {
      const res = await main.rawGet(rawPath);
      assert.notEqual(res.status, 200, `${rawPath} 不应可访问`);
      assert.equal(res.text.includes('createApp'), false, `${rawPath} 泄露了服务端源码`);
      assert.equal(res.text.includes('listen('), false, `${rawPath} 泄露了服务端源码`);
    }
    const missing = await main.rawGet('/definitely-not-here.js');
    assert.equal(missing.status, 404);
    const head = await fetch(`${main.base}/`, { method: 'HEAD' });
    expectStatus({ status: head.status, text: '' }, 200);
    assert.equal(await head.text(), '');
  });

  await test('API 方法、未知路由、CSRF 与 CORS 行为', async () => {
    const getRooms = await api(main.base, 'GET', '/api/rooms');
    expectStatus(getRooms, 405);
    assert.equal(getRooms.res.headers.get('allow'), 'POST');

    const unknown = await api(main.base, 'GET', '/api/nope');
    expectStatus(unknown, 404);
    assert.equal(unknown.json.error, 'not_found');

    const options = await fetch(`${main.base}/api/rooms`, { method: 'OPTIONS' });
    assert.notEqual(options.status, 200);
    assert.equal(options.headers.get('access-control-allow-origin'), null);
    assert.equal(options.headers.get('access-control-allow-headers'), null);

    const getAuth = await api(main.base, 'GET', '/api/rooms/AAAAAAAAAAAAAAAA/auth');
    expectStatus(getAuth, 405);

    const invalidJson = await api(main.base, 'POST', '/api/rooms', { rawBody: '{bad json', headers: { 'Content-Type': 'application/json' } });
    expectStatus(invalidJson, 400);
    assert.equal(invalidJson.json.error, 'invalid_json');

    const tooLarge = await api(main.base, 'POST', '/api/rooms', { rawBody: JSON.stringify({ padding: 'x'.repeat(5000) }), headers: { 'Content-Type': 'application/json' } });
    expectStatus(tooLarge, 413);
    assert.equal(tooLarge.json.error, 'body_too_large');
  });

  /* ---------------------------- 房间创建与鉴权 ---------------------------- */

  let roomA;
  let roomB;

  await test('创建房间：返回有效期与 HttpOnly / SameSite=Strict Cookie，不泄露密钥', async () => {
    roomA = await createRoom(main.base, { ttlHours: 24 });
    expectStatus(roomA.result, 201);
    assert.equal(roomA.result.json.ok, true);
    assert.equal(roomA.result.json.roomId, roomA.roomId);
    assert.equal(typeof roomA.result.json.expiresAt, 'number');
    assert.equal(roomA.result.json.expiresAt - roomA.result.json.now, 24 * 3600 * 1000);
    assert.equal(roomA.cookie, `${cookieNameFor(roomA.roomId)}=${roomA.creds.authToken}`);
    const setCookie = roomA.result.res.headers.getSetCookie()[0];
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.match(setCookie, new RegExp(`Path=/api/rooms/${roomA.roomId}`));
    assert.match(setCookie, /Max-Age=86400/);
    assert.equal(setCookie.includes('Secure'), false, '直连 HTTP 不应带 Secure');
    assert.equal(roomA.result.text.includes(roomA.secret), false);
    assert.equal(roomA.result.text.includes(roomA.creds.authToken), false);
    assert.equal(roomA.result.text.includes(roomA.creds.authHash), false);

    // 在可信反向代理的 HTTPS 请求上，Cookie 应带 Secure
    const secureAttempt = await createRoom(main.base, {
      ttlHours: 1,
      headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '203.0.113.9' },
    });
    expectStatus(secureAttempt.result, 201);
    assert.match(secureAttempt.result.res.headers.getSetCookie()[0], /Secure/);

    // 同一房间号不能重复创建
    const again = await api(main.base, 'POST', '/api/rooms', {
      body: { roomId: roomA.roomId, authHash: roomA.creds.authHash, authToken: roomA.creds.authToken, ttlHours: 1 },
    });
    expectStatus(again, 409);
    assert.equal(again.json.error, 'room_exists');

    // 凭证必须自洽
    const mismatch = await api(main.base, 'POST', '/api/rooms', {
      body: { roomId: randomId(12), authHash: await sha256B64url('different-token'), authToken: roomA.creds.authToken, ttlHours: 1 },
    });
    expectStatus(mismatch, 400);
    assert.equal(mismatch.json.error, 'invalid_credentials');

    const badId = await api(main.base, 'POST', '/api/rooms', {
      body: { roomId: 'short', authHash: roomA.creds.authHash, authToken: roomA.creds.authToken, ttlHours: 1 },
    });
    expectStatus(badId, 400);
    assert.equal(badId.json.error, 'invalid_room_id');
  });

  await test('鉴权：错误 token 401、有效 token 200、未知/非法房间 404 或 410', async () => {
    const wrong = await authRoom(main.base, roomA, { token: (await deriveRoomCredentials(createRoomSecret())).authToken });
    expectStatus(wrong, 401);
    assert.equal(wrong.cookie, '');
    assert.match(wrong.json.message, /无效|不匹配/);

    const good = await authRoom(main.base, roomA);
    expectStatus(good, 200);
    assert.equal(good.json.expiresAt, roomA.result.json.expiresAt);
    assert.equal(good.json.maxPeers, 16);
    assert.equal(good.cookie, roomA.cookie);
    assert.match(good.res.headers.getSetCookie()[0], /HttpOnly/);

    const validShape = await authRoom(main.base, { ...roomA, creds: { ...roomA.creds, authToken: 'A'.repeat(43) } });
    expectStatus(validShape, 401);

    const unknown = await api(main.base, 'POST', `/api/rooms/${randomId(12)}/auth`, { body: { authToken: roomA.creds.authToken } });
    expectStatus(unknown, 410);
    assert.equal(unknown.json.error, 'room_expired');

    const invalidId = await api(main.base, 'POST', '/api/rooms/not-a-room/auth', { body: { authToken: roomA.creds.authToken } });
    expectStatus(invalidId, 404);

    const badJson = await api(main.base, 'POST', `/api/rooms/${roomA.roomId}/auth`, { rawBody: '[]', headers: { 'Content-Type': 'application/json' } });
    expectStatus(badJson, 400);
  });

  await test('ICE 配置端点需要房间 Cookie，且只返回当前房间可用的服务器', async () => {
    const noCookie = await api(main.base, 'GET', `/api/rooms/${roomA.roomId}/ice`);
    expectStatus(noCookie, 401);
    assert.equal(noCookie.json.error, 'invalid_token');

    const wrongCookie = await api(main.base, 'GET', `/api/rooms/${roomA.roomId}/ice`, { cookie: `${cookieNameFor(roomA.roomId)}=${'A'.repeat(43)}` });
    expectStatus(wrongCookie, 401);

    const good = await api(main.base, 'GET', `/api/rooms/${roomA.roomId}/ice`, { cookie: roomA.cookie });
    expectStatus(good, 200);
    assert.deepEqual(good.json.iceServers, []);
    assert.equal(good.cookie, undefined);

    const unknown = await api(main.base, 'GET', `/api/rooms/${randomId(12)}/ice`, { cookie: roomA.cookie });
    expectStatus(unknown, 410);
  });

  /* ---------------------------- SSE 与消息 ---------------------------- */

  const peerA = peer('alice');
  const peerB = peer('bob');
  const peerC = peer('carol');
  let welcomeA;
  let welcomeB;
  let welcomeC;
  let chatMsg;

  await test('SSE 握手：欢迎名单、独立发送令牌、在线加入广播', async () => {
    sseA = new SseClient(main.base, roomA.roomId, roomA.cookie, peerA);
    welcomeA = await sseA.openAndWelcome();
    assert.deepEqual(welcomeA.peers, []);
    assert.equal(typeof welcomeA.sendToken, 'string');
    assert.equal(welcomeA.sendToken.length, 32);
    assert.equal(welcomeA.sendToken.includes(roomA.creds.authToken), false);
    assert.deepEqual(welcomeA.history, []);
    assert.equal(welcomeA.expiresAt, roomA.result.json.expiresAt);

    const markA = sseA.mark();
    sseB = new SseClient(main.base, roomA.roomId, roomA.cookie, peerB);
    welcomeB = await sseB.openAndWelcome();
    assert.deepEqual(welcomeB.peers, [peerA]);
    assert.notEqual(welcomeB.sendToken, sseA.sendToken, '每个连接应拿到不同的发送令牌');
    const joined = await sseA.waitForEvent('presence', (d) => d.type === 'join' && d.peer === peerB, { from: markA });
    assert.equal(joined.data.peer, peerB);

    // 同一 peerId + 正确 peerKey 重连：替换旧连接且不广播 join/leave
    const markA2 = sseA.mark();
    const replacement = new SseClient(main.base, roomA.roomId, roomA.cookie, peerB, sseB.peerKey);
    const welcomeReplacement = await replacement.openAndWelcome();
    assert.deepEqual(welcomeReplacement.peers, [peerA]);
    assert.notEqual(welcomeReplacement.sendToken, welcomeB.sendToken);
    await sleep(120);
    assert.equal(sseA.events.slice(markA2).some((e) => e.event === 'presence'), false, '替换连接不应产生 presence 事件');
    assert.equal(sseB.closed, true, '旧连接应被服务器关闭');
    sseB = replacement;
    sseB.sendToken = welcomeReplacement.sendToken;

    // 没有 peerKey 的其他成员不能顶掉在线连接；原连接保持可用
    const hijacker = new SseClient(main.base, roomA.roomId, roomA.cookie, peerB, randomId(24));
    await hijacker.open();
    const conflict = await hijacker.waitForEvent('room');
    assert.equal(conflict.data.type, 'peer_conflict');
    await sleep(120);
    assert.equal(hijacker.closed, true);
    assert.equal(sseB.closed, false, '原在线连接不应被顶掉');
    assert.equal(sseA.events.slice(markA2).some((e) => e.event === 'presence'), false);
    hijacker.close();
  });

  await test('未授权 / 伪造发送者 / 未连接成员无法发送', async () => {
    const payload = chatPayload('不该被发送');
    const noCsrf = await sendPayload(main.base, roomA, sseA, payload, { headers: { 'X-CipherTalk': '' } });
    expectStatus(noCsrf, 403);
    assert.equal(noCsrf.json.error, 'csrf_rejected');

    const wrongToken = await sendPayload(main.base, roomA, sseA, payload, { sendToken: 'B'.repeat(32) });
    expectStatus(wrongToken, 403);
    assert.equal(wrongToken.json.error, 'invalid_peer_token');

    const noCookie = await api(main.base, 'POST', `/api/rooms/${roomA.roomId}/send`, {
      headers: { 'X-CipherTalk': '1', 'X-Peer-Id': peerA, 'X-Peer-Token': sseA.sendToken },
      body: { data: { iv: 'AAAAAAAAAAAAAAAA', ct: 'A'.repeat(30) }, ephemeral: true },
    });
    expectStatus(noCookie, 401);

    const disconnected = await sendPayload(main.base, roomA, sseA, payload, { peerId: peerC, sendToken: sseA.sendToken });
    expectStatus(disconnected, 409);
    assert.equal(disconnected.json.error, 'peer_not_connected');

    // 其他房间的 Cookie 不能用
    roomB = await createRoom(main.base, { ttlHours: 1 });
    expectStatus(roomB.result, 201);
    const crossRoom = await sendPayload(main.base, roomB, { ...sseA, peerId: peerA, sendToken: welcomeA.sendToken }, payload, { cookie: roomA.cookie });
    expectStatus(crossRoom, 401);

    // 未授权打开 SSE：收到 room unauthorized 事件后关闭
    const intruder = new SseClient(main.base, roomA.roomId, `${cookieNameFor(roomA.roomId)}=${'C'.repeat(43)}`, peer('eve'));
    await intruder.open();
    const roomEvent = await intruder.waitForEvent('room');
    assert.equal(roomEvent.data.type, 'unauthorized');
    await intruder.waitFor(() => false, { timeout: 1500 }).catch(() => {});
    assert.equal(intruder.closed, true);
    intruder.close();

    // 不存在房间的 SSE：expired 事件
    const ghost = new SseClient(main.base, randomId(12), roomA.cookie, peer('ghost'));
    await ghost.open();
    const ghostEvent = await ghost.waitForEvent('room');
    assert.equal(ghostEvent.data.type, 'expired');
    ghost.close();

    // 新连接必须带连接级 peerKey；缺失时以 bad-request 拒绝
    const noKey = new SseClient(main.base, roomA.roomId, roomA.cookie, peer('nokey'), '');
    await noKey.open();
    const noKeyEvent = await noKey.waitForEvent('room');
    assert.equal(noKeyEvent.data.type, 'bad-request');
    noKey.close();
  });

  await test('加密聊天：实时广播、回执、端到端解密与服务器零明文', async () => {
    const plaintext = '今晚八点，老地方。只在这里说，出了这间屋子就忘掉。';
    chatMsg = chatPayload(plaintext, { nick: '林夏' });
    const markA = sseA.mark();
    const markB = sseB.mark();
    const sent = await sendPayload(main.base, roomA, sseA, chatMsg, { ephemeral: false });
    expectStatus(sent, 202);
    assert.equal(sent.json.ok, true);
    assert.equal(sent.json.ephemeral, false);
    assert.equal(sent.envelope.ct.includes(Buffer.from('今晚八点').toString('base64url').slice(0, 8)), false);

    const [evA, evB] = await Promise.all([
      sseA.waitForEvent('event', (d) => d.id === sent.json.id, { from: markA }),
      sseB.waitForEvent('event', (d) => d.id === sent.json.id, { from: markB }),
    ]);
    assert.equal(evA.data.from, peerA);
    assert.equal(evA.data.ts, sent.json.ts);
    assert.deepEqual(Object.keys(evA.data.data).sort(), ['ct', 'iv']);

    // SSE 线上数据里不应出现明文、发送者昵称或 "chat"
    const wireA = JSON.stringify(evA.data);
    assert.equal(wireA.includes('今晚八点'), false);
    assert.equal(wireA.includes('林夏'), false);
    assert.equal(wireA.includes('"chat"'), false);
    assert.equal(wireA.includes('"nick"'), false);

    const opened = await openEnvelope(roomA.creds.encKey, { roomId: roomA.roomId, from: evB.data.from, envelope: evB.data.data });
    assert.deepEqual(opened, chatMsg);

    // 同一个房间密钥：其他成员的密钥也能解开
    const openedWithAKey = await openEnvelope(roomA.creds.encKey, { roomId: roomA.roomId, from: evB.data.from, envelope: evB.data.data });
    assert.equal(openedWithAKey.text, plaintext);

    // 伪造的 AAD（把 from 换成别人）会让接收端认证失败
    await assert.rejects(openEnvelope(roomA.creds.encKey, { roomId: roomA.roomId, from: peerB, envelope: evB.data.data }));
    await assert.rejects(openEnvelope(roomB.creds.encKey, { roomId: roomA.roomId, from: evB.data.from, envelope: evB.data.data }));

    // 服务器磁盘上只有密文、哈希和元数据
    const { raw, json } = await readDataFile(main.dataDir);
    assert.equal(raw.includes(plaintext), false, '落盘数据不应包含消息明文');
    assert.equal(raw.includes('林夏'), false, '落盘数据不应包含昵称明文');
    assert.equal(raw.includes(roomA.secret), false, '落盘数据不应包含房间密钥');
    assert.equal(raw.includes(roomA.creds.authToken), false, '落盘数据不应包含访问 token');
    assert.equal(raw.includes(roomA.creds.authHash), true, '落盘数据应保存访问 token 的哈希');
    const storedRoom = json.rooms.find((r) => r.id === roomA.roomId);
    assert.equal(storedRoom.events.length, 1);
    assert.deepEqual(Object.keys(storedRoom.events[0]).sort(), ['data', 'from', 'id', 'ts']);
    assert.equal(storedRoom.events[0].from, peerA);
    const logText = JSON.stringify(main.logs());
    assert.equal(logText.includes(roomA.secret), false);
    assert.equal(logText.includes(roomA.creds.authToken), false);
    assert.equal(logText.includes(plaintext), false);
  });

  await test('临时信封（资料 / 通话信令）实时转发但不进入历史', async () => {
    const profilePayload = { v: PROTOCOL_VERSION, kind: 'profile', peerId: peerB, aid: createAuthorId(), nick: '阿澈' };
    const markA = sseA.mark();
    const ephemeral = await sendPayload(main.base, roomA, sseB, profilePayload, { ephemeral: true });
    expectStatus(ephemeral, 202);
    assert.equal(ephemeral.json.ephemeral, true);
    const ev = await sseA.waitForEvent('event', (d) => d.id === ephemeral.json.id, { from: markA });
    assert.equal(ev.data.ephemeral, true);
    const decrypted = await openEnvelope(roomA.creds.encKey, { roomId: roomA.roomId, from: peerB, envelope: ev.data.data });
    assert.deepEqual(decrypted, profilePayload);

    const { json } = await readDataFile(main.dataDir);
    const storedRoom = json.rooms.find((r) => r.id === roomA.roomId);
    assert.equal(storedRoom.events.length, 1, '临时信封不应写入房间历史');
    assert.equal(storedRoom.events.some((e) => e.ephemeral), false);
  });

  await test('新成员加入：欢迎事件只有持久化历史，且历史密文可解密', async () => {
    const markA = sseA.mark();
    const markB = sseB.mark();
    sseC = new SseClient(main.base, roomA.roomId, roomA.cookie, peerC);
    welcomeC = await sseC.openAndWelcome();
    assert.deepEqual([...welcomeC.peers].sort(), [peerA, peerB].sort());
    assert.equal(welcomeC.history.length, 1);
    assert.equal(welcomeC.history[0].id !== undefined, true);
    assert.equal(welcomeC.history[0].from, peerA);
    assert.equal(welcomeC.history[0].ephemeral, undefined);
    const [joinA, joinB] = await Promise.all([
      sseA.waitForEvent('presence', (d) => d.type === 'join' && d.peer === peerC, { from: markA }),
      sseB.waitForEvent('presence', (d) => d.type === 'join' && d.peer === peerC, { from: markB }),
    ]);
    assert.equal(joinA.data.peer, peerC);
    assert.equal(joinB.data.peer, peerC);
    const historyPayload = await openEnvelope(roomA.creds.encKey, { roomId: roomA.roomId, from: welcomeC.history[0].from, envelope: welcomeC.history[0].data });
    assert.deepEqual(historyPayload, chatMsg);
    assert.equal(JSON.stringify(welcomeC.history).includes('今晚八点'), false);
  });

  await test('历史顺序：仅持久化聊天进入历史，临时信封不占位', async () => {
    // 房间 B 走一个独立小服务器读取上限配置成本较高；这里用 main 默认上限 200，验证常量行为
    const cfg = await api(main.base, 'GET', '/api/config');
    assert.equal(cfg.json.historyLimit, 200);
    // 发送 3 条消息后检查顺序与 ephemeral 不占用历史
    const room = await createRoom(main.base, { ttlHours: 1 });
    const s = new SseClient(main.base, room.roomId, room.cookie, peer('hist'));
    await s.openAndWelcome();
    for (let i = 0; i < 3; i += 1) {
      const sent = await sendPayload(main.base, room, s, chatPayload(`history-${i}`), { ephemeral: false });
      expectStatus(sent, 202);
    }
    for (let i = 0; i < 5; i += 1) {
      const sent = await sendPayload(main.base, room, s, { v: PROTOCOL_VERSION, kind: 'signal', to: peer('x'), callId: randomId(12), type: 'ping' }, { ephemeral: true });
      expectStatus(sent, 202);
    }
    const rejoin = new SseClient(main.base, room.roomId, room.cookie, peer('hist2'));
    const welcome = await rejoin.openAndWelcome();
    assert.equal(welcome.history.length, 3);
    const texts = [];
    for (const ev of welcome.history) {
      const payload = await openEnvelope(room.creds.encKey, { roomId: room.roomId, from: ev.from, envelope: ev.data });
      texts.push(payload.text);
    }
    assert.deepEqual(texts, ['history-0', 'history-1', 'history-2']);
    s.close();
    rejoin.close();
  });

  await test('信封校验：畸形信封 400、超限 413', async () => {
    const baseHeaders = { 'X-CipherTalk': '1', 'X-Peer-Id': peerA, 'X-Peer-Token': sseA.sendToken };
    const badIv = await api(main.base, 'POST', `/api/rooms/${roomA.roomId}/send`, {
      cookie: roomA.cookie,
      headers: baseHeaders,
      body: { data: { iv: 'AAAA', ct: 'A'.repeat(30) }, ephemeral: true },
    });
    expectStatus(badIv, 400);
    assert.equal(badIv.json.error, 'invalid_envelope');

    const nonB64 = await api(main.base, 'POST', `/api/rooms/${roomA.roomId}/send`, {
      cookie: roomA.cookie,
      headers: baseHeaders,
      body: { data: { iv: 'AAAAAAAAAAAAAAAA', ct: 'not+base64!' }, ephemeral: true },
    });
    expectStatus(nonB64, 400);

    const hugeCt = b64urlEncode(randomBytes(33000));
    const huge = await api(main.base, 'POST', `/api/rooms/${roomA.roomId}/send`, {
      cookie: roomA.cookie,
      headers: baseHeaders,
      body: { data: { iv: b64urlEncode(randomBytes(12)), ct: hugeCt }, ephemeral: true },
    });
    expectStatus(huge, 413);
    assert.equal(huge.json.error, 'envelope_too_large');

    const missingData = await api(main.base, 'POST', `/api/rooms/${roomA.roomId}/send`, {
      cookie: roomA.cookie,
      headers: baseHeaders,
      body: { ephemeral: true },
    });
    expectStatus(missingData, 400);
  });

  await test('短暂断线宽限期：重连不触发 leave / join，旧令牌失效、新令牌可用', async () => {
    const room = await createRoom(main.base, { ttlHours: 1 });
    const watcher = new SseClient(main.base, room.roomId, room.cookie, peer('watch'));
    await watcher.openAndWelcome();
    const p = peer('flaky');
    const markWatcher = watcher.mark();
    const first = new SseClient(main.base, room.roomId, room.cookie, p);
    const firstWelcome = await first.openAndWelcome();
    const joinSeen = await watcher.waitForEvent('presence', (d) => d.type === 'join' && d.peer === p, { from: markWatcher });
    assert.equal(joinSeen.data.peer, p);

    const markBeforeDrop = watcher.mark();
    first.close(); // 断开
    await sleep(150); // < LEAVE_GRACE_MS=600
    const second = new SseClient(main.base, room.roomId, room.cookie, p, first.peerKey);
    const secondWelcome = await second.openAndWelcome();
    assert.notEqual(secondWelcome.sendToken, firstWelcome.sendToken);
    await sleep(700); // 超过宽限期，仍不应出现 leave/join
    const presenceAfter = watcher.events.slice(markBeforeDrop).filter((e) => e.event === 'presence');
    assert.deepEqual(presenceAfter, [], '宽限期内同 peerId 重连不应触发 presence 变化');

    // 旧令牌不可再用
    const staleSend = await sendPayload(main.base, room, { peerId: p, sendToken: firstWelcome.sendToken }, { v: PROTOCOL_VERSION, kind: 'signal', to: peer('x'), callId: randomId(12), type: 'ping' }, { ephemeral: true });
    expectStatus(staleSend, 403);
    assert.equal(staleSend.json.error, 'invalid_peer_token');

    // 新令牌可用
    const freshSend = await sendPayload(main.base, room, second, { v: PROTOCOL_VERSION, kind: 'signal', to: peer('x'), callId: randomId(12), type: 'ping' }, { ephemeral: true });
    expectStatus(freshSend, 202);

    // 真正离开后广播 leave
    const markLeave = watcher.mark();
    second.close();
    const leave = await watcher.waitForEvent('presence', (d) => d.type === 'leave' && d.peer === p, { from: markLeave, timeout: 4000 });
    assert.equal(leave.data.peer, p);
    watcher.close();
  });

  await test('重连后 welcome 重放历史，且不包含临时事件', async () => {
    const room = await createRoom(main.base, { ttlHours: 1 });
    const s = new SseClient(main.base, room.roomId, room.cookie, peer('hist-a'));
    await s.openAndWelcome();
    const sent = await sendPayload(main.base, room, s, chatPayload('reconnect-history'), { ephemeral: false });
    expectStatus(sent, 202);
    await sendPayload(main.base, room, s, { v: PROTOCOL_VERSION, kind: 'profile', peerId: s.peerId, aid: createAuthorId(), nick: '资料' }, { ephemeral: true });
    await sleep(120);
    s.close();
    await sleep(100);
    const again = new SseClient(main.base, room.roomId, room.cookie, s.peerId, s.peerKey);
    const welcome = await again.openAndWelcome();
    assert.equal(welcome.history.length, 1);
    assert.equal(welcome.history[0].id, sent.json.id);
    again.close();
  });

  /* ---------------------------- 过期与清理 ---------------------------- */

  await test('房间到期：在线成员收到 expired 事件，房间与密文从磁盘移除', async () => {
    const room = await createRoom(main.base, { ttlHours: 0.0005 }); // 1.8 秒
    expectStatus(room.result, 201);
    const s = new SseClient(main.base, room.roomId, room.cookie, peer('expiring'));
    await s.openAndWelcome();
    const sent = await sendPayload(main.base, room, s, chatPayload('expire-me'), { ephemeral: false });
    expectStatus(sent, 202);
    const expired = await s.waitForEvent('room', (d) => d.type === 'expired', { timeout: 6000 });
    assert.equal(expired.data.type, 'expired');
    s.close();

    const lateAuth = await authRoom(main.base, room);
    expectStatus(lateAuth, 410);
    assert.equal(lateAuth.json.error, 'room_expired');
    const lateSend = await sendPayload(main.base, room, { peerId: s.peerId, sendToken: 'X'.repeat(32) }, chatPayload('too-late'), { ephemeral: false });
    expectStatus(lateSend, 410);

    const { raw, json } = await readDataFile(main.dataDir);
    assert.equal(json.rooms.some((r) => r.id === room.roomId), false, '到期房间应已从磁盘移除');
    assert.equal(raw.includes(room.roomId), false);
    const ghost = new SseClient(main.base, room.roomId, room.cookie, peer('ghost2'));
    await ghost.open();
    const event = await ghost.waitForEvent('room');
    assert.equal(event.data.type, 'expired');
    ghost.close();
  });

  /* ---------------------------- 持久化与重启 ---------------------------- */

  await test('重启恢复：房间、Hash、密文历史持久化，Cookie 在服务重启后仍有效', async () => {
    const dataDir = await makeTempDir('miyu-persist-');
    persistence = await startServer({ DATA_DIR: dataDir, LEAVE_GRACE_MS: '150' });
    const room = await createRoom(persistence.base, { ttlHours: 1 });
    expectStatus(room.result, 201);
    const client = new SseClient(persistence.base, room.roomId, room.cookie, peer('persist-a'));
    await client.openAndWelcome();
    const message = chatPayload('重启后还在这里的密文');
    const sent = await sendPayload(persistence.base, room, client, message, { ephemeral: false });
    expectStatus(sent, 202);
    await sendPayload(persistence.base, room, client, { v: PROTOCOL_VERSION, kind: 'profile', peerId: client.peerId, aid: createAuthorId(), nick: '临时资料' }, { ephemeral: true });
    const firstLogs = persistence.logs();
    await sleep(400);
    client.close();
    await persistence.stop({ keepData: true });

    const file = await fs.promises.readFile(path.join(dataDir, 'rooms.json'), 'utf8');
    assert.equal(file.includes('重启后还在这里的密文'), false);
    assert.equal(file.includes('临时资料'), false);
    assert.equal(file.includes(room.secret), false);
    assert.equal(file.includes(room.creds.authToken), false);
    assert.equal(file.includes(room.creds.authHash), true);
    const mode = (await fs.promises.stat(path.join(dataDir, 'rooms.json'))).mode & 0o777;
    assert.equal(mode, 0o600, 'rooms.json 应仅所有者可读写');
    assert.equal(firstLogs.stdout.includes(room.secret), false);
    assert.equal(firstLogs.stderr.includes('Error'), false);

    persistence = await startServer({ DATA_DIR: dataDir });
    const auth = await authRoom(persistence.base, room);
    expectStatus(auth, 200);
    assert.equal(auth.json.expiresAt, room.result.json.expiresAt);

    const client2 = new SseClient(persistence.base, room.roomId, room.cookie, peer('persist-b'));
    const welcome = await client2.openAndWelcome();
    assert.equal(welcome.history.length, 1);
    assert.equal(welcome.history[0].id, sent.json.id);
    const decrypted = await openEnvelope(room.creds.encKey, { roomId: room.roomId, from: welcome.history[0].from, envelope: welcome.history[0].data });
    assert.equal(decrypted.text, '重启后还在这里的密文');
    const sent2 = await sendPayload(persistence.base, room, client2, chatPayload('重启后继续发送'), { ephemeral: false });
    expectStatus(sent2, 202);
    client2.close();
  });

  await test('损坏的 rooms.json 会被备份而不是阻止服务启动', async () => {
    await persistence.stop();
    const dir = await makeTempDir('miyu-corrupt-');
    await fs.promises.writeFile(path.join(dir, 'rooms.json'), '{ definitely-not-json', 'utf8');
    const srv = await startServer({ DATA_DIR: dir });
    const health = await api(srv.base, 'GET', '/api/health');
    expectStatus(health, 200);
    const files = await fs.promises.readdir(dir);
    assert.equal(files.some((f) => f.startsWith('rooms.json.corrupt-')), true);
    await srv.stop();
  });

  await test('服务停机期间到期的房间在重启后从磁盘清除并返回 410', async () => {
    const dir = await makeTempDir('miyu-expire-restart-');
    let srv = await startServer({ DATA_DIR: dir, MIN_TTL_HOURS: '0.0002' });
    const room = await createRoom(srv.base, { ttlHours: 1 });
    const client = new SseClient(srv.base, room.roomId, room.cookie, peer('expire-restart'));
    await client.openAndWelcome();
    const sent = await sendPayload(srv.base, room, client, chatPayload('会在停机期间过期'), { ephemeral: false });
    expectStatus(sent, 202);
    await sleep(400);
    client.close();
    await srv.stop({ keepData: true });

    const file = path.join(dir, 'rooms.json');
    const stored = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    const entry = stored.rooms.find((r) => r.id === room.roomId);
    assert.ok(entry, '停机前应已写入房间');
    entry.expiresAt = Date.now() - 1000;
    await fs.promises.writeFile(file, JSON.stringify(stored), 'utf8');

    srv = await startServer({ DATA_DIR: dir, MIN_TTL_HOURS: '0.0002' });
    await sleep(500);
    const cleaned = JSON.parse(await fs.promises.readFile(file, 'utf8'));
    assert.equal(cleaned.rooms.some((r) => r.id === room.roomId), false, '过期房间应在启动后被清除');
    const raw = await fs.promises.readFile(file, 'utf8');
    assert.equal(raw.includes('会在停机期间过期'), false);
    assert.equal(raw.includes(room.roomId), false);
    const late = await authRoom(srv.base, room);
    expectStatus(late, 410);
    await srv.stop();
  });

  /* ---------------------------- 限流 / 满员 / 限额 ---------------------------- */

  await test('专项实例：创建限流、鉴权限流、满员、发送令牌桶', async () => {
    special = await startServer({
      CREATE_LIMIT_PER_HOUR: '2',
      AUTH_LIMIT_PER_MINUTE: '2',
      MAX_PEERS: '2',
      SEND_BURST: '3',
      SEND_RATE: '0.2',
      LEAVE_GRACE_MS: '200',
      CLEANUP_INTERVAL_MS: '100',
      MIN_TTL_HOURS: '0.0002',
    });
    // 每次请求伪造不同的最左侧 X-Forwarded-For；服务器应按最右侧（受信反代追加的真实 IP）限流。
    const r1 = await createRoom(special.base, { ttlHours: 1, headers: { 'X-Forwarded-For': '198.51.100.1, 203.0.113.5' } });
    expectStatus(r1.result, 201, '第 1 个房间');
    const r2 = await createRoom(special.base, { ttlHours: 1, headers: { 'X-Forwarded-For': '198.51.100.2, 203.0.113.5' } });
    expectStatus(r2.result, 201, '第 2 个房间');
    const r3 = await createRoom(special.base, { ttlHours: 1, headers: { 'X-Forwarded-For': '198.51.100.99, 203.0.113.5' } });
    expectStatus(r3.result, 429, '第 3 个房间应被创建限流（伪造 XFF 前缀不能绕过）');
    assert.equal(r3.result.json.error, 'rate_limited');
    assert.equal(Number(r3.result.res.headers.get('retry-after')) > 0, true);

    // 满员：r1 最多 2 人
    const c1 = new SseClient(special.base, r1.roomId, r1.cookie, peer('max1'));
    const w1 = await c1.openAndWelcome();
    assert.equal(w1.maxPeers, 2);
    const c2 = new SseClient(special.base, r1.roomId, r1.cookie, peer('max2'));
    const w2 = await c2.openAndWelcome();
    assert.deepEqual(w2.peers, [c1.peerId]);
    const c3 = new SseClient(special.base, r1.roomId, r1.cookie, peer('max3'));
    await c3.open();
    const full = await c3.waitForEvent('room');
    assert.equal(full.data.type, 'full');
    await sleep(100);
    assert.equal(c3.closed, true);
    c3.close();

    // 鉴权限流（同一 IP + 房间，每分钟 2 次）
    const bad = await deriveRoomCredentials(createRoomSecret());
    const a1 = await authRoom(special.base, r1, { token: bad.authToken });
    expectStatus(a1, 401);
    const a2 = await authRoom(special.base, r1, { token: bad.authToken });
    expectStatus(a2, 401);
    const a3 = await authRoom(special.base, r1, { token: bad.authToken });
    expectStatus(a3, 429);
    assert.equal(a3.json.error, 'rate_limited');
    assert.equal(Number(a3.res.headers.get('retry-after')) > 0, true);

    // 发送令牌桶：容量 3
    const d1 = new SseClient(special.base, r2.roomId, r2.cookie, peer('rate1'));
    await d1.openAndWelcome();
    const signal = { v: PROTOCOL_VERSION, kind: 'signal', to: peer('x'), callId: randomId(12), type: 'ping' };
    for (let i = 0; i < 3; i += 1) {
      const sent = await sendPayload(special.base, r2, d1, signal, { ephemeral: true });
      expectStatus(sent, 202, `令牌桶第 ${i + 1} 条`);
    }
    const limited = await sendPayload(special.base, r2, d1, signal, { ephemeral: true });
    expectStatus(limited, 429);
    assert.equal(limited.json.error, 'rate_limited');
    assert.equal(Number(limited.res.headers.get('retry-after')) > 0, true);

    c1.close();
    c2.close();
    d1.close();
  });

  await test('服务器日志不包含任何密钥、令牌或明文', async () => {
    const allLogs = [main.logs(), special ? special.logs() : null, persistence ? persistence.logs() : null].filter(Boolean);
    for (const logs of allLogs) {
      const combined = logs.stdout + logs.stderr;
      assert.equal(combined.includes(roomA.secret), false);
      assert.equal(combined.includes(roomA.creds.authToken), false);
      assert.equal(combined.includes('今晚八点'), false);
      assert.equal(/invalid_token|authToken/.test(combined), false);
    }
  });
} finally {
  for (const client of [sseA, sseB, sseC]) {
    if (client) {
      try {
        client.close();
      } catch {
        /* ignore */
      }
    }
  }
  for (const server of [main, special, persistence]) {
    if (server) {
      try {
        await server.stop();
      } catch {
        /* ignore */
      }
    }
  }
  for (const dir of tempDirs) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  for (const child of children) {
    try {
      child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
  }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed) {
  for (const { name, err } of failures) console.log(`  - ${name}: ${err && err.message}`);
  process.exit(1);
}
