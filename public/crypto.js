/**
 * 密语 CipherTalk · 客户端密码学与邀请链接工具
 *
 * 这个模块同时运行在浏览器（Web Crypto）与 Node.js 20+（globalThis.crypto）中。
 * 它不接触 DOM、不发网络请求，也不包含任何服务端密钥。
 *
 * 设计：
 *   - 每个房间有一条 256 位的随机主密钥，只存在于邀请链接的 # 片段里，
 *     浏览器不会把 # 后面的内容发送给服务器。
 *   - 用 HKDF-SHA-256 从主密钥派生出房间加密密钥和安全码。
 *   - 用 HMAC-SHA-256 派生访问令牌（authToken），服务器只保存它的 SHA-256。
 *   - 聊天、昵称与通话信令统一用 AES-256-GCM 加密；AAD 绑定房间与发送者，
 *     防止服务器调换发送者或跨房间重放。
 */

export const PROTOCOL_VERSION = 1;
export const ROOM_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
export const B64URL_RE = /^[A-Za-z0-9_-]+$/;
export const PEER_ID_RE = /^[A-Za-z0-9_-]{12,32}$/;
export const MAX_TEXT_LENGTH = 4000;
export const MAX_NICKNAME_LENGTH = 20;
export const MAX_ROOM_NAME_LENGTH = 24;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** 浏览器是否处于可以安全使用 Web Crypto / 麦克风的安全上下文。 */
export function hasSecureContext(win = globalThis) {
  return Boolean(win.isSecureContext);
}

export function getCrypto() {
  const c = globalThis.crypto;
  if (!c || !c.subtle) {
    throw new Error('当前页面无法使用加密能力：请通过 HTTPS 或 localhost 访问。');
  }
  return c;
}

export function b64urlEncode(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64urlDecode(text) {
  if (typeof text !== 'string' || !B64URL_RE.test(text) || text.length % 4 === 1) {
    throw new Error('无效的密钥或密文格式');
  }
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new Error('无效的密钥或密文格式');
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function randomBytes(length) {
  const c = getCrypto();
  if (!Number.isInteger(length) || length < 1 || length > 65536) throw new Error('无效的随机数长度');
  const out = new Uint8Array(length);
  c.getRandomValues(out);
  return out;
}

/** 生成 URL 安全的随机标识；12 字节 = 16 个字符。 */
export function randomId(bytes = 12) {
  return b64urlEncode(randomBytes(bytes));
}

export async function sha256B64url(input) {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await getCrypto().subtle.digest('SHA-256', data);
  return b64urlEncode(new Uint8Array(digest));
}

export function normalizeNickname(value) {
  const clean = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(clean).slice(0, MAX_NICKNAME_LENGTH).join('');
}

export function normalizeRoomName(value) {
  const clean = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(clean).slice(0, MAX_ROOM_NAME_LENGTH).join('');
}

/** 房间内稳定的本机作者标识：用来认出「自己以前发的消息」，不发送给服务器以外的人。 */
export function createAuthorId() {
  return randomId(12);
}

export function createRoomSecret() {
  return { roomId: randomId(12), secret: b64urlEncode(randomBytes(32)) };
}

function assertRoomId(roomId) {
  if (typeof roomId !== 'string' || !ROOM_ID_RE.test(roomId)) throw new Error('房间编号格式不正确');
}

function decodeSecret(secret) {
  const bytes = secret instanceof Uint8Array ? secret : b64urlDecode(secret);
  if (bytes.length !== 32) throw new Error('房间密钥长度不正确');
  return bytes;
}

function roomAad(roomId, from) {
  return encoder.encode(`ciphertalk/v${PROTOCOL_VERSION}|${roomId}|${from}`);
}

/**
 * 从邀请链接里的房间主密钥派生会话所需的一切。
 * 返回的 encKey 是不可导出的 CryptoKey，只留在内存中。
 */
export async function deriveRoomCredentials({ roomId, secret }) {
  assertRoomId(roomId);
  const secretBytes = decodeSecret(secret);
  const c = getCrypto();

  const hkdfKey = await c.subtle.importKey('raw', secretBytes, 'HKDF', false, ['deriveKey', 'deriveBits']);
  const hmacKey = await c.subtle.importKey('raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);

  const encKey = await c.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: encoder.encode(roomId),
      info: encoder.encode(`ciphertalk/v${PROTOCOL_VERSION}/room-key`),
    },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  const authTokenBytes = new Uint8Array(
    await c.subtle.sign('HMAC', hmacKey, encoder.encode(`ciphertalk/v${PROTOCOL_VERSION}/auth|${roomId}`)),
  );
  const authToken = b64urlEncode(authTokenBytes);
  // 服务器用 SHA-256(authToken 字符串) 校验，所以这里也必须对字符串做哈希。
  const authHash = await sha256B64url(authToken);

  const safetyBytes = new Uint8Array(
    await c.subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode(roomId),
        info: encoder.encode(`ciphertalk/v${PROTOCOL_VERSION}/safety-number`),
      },
      hkdfKey,
      80,
    ),
  );
  const hex = [...safetyBytes].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const fingerprint = hex.match(/.{4}/g).join(' ');

  return {
    roomId,
    secret: b64urlEncode(secretBytes),
    encKey,
    authToken,
    authHash,
    fingerprint,
  };
}

/** 把明文对象加密成可以交给服务器的信封（只含 iv 与密文）。 */
export async function sealEnvelope(encKey, { roomId, from, payload }) {
  assertRoomId(roomId);
  const c = getCrypto();
  const iv = randomBytes(12);
  const plaintext = encoder.encode(JSON.stringify(payload));
  const ciphertext = await c.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: roomAad(roomId, from), tagLength: 128 },
    encKey,
    plaintext,
  );
  return { iv: b64urlEncode(iv), ct: b64urlEncode(new Uint8Array(ciphertext)) };
}

/** 解开服务器送来的信封；发送者或房间不匹配时会认证失败。 */
export async function openEnvelope(encKey, { roomId, from, envelope }) {
  assertRoomId(roomId);
  if (!envelope || typeof envelope.iv !== 'string' || typeof envelope.ct !== 'string') {
    throw new Error('密文信封格式不正确');
  }
  const iv = b64urlDecode(envelope.iv);
  const ct = b64urlDecode(envelope.ct);
  if (iv.length !== 12 || ct.length < 16 || ct.length > 65536) throw new Error('密文信封格式不正确');
  const c = getCrypto();
  const plaintext = await c.subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: roomAad(roomId, from), tagLength: 128 },
    encKey,
    ct,
  );
  let parsed;
  try {
    parsed = JSON.parse(decoder.decode(plaintext));
  } catch {
    throw new Error('无法解析解密后的内容');
  }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== PROTOCOL_VERSION) {
    throw new Error('不支持的协议版本');
  }
  return parsed;
}

/**
 * 构造邀请链接。密钥和房间名都放在 # 片段中：浏览器不会把片段发送给服务器。
 * @param {{baseUrl: string, roomId: string, secret: string, name?: string}} opts
 */
export function buildInvite({ baseUrl, roomId, secret, name }) {
  assertRoomId(roomId);
  if (decodeSecret(secret).length !== 32) throw new Error('房间密钥长度不正确');
  const url = new URL(baseUrl);
  const params = new URLSearchParams();
  params.set('r', roomId);
  params.set('k', secret);
  const cleanName = normalizeRoomName(name);
  if (cleanName) params.set('n', cleanName);
  url.hash = params.toString();
  return url.toString();
}

/**
 * 解析用户粘贴的邀请链接或 #片段。支持完整 URL、仅 hash、仅查询串。
 * 返回的 origin 用于确认链接是否指向当前站点。
 */
export function parseInvite(input) {
  if (typeof input !== 'string') throw new Error('请粘贴邀请链接');
  let raw = input.trim().replace(/^[<「“"']+|[>」”"']+$/g, '');
  if (!raw) throw new Error('请粘贴邀请链接');

  let origin = null;
  let hash = '';
  let parsedUrl = null;
  try {
    parsedUrl = new URL(raw);
    origin = parsedUrl.origin;
    hash = parsedUrl.hash || '';
    // 有些聊天软件会把链接拆行或吞掉 #，这里允许退回查询串。
    if (!hash && parsedUrl.search) hash = parsedUrl.search;
  } catch {
    if (raw.startsWith('#')) hash = raw;
    else if (/(?:^|[?&])(r|k)=/.test(raw)) hash = raw;
    else if (raw.includes('r=') && raw.includes('k=')) hash = '?' + raw.replace(/^[?#]/, '');
  }

  if (!hash) throw new Error('链接里没有邀请信息');
  const params = new URLSearchParams(hash.replace(/^[#?]/, ''));
  const roomId = params.get('r') || '';
  const secret = params.get('k') || '';
  if (!ROOM_ID_RE.test(roomId) || !secret) throw new Error('邀请链接不完整或已损坏');
  let secretBytes;
  try {
    secretBytes = b64urlDecode(secret);
  } catch {
    throw new Error('邀请链接中的密钥格式不正确');
  }
  if (secretBytes.length !== 32) throw new Error('邀请链接中的密钥长度不正确');
  return {
    roomId,
    secret: b64urlEncode(secretBytes),
    name: normalizeRoomName(params.get('n') || ''),
    origin,
  };
}

/** 逐字符拼接文本的字节长度（只用于客户端长度校验提示）。 */
export function utf8Length(text) {
  return encoder.encode(String(text ?? '')).length;
}
