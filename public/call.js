/**
 * 密语 CipherTalk · 一对一 WebRTC 通话管理器
 *
 * - 信令由房间密钥加密后经服务器广播，只有目标成员会处理；服务器看不到 SDP/ICE 内容。
 * - 音视频使用 WebRTC 点对点传输，媒体本身由 DTLS-SRTP 加密。
 * - 这里不碰 DOM：状态通过 onState 回调交给 app.js 渲染。
 */
import { randomId } from './crypto.js';

const RING_TIMEOUT_MS = 60000;
const INCOMING_TIMEOUT_MS = 75000;
const CONNECT_TIMEOUT_MS = 28000;
const DISCONNECT_GRACE_MS = 8000;

function stopStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* ignore */
    }
  }
}

function mediaErrorMessage(err) {
  const name = err && err.name;
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '麦克风或摄像头权限被拒绝，请在浏览器设置中允许后重试。';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '没有找到可用的麦克风或摄像头。';
    case 'NotReadableError':
    case 'TrackStartError':
      return '麦克风或摄像头正被其他应用占用，请关闭后重试。';
    case 'OverconstrainedError':
      return '当前设备不支持所请求的音视频参数。';
    case 'AbortError':
      return '音视频设备启动失败，请重试。';
    default:
      return '无法访问麦克风或摄像头，请检查设备与权限后重试。';
  }
}

function idleState() {
  return {
    phase: 'idle',
    callId: null,
    peerId: null,
    mediaType: 'audio',
    direction: null,
    muted: false,
    cameraOff: false,
    connectedAt: null,
  };
}

export class CallManager {
  /**
   * @param {object} opts
   * @param {(to: string, signal: object) => Promise<void>} opts.sendSignal
   * @param {() => Array<object>} opts.getIceServers
   * @param {(state: object) => void} opts.onState
   * @param {(message: string, level?: 'info'|'error') => void} opts.onNotice
   * @param {(stream: MediaStream|null) => void} [opts.onLocalStream]
   * @param {(stream: MediaStream|null) => void} [opts.onRemoteStream]
   */
  constructor({ sendSignal, getIceServers, onState, onNotice, onLocalStream, onRemoteStream }) {
    this.sendSignal = sendSignal;
    this.getIceServers = getIceServers;
    this.onState = onState || (() => {});
    this.onNotice = onNotice || (() => {});
    this.onLocalStream = onLocalStream || (() => {});
    this.onRemoteStream = onRemoteStream || (() => {});
    this.session = null;
    this.localStream = null;
    this.remoteStream = null;
    this.state = idleState();
  }

  get active() {
    return Boolean(this.session);
  }

  getState() {
    return { ...this.state };
  }

  getLocalStream() {
    return this.localStream;
  }

  getRemoteStream() {
    return this.remoteStream;
  }

  _emit() {
    const s = this.session;
    if (!s) {
      this.state = idleState();
    } else {
      this.state = {
        phase: s.phase,
        callId: s.callId,
        peerId: s.peerId,
        mediaType: s.mediaType,
        direction: s.direction,
        muted: s.muted,
        cameraOff: s.cameraOff,
        connectedAt: s.connectedAt,
      };
    }
    this.onState({ ...this.state });
  }

  _mediaConstraints(mediaType) {
    return mediaType === 'video' ? { audio: true, video: { width: { ideal: 1280 }, height: { ideal: 720 } } } : { audio: true, video: false };
  }

  _newSession({ callId, peerId, mediaType, direction, phase, pendingOffer = null }) {
    return {
      callId,
      peerId,
      mediaType: mediaType === 'video' ? 'video' : 'audio',
      direction,
      phase,
      pc: null,
      localStream: null,
      remoteStream: null,
      pendingOffer,
      iceQueue: [],
      pendingLocalCandidates: [],
      signalReady: false,
      sendChain: Promise.resolve(),
      muted: false,
      cameraOff: false,
      connectedAt: null,
      everConnected: false,
      closed: false,
      timeoutTimer: null,
      incomingTimer: null,
      connectTimer: null,
      disconnectTimer: null,
    };
  }

  _clearTimers(session) {
    for (const key of ['timeoutTimer', 'incomingTimer', 'connectTimer', 'disconnectTimer']) {
      if (session[key]) {
        clearTimeout(session[key]);
        session[key] = null;
      }
    }
  }

  _send(session, type, payload = {}) {
    const signal = { callId: session.callId, type, media: session.mediaType, payload };
    const run = () => this.sendSignal(session.peerId, signal);
    const promise = session.sendChain.then(run, run).then(
      () => true,
      () => false,
    );
    session.sendChain = promise;
    return promise;
  }

  _sendRaw(peerId, signal) {
    return this.sendSignal(peerId, signal).catch(() => false);
  }

  _flushLocalCandidates(session) {
    const queued = session.pendingLocalCandidates.splice(0);
    for (const candidate of queued) {
      void this._send(session, 'call-ice', { candidate });
    }
  }

  async _flushRemoteCandidates(session) {
    if (!session.pc || !session.pc.remoteDescription || !session.pc.remoteDescription.type) return;
    const queued = session.iceQueue.splice(0);
    for (const candidate of queued) {
      try {
        await session.pc.addIceCandidate(candidate);
      } catch {
        /* 个别候选失败不影响其他候选 */
      }
    }
  }

  _createPeerConnection(session) {
    const pc = new RTCPeerConnection({ iceServers: this.getIceServers() || [] });
    session.pc = pc;

    pc.onicecandidate = (event) => {
      if (!event.candidate || session.closed) return;
      let candidate;
      try {
        candidate = event.candidate.toJSON();
      } catch {
        return;
      }
      if (!candidate || !candidate.candidate) return;
      if (session.signalReady) void this._send(session, 'call-ice', { candidate });
      else session.pendingLocalCandidates.push(candidate);
    };

    pc.ontrack = (event) => {
      let stream = event.streams && event.streams[0];
      if (!stream) {
        if (!session.remoteStream) session.remoteStream = new MediaStream();
        stream = session.remoteStream;
        stream.addTrack(event.track);
      }
      if (session.remoteStream !== stream) {
        session.remoteStream = stream;
        if (this.session === session) {
          this.remoteStream = stream;
          this.onRemoteStream(stream);
        }
      } else if (session.remoteStream) {
        // 后续轨道到达时再次通知界面（视频通话的音频/视频可能先后到达）
        if (this.session === session) {
          this.remoteStream = session.remoteStream;
          this.onRemoteStream(session.remoteStream);
        }
      }
    };

    pc.onconnectionstatechange = () => this._onConnectionState(session);
    pc.oniceconnectionstatechange = () => {
      // 某些浏览器不会及时更新 connectionState，用 iceConnectionState 兜底检测失败
      if (session.closed) return;
      const ice = pc.iceConnectionState;
      if (ice === 'failed') this._onConnectionState(session, 'failed');
      else if (ice === 'connected' || ice === 'completed') {
        if (pc.connectionState !== 'connected') this._markConnected(session);
      }
    };
    pc.onsignalingstatechange = () => {};
  }

  _addLocalTracks(session) {
    if (!session.pc || !session.localStream) return;
    // 用 addTrack 而不是 addStream，避免旧浏览器差异
    for (const track of session.localStream.getTracks()) {
      try {
        session.pc.addTrack(track, session.localStream);
      } catch {
        /* ignore */
      }
    }
  }

  _markConnected(session) {
    if (session.closed || this.session !== session) return;
    if (session.phase === 'active') return;
    session.phase = 'active';
    session.everConnected = true;
    session.connectedAt = Date.now();
    if (session.connectTimer) {
      clearTimeout(session.connectTimer);
      session.connectTimer = null;
    }
    if (session.timeoutTimer) {
      clearTimeout(session.timeoutTimer);
      session.timeoutTimer = null;
    }
    if (session.disconnectTimer) {
      clearTimeout(session.disconnectTimer);
      session.disconnectTimer = null;
    }
    this._emit();
  }

  _onConnectionState(session, forced = null) {
    if (session.closed || this.session !== session) return;
    const pc = session.pc;
    if (!pc) return;
    const state = forced || pc.connectionState;
    if (state === 'connected') {
      this._markConnected(session);
      if (session.disconnectTimer) {
        clearTimeout(session.disconnectTimer);
        session.disconnectTimer = null;
      }
    } else if (state === 'disconnected') {
      if (session.phase === 'active' && !session.disconnectTimer) {
        session.disconnectTimer = setTimeout(() => {
          session.disconnectTimer = null;
          if (session.closed || this.session !== session) return;
          if (session.pc && session.pc.connectionState === 'connected') return;
          this._teardown(session, { sendHangup: true, notice: '通话连接中断' });
        }, DISCONNECT_GRACE_MS);
      }
    } else if (state === 'failed') {
      this._teardown(session, { sendHangup: true, notice: '通话连接失败，可能需要配置 TURN 中继' });
    }
  }

  _teardown(session, { sendHangup = false, notice = null } = {}) {
    if (!session) return;
    if (sendHangup && !session.closed) void this._send(session, 'call-hangup', {});
    if (session.closed) {
      if (this.session === session) {
        this.session = null;
        this.localStream = null;
        this.remoteStream = null;
        this._emit();
      }
      return;
    }
    session.closed = true;
    this._clearTimers(session);
    const pc = session.pc;
    session.pc = null;
    if (pc) {
      try {
        pc.onicecandidate = null;
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        pc.oniceconnectionstatechange = null;
        pc.close();
      } catch {
        /* ignore */
      }
    }
    stopStream(session.localStream);
    session.localStream = null;
    session.iceQueue = [];
    session.pendingLocalCandidates = [];
    const wasCurrent = this.session === session;
    if (wasCurrent) {
      this.session = null;
      this.localStream = null;
      this.remoteStream = null;
      this.onLocalStream(null);
      this.onRemoteStream(null);
      this._emit();
    }
    if (notice) this.onNotice(notice, 'info');
  }

  _canUseMedia() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      this.onNotice('当前页面无法使用麦克风/摄像头：请通过 HTTPS 或 localhost 访问。', 'error');
      return false;
    }
    if (typeof RTCPeerConnection === 'undefined') {
      this.onNotice('当前浏览器不支持 WebRTC 通话，请更换较新的浏览器。', 'error');
      return false;
    }
    return true;
  }

  /**
   * 发起通话。
   * @param {string} peerId
   * @param {'audio'|'video'} mediaType
   */
  async start(peerId, mediaType = 'audio') {
    if (this.session) {
      this.onNotice('当前已有通话进行中', 'info');
      return false;
    }
    if (!peerId) return false;
    if (!this._canUseMedia()) return false;
    const type = mediaType === 'video' ? 'video' : 'audio';
    const callId = randomId(12);
    const session = this._newSession({ callId, peerId, mediaType: type, direction: 'out', phase: 'outgoing' });
    this.session = session;
    this._emit();

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(this._mediaConstraints(type));
    } catch (err) {
      if (!session.closed && this.session === session) {
        const message = mediaErrorMessage(err);
        this._teardown(session);
        this.onNotice(message, 'error');
      }
      return false;
    }
    if (session.closed || this.session !== session) {
      stopStream(stream);
      return false;
    }
    session.localStream = stream;
    this.localStream = stream;
    this.onLocalStream(stream);

    try {
      this._createPeerConnection(session);
      this._addLocalTracks(session);
      const offer = await session.pc.createOffer();
      if (session.closed || this.session !== session) return false;
      await session.pc.setLocalDescription(offer);
      if (session.closed || this.session !== session) return false;
      // 先装好未接听计时器，再发 offer：如果 answer 在 offer 的请求返回之前就到达，
      // answer 处理会把它清掉；若等到发送完成才装计时器，会误把已接通的通话挂断。
      session.timeoutTimer = setTimeout(() => {
        session.timeoutTimer = null;
        if (session.closed || this.session !== session || session.phase !== 'outgoing') return;
        this._teardown(session, { sendHangup: true, notice: '对方暂时没有接听' });
      }, RING_TIMEOUT_MS);
      const sendPromise = this._send(session, 'call-offer', { sdp: session.pc.localDescription.toJSON() });
      session.signalReady = true;
      this._flushLocalCandidates(session);
      const sent = await sendPromise;
      if (session.closed || this.session !== session) return false;
      if (!sent) {
        this._teardown(session, { notice: '无法发送通话请求，请检查网络连接' });
        return false;
      }
      return true;
    } catch (err) {
      console.error('[miyu] 发起通话失败：', err && err.message);
      this._teardown(session, { sendHangup: true, notice: '发起通话失败，请重试' });
      return false;
    }
  }

  /** 接听当前来电。 */
  async accept() {
    const session = this.session;
    if (!session || session.direction !== 'in' || session.phase !== 'incoming') return;
    if (!this._canUseMedia()) {
      void this._send(session, 'call-reject', { reason: 'media' });
      this._teardown(session, { sendHangup: false });
      return;
    }
    if (session.incomingTimer) {
      clearTimeout(session.incomingTimer);
      session.incomingTimer = null;
    }
    const offer = session.pendingOffer;
    if (!offer) {
      this._teardown(session, { sendHangup: true, notice: '来电信息不完整' });
      return;
    }
    session.phase = 'connecting';
    this._emit();

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(this._mediaConstraints(session.mediaType));
    } catch (err) {
      if (this.session === session && !session.closed) {
        const reason = mediaErrorMessage(err);
        void this._send(session, 'call-reject', { reason: 'media' });
        this._teardown(session, { sendHangup: false });
        this.onNotice(reason, 'error');
      }
      return;
    }
    if (session.closed || this.session !== session) {
      stopStream(stream);
      return;
    }
    session.localStream = stream;
    this.localStream = stream;
    this.onLocalStream(stream);

    try {
      this._createPeerConnection(session);
      this._addLocalTracks(session);
      await session.pc.setRemoteDescription(offer);
      await this._flushRemoteCandidates(session);
      if (session.closed || this.session !== session) return;
      const answer = await session.pc.createAnswer();
      await session.pc.setLocalDescription(answer);
      if (session.closed || this.session !== session) return;
      const sendPromise = this._send(session, 'call-answer', { sdp: session.pc.localDescription.toJSON() });
      session.signalReady = true;
      this._flushLocalCandidates(session);
      session.connectTimer = setTimeout(() => {
        session.connectTimer = null;
        if (session.closed || this.session !== session) return;
        if (session.phase !== 'active') {
          this._teardown(session, { sendHangup: true, notice: '通话连接超时，可能需要配置 TURN 中继' });
        }
      }, CONNECT_TIMEOUT_MS);
      const sent = await sendPromise;
      if (!sent && !session.closed && this.session === session) {
        this._teardown(session, { sendHangup: false, notice: '无法发送接听响应，请检查网络连接' });
      }
    } catch (err) {
      console.error('[miyu] 接听通话失败：', err && err.message);
      this._teardown(session, { sendHangup: true, notice: '建立通话失败，请重试' });
    }
  }

  /** 拒绝来电（仅 incoming 状态）。 */
  reject() {
    const session = this.session;
    if (!session || session.phase !== 'incoming') return;
    void this._send(session, 'call-reject', {});
    this._teardown(session, { sendHangup: false });
  }

  /** 挂断/取消当前通话。 */
  hangup() {
    const session = this.session;
    if (!session) return;
    if (session.phase === 'incoming') {
      this.reject();
      return;
    }
    this._teardown(session, { sendHangup: true });
  }

  setMuted(muted) {
    const session = this.session;
    if (!session || !session.localStream) return;
    session.muted = Boolean(muted);
    for (const track of session.localStream.getAudioTracks()) track.enabled = !session.muted;
    this._emit();
  }

  toggleMute() {
    const session = this.session;
    if (!session) return;
    this.setMuted(!session.muted);
  }

  setCameraOff(off) {
    const session = this.session;
    if (!session || session.mediaType !== 'video' || !session.localStream) return;
    session.cameraOff = Boolean(off);
    for (const track of session.localStream.getVideoTracks()) track.enabled = !session.cameraOff;
    this._emit();
  }

  toggleCamera() {
    const session = this.session;
    if (!session || session.mediaType !== 'video') return;
    this.setCameraOff(!session.cameraOff);
  }

  /** 房间成员离线时由 app.js 调用。 */
  handlePeerLeft(peerId) {
    const session = this.session;
    if (!session || session.peerId !== peerId) return;
    if (session.phase === 'incoming') {
      this._teardown(session, { sendHangup: false, notice: '对方已离线' });
    } else {
      this._teardown(session, { sendHangup: false, notice: '对方已离线，通话结束' });
    }
  }

  /** 处理来自房间成员的通话信令（已解密、已确认目标是本机）。 */
  handleSignal(from, signal) {
    if (!signal || typeof signal !== 'object') return;
    const { callId, type, media, payload } = signal;
    if (typeof callId !== 'string' || !/^[A-Za-z0-9_-]{12,32}$/.test(callId)) return;
    if (typeof type !== 'string') return;
    const isVideo = media === 'video';
    const pk = payload && typeof payload === 'object' ? payload : {};
    const current = this.session;

    switch (type) {
      case 'call-offer': {
        const sdp = pk.sdp;
        if (!sdp || sdp.type !== 'offer' || typeof sdp.sdp !== 'string') return;
        if (current) {
          if (current.callId === callId) return; // 重复 offer
          // 忙线：直接回 busy，不建立第二个会话
          void this._sendRaw(from, { callId, type: 'call-busy', media: isVideo ? 'video' : 'audio', payload: {} });
          return;
        }
        if (this.session) return;
        const session = this._newSession({
          callId,
          peerId: from,
          mediaType: isVideo ? 'video' : 'audio',
          direction: 'in',
          phase: 'incoming',
          pendingOffer: { type: 'offer', sdp: sdp.sdp },
        });
        this.session = session;
        session.incomingTimer = setTimeout(() => {
          session.incomingTimer = null;
          if (session.closed || this.session !== session) return;
          this._teardown(session, { sendHangup: false });
        }, INCOMING_TIMEOUT_MS);
        this._emit();
        return;
      }
      case 'call-answer': {
        if (!current || current.callId !== callId || current.peerId !== from || current.direction !== 'out') return;
        const sdp = pk.sdp;
        if (!sdp || sdp.type !== 'answer' || typeof sdp.sdp !== 'string') return;
        if (!current.pc) return;
        if (current.pc.signalingState !== 'have-local-offer') return;
        if (current.timeoutTimer) {
          clearTimeout(current.timeoutTimer);
          current.timeoutTimer = null;
        }
        (async () => {
          try {
            await current.pc.setRemoteDescription({ type: 'answer', sdp: sdp.sdp });
            if (current.closed || this.session !== current) return;
            await this._flushRemoteCandidates(current);
            if (current.closed || this.session !== current) return;
            if (current.phase === 'outgoing') {
              current.phase = 'connecting';
              this._emit();
            }
            if (current.phase !== 'active' && !current.connectTimer) {
              current.connectTimer = setTimeout(() => {
                current.connectTimer = null;
                if (current.closed || this.session !== current) return;
                if (current.phase !== 'active') {
                  this._teardown(current, { sendHangup: true, notice: '通话连接超时，可能需要配置 TURN 中继' });
                }
              }, CONNECT_TIMEOUT_MS);
            }
          } catch (err) {
            console.error('[miyu] 处理 answer 失败：', err && err.message);
            if (!current.closed) this._teardown(current, { sendHangup: true, notice: '建立通话失败，请重试' });
          }
        })();
        return;
      }
      case 'call-ice': {
        if (!current || current.callId !== callId || current.peerId !== from) return;
        const candidate = pk.candidate;
        if (!candidate || typeof candidate !== 'object' || typeof candidate.candidate !== 'string') return;
        if (current.pc && current.pc.remoteDescription && current.pc.remoteDescription.type) {
          current.pc.addIceCandidate(candidate).catch(() => {});
        } else {
          current.iceQueue.push(candidate);
        }
        return;
      }
      case 'call-reject': {
        if (!current || current.callId !== callId || current.peerId !== from) return;
        if (current.direction !== 'out') return;
        const reason = pk.reason === 'media' ? '对方无法使用麦克风或摄像头' : '对方已拒绝通话';
        this._teardown(current, { sendHangup: false, notice: reason });
        return;
      }
      case 'call-busy': {
        if (!current || current.callId !== callId || current.peerId !== from || current.direction !== 'out') return;
        this._teardown(current, { sendHangup: false, notice: '对方正在通话中' });
        return;
      }
      case 'call-hangup': {
        if (!current || current.callId !== callId || current.peerId !== from) return;
        if (current.phase === 'incoming') {
          this._teardown(current, { sendHangup: false, notice: '对方已取消通话' });
        } else {
          this._teardown(current, { sendHangup: false, notice: '对方已结束通话' });
        }
        return;
      }
      default:
        return;
    }
  }

  /** 离开房间/关闭页面前清理。 */
  destroy() {
    const session = this.session;
    if (session) this._teardown(session, { sendHangup: true });
  }
}
