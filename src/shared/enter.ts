/**
 * What Enter does, everywhere in Maestro — dialogs, the Claude terminal, comments in the editor:
 * Enter and ⌘Enter (Ctrl+Enter) send; Shift+Enter and ⌥Enter (Alt+Enter) start a new line.
 * The same keys Claude Code itself uses.
 */
export function enterIntent(e: {
  key: string
  shiftKey: boolean
  altKey: boolean
}): 'send' | 'newline' | null {
  if (e.key !== 'Enter') return null
  return e.shiftKey || e.altKey ? 'newline' : 'send'
}
