import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import type { AccountGuess, CloneProgress, GithubAccounts } from '@shared/types'

const exec = promisify(execFile)

/**
 * Which GitHub account a repo works as, for someone logged into several with `gh auth login`.
 *
 * Kept in the repo's **local** git config, beside the per-repo `user.email` it pairs with, rather
 * than in a committed `.maestro/` file: the account is the person's, not the repo's, and a teammate
 * who cloned a committed `DrBamba` would be handed someone else's login. Local config is shared by
 * every worktree of the repo, so one setting covers sessions that already exist.
 *
 * Two things follow the setting:
 *  - `git` itself, through a credential helper written into the same local config. That reaches
 *    every push and fetch — Maestro's, an agent's, or one typed in a terminal outside Maestro.
 *  - `gh`, which reads no git config, through `GH_TOKEN` in the environment of Maestro's own `gh`
 *    calls and of every agent and terminal it starts in the repo.
 */
export const ACCOUNT_KEY = 'maestro.githubAccount'
const HELPER_KEY = 'credential.https://github.com.helper'
/** Matches the helpers this module writes, and nothing a person set up by hand. */
const OURS = '^$|gh auth token --hostname github.com --user'

/** GitHub logins are alphanumerics and single hyphens — checked because one goes into a shell line. */
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/

/**
 * Answers `get` with the account's token from gh's keyring, and ignores `store`/`erase` — gh owns
 * the token, so there is nothing for git to save or forget. Looked up per request rather than
 * copied in, so the config never holds a secret and a re-login is picked up at once.
 */
function helperFor(login: string): string {
  return (
    `!f() { test "$1" = get || return 0; ` +
    `printf 'username=%s\\npassword=%s\\n' ${login} ` +
    `"$(gh auth token --hostname github.com --user ${login})"; }; f`
  )
}

async function gitConfig(cwd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await exec('git', ['config', ...args], { cwd })
    return stdout.trim()
  } catch {
    return null
  }
}

/** The account set for the repo `cwd` belongs to, or null to leave gh's active account in charge. */
export async function repoAccount(cwd: string): Promise<string | null> {
  const value = await gitConfig(cwd, ['--local', '--get', ACCOUNT_KEY])
  return value && LOGIN.test(value) ? value : null
}

/** Logins `gh auth login` has stored for github.com, the active one marked. */
/**
 * The environment for asking gh about its stored logins. A `GH_TOKEN` inherited from a terminal
 * Maestro started — a dev build run from a session, say — makes gh list that token as one more
 * account, marked active, so the same login shows twice and the real active one is hidden.
 */
function storedLoginsEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  return env
}

export async function githubAccounts(): Promise<{ login: string; active: boolean }[] | null> {
  try {
    const { stdout } = await exec('gh', ['auth', 'status', '--hostname', 'github.com', '--json', 'hosts'], {
      env: storedLoginsEnv()
    })
    const data = JSON.parse(stdout) as {
      hosts?: Record<string, { login?: string; active?: boolean; state?: string }[]>
    }
    const accounts = new Map<string, boolean>()
    for (const a of data.hosts?.['github.com'] ?? []) {
      if (!a.login || a.state !== 'success') continue
      accounts.set(a.login, accounts.get(a.login) === true || a.active === true)
    }
    return [...accounts].map(([login, active]) => ({ login, active }))
  } catch {
    return null
  }
}

export async function describeAccounts(cwd: string): Promise<GithubAccounts> {
  const [accounts, current] = await Promise.all([githubAccounts(), repoAccount(cwd)])
  return { accounts, current }
}

/**
 * Sets or clears the repo's account. Only the helpers this module wrote are removed, so a helper
 * someone configured for the repo by hand survives both directions.
 *
 * Clearing writes an empty value rather than removing the key: "gh default" is a choice someone
 * made, and {@link guessRepoAccount} only guesses for a repo where no choice was ever recorded.
 */
export async function setRepoAccount(repoPath: string, login: string | null): Promise<void> {
  if (login !== null && !LOGIN.test(login)) throw new Error(`Not a GitHub login: ${login}`)
  const previous = await repoAccount(repoPath)
  await gitConfig(repoPath, ['--local', '--unset-all', HELPER_KEY, OURS])
  const set = async (args: string[]): Promise<void> => {
    await exec('git', ['config', '--local', ...args], { cwd: repoPath })
  }
  await set([ACCOUNT_KEY, login ?? ''])
  await setCommitIdentity(repoPath, login, previous)
  if (login === null) return
  // The empty entry resets the helper list, so the keychain's saved login never answers first.
  await set(['--add', HELPER_KEY, ''])
  await set(['--add', HELPER_KEY, helperFor(login)])
}

/** The address GitHub links to an account without exposing a real one. */
function noreplyEmail(id: number, login: string): string {
  return `${id}+${login}@users.noreply.github.com`
}

/**
 * Commits follow the account too: local `user.name` and `user.email` become its profile name and
 * noreply address, so a commit is linked to the account that pushes it. Best-effort — offline, the
 * identity stays as it was rather than failing the account change.
 *
 * Going back to "gh default" removes the identity only when it is the previous account's noreply
 * address, so an identity someone set by hand is never taken away.
 */
async function setCommitIdentity(repoPath: string, login: string | null, previous: string | null): Promise<void> {
  if (login === null) {
    const email = await gitConfig(repoPath, ['--local', '--get', 'user.email'])
    if (previous && email && new RegExp(`^\\d+\\+${previous}@users\\.noreply\\.github\\.com$`, 'i').test(email)) {
      await gitConfig(repoPath, ['--local', '--unset-all', 'user.email'])
      await gitConfig(repoPath, ['--local', '--unset-all', 'user.name'])
    }
    return
  }
  const token = await tokenFor(login)
  if (!token) return
  try {
    const { stdout } = await exec('gh', ['api', 'user'], {
      env: { ...process.env, GH_TOKEN: token },
      timeout: 10_000
    })
    const user = JSON.parse(stdout) as { id?: number; login?: string; name?: string | null }
    if (typeof user.id !== 'number') return
    await exec('git', ['config', '--local', 'user.name', user.name || login], { cwd: repoPath })
    await exec('git', ['config', '--local', 'user.email', noreplyEmail(user.id, user.login ?? login)], {
      cwd: repoPath
    })
  } catch {
    // Keep whatever identity the repo had.
  }
}

/**
 * `GH_TOKEN` for the repo's account, or nothing when none is set or gh no longer has it — in
 * which case gh's active account applies, exactly as before the setting existed. Read fresh each
 * time, so a re-login is picked up without a restart.
 */
export async function githubEnv(cwd: string): Promise<Record<string, string>> {
  const login = await repoAccount(cwd)
  if (!login) return {}
  const token = await tokenFor(login)
  return token ? { GH_TOKEN: token } : {}
}

export async function tokenFor(login: string): Promise<string | null> {
  try {
    const { stdout } = await exec('gh', ['auth', 'token', '--hostname', 'github.com', '--user', login], {
      env: storedLoginsEnv()
    })
    return stdout.trim() || null
  } catch {
    return null
  }
}

/**
 * `owner/name` of every repo the account can reach (its own, collaborations and its orgs'), most
 * recently pushed first. Null `login` asks as gh's active account; null back means gh failed.
 */
export async function githubRepos(login: string | null): Promise<string[] | null> {
  if (login !== null && !LOGIN.test(login)) return null
  const env = storedLoginsEnv()
  if (login) {
    const token = await tokenFor(login)
    if (!token) return null
    env.GH_TOKEN = token
  }
  try {
    const { stdout } = await exec(
      'gh',
      [
        'api',
        '--paginate',
        'user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member',
        '--jq',
        '.[].full_name'
      ],
      { env, timeout: 30_000, maxBuffer: 16 * 1024 * 1024 }
    )
    return stdout.split('\n').filter(Boolean)
  } catch {
    return null
  }
}

/** `owner` and `name` of a github.com remote, over https or ssh; null for anything else. */
export function githubRepoOf(url: string): { owner: string; name: string } | null {
  const match = url
    .trim()
    .match(
      /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/
    )
  return match ? { owner: match[1], name: match[2] } : null
}

/** Whether GitHub says `login` may push to the repo. Any failure — offline, no access — is a no. */
async function canPush(login: string, repo: { owner: string; name: string }): Promise<boolean> {
  const token = await tokenFor(login)
  if (!token) return false
  try {
    const { stdout } = await exec(
      'gh',
      ['api', `repos/${repo.owner}/${repo.name}`, '--jq', '.permissions.push'],
      { env: { ...process.env, GH_TOKEN: token }, timeout: 10_000 }
    )
    return stdout.trim() === 'true'
  } catch {
    return false
  }
}

/**
 * The account a repo cloned outside Maestro most likely belongs to, for a repo where nobody has
 * picked one — not even "gh default". Git records nothing about who cloned, so it is read off
 * GitHub instead: the one logged-in account that can push, or of several, the repo's owner.
 *
 * Null means there is nothing to decide: a choice is already recorded, the remote is not on
 * GitHub, or there are fewer than two accounts to choose between.
 */
export async function guessRepoAccount(cwd: string): Promise<AccountGuess | null> {
  if ((await gitConfig(cwd, ['--local', '--get', ACCOUNT_KEY])) !== null) return null
  let url = ''
  try {
    url = (await exec('git', ['remote', 'get-url', 'origin'], { cwd })).stdout
  } catch {
    return null
  }
  const repo = githubRepoOf(url)
  if (!repo) return null
  const logins = (await githubAccounts())?.map((a) => a.login) ?? []
  if (logins.length === 0) return null

  const pushes = await Promise.all(logins.map((login) => canPush(login, repo)))
  const pushers = logins.filter((_, i) => pushes[i])
  if (pushers.length === 1) return { login: pushers[0] }
  const owner = pushers.find((l) => l.toLowerCase() === repo.owner.toLowerCase())
  if (owner) return { login: owner }
  if (logins.length < 2) return null
  return pushers.length > 1 ? { choose: pushers, why: 'several' } : { choose: logins, why: 'none' }
}

/** Paths already guessed for this run, so a repo nobody can settle is not asked about per session. */
const guessed = new Set<string>()

/**
 * Records the guessed account when it is certain, once per repo per run. Returns what is left to
 * ask, for the caller that can ask.
 */
export async function adoptGuessedAccount(cwd: string): Promise<AccountGuess | null> {
  if (guessed.has(cwd)) return null
  guessed.add(cwd)
  const guess = await guessRepoAccount(cwd)
  if (guess && 'login' in guess) await setRepoAccount(cwd, guess.login)
  return guess
}

/**
 * The URL `git clone` gets: `owner/name` means GitHub, anything else is passed through as typed —
 * a URL, an ssh address or a local path.
 */
export function cloneUrl(source: string): string {
  const typed = source.trim()
  const short = typed.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/)
  return short ? `https://github.com/${short[1]}/${short[2]}.git` : typed
}

/** The folder name `git clone` would pick for a source. */
export function cloneName(source: string): string {
  return cloneUrl(source)
    .replace(/[/:]+$/, '')
    .split(/[/:]/)
    .pop()!
    .replace(/\.git$/, '')
}

const PHASES: Record<string, CloneProgress['phase']> = {
  'Receiving objects': 'Downloading',
  'Resolving deltas': 'Unpacking',
  'Updating files': 'Checking out'
}

/** Reads one `git clone --progress` line, e.g. `Receiving objects:  45% (450/1000)`. */
export function parseCloneProgress(line: string): CloneProgress | null {
  const m = line.match(/^(Receiving objects|Resolving deltas|Updating files):\s+(\d+)%/)
  return m ? { phase: PHASES[m[1]], percent: Number(m[2]) } : null
}

/**
 * Clones as `login`, through the same per-request helper the repo keeps afterwards, so a private
 * repo is fetched with that account's token instead of whatever the keychain answers first.
 *
 * `--progress` makes git report phases even without a terminal; those lines go to `onProgress`
 * and are kept out of the stderr a failure carries, which callers mine for `fatal:` lines.
 */
export function cloneAs(
  source: string,
  dest: string,
  login: string | null,
  onProgress?: (progress: CloneProgress) => void
): Promise<void> {
  if (login !== null && !LOGIN.test(login)) return Promise.reject(new Error(`Not a GitHub login: ${login}`))
  const helper = login ? ['-c', `${HELPER_KEY}=`, '-c', `${HELPER_KEY}=${helperFor(login)}`] : []
  return new Promise((resolve, reject) => {
    const child = spawn('git', [...helper, 'clone', '--progress', '--', cloneUrl(source), dest], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      stdio: ['ignore', 'ignore', 'pipe']
    })
    let stderr = ''
    let pending = ''
    let last = ''
    child.stderr!.on('data', (chunk: Buffer) => {
      // Progress redraws its line with \r; anything else ends in \n.
      const lines = (pending + chunk.toString()).split(/[\r\n]/)
      pending = lines.pop()!
      for (const line of lines) {
        const progress = parseCloneProgress(line)
        if (!progress) {
          if (line.trim() && !/^remote: .*\d+%/.test(line)) stderr += line + '\n'
          continue
        }
        const key = `${progress.phase}${progress.percent}`
        if (key !== last) onProgress?.(progress)
        last = key
      }
    })
    child.on('error', reject)
    child.on('close', (code) => {
      stderr += pending
      if (code === 0) resolve()
      else reject(Object.assign(new Error(`git clone exited with ${code}`), { stderr }))
    })
  })
}

/**
 * Connecting an account from inside Maestro, for someone with none: `gh auth login --web`, which
 * without a terminal prints a one-time code and then polls GitHub until it is entered. The dialog
 * shows the code; {@link waitGithubLogin} settles when gh does.
 *
 * One login at a time — a second press while the first is still polling gets the same code.
 */
let login: {
  child: ChildProcess
  code: Promise<{ code: string } | { error: string }>
  done: Promise<boolean>
  finished: boolean
} | null = null

export function startGithubLogin(): Promise<{ code: string } | { error: string }> {
  if (login && !login.finished) return login.code
  // A token in the environment also makes gh refuse to store a login at all.
  const env = storedLoginsEnv()
  const child = spawn(
    'gh',
    ['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https', '--skip-ssh-key'],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let output = ''
  let settle: (r: { code: string } | { error: string }) => void = () => {}
  const code = new Promise<{ code: string } | { error: string }>((resolve) => (settle = resolve))
  const read = (chunk: Buffer): void => {
    output += chunk.toString()
    const found = output.match(/one-time code: ([A-Z0-9]{4}-[A-Z0-9]{4})/)
    if (found) settle({ code: found[1] })
  }
  child.stdout?.on('data', read)
  child.stderr?.on('data', read)
  const done = new Promise<boolean>((resolve) => {
    child.on('error', (err) => {
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT'
      settle({
        error: missing ? '`gh` is not installed. Run `brew install gh`, then try again.' : err.message
      })
      resolve(false)
    })
    child.on('exit', (status) => {
      const last = output.trim().split('\n').pop()
      settle({ error: last || 'GitHub login stopped. Try again.' })
      resolve(status === 0)
    })
  })
  // Kept after it ends, so a wait that arrives after a quick exit still gets the result.
  const entry = { child, code, done, finished: false }
  void done.then(() => (entry.finished = true))
  login = entry
  return code
}

/** True once the account is stored; false when the login failed or was cancelled. */
export function waitGithubLogin(): Promise<boolean> {
  return login?.done ?? Promise.resolve(false)
}

export function cancelGithubLogin(): void {
  if (login && !login.finished) login.child.kill()
}
