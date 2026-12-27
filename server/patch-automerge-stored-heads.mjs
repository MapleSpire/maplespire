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

// WHAT IS STORED, AND STORING BEFORE SHOWING.
//
// Why the application cannot do it: the heads of the last save are a private
// field, and an adapter that watched the keys would have to decode every chunk
// to know them; `Repo` has no way to store a change its document does not have;
// and a chunk written beside StorageSubsystem is unknown to its compaction.
//
// `storedHeads(documentId)`: the heads StorageSubsystem already records after
// each successful load or save, which upstream keeps private. Without them the
// only way to learn that a change is stored is `flush`, which waits for every
// write of the document, somebody else's slow one included.
//
// `saveBranch(documentId, branch)`: store a copy of the document that holds one
// more change, before the live document has it. A refused write then leaves
// nothing in memory. The chunk is tracked with its heads, so a compaction
// removes it only once the document it saves holds them (the chunk-coverage
// patch). The stored heads are NOT moved: the live document has not got the
// change yet, and its next save must start from what it knows.
//
// Applies after every other StorageSubsystem patch. It relies on what
// `#storedHeads`, `#chunkInfos` and `#freeName` mean, which the anchor below
// does not show: hence the exact version, refused at install and by
// `verify:automerge-patch`.

const sentinel = 'maplespire: stored heads'

const REVIEWED_VERSION = '2.6.0-alpha.2'

/** Throws for any automerge-repo this patch was not reviewed against. */
export function verifyStoredHeadsRepoVersion(packageInfo) {
  if (packageInfo.name !== '@automerge/automerge-repo' || packageInfo.version !== REVIEWED_VERSION) {
    throw new Error(`Unsupported automerge-repo ${packageInfo.version}: the stored-heads patch was reviewed against ${REVIEWED_VERSION}. Review what StorageSubsystem records after a save before upgrading.`)
  }
}

const anchor = `    async loadSyncState(documentId, storageId) {`

const methods = `    // ${sentinel}.
    storedHeads(documentId) {
        return this.#storedHeads.lastSavedHeads(documentId).value;
    }
    async saveBranch(documentId, branch) {
        const binary = A.saveSince(branch, this.storedHeads(documentId) ?? []);
        const contents = { heads: A.getHeads(branch), changes: [] };
        const key = [documentId, "incremental", this.#freeName(documentId, [], "incremental", keyHash(binary))];
        await this.#storageAdapter.save(key, binary);
        this.#chunkInfos.set(documentId, [...(this.#chunkInfos.get(documentId) ?? []),
            { key, type: "incremental", size: binary.length, contents }]);
    }
`

const typesAnchor = `    drainDocumentSaves(documentId: DocumentId): Promise<void>;`

const types = `
    /** ${sentinel}: the heads of the last successful load or save. */
    storedHeads(documentId: DocumentId): A.Heads | null;
    /** Store a branch of the document before the live document has it. */
    saveBranch(documentId: DocumentId, branch: A.Doc<unknown>): Promise<void>;`

function insertOnce(source, before, after, name) {
  if (source.includes(sentinel)) {
    if (source.split(sentinel).length !== 2 || source.split(after).length !== 2) {
      throw new Error(`Ambiguous automerge-repo ${name}; mixed or duplicated stored-heads patch.`)
    }
    return { source, changed: false }
  }
  if (source.split(before).length !== 2) {
    throw new Error(`Unsupported automerge-repo ${name}; review the stored-heads patch before upgrading.`)
  }
  return { source: source.replace(before, () => after), changed: true }
}

/** Patch StorageSubsystem.js. */
export function patchStorageSubsystemStoredHeadsSource(source) {
  return insertOnce(source, anchor, methods + anchor, 'StorageSubsystem')
}

/** Patch StorageSubsystem.d.ts (already patched for the save barrier). */
export function patchStorageSubsystemStoredHeadsTypesSource(source) {
  return insertOnce(source, typesAnchor, typesAnchor + types, 'StorageSubsystem types')
}
