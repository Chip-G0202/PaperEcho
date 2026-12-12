<p align="center">
  <img src="workflow/tools/web/static/paperecho-mark.svg" width="72" alt="PaperEcho">
</p>
<h1 align="center">PaperEcho</h1>
<p align="center"><strong>Hear the echoes in the literature. Find the leads worth following.</strong></p>
<p align="center">
  <a href="https://github.com/Chip-G0202/PaperEcho"><img alt="GitHub Stars" src="https://img.shields.io/github/stars/Chip-G0202/PaperEcho?style=social"></a>
  <a href="LICENSE"><img alt="AGPL-3.0-or-later" src="https://img.shields.io/badge/license-AGPL--3.0--or--later-176B52"></a>
</p>
<p align="center">
  <a href="#quick-start">Quick start</a> · <a href="#modes">Modes</a> · <a href="#workflow">Workflow</a> · <a href="#features">Features</a> · <a href="#new-in-v30">New&nbsp;in&nbsp;v3.0</a> · <a href="#faq">FAQ</a> · <a href="#contributing">Contributing</a> · <a href="README.md">简体中文</a>
</p>

PaperEcho is a free, open-source tool for keeping up with research across disciplines. Define your question and choose your sources. PaperEcho finds new papers, removes duplicates and sorts results by relevance for your Zotero library or a local report. You can revisit earlier papers and decide which patterns in your feedback should guide the next search.

![PaperEcho v3.0 overview with today's task, papers awaiting review and recent results. The screenshots show the Chinese interface with synthetic data.](docs/workbench-v3-overview.png)

## Quick start

**This guide covers v3.0.0, which is still a release candidate.** Check [GitHub Releases](https://github.com/Chip-G0202/PaperEcho/releases) for published versions, available downloads and checksums. Coming from v2.6? Read [Upgrading](#upgrading) first.

### Choose how to open PaperEcho

- **Desktop app** · Once the corresponding installer is published, open the DMG on an Apple Silicon Mac and drag PaperEcho to Applications. Windows x64 uses a per-user Setup EXE. Public distribution rights for Windows are still under review. Launching the app opens the workbench directly. No developer tools or agent required.
- **DeepSeek Harness** · In the DSH profile you use, install the full local `paperecho-dsh-cordis-3.0.0.tgz` through the plugin manager. Enable it and select PaperEcho in the sidebar. Follow setup or link an existing workspace when prompted. The plugin runs independently of the desktop app. Agent queries require separate authorization and are read-only.
- **Local browser** · Use a [double-click launcher](desktop/browser-workbench/ICON-ENTRY.md) if available. To run from source, extract the matching source archive or use a checkout of this version. Once the tag is published, you can also use `git clone --branch v3.0 --single-branch https://github.com/Chip-G0202/PaperEcho.git`. With Node.js 24 or 26 installed, run the following in the directory containing `package.json`. Some bridges and scheduled tasks also require PowerShell 7.

```sh
npm ci
npm run workbench
```

### Your first run

1. Select a [mode](#modes) in setup and save the required paths and settings. Describe your research question in Settings, for example, “How does street shade affect pedestrians’ exposure to heat?”
2. With Zotero, start with one source, set search terms and check the destination library and connection. For Local, prepare an input file and output folder. [Configuration](config/README.md) · [Search sources](docs/retrieval-sources.md)
3. In Desktop or Web mode, review the settings and start a run from Overview. In Local mode, use the [CLI](docs/cli.md) or Local Skill. Check the results and open your pending reviews in Overview.

The desktop app, browser and plugin share settings, papers and feedback when the same OS user selects the same workspace on one computer. Opening PaperEcho starts or reuses the local service. Research runs require a separate action or schedule. Moving data between devices requires a transfer.

## Modes

You can choose where to open PaperEcho independently of how you process and deliver papers.

| Mode | Best for | Requirements and output |
| --- | --- | --- |
| Zotero Desktop | A library on this computer | Run Zotero with Desktop Bridge. Get organized collections and a report. |
| Zotero Web API | A personal online library | Use a User ID and a suitably scoped API key. Get online collections and a report. |
| Standalone Local | Working with files without Zotero | Import JSON or JSONL files or a folder. Choose where to save reports. |

## Workflow

**Search or import → Deduplicate → Rate relevance → Screen automatically or review → Save to Zotero or a local report**

**Review papers → Inspect suggested rules → Approve changes → Apply them in future runs**

A study from another city might offer exactly the measurement method you need. Raise its rating, then check the papers supporting and contradicting a suggested rule before deciding whether to prioritize that method in future searches.

## Features

### Follow new research

Combine eight online sources across journals, databases and preprints. PaperEcho supports RSS, PubMed, PMC, OpenAlex, Crossref, Europe PMC, arXiv and Semantic Scholar. It uses reliable identifiers to spot duplicates. Optional monitoring flags detected retractions, corrections and expressions of concern.

Access varies by source. Anonymous OpenAlex searches return the first page only. Further pages require a valid key. Semantic Scholar accepts an optional key and may rate-limit anonymous requests. Local file imports are separate. [Source settings and limits](docs/retrieval-sources.md)

### Decide what to read first

**A** directly addresses your core question. **B** has a clear use in your research. **C** offers a possible lead. **D** indicates low relevance when there is enough evidence to decide. Journal quality and retraction checks are separate from relevance.

Rules and optional AI assessment evaluate papers independently. Agreement can yield an automatic rating. Disagreement or insufficient evidence can lead to manual review. With AI assessment off, a valid rule rating can stand on its own. A reliable semantic assessment can also stand when the rule rating is unknown. A technical failure never counts as D.

![A synthetic paper in the review workbench, with rule, semantic and automatic ratings above the A–D controls.](docs/workbench-v3-rating.png)

### Carry your decisions forward

Rate one paper at a time with the mouse or keys 1–4. After saving, PaperEcho advances to the next unrated paper. Revisit a paper to change your rating or clear it in one step. This restores the applicable automatic, pending or unknown state. With feedback learning enabled, the latest valid decisions inform rule suggestions. Check the evidence, then accept, edit and accept, or reject each suggestion.

### Deliver results and follow progress

- **Zotero** · Eligible changes sync to managed collections in the background. Ratings survive sync failures. Use “Sync to Zotero” to retry pending work in bulk. Rating a paper D never deletes it. [Zotero guide](docs/zotero-backend-guide.md)
- **Briefs and Daily Radar** · Desktop and Web modes support scheduled research briefs and monthly reports when due. On other days, Daily Radar can surface new leads independently, without running the full Zotero delivery process.
- **Notifications** · Choose when to receive updates over email, QQ, WeChat, Feishu or WeCom group bots. You can also follow results in the workbench alone.

## New in v3.0

More search sources, a consistent A–D scale and a single queue for rating, revising and undoing decisions. Reviewable rule suggestions and background Zotero sync with batch retry make it easier to act on feedback. The workbench loads papers in batches and reuses them as you browse.

The desktop app, local browser and full DSH plugin open the same workbench and recognize a verified workspace. Configuration, migration, backup and recovery now share safeguards. The project uses AGPL-3.0-or-later starting with v3.0. [Changelog](CHANGELOG.md#300)

### Upgrading

Before moving from v2.6, pause old launchers, agents and schedules. Keep the old application, original data and an independent encrypted backup. Rehearse migration on a separate copy. Verify papers, manual ratings, rules and credential references before switching. Follow recovery prompts if earlier writes cannot be confirmed. [Upgrade and rollback](docs/upgrade-acceptance.md)

## FAQ

**Do I need Zotero, Codex or AI?** Local works with files alone. The workbench runs without Codex or another agent. Rule-based screening works independently. Configure a model for semantic ratings, title translation or feedback learning. Third-party models may cost money and APIs may impose quotas.

**Which operating systems are supported? What if installation is blocked?** Desktop targets Apple Silicon Macs and Windows x64. The full DSH plugin has been verified in the native macOS client. Windows hardware validation is pending. The Mac candidate is ad hoc signed and has not been notarized by Apple. Windows may show a SmartScreen warning. Verify the official source and SHA256 first. Use only a one-time exception permitted by your system and keep system protections enabled.

**Where is my data?** Settings, history and feedback live in your local workspace. The default location is under `~/Library/Application Support/PaperEcho/` on macOS or `%LOCALAPPDATA%\PaperEcho\workspaces\` on Windows. Enabled search, AI, Zotero and notification services receive the data needed for requests. Manage credentials in Settings and redact diagnostics before sharing.

**How do I update?** Use System → Software Update for desktop installers, the DSH plugin manager for the plugin, or the update Skill for source installations. Follow the [upgrade steps](#upgrading) before switching major versions.

## Agents and Skills

Try asking your agent to “Use paperecho-local to check my input folder and settings. Run preflight only.” Confirm the destination before requesting a run.

- [paperecho-zotero-desktop](skills/paperecho-zotero-desktop/SKILL.md) and [paperecho-zotero-web](skills/paperecho-zotero-web/SKILL.md) check, run and resume their respective Zotero workflows.
- [paperecho-local](skills/paperecho-local/SKILL.md) generates reports from local files.
- [paperecho-update](skills/paperecho-update/SKILL.md) checks official stable releases and applies eligible source updates within the same release line after preflight.

## Contributing

If PaperEcho saves you time, consider starring the [repository](https://github.com/Chip-G0202/PaperEcho) or sharing your experience in [Issues](https://github.com/Chip-G0202/PaperEcho/issues). Include the version, OS, mode, steps to reproduce and a redacted screenshot with a bug report.

Start with the [repository map](docs/repository-map.md), [developer documentation](docs/README.md) and [CLI guide](docs/cli.md). After setting up the source environment, run `npm run test:runner` to check the launch paths and add focused tests for your changes.

### Support the project

PaperEcho is free and open source. All core features are available without a Pro tier or activation code. You can [buy the maintainer a coffee](https://github.com/user-attachments/assets/a30216d0-9bde-4be5-8c9f-216b08ec3b98) or request paid help with installation, setup or a research-specific configuration pack covering search strategies and rating rules. Both are optional. Contact g2269204031@163.com.

### License and disclaimer

Starting with v3.0, PaperEcho's own code, the full DSH plugin and the four public Skills use the [GNU AGPL v3 or any later version published by the Free Software Foundation](LICENSE). Earlier MIT releases retain [their original terms](LICENSES/PaperEcho-historical-MIT.txt). See [Corresponding Source](SOURCE.md) and [third-party notices](THIRD_PARTY_NOTICES.md).

PaperEcho helps you discover and organize literature. Check original sources and judge the evidence yourself. Its output cannot replace peer review or professional judgment and must not be used directly for medical, legal, engineering safety or other high-risk decisions.
