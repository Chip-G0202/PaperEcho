# PaperEcho

PaperEcho 面向长期科研工作，自动追踪新文献、去重、筛选和评级，并将结果整理到 Zotero 或本地报告。工作台集中管理研究规则、文献反馈、通知和运行状态。

[快速开始](#快速开始) · [v3.0.0 更新说明](CHANGELOG.md#300) · [问题反馈](https://github.com/Chip-G0202/PaperEcho/issues) · [English](#english-version)

**v3.0.0 源码已进入发行准备。** 正式安装包和 DSH 包发布后会出现在 [GitHub Releases](https://github.com/Chip-G0202/PaperEcho/releases)。请以实际附件、版本和 SHA256 为准。

## 主要功能

- **多来源追踪**　RSS、PubMed、PMC、OpenAlex、Crossref、Europe PMC、arXiv 和 Semantic Scholar。按研究方向选择来源，按可靠文献标识去重。
- **ABCD 筛选和反馈**　结合确定性规则与可选 AI 语义评级，证据不足或有分歧时交由人工确认。逐篇评级、改判和撤销均在反馈工作台完成。反馈学习生成待审建议，由用户确认后才修改正式研究规则。
- **文献管理**　Zotero 用户可以将符合条件的人工评级自动同步到受管理分类，也可以批量重试。Local 用户可以从本地文献文件生成报告，无需 Zotero。
- **持续跟踪**　支持研究简报、到期月报和 Daily Radar。Desktop/Web 可按配置注册系统调度，按需通过邮箱、QQ、微信、飞书或企业微信群机器人发送通知。
- **统一工作台**　桌面应用、独立浏览器和 DSH 完整应用插件使用同一套工作台。同一系统用户选择同一工作区后，共用该工作区的活动 Core、配置和反馈。

## 快速开始

| 使用场景 | 安装和启动方式 |
| --- | --- |
| 桌面用户 | v3.0.0 附件发布后，从 GitHub Releases 下载 macOS Apple Silicon（ARM64）的 DMG 或 Windows x64 的 NSIS `Setup.exe`。Mac 将应用拖入“应用程序”，Windows 运行用户级安装向导。核对发行方和 SHA256，并按系统提示操作。 |
| 通过 DeepSeek Harness 使用 | 下载 `paperecho-dsh-cordis-3.0.0.tgz` 后，通过 DSH 正式插件管理器离线装到所用 profile，从侧栏打开 PaperEcho。完整包自带 Core，可部署新工作区或复用已绑定的工作区。界面内的人工作业和 Agent 只读授权各自管理。[DSH 安装与授权](integrations/dsh-cordis/README.md) |
| 源码和 Agent | 发布后从 Release 下载对应源码，或检出届时的 `v3.0.0` 标签。使用 Node.js 24/26 LTS，执行 `npm ci`，再运行 `npm run workbench`。需要的系统任务或桥接组件使用 PowerShell 7。参见 [CLI](docs/cli.md)、[双击启动入口](desktop/browser-workbench/ICON-ENTRY.md) 和下方 Skills。 |

首次启动时选择运行模式，再通过 Setup 配置研究方向、文献来源和所需服务。源码配置使用 [Schema 6 模板](config/paperecho.config.example.json) 和 [配置指南](config/README.md)。凭据在各自设置中保存或通过环境注入。个别来源、AI 或通知所需账户和额度取决于对应服务。[来源配置细节](docs/retrieval-sources.md)

| 模式 | 用途和条件 |
| --- | --- |
| Zotero Desktop | 使用本机文库，需要已运行的 Zotero Desktop 和可用的 Desktop Bridge。 |
| Zotero Web | 使用 Zotero Web API 个人库，需要 User ID 和具备相应权限的 API Key。 |
| Standalone Local | 导入本地 JSON/JSONL 并生成本地结果，需要可访问的输入、输出目录。通过固定模式 Skill 或 CLI 运行。 |

### 四项公开 Skills

- [paperecho-zotero-desktop](skills/paperecho-zotero-desktop/SKILL.md) 和 [paperecho-zotero-web](skills/paperecho-zotero-web/SKILL.md) 分别检查及运行两种 Zotero 路径。
- [paperecho-local](skills/paperecho-local/SKILL.md) 检查及运行本地模式。
- [paperecho-update](skills/paperecho-update/SKILL.md) 检查官方稳定源码版本。仅在预检允许时应用同发行线的受管更新。

### 从 v2.6 升级

先暂停同一工作区的旧入口和调度，保留原程序、数据及独立加密备份。v2.6 到 v3.0.0 跨主版本，应先按[升级及回滚说明](docs/upgrade-acceptance.md)在独立工作区演练迁移，核对历史文献、人工反馈和凭据引用后再切换。桌面版使用对应 DMG 或 EXE，源码走明确的跨主版本迁移，DSH 通过管理器换包并按提示安全交接活动 Core。

## 支持项目

如果 PaperEcho 帮你减少了重复筛选、整理和汇报的时间，可以请我喝杯咖啡，或随手赞赏支持后续维护。

<img width="600" alt="Support PaperEcho" src="https://github.com/user-attachments/assets/a30216d0-9bde-4be5-8c9f-216b08ec3b98" />

## 付费安装配置与研究方向配置包

PaperEcho v3.0 起采用 GNU AGPL v3 或更高版本，你可以免费下载、使用、修改和自部署。付费服务面向希望节省配置时间、快速落地三路径工作流，或希望为特定研究方向准备筛选配置的用户。

联系信息：g2269204031@163.com

### 定制安装配置服务

适合希望尽快把流程跑起来，但不想自行处理运行环境和配置细节的用户。

- Node.js、PowerShell、Zotero 与路径依赖检查
- Desktop、Web 或 Local 路径选择与统一配置
- `.env`、智能翻译、自适应学习和通知渠道配置
- 定时运行配置、运行前检查与首次运行排查

### 研究方向配置包

适合已有明确研究方向，希望获得一套可维护、可审计配置模板的用户。

- OpenAlex、PubMed/PMC、RSS 与本地数据源策略
- A/B/C/D 分级规则与边界设计
- `screening_standards.md` 初始结构
- 智能翻译、自适应学习、研究简报 / 月报和自动化运行清单

## 免责声明

本项目用于文献检索、信息整理、研究筛选与学术写作辅助，不替代专业研究判断、同行评议或对原始文献的核查。

自动分级、翻译和 AI 生成内容仅供参考。涉及医学、法律、工程安全或其他高风险领域时，不应将 PaperEcho 的输出直接作为诊断、决策或操作依据。

## 许可

PaperEcho 自有代码、完整 DSH 插件及四项 Skills 自 v3.0.0 起采用 [GNU AGPL v3 或自由软件基金会发布的任何后续版本](LICENSE)（AGPL-3.0-or-later）。历史 MIT 版本继续使用[原许可](LICENSES/PaperEcho-historical-MIT.txt)。[对应源码](SOURCE.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

# English Version

# PaperEcho

PaperEcho tracks, deduplicates and screens new research literature. It delivers selected papers to Zotero or local reports and provides one workbench for research rules, ratings, feedback, notifications and workflow status.

[Quick Start](#quick-start) · [v3.0.0 release notes](CHANGELOG.md#300) · [GitHub Issues](https://github.com/Chip-G0202/PaperEcho/issues)

**The v3.0.0 source is in release preparation.** Official installers and the full DSH bundle will appear on [GitHub Releases](https://github.com/Chip-G0202/PaperEcho/releases) after publication.

## Features

- **Literature tracking** from RSS, PubMed, PMC, OpenAlex, Crossref, Europe PMC, arXiv and Semantic Scholar, with deduplication by reliable identifiers.
- **ABCD relevance ratings** using deterministic rules and optional AI semantic assessment. Review, revise or undo one paper at a time. Feedback can produce rule suggestions that require human approval.
- **Zotero and local delivery** with automatic synchronization of eligible manual ratings to managed Zotero collections, plus batch retry. Standalone Local produces reports from local inputs.
- **Ongoing workflows** include research briefs, due monthly reports, Daily Radar, configurable Desktop/Web scheduling, and optional Email, QQ, WeChat, Feishu and WeCom notifications.
- **One workbench** across Electron, a standalone browser and the full DeepSeek Harness plugin. Entrypoints share data and the active Core when they select the same workspace.

## Quick Start

- **Desktop**　After publishing, choose the macOS Apple Silicon DMG or Windows x64 NSIS Setup EXE. Verify the published checksum. On macOS, drag PaperEcho to Applications. On Windows, use the per-user installer. Follow OS security prompts.
- **DeepSeek Harness**　Install the full `paperecho-dsh-cordis-3.0.0.tgz` through the official DSH plugin manager and select PaperEcho in the sidebar. The bundle deploys the Core or reuses an existing binding. Agent access is separately authorized and read-only. [Installation guide](integrations/dsh-cordis/README.md)
- **Source and Skills**　After publishing, obtain the matching source archive or check out the `v3.0.0` tag. Use Node.js 24 or 26 LTS, run `npm ci` and `npm run workbench`. Use PowerShell 7 where required. The [CLI](docs/cli.md) and [browser launchers](desktop/browser-workbench/ICON-ENTRY.md) are available without an agent.

Setup starts with one of three modes. **Zotero Desktop** needs the local Zotero app and Desktop Bridge. **Zotero Web** needs a personal library User ID and an appropriately scoped Web API key. **Standalone Local** needs accessible local JSON/JSONL inputs and an output directory. Configure sources and optional services in Setup using the [Schema 6 template](config/paperecho.config.example.json) and [configuration guide](config/README.md).

Source and agent users can use [paperecho-zotero-desktop](skills/paperecho-zotero-desktop/SKILL.md), [paperecho-zotero-web](skills/paperecho-zotero-web/SKILL.md), [paperecho-local](skills/paperecho-local/SKILL.md) and [paperecho-update](skills/paperecho-update/SKILL.md).

### Upgrade from v2.6

Pause old launchers and schedules for the workspace and keep the old program, original data and a separate encrypted backup. Rehearse the major-version migration in an isolated workspace and verify history, manual ratings and credential references before switching. Desktop updates use the matching installer. Source transfers follow the migration gate. DSH package updates use the official manager and active Core handoff. [Upgrade and rollback guide](docs/upgrade-acceptance.md)

## Support the Project

If PaperEcho saves you time, you can buy me a coffee or send a small appreciation to support continued maintenance.

<img width="600" alt="Support PaperEcho" src="https://github.com/user-attachments/assets/a30216d0-9bde-4be5-8c9f-216b08ec3b98" />

## Paid Setup & Research Direction Packs

Starting with v3.0, PaperEcho is available under GNU AGPL v3 or later. Paid support is intended for users who want faster setup or a maintainable direction-specific configuration pack.

Contact: g2269204031@163.com

### Custom installation & setup

Runtime checks, Desktop/Web/Local configuration, secret setup, scheduled workflow configuration, pre-run checks, and first-run troubleshooting.

### Research direction configuration pack

OpenAlex, PubMed/PMC, RSS, and local-source strategy design, A/B/C/D screening rules, screening standards, Smart Translation, Adaptive Learning, and recurring Research Brief and monthly report configuration.

## Disclaimer

PaperEcho supports literature discovery, information organization, research screening, and academic writing. It does not replace professional judgment, peer review, or verification against original sources. Its output must not be used directly for medical, legal, engineering-safety, or other high-risk decisions.

## License

PaperEcho-owned code, the full DSH plugin and the four public Skills use the [GNU AGPL v3 or any later version published by the Free Software Foundation](LICENSE) (AGPL-3.0-or-later) starting with v3.0. Prior MIT releases retain [their original license](LICENSES/PaperEcho-historical-MIT.txt). Commercial use and paid setup and support remain available. See [SOURCE.md](SOURCE.md) for corresponding source and [NOTICE](THIRD_PARTY_NOTICES.md) for third-party terms.
