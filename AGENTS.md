# AGENTS.md

`CLAUDE.md` 和 `.claude/rules/` 是本仓库的主规则，Grok Build、Codex 及其他协作者共用。

在检查或修改工作区文件前，依次阅读 `CLAUDE.md`、所有无 `paths` frontmatter 的 `.claude/rules/*.md`，以及 `paths` 与本次文件相匹配的规则。范围扩展时按需补读。冲突优先级为当前用户指令、本文件、`CLAUDE.md`、匹配的规则、代理默认行为。通用规则更新写回原规则来源。

## MyDownloader 本地分支

- 在用户指定的 `custom-dev` 上从当前 Git 检查点继续。`main`、`master` 和上游标签用于参照。遵循用户对本地提交、推送和发布的授权。
- 先读 [交接指南](HANDOVER.md)、[项目现状](PROJECT_STATUS.md)、[待办](TODO.md) 和 [测试报告](TEST_REPORT.md)。先确认运行中的版本、安装文件版本、源码版本及构建提交，再判断结果属于哪个版本。
- 沿用锁定的 Motrix aria2、Electron、pnpm 和原生 ABI。Windows PowerShell 脚本受限时可使用 `npm.cmd` 和 `pnpm.cmd`。安全策略、防火墙、系统代理、VPN、安装目录、用户下载及配置保持原样，相关改动须具备用户明确授权。桌面 aria2 RPC 和 MDXP 保持本机监听与认证。
- 下载、升级、异常退出和网络诊断使用隔离配置、独立端口和专用文件目录。说明区别于哪一种真实网络环境、资源、协议和版本。只提交清理过的文档和源码，日志及截图保存在仓库约定的忽略目录。
- 提交前运行架构边界、仓库级 Biome 和 TypeScript 检查，并按变更执行相应单元、E2E 或打包验证。保留 `LICENSE`、第三方许可和签名发布规则。用阶段性本地提交和独立 `refs/checkpoints/` 记录回退点。
