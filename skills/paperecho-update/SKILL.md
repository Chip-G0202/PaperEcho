---
name: paperecho-update
description: 检查 PaperEcho 正式更新，预检已发布的源码或 CLI 部署，或为 Electron 安装版找到官方下载入口。
license: AGPL-3.0-or-later
---

# PaperEcho 更新

1. 先核对已选工作区及其活动核心。候选不明确时让用户提供确切的安装目录。源码入口使用 `--install-dir` 指定程序时，必须匹配已绑定的活动核心。
2. 在 PaperEcho 源码安装根使用 `node skills/paperecho-update/scripts/update.mjs --check --json`。正式安装版也可直接打开「系统 → 软件更新」。仅使用官方稳定 Release。
3. 源码部署只有在用户明确同意、报告 `safeToApply: true` 时才用 `--apply --json`。跨主版本先审查数据迁移。保留开发工作树和未提交修改。
4. 正式 Electron 安装版沿用官网下载及对应平台安装方式。Git 更新操作不处理应用包、配置或数据。独立安装的 Skill 缺少软件更新检查器时，使用所选安装的应用更新页。
5. 报告当前版本、可用版本及真实阻断。不要提供凭据值、替换开发源码、自动运行安装器或终止 PaperEcho。

[更新安全契约](references/update-policy.md)记录路径边界、源码预检和回滚。
