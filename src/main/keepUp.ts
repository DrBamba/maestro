import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join, sep } from 'node:path'
import type { KeepUpStatus, Repo, Session } from '@shared/types'
import { isLocal } from '@shared/types'
import {
  agentStates,
  noticeFileFor,
  stateFileFor,
  stateHooks,
  STATE_FILE_ENV
} from './agentState'
import * as git from './git'
import { ptys } from './pty'
import { worktreeRoot } from './sessions'
import { resolveBinary } from './shellEnv'
import { store } from './store'

/**
 * Keeps a session's branch up to date with its base while the work goes on, so there is no big merge
 * waiting at the end of it.
 *
 * The merge is made away from the session's worktree and arrives there as a fast-forward, which is
 * the only moment the session's files change. A merge without conflicts needs only git. One with
 * them goes to an agent in a checkout of its own, which is why the session never sees a conflict.
 *
 * Nothing here pushes: that stays with the session.
 */

const setting = (name: string, fallback: number): number => Number(process.env[name]) || fallback

/** How often each session is looked at. A few quick git calls when nothing has moved. */
const TICK_MS = setting('MAESTRO_KEEP_UP_TICK_MS', 5_000)
const FETCH_MS = setting('MAESTRO_KEEP_UP_FETCH_MS', 2 * 60_000)
/** No file written for this long counts as a pause, even in the middle of Claude's turn. */
const QUIET_MS = setting('MAESTRO_KEEP_UP_QUIET_MS', 60_000)
/** With Claude's turn over, only the user could be editing, and this is enough to tell. */
const QUIET_IDLE_MS = setting('MAESTRO_KEEP_UP_IDLE_MS', 10_000)
/** An agent not heard from by now is stopped at a prompt that runs no hooks, like folder trust. */
const SILENT_MS = setting('MAESTRO_KEEP_UP_SILENT_MS', 20_000)

const FOLDER = '.updates'
/** Files a note to Claude names before it only says there are others. */
const NOTE_FILES = 30
const OTHERS = 'and others'
/** Failures in a row before the user hears of it: one is usually git being busy. */
const FAILURES_SHOWN = 3
const RETRY_MAX_MS = 5 * 60_000

interface Agent {
  /** Its own identity, beside its session's: its terminal and its state file go by it. */
  id: string
  run: string
  repoPath: string
  path: string
  /** The commit it is merging in. */
  source: string
  conflicts: string[]
  startedAt: number
  exited: boolean
}

interface Entry {
  status: KeepUpStatus
  /** The work under way for this session. One thing at a time. */
  pass: Promise<void> | null
  /** Let go: a pass already under way starts and changes nothing more. */
  over: boolean
  agent: Agent | null
  failures: number
  retryAt: number
  /** The user asked for it now, so no pause is waited for. */
  now: boolean
  /** The branch and base tips when there was last nothing to do. */
  settled: string
  /** The last merge tried, by the commits that went into it. */
  tried: { key: string; result: { tree: string } | { conflicts: string[] } } | null
  /** What an overlap was refused over; tried again once it changes. */
  refused: string
  uncommitted: string
  changedAt: number
}

const entries = new Map<string, Entry>()
/** Sessions being let go. A new agent would take the same checkout, so none starts until it is. */
const closing = new Map<string, Promise<void>>()
/** Sessions being archived or deleted. */
const held = new Set<string>()
const fetched = new Map<string, { at: number; ok: boolean; running: boolean }>()
let timer: NodeJS.Timeout | null = null
let running = false
let onStatus: (sessionId: string, status: KeepUpStatus | null) => void = () => {}
let onApplied: () => void = () => {}

const agentId = (sessionId: string): string => `${sessionId}.update`

export function updateSlot(sessionId: string): string {
  return `${sessionId}:update`
}

/** An update's own checkout, which is nobody's session and not on offer as one. */
export function isUpdateWorktree(path: string): boolean {
  return path.includes(`${sep}${FOLDER}${sep}`)
}

function checkoutFor(session: Session, repo: Repo): string {
  return join(worktreeRoot(), repo.name, FOLDER, session.id)
}

/**
 * What a session's status counts from and its Merge and PR target — see `git.resolveBase`.
 *
 * A session that takes origin's commits is ahead of a local base nobody pulled, by commits that are
 * not its own. It is measured against origin's copy instead, unless the local one has more.
 */
export async function baseOf(session: Session, repo: Repo): Promise<git.Base> {
  const follows = session.keepUpdated || session.tookUpdates
  // Nobody has to pull the local default branch for a parent merged on GitHub to count as landed.
  const origin = `origin/${repo.defaultBranch}`
  const ahead = follows && (await git.isAncestor(repo.path, repo.defaultBranch, origin))
  const base = await git.resolveBase(
    session.worktreePath,
    session.branch,
    session.base,
    repo.defaultBranch,
    session.baseLanded,
    ahead ? origin : repo.defaultBranch
  )
  if (!follows) return base
  const remote = `origin/${base.branch}`
  if (base.ref === remote || !(await git.isAncestor(repo.path, base.ref, remote))) return base
  return { ...base, ref: remote }
}

// ── lifecycle ────────────────────────────────────────────────────────────────

export function startKeepUp(handlers: {
  onStatus: (sessionId: string, status: KeepUpStatus | null) => void
  onApplied: () => void
}): void {
  onStatus = handlers.onStatus
  onApplied = handlers.onApplied
  void clearLeftovers().then(() => {
    running = true
    timer = setInterval(tick, TICK_MS)
    timer.unref?.()
    tick()
  })
}

/**
 * An agent left from before main was replaced is started over: which merge it was on went with the
 * old process. Read from disk, so one whose session is gone is found too.
 */
async function clearLeftovers(): Promise<void> {
  for (const repo of store.repos) {
    const folder = join(worktreeRoot(), repo.name, FOLDER)
    for (const id of await readdir(folder).catch(() => [])) {
      // Repos can share a name, and then this is for the other one to clear.
      const session = store.session(id)
      if (session && session.repoId !== repo.id) continue
      ptys.killSession(agentId(id))
      await git.dropWorktree(repo.path, join(folder, id)).catch(() => undefined)
    }
  }
}

export function stopKeepUp(): void {
  running = false
  if (timer) clearInterval(timer)
  timer = null
}

export function keepUpStatuses(): Record<string, KeepUpStatus> {
  return Object.fromEntries([...entries].map(([id, entry]) => [id, entry.status]))
}

export function setKeepUpdated(sessionId: string, on: boolean): void {
  const session = store.session(sessionId)
  if (!session || isLocal(session)) return
  store.updateSession(sessionId, {
    keepUpdated: on || undefined,
    skippedUpdate: undefined,
    resolvedUpdate: undefined
  })
  if (!on) return void letGo(sessionId)
  const last = fetched.get(session.repoId)
  if (last) last.at = 0
  tick()
}

/** Puts the waiting commits in without waiting for a pause, or tries again after a failure. */
export async function updateNow(sessionId: string): Promise<void> {
  const entry = entries.get(sessionId)
  if (!entry) return
  // A pass already under way may be past the point of asking, and would clear these as it ends.
  while (entry.pass) await entry.pass
  entry.now = true
  entry.refused = ''
  entry.retryAt = 0
  await check(sessionId)
}

/** Passes on the commits the base has now. */
export async function skipUpdate(sessionId: string): Promise<void> {
  const entry = entries.get(sessionId)
  if (!entry) return
  await exclusively(entry, async () => {
    const stored = store.session(sessionId)
    const repo = stored && store.repo(stored.repoId)
    if (!stored || !repo || entry.over) return
    const session = await onItsBranch(stored)
    const news = session && (await incoming(session, repo, await baseOf(session, repo)))
    store.updateSession(sessionId, { skippedUpdate: news?.target ?? undefined, resolvedUpdate: undefined })
    await endAgent(entry)
  })
  await check(sessionId)
}

/** Starts a stopped update over. */
export async function retryUpdate(sessionId: string): Promise<void> {
  const entry = entries.get(sessionId)
  if (!entry) return
  await exclusively(entry, () => endAgent(entry))
  await check(sessionId)
}

/** Runs once whatever is under way for a session is through. */
async function exclusively(entry: Entry, work: () => Promise<void>): Promise<void> {
  while (entry.pass) await entry.pass
  // Begun a step later, so nothing the work calls straight away finds the entry free.
  const pass = Promise.resolve().then(work).finally(() => {
    entry.pass = null
  })
  // Whoever waits for it only wants it over; the caller hears how it went.
  entry.pass = pass.catch(() => undefined)
  await pass
}

/** Stops everything done for a session, a pass under way included. */
function letGo(sessionId: string): Promise<void> {
  const entry = entries.get(sessionId)
  if (!entry) return closing.get(sessionId) ?? Promise.resolve()
  entries.delete(sessionId)
  entry.over = true
  onStatus(sessionId, null)
  const closed = exclusively(entry, () => endAgent(entry))
    .catch((err) => console.error('[keep-up] could not clean up:', err))
    .finally(() => closing.delete(sessionId))
  closing.set(sessionId, closed)
  return closed
}

/** Lets a session go for as long as it is being archived or deleted. */
export async function holdKeepUp(sessionId: string): Promise<void> {
  held.add(sessionId)
  await letGo(sessionId)
}

export function releaseKeepUp(sessionId: string): void {
  held.delete(sessionId)
}

/** Whether a session is one to look after right now. */
function wanted(session: Session): boolean {
  return (
    session.keepUpdated === true &&
    !session.archived &&
    !isLocal(session) &&
    !held.has(session.id) &&
    store.repo(session.repoId)?.hidden !== true
  )
}

// ── the loop ─────────────────────────────────────────────────────────────────

function tick(): void {
  if (!running) return
  const sessions = store.sessions.filter(wanted)
  const ids = new Set(sessions.map((s) => s.id))
  for (const id of entries.keys()) if (!ids.has(id)) void letGo(id)
  for (const repoId of new Set(sessions.map((s) => s.repoId))) void refetch(repoId)
  for (const session of sessions) void check(session.id)
}

async function refetch(repoId: string): Promise<void> {
  const repo = store.repo(repoId)
  const last = fetched.get(repoId) ?? { at: 0, ok: true, running: false }
  if (!repo || last.running || Date.now() - last.at < FETCH_MS) return
  fetched.set(repoId, { ...last, running: true })
  const ok = await git.fetchRemotes(repo.path)
  fetched.set(repoId, { at: Date.now(), ok, running: false })
  for (const session of store.sessions) {
    if (session.repoId === repoId && entries.has(session.id)) void check(session.id)
  }
}

function entryFor(sessionId: string): Entry {
  const found = entries.get(sessionId)
  if (found) return found
  const entry: Entry = {
    status: { phase: 'current', base: '', commits: 0 },
    pass: null,
    over: false,
    agent: null,
    failures: 0,
    retryAt: 0,
    now: false,
    settled: '',
    tried: null,
    refused: '',
    uncommitted: '',
    changedAt: Date.now()
  }
  entries.set(sessionId, entry)
  return entry
}

async function check(sessionId: string): Promise<void> {
  if (!running || closing.has(sessionId)) return
  const session = store.session(sessionId)
  const repo = session && store.repo(session.repoId)
  if (!session || !repo || !wanted(session)) return
  const entry = entryFor(sessionId)
  if (entry.pass || Date.now() < entry.retryAt) return
  await exclusively(entry, () => look(session, repo, entry))
}

/** One pass over a session, and what came of it. */
async function look(session: Session, repo: Repo, entry: Entry): Promise<void> {
  let next: KeepUpStatus | null
  try {
    next = await advance(session, repo, entry)
    entry.failures = 0
  } catch (err) {
    // Usually git being busy, or the worktree mid-change, and the next pass sees it settled.
    console.error(`[keep-up] ${session.branch}:`, err)
    if (++entry.failures < FAILURES_SHOWN) return
    entry.retryAt = Date.now() + Math.min(TICK_MS * 2 ** (entry.failures - 1), RETRY_MAX_MS)
    entry.now = false
    const { base, commits } = entry.status
    next = { phase: 'failed', base, commits, error: reason(err) }
  }
  if (!next || entry.over) return
  const last = next.last ?? entry.status.last
  const status: KeepUpStatus = {
    ...next,
    ...(last && { last }),
    ...(fetched.get(repo.id)?.ok === false && { unreachable: true })
  }
  if (JSON.stringify(status) === JSON.stringify(entry.status)) return
  entry.status = status
  onStatus(session.id, status)
}

/** A failure as the user reads it: git's own first line, or what to do about an old git. */
function reason(err: unknown): string {
  const text = (err instanceof git.GitError && err.stderr) || (err as Error).message || String(err)
  if (/usage: git merge-tree|unknown option|not a valid object name --write-tree/i.test(text)) {
    return 'git is too old. Update it to 2.38 or newer.'
  }
  const line = text.split('\n').find((l) => l.trim()) ?? ''
  return line.replace(/^(fatal|error): /, '').slice(0, 200)
}

/**
 * The session on the branch its worktree really has. An agent may have renamed it, and the record
 * still has the old name. Null when that is gone and nothing took its place.
 */
async function onItsBranch(session: Session): Promise<Session | null> {
  const cwd = session.worktreePath
  if (await git.branchExists(cwd, `refs/heads/${session.branch}`)) return session
  const branch = await git.currentBranch(cwd)
  if (!branch || !(await git.branchExists(cwd, `refs/heads/${branch}`))) return null
  return { ...session, branch }
}

/**
 * The base's commits the branch lacks: from origin's copy, the local one, or whichever has more.
 * When each has its own they come one after the other, origin's first.
 */
async function incoming(
  session: Session,
  repo: Repo,
  base: git.Base
): Promise<{ head: string; tips: string; ref: string; target: string | null } | null> {
  const refs = [`refs/remotes/origin/${base.branch}`, `refs/heads/${base.branch}`]
  const [head, ...tips] = await git.resolveCommits(repo.path, [`refs/heads/${session.branch}`, ...refs])
  const found = refs.flatMap((ref, i) => (tips[i] ? [{ ref, target: tips[i] }] : []))
  if (!head || !found.length) return null
  const all = [head, ...tips].join(':')
  const missing: typeof found = []
  for (const tip of found) {
    if (!(await git.isAncestor(repo.path, tip.target, head))) missing.push(tip)
  }
  if (!missing.length) return { head, tips: all, ref: found[0].ref, target: null }
  const [first, second] = missing
  const pick = second && (await git.isAncestor(repo.path, first.target, second.target)) ? second : first
  return { head, tips: all, ...pick }
}

/** One step for one session: what it takes in, waits for or hands to an agent, and what that is. */
async function advance(stored: Session, repo: Repo, entry: Entry): Promise<KeepUpStatus | null> {
  const cwd = stored.worktreePath
  const session = await onItsBranch(stored)
  if (!session) {
    const error = `${stored.branch} no longer exists. Check out a branch in this worktree.`
    return { phase: 'failed', base: entry.status.base, commits: 0, error }
  }
  const base = await baseOf(session, repo)
  const news = await incoming(session, repo, base)
  if (!news) {
    const error = `${base.branch} no longer exists.`
    return { phase: 'failed', base: base.branch, commits: 0, error }
  }

  const { head, ref, target } = news
  const from = ref.replace(/^refs\/(remotes|heads)\//, '')
  if (!target) {
    if (entry.settled !== news.tips) {
      entry.settled = news.tips
      entry.now = false
      remember(session.id, { resolvedUpdate: undefined })
      await endAgent(entry)
    }
    return { phase: 'current', base: base.branch, commits: 0 }
  }

  const commits = await git.commitsBetween(cwd, head, target)
  const say = (rest: Pick<KeepUpStatus, 'phase'> & Partial<KeepUpStatus>): KeepUpStatus => ({
    base: base.branch,
    commits,
    ...rest
  })

  if (entry.agent) {
    const phase = await agentPhase(entry.agent)
    if (phase !== 'finished') {
      return say({ phase, conflicts: entry.agent.conflicts, run: entry.agent.run })
    }
    const [merge] = await git.resolveCommits(entry.agent.path, ['HEAD'])
    remember(session.id, { resolvedUpdate: merge ?? undefined })
    await endAgent(entry)
  }
  const { skippedUpdate, resolvedUpdate } = store.session(session.id) ?? {}
  if (skippedUpdate === target) return say({ phase: 'skipped' })

  // An agent's merge goes in first, even if the base has moved again since it started.
  const resolved = resolvedUpdate && (await git.resolveCommits(cwd, [`${resolvedUpdate}^{commit}`]))[0]
  const source = resolved || target
  const direct = await git.isAncestor(cwd, head, source)
  const key = `${head}:${source}`
  if (!direct && entry.tried?.key !== key) {
    entry.tried = { key, result: await git.mergeTrees(cwd, head, source) }
  }
  const merged = direct ? null : entry.tried!.result
  const message = `Merge ${from} into ${session.branch}`

  if (merged && 'conflicts' in merged) {
    // Work that has all landed has nothing left to keep up, and a squash would only conflict with it.
    const { landing } = await git.branchSync(cwd, session.branch, base, session.landed)
    if (landing && !landing.commitsAfter && !landing.filesAfter) {
      remember(session.id, { skippedUpdate: target })
      return say({ phase: 'skipped' })
    }
    if (entry.over) return null
    // Kept on the entry even if it was let go meanwhile: letting go waits for this, then ends it.
    entry.agent = await startAgent(session, repo, { head, source, message, conflicts: merged.conflicts })
    return say({ phase: 'resolving', conflicts: merged.conflicts, run: entry.agent.run })
  }

  const hold = await holdUp(session, entry, key)
  if (hold) return say({ phase: 'waiting', on: hold })
  if (entry.over) return null

  const next = merged ? await git.commitMerge(cwd, merged.tree, [head, source], message) : source
  const files = await git.incomingFiles(cwd, head, source)
  if ((await git.fastForward(cwd, next)) === 'overlap') {
    entry.refused = `${key}:${entry.uncommitted}`
    entry.now = false
    return say({ phase: 'waiting', on: 'overlap' })
  }

  entry.tried = null
  entry.now = false
  store.updateSession(session.id, { tookUpdates: true, resolvedUpdate: undefined })
  await leaveNote(session.id, from, files)
  onApplied()
  const left = await git.commitsBetween(cwd, next, target)
  return {
    phase: left ? 'waiting' : 'current',
    ...(left && { on: 'pause' as const }),
    base: base.branch,
    commits: left,
    last: { at: Date.now(), commits: commits - left }
  }
}

/** Written to disk only when it says something new, since this runs on every pass. */
function remember(id: string, patch: Pick<Session, 'skippedUpdate' | 'resolvedUpdate'>): void {
  const session = store.session(id)
  const keys = Object.keys(patch) as (keyof typeof patch)[]
  if (session && keys.some((key) => session[key] !== patch[key])) store.updateSession(id, patch)
}

/** Why now is not the moment to change the session's files, or null when it is. */
async function holdUp(
  session: Session,
  entry: Entry,
  key: string
): Promise<'pause' | 'overlap' | 'git' | null> {
  const cwd = session.worktreePath
  if ((await git.currentBranch(cwd)) !== session.branch || (await git.midOperation(cwd))) return 'git'

  const list = await git.uncommitted(cwd)
  const seen = list.join('\0')
  if (seen !== entry.uncommitted) {
    entry.uncommitted = seen
    entry.changedAt = Date.now()
  }
  if (entry.refused === `${key}:${seen}`) return 'overlap'
  if (entry.now) return null

  const settingUp =
    (session.setupState === 'pending' || session.setupState === 'running') && !session.setupBackground
  if (settingUp) return 'pause'

  // Only files git would list count: a build writing its output is not someone editing.
  const written = await Promise.all(
    list.map((line) => stat(join(cwd, line.slice(3))).then((info) => info.mtimeMs, () => 0))
  )
  const last = Math.max(await git.headMovedAt(cwd), ...written)
  const state = agentStates.get(session.id)
  const turnOver = state !== 'working' && state !== 'delegating' && state !== 'attention'
  const quiet = turnOver ? QUIET_IDLE_MS : QUIET_MS
  // A deletion leaves no file to date, so a change in the list itself counts from when it was seen.
  const since = Math.max(last, entry.changedAt)
  return Date.now() - since < quiet ? 'pause' : null
}

/**
 * Tells the session's Claude which files changed under it. Its next tool call or prompt carries the
 * note, so nothing interrupts it.
 */
async function leaveNote(sessionId: string, ref: string, files: string[]): Promise<void> {
  const path = noticeFileFor(sessionId)
  // One still unread is folded in, so a session left alone for weeks is told once and briefly.
  const unread: string[] = await readFile(path, 'utf8').then(
    (text) => (JSON.parse(text) as string).split('\n').slice(1),
    () => []
  )
  const all = [...new Set([...files, ...unread.filter((line) => line !== OTHERS)])]
  const listed = all.slice(0, NOTE_FILES)
  if (all.length > NOTE_FILES || unread.includes(OTHERS)) listed.push(OTHERS)
  const note = [
    `Maestro merged new commits from ${ref} into this branch. Uncommitted changes were kept. ` +
      'These files changed on disk, so earlier reads of them are out of date:',
    ...listed
  ].join('\n')
  // Moved into place whole, since a hook may be reading for one at any moment.
  await writeFile(`${path}.new`, JSON.stringify(note), 'utf8')
  await rename(`${path}.new`, path)
}

/** Drops an unread note, for a conversation that has read no files yet. */
export async function dropNote(sessionId: string): Promise<void> {
  await rm(noticeFileFor(sessionId), { force: true })
}

// ── the agent ────────────────────────────────────────────────────────────────

async function startAgent(
  session: Session,
  repo: Repo,
  merge: { head: string; source: string; message: string; conflicts: string[] }
): Promise<Agent> {
  const id = agentId(session.id)
  const path = checkoutFor(session, repo)
  await git.dropWorktree(repo.path, path)
  await mkdir(join(path, '..'), { recursive: true })
  await git.addDetachedWorktree(repo.path, path, merge.head)
  await git.openMerge(path, merge.source, merge.message)

  const agent: Agent = {
    id,
    run: randomUUID(),
    repoPath: repo.path,
    path,
    source: merge.source,
    conflicts: merge.conflicts,
    startedAt: Date.now(),
    exited: false
  }

  /*
   * Passed as a flag rather than written into the checkout, where the merge commit could pick it up.
   *
   * Nobody is watching this agent, and it reads commits other people wrote. It gets what a merge
   * takes and asks for the rest: `acceptEdits` covers files in its own checkout and no others,
   * whatever mode sessions run in.
   */
  const allow = AGENT_GIT.map((command) => `Bash(git ${command}:*)`)
  const settings = JSON.stringify({
    hooks: stateHooks(),
    permissions: { allow, deny: ['Bash(git push:*)'] }
  })
  const args = ['--settings', settings, '--permission-mode', 'acceptEdits']
  if (session.model) args.push('--model', session.model)
  if (session.effort) args.push('--effort', session.effort)
  args.push(instructions(merge))

  agentStates.forget(id)
  await rm(stateFileFor(id), { force: true })
  ptys.spawn({
    // Its own id, so nothing that looks for the session's Claude finds this one.
    sessionId: id,
    slot: updateSlot(session.id),
    // Not `claude`: quitting while it works loses nothing, and should not be warned about.
    kind: 'script',
    label: 'update',
    cwd: path,
    command: resolveBinary('claude') ?? 'claude',
    args,
    cols: 120,
    rows: 24,
    // No protocol is allowed, so git reaches no remote however a push is spelled. The repo's GitHub
    // token stays out of it too.
    env: { [STATE_FILE_ENV]: stateFileFor(id), GIT_ALLOW_PROTOCOL: 'none' },
    unclaimed: true,
    onExit: () => {
      agent.exited = true
      void check(session.id)
    }
  })
  return agent
}

/** What the agent may run without asking. Not `grep`, whose `-O` starts any program it is given. */
const AGENT_GIT = [
  ...['add', 'commit', 'rm', 'status', 'log', 'show', 'diff', 'blame', 'merge-base', 'ls-files'],
  ...['rev-parse', 'rev-list', 'checkout --ours', 'checkout --theirs']
]

function instructions(merge: { message: string; conflicts: string[] }): string {
  return [
    `A merge is in progress in this checkout ("${merge.message}") and these files conflict:`,
    merge.conflicts.map((path) => `- ${path}`).join('\n'),
    'Resolve them so that both sides keep what they set out to do. Read the log of each side ' +
      '(HEAD and MERGE_HEAD) to see why it changed what it did.',
    'If the two sides want different behaviour and nothing in the code or history settles which ' +
      'should win, ask me with the AskUserQuestion tool: say what each side does in plain words, ' +
      'and put your recommendation first. Resolve everything else without asking.',
    'Then stage the files you resolved and run `git commit --no-edit --no-verify`. Dependencies are ' +
      'not installed here, so hooks and tests cannot run. Stay in this directory, change nothing ' +
      'unrelated, and do not push.',
    'Any other command stops and waits for my approval, so keep to these: ' +
      `${AGENT_GIT.map((command) => `git ${command}`).join(', ')}. ` +
      'Read and search files with the Read, Grep and Glob tools, and run one command at a time.'
  ].join('\n\n')
}

async function agentPhase(agent: Agent): Promise<'resolving' | 'asking' | 'stopped' | 'finished'> {
  const state = agentStates.get(agent.id)
  const working = state === 'working' || state === 'delegating'
  const turnOver = !working && state !== 'attention'
  if ((turnOver || agent.exited) && (await isMerged(agent))) return 'finished'
  if (agent.exited) return 'stopped'
  if (working) return 'resolving'
  if (state === 'idle' && Date.now() - agent.startedAt < SILENT_MS) return 'resolving'
  return 'asking'
}

async function isMerged(agent: Agent): Promise<boolean> {
  if (await git.midOperation(agent.path)) return false
  return git.isAncestor(agent.path, agent.source, 'HEAD')
}

async function endAgent(entry: Entry): Promise<void> {
  const agent = entry.agent
  if (!agent) return
  entry.agent = null
  ptys.killSession(agent.id)
  agentStates.forget(agent.id)
  await git.dropWorktree(agent.repoPath, agent.path)
}

/** An agent asking or finishing is worth a look now, not at the next tick. */
export function noteAgentState(id: string): boolean {
  if (!id.endsWith('.update')) return false
  void check(id.slice(0, -'.update'.length))
  return true
}
