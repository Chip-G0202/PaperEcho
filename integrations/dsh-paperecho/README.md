# PaperEcho for DeepSeek Harness

这是可选的 DSH Host 插件。它提供一个只读工具 `paperecho_inspect`，复用 PaperEcho 工作台。插件使用带签名只读握手的 PaperEcho Core，桥接协议为 1。Core 版本号本身不能证明握手可用。

| action | 返回 |
| --- | --- |
| `availability` | 服务是否就绪、桥接协议、已验证的工作区身份及 Core/API 构建指纹 |
| `status` | 最新任务状态及是否存在任务 |
| `summary` | 已有报告中的检索、创建、更新、去重、反馈、翻译及等级计数，缺失值为 `null` |

工具参数示例为 `{"action":"summary"}`。插件启动时不发起请求。未经明确授权的调用也不发起请求。工具输出不包含论文内容、报告、路径、原始任务 ID、凭据或会话信息。论文数量本身可能敏感，请只对信任的 DSH profile 授权。Agent 工具不运行科研任务、启动或停止工作台、修改配置、写 Zotero 或发送通知。

## 宿主兼容性

`engines.dsh` 为 `>=0.2.2-rc.5`。DSH 的范围检查包含预发行版本。该声明只规定最低宿主版本，较新的 RC、Beta 和正式版均可通过安装时的版本检查。原生验收覆盖 macOS 上的 0.3.0-rc.1，0.2.2-rc.5 已通过宿主判定和接口回归。其他版本可尝试安装，运行兼容性仍待验证。0.2.2-rc.5 的浏览器共用 Peer，0.3.0-rc.1 改由认证 provider 创建 Peer。插件仍要求宿主准入，并在 provider 模式下验证浏览器凭据对应同一个 owner Peer。仅有 API 凭据仍无法打开工作台。目录选择器缺失时保留已有工作区入口。

宿主升级时先核对接口和安全契约，仅在实际需要时调整版本范围。

## 安装 / Install

在 DSH 插件管理器中安装 [已发布的 PaperEcho 插件](https://github.com/Chip-G0202/PaperEcho/releases/download/dsh-v3.0.3/paperecho-dsh-paperecho-3.0.3.tgz)，然后点击 DSH 侧栏的 **PaperEcho**。

Install the [published PaperEcho plugin](https://github.com/Chip-G0202/PaperEcho/releases/download/dsh-v3.0.3/paperecho-dsh-paperecho-3.0.3.tgz) in DSH, then select **PaperEcho** in the sidebar.

PaperEcho 会优先使用已选的工作区或唯一可信 Core 登记。macOS 上也可从已有源码工作台或 Hermes 定时任务发现旧项目。首次连接可能需要确认项目，此后重装插件依然会识别原项目。存在多个候选时，请选择实际使用的项目。原有程序、配置和文献保留在原目录。

On macOS, the plugin can also discover source-based projects through an existing browser workbench or a Hermes scheduled job. Confirm the project if prompted. The selection survives plugin reinstallation.

## 从 3.0.2 升级 / Upgrading from 3.0.2

3.0.3 的包名是 `@paperecho/dsh-paperecho`。请在原 DSH profile 中退出 PaperEcho 后，通过插件管理器移除旧 `@paperecho/dsh-cordis`，再安装并启用新版 TGZ。保留 profile 的 `cordis.patch.yml` 和 PaperEcho 工作区。原配置节点 `paperecho-readonly` 保持有效，已有的 Agent 只读授权随配置保留。如需回退，先移除新版，再安装原版 TGZ。

In the same DSH profile, close PaperEcho, remove `@paperecho/dsh-cordis` through the plugin manager, then install and enable the new `@paperecho/dsh-paperecho` TGZ. Keep your profile’s `cordis.patch.yml` and PaperEcho workspace. The existing `paperecho-readonly` settings entry and any Agent read grant are retained. To roll back, remove the new package before reinstalling the 3.0.2 TGZ.

## 可选的 Agent 只读访问 / Optional Agent read access

普通工作台不需要授予 Agent 权限。需要查询任务状态和报告计数时，只在受信任的 DSH profile 中开启 PaperEcho 的只读授权。打开工作台后，插件可从现有本机服务登记获取连接身份。独立只读桥接包仍使用显式身份配置。

The workbench works separately from Agent authorization. Enable PaperEcho read access only in a trusted DSH profile. The full application resolves the owner of an opened workbench. The standalone bridge still uses explicit identity settings.

## 高级诊断与恢复

- 独立只读桥接可用 `paperecho status --dsh-identity` 获取可信的 `endpoint`、`workspace` 和 `publicKey`，并在 DSH 配置中明确授权。工具仅使用有签名的固定回环 GET 接口。
- 原源码工作台必须空闲才能受控接入。首次确认后，插件会核对签名、进程和租约，再以原源码启动工作台。活动任务或无法验证的服务会阻止交接。支持配对的独立浏览器入口继续支持一次性配对。
- 对路径变化、恢复、迁移或 Core 切换，按界面显示的门禁操作。Windows 路径及权限验证依赖 PowerShell 7 和 NTFS。Windows 实机兼容性待验证。

## 开发构建

`node integrations/dsh-paperecho/pack.mjs <输出目录> --application` 生成带工作台及 Core 的开发包。省略 `--application` 可生成独立只读桥接包。正式包用 `--application --release` 构建，要求干净源码及与插件版本对应的 `dsh-v<版本>` 标签。构建输出记录插件版本、Core 身份、源码提交和 SHA256。

## 许可与对应源码

PaperEcho 自有插件代码、内嵌 Core 和工作台资源自 v3.0 起采用 GNU AGPL v3 或自由软件基金会发布的任何后续版本（AGPL-3.0-or-later）。候选及正式包附带 `LICENSE`、`SOURCE.md` 和第三方声明。使用 `build-identity.json` 的完整源码提交确认对应版本。宿主由 DeepSeek 另行提供，遵循其原有许可及发行条款。
