---
name: paperecho-zotero-desktop
description: 检查配置、运行或恢复 PaperEcho 的 Zotero Desktop 路径。固定使用 desktop 模式。
license: AGPL-3.0-or-later
---

# PaperEcho · Zotero Desktop

需要本机 Zotero 和有效的 Desktop bridge。使用所选库，失败后仍保持 Desktop。

选择用户确认的活动核心。在其 PaperEcho 源码根运行以下命令，给配置文件传入其绝对路径：

```sh
node workflow/tools/runner/cli.mjs check --mode desktop --config <配置文件>
node workflow/tools/runner/cli.mjs run --mode desktop --config <配置文件>
node workflow/tools/runner/cli.mjs resume <runId> --mode desktop --config <配置文件>
```

- 仅明确的生产意图授权 `run` 或 `resume`。配置检查用 `check`。解释、代码审查和开发请求不运行科研任务。
- 正常运行使用 Schema 6。遇到旧配置或反馈迁移提示，按仓库升级文档处理。配置指向不同模式时停止。继续任务前从同一工作区重新读取当前配置、运行预检。
- 预检阻断时报告缺项。凭据通过工作台或本地安全环境配置，聊天中只说明需要哪个凭据。
- 以退出码、本次 `runId` 和版本化 `type: "result"` 判断完成。部分成功如实报告。
- 用户需要打开工作台时，通过同一工作区的 `workbench` 入口启动。状态查询使用 `status`。

共享命令、退出码与旧入口映射见 PaperEcho 源码根的 `docs/cli.md`。单独安装此 Skill 也只需定位用户选定的 PaperEcho 程序或源码，无需安装另一项 Skill。只有安装版时，从已经核验的 `PaperEcho.exe`（Windows PowerShell 7）或 `PaperEcho.app/Contents/MacOS/PaperEcho`（macOS）执行 `--headless check --mode desktop`。预检通过且用户已授权时，可从同一个入口执行 `--headless run --mode desktop` 或 `--headless resume <runId> --mode desktop`。沿用该工作区的正式定位及固定模式，独立复制的 Skill 无需附带源码。
