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

import { create } from 'zustand'
import { SKY_VIEW } from '../canvas3d/sky/layout'
import { boardStyle } from '../canvas3d/boardStyle'
import { CAMERA_PRESETS } from '../canvas3d/presets'
import { watchOthersEdits, writeEditsNow } from '../lib/automerge/bridge'
import { isLowerConnectionId } from '../lib/diagrams/lowerRouting'
import { deepEqual, diffModel, type Change, type DiffableState } from '../lib/history/modelDiff'
import { undoHistory } from '../lib/history/undoHistory'
import type { LayoutSolution } from '../lib/layout/graph'
import type { Diagram } from '../types'
import { useModelStore } from './modelStore'
import { useUIStore } from './uiStore'
import { readActiveTheme } from '../themes/active'
import { canvasVariant } from '../themes/registry'
import { objectsForDiagramLayout } from '../themes/shapeSize'

export type AutoLayoutPhase =
  | { kind: 'placing' }
  | { kind: 'searching'; step: number; total: number }
  | { kind: 'ended'; outcome: AutoLayoutOutcome }

/** `refused`: the quick layout itself was not written, `stopped`: the search gave way,
 * both because someone was editing the diagram. */
export type AutoLayoutOutcome = 'better' | 'same' | 'stopped' | 'refused' | 'failed'

interface AutoLayoutState {
  /** The diagram `phase` is about; the user may have opened another one since. */
  diagramId: string | null
  phase: AutoLayoutPhase | null
  /** Lay the open diagram out, then look for a better layout in the background. */
  start(): Promise<void>
  /** Give up the search. */
  stop(): void
}

/** A result ready to be written waits this long for the user to finish a drag. */
const GESTURE_WAIT_MS = 10_000
const GESTURE_ASK_MS = 100
/** How long the way a run ended stays on screen. */
const MESSAGE_MS = 6_000

/** Only the latest run may write or speak. */
let latestRun: object | null = null
/** Whether everything is still as a complete run left it: another one would find
 * the same thing, after showing the quick layout again. */
let asLeft: () => boolean = () => false

type Seen = 'same' | 'edited' | 'elsewhere'

type Trim = typeof import('../lib/layout/graph').trimLayoutContext

const NO_BOX = { position: { x: 0, y: 0 }, size: { width: 0, height: 0 } }

/** What the open diagram's layout reads and draws, without what the app writes by
 * itself: the canvas stamps a group's missing box on it and on the diagram
 * (CanvasView), and a server render stamps the diagram's boxes on its shapes and
 * groups (diagramRender.ts, static plane), after our own write as after any other. */
function drawn(diagramId: string, trim: Trim): DiffableState | null {
  const model = useModelStore.getState()
  const diagram = model.diagrams.find((d) => d.id === diagramId)
  if (!diagram || model.currentDiagramId !== diagramId) return null
  const { objects, connections, groups } = trim(diagram, model)
  const boxed = new Set(diagram.groupIds)
  // Derived lines come back under other ids; one that ends on a group is not in the trim.
  const derived = new Set(model.connections.flatMap((c) => (c.kind === 'lower' ? c.id : [])))
  const shapes = (layer: Diagram['layouts']) => layer && Object.fromEntries(Object.entries(layer).filter(([id]) => !boxed.has(id)))
  return {
    objects: objects.map((object) => ({ ...object, ...(diagram.layouts?.[object.id] ? NO_BOX : { position: NO_BOX.position }) })),
    connections,
    groups: groups.map((group) => ({ ...group, ...NO_BOX })),
    diagrams: [{
      id: diagram.id,
      name: '',
      type: diagram.type,
      objectIds: diagram.objectIds,
      connectionIds: diagram.connectionIds.filter((id) => !derived.has(id) && !isLowerConnectionId(id)),
      groupIds: diagram.groupIds,
      layouts: shapes(diagram.layouts),
      layouts3d: shapes(diagram.layouts3d),
      // Absent from older documents until our own write adds it, empty.
      lowerRouting: diagram.lowerRouting ?? {},
      defaultConnectionShape: diagram.defaultConnectionShape,
      detailsOnHover: diagram.detailsOnHover === true,
    }],
  }
}

/** Where a layout was asked for: a result only fits the board it was made for. */
function board(): string {
  const { canvasViewMode, cameraPreset } = useUIStore.getState()
  return canvasViewMode === '3d' ? `3d:${cameraPreset}` : '2d'
}

const isMove = (change: Change): boolean => change.type === 'layout'
  && (!change.before || !change.after || deepEqual(change.before.size, change.after.size))

/** Asks later what happened to the diagram since now: `elsewhere` when the user went to
 * another diagram, workspace or board, or may no longer edit; `edited` for an edit of
 * the user (the undo stack) or of anyone else in the diagram's document or the store.
 * A colleague's change that lives in another document (who is in a group, a renamed
 * shape) counts once the store shows it, up to a few seconds later: the layout then
 * goes over theirs without undoing it. With `othersMayMove`, for the quick layout: shapes
 * moved by others do not count, since it places every shape wherever it was, and their
 * other changes count only once the store shows them. */
function watch(diagramId: string, trim: Trim, { othersMayMove = false } = {}): () => Seen {
  undoHistory.seal()
  const step = undoHistory.top()
  const undone = undoHistory.nextRedo()
  const scope = undoHistory.scope
  const from = board()
  const before = drawn(diagramId, trim)
  const othersEdited = watchOthersEdits()
  return () => {
    const after = drawn(diagramId, trim)
    if (!before || !after || undoHistory.scope !== scope || board() !== from) return 'elsewhere'
    if (undoHistory.top() !== step || undoHistory.nextRedo() !== undone) return 'edited'
    if (!othersMayMove && othersEdited()) return 'edited'
    return [...diffModel(before, after).values()].every((change) => othersMayMove && isMove(change)) ? 'same' : 'edited'
  }
}

const ended = (outcome: AutoLayoutOutcome): AutoLayoutPhase => ({ kind: 'ended', outcome })

/** Sends what was just drawn to the document, in the same task. A refusal stops nothing,
 * as when the document was written a moment later: the badge stays on "Saving", and the
 * next write takes this one along. */
function sendNow(): void {
  try {
    writeEditsNow()
  } catch (error) {
    console.error('[layout] drawn, but refused by the document for now', error)
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

/** Resolves once the canvas is at rest and what the user just did is in the store. */
async function canvasAtRest(): Promise<boolean> {
  const until = Date.now() + GESTURE_WAIT_MS
  do {
    // The release of a drag is written by handlers of the same event: look again after them.
    if (!undoHistory.busyOnCanvas()) await pause(0)
    if (!undoHistory.busyOnCanvas()) return true
    await pause(GESTURE_ASK_MS)
  } while (Date.now() < until)
  return false
}

export const useAutoLayoutStore = create<AutoLayoutState>((set, get) => {
  async function lay(diagramId: string, run: object): Promise<AutoLayoutPhase | null> {
    // Loaded on the first click, ELK with them, so none of it is in the main bundle.
    const [layout, { trimLayoutContext }, { layoutWorkerPool }, { worthSearching }, { searchLayout, SEARCH_ROUNDS }] = await Promise.all([
      import('../lib/layout'),
      import('../lib/layout/graph'),
      import('../lib/layout/layoutRunner'),
      import('../lib/layout/search/judge'),
      import('../lib/layout/search/search'),
    ])
    const model = useModelStore.getState()
    const diagram = model.getCurrentDiagram()
    if (latestRun !== run || diagram?.id !== diagramId) return null
    const ui = useUIStore.getState()
    const { skin } = readActiveTheme()
    const sky = ui.cameraPreset === 'iso' && boardStyle(skin).home === 'sky'
    const preset = CAMERA_PRESETS[ui.cameraPreset]
    const view = {
      space: ui.canvasViewMode,
      cameraRx: sky ? SKY_VIEW.polar : preset.rx,
      cameraRz: sky ? SKY_VIEW.azimuth : preset.rz,
    }
    const art = view.space === '2d' ? canvasVariant(skin)?.art : '3d'
    const ctx = {
      objects: objectsForDiagramLayout(art, diagram, model.objects),
      connections: model.connections, groups: model.groups,
    }
    const write = (result: Pick<LayoutSolution, 'layouts' | 'connPatches'>) => {
      useModelStore.getState().applyDiagramLayout(
        diagram.id,
        result.layouts,
        Object.entries(result.connPatches).map(([id, patch]) => ({ id, ...patch })),
        view.space,
      )
    }

    const input = watch(diagramId, trimLayoutContext, { othersMayMove: true })
    const quick = await layout.optimizeDiagram(diagram, ctx, undefined, view)
    let atRest = await canvasAtRest()
    if (latestRun !== run) return null
    let seen = input()
    if (seen === 'elsewhere') return null
    if (!atRest || seen === 'edited') return ended('refused')
    undoHistory.seal()
    const before = undoHistory.top()
    write(quick)
    sendNow()
    // Nothing recorded when the diagram already had this layout.
    const step = undoHistory.top() === before ? null : undoHistory.top()
    ui.requestFit()
    const since = watch(diagramId, trimLayoutContext)

    // Without undo there is no telling the user's edits, nor taking the result back.
    if (!undoHistory.recordable) return null
    if (!worthSearching(quick.input, quick.solution)) {
      asLeft = () => since() === 'same'
      return null
    }
    const pool = await layoutWorkerPool()
    if (latestRun !== run || !pool) return null
    const keepGoing = () => latestRun === run && since() === 'same'
    const show = (at: number) => set({ phase: { kind: 'searching', step: at, total: SEARCH_ROUNDS.length } })
    if (keepGoing()) show(1)
    let found: LayoutSolution | null = null
    let failed = false
    try {
      found = await searchLayout(quick.input, ctx, quick.solution, {
        run: (job) => pool.run(job),
        keepGoing,
        onRound: (done) => { if (done < SEARCH_ROUNDS.length) show(done + 1) },
      })
    } catch (error) {
      console.warn(`[layout] "${diagram.name}": the search for a better layout failed`, error)
      failed = true
    }
    if (found) atRest = await canvasAtRest()
    if (latestRun !== run) return null
    seen = since()
    if (seen === 'elsewhere') return null
    if (failed) return ended('failed')
    if (!atRest || seen === 'edited') return ended('stopped')
    if (!found) {
      asLeft = () => since() === 'same'
      return ended('same')
    }
    const better = layout.inSpace(found, diagram, view)
    // No await from the last look to the document: nothing can arrive in between.
    if (!step || !undoHistory.extend(step, () => write(better))) write(better)
    sendNow()
    ui.requestFit({ keepMovedView: true })
    const left = watch(diagramId, trimLayoutContext)
    asLeft = () => left() === 'same'
    return ended('better')
  }

  return {
    diagramId: null,
    phase: null,
    start: async () => {
      const diagram = useModelStore.getState().getCurrentDiagram()
      if (!diagram || diagram.objectIds.length === 0) return
      const { diagramId, phase } = get()
      if (diagramId === diagram.id && phase && phase.kind !== 'ended') return
      if (asLeft()) {
        useUIStore.getState().requestFit()
        return
      }
      const run = {}
      latestRun = run
      asLeft = () => false
      set({ diagramId: diagram.id, phase: { kind: 'placing' } })
      let end: AutoLayoutPhase | null = null
      try {
        end = await lay(diagram.id, run)
      } finally {
        if (latestRun === run) {
          set({ phase: end })
          // Here, not in the notice: that one goes away with the canvas, and would say
          // it again on coming back.
          if (end) setTimeout(() => { if (get().phase === end) set({ phase: null }) }, MESSAGE_MS)
        }
      }
    },
    stop: () => {
      latestRun = null
      set({ phase: null })
    },
  }
})
