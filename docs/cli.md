# PaperEcho CLI

在已配置的 PaperEcho 源码目录使用 Node.js 24 或 26，执行 `node workflow/tools/runner/cli.mjs <命令>`。安装版可通过原生可执行文件的 `--headless <命令>` 调用同一个 CLI，使用该安装的工作区定位。多个工作区须明确选择配置与数据根，并使用同一系统用户。

| 命令 | 作用 |
| --- | --- |
| `check --mode <desktop\|web\|local> --config <绝对路径>` | 执行当前工作区的配置预检。 |
| `run --mode <desktop\|web\|local> --config <绝对路径>` | 预检通过后运行所选模式。 |
| `resume <runId> --mode <desktop\|web\|local> --config <绝对路径>` | 由 Runner 检查并恢复原工作区、原模式下的运行。 |
| `doctor [--config <绝对路径>]` | 读取工作区诊断。 |
| `status [--user-data-root <绝对路径>]` | 查询同一工作区已就绪的本机服务。 |
| `workbench [--no-open\|--stop] [--user-data-root <绝对路径>]` | 启动或复用服务，默认打开系统浏览器。关闭 CLI 后服务独立运行。停止只适用于这一启动方式持有的服务。 |
| `backup <绝对路径>` | 创建加密备份。通过无回显终端输入密码。 |
| `migrate <加密备份路径>` | 认证备份，输出历史格式及 owner 摘要。macOS 可用 `--archive-to <绝对路径>` 导入隔离历史副本，再次调用核验同一快照。 |
| `version` | 输出软件包版本。 |

生产调用应显式指定 `--mode`。配置模式与命令冲突时立即停止。Local 不使用 Zotero。只有用户明确授权运行时才执行 `run` 或恢复。配置及凭据更新后重新预检。在聊天、命令行参数或普通 JSON 中避免提供密钥值。

## 结果和退出码

标准输出可能同时包含人读日志及 JSON 行。读取 `type: "preflight"` 的 `canRun` 判断预检。读取 `type: "result", schemaVersion: 1`、原生退出码、`ok`、`runId` 和阶段结果核验该次运行。部分交付、跳过及调度去重分别报告。错误发生在启动前时可能没有最终运行结果。Runner 退出码为 0 已接受结果、2 配置、3 输入、4 依赖、5 流程、6 验收、7 中断。Doctor 单独使用 0 PASS/WARN、2 FAIL、3 UNKNOWN。工作台返回 `type: "workbench"`，仅 `status: "ready"` 的状态查询提供已核验地址。远程环境的 localhost 地址只能在对应主机访问。

## 历史调用替换

| 原命令 | 当前命令 |
| --- | --- |
| `node skills/paperecho-zotero-desktop/scripts/run.mjs --check` | `node workflow/tools/runner/cli.mjs check --mode desktop` |
| `node skills/paperecho-zotero-web/scripts/run.mjs --run` | `node workflow/tools/runner/cli.mjs run --mode web` |
| `node skills/paperecho-local/scripts/run.mjs --run --resume <runId>` | `node workflow/tools/runner/cli.mjs resume <runId> --mode local` |
| `node workflow/tools/runner/main.mjs --doctor` | `node workflow/tools/runner/cli.mjs doctor` |

保留原显式配置路径和适用参数。变更既有 Agent 调度前由其所有者确认调用环境及模式。独立桌面应用、图标入口及前台工作台保持各自的启动和停止规则。

## 历史备份导入边界

`migrate` 当前支持认证现有 `.pebackup` 格式。macOS 的归档目标须为当前用户控制、无链接且有权限的私有数据位置，源备份、程序目录和运行目录与目标保持分离。迁移专用锁、暂存与回执在目标侧。中断后使用同一份备份重试，保留未完成副本。完整副本逐文件读回，工作流入口识别归档回执并阻止启动。外部凭据需另行配置。

归档保留旧格式和原始数据，是后续业务转换的输入。源工作区继续负责现有业务。更换安装程序、转换有效评级与同步状态、切换、回滚均需要各自的验证。


正常运行使用 Schema 6 配置。需要迁移时，参照[升级验收](upgrade-acceptance.md)。一次性 Local 文献导入仍可使用 `run --mode local --input <file-or-dir> --output-root <path>` 和内置默认值。旧 `--feedback` 与 `local.feedback` 仅作为历史迁移输入识别，日常人工评级在工作台完成。

## Agent Skills 与活动核心

已确认的活动核心优先于其他源码副本。源码模式使用选定核心的统一 CLI。仅安装桌面应用时，可以通过应用的 `--headless` 入口运行相同的 `check`、`run` 和 `resume` 子命令，仍须使用对应 Skill 的固定模式。共享启动器在已绑定的安装布局中使用内置 Headless 和运行时，Agent 目录无需复制核心。

例如在 Windows PowerShell 7 中执行 `& 'D:\PaperEcho\PaperEcho.exe' --headless check --mode web`，或在 macOS 执行 `/Applications/PaperEcho.app/Contents/MacOS/PaperEcho --headless check --mode web`。替换示例程序位置为已核验的入口。运行前核对预检报告中的模式与工作区。安装版已有默认工作区时不必另传配置路径。

Windows 活动核心维护使用 `core inspect --candidate <程序绝对目录>` 或 `core inspect --installed`。核对 `approvedBuild` 后，在显式选定的工作区执行 `core bind <approvedBuild> --candidate <程序绝对目录> --confirm-quiescent` 或 `core switch <approvedBuild> <当前修订> --candidate <程序绝对目录> --confirm-quiescent`。参照[交接与回滚验收](upgrade-acceptance.md#installed-工作区的活动核心交接)。

更新 Skill 从包含统一维护模块的源码入口检查并应用源码更新。单独复制的 Skill 可定位安装版并引导用户使用应用内更新检查。源码更新要求暂停不受当前维护租约保护的旧版程序和自定义调度。检测到不兼容的持久化契约时，按升级文档先验证数据迁移。
