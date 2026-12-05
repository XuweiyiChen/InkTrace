/** What an agent changed in its copy of a file, as edits the server places in the live text. */
import { describe, expect, it } from 'vitest'
import { textChanges } from '../src/workdiff'

/** apply the changes to the old text (from the end, so offsets stay right) */
function apply(before: string, changes: ReturnType<typeof textChanges>) {
  let out = before
  for (const c of [...changes].sort((x, y) => y.near - x.near)) {
    expect(out.slice(c.near, c.near + c.find.length)).toBe(c.find)
    out = out.slice(0, c.near) + c.replace + out.slice(c.near + c.find.length)
  }
  return out
}

const PAPER = ['\\documentclass{article}', '\\begin{document}', '\\section{Intro}', 'We study hands -- and objects -- together.', '\\begin{itemize}', '\\item a', '\\item a', '\\item b', '\\end{itemize}', 'The end.', '\\end{document}', ''].join('\n')

describe('textChanges', () => {
  it('turns a changed line into one edit that finds the old line', () => {
    const after = PAPER.replace('hands -- and objects -- together', 'hands and objects (together)')
    const c = textChanges(PAPER, after)
    expect(c).toEqual([{ find: 'We study hands -- and objects -- together.\n', replace: 'We study hands and objects (together).\n', near: PAPER.indexOf('We study') }])
    expect(apply(PAPER, c)).toBe(after)
  })
  it('anchors an insertion to the line before it, and grows short or repeated lines until they occur once', () => {
    const after = PAPER.replace('\\item a\n\\item b', '\\item a\n\\item new\n\\item b')
    const c = textChanges(PAPER, after)
    expect(c).toHaveLength(1)
    expect(PAPER.split(c[0].find).length).toBe(2)
    expect(apply(PAPER, c)).toBe(after)
    const del = PAPER.replace('\\item a\n\\item a\n', '\\item a\n')
    expect(apply(PAPER, textChanges(PAPER, del))).toBe(del)
  })
  it('handles the first and last lines, a missing final line break, and new text at the end', () => {
    for (const after of [PAPER.replace('\\documentclass{article}', '\\documentclass[11pt]{article}'), PAPER.trimEnd(), PAPER + '% more\n', 'x\n' + PAPER, ''])
      expect(apply(PAPER, textChanges(PAPER, after))).toBe(after)
    expect(textChanges(PAPER, PAPER)).toEqual([])
  })
  it('gets any random rewrite right', () => {
    let seed = 7
    const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n)
    const words = ['alpha', 'beta', '\\item', '--', 'x', '', 'gamma delta', '\\end{itemize}']
    for (let round = 0; round < 300; round++) {
      const lines = Array.from({ length: 5 + rnd(30) }, () => words[rnd(words.length)])
      const before = lines.join('\n') + (rnd(2) ? '\n' : '')
      const next = [...lines]
      for (let k = rnd(6); k >= 0; k--) {
        const i = rnd(next.length + 1)
        const op = rnd(3)
        if (op === 0) next.splice(i, 0, words[rnd(words.length)] + ' new')
        else if (op === 1) next.splice(i, 1)
        else next[i] = (next[i] ?? '') + ' changed'
      }
      const after = next.join('\n') + (rnd(2) ? '\n' : '')
      expect(apply(before, textChanges(before, after))).toBe(after)
    }
  })
  it('joins changes close together when there would be too many', () => {
    const before = Array.from({ length: 400 }, (_, i) => `Sentence ${i} -- with a dash.`).join('\n') + '\n'
    const after = before.replace(/ -- /g, ', ')
    const c = textChanges(before, after, 50)
    expect(c.length).toBeLessThanOrEqual(50)
    expect(apply(before, c)).toBe(after)
  })
})
