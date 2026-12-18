# Bilibili 适配与 YouTube 拒绝边界：问题、取舍与证据

更新：2026-12-18（未发布，随 1.1.5 之后的 Unreleased 变更）

## 1. 问题与结论

用户要的是「公开可访问的媒体 → 本机可播放文件」。通用只读网络嗅探对 Bilibili 普通投稿无效：播放器用 blob/MSE 播放分离的 DASH fMP4，页面不请求 `.mpd`，CDN 还会检查 `Referer: https://www.bilibili.com/`。

因此采用**薄翻译层**：读取 Bilibili 页面当前会话公开的 `view` / `playurl` 信息，把获准的 DASH 视频/音频翻译成现有单文件 DASH 计划，复用既有预算、下载、合并、取消、重试与命名。只有用户在弹窗/悬停/保存等明确动作下才发起站点请求；被动浏览与工具栏空闲刷新不请求 Bilibili。

**YouTube 结论**：按第二轮评审的发布政策建议，移除 YouTube 下载成功路径。即使 `playerResponse` 给出 `hlsManifestUrl`、无签名自适应或渐进式地址，也不生成候选或任务；只解析页面状态并展示“不提供 YouTube 下载”或登录/机器人/内容验证等边界原因。manifest、README、设置页不再宣传 YouTube 适配。原因是 Chrome Web Store 对“促成未经授权下载受版权保护内容”的政策风险，以及缺少真实公网成功证据。

## 2. 安全、隐私与正确性边界

- **DNR Referer 作用域**：只有 Bilibili 任务真正开始前才用 `declarativeNetRequest.updateSessionRules` 安装会话规则；条件为 `requestDomains:[plan CDN host]`、`tabIds:[TAB_ID_NONE]`、`resourceTypes:['xmlhttprequest']`，只匹配不是来自标签页的扩展自身 fetch。不会改写页面请求；全部 Bilibili 任务结束/取消/失败后移除规则，浏览器重启也会清除。E2E 用本地探针页验证规则生效期间页面请求 Referer 未被改写。
- **稳定轨道身份**：Bilibili 视频计划保留真实质量 id + 宽高 + 编码族作为 `trackKey`（例如 `dash:bili:16:640x360:avc`）。重试/重新扫描后按完整 ID 匹配，接口交换 360p/480p 顺序时不会按旧下标错取 480p；找不到原轨道返回 `VARIANT_GONE` 要求重选。
- **付费/充电/试看/DRM**：`view` 的 `is_upower_exclusive`、`is_paid`、`is_charge`、`rights.is_pay/ugc_pay/pay` 及 `playurl` 的 `is_preview`/`is_drm` 或明显短于正片的时长会直接拒绝，0 候选、0 任务。字段覆盖仍需以真实受限样本继续校准。
- **取消/重试与规范身份**：任务只持久化规范页面 URL、`source.provider` 与稳定轨道 ID；重试从规范页面重新解析计划，不落盘短期媒体地址。
- **超时**：引擎 fetch 的 30 秒是空闲超时（等待响应头或 body 任一下一数据块），收到数据即重置，不是大文件总时长上限。

## 3. 数据流

```text
用户打开弹窗/悬停/点击
  → providers.resolveBilibili：view API → 选中的分 P cid → playurl API(fnval=4048)
    → 拒绝付费/充电/试看/DRM → buildBilibiliPlan（去重、同分辨率优先 H.264、音频优先 AAC）
    → 轨道带稳定 trackKey，URL 列表优先官方 bilivideo 镜像、保留备份
  → tab-registry 按 providerPageKey 缓存；candidate.url 为规范 Bilibili 页面
  → 开始任务：再次从规范页面解析计划 → 预算检查 → 安装仅扩展请求的会话 Referer 规则
  → engine.start → 下载单文件轨道（支持 Range 时 4 MiB 分块，忽略 Range 时按单流接受）
    → MediaBunny 合并 → Blob → Chrome 下载 → 任务终态后清理 DNR 规则
```

- 主题到轨道：`bilibiliTrackKey` 由真实质量 id、宽高、编码族组成；去重分组保持同质量优先 H.264/AVC。
- 计划缓存：按 `providerPageKey`（Bilibili id + 分 P / YouTube videoId）统一标签 URL 与规范 URL 的缓存键，避免同一视频重复请求或 notice 丢失。
- YouTube：解析 `ytInitialPlayerResponse` 只用于区分页面不可读、登录、机器人/内容验证、一般不支持；**任何 streamingData 都不转成候选或计划**。

## 4. 消融与自动化证据

`tests/e2e/site-adapters.mjs`（真实 Chrome E2E，4/4）：

1. **Bilibili 公开 DASH 适配**：两档画质（480p/360p）去重并优先 H.264；选 360p 只用 360p 视频与最佳 AAC；CDN 强制 Referer，主镜像 503 后回退备份镜像；备份镜像返回支持 Range 的 206 响应；任务执行时 DNR 会话规则限定 `tabIds:[-1]`/`xmlhttprequest`，页面探针请求 Referer 未被改写，任务结束后规则清空；ffprobe 验证 640×360 H.264+AAC。
2. **Bilibili 稳定轨道身份与重试**：首次 360p 分片 503 使任务失败；接口交换 360p/480p 顺序并恢复后重新扫描再重试，只请求 `/flaky-ok/h264-360.m4s` 且 ffprobe 640×360；任务 `source.url` 为规范页面。
3. **Bilibili 受限内容**：充电/付费与试看夹具均 0 候选、0 任务并展示受限原因。
4. **YouTube 边界**：HLS、自适应、渐进式、SABR-only、仅签名、机器人验证共六类页面全部 0 候选、0 任务、0 媒体请求；仅当打开弹窗等明确动作后才请求 watch 页面；分别展示“不提供下载”政策说明或机器人验证具体原因。

历史消融（临时副本）：移除站点解析层后 Bilibili 目标用例无候选失败；移除 `installBilibiliRefererRules` 后因 CDN 403 失败为 `PART_HTTP`；只使用首个 URL 后主镜像 503 失败。结论：薄解析层、仅扩展请求的 DNR 规则、主备 URL 轮换均为真实可用性必要组成。

## 5. 真实公网证据

| 探测 | 实际结果 |
| --- | --- |
| Bilibili 公开视频 `https://www.bilibili.com/video/BV1GJ411x7h7/`（2026-12-18，无登录 Chrome for Testing） | 2 档可用画质；选择 360p 完整下载成功：14,715,748 字节，ffprobe H.264 640×360 + AAC、212.31 s |
| 真实 YouTube `https://www.youtube.com/watch?v=jNQXAC9IVRw` | 被机器人验证拦截；扩展 0 候选、0 任务并展示原因。YouTube 成功下载路径已移除，不再是产品承诺 |

## 6. 尚未证明与边界

- Bilibili 只验证公开普通投稿单 P；多 P、番剧、付费/充电/地区限制的真实接口字段仍需继续验证（自动化夹具覆盖代表性字段与 `is_preview`）。
- 跨多个 4 MiB Range 的极大文件尚未有独立大文件/限速 E2E；Range 206 单块响应与忽略 Range 的 200 路径已有夹具覆盖。
- 付费/试看判断可能随 Bilibili 接口字段变化；漏判时应优先修复为明确拒绝，不把试看当正片保存。
- 不绕过 DRM、登录/机器人验证、专有签名或访问控制；不新增远程解析服务。
