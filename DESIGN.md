# Design: Glass

Queue Radar follows Apple's Liquid Glass language (iOS 26 / 27, macOS Tahoe). Tokens and shared classes live in `src/styles/tokens.css`. Read that file first.

## Rules

1. **Two layers.** Content (map, lists, cards, the 3D twin) is opaque and full-bleed. Controls float above it on glass: header, tab bar, sheets, toasts, map HUD, drawers, popovers. Never put glass on glass. Never put body text on glass over busy content without the thick variant.
2. **Glass classes.** `.glass` for bars, pills and HUD. `.glass-thick` for sheets, drawers, toasts and popovers that hold text. `.qr-btn-glass` for floating round buttons. All of them fall back to solid under `prefers-reduced-transparency`, `prefers-contrast: more` and when `backdrop-filter` is missing.
3. **Rounded and concentric.** Radii come from `--r-xs` 8, `--r-sm` 12, `--r-md` 16, `--r-lg` 22, `--r-xl` 28, `--r-sheet` 34 and `--r-pill`. An inner element's radius is the outer radius minus the padding between them. Buttons, chips, segmented controls and tab bars are capsules.
4. **Type.** System font (`--sans` / `--display`: SF Pro on Apple, Inter elsewhere). Titles: `.text-title` (28/700, tight tracking) or `.text-display` for hero figures. Section labels: `.kicker`, sentence case, never all-caps tracking. Numbers: `.num` (tabular figures in the same font). Monospace (`.font-code`, `--code`) only for real codes: voucher short codes, IDs, JSON and logs.
5. **Colour.** iOS system palette. `--accent` is system blue (primary actions, selection). Queue states are `--clear`, `--build` and `--jam`, always shown with minutes and a glyph (● ▲ ◆). Fills for quiet controls are `--fill` and `--fill-2`. Hairlines are 0.5px `--rule`.
6. **Surfaces.** `.card` is an opaque content card (`--r-lg`). `.group` is an iOS inset-grouped list. `.seg` is a segmented control and `.chip` a filter chip (`aria-pressed` / `aria-selected` mark the selected one). `.field` is a text input.
7. **Motion.** Springy but short: `--ease-spring` for presses and selection pills, `--ease-drawer` for sheets. Press feedback is `scale(0.96)`. Never `transition: all`. Reduced motion is honoured globally.
8. **Fan app shell.** The header and the tab bar float over full-bleed content. Scroll containers pad their top with `calc(var(--head-h) + 12px)` and their bottom with `calc(var(--dock-h) + 16px)`, and keep a transparent background so the background and the scroll-edge fades show through.

## Second direction: Beach, Please!

`src/styles/brand-beach-please.css` is a brand layer, `<html data-brand="beach-please">`. It turns on automatically inside the Beach, Please! app (`hostApp === 'beach-please'`), with `?brand=bp` (and back with `?brand=glass`), or with Shift+B, and it is remembered per device. It swaps tokens only, and its values come from the festival's own site CSS:

- `#050505` black with a green glow at the top, and grain.
- Neon `#0f0` accent with **black** text on it, plus gold `#ffc94d` and magenta `#e24cf8` (`--brand-2`).
- Dark glass material `#0e100e` at about 70%, and "depth" buttons (rim light, dark bottom rim, edge).
- Condensed uppercase display type: Anton, as a free stand-in for their proprietary "gravity". Labels are 12/800 uppercase. Body text is Geist.

For both directions to work, components must stay token-driven:

- Text on accent uses `--accent-ink`, never `#fff`. Accent-coloured text or icons on a surface use `--accent-text` (neon fails contrast on white).
- Headings use `.text-title` / `.text-display`, and labels use `.kicker`.
- Radii above 16px use `--r-*`.

## No AI tells

These patterns make a UI read as machine-made. Sources: Fountain Institute, developersdigest.tech, uizze.com and similar 2026 checklists. Do not add them:

- Gradients as decoration: colour blobs behind content, gradient buttons, gradient passes or bands, gradient text. Fills are flat.
- Coloured glows: drop shadows tinted with the accent or a status colour, neon halos, rainbow or conic "AI" edges.
- A sparkle icon or purple to mean "AI". The copilot uses the same accent and icons as everything else.
- Several unrelated hues on peer elements (one colour per KPI tile). Colour carries meaning (accent, queue state) or nothing.
- Looping pulse, blink, shimmer or scan-line animations. Motion answers an action; only real progress spins.
- Dots or badges that do not map to a state.
- Emoji as icons. Use lucide.

## Not used, on purpose

- **SVG refraction** (`backdrop-filter: url(#displacement)`). It is Chromium-only, and WebKit (every iPhone browser) renders nothing. The glass has to look finished without it.
- **Serif display type, mono "kicker" labels, paper grain and warm beige.** These were the old "editorial" look.
- **Ambient wallpaper colour fields in Glass.** The background is the flat system colour. Only the Beach, Please! layer sets `--wall-*`, from the festival's own site.
