# 本机 MeTube 后端集成

扩展默认使用内置引擎。启用 **YouTube 下载后端：本机 MeTube** 后，YouTube 页面由本机 Docker 中的 [MeTube](https://github.com/alexta69/metube)（yt-dlp + ffmpeg）解析并下载；Bilibili、X 与通用直链/HLS/DASH 仍由扩展本机处理。

## 启动

```bash
# 根目录提供了 docker-compose.meetube.yml
docker compose -f docker-compose.meetube.yml up -d
# 或者：
docker run -d --name metube \
  -p 127.0.0.1:8081:8081 \
  -v ~/Downloads/YouTube:/downloads \
  -e CORS_ALLOWED_ORIGINS='*' \
  ghcr.io/alexta69/metube
```

在扩展「设置」中勾选启用并填写 `http://127.0.0.1:8081`，点击「测试 MeTube 连接」应显示 MeTube 与 yt-dlp 版本。

## API 映射

| 扩展动作 | MeTube API | 说明 |
| --- | --- | --- |
| 检查连接 | `GET /version` | 返回 MeTube/yt-dlp 版本 |
| 提交下载 | `POST /add` | `{url, download_type:'video', codec:'auto', format:'mp4', quality, playlist_item_limit:1, auto_start:true}`；`quality` 为 `best`、`2160`…`240` 的按高度上限选择 |
| 查询队列/历史/进度 | `GET /history` | 每 0.7s 轮询 `queue`/`pending`/`done`，把 `preparing/queued/downloading/processing/finished/error` 映射为扩展任务状态；用提交前的 `timestamp` 基线避免误取旧的同 URL 历史记录 |
| 取消 | `POST /delete` | `{where:'queue', ids:[url]}` |
| 重试 | 新建任务再次 `POST /add` | 扩展重试仍以规范 YouTube 页面 URL 提交 |

扩展设置里的画质选项是 MeTube 的上限选择器（例如 `MeTube ≤720p` 对应 MeTube `quality=720`），实际可选高度由容器内 yt-dlp 决定，因此不把猜想的分辨率写成真实清单。

## 文件位置与 cookies

- MeTube 把文件写入容器 `/downloads`，即 compose 中的 `./downloads/meetube`（或 `docker run -v` 的宿主机目录）。与使用 Chrome 下载目录的内置引擎不同，这类任务不会出现在 Chrome 下载记录；扩展完成卡片显示 MeTube 返回的文件名。
- 遇到 YouTube 机器人校验（yt-dlp 日志 `Sign in to confirm you’re not a bot` / `No video formats found`）、年龄限制或会员视频时：确保 Chrome 已登录 YouTube 并完成页面验证，然后在扩展下载记录中重试任务（或重新发起下载）。从 1.1.8 起，提交/重试 MeTube 任务前扩展会自动读取 `youtube.com` Cookie、转换为 Netscape `cookies.txt` 并刷新到本机 MeTube `/upload-cookies`，不需要每次手动点同步；设置页的 **「同步 Chrome 的 YouTube Cookie 到 MeTube」** 手动按钮与连接测试的 Cookie 状态仍然保留，可用于立即刷新/检查。也可以继续在 MeTube 页面 `Advanced Options → Upload Cookies` 手动上传。cookies 只保存在本机 MeTube 状态目录，不写入扩展存储，也不发给第三方；Chrome 没有 YouTube Cookie 时自动同步会跳过。
- 扩展 service worker 的请求带 `Origin: chrome-extension://...`，MeTube 必须设置 `CORS_ALLOWED_ORIGINS=*`（或显式列出该扩展 origin）才会接受 `/add`。
- 若使用 Clash Verge TUN/fake-IP 导致公网域名解析为 `198.18.x.x` 或 Docker Desktop 内部转发，MeTube 默认 SSRF 保护会拒绝，需要 `ALLOW_PRIVATE_ADDRESSES=true`；Compose 已默认开启。

## 下载速度与网络路由

- 真正原因是 **Docker 容器的直连流量没有走浏览器使用的 Clash Verge 代理链路**，被 YouTube 按直连 IP/单连接限速到约 0.1 MB/s；不是需要降低画质。Windows 浏览器通过 Clash TUN 分流可以跑到 100 Mbps 以上，但 Docker Desktop Linux VM 的直连出口是另一条路径。
- `docker-compose.meetube.yml` 把 yt-dlp 的 `proxy` 指向 Windows 上的 Clash Verge mixed-port：`http://host.docker.internal:7897`（已在运行容器内实测可直达），并配置 `external_downloader=aria2c`（镜像自带 aria2）16 连接分段下载。需要重启/重建容器生效；Clash mixed-port 不是 7897 时改 Compose；Clash 未启动时去掉 `proxy`，否则会下载失败。
- 同一条 4K AV1 轨道（229 MiB）实测：容器直连约 0.1 MB/s；经 Clash 单连接约 2–5 MB/s 且出现分段降速；**Clash + aria2c 16 连接约 21.5 MiB/s，视频 11 秒下完**；加音频、ffmpeg 合并与元数据处理总耗时约 44 秒，4K 产物 243,823,847 字节。
- 排查顺序：先确认 `docker exec metube curl -x http://host.docker.internal:7897 -I https://www.youtube.com/` 可达，再确认 MeTube 挂载的 `YTDL_OPTIONS` 含 `proxy` + `aria2c`。可用 `curl http://127.0.0.1:8081/history` 看实时速度；临时文件名 `.f401.mp4` 表示当前是 4K AV1 轨，`CN:16 DL:21MiB` 表示 aria2c 16 连接工作正常。

## 实测体积与资源（2026-12-25）

测试镜像：`ghcr.io/alexta69/metube:latest`（MeTube 2026.12.24，yt-dlp 2026.12.12，Linux amd64）。

| 指标 | 实测 |
| --- | --- |
| 拉取压缩层总大小 | 约 **284 MiB**（11 层） |
| 本地解压后镜像/占盘 | 约 **1.08 GB** |
| 空载（健康检查完成） | RSS/内存约 **160 MiB**，CPU 0.00%，21 个进程/PID |
| 下载一个小型公开 MP4 后 | 内存约 **229 MiB** |
| 完成一个 YouTube 360p 下载后 | 内存约 **389 MiB**，32 个 PID；下载/ffmpeg 阶段 CPU 随转码/合并瞬时升高 |
| 真实 YouTube 360p 产出 | 9,174,829 字节，保存于容器 `/downloads` |
| 4K 下载实测（Clash + aria2c 16 连接） | 4K AV1 视频 229 MiB @ **21.5 MiB/s**，约 11 秒；总耗时约 44 秒；总产物 243,823,847 字节 |

以上是 `docker stats` 容器自身口径，不含 Docker Desktop/WSL2 虚拟机额外开销；首次拉取后可持续复用，不需要每个任务重复启动容器。镜像随 MeTube 发布自动更新 yt-dlp，建议保持容器更新。

## 自动化验证

- `tests/e2e/meetube.mjs`：本地模拟 MeTube API，验证设置页启用/连接测试、Chrome YouTube Cookie 读取与 Netscape 格式 `/upload-cookies` 上传、连接测试报告 Cookie 已配置、SABR-only YouTube 页面仍产生 `MeTube · yt-dlp` 候选、画质 `720` 映射到 `/add`、进度轮询到 `finished`、完成文件名与大小回写、浮窗直接保存走 `best`、取消调用 `/delete`、上游失败消息透传。
- 真实链路手动验证：真实扩展加载真实 YouTube `dQw4w9WgXcQ` 页面 + 真实 MeTube 容器，选择 `MeTube ≤360p`，扩展任务从 `queued` 轮询到 `completed`，保存 9,174,829 字节并显示 MeTube 返回文件名。
