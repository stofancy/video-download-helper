# Bilibili 与 YouTube 支持：问题、目标、奥卡姆取舍与消融实验

更新：2026-12-18（未发布，随 1.1.5 之后的 Unreleased 变更）

## 1. 从第一性原理定义问题

用户已经在 Chrome 里能正常观看一个视频；插件要交付的是**一个可播放、可命名、可找到的本地文件**，而不是一个看起来能点的按钮。

通用嗅探（只读 `webRequest` + `<video>`）在这两个站点上遇到的是同一类缺口的不同形态：

| 站点 | 浏览器里实际发生的事 | 为什么通用路径不够 | 可合法复用的公开信号 |
| --- | --- | --- | --- |
| Bilibili 普通投稿 | 播放器用 blob/MSE 播放分离的 DASH 视频/音频 fMP4，没有 `.mpd` 请求 | 没有可嗅探的清单；分片 URL 由页面播放数据给出；CDN 校验 `Referer: https://www.bilibili.com/` | Bilibili 自己页面使用的公开接口：`x/web-interface/view` 与 `x/player/playurl` 返回的 `dash.video/audio`（当前会话获准的画质） |
| YouTube | 现代网页播放器通常只返回 SABR/UMP 分片地址；页面还可能要求登录或“确认不是机器人” | `streamingData` 只有 `serverAbrStreamingUrl` 或 `signatureCipher` 时没有可直接保存的标准地址；`googlevideo.com` 的通用直链过滤本来就是为防止把分片误当完整文件 | 页面自己的 `ytInitialPlayerResponse`：仅当它已经给出 `hlsManifestUrl`，或给出无签名 `url` 的 HLS/渐进/自适应轨道时，才存在无需破解的保存路径 |

因此问题不是“给两个站点各写一个下载器”，而是：

> **在不引入服务器、不破解签名、不绕过 DRM/登录/机器人校验的前提下，把站点已经向当前会话公开的播放信息，翻译成现有 HLS/DASH 引擎能够交付的媒体计划；翻译不了时，给出具体原因并且不创建假候选、假任务。**

## 2. 目标与非目标

### 必须达成的目标

1. **Bilibili 公开普通投稿可保存**：在 `bilibili.com/video/BV…` 或 `/video/av…` 页面出现候选（标题、封面、时长、画质），可查看画质、按所选画质下载，输出含 H.264 视频 + AAC 音频的单个可播放 MP4；悬浮按钮只保存该视频对应的候选。
2. **Bilibili 下载真实可用**：只请求当前会话公开播放接口返回的地址；音频/视频 CDN 的 Referer 由仅作用于扩展自身请求的会话级规则补齐；主镜像失败时尝试备用地址。
3. **YouTube 条件支持并诚实拒绝**：从页面自带的公开 `playerResponse` 解析；只要当前会话确实暴露标准 `hlsManifestUrl` 或无需签名的直接 URL，就能完成保存；只有 SABR、只有 `signatureCipher`、或要求机器人/登录/内容验证时，弹窗给出具体原因，**0 个候选、0 个任务**。
4. **复用而不是复制**：解析结果接入现有 HLS / DASH 转换、预算、取消、重试、命名与任务状态机；不新增下载器或服务器。
5. **诚实证据**：合成站点 E2E 覆盖成功与拒绝路径；真实公网探测记录实际结果，不用“代码路径存在”冒充已验证能力。

### 明确非目标（不变）

- 不破解 YouTube JS 播放器签名、不生成/伪造 PO Token、不模拟受信任客户端或绕过机器人校验，也不实现私有的 SABR/UMP 客户端。
- 不绕过 Bilibili 登录、付费、会员、地区限制、DRM 或试看；不承诺未登录时一定拿到 1080p。
- 不新增外部解析服务、NAS、yt-dlp 二进制或远程脚本。
- 不新增站点的专用播放器/转码器；新站点只需提供同类“标准计划适配器”。

## 3. 奥卡姆剃刀：计划候选与取舍

| 候选方案 | 假设数量 / 代价 | 结论 |
| --- | --- | --- |
| A. 继续只靠通用嗅探 | 最少代码，但两站根本没有标准清单/完整文件请求；Bilibili 实测无候选，YouTube 主动过滤 | 消融实测失败，不能解决问题 |
| B. 每站复制一套下载/合并/预算/取消逻辑 | 高维护面；B 站是分离 fMP4，YouTube 有 HLS/渐进/自适应，重复实现会分叉 | 拒绝；只新增**解析层** |
| C. 解析 YouTube 播放器 JS / 实现 SABR / 接第三方解析服务 | 签名与反爬持续漂移；违反本地优先、不绕过访问控制；测试不可稳定复现 | 拒绝 |
| D. **站点解析器 → 现有标准媒体计划** | Bilibili `playurl.dash` 直接映射成现有 DASH `period`（每个单文件 Representation 已有 `single` 支持）；YouTube 的 HLS 走现有 HLS 路径，直接 URL 走同一 DASH 单文件计划（渐进式 MP4 用已有的内嵌音轨分支） | **采用** |

方案 D 只需要四个小切口：

1. 新模块 `extension/src/background/providers.js`：识别页面、调用公开播放接口/解析页面播放数据、生成候选与 `plan`；Bilibili 同时安装会话 Referer 规则。
2. `tab-registry.js`：按页面缓存解析结果，把站点候选与不透明 `<video>` 的 `contextId` 关联，任务侧可取回未过期计划；支持取消隐藏、重新扫描。
3. `service-worker.js` + `job-store.js`：任务保留 `source.provider` 与规范页面 URL；检查、预算、开始任务时把最新解析的 `plan` / HLS 清单地址传给 offscreen；重试从规范页面 URL 重新解析，不持久化短期签名 URL。站点轨道使用稳定键（Bilibili 真实质量 id + 画质/编码族，YouTube `itag`）代替数组下标；重排后仍能匹配原轨道，找不到时要求重选。
4. `engine.js`：`inspect/budget/convertDash` 接受可选 `plan`（跳过 MPD 拉取）；单文件 Representation 使用备用 URL 列表按次轮换重试。其余 HLS 合并、MP4 封装、进度、取消、Blob 交接完全不动。

## 4. 实现后的数据流

```text
当前页 bilibili.com/video/... 或 youtube.com/watch?v=...
        │
        ▼
providers.js（仅 service worker 调用，带当前会话凭据）
  Bilibili: view API → 选中的分 P cid → playurl API(fnval=4048) → 规范化 DASH 单文件计划
            URL 列表：优先 bilivideo 官方镜像，PCDN 靠后；记录 CDN 主机
            会话 DNR 规则：只对计划里的 CDN 主机、只对扩展自身 fetch 添加 B站 Referer
  YouTube:  fetch 规范 watch 页面 → 提取 ytInitialPlayerResponse
            OK + hlsManifestUrl → HLS 候选（直接交给现有 HLS 引擎）
            OK + 无签名 url 轨道 → 自适应/渐进 DASH 计划
            SABR-only / 仅签名 / 机器人或登录验证 → { ok:false, code, message }，无候选
        │  候选（kind 仍是 dash/hls）+ 计划缓存（约 60s，不持久化签名地址）
        ▼
tab-registry.getMergedCandidates
  · 站点候选与页面不透明 <video> 的 contextId 关联
  · 失败原因进入 page.getState.notice
        ▼
service-worker inspect / start / retry
  · 重新校验/取回计划 → engine.inspect / engine.budget / engine.start 携带 plan
  · Bilibili 规则已在解析时安装；重试/重启后按需重新解析并安装
        ▼
engine.js（现有转换器）
  planPeriod(plan) → dashVariant / downloadRepresentation / MediaBunny Conversion → Blob → Chrome 下载
  单文件音频/视频地址失败时在 urls 列表中轮换；渐进式 MP4 使用既有 embedded-audio 分支
```

**为什么没有新权限也能做？** 需要新增的只是 `declarativeNetRequestWithHostAccess`（已有 `http/https` host 权限即可生效，无新增 host 范围、无安装警告扩展）。它不拦截页面流量，只修改扩展自己发往 B 站 CDN 主机的请求头。规则是 `chrome.declarativeNetRequest.updateSessionRules` 的会话规则，浏览器重启自动消失。

## 5. 消融实验（实际执行）

试验夹具：`tests/e2e/site-adapters.mjs`。它通过 Playwright 路由提供规范站点页面/API JSON，用本地 HTTP 媒体服务器模拟 CDN；媒体服务器对 B 站镜像强制要求 `Referer: https://www.bilibili.com/`，主镜像返回 503、备份镜像返回真实 fMP4。测试支持只读环境变量 `VDH_EXTENSION` 指向临时扩展副本；生产扩展没有调试开关。

| 消融项 | 临时副本中的单点改动 | 真实 Chrome E2E 结果 | 证明的贡献 |
| --- | --- | --- | --- |
| **去掉站点解析层**（退回纯通用嗅探） | `tab-registry.js` 中站点解析结果固定为 `null` | Bilibili、YouTube HLS 两条用例均失败：等待候选卡片超时（0/2 通过） | 通用嗅探不能替代公开播放信息解析；站点层是必要的 |
| **去掉 Bilibili Referer 规则** | `installBilibiliRefererRules` 立即返回 0 | Bilibili 用例失败：媒体服务器返回 403 → 任务 `PART_HTTP` | 会话 DNR 规则是真实 CDN 取流的必要组成，不是装饰 |
| **去掉备用 URL 轮换** | `fetchResourceWithRetry` 只保留第一个 URL | Bilibili 用例失败：主镜像 503 → 任务 `PART_HTTP` | 镜像回退是真实可用性的必要组成 |
| **完整实现（无改动）** | 无 | 站点 E2E **7/7 通过**：Bilibili 360p 精确选择与接口重排后的稳定键重试；YouTube HLS、自适应直连、渐进式 MP4、清单令牌过期后的重解析重试；SABR/签名/机器人三种诚实拒绝 | 站点解析 + 稳定轨道身份 + 现有引擎 + DNR + 回退的组合成立 |
| **YouTube 去掉诚实拒绝**（分析） | 若把 SABR-only 响应当作普通候选，要么需要实现被拒绝的私有 SABR/签名客户端，要么只能展示一个检查/下载必败的假候选 | 诚实边界 E2E 明确要求候选数 0、任务数 0 且出现真实原因；当前实现通过 | 拒绝路径和成功路径一样是产品能力，不能用假按钮掩盖 |

### 计划层面的消融结论

- **不需要**第二个下载引擎、第二个合并器、外部服务或站点专用任务类型：一个 `DashPlan` / 现有 HLS 路径覆盖了 Bilibili DASH 与 YouTube 的 HLS/自适应/渐进三种标准形态。
- **必须保留**站点解析层、B 站 Referer 会话规则、主备 CDN 回退、以及 YouTube 的能力检查与诚实拒绝。
- 其余设置（预算、取消、重试、命名、悬浮按钮）沿用既有机制；E2E 已验证 Bilibili 悬浮按钮与选择画质走通、稳定轨道键在接口重排后的重试，以及 YouTube HLS 短期地址不落盘且过期后重新解析；预算/取消/重试属于同一计划与任务路径。

## 6. 验证证据

### 6.1 本地合成真实 Chrome E2E（确定性，纳入 `npm test`）

`tests/e2e/site-adapters.mjs` 共 7 条：

1. Bilibili 公开 `playurl` DASH：只列 2 个去重后的可用画质（480p/360p，同分辨率优先 H.264，不列 HEVC/AV1 重复项）；选择 360p 只请求 360p 视频与最佳 AAC 音频；主镜像失败后由备份镜像成功；所有 CDN 请求带 B 站 Referer；ffprobe 输出 640×360、H.264+AAC、约 3 s；不透明 blob 视频上的悬浮按钮自动选 480p 并完成。
2. Bilibili 稳定轨道身份与重试：首次 360p 分片返回 503 使任务失败；随后 `playurl` 交换 360p/480p 顺序并恢复 CDN，重新扫描使站点计划缓存失效后重试。断言变体 ID 使用稳定键、任务只存规范页面 URL，重试只请求 360p 分片且 ffprobe 为 640×360。
3. YouTube HLS：从页面自带 `playerResponse.hlsManifestUrl` 生成 HLS 候选，复用现有 HLS 检查/合并，输出可播放 MP4。
4. YouTube HLS 短期地址不落盘与过期重试：任务记录不含清单路径/令牌；服务端切换令牌后重新扫描并重试，旧令牌被拒绝，重试重新解析新清单并输出可播放文件。
5. YouTube 自适应：`adaptiveFormats` 中无签名的 H.264 + AAC 直接 URL 生成 DASH 单文件计划，合并并输出可播放 MP4。
6. YouTube 渐进式：`formats` 中无签名的完整 MP4 生成计划，通过既有内嵌音轨分支保留音画轨，输出可播放 MP4。
7. YouTube 诚实边界：SABR-only、仅 `signatureCipher`、机器人校验三个页面均 0 候选、0 任务，并展示对应原因。

### 6.2 真实公网探测（非确定性，不计入自动化门禁）

| 探测 | 实际结果 |
| --- | --- |
| 真实 Bilibili 公开视频 `https://www.bilibili.com/video/BV1GJ411x7h7/`（2026-12-18，本环境 Chrome for Testing 无登录） | 候选：DASH，标题正确，2 个画质（480p ≈25.1 MB、360p ≈14 MB，H.264 + AAC）。选择 360p 完整下载：任务 `completed`，输出 14,715,748 字节；ffprobe：H.264 640×360 + AAC，duration 212.31 s；无服务器/无登录绕过 |
| 真实 YouTube `https://www.youtube.com/watch?v=jNQXAC9IVRw`（本环境） | 页面出现“Sign in to confirm you're not a bot”。扩展候选 0、任务 0，弹窗显示“YouTube 要求当前浏览器先完成‘确认不是机器人’验证；扩展不会绕过该限制…”。这验证了诚实边界，不是 YouTube 成功下载验证 |

**尚未证明**：当前环境没有完成真实 YouTube 视频的下载（被站点机器人验证拦住，且现代 YouTube 网页常用 SABR-only）；登录后是否返回 `hlsManifestUrl` 取决于 YouTube 对当前会话的策略，扩展只在该地址真实出现时才承诺可保存。Bilibili 只验证了公开普通投稿的单 P 场景；番剧、付费及多 P 分集未做真实公网验证，接口变化也可能导致失败。

## 7. 复现

```bash
# 站点适配 7 条（真实 Chrome，本地夹具）
node tests/e2e/site-adapters.mjs

# 完整 E2E（含原有 13 条核心 + 站点适配 + 恢复/预算/手势等）
npm test
npm run build
```

消融复现：复制 `extension/` 到临时目录，按上表做单点改动，然后：

```bash
VDH_EXTENSION=/tmp/ablation-copy node --test-name-pattern="Bilibili" tests/e2e/site-adapters.mjs
```
