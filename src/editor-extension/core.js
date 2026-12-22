// @ts-check
'use strict'

/*
 * The parts of the extension that do not need `vscode`, so the e2e suite can load them in plain
 * Node. Kept as CommonJS JavaScript: the extension host loads this file as-is, with no build step.
 */

/** Longest quote sent with a comment. Claude has the file; the quote only has to locate the spot. */
const QUOTE_LINES = 12

/** The staged copy, as the built-in git extension spells it: an empty ref, or `~` and a stage. */
function isIndexRef(ref) {
  return ref === '' || /^~\d*$/.test(ref)
}

function relative(file, root) {
  if (root && file.startsWith(root.endsWith('/') ? root : `${root}/`)) {
    return file.slice(root.length).replace(/^\/+/, '')
  }
  return file
}

/**
 * Which file, at which version, a document shows — or null for a document that is not code in
 * this worktree (output panels, settings, untitled buffers).
 *
 * `ref` is null for the working tree, `'index'` for the staged copy, and otherwise the commit or
 * ref name the URI carries. Two schemes carry one: the built-in git extension's `git:`, whose
 * query is JSON `{ path, ref }`, and Git Graph's `git-graph:`, whose query is base64 JSON
 * `{ filePath, commit, repo }`.
 *
 * @param {{ scheme: string, fsPath: string, query: string }} uri
 * @param {string} root the workspace folder
 * @returns {{ path: string, ref: string | null } | null}
 */
function locate(uri, root) {
  try {
    switch (uri.scheme) {
      case 'file':
      case 'vscode-remote':
        return { path: relative(uri.fsPath, root), ref: null }
      case 'git': {
        const q = JSON.parse(uri.query)
        if (typeof q.path !== 'string') return null
        const ref = typeof q.ref === 'string' ? q.ref : ''
        return { path: relative(q.path, root), ref: isIndexRef(ref) ? 'index' : ref }
      }
      case 'git-graph': {
        const q = JSON.parse(Buffer.from(uri.query, 'base64').toString('utf8'))
        if (typeof q.filePath !== 'string' || typeof q.commit !== 'string') return null
        const absolute = typeof q.repo === 'string' ? `${q.repo.replace(/\/+$/, '')}/${q.filePath}` : q.filePath
        return { path: relative(absolute, root), ref: q.commit }
      }
      default:
        return null
    }
  } catch {
    return null
  }
}

/**
 * The lines a comment is on, trimmed of the indentation they share and cut to {@link QUOTE_LINES}.
 *
 * @param {string[]} lines
 */
function quote(lines) {
  const kept = lines.slice(0, QUOTE_LINES)
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop()
  while (kept.length && !kept[0].trim()) kept.shift()
  const indents = kept.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)?.[0].length ?? 0)
  const shared = indents.length ? Math.min(...indents) : 0
  const out = kept.map((l) => l.slice(shared).replace(/\s+$/, ''))
  if (lines.length > QUOTE_LINES) out.push('…')
  return out.join('\n')
}

module.exports = { locate, quote, QUOTE_LINES }
