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

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Layers, ChevronDown, Search, X, Plus } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import { OPENING_LOCK_STYLE, useOpeningLock } from '../common/openingLock'
import { useConfirmStore } from '../../lib/confirm'
import { CURRENT_VERSION_ID } from '../../lib/automerge/workspace'
import { useUIStore } from '../../stores/uiStore'
import { useModelStore } from '../../stores/modelStore'
import { useHeldVersionId } from '../../stores/automergeStatusStore'
import { useWorkspaceStore } from '../../stores/workspaceStore'
import { PopSurface } from '../ui/pop-surface'
import { WorkspaceMenu } from './WorkspaceMenu'
import { workspaceNavItems, type WorkspaceNavKey } from './workspaceNav'
import type { Diagram } from '../../types'

const DIAGRAM_TYPE_ORDER: Diagram['type'][] = ['context', 'container', 'component']
/** Keeps the panel off the edges of the window. */
const VIEWPORT_MARGIN = 16
const PANEL_WIDTH = 920

/**
 * The landscape + version trigger of both left sidebars, and the mega menu it
 * opens. The menu answers three questions, one per column: where am I (landscape
 * and version), where can I go (the workspace pages), which diagram do I open.
 */
export function OrgSwitcherMenu() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  // Fixed-position coords for the dropdown so it escapes the panel's overflow-hidden.
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  // The dropdown is portaled to <body>, so it is NOT a DOM descendant of `ref`
  // (the trigger). The outside-click handler must check it separately or clicking
  // inside the menu reads as an outside click and closes it before acting.
  const menuRef = useRef<HTMLDivElement>(null)

  const place = useCallback(() => {
    const r = ref.current?.getBoundingClientRect()
    if (r) setPos({ top: r.bottom + 8, left: r.left })
  }, [])
  const toggleMenu = () => {
    if (!open) place()
    setOpen((o) => !o)
  }

  const workspaceRef = useWorkspaceStore((s) => s.ref)
  const landscapes = useWorkspaceStore((s) => s.landscapes)
  const loadLandscapes = useWorkspaceStore((s) => s.load)
  // Load the registry up front so the workspace name shows without opening the menu.
  useEffect(() => {
    if (landscapes.length === 0) void loadLandscapes()
  }, [landscapes.length, loadLandscapes])
  const activeLandscape = landscapes.find((l) => l.id === workspaceRef.landscapeId)
  const workspaceName = activeLandscape?.name ?? t('layoutNav.orgSwitcher.workspaceFallback')
  // Version subline (design rule 5: the header shows landscape + VERSION, never
  // the company) — same derivation as WorkspaceMenu's active-version logic.
  const followingDefault = workspaceRef.versionId === CURRENT_VERSION_ID
  const heldVersionId = useHeldVersionId(workspaceRef)
  const activeVersionId = heldVersionId ?? (followingDefault ? activeLandscape?.defaultVersionId : workspaceRef.versionId)
  const versionLabel =
    activeLandscape?.versions.find((v) => v.id === activeVersionId)?.label ?? t('layoutNav.orgSwitcher.currentVersion')

  // Close on outside click / Escape.
  useEffect(() => {
    if (!open) return
    // The menu asks before it deletes, in a dialog that is not inside it: the
    // answer must not close the menu.
    const asking = () => useConfirmStore.getState().request !== null
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (asking()) return
      if (!ref.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || asking()) return
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', place)
    // The panel sits at the end of <body>: without this, Tab would leave the
    // trigger for the page behind it.
    menuRef.current?.focus({ preventScroll: true })
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', place)
    }
  }, [open, place])

  return (
    <div className="relative min-w-0 flex-1" ref={ref}>
      <button
        ref={triggerRef}
        data-testid="nav-menu"
        onClick={toggleMenu}
        aria-haspopup="dialog"
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 rounded-lg pl-0 pr-1 text-left transition-colors"
      >
        <span className="flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-[9px] bg-gradient-to-br from-fg-strong to-fg text-fg-inverse shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]">
          <Layers className="h-4 w-4" />
        </span>
        <span className="flex min-w-0 flex-1 flex-col leading-tight">
          <span className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold tracking-tight text-fg">{workspaceName}</span>
            <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-fg-subtle transition-transform duration-200', open && 'rotate-180')} />
          </span>
          <span className="truncate text-[10.5px] text-fg-subtle">
            {versionLabel}
            {followingDefault && !heldVersionId ? ` · ${t('layoutNav.orgSwitcher.defaultSuffix')}` : ''}
          </span>
        </span>
      </button>

      {open && pos && createPortal(
        <PopSurface
          surfaceRef={menuRef}
          role="dialog"
          aria-label={t('layoutNav.orgSwitcher.menuLabel')}
          tabIndex={-1}
          data-testid="mega-menu"
          style={{
            top: pos.top,
            left: pos.left,
            width: `min(${PANEL_WIDTH}px, calc(100vw - ${pos.left + VIEWPORT_MARGIN}px))`,
            maxHeight: `min(720px, calc(100vh - ${pos.top + VIEWPORT_MARGIN}px))`,
            // A panel this wide grows from its trigger, not from its middle.
            transformOrigin: 'top left',
          }}
          className="@container fixed z-[60] flex flex-col overflow-hidden rounded-xl border border-line bg-surface-100 shadow-xl outline-none"
        >
          {/* Three columns that scroll on their own; two, then one, when the
              window leaves less room, and then the whole panel scrolls. */}
          <div
            data-testid="mega-menu-scroll"
            className="grid min-h-0 flex-1 grid-cols-1 overflow-y-auto overflow-x-hidden @min-[560px]:grid-cols-2 @min-[820px]:grid-cols-[292px_276px_minmax(0,1fr)] @min-[820px]:grid-rows-[minmax(0,1fr)] @min-[820px]:overflow-hidden"
          >
            <div className="min-w-0 border-line bg-surface-50 p-2.5 @min-[560px]:border-r @min-[820px]:overflow-y-auto">
              <WorkspaceMenu onClose={() => setOpen(false)} />
            </div>
            <div className="min-w-0 border-t border-line p-2.5 @min-[560px]:border-t-0 @min-[820px]:overflow-y-auto @min-[820px]:border-r">
              <PageLinks onDone={() => setOpen(false)} />
            </div>
            <div className="flex min-h-0 min-w-0 flex-col border-t border-line @min-[560px]:col-span-2 @min-[820px]:col-span-1 @min-[820px]:border-t-0">
              <DiagramPicker onDone={() => setOpen(false)} />
            </div>
          </div>
        </PopSurface>,
        document.body
      )}
    </div>
  )
}

const columnTitle = 'flex h-6 items-center px-2.5 text-[10px] font-semibold uppercase tracking-wide text-fg-subtle'

function PageLinks({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation()
  const currentView = useUIStore((s) => s.currentView)
  const setCurrentView = useUIStore((s) => s.setCurrentView)
  const goTo = (view: WorkspaceNavKey) => {
    setCurrentView(view)
    onDone()
  }
  return (
    <nav aria-label={t('layoutNav.orgSwitcher.goTo')}>
      <h3 className={columnTitle}>{t('layoutNav.orgSwitcher.goTo')}</h3>
      {workspaceNavItems(t).map(({ key, label, hint, Icon }) => {
        const active = currentView === key
        return (
          <button
            key={key}
            data-testid={`nav-${key}`}
            onClick={() => goTo(key)}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'group flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
              active ? 'bg-accent-subtle' : 'hover:bg-surface-hover',
            )}
          >
            <span
              className={cn(
                'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors',
                active ? 'bg-accent text-accent-text' : 'bg-surface-200 text-fg-muted group-hover:text-fg',
              )}
            >
              <Icon className="h-4 w-4" />
            </span>
            <span className="flex min-w-0 flex-col">
              <span className={cn('truncate text-[12.5px] font-medium leading-snug', active ? 'text-accent' : 'text-fg')}>{label}</span>
              <span className="truncate text-[11px] leading-snug text-fg-subtle">{hint}</span>
            </span>
          </button>
        )
      })}
    </nav>
  )
}

function DiagramPicker({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState<Partial<Record<Diagram['type'], boolean>>>({})
  const currentView = useUIStore((s) => s.currentView)
  const setCurrentView = useUIStore((s) => s.setCurrentView)
  const diagrams = useModelStore((s) => s.diagrams)
  const currentDiagramId = useModelStore((s) => s.currentDiagramId)
  const setCurrentDiagram = useModelStore((s) => s.setCurrentDiagram)
  const addDiagram = useModelStore((s) => s.addDiagram)
  const domains = useModelStore((s) => s.domains)
  // View-only session: creating a diagram is a model write the sync gate drops,
  // so it is not offered (opening one stays available).
  const canManage = !useModelStore((s) => s.workspaceReadOnly)
  const { locked, hint } = useOpeningLock()

  const search = query.trim().toLowerCase()
  const byType = useMemo(() => {
    const groups: Record<Diagram['type'], Diagram[]> = { context: [], container: [], component: [] }
    for (const d of diagrams) if (!search || d.name.toLowerCase().includes(search)) groups[d.type]?.push(d)
    return groups
  }, [diagrams, search])
  const nothingFound = search !== '' && DIAGRAM_TYPE_ORDER.every((type) => byType[type].length === 0)

  const openDiagram = (id: string) => {
    setCurrentDiagram(id)
    setCurrentView('diagram')
    onDone()
  }
  const createDiagram = (type: Diagram['type']) => {
    openDiagram(addDiagram({
      name: t('layoutNav.orgSwitcher.newDiagramName', { type: t(`layoutNav.orgSwitcher.diagramTypeShort.${type}`) }),
      type,
      objectIds: [],
      connectionIds: [],
      groupIds: [],
      domainId: domains[0]?.id,
    }))
  }

  return (
    <>
      <div className="shrink-0 px-2.5 pt-2.5">
        <h3 className={columnTitle}>{t('layoutNav.orgSwitcher.diagrams')}</h3>
        <div className="relative mt-0.5">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-fg-subtle" aria-hidden="true" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Escape' || !query) return
              // First Escape empties the search, the next one closes the menu.
              e.stopPropagation()
              setQuery('')
            }}
            placeholder={t('layoutNav.orgSwitcher.searchPlaceholder')}
            aria-label={t('layoutNav.orgSwitcher.searchPlaceholder')}
            className="h-[34px] w-full rounded-lg border border-line bg-surface-50 pl-8 pr-8 text-[12.5px] text-fg outline-none transition-colors placeholder:text-fg-subtle focus:border-accent"
          />
          {query && (
            <button
              onClick={() => setQuery('')}
              title={t('layoutNav.orgSwitcher.clearSearch')}
              className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-fg-subtle transition-colors hover:bg-surface-hover hover:text-fg-secondary"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden p-2.5">
        {nothingFound && (
          <p role="status" className="px-2.5 py-6 text-center text-[12.5px] text-fg-muted">
            {t('layoutNav.orgSwitcher.noMatch', { query: query.trim() })}
          </p>
        )}
        {DIAGRAM_TYPE_ORDER.map((type) => {
          const list = byType[type]
          // A search only shows the levels that answer it, all unfolded.
          if (search && list.length === 0) return null
          const folded = !search && collapsed[type] === true
          return (
            <section key={type} className="pb-2">
              <div className="flex h-8 items-center gap-1">
                <button
                  onClick={() => setCollapsed((c) => ({ ...c, [type]: !c[type] }))}
                  aria-expanded={!folded}
                  className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-md px-1.5 text-left text-[12px] font-semibold text-fg transition-colors hover:bg-surface-hover"
                >
                  <ChevronDown className={cn('h-3.5 w-3.5 shrink-0 text-fg-subtle transition-transform duration-200', folded && '-rotate-90')} />
                  <span className="truncate">{t(`layoutNav.orgSwitcher.diagramType.${type}`)}</span>
                  <span className="text-[11px] font-medium tabular-nums text-fg-subtle">{list.length}</span>
                </button>
                {canManage && (
                  <button
                    data-testid={`create-diagram-${type}`}
                    onClick={() => createDiagram(type)}
                    disabled={locked}
                    title={hint ?? t(`layoutNav.orgSwitcher.createDiagramHint.${type}`)}
                    className={cn('flex h-7 shrink-0 items-center gap-1 rounded-md px-2 text-[11.5px] font-medium text-fg-muted transition-colors hover:bg-accent-subtle hover:text-accent disabled:hover:bg-transparent disabled:hover:text-fg-muted', OPENING_LOCK_STYLE)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t('layoutNav.orgSwitcher.createDiagram')}
                  </button>
                )}
              </div>
              {!folded && (list.length === 0 ? (
                <p className="py-1 pl-7 text-[12px] text-fg-subtle">{t('layoutNav.orgSwitcher.emptyLevel')}</p>
              ) : list.map((d) => {
                const active = d.id === currentDiagramId && currentView === 'diagram'
                return (
                  <button
                    key={d.id}
                    data-testid={`nav-diagram-${d.id}`}
                    onClick={() => openDiagram(d.id)}
                    aria-current={active ? 'page' : undefined}
                    title={d.name}
                    className={cn(
                      'flex h-8 w-full items-center gap-2 rounded-md pl-7 pr-2.5 text-left text-[12.5px] transition-colors',
                      active ? 'bg-accent-subtle font-medium text-accent' : 'text-fg-secondary hover:bg-surface-hover hover:text-fg',
                    )}
                  >
                    <span className="truncate">{d.name}</span>
                  </button>
                )
              }))}
            </section>
          )
        })}
      </div>
    </>
  )
}
