# Tray artwork

`tray-light.svg` is the editable Day Card artwork for a light taskbar background;
`tray-dark.svg` is its inverse for a dark background. The flat-bottomed journal
card contains a daily activity area. Its timeline is at one third of the card's
width, with equal 7-unit square/circle nodes and 2.4-unit strokes in a 64-unit
viewBox. Both SVGs have transparent backgrounds.

The browser tab serves these same SVGs as `/favicon-light.svg` and
`/favicon-dark.svg`. `web/favicon.js` selects and updates the icon with
`prefers-color-scheme`, independently of the diary's visual scheme.

Windows embeds the corresponding ICOs, each with native frames from 16 to 64px
in 4px steps (100%–400% scaling in 25% steps, including 36px at 225%). Its
manifest enables Per-Monitor V2 awareness before WinForms initialization.
Frame selection reads the actual taskbar window's DPI and its physical small-icon
metrics, including after a scale change. It follows **system/taskbar** appearance rather than app appearance,
refreshes after preference/display notifications, and checks again every 1.5s.
High-contrast/fallback selection follows the system text color. Replaced native
icon handles and system-event subscriptions are disposed with their owner.

macOS uses `tray-template.png` as an 18pt AppKit template image. The 72px source
retains the area as partial alpha so AppKit can tint both strokes and the area
for menu-bar appearance. It is copied into the app before signing and included
in the runtime release manifest.

After editing the SVGs, regenerate the checked-in native resources with:

```text
node scripts/render-tray-icons.mjs
```

Regeneration requires ImageMagick 7 (`magick` on PATH); all scratch stays in
`.local/tray-icon-render/`. Ordinary builds and installed applications do not
need an SVG renderer or ImageMagick. Keep the two SVG geometries in sync.
