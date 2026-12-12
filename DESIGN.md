# Design: Board

Queue Radar looks like a departure board for a festival crowd: flat, solid, high contrast, and the wait time is always the biggest thing on screen. Tokens and shared classes live in `src/styles/tokens.css`. Read that file first.

The Liquid Glass look was dropped on 2026-12-12: it read as AI-made and it hurts legibility in sun and in a crowd (NN/g, "Liquid Glass Is Cracked").

## References

| App | What we take |
|---|---|
| Transit 6.0 ([blog](https://blog.transitapp.com/six-o/)) | The minutes are the hero of each card, big and solid. Details sit under them. |
| Flighty | One row per item, status colour is the only colour, tabular figures. |
| Uber Base, Cash App | Solid black and white surfaces, one accent, no blur, no glow, ink primary buttons. |
| Google Maps "Live" | A live number with its trend next to it. |
| Monzo | The brand colour stays away from the colours that mean status. |

## Rules

1. **Opaque only.** No `backdrop-filter`, no translucency, no glow, no soft drop shadows. Surfaces separate by solid colour steps (`--bg` → `--raised` → `--raised-2`) and 1px lines (`--rule`). Only small chips floating on the map get `--lift`, a short hard shadow.
2. **Docked chrome, no header.** The fan app has no header bar: each screen starts with its own title under the status bar. The tab bar is full width and docked, 50px tall, with a 1px line. It always shows labels, and a 2px bar marks the selected tab. On the map, only state that needs action floats (heatwave water, offline, the theme button). The bottom sheet is docked too, with only its top corners rounded, and it never covers more than about 62% of the screen.
3. **Give the screen back to Safari's content.** On phones, list screens scroll the document, not an inner box (`data-flow="doc"`, `.qa-scroll`), because iOS Safari only shrinks its address bar when the page scrolls. The map is a fixed canvas, so Safari keeps its bar there. A one-time hint points to Add to Home Screen, which opens with no Safari bars. Secondary tools (trip planner, sponsor challenge, issue reports) open from one row. Fresh live data needs no label; only offline or stale data gets one.
4. **Colour has one job each.**
   - Status: `--clear`, `--build`, `--jam` for text, and `--clear-fill`, `--build-fill`, `--jam-fill` with `--on-status` text for solid blocks (map pins, list rows, wait badges). Always shown with minutes and a glyph (● ▲ ◆ ✕).
   - `--accent`: "you" (location dot, route, friends) and vouchers. Nothing else.
   - Ink (`.qr-btn-primary`): the main action on a screen when it is not a voucher.
5. **Radius by role.** Tags 6 (`--r-xs`), buttons, chips and fields 10 (`--r-sm`), cards and groups 14 (`--r-md`), the voucher pass 18 (`--r-xl`), the sheet 20 (`--r-sheet`). Circles only for avatars and dots. No capsule buttons.
6. **Type.** Text is the system font (`--sans`: SF Pro on iPhone, Roboto on Android). Big numbers and titles use `--display`, Archivo at 82% width and weight 800 (`.figure`, `.text-title`, `.text-display`), always with tabular figures. Scale: 13 / 15 / 17 / 22 / 30 / 64. Nothing under 12px. Metadata uses `--body`, not a pale grey. `.kicker` is a sentence-case section label. Monospace (`--code`) only for real codes.
7. **Surfaces.** `.card` is a content card. `.group` is a list with 1px row lines; put a plain heading above it, never a card around it. `.status-block[data-sev]` is a solid state tile. `.surface-bar`, `.surface-sheet`, `.map-chip` and `.qr-btn-float` are the solid replacements for the old glass classes.
8. **Motion.** Short and plain. Presses answer in 120ms with `scale(0.97)` or a darker row. Sheets slide on `--ease-drawer`. No overshoot, no blur-in, no looping animation. Reduced motion is honoured globally.
9. **Empty and gate states.** Left-aligned heading and text on the page, then the action. No icon in a tinted circle, no centred card.
10. **PWA.** `viewport-fit=cover`, zoom allowed (no `user-scalable=no`), inputs at 16px, targets at least 44px, hover styles only under `(hover: hover) and (pointer: fine)`, `overscroll-behavior: none` only in standalone mode, `theme-color` follows the theme.

## Second direction: Beach, Please!

`src/styles/brand-beach-please.css` is a brand layer, `<html data-brand="beach-please">`. It turns on inside the Beach, Please! app (`hostApp === 'beach-please'`), with `?brand=bp` (back with `?brand=base`; the old `?brand=glass` still works), or with Shift+B, and it is remembered per device. It swaps tokens only: `#050505` black, neon `#0f0` with black text on it, gold, Anton as the condensed uppercase display face, uppercase 12/800 labels and Geist body. It keeps the base rules: no blur, no glow, no gradient buttons, no grain.

For both directions to work, components stay token-driven:

- Text on accent uses `--accent-ink`, never `#fff`. Accent-coloured text or icons on a surface use `--accent-text`.
- Headings use `.text-title`, figures `.figure`, labels `.kicker`.
- Radii come from `--r-*`.

## No AI tells

Do not add these. Sources: mania.design "Spot the slop", 925studios, Paul Bakaus, NN/g.

- Glass, blur, translucency.
- Gradients as decoration: blobs, gradient buttons, gradient text, scroll-edge fades.
- Coloured glows, neon halos, rainbow or conic "AI" edges.
- A sparkle icon or purple to mean "AI".
- One radius on everything, capsules everywhere, cards inside cards.
- Icons in tinted circles or rounded squares as decoration.
- Several unrelated hues on peer elements. Colour carries meaning or nothing.
- Looping pulse, blink, shimmer or scan-line animations.
- Dots or badges that do not map to a state.
- Pale grey text under 4.5:1.
- Emoji as icons. Use lucide.
