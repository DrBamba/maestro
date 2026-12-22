/*
 * Runs inside code-server, not Maestro — see compareExtension.ts, which puts it there.
 *
 * VS Code's own "Compare with…" on a graph commit only offers branches and tags. This adds the pair
 * its file explorer uses, "Select for Compare" then "Compare with Selected", for any two commits.
 *
 * The result is a source control of its own rather than a tree view. An extension's view can only
 * be added below the Graph; a source control is drawn inside Changes, with its list and tree modes.
 */
const vscode = require('vscode')
const { execFile } = require('node:child_process')

const SCHEME = 'maestro-compare'

/** Git's status letters, with the colours the Changes list already gives them. */
const STATUS = {
  A: { tooltip: 'Added', color: 'gitDecoration.addedResourceForeground' },
  C: { tooltip: 'Copied', color: 'gitDecoration.addedResourceForeground' },
  D: { tooltip: 'Deleted', color: 'gitDecoration.deletedResourceForeground' },
  M: { tooltip: 'Modified', color: 'gitDecoration.modifiedResourceForeground' },
  R: { tooltip: 'Renamed', color: 'gitDecoration.renamedResourceForeground' },
  T: { tooltip: 'Type changed', color: 'gitDecoration.modifiedResourceForeground' }
}

/** Parses `git diff --name-status -z`: a status, then one path, or two for a rename or copy. */
function parseNameStatus(out) {
  const fields = out.split('\0')
  const changes = []
  for (let i = 0; i + 1 < fields.length; ) {
    const status = fields[i++][0]
    const from = fields[i++]
    const to = status === 'R' || status === 'C' ? fields[i++] : from
    changes.push({ status, from, to })
  }
  return changes
}

function activate(context) {
  /** The commit "Select for Compare" was last used on. */
  let selected = null
  /** The comparison on screen: its source control, and each file's status letter by URI. */
  let open = null

  const gitApi = () => vscode.extensions.getExtension('vscode.git').exports.getAPI(1)

  const git = (root, args) =>
    new Promise((resolve, reject) => {
      execFile(
        gitApi().git.path,
        args,
        { cwd: root, maxBuffer: 256 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) reject(Object.assign(err, { message: stderr.trim() || err.message }))
          else resolve(stdout)
        }
      )
    })

  const decorations = new vscode.EventEmitter()

  const close = () => {
    open?.control.dispose()
    open = null
    void vscode.commands.executeCommand('setContext', 'maestro.compare.open', false)
  }

  const select = (sourceControl, commit) => {
    if (!sourceControl?.rootUri || !commit) return
    selected = { root: sourceControl.rootUri.fsPath, id: commit.id }
    void vscode.commands.executeCommand('setContext', 'maestro.compare.selected', true)
    vscode.window.setStatusBarMessage(`Selected ${commit.id.slice(0, 7)}`, 3000)
  }

  const compare = async (root, a, b) => {
    // Oldest on the left whichever was picked first. Diverged commits keep the order picked.
    const newerFirst = await git(root, ['merge-base', '--is-ancestor', b, a]).then(
      () => true,
      () => false
    )
    const [left, right] = newerFirst ? [b, a] : [a, b]
    const out = await git(root, ['diff', '--name-status', '-z', '-M', left, right, '--'])
    const changes = parseNameStatus(out)
    const [leftName, rightName] = [left.slice(0, 7), right.slice(0, 7)]
    if (changes.length === 0) {
      void vscode.window.showInformationMessage(`No changes between ${leftName} and ${rightName}.`)
      return
    }

    close()
    /*
     * A scheme of its own, not the files' real URIs. Those already belong to git, which would
     * decorate them with their status in the working tree. The root's last segment is what the
     * Changes view prints as the name.
     */
    const base = vscode.Uri.from({ scheme: SCHEME, path: `/${leftName} ↔ ${rightName}` })
    const control = vscode.scm.createSourceControl(SCHEME, 'Compare', base)
    control.inputBox.visible = false
    // Not work waiting to be committed, so not in the badge.
    control.count = 0

    const statuses = new Map()
    const api = gitApi()
    const at = (path, ref) => api.toGitUri(vscode.Uri.joinPath(vscode.Uri.file(root), path), ref)

    const group = control.createResourceGroup('files', 'Changed Files')
    group.resourceStates = changes.map(({ status, from, to }) => {
      const resourceUri = vscode.Uri.joinPath(base, to)
      statuses.set(resourceUri.toString(), status)
      const name = to.split('/').pop()
      // An added or deleted file has only one side, and opens as itself.
      const command =
        status === 'A'
          ? { command: 'vscode.open', arguments: [at(to, right), {}, `${name} (${rightName})`] }
          : status === 'D'
            ? { command: 'vscode.open', arguments: [at(from, left), {}, `${name} (${leftName})`] }
            : {
                command: 'vscode.diff',
                arguments: [at(from, left), at(to, right), `${name} (${leftName} ↔ ${rightName})`]
              }
      return {
        resourceUri,
        command: { title: 'Open Changes', ...command },
        decorations: { strikeThrough: status === 'D', tooltip: STATUS[status]?.tooltip }
      }
    })

    open = { control, statuses }
    decorations.fire(undefined)
    void vscode.commands.executeCommand('setContext', 'maestro.compare.open', true)
    void vscode.commands.executeCommand('workbench.scm.focus')
  }

  const compareWithSelected = async (sourceControl, commit) => {
    if (!sourceControl?.rootUri || !commit || !selected) return
    const root = sourceControl.rootUri.fsPath
    if (root !== selected.root) {
      void vscode.window.showErrorMessage('Those commits are in different repositories.')
      return
    }
    try {
      await compare(root, selected.id, commit.id)
    } catch (err) {
      void vscode.window.showErrorMessage(`Could not compare the commits: ${err.message}`)
    }
  }

  context.subscriptions.push(
    decorations,
    { dispose: close },
    vscode.commands.registerCommand('maestro.compare.select', select),
    vscode.commands.registerCommand('maestro.compare.withSelected', compareWithSelected),
    vscode.commands.registerCommand('maestro.compare.close', close),
    vscode.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: decorations.event,
      provideFileDecoration(uri) {
        if (uri.scheme !== SCHEME) return undefined
        const status = open?.statuses.get(uri.toString())
        const style = STATUS[status]
        return style
          ? new vscode.FileDecoration(status, style.tooltip, new vscode.ThemeColor(style.color))
          : undefined
      }
    })
  )
}

module.exports = { activate }
