import type { Locator, Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect } from './fixtures'

const exec = promisify(execFile)

/**
 * Pulling what others pushed: the default branch from the sidebar or the New session dialog, so
 * what is cut from it next starts current, and a session's own branch from its header.
 */

function row(window: Page, name: string): Locator {
  return window.locator('.session-row', {
    has: window.locator('.session-row__name', { hasText: name })
  })
}

async function createSession(window: Page, name: string): Promise<{ branch: string; path: string }> {
  await window.click('[aria-label="New session in demo-api"]')
  await window.fill('#session-name', name)
  await window.click('.modal__actions .btn--primary')
  await expect(row(window, name)).toHaveClass(/is-active/, { timeout: 30_000 })
  return window.evaluate(async (wanted) => {
    const snapshot = await window.maestro.snapshot()
    const session = snapshot.sessions.find((s) => s.name === wanted)!
    return { branch: session.branch, path: session.worktreePath }
  }, name)
}

async function commit(cwd: string, file: string): Promise<void> {
  await writeFile(join(cwd, file), `${file}\n`, 'utf8')
  await exec('git', ['add', '-A'], { cwd })
  await exec('git', ['commit', '-qm', `Add ${file}`], { cwd })
}

async function head(cwd: string, ref: string): Promise<string> {
  return (await exec('git', ['rev-parse', ref], { cwd })).stdout.trim()
}

/** demo-api with a bare origin, and a colleague's clone of it to push from. */
async function withColleague(profileDir: string): Promise<{ repoPath: string; colleague: string }> {
  const repoPath = join(profileDir, 'demo-repos', 'demo-api')
  const remotePath = join(profileDir, 'demo-api-origin.git')
  const colleague = join(profileDir, 'colleague')
  await exec('git', ['init', '-q', '--bare', remotePath])
  await exec('git', ['remote', 'add', 'origin', remotePath], { cwd: repoPath })
  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: repoPath })
  await exec('git', ['clone', '-q', remotePath, colleague])
  await exec('git', ['config', 'user.email', 'colleague@example.com'], { cwd: colleague })
  await exec('git', ['config', 'user.name', 'Colleague'], { cwd: colleague })
  return { repoPath, colleague }
}

test('the sidebar pulls main from origin', async ({ window, profileDir }) => {
  const { repoPath, colleague } = await withColleague(profileDir)
  await commit(colleague, 'from-colleague.py')
  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: colleague })

  await window.locator('.repo-head', { hasText: 'demo-api' }).hover()
  await window.click('[aria-label="Pull main in demo-api"]')
  await expect(window.locator('.toast')).toHaveText('Pulled 1 commit into main', { timeout: 20_000 })
  expect(await head(repoPath, 'main')).toBe(await head(colleague, 'main'))
  expect(existsSync(join(repoPath, 'from-colleague.py'))).toBe(true)

  await window.click('[aria-label="Pull main in demo-api"]')
  await expect(window.locator('.toast')).toHaveText('main is up to date', { timeout: 20_000 })
})

test('main with local commits is left alone', async ({ window, profileDir }) => {
  const { repoPath, colleague } = await withColleague(profileDir)
  await commit(colleague, 'theirs.py')
  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: colleague })
  await commit(repoPath, 'ours.py')
  const before = await head(repoPath, 'main')

  await window.locator('.repo-head', { hasText: 'demo-api' }).hover()
  await window.click('[aria-label="Pull main in demo-api"]')
  await expect(window.locator('.toast')).toHaveText(
    'main has 1 commit origin does not. Push or merge them, then pull.',
    { timeout: 20_000 }
  )
  expect(await head(repoPath, 'main')).toBe(before)
})

test('the New session dialog offers to pull a stale main', async ({ window, profileDir }) => {
  const { repoPath, colleague } = await withColleague(profileDir)
  await commit(colleague, 'fresh.py')
  await exec('git', ['push', '-q', 'origin', 'main'], { cwd: colleague })

  await window.click('[aria-label="New session in demo-api"]')
  const hint = window.locator('.field__hint', { hasText: 'behind origin' })
  await expect(hint).toHaveText('main is 1 commit behind origin. Pull', { timeout: 20_000 })
  await hint.locator('button').click()
  await expect(hint).toHaveCount(0, { timeout: 20_000 })
  expect(await head(repoPath, 'main')).toBe(await head(colleague, 'main'))
})

test('a session pulls what a colleague pushed to its branch', async ({ window, profileDir }) => {
  const { colleague } = await withColleague(profileDir)
  const session = await createSession(window, 'shared branch')
  await commit(session.path, 'mine.py')
  await exec('git', ['push', '-q', '-u', 'origin', session.branch], { cwd: session.path })

  // They add to the branch; meanwhile a local commit here makes the two diverge.
  await exec('git', ['fetch', '-q', 'origin'], { cwd: colleague })
  await exec('git', ['checkout', '-q', session.branch], { cwd: colleague })
  await commit(colleague, 'theirs.py')
  await exec('git', ['push', '-q', 'origin', session.branch], { cwd: colleague })
  await commit(session.path, 'mine-too.py')

  await window.evaluate(async () => {
    const snapshot = await window.maestro.snapshot()
    await window.maestro.repos.fetch(snapshot.repos.find((r) => r.name === 'demo-api')!.id)
  })
  const chip = window.locator('.session__header .pull-chip')
  await expect(chip).toHaveText('1 on origin', { timeout: 15_000 })

  await chip.click()
  await expect(window.locator('.toast')).toHaveText(`Pulled 1 commit into ${session.branch}`, {
    timeout: 20_000
  })
  await expect(chip).toHaveCount(0, { timeout: 15_000 })
  for (const file of ['mine.py', 'theirs.py', 'mine-too.py']) {
    expect(existsSync(join(session.path, file))).toBe(true)
  }
  // Its own commit sits on top of theirs, waiting to be pushed.
  await expect(window.locator('.session__header .push-chip')).toHaveText('1 commit not pushed')
})
