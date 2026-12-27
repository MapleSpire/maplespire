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

import { describe, expect, it } from 'vitest'
import type { Group } from '../../types'
import { GroupEditOverlay } from './groupEditOverlay'
import { planFieldScopedWrite } from './dirtyFieldRebase'

function group(id: string, name: string): Group {
  return {
    id,
    name,
    color: '#D97A3D',
    objectIds: [],
    position: { x: 0, y: 0 },
    size: { width: 200, height: 150 },
    tagAssignments: {},
    tagOrder: [],
  }
}

describe('GroupEditOverlay', () => {
  it('keeps a rename that a projection would otherwise revert', () => {
    // The reported defect, reduced: the user has typed "Bill" but the snapshot
    // the projection carries still holds the pre-edit name, because the
    // debounced ModelMeta flush has not run yet.
    const overlay = new GroupEditOverlay()
    const projected = [group('g1', 'Payments')]
    overlay.rebaseline(projected)

    overlay.captureLocalEdits([group('g1', 'Bill')])

    expect(overlay.apply([group('g1', 'Payments')]).map((g) => g.name)).toEqual(['Bill'])
  })

  it('survives a burst of projections, one per keystroke', () => {
    const overlay = new GroupEditOverlay()
    const stale = [group('g1', 'Payments')]
    overlay.rebaseline(stale)

    let latest: Group[] = stale
    for (const typed of ['B', 'Bi', 'Bil', 'Bill', 'Billi', 'Billin', 'Billing']) {
      overlay.captureLocalEdits([group('g1', typed)])
      // Every projection carries the same pre-edit snapshot, because nothing
      // has flushed during the burst.
      latest = overlay.apply([group('g1', 'Payments')])
    }

    expect(latest.map((g) => g.name)).toEqual(['Billing'])
  })

  it('leaves untouched groups exactly as projected', () => {
    const overlay = new GroupEditOverlay()
    overlay.rebaseline([group('g1', 'Payments'), group('g2', 'Ledger')])
    overlay.captureLocalEdits([group('g1', 'Billing')])

    const remote = [group('g1', 'Payments'), group('g2', 'Ledger renamed remotely')]
    expect(overlay.apply(remote).map((g) => g.name)).toEqual(['Billing', 'Ledger renamed remotely'])
  })

  it('does not capture a group the projection itself produced', () => {
    const overlay = new GroupEditOverlay()
    const projected = [group('g1', 'Payments')]
    overlay.rebaseline(projected)

    // Same references the projection rendered: no local edit happened.
    overlay.captureLocalEdits(projected)
    expect(overlay.size).toBe(0)
  })

  it('stops overriding once the edit is durable, so a later remote change wins', () => {
    const overlay = new GroupEditOverlay()
    overlay.rebaseline([group('g1', 'Payments')])
    const local = group('g1', 'Billing')
    overlay.captureLocalEdits([local])
    expect(overlay.size).toBe(1)

    // writeSmallCollections reconciled this exact ref into ModelMeta.
    overlay.retireDurable([local])
    expect(overlay.size).toBe(0)

    // A teammate renames it afterwards — that must now come through, which is
    // exactly what an overlay held forever would block.
    expect(overlay.apply([group('g1', 'Renamed by a teammate')]).map((g) => g.name))
      .toEqual(['Renamed by a teammate'])
  })

  it('does not retire a staged edit newer than what was written', () => {
    const overlay = new GroupEditOverlay()
    overlay.rebaseline([group('g1', 'Payments')])
    overlay.captureLocalEdits([group('g1', 'Billing')])

    // The flush wrote an older snapshot; the user has typed since. Retiring
    // would drop the newer edit. (Retirement is by value, so
    // an equal value under a new reference does retire — the written value
    // IS the staged one; this test used to pass an equal value and assert
    // identity, which kept a created group staged forever.)
    overlay.retireDurable([group('g1', 'Billin')])
    expect(overlay.size).toBe(1)
    expect(overlay.apply([group('g1', 'Payments')]).map((g) => g.name)).toEqual(['Billing'])
  })

  it('keeps an edited group the projection has not caught up to yet', () => {
    const overlay = new GroupEditOverlay()
    overlay.rebaseline([])
    overlay.captureLocalEdits([group('g1', 'Brand new group')])

    expect(overlay.apply([]).map((g) => g.name)).toEqual(['Brand new group'])
  })

  it('a deleted group is not kept over a projection that lacks it; the other staged ones are', () => {
    const overlay = new GroupEditOverlay()
    overlay.rebaseline([])
    overlay.captureLocalEdits([group('g1', 'Deleted'), group('g2', 'New')])

    overlay.discard('g1')

    expect(overlay.apply([]).map((g) => g.name)).toEqual(['New'])
  })

  it('a delete undone at once: the restored group is measured from the last sync point', () => {
    const overlay = new GroupEditOverlay()
    const seen = group('g1', 'Payments')
    overlay.rebaseline([seen])
    const typed = group('g1', 'Bill')
    overlay.captureLocalEdits([typed])
    overlay.discard('g1')
    overlay.captureLocalEdits([{ ...typed }])

    expect(overlay.writeBase('g1')).toBe(seen)
    expect(overlay.apply([{ ...seen, color: '#112233' }])[0]).toMatchObject({ name: 'Bill', color: '#112233' })
  })

  it('drops everything on a workspace switch', () => {
    const overlay = new GroupEditOverlay()
    overlay.rebaseline([group('g1', 'Payments')])
    overlay.captureLocalEdits([group('g1', 'Billing')])

    overlay.clear()

    expect(overlay.size).toBe(0)
    // The other workspace's group must not acquire the previous one's name, and
    // a staged-but-absent group must not be re-added to it.
    expect(overlay.apply([group('g9', 'Other workspace group')]).map((g) => g.name))
      .toEqual(['Other workspace group'])
  })

  it('returns the projection untouched when nothing is staged', () => {
    const overlay = new GroupEditOverlay()
    const projected = [group('g1', 'Payments')]
    expect(overlay.apply(projected)).toBe(projected)
  })

  describe('a colleague field arriving during an edit', () => {
    it('a projection that moved ANOTHER field is taken; the typed name is kept, and staged as the reference the store gets', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([group('g1', 'Payments')])
      overlay.captureLocalEdits([group('g1', 'Bill')])
      const out = overlay.apply([{ ...group('g1', 'Payments'), color: '#112233' }])
      expect(out[0]).toMatchObject({ name: 'Bill', color: '#112233' })
      // The store receives `out`: capturing it again stages nothing new.
      overlay.captureLocalEdits(out)
      expect(overlay.apply([{ ...group('g1', 'Payments'), color: '#112233' }])[0]).toBe(out[0])
    })

    it('the next keystroke keeps the colleague field', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([group('g1', 'Payments')])
      overlay.captureLocalEdits([group('g1', 'Bill')])
      const out = overlay.apply([{ ...group('g1', 'Payments'), color: '#112233' }])
      overlay.captureLocalEdits([{ ...out[0], name: 'Billing' }])
      expect(overlay.apply([{ ...group('g1', 'Payments'), color: '#112233' }])[0]).toMatchObject({ name: 'Billing', color: '#112233' })
    })

    it('writeBase: the staged edit is measured from the view it started from, an untouched group from the last sync point', () => {
      const overlay = new GroupEditOverlay()
      const seen = group('g1', 'Payments')
      overlay.rebaseline([seen, group('g2', 'Other')])
      overlay.captureLocalEdits([group('g1', 'Bill')])
      expect(overlay.writeBase('g1')).toBe(seen)
      expect(overlay.writeBase('g2')?.name).toBe('Other')
      expect(overlay.writeBase('g3')).toBeUndefined()
    })

    it('noteWritten: after a write, the base is what the store wrote, not a colleague field it never received', () => {
      const overlay = new GroupEditOverlay()
      const written = group('g1', 'Bill')
      overlay.captureLocalEdits([written])
      overlay.retireDurable([written])
      overlay.noteWritten([written])
      expect(overlay.writeBase('g1')).toBe(written)
      overlay.captureLocalEdits([{ ...written, name: 'Billing' }])
      expect(overlay.writeBase('g1'), 'the next edit starts from the written view').toBe(written)
    })

    it('clear forgets the sync points too', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([group('g1', 'Payments')])
      overlay.clear()
      expect(overlay.writeBase('g1')).toBeUndefined()
    })

    /** What `writeSmallCollections` does with the store's groups: each one
     * field-scoped over ModelMeta from `writeBase`, then the bookkeeping. */
    function writeLikeBridge(overlay: GroupEditOverlay, store: Group[], meta: Record<string, Group>): Record<string, Group> {
      const out: Record<string, Group> = { ...meta }
      for (const g of store) out[g.id] = planFieldScopedWrite(g, overlay.writeBase(g.id), meta[g.id])
      overlay.retireDurable(store)
      overlay.noteWritten(store)
      return out
    }

    it('a render older than this tab\'s write does not drop an edit back to its value', () => {
      const overlay = new GroupEditOverlay()
      const lagging = group('g1', 'Payments')
      overlay.rebaseline([lagging])
      const renamed = group('g1', 'Bill')
      overlay.captureLocalEdits([renamed])
      let meta = writeLikeBridge(overlay, [renamed], { g1: lagging })
      expect(meta.g1.name).toBe('Bill')
      // Ctrl+Z: the store holds the old name again, on a fresh reference.
      const undone = { ...renamed, name: 'Payments' }
      overlay.captureLocalEdits([undone])
      // The read model has not projected the write yet: its render still says Payments.
      overlay.rebaseline([lagging])
      const store = overlay.apply([lagging])
      overlay.captureLocalEdits(store)
      meta = writeLikeBridge(overlay, store, meta)
      expect(meta.g1.name, 'the undo is written').toBe('Payments')
    })

    it('an edit back, then ANOTHER keystroke before the write: the undo is still written', () => {
      const overlay = new GroupEditOverlay()
      const lagging = group('g1', 'Payments')
      overlay.rebaseline([lagging])
      const renamed = group('g1', 'Bill')
      overlay.captureLocalEdits([renamed])
      let meta = writeLikeBridge(overlay, [renamed], { g1: lagging })
      overlay.captureLocalEdits([{ ...renamed, name: 'Payments' }])
      overlay.rebaseline([lagging])
      let store = overlay.apply([lagging])
      overlay.captureLocalEdits(store)
      store = store.map((g) => ({ ...g, color: '#000000' }))
      overlay.captureLocalEdits(store)
      meta = writeLikeBridge(overlay, store, meta)
      expect(meta.g1).toMatchObject({ name: 'Payments', color: '#000000' })
    })

    it('two colleague colours during one edit: the later one and the typed name are written', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([group('g1', 'Payments')])
      overlay.captureLocalEdits([group('g1', 'Bill')])
      const p2 = { ...group('g1', 'Payments'), color: '#222222' }
      overlay.rebaseline([p2])
      let store = overlay.apply([p2])
      overlay.captureLocalEdits(store)
      const p3 = { ...group('g1', 'Payments'), color: '#333333' }
      overlay.rebaseline([p3])
      store = overlay.apply([p3])
      expect(store[0]).toMatchObject({ name: 'Bill', color: '#333333' })
      overlay.captureLocalEdits(store)
      expect(writeLikeBridge(overlay, store, { g1: p3 }).g1).toMatchObject({ name: 'Bill', color: '#333333' })
    })

    it('a colleague field in ModelMeta that no render carried yet is not written over (condition 2, groups)', () => {
      const overlay = new GroupEditOverlay()
      const p1 = group('g1', 'Payments')
      overlay.rebaseline([p1])
      const store = [group('g1', 'Bill')]
      overlay.captureLocalEdits(store)
      const meta = writeLikeBridge(overlay, store, { g1: { ...p1, color: '#112233' } })
      expect(meta.g1).toMatchObject({ name: 'Bill', color: '#112233' })
    })

    it('after a write, a colleague rename of the untouched group survives the next full-set write', () => {
      const overlay = new GroupEditOverlay()
      const p1 = group('g1', 'Payments')
      overlay.rebaseline([p1])
      const store = [group('g1', 'Bill')]
      overlay.captureLocalEdits(store)
      let meta = writeLikeBridge(overlay, store, { g1: p1 })
      meta = { g1: { ...meta.g1, name: 'Theirs' } }
      meta = writeLikeBridge(overlay, store, meta)
      expect(meta.g1.name).toBe('Theirs')
    })

    it('a written group retires on an equal value under a new reference, an undefined key counting as absent', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([])
      const created = { ...group('g1', 'Payments'), domainId: undefined } as Group
      overlay.captureLocalEdits([created])
      // The store now holds ModelMeta's copy: same value, new reference, no `domainId` key.
      overlay.retireDurable([group('g1', 'Payments')])
      expect(overlay.apply([group('g1', 'Theirs')]).map((g) => g.name), 'a colleague rename after the write shows').toEqual(['Theirs'])
    })

    it('an undefined NESTED key counts as absent too (a pasted icon with no dark artwork)', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([])
      const icon = { source: 'generic', mode: 'explicit', displayName: 'Kafka', iconLightPath: '/k.svg', iconDarkPath: undefined } as Group['iconAssignment']
      overlay.captureLocalEdits([{ ...group('g1', 'Payments'), iconAssignment: icon }])
      // ModelMeta's copy back: the nested key is absent.
      overlay.retireDurable([{ ...group('g1', 'Payments'), iconAssignment: { source: 'generic', mode: 'explicit', displayName: 'Kafka', iconLightPath: '/k.svg' } }])
      expect(overlay.size).toBe(0)
      expect(overlay.apply([group('g1', 'Theirs')]).map((g) => g.name)).toEqual(['Theirs'])
    })

    it('an equal value back from ModelMeta in Automerge key order (sorted, at every depth) retires', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([])
      const created = { id: 'g1', name: 'Payments', color: '#336699', objectIds: [], iconAssignment: { source: 'generic', mode: 'explicit', displayName: 'Kafka', iconLightPath: '/k.svg' } } as unknown as Group
      overlay.captureLocalEdits([created])
      const fromMeta = { color: '#336699', iconAssignment: { displayName: 'Kafka', iconLightPath: '/k.svg', mode: 'explicit', source: 'generic' }, id: 'g1', name: 'Payments', objectIds: [] } as unknown as Group
      overlay.retireDurable([fromMeta])
      expect(overlay.size).toBe(0)
      expect(overlay.apply([{ ...fromMeta, name: 'Theirs' }]).map((g) => g.name)).toEqual(['Theirs'])
    })

    it('a version switch with an edit still staged does not make an untouched field of the new version read as changed here', () => {
      const overlay = new GroupEditOverlay()
      const v1 = { ...group('g1', 'Payments'), color: '#AAAAAA' }
      overlay.rebaseline([v1])
      overlay.captureLocalEdits([{ ...v1, name: 'Bill' }])
      overlay.clear()
      const v2 = { ...group('g1', 'Payments'), color: '#BBBBBB' }
      overlay.rebaseline([v2])
      const store = overlay.apply([v2])
      overlay.captureLocalEdits(store)
      const meta = writeLikeBridge(overlay, store, { g1: { ...v2, color: '#CCCCCC' } })
      expect(meta.g1.color).toBe('#CCCCCC')
    })

    it('a NESTED value that differs is not retired', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([])
      overlay.captureLocalEdits([{ ...group('g1', 'Payments'), iconAssignment: { source: 'generic', mode: 'explicit', displayName: 'Kafka', iconLightPath: '/k.svg' } }])
      overlay.retireDurable([{ ...group('g1', 'Payments'), iconAssignment: { source: 'generic', mode: 'explicit', displayName: 'Kafka', iconLightPath: '/old.svg' } }])
      expect(overlay.size).toBe(1)
    })

    it('a pending edit whose value differs from ModelMeta is not retired, and still wins over it', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([group('g1', 'Payments')])
      overlay.captureLocalEdits([group('g1', 'Billing')])
      // ModelMeta (and the store copy back from it) still holds another value.
      overlay.retireDurable([group('g1', 'Payments')])
      overlay.retireDurable([{ ...group('g1', 'Billing'), color: '#000000' }])
      expect(overlay.size).toBe(1)
      expect(overlay.apply([group('g1', 'Payments')]).map((g) => g.name)).toEqual(['Billing'])
    })

    it('A→B→A — ModelMeta transiently equal to an OLDER edit retires nothing still to write', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([group('g1', 'A0')])
      overlay.captureLocalEdits([group('g1', 'A')])
      overlay.retireDurable([group('g1', 'A')]) // A written
      overlay.captureLocalEdits([group('g1', 'B')])
      overlay.captureLocalEdits([group('g1', 'A')]) // typed back to A, then on to C
      overlay.captureLocalEdits([group('g1', 'C')])
      // A late write/projection shows the older edit A, then B: neither is what is pending.
      overlay.retireDurable([group('g1', 'A')])
      overlay.retireDurable([group('g1', 'B')])
      expect(overlay.size).toBe(1)
      expect(overlay.apply([group('g1', 'A')]).map((g) => g.name)).toEqual(['C'])
    })

    it('A→B→A — the pending value back at A retires only once A itself is written', () => {
      const overlay = new GroupEditOverlay()
      // As the bridge runs it: every write is retireDurable + noteWritten.
      overlay.rebaseline([group('g1', 'A')])
      const b = group('g1', 'B')
      overlay.captureLocalEdits([b])
      overlay.retireDurable([b]); overlay.noteWritten([b]) // B written
      overlay.captureLocalEdits([group('g1', 'A')]) // pending: A again
      // ModelMeta (and a projection) transiently show the older edit B.
      overlay.retireDurable([group('g1', 'B')])
      expect(overlay.size, 'B written is not A pending').toBe(1)
      expect(overlay.apply([group('g1', 'B')]).map((g) => g.name)).toEqual(['A'])
      const a = group('g1', 'A')
      overlay.retireDurable([a]); overlay.noteWritten([a]) // A written: nothing is left to write
      expect(overlay.size).toBe(0)
    })

    it('a staged group whose value differs from the written one is not retired', () => {
      const overlay = new GroupEditOverlay()
      overlay.rebaseline([group('g1', 'Payments')])
      overlay.captureLocalEdits([group('g1', 'Bill')])
      overlay.retireDurable([group('g1', 'Payments')])
      expect(overlay.apply([group('g1', 'Payments')]).map((g) => g.name)).toEqual(['Bill'])
    })
  })
})
