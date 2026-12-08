/**
 * The check before a bid goes out (交标前检查): everything rules can find, the same way every
 * time. What a bid is invalid for, and what costs points, are the usual reasons: a ▲ term not
 * answered or deviating, a part missing, a price over its cap or not adding up, a price in a
 * volume where it may not be, a cover with another volume's title, a number or a date that
 * differs from the project's, a place not signed or sealed, a volume that does not typeset or
 * has page references that did not resolve, a certificate that has expired; the parts of the bid
 * in another order than the tender's, an amount in the text (in figures or in RMB capitals) that is
 * not one of the bid's prices, page numbers typed by hand, places left to fill in.
 */
import { itemPrice, itemSubtotal, money, partsSum, priceTotal, reqAnchors, rmbParse, rmbUpper, RMB_UPPER, type BidInfo, type BidPrices, type BidRequirements } from '@inktrace/document-core'
import { L, type LocalMsg } from './i18n'
import { rowsOf } from './tender'

export interface Finding {
  level: 'error' | 'warn' | 'ok'
  /** what kind of thing, for grouping */
  code: string
  msg: LocalMsg
  /** where: a file and line of the bid, or a requirement */
  path?: string
  line?: number
  req?: string
}

export interface CheckInput {
  texts: Array<{ path: string; text: string }>
  info: BidInfo
  prices: BidPrices | null
  reqs: BidRequirements | null
  /** data files that are not valid JSON */
  broken: Array<{ path: string; error: string }>
  /** ▲/★ terms counted in the tender, if it is in the project */
  tender: { path: string; marks: number } | null
  spots: Array<{ path: string; line: number; label: string; signed: boolean }>
  /** each volume typeset */
  compiles: Array<{ file: string; title: string; ok: boolean; pages: number | null; errors: number; undefinedRefs: number }> | null
  materials: Array<{ path: string; title: string; expires_at: string | null }>
  now: Date
}

/** what the volumes of a bid are usually called */
const VOLUME_TITLE = /^(资格(响应|审查|证明)?文件|资信(及)?技术(响应)?文件|技术(响应)?文件|商务(响应)?文件|(商务)?报价文件|价格文件|商务及技术文件)$/
const lineOf = (text: string, at: number) => text.slice(0, at).split('\n').length
const code = (s: string) => s.replace(/(^|[^\\])%.*$/gm, '$1')

export function checkBid(x: CheckInput): Finding[] {
  const out: Finding[] = []
  const add = (f: Finding) => out.push(f)
  const text = (p: string) => x.texts.find((t) => t.path === p)?.text

  for (const b of x.broken) add({ level: 'error', code: 'data', msg: L('{0} 不是有效的 JSON：{1}', b.path, b.error.slice(0, 120)), path: b.path })

  // ---- the project
  const need: Array<[keyof BidInfo, LocalMsg]> = [
    ['project', L('项目名称')],
    ['number', L('项目编号')],
    ['buyer', L('采购人')],
    ['bidder', L('投标人')],
    ['date', L('投标日期')],
  ]
  for (const [k, label] of need) if (!String(x.info[k] ?? '').trim()) add({ level: 'warn', code: 'info', msg: L('项目信息缺少：{0}', label), path: 'bid/info.json' })
  const deadline = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(x.info.deadline.trim())
  if (deadline) {
    const at = new Date(Number(deadline[1]), Number(deadline[2]) - 1, Number(deadline[3]), Number(deadline[4] ?? 23), Number(deadline[5] ?? 59))
    const hours = (at.getTime() - x.now.getTime()) / 3_600_000
    if (hours < 0) add({ level: 'warn', code: 'deadline', msg: L('投标截止时间 {0} 已经过了', x.info.deadline) })
    else if (hours < 72) add({ level: 'warn', code: 'deadline', msg: L('离投标截止还有 {0} 小时（{1}）', Math.floor(hours), x.info.deadline) })
  }

  // ---- the volumes: there, with the right cover
  const titles = x.info.volumes.map((v) => v.title).filter(Boolean)
  for (const v of x.info.volumes) {
    const t = text(v.file)
    if (t === undefined) {
      add({ level: 'error', code: 'volume', msg: L('“{0}”这一卷的文件 {1} 不在项目里', v.title, v.file), path: 'bid/info.json' })
      continue
    }
    const c = code(t)
    if (!/\\input\{bid\/fields(\.tex)?\}/.test(c)) add({ level: 'warn', code: 'volume', msg: L('{0} 没有 \\input{bid/fields}：项目信息、报价和清单的命令在这一卷里用不了', v.file), path: v.file, line: 1 })
    const cover = /\\BidCover\{([^}]*)\}/.exec(c)
    if (cover && cover[1].trim() !== v.title) add({ level: 'error', code: 'cover', msg: L('{0} 的封面写的是“{1}”，这一卷是“{2}”', v.file, cover[1].trim(), v.title), path: v.file, line: lineOf(t, cover.index) })
    if (!cover) {
      // a cover written by hand: another volume's title near the top is a copy left unchanged
      const top = c.split('\n').slice(0, 60).join('\n')
      // another volume's title, or a volume's usual title on a line of its own near the top
      const named = (c.slice(Math.max(0, c.indexOf('\\begin{document}'))).split('\n').slice(0, 40))
        .map((l) => l.replace(/\\[a-zA-Z]+\*?|[{}\s]/g, ''))
        .find((l) => VOLUME_TITLE.test(l) && l !== v.title.replace(/\s/g, ''))
      const other = titles.find((o) => o !== v.title && top.includes(o) && !top.includes(v.title)) ?? (named && !top.includes(v.title) ? named : undefined)
      if (other) add({ level: 'error', code: 'cover', msg: L('{0} 的开头写的是“{1}”，这一卷是“{2}”', v.file, other, v.title), path: v.file, line: lineOf(t, t.indexOf(other)) })
    }
  }

  // ---- what the tender asks for
  const anchors = reqAnchors(x.texts)
  if (x.reqs) {
    const items = x.reqs.items
    const answered = (r: (typeof items)[number]) => anchors.has(r.id) || !!r.response.trim() || r.status === 'done' || r.status === 'deviation'
    const mand = items.filter((r) => r.kind === 'mandatory' && r.status !== 'na')
    const open = mand.filter((r) => !answered(r))
    for (const r of open.slice(0, 15)) add({ level: 'error', code: 'mandatory', msg: L('▲ 条款没有应答：{0} {1}', r.id, r.title || r.text.slice(0, 40)), req: r.id })
    if (open.length > 15) add({ level: 'error', code: 'mandatory', msg: L('还有 {0} 条 ▲ 条款没有应答', open.length - 15) })
    for (const r of mand.filter((r) => r.deviation === 'negative')) add({ level: 'error', code: 'mandatory', msg: L('▲ 条款 {0} 是负偏离：不满足 ▲ 条款，投标无效', r.id + (r.title ? ' ' + r.title : '')), req: r.id })
    if (mand.length && !open.length) add({ level: 'ok', code: 'mandatory', msg: L('{0} 条 ▲ 条款都有应答', mand.length) })
    if (x.tender && x.tender.marks > mand.length) add({ level: 'warn', code: 'mandatory', msg: L('招标文件 {0} 里有 {1} 处 ▲/★，清单里只有 {2} 条', x.tender.path, x.tender.marks, mand.length) })
    const missing = items.filter((r) => r.kind === 'component' && r.status !== 'na' && !answered(r))
    for (const r of missing.slice(0, 10)) add({ level: 'error', code: 'component', msg: L('缺少投标文件的组成部分：{0}', r.title || r.text.slice(0, 40)), req: r.id })
    if (missing.length > 10) add({ level: 'error', code: 'component', msg: L('还缺 {0} 个组成部分', missing.length - 10) })
    for (const r of items.filter((r) => r.kind === 'qualification' && r.status !== 'na' && !answered(r))) add({ level: 'warn', code: 'qualification', msg: L('资格要求没有对应的材料：{0}', r.title || r.text.slice(0, 40)), req: r.id })
    const scores = items.filter((r) => r.kind === 'score')
    // one by one when they are few; together when many (a bid just brought in)
    const titles = (rs: typeof scores) => [...new Set(rs.map((r) => r.title || r.id))].slice(0, 6).join('、') + (rs.length > 6 ? '…' : '')
    const unplaced = scores.filter((r) => !anchors.has(r.id) && !r.basis.trim())
    if (unplaced.length > 5) add({ level: 'warn', code: 'score', msg: L('{0} 个评分项没有标出在哪里应答（{1}），评分索引表里的页码会是“/”', unplaced.length, titles(unplaced)), req: unplaced[0].id })
    else for (const r of unplaced) add({ level: 'warn', code: 'score', msg: L('评分项“{0}”没有标出在哪里应答，评分索引表里的页码会是“/”', r.title || r.id), req: r.id })
    for (const r of scores) if (r.self > r.points && r.points) add({ level: 'warn', code: 'score', msg: L('评分项“{0}”自评 {1} 分，超过满分 {2}', r.title || r.id, r.self, r.points), req: r.id })
    const zero = scores.filter((r) => r.points && !r.self)
    if (zero.length > 5) add({ level: 'warn', code: 'score', msg: L('{0} 个评分项自评 0 分，共 {1} 分（{2}）：填上自评，看看哪些分还能争取', zero.length, zero.reduce((a, r) => a + r.points, 0), titles(zero)), req: zero[0].id })
    else for (const r of zero) add({ level: 'warn', code: 'score', msg: L('评分项“{0}”自评 0 分：这 {1} 分还能争取吗？', r.title || r.id, r.points), req: r.id })
    if (scores.length) add({ level: 'ok', code: 'score', msg: L('评分项 {0} 个，满分 {1}，自评 {2}', scores.length, scores.reduce((s, r) => s + r.points, 0), scores.reduce((s, r) => s + r.self, 0)) })
    for (const [id, at] of anchors) if (!items.some((r) => r.id === id)) add({ level: 'warn', code: 'anchor', msg: L('\\Req{{0}} 不在要求清单里', id), path: at[0].path, line: at[0].line })
    // the parts in the tender's order, within each volume
    const placed = items.filter((r) => r.kind === 'component' && r.status !== 'na' && anchors.has(r.id)).map((r) => ({ r, at: anchors.get(r.id)![0] }))
    // pairs out of the tender's order; the part in most of them is the one out of place
    const pairs: Array<[number, number]> = []
    for (let i = 0; i < placed.length; i++) for (let j = i + 1; j < placed.length; j++) if (placed[i].at.path === placed[j].at.path && placed[i].at.line > placed[j].at.line) pairs.push([i, j])
    const named = (k: number) => placed[k].r.title || placed[k].r.id
    for (let shown = 0; pairs.length && shown < 5; shown++) {
      const count = new Map<number, number>()
      for (const [i, j] of pairs) for (const k of [i, j]) count.set(k, (count.get(k) ?? 0) + 1)
      const k = [...count.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0]
      const early = pairs.filter(([, j]) => j === k).map(([i]) => i)
      const late = pairs.filter(([i]) => i === k).map(([, j]) => j)
      const list = (ks: number[]) => ks.slice(0, 3).map(named).join('、') + (ks.length > 3 ? '…' : '')
      const p = placed[k].at
      if (early.length >= late.length) add({ level: 'warn', code: 'order', msg: L('{0} 里“{1}”排在“{2}”前面，招标文件要求的顺序是它在后', p.path, named(k), list(early)), path: p.path, line: p.line })
      else add({ level: 'warn', code: 'order', msg: L('{0} 里“{1}”排在“{2}”后面，招标文件要求的顺序是它在前', p.path, named(k), list(late)), path: p.path, line: p.line })
      for (let n = pairs.length - 1; n >= 0; n--) if (pairs[n].includes(k)) pairs.splice(n, 1)
    }
  }

  // ---- prices
  if (x.prices) {
    for (const it of x.prices.items) {
      const p = itemPrice(it)
      if (!p) add({ level: 'warn', code: 'price', msg: L('“{0}”还没有报价', it.name || '?'), path: 'bid/prices.json' })
      if (it.limit && p > it.limit) add({ level: 'error', code: 'price', msg: L('“{0}”的单价 {1} 超过最高限价 {2}：投标无效', it.name, money(p, x.prices.currency), money(it.limit, x.prices.currency)), path: 'bid/prices.json' })
      if (it.parts.length && it.price && Math.abs(partsSum(it) - it.price) > 0.005) add({ level: 'error', code: 'price', msg: L('“{0}”的组件合计 {1}，和单价 {2} 不一致', it.name, money(partsSum(it), x.prices.currency), money(it.price, x.prices.currency)), path: 'bid/prices.json' })
    }
    if (x.prices.items.length) add({ level: 'ok', code: 'price', msg: L('报价合计 {0}（{1}）', money(priceTotal(x.prices), x.prices.currency), rmbUpper(priceTotal(x.prices))) })
    // a price in a volume other than the price volume
    const priceFile = x.info.volumes.find((v) => /报价|price|商务/i.test(v.title + v.file))?.file
    const others = x.info.volumes.filter((v) => v.file !== priceFile).map((v) => v.file)
    let shown = 0
    for (const f of others) {
      const t = text(f)
      if (t === undefined) continue
      code(t)
        .split('\n')
        .forEach((l, i) => {
          const m = /[￥¥]\s?\d[\d,]*(\.\d+)?|\d[\d,]*(\.\d+)?\s?(万元|元)(?![\/／]?(人|日|天|次|小时))|\\BidTotal(Upper)?\b|\\BidPrice(Table|Detail)\b/.exec(l)
          // a company's capital, a past contract's value or a deposit is not this bid's price
          const value = m ? Number(m[0].replace(/[^\d.]/g, '')) * (/万元/.test(m[0]) ? 10_000 : 1) : 0
          const ours = m && (/\\Bid/.test(m[0]) || x.prices!.items.some((it) => [itemPrice(it), itemSubtotal(it)].some((n) => Math.abs(n - value) < 0.005)) || Math.abs(priceTotal(x.prices!) - value) < 0.005)
          const said = /报价|价格|单价|总价|合计|含税|优惠/.test(l) && !/注册资本|注册资金|合同金额|合同额|业绩|营业收入|净资产|资产总额|保证金|罚款|万元以上|万元及以上/.test(l)
          if (m && (ours || said) && shown++ < 8) add({ level: 'warn', code: 'leak', msg: L('{0} 第 {1} 行有金额“{2}”：报价一般只能写在报价文件里，确认招标文件允许', f, i + 1, m[0]), path: f, line: i + 1 })
        })
    }
  }

  // ---- amounts written in the text: capitals and figures on one line agree; in the price volume they are the bid's prices
  const sign = /[￥¥]\s?(\d[\d,]*(?:\.\d{1,2})?)/g
  const prices = x.prices?.items.length ? x.prices : null
  const known = prices
    ? [priceTotal(prices), ...prices.items.flatMap((it) => [itemPrice(it), itemSubtotal(it), partsSum(it), ...it.parts.flatMap((p) => [p.price, p.qty * p.price])])]
    : []
  const isKnown = (n: number) => known.some((k) => Math.abs(k - n) < 0.005)
  const priceVolume = x.info.volumes.find((v) => /报价|price|商务/i.test(v.title + v.file))?.file
  let amounts = 0
  for (const v of x.info.volumes) {
    const t = text(v.file)
    if (t === undefined) continue
    code(t)
      .split('\n')
      .forEach((l, i) => {
        if (amounts >= 10) return
        const uppers = [...l.matchAll(RMB_UPPER)].map((m) => ({ s: m[0], n: rmbParse(m[0]) })).filter((u): u is { s: string; n: number } => u.n !== null && u.n > 0)
        const figures = [...l.matchAll(sign)].map((m) => Number(m[1].replace(/,/g, '')))
        for (const u of uppers) {
          if (figures.length && !figures.some((f) => Math.abs(f - u.n) < 0.005)) {
            amounts++
            add({ level: 'error', code: 'amount', msg: L('{0} 第 {1} 行的大写“{2}”是 {3}，同一行的小写是 {4}', v.file, i + 1, u.s, money(u.n), figures.map((f) => money(f)).join('、')), path: v.file, line: i + 1 })
          } else if (prices && v.file === priceVolume && !isKnown(u.n)) {
            amounts++
            add({ level: 'error', code: 'amount', msg: L('{0} 第 {1} 行的大写“{2}”是 {3}，报价合计是 {4}（{5}）', v.file, i + 1, u.s, money(u.n), money(priceTotal(prices), prices.currency), rmbUpper(priceTotal(prices))), path: v.file, line: i + 1 })
          }
        }
        if (prices && v.file === priceVolume && /合计|总价|总报价|投标报价|报价总额/.test(l))
          for (const f of figures)
            if (!isKnown(f)) {
              amounts++
              add({ level: 'warn', code: 'amount', msg: L('{0} 第 {1} 行写的金额 {2} 不是报价里的任何一个数（报价合计 {3}）', v.file, i + 1, money(f, prices.currency), money(priceTotal(prices), prices.currency)), path: v.file, line: i + 1 })
            }
      })
  }

  // ---- page numbers typed by hand (a scoring index in a table with a column of pages)
  for (const v of x.info.volumes) {
    const t = text(v.file)
    if (t === undefined || /\\BidScoreIndex\b/.test(t)) continue
    const rows = rowsOf(code(t), 'latex')
    const head = rows.find((r) => r.table && (r.raw ?? r.cells).some((c) => /^(对应)?页码$|^页次$|^所在页(码)?$/.test(c)))
    if (!head) continue
    const col = (head.raw ?? head.cells).findIndex((c) => /^(对应)?页码$|^页次$|^所在页(码)?$/.test(c))
    // the table, and the tables right after it with as many columns (Word splits a long table)
    const width = (head.raw ?? head.cells).length
    const tables = new Set([head.table])
    for (let t = head.table + 1; rows.some((r) => r.table === t && (r.raw ?? r.cells).length === width); t++) tables.add(t)
    const PAGES = /(?:P|p|第)?\s*\d{1,4}(?:\s*[-–—~～至]\s*(?:P|p|第)?\s*\d{1,4})?\s*页?/g
    const typed = rows
      .filter((r) => tables.has(r.table) && r !== head)
      .map((r) => (r.raw ?? r.cells)[(r.raw ?? r.cells).length === width ? col : (r.raw ?? r.cells).length - 1] ?? '')
      .filter((cell) => /^(?:(?:P|p|第)?\s*\d{1,4}(?:\s*[-–—~～至]\s*(?:P|p|第)?\s*\d{1,4})?\s*页?[\s、，,；;]*)+$/.test(cell))
      .flatMap((cell) => cell.match(PAGES) ?? [])
    if (typed.length >= 2) add({ level: 'warn', code: 'pages', msg: L('{0} 的评分索引表有 {1} 个手打的页码，前面增删内容后容易对不上：在应答的地方标出 \\Req，换成 \\BidScoreIndex，页码就会自动算', v.file, typed.length), path: v.file })
  }

  // ---- places left to fill in
  let todo = 0
  for (const t of x.texts) {
    if (!/\.tex$/i.test(t.path) || t.path === 'bid/fields.tex') continue
    code(t.text)
      .split('\n')
      .forEach((l, i) => {
        const m = /【待(?:确认|確認)[^】]*】|\[TBC\b[^\]]*\]|（写这一条的应答[^）]*）|（[^）]{0,20}正文。?）|X{3,}|×{3,}/i.exec(l)
        if (m && todo++ < 10) add({ level: 'warn', code: 'todo', msg: L('{0} 第 {1} 行还有待补的内容：{2}', t.path, i + 1, m[0].slice(0, 60)), path: t.path, line: i + 1 })
      })
  }
  if (todo > 10) add({ level: 'warn', code: 'todo', msg: L('还有 {0} 处待补的内容', todo - 10) })

  // ---- the same number and date everywhere
  const no = x.info.number.trim()
  // a number of the same shape (letters where it has letters, digits where it has digits)
  const shape = no && /\d/.test(no) ? new RegExp(`(?<![A-Za-z0-9])${[...no].map((c) => (/\d/.test(c) ? '\\d' : /[A-Za-z]/.test(c) ? '[A-Za-z]' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}(?![A-Za-z0-9])`, 'g') : null
  const date = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(x.info.date)
  let flagged = 0
  for (const t of x.texts) {
    if (!/\.tex$/i.test(t.path) || t.path === 'bid/fields.tex') continue
    const c = code(t.text)
    // another project's number (in a list of past work) is not a mistake: only one labelled as the
    // number (项目编号, 招标编号 …) or a character or two off this one
    const near = (a: string) => a.length === no.length && [...a].filter((ch, i) => ch !== no[i]).length <= 2
    const labelled = (at: number) => /编号|编码|项目号|tender no/i.test(c.slice(Math.max(0, c.lastIndexOf('\n', at)), at).slice(-24))
    if (shape)
      for (const m of c.matchAll(shape))
        if (m[0] !== no && (near(m[0]) || labelled(m.index!)) && flagged++ < 8) add({ level: 'error', code: 'number', msg: L('{0} 第 {1} 行的项目编号是“{2}”，项目信息里是“{3}”', t.path, lineOf(t.text, m.index!), m[0], no), path: t.path, line: lineOf(t.text, m.index!) })
    if (date)
      for (const m of c.matchAll(/(日期|Date)[^\n]{0,12}?(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/g))
        if ((Number(m[2]) !== Number(date[1]) || Number(m[3]) !== Number(date[2]) || Number(m[4]) !== Number(date[3])) && flagged++ < 12)
          add({ level: 'warn', code: 'date', msg: L('{0} 第 {1} 行的日期是 {2}年{3}月{4}日，投标日期是 {5}', t.path, lineOf(t.text, m.index!), m[2], m[3], m[4], x.info.date), path: t.path, line: lineOf(t.text, m.index!) })
  }

  // ---- signatures and seals
  const unsigned = x.spots.filter((s) => !s.signed)
  for (const s of unsigned.slice(0, 10)) add({ level: 'warn', code: 'sign', msg: L('{0} 第 {1} 行还没签：{2}', s.path, s.line, s.label), path: s.path, line: s.line })
  if (unsigned.length > 10) add({ level: 'warn', code: 'sign', msg: L('还有 {0} 处没签字或盖章', unsigned.length - 10) })
  if (x.spots.length && !unsigned.length) add({ level: 'ok', code: 'sign', msg: L('{0} 处签字盖章都签好了', x.spots.length) })

  // ---- each volume typeset
  for (const c of x.compiles ?? []) {
    if (!c.ok || c.errors) add({ level: 'error', code: 'compile', msg: L('“{0}”（{1}）编译出错：{2} 个错误', c.title, c.file, c.errors), path: c.file })
    if (c.undefinedRefs) add({ level: 'warn', code: 'compile', msg: L('“{0}”有 {1} 处引用或页码没有对上（PDF 里是 ??）', c.title, c.undefinedRefs), path: c.file })
    if (c.ok && !c.errors) add({ level: 'ok', code: 'compile', msg: L('“{0}”：{1} 页', c.title, c.pages ?? '?'), path: c.file })
  }

  // ---- certificates and scans from the library
  const bidDay = date ? new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])) : x.now
  for (const m of x.materials) {
    if (!m.expires_at) continue
    const end = new Date(m.expires_at)
    if (Number.isNaN(end.getTime())) continue
    const days = (end.getTime() - bidDay.getTime()) / 86_400_000
    if (days < 0) add({ level: 'error', code: 'material', msg: L('“{0}”在 {1} 已经过期（投标日期 {2}）', m.title, m.expires_at.slice(0, 10), x.info.date || '-'), path: m.path })
    else if (days < 30) add({ level: 'warn', code: 'material', msg: L('“{0}”在 {1} 过期，离投标日期不到 30 天', m.title, m.expires_at.slice(0, 10)), path: m.path })
  }
  const rank = { error: 0, warn: 1, ok: 2 }
  return out.sort((a, b) => rank[a.level] - rank[b.level])
}
