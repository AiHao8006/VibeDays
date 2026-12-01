# Compact expanded diary spacing

Closeout: 2026-11-24, Asia/Taipei; work began on November 23.

Expanded detail lists had a 1.85 line height, 8px item bottoms combined with a separate sibling margin, and generous top/bottom padding. The shared stylesheet now uses a 1.55 line height, one explicit 4px gap between adjacent items, 8px/10px vertical padding, and a 6px list-to-metadata gap. The final child has no trailing bottom margin. Font sizes remain 14px on desktop and 13px on narrow screens. Numbering, source captions, literal newlines and independent detail scrolling are preserved.

The fixed 310px card, 102px heading and 206px detail area keep their existing geometry. Visual schemes do not override these shared list metrics. No diary content, editing contract or persistence behavior changed.

## Real browser verification

The screenshots are actual in-app browser renders of the frozen `local-demo-v2` corpus, using an independent loopback demo. Chinese and English were checked at 1280 × 800 and 390 × 844 CSS viewports. Temporary viewport overrides were reset and the preview tab/service were closed. No personal records, model call or synchronization supplied the evidence.

The same five Chinese details and their metadata were compared before/after. DOM text matched exactly. [metrics.json](metrics.json) retains the browser measurements; screenshots can have different timeline scroll positions, while the compared detail region and content are the same.

| Measurement | Before | After |
| --- | ---: | ---: |
| Desktop list height | 187.38px | 146.17px |
| Desktop detail scroll height | 264px | 206px |
| Narrow list height | 272.49px | 217.46px |
| Narrow detail scroll height | 367px | 272px |

The list is about 22% shorter on desktop and 20% shorter on narrow screens. The desktop example now fits all details and metadata inside its original 206px region. Longer English/narrow content remains scrollable; keyboard Home/End reached the beginning/end without changing the diary text. Computed styles confirmed `pre-wrap`, the unchanged font sizes, zero item bottoms and a single 4px sibling gap.

- Chinese desktop: [before](before.zh.desktop.jpg), [after](after.zh.desktop.jpg), [focused card](compact-card.zh.jpg).
- Chinese narrow: [before](before.zh.narrow.jpg), [after](after.zh.narrow.jpg), [end of details](after.zh.narrow-end.jpg).
- English: [desktop](after.en.desktop.jpg), [desktop end](after.en.desktop-end.jpg), [narrow](after.en.narrow.jpg).

## Local checks

`node scripts/test-frontend.mjs --test-concurrency=4` passed **717/717** tests, including bilingual/responsive rendering, expansion, independent scrolling, reading restoration and visual scheme interactions. The module boundary checker also passed. No new test was added to mirror a reversible CSS-only change. The project entrypoint was run with `--test-concurrency=4` and an exact name pattern selecting five existing expanded-card geometry, 390px/short-pane and Canvas bilingual scenarios; it exited successfully. Its reporter counted 196 passes, including empty unmatched test-file wrappers; this was a filtered check, not another full backend-suite run.

Hosted CI and real model processing were not run.
