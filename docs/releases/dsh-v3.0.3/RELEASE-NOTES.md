## 中文

- 插件显示名称统一为 **PaperEcho**，包名为 `@paperecho/dsh-paperecho`。
- 从 3.0.2 升级时，在同一个 DSH profile 先移除旧包，再安装并启用新版 TGZ。保留 profile 的配置和 PaperEcho 工作区，已有 Agent 只读授权会随配置保留。需要回退时，先移除新版，再安装 3.0.2。
- 已在 DSH 0.3.0-rc.2 的隔离 profile 验证升级、回退、工作台和只读查询。内嵌 Core 仍是 3.0.0，与 3.0.2 随包 Core 相同。最低 DSH 要求仍为 0.2.2-rc.5。

## English

- The plugin is displayed as **PaperEcho**. Its package name is now `@paperecho/dsh-paperecho`.
- To upgrade from 3.0.2, remove the old package, then install and enable the new TGZ in the same DSH profile. Keep the profile settings and PaperEcho workspace to retain your existing Agent read access. To roll back, remove the new package before reinstalling 3.0.2.
- Upgrade, rollback, workbench access, and read-only queries were verified in an isolated profile on DSH 0.3.0-rc.2. The bundled Core remains the same 3.0.0 build shipped with plugin 3.0.2. The minimum DSH version is still 0.2.2-rc.5.
