# VibeDays

**Let AI take notes. Keep the focus on people.**

The work you did, the effort it took, the things you figured out, and the things you quietly let go. Let AI remember those days for you.

VibeDays turns your chats with coding agents into one private diary, organized by project and day.

[中文](README.zh-CN.md) · [Try the demo](#try-the-demo) · [Set up](#set-up) · [Everyday use](#everyday-use) · [Contribute](#contribute)

[![Codex, Cursor, Claude Code and ChatGPT web chats on any computer upload sanitized text to your private GitHub repo without AI. One organizer computer uses AI to write the diary, shown as a real VibeDays timeline with a pet conversation.](docs/assets/vibedays-overview.en.webp)](docs/assets/vibedays-overview.en.webp)

- **One diary for all your agents.** Codex, Cursor, Claude Code and ChatGPT on the web, across all your computers.
- **Private by design.** Only sanitized text from your prompts and final answers is uploaded, to your own private GitHub repository. [Privacy](PRIVACY.md)
- **Set up by chatting.** Paste one request into your agent. It asks a few questions and does the rest.
- **Yours to edit.** Fix any entry and your changes stay. Turn on optional features and themes, or make your own.
- **Take your context with you.** So much of a project happens in chat anyway. Export your notes to brief another project or tool. There's even a little pet you can chat with.

## Try the demo

No sign-in needed. With Node.js 24+, run this in the scripts folder:

```text
node agent.mjs demo
```

On Windows you can double-click `scripts/open-demo.cmd` instead, or ask your agent to "open the VibeDays demo".

<sub>Add `?lang=zh` to the demo address for Chinese. [More about the demo](docs/DEMO.md)</sub>

## Set up

As the picture above shows, each agent uploads its own chats; no AI runs there. One computer you pick, the organizer, uses AI to write the diary for all of them.

1. **Start on one Windows or Mac computer.** Send the request below to your agent and choose **Organize the diary**. Your agent helps you choose the AI, create your private diary, and decide whether to upload this local agent's chats. It gives you the diary's address.
2. **Add other agents on any computer.** Send the same request to a supporting agent, name the agent you want to add, choose **Upload only**, and give it your diary's address. For example, Codex or Claude Code can both help you add Claude Code. On the same computer, reuse the existing installation.

<!-- distribution:start -->
Use the [stable branch](https://github.com/AiHao8006/VibeDays/tree/stable) or a [Release package](https://github.com/AiHao8006/VibeDays/releases) for everyday use; developers use `main`. Updates preserve an existing installation’s selected branch.
<!-- distribution:end -->

```text
Connect this agent to VibeDays: https://github.com/AiHao8006/VibeDays
Ask me every choice in a dialog with suggested options. If it isn't installed yet,
first ask where to install it (never inside this project). Then follow docs/AGENT_START.md.
```

Your agent asks only for missing choices: where to install, which role to take, and, on the organizer, which AI to use (Codex Luna or your own API key) and whether to upload locally. For each selected upload, choose the last 7 days, 30 days, or everything. If you have no diary repository yet, it guides you through GitHub sign-in and private repository creation; an API choice includes private local key setup.

On Windows and macOS, the VibeDays tray icon does the uploading and organizing. Keep it running; closing the browser doesn't stop it. Use the icon to pause or quit.

**Release targets:** Windows x64 and macOS Intel/Apple Silicon native applications; Linux and WSL upload only. Check the selected Release’s verified platforms and known issues. macOS packages use an ad-hoc signature and are not Apple-notarized ([installation details](docs/DESKTOP.md)).

<sub>More detail: [agent setup guide](docs/AGENT_START.md) · [install locations](docs/INSTALLATION_CHOICES.md) · [history import](docs/INITIAL_HISTORY.md) · [tray app](docs/DESKTOP.md) · [Linux uploader](docs/LINUX_UPLOADER.md) · [API key processing](processing/backends/openai-api/README.md)</sub>

## Everyday use

On the organizer, send `$vibedays` to your agent to open the diary and its menu. Or just ask:

- "What did I work on this week?"
- "Update my diary."
- "Change the theme."
- "Enable web companion." (the pet in the screenshot)
- "Export my notes on this project."

Edit any entry right on the page; later updates keep your changes. To add ChatGPT web chats, choose **Update ChatGPT web chats** from the menu in an agent that has ChatGPT tools, such as the Codex desktop app.

<sub>[Usage guide](docs/USAGE.md) · [Export skill](.agents/skills/vibedays-history/SKILL.md) · [ChatGPT source](agents/chatgpt/README.md)</sub>

## Contribute

[Add an agent](docs/EXTENDING.md#add-an-agent-adapter), [build a feature](docs/EXTENDING.md#add-an-optional-feature), [make a theme](docs/EXTENDING.md#add-a-visual-scheme), fix a bug, or polish the UI. [Start developing locally](docs/CONTRIBUTING.md#first-development-task)

Supported today: [Codex](agents/codex/README.md), [Cursor](agents/cursor/README.md), [Claude Code](agents/claude/README.md) and [ChatGPT on the web](agents/chatgpt/README.md). Chats exported from other agents can be [imported](agents/imported/README.md).

<sub>[Architecture](docs/ARCHITECTURE.md) · [Browser-free frontend checks](docs/FRONTEND_TESTING.md) · [Workspace and delivery guide](docs/WORKSPACE_HANDOFF.md)</sub>

[Privacy](PRIVACY.md) · [MIT License](LICENSE)

Code contributions: [AiHao8006 and Codex](CONTRIBUTORS.md). Software is [MIT licensed](LICENSE); companion artwork requires attribution and noncommercial use, with separate terms in [Third-party notices](THIRD_PARTY_NOTICES.md).
