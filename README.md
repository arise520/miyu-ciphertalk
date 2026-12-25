# 密语 CipherTalk

> **有些话，只该被听见的人听见。**

一间只属于你们的加密房间：**群聊端到端加密，语音与视频点对点直连**。不用注册、不用手机号，分享一条带钥匙的邀请链接就能加入；房间到期后，服务器上的密文一并删除。

- **网页版**：`http://127.0.0.1:4321`（本机）；公网地址：<https://entwine-boring-compound.ngrok-free.dev/>（当前由 ngrok 提供，见方式 D）
- **Android APK**：[`../miyu-1.0.1.apk`](../miyu-1.0.1.apk)（约 168 KB · 版本 1.0.1 · Android 8.0+ · 包名 `com.dsh.miyu`；WebView 壳，加载上面的公网地址，已加入断线自动重试；源码与说明见 [`../miyu-android/README.md`](../miyu-android/README.md)）
- **版本**：1.0.0（2026-12-25）
- **运行要求**：Node.js 20+，零第三方运行时依赖（`npm install` 都不需要）；Android 端需要系统 Android WebView
- **形态**：可安装的 PWA（Android / iOS 浏览器均可「添加到主屏幕」）+ Android WebView APK，同一套代码也提供 Docker 部署

![落地页（桌面）](preview/landing-desktop.png)

| 三人群聊（桌面） | 三人群聊（手机） |
| --- | --- |
| ![三人群聊桌面](preview/room-desktop.png) | ![三人群聊手机](preview/room-mobile.png) |

| 语音通话（桌面） | 视频通话（手机） | 来电（手机） |
| --- | --- | --- |
| ![语音通话](preview/call-audio-desktop.png) | ![视频通话](preview/call-video-mobile.png) | ![来电](preview/incoming-mobile.png) |

---

## 它是什么

密语是一个**自托管**的私密通讯工具。你（或你的朋友）在任意一台能跑 Node.js 的服务器上启动它，把 HTTPS 地址和邀请链接发给大家，就可以在浏览器里：

- **加密群聊**：一个房间最多 16 人同时在线；消息、昵称、资料与通话信令全部在浏览器内加密，服务器只转发 / 暂存密文。
- **一对一加密通话**：在线成员旁有语音与视频按钮；媒体由 WebRTC 在两端之间直接传输，默认不经过服务器。房间里可以有多人，通话是 1 对 1 的（**不支持多人同时通话**）。
- **分享即加入**：邀请链接里带一把 256 位房间密钥；扫码 / 点链接 → 填昵称 → 进房间，无需账号。
- **到期即焚**：房间可选 24 小时 / 7 天 / 30 天有效期；到期后服务器自动删除房间、密文历史与访问哈希，无法恢复。
- **刷新不断线**：同一标签页刷新页面会自动重新加入当前房间并恢复聊天记录（会话只存在 `sessionStorage`，离开房间或关闭标签页即清除）。
- **PWA**：可安装到手机主屏幕；应用外壳可离线打开，但聊天与通话本身需要联网。

一个房间里的「系统」只有三个角色：

1. **浏览器**：生成/保管房间密钥，加解密消息与信令，采集和播放音视频。
2. **Node 服务**：鉴权、转发密文、暂存最近 200 条聊天密文、维护在线状态与限流。
3. **STUN / TURN（可选）**：只帮助 NAT 后的两端建立连接；TURN 配置后负责中继**已由 WebRTC 加密**的媒体。

### 通话说明（请先读）

- 房间是**群聊房间**，但**通话是 1 对 1 的**。要和几个人通话，分别点他们名字旁边的电话 / 摄像机按钮即可；目前没有多人会议通话。
- 音视频使用 WebRTC 原生加密（**DTLS-SRTP**），信令也经房间密钥端到端加密。
- 同一局域网或双方 NAT 较宽松时，无需任何额外配置即可接通；**跨运营商 / 对称 NAT / 严格防火墙**下，通常需要配置 TURN 中继（`TURN_URL` 等，见下文）。
- 未配置 TURN 时，通话对端可以看到你的公网 IP；配置 TURN 后，直连不通时会自动改用中继转发（媒体仍加密），此时对端看到的是中继地址。即使配置了 TURN，两端能直连时 WebRTC 仍可能优先直连。

---

## 快速开始（本机体验）

```bash
cd miyu
npm start             # 等价于 node server.mjs
# 打开 http://127.0.0.1:4321
```

- 不需要 `npm install`；只要 Node.js 20+。
- 也可以执行 `./start.sh`。
- 本机 `http://127.0.0.1:4321` 属于浏览器认可的「安全上下文」，加密、麦克风、剪贴板和 Service Worker 都可用。
- **只在本机看是没用的**：`127.0.0.1` 只有你自己能访问；要邀请朋友，请继续看下一节。

---

## 真正和朋友用：必须部署到 HTTPS

> **这是最重要的一条。** 浏览器只在 **HTTPS 或 localhost** 下提供 `crypto.subtle` 与 `getUserMedia`。把 `http://192.168.x.x:4321` 这类局域网 HTTP 地址发给朋友，页面会明确提示「当前地址无法启用加密与通话」，麦克风也不会被允许。
>
> 因此请把密语放在一个 **带 HTTPS 的公网地址** 上（域名 + Caddy/Nginx + 证书，或 Cloudflare Tunnel 等）。

### 方式 A：Docker Compose + 反向代理（推荐）

```bash
cd miyu
cp .env.example .env
# 编辑 .env：PUBLIC_URL 可留空（按浏览器当前地址生成邀请）；在反代之后请把 TRUST_PROXY=1；需要 TURN 时再填 TURN_*
docker compose up -d --build
```

默认只把端口发布到 `127.0.0.1:4321`，公网必须通过反向代理访问：

- **Caddy**（最省事，自动 HTTPS）：把 [`deploy/Caddyfile.example`](deploy/Caddyfile.example) 里的域名改成你的，加载后 Caddy 会把 `https://chat.example.com` 反代到 `127.0.0.1:4321`。
- **Nginx**：参考 [`deploy/nginx.conf.example`](deploy/nginx.conf.example)。关键点是 `proxy_buffering off`、`proxy_read_timeout 3600s` 和 `X-Forwarded-Proto`，否则 SSE 实时消息会被缓冲或断开。
- 反向代理与密语在同一台机器时，在 `.env` 里设置 `TRUST_PROXY=1`，这样：
  - 经反代转发的 HTTPS 请求所设置的房间 Cookie 会自动带 `Secure`；
  - 创建/鉴权限流能识别真实客户端 IP（否则所有人会共用反代 IP 的额度）。
- **真实 IP 的取法**：服务端在 `TRUST_PROXY=1` 时取 `X-Forwarded-For` 的**最右侧一项**，也就是紧邻的反向代理追加的地址，避免客户端自带的前缀干扰限流。示例 Nginx 用 `proxy_set_header X-Forwarded-For $remote_addr;` 覆盖该头，示例 Caddy 也显式覆盖；如果你前面还有 CDN 或多层代理，请用 Nginx `real_ip` / Caddy `trusted_proxies` 等机制让最后一跳把真实客户端 IP 写到最右侧，并确保外部无法伪造这一项。同理，不要在直连 Node 端口时设置 `TRUST_PROXY=1`。

### 方式 B：直接跑 Node.js + systemd

```bash
# 1. 把 miyu/ 放到比如 /opt/miyu，创建低权限用户并准备数据目录
sudo useradd --system --home /opt/miyu --shell /usr/sbin/nologin miyu
sudo chown -R miyu:miyu /opt/miyu
sudo -u miyu bash -c 'cd /opt/miyu && PUBLIC_URL=https://chat.example.com TRUST_PROXY=1 node server.mjs'
```

长期运行可使用 [`deploy/miyu.service.example`](deploy/miyu.service.example)，再用 Caddy / Nginx 反代到 `127.0.0.1:4321`。建议设置 `HOST=127.0.0.1`，让 Node 只监听回环地址。

### 方式 C：临时公网预览

如果暂时没有服务器，可以用任意 HTTPS 隧道把本机 4321 端口映射到公网（例如 `cloudflared tunnel --url http://127.0.0.1:4321`）。隧道域名本身即是 HTTPS，可以直接体验；但**隧道地址是临时的、进程关掉就失效**，不适合长期给朋友使用，也不要在上面放长期房间。

### 方式 D：ngrok 免费开发域名（无需服务器 / 域名；本机当前采用）

ngrok 免费版会为每个账号**自动分配一个固定的开发域名**（形如 `your-name.ngrok-free.dev`），重启 ngrok agent 后域名不变；不用购买域名，也不用开放服务器端口。参考 [ngrok Free Plan Limits](https://ngrok.com/docs/pricing-limits/free-plan-limits)。

1. 在 <https://dashboard.ngrok.com/signup> 注册免费账号（不需要信用卡）。
2. 打开 <https://dashboard.ngrok.com/get-started/your-authtoken> 复制 Authtoken，配置到本机（**不要把 token 提交到仓库**）：
   ```bash
   ngrok config add-authtoken <TOKEN>
   ```
3. 让密语知道自己的公网地址，再启动 ngrok（`ngrok http 4321` 会自动使用账号的免费开发域名）：
   ```bash
   PUBLIC_URL=https://<你的开发域名>.ngrok-free.dev node server.mjs
   ngrok http 4321
   ```
   实际地址可从 ngrok 输出或本机 `http://127.0.0.1:4040/api/tunnels` 查看。
4. 免费版限制：每月 1 GB 数据、20,000 次 HTTP 请求、1 个开发域名；浏览器首次访问会出现 ngrok 提示页，点击 **Visit Site** 后该浏览器 7 天内不再提示。链接依赖本机的密语服务与 ngrok agent 持续运行；手机 / DSH 关闭后会暂时中断，重新启动二者即可恢复（域名不变）。
5. 流量经过 ngrok 的入口转发：ngrok 能看到连接元数据（IP、URL、请求头等），但聊天与信令仍是密文，房间密钥在邀请链接的 `#` 片段里、不会发给 ngrok；WebRTC 通话媒体建立后是点对点直连。

### 关于 `PUBLIC_URL`

- 邀请链接用 `PUBLIC_URL`（若为空则用访问者当前地址）生成。
- 如果你通过正规域名 / 反代访问，`PUBLIC_URL` 可以留空；如果经 CDN、隧道或特殊 Host 转发，建议显式设置成朋友实际打开的 `https://...` 地址，否则复制出的邀请链接可能指向内部地址。
- 应用按「站点根路径」部署设计（`/`、`/api/...`、`/sw.js`）。如需整个应用挂在子路径下，除了设置 `PUBLIC_URL=https://example.com/chat/`，还要在反代层改写资源与 API 路径；默认不建议这样做。

### 手机安装成 App（PWA）

在 HTTPS 地址下：

- **Android / Chrome / Edge**：浏览器菜单 →「添加到主屏幕」或「安装应用」。
- **iOS / Safari**：分享 →「添加到主屏幕」。
- 安装后以独立窗口运行，图标与启动画面来自 `public/manifest.webmanifest` 与 `public/icons/`。
- Service Worker 只缓存应用外壳（HTML/CSS/JS/图标），**不缓存任何 `/api` 响应**；聊天记录需要联网才能读取。

### Android APK

如果主要在 Android 手机上用，可以直接安装 [`../miyu-1.0.1.apk`](../miyu-1.0.1.apk)（约 168 KB · 版本 1.0.1 · 最低 Android 8.0 · 包名 `com.dsh.miyu`）：

- 桌面出现「密语」图标，点开直接进入公网版密语；**不内嵌服务器**，功能与网页版完全一致，网页更新后自动生效。
- App 使用自定义 User-Agent，按 ngrok 非浏览器客户端的规则跳过免费版的一次性 **Visit Site** 提示页；朋友用普通浏览器打开邀请链接仍会看到一次提示，点一下即可。
- 首次发起 / 接听通话时，系统会请求麦克风 / 相机权限；App 只信任固定 HTTPS 来源的媒体请求，并会拒绝 MIDI、受保护媒体等其它资源。
- 返回键交给网页处理（先关弹窗 → 加入页回首页 → 房间内打开离开确认）；聊天里的外链用系统浏览器打开；加载失败显示错误页，**每 5 秒自动重试**，也可手动点重试。
- 如果公网地址变更，需要修改 `miyu-android/app/src/main/java/com/dsh/miyu/MainActivity.java` 里的 `APP_URL` / `APP_HOST` 后重新打包。
- 构建、权限、签名、Robolectric 测试与「未在真机实测」等细节见 [`../miyu-android/README.md`](../miyu-android/README.md)。

---

## 使用说明

### 创建房间

1. 打开首页，在「创建房间」里填昵称、可选的房间名称，选择有效期（24 小时 / 7 天 / 30 天）。
2. 点「创建加密房间」：浏览器生成房间号与 256 位密钥，房间密钥**不会发送给服务器**。
3. 进入房间后点「邀请朋友进入房间」：
   - 复制邀请链接（链接 `#` 后是房间密钥）；
   - 显示二维码，朋友用手机扫码即可；
   - 支持系统分享的浏览器（多数手机浏览器）会出现「分享」按钮；
   - 同时显示「房间安全码」，可当面或另行核对。
4. 把链接只发给信任的人。**链接就是钥匙**：拿到链接的人都可以进入房间、读取全部历史密文。

### 加入房间

- 点开邀请链接 → 看到房间名与安全码 → 填昵称 →「进入加密房间」。
- 或在首页「加入房间」页签粘贴完整邀请链接；只接受当前站点（同源）的链接。
- 如果昵称已在本机保存，会自动预填。

### 聊天

- 输入消息，`Enter` 发送，`Shift + Enter` 换行；手机端点发送按钮。
- 自己的消息是靠右的薄荷色气泡；别人的消息带首字头像与昵称。
- 支持链接自动识别（`http/https` 会变成新标签页打开的外链，带 `noopener noreferrer`）；HTML 一律按纯文本显示。
- 发送失败会显示「发送失败 · 点击重试」；连接中断时输入框禁用并显示重连状态。
- 历史消息只保留最近 200 条（`HISTORY_LIMIT`）。

### 通话

- 在桌面端侧栏的成员列表中，或手机端顶部的成员条中，点击某个成员的**电话**（语音）或**摄像机**（视频）图标。
- 对方会看到来电弹窗（并播放提示音，前提是浏览器允许音频播放）；可接听或拒绝。
- 接通后：
  - **语音通话**：中央头像 + 波形 + 计时；
  - **视频通话**：远端画面 + 右下角本地画中画；可开关摄像头、静音、挂断；
  - 通话中其他人再打给你，会自动回「忙线」而不会打断当前通话；主叫在对方接听前挂断，对方会看到「对方已取消通话」。
- 通话界面上的「端到端加密」表示信令受房间密钥保护，媒体由 WebRTC DTLS-SRTP 加密；通话**不录音、不落盘**。
- 对端离线或长时间断线会结束通话。

### 刷新、离开与到期

- **刷新页面**：同一标签页会自动重新加入当前房间并恢复历史；自己的旧消息仍然靠右（本机按房间保存了一个匿名 `authorId`）。
- **离开房间**：桌面侧栏或手机左上角返回按钮 → 确认离开 → 断开并清除本机会话；房间里的密文仍保留到有效期结束，想再进需要重新打开邀请链接。
- **到期**：服务端会向在线成员推送 `expired` 并关闭房间；客户端也会在本地倒计时归零时自动退出。到期后房间从内存与磁盘删除。
- 服务停机期间到期的房间，会在下次启动时立即从磁盘清除。

### 安全说明与安全码

- 页面内「安全说明」弹窗解释了加密边界、服务器能看到的元数据；房间内会显示当前安全码。
- **安全码**是由房间密钥派生的 80 位指纹（5 组 4 位十六进制）。它用于确认「你们进的是同一个密钥的房间」，**不是**每个用户的身份指纹；它不防止房间内成员伪造昵称。
- 如果担心邀请链接被替换，请通过另一个可信渠道核对安全码。

---

## 安全模型与边界

### 加密做了什么

| 项目 | 做法 |
| --- | --- |
| 房间密钥 | 浏览器用 `crypto.getRandomValues` 生成 32 字节；只出现在邀请链接 `#` 片段与当前页面的 `sessionStorage` 中，**不发送给服务器** |
| 访问凭证 | `authToken = HMAC-SHA-256(房间密钥, "ciphertalk/v1/auth|房间号")`；服务器只保存 `SHA-256(authToken)`，通过 `HttpOnly; SameSite=Strict` Cookie 鉴权 |
| 内容加密 | `encKey = HKDF-SHA-256(房间密钥, salt=房间号, info="ciphertalk/v1/room-key")`；AES-256-GCM，96 位随机 IV，128 位认证标签；每次加密使用新 IV |
| 绑定上下文 | AAD = `ciphertalk/v1|房间号|发送者 peerId`；换发送者、换房间、篡改 IV/密文都会导致解密失败 |
| 消息范围 | 聊天文本、昵称 / 资料、通话信令（SDP、ICE 候选）、资料请求都是同一种加密信封；服务器只看到 `{iv, ct}` 与投递元数据 |
| 通话媒体 | WebRTC 原生 DTLS-SRTP，点对点传输；服务器不接触媒体流 |
| 密码学实现 | 浏览器原生 Web Crypto；客户端代码见 [`public/crypto.js`](public/crypto.js)（同时有 Node 单元测试覆盖） |
| 口令/密钥派生 | 不用人类密码，房间密钥本身是 256 位随机数，因此不存在弱口令问题 |

### 服务器能看到 / 不能看到

**能看到**：

- 房间编号与创建 / 到期时间、房间是否存在；
- 在线成员数量与匿名 `peerId`、连接 / 断开时间、IP 地址（HTTP 层；服务端自身不写访问日志，但反向代理、托管商、CDN 可能记录）；
- 每个加密信封的大小、时间、发送者匿名 ID；
- 一条信封是「需要暂存的聊天」还是「只转发的临时信封（资料 / 通话信令）」——服务器需要据此决定是否写入历史；
- 访问凭证的 SHA-256 哈希；`rooms.json` 中保存的密文历史与元数据。

**看不到**：

- 消息与昵称的明文、通话内容、房间密钥；
- 临时信封的具体类型（资料、通话信令或资料请求）与内容；
- 聊天与通话的语音 / 视频数据。

> 关于访问 token：为了鉴权，服务器当然会在创建 / 鉴权请求体以及之后每个请求的 Cookie 中接收到 `authToken`（它是房间的 bearer 凭证）；服务器只在内存中比对它的 SHA-256，并在 `rooms.json` 里只保存哈希，不写日志。`rooms.json` 或日志泄露不会直接给出 token / 房间密钥。

### 明确的边界（请如实理解）

1. **房间内共用一把密钥**：拿到邀请链接的人能加入并读取房间全部历史；没有管理员踢人 / 撤销链接的功能，链接泄露只能等房间到期或不再使用该房间。
2. **没有前向保密（PFS）**：房间密钥不变；若密钥或邀请链接泄露，之前截获的密文历史在房间到期前都可能被解密。若需要抗密钥泄露的前向保密，需要额外的双棘轮协议，本版本不包含。
3. **房间成员彼此信任**：成员都持有房间密钥，因此在密文层面可以读取房间全部内容、伪造任意 payload（包括别人的昵称或消息密文里的 `aid` 作者标识），也可以从通话信令中看到 IP/ICE 信息。房间内没有不可伪造的用户身份。服务端额外加了两道只防普通客户端冒用的门槛——每个 SSE 连接的 `peerKey` 防止顶掉别人的在线连接，每个连接独立签发的 `sendToken` 防止直接以别人的 `X-Peer-Id` 调用发送接口——但这两者不构成成员级身份认证，也无法阻止恶意成员用自己的连接伪造昵称或作者标识。
4. **没有每用户身份密钥**：安全码只标识房间，不证明某个昵称对应某个现实身份；请只邀请你信任的人，必要时通过别的渠道核对。
5. **对端可能看到你的 IP**：未配置 TURN 时这是 WebRTC 点对点连接的固有属性；配置 TURN 后，走中继的通话不会向对端暴露你的公网 IP，但直连仍可能被选中，且 TURN 运营者会看到流量元数据（媒体仍加密）。
6. **服务器可控制可用性与元数据**：服务器可以丢弃、延迟、重排信封，修改信封的时间戳，也可以拒绝服务；这些不破坏密文机密性，但会影响完整性/可用性。
7. **浏览器端加密的固有限制**：你必须信任服务器下发的前端代码没有被篡改（或被入侵的 CDN 注入）。要获得更强的保证，请自行托管，或对代码做独立审计 / 固定哈希。
8. **不防设备失陷**：浏览器扩展、恶意软件、未锁屏的手机、截图都可以绕过任何端到端加密。
9. **元数据也会留存**：`rooms.json` 会保存密文、房间号、到期时间、访问哈希、发送者匿名 ID、大小与时间；到期后删除。反向代理日志可能另有留存。
10. **没有离线消息 / 推送**：在线才实时收到；重连 / 新加入时由服务器重放最近 200 条密文历史。历史只在房间有效期内存在。
11. **通话是浏览器原生 WebRTC 媒体加密**：它保护媒体在传输中的机密性 / 完整性；不是应用层自定义加密，安全性依赖浏览器 WebRTC 实现与 DTLS-SRTP。浏览器自带的 WebRTC 泄漏防护、硬件与系统安全不在本项目控制内。
12. **单实例、JSON 存储**：没有数据库、没有多节点同步、没有集群限流；`data/rooms.json` 原子写入但只适合单进程。多实例需要外置存储 / 共享状态层。

> 一句话：密语适合「几个互相信任的人，用一个自托管的私密房间聊敏感但不至于危及生命的话题」；它不是 Signal / Matrix 级别的身份体系，也不是抗胁迫工具。

---

## 实现说明

### 目录结构

```text
miyu/
├── server.mjs                 # 零依赖 Node 服务：静态资源、房间、SSE、密文历史、限流
├── package.json               # 无运行时依赖，脚本见下
├── start.sh
├── public/
│   ├── index.html             # 单页应用（落地、加入、房间、弹窗、通话界面）
│   ├── styles.css             # 深墨绿主题，响应式 + 无障碍基础
│   ├── app.js                 # 浏览器主程序：房间/SSE/加密消息/UI/成员/邀请二维码
│   ├── crypto.js              # Web Crypto 与邀请链接工具（浏览器 + Node 共用）
│   ├── call.js                # 一对一 WebRTC 通话状态机
│   ├── sw.js                  # Service Worker（仅缓存应用外壳）
│   ├── manifest.webmanifest
│   ├── vendor/qrcode.mjs      # qrcode-generator 2.0.4（MIT，原样引入）
│   └── icons/                 # 手写 SVG 图标与 PNG（由 SVG 渲染）
├── tests/
│   ├── crypto.mjs             # 16 项密码学 / 邀请链接测试
│   ├── smoke.mjs              # 21 项服务端 API / SSE / 持久化 / 限流测试
│   └── e2e.mjs                # 15 步 Playwright 多端真实流程测试
├── preview/                   # 真实浏览器截图 + verification-e2e.json
├── deploy/                    # Caddy / Nginx / systemd 示例
├── Dockerfile / docker-compose.yml / .env.example
├── data/                      # 运行时 rooms.json（不入库、不随包分发）
├── LICENSE                    # MIT
└── THIRD_PARTY_NOTICES.md
```

### 房间密钥派生

```text
roomId      = base64url(12 随机字节)                      // 16 字符，128 位
roomSecret  = base64url(32 随机字节)                      // 43 字符，256 位，只在 # 片段
authToken   = base64url(HMAC-SHA-256(roomSecret, "ciphertalk/v1/auth|" + roomId))
authHash    = base64url(SHA-256(authToken))               // 服务器只保存这个
encKey      = HKDF-SHA-256(roomSecret, salt=roomId, info="ciphertalk/v1/room-key")  // AES-256-GCM
safetyCode  = 5 组 4 位大写十六进制（80 位，来自 info="ciphertalk/v1/safety-number"）
AAD         = "ciphertalk/v1|" + roomId + "|" + fromPeerId
envelope    = { iv: base64url(12 随机字节), ct: base64url(AES-GCM 密文+tag) }
```

信封内的明文 JSON（`v: 1`）：

```jsonc
// 聊天（持久化）
{ "v": 1, "kind": "chat", "mid": "...", "aid": "...", "nick": "林夏", "text": "..." }
// 资料（临时）
{ "v": 1, "kind": "profile", "peerId": "...", "aid": "...", "nick": "阿澈" }
// 资料请求（临时）
{ "v": 1, "kind": "profile-request", "to": "目标 peerId" }
// 通话信令（临时；信令里的 to 与信令类型由接收端校验）
{ "v": 1, "kind": "signal", "to": "...", "callId": "...", "type": "call-offer|call-answer|call-ice|call-reject|call-busy|call-hangup", "media": "audio|video", "payload": { } }
```

- `mid` 是客户端生成的消息 ID，用于去重与回执；`aid` 是本机按房间保存的匿名作者 ID，用于重连后认出自己的旧消息。它们都在密文里，服务器不可见。
- 资料交换、通话信令与资料请求以 `ephemeral: true` 发送：实时广播但不写入历史。聊天以 `ephemeral: false` 发送并进入最近 200 条历史。
- **服务器可区分持久化与临时信封**（响应 / 存储里体现为 `ephemeral` 标记），但看不到临时信封的具体类型与内容。

### SSE 与投递

- `GET /api/rooms/:id/stream?peer=<peerId>&pt=<peerKey>`：`text/event-stream`，由 `HttpOnly` Cookie 鉴权。
  - `peerKey` 是客户端为本次连接生成的 24–64 字符随机密钥（浏览器端为 32 字符）；服务器只保存它的 SHA-256。
  - 新 `peerId` 必须带合法 `peerKey`；已存在的 `peerId` 只有提供匹配的 `peerKey` 才允许重连 / 替换旧流，否则收到 `room: peer_conflict` 而不影响原连接。它相当于「这个在线身份归本连接所有」的凭证，防止其他房间成员用别人可见的 `peerId` 顶掉其连接。
  - 该密钥位于 EventSource 的查询串中（浏览器 EventSource 无法自定义请求头）。请确保反向代理不记录查询串；服务端自身不记录 URL。
- 服务端事件：
  - `welcome`：`{ peers, history, expiresAt, now, historyLimit, maxPeers, sendToken }`；
  - `presence`：`{ type: "join" | "leave", peer }`；
  - `event`：`{ id, from, ts, data: {iv, ct}, ephemeral? }`（与 `/send` 响应同一条）；
  - `room`：`{ type: "expired" | "full" | "unauthorized" | "bad-request" | "peer_conflict" }`（SSE 无法返回 HTTP 错误体，所以用事件通知后关闭）。
- 心跳为每 15 秒的 SSE 注释（`:` 开头），浏览器以 `retry: 2000` 自动重连。
- **发送令牌**：每个 SSE 连接由服务端另签发 32 字符随机 `sendToken`；`POST /api/rooms/:id/send` 必须同时带 Cookie、`X-CipherTalk: 1`、`X-Peer-Id` 与匹配的 `X-Peer-Token`。由于房间 Cookie 对全体成员相同，这防止普通客户端直接拿别人的 `peerId` 调发送接口；重连会更换发送令牌。如上所述，它挡不住持有房间密钥的恶意成员用自己的连接伪造内容。
- 短暂断线有 5 秒宽限期（`LEAVE_GRACE_MS`，测试里会调小）：宽限期内同一 `peerId` + `peerKey` 重连不广播 `leave/join`，避免通话被误结束。
- 客户端所有 SSE 事件进入每房间串行队列（`taskChain`）后再解密处理，保证 offer/ICE 等信令按顺序生效；历史解密与实时事件不会乱序。

### 通话状态机（`public/call.js`）

- 状态：`idle → incoming → connecting → active`，或 `idle → outgoing → connecting → active`。
- 信令：`call-offer` / `call-answer` / `call-ice` / `call-reject` / `call-busy` / `call-hangup`，全部走房间密文、`ephemeral: true` 广播，目标成员才处理。
- 媒体：`getUserMedia({audio: true, video: ...})`；`RTCPeerConnection` 使用 `/api/rooms/:id/ice` 返回的 `iceServers`（STUN/TURN）。
- 健壮性：
  - 每个通话会话的发送链串行化（offer/answer 总在 ICE 候选之前发出）；
  - 先到的远端 ICE 候选排队，设置 remoteDescription 后再加入；
  - 未接听 60 秒超时并挂断；接听后 28 秒未连通会超时并提示可能需要 TURN；
  - 连接 `disconnected` 给 8 秒恢复窗口，仍失败则挂断；`failed` 立即结束并提示；
  - 忙线自动回复；主叫取消、被叫拒绝、对端离线都有明确提示；
  - 一轮通话结束会清理所有轨道、RTCPeerConnection、计时器与视频 `srcObject`，避免麦克风/摄像头泄漏。
- 通话界面：来电卡片、通话中界面（语音头像脉冲 / 视频远端 + 画中画）、静音、摄像头开关、挂断、计时与状态；桌面端为居中大卡片，手机端全屏。刷新或离开房间时会清理通话。

### 刷新自动恢复

- 进入房间时把 `{roomId, secret, name, nickname}` 写入 `sessionStorage`（当前标签页会话），同时清空地址栏的 `#` 片段（避免密钥长期停在地址栏）。
- 刷新同一标签页：没有 `#` 链接时，前端读取 `sessionStorage`，重新派生密钥并向 `/auth` 校验，然后自动回到房间；历史、昵称、自己的消息对齐与成员名单都会恢复。
- 主动点「离开房间」、房间到期或被动下线时会清除该会话；关闭标签页后 `sessionStorage` 由浏览器自动丢弃。
- 直接打开一条新的邀请链接时，优先显示加入确认页，不会自动进入旧房间。

### HTTP API

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/health` | 无 | 存活检查、版本 |
| `GET` | `/api/config` | 无 | 房间上限、消息长度、有效期选项、历史上限、`publicUrl`（**不含** TURN 凭证） |
| `POST` | `/api/rooms` | 无 | 创建房间：`{roomId, authHash, authToken, ttlHours?}`；校验 `SHA-256(authToken) == authHash`；设置房间 Cookie |
| `POST` | `/api/rooms/:id/auth` | 无 | 用 `authToken` 换取房间 Cookie；房间不存在 / 过期返回 410 |
| `GET` | `/api/rooms/:id/stream?peer=&pt=` | 房间 Cookie + 连接级 `peerKey` | SSE 流（welcome/presence/event/room）；已有 `peerId` 必须提供匹配的 `peerKey` |
| `POST` | `/api/rooms/:id/send` | Cookie + 发送令牌 + `X-CipherTalk: 1` | 投递 `{data:{iv,ct}, ephemeral?}`；返回 `{ok,id,ts,ephemeral}` |
| `GET` | `/api/rooms/:id/ice` | 房间 Cookie | 返回 `{iceServers}`（STUN/TURN），仅已鉴权成员可取 |

- 所有 API 响应 `Cache-Control: no-store`，不启用 CORS，不返回 `Access-Control-Allow-*`。
- `POST` 请求体为 JSON；创建 / 鉴权限制 4 KB，发送根据 `MAX_ENVELOPE_BYTES` 动态限制。
- 静态资源只允许 `public/` 下的普通文件，禁止隐藏文件、目录列表与路径穿越。
- 响应头包含严格 CSP（`default-src 'self'`、无内联脚本、`frame-ancestors 'none'` 等）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`、`X-Frame-Options: DENY`、`Permissions-Policy`（摄像头 / 麦克风仅允许同源）和 `Cross-Origin-*` 头。

### 数据持久化

- 运行数据默认在 `data/rooms.json`（可用 `DATA_DIR` 修改），文件权限 `0600`，先写临时文件再 `rename` 原子替换，写入防抖 250 ms。
- 只保存：`{ id, authHash, createdAt, expiresAt, events: [{id, from, ts, data:{iv,ct}}] }`。**不保存**房间密钥、访问 token 明文、明文消息、昵称、SDP/ICE 或任何通话媒体。
- 历史只保留房间内最近 200 条持久化聊天；临时信封从不落盘。
- 启动时清理过期 / 畸形 / 越界记录并回写；`rooms.json` 损坏时会备份为 `rooms.json.corrupt-<时间戳>` 后以空数据启动，不会阻塞服务。
- 到期清理每 15 秒执行一次（`CLEANUP_INTERVAL_MS`），并在每次创建 / 鉴权 / 发送时做惰性检查。

### 配置项

所有配置都通过环境变量（见 [`.env.example`](.env.example)）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `4321` | 监听端口（`0` 可用于测试） |
| `HOST` | `0.0.0.0` | 监听地址；配反代时建议 `127.0.0.1` |
| `DATA_DIR` | `./data` | `rooms.json` 所在目录 |
| `PUBLIC_URL` | 空 | 生成邀请链接的公网基地址；留空用浏览器当前地址。**不影响** Cookie 的 `Secure` 判断（后者只看连接 / `X-Forwarded-Proto`） |
| `TRUST_PROXY` | `0` | 设为 `1` 才信任 `X-Forwarded-For`（取最右侧一项）/ `X-Forwarded-Proto`（必须在可信反代之后） |
| `STUN_URLS` | `stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302` | 逗号分隔；留空禁用 STUN |
| `TURN_URL` / `TURN_URLS` | 空 | TURN 地址，逗号分隔；示例见 `.env.example` |
| `TURN_USERNAME` / `TURN_CREDENTIAL` | 空 | TURN 静态凭证 |
| `ICE_SERVERS_JSON` | 空 | 直接提供 `RTCIceServer[]` JSON，覆盖上面的 STUN/TURN 变量 |
| `LEAVE_GRACE_MS` | `5000` | 断线重连宽限期 |
| `CLEANUP_INTERVAL_MS` | `15000` | 到期房间清理周期 |
| `PING_INTERVAL_MS` | `15000` | SSE 心跳间隔 |
| `MAX_PEERS` | `16` | 单房间同时在线成员上限（2–64） |
| `MAX_ROOMS` | `2000` | 房间总数上限 |
| `HISTORY_LIMIT` | `200` | 每个房间保留的聊天密文条数（10–500） |
| `MAX_ENVELOPE_BYTES` | `32768` | 单个密文信封上限 |
| `MIN_TTL_HOURS` / `MAX_TTL_HOURS` | `1` / `720` | 房间有效期允许范围（界面提供 24 / 168 / 720 小时三档，按范围过滤） |
| `DEFAULT_TTL_HOURS` | `168` | 客户端未传 `ttlHours` 时的默认值 |
| `CREATE_LIMIT_PER_HOUR` | `60` | 每 IP 每小时创建房间数 |
| `AUTH_LIMIT_PER_MINUTE` | `120` | 每 IP + 房间每分钟鉴权尝试数 |
| `SEND_BURST` / `SEND_RATE` | `80` / `5` | 每成员发送令牌桶容量（burst）与每秒补充速率（每秒）；用于同时覆盖聊天与 ICE 信令的突发 |

> `TRUST_PROXY=1` 时，任何能直连 Node 端口的客户端都可以伪造 `X-Forwarded-For` 来绕过 IP 限流；请确保 Node 只监听回环 / 仅反代可达。Docker Compose 示例默认绑定 `127.0.0.1`。

### 限流与资源保护

- 创建房间：每 IP 每小时 60 次（`CREATE_LIMIT_PER_HOUR`）。
- 鉴权：每 IP + 房间每分钟 120 次（`AUTH_LIMIT_PER_MINUTE`）。
- 发送：每 **peer 连接**令牌桶，容量 80、5/秒补充；用于同时覆盖聊天与 ICE 信令的突发。它限制的是连接而不是现实中的某个人——房间成员理论上可以断开后用新 `peerId` 重连获得新的桶；这是「成员互信」模型的延伸，若要开放给不完全信任的人群，请缩短房间有效期或限制邀请范围。
- 单房间最多 16 个在线连接；单房间历史最多 200 条；信封最大 32 KB；请求体有上限；HTTP 头 / 请求超时已收紧。
- 达到上限时返回 `429` 与 `Retry-After`，或 SSE `room` 事件（`full`）。
- 真实客户端 IP 的取法见上文「真实 IP 的取法」；`TRUST_PROXY=1` 时若反代没有正确覆盖 / 追加 `X-Forwarded-For`，限流可被伪造前缀绕过。

### TURN 配置（跨网络通话）

1. **自建 coturn**（推荐给愿意折腾的人）：在公网服务器上运行 coturn，开放 3478/UDP+TCP 与 5349/TLS（或 turn 的 TLS 端口），并配置防火墙；在 `.env` 中填写 `TURN_URL`、`TURN_USERNAME`、`TURN_CREDENTIAL`。如果使用 coturn 的 `static-auth-secret` 时变凭证，可借助外部脚本签发短期凭证，再通过 `ICE_SERVERS_JSON` 或环境变量注入。
2. **托管 TURN**：Metered、Twilio 等提供 TURN 凭证；填写同样的三个变量。
3. **注意**：配置的 TURN 用户名 / 密码会通过已鉴权的 `/api/rooms/:id/ice` 发给每个房间成员；任何进入房间的人都拿得到，因此请使用专用的、可轮换的 TURN 凭证，并按流量额度设限。不要把长期 AWS / 云账号密钥放进去。
4. 默认 STUN（Cloudflare / Google）在部分网络（包括中国大陆）可能不可达。STUN 不可达时：
   - 同一局域网通常仍可借助 host candidate 接通；
   - 跨 NAT 的互联网通话往往需要 TURN，否则可能停在「正在建立加密连接…」，28 秒后超时提示。
5. 如果 `TURN_URL` 是 `turn:` 明文 TCP/UDP，在浏览器中仍可用；`turns:` 需要 TURN 服务器有受信任 TLS 证书。

### 浏览器支持与已知限制

- 目标为当前主流现代浏览器：Chrome / Edge / Firefox / Safari（含移动版）。**自动化实测仅在 Chromium（Playwright 无头）完成**；Firefox、Safari、iOS 主屏模式与真实 Android WebView 未逐项实测，使用前请自行验证。
- 仅支持文字消息；不支持图片 / 文件 / 语音消息 / 贴纸 / 消息编辑或撤回。
- 仅支持一对一通话；不支持多人会议、屏幕共享、通话录制、通话中邀请第三人。
- 没有离线推送 / 系统通知；页面在后台或关闭时不会提示新消息或来电（来电弹窗与提示音只在页面打开时生效）。
- 没有账号、好友列表、私聊（除房间群聊外）、踢人、撤销链接或房间所有者转让；唯一的管理手段是有效期。
- 没有端到端加密的图片 / 文件；没有每用户身份密钥；没有前向保密。
- 单进程 JSON 存储，不支持多实例横向扩展。
- 没有内置 TLS；必须由 Caddy / Nginx / 隧道等提供 HTTPS。
- 测试环境没有 Docker，因此 `Dockerfile` / `docker-compose.yml` 是**未经实际构建验证**的部署辅助文件；如遇问题请直接使用 `node server.mjs` + 反代。
- 真实运营商 NAT、TURN 中继与真机麦克风 / 摄像头未在测试环境验证；E2E 使用的是 Chromium 假媒体设备。
- 邀请链接在 `#` 片段里携带密钥，会留在浏览器历史 / 剪贴板中；这是「无账号、分享即加入」方案的取舍。离开房间时会清掉地址栏 `#`，进入房间时也会清掉并改为保存在 `sessionStorage`。

---

## 测试与验证

```bash
npm test            # 密码学 16 项 + 服务端 API / SSE 21 项（约 15 秒）
npm run test:crypto # 仅密码学
npm run test:api    # 仅服务端
npm run test:e2e    # Playwright 真实浏览器多端流程（约 50–60 秒）
npm run test:all    # 以上全部
```

- `npm test` 只需要 Node.js 20+，零依赖。
- `npm run test:e2e` 需要 Playwright 与 Chromium（开发依赖，不在运行时依赖中）。脚本会优先从 `/usr/local/lib/node_modules/playwright/index.mjs` 加载；其他环境请安装 Playwright 或用 `PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs` 指定。测试会自动启动 / 关闭自己的临时服务端（随机端口与临时数据目录），并使用假麦克风 / 摄像头。
- E2E 会生成 `preview/verification-e2e.json` 与全套截图。

### 本次实测结果（2026-12-25，Node 24.19 / Chromium headless）

| 套件 | 结果 | 覆盖重点 |
| --- | --- | --- |
| `tests/crypto.mjs` | **16 / 16 通过** | base64url、密钥派生、AES-256-GCM 往返、AAD 绑定（换发送者 / 换房间 / 篡改 IV / 篡改密文均失败）、随机 IV、畸形信封、邀请链接构建与解析、子路径、昵称 / 房间名规范化、认证哈希与 Node 原生 crypto 一致 |
| `tests/smoke.mjs` | **21 / 21 通过** | 健康检查与安全响应头、路径穿越与隐藏文件、方法与 CSRF / CORS、创建与鉴权（HttpOnly / SameSite=Strict / Secure）、ICE 鉴权、SSE 欢迎 / 在线 / 重连替换、**在线连接 `peerKey` 防顶替**、未授权与伪造发送者、实时加密广播与服务器零明文、临时信封不落盘、新成员历史重放、信封大小限制、断线宽限期与旧令牌失效、重连历史、到期清理与 410、重启持久化与 0600 权限、损坏文件恢复、停机期间到期清理、**伪造 X-Forwarded-For 前缀不能绕过限流**、创建 / 鉴权 / 满员 / 发送限流、日志无密钥与明文 |
| `tests/e2e.mjs` | **15 / 15 步通过** | 落地页与安全说明、无效 / 跨站邀请、创建房间、邀请弹窗 + 二维码 + 真实剪贴板复制、两个手机成员加入、三端群聊一致、HTML 纯文本与 URL 链接化、换行与回执、刷新自动恢复、自己的旧消息靠右、拒绝 / 取消 / 忙线 / 语音静音 / 视频与摄像头切换 / 挂断、离开房间与人数同步、Android WebView 返回键钩子、Service Worker 只缓存外壳且不含 `/api`、全程无页面错误或控制台错误 |

验证记录与截图在 [`preview/`](preview/)：

- [`verification-e2e.json`](preview/verification-e2e.json)：每个步骤的结果、耗时、视口、截图清单与安全断言。
- Android 原生壳另有 8 项 Robolectric 单元测试，详见 [`../miyu-android/README.md`](../miyu-android/README.md)。
- 截图：`landing-desktop.png`、`landing-mobile.png`、`join-mobile.png`、`invite-desktop.png`、`room-desktop.png`、`room-mobile.png`、`security-desktop.png`、`incoming-mobile.png`、`call-audio-desktop.png`、`call-audio-mobile.png`、`call-video-desktop.png`、`call-video-mobile.png`、`room-desktop-rejoined.png`。

**尚未验证的范围**（请勿当作已保证）：

- 真实 Android / iOS 手机上的麦克风、摄像头、屏幕旋转、系统分享、PWA 安装与主屏模式；
- 真实互联网 NAT 穿透、TURN 中继与弱网 / 移动网络切换；
- Firefox / Safari（含 iOS WebKit）兼容性；
- Docker 构建与 Compose 运行（当前环境没有 Docker）；
- 多实例部署与大量并发。

### 手工冒烟（最短路径）

1. `npm start`，开两个浏览器窗口（或一个普通 + 一个无痕窗口）打开 `http://127.0.0.1:4321`。
2. A 创建房间 → 邀请弹窗复制链接；B 粘贴链接加入。
3. 互发消息；A 点 B 成员条旁的语音按钮 → B 接听 → 看到计时并与对方通话；点摄像头按钮可切视频。
4. A 刷新页面：应自动回到房间并恢复消息（自己的消息仍靠右）。
5. A 点「离开房间」：回到首页并清掉会话；B 的在线人数同步减少。

---

## 常见问题（FAQ）

**Q：为什么朋友打不开我的链接？**
A：看你复制出的链接是不是 `http://127.0.0.1:...` 或 `http://192.168...`。前者只有你自己能访问；后者是局域网 HTTP，浏览器不会启用加密与麦克风。请用带域名的 HTTPS 地址，并设置 `PUBLIC_URL`。

**Q：页面提示「当前地址无法启用加密与通话」怎么办？**
A：改用 `https://` 访问（本机 `http://127.0.0.1` / `http://localhost` 也可以）。不要用局域网 IP 的 HTTP。

**Q：加入时提示「这条邀请链接属于另一个站点」？**
A：你粘贴的链接来自另一个域名 / 端口。请直接打开朋友发来的完整链接，或让朋友从你当前使用的站点复制邀请。

**Q：加入时提示「房间不存在或已过期」/ 认证失败？**
A：房间已到期、被服务器删除，或链接被截断 / 修改（`#` 后的密钥必须完整）。请让房间里的人重新发一条原样的邀请链接；房间到期无法恢复。

**Q：通话一直停在「正在建立加密连接…」？**
A：多半是 NAT / 防火墙导致 P2P 打不通。先确认双方都能访问这个 HTTPS 站点；然后在同一 Wi-Fi 下试一次；跨网络请配置 TURN（`TURN_URL` / `TURN_USERNAME` / `TURN_CREDENTIAL`）。另外检查云服务器安全组是否放行 UDP/TCP 3478、5349 等 TURN 端口。28 秒后仍未接通会自动结束并给出提示。

**Q：对方听不到我 / 看不到画面？**
A：检查浏览器是否允许了麦克风 / 摄像头（地址栏站点设置）；确认没有别的应用占用设备；确认通话中未点静音 / 关闭摄像头。iOS 需在 HTTPS 下并允许权限。

**Q：消息发不出去 / 一直重连？**
A：看顶部是否显示「连接中断」或「重新连接中…」。常见原因是反向代理缓冲了 SSE 或 `proxy_read_timeout` 太短。按 `deploy/nginx.conf.example` 与 `deploy/Caddyfile.example` 关闭缓冲、延长超时。

**Q：如何删除所有数据？**
A：停止服务后删除 `data/rooms.json`（或 Docker 的数据卷）即可；所有房间、密文历史与访问哈希都会消失。删除后旧邀请链接立即失效。

**Q：能改房间有效期吗？**
A：创建后不能改。可选 24 小时 / 7 天 / 30 天；如需更长或自定义，可用 `MAX_TTL_HOURS` 调整上限并扩展界面选项（当前界面固定三档）。

**Q：能踢人 / 撤销邀请链接吗？**
A：不能。链接就是共享的房间密钥；房间内所有人共用同一把密钥。若链接外泄，请停止使用该房间并新建一个；旧房间到期后自动销毁。

**Q：支持群语音 / 多人视频吗？**
A：不支持。群聊房间支持最多 16 人在线文字聊天；通话只能 1 对 1。多人通话需要 SFU 或网状 WebRTC 及新的信令设计，不在本版本范围内。

**Q：怎么在手机上用？**
A：用 HTTPS 地址打开，然后按上文「手机安装成 App（PWA）」添加到主屏幕。首次通话时允许麦克风 / 摄像头权限。Android 也可以直接用浏览器；不需要安装 APK。

---

## 许可与致谢

- 本项目代码以 [MIT License](LICENSE) 开源。
- 邀请二维码使用 [qrcode-generator 2.0.4](https://github.com/kazuhikoarase/qrcode-generator)（MIT），许可见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)；许可证文本已随文件保留。
- 图标为本项目手写 SVG；界面字体使用系统字体；没有远程字体、分析脚本、广告或第三方运行时 SDK。

---

**密语 CipherTalk** · 把钥匙留在自己手里。
