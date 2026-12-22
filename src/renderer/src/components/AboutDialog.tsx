import { useState } from 'react'
import type { UpdateStatus } from '@shared/types'
import Modal from './Modal'
import { homeRelative } from '../lib/format'

interface AboutDialogProps {
  /** Which data directory this instance uses — `dev` and `custom` keep their own. */
  profile: 'stable' | 'dev' | 'custom'
  /** The checkout an unpackaged run came out of, empty for the installed app. */
  sourceLabel: string
  worktreeRoot: string
  localRoot: string
  home: string
  update: UpdateStatus
  onClose: () => void
}

const PROFILE_WORD: Record<'stable' | 'dev' | 'custom', string> = {
  stable: 'Installed',
  dev: 'Dev',
  custom: 'Custom profile'
}

/** What a check found. The sidebar's button is what acts on it. */
function found(update: UpdateStatus): string {
  switch (update.state) {
    case 'none':
      return 'No updates.'
    case 'available':
      return update.changes === 1 ? '1 change available.' : `${update.changes} changes available.`
    case 'ready':
    case 'restart':
      return 'Update available.'
    case 'building':
    case 'applying':
      return 'Updating…'
    case 'failed':
      return update.message
  }
}

/** What this Maestro is and where it keeps things — the answers worth having in front of you. */
export default function AboutDialog({
  profile,
  sourceLabel,
  worktreeRoot,
  localRoot,
  home,
  update,
  onClose
}: AboutDialogProps): React.JSX.Element {
  const [checking, setChecking] = useState(false)
  /** What went wrong with the last check, '' if nothing did; null before the first. */
  const [problem, setProblem] = useState<string | null>(null)
  const check = async (): Promise<void> => {
    setChecking(true)
    try {
      setProblem(await window.maestro.update.check())
    } catch {
      setProblem('Could not check for updates. Try again.')
    } finally {
      setChecking(false)
    }
  }

  const rows = [
    ['Running', sourceLabel ? `${PROFILE_WORD[profile]} · ${sourceLabel}` : PROFILE_WORD[profile]],
    ['Worktrees', homeRelative(worktreeRoot, home)],
    ['Local folders', homeRelative(localRoot, home)]
  ]

  return (
    <Modal onClose={onClose} width={420} label="About Maestro">
      <div className="modal__title">About Maestro</div>

      <div className="about">
        {rows.map(([label, value]) => (
          <div className="about__row" key={label}>
            <span className="about__label">{label}</span>
            <span className="about__value" data-tip={value}>
              {value}
            </span>
          </div>
        ))}
      </div>

      {!checking && problem !== null && (
        <div className={problem ? 'modal__error' : 'modal__note'} role="status">
          {problem || found(update)}
        </div>
      )}

      <div className="modal__actions">
        <button className="btn" onClick={() => void check()} disabled={checking}>
          {checking ? 'Checking…' : 'Check for updates'}
        </button>
        <button className="btn btn--primary" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  )
}
