import type { ElectronApplication, Page } from '@playwright/test'
import { test, expect } from './fixtures'

/**
 * Maestro can be replaced while it runs — the window reloaded, or the whole app relaunched onto a
 * newer build — without touching the agents working inside it. These prove that from the agent's
 * side: the stub logs one `ARGS:` line per process it starts, so a count of one after the swap
 * means the same Claude carried on, and what is typed afterwards shows it is still connected.
 */

async function createSession(window: Page, name: string, repo = 'demo-api'): Promise<void> {
  await window.click(`[aria-label="New session in ${repo}"]`)
  await window.fill('#session-name', name)
  await window.click('.modal__actions .btn--primary')
  await expect(window.locator('.session-row.is-active .session-row__name')).toHaveText(name, { timeout: 30_000 })
}

function activeClass(window: Page): Promise<string> {
  return window.evaluate(() => document.activeElement?.className ?? '')
}

function starts(log: string): number {
  return log.split('\n').filter((line) => line.startsWith('ARGS:')).length
}

async function typeToClaude(window: Page, text: string): Promise<void> {
  await window.click('.tab:has-text("Claude")')
  // The tab button keeps focus after the click; the terminal takes it when clicked into.
  await window.locator('.session:visible .term:visible').first().click()
  await expect.poll(() => activeClass(window), { timeout: 15_000 }).toContain('xterm-helper-textarea')
  await window.keyboard.type(text)
  await window.keyboard.press('Enter')
}

test('reloading the window keeps Claude running and reconnects to it', async ({
  window,
  agentLog
}) => {
  await createSession(window, 'survives reload')
  await typeToClaude(window, 'before the reload')
  await expect.poll(agentLog, { timeout: 15_000 }).toContain('before the reload')

  await window.reload()
  await window.waitForSelector('.sidebar__scroll', { timeout: 20_000 })

  await typeToClaude(window, 'after the reload')
  await expect.poll(agentLog, { timeout: 15_000 }).toContain('after the reload')
  expect(starts(await agentLog())).toBe(1)
})

test('replacing the app keeps Claude running, and its consoles and panes', async ({
  window,
  agentLog,
  relaunch
}) => {
  await createSession(window, 'survives relaunch')
  await typeToClaude(window, 'before the relaunch')
  await expect.poll(agentLog, { timeout: 15_000 }).toContain('before the relaunch')

  // A renamed second console, so there is something beyond the defaults to put back.
  await window.click('.tab:has-text("Console")')
  await window.click('[aria-label="New console"]')
  await expect(window.locator('.tab:has-text("Console 2")')).toHaveCount(1)
  await window.locator('.tab:has-text("Console 2")').dblclick()
  await window.fill('.tab__rename', 'server')
  await window.keyboard.press('Enter')
  await expect(window.locator('.tab:has-text("server")')).toHaveCount(1)
  // A kill gives the window no chance to save on the way out, so wait for the rename to be kept.
  await expect
    .poll(() => window.evaluate(() => window.maestro.snapshot().then((s) => JSON.stringify(s.windowState))))
    .toContain('"label":"server"')

  const next = await relaunch(undefined, 'kill')

  await expect(next.locator('.tab:has-text("server")')).toHaveCount(1, { timeout: 15_000 })
  // No launcher asking how to start: the Claude that was running is simply shown again.
  await expect(next.locator('.launcher')).toHaveCount(0)
  await typeToClaude(next, 'after the relaunch')
  await expect.poll(agentLog, { timeout: 15_000 }).toContain('after the relaunch')
  expect(starts(await agentLog())).toBe(1)
})

test('quitting still ends Claude', async ({ window, agentLog, relaunch }) => {
  await createSession(window, 'quit ends it')
  await typeToClaude(window, 'before quitting')
  await expect.poll(agentLog, { timeout: 15_000 }).toContain('before quitting')

  const next = await relaunch()
  await next.click('.session-row:has-text("quit ends it")')
  // A fresh start of the same conversation — a second process, not the first one reattached.
  await expect.poll(async () => starts(await agentLog()), { timeout: 15_000 }).toBe(2)
})

test('reloading with many sessions open keeps the shown terminal drawn', async ({ window }) => {
  test.setTimeout(180_000)
  // More terminals than Chromium keeps WebGL contexts for, which is about sixteen.
  for (let i = 0; i < 10; i++) {
    await window.click('[aria-label="New session in demo-api"]')
    await window.fill('#session-name', `busy ${i}`)
    await window.click('.modal__actions .btn--primary')
    await expect(window.locator(`.session-row__name:text-is("busy ${i}")`)).toHaveCount(1, { timeout: 30_000 })
    await window.click('.session:visible .tab:has-text("Console")')
    await window.click('.session:visible .tab:has-text("Claude")')
  }
  await window.click('.session-row:has-text("busy 3")')

  const lost: string[] = []
  window.on('console', (message) => {
    if (/Too many active WebGL contexts|webglcontextlost/.test(message.text())) lost.push(message.text())
  })
  await window.reload()
  await window.waitForSelector('.sidebar__scroll', { timeout: 20_000 })
  await expect(window.locator('.session:visible .term:visible')).toHaveCount(1, { timeout: 15_000 })
  // Long enough for a dropped context to be reported, which xterm waits three seconds to do.
  await window.waitForTimeout(4000)

  expect(lost).toEqual([])
  // Only what is on screen holds a context.
  expect(await window.locator('.xterm canvas').count()).toBeLessThanOrEqual(4)
})

/** Every size a terminal's process is told from here on, as `cols x rows`. */
async function recordSizes(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await app.evaluate(({ ipcMain }) => {
    const sizes: string[] = []
    ;(globalThis as unknown as { sizes: string[] }).sizes = sizes
    ipcMain.on('pty:resize', (_e, _id: string, cols: number, rows: number) => sizes.push(`${cols}x${rows}`))
  })
  return () => app.evaluate(() => (globalThis as unknown as { sizes: string[] }).sizes.splice(0))
}

const jumpTo = async (window: Page, place: number): Promise<void> => {
  await window.keyboard.press(`ControlOrMeta+${place}`)
  await expect(window.locator('.session-row').nth(place - 1)).toHaveClass(/is-active/)
  await window.waitForTimeout(800)
}

/*
 * A terminal nobody is looking at cannot be measured, and used to come back at 80x24: its output was
 * replayed at the wrong width, its process redrew to match, and jumping to it resized it twice more.
 */
test('a terminal reattached out of sight keeps its size, and jumping to it changes nothing', async ({
  app,
  window
}) => {
  const sizes = await recordSizes(app)
  // Heights a few pixels apart, so one lands where a slightly taller footer would cost a row.
  for (const height of [800, 806, 812]) {
    await app.evaluate(({ BrowserWindow }, h) => BrowserWindow.getAllWindows()[0].setSize(1300, h), height)
    if (height === 800) {
      await createSession(window, 'jump one')
      await createSession(window, 'jump two')
    }
    await jumpTo(window, 1)
    await jumpTo(window, 2)
    await sizes()

    await window.reload()
    await window.waitForSelector('.sidebar__scroll', { timeout: 20_000 })
    await window.waitForTimeout(2000)
    const reattached = await sizes()
    expect(reattached.length).toBeGreaterThan(0)
    // Both at one width: the hidden one's is the visible one's.
    expect(new Set(reattached.map((size) => size.split('x')[0])).size).toBe(1)

    await jumpTo(window, 1)
    await jumpTo(window, 2)
    expect(await sizes()).toEqual([])
  }
})

test('hiding a terminal gives its WebGL context back', async ({ window }) => {
  await createSession(window, 'first')
  await createSession(window, 'second')
  // The hidden one is on xterm's DOM renderer, which draws rows. A failed handover leaves neither.
  const hidden = window.locator('main.session').first().locator('.term').first()
  await expect(hidden.locator('.xterm-rows')).toHaveCount(1)
  await expect(hidden.locator('canvas')).toHaveCount(0)
})

test.describe('sizes as the process sees them', () => {
  // Writes down its terminal's size at the start and on every change, as `rows cols`.
  test.use({
    stubs: {
      claude: `#!/usr/bin/perl
sub note { system('stty size >> "$MAESTRO_E2E_LOG"') }
$SIG{WINCH} = \\&note;
$| = 1;
print "x" x 60, "\\n";
note();
sleep 1 while 1;
`
    }
  })

  test('a terminal out of sight keeps its width when the app is replaced', async ({
    window,
    agentLog,
    relaunch
  }) => {
    await createSession(window, 'swap one')
    await createSession(window, 'swap two')
    const widths = async (): Promise<string[]> =>
      (await agentLog()).trim().split('\n').map((line) => line.split(' ')[1])
    await expect.poll(async () => (await widths()).length).toBeGreaterThanOrEqual(2)
    await window.waitForTimeout(1000)
    const before = (await widths()).length

    const next = await relaunch(undefined, 'kill')
    // Reattaching nudges each process to repaint, so both have something new to say.
    await expect.poll(async () => (await widths()).length, { timeout: 15_000 }).toBeGreaterThanOrEqual(before + 4)
    await jumpTo(next, 1)
    await jumpTo(next, 2)
    expect(new Set(await widths()).size).toBe(1)
  })
})
