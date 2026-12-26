# 变更记录

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。当前为早期 `1.0` 系列，接口与行为在 2.0 前可能调整。

## [1.1.10] - 2026-12-26

### Fixed

- **下载记录「位置」按钮报 `No matching signature`**：`downloads.show` 仅接受 `downloadId` 一个参数，后台包装器之前错误传入 callback 导致 Chrome 绑定失败。现改为 `chrome.downloads.show(id)`（无回调）与 `await chrome.downloads.open(id)`（Promise），并在成功/失败时记录 INFO/ERROR 日志；弹窗动作测试覆盖真实原生调用。

### Tests

- 新增 `tests/e2e/job-actions.mjs`：真实 Chrome 下载两个文件，覆盖「位置」（断言原生 `chrome.downloads.show` 只收到 1 个参数、无签名错误 toast、写入 `download action ok` 日志）、「打开文件」（原生 Promise、用户手势）、「再次下载」（新任务/新 downloadId/新文件）、「移除记录」（保留磁盘文件）、「清除已完成」（清空记录但保留文件），并断言零 popup 页面异常。
- `tests/e2e/meetube.mjs` 增加 MeTube 失败任务点击「重试」后自动刷新 Cookie、上游恢复并完成新任务的完整路径。
- **E2E 并行执行**：新增 `tests/e2e/run-all.mjs`，11 个真实 Chrome 套件各自独立 Chrome/临时 profile/随机端口，默认 11 路并行，全量约 32 秒；`npm test` / `npm run test:e2e` 改走该入口，支持 `VDH_E2E_CONCURRENCY` 调整并发。

## [1.1.9] - 2026-12-26

### Added

- **轻量三级诊断日志（INFO / WARN / ERROR）**：新增 `shared/logger.js`，日志同时输出到 DevTools 控制台并写入 `chrome.storage.session` 的 200 条环形缓冲；设置页新增日志级别（INFO/WARN/ERROR）、实时日志查看、复制与清空。记录 MeTube 提交/取消/完成、Job 阶段变化、引擎任务开始/完成/失败、HLS 检查与轨道选择/转换进度里程碑/封装耗时、DASH 分片下载/转换/合并里程碑；媒体 URL 仅记录主机与路径，不记录签名参数。

### Tests

- `tests/e2e/run.mjs` 设置用例增加日志可见性断言：默认 `logLevel=info`，设置页 `#logs-view` 显示 `INFO` 与 `[job]/[engine]/[hls]/[dash]` 记录。

## [1.1.8] - 2026-12-26

### Changed

- **MeTube 任务自动刷新 YouTube Cookie**：每次向本机 MeTube 提交或重试 YouTube 任务前，若 Chrome 中有 `youtube.com` Cookie，扩展自动重新上传最新 Cookie 到 MeTube `/upload-cookies`；避免容器重建或 Chrome 轮换 Cookie 后任务再次被 `Sign in to confirm you’re not a bot` 拦截。手动同步按钮与连接测试的 Cookie 状态继续保留；Chrome 未登录/无 Cookie 时自动步骤跳过。

### Tests

- `tests/e2e/meetube.mjs` 增加断言：在手动同步之后清空 mock Cookie，提交 MeTube 任务时必须先自动上传包含 `SID` 的最新 `cookies.txt`，再执行 `/add`。

## [1.1.7] - 2026-12-25

### Fixed

- **MeTube 4K 下载走 Clash 分流 + 多连接**：Docker Compose 默认把 yt-dlp `proxy` 指向 Windows Clash Verge mixed-port（`http://host.docker.internal:7897`）并启用 aria2c 16 连接；实测同一 4K AV1 轨道由容器直连约 0.1 MB/s 提升到约 21.5 MiB/s，229 MiB 视频 11 秒下完，总产物 243,823,847 字节。
- **YouTube 机器人校验失败可一键恢复**：真实 MeTube 下载因 `Sign in to confirm you’re not a bot` / `No video formats found` 失败时，扩展设置新增「同步 Chrome 的 YouTube Cookie 到 MeTube」；用户点击后读取当前 Chrome 的 `youtube.com` Cookie，生成 Netscape `cookies.txt` 并上传到本机 MeTube `/upload-cookies`，随后可在下载记录重试失败任务。新增 `cookies` 权限仅用于该显式操作；连接测试会显示 MeTube 是否已有 Cookie。

### Tests

- `tests/e2e/meetube.mjs` 扩展：在真实 Chrome 上下文写入 HttpOnly YouTube 测试 Cookie，点击同步按钮并断言 mock MeTube 收到的 `cookies.txt` 含 `#HttpOnly_.youtube.com`、secure/path 标志、`SID` 与 `LOGIN_INFO`，再断言 `/cookie-status` 与连接测试显示已配置。真实 MeTube `/upload-cookies`、`/cookie-status`、`/delete-cookies` 端点另做 curl 实测。

## [1.1.6] - 2026-12-25

### Added

- **本机 MeTube 下载后端（YouTube）**：设置页新增「启用本机 MeTube 下载 YouTube」、后端地址与连接测试；启用后 YouTube 候选可绕过扩展内 SABR/签名限制，提交到本机 Docker 的 MeTube `/add`（`quality=best/2160…240`、`format=mp4`、`playlist_item_limit=1`），通过 `/history` 轮询同步排队/下载/处理/完成/失败状态，支持取消调用 `/delete`、失败重试、重启后恢复轮询以及浮窗直接保存。MeTube 返回的保存文件名与大小写回任务卡片；新增 [`docker-compose.meetube.yml`](docker-compose.meetube.yml) 与 [`docs/MEETUBE-INTEGRATION.md`](docs/MEETUBE-INTEGRATION.md)（含实测镜像/内存占用）。
- **视频浮窗清晰度选择（显式交互才探测）**：映射到可保存流的 `<video>` 在保存按钮旁先显示“最高/最小”占位文本（跟随设置偏好）；仅悬停不请求清单，只有指针移入、聚焦或按下清晰度控件才异步加载选项并默认选中与偏好一致的档位。未显式选档直接保存时尊重设置 `preferredQuality`；显式切换后只保存所选变体。点击保存携带加载选项时的 `mediaKey`，后台校验与当前候选一致，映射变化返回 `VARIANT_GONE` 而不下载另一条流。探测失败不写长期缓存并保留占位与默认保存入口，只在用户仍关注时 1.5s 限频重试；重名选项附编码与 kbps。
- **Bilibili 公开普通投稿支持**：在 `/video/BV…` / `/video/av…` 页面通过当前会话读取公开 `view` / `playurl` 信息，把实际获准的 DASH 视频/音频翻译为现有单文件计划；列出真实画质、精确下载所选档位并在本机合并为 MP4。同分辨率优先 H.264、音频优先 AAC；主 CDN 镜像失败时按 URL 列表轮换到备用镜像。
- **会话级 Bilibili CDN Referer 规则**：新增 `declarativeNetRequestWithHostAccess` 权限；Bilibili 任务真正开始时才对公开 playurl 返回的计划内 CDN 主机安装会话规则，条件限定 `tabIds:[TAB_ID_NONE]` 与 `resourceTypes:['xmlhttprequest']`，只匹配扩展自身 fetch，添加 `Referer: https://www.bilibili.com/`；任务结束/取消/失败且无活跃 Bilibili 任务后移除，不修改页面流量且浏览器重启清除。
- **YouTube 条件流**：页面 `playerResponse` 在当前返回标准 `hlsManifestUrl` 或无签名直连 URL（自适应 / 渐进式 MP4）时复用现有 HLS/DASH 引擎保存；SABR-only、仅签名 `signatureCipher`、机器人/登录/内容验证展示具体原因，0 候选、0 任务。完整自适应优先于 HLS；多客户端提取、签名/n-sig、PO Token、SABR 与本机 Docker 后端列入后续路线。
- **站点适配设计文档** [`docs/SITE-SUPPORT.md`](docs/SITE-SUPPORT.md)：第一性原理问题/目标、方案比较、数据流、实际消融实验与真实公网探测结果。

### Changed

- DASH 引擎的 `inspect` / `budget` / `start` 接受后台解析的标准 `plan`，跳过 MPD 拉取并复用既有预算、合并、取消、重试与命名；站点计划使用稳定轨道键（Bilibili 真实质量 id + 画质/编码族、YouTube `itag`）而非数组下标，任务只持久化规范页面 URL 与 `source.provider`，YouTube HLS 短期清单地址只作为内存 `mediaUrl` 在每次执行/重试重新解析，不落盘；找不到原轨道时要求重选而不是静默换档。单文件站点轨道改为支持 Range 时按 4 MiB 分块下载，所有 fetch 使用收到数据即重置的 30s 空闲超时，清单重定向后以最终响应 URL 解析相对地址。
- 通用网络与 DOM 候选继续过滤 `googlevideo.com`，避免把 YouTube 分片或预览地址误报为可保存直链。
- README、PRODUCT、ARCHITECTURE、PRIVACY、ROADMAP、TEST_REPORT、设置页权限与边界说明同步更新。

### Fixed

- **YouTube 画质与下载稳定性**：当页面同时给出 `hlsManifestUrl` 和可用的无签名自适应音视频时，优先采用完整的自适应清单生成本机合并计划，不再被可能只有低清档位的 HLS 清单覆盖；自适应仅部分可用或没有完整直连轨道时仍回退 HLS。真实 YouTube 直连音视频与真实 HLS（含独立音轨）均已在本机 Chrome 扩展链路中验证可保存为可播放 MP4。SABR 分片响应现在准确报告 SABR 限制，不再因低清渐进格式带 `signatureCipher` 而误报“仅签名”。
- **X 文件名不再全部叫 `X`**：X 会把 `<title>` 暴露为站点名 `X`；现在即使 `<video>` 被 portal 到推文 `<article>` 之外，也会按所属状态链接、弹窗或视频矩形与推文的几何重叠归属作者/正文；无正文媒体帖用 `@handle 的视频`，确实无法归属时生成稳定且不同的 `X 视频 …` 回退名。后台候选与任务创建同样拒绝站点名/空标题，`{domain}` 统一小写规范化。
- **打开已保存文件补齐 `downloads.open` 权限**：manifest 新增权限，E2E 不再用整体替换的 spy 掩盖调用；测试断言权限存在并包裹调用原生 `chrome.downloads.open()`，确认在 popup 用户手势内执行且不因缺权限失败。
- **真实启动回执**：popup、浮窗与重试入口消费统一 `{ok, accepted, job, error}`；预算拒绝等启动失败会保留失败任务和重试入口，并显示错误原因，不再弹出“已开始下载/已保存”等成功文案；成功提示改为“已加入下载队列”。
- **HLS 失败重试单位**：MediaBunny `getRetryDelay` 以秒为单位，原 400ms 数值实际阻塞约 800 秒；改为最多两次 0.4s/0.8s 短重试。
- **DASH 模板与分片边界**：`startNumber="0"` 不再被 `|| 1` 吞掉；DASH 模板支持 `%0Nd/i/o/x/X` 数制/补齐；`.aac` 直链不再因同时列入分片扩展名而死分类。
- **下载完成事件并发**：`syncDownloadItem` 在一次查询进行中收到新的 `chrome.downloads` 变更时改为标记并合并重跑，不再丢弃终态事件导致任务卡在保存中。
- **浮窗与消息安全边界**：浮窗保存只接受 `event.isTrusted` 的真实用户手势；关闭悬浮按钮时控件隐藏且禁用，页面脚本 `.click()` 无法启动任务。Service worker 与 offscreen 按 sender 类型校验消息：内容脚本/扩展 UI/offscreen 引擎事件互相隔离，伪造引擎事件或越权控制请求返回 `FORBIDDEN`/被忽略。

### Tests

- 新增 `tests/e2e/meetube.mjs`（真实 Chrome + 本地 MeTube 兼容 mock）：验证设置页启用/连接测试、SABR-only YouTube 页面经 `MeTube · yt-dlp` 候选提交、`720` 画质映射、进度轮询到完成并回写文件名/大小、浮窗直接保存走 `best`、取消调用 `/delete`、上游错误消息透传；另以真实 MeTube 容器 + 真实 YouTube 页面完成 360p 端到端（9,174,829 字节）。
- 新增 `tests/e2e/x-naming.mjs`（真实 Chrome + 合成 x.com 源）：验证 portal 到文章外的视频仍按几何归属各自作者/正文、无正文帖回退为 `@handle 的视频`、聚焦弹窗按 status 归属、无上下文的 X 行生成不同回退名，并断言任务文件名不再是 `X.mp4`。
- `tests/e2e/site-adapters.mjs` 增加 YouTube 同时提供低清 HLS 与更高自适应直连时的优先级与 ffprobe 产物断言，以及 SABR + 渐进签名混合响应应报告 SABR 的边界断言。
- 新增 `tests/e2e/overlay-quality.mjs`（真实 Chrome）：悬停仅显示“最高”占位且无新增探测请求；聚焦后加载 `360p/180p` 并默认最高，保存最高/显式 180p 均 ffprobe 校验；设置 smallest 后占位为“最小”，不打开控件直接保存产出 180p（`preference=smallest`）；HTTP HLS 清单源按需加载并保存 180p；首次探测 503 后占位/按钮保留，服务恢复重新进入聚焦可重试并保存成功。
- 新增 `tests/e2e/site-adapters.mjs`（真实 Chrome 10/10）：Bilibili DASH 解析、两档画质、仅扩展请求且任务结束清理的 DNR Referer 规则（页面探针请求不被改写）、Range 206 分块/单轨下载、主镜像 503 回退、360p 精确下载，产物经 ffprobe 验证；接口重排后重试仍按稳定轨道键保存原 360p；试看片段拒绝；付费/充电标记但当前会话返回完整正片可正常保存；YouTube HLS/自适应/渐进式成功路径、低清 HLS 与更高自适应并存时优先自适应、清单令牌过期重试（任务只落盘规范页面 URL）、SABR-only/仅签名/机器人失败路径；仅打开页面不请求站点接口。
- 实际消融（临时扩展副本）：去掉站点解析层 → Bilibili 目标用例因无候选失败；去掉 Referer 规则 → Bilibili 因 CDN 403 失败；去掉备用 URL 轮换 → Bilibili 因主镜像 503 失败；完整实现 9/9。
- 真实公网探测：Bilibili 普通投稿 360p 完整下载成功（14,715,748 字节，ffprobe H.264 640×360 + AAC，212.31 s）；真实 YouTube 直连自适应 360p 与真实 HLS 240p 均经本机扩展下载链路成功保存；未登录真实网页仅返回 SABR 的样例仍明确提示原因。
- 安全与回执回归扩展：`filename-check.mjs` 改用真实 CDP 指针点击（不再调用不可信 `.click()`）；`overlay-quality.mjs` 断言页面脚本合成点击与关闭悬浮按钮均不产生任务；`open-file.mjs` 断言原生打开 API 与 `downloads.open` 权限，并验证扩展页面伪造 engine 事件被 `FORBIDDEN`；`budget-guard.mjs` 覆盖 popup/浮窗/重试的超预算拒绝，错误提示、失败记录与重试入口保留，正常解除限制后的重试仍产出可播放 MP4。

## [1.1.5] - 2026-12-18

### Fixed

- **X 悬浮按钮不再因首次悬停过早而永久消失**：真实时间线中视频常先以 blob 出现，HLS 清单稍后才登记；旧逻辑首次 `canQuickSave` 返回 false 后会一直缓存 false，之后即使流映射已到达，按钮也不再出现（且只在鼠标事件命中 video 时才重置）。现在改为未确认时不闪烁显示，失败后对停留指针每 1.5 秒静默重查，指针重新经过后立即重试；确认有对应流才显示，延迟离开也不会误弹按钮。

### Tests

- 仅 E2E：合成 x.com 延迟页在 blob 就绪时先不请求 HLS，指针移到透明覆盖层上等待 400ms 断言没有假按钮；1.5 秒后页面才请求 `late-hls.m3u8`，不移动鼠标等待改版重试显现按钮，点击后任务只指向该延迟清单。旧实现会永久隐藏，本场景失败。

[1.1.10]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.10
[1.1.9]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.9
[1.1.8]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.8
[1.1.7]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.7
[1.1.6]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.6
[1.1.5]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.5

## [1.1.4] - 2026-12-18

### Fixed

- **X 悬浮保存按钮在真实播放器覆盖层上也能显现**：旧逻辑只监听 `<video>` 的 `mouseenter`，但 X 在视频上方放置透明点击/控制层，真实鼠标事件从不以 video 为 target，因此按钮虽然注入 DOM 却一直 opacity:0。改为在根节点捕获 `pointermove`，按指针坐标对可见视频矩形做几何命中；支持指针越过覆盖层进入按钮并保持，离开视频/页面才隐藏。Bilibili 仍属于尚未适配的站点，不会显示一个无法交付的假保存按钮。

### Tests

- 仅 E2E：合成 x.com 三视频页面在每个 video 上增加拦截指针的透明 `.click-layer`，先断言 `elementFromPoint` 命中的是覆盖层而不是 video，再用真实鼠标坐标移动并断言第二条推文按钮显现、点击后仍只创建对应 HLS 任务。旧实现该场景必然失败。

[1.1.4]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.4

## [1.1.3] - 2026-12-18

### Changed — 纯端到端交付

- **移除全部单元测试与单元门禁**：删除 `tests/unit/`、移除单测专用 `@xmldom/xmldom`，`npm test` 改为 `npm run test:e2e` 别名；CI 与 Release 只运行真实 Chrome E2E 与构建，源码包不再包含单测。
- CONTRIBUTING 与 PR 模板改为先写用户结果验收条件：真实页面/操作 → 可见成功产物或明确失败 → 独立证据 → 不得发生的副作用；不接受只断言内部函数或 mock。

### Fixed

- **预算预检真正做到零媒体分片**：初版调用 MediaBunny `engineInspect` 会为探测轨道请求 1 个 `.ts`，与“下载分片前拒绝”的承诺不符（旧单测无法发现）。改为只读 HLS 清单（BANDWIDTH/EXTINF）与 DASH MPD 的 manifest-only 计划；新真实 Chrome E2E 验证默认 1 GB 拒绝 4 Gbps 示例时 `.ts` 请求为 0、文件为 0，同时工具栏红色失败提示可见/可清除；通过真实设置表单解除限制后重试可下载并产出 ffprobe 验证的 MP4。

[1.1.3]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.3

## [1.1.2] - 2026-12-18

### Fixed

- X 时间线每条 blob 视频优先使用所属推文自己的缩略图（tweetPhoto / video_thumb 图片），不再全部回退到页面级 X logo 占位图。
- 聚焦单帖（/user/status/id）若播放器 DOM 被 portal 到 article 之外，只在单帖 URL 上回退到该会话唯一的正文/作者上下文，不再回退到页面级 og:title；时间线多视频仍严格按各自最近 article，避免错误借用第一条推文。

### Tests

- 合成 x.com 源首屏三推文加入各不相同的缩略图并断言每条上下文拿到自己的 poster（绝非共享 X logo）；新增 focused permalink 变体（视频在 article 外）断言仍得到 @solo_dev + 正文。

[1.1.2]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.2

## [1.1.1] - 2026-12-18

### Added

- **工具栏结果反馈**：保存完成短暂显示绿色 `✓` 和「已保存到下载目录」tooltip，切换页面/5 秒后恢复；失败显示红色 `!` 和失败标题，持续到用户打开扩展 popup 查看（或开始新任务）。运行中任务始终优先于终态提示。

[1.1.1]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.1

## [1.1.0] - 2026-12-18

### Added

- **HLS/DASH 单任务内存保护预算**：设置中可选 256 MB / 512 MB / 1 GB（默认）/ 2 GB / 不限制。任务开始下载分片前按清单时长与目标变体码率估算；超限立即 `SIZE_BUDGET_EXCEEDED` 并给出预计大小、上限和降低画质建议，不消耗流量也不进入内存合并。
- 预算模型为纯函数并覆盖默认最佳、最小画质、显式变体、缺失估计、非法值等边界。直链由 Chrome 原生流式下载，不受此设置限制。

[1.1.0]: https://github.com/stofancy/video-download-helper/releases/tag/v1.1.0

## [1.0.4] - 2026-12-18

### Fixed

- **已保存任务的「打开文件」不再报 `User gesture required`**：`chrome.downloads.open()` 必须从保有用户激活的扩展页面调用；旧实现把请求转给 service worker 导致手势丢失。现在 popup 的点击处理直接调用并传入已完成的 downloadId。新增 E2E 在 popup 自身 JS realm 断言调用发生时光标/用户激活有效且 downloadId 正确。

[1.0.4]: https://github.com/stofancy/video-download-helper/releases/tag/v1.0.4

## [1.0.3] - 2026-12-18

### Fixed

- **X 多视频页标题归属**：对 blob/MSE 不透明视频收集作者 handle 与推文正文摘要；网络侧 HLS/DASH 候选按视觉顺序与不透明视频上下文对应，不再把时间线/搜索页所有视频都命名为同一个页面标题。单帖也优先显示作者 + 内容摘要，而不是 og:title。
- **恢复视频上的保存按钮**：HLS/DASH 的 blob/MSE `<video>` 现在也有自己的悬浮「保存视频」按钮。点击时用稳定的视频 contextId 精确解析到后台映射的流，而不是靠页面标题或直接下载 blob；没有真实可保存流的 blob-only 视频仍不会留下按钮。
- 不透明视频页上，多出来的网络流预加载不再伪装成额外视频行；仅保留能与实际视频元素配对的候选。
- 修复无封面页面把当前页面 URL 误当 poster 的元数据回退缺陷。

### Tests

- 新增 x.com 源下的合成三卡片时间线 E2E：三个 blob video + 三个 HLS 请求，断言三张扩展卡片分别包含各自 @handle 与推文正文，且没有 og:title 回退、没有伪造 poster；并真实悬停/点击第二条视频上的悬浮按钮，断言创建的任务只指向第二条推文的流与标题。

[1.0.3]: https://github.com/stofancy/video-download-helper/releases/tag/v1.0.3

## [1.0.1] - 2026-12-17

### Changed

- **工具栏图标成为常驻进度面**：任务进行中直接显示蓝色百分比角标（如 `43%`）与动态 tooltip（阶段、百分比、视频标题；多任务显示平均进度）；完成后自动恢复空闲图标，不再需要打开或停留于 popup 查看进度。
- 工具栏写入统一由串行 renderer 管理：活动任务进度优先于当前页候选数量，避免页签事件覆盖下载状态；空闲时仅当前活动页保留候选数量角标。

### Fixed

- 真实 X 使用中确认：列表/搜索页只应在用户主动点击图标时才展示 popup；popup 页面是临时面板，不应作为普通标签页使用。

[1.0.1]: https://github.com/stofancy/video-download-helper/releases/tag/v1.0.1

## [1.0.0] - 2026-12-17

首个可安装的本地闭环版本（早期预览）。GitHub 仓库历史、自动化质量门禁与 Releases 从这一版开始建立；不表示已达到生产级成熟度。

### Added

- Manifest V3 扩展，Chrome 116+；只读网络嗅探 + 内容脚本媒体发现。
- 直链：悬浮按钮与 Chrome 原生下载。
- HLS 点播：本机 MediaBunny 转封装，多画质、独立音频组、标准 AES-128。
- 单 Period DASH：自研 MPD 解析、分片下载、本机合成 MP4。
- offscreen 顺序队列、任务持久化、进度、取消、重试、打开文件/定位、历史清理。
- 设置中心、深浅主题、安全文件名、目录模板、画质偏好。
- 明确拒绝并解释 DRM、直播、多 Period DASH、无清单 blob-only 等边界。
- GitHub Actions：Node 22/24 的真实 Chrome 端到端测试、构建与 tag 驱动 Releases。
- 可复用的已安装 Chrome 冒烟脚本、贡献/安全/行为准则、Issue/PR 模板与路线图。
- 13 个真实 Chromium 端到端场景、真实保存路径验证、Service Worker 重启恢复故障注入与 Windows Chrome for Testing 已安装冒烟。（v1.1.3 起仓库只保留端到端验收。）

### Fixed

- offscreen vendor 相对路径、HLS 多轨选择与码率估算、DASH composable 音视频合并、offscreen 启动握手。
- MV3 下载启动等待、engine 事件回执；Windows 全新配置首次 `chrome.downloads.download` 被浏览器静默丢失时，8 秒看门狗将任务转为可重试失败而不是永久卡住。
- DASH 的 30 秒超时现在覆盖响应体读取。
- Service Worker 在成品 Blob 已生成但 Chrome 尚未接受下载之间重启时，不再错误标记 `INTERRUPTED` 或丢失成片；从 offscreen 恢复同一 Blob，幂等处理重复 `engine.completed`，并清理无主 Blob。见 `tests/e2e/recovery.mjs`。
- 取消 HLS/DASH 任务在“正在写入文件”阶段现在会取消对应的 Chrome 下载，而不是只把扩展记录标记为已取消；取消若与 downloadId 回调并发到达也会被交接处处理。
- 测试截图默认写系统临时目录，不再把自动运行产生的非确定性图片留在 Git 工作树。

### Known limitations

- HLS/DASH 成片整体驻留内存，长视频/4K 未保证；真实站点、更多编码/音轨与跨浏览器支持未验证。详见 [ROADMAP.md](ROADMAP.md) 与 [TEST_REPORT.md](TEST_REPORT.md)。

[Unreleased]: https://github.com/stofancy/video-download-helper/compare/v1.1.5...HEAD
[1.0.0]: https://github.com/stofancy/video-download-helper/releases/tag/v1.0.0
