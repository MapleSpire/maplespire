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
 * Lot 0: random sequences of events over the entity-intent journal
 * (`entityIntentsProperties.testkit.ts` says what is simulated and what is not).
 *
 * Three parts:
 *  1. where develop loses nothing, it must stay so (random);
 *  2. the losses develop HAS are written down as they are, and the random draw
 *     must find them by itself: a search that cannot find a known loss proves
 *     nothing about the unknown ones. When a change closes one, its line
 *     goes from `KNOWN_LOSSES` to `KEPT`, and the shapes that kept clear of it
 *     (`SAFE`) take it in: at the end ANYTHING is one of them, and the part
 *     where the draw finds the losses goes away;
 *  3. a journal broken on purpose must be caught by part 1.
 *
 * A failure prints the seed and the shortest sequence that still fails. To play
 * one again: `RC19_SEQ='type:name write flush copy switch' npx vitest run
 * src/lib/automerge/entityIntentsProperties.test.ts -t replays`. To search
 * longer, from another seed: `RC19_RUNS=200000 RC19_SEED=1000000`.
 */
import { describe, expect, it } from 'vitest'
import { PendingEntityIntents } from './entityIntents'
import { serverPath } from './entityIntentLedger.testkit'
import {
  KEY, run, serverPathV4, script, sequence, show, shrink,
  type Loss, type LossKind, type Path, type Shape, type SimEvent, type Value,
} from './entityIntentsProperties.testkit'

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {}
const FIRST_SEED = Number(env.RC19_SEED ?? 1)
const RUNS = Number(env.RC19_RUNS ?? 6_000)
/** The seeds of the parts that need a given number of draws. */
const seeds = (count: number, from = FIRST_SEED): number[] => Array.from({ length: count }, (_, i) => from + i)

const EDITS = ['type', 'type', 'type', 'save', 'write', 'flush', 'sync', 'prove'] as const
/** One version, everything finishing its boot before the next edit. */
const ONE_VERSION: Shape = { kinds: [...EDITS, 'restartBooted', 'offline', 'online', 'delete'], length: 20, tabs: 1, typedBack: 0 }
const WITH_PAUL: Shape = { kinds: [...EDITS, 'restartBooted', 'offline', 'online', 'paul', 'paul'], length: 20, tabs: 1, typedBack: 0 }
/** With a page that dies: without one the journal is never read, and a journal
 * that keeps nothing passes too. */
const TWO_TABS: Shape = { kinds: [...EDITS, 'openBooted', 'restartBooted', 'offline', 'online'], length: 16, tabs: 2, typedBack: 0 }
const MOVES: Shape = { kinds: [...EDITS, 'movedBooted'], length: 16, tabs: 1, typedBack: 0 }
/** Everything the simulator knows, in any order. */
const ANYTHING: Shape = {
  kinds: [...EDITS, 'paul', 'paul', 'paulDelete', 'paulCreate', 'delete', 'undo', 'changedMind', 'moved', 'movedUnseen', 'booted',
    'restart', 'copy', 'switch', 'back', 'follow', 'carry', 'replay', 'offline', 'online', 'reap'],
  length: 14, tabs: 1,
}

type Keep = (events: readonly SimEvent[]) => boolean
const always: Keep = () => true
const atMostOneMove: Keep = (events) => events.filter((event) => event.t === 'switch').length <= 1
/** Never the same field: a replay after a crash writes over what a colleague
 * typed there since (`KNOWN_LOSSES`). */
const paulElsewhere: Keep = (events) => {
  const hers = new Set(events.flatMap((event) => (event.t === 'type' ? [event.field] : [])))
  return !events.some((event) => event.t === 'paul' && hers.has(event.field))
}
/** One tab types, the other opens, takes over, dies: two tabs that both type
 * share one record per object, and a crash loses one of the two texts. */
const oneTabTypes: Keep = (events) => new Set(events.flatMap((event) => (event.t === 'type' ? [event.tab] : []))).size <= 1
/** No edit between the start of a session and the end of its carry. */
const typedOnceBooted: Keep = (events) => {
  let booting = false
  return events.every((event) => {
    if (event.t === 'follow' || event.t === 'open') booting = true
    if (event.t === 'carry') booting = false
    return !(booting && event.t === 'type')
  })
}

interface Found { seed: number; losses: Loss[]; shortest: string }

/** The first seed whose sequence loses something, with its shortest form. */
function firstLoss(path: Path, shape: Shape, from: readonly number[], keep: Keep = always, kinds?: readonly LossKind[]): { found?: Found; played: number } {
  const lossesOf = (events: readonly SimEvent[]) => run(path, events).losses.filter(({ kind }) => !kinds || kinds.includes(kind))
  let played = 0
  for (const seed of from) {
    const events = sequence(seed, shape)
    if (!keep(events)) continue
    played += 1
    const losses = lossesOf(events)
    if (losses.length === 0) continue
    const short = shrink(events, (candidate) => keep(candidate) && lossesOf(candidate).some(({ kind }) => kind === losses[0].kind))
    return { found: { seed, losses: lossesOf(short), shortest: show(short) }, played }
  }
  return { played }
}

const said = (found: Found | undefined): string => (found
  ? `RC19_SEQ='${found.shortest}' seed ${found.seed}: ${found.losses.map((loss) => `${loss.kind} ${loss.field ?? ''} (${loss.detail})`).join('; ')}` : 'nothing lost')

const SAFE: ReadonlyArray<{ name: string; shape: Shape; keep?: Keep }> = [
  { name: 'one version, one tab: edits, deletes, outages, crashes', shape: ONE_VERSION },
  { name: 'one version, one tab, a colleague on other fields: edits, outages, crashes', shape: WITH_PAUL, keep: paulElsewhere },
  { name: 'one version, two tabs, one typing: edits, outages, crashes', shape: TWO_TABS, keep: oneTabTypes },
  { name: 'one change of default version', shape: MOVES, keep: atMostOneMove },
]

describe('random sequences: where develop loses nothing', () => {
  for (const { name, shape, keep } of SAFE) {
    it(name, () => {
      const { found, played } = firstLoss(serverPath(), shape, seeds(RUNS), keep)
      expect(found, said(found)).toBeUndefined()
      expect(played).toBeGreaterThan(RUNS / 3)
    }, 60_000)
  }

  // Not in ANYTHING: there a record set aside is lost by the reading itself
  // ("set aside", below).
  for (const { name, shape } of SAFE) {
    it(`the journal read back from the disk after every event changes nothing: ${name}`, () => {
      const path = serverPath()
      const same = (events: readonly SimEvent[]) => JSON.stringify(run(path, events)) === JSON.stringify(run(path, events, { rereadEveryStep: true }))
      for (const seed of seeds(Math.ceil(RUNS / 2))) {
        const events = sequence(seed, shape)
        if (same(events)) continue
        expect.fail(`seed ${seed}: RC19_SEQ='${show(shrink(events, (candidate) => !same(candidate)))}'`)
      }
    }, 60_000)
  }
})

const BOOTED = 'carry replay write flush'

/** What the journal lost before the v5 form (`entityIntentsV4.testkit.ts`), in the
 * simulator, and the rows it gives now. `bridgeRc19DevelopMeasures.test.ts`
 * says what the real bridge does. */
const KNOWN_LOSSES: ReadonlyArray<{ name: string; events: string; lost: Array<[LossKind, string?]>; rows: number }> = [
  {
    name: 'set aside: typed in V1, another field typed in V2 before the replay, saved, then a crash before the proof: the first is lost',
    events: `type:name write flush copy switch follow carry type:description write flush crash open ${BOOTED}`,
    lost: [['typed-lost', 'name']], rows: 0,
  },
  {
    name: 'typed in V1, another field in V2 before the first is replayed there, then V3: the second is lost',
    events: 'type:name write flush copy switch follow carry type:shortDescription write flush replay write flush copy switch',
    lost: [['typed-lost', 'shortDescription']], rows: 0,
  },
  {
    name: 'typed in V1, carried into V2, another field typed there, then V3: the first is lost',
    events: `type:name write copy switch follow ${BOOTED} type:shortDescription copy switch`,
    lost: [['typed-lost', 'name']], rows: 0,
  },
  {
    name: 'typed in V1, then another field in V2 before the carry is over: the first is lost',
    events: 'type:name write flush copy switch follow type:shortDescription',
    lost: [['typed-lost', 'name']], rows: 0,
  },
  {
    name: 'typed, the page killed before the write, another field typed before the replay: the first is lost',
    events: 'type:name crash open type:shortDescription',
    lost: [['typed-lost', 'name']], rows: 0,
  },
  {
    name: 'two tabs, each its field, one killed before its write: its text is lost',
    events: 'openB type:shortDescription typeB:description crash',
    lost: [['typed-lost', 'shortDescription']], rows: 0,
  },
  {
    name: 'typed in V1, deleted, undone, then V2: the text is lost',
    events: 'type:name write flush delete undo write flush copy switch follow',
    lost: [['typed-lost', 'name']], rows: 0,
  },
  {
    name: 'deleted offline in V1, a colleague changes it in V2: their work goes with it',
    events: 'offline copy delete write flush switch paul:name online',
    lost: [['colleague-deleted', 'name']], rows: 1,
  },
  {
    name: 'typed in V1, the page killed before the write, reopened on V2 where a colleague typed there: overwritten',
    events: 'type:name crash copy switch paul:name open',
    lost: [['colleague-overwritten', 'name']], rows: 1,
  },
  {
    name: 'the same without a new version: typed, the page killed before the write, a colleague types there: overwritten',
    events: 'type:name crash paul:name open',
    lost: [['colleague-overwritten', 'name']], rows: 1,
  },
  {
    name: 'in V1 while it was still the default, but the tab never told, then V2, copied before: the text stays in V1',
    events: 'copy type:name write flush sync switch follow',
    lost: [['typed-lost', 'name']], rows: 0,
  },
  {
    name: 'confirmed by V1 after the default moved, the tab not told yet, then V2: the text stays in V1',
    events: 'copy switch type:name write flush sync follow',
    lost: [['typed-lost', 'name']], rows: 0,
  },
]

/** The same families, on the side develop keeps: not a loss everywhere. */
const KEPT: ReadonlyArray<{ name: string; events: string; rows: number }> = [
  { name: 'typed in V1, then V2: carried', events: 'type:name write flush copy switch', rows: 0 },
  { name: 'typed in V1, a colleague types there in V2: offered back', events: 'type:name write flush copy switch paul:name', rows: 1 },
  { name: 'held: confirmed by V1 once it is no longer the default, then V2: carried', events: 'copy type:name switch write flush sync prove follow', rows: 0 },
  { name: 'set aside, without the crash', events: 'type:name write flush copy switch follow carry type:description write flush replay write flush', rows: 0 },
  { name: 'deleted, undone, the page killed before the write', events: `delete write undo crash open ${BOOTED}`, rows: 0 },
  { name: 'deleted, confirmed, undone', events: 'delete write flush sync prove undo write flush', rows: 0 },
]

describe('what the v4 journal lost, and the journal keeps now', () => {
  for (const { name, events, lost, rows } of KNOWN_LOSSES) {
    it(name, () => {
      const old = run(serverPathV4(), script(events))
      expect(old.losses.map(({ kind, field }) => (field ? [kind, field] : [kind])), 'the journal before the v5 form').toEqual(lost)
      expect(old.rows).toBe(0)
      const now = run(serverPath(), script(events))
      expect(now.losses, 'this one').toEqual([])
      expect(now.rows, 'rows to review').toBe(rows)
    })
  }
  for (const { name, events, rows } of KEPT) {
    it(`kept: ${name}`, () => {
      const outcome = run(serverPath(), script(events))
      expect(outcome.losses).toEqual([])
      expect(outcome.rows).toBe(rows)
    })
  }
})

describe('random sequences: the draw finds the known losses of the old journal by itself', () => {
  // Fixed seeds: these say something of the generator, not of a lucky day.
  it('a work lost over two changes of version, nothing typed during a boot (deferred replay, carried edit)', () => {
    const { found } = firstLoss(serverPathV4(), MOVES, seeds(4_000, 1), typedOnceBooted)
    expect(found?.losses[0].kind, said(found)).toBe('typed-lost')
    expect(found?.shortest.split(' ').filter((word) => word === 'switch')).toHaveLength(2)
  }, 60_000)

  const each: ReadonlyArray<[LossKind, RegExp]> = [
    ['typed-lost', /type/],
    ['object-lost', /delete.* undo/],
    ['colleague-deleted', /delete/],
    ['colleague-overwritten', /paul/],
    ['older-value-back', /type.* type/],
  ]
  for (const [kind, shape] of each) {
    it(`${kind}`, () => {
      const { found } = firstLoss(serverPathV4(), ANYTHING, seeds(4_000, 1), always, [kind])
      expect(found?.losses[0].kind, said(found)).toBe(kind)
      expect(found?.shortest).toMatch(shape)
    }, 60_000)
  }
})

/** Forgets what is saved locally, without the server's proof. */
class ForgetsAtFlush extends PendingEntityIntents {
  markSent(...[workspaceKey, kind, ids, through]: Parameters<PendingEntityIntents['markSent']>): number {
    this.acknowledge(workspaceKey, kind, ids, through)
    return ids.length
  }
}
/** Takes any answer of the server for a proof. */
class ReleasesUnproved extends PendingEntityIntents {
  releaseSent(...[workspaceKey, workspace, , through]: Parameters<PendingEntityIntents['releaseSent']>): number {
    return super.releaseSent(workspaceKey, workspace, () => true, through)
  }
}
/** Never carries into the next version. */
class CarriesNothing extends PendingEntityIntents {
  showing(workspaceKey: string, workspace: string | null): void {
    super.showing(workspaceKey, workspace)
    this.ledgers(workspaceKey).discard((record) => record.origin !== null && record.origin !== workspace)
  }
}
/** Proved, and kept for ever. */
class NeverReleases extends PendingEntityIntents {
  releaseSent(): number { return 0 }
}
/** Never read back after a crash. */
class ReadsNothing extends PendingEntityIntents {
  hydrate(): void { return undefined }
}

describe('random sequences: a broken journal is caught', () => {
  const broken: ReadonlyArray<[string, new (tabId: string) => PendingEntityIntents, Shape, Keep]> = [
    ['forgets at the local flush', ForgetsAtFlush, MOVES, atMostOneMove],
    ['releases without a proof', ReleasesUnproved, MOVES, atMostOneMove],
    ['carries nothing', CarriesNothing, MOVES, atMostOneMove],
    ['reads nothing back', ReadsNothing, ONE_VERSION, always],
    ['reads nothing back, beside a colleague', ReadsNothing, WITH_PAUL, paulElsewhere],
    ['reads nothing back, two tabs', ReadsNothing, TWO_TABS, oneTabTypes],
    ['never releases', NeverReleases, ONE_VERSION, always],
  ]
  for (const [name, Journal, shape, keep] of broken) {
    it(name, () => {
      const { found } = firstLoss(serverPath((tabId) => new Journal(tabId)), shape, seeds(4_000, 1), keep)
      expect(found, 'not caught').toBeDefined()
    }, 60_000)
  }
})

describe('random sequences: the tool itself', () => {
  // Three ways for the judge to stay silent, each found by a review.
  it('the judge sees a whole old record written back over a colleague, a delete taken back, an unknown event', () => {
    const develop = serverPath()
    const broken = (replay: Path['replay']): Path => ({ ...develop, replay })
    const whole = broken((_world, tab) => {
      const [record] = tab.journal.pending(KEY)
      if (record?.op !== 'upsert') return
      const old = { ...record.snapshot } as unknown as Value
      tab.shown = old
      tab.edit = old
      tab.cycleBase = undefined
    })
    const stale = script('type:shortDescription write copy switch paul:name follow carry replay write flush sync')
    expect(run(develop, stale).losses).toEqual([])
    expect(run(whole, stale).losses.map(({ kind, field }) => [kind, field])).toContainEqual(['colleague-overwritten', 'name'])
    let once = false
    const lifts = broken((_world, tab) => {
      if (once || tab.doc.life.alive) return
      once = tab.unTomb = true
    })
    const deleted = script('delete write flush sync prove crash open carry replay write flush')
    expect(run(develop, deleted).losses).toEqual([])
    expect(run(lifts, deleted).losses.map(({ kind }) => kind)).toEqual(['delete-lost'])
    expect(() => script('type:name wirte')).toThrow('wirte')
  })
  it('a row for a text she has replaced since counts as needless', () => {
    expect(run(serverPath(), script('type:name write flush copy switch paul:name')).needless).toBe(0)
    expect(run(serverPath(), script('type:name write flush copy switch paul:name follow carry replay type:name')).needless).toBe(1)
  })

  it('a seed always gives the same sequence and the same end', () => {
    for (const seed of [1, 2, 3, 99]) {
      expect(show(sequence(seed, ANYTHING))).toBe(show(sequence(seed, ANYTHING)))
      const events = sequence(seed, ANYTHING)
      expect(script(show(events))).toEqual(events)
      expect(run(serverPath(), events)).toEqual(run(serverPath(), events))
    }
  })

  // Registered only when asked for: `check-test-skips` counts skips.
  const { RC19_SEQ } = env
  if (RC19_SEQ) it('replays RC19_SEQ', () => {
    const outcome = run(serverPath(), script(RC19_SEQ))
    expect(outcome.losses, JSON.stringify(outcome, null, 2)).toEqual([])
  })
})
