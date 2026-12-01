# README assets

Each README uses a code-drawn setup diagram beside a real demo screenshot in the reader's language.

| Files | Origin |
| --- | --- |
| `vibedays-overview.en.webp`, `vibedays-overview.zh-CN.webp` | SVG diagrams rendered by `scripts/render-readme-overview.mjs`, composed with the corresponding overview screenshot. |
| `overview-screenshot.en.webp`, `overview-screenshot.zh-CN.webp` | Local-demo timeline and companion captures, cropped from the 2026-11-18 composite. The visible dialogue and displayed timeline projects in these crops are fictional. |
| `all-projects.en.png`, `all-projects.zh-CN.png` | All-projects interface running the local demo. |
| `project.en.png`, `project.zh-CN.png` | Local Knowledge Base CLI / 本地知识库 CLI in the same demo. |
| `project-appearance.en.png`, `project-appearance.zh-CN.png` | Color/Icon editor against the same demo, with simulated icon assignments. |

## Dataset and privacy boundary

The frozen `local-demo-v2` dataset covers August 27 through October 25, 2026: 32 projects and 151 unique project/day notes. It contains 15 selected VibeDays development summaries (internally identified as AIdiary) and 136 notes for 31 fictional coding projects. Eighteen projects are one-day examples. Longer narratives, concurrent work, sparse and dense dates, pauses and resumes exercise different interface states.

VibeDays is the sole real-content exception, explicitly authorized by the project owner. Its selected summaries remove private paths, device identifiers and unrelated projects; English is a translation of the reviewed notes. Original dates, facts and coverage limits are retained. Source identities and labels, message counts and timing, heartbeats, medals and Todo states are simulated throughout, including for VibeDays. These values do not establish authentic activity, model execution or feature acceptance. No original conversation records or model receipts are distributed.

The activity profile was calibrated using anonymous aggregate statistics under separate owner authorization. Private source statistics and diary material are not distributed or reread at demo startup. See [DEMO.md](../DEMO.md) for the maintained corpus and session-isolation contract.

## Reproduce product captures

Run `node scripts/capture-demo.mjs` using an installed Playwright browser. Select an existing module through `AIDIARY_PLAYWRIGHT_MODULE` and a browser through `AIDIARY_BROWSER_CHANNEL` when necessary. The workflow exercises the actual frontend, HTTP routes, persistence and discovered modules in English/Chinese at 1280 × 800 and 390 × 844. Each page gets an independent sandbox; reload restores the frozen seed. Capture checks reject requests outside the local demo and prevent collection, model and Git actions. Temporary services and browsers close after capture, including on failure.

The current all-project/project screenshots were refreshed on November 27, 2026 through this workflow in headless Edge on Windows. Earlier appearance captures use the same frozen dataset. Browser and rendering results describe their recorded revision; release acceptance must verify the selected candidate separately.

`scripts/render-readme-overview.mjs` renders the overview at 1200 × 580 CSS pixels with a 2× scale, using Playwright and sharp. It draws agent/repository/organizer roles and relationships in SVG and composes the screenshot on the right. Fonts vary by platform. [Illustration provenance](IMAGEGEN.md) explains the screenshot's earlier composite origin.

The screenshot's optional companion artwork retains [its own attribution and artwork terms](https://github.com/AiHao8006/VibeDays/blob/stable/features/companion/characters/CREDITS.md). Lucide icon geometry retains [its notices](../../shared/project-icons.LICENSE.txt) and [source record](../../shared/project-icons.SOURCES.md). These resources are not newly relicensed by being shown in a screenshot.
