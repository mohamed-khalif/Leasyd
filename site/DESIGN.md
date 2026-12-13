# Leasyd — Design System
> Observability for your full stack and AI. Mission control, quietly.

**Theme:** dark-first. One cool-grey accent does the semantic work. Structure comes from hairline borders, not heavy shadows. Code and terminal output are first-class content.

Claude Code: follow this file for ALL UI work. Reuse the shared tokens and components. When building a new page, match the feel of the main page but adapt the layout to the content. It does not need to be identical.

## Colors

| Token | Value | Role |
|---|---|---|
| `--bg-base` | `#0A1220` | Page background, hero, section bands |
| `--bg-surface` | `#111A2B` | Cards, panels, inputs, terminal blocks |
| `--bg-raised` | `#18233A` | Nested or elevated panels, hover states |
| `--border` | `#26334A` | Standard borders on cards and panels |
| `--border-subtle` | `#1B2740` | Dividers inside dark sections |
| `--text-primary` | `#FFFFFF` | Headings, key text |
| `--text-secondary` | `#9AA8BF` | Body copy, descriptions |
| `--text-muted` | `#66748C` | Captions, helper text, metadata |
| `--accent` | `#B8C2D1` | Silver-grey accent for links, highlighted words, icon strokes, focus rings. NEVER a large background fill |
| `--accent-hover` | `#E2E8F0` | Hover/active state for accent text and links |
| `--success` | `#4ADE80` | Passing, healthy, available |
| `--warning` | `#FBBF24` | Degraded, slow, pending |
| `--danger` | `#F87171` | Failing, errors, alerts firing |
| `--light-card` | `#FFFFFF` | Light product preview cards floating on the dark background |

Do not introduce other chromatic colours except the syntax-highlighting colours below.

## Typography

- **Sans:** Inter (Google Fonts). Weights 400, 500, 600 only.
- **Mono:** JetBrains Mono 400 for ALL code, CLI commands, terminal output, trace IDs, log lines and metric values. Fallback: ui-monospace, Menlo, Consolas. Never let Inter render code.
- Enable `font-feature-settings: "cv11" on`.

| Role | Size | Weight | Line height | Tracking |
|---|---|---|---|---|
| Display | 56px | 400 | 1.05 | -0.03em |
| H1 | 44px | 400 | 1.15 | -0.02em |
| H2 | 32px | 500 | 1.25 | -0.01em |
| H3 | 22px | 500 | 1.35 | 0 |
| Body | 16px | 400 | 1.55 | 0 |
| Small | 14px | 400 | 1.45 | 0 |
| Label / caption | 12px | 500 | 1.4 | 0.04em, uppercase |
| Code | 12–14px mono | 400 | 1.6 | 0 |

Headlines may highlight one or two key words in `--accent`. Never use weight 700+.

## Spacing, Shape, Elevation

- Base unit 4px. Use multiples: 4, 8, 12, 16, 24, 32, 48, 64, 96.
- Page max-width 1160px, centred. Section gap 96px. Card padding 24px. Element gap 12px.
- **Radius:** buttons and inputs 10px, cards and code blocks 14px, pills 9999px. Nothing above 16px except pills.
- **Borders over shadows:** cards use `1px solid var(--border)`.
- Floating light cards: `0 24px 48px -12px rgba(0,0,0,0.35)`.
- Inset dark card: `0 4px 12px rgba(0,0,0,0.25), 0 1px 0 rgba(255,255,255,0.04) inset`.
- No gradients on UI surfaces. The only exception is a very faint radial glow of `--accent` at ~8% opacity behind the hero.

## Components

**Primary button:** white background, `--bg-base` text, 10px radius, padding 10px 20px, Inter 500 at 15px. Hover: slightly dimmed white. Reads as a lit switch on the dark canvas.

**Secondary button:** transparent, 1px `--border`, white text, same size and radius. Hover: `--bg-raised` background.

**Cards:** `--bg-surface`, 1px `--border`, 14px radius, 24px padding. Heading white 500 at 20px, body `--text-secondary`. Hover: border lightens slightly, no movement.

**Inputs:** `--bg-surface`, 1px `--border`, 10px radius, 12px 14px padding. Focus: 1px `--accent` border plus a 3px ring of `--accent` at 20% opacity.

**Status pills:** fully rounded, 4px 10px padding, 12px weight 500, 0.04em tracking. Tinted background (colour at 12% opacity) with matching text. Green for Passing, amber for Degraded, red for Failing. Environment tags (test, staging, prod) use `--bg-raised` with mono text.

**Terminal / CLI block:** `--bg-surface`, 1px `--border`, 14px radius, padding 16–24px. JetBrains Mono 12–14px, line-height 1.6. White base text. Copy icon top-right. Syntax colours:

- keywords `#D8B4FE`
- strings `#4FD785`
- numbers `#FDE047`
- functions `#BFDBFE`
- comments `#6094C1`

**Command input pill:** dark rounded container (`--bg-surface`, 1px `--border`, 12px radius) with mono install command, such as `npx leasyd init`, and a copy button. Centred below the hero CTAs as a secondary call to action.

**Light product preview cards:** white background, 14–16px radius, floating shadow. Show dashboards, traces, charts and tables in a light theme, with green and red status bars, on the dark canvas as a bright window into the product.

**Tables and logs:** no outer border, 1px `--border-subtle` row dividers, header row in label style (12px uppercase, `--text-muted`), row hover `--bg-surface`. Timestamps, trace IDs and metric values in JetBrains Mono.

**Navigation:** sticky, transparent over `--bg-base` with a bottom hairline once scrolled. Logo left, links centre (14px, 500, white), auth actions right.

**Trust logo bar:** customer logos as monochrome white or light-grey wordmarks, floating directly on the dark background. No borders or containers.

**Chat widget bubble:** fixed bottom-right circular button in `--accent` grey with a soft grey glow (`0 25px 50px -12px` at the accent colour, 40% opacity). Icon in `--bg-base`.

## Layout

- Full-width dark background, centred 1160px content.
- Hero is a centred text stack: headline, subhead, dual CTAs, then the CLI command pill. Visual anchor below or behind is a network or flow diagram of connected tool and service icons (line icons, 1.5px stroke). Do not use a mascot or character.
- Below: sections alternate between text-left and visual-right 2-column layouts, and 3-column feature card grids.
- Product preview cards span 2/3 to full width.
- Trust logo bar sits as a full-width band.
- Separate sections by subtle background shifts (`--bg-base` to `--bg-surface`), not hard dividers.
- Mobile: single column, 20px side padding, display text scales down to 36px.

## Do

- Use `--accent` for text, icons, links and focus states only.
- Use hairline borders for structure.
- Use 10px radius for controls and 14px for cards, consistently.
- Use JetBrains Mono for anything executable or machine-generated.
- Use white filled buttons for the primary action.
- Reuse existing shared components before creating new ones.

## Don't

- Don't fill large areas with the accent colour.
- Don't use heavy shadows, glows (except the chat bubble) or UI gradients.
- Don't use bold (700+) headings.
- Don't use Inter for code.
- Don't add new colours, radii or fonts.
- Don't use mascots or characters. Use line icons and product UI previews.

## CSS tokens

```css
:root {
  --bg-base: #0A1220;
  --bg-surface: #111A2B;
  --bg-raised: #18233A;
  --border: #26334A;
  --border-subtle: #1B2740;
  --text-primary: #FFFFFF;
  --text-secondary: #9AA8BF;
  --text-muted: #66748C;
  --accent: #B8C2D1;
  --accent-hover: #E2E8F0;
  --success: #4ADE80;
  --warning: #FBBF24;
  --danger: #F87171;
  --light-card: #FFFFFF;

  --syntax-keyword: #D8B4FE;
  --syntax-string: #4FD785;
  --syntax-number: #FDE047;
  --syntax-function: #BFDBFE;
  --syntax-comment: #6094C1;

  --font-sans: 'Inter', ui-sans-serif, system-ui, sans-serif;
  --font-mono: 'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace;

  --radius-control: 10px;
  --radius-card: 14px;
  --radius-pill: 9999px;

  --page-max: 1160px;
  --section-gap: 96px;
  --card-padding: 24px;
  --element-gap: 12px;
}
```
