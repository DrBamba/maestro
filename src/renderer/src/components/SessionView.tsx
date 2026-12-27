import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ClaudeLaunch, GitStatus, KeepUpStatus, Preferences, Repo, Session } from '@shared/types'
import { isLocal } from '@shared/types'
import type { ThemeName } from '@shared/theme'
import TerminalView from './TerminalView'
import ConsolePane, { type ConsoleHandle } from './ConsolePane'
import ConsoleComments, { useConsoleComments, type ConsoleComment } from './ConsoleComments'
import EditorPane, { type EditorHandle } from './EditorPane'
import ClaudeLauncher from './ClaudeLauncher'
import TabBoard, { type BoardTab } from './TabBoard'
import {
  activateTab,
  activeTabs,
  allTabs,
  groupOf,
  groupsOf,
  insertTab,
  isArranged,
  makeGroup,
  paneToward,
  removeTab,
  reviveLayout,
  tabGroupIds,
  type LayoutNode
} from '../lib/layout'
import { filesChanged, homeRelative } from '../lib/format'
import { LandingChip, PushChip } from './Landing'
import { KeepUpChip, UpdateDock } from './KeepUp'
import { mac, useShortcuts } from '../lib/shortcuts'
import { chordHint } from '@shared/shortcuts'

/**
 * A tab in the board. Claude and Editor are permanent; script tabs appear when a setup or run
 * script is started, so its output — and its failure — stays visible.
 *
 * There is deliberately no changes / git panel: the embedded VS Code already carries both in its
 * own sidebar. Consoles are plain shells rather than a panel.
 *
 * Any of them can be dragged into a pane of its own, so Claude beside the editor, or a console
 * under both, is an arrangement the user makes rather than one the app has to offer.
 */
interface ScriptTab {
  key: string
  label: string
  /** The setup script, or one of the repo's run scripts by id. */
  source: { kind: 'setup' } | { kind: 'script'; scriptId: string }
}

/**
 * A shell in the session's own directory. There can be several — one holding a dev server, one for
 * git, one to poke around in — or none, and each keeps the name it is given.
 */
interface ConsoleTab {
  key: string
  label: string
  /** Bumped to start the shell, and again to restart it after it exits. 0 means never opened. */
  token: number
  running: boolean
}

/**
 * What a window keeps about a session so the next one can put it back — after a reload, or an
 * update that replaced the app around its running terminals.
 */
export interface SessionWindowState {
  layout: LayoutNode
  focusKey: string
  consoles: { key: string; label: string; started: boolean }[]
  consoleKeys: number
  scriptTabs: ScriptTab[]
  runningScripts: string[]
  setupRan: boolean
  /** Comments on console output not yet submitted. Absent from a window older than they are. */
  comments?: ConsoleComment[]
}

export function sessionStashKey(sessionId: string): string {
  return `session:${sessionId}`
}

/**
 * The part of a session's window state that survives a quit: where the panes are and what the
 * consoles are called. The terminals in them are gone by then, so nothing about them is kept.
 */
export interface SessionArrangement {
  layout: LayoutNode
  focusKey: string
  consoles: { key: string; label: string }[]
  consoleKeys: number
}

/** A window state for a session whose terminals all died with the last run of the app. */
function fromArrangement(saved: SessionArrangement): SessionWindowState {
  return {
    layout: saved.layout,
    focusKey: saved.focusKey,
    consoles: saved.consoles.map((c) => ({ ...c, started: false })),
    consoleKeys: saved.consoleKeys,
    scriptTabs: [],
    runningScripts: [],
    setupRan: false
  }
}

/**
 * The stashed state, minus the tabs that have nothing left to show. A script tab whose terminal is
 * gone would run its script again on mount; a console's only costs a fresh shell when it is opened.
 */
function restoreWindowState(
  sessionId: string,
  saved: SessionWindowState | undefined,
  held: ReadonlySet<string>
): SessionWindowState | undefined {
  if (!saved) return undefined
  const isHeld = (key: string): boolean => held.has(`${sessionId}:${key}`)
  const scriptTabs = saved.scriptTabs.filter((tab) => isHeld(tab.key))
  const kept = new Set(['claude', 'editor', ...saved.consoles.map((c) => c.key), ...scriptTabs.map((t) => t.key)])
  let layout = reviveLayout(saved.layout)
  for (const key of allTabs(layout)) {
    if (!kept.has(key)) layout = removeTab(layout, key)
  }
  if (!groupOf(layout, 'claude')) layout = makeGroup([...kept], 'claude')
  return {
    ...saved,
    layout,
    focusKey: groupOf(layout, saved.focusKey) ? saved.focusKey : 'claude',
    consoles: saved.consoles.map((c) => ({ ...c, started: c.started && isHeld(c.key) })),
    scriptTabs
  }
}

/** "Console", then "Console 2" — the lowest number free, so closing one hands its name back. */
function freeConsoleLabel(taken: ConsoleTab[]): string {
  const names = new Set(taken.map((t) => t.label))
  for (let n = 1; ; n++) {
    const label = n === 1 ? 'Console' : `Console ${n}`
    if (!names.has(label)) return label
  }
}

interface SessionViewProps {
  session: Session
  /** Null for a local session — a folder with no repo behind it, so no git, setup or run scripts. */
  repo: Repo | null
  active: boolean
  /** A dialog is up, so the keyboard belongs to it rather than to this session's tabs. */
  dialogOpen: boolean
  home: string
  /**
   * This session may already have a conversation — it predates this app launch, or it was just
   * restored from the archive — so it continues rather than starting fresh. Main has the last word:
   * a directory with no transcripts starts a new conversation whatever this says.
   */
  resume: boolean
  /**
   * Another open local session works in this same folder. Its conversations sit beside this one's,
   * so `--continue` could pick up the other agent's — the launcher asks instead.
   */
  sharedFolder: boolean
  /** Passed through to the launcher, which offers the auto-mode setting where Claude is started. */
  preferences: Preferences
  /**
   * Forwarded to the two panes that cannot read a CSS token: xterm draws into a canvas of its own,
   * and the embedded workbench is a separate program that has to be reloaded to change colour.
   */
  theme: ThemeName
  onPreferences: (patch: Partial<Preferences>) => void
  onNotice: (message: string) => void
  /** Brings in what others pushed to this session's branch. */
  onPull: (sessionId: string) => Promise<void>
  /** Starts another session that carries on this one's conversation. */
  onSplit: (sessionId: string) => void
  /** Where its updates from the base stand, while it keeps up with it. */
  keepUp: KeepUpStatus | undefined
  /** Tabs whose terminal is still running from before this window, as `<sessionId>:<tab key>`. */
  heldTerminals: ReadonlySet<string>
  /** What the previous window stashed about this session, if there was one. */
  restored?: SessionWindowState
  /** How the session was arranged when the app last quit, for when there is no stash to go on. */
  arranged?: SessionArrangement
  onArrange: (sessionId: string, arrangement: SessionArrangement) => void
  onClaudePty: (sessionId: string, ptyId: string) => void
  onEditorHandle: (sessionId: string, handle: EditorHandle | null) => void
  onStatus: (sessionId: string, status: GitStatus | null) => void
}

const STATUS_POLL_MS = 4000

/**
 * How often opening a session may fetch its repo, so the header can say when origin has commits
 * the branch lacks. On opening rather than on a timer, like the New session dialog: that is when
 * the answer is about to be read. Per repo, since its sessions share one set of remote refs.
 */
const FETCH_EVERY_MS = 2 * 60_000
const lastFetch = new Map<string, number>()

export default function SessionView({
  session,
  repo,
  active,
  dialogOpen,
  home,
  resume,
  sharedFolder,
  preferences,
  theme,
  onPreferences,
  onNotice,
  onPull,
  onSplit,
  keepUp,
  heldTerminals,
  restored,
  arranged,
  onArrange,
  onClaudePty,
  onEditorHandle,
  onStatus
}: SessionViewProps): React.JSX.Element {
  const [status, setStatus] = useState<GitStatus | null>(null)
  // Read once, on mount: a window puts itself back together from this and then carries on.
  const [initial] = useState(() =>
    restoreWindowState(
      session.id,
      restored ?? (arranged ? fromArrangement(arranged) : undefined),
      heldTerminals
    )
  )
  const [scriptTabs, setScriptTabs] = useState<ScriptTab[]>(initial?.scriptTabs ?? [])
  const [runningScripts, setRunningScripts] = useState<string[]>(initial?.runningScripts ?? [])

  const editorRef = useRef<EditorHandle | null>(null)

  // ── the board ─────────────────────────────────────────────────────────────
  /**
   * Where the panes are, and which tab the keyboard belongs to. Both start as they did before any
   * of this was arrangeable: one pane holding every tab, with Claude in front of it.
   */
  const [layout, setLayout] = useState<LayoutNode>(
    () => initial?.layout ?? makeGroup(['claude', 'editor', 'console-1'], 'claude')
  )
  const [focusKey, setFocusKey] = useState(initial?.focusKey ?? 'claude')
  /**
   * Counts the times the keyboard has been handed somewhere. The panes watch it as well as their own
   * focused flag, because a tab dragged into another pane is a new element by the time the drag ends
   * — the flag it was already carrying never changes, and focus would be left on nothing.
   */
  const [focusToken, setFocusToken] = useState(0)

  // Both are read by callbacks that outlive the render they were made in.
  const layoutRef = useRef(layout)
  const focusRef = useRef<string>(focusKey)
  layoutRef.current = layout

  /**
   * `moved` is for a tab that was just dragged: it may already have been the focused one, in which
   * case nothing a pane watches would have changed — and the element the press was on is gone, so
   * the keyboard has to be handed back deliberately. A plain click never needs it, and bumping the
   * token there would pull focus out of a field being typed into in the same tab.
   */
  const focus = useCallback((key: string, moved = false) => {
    focusRef.current = key
    setFocusKey(key)
    if (moved) setFocusToken((token) => token + 1)
  }, [])

  /** Shows a tab, opening it in the pane the keyboard is in if it is not on the board yet. */
  const openTab = useCallback(
    (key: string, groupId?: string) => {
      const current = layoutRef.current
      if (groupOf(current, key)) {
        setLayout(activateTab(current, key))
      } else {
        const target = groupId ?? groupOf(current, focusRef.current)?.id ?? groupsOf(current)[0]?.id
        if (target) setLayout(insertTab(current, key, target))
      }
      focus(key)
    },
    [focus]
  )

  /**
   * Takes a tab off the board, dropping its pane if it was the last one in it.
   *
   * The pane lands on the tab beside the one that went, so a row of consoles can be cleared without
   * being thrown back to Claude each time. `prefer` overrides that where the neighbour is the wrong
   * answer: closing the last console in a pane should not open a whole workbench just because the
   * Editor tab happened to be next to it.
   */
  const closeTab = useCallback(
    (key: string, prefer?: string) => {
      const current = layoutRef.current
      const held = groupOf(current, key)
      const shed = removeTab(current, key)
      const next =
        prefer && prefer !== key && held?.tabs.includes(prefer) ? activateTab(shed, prefer) : shed
      setLayout(next)
      if (focusRef.current !== key) return
      const landed = held ? groupsOf(next).find((group) => group.id === held.id) : undefined
      focus(landed?.active ?? groupsOf(next)[0]?.active ?? 'claude')
    },
    [focus]
  )

  /*
   * Tabs and panes from the keyboard. Only the session on screen listens, so eight open sessions do
   * not all answer the same chord.
   *
   * Both hand the keyboard over deliberately rather than letting the arriving pane take it: the tab
   * being left holds it, and a chord that shows a terminal without letting the user type into it has
   * done half a job.
   */
  const stepTab = useCallback(
    (delta: number) => {
      const current = layoutRef.current
      const group = groupOf(current, focusRef.current)
      if (!group || group.tabs.length < 2) return
      const at = group.tabs.indexOf(focusRef.current)
      const next = group.tabs[(at + delta + group.tabs.length) % group.tabs.length]
      setLayout(activateTab(current, next))
      focus(next, true)
    },
    [focus]
  )

  const movePane = useCallback(
    (toward: 'left' | 'right' | 'up' | 'down') => {
      const current = layoutRef.current
      const from = groupOf(current, focusRef.current)
      if (!from) return
      const target = paneToward(current, from.id, toward)
      const landing = groupsOf(current).find((group) => group.id === target)
      if (landing?.active) focus(landing.active, true)
    },
    [focus]
  )

  // ── comments for Claude ───────────────────────────────────────────────────
  const comments = useConsoleComments(session.id, initial?.comments, onNotice)
  const commentIds = useMemo(() => comments.list.map((c) => c.id), [comments.list])
  const consolePanes = useRef(new Map<string, ConsoleHandle>())
  const consoleRef = (key: string) => (handle: ConsoleHandle | null) => {
    if (handle) consolePanes.current.set(key, handle)
    else consolePanes.current.delete(key)
  }

  /** Comments on the console or script the keyboard is in, and otherwise in the editor. */
  const startComment = (): void => {
    const key = focusRef.current
    const pane = consolePanes.current.get(key)
    if (pane) {
      focus(key, true)
      pane.comment()
      return
    }
    openTab('editor')
    // The keyboard goes with it, so Esc reaches the editor and cancels.
    focus('editor', true)
    void window.maestro.editor.pick(session.id).then((result) => {
      if ('error' in result) onNotice(result.error)
    })
  }

  useShortcuts((shortcut) => {
    if (!active || dialogOpen) return false
    if (shortcut.kind === 'comment') {
      startComment()
      return true
    }
    if (shortcut.kind === 'tab-step') {
      stepTab(shortcut.delta)
      return true
    }
    if (shortcut.kind === 'pane-move') {
      movePane(shortcut.toward)
      return true
    }
    return false
  })

  // Esc in the shell ends pick mode too; in the editor, main catches it before the page does.
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') window.maestro.editor.cancelPick()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])

  // Review comments land in the Claude prompt, so that is where to look next.
  useEffect(
    () =>
      window.maestro.editor.onReviewDelivered((sessionId) => {
        if (sessionId !== session.id) return
        const current = layoutRef.current
        if (groupOf(current, 'claude')) setLayout(activateTab(current, 'claude'))
        else openTab('claude')
        focus('claude', true)
      }),
    [session.id, openTab, focus]
  )

  /*
   * What each pane is asked, once per render.
   *
   * A tab is on screen when it is the front one of its pane; it holds the keyboard only when its
   * pane is also the focused one. Without that second test every pane in an arrangement would grab
   * focus as it appeared and the last one drawn would win — so typing would land in whichever
   * terminal happened to render last rather than in the one just clicked.
   */
  const groupIds = tabGroupIds(layout)
  const onScreen = activeTabs(layout)
  const focusedGroupId = groupIds.get(focusKey) ?? null
  const hidden = (key: string): boolean => !onScreen.has(key) || !active
  const holdsFocus = (key: string): boolean =>
    onScreen.has(key) && groupIds.get(key) === focusedGroupId
  // A stable dependency for the effects below: a Set is a new object on every render.
  const shownKeys = [...onScreen].sort().join(' ')

  // ── setup script ──────────────────────────────────────────────────────────
  /** Whether this view has a setup script of its own to speak of — see {@link setupLabel}. */
  const [setupRan, setSetupRan] = useState(initial?.setupRan ?? false)

  /*
   * Whether anything that needs a built worktree still has to wait — Claude's opening turn, and any
   * run script asked for meanwhile.
   *
   * A script that said `# maestro: background` holds nothing: it was written for the work a worktree
   * does not depend on, and making the first turn wait on a cache warm is the cost that directive
   * exists to avoid.
   */
  const setupHolds =
    (session.setupState === 'pending' || session.setupState === 'running') &&
    !session.setupBackground

  /**
   * Runs the worktree's setup script in a tab of its own, and shows it.
   *
   * A fresh key each time, so it can be run more than once: the script is written in this worktree,
   * and trying it where it was written is most of the point — a tab that could only ever open once
   * would mean cutting a session to find out whether the script works.
   */
  const openSetupTab = useCallback(() => {
    setSetupRan(true)
    const key = `setup-${Date.now()}`
    setScriptTabs((tabs) => [...tabs, { key, label: 'setup', source: { kind: 'setup' } }])
    openTab(key)
  }, [openTab])

  /*
   * `pending` is main's word for "this worktree carries a `.maestro/setup.sh` it has not run yet", so
   * the tab opens on that alone — main read the tree when it cut the worktree, and asking the
   * filesystem again from here would only be a second, slower opinion.
   *
   * A background script still gets its tab and still lands on it. What the directive releases is
   * everything waiting on the script, not the output: a five-minute install nobody can see is worse
   * than one in a tab they can switch away from.
   */
  // A window put back together already had its setup tab, if the script was ever run. A cold start
  // has no such window: a setup quit midway is `pending` again and runs anew.
  const setupStarted = useRef(restored !== undefined)
  useEffect(() => {
    if (setupStarted.current) return
    if (session.setupState !== 'pending') return
    setupStarted.current = true
    openSetupTab()
  }, [session.setupState, openSetupTab])

  // ── git polling ───────────────────────────────────────────────────────────
  // Still needed without the panels: the header shows branch state, and the merge and PR
  // dialogs read it.
  // Read through a ref: the poll below restarts whenever `refresh` changes, so depending on a
  // callback prop would restart it on every parent render and run git back to back.
  const onStatusRef = useRef(onStatus)
  onStatusRef.current = onStatus
  const refresh = useCallback(async () => {
    const next = await window.maestro.git.status(session.id)
    setStatus(next)
    onStatusRef.current(session.id, next)
  }, [session.id])

  const local = isLocal(session)

  useEffect(() => {
    // A local session has no branch to be ahead of and no base to diff against; polling git in
    // whatever directory it happens to point at would only produce noise.
    if (!active || local) return
    void refresh()
    // Paused while Maestro is in the background; coming back refreshes at once.
    const timer = setInterval(() => document.hasFocus() && void refresh(), STATUS_POLL_MS)
    const onFocus = (): void => void refresh()
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
    }
  }, [active, local, refresh])

  useEffect(() => {
    if (!active || local) return
    const last = lastFetch.get(session.repoId) ?? 0
    if (Date.now() - last < FETCH_EVERY_MS) return
    lastFetch.set(session.repoId, Date.now())
    void window.maestro.repos.fetch(session.repoId).then(() => refresh())
  }, [active, local, session.repoId, refresh])

  const [pulling, setPulling] = useState(false)
  const pull = useCallback(async () => {
    setPulling(true)
    try {
      await onPull(session.id)
    } finally {
      setPulling(false)
    }
    await refresh()
  }, [onPull, session.id, refresh])

  // The files and counts just changed under the header, so it does not wait for the next poll.
  const updatedAt = keepUp?.last?.at
  useEffect(() => {
    if (updatedAt && active) void refresh()
  }, [updatedAt, active, refresh])

  // ── editor ────────────────────────────────────────────────────────────────
  const attachEditor = useCallback(
    (handle: EditorHandle | null) => {
      editorRef.current = handle
      onEditorHandle(session.id, handle)
    },
    [onEditorHandle, session.id]
  )

  /**
   * Opens this repo's setup script in the session's own editor, writing it from a template first if
   * the branch does not carry one yet.
   *
   * The editor rather than an external one: its workspace is this worktree, so the repo is in the
   * file tree beside the script — which is what makes writing one bearable, since a setup script is
   * mostly a transcription of what the repo already says about itself.
   *
   * And this worktree rather than the primary clone, because the file is a normal repo file: written
   * here it goes onto a branch, through a commit and a merge, and from then on arrives with every
   * clone of the repo — which is the only version of this feature that helps somebody who has just
   * cloned it for the first time.
   */
  const editSetupScript = useCallback(async () => {
    const result = await window.maestro.sessions.setupScript(session.id)
    if (!result.path) return onNotice(result.error ?? 'Could not write the setup script.')
    openTab('editor')
    editorRef.current?.openFile(result.path)
    if (result.created) onNotice('Wrote .maestro/setup.sh — commit it and every clone gets it')
  }, [session.id, onNotice, openTab])

  /*
   * Asked for by hand, so the worktree is checked first. `setupState` cannot answer this one: `ok` is
   * both "the script ran" and "there was never a script", and running the second would open a tab on
   * a process that exits immediately with nothing to show for itself.
   */
  const runSetupScript = useCallback(async () => {
    if (await window.maestro.sessions.hasSetupScript(session.id)) return openSetupTab()
    onNotice('No setup script here — “Edit setup script” writes one')
  }, [session.id, onNotice, openSetupTab])

  useEffect(() => {
    if (!active) return
    const handler = (e: Event): void => {
      const detail = (e as CustomEvent<{ sessionId: string; action: 'edit' | 'run' }>).detail
      if (detail.sessionId !== session.id) return
      if (detail.action === 'edit') void editSetupScript()
      else void runSetupScript()
    }
    window.addEventListener('maestro:setup-script', handler)
    return () => window.removeEventListener('maestro:setup-script', handler)
  }, [active, session.id, editSetupScript, runSetupScript])

  // ── consoles ──────────────────────────────────────────────────────────────
  /**
   * The first console's shell starts the first time its tab is opened rather than at mount: every
   * session holds one, and a shell nobody has looked at is a process for nothing. The ones added
   * afterwards were asked for, so they start straight away.
   */
  const [consoles, setConsoles] = useState<ConsoleTab[]>(
    () =>
      initial?.consoles.map((c) => ({
        key: c.key,
        label: c.label,
        token: c.started ? 1 : 0,
        running: c.started
      })) ?? [{ key: 'console-1', label: 'Console', token: 0, running: false }]
  )
  // Keys are never reused, even when a name is: a new console must not land in a dead one's pane.
  const consoleKeys = useRef(initial?.consoleKeys ?? 1)
  const [renaming, setRenaming] = useState<string | null>(null)
  // Escape has to leave the field without the blur it causes writing the name anyway.
  const abandonRename = useRef(false)

  const openConsole = useCallback(
    (key: string) => {
      openTab(key)
      // Reopening a shell that has exited starts another, in the scrollback the last one left.
      setConsoles((tabs) =>
        tabs.map((t) => (t.key === key && !t.running ? { ...t, token: t.token + 1, running: true } : t))
      )
    },
    [openTab]
  )

  /*
   * A console starts its shell the first time its tab reaches the screen, however it got there —
   * clicked, or dragged into a pane of its own. Only a shell that has never run: one that has
   * exited waits to be reopened rather than restarting itself under the user.
   */
  useEffect(() => {
    setConsoles((tabs) => {
      if (!tabs.some((t) => t.token === 0 && onScreen.has(t.key))) return tabs
      return tabs.map((t) => (t.token === 0 && onScreen.has(t.key) ? { ...t, token: 1, running: true } : t))
    })
    // onScreen is a fresh Set every render; shownKeys is the same fact as a string.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKeys])

  /** Opens in the pane whose + was pressed, so every pane can grow its own row of shells. */
  const addConsole = useCallback(
    (groupId?: string) => {
      consoleKeys.current += 1
      const key = `console-${consoleKeys.current}`
      setConsoles((tabs) => [...tabs, { key, label: freeConsoleLabel(tabs), token: 1, running: true }])
      openTab(key, groupId)
    },
    [openTab]
  )

  // Unmounting the terminal kills the shell it holds, so closing the tab is closing the shell.
  const closeConsole = useCallback(
    (key: string) => {
      // Another console in the same pane is the natural landing; with none left it is Claude, not
      // whichever tab happens to sit beside it.
      const pane = groupOf(layoutRef.current, key)
      const beside = consoles.some((t) => t.key !== key && pane?.tabs.includes(t.key))
      setConsoles((tabs) => tabs.filter((t) => t.key !== key))
      closeTab(key, beside ? undefined : 'claude')
    },
    [closeTab, consoles]
  )

  const renameConsole = useCallback((key: string, value: string) => {
    const label = value.trim()
    if (label) setConsoles((tabs) => tabs.map((t) => (t.key === key ? { ...t, label } : t)))
    setRenaming(null)
  }, [])

  // ── scripts ───────────────────────────────────────────────────────────────
  const runScript = useCallback(
    (scriptId: string) => {
      const script = repo?.runScripts.find((s) => s.id === scriptId)
      if (!script) return
      const key = `script-${scriptId}-${Date.now()}`
      setScriptTabs((tabs) => [...tabs, { key, label: script.name, source: { kind: 'script', scriptId } }])
      openTab(key)
      setRunningScripts((names) => [...new Set([...names, script.name])])
    },
    [repo?.runScripts, openTab]
  )

  /*
   * `npm run dev` in a worktree whose dependencies are not installed fails on its first line, so a
   * run script asked for while setup is going is started when setup ends instead.
   *
   * Queued rather than refused: the answer to "run this" is not "ask again later". Setup failing
   * releases the queue too — the script will probably fail as well, and its output is how the user
   * finds out, which beats a request that silently evaporated.
   */
  const [queued, setQueued] = useState<string[]>([])

  const requestScript = useCallback(
    (scriptId: string) => {
      const script = repo?.runScripts.find((s) => s.id === scriptId)
      if (!script) return
      if (setupHolds) {
        setQueued((ids) => (ids.includes(scriptId) ? ids : [...ids, scriptId]))
        onNotice(`${script.name} starts when setup finishes`)
        return
      }
      runScript(scriptId)
      onNotice(`${script.name} started — output in a terminal tab`)
    },
    [repo?.runScripts, setupHolds, runScript, onNotice]
  )

  useEffect(() => {
    if (setupHolds || queued.length === 0) return
    setQueued([])
    for (const id of queued) runScript(id)
  }, [setupHolds, queued, runScript])

  useEffect(() => {
    if (!active) return
    const handler = (e: Event): void => {
      const detail = (e as CustomEvent<{ sessionId: string; scriptId: string }>).detail
      if (detail.sessionId === session.id) requestScript(detail.scriptId)
    }
    window.addEventListener('maestro:run-script', handler)
    return () => window.removeEventListener('maestro:run-script', handler)
  }, [active, requestScript, session.id])

  const closeScriptTab = useCallback(
    (key: string) => {
      setScriptTabs((tabs) => tabs.filter((t) => t.key !== key))
      closeTab(key, 'claude')
    },
    [closeTab]
  )

  /**
   * A worktree Maestro created is brand new and has no conversation history, so Claude starts
   * immediately. Any other worktree might, so the launcher opens first and the user picks —
   * guessing wrong there means silently starting a fresh chat over work they wanted back.
   *
   * A session that was interrupted mid-task also stops here rather than auto-resuming, so the
   * interruption is stated instead of being something the user has to notice from cut-off output.
   */
  const wasInterrupted = session.interruptedAt !== undefined
  // A Claude still running from before this window is simply shown again; there is nothing to ask.
  const claudeHeld = heldTerminals.has(`${session.id}:claude`)
  const askFirst = !claudeHeld && (!session.worktreeOwned || wasInterrupted || (resume && sharedFolder))

  /*
   * A session created with a first message starts Claude *working*, so it must not start before the
   * worktree is workable: with a setup script pending, dependencies are not installed yet and the
   * opening turn would run commands against a half-built tree. Setup failing still releases the
   * hold — a Claude that can see the failed setup tab is more use than no Claude at all.
   *
   * A session created without one is deliberately not held. Nothing runs until the user types, and
   * they are sitting in front of the setup tab while they do — so the hold would buy nothing and
   * cost them the prompt they opened the session to write in.
   */
  const heldForSetup = useRef(
    !claudeHeld && !askFirst && session.initialPrompt !== undefined && setupHolds
  )

  // A split session is new but has the conversation it carried over; main starts that as a fork.
  const firstLaunch = resume || session.splitConversation !== undefined ? 'continue' : 'new'
  const [launch, setLaunch] = useState<ClaudeLaunch | null>(
    askFirst || heldForSetup.current ? null : { mode: firstLaunch }
  )
  const [startToken, setStartToken] = useState(askFirst || heldForSetup.current ? 0 : 1)
  const [claudeExit, setClaudeExit] = useState<number | null>(null)
  const [showLauncher, setShowLauncher] = useState(askFirst)

  const startClaude = useCallback((next: ClaudeLaunch) => {
    setLaunch(next)
    setClaudeExit(null)
    setShowLauncher(false)
    setStartToken((token) => token + 1)
  }, [])

  // Release the setup hold as soon as the script is done, either way.
  useEffect(() => {
    if (!heldForSetup.current || setupHolds) return
    heldForSetup.current = false
    startClaude({ mode: firstLaunch })
  }, [setupHolds, firstLaunch, startClaude])

  /**
   * Claude declines to resume a conversation that is already running elsewhere — including as a
   * background agent — and says so on stdout, naming --fork-session as the way around it.
   *
   * That message is a far better signal than guessing liveness from timestamps, which is what the
   * launcher's "live" flag does and what missed this case. Rather than dead-ending on the error,
   * retry the same conversation as a fork.
   */
  const handleClaudeExit = useCallback(
    (code: number, tail: string) => {
      const alreadyRunning =
        /currently running as a background agent|--fork-session to branch off|is already in use/i.test(
          tail
        )
      if (code !== 0 && alreadyRunning && launch?.mode === 'resume' && !launch.fork) {
        onNotice('That conversation is still running elsewhere — opened a fork of it instead.')
        startClaude({ ...launch, fork: true })
        return
      }
      setClaudeExit(code)
      setShowLauncher(true)
    },
    [launch, onNotice, startClaude]
  )

  const claudeSpawn = useCallback(
    (cols: number, rows: number) =>
      window.maestro.pty.claude(session.id, cols, rows, launch ?? { mode: 'new' }),
    [session.id, launch]
  )

  /*
   * Only for a session that has setup to speak of: one this view ran it for, or one restored with a
   * failure still on the record. A session whose repo has no script is `ok` from birth and would
   * otherwise wear a "setup ✓" for a script that never existed.
   */
  const setupLabel = useMemo(() => {
    if (session.setupState === 'running') return 'setup running'
    if (session.setupState === 'failed') return 'setup failed'
    if (!setupRan) return null
    if (session.setupState === 'ok') return 'setup ✓'
    return 'setup pending'
  }, [setupRan, session.setupState])

  const restoreLayout = useCallback(() => {
    const order = [
      'claude',
      'editor',
      ...consoles.map((shell) => shell.key),
      ...scriptTabs.map((script) => script.key)
    ]
    const fresh = makeGroup(order, focusRef.current)
    setLayout(fresh)
    focus(fresh.active)
  }, [consoles, scriptTabs, focus])

  // Kept current for the next window. Forgotten when the session's view goes away for good.
  useEffect(() => {
    const state: SessionWindowState = {
      layout,
      focusKey,
      consoles: consoles.map((c) => ({ key: c.key, label: c.label, started: c.token > 0 })),
      consoleKeys: consoleKeys.current,
      scriptTabs,
      runningScripts,
      setupRan,
      comments: comments.list
    }
    window.maestro.ui.stash(sessionStashKey(session.id), state)
  }, [session.id, layout, focusKey, consoles, scriptTabs, runningScripts, setupRan, comments.list])
  useEffect(() => {
    const arrangement: SessionArrangement = {
      layout,
      focusKey,
      consoles: consoles.map((c) => ({ key: c.key, label: c.label })),
      consoleKeys: consoleKeys.current
    }
    onArrange(session.id, arrangement)
  }, [session.id, layout, focusKey, consoles, onArrange])
  useEffect(() => () => window.maestro.ui.stash(sessionStashKey(session.id), null), [session.id])

  const boardTabs: BoardTab[] = [
    {
      key: 'claude',
      label: 'Claude',
      icon: 'ph ph-terminal-window',
      tip: 'Drag to split',
      onActivate: () => openTab('claude'),
      pane: (
        <>
          <TerminalView
            theme={theme}
            spawn={claudeSpawn}
            startToken={startToken}
            hidden={hidden('claude')}
            // The launcher sits over this pane; it owns focus while it is up.
            autoFocus={holdsFocus('claude') && !showLauncher}
            focusToken={focusToken}
            onSpawned={(id) => onClaudePty(session.id, id)}
            onExit={handleClaudeExit}
            shiftEnterNewline
          />
          {showLauncher && (
            <ClaudeLauncher
              sessionId={session.id}
              exitCode={claudeExit}
              interruptedAt={session.interruptedAt}
              place={local ? 'folder' : 'worktree'}
              autoMode={preferences.permissionMode === 'auto'}
              onAutoMode={(on) => onPreferences({ permissionMode: on ? 'auto' : undefined })}
              onLaunch={startClaude}
            />
          )}
        </>
      )
    },
    {
      key: 'editor',
      label: 'Editor',
      icon: 'ph ph-code',
      tip: 'Drag to split',
      onActivate: () => openTab('editor'),
      pane: (
        <EditorPane
          ref={attachEditor}
          sessionId={session.id}
          worktreePath={session.worktreePath}
          hidden={hidden('editor')}
          autoFocus={holdsFocus('editor')}
          focusToken={focusToken}
          theme={theme}
          onNotice={onNotice}
        />
      )
    },
    ...consoles.map((shell) => ({
      key: shell.key,
      icon: 'ph ph-terminal',
      editing: renaming === shell.key,
      tip: renaming === shell.key ? undefined : 'Drag to split · double-click to rename',
      label:
        renaming === shell.key ? (
          <input
            className="tab__rename"
            aria-label="Console name"
            autoFocus
            defaultValue={shell.label}
            onKeyDown={(e) => {
              if (e.key === 'Escape') abandonRename.current = true
              if (e.key === 'Enter' || e.key === 'Escape') e.currentTarget.blur()
            }}
            onBlur={(e) => {
              if (!abandonRename.current) renameConsole(shell.key, e.target.value)
              else setRenaming(null)
              abandonRename.current = false
            }}
          />
        ) : (
          shell.label
        ),
      onActivate: () => openConsole(shell.key),
      onDoubleClick: () => setRenaming(shell.key),
      onClose: () => closeConsole(shell.key),
      pane: (
        <ConsolePane
          ref={consoleRef(shell.key)}
          commentIds={commentIds}
          onComment={(quote, body, send) =>
            comments.add({ tab: shell.key, target: `output of console "${shell.label}"`, quote, body }, send)
          }
          theme={theme}
          spawn={(cols, rows) => window.maestro.pty.shell(session.id, shell.key, shell.label, cols, rows)}
          startToken={shell.token}
          hidden={hidden(shell.key)}
          autoFocus={holdsFocus(shell.key)}
          focusToken={focusToken}
          onExit={() =>
            setConsoles((tabs) =>
              tabs.map((t) => (t.key === shell.key ? { ...t, running: false } : t))
            )
          }
        />
      )
    })),
    ...scriptTabs.map((script) => ({
      key: script.key,
      label: script.label,
      tip: 'Drag to split',
      onActivate: () => openTab(script.key),
      onClose: () => closeScriptTab(script.key),
      pane: (
        <ConsolePane
          ref={consoleRef(script.key)}
          commentIds={commentIds}
          onComment={(quote, body, send) =>
            comments.add(
              {
                tab: script.key,
                target:
                  script.source.kind === 'setup'
                    ? 'output of the setup script'
                    : `output of script "${script.label}"`,
                quote,
                body
              },
              send
            )
          }
          theme={theme}
          spawn={(cols, rows) =>
            script.source.kind === 'setup'
              ? window.maestro.pty.setup(session.id, script.key, cols, rows)
              : window.maestro.pty.script(session.id, script.key, script.source.scriptId, cols, rows)
          }
          startToken={1}
          hidden={hidden(script.key)}
          autoFocus={holdsFocus(script.key)}
          focusToken={focusToken}
        />
      )
    }))
  ]

  return (
    <main className="session" style={{ display: active ? 'flex' : 'none' }}>
      <header className="session__header">
        <div className="session__title-wrap">
          <div className="session__title" data-tip={session.name}>
            {session.name}
          </div>
          <div className="session__meta">
            {local ? (
              <span className="session__meta-item" data-tip={session.worktreePath}>
                <i className="ph ph-folder" />
                {homeRelative(session.worktreePath, home)}
              </span>
            ) : (
              <span className="session__meta-item" data-tip={session.branch}>
                <i className="ph ph-git-branch" />
                {session.branch}
              </span>
            )}
            {/* Cut from another branch: what the counts are against, and what Merge lands on. */}
            {status && repo && status.base !== repo.defaultBranch && (
              <span className="session__meta-item session__base" data-tip={`Merges into ${status.base}`}>
                <i className="ph ph-arrow-right" />
                {status.base}
              </span>
            )}
            {/* Once anything has landed, where it went and what came after is what is left. */}
            {status?.landing && <LandingChip landing={status.landing} />}
            {repo && (
              <KeepUpChip
                session={session}
                status={keepUp}
                git={status}
                base={status?.base ?? repo.defaultBranch}
              />
            )}
            {status && !status.landing && (
              <span style={{ whiteSpace: 'nowrap' }}>{filesChanged(status.files.length)}</span>
            )}
            {status &&
              (status.landing ? status.landing.commitsAfter > 0 : status.ahead > 0) &&
              status.unpushed !== null && <PushChip unpushed={status.unpushed} />}
            {!!status?.incoming && (
              <button
                className="pull-chip"
                disabled={pulling}
                data-tip={`Pull ${status.incoming === 1 ? 'the commit' : `${status.incoming} commits`} pushed to ${session.branch}`}
                onClick={() => void pull()}
              >
                <i className="ph ph-cloud-arrow-down" />
                {status.incoming} on origin
              </button>
            )}
          </div>
        </div>
        {/* Appears once there is something to undo — an arrangement is its own invitation. */}
        {isArranged(layout) && (
          <button
            className="icon-btn"
            title="Restore default layout"
            aria-label="Restore default layout"
            onClick={restoreLayout}
          >
            <i className="ph ph-layout" style={{ fontSize: 15 }} />
          </button>
        )}
        {/* A local session has no branch to split from. */}
        {repo && (
          <button
            className="icon-btn"
            title="Split into another session"
            aria-label="Split session"
            onClick={() => onSplit(session.id)}
          >
            <i className="ph ph-git-fork" style={{ fontSize: 15 }} />
          </button>
        )}
        {/* A local session has no repo, so there is no repo-wide setup script to write. */}
        {!local && (
          <button
            className="icon-btn"
            title="Setup script — runs in every new worktree"
            aria-label="Setup script"
            onClick={() => void editSetupScript()}
          >
            <i className="ph ph-file-code" style={{ fontSize: 15 }} />
          </button>
        )}
        <button
          className="icon-btn"
          title={`Comment for Claude (${chordHint({ kind: 'comment' }, mac)})`}
          aria-label="Comment for Claude"
          onClick={startComment}
        >
          <i className="ph ph-chat-circle-text" style={{ fontSize: 15 }} />
        </button>
        <button
          className="icon-btn"
          title="Open in VS Code"
          aria-label="Open in VS Code"
          onClick={() => {
            void window.maestro.editor.openExternal(session.worktreePath)
            onNotice(local ? 'Opening folder in VS Code…' : 'Opening worktree in VS Code…')
          }}
        >
          <i className="ph ph-arrow-square-out" style={{ fontSize: 15 }} />
        </button>
      </header>

      <div className="session__body">
        <TabBoard
          tabs={boardTabs}
          layout={layout}
          onLayout={setLayout}
          focusedGroupId={focusedGroupId}
          onFocus={focus}
          onAddTab={addConsole}
          addLabel="New console"
        />
      </div>

      <ConsoleComments
        comments={comments}
        onReveal={(comment) => {
          // Its tab may have been closed since; the comment outlives it.
          if (!groupOf(layoutRef.current, comment.tab)) return
          openTab(comment.tab)
          consolePanes.current.get(comment.tab)?.reveal(comment.id)
        }}
      />

      {keepUp?.run && (
        <UpdateDock key={keepUp.run} session={session} status={keepUp} theme={theme} active={active} />
      )}

      <footer className="session__footer">
        <button
          className="session__footer-path"
          title="Reveal in Finder"
          onClick={() => void window.maestro.app.revealPath(session.worktreePath)}
        >
          {local ? 'folder' : 'worktree'} · {homeRelative(session.worktreePath, home)}
        </button>
        <span className="spacer" />
        {status && (
          <span style={{ color: 'var(--color-neutral-600)' }}>
            +{status.insertions} −{status.deletions}
          </span>
        )}
        {setupLabel && <span className="setup-state">{setupLabel}</span>}
        {runningScripts.map((name) => (
          <span className="run-state" key={name}>
            <i className="ph ph-play" />
            {name}: running
          </span>
        ))}
      </footer>
    </main>
  )
}
