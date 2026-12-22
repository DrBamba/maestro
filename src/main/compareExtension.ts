import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import manifest from './compareExtension/package.json?raw'
import source from './compareExtension/extension.js?raw'

const { publisher, name, version } = JSON.parse(manifest) as Record<string, string>
const ID = `${publisher}.${name}`

/**
 * Puts Maestro's own extension — comparing two commits from the Source Control graph, and the time
 * on each of its rows — into the embed's extensions directory.
 *
 * Written directly instead of through `--install-extension`, which wants a packed .vsix and a CLI
 * process. VS Code only loads what extensions.json lists, so the entry matters as much as the
 * files. Must run while no server is up: both would be writing that manifest.
 *
 * Bump the version in package.json whenever that file changes. VS Code caches the manifests it has
 * read until extensions.json changes, which only a new version makes happen.
 */
export async function installCompareExtension(extensionsDir: string): Promise<void> {
  const folder = `${ID}-${version}`
  const dir = join(extensionsDir, folder)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), manifest, 'utf8')
  await writeFile(join(dir, 'extension.js'), source, 'utf8')

  const listPath = join(extensionsDir, 'extensions.json')
  const raw = await readFile(listPath, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return '[]'
    throw err
  })
  // Unparseable throws, leaving the file alone: rewriting it would drop every other extension.
  const list = JSON.parse(raw) as Array<{
    identifier?: { id?: string }
    version?: string
    location?: { path?: string }
  }>
  const isOurs = (e: (typeof list)[number]): boolean => e.identifier?.id?.toLowerCase() === ID
  const ours = list.filter(isOurs)
  if (ours.length === 1 && ours[0].version === version && ours[0].location?.path === dir) return

  const entry = {
    identifier: { id: ID },
    version,
    location: { $mid: 1, path: dir, scheme: 'file' },
    relativeLocation: folder,
    metadata: { source: 'vsix', installedTimestamp: Date.now() }
  }
  const next = JSON.stringify([...list.filter((e) => !isOurs(e)), entry])
  await writeFile(`${listPath}.tmp`, next, 'utf8')
  await rename(`${listPath}.tmp`, listPath)
}
