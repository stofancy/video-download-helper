# Bilibili 与 YouTube 条件适配：问题、取舍与证据（个人自用）

更新：2026-12-18（未发布，随 1.1.5 之后的 Unreleased 变更）

## 1. 问题与结论

用户要的是「当前浏览器会话可访问的媒体 → 本机可播放文件」。

- **Bilibili**：普通投稿播放器用 blob/MSE 播放分离 DASH fMP4，页面不请求 `.mpd` 且 CDN 校验 `Referer`。采用薄翻译层：读取当前会话公开的 `view` / `playurl`，映射为现有单文件 DASH 计划，复用预算、下载、合并、取消、重试与命名。
- **YouTube（个人自用）**：解析页面自带 `playerResponse`；仅当当前会话暴露 `hlsManifestUrl` 或无签名直连 URL（自适应/渐进式 MP4）时复用现有 HLS 或 DASH 计划保存。SABR-only、仅 `signatureCipher`、登录/机器人/内容验证展示具体原因，0 候选、0 任务；不破解签名、不伪造 PO Token、不实现私有 SABR 客户端。
- **定位**：个人自用，不打算上架 Chrome Web Store，不按商店审核结论裁剪功能；保留技术、隐私与诚实失败边界，不绕过 DRM、专有签名或访问控制。

## 2. 隐私与正确性边界

- **按需触发**：`getMergedCandidates` 默认不解析站点；只有打开弹窗、悬停浮窗、点击保存等明确动作传 `resolveProvider:true` 才请求站点接口；被动浏览/工具栏空闲刷新不请求。缓存 key 用 `providerPageKey`（Bilibili id+分 P / YouTube videoId），避免规范 URL 与标签 URL 缓存错位。
- **DNR Referer 作用域**：只有 Bilibili 任务真正开始前才安装会话规则；条件限定 `tabIds:[TAB_ID_NONE]` 与 `resourceTypes:["xmlhttprequest"]`，只匹配非标签页的扩展自身 fetch，不改写页面请求；全部 Bilibili 任务终态后清理会话规则，浏览器重启也会清除。E2E 用本地探针页验证规则生效期间页面请求 Referer 未被改写。
- **稳定轨道身份**：Bilibili 用真实质量 id + 宽高 + 编码族（如 `dash:bili:16:640x360:avc`），YouTube 用 `itag`；接口重排/重试后按完整 ID 精确匹配，找不到返回 `VARIANT_GONE` 要求重选。任务只持久化规范页面 URL、`source.provider` 与稳定轨道 ID；YouTube HLS 的短期清单地址仅作内存 `mediaUrl` 在每次执行/重试重新解析，不落盘。
- **Bilibili 付费/试看**：个人自用下不因 `is_upower_exclusive/is_paid/rights.is_pay` 等标记一刀切拦截当前已登录会话返回的完整正片；只有 `playurl.is_preview`、`is_drm` 或时长明显短于正片的试看片段才拒绝，避免把试看当正片保存。
- **超时与单轨下载**：所有 fetch 的 30s 是收到任一数据块即重置的空闲超时；站点单文件轨道在 CDN 支持 Range 时按 4 MiB 分块（206/Content-Range），服务器忽略 Range 返回 200 时按单条流接受；清单重定向后按最终响应 URL 解析相对地址。

## 3. 自动化证据

`tests/e2e/site-adapters.mjs`（真实 Chrome E2E，**9/9**）：

1. **Bilibili 公开 DASH**：两档画质去重（同分辨率优先 H.264），选 360p 只请求 360p 与最佳 AAC；主镜像 503 回退备份、备份镜像返回 Range 206；任务执行时 DNR 会话规则限定 `tabIds:[-1]`/`xmlhttprequest`，页面探针请求 Referer 未被改写，任务结束后规则清空；ffprobe H.264 640×360 + AAC。
2. **Bilibili 稳定轨道与重试**：首次 360p 分片 503 失败；`playurl` 交换 360p/480p 顺序并恢复后重新扫描再重试，只请求 360p 且 ffprobe 640×360；任务 `source.url` 为规范页面。
3. **Bilibili 试看边界**：`is_preview:1` 夹具 0 候选、0 任务并展示说明。
4. **Bilibili 自用付费/充电**：夹具带充电/付费标记但当前会话返回完整正片，正常列出并保存 360p，ffprobe 校验通过。
5. **YouTube HLS**：`hlsManifestUrl` 走既有 HLS 合并；任务只存规范页面 URL，不含清单路径。
6. **YouTube HLS 令牌过期重试**：token=first 完成；切 token=second 后重新扫描并重试，旧 token 被拒、新请求携带 `?token=second` 并再次产出可播放文件；存储无令牌。
7. **YouTube 自适应**：无签名 AVC + AAC 直接 URL 生成单文件 DASH 计划并合并。
8. **YouTube 渐进式**：无签名内嵌音轨完整 MP4 走同一计划。
9. **YouTube 拒绝边界**：SABR-only、仅 `signatureCipher`、`LOGIN_REQUIRED` 机器人验证均 0 候选、0 任务、0 媒体请求并展示原因。

另有 `tests/e2e/overlay-quality.mjs` 验收浮窗清晰度：仅悬停只显示“最高/最小”占位且无新增清单请求；显式移入/聚焦/按下控件才加载并默认选中与设置偏好一致的档位；未显式选档直接保存尊重 `preferredQuality`；保存携带加载选项时的 `mediaKey`；HTTP 清单源与首次探测 503 后的重新聚焦重试均有独立夹具。Bilibili 浮窗用例同样从悬停占位进入聚焦加载 `480p/360p` 后保存 `480p`。

历史消融（临时副本）：移除站点解析层后 Bilibili/YouTube HLS 因无候选失败（0/2）；移除 `installBilibiliRefererRules` 后因 CDN 403 失败为 `PART_HTTP`；只使用首个 URL 后因主镜像 503 失败。结论：薄解析层、仅扩展请求的 DNR 规则、主备 URL 轮换均为必要组成。

## 4. 真实公网证据与限制

| 探测 | 实际结果 |
| --- | --- |
| Bilibili 公开视频 `https://www.bilibili.com/video/BV1GJ411x7h7/`（2026-12-18，无登录 Chrome for Testing） | 2 档可用画质；选择 360p 完整下载成功：14,715,748 字节，ffprobe H.264 640×360 + AAC、212.31 s |
| 真实 YouTube `https://www.youtube.com/watch?v=jNQXAC9IVRw` | 被机器人验证拦截；扩展 0 候选、0 任务并展示原因。这是拒绝边界证据，**不是**真实 YouTube 成功下载证据 |

- YouTube 成功路径（HLS/自适应/渐进式）目前仅由合成 E2E 证明；真实网页常见 SABR-only/签名/机器人验证，不保证任意视频可保存。
- Bilibili 只真实验证公开普通投稿单 P 360p；试看/付费/多 P/番剧/地区限制真实字段仍需真实样本校准。若接口只给试看但未标 `is_preview` 且时长未明显更短，仍需补齐判断。
- 跨多个 4 MiB Range 的极大文件、慢速 CDN 限速尚无独立 E2E；Range 206 单块与忽略 Range 的 200 路径已有夹具覆盖。
- 不绕过 DRM、登录/机器人验证、专有签名或访问控制；不新增远程解析服务，不提交商店审核。
