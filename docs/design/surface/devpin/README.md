# DevPin

Save it once, find it forever. DevPin is the design system for developer-experience pages built around pinning: snippets, golden paths, runbooks and conference notes laid out as a scannable board. It is built for product screens as much as pages: layered surfaces, 6px corners, Geist type, and a white, blue, gray and navy palette.

## Type

DevPin uses one family, Geist, for headings and interface, and Geist Mono for code, IDs and numbers that line up. Both are open (SIL OFL) and load from Google Fonts.

| Role | Family | Token |
|---|---|---|
| Display and headings | **Geist** 600, tight tracking | `--font-display` |
| Interface and body | **Geist** 400–600 | `--font-ui` |
| Code, IDs, keyboard hints | **Geist Mono** | `--font-mono` |

Headings get their weight from size and negative letter-spacing, not a second typeface. Buttons use 500; chips, labels and pin titles use 600.

## Content fundamentals

- **Pin titles say what you get.** "Turn on Bedrock invocation logging", not "Logging" or "A guide to…". Sentence case, no trailing period, two lines max.
- **One meta line.** Source or board, then saves or freshness: "Terraform · 640 saves".
- **Buttons are verbs.** Save, Share, Run, Publish. Two words max.
- **No marketing voice.** Write like an engineer explaining to a peer. Numbers over adjectives.

## Visual foundations

**Color.** Neutral first. Product screens sit on `canvas`, with cards, panels and controls on `surface-0`; reading pages may use `surface-0` as the ground; pages are light by default, even for dark-mode viewers, with Dark available as a theme. `ink` carries text, `ink-muted` carries metadata. `brand` (blue) is the only accent: primary button, links, focus ring, selected tab — one primary action per view. `deep` (navy) is for runbook pins, the cover and small callouts; page headers stay white with `ink` text. `success`, `warning` and `danger` mean state and nothing else. Every text pairing listed in a token's usage note clears 4.5:1 in both themes.

**Shape.** Softly squared, never pills. `radius-sm` (6px) for everything you press or type in, `radius-xs` (5px) for status pills and badges, `radius-md` (8px) for cards and pins, `radius-lg` (10px) for panels, `radius-xl` (12px) for menus and modals. `radius-full` is only for avatars and status dots.

**Depth.** Layered, and quiet. Cards and secondary buttons get a `border` edge and `shadow-raise`; panels get `shadow-panel`; the primary button gets `shadow-primary`; `shadow-float` is for menus, popovers and toasts. Use the `.dp-panel` and `.dp-canvas` helpers. A top-level panel opens with a titled header strip (`.dp-panel--titled` > `.dp-panel__head` + `.dp-panel__body`): `surface-100` fill, `border` underline, 13px 600 title, actions on the right. Cards inside a panel never get a strip. A card that holds a figure or finding on a plain ground takes `shadow-card` (`.dp-card`), a soft downward shadow; use it on the one or two cards that matter in a section, so they stand out.

**Lines.** No full-width rules. Separate page sections with space and a change of ground (`.dp-band`, alternating with `.dp-band--alt` on `canvas`). Inside a section, divide rows with a light divider that stops at the content edge (`.dp-divide`), or with gaps between cards. A section may open with a short `brand` rule above its overline (`.dp-kicker`). A sticky bar has no bottom border; it lifts with `shadow-panel` once content scrolls under it (`.dp-stickybar.is-stuck`).

**Colour structure.** Long reading pages need breaks that aren't lines. Three pieces do it, each sparingly: header art (an abstract image on the right of a white page header, fading to `surface-0` behind the title; one light and one dark file); section marks (`.dp-sec-head`: a 36px `radius-lg` tile filled with `grad-brand` holding a white 18px outline icon, beside the section overline); and washed bands (`.dp-band--alt` adds a faint `glow` in one corner and `glow-warm` in the other on `canvas`; `.dp-band--wash` is `grad-wash`, kept for the one section a page most wants read). Big figures in stat tiles may use `grad-brand` as their text fill. Never put a gradient behind body text, and never as a stripe on a card's edge.

**Light and dark.** Pages open light on a white ground, even for viewers whose system is dark, and the page header is white, not a `deep` band. Every page also ships the Dark theme from the same tokens, with a theme switch (Light, Dark, System) that sets `data-theme` on the root.

**Layout.** A 4px grid. `space-4` (16px) is the default step and the masonry column gap; `space-6` separates pins vertically; `space-8` is the desktop page gutter; `space-12` separates major sections. Boards use the masonry layout from PinCard: 236px minimum columns, content-height pins.

**Type scale.** Display: 56 / 36 / 28 / 20px at weight 600 in Geist, tracked from −0.035em down to −0.015em. Text: 16 / 14 / 12px, with 600 only for `pin-title` and `label`. Code: 13px.

## Infographics first

DevPin pages explain with figures. Prose says what a figure can't: the why, the caveat, the next step. If a paragraph holds two or more numbers, it is a figure that hasn't been drawn yet.

**The rule of the first frame.** Every section opens with its figure; the heading says what the figure shows ("Where the new statements came from"), and at most two sentences sit between the heading and the figure. A reader who only looks at figures and headings should get the story.

**Pick the figure by the question.**

| The reader asks | Use |
|---|---|
| How much, and did it move? | **StatTile**: from → to, a bar to scale, the denominator |
| How does this compare across many rows? | **CompareBar**, sorted by what matters |
| Where exactly are the gaps, out of hundreds of items? | **BlockMap**: one square each, clustered and grouped |
| What share of a whole, across two or three states? | **Meter** rings side by side |
| What happens, in what order? | **StepFlow** (a real sequence only) |
| What happened, and when? | **Timeline** |
| How do the parts connect? | An inline SVG diagram from `deep`, `brand`, `brand-tint` and `surface-100` boxes with `border-strong` arrows |
| Where does each option sit on two axes? | A quadrant in SVG, the area that matters filled with `brand-tint` |

**Data colors.** Series use the `viz-1` … `viz-5` ramp, which steps in lightness so charts read in grayscale and for color-blind readers. `viz-empty` is "no value". `viz-highlight` (amber) marks the one thing to look at and nothing else. `success`, `warning` and `danger` stay state colors in UI (pills, timeline kinds), never series. On a `deep` band, secondary text is `on-deep-muted`.

**Numbers.** Tabular figures (`.dp-num`) wherever digits line up. Every number shows its denominator or source. Round for reading (33.8%, not 33.8235%); keep exact values in tooltips and value columns.

**Pins still work.** Advice, practices and findings are pins in a masonry board, and each pin's media is a small figure (a bar, a ring, a snippet, a mini diagram), not a stock picture.

## Navigation

- Top-level sections are **Tabs**: five at most, wrapping onto a second row when they don't fit. Never put navigation in a sideways-scrolling strip; what scrolls off the edge doesn't get found.
- More than five destinations, or a set that grows (decisions, workflows, runbooks): give the set one tab and lay it out as a **ListDetail**.
- Selected tabs are a raised `surface-0` segment; a selected list item is `brand-tint` with a `brand` ring; a selected sidebar item is a `surface-200` fill. A selected Chip is an `ink` fill: chips filter, they don't navigate. A `brand` fill is kept for the primary action, so selection never competes with it.
- Every tab and list item has a plain hash name (`#decisions`, `#adr-0004`), so any view can be linked.

## Iconography

No icon set ships with DevPin yet. Use 16px and 24px outline icons with a 2px stroke and round caps (the search magnifier in SearchField is the reference), stroked in `currentColor` so they follow `ink`, `ink-muted` or `on-brand`. No filled, duotone or emoji icons.

## Logo

DevPin has no logo. Set the name in Geist 600 in `ink`; don't build a pin glyph or borrow Pinterest's mark, red or wordmark.

## Components

| Component | What it is |
|---|---|
| Button | Actions with 6px corners: primary, secondary, tertiary, danger; sm / md / lg |
| Chip | Filter toggles with 6px corners; selected = `ink` fill |
| SearchField | The search bar and the bordered text field |
| PinCard | Snippet, doc and link pins in a masonry board |
| StatTile | A headline number with its from → to change, a bar to scale and its denominator; one or two beside a figure, never a row of four |
| CompareBar | Stacked horizontal bars comparing one measure across rows |
| BlockMap | One square per item, clustered and grouped, colored by state |
| Meter | A ring showing a share of a whole; set side by side for before/after |
| StepFlow | Numbered process steps with arrows and what each leaves behind |
| Timeline | A vertical event log with kind-colored dots |
| Legend | Swatches and plain labels above the figures that share them |
| Tabs | Segmented tabs for up to five top-level sections; they wrap, never scroll sideways |
| ListDetail | A sticky list of selectable items beside a detail pane, for more than five destinations |
| DecisionRecord | The header of a decision: overline, status pill, title and the decision callout; options tables tint the chosen row |
| ActorSteps | A numbered vertical step list that names who acts at each step |

All components are plain CSS in `components/bundle.css` with a `dp-` prefix. Wrap a page in `.dp-root` to get the base font, color and focus ring.

## Fonts and licenses

Geist and Geist Mono (Vercel) are SIL Open Font License 1.1 and load from Google Fonts. The Figtree and JetBrains Mono files under `fonts/` belong to the earlier version of DevPin and are no longer used.
