import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { BranchSync, Landed, Repo, Session } from '@shared/types'
import * as git from './git'
import { store } from './store'

/**
 * Finds work that reached its base under another hash: `git merge --squash`, and GitHub's "Squash
 * and merge" and "Rebase and merge". `git.ts` sees a merge by finding the branch's own commit on
 * the base, and none of these put it there.
 *
 * Two ways to tell. Merging the branch into a commit that already has its work changes nothing, so
 * the merge is simulated against the base's new commits. And GitHub records which commit it merged,
 * which also covers a squash that was edited or resolved on the way in.
 *
 * Both cost more than a poll should, so they run behind it: one search at a time, only for branches
 * with something unmerged, and only over what moved since the last look. What is found is kept on
 * the session, and that work is never searched for again.
 */

/** Commits on the base one search looks at, newest first. A squash further back is missed. */
const MAX_COMMITS = 200
/** Past this many changed files, the base's commits are not narrowed to the ones touching them. */
const MAX_PATHS = 500
/** How long a repo's merged PRs are taken as read while nothing new has arrived on its origin. */
const GH_EVERY_MS = 5 * 60_000

export interface Candidate {
  session: Session
  repo: Repo
  base: git.Base
  sync: BranchSync
}

type Refs = Map<string, string>

/** For each session, the base commit each of its tips was last searched up to. */
const searched = new Map<string, Map<string, string>>()
/** For each repo, when `gh` was last asked and where origin's default branch was. */
const asked = new Map<string, { at: number; head: string | undefined }>()
let running = false

/** Searches in the background, calling `onFound` for each session whose record changed. */
export async function findLandings(candidates: Candidate[], onFound: () => void): Promise<void> {
  // The next poll brings whatever a search still under way has not seen.
  if (running) return
  running = true
  try {
    const listed = new Set(candidates.map(({ session }) => session.id))
    for (const id of searched.keys()) if (!listed.has(id)) searched.delete(id)

    const onGithub = new Map<string, { repo: Repo; head: string | undefined; list: Candidate[] }>()
    for (const candidate of candidates) {
      const { session, repo } = candidate
      if (!isUnmerged(candidate.sync) && !candidate.base.fork) continue
      const refs = await readRefs(candidate)
      if (await searchBase(candidate, refs)) onFound()
      else if (isPushed(session, candidate, refs)) {
        const group = onGithub.get(repo.id) ?? {
          repo,
          head: refs.get(`refs/remotes/origin/${repo.defaultBranch}`),
          list: []
        }
        group.list.push(candidate)
        onGithub.set(repo.id, group)
      }
    }
    for (const { repo, head, list } of onGithub.values()) {
      if (await askGithub(repo, head, list)) onFound()
    }
  } catch (err) {
    console.error('Looking for squashed merges failed', err)
  } finally {
    running = false
  }
}

function isUnmerged({ ahead, landing }: BranchSync): boolean {
  return landing ? landing.commitsAfter > 0 : ahead > 0
}

/** Every ref a search reads, in one call, since this is all most passes do. */
async function readRefs({ session, repo, base }: Candidate): Promise<Refs> {
  const names = new Set([session.branch, base.branch, repo.defaultBranch])
  const out = await git.gitOrNull(session.worktreePath, [
    'for-each-ref',
    '--format=%(refname) %(objectname) %(upstream)',
    ...[...names].flatMap((name) => [`refs/heads/${name}`, `refs/remotes/origin/${name}`])
  ])
  const refs: Refs = new Map()
  for (const line of out?.split('\n') ?? []) {
    const [name, hash, upstream] = line.split(' ')
    if (!hash) continue
    refs.set(name, hash)
    if (upstream) refs.set(`${name}@{upstream}`, upstream)
  }
  return refs
}

/** Whether GitHub may have a PR for it. The upstream outlives the branch a merge deletes there. */
function isPushed(session: Session, { base }: Candidate, refs: Refs): boolean {
  const remote = `refs/remotes/origin/${session.branch}`
  return (
    refs.has(remote) ||
    refs.get(`refs/heads/${session.branch}@{upstream}`) === remote ||
    (base.fork !== undefined && refs.has(`refs/remotes/origin/${base.branch}`))
  )
}

// ── simulated merges ──────────────────────────────────────────────────────────

async function searchBase(candidate: Candidate, refs: Refs): Promise<boolean> {
  const { session, repo, base, sync } = candidate
  const cwd = session.worktreePath
  const seen = searched.get(session.id) ?? new Map<string, string>()
  const next = new Map<string, string>()
  let found = false

  if (isUnmerged(sync)) {
    // What was pushed as well as the tip: work may have gone on after the push that was merged.
    const tips = new Set(
      [`refs/heads/${session.branch}`, `refs/remotes/origin/${session.branch}`]
        .map((name) => refs.get(name))
        .filter((tip) => tip !== undefined)
    )
    const heads = headsOf(base.branch, refs)
    for (const tip of tips) {
      const landed = await search(cwd, tip, heads, seen, next, async () => {
        if (!(await git.ownTips(cwd, session.branch))) return false
        return !(await isRecorded(cwd, tip, session.landed, heads))
      })
      if (!landed) continue
      store.updateSession(session.id, { landed })
      found = true
      break
    }
  }

  if (base.fork) {
    const heads = headsOf(repo.defaultBranch, refs)
    const baseLanded = await search(cwd, base.fork, heads, seen, next, async () => {
      return !(await isRecorded(cwd, base.fork!, session.baseLanded, heads))
    })
    if (baseLanded) {
      store.updateSession(session.id, { baseLanded })
      found = true
    }
  }

  // Only what this pass used is kept, so a branch's old tips do not pile up.
  searched.set(session.id, next)
  return found
}

/** Origin's copy first: once a squash is there, that is where it landed. */
function headsOf(branch: string, refs: Refs): string[][] {
  return [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]
    .map((name) => [name, refs.get(name) ?? ''])
    .filter(([, head]) => head)
}

/** Whether what is on record still stands and already covers this tip. */
async function isRecorded(
  cwd: string,
  tip: string,
  landed: Landed | undefined,
  heads: string[][]
): Promise<boolean> {
  if (!landed || !(await git.isAncestor(cwd, tip, landed.tip))) return false
  for (const [, head] of heads) if (await git.isAncestor(cwd, landed.commit, head)) return true
  return false
}

async function search(
  cwd: string,
  tip: string,
  heads: string[][],
  seen: Map<string, string>,
  next: Map<string, string>,
  worthwhile: () => Promise<boolean>
): Promise<Landed | null> {
  const stale = heads.filter(([ref, head]) => seen.get(`${tip} ${ref}`) !== head)
  const look = stale.length > 0 && (await worthwhile())
  const done = heads.map(([ref]) => seen.get(`${tip} ${ref}`)).filter((head) => head !== undefined)
  for (const [ref, head] of heads) {
    if (look && !done.includes(head)) {
      const commit = await firstWith(cwd, tip, head, done)
      if (commit) return { tip, commit }
      done.push(head)
    }
    next.set(`${tip} ${ref}`, head)
  }
  return null
}

/** The first commit on the way to `head` that merging `tip` into would leave as it is. */
async function firstWith(
  cwd: string,
  tip: string,
  head: string,
  done: string[]
): Promise<string | null> {
  const fork = (await git.gitOrNull(cwd, ['merge-base', head, tip]))?.trim()
  if (!fork) return null
  const diff = await git.gitOrNull(cwd, ['diff', '--no-renames', '--name-only', '-z', fork, tip])
  const paths = diff?.split('\0').filter(Boolean) ?? []
  // With no net change, every commit there is would count as having it.
  if (paths.length === 0) return null

  // First parents only: a merge's own tree has whatever its side brought in.
  const commits = (skip: string[]): Promise<string | null> =>
    git.gitOrNull(cwd, [
      '--literal-pathspecs',
      'rev-list',
      '--first-parent',
      '--reverse',
      `--max-count=${MAX_COMMITS}`,
      '--format=%T',
      head,
      `^${tip}`,
      ...skip.map((hash) => `^${hash}`),
      '--',
      ...(paths.length <= MAX_PATHS ? paths : [])
    ])
  // A force-push can leave a commit searched before missing altogether.
  const out = (await commits(done)) ?? (await commits([]))
  const lines = out?.split('\n').filter(Boolean) ?? []
  if (lines.length === 0) return null

  return withScratchObjects(cwd, async (env) => {
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const commit = lines[i].replace('commit ', '')
      // Fails on a conflict, which is an answer too: the work is not all there.
      const tree = await git.gitOrNull(cwd, ['merge-tree', '--write-tree', commit, tip], env)
      if (tree?.trim() === lines[i + 1]) return commit
    }
    return null
  })
}

/** Simulated merges write the trees they make. This keeps them out of the user's repo. */
async function withScratchObjects<T>(
  cwd: string,
  run: (env: Record<string, string>) => Promise<T>
): Promise<T | null> {
  const objects = await git.gitOrNull(cwd, [
    'rev-parse',
    '--path-format=absolute',
    '--git-path',
    'objects'
  ])
  if (!objects) return null
  const dir = await mkdtemp(join(tmpdir(), 'maestro-merge-'))
  try {
    const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
    return await run({
      GIT_OBJECT_DIRECTORY: dir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects.trim(), inherited].filter(Boolean).join(delimiter)
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// ── GitHub's own record ───────────────────────────────────────────────────────

interface MergedPr {
  headRefName: string
  headRefOid: string
  baseRefName: string
  mergeCommit: { oid: string } | null
}

/** One call for all of a repo's sessions, when origin moved or the last answer is old. */
async function askGithub(
  repo: Repo,
  head: string | undefined,
  candidates: Candidate[]
): Promise<boolean> {
  const last = asked.get(repo.id)
  if (last && last.head === head && Date.now() - last.at < GH_EVERY_MS) return false
  asked.set(repo.id, { at: Date.now(), head })
  if (!git.parseRemote(await git.remoteUrl(repo.path))) return false

  let prs: MergedPr[]
  try {
    const out = await git.gh(repo.path, [
      'pr',
      'list',
      '--state',
      'merged',
      '--limit',
      '50',
      '--json',
      'headRefName,headRefOid,baseRefName,mergeCommit'
    ])
    prs = JSON.parse(out) as MergedPr[]
  } catch {
    // No `gh`, no login or no network. The simulated merges still stand.
    return false
  }

  let found = false
  for (const { session, base, sync } of candidates) {
    const cwd = session.worktreePath
    if (isUnmerged(sync)) {
      const own = await git.ownTips(cwd, session.branch)
      const pr = prs.find(
        (p) => p.mergeCommit && p.baseRefName === base.branch && own?.tips.has(p.headRefOid)
      )
      if (pr?.mergeCommit) {
        const landed = { tip: pr.headRefOid, commit: pr.mergeCommit.oid }
        const heads = [['', `refs/remotes/origin/${base.branch}`]]
        // On record but not fetched yet is not news either.
        const known =
          session.landed?.commit === landed.commit ||
          (await isRecorded(cwd, landed.tip, session.landed, heads))
        if (!known) {
          store.updateSession(session.id, { landed })
          found = true
        }
      }
    }
    const { fork } = base
    if (fork && session.baseLanded?.tip !== fork) {
      for (const pr of prs) {
        if (!pr.mergeCommit || pr.headRefName !== base.branch) continue
        if (pr.baseRefName !== repo.defaultBranch) continue
        if (!(await git.isAncestor(cwd, fork, pr.headRefOid))) continue
        store.updateSession(session.id, {
          baseLanded: { tip: fork, commit: pr.mergeCommit.oid }
        })
        found = true
        break
      }
    }
  }
  // The merge may be newer than the last fetch, and shows only once its commit is here.
  if (found) await git.fetchRemotes(repo.path)
  return found
}
