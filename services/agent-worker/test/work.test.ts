/**
 * The agent works in a copy of the paper: Claude Code (here a stand-in that
 * behaves like it: same command line, same stream of events, a real MCP
 * client) edits the files with its own tools, uses InkTrace's tools through
 * the MCP server, goes on in its conversation from one request to the next,
 * and its changes become proposals. A model with a person's key does the same
 * with the worker's file tools. TeX is used where INKTRACE_TEXLIVE_BIN is set.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import type { ModelSource, ModelSources } from '@inktrace/models'
import { createApp } from '../../server/src/app'
import { MemoryStore } from '../../server/src/store/memory'
import { workspaceBrief } from '../../server/src/agent-brief'
import { runTask } from '../src/loop'
import { fileTool, shorten } from '../src/apiagent'
import { programArgs } from '../src/programs'
import { openWorkspace, workChanges } from '../src/workspace'
import { runWork } from '../src/work'
import { httpApi, yjsRuntime, type WorkerTask } from '../src/worker'

const WORKER = 'work-worker'
const texBin = process.env.INKTRACE_TEXLIVE_BIN
const tmp = mkdtempSync(path.join(tmpdir(), 'inktrace-work-'))
const PLANS = path.join(tmp, 'plans')
const WORK = path.join(tmp, 'copies')
mkdirSync(PLANS)

/**
 * A stand-in for Claude Code: the same command line and stream of events. It reads
 * what to do from the next plan file, talks to the MCP server it was given like
 * Claude Code does, and writes down how it was run and what the tools said.
 */
const FAKE = path.join(tmp, 'fake-claude.mjs')
writeFileSync(
  FAKE,
  `#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const dir = ${JSON.stringify(PLANS)}
const argv = process.argv.slice(2)
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : null }
const counter = dir + '/count'
const n = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) + 1 : 1
writeFileSync(counter, String(n))
const plan = JSON.parse(readFileSync(dir + '/plan-' + n + '.json', 'utf8'))
const prompt = readFileSync(0, 'utf8')
const record = { n, argv, prompt, cwd: process.cwd(), tools: [], results: [] }
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const resume = opt('--resume')
if (resume && plan.lose) { process.stderr.write('No conversation found with session ID: ' + resume + '\\n'); appendFileSync(dir + '/runs.jsonl', JSON.stringify(record) + '\\n'); process.exit(1) }
const session = resume ?? opt('--session-id')
out({ type: 'system', subtype: 'init', session_id: session, tools: ['Read', 'Edit'] })
const cfg = JSON.parse(readFileSync(opt('--mcp-config'), 'utf8')).mcpServers.inktrace
const mcp = spawn(cfg.command, cfg.args, { env: { ...process.env, ...cfg.env }, stdio: ['pipe', 'pipe', 'inherit'] })
const waiting = new Map()
createInterface({ input: mcp.stdout }).on('line', (l) => { const m = JSON.parse(l); waiting.get(m.id)?.(m); waiting.delete(m.id) })
let id = 0
const rpc = (method, params) => new Promise((ok) => { const k = ++id; waiting.set(k, ok); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: k, method, params }) + '\\n') })
await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } })
mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\\n')
record.tools = (await rpc('tools/list', {})).result.tools.map((t) => t.name)
for (const a of plan.steps) {
  if (a.edit) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: process.cwd() + '/' + a.edit.path } }] } })
    const f = process.cwd() + '/' + a.edit.path
    writeFileSync(f, readFileSync(f, 'utf8').replace(a.edit.find, a.edit.replace))
  } else if (a.write) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: process.cwd() + '/' + a.write.path } }] } })
    writeFileSync(process.cwd() + '/' + a.write.path, a.write.content)
  } else if (a.tool) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__inktrace__' + a.tool.name, input: a.tool.args ?? {} }] } })
    const r = await rpc('tools/call', { name: a.tool.name, arguments: a.tool.args ?? {} })
    const text = r.result.content.map((c) => c.text).join('')
    record.results.push({ name: a.tool.name, text })
    // decide: on the proposals the last list named
    if (a.tool.name === 'proposals') record.last = [...text.matchAll(/^(q\\S+) · pending/gm)].map((m) => m[1])
  } else if (a.decideLast) {
    const ids = record.last ?? []
    const r = await rpc('tools/call', { name: 'decide', arguments: { items: [{ ids, action: 'reject', comment: a.decideLast }], text: 'withdraw' } })
    record.results.push({ name: 'decide', text: r.result.content.map((c) => c.text).join('') })
  } else if (a.sleep) await new Promise((r) => setTimeout(r, a.sleep))
}
mcp.stdin.end()
appendFileSync(dir + '/runs.jsonl', JSON.stringify(record) + '\\n')
out({ type: 'result', subtype: 'success', is_error: false, result: plan.reply, session_id: session, total_cost_usd: 0.01 })
`,
)
chmodSync(FAKE, 0o755)

let planNo = 0
/** what the stand-in does on its next run */
const plan = (steps: unknown[], reply: string, extra: Record<string, unknown> = {}) => writeFileSync(path.join(PLANS, `plan-${++planNo}.json`), JSON.stringify({ steps, reply, ...extra }))
const runs = () => readFileSync(path.join(PLANS, 'runs.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))

const CC: ModelSource = { id: 'claude-code', kind: 'agent', name: 'Claude Code', vendor: 'Anthropic', available: true, detail: 'test', models: [{ id: '', name: '' }], efforts: [''] }
const models: ModelSources = {
  list: async () => [CC],
  resolve: async () => ({ source: CC, model: '' }),
  complete: async () => {
    throw new Error('not asked this way')
  },
  program: (id) => (id === 'claude-code' ? { bin: FAKE, env: { ...process.env } } : null),
}

const MAIN = '\\documentclass{article}\n\\begin{document}\nWe study hands -- and objects -- together.\n\nA second paragraph stays.\n\\end{document}\n'

let app: ReturnType<typeof createApp>
let base = ''
let token = ''
beforeAll(async () => {
  // the MCP server, from source
  globalThis.__inktraceMcp = { command: path.join(__dirname, '../../../node_modules/.bin/tsx'), args: [path.join(__dirname, '../src/mcp-main.ts')] }
  app = createApp(new MemoryStore(), { secret: 'work', workerToken: WORKER, dataDir: path.join(tmp, 'data'), assetsDir: path.join(__dirname, '../../server/assets'), devLogin: true, models, ...(texBin ? { texBin } : {}), log: () => {} })
  await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  token = (await api('/v1/dev/login', { name: 'Writer' })).token
})
afterAll(async () => {
  globalThis.__inktraceMcp = undefined
  await app?.close()
})
async function api(p: string, body?: unknown) {
  const raw = body instanceof Uint8Array
  const r = await fetch(base + p, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'accept-language': 'en', ...(raw ? {} : { 'content-type': 'application/json' }), authorization: 'Bearer ' + token },
    body: body === undefined ? undefined : raw ? (body as any) : JSON.stringify(body),
  })
  const j = await r.json()
  if (!r.ok) throw new Error(`${p}: ${r.status} ${j.error}`)
  return j
}
const w = () => httpApi(base, WORKER)
const runtime = () => yjsRuntime(base.replace('http', 'ws') + '/v1/rooms')
const loop = (task: WorkerTask) => runTask({ api: w(), runtime: runtime(), models, stepMs: 0, log: () => {}, stopping: () => false, connection: { server: base, token: WORKER }, workRoot: WORK }, task)
const newPaper = async () => (await api('/v1/projects/import?filename=paper.zip', zipSync({ 'paper/main.tex': strToU8(MAIN) }))).document.id as string
const pending = async (docId: string) => ((await api(`/v1/docs/${docId}/proposals`)).proposals as any[]).filter((p) => p.status === 'pending')
const taskOf = async (docId: string, id: string) => ((await api(`/v1/docs/${docId}/tasks`)).tasks as any[]).find((t) => t.id === id)

describe('an agent in a copy of the paper', () => {
  let docId = ''
  it('edits the copy with its own tools, uses InkTrace\'s, and its changes become proposals', async () => {
    docId = await newPaper()
    plan(
      [
        { tool: { name: 'proposals' } },
        { edit: { path: 'main.tex', find: 'hands -- and objects -- together', replace: 'hands and objects together' } },
        { write: { path: 'notes-for-later.tex', content: '% a new file\n' } },
        ...(texBin ? [{ tool: { name: 'compile' } }, { tool: { name: 'page', args: { page: 1 } } }] : []),
        { tool: { name: 'notes', args: { text: 'Writer dislikes dashes.' } } },
        { tool: { name: 'history', args: { text: 'dashes' } } },
      ],
      'Removed the dashes in the first paragraph.',
    )
    await api(`/v1/docs/${docId}/chat`, { text: 'I hate dashes, remove them', mode: 'review' })
    const task = (await w().claim())!
    expect(task.workspace).toMatch(new RegExp(`^${docId}-[0-9a-f]{10}$`))
    // said while it works: comes with its next tool result
    await api(`/v1/docs/${docId}/chat`, { text: 'only in the first paragraph', task_id: task.id })
    await loop(task)
    const r = runs()[0]
    // how it was run: file tools only, InkTrace's through MCP, a new conversation
    expect(r.argv.join(' ')).toContain('--tools Read,Edit,Write,Glob,Grep')
    expect(r.argv).toContain('--session-id')
    expect(r.argv.join(' ')).toMatch(/--system-prompt You are the writing agent of InkTrace/)
    expect(realpathSync(r.cwd)).toBe(realpathSync(path.join(WORK, task.workspace!, 'paper')))
    expect(r.tools).toEqual(expect.arrayContaining(['compile', 'page', 'read', 'search', 'history', 'proposals', 'decide', 'notes', 'remember', 'figure']))
    expect(r.prompt).toContain('Request from Writer')
    expect(r.prompt).toContain('I hate dashes, remove them')
    expect(r.prompt).toContain('- main.tex (7 lines)')
    expect(r.results[0].text).toMatch(/^proposals: none/)
    expect(r.results[0].text).toContain('Message from Writer')
    expect(r.results[0].text).toContain('only in the first paragraph')
    if (texBin) {
      expect(r.results.find((x: any) => x.name === 'compile').text).toMatch(/^compile: ok, 1 page/)
      // a page's text needs pdftotext where the server looks for it
      if (existsSync('/usr/bin/pdftotext')) expect(r.results.find((x: any) => x.name === 'page').text).toContain('We study hands and objects together.')
    }
    expect(r.results.find((x: any) => x.name === 'notes').text).toBe('notes: saved (version 1)')
    const t = await taskOf(docId, task.id)
    expect(t.status).toBe('completed')
    expect(t.report).toMatchObject({ runner: 'claude-code', session: 'new', notes: 1, mode: 'review' })
    expect(t.report.steps.map((s: any) => s.did[0].tool)).toEqual(expect.arrayContaining(['proposals', 'edit', 'notes', 'history']))
    const ps = await pending(docId)
    expect(ps.length).toBe(2)
    for (const q of ps) expect([q.before.includes('--'), q.after.trim()]).toEqual([true, ''])
    // the new file is in the paper; the reply is in the chat
    expect(((await api(`/v1/docs/${docId}/files`)).files as any[]).map((f) => f.path)).toContain('notes-for-later.tex')
    const chat = (await api(`/v1/docs/${docId}/chat`)).messages as any[]
    expect(chat.at(-1).text).toBe('Removed the dashes in the first paragraph.')
  }, 60_000)

  it('goes on in the same conversation: sees what became of its proposals, and withdraws them when asked', async () => {
    plan([{ tool: { name: 'proposals' } }, { decideLast: 'they asked to take them back' }], 'Put the withdrawal of the two dash changes to you.')
    await api(`/v1/docs/${docId}/chat`, { text: 'no, take those back', mode: 'review' })
    const task = (await w().claim())!
    await loop(task)
    const [first, second] = runs()
    expect(second.argv).toContain('--resume')
    expect(second.argv[second.argv.indexOf('--resume') + 1]).toBe(first.argv[first.argv.indexOf('--session-id') + 1])
    expect(second.prompt).toMatch(/^A new request from Writer in this paper\./)
    expect(second.prompt).toContain('What became of your last request: [proposed 2 piece(s): 0 accepted, 0 rejected, 2 still pending]')
    expect(second.prompt).toContain('no, take those back')
    expect(second.prompt).not.toContain('Text files in your copy')
    expect(second.results[0].text).toMatch(/^2 proposal\(s\):\nq\S+ · pending · main\.tex:3 · "[^"]*--[^"]*" → ""/)
    expect(second.results[1].text).toContain('a card with 2 decision(s) is in the chat')
    const chat = (await api(`/v1/docs/${docId}/chat`)).messages as any[]
    expect(chat.some((m) => m.data?.plan?.status === 'waiting' && m.data.plan.items[0].action === 'reject')).toBe(true)
    expect((await taskOf(docId, task.id)).report).toMatchObject({ session: 'resumed', total: 0 })
  }, 60_000)

  it('starts a new conversation, told everything, when the old one is gone', async () => {
    plan([], '', { lose: true })
    plan([{ edit: { path: 'main.tex', find: 'A second paragraph stays.', replace: 'A second paragraph changes.' } }], 'Changed it.')
    await api(`/v1/docs/${docId}/chat`, { text: 'change the second paragraph', mode: 'review' })
    const task = (await w().claim())!
    await loop(task)
    const [, , lost, fresh] = runs()
    expect(lost.argv).toContain('--resume')
    expect(fresh.argv).toContain('--session-id')
    expect(fresh.prompt).toContain('Text files in your copy')
    expect(fresh.prompt).toContain('Conversation so far between Writer and you')
    expect((await taskOf(docId, task.id)).report).toMatchObject({ session: 'new', proposed: expect.any(Number) })
  }, 60_000)

  it('learns a skill the person approves, and uses it in later requests', async () => {
    plan([{ tool: { name: 'skill_propose', args: { name: 'dashes', description: 'removing dashes', body: '1. Only paired dashes in sentences.\n2. Keep ranges.' } } }], 'Proposed a skill for dashes.')
    await api(`/v1/docs/${docId}/chat`, { text: 'remember how to do dashes', mode: 'review' })
    await loop((await w().claim())!)
    expect(runs().at(-1).results[0].text).toContain('"dashes" waits for Writer to approve')
    let { skills } = await api('/v1/me/skills')
    expect(skills).toMatchObject([{ name: 'dashes', status: 'proposed' }])
    // not used until approved
    plan([{ tool: { name: 'skill', args: { name: 'dashes' } } }], 'ok')
    await api(`/v1/docs/${docId}/chat`, { text: 'again', mode: 'review' })
    await loop((await w().claim())!)
    expect(runs().at(-1).results[0].text).toBe('skill: no approved skill "dashes"')
    skills = (await api(`/v1/me/skills/${skills[0].id}`, { status: 'active' })).skills
    plan([{ tool: { name: 'skill', args: { name: 'DASHES' } } }], 'ok')
    await api(`/v1/docs/${docId}/chat`, { text: 'and again', mode: 'review' })
    await loop((await w().claim())!)
    const r = runs().at(-1)
    expect(r.prompt).toContain('Your skills, approved by Writer')
    expect(r.prompt).toContain('- dashes: removing dashes')
    expect(r.results[0].text).toBe('skill dashes (removing dashes):\n1. Only paired dashes in sentences.\n2. Keep ranges.')
    expect((await api('/v1/me/skills')).skills[0]).toMatchObject({ status: 'active', uses: 1 })
  }, 60_000)

  it('keeps to a selection, and writes at once in direct mode', async () => {
    const d = await newPaper()
    const files = (await api(`/v1/docs/${d}/files`)).files as any[]
    const main = files.find((f) => f.path === 'main.tex')
    const start = MAIN.indexOf('A second')
    plan(
      [
        { edit: { path: 'main.tex', find: 'hands -- and', replace: 'hands, and' } },
        { edit: { path: 'main.tex', find: 'A second paragraph stays.', replace: 'The second paragraph stays.' } },
      ],
      'Done.',
    )
    await api(`/v1/docs/${d}/chat`, { text: 'polish this', mode: 'direct', scope: { file_id: main.id, start, end: start + 25 } })
    await loop((await w().claim())!)
    const text = ((await api(`/v1/docs/${d}/files?content=1`)).files as any[]).find((f) => f.path === 'main.tex').text
    expect(text).toContain('The second paragraph stays.')
    expect(text).toContain('hands -- and')
  }, 60_000)
})

describe('a model with a person\'s key, in the copy', () => {
  it('edits with the worker\'s file tools and uses InkTrace\'s, turn by turn', async () => {
    const d = await newPaper()
    await api(`/v1/docs/${d}/chat`, { text: 'remove the dashes', mode: 'review' })
    const task = (await w().claim())!
    // a key's task, and a stand-in for the provider
    const keyTask = { ...task, params: { ...task.params, where: 'key', model: 'gpt-test', key_id: 'k1' } }
    const turns: any[] = []
    const answers = [
      { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":"main.tex"}' } }] },
      { tool_calls: [{ index: 0, id: 'c2', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'main.tex', old_text: 'hands -- and objects -- together', new_text: 'hands and objects together' }) } }, { index: 1, id: 'c3', function: { name: 'proposals', arguments: '{}' } }] },
      { content: 'Removed both dashes.' },
    ]
    const http = (async (url: string, init: any) => {
      turns.push(JSON.parse(init.body))
      const a = answers.shift()!
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: a }] })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch
    const api0 = w()
    const keyed = { ...api0, credential: async () => ({ provider: 'openai' as const, apiKey: 'sk-x', baseUrl: null }) }
    const r = await runWork(keyed, runtime(), keyTask, { stepMs: 0, models, http, connection: { server: base, token: WORKER }, workRoot: WORK }, 'api')
    expect(r.status).toBe('completed')
    expect(turns[0].tools.map((t: any) => t.function.name)).toEqual(expect.arrayContaining(['read_file', 'edit_file', 'list_files', 'compile', 'proposals', 'decide']))
    expect(turns[0].messages[0].content).toContain('You are the writing agent of InkTrace')
    expect(turns[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'c1' })
    expect(turns[1].messages.at(-1).content).toContain('We study hands -- and objects -- together.')
    expect(turns[2].messages.at(-1).content).toMatch(/^proposals: none/)
    expect((await pending(d)).length).toBe(2)
    expect(((await api(`/v1/docs/${d}/chat`)).messages as any[]).at(-1).text).toBe('Removed both dashes.')
  }, 60_000)
})

describe('a model that cannot use tools', () => {
  it('does the request the older way when its first turn with tools fails', async () => {
    const d = await newPaper()
    await api(`/v1/docs/${d}/chat`, { text: 'remove the dashes', mode: 'review' })
    const task = (await w().claim())!
    const keyTask = { ...task, params: { ...task.params, where: 'key', model: 'no-tools', key_id: 'k2' } }
    const bodies: any[] = []
    const http = (async (_url: string, init: any) => {
      const body = JSON.parse(init.body)
      bodies.push(body)
      if (body.tools) return new Response(JSON.stringify({ error: { message: 'No endpoints found that support tool use' } }), { status: 404, headers: { 'content-type': 'application/json' } })
      return new Response(JSON.stringify({ choices: [{ message: { content: 'x' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    const keyed = { ...w(), credential: async () => ({ provider: 'openai' as const, apiKey: 'sk-x', baseUrl: null }) }
    // the older way asks completeWithKey, which uses the global fetch: answer it through the models stand-in instead
    const r = await runWork(keyed, runtime(), keyTask, { stepMs: 0, models, http, connection: { server: base, token: WORKER }, workRoot: WORK }, 'api')
    expect(bodies[0].tools).toBeDefined()
    // it went on the older way (which fails here: no real provider behind it), not with "no endpoints"
    expect(['completed', 'failed', 'partial']).toContain(r.status)
    expect(JSON.stringify(r.report ?? {})).not.toContain('No endpoints found')
  }, 60_000)
})

describe('the pieces', () => {
  it('a copy: made the same as the paper, says what changed since, and gives back what the agent changed', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'inktrace-ws-'))
    const f = (p: string, text: string) => ({ id: p, path: p, kind: 'text' as const, hash: '', text })
    let ws = await openWorkspace(root, 'd1-x', [f('main.tex', 'a\nb\n'), f('sec/one.tex', 'one\n')])
    expect(ws.changedSince).toEqual([])
    writeFileSync(path.join(ws.dir, 'stray.tex'), 'left from before')
    ws = await openWorkspace(root, 'd1-x', [f('main.tex', 'a\nB\n'), f('sec/one.tex', 'one\n')])
    expect(ws.changedSince).toEqual(['main.tex'])
    expect(existsSync(path.join(ws.dir, 'stray.tex'))).toBe(false)
    writeFileSync(path.join(ws.dir, 'main.tex'), 'a\nB\nc\n')
    writeFileSync(path.join(ws.dir, 'new.bib'), '@misc{x}\n')
    writeFileSync(path.join(ws.dir, 'pic.png'), Buffer.from([0x89, 0x50]))
    mkdirSync(path.join(ws.dir, '.claude'))
    writeFileSync(path.join(ws.dir, '.claude', 'x.json'), '{}')
    const c = await workChanges(ws)
    expect(c.edits).toEqual([{ path: 'main.tex', find: 'a\nB\n', replace: 'a\nB\nc\n', near: 0 }])
    expect(c.files).toEqual([{ path: 'new.bib', content: '@misc{x}\n' }])
    expect(c.binary).toEqual(['pic.png'])
  })
  it('Codex: no shell, no web, InkTrace\'s tools approved, the same conversation', () => {
    const a = programArgs({ kind: 'codex', bin: 'codex', env: {}, dir: '/w/paper', system: 'S "quoted"', prompt: 'p', resume: 'th-1', model: 'gpt-x', effort: 'low', mcp: { command: '/bin/agent', args: ['mcp'], env: { A: 'b' } }, signal: new AbortController().signal, timeoutMs: 1, onEvent: () => {} }, null)
    const s = a.join(' ')
    for (const x of ['features.shell_tool=false', 'web_search="disabled"', 'mcp_servers.inktrace.default_tools_approval_mode="approve"', '-s workspace-write', 'developer_instructions="S \\"quoted\\""', 'mcp_servers.inktrace.env={A="b"}', '-m gpt-x', 'resume th-1 -']) expect(s).toContain(x)
  })
  it('the file tools, and older requests kept short', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'inktrace-ft-'))
    writeFileSync(path.join(dir, 'a.tex'), 'x -- y\nx -- z\n')
    expect((await fileTool(dir, 'edit_file', { path: 'a.tex', old_text: 'x -- ', new_text: 'x, ' })).text).toContain('occurs 2 times')
    expect((await fileTool(dir, 'edit_file', { path: 'a.tex', old_text: 'x -- ', new_text: 'x, ', all: true })).text).toContain('2 place(s)')
    expect(readFileSync(path.join(dir, 'a.tex'), 'utf8')).toBe('x, y\nx, z\n')
    expect((await fileTool(dir, 'read_file', { path: '../etc/passwd' })).error).toBe(true)
    expect((await fileTool(dir, 'search_files', { text: 'X, Z' })).text).toBe('a.tex:2: x, z')
    const msgs = [1, 2, 3].flatMap((i) => [
      { role: 'user' as const, text: `ask ${i}` },
      { role: 'assistant' as const, text: '', calls: [{ id: 'c', name: 'read_file', args: {} }], raw: null },
      { role: 'tool' as const, results: [{ id: 'c', name: 'read_file', text: 'long' }] },
      { role: 'assistant' as const, text: `answer ${i}`, calls: [], raw: null },
    ])
    const s = shorten(msgs, 2)
    expect(s.slice(0, 2)).toEqual([{ role: 'user', text: 'ask 1' }, { role: 'assistant', text: 'answer 1', calls: [], raw: [{ type: 'text', text: 'answer 1' }] }])
    expect(s.length).toBe(2 + 8)
  })
  it('the brief names what is not in the copy, and the history tool', () => {
    const b = workspaceBrief({ runner: 'codex', user: 'W', instruction: 'do it', at: '2026-12-05T10:00:00Z', scope: null, issue: null, attachments: ['t.docx'], preferences: [], notes: '', history: Array.from({ length: 60 }, (_, i) => ({ n: i + 1, at: '2026-12-01T00:00:00Z', who: 'person' as const, name: 'W', text: 'x'.repeat(900) })), pending: { mine: 3, others: 1 }, main: 'main.tex', files: [{ path: 'main.tex', lines: 9 }], others: [{ path: 't.docx', kind: 'Word document', bytes: 40_000 }], resumed: null, figures: false })
    expect(b).toContain('earlier message(s)')
    expect(b).toContain('inktrace history finds them')
    expect(b).toContain('- t.docx (Word document, 39 KB)')
    expect(b).toContain('3 from W\'s requests, 1 from co-authors\' requests')
  })
})
