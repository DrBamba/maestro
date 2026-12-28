import type { Locator, Page } from '@playwright/test'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'

const exec = promisify(execFile)

/**
 * A session that keeps up with its base: new commits on origin arrive in its worktree at a pause,
 * and one that conflicts goes to an agent that belongs to the session rather than being another.
 */

/** Asks once, then takes the answer it was given as the file's new content and commits. */
const CLAUDE_STUB = `#!/bin/sh
case "$*" in
  *"A merge is in progress"*)
    printf 'working\\n' >> "$MAESTRO_STATE_FILE"
    sleep 1
    git -C . push origin HEAD:refs/heads/leaked >/dev/null 2>&1
    echo "Which one wins?"
    printf 'attention\\n' >> "$MAESTRO_STATE_FILE"
    IFS= read -r answer
    printf 'working\\n' >> "$MAESTRO_STATE_FILE"
    printf '%s\\n' "$answer" > shared.txt
    git add shared.txt
    git commit -q --no-edit --no-verify
    printf 'done\\n' >> "$MAESTRO_STATE_FILE"
    ;;
esac
echo "stub-claude ready"
while IFS= read -r line; do echo "you said: $line"; done
`

test.use({
  stubs: { claude: CLAUDE_STUB },
  appEnv: {
    MAESTRO_KEEP_UP_TICK_MS: '400',
    MAESTRO_KEEP_UP_FETCH_MS: '800',
    MAESTRO_KEEP_UP_QUIET_MS: '4000',
    MAESTRO_KEEP_UP_IDLE_MS: '500'
  }
})

interface Made {
  id: string
  branch: string
  path: string
}

function row(window: Page, name: string): Locator {
  return window.locator('.session-row', {
    has: window.locator('.session-row__name', { hasText: name })
  })
}

const chip = (window: Page): Locator => window.locator('.keep-up__chip:visible')
const dock = (window: Page): Locator => window.locator('.update-dock')

async function createSession(window: Page, name: string, keepUp = true, from?: string): Promise<Made> {
  await window.click('[aria-label="New session in demo-api"]')
  await window.fill('#session-name', name)
  if (from) await window.selectOption('#session-base', from)
  const box = window.locator('.modal [aria-label="Keep up to date"]')
  if ((await box.locator('.is-on').count()) !== Number(keepUp)) await box.click()
  await window.click('.modal__actions .btn--primary')
  await expect(row(window, name)).toHaveClass(/is-active/, { timeout: 30_000 })
  return window.evaluate(async (wanted) => {
    const snapshot = await window.maestro.snapshot()
    const session = snapshot.sessions.find((s) => s.name === wanted)!
    return { id: session.id, branch: session.branch, path: session.worktreePath }
  }, name)
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec('git', args, { cwd })).stdout.trim()
}

async function commit(cwd: string, file: string, body: string): Promise<void> {
  await writeFile(join(cwd, file), `${body}\n`, 'utf8')
  await git(cwd, 'add', file)
  await git(cwd, 'commit', '-qm', `Write ${body} to ${file}`)
}

/** demo-api with an origin, and a colleague who pushes to its main. */
async function withColleague(profileDir: string): Promise<(file: string, body: string) => Promise<void>> {
  const repoPath = join(profileDir, 'demo-repos', 'demo-api')
  const origin = join(profileDir, 'origin.git')
  const colleague = join(profileDir, 'colleague')
  await commit(repoPath, 'shared.txt', 'original')
  await commit(repoPath, 'notes.txt', 'original')
  await exec('git', ['init', '-q', '--bare', '-b', 'main', origin])
  await git(repoPath, 'remote', 'add', 'origin', origin)
  await git(repoPath, 'push', '-q', 'origin', 'main')
  await exec('git', ['clone', '-q', origin, colleague])
  await git(colleague, 'config', 'user.email', 'colleague@example.com')
  await git(colleague, 'config', 'user.name', 'Colleague')
  return async (file, body) => {
    await commit(colleague, file, body)
    await git(colleague, 'push', '-q', 'origin', 'main')
  }
}

async function say(profileDir: string, id: string, word: string): Promise<void> {
  await mkdir(join(profileDir, 'agent-state'), { recursive: true })
  await appendFile(join(profileDir, 'agent-state', `${id}.state`), `${word}\n`, 'utf8')
}

const read = (path: string): Promise<string> => readFile(path, 'utf8').then((t) => t.trim())

test('new commits arrive at a pause, around uncommitted work', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'follows main')
  await expect(chip(window)).toHaveText('Up to date with main', { timeout: 15_000 })

  await commit(session.path, 'mine.txt', 'mine')
  await writeFile(join(session.path, 'notes.txt'), 'half written\n', 'utf8')
  await push('theirs.txt', 'theirs')

  await expect.poll(() => existsSync(join(session.path, 'theirs.txt')), { timeout: 20_000 }).toBe(true)
  expect(await read(join(session.path, 'notes.txt'))).toBe('half written')
  expect(await git(session.path, 'status', '--porcelain', 'notes.txt')).toBe('M notes.txt')

  // Nothing pushed: that is the session's to do.
  expect(await git(join(profileDir, 'origin.git'), 'branch', '--list', session.branch)).toBe('')
  // Local main was never pulled, and origin's commits are still not counted as the session's.
  await expect(row(window, 'follows main').locator('.sync')).toHaveText('2', { timeout: 15_000 })

  await chip(window).click()
  await expect(window.locator('.keep-up__detail')).toHaveText('Merged 1 commit from main, just now.')
  await window.keyboard.press('Escape')
  await expect(window.locator('.keep-up__menu')).toHaveCount(0)

  // A rebase would drop the merge just made, so Merge no longer starts on one.
  await window.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await window.locator('.palette__item, [role="option"], button', { hasText: 'Merge into main' }).first().click()
  await expect(window.locator('.modal .seg__opt.is-on')).toHaveText('Merge commit')
})

test('mid-turn, commits wait until files stop being written', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'busy one')
  await expect(chip(window)).toHaveText('Up to date with main', { timeout: 15_000 })
  await say(profileDir, session.id, 'working')
  await expect(row(window, 'busy one').locator('.dot')).toHaveClass(/is-working/)

  try {
    let n = 0
    const writing = setInterval(
      () => void writeFile(join(session.path, 'draft.txt'), `${n++}\n`, 'utf8'),
      500
    )
    try {
      await push('theirs.txt', 'theirs')
      await expect(chip(window)).toHaveText('1 commit ready', { timeout: 15_000 })
      await window.waitForTimeout(5_000)
      expect(existsSync(join(session.path, 'theirs.txt'))).toBe(false)
    } finally {
      clearInterval(writing)
    }
    // Claude still has the turn: the quiet alone is the pause.
    await expect.poll(() => existsSync(join(session.path, 'theirs.txt')), { timeout: 15_000 }).toBe(true)
    await expect(row(window, 'busy one').locator('.dot')).toHaveClass(/is-working/)

    // And its next tool call tells it, once.
    const settings = JSON.parse(await read(join(session.path, '.claude', 'settings.local.json')))
    const hook: string = settings.hooks.PostToolUse.map(
      (entry: { hooks: { command: string }[] }) => entry.hooks[0].command
    ).find((command: string) => command.includes('.notice'))
    const fire = (payload: string): Promise<string> =>
      new Promise((done) => {
        const sh = spawn('sh', ['-c', hook], {
          env: { ...process.env, MAESTRO_STATE_FILE: join(profileDir, 'agent-state', `${session.id}.state`) }
        })
        let out = ''
        sh.stdout.on('data', (chunk) => (out += chunk))
        sh.on('close', () => done(out))
        sh.stdin.end(payload)
      })
    expect(await fire('{"agent_id":"abc"}')).toBe('')
    const told = JSON.parse(await fire('{"tool_name":"Edit"}')).hookSpecificOutput
    expect(told.hookEventName).toBe('PostToolUse')
    expect(told.additionalContext).toContain('theirs.txt')
    expect(await fire('{"tool_name":"Edit"}')).toBe('')
  } finally {
    await say(profileDir, session.id, 'done')
    await expect(row(window, 'busy one').locator('.dot')).toHaveClass(/is-done/)
  }
})

test('uncommitted changes to an incoming file hold it back', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'overlapping')
  await expect(chip(window)).toHaveText('Up to date with main', { timeout: 15_000 })
  await writeFile(join(session.path, 'notes.txt'), 'original\nand mine\n', 'utf8')
  await push('notes.txt', 'theirs')

  await expect(chip(window)).toHaveText('1 commit ready', { timeout: 15_000 })
  await chip(window).click()
  await expect(window.locator('.keep-up__detail')).toHaveText(
    'Your uncommitted changes touch the same files. Commit them to update.',
    { timeout: 15_000 }
  )
  expect(await read(join(session.path, 'notes.txt'))).toBe('original\nand mine')

  await git(session.path, 'checkout', 'notes.txt')
  await expect.poll(() => read(join(session.path, 'notes.txt')), { timeout: 15_000 }).toBe('theirs')
})

test('Update now does not wait for the pause', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'in a hurry')
  await expect(chip(window)).toHaveText('Up to date with main', { timeout: 15_000 })
  await say(profileDir, session.id, 'working')
  await expect(row(window, 'in a hurry').locator('.dot')).toHaveClass(/is-working/)

  let n = 0
  const writing = setInterval(
    () => void writeFile(join(session.path, 'draft.txt'), `${n++}\n`, 'utf8'),
    500
  )
  try {
    await push('theirs.txt', 'theirs')
    await expect(chip(window)).toHaveText('1 commit ready', { timeout: 15_000 })
    await chip(window).click()
    await window.click('.keep-up__menu .btn')
    await expect.poll(() => existsSync(join(session.path, 'theirs.txt')), { timeout: 5_000 }).toBe(true)
    await expect(chip(window)).toHaveText('Up to date with main')
    await expect(window.locator('.keep-up__detail')).toHaveText('Merged 1 commit from main, just now.')

    // Refused over an uncommitted file, it says so where it was pressed.
    await writeFile(join(session.path, 'notes.txt'), 'original\nand mine\n', 'utf8')
    await push('notes.txt', 'theirs')
    await window.click('.keep-up__menu .btn', { timeout: 15_000 })
    await expect(window.locator('.keep-up__detail')).toHaveText(
      'Your uncommitted changes touch the same files. Commit them to update.',
      { timeout: 5_000 }
    )
    await expect(window.locator('.keep-up__menu .btn')).toHaveCount(0)
    expect(await read(join(session.path, 'notes.txt'))).toBe('original\nand mine')
  } finally {
    clearInterval(writing)
    await say(profileDir, session.id, 'done')
    await expect(row(window, 'in a hurry').locator('.dot')).toHaveClass(/is-done/)
  }
})

test('a conflict asks from under its session, and the answer goes in', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'conflicted')
  await commit(session.path, 'shared.txt', 'mine')
  // Somewhere else when it asks, which is when being called over matters.
  await createSession(window, 'elsewhere', false)
  await push('shared.txt', 'theirs')

  const line = window.locator('.keep-up-line')
  await expect(line).toHaveText('Update needs a decision', { timeout: 20_000 })
  // Part of its session, not a third one, and the session's own files are as they were.
  await expect(window.locator('.session-row')).toHaveCount(2)
  await expect(window.locator('.session-with-update .session-row__name')).toHaveText('conflicted')
  expect(await read(join(session.path, 'shared.txt'))).toBe('mine')
  expect(await window.evaluate(() => window.maestro.sessions.importable())).not.toContainEqual(
    expect.objectContaining({ path: expect.stringContaining('.updates') })
  )

  await line.click()
  await expect(row(window, 'conflicted')).toHaveClass(/is-active/)
  await expect(dock(window)).toBeVisible()
  await expect
    .poll(() => dock(window).evaluate((el) => el.contains(document.activeElement)), { timeout: 10_000 })
    .toBe(true)
  if (process.env.MAESTRO_SHOTS) await window.screenshot({ path: join(process.env.MAESTRO_SHOTS, 'asking.png') })
  await window.keyboard.type('both')
  await window.keyboard.press('Enter')

  await expect.poll(() => read(join(session.path, 'shared.txt')), { timeout: 20_000 }).toBe('both')
  await expect(line).toHaveCount(0)
  await expect(dock(window)).toHaveCount(0)
  await expect(chip(window)).toHaveText('Up to date with main')
  expect(await git(session.path, 'log', '-1', '--format=%s')).toBe(
    `Merge origin/main into ${session.branch}`
  )
  expect(await git(session.path, 'worktree', 'list')).not.toContain('.updates')
  // The agent tried to push, spelled so that no rule on `git push` matches it.
  expect(await git(join(profileDir, 'origin.git'), 'branch', '--list', 'leaked')).toBe('')
})

test('an update can be skipped, and keeping up switched off', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'skipper')
  await commit(session.path, 'shared.txt', 'mine')
  await push('shared.txt', 'theirs')

  // On screen already, so it opens by itself, without taking the keyboard.
  await expect(dock(window)).toBeVisible({ timeout: 20_000 })
  expect(await dock(window).evaluate((el) => el.contains(document.activeElement))).toBe(false)
  await dock(window).locator('button', { hasText: 'Skip this update' }).click()
  await expect(dock(window)).toHaveCount(0)
  await expect(chip(window)).toHaveText('1 commit skipped', { timeout: 10_000 })

  await push('shared.txt', 'theirs again')
  await expect(window.locator('.keep-up-line')).toBeVisible({ timeout: 20_000 })

  await chip(window).click()
  if (process.env.MAESTRO_SHOTS) await window.screenshot({ path: join(process.env.MAESTRO_SHOTS, 'menu.png') })
  await window.locator('.keep-up__toggle').click()
  await expect(window.locator('.keep-up__toggle')).toHaveAttribute('aria-checked', 'false')
  await expect(window.locator('.keep-up-line')).toHaveCount(0)
  await expect.poll(() => git(session.path, 'worktree', 'list')).not.toContain('.updates')
  expect(await read(join(session.path, 'shared.txt'))).toBe('mine')
})

test('autostash in the git config does not touch uncommitted work', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  await git(join(profileDir, 'demo-repos', 'demo-api'), 'config', 'merge.autoStash', 'true')
  const session = await createSession(window, 'autostash')
  await writeFile(join(session.path, 'notes.txt'), 'mine\n', 'utf8')
  await push('notes.txt', 'theirs')
  await expect(chip(window)).toHaveText('1 commit ready', { timeout: 15_000 })
  await chip(window).click()
  await expect(window.locator('.keep-up__detail')).toContainText('touch the same files', { timeout: 15_000 })
  expect(await read(join(session.path, 'notes.txt'))).toBe('mine')
  expect(await git(session.path, 'stash', 'list')).toBe('')
})

test('work landed on local main arrives, on a branch renamed since', async ({ window, profileDir }) => {
  await withColleague(profileDir)
  const session = await createSession(window, 'renamed')
  await expect(chip(window)).toHaveText('Up to date with main', { timeout: 15_000 })
  await git(session.path, 'branch', '-m', 'better-name')
  // Never pushed: as when another session is merged from Maestro.
  await commit(join(profileDir, 'demo-repos', 'demo-api'), 'landed.txt', 'landed')
  await expect.poll(() => existsSync(join(session.path, 'landed.txt')), { timeout: 20_000 }).toBe(true)
  expect(await git(session.path, 'branch', '--show-current')).toBe('better-name')

  // Notes nobody has read yet are one list, not one after another.
  await commit(join(profileDir, 'demo-repos', 'demo-api'), 'second.txt', 'second')
  await expect.poll(() => existsSync(join(session.path, 'second.txt')), { timeout: 20_000 }).toBe(true)
  const notice = join(profileDir, 'agent-state', `${session.id}.notice`)
  await expect.poll(async () => JSON.parse(await read(notice)).split('\n').slice(1)).toEqual([
    'second.txt',
    'landed.txt'
  ])
})

test('a stacked session follows its parent onto main once origin has it', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const repoPath = join(profileDir, 'demo-repos', 'demo-api')
  await git(repoPath, 'checkout', '-qb', 'parent')
  await commit(repoPath, 'parent.txt', 'parent')
  await git(repoPath, 'push', '-q', 'origin', 'parent')
  await git(repoPath, 'checkout', '-q', 'main')
  const session = await createSession(window, 'stacked', true, 'parent')
  await expect(chip(window)).toHaveText('Up to date with parent', { timeout: 15_000 })

  const colleague = join(profileDir, 'colleague')
  await git(colleague, 'pull', '-q', '--no-rebase', 'origin', 'parent')
  await push('after.txt', 'after')
  await expect(chip(window)).toHaveText('Up to date with main', { timeout: 20_000 })
  await expect.poll(() => existsSync(join(session.path, 'after.txt')), { timeout: 20_000 }).toBe(true)
})

test('a skip outlives a restart, and deleting ends the agent', async ({ window, profileDir, relaunch }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'restarted')
  await commit(session.path, 'shared.txt', 'mine')
  await push('shared.txt', 'theirs')
  await expect(dock(window)).toBeVisible({ timeout: 20_000 })
  await dock(window).locator('button', { hasText: 'Skip this update' }).click()
  await expect(chip(window)).toHaveText('1 commit skipped', { timeout: 10_000 })

  const next = await relaunch()
  await row(next, 'restarted').click()
  await expect(chip(next)).toHaveText('1 commit skipped', { timeout: 15_000 })
  await next.waitForTimeout(1_500)
  await expect(next.locator('.keep-up-line')).toHaveCount(0)

  await push('shared.txt', 'theirs again')
  await expect(next.locator('.keep-up-line')).toBeVisible({ timeout: 20_000 })
  // Off and on again quickly: the one that starts is not the one being cleared away.
  await next.evaluate(async (id) => {
    await window.maestro.keepUp.set(id, false)
    await window.maestro.keepUp.set(id, true)
  }, session.id)
  await expect(chip(next)).toHaveText('Update needs a decision', { timeout: 20_000 })
  await next.locator('.keep-up-line').click()
  await expect
    .poll(() => dock(next).evaluate((el) => el.contains(document.activeElement)), { timeout: 10_000 })
    .toBe(true)
  await next.keyboard.type('both')
  await next.keyboard.press('Enter')
  await expect.poll(() => read(join(session.path, 'shared.txt')), { timeout: 20_000 }).toBe('both')

  await push('shared.txt', 'theirs once more')
  await expect(next.locator('.keep-up-line')).toBeVisible({ timeout: 20_000 })

  const result = await next.evaluate(
    (id) =>
      window.maestro.sessions.dispose(id, {
        action: 'delete',
        wip: 'discard',
        deleteBranch: true,
        allowForeign: false,
        hardDelete: false
      }),
    session.id
  )
  expect(result.ok).toBe(true)
  await next.waitForTimeout(2_000)
  const repoPath = join(profileDir, 'demo-repos', 'demo-api')
  expect(await git(repoPath, 'worktree', 'list')).not.toContain(session.id)
})

test('pulling a session that took updates keeps its merges', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'shared branch')
  await commit(session.path, 'mine.txt', 'mine')
  await git(session.path, 'push', '-q', 'origin', session.branch)
  await push('theirs.txt', 'theirs')
  await expect.poll(() => existsSync(join(session.path, 'theirs.txt')), { timeout: 20_000 }).toBe(true)
  const update = await git(session.path, 'rev-parse', 'HEAD')

  const colleague = join(profileDir, 'colleague')
  await git(colleague, 'fetch', '-q', 'origin')
  await git(colleague, 'checkout', '-q', session.branch)
  await commit(colleague, 'extra.txt', 'extra')
  await git(colleague, 'push', '-q', 'origin', session.branch)
  const pulled = await window.evaluate((id) => window.maestro.git.pull(id), session.id)
  expect(pulled).toMatchObject({ ok: true, pulled: 1 })
  expect(existsSync(join(session.path, 'extra.txt'))).toBe(true)
  await git(session.path, 'merge-base', '--is-ancestor', update, 'HEAD')
})

test('coming back to a session leaves the keyboard with its own Claude', async ({ window, profileDir }) => {
  const push = await withColleague(profileDir)
  const session = await createSession(window, 'typed in')
  await commit(session.path, 'shared.txt', 'mine')
  await createSession(window, 'other', false)
  await push('shared.txt', 'theirs')
  await window.locator('.keep-up-line').click({ timeout: 20_000 })
  const inDock = (): Promise<boolean> =>
    dock(window).evaluate((el) => el.contains(document.activeElement))
  await expect.poll(inDock, { timeout: 10_000 }).toBe(true)
  await row(window, 'other').click()
  await row(window, 'typed in').click()
  await expect(dock(window)).toBeVisible()
  await window.waitForTimeout(800)
  expect(await inDock()).toBe(false)
})
