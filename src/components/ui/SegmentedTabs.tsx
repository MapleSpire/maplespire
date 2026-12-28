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

import { useRef } from 'react'
import { cn } from '../../lib/utils'

export interface SegmentedTab<T extends string> {
  id: T
  /** Leave it out for an icon alone, and name the option with `title`. */
  label?: React.ReactNode
  /** Before the label, and never cut when the label is. */
  icon?: React.ReactNode
  testid?: string
  badge?: React.ReactNode
  title?: string
  disabled?: boolean
}

/**
 * The design's segmented pill control: a tinted track with ONE raised pill that
 * slides under the active label. Its geometry lives in `.ms-seg` (index.css);
 * use this component for every segmented choice instead of drawing another one.
 *
 * `semantics="tabs"` (default) switches a panel. `"choice"` picks a value, like
 * the theme or a connection shape, and reads as a radio group.
 */
export function SegmentedTabs<T extends string>({
  tabs,
  value,
  onChange,
  size = 'md',
  semantics = 'tabs',
  disabled = false,
  className,
  'aria-label': ariaLabel,
  'data-testid': testId,
}: {
  tabs: SegmentedTab<T>[]
  value: T
  onChange: (id: T) => void
  size?: 'md' | 'sm'
  semantics?: 'tabs' | 'choice'
  disabled?: boolean
  className?: string
  'aria-label'?: string
  'data-testid'?: string
}) {
  const track = useRef<HTMLDivElement>(null)
  const active = tabs.findIndex((tab) => tab.id === value)
  const choice = semantics === 'choice'

  const onKeyDown = (event: React.KeyboardEvent) => {
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!step || disabled) return
    const reachable = tabs.map((tab, index) => ({ tab, index })).filter(({ tab }) => !tab.disabled)
    if (reachable.length === 0) return
    event.preventDefault()
    const from = reachable.findIndex(({ index }) => index === active)
    const next = reachable[(from + step + reachable.length) % reachable.length]
    onChange(next.tab.id)
    track.current?.querySelectorAll<HTMLButtonElement>(':scope > button')[next.index]?.focus()
  }

  return (
    <div
      ref={track}
      role={choice ? 'radiogroup' : 'tablist'}
      aria-label={ariaLabel}
      data-testid={testId}
      onKeyDown={onKeyDown}
      style={{ '--seg-count': tabs.length, '--seg-index': Math.max(active, 0) } as React.CSSProperties}
      className={cn('ms-seg', size === 'sm' && 'ms-seg--sm', className)}
    >
      {active >= 0 && <span aria-hidden="true" className="ms-seg__pill" />}
      {tabs.map((tab, index) => {
        const on = index === active
        return (
          <button
            key={tab.id}
            type="button"
            role={choice ? 'radio' : 'tab'}
            aria-checked={choice ? on : undefined}
            aria-selected={choice ? undefined : on}
            tabIndex={on || (active < 0 && index === 0) ? 0 : -1}
            data-testid={tab.testid}
            title={tab.title}
            disabled={disabled || tab.disabled}
            onClick={() => onChange(tab.id)}
            className="ms-seg__tab"
          >
            {tab.icon}
            {tab.label != null && <span className="ms-seg__label">{tab.label}</span>}
            {tab.badge}
          </button>
        )
      })}
    </div>
  )
}
