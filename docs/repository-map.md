# Repository map

从问题找 owner，不按文件数量拆目录。精确执行边界见 [AGENTS.md](../AGENTS.md)，详细调用面见 [脚本清单](script-inventory.md)。

| 类别 | 位置 | 职责与边界 |
|---|---|---|
| A 用户入口 | 根双击入口、`desktop/browser-workbench/start.mjs`、`workflow/tools/runner/cli.mjs` | 独立工作台启动器与统一 CLI；已安装桌面版从 `desktop/electron/main.mjs` 启动 |
| B 核心 workflow | `workflow/tools/runner/`、`stage0/`–`stage5/`、`local/` | 固定路径、预检、编排及各 Stage owner；不是 Web UI |
| B 跨阶段能力 | `workflow/tools/lib/`、`integrity/`、`notification/` | 共享 primitive 与明确领域 owner；`lib` 不是任意 helper 收纳处 |
| C 应用/Web | `lib/control_*`、`workflow/tools/web/` | Application Services 管理业务；HTTP/static 只调用 services |
| D 兼容 | `lib/review_workbook_reader.mjs`、`lib/control_legacy_feedback_adapter.mjs`、Stage1 DOCX adapters | 历史 XLSX 和 DOCX 解析；现行工作台和 Runner 使用正式状态 |
| E 配置 | `config/`、根 `.env.example` | [Config map](../config/README.md)；secret 不进入 JSON |
| F 测试 | `workflow/tests/`、`tests/` | 前者为正式 test gate；后者含被导入的 UI/launcher 测试及独立 benchmark/helpers |
| G 文档 | `docs/` | [Current / Compatibility / Historical 索引](README.md) |
| H 构建/支持 | `desktop/electron/installer-win.mjs`、`desktop/electron/package-win.mjs`、`workflow/tools/maintenance/` | Windows 构建与维护；macOS 入口为 `desktop/electron/package-mac-dmg.mjs`，DSH 入口为 `integrations/dsh-paperecho/pack.mjs` |
| I Skills | `skills/` | 四项公开入口为 Desktop、Web、Local 和 Update |

根目录保留启动入口、package metadata 和仓库级配置；不存放新的开发临时脚本。运行数据不是源码目录，测试写入只用隔离 fixture/temp，禁止拿真实 output/runtime 做试验。

## 问题定位与测试

以下 source 均相对 `workflow/tools/`，test 均相对 `workflow/tests/`（显式标出的根 `tests/` 除外）。

| 问题 | 先看 owner | 定向测试 |
|---|---|---|
| runtime/config 路径 | `runner/config_loader.mjs`、`lib/runtime_config.mjs` | `runner_config.test.mjs`、`control_runtime_roots.test.mjs` |
| 规则、语义及自动评级 | `stage1/semantic_grade_synthesis.mjs`、`stage1/rule_classifier.mjs` | `semantic_grading.test.mjs`、根 `tests/helpers/research_rating_contract.test.mjs` |
| 论文反馈/配置保存/凭据 | `lib/control_application_services.mjs` 组合的 services | `control_services.test.mjs`、`control_credentials.test.mjs` |
| 偏好学习/自然语言评价 | `lib/preference_learning_support.mjs`、`stage1/manual_standard_evaluation.mjs` | `preference_refinement.test.mjs`、`control_services.test.mjs` |
| pending 决策 | `lib/control_rule_suggestion_service.mjs`、`lib/unified_pending_rule_suggestions.mjs` | `unified_pending_rule_suggestions.test.mjs`、`control_http.test.mjs` |
| XLSX/DOCX 兼容 | workbook reader、legacy feedback adapter、`stage1/screening_standards_docx.mjs` | `control_services.test.mjs`、`screening_standards_parser.test.mjs` |
| 页面/HTTP | `web/static/`、`web/server.mjs` | `control_ui.test.mjs`、`control_http.test.mjs` |
| 双击启动 | `web/launcher.mjs` 持有服务生命周期 | 根 `tests/control_launcher.test.mjs` |
| 检索/来源 | `stage1/retrieval_step.mjs`、`lib/retrieval_http.mjs`、`stage1/source_state.mjs` | `retrieval_orchestration.test.mjs`、`retrieval_sources.test.mjs`、`source_state.test.mjs` |
| 人工评级同步 | `lib/zotero_rating_sync.mjs`、`lib/zotero_rating_binding.mjs` | 根 `tests/helpers/zotero_rating_sync.test.mjs` |
| 软件更新 | `web/update_check.mjs`、`web/static/app.js` | `update_check.test.mjs`、`control_ui.test.mjs` |
| 活动 Core 与 DSH | `lib/active_core.mjs`、`lib/core_binding_service.mjs`、根 `integrations/dsh-paperecho/application.js` | `active_core.test.mjs`、根 `tests/helpers/dsh_workbench_lifecycle.test.mjs` |
| Zotero 写回 | `stage2/writeback_execution.mjs`、`lib/zotero_backend_client.mjs` | `writeback_to_zotero.test.mjs`、`zotero_backend_contract.test.mjs` |
| Integrity | `integrity/`、`stage2/integrity_mutation_step.mjs` | `integrity_monitoring.test.mjs`、`integrity_mutation_recovery.test.mjs` |
| Stage5 邮件/幂等 | `stage5/`、`notification/delivery.mjs` | `stage5_integration.test.mjs`、`notification_receipt.test.mjs` |

`control_http.test.mjs` 导入根 `tests/control_launcher.test.mjs`；`control_ui.test.mjs` 导入根 `tests/control_review_workspace.test.mjs`，两者都在正式 gate 内。Benchmark 不等同于普通单元测试，不应因为整理目录而自动执行。

LLM feature 测试必须覆盖最终 provider request assembly；业务 input 参与 cache hash 不代表它已进入模型请求。`literature_overview.test.mjs` 同时保留 orchestration mock 与最终 HTTP messages regression。

定向示例：`node --test workflow/tests/control_ui.test.mjs workflow/tests/control_http.test.mjs`。语法检查为 `npm run check`；`npm test` 运行 `workflow/tests/*.test.mjs` 和 Runner 回执测试。`npm run verify` 在该范围前加语法检查。原生、打包和实机的独立入口见[验证参考](architecture/validation.md)。纯文档调整检查本地链接与语法 gate 即可，不必重复全量回归。
