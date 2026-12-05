/**
 * The check before a bid goes out (交标前检查): everything rules can find, the same way every
 * time. What a bid is invalid for, and what costs points, are the usual reasons: a ▲ term not
 * answered or deviating, a part missing, a price over its cap or not adding up, a price in a
 * volume where it may not be, a cover with another volume's title, a number or a date that
 * differs from the project's, a place not signed or sealed, a volume that does not typeset or
 * has page references that did not resolve, a certificate that has expired.
 */
import { itemPrice, money, partsSum, priceTotal, reqAnchors, rmbUpper, type BidInfo, type BidPrices, type BidRequirements } from '@inktrace/document-core'
import { L, type LocalMsg } from './i18n'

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
      const other = titles.find((o) => o !== v.title && top.includes(o) && !top.includes(v.title))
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
    for (const r of items.filter((r) => r.kind === 'component' && r.status !== 'na' && !answered(r))) add({ level: 'error', code: 'component', msg: L('缺少投标文件的组成部分：{0}', r.title || r.text.slice(0, 40)), req: r.id })
    for (const r of items.filter((r) => r.kind === 'qualification' && r.status !== 'na' && !answered(r))) add({ level: 'warn', code: 'qualification', msg: L('资格要求没有对应的材料：{0}', r.title || r.text.slice(0, 40)), req: r.id })
    const scores = items.filter((r) => r.kind === 'score')
    for (const r of scores) {
      if (!anchors.has(r.id) && !r.basis.trim()) add({ level: 'warn', code: 'score', msg: L('评分项“{0}”没有标出在哪里应答，评分索引表里的页码会是“/”', r.title || r.id), req: r.id })
      if (r.self > r.points && r.points) add({ level: 'warn', code: 'score', msg: L('评分项“{0}”自评 {1} 分，超过满分 {2}', r.title || r.id, r.self, r.points), req: r.id })
      if (r.points && !r.self) add({ level: 'warn', code: 'score', msg: L('评分项“{0}”自评 0 分：这 {1} 分还能争取吗？', r.title || r.id, r.points), req: r.id })
    }
    if (scores.length) add({ level: 'ok', code: 'score', msg: L('评分项 {0} 个，满分 {1}，自评 {2}', scores.length, scores.reduce((s, r) => s + r.points, 0), scores.reduce((s, r) => s + r.self, 0)) })
    for (const [id, at] of anchors) if (!items.some((r) => r.id === id)) add({ level: 'warn', code: 'anchor', msg: L('\\Req{{0}} 不在要求清单里', id), path: at[0].path, line: at[0].line })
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
          if (m && shown++ < 8) add({ level: 'warn', code: 'leak', msg: L('{0} 第 {1} 行有金额“{2}”：报价一般只能写在报价文件里，确认招标文件允许', f, i + 1, m[0]), path: f, line: i + 1 })
        })
    }
  }

  // ---- the same number and date everywhere
  const no = x.info.number.trim()
  // a number of the same shape (letters where it has letters, digits where it has digits)
  const shape = no && /\d/.test(no) ? new RegExp(`(?<![A-Za-z0-9])${[...no].map((c) => (/\d/.test(c) ? '\\d' : /[A-Za-z]/.test(c) ? '[A-Za-z]' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}(?![A-Za-z0-9])`, 'g') : null
  const date = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(x.info.date)
  let flagged = 0
  for (const t of x.texts) {
    if (!/\.tex$/i.test(t.path) || t.path === 'bid/fields.tex') continue
    const c = code(t.text)
    if (shape)
      for (const m of c.matchAll(shape))
        if (m[0] !== no && flagged++ < 8) add({ level: 'error', code: 'number', msg: L('{0} 第 {1} 行的项目编号是“{2}”，项目信息里是“{3}”', t.path, lineOf(t.text, m.index!), m[0], no), path: t.path, line: lineOf(t.text, m.index!) })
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
