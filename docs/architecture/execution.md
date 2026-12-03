# 三模式执行契约

Agent 使用所属模式的 [正式 CLI](../cli.md)。CLI 将明确选择的模式固定后提交给共享 Runner，由 Runner 负责预检、唯一生产入口及本次 runId 的产物验证。Desktop 使用 Zotero CLI bridge，Web 使用 Zotero Web API，Local 使用本地输入和导出。任何一条路径失败都保留原模式。Radar 属显式运行 profile，沿用各模式适用的边界。

配置优先级、工作区定位及新用户 Schema 6 模板见[配置指南](../configuration.md)。用户填写的配置仅写入所选工作区，通过 SecretService 或外部环境配置凭据。再次运行前重新读取配置。预检只验证本地配置、路径、依赖和能力要求。报告凭据配置状态，避免输出值。

以同一次调用的原生退出码和 JSON 结果验证业务结果。仅检查该 runId 的清单、文献和报告。任务锁控制并发，成功的历史运行无需重做。根据可信恢复记录重试，保持通知与库操作的幂等保护。

工作台由当前设备持有，Runner 退出不关闭工作台。远程 Agent 只能报告其实际设备的 loopback 地址。图标及前台启动方式见[浏览器工作台说明](../../desktop/browser-workbench/ICON-ENTRY.md)。
