# PaperEcho

一个面向多学科研究的文献工作流：持续发现、筛选和整理新文献，并按需交付到 Zotero 或本地报告。

[快速开始](#快速开始) | [v2.6 更新](#更新内容) | [目录结构](#目录结构) | [English](#english-version)

## 这是什么

> **听见文献回声，找到值得追随的研究线索。**

新的文献不断出现，重要的不只是收集得更多，还要从持续更新的信息中，及时发现与自己研究相关的变化。

PaperEcho 是一套面向长期科研工作的文献追踪与整理工具。它持续获取新文献，完成去重、筛选、分级和整理，再将结果写入 Zotero 或生成本地报告，让值得关注的研究不被信息流淹没。

你可以选择 Zotero Desktop、Zotero Web API，或者完全脱离 Zotero 的 Standalone Local 路径；也可以根据研究方向组合 OpenAlex、Semantic Scholar、PubMed、Europe PMC、Crossref、RSS 或本地数据。

PaperEcho 不替代研究者作出判断。它负责整理不断传来的文献回声，把更多时间留给阅读、思考，以及下一步研究。

## 更新内容

**PaperEcho v2.6** 将配置、手动运行和结果回看进一步衔接到本地 Control Center，让发现文献、判断相关性和整理反馈能够在同一个工作台中完成。桌面版提供 macOS Apple Silicon（ARM64）DMG 和 Windows x64 Setup.exe；Windows 采用用户级安装，可以选择程序安装目录。安装后打开 PaperEcho，即可在独立应用窗口中使用工作台。

![PaperEcho v2.6 Control Center 概览页面](docs/control-center-v2.6.png)

_工作台界面示意，使用隔离示例数据；正式使用时读取当前工作空间。_

- **运行从概览开始。** 配置好 Zotero Desktop 或 Web 路径后，可以点击「立即运行」启动现有文献流程，无需 Codex 或 Agent。运行详情在概览内展开，展示实际状态、阶段、耗时和已生成的产物；刷新页面读取已有状态，不会因此重新发起任务。原有文献评级和研究方向反馈入口继续保留。
- **自动化按研究节奏安排。** 每日雷达、研究简报间隔和撤稿检测集中到「自动化」页面。研究简报默认每 7 天运行，自动执行时间默认北京时间 15:00，均可修改。Desktop / Web 安装版接入系统任务注册、更新和注销；注册成功后，由系统任务调用无界面入口，不要求工作台持续打开。
- **AI 配置放在同一处。** 智能翻译与自适应学习共用服务地址、API Key 和模型配置，两个功能仍可分别开启或关闭。可以主动测试连接，查看配置是否能够调用模型；测试会发送极短请求，可能产生少量费用。密钥仍独立管理，不写入非敏感应用配置。
- **配置问题可以直接定位。** 系统页面集中展示需要处理的配置问题，并提供对应设置入口。保存成功后自动重新检查，已解决的问题从清单中移除。工作台的卡片、控件和操作区也统一调整了间距与对齐，优先照顾桌面横屏使用。
- **v2.7 开发版的文献评级。** 规则与语义评级一致时可自动确认，评级不同则交由人工复核。文献反馈统一显示当前审阅范围，待复核文献排在后面。可直接选择 A/B/C/D、改评或撤销。人工决定先保存，Desktop / Web 会尝试同步符合交付条件的 Zotero 分类；未完成的任务可通过顶部「同步至 Zotero」统一重试。
- **v2.7 开发版的审阅记录。** 已处理文献保留在当前审阅集合中，直到下一期有效研究简报替换集合。全部复核完成时保留文献卡片，概览待办正确归零。
- **通知按研究节奏分配。** 每日雷达和研究简报可以分别选择邮箱、QQ、微信（WxPusher）、飞书和企业微信群机器人。工作台集中管理渠道配置、凭据状态、发送测试和最近结果；关闭渠道保留原配置，便于以后重新启用。通知概况仍依据本轮 A/B/C 文献的原始标题与等级生成，不声称读过摘要或全文；通知恢复沿用既有结果，不重跑文献处理。

浏览器工作台另有独立启动和停止入口，与桌面版在同一设备、同一系统用户、同一工作空间下共用配置与数据。它仍需要本地后端和相应运行时，不能只靠双击静态 HTML 完成业务。Windows 浏览器入口的无黑框、图标及停止重启行为仍待实机确认。入口说明见 [浏览器工作台启动说明](desktop/browser-workbench/ICON-ENTRY.md)。

Desktop、Web、Local 三条路径和 XLSX / DOCX 兼容入口继续保留。概览手动运行及系统定时入口目前用于 Desktop / Web，Local 沿用原有运行入口。macOS 系统任务注册目前要求主机时区为 `Asia/Shanghai`；新 Windows 安装包的原生运行与定时触发仍需实机确认。手动运行需要本地后端保持运行；桌面版的「登录时启动 PaperEcho」默认关闭，可自主设置，与系统定时任务分别管理。

非敏感应用配置保存在当前工作空间的 `config/paperecho.config.json`，密钥仍独立管理。中文标题与期刊来源在文献页、反馈、人工复核和 XLSX 间保持一致，RSS 订阅名称不再冒充期刊名。规则建议仍须通过正式写入与核验才能显示为已接受。

详细使用与边界见 [Control Center 说明](docs/control-center.md) 和 [配置指南](config/README.md)。PaperEcho 不提供 PDF 下载、全文阅读或全文内容总结。

## 核心特色

| 特色 | 说明 |
| --- | --- |
| Zotero Desktop | 继续使用本机 Zotero 文献库，通过 CLI 完成文献写入和整理。 |
| Zotero Web API | 连接 Zotero 云端文献库，无需保持桌面客户端运行。 |
| Standalone Local | 完全脱离 Zotero，通过本地文件完成文献处理和报告交付。 |
| 桌面与浏览器工作台 | 使用桌面应用或独立浏览器入口，在同一工作空间中管理配置、文献和反馈。 |
| 概览手动运行 | Desktop / Web 路径可从概览启动完整流程，就地查看运行状态、耗时和产物。 |
| 自主定时调度 | Desktop / Web 安装版可按配置注册系统任务；研究简报到期时运行简报，否则按设置运行每日雷达。 |
| 每日雷达 | 每天轻量发现新文献和重要研究线索；正式 Zotero 入库仍由研究简报流程统一完成。 |
| 多源文献发现 | 根据研究领域组合 OpenAlex、Semantic Scholar、PubMed、Europe PMC、Crossref、RSS 或本地数据，通过多源补充和统一去重降低单一来源漏召回的影响。 |
| 自动去重与分级 | 识别重复文献，完成 A/B/C/D 分级，把需要判断的内容留给研究者。 |
| Zotero 写回 | Desktop 和 Web 路径支持集合整理、批量写入和标题翻译回填。 |
| 本地独立交付 | Local 路径使用 JSON/JSONL 输入，在本地完成处理并生成报告。 |
| 智能翻译与自适应学习 | 共用 AI 服务配置，将标题翻译、文章反馈和长期筛选标准用于文献整理与后续筛选。 |
| 文献状态监测 | 持续关注已入库文献的撤稿、勘误等公开状态变化，并以保守方式提醒和整理。 |
| 任务恢复 | 长流程中断或超时后保留已确认进度，恢复时核对实际状态，减少重复写入和误操作。 |
| 报告与多渠道通知 | 生成研究简报和到期月报；按需通过邮箱、QQ、微信、飞书或企业微信群机器人发送每日雷达 / 研究简报概况，失败告警按独立配置启用。 |
| 自动维护 | 定期清理到期运行产物，同时保护长期配置、反馈和正式报告。 |

界面中的「研究简报」沿用既有报告与配置格式，`周报.xlsx` 等文件名不会因功能名称调整而改变。

## Skills

| Skill | 作用 | 一句话说明 |
| --- | --- | --- |
| `paperecho-zotero-desktop` | Zotero Desktop | 适合继续使用本机 Zotero 文献库的用户，通过 CLI 执行读写。 |
| `paperecho-zotero-web` | Zotero Web API | 适合使用 Zotero 云端文献库、无需保持桌面客户端运行的用户。 |
| `paperecho-local` | Standalone Local | 适合不使用 Zotero、希望通过本地文件完成全部处理和交付的用户。 |
| `paperecho-update` | 安全更新 | 检查并部署官方 stable 源码更新，同时保护配置、状态和用户输出。 |

如果通过 Codex 使用 PaperEcho，可选择与你的使用方式对应的 Skill。桌面和浏览器工作台可直接使用，无需 Codex 或 Agent。

## 目录结构

```text
├── README.md
├── LICENSE
├── AGENTS.md
├── .env.example
├── package.json
├── package-lock.json
├── config/
│   ├── paperecho.config.example.json
│   ├── rss_sources.json
│   ├── pubmed_pmc_search.json
│   ├── source_selection.json
│   ├── review-workflow-rules.json
│   ├── title_translation.config.json
│   ├── preference_learning.config.json
│   └── README.md
├── docs/
│   ├── configuration.md
│   ├── paperecho-setup-template.md
│   ├── contract-workflow.md
│   ├── contract-writeback.md
│   ├── contract-export.md
│   └── ...
├── skills/
│   ├── paperecho-zotero-desktop/
│   │   └── scripts/run.mjs
│   ├── paperecho-zotero-web/
│   │   └── scripts/run.mjs
│   ├── paperecho-local/
│   │   └── scripts/run.mjs
│   └── paperecho-update/
│       └── scripts/update.mjs
├── desktop/
│   ├── electron/
│   └── browser-workbench/
├── tests/
│   ├── full_workflow_benchmark/
│   └── helpers/
└── workflow/
    ├── tests/
    └── tools/
        ├── runner/
        │   ├── main.mjs
        │   ├── config_loader.mjs
        │   ├── preflight.mjs
        │   └── result_validation.mjs
        ├── stage0/main.mjs
        ├── local/main.mjs
        ├── stage1/
        ├── stage2/
        ├── stage3/
        ├── stage4/
        ├── stage5/
        ├── maintenance/
        └── lib/
```

## 快速开始

桌面用户可在 [GitHub Releases](https://github.com/Chip-G0202/PaperEcho/releases) 的对应版本附件中选择安装包：

- **macOS Apple Silicon（ARM64）**：打开 DMG，将 `PaperEcho.app` 拖入“应用程序”后启动。
- **Windows x64**：运行 `Setup.exe`，按向导选择程序安装目录，安装后启动 PaperEcho。
- **首次使用**：按配置向导选择运行路径、文献源、AI 服务及通知方式。已有工作空间继续读取原配置，不必重新创建。

请确认附件属于 v2.6；若该版本安装包尚未显示，请等待附件上传。`Source code` ZIP 是源码，不是桌面安装包。安装包未做 Apple 公证或 Windows 代码签名，可能出现系统来源提示；请核对项目仓库及 `SHA256SUMS.txt`，不需要全局关闭系统安全功能。

浏览器工作台使用单独的启动文件夹，具体依赖和启动、停止方式见 [浏览器工作台启动说明](desktop/browser-workbench/ICON-ENTRY.md)。不要把静态 HTML 预览当作完整业务入口。

以下步骤用于源码使用。

### 1. 准备环境

源码及 CLI 支持 Node.js 26 LTS（推荐）和 24 LTS，需 npm 与 PowerShell 7 (`pwsh`)。打包版 Electron 使用内置 Node.js 24。如果选择 Desktop 路径，还需要 Zotero Desktop；如果选择 Web 路径，需要 Zotero API key；Local 路径无需 Zotero。

### 2. 下载并安装依赖

以下命令固定获取 v2.6 源码：

```bash
git clone --branch v2.6 https://github.com/Chip-G0202/PaperEcho.git
cd PaperEcho
npm install
```

### 3. 创建本地配置

```powershell
Copy-Item config/paperecho.config.example.json config/paperecho.config.json
Copy-Item .env.example .env
node workflow/tools/maintenance/migrate_application_config.mjs --root .
```

复制的示例是兼容模板，迁移命令将其升级为当前配置格式。随后在 Control Center → Settings 或 `config/paperecho.config.json` 中选择 Desktop、Web 或 Local，并配置文献源、模型和通知渠道。密钥通过 Credentials、本机 `.env` 或外部环境维护，不写入主配置。研究方向与检索词的文件职责见 [配置指南](config/README.md)；长期筛选标准仍由 `screening_standards.md` 管理。

桌面安装版使用当前工作空间的数据目录，不应把源码目录的配置直接当作安装版配置覆盖。

### 4. 检查并运行

使用桌面工作台时，完成 Desktop 或 Web 配置后，可在概览点击「立即运行」。系统诊断会提示需要补充的配置；自动执行时间与手动运行分别管理。

通过 Codex 使用时，可选择对应的路径 Skill：

```text
使用 $paperecho-zotero-desktop，读取 config/paperecho.config.json，先检查配置，再运行完整流程。
使用 $paperecho-zotero-web，读取 config/paperecho.config.json，先检查配置，再运行完整流程。
使用 $paperecho-local，读取 config/paperecho.config.json，先检查配置，再运行本地流程。
```

也可以直接检查选定路径：

```powershell
node workflow/tools/runner/cli.mjs check --mode desktop --config config/paperecho.config.json
node workflow/tools/runner/cli.mjs check --mode web --config config/paperecho.config.json
node workflow/tools/runner/cli.mjs check --mode local --config config/paperecho.config.json
```

检查通过后，将所选命令中的 `--check` 改为 `--run`。

### Agent 或 CLI 跑完后打开工作台

[CLI 命令与旧入口对照](docs/cli.md)列出了固定模式、运行结果和工作台状态查询。

Runner 写入工作区并返回真实退出码。它不启动网页后端，也不关闭已运行的工作台。需要交互时可打开 Electron，或在运行 PaperEcho 的同一设备上使用独立网页入口：

```sh
npm run workbench
npm run workbench -- --status
npm run workbench -- --no-open
```

状态命令只查询。只有 `ready` 附带已确认的访问地址。`--no-open` 将服务留在原终端并打印地址；关闭标签后可重开。前台服务用原终端的 Ctrl+C 停止，图标入口用配套的停止图标。若运行路径或工作区配置变更导致需要重启，请先从原入口停止。后端停止时，请通过工作台入口重新启动；旧地址不会启动服务。显式选择工作区时可传 `--user-data-root <绝对路径>`，并让 Agent 使用同一数据根和系统用户。

同一工作区通常选择一种定时触发方式。运行锁能拦截并发，不能把间隔执行的两次独立触发自动当成一次。受管 Agent 或容器可能在任务结束时回收所有子进程，应由本地终端或图标入口单独持有工作台。远程 Agent 报告的 loopback 地址只在远程主机内有效。

检查官方 stable 源码更新可使用 `$paperecho-update`，或运行：

```powershell
node skills/paperecho-update/scripts/update.mjs --check --json
```

只有明确需要部署且检查结果为 `safeToApply=true` 时，才将 `--check` 改为 `--apply`。此命令用于源码 / 工作流部署更新，不替代桌面安装包的安装与升级流程。

## 可选 DSH 接入

[独立 Cordis 插件包](integrations/dsh-cordis/README.md) 为 DSH 提供 PaperEcho 可用性、任务状态和已有报告汇总数量的只读查询。它复用原生 Control Center API，不替代原生软件、Runner、调度或 Zotero；无 DSH 时保持原有运行方式。默认未授权读取，不会自动联网；仅由操作者明确配置后启用本地查询，不暴露执行任务、配置修改或凭据读取能力。

本地包安装性、Mock 启停三态及原生 HTTP 路由夹具已验证；真实 DSH 安装、权限策略、图标显示和三态仍未验证。安装/停启/卸载必须走 DSH 正式管理入口，不手改现有 profile；具体版本、命令和权限边界见插件说明。

## 文献数据库与 API 配置

### 来源组合与验收边界

在 **Settings → 常用设置 → 文献数据库** 保存显式来源列表；全部取消勾选表示关闭全部检索来源，不会重新启用领域默认来源。配置中的 `override_enabled_sources` 缺省或为 `null` 时仍使用原有领域默认值；空数组 `[]` 表示全部关闭。只选择 PubMed/PMC 时不触发五个新增正式来源，各来源的配置和凭据独立保留。

来源组合、分页、故障隔离及下游参数可通过本地 mock 验证，但不等于真实服务、真实 Zotero 或安装包已完成验收。Semantic Scholar 的真实成功搜索、Key 认证及 search/bulk 分页仍待发布前确认，匿名 429 仅按外部限流例外处理；完整跨平台与真实写入回归留待后续验收。详见[发布检查表](docs/release-checklist.md#v27-多来源扩展验收边界)。

### Semantic Scholar

在 **Settings → 常用设置 → 文献数据库 → Semantic Scholar · 来源 API** 保存来源开关、查询、bulk/search 模式、请求/页数/结果上限和发表窗口，并按需配置可选 API Key。开关同步现有 Source Selection，保留其他来源。旧配置中已选择 Semantic Scholar 的场景仍沿用 bulk 布尔查询及查询分块补救逻辑；不另起重复检索，不改变其他来源的触发条件。OpenAlex 的 semantic rescue 仍使用 OpenAlex 自身接口，与本来源不是同一服务。

政策核验：**2026-11-09**。[官网及官方 Key 申请入口](https://www.semanticscholar.org/product/api)、[官方教程](https://www.semanticscholar.org/product/api/tutorial)、[Academic Graph API 文档](https://api.semanticscholar.org/api-docs/)。多数端点允许匿名访问，匿名额度属于所有匿名用户共享的服务池，不是每个用户独享1000 RPS。独立 Key 的初始速率通常为跨端点 **1 RPS**，实际限制/权限以服务响应为准；不承诺无限量、不申请账户/Key、不升级或购买服务。

客户端对本进程内所有 Semantic Scholar 检索/补救/连接测试共用一个串行请求控制器，从响应体处理完成后至少等待约一秒；最多四个在途/排队请求，可取消且满队列拒绝新请求。401 表示认证失败、403 表示权限或访问限制，均停止且不会静默降级匿名；429/5xx/网络错误有界重试并尊重 Retry-After，重试也计入预算，持续限流或长冷却中止。匿名访问采用同样保守节奏，仍可能受共享池流量影响。独立 Runner/Web 进程、其他实例及机器不共享这一内存限流状态，应避免并发调用并由操作者统一协调；本批不宣称实现跨进程/机器全局配额。

`search` 是纯文本相关性检索，使用 offset/limit（每页最多100），只能取得前1000条；不支持特殊布尔/字段/精确短语语法。选择此模式时，不能等价表示的表达式会拒绝请求并提示改用 bulk；连字符转空格的官方限制会在 audit 中明确记录。`bulk` 是基础元数据检索，复用原布尔编译和长查询分块，使用返回 token 继续分页，没有相同的相关性排序含义。bulk 单次最多返回1000条，不能用 search 的 limit 控制 batch 大小；本地结果/页数/HTTP预算仍严格限制，截断视为未完成，不推进水位。没有自动从一种模式降级为另一种模式。指定 ID 的 paper batch 是另一个接口，本批不额外开发批量补齐、引文图谱或推荐系统。

只请求论文标识、必要元数据及开放获取链接，不请求引用图谱、嵌套文献或全文。paperId 与 corpusId/CorpusId 是两个不同标识，分别保留；DOI、PubMed、PubMedCentral、ArXiv 外部标识进入既有规范化、可靠别名桥接与跨库去重，不按近似标题激进合并。保留日期精度、文献类型、预印本标记及开放获取来源；缺失日期但有年份时仅保留年份，不编造具体月日。

正式增量使用 `publicationDateOrYear` 发表日期窗口和成功水位，默认首次回看10天、重叠3天。显式发表范围可由现有研究配置或 `sources.retrieval.semantic_scholar.publication_from/publication_to` 指定；保存成功窗口的结束日作为水位，失败、取消、token/offset 异常及任何截断均保留旧成功状态。这不是数据库变更同步，可能漏掉晚收录旧论文和历史元数据更新；官方对仅有年份的记录按年初参与日期过滤，日窗口可能遗漏这类记录，客户端不会将其显示成精确1月1日。重复查询通过现有标识去重，不无限历史重扫。

Key 保存、更换、删除和配置重载均走现有 SecretService；受管本地凭据有既有权限、格式和原子写入检查，主配置、报告、URL、日志及 Git 不保存 Key。只向固定 `api.semanticscholar.org` 发送 **x-api-key** 请求头并拒绝重定向，不复用其他服务的 AI 凭据。界面不回显原值；删除本地 Key 后切换为匿名模式，外部环境管理的 Key 保持只读。连接测试读取当前已保存凭据，固定公开词、search limit=1、单请求，不启动科研/Zotero流程或写入检索状态；“已配置”不等于真实认证已通过。401 更换/清除 Key，403 检查服务权限，429 等待冷却后重试；真实 Key 未提供时仅用 mock 验证认证路径，不冒称真实认证成功。

### arXiv

在 **Settings → 常用设置 → 文献数据库 → arXiv · 来源 API** 保存开关、普通研究词/布尔表达式、请求/页数/结果上限和有界更新检查设置。没有 Key 输入框；关闭后不触发 arXiv 请求，其他来源选择保持不变。连接测试只查询一个固定公开词、最多一条元数据，共用真实检索的限流协调，不启动科研/Zotero流程或推进检索水位。

政策核验：**2026-11-09**。[官方 API 手册](https://info.arxiv.org/help/api/user-manual.html)、[使用政策](https://info.arxiv.org/help/api/tou.html)、[批量访问说明](https://info.arxiv.org/help/bulk_data.html)。传统 API 无需 Key，端点为 `https://export.arxiv.org/api/query`，返回 **Atom 1.0 XML**。PaperEcho 复用现有 XML 库，校验结构和命名空间，拒绝 DTD、自定义实体和错误 feed；标题/摘要均作为不可信普通文本处理。

共享研究词解析后映射为 `all:"term"` 及官方 AND/OR/ANDNOT 分组，安全编码空格、引号等字符。此设置接受普通词、短语和 AND/OR/NOT，不直接透传 PubMed/MeSH、原生字段前缀或通配符；不能等价映射的字段/否定表达式拒绝请求并报告限制。无法映射的文献类型过滤会在 audit 中明确提示；arXiv 候选为预印本，不代表同行评议结果。

使用 start/max_results 和 OpenSearch totalResults/startIndex 校验分页；默认25条/页，保守上限100（官方切片上限2000），默认任务5请求、6页、500结果，更新检查与重试共享预算。空/异常页、重复页、偏移不一致或达到预算而未完成时报告失败，不推进成功提交水位。

官方政策要求受控机器整体**每三秒最多一次、单连接**。本来源的搜索、分页、更新和连接测试在进程内串行，并通过同一 source_state/request-control/arxiv.json 的文件锁与持久冷却时间协调共享数据根的独立进程；锁覆盖响应体读取及失败路径，从请求完成后再等待至少三秒。403/其他不可重试错误停止，429/503/5xx/网络异常最多重试三次，仍计入请求预算并尊重 Retry-After；较长冷却直接中止本次任务，不反复尝试。进程内最多四个在途/排队请求，队列满时拒绝新请求；队列等待有界，可取消；不会并发绕过限制。

协调范围是同一本地文件系统、相同已解析 source_state 路径的 PaperEcho 实例。自定义不同状态根、其他工作区/客户端、arXiv RSS 或跨机器调用不在该协调域内；不要并发使用这些访问路径，需由操作者统一节流。不能将此实现宣传成跨机器全局限流。不要删除冷却文件或强行移除活跃锁以绕过政策。

published 是初版提交时间，updated 是版本更新时间。官方 submittedDate 支持 GMT 分钟粒度过滤；lastUpdatedDate 是排序选项，**不是精确更新日期过滤器**。正式增量固定 submittedDate 窗口，默认首次回看10天、重叠2天；另轮查最多10个已知基础 ID（可调至25）并检查最多一页按 lastUpdatedDate 倒序的近期结果。现有 SourceState 最多保留1000个已知版本的摘要，轮转检查，不建立新数据库。水位仅表示已完成提交窗口及本次有限检查，不表示全量更新同步；旧论文更新可能因预算、轮查范围、服务排序变化或状态摘要淘汰而漏检。失败/取消/未完整分页保留旧成功状态；大范围元数据同步应使用官方 OAI-PMH，本批不实现。

保留新旧 arXiv ID、基础 ID、v1/v2等版本、entry.id、published/updated、分类、primary_category、journal_ref 和版本元数据快照。同一基础 ID 的已发现版本关联去重，当前元数据选本次最高版本，其他版本快照仍保留；跨运行版本变化和元数据变化写入 audit，不静默改写旧版本历史或自动更新既有 Zotero 条目。此前来源中已有的带版本 arXiv 标识保持原样，附加基础 ID 别名只在涉及正式 arXiv 候选时用于关联，不改变索引 schema。正式发表 DOI 保存为 published_doi 关系，不把它直接用作预印本主 DOI；与正式出版物保守分离，可靠标识冲突时不合并。

元数据检索不包含 PDF/源文件下载，也不代表拥有全文转载许可；请遵守各篇论文的版权/许可并链接 arXiv 摘要页。本批不提供 OAI-PMH全库同步或批量全文抓取。真实烟测若遇服务限流/不可用，会停止并明确记录外部验证限制。

### Europe PMC

在 **Settings → 常用设置 → 文献数据库 → Europe PMC · 来源 API** 启用来源，配置查询、是否包含预印本、每页/请求/结果上限及更新发现窗口。查询留空使用既有研究检索词和关键词组；开关同步 Source Selection 并保留其他来源。显式关闭后不再调用 Europe PMC，正式来源不会再重复执行同一 rescue Adapter。旧配置未显式设置正式来源时保留已有 rescue 和验证 gate。其余 PubMed、OpenAlex、Crossref 行为不变。

政策核验：**2026-11-08**。[官方 REST 文档](https://europepmc.org/RestfulWebService)、[官方参考手册](https://europepmc.org/docs/EBI_Europe_PMC_Web_Service_Reference.pdf)。公开文献检索无需普通 API Key，PaperEcho 不增加 Key 或联系邮箱输入框，不复用其他服务凭据。生产端点是 `https://www.ebi.ac.uk/europepmc/webservices/rest/search`，使用 JSON 和 `resultType=core`，兼容既有 lite 元数据。idlist 只有标识，不作为完整候选元数据来源。记录可能来自 MED/PubMed、PMC、PPR/预印本和其他数据库，不代表彼此独立、互不重叠。

官方 pageSize 上限1000；客户端保守限制为100，默认50，以 cursorMark=`*` 开始，后续使用 nextCursorMark。空/短末页或已获取全部 hitCount 时完成；仍有结果但缺少/重复游标、达到请求/页数/结果预算、取消或失败均视为未完成，不推进成功水位。HTTP 尝试和重试共用预算，默认每次最多4请求、8页、1000结果。客户端采用串行和约一秒的最小间隔，这是保守客户端策略，**不是官方固定 RPS 配额**。429/503 尊重实际 Retry-After、有界退避；长等待留待下一次运行，403/其他不可重试错误停止。超时或连接失败应检查网络、服务状态及本次预算；单来源失败不会替代或中断其他来源的候选处理。

FIRST_PDATE 是首次发表日期；CREATION_DATE 是进入 Europe PMC 的日期；UPDATE_DATE 是数据库记录更新日期。正式来源固定当天上界和查询窗口，以 `(UPDATE_DATE:[from TO to] OR CREATION_DATE:[from TO to])` 发现更新及晚收录旧文，成功后使用既有水位，默认首次回看10天、重叠2天。默认不套用 PubMed 自动滚动的发表日期窗口，以免屏蔽晚收录旧论文；需要显式发表范围时，可在现有 `sources.retrieval.europe_pmc` owner 下设置 `publication_from` / `publication_to`（YYYY-MM-DD），另用 FIRST_PDATE 过滤。历史 legacy 文件路径仍由既有配置 owner 兼容读取，不新增状态库。

日期窗口只精确到天，游标结果不是服务端快照；索引迟到、记录删除和服务未暴露的变化不能保证完整同步。有限重叠和现有跨运行去重降低重复/遗漏风险，不通过无限历史重扫模拟变更同步。单次预算不足时调整任务上限后重试；失败保留旧成功边界。

保留 source+id 组合、PMID、PMCID、DOI、日期精度和实际版本元数据。MED 与 PubMed 通过 PMID 合并，MED/PMC 通过可靠映射及 DOI 去重；晚到的 DOI+PMID/PMCID 映射复用已有桥接规则。不同数据库的局部 id 不直接相等，不将不同 DOI、冲突标识或预印本/正式发表版本仅按近似标题合并。期刊和作者支持 core 嵌套字段，缺失摘要可正常处理；摘要去除标记后作为普通文本，不作为可信 HTML。

“测试 Europe PMC 连接”只对固定公开词请求一页、最多一条 core 记录，不执行科研、Zotero、全文下载或写入增量状态。公开元数据访问不等于无限制全文下载或内容再利用许可；本批不接入 Grants、Annotations 或全文批量下载。使用数据时仍应遵守记录来源与相应版权、授权条件。

### Crossref

在 **Settings → 常用设置 → 文献数据库 → Crossref · 来源 API** 启用来源，配置相关性查询、可选联系邮箱、请求/页数/结果上限和 index 窗口。来源开关会同步已有 Source Selection，保留 PubMed、OpenAlex 等其他来源；不重复触发同一 Crossref rescue 检索。旧配置未设置正式来源时沿用既有 rescue 策略；明确关闭 Crossref 后也停止其 rescue 请求。查询留空时使用现有研究检索词。Crossref 的 `query.bibliographic` 是相关性检索，不能保证复现 PubMed/布尔检索中的 AND、OR、NOT、MeSH 或文献类型约束；报告明确记录这一降级，候选仍进入现有筛选、去重、报告及 Zotero 流程。

政策核验：**2026-11-08**。免费 [Public REST API](https://www.crossref.org/documentation/retrieve-metadata/rest-api/) 无需注册或 API Key；空邮箱允许 Public 访问。保存真实联系邮箱可标识 Polite 客户端，邮箱仅通过 `User-Agent` 发送至 Crossref，用于访问标识及官方联系，不使用账户中其他邮箱、不虚构默认邮箱。它是本地普通配置，不是 SecretService 凭据；不会放进请求 URL、业务报告、增量状态或发送给其他来源。配置文件和设置界面会包含用户主动保存的邮箱，请勿把个人配置提交至 Git。可通过“清除联系邮箱”恢复 Public，连接测试仅发一个 `works` 请求、最多一条，不启动科研或 Zotero 工作流。

[2026-07-21 官方政策](https://community.crossref.org/t/refining-rest-api-limits-for-improved-stability-and-reliability/16137)区分请求类型：列表/查询 Public **1 RPS**、Polite **3 RPS**；单条 DOI Public **5 RPS**、Polite **10 RPS**。免费池并发上限见[访问说明](https://www.crossref.org/documentation/retrieve-metadata/rest-api/access-and-authentication/)（Public 1、Polite 3）。PaperEcho 对 Crossref 串行请求，读取 `x-rate-limit-limit`、`x-rate-limit-interval`、`x-rate-limit-type`、`x-concurrency-limit`，以实际响应头及更保守的客户端节奏控制访问。这些额度不是永久承诺；Polite 同一邮箱可能共享限额。

`works` 使用受控 cursor 分页；末页不足 `rows` 或为空时完成。cursor 停滞/循环、页数、结果数或请求预算到达上限均报告未完成，不推进成功水位；重试计入请求预算。正式来源优先固定 `from-index-date` / `until-index-date` 窗口，以既有水位及有限重叠发现被索引的新增/更新元数据。index 日期与 published、published-online、published-print、created、deposited 日期含义不同；显式研究发表日期条件另外作为 pub-date 过滤。固定窗口不是服务端快照，索引刷新仍可能迟到；重叠和跨来源可靠标识去重降低遗漏/重复风险，不进行无限历史重扫。来源保留日期精度、文献类型和版本关系，不把不同 DOI 的预印本/正式版按相似标题合并。摘要去除标记，摘要及全文的版权/授权不因元数据免费而自动开放。

403 表示访问受限，停止重试并检查官方限制/联系支持；429 按 `Retry-After` 有界退避，长等待留待后续运行；超时、取消和其他来源故障独立报告。检查连接、邮箱格式及请求上限后再重试。[Metadata Plus](https://www.crossref.org/services/metadata-delivery/plus-service/) 是额外付费服务，本批不实现 Plus、不配置付费 Key、不订阅或触发收费操作。

### OpenAlex

在 **Settings → 常用设置 → 文献数据库 → OpenAlex · 来源 API** 配置启用状态、查询、每页数量、请求/结果上限及可选 API Key；检索周期页维护日期窗口。保存启用状态会同步现有来源选择，保留其他来源；关闭时不发送 OpenAlex 请求，原 PubMed 行为保持不变。Key 更换、删除和连接测试均在同一来源区域完成，测试只查询一页、最多一条公开记录，不运行业务工作流。

政策核验：**2026-11-08**。基础查询允许匿名访问，PaperEcho 匿名模式仅获取第一页；继续 cursor 分页需要邮箱已验证的有效 Key。可到 [OpenAlex](https://openalex.org/) 免费注册，并按[官方申请说明](https://help.openalex.org/api/authentication/)获取 Key，不要求默认绑定付款方式。免费 Key 提高每日预算，但请求频率、每日使用预算和单次结果数量是不同限制，均不保证无限量。PaperEcho 不代申请 Key、不购买额度、不绑定支付方式或升级订阅；第三方账户的实际计费和预算以官方设置为准。

免费增量发现使用发表日期窗口、适度重叠和现有去重，**不是完整元数据变更同步**，可能遗漏晚收录和旧论文更新。不会使用付费 `from_created_date` / `from_updated_date` 等 sync filters，也不会无限历史重扫。分页中断、请求/结果上限或来源失败会保留部分候选并报告不完整，不推进成功水位；新 Key 不会自动解锁付费同步权限。

| 状态 | 处理方式 |
|---|---|
| 401 / Key 无效或已撤销 | 检查或更换已保存的 Key；错误 Key 不会静默回退匿名 |
| 403 / Key 未激活 | 先验证 OpenAlex 账户邮箱；其他 403 表示权限不足 |
| 429 / 频率限制 | 尊重 Retry-After，有界退避；等待时间过长时留待后续运行 |
| 429 / 每日预算耗尽 | 等待官方重置，不持续重试或自动购买额度 |
| 429 / Plan upgrade required | 该查询或排序涉及付费同步能力；移除相关条件，不把它当普通限流重试 |
| 结果或请求上限 | 缩小查询范围或在现有上限内调整设置，不能据部分结果宣称完成同步 |

Key 通过现有 SecretService 保存在受管本地凭据中，并使用 **Authorization Bearer header** 发送到固定 OpenAlex API；不会保存到主配置、URL、报告或 Git。正常检索会把查询条件发送至 OpenAlex，连接测试使用固定公开词，不发送科研数据或模型凭据。服务状态和错误回执不回显 Key 或提供方原始异常。

官方参考：[API](https://help.openalex.org/api/)、[认证](https://help.openalex.org/api/authentication/)、[分页](https://help.openalex.org/api/paging/)、[过滤](https://help.openalex.org/api/filtering/)、[错误处理](https://help.openalex.org/api/errors/)、[定价](https://help.openalex.org/access/pricing/)。本次核验支持的每页上限为 100，旧 200 行为已弃用；额度、权限与响应头可能变化，应在发布前复核。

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

## License

PaperEcho v3.0 起，项目自有代码、完整 DSH 插件和四项公开 Skills 采用 [GNU AGPL v3 或自由软件基金会发布的任何后续版本](LICENSE)（AGPL-3.0-or-later）。此前按 MIT 发布的版本保留[原许可](LICENSES/PaperEcho-historical-MIT.txt)。商业使用和付费配置及技术支持均可继续。分发或运行可远程交互的修改版时，请遵守适用的源码提供义务。对应源码获取方式见 [SOURCE.md](SOURCE.md)，第三方许可见 [NOTICE](THIRD_PARTY_NOTICES.md)。

---

# English Version

# PaperEcho

A multidisciplinary literature workflow for continuously discovering, screening, and organizing research, with delivery to Zotero or local reports.

[Quick Start](#quick-start) | [v2.6 Update](#update) | [Support](#support-the-project) | [License](#license-1)

## What is this?

> **Hear the echoes of research. Find the signals worth following.**

New papers arrive constantly. The challenge is not simply collecting more of them, but noticing which changes matter to your research.

PaperEcho is a literature tracking and organization tool for long-term research. It continuously collects new literature, removes duplicates, screens and grades results, then writes them to Zotero or produces local reports so relevant work is less likely to disappear into the stream.

Choose Zotero Desktop, Zotero Web API, or the fully independent Standalone Local path. Depending on your field, combine OpenAlex, Semantic Scholar, PubMed, Europe PMC, Crossref, RSS, or local data.

PaperEcho does not make research judgments for you. It handles the recurring organization work, leaving more time for reading, thinking, and deciding what to study next.

## Update

**PaperEcho v2.6** connects configuration, manual execution, and result review in the local Control Center, bringing literature discovery, relevance decisions, and feedback into the same workbench. Desktop packages target macOS Apple Silicon (ARM64) through a DMG and Windows x64 through a Setup.exe. Windows uses a per-user installer with a selectable installation directory. After installation, open PaperEcho to use the workbench in its own application window.

- **Start a run from Overview.** After configuring Zotero Desktop or Web, use “Run now” to start the existing literature workflow without Codex or an Agent. Details expand within Overview, showing actual status, stages, elapsed time, and generated outputs. Reloading restores the existing state rather than starting another run. Literature rating and research-direction feedback remain available.
- **Schedule work around your research.** Daily Radar, Research Brief intervals, and retraction detection share one Automation page. Research Briefs default to every 7 days, with a configurable daily execution time that defaults to 15:00 Beijing time. Desktop / Web installations can register, update, and remove OS tasks. Once registration succeeds, the OS task calls the headless entry without requiring the workbench to remain open.
- **Configure AI services in one place.** Smart Translation and Adaptive Learning share the service URL, API key, and model settings while retaining independent feature switches. An optional connection test checks whether the configured model can be called; it sends a short request and may incur a small charge. Credentials remain separate from non-secret application settings.
- **Go directly to configuration problems.** System shows configuration issues that need attention and links to the relevant settings. Successful saves trigger another check, removing resolved issues from the list. Cards, controls, and action areas also use more consistent spacing and alignment, with desktop landscape layouts in mind.
- **Literature rating in v2.7 development.** Matching rule and semantic grades can be confirmed automatically. Disagreements go to manual review. The Literature Feedback list places pending reviews after regular entries. Choose A/B/C/D directly, revise, or undo. Desktop / Web saves the decision first and attempts to sync eligible Zotero collection changes. Use “Sync to Zotero” to retry unfinished tasks across the workspace.
- **Review history in v2.7 development.** Processed entries stay in the current review set across reloads until a valid Research Brief replaces it. Users can revisit and revise decisions after completion, while Overview correctly shows zero pending tasks.
- **Choose channels for each event.** Daily Radar and Research Briefs can independently use email, QQ, WeChat through WxPusher, Feishu, and WeCom group bots. Configure channels, inspect credential status, test sending, and view recent results in one place. Disabling a channel preserves its configuration. Overviews use original titles and grades from the current A/B/C literature, without claiming to read abstracts or full texts. Delivery recovery reuses saved results instead of rerunning literature processing.

The browser workbench has separate start and stop entries. On the same device, under the same system user and workspace, it shares configuration and data with the desktop application. It still requires a local backend and the appropriate runtime; a static HTML file alone cannot run the workflow. The Windows browser entry’s console-free startup, icons, and stop/restart behavior still require native verification. See the [browser workbench startup guide](desktop/browser-workbench/ICON-ENTRY.md).

Desktop, Web, Local, and the existing XLSX / DOCX compatibility paths remain available. Overview manual runs and OS scheduling currently support Desktop / Web; Local retains its existing entry. macOS task registration currently requires the host timezone to be `Asia/Shanghai`. Native behavior of the new Windows installer and scheduled execution still requires verification. Manual runs require the local backend to remain running. Desktop login startup is optional, disabled by default, and managed separately from OS scheduling.

Non-secret application settings live in the current workspace’s `config/paperecho.config.json`, with credentials managed separately. Translated titles and publication venues stay consistent across Literature, Feedback, Manual Review, and XLSX; RSS feed labels remain separate from journal names. Rule suggestions still require a verified write to the formal configuration before being marked accepted.

See the [Control Center guide](docs/control-center.md) and [configuration guide](config/README.md). PaperEcho does not download PDFs, read full texts, or summarize full-text content.

## Quick Start

Desktop users can choose the matching package from the version’s [GitHub Release](https://github.com/Chip-G0202/PaperEcho/releases):

- **macOS Apple Silicon (ARM64):** open the DMG, drag `PaperEcho.app` into Applications, and launch it.
- **Windows x64:** run Setup.exe, choose the installation directory, and launch PaperEcho.
- **First use:** follow the setup wizard to select the runtime path, literature sources, AI service, and notifications. Existing workspaces continue using their saved configuration.

Check that the attachment belongs to v2.6. If its installers are not listed yet, wait for the version’s attachments to be uploaded. A Source code ZIP is not a desktop installer. Packages are not Apple-notarized or Windows code-signed and may produce system warnings. Verify the repository and `SHA256SUMS.txt`; do not disable system-wide security protections.

The browser workbench uses a separate launcher folder. See the [browser workbench startup guide](desktop/browser-workbench/ICON-ENTRY.md) for dependencies and start/stop instructions. A static preview is not a complete business entry.

For source use:

1. For source and CLI use, install Node.js 26 LTS (recommended) or 24 LTS, npm, and PowerShell 7+. Packaged Electron uses its bundled Node.js 24. Desktop also requires Zotero Desktop; Web requires a Zotero API key; Local requires no Zotero installation.
2. Get the v2.6 source with `git clone --branch v2.6 https://github.com/Chip-G0202/PaperEcho.git`, enter the repository, and run `npm install`.
3. Copy `config/paperecho.config.example.json` to `config/paperecho.config.json` and `.env.example` to `.env`, then run `node workflow/tools/maintenance/migrate_application_config.mjs --root .` to upgrade the compatibility template. Use Settings or the main configuration file to choose a runtime path, literature sources, models, and notification channels. Keep credentials in Credentials, the local `.env`, or an external environment; keep long-term screening standards in `screening_standards.md`. Installed desktop applications use their selected workspace data directory; do not overwrite that configuration with source-tree files.
4. In the desktop workbench, configure Desktop or Web and use “Run now” from Overview. For Codex use, choose `$paperecho-zotero-desktop`, `$paperecho-zotero-web`, or `$paperecho-local`. Source users can also run the selected launcher with `--check`, then change it to `--run` after the check passes.

To check for an official stable source update, use `$paperecho-update` or run `node skills/paperecho-update/scripts/update.mjs --check --json`. Use `--apply` only after an explicit update request and a `safeToApply=true` result. This updates source/workflow deployments rather than replacing the desktop installer upgrade process.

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
