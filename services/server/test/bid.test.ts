/**
 * A bid (标书): three volumes sharing one set of data, a first list of what the tender asks for,
 * the check before it goes out, and a library of scans with the dates they expire. Typesetting
 * each volume needs INKTRACE_TEXLIVE_BIN.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { createApp } from '../src/app'
import { MemoryStore } from '../src/store/memory'
import { extractRequirements, rowsOf } from '../src/tender'
import { isTenderName, pricesFrom, scoresFrom, volumeFor } from '../src/bidimport'
import { auxLabels, plainTableSpecs, TexToolchain } from '../src/tex'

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

describe('a tender as pandoc gives it from Word', () => {
  it('reads list items on the line after \\item, merged cells, and the scoring table only to its end', () => {
    const latex = String.raw`\begin{enumerate}
\setcounter{enumi}{2}
\item
  投标供应商资格要求：
\end{enumerate}

\begin{enumerate}
\def\labelenumi{\arabic{enumi}.}
\item
  投标人须具有独立承担民事责任的能力；
\item
  不接受联合体投标。
\end{enumerate}

\begin{enumerate}
\def\labelenumi{\arabic{enumi})}
\item
  投标文件组成
\end{enumerate}

\begin{enumerate}
\def\labelenumi{\arabic{enumi})}
\item
  投标函
\item
  偏离表
\end{enumerate}

{\def\LTcaptype{none} % do not increment counter
\begin{longtable}[]{@{}
  >{\raggedright\arraybackslash}p{(\linewidth - 6\tabcolsep) * \real{0.2}}
  >{\raggedright\arraybackslash}p{(\linewidth - 6\tabcolsep) * \real{0.5}}
  >{\raggedright\arraybackslash}p{(\linewidth - 6\tabcolsep) * \real{0.1}}@{}}
\toprule\noalign{}
\endhead
评分内容 & 评分内容说明 & 分值 \\
综合实力 & 根据投标人企业规模及品牌知名度由评标专家横向比较后酌情打分 & 3 \\
\multirow{2}{=}{\raggedright\arraybackslash 售后服务} & 根据投标人提供的服务团队响应时间横向比较打分，满分2分 & 2 \\
& 根据投标人承诺的原厂免费保修期进行打分，每增加1年加1分 & \begin{minipage}[t]{\linewidth}\raggedright
1\strut
\end{minipage} \\
\multicolumn{2}{@{}>{\raggedright\arraybackslash}p{(\linewidth - 6\tabcolsep) * \real{0.7} + 2\tabcolsep}}{%
合计} & 6 \\
\end{longtable}
}

{\def\LTcaptype{none} % do not increment counter
\begin{longtable}[]{@{}lll@{}}
序号 & 指标 & 要求 \\
1 & 接口 & 具备至少4个SDI输入端口和2个IP端口，并提供满足实施需求的线缆 \\
2 & 电源 & 具备双电源冗余备份，电源采用 AC90-250V，请说明最大功耗 \\
\end{longtable}
}`
    const items = extractRequirements(rowsOf(latex, 'latex'))
    const of = (k: string) => items.filter((x) => x.kind === k)
    expect(of('qualification').map((x) => x.text)).toEqual(['投标人须具有独立承担民事责任的能力；', '不接受联合体投标。'])
    expect(of('component').map((x) => x.title)).toEqual(['投标函', '偏离表'])
    // the technical table's row numbers are not points
    expect(of('score').map((x) => [x.title, x.points])).toEqual([
      ['综合实力', 3],
      ['售后服务', 2],
      ['售后服务', 1],
    ])
  })
})

describe('importing a bid that already exists', () => {
  it('makes one bid of its volumes and the tender: the data, the prices, the requirements and where each is answered; the check finds its mistakes', async () => {
    const tender = [
      '项目名称：会议系统升级',
      '招标项目编号：XG-2025-0107',
      '采购人：某研究院（盖章）',
      '采购代理机构：某招标代理有限公司（盖章）',
      '投标截止时间：2025年6月20日 下午14:30',
      '投标文件组成：',
      '1、投标函',
      '2、开标一览表',
      '3、偏离表',
      '技术要求',
      '▲支持不少于 20 路视频同时接入，画面延时不超过 200 毫秒',
      '▲提供不少于三年的原厂免费保修服务和备件更换服务',
      // the same term asked of two devices
      '▲支持设备掉电重启后参数配置不丢失',
      '▲支持设备掉电重启后参数配置不丢失',
    ].join('\n')
    const head = '\\documentclass{ctexart}\n\\begin{document}\n'
    const price = [
      head + '\\textbf{某研究院}\n',
      '\\textbf{项目编号：XG-2025-0107}\n',
      '\\textbf{报价文件}\n',
      '投标单位：\\ul{某科技有限公司}（盖章）\n',
      '2025年6月18日\n',
      '目录\n',
      '\\hyperref[a]{一、 开标一览表 2}\n',
      '\\hyperref[b]{二、 投标函 3}\n',
      '\\section{开标一览表}\n',
      '\\begin{longtable}[]{@{}llllll@{}}',
      '序号 & 产品名称 & 单位 & 含税单价的最高限价 & 含税单价 & 小计 \\\\',
      '1 & 会议服务器 & 台 & 140000 & ￥150,000.00 & ￥150,000.00 \\\\',
      '2 & 录播系统 & 套 & 110000 & ￥50,000.00 & ￥50,000.00 \\\\',
      '\\multicolumn{5}{@{}l}{含税合计} & ￥200,000.00 \\\\',
      '\\end{longtable}\n',
      '\\section{投标函}\n',
      '投标总价：人民币贰拾万零伍佰元整（￥200,000.00）。\n',
      '地址： \\ul{示例市示例路 1 号} 电话： \\ul{010-12345678}\n',
      '日期： \\ul{2025年6月18日}\n',
      '\\end{document}\n',
    ].join('\n')
    const tech = [
      // copied from the qualification volume: the cover was not changed
      head + '\\textbf{资格响应文件}\n',
      '投标单位：\\ul{某科技有限公司}（盖章）\n',
      '\\section{偏离表}\n',
      '\\begin{longtable}[]{@{}llll@{}}',
      '序号 & 采购要求 & 投标响应 & 偏离 \\\\',
      '1 & ▲支持不少于 20 路视频同时接入，画面延时不超过 200 毫秒 & 支持 32 路，延时 120 毫秒 & 正偏离 \\\\',
      '2 & ▲提供不少于三年的原厂免费保修服务和备件更换服务 & 提供两年保修 & 负偏离 \\\\',
      '\\end{longtable}\n',
      '\\section{投标函}\n',
      '\\section{评分索引表}\n',
      '\\begin{longtable}[]{@{}lll@{}}',
      '评分内容 & 分值 & 对应页码 \\\\',
      '综合实力 & 3 & P12 \\\\',
      '售后服务 & 2 & 15-16 \\\\',
      '\\end{longtable}\n',
      // a point-by-point answer written in the term's own cell
      '\\section{技术要求点对点应答}\n',
      '\\begin{longtable}[]{@{}lll@{}}',
      '序号 & 标记 & 要求 \\\\',
      '1 & ▲ & 支持设备掉电重启后参数配置不丢失\n\n\\textbf{\\ul{应答：完全满足。掉电重启后参数不丢失，可导入导出配置。}} \\\\',
      '2 & ▲ & 支持设备掉电重启后参数配置不丢失\n\n\\textbf{应答：正偏离。另支持配置自动备份。} \\\\',
      '\\end{longtable}\n',
      // past work: another project's number is not a mistake
      '\\section{投标人业绩表}\n',
      '某研究院会议系统项目（XG-2023-0042），2023年完成，合同金额 500万元。\n',
      '服务团队：【待确认：驻场工程师人数】\n',
      '\\end{document}\n',
    ].join('\n')
    const { project, document } = await api('/v1/projects/import-bid', { title: '导入测试' })
    const docId = document.id
    const up = (name: string, text: string, as?: string) => api(`/v1/docs/${docId}/bid/import?filename=${encodeURIComponent(name)}${as ? '&as=' + as : ''}`, strToU8(text), 'application/octet-stream')
    expect((await up('XG-2025-0107招标文件.txt', tender)).tender).toBe('tender/XG-2025-0107招标文件.txt')
    expect((await up('XG-2025-0107报价文件.tex', price)).volume).toEqual({ file: 'price.tex', title: '报价文件' })
    expect((await up('资信技术文件（定稿）.tex', tech, 'volume')).volume).toEqual({ file: 'technical.tex', title: '资信技术文件' })
    const done = await api(`/v1/docs/${docId}/bid/finish`, {})
    expect(done.filled).toEqual(expect.arrayContaining(['项目名称', '项目编号', '采购人', '采购代理机构', '投标人', '投标日期', '投标截止时间', '地址', '电话']))
    expect(done.prices).toBe(2)
    expect(done.answers).toBe(4)
    const { bid } = await api(`/v1/docs/${docId}/bid`)
    expect(bid.info).toMatchObject({ project: '会议系统升级', number: 'XG-2025-0107', buyer: '某研究院', bidder: '某科技有限公司', date: '2025-06-18', deadline: '2025-06-20 14:30', phone: '010-12345678', lang: 'zh' })
    expect(bid.volumes.map((v: any) => [v.file, v.title])).toEqual([
      ['price.tex', '报价文件'],
      ['technical.tex', '资信技术文件'],
    ])
    expect(bid.prices.items.map((x: any) => [x.name, x.limit, x.price])).toEqual([
      ['会议服务器', 140000, 150000],
      ['录播系统', 110000, 50000],
    ])
    expect(bid.reqs.items.filter((x: any) => x.kind === 'mandatory').map((x: any) => [x.id, x.response, x.deviation])).toEqual([
      ['T1', '支持 32 路，延时 120 毫秒', 'positive'],
      ['T2', '提供两年保修', 'negative'],
      ['T3', '掉电重启后参数不丢失，可导入导出配置。', 'none'],
      ['T4', '另支持配置自动备份。', 'positive'],
    ])
    // the parts under their headings, the terms in the deviation table
    expect(Object.keys(bid.anchors).sort()).toEqual(['C1', 'C2', 'C3', 'T1', 'T2', 'T3', 'T4'])
    // two rows for the two devices, one each
    expect(bid.anchors.T3[0].line).not.toBe(bid.anchors.T4[0].line)
    // the volumes: the fields read in, the typed table of contents made LaTeX's own
    const { files, main } = await api(`/v1/docs/${docId}/files?content=1`)
    // the first volume is the main file
    expect(files.find((f: any) => f.id === main).path).toBe('price.tex')
    const priceTex = files.find((f: any) => f.path === 'price.tex').text as string
    expect(priceTex).toContain('\\input{bid/fields}\n\\begin{document}')
    expect(priceTex).toContain('\\tableofcontents')
    expect(priceTex).not.toContain('hyperref[a]')

    const { findings } = await api(`/v1/docs/${docId}/bid/check`, {})
    const errors = texts(findings, 'error')
    const warns = texts(findings, 'warn')
    if (process.env.SHOW) console.log(JSON.stringify({ errors, warns }, null, 1))
    expect(errors).toEqual(
      expect.arrayContaining([
        'technical.tex 的开头写的是“资格响应文件”，这一卷是“资信技术文件”',
        '▲ 条款 T2 是负偏离：不满足 ▲ 条款，投标无效',
        '“会议服务器”的单价 ￥150,000.00 超过最高限价 ￥140,000.00：投标无效',
        expect.stringMatching(/^price\.tex 第 \d+ 行的大写“贰拾万零伍佰元整”是 ￥200,500\.00，同一行的小写是 ￥200,000\.00$/),
      ]),
    )
    expect(warns).toEqual(
      expect.arrayContaining([
        'price.tex 里“投标函”排在“开标一览表”后面，招标文件要求的顺序是它在前',
        'technical.tex 的评分索引表有 2 个手打的页码，前面增删内容后容易对不上：在应答的地方标出 \\Req，换成 \\BidScoreIndex，页码就会自动算',
        expect.stringMatching(/^technical\.tex 第 \d+ 行还有待补的内容：【待确认：驻场工程师人数】$/),
      ]),
    )
    expect(errors.join('\n')).not.toContain('XG-2023-0042')
    expect(warns.join('\n')).not.toContain('500万元')
    expect(project.id).toBeTruthy()
  })
})

describe('reading an existing bid', () => {
  it('names its volumes by their files, and tells the tender from them', () => {
    expect(volumeFor('XG-2025-0107资信技术文件（定稿）.docx', [])).toEqual({ file: 'technical.tex', title: '资信技术文件' })
    expect(volumeFor('报价文件.doc', ['price.tex'])).toEqual({ file: 'price2.tex', title: '报价文件' })
    expect(volumeFor('附件.tex', [])).toEqual({ file: 'volume.tex', title: '附件' })
    expect(['某项目公开招标采购文件定稿.docx', '磋商文件.pdf', '资格响应文件.doc', '投标文件（报价）.docx'].map(isTenderName)).toEqual([true, true, false, false])
  })
  it('reads its own scores and 得分依据 from the scoring index it has, a table Word split in two', () => {
    const latex = String.raw`\begin{longtable}[]{@{}llllll@{}}
评分内容 & 评分内容说明 & 分值 & 自评分 & 得分依据 & 对应页码 \\
综合实力 & 根据投标人企业规模及品牌知名度横向比较打分 & 3 & 3 & 详见公司简介 & P7 \\
\end{longtable}
\begin{longtable}[]{@{}llllll@{}}
售后服务 & 根据投标人服务团队响应时间横向比较打分 & 2 & 1 & 详见售后方案 & P20-23 \\
售后服务 & 根据投标人承诺的原厂免费保修期进行打分 & 2 & 2 & 详见保修承诺 & P24 \\
\end{longtable}`
    const item = (id: string, title: string, text: string, points: number) => ({ id, kind: 'score' as const, section: '', title, text, points, self: 0, basis: '', response: '', deviation: '' as const, status: '' as const, note: '' })
    const items = [item('S1', '综合实力', '根据投标人企业规模及品牌知名度横向比较打分，满分3分', 3), item('S2', '售后服务', '根据投标人承诺的原厂免费保修期进行打分', 2), item('S3', '售后服务', '根据投标人服务团队响应时间横向比较打分', 2)]
    expect(scoresFrom(rowsOf(latex, 'latex'), items).map((x) => [x.id, x.self, x.basis])).toEqual([
      ['S1', 3, '详见公司简介'],
      ['S2', 2, '详见保修承诺'],
      ['S3', 1, '详见售后方案'],
    ])
  })
  it('reads the 开标一览表 and the parts of the 报价明细表, merged cells and all', () => {
    const latex = String.raw`单位：人民币元；税率：13\%
\begin{longtable}[]{@{}lllllll@{}}
序号 & 产品名称 & 权重系数 & 单位 & 含税单价的最高限价 & 品牌型号 & 含税单价 \\
1 & 会议服务器 & 1.2 & 台 & 140000 & \begin{minipage}[t]{\linewidth}\centering
Acme\\
MS-2\strut
\end{minipage} & ￥110,000.00 \\
2 & 录播系统 & 1.2 & 套 & 120000 & Acme RB-9 & ￥60,900.00 \\
\end{longtable}
\begin{longtable}[]{@{}llllll@{}}
产品名称 & 组件 & 数量 & 单位 & 投标品牌型号 & 含税单价 \\
\multirow{2}{=}{\centering\arraybackslash 会议服务器（1台）} & 机箱 & 1 & 台 & Acme MS-2 & ￥70,000.00 \\
& 授权（视频） & 1 & 个 & Acme MS-2-V & ￥40,000.00 \\
\multicolumn{5}{@{}l}{单台会议服务器含税合计：} & ￥110,000.00 \\
录播系统（1套） & 主机 & 1 & 台 & Acme RB-9 & ￥60,900.00 \\
\end{longtable}`
    const p = pricesFrom(rowsOf(latex, 'latex'))!
    expect(p.tax_rate).toBe(13)
    expect(p.items.map((x) => [x.name, x.weight, x.limit, x.brand, x.price])).toEqual([
      ['会议服务器', 1.2, 140000, 'Acme MS-2', 110000],
      ['录播系统', 1.2, 120000, 'Acme RB-9', 60900],
    ])
    expect(p.items[0].parts.map((x) => [x.name, x.price])).toEqual([
      ['机箱', 70000],
      ['授权（视频）', 40000],
    ])
    expect(p.items[1].parts.map((x) => [x.name, x.price])).toEqual([['主机', 60900]])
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

describe('Word import', () => {
  it('leaves out a Windows metafile it cannot convert, so the document still compiles', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'inktrace-emf-'))
    const out = path.join(dir, 'out')
    mkdirSync(path.join(out, 'figures/media'), { recursive: true })
    writeFileSync(path.join(out, 'figures/media/image1.emf'), 'not a picture')
    writeFileSync(path.join(out, 'main.tex'), 'a\n\\includegraphics[width=1in,height=2in]{figures/media/image1.emf}\nb\n')
    const tex = new TexToolchain({ dataDir: dir, assetsDir: path.join(__dirname, '../assets'), soffice: null, sandbox: 'none', log: () => {} } as any)
    await (tex as any).windowsPictures(dir, out, true)
    expect(readFileSync(path.join(out, 'main.tex'), 'utf8')).toBe('a\n\\fbox{图片 \\detokenize{image1.emf}：这种格式（Windows 图元文件）转换不了}\nb\n')
    expect(existsSync(path.join(out, 'figures/media/image1.emf'))).toBe(false)
  })
})

describe('Word export', () => {
  it('keeps underlined Chinese text (underlines as Word files come in: CJKunderline)', async () => {
    // pandoc where it is installed (the toolchain runs tools with a short PATH)
    const pandoc = (() => {
      try {
        return require('node:child_process').execFileSync('sh', ['-c', 'command -v pandoc']).toString().trim()
      } catch {
        return ''
      }
    })()
    if (!pandoc) return
    const dir = mkdtempSync(path.join(tmpdir(), 'inktrace-ul-'))
    const tex = new TexToolchain({ dataDir: dir, assetsDir: path.join(__dirname, '../assets'), pandoc, sandbox: 'none', log: () => {} } as any)
    const snap = { main: 'main.tex', compiler: 'xelatex' as const, blobs: [], texts: [{ path: 'main.tex', text: '\\documentclass{ctexart}\n\\newcommand{\\ul}[1]{\\CJKunderline{#1}}\n\\begin{document}\n投标单位：\\ul{某科技有限公司}（盖章）\n\n\\textbf{\\ul{应答：完全满足。最大功耗24W。}}\n\\end{document}\n' }] }
    const out = await tex.latexToDocx('ul', snap, null as any, null)
    const { unzipSync, strFromU8 } = await import('fflate')
    const xml = strFromU8(unzipSync(new Uint8Array(readFileSync(out)))['word/document.xml'])
    const text = [...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/g)].map((m) => m[1]).join('')
    expect(text).toContain('某科技有限公司')
    expect(text).toContain('应答：完全满足。最大功耗24W。')
  })
  it('gives pandoc table columns it keeps numbers in (as Word files come into LaTeX)', () => {
    const tex = String.raw`\begin{longtable}[]{@{}
  >{\centering\arraybackslash}p{(\linewidth - 4\tabcolsep) * \real{0.3}}
  >{\raggedright\arraybackslash}p{(\linewidth - 4\tabcolsep) * \real{0.7}}@{}}
1 & 28000 \\
\multicolumn{2}{@{}>{\centering\arraybackslash}p{(\linewidth - 4\tabcolsep) * \real{1} + 2\tabcolsep}}{%
合计 ￥250,900.00} \\
\end{longtable}`
    expect(plainTableSpecs(tex)).toBe(String.raw`\begin{longtable}[]{@{}
  p{(\linewidth - 4\tabcolsep) * \real{0.3}}
  p{(\linewidth - 4\tabcolsep) * \real{0.7}}@{}}
1 & 28000 \\
\multicolumn{2}{c}{%
合计 ￥250,900.00} \\
\end{longtable}`)
  })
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
