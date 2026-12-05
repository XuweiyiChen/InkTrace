/**
 * A model with a person's own key as an agent in the copy of the paper: the
 * worker gives it file tools over the copy (list, read, search, edit, write)
 * and InkTrace's tools, runs what it calls, and goes on until it answers
 * without calling any. Its conversation in this paper is kept with the copy,
 * the older requests in short, so the next request goes on from it.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { converseWithKey, type ToolCall, type ToolDef, type ToolMessage } from '@inktrace/models'
import { isTextPath, normalizePath } from '@inktrace/document-core'
import { failText, modelOf, type AgentOptions } from './agent'
import { inktraceDid, type Did, type ProgramRun } from './programs'
import { copyTexts, type Workspace } from './workspace'
import type { WorkerApi, WorkerTask } from './worker'

const MAX_TURNS = 80

/** The model could not work with tools at all (its first turn failed): the request goes the older way. */
export class NoTools extends Error {}
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })

/** the file tools over the copy */
export const FILE_TOOLS: ToolDef[] = [
  { name: 'list_files', description: 'The text files in your copy of the paper, with their line counts.', parameters: obj({}) },
  { name: 'read_file', description: 'Lines of a text file in your copy, numbered.', parameters: obj({ path: { type: 'string' }, from: { type: 'integer', description: 'first line (0: from the start)' }, to: { type: 'integer', description: 'last line (0: up to 400 lines on)' } }, ['path']) },
  { name: 'search_files', description: 'Where text occurs in your copy (case does not matter): file:line and the line.', parameters: obj({ text: { type: 'string' }, path: { type: 'string', description: 'only this file ("" for all)' } }, ['text']) },
  { name: 'edit_file', description: 'Replace old_text with new_text in a file of your copy. old_text must be copied exactly from the file and occur once (make it longer if needed), unless all is true.', parameters: obj({ path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' }, all: { type: 'boolean', description: 'replace every occurrence' } }, ['path', 'old_text', 'new_text']) },
  { name: 'write_file', description: 'Write a whole text file in your copy (a new file, or all of one).', parameters: obj({ path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']) },
]

const numbered = (text: string, from: number, to: number) => {
  const lines = text.split('\n')
  const a = Math.max(1, from || 1)
  const b = Math.min(lines.length, to || a + 399)
  return `lines ${a}–${b} of ${lines.length}:\n` + lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(5)}  ${l}`).join('\n')
}

/** One of the file tools, in the copy. */
export async function fileTool(dir: string, name: string, args: Record<string, unknown>): Promise<{ text: string; error?: boolean; did: Did }> {
  const p = normalizePath(String(args.path ?? ''))
  const at = (rel: string) => path.join(dir, rel)
  const texts = async () => copyTexts(dir)
  if (name === 'list_files') {
    const all = await texts()
    return { text: Object.entries(all).map(([k, v]) => `${k} (${v.split('\n').length} lines)`).join('\n') || '(no text files)', did: { tool: 'outline' } }
  }
  if (name === 'search_files') {
    const words = String(args.text ?? '').toLowerCase()
    if (!words) return { text: 'search_files: give the text to find', error: true, did: { tool: 'search' } }
    const hits: string[] = []
    for (const [k, v] of Object.entries(await texts())) {
      if (p && k !== p) continue
      v.split('\n').forEach((l, i) => l.toLowerCase().includes(words) && hits.length < 120 && hits.push(`${k}:${i + 1}: ${l.slice(0, 300)}`))
    }
    return { text: hits.length ? hits.join('\n') : `"${args.text}": not found`, did: { tool: 'search', text: String(args.text).slice(0, 60) } }
  }
  if (!p || !isTextPath(p)) return { text: `${name}: "${args.path}" is not a text file of the paper`, error: true, did: { tool: name } }
  if (name === 'read_file') {
    const text = await readFile(at(p), 'utf8').catch(() => null)
    if (text === null) return { text: `read_file: no file ${p} in your copy`, error: true, did: { tool: 'read', path: p } }
    return { text: `${p}, ${numbered(text, Number(args.from) || 0, Number(args.to) || 0)}`, did: { tool: 'read', path: p } }
  }
  if (name === 'write_file') {
    await mkdir(path.dirname(at(p)), { recursive: true })
    await writeFile(at(p), String(args.content ?? ''))
    return { text: `write_file: ${p} written`, did: { tool: 'edit', path: p } }
  }
  if (name === 'edit_file') {
    const text = await readFile(at(p), 'utf8').catch(() => null)
    if (text === null) return { text: `edit_file: no file ${p} in your copy`, error: true, did: { tool: 'edit', path: p } }
    const old = String(args.old_text ?? '')
    const neu = String(args.new_text ?? '')
    if (!old) return { text: 'edit_file: old_text is empty', error: true, did: { tool: 'edit', path: p } }
    const n = text.split(old).length - 1
    if (!n) return { text: `edit_file: old_text not found in ${p}; copy it exactly (read_file shows the lines)`, error: true, did: { tool: 'edit', path: p } }
    if (n > 1 && !args.all) return { text: `edit_file: old_text occurs ${n} times in ${p}; make it longer, or set all`, error: true, did: { tool: 'edit', path: p } }
    await writeFile(at(p), args.all ? text.split(old).join(neu) : text.replace(old, () => neu))
    return { text: `edit_file: ${p} changed (${args.all ? n : 1} place(s))`, did: { tool: 'edit', path: p } }
  }
  return { text: `${name}: no such tool`, error: true, did: { tool: name } }
}

/** Older requests, in short: what was asked, and what it answered. */
export function shorten(messages: ToolMessage[], keep = 2): ToolMessage[] {
  const starts = messages.map((m, i) => (m.role === 'user' ? i : -1)).filter((i) => i >= 0)
  if (starts.length <= keep) return messages
  const cut = starts[starts.length - keep]
  const out: ToolMessage[] = []
  for (let k = 0; k < starts.length - keep; k++) {
    const a = starts[k]
    const b = starts[k + 1]
    const ask = messages[a] as Extract<ToolMessage, { role: 'user' }>
    const last = [...messages.slice(a, b)].reverse().find((m) => m.role === 'assistant' && m.text) as Extract<ToolMessage, { role: 'assistant' }> | undefined
    out.push({ role: 'user', text: ask.text.length > 4000 ? ask.text.slice(0, 4000) + '…' : ask.text })
    const said = last?.text ?? '(no answer)'
    out.push({ role: 'assistant', text: said, calls: [], raw: [{ type: 'text', text: said }] })
  }
  return [...out, ...messages.slice(cut)]
}

export interface ApiAgentRequest {
  ws: Workspace
  system: string
  prompt: string
  resume: string | null
  /** InkTrace's tools */
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown>; workspace?: boolean }>
  signal: AbortSignal
  onEvent: (e: { did?: Did[]; note?: string }) => void
}

export async function runApiAgent(api: WorkerApi, task: WorkerTask, opts: AgentOptions, r: ApiAgentRequest): Promise<ProgramRun> {
  const m = modelOf(task)
  const key = await api.credential(task.id)
  const id = r.resume ?? randomUUID()
  const file = path.join(r.ws.home, `conversation-${id.replace(/[^A-Za-z0-9-]/g, '')}.json`)
  let messages: ToolMessage[] = []
  if (r.resume) {
    const had = await readFile(file, 'utf8').then((s) => JSON.parse(s) as ToolMessage[]).catch(() => null)
    if (!had) return { ok: false, reply: '', session: null, costUsd: null, error: 'conversation not found', lost: true, stopped: false }
    messages = shorten(had)
  }
  messages.push({ role: 'user', text: r.prompt })
  const tools: ToolDef[] = [...FILE_TOOLS, ...r.tools.map((t) => ({ name: t.name, description: t.description, parameters: t.inputSchema }))]
  const save = () => writeFile(file, JSON.stringify(messages)).catch(() => {})
  let reply = ''
  try {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      if (r.signal.aborted) return { ok: false, reply, session: id, costUsd: null, error: null, lost: false, stopped: true }
      const last = turn === MAX_TURNS - 1
      if (last) messages.push({ role: 'user', text: 'That is as many steps as one request may take: finish now, and reply with what you did and what is left.' })
      const t = await converseWithKey(key, { model: m.model, effort: m.effort || undefined, system: r.system, messages, tools: last ? [] : tools, signal: r.signal, timeoutMs: opts.timeoutMs ?? 600_000 }, opts.http)
      messages.push({ role: 'assistant', text: t.text, calls: t.calls, raw: t.raw })
      if (t.text) {
        reply = t.text
        r.onEvent({ note: t.text })
      }
      if (!t.calls.length) break
      const results: Array<{ id: string; name: string; text: string; error?: boolean }> = []
      const did: Did[] = []
      for (const c of t.calls) {
        const res = await call(api, task, r, c)
        did.push(res.did)
        results.push({ id: c.id, name: c.name, text: res.text.length > 40_000 ? res.text.slice(0, 40_000) + '\n…(cut)' : res.text, ...(res.error ? { error: true } : {}) })
      }
      r.onEvent({ did })
      messages.push({ role: 'tool', results })
      await save()
    }
  } catch (err) {
    if (r.signal.aborted) return { ok: false, reply, session: id, costUsd: null, error: null, lost: false, stopped: true }
    // nothing done yet (a model without tools, a parameter it refuses): the older way instead
    if (!messages.some((m) => m.role === 'assistant')) throw new NoTools(failText(err))
    await save()
    return { ok: false, reply, session: id, costUsd: null, error: failText(err), lost: false, stopped: false }
  }
  await save()
  return { ok: true, reply, session: id, costUsd: null, error: null, lost: false, stopped: false }
}

async function call(api: WorkerApi, task: WorkerTask, r: ApiAgentRequest, c: ToolCall): Promise<{ text: string; error?: boolean; did: Did }> {
  if (FILE_TOOLS.some((t) => t.name === c.name)) return fileTool(r.ws.dir, c.name, c.args).catch((err) => ({ text: `${c.name}: failed: ${failText(err)}`, error: true, did: { tool: c.name } }))
  const t = r.tools.find((x) => x.name === c.name)
  if (!t) return { text: `${c.name}: no such tool`, error: true, did: { tool: c.name } }
  const workspace = t.workspace ? await copyTexts(r.ws.dir) : undefined
  const res = await api.tool!(task.id, c.name, c.args, workspace).catch((err) => ({ text: `${c.name}: failed: ${failText(err)}`, error: true }))
  return { ...res, did: inktraceDid(c.name, c.args) }
}
