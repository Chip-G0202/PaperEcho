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

## 安装与授权

1. 退出要安装插件的 DSH 实例。使用官方 CLI 安装已核验的本地 npm 候选包，将 `desktop` 替换成实际 profile 名称。
   ```sh
   "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "/absolute/path/to/paperecho-dsh-cordis-<version>.tgz" --offline --ignore-scripts
   ```
2. 启动要授权的 PaperEcho 工作区。在同一 PaperEcho 入口所使用的 CLI 环境中运行 `paperecho status --dsh-identity`。源码环境可用 `node workflow/tools/runner/cli.mjs status --dsh-identity`。如工作台使用显式数据根，追加 `--user-data-root /absolute/workspace`。从就绪结果的 `dsh` 对象复制 `endpoint`、`workspace` 和 `publicKey`，并通过 DSH 的配置编辑器设置 `paperecho-readonly`。只有确需开放的 profile 才将 `allowReadAccess` 改为 `true`。
3. 重新加载或启动该 profile。调用 `paperecho_inspect` 的 `availability`，再按需查询任务状态或报告计数。撤销授权时将 `allowReadAccess` 改为 `false` 并重新加载。也可以直接停用组件 `paperecho-readonly`。

DSH 管理端支持按 bundle 或组件停启。终端卸载使用 `dsh plugin --profile desktop remove @paperecho/dsh-cordis`，然后重启仍在使用旧 bundle 的 Host。停用会取消插件的查询并注销工具，PaperEcho 工作台继续独立运行。

## 连接及恢复

- 仅接受 `http://127.0.0.1:<port>`。请求不限于默认 8765，也不会扫描其他端口或跟随重定向。端口变更后从可信的 PaperEcho CLI 再获取连接信息。
- 每次查询重新核对已授权公钥、工作区、协议、构建和会话。一次查询固定发出最多三个 GET，统一超时，最多四个并发查询。会话 cookie 仅用于本次查询的签名只读接口，无写入权限。
- 同一工作区重启或切换至支持协议 1 的新 Core 后，工具重新握手。如果服务在查询中切换，重试即可。若更换工作区或丢失本机签名缓存，须再次从可信的 CLI 获取身份并授权。请勿从收到的随机 HTTP 响应复制公钥。
- 工作台未启动时先启动相应工作区。若 CLI 就绪结果缺少 `dsh`，请确认 Core 支持本功能及缓存权限正常。恢复模式保持原有安全门禁，插件不绕过该门禁。

只读桥接包仅使用 DSH Host 工具注册服务，包中随附中英文资源和图标。

## 应用型开发候选

在 macOS 的隔离 DSH Web profile 中，使用上文的安装命令与 `web` profile 装入 `--application` 构建。然后打开 DSH 侧栏的 PaperEcho。首次打开会自动准备 Core，并进入 PaperEcho 的 Setup。通过 PaperEcho 保管工作区和配置。应用包卸载后，工作区及已部署的 Core 会保留。

已有工作区继续使用 PaperEcho 正式选定的目录和活动 Core。若原工作台已经在运行，须由该 owner 显式允许配对。以实际 DSH Web 回环来源启动原工作台：

```sh
node desktop/browser-workbench/start.mjs --no-open --pair-dsh http://127.0.0.1:51882
```

将终端显示的五分钟一次性配对码输入 DSH 主面板。关闭 DSH 或撤销连接会释放嵌入会话，原工作台仍由其启动者管理。DSH 升级后若携带另一 Core，可以继续打开当前 Core，或在 DSH 主面板显式切换。活动任务及其他活动工作台会阻断切换；已有外部安装的 Core 继续由原 PaperEcho 维护入口管理。

Windows 使用 DSH 内置 Node 运行工作台。独立 Core 部署到当前用户的 `%LOCALAPPDATA%\PaperEcho\startup\dsh-distributions`，使用 PowerShell 7 的 NTFS 路径与权限验证。PaperEcho 安装版仍通过原有 NSIS 回执核验。用户工作区及 Core 选定规则沿用正式 PaperEcho 启动契约。

应用候选已在 macOS 的官方 DSH Web Client 上验证。Windows Core 路径及权限契约已做合成验证，Windows 实机和 macOS DSH 原生窗口仍待验收。

## 构建

从源码仓库执行 `node integrations/dsh-cordis/pack.mjs <输出目录>`。候选包从 PaperEcho 主版本生成 npm 版本，附带 Git 提交及包内容指纹。构建结果包含包路径、文件清单和 SHA256。追加 `--application` 会携带工作台、Core 及运行依赖。正式构建追加 `--release`，并从与主版本标签一致的干净源码构建。安装生成的 tarball；构建脚本用于开发和发行环境。

## 许可与对应源码

PaperEcho 自有插件代码、内嵌 Core 和工作台资源自 v3.0 起采用 GNU AGPL v3 或自由软件基金会发布的任何后续版本（AGPL-3.0-or-later）。候选及正式包附带 `LICENSE`、`SOURCE.md` 和第三方声明。使用 `build-identity.json` 的完整源码提交确认对应版本。宿主由 DeepSeek 另行提供，遵循其原有许可及发行条款。
