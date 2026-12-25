/**
 * 密语 CipherTalk · 浏览器端主程序
 *
 * 负责：落地页、邀请加入、房间状态、端到端加密消息、成员名单、邀请二维码、
 * 以及把 WebRTC 通话状态渲染成界面。所有用户内容都用 textContent 写入 DOM。
 */
import qrcode from './vendor/qrcode.mjs';
import {
  PROTOCOL_VERSION,
  MAX_TEXT_LENGTH,
  PEER_ID_RE,
  buildInvite,
  createRoomSecret,
  deriveRoomCredentials,
  hasSecureContext,
  normalizeNickname,
  normalizeRoomName,
  openEnvelope,
  parseInvite,
  randomId,
  sealEnvelope,
} from './crypto.js';
import { CallManager } from './call.js';

qrcode.stringToBytes = (text) => Array.from(new TextEncoder().encode(text));

/* -------------------------------------------------------------------------- */
/* 常量与 DOM 工具                                                             */
/* -------------------------------------------------------------------------- */

const STORAGE_NICK = 'miyu.nickname';
const STORAGE_SESSION = 'miyu.session';
const AUTHOR_RE = /^[A-Za-z0-9_-]{12,32}$/;
const MID_RE = /^[A-Za-z0-9_-]{12,32}$/;
const EMOJIS = [
  '😀', '😄', '😊', '🥰', '😎', '🤔', '😅',
  '😂', '🥹', '😉', '😌', '😴', '🤗', '🙌',
  '👏', '👍', '👋', '🤝', '❤️', '💚', '✨',
  '🎉', '🔥', '🌙', '☕', '🍜', '🍻',
  '🎵', '📷', '🔒', '🤫', '💬', '✅', '🙏', '🌿',
];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const VIEW_IDS = { landing: 'viewLanding', join: 'viewJoin', room: 'viewRoom' };

const $ = (selector, root = document) => root.querySelector(selector);

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'icon') node.append(makeIcon(value));
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key === 'attrs') {
      for (const [attr, attrValue] of Object.entries(value)) {
        if (attrValue !== undefined && attrValue !== null && attrValue !== false) node.setAttribute(attr, String(attrValue));
      }
    } else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function makeIcon(name, className = 'ic') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function setButtonLoading(button, loading, loadingText) {
  const label = button.querySelector('.btn-label');
  if (loading) {
    if (label) {
      if (!button.dataset.idleLabel) button.dataset.idleLabel = label.textContent;
      label.textContent = loadingText;
    }
    button.disabled = true;
    button.classList.add('is-loading');
    button.setAttribute('aria-busy', 'true');
  } else {
    if (label && button.dataset.idleLabel) {
      label.textContent = button.dataset.idleLabel;
      delete button.dataset.idleLabel;
    }
    button.disabled = false;
    button.classList.remove('is-loading');
    button.removeAttribute('aria-busy');
  }
}

function showError(node, message) {
  node.textContent = message;
  node.hidden = false;
}

function hideError(node) {
  node.textContent = '';
  node.hidden = true;
}

function initialsFor(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  const first = Array.from(parts[0])[0] || '?';
  if (parts.length >= 2) {
    const second = Array.from(parts[1])[0] || '';
    return (first + second).toUpperCase();
  }
  return first;
}

function toneFor(seed) {
  const text = String(seed || '');
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % 8;
}

function avatarFor(seed, name, className) {
  return h('span', {
    class: `avatar ${className} tone-${toneFor(seed)}`,
    attrs: { 'aria-hidden': 'true' },
    text: initialsFor(name),
  });
}

function setAvatar(node, baseClass, seed, name) {
  node.className = `${baseClass} tone-${toneFor(seed)}`;
  node.textContent = initialsFor(name);
}

function normalizeChatText(value) {
  let text = String(value ?? '').replace(/\r\n?/g, '\n');
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  text = text.replace(/^\s+|\s+$/g, '');
  const chars = Array.from(text);
  if (chars.length > MAX_TEXT_LENGTH) chars.length = MAX_TEXT_LENGTH;
  return chars.join('');
}

function formatTime(ts) {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function startOfLocalDay(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function dateKey(ts) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function formatDayLabel(ts) {
  const date = new Date(ts);
  const now = new Date();
  const diff = Math.round((startOfLocalDay(now) - startOfLocalDay(date)) / 86400000);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return hours > 0 ? `${String(hours).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function formatRemaining(ms) {
  if (ms <= 0) return '已到期';
  const minutes = Math.ceil(ms / 60000);
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟后到期`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时后到期`;
  return `${Math.floor(hours / 24)} 天后到期`;
}

/** 把文本中的 http(s) 链接安全地变成可点击的 <a>；其余全部保持为文本节点。 */
function appendRichText(parent, text) {
  const pattern = /https?:\/\/[^\s<>"']+/gi;
  let lastIndex = 0;
  let match;
  while ((match = pattern.exec(text))) {
    const raw = match[0];
    let url = raw;
    let trailing = '';
    while (url && /[.,;:!?，。；：！？、）)\]】」』》]/.test(url.slice(-1))) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    if (url.length > 8) {
      if (match.index > lastIndex) parent.append(document.createTextNode(text.slice(lastIndex, match.index)));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.textContent = url;
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer nofollow';
      parent.append(anchor);
      if (trailing) parent.append(document.createTextNode(trailing));
    } else {
      parent.append(document.createTextNode(text.slice(lastIndex, match.index + raw.length)));
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < text.length) parent.append(document.createTextNode(text.slice(lastIndex)));
}

/* -------------------------------------------------------------------------- */
/* 存储与文本工具                                                               */
/* -------------------------------------------------------------------------- */

const memoryAuthors = new Map();
const memoryNick = { value: '' };

function loadNickname() {
  try {
    const stored = localStorage.getItem(STORAGE_NICK);
    if (stored) return normalizeNickname(stored);
  } catch {
    /* 隐私模式可能禁用 localStorage */
  }
  return normalizeNickname(memoryNick.value);
}

function saveNickname(nickname) {
  memoryNick.value = nickname;
  try {
    localStorage.setItem(STORAGE_NICK, nickname);
  } catch {
    /* ignore */
  }
}

function getOrCreateAuthorId(roomId) {
  const key = `miyu.author.${roomId}`;
  try {
    const existing = localStorage.getItem(key);
    if (existing && AUTHOR_RE.test(existing)) return existing;
    const fresh = randomId(12);
    localStorage.setItem(key, fresh);
    return fresh;
  } catch {
    if (!memoryAuthors.has(roomId)) memoryAuthors.set(roomId, randomId(12));
    return memoryAuthors.get(roomId);
  }
}

/**
 * 房间会话（房间号、密钥、昵称）保存在 sessionStorage 里：刷新同一标签页时可以自动重新加入，
 * 关闭标签页或主动离开房间后即消失。它不会被发送给服务器。
 */
function saveActiveSession(invite, nickname) {
  try {
    sessionStorage.setItem(
      STORAGE_SESSION,
      JSON.stringify({
        roomId: invite.roomId,
        secret: invite.secret,
        name: invite.name || '',
        nickname: normalizeNickname(nickname),
      }),
    );
  } catch {
    /* 隐私模式下 sessionStorage 可能不可用 */
  }
}

function readActiveSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_SESSION);
    if (!raw) return null;
    const data = JSON.parse(raw);
    if (!data || typeof data.roomId !== 'string' || typeof data.secret !== 'string') return null;
    return {
      roomId: data.roomId,
      secret: data.secret,
      name: normalizeRoomName(data.name || ''),
      nickname: normalizeNickname(data.nickname || ''),
    };
  } catch {
    return null;
  }
}

function clearActiveSession() {
  try {
    sessionStorage.removeItem(STORAGE_SESSION);
  } catch {
    /* ignore */
  }
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* 尝试降级方案 */
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    area.setSelectionRange(0, area.value.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/* -------------------------------------------------------------------------- */
/* 提示音                                                                      */
/* -------------------------------------------------------------------------- */

class SoundKit {
  constructor() {
    this.ctx = null;
    this.ringTimer = null;
    this.ringbackTimer = null;
    this.lastMessage = 0;
  }

  ensure() {
    try {
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtor) return null;
      if (!this.ctx) this.ctx = new AudioCtor();
      if (this.ctx.state === 'suspended') this.ctx.resume().catch(() => {});
      return this.ctx;
    } catch {
      return null;
    }
  }

  tone(freq, delay, duration, volume = 0.045, type = 'sine') {
    const ctx = this.ensure();
    if (!ctx) return;
    try {
      const t0 = ctx.currentTime + delay;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(freq, t0);
      gain.gain.setValueAtTime(0.0001, t0);
      gain.gain.exponentialRampToValueAtTime(volume, t0 + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + Math.max(0.05, duration));
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.05);
    } catch {
      /* 音频设备不可用时忽略 */
    }
  }

  message() {
    const now = Date.now();
    if (now - this.lastMessage < 800) return;
    this.lastMessage = now;
    this.tone(880, 0, 0.12, 0.028);
    this.tone(1175, 0.1, 0.16, 0.022);
  }

  startIncoming() {
    this.stopAll();
    const play = () => {
      this.tone(740, 0, 0.22, 0.05);
      this.tone(988, 0.24, 0.3, 0.045);
      this.tone(740, 0.68, 0.22, 0.035);
    };
    play();
    this.ringTimer = setInterval(play, 2800);
  }

  startRingback() {
    this.stopAll();
    const play = () => this.tone(392, 0, 0.5, 0.022);
    play();
    this.ringbackTimer = setInterval(play, 3000);
  }

  stopAll() {
    if (this.ringTimer) {
      clearInterval(this.ringTimer);
      this.ringTimer = null;
    }
    if (this.ringbackTimer) {
      clearInterval(this.ringbackTimer);
      this.ringbackTimer = null;
    }
  }
}

/* -------------------------------------------------------------------------- */
/* 元素引用与状态                                                               */
/* -------------------------------------------------------------------------- */

const els = {
  viewLanding: $('#viewLanding'),
  viewJoin: $('#viewJoin'),
  viewRoom: $('#viewRoom'),
  tabCreate: $('#tabCreate'),
  tabJoin: $('#tabJoin'),
  createForm: $('#createForm'),
  createNick: $('#createNick'),
  createRoomName: $('#createRoomName'),
  ttlOptions: $('#ttlOptions'),
  createError: $('#createError'),
  createBtn: $('#createBtn'),
  joinForm: $('#joinForm'),
  joinLinkInput: $('#joinLinkInput'),
  joinError: $('#joinError'),
  joinBtn: $('#joinBtn'),
  joinBack: $('#joinBack'),
  joinRoomName: $('#joinRoomName'),
  joinFingerprint: $('#joinFingerprint'),
  joinConfirmForm: $('#joinConfirmForm'),
  joinNick: $('#joinNick'),
  joinConfirmError: $('#joinConfirmError'),
  joinConfirmBtn: $('#joinConfirmBtn'),
  sideRoomAvatar: $('#sideRoomAvatar'),
  sideRoomName: $('#sideRoomName'),
  sideOnlineCount: $('#sideOnlineCount'),
  sideExpiry: $('#sideExpiry'),
  sideInviteBtn: $('#sideInviteBtn'),
  sideFingerprintBtn: $('#sideFingerprintBtn'),
  sideFingerprint: $('#sideFingerprint'),
  membersCount: $('#membersCount'),
  memberList: $('#memberList'),
  inviteBtn: $('#inviteBtn'),
  leaveBtn: $('#leaveBtn'),
  mobileBackBtn: $('#mobileBackBtn'),
  mobileInviteBtn: $('#mobileInviteBtn'),
  mobileMenuBtn: $('#mobileMenuBtn'),
  roomHeaderTitle: $('#roomHeaderTitle'),
  headerOnline: $('#headerOnline'),
  connPill: $('#connPill'),
  connText: $('#connText'),
  connBanner: $('#connBanner'),
  membersStrip: $('#membersStrip'),
  chatScroll: $('#chatScroll'),
  welcomeBlock: $('#welcomeBlock'),
  welcomeInviteBtn: $('#welcomeInviteBtn'),
  messageList: $('#messageList'),
  jumpBottomBtn: $('#jumpBottomBtn'),
  composer: $('#composer'),
  emojiBtn: $('#emojiBtn'),
  messageInput: $('#messageInput'),
  sendBtn: $('#sendBtn'),
  emojiPanel: $('#emojiPanel'),
  charCount: $('#charCount'),
  composerHint: $('#composerHint'),
  inviteModal: $('#inviteModal'),
  qrImage: $('#qrImage'),
  inviteLink: $('#inviteLink'),
  copyInviteBtn: $('#copyInviteBtn'),
  shareInviteBtn: $('#shareInviteBtn'),
  inviteFingerprint: $('#inviteFingerprint'),
  inviteLocalNote: $('#inviteLocalNote'),
  securityModal: $('#securityModal'),
  securityFingerprint: $('#securityFingerprint'),
  securityFingerprintDesc: $('#securityFingerprintDesc'),
  leaveModal: $('#leaveModal'),
  confirmLeaveBtn: $('#confirmLeaveBtn'),
  menuModal: $('#menuModal'),
  menuInviteBtn: $('#menuInviteBtn'),
  menuLeaveBtn: $('#menuLeaveBtn'),
  incomingLayer: $('#incomingLayer'),
  incomingAvatar: $('#incomingAvatar'),
  incomingName: $('#incomingName'),
  incomingDesc: $('#incomingDesc'),
  acceptCallBtn: $('#acceptCallBtn'),
  rejectCallBtn: $('#rejectCallBtn'),
  callLayer: $('#callLayer'),
  callStage: $('#callStage'),
  callPeerName: $('#callPeerName'),
  callStatus: $('#callStatus'),
  callTimer: $('#callTimer'),
  callAudioView: $('#callAudioView'),
  callAvatar: $('#callAvatar'),
  callAudioName: $('#callAudioName'),
  callAudioHint: $('#callAudioHint'),
  remoteVideo: $('#remoteVideo'),
  localPip: $('#localPip'),
  localVideo: $('#localVideo'),
  cameraOffNote: $('#cameraOffNote'),
  muteBtn: $('#muteBtn'),
  muteUse: $('#muteUse'),
  muteLabel: $('#muteLabel'),
  cameraBtn: $('#cameraBtn'),
  cameraUse: $('#cameraUse'),
  cameraLabel: $('#cameraLabel'),
  hangupBtn: $('#hangupBtn'),
  toastRegion: $('#toastRegion'),
};

const state = {
  config: {
    publicUrl: '',
    maxPeers: 16,
    maxTextLength: MAX_TEXT_LENGTH,
    historyLimit: 200,
    defaultTtlHours: 168,
    ttlOptions: [24, 168, 720],
  },
  view: 'landing',
  pendingInvite: null,
  room: null,
  callManager: null,
  sounds: new SoundKit(),
  lastCallPhase: 'idle',
  callTimerId: null,
  modalReturnFocus: null,
  secureWarned: false,
};

/* -------------------------------------------------------------------------- */
/* 通用 UI：toast、视图、弹窗                                                   */
/* -------------------------------------------------------------------------- */

function showToast(message, level = 'info') {
  if (!message) return;
  const toast = h('div', { class: `toast${level === 'error' ? ' is-error' : ''}`, attrs: { role: level === 'error' ? 'alert' : 'status' }, text: message });
  els.toastRegion.append(toast);
  while (els.toastRegion.children.length > 3) els.toastRegion.firstElementChild.remove();
  setTimeout(() => {
    toast.classList.add('is-leaving');
    setTimeout(() => toast.remove(), 240);
  }, level === 'error' ? 4800 : 3200);
}

function clearToasts() {
  els.toastRegion.replaceChildren();
}

function setView(name) {
  state.view = name;
  for (const [key, id] of Object.entries(VIEW_IDS)) {
    const node = document.getElementById(id);
    node.hidden = key !== name;
  }
  document.body.classList.toggle('is-room', name === 'room');
  if (name !== 'room') window.scrollTo(0, 0);
}

function updateTitle() {
  if (state.view === 'room' && state.room) {
    document.title = `${state.room.name} · 密语`;
  } else if (state.view === 'join' && state.pendingInvite) {
    document.title = `加入「${state.pendingInvite.name || '加密房间'}」· 密语`;
  } else {
    document.title = '密语 CipherTalk · 端到端加密的私密聊天与通话';
  }
}

function clearHash() {
  if (location.hash) history.replaceState(null, '', `${location.pathname}${location.search}`);
}

function inviteHash(invite) {
  const params = new URLSearchParams();
  params.set('r', invite.roomId);
  params.set('k', invite.secret);
  if (invite.name) params.set('n', invite.name);
  return `#${params.toString()}`;
}

function goLanding({ clear = true } = {}) {
  state.pendingInvite = null;
  setView('landing');
  if (clear) clearHash();
  hideError(els.joinError);
  hideError(els.createError);
  updateTitle();
}

function closeAllModals() {
  for (const layer of document.querySelectorAll('.modal-layer')) {
    if (!layer.hidden) layer.hidden = true;
  }
  state.modalReturnFocus = null;
}

function openModal(id, opener) {
  const layer = document.getElementById(id);
  if (!layer) return;
  for (const other of document.querySelectorAll('.modal-layer')) {
    if (other !== layer) other.hidden = true;
  }
  const active = opener || document.activeElement;
  state.modalReturnFocus = active instanceof HTMLElement && active !== document.body ? active : null;
  layer.hidden = false;
  const focusable = layer.querySelector('.modal-x') || layer.querySelector('button, [href], input');
  if (focusable) {
    try {
      focusable.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function closeModal(id) {
  const layer = document.getElementById(id);
  if (!layer || layer.hidden) return;
  layer.hidden = true;
  const returnTo = state.modalReturnFocus;
  state.modalReturnFocus = null;
  if (returnTo && document.contains(returnTo) && returnTo.offsetParent !== null) {
    try {
      returnTo.focus({ preventScroll: true });
    } catch {
      /* ignore */
    }
  }
}

function switchAuthTab(tab) {
  const create = tab === 'create';
  els.tabCreate.classList.toggle('is-active', create);
  els.tabJoin.classList.toggle('is-active', !create);
  els.tabCreate.setAttribute('aria-selected', String(create));
  els.tabJoin.setAttribute('aria-selected', String(!create));
  els.createForm.hidden = !create;
  els.joinForm.hidden = create;
  hideError(els.createError);
  hideError(els.joinError);
}

function isLocalOnlyInvite() {
  if (state.config.publicUrl) return false;
  return LOCAL_HOSTS.has(location.hostname) || location.hostname.endsWith('.localhost');
}

function invitingBaseUrl() {
  if (state.config.publicUrl) return state.config.publicUrl;
  return new URL('.', location.href).href;
}

function showInsecureWarning() {
  if (state.secureWarned || hasSecureContext()) return;
  state.secureWarned = true;
  const makeBox = () =>
    h(
      'div',
      { class: 'secure-warning', attrs: { role: 'alert' } },
      makeIcon('info'),
      h(
        'div',
        {},
        h('strong', { text: '当前地址无法启用加密与通话' }),
        h('p', { text: '浏览器在非 HTTPS 环境中会禁用 Web Crypto 与麦克风。请通过 HTTPS（本机可用 localhost）访问密语。' }),
      ),
    );
  els.tabCreate.closest('.auth-card').querySelector('.auth-tabs').after(makeBox());
  els.joinConfirmForm.before(makeBox());
}

function secureContextError() {
  return '当前页面不是安全上下文，无法启用加密与麦克风。请通过 HTTPS 或 localhost 访问。';
}

/* -------------------------------------------------------------------------- */
/* 配置与落地页表单                                                             */
/* -------------------------------------------------------------------------- */

async function loadConfig() {
  const fallback = { ...state.config };
  try {
    const res = await fetch('/api/config', { headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('config unavailable');
    const data = await res.json();
    state.config = {
      ...fallback,
      ...data,
      ttlOptions: Array.isArray(data.ttlOptions) && data.ttlOptions.length ? data.ttlOptions : fallback.ttlOptions,
    };
  } catch {
    state.config = fallback;
  }
  applyTtlOptions();
}

function applyTtlOptions() {
  const allowed = new Set(state.config.ttlOptions.map((v) => Number(v)));
  const items = [...els.ttlOptions.querySelectorAll('.seg-item')];
  let firstVisible = null;
  for (const item of items) {
    const input = item.querySelector('input');
    const visible = allowed.has(Number(input.value));
    item.hidden = !visible;
    if (visible && !firstVisible) firstVisible = input;
    if (!visible) input.checked = false;
  }
  const wanted = String(Number(state.config.defaultTtlHours));
  const preferred = items.find((item) => !item.hidden && item.querySelector('input').value === wanted);
  const target = preferred ? preferred.querySelector('input') : firstVisible;
  if (target) target.checked = true;
}

function selectedTtlHours() {
  const checked = els.ttlOptions.querySelector('input[name="ttl"]:checked');
  const value = Number(checked?.value);
  return Number.isFinite(value) ? value : state.config.defaultTtlHours;
}

function hideJoinErrorAndShowLanding() {
  state.pendingInvite = null;
  setView('landing');
  clearHash();
  updateTitle();
}

function setInviteHashFor(invite) {
  const next = inviteHash(invite);
  if (location.hash !== next) history.replaceState(null, '', `${location.pathname}${location.search}${next}`);
}

function showJoinPanel(invite) {
  state.pendingInvite = invite;
  els.joinRoomName.textContent = invite.name || '一个加密房间';
  els.joinFingerprint.textContent = invite.creds.fingerprint;
  if (!els.joinNick.value.trim()) els.joinNick.value = loadNickname();
  hideError(els.joinConfirmError);
  setInviteHashFor(invite);
  setView('join');
  updateTitle();
}

function readInviteFromHash() {
  if (!location.hash || location.hash.length < 4) return null;
  try {
    return parseInvite(location.hash);
  } catch {
    return null;
  }
}

async function handleHashRoute() {
  if (state.view === 'room') return;
  const invite = readInviteFromHash();
  if (!invite) {
    goLanding({ clear: Boolean(location.hash) });
    return;
  }
  try {
    const creds = await deriveRoomCredentials({ roomId: invite.roomId, secret: invite.secret });
    if (state.view === 'room') return;
    showJoinPanel({ ...invite, creds });
  } catch (err) {
    showToast(err && err.message ? err.message : '邀请链接无法解析', 'error');
    goLanding();
  }
}

/** 刷新页面后自动回到当前标签页里尚未离开的房间。 */
async function resumeActiveSession() {
  const saved = readActiveSession();
  if (!saved || !hasSecureContext()) {
    setView('landing');
    updateTitle();
    return;
  }
  let invite;
  try {
    const creds = await deriveRoomCredentials({ roomId: saved.roomId, secret: saved.secret });
    invite = { roomId: saved.roomId, secret: saved.secret, name: saved.name, creds };
  } catch {
    clearActiveSession();
    setView('landing');
    updateTitle();
    return;
  }
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(saved.roomId)}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ authToken: invite.creds.authToken }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* ignore */
    }
    if (!res.ok) {
      // 只有凭证确定失效时才丢弃会话；429 / 5xx 等暂时性错误保留 sessionStorage，刷新后可重试。
      if ([401, 403, 404, 410].includes(res.status)) {
        clearActiveSession();
        showToast('上次的房间已失效，请重新打开邀请链接', 'info');
      } else {
        showToast('暂时无法恢复上次的房间，请稍后刷新重试', 'error');
      }
      setView('landing');
      updateTitle();
      return;
    }
    await enterRoom(invite, { expiresAt: data.expiresAt, now: data.now }, saved.nickname || loadNickname() || '访客');
  } catch {
    setView('landing');
    updateTitle();
    showToast('无法恢复上次的房间，请重新打开邀请链接', 'error');
  }
}

async function handleCreateSubmit(event) {
  event.preventDefault();
  if (els.createBtn.disabled) return;
  hideError(els.createError);
  if (!hasSecureContext()) {
    showError(els.createError, secureContextError());
    return;
  }
  const nickname = normalizeNickname(els.createNick.value);
  if (!nickname) {
    showError(els.createError, '先给自己起个昵称吧，朋友会在房间里看到它。');
    els.createNick.focus();
    return;
  }
  if (nickname.length < 1) {
    showError(els.createError, '昵称不能为空。');
    return;
  }
  const roomName = normalizeRoomName(els.createRoomName.value);
  const ttlHours = selectedTtlHours();
  state.sounds.ensure();
  setButtonLoading(els.createBtn, true, '正在创建加密房间…');
  try {
    const { roomId, secret } = createRoomSecret();
    const creds = await deriveRoomCredentials({ roomId, secret });
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ roomId, authHash: creds.authHash, authToken: creds.authToken, ttlHours }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* ignore */
    }
    if (!res.ok) {
      throw new Error(data && data.message ? data.message : '创建房间失败，请稍后再试');
    }
    saveNickname(nickname);
    setButtonLoading(els.createBtn, false);
    await enterRoom(
      { roomId, secret, name: roomName, creds },
      { expiresAt: data.expiresAt, now: data.now },
      nickname,
    );
  } catch (err) {
    showError(els.createError, err && err.message ? err.message : '创建房间失败，请检查网络连接');
  } finally {
    setButtonLoading(els.createBtn, false);
  }
}

async function handleJoinSubmit(event) {
  event.preventDefault();
  if (els.joinBtn.disabled) return;
  hideError(els.joinError);
  if (!hasSecureContext()) {
    showError(els.joinError, secureContextError());
    return;
  }
  const raw = els.joinLinkInput.value;
  let invite;
  try {
    invite = parseInvite(raw);
  } catch (err) {
    showError(els.joinError, err && err.message ? err.message : '邀请链接格式不正确');
    return;
  }
  if (invite.origin && invite.origin !== location.origin) {
    showError(els.joinError, '这条邀请链接属于另一个站点。请直接打开链接所在站点，或请朋友从当前站点重新生成邀请。');
    return;
  }
  setButtonLoading(els.joinBtn, true, '正在准备邀请…');
  try {
    const creds = await deriveRoomCredentials({ roomId: invite.roomId, secret: invite.secret });
    setButtonLoading(els.joinBtn, false);
    els.joinNick.value = els.joinNick.value.trim() || loadNickname();
    showJoinPanel({ ...invite, creds });
  } catch (err) {
    showError(els.joinError, err && err.message ? err.message : '邀请链接无法解析');
  } finally {
    setButtonLoading(els.joinBtn, false);
  }
}

async function handleJoinConfirm(event) {
  event.preventDefault();
  if (els.joinConfirmBtn.disabled) return;
  hideError(els.joinConfirmError);
  const invite = state.pendingInvite;
  if (!invite) {
    goLanding();
    return;
  }
  if (!hasSecureContext()) {
    showError(els.joinConfirmError, secureContextError());
    return;
  }
  const nickname = normalizeNickname(els.joinNick.value);
  if (!nickname) {
    showError(els.joinConfirmError, '先填一个昵称，朋友才知道是谁在说话。');
    els.joinNick.focus();
    return;
  }
  state.sounds.ensure();
  setButtonLoading(els.joinConfirmBtn, true, '正在核对房间密钥…');
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(invite.roomId)}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ authToken: invite.creds.authToken }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* ignore */
    }
    if (!res.ok) {
      if (res.status === 410) throw new Error(data && data.message ? data.message : '房间不存在或已过期');
      if (res.status === 401) throw new Error('邀请链接无效，或房间密钥不匹配');
      throw new Error(data && data.message ? data.message : '无法加入房间，请稍后再试');
    }
    saveNickname(nickname);
    setButtonLoading(els.joinConfirmBtn, false);
    await enterRoom(invite, { expiresAt: data.expiresAt, now: data.now }, nickname);
  } catch (err) {
    showError(els.joinConfirmError, err && err.message ? err.message : '无法加入房间，请检查网络连接');
  } finally {
    setButtonLoading(els.joinConfirmBtn, false);
  }
}

/* -------------------------------------------------------------------------- */
/* 房间：进入与退出                                                             */
/* -------------------------------------------------------------------------- */

function roomNow(room) {
  return Date.now() + (room.clockOffset || 0);
}

function peerName(room, peerId) {
  const profile = room.profiles.get(peerId);
  return profile ? profile.nick : '房间成员';
}

function peerSeed(room, peerId) {
  const profile = room.profiles.get(peerId);
  return (profile && profile.aid) || peerId;
}

async function enterRoom(invite, authData, nickname) {
  if (state.room) exitRoom(state.room);
  state.pendingInvite = null;
  const room = {
    roomId: invite.roomId,
    secret: invite.secret,
    name: invite.name || '加密房间',
    encKey: invite.creds.encKey,
    authToken: invite.creds.authToken,
    authHash: invite.creds.authHash,
    fingerprint: invite.creds.fingerprint,
    peerId: randomId(12),
    // 连接级密钥：只有持有它的客户端才能重连 / 替换同一个 peerId，防止其他房间成员顶掉在线连接。
    peerToken: randomId(24),
    authorId: getOrCreateAuthorId(invite.roomId),
    nickname: normalizeNickname(nickname) || loadNickname() || '访客',
    expiresAt: authData.expiresAt,
    clockOffset: (authData.now || Date.now()) - Date.now(),
    peers: new Set(),
    profiles: new Map(),
    messages: [],
    byMid: new Map(),
    es: null,
    sendToken: null,
    connected: false,
    connectionError: false,
    welcomedBefore: false,
    reauthAttempts: 0,
    reauthBusy: false,
    expiring: false,
    iceServers: null,
    expiryTimer: null,
    presenceSweepTimer: null,
    taskChain: Promise.resolve(),
  };
  state.room = room;
  state.lastCallPhase = 'idle';
  state.callManager = null;
  stopCallTimer();
  saveActiveSession(invite, room.nickname);

  // 重置房间界面
  closeAllModals();
  hideCallLayers();
  resetCallUi();
  els.messageInput.value = '';
  els.messageInput.disabled = true;
  resizeComposer();
  updateComposerMeta();
  els.emojiPanel.hidden = true;
  els.emojiBtn.setAttribute('aria-expanded', 'false');
  els.jumpBottomBtn.hidden = true;
  els.messageList.replaceChildren();
  els.membersStrip.replaceChildren();
  els.memberList.replaceChildren();
  els.sendBtn.disabled = true;
  els.connBanner.hidden = true;
  els.connPill.classList.remove('is-online');
  els.connPill.classList.add('is-offline');
  els.connText.textContent = '连接中…';

  renderRoomMeta(room);
  renderMembers(room);
  renderMessages(room, { forceBottom: true });

  const manager = new CallManager({
    sendSignal: async (to, signal) => {
      await sendSignalPayload(room, to, signal);
    },
    getIceServers: () => (Array.isArray(room.iceServers) ? room.iceServers : []),
    onState: (callState) => handleCallState(room, callState),
    onNotice: (message, level) => {
      if (state.room === room) showToast(message, level);
    },
    onLocalStream: (stream) => {
      if (state.room === room) attachVideo(els.localVideo, stream);
      syncCallMedia();
    },
    onRemoteStream: (stream) => {
      if (state.room === room) attachVideo(els.remoteVideo, stream);
      syncCallMedia();
    },
  });
  state.callManager = manager;

  document.body.classList.add('is-room');
  document.body.classList.remove('is-call');
  clearHash();
  setView('room');
  updateTitle();
  updateConnectionUi(room);
  startRoomTimers(room);

  // 先取 ICE 配置（含管理员配置的 TURN），再建立 SSE；这样第一通电话也拿得到中继。
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(room.roomId)}/ice`, { headers: { Accept: 'application/json' } });
    if (state.room !== room) return;
    if (res.status === 410) {
      abortRoom(room, '房间已过期或已被删除');
      return;
    }
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data.iceServers)) room.iceServers = data.iceServers;
    }
  } catch {
    /* 拿不到 ICE 配置时仍可尝试局域网/直连 */
  }
  if (state.room !== room) return;
  connectStream(room);
}

function exitRoom(room) {
  if (state.room !== room) return;
  const manager = state.callManager;
  const es = room.es;
  const expiryTimer = room.expiryTimer;
  const sweep = room.presenceSweepTimer;

  // 先让通话层有机会把 hangup 发出去（它使用 sendToken，不依赖 state.room）。
  if (manager) manager.hangup();
  if (es) {
    try {
      es.close();
    } catch {
      /* ignore */
    }
  }
  state.room = null;
  state.callManager = null;
  room.es = null;
  room.closed = true;
  room.connected = false;
  clearActiveSession();
  if (expiryTimer) clearInterval(expiryTimer);
  if (sweep) clearTimeout(sweep);
  state.sounds.stopAll();
  state.lastCallPhase = 'idle';
  stopCallTimer();
  hideCallLayers();
  resetCallUi();
  closeAllModals();
  els.emojiPanel.hidden = true;
  els.emojiBtn.setAttribute('aria-expanded', 'false');
  els.messageInput.value = '';
  els.messageInput.disabled = true;
  els.sendBtn.disabled = true;
  resizeComposer();
  updateComposerMeta();
  els.messageList.replaceChildren();
  els.memberList.replaceChildren();
  els.membersStrip.replaceChildren();
  els.jumpBottomBtn.hidden = true;
  els.connBanner.hidden = true;
  document.body.classList.remove('is-call', 'is-room');
  clearHash();
  setView('landing');
  updateTitle();
  state.pendingInvite = null;
  const createNick = normalizeNickname(els.createNick.value);
  if (!createNick) els.createNick.value = loadNickname();
  if (!els.createNick.value) els.createNick.focus();
}

function abortRoom(room, message) {
  if (state.room !== room || room.expiring) return;
  room.expiring = true;
  if (message) showToast(message, 'info');
  exitRoom(room);
}

function startRoomTimers(room) {
  if (room.expiryTimer) clearInterval(room.expiryTimer);
  const tick = () => {
    if (state.room !== room) return;
    const remaining = room.expiresAt - roomNow(room);
    if (remaining <= 0) {
      abortRoom(room, '房间已到期，已自动关闭');
      return;
    }
    els.sideExpiry.textContent = formatRemaining(remaining);
  };
  tick();
  room.expiryTimer = setInterval(tick, 15000);
}

/* -------------------------------------------------------------------------- */
/* 房间：元信息与成员                                                           */
/* -------------------------------------------------------------------------- */

function renderRoomMeta(room) {
  els.sideRoomName.textContent = room.name;
  els.roomHeaderTitle.textContent = room.name;
  els.sideRoomAvatar.textContent = Array.from(room.name)[0] || '密';
  els.sideFingerprint.textContent = room.fingerprint;
  els.sideExpiry.textContent = formatRemaining(room.expiresAt - roomNow(room));
  if (state.view === 'room') updateTitle();
}

function memberCallButton(member, mediaType) {
  const isVideo = mediaType === 'video';
  const label = `与 ${member.name} ${isVideo ? '视频通话' : '语音通话'}`;
  return h(
    'button',
    {
      type: 'button',
      class: 'member-call-btn',
      dataset: { call: mediaType, peer: member.peerId },
      attrs: { 'aria-label': label, title: isVideo ? '视频通话' : '语音通话' },
    },
    makeIcon(isVideo ? 'video' : 'phone'),
  );
}

function buildMemberItem(member) {
  return h(
    'li',
    { class: 'member-item', dataset: { peer: member.peerId } },
    avatarFor(member.seed, member.name, ''),
    h(
      'div',
      { class: 'member-info' },
      h('span', { class: 'member-name' }, member.name, member.self ? h('em', { class: 'you-tag', text: '你' }) : null),
      h('span', { class: 'member-status' }, h('i', {}), member.self ? '本机 · 在线' : '在线'),
    ),
    member.self
      ? null
      : h('div', { class: 'member-actions' }, memberCallButton(member, 'audio'), memberCallButton(member, 'video')),
  );
}

function buildMemberChip(member) {
  return h(
    'div',
    { class: `member-chip${member.self ? ' member-chip-self' : ''}`, dataset: { peer: member.peerId } },
    avatarFor(member.seed, member.name, ''),
    h('span', { class: 'member-chip-name' }, member.name, member.self ? h('em', { class: 'you-tag', text: '你' }) : null),
    member.self ? null : h('span', { class: 'member-chip-actions' }, memberCallButton(member, 'audio'), memberCallButton(member, 'video')),
  );
}

function renderMembers(room) {
  if (state.room !== room) return;
  const members = [{ peerId: room.peerId, name: room.nickname, self: true, seed: room.authorId }];
  for (const peerId of room.peers) {
    const profile = room.profiles.get(peerId);
    members.push({ peerId, name: profile ? profile.nick : '新成员', self: false, seed: (profile && profile.aid) || peerId });
  }
  const scrollTop = els.memberList.scrollTop;
  els.memberList.replaceChildren(...members.map(buildMemberItem));
  if (members.length === 1) {
    els.memberList.append(h('li', { class: 'member-empty', text: '这里还很安静，邀请朋友加入吧。' }));
  }
  els.memberList.scrollTop = scrollTop;
  els.membersStrip.replaceChildren(...members.map(buildMemberChip));
  const count = members.length;
  els.membersCount.textContent = String(count);
  els.sideOnlineCount.textContent = String(count);
  els.headerOnline.textContent = `${count} 人在线`;
  updateCallPeerLabels(room);
}

function updateCallPeerLabels(room) {
  if (state.room !== room || !state.callManager) return;
  const call = state.callManager.getState();
  if (!call.peerId || call.phase === 'idle') return;
  const name = peerName(room, call.peerId);
  els.incomingName.textContent = name;
  els.callPeerName.textContent = name;
  els.callAudioName.textContent = name;
  setAvatar(els.incomingAvatar, 'avatar avatar-xl', peerSeed(room, call.peerId), name);
  setAvatar(els.callAvatar, 'avatar avatar-xxl', peerSeed(room, call.peerId), name);
}

/* -------------------------------------------------------------------------- */
/* 房间：连接、SSE 与消息                                                        */
/* -------------------------------------------------------------------------- */

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function enqueueRoomTask(room, task) {
  room.taskChain = room.taskChain.then(task).catch((err) => {
    console.warn('[miyu] 房间任务出错：', err && err.message ? err.message : err);
  });
}

function connectStream(room) {
  if (state.room !== room) return;
  room.connectionError = false;
  updateConnectionUi(room);
  let es;
  try {
    es = new EventSource(
      `/api/rooms/${encodeURIComponent(room.roomId)}/stream?peer=${encodeURIComponent(room.peerId)}&pt=${encodeURIComponent(room.peerToken)}`,
    );
  } catch {
    room.connected = false;
    room.connectionError = true;
    updateConnectionUi(room);
    return;
  }
  room.es = es;

  es.addEventListener('welcome', (event) => {
    if (state.room !== room || room.es !== es) return;
    const data = parseJson(event.data);
    if (!data) return;
    enqueueRoomTask(room, () => handleWelcome(room, data));
  });

  es.addEventListener('presence', (event) => {
    if (state.room !== room || room.es !== es) return;
    const data = parseJson(event.data);
    if (!data) return;
    enqueueRoomTask(room, () => handlePresence(room, data));
  });

  es.addEventListener('event', (event) => {
    if (state.room !== room || room.es !== es) return;
    const envelope = parseJson(event.data);
    if (!envelope) return;
    enqueueRoomTask(room, () => handleIncomingEnvelope(room, envelope));
  });

  es.addEventListener('room', (event) => {
    if (state.room !== room || room.es !== es) return;
    const data = parseJson(event.data);
    if (data) handleStreamRoomEvent(room, data);
  });

  es.onerror = () => {
    if (state.room !== room || room.es !== es) return;
    room.connected = false;
    room.connectionError = true;
    updateConnectionUi(room);
  };
}

function restartStream(room) {
  if (state.room !== room || room.closed) return;
  const es = room.es;
  room.es = null;
  if (es) {
    try {
      es.close();
    } catch {
      /* ignore */
    }
  }
  room.connected = false;
  room.connectionError = true;
  room.sendToken = null;
  updateConnectionUi(room);
  connectStream(room);
}

async function reauthStream(room) {
  try {
    const res = await fetch(`/api/rooms/${encodeURIComponent(room.roomId)}/auth`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ authToken: room.authToken }),
    });
    if (state.room !== room) return;
    if (res.ok) {
      room.reauthBusy = false;
      connectStream(room);
      return;
    }
  } catch {
    /* 落到下方失败处理 */
  }
  if (state.room === room) {
    room.reauthBusy = false;
    abortRoom(room, '房间凭证已失效，请重新打开邀请链接');
  }
}

function handleStreamRoomEvent(room, data) {
  if (state.room !== room) return;
  const type = data.type;
  if (type === 'expired') {
    const es = room.es;
    room.es = null;
    if (es) {
      try {
        es.close();
      } catch {
        /* ignore */
      }
    }
    abortRoom(room, '房间已到期或已被删除');
    return;
  }
  if (type === 'full') {
    const es = room.es;
    room.es = null;
    if (es) {
      try {
        es.close();
      } catch {
        /* ignore */
      }
    }
    abortRoom(room, `房间已满（最多 ${state.config.maxPeers} 人）`);
    return;
  }
  if (type === 'bad-request' || type === 'peer_conflict') {
    const es = room.es;
    room.es = null;
    if (es) {
      try {
        es.close();
      } catch {
        /* ignore */
      }
    }
    abortRoom(room, type === 'peer_conflict' ? '房间连接被其他窗口占用，请重新打开邀请链接' : '无法加入房间，请重新打开邀请链接');
    return;
  }
  if (type === 'unauthorized') {
    if (room.reauthAttempts >= 1 || room.reauthBusy) {
      abortRoom(room, '房间凭证已失效，请重新打开邀请链接');
      return;
    }
    room.reauthAttempts += 1;
    room.reauthBusy = true;
    const es = room.es;
    room.es = null;
    if (es) {
      try {
        es.close();
      } catch {
        /* ignore */
      }
    }
    room.connected = false;
    room.connectionError = true;
    room.sendToken = null;
    updateConnectionUi(room);
    void reauthStream(room);
  }
}

function updateConnectionUi(room) {
  if (state.room !== room) return;
  const connected = Boolean(room.connected);
  els.connPill.classList.toggle('is-online', connected);
  els.connPill.classList.toggle('is-offline', !connected);
  els.connText.textContent = connected ? '已加密连接' : room.connectionError ? '重新连接中…' : '连接中…';
  els.connBanner.hidden = connected || !room.connectionError;
  syncComposer(room);
}

function syncComposer(room) {
  if (!room || state.room !== room) {
    els.messageInput.disabled = true;
    els.sendBtn.disabled = true;
    return;
  }
  const enabled = Boolean(room.connected);
  els.messageInput.disabled = !enabled;
  els.messageInput.placeholder = enabled ? '写下只属于这里的话…' : room.connectionError ? '连接中断，正在重新连接…' : '正在连接加密房间…';
  updateComposerMeta();
}

function updateComposerMeta() {
  const value = els.messageInput.value;
  const length = Array.from(value).length;
  const hasText = value.trim().length > 0;
  const room = state.room;
  els.sendBtn.disabled = !room || !room.connected || !hasText;
  if (length > 0) {
    els.charCount.hidden = false;
    els.charCount.textContent = `${length} / ${MAX_TEXT_LENGTH}`;
  } else {
    els.charCount.hidden = true;
    els.charCount.textContent = `0 / ${MAX_TEXT_LENGTH}`;
  }
}

function resizeComposer() {
  const input = els.messageInput;
  input.style.height = 'auto';
  const height = Math.min(132, Math.max(38, input.scrollHeight));
  input.style.height = `${height}px`;
}

async function handleWelcome(room, data) {
  if (state.room !== room) return;
  const first = !room.welcomedBefore;
  room.welcomedBefore = true;
  room.connected = true;
  room.connectionError = false;
  room.reauthAttempts = 0;
  room.reauthBusy = false;
  if (typeof data.sendToken === 'string' && data.sendToken.length >= 20) room.sendToken = data.sendToken;
  if (typeof data.now === 'number' && Number.isFinite(data.now)) room.clockOffset = data.now - Date.now();
  if (typeof data.expiresAt === 'number' && Number.isFinite(data.expiresAt)) room.expiresAt = data.expiresAt;

  const incomingPeers = new Set();
  if (Array.isArray(data.peers)) {
    for (const peer of data.peers) {
      if (typeof peer === 'string' && PEER_ID_RE.test(peer) && peer !== room.peerId) incomingPeers.add(peer);
    }
  }
  // 重连时如果通话对端暂时不在 welcome 名单里，先不立刻挂断；给对端一次重连窗口。
  if (!first) {
    const call = state.callManager ? state.callManager.getState() : null;
    if (call && call.phase !== 'idle' && call.peerId && !incomingPeers.has(call.peerId)) {
      if (room.presenceSweepTimer) clearTimeout(room.presenceSweepTimer);
      const callPeer = call.peerId;
      room.presenceSweepTimer = setTimeout(() => {
        room.presenceSweepTimer = null;
        if (state.room === room && !room.peers.has(callPeer) && state.callManager) {
          state.callManager.handlePeerLeft(callPeer);
        }
      }, 6500);
    }
  }
  for (const peer of [...room.profiles.keys()]) {
    if (!incomingPeers.has(peer)) room.profiles.delete(peer);
  }
  room.peers = incomingPeers;

  updateConnectionUi(room);
  renderRoomMeta(room);
  renderMembers(room);

  let added = 0;
  let changed = false;
  const history = Array.isArray(data.history) ? data.history : [];
  for (const ev of history) {
    if (!ev || typeof ev !== 'object' || typeof ev.from !== 'string' || !PEER_ID_RE.test(ev.from) || !ev.data) continue;
    try {
      const payload = await openEnvelope(room.encKey, { roomId: room.roomId, from: ev.from, envelope: ev.data });
      if (state.room !== room) return;
      if (payload.kind === 'chat') {
        const ts = typeof ev.ts === 'number' && Number.isFinite(ev.ts) ? ev.ts : roomNow(room);
        const result = acceptChat(room, ev.from, ts, payload);
        if (result === 'added') added += 1;
        if (result) changed = true;
      }
    } catch {
      /* 损坏或不匹配的历史密文直接跳过 */
    }
  }
  if (changed) {
    renderMessages(room, { source: added > 0 && !first ? 'incoming' : 'history', forceBottom: first });
  } else if (first) {
    renderMessages(room, { forceBottom: true });
  }
  // 广播自己的资料，并向不认识的在线成员索要资料（重连时尤其重要）。
  void sendProfile(room);
  for (const peer of room.peers) {
    if (!room.profiles.has(peer)) void sendProfileRequest(room, peer);
  }
}

async function handlePresence(room, data) {
  if (state.room !== room || !data || typeof data.peer !== 'string') return;
  if (!PEER_ID_RE.test(data.peer) || data.peer === room.peerId) return;
  if (data.type === 'join') {
    if (room.peers.has(data.peer)) return;
    room.peers.add(data.peer);
    renderMembers(room);
    void sendProfile(room);
    void sendProfileRequest(room, data.peer);
    return;
  }
  if (data.type === 'leave') {
    if (!room.peers.delete(data.peer)) return;
    room.profiles.delete(data.peer);
    if (state.callManager) {
      const call = state.callManager.getState();
      if (call.peerId === data.peer && call.phase !== 'idle') state.callManager.handlePeerLeft(data.peer);
    }
    renderMembers(room);
  }
}

/**
 * 处理一条聊天明文。返回 'added' | 'updated' | null。
 * 同一个 mid 只展示一次；自己发出的消息（同 authorId）用回执更新本地状态。
 */
function acceptChat(room, from, ts, payload) {
  if (typeof payload.mid !== 'string' || !MID_RE.test(payload.mid)) return null;
  if (typeof payload.text !== 'string') return null;
  const text = normalizeChatText(payload.text);
  if (!text) return null;
  const nick = normalizeNickname(payload.nick) || '访客';
  const aid = typeof payload.aid === 'string' && AUTHOR_RE.test(payload.aid) ? payload.aid : from;
  const existing = room.byMid.get(payload.mid);
  if (existing) {
    if (existing.aid !== room.authorId) return null;
    const changed = existing.status !== 'sent' || existing.ts !== ts || existing.from !== from;
    existing.ts = ts;
    existing.from = from;
    existing.status = 'sent';
    return changed ? 'updated' : null;
  }
  const msg = {
    type: 'chat',
    mid: payload.mid,
    aid,
    from,
    nick,
    text,
    ts,
    status: 'sent',
  };
  room.byMid.set(msg.mid, msg);
  room.messages.push(msg);
  return 'added';
}

async function handleIncomingEnvelope(room, envelope) {
  if (state.room !== room) return;
  if (!envelope || typeof envelope !== 'object' || typeof envelope.from !== 'string' || !PEER_ID_RE.test(envelope.from) || !envelope.data) return;
  let payload;
  try {
    payload = await openEnvelope(room.encKey, { roomId: room.roomId, from: envelope.from, envelope: envelope.data });
  } catch {
    return;
  }
  if (state.room !== room) return;
  switch (payload.kind) {
    case 'chat': {
      const ts = typeof envelope.ts === 'number' && Number.isFinite(envelope.ts) ? envelope.ts : roomNow(room);
      const result = acceptChat(room, envelope.from, ts, payload);
      if (!result) return;
      if (result === 'added') {
        const mine = payload.aid === room.authorId;
        if (!mine && document.hidden) state.sounds.message();
        renderMessages(room, { source: 'incoming', forceBottom: mine });
      } else {
        renderMessages(room, { source: 'update' });
      }
      return;
    }
    case 'profile': {
      if (acceptProfile(room, envelope.from, payload)) {
        renderMembers(room);
      }
      return;
    }
    case 'profile-request': {
      if (payload.to === room.peerId) void sendProfile(room);
      return;
    }
    case 'signal': {
      if (payload.to !== room.peerId) return;
      if (!state.callManager) return;
      state.callManager.handleSignal(envelope.from, payload);
      return;
    }
    default:
      return;
  }
}

function acceptProfile(room, from, payload) {
  if (payload.peerId !== from) return false;
  if (from === room.peerId) return false;
  if (!room.peers.has(from)) return false;
  const nick = normalizeNickname(payload.nick);
  if (!nick) return false;
  const aid = typeof payload.aid === 'string' && AUTHOR_RE.test(payload.aid) ? payload.aid : null;
  const previous = room.profiles.get(from);
  if (previous && previous.nick === nick && previous.aid === aid) return false;
  room.profiles.set(from, { nick, aid });
  return true;
}

async function sendPayload(room, payload, { ephemeral = false } = {}) {
  if (!room.sendToken) throw new Error('连接尚未就绪，请稍后再试');
  const envelope = await sealEnvelope(room.encKey, { roomId: room.roomId, from: room.peerId, payload });
  const res = await fetch(`/api/rooms/${encodeURIComponent(room.roomId)}/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-CipherTalk': '1',
      'X-Peer-Id': room.peerId,
      'X-Peer-Token': room.sendToken,
    },
    body: JSON.stringify({ data: envelope, ephemeral: Boolean(ephemeral) }),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) {
    if (res.status === 410) {
      abortRoom(room, '房间已过期或已被删除');
    } else if (res.status === 403 && data && data.error === 'invalid_peer_token') {
      restartStream(room);
    }
    const err = new Error((data && data.message) || '发送失败，请稍后再试');
    err.status = res.status;
    err.code = data && data.error;
    throw err;
  }
  return data;
}

function sendProfile(room) {
  if (state.room !== room || !room.connected || !room.sendToken) return Promise.resolve(null);
  const payload = {
    v: PROTOCOL_VERSION,
    kind: 'profile',
    peerId: room.peerId,
    aid: room.authorId,
    nick: room.nickname,
  };
  return sendPayload(room, payload, { ephemeral: true }).catch(() => null);
}

function sendProfileRequest(room, peerId) {
  if (state.room !== room || !room.connected || !room.sendToken) return Promise.resolve(null);
  const payload = { v: PROTOCOL_VERSION, kind: 'profile-request', to: peerId };
  return sendPayload(room, payload, { ephemeral: true }).catch(() => null);
}

function sendSignalPayload(room, to, signal) {
  const payload = {
    v: PROTOCOL_VERSION,
    kind: 'signal',
    to,
    callId: signal.callId,
    type: signal.type,
    media: signal.media,
    payload: signal.payload,
  };
  return sendPayload(room, payload, { ephemeral: true });
}

/* -------------------------------------------------------------------------- */
/* 房间：消息渲染                                                               */
/* -------------------------------------------------------------------------- */

function isNearBottom() {
  const el = els.chatScroll;
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 120;
}

function jumpToBottom() {
  const el = els.chatScroll;
  try {
    el.scrollTo({ top: el.scrollHeight, behavior: 'instant' });
  } catch {
    el.scrollTop = el.scrollHeight;
  }
  els.jumpBottomBtn.hidden = true;
}

function buildMessageRow(room, msg) {
  const own = msg.aid === room.authorId;
  const row = h('div', {
    class: `msg-row${own ? ' is-own' : ''}${msg.status === 'sending' ? ' is-pending' : ''}${msg.status === 'failed' ? ' is-failed' : ''}`,
    dataset: { mid: msg.mid },
  });
  if (!own) {
    row.append(avatarFor(msg.aid || msg.from, msg.nick, 'avatar-sm'));
  }
  const meta = h(
    'div',
    { class: 'msg-meta' },
    h('span', { class: 'msg-name', text: own ? '你' : msg.nick }),
    h('time', { class: 'msg-time', attrs: { datetime: new Date(msg.ts).toISOString() }, text: formatTime(msg.ts) }),
  );
  const bubble = h('div', { class: 'msg-bubble' });
  const p = document.createElement('p');
  appendRichText(p, msg.text);
  bubble.append(p);
  const main = h('div', { class: 'msg-main' }, meta, bubble);
  if (own && msg.status === 'sending') {
    main.append(h('span', { class: 'msg-status', text: '发送中…' }));
  } else if (own && msg.status === 'failed') {
    main.append(
      h('button', {
        type: 'button',
        class: 'msg-status is-failed',
        dataset: { retryMid: msg.mid },
        attrs: { 'aria-label': '重新发送这条消息' },
        text: '发送失败 · 点击重试',
      }),
    );
  }
  row.append(main);
  return row;
}

function renderMessages(room, { forceBottom = false, source = 'update' } = {}) {
  if (state.room !== room) return;
  const near = isNearBottom();
  const sorted = room.messages.slice().sort((a, b) => a.ts - b.ts);
  const fragment = document.createDocumentFragment();
  let lastDay = '';
  for (const msg of sorted) {
    const key = dateKey(msg.ts);
    if (key !== lastDay) {
      lastDay = key;
      fragment.append(h('div', { class: 'day-divider', attrs: { role: 'separator' }, text: formatDayLabel(msg.ts) }));
    }
    fragment.append(buildMessageRow(room, msg));
  }
  els.messageList.replaceChildren(fragment);
  els.welcomeBlock.hidden = sorted.length > 0;
  if (forceBottom || near) {
    jumpToBottom();
  } else if (source === 'incoming' || source === 'history') {
    if (sorted.length > 0) els.jumpBottomBtn.hidden = false;
  } else if (!sorted.length) {
    els.jumpBottomBtn.hidden = true;
  }
}

async function deliverChat(room, msg) {
  const payload = {
    v: PROTOCOL_VERSION,
    kind: 'chat',
    mid: msg.mid,
    aid: room.authorId,
    nick: room.nickname,
    text: msg.text,
  };
  try {
    await sendPayload(room, payload, { ephemeral: false });
    if (state.room !== room) return;
    const current = room.byMid.get(msg.mid);
    if (current && current.status !== 'sent') {
      current.status = 'sent';
      renderMessages(room, { source: 'update' });
    }
  } catch (err) {
    if (state.room !== room) return;
    const current = room.byMid.get(msg.mid);
    if (current && current.status === 'sending') {
      current.status = 'failed';
      renderMessages(room, { source: 'update' });
    }
    if (err && err.status === 410) return;
    showToast(err && err.message ? err.message : '消息发送失败，请点击重试', 'error');
  }
}

function sendChat() {
  const room = state.room;
  if (!room) return;
  if (!room.connected || !room.sendToken) {
    showToast('连接中断，请等待重新连接后再发送', 'info');
    return;
  }
  const text = normalizeChatText(els.messageInput.value);
  if (!text) return;
  let mid;
  do {
    mid = randomId(12);
  } while (room.byMid.has(mid));
  const msg = {
    type: 'chat',
    mid,
    aid: room.authorId,
    from: room.peerId,
    nick: room.nickname,
    text,
    ts: roomNow(room),
    status: 'sending',
  };
  room.byMid.set(mid, msg);
  room.messages.push(msg);
  els.messageInput.value = '';
  closeEmojiPanel();
  resizeComposer();
  updateComposerMeta();
  renderMessages(room, { forceBottom: true, source: 'own' });
  void deliverChat(room, msg);
  if (!els.messageInput.disabled) els.messageInput.focus();
}

function retryMessage(mid) {
  const room = state.room;
  if (!room || !room.connected) return;
  const msg = room.byMid.get(mid);
  if (!msg || msg.status !== 'failed') return;
  msg.status = 'sending';
  renderMessages(room, { source: 'update' });
  void deliverChat(room, msg);
}

/* -------------------------------------------------------------------------- */
/* 邀请、安全说明与弹窗                                                         */
/* -------------------------------------------------------------------------- */

function currentInviteUrl(room) {
  return buildInvite({ baseUrl: invitingBaseUrl(), roomId: room.roomId, secret: room.secret, name: room.name });
}

function openInviteModal(opener) {
  const room = state.room;
  if (!room) return;
  let url = '';
  try {
    url = currentInviteUrl(room);
  } catch {
    showToast('生成邀请链接失败，请刷新页面后重试', 'error');
    return;
  }
  els.inviteLink.value = url;
  els.inviteFingerprint.textContent = room.fingerprint;
  els.inviteLocalNote.hidden = !isLocalOnlyInvite();
  els.shareInviteBtn.hidden = typeof navigator.share !== 'function';
  try {
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    els.qrImage.src = qr.createDataURL(4, 16);
    els.qrImage.hidden = false;
  } catch {
    els.qrImage.removeAttribute('src');
    els.qrImage.hidden = true;
  }
  openModal('inviteModal', opener);
}

async function handleCopyInvite() {
  const url = els.inviteLink.value;
  const ok = await copyText(url);
  const label = els.copyInviteBtn.querySelector('.btn-label');
  if (ok) {
    const previous = label ? label.textContent : '';
    if (label) label.textContent = '已复制';
    els.copyInviteBtn.classList.add('is-copied');
    const use = els.copyInviteBtn.querySelector('use');
    const oldHref = use ? use.getAttribute('href') : '';
    if (use) use.setAttribute('href', '#i-check');
    setTimeout(() => {
      if (label) label.textContent = previous || '复制链接';
      els.copyInviteBtn.classList.remove('is-copied');
      if (use) use.setAttribute('href', oldHref || '#i-copy');
    }, 1800);
    showToast('邀请链接已复制');
  } else {
    els.inviteLink.focus();
    els.inviteLink.select();
    showToast('浏览器不允许自动复制，请长按或手动复制选中的链接', 'info');
  }
}

async function handleShareInvite() {
  if (typeof navigator.share !== 'function') return;
  const room = state.room;
  const url = els.inviteLink.value;
  try {
    await navigator.share({
      title: `加入密语房间${room ? `「${room.name}」` : ''}`,
      text: '来密语和我加密聊天吧。邀请链接就是房间钥匙，请只发给信任的人。',
      url,
    });
  } catch (err) {
    if (err && err.name !== 'AbortError') showToast('分享未完成，可以复制链接手动发送', 'info');
  }
}

function openSecurityModal(opener) {
  const fp = state.room?.fingerprint || state.pendingInvite?.creds?.fingerprint || '';
  els.securityFingerprint.textContent = fp || '—';
  if (fp) {
    els.securityFingerprintDesc.textContent = state.room
      ? '和房间里的朋友核对这串安全码，确认你们进入的是同一个密钥的房间。'
      : '这是你即将加入的房间的安全码；进入后可以和房间里的朋友核对。';
  } else {
    els.securityFingerprintDesc.textContent = '进入房间后，可以在侧栏、邀请弹窗或安全说明里看到当前房间的安全码。';
  }
  openModal('securityModal', opener);
}

function openLeaveModal(opener) {
  if (!state.room) return;
  openModal('leaveModal', opener);
}

/* -------------------------------------------------------------------------- */
/* 通话界面                                                                     */
/* -------------------------------------------------------------------------- */

function attachVideo(video, stream) {
  if (video.srcObject !== stream) video.srcObject = stream || null;
  if (stream) {
    const playPromise = video.play();
    if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(() => {});
  }
}

function clearCallVideos() {
  attachVideo(els.remoteVideo, null);
  attachVideo(els.localVideo, null);
  els.remoteVideo.hidden = true;
  els.callAudioView.hidden = false;
  els.localPip.hidden = true;
  els.cameraOffNote.hidden = true;
}

function resetCallUi() {
  clearCallVideos();
  els.callStage.dataset.phase = 'idle';
  els.callTimer.textContent = '00:00';
  els.callStatus.textContent = '正在连接…';
  els.callAudioHint.textContent = '正在建立加密连接…';
  els.muteBtn.setAttribute('aria-pressed', 'false');
  els.muteUse.setAttribute('href', '#i-mic');
  els.muteLabel.textContent = '静音';
  els.muteBtn.setAttribute('aria-label', '静音');
  els.cameraBtn.setAttribute('aria-pressed', 'false');
  els.cameraBtn.hidden = false;
  els.cameraUse.setAttribute('href', '#i-video');
  els.cameraLabel.textContent = '关闭摄像头';
  els.cameraBtn.setAttribute('aria-label', '关闭摄像头');
}

function hideCallLayers() {
  els.incomingLayer.hidden = true;
  els.callLayer.hidden = true;
}

function stopCallTimer() {
  if (state.callTimerId) {
    clearInterval(state.callTimerId);
    state.callTimerId = null;
  }
}

function updateCallTimer() {
  const manager = state.callManager;
  if (!manager) {
    stopCallTimer();
    return;
  }
  const call = manager.getState();
  if (call.phase === 'active' && call.connectedAt) {
    els.callTimer.textContent = formatDuration(Date.now() - call.connectedAt);
  } else {
    els.callTimer.textContent = '00:00';
  }
}

function ensureCallTimer() {
  if (state.callTimerId) return;
  updateCallTimer();
  state.callTimerId = setInterval(updateCallTimer, 500);
}

function syncCallMedia() {
  const manager = state.callManager;
  if (!manager) {
    const local = els.localVideo.srcObject;
    const remote = els.remoteVideo.srcObject;
    if (local) attachVideo(els.localVideo, null);
    if (remote) attachVideo(els.remoteVideo, null);
    els.remoteVideo.hidden = true;
    return;
  }
  const call = manager.getState();
  if (call.phase === 'idle' || call.phase === 'incoming') {
    clearCallVideos();
    return;
  }
  const localStream = manager.getLocalStream();
  const remoteStream = manager.getRemoteStream();
  const isVideo = call.mediaType === 'video';
  const active = call.phase === 'active';
  const hasLocal = Boolean(localStream);
  const hasRemote = Boolean(remoteStream);
  const hasRemoteVideo = Boolean(remoteStream && remoteStream.getVideoTracks().length > 0);
  const cameraOff = Boolean(call.cameraOff);
  const showRemoteVideo = isVideo && active && hasRemote && hasRemoteVideo;
  const showLocalPip = isVideo && hasLocal && !cameraOff;
  const showCameraOff = isVideo && hasLocal && cameraOff;

  if (els.localVideo.srcObject !== (localStream || null)) attachVideo(els.localVideo, localStream || null);
  if (els.remoteVideo.srcObject !== (remoteStream || null)) attachVideo(els.remoteVideo, remoteStream || null);
  if (localStream) {
    const playPromise = els.localVideo.play();
    if (playPromise && playPromise.catch) playPromise.catch(() => {});
  }
  if (remoteStream) {
    const playPromise = els.remoteVideo.play();
    if (playPromise && playPromise.catch) playPromise.catch(() => {});
  }
  els.remoteVideo.hidden = !showRemoteVideo;
  els.callAudioView.hidden = showRemoteVideo;
  els.localPip.hidden = !showLocalPip;
  els.cameraOffNote.hidden = !showCameraOff;
  els.cameraBtn.hidden = !isVideo;
}

function handleCallState(room, call) {
  if (state.room !== room) return;
  const previous = state.lastCallPhase;
  if (call.phase === 'incoming' && previous !== 'incoming') {
    state.sounds.startIncoming();
    if (previous === 'idle') clearToasts();
  } else if (call.phase === 'outgoing' && previous !== 'outgoing') {
    state.sounds.startRingback();
    if (previous === 'idle') clearToasts();
  } else if (call.phase !== 'incoming' && call.phase !== 'outgoing') {
    state.sounds.stopAll();
  }
  state.lastCallPhase = call.phase;

  const visible = call.phase === 'incoming' || call.phase === 'outgoing' || call.phase === 'connecting' || call.phase === 'active';
  if (!visible) {
    hideCallLayers();
    document.body.classList.remove('is-call');
    stopCallTimer();
    resetCallUi();
    updateTitle();
    return;
  }

  document.body.classList.add('is-call');
  closeAllModals();
  closeEmojiPanel();

  if (call.phase === 'incoming') {
    els.callLayer.hidden = true;
    els.incomingLayer.hidden = false;
    updateCallPeerLabels(room);
    els.incomingDesc.textContent = call.mediaType === 'video' ? '邀请你进行端到端加密视频通话' : '邀请你进行端到端加密语音通话';
    stopCallTimer();
    els.callTimer.textContent = '00:00';
    document.title = '来电 · 密语';
    return;
  }

  els.incomingLayer.hidden = true;
  els.callLayer.hidden = false;
  closeAllModals();
  els.callStage.dataset.phase = call.phase;
  updateCallPeerLabels(room);
  els.cameraBtn.hidden = call.mediaType !== 'video';

  let status = '正在连接…';
  let hint = '正在建立加密连接…';
  if (call.phase === 'outgoing') {
    status = '正在呼叫…';
    hint = '等待对方接听…';
  } else if (call.phase === 'connecting') {
    status = '正在建立加密连接…';
    hint = '正在建立加密连接…';
  } else if (call.phase === 'active') {
    status = '已接通 · 加密连接';
    hint = '已接通 · 端到端加密';
  }
  els.callStatus.textContent = status;
  els.callAudioHint.textContent = hint;

  const muted = Boolean(call.muted);
  els.muteBtn.setAttribute('aria-pressed', String(muted));
  els.muteUse.setAttribute('href', muted ? '#i-mic-off' : '#i-mic');
  els.muteLabel.textContent = muted ? '取消静音' : '静音';
  els.muteBtn.setAttribute('aria-label', muted ? '取消静音' : '静音');

  const cameraOff = Boolean(call.cameraOff);
  els.cameraBtn.setAttribute('aria-pressed', String(cameraOff));
  els.cameraUse.setAttribute('href', cameraOff ? '#i-video-off' : '#i-video');
  els.cameraLabel.textContent = cameraOff ? '开启摄像头' : '关闭摄像头';
  els.cameraBtn.setAttribute('aria-label', cameraOff ? '开启摄像头' : '关闭摄像头');

  if (call.phase === 'active') {
    ensureCallTimer();
    document.title = '通话中 · 密语';
  } else {
    stopCallTimer();
    els.callTimer.textContent = '00:00';
    document.title = call.phase === 'outgoing' ? '呼叫中 · 密语' : '接通中 · 密语';
  }
  syncCallMedia();
}

function startCall(peerId, mediaType) {
  const room = state.room;
  if (!room || !state.callManager) return;
  if (!room.peers.has(peerId)) {
    showToast('对方已不在线', 'info');
    return;
  }
  if (state.callManager.active) {
    showToast('当前已有通话进行中', 'info');
    return;
  }
  if (!room.connected || !room.sendToken) {
    showToast('连接尚未就绪，请稍后再试', 'info');
    return;
  }
  state.sounds.ensure();
  closeEmojiPanel();
  void state.callManager.start(peerId, mediaType === 'video' ? 'video' : 'audio');
}

function handleAcceptCall() {
  const manager = state.callManager;
  if (!manager) return;
  state.sounds.ensure();
  void manager.accept();
}

function handleRejectCall() {
  const manager = state.callManager;
  if (!manager) return;
  manager.reject();
}

function handleHangup() {
  const manager = state.callManager;
  if (!manager) return;
  manager.hangup();
}

/* -------------------------------------------------------------------------- */
/* 输入、表情与聊天滚动                                                         */
/* -------------------------------------------------------------------------- */

function closeEmojiPanel() {
  if (els.emojiPanel.hidden) return;
  els.emojiPanel.hidden = true;
  els.emojiBtn.setAttribute('aria-expanded', 'false');
}

function toggleEmojiPanel() {
  const willOpen = els.emojiPanel.hidden;
  els.emojiPanel.hidden = !willOpen;
  els.emojiBtn.setAttribute('aria-expanded', String(willOpen));
  if (willOpen) buildEmojiPanel();
}

function buildEmojiPanel() {
  if (els.emojiPanel.childElementCount) return;
  for (const emoji of EMOJIS) {
    els.emojiPanel.append(
      h('button', {
        type: 'button',
        class: 'emoji-option',
        attrs: { 'aria-label': `插入表情 ${emoji}`, tabindex: '-1' },
        text: emoji,
      }),
    );
  }
}

function insertEmoji(emoji) {
  const input = els.messageInput;
  if (input.disabled) return;
  const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
  const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : input.value.length;
  const value = input.value.slice(0, start) + emoji + input.value.slice(end);
  if (Array.from(value).length > MAX_TEXT_LENGTH) return;
  input.value = value;
  const cursor = start + emoji.length;
  try {
    input.setSelectionRange(cursor, cursor);
  } catch {
    /* ignore */
  }
  resizeComposer();
  updateComposerMeta();
  input.focus();
}

/* -------------------------------------------------------------------------- */
/* 服务端推送与事件绑定                                                         */
/* -------------------------------------------------------------------------- */

function bindEvents() {
  // 浏览器要求音频播放前先有用户手势；刷新后自动恢复房间时也要在第一次交互时解锁提示音。
  const armAudio = () => state.sounds.ensure();
  window.addEventListener('pointerdown', armAudio, { once: true, passive: true });
  window.addEventListener('keydown', armAudio, { once: true, passive: true });

  // 账号页签
  els.tabCreate.addEventListener('click', () => switchAuthTab('create'));
  els.tabJoin.addEventListener('click', () => switchAuthTab('join'));
  els.createForm.addEventListener('submit', handleCreateSubmit);
  els.joinForm.addEventListener('submit', handleJoinSubmit);
  els.joinConfirmForm.addEventListener('submit', handleJoinConfirm);
  els.joinBack.addEventListener('click', () => goLanding());
  els.joinLinkInput.addEventListener('input', () => hideError(els.joinError));
  els.createNick.addEventListener('input', () => hideError(els.createError));
  els.joinNick.addEventListener('input', () => hideError(els.joinConfirmError));

  // 全局：href="#" 品牌链接、data-open、data-close-modal
  document.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const brandLink = target.closest('a[href="#"]');
    if (brandLink) {
      event.preventDefault();
      if (state.view !== 'room') goLanding();
      return;
    }
    const opener = target.closest('[data-open]');
    if (opener) {
      const what = opener.getAttribute('data-open');
      if (what === 'security') openSecurityModal(opener);
      return;
    }
    const closer = target.closest('[data-close-modal]');
    if (closer) {
      closeModal(closer.getAttribute('data-close-modal'));
      return;
    }
    if (!els.emojiPanel.hidden && !target.closest('#composer')) closeEmojiPanel();
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const openModals = [...document.querySelectorAll('.modal-layer')].filter((layer) => !layer.hidden);
      if (openModals.length) {
        event.preventDefault();
        closeModal(openModals[openModals.length - 1].id);
        return;
      }
      if (!els.emojiPanel.hidden) closeEmojiPanel();
    }
  });

  window.addEventListener('hashchange', () => {
    if (state.view === 'room') return;
    void handleHashRoute();
  });

  // 房间按钮
  els.inviteBtn.addEventListener('click', () => openInviteModal(els.inviteBtn));
  els.sideInviteBtn.addEventListener('click', () => openInviteModal(els.sideInviteBtn));
  els.mobileInviteBtn.addEventListener('click', () => openInviteModal(els.mobileInviteBtn));
  els.welcomeInviteBtn.addEventListener('click', () => openInviteModal(els.welcomeInviteBtn));
  els.sideFingerprintBtn.addEventListener('click', () => openSecurityModal(els.sideFingerprintBtn));
  els.mobileMenuBtn.addEventListener('click', () => openModal('menuModal', els.mobileMenuBtn));
  els.menuInviteBtn.addEventListener('click', () => {
    closeModal('menuModal');
    openInviteModal(document.activeElement);
  });
  els.menuLeaveBtn.addEventListener('click', () => {
    closeModal('menuModal');
    openLeaveModal(els.mobileMenuBtn);
  });
  els.leaveBtn.addEventListener('click', () => openLeaveModal(els.leaveBtn));
  els.mobileBackBtn.addEventListener('click', () => openLeaveModal(els.mobileBackBtn));
  els.confirmLeaveBtn.addEventListener('click', () => {
    const room = state.room;
    closeAllModals();
    if (room) exitRoom(room);
  });

  // 邀请弹窗
  els.copyInviteBtn.addEventListener('click', () => void handleCopyInvite());
  els.shareInviteBtn.addEventListener('click', () => void handleShareInvite());
  els.inviteLink.addEventListener('focus', () => els.inviteLink.select());

  // 成员列表上的通话按钮（事件委托）
  const handleMemberClick = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const button = target.closest('[data-call][data-peer]');
    if (!button) return;
    startCall(button.dataset.peer, button.dataset.call);
  };
  els.memberList.addEventListener('click', handleMemberClick);
  els.membersStrip.addEventListener('click', handleMemberClick);

  // 发消息
  els.sendBtn.addEventListener('click', sendChat);
  els.messageInput.addEventListener('input', () => {
    resizeComposer();
    updateComposerMeta();
  });
  els.messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      sendChat();
    }
  });
  els.messageInput.addEventListener('focus', closeEmojiPanel);

  // 表情
  els.emojiBtn.addEventListener('click', toggleEmojiPanel);
  els.emojiPanel.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const option = target ? target.closest('.emoji-option') : null;
    if (option) insertEmoji(option.textContent || '');
  });

  // 重试与滚动
  els.messageList.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const retry = target ? target.closest('[data-retry-mid]') : null;
    if (retry) retryMessage(retry.dataset.retryMid);
  });
  els.chatScroll.addEventListener('scroll', () => {
    if (isNearBottom()) els.jumpBottomBtn.hidden = true;
  });
  els.jumpBottomBtn.addEventListener('click', jumpToBottom);
  window.addEventListener('resize', () => {
    if (state.room && state.view === 'room' && isNearBottom()) jumpToBottom();
  });

  // 来电与通话控制
  els.acceptCallBtn.addEventListener('click', handleAcceptCall);
  els.rejectCallBtn.addEventListener('click', handleRejectCall);
  els.hangupBtn.addEventListener('click', handleHangup);
  els.muteBtn.addEventListener('click', () => {
    if (state.callManager) state.callManager.toggleMute();
  });
  els.cameraBtn.addEventListener('click', () => {
    if (state.callManager) state.callManager.toggleCamera();
  });

  // 页面离开（含进入 bfcache）前挂断通话、关闭 SSE；从 bfcache 恢复时重新建立连接。
  window.addEventListener('pagehide', () => {
    const room = state.room;
    if (!room) return;
    if (state.callManager && state.callManager.active) {
      try {
        state.callManager.hangup();
      } catch {
        /* ignore */
      }
    }
    if (room.es) {
      try {
        room.es.close();
      } catch {
        /* ignore */
      }
      room.es = null;
    }
    room.connected = false;
    room.connectionError = true;
    room.sendToken = null;
    updateConnectionUi(room);
  });

  window.addEventListener('pageshow', (event) => {
    // 浏览器从往返缓存（bfcache）恢复页面时，SSE 不会自动复活，需要重新握手。
    if (event.persisted && state.room && !state.room.closed) {
      connectStream(state.room);
    }
  });
}

/* -------------------------------------------------------------------------- */
/* 启动                                                                        */
/* -------------------------------------------------------------------------- */

function registerServiceWorker() {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
  const register = () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  };
  // 模块初始化可能晚于 window.load，此时直接注册；否则等 load。
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}

async function init() {
  bindEvents();
  // 表单按钮在 HTML 里先禁用，等 JS 绑好提交处理后再启用：
  // 慢网络下 app.js 尚未加载完成时，点击不会触发浏览器原生表单提交。
  els.createBtn.disabled = false;
  els.joinBtn.disabled = false;
  els.joinConfirmBtn.disabled = false;
  const saved = loadNickname();
  if (saved) {
    els.createNick.value = saved;
    els.joinNick.value = saved;
  }
  if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) {
    els.composerHint.textContent = '消息端到端加密 · 到期自动删除';
  }
  await loadConfig();
  if (!hasSecureContext()) showInsecureWarning();
  if (location.hash) await handleHashRoute();
  else await resumeActiveSession();
  registerServiceWorker();
}


/**
 * Android WebView 壳（miyu-android）在按系统返回键时会调用它。
 * 返回 true 表示页面已处理（关闭弹窗 / 返回首页 / 打开离开确认）；false 时由原生壳退出 App。
 */
function handleAndroidBack() {
  const openModals = [...document.querySelectorAll('.modal-layer')].filter((layer) => !layer.hidden);
  if (openModals.length) {
    closeModal(openModals[openModals.length - 1].id);
    return true;
  }
  if (!els.emojiPanel.hidden) {
    closeEmojiPanel();
    return true;
  }
  if (state.callManager) {
    const call = state.callManager.getState();
    if (call.phase === 'incoming') {
      showToast('请先接听或拒绝来电', 'info');
      return true;
    }
    if (call.phase !== 'idle') {
      showToast('通话中，请先结束通话', 'info');
      return true;
    }
  }
  if (state.view === 'join') {
    goLanding();
    return true;
  }
  if (state.room) {
    openLeaveModal();
    return true;
  }
  return false;
}

window.miyuHandleBack = handleAndroidBack;

init().catch((err) => {
  console.error('[miyu] 初始化失败：', err);
  showToast('页面初始化遇到问题，请刷新后重试', 'error');
});
