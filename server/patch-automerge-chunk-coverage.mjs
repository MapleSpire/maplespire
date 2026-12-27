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

// CHUNK COVERAGE: a save deletes a stored chunk only if its content is in the
// bytes that replace it.
//
// Upstream, StorageSubsystem.#saveTotal deletes every chunk it has SEEN for the
// document (#chunkInfos), assuming the document it saves holds them all. It
// need not: the re-read of an evicted document failed and a peer delivered an
// older copy; one increment is damaged and the fallback decoder ignored every
// healthy one after it; a dropped handle's armed save lands after a newer one;
// another tab compacted between the two range reads. Each was executed and
// each deleted data only storage held (see
// automerge-chunk-coverage.test.mjs).
//
// So each tracked chunk carries `contents`, null when unknown: `heads`, each
// standing for a change AND all it depends on, and `changes`, each for itself
// alone. A document that has them all holds everything in the chunk; one that
// only has a change QUEUED, its dependency missing (an orphan), has the change
// and not what is behind it, so an orphan answers for `changes` only. The
// normal load is strict and complete, and its chunks share the loaded heads.
// Only a refused or incomplete load looks into each chunk.
//
//  - A chunk with no bytes at all is only kept: its content is unknown.
//  - An UNREADABLE chunk is reported at every load, and the next full save
//    COPIES its bytes under [documentId, "unreadable", <kind>-<hash>-<name>] before it
//    removes them from the range that is loaded. In place, they would make
//    every strict reader refuse the document for good. <name> is the name the
//    chunk had: an increment's is the sha256 of its bytes before the damage,
//    which is how the server knows its content came back. A readable start of the
//    chunk that the saved document lacks is stored again on its own.
//  - A readable chunk the document does not hold stays, and goes with the first
//    compaction of a document that holds it.
//  - Bytes, heads, key and coverage all come from ONE clone taken before any
//    await: A.save and A.hasHeads of an outdated document answer for its
//    CURRENT state, A.getHeads for its old one.
//
// Applies AFTER the bulk-load, save-barrier, latch and strict-decode patches.

const sentinel = 'maplespire: chunk coverage'

const parts = [
  {
    name: 'unreadable keys',
    before: `    /** Flag to avoid compacting when a compaction is already underway */
`,
    after: `    /** ${sentinel}: every key found unreadable. This instance names
     * nothing new after one: a save may still be about to remove it. (The
     * readable start of a damaged chunk may be stored back on its own key; the
     * removal compares the bytes.) */
    #unreadableKeys = new Set();
    /** Flag to avoid compacting when a compaction is already underway */
`,
  },
  {
    name: 'loadDocData does not track',
    before: `        // Store chunk infos for future reference
        this.#chunkInfos.set(documentId, chunkInfos);
`,
    after: `        // ${sentinel}: loadDoc tracks the chunks, once they are decoded.
`,
  },
  {
    name: 'loadDocData infos',
    before: `        const binaries = [];
        const chunkInfos = [];
`,
    after: `        const binaries = [];
`,
  },
  {
    name: 'loadDocData snapshot info',
    before: `            chunkInfos.push({
                key: chunk.key,
                type: "snapshot",
                size: chunk.data.length,
            });
            binaries.push(chunk.data);`,
    after: `            binaries.push(chunk.data); // snapshot`,
  },
  {
    name: 'loadDocData incremental info',
    before: `            chunkInfos.push({
                key: chunk.key,
                type: "incremental",
                size: chunk.data.length,
            });
            binaries.push(chunk.data);`,
    after: `            binaries.push(chunk.data); // incremental`,
  },
  {
    name: 'load entry',
    before: `    async loadDoc(documentId) {
        const headsHandle = this.#storedHeads.lastSavedHeads(documentId);
        // Load and combine chunks
        const binary = await this.loadDocData(documentId);
        if (!binary)
            return null;
`,
    after: `    async loadDoc(documentId, rereading = false) {
        const headsHandle = this.#storedHeads.lastSavedHeads(documentId);
        // ${sentinel}: what is tracked before the read; a chunk
        // saved DURING it must stay tracked.
        const trackedBefore = new Set(this.#chunkInfos.get(documentId));
        let binary;
        try {
            binary = await this.loadDocData(documentId);
        }
        catch (error) {
            this.#log.error(\`could not read \${documentId} from storage\`, error);
            throw error;
        }
        if (!binary) {
            this.#trackLoadedChunks(documentId, trackedBefore, []);
            return null;
        }
        const sourceChunks = this.#strictDecodeChunks.get(binary);
`,
  },
  {
    name: 'readable parts',
    before: `            newDoc = A.loadIncremental(A.init(), binary);
        }
        const end = performance.now();`,
    after: `            newDoc = this.#loadReadableParts(documentId, trackedBefore, sourceChunks, binary);
        }
        const complete = A.getMissingDeps(newDoc, []).length === 0;
        if (!complete && !rereading) {
            // The snapshots and the increments are two reads: another writer
            // may have compacted in between, and it shows here when what it
            // wrote builds on a snapshot this read missed. Read once more.
            A.free(newDoc);
            return this.loadDoc(documentId, true);
        }
        if (strictDecode) {
            const contents = { heads: A.getHeads(newDoc), changes: [] };
            this.#trackLoadedChunks(documentId, trackedBefore, complete
                ? sourceChunks.map(chunk => chunkInfo(chunk, contents))
                : sourceChunks.map(chunk => inspectChunk(chunk).info));
        }
        // Read by the server (incompleteDocumentGuards.ts).
        const loadedShort = (globalThis[Symbol.for("maplespire.loadedShort")] ??= new Set());
        if (strictDecode && complete && sourceChunks.every(chunk => chunk.data.length > 0))
            loadedShort.delete(documentId);
        else
            loadedShort.add(documentId);
        if (!complete)
            this.#log.error(\`\${documentId} loaded from storage without \${A.getMissingDeps(newDoc, []).length} change(s) it depends on\`);
        const end = performance.now();`,
  },
  {
    name: 'coverage methods',
    before: `    /**
     * Saves the provided Automerge document to storage.
`,
    after: `    /** ${sentinel}: replace what the read superseded. */
    #trackLoadedChunks(documentId, trackedBefore, infos) {
        const read = new Set(infos.map(info => info.key.join("/")));
        const savedMeanwhile = (this.#chunkInfos.get(documentId) ?? [])
            .filter(info => !trackedBefore.has(info) && !read.has(info.key.join("/")));
        this.#chunkInfos.set(documentId, [...infos, ...savedMeanwhile]);
    }
    /**
     * The strict decoder refused the chunks. Rejects when A.loadIncremental
     * does (its first chunk is unreadable, or two changes contradict each
     * other); otherwise that
     * decoder silently ignores everything after its first chunk when any of it
     * is damaged, so every readable part is added to what it returns.
     */
    #loadReadableParts(documentId, trackedBefore, sourceChunks, binary) {
        const inspected = sourceChunks.map(inspectChunk);
        this.#trackLoadedChunks(documentId, trackedBefore, inspected.map(({ info }) => info));
        const unreadable = inspected.filter(({ info }) => info.unreadable).map(({ info }) => info.key.join("/"));
        for (const key of unreadable)
            this.#unreadableKeys.add(key);
        if (unreadable.length > 0)
            this.#log.error(\`\${documentId} has \${unreadable.length} unreadable chunk(s) in storage: \${unreadable.join(", ")}\`);
        let doc;
        try {
            doc = A.loadIncremental(A.init(), binary);
        }
        catch (error) {
            // Nothing stored is a base to add increments to: a NEW handle, so
            // that a save already running cannot put its heads back.
            this.#storedHeads.lastSavedHeads(documentId).update([]);
            throw error;
        }
        const readable = inspected.flatMap(({ parts }) => parts);
        const extended = A.clone(doc);
        try {
            const result = A.loadIncremental(extended, mergeArrays(readable));
            A.free(doc);
            return result;
        }
        catch (error) {
            // Each part is readable, together they are not (two changes with one
            // actor and sequence): what is not in \`doc\` stays in storage.
            A.free(extended);
            this.#log.error(\`\${documentId}: the readable chunks do not load together\`, error);
            return doc;
        }
    }
    /**
     * Which of \`chunks\` hold nothing that \`doc\` (or \`orphans\`, the changes
     * its saved bytes carry without their dependencies) lacks.
     */
    #coveredChunks(doc, orphans, chunks) {
        const has = contents => A.hasHeads(doc, [...new Set([
            ...contents.flatMap(({ heads }) => heads),
            ...contents.flatMap(({ changes }) => changes).filter(hash => !orphans.has(hash)),
        ])]);
        const known = chunks.filter(chunk => chunk.contents);
        // One question for all of them is the usual answer.
        const usual = known.filter(chunk => !chunk.kept);
        const covered = new Set(has(usual.map(chunk => chunk.contents)) ? usual : []);
        const answers = new Map();
        for (const chunk of known) {
            if (covered.has(chunk))
                continue;
            if (!answers.has(chunk.contents))
                answers.set(chunk.contents, has([chunk.contents]));
            if (answers.get(chunk.contents))
                covered.add(chunk);
        }
        return covered;
    }
    /**
     * \`name\`, or another one when it was found unreadable (even once untracked:
     * a second save may still be about to remove it) or when a tracked chunk
     * that must not be written over has it.
     */
    #freeName(documentId, infos, type, name, mayReplace = () => true) {
        while (this.#unreadableKeys.has([documentId, type, name].join("/"))
            || infos.some(info => info.type === type && info.key[2] === name && !mayReplace(info)))
            name = headsHash([name]);
        return name;
    }
    #untrackChunk(documentId, info) {
        this.#chunkInfos.set(documentId, (this.#chunkInfos.get(documentId) ?? []).filter(other => other !== info));
    }
    /**
     * Saves the provided Automerge document to storage.
`,
  },
  {
    name: 'removal of a document',
    before: `        await this.#storageAdapter.removeRange([documentId, "sync-state"]);
`,
    after: `        await this.#storageAdapter.removeRange([documentId, "sync-state"]);
        await this.#storageAdapter.removeRange([documentId, "unreadable"]);
`,
  },
  {
    name: 'pinned increment',
    before: `        const binary = A.saveSince(doc, sinceHeads);
        const end = performance.now();`,
    after: `        // ${sentinel}: the bytes and the heads of ONE state.
        const pinned = A.clone(doc);
        let binary, contents;
        try {
            binary = A.saveSince(pinned, sinceHeads);
            contents = { heads: A.getHeads(pinned), changes: [] };
        }
        finally {
            A.free(pinned);
        }
        const end = performance.now();`,
  },
  {
    name: 'increment name',
    before: `            const key = [documentId, "incremental", keyHash(binary)];`,
    after: `            const key = [documentId, "incremental", this.#freeName(documentId, [], "incremental", keyHash(binary))];`,
  },
  {
    name: 'increment contents',
    before: `                type: "incremental",
                size: binary.length,
            });
            headsHandle.update(A.getHeads(doc));`,
    after: `                type: "incremental",
                size: binary.length,
                contents,
            });
            headsHandle.update(A.getHeads(doc));`,
  },
  {
    name: 'pinned snapshot',
    before: `        const binary = A.save(doc);
        const end = performance.now();
        this.emit("doc-compacted", {
            documentId,
            durationMillis: end - start,
            savedHeads: A.getHeads(doc),
        });
        const snapshotHash = headsHash(A.getHeads(doc));
        const key = [documentId, "snapshot", snapshotHash];
        const oldKeys = new Set(sourceChunks.map(c => c.key).filter(k => k[2] !== snapshotHash));
        this.#log.debug(\`Saving snapshot \${key} for document \${documentId}\`);
        this.#log.debug(\`deleting old chunks \${Array.from(oldKeys)}\`);
        await this.#storageAdapter.save(key, binary);
        for (const key of oldKeys) {
            await this.#storageAdapter.remove(key);
        }
        const newChunkInfos = this.#chunkInfos.get(documentId)?.filter(c => !oldKeys.has(c.key)) ?? [];
        newChunkInfos.push({ key, type: "snapshot", size: binary.length });
        this.#chunkInfos.set(documentId, newChunkInfos);
        headsHandle.update(A.getHeads(doc));`,
    after: `        // ${sentinel}: bytes, heads, key and coverage of ONE state,
        // decided before any await.
        const source = [...sourceChunks];
        const unreadable = source.filter(info => info.unreadable);
        const healthyParts = unreadable.flatMap(info => info.healthy ?? []);
        const pinned = A.clone(doc);
        let binary, heads, orphans, covered;
        try {
            binary = A.save(pinned);
            heads = A.getHeads(pinned);
            // A.save appends the changes whose dependencies are missing: they
            // are in the bytes and not in the heads.
            orphans = A.getMissingDeps(pinned, []).length > 0 ? orphanHashes(binary) : [];
            covered = this.#coveredChunks(pinned, new Set(orphans), [...source, ...healthyParts]);
        }
        finally {
            A.free(pinned);
        }
        const end = performance.now();
        this.emit("doc-compacted", {
            documentId,
            durationMillis: end - start,
            savedHeads: heads,
        });
        // Named by its heads as upstream does. With orphans, by both, apart: a
        // complete document may have the same hashes, all as heads. And never
        // over a readable snapshot that holds something else.
        const name = headsHash(orphans.length > 0 ? [headsHash(heads), ...orphans] : heads);
        const snapshotHash = this.#freeName(documentId, source, "snapshot", name, info => covered.has(info));
        const key = [documentId, "snapshot", snapshotHash];
        this.#log.debug(\`Saving snapshot \${key} for document \${documentId}\`);
        for (const info of unreadable) {
            const aside = [documentId, "unreadable", \`\${info.type}-\${keyHash(info.unreadable)}-\${info.key[2]}\`];
            await this.#storageAdapter.save(aside, info.unreadable);
            this.#log.error(\`unreadable chunk \${info.key.join("/")} set aside as \${aside.join("/")}\`);
        }
        // The readable start of a damaged chunk stays where it is loaded, unless
        // the snapshot holds it.
        const rescued = healthyParts.filter(info => !covered.has(info));
        for (const info of rescued)
            await this.#storageAdapter.save(info.key, info.data);
        await this.#storageAdapter.save(key, binary);
        // Tracked as soon as it is stored, and each old chunk untracked as it
        // goes: a removal that fails leaves nothing unknown behind.
        const replaced = source.filter(info => info.type === "snapshot" && info.key[2] === snapshotHash);
        this.#chunkInfos.set(documentId, [
            ...(this.#chunkInfos.get(documentId) ?? []).filter(info => !replaced.includes(info)),
            ...rescued.map(info => ({ ...info, data: undefined, kept: true })),
            { key, type: "snapshot", size: binary.length, contents: { heads, changes: orphans } },
        ]);
        for (const info of source) {
            if (replaced.includes(info) || !(covered.has(info) || info.unreadable))
                continue;
            // The bytes under an unreadable chunk's key may have been written
            // again since: only the ones that were set aside are removed.
            if (!info.unreadable || sameBytes(await this.#storageAdapter.load(info.key), info.unreadable))
                await this.#storageAdapter.remove(info.key);
            this.#untrackChunk(documentId, info);
        }
        const newlyKept = source.filter(info => !info.kept && !info.unreadable && !covered.has(info));
        for (const info of newlyKept)
            info.kept = true;
        if (newlyKept.length > 0)
            this.#log.warn(\`kept \${newlyKept.length} chunk(s) of \${documentId} whose content is not in the saved document: \${newlyKept.map(info => info.key.join("/")).join(", ")}\`);
        headsHandle.update(heads);`,
  },
  {
    name: 'compaction decision',
    before: `        let snapshotSize = 0;
        let incrementalSize = 0;
        for (const chunk of sourceChunks) {
`,
    after: `        // ${sentinel}: unreadable bytes are set aside by the next full
        // save, and a chunk that a compaction cannot remove is no reason for one.
        if (sourceChunks.some(chunk => chunk.unreadable))
            return true;
        let snapshotSize = 0;
        let incrementalSize = 0;
        for (const chunk of sourceChunks) {
            if (chunk.kept)
                continue;
`,
  },
  {
    name: 'chunk helpers',
    before: `/**
 * The storage subsystem is responsible for saving and loading Automerge documents to and from
`,
    after: `// ${sentinel}: what is in a stored chunk.
function chunkInfo(chunk, contents) {
    // No bytes, nothing read: contents unknown, never removed.
    return { key: chunk.key, type: chunk.key[1], size: chunk.data.length, contents: chunk.data.length > 0 ? contents : null };
}
function sameBytes(a, b) {
    return a !== undefined && a.length === b.length && a.every((byte, index) => byte === b[index]);
}
/** The end of the Automerge chunk at \`offset\`: magic (4), checksum (4), type
 * (1), LEB128 length, body. -1 when no whole chunk is there. */
function chunkEnd(bytes, offset) {
    let length = 0;
    let cursor = offset + 9;
    for (let scale = 1;; scale *= 128) {
        if (cursor >= bytes.length || scale > 2 ** 35)
            return -1;
        const byte = bytes[cursor++];
        length += (byte & 0x7f) * scale;
        if (byte < 0x80)
            break;
    }
    return cursor + length <= bytes.length ? cursor + length : -1;
}
/** Read a stored chunk part by part. \`parts\`: the readable ones. */
function inspectChunk(chunk) {
    const parts = [];
    let contents = { heads: [], changes: [] };
    let unreadable = false;
    for (let offset = 0; offset < chunk.data.length;) {
        const end = chunkEnd(chunk.data, offset);
        const part = end < 0 ? undefined : chunk.data.subarray(offset, end);
        let probe;
        try {
            // On an EMPTY document this decoder verifies the checksum and
            // rejects; A.decodeChange alone accepts a flipped byte.
            if (part)
                probe = A.loadIncremental(A.init(), part);
        }
        catch {
            // unreadable, below
        }
        if (!probe) {
            unreadable = true;
            break;
        }
        parts.push(part);
        try {
            if (part[8] === 0 && A.getMissingDeps(probe, []).length === 0)
                contents?.heads.push(...A.getHeads(probe));
            else if (part[8] === 1)
                contents?.changes.push(A.decodeChange(part).hash);
            else
                contents = null;
        }
        catch {
            contents = null; // readable, contents unknown: never removed
        }
        A.free(probe);
        offset = end;
    }
    const info = chunkInfo(chunk, unreadable ? null : contents);
    if (unreadable) {
        info.unreadable = chunk.data;
        if (parts.length > 0) {
            const data = mergeArrays(parts);
            info.healthy = [{ key: [chunk.key[0], "incremental", keyHash(data)], type: "incremental", size: data.length, contents, data }];
        }
    }
    return { info, parts };
}
/** The changes A.save appended after the document chunk, sorted. */
function orphanHashes(binary) {
    const hashes = [];
    for (let offset = chunkEnd(binary, 0); offset > 0 && offset < binary.length;) {
        const end = chunkEnd(binary, offset);
        if (end < 0)
            break;
        hashes.push(A.decodeChange(binary.subarray(offset, end)).hash);
        offset = end;
    }
    return hashes.sort();
}
/**
 * The storage subsystem is responsible for saving and loading Automerge documents to and from
`,
  },
]

const count = (source, text) => source.split(text).length - 1

/** Patch StorageSubsystem.js (already carrying the four patches named above).
 * All parts are applied together or the source is refused. */
export function patchStorageSubsystemChunkCoverageSource(source) {
  if (source.includes(sentinel)) {
    // Every part exactly once, and no unpatched anchor left beside it.
    if (parts.some(part => count(source, part.after) !== 1
      || count(source, part.before) !== count(part.after, part.before))) {
      throw new Error('Ambiguous automerge-repo StorageSubsystem; mixed, partial or duplicated chunk-coverage patch.')
    }
    return { source, changed: false }
  }
  if (parts.some(part => count(source, part.before) !== 1)) {
    throw new Error(
      'Unsupported automerge-repo StorageSubsystem; review the chunk-coverage patch before upgrading.',
    )
  }
  let patched = source
  for (const part of parts) patched = patched.replace(part.before, () => part.after)
  return { source: patched, changed: true }
}
