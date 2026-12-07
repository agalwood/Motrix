# MyDownloader 项目现状

截至 2026 年 12 月 4 日，`custom-dev` 源码版本为 **1.0.2**。Cursor 已完成公网磁力对照、磁力 Tracker 修复，并打出 1.0.2 本地 NSIS／ZIP。结论见 [TEST_REPORT.md](TEST_REPORT.md) 与 `output/ci/cursor-bt-phase0/`。

## 源码、安装和包

| 对象 | 现状 |
| --- | --- |
| 上游 | `baseline/motrix-v2.4.8` 指向 `cb8b96e7`。保留上游仓库标识、许可证和插件兼容版本。|
| 本地源码 | 磁力修复在 `c207ece7`（策展 Tracker／CDN／reselect）。`package.json`／`electron-builder` 已标 **1.0.2**；私有任务关闭 LPD 的适配器改动可能尚未提交。|
| 现有安装文件 | 历史上核对过的安装 EXE `FileVersion` 为 `1.0.0`。覆盖升级到 1.0.2 前请备份安装目录与 `%APPDATA%\MyDownloader`。|
| 本地 1.0.1 包 | `release/mydownloader-1.0.1/` 仍保留（`ba936d79` 构建）。|
| 本地 1.0.2 包 | `release/mydownloader-1.0.2/MyDownloader-Setup-1.0.2.exe` 与 `MyDownloader-1.0.2-win.zip`。校验和见 `output/ci/cursor-bt-phase0/package-1.0.2.zh-CN.md`。Windows x64，未签名；结构校验与旁路便携 `data/` 后的运行时 smoke 通过。|
| 更新路线 | 安装版采用手动更新。`publish` 为 `null`。正式 NSIS 覆盖安装与系统集成尚未对 1.0.1 → 1.0.2 实测。|

1.0.0 的隔离安装、运行、卸载有证据。卸载脚本按打包文件白名单清除，避开重解析点并保留其他文件及配置。1.0.1 的 ZIP 和 NSIS 产物已验证包结构与运行。1.0.0 → 1.0.1 以解出的实际程序和同一份隔离用户数据验证替换，旧任务 ID、暂停状态、简体中文、主题、下载位置、限速与部分文件均保持，HTTPS 升级后可续传并完成。覆盖安装器自身的交互与系统集成待验收。

## 下载与诊断

| 项目 | 已实现与边界 |
| --- | --- |
| HTTP／HTTPS | 链接、新建、多任务、暂停和继续可用。实际 HTTP Range、强退后恢复及完整文件哈希有验证。已知长度的部分 HTTP 任务和种子任务有空间预检。磁力自动转入或远端长度未知时，提交前可用空间仍可能未知。|
| 磁力与 Torrent | 支持 40 位十六进制和 32 位 Base32 Info Hash、批量磁力、`.torrent`、选文件、多文件及做种。磁力受控元数据阶段有超时、状态保护、重试和同哈希去重。元数据和正式下载可使用不同 GID，界面保留同一应用任务 ID。支持在超时或元数据缺失时使用 Info Hash 匹配的发布者种子恢复。|
| 旧记录 | `48a6937f` 处理待元数据却按 `bt_download` 落盘的旧记录。确认是零下载字节的占位记录后恢复元数据，如旧 GID 丢失需重新确认丢失的文件选择。现存载荷不得按占位数据处理。|
| Tracker | 公开未解析磁力可附加策展／CDN Tracker；确认 `private` 后清空补充 Tracker、关 PEX／LPD，只保留原生 announce 与用户对该私有任务的显式编辑。私有 Tracker 不可达时无法用公共 Tracker 兜底。|
| 公网磁力边界 | 早期 Raspberry Pi 有 Tracker 的磁力样本实取并核验分片。最新 1.0.1 包的 Ubuntu 磁力样本有 Tracker 应答和真实 Peer 连接，元数据仍为 0，得到可重试 `DL_TIMEOUT`。同一 aria2 的独立对照观测到该 Peer 未声明 BEP 10，也未交换 BEP 9 元数据。观察限于当次种群。Cursor 2026-12-04 复测：Raspberry Pi + Tracker 在独立 aria2 约 5 秒取得元数据；Ubuntu 26.04.1 + Tracker 仍为有 Peer 无元数据；不能把二者混用为程序回归。|
| DHT、Peer、Seeder | 引擎可运行 DHT。隔离 IPv4 纯 DHT 历史对照取得元数据并校验真实载荷。现场纯 DHT 公网试验未发现可用 Peer，公网 UDP 丢包点未定位。可展示实际观察到的连接、Seeder、监听、引导地址和上次保存的路由表信息。实时 DHT 节点总数、全种群 Peer 数和不可观测的 Seeder 信息显示未知。Cursor 复测：IPv4 环回 KRPC 与 UDP DNS/53 成功，DHT bootstrap／STUN 仍超时且路由经 `singbox_tun`；Raspberry 纯 DHT 磁力 90 秒失败。|
| 下载速度 | 界面使用引擎实际上报的下载、上传、进度和 ETA。支持全局、任务及场景限速。打包 1.0.1 的 Ubuntu Torrent 样本峰值 `168276 B/s`，是单次实测。BT 速度受 Peer、元数据、网络和限速配置共同影响。|
| 代理 | 支持 HTTP／SOCKS5 配置、绕过和范围说明。Windows 桌面验证了受控 HTTP CONNECT／SOCKS5 握手及拒绝状态。支持分别检查到代理端的 IPv4／IPv6 TCP。BT Peer、DHT 和 UDP Tracker 可走直连，外部代理真实成功转发、纯 BT 路由和公网 IPv6 仍需验证。接手时 WinINet 代理与 `singbox_tun` 仍在，诊断未改动。|
| 恢复 | 应用任务和 aria2 字节检查点分开持久化，SQLite 模式默认每 15 秒保存，原生间隔上限 600 秒，文本模式沿用 10 秒。已验证正常重启和部分强退场景。最后一次检查点后尚未持久化的数据可能需要重取。断电、磁盘故障、BT 强退的完整矩阵仍未覆盖。|

## 已交付的界面与日常操作

独立品牌和图标，默认简体中文，浅色、深色及系统主题。下载工作区有链接、磁力、种子三个入口，状态筛选、搜索、排序、列设置、多选、批量控制和文件详情。下载设置含默认目录、常用目录、限速及并发，网络设置含代理诊断。引擎诊断和任务详情标注状态来源与不可用项。Windows 2560×1440、125% 下原生普通／最大化验收已做，其余 24 组合范围用同一 Electron 的渲染仿真覆盖，见测试报告。

## 重要历史点

| 提交 | 内容 |
| --- | --- |
| `c359e9e6`、`cc1fb33f`、`58db7aca` | 品牌与配置隔离，SQLite 进度保存间隔，代理、Tracker、磁力和磁盘诊断。|
| `a01c74e5` | Phase 4，下载工作区及 Windows 启动脚本的最终交付点。|
| `b9259fdc`、`0d0aff57` | 磁力父子接力保留原任务；Windows 实测与测试断言修订。|
| `1f8d8c29` | Windows 1.0.0 本地安装和便携产物。|
| `1587d41d`、`48a6937f` | 统一元数据超时策略、支持同哈希种子恢复、修复旧占位磁力恢复。|
| `c0c3ce44`、`ba936d79` | 1.0.1 构建来源与 Tracker 重发，当前交接源码。|
