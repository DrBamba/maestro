import { join } from 'node:path'
import { test, expect } from './fixtures'

/**
 * A stand-in `git` that passes everything through to the real one, except that a clone first
 * reports a download stuck at 45% for a few seconds — long enough to read off the dialog.
 */
const GIT_STUB = `#!/bin/sh
self=$(cd "$(dirname "$0")" && pwd)
real=$(PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vx "$self" | paste -sd: -) command -v git)
for a in "$@"; do
  if [ "$a" = clone ]; then
    printf 'Receiving objects:  10%% (10/100)\\r' >&2
    sleep 1
    printf 'Receiving objects:  45%% (45/100)\\r' >&2
    sleep 4
    break
  fi
done
exec "$real" "$@"
`

test.use({ stubs: { git: GIT_STUB } })

test('a slow clone shows how far it has got', async ({ window, profileDir }) => {
  const source = join(profileDir, 'demo-repos', 'demo-web')
  const parent = join(profileDir, 'clones')

  await window.click('.sidebar__foot .btn--block')
  const dialog = window.locator('.modal')
  await expect(dialog.locator('.modal__title')).toHaveText('Add repo')
  await window.fill('#clone-source', source)
  await window.fill('#clone-parent', parent)
  const button = dialog.locator('.modal__actions .btn--primary')
  await expect(button).toBeEnabled()
  await button.click()

  await expect(button).toHaveText('Downloading 45%')
  await expect(dialog).toHaveCount(0, { timeout: 30_000 })
  const paths = await window.evaluate(() => window.maestro.snapshot().then((s) => s.repos.map((r) => r.path)))
  expect(paths.some((p) => p.endsWith('/clones/demo-web'))).toBe(true)
})
