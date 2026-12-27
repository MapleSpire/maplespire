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

import type { Connection } from '../../types'

/**
 * The pairs joined by a derived (`kind: 'lower'`) connection in the last render
 * of the open diagram — the server's, or the offline copy of it.
 *
 * Under boot-from-server the store holds the open diagram and not the
 * relationships its derived connections stand for. A roll-up computed from that
 * store can prove that one is needed, never that one is not. So the render says
 * which ones the whole model calls for, and `deriveLowerConnections`
 * (modelStore.ts) draws those too until the next render, unless the diagram
 * itself rules one out. Before this, opening a diagram removed every one of
 * them (2026-12-24, `e2e/boot/derived-connections.spec.ts`: gone for ~2.5 s
 * online, for good offline).
 *
 * What it does not do: an edit made here to what the pair stands for (its
 * relationship deleted, a shape moved to another parent or group) leaves the
 * derived connection as it was drawn until the next render, so for as long as
 * the client is offline. And the server's render of a static baseline
 * workspace carries none (`computeLowerConnections: !staticReadModel`,
 * server/src/index.ts).
 *
 * One diagram only: the store is projected for the open diagram, and that
 * projection replaces what the previous one put there. Never noted by a
 * resident session, whose store is the whole model and whose roll-up is proof
 * both ways.
 */
type Pair = Pick<Connection, 'fromId' | 'toId'>

let rendered: { diagramId: string; pairs: readonly Pair[] } | null = null

const NONE: readonly Pair[] = []

/** A render of `diagramId` is entering the store with these derived connections. */
export function noteRenderedLowers(diagramId: string | null, lowers: readonly Pair[]): void {
  rendered = diagramId === null ? null : { diagramId, pairs: lowers }
}

/** The pairs `diagramId` was last rendered with; empty when it is not the
 * diagram the store was last projected for. */
export function renderedLowersOf(diagramId: string): readonly Pair[] {
  return rendered?.diagramId === diagramId ? rendered.pairs : NONE
}

/** The session ends, and the next one starts from its own render: the versions
 * of a landscape share their diagram ids. */
export function forgetRenderedLowers(): void {
  rendered = null
}
