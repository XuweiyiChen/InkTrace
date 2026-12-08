/**
 * A bid that already exists, brought into InkTrace (导入已有标书): its volumes (Word, old .doc or
 * LaTeX) and the tender if it comes with them. From their text, by rules and the same way each
 * time: the project's data (名称, 编号, 采购人, 投标人 …), the price tables, and where the bid
 * answers each thing the tender asks for (a \Req{id} there, and the answer and deviation from a
 * deviation table). People check the result in the bid panel; the check before it goes out then
 * works on the bid as it was written.
 */
import type { BidInfo, BidPrices, BidVolume, PricePart, Requirement } from '@inktrace/document-core'
import { clean, rowsOf, type Row } from './tender'

/** a file that is the tender, by its name (招标文件, 采购文件, 磋商文件 …), not a bid's own volume */
export function isTenderName(name: string) {
  return /招标文件|采购文件|磋商文件|谈判文件|询价文件|比选文件|招标公告|tender|rfp|rfq/i.test(name) && !/投标文件|响应文件|应答|报价文件/.test(name)
}

const SLUGS: Array<[RegExp, string]> = [
  [/报价|价格|price/i, 'price'],
  [/资格|qualif/i, 'qualification'],
  [/技术|资信|technical/i, 'technical'],
  [/商务|business|commercial/i, 'business'],
]
/** A volume's file and title from the name of the file it came from: 资信技术文件.doc → technical.tex, 资信技术文件. */
export function volumeFor(filename: string, taken: string[]): BidVolume {
  const stem = filename.replace(/^.*[\\/]/, '').replace(/\.(docx|doc|tex|odt)$/i, '').trim()
  // the tender's number in front (XG-2025-0107报价文件) and copies' marks are not part of the title
  const title =
    stem
      .replace(/^[A-Za-z0-9_-]*\d[A-Za-z0-9_-]*[\s_—-]*/, '')
      .replace(/[（(]\s*(正本|副本|定稿|终稿|最终版?|final|v?\d+)\s*[)）]/gi, '')
      .trim() || stem
  const base = SLUGS.find(([re]) => re.test(title))?.[1] ?? 'volume'
  let file = `${base}.tex`
  for (let n = 2; taken.includes(file); n++) file = `${base}${n}.tex`
  return { file, title }
}

/**
 * A converted volume, ready to sit beside the others: its main file named `file`, its pictures
 * in a folder of their own, \input{bid/fields} in its preamble, and a table of contents typed in
 * Word (with Word's page numbers) made LaTeX's own.
 */
export function placeVolume<B extends { path: string }>(files: { texts: Array<{ path: string; text: string }>; blobs: B[]; main: string | null }, file: string) {
  const dir = 'figures/' + file.replace(/\.tex$/i, '')
  const main = files.texts.find((t) => t.path === files.main) ?? files.texts[0]
  let text = main?.text ?? ''
  const blobs = files.blobs.map((b) => ({ ...b, path: b.path.startsWith('figures/') ? dir + b.path.slice('figures'.length) : `${dir}/${b.path}` }))
  for (const b of files.blobs) {
    const to = b.path.startsWith('figures/') ? dir + b.path.slice('figures'.length) : `${dir}/${b.path}`
    text = text.split(`{${b.path}}`).join(`{${to}}`)
  }
  if (!/\\input\{bid\/fields(\.tex)?\}/.test(text)) text = text.includes('\\begin{document}') ? text.replace('\\begin{document}', '\\input{bid/fields}\n\\begin{document}') : `\\input{bid/fields}\n${text}`
  return { text: typedContents(text), blobs }
}

/** A table of contents typed by hand (目录, then lines that end in a page number) becomes \tableofcontents. */
export function typedContents(text: string) {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => /^(目\s*录|contents|table of contents)$/i.test(clean(l)))
  if (start < 0) return text
  let end = start
  let n = 0
  for (let i = start + 1; i < lines.length && i < start + 200; i++) {
    const l = lines[i].trim()
    if (!l) continue
    const c = clean(l)
    if (/^\\hyperref\[/.test(l) || (/\S\s*\.{0,}\s*\d{1,4}$/.test(c) && c.length <= 90 && !/[。；;]/.test(c))) {
      end = i
      n++
    } else break
  }
  if (n < 2) return text
  return [...lines.slice(0, start), '\\tableofcontents', ...lines.slice(end + 1)].join('\n')
}

// ---- the project's data

type InfoKey = Exclude<keyof BidInfo, 'volumes' | 'extra' | 'lang'>
/** label: value on a line, and where it is usually right: the tender, the bid, or either */
const LINE_FIELDS: Array<[InfoKey, RegExp, 'tender' | 'bid' | 'both']> = [
  ['project', /^(?:招标|采购|投标)?项目(?:名称)?\s*[：:]\s*(.+)$/, 'both'],
  ['number', /^(?:招标|采购)?(?:项目)?(?:编号|招标编号|采购编号)\s*[：:]\s*([A-Za-z0-9][A-Za-z0-9\-_/.]{3,40})/, 'both'],
  ['buyer', /^(?:采购人|招标人|采购单位)(?:名称)?\s*[：:]\s*(.+)$/, 'tender'],
  ['agency', /^(?:采购代理机构|招标代理机构|代理机构)(?:名称)?\s*[：:]\s*(.+)$/, 'tender'],
  ['deadline', /^(?:投标|递交投标文件|响应文件提交|递交响应文件)?截止时间\s*[：:]\s*(.+)$/, 'tender'],
  ['validity', /^(?:投标(?:文件)?|响应文件)有效期\s*[：:]\s*(.+)$/, 'tender'],
  ['bidder', /^(?:投标单位|投标人|供应商)(?:全称|名称)?(?:（[^）]*）|\([^)]*\))?\s*[：:]\s*(.+)$/, 'bid'],
  ['legal_rep', /^法定代表人(?:姓名)?\s*[：:]\s*(.+)$/, 'bid'],
  ['delegate', /^(?:全权代表|授权代表|委托代理人)(?:姓名)?\s*[：:]\s*(.+)$/, 'bid'],
  ['address', /^(?:地址|通讯地址|联系地址|注册地址)\s*[：:]\s*(.+?)(?:\s+(?:电话|邮编|传真|联系电话)\s*[：:].*)?$/, 'bid'],
  ['phone', /(?:^|\s)(?:电话|联系电话)\s*[：:]\s*([\d+()（）\- ]{7,24})/, 'bid'],
  ['date', /^(?:日期|投标日期)\s*[：:]\s*(\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}[-./]\d{1,2}[-./]\d{1,2})/, 'bid'],
]
/** label cells in a table (投标人须知前附表): the value is in the next cell */
const CELL_FIELDS: Array<[InfoKey, RegExp]> = [
  ['project', /^(?:招标|采购)?项目名称$/],
  ['number', /^(?:招标|采购)?(?:项目)?编号$/],
  ['buyer', /^(?:采购人|招标人)(?:名称)?$/],
  ['agency', /^(?:采购代理机构|招标代理机构)(?:名称)?$/],
  ['deadline', /^投标截止时间$/],
  ['validity', /^投标(?:文件)?有效期$/],
]

const cnDay = (s: string) => {
  const m = /(\d{4})\s*[年\-./]\s*(\d{1,2})\s*[月\-./]\s*(\d{1,2})/.exec(s)
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null
}
const cnTime = (s: string) => {
  const day = cnDay(s)
  if (!day) return null
  const t = /(上午|下午|晚上)?\s*(\d{1,2})\s*[:：时点]\s*(\d{1,2})?/.exec(s.slice(s.search(/[日\d]\s*(?:[上下晚]|\d{1,2}\s*[:：时点])/) + 1))
  if (!t) return day
  let h = Number(t[2])
  if ((t[1] === '下午' || t[1] === '晚上') && h < 12) h += 12
  return `${day} ${String(h).padStart(2, '0')}:${(t[3] ?? '0').padStart(2, '0')}`
}
const value = (s: string) =>
  s
    .replace(/[（(]\s*(盖章|签字|签章|公章|单位公章|全称|单位盖章)\s*[)）]/g, '')
    .replace(/[_＿]{2,}/g, '')
    .replace(/[，。；;,.\s]+$/, '')
    .trim()
/** words of a form left blank: （招标项目名称）, （投标人全称） */
const BLANK = /^[（(][^）)]*(名称|全称|编号|姓名)[)）]$|^[（(]?\s*[)）]?$|^年\s*月\s*日$/

/** The project's data found in the tender's and the volumes' lines; only what is found. */
export function guessInfo(tender: Row[], volumes: Row[][]): Partial<Record<InfoKey, string>> {
  const votes = new Map<InfoKey, Map<string, number>>()
  const vote = (k: InfoKey, v: string, weight = 1) => {
    v = value(v)
    if (!v || v.length > 80 || BLANK.test(v)) return
    if (k === 'date') {
      const d = cnDay(v)
      if (!d) return
      v = d
    }
    if (k === 'deadline') {
      const d = cnTime(v)
      if (!d) return
      v = d
    }
    const m = votes.get(k) ?? new Map<string, number>()
    m.set(v, (m.get(v) ?? 0) + weight)
    votes.set(k, m)
  }
  const scan = (rows: Row[], from: 'tender' | 'bid') => {
    for (const r of rows) {
      if (r.table) {
        const cells = r.raw ?? r.cells
        cells.forEach((c, i) => {
          for (const [k, re] of CELL_FIELDS) if (re.test(c) && cells[i + 1] && (from === 'tender' || k !== 'deadline')) vote(k, cells[i + 1])
        })
        continue
      }
      const line = r.cells.join(' ').replace(/\s+/g, ' ').trim()
      for (const [k, re, where] of LINE_FIELDS) {
        if (where !== 'both' && where !== from) continue
        const m = re.exec(line)
        // the tender's word counts for more on the project's own data
        if (m) vote(k, m[1], from === 'tender' && where === 'both' ? 3 : 1)
      }
      if (from === 'bid') {
        // the 投标函's 授权 吴某某、商务代表（全权代表名称）（职务、职称）
        const d = /授权\s*([^\s（(、，,]{2,8})\s*[、，,]?\s*([^\s（(]{0,12}?)\s*[（(]全权代表/.exec(line)
        if (d) {
          vote('delegate', d[1])
          if (d[2]) vote('delegate_title', d[2])
        }
        // a cover's date on a line of its own
        if (/^\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*日$/.test(line)) vote('date', line)
      }
    }
  }
  scan(tender, 'tender')
  for (const v of volumes) scan(v, 'bid')
  const out: Partial<Record<InfoKey, string>> = {}
  for (const [k, m] of votes) out[k] = [...m.entries()].sort((a, b) => b[1] - a[1])[0][0]
  return out
}

// ---- the price tables

const money = (s: string) => {
  const n = Number(String(s ?? '').replace(/[,，￥¥元\s]/g, '').replace(/^RMB/i, ''))
  return Number.isFinite(n) ? n : 0
}
const COLS = {
  name: /^(产品|货物|设备|服务|项目)?名称$|^品名$|^产品$|^货物$/,
  weight: /权重/,
  qty: /^数量$/,
  unit: /^单位$/,
  limit: /限价/,
  brand: /品牌|型号/,
  desc: /技术指标|规格描述|配置|功能描述|技术参数|规格/,
  price: /单价/,
  part: /^组件$|^部件$|^配置项$|^明细$/,
}
const colsOf = (head: string[]) => {
  const at = (re: RegExp, not?: RegExp) => head.findIndex((h) => re.test(h) && !(not && not.test(h)))
  return {
    name: at(COLS.name),
    weight: at(COLS.weight),
    qty: at(COLS.qty),
    unit: at(COLS.unit),
    limit: at(COLS.limit),
    brand: at(COLS.brand),
    desc: at(COLS.desc, /品牌|型号/),
    price: at(COLS.price, /限价/),
    part: at(COLS.part),
  }
}
/** what a price was called, without its count (超高清编码器（1台） → 超高清编码器) */
const bare = (s: string) => s.replace(/[（(][^）)]*[)）]\s*$/, '').trim()

/**
 * The 开标一览表 (one row a priced item, numbered) and the 报价明细表 (an item's parts) of a
 * bid, as bid/prices.json; null if there is none.
 */
export function pricesFrom(rows: Row[]): BidPrices | null {
  const items: BidPrices['items'] = []
  let table = 0
  let c: ReturnType<typeof colsOf> | null = null
  let detail = false
  let current: BidPrices['items'][number] | null = null
  let taxRate = 0
  for (const r of rows) {
    const line = r.cells.join(' ')
    const tax = /税率[^\d]{0,12}(\d{1,2}(?:\.\d+)?)\s*\\?\s*%?/.exec(line)
    if (tax && !taxRate) taxRate = Number(tax[1])
    if (!r.table) continue
    const cells = r.raw ?? r.cells
    const head = colsOf(cells)
    if (head.name >= 0 && head.price >= 0 && cells.length >= 3) {
      table = r.table
      c = head
      detail = head.part >= 0
      current = null
      continue
    }
    if (!c || r.table !== table || cells.length < Math.max(c.name, c.price) + 1) continue
    if (!detail) {
      if (!/^\d{1,3}$/.test(cells[0] ?? '')) continue
      const name = cells[c.name] ?? ''
      if (!name) continue
      items.push({
        name,
        spec: '',
        weight: c.weight >= 0 ? money(cells[c.weight]) : 0,
        qty: c.qty >= 0 ? money(cells[c.qty]) || 1 : 1,
        unit: c.unit >= 0 ? cells[c.unit] ?? '' : '',
        limit: c.limit >= 0 ? money(cells[c.limit]) : 0,
        brand: c.brand >= 0 ? cells[c.brand] ?? '' : '',
        desc: c.desc >= 0 ? cells[c.desc] ?? '' : '',
        price: money(cells[c.price]),
        parts: [],
      })
      continue
    }
    // the parts: a row with the item's name starts it; rows with that cell empty go on with it
    const first = cells[c.name] ?? ''
    if (first) current = items.find((it) => bare(first).startsWith(bare(it.name)) || bare(it.name).startsWith(bare(first))) ?? null
    if (!current || cells.length !== (rows.find((x) => x.table === table)?.raw?.length ?? cells.length)) continue
    const part: PricePart = {
      name: cells[c.part] ?? '',
      qty: c.qty >= 0 ? money(cells[c.qty]) || 1 : 1,
      unit: c.unit >= 0 ? cells[c.unit] ?? '' : '',
      brand: c.brand >= 0 ? cells[c.brand] ?? '' : '',
      desc: c.desc >= 0 ? cells[c.desc] ?? '' : '',
      price: money(cells[c.price]),
    }
    if (part.name && part.price) current.parts.push(part)
  }
  if (!items.length) return null
  return { currency: '￥', tax_rate: taxRate, items }
}

// ---- the bid's own scoring index

/**
 * The bidder's own scores and 得分依据 from a scoring index the bid already has (a table with a
 * 自评分 column; Word may have split it in two), for the scoring items that have none yet: matched
 * by the item's words, or by its title in order.
 */
export function scoresFrom(rows: Row[], items: Requirement[]): Requirement[] {
  const head = rows.find((r) => r.table && (r.raw ?? r.cells).some((c) => /^自评(分|得分)?$/.test(c)) && (r.raw ?? r.cells).some((c) => /评分/.test(c)))
  if (!head) return items
  const h = head.raw ?? head.cells
  const col = (re: RegExp) => h.findIndex((c) => re.test(c))
  const title = col(/^(评分内容|评分项目?|评分因素|评审因素)$/)
  const text = col(/说明|标准|细则|内容说明/)
  const self = col(/^自评(分|得分)?$/)
  const basis = col(/得分依据|依据|证明材料/)
  const tables = new Set([head.table])
  for (let t = head.table + 1; rows.some((r) => r.table === t && (r.raw ?? r.cells).length === h.length); t++) tables.add(t)
  const out = items.map((x) => ({ ...x }))
  const used = new Set<string>()
  for (const r of rows) {
    const cells = r.raw ?? r.cells
    if (r === head || !tables.has(r.table) || cells.length !== h.length) continue
    const n = Number((cells[self] ?? '').replace(/[^\d.]/g, ''))
    if (!(cells[self] ?? '').trim() || !Number.isFinite(n)) continue
    const key = text >= 0 ? norm(cells[text] ?? '').slice(0, 16) : ''
    const free = out.filter((x) => x.kind === 'score' && !used.has(x.id))
    const item = (key.length >= 8 && free.find((x) => norm(x.text).slice(0, 16) === key)) || (title >= 0 && free.find((x) => x.title && norm(x.title) === norm(cells[title] ?? '')))
    if (!item) continue
    used.add(item.id)
    if (!item.self) item.self = n
    if (!item.basis.trim() && basis >= 0) item.basis = (cells[basis] ?? '').slice(0, 200)
  }
  return out
}

// ---- where each requirement is answered

/** text compared without marks, spaces, punctuation or LaTeX */
export const norm = (s: string) =>
  clean(s)
    .replace(/[▲★•\s，。；;：:、,.!！?？（）()“”"'‘’《》<>【】[\]\-—_/\\|…·]/g, '')
    .toLowerCase()
const DEVIATION: Array<[RegExp, Requirement['deviation']]> = [
  [/^(正偏离|优于|优于要求)$/, 'positive'],
  [/^(负偏离|不满足|部分满足)$/, 'negative'],
  [/^(无偏离|无|满足|完全满足|符合)$/, 'none'],
]
const deviationOf = (cell: string) => DEVIATION.find(([re]) => re.test(cell.replace(/\s/g, '')))?.[1] ?? null
/** an answer written in the term's own cell: 应答：完全满足。具备双电源冗余备份… */
const INLINE = /(?:应答|响应|答复|回应)\s*[：:]\s*(正偏离|负偏离|无偏离|完全满足|不满足|部分满足|满足|优于要求|优于|符合)\s*[。，,.;；]?\s*([\s\S]*)/
/** a line a label cannot go in front of */
const NOT_FIRST = /^\s*\\(multicolumn|hline|midrule|toprule|bottomrule|cmidrule|noalign|endhead|endfirsthead|endfoot|endlastfoot|end\{|begin\{(longtable|tabular))/

export interface Insert {
  path: string
  /** 0-based line */
  line: number
  /** at the start of the line, or at its end (after a heading) */
  at: 'start' | 'end'
  id: string
}
export interface Located {
  inserts: Insert[]
  /** answers and deviations read from the table row a term is answered in */
  answers: Map<string, { response: string; deviation: Requirement['deviation'] }>
}

interface Line {
  path: string
  i: number
  n: string
  table: boolean
  heading: string | null
}

/**
 * Where the volumes (`files`, in order) answer each requirement that has no \Req yet: a term
 * (▲, a qualification) where its words are (a deviation table row first), a scoring item, a
 * part of the bid or a qualification under the heading that names it.
 */
export function locateAnswers(texts: Array<{ path: string; text: string }>, files: string[], items: Requirement[], anchored: Set<string>): Located {
  const lines: Line[] = []
  const raw = new Map<string, string[]>()
  // where table rows end: a \\ at the end of a line, not one inside a cell's box (a minipage)
  const ends = new Map<string, boolean[]>()
  for (const f of files) {
    const t = texts.find((x) => x.path === f)?.text
    if (t === undefined) continue
    const ls = t.split('\n')
    raw.set(f, ls)
    let box = 0
    ends.set(
      f,
      ls.map((l) => {
        box = Math.max(0, box + (l.match(/\\begin\{minipage\}/g) ?? []).length - (l.match(/\\end\{minipage\}/g) ?? []).length)
        return box === 0 && /\\\\\s*(\[[^\]]*\])?\s*$/.test(l)
      }),
    )
    let table = false
    ls.forEach((l, i) => {
      if (/\\begin\{(longtable|tabular)/.test(l)) table = true
      const h = /^\s*\\(?:sub)*section\*?\{(.+)\}\s*(\\(?:Req|label)\{[^}]*\}\s*)*$/.exec(l) ?? (!table ? /^\s*\\textbf\{([^{}]{2,40})\}\s*$/.exec(l) : null)
      lines.push({ path: f, i, n: norm(l.replace(/%.*$/, '')), table, heading: h ? norm(h[1]) : null })
      if (/\\end\{(longtable|tabular)/.test(l)) table = false
    })
  }
  const out: Located = { inserts: [], answers: new Map() }
  const rowOf = (l: Line) => {
    const ls = raw.get(l.path)!
    const end = ends.get(l.path)!
    let s = l.i
    while (s > 0 && !end[s - 1] && !/\\(endhead|endlastfoot|endfirsthead|endfoot)|\\begin\{(longtable|tabular)/.test(ls[s - 1])) s--
    let e = l.i
    while (e < ls.length - 1 && !end[e]) e++
    return { s, e, text: ls.slice(s, e + 1).join('\n') }
  }
  // a row answers one term: the same words asked of three devices go to three rows, in order
  const taken = new Set<string>()
  const byHeading = (key: string) => {
    let best: { l: Line; score: number } | null = null
    for (const l of lines) {
      if (!l.heading || l.heading.length < 2) continue
      const h = l.heading
      const score = h === key ? 3 : h.length >= 4 && key.includes(h) ? 2 + h.length / 100 : key.length >= 2 && h.includes(key) ? 1 : 0
      if (score && (!best || score > best.score)) best = { l, score }
    }
    return best?.l ?? null
  }
  for (const r of items) {
    if (anchored.has(r.id) || r.kind === 'invalid' || r.kind === 'format' || r.kind === 'other' || r.status === 'na') continue
    if (r.kind === 'mandatory' || r.kind === 'qualification') {
      const key = norm(r.text).slice(0, 16)
      if (key.length >= 8) {
        const hits = lines.filter((l) => l.n.includes(key) && !l.heading)
        const scored = hits.map((l) => {
          const row = l.table ? rowOf(l) : null
          // the row's cells, without the \\ that ends it
          const cells = row ? row.text.replace(/\\\\\s*(\[[^\]]*\])?\s*$/, '').split(/(?<!\\)&/).map((c) => clean(c)) : []
          const inline = INLINE.exec(cells.join(' '))
          return { l, row, cells, inline, dev: !!inline || cells.some((c) => deviationOf(c)), key: `${l.path}:${row?.s ?? l.i}` }
        })
        // a row that says how it deviates (偏离表, 点对点应答), or prose; a term's words in another
        // table (the 开标一览表 repeats the 技术要求) are not its answer
        const pick = (ok: (x: (typeof scored)[number]) => boolean) => scored.find((x) => ok(x) && !taken.has(x.key)) ?? scored.find(ok)
        const hit = pick((x) => x.dev) ?? pick((x) => !x.row) ?? (r.kind === 'qualification' ? scored[0] : undefined)
        if (hit) {
          taken.add(hit.key)
          const ls = raw.get(hit.l.path)!
          const at = hit.row && !NOT_FIRST.test(ls[hit.row.s]) ? hit.row.s : !NOT_FIRST.test(ls[hit.l.i]) ? hit.l.i : -1
          if (at >= 0) out.inserts.push({ path: hit.l.path, line: at, at: /^\s*\\(?:sub)*section/.test(ls[at]) ? 'end' : 'start', id: r.id })
          if (hit.inline) {
            const response = hit.inline[2].replace(/\s+/g, ' ').trim().slice(0, 300) || hit.inline[1]
            out.answers.set(r.id, { response, deviation: deviationOf(hit.inline[1]) ?? '' })
          } else if (hit.row) {
            const ci = hit.cells.findIndex((c) => norm(c).includes(key))
            const deviation = hit.cells.map(deviationOf).find((d) => d) ?? ''
            const response = hit.cells.slice(ci + 1).find((c) => c && !deviationOf(c) && !/^\d{1,3}$/.test(c)) ?? ''
            if (response || deviation) out.answers.set(r.id, { response, deviation })
          }
          continue
        }
      }
    }
    // a scoring item, a part of the bid, a qualification: the heading that names it
    const key = norm(r.title || r.text.replace(/[（(].*$/, ''))
    if (key.length < 2) continue
    const h = byHeading(key)
    // a ▲ term only under a heading that is its very title (a long term mentions many headings)
    if (h && (r.kind !== 'mandatory' || h.heading === key)) out.inserts.push({ path: h.path, line: h.i, at: 'end', id: r.id })
  }
  return out
}

/** The text with the labels put in (each file's inserts from the end, so the lines stay where they were). */
export function withInserts(text: string, inserts: Insert[]) {
  const ls = text.split('\n')
  for (const x of [...inserts].sort((a, b) => b.line - a.line || (a.at === b.at ? 0 : a.at === 'end' ? -1 : 1))) {
    if (x.line < 0 || x.line >= ls.length) continue
    ls[x.line] = x.at === 'end' ? ls[x.line] + `\\Req{${x.id}}` : `\\Req{${x.id}}` + ls[x.line]
  }
  return ls.join('\n')
}

/** The volumes' rows (for the data and the prices), each volume's text from \begin{document} on. */
export function volumeRows(text: string) {
  const at = text.indexOf('\\begin{document}')
  return rowsOf(at >= 0 ? text.slice(at) : text, 'latex')
}
