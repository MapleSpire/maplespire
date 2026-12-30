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

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Check } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import { useThemeStore } from '../../stores/themeStore'
import { drawThemeThumbnail, getThemeIconPacks, selectedThemeIcon, themeIconFor, type ThemeIcon } from '../../themes/iconCatalog'
import { useThemes } from '../../themes/useThemes'
import { CatalogBrowser } from '../catalog/CatalogBrowser'

interface ThemeIconCatalogProps {
  activeThemeId: string
  currentIcon?: string
  currentIconPath?: string
  query: string
  onQueryChange: (value: string) => void
  controls: ReactNode
  onSelect: (icon: ThemeIcon) => void
}

function Thumbnail({ path }: { path: string }) {
  const dark = useThemeStore((state) => state.resolved === 'dark')
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext('2d')
    const icon = themeIconFor(path)
    if (ctx && icon) drawThemeThumbnail(ctx, icon, dark)
  }, [path, dark])
  return <canvas ref={ref} width={96} height={96} aria-hidden="true" className="size-11" />
}

function normalize(text: string) {
  return text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

export function ThemeIconCatalog({
  activeThemeId,
  currentIcon,
  currentIconPath,
  query,
  onQueryChange,
  controls,
  onSelect,
}: ThemeIconCatalogProps) {
  const { t } = useTranslation()
  const [family, setFamily] = useState('')
  const terms = normalize(query).split(' ')
  const packs = getThemeIconPacks(useThemes())
  const chosen = selectedThemeIcon(packs, currentIconPath, currentIcon)
  const activeFamily = packs.some((pack) => pack.id === family) ? family : ''
  const title = (id: string, name: string) => {
    if (!packs.some((pack) => pack.name === name && pack.id !== id)) return name
    const origin = id.startsWith('community:') ? id.split(':').slice(1).join(' / ') : t('misc.iconPicker.builtIn')
    return `${name} · ${origin}`
  }
  const rank = (pack: (typeof packs)[number]) => (pack.id === activeThemeId ? 0 : pack.illustrated ? 1 : 2)
  packs.sort((a, b) => rank(a) - rank(b))
  const groups = packs
    .filter((pack) => !activeFamily || pack.id === activeFamily)
    .map((pack) => {
      const icons = pack.icons.filter((icon) => {
        const label = t(`misc.iconPicker.themeGlyph.${icon.glyph}`)
        const keywords = t(`misc.iconPicker.themeKeywords.${icon.glyph}`)
        const text = normalize([icon.name, icon.glyph, label, keywords].join(' '))
        return terms.every((term) => text.includes(term))
      })
      return { ...pack, icons }
    })
    .filter((pack) => pack.icons.length > 0)

  return (
    <CatalogBrowser
      items={groups}
      query={query}
      onQueryChange={onQueryChange}
      searchTestId="icon-search"
      searchLabel={t('misc.iconPicker.searchTheme')}
      searchPlaceholder={t('misc.iconPicker.searchTheme')}
      controls={
        <div className="flex items-center gap-2 border-t border-line px-4 py-2">
          {controls}
          <select
            data-testid="theme-icon-filter"
            aria-label={t('misc.iconPicker.theme')}
            value={activeFamily}
            onChange={(event) => setFamily(event.target.value)}
            className="ml-auto h-8 min-w-0 rounded-lg border border-line bg-surface-50 px-2 text-[11px] font-medium text-fg-secondary focus:border-accent focus:ring-1 focus:ring-accent"
          >
            <option value="">
              {t('misc.iconPicker.allThemes')} ({packs.length})
            </option>
            {packs.map((pack) => (
              <option key={pack.id} value={pack.id}>
                {title(pack.id, pack.name)}
              </option>
            ))}
          </select>
        </div>
      }
      estimateSize={118}
      getKey={(pack) => pack.id}
      emptyState={
        <div className="flex flex-1 items-center justify-center py-8 text-[13px] text-fg-subtle">
          {t('misc.iconPicker.noIconsFound')}
        </div>
      }
      renderRow={({ id, name, icons }) => (
        <section data-testid="theme-icon-pack" aria-label={name} className="@container border-b border-line px-4 py-3">
          <div className="mb-2 flex items-center gap-2">
            <h3 className="text-[12px] font-semibold text-fg">{title(id, name)}</h3>
            {id === activeThemeId && (
              <span className="rounded-full bg-accent-subtle px-2 py-0.5 text-[10px] font-medium text-accent">
                {t('misc.iconPicker.currentTheme')}
              </span>
            )}
          </div>
          <div className="grid grid-cols-3 gap-1.5 @xs:grid-cols-4 @xl:grid-cols-8">
            {icons.map((icon) => {
              const selected = chosen === icon
              const label = t(`misc.iconPicker.themeGlyph.${icon.glyph}`)
              return (
                <button
                  key={icon.glyph}
                  type="button"
                  aria-label={`${title(id, name)} · ${label}`}
                  aria-pressed={selected}
                  title={`${name} · ${label}`}
                  data-testid={`theme-icon-${id}-${icon.glyph}`}
                  onClick={() => onSelect(icon)}
                  className={cn(
                    'relative flex min-w-0 flex-col items-center rounded-lg border px-0.5 py-1.5 text-[10px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-accent',
                    selected
                      ? 'border-accent bg-accent-subtle text-accent'
                      : 'border-line bg-surface-50 text-fg-secondary hover:border-accent/60 hover:bg-surface-hover hover:text-fg',
                  )}
                >
                  <Thumbnail path={icon.iconLight} />
                  <span className="max-w-full truncate">{label}</span>
                  {selected && <Check className="absolute right-1 top-1 size-3 text-accent" aria-hidden="true" />}
                </button>
              )
            })}
          </div>
        </section>
      )}
    />
  )
}
