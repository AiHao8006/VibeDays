# Appearance controls and single-day conversations

The user could not tell which colors/icons were fixed, the language selector used a native dropdown unlike other controls, and some one-day standalone conversations received colors because their model-selected kind looked like a project.

The appearance dialog now separates **Chosen & fixed** from **System assigned**. Each row shows its manual ownership and can fix both current values or release both. Individual color/icon choices retain their existing independent state. Moving a row preserves its button focus; preview, cancellation, draft undo, joint save and conflict checks remain in place. Releasing an icon keeps its current drawing without model work.

The language dialog now uses the same combobox and floating list as project dialogs, including keyboard navigation, disabled choices and layered Escape/outside dismissal.

Automatic coloring now requires more than a generated kind, name, directory or repository to exempt a one-day conversation from neutral gray: source metadata must establish native project membership. Activity counts still use the complete effective history. Manual color pins and manually created diary projects retain their protection.

## Browser verification

An isolated local demo and a fresh headless Edge context were used for each of Chinese/English and 1280×900/390×844. The checks exercised moving a row both ways, retaining focus, saving, reopening, releasing both values, language selection/save, viewport fit, and absence of page errors or external/model/Git requests. Screenshots wait for finite fade animations to finish. The demo uses frozen sample data and does not read personal records.

| View | Chinese desktop | Chinese narrow | English desktop | English narrow |
| --- | --- | --- | --- | --- |
| Color/icon groups | [Image](zh-1280-colors.png) | [Image](zh-390-colors.png) | [Image](en-1280-colors.png) | [Image](en-390-colors.png) |
| Language dropdown | [Image](zh-1280-language.png) | [Image](zh-390-language.png) | [Image](en-1280-language.png) | [Image](en-390-language.png) |

The local capture driver and machine-readable report are under ignored `.local/ui-color-language-qa.mjs` and `.local/ui-color-language-qa/report.json`. The maintained demo capture is `scripts/capture-demo.mjs`.

## Local checks

Validation on Windows completed on 2026-11-27:

- `node scripts/test.mjs --test-concurrency=4`: **2,524 passed, 3 skipped, 0 failed** (2,527 total; about 13.6 minutes). The full run started before the final metadata-preservation adjustment; the final central-integration module was separately rerun afterward: **27/27 passed**, including the new no-raw, membership-only repair and repeated-no-op regression.
- Focused native-membership/color regressions: **231/231 passed**. Final aggregation/membership refinements also passed their **33/33** focused checks and strict optional-field validation.
- Appearance/ownership/i18n interactions: **38/38 passed**; language/project-picker/manual interactions: **71/71 passed**.
- Settings browser capture: **8/8 scenarios passed**; maintained README demo capture: **4/4 scenarios passed**, with no page errors or external/model/Git requests.
- `node scripts/check-boundaries.mjs` and `git diff --check`: **passed**.

Browser checks establish the rendered demo behavior; they do not establish native collection on another device, real model output, GitHub transfer or a restarted personal service. Hosted CI and personal collection/integration were not run.
