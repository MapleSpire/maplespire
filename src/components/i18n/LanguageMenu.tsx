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

import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronDown, Globe } from 'lucide-react'
import { useLanguageStore } from '../../stores/languageStore'
import { LANGUAGES, languageName } from '../../lib/i18n'
import { cn } from '../../lib/utils'
import { PopSurface } from '../ui/pop-surface'
import { MenuOption } from '../ui/submenu'

/** The languages, each under its own name. `testidPrefix` + code names a row. */
export function LanguageOptions({ testidPrefix, onDone }: { testidPrefix: string; onDone: () => void }) {
  const language = useLanguageStore((s) => s.language)
  const setLanguage = useLanguageStore((s) => s.setLanguage)
  return LANGUAGES.map(({ code, name }) => (
    <MenuOption
      key={code}
      lang={code}
      selected={language === code}
      data-testid={`${testidPrefix}${code}`}
      onClick={() => {
        setLanguage(code)
        onDone()
      }}
    >
      <bdi>{name}</bdi>
    </MenuOption>
  ))
}

/**
 * Compact globe language picker for PUBLIC surfaces (landing, login, share
 * viewer) where the signed-in account menu (AccountBadge) isn't rendered —
 * AccountBadge returns null at AUTH stage 'off' and while signed out. Signed-in
 * chrome lists the same languages from the "Language" row of that menu.
 */
export function LanguageMenu({ className }: { className?: string }) {
  const language = useLanguageStore((s) => s.language)
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  const close = () => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    if (!open) return
    ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus()
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <div
      ref={ref}
      className={cn('relative shrink-0', className)}
      onBlur={(event) => {
        // Tapping a button need not move focus to it. Let the click select
        // the language in that case. Outside presses are handled above.
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
    >
      <button
        ref={trigger}
        type="button"
        data-testid="language-menu"
        onClick={() => setOpen((o) => !o)}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          event.preventDefault()
          setOpen(true)
        }}
        aria-label={t('language.switchTo')}
        aria-haspopup="menu"
        aria-expanded={open}
        title={languageName(language)}
        className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-[13px] text-fg-secondary transition-colors hover:bg-surface-hover hover:text-fg"
      >
        <Globe className="h-4 w-4" />
        <span className="uppercase">{language}</span>
        <ChevronDown className={cn('h-3 w-3 text-fg-subtle transition-transform duration-200', open && 'rotate-180')} />
      </button>
      {open && (
        <PopSurface
          role="menu"
          aria-label={t('language.label')}
          onKeyDown={(event) => {
            const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
            const at = rows.indexOf(event.target as HTMLButtonElement)
            const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
            if (!step) return
            event.preventDefault()
            rows[(at + step + rows.length) % rows.length]?.focus()
          }}
          className="absolute end-0 top-full z-50 mt-1 max-h-[min(380px,calc(100dvh-80px))] w-44 overflow-y-auto rounded-lg border border-line bg-surface-100 p-1.5 shadow-xl"
        >
          <LanguageOptions testidPrefix="language-option-" onDone={close} />
        </PopSurface>
      )}
    </div>
  )
}
