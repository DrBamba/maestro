// @ts-check
'use strict'

/*
 * Review comments in the embedded editor, sent to the session's Claude.
 *
 * Two kinds of draft: comments on code, which are comment threads this controller owns, on a file
 * or either side of a diff; and comments on anything else — a commit, a file in the tree, words
 * in a preview — picked in Maestro's pick mode. Both are listed in the "Comments for Claude" view.
 *
 * "Send to Claude" posts every draft to Maestro, which pastes them into the session's Claude prompt
 * without submitting. They stay here, editable, until Maestro sees that prompt submitted; sending
 * again replaces what was pasted.
 *
 * Maestro passes its endpoint in the environment code-server is started with, and the extension
 * host inherits it. One code-server serves every session, so each request carries the workspace
 * folder and Maestro finds the session from that.
 */

const vscode = require('vscode')
const http = require('node:http')
const { locate, quote } = require('./core')

const PENDING_KEY = 'maestro.review.pending'
const IN_PROMPT = "In Claude's prompt"

/** @typedef {'draft' | 'inPrompt'} DraftState */

/** A comment in a code thread. VS Code reads these fields; `savedBody` is what Cancel goes back to. */
class CodeComment {
  /** @param {string} body @param {vscode.CommentThread} thread */
  constructor(body, thread) {
    this.body = body
    this.savedBody = body
    this.thread = thread
    this.mode = vscode.CommentMode.Preview
    // Every comment here is the user's, so the byline says where it stands instead.
    this.author = { name: 'Draft' }
    this.contextValue = 'draft'
  }
}

/**
 * Code threads, with where they sit in a diff and whether what they say is in Claude's prompt.
 *
 * @type {Map<vscode.CommentThread, { seq: number, state: DraftState, side: 'old' | 'new' | null, compare: { base: string | null, head: string | null } | null }>}
 */
const threads = new Map()

/**
 * Comments on something that is not code. `target` is Maestro's description of what was picked,
 * and `quote` the words selected in it, when that is what the comment is about.
 *
 * @type {Array<{ seq: number, state: DraftState, target: string, quote?: string, body: string }>}
 */
const notes = []
let seq = 0

/** Whether anything changed since the last send, so the prompt no longer matches. */
let stale = false

const changed = new vscode.EventEmitter()

function root() {
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ''
}

function count() {
  return threads.size + notes.length
}

function refresh() {
  void vscode.commands.executeCommand('setContext', PENDING_KEY, count() > 0)
  for (const [thread, info] of threads) {
    const state = info.state === 'inPrompt' ? IN_PROMPT : 'Draft'
    thread.label = 'Comment for Claude'
    // New objects: VS Code redraws a comment's byline only when the comment itself is new.
    if (thread.comments.some((c) => c instanceof CodeComment && c.author.name !== state)) {
      thread.comments = thread.comments.map((c) => {
        if (!(c instanceof CodeComment)) return c
        const next = Object.assign(Object.create(CodeComment.prototype), c)
        next.author = { name: state }
        return next
      })
    }
  }
  changed.fire(undefined)
}

/** Something was added, edited or removed: it is a draft again, and the prompt is behind. */
function touched(thread) {
  const info = thread && threads.get(thread)
  if (info) info.state = 'draft'
  if ([...threads.values(), ...notes].some((d) => d.state === 'inPrompt') || stale) stale = true
  refresh()
}

/** Set once the view exists: brings the list into sight, so a new comment is seen to be kept. */
let showList = () => {}

/** The diff tab showing this document, if any, and which side of it the document is. */
function diffContext(uri) {
  const key = uri.toString()
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const input = tab.input
      if (!(input instanceof vscode.TabInputTextDiff)) continue
      const side =
        input.original.toString() === key ? 'old' : input.modified.toString() === key ? 'new' : null
      if (!side) continue
      const base = locate(input.original, root())
      const head = locate(input.modified, root())
      return { side, compare: base && head ? { base: base.ref, head: head.ref } : null }
    }
  }
  return { side: null, compare: null }
}

const bodyText = (comment) => (typeof comment.body === 'string' ? comment.body : comment.body.value)

/** @param {vscode.CommentThread} thread @param {string} text */
function addComment(thread, text) {
  const body = text.trim()
  if (!body) return false
  thread.comments = [...thread.comments, new CodeComment(body, thread)]
  thread.contextValue = 'draft'
  // One comment per spot, edited in place: no reply box under it.
  thread.canReply = false
  thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
  const isNew = !threads.has(thread)
  if (isNew) threads.set(thread, { seq: seq++, state: 'draft', ...diffContext(thread.uri) })
  touched(thread)
  if (isNew) showList()
  return true
}

function dropThread(thread) {
  threads.delete(thread)
  thread.dispose()
}

async function documentFor(uri) {
  const key = uri.toString()
  return (
    vscode.workspace.textDocuments.find((d) => d.uri.toString() === key) ??
    (await vscode.workspace.openTextDocument(uri))
  )
}

/** A thread's lines, 1-based and inclusive; null for a thread on the whole file. */
function linesOf(thread) {
  const range = thread.range
  if (!range) return null
  // A selection dragged to the start of the next line does not include that line.
  const end =
    range.end.line > range.start.line && range.end.character === 0 ? range.end.line - 1 : range.end.line
  return { start: range.start.line + 1, end: end + 1 }
}

/** What is sent for one thread: where it is, what it says, and the code it is about. */
async function describe(thread, info) {
  const where = locate(thread.uri, root())
  if (!where) return null
  const lines = linesOf(thread)
  let quoted = ''
  if (lines) {
    try {
      const doc = await documentFor(thread.uri)
      const text = []
      for (let i = lines.start - 1; i < lines.end && i < doc.lineCount; i++) text.push(doc.lineAt(i).text)
      quoted = quote(text)
    } catch {
      // The quote only helps Claude find the spot; the line numbers still say where it is.
    }
  }
  return {
    kind: 'code',
    path: where.path,
    ref: where.ref,
    side: info.side,
    compare: info.compare,
    startLine: lines?.start ?? null,
    endLine: lines?.end ?? null,
    quote: quoted,
    body: thread.comments.map(bodyText).join('\n\n')
  }
}

const NOT_CONNECTED = 'This editor is not connected to Maestro. Reopen the Editor tab.'

/**
 * A request to Maestro's review endpoint, answered with its JSON.
 *
 * @param {'GET' | 'POST'} method
 * @param {string} path appended to the endpoint, e.g. `/pick`
 * @param {unknown} payload
 * @param {number} timeout
 * @returns {Promise<any>}
 */
function request(method, path, payload, timeout = 10_000) {
  const base = process.env.MAESTRO_REVIEW_URL
  const token = process.env.MAESTRO_REVIEW_TOKEN
  if (!base || !token) return Promise.resolve({ error: NOT_CONNECTED })
  const body = payload === undefined ? '' : JSON.stringify(payload)
  return new Promise((resolve) => {
    const req = http.request(
      base + path,
      {
        method,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          authorization: `Bearer ${token}`
        },
        timeout
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (text += chunk))
        res.on('end', () => {
          try {
            resolve(JSON.parse(text))
          } catch {
            resolve({ error: `Maestro answered ${res.statusCode}.` })
          }
        })
      }
    )
    req.on('timeout', () => req.destroy(new Error('timed out')))
    req.on('error', () => resolve({ error: 'Could not reach Maestro. Reopen the Editor tab.' }))
    req.end(body)
  })
}

let sending = false

async function send(force = false) {
  if (sending || count() === 0) return
  sending = true
  try {
    /** @type {Array<[number, unknown]>} */
    const ordered = []
    for (const [thread, info] of threads) {
      const described = await describe(thread, info)
      if (described) ordered.push([info.seq, described])
    }
    for (const note of notes) {
      ordered.push([note.seq, { kind: 'element', target: note.target, quote: note.quote, body: note.body }])
    }
    const comments = ordered.sort((a, b) => a[0] - b[0]).map(([, c]) => c)
    const result = await request('POST', '', { folder: root(), comments, force })
    if (result?.canForce) {
      const choice = await vscode.window.showWarningMessage(result.error, 'Paste Below It')
      if (choice) {
        sending = false
        await send(true)
      }
      return
    }
    if ('error' in result) {
      void vscode.window.showErrorMessage(result.error)
      return
    }
    for (const info of threads.values()) info.state = 'inPrompt'
    for (const note of notes) note.state = 'inPrompt'
    stale = false
    refresh()
  } finally {
    sending = false
  }
}

/** The prompt went to Claude: what was in it is done with. Anything changed since stays. */
function submitted() {
  for (const [thread, info] of [...threads]) if (info.state === 'inPrompt') dropThread(thread)
  for (let i = notes.length - 1; i >= 0; i--) if (notes[i].state === 'inPrompt') notes.splice(i, 1)
  stale = false
  refresh()
}

/** Asks Maestro for pick mode: the next click in this editor chooses what to comment on. */
async function pick() {
  const result = await request('POST', '/pick', { folder: root() })
  if (result && 'error' in result) void vscode.window.showErrorMessage(result.error)
}

function titleFor(target, quoteText) {
  const words = quoteText ? quoteText.replace(/\s+/g, ' ') : ''
  const shown = words.length > 60 ? `${words.slice(0, 59)}…` : words
  return shown ? `Comment on "${shown}" in ${target}` : `Comment on ${target}`
}

/** A comment on something picked that is not code, typed into the box at the top. */
async function commentOn(target, quoteText) {
  const body = await vscode.window.showInputBox({
    title: titleFor(target, quoteText),
    placeHolder: 'Comment for Claude',
    prompt: 'Enter adds it. Esc cancels.',
    ignoreFocusOut: true
  })
  if (!body || !body.trim()) return
  notes.push({ seq: seq++, state: 'draft', target, quote: quoteText, body: body.trim() })
  touched()
  showList()
}

async function editNote(note) {
  const body = await vscode.window.showInputBox({
    title: titleFor(note.target, note.quote),
    value: note.body,
    placeHolder: 'Comment for Claude',
    prompt: 'Enter saves it. Esc cancels.',
    ignoreFocusOut: true
  })
  if (body === undefined || !body.trim() || body.trim() === note.body) return
  note.body = body.trim()
  note.state = 'draft'
  touched()
}

function deleteNote(note) {
  const at = notes.indexOf(note)
  if (at >= 0) notes.splice(at, 1)
  touched()
}

// ── comment editing ───────────────────────────────────────────────────────────

/** @param {CodeComment} comment */
function setMode(comment, mode) {
  comment.mode = mode
  // Reassigned, so VS Code redraws the thread with the comment's new mode.
  comment.thread.comments = [...comment.thread.comments]
}

/** @param {CodeComment} comment */
function saveComment(comment) {
  const text = bodyText(comment).trim()
  if (!text) return deleteComment(comment)
  comment.body = text
  comment.savedBody = text
  setMode(comment, vscode.CommentMode.Preview)
  touched(comment.thread)
}

/** @param {CodeComment} comment */
function cancelEdit(comment) {
  comment.body = comment.savedBody
  setMode(comment, vscode.CommentMode.Preview)
}

/** @param {CodeComment} comment */
function deleteComment(comment) {
  const thread = comment.thread
  thread.comments = thread.comments.filter((c) => c !== comment)
  if (thread.comments.length === 0) dropThread(thread)
  touched(threads.has(thread) ? thread : undefined)
}

// ── the "Comments for Claude" view ───────────────────────────────────────────

/** @typedef {{ kind: 'thread', thread: vscode.CommentThread } | { kind: 'note', note: typeof notes[number] }} Item */

/** @type {vscode.TreeDataProvider<Item>} */
const tree = {
  onDidChangeTreeData: changed.event,
  getParent() {
    return undefined
  },
  getChildren(item) {
    if (item) return []
    /** @type {Array<[number, Item]>} */
    const all = [
      ...[...threads].map(([thread, info]) => /** @type {[number, Item]} */ ([info.seq, { kind: 'thread', thread }])),
      ...notes.map((note) => /** @type {[number, Item]} */ ([note.seq, { kind: 'note', note }]))
    ]
    return all.sort((a, b) => a[0] - b[0]).map(([, i]) => i)
  },
  getTreeItem(item) {
    if (item.kind === 'thread') {
      const { thread } = item
      const info = threads.get(thread)
      const where = locate(thread.uri, root())
      const lines = linesOf(thread)
      const label = `${where?.path ?? thread.uri.path}${lines ? `:${lines.start}${lines.end !== lines.start ? `-${lines.end}` : ''}` : ''}`
      const body = thread.comments.map(bodyText).join(' · ')
      const treeItem = new vscode.TreeItem(label)
      treeItem.description = body
      treeItem.tooltip = info?.state === 'inPrompt' ? `${body}\n\n${IN_PROMPT}` : body
      treeItem.iconPath = new vscode.ThemeIcon(info?.state === 'inPrompt' ? 'send' : 'comment')
      treeItem.contextValue = 'thread'
      treeItem.command = { command: 'maestro.review.reveal', title: 'Show', arguments: [item] }
      return treeItem
    }
    const { note } = item
    const treeItem = new vscode.TreeItem(note.quote ? `"${note.quote.replace(/\s+/g, ' ')}" in ${note.target}` : note.target)
    treeItem.description = note.body
    treeItem.tooltip = note.state === 'inPrompt' ? `${note.body}\n\n${IN_PROMPT}` : note.body
    treeItem.iconPath = new vscode.ThemeIcon(note.state === 'inPrompt' ? 'send' : 'comment')
    treeItem.contextValue = 'note'
    treeItem.command = { command: 'maestro.review.edit', title: 'Edit', arguments: [item] }
    return treeItem
  }
}

/** Opens the file at a thread and unfolds the thread there. */
async function reveal(thread) {
  thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded
  const range = thread.range ?? new vscode.Range(0, 0, 0, 0)
  await vscode.window.showTextDocument(thread.uri, { selection: new vscode.Range(range.start, range.start) })
}

/**
 * What Maestro has to tell this editor, over a request it holds open until there is something to
 * say: a pick on code (the cursor or selection is already there, so the comment box opens on it),
 * a pick on anything else, described, or the prompt holding the comments having been submitted.
 */
let listening = true
async function listen() {
  while (listening) {
    const reply = await request('GET', `/events?folder=${encodeURIComponent(root())}`, undefined, 60_000)
    if (!listening) return
    if (!reply || 'error' in reply) {
      await new Promise((r) => setTimeout(r, 5_000))
      continue
    }
    const event = reply.event
    if (event?.kind === 'code') void vscode.commands.executeCommand('workbench.action.addComment')
    else if (event?.kind === 'submitted') submitted()
    else if (event?.kind === 'element' && typeof event.target === 'string') {
      void commentOn(event.target, typeof event.quote === 'string' ? event.quote : undefined)
    }
  }
}

/** @param {vscode.ExtensionContext} context */
function activate(context) {
  const controller = vscode.comments.createCommentController('maestro.review', 'Claude')
  controller.options = { placeHolder: 'Comment for Claude', prompt: 'Comment for Claude' }
  controller.commentingRangeProvider = {
    provideCommentingRanges(document) {
      if (!locate(document.uri, root())) return []
      return [new vscode.Range(0, 0, Math.max(0, document.lineCount - 1), 0)]
    }
  }

  const view = vscode.window.createTreeView('maestro.review.drafts', { treeDataProvider: tree })
  const describeView = () => {
    const inPrompt = [...threads.values(), ...notes].some((d) => d.state === 'inPrompt')
    view.message = stale && inPrompt
      ? 'Changed since the last send. Send again to update Claude’s prompt.'
      : inPrompt
        ? 'In Claude’s prompt. Press Enter there to send.'
        : undefined
  }
  changed.event(describeView)
  // A view an extension adds starts collapsed at the foot of the explorer. Opened, not focused:
  // the keyboard stays where the user was.
  showList = () => {
    if (view.visible) return
    // After the view's `when` has caught up with the new comment, or there is nothing to show yet.
    setTimeout(() => {
      const first = tree.getChildren()?.[0]
      if (first && !view.visible) void view.reveal(first, { select: false, focus: false, expand: true })
    }, 300)
  }

  context.subscriptions.push(
    controller,
    view,
    vscode.commands.registerCommand('maestro.review.add', (reply) => {
      if (!addComment(reply.thread, reply.text) && reply.thread.comments.length === 0) {
        reply.thread.dispose()
      }
    }),
    vscode.commands.registerCommand('maestro.review.sendReply', async (reply) => {
      addComment(reply.thread, reply.text)
      if (reply.thread.comments.length === 0) reply.thread.dispose()
      await send()
    }),
    vscode.commands.registerCommand('maestro.review.send', () => send()),
    vscode.commands.registerCommand('maestro.review.editComment', (comment) =>
      setMode(comment, vscode.CommentMode.Editing)
    ),
    vscode.commands.registerCommand('maestro.review.saveComment', saveComment),
    vscode.commands.registerCommand('maestro.review.cancelEdit', cancelEdit),
    vscode.commands.registerCommand('maestro.review.deleteComment', deleteComment),
    vscode.commands.registerCommand('maestro.review.reveal', (item) => reveal(item.thread)),
    vscode.commands.registerCommand('maestro.review.edit', async (item) => {
      if (item.kind === 'note') return editNote(item.note)
      await reveal(item.thread)
      const first = item.thread.comments[0]
      if (first) setMode(first, vscode.CommentMode.Editing)
    }),
    vscode.commands.registerCommand('maestro.review.delete', (item) => {
      if (item.kind === 'note') return deleteNote(item.note)
      dropThread(item.thread)
      touched()
    }),
    vscode.commands.registerCommand('maestro.review.discardAll', () => {
      for (const thread of [...threads.keys()]) dropThread(thread)
      notes.length = 0
      touched()
    }),
    vscode.commands.registerCommand('maestro.review.pick', pick)
  )
  refresh()
  if (root()) void listen()
}

function deactivate() {
  listening = false
}

module.exports = { activate, deactivate }
