import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { enterIntent } from '@shared/enter'

/**
 * Comments on console output, and the list of them under the session's panes.
 *
 * They behave as the editor's do: drafts until sent, then in Claude's prompt but still editable, and
 * gone once that prompt is submitted. Sending again replaces what was pasted. Main joins them with
 * the editor's, so the prompt holds both.
 */

export interface ConsoleComment {
  id: string
  /** The tab the output is in. */
  tab: string
  /** What the output is, in words for Claude. */
  target: string
  quote: string
  body: string
  state: 'draft' | 'inPrompt'
}

export interface ConsoleCommentsState {
  list: ConsoleComment[]
  /** Something changed since the last send, so the prompt no longer matches. */
  stale: boolean
  /** Why the last send was held back, when it can still be pasted below what was typed. */
  blocked: string | null
  /** A paste is going in, which takes a moment for a long one. */
  sending: boolean
  add: (comment: Pick<ConsoleComment, 'tab' | 'target' | 'quote' | 'body'>, send: boolean) => string
  edit: (id: string, body: string) => void
  remove: (id: string) => void
  discardAll: () => void
  send: (force?: boolean) => Promise<void>
}

let made = 0

export function useConsoleComments(
  sessionId: string,
  initial: ConsoleComment[] | undefined,
  onNotice: (message: string) => void
): ConsoleCommentsState {
  const [list, setList] = useState<ConsoleComment[]>(initial ?? [])
  const [stale, setStale] = useState(false)
  const [blocked, setBlocked] = useState<string | null>(null)
  // Ahead of the render, so a comment added and sent in one press is in what is sent.
  const latest = useRef(list)
  const inFlight = useRef(false)
  const [sending, setSending] = useState(false)

  const update = useCallback((next: ConsoleComment[]) => {
    latest.current = next
    setList(next)
  }, [])

  const change = useCallback(
    (next: ConsoleComment[]) => {
      if (latest.current.some((c) => c.state === 'inPrompt')) setStale(true)
      update(next)
    },
    [update]
  )

  const send = useCallback(
    async (force = false) => {
      const sent = latest.current
      if (inFlight.current || sent.length === 0) return
      inFlight.current = true
      setSending(true)
      setBlocked(null)
      try {
        const result = await window.maestro.consoleComments.send(
          sessionId,
          sent.map(({ target, quote, body }) => ({ kind: 'element', target, quote, body })),
          force
        )
        if ('error' in result) {
          if (result.canForce) setBlocked(result.error)
          else onNotice(result.error)
          return
        }
        // One edited while the paste was going in is still a draft.
        update(latest.current.map((c) => (sent.includes(c) ? { ...c, state: 'inPrompt' } : c)))
        setStale(latest.current.some((c) => c.state === 'draft'))
      } finally {
        inFlight.current = false
        setSending(false)
      }
    },
    [sessionId, onNotice, update]
  )

  useEffect(
    () =>
      window.maestro.consoleComments.onSubmitted((id) => {
        if (id !== sessionId) return
        setStale(false)
        setBlocked(null)
        if (latest.current.some((c) => c.state === 'inPrompt')) {
          update(latest.current.filter((c) => c.state !== 'inPrompt'))
        }
      }),
    [sessionId, update]
  )

  return useMemo(
    () => ({
      list,
      stale,
      blocked,
      sending,
      add: (comment, andSend) => {
        const id = `${Date.now()}-${++made}`
        change([...latest.current, { ...comment, id, state: 'draft' }])
        if (andSend) void send()
        return id
      },
      edit: (id, body) =>
        change(latest.current.map((c) => (c.id === id ? { ...c, body, state: 'draft' } : c))),
      remove: (id) => change(latest.current.filter((c) => c.id !== id)),
      discardAll: () => change([]),
      send
    }),
    [list, stale, blocked, sending, change, send]
  )
}

interface CommentFieldProps {
  initial?: string
  saveLabel: string
  /** Offers sending straight away beside saving. */
  canSend?: boolean
  onSave: (body: string, send: boolean) => void
  onCancel: () => void
}

/** The box a comment is written in. */
export function CommentField({
  initial = '',
  saveLabel,
  canSend = false,
  onSave,
  onCancel
}: CommentFieldProps): React.JSX.Element {
  const [body, setBody] = useState(initial)
  const save = (send: boolean): void => {
    if (body.trim()) onSave(body.trim(), send)
  }
  return (
    <div className="comment-field">
      <textarea
        className="input textarea textarea--grow"
        aria-label="Comment for Claude"
        placeholder="Comment for Claude"
        rows={3}
        autoFocus
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape') {
            e.stopPropagation()
            onCancel()
            return
          }
          const intent = enterIntent(e)
          if (intent === 'send') {
            e.preventDefault()
            save(false)
          } else if (intent === 'newline' && e.altKey) {
            // A textarea only breaks the line itself for Shift+Enter.
            e.preventDefault()
            document.execCommand('insertText', false, '\n')
          }
        }}
      />
      <div className="comment-field__actions">
        <button className="btn btn--small btn--ghost" onClick={onCancel}>
          Cancel
        </button>
        {canSend && (
          <button className="btn btn--small" disabled={!body.trim()} onClick={() => save(true)}>
            Send to Claude
          </button>
        )}
        <button className="btn btn--small btn--primary" disabled={!body.trim()} onClick={() => save(false)}>
          {saveLabel}
        </button>
      </div>
    </div>
  )
}

interface ConsoleCommentsProps {
  comments: ConsoleCommentsState
  onReveal: (comment: ConsoleComment) => void
}

export default function ConsoleComments({
  comments,
  onReveal
}: ConsoleCommentsProps): React.JSX.Element | null {
  const [editing, setEditing] = useState<string | null>(null)
  const { list, stale, blocked } = comments
  if (list.length === 0) return null

  const pasted = list.some((c) => c.state === 'inPrompt')
  const note =
    blocked ??
    (pasted && stale
      ? 'Changed since the last send. Send again to update Claude’s prompt.'
      : pasted
        ? 'In Claude’s prompt. Press Enter there to send.'
        : null)

  return (
    <section className="comments" aria-label="Comments for Claude">
      <div className="comments__head">
        <span className="comments__title">Comments for Claude</span>
        {note && <span className="comments__note">{note}</span>}
        <span className="spacer" />
        <button className="btn btn--small btn--ghost" onClick={comments.discardAll}>
          Discard all
        </button>
        <button
          className="btn btn--small"
          disabled={comments.sending}
          onClick={() => void comments.send(blocked !== null)}
        >
          {blocked ? 'Paste below it' : 'Send to Claude'}
        </button>
      </div>
      <div className="comments__list">
        {list.map((comment) =>
          editing === comment.id ? (
            <CommentField
              key={comment.id}
              initial={comment.body}
              saveLabel="Save"
              onCancel={() => setEditing(null)}
              onSave={(body) => {
                if (body !== comment.body) comments.edit(comment.id, body)
                setEditing(null)
              }}
            />
          ) : (
            <div key={comment.id} className="comments__row">
              <button className="comments__open" onClick={() => onReveal(comment)}>
                <i
                  className={`ph ${comment.state === 'inPrompt' ? 'ph-paper-plane-tilt' : 'ph-chat-circle-text'}`}
                />
                <span className="comments__quote">{comment.quote.replace(/\s+/g, ' ')}</span>
                <span className="comments__body">{comment.body}</span>
              </button>
              <button className="icon-btn-bare" aria-label="Edit comment" onClick={() => setEditing(comment.id)}>
                <i className="ph ph-pencil-simple" />
              </button>
              <button
                className="icon-btn-bare"
                aria-label="Delete comment"
                onClick={() => comments.remove(comment.id)}
              >
                <i className="ph ph-trash" />
              </button>
            </div>
          )
        )}
      </div>
    </section>
  )
}
