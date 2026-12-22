/**
 * Text as pastes small enough that Claude Code shows them as text.
 *
 * One paste over three lines or 800 characters collapses to a `[Pasted text #N]` placeholder, which
 * would hide review comments from the person about to send them. Each piece is pasted as-is and
 * carries its own leading newline, so the pieces joined are the text.
 */
export function pasteChunks(text: string, maxNewlines = 2, maxChars = 700): string[] {
  const pieces: string[] = []
  let current = ''
  const newlines = (s: string): number => s.split('\n').length - 1
  const push = (): void => {
    if (current) pieces.push(current)
    current = ''
  }
  text.split('\n').forEach((line, i) => {
    let segment = (i > 0 ? '\n' : '') + line
    if (newlines(current) + newlines(segment) > maxNewlines || current.length + segment.length > maxChars) push()
    // A line too long for one paste goes in several, with no newline between them.
    while (segment.length > maxChars) {
      push()
      pieces.push(segment.slice(0, maxChars))
      segment = segment.slice(maxChars)
    }
    current += segment
  })
  push()
  return pieces
}
