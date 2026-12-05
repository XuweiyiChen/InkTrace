/**
 * What an agent changed in its copy of a file, as edits the server can place
 * in the live text: each one says what to find in the text the agent started
 * from (with a line or two around it when the changed part alone is short or
 * occurs more than once) and what to put there, and where it was (`near`).
 * The server then splits each edit into word-level proposals.
 */
export interface TextChange {
  find: string
  replace: string
  /** where `find` starts in the old text */
  near: number
}

/** lines with their line breaks, so that joining them gives the text back */
const linesOf = (s: string) => (s ? s.match(/[^\n]*\n|[^\n]+$/g) ?? [] : [])

/** Pairs of equal lines (i in a, j in b), in order: a longest common subsequence of the middle. */
function common(a: string[], b: string[]): Array<[number, number]> {
  const n = a.length
  const m = b.length
  if (!n || !m) return []
  // too large for a table: no line in common (the whole middle is one change)
  if (n * m > 25_000_000) return []
  const w = m + 1
  const t = new Uint32Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
  const out: Array<[number, number]> = []
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (a[i] === b[j]) {
      out.push([i, j])
      i++
      j++
    } else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) i++
    else j++
  }
  return out
}

interface Hunk {
  a0: number
  a1: number
  b0: number
  b1: number
}

/** The runs of lines that differ: [a0, a1) in the old lines, [b0, b1) in the new. */
function hunksOf(a: string[], b: string[]): Hunk[] {
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++
  const pairs = common(a.slice(pre, a.length - suf), b.slice(pre, b.length - suf)).map(([i, j]) => [i + pre, j + pre] as [number, number])
  pairs.push([a.length - suf, b.length - suf])
  const out: Hunk[] = []
  let i = pre
  let j = pre
  for (const [pi, pj] of pairs) {
    if (pi > i || pj > j) out.push({ a0: i, a1: pi, b0: j, b1: pj })
    i = pi + 1
    j = pj + 1
  }
  return out
}

const count = (text: string, s: string) => {
  let k = 0
  for (let i = text.indexOf(s); i >= 0 && k < 2; i = text.indexOf(s, i + 1)) k++
  return k
}

/**
 * The edits that turn `before` into `after`. At most `max` of them: when there would be
 * more, changes close together are joined.
 */
export function textChanges(before: string, after: string, max = 300): TextChange[] {
  if (before === after) return []
  const a = linesOf(before)
  const b = linesOf(after)
  const starts: number[] = []
  let off = 0
  for (const l of a) {
    starts.push(off)
    off += l.length
  }
  starts.push(off)
  /**
   * Join changes that touch, or are at most `gap` equal lines apart. Between two changes all
   * lines are equal, as many in the old text as in the new, so a joined change stays aligned.
   */
  const join = (hs: Hunk[], gap: number) => {
    const out: Hunk[] = []
    for (const h of hs) {
      const last = out[out.length - 1]
      if (last && h.a0 <= last.a1 + gap) {
        last.a1 = h.a1
        last.b1 = h.b1
      } else out.push({ ...h })
    }
    return out
  }
  const ok = (h: Hunk) => {
    const find = a.slice(h.a0, h.a1).join('')
    return find.trim().length >= 12 && count(before, find) === 1
  }
  let hunks = hunksOf(a, b)
  // grow each change into the equal lines around it (never past its neighbours) until what it
  // finds is long enough and occurs once; an insertion needs at least one line to find
  for (let k = 0; k < hunks.length; k++) {
    const h = hunks[k]
    const lo = k ? hunks[k - 1].a1 : 0
    const hi = k < hunks.length - 1 ? hunks[k + 1].a0 : a.length
    for (let step = 0; step < 4 && (!ok(h) || h.a0 === h.a1); step++) {
      if (h.a0 > lo && (step % 2 === 0 || h.a1 >= hi)) {
        h.a0--
        h.b0--
      } else if (h.a1 < hi) {
        h.a1++
        h.b1++
      } else break
    }
  }
  hunks = join(hunks, 0)
  for (let gap = 2; hunks.length > max; gap *= 2) hunks = join(hunks, gap)
  return hunks
    .map((h) => ({ find: a.slice(h.a0, h.a1).join(''), replace: b.slice(h.b0, h.b1).join(''), near: starts[h.a0] }))
    .filter((c) => c.find && c.find !== c.replace)
}
