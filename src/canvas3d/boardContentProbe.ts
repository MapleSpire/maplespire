// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Olivier Albertini
//
// This file is part of MapleSpire.
// MapleSpire is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// MapleSpire is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.

import * as THREE from 'three'
import type { Text } from 'troika-three-text'
import { INTER_CAP_EM } from './labelLegibility'
import type { Scene3dProbe } from './scene3dProbe'
import type { LabelPosition, NodeSolid } from './connLabelLayout'
import type { LabelShow } from './connLabelPlacement'
import type { InkView } from './inkProjection'

interface Connections {
  layer: THREE.Group
  lines: InkView['lines']
  texts: readonly Text[]
  plates: readonly {
    connId: string
    fullText: string
    plate: THREE.Mesh
    text: Text
    shown: LabelShow
    k: number
    spots: readonly LabelPosition[]
  }[]
  selected: ReadonlySet<string>
  hovered: string | null
  growth: ReturnType<Scene3dProbe['textLegibility']>['growth']
}

interface BoardView {
  scene: THREE.Scene
  root: THREE.Group
  canvas: HTMLCanvasElement
  camera: THREE.PerspectiveCamera
  nodes: ReadonlyMap<string, THREE.Group>
  fitBoxes: () => { id: string; corners: { x: number; y: number; z: number }[] }[]
  solids: () => readonly NodeSolid[]
  /** Routing replaces the layer and its plates. Read them together at probe time. */
  connections: () => Connections
}

function worldWire({ lines, layer }: Connections, id: string) {
  return (lines.get(id) ?? []).map((p) => {
    const w = new THREE.Vector3(p.x, p.y, p.z).applyMatrix4(layer.matrixWorld)
    return { x: w.x, y: w.y, z: w.z }
  })
}

/** Read-only measurements for the browser suite. Keep them separate from drawing. */
export function boardContentProbe(board: BoardView) {
  function strings(key: 'shadowShape' | 'techIcon' | 'accentBar') {
    const values: string[] = []
    board.root.traverse(({ userData }) => {
      if (typeof userData[key] === 'string') values.push(userData[key])
    })
    return values
  }

  return {
    shadowInfo: () => strings('shadowShape'),
    techIcons: () => strings('techIcon'),
    accentBars: () => strings('accentBar'),
    nodeIds: () => [...board.nodes.keys()],
    textLegibility: () => {
      // the projected CAP HEIGHT (css px) of every node title on screen
      // and every connection label: the glyph's up axis (local +y) taken
      // through the text's own world matrix and projected at its anchor
      // (world −Z: the card title and the drum's floor-tag name lie flat)
      const cam = board.camera
      cam.updateMatrixWorld()
      board.scene.updateMatrixWorld()
      const rect = board.canvas.getBoundingClientRect()
      const a = new THREE.Vector3()
      const b = new THREE.Vector3()
      const capPx = (t: Text): number => {
        a.set(0, 0, 0).applyMatrix4(t.matrixWorld)
        b.set(0, (t.fontSize as number) * INTER_CAP_EM, 0).applyMatrix4(t.matrixWorld)
        a.project(cam)
        b.project(cam)
        return Math.hypot(((b.x - a.x) / 2) * rect.width, ((b.y - a.y) / 2) * rect.height)
      }
      const titles: { id: string; kind: 'card' | 'store'; capPx: number }[] = []
      for (const [id, unit] of board.nodes) {
        for (const child of unit.children) {
          const store = child.userData.storeTag === 'text'
          if (!child.visible || !(store || child.userData.cardContentRole === 'title')) continue
          titles.push({ id, kind: store ? 'store' : 'card', capPx: capPx(child as Text) })
        }
      }
      const { texts, growth } = board.connections()
      const labels = texts.filter((t) => t.visible).map((t) => ({ text: String(t.text), capPx: capPx(t), k: t.scale.x }))
      return { titles, labels, growth: { ...growth, labels: growth.labels.map((l) => ({ ...l })) } }
    },
    nodeScreenBoxes: () => {
      const rect = board.canvas.getBoundingClientRect()
      const cam = board.camera
      cam.updateMatrixWorld()
      const v = new THREE.Vector3()
      return board.fitBoxes().map(({ id, corners }) => {
        let x0 = Infinity
        let y0 = Infinity
        let x1 = -Infinity
        let y1 = -Infinity
        for (const c of corners) {
          v.set(c.x, c.y, c.z).project(cam)
          const sx = rect.left + ((v.x + 1) / 2) * rect.width
          const sy = rect.top + ((1 - v.y) / 2) * rect.height
          x0 = Math.min(x0, sx)
          y0 = Math.min(y0, sy)
          x1 = Math.max(x1, sx)
          y1 = Math.max(y1, sy)
        }
        return { id, x: x0, y: y0, w: x1 - x0, h: y1 - y0 }
      })
    },
    nodeFaces: () => {
      // what each node's face shows right now (USER REGRESSION
      // 2026-10-10: the far-title mode had replaced every card's face at
      // the wide framing — Inter 700 at up to 34, no badge, no subtitle —
      // and the drums' names had moved onto the drum in bold). Per node:
      // its title text block (the card name, or the drum's floor-tag
      // name) with font / size / visibility, its technology / type badge
      // (shown? scale?), and any text block in a font the base design
      // never used for a node face.
      const BASE_FONTS = new Set(['inter400', 'inter600'])
      const out: {
        id: string
        kind: 'card' | 'store'
        hasTech: boolean
        title: { font: string; size: number; visible: boolean } | null
        badge: { visible: boolean; scale: number } | null
        typeVisible: boolean
        foreignFonts: string[]
      }[] = []
      for (const [id, unit] of board.nodes) {
        let title: { font: string; size: number; visible: boolean } | null = null
        let badge: { visible: boolean; scale: number } | null = null
        let typeVisible = false
        const foreignFonts: string[] = []
        for (const child of unit.children) {
          const font = child.userData.fontId as string | undefined // text.makeText
          if (font !== undefined && !BASE_FONTS.has(font)) foreignFonts.push(font)
          if (child.userData.cardContentRole === 'title' || child.userData.storeTag === 'text') {
            title = { font: font ?? '?', size: (child as Text).fontSize as number, visible: child.visible }
          }
          if (child.userData.cardContentRole === 'typeBadgeText') typeVisible = child.visible && child.scale.x > 0
          if (child.userData.cardContentRole === 'icon' || child.userData.drumBadge === true) {
            badge = { visible: child.visible, scale: child.scale.x }
          }
        }
        out.push({
          id,
          kind: unit.userData.nodeKind === 'store' ? 'store' : 'card',
          hasTech: unit.userData.hasTech === true,
          title,
          badge,
          typeVisible,
          foreignFonts,
        })
      }
      return out
    },
    labelScreenInfo: () => {
      // every lit connection label plate's four corners as DRAWN (its
      // geometry box through its own world matrix — scale and lift
      // included), and every node solid's points, through the LIVE
      // camera in client css px (quality pass "labels")
      const rect = board.canvas.getBoundingClientRect()
      const cam = board.camera
      cam.updateMatrixWorld()
      board.scene.updateMatrixWorld()
      const v = new THREE.Vector3()
      const proj = (x: number, y: number, z: number) => {
        v.set(x, y, z).project(cam)
        return { x: rect.left + ((v.x + 1) / 2) * rect.width, y: rect.top + ((1 - v.y) / 2) * rect.height }
      }
      const labels = board.connections().plates
        .filter((s) => s.plate.visible && s.text.visible)
        .map((s) => {
          const g = s.plate.geometry
          if (!g.boundingBox) g.computeBoundingBox()
          const bb = g.boundingBox!
          const pts = [
            [bb.min.x, bb.min.z],
            [bb.max.x, bb.min.z],
            [bb.max.x, bb.max.z],
            [bb.min.x, bb.max.z],
          ].map(([x, z]) => {
            const w = new THREE.Vector3(x, bb.max.y, z).applyMatrix4(s.plate.matrixWorld)
            return proj(w.x, w.y, w.z)
          })
          return { connId: s.connId, text: String(s.text.text), k: s.text.scale.x, pts }
        })
      const nodes = board.solids().map((n) => ({ id: n.id, kind: n.kind, pts: n.pts.map((p) => proj(p.x, p.y, p.z)) }))
      return { labels, nodes }
    },
    storeTagInfo: () => {
      // each drum's floor tag (storeTagRect): its plate's four top
      // corners in WORLD space as drawn, its text and whether both show
      // (LOD) — the harness frames each one and gates it whole on the
      // canvas and clear of every node on screen (quality pass "labels"
      // round 2: 'PostgreSQL' / 'Elasticsearch' tucked under the drums)
      board.scene.updateMatrixWorld()
      const out: { id: string; text: string; visible: boolean; corners: { x: number; y: number; z: number }[] }[] = []
      for (const [id, unit] of board.nodes) {
        const plate = unit.children.find((c) => c.userData.storeTag === 'plate') as THREE.Mesh | undefined
        const text = unit.children.find((c) => c.userData.storeTag === 'text') as Text | undefined
        if (!plate || !text) continue
        const g = plate.geometry
        if (!g.boundingBox) g.computeBoundingBox()
        const bb = g.boundingBox!
        const corners = [
          [bb.min.x, bb.min.z],
          [bb.max.x, bb.min.z],
          [bb.max.x, bb.max.z],
          [bb.min.x, bb.max.z],
        ].map(([x, z]) => {
          const w = new THREE.Vector3(x, bb.max.y, z).applyMatrix4(plate.matrixWorld)
          return { x: w.x, y: w.y, z: w.z }
        })
        out.push({ id, text: String(text.text), visible: plate.visible && text.visible, corners })
      }
      return out
    },
    connLabelStates: () => {
      // what each lit label shows at the current framing (whole,
      // abbreviated, hidden), whether hover / selection forces it whole,
      // and its own cable's centreline in WORLD space — the harness
      // hovers a hidden label's wire with the real pointer
      board.scene.updateMatrixWorld()
      const current = board.connections()
      return current.plates.map((s) => ({
        connId: s.connId,
        text: s.fullText,
        state: s.shown.state,
        shown: s.shown.text,
        drawn: s.plate.visible && s.text.visible,
        textNow: String(s.text.text),
        hovered: current.hovered === s.connId,
        selected: current.selected.has(s.connId),
        k: s.k,
        spots: s.spots.length,
        wire: worldWire(current, s.connId),
      }))
    },
    connLabelWireInfo: () => {
      // each visible lit label plate's WORLD centre as drawn (its geometry
      // box through its own world matrix — scale and lift included), its
      // drawn half extents, and its own line's centreline as built (the
      // ribbon's samples, layer-local -> world). Quality pass
      // "labels" round 2: the harness gates plate-to-own-wire distance.
      board.scene.updateMatrixWorld()
      const current = board.connections()
      return current.plates
        .filter((s) => s.plate.visible && s.text.visible)
        .map((s) => {
          const g = s.plate.geometry
          if (!g.boundingBox) g.computeBoundingBox()
          const bb = g.boundingBox!
          const c = new THREE.Vector3((bb.min.x + bb.max.x) / 2, bb.max.y, (bb.min.z + bb.max.z) / 2).applyMatrix4(s.plate.matrixWorld)
          const sx = new THREE.Vector3()
          s.plate.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), sx)
          const wire = worldWire(current, s.connId)
          return {
            connId: s.connId,
            text: String(s.text.text),
            k: s.text.scale.x,
            centre: { x: c.x, y: c.y, z: c.z },
            halfW: ((bb.max.x - bb.min.x) * sx.x) / 2,
            halfH: ((bb.max.z - bb.min.z) * sx.z) / 2,
            wire,
          }
        })
    },
    /** Debug/e2e: the expand glyph's world center + LOD visibility on a
     * node (Model Viewer drill affordance) — read-only, so tests can aim
     * a REAL click at the right pixels. */
    expandGlyphInfo: (id: string) => {
      const g = board.nodes.get(id)
      if (!g) return null
      board.scene.updateMatrixWorld()
      let out: { x: number; y: number; z: number; visible: boolean } | null = null
      g.traverse((obj) => {
        if (obj.userData.expandGlyph) {
          const p = new THREE.Vector3()
          obj.getWorldPosition(p) // plate origin = its top-left corner
          out = { x: p.x + 13, y: p.y, z: p.z + 13, visible: obj.visible }
        }
      })
      return out
    },
    /** Debug/e2e: renderer-neutral card-content anchors mapped onto the
     * 3D card's X/Z plane. All identity roles must share the centre X. */
    cardContentInfo: (id: string) => {
      const unit = board.nodes.get(id)
      if (!unit) return []
      const items: Array<{
        role: string
        x: number
        z: number
        lineCount?: number
        fontSize?: number
        truncated?: boolean
        text?: string
      }> = []
      unit.traverse((obj) => {
        const role = obj.userData.cardContentRole
        const anchor = obj.userData.cardContentAnchor as { x?: number; z?: number } | undefined
        if (typeof role === 'string' && typeof anchor?.x === 'number' && typeof anchor.z === 'number') {
          items.push({
            role,
            x: anchor.x,
            z: anchor.z,
            lineCount: typeof obj.userData.cardContentLineCount === 'number'
              ? obj.userData.cardContentLineCount
              : undefined,
            fontSize: typeof obj.userData.cardContentFontSize === 'number'
              ? obj.userData.cardContentFontSize
              : undefined,
            truncated: typeof obj.userData.cardContentTruncated === 'boolean'
              ? obj.userData.cardContentTruncated
              : undefined,
            text: typeof (obj as Text).text === 'string' ? (obj as Text).text : undefined,
          })
        }
      })
      return items
    },
  } satisfies Pick<Scene3dProbe,
    | 'nodeIds' | 'nodeFaces' | 'nodeScreenBoxes' | 'expandGlyphInfo' | 'cardContentInfo' | 'storeTagInfo'
    | 'textLegibility' | 'labelScreenInfo' | 'connLabelStates' | 'connLabelWireInfo'
    | 'shadowInfo' | 'techIcons' | 'accentBars'
  >
}
