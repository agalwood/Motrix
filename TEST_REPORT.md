# MyDownloader 测试与证据索引

## libtorrent 阶段 1（2026-12-07）

未改界面和 HTTP 下载。独立进程使用 libtorrent-rasterbar **2.0.11**（与 qBittorrent 5 同代），Python 3.11 官方 wheel。许可证为 BSD。Windows wheel 还依赖 OpenSSL 1.1 的 `libcrypto-1_1-x64.dll` / `libssl-1_1-x64.dll` 和 VC 运行库，当前不能直接打进安装包。本机没有 qBittorrent，因此没有做第二个 GUI 对照；下面是同一网络上的真实 libtorrent 结果。证据目录：`output/ci/libtorrent-phase1/`。

| 检查 | 结果 |
| --- | --- |
| Ubuntu 26.04.1 Server 官方种子 | 第二次实测 25 秒校验完成 51,953,664 字节、165 个分片；5 秒时 19 个 Peer、322 KiB/s，20 秒时 74 个 Peer、约 2.0 MiB/s，25 秒时 101 个 Peer、约 4.1 MiB/s |
| 暂停 / 恢复 | `paused=true` 后恢复为下载 |
| 重启续传 | 新进程重新加载同一保存目录，已校验 7,897,088 字节、30 个分片 |
| 删除任务和文件 | 2,927,861,760 字节的目标文件被删除 |
| 同一 Info Hash 的磁力 | 第一次用 `add_magnet_uri`，45 秒仅 1 个 Peer，元数据为 0。复测改用 `parse_magnet_uri` 后 `add_torrent`：5 秒取得元数据，名称为 `ubuntu-26.04.1-live-server-amd64.iso`，21 个 Peer、15 个种子、315.9 KiB/s、已校验 2,801,664 字节；10 秒 40 个 Peer、33 个种子、1569.6 KiB/s、已校验 13,893,632 字节。两个官方 HTTPS Tracker 均为 verified |

冷启动的第一次种子测试只有 1 个 Peer、约 30–55 KiB/s。DHT/Tracker 预热后速度才上来。磁力元数据复测已经通过。桌面和服务器入口现在会在本机能导入 libtorrent 时，把新的磁力元数据和种子交给独立的 libtorrent 进程；HTTP 仍走 aria2。找不到该运行时时仍回退到 aria2。当前已安装的 1.0.6 包还不包含这段接线。

整理日期为 2026 年 12 月 4 日（北京时间）。Grok 交接批次只读核对历史证据、当前工具和包，并执行静态检查。Cursor 接手后追加同二进制 aria2 公网磁力／DHT 对照（业务代码未改）。以下下载、GUI、升级与安装结果来自各自标明的验收阶段。

Grok 交接时架构边界、TypeScript、文件命名及 `ba936d79` 同内容 LF 快照的全仓 Biome 通过。Biome 检查 2786 个文件，保留 12 条警告和 3 条提示。首次 LF 验证调用 pnpm 时触发了离线依赖检查和 SQLite 原生模块重建，零包下载、零包添加，随后中止了辅助流程。改用现有工具验证 LF 快照，并复核 Node 和 Electron 都能打开 SQLite 内存数据库。五份根目录交接文件通过本地敏感信息模式和链接扫描，并进行了内容复核。

## Cursor 接手对照（2026-12-04）

业务提交仍为 `ba936d79`。引擎 `extra/win32/x64/aria2c.exe`（`1.37.0-motrix.27`）。隔离证据：`output/ci/cursor-bt-phase0/`。本机 WinINet 代理与 `singbox_tun` 保持原样；正式安装实例在跑，未结束。

| 检查 | 结果 |
| --- | --- |
| Raspberry Pi 磁力 + HTTP Tracker（独立 aria2） | Tracker 200 bencode；约 5 秒取得元数据 20990 B；connections 峰值 44 |
| Ubuntu 26.04.1 磁力 + HTTPS Tracker（独立 aria2） | Tracker 200（577 complete）；Peer 可达；120 秒元数据仍为 0 → 种群／对端限制 |
| Raspberry Pi 纯 DHT（独立 aria2） | 90 秒无可用元数据 |
| UDP／DHT 探针 | IPv4 环回 KRPC 与 UDP DNS/53 成功；STUN 与各 DHT bootstrap 超时；公网目标路由经 `singbox_tun` |
| 打包 GUI 隔离磁力 | `win-unpacked` 旁路 `data/` 触发便携配置，且用户正式实例占用中；本轮未强行复测 GUI |

### 磁力可用性修复验证（同日稍后）

| 检查 | 结果 |
| --- | --- |
| 根因 | ① 未解析磁力不附加策展 Tracker；② 启动 `reselect()` 在无 snapshot 时清空已保存 Tracker；③ GitHub raw Tracker 源易失败而 CDN 默认关闭 |
| 单元／集成 | `task-tracker-service`、`tracker-selector`、`migrations`、`tracker-settings`、aria2 集成相关用例通过 |
| 独立 aria2 | 仅 `openbittorrent` 原生 Tracker + 策展 `tracker.raspberrypi.org` → 约 34 秒取得元数据 |
| 隔离 Electron（修复后构建） | HTTPS Ubuntu manifest `completed` 22250 B；死 Tracker Raspberry 磁力约 28 秒进入 `downloading`，session 含 `bt-tracker=http://tracker.raspberrypi.org:6969/announce` |

详细叙述见 `output/ci/cursor-bt-phase0/report.zh-CN.md`。

### 1.0.2 安装包与私有种子（同日）

| 检查 | 结果 |
| --- | --- |
| 产物 | `release/mydownloader-1.0.2/` NSIS + ZIP；Setup SHA-256 `58514ae6…e69c9`；ZIP SHA-256 `d277bcec…d47afe` |
| 校验 | `verify:electron-package` 通过；旁路便携 `data/` 后 smoke 通过（主窗口／SQLite／QuickJS） |
| 私有种子 | 确认 private 后不附加公共 Tracker、关 PEX／LPD；失败时应查原生 announce 可达性与鉴权，而非期望公共 Tracker 兜底。说明：`output/ci/cursor-bt-phase0/package-1.0.2.zh-CN.md` |

## 最新 1.0.1／1.0.2 包与现场版本

| 检查 | 结果 |
| --- | --- |
| 产物来源 | `ba936d79`，Windows x64。既有验收覆盖打包后的 Electron GUI、QuickJS、SQLite 写入及重开、aria2 RPC、包结构和许可证。|
| 公开 HTTP、HTTPS | 1.0.1 打包版下载 Ubuntu 官方清单，各 22,250 字节，SHA-256 均为 `6efbe254d6c46b9aca5c3750f7e16b8bea41e8797dcdba75180c87af41fca770`。|
| 公网 Torrent | Ubuntu 26.04.1 Server 从实际公网 Peer 下载，速率采样峰值 168,276 B/s。验证 8 个官方种子 SHA-1 分片，共 2,097,152 字节。独立 aria2 对照验证 18 片，共 4,718,592 字节。整张 ISO 未验收。|
| Torrent 暂停、继续、重启 | 正常重启后复用同一应用任务 ID。记录中的进度从 2,211,840 字节增至 2,310,144 字节。另有一轮追加任务后测试驱动关闭等待超过 8 秒，需保留独立退出验证。|
| 带 Tracker 的公网磁力 | 1.0.1 打包版的 Ubuntu 26.10 样本接通过一个做种 Peer，元数据与分片为零，最终 `DL_TIMEOUT`。同一引擎的独立观测未收到该 Peer 的 BEP 10 扩展声明或 BEP 9 元数据。|
| 纯 DHT 公网 | 1.0.1 打包版该样本未获取 Peer，最终 `DL_TIMEOUT`。IPv4／IPv6 引导探针未收到响应；具体 UDP 丢包环节未知。历史独立 IPv4 环回做种实收 1,048,576 字节并通过校验。|
| 手动 Tracker | 同一应用任务在元数据重试时换用 GID，隔离 HTTP Tracker 实收 announce。关闭再开后再次收到 announce。此项验证 Tracker 的持久配置和请求，测试 Tracker 的空 Peer 返回没有计作数据下载。|
| 升级数据兼容 | 解出的 1.0.0 程序和隔离用户资料换接到 1.0.1。保留三个旧任务 ID、暂停状态、配置和两个 1 MiB 已提交分片。HTTPS `.zsync` 续传至 7,969,949 字节，整文件 SHA-256 为 `0390114e4cad96098ce6855e8a6f5e7799d71d9322f67982d40397a3668c3973`。实际 1.0.1 NSIS 覆盖安装和系统集成未验收。|
| 既有安装文件 | 交接时只读确认仍有 `1.0.0` 安装 EXE。源码和 1.0.1 产物独立于该文件。|

1.0.1 的阶段记录给出 425 项相关单元、1 项真实 aria2／SQLite 集成、28 项“关于”、2 项桌面 E2E、22 项许可证测试通过。仓库级 Biome 的 LF 验证保留 12 条既有警告和 3 条提示。不同阶段与不同测试选择的通过数不可相加作为整仓测试通过数。

本次重新计算仓库内包的 SHA-256。

| 文件，位于 `release/mydownloader-1.0.1/` | SHA-256 |
| --- | --- |
| `MyDownloader-Setup-1.0.1.exe` | `a2b9fd466b83fda52b109eaa6d7f94cc38e7d73943cc67625bec3f490bc16512` |
| `MyDownloader-1.0.1-win.zip` | `60af498c692b995139cef0388fede8d17ccf2e1a98abfb426d58733660edc4ad` |

| 文件，位于 `release/mydownloader-1.0.2/` | SHA-256 |
| --- | --- |
| `MyDownloader-Setup-1.0.2.exe` | `58514ae6af570db3cb640fff7c50f3ef7c4560d71610c209eb12e616327e69c9` |
| `MyDownloader-1.0.2-win.zip` | `d277bcecec3781cd5c680c76b268e3a2b5d881ca9edbce38cccb17313bd47afe` |

安装包 EXE 的 Authenticode 状态为 `NotSigned`。校验和仅用于校对文件内容，可信签名需要单独验证。

## 较早通过与未通过的项目

- Phase 3C 的 Windows 三个隔离 HTTP 用例均验证同一任务 ID、非零 `206` Range 和整文件 SHA-256。下载中强退从 6,291,456 字节继续。Phase 4 桌面验证了真实下载、批量暂停和继续、已知长度磁盘空间预检、代理诊断。磁盘不足由测试输入模拟可用空间，没有填满真实磁盘。
- Phase 4 Raspberry Pi 公网 Magnet 与 Torrent 各验证 5 个完整分片、2.5 MiB 载荷。镜像完整 SHA-256 未验证。受控 HTTP CONNECT 和 SOCKS5 在本机确实握手并收到预期拒绝，外部实际成功转发没有通过证据。
- Phase 4 的 1315 项定向单元及 14 项桌面 E2E 均通过。实际 Windows 为 2560×1440、125%，测过普通与最大化；其他分辨率和缩放采用真实 Electron 的 Chromium 视口仿真，共检查 24 种组合，未原生切换 Windows 全部设置。短时 Electron 进程采样 CPU 合计空闲约 1.86%、传输时约 7.26%，工作集合计约 852／888 MiB；单次设置切换 121 ms，不能替代长期负载测试。退出对照中已记录的 Electron 和 aria2 进程退出、RPC 关闭。
- Phase 5 较宽测试记录 3664 通过、150 失败、89 跳过。后续 BT 定向扩围记录 603 通过、9 失败、2 跳过，9 个失败与当时基线相同，涉及路径、权限或 Windows 符号链接。Phase 4 后已有多处断言修复；不能把历史失败数当作当前 HEAD 的全套结果。
- 纯公网 DHT、1.0.1 某些磁力种群的元数据、外部代理转发、公网 IPv6 数据、独立 PEX／LSD／uTP、完整 Ubuntu ISO、断电及大型负载尚待验证。不同公开种群和不同阶段的成功与超时均应保留。

## 重跑命令

在仓库根目录使用 [交接指南](HANDOVER.md) 的工具链，按所需 ABI 执行。命令中的日志目录可依仓库惯例设置。涉及真实下载、进程终止及安装的 E2E 只使用隔离配置和测试资源。

```powershell
pnpm.cmd run check:boundaries
pnpm.cmd run lint
pnpm.cmd exec tsc --noEmit
pnpm.cmd run check:file-names
pnpm.cmd run check:i18n
pnpm.cmd exec vitest run src/core/torrent/magnet-tracker.test.ts src/core/session/session-manager.test.ts src/core/tracker/task-tracker-service.test.ts src/core/engine/aria2/aria2-bt-diagnostics.test.ts
pnpm.cmd exec vitest run src/core/task/bt-duplicate-policy.test.ts src/core/task/create-task-handler.test.ts src/core/proxy/proxy-diagnostics.test.ts
pnpm.cmd run test:e2e -- e2e/add-task.spec.ts e2e/task-recovery.spec.ts e2e/task-recovery-no-pause.spec.ts
pnpm.cmd run check:third-party-notices
```

## 本机证据位置

以下路径相对仓库根目录，均属于本地生成物。共享原始证据前检查下载地址内嵌凭据、用户路径、网络地址、序列号与截图内容。

- Phase 2 工具链与早期问题。`output/ci/phase-2/resume-checkpoint.txt`
- Phase 3C 崩溃恢复、公网 BT 和代理。`output/ci/phase-3c/checkpoint.txt`、`recovery-after.json`、`public-samples.log`、`dht-default-bootstrap.log`、`diagnostics-verified.json`
- Phase 4 界面与截图。`output/ci/phase-4/acceptance.txt`、`output/playwright/manual/phase-4/screenshots/`、`windows-display-matrix.json`、`real-desktop-metrics.json`
- Phase 4A 至 6 的磁力接力、稳定性、1.0.0 安装及安全卸载。各自的 `output/ci/phase-4a/checkpoint.txt`、`output/ci/phase-5/checkpoint.txt` 与 `output/ci/phase-6/checkpoint.txt`
- 后续网络诊断、失败尝试、旧任务恢复与 IPv4 环回 DHT。`output/ci/bt-diagnosis/report.zh-CN.md`、`output/ci/bt-continuation/report.zh-CN.md`
- 最终 1.0.1。`output/ci/bt-release-101/report.zh-CN.md`、`package-verification.json`、`package-smoke-final.json`、`packaged/`、`upgrade/official-profile-v4/`、`output/playwright/manual/bt-release-101/about-1.0.1.png`
- 本次交接静态日志。`output/ci/grok-handover/`
