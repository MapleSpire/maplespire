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
 * TEST PRELOAD ONLY (`node --import` in
 * `src/syncCells/routeClasses.process.integration.test.ts`). Kept out of
 * `src/` so it is not compiled into the image.
 *
 * The negative control of the boot, FIRST half of the gate: registers ONE route
 * the table does not name on the real `index.ts` app, from the first
 * `app.listen` — after the gate is installed, as a module that adds a route
 * would. The registration itself must throw and the server refuse to start.
 * Express copies its prototype onto each app at `express()`, so the patch has
 * to land before `index.ts` runs: a preload.
 */
import express from 'express'

const listen = express.application.listen
express.application.listen = function (...args) {
  this.get('/api/rc34-unclassified-probe', (_req, res) => { res.end() })
  return listen.apply(this, args)
}
