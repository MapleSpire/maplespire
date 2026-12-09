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
 * the registry-head migration — migrate EXISTING summary workspaces into the server-owned
 * registry model of the server-owned registry
 *.
 *
 * Before the server-owned registry a summary client MINTED a registry head whenever the root
 * named none or named one it had not resolved yet (a degraded or offline
 * boot), and repointed `root.registryWriteUrl`. On a static workspace that
 * root write is dropped, so the head it made is named by NO root: its
 * diagrams reach no server surface (review C3). Such a document can be in
 * storage, claimed by the workspace (a minted id is admitted by
 * construction), and listed nowhere.
 *
 * WHAT THIS DOES, per summary workspace:
 *
 *  - lists the CURRENT head (`root.registryWriteUrl`: its allow-list kind and
 *    its size against the rotation ceiling) and every ORPHAN registry head —
 *    a registry-shaped document claimed by or allow-listed for the workspace
 *    and reachable from neither the root nor `ModelMeta.registryInboxUrls`;
 *  - with `apply`, folds each orphan into the server-owned registry model WITHOUT writing a
 *    registry head itself: an orphan of no kind (or already `registry-inbox`)
 *    is made an INBOX — claimed, allow-listed `registry-inbox`, enrolled in
 *    the projection queue, and declared in `ModelMeta.registryInboxUrls`,
 *    exactly what the projector's enrolment does for a client's inbox — so the
 *    server's fold places its diagrams, deduplicated by the ledger (first
 *    claim wins) and adopted where a writable head already lists them. An
 *    orphan already allow-listed `registry-shard` (a head the root named once)
 *    is re-attached to `root.shardUrls` as a retired head, the shape a
 *    rotation leaves. A current head over the ceiling gets one owed queue
 *    revision, so its next pass schedules the server's rotation.
 *
 * NO LOSS, NO DUPLICATE, NO REVERT. An orphan is an OLDER BUILD's document: it
 * carries no `editedAt` stamps, and the fold stamps an unstamped entry with
 * its own clock (ordered by arrival, `registryFold.ts`). Folded as is, a stale
 * copy of a diagram the workspace already serves would overwrite a newer
 * rename, and a copy of a deleted diagram would resurrect it. So, before an
 * orphan is enrolled, its entries are split:
 *   - NEW: the id is in no reachable registry document (baseline shards,
 *     heads, declared inboxes), not tombstoned in ModelMeta and not deleted in
 *     the fold ledger — the fold places it (the union the exit asks for);
 *   - PRESENT or DELETED: its contribution is recorded first
 *     (`read_model_registry_fold_sources`, the fold's own edge trigger, with
 *     the fold's own fingerprint), so the fold sees it UNCHANGED and leaves
 *     the served value alone. A later edit of that entry in the orphan is a
 *     change and is forwarded, as for any inbox. A copy that differs from the
 *     served one is reported (`divergentIds`), never applied.
 * And before enrolment every unstamped entry of the orphan is stamped `{}`
 * (`editedAt[id] = {}`): each field then weighs 0, so a NEW entry is created
 * where absent but never beats an edit a client stamped — including one held
 * by an inbox that reaches the server only later. The
 * price: an older build still writing the orphan after the migration loses
 * every field another source has stamped.
 *
 * REPORT-ONLY BY DEFAULT. Without `apply` nothing is written: SQL is read, and
 * documents are only loaded from storage (`network: []`).
 *
 * IDEMPOTENT AND RESUMABLE. Every write is conditional (`ON CONFLICT DO
 * NOTHING`, "append if absent"), and the plan is recomputed from durable state
 * under the workspace's lifecycle apply lock (the key promote/demote take, so
 * a demotion cannot interleave). Per orphan the SQL enrolment commits BEFORE
 * ModelMeta names it (allow-list before pointer); a run killed between the two
 * leaves an enrolled, undeclared inbox, which the next run finds and declares.
 *
 * WHAT IT REFUSES, deliberately, per orphan (the others still migrate): an
 * unreachable frozen baseline (`registry`) shard (never written by the
 * server), a document claimed by ANOTHER workspace or version (the
 * `shared-root` disease), an allow-listed head that also lists served or
 * deleted ids. It never touches a rotation child, whatever its status. And
 * per workspace (nothing applied): a root, ModelMeta, root-named registry
 * document or STORED declared inbox that does not resolve (the split would be
 * guessed), a current head of a non-writable kind, more candidates than the
 * limit.
 *
 * A standalone process cannot reach a ModelMeta or root a sync cell holds in
 * memory, so the CLI requires the cells serving the workspace to be stopped
 * (`--assume-quiesced`, the promote-summary rule); the fold itself is the
 * server's, after restart.
 */
import type { DocHandle, Repo } from '@automerge/automerge-repo'
import type { Pool } from 'pg'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { documentContentChunkFilter } from '../documentContent.js'
import type { WorkspaceKey } from '../rbac/docScope.js'
import { claimWorkspaceDocuments } from '../rbac/documentClaims.js'
import {
  contributionFingerprint,
  metaFingerprint,
  registryEntries,
  registryHeadCeiling,
  registryStamps,
  type RegistryMeta,
} from '../readModel/registryFold.js'
import { withAtomicStatements } from '../readModel/queryableShape.js'
import { registerStaticReadModelDocuments } from '../readModel/staticWorkspace.js'
import type { Queryable } from '../readModel/types.js'
import { withLifecycleApplyLock } from './lifecycleApplyLock.js'

/** The registry kinds of the allow-list. Every other kind is not a head. */
const REGISTRY_KINDS = ['registry', 'registry-shard', 'registry-inbox'] as const
/** The keys a registry document (head, shard or inbox) may carry. */
const REGISTRY_KEYS = new Set(['diagrams', 'registryInbox', 'editedAt'])

export const documentIdOfUrl = (value: string): string => value.replace(/^automerge:/, '').split('?')[0]

const urlList = (value: unknown): string[] => (
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.startsWith('automerge:')) : []
)

/**
 * A registry-shaped document: a `diagrams` MAP, and nothing but registry keys.
 * A DiagramDoc, a ModelMeta, an overlay or an empty never-written document
 * (`{}`) is not one.
 */
export function isRegistryShapedDocument(doc: unknown): boolean {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return false
  const record = doc as Record<string, unknown>
  const diagrams = record.diagrams
  if (!diagrams || typeof diagrams !== 'object' || Array.isArray(diagrams)) return false
  return Object.keys(record).every((key) => REGISTRY_KEYS.has(key))
}

export interface OrphanEntrySplit {
  newIds: string[]
  presentIds: string[]
  deletedIds: string[]
  /** Present ids whose copy in the orphan differs from the served one. */
  divergentIds: string[]
  /** Contributions recorded before enrolment: the PRESENT and DELETED ids. */
  seeds: Array<{ diagramId: string; fingerprint: string }>
}

/**
 * Pure: split an orphan's entries into what the fold may place (NEW) and what
 * it must leave alone (PRESENT, DELETED), with the contribution rows that make
 * the fold see the latter unchanged. `served` maps a present id to the meta a
 * reachable registry document serves (for the divergence report only).
 */
export function splitOrphanEntries(input: {
  doc: { diagrams?: Record<string, unknown>; editedAt?: unknown } | undefined
  present: ReadonlyMap<string, RegistryMeta>
  deleted: ReadonlySet<string>
}): OrphanEntrySplit {
  const entries = registryEntries(input.doc)
  const stamps = registryStamps(input.doc)
  const split: OrphanEntrySplit = { newIds: [], presentIds: [], deletedIds: [], divergentIds: [], seeds: [] }
  for (const [id, meta] of [...entries].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))) {
    if (input.deleted.has(id)) {
      split.deletedIds.push(id)
    } else if (input.present.has(id)) {
      split.presentIds.push(id)
      if (metaFingerprint(stripId(meta)) !== metaFingerprint(stripId(input.present.get(id)!))) split.divergentIds.push(id)
    } else {
      split.newIds.push(id)
      continue
    }
    // The fold's OWN fingerprint (`changedEntryIds`), so an unchanged entry is
    // exactly what the fold reads as unchanged.
    split.seeds.push({ diagramId: id, fingerprint: contributionFingerprint(meta, stamps.get(id)) })
  }
  return split
}

const stripId = (meta: RegistryMeta): RegistryMeta => {
  const { id: _id, ...rest } = meta
  return rest
}

export type OrphanAction = 'declare-inbox' | 'attach-retired-head' | 'refuse'

export interface OrphanHeadReport {
  documentId: string
  url: string
  /** Its `read_model_static_documents` kind for this workspace, or null. */
  allowListKind: string | null
  /** Who claims it in `automerge_document_workspace`. */
  claim: 'this' | 'foreign' | 'none'
  entries: number
  newIds: string[]
  /** New ids whose DiagramDoc has no content in storage: folded all the same
   * (the entry is the only record of the diagram), and a card that will not
   * open until `npm run repair:missing-diagram-documents` runs. */
  newIdsWithoutDocument: string[]
  presentIds: number
  deletedIds: number
  divergentIds: string[]
  action: OrphanAction
  refusal: string | null
}

export interface DeclaredInboxReport {
  documentId: string
  /** Entries in no reachable head or shard and not deleted: owed to the fold. */
  pendingIds: number
  /** Null when the inbox did not resolve. */
  resolved: boolean
  queueOwed: boolean
}

export type MigrationBlockerCode =
  | 'root-unresolved'
  | 'not-summary'
  | 'registry-unresolved'
  | 'model-meta-unresolved'
  | 'candidate-limit'
  | 'orphan-refused'
  | 'current-head-not-writable'

export interface WorkspaceMigrationReport {
  workspace: WorkspaceKey
  rootUrl: string
  staticSource: string
  status: 'clean' | 'needs-migration' | 'fold-pending' | 'blocked'
  currentHead: {
    documentId: string
    allowListKind: string | null
    entries: number | null
    ceiling: number
    overCeiling: boolean
    queueOwed: boolean
  } | null
  orphanHeads: OrphanHeadReport[]
  declaredInboxes: DeclaredInboxReport[]
  /** Rotation children still `admitted`: the projector's recovery finishes them. */
  rotationsInFlight: string[]
  /** Ids listed by more than one WRITABLE (`registry-shard`) head the root names. */
  duplicatedIds: string[]
  /** Every id the reachable registry documents serve (baseline, heads). */
  servedIds: number
  blockers: Array<{ code: MigrationBlockerCode; detail: string }>
  /** Apply only: whether the lifecycle lock was provably held to the end
   * (`withLifecycleApplyLock`). False: run fsck, do not trust the apply. */
  exclusionProven?: boolean
  applied: null | {
    declared: string[]
    attached: string[]
    contributionsSeeded: number
    headRotationRequested: boolean
  }
}

export interface SummaryRegistryMigrationReport {
  reportOnly: boolean
  workspaces: WorkspaceMigrationReport[]
  /** Workspaces the apply lock refused (another lifecycle door holds it). */
  lockRefused: WorkspaceKey[]
}

/** Named steps a test can stop at, to stand in for a kill mid-apply. */
export type MigrationStep =
  | 'orphan-stamped'
  | 'orphan-enrolled'
  | 'orphan-declared'
  | 'retired-head-attached'
  | 'head-rotation-requested'

export interface SummaryRegistryMigrationOptions {
  db: Pool
  /** The pool the lifecycle apply lock is taken on (`lifecycleApplyPool`). */
  lockDb?: Pool
  /** A fresh `network: []` Repo over the shared storage, per workspace. */
  repoFactory: () => Repo
  workspace?: WorkspaceKey
  apply?: boolean
  /** Per-document resolve ceiling: `repo.find` never settles for a missing one. */
  resolveTimeoutMs?: number
  /** At most this many unreachable candidates are loaded per workspace. */
  candidateLimit?: number
  hooks?: { afterStep?: (step: MigrationStep, documentId: string) => void | Promise<void> }
}

interface Candidate {
  documentId: string
  kind: string | null
  claimLandscape: string | null
  claimVersion: string | null
}

type WorkspaceRow = {
  landscape_id: string
  version_id: string
  root_url: string
  source: string
}

async function listSummaryWorkspaces(db: Queryable, only?: WorkspaceKey): Promise<WorkspaceRow[]> {
  const { rows } = await db.query<WorkspaceRow>(
    `SELECT s.landscape_id, s.version_id, v.root_url, s.source
       FROM read_model_static_workspaces s
       JOIN versions v ON v.landscape_id = s.landscape_id AND v.id = s.version_id
      WHERE ($1::text IS NULL OR (s.landscape_id = $1 AND s.version_id = $2))
      ORDER BY s.landscape_id, s.version_id`,
    [only?.landscapeId ?? null, only?.versionId ?? null],
  )
  return rows
}

async function resolveDoc(repo: Repo, url: string, timeoutMs: number): Promise<{ handle: DocHandle<Record<string, unknown>>; doc: Record<string, unknown> } | null> {
  try {
    const handle = await findReadyDocument<Record<string, unknown>>(repo, url, timeoutMs)
    const doc = handle.doc()
    return doc ? { handle, doc } : null
  } catch {
    return null
  }
}

/**
 * Plan one workspace from durable state. Reads only: SQL, and documents
 * loaded from storage through `repo`.
 */
async function planWorkspace(
  db: Queryable,
  repo: Repo,
  row: WorkspaceRow,
  options: { resolveTimeoutMs: number; candidateLimit: number },
): Promise<{ report: WorkspaceMigrationReport; plan: WorkspacePlan }> {
  const key: WorkspaceKey = { landscapeId: row.landscape_id, versionId: row.version_id }
  const ceiling = registryHeadCeiling()
  const report: WorkspaceMigrationReport = {
    workspace: key,
    rootUrl: row.root_url,
    staticSource: row.source,
    status: 'clean',
    currentHead: null,
    orphanHeads: [],
    declaredInboxes: [],
    rotationsInFlight: [],
    duplicatedIds: [],
    servedIds: 0,
    blockers: [],
    applied: null,
  }
  const plan: WorkspacePlan = { key, rootUrl: row.root_url, modelMetaUrl: null, workspaceBlocked: true, declare: [], attach: [], requestHeadRotation: null }
  const blocked = (code: MigrationBlockerCode, detail: string) => {
    report.blockers.push({ code, detail })
    report.status = 'blocked'
    return { report, plan }
  }

  const root = await resolveDoc(repo, row.root_url, options.resolveTimeoutMs)
  if (!root) return blocked('root-unresolved', `the root ${row.root_url} did not resolve from storage`)
  if (root.doc.registrySummaryOnly !== true) {
    return blocked('not-summary', 'the root is not registrySummaryOnly: no server-owned head exists to fold into')
  }
  const shardUrls = urlList(root.doc.shardUrls)
  const writeUrl = typeof root.doc.registryWriteUrl === 'string' && root.doc.registryWriteUrl.startsWith('automerge:')
    ? root.doc.registryWriteUrl : null
  const metaUrl = typeof root.doc.modelMetaUrl === 'string' && root.doc.modelMetaUrl.startsWith('automerge:')
    ? root.doc.modelMetaUrl : null
  plan.modelMetaUrl = metaUrl
  const meta = metaUrl ? await resolveDoc(repo, metaUrl, options.resolveTimeoutMs) : null
  if (!meta) return blocked('model-meta-unresolved', `the ModelMeta ${metaUrl ?? '(none named)'} did not resolve`)
  const inboxUrls = urlList(meta.doc.registryInboxUrls)
  const tombstones = new Set(Array.isArray(meta.doc.deletedDiagramIds)
    ? (meta.doc.deletedDiagramIds as unknown[]).filter((id): id is string => typeof id === 'string') : [])

  const { rows: kindRows } = await db.query<{ document_id: string; kind: string }>(
    `SELECT document_id, kind FROM read_model_static_documents
      WHERE landscape_id = $1 AND version_id = $2 AND kind = ANY($3::text[])`,
    [key.landscapeId, key.versionId, [...REGISTRY_KINDS]],
  )
  const kinds = new Map(kindRows.map((entry) => [entry.document_id, entry.kind]))
  const { rows: queueRows } = await db.query<{ document_id: string; owed: boolean }>(
    `SELECT document_id, revision > projected_revision AS owed FROM read_model_static_document_queue
      WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  const owed = new Map(queueRows.map((entry) => [entry.document_id, entry.owed]))

  // ── the reachable registry documents: what the workspace serves ─────────
  const registryUrls = [...new Set([...shardUrls, ...(writeUrl ? [writeUrl] : [])])]
  const served = new Map<string, RegistryMeta>()
  const writableHolders = new Map<string, number>()
  for (const url of registryUrls) {
    const resolved = await resolveDoc(repo, url, options.resolveTimeoutMs)
    if (!resolved) return blocked('registry-unresolved', `the registry document ${url} the root names did not resolve`)
    const writable = kinds.get(documentIdOfUrl(url)) === 'registry-shard'
    for (const [id, entry] of registryEntries(resolved.doc as { diagrams?: Record<string, unknown> })) {
      if (!served.has(id)) served.set(id, entry)
      if (writable) writableHolders.set(id, (writableHolders.get(id) ?? 0) + 1)
    }
    if (url === writeUrl) {
      const documentId = documentIdOfUrl(url)
      const entries = registryEntries(resolved.doc as { diagrams?: Record<string, unknown> }).size
      report.currentHead = {
        documentId,
        allowListKind: kinds.get(documentId) ?? null,
        entries,
        ceiling,
        overCeiling: entries > ceiling,
        queueOwed: owed.get(documentId) === true,
      }
    }
  }
  report.servedIds = served.size
  report.duplicatedIds = [...writableHolders].filter(([, holders]) => holders > 1).map(([id]) => id).sort()
  if (report.currentHead && report.currentHead.allowListKind !== 'registry-shard') {
    report.blockers.push({
      code: 'current-head-not-writable',
      detail: `the current head ${report.currentHead.documentId} is allow-listed as `
        + `${report.currentHead.allowListKind ?? 'nothing'}, not registry-shard: run `
        + '`npm run realign-performance-fixture` for a performance fixture; this tool does not relabel it',
    })
  }

  const { rows: ledgerDeleted } = await db.query<{ diagram_id: string }>(
    `SELECT diagram_id FROM read_model_registry_folds
      WHERE landscape_id = $1 AND version_id = $2 AND deleted`,
    [key.landscapeId, key.versionId],
  )
  const deleted = new Set([...tombstones, ...ledgerDeleted.map((entry) => entry.diagram_id)])

  // The ids an inbox already declared holds: in the model, owed to the fold.
  // One that did not resolve although storage HAS its content is a blocker:
  // its entries are unknown, so an orphan's copy of one of them would be
  // guessed NEW (lens finding). One with no content yet (declared before its
  // document arrived, `enrolRegistryInboxes`) holds nothing here and is owed.
  const inboxHeld = new Map<string, RegistryMeta>()
  const inboxIds = inboxUrls.map(documentIdOfUrl)
  const storedInboxes = await storedDocumentIds(db, inboxIds)
  for (const url of inboxUrls) {
    const documentId = documentIdOfUrl(url)
    const resolved = await resolveDoc(repo, url, options.resolveTimeoutMs)
    if (!resolved && storedInboxes.has(documentId)) {
      return blocked('registry-unresolved', `the declared inbox ${url} has content in storage and did not resolve`)
    }
    const entries = resolved ? registryEntries(resolved.doc as { diagrams?: Record<string, unknown> }) : new Map()
    for (const [id, entry] of entries) if (!inboxHeld.has(id)) inboxHeld.set(id, entry)
    report.declaredInboxes.push({
      documentId,
      resolved: Boolean(resolved),
      pendingIds: [...entries.keys()].filter((id) => !served.has(id) && !deleted.has(id)).length,
      queueOwed: owed.get(documentId) === true,
    })
  }

  // EVERY rotation child, whatever its status: an `admitted` one is the
  // projector's to finish, a `superseded` one is an empty child the
  // rotation abandoned (lens finding), a `published` one the root names.
  const { rows: rotations } = await db.query<{ new_document_id: string; status: string }>(
    `SELECT new_document_id, status FROM read_model_registry_head_rotations
      WHERE landscape_id = $1 AND version_id = $2`,
    [key.landscapeId, key.versionId],
  )
  report.rotationsInFlight = rotations.filter((entry) => entry.status === 'admitted').map((entry) => entry.new_document_id).sort()
  const inFlight = new Set(rotations.map((entry) => entry.new_document_id))

  // ── the candidates: claimed or allow-listed, stored, of no other kind ───
  const reachable = new Set([
    documentIdOfUrl(row.root_url),
    ...(metaUrl ? [documentIdOfUrl(metaUrl)] : []),
    ...registryUrls.map(documentIdOfUrl),
    ...inboxUrls.map(documentIdOfUrl),
  ])
  const { rows: candidateRows } = await db.query<{
    document_id: string; kind: string | null; claim_landscape: string | null; claim_version: string | null
  }>(
    `WITH mine AS (
       SELECT document_id FROM automerge_document_workspace WHERE landscape_id = $1 AND version_id = $2
       UNION
       SELECT document_id FROM read_model_static_documents WHERE landscape_id = $1 AND version_id = $2
     )
     SELECT mine.document_id, listed.kind,
            claim.landscape_id AS claim_landscape, claim.version_id AS claim_version
       FROM mine
       LEFT JOIN read_model_static_documents listed
         ON listed.landscape_id = $1 AND listed.version_id = $2 AND listed.document_id = mine.document_id
       LEFT JOIN automerge_document_workspace claim ON claim.document_id = mine.document_id
      WHERE (listed.kind IS NULL OR listed.kind = ANY($3::text[]))
        AND NOT (mine.document_id = ANY($4::text[]))
        AND EXISTS (
          SELECT 1 FROM automerge_storage storage
           WHERE split_part(storage.key, '/', 1) = mine.document_id AND ${documentContentChunkFilter('storage.key')})
      ORDER BY mine.document_id`,
    [key.landscapeId, key.versionId, [...REGISTRY_KINDS], [...reachable, ...inFlight]],
  )
  // Allow-listed heads (re-attached whole) before the rest, then by id: a
  // head's entries are then placed by the head, and an inbox orphan that
  // shares them sees them present — never the reverse order, which would
  // refuse the head (lens finding).
  const candidates: Candidate[] = candidateRows.map((entry) => ({
    documentId: entry.document_id,
    kind: entry.kind,
    claimLandscape: entry.claim_landscape,
    claimVersion: entry.claim_version,
  })).sort((left, right) => (
    Number(right.kind === 'registry-shard') - Number(left.kind === 'registry-shard')
    || (left.documentId < right.documentId ? -1 : left.documentId > right.documentId ? 1 : 0)
  ))
  if (candidates.length > options.candidateLimit) {
    return blocked('candidate-limit', `${candidates.length} unreachable candidate document(s), more than the limit `
      + `${options.candidateLimit}: raise --candidate-limit; nothing was classified`)
  }

  // Orphans in documentId order: an id an EARLIER orphan places counts as
  // present for a later one, so two orphans never both place it.
  const placedByOrphans = new Map<string, RegistryMeta>()
  for (const candidate of candidates) {
    const url = `automerge:${candidate.documentId}`
    const resolved = await resolveDoc(repo, url, options.resolveTimeoutMs)
    if (!resolved || !isRegistryShapedDocument(resolved.doc)) continue
    const claim: OrphanHeadReport['claim'] = candidate.claimLandscape === null
      ? 'none'
      : candidate.claimLandscape === key.landscapeId && candidate.claimVersion === key.versionId ? 'this' : 'foreign'
    const doc = resolved.doc as { diagrams?: Record<string, unknown>; editedAt?: unknown }
    const present = new Map<string, RegistryMeta>([...placedByOrphans, ...inboxHeld, ...served])
    const split = splitOrphanEntries({ doc, present, deleted })
    let action: OrphanAction
    let refusal: string | null = null
    if (claim === 'foreign') {
      action = 'refuse'
      refusal = `claimed by ${candidate.claimLandscape}/${candidate.claimVersion}`
    } else if (candidate.kind === 'registry') {
      action = 'refuse'
      refusal = 'a frozen baseline registry shard the root does not name: the server never writes one'
    } else if (candidate.kind === 'registry-shard') {
      // A head's own pass projects EVERY entry it lists: re-attached, a copy
      // of a served or deleted diagram would duplicate or resurrect it. Only
      // a head whose every entry is new is re-attached.
      const overlap = split.presentIds.filter((id) => served.has(id) || inboxHeld.has(id)).length
      if (overlap || split.deletedIds.length) {
        action = 'refuse'
        refusal = `an allow-listed head that also lists ${overlap} served and `
          + `${split.deletedIds.length} deleted diagram(s): re-attaching it would project those copies`
      } else {
        action = 'attach-retired-head'
      }
    } else {
      action = 'declare-inbox'
    }
    const orphan: OrphanHeadReport = {
      documentId: candidate.documentId,
      url,
      allowListKind: candidate.kind,
      claim,
      entries: registryEntries(doc).size,
      newIds: split.newIds,
      newIdsWithoutDocument: await idsWithoutStoredDocument(db, registryEntries(doc), split.newIds),
      presentIds: split.presentIds.length,
      deletedIds: split.deletedIds.length,
      divergentIds: split.divergentIds,
      action,
      refusal,
    }
    report.orphanHeads.push(orphan)
    if (action === 'refuse') {
      report.blockers.push({ code: 'orphan-refused', detail: `${candidate.documentId}: ${refusal}` })
      continue
    }
    for (const id of split.newIds) placedByOrphans.set(id, registryEntries(doc).get(id)!)
    if (action === 'declare-inbox') {
      plan.declare.push({ documentId: candidate.documentId, url, seeds: split.seeds, unstamped: unstampedIds(doc) })
    }
    else plan.attach.push({ documentId: candidate.documentId, url })
  }

  if (report.currentHead?.overCeiling && report.currentHead.allowListKind === 'registry-shard'
    && !report.currentHead.queueOwed) {
    plan.requestHeadRotation = report.currentHead.documentId
  }
  // A refused orphan is reported and blocks the workspace's verdict, never the
  // other orphans' migration (lens finding): the apply runs `plan` whenever
  // no WORKSPACE-level blocker stands.
  plan.workspaceBlocked = report.blockers.some((blocker) => blocker.code !== 'orphan-refused')
  if (report.blockers.length) report.status = 'blocked'
  else if (plan.declare.length || plan.attach.length || plan.requestHeadRotation) report.status = 'needs-migration'
  else if (
    report.rotationsInFlight.length
    || report.declaredInboxes.some((inbox) => inbox.pendingIds > 0 || inbox.queueOwed || !inbox.resolved)
    || report.currentHead?.overCeiling
  ) report.status = 'fold-pending'
  return { report, plan }
}

/** The ids among `ids` whose entry names no DiagramDoc with content in storage. */
async function idsWithoutStoredDocument(
  db: Queryable,
  entries: ReadonlyMap<string, RegistryMeta>,
  ids: readonly string[],
): Promise<string[]> {
  const documentOf = new Map<string, string>()
  for (const id of ids) {
    const docUrl = entries.get(id)?.docUrl
    if (typeof docUrl === 'string' && docUrl.startsWith('automerge:')) documentOf.set(id, documentIdOfUrl(docUrl))
  }
  const stored = await storedDocumentIds(db, [...documentOf.values()])
  return ids.filter((id) => !stored.has(documentOf.get(id) ?? '')).sort()
}

/** The entries of `doc` its `editedAt` carries no stamps for. */
function unstampedIds(doc: { diagrams?: Record<string, unknown>; editedAt?: unknown }): string[] {
  const stamps = registryStamps(doc)
  return [...registryEntries(doc).keys()].filter((id) => !stamps.has(id)).sort()
}

/** Document ids among `ids` with a CONTENT chunk in storage. */
async function storedDocumentIds(db: Queryable, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const { rows } = await db.query<{ document_id: string }>(
    `SELECT DISTINCT split_part(key, '/', 1) AS document_id FROM automerge_storage
      WHERE split_part(key, '/', 1) = ANY($1::text[]) AND ${documentContentChunkFilter('key')}`,
    [[...new Set(ids)]],
  )
  return new Set(rows.map((row) => row.document_id))
}

interface WorkspacePlan {
  key: WorkspaceKey
  rootUrl: string
  modelMetaUrl: string | null
  /** True when a workspace-level blocker stands: nothing is applied. */
  workspaceBlocked?: boolean
  declare: Array<{ documentId: string; url: string; seeds: OrphanEntrySplit['seeds']; unstamped: string[] }>
  attach: Array<{ documentId: string; url: string }>
  requestHeadRotation: string | null
}

/**
 * One orphan's SQL half, in ONE transaction, in the global lock order
 * (`read_model_static_workspaces` → `automerge_document_workspace` →
 * `read_model_static_documents`): the static row (refused if the workspace
 * left the static plane), the claim (refused if another workspace holds it),
 * the allow-list row, the seeded contributions and the queue row.
 */
async function enrolOrphan(
  db: Pool,
  key: WorkspaceKey,
  orphan: { documentId: string; seeds: OrphanEntrySplit['seeds'] },
  /** `registry-inbox` for a declared orphan; null for a re-attached head,
   * whose allow-list row (`registry-shard`) is left as it is. */
  kind: 'registry-inbox' | null,
): Promise<number> {
  return withAtomicStatements(db, async (tx) => {
    const { rows } = await tx.query(
      `SELECT 1 FROM read_model_static_workspaces WHERE landscape_id = $1 AND version_id = $2 FOR KEY SHARE`,
      [key.landscapeId, key.versionId],
    )
    if (!rows.length) throw new Error(`${key.landscapeId}/${key.versionId} left the static plane during the migration`)
    const claims = await claimWorkspaceDocuments(tx, key, [orphan.documentId])
    if (claims.missingVersion) throw new Error(`${key.landscapeId}/${key.versionId} has no versions row`)
    if (claims.foreign.length) {
      throw new Error(`${orphan.documentId} is claimed by ${claims.foreign[0]!.winner.landscapeId}/${claims.foreign[0]!.winner.versionId}`)
    }
    if (kind) await registerStaticReadModelDocuments(tx, key, [{ documentId: orphan.documentId, kind }])
    let seeded = 0
    if (orphan.seeds.length) {
      const result = await tx.query(
        `INSERT INTO read_model_registry_fold_sources (
           landscape_id, version_id, source_document_id, diagram_id, fingerprint
         )
         SELECT $1, $2, $3, item."diagramId", item.fingerprint
           FROM jsonb_to_recordset($4::jsonb) AS item("diagramId" text, fingerprint text)
         ON CONFLICT (landscape_id, version_id, source_document_id, diagram_id) DO NOTHING`,
        [key.landscapeId, key.versionId, orphan.documentId, JSON.stringify(orphan.seeds)],
      )
      seeded = result.rowCount ?? 0
    }
    // The fold runs from the queue (`recoverChangedDocuments`): a row owed
    // once, never bumped again by a re-run (a caught-up row was folded).
    await tx.query(
      `INSERT INTO read_model_static_document_queue (
         landscape_id, version_id, document_id, revision, projected_revision, enqueued_at
       ) VALUES ($1, $2, $3, 1, 0, now())
       ON CONFLICT (landscape_id, version_id, document_id) DO NOTHING`,
      [key.landscapeId, key.versionId, orphan.documentId],
    )
    return seeded
  })
}

/** Append `url` to a list field of `handle` if absent, then flush. (The
 * integration suite re-reads it through a cold repo; this does not.) */
async function appendDurably(
  repo: Repo,
  handle: DocHandle<Record<string, unknown>>,
  field: 'registryInboxUrls' | 'shardUrls',
  url: string,
): Promise<void> {
  if (!urlList(handle.doc()?.[field]).includes(url)) {
    handle.change((doc) => {
      if (!Array.isArray(doc[field])) doc[field] = []
      const list = doc[field] as string[]
      if (!list.includes(url)) list.push(url)
    })
  }
  await repo.flush([handle.documentId])
}

async function applyWorkspace(
  db: Pool,
  repo: Repo,
  plan: WorkspacePlan,
  timeoutMs: number,
  hooks: SummaryRegistryMigrationOptions['hooks'],
): Promise<NonNullable<WorkspaceMigrationReport['applied']>> {
  const applied: NonNullable<WorkspaceMigrationReport['applied']> = {
    declared: [], attached: [], contributionsSeeded: 0, headRotationRequested: false,
  }
  if (plan.declare.length) {
    const meta = plan.modelMetaUrl ? await resolveDoc(repo, plan.modelMetaUrl, timeoutMs) : null
    if (!meta) throw new Error(`the ModelMeta ${plan.modelMetaUrl ?? '(none)'} did not resolve at apply`)
    for (const orphan of plan.declare) {
      // An older build's head carries no `editedAt`, and the fold stamps an
      // unstamped entry with ITS clock: a stale copy folded now would beat
      // every edit made before (lens finding B1). Stamped `{}`, each field
      // weighs 0 — created where absent, never over a stamped edit. The
      // fingerprint is unchanged (`contributionFingerprint` reads absent
      // stamps as `{}`), so the seeds below still match.
      if (orphan.unstamped.length) {
        const handle = (await resolveDoc(repo, orphan.url, timeoutMs))?.handle
        if (!handle) throw new Error(`the orphan ${orphan.url} did not resolve at apply`)
        handle.change((doc) => {
          if (!doc.editedAt || typeof doc.editedAt !== 'object' || Array.isArray(doc.editedAt)) doc.editedAt = {}
          const stamps = doc.editedAt as Record<string, unknown>
          for (const id of orphan.unstamped) if (!(id in stamps)) stamps[id] = {}
        })
        await repo.flush([handle.documentId])
      }
      await hooks?.afterStep?.('orphan-stamped', orphan.documentId)
      applied.contributionsSeeded += await enrolOrphan(db, plan.key, orphan, 'registry-inbox')
      await hooks?.afterStep?.('orphan-enrolled', orphan.documentId)
      await appendDurably(repo, meta.handle, 'registryInboxUrls', orphan.url)
      applied.declared.push(orphan.documentId)
      await hooks?.afterStep?.('orphan-declared', orphan.documentId)
    }
  }
  if (plan.attach.length) {
    const root = await resolveDoc(repo, plan.rootUrl, timeoutMs)
    if (!root) throw new Error(`the root ${plan.rootUrl} did not resolve at apply`)
    for (const orphan of plan.attach) {
      // Claimed (a foreign claim refused) and owed once, in the declare
      // path's transaction: its own pass serves its entries.
      await enrolOrphan(db, plan.key, { documentId: orphan.documentId, seeds: [] }, null)
      await appendDurably(repo, root.handle, 'shardUrls', orphan.url)
      applied.attached.push(orphan.documentId)
      await hooks?.afterStep?.('retired-head-attached', orphan.documentId)
    }
  }
  if (plan.requestHeadRotation) {
    // One owed revision: its pass schedules the rotation
    // (`maybeScheduleRegistryHeadRotation`). Planned only for a head whose
    // pass is not already owed (`queueOwed`); a pass owed meanwhile costs one
    // more pass, nothing else.
    await db.query(
      `INSERT INTO read_model_static_document_queue (
         landscape_id, version_id, document_id, revision, projected_revision, enqueued_at
       ) VALUES ($1, $2, $3, 1, 0, now())
       ON CONFLICT (landscape_id, version_id, document_id) DO UPDATE
       SET revision = read_model_static_document_queue.revision + 1, enqueued_at = now()`,
      [plan.key.landscapeId, plan.key.versionId, plan.requestHeadRotation],
    )
    applied.headRotationRequested = true
    await hooks?.afterStep?.('head-rotation-requested', plan.requestHeadRotation)
  }
  return applied
}

async function withRepo<T>(factory: () => Repo, task: (repo: Repo) => Promise<T>): Promise<T> {
  const repo = factory()
  let result: T
  try {
    result = await task(repo)
  } catch (error) {
    // The task's error is the one to report: a shutdown failing after it
    // (the same storage fault, flushed again) is logged, never substituted.
    await repo.shutdown().catch((shutdownError: unknown) => {
      console.error('[summary-registry-migration] repo shutdown after a failure also failed', shutdownError)
    })
    throw error
  }
  await repo.shutdown()
  return result
}

/**
 * Report (default) or apply, for every summary workspace or the one named.
 * See the module comment for what is written, and in which order.
 */
export async function migrateSummaryRegistryHeads(
  options: SummaryRegistryMigrationOptions,
): Promise<SummaryRegistryMigrationReport> {
  const resolveTimeoutMs = options.resolveTimeoutMs ?? 10_000
  const candidateLimit = options.candidateLimit ?? 500
  const out: SummaryRegistryMigrationReport = { reportOnly: !options.apply, workspaces: [], lockRefused: [] }
  for (const row of await listSummaryWorkspaces(options.db, options.workspace)) {
    const key = { landscapeId: row.landscape_id, versionId: row.version_id }
    if (!options.apply) {
      out.workspaces.push((await withRepo(options.repoFactory, (repo) => (
        planWorkspace(options.db, repo, row, { resolveTimeoutMs, candidateLimit })
      ))).report)
      continue
    }
    const outcome = await withLifecycleApplyLock(options.lockDb ?? options.db, key, () => (
      withRepo(options.repoFactory, async (repo) => {
        // Planned UNDER the lock, from durable state: a re-run after a kill
        // starts from what the killed run made durable.
        const [fresh] = await listSummaryWorkspaces(options.db, key)
        if (!fresh) return null
        const { report, plan } = await planWorkspace(options.db, repo, fresh, { resolveTimeoutMs, candidateLimit })
        if (plan.workspaceBlocked || !(plan.declare.length || plan.attach.length || plan.requestHeadRotation)) return report
        report.applied = await applyWorkspace(options.db, repo, plan, resolveTimeoutMs, options.hooks)
        return report
      })
    ))
    if (!outcome.granted) {
      out.lockRefused.push(key)
      continue
    }
    if (outcome.value) {
      outcome.value.exclusionProven = outcome.exclusionProven
      out.workspaces.push(outcome.value)
    }
  }
  return out
}


/**
 * The CLI's exit code, pure so it is tested: 1 when a workspace is blocked,
 * the lock was refused or not provably held, or (report mode) a workspace
 * needs the migration; 0 otherwise.
 */
export function migrationExitCode(result: SummaryRegistryMigrationReport): 0 | 1 {
  if (result.lockRefused.length) return 1
  if (result.workspaces.some((report) => report.status === 'blocked' || report.exclusionProven === false)) return 1
  if (result.reportOnly && result.workspaces.some((report) => report.status === 'needs-migration')) return 1
  return 0
}
