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


import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useDepsChanged } from '../../hooks/useDepsChanged'
import { fetchGalleryThemes, galleryOffer, installGalleryTheme, type GalleryTheme } from '../../lib/themeGallery'

/** The gallery and installed cards always see the same completed request.
 * Closing the tab or refreshing retires the previous response and its badges. */
export function useThemeGallery(active: boolean) {
  const [revision, setRevision] = useState(0)
  const [themes, setThemes] = useState<GalleryTheme[]>([])
  const [status, setStatus] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const changed = useDepsChanged([active, revision])
  if (active && changed) setStatus('loading')
  useEffect(() => {
    if (!active) return
    let current = true
    fetchGalleryThemes().then((rows) => {
      if (!current) return
      setThemes(rows)
      setStatus('ready')
    }).catch(() => {
      if (current) setStatus('unavailable')
    })
    return () => { current = false }
  }, [active, revision])

  const latestById = useMemo(() => {
    const map = new Map<string, GalleryTheme>()
    if (status === 'ready') for (const theme of themes) map.set(theme.id, theme)
    return map
  }, [themes, status])

  return { themes, status, latestById, reload: () => setRevision((r) => r + 1) }
}

/** A stale update button must never turn into a purchase. Each section
 * keeps feedback next to the control the user actually pressed. */
export function useGalleryInstall(notify: (message: string | null) => void) {
  const { t } = useTranslation()
  return async (theme: GalleryTheme, expected: ReturnType<typeof galleryOffer>) => {
    if ((expected !== 'update' && expected !== 'install') || galleryOffer(theme) !== expected) return
    notify(null)
    try {
      const { kept } = await installGalleryTheme(theme)
      if (!kept) notify(t('shop.communityGallery.installNotKept', { name: theme.name }))
    } catch (err) {
      console.warn(`[theme] "${theme.id}" refused`, err)
      notify(t('shop.communityGallery.installRefused', { name: theme.name }))
    }
  }
}
