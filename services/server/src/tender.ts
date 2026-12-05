/**
 * What a tender (招标文件) asks for, found in its text: the ▲/★ terms (missing one makes a bid
 * invalid), the scoring items with their points, what makes a bid invalid, the parts a bid must
 * have, and the qualifications. Tenders differ, so this is a first draft of the list, made the
 * same way every time: people and the agent check and complete it, and the bid check compares
 * against what is found here (for example how many ▲ terms the tender has).
 *
 * The text comes as the server reads the file: a Word file as LaTeX (pandoc), an old .doc with
 * table cells ending in tabs, a PDF or anything else as plain lines.
 */
import type { Requirement } from '@inktrace/document-core'

/** rows of cells, and the headings above them */
export interface Row {
  cells: string[]
  heading: string
}

const clean = (s: string) =>
  s
    .replace(/\\(?:textbf|textit|emph|underline|uline|text|mbox|hl|hlt)\{([^{}]*)\}/g, '$1')
    .replace(/\\(?:begin|end)\{minipage\}(?:\[[^\]]*\])?(?:\{[^}]*\})?/g, ' ')
    .replace(/\\(?:raggedright|centering|raggedleft|strut|hline|toprule|midrule|bottomrule|endhead|endfirsthead|endfoot|endlastfoot|noalign\{[^}]*\})/g, ' ')
    .replace(/\\(?:label|hypertarget|ref|cite)\{[^}]*\}(?:\{%?)?/g, ' ')
    .replace(/\\(?:arrayrulecolor|columnwidth|linewidth|tabcolsep)\S*/g, ' ')
    .replace(/\\[a-zA-Z]+\*?(?:\[[^\]]*\])?/g, ' ')
    .replace(/[{}%]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

const HEADING = /^(第[一二三四五六七八九十百\d]+[章节部分]|[一二三四五六七八九十]+[、.．]|（[一二三四五六七八九十]+）|\d+(\.\d+)*[、.．\s])\s*\S/

/** The text as rows of cells, with the heading each row is under. */
export function rowsOf(text: string, kind: 'latex' | 'doc' | 'text'): Row[] {
  const rows: Row[] = []
  let heading = ''
  const push = (cells: string[]) => {
    const cs = cells.map((c) => c.replace(/\s+/g, ' ').trim()).filter(Boolean)
    if (!cs.length) return
    // a heading (not a line of the table of contents, which ends with its page)
    if (cs.length === 1 && cs[0].length <= 60 && HEADING.test(cs[0]) && !/\s\d+$/.test(cs[0])) heading = cs[0]
    rows.push({ cells: cs, heading })
  }
  if (kind === 'latex') {
    // tables: rows end with \\, cells are split by &; the rest: one paragraph a line
    const parts = text.split(/(\\begin\{(?:longtable|tabular)\*?\}[\s\S]*?\\end\{(?:longtable|tabular)\*?\})/)
    for (const part of parts) {
      if (/^\\begin\{(longtable|tabular)/.test(part)) {
        const body = part.replace(/^\\begin\{(?:longtable|tabular)\*?\}(\[[^\]]*\])?\{(?:[^{}]|\{[^{}]*\})*\}/, '').replace(/\\end\{(?:longtable|tabular)\*?\}$/, '')
        for (const r of body.split(/\\\\(?:\[[^\]]*\])?/)) push(r.split(/(?<!\\)&/).map(clean))
      } else
        for (const line of part.split('\n')) {
          const sec = /^\\(?:sub)*section\*?\{(.*)\}\s*$/.exec(line.trim())
          if (sec) {
            heading = clean(sec[1])
            rows.push({ cells: [heading], heading })
          } else push([clean(line.replace(/^\s*\\item\s*/, '• '))])
        }
    }
    return rows
  }
  for (const line of text.split('\n')) push(kind === 'doc' ? line.split('\t') : [line])
  return rows
}

const MARK = /[▲★]/
const LIST_ITEM = /^\s*(?:•|·|-|\*|（?\d+[）)、.．]|[①-⑳]|[a-zA-Z][)）.])\s*/
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

/** a mark that is talked about ("带“▲”条款", "商务要求（▲）"), not a term */
const QUOTED = /[“"「（(]\s*[▲★]\s*[”"」）)]/
/** How many ▲ and ★ terms the text has. */
export function countMarks(rows: Row[]) {
  return rows.filter((r) => r.cells.some((c) => MARK.test(c)) && !r.cells.some((c) => QUOTED.test(c))).length
}

/**
 * A first draft of the list. Terms with ▲ or ★ become `mandatory` items; rows of a scoring
 * table (a cell that is a number of points next to a long description) `score`; the list after
 * "…无效…下列情形…" `invalid`; after "投标文件组成" `component`; after "资格要求" `qualification`.
 */
export function extractRequirements(rows: Row[]): Requirement[] {
  const out: Requirement[] = []
  const add = (kind: Requirement['kind'], prefix: string, x: Partial<Requirement>) => {
    const n = out.filter((o) => o.kind === kind).length + 1
    out.push({ id: `${prefix}${n}`, kind, section: '', title: '', text: '', points: 0, self: 0, basis: '', response: '', deviation: '', status: '', note: '', ...x })
  }
  // ▲ / ★ terms: in a table row, or a mark alone on its line with the term on the lines after it
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const at = r.cells.findIndex((c) => MARK.test(c))
    if (at < 0 || r.cells.some((c) => QUOTED.test(c))) continue
    let cells = r.cells.map((c) => c.replace(MARK, '').trim()).filter(Boolean)
    // the mark alone: the term is in the next rows
    if (!cells.length) cells = rows.slice(i + 1, i + 3).flatMap((x) => x.cells)
    if (!cells.length) continue
    const title = cells.find((c) => c.length <= 24 && !/^\d+$/.test(c)) ?? ''
    const text = cells.reduce((a, c) => (c.length > a.length ? c : a), '')
    add('mandatory', 'T', { section: short(r.heading, 80), title: short(title === text ? '' : title, 40), text: short(text, 600) })
  }
  // the scoring table: rows with points; the same item listed twice (the appendix and the method) once
  let scoring = false
  const seen = new Set<string>()
  let lastTitle = ''
  for (const r of rows) {
    // the table starts at its head (a column of points)
    if (r.cells.some((c) => /^(分值|分数|满分|权重|points?|score)$/i.test(c))) scoring = true
    // and ends at its total
    if (scoring && r.cells.some((c) => /^(合计|总计|总分|total)/i.test(c))) {
      scoring = false
      continue
    }
    if (!scoring || r.cells.length < 3) continue
    const pts = r.cells.find((c) => /^\d{1,3}(\.\d)?$/.test(c) && Number(c) > 0 && Number(c) <= 100)
    const text = r.cells.reduce((a, c) => (c.length > a.length ? c : a), '')
    if (r.cells[0] && r.cells[0].length <= 16 && !/^\d/.test(r.cells[0]) && r.cells[0] !== text) lastTitle = r.cells[0]
    if (!pts || text.length < 16 || /^(评分|分值|合计)/.test(text) || /\d{12,}/.test(text)) continue
    const key = text.slice(0, 40)
    if (seen.has(key)) continue
    seen.add(key)
    add('score', 'S', { section: short(r.heading, 80), title: short(lastTitle, 40), text: short(text, 600), points: Number(pts) })
  }
  // lists after a line that introduces them
  // the items of a list (bullets or numbers) after the line that introduces it; a short item ending
  // in a colon starts a group (kept going for the parts of a bid, the end of the list otherwise)
  const listAfter = (start: RegExp, kind: Requirement['kind'], prefix: string, max: number) => {
    for (let i = 0; i < rows.length; i++) {
      const line = rows[i].cells.join(' ')
      if (!start.test(line) || line.length > 200) continue
      let n = 0
      let gap = 0
      for (let j = i + 1; j < rows.length && n < max; j++) {
        const t = rows[j].cells.join(' ').trim()
        if (!t) continue
        if (!LIST_ITEM.test(t)) {
          // a line or two before the list starts; after it, the end
          if (n > 0 || ++gap > 2) break
          continue
        }
        const textOf = t.replace(LIST_ITEM, '').trim()
        if (textOf.length < 2 || textOf.length > 400) break
        // a bare short item is the next heading (• 评标), not part of the list
        if (n > 0 && kind !== 'component' && textOf.length <= 8 && !/[，。；;、,]/.test(textOf)) break
        if (/[：:]$/.test(textOf) && textOf.length <= 24) {
          if (kind === 'component') continue
          if (n > 0) break
          continue
        }
        if (out.some((o) => o.kind === kind && o.text === textOf)) continue
        add(kind, prefix, { section: short(rows[i].heading, 80), title: kind === 'component' ? short(textOf.replace(/[（(].*$/, ''), 40) : '', text: short(textOf, 600) })
        n++
      }
    }
  }
  listAfter(/(下列|以下)情形.*(无效|废标|否决)|(无效标|投标无效|作无效|废标|否决).*(下列|以下)情形/, 'invalid', 'V', 40)
  listAfter(/投标文件(的)?组成\s*[：:]?\s*$|投标文件由.*组成/, 'component', 'C', 40)
  listAfter(/(供应商|投标人|申请人)(的)?资格(要求|条件)\s*[：:]?\s*$/, 'qualification', 'Q', 20)
  return out
}
