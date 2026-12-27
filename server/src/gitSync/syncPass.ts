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

import { createHash } from 'node:crypto'
import type { Repo } from '@automerge/automerge-repo'
import { decryptSecret } from '../ai/core/crypto.js'
import { findReadyDocument } from '../automergeRepoCompat.js'
import { materializeFullModel } from '../draft/materialize.js'
import { defaultDomainId } from '../import/importQueue.js'
import { enqueueModelImport, getModelImport, type ModelImportJobView } from '../import/jobs.js'
import type { Queryable } from '../readModel/types.js'
import { bitbucket, type GitHost, type RepositoryRef } from './bitbucket.js'
import { GitSyncError, TRANSIENT } from './errors.js'
import type { Attempt, GitLink, GitLinkStore, JournalEntry, LinkUpdate, ParsedCommit, Publication, Requests, Review, Sibling } from './links.js'
import { confirmModel, writeModelChanges } from './modelWriter.js'
import { parseWorkspaces, runSyncInWorker, type Parsed, type RunSync } from './parsing.js'
import { followLeftAlone, followPublication, hashOf, publish, settle, withdraw, type PublishInput } from './publish.js'
import type { AppModel, PassResult, SyncBase, Texts } from './types.js'

/** Each is asked for when the branch moves. */
const LEFT_ALONE_LIMIT = 5

/** The entries that a list of the review keeps. */
export const REVIEW_LIMIT = 200

export interface PassDeps {
  store: GitLinkStore
  db: Queryable
  repo: Repo
  rootUrl: string
  /** Before each write. Throws when this run must stop. */
  checkpoint: () => Promise<void>
  /** The part of `checkpoint` that asks nobody. */
  mayChange: () => void
  nudgeImport: () => void
  now: () => number
  /** The end of a branch, as another link just read it. */
  heads: BranchHeads
  /** Test seams. */
  host?: (ref: RepositoryRef, token: string) => GitHost
  parse?: typeof parseWorkspaces
  sync?: RunSync
}

/** Bitbucket counts the calls by token: the links of one repository ask for the end of their branch once for all. */
export interface BranchHeads {
  /** Undefined when nobody else asked within the last interval. */
  recent: (link: GitLink, token: string) => string | undefined
  learned: (link: GitLink, token: string, head: string) => void
}

/** `again`: something was sent or written, and the next run has news to read. */
export interface PassOutcome { state: 'synced' | 'importing'; again: boolean }

/**
 * More changes than this at once are rarely an edit: a restored snapshot, a script.
 * They wait for someone to publish them. The screen says so (`gitSync.form.autoHint`).
 */
const AUTO_PUBLISH_LIMIT = 20

export class LinkLostError extends Error {
  constructor() {
    super('this run no longer holds the link')
    this.name = 'LinkLostError'
  }
}

/**
 * One run of a link:
 *
 *  1. the commit at the end of the followed branch, and what the official parser reads in it;
 *  2. the first time, into an empty version: an import (`import/importQueue.ts`), then the base from its plan;
 *  3. the comparison of both sides with the base (`src/lib/structurizr/sync/gitSync.ts`);
 *  4. what Git changed goes into the model, durable, and only then into the base: a run that
 *     stops in between finds both sides equal, and goes on;
 *  5. what MapleSpire changed goes to a pull request or to the branch, checked first by the official parser.
 *     It is kept before it can arrive (`Attempt`): a run that hears nothing of it leaves the next one to find out.
 */
export async function syncPass(link: GitLink, deps: PassDeps): Promise<PassOutcome> {
  const { store, repo, rootUrl, checkpoint, now } = deps
  const sync = deps.sync ?? runSyncInWorker
  const token = decryptSecret(link.tokenEnc)
  if (token === null) throw new GitSyncError('token-unreadable', 'the access token cannot be read any more: give it again')
  const host = (deps.host ?? bitbucket)(link, token)
  const root = (await findReadyDocument<{ registrySummaryOnly?: boolean }>(repo, rootUrl)).doc()
  if (root?.registrySummaryOnly) throw new GitSyncError('summary-unsupported', 'a very large workspace (summary mode) cannot follow a Git repository yet')

  const save = async (update: LinkUpdate) => {
    if (!(await store.save(link, update))) throw new LinkLostError()
    const { used: _, journal: __, ...fields } = update
    Object.assign(link, fields)
  }
  const entry = (fields: Omit<JournalEntry, 'at'>): JournalEntry => ({ at: new Date(now()).toISOString(), ...fields })

  // While an import runs, the commit that it imports stays the one of the link.
  const branchHead = async () => {
    const read = await host.branchHead(link.branch)
    deps.heads.learned(link, token, read)
    return read
  }
  const job = link.base === null && link.importJob !== null ? await getModelImport(deps.db, link.key, link.importJob) : undefined
  const again = job?.state === 'failed' && link.requests.retry !== undefined
  const asked = Object.keys(link.requests).length > 0 || Object.keys(link.decisions).length > 0
  // It was told what the model holds: nothing comes or goes until it is written. Bitbucket is not asked either.
  if (await otherImport(link, deps.db)) return { state: 'importing', again: true }
  const siblings = await store.siblings(link)
  // Good for finding that nothing moved, and for nothing else. What was sent is looked for in the branch itself, unless
  // its pull request is open: the branch does not hold it yet, and a run that finds it merged leaves the rest to the next one.
  const unsettled = link.attempt !== null || (link.edits?.state !== 'OPEN' && Object.values(link.base ?? {}).some(({ sent }) => sent))
  const heard = !asked && link.base && !unsettled ? deps.heads.recent(link, token) : undefined
  const early = heard !== undefined && heard === link.review?.commit
  let head = job !== undefined && !again && link.readCommit ? link.readCommit : early ? heard : await branchHead()
  const mustFollow = async () => {
    if (link.commit && head !== link.commit && link.requests.acceptHistory !== head && !(await host.isAncestor(link.commit, head))) throw new GitSyncError('history-rewritten', head)
  }
  await mustFollow()

  if (link.attempt) await settleAttempt(link, link.attempt, { host, head, checkpoint, save, entry })

  // Without an open pull request, what was sent is in `head` or never will be: this comparison is the last that may recognise it.
  const landed = link.edits?.state !== 'OPEN'
  let moved = head !== link.review?.commit
  const follow = async () => ({
    edits: await followPublication(host, link.edits, { into: link.branch, moved: moved || asked, now: now() }),
    stamps: await followPublication(host, link.stamps, { into: link.branch, moved: moved || asked, now: now() }),
  })
  // An automatic publication waits for a second run that finds the same changes.
  const outboundCount = link.review?.totals.outbound ?? 0
  const waiting = link.autoPublish && !link.edits?.foreign && outboundCount > 0 && outboundCount <= AUTO_PUBLISH_LIMIT && link.edits?.changes !== link.review?.outboundHash
  if (link.base && !moved && !asked && !waiting && fingerprintOf(await readAppModel(repo, rootUrl), siblings) === link.review?.fingerprint) {
    const { edits, stamps } = await follow()
    const over = refused(edits) || (landed && Object.values(link.base).some(({ sent }) => sent))
    await save({
      edits: edits.publication, stamps: stamps.publication, journal: [...edits.entries, ...stamps.entries].map(entry),
      ...(over ? { base: withoutSent(link.base) } : {}),
    })
    return { state: 'synced', again: edits.merged === true }
  }
  if (early) {
    head = await branchHead()
    moved = head !== link.review?.commit
    await mustFollow()
  }

  const { files, parsed } = await commitContent(link, head, host, deps)
  if (parsed.unread !== undefined) throw new GitSyncError('dsl-unread', parsed.unread)
  if (parsed.json === undefined) {
    throw new GitSyncError('dsl-refused', `${parsed.line ? `line ${parsed.line}: ` : ''}${parsed.refused ?? 'the parser gave nothing'}`)
  }
  const texts = textFiles(files)
  const commitInput = { files: texts, root: link.root, json: parsed.json, markedJson: parsed.marked }

  let app = await readAppModel(repo, rootUrl)
  if (link.base === null && link.firstLink === 'import') {
    const imported = await importedPlan(link, job ?? null, parsed.json, siblings, (there) => sync('known', { ...commitInput, app: there, others: siblings.map(({ follows }) => follows) }, link.id), deps, save)
    if (!imported) return { state: 'importing', again: true }
    app = await readAppModel(repo, rootUrl)
    const base = await sync('imported', { ...commitInput, ...imported, app }, link.id)
    await confirmModel(deps)
    await save({ base, commit: head, journal: [entry({ kind: 'imported', count: Object.keys(base).length, commit: head })] })
    // What people changed since the import is the business of the comparison below.
  }

  // Those that were merged say what they brought, once, and to a run that has read it for certain.
  const brought = link.leftAlone.filter(({ merged }) => merged)
  if (link.leftAlone.length > brought.length && (moved || asked)) {
    const leftAlone = await followLeftAlone(host, link.leftAlone, link.branch)
    const merged = leftAlone.filter((one) => one.merged && !link.leftAlone.includes(one))
    await save({ leftAlone, journal: merged.map(({ url }) => entry({ kind: 'merged', url })) })
    if (merged.length > 0) return { state: 'synced', again: true }
  }

  const requests: Requests = { ...link.requests }
  const followed = await follow()
  const journal = [...followed.edits.entries, ...followed.stamps.entries].map(entry)
  if (followed.edits.merged) {
    // After `head` was read, maybe. The next run reads a branch that holds it for certain, which `arrived` needs.
    await save({ edits: followed.edits.publication, stamps: followed.stamps.publication, journal, ...(link.requests.acceptHistory === head ? { commit: head } : {}) })
    return { state: 'synced', again: true }
  }
  const fingerprint = fingerprintOf(app, siblings)

  const base: SyncBase = refused(followed.edits) ? withoutSent(link.base ?? {}) : link.base ?? {}
  const held = sentIn(base)
  const arrived = landed && moved
  // A direct commit was there before what it went past. Of two pull requests, the last one opened is taken for the last one merged:
  // it matters only when both hold the same value, which a colleague then had to settle.
  const left = brought.map(({ sent }) => sent), latest = arrived ? held : {}
  const pass = await sync('pass', {
    ...commitInput, base: brought.length > 0 ? withSent(base, together(link.publishMode === 'direct' ? [latest, ...left] : [...left, latest])) : base, app, retired: link.retired, decisions: link.decisions, matchByName: link.base === null && link.firstLink === 'match', arrived: arrived || brought.length > 0,
    defaultDomainId: await defaultDomainId(repo, rootUrl), others: siblings.map(({ follows }) => follows),
  }, link.id)

  const { comparison } = pass
  const written = Object.keys(comparison.objects).length + Object.keys(comparison.connections).length
    + Object.keys(comparison.newObjects).length + Object.keys(comparison.newConnections).length + comparison.remove.length
  await writeModelChanges({ repo, db: deps.db, mayChange: deps.mayChange, rootUrl, workspace: link.key, changes: comparison, isObject: (id) => Object.hasOwn(app.objects, id), app, readModel: () => readAppModel(repo, rootUrl), checkpoint })
  const outboundHash = hashOf(Object.fromEntries(pass.outgoing.written.map(({ id, field, value }) => [`${id} ${field}`, value])))
  if (link.base === null) journal.push(entry({ kind: 'linked', count: pass.followed, commit: head }))
  if (written > 0) journal.push(entry({ kind: 'inbound', count: written, commit: head }))
  // What an open pull request holds is still to come.
  const next = landed ? withoutSent(comparison.base) : brought.length > 0 ? withSent(comparison.base, held) : comparison.base
  const review = reviewOf(pass, app, { commit: head, fingerprint: '', outboundHash })
  const steady = link.review?.outboundHash === outboundHash
  await save({
    commit: head, base: next, retired: comparison.retired, review, edits: followed.edits.publication, stamps: followed.stamps.publication, journal,
    ...(brought.length > 0 ? { leftAlone: link.leftAlone.filter(({ merged }) => !merged) } : {}),
    // `publish` and `stamp` stay asked until they are done, below.
    used: { decisions: link.decisions, requests: { acceptHistory: requests.acceptHistory, retry: requests.retry, check: requests.check } },
  })

  const sent = await send({ link, host, head, files, texts, json: parsed.json, pass, review, requests, steady, outboundHash }, { ...deps, sync, save, entry })
  // Only now: a run that could not send, or withdraw, or that left it for the next one, does it all again.
  if (written === 0) await save({ review: { ...link.review ?? review, fingerprint } })
  return { state: 'synced', again: sent || written > 0 }
}

interface SendInput {
  link: GitLink
  host: GitHost
  head: string
  files: ReadonlyMap<string, Buffer>
  texts: Texts
  json: string
  pass: PassResult
  review: Review
  requests: Requests
  /** The run before found the same changes to send. */
  steady: boolean
  outboundHash: string
}

async function send(
  { link, host, head, files, texts, json, pass, review, requests, steady, outboundHash }: SendInput,
  { parse = parseWorkspaces, sync, save, entry, checkpoint, now }: PassDeps & {
    sync: RunSync; save: (update: LinkUpdate) => Promise<void>; entry: (fields: Omit<JournalEntry, 'at'>) => JournalEntry
  },
): Promise<boolean> {
  /** Why the edited files must not be sent. */
  const wrong = async ({ files: changes, written }: PassResult['outgoing']): Promise<string[]> => {
    let edited: Parsed | undefined
    try {
      [, edited] = await parse(files, link.root, [changes])
    } catch (error) {
      if (error instanceof GitSyncError && error.code === 'dsl-unread') return [error.message]
      throw error
    }
    if (!edited || 'refused' in edited) return [`the official parser refuses the edited DSL: ${edited?.refused ?? 'no answer'}`]
    return sync('verify', { before: json, after: edited.json, written }, link.id)
  }
  const short = link.id.slice(0, 6)
  const common = { host, into: link.branch, commit: head, original: (path: string) => texts[path], now: now(), checkpoint }
  const outbound = Object.keys(pass.outgoing.files).length > 0
  const count = pass.outgoing.written.length
  let sent = false
  const sentNow = sentBy(pass)
  const attemptOf = (more: Pick<Attempt, 'of' | 'sent' | 'changes' | 'asked' | 'count'>): PublishInput['attempt'] => (attempt) => save({ attempt: { ...attempt, ...more } })
  const attemptEdits = attemptOf({ of: 'edits', sent: sentNow, changes: outboundHash, asked: requests.publish, count })

  const declined = link.edits?.state === 'DECLINED' && link.edits.changes === outboundHash
  if (outbound && (requests.publish || (link.autoPublish && steady && count <= AUTO_PUBLISH_LIMIT && !declined && !link.edits?.foreign))) {
    const blocked = await wrong(pass.outgoing)
    if (blocked.length > 0) {
      await save({ review: { ...review, blocked: blocked.slice(0, 20) }, used: { requests: { publish: requests.publish } } })
    } else if (link.publishMode === 'direct') {
      const { files: changed } = pass.outgoing
      await attemptEdits({ kind: 'direct', branch: link.branch, onto: head, base: head, hash: hashOf(changed), paths: Object.keys(changed).sort() })
      await checkpoint()
      const commit = await host.commit({ branch: link.branch, parent: head, message: commitMessage(count), files: changed })
      // A pull request from before the change of mode makes way.
      await settleAttempt(link, link.attempt!, { host, head, commit, checkpoint, save, entry })
      sent = true
    } else {
      const { publication, entries, closed, passed } = await publish({
        ...common, known: link.edits, goPast: link.edits?.foreign, files: pass.outgoing.files, changes: outboundHash, prefix: `maplespire/edits-${short}`, title: commitMessage(count), message: commitMessage(count),
        description: describe(pass, review), attempt: attemptEdits,
      })
      if (closed) {
        await save({ edits: publication })
        return true
      }
      await save({ attempt: null, ...(passed ? goPast(link) : {}), ...(publication.foreign ? {} : { base: withSent(pass.comparison.base, sentNow) }), edits: { ...publication, changes: publication.foreign ? link.edits?.changes : outboundHash }, journal: entries.map((made) => entry({ ...made, count })), used: { requests: { publish: requests.publish } } })
      sent = entries.length > 0
    }
  } else if (!outbound) {
    // Changes that cannot be written any more are still changes: their pull request stays.
    const nothing = pass.comparison.outbound.length === 0
    if (nothing && link.edits?.state === 'OPEN' && !link.edits.foreign) {
      await checkpoint()
      const entries = await withdraw(host, link.edits)
      if (entries?.length === 0) {
        // Merged or refused since the last look: read first.
        await save({ edits: { ...link.edits, checkedAt: 0 } })
        return true
      }
      // Left open, it may still bring what was sent.
      await save(entries ? { base: withoutSent(pass.comparison.base), edits: null, journal: entries.map((made) => entry(made)) } : { edits: { ...link.edits, foreign: true } })
    } else if (nothing && link.edits?.state === 'DECLINED') await save({ edits: null })
    if (requests.publish) await save({ used: { requests: { publish: requests.publish } } })
  }

  // The ids always go through a pull request: they touch every declaration.
  const stamps = Object.keys(pass.stamps.files).length > 0
  if (stamps && (requests.stamp || needsRefresh(link.stamps, pass.stamps.files, head))) {
    const blocked = await wrong(pass.stamps)
    if (blocked.length > 0) {
      await save({ review: { ...review, blocked: blocked.slice(0, 20) }, used: { requests: { stamp: requests.stamp } } })
    } else {
      const { publication, entries, closed } = await publish({
        ...common, known: link.stamps, files: pass.stamps.files, prefix: `maplespire/ids-${short}`,
        title: 'MapleSpire : identifiants', message: `MapleSpire : ${pass.stamps.written.length} identifiants`,
        description: 'Ajoute à chaque élément suivi la propriété `maplespire.id`. Elle permet de renommer ou de déplacer un élément sans perdre son lien avec MapleSpire. Rien d’autre ne change.',
        attempt: attemptOf({ of: 'stamps', sent: {}, asked: requests.stamp, count: pass.stamps.written.length }),
      })
      if (closed) {
        await save({ stamps: publication })
        return true
      }
      await save({
        attempt: null, stamps: publication, used: { requests: { stamp: requests.stamp } },
        journal: entries.map((made) => entry({ ...made, kind: made.kind === 'published' ? 'ids-published' : made.kind, count: pass.stamps.written.length })),
      })
      sent ||= entries.length > 0
    }
  } else if (!stamps && (link.stamps || requests.stamp)) {
    const done = pass.stamped === pass.followed
    if (done && link.stamps?.state === 'OPEN' && !link.stamps.foreign) {
      await checkpoint()
      await withdraw(host, link.stamps)
    }
    await save({ ...(done ? { stamps: null } : {}), used: { requests: { stamp: requests.stamp } } })
  }
  return sent
}

const refused = ({ entries }: Awaited<ReturnType<typeof followPublication>>): boolean => entries.some(({ kind }) => kind === 'declined')
const withoutSent = (base: SyncBase): SyncBase => Object.fromEntries(Object.entries(base).map(([id, { sent: _, ...item }]) => [id, item])) as SyncBase

/** Asks what became of what an earlier run was sending: that tells which item of Git is which, and whether anything of it is still to come. */
async function settleAttempt(
  link: GitLink, attempt: Attempt, { save, entry, ...where }: { host: GitHost; head: string; commit?: string; checkpoint: () => Promise<void>; save: (update: LinkUpdate) => Promise<void>; entry: (fields: Omit<JournalEntry, 'at'>) => JournalEntry },
): Promise<void> {
  const { of, sent, count, asked } = attempt
  const settled = await settle(where.host, attempt, link[of], where)
  if (!settled) return save({ attempt: null })
  const click = of === 'edits' ? 'publish' : 'stamp'
  await save({
    attempt: null, [of]: settled.publication, used: { requests: { [click]: asked } },
    ...(of === 'edits' ? { ...(settled.passed ? goPast(link) : {}), base: withSent(link.base ?? {}, sent) } : {}),
    journal: settled.entries.map((made) => entry({ ...made, count, ...(of === 'stamps' && made.kind === 'published' ? { kind: 'ids-published' } : {}) })),
  })
  // What was changed since waits for another click.
  if (link.requests[click] === asked) delete link.requests[click]
}

/** Remembers the open pull request of a link that another publication takes the place of. */
const goPast = ({ edits, base, leftAlone }: GitLink): Pick<LinkUpdate, 'leftAlone'> =>
  (edits ? { leftAlone: [...leftAlone, { id: edits.id, branch: edits.branch, url: edits.url, sent: sentIn(base ?? {}) }].slice(-LEFT_ALONE_LIMIT) } : {})

const sentIn = (base: SyncBase): Attempt['sent'] => Object.fromEntries(Object.entries(base).flatMap(([id, { sent }]) => (sent ? [[id, sent]] : [])))
/** What several publications brought, the last one last. */
const together = (all: readonly Attempt['sent'][]): Attempt['sent'] => {
  const sent: Attempt['sent'] = {}
  for (const one of all) for (const [id, fields] of Object.entries(one)) sent[id] = { ...sent[id], ...fields }
  return sent
}
const sentBy = ({ outgoing }: PassResult): Attempt['sent'] => {
  const sent: Attempt['sent'] = {}
  for (const { id, field, value } of outgoing.written) sent[id] = { ...sent[id], [field]: value }
  return sent
}
/** The base, with what a publication sent, and nothing that an earlier one did. */
const withSent = (base: SyncBase, sent: Attempt['sent']): SyncBase =>
  Object.fromEntries(Object.entries(withoutSent(base)).map(([id, item]) => [id, Object.hasOwn(sent, id) ? { ...item, sent: sent[id] } : item])) as SyncBase

/** An open pull request with the ids follows the branch, so that it can be merged at any time. */
const needsRefresh = (known: Publication | null, files: Texts, head: string): boolean =>
  known?.state === 'OPEN' && !known.foreign && known.base !== head && known.hash !== hashOf(files)

const FIELD_NAMES: Record<string, string> = { name: 'nom', description: 'description', technology: 'technologie', tags: 'tags', url: 'lien' }
const commitMessage = (count: number) => `MapleSpire : ${count} changement${count > 1 ? 's' : ''}`

/** The text of the pull request: what changes, item by item. */
function describe({ comparison }: PassResult, { labels }: Review): string {
  const line = (text: string) => text.replace(/\s+/g, ' ').replace(/[`<>[\]@]/g, ' ').slice(0, 120)
  const shown = comparison.outbound.slice(0, 50).map(({ id, field, from, to }) => `- **${line(labels[id] ?? id)}** (${FIELD_NAMES[field] ?? field}) : « ${line(from)} » → « ${line(to)} »`)
  const more = comparison.outbound.length - shown.length
  return [`Changements faits dans MapleSpire.`, '', ...shown, ...(more > 0 ? [`- … et ${more} de plus`] : [])].join('\n')
}

/** The files of a commit and what the parser made of them, read once per commit. */
async function commitContent(link: GitLink, head: string, host: GitHost, { store, parse = parseWorkspaces, sync = runSyncInWorker }: PassDeps): Promise<{ files: Map<string, Buffer>; parsed: ParsedCommit }> {
  const known = link.readCommit === null ? undefined : await store.readCommit(link)
  const current = known && link.readCommit === head ? known : undefined
  const { retry } = link.requests
  if (current && Object.keys(current.parsed).length > 0 && !(current.parsed.unread !== undefined && retry)) return current
  const files = current?.files ?? await store.filesOf(link, head) ?? await download(link, head, host, link.requests.acceptHistory === head ? undefined : known?.files)
  // Before the parser: a repository takes hundreds of calls, and a parser that fails must not cost them again.
  if (!current && !(await store.saveCommit(link, head, files, {}))) throw new LinkLostError()
  link.readCommit = head
  const texts = textFiles(files)
  if (!Object.hasOwn(texts, link.root)) throw new GitSyncError('git-not-found', `${link.root} is not a text file of the branch`)

  const marks = await sync('marks', { files: texts, root: link.root }, link.id)
  let parsed: ParsedCommit
  try {
    const [original, marked] = await parse(files, link.root, marks ? [marks] : [])
    if (!original) throw new GitSyncError('parser-unavailable', 'the parser gave no workspace')
    parsed = 'refused' in original ? original : { json: original.json, marked: marked && 'json' in marked ? marked.json : undefined }
  } catch (error) {
    if (!(error instanceof GitSyncError && error.code === 'dsl-unread')) throw error
    // Once may be the machine. Twice is the DSL, which would stop the parser again and again.
    if (link.attempts === 0) throw new GitSyncError('parser-unavailable', error.message)
    parsed = { unread: error.message }
  }
  if (!(await store.saveCommit(link, head, null, parsed))) throw new LinkLostError()
  if (parsed.unread !== undefined && retry && !(await store.save(link, { used: { requests: { retry } } }))) throw new LinkLostError()
  return { files, parsed }
}

/** The files of a commit: only the changed ones are fetched when `known` holds those of `link.readCommit`. */
async function download(link: GitLink, head: string, host: GitHost, known: ReadonlyMap<string, Buffer> | undefined): Promise<Map<string, Buffer>> {
  const listed = await host.list(head)
  const changed = known && link.readCommit
    ? await host.changedPaths(link.readCommit, head).catch((error: unknown) => {
      if (error instanceof GitSyncError && TRANSIENT.has(error.code)) throw error
      return undefined
    })
    : undefined
  const stale = new Set(changed)
  const kept = listed.filter((path) => changed && !stale.has(path) && known!.has(path))
  const fetched = await host.read(head, listed.filter((path) => !kept.includes(path)))
  return new Map([...listed].sort().map((path) => [path, fetched.get(path) ?? known!.get(path)!]))
}

/** The files that are text. The rest reaches the parser only. */
function textFiles(files: ReadonlyMap<string, Buffer>): Texts {
  const texts: Texts = {}
  for (const [path, content] of files) {
    if (content.includes(0)) continue
    try {
      // The byte order mark stays: the file goes back as it came.
      texts[path] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
    } catch { /* not UTF-8: never edited, and an item declared there cannot be linked to its line */ }
  }
  return texts
}

/** Raised when `Review` changes: a review of an earlier server is made again. */
const REVIEW_VERSION = 2
/** Of the model, and of what the other links follow in it. */
const fingerprintOf = (app: AppModel, siblings: readonly Sibling[]): string =>
  createHash('sha256').update(JSON.stringify([REVIEW_VERSION, app, siblings.map(({ follows }) => follows)])).digest('hex')

/** The live model, from its documents: the projected tables lag behind them. */
async function readAppModel(repo: Repo, rootUrl: string): Promise<AppModel> {
  const { objects, connections, tagSnapshots, missing } = await materializeFullModel(repo, rootUrl, undefined, { diagrams: false })
  if (missing.length > 0) throw new Error(`${missing.length} documents of the model cannot be read`)
  return JSON.parse(JSON.stringify({ objects, connections, tagSnapshots })) as AppModel
}

const importRequestId = (link: GitLink): string => `git-${createHash('sha256').update(`${link.id}:${link.requests.retry ?? ''}`).digest('hex').slice(0, 32)}`

/** An import that is not the one of this link is filling the version. */
async function otherImport(link: GitLink, db: PassDeps['db']): Promise<boolean> {
  const { rows } = await db.query(
    "SELECT 1 FROM model_import_jobs WHERE version_id = $1 AND state = 'pending' AND id IS DISTINCT FROM $4 AND NOT (requested_by = $2 AND client_request_id = $3)",
    [link.key.versionId, link.createdBy, importRequestId(link), link.importJob])
  return rows.length > 0
}

/** In the place of the id of an import job, while it is being created. */
const ASKED = 'asked'

/**
 * The plan of the first import once it is applied, and what it found in the model; undefined while it runs.
 * A version that another link fills already holds a model: the import adds what is missing, and the views.
 */
async function importedPlan(
  link: GitLink, job: ModelImportJobView | null, json: string, siblings: readonly Sibling[], pair: (app: AppModel) => Promise<Record<string, string>>,
  { db, repo, rootUrl, nudgeImport }: PassDeps, save: (update: LinkUpdate) => Promise<void>,
): Promise<{ plan: AppModel; known: Record<string, string> } | undefined> {
  if (job?.state === 'applied') {
    const { rows: [row] } = await db.query<{ plan: Record<'objects' | 'connections', Array<{ id: string }>> & { tags: Array<{ tagId: string }> }; known: Record<string, string> | null }>(
      'SELECT plan, known FROM model_import_jobs WHERE id = $1', [job.id])
    const { objects, connections, tags } = row.plan
    const byId = (entities: Array<{ id: string }>) => Object.fromEntries(entities.map((entity) => [entity.id, entity]))
    return { plan: { objects: byId(objects), connections: byId(connections), tagSnapshots: Object.fromEntries(tags.map((tag) => [tag.tagId, tag])) }, known: row.known ?? {} }
  }
  if (job?.state === 'pending') return undefined
  if (job?.state === 'failed' && !link.requests.retry) throw new GitSyncError('import-failed', job.lastError ?? 'the import failed')
  const clientRequestId = importRequestId(link)
  // An earlier run may have got as far as its own import, which wrote the model since. The import of someone else does not count.
  const ours = async () => link.importJob === ASKED && (await db.query(
    'SELECT 1 FROM model_import_jobs WHERE version_id = $1 AND requested_by = $2 AND client_request_id = $3', [link.key.versionId, link.createdBy, clientRequestId])).rows.length > 0
  // Someone may have started one since. Asked before the model is read: what it writes must be found there.
  if (await otherImport(link, db)) return undefined
  const app = await readAppModel(repo, rootUrl)
  const shared = siblings.some(({ filled }) => filled)
  if (!shared && Object.keys(app.objects).length > 0 && !(await ours())) throw new GitSyncError('not-empty', 'this version already holds a model')
  // Pins the commit: a run that stops right after the next statement must find its job again for this commit, not for a later one.
  await save({ importJob: ASKED })
  const created = await enqueueModelImport(db, {
    workspace: link.key, requestedBy: link.createdBy, format: 'structurizr-json', source: json, clientRequestId, known: shared ? await pair(app) : undefined,
  })
  if (created.kind === 'active') throw new GitSyncError('internal', 'another import runs in this version')
  await save({ importJob: created.job.id, used: { requests: { retry: link.requests.retry } } })
  nudgeImport()
  return undefined
}

const DEPLOYMENT: ReadonlySet<string> = new Set(['deploymentNode', 'infrastructureNode', 'containerInstance', 'softwareSystemInstance'])

/** A group comes once per element that it holds: it counts as one. */
export function outsideOf(leftOut: PassResult['git']['leftOut']): Review['outside'] {
  const kinds = new Map<string, Map<string, number>>()
  for (const { what, label } of leftOut) {
    const kind = DEPLOYMENT.has(what) ? 'deployment' : what
    const items = kinds.get(kind) ?? new Map<string, number>()
    kinds.set(kind, items.set(label, (items.get(label) ?? 0) + 1))
  }
  return [...kinds].map(([what, items]) => ({
    what, count: what === 'group' ? items.size : [...items.values()].reduce((sum, count) => sum + count, 0),
    items: [...items].slice(0, REVIEW_LIMIT).map(([label, count]) => ({ label, count })),
  }))
}

function reviewOf({ git, comparison, outgoing, followed, stamped }: PassResult, app: AppModel, rest: Pick<Review, 'commit' | 'fingerprint' | 'outboundHash'>): Review {
  const lists = {
    outbound: comparison.outbound, refused: outgoing.refused, conflicts: comparison.conflicts, gone: comparison.gone, renames: git.renames, problems: git.problems,
    moved: comparison.moved, notEditable: git.notEditable ?? [], removedInApp: comparison.removedInApp, onlyInApp: comparison.onlyInApp,
  }
  const cut = Object.fromEntries(Object.entries(lists).map(([name, list]) => [name, (list as unknown[]).slice(0, REVIEW_LIMIT)])) as typeof lists
  const gone = cut.gone.map((item) => ({ ...item, count: item.others.length, others: item.others.slice(0, REVIEW_LIMIT) }))

  type Named = { name?: string; label?: string; fromId?: string; toId?: string }
  const all = { ...app.objects, ...app.connections } as Record<string, Named>
  const labels: Record<string, string> = {}
  const name = (id: string): string | undefined => {
    const item = all[id]
    if (!item) return comparison.base[id]?.git.name
    return item.fromId === undefined ? item.name : `${all[item.fromId]?.name ?? '?'} → ${all[item.toId ?? '']?.name ?? '?'}`
  }
  for (const id of [
    ...cut.outbound, ...cut.refused, ...cut.conflicts, ...cut.gone, ...cut.gone.flatMap(({ others }) => others.map((other) => ({ id: other }))),
    ...cut.renames.flatMap(({ candidates, parentId }) => [...candidates, parentId].map((other) => ({ id: other }))),
    ...cut.problems, ...cut.moved, ...[...cut.removedInApp, ...cut.onlyInApp].map((other) => ({ id: other })),
  ].map((item) => item.id)) {
    const label = id === undefined ? undefined : name(id)
    if (id !== undefined && label) labels[id] = label
  }
  return {
    ...rest, ...cut, gone, followed, stamped, labels, outside: outsideOf(git.leftOut),
    totals: Object.fromEntries(Object.entries(lists).map(([key, list]) => [key, list.length])),
  }
}
