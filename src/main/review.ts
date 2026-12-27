import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { WebContents } from 'electron'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { relative, isAbsolute } from 'node:path'
import { store } from './store'
import { ptys } from './pty'
import { agentStates } from './agentState'
import { commitBySubject, shortCommit } from './git'
import { cancelPick, guestFor, pick, type PickedThing } from './picker'
import { pasteChunks } from '@shared/paste'
import type { ElementComment, ReviewResult, Session } from '@shared/types'

/**
 * Review comments from the embedded editor, delivered to a session's Claude.
 *
 * Maestro's editor extension (src/editor-extension) posts the drafts here. This finds the session
 * from the workspace folder, formats the comments as one message, and pastes it into the Claude
 * prompt without submitting it — the user reads it there and presses Enter.
 *
 * Comments on console output come from Maestro's own window instead, and share the one paste.
 *
 * It also runs pick mode for the extension: the next click in the editor chooses what to comment
 * on, and what was chosen goes back to the extension over a request held open for it.
 *
 * Bound to loopback with a per-run token, passed to code-server in its environment: the endpoint
 * types into a terminal, so nothing but our own extension host may reach it.
 */

/** A comment on code: a line range in a file, at some version of it. */
export interface CodeComment {
  kind?: 'code'
  path: string
  /** null for the working tree, 'index' for the staged copy, otherwise a commit or ref name. */
  ref: string | null
  /** Which side of a diff the comment is on, when it was made in one. */
  side: 'old' | 'new' | null
  /** Both sides of that diff, by ref — null standing for the working tree. */
  compare: { base: string | null; head: string | null } | null
  /** 1-based and inclusive; null for a comment on the whole file. */
  startLine: number | null
  endLine: number | null
  quote: string
  body: string
}

export type ReviewComment = CodeComment | ElementComment

export interface ReviewRequest {
  folder: string
  comments: ReviewComment[]
}

const SHA = /^[0-9a-f]{7,40}$/i

/** A ref as a reader wants it: a commit stays a commit, a name gains the commit it means now. */
async function refLabel(cwd: string, ref: string | null, cache: Map<string, string>): Promise<string> {
  if (ref === null) return 'working tree'
  if (ref === 'index') return 'staged'
  const known = cache.get(ref)
  if (known) return known
  const short = await shortCommit(cwd, ref)
  const label = SHA.test(ref) ? (short ?? ref.slice(0, 7)) : short ? `${ref} (${short})` : ref
  cache.set(ref, label)
  return label
}

function compareKey(c: CodeComment['compare']): string {
  return c ? `${c.base ?? ''}\0${c.head ?? ''}` : ''
}

const isElement = (c: ReviewComment): c is ElementComment => c.kind === 'element'

/** The comments as one message, in the order they were left. */
export async function formatReview(cwd: string, comments: ReviewComment[]): Promise<string> {
  const cache = new Map<string, string>()
  const label = (ref: string | null): Promise<string> => refLabel(cwd, ref, cache)

  const keys = new Set(comments.map((c) => (isElement(c) ? '' : compareKey(c.compare))))
  const first = comments[0]
  const shared = keys.size === 1 && first && !isElement(first) ? first.compare : null
  let header = 'Review comments:'
  if (shared) {
    const base = await label(shared.base)
    const head = await label(shared.head)
    header =
      shared.base !== null && shared.head !== null
        ? `Review comments on ${base}..${head}:`
        : `Review comments on ${base} vs ${head}:`
  }

  const blocks: string[] = []
  for (const c of comments) {
    if (isElement(c)) {
      const quote = c.quote ? c.quote.split('\n').map((l) => `> ${l}`.trimEnd()) : []
      blocks.push([c.target, ...quote, c.body.trim()].join('\n'))
      continue
    }
    let where = c.path
    if (c.startLine !== null) {
      where += `:${c.startLine}`
      if (c.endLine !== null && c.endLine !== c.startLine) where += `-${c.endLine}`
    }
    // Which version, when it is not simply the file as it is now, and which side of a diff.
    const notes: string[] = []
    if (c.ref !== null || c.side) notes.push(await label(c.ref))
    if (c.side) notes.push(`${c.side} side`)
    if (notes.length) where += ` (${notes.join(', ')})`

    const lines = [where]
    if (c.quote) lines.push(...c.quote.split('\n').map((l) => `> ${l}`.trimEnd()))
    lines.push(c.body.trim())
    blocks.push(lines.join('\n'))
  }
  return [header, ...blocks].join('\n\n')
}

/** Strips anything that could end the paste early or reach the terminal as a control sequence. */
function pasteable(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
}

/** Where comments are written, each place holding its own drafts. */
type ReviewSource = 'editor' | 'console'

/**
 * Comments pasted into a Claude prompt and not yet submitted, by session: how much was pasted, so
 * an update can take exactly that back out, and whether the user has touched the prompt since.
 */
interface InPrompt {
  folder: string
  /** What was pasted, by where it was written: a send from one place keeps the other's comments. */
  comments: Map<ReviewSource, ReviewComment[]>
  length: number
  touched: boolean
}
const inPrompt = new Map<string, InPrompt>()

type Delivered = (sessionId: string) => void

export interface DeliverOptions {
  /** Paste even though the user has typed in the prompt since the last paste, leaving it there. */
  force?: boolean
}

export async function deliverReview(
  request: ReviewRequest & DeliverOptions,
  onDelivered: Delivered
): Promise<ReviewResult> {
  const session = store.sessions.find((s) => !s.archived && s.worktreePath === request.folder)
  if (!session) return { error: 'This folder is not a Maestro session.' }
  const comments = Array.isArray(request.comments) ? request.comments : []
  return deliver(session, 'editor', comments, request, onDelivered)
}

async function deliver(
  session: Session,
  source: ReviewSource,
  comments: ReviewComment[],
  options: DeliverOptions,
  onDelivered: Delivered
): Promise<ReviewResult> {
  if (comments.length === 0) return { error: 'There are no comments to send.' }

  const claude = ptys.liveClaude(session.id)
  if (!claude) return { error: 'Claude is not running in this session. Start it, then send again.' }
  if (agentStates.get(session.id) === 'attention') {
    return { error: 'Claude is waiting on you. Answer it, then send again.' }
  }

  const prior = inPrompt.get(session.id)
  if (prior?.touched && !options.force) {
    return { error: "You've typed in Claude's prompt since the last send.", canForce: true }
  }

  // What the last paste holds from the other place stays in this one, which replaces it.
  const all = new Map(prior && !prior.touched ? prior.comments : [])
  all.set(source, comments)
  const text = pasteable(await formatReview(session.worktreePath, [...all.values()].flat()))
  // The last version comes out first, character for character, so the prompt holds one copy.
  if (prior && !prior.touched) ptys.write(claude, '\x7f'.repeat(prior.length))
  // On record before the paste goes in, so typing while it does is noticed.
  inPrompt.set(session.id, {
    folder: session.worktreePath,
    comments: all,
    length: Array.from(text).length,
    touched: false
  })
  // Bracketed pastes, so newlines land in the prompt instead of submitting it, and small ones, so
  // the text shows. Spaced out, so Claude Code reads each as a paste of its own.
  const chunks = pasteChunks(text)
  for (const chunk of chunks) {
    ptys.write(claude, `\x1b[200~${chunk}\x1b[201~`)
    await delay(30)
  }
  onDelivered(session.id)
  return { ok: true }
}

/** Terminal reports that are not the user editing the prompt: focus in and out, mouse. */
// eslint-disable-next-line no-control-regex
const NOT_TYPING = /^(\x1b\[[IO]|\x1b\[<[\d;]+[Mm]|\x1b\[M[\s\S]{3})+$/

/**
 * What the user typed into a Claude terminal, as it goes past. Typing after a paste makes it
 * unsafe to take the paste back out; Enter means the comments went to Claude.
 */
export function noteClaudeInput(sessionId: string, data: string): void {
  const pasted = inPrompt.get(sessionId)
  if (!pasted || NOT_TYPING.test(data)) return
  // A bare Enter submits; Esc-Enter is Claude Code's new line.
  if (/(^|[^\x1b])\r/.test(data)) {
    submitted(sessionId)
    return
  }
  pasted.touched = true
}

function submitted(sessionId: string): void {
  // Told even with no paste on record: an update replaces this process, not the window's drafts.
  reviewEndpoint.onSubmitted(sessionId)
  const pasted = inPrompt.get(sessionId)
  if (!pasted) return
  inPrompt.delete(sessionId)
  editorEvents.emit(pasted.folder, { kind: 'submitted' })
}

// A turn starting is the other sign the prompt went in — Enter pressed some way we did not see.
agentStates.on('state', (sessionId: string, status: { state: string }) => {
  if (status.state === 'working') submitted(sessionId)
})

const quoted = (s: string): string => `"${s.replace(/"/g, "'")}"`

/**
 * What was picked, in words for Claude: a commit by its hash, a file by its path, and anything
 * else by its label and the part of the workbench it was in.
 */
export async function describeTarget(folder: string, picked: PickedThing): Promise<string> {
  if (picked.kind === 'commit') {
    const short = picked.commit ? ((await shortCommit(folder, picked.commit)) ?? picked.commit.slice(0, 8)) : null
    return short ? `commit ${short} ${quoted(picked.label)}` : `commit ${quoted(picked.label)}`
  }
  if (picked.kind === 'ref') return `branch ${picked.label}`

  if (picked.path) return picked.path
  // A row that names a path in this worktree — the file tree, an open tab, a changed file.
  if (picked.title && isAbsolute(picked.title)) {
    const rel = relative(folder, picked.title)
    if (rel && !rel.startsWith('..')) return rel
  }
  // The Source Control graph labels a commit "<subject>, <author>"; find its hash.
  if (/source control/i.test(picked.area) && /graph/i.test(picked.area)) {
    const subject = picked.label.includes(', ') ? picked.label.slice(0, picked.label.lastIndexOf(', ')) : picked.label
    const hash = (await commitBySubject(folder, subject)) ?? (await commitBySubject(folder, picked.label))
    if (hash) return `commit ${hash} ${quoted(subject)}`
  }
  const label = quoted(picked.label || 'this')
  return picked.area ? `${label} in ${picked.area}` : label
}

type PickEvent = { kind: 'code' } | { kind: 'element'; target: string; quote?: string } | { kind: 'submitted' }

/**
 * Pick results on their way to the extension. Each editor holds a request open here; an event
 * answers it at once, or waits briefly for the next one if none is open at that moment.
 */
class PickEvents {
  private waiting = new Map<string, Set<ServerResponse>>()
  private queued = new Map<string, { event: PickEvent; at: number }>()

  wait(folder: string, res: ServerResponse): void {
    const queued = this.queued.get(folder)
    this.queued.delete(folder)
    if (queued && Date.now() - queued.at < 10_000) return answer(res, { event: queued.event })
    const set = this.waiting.get(folder) ?? new Set()
    this.waiting.set(folder, set)
    set.add(res)
    const timer = setTimeout(() => {
      set.delete(res)
      answer(res, { event: null })
    }, 25_000)
    res.on('close', () => {
      clearTimeout(timer)
      set.delete(res)
    })
  }

  emit(folder: string, event: PickEvent): void {
    const set = this.waiting.get(folder)
    if (!set || set.size === 0) {
      this.queued.set(folder, { event, at: Date.now() })
      return
    }
    for (const res of set) answer(res, { event })
    set.clear()
  }
}

const editorEvents = new PickEvents()

function answer(res: ServerResponse, body: unknown, status = 200): void {
  if (res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Starts pick mode in the editor showing this folder. Returns once it is running; what is picked
 * goes to the extension. Asking again while it runs cancels it.
 */
export function startPick(folder: string): ReviewResult {
  const guest = guestFor(folder)
  if (!guest) return { error: 'The editor is still loading. Try again in a moment.' }
  void pick(guest).then(async (picked) => {
    if (!picked) return
    if (guest.isDestroyed()) return
    guest.focus()
    if (picked.kind === 'code') {
      // The click or drag went through to the editor, which has put the cursor or the selection
      // where the user meant. Its own mouseup lands just after ours.
      await delay(100)
      editorEvents.emit(folder, { kind: 'code' })
      return
    }
    if (picked.kind === 'text') {
      // Words picked from plain text: the quote says what, so the target only says where.
      const within = picked.within
      const target =
        within.kind === 'item' && within.fromText
          ? within.area || 'the editor'
          : await describeTarget(folder, within)
      editorEvents.emit(folder, { kind: 'element', target, quote: picked.text })
      return
    }
    editorEvents.emit(folder, { kind: 'element', target: await describeTarget(folder, picked) })
  })
  return { ok: true }
}

/** ⌘⇧C, or Ctrl+Shift+C off a Mac: comment on the selected code, or pick something to. */
export function isCommentChord(
  input: { code: string; shift: boolean; meta: boolean; control: boolean; alt: boolean },
  mac: boolean
): boolean {
  const command = mac ? input.meta && !input.control : input.control && !input.meta
  return command && input.shift && !input.alt && input.code === 'KeyC'
}

/**
 * The chord, pressed anywhere in an editor. Taken by main rather than bound inside VS Code, because
 * a view in an iframe of its own — Git Graph — keeps its keys from the workbench.
 */
/** Esc in an editor in pick mode ends it, wherever in the editor the keyboard is. */
export function cancelPickIn(guest: WebContents): boolean {
  return cancelPick(guest)
}

export async function commentChord(guest: WebContents): Promise<void> {
  let folder: string | null = null
  try {
    folder = new URL(guest.getURL()).searchParams.get('folder')
  } catch {
    return
  }
  if (!folder) return
  // Code selected in the editor that has the keyboard: comment on exactly that.
  const selected = await guest
    .executeJavaScript(
      `(() => {
        const active = document.activeElement
        const editor = active?.closest('.monaco-editor')
        return !!editor && !active.closest('.zone-widget') && !!editor.querySelector('.selected-text')
      })()`
    )
    .catch(() => false)
  if (selected) editorEvents.emit(folder, { kind: 'code' })
  else startPick(folder)
}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('too large'))
        req.destroy()
      } else chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

class ReviewEndpoint {
  private server: Server | null = null
  private starting: Promise<{ url: string; token: string }> | null = null
  private readonly token = randomBytes(24).toString('hex')
  private onDelivered: Delivered = () => {}
  /** Called with the session when the prompt holding its comments may have gone to Claude. */
  onSubmitted: (sessionId: string) => void = () => {}

  /** Called with the session whenever comments reach its Claude, so the window can show it. */
  setDeliveredHandler(handler: Delivered): void {
    this.onDelivered = handler
  }

  /** Comments on console output, from Maestro's own window. */
  sendConsole(sessionId: string, comments: ElementComment[], force: boolean): Promise<ReviewResult> {
    const session = store.session(sessionId)
    if (!session) return Promise.resolve({ error: 'Session not found.' })
    return deliver(session, 'console', comments, { force }, this.onDelivered)
  }

  private authorized(req: IncomingMessage): boolean {
    const given = Buffer.from(req.headers.authorization ?? '')
    const wanted = Buffer.from(`Bearer ${this.token}`)
    return given.length === wanted.length && timingSafeEqual(given, wanted)
  }

  /** The address and token for code-server's environment. Starts the listener once. */
  ensure(): Promise<{ url: string; token: string }> {
    if (this.starting) return this.starting
    this.starting = new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const route = `${req.method} ${url.pathname}`
        if (!['POST /review', 'POST /review/pick', 'GET /review/events'].includes(route)) {
          return answer(res, { error: 'Not found.' }, 404)
        }
        if (!this.authorized(req)) return answer(res, { error: 'Not allowed.' }, 403)

        if (route === 'GET /review/events') {
          return editorEvents.wait(url.searchParams.get('folder') ?? '', res)
        }
        readBody(req, 1_000_000)
          .then(async (raw) => {
            if (route === 'POST /review/pick') {
              return startPick(String((JSON.parse(raw) as { folder?: unknown }).folder ?? ''))
            }
            return deliverReview(JSON.parse(raw) as ReviewRequest, this.onDelivered)
          })
          .then((result) => answer(res, result))
          .catch((err) => {
            console.error('[review] could not handle', route, err)
            answer(res, { error: 'Maestro could not read that request.' }, 400)
          })
      })
      server.on('error', (err) => {
        this.starting = null
        reject(err)
      })
      server.listen(0, '127.0.0.1', () => {
        const address = server.address()
        const port = typeof address === 'object' && address ? address.port : 0
        this.server = server
        resolve({ url: `http://127.0.0.1:${port}/review`, token: this.token })
      })
    })
    return this.starting
  }

  stop(): void {
    this.server?.close()
    this.server = null
    this.starting = null
  }
}

export const reviewEndpoint = new ReviewEndpoint()
