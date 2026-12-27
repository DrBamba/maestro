import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import type { IDecoration, IMarker, Terminal } from '@xterm/xterm'
import TerminalView, { type TerminalViewProps } from './TerminalView'
import { CommentField } from './ConsoleComments'

/**
 * A terminal whose output can be commented on for Claude — a console, or a script's tab.
 *
 * With text selected the comment is on that. Otherwise pick mode asks for it: a drag takes the text
 * dragged over, a click the line under it. The pointer is read by a layer over the terminal and not
 * by xterm, so it works in a program that has taken the mouse for itself.
 */

/** Longest quote kept. Claude cannot open a console, so this is far more than the editor sends. */
const QUOTE_LINES = 100

/** Roughly how tall the comment box is, for deciding which side of the text it fits on. */
const COMPOSER_HEIGHT = 150

export interface ConsoleHandle {
  /** Comments on the selection, or starts pick mode; in pick mode, ends it. */
  comment: () => void
  /** Scrolls to the output a comment is on, while it is still in the scrollback. */
  reveal: (id: string) => void
}

interface ConsolePaneProps extends TerminalViewProps {
  ref?: React.Ref<ConsoleHandle>
  /** The comments that still exist; the marks of any others are taken off the output. */
  commentIds: string[]
  /** Keeps a comment, and sends it when asked to. Returns its id. */
  onComment: (quote: string, body: string, send: boolean) => string
}

interface Composing {
  quote: string
  marker: IMarker
  lines: number
  place: React.CSSProperties
}

interface Cell {
  x: number
  y: number
}

/** The selection without blank edges, and with the middle cut from one too long to paste. */
function trimQuote(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.trimEnd())
  while (lines.length && !lines[0]) lines.shift()
  while (lines.length && !lines[lines.length - 1]) lines.pop()
  if (lines.length <= QUOTE_LINES) return lines.join('\n')
  const half = QUOTE_LINES / 2
  const cut = lines.length - QUOTE_LINES
  return [...lines.slice(0, half), `… ${cut} lines cut …`, ...lines.slice(-half)].join('\n')
}

/** Where the terminal's cells are on screen. */
function gridOf(term: Terminal): { rect: DOMRect; cellW: number; cellH: number } | null {
  const rect = term.element?.querySelector('.xterm-screen')?.getBoundingClientRect()
  if (!rect || !rect.width || !rect.height) return null
  return { rect, cellW: rect.width / term.cols, cellH: rect.height / term.rows }
}

function cellAt(term: Terminal, e: { clientX: number; clientY: number }): Cell | null {
  const grid = gridOf(term)
  if (!grid) return null
  const clamp = (n: number, max: number): number => Math.min(Math.max(Math.floor(n), 0), max)
  return {
    x: clamp((e.clientX - grid.rect.left) / grid.cellW, term.cols - 1),
    y: term.buffer.active.viewportY + clamp((e.clientY - grid.rect.top) / grid.cellH, term.rows - 1)
  }
}

function selectBetween(term: Terminal, one: Cell, other: Cell): void {
  const forward = one.y < other.y || (one.y === other.y && one.x <= other.x)
  const [from, to] = forward ? [one, other] : [other, one]
  term.select(from.x, from.y, (to.y - from.y) * term.cols + to.x - from.x + 1)
}

/** The whole line at a row, including the rows it wrapped onto. */
function selectLine(term: Terminal, row: number): void {
  const buffer = term.buffer.active
  let first = row
  let last = row
  while (first > 0 && buffer.getLine(first)?.isWrapped) first--
  while (buffer.getLine(last + 1)?.isWrapped) last++
  term.select(0, first, (last - first + 1) * term.cols)
}

export default function ConsolePane({
  ref,
  commentIds,
  onComment,
  ...terminal
}: ConsolePaneProps): React.JSX.Element {
  const termRef = useRef<Terminal | null>(null)
  const layerRef = useRef<HTMLDivElement>(null)
  const [picking, setPicking] = useState(false)
  const [composing, setComposing] = useState<Composing | null>(null)
  const marks = useRef(new Map<string, { marker: IMarker; decoration?: IDecoration }>())
  /** Where a drag in pick mode began, and whether it has left that cell. */
  const press = useRef<{ from: Cell; moved: boolean } | null>(null)

  /** Opens the comment box on the selection. False when there is no text in it. */
  const compose = (): boolean => {
    const term = termRef.current
    const range = term?.getSelectionPosition()
    const grid = term && gridOf(term)
    const pane = layerRef.current?.getBoundingClientRect()
    if (!term || !range || !grid || !pane) return false
    const quote = trimQuote(term.getSelection())
    if (!quote) return false

    const buffer = term.buffer.active
    const first = range.start.y
    // A selection dragged to the start of the next line does not include that line.
    const last = range.end.x === 0 && range.end.y > first ? range.end.y - 1 : range.end.y
    const edge = (row: number): number => grid.rect.top - pane.top + (row - buffer.viewportY) * grid.cellH
    const above = edge(first)
    const below = edge(last + 1)
    const place: React.CSSProperties =
      below + COMPOSER_HEIGHT <= pane.height
        ? { top: Math.max(below, 0) + 6 }
        : above >= COMPOSER_HEIGHT
          ? { bottom: Math.max(pane.height - above, 0) + 6 }
          : { bottom: 10 }
    setComposing({
      quote,
      marker: term.registerMarker(first - (buffer.baseY + buffer.cursorY)),
      lines: last - first + 1,
      place
    })
    return true
  }

  useImperativeHandle(ref, () => ({
    comment: () => {
      if (composing) layerRef.current?.querySelector('textarea')?.focus()
      else if (picking) setPicking(false)
      else if (!compose()) setPicking(true)
    },
    reveal: (id) => {
      // After the tab has been shown and measured, which takes the terminal two frames.
      setTimeout(() => {
        const marker = marks.current.get(id)?.marker
        if (marker && !marker.isDisposed) termRef.current?.scrollToLine(Math.max(0, marker.line - 2))
      }, 100)
    }
  }))

  useEffect(() => {
    for (const [id, mark] of marks.current) {
      if (commentIds.includes(id)) continue
      mark.decoration?.dispose()
      mark.marker.dispose()
      marks.current.delete(id)
    }
  }, [commentIds])

  // Taken ahead of the terminal, or the Esc that ends pick mode would also reach the program in it.
  useEffect(() => {
    if (!picking) return
    if (terminal.hidden) return setPicking(false)
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setPicking(false)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [picking, terminal.hidden])

  const save = (body: string, send: boolean): void => {
    const term = termRef.current
    if (!composing || !term) return
    const { quote, marker, lines } = composing
    const id = onComment(quote, body, send)
    const decoration = marker.isDisposed
      ? undefined
      : term.registerDecoration({ marker, width: 1, height: lines })
    decoration?.onRender((element) => element.classList.add('console-mark'))
    marks.current.set(id, { marker, decoration })
    term.clearSelection()
    setComposing(null)
  }

  const cancel = (): void => {
    composing?.marker.dispose()
    setComposing(null)
  }

  return (
    <>
      <TerminalView
        {...terminal}
        terminalRef={termRef}
        // The comment box owns the keyboard while it is up; closing it hands the keyboard back.
        autoFocus={terminal.autoFocus !== false && !composing}
      />
      <div className="console-layer" ref={layerRef}>
        {picking && (
          <div
            className="console-pick"
            onMouseDown={(e) => {
              // The keyboard stays in the terminal.
              e.preventDefault()
              const term = termRef.current
              const from = term && e.button === 0 ? cellAt(term, e) : null
              if (from) press.current = { from, moved: false }
            }}
            onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
            onMouseMove={(e) => {
              const term = termRef.current
              const held = press.current
              const to = term && held ? cellAt(term, e) : null
              if (!term || !held || !to) return
              if (to.x !== held.from.x || to.y !== held.from.y) held.moved = true
              if (held.moved) selectBetween(term, held.from, to)
            }}
            onMouseUp={() => {
              const term = termRef.current
              const held = press.current
              press.current = null
              if (!term || !held) return
              if (!held.moved) selectLine(term, held.from.y)
              // Nothing there to comment on: still picking.
              if (compose()) setPicking(false)
              else term.clearSelection()
            }}
            onWheel={(e) => {
              const term = termRef.current
              const grid = term && gridOf(term)
              if (grid) term.scrollLines(Math.trunc(e.deltaY / grid.cellH) || Math.sign(e.deltaY))
            }}
          >
            <div className="console-pick__hint">Click or drag over what to comment on. Esc cancels.</div>
          </div>
        )}
        {composing && (
          <div className="console-composer" style={composing.place}>
            <CommentField onCancel={cancel} onSave={save} saveLabel="Add comment" canSend />
          </div>
        )}
      </div>
    </>
  )
}
