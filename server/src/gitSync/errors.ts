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

/** Codes that the screen translates (`src/i18n/locales`). */
export type GitSyncErrorCode =
  | 'git-unavailable' | 'git-access' | 'git-not-found' | 'git-rate-limited' | 'git-refused' | 'git-moved' | 'history-rewritten' | 'too-large'
  /** The stored token cannot be decrypted: the secret of the server changed. */
  | 'token-unreadable'
  | 'parser-unavailable'
  /** The official parser refuses the DSL of the branch. */
  | 'dsl-refused'
  /** The official parser cannot finish with this DSL: too large, too slow. */
  | 'dsl-unread'
  /** The first link asked to import into a workspace that already holds a model. */
  | 'not-empty'
  /** The runs start again and again, and none of them ends the work. */
  | 'stalled'
  | 'summary-unsupported' | 'import-failed' | 'internal'

export class GitSyncError extends Error {
  constructor(readonly code: GitSyncErrorCode, message: string) {
    super(message)
    this.name = 'GitSyncError'
  }
}

/** Errors that pass by themselves; the others wait for someone. */
export const TRANSIENT: ReadonlySet<GitSyncErrorCode> = new Set(['git-unavailable', 'git-rate-limited', 'git-moved', 'parser-unavailable', 'internal'])
