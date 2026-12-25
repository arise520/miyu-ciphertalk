#!/usr/bin/env node
/**
 * 密语 CipherTalk · 客户端密码学与邀请链接单元测试
 * 运行：node tests/crypto.mjs
 */
import assert from 'node:assert/strict';
import {
  PROTOCOL_VERSION,
  b64urlDecode,
  b64urlEncode,
  buildInvite,
  createRoomSecret,
  createAuthorId,
  deriveRoomCredentials,
  normalizeNickname,
  normalizeRoomName,
  openEnvelope,
  parseInvite,
  randomBytes,
  randomId,
  sealEnvelope,
  sha256B64url,
} from '../public/crypto.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  ✗ ${name}`);
    console.log(`    ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n    ') : err}`);
  }
}

function expectRejects(promise, pattern) {
  return assert.rejects(promise, (err) => {
    if (pattern) assert.match(String(err && err.message ? err.message : err), pattern);
    return true;
  });
}

console.log('密语 CipherTalk · 密码学单元测试');
console.log(`Node ${process.version} · Web Crypto ${globalThis.crypto && globalThis.crypto.subtle ? '可用' : '不可用'}`);

await test('b64url 编解码可逆，非法字符被拒绝', () => {
  const bytes = randomBytes(41);
  const text = b64urlEncode(bytes);
  assert.match(text, /^[A-Za-z0-9_-]+$/);
  assert.equal(text.includes('='), false);
  assert.deepEqual([...b64urlDecode(text)], [...bytes]);
  assert.throws(() => b64urlDecode('abc+def'), /无效/);
  assert.throws(() => b64urlDecode('abcde='), /无效/);
  assert.throws(() => b64urlDecode('a'), /无效/);
});

await test('createRoomSecret 生成 128 位房间号与 256 位密钥', () => {
  const a = createRoomSecret();
  const b = createRoomSecret();
  assert.match(a.roomId, /^[A-Za-z0-9_-]{16}$/);
  assert.equal(b64urlDecode(a.secret).length, 32);
  assert.notEqual(a.roomId, b.roomId);
  assert.notEqual(a.secret, b.secret);
});

await test('createAuthorId / randomId 生成预期长度与字符集', () => {
  const author = createAuthorId();
  assert.match(author, /^[A-Za-z0-9_-]{16}$/);
  assert.match(randomId(12), /^[A-Za-z0-9_-]{16}$/);
  assert.throws(() => randomBytes(0), /无效/);
});

await test('deriveRoomCredentials 确定性派生且各用途相互隔离', async () => {
  const { roomId, secret } = createRoomSecret();
  const a = await deriveRoomCredentials({ roomId, secret });
  const b = await deriveRoomCredentials({ roomId, secret });
  assert.equal(a.authToken, b.authToken);
  assert.equal(a.authHash, b.authHash);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.equal(a.authHash, await sha256B64url(a.authToken));
  assert.match(a.authHash, /^[A-Za-z0-9_-]{43}$/);
  assert.match(a.authToken, /^[A-Za-z0-9_-]{43}$/);
  assert.match(a.fingerprint, /^[0-9A-F]{4}( [0-9A-F]{4}){4}$/);
  assert.notEqual(a.authToken, a.authHash);
  assert.equal(a.authToken.includes(secret), false);
  assert.equal(a.fingerprint.includes(secret.slice(0, 8)), false);
  assert.equal(typeof a.encKey, 'object');
});

await test('更换密钥或换房间会得到不同的凭证、指纹与密文', async () => {
  const a = createRoomSecret();
  const b = createRoomSecret();
  const credA = await deriveRoomCredentials(a);
  const credA2 = await deriveRoomCredentials({ roomId: a.roomId, secret: b.secret });
  const credB = await deriveRoomCredentials({ roomId: b.roomId, secret: a.secret });
  assert.notEqual(credA.authToken, credA2.authToken);
  assert.notEqual(credA.fingerprint, credA2.fingerprint);
  assert.notEqual(credA.fingerprint, credB.fingerprint);
  const env = await sealEnvelope(credA.encKey, { roomId: a.roomId, from: 'peer-a', payload: { v: PROTOCOL_VERSION, kind: 'chat', text: '只属于这个房间' } });
  await expectRejects(openEnvelope(credA2.encKey, { roomId: a.roomId, from: 'peer-a', envelope: env }));
  await expectRejects(openEnvelope(credB.encKey, { roomId: b.roomId, from: 'peer-a', envelope: env }));
});

await test('AES-256-GCM 信封加解密往返（含中文、换行与 emoji）', async () => {
  const { roomId, secret } = createRoomSecret();
  const cred = await deriveRoomCredentials({ roomId, secret });
  const payload = {
    v: PROTOCOL_VERSION,
    kind: 'chat',
    mid: randomId(12),
    aid: createAuthorId(),
    nick: '林夏',
    text: '今晚八点，老地方。\n第二行带 emoji 🔒 与 English words.',
  };
  const envelope = await sealEnvelope(cred.encKey, { roomId, from: 'peer-0123456789', payload });
  assert.deepEqual(Object.keys(envelope).sort(), ['ct', 'iv']);
  assert.equal(envelope.iv.length, 16);
  assert.equal(Buffer.from(envelope.ct, 'base64url').length >= 16 + 1, true);
  const serialized = JSON.stringify(envelope);
  assert.equal(serialized.includes('老地方'), false);
  assert.equal(serialized.includes('林夏'), false);
  assert.equal(serialized.includes('chat'), false);
  const opened = await openEnvelope(cred.encKey, { roomId, from: 'peer-0123456789', envelope });
  assert.deepEqual(opened, payload);
});

await test('密文绑定发送者、房间与 AAD，篡改任意一处都会认证失败', async () => {
  const { roomId, secret } = createRoomSecret();
  const cred = await deriveRoomCredentials({ roomId, secret });
  const payload = { v: PROTOCOL_VERSION, kind: 'chat', text: '只给一个人看' };
  const envelope = await sealEnvelope(cred.encKey, { roomId, from: 'sender-a', payload });

  await expectRejects(openEnvelope(cred.encKey, { roomId, from: 'sender-b', envelope }));
  await expectRejects(openEnvelope(cred.encKey, { roomId: 'other-room-id-1234', from: 'sender-a', envelope }));

  const ctBytes = Buffer.from(envelope.ct, 'base64url');
  ctBytes[5] ^= 0x01;
  const tamperedCt = { iv: envelope.iv, ct: ctBytes.toString('base64url') };
  await expectRejects(openEnvelope(cred.encKey, { roomId, from: 'sender-a', envelope: tamperedCt }));

  const ivBytes = Buffer.from(envelope.iv, 'base64url');
  ivBytes[0] ^= 0x01;
  const tamperedIv = { iv: ivBytes.toString('base64url'), ct: envelope.ct };
  await expectRejects(openEnvelope(cred.encKey, { roomId, from: 'sender-a', envelope: tamperedIv }));
});

await test('每次加密使用新的 IV，相同明文得到不同密文', async () => {
  const { roomId, secret } = createRoomSecret();
  const cred = await deriveRoomCredentials({ roomId, secret });
  const payload = { v: PROTOCOL_VERSION, kind: 'chat', text: '同一句话' };
  const a = await sealEnvelope(cred.encKey, { roomId, from: 'peer-a', payload });
  const b = await sealEnvelope(cred.encKey, { roomId, from: 'peer-a', payload });
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
  assert.deepEqual(await openEnvelope(cred.encKey, { roomId, from: 'peer-a', envelope: a }), payload);
  assert.deepEqual(await openEnvelope(cred.encKey, { roomId, from: 'peer-a', envelope: b }), payload);
});

await test('畸形信封、错误版本与非法 JSON 内容被拒绝', async () => {
  const { roomId, secret } = createRoomSecret();
  const cred = await deriveRoomCredentials({ roomId, secret });
  await expectRejects(openEnvelope(cred.encKey, { roomId, from: 'peer-a', envelope: { iv: 'short', ct: 'abc' } }), /格式/);
  await expectRejects(openEnvelope(cred.encKey, { roomId, from: 'peer-a', envelope: { iv: 'AAAA', ct: 'AAAA' } }), /格式/);
  await expectRejects(openEnvelope(cred.encKey, { roomId, from: 'peer-a', envelope: null }), /格式/);
  // 用正确密钥构造一个版本号错误的密文
  const wrongVersion = await sealEnvelope(cred.encKey, { roomId, from: 'peer-a', payload: { v: 99, kind: 'chat', text: 'x' } });
  await expectRejects(openEnvelope(cred.encKey, { roomId, from: 'peer-a', envelope: wrongVersion }), /版本/);
});

await test('连续 30 次随机消息往返全部成功且互不干扰', async () => {
  const { roomId, secret } = createRoomSecret();
  const cred = await deriveRoomCredentials({ roomId, secret });
  for (let i = 0; i < 30; i += 1) {
    const payload = { v: PROTOCOL_VERSION, kind: 'chat', text: `message-${i}-${randomId(6)}`, seq: i };
    const envelope = await sealEnvelope(cred.encKey, { roomId, from: `peer-${i}`, payload });
    const opened = await openEnvelope(cred.encKey, { roomId, from: `peer-${i}`, envelope });
    assert.equal(opened.seq, i);
    assert.equal(opened.text, payload.text);
  }
});

await test('邀请链接把密钥与房间名放在 # 片段中，不进入查询串', () => {
  const { roomId, secret } = createRoomSecret();
  const url = buildInvite({ baseUrl: 'https://chat.example.com/', roomId, secret, name: '周末 小聚 🔒' });
  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.origin, 'https://chat.example.com');
  assert.equal(parsedUrl.pathname, '/');
  assert.equal(parsedUrl.search, '');
  assert.equal(parsedUrl.searchParams.get('k'), null);
  assert.match(parsedUrl.hash, new RegExp(`k=${secret}`));
  assert.equal(parsedUrl.hash.includes(secret), true);
  assert.equal(parsedUrl.hash.includes(roomId), true);
  assert.equal(new URLSearchParams(parsedUrl.hash.slice(1)).get('n'), '周末 小聚 🔒');
  const parsed = parseInvite(url);
  assert.equal(parsed.roomId, roomId);
  assert.equal(parsed.secret, secret);
  assert.equal(parsed.name, '周末 小聚 🔒');
  assert.equal(parsed.origin, 'https://chat.example.com');
});

await test('parseInvite 接受完整链接、纯 hash、纯查询串与带包装字符的粘贴', () => {
  const { roomId, secret } = createRoomSecret();
  const url = buildInvite({ baseUrl: 'http://127.0.0.1:4321/', roomId, secret, name: 'Room A' });
  const hashOnly = new URL(url).hash;
  const queryOnly = `?${hashOnly.slice(1)}`;
  const raw = `r=${roomId}&k=${secret}&n=Room%20A`;
  for (const input of [url, hashOnly, queryOnly, raw, `  <${url}>  `, `「${url}」`]) {
    const parsed = parseInvite(input);
    assert.equal(parsed.roomId, roomId);
    assert.equal(parsed.secret, secret);
    assert.equal(parsed.name, 'Room A');
  }
  assert.equal(parseInvite(hashOnly).origin, null);
});

await test('parseInvite 拒绝损坏、缺字段、错误长度与非法密钥', () => {
  const { roomId, secret } = createRoomSecret();
  assert.throws(() => parseInvite(''), /粘贴/);
  assert.throws(() => parseInvite('not a link'), /邀请信息|不完整/);
  assert.throws(() => parseInvite(`#r=${roomId}`), /不完整|损坏/);
  assert.throws(() => parseInvite(`#r=short&k=${secret}`), /不完整|损坏/);
  assert.throws(() => parseInvite(`#r=${roomId}&k=abc`), /密钥|格式/);
  assert.throws(() => parseInvite(`#r=${roomId}&k=${'A'.repeat(42)}`), /密钥长度/);
  assert.throws(() => parseInvite(`#r=${roomId}&k=${'!'.repeat(43)}`), /不完整|损坏|格式/);
  assert.throws(() => parseInvite('javascript:alert(1)'), /邀请信息|不完整/);
});

await test('邀请链接在子路径部署下仍保留路径', () => {
  const { roomId, secret } = createRoomSecret();
  const url = buildInvite({ baseUrl: 'https://example.com/chat/', roomId, secret, name: '' });
  const parsedUrl = new URL(url);
  assert.equal(parsedUrl.pathname, '/chat/');
  assert.equal(parsedUrl.hash.startsWith('#r='), true);
  assert.equal(url.includes('&n='), false);
});

await test('昵称与房间名规范化：去控制字符、折叠空白、限制长度', () => {
  assert.equal(normalizeNickname('  林夏\u0000\u0007  '), '林夏');
  assert.equal(normalizeNickname('a   b'), 'a b');
  assert.equal(Array.from(normalizeNickname('超'.repeat(50))).length, 20);
  assert.equal(normalizeNickname(null), '');
  assert.equal(normalizeRoomName('  周末   小聚  '), '周末 小聚');
  assert.equal(Array.from(normalizeRoomName('房'.repeat(40))).length, 24);
  assert.equal(normalizeRoomName('<img src=x onerror=1>').includes('<'), true, '规范化只处理长度与空白，不负责 HTML 转义；渲染层必须使用 textContent');
});

await test('认证 token 的哈希与服务器校验方式一致（SHA-256 字符串）', async () => {
  const { roomId, secret } = createRoomSecret();
  const cred = await deriveRoomCredentials({ roomId, secret });
  const expected = await sha256B64url(cred.authToken);
  assert.equal(cred.authHash, expected);
  // 与 Node 原生 crypto 的 base64url 结果一致
  const { createHash } = await import('node:crypto');
  const native = createHash('sha256').update(cred.authToken, 'utf8').digest('base64url');
  assert.equal(cred.authHash, native);
});

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed) process.exit(1);
