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

/**
 * Atomic structs on real Automerge: an atomic struct reconciled by two writers that
 * neither saw the other ends as ONE writer's whole value on both replicas,
 * through every entry point that reaches it (`reconcile` of the whole
 * document — the classic pass —, `reconcileKey` — the view fast path and
 * the per-leaf pass —, `applyOwed` of a recorded change).
 */

import * as A from '@automerge/automerge'
import { describe, expect, it } from 'vitest'
import { DIAGRAM_DOC_SCHEMA } from './knownKeys'
import { applyOwed, diffDiagramDoc } from './localDocEdits'
import { reconcile, reconcileKey } from './reconcile'

type Doc = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
const box = (x: number, y: number) => ({ position: { x, y }, size: { width: 10, height: 10 } })
const decor = { packId: 'p', density: 'normal', boardStyle: 'wood', seed: 1, props: { tree: { skip: true } } }

function forked(initial: Doc) {
  const base = A.from(initial, { actor: '01'.repeat(16) as A.ActorId })
  return [A.clone(base, { actor: 'aa'.repeat(16) as A.ActorId }), A.clone(base, { actor: 'bb'.repeat(16) as A.ActorId })] as const
}

const writers: Record<string, (d: Doc, target: Doc, base: Doc) => void> = {
  'whole reconcile (classic pass)': (d, target) => reconcile(d, target, DIAGRAM_DOC_SCHEMA),
  'reconcileKey (fast path)': (d, target) => {
    for (const key of Object.keys(target)) reconcileKey(d, key, target[key], DIAGRAM_DOC_SCHEMA.fields[key as keyof typeof DIAGRAM_DOC_SCHEMA.fields])
  },
  'applyOwed of the recorded change (boot-from-server pass)': (d, target, base) => {
    applyOwed(d, diffDiagramDoc(base, target) ?? undefined, target, DIAGRAM_DOC_SCHEMA)
  },
}

describe('atomic structs on real Automerge', () => {
  for (const [name, write] of Object.entries(writers)) {
    it(`${name}: concurrent decor and box edits end as one writer's whole value, the same on both replicas`, () => {
      const base = { sceneDecor: decor, layouts: { a: box(0, 0), b: box(5, 5) } }
      let [paul, marie] = forked(base)
      const paulTarget = { sceneDecor: { ...decor, packId: 'paul' }, layouts: { a: box(20, 0), b: box(5, 5) } }
      const marieTarget = { sceneDecor: { ...decor, density: 'rich', seed: 9 }, layouts: { a: box(0, 55), b: box(5, 5) } }
      paul = A.change(paul, (d) => write(d as Doc, paulTarget, base))
      marie = A.change(marie, (d) => write(d as Doc, marieTarget, base))
      const left = plain(A.merge(A.clone(paul), marie))
      const right = plain(A.merge(A.clone(marie), paul))
      expect(left).toEqual(right)
      expect([paulTarget.sceneDecor, marieTarget.sceneDecor]).toContainEqual(left.sceneDecor)
      expect([paulTarget.layouts.a, marieTarget.layouts.a]).toContainEqual(left.layouts.a)
      // The box nobody touched is not rewritten.
      expect(left.layouts.b).toEqual(box(5, 5))
    })
  }

  it('an unchanged atomic struct is not written (no op), a changed one is assigned whole', () => {
    let doc = A.from({ sceneDecor: decor, layouts: { a: box(0, 0) } })
    const heads = A.getHeads(doc)
    doc = A.change(doc, (d) => reconcile(d, { sceneDecor: decor, layouts: { a: box(0, 0) } }, DIAGRAM_DOC_SCHEMA))
    expect(A.getHeads(doc)).toEqual(heads)
    doc = A.change(doc, (d) => reconcile(d, { sceneDecor: decor, layouts: { a: box(1, 0) } }, DIAGRAM_DOC_SCHEMA))
    // Assigned whole: the change makes a new map at the key, not a put on `x`.
    const ops = A.decodeChange(A.getLastLocalChange(doc)!).ops
    expect(ops.some((op) => op.action === 'makeMap' && op.key === 'a')).toBe(true)
  })

  it('a field this build does not know (a newer client\'s) is carried into the new whole value', () => {
    let doc = A.from({ sceneDecor: { ...decor, futureField: 'kept' } } as Doc)
    doc = A.change(doc, (d) => reconcileKey(d, 'sceneDecor', { ...decor, packId: 'q' }, DIAGRAM_DOC_SCHEMA.fields.sceneDecor))
    expect(plain(doc).sceneDecor).toEqual({ ...decor, packId: 'q', futureField: 'kept' })
  })

  it('a newer client\'s field NESTED in an atomic struct is carried too (position.z, a decor prop\'s field)', () => {
    let doc = A.from({
      sceneDecor: { ...decor, props: { tree: { skip: true, tint: 'red' } } },
      layouts: { a: { position: { x: 0, y: 0, z: 9 }, size: { width: 10, height: 10 } } },
    } as Doc)
    doc = A.change(doc, (d) => reconcile(d, {
      sceneDecor: { ...decor, packId: 'q', props: { tree: { skip: false } } },
      layouts: { a: box(1, 0) },
    }, DIAGRAM_DOC_SCHEMA))
    const out = plain(doc)
    expect(out.layouts.a.position).toEqual({ x: 1, y: 0, z: 9 })
    expect(out.sceneDecor.props.tree).toEqual({ skip: false, tint: 'red' })
    expect(out.sceneDecor.packId).toBe('q')
  })
})
