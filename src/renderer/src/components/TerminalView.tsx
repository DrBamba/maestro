import { useEffect, useLayoutEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { WebglAddon } from '@xterm/addon-webgl'
import { THEMES, type ThemeName } from '@shared/theme'
import { terminalTheme } from '../theme'
import { matchShortcut, reachesTerminal } from '@shared/shortcuts'
import { mac } from '../lib/shortcuts'
import type { PtyAttach } from '../../../preload/index'

/** The theme's dim grey as a 24-bit SGR sequence, for the lines the terminal writes itself. */
function dim(theme: ThemeName): string {
  const hex = THEMES[theme].ansi.brightBlack
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16))
  return `\x1b[38;2;${r};${g};${b}m`
}

/** The theme's mono stack, with the macOS-only head as the fallback if the token is ever dropped. */
function monoStack(): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim()
  return value || 'ui-monospace, SFMono-Regular, Menlo, monospace'
}

/** Hands the terminal back to the DOM renderer. Never throws: it runs inside React cleanups. */
function dropWebgl(ref: React.MutableRefObject<WebglAddon | null>): void {
  try {
    ref.current?.dispose()
  } catch {
    // Already disposed by a context-loss handler.
  }
  ref.current = null
}

/** How long a reattached process is left one row short, so it sees two sizes and repaints. */
const REPAINT_NUDGE_MS = 150

export interface TerminalViewProps {
  /** The resolved ground to draw on. Changing it recolours a terminal that is already running. */
  theme: ThemeName
  /**
   * Creates the PTY once the terminal has been measured — or hands back the one this tab already had,
   * with the output it printed while no window was showing it.
   */
  spawn: (cols: number, rows: number) => Promise<PtyAttach | null>
  /**
   * Starts, and restarts, the process. 0 means do not start — the parent is showing a launcher
   * instead. Bumping it spawns again into the same terminal, keeping earlier scrollback.
   */
  startToken: number
  /** Hidden terminals stay mounted so their scrollback survives tab and session switches. */
  hidden: boolean
  /**
   * Whether this terminal may take the keyboard: false while something is layered over it, and
   * false for a pane that is on screen beside the one the user is actually in.
   */
  autoFocus?: boolean
  /**
   * Bumped whenever the session hands the keyboard somewhere, so a terminal that is already visible
   * and already the focused one takes focus again. Rearranging the panes is the case that needs it:
   * the tab that carried the drag is a new element afterwards, and focus fell on nothing.
   */
  focusToken?: number
  /** `tail` is the process's trailing output, so callers can act on why it exited. */
  onExit?: (exitCode: number, tail: string) => void
  onSpawned?: (ptyId: string) => void
  /**
   * Shift+Enter starts a new line instead of sending — for Claude, whose prompt reads ESC+Enter as
   * one. A terminal has no Shift+Enter of its own: without this it sends a plain Enter.
   */
  shiftEnterNewline?: boolean
  /** Filled with the terminal while it is mounted, for a pane that reads its output. */
  terminalRef?: React.RefObject<Terminal | null>
}

export default function TerminalView({
  theme,
  spawn,
  startToken,
  hidden,
  autoFocus = true,
  focusToken = 0,
  onExit,
  onSpawned,
  shiftEnterNewline = false,
  terminalRef
}: TerminalViewProps): React.JSX.Element {
  const hostRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const webglRef = useRef<WebglAddon | null>(null)
  const ptyIdRef = useRef<string | null>(null)
  // Read by the key handler, which is attached once.
  const shiftEnterRef = useRef(shiftEnterNewline)
  shiftEnterRef.current = shiftEnterNewline
  // The last process, even once it has exited: the host keeps a finished one's output until told.
  const lastIdRef = useRef<string | null>(null)
  // Keystrokes typed before the PTY exists would otherwise be dropped.
  const pendingRef = useRef<string[]>([])
  const exitRef = useRef(onExit)
  const spawnedRef = useRef(onSpawned)
  const spawnRef = useRef(spawn)
  const disposedRef = useRef(false)
  const exitedRef = useRef<(exitCode: number, tail: string) => void>(() => {})
  // True while replayed output is being parsed, which has to happen at the size it was drawn for.
  const replayingRef = useRef(false)
  // Read by the mount effect, which must not re-run for a colour change.
  const themeRef = useRef(theme)

  exitRef.current = onExit
  spawnedRef.current = onSpawned
  spawnRef.current = spawn
  themeRef.current = theme

  /** Sizes the terminal to its pane, if there is a pane on screen to measure. */
  const refit = (): void => {
    if (replayingRef.current || !hostRef.current?.offsetParent) return
    try {
      fitRef.current?.fit()
    } catch {
      // Not laid out yet; the ResizeObserver will catch up.
    }
  }

  useLayoutEffect(() => {
    const host = hostRef.current
    if (!host) return

    const exited = (exitCode: number, tail: string): void => {
      // Our own line rather than the process's, so it is dimmed to whichever ground it lands on —
      // a fixed grey chosen for near-black is unreadable once the terminal is paper.
      term.write(`\r\n${dim(themeRef.current)}— process exited (${exitCode}) —\x1b[0m\r\n`)
      ptyIdRef.current = null
      pendingRef.current = []
      exitRef.current?.(exitCode, tail)
    }
    exitedRef.current = exited

    const term = new Terminal({
      allowProposedApi: true,
      // Read from the theme rather than repeated here, so the terminal and the rest of the UI
      // cannot drift — the stack has to name a font that exists on each platform, and keeping two
      // copies of that list is how one of them ends up missing the Linux names.
      fontFamily: monoStack(),
      fontSize: 12.5,
      lineHeight: 1.25,
      letterSpacing: 0,
      cursorBlink: true,
      cursorStyle: 'bar',
      scrollback: 20000,
      theme: terminalTheme(themeRef.current),
      macOptionIsMeta: true,
      // OSC 8 hyperlinks, which Claude Code prints with link text that is not the URL itself. The
      // built-in handler confirms, then opens a blank window and sets its address afterwards — the
      // same dead end as the web-links addon below — so it gets the same Cmd/Ctrl+click instead.
      linkHandler: {
        activate: (event, uri) => {
          if (mac ? event.metaKey : event.ctrlKey) window.open(uri)
        },
        allowNonHttpProtocols: false
      }
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    // The addon's own handler opens a blank window and sets its address afterwards, so the main
    // process only ever sees `about:blank` and the link goes nowhere. Opening the URL directly hands
    // it to the window-open handler, which sends it to the browser. Cmd/Ctrl+click, as in an editor,
    // so a plain click stays free for selecting text.
    term.loadAddon(
      new WebLinksAddon((event, uri) => {
        if (mac ? event.metaKey : event.ctrlKey) window.open(uri)
      })
    )
    term.open(host)
    // The window's chords go past the terminal to the window's own listener.
    term.attachCustomKeyEventHandler((e) => {
      if (shiftEnterRef.current && e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.ctrlKey) {
        if (e.type === 'keydown') {
          const id = ptyIdRef.current
          if (id) window.maestro.pty.write(id, '\x1b\r')
        }
        return false
      }
      if (e.type !== 'keydown') return true
      const shortcut = matchShortcut(
        { key: e.key, code: e.code, shift: e.shiftKey, meta: e.metaKey, control: e.ctrlKey },
        mac
      )
      return !(shortcut && reachesTerminal(shortcut))
    })

    termRef.current = term
    if (terminalRef) terminalRef.current = term
    fitRef.current = fit

    term.onData((data) => {
      const id = ptyIdRef.current
      if (id) window.maestro.pty.write(id, data)
      else pendingRef.current.push(data)
    })

    term.onResize(({ cols, rows }) => {
      const id = ptyIdRef.current
      if (id) window.maestro.pty.resize(id, cols, rows)
    })

    const offData = window.maestro.pty.onData(({ id, data }) => {
      if (id === ptyIdRef.current) term.write(data)
    })
    const offExit = window.maestro.pty.onExit(({ id, exitCode, tail }) => {
      if (id === ptyIdRef.current) exited(exitCode, tail)
    })

    const observer = new ResizeObserver(() => refit())
    observer.observe(host)

    disposedRef.current = false

    return () => {
      disposedRef.current = true
      observer.disconnect()
      offData()
      offExit()
      const id = ptyIdRef.current ?? lastIdRef.current
      if (id) window.maestro.pty.kill(id)

      /*
       * Release the GPU context before the terminal, and never let teardown throw.
       *
       * Thrown from a React cleanup function, an error escapes into the commit phase, which unmounts
       * the whole tree and leaves a blank window. The WebGL addon reaches into xterm's internals and
       * does throw here when the two are from different releases, so keep every @xterm package on
       * matching ones: 6.0 goes with addon-webgl 0.19. A mismatch also breaks hiding a terminal.
       */
      dropWebgl(webglRef)
      try {
        term.dispose()
      } catch (err) {
        console.error('[terminal] dispose failed', err)
      }
      termRef.current = null
      if (terminalRef) terminalRef.current = null
      fitRef.current = null
      ptyIdRef.current = null
    }
    // Mount-only: the terminal instance must outlive prop changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /*
   * Recolour in place. Terminals are kept mounted for the life of their session — that is what
   * makes scrollback survive a tab switch — so a theme change has to reach the ones already open
   * rather than waiting for a remount that will not come. Assigning the whole theme object is how
   * xterm is told: it repaints every cell already on screen, including the scrollback above.
   */
  useEffect(() => {
    const term = termRef.current
    if (term) term.options.theme = terminalTheme(theme)
  }, [theme])

  /*
   * WebGL is the fast path (PLAN.md §7), but only for a terminal on screen. Chromium keeps about
   * sixteen contexts and silently drops the oldest beyond that. A reload mounts every open session's
   * terminals at once, the active session's first, so its Claude was the one dropped and went black.
   * A hidden terminal draws with xterm's DOM renderer, which costs nothing while nothing is shown.
   *
   * A layout effect, so it is in place before the ResizeObserver measures a terminal being shown.
   * The DOM renderer's cells are a fraction wider, and fitting to them first would resize twice.
   */
  useLayoutEffect(() => {
    const term = termRef.current
    if (!term || hidden) return
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => dropWebgl(webglRef))
      term.loadAddon(webgl)
      webglRef.current = webgl
    } catch {
      // No WebGL context available — the DOM renderer carries on.
    }
    return () => dropWebgl(webglRef)
  }, [hidden])

  /**
   * Start, or restart, the process. Runs whenever the parent bumps startToken, so a launcher or a
   * post-exit "restart" lands in this same terminal rather than a fresh one.
   */
  useEffect(() => {
    if (startToken === 0) return
    const term = termRef.current
    if (!term) return

    // A previous process may still be attached if the parent restarts without an exit.
    const previous = ptyIdRef.current ?? lastIdRef.current
    if (previous) {
      window.maestro.pty.kill(previous)
      ptyIdRef.current = null
      lastIdRef.current = null
    }

    let cancelled = false
    const id = requestAnimationFrame(() => {
      if (cancelled || disposedRef.current) return
      refit()
      void spawnRef.current(term.cols, term.rows).then((handle) => {
        if (cancelled || disposedRef.current || !handle) return
        /*
         * Output drawn for one width is scrambled at another, so a terminal picked back up takes the
         * size its process has, not its own. A hidden one cannot be measured and would be 80x24.
         */
        if (handle.size) term.resize(handle.size.cols, handle.size.rows)
        ptyIdRef.current = handle.id
        lastIdRef.current = handle.id
        if (handle.replay) {
          replayingRef.current = true
          term.write(handle.replay, () => {
            replayingRef.current = false
            if (!disposedRef.current) refit()
          })
        }
        spawnedRef.current?.(handle.id)
        if (handle.exit) return exitedRef.current(handle.exit.exitCode, handle.exit.tail)
        for (const chunk of pendingRef.current) window.maestro.pty.write(handle.id, chunk)
        pendingRef.current = []
        const sync = (): void => {
          if (ptyIdRef.current === handle.id) window.maestro.pty.resize(handle.id, term.cols, term.rows)
        }
        if (!handle.replay) return sync()
        // The replay is only the recent output, so it can leave gaps. A size change is what makes a
        // full-screen program draw everything again.
        window.maestro.pty.resize(handle.id, term.cols, term.rows - 1)
        setTimeout(sync, REPAINT_NUDGE_MS)
      })
    })

    return () => {
      cancelled = true
      cancelAnimationFrame(id)
    }
  }, [startToken])

  /*
   * Becoming visible after being display:none — remeasure, then take focus so the agent can be
   * typed to immediately rather than after a click into the terminal.
   *
   * Two frames, not one: the pane's display changes in the same commit that flips `hidden`, so a
   * single frame can still measure a zero-sized element — which both mis-fits the terminal and
   * loses the focus call. Re-runs on startToken too, so a relaunched agent is typeable at once.
   */
  useEffect(() => {
    if (hidden) return
    let raf2 = 0
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        refit()
        if (autoFocus) termRef.current?.focus()
      })
    })
    return () => {
      cancelAnimationFrame(raf1)
      cancelAnimationFrame(raf2)
    }
  }, [hidden, startToken, autoFocus, focusToken])

  return <div className="term" ref={hostRef} style={{ display: hidden ? 'none' : 'block' }} />
}
