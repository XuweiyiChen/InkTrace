/**
 * How the agent looks at a project: lines of a file, where words occur, the outline. Used by the
 * server, which runs these tools for the agent (and reads Word and PDF files as text), and by an
 * agent talking to a server without them.
 */

/** a file with its text: a text file, or another kind read as text */
export interface LookText {
  path: string
  text: string
  /** what the text is, when the file is not a text file ("a Word file shown as LaTeX") */
  shown?: string
}

export const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
export const oneLine = (s: string, n: number) => clip(s.replace(/\s+/g, ' ').trim(), n)

const numbered = (text: string, from: number, to: number) =>
  text
    .split('\n')
    .slice(from - 1, to)
    .map((l, i) => `${String(from + i).padStart(5)}  ${l}`)
    .join('\n')

const find = (texts: LookText[], path: string) => texts.find((x) => x.path === path) ?? texts.find((x) => x.path.endsWith('/' + path))

/** lines of a file, numbered (at most 400) */
export function readLines(texts: LookText[], path: string, from: number, to: number) {
  const f = find(texts, path)
  if (!f) return `read ${path}: no such file (files: ${texts.map((x) => x.path).slice(0, 40).join(', ')})`
  const n = f.text.split('\n').length
  const a = Math.min(Math.max(1, from || 1), n)
  const b = Math.min(n, Math.max(a, to || a + 199), a + 399)
  return `read ${f.path}${f.shown ? ` (${f.shown}; read-only)` : ''}, lines ${a}–${b} of ${n}:\n${clip(numbered(f.text, a, b), 40_000)}`
}

/** where words occur, as file:line (case does not matter; at most 80) */
export function searchText(texts: LookText[], words: string, path: string) {
  const want = words.toLowerCase()
  if (!want.trim()) return 'search: nothing to search for'
  const hits: string[] = []
  for (const f of texts) {
    if (path && f.path !== path) continue
    f.text.split('\n').forEach((l, i) => {
      if (hits.length < 80 && l.toLowerCase().includes(want)) hits.push(`${f.path}:${i + 1}: ${oneLine(l, 200)}`)
    })
  }
  return `search "${words}"${path ? ` in ${path}` : ''}:${hits.length ? `\n${hits.join('\n')}` : ' not found'}`
}

/** sections, figures, tables and labels, with file:line */
export function outlineText(texts: LookText[]) {
  const out: string[] = []
  for (const f of texts.filter((x) => x.path.endsWith('.tex'))) {
    f.text.split('\n').forEach((l, i) => {
      const at = `${f.path}:${i + 1}`
      const sec = /\\(part|chapter|section|subsection|subsubsection|paragraph)\*?\s*(\[[^\]]*\])?\s*\{([^}]*)\}/.exec(l)
      if (sec) out.push(`${at}  ${sec[1]}: ${oneLine(sec[3], 100)}`)
      const env = /\\begin\{(figure\*?|table\*?|algorithm|equation|align)\}(\[[^\]]*\])?/.exec(l)
      if (env) out.push(`${at}  begin ${env[1]}${env[2] ?? ''}`)
      const cap = /\\caption\s*\{(.*)/.exec(l)
      if (cap) out.push(`${at}  caption: ${oneLine(cap[1], 100)}`)
      for (const m of l.matchAll(/\\label\{([^}]*)\}/g)) out.push(`${at}  label ${m[1]}`)
      for (const m of l.matchAll(/\\(input|include)\{([^}]*)\}/g)) out.push(`${at}  ${m[1]} ${m[2]}`)
    })
  }
  return out.length ? `outline:\n${clip(out.slice(0, 600).join('\n'), 40_000)}` : 'outline: no sections, figures or tables found'
}

/** Files the agent reads as text though they are not text files: Word and OpenDocument as LaTeX, PDF as its text. */
export function readableKind(path: string): 'docx' | 'odt' | 'pdf' | 'doc' | null {
  const ext = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase()
  return ext === 'docx' || ext === 'odt' || ext === 'pdf' || ext === 'doc' ? ext : null
}

/** what a file that is not text is, in a few words, for the agent */
export function fileKindText(path: string, mime?: string | null) {
  const k = readableKind(path)
  if (k === 'docx') return 'Word document'
  if (k === 'doc') return 'Word document (old .doc)'
  if (k === 'odt') return 'OpenDocument text'
  if (k === 'pdf') return 'PDF'
  if (mime?.startsWith('image/') || /\.(png|jpe?g|gif|svg|webp|eps)$/i.test(path)) return 'image'
  return mime || 'binary file'
}

/** a size in bytes, for people and the agent */
export const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

// ---- a person's conversation with the agent in a paper

/** what became of an agent task, as the agent sees it */
export interface LookOutcome {
  status: string
  reverted: boolean
  applied: number
  proposed: number
  accepted: number
  rejected: number
  pending: number
  notes: Array<{ before: string; after: string; comment: string }>
}
/** one message of the conversation; `n` numbers it in the whole conversation, oldest first */
export interface LookMessage {
  n?: number
  at: string
  who: 'person' | 'agent'
  name?: string
  text: string
  task?: LookOutcome | null
}

/** What became of an agent task, in a few words. */
export function outcome(t: LookOutcome) {
  if (t.reverted) return ' [then undone]'
  if (t.applied && !t.proposed) return ` [wrote ${t.applied} edit(s) directly]`
  if (!t.proposed) return t.status === 'failed' ? ' [failed]' : ''
  return ` [proposed ${t.proposed} piece(s): ${t.accepted} accepted, ${t.rejected} rejected, ${t.pending} still pending]`
}

const who = (m: LookMessage) => `${m.n ? `#${m.n} ` : ''}${m.who === 'person' ? `${m.name || 'A member'} (${m.at.slice(0, 16).replace('T', ' ')})` : 'You (the agent)'}`
const fullMessage = (m: LookMessage, max = 4000) =>
  [`${who(m)}: ${clip(m.text.trim(), max)}${m.task ? outcome(m.task) : ''}`, ...(m.task?.notes ?? []).map((x) => `  rejected "${x.before}" → "${x.after}", with the note: ${x.comment}`)].join('\n')

/**
 * The conversation so far: the newest messages in full, within `budget` characters. Numbered
 * messages (`searchable`): the ones before are left for the history tool to find. Otherwise older
 * ones get a line each.
 */
export function historyText(h: LookMessage[], budget: number, searchable = false) {
  const out: string[] = []
  let room = budget
  let i = h.length - 1
  for (; i >= 0; i--) {
    const t = fullMessage(h[i])
    if (t.length > room) break
    out.unshift(t)
    room -= t.length + 1
  }
  if (searchable && i >= 0) {
    // numbered in the whole conversation, which may be longer than what was handed over
    const before = h[i].n ?? i + 1
    out.unshift(`(${before} earlier message(s), #1–#${before}, not shown: {"tool": "history"} finds them by words, or shows them by number)`)
    return out.join('\n')
  }
  for (; i >= 0; i--) {
    const t = `${who(h[i])}: ${oneLine(h[i].text, 160)}${h[i].task ? outcome(h[i].task!) : ''}`
    if (t.length > room) break
    out.unshift(t)
    room -= t.length + 1
  }
  if (i >= 0) out.unshift(`(${i + 1} earlier message(s) left out)`)
  return out.join('\n')
}

/**
 * The history tool: messages that have all the words (case does not matter; the newest 12), or
 * messages #from–#to in full (at most 30).
 */
export function historyLook(h: LookMessage[], words: string, from: number, to: number) {
  if (!h.length) return 'history: no earlier conversation in this paper'
  const terms = words.toLowerCase().split(/\s+/).filter(Boolean)
  if (terms.length) {
    const hits = h.filter((m) => terms.every((t) => m.text.toLowerCase().includes(t) || (m.name ?? '').toLowerCase().includes(t)))
    if (!hits.length) return `history "${words}": not found in ${h.length} message(s)`
    const shown = hits.slice(-12)
    return `history "${words}": ${hits.length} message(s)${hits.length > shown.length ? `, the newest ${shown.length}` : ''}:\n${clip(shown.map((m) => fullMessage(m, 1500)).join('\n'), 30_000)}`
  }
  const last = h[h.length - 1].n ?? h.length
  const a = Math.max(1, from || last - 9)
  const b = Math.min(last, Math.max(a, to || a + 9), a + 29)
  const shown = h.filter((m, i) => (m.n ?? i + 1) >= a && (m.n ?? i + 1) <= b)
  return `history #${a}–#${b} of ${last}:\n${shown.length ? clip(shown.map((m) => fullMessage(m)).join('\n'), 40_000) : '(none)'}`
}
