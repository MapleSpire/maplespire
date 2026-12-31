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

import type { C4Object, Diagram, Size } from '../types'
import { DEFAULT_SHAPE_SIZE, defaultShapeSize } from '../lib/shapeDefaults'
import type { Illustration } from './illustration'

type Shape = Pick<C4Object, 'type'>
type Surface = Illustration | '3d' | undefined

/** Landscape card sizes from the 2D illustrations. People get a taller box for the head. */
export function diagramShapeSize(art: Surface, shape: Shape, size?: Size): Size {
  if (!art || (art !== '3d' && art.kind === 'maplespire')) return size ?? defaultShapeSize()
  // Older DSL and JSON imports used a separate default for systems.
  const importedSystem = art === '3d' && shape.type === 'system' && size?.width === 200 && size.height === 100
  if (size && !importedSystem && (size.width !== DEFAULT_SHAPE_SIZE.width || size.height !== DEFAULT_SHAPE_SIZE.height)) return size
  switch (shape.type) {
    case 'store': return { width: 200, height: 158 }
    case 'actor': return { width: 200, height: 170 }
    default: return { width: 200, height: 150 }
  }
}

/** Existing system cards keep their width and origin. Taking the full width
 * of a new card in a compact layout can close the gap to the next row. */
export function boardSystemSize(shape: Shape, size: Size): Size {
  if (shape.type !== 'system') return size
  const board = diagramShapeSize('3d', shape, size)
  if (board.width === size.width) return board
  return { width: size.width, height: size.width * board.height / board.width }
}

/** Give the layout engine the sizes it will place, without resizing shared model objects. */
export function objectsForDiagramLayout(art: Surface, diagram: Diagram, objects: C4Object[]) {
  if (!art || (art !== '3d' && art.kind === 'maplespire')) return objects
  const visible = new Set(diagram.objectIds)
  return objects.map(object => {
    if (!visible.has(object.id)) return object
    const boardSize = art === '3d' ? diagram.layouts3d?.[object.id]?.size : undefined
    const size = diagramShapeSize(art, object, boardSize ?? diagram.layouts?.[object.id]?.size ?? object.size)
    return size === object.size ? object : { ...object, size }
  })
}
