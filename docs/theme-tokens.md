# Theme tokens & migration map

The app supports **light** and **dark** appearances. The `@theme` block in
`src/index.css` defines the light defaults and `:root[data-theme='dark']`
overrides them. The user's appearance setting in `src/stores/themeStore.ts`
controls `<html data-theme="…">`, including when following the operating system.

Inside the workspace, `src/components/layout/ThemeColors.tsx` applies the
selected plugin palette to the root so menus and dialogs share it too.
All workspace views follow the active diagram's theme, including the
diagram list, Drafts and the model viewer. The global selection applies
when there is no active diagram, it inherits the default, or its theme is
unavailable. Leaving the workspace restores the original properties.

`src/themes/interfaceColors.ts` derives surfaces, text, borders and accents
from the diagram palette. Community themes can supply their own
`canvas.bg`, `canvas.grid`, `groups.label` and `connections.highlight` in
hex or numeric RGB. The app normalizes the channels and adjusts contrast.
Success, warning and error states keep the app's semantic colors.

Use the **semantic token utilities** below for sidebars, toolbars, modals,
tables, panels and menus. The old literals identify the role each token
replaces. The actual colors depend on appearance and the selected plugin.

## Mapping: old literal → token utility

### Surfaces (backgrounds)
| Old | New |
| --- | --- |
| `bg-white`, `bg-[#FFFFFF]`, `bg-[#fff]` | `bg-surface-100` |
| `bg-[#F8FAFC]` (incl. `hover:bg-[#F8FAFC]`) | `bg-surface-50` |
| `bg-[#F1F5F9]` (incl. `hover:`) | `bg-surface-200` |
| `bg-[#E2E8F0]` (block fill) | `bg-surface-300` |
| `bg-[#E2E8F0]` (1px `w-px`/`h-px` divider bar) | `bg-line` |
| `bg-[#CBD5E1]` | `bg-surface-400` |
| `bg-[#EFF6FF]`, `bg-[#DBEAFE]` (selected/active blue) | `bg-accent-subtle` |
| `bg-[#0F172A]` (dark chip/button) | `bg-inverse` |
| `bg-[#1E293B]` | `bg-inverse-hover` |
| `bg-black/30`, `bg-black/40` (modal backdrop) | keep as-is |

### Text
| Old | New |
| --- | --- |
| `text-[#0F172A]`, `text-[#1E293B]` | `text-fg` |
| `text-[#334155]` | `text-fg-strong` |
| `text-[#475569]` | `text-fg-secondary` |
| `text-[#64748B]` | `text-fg-muted` |
| `text-[#94A3B8]`, `text-[#CBD5E1]` | `text-fg-subtle` |
| `text-[#3B82F6]` | `text-accent` |
| `text-[#2563EB]` | `text-accent-hover` |
| `text-white` on `bg-inverse`/`bg-[#0F172A]`/`bg-[#1E293B]` | `text-on-inverse` |
| `text-white` on accent/semantic colored bg | keep `text-white` |

### Borders / rings
| Old | New |
| --- | --- |
| `border-[#E2E8F0]`, `border-[#F1F5F9]` | `border-line` |
| `border-[#CBD5E1]` | `border-line-strong` |
| `border-[#3B82F6]` | `border-accent` |
| `border-[#2563EB]` | `border-accent-hover` |
| `ring-[#3B82F6]`, `focus:ring-[#3B82F6]` | `ring-accent` |

### Semantic (status, comments, badges)
Map status/semantic chrome colors to semantic tokens (each has a strong color, a
soft `-bg`, and a readable `-text`):
| Meaning | Strong | Soft bg | Text-on-soft |
| --- | --- | --- | --- |
| success/green/live | `*-success` | `bg-success-bg` | `text-success-text` |
| warning/amber | `*-warning` | `bg-warning-bg` | `text-warning-text` |
| error/red/down | `*-error` | `bg-error-bg` | `text-error-text` |
| info/blue | `*-info` | `bg-info-bg` | `text-info-text` |
| violet/purple | `*-violet` | `bg-violet-bg` | `text-violet-text` |

Examples: `bg-red-50 text-red-600` → `bg-error-bg text-error-text`;
`#EF4444` notification dot → `bg-error`; `#22C55E` → `bg-success`;
`#8B5CF6`/`#7C3AED`/`#EDE9FE` → violet tokens.

### Prefix-aware replacements
A substring replace on the bracket part is usually safe because the utility
prefix is preserved, e.g. replacing `bg-[#F8FAFC]`→`bg-surface-50` also fixes
`hover:bg-[#F8FAFC]`→`hover:bg-surface-50`, `group-hover:`, `active:`, etc.

## DO NOT touch (intentional colors)
- **Brand/tech colors** — e.g. `TechIconBadge` technology brand hexes (`#61DAFB`,
  `#339933`, …), domain colors.
- **Canvas/skin rendering colors** — anything passed to a 2D canvas context or
  read from a `SkinConfig` (the diagram itself is themed by skins, not tokens).
- **Rarity colors** (`rarityColors`).
- Non-color classes, layout, spacing, logic, `data-testid`s.

When a literal isn't in the table, pick the closest token by role (background vs
text vs border) and lightness. If it's a brand/canvas color, leave it.
