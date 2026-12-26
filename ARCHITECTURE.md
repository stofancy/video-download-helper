# 架构说明（1.1.5 + 站点适配与 YouTube 扩展）

## 1. 总览

```text
┌──────────────────────────── 网页标签页（任意 http/https） ────────────────────────────┐
│  <video> / <source>                                                                    │
│  content.js（隔离世界）── 扫描 DOM / JSON-LD / OG → 页面元数据、标题、封面、直链候选     │
│  └─ 对每个足够大的可见视频挂悬浮「保存视频」；blob/MSE 先由后台确认可保存流与 contextId，流式候选在按钮旁先显示“最高/最小”占位，显式移入/聚焦/按下控件才探测并填充选项（与设置偏好一致） │
│  title / url / 视频播放器                                                              │
└───────────────┬───────────────────────────────────────────────▲──────────────────────────┘
                │ runtime 消息：快照 / 可保存确认 / 浮窗清晰度列表 / 快速下载 │ 只读网络请求                      │
                ▼                                               │                                   │
┌────────────────────────────────── MV3 Service Worker ──────────────────────────────────┐
│  webRequest（只读 onBeforeRequest / onHeadersReceived）→ tab-registry                    │
│    · 分类直链 / HLS / DASH · 过滤分片 · 去重 · HLS 主/子清单探测 · 候选合并排序          │
│  providers：Bilibili playurl / YouTube playerResponse → 标准计划 + 会话 Referer 规则    │
│  job-store：chrome.storage.local 中的任务记录（状态、进度、文件名、错误、重试信息）         │
│  service-worker：消息路由 · 下载生命周期 · 取消/重试 · 下载事件同步 · 工具栏状态 renderer    │
│  engine-bridge：管理 offscreen 生命周期、启动握手、RPC 重试                             │
└─────────────┬───────────────────────────────────────────┬────────────────────────────────┘
              │ chrome.runtime 消息（engine.*）             │ chrome.downloads.download       │
              ▼                                           ▼                                 │
┌────────────────────── Offscreen 文档（无 UI） ─────────────────────┐   Chrome 下载管理器      │
│  engine.js                                                        │   默认下载目录 / 子目录    │
│   HLS：MediaBunny Input(HLS) → 选变体 + 配对音轨 → Conversion → MP4 │   └─ 下载进度/完成/中断    │
│   DASH：自研 mpd.js → 并发取 init/分片 → Blob → composable          │                           │
│         Conversion(视频) + Conversion(音频) → Output(MP4)          │                           │
│   生成 Blob URL，回传 service-worker 交给 chrome.downloads          │                           │
└───────────────────────────────────────────────────────────────────┘                           │
                                                                                               │
┌─────────────── 扩展页面（受 CSP script-src 'self' 保护，无内联脚本/无远程代码） ───────────────┘
│  popup（420×600）：此页视频 / 选择画质 / 下载记录 / 取消 / 重试 / 定位                    │
│  options（整页）：目录、文件名模板预览、按钮开关、画质偏好、权限说明、清理记录              │
└──────────────────────────────────────────────────────────────────────────────────────────┘
```

## 2. 组件与职责

| 文件 | 职责 |
| --- | --- |
| [`extension/manifest.json`](extension/manifest.json) | MV3、权限、action popup、options、全站 content script（all_frames）、图标 |
| [`extension/src/shared/media.js`](extension/src/shared/media.js) | 纯函数：URL 分类、扩展名选择、变体排序/默认选择、类别标签 |
| [`extension/src/shared/naming.js`](extension/src/shared/naming.js) | 文件名/目录清洗、模板展开、Content-Disposition 解析、MIME 扩展名 |
| [`extension/src/shared/settings.js`](extension/src/shared/settings.js) | 设置规范化（白名单字段、取值约束、默认值） |
| [`extension/src/shared/meetube.js`](extension/src/shared/meetube.js) | MeTube 地址规范化、画质上限选项、`/add` 载荷与 `/history` 进度映射纯函数 |
| [`extension/src/shared/mpd.js`](extension/src/shared/mpd.js) | MPD 解析：BaseURL 层级、SegmentTemplate（Number/Timeline）、SegmentList、SegmentBase、ISO 时长/帧率/字节范围、时间线 r=-1 |
| [`extension/src/shared/format.js`](extension/src/shared/format.js) | 时长/字节/码率/预计大小/本地时间格式化 |
| [`extension/src/shared/toolbar.js`](extension/src/shared/toolbar.js) | 纯函数：从任务列表汇总工具栏角标/tooltip；活动任务优先、单任务取整、多任务平均、封顶 99% |
| [`extension/src/content/content.js`](extension/src/content/content.js) | 扫描 `<video>`；提取标题/封面/时长/分辨率/源；向 background 发送快照；注入悬浮按钮、流式清晰度下拉框与 toast；监听设置变化；不修改播放器 |
| [`extension/src/background/tab-registry.js`](extension/src/background/tab-registry.js) | 每 tab 的临时检测状态（`storage.session` + 内存）；webRequest 只读监听；MIME/Content-Length/Content-Disposition 升级；HLS 主清单探测；DOM 帧合并；候选去重/排序/隐藏 |
| [`extension/src/background/providers.js`](extension/src/background/providers.js) | 站点适配：Bilibili view/playurl DASH → 标准 DASH 单文件计划 + 会话级 Referer 规则；YouTube `playerResponse` → 完整自适应 DASH 计划优先，HLS/渐进式回退；短期媒体地址不持久化 |
| [`extension/src/background/engine-bridge.js`](extension/src/background/engine-bridge.js) | `chrome.offscreen` 创建/复用、ping 握手（30×100ms）、RPC 重试、空闲关闭守卫 |
| [`extension/src/background/metube.js`](extension/src/background/metube.js) | 本机 MeTube HTTP 客户端：`/version`、`/history`、`/add`、`/delete`，带超时与错误归一化 |
| [`extension/src/background/job-store.js`](extension/src/background/job-store.js) | 任务持久化（`vdh.jobs.v1`）、去噪/规范化、30 天 & 80 条保留、公开字段脱敏 |
| [`extension/src/background/service-worker.js`](extension/src/background/service-worker.js) | 所有 UI/内容消息入口、下载编排、`chrome.downloads` 事件同步、取消/重试/清除、offscreen 完成事件、下载质量文件名修正、启动恢复 |
| [`extension/src/offscreen/engine.js`](extension/src/offscreen/engine.js) | 顺序队列；HLS inspect/convert；DASH inspect/convert；Blob URL 生命周期；取消；错误归一化；进度节流 |
| [`extension/src/popup/`](extension/src/popup/) | 弹窗页面/样式/控制器；纯 DOM 安全渲染（用户数据只用 `textContent`）；事件委托；Job 渲染与焦点/滚动保持 |
| [`extension/src/options/`](extension/src/options/) | 设置页面/样式/控制器；预览/变量插入/保存/恢复默认/清理历史 |
| [`extension/vendor/mediabunny.mjs`](extension/vendor/mediabunny.mjs) | 本地打包的 MediaBunny 1.66.7 浏览器 bundle（未改动） |

## 3. 媒体发现流程

### 3.1 网络观察（`tab-registry.js`）

监听器过滤 `http://*/*`、`https://*/*`，类型 `media`、`xmlhttprequest`、`object`、`other`、`main_frame`：

1. **主框架导航**：清空该 tab 的 tab 状态（候选、inspect 缓存、HLS 信息、隐藏集合），若导航 URL 自身是媒体文件则直接作为候选。
2. **`onBeforeRequest`**：
   - MIME/扩展 `.m3u8`、`.mpd` 直接分类为 HLS/DASH（无论请求类型）；
   - 扩展在直链集合且资源类型为 `media`/`object`/`dom`/`main_frame` 时分类为 direct；
   - XHR/other 的 `.mp4` 等不直接收为直链（避免 MSE 分片误报）；
   - 对可嗅探请求记入有界的 `sniffPending`（requestId → 信息），把 `media`/`object` 的无扩展 URL 保留给响应头阶段。
3. **`onHeadersReceived`**：读取 `content-type`、`content-length`、`content-range`（Range 请求用总长度）、`content-disposition`；若扩展名/原分类为空但 MIME 是 HLS/DASH 或 `video/*` 媒体请求，则升级为对应类型并写入候选。
4. **请求完成/失败**：清理 `sniffPending`，避免增长。
5. **去重**：按 URL 合并；记录 `firstSeen`、`lastSeen`、`mimeType`、`size`、`fileName`、`frameId`；每 tab 最多 48 个网络候选，超出淘汰最早；用户点 × 的 URL 进入 `dismissed`（刷新/导航后清除）。

**分类原则**：对网络直接文件，Direct 只来自完整文件请求，而不是任意 XHR 片段。`googlevideo.com` 在通用网络与 DOM 候选中都主动过滤，不制造 YouTube 可用的假象；YouTube 只有 `providers.js` 明确从页面 `playerResponse` 读到标准 HLS 或无签名直连地址时才产生站点候选。

### 3.1.1 站点适配层（Bilibili / YouTube）

- **触发**：`getMergedCandidates` 默认不解析站点；只有打开弹窗、悬停浮窗、点击保存等明确调用传 `resolveProvider:true` 时才识别当前页面的 Bilibili `/video/BV…`/`/video/av…` 或 YouTube watch/shorts/embed/live 页面并发起站点请求。缓存以稳定的 `providerPageKey`（Bilibili id+page / YouTube videoId）为 key，成功约 20s、失败约 5s；重新扫描可强制失效。被动工具栏刷新不触发站点请求。
- **Bilibili**：service worker 带当前会话凭据请求 `x/web-interface/view`（标题、封面、分 P cid）与 `x/player/playurl?fnval=4048&fnver=0&fourk=1&qn=127`；使用返回的 `dash.video/audio`。同分辨率优先 H.264（codec id 7 / `avc1`），音频优先 AAC；构建单文件 Representation 计划，URL 列表优先官方 `bilivideo.com` 镜像、PCDN 靠后。解析时从计划 URL 提取 CDN 主机并写入 **session** DNR 规则：仅对扩展自身发往这些主机的 fetch 添加 `Referer: https://www.bilibili.com/`，不触碰页面流量。番剧/受限内容等接口未返回可用流时给出具体原因。
- **YouTube**：明确操作触发后 service worker 请求规范 watch 页面（带当前会话凭据），用括号配平解析页面自带的 `var ytInitialPlayerResponse = {…}`：
  - **可选 MeTube 后端**：设置启用后，YouTube 直接生成 `backend=meetube` 候选（即使页面只返回 SABR/机器人校验也可提交），扩展调用本机 Docker MeTube `/add`；后台每 0.7s 轮询 `/history` 同步进度，完成后写回 MeTube 返回文件名/大小，支持取消 `/delete`、重试与 SW 重启恢复；服务端未返回进度条时继续每 0.7s 查询。设置页提供连接测试，实测数据与部署见 [`docs/MEETUBE-INTEGRATION.md`](docs/MEETUBE-INTEGRATION.md)。
  - 有 `url` 且无 `signatureCipher/cipher` 的完整自适应视频+音频 → 优先单文件 DASH 计划（优先 AVC/AAC，同分辨率去重，覆盖 1440p/2160p，直接按 Range 获取轨道）；即使同时有 `hlsManifestUrl` 也不被可能低清的 HLS 清单覆盖；
  - 自适应仅部分格式可直连/不可直连且有 `hlsManifestUrl`，或仅有 `hlsManifestUrl` → `kind=hls` 候选回退现有 HLS 检视/转换（支持真实 YouTube 独立音轨组）；候选/meta 只存规范页面 URL，清单地址作为短期 `mediaUrl` 仅内存使用并在每次执行/重试重新解析；
  - 没有 HLS 且仅有 `formats` 渐进式无签名 MP4 → 同一 DASH 计划（内嵌音轨分支）；SABR-only（含渐进格式同时带 `signatureCipher` 的响应）、仅签名、机器人/登录/内容验证、页面无法解析 → 0 候选 / 0 任务，原因进入 notice。多客户端 InnerTube、签名/n-sig、PO Token 与 SABR 是后续扩展方向。
- **Bilibili 校验与规则**：`resolveBilibili` 仅有 `is_preview`/`is_drm` 或明显短于正片的试看片段时失败，带付费/充电标记但当前会话返回完整正片时正常保存；DNR Referer 规则只在 Bilibili 任务开始前安装，条件限定 `tabIds:[TAB_ID_NONE]` 与 `resourceTypes` 仅 `xmlhttprequest`，只影响扩展自身 fetch，全部 Bilibili 任务结束/取消/失败后移除。
- **不透明视频映射**：站点候选与 DOM 快照中主 `<video>`（优先正在播放者）的稳定 `contextId` 关联，使 blob/MSE 视频上的悬浮按钮和 `content.quickDownload` 能精确定位站点候选。
- **计划传递**：短期计划只保存在后台内存缓存（约 60s）和本次任务消息中；持久化任务只保存规范页面 URL 与 `source.provider`，重试/Service Worker 重启后重新解析拿新鲜地址。

### 3.2 HLS 主/子清单折叠

当任何 HLS 候选出现时，background 异步 `fetch` 该清单（带凭据、`cache:no-store`、4.5 秒超时），只做轻量文本分析：

- 有 `#EXT-X-STREAM-INF` 或 `#EXT-X-MEDIA` → 标记 master，并解析紧接着的 URI 行与 `URI="…"`；
- 解析出的绝对 URL 存入 `hlsInfo[url].refs`；失败也缓存标记避免重复抓；最多 64 条；
- `getMergedCandidates` 构造 `childUrls` 集合：如果候选 B 被另一个主清单 A 引用，B 不再展示；主清单保留。

真实播放器（如 hls.js）会拉取主清单、各个子清单和独立音频清单；折叠后用户只看到一个有意义的入口，并在引擎 inspect 时得到完整画质。

### 3.3 DOM/页面元数据（`content.js`）

- 扫描 `document.querySelectorAll('video')`（为性能不遍历全部元素的 shadow root）；
- 每个 `<video>` 收集当前 `currentSrc` 与 `<source>` 的 HTTP(S) 地址、MIME、时长、宽高、封面；`blob:` 不产生候选；
- 页面元数据源：JSON-LD `VideoObject`/`Movie`、OG/Twitter 标签、`document.title`；标题按站点上下文增强（X tweet 文本、YouTube/Bilibili 标题、figure/figcaption）；
- 以快照哈希去重发送 `content.mediaSnapshot`；监听媒体事件、DOM 变更、定时 2 秒扫描与 popstate；主框架/子框架各自发送，registry 按 `frameId` 存储（最多 10 分钟过期），每帧最多 24 条；
- 检测到仅 blob/无 HTTP 源的视频 → `opaqueCount`；同时按视觉顺序收集 `opaqueVideos`（稳定 id、作者/正文标题、播放状态），供后台与网络侧 HLS/DASH 候选配对；
- 悬浮按钮创建在独立 host 的 open shadow root 内（页面 CSS 不泄漏），固定定位到视频矩形；视频可见且 ≥140×80 时：HTTP(S) 播放源保留即时保存按钮，但由后台 `content.canQuickSave(contextId/urls)` 确认它究竟是直链还是 HLS/DASH 清单（内容脚本不按 URL 猜类型）；blob/MSE 悬停时同样先确认已有映射，无公开流的 blob-only 随即隐藏；返回 `{saveable, stream, mediaKey}`；悬停/聚焦显示，280ms 延迟隐藏（指针/焦点移入按钮、清晰度下拉框时保持）；
- 流式清晰度选择：`canQuickSave` 确认 `stream=true` 后显示按钮与清晰度占位控件（设置偏好 best 显示“最高”，smallest 显示“最小”）。**仅悬停/显示按钮不探测清单**；只有指针移入、聚焦或按下清晰度控件时，内容脚本才发送 `content.quickVariants`（带同一 contextId / URLs），后台解析/复用 `inspectMedia` 缓存（浮窗重试可绕过 12s 失败缓存），把变体按分辨率/码率从高到低映射成紧凑选项（如 `480p`、`360p`，重复档位附编码与 kbps），默认选中与已保存偏好一致的最高/最低档。下拉框在独立 shadow root 内使用原生 `<select>`，选择变更只更新该 `<video>` 对应的 `selectedVariantId`；点击保存时把 `variantId`、加载选项时的 `mediaKey` 随 `content.quickDownload` 发给后台：有 `variantId` 时必须 `mediaKey===chosen.url`（映射变化返回 `VARIANT_GONE`），未显式选档时使用设置偏好 `settings.preferredQuality`。任务携带 `variantLabel` 与真实画质文件名。只有成功探测才写入长期 `variantsKey`；失败清空长期键、保留占位与默认保存入口，仅在用户仍关注且浮窗可见时按 1.5 秒限频重试；用户离开/浮窗隐藏会取消关注，下次显式交互重新探测。**未显式选档时浮窗尊重弹窗的「最佳/最小画质」设置**；
- 快捷键与设置：`storage.onChanged` 即时开关悬浮按钮；不暂停、不替换视频元素。

### 3.4 候选合并（`getMergedCandidates`）

- 读取并 `syncTabUrl`：如果 tab URL 与状态 pageUrl 不同（忽略 hash），清空旧状态；
- DOM 帧按 frameId 升序；同 URL 的 DOM 项与网络项合并：优先当前播放项，保留网络的大小/文件名/MIME；
- 有 `opaqueVideos` 时，网络侧 HLS/DASH 候选按顺序与不透明视频配对（附带 `contextId`、作者/正文标题、尺寸/时长），超出真实视频元素数量的预加载流不展示；没有不透明视频时保留原网络候选通用回退；
- 仅网络发现的 HLS/DASH/直接文件，用页面元数据/文件名为标题、封面、时长等；
- 去掉被主 HLS 清单引用的子清单、被隐藏的项；
- 排序：当前播放直链 → DOM+网络命中 → DOM 项 → HLS → DASH → 其他网络直链。

## 4. 保存流程与状态机

### 4.1 直接文件

```text
download.start → 创建 job (queued) → chrome.downloads.download({filename, saveAs, conflictAction:'uniquify'})
  → onChanged/search 同步 bytesReceived/totalBytes/state → completed / failed / canceled
```

- 文件实际由 Chrome 下载管理器写入；后台只负责状态。
- `saveAs` 来自任务创建时设置；文件名在创建时由模板、清洗后的标题、域名、日期、画质生成。

### 4.2 HLS/DASH 任务

```text
download.start → 创建 job (queued/preparing) → engine.start（立即 accepted）
  → offscreen 队列（串行）
      HLS: inspect/select→ Input(HLS) → getTracks → 选择 video/audio → Conversion(tracks:'all') → execute → Blob → blobURL
      DASH: fetch MPD → parseMpd → 选视频/音频 Representation → 并发下载 init+segments → Blob →
            Input(videoBlob) + Input(audioBlob) → composable Conversions → Output.start → execute → finalize → BufferTarget → Blob → blobURL
  → engine.progress（约 8%/120ms 节流） → job 状态 preparing/downloading/processing
  → engine.completed { blobUrl, byteLength, quality } → job 记录 blobUrl、真实画质文件名、状态 saving
  → chrome.downloads.download({url: blobUrl, filename}) → onChanged → completed/failed/canceled → engine.release
```

**为什么在 `engine.completed` 才写回 `{quality}`**：用户点击「下载最佳/最小」时，引擎才根据清单决定实际分辨率。任务先用临时 quality 占位创建，但 Chrome 下载开始前会用返回的 `quality.height` 重算文件名并更新 `source.variantId/variantLabel`。用户显式选变体时创建时已带上实际高度，幂等。

**HLS 轨选择要点**：MediaBunny 对 HLS 输入默认 `tracks: 'primary'`；为了允许任意变体，`Conversion.init` 显式传 `tracks: 'all'`，再用 `track.number` 匹配所选视频轨与 `chosen.getPrimaryPairableAudioTrack()` 得到的配对音轨。未选的轨道返回 `{discard:true}`。这是自动化测试中发现并修复的真实缺陷。

**DASH 两路流合并要点**：先分别下载 Representation 的 init 与媒体分片组成 Blob，再用 `Input(BlobSource)` 读取。Output 处于 pending 时同时 `Conversion.init(..., {composable:true, video/audio})`，然后 `output.start()`，并行执行两个 conversion，最后 `output.finalize()`。这会重新封装为普通 MP4（不是分片 MP4 拼接），并保持音画轨道。

**站点计划复用要点**：`engine.inspect`、`engine.budget`、`engine.start` 可携带后台解析出的可选 `plan`（`{ duration, video:[single rep…], audio:[single rep…] }`）；`engine.js` 中 `planPeriod` 校验后直接进入既有 `dashVariant` / `downloadRepresentation` / composable Conversion，跳过 MPD 拉取，不新增任务类型。`downloadRepresentation` 的单文件分支对 Bilibili 主/备 CDN URL 列表失败轮换重试，并在 CDN 支持 Range 时按 4 MiB 分块顺序下载（服务器忽略 Range 返回 200 时按单条流接受）；所有 fetch 的 30s 超时是空闲超时（收到 body 数据即重置），不是整个大文件的总时长上限。预算预检对计划同样只做估算，不请求分片。

**Blob URL 交接**：offscreen 与 service worker 同属扩展源；`engine.completed` 回传 `blob:chrome-extension://…` URL，service worker 用 `chrome.downloads.download` 可以访问。offscreen 保留 Blob 15 分钟作为兜底，下载结束/失败/取消时 background 调 `engine.release(jobId)` 显式 `revokeObjectURL`。空闲关闭前 `engine.state` 检查 active/queued/blobs，三者皆空才关。

### 4.3 任务状态

| 状态 | 含义 | 终态 |
| --- | --- | --- |
| `queued` | 已创建、准备调度 | 否 |
| `preparing` | 启动/读取清单/分配 offscreen | 否 |
| `downloading` | 直链 Chrome 下载中，或 DASH 分片下载/ HLS offscreen 读流 | 否 |
| `processing` | 正在本机合并/转封装 | 否 |
| `saving` | 成片 Blob 交给 Chrome 写入 | 否 |
| `completed` | Chrome 下载完成（含 savedPath、fileSize） | 是 |
| `failed` | 带 `error.code/message`，可重试 | 是 |
| `canceled` | 用户取消，可重试 | 是 |

**持久化**：`chrome.storage.local` 键 `vdh.jobs.v1`；每次变更 70ms 合并写入，关键节点 `flushJobStore()`；最多 80 条，终态保留 30 天。重启 service worker 时 `initJobStore` 读取；`reconcileJobsOnStartup` 对无 downloadId 且不在 offscreen active/queued 中的任务标记 `INTERRUPTED`；有 downloadId 的任务通过 `chrome.downloads.search` 重新同步。

**体积预检**：对启用了 `maxStreamMegabytes` 的流式任务，`startStreamJob` 先请求 offscreen `engine.budget`；HLS 仅抓取主清单与目标媒体清单的 BANDWIDTH/EXTINF，DASH 仅解析 MPD，绝不请求初始化或媒体分片。超限在 `engineStart` 前转为 `SIZE_BUDGET_EXCEEDED`；直链不经过此预检。

**取消**：直接文件调用 `chrome.downloads.cancel` 并同步；流任务设 `cancelRequested`，若引擎已接管则 `engine.cancel` → AbortController/`input.dispose`/`conversion.cancel` → engine.canceled；未接管则直接取消。3.5 秒兜底防止事件丢失。

**重试**：终态任务用原 URL/kind/variantId/variantLabel/preference 在*当前*设置下创建新 job；旧记录保留供历史对照/移除。

### 4.4 启动恢复与 offscreen 生命周期

- `engine-bridge.ensureOffscreen()`：先查 `chrome.runtime.getContexts({contextTypes:['OFFSCREEN_DOCUMENT'],documentUrls:[…]})`；所有操作前 `engineRequest` 做有界重试；
- **握手发现**：刚调用 `createDocument` 后脚本可能尚未注册 listener；`pingOffscreen` 以 100ms 间隔最多等 3 秒，否则报 `OFFSCREEN_NOT_READY`；修复了首次 inspect 报 `Could not establish connection` 的竞态；
- 运行中 `keepEngineAlive` 取消待关闭计时；检查/完成后 `scheduleEngineClose` 在 1.6–1.8 秒后调用 `closeOffscreenIfIdle`；若仍有 inspect、活跃流任务或保留 Blob 则不关；每个任务终态/错误/取消都重新调度；
- 模块与 listner 在顶层同步注册，消息 handler 与下载事件均先 `await ready`。

## 5. 错误与安全

### 5.1 错误归一化

- 引擎内部抛 `EngineError(code, message)`；`publicError` 映射为中文用户文案，不泄露堆栈；
- 主要代码：`LIVE_UNSUPPORTED`、`DASH_MULTI_PERIOD`、`DASH_INVALID`、`HLS_NO_VIDEO`、`DASH_NO_VIDEO`、`DASH_NO_AUDIO`、`VARIANT_GONE`、`MANIFEST_HTTP`、`PART_HTTP`、`NETWORK_ERROR`、`UNSUPPORTED_FORMAT`、`EMPTY_OUTPUT`、`EMPTY_PART`、`INVALID_URL`、`CANCELED`、`DRM_PROTECTED`；
- Chrome 下载中断码映射：`FILE_NO_SPACE`、`FILE_ACCESS_DENIED`、`FILE_NAME_TOO_LONG`、`NETWORK_*`、`SERVER_FORBIDDEN`、`USER_CANCELED` 等；
- `engine.failed` 可携带 `debug` 栈文本，service worker 仅 `console.error` 供调试，不进入 UI/不持久化到用户可见错误；
- 失败任务保留 `error.code` 供弹窗显示，便于用户知道下一步。

### 5.2 安全设计

- **CSP**：所有扩展页面无内联脚本/事件处理器、无 eval、无 remote script；MediaBunny 从本地 `vendor/` 导入；
- **DOM XSS**：动态文本全部 `textContent`，属性（`src`、`title`、`data-*`）通过 DOM API 或静态白名单设置；不使用不可信字符串拼 innerHTML（`icon()` 只使用代码内常量）；页面标题在文件名、弹窗、卡片中始终作为纯文本；
- **URL 限制**：registry 与引擎只接受 `http:`/`https:`；blob/data/javascript 不成为候选/任务；`engine.completed` 回传的 `blobUrl` 必须 `blob:chrome-extension://` 前缀；
- **路径安全**：模板/标题/目录都算不可信输入；`sanitizeFilename` NFKC、去除非法字符/控制字符/双向控制字符、首尾点空格、Windows 保留设备名加 `_`、长度限制；目录拆分过滤 `.` `..`，最多三层；Chrome `conflictAction:'uniquify'` 防覆盖；
- **隐私**：无遥测/无后端/无账号；tab 检测缓存放 `storage.session` 且 tab 移除时清理；`storage.local` 只有 settings/jobs；不读取 cookies API、不注入页面脚本；
- **最小权限**：`downloads`、`storage`、`offscreen`、`webRequest`、`declarativeNetRequestWithHostAccess` + http/https host。DNR 仅用于会话级修改扩展自身发往 Bilibili 计划内 CDN 主机的 Referer；没有 `cookies`、`history`、`scripting`、`management` 等。
- **资源上限**：网络候选 48/tab、DOM 媒体 24/帧、隐藏集合 200、pending sniff 400、HLS info 64、DASH 分片 100,000 防护、时间线条目 20,000、并发分片 4、Blob TTL 15 分钟、任务 80 条。

### 5.3 已知可靠性边界

- offscreen 内兜底定时器 15 分钟可能短于超大文件保存/内存压力，实际以 `engine.release` 早释放；
- 全部媒体字节在内存，超大文件受标签内存限制；
- Chrome 的下载文件名/目录由 `chrome.downloads.download` 遵循平台规则；已被自动化用真实 Chrome 验证默认路径 `Downloads/Video Download Helper/山野与落日 · 第一集.mp4`；
- 某些站点对 media 请求返回 `Content-Type: application/octet-stream` 且无扩展名，这种直接文件不会被识别；有清单的 HLS/DASH 不受影响；
- Bilibili 适配当前覆盖普通投稿 `/video/…`，试看片段/DRM 标记会失败；playurl 只返回当前会话可用的画质，接口变更或账号/地区限制会体现为明确错误。YouTube 当前在页面自身给出标准 HLS 或无签名直连 URL 时可保存（自适应优先）；仅 SABR、签名、机器人/登录/内容验证时会明确失败，完整支持由多客户端提取、签名/PO Token/SABR 或本机 Docker yt-dlp 后端扩展；
- 多 Period DASH 识别后直接报错，不做不完整首段输出；直播清单同理，避免给用户「看似成功但只有前几秒」的文件；
- 未对每个站点的登录态/Referer 组合做保证：这类限制会以网络错误/HTTP 错误显示。
