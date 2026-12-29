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

import { isLegacySeedWithoutLogo, orderedTechnologyUsages, technologyIconAssignment, type TechnologyBearingState } from '../technologyUsage'

export interface ShapeIconArtwork {
  iconLightPath?: string
  iconDarkPath?: string
}

type CatalogLookup = (name: string) => ShapeIconArtwork | undefined

let lookup: CatalogLookup | null = null
let loading: Promise<void> | null = null
const waiters = new Set<() => void>()

/** Exact catalog name first (the same first-occurrence + alias rule as
 * getIconByName), then a case-insensitive match — the server AI tools and
 * the governed seed resolve names case-insensitively. */
function buildLookup(mod: typeof import('../techIcons')): CatalogLookup {
  const byLower = new Map<string, (typeof mod.ICONS)[number]>()
  for (const icon of mod.ICONS) {
    const key = icon.name.toLowerCase()
    if (!byLower.has(key)) byLower.set(key, icon)
  }
  return (name) => {
    const entry = mod.getIconByName(name) ?? byLower.get(name.trim().toLowerCase())
    if (!entry || (!entry.iconLight && !entry.iconDark)) return undefined
    return {
      ...(entry.iconLight ? { iconLightPath: entry.iconLight } : {}),
      ...(entry.iconDark ? { iconDarkPath: entry.iconDark } : {}),
    }
  }
}

/** Load the bundled icon catalog once. It is deliberately a dynamic import:
 * only bare names and legacy public starter icons need this large chunk. */
export function loadIconCatalog(): Promise<void> {
  if (lookup) return Promise.resolve()
  loading ??= import('../techIcons').then(
    (mod) => {
      lookup = buildLookup(mod)
      const ready = [...waiters]
      waiters.clear()
      for (const notify of ready) notify()
    },
    (error: unknown) => {
      // A failed chunk load (offline before the chunk was cached) must not
      // latch: the next render retries, and the letter badge stays meanwhile.
      loading = null
      throw error
    },
  )
  return loading
}

/** Catalog artwork for a bare icon name, or undefined when the catalog is not
 * loaded yet or the name is truly not in it. */
export function catalogIconArtwork(name: string): ShapeIconArtwork | undefined {
  return lookup?.(name)
}

/** The picker reuses an existing usage by id. A legacy public usage can
 * therefore lose its logo when a formerly bare icon is explicitly pinned.
 * Never infer the identity of a private technology from its display name. */
export function usesIconCatalog(shape: TechnologyBearingState): boolean {
  const a = shape.iconAssignment
  if (!a) return !!shape.icon?.trim()
  if (a.source !== 'technology' || a.iconLightPath || a.iconDarkPath || !a.technologyUsageId) return false
  const usage = shape.technologyUsages?.[a.technologyUsageId]
  return !!usage && usage.id === a.technologyUsageId && usage.catalogRevision === a.catalogRevision
    && usage.snapshot.name === a.displayName && isLegacySeedWithoutLogo(usage)
}

/**
 * Keep the assigned artwork unless the linked public seed needs its bundled logo.
 *
 * While the catalog is still loading this returns undefined and calls
 * `onCatalogReady` once it is available, so a renderer can repaint.
 */
export function shapeIconArtwork(
  shape: TechnologyBearingState,
  onCatalogReady?: () => void,
): ShapeIconArtwork | undefined {
  if (!usesIconCatalog(shape)) return shape.iconAssignment
  const name = (shape.iconAssignment?.displayName ?? shape.icon)?.trim()
  if (!name) return undefined
  if (lookup) return lookup(name)
  if (onCatalogReady) waiters.add(onCatalogReady)
  void loadIconCatalog().catch(() => {})
  return undefined
}

/** Resolve the first usage independently of the main shape icon. A private
 * technology without a logo must not acquire a public logo by name. */
export function firstTechnologyLogo(shape: TechnologyBearingState): TechnologyBearingState | undefined {
  const usages = shape.technologyUsages
  if (!usages) return undefined
  const order = shape.technologyUsageOrder
  const first = (order?.length ? usages[order[0]] : undefined) ?? orderedTechnologyUsages(usages, order)[0]
  if (!first) return undefined
  if (!first.snapshot.iconLightPath && !first.snapshot.iconDarkPath && !isLegacySeedWithoutLogo(first)) return undefined
  return { technologyUsages: usages, iconAssignment: technologyIconAssignment(first, 'automatic') }
}

/** True while the catalog chunk is being fetched (exports wait on it). */
export function isIconCatalogLoading(): boolean {
  return lookup === null && loading !== null
}

/** Drop a pending `onCatalogReady` (a renderer being destroyed). */
export function cancelIconCatalogWait(onCatalogReady: () => void): void {
  waiters.delete(onCatalogReady)
}

/** Test seam: forget the loaded catalog. */
export function resetIconCatalogForTests(): void {
  lookup = null
  loading = null
  waiters.clear()
}
