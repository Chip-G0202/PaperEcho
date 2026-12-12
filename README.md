<p align="center">
  <img src="workflow/tools/web/static/paperecho-mark.svg" width="72" alt="PaperEcho">
</p>
<h1 align="center">PaperEcho</h1>
<p align="center"><strong>听见文献回声，找到值得追随的研究线索。</strong></p>
<p align="center">
  <a href="https://github.com/Chip-G0202/PaperEcho"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/Chip-G0202/PaperEcho?style=social"></a>
  <a href="LICENSE"><img alt="AGPL-3.0-or-later" src="https://img.shields.io/badge/license-AGPL--3.0--or--later-176B52"></a>
</p>
<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#使用模式">使用模式</a> · <a href="#工作流程">工作流程</a> · <a href="#主要功能">主要功能</a> · <a href="#v30-更新">v3.0&nbsp;更新</a> · <a href="#常见问题">常见问题</a> · <a href="#参与贡献">参与贡献</a> · <a href="README.en.md">English</a>
</p>

PaperEcho 是一款面向多学科研究的免费开源文献追踪工具。选好研究方向和来源后，PaperEcho 会在每次运行时发现新文献、去重、筛选和分级，把结果整理到 Zotero 或生成本地报告。你可以随时补评往期文献，并决定哪些反馈值得写入下一轮筛选规则。

![PaperEcho v3.0 概览，显示今日任务、待评级文献、人工复核和最近成果。使用合成数据。](docs/workbench-v3-overview.png)

## 快速开始

**这里介绍的是尚未正式发布的 v3.0.0。** 公开版本、可下载平台和校验值以 [GitHub Releases](https://github.com/Chip-G0202/PaperEcho/releases) 的实际附件为准。已有 v2.6 数据请先看[升级步骤](#从旧版升级)。

### 选择打开方式

- **桌面应用**　对应附件发布后，Mac（Apple Silicon）打开 DMG，把 PaperEcho 拖入“应用程序”。Windows x64 使用当前用户的 Setup EXE，公开分发权利仍待确认。打开应用即可进入工作台，无需另装开发工具或 Agent。
- **DeepSeek Harness 插件**　在当前使用的 DSH 客户端中，通过插件管理器安装完整的本地 `paperecho-dsh-cordis-3.0.0.tgz`，启用后点击侧栏 PaperEcho。无需另装桌面端。首次使用按提示配置或关联已有工作区。Agent 查询需要单独授权，仅支持只读查询。
- **本机浏览器**　已有启动器时可[双击打开](desktop/browser-workbench/ICON-ENTRY.md)。从源码运行时，下载匹配版本的源码归档并解压，或使用当前版本的源码检出目录。正式标签发布后也可用 `git clone --branch v3.0 --single-branch https://github.com/Chip-G0202/PaperEcho.git` 获取。安装 Node.js 24 或 26，在包含 `package.json` 的根目录执行以下命令。部分桥接与系统任务还需要 PowerShell 7。

```sh
npm ci
npm run workbench
```

### 第一次使用

1. 在首次配置向导中选[使用模式](#使用模式)，保存运行路径和必要配置。在设置中填写研究方向，例如“城市街道的遮阴如何影响行人热暴露？”
2. 使用 Zotero 时，先启用一个相关来源并设置检索词，检查目标文库和连接。使用 Local 时，准备本地文献文件与输出目录。[配置指南](config/README.md) · [检索来源](docs/retrieval-sources.md)
3. Desktop 或 Web 用户确认设置后，在概览点击“立即运行”。Local 用户通过 [CLI](docs/cli.md) 或下方 Skill 运行。完成后查看结果，从“待你处理”进入文献评级。

同一台电脑、同一系统用户选择同一工作区后，三个入口共享配置、文献和反馈。再次打开会启动或复用本机服务。打开工作台本身不会执行科研任务。跨设备数据需自行迁移。

## 使用模式

打开方式决定在哪里操作，使用模式决定文献从哪里来、结果写到哪里。

| 模式 | 适合谁 | 准备与交付 |
| --- | --- | --- |
| Zotero Desktop | 使用本机 Zotero 的研究者 | 打开 Zotero 并连接 Desktop Bridge。入选文献整理到本机文库，生成报告。 |
| Zotero Web API | 使用 Zotero 个人在线文库的人 | 提供 User ID 和具有所需权限的 API Key。通过 Web API 整理文献并生成报告。 |
| Standalone Local | 无需 Zotero，已有文献数据的人 | 从 JSON 或 JSONL 文件或目录导入，结果和报告保存在指定目录。 |

## 工作流程

**检索或导入 → 去重 → 评级 → 自动筛选或人工复核 → 整理到 Zotero 或输出本地报告**

**审阅反馈 → 生成规则建议 → 你审核并采纳 → 下一轮使用更新后的规则**

例如，一篇研究其他城市的论文也可能提供可复用的测量方法。你可以直接提高它的评级。以后遇到类似反馈，先查看支持文献和反例，再决定是否把这类方法纳入关注范围。

## 主要功能

### 持续发现新文献

可组合 RSS、PubMed、PMC、OpenAlex、Crossref、Europe PMC、arXiv 和 Semantic Scholar 八类在线来源。订阅期刊、检索数据库和跟踪预印本可以并行进行。PaperEcho 按可靠标识去重。可选的文献状态监测会提示检出的撤稿、更正或关注声明。

来源各有访问限制。OpenAlex 匿名检索只取第一页，继续翻页需要有效密钥。Semantic Scholar 支持配置密钥，匿名访问可能遇到限流。本地文件单独导入。[各来源配置与限制](docs/retrieval-sources.md)

### 判断哪些值得先读

**A 核心相关**，优先阅读。**B 明确相关**，有具体参考用途。**C 潜在相关**，可作拓展。**D 低相关**，已有充分证据表明对当前问题价值有限。等级反映研究相关性，论文质量和撤稿状态另行判断。

规则与可选的 AI 语义评级独立判断。两者一致时可形成自动等级，分歧或证据不足时可转人工复核。关闭语义评级时可采用有效规则等级，规则未知时也可采用可靠的语义判断。技术失败不会被记成 D。

![在逐篇评级工作台比较规则、语义和自动评级，使用 A、B、C、D 按钮作出人工判断。示例文献为合成数据。](docs/workbench-v3-rating.png)

### 把你的判断带到下一轮

用鼠标或数字键 1–4 逐篇评级，保存后自动进入下一篇未评文献。可回看、改判或一次撤销当前人工决定，恢复自动等级、待复核或未知状态。启用反馈学习后，系统根据最新有效反馈提出建议。你可以查看依据、接受、修改后接受或拒绝。

### 交付结果并跟踪进度

- **Zotero 整理**　符合条件的人工改判会在后台同步到受管理分类。同步失败时评级仍保留，点击“同步至 Zotero”可批量重试积压任务。评为 D 不会删除文献。[Zotero 指南](docs/zotero-backend-guide.md)
- **简报和雷达**　Desktop 和 Web 可设置计划任务，按周期生成研究简报和到期月报。其他日期可启用每日雷达查看新线索，雷达独立运行，不执行完整的 Zotero 交付。
- **通知**　可按需选择邮件、QQ、微信、飞书或企业微信群机器人，分别设置发送时机。也可以只在工作台查看结果。

## v3.0 更新

新增检索来源，统一 ABCD 评级、逐篇复核、改判与撤销。反馈学习提供可审核的规则建议，Zotero 支持异步同步和批量重试。文献按批读取，浏览时复用已加载的内容。

桌面、本机网页和完整 DSH 插件共用工作台，自动识别有效工作区。统一配置管理，升级时可备份和迁移数据，恢复时会检查历史操作是否已完成。自 v3.0 起采用 AGPL-3.0-or-later。[完整更新说明](CHANGELOG.md#300)

### 从旧版升级

从 v2.6 升级前，暂停旧程序、Agent 和定时任务，保留原程序、原数据和独立加密备份。先在独立副本演练迁移，核对文献、人工评级、规则及凭据引用，再确认切换。遇到无法核实的历史写入，请先检查恢复提示。[升级与回滚](docs/upgrade-acceptance.md)

## 常见问题

**需要 Zotero、Codex 或 AI 吗？** Local 可独立处理本地文献。使用工作台无需 Codex 或其他 Agent。规则筛选可以独立运行。需要语义评级、标题翻译或反馈学习时，再配置相应模型。第三方模型可能收费，外部 API 也可能有额度限制。

**支持哪些系统？安装时出现安全提示怎么办？** 当前桌面目标是 macOS Apple Silicon 和 Windows x64。DSH 完整插件已在 macOS 原生客户端验证，Windows 实机仍待验证。Mac 候选仅作临时签名，未经 Apple 公证，Windows 安装程序可能触发 SmartScreen。先核对官方来源和 SHA256，仅按系统允许的单次确认继续，保留系统安全保护。

**数据保存在哪里？** 配置、历史和反馈保存在本机所选工作区。默认位置在 macOS 的 `~/Library/Application Support/PaperEcho/` 或 Windows 的 `%LOCALAPPDATA%\PaperEcho\workspaces\` 下。按需启用的检索、模型、Zotero 和通知服务会收到相应请求数据。请在设置中管理凭据，分享诊断信息前先脱敏。

**如何更新？** 桌面端在“系统 → 软件更新”检查并下载对应安装包，DSH 通过插件管理器更新。源码用户使用下方更新 Skill。跨主版本先按[升级步骤](#从旧版升级)处理数据。

## Agent 与 Skills

例如，可以请 Agent “用 paperecho-local 检查我的输入目录和配置，先只做预检”。确认输出位置后再明确要求运行。

- [paperecho-zotero-desktop](skills/paperecho-zotero-desktop/SKILL.md) 和 [paperecho-zotero-web](skills/paperecho-zotero-web/SKILL.md) 分别预检、运行和恢复对应的 Zotero 流程。
- [paperecho-local](skills/paperecho-local/SKILL.md) 从本地文件生成报告。
- [paperecho-update](skills/paperecho-update/SKILL.md) 检查官方稳定版本，在预检允许时更新同一发行线的源码。

## 参与贡献

如果 PaperEcho 帮你省下了整理文献的时间，欢迎为[项目点 Star](https://github.com/Chip-G0202/PaperEcho)，或在 [Issues](https://github.com/Chip-G0202/PaperEcho/issues) 分享问题和建议。报错时请附版本、系统、使用模式、复现步骤和脱敏截图。

开发者可从[仓库地图](docs/repository-map.md)、[开发文档](docs/README.md)和 [CLI](docs/cli.md) 开始。完成源码环境准备后，用 `npm run test:runner` 检查运行入口，提交改动前补充相关定向测试。

### 支持项目

PaperEcho 免费开源，所有核心功能开放，无 Pro 分级或商业授权码。欢迎[请作者喝杯咖啡](https://github.com/user-attachments/assets/a30216d0-9bde-4be5-8c9f-216b08ec3b98)。也可单独购买人工安装配置服务或研究方向配置包，包括环境检查、来源检索策略和评级规则设置。赞赏和服务完全自愿，与功能解锁无关。联系作者请发邮件至 g2269204031@163.com。

### 许可与免责声明

自 v3.0 起，PaperEcho 自有代码、完整 DSH 插件和四项公开 Skills 采用 [GNU AGPL v3 或自由软件基金会发布的任何后续版本](LICENSE)。此前以 MIT 发布的版本保留[原授权](LICENSES/PaperEcho-historical-MIT.txt)。参阅[对应源码](SOURCE.md)与[第三方声明](THIRD_PARTY_NOTICES.md)。

PaperEcho 辅助发现和整理文献。请核对原文，独立判断研究价值。输出不能替代同行评议或专业判断，也不能直接用于医疗、法律、工程安全等高风险决策。
