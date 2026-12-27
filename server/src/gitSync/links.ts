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

import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { WorkspaceKey } from '../rbac/docScope.js'
import type { Queryable } from '../readModel/types.js'
import { repositoryUrl } from './bitbucket.js'
import type { GitSyncErrorCode } from './errors.js'
import type { Comparison, Decision, FieldChange, OutboundPlan, PassResult, SyncBase } from './types.js'

/**
 * `git_links`: one row per Structurizr workspace of a Git repository that a
 * version follows; `git_link_files`: the files of the commit it last read.
 *
 * GLOBAL (`db/tableHomes.json`), like `model_import_jobs`: it names its version, and
 * never written in the same transaction as a workspace table.
 *
 * A run holds the row by a lease and writes it fenced on the `generation` of its
 * claim. A change of the settings raises the generation, which ends the run.
 * What people ask (`decisions`, `requests`) is written beside a run: the run
 * takes out only what it read (`WITHOUT`).
 */

export type PublishMode = 'pull-request' | 'direct'
export type FirstLink = 'import' | 'match'

export interface GitLinkSettings {
  workspace: string
  repository: string
  branch: string
  /** The path of the workspace DSL. */
  root: string
  firstLink: FirstLink
  publishMode: PublishMode
  autoPublish: boolean
}

/** What a person asked of the next run. Each value is unique to its click. */
export interface Requests {
  /** Ask Bitbucket now. */
  check?: string
  publish?: string
  stamp?: string
  /** Try a failed import again. */
  retry?: string
  /** The rewritten head that someone accepted. */
  acceptHistory?: string
}

/** A branch of ours, and its pull request. */
export interface Publication {
  branch: string
  /** The commit of the followed branch that it starts from. */
  base: string
  head: string
  /** Of the files that it holds. */
  hash: string
  /** Of the changes that it brings (`Review.outboundHash`): these, once refused, are not proposed again, whatever else moves in their files. */
  changes?: string
  paths: string[]
  id: number
  url: string
  state: 'OPEN' | 'DECLINED'
  /** Someone else committed on it: it is left alone. */
  foreign?: boolean
  checkedAt: number
}

/**
 * What a run is about to send to Git, kept before it does. A run that stops there, or that
 * gets no answer, does not know whether it arrived: the next one asks Git (`settle`), before
 * it compares anything.
 */
export interface Attempt {
  /** The publication that it belongs to. */
  of: 'edits' | 'stamps'
  /** `update`: a commit on the branch of the open pull request; `open`: a pull request for a branch that is ready; `direct`: a commit on the followed branch. */
  kind: 'open' | 'update' | 'direct'
  branch: string
  /** The commit that ours is put on; for `open`, ours. */
  onto: string
  /** For `open`: the last pull request that the branch had before, which is not this one. */
  after?: number
  /** `Publication.base`, `hash`, `paths` and `changes`, once it is there. */
  base: string
  hash: string
  paths: string[]
  changes?: string
  /** `BaseItem.sent`, by item, once it is there. */
  sent: Record<string, Record<string, string>>
  /** The click that it answers. */
  asked?: string
  count: number
}

/** A pull request of ours that another publication went past, and that we did not close: a colleague works on it, or it was just closed. It may still be merged, or have been. */
export interface LeftAlone extends Pick<Publication, 'id' | 'branch' | 'url'> {
  /** `BaseItem.sent`, by item, if it is merged. */
  sent: Attempt['sent']
  /** The next run reads a branch that holds it for certain. */
  merged?: true
}

export interface JournalEntry {
  at: string
  kind: 'imported' | 'linked' | 'inbound' | 'published' | 'updated' | 'merged' | 'declined' | 'withdrawn' | 'ids-published' | 'direct'
  count?: number
  commit?: string
  url?: string
}

/** What a run found, as the screen shows it. Lists are cut to `REVIEW_LIMIT`; `totals` counts them whole. */
export interface Review {
  commit: string
  followed: number
  stamped: number
  outbound: FieldChange[]
  refused: OutboundPlan['refused']
  conflicts: Comparison['conflicts']
  /** `count`: of `others`, which is cut. */
  gone: Array<Comparison['gone'][number] & { count: number }>
  renames: PassResult['git']['renames']
  problems: PassResult['git']['problems']
  /** What the repository holds beside the followed model, by kind. The same name twice is one item. */
  outside: Array<{ what: string; count: number; items: Array<{ label: string; count: number }> }>
  notEditable: string[]
  removedInApp: string[]
  onlyInApp: string[]
  moved: Comparison['moved']
  totals: Record<string, number>
  labels: Record<string, string>
  /** Why the changes cannot be sent, when the check of the edited files failed. */
  blocked?: string[]
  /** Of the pending changes. */
  outboundHash?: string
  /** Of the model that this run read: nothing moved while it stays. Empty until the run has done all that it had to. */
  fingerprint: string
}

/** Empty: the files are here, and the parser has not answered yet. `unread`: it cannot finish with them. */
export interface ParsedCommit { json?: string; marked?: string; refused?: string; line?: number; unread?: string }

export interface GitLink extends GitLinkSettings {
  id: string
  key: WorkspaceKey
  tokenEnc: string
  paused: boolean
  /** The commit whose content the model holds. */
  commit: string | null
  base: SyncBase | null
  retired: string[]
  decisions: Record<string, Decision>
  requests: Requests
  /** The commit of `git_link_files` and of `parsed`. */
  readCommit: string | null
  importJob: string | null
  edits: Publication | null
  stamps: Publication | null
  attempt: Attempt | null
  leftAlone: LeftAlone[]
  review: Review | null
  createdBy: string
  generation: string
  attempts: number
}

/** Another link of the version. */
export interface Sibling {
  /** What it follows; before its first base, what its import brings and what that found here. */
  follows: Record<string, { alias?: string }>
  /** Its import wrote in the model, or is about to. */
  filled: boolean
}

/** What a run changes of its row. An absent field stays. */
export type LinkUpdate = Partial<Pick<GitLink, 'commit' | 'base' | 'retired' | 'importJob' | 'edits' | 'stamps' | 'attempt' | 'leftAlone' | 'review'>> & {
  /** Taken out if they are still the same. */
  used?: { decisions?: Record<string, Decision>; requests?: Requests }
  journal?: JournalEntry[]
}

export interface GitLinkView extends GitLinkSettings {
  id: string
  /** The page of the repository. */
  url: string
  tokenHint: string
  paused: boolean
  running: boolean
  importing: boolean
  linked: boolean
  commit: string | null
  edits: Publication | null
  stamps: Publication | null
  /** Not known to be merged or refused. They are asked about when the branch moves, or when someone asks for a run. */
  leftAlone: Array<Pick<LeftAlone, 'id' | 'url'>>
  review: Omit<Review, 'fingerprint' | 'outboundHash'> | null
  journal: JournalEntry[]
  error: { code: GitSyncErrorCode; message: string } | null
  lastSyncAt: string | null
  createdBy: string
  /** Asked for, not done yet. */
  requested: Array<keyof Requests>
  decided: number
}

const JOURNAL_LENGTH = 50

export async function ensureGitSyncSchema(db: Queryable): Promise<void> {
  await db.query(`
    CREATE TABLE IF NOT EXISTS git_links (
      id             TEXT PRIMARY KEY,
      version_id     TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
      landscape_id   TEXT NOT NULL,
      workspace      TEXT NOT NULL,
      repository     TEXT NOT NULL,
      branch         TEXT NOT NULL,
      root           TEXT NOT NULL,
      first_link     TEXT NOT NULL CHECK (first_link IN ('import', 'match')),
      publish_mode   TEXT NOT NULL CHECK (publish_mode IN ('pull-request', 'direct')),
      auto_publish   BOOLEAN NOT NULL DEFAULT false,
      token_enc      TEXT NOT NULL,
      token_hint     TEXT NOT NULL,
      paused         BOOLEAN NOT NULL DEFAULT false,
      commit_sha     TEXT,
      base           JSONB,
      retired        JSONB NOT NULL DEFAULT '[]',
      decisions      JSONB NOT NULL DEFAULT '{}',
      requests       JSONB NOT NULL DEFAULT '{}',
      read_commit    TEXT,
      parsed         TEXT,
      import_job     TEXT,
      edits          JSONB,
      stamps         JSONB,
      attempt        JSONB,
      left_alone     JSONB NOT NULL DEFAULT '[]',
      review         JSONB,
      journal        JSONB NOT NULL DEFAULT '[]',
      last_error     JSONB,
      last_sync_at   TIMESTAMPTZ,
      attempts       INTEGER NOT NULL DEFAULT 0,
      next_run_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      claimed_by     TEXT,
      claimed_until  TIMESTAMPTZ,
      generation     BIGINT NOT NULL DEFAULT 0,
      created_by     TEXT NOT NULL,
      created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `)
  // A version had one link at most. Asked first: the ALTER locks the table, at every start.
  const { rows: [single] } = await db.query("SELECT 1 FROM pg_constraint WHERE conname = 'git_links_version_id_key' AND conrelid = 'git_links'::regclass")
  if (single) await db.query('ALTER TABLE git_links DROP CONSTRAINT IF EXISTS git_links_version_id_key')
  const { rows: [later] } = await db.query("SELECT 1 FROM pg_attribute WHERE attrelid = 'git_links'::regclass AND attname = 'left_alone'")
  if (!later) await db.query("ALTER TABLE git_links ADD COLUMN IF NOT EXISTS attempt JSONB, ADD COLUMN IF NOT EXISTS left_alone JSONB NOT NULL DEFAULT '[]'")
  await db.query(`CREATE UNIQUE INDEX IF NOT EXISTS git_links_one_per_workspace
    ON git_links (version_id, lower(workspace), lower(repository), branch, root)`)
  await db.query(`
    CREATE TABLE IF NOT EXISTS git_link_files (
      link_id  TEXT NOT NULL REFERENCES git_links(id) ON DELETE CASCADE,
      path     TEXT NOT NULL,
      content  BYTEA NOT NULL,
      PRIMARY KEY (link_id, path)
    )
  `)
}

type Row = Record<string, unknown>
const settingsOf = (row: Row): GitLinkSettings => ({
  workspace: row.workspace as string, repository: row.repository as string, branch: row.branch as string, root: row.root as string,
  firstLink: row.first_link as FirstLink, publishMode: row.publish_mode as PublishMode, autoPublish: row.auto_publish as boolean,
})
const BY_VERSION = 'version_id = $1 AND landscape_id = $2'
const BY_LINK = `${BY_VERSION} AND id = $3`
/** Names of Bitbucket have no case. */
const SAME_REPOSITORY = (workspace: string, repository: string) => `lower(workspace) = lower(${workspace}) AND lower(repository) = lower(${repository})`
const byVersion = ({ versionId, landscapeId }: WorkspaceKey) => [versionId, landscapeId]

// ---------------------------------------------------------------------------
// The routes' statements
// ---------------------------------------------------------------------------

/** In the order in which they were made. */
export async function listGitLinks(db: Queryable, key: WorkspaceKey, id: string | null = null): Promise<GitLinkView[]> {
  const { rows } = await db.query<Row>(
    `SELECT id, workspace, repository, branch, root, first_link, publish_mode, auto_publish, token_hint, paused, commit_sha,
            edits, stamps, left_alone, review, journal, last_error, last_sync_at, created_by, requests,
            base IS NOT NULL AS linked, base IS NULL AND import_job IS NOT NULL AS importing,
            coalesce(claimed_until > now(), false) AS running,
            (SELECT count(*)::int FROM jsonb_object_keys(decisions)) AS decided
       FROM git_links WHERE ${BY_VERSION} AND ($3::text IS NULL OR id = $3) ORDER BY created_at, id`, [...byVersion(key), id])
  return rows.map(viewOf)
}

export const getGitLink = async (db: Queryable, key: WorkspaceKey, id: string): Promise<GitLinkView | null> => (await listGitLinks(db, key, id))[0] ?? null

function viewOf(row: Row): GitLinkView {
  const review = row.review as Review | null
  let shown: GitLinkView['review'] = null
  if (review) {
    const { fingerprint: _, outboundHash: __, ...rest } = review
    shown = rest
  }
  return {
    ...settingsOf(row), url: repositoryUrl(settingsOf(row)), id: row.id as string, tokenHint: row.token_hint as string, paused: row.paused as boolean,
    running: row.running as boolean, importing: row.importing as boolean, linked: row.linked as boolean, commit: row.commit_sha as string | null,
    edits: row.edits as Publication | null, stamps: row.stamps as Publication | null,
    leftAlone: (row.left_alone as LeftAlone[]).filter(({ merged }) => !merged).map(({ id, url }) => ({ id, url })), review: shown, journal: row.journal as JournalEntry[],
    error: row.last_error as GitLinkView['error'], lastSyncAt: row.last_sync_at ? new Date(row.last_sync_at as Date).toISOString() : null,
    createdBy: row.created_by as string, requested: Object.keys(row.requests as Requests) as Array<keyof Requests>, decided: row.decided as number,
  }
}

/** One link per workspace DSL, in the order of `roots`. Gives the new ones: those that the version already follows stay as they are. */
export async function createGitLinks(
  db: Queryable, input: Omit<GitLinkSettings, 'root'> & { roots: readonly string[]; key: WorkspaceKey; tokenEnc: string; tokenHint: string; createdBy: string },
): Promise<string[]> {
  // Links are listed by `created_at`: a microsecond apart, they keep their order.
  const { rows } = await db.query<{ id: string; root: string }>(
    `INSERT INTO git_links (id, version_id, landscape_id, workspace, repository, branch, root, first_link, publish_mode, auto_publish, token_enc, token_hint, created_by, created_at)
     SELECT made.id, $2, $3, $4, $5, $6, made.root, $7, $8, $9, $10, $11, $12, now() + made.n * interval '1 microsecond'
       FROM unnest($1::text[], $13::text[]) WITH ORDINALITY AS made(id, root, n) ON CONFLICT DO NOTHING RETURNING id, root`,
    [input.roots.map(() => randomUUID()), ...byVersion(input.key), input.workspace, input.repository, input.branch, input.firstLink, input.publishMode, input.autoPublish,
      input.tokenEnc, input.tokenHint, input.createdBy, input.roots])
  return rows.sort((a, b) => input.roots.indexOf(a.root) - input.roots.indexOf(b.root)).map(({ id }) => id)
}

export type LinkSettingsChange = Partial<Pick<GitLinkSettings, 'firstLink' | 'publishMode' | 'autoPublish' | 'workspace' | 'repository'>> & {
  paused?: boolean
  token?: { enc: string; hint: string }
  /** `gitLinkAccess().state`, when the change was allowed for what the link was then. */
  state?: string
}

/** What a repository was checked against. */
const FOLLOWED = 'coalesce(commit_sha, CASE WHEN import_job IS NOT NULL THEN read_commit END)'
const STATE = `md5(ROW(id, ${FOLLOWED}, edits->>'id', stamps->>'id', left_alone)::text)`

/** Ends the run in progress: it must not go on with the former settings. False when there is no such link, or no longer in that `state`. */
export async function changeGitLink(db: Queryable, key: WorkspaceKey, id: string, { token, state, ...change }: LinkSettingsChange): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE git_links SET first_link = coalesce($4, first_link), publish_mode = coalesce($5, publish_mode), auto_publish = coalesce($6, auto_publish),
            paused = coalesce($7, paused), token_enc = coalesce($8, token_enc), token_hint = coalesce($9, token_hint),
            workspace = coalesce($10, workspace), repository = coalesce($11, repository),
            last_error = NULL, attempts = 0, generation = generation + 1, claimed_by = NULL, claimed_until = NULL, next_run_at = now()
      WHERE ${BY_LINK} AND ($12::text IS NULL OR ${STATE} = $12)`,
    [...byVersion(key), id, change.firstLink ?? null, change.publishMode ?? null, change.autoPublish ?? null, change.paused ?? null, token?.enc ?? null, token?.hint ?? null,
      change.workspace ?? null, change.repository ?? null, state ?? null])
  return rowCount === 1
}

/** The same for several links, or for none when one of them is no longer in its `state`. */
export async function changeGitLinks(pool: Pool, key: WorkspaceKey, changes: ReadonlyArray<readonly [id: string, change: LinkSettingsChange]>): Promise<boolean> {
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    await client.query('BEGIN')
    let all = true
    for (const [id, change] of changes) all &&= await changeGitLink(client, key, id, change)
    await client.query(all ? 'COMMIT' : 'ROLLBACK')
    return all
  } catch (error) {
    broken = error instanceof Error ? error : new Error(String(error))
    throw error
  } finally {
    // An error ends the connection, and the transaction with it.
    client.release(broken)
  }
}

/** What it takes to call the repository of a link outside a run. */
export async function gitLinkAccess(db: Queryable, key: WorkspaceKey, id: string): Promise<{
  branch: string
  /** The last commit followed, or that the first import takes. After a rewriting of the history, those that the branch had then do as well. */
  commits: string[]
  tokenEnc: string
  /** Our open pull requests, those left to a colleague included. */
  pulls: Array<Pick<Publication, 'id' | 'branch'>>
  state: string
} | null> {
  const { rows: [row] } = await db.query<Row>(`SELECT branch, ${FOLLOWED} AS followed, last_error, requests, token_enc, edits, stamps, left_alone, ${STATE} AS state FROM git_links WHERE ${BY_LINK}`, [...byVersion(key), id])
  if (!row) return null
  const error = row.last_error as GitLinkView['error']
  const [edits, stamps] = [row.edits, row.stamps] as Array<Publication | null>
  return {
    branch: row.branch as string, tokenEnc: row.token_enc as string, state: row.state as string,
    commits: row.followed === null ? [] : [row.followed as string, (row.requests as Requests).acceptHistory, error?.code === 'history-rewritten' ? error.message : undefined]
      .filter((commit) => commit !== undefined),
    pulls: [...[edits, stamps].filter((publication) => publication !== null).filter(({ state }) => state === 'OPEN'), ...(row.left_alone as LeftAlone[]).filter(({ merged }) => !merged)],
  }
}

/** The links of the version that follow the same repository, this one included: they share its address and its token. */
export async function gitLinksOfRepository(db: Queryable, key: WorkspaceKey, id: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM git_links WHERE ${BY_VERSION} AND (lower(workspace), lower(repository)) = (SELECT lower(workspace), lower(repository) FROM git_links WHERE ${BY_LINK})
      ORDER BY created_at, id`, [...byVersion(key), id])
  return rows.map((row) => row.id)
}

/** The token that the version already uses for a repository. */
export async function repositoryToken(db: Queryable, key: WorkspaceKey, { workspace, repository }: Pick<GitLinkSettings, 'workspace' | 'repository'>): Promise<string | null> {
  const { rows: [row] } = await db.query<{ token_enc: string }>(
    `SELECT token_enc FROM git_links WHERE ${BY_VERSION} AND ${SAME_REPOSITORY('$3', '$4')} ORDER BY created_at DESC LIMIT 1`, [...byVersion(key), workspace, repository])
  return row?.token_enc ?? null
}

export async function deleteGitLink(db: Queryable, key: WorkspaceKey, id: string): Promise<boolean> {
  return (await db.query(`DELETE FROM git_links WHERE ${BY_LINK}`, [...byVersion(key), id])).rowCount === 1
}

export async function askGitLink(
  db: Queryable, key: WorkspaceKey, id: string, { decisions = {}, requests = {} }: { decisions?: Record<string, Decision>; requests?: Requests },
): Promise<boolean> {
  return (await db.query(
    `UPDATE git_links SET decisions = decisions || $4::jsonb, requests = requests || $5::jsonb, attempts = 0, next_run_at = now() WHERE ${BY_LINK}`,
    [...byVersion(key), id, JSON.stringify(decisions), JSON.stringify(requests)])).rowCount === 1
}

// ---------------------------------------------------------------------------
// The queue's statements
// ---------------------------------------------------------------------------

/** The entries of a column, but those that `$n` holds with the same value. */
const without = (column: string, n: number) =>
  `(SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb) FROM jsonb_each(${column}) WHERE ($${n}::jsonb -> key) IS DISTINCT FROM value)`

export function gitLinkPgStore(pool: Pool, cellId: string, leaseMs: number) {
  const fence = 'id = $1 AND generation = $2::bigint AND claimed_by = $3'
  const fenced = ({ id, generation }: GitLink) => [id, generation, cellId]
  const json = (value: unknown) => (value === undefined || value === null ? null : JSON.stringify(value))
  return {
    candidates: async (limit: number): Promise<Array<{ id: string; key: WorkspaceKey }>> => (await pool.query<{ id: string; landscape_id: string; version_id: string }>(
      `SELECT id, landscape_id, version_id FROM git_links
        WHERE NOT paused AND next_run_at <= now() AND (claimed_until IS NULL OR claimed_until < now()) ORDER BY next_run_at, created_at, id LIMIT $1`, [limit],
    )).rows.map((row) => ({ id: row.id, key: { landscapeId: row.landscape_id, versionId: row.version_id } })),

    claim: async (id: string): Promise<GitLink | null> => {
      const { rows: [row] } = await pool.query<Row>(
        `UPDATE git_links SET claimed_by = $2, claimed_until = now() + ($3::bigint * interval '1 millisecond'), generation = generation + 1
          WHERE id = $1 AND NOT paused AND (claimed_until IS NULL OR claimed_until < now())
          RETURNING id, landscape_id, version_id, workspace, repository, branch, root, first_link, publish_mode, auto_publish, token_enc, paused, commit_sha,
                    base, retired, decisions, requests, read_commit, import_job, edits, stamps, attempt, left_alone, review, created_by, generation::text AS generation, attempts`,
        [id, cellId, Math.floor(leaseMs)])
      if (!row) return null
      return {
        ...settingsOf(row), id: row.id as string, key: { landscapeId: row.landscape_id as string, versionId: row.version_id as string },
        tokenEnc: row.token_enc as string, paused: row.paused as boolean, commit: row.commit_sha as string | null, base: row.base as SyncBase | null,
        retired: row.retired as string[], decisions: row.decisions as Record<string, Decision>, requests: row.requests as Requests,
        readCommit: row.read_commit as string | null, importJob: row.import_job as string | null, edits: row.edits as Publication | null,
        stamps: row.stamps as Publication | null, attempt: row.attempt as Attempt | null, leftAlone: row.left_alone as LeftAlone[], review: row.review as Review | null, createdBy: row.created_by as string,
        generation: row.generation as string, attempts: Number(row.attempts),
      }
    },

    renew: async (link: GitLink): Promise<boolean> => (await pool.query(
      `UPDATE git_links SET claimed_until = now() + ($4::bigint * interval '1 millisecond') WHERE ${fence}`, [...fenced(link), Math.floor(leaseMs)])).rowCount === 1,

    holds: async (link: GitLink): Promise<boolean> => (await pool.query(
      `SELECT 1 FROM git_links WHERE ${fence} AND claimed_until > now()`, fenced(link))).rows.length === 1,

    release: async (link: GitLink, { nextRunMs, error, counted, synced }: {
      nextRunMs: number; error?: { code: GitSyncErrorCode; message: string } | null; counted: boolean; synced: boolean
    }): Promise<void> => {
      await pool.query(
        `UPDATE git_links SET claimed_by = NULL, claimed_until = NULL, next_run_at = now() + ($4::bigint * interval '1 millisecond'),
                last_error = CASE WHEN $5 THEN $6::jsonb ELSE last_error END, attempts = CASE WHEN $7 THEN attempts + 1 WHEN $8 THEN 0 ELSE attempts END,
                last_sync_at = CASE WHEN $8 THEN now() ELSE last_sync_at END
          WHERE ${fence}`,
        [...fenced(link), Math.max(0, Math.floor(nextRunMs)), error !== undefined, error ? JSON.stringify({ ...error, message: error.message.slice(0, 2_000) }) : null, counted, synced])
    },

    /** Fenced: false when this run no longer holds the row. */
    save: async (link: GitLink, { used, journal = [], ...update }: LinkUpdate): Promise<boolean> => {
      const given = (field: keyof typeof update) => Object.hasOwn(update, field)
      return (await pool.query(
        `UPDATE git_links SET
           commit_sha = CASE WHEN $4 THEN $5 ELSE commit_sha END, base = CASE WHEN $6 THEN $7::jsonb ELSE base END,
           retired = coalesce($8::jsonb, retired), import_job = CASE WHEN $9 THEN $10 ELSE import_job END,
           edits = CASE WHEN $11 THEN $12::jsonb ELSE edits END, stamps = CASE WHEN $13 THEN $14::jsonb ELSE stamps END,
           attempt = CASE WHEN $19 THEN $20::jsonb ELSE attempt END, left_alone = coalesce($21::jsonb, left_alone),
           review = coalesce($15::jsonb, review), decisions = ${without('decisions', 16)}, requests = ${without('requests', 17)},
           journal = (SELECT coalesce(jsonb_agg(entry ORDER BY at), '[]'::jsonb) FROM (
                        SELECT entry, at FROM jsonb_array_elements(journal || $18::jsonb) WITH ORDINALITY AS entries(entry, at) ORDER BY at DESC LIMIT ${JOURNAL_LENGTH}) AS latest)
         WHERE ${fence}`,
        [...fenced(link), given('commit'), update.commit ?? null, given('base'), json(update.base), json(update.retired), given('importJob'), update.importJob ?? null,
          given('edits'), json(update.edits), given('stamps'), json(update.stamps), json(update.review), JSON.stringify(used?.decisions ?? {}), JSON.stringify(used?.requests ?? {}),
          JSON.stringify(journal), given('attempt'), json(update.attempt), json(update.leftAlone)])).rowCount === 1
    },

    /** The other links of the version. */
    siblings: async ({ id, key }: GitLink): Promise<Sibling[]> => (await pool.query<Sibling>(
      `SELECT l.base IS NOT NULL OR l.import_job IS NOT NULL AS filled, coalesce(CASE WHEN l.base IS NOT NULL
                THEN (SELECT jsonb_object_agg(e.key, CASE WHEN e.value ? 'alias' THEN jsonb_build_object('alias', e.value->'alias') ELSE '{}' END) FROM jsonb_each(l.base) e)
                ELSE (SELECT jsonb_object_agg(i.id, '{}'::jsonb) FROM model_import_jobs j, LATERAL (
                        SELECT value AS id FROM jsonb_each_text(j.known)
                        UNION SELECT value->>'id' FROM jsonb_array_elements(j.plan->'objects')
                        UNION SELECT value->>'id' FROM jsonb_array_elements(j.plan->'connections')) i
                       WHERE j.id = l.import_job AND j.state <> 'failed') END, '{}') AS follows
         FROM git_links l WHERE l.version_id = $1 AND l.landscape_id = $2 AND l.id <> $3 ORDER BY l.created_at, l.id`, [...byVersion(key), id],
    )).rows,

    /** The files of a commit, when another link of the version has read it in the same repository. */
    filesOf: async ({ id, key, workspace, repository }: GitLink, commit: string): Promise<Map<string, Buffer> | undefined> => {
      // One statement: that link may be reading another commit.
      const { rows } = await pool.query<{ path: string; content: Buffer }>(
        `SELECT path, content FROM git_link_files WHERE link_id = (
           SELECT id FROM git_links WHERE ${BY_VERSION} AND id <> $3 AND read_commit = $4 AND ${SAME_REPOSITORY('$5', '$6')} LIMIT 1) ORDER BY path`,
        [...byVersion(key), id, commit, workspace, repository])
      return rows.length > 0 ? new Map(rows.map(({ path, content }) => [path, content])) : undefined
    },

    /** The commit that was last read, whole. */
    readCommit: async (link: GitLink): Promise<{ files: Map<string, Buffer>; parsed: ParsedCommit }> => {
      const { rows } = await pool.query<{ path: string; content: Buffer }>('SELECT path, content FROM git_link_files WHERE link_id = $1 ORDER BY path', [link.id])
      const { rows: [row] } = await pool.query<{ parsed: string }>('SELECT parsed FROM git_links WHERE id = $1', [link.id])
      return { files: new Map(rows.map(({ path, content }) => [path, content])), parsed: JSON.parse(row?.parsed ?? '{}') as ParsedCommit }
    },

    /**
     * Replaces the commit that was last read; without `files`, only what the parser made of it.
     * Fenced, and one transaction: the files and their commit never part.
     */
    saveCommit: async (link: GitLink, commit: string, files: ReadonlyMap<string, Buffer> | null, parsed: ParsedCommit): Promise<boolean> => {
      const client = await pool.connect()
      let broken: Error | undefined
      try {
        await client.query('BEGIN')
        const { rowCount } = await client.query(`UPDATE git_links SET read_commit = $4, parsed = $5 WHERE ${fence}`, [...fenced(link), commit, JSON.stringify(parsed)])
        if (rowCount === 1 && files) {
          await client.query('DELETE FROM git_link_files WHERE link_id = $1', [link.id])
          await client.query('INSERT INTO git_link_files (link_id, path, content) SELECT $1, * FROM unnest($2::text[], $3::bytea[])',
            [link.id, [...files.keys()], [...files.values()]])
        }
        await client.query('COMMIT')
        return rowCount === 1
      } catch (error) {
        broken = error instanceof Error ? error : new Error(String(error))
        throw error
      } finally {
        // An error ends the connection, and the transaction with it.
        client.release(broken)
      }
    },

    /** The rows of an earlier process of this cell. */
    releaseOwnClaims: async (): Promise<number> => (await pool.query(
      'UPDATE git_links SET claimed_by = NULL, claimed_until = NULL WHERE claimed_by = $1', [cellId])).rowCount ?? 0,
  }
}

export type GitLinkStore = ReturnType<typeof gitLinkPgStore>
