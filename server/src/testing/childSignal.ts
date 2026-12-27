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

import type { ChildProcess, StdioOptions } from 'node:child_process'

/**
 * A signal sent to a real Node child, on every platform.
 *
 * Windows has none to deliver: there `child.kill('SIGTERM')` is
 * `TerminateProcess`, so no handler runs and the exit code is null, and
 * `SIGUSR2` is refused as unknown. On win32 only, the child gets an IPC channel
 * and a preload that emits the event its own handler listens to. What a test
 * then shows is what the HANDLER does; the delivery itself is only shown
 * elsewhere, where this is `child.kill` and the child is started unchanged.
 */
const WINDOWS = process.platform === 'win32'

// `unref`: the channel must not be what keeps the child alive.
const RELAY = "process.on('message', (m) => { if (m?.signal && !process.emit(m.signal, m.signal)) process.kill(process.pid, 'SIGTERM') });"
  + 'process.channel?.unref()'

/** To put first in the child's Node arguments. */
export const SIGNAL_ARGS: readonly string[] = WINDOWS
  ? ['--import', `data:text/javascript,${encodeURIComponent(RELAY)}`]
  : []

/** stdin ignored, stdout and stderr piped, and the channel where one is needed. */
export const SIGNAL_STDIO: StdioOptions = WINDOWS ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe']

/** Like `child.kill(signal)`: a child that has left is not an error. */
export function signalChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!WINDOWS) child.kill(signal)
  else if (child.connected) child.send({ signal }, () => undefined)
}
