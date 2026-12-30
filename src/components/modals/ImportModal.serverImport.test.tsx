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

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ImportResult, ImportSource } from '../../lib/import/types'
import type { ServerImportJob, StartServerImport } from '../../lib/import/serverImport'
import { isWorkRunning } from '../../lib/version/runningWork'
import { useAutomergeStatus } from '../../stores/automergeStatusStore'

/**
 * The server import: "Generate" on the DSL source sends the SOURCE to the server
 * and follows the job; the client writes nothing (no `importModel`, so the
 * save badge has nothing to wait for). The local import runs only for a draft
 * (the server answers `draft-unsupported`) or on the user's explicit click
 * when the queue is stopped. Offline is said, not worked around.
 */

const mocks = vi.hoisted(() => ({
  importModel: vi.fn(),
  setCurrentDiagram: vi.fn(),
  clearSelection: vi.fn(),
  setCurrentView: vi.fn(),
  start: vi.fn<(ref: unknown, source: string, requestId: string) => Promise<StartServerImport>>(),
  follow: vi.fn(),
  concrete: { landscapeId: 'ls-1', versionId: 'v-7' } as { landscapeId: string; versionId: string } | null,
  diagrams: [] as Array<{ id: string }>,
  listeners: new Set<(state: { diagrams: Array<{ id: string }> }) => void>(),
}))

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) => (values ? `${key}:${JSON.stringify(values)}` : key),
  }),
}))

vi.mock('../../lib/automerge/mintedIdSupply', () => ({ ensureMintedIdCapacity: async (n: number) => n }))

vi.mock('../../lib/automerge/workspaceBinding', () => ({
  documentsWorkspaceFor: () => mocks.concrete,
  installedSessionRootUrl: () => 'automerge:root',
}))

vi.mock('../../lib/import/serverImport', () => ({
  newClientRequestId: () => 'req00000001',
  startServerImport: mocks.start,
  followServerImport: mocks.follow,
  getActiveServerImport: async () => null,
}))

const RESULT: ImportResult = {
  objects: [],
  connections: [],
  groups: [],
  tags: [],
  diagrams: [{ id: 'd1', name: 'One', type: 'context', objectIds: [], connectionIds: [], groupIds: [] }],
  entryDiagramId: 'd1',
  warnings: [],
  stats: { objects: 1, connections: 0, groups: 0, diagrams: 1, byLevel: { context: 1, container: 0, component: 0 } },
}

const source: ImportSource = {
  id: 'structurizr',
  label: 'Structurizr',
  description: 'test source',
  status: 'available',
  serverFormat: 'structurizr-dsl',
  run: async () => RESULT,
}

vi.mock('../../lib/import', () => ({
  importSources: [source],
  getImportSource: (id: string) => (id === 'structurizr' ? source : undefined),
}))

const modelState = () => ({
  importModel: mocks.importModel,
  setCurrentDiagram: mocks.setCurrentDiagram,
  clearSelection: mocks.clearSelection,
  objects: [], connections: [], groups: [], tags: [],
  diagrams: mocks.diagrams,
})

vi.mock('../../stores/modelStore', () => ({
  useModelStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector(modelState()),
    {
      getState: modelState,
      subscribe: (listener: (state: { diagrams: Array<{ id: string }> }) => void) => {
        mocks.listeners.add(listener)
        return () => { mocks.listeners.delete(listener) }
      },
    },
  ),
}))

vi.mock('../../stores/uiStore', () => ({
  useUIStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ setCurrentView: mocks.setCurrentView }),
    { getState: () => ({ setCurrentView: mocks.setCurrentView }) },
  ),
}))

vi.mock('../../stores/workspaceStore', () => ({
  useWorkspaceStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ landscapes: [], readOnly: false, ref: { landscapeId: 'ls-1', versionId: 'current' } }),
    { getState: () => ({ load: async () => undefined, landscapes: [], error: null }) },
  ),
}))

vi.mock('../../stores/draftsStore', () => ({
  useDraftsStore: Object.assign(
    (selector: (s: unknown) => unknown) => selector({ drafts: [] }),
    { getState: () => ({ create: vi.fn(), error: null }) },
  ),
}))

const { ImportModal } = await import('./ImportModal')
const { useServerImportStore } = await import('../../stores/serverImportStore')

const job = (over: Partial<ServerImportJob> = {}): ServerImportJob => ({
  id: 'job-1', landscapeId: 'ls-1', versionId: 'v-7', state: 'pending', phase: 'layout',
  progress: { done: 3, total: 20 }, requestedBy: 'u', requestedAt: '', completedAt: null,
  lastError: null, attempts: 0, outcome: null, ...over,
})

async function generate(onClose = vi.fn()) {
  render(<ImportModal open onClose={onClose} />)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'workspace { }' } })
  fireEvent.click(screen.getByText(/parseAndPreview/))
  await waitFor(() => { expect(screen.getByTestId('import-generate')).toBeTruthy() })
  fireEvent.click(screen.getByTestId('import-generate'))
  return onClose
}

describe('ImportModal — the DSL is imported by the server', () => {
  beforeEach(() => {
    mocks.importModel.mockReset()
    mocks.setCurrentDiagram.mockReset()
    mocks.start.mockReset()
    mocks.follow.mockReset()
    mocks.follow.mockImplementation(() => new Promise(() => {}))
    mocks.concrete = { landscapeId: 'ls-1', versionId: 'v-7' }
    mocks.diagrams = []
    mocks.listeners.clear()
    useServerImportStore.getState().reset()
    useAutomergeStatus.setState({ projectedWorkspace: 'ls-1/current' })
  })
  afterEach(cleanup)

  it('keeps source code left-to-right inside an Arabic dialog', () => {
    render(<div dir="rtl" lang="ar"><ImportModal open onClose={vi.fn()} /></div>)
    const source = screen.getByTestId('import-textarea')
    expect(source.getAttribute('dir')).toBe('ltr')
    const dsl = 'workspace "الطلبات" {\n  model { a -> b "تأكيد" }\n}'
    fireEvent.change(source, { target: { value: dsl } })
    expect((source as HTMLTextAreaElement).value).toBe(dsl)
  })

  it('POSTs the source to the CONCRETE version, writes nothing locally, shows the server’s progress', async () => {
    mocks.start.mockResolvedValue({ kind: 'started', job: job() })
    await generate()
    await waitFor(() => { expect(screen.getByTestId('server-import-progress')).toBeTruthy() })
    expect(mocks.start).toHaveBeenCalledWith({ landscapeId: 'ls-1', versionId: 'v-7' }, 'workspace { }', 'req00000001')
    expect(mocks.importModel).not.toHaveBeenCalled()
    expect(screen.getByTestId('server-import-phase').textContent).toBe('modalsCore.import.server.phase.layout')
    expect(screen.getByTestId('server-import-count').textContent).toContain('"done":3')
    expect((screen.getByTestId('import-generate') as HTMLButtonElement).disabled).toBe(true)
    expect(mocks.follow).toHaveBeenCalledWith({ landscapeId: 'ls-1', versionId: 'v-7' }, 'job-1', expect.any(Function), expect.anything())
  })

  it('applied: lands on the entry diagram once the sync brings it, then closes', async () => {
    mocks.start.mockResolvedValue({ kind: 'started', job: job() })
    const onClose = await generate()
    await waitFor(() => { expect(screen.getByTestId('server-import-progress')).toBeTruthy() })
    act(() => {
      useServerImportStore.setState({ job: job({ state: 'applied', phase: 'done', outcome: { entryDiagramId: 'd-entry', counts: { diagrams: 20 } } }) })
    })
    expect(onClose).not.toHaveBeenCalled()
    act(() => {
      mocks.diagrams = [{ id: 'd-entry' }]
      for (const listener of [...mocks.listeners]) listener({ diagrams: mocks.diagrams })
      // The bridge ignores local navigation inside its remote store update.
      expect(mocks.setCurrentDiagram).not.toHaveBeenCalled()
    })
    await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
    expect(mocks.setCurrentDiagram).toHaveBeenCalledTimes(1)
    expect(mocks.setCurrentDiagram).toHaveBeenCalledWith('d-entry')
    expect(mocks.importModel).not.toHaveBeenCalled()
  })

  it('cancels the pending navigation if the modal closes during the sync notification', async () => {
    mocks.start.mockResolvedValue({ kind: 'started', job: job() })
    const onClose = await generate()
    await waitFor(() => { expect(screen.getByTestId('server-import-progress')).toBeTruthy() })
    act(() => {
      useServerImportStore.setState({ job: job({ state: 'applied', phase: 'done', outcome: { entryDiagramId: 'd-entry', counts: { diagrams: 1 } } }) })
    })
    expect(mocks.listeners.size).toBe(1)
    mocks.diagrams = [{ id: 'd-entry' }]
    for (const listener of [...mocks.listeners]) listener({ diagrams: mocks.diagrams })
    cleanup()
    await Promise.resolve()
    expect(mocks.setCurrentDiagram).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
  })

  it('a draft: the server refuses, the local import runs', async () => {
    mocks.start.mockResolvedValue({ kind: 'draft-unsupported' })
    const onClose = await generate()
    await waitFor(() => { expect(mocks.importModel).toHaveBeenCalledTimes(1) })
    await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
  })

  it('queue stopped: said, and the local import runs only on the user’s click', async () => {
    mocks.start.mockResolvedValue({ kind: 'queue-off' })
    await generate()
    await waitFor(() => { expect(screen.getByTestId('import-local-fallback')).toBeTruthy() })
    expect(screen.getByText('modalsCore.import.server.queueOff')).toBeTruthy()
    expect(mocks.importModel).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('import-local-fallback'))
    expect(isWorkRunning()).toBe(true) // a reload would cut it
    await waitFor(() => { expect(mocks.importModel).toHaveBeenCalledTimes(1) })
  })

  it('offline: said, nothing imported locally, no fallback offered', async () => {
    mocks.start.mockRejectedValue(new TypeError('Failed to fetch'))
    await generate()
    await waitFor(() => { expect(screen.getByText('modalsCore.import.server.offline')).toBeTruthy() })
    expect(mocks.importModel).not.toHaveBeenCalled()
    expect(screen.queryByTestId('import-local-fallback')).toBeNull()
  })

  it('another import already running: its progress is shown, no second job', async () => {
    mocks.start.mockResolvedValue({ kind: 'active', job: job({ id: 'job-0', phase: 'writing' }) })
    await generate()
    await waitFor(() => { expect(screen.getByTestId('server-import-progress').getAttribute('data-phase')).toBe('writing') })
    // A clear « wait for the running import »
    // notice — not an error — over THAT import's progress; nothing else runs.
    expect(screen.getByTestId('server-import-wait').textContent).toBe('modalsCore.import.server.alreadyRunning')
    // Never « wait » and « it is over » at once.
    expect(screen.queryByTestId('server-import-wait-over')).toBeNull()
    expect(screen.queryByTestId('import-error')).toBeNull()
    expect(mocks.start).toHaveBeenCalledTimes(1)
    expect(mocks.importModel).not.toHaveBeenCalled()
    expect((screen.getByTestId('import-generate') as HTMLButtonElement).disabled).toBe(true)
  })

  // The import waited for is NOT this
  // user's. When it ends, the modal neither navigates nor closes: the DSL
  // they pasted and never sent stays, and they can now import it.
  for (const ended of [
    { state: 'applied', phase: 'done', outcome: { entryDiagramId: 'd-other', counts: { diagrams: 20 } } },
    { state: 'failed', phase: 'parsing', lastError: 'parse error' },
  ] as const) {
    it(`waiting for another import that ends ${ended.state}: no navigation, no close, the DSL kept, the import possible again`, async () => {
      mocks.start.mockResolvedValue({ kind: 'active', job: job({ id: 'job-0', phase: 'writing' }) })
      const onClose = await generate()
      await waitFor(() => { expect(screen.getByTestId('server-import-wait')).toBeTruthy() })
      act(() => {
        mocks.diagrams = [{ id: 'd-other' }]
        useServerImportStore.setState({ job: job({ id: 'job-0', ...ended }) })
        for (const listener of [...mocks.listeners]) listener({ diagrams: mocks.diagrams })
      })
      await waitFor(() => { expect((screen.getByTestId('import-generate') as HTMLButtonElement).disabled).toBe(false) })
      expect(onClose).not.toHaveBeenCalled()
      expect(mocks.setCurrentDiagram).not.toHaveBeenCalled()
      expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('workspace { }')
      expect(screen.queryByTestId('server-import-wait')).toBeNull()
      expect(screen.getByTestId('server-import-wait-over')).toBeTruthy()

      // Now THEIR import: started, followed, and it lands when applied.
      mocks.start.mockResolvedValue({ kind: 'started', job: job({ id: 'job-2', phase: 'queued' }) })
      fireEvent.click(screen.getByTestId('import-generate'))
      await waitFor(() => { expect(mocks.start).toHaveBeenCalledTimes(2) })
      await waitFor(() => { expect(screen.queryByTestId('server-import-wait-over')).toBeNull() })
      act(() => {
        mocks.diagrams = [{ id: 'd-mine' }]
        useServerImportStore.setState({ job: job({ id: 'job-2', state: 'applied', phase: 'done', outcome: { entryDiagramId: 'd-mine', counts: { diagrams: 1 } } }) })
      })
      await waitFor(() => { expect(onClose).toHaveBeenCalledTimes(1) })
      expect(mocks.setCurrentDiagram).toHaveBeenCalledWith('d-mine')
    })
  }

  it('the user\'s OWN import failing says nothing about a wait being over', async () => {
    mocks.start.mockResolvedValue({ kind: 'started', job: job({ id: 'job-1', phase: 'parsing' }) })
    await generate()
    await waitFor(() => { expect(screen.getByTestId('server-import-progress')).toBeTruthy() })
    act(() => { useServerImportStore.setState({ job: job({ id: 'job-1', state: 'failed', phase: 'parsing', lastError: 'parse error' }) }) })
    await waitFor(() => { expect((screen.getByTestId('import-generate') as HTMLButtonElement).disabled).toBe(false) })
    expect(screen.queryByTestId('server-import-wait-over')).toBeNull()
  })

  it('reopened after a wait whose import has since applied, the modal follows nothing and stays open', async () => {
    mocks.start.mockResolvedValue({ kind: 'active', job: job({ id: 'job-0', phase: 'writing' }) })
    const onClose = vi.fn()
    const { rerender } = render(<ImportModal open onClose={onClose} />)
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'workspace { }' } })
    fireEvent.click(screen.getByText(/parseAndPreview/))
    await waitFor(() => { expect(screen.getByTestId('import-generate')).toBeTruthy() })
    fireEvent.click(screen.getByTestId('import-generate'))
    await waitFor(() => { expect(screen.getByTestId('server-import-wait')).toBeTruthy() })
    rerender(<ImportModal open={false} onClose={onClose} />)
    act(() => {
      mocks.diagrams = [{ id: 'd-other' }]
      useServerImportStore.setState({ job: job({ id: 'job-0', state: 'applied', phase: 'done', outcome: { entryDiagramId: 'd-other', counts: { diagrams: 20 } } }) })
    })
    rerender(<ImportModal open onClose={onClose} />)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(onClose).not.toHaveBeenCalled()
    expect(mocks.setCurrentDiagram).not.toHaveBeenCalled()
    expect(screen.queryByTestId('import-server-job')).toBeNull()
  })

  it('a version that is not active is said plainly; nothing runs, nothing is followed', async () => {
    mocks.start.mockResolvedValue({ kind: 'version-not-active', status: 'preparing' })
    await generate()
    await waitFor(() => { expect(screen.getByTestId('import-error').textContent).toContain('modalsCore.import.server.versionNotActive') })
    expect(mocks.importModel).not.toHaveBeenCalled()
    expect(screen.queryByTestId('import-server-job')).toBeNull()
  })

  it('a started import shows no « wait » notice', async () => {
    mocks.start.mockResolvedValue({ kind: 'started', job: job({ id: 'job-1', phase: 'queued' }) })
    await generate()
    await waitFor(() => { expect(screen.getByTestId('server-import-progress')).toBeTruthy() })
    expect(screen.queryByTestId('server-import-wait')).toBeNull()
  })

  it('the version behind `current` is not known yet: no request, said', async () => {
    mocks.concrete = null
    await generate()
    await waitFor(() => { expect(screen.getByText('modalsCore.import.server.unresolved')).toBeTruthy() })
    expect(mocks.start).not.toHaveBeenCalled()
    expect(mocks.importModel).not.toHaveBeenCalled()
  })
})
