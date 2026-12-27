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
 * TEST PRELOAD ONLY, SECOND half of the gate: registers ONE unclassified route
 * on the real `index.ts` app through `app.router` — a spelling the
 * registration wrapper does not see — from the first `app.listen`. Nothing
 * throws at registration; the server boots on, attaches Automerge, takes its
 * workspace leases and starts its projectors, and must then refuse at the
 * END-OF-BOOT read (`assertRouteStackClassified`), releasing every lease.
 */
import express from 'express'

const listen = express.application.listen
express.application.listen = function (...args) {
  this.router.get('/api/rc34-past-the-gate-probe', (_req, res) => { res.end() })
  return listen.apply(this, args)
}
