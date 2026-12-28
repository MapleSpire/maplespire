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

/**
 * Under boot-from-server the store holds one diagram's window of the model. An
 * undo that puts a connection back must tell an end that was deleted from an
 * end that is simply not loaded. Only the bridge can, from ModelMeta;
 * it answers here because the store cannot import it.
 */
let known: (id: string) => boolean = () => false

export function setOffWindowShapes(answer: (id: string) => boolean): void {
  known = answer
}

/** The object is in the model though not in the store. False when the store is
 * the whole model. */
export function offWindowShape(id: string): boolean {
  return known(id)
}
