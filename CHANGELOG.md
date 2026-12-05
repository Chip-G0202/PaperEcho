# PaperEcho 发行记录 · Changelog

## 3.0.0

本条目是 v3.0.0 的中英文发行说明。正式附件以 GitHub Releases 为准。

### 中文

- **八类文献来源。** 支持 RSS、PubMed、PMC、OpenAlex、Crossref、Europe PMC、arXiv 和 Semantic Scholar。统一规范化来源身份，按可靠标识去重。已配置期刊名优先，RSS 可在缺失期刊名时显示已可靠匹配的订阅名称。
- **基于科研相关性的 ABCD 评级。** 工作台展示规则、语义及自动评级。证据不足或需要人工判断时保留真实待定状态。按统一顺序逐篇审阅，保存成功后进入下一篇；一次撤销清除当前人工决定并恢复适用的系统状态。
- **反馈学习和规则建议。** 学习最新有效人工评级，区分独立支持文献、反例和修订。建议提供可查看依据，采纳、修改后采纳和拒绝均由用户决定。
- **Zotero 同步。** Desktop 和 Web 对符合条件的变更异步同步，保存评级无需等待外部写入。“同步至 Zotero”可重试跨分页积压，使用现有身份和复核机制，且仅调整受管理分类。
- **工作台体验。** 单卡片反馈、键盘评级和可展开帮助，统一配置、运行日志、诊断及手动版本检查。轻量浏览器入口可以启动或复用本机工作台。
- **DSH 完整应用插件。** 通过宿主管理器装包后，从侧栏进入完整工作台。捆绑的 Core 可自动部署并复用已选工作区。Agent 查询使用独立的只读授权。
- **统一部署与升级。** 源码、桌面、浏览器和 DSH 在选定工作区使用同一活动 Core，切换受活动任务租约保护。跨主版本使用独立备份和迁移；Schema 6、历史人工反馈和有效凭据引用通过受控路径保留。迁移及回滚说明见[升级指南](docs/upgrade-acceptance.md)。
- **性能与可靠性。** 服务端分页和单次索引降低大列表加载成本，同批次逐篇评级复用已加载数据。来源部分失败及中断保留可验证的进度。未确认的旧外部写入由恢复门禁拦截。
- **开源许可。** 自 v3.0.0 起采用 AGPL-3.0-or-later，历史 MIT 版本保留原授权。软件继续免费开源，人工付费配置与技术支持继续提供。

### English

- **Eight sources.** Discover papers through RSS, PubMed, PMC, OpenAlex, Crossref, Europe PMC, arXiv and Semantic Scholar. Normalize and deduplicate reliable identifiers. RSS cards use the configured feed name when the publication title is missing and the feed matches reliably.
- **ABCD research relevance.** See rule, semantic and automatic ratings. Review undecided papers one at a time, rate with the keyboard or mouse, and advance after saving. Undo clears the current manual rating and restores the applicable automatic or review state.
- **Feedback learning and rule review.** Learning uses the latest valid human feedback. Suggestions expose supporting evidence, exceptions and counterexamples for approval, revision or rejection.
- **Zotero synchronization.** Eligible manual decisions synchronize asynchronously to managed collections. A single batch action retries pending work across pages, with the existing identity checks and write verification.
- **A shared workbench.** Electron, the local browser and DSH share setup, configuration, ratings, reports, diagnostics and manual update checking. Browser launchers can start or reuse the local service.
- **Full DSH app plugin.** Install through the host manager and open the complete workbench from the sidebar. The bundled Core can deploy automatically or reuse a selected workspace. Agent read access requires separate authorization.
- **Deployment and upgrade.** A workspace shares one active Core across entrypoints, with a lease protecting active runs during a switch. Use an independent backup and migration for a major upgrade. Follow the [upgrade and rollback guide](docs/upgrade-acceptance.md) for Schema 6, historical feedback and credential references.
- **Performance and recovery.** Server pagination, indexed lookups and batch reuse reduce list work. Recoverable progress survives partial failures. A recovery gate protects against replaying uncertain historical writes.
- **License.** AGPL-3.0-or-later applies from v3.0.0. Prior MIT releases retain their original terms. The software remains free and open source, with optional paid setup and support.

## 历史版本 · Prior releases

历史版本及其原始说明见 [GitHub Releases](https://github.com/Chip-G0202/PaperEcho/releases)。
