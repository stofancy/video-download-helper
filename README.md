# Video Download Helper 1.1.10（早期预览）

> 把网页里已经能播放的视频，变成真正属于你的本地文件。**默认纯本机无服务器；YouTube 可选接入本机 Docker 中的 MeTube（yt-dlp + ffmpeg）。**

这是一个独立的、本地优先的 Chrome Manifest V3 扩展实现：把发现问题、下载分片、解密、合并音视频和保存放在浏览器本机完成，并可扩展对接本机 Docker 下载后端。**当前是早期 `1.0` 预览，仍在持续迭代**；验证证据与后续计划分别见 [TEST_REPORT.md](TEST_REPORT.md)、[ROADMAP.md](ROADMAP.md) 与 [CHANGELOG.md](CHANGELOG.md)。

> **名称说明：** “Video Download Helper” 是本仓库当前工作名，与任何既有同名软件/商标持有人无关联，也不代表其认可。公开推广前计划选择独立品牌名称；请不要把本项目误认为其他产品的官方版本。

![HLS 画质选择弹窗](docs/screenshots/popup-quality-tray.png)

## 从第一性原理看，问题是什么？

**不是**「在 X 视频上画一个下载按钮」，也**不是**「为四个站点各写一套选择器」。

真正的问题是：

> 当用户已经在 Chrome 里能观看一段视频时，如何用最少的步骤、最少的信任成本，把『正在播放』变成『可保存、可播放、可找到的本地文件』；并且在做不到时，能够诚实、具体地说明原因。

由此推出四条不可回避的事实，并直接决定设计：

1. **画面可见 ≠ 文件可下载。** 播放器背后可能是完整 MP4，也可能是 HLS/DASH 清单、几百个分片、独立音轨甚至加密内容。要交付的是一个能播放的文件，而不只是一个 URL。
2. **多路径混合是常态。** 标准直链、HLS、DASH 走通用本机引擎；站点播放信息由适配层翻译；YouTube 等需要多客户端、签名求解或 SABR 的场景可以先用扩展内方案，超出浏览器能力的交给本机 Docker 后端。
3. **浏览器会在任务完成前休眠后台。** 长任务不能挂在弹窗或一个易失的页面事件上；需要持久的任务记录、一个独立的本机执行环境，以及进度、取消、重试。
4. **通用优先，站点细节外置。** 观察浏览器真实加载的媒体请求、在本地按标准解析和合并是通用方案；Bilibili 的 playurl DASH JSON、YouTube 的 playerResponse/InnerTube 播放信息由站点适配层翻译成现有 HLS/DASH 计划，不复制合并引擎。需要持续跟随站点变化的提取与签名逻辑可交给本机 yt-dlp 后端。

完整的问题定义、范围与非目标见 [PRODUCT.md](PRODUCT.md)。

## 亮点

- **三条本机保存路径**：完整直链文件；HLS 点播（MPEG-TS / fMP4、独立音轨、标准 AES-128）；单 Period 的点播 DASH（SegmentTemplate / Timeline / List / Base / 单文件）。
- **默认不依赖服务器、NAS 或额外软件**：没有后端地址、没有 token、没有「解析服务」。视频清单、分片、密钥和合并都在本机处理；需要更强 YouTube 能力时可在设置页启用本机 MeTube 后端（见 [docs/MEETUBE-INTEGRATION.md](docs/MEETUBE-INTEGRATION.md)）。
- **真实的画质选择**：先读取主清单/MPD，列出每个变体的分辨率、码率、编码与预计大小，再按所选变体下载；视频浮窗也能当场选择清晰度，但只在显式操作清晰度控件时探测，仅悬停不会发起清单请求。HLS 主清单与其视频/音频子清单会自动折叠，不重复展示。
- **关闭弹窗后任务继续**：状态持久化在 `chrome.storage.local`；HLS/DASH 的下载与合并在 Manifest V3 offscreen 文档中完成，Chrome 下载阶段由 `chrome.downloads` 接管。
- **可操作的失败**：blob-only、直播流、多 Period DASH、不支持编码、链接过期、磁盘/权限错误都有具体提示；任务可取消、重试、定位文件。
- **长流媒体先估算再动手**：HLS/DASH 默认 1 GB 内存保护上限，可在设置调整或不限制；预计超限时在下载分片前明确拒绝并建议更低画质。
- **工具栏图标即状态，不用打开弹窗**：任务进行时蓝色百分比角标 + 阶段/进度/标题 tooltip，多个任务平均进度；完成后短暂显示绿色 ✓，失败显示红色 ! 直至用户打开扩展查看；空闲时才显示当前页可保存数量，不打断原有浏览。
- **X 时间线逐条归属 + 悬浮直达**：blob/MSE 播放器本身不暴露流地址，扩展把 DOM 中每条视频的作者与推文摘要按顺序对应到网络侧 HLS 候选；同页多个视频不再全部叫页面标题或共用 X logo 占位图：标题用作者+正文摘要、缩略图用所属推文自己的 poster；悬停某条视频出现专属保存按钮，点击只下载该视频对应的流。聚焦单帖即使播放器被 portal 到 article 外，也能回退到该会话唯一的正文/作者。
- **Bilibili 投稿**：在普通 `/video/BV…` / `/video/av…` 页面读取当前会话返回的 DASH 画质，列出并精确保存所选分辨率；本机会话级 Referer 规则只作用于扩展自己发往 B 站 CDN 的请求，主镜像失败会尝试备用地址，输出标准 MP4。playurl 只返回试看片段或 DRM 标记时明确拒绝；付费/充电标记但当前会话返回完整正片时正常保存。
- **YouTube**：两种后端可切换：① 内置引擎读取页面 `playerResponse`，完整自适应直连优先走 DASH，HLS/渐进式回退；② **本机 MeTube（yt-dlp + ffmpeg）**：扩展把 YouTube 任务提交给本机 Docker 容器，支持 SABR、签名、多客户端、cookies 与 ffmpeg 合并，扩展内持续轮询进度并支持取消/重试。设置页可测试连接，详见 [docs/MEETUBE-INTEGRATION.md](docs/MEETUBE-INTEGRATION.md)。
- **视频上直接保存，并可当场选清晰度**：足够大的可见 `<video>` 在悬停/聚焦时出现轻量「保存视频」按钮；直链按钮直接保存。映射到可保存流的视频会出现“最高/最小”清晰度占位文本（与设置偏好一致），把指针移入/聚焦/按下清晰度控件才异步探测并列出具体档位；未显式选档直接保存时沿用已保存偏好，切换后只下载所选变体。仅悬停视频不触发清单/密钥/分片探测。不改播放器、不注入广告、不发送遥测。
- **重新设计的完整界面**：可访问的 420×600 弹窗、长页设置中心、浅色/深色主题、键盘操作、空状态与错误状态。
- **文件名安全与可控**：可配置下载子目录和文件名模板 `{title}` `{quality}` `{domain}` `{date}`；清除路径穿越、非法字符、Windows 设备名、双向控制字符；`{quality}` 会写回实际选中的画质。

## 界面预览

| 直链弹窗（浅色） | 下载记录 | 直链悬浮按钮 |
| --- | --- | --- |
| ![直链弹窗](docs/screenshots/popup-media-light.png) | ![下载记录](docs/screenshots/popup-jobs-light.png) | ![悬浮按钮](docs/screenshots/overlay-hover.png) |

| 深色弹窗 | blob-only 边界提示 | HLS 多画质 |
| --- | --- | --- |
| ![深色弹窗](docs/screenshots/popup-media-dark.png) | ![blob 边界](docs/screenshots/popup-blob-boundary.png) | ![画质选择](docs/screenshots/popup-quality-tray.png) |

设置中心（支持完整暗色主题）：

![设置中心浅色](docs/screenshots/options-light.png)

更多截图见 [docs/screenshots](docs/screenshots/)。

## 安装（开发者模式）

**开箱即用的目录是 [`extension/`](extension/)**，已包含所需运行时（本地打包的 MediaBunny 1.66.7），加载前不需要 npm install。

1. 打开 Chrome，进入 `chrome://extensions/`。
2. 打开右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本仓库的 `extension/` 目录（或从 [GitHub Releases](https://github.com/stofancy/video-download-helper/releases) 下载 `video-download-helper-*-chrome.zip`，解压后选择其中的目录）。
4. 建议把扩展固定到工具栏；**刷新安装前已经打开的网页**，让内容脚本与媒体检测开始工作。

最低 Chrome 版本 **116**（offscreen、storage.session 与 MV3 的要求）。在 Chrome for Testing 159 / Linux 环境完成全部自动化验证。

### 可选：启用本机 MeTube 后端（YouTube）

仓库根目录提供 [`docker-compose.meetube.yml`](docker-compose.meetube.yml)：

```bash
docker compose -f docker-compose.meetube.yml up -d
# 或：docker run -d --name metube -p 127.0.0.1:8081:8081 -v ~/Downloads/YouTube:/downloads -e CORS_ALLOWED_ORIGINS='*' ghcr.io/alexta69/metube
```

进入扩展设置勾选「启用本机 MeTube 下载 YouTube」，地址保持 `http://127.0.0.1:8081`，点击「测试 MeTube 连接」。如果 yt-dlp 报 `Sign in to confirm you’re not a bot` / `No video formats found`，确保 Chrome 已登录 YouTube 并完成页面验证；从 1.1.8 起每次提交/重试 MeTube 任务前会自动刷新最新 YouTube Cookie 到 MeTube（设置页也保留「同步 Chrome 的 YouTube Cookie 到 MeTube」手动按钮）。实测镜像压缩约 284 MiB、占盘约 1.08 GB、空载内存约 160 MiB；文件保存在 MeTube 的 `/downloads` 挂载目录，任务完成卡片会显示 MeTube 返回的文件名。完整 API 映射与 cookies/代理注意事项见 [docs/MEETUBE-INTEGRATION.md](docs/MEETUBE-INTEGRATION.md)。

> 正式版 Chrome 从 137 起逐步移除、并在 142+ 停用了 `--load-extension` 命令行侧载；这不会影响上面的开发者模式手动安装。命令行自动加载只用于 Chromium / Chrome for Testing。2026-12-17 另在 **Windows 上的 Chrome for Testing 159.0.8154.6** 独立测试配置中加载真实 `unpacked` 扩展并完成验收，结果见 [TEST_REPORT.md](TEST_REPORT.md) §3.4。

## 使用方式

### 1. 悬浮按钮：直链一键保存，流媒体可选清晰度

打开有直接 MP4/WebM 等来源的视频页面，把鼠标移到足够大的视频上，右上角出现「保存视频」。点击后任务进入后台，浏览器会保存到下载目录。

若视频已映射到可保存的 HLS / DASH / 站点流，按钮左侧会先显示“最高”或“最小”占位文本（跟随设置中的默认偏好）；**仅悬停不会探测清单**。把指针移入清晰度控件、键盘聚焦或按下它，扩展才异步请求并填充具体清晰度，默认选中与偏好一致的档位，可在保存前切换。若探测临时失败，占位与默认保存入口保留，后续再次显式交互会限频重试。若视频只暴露 `blob:` 且没有映射到可保存流，不会有悬浮按钮；请打开工具栏弹窗查看扩展检测到了什么。

### 2. 工具栏弹窗：看清单、选画质、追进度

- 点击扩展图标：列出当前标签页的可用媒体卡片，包括标题、封面、类型、清晰度、时长、大小。
- 直链点击「保存视频」；HLS/DASH 可先点「选择画质」查看变体和预估大小，再保存具体变体。
- 点「下载最佳画质 / 下载最小画质」按设置直接下载。
- 「下载记录」显示队列/读取/处理/保存进度，支持取消、重试、打开文件、在文件夹显示、移除记录和清除已完成记录。
- 卡片右上角的复制按钮复制源地址，× 仅从当前页面隐藏该候选（刷新后恢复）。

### 3. 设置中心

弹窗右上角齿轮打开设置，支持：

- 下载子目录（相对于 Chrome 下载目录，最多三层）；
- 文件名模板与实时预览、可点击插入变量；
- 是否显示悬浮按钮；
- 每次保存前是否询问位置（Chrome「另存为」）；
- 弹窗主按钮与浮窗未显式选档时的默认偏好：「最佳画质（最高档）」或「最小画质（最低档）」；浮窗仍可展开选择具体清晰度；
- YouTube 下载后端：内置引擎或本机 MeTube 容器地址、启用开关与连接测试；
- 诊断日志：INFO/WARN/ERROR 三级日志级别，实时查看、复制与清空；记录 HLS/DASH 检查、选轨、下载/转换进度里程碑与封装耗时；
- 清除扩展内已完成/失败记录（不会删除磁盘文件）。

## 当前支持情况

| 场景 | 状态 | 说明 |
| --- | --- | --- |
| 完整 MP4 / WebM / MOV / M4A 等直接文件 | ✅ 支持并实测 | 交给 Chrome 原生下载；保留页面标题与推荐文件名 |
| HLS 点播：MPEG-TS、多画质主清单 | ✅ 支持并实测 | 抽取所选变体；不下载未选画质的后续分片 |
| HLS 独立音频组（EXT-X-MEDIA / AUDIO） | ✅ 支持并实测 | 折叠主清单+子清单，自动配对并合并音轨 |
| HLS 标准 AES-128 加密（公开密钥） | ✅ 支持并实测 | 本机取密钥并解密；无密钥的 DRM 内容当前不支持 |
| HLS fMP4 分片 | ☑ 设计支持 | 由 MediaBunny HLS 读取器处理；自动化夹具目前覆盖 TS 分片 |
| DASH 单 Period 点播：SegmentTemplate（Number/Timeline）、SegmentList、SegmentBase/单文件、多 BaseURL | ✅ 模板/时间线有完整端到端下载；其余解析路径尚待独立端到端夹具 | 解析 MPD、下载 fMP4 分片，本机合并视频与音频为 MP4 |
| 真实公开的复杂 HLS/DASH 清单 | ✅ 探测实测 | Mux 5 档 HLS、Akamai 10 档 DASH 均可正确读取元数据；Mux 点播完成真实下载与合并 |
| 直播 HLS/DASH | ❌ 不支持 | 明确提示「这是直播流」，不启动任务 |
| 多 Period DASH（广告/拼接） | ❌ 暂不支持 | 明确提示；单 Period 才可保证完整成片 |
| DRM（Widevine、FairPlay、PlayReady 等） | ❌ 当前不支持 | 尚未实现 CDM/密钥解密 |
| 只有 `blob:` 且无公开清单/密钥的视频 | ❌ 不猜测 | 不虚构下载链接；弹窗说明检测到 blob 视频但读不到可保存的流 |
| Bilibili 普通投稿（`/video/BV…`、`/video/av…`） | ✅ 已实测 | 读取当前会话 playurl DASH，列出实际可用画质并本机合并；真实公网 360p 完整下载已验证。付费/充电标记但返回完整正片时正常保存；试看片段/DRM 拒绝；未登录通常最高只有 480p |
| YouTube（标准 HLS / 无签名自适应与渐进式直连） | ✅ 本机链路已实测 | 从 `playerResponse` 解析 HLS / 自适应 / 渐进式并本机保存；完整自适应优先于 HLS；真实直连音视频与真实 HLS 均已验证可下载。仅返回 SABR/签名/机器人验证的页面会说明失败原因，完整 YouTube 支持由多客户端、签名求解与本机 Docker 后端继续扩展 |
| 要求页面上下文、Referer、登录态、短期签名的站点 | ⚠️ 视情况 | 有些公开链接可直接工作；站点绑定引用/会话时可能读取失败，会提示重试或链接过期 |
| 超长 HLS/DASH | ⚠️ 受内存限制 | 当前在内存中组装并生成 Blob 后交给 Chrome；建议先用小片段验证，超长内容暂不保证 |
| 位于 closed shadow root 或仅 blob MSE 的播放器 | ⚠️ 依赖网络嗅探 | 有可读清单即可在弹窗出现；否则按 blob 无清单说明处理 |
| 字幕、纯音频播放器特有的 `<audio>` DOM、裁剪/转码编辑 | ❌ 不在范围 | 产品聚焦视频保存，不提供后期编辑 |

## 隐私与权限

没有账号、没有分析后端、没有遥测，也不会上传 URL 或视频标题。扩展处理与存储都发生在当前 Chrome 配置内。

| 权限 | 用途 |
| --- | --- |
| `webRequest` | 只读观察媒体请求以发现直链/HLS/DASH；**不拦截、不修改**流量 |
| `downloads` | 把完成的文件写入 Chrome 下载目录、读取完成状态与定位文件 |
| `downloads.open` | 仅在用户点击「打开文件」时调用 Chrome 打开已下载文件（需要用户手势） |
| `offscreen` | 在无界面的扩展页面中运行本机 HLS/DASH 下载合并引擎 |
| `storage` | 本机保存设置、临时检测结果和任务记录 |
| `http://*/*` `https://*/*` | 在任意站点发现媒体、读取清单/分片、读取页面视频元数据。这是通用检测而非站点白名单的代价 |

详见 [PRIVACY.md](PRIVACY.md)。

## 测试与验证

当前仓库的自动化结果（2026-12-15 初测；2026-12-17 复审；2026-12-18 纯端到端整改）：

> **验收政策：只用端到端交付。** 仓库不包含单元测试，不设单元测试脚本或 CI 门禁；`npm test` 只是真实 Chrome E2E 的别名。验收必须从用户路径触发，成功看真实文件和用户可见状态，失败看不该发生的副作用。
- **真实扩展端到端核心路径 13/13**：直链悬浮按钮与弹窗下载、HLS 两档画质选择/默认最佳、HLS 独立音轨、AES-128、DASH 分离音视频合并、blob 边界、空状态、设置持久化、取消/重试、历史清理；所有视频产物经 **ffprobe** 验证为 H.264 + AAC 可播放文件；全程 0 个未捕获扩展页面异常。
- **超大流预算保护（真实 Chrome E2E）**：声明 4 Gbps × 3 s 的 HLS 在默认 1 GB 上限下被拒绝，`SIZE_BUDGET_EXCEEDED` 原因可见；断言任何媒体分片请求为 0、下载目录为空，工具栏真实显示红色 `!` 并可通过打开 popup 清除；随后经真实设置表单改为不限制并点重试，实际下载分片、生成一个经 ffprobe 验证的 H.264+AAC/640×360/3 s MP4。此 E2E 曾抓到旧预检在探测阶段请求了 1 个 `.ts`，修复为只读清单的预检后才通过。
- **Service Worker 重启恢复（故障注入）**：在 DASH 成品 Blob 已生成、尚未交给 Chrome 下载时通过 CDP 强制停止扩展 service worker；新 worker 从 offscreen 恢复现有 Blob，同一任务完成、只生成一个可播放文件（773,643 字节，H.264 640×360 + AAC，3 s）。旧实现会错误变为 `INTERRUPTED` 并丢失结果。同一测试还断言停止前工具栏真实显示百分比进度与动态 tooltip。
- **X 多视频归属与悬浮按钮（隔离合成页面）**：在本地 x.com 源下模拟三条带 blob video 的推文与三条 HLS 请求，扩展三张卡片分别显示各自的 @handle、正文与独立缩略图；每个 video 上还覆盖透明点击层，断言真实指针命中覆盖层而非 video 时，第二条视频的悬浮按钮仍出现，点击只创建指向第二条推文流的任务。
- **打开已保存文件的手势与权限回归**：真实点击 popup 的「打开文件」，断言 manifest 声明 `downloads.open`，并调用原生 `chrome.downloads.open(downloadId)`（只包裹记录调用，不再整体替换成假函数）；验证调用发生在 popup 用户手势激活期间，且错误不是缺少权限。
- **启动回执、安全与确定性回归**：超预算 HLS 从 popup、浮窗与重试入口启动时均显示错误原因（非成功提示）、保留可重试失败记录、零分片零文件；解除预算后重试仍产出可播放文件。浮窗拒绝页面脚本不可信合成点击；关闭悬浮按钮后按钮禁用；伪造 engine 事件被后台以 `FORBIDDEN` 拒绝。真实下载路径检查改用 CDP 真实鼠标事件，不再用不可信 `.click()`。
- **真实 Chrome 保存位置检查**：绕过测试框架的下载拦截，确认文件实际写入 `Downloads/Video Download Helper/山野与落日 · 第一集.mp4`。
- **视频浮窗清晰度选择（真实 Chrome E2E）**：默认最佳偏好下悬停只显示“最高”占位，断言期间服务器没有新增清单/分片请求；聚焦控件后加载 `360p/180p` 并默认 `360p`，直接保存产出 640×360 H.264+AAC MP4；新页面显式选 `180p` 保存产出 320×180 且不再请求 360p 后续分片。切到“最小画质”偏好后占位为“最小”，不打开控件直接保存时任务 `preference=smallest`、产出 180p。HTTP `<video src>` 指向 HLS 清单时同样占位后按聚焦加载并可保存 `180p`；首次清单探测 503 时占位/按钮保留，服务恢复后重新进入聚焦可重试并保存。
- **Bilibili 适配与 YouTube 适配（真实 Chrome E2E 10/10）**：Bilibili playurl DASH 解析、两档画质、H.264/AAC 选择、模拟 CDN 强制 Referer 的会话 DNR 规则（仅扩展自身请求 `tabIds:[-1]`，任务结束清理，页面请求不被改写）、主镜像 503 后备用镜像回退、360p 精确下载，产物经 ffprobe 验证；接口交换 360p/480p 顺序后重试仍按稳定轨道键保存原 360p；试看片段拒绝；付费/充电标记但当前会话返回完整正片时可正常保存。YouTube 的 HLS、无签名自适应、渐进式 MP4、低清 HLS 与更高自适应并存时优先自适应四条成功路径，以及 SABR-only、仅签名、机器人验证三条拒绝路径（0 候选、0 任务、具体原因）；任务只落盘规范页面 URL，合成清单令牌过期后重试会重新解析到新地址且不持久化令牌；仅在打开弹窗等明确动作后才请求站点接口。真实直连 YouTube 360p 音视频（11.8 MB，H.264 640×360 + AAC，213.1 s）与真实 HLS 240p 已验证落盘；真实公网 Bilibili 360p 完整下载已验证（14.7 MB）。
- **Windows 真实安装后冒烟（额外、不计入 13 条）**：在独立 Windows Chrome for Testing 159 配置中加载扩展，`chrome://extensions` 状态为 ENABLED / UNPACKED，0 个 manifest/runtime 错误；通过真实 popup 页面与悬浮按钮完成直链、HLS 180p、DASH 分离轨保存，三个落盘文件均由 ffprobe 验证为 H.264 + AAC。`npm run test:installed` 可对已启动、已装扩展的 Chrome 复跑（环境变量见脚本头注释）。
- **真实网络探测（非确定性、不计入 13 条）**：Mux 5 档 HLS 主清单（最高 1080p，634.6 s）与 Akamai 10 档 DASH（最高 2160p，634.6 s）均正确读取；从 Mux `test_001` 公开测试流下载最低档 416×234、510 s，得到 9,184,931 字节的 H.264 + AAC MP4。

**当前状态：** Bilibili 支持普通投稿，付费/充电标记但返回完整正片时正常保存，试看片段/DRM 明确失败；YouTube 支持标准 HLS、无签名自适应与渐进式直连，优先自适应完整清单。仅返回 SABR、签名、机器人/登录/内容验证的页面会显示具体原因；后续通过多客户端 InnerTube、签名/PO Token 处理及本机 Docker yt-dlp 后端扩展覆盖面。没有可验证的流时不会伪造候选或显示无法交付的悬浮按钮。设计取舍与实验见 [docs/SITE-SUPPORT.md](docs/SITE-SUPPORT.md)。

详细命令、逐条证据与限制见 [TEST_REPORT.md](TEST_REPORT.md)。

### 重新运行测试

```bash
npm install                 # devDependencies: playwright-core, mediabunny
npm test                    # 仅真实 Chrome E2E（= npm run test:e2e）
npm run test:e2e            # 11 个真实 Chrome E2E 套件并行执行（约 32 秒）：核心路径、文件名/真实下载位置、SW 恢复、下载记录全动作、X 归属/命名、MeTube、站点适配、浮窗清晰度、打开文件手势、预算保护
npm run build               # 校验并生成 dist/ 的 Chrome 扩展包与源码包
```

端到端测试会自动探测常见 Playwright 缓存里的 Chromium；也可以指定：

```bash
CHROMIUM_PATH=/path/to/chrome npm run test:e2e
```

测试需要一个可用的 `ffprobe`（用于独立验证输出文件，不是扩展运行依赖）。测试服务器只监听 `127.0.0.1` 随机端口；视频夹具全部由 ffmpeg 在本地生成。

测试默认把截图写入系统临时目录，不污染已提交的文档图片。需要有意刷新文档截图时显式设置 `VDH_SCREENSHOT_DIR="$PWD/docs/screenshots"`。

测试在 WSL 的无显示环境使用真实 `--headless=new` Chrome 经 CDP 驱动。没有使用外部用户浏览器或任何用户 Chrome 配置。

安装后冒烟脚本 `tests/e2e/installed-chrome-smoke.mjs` 不经过 Playwright（避免其下载拦截改写文件名），只通过原始 CDP 驱动一个已经装了扩展的可见 Chrome。示例：

```bash
VDH_CDP=http://127.0.0.1:9336 \
VDH_DOWNLOAD_DIR_WSL=/path/to/test-only-downloads \
npm run test:installed
```

脚本只清理显式传入的测试下载目录，不会碰默认用户目录。它要求该 Chrome 以远程调试端口启动、扩展已加载，并允许访问 localhost 测试夹具页。

## 项目结构

```text
extension/                    可直接加载的 Chrome 扩展
  manifest.json               Manifest V3（Chrome ≥ 116）
  icons/                      16/32/48/128 图标
  vendor/                     本地打包的 MediaBunny 1.66.7 + 许可
  src/
    background/
      service-worker.js       消息路由、下载生命周期、取消/重试、角标
      tab-registry.js         webRequest 嗅探、候选合并、HLS 主清单探测
      providers.js            Bilibili 公开 playurl DASH / YouTube playerResponse → 标准计划 + 仅扩展请求的会话 Referer 规则
      engine-bridge.js        创建/复用 offscreen 并通信
      job-store.js            持久化任务存储与公开视图
    content/content.js        页面视频扫描、JSON-LD/OG 元数据、悬浮保存按钮与按需探测的清晰度控件
    offscreen/engine.js       HLS/DASH 本机下载合并引擎（MediaBunny + 自研 MPD 读取）
    popup/                    420×600 主界面（HTML/CSS/JS）
    options/                  设置中心
    shared/                   媒体分类、命名、设置、MPD、格式化纯函数
tests/
  e2e/                        唯一自动化套件：真实 Chrome 端到端、CDP 文件名检查、服务器、夹具
    overlay-quality.mjs       浮窗占位/按需探测、偏好尊重、HTTP 清单源与探测失败重试 E2E
    site-adapters.mjs         Bilibili 与 YouTube 合成适配、画质优先级与失败路径 E2E
  fixtures/                   本地测试页面与 ffmpeg 生成的公开测试媒体
docs/                         产品/架构/测试/截图
  SITE-SUPPORT.md             Bilibili 与 YouTube 适配设计、消融与真实探测证据
scripts/                      图标生成、构建与打包
PRODUCT.md ARCHITECTURE.md TEST_REPORT.md PRIVACY.md
```

## 为什么不沿用“NAS 解析服务 + 站点适配器”的旧方案

本项目是在放弃一套早期设计后从第一性原理重新实现的结果；旧实现不在本仓库中，也不作为兼容目标：

- 不再要求外部 NAS 解析服务、token 或任务轮询；
- 不再用站点硬编码决定能下什么；
- 不再把选项页当作 popup；
- 不再只支持「最佳/固定」单一策略或把 HLS 当直链。

## 已知限制与后续方向

- **内存模型**：长视频（尤其 HLS/DASH）会在内存中拼装然后产生 Blob。v1.1.0 增加了默认 1 GB 的可配置预检保护，在下载分片前拒绝明显超限的任务；这能防止误操作撑爆内存，但**不等于长视频已安全**（估算可能不准，几百 MB 仍可能给低内存机器很大压力）。后续仍需研究流式落盘（File System Access / OPFS）。
- **超长视频与异常恢复**：自测视频仅数秒到 510 秒；尚未证明几分钟的 4K 视频、低内存机器、浏览器进程崩溃后的恢复。当前是“本机、对标准点播有效”的 1.0，不是生产级下载器。
- **真实站点泛化**：没有真实登录站点/反盗链/复杂播放器的回归样本；不同 CDN 的 Referer、短期签名、非 H.264/AAC 编码、多语言音轨都可能失败或选错音轨。
- **检测开销**：内容脚本每 2 秒与 DOM 变更后扫描整页 `<video>`。对 X 等高频变动页面尚未做真实性能剖析，可能带来可感知开销。
- **YouTube/站点适配**：当前扩展内支持标准 HLS、无签名直连与 Bilibili 普通投稿；仅返回 SABR、专有签名、机器人验证或登录受限的页面会明确失败，完整支持需要多客户端/签名求解或本机 Docker 后端；真实站点接口变化可能影响适配层。
- **HLS/DASH 边角**：直播、多 Period、SAMPLE-AES 等未开放密钥的场景当前不支持；HLS fMP4 与更多音轨/语言选择有库支持但测试夹具覆盖仍可继续扩展。
- **Chrome 平台**：依赖 `offscreen`、`chrome.downloads` 与 MV3；未为 Firefox/Safari 构建。

完整优先级、验收标准与明确非目标见 [ROADMAP.md](ROADMAP.md)。开发与发布流程见 [CONTRIBUTING.md](CONTRIBUTING.md)；漏洞请按 [SECURITY.md](SECURITY.md) 私密报告。

## 许可

项目代码采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。随扩展分发的 MediaBunny 采用 MPL-2.0，许可见 [`extension/vendor/MEDIABUNNY-LICENSE.txt`](extension/vendor/MEDIABUNNY-LICENSE.txt)；更多第三方说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
