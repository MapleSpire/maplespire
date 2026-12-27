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

import type { Response } from 'express'
import { SYNC_HTTP_ROUTE_HEADER } from './httpProxy.js'

/**
 * "THIS CELL RAN NOTHING, AND ANOTHER ONE MAY ANSWER."
 *
 * `x-maplespire-sync-route: refused` is what lets the router try a second cell
 * (design §4.1), so it goes on ownership refusals only. A 400, 403 or 404 is a
 * definite answer; a failed placement lookup would fail on the next cell too;
 * a merge with two owners has no cell that can run it. None of them may carry it.
 */
export function sendOwnershipRefusal(response: Response, body: Record<string, unknown>): void {
  response.setHeader(SYNC_HTTP_ROUTE_HEADER, 'refused')
  response.setHeader('Retry-After', '1')
  response.status(503).json(body)
}
