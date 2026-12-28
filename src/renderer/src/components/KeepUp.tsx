import { useCallback, useEffect, useRef, useState } from 'react'
import type { GitStatus, KeepUpStatus, Session } from '@shared/types'
import type { ThemeName } from '@shared/theme'
import TerminalView from './TerminalView'
import { aheadBehind, relativeTime } from '../lib/format'

/** Asks a session's view to bring its update's terminal up. */
export const SHOW_UPDATE = 'maestro:show-update'

const plural = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? '' : 's'}`

/** The phases that need the user before anything more happens. */
export function needsUser(status: KeepUpStatus | undefined): boolean {
  return status?.phase === 'asking' || status?.phase === 'stopped'
}

/** An update in a few words, for the header's chip and the sidebar's tooltip. */
function headline(status: KeepUpStatus): string {
  switch (status.phase) {
    case 'current':
      return status.base ? `Up to date with ${status.base}` : 'Checking for updates'
    case 'waiting':
      return `${plural(status.commits, 'commit')} ready`
    case 'resolving':
      return `Resolving ${plural(status.conflicts?.length ?? 0, 'conflict')}`
    case 'asking':
      return 'Update needs a decision'
    case 'stopped':
      return 'Update stopped'
    case 'failed':
      return 'Update failed'
    case 'skipped':
      return `${plural(status.commits, 'commit')} skipped`
  }
}

function explain(status: KeepUpStatus): string {
  const { base, commits, last } = status
  // Commits already here can still go in, so what holds them matters more than the connection.
  if (status.unreachable && status.phase !== 'failed' && status.phase !== 'waiting') return 'Could not fetch from origin. Check the connection.'
  switch (status.phase) {
    case 'current':
      return last
        ? `Merged ${plural(last.commits, 'commit')} from ${base}, ${ago(last.at)}.`
        : `Merges new commits from ${base || 'the base'} during pauses in editing.`
    case 'waiting':
      if (status.on === 'overlap') {
        return 'Your uncommitted changes touch the same files. Commit them to update.'
      }
      if (status.on === 'git') return 'Waiting for git to finish in this worktree.'
      return `${plural(commits, 'commit')} from ${base} merge cleanly. Waiting for a pause in editing.`
    case 'resolving':
      return `Claude is merging ${base} in a separate checkout.`
    case 'asking':
      return `${base} conflicts with this session. Claude has a question.`
    case 'stopped':
      return 'Claude exited before finishing the merge.'
    case 'failed':
      return status.error ?? 'git could not merge.'
    case 'skipped':
      return `Tries again when ${base} has new commits.`
  }
}

function ago(at: number): string {
  const time = relativeTime(at)
  return time === 'now' ? 'just now' : `${time} ago`
}

interface KeepUpChipProps {
  session: Session
  /** Undefined until main has looked at the session, and while it is off. */
  status: KeepUpStatus | undefined
  git: GitStatus | null
  base: string
}

/**
 * The header's ↑ ↓, which is also where keeping up is switched on. While it is on, it says how far
 * along the update is instead: ahead and behind are then Maestro's business.
 */
export function KeepUpChip({ session, status, git, base }: KeepUpChipProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [updating, setUpdating] = useState(false)
  const on = session.keepUpdated === true
  const shown: KeepUpStatus = status ?? { phase: 'current', base: '', commits: 0 }

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  /** The menu stays open, since its text is where the user reads what came of it. */
  const update = (): void => {
    setUpdating(true)
    void window.maestro.keepUp.now(session.id).finally(() => setUpdating(false))
  }

  return (
    <span className="keep-up">
      <button
        className={`keep-up__chip${on ? ` is-${shown.phase}` : ''}`}
        aria-label={on ? headline(shown) : `Keep up to date with ${base}`}
        aria-expanded={open}
        data-tip={on || git?.landing ? undefined : `Commits ahead of and behind ${base}`}
        onClick={() => setOpen((v) => !v)}
      >
        <i className="ph ph-arrows-clockwise" />
        {on ? headline(shown) : git && !git.landing && aheadBehind(git.ahead, git.behind)}
      </button>
      {open && (
        <>
          {/* Under the menu and over everything else, the editor included, whose clicks the window
              never hears about. */}
          <div className="keep-up__away" onClick={() => setOpen(false)} />
          <div className="keep-up__menu" role="dialog" aria-label={`Keep up to date with ${base}`}>
            <button
              className="keep-up__toggle"
              role="switch"
              aria-checked={on}
              onClick={() => void window.maestro.keepUp.set(session.id, !on)}
            >
              <span>Keep up to date with {base}</span>
              <span className={`keep-up__track${on ? ' is-on' : ''}`} />
            </button>
            <div className="keep-up__detail">
              {on ? explain(shown) : `Merges new commits from ${base} during pauses in editing.`}
            </div>
            {/* Only a pause can be skipped: an overlap or a busy git holds the merge back regardless. */}
            {on && (shown.phase === 'failed' || (shown.phase === 'waiting' && shown.on === 'pause')) && (
              <button className="btn btn--small" disabled={updating} onClick={update}>
                {updating ? 'Updating…' : shown.phase === 'failed' ? 'Try again' : 'Update now'}
              </button>
            )}
            {on && shown.run && (
              <button
                className="btn btn--small"
                onClick={() => {
                  setOpen(false)
                  showUpdate(session.id)
                }}
              >
                Show Claude
              </button>
            )}
          </div>
        </>
      )}
    </span>
  )
}

export function showUpdate(sessionId: string): void {
  window.dispatchEvent(new CustomEvent(SHOW_UPDATE, { detail: sessionId }))
}

/** The row's mark: there while a session keeps up, and coloured once there is something to know. */
export function KeepUpMark({ status }: { status: KeepUpStatus }): React.JSX.Element {
  return (
    <span className={`keep-up-mark is-${status.phase}`} data-tip={headline(status)}>
      <i className="ph ph-arrows-clockwise" />
      {status.phase === 'waiting' && status.commits}
    </span>
  )
}

/** Hangs under its session's row, because the question is about that session and not another one. */
export function KeepUpLine({
  status,
  name,
  onOpen
}: {
  status: KeepUpStatus
  name: string
  onOpen: () => void
}): React.JSX.Element {
  return (
    <button className="keep-up-line" aria-label={`${headline(status)}: ${name}`} onClick={onOpen}>
      <span className="keep-up-line__elbow" />
      {headline(status)}
    </button>
  )
}

/**
 * The agent working on a session's update, in a strip under that session's own panes rather than a
 * tab among them: it is about the session, and gone once it is done.
 *
 * Mounted for as long as the agent runs, because taking a terminal off the page ends its process.
 */
export function UpdateDock({
  session,
  status,
  theme,
  active
}: {
  session: Session
  status: KeepUpStatus
  theme: ThemeName
  active: boolean
}): React.JSX.Element {
  const asking = needsUser(status)
  /** What the user last chose. Until they have, it opens by itself when it needs them. */
  const [chosen, setChosen] = useState<boolean | null>(null)
  /** Only opening it by hand takes the keyboard: a question must not land under someone's typing. */
  const [focused, setFocused] = useState(false)
  const open = chosen ?? asking
  const visible = open && active

  // Only for that showing: coming back to the session later leaves the keyboard with its own Claude.
  const wasVisible = useRef(visible)
  useEffect(() => {
    if (wasVisible.current && !visible) setFocused(false)
    wasVisible.current = visible
  }, [visible])

  useEffect(() => {
    const show = (e: Event): void => {
      if ((e as CustomEvent<string>).detail !== session.id) return
      setChosen(true)
      setFocused(true)
    }
    window.addEventListener(SHOW_UPDATE, show)
    return () => window.removeEventListener(SHOW_UPDATE, show)
  }, [session.id])

  const spawn = useCallback(() => window.maestro.pty.update(session.id), [session.id])
  const conflicts = status.conflicts ?? []

  return (
    <section
      className={`update-dock${asking ? ' is-asking' : ''}`}
      aria-label={`Update from ${status.base}`}
      style={{ display: open ? undefined : 'none' }}
    >
      <header className="update-dock__head">
        <i className="ph ph-arrows-clockwise" />
        <span className="update-dock__title">Updating from {status.base}</span>
        <span className="update-dock__files" data-tip={conflicts.join(', ')}>
          {plural(conflicts.length, 'conflict')} · this session’s files are untouched
        </span>
        {status.phase === 'stopped' && (
          <button
            className="btn btn--small"
            onClick={() => void window.maestro.keepUp.retry(session.id)}
          >
            Try again
          </button>
        )}
        <button
          className="btn btn--small btn--ghost"
          onClick={() => void window.maestro.keepUp.skip(session.id)}
        >
          Skip this update
        </button>
        <button className="icon-btn-bare" aria-label="Hide update" onClick={() => setChosen(false)}>
          <i className="ph ph-x" />
        </button>
      </header>
      <div className="update-dock__term">
        <TerminalView
          theme={theme}
          spawn={spawn}
          startToken={1}
          hidden={!visible}
          autoFocus={focused}
          shiftEnterNewline
        />
      </div>
    </section>
  )
}
