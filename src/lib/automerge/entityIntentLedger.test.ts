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
 * Rule A: `EntityLedger` alone, then the real journal and the
 * real replay in random sequences
 * (`entityIntentsProperties.testkit.ts`). Search longer, elsewhere:
 * `RC19_RUNS=40000 RC19_SEED=1000000`; the ceilings are for the default draw.
 */
import { describe, expect, it, vi } from 'vitest'
import { EntityLedger, type LedgerHost, type ReplayView } from './entityIntentLedger'
import { serverPath } from './entityIntentLedger.testkit'
import { printOf, type Output } from './entityIntentRecords'
import { planLedgerReplay, type EntityDocuments } from './entityLedgerReplay'
import { PendingEntityIntents } from './entityIntents'
import { changedFields, LedgerSet } from './entityLedgerSet'
import { run, script, sequence, show, shrink, type LossKind, type Shape, type SimEvent } from './entityIntentsProperties.testkit'

const V1 = 'default/V1'
const V2 = 'default/V2'

function page(tabId = 'tab-1', here: string | null = V1): LedgerHost & { revision: number; clock: number } {
  return {
    tabId, here, holding: null, revision: 0, clock: 0,
    nextRevision() { return ++this.revision }, nextAt() { return ++this.clock }, writeTime() { return this.clock }, stamp() {},
  }
}
const at = (...heads: string[]) => ({ carriers: [{ documentId: 'doc', heads }] })
const holding = (...heads: string[]) => (out: Output) => out.carriers.every((carrier) => carrier.heads.every((head) => heads.includes(head)))
const view = (current: Record<string, unknown> | undefined, more: Partial<ReplayView> = {}): ReplayView => ({
  current, holds: () => false, serverHolds: () => false, upToDate: true, others: [], live: () => false, ...more,
})
const ledgerOf = (host: LedgerHost) => new EntityLedger(host, 'default/current', 'object', 'z')

describe('one entity', () => {
  it('writes a text over the one she typed over, offers it over anyone else\'s', () => {
    const ledger = ledgerOf(page())
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    expect(ledger.plan(view({ id: 'z', name: 'Base' }), at('h1')).write).toEqual({ name: 'Marie' })
    const beside = ledger.plan(view({ id: 'z', name: 'Paul' }), at('h1'))
    expect(beside.write).toBeUndefined()
    expect(beside.rows).toMatchObject([{ kind: 'field', field: 'name', mine: 'Marie', theirs: 'Paul' }])
  })

  it('plans without changing anything; the same finding keeps its key; offered once, the record leaves', () => {
    const ledger = ledgerOf(page())
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    const before = JSON.stringify(ledger.records())
    const first = ledger.plan(view({ id: 'z', name: 'Paul' }), at('h1'))
    const second = ledger.plan(view({ id: 'z', name: 'Paul' }), at('h1'))
    expect(JSON.stringify(ledger.records())).toBe(before)
    expect(second.rows).toEqual(first.rows)
    ledger.commit(first)
    expect(ledger.empty).toBe(true)
  })

  it('opens another record in another version, and keeps both texts', () => {
    const host = page()
    const ledger = ledgerOf(host)
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    host.here = V2
    ledger.type({ id: 'z', name: 'Base', description: 'later' }, { id: 'z', name: 'Base' }, ['description'])
    expect(ledger.records()).toHaveLength(2)
    expect(ledger.plan(view({ id: 'z', name: 'Base' }), at('h1')).write).toEqual({ name: 'Marie', description: 'later' })
  })

  it('leaves once the server of the version shown confirmed the text, not another\'s', () => {
    const host = page()
    const ledger = ledgerOf(host)
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    ledger.written(view({ id: 'z', name: 'Marie' }, { holds: holding('h1') }), at('h1'), new Set(['name']))
    host.here = V2
    ledger.confirm(() => true)
    expect(ledger.empty).toBe(false)
    expect(ledger.plan(view({ id: 'z', name: 'Base' }), at('h2')).write).toEqual({ name: 'Marie' })
  })

  it('keeps what V1 confirms during a change of version until the server names it the default', () => {
    const host = page()
    const ledger = ledgerOf(host)
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    ledger.written(view({ id: 'z', name: 'Marie' }), at('h1'), new Set(['name']))
    host.here = V2
    ledger.confirm(() => true)
    host.here = V1
    expect(ledger.outputs()).toMatchObject([{ state: 'confirmed', heldBy: 'tab-1' }])
    ledger.forgetHeldIn(V1)
    expect(ledger.empty).toBe(true)
  })

  // « abc » is confirmed and gone from the journal; only another field
  // is owed. A server copy still at « ab » is behind, not a colleague's.
  it('a server copy still showing a text she replaced is brought up to date; anyone else\'s text stays', () => {
    const ledger = ledgerOf(page())
    let before: Record<string, unknown> = { id: 'z', name: 'drawn' }
    for (const name of ['a', 'ab', 'abc']) {
      ledger.type({ id: 'z', name }, before, ['name'])
      before = { id: 'z', name }
      ledger.written(view(before, { holds: holding(name) }), at(name), new Set(['name']))
    }
    ledger.confirm(() => true)
    expect(ledger.empty, 'void-run guard: confirmed').toBe(true)
    ledger.type({ id: 'z', name: 'abc', technology: 'G' }, before, ['technology'])
    for (const name of ['drawn', 'a', 'ab']) expect(ledger.caughtUp({ id: 'z', name })).toEqual({ id: 'z', name: 'abc' })
    const theirs = { id: 'z', name: 'Paul' }
    expect(ledger.caughtUp(theirs)).toBe(theirs)
    // The next page reads it from the disk.
    const reopened = ledgerOf(page('tab-2'))
    reopened.hydrate(structuredClone(ledger.records()))
    expect(reopened.caughtUp({ id: 'z', name: 'ab' })).toEqual({ id: 'z', name: 'abc' })
  })

  it('a text in the documents and not confirmed: a copy at the text it replaced is behind, for an edit made over it only', () => {
    const dead = ledgerOf(page())
    dead.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'drawn' }, ['name'])
    const ledger = ledgerOf(page('tab-2'))
    ledger.hydrate(structuredClone(dead.records()))
    const late = { id: 'z', name: 'drawn' }
    expect(ledger.caughtUp(late), 'the edit still has to write it').toBe(late)
    expect(ledger.caughtUp(late, { id: 'z', name: 'drawn' })).toBe(late)
    expect(ledger.caughtUp(late, { id: 'z', name: 'Marie' })).toEqual({ id: 'z', name: 'Marie' })
    const theirs = { id: 'z', name: 'Paul' }
    expect(ledger.caughtUp(theirs, { id: 'z', name: 'Marie' })).toBe(theirs)
    expect(ledger.caughtUp(late, { id: 'z', name: 'Marie' }, late), 'the documents show it: put back, not behind').toBe(late)
  })

  it('what one closed tab saw replaced counts for a newer one that did not', () => {
    const records = ([['tab-1', 1, 'description', ['drawn', 'a', 'ab']], ['tab-2', 2, 'technology', ['drawn']]] as const).map(([tab, at, field, passed]) => ({
      v: 5 as const, workspaceKey: 'default/current', kind: 'object' as const, op: 'upsert' as const, id: 'z', origin: V1, tab, episode: 1, revision: at, recordedAt: at,
      snapshot: { id: 'z', name: 'abc', [field]: 'typed' }, outs: [], offered: {},
      texts: { [field]: { value: 'typed', base: printOf(undefined), over: [printOf(undefined)], revision: at, at } }, passed: { name: passed.map(printOf) },
    }))
    const ledger = ledgerOf(page())
    ledger.hydrate(records)
    expect(ledger.caughtUp({ id: 'z', name: 'ab' })).toEqual({ id: 'z', name: 'abc' })
  })

  it('a text read before the one she typed over is behind too, once hers is confirmed', () => {
    const ledger = ledgerOf(page())
    const mine = { id: 'z', url: 'mine' }
    ledger.type(mine, { id: 'z', url: 'Paul' }, ['url'], {}, { url: [printOf(undefined)] })
    ledger.written(view(mine, { holds: holding('h1') }), at('h1'), new Set(['url']))
    ledger.confirm(() => true)
    ledger.type({ ...mine, technology: 'G' }, mine, ['technology'])
    expect(ledger.caughtUp({ id: 'z' })).toEqual(mine)
  })

  it('a text replaced in V1 is not behind in V2', () => {
    let count = 0
    const set = new LedgerSet('tab-1', 'default/current', { nextRevision: () => ++count, nextSequence: () => ++count, atLeast: () => {} })
    set.arrive(V1, null)
    const drawn = { id: 'z', name: 'drawn' }
    const typed = { id: 'z', name: 'Marie' }
    set.type('object', 'z', typed, drawn, { baseline: drawn })
    const ledger = set.ledger('object', 'z')!
    ledger.written(view(typed, { holds: holding('h1') }), at('h1'), new Set(['name']))
    ledger.confirm(() => true)
    expect(ledger.empty, 'void-run guard: confirmed').toBe(true)
    expect(ledger.past, 'void-run guard: remembered in V1').toHaveProperty('name')
    set.arrive(V2, V1)
    set.type('object', 'z', { ...typed, technology: 'G' }, typed, { baseline: typed })
    expect(set.ledger('object', 'z')!.caughtUp(drawn)).toBe(drawn)
  })

  it('a delete waits for documents up to date, then asks when the entity is not as she saw it', () => {
    const ledger = ledgerOf(page())
    ledger.remove({ id: 'z', name: 'Base' })
    expect(ledger.plan(view({ id: 'z', name: 'Base' }, { upToDate: false }), at('h1'))).toMatchObject({ waits: true, rows: [] })
    expect(ledger.plan(view({ id: 'z', name: 'Base' }), at('h1')).remove).toBe(true)
    const asked = ledger.plan(view({ id: 'z', name: 'Paul' }), at('h1'))
    expect(asked.remove).toBeUndefined()
    expect(asked.rows).toMatchObject([{ kind: 'delete', value: { name: 'Base' } }])
  })

  it('a delete left by a closed page is withdrawn, unasked, by what she types here since', () => {
    const closed = ledgerOf(page('tab-0'))
    closed.remove({ id: 'z', name: 'Base' })
    const host = page('tab-1')
    host.clock = 10
    const ledger = ledgerOf(host)
    ledger.hydrate(closed.records())
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    const plan = ledger.plan(view({ id: 'z', name: 'Base' }), at('h1'))
    expect(plan.rows).toEqual([])
    expect(plan.write).toEqual({ name: 'Marie' })
  })

  it('typed again after an undo, then the page killed: the last text comes back, not the one the undo showed', () => {
    const host = page()
    const ledger = ledgerOf(host)
    ledger.type({ id: 'z', name: 'first' }, { id: 'z', name: 'Base' }, ['name'])
    ledger.written(view({ id: 'z', name: 'first' }, { holds: holding('h1') }), at('h1'), new Set(['name']))
    ledger.remove({ id: 'z', name: 'first' })
    ledger.written(view(undefined, { holds: holding('h1', 'h2') }), at('h2'), new Set())
    ledger.undo({ id: 'z', name: 'first' }, view(undefined))
    ledger.type({ id: 'z', name: 'last' }, { id: 'z', name: 'first' }, ['name'])
    const reopened = ledgerOf(page('tab-2'))
    reopened.hydrate(structuredClone(ledger.records()))
    const plan = reopened.plan(view(undefined, { under: { id: 'z', name: 'first' }, tombstoned: true, holds: holding('h1', 'h2') }), at('h3'))
    expect(plan.putBack).toEqual({ id: 'z', name: 'last' })
  })

  it('a delete taken back before it was written puts the entity back with what a colleague typed since', () => {
    const ledger = ledgerOf(page())
    ledger.remove({ id: 'z', name: 'Base' })
    const undo = { ...ledger.acts[0], op: 'undo' as const, tab: 'tab-2', at: ledger.acts[0].at + 1 }
    const plan = ledger.plan(view({ id: 'z', name: 'Paul' }, { deleting: true, others: [undo] }), at('h1'))
    expect(plan).toMatchObject({ rows: [], putBack: { id: 'z', name: 'Paul' } })
  })

  it('a delete asks when an open tab holds a text its author had not seen, typed before it', () => {
    const beside = ledgerOf(page('tab-2'))
    beside.type({ id: 'z', name: 'typed in tab 2' }, { id: 'z', name: 'Base' }, ['name'])
    const host = page('tab-1')
    host.clock = 10
    const ledger = ledgerOf(host)
    ledger.remove({ id: 'z', name: 'Base' })
    const plan = ledger.plan(view({ id: 'z', name: 'Base' }, { others: beside.records(), live: () => true }), at('h1'))
    expect(plan.remove).toBeUndefined()
    expect(plan.rows).toMatchObject([{ kind: 'delete', value: { name: 'Base' } }])
  })

  it('a confirmed delete stays while another tab holds an older undo, which would bring the entity back', () => {
    const undo = (() => { const tab = ledgerOf(page('tab-2')); tab.undo({ id: 'z', name: 'Base' }, view({ id: 'z', name: 'Base' })); return tab.records() })()
    for (const others of [undo, []]) {
      let count = 100
      const set = new LedgerSet('tab-1', 'default/current', { nextRevision: () => ++count, nextSequence: () => ++count, atLeast: () => {} })
      set.arrive(V1, null)
      set.setOthers(others)
      set.remove('object', 'z', { id: 'z', name: 'Base' })
      const ledger = set.ledger('object', 'z')!
      ledger.written(view(undefined, { holds: holding('h1') }), at('h1'), new Set())
      ledger.confirm(() => true)
      expect(ledger.deletion() !== undefined).toBe(others.length > 0)
    }
  })

  it('a text the server confirmed, erased by a delete then undone, is owed again', () => {
    const ledger = ledgerOf(page())
    const typed = { id: 'z', name: 'Marie', description: 'still owed' }
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    ledger.written(view({ id: 'z', name: 'Marie' }, { holds: holding('h1') }), at('h1'), new Set(['name']))
    ledger.type(typed, { id: 'z', name: 'Marie' }, ['description'])
    ledger.confirm(() => true)
    ledger.remove(typed)
    ledger.written(view(undefined, { holds: holding('h1', 'h2') }), at('h2'), new Set())
    ledger.undo(typed, view(undefined))
    expect(ledger.owedTexts()).toEqual({ name: 'Marie', description: 'still owed' })
    expect(ledger.plan(view({ id: 'z', name: 'Base' }), at('h3')).write).toEqual({ name: 'Marie', description: 'still owed' })
  })

  it('the original typed back over a colleague\'s text, after a text of hers elsewhere: offered, not written', () => {
    const host = page()
    const ledger = ledgerOf(host)
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    host.here = V2
    ledger.type({ id: 'z', name: 'Base' }, { id: 'z', name: 'Paul' }, ['name'])
    const plan = ledger.plan(view({ id: 'z', name: 'Paul' }), at('h1'))
    expect(plan.write).toBeUndefined()
    expect(plan.rows).toMatchObject([{ kind: 'field', mine: 'Base', theirs: 'Paul' }])
  })

  it('a text of hers written in a document this page lacks is not known to be hers here', () => {
    const host = page()
    const ledger = ledgerOf(host)
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    ledger.written(view({ id: 'z', name: 'Marie' }, { holds: holding('h1') }), at('h1'), new Set(['name']))
    host.here = V2
    ledger.type({ id: 'z', name: 'later' }, { id: 'z', name: 'Base' }, ['name'])
    const current = { id: 'z', name: 'Marie' }
    expect(ledger.plan(view(current), at('h2')).rows).toMatchObject([{ mine: 'later', theirs: 'Marie' }])
    expect(ledger.plan(view(current, { holds: holding('h1') }), at('h2')).write).toEqual({ name: 'later' })
  })

  it('of the document and the server\'s copy, the text that came last, field by field', () => {
    const ledger = ledgerOf(page())
    const base = { id: 'z', name: 'Base' }
    ledger.type({ id: 'z', name: 'Marie' }, base, ['name'])
    expect(ledger.newest(base, { id: 'z', name: 'Paul' }), 'this tab is behind a colleague').toEqual({ id: 'z', name: 'Paul' })
    ledger.written(view({ id: 'z', name: 'Marie' }, { holds: holding('h1') }), at('h1'), new Set(['name']))
    expect(ledger.newest({ id: 'z', name: 'Marie' }, base), 'her work is not sent yet').toEqual({ id: 'z', name: 'Marie' })
  })

  it('an entity gone from this version, with a text still owed, is offered whole', () => {
    const host = page()
    const ledger = ledgerOf(host)
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, ['name'])
    host.here = V2
    expect(ledger.plan(view(undefined), at('h1')).rows).toMatchObject([{ kind: 'gone', value: { id: 'z', name: 'Marie' } }])
  })
})

describe('the ledgers of a session', () => {
  const base = { id: 'z', name: 'Base' }
  const typed = { id: 'z', name: 'Marie' }
  function session(here: string | null = V1): LedgerSet {
    let count = 0
    const set = new LedgerSet('tab-1', 'default/current', { nextRevision: () => ++count, nextSequence: () => ++count, atLeast: () => {} })
    set.here = here
    return set
  }
  /** `planLedgerReplay` with a server that answers and holds nothing. */
  const replay = (set: LedgerSet, documents: Partial<EntityDocuments>, deleted: string[] = []) => planLedgerReplay({
    set, live: new Set(), carriers: () => at('h9').carriers,
    documents: () => ({ current: undefined, holds: () => false, upToDate: true, absenceProved: true, ...documents }),
    deletes: {
      currentObjects: new Map(), currentConnections: new Map(), objectBatchIds: new Set(), connectionBatchIds: new Set(), currentGroupIds: new Set(),
      deletedObjectIds: new Set(deleted), deletedConnectionIds: new Set(), witnessesReliable: true,
    },
  })

  // Browser, « delete » and « delete-paul », 2026-12-24: opening a version, the
  // store gives each connection it shows an empty `tagAssignments`/`tagOrder`.
  const link = { id: 'z', fromId: 'y', toId: 'x', type: 'solid' }
  const filledIn = { ...link, tagAssignments: {}, tagOrder: [] }

  /** The connection g2 → g1, two frames, typed before the version moved. */
  const toFrame = (currentGroupIds: ReadonlySet<string> | 'unknown') => {
    const set = session()
    const typedLink = { id: 'z', fromId: 'g2', toId: 'g1', type: 'solid' }
    set.type('connection', 'z', typedLink, undefined, {})
    set.arrive(V2, V1)
    return planLedgerReplay({
      set, live: new Set(), carriers: () => at('h9').carriers,
      documents: () => ({ current: undefined, holds: () => false, upToDate: true, absenceProved: true }),
      deletes: {
        currentObjects: new Map(), currentConnections: new Map(), currentGroupIds, objectBatchIds: new Set(), connectionBatchIds: new Set(),
        deletedObjectIds: new Set(), deletedConnectionIds: new Set(), witnessesReliable: true,
      },
    })
  }

  it('a connection between two frames of this version is put back', () => {
    const plan = toFrame(new Set(['g1', 'g2']))
    expect(plan.writes.map((write) => write.id)).toEqual(['z'])
    expect(plan.overridden).toEqual([])
  })

  it.each(['g1', 'g2'])('a frame gone from this version takes its connection to the review, whichever end it is (%s left)', (left) => {
    const plan = toFrame(new Set([left]))
    expect(plan.writes).toEqual([])
    expect(plan.overridden).toHaveLength(1)
  })

  it('frames not read yet: the connection waits, neither written nor set aside', () => {
    expect(toFrame('unknown')).toMatchObject({ writes: [], decisions: [], overridden: [], deferred: 1 })
  })

  it.each(['being written', 'not judged yet', 'restored'] as const)('X is %s, the server still shows it: what its connection becomes', (state) => {
    const set = session()
    set.remove('object', 'x', { id: 'x' })
    set.remove('connection', 'z', link, ['x'])
    const plan = planLedgerReplay({
      set, live: new Set(), carriers: () => at('h9').carriers,
      documents: ({ kind }) => ({
        current: kind === 'object' ? { id: 'x' } : link, holds: () => false, absenceProved: false, upToDate: state !== 'not judged yet' || kind !== 'object',
        deleting: state === 'being written', restored: state === 'restored' && kind === 'object',
      }),
      deletes: {
        currentObjects: new Map([['x', { id: 'x' } as never]]), currentConnections: new Map([['z', link as never]]), currentGroupIds: new Set(),
        objectBatchIds: new Set(), connectionBatchIds: new Set(), deletedObjectIds: new Set(), deletedConnectionIds: new Set(), witnessesReliable: true,
      },
    })
    for (const { ledger, decision } of plan.decisions) ledger.commit(decision)
    expect(plan.deleteConnectionIds).toEqual([])
    // Owed until ModelMeta holds it: the page can be closed before.
    expect(set.ledger('connection', 'z')?.deletion() !== undefined).toBe(state !== 'restored')
  })

  // X stays. Its connection was deleted with it, and Paul typed in it as well.
  it.each(['typed after, in another page', 'typed before', 'undone in another page'] as const)('X stays, its connection was %s: nothing of it is lost', (how) => {
    const set = session()
    const mine = { ...link, label: 'Paul' }
    const type = (on: LedgerSet) => on.type('connection', 'z', mine, link, { baseline: link })
    if (how === 'typed before') type(set)
    set.remove('object', 'x', { id: 'x' })
    set.remove('connection', 'z', how === 'typed before' ? mine : link, ['x'])
    const z = set.ledger('connection', 'z')!
    if (how !== 'typed before') {
      let count = 100
      const other = new LedgerSet('tab-2', 'default/current', { nextRevision: () => ++count, nextSequence: () => ++count, atLeast: () => {} })
      other.here = V1
      if (how === 'undone in another page') { other.remove('connection', 'z', link); other.undo('connection', 'z', link) } else type(other)
      const when = z.deletion()!.at + 10
      for (const record of other.ledger('connection', 'z')!.records()) {
        const later = structuredClone(record)
        later.at = when
        if (later.op === 'upsert') {
          for (const text of Object.values(later.texts)) text.at = when
          z.texts.push(later)
        } else z.acts.push(later)
      }
    }
    const shown = how === 'undone in another page' ? undefined : link
    const plan = planLedgerReplay({
      set, live: new Set(), carriers: () => at('h9').carriers,
      documents: ({ kind }) => ({
        current: kind === 'object' ? { id: 'x' } : shown, holds: () => false, absenceProved: kind !== 'object' && !shown, upToDate: true, restored: kind === 'object',
      }),
      deletes: {
        currentObjects: new Map(['x', 'y'].map((id) => [id, { id } as never])), currentConnections: new Map(shown ? [['z', link as never]] : []), currentGroupIds: new Set(),
        objectBatchIds: new Set(), connectionBatchIds: new Set(), deletedObjectIds: new Set(), deletedConnectionIds: new Set(), witnessesReliable: true,
      },
    })
    for (const { ledger, decision } of plan.decisions) ledger.commit(decision)
    expect(plan.deleteConnectionIds).toEqual([])
    expect(z.deletion()).toBeUndefined()
    if (how === 'typed before') { expect(z.typedFields(), 'owed again').toEqual(['label']); expect(plan.deferred).toBeGreaterThan(0) } else {
      expect(plan.writes.map(({ id, value }) => [id, value.label])).toEqual([['z', how === 'undone in another page' ? undefined : 'Paul']])
    }
  })

  // Two closed pages: one deleted X and its connection, the other typed in it.
  it.each([
    ['X stays, the connection is absent, the text was not seen', 'stays', 'before'],
    ['X goes, the text came after and the server has it', 'goes', 'after'],
    ['X goes, the connection is absent, the text was not seen', 'goes-absent', 'before'],
  ] as const)('X and a text of another closed page: %s', (_name, state, when) => {
    const set = session()
    const mine = { ...link, label: 'Paul' }
    set.remove('object', 'x', { id: 'x' })
    set.remove('connection', 'z', link, ['x'])
    const z = set.ledger('connection', 'z')!
    let count = 100
    const other = new LedgerSet('tab-2', 'default/current', { nextRevision: () => ++count, nextSequence: () => ++count, atLeast: () => {} })
    other.here = V1
    other.type('connection', 'z', mine, link, { baseline: link })
    for (const record of other.ledger('connection', 'z')!.records()) {
      if (record.op !== 'upsert') continue
      const later = structuredClone(record)
      const typedAt = z.deletion()!.at + (when === 'after' ? 10 : -10)
      later.at = typedAt
      for (const text of Object.values(later.texts)) text.at = typedAt
      z.texts.push(later)
    }
    const shown = state === 'goes' ? mine : undefined
    const plan = planLedgerReplay({
      set, live: new Set(), carriers: () => at('h9').carriers,
      documents: ({ kind }) => ({
        current: kind === 'object' ? { id: 'x' } : shown, holds: () => false, absenceProved: kind !== 'object' && !shown, upToDate: true,
        restored: kind === 'object' && state === 'stays',
      }),
      deletes: {
        currentObjects: new Map(['x', 'y'].map((id) => [id, { id } as never])), currentConnections: new Map(shown ? [['z', mine as never]] : []), currentGroupIds: new Set(),
        objectBatchIds: new Set(), connectionBatchIds: new Set(), deletedObjectIds: new Set(), deletedConnectionIds: new Set(), witnessesReliable: true,
      },
    })
    if (state === 'stays') {
      expect(plan.writes.map(({ id, value }) => [id, value.label])).toEqual([['z', 'Paul']])
      return
    }
    expect(plan.deleteObjectIds).toEqual(['x'])
    expect(plan.writes, 'nothing hangs from an object that goes').toEqual([])
    expect(plan.overridden.filter(({ deleted }) => deleted).map(({ id, deleted }) => [id, deleted!.label])).toEqual([['z', 'Paul']])
  })

  it.each([['there', true, []], ['gone', true, ['z']], ['not known', false, []]] as const)('X and Y went with one gesture, their deletes are finished, X is back and Y is %s: their connection', (state, proved, deleted) => {
    const set = session()
    set.remove('connection', 'z', link, ['x', 'y'])
    const plan = planLedgerReplay({
      set, live: new Set(), carriers: () => at('h9').carriers,
      documents: () => ({ current: link, holds: () => false, absenceProved: false, upToDate: true }),
      deletes: {
        currentObjects: new Map(['x', ...(state === 'there' ? ['y'] : [])].map((id) => [id, { id } as never])), currentConnections: new Map([['z', link as never]]), currentGroupIds: new Set(),
        objectBatchIds: new Set(), connectionBatchIds: new Set(), deletedObjectIds: new Set(), deletedConnectionIds: new Set(), witnessesReliable: proved,
      },
    })
    for (const { ledger, decision } of plan.decisions) ledger.commit(decision)
    expect(plan.deleteConnectionIds).toEqual(deleted)
    expect(set.ledger('connection', 'z')?.deletion() !== undefined).toBe(state !== 'there')
  })

  it('empty tags the store fills in take back no delete', () => {
    const set = session()
    set.remove('connection', 'z', link)
    set.arrive(V2, V1)
    set.type('connection', 'z', filledIn, link, { baseline: link })
    expect(set.ledger('connection', 'z')?.deletion(), 'the delete is still owed').toBeDefined()
    expect(set.ledger('connection', 'z')?.typedFields()).toEqual([])
  })

  it('an entity written again with nothing changed takes back no delete; a text typed in it does', () => {
    const set = session()
    set.remove('connection', 'z', link)
    set.arrive(V2, V1)
    set.type('connection', 'z', { ...link }, link, { baseline: link })
    expect(set.ledger('connection', 'z')?.deletion()).toBeDefined()
    set.type('connection', 'z', { ...link, label: 'Marie' }, link, { baseline: link })
    expect(set.ledger('connection', 'z')?.deletion()).toBeUndefined()
  })

  it('a deleted entity that differs only by empty tags was not changed by anyone', () => {
    const set = session()
    set.remove('connection', 'z', link)
    set.arrive(V2, V1)
    const plan = replay(set, { current: filledIn, absenceProved: false })
    expect(plan.overridden).toEqual([])
    expect(plan.deleteConnectionIds).toEqual(['z'])
    const tagged = replay(set, { current: { ...link, tagOrder: ['t'] }, absenceProved: false })
    expect(tagged.overridden, 'control: a tag put on it is a change').toHaveLength(1)
  })

  // The four findings of the reviews, 2026-12-24.
  it('the last 3D bend removed is a change: an empty list is not an absent one there', () => {
    expect(changedFields({ id: 'z' }, { id: 'z', waypoints3d: [] })).toEqual(['waypoints3d'])
    expect(changedFields({ id: 'z' }, { id: 'z', tagAssignments: {}, tagOrder: [] }), 'control: the tags the store fills in').toEqual([])
  })

  it.each([
    'type:name write crash open carry replay crash open carry replay',
    'type:name write crash open carry replay write flush prove copy switch follow carry replay write flush sync',
  ])('a text whose document never reached the disk is not sent because the replay looked at it: %s', (events) => {
    expect(run(serverPath(), script(events)).losses).toEqual([])
  })

  it('the replay does not call « sent » a text the documents do not hold', () => {
    const set = session()
    set.type('object', 'z', typed, base, { baseline: base })
    set.ledger('object', 'z')!.written(view(typed, { holds: holding('lost') }), at('lost'), new Set(['name']))
    const plan = replay(set, { current: base, absenceProved: false })
    expect(plan.writes, 'void-run guard: written again').toMatchObject([{ value: { name: 'Marie' } }])
    for (const { ledger, decision } of plan.decisions) {
      ledger.commit(decision)
      set.markSent('object', 'z', 100, { workspace: V1, carriers: at('h9').carriers }, false, () => false)
    }
    expect(set.ledger('object', 'z')!.outputs().filter((out) => out.state === 'sent')).toEqual([])
    expect(set.folds()).toMatchObject([{ stage: 'pending' }])
  })

  it('the tombstones saved prove nothing of a text: only its own document does', () => {
    const set = session()
    set.type('object', 'z', typed, undefined, {})
    const overlay = [{ documentId: 'overlay', heads: ['h2'] }]
    const meta = [{ documentId: 'meta', heads: ['m1'] }]
    set.ledger('object', 'z')!.written(view(typed, { holds: () => false }), { carriers: overlay }, new Set(['name']))
    set.markSent('object', 'z', 100, { workspace: V1, carriers: meta }, false)
    const text = () => set.ledger('object', 'z')!.texts.flatMap((record) => record.outs)
    expect(text()).toMatchObject([{ state: 'written', carriers: overlay }])
    set.markSent('object', 'z', 100, { workspace: V1, carriers: [{ documentId: 'overlay', heads: ['h3'] }] }, false)
    expect(text(), 'control: its own, at the heads of the write').toMatchObject([{ state: 'sent', carriers: overlay }])
  })

  it('after a reload, an object made earlier does not vouch for a group renamed since in the same document', () => {
    const KEY = 'default/current'
    const meta = (head: string) => ({ workspace: V1, carriers: [{ documentId: 'meta', heads: [head] }] })
    const before = new PendingEntityIntents('tab-1')
    before.showing(KEY, V1)
    before.recordTyped(KEY, 'object', 'x', { id: 'x', name: 'Made' }, undefined)
    before.ledgers(KEY).ledger('object', 'x')!.written(view({ id: 'x', name: 'Made' }), { carriers: meta('m0').carriers }, new Set(), 'life')
    before.recordUpsert(KEY, 'group', 'g', { id: 'g', name: 'Renamed' } as never, { id: 'g', name: 'Old' } as never)
    before.markSent(KEY, 'group', ['g'], before.revisionNow, meta('m1'))
    const page = new PendingEntityIntents('tab-2')
    page.showing(KEY, V1)
    page.hydrate(KEY, structuredClone(before.serialize(KEY)))
    const asked = page.sentCarriers(KEY, V1)
    expect(asked.map(({ documentId }) => documentId), 'one question per document').toEqual(['meta'])
    expect(asked[0].heads).toContain('m1')
    // The server has m0 only.
    const durable = asked.every(({ heads }) => heads.every((head) => head === 'm0'))
    page.releaseSent(KEY, V1, () => durable)
    expect(page.sentCount(KEY), 'the group is still owed').toBe(1)
  })

  it('nor a group renamed earlier for an object made since', () => {
    const KEY = 'default/current'
    const before = new PendingEntityIntents('tab-1')
    before.showing(KEY, V1)
    before.recordUpsert(KEY, 'group', 'g', { id: 'g', name: 'Renamed' } as never, { id: 'g', name: 'Old' } as never)
    before.markSent(KEY, 'group', ['g'], before.revisionNow, { workspace: V1, carriers: [{ documentId: 'meta', heads: ['m1'] }] })
    before.recordTyped(KEY, 'object', 'x', { id: 'x', name: 'Made' }, undefined)
    before.ledgers(KEY).ledger('object', 'x')!.written(view({ id: 'x', name: 'Made' }), { carriers: [{ documentId: 'meta', heads: ['m2'] }] }, new Set(), 'life')
    const page = new PendingEntityIntents('tab-2')
    page.showing(KEY, V1)
    page.hydrate(KEY, structuredClone(before.serialize(KEY)))
    expect(page.sentCarriers(KEY, V1)[0].heads).toContain('m2')
  })

  it('after a reload, the server is asked about the last write, whatever its text and the order of the entities', () => {
    const KEY = 'default/current'
    const before = new PendingEntityIntents('tab-1')
    before.showing(KEY, V1)
    const write = (id: string, name: string, heads: string) => {
      before.recordTyped(KEY, 'object', id, { id, name }, { id, name: 'Base' })
      again(before, id, name, heads)
    }
    const again = (journal: PendingEntityIntents, id: string, name: string, heads: string) =>
      journal.ledgers(KEY).ledger('object', id)!.written(view({ id, name }), at(heads), new Set(['name']))
    write('x', 'X1', 'h1')
    write('y', 'Y1', 'h2')
    write('x', 'X2', 'h3')
    const reopen = (from: PendingEntityIntents) => {
      const page = new PendingEntityIntents('tab-2')
      page.showing(KEY, V1)
      page.hydrate(KEY, structuredClone(from.serialize(KEY)))
      return page
    }
    const page = reopen(before)
    expect(page.sentCarriers(KEY, V1)).toEqual([{ documentId: 'doc', heads: ['h3'] }])
    // Y written again with the text it had: an old revision, a new write.
    page.ledgers(KEY).reap(new Set(['doc']))
    again(page, 'y', 'Y1', 'h4')
    again(page, 'x', 'X2', 'h5')
    again(page, 'y', 'Y1', 'h6')
    expect(reopen(page).sentCarriers(KEY, V1)).toEqual([{ documentId: 'doc', heads: ['h6'] }])
  })

  it('a newer proof of the same document does not vouch for a write that document never had', () => {
    const set = session()
    for (const [id, heads] of [['x', 'lost'], ['y', 'h2']]) {
      set.type('object', id, { id, name: 'Marie' }, { id, name: 'Base' }, { baseline: { id, name: 'Base' } })
      set.ledger('object', id)!.written(view({ id, name: 'Marie' }), at(heads), new Set(['name']))
    }
    set.confirm(V1, () => true, 100, (out) => out.carriers[0].heads[0] === 'h2')
    expect(set.ledger('object', 'y')?.empty ?? true, 'control').toBe(true)
    expect(set.ledger('object', 'x')?.owedTexts()).toEqual({ name: 'Marie' })
  })

  it('what is handed to the disk no longer follows the journal', () => {
    const set = session()
    set.type('object', 'z', typed, base, { baseline: base })
    const ledger = set.ledger('object', 'z')!
    ledger.written(view(typed, { holds: holding('h1') }), at('h1'), new Set(['name']))
    const saved = set.serialize()
    const before = JSON.stringify(saved)
    set.type('object', 'z', { ...typed, name: 'Marie 2' }, typed, { baseline: base })
    set.reap(new Set(['doc']))
    expect(JSON.stringify(set.serialize()), 'void-run guard: the journal moved').not.toBe(before)
    expect(JSON.stringify(saved)).toBe(before)
  })

  it('an undefined, at any depth, never reaches the disk', () => {
    const set = session()
    set.type('object', 'z', { ...typed, technology: undefined, position: { x: 1, y: undefined } }, base, { baseline: { ...base, url: undefined } })
    const [record] = set.serialize() as Array<{ snapshot: Record<string, unknown>; baseline: Record<string, unknown> }>
    expect(Object.keys(record.snapshot)).toEqual(['id', 'name', 'position'])
    expect(Object.keys(record.snapshot.position as object)).toEqual(['x'])
    expect(Object.keys(record.baseline)).toEqual(['id', 'name'])
  })

  it('a record of a form this build does not know goes back to the disk as it came', () => {
    const set = session()
    const later = { v: 6, kind: 'object', id: 'z', whatever: { nested: true } }
    set.hydrate([later], 'key')
    expect(set.serialize()).toEqual([later])
  })

  it('typed before the version had a name: made in the one the follow leaves', () => {
    const set = session(null)
    set.type('object', 'z', typed, base, { baseline: base })
    set.arrive(V2, V1)
    expect(set.serialize()).toMatchObject([{ origin: V1 }])
    expect(set.folds()).toMatchObject([{ stage: 'pending', intent: { carried: true, carriedFrom: V1 } }])
  })

  it('saved on this device: the count moves from pending to sent', () => {
    const set = session()
    set.type('object', 'z', typed, base, { baseline: base })
    set.ledger('object', 'z')!.written(view(typed, { holds: holding('h1') }), at('h1'), new Set(['name']))
    expect(set.folds()).toMatchObject([{ stage: 'pending' }])
    set.markSent('object', 'z', 100, { workspace: V1, carriers: at('h1').carriers }, false)
    expect(set.folds()).toMatchObject([{ stage: 'sent' }])
  })

  it('nobody could say whether the entity is there: left for the next pass, no row', () => {
    const set = session()
    set.type('object', 'z', typed, base, { baseline: base })
    expect(replay(set, { absenceProved: false, upToDate: false })).toMatchObject({ deferred: 1, decisions: [], writes: [], overridden: [] })
    expect(replay(set, {}).overridden, 'proved absent: offered whole').toMatchObject([{ id: 'z', deleted: { name: 'Marie' } }])
  })

  // A colleague's text arrives between the plan of a replayed edit and
  // its write.
  describe('a replayed edit not written yet', () => {
    const drawn = { id: 'z', name: 'drawn', technology: 'T' }
    const edit = { ...drawn, name: 'Marie' }
    const paul = { ...drawn, name: 'Paul' }
    const now = { holds: () => false }
    const commit = (plan: ReturnType<typeof replay>) => { for (const { ledger, decision } of plan.decisions) ledger.commit(decision) }
    function replayed() {
      const set = session()
      set.type('object', 'z', edit, drawn, { baseline: drawn })
      const plan = replay(set, { current: drawn, absenceProved: false })
      expect(plan.writes, 'void-run guard: replayed').toMatchObject([{ value: edit, base: drawn }])
      commit(plan)
      return { set, ledger: set.ledger('object', 'z')! }
    }

    it('is contradicted by a text she never knew, not by hers, the one she typed over, or another field', () => {
      const { ledger } = replayed()
      expect(ledger.contradicted(edit, drawn, paul, now)).toEqual(['name'])
      expect(ledger.contradicted(edit, drawn, { ...drawn, name: undefined }, now), 'removed by a colleague').toEqual(['name'])
      expect(ledger.contradicted(edit, drawn, edit, now)).toEqual([])
      expect(ledger.contradicted(edit, drawn, drawn, now)).toEqual([])
      expect(ledger.contradicted(edit, drawn, { ...drawn, technology: 'Paul' }, now)).toEqual([])
    })

    it('is not contradicted where she typed since, nor once it is written', () => {
      const { set, ledger } = replayed()
      expect(ledger.contradicted(edit, edit, paul, now), 'written: the base has it').toEqual([])
      set.type('object', 'z', { ...edit, technology: 'G' }, edit, { baseline: drawn })
      expect(ledger.contradicted({ ...edit, technology: 'G' }, drawn, paul, now), 'another field typed').toEqual(['name'])
      set.type('object', 'z', { ...edit, name: 'Marie B' }, edit, { baseline: drawn })
      expect(ledger.contradicted({ ...edit, name: 'Marie B' }, drawn, paul, now), 'the field typed again').toEqual([])
    })

    it('an edit no replay made is never contradicted', () => {
      const set = session()
      set.type('object', 'z', edit, drawn, { baseline: drawn })
      expect(set.ledger('object', 'z')!.contradicted(edit, drawn, paul, now)).toEqual([])
    })

    it('stays marked through a second pass over the edit still waiting', () => {
      const { set, ledger } = replayed()
      commit(replay(set, { current: drawn, absenceProved: false, edit, editBase: drawn }))
      expect(ledger.contradicted(edit, drawn, paul, now)).toEqual(['name'])
    })

    it('gives way: the other fields stay in the edit, the text gets one row, and nothing more is owed', () => {
      const { set, ledger } = replayed()
      const typed = { ...edit, technology: 'G' }
      set.type('object', 'z', typed, edit, { baseline: drawn })
      const { kept: left, theirs } = ledger.giveWay(typed, drawn, paul, now)!
      expect([left, theirs]).toEqual([{ ...drawn, technology: 'G' }, paul])
      expect(typed.name, 'the edit itself is not changed').toBe('Marie')
      expect(set.folds(), 'still owed: the badge counts it').toMatchObject([{ stage: 'pending' }])
      const plan = replay(set, { current: paul, absenceProved: false, edit: { ...left, name: 'Paul' }, editBase: paul })
      expect(plan.overridden).toMatchObject([{ id: 'z', fields: [{ field: 'name', mine: 'Marie', theirs: 'Paul' }] }])
      expect(plan.writes).toEqual([])
      commit(plan)
      const again = replay(set, { current: paul, absenceProved: false, edit: { ...left, name: 'Paul' }, editBase: paul })
      expect([again.overridden, again.writes]).toEqual([[], []])
    })

    it('the server\'s answer, still behind the text met, starts nothing again: one row, the colleague\'s text in what is written', () => {
      const { set, ledger } = replayed()
      ledger.giveWay(edit, drawn, paul, now)
      const typed = { ...paul, technology: 'G' }
      set.type('object', 'z', typed, paul, { baseline: drawn })
      const late = replay(set, { current: drawn, absenceProved: false })
      expect(late.overridden).toMatchObject([{ fields: [{ field: 'name', mine: 'Marie', theirs: 'Paul' }] }])
      expect(late.writes).toMatchObject([{ value: typed, base: paul }])
      commit(late)
      expect(replay(set, { current: drawn, absenceProved: false }).overridden).toEqual([])
    })

    it('a text met in V1 says nothing of V2: hers is written there over what it replaces', () => {
      const { set, ledger } = replayed()
      ledger.giveWay(edit, drawn, paul, now)
      set.here = V2
      const plan = replay(set, { current: drawn, absenceProved: false })
      expect(plan.overridden).toEqual([])
      expect(plan.writes).toMatchObject([{ value: edit, base: drawn }])
    })

    it('seen in a copy, written later: noted, kept through a pass of the replay, then it gives way though the document has no entry', () => {
      const { set, ledger } = replayed()
      ledger.meet(edit, drawn, paul, now)
      commit(replay(set, { current: drawn, absenceProved: false, edit, editBase: drawn }))
      expect(ledger.giveWay(edit, drawn, undefined, now)).toEqual({ kept: drawn, theirs: paul })
      expect(ledger.giveWay(edit, drawn, drawn, now), 'the document has an entry since: it was put back').toBeNull()
    })

    it('seen in a copy, then typed again, or in another version: it no longer counts', () => {
      const { set, ledger } = replayed()
      ledger.meet(edit, drawn, paul, now)
      set.here = V2
      expect(ledger.giveWay(edit, drawn, undefined, now)).toBeNull()
      set.here = V1
      const again = { ...edit, name: 'Marie B' }
      set.type('object', 'z', again, edit, { baseline: drawn })
      expect(ledger.giveWay(again, drawn, undefined, now)).toBeNull()
      expect(replay(set, { current: drawn, absenceProved: false }).writes).toMatchObject([{ value: again, base: drawn }])
    })

    it('a text later than the one met is the one kept', () => {
      const { set, ledger } = replayed()
      ledger.giveWay(edit, drawn, paul, now)
      expect(replay(set, { current: { ...drawn, name: 'Lea' }, absenceProved: false }).overridden).toMatchObject([{ fields: [{ theirs: 'Lea' }] }])
    })

    // The four below: each kills a mutant the others let live.
    it('a text typed here and still in the edit is not a replayed one after a pass of the replay (a reconnection)', () => {
      const set = session()
      set.type('object', 'z', edit, drawn, { baseline: drawn })
      commit(replay(set, { current: drawn, absenceProved: false, edit, editBase: drawn }))
      expect(set.ledger('object', 'z')!.contradicted(edit, drawn, paul, now)).toEqual([])
    })

    it('noted in V1, then noted again in V2: the note of V2 counts', () => {
      const { set, ledger } = replayed()
      const lea = { ...drawn, name: 'Lea' }
      ledger.meet(edit, drawn, paul, now)
      set.here = V2
      commit(replay(set, { current: drawn, absenceProved: false }))
      ledger.meet(edit, drawn, lea, now)
      expect(ledger.giveWay(edit, drawn, undefined, now)).toEqual({ kept: drawn, theirs: lea })
    })

    it('the original typed back over a colleague\'s: theirs, arriving again, is someone else\'s, as the planner says', () => {
      const doc = (name: string) => ({ id: 'z', name })
      const dead = ledgerOf(page('dead'))
      dead.type(doc('Marie'), doc('drawn'), ['name'])
      dead.written(view(doc('Marie')), at('h1'), new Set(['name']))
      dead.confirm(() => false)
      for (const out of dead.outputs()) out.state = 'confirmed'
      const ledger = ledgerOf(Object.assign(page('tab-1'), { revision: 100, clock: 100 }))
      ledger.hydrate(structuredClone(dead.records()))
      ledger.type(doc('drawn'), doc('Paul'), ['name'])
      const plan = ledger.plan(view(doc('Marie')), at('h1'))
      expect(plan.write, 'void-run guard').toEqual({ name: 'drawn' })
      ledger.commit(plan)
      expect(ledger.plan(view(doc('Paul')), at('h1')).rows, 'the planner').toMatchObject([{ theirs: 'Paul' }])
      expect(ledger.contradicted(doc('drawn'), doc('Marie'), doc('Paul'), now)).toEqual(['name'])
    })

    it('a text of her other tab, in the document and not confirmed, is hers: nothing gives way', () => {
      const doc = (name: string) => ({ id: 'z', name })
      const holds = holding('h1')
      const dead = ledgerOf(page('dead'))
      dead.type(doc('T1'), doc('drawn'), ['name'])
      dead.written(view(doc('T1'), { holds }), at('h1'), new Set(['name']))
      dead.type(doc('T1b'), doc('T1'), ['name'])
      const ledger = ledgerOf(Object.assign(page('tab-1'), { revision: 100, clock: 100 }))
      ledger.hydrate(structuredClone(dead.records()))
      ledger.type(doc('T2'), doc('drawn'), ['name'])
      // Typed without seeing T1.
      for (const { texts } of ledger.texts) if (texts.name) texts.name.over = texts.name.over.filter((print) => !String(print).includes('T1'))
      const plan = ledger.plan(view(doc('drawn')), at('h2'))
      ledger.commit(plan)
      expect(plan.write, 'void-run guard').toEqual({ name: 'T2' })
      expect(ledger.plan(view(doc('T1'), { holds }), at('h2')).write, 'the planner writes over it').toEqual({ name: 'T2' })
      expect(ledger.contradicted(doc('T2'), doc('drawn'), doc('T1'), { holds })).toEqual([])
    })
  })

  it('an object she made, confirmed here then gone, is offered; before the server had it, put back', () => {
    const set = session()
    set.type('object', 'z', typed, undefined, {})
    expect(replay(set, {}).writes).toMatchObject([{ id: 'z', value: typed }])
    const ledger = set.ledger('object', 'z')!
    ledger.written(view(typed, { holds: holding('h1') }), at('h1'), new Set(['name']))
    ledger.absent = true
    ledger.confirm(() => true)
    set.type('object', 'z', { ...typed, description: 'owed' }, typed, {})
    const plan = replay(set, {})
    expect(plan.writes).toEqual([])
    expect(plan.overridden).toMatchObject([{ id: 'z', deleted: { name: 'Marie', description: 'owed' } }])
  })

  it('a connection she drew, one end deleted since: offered, never put back hanging from nothing', () => {
    const set = session()
    const drawn = { id: 'k', fromId: 'a', toId: 'gone', label: '' }
    set.type('connection', 'k', drawn, undefined, {})
    const plan = replay(set, {}, ['gone'])
    expect(plan.writes).toEqual([])
    expect(plan.overridden).toMatchObject([{ kind: 'connection', id: 'k', deleted: drawn }])
  })
})

// Each one kills a mutant no test saw (2026-12-24).
describe('the ledgers of a session: dates, proofs and copies', () => {
  function session(): LedgerSet {
    let count = 0
    const set = new LedgerSet('tab-1', 'default/current', { nextRevision: () => ++count, nextSequence: () => ++count, atLeast: () => {} })
    set.here = V1
    return set
  }
  const v4 = (id: string, revision: number, more: Record<string, unknown> = {}) => ({
    op: 'upsert', kind: 'object', id, workspaceKey: 'default/current', revision, recordedAt: revision, snapshot: { id, name: 'v4' }, baseline: { id, name: 'Base' },
    typed: ['name'], writtenInWorkspace: V1, writtenInBatchId: `batch-${id}`, ...more,
  })

  it('a text offered whose write no document has: the server is asked about the older write', () => {
    const typed = { id: 'z', name: 'Marie', technology: 'T' }
    const journal = new PendingEntityIntents('tab-1')
    journal.showing('default/current', V1)
    journal.recordTyped('default/current', 'object', 'z', { id: 'z', name: 'Base', technology: 'T' }, { id: 'z', name: 'Base' })
    const ledger = journal.ledgers('default/current').ledger('object', 'z')!
    ledger.written(view({ id: 'z', name: 'Base', technology: 'T' }), at('h1'), new Set(['technology']))
    journal.recordTyped('default/current', 'object', 'z', typed, { id: 'z', name: 'Base', technology: 'T' })
    ledger.written(view(typed, { holds: holding('h1', 'h2') }), at('h2'), new Set(['name']))
    const pauls = { id: 'z', name: 'Paul', technology: 'T' }
    const planned = (more: Partial<ReplayView>) => {
      const decision = ledger.plan(view(pauls, { holds: holding('h1'), ...more }), at('h1'))
      return { rows: decision.rows.length, heads: decision.next.texts.flatMap((record) => record.outs).flatMap((out) => out.carriers.flatMap((carrier) => carrier.heads)) }
    }
    expect(planned({}), 'lost: forgotten').toEqual({ rows: 1, heads: ['h1'] })
    expect(planned({ upToDate: false }), 'nobody can tell yet: kept').toEqual({ rows: 1, heads: ['h1', 'h2'] })
    ledger.commit(ledger.plan(view(pauls, { holds: holding('h1'), upToDate: false }), at('h1')))
    expect(planned({ serverHolds: (out) => out.carriers[0].heads.includes('h2') }), 'offered before, the server has it: kept').toEqual({ rows: 0, heads: ['h1', 'h2'] })
    expect(planned({}), 'control').toEqual({ rows: 0, heads: ['h1'] })
  })

  it('the last text replaced is the one a late copy shows, however many came before', () => {
    let clock = 0
    let revision = 0
    const host: LedgerHost = { tabId: 'tab-1', here: V1, holding: null, nextRevision: () => ++revision, nextAt: () => ++clock, writeTime: () => clock, stamp() {} }
    const ledger = new EntityLedger(host, 'default/current', 'object', 'z')
    let before: Record<string, unknown> = { id: 'z', name: 'drawn' }
    for (let i = 1; i <= 20; i++) {
      const next = { id: 'z', name: `text ${i}` }
      ledger.type(next, before, ['name'])
      ledger.written(view(next, { holds: holding(`h${i}`) }), at(`h${i}`), new Set(['name']))
      before = next
    }
    ledger.confirm(() => true)
    expect(ledger.empty, 'void-run guard: confirmed').toBe(true)
    ledger.type({ ...before, technology: 'G' }, before, ['technology'])
    expect(ledger.caughtUp({ id: 'z', name: 'text 19' })).toEqual({ id: 'z', name: 'text 20' })
  })

  it('a v4 text whose batch was lost does not take the proof of the next write', () => {
    const set = session()
    set.hydrate([v4('z', 5)], 'v4-tab')
    set.type('object', 'z', { id: 'z', name: 'v4', technology: 'T' }, { id: 'z', name: 'v4' }, { baseline: { id: 'z', name: 'Base' } })
    set.ledger('object', 'z')!.written(view({ id: 'z', name: 'Base', technology: 'T' }), { ...at('h2'), batch: 'batch-2' }, new Set(['technology']))
    set.markSent('object', 'z', 100, { workspace: V1, carriers: at('h2').carriers }, false)
    const states = set.ledger('object', 'z')!.outputs().map(({ batch, state }) => [batch, state])
    expect(states).toEqual([['batch-z', 'written'], ['batch-2', 'sent']])
  })

  it('a v4 write the replay finds in the documents is dated then, and the server is asked about it after a reload', () => {
    const journal = new PendingEntityIntents('tab-1')
    journal.showing('default/current', V1)
    const set = journal.ledgers('default/current')
    journal.recordTyped('default/current', 'object', 'a', { id: 'a', name: 'A' }, { id: 'a', name: 'Base' })
    set.ledger('object', 'a')!.written(view({ id: 'a', name: 'A' }), at('h1'), new Set(['name']))
    set.hydrate([v4('z', 0)], 'v4-tab')
    set.markSent('object', 'z', 100, { workspace: V1, carriers: at('h2').carriers }, false, () => true)
    expect(journal.sentCarriers('default/current', V1), 'control: before the reload').toEqual([{ documentId: 'doc', heads: ['h2'] }])
    const page = new PendingEntityIntents('tab-2')
    page.showing('default/current', V1)
    page.hydrate('default/current', structuredClone(journal.serialize('default/current')))
    expect(page.sentCarriers('default/current', V1)).toEqual([{ documentId: 'doc', heads: ['h2'] }])
  })

  it('of the v4 writes, which carry no date, the server is asked about the last one', () => {
    const sent = (head: string) => ({ sent: { workspace: V1, carriers: [{ documentId: 'doc', heads: [head] }] } })
    const page = new PendingEntityIntents('tab-2')
    page.showing('default/current', V1)
    page.hydrate('default/current', [v4('z', 9, sent('h9')), v4('a', 3, sent('h3'))] as never)
    expect(page.sentCarriers('default/current', V1)).toEqual([{ documentId: 'doc', heads: ['h9'] }])
  })

  it('the clock set back between two pages: the new write still comes after the old one', () => {
    const write = (journal: PendingEntityIntents, id: string, head: string) => {
      journal.recordTyped('default/current', 'object', id, { id, name: head }, { id, name: 'Base' })
      journal.ledgers('default/current').ledger('object', id)!.written(view({ id, name: head }), at(head), new Set(['name']))
    }
    const open = (tab: string, from?: PendingEntityIntents) => {
      const page = new PendingEntityIntents(tab)
      page.showing('default/current', V1)
      if (from) page.hydrate('default/current', structuredClone(from.serialize('default/current')))
      return page
    }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(2_000_000)
    try {
      const first = open('tab-1')
      write(first, 'a', 'h1')
      clock.mockReturnValue(1_000_000)
      const second = open('tab-2', first)
      write(second, 'b', 'h2')
      expect(open('tab-3', second).sentCarriers('default/current', V1)).toEqual([{ documentId: 'doc', heads: ['h2'] }])
    } finally { clock.mockRestore() }
  })

  it('a text seen in two documents is saved when both are', () => {
    const set = session()
    set.type('object', 'z', { id: 'z', name: 'Marie' }, { id: 'z', name: 'Base' }, { baseline: { id: 'z', name: 'Base' } })
    const two = ['doc', 'meta'].map((documentId) => ({ documentId, heads: ['h1'] }))
    set.ledger('object', 'z')!.written(view({ id: 'z', name: 'Marie' }), { carriers: two }, new Set(['name']))
    set.markSent('object', 'z', 100, { workspace: V1, carriers: [two[1]] }, false)
    expect(set.ledger('object', 'z')!.outputs()).toMatchObject([{ state: 'written' }])
    set.markSent('object', 'z', 100, { workspace: V1, carriers: two }, false)
    expect(set.ledger('object', 'z')!.outputs()).toMatchObject([{ state: 'sent' }])
  })
})

// Each one kills a mutant no test saw (2026-12-24, second pass).
describe('an output kept, an output dropped', () => {
  function host(): LedgerHost & { here: string | null } {
    let clock = 0
    let revision = 0
    return { tabId: 'tab-1', here: V1, holding: null, nextRevision: () => ++revision, nextAt: () => ++clock, writeTime: () => clock, stamp() {} }
  }
  const marie = { id: 'z', name: 'Marie' }
  const base = { id: 'z', name: 'Base' }
  const paul = { id: 'z', name: 'Paul' }
  const typed = (host: LedgerHost) => {
    const ledger = new EntityLedger(host, 'default/current', 'object', 'z')
    ledger.type(marie, base, ['name'])
    ledger.written(view(marie, { holds: holding('h1') }), at('h1'), new Set(['name']))
    return ledger
  }
  const states = (ledger: EntityLedger) => ledger.outputs().map((out) => [out.workspace, out.state, out.carriers[0].heads[0]])

  it('the last text, not saved by the server, shows over a text she never saw', () => {
    const ledger = typed(host())
    expect(states(ledger), 'void-run guard').toEqual([[V1, 'written', 'h1']])
    expect(ledger.newest(marie, paul)).toEqual(marie)
    for (const out of ledger.outputs()) out.state = 'sent'
    expect(ledger.newest(marie, paul)).toEqual(marie)
  })

  it('a later write of ANOTHER field does not make it an older text', () => {
    const ledger = typed(host())
    const both = { ...marie, technology: 'T' }
    ledger.type(both, marie, ['technology'])
    ledger.written(view(both, { holds: holding('h1', 'h2') }), at('h2'), new Set(['technology']))
    expect(states(ledger), 'void-run guard').toHaveLength(2)
    expect(ledger.newest(both, { ...paul, technology: 'T' })).toEqual(both)
  })

  it('saved in V1, then in V2, written again in V1: the one saved in V1 is still known', () => {
    const shown = host()
    const ledger = typed(shown)
    for (const out of ledger.outputs()) out.state = 'sent'
    shown.here = V2
    ledger.written(view(marie, { holds: holding('h2') }), at('h2'), new Set(['name']))
    for (const out of ledger.outputs()) out.state = 'sent'
    expect(states(ledger), 'void-run guard').toEqual([[V1, 'sent', 'h1'], [V2, 'sent', 'h2']])
    shown.here = V1
    ledger.written(view(marie), at('h3'), new Set(['name']))
    expect(states(ledger)).toEqual([[V1, 'sent', 'h1'], [V2, 'sent', 'h2'], [V1, 'written', 'h3']])
  })

  it('offered in V2, whose documents never had the write of V1: that write is still V1\'s to confirm', () => {
    const shown = host()
    const ledger = typed(shown)
    ledger.type({ ...marie, technology: 'T' }, marie, ['technology'])
    shown.here = V2
    const decision = ledger.plan(view(paul), at('h2'))
    expect(decision.rows, 'void-run guard: offered').toMatchObject([{ field: 'name' }])
    expect(decision.next.texts.flatMap((record) => record.outs).map((out) => out.workspace)).toEqual([V1])
  })

  const heads = (texts: readonly { outs: Output[] }[]) => texts.flatMap((record) => record.outs).map((out) => out.carriers[0].heads[0])
  /** The name offered over Paul's while nobody could tell what the documents hold; the technology still owed. */
  const offeredEarly = () => {
    const ledger = typed(host())
    ledger.type({ ...marie, technology: 'T' }, marie, ['technology'])
    const first = ledger.plan(view(paul, { upToDate: false }), at('h9'))
    expect(first.rows, 'void-run guard: offered').toMatchObject([{ field: 'name' }])
    ledger.commit(first)
    expect(states(ledger), 'void-run guard: kept').toEqual([[V1, 'written', 'h1']])
    return ledger
  }

  it('offered, then the documents turn out to have the write: kept', () => {
    const ledger = offeredEarly()
    expect(heads(ledger.plan(view(paul), at('h9')).next.texts), 'control: lost').toEqual([])
    expect(heads(ledger.plan(view(paul, { holds: holding('h1') }), at('h9')).next.texts)).toEqual(['h1'])
  })

  it('offered, then confirmed: kept', () => {
    const ledger = offeredEarly()
    ledger.confirm(() => true)
    expect(states(ledger), 'void-run guard').toEqual([[V1, 'confirmed', 'h1']])
    expect(heads(ledger.plan(view(paul), at('h9')).next.texts)).toEqual(['h1'])
  })

  it('one lost write of two texts, only one offered: kept until the other is written again', () => {
    const both = { ...marie, technology: 'T' }
    const ledger = new EntityLedger(host(), 'default/current', 'object', 'z')
    ledger.type(both, { ...base, technology: 'old' }, ['name', 'technology'])
    ledger.written(view(both, { holds: holding('h1') }), at('h1'), new Set(['name', 'technology']))
    const decision = ledger.plan(view({ ...paul, technology: 'old' }), at('h9'))
    expect([decision.rows.map((row) => row.kind === 'field' && row.field), decision.write], 'void-run guard').toEqual([['name'], { technology: 'T' }])
    expect(heads(decision.next.texts)).toEqual(['h1'])
  })

  it('the lost, offered write of a second record goes too', () => {
    const shown = host()
    const ledger = typed(shown)
    shown.here = V2
    ledger.type({ ...marie, technology: 'T' }, marie, ['technology'])
    ledger.written(view({ ...base, technology: 'T' }), at('h2'), new Set(['technology']))
    expect(states(ledger), 'void-run guard').toEqual([[V1, 'written', 'h1'], [V2, 'written', 'h2']])
    expect(ledger.records(), 'void-run guard: two records').toHaveLength(2)
    const decision = ledger.plan(view({ ...base, technology: 'his' }), at('h9'))
    expect(decision.rows, 'void-run guard: offered').toMatchObject([{ field: 'technology' }])
    expect(heads(decision.next.texts)).not.toContain('h2')
  })
})

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const RUNS = Number(env.RC19_RUNS ?? 4_000)
const FROM = Number(env.RC19_SEED ?? 1)

const E = ['type', 'type', 'type', 'save', 'write', 'flush', 'sync', 'prove'] as const
const M = ['moved', 'moved', 'movedUnseen', 'booted', 'booted', 'copy', 'switch', 'follow', 'carry', 'replay'] as const
const P = ['paul', 'paul', 'restart', 'offline', 'online', 'back', 'reap'] as const
const D = ['delete', 'undo', 'changedMind'] as const
/** `lost`: the sequences that still lose something among seeds 1 to 4 000, the
 * limits the rule accepts: two tabs that delete and undo in turn; a colleague
 * who puts back exactly what she saw. And one the judge counts wrongly:
 * `paul:name delete write sync undo type:name`, where the undo shows her the
 * colleague's text before she types over it. Never more. */
const SHAPES: ReadonlyArray<{ name: string; shape: Shape; lost: number }> = [
  { name: 'one tab, texts', shape: { kinds: [...E, ...M, ...P], length: 14, tabs: 1 }, lost: 0 },
  { name: 'one tab, deletes', shape: { kinds: [...E, ...M, ...D, 'restart', 'offline', 'online'], length: 14, tabs: 1, typedBack: 0 }, lost: 0 },
  { name: 'two tabs, texts', shape: { kinds: [...E, ...M, ...P, 'open'], length: 16, tabs: 2 }, lost: 0 },
  { name: 'two tabs, deletes', shape: { kinds: [...E, ...M, ...D, 'open', 'openBooted'], length: 14, tabs: 2, typedBack: 0 }, lost: 6 },
  { name: 'one tab, deletes, a colleague', shape: { kinds: [...E, ...M, ...D, ...P], length: 14, tabs: 1 }, lost: 5 },
  { name: 'one version, deletes, a colleague', shape: { kinds: [...E, ...D, 'restart', 'booted', 'paul', 'paul', 'offline', 'online'], length: 16, tabs: 1 }, lost: 11 },
  { name: 'one version, texts, a colleague', shape: { kinds: [...E, 'restart', 'booted', 'paul', 'paul', 'reap', 'offline', 'online'], length: 16, tabs: 1, typedBack: 0.3 }, lost: 0 },
  { name: 'moves, the original put back', shape: { kinds: [...E, ...M, ...P], length: 18, tabs: 1, typedBack: 0.4 }, lost: 0 },
  { name: 'two tabs, deletes, a colleague', shape: { kinds: [...E, ...M, ...D, ...P, 'open', 'openBooted'], length: 16, tabs: 2 }, lost: 10 },
]

/** WIDE: two objects in one document, the deletes in another. */
const X = ['typeOther', 'typeOther', 'slowSave', 'unsent', 'flushMeta'] as const
const WIDE: ReadonlyArray<{ name: string; shape: Shape; start: 'present' | 'absent'; lost: number }> = [
  { name: 'texts, moves', shape: { kinds: [...E, ...X, ...M, 'restart', 'restartBooted', 'offline', 'online'], length: 16, tabs: 1 }, start: 'present', lost: 0 },
  { name: 'an object just made', shape: { kinds: [...E, ...X, ...M, 'restart', 'restartBooted', 'offline', 'online'], length: 16, tabs: 1 }, start: 'absent', lost: 0 },
  { name: 'deletes, moves', shape: { kinds: [...E, ...X, ...M, ...D, 'restart', 'restartBooted'], length: 16, tabs: 1, typedBack: 0 }, start: 'present', lost: 0 },
  // The one: a colleague who puts the original back (`caughtUp`), as on develop.
  { name: 'two tabs, texts, a colleague', shape: { kinds: [...E, ...X, ...M, ...P, 'open'], length: 18, tabs: 2 }, start: 'present', lost: 1 },
]

describe('in the simulator, two objects and two documents', () => {
  // Reviews, 2026-12-24: each proof was about another write than the text's.
  it.each([
    ['the other object, written before, vouched for it after a reload', 'present',
      'type:name write typeOther write flush sync type:name write flush crash open carry prove copy switch follow'],
    ['the deletes, saved first, vouched for the name of an object just made', 'absent',
      'type:name write flush sync type:description write flushMeta prove copy switch follow'],
  ] as const)('%s', (_name, start, events) => {
    expect(run(serverPath(), script(events), { start, wide: true }).losses).toEqual([])
  })

  // The wide simulator, 2026-12-24: the object keeps, for a put-back, what was
  // on screen when it was made. That first text is hers too.
  it.each([
    ['changed', 'type:name type:name crash', 'marie-2'],
    ['changed, another version', 'type:name type:name copy switch', 'marie-2'],
    ['erased', 'type:name type:name! crash', undefined],
    ['erased, another version', 'copy switch type:name type:name!', undefined],
  ])('an object just made, its text %s before the first write: the last one comes back, no row', (_name, events, name) => {
    const { losses, final, rows } = run(serverPath(), script(events), { start: 'absent', wide: true })
    expect({ losses, name: final?.name, rows }).toEqual({ losses: [], name, rows: 0 })
  })

  it('a colleague who writes in the object just made is not taken for her: his text stays, hers is a row', () => {
    const { losses, final, rows } = run(serverPath(), script('type:name type:name write flush sync offline type:name write flush crash online paul:name open carry replay'), { start: 'absent', wide: true })
    expect({ losses, name: final?.name, rows }).toEqual({ losses: [], name: 'paul-12', rows: 1 })
    const ledger = ledgerOf(page())
    ledger.create({ id: 'z', name: 'New' })
    ledger.type({ id: 'z', name: 'New' }, undefined, ['name'])
    ledger.type({ id: 'z', name: 'Marie' }, { id: 'z', name: 'New' }, ['name'])
    const beside = ledger.plan(view({ id: 'z', name: 'Paul' }), at('h1'))
    expect(beside.write).toBeUndefined()
    expect(beside.rows).toMatchObject([{ kind: 'field', mine: 'Marie', theirs: 'Paul' }])
    expect(ledger.plan(view({ id: 'z', name: 'New' }), at('h1')).write, 'control: her own first text').toEqual({ name: 'Marie' })
  })

  for (const { name, shape, start, lost } of WIDE) {
    it(`at random: ${name}`, () => {
      const path = serverPath()
      const kindOf = (events: readonly SimEvent[]): LossKind | undefined => run(path, events, { start, wide: true }).losses[0]?.kind
      const found: string[] = []
      for (let seed = FROM; seed < FROM + RUNS; seed++) {
        const events = sequence(seed, shape)
        const kind = kindOf(events)
        if (kind) found.push(`${kind}: '${show(found.length < 12 ? shrink(events, (candidate) => kindOf(candidate) === kind) : events)}'`)
      }
      expect(found.length, `${found.length} of ${lost}: ${found.slice(0, 12).join('  ')}`).toBeLessThanOrEqual(lost)
    }, 120_000)
  }
})

describe('in the simulator, a write lost with its page', () => {
  // 2026-12-24: the disk still held the text erased, or typed back, and
  // the journal had forgotten it was hers: it came back, without a row.
  it.each([
    'type:description write type:description! replay write crash',
    'type:description write flush type:description! write crash',
    'type:name write flush type:name write flush type:name! write crash',
    'type:name write flush type:description write flush type:name! type:description! write crash',
  ])('a text put back to the original stays so: %s', (events) => {
    expect(run(serverPath(), script(events))).toMatchObject({ losses: [], rows: 0 })
  })
})

describe('in the simulator, a text offered whose write was lost', () => {
  // 2026-12-24: that write stayed the last of its document, so the
  // server was asked about heads it can never have.
  it.each([
    'type:shortDescription write flush type:name write crash open paul:name',
    'offline type:description write flush type:name paul:name write crash open',
    'type:shortDescription write flush type:name write crash open paul:name carry replay write flush sync prove paul:shortDescription! sync copy switch',
  ])('the older writes are still confirmed: %s', (events) => {
    expect(run(serverPath(), script(events))).toMatchObject({ losses: [], rows: 1 })
  })
})

describe('in the simulator', () => {
  for (const { name, shape, lost } of SHAPES) {
    it(`at random: ${name}`, () => {
      const path = serverPath()
      const kindOf = (events: readonly SimEvent[]): LossKind | undefined => run(path, events).losses[0]?.kind
      const found: string[] = []
      for (let seed = FROM; seed < FROM + RUNS; seed++) {
        const events = sequence(seed, shape)
        const kind = kindOf(events)
        if (kind) found.push(`${kind}: RC19_SEQ='${show(found.length < 20 ? shrink(events, (candidate) => kindOf(candidate) === kind) : events)}'`)
      }
      expect(found.length, `${found.length} of ${lost}: ${found.join('  ')}`).toBeLessThanOrEqual(lost)
    }, 120_000)
  }

  it('the journal read back from the disk after every event changes nothing', () => {
    const path = serverPath()
    const same = (events: readonly SimEvent[]) => JSON.stringify(run(path, events)) === JSON.stringify(run(path, events, { rereadEveryStep: true }))
    for (const { shape } of SHAPES.filter((item) => item.name.includes('texts'))) {
      for (let seed = FROM; seed < FROM + RUNS / 4; seed++) {
        const events = sequence(seed, shape)
        if (!same(events)) expect.fail(`seed ${seed}: RC19_SEQ='${show(shrink(events, (candidate) => !same(candidate)))}'`)
      }
    }
  }, 60_000)
})
