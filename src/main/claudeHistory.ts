import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Conversation } from '@shared/types'
import { claudeHistoryDirs } from './sessions'

/**
 * Reads Claude Code's own conversation store so the user can pick which conversation a session
 * resumes, rather than relying on `--continue` and hoping it lands on the right one.
 *
 * `--continue` also silently declines a conversation that another Claude still holds open, which
 * is what produces "No conversation found to continue" for a worktree whose terminal session is
 * still running. Resuming by explicit id — forking when it is still live — avoids that entirely.
 */

/** A conversation written to within this window is assumed to still be open elsewhere. */
const LIVE_WINDOW_MS = 3 * 60 * 1000

/** Guard against parsing something pathological; real transcripts are a few MB. */
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024

interface TranscriptEntry {
  type?: string
  uuid?: string
  /** Written by Claude Code itself, in the user's place. */
  isMeta?: boolean
  customTitle?: string
  aiTitle?: string
  lastPrompt?: string
  timestamp?: string
  message?: { content?: unknown }
}

/**
 * A parsed transcript, plus the one thing the renderer has no use for: whether the title was
 * actually written by Claude or merely fell back to the opening prompt. Naming a session needs
 * that distinction — the opening prompt is the text we are trying to replace.
 */
interface Parsed extends Conversation {
  /** Claude's own title for the conversation, or the user's if they renamed it. '' when neither. */
  named: string
}

/**
 * What the user typed in a turn. Turns whose content is a wrapper — system reminders, command
 * output, caveats — come back empty: they are machinery, not something the user would recognise.
 */
function typedText(entry: TranscriptEntry): string {
  const content = entry.message?.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    const part = content.find(
      (p): p is { type: string; text: string } =>
        typeof p === 'object' && p !== null && (p as { type?: string }).type === 'text'
    )
    text = part?.text ?? ''
  }
  text = text.trim()
  return text.startsWith('<') ? '' : text
}

/** The opening line the user typed, used to name a conversation Claude never titled. */
function openingPrompt(entry: TranscriptEntry): string {
  return typedText(entry).split('\n').find((line) => line.trim())?.trim().slice(0, 90) ?? ''
}

async function parseTranscript(file: string, id: string, now: number): Promise<Parsed | null> {
  let info: Awaited<ReturnType<typeof stat>>
  try {
    info = await stat(file)
  } catch {
    return null
  }
  if (!info.isFile() || info.size === 0 || info.size > MAX_TRANSCRIPT_BYTES) return null

  let customTitle = ''
  let aiTitle = ''
  let firstPrompt = ''
  let lastPrompt = ''
  let messages = 0
  let lastEntryAt = 0

  try {
    const text = await readFile(file, 'utf8')
    for (const line of text.split('\n')) {
      if (!line) continue
      let entry: TranscriptEntry
      try {
        entry = JSON.parse(line) as typeof entry
      } catch {
        continue
      }
      if (entry.timestamp) {
        const at = Date.parse(entry.timestamp)
        if (Number.isFinite(at) && at > lastEntryAt) lastEntryAt = at
      }
      // Titles and prompts are appended over the life of a session; the last one wins.
      if (entry.type === 'custom-title' && entry.customTitle) customTitle = entry.customTitle
      else if (entry.type === 'ai-title' && entry.aiTitle) aiTitle = entry.aiTitle
      else if (entry.type === 'last-prompt' && entry.lastPrompt) lastPrompt = entry.lastPrompt
      else if (entry.type === 'user' || entry.type === 'assistant') {
        messages++
        if (entry.type === 'user' && !firstPrompt) firstPrompt = openingPrompt(entry)
      }
    }
  } catch {
    return null
  }

  if (messages === 0) return null

  /*
   * Recency comes from the timestamps inside the transcript, not the file's mtime.
   *
   * Copying a history directory — which relocating a worktree does — restamps every file with the
   * copy time, and not in recency order. Sorting by mtime therefore reordered the conversations
   * and "continue most recent" handed back the wrong one. The in-file timestamps are the
   * conversation's own record and survive being copied.
   */
  const updatedAt = lastEntryAt || info.mtimeMs

  /*
   * Claude writes an `ai-title` entry of its own a few lines into every conversation; `custom-title`
   * is the user overriding it by hand, so it wins. Either beats the opening line, which is only a
   * fallback for a conversation too young to have been titled at all.
   */
  const named = customTitle || aiTitle

  return {
    id,
    named,
    title: named || firstPrompt,
    lastPrompt: lastPrompt.slice(0, 160),
    updatedAt,
    messages,
    live: now - updatedAt < LIVE_WINDOW_MS
  }
}

async function parseAll(worktreePath: string): Promise<Parsed[]> {
  const now = Date.now()
  const found = new Map<string, Parsed>()

  for (const dir of claudeHistoryDirs(worktreePath)) {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const id = name.slice(0, -'.jsonl'.length)
      if (found.has(id)) continue
      const parsed = await parseTranscript(join(dir, name), id, now)
      if (parsed) found.set(id, parsed)
    }
  }

  return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt)
}

/** Conversations Claude Code has for a directory, most recently active first. */
export async function listConversations(worktreePath: string): Promise<Conversation[]> {
  return parseAll(worktreePath)
}

/**
 * The newest conversation in this worktree, with the title Claude has given it — empty while it
 * has not written one yet. This is what names a session: the agent already summarises its own
 * conversation a few seconds in, so Maestro reads that instead of asking a model itself.
 *
 * Null means nothing has been said here at all, which is a different thing from an untitled
 * conversation and the reason this returns the conversation rather than the title alone. A session
 * whose first message is typed into Claude rather than passed at launch sits in that state for as
 * long as the user takes to write it, and a title is not late until there is something to title.
 * `parseAll` already drops a transcript with no exchange in it, so an empty list is that state.
 */
export async function newestConversation(
  worktreePath: string
): Promise<{ id: string; title: string } | null> {
  const [newest] = await parseAll(worktreePath)
  return newest ? { id: newest.id, title: newest.named } : null
}

/**
 * The newest conversation in this worktree as it stands, for a split to carry over. Its Claude may
 * be writing to it, so a line only half there is dropped.
 *
 * So are its titles: a fork inherits them, and the split would be named after the session it left.
 */
export async function snapshotConversation(
  worktreePath: string
): Promise<{ id: string; text: string } | null> {
  const newest = await newestConversation(worktreePath)
  if (!newest) return null
  for (const dir of claudeHistoryDirs(worktreePath)) {
    let text: string
    try {
      text = await readFile(join(dir, `${newest.id}.jsonl`), 'utf8')
    } catch {
      // Try the next encoding variant.
      continue
    }
    const lines = text.slice(0, text.lastIndexOf('\n') + 1).split('\n')
    return { id: newest.id, text: lines.filter((line) => !isTitle(line)).join('\n') }
  }
  return null
}

function isTitle(line: string): boolean {
  if (!line.includes('-title"')) return false
  try {
    const { type } = JSON.parse(line) as TranscriptEntry
    return type === 'ai-title' || type === 'custom-title'
  } catch {
    return false
  }
}

/** The first message typed into a split session, and the last few it was split after. */
export interface SplitOpening {
  earlier: string[]
  /** Empty until something is said in the split itself. */
  message: string
}

/**
 * How a split's own conversation opens. A fork repeats the entries it carried over under their
 * original uuids, so the first message with a new one is the split's own.
 *
 * Null when `conversationId` is no fork of `carriedId`: a conversation begun from nothing here,
 * which Claude titles itself.
 */
export async function splitOpening(
  worktreePath: string,
  conversationId: string,
  carriedId: string
): Promise<SplitOpening | null> {
  const carried = new Set(
    (await readEntries(worktreePath, carriedId)).flatMap((entry) => entry.uuid ?? [])
  )
  const earlier: string[] = []
  let message = ''
  let isFork = false
  for (const entry of await readEntries(worktreePath, conversationId)) {
    const isCarried = entry.uuid !== undefined && carried.has(entry.uuid)
    if (isCarried) isFork = true
    if (message || entry.type !== 'user' || entry.isMeta) continue
    const text = typedText(entry)
    if (!text || text.startsWith('[Request interrupted')) continue
    if (isCarried) earlier.push(text.slice(0, 500))
    else message = text.slice(0, 4000)
  }
  return isFork ? { earlier: earlier.slice(-5), message } : null
}

async function readEntries(worktreePath: string, id: string): Promise<TranscriptEntry[]> {
  for (const dir of claudeHistoryDirs(worktreePath)) {
    let text: string
    try {
      text = await readFile(join(dir, `${id}.jsonl`), 'utf8')
    } catch {
      // Try the next encoding variant.
      continue
    }
    return text.split('\n').flatMap((line) => {
      try {
        return [JSON.parse(line) as TranscriptEntry]
      } catch {
        return []
      }
    })
  }
  return []
}
