# Creating a theme plugin

This guide shows how to build a **community theme** for the diagram canvas. A
theme is a small TypeScript module that draws the canvas your way — boxes,
connections, groups, backgrounds — using the **Theme SDK**.

Where the shop is enabled, platform administrators can open **Item Shop →
Community → Create theme**. The editor compiles your code and renders a live
preview. Browsing the gallery does not start a community theme worker.
Select **Live preview** on a card to run that preview.

## Gallery permissions and upgrades

The [gallery routes](../server/src/themeRoutes.ts) apply to the whole instance.
Only an active platform administrator using their own account can publish or
replace a theme. Organization administrators have no special gallery access.
All writes require `AUTH=on`. Impersonation sessions and the `off` and `dual`
modes are read-only. The author field credits the creator. The separate
publisher tag identifies the publishing account without disclosing its email.

- Before upgrading, suspend gallery traffic to older replicas and back up the
  database. The migration leaves existing rows in `theme_plugins` at revision
  zero. They are excluded from the list and individual downloads. Compare
  their contents with a trusted source before republishing. The first
  publication replaces the legacy fields. Review existing browser installs
  separately, since they remain available offline.
- Each publication records a new revision with its publisher, timestamp,
  content digest and full payload in `theme_revisions`. The corresponding
  `theme.published` audit event records the account, revision and digest.
  To restore a visible theme, review a trusted archived payload and publish it
  again with a higher plugin version so installed copies can opt into the update.
- Installation receipts and reports include the displayed `revision` in the
  JSON body. Each account counts once per theme for installs and once per
  revision for reports. Five distinct reports hide the theme from both reads
  and block republication. The server limits each account to 30 report
  requests per hour. A platform operator must investigate a hidden theme
  before reinstating it. Keep it hidden during review. If the archived
  revision is unsafe, publish the reviewed replacement under a new id.

---

## How themes run

- Built-in 2D themes draw on the main thread. Community code runs in a
  separate worker. Bundle everything the theme needs. The worker disables
  network and storage APIs and draws on an offscreen canvas.
- The editor allows [five seconds for initialization](../src/plugins/sandbox/snapshot.ts).
  A failed start releases the 2D overlay and worker. The diagram and interface
  temporarily use Studio in the current light or dark mode. The saved choice
  stays on the diagram. Choose **Retry** in diagram settings to try again,
  or install a corrected revision.
- Once a worker is ready, a watchdog detects a stalled worker. An isolated
  drawing error skips the hook for that item. Pair each `save()` with a
  `restore()` even on an error.
- In 3D the worker returns drawing specifications. The editor and model viewer
  share [the scene lifecycle](../src/themes/useSceneTheme.ts). When a 3D hook
  is unavailable, the board uses the geometry derived from the base look.

---

## The shape of a theme

```ts
import { defineTheme } from '@theme/sdk'

export default defineTheme({
  meta: {
    id: 'community:yourname:blueprint', // community:<author>:<slug>
    name: 'Blueprint',
    version: '1.0.0',                    // semver
    trust: 'community',
    sdkVersion: '1.0.0',                 // SDK you target
  },

  // Optional draw hooks (any subset). See "Seams" below.
  object: {
    mode: 'replace',
    draw(d, a) { /* draw object `a` with surface `d` */ },
  },
})
```

`defineTheme` checks that the plugin is an object with a string `meta.id`.
The worker compiles the module. Installation checks the metadata and base
look against the [SDK v1 drawing fields](../src/plugins/sdk/skinSchema.ts)
and [validation rules](../src/plugins/schema.ts).

---

## Seams (the hooks you can implement)

The engine renders the diagram in a fixed order and calls your matching hook at
each **seam**. Implement only the ones you need.

| Seam | Space | What it draws |
|---|---|---|
| `background` | screen | the canvas backdrop (behind everything) |
| `grid` | world | the dotted grid |
| `group` | world | group containers |
| `connectionLine` | world | connection curves |
| `object` | world | the object boxes |
| `connectionOverlay` | world | arrowheads / anchors on top of lines |
| `selection` | world | decoration drawn right after each group and each object, selected or not: test `a.target.state.selected` |
| `screenOverlay` | screen | a screen‑space overlay on top (e.g. scan lines) |

Each hook has a **mode**:

- `'replace'` — you own this primitive; the engine **skips** its default. Use
  this for a full reskin.
- `'pre'` — draw **before** the engine's default (underneath it).
- `'post'` — draw **after** the engine's default (on top).

```ts
object: {
  mode: 'replace',
  draw(d, a) { /* ... */ },
}
```

> A community theme draws on an overlay **above** the canvas. `'post'` therefore
> also covers the engine's text and icons, and `'pre'` cannot go underneath: it
> behaves like `'post'`.
>
> In a community theme, a `replace` hook makes the engine suppress its own base
> primitive so your overlay owns those pixels. World‑space hooks are drawn with
> the live pan/zoom already applied — use world coordinates from `a`.

---

## The drawing surface `d`

`d` is a Canvas‑2D‑like surface. Common calls:

```ts
d.save(); d.restore()
d.beginPath(); d.moveTo(x, y); d.lineTo(x, y); d.closePath()
d.rect(x, y, w, h); d.roundRect(x, y, w, h, r); d.arc(cx, cy, r, a0, a1)
d.bezierCurveTo(c1x, c1y, c2x, c2y, x, y)
d.fill(); d.stroke(); d.clip()
d.fillRect(x, y, w, h); d.fillText(text, x, y)
d.translate(x, y); d.rotate(rad); d.scale(sx, sy)
d.setLineDash([5, 4])
d.fillStyle = '#38bdf8'; d.strokeStyle = '#7dd3fc'; d.lineWidth = 2
d.globalAlpha = 0.5; d.shadowColor = '#000'; d.shadowBlur = 8
d.font = '600 12px monospace'; d.textAlign = 'center'; d.textBaseline = 'middle'
const g = d.createLinearGradient(x0, y0, x1, y1); g.addColorStop(0, '#000')
```

Only safe colors are accepted (hex/`rgb()`/`hsl()` and a few keywords) — no
`url()`/`image-set()`.

---

## What each hook receives (`a`)

Every hook gets a `ctx` (the per‑frame `RenderContext`) plus item data.

`ctx`:

```ts
ctx.timeMs       // monotonic time for animation
ctx.fastMode     // true while panning/zooming — SKIP heavy work when true
ctx.viewport     // { x, y, scale }
ctx.canvas       // { width, height } in CSS px
ctx.rng(seedKey) // deterministic PRNG factory (stable per key)
```

`object` hook — `a`:

```ts
a.id; a.type; a.name
a.geom   // { x, y, w, h, cornerRadius, cx, cy }
a.state  // { selected, hovered, external, ... }
a.fill; a.stroke; a.strokeWidth // as the engine resolved them (state applied)
```

`connectionLine` / `connectionOverlay` — `a`:

```ts
a.from   // source object edge point  { x, y }
a.to     // target object edge point  { x, y }  ← put arrowheads here
a.bezierAt(t) // point on the curve, t in [0,1]
a.state  // { hovered, highlighted, ... }
a.stroke; a.strokeWidth
```

`group` — `a`: `a.geom` (`x,y,w,h,cornerRadius`), `a.isParentWrapper`, `a.state`,
`a.fill`, `a.stroke`, `a.fillAlpha`, `a.strokeAlpha`, `a.strokeWidth` (0 = your own width),
`a.customColors`.

`selection` — `a.target`: the same `a` the `group` or `object` hook received.

---

## Animation

Return per‑frame values from `animate(timeMs)`; they appear on `ctx.anim`. When the
diagram's animations are turned off, the 2D canvas does not call `animate`, `ctx.anim`
is empty and `ctx.timeMs` only moves when something else redraws the canvas: always
give a fallback (`?? 1`), and animate from `ctx.anim` rather than `ctx.timeMs`. Keep
`isAnimating()` honest so the canvas can idle when nothing moves.

```ts
isAnimating() { return true },
animate(t) { return { pulse: 1 + Math.sin(t / 500) * 0.2 } },
object: {
  mode: 'replace',
  draw(d, a) { d.globalAlpha = a.ctx.anim.pulse ?? 1; /* ... */ },
}
```

Heavy effects must **no‑op when `ctx.fastMode` is true** (during interaction),
or the watchdog may disable your theme.

### Connection effects in built-in plugins

An official plugin can declare `connectionMotion.light` and
`connectionMotion.dark`. Illustrated themes supply the same data through
`art.motion(palette, dark)`, with the signal colour taken from `palette.signal`.
The editor chooses the style, visible connections and clock. The plugin
controls the appearance without starting a timer or accessing a renderer.

```ts
connectionMotion: {
  light: { signal: '#1789fe', rim: '#ffffff', trail: true, glow: 6 },
  dark: { signal: '#43f0ff', rim: '#ffffff', trail: true, glow: 6 },
},
```

Use `byType` for source-specific colours, `steps` for a stepped pixel marker
and `rate` for per-style speed multipliers. For example, `rate: { pulse: 0.8 }`
slows only the pulse. The skin's `connectionAnimation` still supplies highlights,
electric arcs and strand colours. Custom copies and community skins keep
their own palette and the standard motion.

The 2D prototype supplies the traveling dot and moving scenery. The other
eight styles use the same theme settings. A selected connection or an outgoing
connection of a selected item can animate. With no selection, no animation is
scheduled for these effects. Reduced motion and the diagram's animation switch
take precedence. In 3D the marker follows the cable in space or stays on the
printed line. Scenery is optional and disappears on a bare board.

---

## Example: a "blueprint" reskin

```ts
import { defineTheme } from '@theme/sdk'

export default defineTheme({
  meta: { id: 'community:demo:blueprint', name: 'Blueprint', version: '1.0.0', trust: 'community', sdkVersion: '1.0.0' },

  object: {
    mode: 'replace',
    draw(d, a) {
      const g = a.geom
      d.save()
      d.fillStyle = a.state.selected ? 'rgba(56,189,248,0.32)' : 'rgba(15,42,99,0.6)'
      d.strokeStyle = '#38bdf8'
      d.lineWidth = 2
      d.beginPath(); d.rect(g.x, g.y, g.w, g.h); d.fill(); d.stroke()
      d.fillStyle = '#e0f2fe'
      d.font = '600 12px monospace'
      d.textAlign = 'center'; d.textBaseline = 'middle'
      d.fillText(a.name, g.x + g.w / 2, g.y + g.h / 2)
      d.restore()
    },
  },

  connectionLine: {
    mode: 'replace',
    draw(d, a) {
      d.save()
      d.strokeStyle = '#1d4ed8'; d.lineWidth = 1.5; d.setLineDash([5, 4])
      d.beginPath()
      const p0 = a.bezierAt(0); d.moveTo(p0.x, p0.y)
      for (let t = 0.05; t <= 1.0001; t += 0.05) { const p = a.bezierAt(t); d.lineTo(p.x, p.y) }
      d.lineTo(a.to.x, a.to.y); d.stroke()
      // arrowhead aligned to the final approach
      const end = a.bezierAt(1)
      const ang = Math.atan2(a.to.y - end.y, a.to.x - end.x)
      const L = 9, s = 0.45
      d.setLineDash([]); d.beginPath()
      d.moveTo(a.to.x, a.to.y)
      d.lineTo(a.to.x - L * Math.cos(ang - s), a.to.y - L * Math.sin(ang - s))
      d.lineTo(a.to.x - L * Math.cos(ang + s), a.to.y - L * Math.sin(ang + s))
      d.closePath(); d.fillStyle = '#1d4ed8'; d.fill()
      d.restore()
    },
  },
})
```

---

## Publishing and updating

1. Keep the same author and name in the editor to update the same gallery id.
   The form shows the resulting id. Set `meta.version` to a higher version,
   for example `1.1.0` after `1.0.0`. Numeric versions can include a prerelease
   suffix such as `1.1.0-beta.2`.
2. Set `meta.sdkVersion` to the SDK you target. The gallery uses the host SDK
   version when the field is omitted. Both update controls reject a newer SDK
   major. Installation checks compatibility before spending credits or
   replacing the installed copy.
3. Wait for the preview to finish. Its worker returns the declared version,
   SDK target and asset manifest together with the preview image. Editing the
   source invalidates that preview for publication.
4. Select **Publish**. The server stores the supplied fields and source code.
   It does not run the plugin. A gallery preview or installation fetches the
   current revision again, including any manifest. If the revision changed or
   was withdrawn, refresh the gallery. The local copy includes the assets for
   offline use.

### Embedded 3D assets

Use `meta.assets` to map an id to an object with `kind` (`gltf` or `texture`)
and `dataUri` (embedded bytes). Ids may contain 1–64 ASCII letters, digits,
underscores, dots or hyphens. The [asset gate](../src/canvas3d/assetLimits.ts)
allows up to 512 KiB per asset and 1 MiB total, estimated from the payload.
The [server](../server/src/themes.ts) also limits the serialized manifest
to 1,500,000 characters. The [Blueprint example](../src/plugins/sandbox/sampleCommunityTheme.ts)
uses `pin`, `beacon` and `paper`.

### Interface colours and icons

The workspace follows the active diagram across pages. Its palette uses the
base look, including `connections.highlight` for the accent. Hex, RGB
(including percentages) and HSL are converted to numeric channels by the
[shared colour parser](../src/lib/colorMath.ts). A fully transparent or
contextual value such as `currentColor` uses a fallback in the interface.
The icon picker uses a portable outline for community themes. A saved icon
identifies the originating theme and glyph and retains the outline colour
when a collaborator lacks that plugin.

---

## Checklist

- [ ] `id` is `community:<author>:<slug>`
- [ ] Only `import { defineTheme } from '@theme/sdk'` (no other imports)
- [ ] No `fetch`/DOM/storage — you can't use them anyway
- [ ] Heavy passes guarded by `if (ctx.fastMode) return`
- [ ] Arrowheads drawn at `a.to`
- [ ] Looks right in the editor's live preview before publishing

---

## Built-in themes

Register a built-in theme in [the registry](../src/themes/registry.ts).
Keep its renderers in `src/themes/<id>/`.

| File | Responsibility |
|---|---|
| `index.ts` | Combines the plugin with its light and dark looks. Optional `canvas2d` holds dedicated drawing palettes and artwork. |
| `light.ts`, `dark.ts` | Provide the base `SkinConfig`. The optional `three.board` style is reserved for built-ins and stripped at community installation. |
| `plugin.ts` | Defines custom 2D or 3D hooks. Generated card hooks require a complete `CardIllustration` with `plate`, `face` and `group`. A theme with its own object hooks can supply a simpler illustration. |

The canvas, shop preview and interface use `canvasVariant` to recognize an
official look. A copy with a reused id keeps its own palette. Use
[`useThemes`](../src/themes/useThemes.ts) for lists that must react to
registration and [`useActiveTheme`](../src/themes/active.ts) for the current
workspace. [Community installation](../src/themes/community.ts) owns local
registration, replacement, removal and restoration. [The gallery client](../src/lib/themeGallery.ts)
owns the update decision and price. The [isolation tests](../src/themes/isolation.test.ts)
guard the boundaries between themes and renderers.
