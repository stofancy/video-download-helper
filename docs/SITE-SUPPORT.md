# Bilibili 与 YouTube 站点适配：设计与证据

更新：2026-12-25（自适应优先、X 命名回归；站点适配持续扩展）

## 1. 目标与现状

- **目标**：把浏览器当前会话可访问的媒体稳定保存为本机可播放文件；通用直链/HLS/DASH 走同一套本机引擎，站点特有协议由适配层处理。
- **Bilibili**：读取 `view` / `playurl` 的 DASH 信息并映射为单文件计划，复用本机下载、预算、合并、取消、重试与命名。
- **YouTube**：当前从页面 `playerResponse` 读取可用格式；同时有完整无签名自适应直连时优先 DASH 计划，HLS 作为回退。后续扩展多客户端 InnerTube、签名/n-sig 求解、PO Token、SABR 及本机 Docker yt-dlp 后端。

## 2. 已实现的技术策略

- **按需触发**：只有打开弹窗、悬停浮窗、点击保存等操作才解析站点；缓存以稳定页面身份（Bilibili id+分 P / YouTube videoId）为 key。
- **Bilibili 镜像与 Referer**：视频/音频 URL 列表优先官方 `bilivideo` 镜像；仅在任务真正开始时为扩展自身请求安装会话级 DNR Referer 规则（`tabIds:[TAB_ID_NONE]`、`xmlhttprequest`），任务终态后清理。
- **稳定轨道身份**：Bilibili 使用 `dash:bili:<qualityId>:<w>x<h>:<codec>`，YouTube 使用 `dash:yt:<itag>` / `hls:<track>`；重试按稳定 ID 找同一轨道，找不到时要求重新选择。
- **短期地址不落盘**：任务记录只存规范页面 URL 与 `source.provider`；临时直连/HLS 地址在每次检查或执行时重新解析。
- **YouTube 自适应优先**：`buildYoutubePlan` 返回 `mode` 与 `complete`；完整的自适应音视频直连（`mode=adaptive && complete`）即使和 `hlsManifestUrl` 并存也优先使用。自适应仅部分可用/不可直连时回退 HLS；无 HLS 时使用渐进式直连或可用的自适应子集。
- **YouTube HLS 回退**：支持真实 YouTube HLS 主清单分离的视频轨与音频组，MediaBunny 解析、配对并在本机转封装为 MP4。
- **错误归类**：SABR（含渐进格式同时带 `signatureCipher` 的响应）与仅 `signatureCipher` 分开报告，便于后续按失败类型接入不同提取客户端。
- **Bilibili 试看/DRM 判断**：`is_preview`、`is_drm` 或明显短于正片的试看内容拒绝；带付费/充电标记但当前会话返回完整正片时正常保存。

## 3. 自动化证据

`tests/e2e/site-adapters.mjs`（真实 Chrome E2E，10/10）：

1. Bilibili 普通投稿 DASH：两档画质、H.264/AAC 选择、镜像 503 回退、Range 206、DNR 作用域与清理、360p 精确保存并 ffprobe 校验。
2. Bilibili 稳定轨道：接口交换 360p/480p 顺序后重试仍保存原 360p。
3. Bilibili 试看：`is_preview:1` 夹具 0 候选/0 任务并展示原因。
4. Bilibili 付费/充电标记但返回完整正片：正常列出并保存 360p。
5. YouTube HLS：`hlsManifestUrl` 走 HLS 合并，任务只存规范页面 URL。
6. YouTube HLS 令牌过期重试：重新解析到新清单地址，持久化记录不含 token。
7. YouTube 自适应：无签名 AVC + AAC 直连生成 DASH 计划并保存。
8. YouTube 画质优先级：同时提供低清 HLS 与更高自适应直连时选择自适应 360p，而非 HLS 180p。
9. YouTube 渐进式：无签名内嵌音轨 MP4 走 DASH 计划并保存。
10. 失败路径：SABR-only、SABR+渐进签名混合、仅签名、机器人验证均 0 候选/0 任务并展示对应原因。

另外 `tests/e2e/x-naming.mjs` 验证 X portal 视频归属、无正文帖与回退文件名；`npm test` 全量通过。

## 4. 真实公网与诊断证据

- 真实 YouTube HLS 回退：真实 HLS 主清单（17 条轨道，含独立音频组）经 MediaBunny 在扩展 offscreen 中完成 240p 下载，7.78 MB、H.264 426×240 + AAC。
- 真实 YouTube 自适应直连：真实 `adaptiveFormats` 直连 URL 在扩展内被解析为 8 档（144p–2160p），选择 360p itag 134 下载并保存为 11.83 MB、213.09 s、H.264 640×360 + AAC。
- 真实 Bilibili 普通投稿 360p：14.7 MB、H.264 640×360 + AAC、212.3 s。
- 当前未登录公网环境下的部分 YouTube 页面仅返回 `serverAbrStreamingUrl` 与无 URL 的 `adaptiveFormats`，扩展会明确报 SABR；这类页面由路线图中的多客户端提取、PO Token/SABR 或本机 Docker 后端处理。

## 5. 下一步

1. 扩展内多客户端 InnerTube 轮换与失败回退。
2. 沙箱内播放器 JS 签名/n-sig 求解，建立可更新测试夹具。
3. PO Token/BotGuard 方案与 SABR 分片支持评估。
4. 可选本机 Docker 后端（yt-dlp/ffmpeg/MeTube 等）与扩展设置/任务状态对接。
