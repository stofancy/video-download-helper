# 验证报告

日期：2026-12-15 初测；2026-12-17 复审并重跑；2026-12-18 按用户要求整改为纯 E2E 验收；2026-12-25 增加 X 命名、真实 YouTube 媒体与 MeTube 后端验证。
环境：WSL Ubuntu；Node v25.7.0；ffmpeg / ffprobe 7.0.2。原自动化套件使用 Linux Chrome for Testing 159.0.8154.6（Playwright chromium-1255）；复审另在 Windows 的 **Chrome for Testing 159.0.8154.6** 独立配置里做了一次真实安装后验收。

> 所有测试文件、测试页面和短视频夹具均在仓库内生成。端到端测试只启动临时 Chrome 配置文件与 `127.0.0.1` 随机端口，不接触用户浏览器配置。

## 1. 结果总览

| 套件 | 命令 | 结果 |
| --- | --- | --- |
| 统一入口 | `npm test` / `npm run test:e2e` | **11 个真实 Chrome E2E 套件默认 11 路并行（约 32 秒）；仓库无单元测试、无单元门禁** |
| 下载记录全动作 | `node tests/e2e/job-actions.mjs` | **通过**：位置（原生 `downloads.show(downloadId)` 单参数、无 No matching signature toast、INFO 日志）、打开文件（原生 open Promise + 用户手势）、再次下载（新任务/downloadId/文件）、移除记录（文件保留）、清除已完成（记录清空、文件保留） |
| 真实 Chromium 扩展端到端 | `node tests/e2e/run.mjs` | **13 / 13 通过**，约 19 秒 |
| Chrome 真实保存位置检查 | `node tests/e2e/filename-check.mjs` | **通过** |
| Service Worker 重启恢复（故障注入） | `node tests/e2e/recovery.mjs` | **通过**：成品 Blob 就绪且尚未交给 Chrome 时强制停止 worker；新 worker 接管同一 Blob 并完成保存，恰好 1 个可播放文件；同时断言活动期间工具栏图标真实显示百分比角标与动态 tooltip |
| X 多视频归属 + 独立缩略图 + 覆盖层上的悬浮按钮（合成 x.com 源） | `node tests/e2e/x-attribution.mjs` | **通过**：3 条 blob video + 3 条 HLS 请求分别归属到各自 @handle、正文与各自 poster（非共享 logo）；每个 video 上有拦截指针的透明层，先断言 `elementFromPoint` 命中覆盖层，再以真实指针坐标悬停并点击第二条视频的悬浮按钮，创建任务只指向第二条推文的流；focused permalink 视频在 article 外仍正确归属 @solo_dev |
| X 延迟到达的 HLS 映射（悬停早于清单） | `node tests/e2e/x-attribution.mjs` 延迟子场景 | **通过**：首次指针在覆盖层上悬停时无 HLS，断言不显示假按钮；1.5s 后页面才请求清单，不移动鼠标等待静默重试显现按钮，真实点击创建对应 @late_dev HLS 任务。v1.1.4 的持久 false 缓存会永久隐藏，v1.1.5 修复 |
| X portal 视频命名回归 | `node tests/e2e/x-naming.mjs` | **通过**：视频被 portal 到推文 article 外时仍按几何归属作者/正文，无正文帖回退 `@handle 的视频`，聚焦弹窗按 status 归属，无上下文行生成不同回退名，任务文件名为作者+正文而非 `X.mp4` |
| 本机 MeTube 后端集成（YouTube） | `node tests/e2e/meetube.mjs` | **通过**：设置启用/连接测试、Chrome HttpOnly YouTube Cookie 经 Netscape 格式上传 `/upload-cookies` 并更新 `/cookie-status`、SABR-only 页面在 MeTube 模式产生候选、画质 `720` 映射 `/add`、进度轮询到 `finished` 并回写文件名/大小、浮窗直接保存走 `best`、取消调用 `/delete`、上游失败透传 |
| Bilibili / YouTube 站点适配（合成真实站点页面、本地媒体服务器） | `node tests/e2e/site-adapters.mjs` | **10 / 10 通过**：Bilibili DASH、DNR 限扩展且清理、Range 206、稳定键重试、试看拒绝、付费/充电标记但当前会话完整流可保存；YouTube HLS/自适应/渐进式成功、自适应 360p 优先于低清 HLS 180p、令牌过期重试、SABR/仅签名/机器人 0 候选/0 任务/0 媒体请求 |
| 视频浮窗清晰度选择 | `node tests/e2e/overlay-quality.mjs` | **通过**：悬停只显示“最高/最小”占位且无新增探测请求；仅聚焦/移入/按下控件才加载选项；默认尊重 best/smallest 设置；显式选 180p 只下载低档；HTTP HLS 清单源按需加载；首次探测 503 后占位保留、服务恢复后重新聚焦可重试并保存成功 |
| 打开文件用户手势与权限 | `node tests/e2e/open-file.mjs` | **通过**：manifest 声明 `downloads.open`；包裹原生 `chrome.downloads.open(savedDownloadId)` 记录调用（不再整体替换成 spy），断言在 popup 真实点击手势内、`navigator.userActivation.isActive===true` 且原生调用 `resolved`、无权限错误；同时验证扩展页面伪造 engine 事件返回 `FORBIDDEN` |
| 超大 HLS 预算拦截 + 失败回执 + 覆盖后重试 | `node tests/e2e/budget-guard.mjs` | **通过**：真实页面声明 4 Gbps × 3 s；默认 1 GB 时任务 `failed/SIZE_BUDGET_EXCEEDED`，工具栏红色 `!`，打开 popup 后清除；**0 个 `.ts` 请求、0 个文件**。popup、浮窗及重试入口拒绝时均显示错误 toast（非成功文案）、保留可重试失败记录；解除预算后重试下载分片并落盘 1 个可播放 H.264+AAC/640×360/3 s MP4 |
| 真实公网媒体与 MeTube | 临时脚本 + 真实 Docker 容器 | Bilibili 普通投稿 360p 完整下载；真实 YouTube 直连 360p 与真实 HLS 240p 经扩展引擎保存；真实 MeTube 容器 + 真实 YouTube 页面经扩展任务完成 360p 下载（9,174,829 字节）；容器压缩约 284 MiB、占盘 1.08 GB、空载内存约 160 MiB，完成后约 389 MiB |
| Windows 已安装扩展冒烟（额外） | `VDH_CDP=… VDH_DOWNLOAD_DIR_WSL=… npm run test:installed` | **通过**：直链 / HLS 180p / DASH 分离轨均落盘；额外复现并覆盖了全新配置首次下载超时的重试路径（§3.4） |

端到端全程：**无未捕获的扩展页面异常，无 service worker 未处理错误**。

## 2. 验收政策：只用端到端交付

- **禁止单元测试**：`tests/unit/` 及所有纯函数/mock 单测已删除；不安装只为单测服务的依赖；源码包不再包含单测目录。
- **唯一自动化门禁**：`npm test` 与 `npm run test:e2e` 等价，运行真实 Chrome 扩展的 E2E 与构建；CI / Release 不再有 `Unit tests` 步骤。
- **验收条件从用户结果倒推**：
  1. 成功：从真实页面/真实点击开始，完成真实任务，文件实际落盘，由 `ffprobe` 验证编码/尺寸/时长，并核对用户可见状态；
  2. 失败：必须能观察到明确原因/工具栏或弹窗状态，同时断言不得发生的副作用（例如超预算任务必须 0 媒体分片请求、0 文件）；
  3. 不接受：只断言内部函数返回值、mock 对象、内部调用次数，或只给日志而没有最终产物/用户边界证据。

## 3. 端到端核心路径（13）：真实 Chrome 中的用户路径

测试基础设施：[`tests/e2e/harness.mjs`](tests/e2e/harness.mjs) 以 `--headless=new` 启动临时 Chrome，再经 CDP 连接，加载 [`extension/`](extension/)，真实运行 service worker、offscreen 文档和内容脚本。测试服务器 [`tests/e2e/server.mjs`](tests/e2e/server.mjs) 支持 Range 请求与可控延迟（只在测试内）。

| # | 场景 | 验证内容与独立证据 | 结果 |
| --- | --- | --- | --- |
| 1 | 直链页面悬浮按钮 | 悬停 640×360 `<video>` 后按钮可见；真实点击；任务 `completed`；实际文件 775,369 字节；ffprobe：H.264 640×360 + AAC，3.000 s；默认文件名 `Video Download Helper/山野与落日 · 第一集.mp4` | ✅ |
| 2 | 弹窗直链与下载记录 | 卡片标题/封面/MP4/640×360/0:03/757 KB 正确；点击「保存视频」自动切到下载记录，任务卡从进度变为已完成，展示「打开文件 / 位置 / 再次下载 / 移除」 | ✅ |
| 3 | HLS 两档画质，选 180p | 页面拉取主清单及两个子清单后，角标仍为 1（子清单被折叠）；打开画质面板得到 360p / 180p、2.1 Mbps / 310 Kbps、H.264 + AAC、≈765 KB / ≈114 KB；保存 180p 后 ffprobe：**320×180**、H.264 + AAC、119,121 字节；服务器请求日志确认下载了 `lo/seg_001.ts` 而**没有**请求 `hi/seg_001.ts` | ✅ |
| 4 | HLS 默认最佳画质 | 点击主按钮「下载最佳画质」；任务自动选择 `hls:1`，完成时写回 `variantLabel=360p`；ffprobe：**640×360**、H.264 + AAC；下载 360p 分片 | ✅ |
| 5 | HLS 独立音轨组 | 主清单通过 `EXT-X-MEDIA` 引用独立音频清单，与视频清单一起加载但折叠为 1 个候选；合并选中文档视频+配对音轨；ffprobe：640×360、H.264 + AAC；服务器请求日志同时出现 `video/seg_001.ts` 与 `audio/seg_001.ts` | ✅ |
| 6 | HLS AES-128 | 使用标准 `EXT-X-KEY:METHOD=AES-128,URI=…` 加密舱具；从本机请求公开 `key.bin`，成功解密并输出 640×360/H.264+AAC/3 s MP4；密钥文件与全部分片均来自 `127.0.0.1` | ✅ |
| 7 | DASH 分离音视频 | 页面加载 `manifest.mpd`；弹窗列出 360p / H.264+AAC / ≈753 KB；下载 SegmentTemplate + SegmentTimeline 的 init 与分片（视频轨 + 音频轨）；ffprobe：640×360、H.264 + AAC、3.000 s、773,643 字节；确认请求了 `init-stream0/1.m4s` 与 `chunk-stream0/1-00001.m4s` | ✅ |
| 8 | 仅 blob: 边界 | 页面用 XHR 下载完整 MP4 后赋给 `<video>` 为 blob；无候选、角标为空、悬停不显示悬浮按钮；弹窗空状态标题「检测到视频，但还没有可保存的流」，提示「1 个 blob: 视频」；截图 | ✅ |
| 9 | 空状态与无效标签 | 无视频页面：0 卡片、0 候选、无 blob 提示；显式不存在的 tabId：显示「读取当前页面失败」，后台不再抛未处理异常 | ✅ |
| 10 | 设置持久化与生效 | 填 `Clips/2026`、模板 `{title} · {quality}`，预览 `Clips/2026/山野与落日 · 第一集 · 1080p.mp4`；点击 token 可插入变量；关闭悬浮按钮、选最小画质、保存；storage 中值正确；已有页面 storage.onChanged 后悬浮按钮消失；新 HLS 弹窗主按钮变为「下载最小画质」；生成浅/深设置页截图 | ✅ |
| 11 | 取消、重试与真实画质命名 | 服务端把 `/media/dash/` 每个请求延迟 650ms；启动 DASH 任务，点击「取消」→ 任务终态 `canceled`；取消延迟，点「重试」→ 新任务 `completed`；ffprobe 640×360 H.264+AAC；真实画质写入文件名：`Clips/2026/DASH 分离轨示例 · 夏夜列车 · 360p.mp4`（`source.variantId=dash:0`、`variantLabel=360p`） | ✅ |
| 12 | 恢复默认、深色弹窗、清理历史 | 设置页恢复默认并保存：storage 回到默认值，预览 `Video Download Helper/山野与落日 · 第一集.mp4`；深色弹窗截图正常显示卡片；下载记录页点击「清除已完成」后 jobs 为空；已下载文件仍在磁盘，确认清理只动扩展历史 | ✅ |
| 13 | 全程未捕获扩展页面异常 | `pageErrors` 断言为空 | ✅ |

### 3.1 真实 Chrome 保存位置检查

`node tests/e2e/filename-check.mjs` 用独立临时 Chrome + 原始 CDP 驱动（不使用 Playwright 的下载拦截），通过 Chrome 默认下载目录偏好设置验证实际写入：

```text
PASS real Chrome download destination: Video Download Helper/山野与落日 · 第一集.mp4 (775369 bytes, 3.000000s)
```

这补足了 Playwright/CDP 下载测试目录的局限：主端到端套件为便于收集文件使用 CDP 的 `Browser.setDownloadBehavior`，不保留目录层级；而该检查确认了 **Chrome 在实际用户路径下会按扩展提供的文件名和子目录保存**。它同时用 ffprobe 验证命名产物是 H.264 640×360 + AAC / 3.000 s。

### 3.2 端到端测试发现并修复的真实问题

- offscreen 入口模块的 vendor 相对路径错误 → `engine.inspect` 连接失败；修复为 `../../vendor/mediabunny.mjs`，并加启动 ping 握手；
- HLS 多画质下，MediaBunny 默认只处理 primary 轨，选低画质时 0 个输出轨 → `tracks:'all'` + 精准匹配变体/配对音轨；测试证明切换 180p 后实际输出 320×180；
- HLS 估计码率重复累加音频导致 360p 显示 4.18 Mbps、180p 显示 2.1 Mbps → 使用变体自身 BANDWIDTH，修正为 2.1 Mbps / 310 Kbps；
- 弹窗卡片的复制/移除图标在 420px 宽度下被裁切 → 移到右上角工具区并自动换行标题；
- 卡片入场动画导致快速截图时卡片暂时不可见 → 改为纯位移、不改变可见性；
- blob-only 空状态步骤过多导致「重新扫描」按钮被底部遮挡 → opaque 状态隐藏通用步骤并允许滚动；
- 关闭标签页时后台因 `chrome.tabs.get` 抛错污染控制台 → 返回结构化 `NO_TAB`，测试结束无未处理错误。
- **2026-12-17 复审发现 1：全新 Windows Chrome for Testing 配置偶尔永久丢失首次下载调用。** 用包装器仅记录而不改变参数，观察到 `chrome.downloads.download` 已被调用但回调从未触发、`chrome.downloads.search` 里也没有对应 item；在全新配置上直接调用 Promise 版 API 也出现 3/4 次超时，几次成功则立即完成，因此不是本扩展回调封装独有的问题。修复采用面向用户的防护：非 `saveAs` 调用 8 秒未获 Chrome 接受就终结为失败任务（`DOWNLOAD_START_TIMEOUT` /「浏览器未接受下载请求，请重试。」），不再让 UI 永远停在「正在加入…」；真实 popup 点击「重试」后同环境立即成功。**未在长期使用的正式版 Chrome 主配置复现，不能把该环境现象推广为所有正式版问题。**
- **复审发现 2：启动任务虽然已在代码里 await，但事件生命周期不够显式。** `enqueueJob` 改为 await 下载真正被 Chrome 接受（或 offscreen 接受任务）；`engine.*` 事件处理通过 `return true` + 明确回执保持 MV3 消息通道，让落盘与 `chrome.downloads.download` 处理处于同一生命周期。此项是并发/生命周期加固，不能单独解释发现 1 的浏览器回调丢失。
- **复审发现 3：DASH 的 30 秒超时原先只覆盖到响应头。** `fetchWithTimeout` 在 `fetch()` resolve 后即清定时器，随后 `response.text()/arrayBuffer()` 若卡住可以无限等待。重构为 `withFetchTimeout`：定时器覆盖响应体读取，并区分外层取消、超时、其他网络错误。**此分支尚无自动化回归夹具**，由静态审查与代码语法/全套件回归覆盖。
- **复审发现 4：成品 Blob 在 Service Worker 重启窗口内会丢失。** 旧 `reconcileJobsOnStartup` 把仍在 offscreen `blobs` 中的任务也标成 `INTERRUPTED` 并释放结果。修复为 engine 状态返回现成 Blob 的元数据/URL，新 worker 幂等接管、写回实际画质文件名并交给 Chrome；只释放没有活跃任务认领的 Blob。见 §3.5。
- **复审发现 5：取消 HLS/DASH 在“正在写入文件”阶段不会取消 Chrome 下载。** 旧逻辑按媒体类型分支，流任务已有 `downloadId` 时仍只调用 engine cancel 并最终把 UI 标成已取消，文件却可能继续写入。现在凡已有 `downloadId` 一律调用 `chrome.downloads.cancel`；若取消恰在 engine 已完成后、Chrome 返回 id 之前到达，交接处发现 `cancelRequested` 后立即撤销新下载。现有取消/重试 E2E 通过；写入阶段的定向故障注入仍列在路线图。
- **1.0.1 产品修正：下载进度从弹窗移到工具栏图标。** 真实 X 下载成功后复盘：popup 只能在用户点击时查看，把状态关在第二界面里是错误的产品层级。新增 `shared/toolbar.js` 纯状态模型与后台串行 renderer；活动任务以蓝色百分比角标和动态 tooltip 全局优先显示，结束后恢复空闲候选计数。故障注入测试在任务停在 `saving` 时读取真实 `chrome.action`，断言百分比、阶段/标题 tooltip 与蓝色背景；原有 13 条 E2E 继续通过。

### 3.3 测试截图

以下图片已提交供文档展示。测试默认写入系统临时目录；需要有意刷新时运行 `VDH_SCREENSHOT_DIR="$PWD/docs/screenshots" npm run test:e2e`：

- [popup-media-light.png](docs/screenshots/popup-media-light.png)、[popup-media-dark.png](docs/screenshots/popup-media-dark.png)
- [popup-quality-tray.png](docs/screenshots/popup-quality-tray.png)、[popup-dash-quality.png](docs/screenshots/popup-dash-quality.png)
- [popup-jobs-light.png](docs/screenshots/popup-jobs-light.png)
- [popup-blob-boundary.png](docs/screenshots/popup-blob-boundary.png)、[popup-empty.png](docs/screenshots/popup-empty.png)
- [options-light.png](docs/screenshots/options-light.png)、[options-dark.png](docs/screenshots/options-dark.png)
- [overlay-hover.png](docs/screenshots/overlay-hover.png)、[overlay-saved.png](docs/screenshots/overlay-saved.png)

### 3.4 安装后的真实 Windows Chrome 验收（2026-12-17 复审补充）

**安装方式与边界。** 正式版 Chrome 158（机器上用户日常浏览器）从 137+ 逐步限制、142+ 停用 `--load-extension`：独立配置实测没有加载本扩展，也没有改动用户的日常 Chrome 配置。随后从官方 Chrome for Testing 下载 Windows x64 159.0.8154.6，复制生产 `extension/` 到 Windows 本地目录，在专用的 `cft-profile` 中加载。该浏览器是本任务自己的可见测试窗口，`chrome://extensions` 的 `developerPrivate.getExtensionsInfo` 返回：

```text
name: Video Download Helper    state: ENABLED    location: UNPACKED
manifestErrors: 0               runtimeErrors: 0
```

截图为 [chrome-windows-extensions-installed.png](docs/screenshots/chrome-windows-extensions-installed.png)。

**驱动方式。** 使用不注入任何下载拦截的原始 CDP 脚本 [installed-chrome-smoke.mjs](tests/e2e/installed-chrome-smoke.mjs)。测试下载目录显式指定为临时测试配置下的 `downloads`（由一次性 Chrome profile 的下载目录偏好控制），不写默认用户下载目录。测试夹具仍全部在 `127.0.0.1` 随机端口。

| 验收项 | 结果 | 落盘与独立验证 |
| --- | --- | --- |
| 扩展安装/运行状态 | ✅ | ENABLED / UNPACKED；0 manifest/runtime errors |
| 直链：真实悬浮按钮 | ✅ | 任务 `completed`；Windows 实际路径 `…\downloads\Video Download Helper\山野与落日 · 第一集.mp4`；775,369 B；ffprobe H.264 640×360 + AAC，3 s |
| HLS：真实 420×600 popup 展开画质并点 180p | ✅ | 2 个变体可见；保存 `hls:2` → `variantLabel=180p`；实际 `…\HLS 多画质示例 · 海边小镇.mp4`；119,121 B；ffprobe H.264 320×180 + AAC，3 s；断言未请求 360p 后续分片 |
| DASH：真实 popup 点「下载最佳画质」 | ✅ | 实际 `…\DASH 分离轨示例 · 夏夜列车.mp4`；773,643 B；ffprobe H.264 640×360 + AAC，3 s |
| 冷启动首次下载丢失的恢复 | ✅（手动故障路径） | 全新配置第一击：8 秒后任务为 `failed / DOWNLOAD_START_TIMEOUT`，popup 显示明确错误与「重试」；点击「重试」创建新任务并 `completed`，落盘 775,369 B 可播放。随后同一配置独立全量重跑三项均一次通过。 |

实际 popup 渲染：[chrome-windows-popup-hls.png](docs/screenshots/chrome-windows-popup-hls.png)、[chrome-windows-popup-jobs.png](docs/screenshots/chrome-windows-popup-jobs.png)。

**还没证明：** 该 Windows 验收只覆盖本地夹具的直链/HLS/DASH，不等于真实站点（尤其 X）在 Windows 上的兼容性；仍通过打开扩展 popup 页面（带 tabId）驱动而非系统鼠标点击工具栏图标；没有验证正式版 Chrome 主配置手动点「加载已解压的扩展程序」的 GUI 流程（Computer Use 对该应用的授权请求超时，未绕过）。测试期间 Chrome 曾短暂把探测文件写入测试机的默认 Downloads；已按创建的精确文件名清理并确认无残留，未动原有文件。

### 3.5 Service Worker 重启恢复故障注入（2026-12-17 复审修复）

脚本：[recovery.mjs](tests/e2e/recovery.mjs)，已纳入 `npm run test:e2e`。

1. 运行真实扩展并打开 DASH 夹具，临时在 service worker 内把 `chrome.downloads.download` 换成只记录、不调用原生实现的闸门（仅当前临时 profile 的注入，不修改扩展代码）。
2. 从真实 popup 点击保存；轮询持久化记录直到任务为 `saving`、`downloadId=null`、`totalBytes=773643`，并确认闸门收到一个扩展源 `blob:` URL。此时 offscreen 已有成品，旧 worker 卡在交接，重启窗口被稳定复现。
3. 通过页面级 CDP `ServiceWorker.stopWorker` 只停止扩展 service worker，确认状态变为 `stopped`；offscreen 与 Blob 不在停止范围内。
4. 打开扩展页面产生新事件唤醒新 worker。它从 `engine.state` 读到现成 Blob，按同一任务继续交给 Chrome。断言任务原 id 最终 `completed`、`error=null`、有真实 `downloadId`；测试临时下载目录里恰好一个 773,643 字节文件；ffprobe：H.264 640×360 + AAC，3 s；无 service worker 错误。

旧实现同一注入会得到 `failed / INTERRUPTED`、`blobUrl=null`、0 个文件（已实际复现）；修复后通过。恢复逻辑也保证重复的 `engine.completed` 不会创建第二个下载。

### 3.6 X 不透明视频上下文归属、缩略图与悬浮按钮（v1.1.2）

真实使用 X 时观察到：单帖下载成功，但 blob/MSE 视频没有可直接读取的 HTTP DOM 源，网络侧 HLS 候选只能回退到页面 og:title；搜索结果页甚至会把多条不同作者的视频都显示为同一个搜索页标题。

修复分两层：内容脚本为没有 HTTP 来源的 `<video>` 收集局部上下文（推文所属 `article` 的 @handle + 正文摘要，截断并清洗）；后台按视觉顺序把这些上下文与网络侧 HLS/DASH 候选一一对应。另修复无封面页面把当前 URL 当 poster 的回退错误。

确定性回归脚本：[x-attribution.mjs](tests/e2e/x-attribution.mjs)。在隔离 Chrome 中把 `https://x.com/x-attribution-fixture` 的文档与三个 HLS 路径全部由 Playwright route 本地应答，不向 x.com 发真实请求。页面包含三条带 `data-testid="tweet"`、`User-Name`、`tweetText` 与 blob `<video>` 的卡片，脚本按顺序请求三条 HLS。扩展弹窗恰好出现 3 张 HLS 卡片，分别包含各自的 `@handle` 与正文，且不含共享 og:title；注册表中三个不透明视频的 poster 均为空。每个 `<article>` 还带不同的 `tweetPhoto` 图片，断言三个不透明视频上下文分别拿到各自的 poster，绝不是页面级共享 X logo。合成页面随后在每条 `<video>` 上覆盖透明 `.click-layer` 模拟真实播放器控件层，先断言指针命中的是该覆盖层而非 video，再按真实鼠标坐标移动；v1.1.4 改用根节点 `pointermove` 几何命中后才通过（旧 mouseenter 实现会失败）。后台通过 `content.canQuickSave` 确认第二条 contextId 可保存后按钮显现；真实点击该按钮，创建的任务 `source.url` 只匹配 `bob-hls.m3u8`，标题包含 `@bob_clips` 与该条正文。测试再打开 focused permalink 变体：唯一推文正文/作者在 article 中，而 blob video 在 article 外；扩展仍正确得到 `@solo_dev：…`，且没有共享封面。测试已纳入 `npm run test:e2e`。

### 3.6.1 悬停早于流映射的 X 悬浮按钮（v1.1.5）

真实时间线先渲染 blob 视频、稍后才发起 HLS 请求。若用户第一次移动鼠标时清单尚未登记，`content.canQuickSave` 返回 false；v1.1.4 把这个 false 永久缓存，之后只在原生 video `mouseenter` 时重置，而真实 X 的透明控制层使该事件永远不触发。v1.1.5 改为：未确认前不乐观显示；失败后记录冷却期，对停留指针每 1.5 秒静默重查，新的指针移动在冷却期后立即重查，确认后才显示。

E2E 的 `/late_dev/status/54321` 页面先只生成 blob video，1.5 秒后才 `fetch(late-hls.m3u8)`；测试把真实鼠标移至覆盖层中心并等待 400ms，断言按钮不存在（不显示假按钮）；等扩展 tab registry 真正记录到该清单后，不移动鼠标等待按钮自行显现，再点击并断言创建了 `@late_dev` 的 HLS 任务。旧的持久 false 缓存会卡死，v1.1.5 通过。验证边界仍是合成 x.com 源，不代表已在真实登录 X 时间线逐条验证。

**验证边界：** v1.0.1 真实 X 下载是实网证据；v1.1.2 归属、独立缩略图与悬浮按钮由本地合成 x.com 源回归验证。自动化当时用户正在使用日常 Chrome，未抢占其窗口做第二次真实 X 操作；真实时间线（尤其懒加载/虚拟列表及视频顺序变化）仍应纳入后续人工/公开样例验收。无公开流的 blob-only 夹具仍由原 E2E 断言：不会留下悬浮按钮或假候选。

### 3.7 已保存文件打开手势（v1.0.4）

真实用户反馈：任务显示已保存，点击「打开文件」却 toast `无法打开文件：User gesture required`。根因是 popup 把 `jobs.open` 发给 service worker，后者调用 `chrome.downloads.open(downloadId)` 时已丢失触发点击的用户激活。

修复：popup 的点击处理器在第一个 await 之前、仍在原生用户手势内直接调用 `chrome.downloads.open(savedDownloadId)`；service worker 不再转发打开动作。

回归脚本：[open-file.mjs](tests/e2e/open-file.mjs)。真实走完浮层直链保存，打开 popup 下载记录；断言 manifest 含 `downloads.open`，将原生 `chrome.downloads.open` 包裹为记录器（并非替换实现），真实点击「打开文件」，断言调用恰好一次、downloadId 等于任务保存的 ID、`navigator.userActivation.isActive === true` 且原生调用 resolved、无权限错误。此前只替换为 spy 的测试曾掩盖 manifest 缺少 `downloads.open` 权限。

### 3.8 长流媒体预算保护（v1.1.0）

针对 P0 #4：HLS/DASH 输出整体在内存中组装，用户可能在不知情时启动数 GB 的 4K 任务。v1.1.0 增加设置项 `maxStreamMegabytes`（256/512/1024/2048/0，默认 1024 MB）。v1.1.3 起预检改为 **manifest-only**：HLS 只读取主清单与目标媒体清单的 BANDWIDTH / EXTINF 时长，DASH 只读 MPD；在 `engineStart` 前计算预计字节数，超限直接 `failJob(SIZE_BUDGET_EXCEEDED)`，不请求任何初始化或媒体分片。错误文案同时显示预计大小、上限与可行动建议。直链不受限。

**E2E 抓到真实缺陷：** 初版预算 E2E `budget-guard.mjs` 在真实 Chrome 发现旧预检调用 `engineInspect`（MediaBunny 探测轨）已经请求了 1 个 `.ts`，与“下载分片前拒绝”的声明不符。初始单测无法发现这个网络副作用。改成只读清单计划后同一 E2E 通过：

- 声明 4 Gbps × 3 s 的 `/oversize.html` 候选在默认 1 GB 上限下失败，错误码 `SIZE_BUDGET_EXCEEDED`、无 downloadId；
- 服务端请求日志断言 `.ts` 分片为 0，下载临时目录为空；
- 真实工具栏 `getBadgeText/getTitle/getBadgeBackgroundColor` 显示红色 `!`、下载失败标题与 RGB(217,48,37)，打开 popup 读取任务详情后 `!` 被清除；
- 在真实 options 表单把上限设为不限制并保存，点击失败任务的「重试」，真实下载分片、落盘恰好一个 MP4，ffprobe 为 H.264 640×360 + AAC、时长 3 s。

验证边界：真实 E2E 只覆盖 4 Gbps HLS 的超限拒绝与解除限制重试；DASH 预算估算仍由代码路径覆盖，尚无独立超限 DASH 夹具；也未证明 256–2048 MB 内一定不会内存不足。该保护是边界护栏，不是流式内存架构。

### 3.9 工具栏终态反馈（v1.1.1）

进度只在运行时有意义；用户关闭 popup 后仍需要知道任务最终成功或失败。新增内存态 notice：Chrome 下载完成时工具栏绿色 `✓` +「已保存到下载目录 — 标题」，5 秒或切换到其他页面即清除；失败时红色 `!` +「下载失败 — 标题」，持续到用户打开 popup 查询 `jobs.list`（或启动新任务/取消）。活动任务始终优先，不会因为一个旧失败遮住新的进度。

`open-file.mjs` 在真实完成下载后读取 `chrome.action.getBadgeText/getTitle`，断言绿色 `✓`/颜色与已保存文案；`budget-guard.mjs` 在真实超预算失败后断言红色 `!`、失败标题与颜色，打开 popup 后清除。这样成功和失败两条终态反馈都由真实 Chrome 的端到端路径验收。

### 3.10 Bilibili / YouTube 站点适配（Unreleased，真实 Chrome E2E 10/10）

`tests/e2e/site-adapters.mjs` 使用 Playwright 路由提供规范 `bilibili.com` / `youtube.com` 页面与公开 API/`ytInitialPlayerResponse` JSON；媒体字节由测试内本地 HTTP 服务器提供，因为 offscreen 引擎发出的请求不经 Playwright 路由。没有请求发往真实站点。

| 场景 | 验证内容与独立证据 | 结果 |
| --- | --- | --- |
| Bilibili 公开 DASH 适配 | 公有 `view` + `playurl` 夹具返回 360p/480p 的 H.264/HEVC/AV1 与两档 AAC；弹窗只列去重后的 480p/360p 且显示 `H.264 + AAC`（同分辨率保留 H.264）；选择 360p 只请求 360p 视频与最佳 AAC 音频；媒体服务器强制要求 `Referer: https://www.bilibili.com/`，主镜像 503、备份 `/mirror-ok/` 返回真实 fMP4 并支持 Range 206；任务执行时 DNR 会话规则限定 `tabIds:[-1]` 与 `resourceTypes:['xmlhttprequest']`，本地探针页发往同一 CDN 的页面请求 Referer 未被改写；全部任务结束后规则清空；ffprobe 输出 H.264 640×360 + AAC、约 3 s | ✅ |
| Bilibili 稳定轨道身份与重试 | 独立 `BV1STABLE01` 夹具首次让 360p 分片 503 使任务失败；交换 `playurl` 中 360p/480p 顺序并恢复 CDN，重新扫描后重试只请求 `/flaky-ok/h264-360.m4s` 且 ffprobe 640×360；任务 `source.url` 为规范页面；旧数组下标实现会错取 480p | ✅ |
| Bilibili 试看片段 | `BV1TRIAL001` 夹具在 `playurl` 返回 `is_preview:1` 与短试看时长；0 候选、0 任务并展示说明 | ✅ |
| Bilibili 付费/充电标记完整流 | `BV1PAID0001` 的 `view` 带 `is_upower_exclusive/is_paid/rights.pay` 等标记，但当前会话 `playurl` 返回完整正片；真实保存 360p 并与 ffprobe 验证通过 | ✅ |
| YouTube HLS | 页面内联 `var ytInitialPlayerResponse = {…hlsManifestUrl}`，从候选/画质到真实 HLS 转封装；弹窗列出 2 档，选择 `hls:1` 输出 ffprobe H.264 640×360 + AAC；任务只落盘规范 watch 页面 URL，不含清单路径；真实 YouTube 仍仅验证拒绝，成功由合成 E2E 验证 | ✅ |
| YouTube HLS 令牌过期重试 | `YTHLSRETRY1` 首次 token=first 完成任务，任务记录与 `chrome.storage.local` 不含 `/yt-hls-retry/` 或 token；切到 token=second、重新扫描后重试，旧 token 被拒，重试请求 `?token=second` 再次产出 ffprobe 可播放文件 | ✅ |
| YouTube 自适应直连 | 页面 `adaptiveFormats` 提供无签名 AVC 360p 与 AAC 直接 URL（含 AV1/Opus 干扰项）；弹窗显示 360p `H.264 + AAC`，本机下载合并输出 ffprobe 单视频 H.264 640×360 + 单音频 AAC；任务 `provider=youtube` | ✅ |
| YouTube 渐进式 MP4 | `formats` 提供无签名、内嵌音轨完整 MP4 直连 URL；同一 DASH 单文件计划保留内嵌音轨，ffprobe 单视频 H.264 640×360 + 单音频 AAC | ✅ |
| YouTube 自适应优先 | 页面同时提供低清 HLS（180p）与更高自适应直连（360p）时选择 `kind=dash`，画质列表只显示 360p，保存产物 ffprobe 为 640×360 H.264 + AAC | ✅ |
| YouTube 失败路径 | SABR-only（含渐进格式同时带 `signatureCipher` 的混合响应）、仅 `signatureCipher`、`LOGIN_REQUIRED` 机器人验证三个合成页面：0 候选、0 任务、0 媒体请求，并展示具体原因（`SABR`/`签名`/`机器人`） | ✅ |

**当前范围说明**：扩展内当前保存页面返回标准 HLS 或无签名直连的 YouTube 视频；仅返回 SABR、签名或机器人/登录/内容验证时会明确失败。真实 YouTube 直连自适应 360p 与真实 HLS 240p 已用真实媒体地址经扩展 offscreen 链路保存并 ffprobe 校验；完整 YouTube 支持将由多客户端 InnerTube、签名/n-sig、PO Token、SABR 以及可选的本机 Docker yt-dlp 后端继续扩展。

**消融实验（临时扩展副本，不进入生产构建；历史记录）**：把 `tab-registry` 的站点结果固定为 `null` 后，Bilibili 与 YouTube HLS 用例均因无候选失败；让 `installBilibiliRefererRules` 立即返回 0 后，Bilibili 用例因 CDN 403 失败为 `PART_HTTP`；让 `fetchResourceWithRetry` 只使用第一个 URL 后，Bilibili 用例因主镜像 503 失败为 `PART_HTTP`。当前完整实现对应 9/9；问题定义、方案比较和命令见 [`docs/SITE-SUPPORT.md`](docs/SITE-SUPPORT.md)。

### 3.11 视频浮窗清晰度选择（Unreleased，真实 Chrome E2E）

`tests/e2e/overlay-quality.mjs` 使用本地 `overlay-quality.html`（blob `<video>` + 真实两档 HLS 请求）、`overlay-http-hls.html`（`<video src>` 直接指向 HTTP HLS 清单）与真实 Chrome 扩展，覆盖：

1. **仅悬停不探测**：默认偏好 best 时悬停视频，按钮旁只显示“最高”占位（输入值为空）；等待 650ms 断言服务器请求数不变，未触发清单/密钥/分片探测。聚焦清晰度控件后加载 `360p/180p`，默认选中 `hls:1`，直接保存产出 640×360 H.264+AAC MP4（`preference=best`）。
2. **显式选档**：同一 best 偏好的新页面聚焦加载后选择 `180p`（`hls:2`）并保存，ffprobe 为 320×180、文件 <150 KB，且之后不再请求 360p 后续分片。
3. **未显式选档尊重已保存偏好**：通过真实设置页切到 smallest 后，新页面悬停只显示“最小”占位；不聚焦、不打开控件直接点击保存，任务 `preference=smallest`、最终 `variantId=hls:2`、ffprobe 320×180。
4. **HTTP 清单源**：`<video src="/media/hls/master.m3u8">` 即时显示保存按钮与占位；后台确认是流；聚焦后才加载 `360p/180p`，选 `hls:2` 保存成功并 ffprobe 320×180。
5. **临时探测失败可重试**：首次聚焦探测注入 master 503，后台记录 `inspect.ok=false`；占位仍为“最高”、保存按钮保留。清除故障后移出再进入并聚焦同一播放器，重新加载选项（默认 `hls:1`），选 `hls:2` 保存成功。加载选项后 `quickDownload` 携带 `mediaKey`，后台校验 `mediaKey===chosen.url`，映射中途变化返回 `VARIANT_GONE`。

`site-adapters.mjs` 的 Bilibili 浮窗用例同步改为：悬停只出现“最高”占位，聚焦后才加载 `480p/360p` 并默认最高 `480p`，保存任务携带稳定 `dash:bili:32:852x480:avc`。

可访问性/交互：控件位于扩展自己的 open shadow root 内，使用原生 `<select>` 与 `aria-label="下载清晰度"`；指针/焦点移入保持浮窗显示，选择变化不触发保存，只有点击「保存视频」才提交任务。

## 4. 产物验证口径

- 所有输出文件都从 Chrome 下载实际写入的 `savedPath` 读取，而不是内存中的预期；
- ffprobe 要求 `streams` 同时包含 `h264` 视频与 `aac` 音频，宽度/高度与所选画质完全一致，时长与源 3 秒相差 <0.08 秒；
- HLS 低画质额外断言实际文件大小 <150 KB，并检查 HTTP 访问日志确认未下载未选变体的后续分片；
- DASH 额外断言文件 >700 KB 并确认 init/音频与视频分片均被请求；
- 取消后检查任务终态 `canceled`，重试后检查新任务（不同 id）`completed` 及产物；
- 历史清理后检查 storage 中 jobs 为空、磁盘文件仍存在；
- 真实保存路径检查不经过测试框架的下载目录重定向，直接读取下载目录。

## 5. 真实公网媒体探测（非确定性，不计入 13 条）

以下探测通过同一个扩展（相同后台/offscreen 引擎）发起，仅用于验证标准清单在真实网络中的可用性。公网地址与内容可能在将来变化；测试套件不依赖公网。

| 探测 | 结果 |
| --- | --- |
| Mux HLS 主清单 `https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8` | `media.inspect ok`；5 个画质档：1080p/6.22 Mbps、720p/2.15 Mbps、480p/0.84 Mbps、288p/0.46 Mbps、184p/0.25 Mbps；时长 634.567 s |
| Akamai DASH `https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd` | `media.inspect ok`；10 个视频档（最高 3840×2160/15 Mbps，最低 320×180/0.32 Mbps），30 fps，时长 634.566 s |
| Mux `test_001/stream.m3u8` 完整下载 | 选择最低档 416×234（H.264+AAC，清单时长 510 s）；任务 `completed`，耗时约 89.75 s；输出 **9,184,931 字节**；ffprobe：格式 duration **510.000000 s**，H.264 416×234 + AAC；实际文件由 Chrome 写入测试临时目录 |
| 真实 Bilibili 公开投稿 `https://www.bilibili.com/video/BV1GJ411x7h7/`（2026-12-18，无登录，真实 Chrome for Testing） | 候选：DASH，标题“【官方 MV】Never Gonna Give You Up - Rick Astley”；2 档实际可用画质：480p ≈25.1 MB / 360p ≈14 MB（H.264 + AAC）。选择 360p：任务 `completed`，输出 **14,715,748 字节**；ffprobe：H.264 640×360 + AAC，duration **212.31 s**，实际写入下载目录。公开 API 当时返回的最高档为 480p（未登录），未声称 1080p 可用 |
| 真实 YouTube 页面 `dQw4w9WgXcQ`（2026-12-25，本环境，无登录） | 页面返回 SABR-only，扩展候选 0、任务 0，并展示 SABR 原因 |
| 真实 YouTube 直连媒体地址（2026-12-25，通过扩展加载真实 playerResponse 格式元数据并访问真实 `googlevideo` 地址） | 解析出 144p–2160p 共 8 档；选择 360p H.264 下载并保存 **11,831,394 字节**，ffprobe H.264 640×360 + AAC、duration **213.09 s** |
| 真实 YouTube HLS 媒体地址（2026-12-25，真实 `manifest.googlevideo.com` 主清单与独立音频组） | 扩展 offscreen 识别 15 条视频轨；选择 240p H.264 合并并保存 **7,784,129 字节**，ffprobe H.264 426×240 + AAC |

真实网络全流程：通用路径完成一次真实 HLS 完整下载；Bilibili 适配完成一次真实公开投稿 360p 完整 DASH 音视频下载与合并；真实 YouTube 在本环境被机器人验证拦截，仅验证了拒绝路径（标准 HLS/无签名直连成功路径由合成 E2E 验证，见 §3.10）。

## 6. 未覆盖 / 未证明的事项

- 未做真实 Chrome Web Store 上传审核；未在 macOS 验证；Windows 已补做 Chrome for Testing 159 的已安装扩展冒烟（§3.4），但未在正式版 Chrome 158 用户主配置完成手动安装流程；
- 未测试 Bilibili/YouTube/X 登录态或受保护内容；Bilibili 普通投稿已做真实公网 360p 完整下载（§5），但番剧/付费/地区限制未验证；YouTube 真实媒体地址（直连自适应/HLS）已由本机扩展链路下载成功，但完整真实 YouTube 网页登录态流程仍需多客户端/签名/PO Token/SABR 扩展；X 的修复由本地合成 x.com 源 E2E 验收；
- 新加的 DASH 响应体超时没有自动化回归测试；下载看门狗只在 Windows CFT 全新配置的实测中触发过，Linux 自动化套件无法稳定复现该环境现象；
- YouTube 的 HLS/自适应/渐进式三条成功路径与 SABR/仅签名/机器人拒绝路径均有合成 E2E，但 DRM、直播、多 Period DASH 的完整失败端到端仍缺少真实用户路径的 E2E；
- HLS fMP4 读取器由 MediaBunny 提供，但自动化夹具只覆盖 TS 分片与 AES-128 TS；DASH SegmentList/SegmentBase 只有解析路径支持，尚无各自完整下载的端到端验收；
- 未实测超大文件导致的内存上限与崩溃恢复；已知整个成片驻留内存；
- Service Worker 重启恢复已覆盖“引擎已完成、Blob 存在但 Chrome 尚未接受下载”的故障注入（§3.5）；尚未对“引擎转换进行中 SW 重启”“Chrome 写入期间取消”“Blob TTL 恰逢长保存/恢复”和孤立 Blob 释放做同样强度的故障注入，它们目前由代码审查与现有取消/重试用例支撑；
- 真正用户从工具栏点击 action popup 的窗口挂载方式未由 Playwright 驱动（Playwright 无法点击浏览器工具栏）；测试将同一 popup 页面作为扩展页在真实 Chrome 中加载并绑定目标 tabId，所有页面/消息/下载路径一致。`page.getState` 的 active-tab 解析与 popup 页面预览回退均在共享后台代码中。
