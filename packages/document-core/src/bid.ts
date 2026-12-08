/**
 * A bid (标书) is written as data and text. The data, kept in three files:
 *   bid/info.json          the project and the bidder (项目名称, 编号, 采购人, 投标人, 日期 …) and the volumes
 *   bid/prices.json        the price tables (开标一览表, 报价明细表)
 *   bid/requirements.json  what the tender asks for: ▲/★ terms, scoring items, what makes a bid invalid, the parts
 * From them InkTrace makes bid/fields.tex when it typesets (the file is not kept): commands every
 * volume uses (\BidProject, \BidCover{资信技术文件}, \BidPriceTable, \BidScoreIndex, \Req{T6} …), so
 * a name, a number or a total is written once and is the same everywhere.
 */
import type { Snapshot } from './model'

export const BID_INFO = 'bid/info.json'
export const BID_PRICES = 'bid/prices.json'
export const BID_REQUIREMENTS = 'bid/requirements.json'
export const BID_FIELDS = 'bid/fields.tex'

export interface BidVolume {
  /** its main file */
  file: string
  /** the title on its cover: 资格响应文件, 资信技术文件, 报价文件 */
  title: string
}
export interface BidInfo {
  project: string
  number: string
  buyer: string
  agency: string
  bidder: string
  legal_rep: string
  delegate: string
  delegate_title: string
  address: string
  phone: string
  /** the bid's date, YYYY-MM-DD */
  date: string
  /** when bids close, YYYY-MM-DD HH:MM */
  deadline: string
  validity: string
  volumes: BidVolume[]
  /** more fields: \Bid<Key> */
  extra: Array<{ key: string; label: string; value: string }>
  /** the language of the bid's own words (cover, table heads): zh or en */
  lang: 'zh' | 'en'
}

/** the bid's own words, in its language */
const WORDS = {
  zh: { no: '项目编号：', project: '项目名称：', bidder: '投标单位：', seal: '（盖章）', projectName: '投标项目名称：', seq: '序号', product: '产品名称', weight: '权重系数', qty: '数量', unit: '单位', limit: '含税单价的最高限价', brand: '品牌型号', price: '含税单价', wsub: '加权小计', sub: '小计', wtotal: '加权含税合计', total: '含税合计', upper: '大写：', rate: '；税率：', part: '组件', desc: '配置/功能描述', psub: '含税小计', ptotal: '含税合计', item: '评分内容', itemText: '评分内容说明', points: '分值', self: '自评分', basis: '得分依据', pages: '对应页码', sum: '合计', content: '内容', ask: '采购要求', answer: '投标响应', dev: '偏离', pos: '正偏离', neg: '负偏离', none: '无偏离', missing: '（缺少 ', missingEnd: '）', mark: '▲' },
  en: { no: 'Tender No.: ', project: 'Project: ', bidder: 'Bidder: ', seal: ' (seal)', projectName: 'Project: ', seq: 'No.', product: 'Item', weight: 'Weight', qty: 'Qty', unit: 'Unit', limit: 'Price cap (tax incl.)', brand: 'Brand / model', price: 'Unit price (tax incl.)', wsub: 'Weighted subtotal', sub: 'Subtotal', wtotal: 'Weighted total (tax incl.)', total: 'Total (tax incl.)', upper: 'In words: ', rate: '; tax rate: ', part: 'Component', desc: 'Configuration / function', psub: 'Subtotal', ptotal: 'total (tax incl.)', item: 'Criterion', itemText: 'How it is scored', points: 'Points', self: 'Own score', basis: 'Basis', pages: 'Pages', sum: 'Total', content: 'Term', ask: 'Requirement', answer: 'Response', dev: 'Deviation', pos: 'Better', neg: 'Short of it', none: 'None', missing: '(missing: ', missingEnd: ')', mark: '' },
}
export const INFO_FIELDS: Array<{ key: keyof BidInfo; macro: string; label: string }> = [
  { key: 'project', macro: 'BidProject', label: '项目名称' },
  { key: 'number', macro: 'BidNo', label: '项目编号' },
  { key: 'buyer', macro: 'BidBuyer', label: '采购人' },
  { key: 'agency', macro: 'BidAgency', label: '采购代理机构' },
  { key: 'bidder', macro: 'BidBidder', label: '投标人' },
  { key: 'legal_rep', macro: 'BidLegalRep', label: '法定代表人' },
  { key: 'delegate', macro: 'BidDelegate', label: '全权代表' },
  { key: 'delegate_title', macro: 'BidDelegateTitle', label: '全权代表职务' },
  { key: 'address', macro: 'BidAddress', label: '地址' },
  { key: 'phone', macro: 'BidPhone', label: '电话' },
  { key: 'date', macro: 'BidDate', label: '投标日期' },
  { key: 'deadline', macro: 'BidDeadline', label: '投标截止时间' },
  { key: 'validity', macro: 'BidValidity', label: '投标有效期' },
]

export interface PricePart {
  name: string
  qty: number
  unit: string
  brand: string
  desc: string
  price: number
}
export interface PriceItem {
  name: string
  /** 简要技术要求 (from the tender) */
  spec: string
  /** 权重系数; 0 or none: quantities count instead */
  weight: number
  qty: number
  unit: string
  /** 含税单价的最高限价; 0: none */
  limit: number
  brand: string
  desc: string
  /** 含税单价; 0 with parts: their sum */
  price: number
  parts: PricePart[]
}
export interface BidPrices {
  /** the currency sign before amounts (￥ unless given) */
  currency: string
  tax_rate: number
  items: PriceItem[]
}

export type ReqKind = 'mandatory' | 'score' | 'invalid' | 'component' | 'qualification' | 'format' | 'other'
export interface Requirement {
  id: string
  kind: ReqKind
  /** where in the tender: 第七章 二.1 第 6 条 */
  section: string
  title: string
  text: string
  /** a scoring item's points, and the bidder's own score */
  points: number
  self: number
  /** what earns the points, or where the answer is (得分依据) */
  basis: string
  /** the bidder's answer, and how it deviates */
  response: string
  deviation: '' | 'positive' | 'none' | 'negative'
  /** '' still open; done; deviation (answered, but not fully); na (does not apply) */
  status: '' | 'done' | 'deviation' | 'na'
  note: string
}
export interface BidRequirements {
  source: string
  items: Requirement[]
}

// ---- reading the data (what a person or the agent wrote may be incomplete)

const str = (v: unknown) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '')
const num = (v: unknown) => {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/[,，￥¥\s]/g, ''))
  return Number.isFinite(n) ? n : 0
}
const arr = (v: unknown) => (Array.isArray(v) ? v : [])

export function parseJson(text: string | undefined | null): { value: any; error: string | null } {
  if (text == null) return { value: null, error: null }
  try {
    return { value: JSON.parse(text), error: null }
  } catch (err) {
    return { value: null, error: String((err as Error).message ?? err) }
  }
}

export function readInfo(v: any): BidInfo {
  const o = v && typeof v === 'object' ? v : {}
  const info = Object.fromEntries(INFO_FIELDS.map((f) => [f.key, str(o[f.key])])) as unknown as BidInfo
  info.volumes = arr(o.volumes)
    .map((x: any) => ({ file: str(x?.file).trim(), title: str(x?.title).trim() }))
    .filter((x) => x.file)
  info.extra = arr(o.extra)
    .map((x: any) => ({ key: str(x?.key).replace(/[^A-Za-z]/g, ''), label: str(x?.label), value: str(x?.value) }))
    .filter((x) => x.key)
  info.lang = o.lang === 'en' ? 'en' : 'zh'
  return info
}

export function readPrices(v: any): BidPrices {
  const o = v && typeof v === 'object' ? v : {}
  return {
    currency: typeof o.currency === 'string' ? o.currency : '￥',
    tax_rate: num(o.tax_rate),
    items: arr(o.items).map((x: any) => ({
      name: str(x?.name),
      spec: str(x?.spec),
      weight: num(x?.weight),
      qty: num(x?.qty) || 1,
      unit: str(x?.unit),
      limit: num(x?.limit),
      brand: str(x?.brand),
      desc: str(x?.desc),
      price: num(x?.price),
      parts: arr(x?.parts).map((p: any) => ({ name: str(p?.name), qty: num(p?.qty) || 1, unit: str(p?.unit), brand: str(p?.brand), desc: str(p?.desc), price: num(p?.price) })),
    })),
  }
}

const KINDS: ReqKind[] = ['mandatory', 'score', 'invalid', 'component', 'qualification', 'format', 'other']
export function readRequirements(v: any): BidRequirements {
  const o = v && typeof v === 'object' ? v : {}
  const seen = new Set<string>()
  const items: Requirement[] = []
  for (const x of arr(o.items) as any[]) {
    const id = str(x?.id).replace(/[^A-Za-z0-9_.-]/g, '')
    if (!id || seen.has(id)) continue
    seen.add(id)
    items.push({
      id,
      kind: KINDS.includes(x?.kind) ? x.kind : 'other',
      section: str(x?.section),
      title: str(x?.title),
      text: str(x?.text),
      points: num(x?.points),
      self: num(x?.self),
      basis: str(x?.basis),
      response: str(x?.response),
      deviation: ['positive', 'none', 'negative'].includes(x?.deviation) ? x.deviation : '',
      status: ['done', 'deviation', 'na'].includes(x?.status) ? x.status : '',
      note: str(x?.note),
    })
  }
  return { source: str(o.source), items }
}

// ---- money

/** a part's or an item's unit price: its own, or the sum of its parts */
export const itemPrice = (it: PriceItem) => (it.price || it.parts.reduce((s, p) => s + p.qty * p.price, 0))
export const partsSum = (it: PriceItem) => it.parts.reduce((s, p) => s + p.qty * p.price, 0)
/** 加权小计 (weight × price), or quantity × price */
export const itemSubtotal = (it: PriceItem) => round2((it.weight || it.qty) * itemPrice(it))
export const priceTotal = (p: BidPrices) => round2(p.items.reduce((s, it) => s + itemSubtotal(it), 0))
const round2 = (n: number) => Math.round(n * 100) / 100

/** ￥118,000.00 */
export const money = (n: number, sign = '￥') => sign + round2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

/** An amount in RMB capitals (人民币大写): 118000 → 壹拾壹万捌仟元整. */
export function rmbUpper(amount: number): string {
  const digits = '零壹贰叁肆伍陆柒捌玖'
  const units = ['', '拾', '佰', '仟']
  const big = ['', '万', '亿', '兆']
  const neg = amount < 0
  const cents = Math.round(Math.abs(amount) * 100)
  const yuan = Math.floor(cents / 100)
  const jiao = Math.floor(cents / 10) % 10
  const fen = cents % 10
  let out = ''
  if (yuan === 0) out = '零'
  else {
    const groups: number[] = []
    for (let y = yuan; y > 0; y = Math.floor(y / 10000)) groups.push(y % 10000)
    let zero = false
    for (let g = groups.length - 1; g >= 0; g--) {
      const v = groups[g]
      if (v === 0) {
        zero = out !== ''
        continue
      }
      // a group under 1000 after a higher one needs a 零 before it
      if (out && (zero || v < 1000)) out += '零'
      zero = false
      let part = ''
      let gap = false
      for (let i = 3; i >= 0; i--) {
        const d = Math.floor(v / 10 ** i) % 10
        if (d === 0) {
          gap = part !== ''
          continue
        }
        if (gap) part += '零'
        gap = false
        part += digits[d] + units[i]
      }
      out += part + big[g]
    }
  }
  // under one yuan: 伍角, 伍分 (no 零元)
  if (!yuan && (jiao || fen)) return (neg ? '负' : '') + (jiao ? digits[jiao] + '角' : '') + (fen ? digits[fen] + '分' : '')
  out += '元'
  if (!jiao && !fen) out += '整'
  else {
    if (jiao) out += digits[jiao] + '角'
    else if (yuan) out += '零'
    if (fen) out += digits[fen] + '分'
  }
  return (neg ? '负' : '') + out
}

/** Amounts in RMB capitals in a text, as written and as numbers: 贰拾伍万零玖佰元整 → 250900. */
export const RMB_UPPER = /负?[零壹贰叁肆伍陆柒捌玖拾佰仟万亿]+[元圆](?:整|正|[零壹贰叁肆伍陆柒捌玖]角(?:[零壹贰叁肆伍陆柒捌玖]分)?|零?[壹贰叁肆伍陆柒捌玖]分)?|[零壹贰叁肆伍陆柒捌玖]角(?:[零壹贰叁肆伍陆柒捌玖]分)?/g
export function rmbParse(s: string): number | null {
  const digit: Record<string, number> = { 零: 0, 壹: 1, 贰: 2, 叁: 3, 肆: 4, 伍: 5, 陆: 6, 柒: 7, 捌: 8, 玖: 9 }
  const unit: Record<string, number> = { 拾: 10, 佰: 100, 仟: 1000 }
  const m = /^(负)?([零壹贰叁肆伍陆柒捌玖拾佰仟万亿]*)(?:[元圆])?(?:整|正)?(?:([零壹贰叁肆伍陆柒捌玖])角)?(?:零?([零壹贰叁肆伍陆柒捌玖])分)?$/.exec(s.trim())
  if (!m || (!m[2] && !m[3] && !m[4])) return null
  // yuan: groups split by 亿 and 万, each a number under 10000
  let yuan = 0
  let rest = m[2]
  for (const [big, mult] of [['亿', 1e8], ['万', 1e4]] as const) {
    const at = rest.indexOf(big)
    if (at < 0) continue
    const g = group(rest.slice(0, at))
    if (g === null) return null
    yuan += g * mult
    rest = rest.slice(at + 1)
  }
  const g = group(rest)
  if (g === null) return null
  yuan += g
  const cents = (m[3] ? digit[m[3]] * 10 : 0) + (m[4] ? digit[m[4]] : 0)
  const v = yuan + cents / 100
  return m[1] ? -v : v
  function group(t: string): number | null {
    let n = 0
    let d = 0
    for (const c of t) {
      if (c in digit) d = digit[c]
      else if (c in unit) {
        n += (d || (c === '拾' ? 1 : 0)) * unit[c]
        d = 0
      } else return null
    }
    return n + d
  }
}

// ---- the LaTeX made from the data

/** text for LaTeX: its special characters as text */
const SPECIAL: Record<string, string> = { '\\': '\\textbackslash{}', '~': '\\textasciitilde{}', '^': '\\textasciicircum{}', '▲': '\\BidMark{}', '★': '\\BidStar{}' }
export function texEscape(s: string) {
  return s.replace(/[\\~^#$%&_{}▲★]/g, (c) => SPECIAL[c] ?? '\\' + c).replace(/\n+/g, ' ')
}
/** 2025-05-15 → 2025年5月15日 (as it is, if it is not a date) */
export function cnDate(s: string) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s.trim())
  return m ? `${m[1]}年${Number(m[2])}月${Number(m[3])}日` : s
}
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

/**
 * bid/fields.tex: \input it in each volume's preamble. With `pages`, the scoring index has the
 * pages written in (from a typeset run) instead of \BidPages.
 */
export interface FieldsOptions {
  pages?: (id: string) => string
}
export function fieldsTex(info: BidInfo, prices: BidPrices | null, reqs: BidRequirements | null, opts: FieldsOptions = {}): string {
  const e = texEscape
  const w = WORDS[info.lang ?? 'zh']
  const en = info.lang === 'en'
  const L: string[] = [
    '% Made by InkTrace from bid/info.json, bid/prices.json and bid/requirements.json each time the bid is typeset.',
    '% Change those files (or the bid panel), not this one.',
    '\\makeatletter',
    '\\@ifpackageloaded{graphicx}{}{\\usepackage{graphicx}}',
    '\\@ifpackageloaded{longtable}{}{\\usepackage{longtable}}',
    '\\@ifpackageloaded{array}{}{\\usepackage{array}}',
    '\\@ifpackageloaded{pdfpages}{}{\\usepackage{pdfpages}}',
    '\\@ifpackageloaded{refcount}{}{\\usepackage{refcount}}',
    '\\@ifpackageloaded{amssymb}{}{\\usepackage{amssymb}}',
    '\\makeatother',
    '% the marks of tender terms, drawn (not every font has the characters)',
    '\\providecommand\\BidMark{\\ensuremath{\\blacktriangle}}',
    '\\providecommand\\BidStar{\\ensuremath{\\bigstar}}',
    '\\providecommand\\phantomsection{}',
  ]
  for (const f of INFO_FIELDS) L.push(`\\newcommand\\${f.macro}{${e(f.key === 'date' && !en ? cnDate(info[f.key] as string) : (info[f.key] as string))}}`)
  for (const x of info.extra) L.push(`\\newcommand\\Bid${x.key}{${e(x.value)}}`)
  L.push(
    '% the cover of a volume: \\BidCover{资信技术文件}',
    '\\newcommand\\BidVolume{}',
    '\\newcommand\\BidCover[1]{\\renewcommand\\BidVolume{#1}\\begin{titlepage}\\centering',
    '  {\\Large \\BidBuyer\\par}\\vspace{2em}',
    `  {\\large ${w.no}\\BidNo\\par ${w.project}\\BidProject\\par}\\vspace{8em}`,
    '  {\\Huge\\bfseries #1\\par}\\vspace{10em}',
    `  {\\large ${w.bidder}\\BidBidder${w.seal}\\par\\vspace{0.6em} ${w.projectName}\\BidProject\\par\\vspace{2em}\\BidDate\\par}`,
    '\\end{titlepage}}',
    '% where a requirement of the tender is answered: \\Req{T6} (and \\ReqEnd{T6} where the answer ends)',
    '\\newcommand\\Req[1]{\\phantomsection\\label{req:#1}}',
    '\\newcommand\\ReqEnd[1]{\\label{req:#1-end}}',
    '% the pages where it is answered: P12, P12–15, or / when not in this volume',
    '\\makeatletter',
    '\\newcommand\\BidPages[1]{\\ifcsname r@req:#1\\endcsname P\\pageref{req:#1}\\ifcsname r@req:#1-end\\endcsname\\edef\\bid@a{\\getpagerefnumber{req:#1}}\\edef\\bid@b{\\getpagerefnumber{req:#1-end}}\\ifx\\bid@a\\bid@b\\else --\\pageref{req:#1-end}\\fi\\fi\\else /\\fi}',
    '\\makeatother',
    '% a scan or certificate from the library, as whole pages: \\BidMaterial{materials/license.pdf}',
    '\\makeatletter',
    '\\newcommand\\BidMaterialAny[1]{\\filename@parse{#1}\\def\\bid@ext{pdf}\\ifx\\filename@ext\\bid@ext\\includepdf[pages=-,fitpaper=false]{#1}\\else\\par\\noindent\\includegraphics[width=\\linewidth,height=0.85\\textheight,keepaspectratio]{#1}\\par\\fi}',
    '\\makeatother',
    `\\newcommand\\BidMaterial[1]{\\IfFileExists{#1}{\\BidMaterialAny{#1}}{\\textbf{${w.missing}\\detokenize{#1}${w.missingEnd}}}}`,
  )

  const t = bidTables(info, prices, reqs, opts.pages)
  const wrap = (env: string, size: string, sep: string) => `{\\begingroup\\${size}\\setlength\\tabcolsep{${sep}}\n${env}\\endgroup}`
  if (prices && t.total !== null) {
    L.push(`\\newcommand\\BidTotal{${t.total}}`, `\\newcommand\\BidTotalUpper{${t.totalUpper}}`, `\\newcommand\\BidTaxRate{${t.taxRate}}`)
    L.push('\\newcommand\\BidPriceTable' + wrap(t.priceTable!, 'footnotesize', '2.5pt'), '\\newcommand\\BidPriceDetail' + wrap(t.priceDetail!, 'footnotesize', '2.5pt'))
  }
  if (reqs) {
    L.push(
      '% 评分索引表: the scoring items, the bidder\'s own score, and where each is answered',
      '\\newcommand\\BidScoreIndex' + wrap(t.scoreIndex!, 'small', '3pt'),
      '% 偏离表 / 点对点应答: \\BidResponses{mandatory} (the ▲ terms), \\BidResponses{all} (every term with an answer)',
      '\\newcommand\\BidResponsesmandatory' + wrap(t.responsesMandatory!, 'small', '3pt'),
      '\\newcommand\\BidResponsesall' + wrap(t.responsesAll!, 'small', '3pt'),
      '\\newcommand\\BidResponses[1]{\\csname BidResponses#1\\endcsname}',
    )
  }
  return L.join('\n') + '\n'
}

/**
 * The tables made from the data, each a longtable environment: the 开标一览表, the 报价明细表,
 * the scoring index (with `pages`, the pages written in; otherwise \BidPages), the response tables.
 */
export function bidTables(info: BidInfo, prices: BidPrices | null, reqs: BidRequirements | null, pages?: (id: string) => string) {
  const e = texEscape
  const w = WORDS[info.lang ?? 'zh']
  const en = info.lang === 'en'
  const out = {
    total: null as string | null,
    totalUpper: '',
    taxRate: '',
    priceTable: null as string | null,
    priceDetail: null as string | null,
    scoreIndex: null as string | null,
    responsesMandatory: null as string | null,
    responsesAll: null as string | null,
  }
  if (prices) {
    const total = priceTotal(prices)
    const weighted = prices.items.some((it) => it.weight)
    out.total = e(money(total, prices.currency))
    out.totalUpper = e(rmbUpper(total))
    out.taxRate = `${prices.tax_rate || ''}\\%`
    const head = [w.seq, w.product, weighted ? w.weight : w.qty, w.unit, w.limit, w.brand, w.price, weighted ? w.wsub : w.sub].join(' & ')
    out.priceTable = [
      '\\begin{longtable}{|c|p{0.16\\linewidth}|c|c|p{0.13\\linewidth}|p{0.13\\linewidth}|r|r|}\\hline',
      `${head}\\\\\\hline\\endhead`,
      ...prices.items.map((it, i) => `${i + 1} & ${e(it.name)} & ${weighted ? it.weight || '' : it.qty} & ${e(it.unit)} & ${it.limit ? e(money(it.limit, prices.currency)) : '/'} & ${e(it.brand)} & ${e(money(itemPrice(it), prices.currency))} & ${e(money(itemSubtotal(it), prices.currency))}\\\\\\hline`),
      `\\multicolumn{7}{|r|}{${weighted ? w.wtotal : w.total}} & ${e(money(total, prices.currency))}\\\\\\hline`,
      `\\multicolumn{8}{|l|}{${en ? '' : w.upper + e(rmbUpper(total))}${prices.tax_rate ? `${en ? 'Tax rate: ' : w.rate}${prices.tax_rate}\\%` : ''}}\\\\\\hline`,
      '\\end{longtable}',
    ].join('\n')
    const rows: string[] = []
    for (const it of prices.items) {
      const parts = it.parts.length ? it.parts : [{ name: it.name, qty: it.qty, unit: it.unit, brand: it.brand, desc: it.desc, price: itemPrice(it) }]
      parts.forEach((p, j) => rows.push(`${j === 0 ? e(it.name) : ''} & ${e(p.name)} & ${p.qty} & ${e(p.unit)} & ${e(p.brand)} & ${e(p.desc)} & ${e(money(p.price, prices.currency))} & ${e(money(p.qty * p.price, prices.currency))}\\\\\\hline`))
      rows.push(`\\multicolumn{7}{|r|}{${e(it.name)}${en ? ' ' : ''}${w.ptotal}} & ${e(money(itemPrice(it), prices.currency))}\\\\\\hline`)
    }
    out.priceDetail = [
      '\\begin{longtable}{|p{0.12\\linewidth}|p{0.12\\linewidth}|c|c|p{0.12\\linewidth}|p{0.22\\linewidth}|r|r|}\\hline',
      `${[w.product, w.part, w.qty, w.unit, w.brand, w.desc, w.price, w.psub].join(' & ')}\\\\\\hline\\endhead`,
      ...rows,
      '\\end{longtable}',
    ].join('\n')
  }
  if (reqs) {
    const scores = reqs.items.filter((x) => x.kind === 'score')
    const totalPts = scores.reduce((s, x) => s + x.points, 0)
    const selfPts = scores.reduce((s, x) => s + x.self, 0)
    out.scoreIndex = [
      '\\begin{longtable}{|p{0.14\\linewidth}|p{0.36\\linewidth}|c|c|p{0.18\\linewidth}|c|}\\hline',
      `${[w.item, w.itemText, w.points, w.self, w.basis, w.pages].join(' & ')}\\\\\\hline\\endhead`,
      ...scores.map((x) => `${e(x.title)} & ${e(short(x.text, 220))} & ${x.points || ''} & ${x.self || (x.self === 0 && x.points ? 0 : '')} & ${e(x.basis)} & ${pages ? e(pages(x.id)) : `\\BidPages{${x.id}}`}\\\\\\hline`),
      `\\multicolumn{2}{|r|}{${w.sum}} & ${totalPts || ''} & ${selfPts || ''} & & \\\\\\hline`,
      '\\end{longtable}',
    ].join('\n')
    const devRow = (x: Requirement, i: number) =>
      `${i + 1} & ${e((x.kind === 'mandatory' ? w.mark : '') + (x.title || x.section))} & ${e(x.text)} & ${e(x.response)} & ${x.deviation === 'positive' ? w.pos : x.deviation === 'negative' ? w.neg : x.deviation === 'none' ? w.none : ''}\\\\\\hline`
    const table = (rows: Requirement[]) =>
      [
        '\\begin{longtable}{|c|p{0.14\\linewidth}|p{0.32\\linewidth}|p{0.32\\linewidth}|c|}\\hline',
        `${[w.seq, w.content, w.ask, w.answer, w.dev].join(' & ')}\\\\\\hline\\endhead`,
        ...rows.map(devRow),
        '\\end{longtable}',
      ].join('\n')
    out.responsesMandatory = table(reqs.items.filter((x) => x.kind === 'mandatory' && x.response))
    out.responsesAll = table(reqs.items.filter((x) => x.response))
  }
  return out
}

/**
 * A volume for Word: pandoc cannot expand the bid's commands, so they are written out here
 * (fields, cover, tables with their pages, marks), and the \input of bid/fields goes. A
 * \verb|…| is left as it is.
 */
export function bidForWord(text: string, info: BidInfo, prices: BidPrices | null, reqs: BidRequirements | null, pages: (id: string) => string) {
  const e = texEscape
  const w = WORDS[info.lang ?? 'zh']
  const en = info.lang === 'en'
  const t = bidTables(info, prices, reqs, pages)
  const fields = new Map<string, string>()
  for (const f of INFO_FIELDS) fields.set(f.macro, e(f.key === 'date' && !en ? cnDate(info[f.key] as string) : (info[f.key] as string)))
  for (const x of info.extra) fields.set('Bid' + x.key, e(x.value))
  if (t.total !== null) {
    fields.set('BidTotal', t.total)
    fields.set('BidTotalUpper', t.totalUpper)
    fields.set('BidTaxRate', t.taxRate)
  }
  const field = (m: string) => fields.get(m) ?? ''
  const cover = (title: string) =>
    [
      '\\begin{center}',
      `{\\Large ${field('BidBuyer')}}`,
      '',
      `${w.no}${field('BidNo')}`,
      '',
      `${w.project}${field('BidProject')}`,
      '',
      `{\\Huge \\textbf{${title}}}`,
      '',
      `${w.bidder}${field('BidBidder')}${w.seal}`,
      '',
      `${w.projectName}${field('BidProject')}`,
      '',
      field('BidDate'),
      '\\end{center}',
      '',
      '\\newpage',
    ].join('\n')
  const expand = (s: string) =>
    s
      .replace(/^[ \t]*\\input\{bid\/fields(\.tex)?\}[ \t]*\n?/gm, '')
      .replace(/\\BidCover\{([^}]*)\}/g, (_m, title) => cover(title))
      .replace(/\\BidResponses\{(mandatory|all)\}/g, (_m, k) => (k === 'all' ? t.responsesAll : t.responsesMandatory) ?? '')
      .replace(/\\BidScoreIndex(?![A-Za-z])/g, () => t.scoreIndex ?? '')
      .replace(/\\BidPriceTable(?![A-Za-z])/g, () => t.priceTable ?? '')
      .replace(/\\BidPriceDetail(?![A-Za-z])/g, () => t.priceDetail ?? '')
      .replace(/\\(Req|ReqEnd)\{[^}]*\}/g, '')
      .replace(/\\BidMark(\{\})?/g, '▲')
      .replace(/\\BidStar(\{\})?/g, '★')
      .replace(/\\(Bid[A-Za-z]+)(?![A-Za-z])(\{\})?/g, (m, name) => (fields.has(name) ? field(name) : m))
  return outsideVerb(text, expand)
}

/** `fn` applied to the text outside \verb|…| (which stays as written). */
export function outsideVerb(text: string, fn: (s: string) => string) {
  return text
    .split(/(\\verb\*?([^A-Za-z\s*])[^\n]*?\2)/)
    .map((part, i) => (i % 3 === 1 ? part : i % 3 === 2 ? '' : fn(part)))
    .join('')
}

/** The generated file, added to a snapshot that has bid data (unless the project has its own bid/fields.tex). */
export function withBidFiles<S extends Pick<Snapshot, 'texts'>>(snap: S): S {
  const text = (p: string) => snap.texts.find((t) => t.path === p)?.text
  const info = text(BID_INFO)
  if (info === undefined || text(BID_FIELDS) !== undefined) return snap
  const pr = text(BID_PRICES)
  const rq = text(BID_REQUIREMENTS)
  const fields = fieldsTex(readInfo(parseJson(info).value), pr === undefined ? null : readPrices(parseJson(pr).value), rq === undefined ? null : readRequirements(parseJson(rq).value))
  snap.texts.push({ path: BID_FIELDS, text: fields })
  return snap
}

// ---- answers in the text

/** Where each requirement is answered: \Req{id} in the text files (file and line). */
export function reqAnchors(texts: Array<{ path: string; text: string }>) {
  const out = new Map<string, Array<{ path: string; line: number }>>()
  for (const t of texts) {
    if (!/\.tex$/i.test(t.path)) continue
    const lines = t.text.split('\n')
    lines.forEach((l, i) => {
      const code = l.replace(/(^|[^\\])%.*$/, '$1')
      for (const m of code.matchAll(/\\Req\{([^}]+)\}/g)) {
        const id = m[1].trim()
        out.set(id, [...(out.get(id) ?? []), { path: t.path, line: i + 1 }])
      }
    })
  }
  return out
}
