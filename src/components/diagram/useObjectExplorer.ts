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

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { workspaceLoadsStarted } from '../../lib/automerge/switchWorkspace'
import { currentWorkspaceRef, subscribeWorkspaceRef, workspaceRefKey } from '../../lib/automerge/workspace'
import { getModelQuery } from '../../lib/modelQuery'
import { localTreePlacement } from '../../lib/modelQuery/objectExplorerFallback'
import { useModelStore } from '../../stores/modelStore'
import { useAuthStore } from '../../stores/authStore'
import { openingPhase, useAutomergeStatus } from '../../stores/automergeStatusStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import type { C4Type } from '../../types'
import type { ModelObjectFilter, ObjectExplorerPage, ObjectExplorerRow } from '../../lib/modelQuery/types'

const ROOT_KEY = '\u0000root'
const PAGE_SIZE = 50
const MAX_REFRESH_PAGES = 20

type PageLoadMode = 'replace' | 'append' | 'refresh'

interface TreePageState {
  items: ObjectExplorerRow[]
  nextCursor: string | null
  loading: boolean
  loaded: boolean
  error: string | null
  coverage?: 'working-set' | 'full'
  total?: number
  projectionGeneration?: number
}

interface SearchPageState extends TreePageState {
  projectionGeneration: number
}

/** Reconcile a possibly stale parent summary after a child page has loaded.
 * A successful empty page must never leave an actionable chevron that opens
 * nothing. Partial offline caches disclose only children actually available in
 * their active generation; reconnecting/indexing the missing rows restores it. */
export function reconciledChildDisclosure(
  row: Pick<ObjectExplorerRow, 'childCount' | 'hasChildren'>,
  childPage?: Pick<TreePageState, 'items' | 'nextCursor' | 'loading' | 'loaded' | 'error' | 'coverage'>,
): { childCount: number; hasChildren: boolean } {
  const authoritativelyEmpty = Boolean(
    childPage?.loaded
    && !childPage.loading
    && !childPage.error
    && childPage.nextCursor === null
    && childPage.items.length === 0,
  )
  return authoritativelyEmpty
    ? { childCount: 0, hasChildren: false }
    : { childCount: row.childCount, hasChildren: row.hasChildren }
}

export interface ExplorerVisualRow extends ObjectExplorerRow {
  level: number
  expanded: boolean
  childLoading: boolean
  childError: boolean
  /** Bounded page state exposed to disclosure controls for accessibility,
   * diagnostics, and regression tests. */
  loadedChildCount: number
  childCoverage?: 'working-set' | 'full'
  /** When this row becomes visible, fetch the next page belonging to this key. */
  loadMoreTreeKey?: string
}

export interface ObjectExplorerFilters extends ModelObjectFilter {
  types?: Array<C4Type | 'group'>
  domainId?: string | null
}

const EMPTY_SEARCH: SearchPageState = {
  items: [], nextCursor: null, loading: false, loaded: false, error: null, projectionGeneration: 0,
}
const WAITING_FOR_WORKSPACE = { ...EMPTY_SEARCH, loading: true }
const EMPTY_TREE: Record<string, TreePageState> = {}

function explorerWorkspace(): string | null {
  // The sidebar mounts even before AuthBoot knows the session. Only a
  // single-tenant boot can use the initial ref without resolving it first.
  const { config, loading, user } = useAuthStore.getState()
  if (loading || !config || (config.stage === 'on' && !user)) return null
  if (config.stage !== 'off' && !useWorkspaceStore.getState().bootResolved) return null
  // A reload can repoint 'current' without changing either id. During the
  // outgoing drain the active ref still names the workspace we are leaving.
  const load = workspaceLoadsStarted()
  if (load > 0 && openingPhase(useAutomergeStatus.getState()) === 'opening') return null
  return `${load}:${workspaceRefKey(currentWorkspaceRef())}`
}

function subscribeExplorerWorkspace(notify: () => void) {
  const subscriptions = [
    useAuthStore.subscribe(notify), useWorkspaceStore.subscribe(notify),
    useAutomergeStatus.subscribe(notify), subscribeWorkspaceRef(notify),
  ]
  return () => subscriptions.forEach(unsubscribe => unsubscribe())
}

function keyForParent(parentId: string | null): string {
  return parentId ?? ROOT_KEY
}

function parentForKey(key: string): string | null {
  return key === ROOT_KEY ? null : key
}

function appendUnique(current: ObjectExplorerRow[], incoming: ObjectExplorerRow[]): ObjectExplorerRow[] {
  if (!current.length) return incoming
  const ids = new Set(current.map((item) => item.id))
  return [...current, ...incoming.filter((item) => !ids.has(item.id))]
}

function mergeRefreshedWindow(
  fresh: ObjectExplorerRow[],
  previous: ObjectExplorerRow[],
  complete: boolean,
): ObjectExplorerRow[] {
  return complete ? fresh : appendUnique(fresh, previous)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function aborted(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError'
}

export function useObjectExplorer({
  query,
  filters,
  diagramId,
  refreshKey,
  controlledExpandedIds,
  onToggleExpanded,
}: {
  query: string
  filters: ObjectExplorerFilters
  diagramId: string | null
  refreshKey: unknown
  controlledExpandedIds?: readonly string[]
  onToggleExpanded?: (id: string) => void
}) {
  const workspace = useSyncExternalStore(subscribeExplorerWorkspace, explorerWorkspace, explorerWorkspace)
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set())
  const effectiveExpandedIds = useMemo(
    () => controlledExpandedIds ? new Set(controlledExpandedIds) : expandedIds,
    [controlledExpandedIds, expandedIds],
  )
  // Hide both windows on the first render in a new workspace, before the
  // effects reset them or expand a branch with an id from the previous one.
  const [pagesWorkspace, setPagesWorkspace] = useState(workspace)
  const [storedTree, setTreePages] = useState(EMPTY_TREE)
  const [storedSearch, setSearchPage] = useState(EMPTY_SEARCH)
  const current = workspace !== null && pagesWorkspace === workspace
  const treePages = current ? storedTree : EMPTY_TREE
  const searchPage = current ? storedSearch : WAITING_FOR_WORKSPACE
  const treePagesRef = useRef(treePages)
  const treeControllers = useRef(new Map<string, AbortController>())
  const pendingTreeRefreshes = useRef(new Set<string>())
  const searchPageRef = useRef(searchPage)
  const searchController = useRef<AbortController | null>(null)
  const searchSequence = useRef(0)
  const pendingSearchRefresh = useRef(false)
  const previousRefresh = useRef({ workspace, refreshKey })

  useEffect(() => { treePagesRef.current = treePages }, [treePages])
  useEffect(() => { searchPageRef.current = searchPage }, [searchPage])

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 200)
    return () => window.clearTimeout(timer)
  }, [query])

  const typeKey = [...(filters.types ?? [])].sort().join('\u0000')
  const technologyKey = [...(filters.technologyIds ?? [])].sort().join('\u0000')
  const tagKey = [...(filters.tagIds ?? [])].sort().join('\u0000')
  const statusKey = [...(filters.statuses ?? (filters.status ? [filters.status] : []))].sort().join('\u0000')
  const teamKey = [...(filters.teamIds ?? [])].sort().join('\u0000')
  const hasFilters = Boolean(
    filters.types?.length || filters.scope || filters.technologyIds?.length || filters.tagIds?.length
    || filters.statuses?.length || filters.status || filters.teamIds?.length
    || filters.hasDescription !== undefined || filters.inDiagram !== undefined
    || filters.externalOnSomeDiagram !== undefined || filters.domainId,
  )
  const searchMode = hasFilters || debouncedQuery.length >= 2
  const searchTooShort = !hasFilters && query.trim().length === 1
  const queryContractKey = `${debouncedQuery}\u0001${filters.scope ?? ''}\u0001${typeKey}\u0001${technologyKey}\u0001${tagKey}\u0001${statusKey}\u0001${teamKey}\u0001${filters.hasDescription ?? ''}\u0001${filters.inDiagram ?? ''}\u0001${filters.externalOnSomeDiagram ?? ''}\u0001${filters.domainId ?? ''}\u0001${diagramId ?? ''}`

  const commitTreePages = useCallback((updater: (previous: Record<string, TreePageState>) => Record<string, TreePageState>) => {
    const next = updater(treePagesRef.current)
    treePagesRef.current = next
    setTreePages(next)
  }, [])

  const loadTreePage = useCallback(async (parentId: string | null, mode: PageLoadMode = 'replace') => {
    if (workspace === null || workspace !== explorerWorkspace()) return
    const key = keyForParent(parentId)
    const previous = treePagesRef.current[key]
    const append = mode === 'append'
    const refresh = mode === 'refresh'
    if ((append && !previous?.nextCursor) || (refresh && !previous?.loaded)) return
    if (previous?.loading) {
      if (refresh) pendingTreeRefreshes.current.add(key)
      return
    }
    treeControllers.current.get(key)?.abort()
    const controller = new AbortController()
    treeControllers.current.set(key, controller)
    commitTreePages((pages) => ({
      ...pages,
      [key]: {
        items: append || refresh ? (pages[key]?.items ?? []) : [],
        nextCursor: append || refresh ? (pages[key]?.nextCursor ?? null) : null,
        loading: true,
        loaded: pages[key]?.loaded ?? false,
        error: null,
        coverage: pages[key]?.coverage,
        total: pages[key]?.total,
        projectionGeneration: pages[key]?.projectionGeneration,
      },
    }))
    try {
      let cursor = append ? previous?.nextCursor ?? null : null
      let items: ObjectExplorerRow[] = []
      let page: ObjectExplorerPage | null = null
      let complete = true
      const targetCount = refresh ? Math.max(1, previous?.items.length ?? 0) : PAGE_SIZE
      const pageLimit = refresh ? MAX_REFRESH_PAGES : 1
      for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
        const next = await getModelQuery().objectTreePage({
          parentId,
          diagramId,
          cursor,
          limit: PAGE_SIZE,
        }, controller.signal)
        if (controller.signal.aborted || workspace !== explorerWorkspace()) return
        if (page && next.projectionGeneration !== page.projectionGeneration) {
          throw new Error('Data changed while the object tree window was being refreshed')
        }
        page = next
        items = appendUnique(items, next.items)
        cursor = next.nextCursor
        if (!refresh || !cursor || items.length >= targetCount) break
        if (pageIndex === pageLimit - 1) complete = false
      }
      if (!page) return
      commitTreePages((pages) => ({
        ...pages,
        [key]: {
          items: refresh
            ? mergeRefreshedWindow(items, pages[key]?.items ?? [], complete)
            : append
              ? appendUnique(pages[key]?.items ?? [], items)
              : items,
          nextCursor: refresh && !complete ? pages[key]?.nextCursor ?? null : cursor,
          loading: false,
          loaded: true,
          error: null,
          coverage: page.coverage,
          total: page.total,
          projectionGeneration: page.projectionGeneration,
        },
      }))
    } catch (error) {
      if (controller.signal.aborted || workspace !== explorerWorkspace() || aborted(error)) return
      commitTreePages((pages) => ({
        ...pages,
        [key]: {
          items: pages[key]?.items ?? [], nextCursor: pages[key]?.nextCursor ?? null,
          loading: false, loaded: pages[key]?.loaded ?? false, error: errorMessage(error),
          coverage: pages[key]?.coverage,
          total: pages[key]?.total,
          projectionGeneration: pages[key]?.projectionGeneration,
        },
      }))
    } finally {
      if (treeControllers.current.get(key) === controller) {
        treeControllers.current.delete(key)
        if (pendingTreeRefreshes.current.delete(key)) {
          queueMicrotask(() => void loadTreePage(parentId, 'refresh'))
        }
      }
    }
  }, [commitTreePages, diagramId, workspace])

  // A workspace switch can leave the diagram id unchanged.
  useEffect(() => {
    for (const controller of treeControllers.current.values()) controller.abort()
    treeControllers.current.clear()
    pendingTreeRefreshes.current.clear()
    treePagesRef.current = {}
    setTreePages({})
    setPagesWorkspace(workspace)
    void loadTreePage(null, 'replace')
  }, [loadTreePage, workspace])

  const loadSearch = useCallback(async (mode: PageLoadMode = 'replace') => {
    if (workspace === null || workspace !== explorerWorkspace()) return
    const previous = searchPageRef.current
    const append = mode === 'append'
    const refresh = mode === 'refresh'
    if ((append && !previous.nextCursor) || (refresh && !previous.loaded)) return
    if (previous.loading) {
      if (refresh) pendingSearchRefresh.current = true
      return
    }
    searchController.current?.abort()
    const controller = new AbortController()
    searchController.current = controller
    const sequence = ++searchSequence.current
    const pending: SearchPageState = {
      ...previous,
      items: append || refresh ? previous.items : [],
      nextCursor: append || refresh ? previous.nextCursor : null,
      loading: true,
      error: null,
    }
    searchPageRef.current = pending
    setSearchPage(pending)
    try {
      let cursor = append ? previous.nextCursor : null
      let items: ObjectExplorerRow[] = []
      let page: ObjectExplorerPage | null = null
      let complete = true
      const targetCount = refresh ? Math.max(1, previous.items.length) : PAGE_SIZE
      const pageLimit = refresh ? MAX_REFRESH_PAGES : 1
      for (let pageIndex = 0; pageIndex < pageLimit; pageIndex += 1) {
        const nextPage = await getModelQuery().objectSearchPage({
          query: debouncedQuery,
          diagramId,
          filter: filters,
          domainId: filters.domainId,
          cursor,
          limit: PAGE_SIZE,
        }, controller.signal)
        if (controller.signal.aborted || sequence !== searchSequence.current || workspace !== explorerWorkspace()) return
        if (page && nextPage.projectionGeneration !== page.projectionGeneration) {
          throw new Error('Data changed while the object search window was being refreshed')
        }
        page = nextPage
        items = appendUnique(items, nextPage.items)
        cursor = nextPage.nextCursor
        if (!refresh || !cursor || items.length >= targetCount) break
        if (pageIndex === pageLimit - 1) complete = false
      }
      if (!page) return
      const next: SearchPageState = {
        items: refresh
          ? mergeRefreshedWindow(items, previous.items, complete)
          : append
            ? appendUnique(previous.items, items)
            : items,
        nextCursor: refresh && !complete ? previous.nextCursor : cursor,
        loading: false,
        loaded: true,
        error: null,
        projectionGeneration: page.projectionGeneration,
        coverage: page.coverage,
        total: page.total,
      }
      searchPageRef.current = next
      setSearchPage(next)
    } catch (error) {
      if (controller.signal.aborted || sequence !== searchSequence.current || workspace !== explorerWorkspace() || aborted(error)) return
      const failed: SearchPageState = { ...previous, loading: false, error: errorMessage(error) }
      searchPageRef.current = failed
      setSearchPage(failed)
    } finally {
      if (searchController.current === controller && sequence === searchSequence.current) {
        if (pendingSearchRefresh.current) {
          pendingSearchRefresh.current = false
          queueMicrotask(() => void loadSearch('refresh'))
        }
      }
    }
  }, [debouncedQuery, diagramId, filters, workspace])

  useEffect(() => {
    searchController.current?.abort()
    searchSequence.current += 1
    pendingSearchRefresh.current = false
    const reset = { ...EMPTY_SEARCH }
    searchPageRef.current = reset
    setSearchPage(reset)
    if (searchMode) void loadSearch('replace')
    return () => searchController.current?.abort()
    // Sets are represented in queryContractKey so their identity is irrelevant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryContractKey, searchMode, workspace])

  // A model/index revision is not a new user query. Revalidate the currently
  // loaded search or disclosure windows in the background so virtual scroll and
  // expanded chevrons do not collapse to page one during concurrent edits.
  //
  // Kicked from a MACROTASK, and coalesced: a refresh's first step sets
  // state ("loading"). Started inside this
  // passive effect, every commit of a store that keeps changing (thousands of
  // objects created offline, 25 every 150 ms) scheduled an update from its
  // own passive flush, and past 50 of them in a row React logged "Maximum
  // update depth exceeded". Outside the flush, each burst of revisions also
  // costs ONE refresh, not one per commit.
  const refreshLatest = useRef({ loadSearch, loadTreePage, searchMode })
  // Assigned in a layout effect, not during render (React 19's rules:
  // no ref writes during render) — before the passive effect
  // below arms the timer, so the timer still reads this commit's callbacks.
  useLayoutEffect(() => {
    refreshLatest.current = { loadSearch, loadTreePage, searchMode }
  })
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    const previous = previousRefresh.current
    previousRefresh.current = { workspace, refreshKey }
    // The first page in a new workspace already includes its initial revision.
    if (workspace === null || workspace !== previous.workspace || Object.is(previous.refreshKey, refreshKey)) return
    if (refreshTimer.current !== null) return
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null
      const latest = refreshLatest.current
      if (latest.searchMode) {
        if (searchPageRef.current.loaded) void latest.loadSearch('refresh')
        return
      }
      for (const [key, page] of Object.entries(treePagesRef.current)) {
        if (page.loaded) void latest.loadTreePage(parentForKey(key), 'refresh')
      }
    }, 0)
  }, [workspace, refreshKey])

  useEffect(() => () => {
    if (refreshTimer.current !== null) clearTimeout(refreshTimer.current)
    refreshTimer.current = null
    searchController.current?.abort()
    pendingSearchRefresh.current = false
    pendingTreeRefreshes.current.clear()
    for (const controller of treeControllers.current.values()) controller.abort()
  }, [workspace])

  const toggleExpanded = useCallback((row: ExplorerVisualRow) => {
    if (!row.hasChildren) return
    if (row.childError) {
      void loadTreePage(row.id)
      return
    }
    if (controlledExpandedIds) {
      onToggleExpanded?.(row.id)
      if (!effectiveExpandedIds.has(row.id)) {
        const childPage = treePagesRef.current[keyForParent(row.id)]
        if (!childPage?.loaded && !childPage?.loading) void loadTreePage(row.id)
      }
      return
    }
    setExpandedIds((previous) => {
      const next = new Set(previous)
      if (next.has(row.id)) next.delete(row.id)
      else {
        next.add(row.id)
        const childPage = treePagesRef.current[keyForParent(row.id)]
        if (!childPage?.loaded && !childPage?.loading) void loadTreePage(row.id)
      }
      return next
    })
  }, [controlledExpandedIds, effectiveExpandedIds, loadTreePage, onToggleExpanded])

  const localObjects = useModelStore((state) => state.objects)
  const localGroups = useModelStore((state) => state.groups)
  const treeRows = useMemo(() => {
    // A page held since before a local move or grouping still lists the object
    // at its old place, and lacks it at the new one.
    const placement = localTreePlacement(localObjects, localGroups, diagramId)
    // An entry is dropped from its old place only when the new one will show
    // the object: a row at a stale place is better than a row nowhere. Nothing
    // is added at the root, and a partly loaded page gets no local rows.
    const listed = new Set(Object.values(treePages).flatMap((page) => page.items.map((item) => item.id)))
    for (const id of listed) {
      if (treePages[keyForParent(id)]?.nextCursor) continue
      for (const member of placement.members(id)) listed.add(member.id)
    }
    const shownElsewhere = (itemId: string, containerId: string | null) => {
      const place = placement.placeOf(itemId)
      if (place === undefined || place === null || place === containerId || !listed.has(place)) return false
      const page = treePages[keyForParent(place)]
      return !page?.error && (!page?.nextCursor || page.items.some((item) => item.id === itemId))
    }
    const stillIn = (containerId: string | null, items: ObjectExplorerRow[]) =>
      items.filter((item) => item.kind !== 'object' || !shownElsewhere(item.id, containerId))
    const result: ExplorerVisualRow[] = []
    const visited = new Set<string>()
    const walk = (parentId: string | null, level: number) => {
      if (level > 64) return
      const page = treePages[keyForParent(parentId)]
      if (!page) return
      // A complete child page gets the children only this tab knows about.
      let items = stillIn(parentId, page.items)
      if (parentId !== null && page.nextCursor === null) {
        const listed = new Set(items.map((item) => item.id))
        items = [...items, ...placement.rows(parentId, listed)]
      }
      items.forEach((item, index) => {
        if (visited.has(item.id)) return
        visited.add(item.id)
        const childPage = treePages[keyForParent(item.id)]
        let disclosure = reconciledChildDisclosure(
          item,
          childPage && { ...childPage, items: stillIn(item.id, childPage.items) },
        )
        let counts = {}
        const local = placement.members(item.id)
        if (local.length > 0) {
          disclosure = { childCount: Math.max(local.length, disclosure.childCount), hasChildren: true }
          const ofType = (type: string) => local.filter((child) => child.type === type).length
          counts = {
            appCount: Math.max(ofType('app'), item.appCount),
            storeCount: Math.max(ofType('store'), item.storeCount),
            componentCount: Math.max(ofType('component'), item.componentCount),
          }
        }
        const expanded = disclosure.hasChildren && effectiveExpandedIds.has(item.id)
        result.push({
          ...item,
          ...disclosure,
          ...counts,
          level,
          expanded,
          childLoading: expanded && Boolean(childPage?.loading),
          childError: expanded && Boolean(childPage?.error),
          loadedChildCount: childPage?.items.length ?? 0,
          childCoverage: childPage?.coverage,
          ...(index === items.length - 1 && page.nextCursor
            ? { loadMoreTreeKey: keyForParent(parentId) }
            : {}),
        })
        if (expanded) walk(item.id, level + 1)
      })
    }
    walk(null, 0)
    return result
  }, [diagramId, effectiveExpandedIds, localGroups, localObjects, treePages])

  // Reload any still-expanded branch once its row becomes visible after refresh.
  useEffect(() => {
    const visibleIds = new Set(Object.values(treePages).flatMap((page) => page.items.map((item) => item.id)))
    // Rows only this tab knows are not retried on their own after a failure: the
    // failure changes the pages, which would ask again at once, without end.
    const localOnly = new Set(treeRows.map((row) => row.id).filter((id) => !visibleIds.has(id)))
    for (const id of effectiveExpandedIds) {
      const childPage = treePages[keyForParent(id)]
      if (childPage?.loaded || childPage?.loading) continue
      if (visibleIds.has(id) || (localOnly.has(id) && !childPage?.error)) void loadTreePage(id)
    }
  }, [effectiveExpandedIds, loadTreePage, treePages, treeRows])

  const rows: ExplorerVisualRow[] = searchMode
    ? searchPage.items.map((item) => ({
      ...item, level: 0, expanded: false, childLoading: false, childError: false,
      loadedChildCount: 0, childCoverage: searchPage.coverage,
    }))
    : treeRows

  const loadMoreTree = useCallback((key: string) => {
    void loadTreePage(parentForKey(key), 'append')
  }, [loadTreePage])

  return {
    rows,
    searchMode,
    searchTooShort,
    treeRoot: current ? treePages[ROOT_KEY] : WAITING_FOR_WORKSPACE,
    searchPage,
    toggleExpanded,
    loadMoreTree,
    loadMoreSearch: () => void loadSearch('append'),
    retry: () => searchMode ? void loadSearch('replace') : void loadTreePage(null, 'replace'),
  }
}
