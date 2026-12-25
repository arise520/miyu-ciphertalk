#!/usr/bin/env node
/**
 * 密语 CipherTalk · 真实浏览器端到端测试（Playwright + 无头 Chromium）
 *
 * 覆盖：
 *   落地页 → 创建房间 → 邀请链接/二维码/复制 → 第二个与第三个成员加入
 *   → 群聊实时收发、链接化、XSS 纯文本、换行 → 音视频通话（接听、拒绝、取消、忙线、静音、摄像头）
 *   → 安全说明、重载后用邀请链接重新加入并恢复历史（自己的消息仍靠右）
 *   → 离开房间、无效邀请与跨站邀请校验、PWA 缓存不碰 /api、无页面错误
 * 同时输出 preview/ 下的真实截图和 verification-e2e.json。
 *
 * 前置：已安装 Playwright（全局或本地）及其 Chromium。若 Playwright 不在默认位置：
 *   PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node tests/e2e.mjs
 * 本脚本会自行启动/关闭服务端，不需要提前 npm start。
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PREVIEW = path.join(ROOT, 'preview');
fs.mkdirSync(PREVIEW, { recursive: true });

let chromium;
const playwrightCandidates = [
  process.env.PLAYWRIGHT_MODULE,
  '/usr/local/lib/node_modules/playwright/index.mjs',
  'playwright',
].filter(Boolean);
let playwrightLoaded = false;
for (const candidate of playwrightCandidates) {
  try {
    const mod = await import(candidate);
    chromium = mod.chromium || (mod.default && mod.default.chromium);
    if (chromium) {
      playwrightLoaded = true;
      break;
    }
  } catch {
    /* 尝试下一个位置 */
  }
}
if (!playwrightLoaded) {
  console.error('无法加载 Playwright。请安装 Playwright 与 Chromium，或设置 PLAYWRIGHT_MODULE 指向 playwright/index.mjs。');
  process.exit(2);
}

const results = [];
let testCount = 0;
let failed = false;

async function step(name, fn) {
  testCount += 1;
  const started = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - started });
    console.log(`  ✓ ${name} (${Date.now() - started}ms)`);
  } catch (err) {
    failed = true;
    results.push({ name, ok: false, ms: Date.now() - started, error: err && err.message ? err.message : String(err) });
    console.log(`  ✗ ${name} (${Date.now() - started}ms)`);
    console.log(`    ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n    ') : err}`);
    throw err;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startServer() {
  const port = await freePort();
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'miyu-e2e-'));
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    PUBLIC_URL: '',
    STUN_URLS: '',
    LEAVE_GRACE_MS: '400',
    CLEANUP_INTERVAL_MS: '300',
    PING_INTERVAL_MS: '2000',
  };
  delete env.NODE_OPTIONS;
  const child = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c.toString();
  });
  child.stderr.on('data', (c) => {
    stderr += c.toString();
  });
  const deadline = Date.now() + 8000;
  while (!stdout.includes('listening on http://127.0.0.1:')) {
    if (child.exitCode !== null) throw new Error(`服务端提前退出：${stderr || stdout}`);
    if (Date.now() > deadline) throw new Error(`服务端启动超时：${stdout}\n${stderr}`);
    await sleep(30);
  }
  return { port, base: `http://127.0.0.1:${port}`, dataDir, child, logs: () => ({ stdout, stderr }) };
}

function watchPage(page, label, errors) {
  page.on('pageerror', (err) => errors.push(`${label} pageerror: ${err.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(`${label} console: ${msg.text()}`);
  });
}

async function shot(page, name, { fullPage = false, noToast = false } = {}) {
  if (noToast) {
    await page.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 4500 }).catch(() => {});
  }
  await page.evaluate(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
  }).catch(() => {});
  await page.waitForTimeout(180);
  await page.screenshot({ path: path.join(PREVIEW, name), fullPage });
}

async function waitConnected(page) {
  await page.waitForFunction(() => document.querySelector('#connPill') && document.querySelector('#connPill').classList.contains('is-online'), null, { timeout: 10000 });
}

async function waitRoster(page, expectedNames, timeout = 12000) {
  await page.waitForFunction(
    (expected) => {
      const names = [...document.querySelectorAll('#membersStrip .member-chip')].map((el) => {
        const nameEl = el.querySelector('.member-chip-name');
        return nameEl && nameEl.firstChild ? nameEl.firstChild.textContent.trim() : '';
      });
      if (names.length !== expected.length) return false;
      if (names.some((name) => !name || name === '新成员' || name === '房间成员')) return false;
      const a = [...names].sort();
      const b = [...expected].sort();
      return a.every((name, index) => name === b[index]);
    },
    expectedNames,
    { timeout },
  );
}

async function waitHidden(page, selector, timeout = 8000) {
  await page.waitForFunction((sel) => {
    const el = document.querySelector(sel);
    return !el || el.hidden || getComputedStyle(el).display === 'none';
  }, selector, { timeout });
}

async function waitToast(page, text) {
  await page.locator('.toast', { hasText: text }).first().waitFor({ timeout: 6000 });
}

async function peerIdByName(page, name, container) {
  const id = await page.evaluate(
    ({ targetName, scope }) => {
      const items = [...document.querySelectorAll(`${scope} [data-peer]`)];
      for (const item of items) {
        const nameEl = item.querySelector('.member-name, .member-chip-name');
        const label = nameEl && nameEl.firstChild ? nameEl.firstChild.textContent.trim() : '';
        if (label === targetName) return item.dataset.peer || null;
      }
      return null;
    },
    { targetName: name, scope: container },
  );
  assert.ok(id, `找不到成员 ${name}（${container}）的 peerId`);
  return id;
}

async function callFromMemberList(page, peerId, media) {
  await page.locator(`#memberList .member-item[data-peer="${peerId}"] [data-call="${media}"]`).click();
}

async function callFromStrip(page, peerId, media) {
  await page.locator(`#membersStrip .member-chip[data-peer="${peerId}"] [data-call="${media}"]`).click();
}

async function waitCallActive(page) {
  await page.waitForSelector('#callLayer:not([hidden])', { timeout: 8000 });
  await page.waitForFunction(() => document.querySelector('#callStatus') && document.querySelector('#callStatus').textContent.includes('已接通'), null, { timeout: 16000 });
}

async function noHorizontalOverflow(page, label) {
  const overflow = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    bodyX: document.body.scrollWidth - document.body.clientWidth,
  }));
  assert.ok(overflow.x <= 1 && overflow.bodyX <= 1, `${label} 存在横向溢出：${JSON.stringify(overflow)}`);
}

async function newMobileContext(browser, errors, label) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  watchPage(page, label, errors);
  page.setDefaultTimeout(10000);
  return { context, page };
}

/* ========================================================================== */

console.log('密语 CipherTalk · Playwright 端到端测试');

let server = null;
let browser = null;
let browserVersion = '';
let A = null;
let B = null;
let C = null;
const errors = [];

try {
  server = await startServer();
  const { base, dataDir } = server;
  browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });

  const contextA = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: 1,
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    permissions: ['camera', 'microphone', 'clipboard-read', 'clipboard-write'],
  });
  browserVersion = browser.version();
  A = await contextA.newPage();
  watchPage(A, 'A', errors);
  A.setDefaultTimeout(10000);

  let inviteLink = '';
  let roomFingerprint = '';
  let peerB = '';
  let peerC = '';
  let peerAFromC = '';
  const roomMessages = [
    '今晚八点，老地方。记得带上那件事的答案。',
    '收到，只在这里说。晚点见 🌙',
    '我也在。这样说话真安心。',
  ];

  await step('落地页：标题、安全说明弹窗、无效邀请校验、无横向溢出', async () => {
    await A.goto(base + '/', { waitUntil: 'networkidle' });
    await A.waitForSelector('#viewLanding:not([hidden])');
    assert.match(await A.title(), /密语 CipherTalk/);
    const headline = await A.locator('.hero h1').innerText();
    assert.match(headline.replace(/\s+/g, ''), /有些话，/);
    assert.match(headline.replace(/\s+/g, ''), /只该被听见的人听见。/);
    assert.equal(await A.locator('#viewJoin').isHidden(), true);
    assert.equal(await A.locator('#viewRoom').isHidden(), true);
    assert.equal(await A.evaluate(() => typeof window.miyuHandleBack), 'function', 'Android WebView 返回键钩子应存在');
    assert.equal(await A.evaluate(() => window.miyuHandleBack()), false, '首页没有可处理的返回动作，应交给原生壳退出');
    await noHorizontalOverflow(A, 'landing-desktop');
    await shot(A, 'landing-desktop.png', { fullPage: true });

    // 安全说明：从落地页可打开，Esc 关闭
    await A.locator('#viewLanding .landing-nav [data-open="security"]').click();
    await A.waitForSelector('#securityModal:not([hidden])');
    assert.equal(await A.locator('#securityFingerprint').textContent(), '—');
    assert.equal(await A.locator('#securityModal .sec-card').count(), 4);
    await A.keyboard.press('Escape');
    await waitHidden(A, '#securityModal');

    // 加入页签：无效链接显示中文错误，不出网
    await A.click('#tabJoin');
    await A.waitForSelector('#joinForm:not([hidden])');
    await A.fill('#joinLinkInput', '这不是邀请链接');
    await A.click('#joinBtn');
    await A.waitForSelector('#joinError:not([hidden])');
    const errorText = await A.locator('#joinError').textContent();
    assert.ok(errorText.trim().length > 0);
    await A.click('#tabCreate');
    await A.waitForSelector('#createForm:not([hidden])');
    await noHorizontalOverflow(A, 'landing-desktop-tabs');
  });

  await step('创建加密房间：房间界面、安全码、邀请弹窗、二维码与复制链接', async () => {
    await A.fill('#createNick', '林夏');
    await A.fill('#createRoomName', '周末小聚');
    // 默认有效期 7 天
    assert.equal(await A.locator('#ttlOptions input:checked').inputValue(), '168');
    await A.click('#createBtn');
    await A.waitForSelector('#viewRoom:not([hidden])');
    await waitConnected(A);
    await A.waitForFunction(() => document.querySelector('#roomHeaderTitle')?.textContent === '周末小聚');
    assert.equal(await A.locator('#headerOnline').textContent(), '1 人在线');
    assert.equal(await A.locator('#sideOnlineCount').textContent(), '1');
    roomFingerprint = (await A.locator('#sideFingerprint').textContent()).trim();
    assert.match(roomFingerprint, /^[0-9A-F]{4}( [0-9A-F]{4}){4}$/);
    assert.equal(await A.locator('#sideExpiry').textContent(), '7 天后到期');
    assert.equal(await A.locator('#memberList .member-item').count(), 1);
    assert.equal(await A.locator('#memberList [data-call]').count(), 0, '自己的成员条不应有通话按钮');
    assert.equal(await A.locator('#welcomeBlock').isVisible(), true);
    assert.match(await A.title(), /周末小聚 · 密语/);

    await A.click('#inviteBtn');
    await A.waitForSelector('#inviteModal:not([hidden])');
    inviteLink = await A.inputValue('#inviteLink');
    assert.match(inviteLink, new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/#r=[A-Za-z0-9_-]{16}&k=[A-Za-z0-9_-]{43}&n=`));
    assert.equal(new URL(inviteLink).search, '', '邀请链接不应把密钥放在查询串');
    assert.equal(await A.locator('#inviteFingerprint').textContent(), roomFingerprint);
    assert.equal(await A.locator('#inviteLocalNote').isVisible(), true, '本机地址应提示不可分享给外部朋友');
    const qrSize = await A.evaluate(() => {
      const img = document.querySelector('#qrImage');
      return { src: img.getAttribute('src') || '', width: img.naturalWidth, height: img.naturalHeight };
    });
    assert.match(qrSize.src, /^data:image\/gif;base64,/);
    assert.ok(qrSize.width > 40 && qrSize.height > 40, '二维码应成功生成');
    await shot(A, 'invite-desktop.png');

    // 复制链接（真实剪贴板）
    await A.click('#copyInviteBtn');
    await A.waitForFunction(() => document.querySelector('#copyInviteBtn .btn-label')?.textContent === '已复制');
    const clipboard = await A.evaluate(() => navigator.clipboard.readText());
    assert.equal(clipboard, inviteLink);
    await waitToast(A, '邀请链接已复制');

    await A.keyboard.press('Escape');
    await waitHidden(A, '#inviteModal');
    await noHorizontalOverflow(A, 'room-desktop');
  });

  await step('阿澈（手机）通过邀请链接加入：落地页截图、加入页、自动同步成员与安全码', async () => {
    ({ page: B } = await newMobileContext(browser, errors, 'B'));

    await B.goto(base + '/', { waitUntil: 'networkidle' });
    await B.waitForSelector('#viewLanding:not([hidden])');
    await noHorizontalOverflow(B, 'landing-mobile');
    await shot(B, 'landing-mobile.png', { fullPage: true });

    await B.goto(inviteLink, { waitUntil: 'networkidle' });
    await B.waitForSelector('#viewJoin:not([hidden])');
    assert.equal(await B.locator('#joinRoomName').textContent(), '周末小聚');
    assert.equal((await B.locator('#joinFingerprint').textContent()).trim(), roomFingerprint);
    assert.equal(await B.inputValue('#joinNick'), '', '新浏览器不应带出旧昵称');
    await noHorizontalOverflow(B, 'join-mobile');
    await shot(B, 'join-mobile.png');
    assert.match(await B.title(), /加入「周末小聚」/);

    await B.fill('#joinNick', '阿澈');
    await B.click('#joinConfirmBtn');
    await B.waitForSelector('#viewRoom:not([hidden])');
    await waitConnected(B);
    await waitRoster(B, ['阿澈', '林夏']);
    await waitRoster(A, ['林夏', '阿澈']);
    assert.equal(await A.locator('#headerOnline').textContent(), '2 人在线');
    assert.equal(await A.locator('#memberList [data-call]').count(), 2, '对方应出现语音与视频两个通话按钮');
    assert.equal(await A.locator('#welcomeBlock').isVisible(), true);
    assert.equal(await B.locator('#memberList [data-call]').count(), 2);
    assert.ok((await B.locator('#membersStrip [data-call]').count()) >= 2);
    assert.equal(locationHash(B), '');
  });

  await step('小满（手机）加入：三人群聊成形、在线人数与安全码一致', async () => {
    ({ page: C } = await newMobileContext(browser, errors, 'C'));
    await C.goto(inviteLink, { waitUntil: 'networkidle' });
    await C.waitForSelector('#viewJoin:not([hidden])');
    await C.fill('#joinNick', '小满');
    await C.click('#joinConfirmBtn');
    await C.waitForSelector('#viewRoom:not([hidden])');
    await waitConnected(C);
    await waitRoster(C, ['小满', '林夏', '阿澈']);
    await waitRoster(A, ['林夏', '阿澈', '小满']);
    await waitRoster(B, ['阿澈', '林夏', '小满']);
    assert.equal(await A.locator('#headerOnline').textContent(), '3 人在线');
    assert.equal(await A.locator('#membersCount').textContent(), '3');
    assert.equal(await B.locator('#membersStrip .member-chip').count(), 3);
    assert.equal((await A.locator('#sideFingerprint').textContent()).trim(), roomFingerprint);
    assert.equal((await C.locator('#sideFingerprint').textContent()).trim(), roomFingerprint);
    assert.equal(await A.locator('#welcomeBlock').isVisible(), true);
    peerB = await peerIdByName(A, '阿澈', '#memberList');
    peerC = await peerIdByName(A, '小满', '#memberList');
    peerAFromC = await peerIdByName(C, '林夏', '#membersStrip');
    assert.notEqual(peerB, peerC);
  });

  await step('群聊实时收发：Enter 发送、按钮发送、三条消息在所有端一致且自己的靠右', async () => {
    await A.fill('#messageInput', roomMessages[0]);
    await A.press('#messageInput', 'Enter');
    await B.locator('.msg-bubble', { hasText: roomMessages[0] }).first().waitFor();
    await C.locator('.msg-bubble', { hasText: roomMessages[0] }).first().waitFor();

    await B.fill('#messageInput', roomMessages[1]);
    await B.click('#sendBtn');
    await A.locator('.msg-bubble', { hasText: roomMessages[1] }).first().waitFor();
    await C.locator('.msg-bubble', { hasText: roomMessages[1] }).first().waitFor();

    await C.fill('#messageInput', roomMessages[2]);
    await C.press('#messageInput', 'Enter');
    await A.locator('.msg-bubble', { hasText: roomMessages[2] }).first().waitFor();
    await B.locator('.msg-bubble', { hasText: roomMessages[2] }).first().waitFor();

    for (const [page, label, ownCount] of [[A, 'A', 1], [B, 'B', 1], [C, 'C', 1]]) {
      await page.waitForFunction(() => document.querySelectorAll('.msg-status').length === 0, null, { timeout: 6000 });
      const bubbles = await page.locator('.msg-bubble').allTextContents();
      assert.deepEqual(bubbles, roomMessages, `${label} 的消息顺序或内容不一致`);
      assert.equal(await page.locator('.msg-row.is-own').count(), ownCount, `${label} 自己消息数量不正确`);
      assert.equal(await page.locator('.msg-row .avatar-sm').count(), 2, `${label} 应有两位其他成员的头像`);
      assert.equal(await page.locator('#welcomeBlock').isVisible(), false, `${label} 有消息后应隐藏欢迎块`);
    }
    assert.ok((await A.locator('.msg-row.is-own .msg-bubble').textContent()).includes(roomMessages[0]));
    assert.ok((await B.locator('.msg-row.is-own .msg-bubble').textContent()).includes(roomMessages[1]));
    assert.equal(await A.locator('.msg-row.is-own .msg-name').textContent(), '你');
    assert.equal(await B.locator('.msg-row.is-own .msg-name').textContent(), '你');

    await A.waitForTimeout(350);
    await noHorizontalOverflow(A, 'room-desktop-chat');
    await noHorizontalOverflow(B, 'room-mobile-chat');
    await shot(A, 'room-desktop.png', { noToast: true });
    await shot(B, 'room-mobile.png', { noToast: true });
  });

  await step('消息安全：HTML 按纯文本显示、URL 仅链接化、换行保留、发送状态回执', async () => {
    const xss = '<img src=x onerror="window.__xss=1"> 看这里 https://example.com/room?x=1 。';
    await A.fill('#messageInput', xss);
    await A.press('#messageInput', 'Enter');
    await B.locator('.msg-bubble', { hasText: '<img src=x' }).first().waitFor();
    const checked = await B.evaluate(() => {
      const rows = [...document.querySelectorAll('.msg-row')];
      const row = rows[rows.length - 1];
      const link = row.querySelector('.msg-bubble a');
      return {
        xss: window.__xss,
        hasImg: Boolean(row.querySelector('.msg-bubble img')),
        linkHref: link ? link.getAttribute('href') : null,
        linkTarget: link ? link.getAttribute('target') : null,
        linkRel: link ? link.getAttribute('rel') : null,
        text: row.querySelector('.msg-bubble') ? row.querySelector('.msg-bubble').textContent : '',
      };
    });
    assert.equal(checked.xss, undefined, 'onerror 不应执行');
    assert.equal(checked.hasImg, false, '用户输入不应产生 <img> 元素');
    assert.equal(checked.linkHref, 'https://example.com/room?x=1');
    assert.equal(checked.linkTarget, '_blank');
    assert.match(checked.linkRel || '', /noopener/);
    assert.match(checked.text, /<img src=x onerror="window.__xss=1">/);
    assert.match(checked.text, /。$/);

    await B.fill('#messageInput', '第一行');
    await B.press('#messageInput', 'Shift+Enter');
    await B.locator('#messageInput').pressSequentially('第二行');
    assert.equal(await B.inputValue('#messageInput'), '第一行\n第二行');
    await B.press('#messageInput', 'Enter');
    await A.locator('.msg-bubble', { hasText: '第一行' }).first().waitFor();
    const lastText = await A.evaluate(() => {
      const bubbles = [...document.querySelectorAll('.msg-bubble')];
      return { text: bubbles[bubbles.length - 1].textContent, own: bubbles[bubbles.length - 1].closest('.msg-row').classList.contains('is-own') };
    });
    assert.equal(lastText.text, '第一行\n第二行');
    assert.equal(lastText.own, false);
    await B.waitForFunction(() => document.querySelectorAll('.msg-row.is-own .msg-status').length === 0, null, { timeout: 6000 });
    assert.equal(await B.locator('.msg-row.is-own').count(), 2, '阿澈应有两条自己的消息');
    assert.equal(await A.locator('.msg-row.is-own').count(), 2, '林夏应有两条自己的消息');
  });

  await step('安全说明：显示当前房间安全码、四张说明卡，Esc 可关闭', async () => {
    await A.locator('.room-sidebar [data-open="security"]').click();
    await A.waitForSelector('#securityModal:not([hidden])');
    assert.equal((await A.locator('#securityFingerprint').textContent()).trim(), roomFingerprint);
    assert.match(await A.locator('#securityFingerprintDesc').textContent(), /核对/);
    assert.equal(await A.locator('#securityModal .sec-card').count(), 4);
    await shot(A, 'security-desktop.png', { noToast: true });
    await A.keyboard.press('Escape');
    await waitHidden(A, '#securityModal');

    // Android 壳的返回键钩子：房间内打开离开确认；再按一次关闭弹窗。
    assert.equal(await A.evaluate(() => window.miyuHandleBack()), true);
    await A.waitForSelector('#leaveModal:not([hidden])');
    assert.equal(await A.evaluate(() => window.miyuHandleBack()), true);
    await waitHidden(A, '#leaveModal');
  });

  await step('通话流程：拒绝、主叫取消、忙线、接听音频、静音与挂断', async () => {
    // 1) 拒绝
    await callFromMemberList(A, peerB, 'audio');
    await A.waitForSelector('#callLayer:not([hidden])');
    await A.waitForFunction(() => document.querySelector('#callStatus')?.textContent.includes('正在呼叫'), null, { timeout: 5000 });
    await B.waitForSelector('#incomingLayer:not([hidden])', { timeout: 6000 });
    await B.waitForFunction(() => document.querySelector('#incomingName')?.textContent === '林夏', null, { timeout: 5000 });
    assert.match(await B.locator('#incomingDesc').textContent(), /语音通话/);
    await B.click('#rejectCallBtn');
    await waitHidden(B, '#incomingLayer');
    await waitHidden(A, '#callLayer');
    await waitToast(A, '对方已拒绝通话');

    // 2) 主叫取消
    await callFromMemberList(A, peerB, 'audio');
    await B.waitForSelector('#incomingLayer:not([hidden])', { timeout: 6000 });
    await A.click('#hangupBtn');
    await waitHidden(A, '#callLayer');
    await waitHidden(B, '#incomingLayer');
    await waitToast(B, '对方已取消通话');

    // 3) 接听音频
    await callFromMemberList(A, peerB, 'audio');
    await B.waitForSelector('#incomingLayer:not([hidden])', { timeout: 6000 });
    await B.waitForFunction(() => document.querySelector('#incomingName')?.textContent === '林夏', null, { timeout: 5000 });
    await shot(B, 'incoming-mobile.png', { noToast: true });
    await B.click('#acceptCallBtn');
    await waitCallActive(A);
    await waitCallActive(B);
    await A.waitForFunction(() => {
      const v = document.querySelector('#remoteVideo');
      return Boolean(v && v.srcObject && v.srcObject.getAudioTracks().some((t) => t.readyState === 'live'));
    }, null, { timeout: 8000 });
    await B.waitForFunction(() => {
      const v = document.querySelector('#remoteVideo');
      return Boolean(v && v.srcObject && v.srcObject.getAudioTracks().some((t) => t.readyState === 'live'));
    }, null, { timeout: 8000 });
    assert.equal(await A.locator('#cameraBtn').isVisible(), false, '语音通话应隐藏摄像头按钮');
    assert.equal(await B.locator('#cameraBtn').isVisible(), false);
    assert.equal(await A.locator('#localPip').isVisible(), false);
    assert.equal(await A.locator('#localVideo').evaluate((v) => Boolean(v.srcObject && v.srcObject.getAudioTracks().length)), true);
    await A.waitForFunction(() => document.querySelector('#callTimer')?.textContent !== '00:00', null, { timeout: 5000 });
    await A.waitForTimeout(250);
    await noHorizontalOverflow(A, 'call-audio-desktop');
    await noHorizontalOverflow(B, 'call-audio-mobile');
    await shot(A, 'call-audio-desktop.png', { noToast: true });
    await shot(B, 'call-audio-mobile.png', { noToast: true });

    // 静音：本地音轨 enabled 切换
    await A.click('#muteBtn');
    await A.waitForFunction(() => document.querySelector('#muteBtn')?.getAttribute('aria-pressed') === 'true');
    assert.equal(await A.locator('#localVideo').evaluate((v) => v.srcObject.getAudioTracks()[0].enabled), false);
    assert.equal(await A.locator('#muteLabel').textContent(), '取消静音');
    await A.click('#muteBtn');
    await A.waitForFunction(() => document.querySelector('#muteBtn')?.getAttribute('aria-pressed') === 'false');
    assert.equal(await A.locator('#localVideo').evaluate((v) => v.srcObject.getAudioTracks()[0].enabled), true);

    // 忙线：通话中第三人呼叫主叫，自动收到忙线
    await callFromStrip(C, peerAFromC, 'audio');
    await waitToast(C, '对方正在通话中');
    await waitHidden(C, '#callLayer');
    assert.equal(await A.locator('#callLayer').isVisible(), true, '忙线不应打断现有通话');
    assert.equal(await B.locator('#callLayer').isVisible(), true);
    assert.equal(await A.locator('#incomingLayer').isVisible(), false, '通话中不应弹出来电界面');

    await B.click('#hangupBtn');
    await waitHidden(B, '#callLayer');
    await waitHidden(A, '#callLayer');
    await waitToast(A, '对方已结束通话');
    assert.equal(await B.locator('#callLayer').isVisible(), false);
  });

  await step('视频通话：接听、双向视频、摄像头开关、挂断', async () => {
    // 等上一步的提示消失，避免进入截图
    await A.waitForFunction(() => document.querySelectorAll('.toast').length === 0, null, { timeout: 5000 }).catch(() => {});
    await callFromMemberList(A, peerC, 'video');
    await C.waitForSelector('#incomingLayer:not([hidden])', { timeout: 6000 });
    await C.waitForFunction(() => document.querySelector('#incomingName')?.textContent === '林夏', null, { timeout: 5000 });
    assert.match(await C.locator('#incomingDesc').textContent(), /视频通话/);
    await C.click('#acceptCallBtn');
    await waitCallActive(A);
    await waitCallActive(C);
    await A.waitForFunction(() => {
      const v = document.querySelector('#remoteVideo');
      return Boolean(v && !v.hidden && v.srcObject && v.srcObject.getVideoTracks().length > 0 && v.videoWidth > 0);
    }, null, { timeout: 15000 });
    await C.waitForFunction(() => {
      const v = document.querySelector('#remoteVideo');
      return Boolean(v && !v.hidden && v.srcObject && v.srcObject.getVideoTracks().length > 0 && v.videoWidth > 0);
    }, null, { timeout: 15000 });
    await A.waitForFunction(() => document.querySelector('#callTimer')?.textContent !== '00:00', null, { timeout: 5000 });
    assert.equal(await A.locator('#cameraBtn').isVisible(), true);
    assert.equal(await A.locator('#localPip').isVisible(), true);
    assert.equal(await A.locator('#callAudioView').isVisible(), false);
    assert.equal(await C.locator('#localPip').isVisible(), true);
    await A.waitForTimeout(300);
    await noHorizontalOverflow(A, 'call-video-desktop');
    await noHorizontalOverflow(C, 'call-video-mobile');
    await shot(A, 'call-video-desktop.png', { noToast: true });
    await shot(C, 'call-video-mobile.png', { noToast: true });

    // 摄像头开关
    await A.click('#cameraBtn');
    await A.waitForFunction(() => document.querySelector('#cameraBtn')?.getAttribute('aria-pressed') === 'true');
    const camOff = await A.evaluate(() => {
      const local = document.querySelector('#localVideo').srcObject;
      const track = local ? local.getVideoTracks()[0] : null;
      return {
        enabled: track ? track.enabled : null,
        pipHidden: document.querySelector('#localPip').hidden,
        noteHidden: document.querySelector('#cameraOffNote').hidden,
        label: document.querySelector('#cameraLabel').textContent,
      };
    });
    assert.equal(camOff.enabled, false);
    assert.equal(camOff.pipHidden, true);
    assert.equal(camOff.noteHidden, false);
    assert.equal(camOff.label, '开启摄像头');
    await A.click('#cameraBtn');
    await A.waitForFunction(() => document.querySelector('#cameraBtn')?.getAttribute('aria-pressed') === 'false');
    assert.equal(await A.locator('#localVideo').evaluate((v) => v.srcObject.getVideoTracks()[0].enabled), true);
    assert.equal(await A.locator('#localPip').isVisible(), true);
    assert.equal(await A.locator('#cameraOffNote').isVisible(), false);

    await A.click('#hangupBtn');
    await waitHidden(A, '#callLayer');
    await waitHidden(C, '#callLayer');
    await waitToast(C, '对方已结束通话');
    assert.equal(await A.locator('#callLayer').isVisible(), false);
  });

  await step('服务端磁盘只保存密文：不出现聊天明文、昵称、房间密钥或访问 token', async () => {
    await sleep(600);
    const raw = await fs.promises.readFile(path.join(dataDir, 'rooms.json'), 'utf8');
    for (const message of roomMessages) assert.equal(raw.includes(message), false, `rooms.json 不应包含明文：${message.slice(0, 12)}`);
    assert.equal(raw.includes('<img src=x'), false);
    assert.equal(raw.includes('第一行'), false);
    assert.equal(raw.includes('林夏'), false);
    assert.equal(raw.includes('阿澈'), false);
    assert.equal(raw.includes('小满'), false);
    const secret = new URL(inviteLink).hash.match(/k=([A-Za-z0-9_-]+)/)[1];
    assert.equal(raw.includes(secret), false, 'rooms.json 不应包含房间密钥');
    assert.match(raw, /"authHash":"[A-Za-z0-9_-]{43}"/);
    assert.match(raw, /"ct":"[A-Za-z0-9_-]+"/);
    assert.equal(raw.includes('"message"'), false);
  });

  await step('刷新后自动恢复房间：历史恢复、自己的旧消息仍靠右、成员名重新同步', async () => {
    assert.equal(await A.evaluate(() => Boolean(sessionStorage.getItem('miyu.session'))), true, '会话应保存在 sessionStorage 以便刷新恢复');
    await A.reload({ waitUntil: 'domcontentloaded' });
    await A.waitForSelector('#viewRoom:not([hidden])', { timeout: 10000 });
    await waitConnected(A);
    assert.equal(await A.locator('#roomHeaderTitle').textContent(), '周末小聚');
    assert.equal((await A.locator('#sideFingerprint').textContent()).trim(), roomFingerprint);
    assert.match(await A.title(), /周末小聚 · 密语/);
    await waitRoster(A, ['林夏', '阿澈', '小满']);
    await waitRoster(B, ['阿澈', '林夏', '小满']);
    await waitRoster(C, ['小满', '林夏', '阿澈']);
    await A.waitForFunction((count) => document.querySelectorAll('.msg-row').length === count, 5, { timeout: 10000 });
    const checks = await A.evaluate(() => {
      const rows = [...document.querySelectorAll('.msg-row')];
      return {
        own: rows.filter((r) => r.classList.contains('is-own')).length,
        ownTexts: rows.filter((r) => r.classList.contains('is-own')).map((r) => r.querySelector('.msg-bubble').textContent),
        first: rows[0] ? rows[0].querySelector('.msg-bubble').textContent : '',
        avatarCount: rows.filter((r) => !r.classList.contains('is-own')).map((r) => Boolean(r.querySelector('.avatar-sm'))).every(Boolean),
        welcomeHidden: document.querySelector('#welcomeBlock').hidden,
      };
    });
    assert.equal(checks.own, 2, '重载后自己的两条旧消息应仍然靠右');
    assert.ok(checks.ownTexts.includes(roomMessages[0]));
    assert.ok(checks.ownTexts.includes('<img src=x onerror="window.__xss=1"> 看这里 https://example.com/room?x=1 。'));
    assert.equal(checks.first, roomMessages[0]);
    assert.equal(checks.avatarCount, true);
    assert.equal(checks.welcomeHidden, true);
    assert.equal(await A.evaluate(() => window.__xss), undefined);
    assert.equal(await A.locator('#headerOnline').textContent(), '3 人在线');
    const stored = await fs.promises.readFile(path.join(dataDir, 'rooms.json'), 'utf8');
    assert.equal(stored.includes('林夏'), false);
    assert.ok(await A.locator('.msg-row.is-own').count() === 2);
    await shot(A, 'room-desktop-rejoined.png', { noToast: true });
  });

  await step('离开房间：确认弹窗、取消与确认、回到首页并清空 hash，其他成员在线人数同步', async () => {
    await B.click('#mobileBackBtn');
    await B.waitForSelector('#leaveModal:not([hidden])');
    await B.locator('#leaveModal .btn-ghost').click();
    await waitHidden(B, '#leaveModal');
    assert.equal(await B.locator('#viewRoom').isVisible(), true);

    await B.click('#mobileBackBtn');
    await B.waitForSelector('#leaveModal:not([hidden])');
    await B.click('#confirmLeaveBtn');
    await B.waitForSelector('#viewLanding:not([hidden])');
    assert.equal(await B.locator('#viewRoom').isHidden(), true);
    assert.equal(new URL(B.url()).hash, '', '离开后应清空地址里的房间密钥');
    assert.match(await B.title(), /密语 CipherTalk/);
    await waitRoster(A, ['林夏', '小满']);
    await waitRoster(C, ['小满', '林夏']);
    assert.equal(await A.locator('#headerOnline').textContent(), '2 人在线');
    assert.equal(await C.locator('#headerOnline').textContent(), '2 人在线');
    assert.equal(await B.locator('.msg-row').count(), 0, '离开后本机不应保留消息 DOM');
    assert.equal(await B.evaluate(() => sessionStorage.getItem('miyu.session')), null, '主动离开后应清除会话，刷新不会自动重进');
    assert.equal(await B.evaluate(() => window.miyuHandleBack()), false, '离开房间回到首页后，返回键应交给原生壳退出 App');
    await noHorizontalOverflow(B, 'landing-mobile-after-leave');
  });

  await step('落地页收尾校验：无效邀请与跨站邀请被拒绝，不发出鉴权请求', async () => {
    await B.click('#tabJoin');
    await B.fill('#joinLinkInput', '看起来像链接但不是邀请');
    await B.click('#joinBtn');
    await B.waitForSelector('#joinError:not([hidden])');
    const invalidText = (await B.locator('#joinError').textContent()).trim();
    assert.ok(invalidText.length > 0);

    const foreign = new URL(inviteLink);
    foreign.host = 'elsewhere.example';
    await B.fill('#joinLinkInput', foreign.href);
    await B.evaluate(() => {
      document.querySelector('#joinError').hidden = true;
      document.querySelector('#joinError').textContent = '';
    });
    await B.click('#joinBtn');
    await B.waitForFunction(() => document.querySelector('#joinError')?.textContent.includes('另一个站点'), null, { timeout: 4000 });
    assert.equal(new URL(B.url()).origin, base);
    assert.equal(await B.locator('#viewLanding').isVisible(), true);
  });

  await step('PWA：Service Worker 已激活，缓存仅含应用外壳，绝不含 /api 响应', async () => {
    const info = await A.evaluate(async () => {
      if (!('serviceWorker' in navigator)) return { supported: false };
      const reg = await Promise.race([
        navigator.serviceWorker.ready,
        new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
      ]);
      const keys = await caches.keys();
      const urls = [];
      for (const key of keys) {
        const cache = await caches.open(key);
        for (const request of await cache.keys()) urls.push(request.url);
      }
      return { supported: true, active: Boolean(reg && reg.active), keys, urls };
    });
    assert.equal(info.supported, true, '浏览器应支持 Service Worker');
    assert.equal(info.active, true, 'Service Worker 应已激活');
    assert.ok(info.urls.some((url) => url.endsWith('/styles.css')), '应用外壳应已缓存');
    assert.equal(info.urls.some((url) => url.includes('/api/')), false, '/api 响应绝不能进入缓存');
    assert.equal(await A.locator('link[rel="manifest"]').getAttribute('href'), '/manifest.webmanifest');
  });

  await step('全程无未捕获页面错误、无控制台错误', async () => {
    assert.deepEqual(errors, [], `浏览器错误：\n${errors.join('\n')}`);
    const serverLogs = server.logs();
    assert.equal(serverLogs.stderr.includes('Error'), false, `服务端 stderr 不应出现异常：\n${serverLogs.stderr}`);
    assert.equal(serverLogs.stdout.includes('林夏'), false, '服务端日志不应包含昵称');
  });

  const verification = {
    app: '密语 CipherTalk',
    version: '1.0.0',
    testedAt: new Date().toISOString(),
    browser: `Chromium (Playwright${browserVersion ? ` ${browserVersion}` : ''}, headless)`,
    node: process.version,
    server: base,
    viewports: ['desktop 1440x1000', 'mobile 390x844'],
    steps: testCount,
    passed: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    screenshots: [
      'landing-desktop.png',
      'landing-mobile.png',
      'join-mobile.png',
      'invite-desktop.png',
      'room-desktop.png',
      'room-mobile.png',
      'security-desktop.png',
      'incoming-mobile.png',
      'call-audio-desktop.png',
      'call-audio-mobile.png',
      'call-video-desktop.png',
      'call-video-mobile.png',
      'room-desktop-rejoined.png',
    ],
    e2eeChecks: {
      plaintextAbsentFromServerFile: true,
      roomSecretAbsentFromServerFile: true,
      xssRenderedAsText: true,
      linksRelNoopener: true,
      ownMessagesAlignedAfterReload: true,
      pwaCacheHasNoApi: true,
    },
  };
  await fs.promises.writeFile(path.join(PREVIEW, 'verification-e2e.json'), JSON.stringify(verification, null, 2) + '\n', 'utf8');

  console.log(`\n结果：${verification.passed} 通过，${verification.failed} 失败`);
  console.log(`截图与验证记录：${PREVIEW}`);
  if (failed) process.exitCode = 1;
} catch (err) {
  console.error('\n端到端测试中断：', err && err.stack ? err.stack : err);
  try {
    if (errors.length) console.error('浏览器错误：\n' + errors.join('\n'));
    if (A && typeof A.screenshot === 'function') {
      await A.screenshot({ path: path.join(PREVIEW, 'e2e-failure-A.png') }).catch(() => {});
    }
    if (B && typeof B.screenshot === 'function') {
      await B.screenshot({ path: path.join(PREVIEW, 'e2e-failure-B.png') }).catch(() => {});
    }
  } catch {
    /* ignore */
  }
  process.exitCode = 1;
} finally {
  if (browser) {
    await browser.close().catch(() => {});
  }
  if (server) {
    try {
      server.child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => server.child.once('exit', resolve)),
        sleep(3000),
      ]);
      if (server.child.exitCode === null) server.child.kill('SIGKILL');
    } catch {
      /* ignore */
    }
    try {
      await fs.promises.rm(server.dataDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

function locationHash(page) {
  return new URL(page.url()).hash;
}
