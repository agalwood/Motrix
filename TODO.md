# 交接后待办

此清单记录候选任务与当前接手开发计划。接手开发以项目所有者指令为准。

## 当前接手计划（Cursor · 2026-12-04）

工作分支：`custom-dev`。业务代码基准：`ba936d79`。交接文档提交：`a7868946`。禁止重建项目、无理由重构，禁止破坏已验证的 HTTP/HTTPS、`.torrent`、手动 Tracker 重发、环回 DHT 与升级数据兼容。

| 阶段 | 目标 | 完成标准 | 状态 |
| --- | --- | --- | --- |
| 0 基线核对 | 工具链、Git、1.0.1 包、本机代理/TUN 路由 | 与 HANDOVER 一致；记录是否仍经 `singbox_tun` | 完成 |
| 1 计划落盘 | 本文件与交接文档标明范围与归因规则 | 文档可交回 Codex | 完成 |
| 2 公网磁力对照 | 合法样本分层测 Tracker → Peer → 元数据；同二进制 aria2 独立对照 | 每样本限速/限时；结论标明程序/网络/种群 | 完成（引擎对照） |
| 3 DHT／UDP | IPv4 环回 vs 公网引导；DNS/STUN 对照 | 不改防火墙/系统代理/VPN | 完成（本机路径） |
| 4 最小修复 | 磁力元数据策展 Tracker + CDN 源 + reselect 保留 | 定向单测 + 隔离 Electron HTTPS/磁力通过 | 完成 |
| 5 检查点 | 更新交接文档并打 `refs/checkpoints/` | `refs/checkpoints/mydownloader-cursor-magnet-fix`（`c207ece7`） | 完成 |
| 6 安装包 1.0.2 | 版本号、NSIS/ZIP、校验、smoke；说明私有种子边界 | `release/mydownloader-1.0.2/` + `package-1.0.2.zh-CN.md` | 完成（工作区未全部提交） |

阶段 2/3 摘要：Raspberry + Tracker 元数据成功；Ubuntu + Tracker 有 Peer 无元数据；公网 DHT／STUN 超时且经 `singbox_tun`；IPv4 环回 KRPC 与 UDP DNS 成功。打包 GUI 因便携 `data/` 与用户正式实例未复测。详见 `output/ci/cursor-bt-phase0/report.zh-CN.md`。

### 归因规则

1. 应用路径与独立 aria2（同一 `extra/win32/x64/aria2c.exe`）结果一致 → 优先判为网络、代理/TUN 或种群，不改引擎。
2. 仅应用失败、独立引擎成功 → 查 GID/隐私 Tracker 策略/超时/重试。
3. Tracker 有应答且 Peer 握手，但无 BEP 10／BEP 9 → 记为该次种群限制，不与早期 Raspberry Pi 成功结论混用。
4. DNS 成功或 UDP 套接字绑定成功 ≠ DHT 可达；公网 UDP 超时须与环回成功对照。
5. 保持生产防火墙、系统代理、VPN 原样；测试只用隔离配置、独立端口和专用目录。

### 本轮优先样本（合法公开资源）

- Raspberry Pi OS Lite（缓存种子 `output/ci/phase-3/public-magnet-raspberry/`，历史上曾在约 6 秒内取得元数据）。
- Ubuntu 官方 Server `.torrent`／由其导出的磁力（`releases.ubuntu.com`）；限流限字节，不追求整张 ISO。
- 纯 DHT 变体：同一 Info Hash 去掉 Tracker，仅作可达性对照。

## 优先验收（原清单，仍有效）

1. **1.0.0 → 1.0.1 安装器覆盖升级。** 使用独立 Windows 账户、虚拟机或经批准的测试实例。验证同一安装范围、目录、注册表及快捷方式，保留旧任务、配置、SQLite 与既有下载。核对“关于”的 Git 提交，保留回退副本。1.0.1 包为未签名的本地构建，遇 Windows 拦截时记录签名状态和事件，不绕过政策。
2. **公网磁力对照。** 固定引擎和应用构建，选择有持续做种的合法样本，每项限速、限制时间和字节数。按 Tracker 响应、有效 Peer、扩展握手、元数据、分片校验分阶段记录，同时跑同一 aria2 的独立对照。近期 Ubuntu 样本的 Peer 曾握手但缺少 BEP 10，早期 Raspberry Pi 样本曾成功，不能混用结论。
3. **公网 DHT 及 IPv6。** 分别验证 IPv4、IPv6 引导和后续节点查找。当前 IPv4 环回通过，公网引导与 UDP Tracker／STUN 探针出现超时；DNS 解析、套接字监听或空路由表均不能证明 DHT 可达。仅在具备授权的测试环境中做跨网络对照，尽量定位丢包点。保持生产防火墙、系统代理和 VPN 原样。
4. **BT 异常中断和升级回归。** 补齐获取元数据、待选文件、正式下载三阶段的强退和重启矩阵。记录同一个应用任务 ID、变动的 GID、已持久化分片、保存目录和完成哈希。验证手动 Tracker 重发和任务去重。保留真实用户目录和旧副本。

## 进一步观察

- 外部 HTTP／SOCKS5 代理成功转发、公网 IPv6 数据传输、独立 PEX／LSD／uTP 路径缺少合格证据。先区分实际下载流量与代理端 TCP 连接检查。
- 为公共种子增加至少一个体积适中的整文件官方哈希实测。大型镜像的分片哈希和整个文件的 SHA-256 分别报告。
- 进行长时间、多任务、大种群的性能与稳定性测量，记录 CPU、工作集、窗口响应、aria2 退出与检查点写入。Phase 4 数据是短时点采样。
- 维护 Windows 平台测试基线。Phase 4 的一批路径测试已修正，较宽的既有套件仍有 POSIX 路径、目录权限或符号链接断言。先对照基准逐项复现，再处理确切问题。保留 Electron 与 Node ABI 区分、DPI 舍入容差以及生产 URL 校验。
- 如计划签名并正式发布，先取得专门授权并遵循上游仓库的本地签名和发布规则。检查自动更新、回滚和渠道策略。当前保留手动更新及本地构建流程。

## 已试过的方法与结论

| 现象 | 已有证据及下一次诊断应保留的边界 |
| --- | --- |
| 相同种群停滞 | 使用同一个 aria2 二进制独立运行，仍观测到 Ubuntu 对端无可用扩展元数据。当前证据不足以支持换引擎或换库；未验证 libtorrent。|
| 更换 DHT 引导仍无 Peer | Phase 3C 曾分别用 BitTorrent 和 Transmission 引导，约 55 秒均无 Peer。后续扩大 IPv4／IPv6 对照，公网 UDP 探针仍超时。之前有一次按错误端口测 libtorrent，引导端口更正后仍无回复。不能把 DNS 成功或绑定端口当作 UDP 可用。|
| Tracker 可访问但磁力无速度 | HTTP 重定向后 HTTPS 能返回 bencode，仍可能没有可提供元数据的 Peer。OpenTrackr 的 UDP 握手在记录窗口未收到回复。Tracker 能返回结果与分片下载是不同结果。|
| 强退后任务从零下载 | 最初错误地结束 Playwright 启动器 PID。改用隔离应用的实际主进程后可复现并验证；SQLite 进度检查点由 60 秒默认调整为应用设定。只结束隔离测试进程。|
| 旧任务元数据恢复失败 | 首次判定要求过严，真实 aria2 占位行有 16 KiB 元数据分片长度，导致复测失败。`48a6937f` 的最终复测成功，仍需保留防止误把正式任务认成占位任务的判断。|
| Windows 编译及测试现象 | 历史 Code Integrity 阻断过未签名 Electron 或辅助程序，后来在当时的系统配置下运行成功。本地 PowerShell `.ps1` 受限时使用 `.cmd`。Vite 仅绑定 IPv6 环回造成的旧错误用进程级 DNS 配置解决。全仓 Biome 的 CRLF 问题用内容一致的 LF 副本验证。|
| 接手时网络路径（2026-12-04） | WinINet 代理 `127.0.0.1:10808` 开启；`singbox_tun` 与 WLAN 同时 Up。抽查公网 IPv4（含 DHT 引导）默认路由经 `singbox_tun`。历史公网 DHT/STUN/UDP Tracker 超时、IPv4 环回 DHT 成功的结论仍作为本轮起点。|
