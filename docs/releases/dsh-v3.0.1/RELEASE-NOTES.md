# PaperEcho DSH 3.0.1

## 中文

该插件补丁支持 DSH 0.3 的浏览器认证，保留旧宿主的认证路径和 Agent 只读权限。PaperEcho Core 仍为 3.0.0。

- DSH 0.3.0-rc.1 已在 macOS 原生 desktop profile 验收。侧栏可直接打开已有工作区，切回后复用原服务。
- DSH 0.2.2-rc.5 已验证宿主版本判定及旧接口回归，本轮未重新进行原生实测。
- 安装声明为 `>=0.2.2-rc.5`，无上限。较新版本可尝试安装，运行兼容性仍待实测。
- 退出空闲 DSH 后，使用官方插件管理器安装 TGZ，再重开 DSH。通过 SHA256SUMS.txt 核验文件。
- 本包沿用已验收 profile 的 Core payload。持有其他构建身份的旧安装仍执行现有 Core 身份检查。

适配层及 Core 对应源码、确切提交和 payload 哈希见随附源码归档与 build-identity.json。源码归档和插件包含 AGPL-3.0-or-later 许可及第三方声明。

## English

This plugin patch supports browser authentication in DSH 0.3 and preserves the legacy host authentication path and read-only Agent permissions. PaperEcho Core remains at 3.0.0.

- DSH 0.3.0-rc.1 was verified in the native macOS desktop profile. The sidebar opens the existing workspace directly and returning to it reuses the same service.
- DSH 0.2.2-rc.5 passed host version matching and legacy interface regression checks. Native testing on this version was not repeated.
- The install range is `>=0.2.2-rc.5` with no upper bound. Runtime compatibility with newer versions still needs verification.
- Quit DSH when idle, install the TGZ with the official plugin manager, and reopen DSH. Verify the files against SHA256SUMS.txt.
- This package reuses the validated profile's Core payload. Existing installations with a different build identity still use the Core identity checks.

See the source archives and build-identity.json for corresponding source, exact commits and the payload hash. The archives and plugin include the AGPL-3.0-or-later license and third-party notices.
