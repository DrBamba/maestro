import type { Locator, Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test, expect } from './fixtures'

const exec = promisify(execFile)

/**
 * Whether a session's work is on main, pushed or not, and what happened on it since. Read off git,
 * so a merge made in a terminal shows the same as one made through Maestro's own dialog.
 */

async function createSession(window: Page, name: string, base?: string): Promise<void> {
  await window.click('[aria-label="New session in demo-api"]')
  await window.fill('#session-name', name)
  if (base) await window.selectOption('#session-base', base)
  await window.click('.modal__actions .btn--primary')
  await expect(row(window, name)).toHaveClass(/is-active/, { timeout: 30_000 })
}

async function sessionNamed(window: Page, name: string): Promise<{ branch: string; path: string }> {
  return window.evaluate(async (wanted) => {
    const snapshot = await window.maestro.snapshot()
    const session = snapshot.sessions.find((s) => s.name === wanted)!
    return { branch: session.branch, path: session.worktreePath }
  }, name)
}

function row(window: Page, name: string): Locator {
  return window.locator('.session-row', {
    has: window.locator('.session-row__name', { hasText: name })
  })
}

async function commit(cwd: string, file: string): Promise<void> {
  await writeFile(join(cwd, file), `${file}\n`, 'utf8')
  await exec('git', ['add', '-A'], { cwd })
  await exec('git', ['commit', '-qm', `Add ${file}`], { cwd })
}

/** Titles a session's conversation the way Claude Code does, with a line in its transcript. */
async function titleConversation(profileDir: string, cwd: string, title: string): Promise<void> {
  const projects = join(profileDir, 'claude', 'projects')
  let transcript = ''
  // Claude may still be starting.
  await expect(async () => {
    const dir = (await readdir(projects)).find((name) => name.endsWith(`-${basename(cwd)}`))!
    const [file] = await readdir(join(projects, dir))
    transcript = join(projects, dir, file)
  }).toPass({ timeout: 20_000 })
  await appendFile(
    transcript,
    `${JSON.stringify({ type: 'ai-title', aiTitle: title })}\n`
  )
}

async function transcripts(profileDir: string, cwd: string): Promise<string[]> {
  const projects = join(profileDir, 'claude', 'projects')
  const dir = (await readdir(projects)).find((name) => name.endsWith(`-${basename(cwd)}`))!
  const files = await readdir(join(projects, dir))
  return Promise.all(files.map((file) => readFile(join(projects, dir, file), 'utf8')))
}

/** demo-api with a bare origin beside it, so there is a remote to push main to. */
async function withOrigin(profileDir: string): Promise<string> {
  const repoPath = join(profileDir, 'demo-repos', 'demo-api')
  const remotePath = join(profileDir, 'demo-api-origin.git')
  await exec('git', ['init', '-q', '--bare', remotePath])
  await exec('git', ['remote', 'add', 'origin', remotePath], { cwd: repoPath })
  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: repoPath })
  return repoPath
}

test('a session shows when its work lands on main, is pushed, and moves on', async ({
  window,
  profileDir
}) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'version route')
  const session = await sessionNamed(window, 'version route')
  const mark = row(window, 'version route').locator('.sync')
  const chip = window.locator('.session__header .landing-chip')

  await commit(session.path, 'version.py')
  await expect(mark).toHaveText('1', { timeout: 15_000 })
  await expect(chip).toHaveCount(0)

  // Merged from a terminal, not the dialog: the state is git's, not Maestro's.
  await exec('git', ['merge', '-q', '--ff-only', session.branch], { cwd: repoPath })
  await expect(mark).toHaveClass(/is-local/, { timeout: 15_000 })
  await expect(chip).toHaveText('Merged into main · not pushed')

  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: repoPath })
  await expect(mark).toHaveClass(/is-remote/, { timeout: 15_000 })
  await expect(chip).toHaveText('On origin/main')
  await expect(row(window, 'version route')).toHaveClass(/is-landed/)

  // More work after landing is what is left to merge, so it is counted.
  await commit(session.path, 'changelog.md')
  await writeFile(join(session.path, 'notes.txt'), 'draft\n', 'utf8')
  await expect(chip).toHaveText('On origin/main+1 commit · 1 file since', { timeout: 15_000 })
  await expect(mark.locator('.sync__after')).toHaveText('+1')
  await expect(mark.locator('.sync__after')).not.toHaveClass(/is-pushed/)
  await expect(row(window, 'version route')).not.toHaveClass(/is-landed/)

  // Pushing what came after tells it apart from work that is only local.
  await exec('git', ['push', '-q', 'origin', session.branch], { cwd: session.path })
  await expect(mark.locator('.sync__after')).toHaveClass(/is-pushed/, { timeout: 15_000 })
  await expect(window.locator('.session__header .push-chip')).toHaveText('Pushed · not merged')
})

test('a landing seen while a session is open stays on its row after leaving it', async ({
  window,
  profileDir
}) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'routes cleanup')
  await createSession(window, 'health check')
  const session = await sessionNamed(window, 'health check')
  const mark = row(window, 'health check').locator('.sync')
  await commit(session.path, 'health.py')
  await exec('git', ['merge', '-q', '--ff-only', session.branch], { cwd: repoPath })
  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: repoPath })
  await expect(mark).toHaveClass(/is-remote/, { timeout: 15_000 })

  await row(window, 'routes cleanup').click()
  await expect(row(window, 'routes cleanup')).toHaveClass(/is-active/)
  // Read once, not waited for: the sidebar's own poll would put it right in the end.
  expect(await mark.evaluateAll((marks) => marks.map((el) => el.className))).toEqual([
    expect.stringContaining('is-remote')
  ])
})

test('a session that is not open still shows its landing in the sidebar', async ({
  window,
  profileDir
}) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'health check')
  const first = await sessionNamed(window, 'health check')
  await commit(first.path, 'health.py')
  // A second session takes the header, so the first is only reached by the sidebar's own poll.
  await createSession(window, 'routes cleanup')

  await exec('git', ['merge', '-q', '--ff-only', first.branch], { cwd: repoPath })
  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: repoPath })
  await window.evaluate(() => window.dispatchEvent(new Event('focus')))

  await expect(row(window, 'health check').locator('.sync')).toHaveClass(/is-remote/, {
    timeout: 15_000
  })
  await expect(row(window, 'routes cleanup').locator('.sync')).toHaveCount(0)
})

test('a pushed branch shows it is waiting to be merged', async ({ window, profileDir }) => {
  await withOrigin(profileDir)
  await createSession(window, 'rate limit')
  const session = await sessionNamed(window, 'rate limit')
  const mark = row(window, 'rate limit').locator('.sync')
  const chip = window.locator('.session__header .push-chip')

  await commit(session.path, 'limits.py')
  await expect(mark).toHaveText('1', { timeout: 15_000 })
  await expect(mark).not.toHaveClass(/is-pushed/)
  await expect(chip).toHaveCount(0)

  await exec('git', ['push', '-q', '-u', 'origin', session.branch], { cwd: session.path })
  await expect(mark).toHaveClass(/is-pushed/, { timeout: 15_000 })
  await expect(chip).toHaveText('Pushed · not merged')

  // A commit after the push is still local, and says so.
  await commit(session.path, 'burst.py')
  await expect(chip).toHaveText('1 commit not pushed', { timeout: 15_000 })
  await expect(mark).not.toHaveClass(/is-pushed/)
  await expect(mark).toHaveText('2')
})

test('rebasing onto main is not landing', async ({ window, profileDir }) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'pagination')
  const session = await sessionNamed(window, 'pagination')
  await commit(session.path, 'pages.py')
  await commit(repoPath, 'unrelated.py')
  await exec('git', ['rebase', '-q', 'main'], { cwd: session.path })

  // The branch now has main's commits in it, which are on main without the session's being there.
  await expect(row(window, 'pagination').locator('.sync')).toHaveText('1', { timeout: 15_000 })
  await expect(window.locator('.session__header .landing-chip')).toHaveCount(0)
})

test('a session cut from another counts only its own work, until the other lands', async ({
  window,
  profileDir
}) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'search api')
  const parent = await sessionNamed(window, 'search api')
  await commit(parent.path, 'search.py')
  await commit(parent.path, 'index.py')
  await expect(row(window, 'search api').locator('.sync')).toHaveText('2', { timeout: 15_000 })

  await createSession(window, 'search ui', parent.branch)
  const child = await sessionNamed(window, 'search ui')
  const mark = row(window, 'search ui').locator('.sync')
  // Every open session keeps its view mounted; the active one is the one showing.
  const meta = window.locator('.session__header .session__meta').filter({ visible: true })
  const base = meta.locator('.session__base')

  // The parent's two commits are the parent's: the child starts at nothing, against the parent.
  await expect(base).toHaveText(parent.branch, { timeout: 15_000 })
  await expect(meta).toContainText('↑0 ↓0')
  await expect(meta).toContainText('0 files changed')
  await expect(mark).toHaveCount(0)

  await commit(child.path, 'results.py')
  await expect(mark).toHaveText('1', { timeout: 15_000 })
  await expect(meta).toContainText('↑1 ↓0')
  await expect(meta).toContainText('1 file changed')

  // The parent moving on puts the child behind it, not ahead.
  await commit(parent.path, 'ranking.py')
  await expect(meta).toContainText('↑1 ↓1', { timeout: 15_000 })

  // Once what the child took from the parent is on main, main is its base again — and still only
  // the child's own commit counts.
  await exec('git', ['merge', '-q', '--ff-only', parent.branch], { cwd: repoPath })
  await expect(base).toHaveCount(0, { timeout: 15_000 })
  await expect(mark).toHaveText('1')
  await expect(meta).toContainText('↑1 ↓1')
})

test('a session splits from its own base, or from itself, while its Claude keeps running', async ({
  window,
  profileDir,
  agentLog
}) => {
  await createSession(window, 'export api')
  const parent = await sessionNamed(window, 'export api')
  await commit(parent.path, 'export.py')
  await expect.poll(agentLog, { timeout: 20_000 }).toContain('ARGS: export api')

  const split = window.locator('[aria-label="Split session"]').filter({ visible: true })
  const dialog = window.locator('.modal')
  const chosen = dialog.locator('.seg__opt.is-on')

  await split.click()
  await expect(dialog.locator('.modal__title')).toHaveText('Split “export api”')
  await expect(dialog.locator('.seg__opt')).toHaveText(['main', 'This session'])
  await expect(chosen).toHaveText('main')
  await window.fill('#session-name', 'audit log')
  await dialog.locator('.modal__actions .btn--primary').click()
  await expect(row(window, 'audit log')).toHaveClass(/is-active/, { timeout: 30_000 })
  const sibling = await sessionNamed(window, 'audit log')
  expect(existsSync(join(sibling.path, 'export.py'))).toBe(false)
  // Its conversation comes along as a fork, with what was typed as the next message in it.
  await expect
    .poll(agentLog, { timeout: 20_000 })
    .toMatch(/^ARGS: --resume stub-\d+ --fork-session .*audit log$/m)

  await row(window, 'export api').click()
  await split.click()
  await dialog.locator('.seg__opt', { hasText: 'This session' }).click()
  // Claude titles a session while it works, which renames its branch under an open dialog.
  await titleConversation(profileDir, parent.path, 'Export endpoint')
  await expect(dialog.locator('.modal__title')).toHaveText('Split “Export endpoint”', {
    timeout: 30_000
  })
  await expect(chosen).toHaveText('This session')
  await window.fill('#session-name', 'export ui')
  await dialog.locator('.modal__actions .btn--primary').click()
  await expect(row(window, 'export ui')).toHaveClass(/is-active/, { timeout: 30_000 })
  const child = await sessionNamed(window, 'export ui')
  expect(existsSync(join(child.path, 'export.py'))).toBe(true)
  await expect.poll(agentLog, { timeout: 20_000 }).toMatch(/--fork-session .*export ui$/m)
  // The copy leaves the title behind, or the split would take the first session's name.
  const copies = await transcripts(profileDir, child.path)
  expect(copies.some((text) => text.includes('stub turn'))).toBe(true)
  expect(copies.some((text) => text.includes('Export endpoint'))).toBe(false)

  // A split of a split starts from the first session's branch unless told otherwise.
  const meta = window.locator('.session__base').filter({ visible: true })
  await expect(meta).toHaveText('feature/export-endpoint', { timeout: 15_000 })
  await split.click()
  await expect(dialog.locator('.seg__opt')).toHaveText(['Export endpoint', 'This session'])
  await expect(chosen).toHaveText('Export endpoint')
  await window.keyboard.press('Escape')

  // The first session's Claude was started once and never again.
  expect((await agentLog()).match(/^ARGS: .*export api/gm)).toHaveLength(1)
})

test('splitting offers the branch checked out in the session, or says it is gone', async ({
  window,
  profileDir
}) => {
  await createSession(window, 'export api')
  const parent = await sessionNamed(window, 'export api')
  const split = window.locator('[aria-label="Split session"]').filter({ visible: true })
  const dialog = window.locator('.modal')
  const own = dialog.locator('.seg__opt', { hasText: 'This session' })

  // Switched by the agent, so Maestro's record of the branch is out of date.
  await exec('git', ['checkout', '-qb', 'agent-pick'], { cwd: parent.path })
  await commit(parent.path, 'export.py')
  await split.click()
  await own.click()
  await expect(dialog.locator('.modal__note')).toContainText('agent-pick')
  await window.fill('#session-name', 'export ui')
  await dialog.locator('.modal__actions .btn--primary').click()
  await expect(row(window, 'export ui')).toHaveClass(/is-active/, { timeout: 30_000 })
  expect(existsSync(join((await sessionNamed(window, 'export ui')).path, 'export.py'))).toBe(true)

  await row(window, 'export api').click()
  await exec('git', ['checkout', '-q', '--detach'], { cwd: parent.path })
  await exec('git', ['branch', '-D', parent.branch], { cwd: join(profileDir, 'demo-repos', 'demo-api') })
  await split.click()
  await expect(own).toBeDisabled()
  await expect(dialog.locator('.field__hint', { hasText: 'no longer exists' })).toBeVisible()
})

test('a split continues its own conversation after a restart', async ({
  window,
  relaunch,
  agentLog
}) => {
  await createSession(window, 'export api')
  await expect.poll(agentLog, { timeout: 20_000 }).toContain('export api')
  await window.locator('[aria-label="Split session"]').filter({ visible: true }).click()
  await window.locator('.modal__actions .btn--primary').click()
  await expect.poll(agentLog, { timeout: 20_000 }).toMatch(/--fork-session/)
  const name = await window.locator('.session-row.is-active .session-row__name').innerText()

  const again = await relaunch()
  await row(again, name).click()
  await expect.poll(agentLog, { timeout: 20_000 }).toMatch(/^ARGS: --continue/m)
  expect((await agentLog()).match(/--fork-session/g)).toHaveLength(1)
})

/**
 * Forks the way Claude Code does: the carried entries keep their uuids, the opening message follows
 * under a new one, and no title is ever written. Asked for one with `-p`, it answers.
 */
const FORKING_CLAUDE = `#!/bin/sh
if [ "$1" = "-p" ]; then
  { echo "TITLE ARGS: $*"; cat; } >> "$MAESTRO_E2E_LOG"
  echo "Add audit log"
  exit 0
fi
printf 'ARGS: %s\\n' "$*" >> "$MAESTRO_E2E_LOG"
dir="$CLAUDE_CONFIG_DIR/projects/$(pwd | tr './' '--')"
mkdir -p "$dir"
file="$dir/stub-$$.jsonl"
# Timestamps here are whole seconds, and the fork has to be the newer conversation.
[ "$1" = "--resume" ] && cat "$dir/$2.jsonl" > "$file" && sleep 1.1
say() {
  printf '{"type":"user","uuid":"%s","timestamp":"%s","message":{"content":"%s"}}\\n' \\
    "$$-$(date +%s)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" >> "$file"
}
for last; do :; done
case "$last" in ''|--*) ;; *) say "$last" ;; esac
while IFS= read -r line; do say "$line"; done
`

test.describe('with a Claude that never titles a fork', () => {
  test.use({ stubs: { claude: FORKING_CLAUDE } })

  test('a split is named, with its branch, from the first message of its own', async ({
    window,
    agentLog
  }) => {
    await createSession(window, 'export api')
    await expect.poll(agentLog, { timeout: 20_000 }).toContain('export api')
    const split = window.locator('[aria-label="Split session"]').filter({ visible: true })
    const create = window.locator('.modal__actions .btn--primary')
    const active = window.locator('.session-row.is-active .session-row__name')

    await split.click()
    await window.fill('#session-name', 'now the audit log')
    await create.click()
    await expect(active).toHaveText('Add audit log', { timeout: 30_000 })
    expect((await sessionNamed(window, 'Add audit log')).branch).toBe('feature/add-audit-log')
    const log = await agentLog()
    expect(log).toMatch(/<earlier>\nexport api\n<\/earlier>\n\n<new>\nnow the audit log\n<\/new>/)
    expect(log.match(/^TITLE ARGS/gm)).toHaveLength(1)

    // Nothing said yet, so there is nothing to name it from.
    await row(window, 'export api').click()
    await split.click()
    await create.click()
    await expect.poll(async () => (await agentLog()).match(/--fork-session/g)).toHaveLength(2)
    await window.waitForTimeout(5000)
    expect((await agentLog()).match(/^TITLE ARGS/gm)).toHaveLength(1)

    // A name already on another branch gets a suffix.
    const id = await window.evaluate(async () => {
      const { sessions } = await window.maestro.snapshot()
      return sessions.reduce((a, b) => (a.createdAt > b.createdAt ? a : b)).id
    })
    await window.locator('.xterm').filter({ visible: true }).first().click()
    await window.keyboard.type('log it twice')
    await window.keyboard.press('Enter')
    await expect
      .poll(
        () =>
          window.evaluate(
            async (wanted) =>
              (await window.maestro.snapshot()).sessions.find((s) => s.id === wanted)!.branch,
            id
          ),
        { timeout: 20_000 }
      )
      .toBe('feature/add-audit-log-2')
  })
})

test('merging a session cut from another lands it on that one, not main', async ({
  window,
  profileDir
}) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'export csv')
  const parent = await sessionNamed(window, 'export csv')
  await commit(parent.path, 'export.py')

  await createSession(window, 'export button', parent.branch)
  const child = await sessionNamed(window, 'export button')
  await commit(child.path, 'button.py')
  await expect(row(window, 'export button').locator('.sync')).toHaveText('1', { timeout: 15_000 })

  await window.keyboard.press('ControlOrMeta+k')
  await window.fill('.palette__input', 'Merge into')
  await expect(window.locator('.palette')).toContainText(`Merge into ${parent.branch}`)
  await window.keyboard.press('Enter')
  await expect(window.locator('.modal__title')).toHaveText(`Merge into ${parent.branch}`)
  await window.click(`button:has-text("Rebase onto ${parent.branch}")`)
  await expect(window.locator('.modal__title')).toHaveCount(0, { timeout: 15_000 })

  const log = async (ref: string): Promise<string> =>
    (await exec('git', ['log', '--format=%s', ref], { cwd: repoPath })).stdout
  expect(await log(parent.branch)).toContain('Add button.py')
  expect(await log('main')).not.toContain('Add button.py')
  // The parent's worktree holds its branch, so the landing fast-forwarded the files there too.
  expect(existsSync(join(parent.path, 'button.py'))).toBe(true)
})

test('a session cut before its base was recorded finds it after a restart', async ({
  window,
  profileDir,
  relaunch
}) => {
  await withOrigin(profileDir)
  await createSession(window, 'audit log')
  const parent = await sessionNamed(window, 'audit log')
  await commit(parent.path, 'audit.py')
  await createSession(window, 'audit filters', parent.branch)

  // What a session made by an older Maestro looks like: no base on the record.
  const storeFile = join(profileDir, 'maestro.json')
  const next = await relaunch(async () => {
    const data = JSON.parse(await readFile(storeFile, 'utf8')) as {
      sessions: { name: string; base?: string }[]
    }
    delete data.sessions.find((s) => s.name === 'audit filters')!.base
    await writeFile(storeFile, JSON.stringify(data), 'utf8')
  })

  // Read back from the reflog entry the cut left.
  await expect
    .poll(() =>
      next.evaluate(async () => {
        const snapshot = await window.maestro.snapshot()
        return snapshot.sessions.find((s) => s.name === 'audit filters')?.base
      })
    )
    .toBe(parent.branch)
  await next.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(row(next, 'audit log').locator('.sync')).toHaveText('1', { timeout: 15_000 })
  await expect(row(next, 'audit filters').locator('.sync')).toHaveCount(0)
})

/** Squashes a branch onto main the way `git merge --squash` and GitHub do: one new commit. */
async function squash(repoPath: string, branch: string, message: string): Promise<void> {
  await exec('git', ['merge', '-q', '--squash', branch], { cwd: repoPath })
  await exec('git', ['commit', '-qm', message], { cwd: repoPath })
}

async function refocus(window: Page): Promise<void> {
  await window.evaluate(() => window.dispatchEvent(new Event('focus')))
}

test('a squash merge is a landing, and only later commits count as since', async ({
  window,
  profileDir,
  relaunch
}) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'squashed work')
  const session = await sessionNamed(window, 'squashed work')
  const mark = row(window, 'squashed work').locator('.sync')
  const chip = window.locator('.session__header .landing-chip')
  await commit(session.path, 'one.py')
  await commit(session.path, 'two.py')
  await expect(mark).toHaveText('2', { timeout: 15_000 })

  // Only part of the work on main is not a landing.
  await writeFile(join(repoPath, 'one.py'), 'one.py\n', 'utf8')
  await exec('git', ['add', '-A'], { cwd: repoPath })
  await exec('git', ['commit', '-qm', 'Take one of them'], { cwd: repoPath })
  await refocus(window)
  await window.waitForTimeout(3_000)
  await expect(chip).toHaveCount(0)

  await squash(repoPath, session.branch, 'Squashed work')
  // Main moving on over the same file does not hide the squash behind it.
  await writeFile(join(repoPath, 'two.py'), 'rewritten\n', 'utf8')
  await exec('git', ['commit', '-qam', 'Rewrite two'], { cwd: repoPath })
  await refocus(window)
  await expect(chip).toHaveText('Merged into main · not pushed', { timeout: 15_000 })
  await expect(mark).toHaveClass(/is-local/)

  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: repoPath })
  await expect(chip).toHaveText('On origin/main', { timeout: 15_000 })
  await expect(row(window, 'squashed work')).toHaveClass(/is-landed/)

  await commit(session.path, 'three.py')
  await expect(chip).toHaveText('On origin/main+1 commit since', { timeout: 15_000 })

  // It is on the session's record, so it is there before any search.
  const next = await relaunch()
  await expect(row(next, 'squashed work').locator('.sync__after')).toHaveText('+1', {
    timeout: 15_000
  })

  // Merging the rest replays only the rest: the squashed commits would conflict with main.
  const result = await next.evaluate(async () => {
    const snapshot = await window.maestro.snapshot()
    const id = snapshot.sessions.find((s) => s.name === 'squashed work')!.id
    return window.maestro.git.merge({ sessionId: id, mode: 'rebase', archiveAfter: false })
  })
  expect(result).toEqual({ ok: true, conflicts: [], message: '' })
  const { stdout } = await exec('git', ['log', '-3', '--format=%s', 'main'], { cwd: repoPath })
  expect(stdout.trim().split('\n')).toEqual(['Add three.py', 'Rewrite two', 'Squashed work'])
})

test('a session cut from another follows it onto main when it is squashed', async ({
  window,
  profileDir
}) => {
  const repoPath = await withOrigin(profileDir)
  await createSession(window, 'billing api')
  const parent = await sessionNamed(window, 'billing api')
  await commit(parent.path, 'billing.py')
  await commit(parent.path, 'invoices.py')
  await createSession(window, 'billing ui', parent.branch)
  const child = await sessionNamed(window, 'billing ui')
  await commit(child.path, 'page.py')
  const meta = window.locator('.session__header .session__meta').filter({ visible: true })
  await expect(meta.locator('.session__base')).toHaveText(parent.branch, { timeout: 15_000 })

  await squash(repoPath, parent.branch, 'Billing api')
  await refocus(window)
  await expect(meta.locator('.session__base')).toHaveCount(0, { timeout: 15_000 })
  await expect(meta).toContainText('↑1 ↓1')
  await expect(meta).toContainText('1 file changed')
  await expect(row(window, 'billing ui').locator('.sync')).toHaveText('1')
  await expect(row(window, 'billing api').locator('.sync')).toHaveClass(/is-local/)
})

test.describe('with git calls counted', () => {
  test.use({
    stubs: {
      git: `#!/bin/sh
printf '%s\\n' "$*" >> "$MAESTRO_E2E_LOG.git"
exec /usr/bin/git "$@"
`
    }
  })

  test('main is searched once for a squash, and again only when it moves', async ({
    window,
    profileDir
  }) => {
    const repoPath = join(profileDir, 'demo-repos', 'demo-api')
    const merges = async (): Promise<number> => {
      const log = await readFile(join(profileDir, 'agent-input.log.git'), 'utf8').catch(() => '')
      return log.split('\n').filter((line) => line.startsWith('merge-tree')).length
    }
    await createSession(window, 'searched once')
    const session = await sessionNamed(window, 'searched once')
    await commit(session.path, 'README.md')
    await commit(repoPath, 'unrelated.py')
    await commit(repoPath, 'README.md.bak')
    await refocus(window)
    await window.waitForTimeout(3_000)
    // Neither commit touches a file the branch changed.
    expect(await merges()).toBe(0)

    await writeFile(join(repoPath, 'README.md'), 'something else\n', 'utf8')
    await exec('git', ['commit', '-qam', 'Touch the same file'], { cwd: repoPath })
    await refocus(window)
    await expect.poll(merges, { timeout: 15_000 }).toBe(1)
    for (let i = 0; i < 3; i++) {
      await refocus(window)
      await window.waitForTimeout(1_000)
    }
    expect(await merges()).toBe(1)
  })
})

test.describe('with GitHub', () => {
  // `gh` answers from a file, and ssh runs the remote side here, on a bare repo in the profile.
  test.use({
    stubs: {
      gh: `#!/bin/sh
[ "$1 $2" = "pr list" ] || exit 1
echo call >> "$MAESTRO_E2E_LOG.gh"
cat "$MAESTRO_E2E_LOG.prs" 2>/dev/null || echo '[]'
`,
      ssh: `#!/bin/sh
for last; do :; done
cd "$(dirname "$MAESTRO_E2E_LOG")/github" && eval "$last"
`
    },
    appEnv: { GIT_SSH_COMMAND: 'ssh', GIT_SSH_VARIANT: 'simple' }
  })

  test('a PR squashed with edits is found from its record on GitHub', async ({
    window,
    profileDir
  }) => {
    const repoPath = join(profileDir, 'demo-repos', 'demo-api')
    const bare = join(profileDir, 'github', 'acme', 'demo-api.git')
    await mkdir(bare, { recursive: true })
    await exec('git', ['init', '-q', '--bare', bare])
    await exec('git', ['remote', 'add', 'origin', 'git@github.com:acme/demo-api.git'], {
      cwd: repoPath
    })
    // This process has no stand-in ssh, so the test pushes to the path and records it by hand.
    const push = async (from: string, to: string): Promise<void> => {
      await exec('git', ['push', '-q', bare, `${from}:refs/heads/${to}`], { cwd: repoPath })
    }
    await push('main', 'main')
    await exec('git', ['update-ref', 'refs/remotes/origin/main', 'main'], { cwd: repoPath })

    await createSession(window, 'edited squash')
    const session = await sessionNamed(window, 'edited squash')
    const mark = row(window, 'edited squash').locator('.sync')
    await commit(session.path, 'edited.py')
    await push(session.branch, session.branch)
    await exec('git', ['update-ref', `refs/remotes/origin/${session.branch}`, session.branch], {
      cwd: repoPath
    })
    await refocus(window)
    await expect(mark).toHaveClass(/is-pushed/, { timeout: 15_000 })

    // GitHub's side: the squash is edited on the way in, so no simulated merge can match it.
    const clone = join(profileDir, 'github-clone')
    await exec('git', ['clone', '-q', '-b', 'main', bare, clone])
    await writeFile(join(clone, 'edited.py'), 'reworded in review\n', 'utf8')
    await exec('git', ['add', '-A'], { cwd: clone })
    await exec(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'Edited (#1)'],
      { cwd: clone }
    )
    await exec('git', ['push', '-q', 'origin', 'main'], { cwd: clone })
    const oid = async (cwd: string, ref: string): Promise<string> =>
      (await exec('git', ['rev-parse', ref], { cwd })).stdout.trim()
    const merged = await oid(clone, 'main')
    await writeFile(
      join(profileDir, 'agent-input.log.prs'),
      JSON.stringify([
        {
          headRefName: session.branch,
          headRefOid: await oid(repoPath, session.branch),
          baseRefName: 'main',
          mergeCommit: { oid: merged }
        }
      ]),
      'utf8'
    )
    await exec('git', ['fetch', '-q', bare, 'main:refs/remotes/origin/main'], { cwd: repoPath })
    await refocus(window)
    await expect(mark).toHaveClass(/is-remote/, { timeout: 15_000 })
    await expect(window.locator('.session__header .landing-chip')).toHaveText('On origin/main')

    // Asked when the branch was pushed and when main moved, not on every pass.
    const calls = (await readFile(join(profileDir, 'agent-input.log.gh'), 'utf8')).trim().split('\n')
    expect(calls.length).toBeLessThanOrEqual(3)
  })
})
