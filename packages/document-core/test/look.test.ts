/** How the agent looks at a paper: its files, and its earlier conversation with a person. */
import { describe, expect, it } from 'vitest'
import { fileKindText, historyLook, historyText, readLines, readableKind, searchText, sizeText, type LookMessage } from '../src/look'

const conversation = (n: number): LookMessage[] =>
  Array.from({ length: n }, (_, i) => ({
    n: i + 1,
    at: `2026-12-0${1 + (i % 9)}T10:00:00Z`,
    who: i % 2 ? 'agent' : 'person',
    name: 'Writer',
    text: i === 3 ? 'Please keep the abstract under 150 words.' : `Message ${i + 1}: ${'words '.repeat(60)}`,
  }))

describe('the files', () => {
  it('reads lines, and says what a file read as text is', () => {
    const texts = [{ path: 'main.tex', text: 'a\nb\nc' }, { path: 'template.docx', text: 'Fee: 3\\%.', shown: 'a Word document, shown as LaTeX' }]
    expect(readLines(texts, 'main.tex', 2, 3)).toBe('read main.tex, lines 2–3 of 3:\n    2  b\n    3  c')
    expect(readLines(texts, 'template.docx', 0, 0)).toMatch(/^read template\.docx \(a Word document, shown as LaTeX; read-only\), lines 1–1 of 1:/)
    expect(searchText(texts, 'fee', '')).toContain('template.docx:1: Fee: 3\\%.')
    expect(readLines(texts, 'nope.tex', 1, 2)).toContain('no such file')
  })
  it('knows which files it can read as text', () => {
    expect(['a.docx', 'b.ODT', 'c.pdf', 'd.png', 'e.doc', 'f.xls'].map(readableKind)).toEqual(['docx', 'odt', 'pdf', null, 'doc', null])
    expect(fileKindText('标书.doc')).toBe('Word document (old .doc)')
    expect(fileKindText('x.docx')).toBe('Word document')
    expect(fileKindText('fig.png', 'image/png')).toBe('image')
    expect(fileKindText('data.bin', 'application/octet-stream')).toBe('application/octet-stream')
    expect([sizeText(300), sizeText(34_000), sizeText(3_500_000)]).toEqual(['1 KB', '33 KB', '3.3 MB'])
  })
})

describe('the conversation', () => {
  it('shows the newest messages in full and leaves the rest to the history tool', () => {
    const h = conversation(40)
    const text = historyText(h, 2000, true)
    expect(text).toMatch(/^\(\d+ earlier message\(s\), #1–#\d+, not shown: \{"tool": "history"\} finds them/)
    expect(text).toContain('#40 You (the agent): Message 40')
    expect(text).not.toContain('Message 1:')
    // the newest part of a longer conversation still counts from the first message
    expect(historyText(h.slice(-10), 1000, true)).toMatch(/^\(\d+ earlier message\(s\), #1–#3\d,/)
    // without numbers (an older server): a line for each older message
    expect(historyText(h.map(({ n: _n, ...m }) => m), 2000)).toMatch(/Message \d+: words words/)
  })
  it('finds earlier messages by words, or shows them by number', () => {
    const h = conversation(40)
    expect(historyLook(h, 'ABSTRACT 150', 0, 0)).toBe('history "ABSTRACT 150": 1 message(s):\n#4 You (the agent): Please keep the abstract under 150 words.')
    expect(historyLook(h, 'nothing like this', 0, 0)).toBe('history "nothing like this": not found in 40 message(s)')
    const some = historyLook(h, '', 3, 5)
    expect(some).toMatch(/^history #3–#5 of 40:\n#3 Writer/)
    expect(some.match(/^#\d+ /gm)).toEqual(['#3 ', '#4 ', '#5 '])
    // no range: the last ten
    expect(historyLook(h, '', 0, 0)).toMatch(/^history #31–#40 of 40:/)
    expect(historyLook([], 'x', 0, 0)).toBe('history: no earlier conversation in this paper')
  })
})
