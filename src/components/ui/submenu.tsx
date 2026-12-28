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

import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronRight } from 'lucide-react'
import { cn } from '../../lib/utils'
import { PopSurface } from './pop-surface'

const MARGIN = 12
const GAP = 6
const WIDTH = 256
/** The parent menu recognises a click in its flyout by this attribute. */
const SUBMENU_ATTRIBUTE = 'data-submenu'

/** The flyout is portaled, so a parent's outside-click check must ask for it. */
// eslint-disable-next-line react-refresh/only-export-components
export function isInSubMenu(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(`[${SUBMENU_ATTRIBUTE}]`) !== null
}

interface SubMenuProps {
  label: string
  /** The current choice, shown on the row so it reads without opening anything. */
  value?: string
  icon: React.ReactNode
  open: boolean
  onOpenChange: (open: boolean) => void
  disabled?: boolean
  children: React.ReactNode
  'data-testid'?: string
}

/**
 * A menu row that opens a list beside its menu: `Label … current value ›`. For a
 * choice that keeps growing (languages, organizations), where a segmented
 * control stops fitting. Portaled, so a menu inside a clipped sidebar can still
 * open one; it flips to the other side, then overlaps, when the window is short
 * of room.
 */
export function SubMenu({ label, value, icon, open, onOpenChange, disabled, children, 'data-testid': testId }: SubMenuProps) {
  const row = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState<{ left: number; top: number; side: 'left' | 'right' } | null>(null)

  useLayoutEffect(() => {
    if (!open) return
    const position = () => {
      if (!row.current || !panel.current) return
      const anchor = row.current.getBoundingClientRect()
      const menu = (row.current.closest('[role="menu"]') ?? row.current).getBoundingClientRect()
      const fitsRight = menu.right + GAP + WIDTH + MARGIN <= window.innerWidth
      const wanted = fitsRight ? menu.right + GAP : menu.left - GAP - WIDTH
      const lowest = window.innerHeight - panel.current.offsetHeight - MARGIN
      setPlace({
        left: Math.max(MARGIN, wanted),
        // The first option lines up with the row that opened the list.
        top: Math.max(MARGIN, Math.min(anchor.top - GAP, lowest)),
        side: fitsRight ? 'right' : 'left',
      })
    }
    position()
    window.addEventListener('resize', position)
    // Its height changes with a search: keep the list inside the window.
    const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver(position) : null
    if (panel.current) watcher?.observe(panel.current)
    return () => {
      window.removeEventListener('resize', position)
      watcher?.disconnect()
    }
  }, [open])

  // Once it has a place: a hidden element refuses the focus.
  const placed = open && place !== null
  useLayoutEffect(() => {
    if (!placed || !panel.current) return
    const target = panel.current.querySelector<HTMLElement>('input, [aria-checked="true"]') ?? options(panel.current)[0]
    target?.focus({ preventScroll: true })
  }, [placed])

  const close = () => {
    onOpenChange(false)
    row.current?.focus({ preventScroll: true })
  }
  const onPanelKeyDown = (event: React.KeyboardEvent) => {
    const typing = event.target instanceof HTMLInputElement
    if (event.key === 'Escape' || (event.key === 'ArrowLeft' && !typing)) {
      // One level at a time: the parent menu stays open.
      event.stopPropagation()
      event.preventDefault()
      close()
      return
    }
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (!step || !panel.current) return
    event.preventDefault()
    const all = options(panel.current)
    if (all.length === 0) return
    const at = all.indexOf(document.activeElement as HTMLElement)
    all[at < 0 ? (step > 0 ? 0 : all.length - 1) : (at + step + all.length) % all.length].focus()
  }

  return (
    <>
      <button
        ref={row}
        type="button"
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        data-testid={testId}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowRight' || open) return
          event.preventDefault()
          onOpenChange(true)
        }}
        className={cn(
          'flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] text-fg-secondary transition-colors hover:bg-surface-hover hover:text-fg disabled:cursor-default',
          open && 'bg-surface-hover text-fg',
        )}
      >
        <span className="flex shrink-0 [&>svg]:h-3.5 [&>svg]:w-3.5">{icon}</span>
        <span className="shrink-0">{label}</span>
        <span className="ml-auto min-w-0 truncate pl-2 text-[12px] text-fg-subtle">{value}</span>
        <ChevronRight className={cn('h-3.5 w-3.5 shrink-0 text-fg-subtle transition-transform duration-150', open && 'translate-x-0.5')} />
      </button>
      {open && createPortal(
        <PopSurface
          side={place?.side ?? 'right'}
          surfaceRef={panel}
          role="menu"
          aria-label={label}
          {...{ [SUBMENU_ATTRIBUTE]: '' }}
          data-testid={testId ? `${testId}-list` : undefined}
          onKeyDown={onPanelKeyDown}
          style={{ left: place?.left ?? 0, top: place?.top ?? 0, width: WIDTH, visibility: place ? 'visible' : 'hidden' }}
          className="fixed z-[80] flex max-h-[min(420px,calc(100vh-24px))] flex-col rounded-lg border border-line bg-surface-100 p-1.5 shadow-xl"
        >
          {children}
        </PopSurface>,
        document.body,
      )}
    </>
  )
}

function options(panel: HTMLElement): HTMLElement[] {
  return Array.from(panel.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)'))
}

/** One choice of a list where a single one is active. */
export function MenuOption({ selected, leading, children, className, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  selected: boolean
  leading?: React.ReactNode
  'data-testid'?: string
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      className={cn(
        'flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-left text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        selected ? 'bg-accent-subtle font-medium text-accent' : 'text-fg-secondary hover:bg-surface-hover hover:text-fg',
        className,
      )}
      {...rest}
    >
      {leading}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
    </button>
  )
}
