# 变更记录

格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。当前为早期 `1.0` 系列，接口与行为在 2.0 前可能调整。

## [Unreleased]

### Added

- 待补：GitHub CI、贡献文档与下一轮可靠性修复。

## [1.0.0] - 2026-12-17

首个可安装的本地闭环版本（开发快照；GitHub 仓库与 Releases 从这一版开始建立历史）。

### Added

- Manifest V3 扩展，Chrome 116+；只读网络嗅探 + 内容脚本媒体发现。
- 直链：悬浮按钮与 Chrome 原生下载。
- HLS 点播：本机 MediaBunny 转封装，多画质、独立音频组、标准 AES-128。
- 单 Period DASH：自研 MPD 解析、分片下载、本机合成 MP4。
- offscreen 顺序队列、任务持久化、进度、取消、重试、打开文件/定位、历史清理。
- 设置中心、深浅主题、安全文件名、目录模板、画质偏好。
- 明确拒绝并解释 DRM、直播、多 Period DASH、无清单 blob-only 等边界。
- 16 个单元测试、13 个真实 Chromium 端到端场景、真实保存路径验证与 Windows Chrome for Testing 已安装冒烟。

### Fixed

- offscreen vendor 相对路径、HLS 多轨选择与码率估算、DASH composable 音视频合并、offscreen 启动握手。
- MV3 下载启动等待、engine 事件回执；Windows 全新配置首次 `chrome.downloads.download` 被浏览器静默丢失时，8 秒看门狗将任务转为可重试失败而不是永久卡住。
- DASH 的 30 秒超时现在覆盖响应体读取。

### Known limitations

- HLS/DASH 成片整体驻留内存，长视频/4K 未保证；Service Worker 在成品 Blob 与 downloadId 之间重启的恢复仍待修复；真实站点、更多编码/音轨与跨浏览器支持未验证。详见 [ROADMAP.md](ROADMAP.md) 与 [TEST_REPORT.md](TEST_REPORT.md)。

[Unreleased]: https://github.com/stofancy/video-download-helper/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/stofancy/video-download-helper/releases/tag/v1.0.0
