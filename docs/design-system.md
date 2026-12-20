# Loredesk design system

The visual language of Loredesk: a calm, dense tool where agents and humans share knowledge and work. Linear's density and keyboard-first feel, Stripe's precision and indigo. Light first, dark as an equal.

Source of truth for the web UI (`packages/ui`), the README, the docs site and any template or screenshot. All values below are the ones used in the reference designs.

---

## 1. Brand

### Logo: Turning pages

Turning pages on a desk, seen from the side. The front page draws a check, the pages behind are still turning. Knowledge and finished work in one stroke.

| File | Use |
|---|---|
| `loredesk-icon.svg` | Default app icon, favicon, avatars. Ink tile. |
| `loredesk-icon-indigo.svg` | On dark or busy backgrounds, where the ink tile disappears. |
| `loredesk-icon-animated.svg` | README header, splash. Pages fan out and settle; respects `prefers-reduced-motion`. |
| `loredesk-mark.svg` | Mark without tile, indigo, on light backgrounds. |
| `loredesk-mark-white.svg` | Mark without tile, white, on photos and dark surfaces. |
| `loredesk-logo.svg` | Horizontal lockup for light backgrounds. Wordmark outlined. |
| `loredesk-logo-dark.svg` | Horizontal lockup for dark backgrounds. |
| `favicon.svg` | Browser tab. |

**Wordmark:** always lowercase `loredesk`. `lore` in Inter Semibold (600), `desk` in Inter Regular (400), tracking −3.5%. Never retype it in another font; use the outlined SVG.

**Clear space:** at least one quarter of the icon's height on every side.

**Minimum size:** icon 16 px. Below 24 px the turning pages fade into the check, which is intended: the small icon is a clean check on ink.

**Don't:** recolor the tile outside the palette, add shadows or gradients, rotate the mark, put the ink tile on a near-black background (use the indigo icon), stretch the lockup, set the wordmark in capitals.

### Secondary symbol

The crescent (moon) is reserved for sleep mode: the Dream journal nav item, the sleeper agent status, sleep reports. It is never used as the logo.

---

## 2. Color

### Core tokens

| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg-page` | `#FBFBFC` | `#0E0E12` | Page canvas |
| `--bg-surface` | `#FFFFFF` | `#15161E` | Cards, detail panes, inputs |
| `--bg-sidebar` | `#F5F5F8` | `#111218` | Sidebar, filter rails |
| `--bg-subtle` | `#F0F0F4` | `#1C1D28` | Segmented control active, chips |
| `--bg-hover` | `#F4F4F7` | `#1E202C` | Row hover |
| `--bg-active` | `#E9E9EF` | `#252736` | Active nav item |
| `--bg-selected` | `#F0F0FD` | `rgba(91, 91, 214, 0.14)` | Selected row, selected option |
| `--border` | `#E6E6EB` | `rgba(255, 255, 255, 0.09)` | Default 1 px hairline |
| `--border-control` | `#E2E2E8` | `rgba(255, 255, 255, 0.14)` | Buttons, inputs, chips |
| `--border-soft` | `#EFEFF3` | `rgba(255, 255, 255, 0.06)` | Dividers inside cards |
| `--border-selected` | `#DCDBF8` | `rgba(124, 124, 245, 0.42)` | Selected row outline |
| `--text` | `#16161D` | `#F2F3F7` | Primary text, headings |
| `--text-body` | `#26262E` | `#D8DAE5` | Long-form body |
| `--text-strong-2` | `#3A3A44` | `#C2C5D4` | Nav labels, list items |
| `--text-secondary` | `#4A4A55` | `#A6AABF` | Descriptions |
| `--text-muted` | `#62626C` | `#8B90A6` | Meta, timestamps, labels (passes 4.5:1 on surface) |
| `--text-faint` | `#9A9AA5` | `#5C6073` | Decorative only, never for readable text |
| `--accent` | `#5B5BD6` | `#5B5BD6` | Primary buttons, selection, focus, counts |
| `--accent-text` | `#3B39B5` | `#B4B3FF` | Agent ids, accent labels |
| `--link` | `#4F4DD1` | `#A9A8FF` | Links |
| `--on-accent` | `#FFFFFF` | `#FFFFFF` | Text on accent |
| `--ink` | `#16161D` | `#16161D` | Logo tile |

### Status

| Meaning | Text | Background | Border | Dark text | Dark background | Dark border |
|---|---|---|---|---|---|---|
| Urgent / danger | `#A3360F` | `#FDEDE6` | `#F3C4B5` | `#FDA4AF` | `rgba(244, 63, 94, 0.13)` | `rgba(244, 63, 94, 0.30)` |
| High / waiting on a human | `#8A5300` | `#FFF4DE` | `#F2D59B` | `#FDBA74` | `rgba(251, 146, 60, 0.12)` | `rgba(251, 146, 60, 0.28)` |
| Waiting banner | `#7A4A00` | `#FFF7E8` | `#F5DDB0` | `#FCD34D` | `rgba(245, 158, 11, 0.10)` | `rgba(245, 158, 11, 0.28)` |
| Done / published / ready | `#176B40` | `#E6F5EC` | `#BFE5CE` | `#6EE7B7` | `rgba(16, 185, 129, 0.12)` | `rgba(16, 185, 129, 0.28)` |
| Review / accent badge | `#3B39B5` | `#ECEBFC` | `#DCDBF8` | `#B4B3FF` | `rgba(91, 91, 214, 0.18)` | `rgba(124, 124, 245, 0.32)` |
| Story / info | `#1F5FB8` | `#E8F1FD` | `#BFD6F8` | `#7DD3FC` | `rgba(56, 189, 248, 0.12)` | `rgba(56, 189, 248, 0.28)` |
| Epic | `#6B2FBF` | `#F2EAFD` | `#D8C2F5` | `#D8B4FE` | `rgba(168, 85, 247, 0.14)` | `rgba(192, 132, 252, 0.32)` |
| Diff removed | `#9B1C1C` | `#FDECEC` | `#F0C4C4` | `#FDA4AF` | `rgba(244, 63, 94, 0.12)` | `rgba(244, 63, 94, 0.32)` |
| Diff added | `#176B40` | `#E8F6EE` | – | `#6EE7B7` | `rgba(16, 185, 129, 0.12)` | – |

Status dots (8 px): working `#1F9D5C` (dark `#34D399`), claimed or in progress `#2F7BE5` (dark `#38BDF8`), asleep or sleeper `#5B5BD6`, idle = 1.5 px ring `#9A9AA5` (dark `#6B7085`), blocked `#F5A524` (dark `#FBBF24`), stale `#A3360F` (dark `#FB7185`).

### Graph palette (folders)

Six categorical colors, distinct in both hue and lightness:

- **Light (on `#FFFFFF`):** `#5B5BD6` indigo · `#E5743B` orange · `#1F9D5C` green · `#C2398F` magenta · `#2F7BE5` blue · `#B08918` ochre (root `#64748B`)
- **Dark (on `#0E0E12`):** `#818CF8` luminous indigo · `#F59E6B` apricot-coral · `#34D399` mint emerald · `#E879A8` orchid-rose · `#56B4F9` sky-azure · `#EAB354` champagne-gold (root `#8B90A6`)

Unselected nodes drop to 60% opacity; links are `#D5D5DD` (cross-folder `#E6E6EB`; dark `#2E3142`, cross-folder `#212330`), highlighted links `#5B5BD6` (dark `#818CF8`).

---

## 3. Typography

| Role | Font | Size / line height | Weight |
|---|---|---|---|
| Page title | Inter | 22 / 1.3, −1% | 600 |
| Document title | Inter | 30 / 1.2, −2% | 600 |
| Section heading | Inter | 18 / 1.4 | 600 |
| Card title, task title | Inter | 14–16 / 1.4 | 500–600 |
| Body (app) | Inter | 13 / 1.5 | 400 |
| Body (documents) | Inter | 15 / 1.7 | 400 |
| Meta, labels | Inter | 12 / 1.5 | 400–500 |
| Smallest | Inter | 11 / 1.4 | 500–600 (badges only) |
| Identifiers | JetBrains Mono | 11–12 | 400–500 |

- **Mono means machine.** Concept ids (`company/pricing`), task ids (`t-3m9xka`), change ids (`c-193`), actor ids (`agent:sales`, `human:patryk`), branches and keyboard shortcuts are always JetBrains Mono. Human-readable titles never are.
- Sentence case everywhere. No all caps; section labels use 12 px, weight 500, `--text-muted`, letter spacing +2%.
- Mobile body text is 14–15 px; task titles 16 px.

---

## 4. Space, radius, borders

**Spacing scale (px):** 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 28, 32, 48. Default gaps: 8 inside controls, 12–16 between elements, 22–24 between sections, 24 page padding (desktop), 16 (mobile).

**Radius:**

| Token | Value | Use |
|---|---|---|
| `--r-xs` | 4 px | Badges, inline code |
| `--r-sm` | 6 px | Nav items, small chips |
| `--r-md` | 7–8 px | Buttons, inputs, list rows |
| `--r-lg` | 10 px | Cards, panels, forms |
| `--r-xl` | 12–14 px | Mobile cards, large controls, logo tile at 48 px |
| `--r-2xl` | 16 px | Showcase cards |

**Borders:** 1 px hairlines everywhere; 2 px only for the selected or recommended state. **No shadows**, no gradients. Depth comes from surface color steps and borders.

---

## 5. Iconography

Inline SVG, outline, `stroke-width: 1.4`, round caps and joins, `currentColor`. Sizes: 14 px in inputs, 16 px in nav, 16–18 px in banners, 22 px in the mobile tab bar. Decorative icons get `aria-hidden="true"`; icon-only buttons get `aria-label`. No emoji in the UI.

---

## 6. Components

**Button**
- Primary: `--accent` fill, white text, 500 weight, height 32 (dense) / 36 (forms) / 44–50 (mobile), radius 7–8 / 10–12 mobile. One primary per view.
- Secondary: surface fill, `--border-control`, `--text`.
- Destructive: surface fill, border `#F0C4C4`, text `#9B1C1C`, weight 500 (e.g. "Revert whole night").

**Badge:** 11 px, weight 600, radius 4, padding 1×6, colors from the status table. Used for priority (Urgent, High), kind (Epic, Story, Task), state (Ready, Published, Draft) and concept type.

**Identifier chip:** mono 12 px, `--border-control`, radius 7, padding 5×10, optional version (`v14`) in `--text-muted` and a draft badge.

**Nav item:** 13 px, height ~30, radius 6, icon 16 px + label + optional count pill (accent fill, white, radius 10). Active: `--bg-active`, weight 500.

**Task row (list):** padding 12, radius 8, three lines: badges and id with time on the right; title 14 px / 500; meta 12 px with the agent id in `--accent-text` mono. Selected: `--bg-selected` + `--border-selected`.

**Waiting banner:** the signature component. Shows who is blocked on the human: clock icon, bold "agent:x is waiting.", the blocked task, its id on the right. Amber tones from the status table, radius 8 (12 on mobile).

**Decision options:** real radio inputs inside labelled boxes, radius 8 (12 on mobile, min height 50), selected = 1–1.5 px `--accent` border + `--bg-selected`. `accent-color: #5B5BD6` on all inputs.

**Metric tile:** surface, `--border-control`, radius 10, label 12 px muted, value 22–24 px / 600.

**History row and diff:** version in mono 500, message, then `actor · change id · age` in muted. Diff lines are mono 12 / 1.7 on the diff colors.

**Segmented control:** 12–13 px, 1 px border, active segment `--bg-subtle` + 500 weight. Mobile: track `#EEEEF2`, active segment white with border, radius 8 inside 10.

**Mobile tab bar:** 4 items, 22 px icons, 11 px labels, active `--accent`, count badge top-right of the icon, height 78 including safe area.

**Graph:** node size = salience, line width = link weight, color = folder, orphans = dashed ring, selected node = 2.5 px accent ring, labels mono 14 px with a 5 px surface halo.

---

## 7. Identity of actors

- **Agents** are always shown by their id in mono, accent text: `agent:sales`. A status dot tells what they are doing.
- **Humans** get an initials avatar (circle, `#E7E6FB` fill, `#3B39B5` text) and their display name; their id (`human:patryk`) appears in mono only where precision matters.
- The UI never gives agents faces, avatars or personas.

---

## 8. Motion

- Default transition 150 ms ease-out for hover and selection; 300 ms for dimming in the graph.
- **Turning pages** (logo motion): ghost pages rotate from 28° to 0° with a 80 ms stagger while the front stroke draws, 1–1.4 s, `cubic-bezier(.2,.8,.2,1)`. Used for loading while an agent works, the success moment when a human sends an answer, and the README header.
- Everything respects `prefers-reduced-motion: reduce` (no animation, final frame shown).

---

## 9. Accessibility

- Text contrast at least 4.5:1, including 11–12 px meta text; `--text-faint` is never used for readable text.
- Status is never color only: every status has a word (Urgent, Ready, Blocked) or a shape (dot, ring, dashed ring).
- Real `<button>`, `<a href>`, `<label>` + `<input>` everywhere; visible focus ring 2 px `--accent` with 2 px offset.
- Touch targets at least 44 px on mobile.

---

## 10. Voice

- UI copy in English, sentence case, short. Verbs on buttons: "Send answer", "Revert whole night", "Review 3 drafts".
- Name the waiting party: "agent:sales is waiting" beats "Pending approval".
- Explain agent actions with a reason: every sleep operation shows its `why`.

---

## CSS variables

```css
:root {
  --bg-page:#FBFBFC; --bg-surface:#FFFFFF; --bg-sidebar:#F5F5F8; --bg-subtle:#F0F0F4;
  --bg-hover:#F4F4F7; --bg-active:#E9E9EF; --bg-selected:#F0F0FD;
  --border:#E6E6EB; --border-control:#E2E2E8; --border-soft:#EFEFF3; --border-selected:#DCDBF8;
  --text:#16161D; --text-body:#26262E; --text-strong-2:#3A3A44; --text-secondary:#4A4A55;
  --text-muted:#62626C; --text-faint:#9A9AA5;
  --accent:#5B5BD6; --accent-text:#3B39B5; --link:#4F4DD1; --on-accent:#FFFFFF; --ink:#16161D;
  --font-sans:"Inter", system-ui, sans-serif; --font-mono:"JetBrains Mono", ui-monospace, monospace;
  --r-xs:4px; --r-sm:6px; --r-md:8px; --r-lg:10px; --r-xl:12px; --r-2xl:16px;
}
[data-theme="dark"] {
  --bg-page:#0E0E12; --bg-surface:#15161E; --bg-sidebar:#111218; --bg-subtle:#1C1D28;
  --bg-hover:#1E202C; --bg-active:#252736; --bg-selected:rgba(91, 91, 214, 0.14);
  --border:rgba(255, 255, 255, 0.09); --border-control:rgba(255, 255, 255, 0.14);
  --border-soft:rgba(255, 255, 255, 0.06); --border-selected:rgba(124, 124, 245, 0.42);
  --text:#F2F3F7; --text-body:#D8DAE5; --text-strong-2:#C2C5D4; --text-secondary:#A6AABF;
  --text-muted:#8B90A6; --text-faint:#5C6073;
  --accent-text:#B4B3FF; --link:#A9A8FF;
  color-scheme: dark;
}
```
