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

// The administrator's way out, on real projectors, Repos and
// PostgreSQL. Every scenario damages stored rows as a disk would.
import { META_URL_FORMAT_FIELD, META_URL_FORMAT_SCALAR, SCALAR_META_URL_FIELD } from '../modelMetaUrls.js'
import { captureArrivalWatermark } from '../readModel/arrivalWatermark.js'
import { acceptIncident, loadOpenIncidents, recordIncomplete, resolveIncident } from '../readModel/incompleteDocumentStore.js'
import { afterAll, describe, expect, it } from 'vitest'
import type { Doc } from '@automerge/automerge'
import * as A from '@automerge/automerge'
import { PostgresStorageAdapter } from '../automergeStorage.js'
import { durableHeadsDecoder } from '../readModel/durableHeadsDecoder.js'
import { bench, key, type Meta, type Shard, surviveFailedLoads } from '../testing/incompleteDocumentBench.js'
import { checkExitCode, checkStoredDocuments, describeCheck } from './checkStoredDocuments.js'
import { withLifecycleApplyLock } from './lifecycleApplyLock.js'
import { awaitServed, describePreview, type IncompleteDocument, isUndecodable, lossDigest, projectionMark, unblockIncompleteDocument } from './unblockIncompleteDocument.js'

type Bench = Awaited<ReturnType<typeof bench>>
const run = (t: Bench, confirm?: string) => unblockIncompleteDocument({
  db: t.db.pool, storage: new PostgresStorageAdapter({ db: t.db.pool }), workspace: key, confirm, acceptedBy: 'test-operator',
})
const watermark = async (t: Bench, documentId: string) => (await t.db.pool.query<{ w: string }>(
  'SELECT projected_watermark::text AS w FROM read_model_document_watermarks WHERE document_id = $1', [documentId])).rows[0]?.w
const preview = async (t: Bench) => {
  const report = await run(t)
  if (report.outcome !== 'preview') throw new Error(`expected a preview, got ${report.outcome}`)
  return report
}

/** x0 -> x1 -> x2, x2's change stored behind a damaged x1; served at x2. */
async function middleDamaged(name: string) {
  const t = await bench(name)
  const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
  await t.edit(t.a, (d) => { d.objects.y = { id: 'y', name: 'y0', type: 'app' } })
  await t.serve()
  await t.cut(lost)
  await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
  return { t, lost }
}

const restoreRejections = surviveFailedLoads()
afterAll(restoreRejections)
afterAll(async () => { await durableHeadsDecoder.close() })

describe.skipIf(!process.env.TEST_DATABASE_URL)('unblocking a workspace refused for an incomplete document', () => {
  it('previews without a write, serves after the confirmation without a certificate, and a late return loses nothing', async () => {
    const { t, lost } = await middleDamaged('unblock')
    try {
      expect(await t.incidents()).toEqual([{ document_id: t.a.documentId, role: 'shard', state: 'blocking', resolved: false }])
      await t.stop()
      const stored = await t.stored()
      const report = await preview(t)
      expect(report.documents).toMatchObject([{ documentId: t.a.documentId, role: 'shard', verdict: { reason: 'missing' } }])
      expect(report.rebuild.differences.map(({ kind, id, change, origin, fields }) => ({ kind, id, change, origin, fields }))).toEqual([
        { kind: 'object', id: 'x', change: 'changed', origin: 'incomplete', fields: [{ name: 'name', served: 'x1', rebuilt: 'x0' }] },
        { kind: 'object', id: 'y', change: 'gone', origin: 'possible', fields: [] },
      ])
      expect(describePreview(report.rebuild).join('\n')).toContain('name: "x1" -> "x0"')
      expect(await t.stored()).toEqual(stored)
      expect(await t.names()).toEqual(['h=h0', 'x=x1', 'y=y0'])
      expect((await t.incidents())[0]!.state).toBe('blocking')

      expect((await run(t, report.digest)).outcome).toBe('accepted')
      expect(await t.stored(), 'no stored row is written or deleted').toEqual(stored)
      let server = t.restart()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x0'])
      expect(await watermark(t, t.a.documentId), 'no certificate').toBe('0')
      expect(BigInt((await watermark(t, t.b.documentId))!)).toBeGreaterThan(0n)
      expect(await t.incidents()).toMatchObject([{ state: 'accepted', resolved: false }])

      // The workspace is edited, saved, restarted: still accepted.
      const live = await server.find<Shard>(t.a)
      live.change((d) => { d.objects.z = { id: 'z', name: 'z0', type: 'app' } })
      await server.flush()
      await t.stop()
      server = t.restart()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x0', 'z=z0'])

      // A device that held it reconnects.
      const back = await server.find<Shard>(t.a)
      back.update((doc: Doc<Shard>) => A.applyChanges(doc, [lost])[0])
      await server.flush()
      await t.stop()
      server = t.restart()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x1', 'y=y0', 'z=z0'])
      expect(await t.incidents()).toMatchObject([{ resolved: true }])
      expect(BigInt((await watermark(t, t.a.documentId))!), 'certified again').toBeGreaterThan(0n)
    } finally { await t.end() }
  }, 120_000)

  it('a listed document no claim names is shown and accepted too', async () => {
    const { t } = await middleDamaged('unclaimed')
    try {
      await t.stop()
      await t.db.pool.query('DELETE FROM automerge_document_workspace WHERE document_id = $1', [t.a.documentId])
      const report = await preview(t)
      expect(report.documents.map(({ documentId }) => documentId)).toEqual([t.a.documentId])
      expect((await run(t, report.digest)).outcome).toBe('accepted')
      expect(await t.restart().fleet.ensure(key)).toBe(true)
    } finally { await t.end() }
  }, 60_000)

  it('"served again" needs a projection made after the acceptance, not the mark a dead server left', async () => {
    const { t } = await middleDamaged('served_mark')
    try {
      await t.stop()
      await t.db.pool.query(`UPDATE read_model_projection_state SET projector_attached = true, projector_instance_id = 'dead'`)
      const before = await projectionMark(t.db.pool, key)
      expect(before).toContain('dead')
      expect((await run(t, (await preview(t)).digest)).outcome).toBe('accepted')
      expect(await awaitServed(t.db.pool, key, before, [], 50, 10)).toBe('not-opened')
      expect(await t.restart().fleet.ensure(key)).toBe(true)
      expect(await awaitServed(t.db.pool, key, before, [], 50, 10)).toBe('served')
    } finally { await t.end() }
  }, 60_000)

  it('a document no server can open is shown, and cannot be accepted', async () => {
    const t = await bench('unopenable')
    try {
      await t.serve()
      await t.db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key LIKE $1', [`${t.a.documentId}/%`])
      const report = await run(t)
      expect(report).toMatchObject({ outcome: 'undecodable', documents: [{ documentId: t.a.documentId }] })
      expect((await run(t, lossDigest(key, report.documents))).outcome).toBe('undecodable')
      expect(await t.incidents()).toEqual([])
    } finally { await t.end() }
  }, 60_000)

  it('a diagram nobody can open is told, and does not keep the workspace from being unblocked', async () => {
    const { t } = await middleDamaged('unopenable_diagram')
    try {
      const diagram = await t.create({ flows: {}, objectIds: [], note: t.text })
      await t.db.pool.query('INSERT INTO automerge_document_workspace VALUES ($1, $2, $3)', [diagram.documentId, key.landscapeId, key.versionId])
      await t.stop()
      await t.db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key LIKE $1', [`${diagram.documentId}/%`])
      const report = await preview(t)
      expect(report.documents.map(({ documentId }) => documentId)).toEqual([t.a.documentId])
      expect(report.aside).toEqual([diagram.documentId])
      expect(await run(t, report.digest)).toMatchObject({ outcome: 'accepted', aside: [diagram.documentId] })
      // Refused when it was still listed: that incident refuses nothing now.
      await recordIncomplete(t.db.pool, { documentId: diagram.documentId, context: { key, roleOf: () => 'shard' }, state: 'blocking',
        seen: { missing: ['gone'], orphans: [], heads: [], unreadable: [] }, judged: null, watermarkPost: await captureArrivalWatermark(t.db.pool) })
      const mark = await projectionMark(t.db.pool, key)
      expect(await awaitServed(t.db.pool, key, mark, [], 20, 10)).toBe('refused-again')
      expect(await awaitServed(t.db.pool, key, mark, report.aside, 20, 10)).toBe('not-opened')
      expect(await t.restart().fleet.ensure(key)).toBe(true)
    } finally { await t.end() }
  }, 120_000)

  it('a segment only the fields that rule since an epoch roll name, and nobody can open: the command says no', async () => {
    const t = await bench('scalar_meta')
    try {
      const added = await t.create<Record<string, unknown>>({ objects: {}, note: t.text })
      const text = [...t.meta.doc().objectShardUrls]
      await t.edit(t.meta, (d) => {
        const meta = d as unknown as Record<string, unknown>
        meta[SCALAR_META_URL_FIELD.objectShardUrls] = [...text, added.url].map((url) => new A.ImmutableString(url))
        meta[SCALAR_META_URL_FIELD.connectionShardUrls] = []
        meta[META_URL_FORMAT_FIELD] = META_URL_FORMAT_SCALAR
      })
      await t.db.pool.query('INSERT INTO automerge_document_workspace VALUES ($1, $2, $3)', [added.documentId, key.landscapeId, key.versionId])
      await t.db.pool.query('UPDATE automerge_storage SET data = substring(data from 1 for length(data) - 5) WHERE key LIKE $1', [`${added.documentId}/%`])
      expect(await run(t)).toMatchObject({ outcome: 'undecodable', aside: [], documents: [{ documentId: added.documentId }] })
    } finally { await t.end() }
  }, 60_000)

  it('a proof that ends after a newer one writes nothing: no reopening, no overwriting, no closing', async () => {
    const t = await bench('order')
    try {
      await t.serve()
      const documentId = t.a.documentId
      const clock = () => captureArrivalWatermark(t.db.pool)
      const seen = (missing: string) => ({ missing: [missing], orphans: [], heads: [], unreadable: [] })
      const write = (watermarkPost: string, missing: string, state: 'blocking' | 'observed') => recordIncomplete(t.db.pool, {
        documentId, context: { key, roleOf: () => 'shard' }, state, seen: seen(missing), judged: null, watermarkPost })
      const [old, first, late, last] = [await clock(), await clock(), await clock(), await clock()]
      await write(late, 'm1', 'blocking')
      await write(first, 'm0', 'observed')
      const open = (await loadOpenIncidents(t.db.pool, [documentId])).get(documentId)!
      expect(open).toMatchObject({ state: 'blocking', missing: ['m1'] })
      expect(await resolveIncident(t.db.pool, open, first)).toBe(false)
      expect(await t.incidents()).toMatchObject([{ state: 'blocking', resolved: false }])
      expect(await resolveIncident(t.db.pool, open, last)).toBe(true)
      await write(old, 'm0', 'blocking')
      await write(late, 'm1', 'blocking')
      expect(await t.incidents()).toMatchObject([{ resolved: true }])
    } finally { await t.end() }
  }, 60_000)

  it('the loss recorded only grows, what was accepted is kept, and an incident that grew is not closed on an older judgement', async () => {
    const t = await bench('growing')
    try {
      const documentId = t.a.documentId
      const open = async () => (await loadOpenIncidents(t.db.pool, [documentId])).get(documentId)!
      const write = async (seen: string, extra: Partial<Parameters<typeof recordIncomplete>[1]> = {}) => recordIncomplete(t.db.pool, {
        documentId, context: { key, roleOf: () => 'shard' }, state: 'blocking', judged: null,
        seen: { missing: [`m-${seen}`], orphans: [`o-${seen}`], heads: [`h-${seen}`], unreadable: [`u-${seen}`] },
        watermarkPost: await captureArrivalWatermark(t.db.pool), ...extra })
      await write('1')
      const judged = await open()
      await write('2')
      const both = (letter: string) => [`${letter}-1`, `${letter}-2`]
      expect(await open()).toMatchObject({ missing: both('m'), orphans: both('o'), heads: both('h'), unreadable: both('u') })
      expect(await resolveIncident(t.db.pool, judged, await captureArrivalWatermark(t.db.pool))).toBe(false)
      expect(await t.incidents()).toMatchObject([{ resolved: false }])

      await acceptIncident(t.db.pool, { documentId, key, role: 'shard', missing: both('m'), orphans: [], heads: [], unreadable: [],
        digest: 'd', acceptedBy: 'tester', watermarkPost: await captureArrivalWatermark(t.db.pool) })
      await write('3', { state: 'accepted', judged: await open(), alsoAccepted: ['m-3'] })
      expect((await open()).accepted?.missing).toEqual([...both('m'), 'm-3'])
    } finally { await t.end() }
  }, 60_000)

  it('what cannot be accepted: a document with no heads, or one no decoder opens; never a diagram', () => {
    const document = (role: string, heads: string[], reason: string) =>
      ({ documentId: 'x', role, seen: { heads }, verdict: { kind: 'refused', reason } }) as unknown as IncompleteDocument
    expect(isUndecodable(document('shard', ['h'], 'missing'))).toBe(false)
    expect(isUndecodable(document('shard', [], 'missing'))).toBe(true)
    expect(isUndecodable(document('shard', ['h'], 'undecodable'))).toBe(true)
    expect(isUndecodable(document('diagram', [], 'undecodable'))).toBe(false)
  })

  it('a proof that judged the document before the acceptance does not write over it', async () => {
    const { t } = await middleDamaged('late_proof')
    try {
      await t.stop()
      const report = await preview(t)
      const judged = (await loadOpenIncidents(t.db.pool, [t.a.documentId])).get(t.a.documentId)!
      expect((await run(t, report.digest)).outcome).toBe('accepted')
      await recordIncomplete(t.db.pool, { documentId: t.a.documentId, context: { key, roleOf: () => 'shard' }, state: 'blocking',
        seen: report.documents[0]!.trace, judged, watermarkPost: await captureArrivalWatermark(t.db.pool) })
      expect(await t.incidents()).toMatchObject([{ state: 'accepted' }])
    } finally { await t.end() }
  }, 60_000)

  it('refuses to confirm when the change came back, or more was lost, since the preview', async () => {
    const { t, lost } = await middleDamaged('moved')
    try {
      await t.stop()
      const { digest } = await preview(t)
      expect((await run(t, 'f'.repeat(64))).outcome).toBe('moved')
      // More is lost: another document.
      const other = (await t.db.pool.query<{ key: string; data: Buffer }>(
        `SELECT key, data FROM automerge_storage WHERE key LIKE $1 LIMIT 1`, [`${t.b.documentId}/%`])).rows[0]!
      await t.db.pool.query('UPDATE automerge_storage SET data = $2 WHERE key = $1', [other.key, other.data.subarray(0, other.data.length - 5)])
      expect((await run(t, digest)).outcome).toBe('undecodable')
      await t.db.pool.query('UPDATE automerge_storage SET data = $2 WHERE key = $1', [other.key, other.data])
      // The change is back.
      await t.db.pool.query('UPDATE automerge_storage SET data = $2 WHERE data = $1', [Buffer.from(lost.subarray(0, lost.length - 5)), Buffer.from(lost)])
      expect((await run(t, digest)).outcome).toBe('nothing-to-accept')
      expect(await t.incidents()).toMatchObject([{ state: 'blocking', resolved: false }])
      expect(await t.restart().fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x1', 'y=y0'])
      expect(await t.incidents()).toMatchObject([{ resolved: true }])
    } finally { await t.end() }
  }, 120_000)

  it('a NEW damage after an acceptance refuses again', async () => {
    const { t } = await middleDamaged('again')
    try {
      await t.stop()
      expect((await run(t, (await preview(t)).digest)).outcome).toBe('accepted')
      const server = t.restart()
      expect(await server.fleet.ensure(key)).toBe(true)
      const live = await server.find<Shard>(t.a)
      live.change((d) => { d.objects.x!.name = 'x3' })
      await server.flush()
      const second = A.getLastLocalChange(live.doc() as Doc<Shard>)!
      live.change((d) => { d.objects.x!.name = 'x4' })
      await server.flush()
      await t.stop()
      await t.cut(second)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      expect(await t.incidents()).toMatchObject([{ state: 'blocking', resolved: false }])
    } finally { await t.end() }
  }, 120_000)

  it('the change waiting for the lost one goes too: still refused, and the loss can be accepted', async () => {
    const { t } = await middleDamaged('hidden')
    try {
      await t.stop()
      // Everything after the snapshot of the document.
      await t.db.pool.query(`DELETE FROM automerge_storage WHERE split_part(key, '/', 1) = $1 AND split_part(key, '/', 2) IN ('incremental', 'unreadable')`, [t.a.documentId])
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow('content is not back')
      expect(await t.names()).toEqual(['h=h0', 'x=x1', 'y=y0'])
      await t.stop()
      const report = await preview(t)
      expect(report.documents).toMatchObject([{ verdict: { reason: 'unreadable' } }])
      expect((await run(t, report.digest)).outcome).toBe('accepted')
      expect(await t.restart().fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x0'])
      expect(await watermark(t, t.a.documentId)).toBe('0')
    } finally { await t.end() }
  }, 120_000)

  it('damaged LAST bytes, accepted: served again and again, the bytes set aside kept', async () => {
    const t = await bench('last_accepted')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.serve()
      await t.cut(lost)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.a.documentId)
      await t.stop()
      // Accepted while the bytes are still in their place...
      expect((await run(t, (await preview(t)).digest)).outcome).toBe('accepted')
      const server = t.restart()
      expect(await server.fleet.ensure(key)).toBe(true)
      expect(await t.names()).toEqual(['h=h0', 'x=x0'])
      // ...then a save sets them aside, under another key.
      const live = await server.find<Shard>(t.a)
      live.change((d) => { d.objects.w = { id: 'w', name: 'w0', type: 'app', description: t.text + t.text } })
      await server.flush()
      expect(await t.aside(t.a)).toBe(1)
      await t.stop()
      for (let restart = 0; restart < 2; restart += 1) {
        expect(await t.restart().fleet.ensure(key)).toBe(true)
        await t.stop()
      }
      expect(await t.names()).toEqual(['h=h0', 'w=w0', 'x=x0'])
      expect(await t.aside(t.a)).toBe(1)
      expect(await t.incidents()).toMatchObject([{ state: 'accepted', resolved: false }])
    } finally { await t.end() }
  }, 120_000)

  it('a ModelMeta: the groups that would vanish are shown as its own; another holder of the lock stops the confirmation', async () => {
    const t = await bench('meta_unblock')
    try {
      const lost = await t.edit(t.meta, (d: Meta) => { d.groups.g1 = { id: 'g1', name: 'G1' } })
      await t.edit(t.meta, (d: Meta) => { d.groups.g2 = { id: 'g2', name: 'G2' } })
      await t.serve()
      await t.cut(lost)
      await expect(t.restart().fleet.ensure(key)).rejects.toThrow(t.meta.documentId)
      await t.stop()
      const report = await preview(t)
      expect(report.documents).toMatchObject([{ role: 'model-meta' }])
      expect(report.rebuild.differences.map(({ kind, id, change, origin }) => `${kind} ${id} ${change} ${origin}`))
        .toEqual(['group g1 gone incomplete', 'group g2 gone incomplete'])
      const held = await withLifecycleApplyLock(t.db.pool, key, async () => (await run(t, report.digest)).outcome)
      expect(held).toMatchObject({ granted: true, value: 'lock-unavailable' })
      expect(await t.incidents()).toMatchObject([{ state: 'blocking' }])
    } finally { await t.end() }
  }, 120_000)

  it('healthy: nothing to accept, with or without a digest', async () => {
    const t = await bench('healthy_unblock')
    try {
      await t.serve()
      expect((await run(t)).outcome).toBe('nothing-to-accept')
      expect((await run(t, 'f'.repeat(64))).outcome).toBe('nothing-to-accept')
      expect(await t.incidents()).toEqual([])
    } finally { await t.end() }
  }, 60_000)
})

describe.skipIf(!process.env.TEST_DATABASE_URL)('the check before an upgrade', () => {
  it('a document nothing could be decided about is not an all clear, whatever the others say', () => {
    const whole = { database: 'd', schema: 's', documents: 2, rows: 2, workspaces: 1, affected: [], rootless: [], claimedWithoutContent: [], undecided: [] }
    expect(checkExitCode(whole)).toBe(0)
    const undecided = { ...whole, undecided: [{ documentId: 'doc-x', error: 'out of memory' }] }
    expect(checkExitCode(undecided)).toBe(2)
    expect(describeCheck(undecided).join('\n')).toMatch(/NOT DECIDED:\n {2}doc-x: out of memory\nINCOMPLETE CHECK/)
  })

  it('healthy: all read, exit 0; damaged: names the workspace, exit 1; writes nothing and needs no new table', async () => {
    const t = await bench('check')
    try {
      const lost = await t.edit(t.a, (d) => { d.objects.x!.name = 'x1' })
      await t.serve()
      // The database of an image older than this lot.
      await t.db.pool.query('DROP TABLE read_model_incomplete_documents')
      const healthy = await checkStoredDocuments(t.db.pool)
      expect(healthy).toMatchObject({ documents: 5, workspaces: 1, affected: [], undecided: [] })
      expect(checkExitCode(healthy)).toBe(0)
      await t.cut(lost)
      const stored = await t.stored()
      const damaged = await checkStoredDocuments(t.db.pool)
      expect(damaged.affected).toEqual([{ workspace: `${key.landscapeId}/v1`, documentId: t.a.documentId, role: 'shard', reason: 'unreadable', effect: 'refused' }])
      expect(checkExitCode(damaged)).toBe(1)
      expect(describeCheck(damaged).join('\n')).toContain('Do not upgrade')
      expect(await t.stored()).toEqual(stored)
      // A workspace whose root is not there was not checked.
      await t.db.pool.query(`INSERT INTO versions VALUES ('${key.landscapeId}', 'v2', 'automerge:4NMNnkMhL8jXrdJ9jamS58PAVdXu')`)
      const rootless = await checkStoredDocuments(t.db.pool)
      expect(rootless.rootless).toEqual([`${key.landscapeId}/v2`])
      expect(checkExitCode(rootless)).toBe(2)
      expect(checkExitCode({ ...healthy, workspaces: 0 })).toBe(2)
      // A document no workspace claims, and an empty database.
      await t.db.pool.query('DELETE FROM automerge_document_workspace WHERE document_id = $1', [t.a.documentId])
      expect((await checkStoredDocuments(t.db.pool)).affected).toMatchObject([{ workspace: null, effect: 'unknown-workspace' }])
      await t.db.pool.query('TRUNCATE automerge_storage')
      expect(checkExitCode(await checkStoredDocuments(t.db.pool))).toBe(2)
    } finally { await t.end() }
  }, 60_000)
})
