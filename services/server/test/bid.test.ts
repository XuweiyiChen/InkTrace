/**
 * A bid (标书): three volumes sharing one set of data, a first list of what the tender asks for,
 * the check before it goes out, and a library of scans with the dates they expire. Typesetting
 * each volume needs INKTRACE_TEXLIVE_BIN.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { createApp } from '../src/app'
import { MemoryStore } from '../src/store/memory'
import { extractRequirements, rowsOf } from '../src/tender'
import { auxLabels } from '../src/tex'

const texBin = process.env.INKTRACE_TEXLIVE_BIN
let app: ReturnType<typeof createApp>
let base = ''
let token = ''
beforeAll(async () => {
  app = createApp(new MemoryStore(), { secret: 'bid', workerToken: 'w', dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-bid-')), assetsDir: path.join(__dirname, '../assets'), devLogin: true, models: null, ...(texBin ? { texBin } : {}), log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  token = (await api('/v1/dev/login', { name: 'Bidder' })).token
})
afterAll(async () => {
  await app?.close()
})
async function api(p: string, body?: unknown, type?: string) {
  const raw = body instanceof Uint8Array
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'zh-CN', ...(raw ? { 'content-type': type ?? 'application/octet-stream' } : { 'content-type': 'application/json' }), ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : raw ? (body as any) : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw Object.assign(new Error(`${p}: ${r.status} ${j.error}`), { status: r.status })
  return j
}
const texts = (findings: any[], level?: string) => findings.filter((f) => !level || f.level === level).map((f) => f.text as string)

describe('a bid from the template', () => {
  let docId = ''
  it('has three volumes on one set of data, and passes the check but for the signatures', async () => {
    docId = (await api('/v1/projects', { template: 'bid' })).document.id
    const { bid } = await api(`/v1/docs/${docId}/bid`)
    expect(bid.volumes.map((v: any) => [v.file, v.title, v.exists, v.main])).toEqual([
      ['technical.tex', '资信技术文件', true, true],
      ['qualification.tex', '资格响应文件', true, false],
      ['price.tex', '报价文件', true, false],
    ])
    expect(Object.keys(bid.anchors).sort()).toEqual(['C1', 'C2', 'C3', 'Q1', 'Q2', 'S1', 'S2', 'T1', 'T2'])
    const { findings } = await api(`/v1/docs/${docId}/bid/check`, {})
    expect(texts(findings, 'error')).toEqual([])
    expect(texts(findings, 'ok')).toEqual(expect.arrayContaining(['2 条 ▲ 条款都有应答', '报价合计 ￥118,000.00（壹拾壹万捌仟元整）', '评分项 2 个，满分 25，自评 22']))
    expect(texts(findings, 'warn').filter((t) => t.includes('还没签')).length).toBe(8)
  })
  it.skipIf(!texBin)('typesets each volume, with the pages of the scoring index', async () => {
    const { findings } = await api(`/v1/docs/${docId}/bid/check`, { compile: true })
    expect(texts(findings, 'error')).toEqual([])
    expect(texts(findings, 'ok').filter((t) => /^“(资信技术文件|资格响应文件|报价文件)”：\d+ 页$/.test(t)).length).toBe(3)
    expect(texts(findings).some((t) => t.includes('没有对上'))).toBe(false)
  }, 240_000)
})

describe('the check finds what makes a bid invalid or lose points', () => {
  it('finds a wrong cover, a price over its cap, prices that do not add up, a price in the wrong volume, numbers and dates that differ, terms not answered', async () => {
    const info = { project: '会议系统升级', number: 'XG-2025-0107', buyer: '某研究院', bidder: '某科技有限公司', date: '2025-06-20', deadline: '2025-06-20 09:30', volumes: [{ file: 'tech.tex', title: '资信技术文件' }, { file: 'qual.tex', title: '资格响应文件' }, { file: 'price.tex', title: '报价文件' }] }
    const prices = { items: [{ name: '会议服务器', weight: 1.2, limit: 140000, price: 150000 }, { name: '录播系统', weight: 1.2, limit: 110000, price: 50000, parts: [{ name: '机箱', price: 19000 }, { name: '授权', price: 30000 }] }] }
    const reqs = { source: 'tender.txt', items: [{ id: 'T1', kind: 'mandatory', title: '信源解调' }, { id: 'T2', kind: 'mandatory', title: '视频解码', response: '不支持', deviation: 'negative' }, { id: 'S1', kind: 'score', title: '优惠条款', points: 1, self: 0 }, { id: 'C1', kind: 'component', title: '偏离表' }] }
    const head = '\\documentclass{ctexart}\n\\input{bid/fields}\n\\begin{document}\n'
    const zip = zipSync({
      'bid/info.json': strToU8(JSON.stringify(info)),
      'bid/prices.json': strToU8(JSON.stringify(prices)),
      'bid/requirements.json': strToU8(JSON.stringify(reqs)),
      // the technical volume, copied from the qualification volume: its cover was not changed
      'tech.tex': strToU8(head + '\\BidCover{资格响应文件}\n项目编号：XG-2025-0108\n本项目驻场服务报价 ￥1,000.00。\n日期：2025年6月19日\n\\Req{S1}\\Req{X9}\n\\end{document}\n'),
      'qual.tex': strToU8(head + '\\BidCover{资格响应文件}\n\\end{document}\n'),
      'price.tex': strToU8(head + '\\BidCover{报价文件}\n\\BidPriceTable\n\\end{document}\n'),
      'tender.txt': strToU8('技术要求\n▲\n信源解调\n支持 QPSK\n▲\n视频解码\n支持 AVS2\n★\n音频解码\n支持 AC-3\n带“▲”条款的不满足即无效\n'),
    })
    const docId = (await api('/v1/projects/import?filename=bid.zip', zip, 'application/zip')).document.id
    const { findings } = await api(`/v1/docs/${docId}/bid/check`, {})
    const errors = texts(findings, 'error')
    const warns = texts(findings, 'warn')
    if (process.env.SHOW) console.log(JSON.stringify({ errors, warns }, null, 1))
    expect(errors).toEqual(
      expect.arrayContaining([
        'tech.tex 的封面写的是“资格响应文件”，这一卷是“资信技术文件”',
        '▲ 条款没有应答：T1 信源解调',
        '▲ 条款 T2 视频解码 是负偏离：不满足 ▲ 条款，投标无效',
        '缺少投标文件的组成部分：偏离表',
        '“会议服务器”的单价 ￥150,000.00 超过最高限价 ￥140,000.00：投标无效',
        '“录播系统”的组件合计 ￥49,000.00，和单价 ￥50,000.00 不一致',
        'tech.tex 第 5 行的项目编号是“XG-2025-0108”，项目信息里是“XG-2025-0107”',
      ]),
    )
    expect(warns).toEqual(
      expect.arrayContaining([
        '招标文件 tender.txt 里有 3 处 ▲/★，清单里只有 2 条',
        '评分项“优惠条款”自评 0 分：这 1 分还能争取吗？',
        'tech.tex 第 6 行有金额“￥1,000.00”：报价一般只能写在报价文件里，确认招标文件允许',
        'tech.tex 第 7 行的日期是 2025年6月19日，投标日期是 2025-06-20',
        '投标截止时间 2025-06-20 09:30 已经过了',
        '\\Req{X9} 不在要求清单里',
      ]),
    )
    // errors come first
    expect(findings[0].level).toBe('error')

    // a first list of what the tender asks for
    const ex = await api(`/v1/docs/${docId}/bid/extract`, { path: 'tender.txt' })
    expect(ex.marks).toBe(3)
    expect(ex.items.filter((x: any) => x.kind === 'mandatory').map((x: any) => [x.title, x.text])).toEqual([
      ['信源解调', '支持 QPSK'],
      ['视频解码', '支持 AVS2'],
      ['音频解码', '支持 AC-3'],
    ])
  })
})

describe('reading a tender', () => {
  it('finds ▲ terms, scoring items, what makes a bid invalid, the parts and the qualifications', () => {
    // as pandoc gives a Word tender: tables in LaTeX, lists as items
    const latex = String.raw`\section{第二章 投标人须知}
投标供应商资格要求：
\begin{itemize}
\item 投标人须具有独立承担民事责任的能力；
\item 不接受联合体投标。
\end{itemize}
投标文件组成：
\begin{itemize}
\item 投标函
\item 开标一览表
\end{itemize}
有下列情形之一的投标文件，将作无效标处理：
\begin{itemize}
\item 投标报价超出限价金额的；
\item 未满足招标文件中带“▲”条款要求的；
\end{itemize}
\section{第七章 技术要求}
\begin{longtable}[]{@{}llll@{}}
序号 & 标记 & 指标 & 要求 \\
6 & ▲ & 信源解调 & \begin{minipage}[t]{\linewidth}\raggedright
支持QPSK/8PSK解调，支持950\textasciitilde1750MHz
\end{minipage} \\
7 & & 信源输入输出 & 支持多节目传送流的解码 \\
\end{longtable}
\section{第八章 评标办法}
\begin{longtable}[]{@{}llll@{}}
评分内容 & 评分说明 & 分值 \\
综合实力 & 根据投标人自身企业规模及投标品牌原厂品牌知名度横向比较打分 & 3 \\
检测报告 & 根据投标人提供的国家广电总局检测报告进行评分，每提供一项得2分 & 4 \\
合计 & & 50 \\
\end{longtable}`
    const items = extractRequirements(rowsOf(latex, 'latex'))
    const of = (k: string) => items.filter((x) => x.kind === k)
    expect(of('qualification').map((x) => x.text)).toEqual(['投标人须具有独立承担民事责任的能力；', '不接受联合体投标。'])
    expect(of('component').map((x) => x.title)).toEqual(['投标函', '开标一览表'])
    expect(of('invalid').map((x) => x.text)).toEqual(['投标报价超出限价金额的；', '未满足招标文件中带“▲”条款要求的；'])
    expect(of('mandatory').map((x) => [x.title, x.section])).toEqual([['信源解调', '第七章 技术要求']])
    expect(of('mandatory')[0].text).toContain('支持QPSK/8PSK解调')
    expect(of('score').map((x) => [x.title, x.points])).toEqual([
      ['综合实力', 3],
      ['检测报告', 4],
    ])
  })
})

describe('the library', () => {
  it('keeps scans with the dates they expire, puts one in a bid, and the check sees it has expired', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
    const { item } = await api(`/v1/me/library?filename=${encodeURIComponent('营业执照.png')}&kind=license&expires=2026-12-10`, new Uint8Array(png), 'image/png')
    expect(item).toMatchObject({ title: '营业执照', kind: 'license', expires_at: '2026-12-10', file: true })
    const { item: t } = await api('/v1/me/library', { title: '公司简介', text: '本公司成立于 2010 年。' })
    expect((await api('/v1/me/library')).items.map((x: any) => x.title)).toEqual(['营业执照', '公司简介'])
    await api(`/v1/me/library/${item.id}`, { note: '三证合一' })

    const docId = (await api('/v1/projects', { template: 'bid' })).document.id
    const r = await api(`/v1/docs/${docId}/library/${item.id}`, {})
    expect(r).toEqual({ text: null, path: 'materials/营业执照.png', latex: '\\BidMaterial{materials/营业执照.png}' })
    expect((await api(`/v1/docs/${docId}/library/${t.id}`, {})).text).toBe('本公司成立于 2010 年。')
    const { bid } = await api(`/v1/docs/${docId}/bid`)
    expect(bid.materials).toEqual([{ path: 'materials/营业执照.png', title: '营业执照', expires_at: '2026-12-10', item: item.id }])
    const { findings } = await api(`/v1/docs/${docId}/bid/check`, {})
    expect(texts(findings, 'error')).toContain('“营业执照”在 2026-12-10 已经过期（投标日期 2026-12-20）')
    // someone else's library is not theirs to use
    const mine = token
    token = (await api('/v1/dev/login', { name: 'Other' })).token
    const refused = await api(`/v1/docs/${docId}/library/${item.id}`, {}).catch((e) => e)
    expect([403, 404]).toContain(refused.status)
    token = mine
    await api(`/v1/me/library/${t.id}/delete`, {})
    expect((await api('/v1/me/library')).items.map((x: any) => x.title)).toEqual(['营业执照'])
  })
})

describe('Word export', () => {
  it('reads the pages and numbers of labels from a typeset run', () => {
    const aux = String.raw`\relax
\newlabel{req:S1}{{3}{12}{评分索引表}{section*.3}{}}
\newlabel{req:S1-end}{{3}{15}{}{section*.4}{}}
\newlabel{fig:a}{{\relax 2.1}{7}}
\newlabel{sec:intro}{{1}{1}{Introduction}{section.1}{}}`
    const l = auxLabels(aux)
    expect(l.get('req:S1')).toEqual({ num: '3', page: '12' })
    expect(l.get('req:S1-end')?.page).toBe('15')
    expect(l.get('fig:a')).toEqual({ num: '2.1', page: '7' })
    expect(l.get('sec:intro')?.num).toBe('1')
  })
})
