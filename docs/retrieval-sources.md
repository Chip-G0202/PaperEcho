# 文献数据库与 API 配置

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
