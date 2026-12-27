import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect } from './fixtures'
import { pasteChunks } from '../src/shared/paste'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)

/**
 * Review comments left in the embedded editor reach the session's Claude prompt.
 *
 * The comments come from Maestro's own VS Code extension (src/editor-extension), installed into
 * code-server from a .vsix built at runtime. The pure part of it — which file at which version a
 * document shows — is checked directly; the rest is driven through the real workbench.
 */

const { locate, quote } = require('../src/editor-extension/core.js') as {
  locate: (
    uri: { scheme: string; fsPath: string; query: string },
    root: string
  ) => { path: string; ref: string | null } | null
  quote: (lines: string[]) => string
}

test('a document says which file and version it shows', () => {
  const root = '/w/repo'
  expect(locate({ scheme: 'file', fsPath: '/w/repo/src/a.ts', query: '' }, root)).toEqual({
    path: 'src/a.ts',
    ref: null
  })
  // The built-in git extension: JSON query, an empty or `~` ref for the staged copy.
  const git = (ref: string): string => JSON.stringify({ path: '/w/repo/src/a.ts', ref })
  expect(locate({ scheme: 'git', fsPath: '', query: git('a3f9c21') }, root)).toEqual({
    path: 'src/a.ts',
    ref: 'a3f9c21'
  })
  expect(locate({ scheme: 'git', fsPath: '', query: git('~') }, root)?.ref).toBe('index')
  expect(locate({ scheme: 'git', fsPath: '', query: git('') }, root)?.ref).toBe('index')
  // Git Graph: base64 JSON, the path relative to the repo.
  const graph = Buffer.from(
    JSON.stringify({ filePath: 'src/a.ts', commit: 'e04b7d2', repo: '/w/repo', exists: true })
  ).toString('base64')
  expect(locate({ scheme: 'git-graph', fsPath: '', query: graph }, root)).toEqual({
    path: 'src/a.ts',
    ref: 'e04b7d2'
  })
  // Not code in this worktree.
  expect(locate({ scheme: 'output', fsPath: '', query: '' }, root)).toBeNull()
  expect(locate({ scheme: 'git', fsPath: '', query: 'not json' }, root)).toBeNull()

  expect(quote(['    if (x) {', '      y()', '    }', ''])).toBe('if (x) {\n  y()\n}')
  expect(quote(Array.from({ length: 20 }, (_, i) => `l${i}`)).split('\n').at(-1)).toBe('…')
})

test('comments are pasted in pieces small enough to show as text', () => {
  const text = ['Review comments:', '', 'a.ts:1', '> x', 'fix', '', 'b.ts', 'y'.repeat(1500)].join('\n')
  const pieces = pasteChunks(text)
  expect(pieces.join('')).toBe(text)
  for (const piece of pieces) {
    // Claude Code collapses a paste of more than three lines or 800 characters.
    expect(piece.split('\n').length).toBeLessThanOrEqual(3)
    expect(piece.length).toBeLessThanOrEqual(800)
  }
})

async function hasCodeServer(): Promise<boolean> {
  try {
    await exec('which', ['code-server'])
    return true
  } catch {
    return false
  }
}

/** Runs script in the embedded workbench. */
function inGuest<T>(app: ElectronApplication, script: string): Promise<T> {
  return app.evaluate(async ({ webContents }, source) => {
    const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview')
    if (!guest) throw new Error('no webview')
    return guest.executeJavaScript(source, true)
  }, script) as Promise<T>
}

/** Keys and text as the user would type them into the workbench. */
async function type(
  app: ElectronApplication,
  input: { key: string; modifiers?: string[] } | { text: string }
): Promise<void> {
  await app.evaluate(async ({ webContents }, step) => {
    const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview')
    if (!guest) throw new Error('no webview')
    guest.focus()
    if ('text' in step) {
      await guest.insertText(step.text)
    } else {
      const modifiers = (step.modifiers ?? []) as never[]
      guest.sendInputEvent({ type: 'keyDown', keyCode: step.key, modifiers })
      guest.sendInputEvent({ type: 'keyUp', keyCode: step.key, modifiers })
    }
  }, input)
}

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The log with the paste brackets taken out, as the pieces read once Claude has joined them. */
// eslint-disable-next-line no-control-regex
const unpasted = (log: string): string => log.replace(/\x1b\[20[01]~/g, '')

/** Runs a command from the palette by its title. */
async function command(app: ElectronApplication, title: string): Promise<void> {
  await type(app, { key: 'F1' })
  await expect
    .poll(() => inGuest<boolean>(app, `!!document.querySelector('.quick-input-widget input:focus')`))
    .toBe(true)
  await type(app, { text: title })
  // The exact command, not the best fuzzy match: arrow down until it is the focused row.
  const focusedLabel = (): Promise<string> =>
    inGuest<string>(
      app,
      `document.querySelector('.quick-input-list .monaco-list-row.focused .label-name')?.textContent ?? ''`
    )
  await expect.poll(focusedLabel).not.toBe('')
  for (let i = 0; i < 10 && (await focusedLabel()).trim() !== title; i++) {
    await type(app, { key: 'Down' })
    await pause(100)
  }
  expect((await focusedLabel()).trim()).toBe(title)
  await type(app, { key: 'Enter' })
  await pause(300)
}

async function openFile(app: ElectronApplication, name: string, text: string): Promise<void> {
  await type(app, { key: 'P', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
  await pause(300)
  await type(app, { text: name })
  await expect
    .poll(() =>
      inGuest<string>(
        app,
        `document.querySelector('.quick-input-list .monaco-list-row.focused')?.textContent ?? ''`
      )
    )
    .toContain(name)
  await type(app, { key: 'Enter' })
  await expect
    .poll(() =>
      inGuest<string>(app, `document.querySelector('.editor-instance .view-lines')?.textContent ?? ''`)
    )
    .toContain(text)
}

/** Opens a comment on the cursor's line and types into it. */
async function comment(app: ElectronApplication, body: string): Promise<void> {
  const before = await inGuest<number>(app, `document.querySelectorAll('.review-widget').length`)
  // The gutter's + on the cursor's line, in whichever editor holds focus.
  const at = await inGuest<{ x: number; y: number } | null>(
    app,
    `(() => {
      const editor = document.querySelector('.monaco-editor.focused') ?? document.querySelector('.editor-instance .monaco-editor')
      const line = editor?.querySelector('.margin-view-overlays .current-line')?.parentElement
      const numbers = line?.querySelector('.line-numbers')
      if (!line || !numbers) return null
      const r = numbers.getBoundingClientRect()
      return { x: Math.round(r.right + 6), y: Math.round(line.getBoundingClientRect().top + 8) }
    })()`
  )
  expect(at, 'cursor line in the gutter').not.toBeNull()
  await app.evaluate(async ({ webContents }, { x, y }) => {
    const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
    guest.sendInputEvent({ type: 'mouseMove', x, y })
    await new Promise((r) => setTimeout(r, 300))
    guest.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
    guest.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
  }, at!)
  await expect
    .poll(() => inGuest<number>(app, `document.querySelectorAll('.review-widget').length`))
    .toBeGreaterThan(before)
  await pause(300)
  await type(app, { text: body })
}

/** Clicks a button in the comment form the keyboard is in. */
async function press(app: ElectronApplication, label: string): Promise<void> {
  const clicked = await inGuest<boolean>(
    app,
    `(() => {
      const form = document.activeElement?.closest('.review-widget') ?? document.querySelector('.review-widget')
      const button = [...(form?.querySelectorAll('.monaco-button') ?? [])].find((b) => b.textContent.trim() === ${JSON.stringify(label)})
      if (!button) return false
      button.click()
      return true
    })()`
  )
  expect(clicked, `no "${label}" button`).toBe(true)
  await pause(300)
}

test.describe('with extensions cached', () => {
  test.use({ editorExtensions: true })

  test('comments on files and both sides of a diff reach Claude', async ({
    window,
    app,
    agentLog,
    profileDir
  }) => {
    test.skip(!(await hasCodeServer()), 'code-server is not installed on this machine')
    test.setTimeout(240_000)

    await window.click('[aria-label="New session in demo-api"]')
    await window.fill('#session-name', 'review comments')
    await window.click('.modal__actions .btn--primary')
    await expect(window.locator('.session-row__name').first()).toHaveText('review comments', {
      timeout: 30_000
    })
    await expect.poll(agentLog, { timeout: 15_000 }).toContain('ARGS:')
    await window.click('.tab:has-text("Editor")')
    await expect(window.locator('webview')).toHaveCount(1, { timeout: 180_000 })

    const manifest = join(profileDir, 'code-server', 'extensions', 'extensions.json')
    expect(await readFile(manifest, 'utf8')).toContain('"maestro.review"')

    await expect
      .poll(() => inGuest<boolean>(app, `!!document.querySelector('.monaco-workbench .part.sidebar')`), {
        timeout: 60_000
      })
      .toBe(true)
    await pause(2000)

    // A plain file.
    await openFile(app, 'routes.py', 'ROUTES')
    await comment(app, 'Add a /metrics route.')
    await press(app, 'Add Comment')

    // A working-tree change, opened as a diff against the staged copy.
    const path = await window.evaluate(() =>
      window.maestro
        .snapshot()
        .then((s) => s.sessions.find((x) => x.name === 'review comments')!.worktreePath)
    )
    // A changed line, so the diff has an old side to comment on; side by side, as on a wide screen.
    await writeFile(
      join(path, 'server.py'),
      'def health():\n    return {"ok": True, "version": 2}\n\n\ndef version():\n    return "1"\n'
    )
    await mkdir(join(path, '.vscode'), { recursive: true })
    await writeFile(
      join(path, '.vscode', 'settings.json'),
      JSON.stringify({ 'diffEditor.useInlineViewWhenSpaceIsLimited': false })
    )

    await openFile(app, 'server.py', 'health')
    // Git has to notice the edit first; until then Open Changes has nothing to show.
    await expect
      .poll(
        async () => {
          await command(app, 'Git: Open Changes')
          await pause(1500)
          return inGuest<number>(app, `document.querySelectorAll('.monaco-diff-editor').length`)
        },
        { timeout: 60_000, intervals: [1000] }
      )
      .toBeGreaterThan(0)
    await pause(1000)
    await comment(app, 'Tests for version().')
    await press(app, 'Add Comment')

    await command(app, 'Diff Editor: Switch Side')
    await comment(app, 'Why keep health() unchanged?')
    await press(app, 'Send to Claude')
    const expected = [
      'Review comments:',
      '',
      'routes.py:1',
      '> ROUTES = ["/health", "/version"]',
      'Add a /metrics route.',
      '',
      'server.py:2 (working tree, new side)',
      '> return {"ok": True, "version": 2}',
      'Tests for version().',
      '',
      'server.py:2 (staged, old side)',
      '> return {"ok": True}'
    ].join('\n')
    // Pasted in small pieces, so Claude shows the text rather than a placeholder.
    await expect.poll(async () => unpasted(await agentLog()), { timeout: 15_000 }).toContain(`${expected}\n`)
    expect(await agentLog()).toMatch(/\x1b\[201~\x1b\[200~/)
    // The stub records whole lines, so the last one only arrives with an Enter nobody pressed.
    await pause(1000)
    expect(await agentLog()).not.toContain('Why keep health() unchanged?')

    // The Claude tab comes forward, with the comments waiting in its prompt.
    await expect(window.locator('.tab.is-on:has-text("Claude")')).toBeVisible()
  })
})

/** Whether pick mode is showing in the workbench. */
const picking = (app: ElectronApplication): Promise<boolean> =>
  inGuest<boolean>(app, `[...document.body.children].some((n) => n.textContent.endsWith('Esc cancels.'))`)

/** Answers the box at the top of the workbench. */
async function answerInput(app: ElectronApplication, expectTitle: string, text: string): Promise<void> {
  await expect
    .poll(() => inGuest<string>(app, `document.querySelector('.quick-input-widget .quick-input-title')?.textContent ?? ''`), {
      timeout: 15_000
    })
    .toContain(expectTitle)
  await type(app, { text })
  await type(app, { key: 'Enter' })
  await pause(500)
}

test.describe('pick mode', () => {
  test.use({ editorExtensions: true })

  test('comments on code, a file, a commit and selected text, picked by clicking or dragging', async ({ window, app, agentLog }) => {
    test.skip(!(await hasCodeServer()), 'code-server is not installed on this machine')
    test.setTimeout(240_000)
    const mod = process.platform === 'darwin' ? 'meta' : 'control'

    await window.click('[aria-label="New session in demo-api"]')
    await window.fill('#session-name', 'pick mode')
    await window.click('.modal__actions .btn--primary')
    await expect(window.locator('.session-row__name').first()).toHaveText('pick mode', { timeout: 30_000 })
    await expect.poll(agentLog, { timeout: 15_000 }).toContain('ARGS:')
    await window.click('.tab:has-text("Editor")')
    await expect(window.locator('webview')).toHaveCount(1, { timeout: 180_000 })
    await expect
      .poll(() => inGuest<boolean>(app, `!!document.querySelector('.monaco-workbench .part.sidebar')`), { timeout: 60_000 })
      .toBe(true)
    await pause(2000)
    await openFile(app, 'routes.py', 'ROUTES')

    // 0. Code selected: ⌘⇧C comments on the selection, no picking.
    // A double-click on `ROUTES`, which selects the word. Again until it does: on a loaded machine
    // the first can land while the editor is still laying the file out.
    const selectWord = async (): Promise<number> => {
      const word = await inGuest<{ x: number; y: number }>(
        app,
        `(() => {
          const span = [...document.querySelectorAll('.editor-instance .view-line span span')].find((n) => n.textContent.includes('ROUTES'))
          const node = span.firstChild
          const range = document.createRange()
          const at = node.textContent.indexOf('ROUTES')
          range.setStart(node, at)
          range.setEnd(node, at + 6)
          const r = range.getBoundingClientRect()
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`
      )
      await app.evaluate(({ webContents }, { x, y }) => {
        const g = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
        g.focus()
        for (const clickCount of [1, 2]) {
          g.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount })
          g.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount })
        }
      }, word)
      await pause(300)
      return inGuest<number>(app, `document.querySelectorAll('.editor-instance .selected-text').length`)
    }
    await expect.poll(selectWord, { timeout: 20_000 }).toBeGreaterThan(0)
    await type(app, { key: 'C', modifiers: [mod, 'shift'] })
    await expect
      .poll(() => inGuest<number>(app, `document.querySelectorAll('.review-widget').length`), { timeout: 15_000 })
      .toBeGreaterThan(0)
    expect(await picking(app)).toBe(false)
    await pause(300)
    await type(app, { text: 'Keep these sorted.' })
    await press(app, 'Add Comment')
    await openFile(app, 'server.py', 'health')

    // 1. The header button; Esc, pressed in Maestro's window, cancels it.
    await window.click('[aria-label="Comment for Claude"]')
    await expect.poll(() => picking(app)).toBe(true)
    await window.keyboard.press('Escape')
    await expect.poll(() => picking(app)).toBe(false)

    // Then a drag across two lines of code, which the editor selects as it always would.
    const widgets = await inGuest<number>(app, `document.querySelectorAll('.review-widget').length`)
    await window.click('[aria-label="Comment for Claude"]')
    await expect.poll(() => picking(app)).toBe(true)
    const span = await inGuest<{ from: { x: number; y: number }; to: { x: number; y: number } }>(
      app,
      `(() => {
        const lines = [...document.querySelectorAll('.editor-instance .view-lines .view-line')]
          .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
        const first = lines[0].getBoundingClientRect()
        const second = lines[1].getBoundingClientRect()
        return {
          from: { x: Math.round(first.left + 1), y: Math.round(first.top + first.height / 2) },
          to: { x: Math.round(second.left + 400), y: Math.round(second.top + second.height / 2) }
        }
      })()`
    )
    await app.evaluate(async ({ webContents }, { from, to }) => {
      const g = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
      g.sendInputEvent({ type: 'mouseMove', x: from.x, y: from.y })
      g.sendInputEvent({ type: 'mouseDown', x: from.x, y: from.y, button: 'left', clickCount: 1 })
      for (let i = 1; i <= 5; i++) {
        const x = Math.round(from.x + ((to.x - from.x) * i) / 5)
        const y = Math.round(from.y + ((to.y - from.y) * i) / 5)
        // Held down while moving, as a drag is.
        g.sendInputEvent({ type: 'mouseMove', x, y, modifiers: ['leftButtonDown'] } as never)
        await new Promise((r) => setTimeout(r, 30))
      }
      g.sendInputEvent({ type: 'mouseUp', x: to.x, y: to.y, button: 'left', clickCount: 1 })
    }, span)
    await expect.poll(() => picking(app)).toBe(false)
    await expect
      .poll(() => inGuest<number>(app, `document.querySelectorAll('.review-widget').length`), { timeout: 15_000 })
      .toBeGreaterThan(widgets)
    await pause(300)
    await type(app, { text: 'Return the version too.' })
    await press(app, 'Add Comment')

    // 2. ⌘⇧C, then a file in the tree.
    await type(app, { key: 'C', modifiers: [mod, 'shift'] })
    await expect.poll(() => picking(app)).toBe(true)
    // Esc leaves pick mode without picking anything.
    await type(app, { key: 'Escape' })
    await expect.poll(() => picking(app)).toBe(false)
    await type(app, { key: 'C', modifiers: [mod, 'shift'] })
    await expect.poll(() => picking(app)).toBe(true)
    const row = await inGuest<{ x: number; y: number }>(
      app,
      `(() => {
        const r = [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')]
          .find((n) => n.getAttribute('aria-label') === 'routes.py').getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`
    )
    await app.evaluate(({ webContents }, { x, y }) => {
      const g = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
      g.sendInputEvent({ type: 'mouseMove', x, y })
      g.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
      g.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
    }, row)
    await answerInput(app, 'Comment on routes.py', 'Split the routes by version.')

    // 3. ⌘⇧C, then a commit in Git Graph — which lives in an iframe of its own.
    await command(app, 'Git Graph: View Git Graph (git log)')
    const inGraph = (script: string): Promise<unknown> =>
      app.evaluate(async ({ webContents }, source) => {
        const g = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
        for (const f of g.mainFrame.framesInSubtree) {
          const has = await f.executeJavaScript(`!!document.querySelector('tr.commit')`).catch(() => false)
          if (has) return f.executeJavaScript(source, true)
        }
        return null
      }, script)
    await expect.poll(() => inGraph('true'), { timeout: 30_000 }).toBe(true)
    await type(app, { key: 'Escape' })
    await type(app, { key: 'C', modifiers: [mod, 'shift'] })
    await expect.poll(() => picking(app)).toBe(true)
    // The frame's own click, at the row: the same events a pointer there would produce.
    await inGraph(`(() => {
      const row = [...document.querySelectorAll('tr.commit')].find((r) => r.textContent.includes('Extend the API surface'))
      const r = row.getBoundingClientRect()
      const at = { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 5 }
      row.dispatchEvent(new MouseEvent('mousemove', at))
      row.dispatchEvent(new MouseEvent('mousedown', at))
      return true
    })()`)
    await answerInput(app, 'Comment on commit', 'Squash this into the first one.')

    // 4. ⌘⇧C, then a drag over words in a Markdown preview: the words are what is commented on.
    await openFile(app, 'README.md', 'throwaway')
    await command(app, 'Markdown: Open Preview')
    const inPreview = (script: string): Promise<unknown> =>
      app.evaluate(async ({ webContents }, source) => {
        const g = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
        for (const f of g.mainFrame.framesInSubtree) {
          const has = await f
            .executeJavaScript(`!!document.querySelector('.markdown-body, body.vscode-body p')`)
            .catch(() => false)
          if (has) return f.executeJavaScript(source, true)
        }
        return null
      }, script)
    await expect.poll(() => inPreview('true'), { timeout: 30_000 }).toBe(true)
    await type(app, { key: 'C', modifiers: [mod, 'shift'] })
    await expect.poll(() => picking(app)).toBe(true)
    // Press, select, release — what a drag over the words does in that frame.
    await inPreview(`(() => {
      const p = [...document.querySelectorAll('p')].find((n) => n.textContent.includes('throwaway repo'))
      const node = p.firstChild
      const start = node.textContent.indexOf('throwaway repo')
      const r = p.getBoundingClientRect()
      const at = { bubbles: true, cancelable: true, button: 0, clientX: r.left + 5, clientY: r.top + 5 }
      p.dispatchEvent(new MouseEvent('mousedown', at))
      const range = document.createRange()
      range.setStart(node, start)
      range.setEnd(node, start + 'throwaway repo'.length)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
      p.dispatchEvent(new MouseEvent('mouseup', at))
      return true
    })()`)
    await answerInput(app, 'Comment on "throwaway repo" in ', 'Call it a sample repo.')

    await command(app, 'Maestro: Send to Claude')

    await expect.poll(agentLog, { timeout: 15_000 }).toContain('> throwaway repo')
    const log = unpasted(await agentLog())
    expect(log).toContain(
      'Review comments:\n\nroutes.py:1\n> ROUTES = ["/health", "/version"]\nKeep these sorted.\n\n' +
        'server.py:1-2\n> def health():\n>     return {"ok": True}\nReturn the version too.\n\n' +
        'routes.py\nSplit the routes by version.\n\ncommit '
    )
    expect(log).toMatch(/\ncommit [0-9a-f]{7,} "Extend the API surface"\nSquash this into the first one\.\n\n.*README\.md.*\n> throwaway repo\n/)
    await expect(window.locator('.tab.is-on:has-text("Claude")')).toBeVisible()
  })
})

/**
 * A Claude that records every byte it is sent, unprocessed — so the test can work out what its
 * prompt would hold, backspaces and all. The usual stub reads lines, which a backspace never
 * reaches past.
 */
const RAW_CLAUDE = `#!/bin/sh
printf 'ARGS: %s\\n' "$*" >> "$MAESTRO_E2E_LOG"
echo "stub-claude ready"
stty raw -echo
exec cat >> "$MAESTRO_E2E_LOG.raw"
`

/** What a prompt fed these bytes holds: pastes joined, backspaces applied, Enter submitting it. */
function promptFrom(raw: string): { prompt: string; submitted: string[] } {
  const submitted: string[] = []
  let prompt = ''
  // eslint-disable-next-line no-control-regex
  const bytes = Array.from(raw.replace(/\x1b\[20[01]~/g, '').replace(/\x1b\[[IO]/g, ''))
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i]
    if (c === '\x7f') prompt = Array.from(prompt).slice(0, -1).join('')
    else if (c === '\x1b' && bytes[i + 1] === '\r') {
      prompt += '\n'
      i++
    } else if (c === '\r') {
      submitted.push(prompt)
      prompt = ''
    } else prompt += c
  }
  return { prompt, submitted }
}

test.describe('editing after sending', () => {
  test.use({ editorExtensions: true, stubs: { claude: RAW_CLAUDE } })

  test('comments stay editable until the prompt is submitted, and sending again replaces them', async ({
    window,
    app,
    profileDir
  }) => {
    test.skip(!(await hasCodeServer()), 'code-server is not installed on this machine')
    test.setTimeout(240_000)
    const raw = (): Promise<string> => readFile(join(profileDir, 'agent-input.log.raw'), 'utf8').catch(() => '')
    const prompt = async (): Promise<string> => promptFrom(await raw()).prompt
    const threadLabels = (): Promise<string> =>
      inGuest<string>(app, `document.querySelector('.review-widget')?.innerText ?? ''`)

    await window.click('[aria-label="New session in demo-api"]')
    await window.fill('#session-name', 'edit after send')
    await window.click('.modal__actions .btn--primary')
    await expect(window.locator('.session-row__name').first()).toHaveText('edit after send', { timeout: 30_000 })
    await window.click('.tab:has-text("Editor")')
    await expect(window.locator('webview')).toHaveCount(1, { timeout: 180_000 })
    await expect
      .poll(() => inGuest<boolean>(app, `!!document.querySelector('.monaco-workbench .part.sidebar')`), { timeout: 60_000 })
      .toBe(true)
    await pause(2000)
    await openFile(app, 'server.py', 'health')

    // Enter adds the comment; Shift+Enter, then ⌥Enter, break the line first.
    await comment(app, 'First line.')
    await type(app, { key: 'Enter', modifiers: ['shift'] })
    await type(app, { text: 'Second line.' })
    await type(app, { key: 'Enter', modifiers: ['alt'] })
    await type(app, { text: 'Third line.' })
    await type(app, { key: 'Enter' })
    await expect
      .poll(() => inGuest<string>(app, `document.querySelector('.review-widget .comment-body')?.innerText ?? ''`))
      .toContain('Third line.')

    await command(app, 'Maestro: Send to Claude')
    await expect.poll(prompt, { timeout: 15_000 }).toContain('First line.\nSecond line.\nThird line.')
    const first = await prompt()

    // Still here, marked as being in Claude's prompt, and still editable.
    await window.click('.tab:has-text("Editor")')
    await expect.poll(threadLabels).toContain("In Claude's prompt")
    const edited = await inGuest<boolean>(
      app,
      `(() => {
        const edit = document.querySelector('.review-widget .comment-title .action-label.codicon-edit')
        edit?.click()
        return !!edit
      })()`
    )
    expect(edited, 'the comment has an Edit action').toBe(true)
    await pause(500)
    await type(app, { key: 'A', modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] })
    await type(app, { text: 'Rewritten.' })
    await type(app, { key: 'Enter' })
    await expect
      .poll(() => inGuest<string>(app, `document.querySelector('.review-widget .comment-body')?.innerText ?? ''`))
      .toContain('Rewritten.')
    await expect.poll(threadLabels).toContain('Draft')

    // Sending again takes the old version out of the prompt and puts the new one in.
    await command(app, 'Maestro: Send to Claude')
    await expect.poll(prompt, { timeout: 15_000 }).toContain('Rewritten.')
    const second = await prompt()
    expect(second).not.toContain('First line.')
    expect(second).toBe(first.replace('First line.\nSecond line.\nThird line.', 'Rewritten.'))

    // Typing in Claude's prompt makes it unsafe to take anything back out: asked, not done.
    await window.click('.tab:has-text("Claude")')
    await window.locator('.xterm').first().click()
    await window.keyboard.type(' thanks')
    // Shift+Enter in Claude's terminal is a new line, as it is in every Maestro text box.
    await window.keyboard.press('Shift+Enter')
    await expect.poll(prompt).toMatch(/ thanks\n$/)
    await window.click('.tab:has-text("Editor")')
    await openFile(app, 'routes.py', 'ROUTES')
    await comment(app, 'One more.')
    await type(app, { key: 'Enter' })
    await command(app, 'Maestro: Send to Claude')
    await expect
      .poll(() => inGuest<string>(app, `document.querySelector('.notifications-toasts')?.textContent ?? ''`))
      .toContain("You've typed in Claude's prompt since the last send.")
    expect(await prompt()).toBe(`${second} thanks\n`)

    // Enter in Claude submits it; the comments it carried leave the editor.
    await window.click('.tab:has-text("Claude")')
    await window.locator('.xterm').first().click()
    await window.keyboard.press('Enter')
    await expect.poll(async () => promptFrom(await raw()).submitted.length).toBe(1)
    await window.click('.tab:has-text("Editor")')
    // routes.py's comment was never sent, so it stays.
    await expect
      .poll(() => inGuest<string>(app, `document.querySelector('.review-widget .comment-body')?.innerText ?? ''`))
      .toContain('One more.')
    await openFile(app, 'server.py', 'health')
    await expect.poll(() => inGuest<number>(app, `document.querySelectorAll('.review-widget').length`)).toBe(0)
  })

  test('comments on things that are not code can be edited and deleted from the list', async ({
    window,
    app,
    profileDir
  }) => {
    test.skip(!(await hasCodeServer()), 'code-server is not installed on this machine')
    test.setTimeout(240_000)
    const mod = process.platform === 'darwin' ? 'meta' : 'control'
    const raw = (): Promise<string> => readFile(join(profileDir, 'agent-input.log.raw'), 'utf8').catch(() => '')

    await window.click('[aria-label="New session in demo-api"]')
    await window.fill('#session-name', 'list edits')
    await window.click('.modal__actions .btn--primary')
    await expect(window.locator('.session-row__name').first()).toHaveText('list edits', { timeout: 30_000 })
    await window.click('.tab:has-text("Editor")')
    await expect(window.locator('webview')).toHaveCount(1, { timeout: 180_000 })
    await expect
      .poll(() => inGuest<boolean>(app, `!!document.querySelector('.monaco-workbench .part.sidebar')`), { timeout: 60_000 })
      .toBe(true)
    await pause(2000)

    const pickRow = async (name: string): Promise<void> => {
      await type(app, { key: 'C', modifiers: [mod, 'shift'] })
      await expect.poll(() => picking(app)).toBe(true)
      const at = await inGuest<{ x: number; y: number }>(
        app,
        `(() => {
          const r = [...document.querySelectorAll('.explorer-folders-view .monaco-list-row')]
            .find((n) => n.getAttribute('aria-label') === ${JSON.stringify(name)}).getBoundingClientRect()
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
        })()`
      )
      await app.evaluate(({ webContents }, { x, y }) => {
        const g = webContents.getAllWebContents().find((c) => c.getType() === 'webview')!
        g.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 })
        g.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 })
      }, at)
    }
    await pickRow('routes.py')
    await answerInput(app, 'Comment on routes.py', 'Too terse.')
    await pickRow('server.py')
    await answerInput(app, 'Comment on server.py', 'Drop this file.')

    const listed = (): Promise<string[]> =>
      inGuest<string[]>(
        app,
        `[...document.querySelectorAll('[id="workbench.view.explorer"] .pane')]
          .filter((p) => p.querySelector('.pane-header')?.textContent.includes('Comments for Claude'))
          .flatMap((p) => [...p.querySelectorAll('.monaco-list-row')].map((r) => r.textContent))`
      )
    await expect.poll(listed).toEqual([expect.stringContaining('Too terse.'), expect.stringContaining('Drop this file.')])

    const rowAction = (text: string, icon: string): Promise<boolean> =>
      inGuest<boolean>(
        app,
        `(() => {
          const row = [...document.querySelectorAll('.monaco-list-row')].find((r) => r.textContent.includes(${JSON.stringify(text)}))
          const action = row?.querySelector('.action-label.codicon-${icon}')
          action?.click()
          return !!action
        })()`
      )
    // Edit: the same box, filled in with what was said.
    expect(await rowAction('Too terse.', 'edit')).toBe(true)
    await expect
      .poll(() => inGuest<string>(app, `document.querySelector('.quick-input-widget input')?.value ?? ''`))
      .toBe('Too terse.')
    await type(app, { key: 'A', modifiers: [mod] })
    await type(app, { text: 'Name the routes.' })
    await type(app, { key: 'Enter' })
    await expect.poll(listed).toEqual([expect.stringContaining('Name the routes.'), expect.stringContaining('Drop this file.')])
    // Delete. Clicked again until it lands: the row is redrawn as the edit box closes.
    await expect
      .poll(async () => {
        await rowAction('Drop this file.', 'trash')
        return listed()
      })
      .toEqual([expect.stringContaining('Name the routes.')])

    await command(app, 'Maestro: Send to Claude')
    await expect.poll(async () => promptFrom(await raw()).prompt, { timeout: 15_000 }).toBe(
      'Review comments:\n\nroutes.py\nName the routes.'
    )
  })
})

test('Enter sends and Shift+Enter or Alt+Enter break the line in the new-session prompt', async ({ window }) => {
  await window.click('[aria-label="New session in demo-api"]')
  const field = window.locator('#session-name')
  await field.click()
  await window.keyboard.type('one')
  await window.keyboard.press('Shift+Enter')
  await window.keyboard.type('two')
  await window.keyboard.press('Alt+Enter')
  await window.keyboard.type('three')
  await expect(field).toHaveValue('one\ntwo\nthree')
  await expect(window.locator('.modal')).toBeVisible()
  await window.keyboard.press('Escape')
})

/** Opens the console and has it print these lines from the top of a cleared screen. */
async function printInConsole(window: Page, profileDir: string, lines: string[]): Promise<void> {
  await window.click('.tab[data-tab-key="console-1"]')
  await expect
    .poll(() => window.evaluate(() => document.activeElement?.closest('[data-pane-key]')?.getAttribute('data-pane-key')))
    .toBe('console-1')
  const done = join(profileDir, 'printed')
  await window.keyboard.type(`clear; printf '${lines.join('\\n')}\\n'; touch '${done}'`)
  await window.keyboard.press('Enter')
  await expect.poll(() => existsSync(done), { timeout: 15_000 }).toBe(true)
  await pause(500)
}

/** The middle of a row of the console, `chars` cells in. */
async function consoleCell(window: Page, row: number, chars: number): Promise<{ x: number; y: number }> {
  const box = (await window.locator('[data-pane-key="console-1"] .xterm-screen').boundingBox())!
  // Cell size from xterm's own cursor textarea, which it keeps one cell big.
  const cell = await window.locator('[data-pane-key="console-1"] .xterm-helper-textarea').evaluate((el) => ({
    w: parseFloat((el as HTMLElement).style.width),
    h: parseFloat((el as HTMLElement).style.height)
  }))
  return { x: box.x + cell.w * (chars + 0.5), y: box.y + cell.h * (row + 0.5) }
}

test.describe('console comments', () => {
  test.use({ stubs: { claude: RAW_CLAUDE } })

  test('output is picked, commented on, edited and sent, and leaves once submitted', async ({
    window,
    profileDir
  }) => {
    const raw = (): Promise<string> => readFile(join(profileDir, 'agent-input.log.raw'), 'utf8').catch(() => '')
    const prompt = async (): Promise<string> => promptFrom(await raw()).prompt
    const chord = process.platform === 'darwin' ? 'Meta+Shift+C' : 'Control+Shift+C'
    const field = window.locator('.console-composer textarea')
    const hint = window.locator('.console-pick__hint')
    const list = window.locator('.comments')

    await window.click('[aria-label="New session in demo-api"]')
    await window.fill('#session-name', 'console comments')
    await window.click('.modal__actions .btn--primary')
    await expect(window.locator('.session-row__name').first()).toHaveText('console comments', { timeout: 30_000 })
    await printInConsole(window, profileDir, ['alpha one', 'beta two', 'gamma three'])

    // Nothing selected: pick mode, which Esc ends, and a click takes the whole line.
    await window.keyboard.press(chord)
    await expect(hint).toBeVisible()
    await window.keyboard.press('Escape')
    await expect(hint).toHaveCount(0)
    await window.click('[aria-label="Comment for Claude"]')
    await expect(hint).toBeVisible()
    const beta = await consoleCell(window, 1, 2)
    await window.mouse.click(beta.x, beta.y)
    await expect(field).toBeFocused()
    await window.keyboard.type('Why two?')
    await window.screenshot({ path: test.info().outputPath('composer.png') })
    await window.keyboard.press('Enter')
    await expect(list).toContainText('beta two')
    await expect(window.locator('.console-mark')).toHaveCount(1)

    // The keyboard is back in the console, and a drag in pick mode takes just what it covers.
    await window.keyboard.press(chord)
    const from = await consoleCell(window, 0, 6)
    const to = await consoleCell(window, 1, 3)
    await window.mouse.move(from.x, from.y)
    await window.mouse.down()
    await window.mouse.move(to.x, to.y, { steps: 5 })
    await window.mouse.up()
    await window.keyboard.type('Merge these.')
    await window.keyboard.press('Enter')
    await expect(list.locator('.comments__row')).toHaveCount(2)
    await pause(600)
    await window.screenshot({ path: test.info().outputPath('list.png') })

    // Text already selected: straight to the box.
    const gamma = await consoleCell(window, 2, 2)
    await window.mouse.dblclick(gamma.x, gamma.y)
    await window.keyboard.press(chord)
    await expect(field).toBeFocused()
    await window.keyboard.type('Drop this.')
    await window.locator('.console-composer .btn:has-text("Send to Claude")').click()

    const target = 'output of console "Console"'
    const first = `Review comments:\n\n${target}\n> beta two\nWhy two?\n\n${target}\n> one\n> beta\nMerge these.\n\n${target}\n> gamma\nDrop this.`
    await expect.poll(prompt, { timeout: 15_000 }).toBe(first)
    await expect(window.locator('.tab.is-on:has-text("Claude")')).toBeVisible()
    await expect(list).toContainText('Press Enter there to send.')

    // Edited and deleted, then sent again: the prompt holds the new version only.
    await list.locator('[aria-label="Edit comment"]').first().click()
    await list.locator('textarea').fill('Rewritten.')
    await list.locator('textarea').press('Enter')
    await list.locator('[aria-label="Delete comment"]').nth(1).click()
    await expect(list).toContainText('Changed since the last send.')
    await list.locator('.btn:has-text("Send to Claude")').click()
    const second = `Review comments:\n\n${target}\n> beta two\nRewritten.\n\n${target}\n> gamma\nDrop this.`
    await expect.poll(prompt, { timeout: 15_000 }).toBe(second)
    // Over once the button is back: Claude has been brought forward by then.
    await expect(list.locator('.btn:has-text("Send to Claude")')).toBeEnabled()

    // Typed in since: held back, until asked to paste below.
    await window.locator('[data-pane-key="claude"] .xterm').click()
    await window.keyboard.type(' thanks ')
    await expect.poll(prompt).toBe(`${second} thanks `)
    await list.locator('.btn:has-text("Send to Claude")').click()
    await expect(list).toContainText("You've typed in Claude's prompt since the last send.")
    expect(await prompt()).toBe(`${second} thanks `)
    await list.locator('.btn:has-text("Paste below it")').click()
    await expect.poll(prompt, { timeout: 15_000 }).toBe(`${second} thanks ${second}`)
    // Over once the button is back: Claude has been brought forward by then.
    await expect(list.locator('.btn:has-text("Send to Claude")')).toBeEnabled()

    // Clicking a comment goes back to its console; submitting takes them all away.
    await list.locator('.comments__open').first().click()
    await expect(window.locator('.tab.is-on:has-text("Console")')).toBeVisible()
    await window.click('.tab[data-tab-key="claude"]')
    await window.locator('[data-pane-key="claude"] .xterm').click()
    await window.keyboard.press('Enter')
    await expect(list).toHaveCount(0)
    await expect(window.locator('.console-mark')).toHaveCount(0)
  })

  test.describe('beside the editor', () => {
    test.use({ editorExtensions: true })

    test('comments from the editor and a console share the prompt', async ({ window, app, profileDir }) => {
      test.skip(!(await hasCodeServer()), 'code-server is not installed on this machine')
      test.setTimeout(240_000)
      const raw = (): Promise<string> => readFile(join(profileDir, 'agent-input.log.raw'), 'utf8').catch(() => '')
      const prompt = async (): Promise<string> => promptFrom(await raw()).prompt

      await window.click('[aria-label="New session in demo-api"]')
      await window.fill('#session-name', 'both places')
      await window.click('.modal__actions .btn--primary')
      await expect(window.locator('.session-row__name').first()).toHaveText('both places', { timeout: 30_000 })
      await window.click('.tab:has-text("Editor")')
      await expect(window.locator('webview')).toHaveCount(1, { timeout: 180_000 })
      await expect
        .poll(() => inGuest<boolean>(app, `!!document.querySelector('.monaco-workbench .part.sidebar')`), { timeout: 60_000 })
        .toBe(true)
      await pause(2000)
      await openFile(app, 'routes.py', 'ROUTES')
      await comment(app, 'From the editor.')
      await type(app, { key: 'Enter' })
      await expect
        .poll(() => inGuest<string>(app, `document.querySelector('.review-widget .comment-body')?.innerText ?? ''`))
        .toContain('From the editor.')
      await command(app, 'Maestro: Send to Claude')
      await expect.poll(prompt, { timeout: 15_000 }).toContain('From the editor.')
      const editorOnly = await prompt()

      await printInConsole(window, profileDir, ['alpha one'])
      await window.click('[aria-label="Comment for Claude"]')
      const at = await consoleCell(window, 0, 2)
      await window.mouse.click(at.x, at.y)
      await window.keyboard.type('From the console.')
      await window.locator('.console-composer .btn:has-text("Send to Claude")').click()
      const both = `${editorOnly}\n\noutput of console "Console"\n> alpha one\nFrom the console.`
      await expect.poll(prompt, { timeout: 15_000 }).toBe(both)

      // And the other way round: the editor sending again keeps the console's.
      await window.click('.tab:has-text("Editor")')
      await command(app, 'Maestro: Send to Claude')
      await expect.poll(async () => (await raw()).split('From the editor.').length, { timeout: 15_000 }).toBe(4)
      await expect.poll(prompt, { timeout: 15_000 }).toBe(both)
    })
  })
})
