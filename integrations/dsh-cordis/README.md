# PaperEcho optional DSH bridge

独立 npm + Cordis bundle，适配 DSH Desktop `0.2.2-rc.1`。PaperEcho 原生软件、Runner、调度、来源选择、配置、报告、反馈及 Zotero owner 保持独立；不安装 DSH 也可正常运行。本包无需依赖安装脚本或构建工具，不启动 PaperEcho、子进程、定时器任务或新的监听端口，不提供第二套科研界面。

## 能力与授权

Host-only 插件通过已核实的 `ctx.tools.register()` 暴露 `paperecho_inspect`，参数仅为 `{"action":"availability|status|summary"}`（三者择一，不是含竖线的字面值）：

| action | 原生接口 | 返回范围 |
|---|---|---|
| `availability` | `GET /api/ready` | 可用性及协议号 |
| `status` | ready、session、`GET /api/run` | 当前状态枚举、是否存在任务 |
| `summary` | ready、session、`GET /api/status` | 已有汇总的检索、创建、更新、去重、反馈、翻译和等级数量；缺失为 null |

不返回标题、摘要、检索词、正文、文件路径、报告文件、原始错误、runId、凭据或环境变量。汇总数量也可能具有研究敏感性：**默认 `allowReadAccess: false`，所有调用均拒绝且不会联网**。只有操作者在本地 bundle 配置中明确改为 `true` 后，工具才可向其当前 DSH 会话披露上述最小信息；不要用 Agent 的参数替代操作者授权。

先正常启动用户选择的 PaperEcho Control Center。默认连接 `http://127.0.0.1:8765`；实际端口不同时，由操作者在本包 `cordis.patch.yml` 的 `endpoint` 中指定固定 IPv4 loopback origin。只支持该形式，不支持 DNS/外部主机、HTTPS、IPv6、URL 凭据、路径、查询或重定向。不接受工具参数中的 endpoint、路径、命令、Key 或额外字段。不读取 `.env` 或科研目录。

每次查询最多3个固定 GET、没有重试；单响应最多64 KiB、总超时默认5秒（允许100–10000ms）、最多4个在途查询。session cookie 只保留在单次查询内，不记录、不返回；复用原生会话校验，不改动原生 CSRF/Origin 规则。ready 必须匹配产品名和协议1，不兼容时安全失败。`UNAVAILABLE` 提示启动原生应用；`TIMEOUT`/`CANCELED`/`PLUGIN_DISABLED` 分别表示超时、取消或停用，错误说明提供中英文。不查询 SecretService，不执行或恢复科研任务，不改变任何来源开关，不写 Zotero。

PaperEcho v3.0 的兼容目标仍为 HTTP 协议 1，新增就绪标记不扩大数据返回范围。配置端点前，从对应工作区执行 `npm run workbench -- --status` 并使用就绪结果中的 URL。多工作区下端口用于明确选择用户授权的实例；插件验证服务产品和协议，不替用户推断工作区。Runner 的退出码与运行结果由固定 CLI 提供，DSH 仅供观察。插件本身由 DSH Host 提供 Node 运行时，PaperEcho 源码启动器的 Node LTS 要求不改写 Host 的运行环境。

## 包与安装

官方依据为用户导出的 `dsh-plugin-dev` README、Host/MCP/patch 规范与模板；工具原始 JSON Schema、注册返回的 disposer 和 `exec.signal` 另外核对了本机 DSH `0.2.2-rc.1` 安装包中的 `@deepseek-ai/dsh-tools` README/已构建注册实现。采用 Host 原始 ToolDefinition，不依赖 Harness Client 内部包或未核实的 MCP 启动路径。没有 UI，不使用 slots、主题 token 或 `dsh.client`；中英文 locale 和原创 SVG 图标仍随包导出。仅声明已核对的 DSH 版本，升级后须重新核验。

在安装前检查本地包内配置并决定是否授权只读访问。下列为**官方规定的安装方式，本批未在真实 profile 执行**：

- DSH 会话中：`plugin_manager({ action: "install_bundle", target: "/absolute/path/to/integrations/dsh-cordis" })`。
- macOS 终端：完全退出 DSH，再执行 `"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add "/absolute/path/to/integrations/dsh-cordis"`。

不得手工改写 `~/.dsh/profiles/*`，不得在其目录运行 pnpm。包安装返回 `application: applied` 后仍须实际调用和检查 metadata/icon；`restart-required` 要重启，`failed` 要排查，不能视为成功。本地目录安装通常为 `link:`；修改已导入的代码后须重启 DSH 或按官方方式停用再启用。替换已安装包需要重启以加载新模块。配置调整应走 DSH 正式 config editor/管理入口；本插件不写 profile。

DSH 管理端用 `set_plugin`/`set_bundle` 停启；用 `remove_bundle` 移除（具体 id 取自官方管理端实际返回）。终端官方卸载命令为 `dsh plugin --profile desktop remove @paperecho/dsh-cordis`。本批未执行这些 profile 操作。所有注册由 Cordis effect 持有；停用清理工具并取消本插件在途 HTTP，不停止原生进程或原生任务，不删除配置/数据。重复启用拒绝重复注册，其他插件同名冲突时保留原注册。

## 验证边界

本地定向测试：`PAPERECHO_SKIP_DOTENV=1 node --test tests/helpers/dsh_cordis_integration.test.mjs`（从 PaperEcho 源码根目录执行；YAML 检查使用已有 Python/PyYAML）。验证真实 npm pack/offline install、包导入、Mock Cordis 三态和真实原生 HTTP 路由的合成服务夹具；不等同真实 DSH Host 安装或执行成功。

真实 Host 的安装、权限/工具策略、输出 Schema 接纳、启用/停用/卸载及中英文图标显示仍需后续授权验证；Host 异常退出由宿主回收本进程 HTTP 资源，实际异常退出与跨平台行为尚未实测。完整原生三路径、真实科研与 Zotero 回归属于后续 Stage 3/5。本包不开放执行任务，因为已有读取接口足以满足首版最低能力，写操作必须继续经过 PaperEcho 的原有确认及业务校验。
