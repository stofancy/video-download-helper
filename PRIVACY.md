# 隐私说明（Video Download Helper 1.1.10）

生效日期：2026-12-15；更新：2026-12-25（可选本机 MeTube 后端与用户触发的 YouTube Cookie 同步）

## 摘要

**扩展没有账号、没有开发者运营的服务器、没有分析或遥测，也不会把用户访问的网址、视频标题、Cookie 或下载内容发送给开发者或第三方。** 所有检测、媒体处理、存储和下载都发生在用户自己的 Chrome 中。

## 本机保存的数据

| 存储位置 | 键/内容 | 用途与生命周期 |
| --- | --- | --- |
| `chrome.storage.local` | `vdh.settings.v1`：下载子目录、文件名模板、是否显示悬浮按钮、是否询问保存位置、默认画质偏好 | 用户设置；保持到用户修改或卸载扩展 |
| `chrome.storage.local` | `vdh.jobs.v1`：任务 id、时间、标题、媒体源 URL、页面 URL、站点适配器标识（`provider`）、画质标识、目标文件名、实际保存路径、下载 id、进度/字节数、错误信息 | 弹窗的「下载记录」、进度/取消/重试；终态记录保留最多 30 天/整体最多 80 条，用户可清空已完成/失败记录或移除单条。站点适配的短期签名媒体 URL 不写入任务记录，重试时重新解析 |
| `chrome.storage.session` | `vdh.tab.v1:<tabId>`：当前标签页发现的媒体 URL、类型、大小、标题/封面/时长、HLS 清单分析缓存、用户临时隐藏的候选 | 仅本次浏览器会话；标签页关闭即删除对应键，浏览器重启清空 |
| `chrome.storage.session` | `vdh.logs.v1`：最近最多 200 条 INFO/WARN/ERROR 诊断日志（阶段、耗时、字节数、安全化 URL、错误码/消息） | 仅本次浏览器会话；浏览器重启清空；设置页可查看、复制与清空；不持久化到磁盘或发送到外部 |
| Chrome 下载管理器 | 下载文件内容、保存路径、下载历史 | 由 Chrome 按用户自身的下载设置管理，不属于扩展专有存储 |

扩展不读取浏览历史、书签、密码、表单数据或其它扩展数据。在用户点击「同步 Chrome 的 YouTube Cookie 到 MeTube」，或向已启用的本机 MeTube 提交/重试 YouTube 任务前，扩展会通过 `chrome.cookies` 读取 `youtube.com` 域的 Cookie，转换为 Netscape cookies.txt 并上传到用户填写的**本机** MeTube `/upload-cookies`；不发送给开发者或任何第三方，也不在扩展本地持久化这份 Cookie 文本。若 Chrome 中没有 YouTube Cookie 则跳过自动同步。

## 网络请求

- **媒体发现**：扩展只被动观察当前标签页已经发出的 HTTP(S) 请求（`webRequest` 只读，不拦截、不修改）。
- **清单分析**：当检测到 HLS（`.m3u8`）候选时，扩展会请求该清单一次以识别主/子清单关系；用户点击「选择画质」，或在视频浮窗中把指针移入/聚焦/按下清晰度控件时，才会请求清单、密钥 URI 与首段元数据以读取分辨率/时长/预计大小；仅悬停显示保存按钮不会触发这项探测，探测失败保留占位并在后续显式交互时限频重试。
- **保存**：直链由 Chrome 下载；HLS/DASH 由本机 offscreen 引擎请求原清单指定的清单、分片和密钥 URI，再交给 Chrome 保存。请求只发往这些媒体原本所在的站点（及其重定向目标），不会经过开发者或第三方解析/下载服务。
- **可选本机 MeTube 后端**：用户在设置页显式启用并填写地址后，YouTube 任务的提交、进度轮询、取消与 Cookie 同步只会发往该用户指定的本机 MeTube 地址（默认 `http://127.0.0.1:8081`）；媒体由本机 Docker 容器中的 yt-dlp 下载到容器挂载目录。遇到机器人校验时可点击设置页的 Cookie 同步按钮，由用户在 MeTube 容器状态目录保存 `cookies.txt`。未启用/未点击同步时不会发出任何 MeTube 请求或读取 YouTube Cookie。
- **站点适配（Bilibili / YouTube）**：只有当用户打开弹窗、悬停视频或点击保存等明确操作后，扩展才会带当前浏览器会话的凭据请求站点自身的页面/接口；被动浏览、工具栏空闲刷新不触发站点适配请求。Bilibili：请求 `api.bilibili.com/x/web-interface/view` 与 `x/player/playurl`（读取标题、封面、当前会话可用的 DASH 画质地址）以及这些地址指向的 Bilibili CDN；接口只返回试看片段（`is_preview`/时长明显更短）或 DRM 时明确失败，返回完整正片时正常保存。YouTube：当前版本请求 `www.youtube.com/watch` 页面读取 `playerResponse`，在提供标准 `hlsManifestUrl` 或无签名直连媒体地址时请求对应 HLS/DASH 地址；仅返回 SABR、签名、登录/机器人/内容验证时显示失败原因。当前请求不经过开发者或第三方解析服务；后续加入本机 Docker 后端时将在设置页显式开启并把请求发往用户指定的本机地址。
- **Bilibili CDN Referer**：部分 Bilibili CDN 要求页面来源。只有 Bilibili 任务真正开始执行时才使用 `chrome.declarativeNetRequest.updateSessionRules` 增加仅当前浏览器会话有效的规则；规则限定 `tabIds: [TAB_ID_NONE]`（只匹配不是来自标签页的请求，即扩展自身 fetch）与 `resourceTypes: [xmlhttprequest]`，只作用于公开 playurl 返回的计划内 CDN 主机，设置 `Referer: https://www.bilibili.com/`。不修改标签页/页面的网络请求，不持久化规则；任务结束且没有活跃 Bilibili 任务时删除会话规则，浏览器重启也会清除。
- **截图/封面**：弹窗仅在页面提供了 HTTP(S) 封面时加载该封面作为缩略图，并设置 `referrerPolicy="no-referrer"`；不额外上传。
- **没有远程代码**：所有 JavaScript 与媒体库都随扩展本地打包，不在运行时下载或 eval 远程脚本。
- **页面触发与消息来源边界**：浮窗保存只响应 `isTrusted` 的真实用户手势；关闭悬浮按钮后按钮隐藏且禁用。内容脚本只能提交当前标签页的媒体快照/保存/画质请求；引擎事件只接受 offscreen 文档，设置与任务控制只接受扩展页面；来源不符的请求返回 `FORBIDDEN` 或被忽略。

## 权限说明

| 权限 | 为什么需要 |
| --- | --- |
| `downloads`、`downloads.open` | 把完成的文件保存到 Chrome 下载目录、读取进度/完成/错误状态、定位文件；`downloads.open` 仅在用户点击「打开文件」时由 Chrome 打开已保存文件 |
| `storage` | 在本机保存设置、临时检测状态和任务记录 |
| `cookies` | 仅在用户点击「同步 YouTube Cookie」时读取 `youtube.com` Cookie 并上传到用户指定的本机 MeTube，用于通过 YouTube 登录/机器人校验；不做后台轮询、不发给第三方、不写入扩展存储 |
| `offscreen` | 使用无界面的扩展文档运行本地 HLS/DASH 解析、分片下载和文件合并 |
| `webRequest` | 只读观察页面媒体请求，识别真实的直链、HLS 与 DASH 地址 |
| `declarativeNetRequestWithHostAccess` | 用已有的 http/https host 权限为扩展自身的 Bilibili CDN 请求添加会话级 Referer 规则；不拦截页面流量，无新增 host 范围 |
| `http://*/*`、`https://*/*` host 权限 | 在任意普通网页中运行内容脚本、读取媒体请求和清单/分片。产品定位是通用检测而非站点白名单；用户可选择只在需要的场景启用扩展 |

扩展不申请 `history`、`tabs`、`scripting`、`management` 等权限，也没有 native messaging host。

## 用户控制与数据删除

- 设置页可关闭悬浮按钮、调整目录/文件名/画质偏好；
- 设置页及弹窗可清除已完成/失败/取消的历史记录：**只删除扩展内的记录，不删除已下载到磁盘的文件**；
- 单个历史记录可用 × 移除；候选卡片可用 × 从当前页面临时隐藏（刷新页面恢复）；
- 关闭标签页自动清理该页检测缓存；卸载扩展会由 Chrome 清除扩展本地存储；
- 如希望删除下载的文件，请在操作系统文件管理器中自行删除。

## 安全与网络说明

- 当前版本不支持无密钥 DRM 内容的解密；YouTube 仅返回 SABR、专有签名或机器人/登录验证时会明确失败；Bilibili 试看片段/DRM 会失败，完整正片正常保存；
- 不提供遥测、广告或远程配置；
- 过期签名链接、站点接口变更或网络限制可能造成失败；错误信息仅在本地弹窗/记录中显示，不上报。

## 联系与变更

本扩展作为本地项目提供，没有开发者运营的在线服务。若未来版本引入需要联网的数据处理（不会作为默认），将先更新本说明并在扩展界面中明确告知。
