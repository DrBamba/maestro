import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ElectronApplication } from '@playwright/test'
import { test, expect } from './fixtures'

const exec = promisify(execFile)

/**
 * Comparing two commits that are not neighbours, from the Source Control graph, with the changed
 * files listed inside the Changes view. The menu entries come from Maestro's own extension, so this
 * also proves code-server loaded it.
 */
test.use({ editorExtensions: true })

async function hasCodeServer(): Promise<boolean> {
  return exec('which', ['code-server']).then(
    () => true,
    () => false
  )
}

/** Runs a script in the embedded workbench. */
function inGuest<T>(app: ElectronApplication, script: string): Promise<T> {
  return app.evaluate(async ({ webContents }, code) => {
    const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview')
    if (!guest) throw new Error('no webview')
    return guest.executeJavaScript(code)
  }, script) as Promise<T>
}

/**
 * Clicks the first match whose text contains `text`. Real mouse input, because the workbench's
 * lists and menus ignore synthetic DOM clicks. Menus are drawn in a shadow root, so those are
 * searched too.
 */
async function clickIn(
  app: ElectronApplication,
  selector: string,
  text: string,
  button: 'left' | 'right' = 'left'
): Promise<void> {
  const find = `(() => {
    const roots = [document, ...[...document.querySelectorAll('*')].map((e) => e.shadowRoot).filter(Boolean)]
    for (const root of roots)
      for (const el of root.querySelectorAll(${JSON.stringify(selector)}))
        if (el.textContent.includes(${JSON.stringify(text)})) {
          const r = el.getBoundingClientRect()
          if (r.width && r.height) return { x: Math.round(r.x + Math.min(60, r.width / 2)), y: Math.round(r.y + r.height / 2) }
        }
    return null
  })()`
  let at: { x: number; y: number } | null = null
  await expect
    .poll(async () => (at = await inGuest(app, find).catch(() => null) as typeof at), {
      message: `${selector} containing "${text}"`,
      timeout: 15_000
    })
    .not.toBeNull()
  await app.evaluate(
    async ({ webContents }, { x, y, button }) => {
      const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
      guest.sendInputEvent({ type: 'mouseMove', x, y })
      guest.sendInputEvent({ type: 'mouseDown', x, y, button, clickCount: 1 })
      guest.sendInputEvent({ type: 'mouseUp', x, y, button, clickCount: 1 })
    },
    { ...at!, button }
  )
}

test('any two commits compare from the graph, listed in Changes', async ({
  window,
  app,
  profileDir
}) => {
  test.skip(!(await hasCodeServer()), 'code-server is not installed on this machine')
  // Fast from the cache. Without one, it downloads the extensions first.
  test.setTimeout(300_000)

  await window.click('[aria-label="New session in demo-api"]')
  await window.fill('#session-name', 'compare commits')
  await window.click('.modal__actions .btn--primary')
  await expect(window.locator('.session-row__name').first()).toHaveText('compare commits', {
    timeout: 30_000
  })

  // Four commits, so the pair compared below has others between them.
  const worktrees = join(profileDir, 'worktrees')
  const repo = (await readdir(worktrees))[0]
  const root = join(worktrees, repo, (await readdir(join(worktrees, repo)))[0])
  const commit = async (message: string, date?: string): Promise<void> => {
    await exec('git', ['add', 'pkg'], { cwd: root })
    await exec(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-m', message],
      { cwd: root, env: { ...process.env, ...(date && { GIT_AUTHOR_DATE: date }) } }
    )
  }
  await mkdir(join(root, 'pkg/deep'), { recursive: true })
  await writeFile(join(root, 'pkg/deep/edited.txt'), 'one\n')
  await writeFile(join(root, 'pkg/removed.txt'), 'bye\n')
  await commit('compare-base', '2020-03-05T12:00:00')
  await writeFile(join(root, 'pkg/deep/edited.txt'), 'two\n')
  await commit(`compare-middle ${'long subject '.repeat(12)}`)
  await writeFile(join(root, 'pkg/added.txt'), 'hello\n')
  await rm(join(root, 'pkg/removed.txt'))
  // About as wide as a time gets.
  await commit('compare-tip', `${new Date().getFullYear()}-05-28T20:08:00`)
  await writeFile(join(root, 'pkg/later.txt'), 'later\n')
  await commit('compare-after')

  await window.click('.tab:has-text("Editor")')
  await expect(window.locator('webview')).toHaveCount(1, { timeout: 180_000 })

  const has = (selector: string): Promise<boolean> =>
    inGuest<boolean>(app, `!!document.querySelector(${JSON.stringify(selector)})`).catch(() => false)
  await expect.poll(() => has('.monaco-workbench .part.sidebar'), { timeout: 60_000 }).toBe(true)
  // Pressed until it takes: the chord is dropped while the workbench is still wiring itself up.
  await expect
    .poll(
      async () => {
        if (await has('.scm-history-view .monaco-list-row')) return true
        await app.evaluate(({ webContents }) => {
          const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
          for (const type of ['keyDown', 'keyUp'] as const)
            guest.sendInputEvent({ type, keyCode: 'G', modifiers: ['control', 'shift'] })
        })
        return false
      },
      { timeout: 45_000, intervals: [2000] }
    )
    .toBe(true)

  const row = '.scm-history-view .monaco-list-row'
  const item = '.monaco-menu .action-item'

  // Every commit's time is in one column, left of the graph and not cut off.
  const time = (commitName: string): Promise<{ text: string; right: number } | string | null> =>
    inGuest(
      app,
      `(() => {
        const row = [...document.querySelectorAll('${row}')].find((e) => e.textContent.includes('${commitName}'))
        const box = row?.querySelector('.monaco-icon-description-container')
        if (!box?.textContent) return null
        const range = document.createRange()
        range.selectNodeContents(box)
        const text = range.getBoundingClientRect()
        const clip = box.getBoundingClientRect()
        const list = row.closest('.monaco-list').getBoundingClientRect()
        const graph = row.querySelector('.graph-container').getBoundingClientRect()
        if (text.left < Math.max(clip.left, list.left) || text.right > clip.right) return 'cut off'
        if (text.right > graph.left) return 'over the graph'
        return { text: box.textContent, right: text.right }
      })()`
    )
  const thisYear = expect.stringMatching(/^\w{3} \d+ \d\d:\d\d$/)
  await expect
    .poll(() => time('compare-after'), { timeout: 15_000 })
    .toEqual({ text: thisYear, right: expect.any(Number) })
  const { right } = (await time('compare-after')) as { right: number }
  const aligned = expect.closeTo(right, 0)
  expect(await time('compare-tip')).toEqual({ text: 'May 28 20:08', right: aligned })
  expect(await time('compare-middle')).toEqual({ text: thisYear, right: aligned })
  expect(await time('compare-base')).toEqual({ text: 'Mar 5 2020', right: aligned })

  const pick = async (commitName: string, label: string): Promise<void> => {
    await clickIn(app, row, commitName, 'right')
    // A menu ignores the mouse for a moment after opening, so the click that opened it cannot pick.
    await window.waitForTimeout(500)
    await clickIn(app, item, label)
    await window.waitForTimeout(300)
  }

  // Newest first, to prove the older one still ends up on the left.
  await pick('compare-tip', 'Select for Compare')
  await pick('compare-base', 'Compare with Selected')

  const changes = (): Promise<string[]> =>
    inGuest(app, `[...document.querySelectorAll('.scm-view .monaco-list-row')].map((e) => e.textContent)`)
  const listed = async (name: string): Promise<boolean> =>
    (await changes()).some((text) => text.includes(name))
  await expect.poll(() => listed('edited.txt'), { timeout: 15_000 }).toBe(true)
  expect(await listed('added.txt')).toBe(true)
  expect(await listed('removed.txt')).toBe(true)
  // Committed after the pair, so not part of it.
  expect(await listed('later.txt')).toBe(false)
  // The graph is still there to compare from again.
  expect(await has(row)).toBe(true)

  await clickIn(app, '.scm-view .monaco-list-row', 'edited.txt')
  // Either layout: the editor draws the diff inline when it is narrow, side by side when not.
  const text = (selector: string): Promise<string> =>
    inGuest<string>(
      app,
      `[...document.querySelectorAll(${JSON.stringify(selector)})].map((e) => e.textContent).join(' ')`
    )
  await expect
    .poll(() => text('.monaco-diff-editor .editor.original .view-lines'), { timeout: 15_000 })
    .toBe('one')
  await expect
    .poll(() => text('.monaco-diff-editor .editor.modified .view-lines:not(.line-delete)'), {
      timeout: 15_000
    })
    .toBe('two')

  // One-sided files open as themselves, including one no longer on disk.
  await clickIn(app, '.scm-view .monaco-list-row', 'added.txt')
  await expect.poll(() => text('.editor-instance .view-lines'), { timeout: 15_000 }).toBe('hello')
  await clickIn(app, '.scm-view .monaco-list-row', 'removed.txt')
  await expect.poll(() => text('.editor-instance .view-lines'), { timeout: 15_000 }).toBe('bye')

  await clickIn(app, '.scm-view .action-label[aria-label^="Close Comparison"]', '')
  await expect.poll(() => listed('Changed Files'), { timeout: 15_000 }).toBe(false)
  expect(await has(row)).toBe(true)

  // A commit's files, listed under it, keep their lanes in line with the commit's own.
  await clickIn(app, `${row} .label-name`, 'compare-tip')
  const lanes = (): Promise<number | null> =>
    inGuest(
      app,
      `(() => {
        const rows = [...document.querySelectorAll('${row}')]
        const left = (text, part) =>
          rows.find((e) => e.textContent.includes(text))?.querySelector(part)?.getBoundingClientRect().left
        const file = left('added.txt', '.graph-placeholder')
        return file === undefined ? null : file - left('compare-tip', '.graph-container')
      })()`
    )
  await expect.poll(lanes, { timeout: 15_000 }).toBe(0)
})
