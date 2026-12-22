import { webContents, type WebContents, type WebFrameMain } from 'electron'
import { THEMES } from '@shared/theme'
import { resolvedTheme } from './theme'

/**
 * Pick mode: the next click in a session's editor chooses what a review comment is about.
 *
 * Run inside the embedded workbench, in every frame of it — Git Graph and other extension views
 * are iframes, and only main can reach into those. Each frame outlines what is under the pointer
 * and swallows the click, so picking a commit does not also check it out or open it.
 *
 * Text can be dragged over instead of clicked: code selects as the editor always does, and any
 * other text the page lets you select is picked as the words selected, within what holds them.
 */

/** Something picked that is not code. */
export type PickedThing =
  | { kind: 'commit'; commit: string | null; label: string; area: string }
  | { kind: 'ref'; label: string; area: string }
  /** `fromText` when nothing named it and the label is just the text it shows. */
  | { kind: 'item'; label: string; title: string; area: string; path?: string; fromText?: boolean }

/** What a click or a drag landed on, as the page describes it. */
export type Picked =
  /** Code: the editor already has the cursor or the selection where the user put it. */
  | { kind: 'code' }
  | { kind: 'text'; text: string; within: PickedThing }
  | PickedThing

const BANNER = 'Click or drag over what to comment on. Esc cancels.'

/** The script run in each frame. Resolves with what was clicked, or null when cancelled. */
function pickerScript(accent: string, top: boolean): string {
  return `(() => new Promise((resolve) => {
  window.__maestroPickCancel?.()
  // A pick that just ended may still be holding back the rest of its click; this one starts clean.
  window.__maestroPickLeftover?.()
  const accent = ${JSON.stringify(accent)}
  const style = document.createElement('style')
  style.textContent = '* { cursor: crosshair !important; }'
  const box = document.createElement('div')
  box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;box-sizing:border-box;border-radius:4px;display:none;border:2px solid ' + accent + ';background:' + accent + '22'
  const nodes = [style, box]
  if (${top}) {
    const banner = document.createElement('div')
    banner.textContent = ${JSON.stringify(BANNER)}
    banner.style.cssText = 'position:fixed;top:8px;left:50%;transform:translateX(-50%);z-index:2147483647;pointer-events:none;padding:6px 12px;border-radius:6px;font:12px system-ui,sans-serif;color:#fff;background:' + accent
    nodes.push(banner)
  }
  ;(document.head ?? document.documentElement).append(style)
  for (const n of nodes.slice(1)) (document.body ?? document.documentElement).append(n)

  const text = (el) => (el?.textContent ?? '').replace(/\\s+/g, ' ').trim()
  const areaOf = (el) => {
    const pane = el.closest('.pane')
    const paneTitle = pane ? text(pane.querySelector('.pane-header .title')) : ''
    const part = el.closest('.part')
    const partTitle = part ? text(part.querySelector('.composite.title .title-label')) : ''
    if (el.closest('.tabs-container')) return 'editor tabs'
    return [partTitle, paneTitle].filter(Boolean).join(' › ')
  }
  const describe = (el) => {
    if (!(el instanceof Element)) return null
    const editor = el.closest('.monaco-editor')
    if (editor && el.closest('.lines-content, .margin') && !el.closest('.zone-widget, .overlayWidgets, .contentWidgets')) {
      return { el: el.closest('.view-line') ?? el.closest('.margin-view-overlays > div') ?? el, info: { kind: 'code' } }
    }
    const ref = el.closest('.gitRef[data-name]')
    if (ref) return { el: ref, info: { kind: 'ref', label: ref.getAttribute('data-name'), area: 'Git Graph' } }
    const commit = el.closest('tr.commit')
    if (commit) {
      const hash = [...commit.querySelectorAll('[title]')].map((n) => n.getAttribute('title')).find((t) => /^[0-9a-f]{40}$/.test(t ?? ''))
      return { el: commit, info: { kind: 'commit', commit: hash ?? null, label: text(commit.querySelector('.description .text')), area: 'Git Graph' } }
    }
    const tree = el.closest('.explorer-folders-view')
    const fileRow = tree && el.closest('.monaco-list-row')
    if (fileRow) {
      // The tree only shows names; the path is the names of the rows above it, one level up each.
      const rows = [...tree.querySelectorAll('.monaco-list-row')].sort((a, b) => parseFloat(a.style.top) - parseFloat(b.style.top))
      const parts = [fileRow.getAttribute('aria-label')]
      let level = Number(fileRow.getAttribute('aria-level'))
      for (let i = rows.indexOf(fileRow) - 1; i >= 0 && level > 1; i--) {
        const l = Number(rows[i].getAttribute('aria-level'))
        if (l < level) { parts.unshift(rows[i].getAttribute('aria-label')); level = l }
      }
      return { el: fileRow, info: { kind: 'item', label: parts.at(-1), title: '', area: areaOf(fileRow), path: level === 1 ? parts.join('/') : undefined } }
    }
    const row = el.closest('.monaco-list-row, .tab')
    const named = row ?? el.closest('[aria-label], [title]') ?? el
    const icon = named.querySelector?.('.monaco-icon-label[title]')
    return {
      el: named,
      info: {
        kind: 'item',
        label: (named.getAttribute('aria-label') || named.getAttribute('title') || text(named)).slice(0, 200),
        fromText: !named.getAttribute('aria-label') && !named.getAttribute('title'),
        title: icon?.getAttribute('title') ?? '',
        area: areaOf(named)
      }
    }
  }

  // Controls and rows act on a press, so a press there picks them at once. Anywhere else the press
  // reaches the page, where it may start a text selection; the release decides what was meant.
  const INTERACTIVE = '.monaco-list-row, tr.commit, .gitRef, .tab, button, a, input, textarea, select, [role=button], [role=tab], [role=option], [role=treeitem], [role=checkbox], .monaco-sash, .scrollbar, .action-item'

  let done = false
  /** What the press landed on, while a press that may become a drag is held. */
  let pressed = null
  const swallow = (e) => { e.preventDefault(); e.stopImmediatePropagation() }
  const onMove = (e) => {
    if (pressed) { box.style.display = 'none'; return }
    const picked = describe(e.target)
    if (!picked) return
    const r = picked.el.getBoundingClientRect()
    Object.assign(box.style, { display: 'block', left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' })
  }
  const onOut = (e) => { if (!e.relatedTarget) box.style.display = 'none' }
  const onDown = (e) => {
    if (done) return swallow(e)
    if (e.button !== 0) return swallow(e)
    if (pressed) return
    const picked = describe(e.target)
    if (!picked) return swallow(e)
    if (picked.info.kind === 'code' || !(e.target instanceof Element) || !e.target.closest(INTERACTIVE)) {
      // A selection left from before pick mode must not be read as this drag's.
      if (picked.info.kind !== 'code') window.getSelection()?.removeAllRanges()
      pressed = picked
      return
    }
    swallow(e)
    finish(picked.info)
  }
  const onUp = (e) => {
    if (done || !pressed) return
    const held = pressed
    pressed = null
    if (held.info.kind === 'code') return finish({ kind: 'code' })
    const selection = window.getSelection()
    const words = (selection?.toString() ?? '').trim()
    const anchor = selection?.anchorNode
    const holder = describe(anchor instanceof Element ? anchor : anchor?.parentElement)
    if (words && holder && holder.info.kind !== 'code') {
      return finish({ kind: 'text', text: words.slice(0, 2000), within: holder.info })
    }
    finish(held.info)
  }
  const onKey = (e) => {
    const toggle = (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'c'
    if (e.key === 'Escape' || toggle) { swallow(e); finish(null) }
  }
  const swallowed = ['click', 'dblclick', 'auxclick', 'contextmenu']
  for (const t of swallowed) window.addEventListener(t, swallow, true)
  window.addEventListener('pointerdown', onDown, true)
  window.addEventListener('mousedown', onDown, true)
  window.addEventListener('mouseup', onUp, true)
  window.addEventListener('mousemove', onMove, true)
  window.addEventListener('mouseout', onOut, true)
  window.addEventListener('keydown', onKey, true)

  function finish(value) {
    if (done) return
    done = true
    for (const n of nodes) n.remove()
    window.removeEventListener('mouseup', onUp, true)
    window.removeEventListener('mousemove', onMove, true)
    window.removeEventListener('mouseout', onOut, true)
    window.removeEventListener('keydown', onKey, true)
    delete window.__maestroPickCancel
    // The rest of the click that picked something still has to be kept from the page.
    const leftover = () => {
      clearTimeout(timer)
      for (const t of [...swallowed, 'pointerup', 'mouseup']) window.removeEventListener(t, swallow, true)
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('mousedown', onDown, true)
      if (window.__maestroPickLeftover === leftover) delete window.__maestroPickLeftover
    }
    // A press that picked at once still has its release to come.
    if (!value || (value.kind !== 'code' && value.kind !== 'text')) {
      window.addEventListener('pointerup', swallow, true)
      window.addEventListener('mouseup', swallow, true)
    }
    const timer = setTimeout(leftover, 400)
    window.__maestroPickLeftover = leftover
    resolve(value)
  }
  window.__maestroPickCancel = () => finish(null)
}))()`
}

/** The embedded workbench showing this folder, if one is loaded. */
export function guestFor(folder: string): WebContents | null {
  for (const contents of webContents.getAllWebContents()) {
    if (contents.getType() !== 'webview' || contents.isDestroyed()) continue
    try {
      if (new URL(contents.getURL()).searchParams.get('folder') === folder) return contents
    } catch {
      // Not loaded yet.
    }
  }
  return null
}

const active = new Map<number, () => void>()

function frames(guest: WebContents): WebFrameMain[] {
  try {
    return guest.mainFrame.framesInSubtree
  } catch {
    return []
  }
}

/** Ends pick mode in this workbench, if it is running. True when there was one to end. */
export function cancelPick(guest: WebContents): boolean {
  const running = active.get(guest.id)
  running?.()
  return !!running
}

/** Ends pick mode in every workbench, for an Esc pressed outside them. */
export function cancelAllPicks(): void {
  for (const running of [...active.values()]) running()
}

/**
 * Runs pick mode in a workbench and resolves with what was clicked, or null when it was cancelled
 * — by Esc, by asking again while it runs, or by the workbench going away.
 */
export function pick(guest: WebContents): Promise<Picked | null> {
  const running = active.get(guest.id)
  if (running) {
    running()
    return Promise.resolve(null)
  }
  const accent = THEMES[resolvedTheme()].accent
  const all = frames(guest)
  const cancelAll = (): void => {
    for (const frame of frames(guest)) {
      frame.executeJavaScript('window.__maestroPickCancel?.()').catch(() => {})
    }
  }
  return new Promise<Picked | null>((resolve) => {
    let settled = false
    const settle = (value: Picked | null): void => {
      if (settled) return
      settled = true
      active.delete(guest.id)
      guest.off('destroyed', gone)
      cancelAll()
      resolve(value)
    }
    const gone = (): void => settle(null)
    guest.once('destroyed', gone)
    active.set(guest.id, () => settle(null))
    for (const frame of all) {
      const top = frame === guest.mainFrame
      frame
        .executeJavaScript(pickerScript(accent, top), true)
        .then(async (result: unknown) => {
          const value = result as Picked | null
          // A view in an iframe knows nothing of the workbench around it; its editor tab names it.
          const thing = value?.kind === 'text' ? value.within : value
          if (!top && thing && thing.kind !== 'code' && !thing.area) {
            const tab = await guest.mainFrame
              .executeJavaScript(`document.querySelector('.tab.active')?.getAttribute('aria-label') ?? ''`)
              .catch(() => '')
            thing.area = String(tab)
          }
          settle(value)
        })
        // A frame that cannot run it (blank, navigating) simply takes no part.
        .catch(() => {})
    }
  })
}
