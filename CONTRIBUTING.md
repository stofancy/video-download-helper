# 参与贡献

感谢愿意改进这个项目。它是纯本机、无后端的 Chrome MV3 扩展；提交改动前请先读 [ARCHITECTURE.md](ARCHITECTURE.md) 与 [PRIVACY.md](PRIVACY.md)。

## 开发环境

- Node.js 22+（CI 同时覆盖 22 与 24）
- Chrome / Chrome for Testing 116+；自动化脚本使用 Playwright 管理的 Chrome for Testing
- `ffmpeg` 与 `ffprobe` 仅用于重新生成夹具和独立验证输出，不是扩展运行时依赖

```bash
npm ci
./node_modules/.bin/playwright-core install chromium
npm test            # 与 npm run test:e2e 相同：只运行真实 Chrome 端到端
npm run test:e2e
npm run build
```

如果浏览器在非默认位置，可设置 `CHROMIUM_PATH=/absolute/path/to/chrome`。

## 分支、提交与 PR

- 从最新 `main` 建短分支：`feat/...`、`fix/...`、`docs/...`、`chore/...`。
- 提交使用 Conventional Commits，例如 `fix(engine): survive service worker restart with ready blob`。标题说清结果；正文解释“为什么”和验证方式。
- 一个 PR 只解决一个问题；描述里写动机、行为变化、风险与执行的测试命令，关联 issue。
- 不要直接推送到 `main`；需要时先 rebase 到最新 `main`，不要改写已经共享的历史。
- 不提交 `node_modules/`、`dist/`、个人 Chrome 配置、签名私钥、真实 cookie/短期签名 URL 或用户下载内容。

## 改动要求

- **只用端到端验收，不写单元测试**：本仓库不设 `tests/unit`、不写 mock/纯函数断言型测试，也不为内部模块设置单独测试门禁。`npm test` 只是 `npm run test:e2e` 的别名；CI 只运行真实 Chrome 扩展 E2E 与构建。
- **验收条件从用户结果倒推**：每个行为变更先写清“在哪个真实页面/操作 → 期待用户看到什么 → 独立证据是什么 → 失败时不得发生什么”。自动化必须从用户路径进入（真实浏览器加载已构建扩展、点击悬浮按钮/popup/设置、真实下载或等待真实失败），不要从内部函数或假对象获取信心。
- **先写失败 E2E 再修**：先让真实端到端场景在旧实现上失败，再修实现；禁止用单元测试替代未覆盖的用户路径。
- **在最终边界验真**：成功必须有真实落盘产物，媒体由 `ffprobe` 验证编码、尺寸、时长；失败必须断言实际未写入文件、未请求不该请求的数据，并核对工具栏/弹窗用户可见提示。只断言内存对象、日志或调用次数不算交付。
- **不越界**：不加入绕过 DRM、付费墙、访问控制、专有签名或反爬的功能；不要把站点适配器重新变成核心。
- **隐私默认值**：不引入遥测/远程后端/远程代码；增加权限或外发网络请求必须在 PR 中单列并更新 [PRIVACY.md](PRIVACY.md)。
- **用户数据只走安全 DOM API**：文本用 `textContent`/`createElement`，不要拼接不可信 `innerHTML`。
- **版本一致**：发布前同步 `extension/manifest.json`、`package.json`、`package-lock.json`，遵守 Semantic Versioning；预发布可带 `-beta.N`。
- 保持改动小而可审查；重构和功能变更尽量拆开。

## 发布（维护者）

1. 更新 [CHANGELOG.md](CHANGELOG.md) 与版本号。
2. 在 `main` 通过 CI 后创建签名/ annotated tag：`git tag -a vX.Y.Z -m "vX.Y.Z" && git push origin vX.Y.Z`。
3. 推送 tag 触发 `.github/workflows/release.yml`：在真实 Chrome 重跑全部 E2E 与构建（不运行单元测试），校验 tag 与扩展版本一致，发布 `dist/` 两个 zip 与 `SHA256SUMS.txt` 到 GitHub Releases。
4. `dist/` 是构建产物，不入库；用户一律从 Releases 下载。

## 报告安全问题

请勿在公开 issue 贴可利用细节、cookie 或个人视频链接；遵循 [SECURITY.md](SECURITY.md)。
