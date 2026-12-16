# Public Release Checklist

## v2.7 DSH 可选插件验收边界

`integrations/dsh-paperecho` 是独立 Host-only npm + Cordis bundle，通过 `paperecho_inspect` 查询原生 Control Center 协议1的可用性、运行状态和已有汇总数量；不执行任务、不改配置、不读取 Secret，不引入 Runner、调度器、数据库或新监听端口。默认关闭只读授权，所有行为均由现有原生 owner 承担。配置、locale、icon 和工具注册依据 DSH `0.2.2-rc.1` 导出规范及安装包内实际接口核验，不宣称兼容未核对的 Host 版本。

- 包结构、YAML patch、真实 npm 打包/隔离离线安装及导入、参数/端点限制、输出最小化、超时取消、注册冲突和 effect 清理已由本地测试覆盖。原生 API 测试仅使用合成服务/数据，不接触生产科研或 Zotero。
- 无 DSH、插件启用、停用/卸载三态属于 **Mock Cordis 生命周期验证**；不等同真实 Host 安装和策略执行。没有修改用户 profile、安装全局包或注册真实系统定时任务。
- **Stage 3/5 待验证**：在另行授权的实际 DSH 环境通过 `install_bundle` 或官方 CLI 安装，检查 `application` 和 warnings，确认 Host 对原始工具 Schema/输出及权限策略的接纳，实际执行只读查询和受限失败，再验证停用、重启、重新启用及卸载清理；检查中英文 metadata/icon 显示与跨平台行为。还需验证真实 Host 异常退出及与原生三路径、已有调度和 Zotero 的互不干扰。
- 未提供执行、写入或任务恢复工具是本版安全边界；这些操作继续由 PaperEcho 原生界面/受控 launcher 承担，不得为了真实 Host 验收而通过插件绕过原有确认。

## v2.7 多来源扩展验收边界

Stage 1H 的代码集成验收与外部真实服务验收分开记录。来源组合测试覆盖 PubMed/PMC、OpenAlex、Crossref、Europe PMC、arXiv、Semantic Scholar；全部关闭、单来源、多来源、完成顺序、重复结果、部分失败、取消和状态提交使用合成数据。来源开关、Settings/SecretService、标识去重、版本关系、分类、复核展示及 Zotero 参数构造沿用现有 owner，不代表真实写入已验收。

- 显式来源列表的空数组表示全部关闭；缺省或 `null` 使用既有领域默认配置。关闭来源不删除其配置或其他来源凭据。
- 时间语义分别是：PubMed 原有请求日期范围；OpenAlex 免费发表窗口；Crossref 固定 index 日期窗口；Europe PMC creation/update 日期；arXiv 提交窗口及有界更新检查；Semantic Scholar 发表窗口。各来源状态独立，失败、取消和分页不完整不推进其成功水位。有限窗口均不承诺完整历史元数据更新同步。
- 已有 OpenAlex、Crossref、Europe PMC、arXiv 最小公开请求烟测证据只证明当时的小规模请求和解析，不代表长期可用、真实认证或完整分页验收。
- Semantic Scholar 的真实匿名搜索返回 429；外部限流例外仅允许内部集成收口，不能记为真实成功检索。真实匿名成功搜索、真实 Key 认证与实际配额、search/bulk 真实响应和分页链路，必须在 **Stage 5 发布 Gate** 前重新评估。未提供 Key 时不要求申请或提交私人凭据，不以 mock 冒充真实服务成功。
- 来源级限流须按实现边界理解，尤其 Semantic Scholar 共享控制器只覆盖同一进程；不代表跨进程、跨机器全局配额。独立实例及其他客户端仍需协调。
- 打包白名单检查只证明所需源码、UI 和默认配置可被现有规则纳入。未构建或安装实际发行包，不能据此宣称 Windows/macOS 包内功能已通过；最终包的模块、UI、默认配置及运行时加载仍须在 Stage 3/5 验证。
- **Stage 3** 仍需完整 Desktop/Web/Local、Windows/macOS、真实 Zotero 写入、安装升级与失败恢复回归。当前 mock Runner/Local、分类、Feedback/Rule Suggestions、历史复核与参数构造测试不替代这些验收。
- 历史测试失败继续按逐项错误和断言签名核对，不作为来源扩展的新增回归；后续系统 Bug 收口仍需处理。任何新失败不得套用基线例外。

MSI 安装前拒绝的已验证范围：保留 UpgradeCode，FindRelatedProducts 只检测、不移除旧产品；AppSearch 与 LaunchConditions 在 InstallInitialize 前执行，同 ProductCode 的不同 PackageCode 拒绝，原包修复和完整卸载保留。标准 Signature 空表与应用自有 HKCU 包标识属于同一 authoring 契约，不修改 Windows Installer 私有注册。既有 2.6.0/2.6.1 TEST ONLY 包的 SHA256、CAB、PackageCode、生成表及实际控制表已与当前源码对应；Guest 首装、Major Upgrade 静默/基本 UI 拒绝、同 ProductCode 替换拒绝、原包修复及手动卸载有真实证据。完整安装 GUI 和 MSP 技术路径未验证，MSP_PATH_UNVERIFIED、历史原子回滚 5/-1 → 1/5、失败恢复及 Signing/macOS/Notarization/Release 仍 BLOCKED，不代表全部升级入口安全。

方案 B 的正常受控手动重装组件已有 unsigned TEST ONLY Guest 证据：预检与模拟确认/取消、未授权和过期计划拒绝通过；手动卸载、新装均退出 0，2.6.1 安装后旧/新 ProductState 为 -1/5，九类 owner、数据与备份哈希、Secret ACL、Doctor、Scheduler 的独立只读 audit 通过。正式 CLI 只返回需用户执行的手动计划，不自动卸载或安装。完整安装 GUI、失败恢复、MSP_PATH_UNVERIFIED、历史 MSI 原子回滚及 Signing/macOS/Notarization/Release 继续 BLOCKED；此记录不表示完整方案 B 或 Release 已通过。

## Windows TEST ONLY MSI验收（Phase 3A）

用户级 MSI 已在断网、已真实验证检查点回滚的独立 Hyper-V Windows Guest 中验收；这是 unsigned TEST ONLY 产物，不是正式发行。构建复用匹配当前源码的 Windows packaged runtime，逐文件核对源与 payload；安装目录为用户级 `LocalAppData/Programs/PaperEcho`，数据与 Cache 继续由 Runtime Root owner 解析。

```powershell
$env:PWSH_PATH = Join-Path $PSHOME 'pwsh.exe'
node desktop/electron/installer-win.mjs
node --test tests/helpers/installer.test.mjs tests/helpers/sandbox_lab.test.mjs
```

真实验收先核对 VM/BIOS 身份、当前普通用户 SID、只读输入及 MSI SHA256。管理会话使用 PowerShell Direct；Guest helper 使用已登录普通用户的 InteractiveToken / LeastPrivilege，一次性任务无定时触发器且测试后删除，不将密码写入任务。UI 观察完成后用 `tests/helpers/hyperv_ui_signal.ps1 -Directory <本轮工作区目录> -Step <当前步骤> [-Action <观察动作>]` 发布信号；先关闭临时文件的独占句柄再原子移动，禁止把仍在写入的目标文件当作 ready。步骤、runId、路径边界与重复信号均校验，不能用旧信号放行新一轮。

已验证：机器级请求明确命中用户级安装约束并返回 1603；普通用户真实安装、全部 payload 哈希、真实 GUI/Wizard、空 PATH 内置 Headless、Secret ACL、Doctor 只读、卸载数据保留、重装字节保持及最终卸载。每次 MSI 子进程预算仍为 120 秒，退出码必须与拒绝/成功证据对应；报告缺失或超时不算成功。任务、安装注册和应用进程清理后正常关闭 Guest，不在宿主执行 MSI。

本节补充早期各阶段 Gate 未覆盖的 Installer 实测。真实 v2.5→v2.6 安装升级（Phase 6C）仍需要可信旧版可安装基线；Windows Signing、macOS 与正式 Release Gate 不由本次 TEST ONLY MSI 验收放行。

## Phase 11 离线发行准备

现有 Electron Packager 是唯一 builder。`npm run package:win --prefix desktop/electron` 在 fuses 修改和 ASAR 校验后生成 `release-manifest.json`（schema v1）：真实 UTC 构建时间、应用版本、输入 Git commit/dirty、Windows x64/unpacked、Electron/Packager/fuses 版本、构建 package 版本、入口、Runtime Root owner、源文件/production module 清单，以及每个产物文件的字节数和 SHA256。应用版本 2.6.0 与私有构建工程版本 0.0.0 分别记录。manifest 不自哈希；artifactId 是除 artifactId 外清单内容的 SHA256。清单及普通 SHA256 都不证明发行者身份；源码 dirty 的产物只能供测试，commit 本身不能追溯证明未提交输入。

清单只包含相对路径。验证器限定显式 artifact parent，拒绝路径越界、链接/多硬链接、意外文件、Secret/用户配置/日志/备份、缺失资源、哈希/版本/commit 不符；完整枚举包括 production dependencies，最多 20,000 文件、2 GiB 总量、8 MiB manifest。ASAR 只允许 Shell 三文件，核对 EXE 内嵌 ASAR header hash、PE x64、实际版本资源、官方 Electron version、所有实际 fuses。`resources/core` 由逐文件哈希覆盖，仍须保护程序目录写权限；没有第二套 Runtime Root 或迁移逻辑。RunAsNode 保持启用，供内置 Headless/Node 子进程使用，任意 Node 代码执行能力仍然存在，不以新 Gate 掩盖此取舍。

```powershell
node --test tests/helpers/release_readiness.test.mjs tests/helpers/packaging.test.mjs tests/helpers/electron_poc.test.mjs
npm run release:preflight --prefix desktop/electron
```

`release:preflight` 只读 latest-build 指向的工作区构建，也接受 `-- --artifact <绝对路径>`（必须在工作区 `tests/runs/phase2b` 内）；构建 commit 必须匹配当前 HEAD，因此提交后旧 dirty 构建会被拒绝，正式候选必须从已提交输入重建。退出码 3 表示发行 BLOCKED；2 表示校验失败。输出只含安全状态/版本/哈希，不含绝对路径、凭据或证书身份；不生成配置或更改产物。构建清单变动后应重新运行；未来真实签名改变二进制，必须在验证签名后重算最终清单，不能拿签名前哈希验证签名后产物。不得通过编辑清单绕过验证；能同时改 payload 和 manifest 的攻击者不在哈希真实性保障内，必须由可信签名及发行渠道解决。

Windows Signing Preflight 检查产物身份/架构、PE 证书表和 signtool 可用性；证书表非空仅为 UNVERIFIED，绝不推断签名有效。不申请/读取私钥、不执行签名或联网证书验证。默认缺少可信证书返回 SIGNING_BLOCKED，Authenticode 明确为 NOT_EXECUTED_REQUIRED_BEFORE_RELEASE。配置接口只接受 Windows store thumbprint 引用及无凭据/query 的 HTTPS RFC3161 endpoint，不接受 PFX/password；配置存在也不证明证书可信。必须另行授权、核实当前用户证书具备代码签名 EKU/私钥/有效期，并使用 `signtool verify /pa /all /v <artifact>` 验证所有签名及时间戳。顺序为构建→fuses→ASAR→应用签名/验证→Installer 构建→Installer 独立签名/验证→最终清单。真实 Authenticode 验证尚未完成，不能把 unsigned 或 MOCK 当成有效签名。

macOS 目前只有静态命令/要求契约：Developer ID Application、Hardened Runtime、按内到外签嵌套代码、按 Electron/架构审阅 allow-jit/allow-unsigned-executable-memory entitlements（不默认放宽 library validation）、notarytool Accepted、stapler staple/validate、codesign strict 验证、spctl/Gatekeeper 与 x64/arm64 实机。命令参数为数组和占位符，不执行、不读取 Apple 凭据；Windows 下始终 BLOCKED，不声称完成 Apple 签名或公证。

Release Gate 分别报告 development、offlinePackaging、releasePreflight、windowsSigning、installer、scheduler、upgradeRollback、macos、publication。READY_FOR_TEST 只证明相应离线条件；未知测试证据 UNKNOWN、实际错误 FAILED、缺少发行条件 BLOCKED。当前实现没有真实平台验收的授权入口或可传入的 PASS 开关，永远不会仅凭合成/模拟证据产生 RELEASE_READY。开发与 packaged 测试结果须另附本次真实报告，不能从旧报告自动推导。Phase 3A TEST ONLY MSI 与 Phase 5B Sandbox 功能验收已有真实证据；它们不替代签名发行安装器、Scheduler 重启/休眠及未登录身份、Phase 6C 真实版本替换/迁移/回滚和 macOS 实测，正式发布仍受这些条件阻断。Phase 11 离线准备完成不代表 v2.6 已发布。

Windows packaged Gate 复用 `node tests/helpers/packaged_startup.mjs`：逐字节对照当前业务源码，Installed/Portable 真实 GUI 三尺寸、空 PATH/仓库外 cwd、内置 Headless、Doctor 只读、真实进程中断、恢复状态阻塞、accepted 不重放及子进程退出。GUI 必须运行于能够实际加载 Electron/GPU 子进程的普通用户环境；产品 sandbox/contextIsolation/webSecurity 不变。额外安装/调度/升级实机 Gate 不能由此替代。

- [ ] 全仓库无真实 API key
- [ ] Git 历史无泄露密钥，或已清理并 rotate
- [ ] `.env` 未被提交
- [ ] `.env.example` 已提供
- [ ] 私有配置文件未被提交
- [ ] README 包含安装、配置、运行、安全说明
- [ ] 示例配置可运行到合理的错误提示或 dry-run
- [ ] 日志不会打印密钥
- [ ] 个人路径、邮箱、Zotero 私有 ID 已移除或模板化
- [ ] 缓存、运行输出、论文列表等隐私数据未被提交

## 建议发布前复查命令

- 关键字扫描：`rg -n --hidden "api[_-]?key|token|secret|password|authorization|bearer|cookie|session|sk-" .`
- 路径扫描：`rg -n --hidden "/Users/|C:\\Users\\" .`
- 邮箱扫描：`rg -n --hidden "[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}" .`
- Zotero 标识扫描：`rg -n --hidden "library_id|collection_id|zotero.*id" .`

## PaperEcho v2.1 — Reliability Release

状态：开发与本地 release gate 已完成。

### 检索可靠性与来源状态

- RSS 2.0/Atom 使用 `fast-xml-parser` 正式解析 namespace、CDATA 和 entity，并支持 ETag、Last-Modified 与 304。
- PubMed/PMC 支持完整分页、分块详情及 EDAT/CRDT 重叠窗口；OpenAlex 支持 cursor paging 和免费日期重叠获取。
- source state 按 profile/source/canonical query hash 隔离，weekly 与未来 Radar 状态分离；完整分页和 retrieval artifact 原子落盘后才推进水位，部分失败不误推进。
- availability health 与 yield anomaly 独立记录。

### 断点恢复、通知与兼容

- operation ledger 为副作用保存稳定幂等键；`--resume <runId>` 通过原 launcher/Runner 执行 Zotero、shared index 和文件 reconciliation，已验证操作不重复执行。
- 人工修改或 object version 不一致进入 `conflict`；run lease 阻止同一 runId 并发恢复。
- Stage1–4 失败通知独立于 Stage5。receipt 状态为 `pending/accepted/unknown/failed`，使用稳定 dedupe key/Message-ID；accepted 不重发，SMTP 模糊结果按 unknown 保守处理且默认不自动重发。
- 单来源或 LLM 连续两次降级才通知，同一降级周期不重复，恢复只通知一次；系统不会自动停用来源。
- Runner 保持 schema v1 原行为；schema v2 提供可靠性配置，新通知默认关闭，Radar 不会自动启用，也未增加自动迁移工具。

### 已知限制与未包含范围

- 真实 RSS/PubMed/OpenAlex smoke 尚未执行：仓库没有已提交的安全窄查询 acceptance 配置。
- 在线 `npm audit --omit=dev --json` 报告 3 个 production-tree advisory（2 moderate、1 high）。high `brace-expansion` 位于 `exceljs -> archiver/readdir-glob -> minimatch` 传递路径；当前 PaperEcho 入口未发现受影响 glob pattern expansion 的可达触发面。`uuid` advisory 对应的受影响 API 未被当前仅使用 `uuid.v4` 的路径调用。v2.1 接受该已知风险，未升级依赖，也未执行 `npm audit fix`；这些 advisory 未被修复。
- 真实 SMTP、Zotero 写入及其他外部服务副作用未纳入本次 RC 在线验收。
- 本版本不包含每日 Radar、Weekly queue merge、撤稿/勘误/关注声明监测、PDF 下载、全文分析或内容总结。v2.2 性能优化见下节。

## PaperEcho v2.2 — Performance Release

状态：三路径性能优化与本地 release gate 已完成；真实外部服务验收仍保留为已知风险。

### Web 更省 Zotero 请求

- 过去同一条文献涉及多个集合操作时，可能重复读取当前 Zotero 状态。现在会复用一次读取取得的 object version 与集合状态，计算完整集合并集后再安全批量写入，减少重复读取和不必要的 API round-trip。
- 固定 cold benchmark 的总请求从 511 降至 263，减少 48.5%；其中 reads 从 489 降至 248，writes 从 22 降至 15。候选和最终业务结果没有减少。
- object version guard、collection/conflict protection、批量失败降级和既有写后验证语义均保留；请求下降不是通过少处理文献、少执行 guard、跳过分页或放宽副作用验证取得。

### Local 的 upsert 热点更快

- Local 优先使用自己的内存去重索引，并复用一次身份规范化结果，避免 warm run 对共享记录反复线性扫描。upsert cold hotspot 从 5.666 ms 降至 3.425 ms，改善约 39.5%；warm 从 8.553 ms 降至 2.926 ms，改善约 65.8%。
- 以上是热点内部收益，不是整条 Local 路径的提升百分比。整条路径 cold total median 从 31.638 ms 变为 33.827 ms，约有 6.9% 的 benchmark 波动性回退；warm 从 38.092 ms 变为 36.409 ms，约改善 4.4%。明确收益集中在 upsert 热点。

### Desktop、共享热点与自适应并发

- Desktop benchmark 没有发现稳定、可控、值得承担风险单独修改的路径级热点，因此继续沿用已有批量化和共享实现，没有为了凑性能 commit 强行改动。
- 共享热点优化尝试因收益不稳定而撤回；没有找到稳定、可重复、值得单独提交的共享路径级热点，因此没有制造无效优化。
- Source HTTP、LLM 与 Zotero Web API 分别使用独立的有界自适应并发控制。外部服务出现 429、`Retry-After`、`Backoff`、连续失败或明显延迟恶化时会降低并发，恢复后只缓慢增加，并且不超过既有安全上限。
- 已验证控制行为不增加请求、retry 或 429，且不改变业务结果；没有独立 Before/After 证据证明自适应并发本身显著降低整体 wall time，因此本版本只声明新增受控自适应并发能力。

### 安全更新与部署

- 新增独立的 `paperecho-update` Skill，官方来源固定为 `Chip-G0202/PaperEcho`。最新版只按数值语义版本选择最新 stable tag，不跟随 `main`、预发布 tag 或其他仓库，也不自动 downgrade。
- Windows 与 macOS 每次运行都会重新进行有限范围的安装探测；多个可信候选不会自动选择，可用 `--install-dir` 明确指定。check 是默认行为且不写 live，apply 必须显式请求并通过相同 preflight。
- release 自带的 update contract 区分 managed 程序文件与 persistent 用户状态。`.env`、真实 config、source state、ledger、receipt、lease、artifact、输出和工作文件均受保护；`config/` 中只有明确列出的 example/template 可由 updater 管理。
- managed 文件采用 OLD/LOCAL/NEW 三方保护，本地修改、目标新增文件碰撞或被修改的删除目标都会阻塞升级。活动中的 PaperEcho run、resume/lease 或另一个 updater lock 同样阻塞，updater 不结束进程。
- 目标 stable tag 先进入 staging，并校验官方来源、tag/commit、contract、schema 兼容、依赖和最小语法/import smoke。schema 不兼容时不自动迁移；lockfile 不变时不安装依赖，变化时只允许确定性的 `npm ci`。
- live 修改前建立最小、manifest-backed rollback snapshot；关键失败会恢复 managed 文件与受保护的 tracked persistent 文件，并验证旧版本。只有验证成功才报告已恢复，最近只保留 updater 自己拥有的少量 snapshot。
- `paperecho-update` 是发布与部署能力，不属于 Stage1–5 文献工作流，也不改变检索、分级、Zotero、副作用、resume、ledger、receipt、adaptive concurrency 或 benchmark 语义。

### 正确性、已知风险与未包含范围

- cold/warm 三路径的 canonical business output hash 与 normalized side-effect hash 保持一致；LLM 调用量没有增加。比较器排除 runId、时间戳和临时路径等非业务字段，不以文件字节完全相同作为唯一等价标准。
- literature identity、retrieval results、dedupe、A/B/C grading、metadata、Zotero mutation plan、collections、exports、notification decisions、source watermark 与 schema v1/v2 行为保持不变；v2.1 的 operation ledger、`--resume <runId>`、reconciliation、conflict protection、lease 和 notification receipt 继续有效。
- 真实 Zotero、真实 SMTP、真实生产检索来源以及真实网络限流条件下的 adaptive concurrency 尚未执行 production acceptance；本次 release 不使用生产配置补做压测。
- 当前依赖树仍存在 2 moderate、1 high advisory；本版本未处理依赖升级，未执行 `npm audit fix`，这些 advisory 未被修复。
- 本版本不包含每日 Radar、Weekly queue merge、撤稿/勘误/关注声明、PDF 下载、全文分析或内容总结。

## PaperEcho v2.3 — Radar, Integrity, and Retrieval Recall Release

状态：Daily Radar、Weekly 接管、文献完整性监测与多源检索召回增强已完成本地 release gate；真实有副作用的生产验收仍保留为已知风险。

### Daily Radar

- Radar 使用 Asia/Shanghai 每天 15:00 的计划时隙，周末和节假日照常决策；Weekly 到期日由 Weekly 接管，同一天不会再开启独立 Radar 业务运行。
- Daily 与 Weekly 使用隔离的 watermark。Radar 只负责发现、判断和提醒，Zotero write 与 XLSX write 均为 0。
- urgent A 需要可靠 grading。LLM 不可用时不以 rule-only A 触发业务告警，而是进入独立 review backlog；review backlog 与 urgent queue 分开保存和处理。
- 通知按稳定身份和 fingerprint 去重；仅完整性状态变化不会重新触发 Daily Radar 通知。

### Weekly Merge

- Weekly 保持独立 retrieval，并按 canonical literature identity 合并 urgent queue、review backlog 与本轮候选；不会用 Daily 候选替代 Weekly 检索。
- classification fingerprint 的任一语义因素变化或缺失都会重新 grading，旧 Radar A 不能覆盖当前 Weekly 结果。
- queue claim 只表示本轮取得处理权，不等于 consume。只有 Zotero business write 与 operation ledger 均已验证后才消费；重复调度和 crash/resume 不重复创建文献。
- Weekly report 的数据范围只包含 verified business writes，报告身份集合必须与 verified write 身份集合一致。

### Literature Integrity Monitoring

- 只监测 shared index 中具有活动 `presence.zotero` 且至少有 DOI 或 PMID 的记录。Crossref 使用 production REST 的结构化更新关系，PubMed 使用 `CommentsCorrections` 结构化关系；不根据标题、自由文本或 LLM 猜测撤稿。
- relation direction 已按 subject/object 归一化：指向原文的 `updated-by` / PubMed `*In` 才能更新原文状态；notice 自身的 `update-to` / `*Of`、`*For`、`*From` 不会被误判为被撤稿对象。
- Retraction Watch 同 record-id 的矛盾证据 fail-closed；独立 publisher 或 PubMed 证据仍可确认。已确认撤稿默认保持 sticky，不会因空结果、来源故障或后续冲突自动反转；retracted-and-republished 进入人工复核。
- 撤稿处置先使用稳定 item/collection ID 验证加入 `文献池/待删除`，再移除其他 PaperEcho-managed collection ID。用户 collection/tag、Zotero item、note、attachment 与 PDF 均保留；部分移除失败保留 `pending_delete` 并由原 operation ledger/reconcile/resume 继续处理。
- correction 与 expression of concern 只追加状态标签，不覆盖用户标签。证据状态与 mutation application 状态分别记录；本周新增确认、已应用和待继续处理的完整性变化只进入 Weekly summary。
- Bootstrap 有界、可 checkpoint、可恢复且幂等；成功空结果与 provider outage/timeout/parse/partial 明确区分，只有成功检查才推进 `lastCheckedAt`。

### Retrieval Recall Hardening

- 查询先解析为统一 Search Intent IR，保留隐式 AND、布尔嵌套、短语、排除项、概念组、日期、文献类型与领域提示；每个来源再使用自己的语法编译，不把一条原始字符串直接转发给所有数据库。
- OpenAlex 是通用主题主来源，具备查询/URL 长度门禁、确定性分块、零结果探针与仅在 primary zero 后触发的语义救援。Semantic Scholar 使用 bulk search 作为通用补充，并维持独立并发、重试、分页与 incomplete 状态。
- Crossref 只使用高信息量书目锚点处理通用主题低召回，不作为宽泛主检索。PubMed 是生物医学主来源；Europe PMC 仅在生物医学低召回路径补充，生产 Tier 2 中贡献 97 个 canonical unique candidates，因而保留。Unpaywall 不承担 discovery。
- 所有来源汇入同一 canonical dedupe；跨 DOI/PMID 的传递身份可合并，来源 provenance 被保留但不改变 A/B/C grading。单一来源 zero 只触发诊断/救援，不解释为“没有文献”；只有各适用来源均无结果才记录 confirmed multi-source zero。
- 生产 Tier 2 使用 45 组公开脏查询与 13 组 known-hit（5 通用、5 生物医学、3 跨学科；每组 3 个公开 ID）。6 个单来源零结果全部被其他来源救援，confirmed multi-source zero 为 0；union known-hit recall 为 18/39，不低于最佳单一来源的 10/39。
- Tier 2 来源概况：OpenAlex zero rate 9.76%（41/42 成功，0 个 429）；Semantic Scholar zero rate 27.27%（22/42 成功，6 个 429，存在瞬时 5xx）；PubMed zero rate 6.67%（15/15 成功）；Crossref 与 Europe PMC zero rate 均为 0。union unique candidates 为 11,184，单查询最多 3 个请求。
- 在 Tier 2 稳定后执行 120 组确定性变体：200 个请求，healthy query rate 92.5%，单查询最多 2 个请求。持续公开无 key 压力下 OpenAlex 出现 57 个 429，Semantic Scholar 出现 3 个 429及少量 5xx/timeout；适配器保留 Retry-After/backoff、来源隔离和失败不推进状态，但这不等于长期 rate-limit 生产验收。
- 召回门禁证明多源 union 不劣于本组最佳单一来源，并能识别和救援单来源 zero；它不证明数据库覆盖完整，也不承诺绝对无遗漏。

### Updater and Compatibility

- v2.2 的 `paperecho-update` 可按既有 stable-tag/update-contract 路径安全升级到 v2.3。Radar 与 Integrity runtime state 位于 persistent/protected 范围。
- 用户 `.env`、真实 config、source state、shared index、operation ledger、notification receipt 和输出不会被 updater 覆盖；managed 文件冲突、活动任务或 schema 不兼容仍会阻塞升级。
- unified config schema v1 不能静默启用 Radar/Integrity；schema v2 只有显式开启时才启用，缺省保持关闭。

### Production Hardening Invariants

- Windows atomic JSON rename 仅对 `EPERM`、`EACCES`、`EBUSY` 做有限指数退避重试；仍保持临时文件加原子 rename，不退化为直接覆盖。
- operation ledger 的 `verified` 是终态并在 resume 时直接 `skipped_verified`；已证明无需执行的 metadata operation 以 verified no-op evidence 闭合。
- 不确定的 Zotero create 默认 fail closed 并等待 reconciliation；collection membership 在 backend 边界统一为 stable key，大批量 Zotero JavaScript 只经 stdin 传输。
- RSS namespace 合并会去除规范化后相同的文本片段但保留真实不同片段；未翻译或失败时中文标题保持为空，不用英文 fallback 冒充翻译成功。
- Weekly XLSX 只有通过 independent-reader 的 sheet、header、blank cell 与 formula-error 校验后才能 promote；首选 writer 失败时丢弃中间产物，并从 pristine source 进入既有 fallback chain。

### 已验证边界

- 已验证：Phase A/B/C fixture 与定向测试；Phase D source-specific compiler、共享 dedupe、来源健康诊断、45 组公开脏查询与 120 组确定性变体；Radar no-Zotero-write/no-XLSX；Weekly takeover、verified-before-consume、代表性 crash/resume 与重复创建防护；Crossref production REST 只读解析；PubMed production EFetch 只读解析；Retraction Watch 冲突保护；updater v2.2→v2.3 fixture；配置 v1/v2 兼容。
- Crossref/PubMed production acceptance 仅验证公开接口的真实结构化响应可被 parser 正确归一化，没有执行 Zotero mutation，也不等同于生产写入验收。
- 未验证：真实 Zotero write、真实 SMTP、真实 LLM Radar、长期实际 OS scheduler、真实长期 rate-limit 环境。Phase D 公开源只读验收也不构成“生产环境已全面验证”或“检索绝对无遗漏”。
- 本版本不包含 PDF 下载、全文阅读或内容总结。
# Historical feedback enrichment safeguards

- Preserve every historical feedback row. Deduplicate remote lookup work with the shared title normalization and run-scoped query/detail caches; never persist a remote-title cache as identity authority.
- Use verified adapter capabilities only. Without a safe library enumeration contract or explicit concurrency evidence, use serial deduplicated searches. Partial local coverage never proves a remote miss; ambiguous/capped search results require review.
- Resolve stable keys and shared-index identity evidence before title searches; deduplicate normalized query variants before dispatch. Only reliable zero-match responses may trigger another variant. Read details only for missing correction evidence and cache exact successful aliases within the run.
- Validated CLI enrichment reads use a dedicated maximum of two workers (`PAPERECHO_FEEDBACK_READ_CONCURRENCY`, clamped to 1–2); other backends stay serial. Require isolated process/retry/cancellation fixtures and a successful read-only Production parity probe before acceptance. Record search, detail, retry and alias-cache counters separately.
- `PAPERECHO_FEEDBACK_ENRICHMENT_TIMEOUT_MS` is a run-scoped optional positive millisecond override (default 30 minutes). It is independent of the CLI request timeout. Phase start, periodic progress, and completion/failure are recorded atomically in timing and feedback progress artifacts.
- Timeout, interruption, or incomplete enrichment must prevent collection discovery/application and downstream writeback preparation. Only a completed enrichment may build a consumable correction plan; verify zero correction mutations with timeout fixtures.
- `PAPERECHO_RUNNER_WATCHDOG_TIMEOUT_MS` optionally bounds the production child (default at least 2 hours and four times the enrichment budget; explicit values must exceed that budget). Runner requests cooperative cancellation, then terminates only its owned child tree after a bounded grace period. Never kill processes by executable name.
- SIGINT/SIGTERM propagate through launcher/Runner to production. Interrupted/timed-out runs must exit nonzero, retain last-phase evidence, and never report verified completion. Existing verified side effects remain ledger facts and are not automatically rolled back.
- Run-group and ledger summaries must preserve terminal workflow failure priority. An empty ledger records zero operations and cannot establish workflow completion; reconciliation must not turn a timed-out workflow into success.
- Release acceptance requires focused cancellation/cache fixtures, full development regression, and one controlled production run. A timed-out production run is a safe failure, not release acceptance; do not automatically rerun or move the release tag.

## v3.0 许可及对应源码

- 源码、macOS DMG、Windows NSIS EXE 和 DSH 完整插件都要核对项目 GNU AGPL v3 正文及 `AGPL-3.0-or-later` 声明、历史 MIT 声明、第三方声明及对应源码说明。四项公开 Skills 通过同一版本的源码分发。
- 将每个包的 Git commit、版本及 SHA256 与公开的不可变源码归档核对。归档包含原始前端与后端源码、锁文件、必要构建和安装脚本、接口定义及适用第三方源码。检查软件更新页的对应源码链接可达，或由下游设置适用于自身修改的源码入口。
- 实际检查 npm 随包许可证、Electron/Chromium/Node 声明、Windows PowerShell notices 和真实 DSH 宿主条款。依赖、资源或贡献授权尚未核实的事项须在公开分发前处理。合规验收使用包内的实际文件，不能只检查 package.json。
- 版本冻结与正式产物另按 Stage 8B/8C 执行。实机升级覆盖 v2.6、源码、DMG 原位替换、NSIS 原位升级、DSH 单装与升级、多入口共用 Core。使用隔离历史副本验证数据与凭据引用保全、中断恢复和回滚。

## v3.0.0 发行清单

本表是 v3.0.0 的产物清单及 Stage 8C 构建入口。已提交的根 `package.json` 是产品版本权威。Stage 8B 只冻结源码，正式产物的完整提交号、文件名、字节数、SHA256 和构建清单由 Stage 8C 实际回填。

| 产物 | 构建入口 | 资源、目标与安装 |
| --- | --- | --- |
| macOS DMG | 以 Mac 为构建管理端，在冻结提交安装两清单的锁定依赖后执行 `npm run package:dmg --prefix desktop/electron` | Apple Silicon arm64，Electron 及内置 Node，`com.electron.paperecho`，Core 与许可证置于 Resources。沿用 ad hoc 签名。核对 SHA256 后拖入 Applications。升级及回滚使用独立备份。 |
| Windows 安装型 EXE | 从 Mac 管理现有 `.github/workflows/windows-setup-manual.yml`。该任务在 Windows x64 runner 上使用 PowerShell 7，运行 `npm run package:setup:win --prefix desktop/electron`。 | 用户级 NSIS、Windows x64、`com.electron.paperecho`，含 Electron/Node 与 PowerShell 7。安装路径可选，工作区独立于程序目录。由用户 Windows PC 做实际安装、原位升级、卸载与数据保全验收。 |
| DSH 完整应用插件 | 候选包用 `node integrations/dsh-paperecho/pack.mjs <新输出目录> --application --candidate=<冻结提交完整 SHA>`。正式插件构建使用 `--application --release`，要求当前提交带 `dsh-v<插件版本>` 标签。仅更新适配层时可从已核验 TGZ 提取 `core.payload.gz`，以 `--core-payload=<文件>` 复用，打包器核对所有非构建元数据条目并保留原 Core 字节及真实身份。 | 插件版本由适配层 package.json 管理，Core 版本独立。归档包括完整 Core、工作台、依赖和许可。通过宿主管理器本地安装，活动 Core 切换仍受现有门禁保护。宿主范围和兼容性说明见[插件文档](../integrations/dsh-paperecho/README.md)。 |
| 对应源码及公开 Skills | 使用下列源码归档命令。四项公开 Skills、CLI、Schema 6 模板、锁文件及构建安装脚本随源码提供。 | 核验归档与实际构建同提交，附第三方声明及适用第三方源码。轻量双击入口按 [ICON-ENTRY](../desktop/browser-workbench/ICON-ENTRY.md) 从冻结源码生成；它使用已有 Core，单独交付时需保留启动与停止文件。 |

先核对工作树干净、准备构建依赖及冻结提交。正式 GitHub Release 的附件要公开提供对应源码，附已生成的校验和。归档的 Git commit 不从可变分支名推断。

```sh
commit=$(git rev-parse HEAD)
git archive --format=tar.gz --prefix=PaperEcho-3.0.0/ \
  --output=PaperEcho-3.0.0-source.tar.gz "$commit"
shasum -a 256 PaperEcho-3.0.0-source.tar.gz
```

源码归档前检查跟踪路径与敏感内容边界。发布时核对对应源码覆盖 Electron、Node、PowerShell 等再分发组件适用的许可与源码义务，保留原 notices。官方 DSH 源码和已核验宿主元数据标明 MIT，PaperEcho 的安装包独立分发。目标宿主二进制附带条款、第三方资源和最终包内声明须另验。将 [CHANGELOG 的 v3.0.0 条目](../CHANGELOG.md#300) 用于 GitHub Release，发布时将其中升级指南链接指向实际发行提交。

Stage 8D 沿用[升级与实机验收](upgrade-acceptance.md)。至少验证 macOS/Windows 实际安装、v2.6 备份及原工作区迁移、原生 DSH 评级和重启读回、多入口同一 Core。Zotero、付费 AI、Semantic Scholar 及通知按授权和测试账户安排。Semantic Scholar 匿名 429 的既有记录继续有效。
