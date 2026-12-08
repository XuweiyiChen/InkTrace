/**
 * The bid panel (标书): the data every volume shares, in four parts.
 *   信息   the project and the bidder, and the volumes (each its own PDF)
 *   要求   what the tender asks for: ▲ terms, scoring items, what makes a bid invalid, the parts;
 *          where each is answered (\Req{id} in the text), from the tender by rules or by the agent
 *   报价   the price tables: weights, caps, parts; the totals and the amount in capitals worked out
 *   检查   the check before it goes out
 * Everything is edited in the shared document (bid/info.json, bid/prices.json,
 * bid/requirements.json), so co-authors see each change and history records who made it.
 */
import * as Y from 'yjs'
import {
  BID_INFO,
  BID_PRICES,
  BID_REQUIREMENTS,
  INFO_FIELDS,
  applyEditsToYText,
  createTextFile,
  entries,
  fileByPath,
  itemPrice,
  itemSubtotal,
  lineEdits,
  money,
  parseJson,
  partsSum,
  priceTotal,
  readInfo,
  readPrices,
  readRequirements,
  reqAnchors,
  rmbUpper,
  type BidInfo,
  type BidPrices,
  type BidRequirements,
  type Requirement,
} from '@inktrace/document-core'
import { api, ApiError, withToken } from './api'
import { esc, icon, toast } from './ui'
import { tr } from './i18n'
import { libraryDialog } from './library'

/** what the agent drafts answers for */
const DRAFTED: Requirement['kind'][] = ['mandatory', 'component', 'qualification', 'score']

export interface BidPanelOptions {
  root: HTMLElement
  ydoc: Y.Doc
  docId: string
  canEdit: boolean
  openAtLine: (path: string, line: number) => boolean
  /** put text at the cursor in the open file; false if no text file is open */
  insertText: (text: string) => boolean
  /** typeset this volume (it becomes the main file) */
  showVolume: (file: string) => void
  mainPath: () => string | null
  /** put a request in the chat box, for the person to send */
  askAgent: (text: string) => void
}

const BID = Symbol('bid')
type Part = 'info' | 'reqs' | 'prices' | 'check'
const KIND_NAMES: Array<[Requirement['kind'], () => string]> = [
  ['mandatory', () => tr('▲ 条款')],
  ['score', () => tr('评分项')],
  ['invalid', () => tr('无效情形')],
  ['component', () => tr('组成部分')],
  ['qualification', () => tr('资格要求')],
  ['format', () => tr('格式')],
  ['other', () => tr('其他')],
]
/** the project fields, in the reader's language */
const FIELD_LABELS: Record<string, () => string> = {
  project: () => tr('项目名称'),
  number: () => tr('项目编号'),
  buyer: () => tr('采购人'),
  agency: () => tr('采购代理机构'),
  bidder: () => tr('投标人'),
  legal_rep: () => tr('法定代表人'),
  delegate: () => tr('全权代表'),
  delegate_title: () => tr('全权代表职务'),
  address: () => tr('地址'),
  phone: () => tr('电话'),
  date: () => tr('投标日期'),
  deadline: () => tr('投标截止时间'),
  validity: () => tr('投标有效期'),
}
const PREFIX: Record<Requirement['kind'], string> = { mandatory: 'T', score: 'S', invalid: 'V', component: 'C', qualification: 'Q', format: 'F', other: 'O' }
interface Finding {
  level: 'error' | 'warn' | 'ok'
  text: string
  path: string | null
  line: number | null
  req: string | null
}

export function createBidPanel(o: BidPanelOptions) {
  let part: Part = 'info'
  let kind: Requirement['kind'] | 'all' = 'mandatory'
  let onlyOpen = false
  let findings: Finding[] | null = null
  let checking = false
  let tenders: string[] = []
  let tender = ''
  let focusReq: string | null = null

  const textOf = (p: string) => fileByPath(o.ydoc, p)?.text?.toString()
  const read = () => ({
    info: textOf(BID_INFO) !== undefined ? readInfo(parseJson(textOf(BID_INFO)).value) : null,
    prices: readPrices(parseJson(textOf(BID_PRICES) ?? '{}').value),
    reqs: readRequirements(parseJson(textOf(BID_REQUIREMENTS) ?? '{}').value),
    broken: [BID_INFO, BID_PRICES, BID_REQUIREMENTS].filter((p) => textOf(p) !== undefined && parseJson(textOf(p)).error),
  })
  /** write a data file: the smallest edit, as one step to undo */
  const write = (p: string, value: unknown) => {
    if (!o.canEdit) return
    const json = JSON.stringify(value, null, 2) + '\n'
    o.ydoc.transact(() => {
      const f = fileByPath(o.ydoc, p)
      if (!f?.text) {
        createTextFile(o.ydoc, p, json)
        return
      }
      const edits = lineEdits(f.text.toString(), json)
      if (edits.length) applyEditsToYText(f.text, edits)
    }, BID)
  }
  const fail = (err: unknown) => toast(err instanceof ApiError ? err.message : String(err), 'err')
  const ro = o.canEdit ? '' : 'disabled'

  // ------------------------------------------------------------ 信息
  const infoPart = (info: BidInfo) => {
    const main = o.mainPath()
    const vols = info.volumes
      .map(
        (v, i) => `<li class="bid-vol${v.file === main ? ' on' : ''}">
          <span class="num">${i + 1}</span>
          <div class="grow"><b>${esc(v.title || '?')}</b><span class="muted small"> · ${esc(v.file)}${fileByPath(o.ydoc, v.file)?.text ? '' : ` · <span class="bad">${tr('文件不存在')}</span>`}</span></div>
          <span class="bid-vol-acts">${v.file === main ? `<span class="chip ok">${tr('正在看')}</span>` : `<button class="btn ghost sm" type="button" data-vol="${esc(v.file)}">${icon('eye')}${tr('看这一卷')}</button>`}
          <button class="btn ghost xs" type="button" data-open="${esc(v.file)}" title="${tr('打开')}">${icon('file')}</button>
          <a class="btn ghost sm" href="${esc(withToken(`/v1/docs/${o.docId}/export/docx?main=${encodeURIComponent(v.file)}`))}" download title="${tr('这一卷导出为 Word（页码从排版结果填入）')}">Word</a></span>
        </li>`,
      )
      .join('')
    const field = (key: string, label: string, value: string, macro: string, type = 'text') =>
      `<label class="bid-field"><span>${esc(label)} <code class="muted" data-macro="${esc(macro)}" title="${tr('在光标处插入')}">\\${esc(macro)}</code></span><input class="field sm" type="${type}" data-info="${esc(key)}" value="${esc(value)}" ${ro}></label>`
    return `
      <div class="pane-h">${tr('分卷')}</div>
      <ul class="bid-vols">${vols || `<li class="muted">${tr('还没有分卷')}</li>`}</ul>
      <div class="bid-row"><a class="btn sm" href="${esc(withToken(`/v1/docs/${o.docId}/export/bid`))}" download>${icon('download')}${tr('导出每一卷（PDF 和 Word）')}</a></div>
      <p class="muted small">${tr('每一卷是一个主文件，单独编译、导出。封面用 \\BidCover{卷名}，卷名和这里一致，交标前检查会核对。')}</p>
      <div class="pane-h">${tr('项目信息')}</div>
      <p class="muted small">${tr('只写一次，每一卷都用这些命令引用（点命令名插到光标处），改这里处处一起改。')}</p>
      <div class="bid-fields">
        ${INFO_FIELDS.map((f) => field(f.key, FIELD_LABELS[f.key]?.() ?? f.label, String(info[f.key] ?? ''), f.macro, f.key === 'date' ? 'date' : 'text')).join('')}
        ${info.extra.map((x, i) => `<label class="bid-field"><span><input class="field xs" data-extra-label="${i}" value="${esc(x.label)}" ${ro}> <code class="muted" data-macro="Bid${esc(x.key)}">\\Bid${esc(x.key)}</code></span><input class="field sm" data-extra="${i}" value="${esc(x.value)}" ${ro}></label>`).join('')}
      </div>
      ${o.canEdit ? `<div class="bid-row"><input class="field sm" placeholder="${tr('命令名（英文字母），例如 Bond')}" data-new-key><input class="field sm" placeholder="${tr('名称，例如 投标保证金')}" data-new-label><button class="btn sm" type="button" data-add-extra>${icon('plus')}${tr('添加一项')}</button></div>` : ''}
      <div class="pane-h">${tr('生成的命令')}</div>
      <p class="muted small">${[
        ['BidPriceTable', tr('开标一览表')],
        ['BidPriceDetail', tr('报价明细表')],
        ['BidTotal', tr('报价合计')],
        ['BidTotalUpper', tr('合计大写')],
        ['BidScoreIndex', tr('评分索引表')],
        ['BidResponses{mandatory}', tr('▲ 条款偏离表')],
      ]
        .map(([m, n]) => `<code data-macro="${esc(m)}" title="${tr('在光标处插入')}">\\${esc(m)}</code> ${esc(n)}`)
        .join(' · ')}</p>`
  }

  // ------------------------------------------------------------ 要求
  const reqsPart = (reqs: BidRequirements, anchors: Map<string, Array<{ path: string; line: number }>>) => {
    const answered = (r: Requirement) => anchors.has(r.id) || !!r.response.trim() || r.status === 'done' || r.status === 'deviation'
    const counts = new Map<string, { all: number; open: number }>()
    for (const r of reqs.items) {
      const c = counts.get(r.kind) ?? { all: 0, open: 0 }
      c.all++
      if (!answered(r) && r.status !== 'na' && r.kind !== 'invalid') c.open++
      counts.set(r.kind, c)
    }
    const shown = reqs.items.filter((r) => (kind === 'all' || r.kind === kind) && (!onlyOpen || (!answered(r) && r.status !== 'na')))
    const open = reqs.items.filter((r) => DRAFTED.includes(r.kind) && !answered(r) && r.status !== 'na').length
    const row = (r: Requirement) => {
      const at = anchors.get(r.id)
      const where = at ? at.map((a) => `<button class="link" data-goto="${esc(a.path)}:${a.line}">${esc(a.path)}:${a.line}</button>`).join(' ') : ''
      const state = r.status === 'na' ? `<span class="chip">${tr('不适用')}</span>` : r.kind === 'invalid' ? '' : answered(r) ? `<span class="chip ok">${tr('已应答')}</span>` : `<span class="chip warn">${tr('没应答')}</span>`
      return `<li class="bid-req${focusReq === r.id ? ' focus' : ''}" data-req="${esc(r.id)}">
        <div class="bid-req-h"><code>${esc(r.id)}</code>${r.kind === 'mandatory' ? '<b class="mark">▲</b>' : ''}<b>${esc(r.title || r.text.slice(0, 30))}</b><span class="grow"></span>${state}</div>
        ${r.text && r.text !== r.title ? `<div class="small bid-req-t">${esc(r.text)}</div>` : ''}
        ${r.section ? `<div class="muted small">${esc(r.section)}</div>` : ''}
        ${
          r.kind === 'score'
            ? `<div class="bid-row small">${tr('分值')} <input class="field xs num" type="number" step="0.5" data-r="points" value="${r.points || ''}" ${ro}> ${tr('自评')} <input class="field xs num" type="number" step="0.5" data-r="self" value="${r.self || (r.points ? 0 : '')}" ${ro}> ${tr('得分依据')} <input class="field xs grow" data-r="basis" value="${esc(r.basis)}" ${ro}></div>`
            : ''
        }
        ${
          r.kind === 'mandatory'
            ? `<div class="bid-row small"><input class="field xs grow" placeholder="${tr('投标响应')}" data-r="response" value="${esc(r.response)}" ${ro}>
                <select class="field xs" data-r="deviation" ${ro}>${[['', tr('偏离？')], ['positive', tr('正偏离')], ['none', tr('无偏离')], ['negative', tr('负偏离')]].map(([v, n]) => `<option value="${v}" ${r.deviation === v ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div>`
            : ''
        }
        <div class="bid-row small">${where ? `${tr('应答在')} ${where}` : `<span class="muted">${tr('还没标出应答在哪里')}</span>`}<span class="grow"></span>
          ${o.canEdit && !answered(r) && r.status !== 'na' && r.kind !== 'invalid' ? `<button class="btn ghost sm" type="button" data-draft-one="${esc(r.id)}" title="${tr('让 agent 起草这一条的应答')}">${icon('spark')}${tr('起草')}</button>` : ''}
          ${o.canEdit ? `<button class="btn ghost sm" type="button" data-mark="${esc(r.id)}" title="${tr('在光标处插入 \\Req{{0}}，标出这一条在这里应答', r.id)}">${icon('locate')}${tr('标在光标处')}</button>` : ''}
          ${o.canEdit ? `<select class="field xs" data-r="status">${[['', tr('状态')], ['done', tr('已完成')], ['deviation', tr('有偏离')], ['na', tr('不适用')]].map(([v, n]) => `<option value="${v}" ${r.status === v ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select>` : ''}
        </div>
      </li>`
    }
    return `
      <div class="bid-row">
        <select class="field sm grow" data-tender ${ro}>${tenders.length ? tenders.map((p) => `<option value="${esc(p)}" ${p === tender ? 'selected' : ''}>${esc(p)}</option>`).join('') : `<option value="">${tr('先把招标文件放进项目')}</option>`}</select>
        ${o.canEdit ? `<button class="btn sm" type="button" data-extract ${tenders.length ? '' : 'disabled'}>${tr('从招标文件提取')}</button>` : ''}
        <button class="btn sm" type="button" data-ask-reqs ${tenders.length ? '' : 'disabled'}>${icon('spark')}${tr('让 agent 整理')}</button>
      </div>
      <p class="muted small">${tr('提取按规则找出 ▲/★ 条款、评分项、无效情形、组成部分和资格要求，作为初稿；让 agent 对照原文核对补全。在正文里写到哪一条，就在那里“标在光标处”，评分索引表的页码就从这里来。')}</p>
      ${
        o.canEdit && reqs.items.length
          ? `<div class="bid-row">
        <button class="btn sm" type="button" data-locate title="${tr('在各卷里找和条款原文、标题对得上的地方，标出 \\Req；偏离表里的投标响应和偏离一并读进来')}">${icon('locate')}${tr('自动找应答位置')}</button>
        <button class="btn sm" type="button" data-draft ${open ? '' : 'disabled'}>${icon('spark')}${open ? tr('让 agent 起草应答（{0} 条）', open) : tr('都已应答')}</button>
      </div>`
          : ''
      }
      <div class="seg sm bid-kinds" role="group">
        ${[['all', () => tr('全部')] as const, ...KIND_NAMES]
          .filter(([k]) => k === 'all' || counts.has(k))
          .map(([k, n]) => {
            const c = k === 'all' ? null : counts.get(k)!
            return `<button type="button" data-kind="${k}" aria-pressed="${kind === k}">${esc(n())}${c ? ` ${c.all}${c.open ? `<span class="bad"> · ${c.open}</span>` : ''}` : ''}</button>`
          })
          .join('')}
      </div>
      <label class="small bid-only"><input type="checkbox" data-only-open ${onlyOpen ? 'checked' : ''}> ${tr('只看还没应答的')}</label>
      <ul class="bid-reqs">${shown.map(row).join('') || `<li class="muted">${reqs.items.length ? tr('这一类没有。') : tr('清单是空的：从招标文件提取，或让 agent 整理。')}</li>`}</ul>
      ${o.canEdit ? `<button class="btn ghost sm" type="button" data-add-req>${icon('plus')}${tr('添加一条')}</button>` : ''}`
  }

  // ------------------------------------------------------------ 报价
  const pricesPart = (p: BidPrices) => {
    const cur = p.currency
    const rows = p.items
      .map((it, i) => {
        const price = itemPrice(it)
        const over = it.limit && price > it.limit
        const mismatch = it.parts.length && it.price && Math.abs(partsSum(it) - it.price) > 0.005
        return `<li class="bid-item" data-item="${i}">
          <div class="bid-row"><input class="field sm grow" placeholder="${tr('产品名称')}" data-p="name" value="${esc(it.name)}" ${ro}>${o.canEdit ? `<button class="btn ghost xs" type="button" data-del-item title="${tr('删除')}">${icon('trash')}</button>` : ''}</div>
          <div class="bid-grid small">
            <label>${tr('权重系数')}<input class="field xs num" type="number" step="0.1" data-p="weight" value="${it.weight || ''}" ${ro}></label>
            <label>${tr('数量')}<input class="field xs num" type="number" data-p="qty" value="${it.qty}" ${ro}></label>
            <label>${tr('单位')}<input class="field xs" data-p="unit" value="${esc(it.unit)}" ${ro}></label>
            <label>${tr('最高限价')}<input class="field xs num" type="number" data-p="limit" value="${it.limit || ''}" ${ro}></label>
            <label>${tr('含税单价')}<input class="field xs num${over ? ' bad' : ''}" type="number" data-p="price" value="${it.price || ''}" placeholder="${it.parts.length ? esc(String(partsSum(it))) : ''}" ${ro}></label>
            <label>${tr('品牌型号')}<input class="field xs" data-p="brand" value="${esc(it.brand)}" ${ro}></label>
          </div>
          <input class="field xs" placeholder="${tr('配置/功能描述')}" data-p="desc" value="${esc(it.desc)}" ${ro}>
          ${
            it.parts.length
              ? `<table class="bid-parts small"><tr><th>${tr('组件')}</th><th>${tr('数量')}</th><th>${tr('含税单价')}</th><th></th></tr>${it.parts
                  .map((pt, j) => `<tr data-part="${j}"><td><input class="field xs" data-q="name" value="${esc(pt.name)}" ${ro}></td><td><input class="field xs num" type="number" data-q="qty" value="${pt.qty}" ${ro}></td><td><input class="field xs num" type="number" data-q="price" value="${pt.price || ''}" ${ro}></td><td>${o.canEdit ? `<button class="btn ghost xs" type="button" data-del-part>${icon('x')}</button>` : ''}</td></tr>`)
                  .join('')}</table>`
              : ''
          }
          <div class="bid-row small">${o.canEdit ? `<button class="btn ghost sm" type="button" data-add-part>${icon('plus')}${tr('组件')}</button>` : ''}<span class="grow"></span>
            ${over ? `<span class="bad">${tr('超过最高限价')}</span> · ` : ''}${mismatch ? `<span class="bad">${tr('组件合计 {0}，和单价不一致', esc(money(partsSum(it), cur)))}</span> · ` : ''}
            ${tr('单价')} <b>${esc(money(price, cur))}</b> · ${it.weight ? tr('加权小计') : tr('小计')} <b>${esc(money(itemSubtotal(it), cur))}</b></div>
        </li>`
      })
      .join('')
    const total = priceTotal(p)
    return `
      <div class="bid-row small"><label>${tr('币种符号')} <input class="field xs" data-cur value="${esc(cur)}" ${ro}></label><label>${tr('税率 %')} <input class="field xs num" type="number" data-tax value="${p.tax_rate || ''}" ${ro}></label></div>
      <ul class="bid-items">${rows || `<li class="muted">${tr('还没有报价项。')}</li>`}</ul>
      ${o.canEdit ? `<button class="btn ghost sm" type="button" data-add-item>${icon('plus')}${tr('添加报价项')}</button>` : ''}
      <div class="bid-total"><span>${p.items.some((x) => x.weight) ? tr('加权含税合计') : tr('含税合计')}</span><b>${esc(money(total, cur))}</b><span class="muted small">${esc(rmbUpper(total))}</span></div>
      <p class="muted small">${tr('合计和大写由 InkTrace 算好，开标一览表用 \\BidPriceTable，明细用 \\BidPriceDetail，投标函里用 \\BidTotal 和 \\BidTotalUpper。')}</p>`
  }

  // ------------------------------------------------------------ 检查
  const checkPart = () => {
    const list = (findings ?? [])
      .map((f) => {
        const where = f.path ? `<button class="link" data-goto="${esc(f.path)}:${f.line ?? 1}">${esc(f.path)}${f.line ? ':' + f.line : ''}</button>` : f.req ? `<button class="link" data-goto-req="${esc(f.req)}">${esc(f.req)}</button>` : ''
        return `<li class="bid-f ${f.level}"><span class="bid-f-i">${f.level === 'ok' ? icon('check') : icon('alert')}</span><span class="grow">${esc(f.text)}</span>${where}</li>`
      })
      .join('')
    const n = (l: string) => (findings ?? []).filter((f) => f.level === l).length
    return `
      <div class="bid-row">
        <button class="btn sm primary" type="button" data-check ${checking ? 'disabled' : ''}>${icon('check')}${checking ? tr('检查中…') : tr('检查')}</button>
        <button class="btn sm" type="button" data-check-all ${checking ? 'disabled' : ''}>${tr('检查并编译每一卷')}</button>
        <button class="btn sm" type="button" data-ask-check>${icon('spark')}${tr('让 agent 再看一遍')}</button>
      </div>
      <p class="muted small">${tr('按规则检查：▲ 条款和组成部分是否都有应答、报价是否超限价或对不上、报价是否出现在别的卷、封面卷名、项目编号和日期是否一致、签字盖章、资料是否过期；编译每一卷时还查编译错误和没对上的页码。')}</p>
      ${findings ? `<p class="small"><b class="bad">${tr('{0} 个问题', n('error'))}</b> · <span class="warn">${tr('{0} 个提醒', n('warn'))}</span> · ${tr('{0} 项通过', n('ok'))}</p><ul class="bid-fs">${list}</ul>` : ''}`
  }

  // ------------------------------------------------------------ the panel
  const render = () => {
    const d = read()
    if (!d.info) {
      o.root.innerHTML = `<p class="muted">${tr('这个项目不是标书。新建项目时选“标书”，会有三卷（报价、资格、资信技术）和共用的项目信息。')}</p>`
      return
    }
    const anchors = reqAnchors(entries(o.ydoc).filter((e) => e.text).map((e) => ({ path: e.path, text: e.text!.toString() })))
    const tabs: Array<[Part, string]> = [
      ['info', tr('信息')],
      ['reqs', tr('要求')],
      ['prices', tr('报价')],
      ['check', tr('检查')],
    ]
    o.root.innerHTML = `
      <div class="bid-tabs"><div class="seg sm" role="group">${tabs.map(([k, n]) => `<button type="button" data-part="${k}" aria-pressed="${part === k}">${esc(n)}</button>`).join('')}</div><span class="grow"></span>
        ${o.canEdit ? `<button class="btn ghost sm" type="button" data-library title="${tr('从资料库插入扫描件或常用文字')}">${icon('folderOpen')}${tr('资料库')}</button>` : ''}</div>
      ${d.broken.length ? `<p class="bad small">${tr('{0} 不是有效的 JSON，先在编辑器里改好', esc(d.broken.join('、')))}</p>` : ''}
      <div class="bid-body">${part === 'info' ? infoPart(d.info) : part === 'reqs' ? reqsPart(d.reqs, anchors) : part === 'prices' ? pricesPart(d.prices) : checkPart()}</div>`
    if (focusReq) o.root.querySelector('.bid-req.focus')?.scrollIntoView({ block: 'center' })
  }

  /** load what the server knows besides the shared document: the files a tender may be in */
  const loadTenders = async () => {
    const r = await api<{ bid: { tenders: string[]; reqs: BidRequirements | null } | null }>(`/v1/docs/${o.docId}/bid`).catch(() => ({ bid: null }))
    tenders = r.bid?.tenders ?? []
    const src = read().reqs.source
    tender = tenders.includes(src) ? src : tenders.includes(tender) ? tender : (tenders[0] ?? '')
  }

  // ------------------------------------------------------------ editing
  const d0 = () => read()
  const setInfo = (mut: (i: BidInfo) => void) => {
    const raw = parseJson(textOf(BID_INFO)).value ?? {}
    const info = readInfo(raw)
    mut(info)
    write(BID_INFO, { ...raw, ...info })
  }
  const setPrices = (mut: (p: BidPrices) => void) => {
    const p = d0().prices
    mut(p)
    write(BID_PRICES, p)
  }
  const setReqs = (mut: (r: BidRequirements) => void) => {
    const r = d0().reqs
    mut(r)
    write(BID_REQUIREMENTS, { source: r.source, items: r.items.map(compact) })
  }
  /** a requirement without its empty fields (the file stays short) */
  const compact = (r: Requirement) => Object.fromEntries(Object.entries(r).filter(([k, v]) => k === 'id' || k === 'kind' || (v !== '' && v !== 0)))
  const num = (v: string) => Number(v.replace(/[,，\s]/g, '')) || 0

  let timer = 0
  const later = (fn: () => void) => {
    clearTimeout(timer)
    timer = window.setTimeout(fn, 450)
  }
  o.root.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement
    if (t.dataset.info) later(() => setInfo((i) => ((i as any)[t.dataset.info!] = t.value)))
    else if (t.dataset.extra) later(() => setInfo((i) => (i.extra[Number(t.dataset.extra)].value = t.value)))
    else if (t.dataset.extraLabel) later(() => setInfo((i) => (i.extra[Number(t.dataset.extraLabel)].label = t.value)))
    else if (t.dataset.p) {
      const i = Number(t.closest<HTMLElement>('[data-item]')!.dataset.item)
      const k = t.dataset.p
      later(() => setPrices((p) => ((p.items[i] as any)[k] = ['weight', 'qty', 'limit', 'price'].includes(k) ? num(t.value) : t.value)))
    } else if (t.dataset.q) {
      const i = Number(t.closest<HTMLElement>('[data-item]')!.dataset.item)
      const j = Number(t.closest<HTMLElement>('[data-part]')!.dataset.part)
      const k = t.dataset.q
      later(() => setPrices((p) => ((p.items[i].parts[j] as any)[k] = k === 'name' ? t.value : num(t.value))))
    } else if (t.dataset.cur !== undefined) later(() => setPrices((p) => (p.currency = t.value)))
    else if (t.dataset.tax !== undefined) later(() => setPrices((p) => (p.tax_rate = num(t.value))))
    else if (t.dataset.r && t.tagName === 'INPUT') {
      const id = t.closest<HTMLElement>('[data-req]')!.dataset.req!
      const k = t.dataset.r
      later(() => setReqs((r) => {
        const x = r.items.find((y) => y.id === id)
        if (x) (x as any)[k] = k === 'points' || k === 'self' ? num(t.value) : t.value
      }))
    }
  })
  o.root.addEventListener('change', (e) => {
    const t = e.target as HTMLInputElement
    if (t.dataset.r && t.tagName === 'SELECT') {
      const id = t.closest<HTMLElement>('[data-req]')!.dataset.req!
      setReqs((r) => {
        const x = r.items.find((y) => y.id === id)
        if (x) (x as any)[t.dataset.r!] = t.value
      })
    }
    if (t.matches('[data-tender]')) tender = t.value
    if (t.matches('[data-only-open]')) {
      onlyOpen = t.checked
      render()
    }
  })
  o.root.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const b = (sel: string) => t.closest<HTMLElement>(sel)
    if (b('[data-part]')) {
      part = b('[data-part]')!.dataset.part as Part
      focusReq = null
      if (part === 'reqs') await loadTenders()
      render()
    }
    if (b('[data-kind]')) {
      kind = b('[data-kind]')!.dataset.kind as typeof kind
      render()
    }
    if (b('[data-vol]')) o.showVolume(b('[data-vol]')!.dataset.vol!)
    if (b('[data-open]')) o.openAtLine(b('[data-open]')!.dataset.open!, 1)
    if (b('[data-goto]')) {
      const [p, l] = b('[data-goto]')!.dataset.goto!.split(/:(?=\d+$)/)
      if (!o.openAtLine(p, Number(l) || 1)) toast(tr('{0} 不是文本文件', p))
    }
    if (b('[data-goto-req]')) {
      focusReq = b('[data-goto-req]')!.dataset.gotoReq!
      part = 'reqs'
      kind = 'all'
      await loadTenders()
      render()
    }
    if (b('[data-macro]') && o.canEdit) {
      const m = b('[data-macro]')!.dataset.macro!
      if (!o.insertText('\\' + m + (m.includes('{') || /^Bid(Price|Score|Responses)/.test(m) ? '' : '{}'))) toast(tr('先在编辑器里打开一卷，把光标放在要插入的地方'))
    }
    if (b('[data-mark]')) {
      const id = b('[data-mark]')!.dataset.mark!
      if (o.insertText(`\\Req{${id}}`)) toast(tr('已在光标处标出 {0}', id))
      else toast(tr('先在编辑器里打开一卷，把光标放在应答这一条的地方'))
    }
    if (b('[data-add-extra]')) {
      const key = (o.root.querySelector<HTMLInputElement>('[data-new-key]')!.value || '').replace(/[^A-Za-z]/g, '')
      const label = o.root.querySelector<HTMLInputElement>('[data-new-label]')!.value.trim()
      if (!key) return toast(tr('命令名只能用英文字母'), 'err')
      setInfo((i) => i.extra.push({ key, label, value: '' }))
      render()
    }
    if (b('[data-add-item]')) {
      setPrices((p) => p.items.push({ name: '', spec: '', weight: 0, qty: 1, unit: '', limit: 0, brand: '', desc: '', price: 0, parts: [] }))
      render()
    }
    if (b('[data-del-item]')) {
      const i = Number(b('[data-item]')!.dataset.item)
      setPrices((p) => p.items.splice(i, 1))
      render()
    }
    if (b('[data-add-part]')) {
      const i = Number(b('[data-item]')!.dataset.item)
      setPrices((p) => p.items[i].parts.push({ name: '', qty: 1, unit: '', brand: '', desc: '', price: 0 }))
      render()
    }
    if (b('[data-del-part]')) {
      const i = Number(b('[data-item]')!.dataset.item)
      const j = Number(b('[data-part]')!.dataset.part)
      setPrices((p) => p.items[i].parts.splice(j, 1))
      render()
    }
    if (b('[data-add-req]')) {
      const k: Requirement['kind'] = kind === 'all' ? 'other' : kind
      setReqs((r) => {
        const n = Math.max(0, ...r.items.filter((x) => x.id.startsWith(PREFIX[k])).map((x) => Number(x.id.slice(1)) || 0)) + 1
        r.items.push({ id: `${PREFIX[k]}${n}`, kind: k, section: '', title: tr('新的一条'), text: '', points: 0, self: 0, basis: '', response: '', deviation: '', status: '', note: '' })
      })
      render()
    }
    if (b('[data-extract]') && tender) {
      try {
        const r = await api<{ items: Requirement[]; marks: number }>(`/v1/docs/${o.docId}/bid/extract`, { path: tender })
        let added = 0
        setReqs((reqs) => {
          reqs.source = tender
          for (const x of r.items) {
            // the same term (kind and words) is kept as it is, with what people wrote about it
            if (reqs.items.some((y) => y.kind === x.kind && y.text === x.text)) continue
            const n = Math.max(0, ...reqs.items.filter((y) => y.id.startsWith(PREFIX[x.kind])).map((y) => Number(y.id.slice(1)) || 0)) + 1
            reqs.items.push({ ...x, id: `${PREFIX[x.kind]}${n}` })
            added++
          }
        })
        toast(tr('从 {0} 找到 {1} 条，加了 {2} 条新的（招标文件里有 {3} 处 ▲/★）', tender, r.items.length, added, r.marks))
        kind = 'all'
        render()
      } catch (err) {
        fail(err)
      }
    }
    if (b('[data-ask-reqs]') && tender)
      o.askAgent(tr('对照招标文件 {0}，核对并补全 bid/requirements.json：▲/★ 条款、评分项（分值）、无效情形、投标文件组成、资格要求，逐条照原文写；已有的保留，缺的补上，拆错的改正。', tender))
    if (b('[data-locate]')) {
      try {
        const r = await api<{ located: number; answers: number }>(`/v1/docs/${o.docId}/bid/locate`, {})
        toast(r.located || r.answers ? tr('标出了 {0} 处应答，从偏离表读到 {1} 条投标响应', r.located, r.answers) : tr('没有找到新的应答位置：各卷里没有和条款原文或标题对得上的地方'))
      } catch (err) {
        fail(err)
      }
    }
    if (b('[data-draft]')) o.askAgent(tr('起草还没应答的条款：bid/requirements.json 里还没应答的 ▲ 条款、组成部分、资格要求和评分项，逐条写进它该在的那一卷（技术条款在资信技术文件，资格在资格文件），在应答处标 \\Req{编号}，并把投标响应和偏离填进 bid/requirements.json。照招标文件原文逐条回应；公司和产品的型号、参数、证书、业绩先用资料库和以前写过的文字，查不到的写成【待确认：缺什么】，不要编。写完用 bid_check 检查，告诉我还有哪些待确认。'))
    const one = b('[data-draft-one]')?.dataset.draftOne
    if (one) o.askAgent(tr('起草 {0} 的应答：写进它该在的那一卷，在应答处标 \\Req{{0}}，把投标响应和偏离填进 bid/requirements.json。照招标文件原文回应；查不到的事实写成【待确认：缺什么】，不要编。', one))
    if (b('[data-ask-check]')) o.askAgent(tr('检查这份标书：先用 bid_check，再对照招标文件看偏离表、点对点应答和正文有没有矛盾，哪些分还能争取。先告诉我结果，不要改。'))
    if (b('[data-check]') || b('[data-check-all]')) {
      checking = true
      render()
      try {
        findings = (await api<{ findings: Finding[] }>(`/v1/docs/${o.docId}/bid/check`, { compile: !!b('[data-check-all]') })).findings
      } catch (err) {
        fail(err)
      } finally {
        checking = false
        render()
      }
    }
    if (b('[data-library]'))
      libraryDialog({
        against: (() => {
          const dt = read().info?.date
          return dt && /^\d{4}-\d{2}-\d{2}$/.test(dt) ? new Date(dt + 'T00:00:00') : new Date()
        })(),
        pick: async (item) => {
          const r = await api<{ text: string | null; path: string | null; latex: string | null }>(`/v1/docs/${o.docId}/library/${item.id}`, {})
          const snippet = r.latex ?? r.text ?? ''
          if (o.insertText(snippet)) toast(r.path ? tr('{0} 已放进项目，并插在光标处', r.path) : tr('已插在光标处'))
          else {
            await navigator.clipboard?.writeText(snippet).catch(() => {})
            toast(r.path ? tr('{0} 已放进项目；没有打开的文件，插入用的命令已复制', r.path) : tr('没有打开的文件，文字已复制'))
          }
          return true
        },
      })
  })

  // changes by anyone show at once (but not while typing in the panel)
  const observe = () => {
    for (const p of [BID_INFO, BID_PRICES, BID_REQUIREMENTS]) {
      const t = fileByPath(o.ydoc, p)?.text
      if (t && !(t as any).__bidObserved) {
        ;(t as any).__bidObserved = true
        t.observe((ev) => {
          if (ev.transaction.origin === BID) return
          if (!o.root.contains(document.activeElement) || document.activeElement === document.body) render()
        })
      }
    }
  }
  return {
    render: () => {
      observe()
      render()
    },
    isBid: () => fileByPath(o.ydoc, BID_INFO)?.text !== undefined,
    focus: (id: string) => {
      focusReq = id
      part = 'reqs'
      kind = 'all'
      render()
    },
  }
}
