/** A bid written as data and text: the data made into commands every volume uses. */
import { describe, expect, it } from 'vitest'
import { BID_FIELDS, bidForWord, cnDate, fieldsTex, itemPrice, partsSum, priceTotal, readInfo, readPrices, readRequirements, reqAnchors, rmbParse, rmbUpper, RMB_UPPER, texEscape, withBidFiles } from '../src/bid'

describe('amounts in RMB capitals', () => {
  it('writes them the way bids and cheques do', () => {
    const cases: Array<[number, string]> = [
      [0, '零元整'],
      [1, '壹元整'],
      [10, '壹拾元整'],
      [1001, '壹仟零壹元整'],
      [10001, '壹万零壹元整'],
      [19000, '壹万玖仟元整'],
      [136500, '壹拾叁万陆仟伍佰元整'],
      [360900, '叁拾陆万零玖佰元整'],
      [50000, '伍万元整'],
      [100000000, '壹亿元整'],
      [100010000, '壹亿零壹万元整'],
      [1.05, '壹元零伍分'],
      [10.5, '壹拾元伍角'],
      [0.5, '伍角'],
      [118000, '壹拾壹万捌仟元整'],
    ]
    for (const [n, s] of cases) expect([n, rmbUpper(n)]).toEqual([n, s])
  })
})

describe('amounts in RMB capitals, read', () => {
  it('reads what rmbUpper writes, and the forms people type', () => {
    for (const n of [0.5, 0.05, 1, 10, 15, 101, 1010, 10001, 100000, 118000, 200500, 250080, 360900, 1000000.3, 123456789.12, 2000000000]) expect(rmbParse(rmbUpper(n))).toBeCloseTo(n, 2)
    expect(rmbParse('贰拾伍万零玖佰圆整')).toBe(250900)
    expect(rmbParse('拾万元整')).toBe(100000)
    expect(rmbParse('壹佰元正')).toBe(100)
    expect(rmbParse('三百元')).toBe(null)
    const line = '投标总价：人民币贰拾万零伍佰元整（￥200,000.00），另加伍角。'
    expect([...line.matchAll(RMB_UPPER)].map((m) => [m[0], rmbParse(m[0])])).toEqual([
      ['贰拾万零伍佰元整', 200500],
      ['伍角', 0.5],
    ])
  })
})

describe('the bid data', () => {
  // a 开标一览表 with weights, caps and parts (made up)
  const prices = readPrices({
    tax_rate: 13,
    items: [
      { name: '视频会议终端', weight: 2.5, unit: '台', limit: 30000, brand: 'Acme VC-100', price: 18000 },
      { name: '会议服务器', weight: 1.2, unit: '台', limit: 150000, brand: 'Acme MS-2', parts: [{ name: '机箱', price: 70000 }, { name: '授权（音频）', price: 4000 }, { name: '授权（视频）', price: 36000 }] },
      { name: '录播系统', weight: '1.2', unit: '套', limit: '120,000', brand: 'Acme RB-9', price: 60900, parts: [{ name: '主机', price: 21000 }, { name: '存储', price: 3000 }, { name: '软件', price: 36900 }] },
    ],
  })
  it('adds up prices: parts, weights and the total', () => {
    expect(itemPrice(prices.items[1])).toBe(110000)
    expect(partsSum(prices.items[2])).toBe(60900)
    expect(prices.items[2].limit).toBe(120000)
    expect(priceTotal(prices)).toBe(250080)
  })
  it('makes the commands the volumes use', () => {
    const info = readInfo({ project: '会议系统升级', number: 'XG-2025-0107', buyer: '某研究院', bidder: '某科技有限公司', date: '2025-06-20', volumes: [{ file: 'technical.tex', title: '资信技术文件' }], extra: [{ key: 'Bond', label: '投标保证金', value: '人民币伍万圆整（¥50,000.00）' }] })
    const reqs = readRequirements({ items: [{ id: 'S1', kind: 'score', title: '综合实力', text: '横向比较', points: 3, self: 3 }, { id: 'T6', kind: 'mandatory', title: '信源解调', text: 'QPSK & 8PSK', response: '支持', deviation: 'positive' }, { id: 'T6', kind: 'mandatory' }, { id: '', kind: 'x' }] })
    expect(reqs.items.map((x) => x.id)).toEqual(['S1', 'T6'])
    const tex = fieldsTex(info, prices, reqs)
    expect(tex).toContain('\\newcommand\\BidProject{会议系统升级}')
    expect(tex).toContain('\\newcommand\\BidDate{2025年6月20日}')
    expect(tex).toContain('\\newcommand\\BidBond{人民币伍万圆整（¥50,000.00）}')
    expect(tex).toContain('\\newcommand\\BidTotal{￥250,080.00}')
    expect(tex).toContain('\\newcommand\\BidTotalUpper{贰拾伍万零捌拾元整}')
    expect(tex).toContain('2 & 会议服务器 & 1.2 & 台 & ￥150,000.00 & Acme MS-2 & ￥110,000.00 & ￥132,000.00')
    expect(tex).toContain('综合实力 & 横向比较 & 3 & 3 &  & \\BidPages{S1}')
    expect(tex).toContain('1 & \\BidMark{}信源解调 & QPSK \\& 8PSK & 支持 & 正偏离')
  })
  it('writes the commands out for Word, with the pages, and leaves \verb alone', () => {
    const info = readInfo({ project: '会议系统升级', number: 'XG-2025-0107', buyer: '某研究院', bidder: '某科技有限公司', date: '2025-06-20', extra: [{ key: 'Bond', label: '投标保证金', value: '伍万圆整' }] })
    const reqs = readRequirements({ items: [{ id: 'S1', kind: 'score', title: '综合实力', text: '横向比较', points: 3, self: 3 }, { id: 'T6', kind: 'mandatory', title: '信源解调', text: '▲支持 QPSK', response: '支持', deviation: 'positive' }] })
    const volume = [
      '\\documentclass{ctexart}',
      '\\input{bid/fields}',
      '\\begin{document}',
      '\\BidCover{资信技术文件}',
      '项目：\\BidProject，保证金 \\BidBond{}，合计 \\BidTotal。',
      '\\BidScoreIndex',
      '\\Req{T6}\\BidResponses{mandatory}\\ReqEnd{T6}',
      '例：\\verb|\\BidMaterial{materials/license.pdf}| 和 \\BidUnknown',
      '\\end{document}',
    ].join('\n')
    const out = bidForWord(volume, info, prices, reqs, (id) => (id === 'S1' ? 'P3' : '/'))
    expect(out).not.toContain('\\input{bid/fields}')
    expect(out).toContain('{\\Huge \\textbf{资信技术文件}}')
    expect(out).toContain('项目编号：XG-2025-0107')
    expect(out).toContain('项目：会议系统升级，保证金 伍万圆整，合计 ￥250,080.00。')
    expect(out).toContain('综合实力 & 横向比较 & 3 & 3 &  & P3\\\\\\hline')
    expect(out).toContain('1 & ▲信源解调 & ▲支持 QPSK & 支持 & 正偏离')
    expect(out).not.toMatch(/\\Req(End)?\{|\\BidMark|\\begingroup/)
    expect(out).toContain('\\verb|\\BidMaterial{materials/license.pdf}|')
    expect(out).toContain('\\BidUnknown')
  })
  it('is added to a snapshot that has bid/info.json, unless the project has its own fields', () => {
    const snap = withBidFiles({ texts: [{ path: 'bid/info.json', text: '{"project":"P"}' }, { path: 'bid/prices.json', text: 'not json' }] })
    expect(snap.texts.find((t) => t.path === BID_FIELDS)!.text).toContain('\\newcommand\\BidProject{P}')
    expect(withBidFiles({ texts: [{ path: 'main.tex', text: '' }] }).texts).toHaveLength(1)
    const own = withBidFiles({ texts: [{ path: 'bid/info.json', text: '{}' }, { path: BID_FIELDS, text: 'mine' }] })
    expect(own.texts.filter((t) => t.path === BID_FIELDS).map((t) => t.text)).toEqual(['mine'])
  })
  it('finds where each requirement is answered, not in comments', () => {
    const a = reqAnchors([{ path: 'technical.tex', text: 'x\n\\Req{T6} answer\n% \\Req{T7}\n100\\% \\Req{S1}' }, { path: 'bid/info.json', text: '\\Req{Z}' }])
    expect([...a]).toEqual([['T6', [{ path: 'technical.tex', line: 2 }]], ['S1', [{ path: 'technical.tex', line: 4 }]]])
  })
  it('escapes what LaTeX treats specially, and writes dates in Chinese', () => {
    expect(texEscape('A&B 10% #1 a_b {x} ~ ^ \\')).toBe('A\\&B 10\\% \\#1 a\\_b \\{x\\} \\textasciitilde{} \\textasciicircum{} \\textbackslash{}')
    expect(cnDate('2025-05-15')).toBe('2025年5月15日')
    expect(cnDate('五月')).toBe('五月')
  })
})
