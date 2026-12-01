# VibeDays

**在 AI 时代，专注于人。**

你做过的工作、付出的努力、想通的难题，还有悄悄放下的事——让 AI 替你记住这些日子。

VibeDays 把你和各个编程 Agent 的对话，整理成一本按项目和日期排列的私人日记。

[English](README.md) · [试用演示](#试用演示) · [配置](#配置) · [日常使用](#日常使用) · [参与贡献](#参与贡献)

[![各台电脑上的 Codex、Cursor、Claude Code 和 ChatGPT 网页对话只上传脱敏文本到你的 GitHub 私有仓库，不调用 AI；一台整理端用 AI 写日记，右侧是真实的 VibeDays 时间线和桌宠对话。](docs/assets/vibedays-overview.zh-CN.webp)](docs/assets/vibedays-overview.zh-CN.webp)

- **所有 Agent 共用一本日记。** Codex、Cursor、Claude Code 和网页版 ChatGPT，多台电脑一起汇总。
- **私密优先。** 只上传经过脱敏的提问和正式回答，存在你自己的 GitHub 私有仓库里。[隐私说明](PRIVACY.zh-CN.md)
- **聊着天就能配置。** 把一段话发给 Agent，它会问你几个问题，剩下的交给它。
- **日记由你改。** 任何条目都能直接修改，之后的更新会保留你的改动。可选功能和外观按兴趣打开，也欢迎做新的。
- **把工作上下文带走。** 项目的大部分其实都发生在对话框里。导出已有日记，就能带到别的项目或工具中。本项目还准备了一个能聊天的小桌宠。

## 试用演示

不用登录。装好 Node.js 24+ 后，在脚本目录运行：

```text
node agent.mjs demo
```

Windows 上也可以双击 `scripts/open-demo.cmd`，或者直接对 Agent 说「打开 VibeDays 本地演示」。

<sub>演示默认英文，在网址后加 `?lang=zh` 即可切换中文。[演示说明](docs/DEMO.md)</sub>

## 配置

如上图所示，各个 Agent 只上传自己的对话，不调用 AI；由你选定的一台整理端用 AI 为所有对话统一写日记。

1. **先在一台 Windows 或 Mac 电脑上开始。** 把下面这段话发给 Agent，选择「负责整理日记」。它会引导你选择 AI、创建日记私有仓库，并单独确认是否上传本端 Agent 的对话，最后告诉你日记仓库地址。
2. **在任意电脑上接入其他 Agent。** 向支持配置的 Agent 发送同一段话，说明要接入哪个 Agent，选择「只上传」，再告诉它日记仓库地址。例如，Codex 或 Claude Code 都能帮你配置 Claude Code 仅上传。同一台电脑复用已有安装。

<!-- distribution:start -->
普通用户使用 [稳定版](https://github.com/AiHao8006/VibeDays/tree/stable) 或 [Release 安装包](https://github.com/AiHao8006/VibeDays/releases)，开发者使用 `main`。现有安装继续跟踪原先选择的分支，更新不会自动切换渠道。
<!-- distribution:end -->

```text
帮我把当前这个 Agent 接入 VibeDays：https://github.com/AiHao8006/VibeDays
每个选择都用弹出选择框问我，并给出建议选项。若尚未安装，先问我装在哪里
（不要装进当前项目）。然后按 docs/AGENT_START.md 操作。
```

Agent 只会询问尚未确定的选项：装在哪里、担任什么角色；整理端还会问用哪个 AI（Codex Luna 或你自己的 API Key），以及是否上传本端。每个选择上传的端口再选择最近 7 天、30 天或全部记录。尚无日记仓库时，它会引导你登录 GitHub 并创建私有仓库；选择 API 时，也会引导你在本地私密文件中配置 Key。

Windows 和 macOS 上，上传和整理都由托盘里的 VibeDays 小图标负责。保持它运行即可；关掉网页不影响，暂停和退出都在图标菜单里。

**发布目标：** Windows x64、macOS Intel／Apple Silicon 原生程序；Linux 和 WSL 仅上传。实际支持平台和已知问题以所选 Release 的验证结果为准。macOS 安装包使用临时签名，尚无 Apple 公证（[安装说明](docs/DESKTOP.md)）。

<sub>更多细节：[Agent 配置指南](docs/AGENT_START.md) · [安装位置](docs/INSTALLATION_CHOICES.md) · [历史导入](docs/INITIAL_HISTORY.md) · [托盘程序](docs/DESKTOP.md) · [Linux 上传](docs/LINUX_UPLOADER.md) · [用 API Key 处理](processing/backends/openai-api/README.md)</sub>

## 日常使用

在整理端的 Agent 里发送 `$vibedays`，就能打开日记和菜单。也可以直接说：

- 「这周我做了什么？」
- 「更新一下日记。」
- 「换个外观。」
- 「开启日记桌宠。」（就是截图里那只）
- 「导出这个项目的日记。」

日记条目可以在页面上直接修改，之后的更新会保留你的改动。想加入网页版 ChatGPT 的对话，在具备 ChatGPT 工具的 Agent（例如 Codex 桌面端）里，从菜单选择「更新 ChatGPT 网页聊天记录」。

<sub>[使用指南](docs/USAGE.md) · [导出技能](.agents/skills/vibedays-history/SKILL.md) · [ChatGPT 来源](agents/chatgpt/README.md)</sub>

## 参与贡献

欢迎[接入新的 Agent](docs/EXTENDING.md#add-an-agent-adapter)、[写个可选功能](docs/EXTENDING.md#add-an-optional-feature)、[做套新外观](docs/EXTENDING.md#add-a-visual-scheme)，也欢迎修 bug、改界面。[本地开发入门](docs/CONTRIBUTING.md#first-development-task)

目前支持 [Codex](agents/codex/README.md)、[Cursor](agents/cursor/README.md)、[Claude Code](agents/claude/README.md) 和 [ChatGPT 网页版](agents/chatgpt/README.md)。其他 Agent 导出的聊天也可以[导入](agents/imported/README.md)。

<sub>[中文架构与维护规范](docs/ARCHITECTURE.zh-CN.md) · [数据架构图](docs/architecture/data-architecture.zh-CN.svg) · [代码架构图](docs/architecture/code-architecture.zh-CN.svg) · [前端免浏览器检查](docs/FRONTEND_TESTING.md) · [工作区交接](docs/WORKSPACE_HANDOFF.md)</sub>

[隐私说明](PRIVACY.zh-CN.md) · [MIT 许可证](LICENSE)

代码贡献：[AiHao8006 与 Codex](CONTRIBUTORS.md)。软件采用 [MIT](LICENSE)；桌宠美术要求署名、非商业使用，单独条款见[第三方声明](THIRD_PARTY_NOTICES.md)。
