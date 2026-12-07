# MyDownloader 开发交接

交接日期为 2026 年 12 月 4 日（北京时间）。接手仓库根目录由项目所有者提供。在工作区根目录打开 Windows PowerShell，继续 `custom-dev`。源码版本为 **1.0.6**（公开 BT 在速度低于 10 MiB/s 时持续扩 Peer，默认 Peer 上限 400）。来源为 Motrix 2.4.8。磁力策展修复基准为 `c207ece7`；1.0.6 打包改动可能仍在工作区未提交。

## 当前接手状态（Cursor）

Cursor 于 2026-12-04 从 `a7868946`（`refs/checkpoints/mydownloader-grok-handover`）接手。优先范围见 [TODO.md](TODO.md)。隔离证据：`output/ci/cursor-bt-phase0/`。

阶段 0–3 对照后已修复磁力长期超时（设置版本 **15**）：策展 Tracker（仅非私有）、CDN Tracker 源默认开启、`reselect()` 保留上一轮有效列表。隔离 Electron：HTTPS 清单完成；死 Tracker Raspberry 磁力约 28 秒进入下载。

**1.0.6 本地包**在 `release/mydownloader-1.0.6/`。1.0.5 去掉不可达 UDP 补充 Tracker。1.0.6 让引擎在整任务速度低于 10 MiB/s 时继续向 Tracker 要 Peer，并把原默认 128 的 Peer 上限升到 400。现场仍走 `singbox_tun` 时，连不上的节点不会变成带宽。请退出后安装 1.0.6，已有任务会在下次启动套用新上限。

## 接手与交回

```powershell
git status --short --branch
git log -6 --oneline
git show -s --format="%h %s" refs/checkpoints/mydownloader-grok-source
git show -s --format="%h %s" refs/checkpoints/mydownloader-grok-handover
```

`mydownloader-grok-source` 固定交接前的业务基准。`mydownloader-grok-handover` 固定含这批交接文档的提交。保留既有标签和阶段引用。如需单独查看交接快照，可运行 `git switch -c review/grok-handover refs/checkpoints/mydownloader-grok-handover`。请从当前文件继续，并按 [TODO.md](TODO.md) 确认本轮开发范围。交回 Codex 时更新测试和待办，提供起止提交、已执行命令、失败证据、产物版本及尚未提交的内容。

## 技术架构

| 层 | 职责与入口 |
| --- | --- |
| Electron 桌面 | `src/main/index.ts` 装配生命周期、窗口、配置、任务和引擎。`src/main/ipc/` 执行经过校验的命令和查询。`src/preload/` 暴露窄接口，保留上下文隔离与沙箱。|
| 界面 | `src/renderer/` 的 React、TypeScript、Vite、Zustand 与现有组件。下载页及详情在 `src/renderer/routes/downloads/`，设置在 `src/renderer/routes/settings/`。使用 `@renderer/lib/transport` 调取实测任务数据。|
| 共享契约 | `src/shared/protocol/` 的 `Commands`、`Queries`、`Events`，Zod 设置与输入校验在 `src/shared/schemas/`，任务与引擎类型在 `src/shared/types/`，语言资源位于 `src/shared/locales/`。|
| 下载核心 | `src/core/task/`、`src/core/torrent/`、`src/core/tracker/` 和 `src/core/session/` 负责任务 ID、磁力接力、Tracker 策略、落盘和恢复。`src/core/engine/engine-adapter.ts` 是抽象接口，`src/core/engine/aria2/` 管理锁定的 aria2 子进程、JSON-RPC、状态转换和诊断。|
| 数据与桥接 | `motrix.db` 持久化任务、实例、文件和活动等。`aria2.db` 及其 WAL 由引擎维护并记录检查点。`src/core/bridge/` 和 `src/core/bridge-receiver/` 为应用提供 MDXP 接入。Windows Native Messaging host 和文件落盘辅助进程在 `packages/native-host/` 和 `packages/finalize-fs/`。|
| 可选服务器 | `src/server/` 使用 HTTP／WebSocket 传输，复用相同 `src/core/`。该主机的部署规则与 Windows 桌面分开。|
| 构建与打包 | `scripts/engine.lock.json` 锁定引擎与哈希。Vite 输出 Electron 主进程、preload、QuickJS worker 与 renderer。`electron-builder.json` 从 `dist/electron-app/` 生成 Windows NSIS/ZIP，保留许可证和 `scripts/prepare-windows-uninstall.mjs` 的卸载白名单。|

开发配置通常位于 `%APPDATA%\MyDownloader-dev`，安装版通常位于 `%APPDATA%\MyDownloader`，ZIP 内的 `data/` 触发独立便携配置。代码入口是 `src/main/platform/services.ts`。用户数据、数据库、原始日志、浏览器桥接资料和历史下载都需要留在本机。

## 已验证的工具链

Windows x64，Git `2.56.1.windows.2`、Node.js `26.14.0`、npm `11.21.3`、项目 pnpm `12.23.0`、Electron `45.5.0`、Rust/Cargo `1.94.1`、Visual Studio 2022 Build Tools x64。当前全局 pnpm 是 `11.25.0`，应优先使用项目期望的 `12.23.0`。`package.json` 和 `pnpm-lock.yaml` 是版本依据。aria2 为 `1.37.0-motrix.27`，`better-sqlite3` 验证版本为 `13.2.0`，Node 测试和 Electron 运行分别使用对应 ABI。

在同一工作区复用现有依赖时，可以只在当前会话配置 PATH 和本机缓存。下面假定 Phase 2 工具目录仍在。上游源码检出不含这些忽略文件。

```powershell
$cache = Join-Path (Get-Location).Path 'output/ci/phase-2'
$tool = Join-Path $cache 'tools/node_modules/.bin'
if (Test-Path (Join-Path $tool 'pnpm.cmd')) { $env:Path = "$tool;$env:Path" }
$env:NODE_OPTIONS = '--dns-result-order=ipv4first'
pnpm.cmd --version
```

如需离线复用，设置当前 PowerShell 的 `PNPM_CONFIG_STORE_DIR` 指向上述缓存的 `pnpm-store`，需要 Rust 时使用该目录下的 `cargo`、`rustup`，检查离线依赖是否齐备。仅在新环境缺少依赖时，使用 `pnpm.cmd install --frozen-lockfile`，并按项目脚本校验 Electron、锁定的 aria2 和最后运行的 native ABI。脚本执行策略无需改动。`Start-MyDownloader.cmd` 采用 CRLF，双击启动已构建的开发版。

架构边界脚本需要 PATH 中可执行的 `grep.exe`，本机可使用 Git for Windows 的 `usr/bin`。如果仓库级 Biome 的输出是 CRLF 造成的全仓格式差异，可在工作区 `output/ci/` 用 `git -c core.autocrlf=false -c core.eol=lf archive` 提取同一提交，复用现有 Biome，检查完整 LF 快照。

## 构建和运行

```powershell
pnpm.cmd start
# 使用已有本地构建时也可以双击 Start-MyDownloader.cmd。
pnpm.cmd run build:electron
# JS 单组件重建示例，完整运行需要相应的其他构建输出。
pnpm.cmd exec vite build --config vite.main.config.ts
pnpm.cmd exec vite build --config vite.preload.config.ts
pnpm.cmd exec vite build --config vite.renderer.config.ts
```

快速启动依赖 `dist/main/index.cjs`、`dist/preload/preload.cjs`、`dist/renderer/index.html` 和本地 Electron。完整桌面构建还包含 worker、原生插件和内置资源。`pnpm.cmd run build` 会执行一套完整桌面构建。遇到模块 ABI 错误，先确认测试或 Electron 运行所需的 ABI，使用 `scripts/ensure-native-abi.mjs` 对应目标。之前 Vite 只绑定 IPv6 环回造成 `ERR_CONNECTION_REFUSED`，使用本次会话的 `NODE_OPTIONS` 后可访问开发窗口。

后续获得打包授权时，可按以下顺序运行。它会写入新的本地产物，记录干净 Git 提交及实际构建时间。沿用 x64 Native Tools 环境和仓库工作流。

```powershell
pnpm.cmd run build:builtin
pnpm.cmd run build:native-host -- --platform win32 --arch x64
pnpm.cmd run build:finalize-fs -- --platform win32 --arch x64
pnpm.cmd run build:electron
pnpm.cmd run stage:electron -- --platform win32 --arch x64
$env:ELECTRON_BUILDER_CACHE = Join-Path (Get-Location).Path 'output/ci/phase-6/electron-builder-cache'
pnpm.cmd exec electron-builder --win nsis zip --x64 --publish never "-c.directories.output=release/mydownloader-local"
pnpm.cmd run verify:electron-package -- --platform win32 --arch x64 --app-dir release/mydownloader-local/win-unpacked
# Node 26 下需 --import tsx；便携 data/ 会覆盖 MOTRIX_USER_DATA，smoke 前先旁路该目录。
pnpm.cmd exec node --import tsx scripts/smoke-electron-package.mjs -- --platform win32 --arch x64 --app-dir release/mydownloader-local/win-unpacked
```

涉及升级时先查看 [项目现状](PROJECT_STATUS.md) 与 [实测报告](TEST_REPORT.md)。现有 1.0.1／1.0.2 包分别在 `release/mydownloader-1.0.1/`、`release/mydownloader-1.0.2/`。本地生成的 `output/`、`release/`、`dist/` 和依赖缓存均为忽略产物；Git 检查点保存源码和根目录文档。原始记录含机器专属信息，交给外部服务前需要先脱敏。
