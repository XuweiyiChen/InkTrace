/**
 * The agent keeps notes on a paper between requests (the person sees, edits and restores them),
 * finds earlier messages with its history tool, sees every file in the paper, and reads the ones
 * that are not text through the server: Word as LaTeX, PDF as its text. People attach files from
 * the chat box. The Word and PDF part needs pandoc (INKTRACE_PANDOC), and pdftotext for the PDF.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { runEdit } from '../src/agent'
import { httpApi, yjsRuntime } from '../src/worker'

const WORKER = 'notes-worker'
const PANDOC = process.env.INKTRACE_PANDOC
const PDF = existsSync('/usr/bin/pdftotext')
const SRC: ModelSource = { id: 'fake', kind: 'agent', name: 'Fake', vendor: 'Test Inc.', available: true, detail: 'test', models: [{ id: '', name: '' }], efforts: [''] }
const prompts: string[] = []
const answers: Array<(prompt: string) => unknown> = []
const models: ModelSources = {
  list: async () => [SRC],
  resolve: async () => ({ source: SRC, model: '' }),
  complete: async (_src, req) => {
    prompts.push(req.prompt)
    return { data: await answers.shift()!(req.prompt), ms: 1 }
  },
}
const answer = (x: Record<string, unknown>) => ({ reply: '', edits: [], files: [], decisions: [], remember: [], notes: '', actions: [], ...x })
const act = (tool: string, x: Record<string, unknown> = {}) => ({ tool, path: '', text: '', from: 0, to: 0, page: 0, ...x })
const MAIN = '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n'

let app: ReturnType<typeof createApp>
let base = ''
let token = ''
async function api(p: string, body?: unknown) {
  const raw = body instanceof Uint8Array
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'en', ...(raw ? {} : { 'content-type': 'application/json' }), authorization: 'Bearer ' + token },
    body: body === undefined ? undefined : raw ? (body as any) : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw Object.assign(new Error(`${p}: ${r.status} ${j.error}`), { status: r.status })
  return j
}
async function work() {
  const task = (await httpApi(base, WORKER).claim())!
  return runEdit(httpApi(base, WORKER), yjsRuntime(base.replace('http', 'ws') + '/v1/rooms'), task, { stepMs: 0, models })
}
const newPaper = async () => (await api('/v1/projects/import?filename=paper.zip', zipSync({ 'paper/main.tex': strToU8(MAIN) }))).document.id as string

/** a one-page PDF with a line of text */
function tinyPdf(text: string) {
  const stream = `BT /F1 12 Tf 20 50 Td (${text}) Tj ET`
  const objs = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 100]/Resources<</Font<</F1 4 0 R>>>>/Contents 5 0 R>>',
    '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
  ]
  let out = '%PDF-1.4\n'
  const at: number[] = []
  objs.forEach((o, i) => {
    at.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<</Size ${objs.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF\n`
  return strToU8(out)
}

beforeAll(async () => {
  app = createApp(new MemoryStore(), {
    secret: 'notes',
    workerToken: WORKER,
    dataDir: mkdtempSync(path.join(tmpdir(), 'inktrace-notes-')),
    assetsDir: path.join(__dirname, '../../server/assets'),
    ...(PANDOC ? { pandoc: PANDOC } : {}),
    devLogin: true,
    models,
    log: () => {},
  })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  token = (await api('/v1/dev/login', { name: 'Writer' })).token
})
afterAll(async () => {
  await app?.close()
})

describe('notes and the earlier conversation', () => {
  let docId = ''
  const chat = (text: string) => api(`/v1/docs/${docId}/chat`, { text, mode: 'review' })
  const notes = () => `/v1/docs/${docId}/notes`

  it('keeps notes between requests; the person sees, edits and restores them', async () => {
    docId = await newPaper()
    answers.push((p) => {
      expect(p).toContain('Your notes on this paper (yours, kept between requests; only Writer and you see them):\n(none yet)')
      return answer({ reply: 'Noted.', notes: 'Page limit: 10 pages.\nDo not touch the abstract.' })
    })
    await chat('The limit is 10 pages, and leave the abstract alone.')
    expect((await work()).report).toMatchObject({ notes: 1 })
    expect((await api(notes())).notes).toMatchObject({ rev: 1, by: 'agent', text: 'Page limit: 10 pages.\nDo not touch the abstract.' })

    // the next request sees them; "" leaves them as they are
    answers.push((p) => {
      expect(p).toContain('only Writer and you see them):\nPage limit: 10 pages.\nDo not touch the abstract.')
      return answer({ reply: 'OK.' })
    })
    await chat('Thanks.')
    expect((await work()).report.notes).toBeUndefined()

    // the person edits them; an edit based on an older version is refused; an old version comes back as a new one
    let n = await api(notes(), { base_rev: 1, text: 'Page limit: 12 pages.' })
    expect(n.notes).toMatchObject({ rev: 2, by: 'person', text: 'Page limit: 12 pages.' })
    expect(n.versions.map((v: any) => v.rev)).toEqual([2, 1])
    await expect(api(notes(), { base_rev: 1, text: 'stale' })).rejects.toMatchObject({ status: 409 })
    n = await api(notes(), { base_rev: 2, text: n.versions[1].text })
    expect(n.notes).toMatchObject({ rev: 3, by: 'person', text: 'Page limit: 10 pages.\nDo not touch the abstract.' })

    // changed by the person while the agent works: theirs stay
    answers.push(async () => {
      await api(notes(), { base_rev: 3, text: 'Mine now.' })
      return answer({ reply: 'Done.', notes: 'The agent wrote this.' })
    })
    await chat('Anything else?')
    expect((await work()).report.notes).toBeUndefined()
    expect((await api(notes())).notes).toMatchObject({ rev: 4, by: 'person', text: 'Mine now.' })
  })

  it('shows the conversation numbered, and finds earlier messages with the history tool', async () => {
    answers.push((p) => {
      expect(p).toMatch(/#1 Writer \([^)]*\): The limit is 10 pages, and leave the abstract alone\./)
      return answer({ reply: 'Looking back.', actions: [act('history', { text: 'abstract ALONE' }), act('history', { from: 1, to: 2 })] })
    })
    answers.push((p) => {
      expect(p).toContain('history "abstract ALONE": 1 message(s):\n#1 Writer')
      expect(p).toMatch(/history #1–#2 of \d+:\n#1 Writer [^\n]*\n#2 You \(the agent\): Noted\./)
      return answer({ reply: 'You said to leave the abstract alone.' })
    })
    await chat('What did I say about the abstract?')
    const r = await work()
    expect((r.report.steps as any[])[0].did).toEqual([{ tool: 'history', text: 'abstract ALONE' }, { tool: 'history', from: 1, to: 2 }])
  })
})

describe.skipIf(!PANDOC)('files that are not text', () => {
  it('lists every file, and reads a Word file attached from the chat box (and a PDF) through the server', async () => {
    const docId = await newPaper()
    const dir = mkdtempSync(path.join(tmpdir(), 'inktrace-docx-'))
    execFileSync(PANDOC!, ['-f', 'markdown', '-t', 'docx', '-o', path.join(dir, 'template.docx')], { input: '# Service contract\n\nThe fee is 3 percent of the price.\n' })
    await api(`/v1/docs/${docId}/files?path=template.docx`, new Uint8Array(readFileSync(path.join(dir, 'template.docx'))))
    await api(`/v1/docs/${docId}/files?path=fig.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]))
    if (PDF) await api(`/v1/docs/${docId}/files?path=review.pdf`, tinyPdf('Reviewer 2 wants 10 pages.'))

    answers.push((p) => {
      expect(p).toContain('With this request they put these files in the project: template.docx. Read the ones the request is about.')
      expect(p).toContain('Other files, not text (not shown; read them when the request needs them):')
      expect(p).toMatch(/- template\.docx \(Word document, \d+ KB; read shows it as LaTeX\)/)
      expect(p).toContain('- fig.png (image, 1 KB)')
      return answer({ reply: 'Reading the template.', actions: [act('read', { path: 'template.docx', from: 1, to: 50 }), act('read', { path: 'fig.png' }), act('search', { text: 'FEE IS' }), ...(PDF ? [act('read', { path: 'review.pdf' })] : [])] })
    })
    answers.push((p) => {
      expect(p).toMatch(/read template\.docx \(a Word document, shown as LaTeX; read-only\), lines 1–\d+ of \d+:/)
      expect(p).toContain('The fee is 3 percent of the price.')
      expect(p).toContain('read fig.png: image, 1 KB; it cannot be read as text')
      expect(p).toMatch(/search "FEE IS":\ntemplate\.docx:\d+: The fee is 3 percent/)
      if (PDF) expect(p).toMatch(/read review\.pdf \(a PDF, as its text; read-only\)[\s\S]*Reviewer 2 wants 10 pages\./)
      return answer({
        reply: 'Merged the template.',
        edits: [{ path: 'main.tex', find: 'Hello.', replace: 'Hello.\n\n\\section{Service contract}\nThe fee is 3 percent of the price.', why: 'merge' }],
        notes: 'template.docx: the service contract template, merged into main.tex.',
      })
    })
    // a path not in the project is not attached
    await api(`/v1/docs/${docId}/chat`, { text: 'Merge the template into main.tex', mode: 'review', attachments: ['template.docx', 'missing.docx'] })
    const r = await work()
    expect(r.report).toMatchObject({ notes: 1 })
    const mine = ((await api(`/v1/docs/${docId}/chat`)).messages as any[]).find((m) => m.role === 'user')
    expect(mine.data).toEqual({ attachments: ['template.docx'] })
    expect(((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).filter((x) => x.status === 'pending').length).toBeGreaterThan(0)
    // the Word file is still a Word file: read-only for the agent
    expect(((await api(`/v1/docs/${docId}/files`)).files as any[]).find((f) => f.path === 'template.docx')).toMatchObject({ kind: 'blob' })
  }, 60_000)
})
