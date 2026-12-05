/**
 * A request done by an agent that works in a copy of the paper: Claude Code or
 * Codex on this computer (`programs.ts`), or a model the worker drives itself
 * with a person's key (`apiagent.ts`). The copy is brought up to date, the
 * agent goes on in its conversation in this paper, does the work with its own
 * file tools and InkTrace's, and what it changed becomes proposals (or edits,
 * in direct mode); its last message is the reply.
 */
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { deliver, failText, modelOf, runEdit, type AgentOptions } from './agent'
import { NoTools, runApiAgent } from './apiagent'
import { runProgram, type Did, type ProgramRun } from './programs'
import { openWorkspace, pruneWorkspaces, workChanges, type Workspace } from './workspace'
import { finish, type DocRuntime, type EditSpec, type WorkerApi, type WorkerTask } from './worker'

export interface WorkOptions extends AgentOptions {
  /** the server and the token this agent signs in with (its MCP server uses them for InkTrace's tools) */
  connection: { server: string; token: string }
  /** where the copies of papers are kept */
  workRoot?: string
}

declare global {
  // the desktop app's agent is one program: it starts itself again as the MCP server
  // eslint-disable-next-line no-var
  var __inktraceMcp: { command: string; args: string[] } | undefined
}

/** Which agent does a task this way: Claude Code, Codex, or a model with a person's key; null: the older way (one answer at a time). */
export function workRunner(task: WorkerTask, opts: { models: AgentOptions['models'] }): 'claude-code' | 'codex' | 'api' | null {
  if (task.kind !== 'edit') return null
  if (task.params.where === 'key') return task.params.key_provider === 'compatible' ? null : 'api'
  const s = modelOf(task).source
  if ((s === 'claude-code' || s === 'codex') && opts.models.program?.(s)) return s
  return null
}

/** The default place for copies: this person's own folder on their computer, the system's temporary folder on a server. */
export function defaultWorkRoot(local: boolean) {
  return local ? path.join(homedir(), '.inktrace', 'agent') : path.join(tmpdir(), 'inktrace-agent')
}

/**
 * How Claude Code and Codex start the MCP server: the desktop app's agent starts itself again
 * with `mcp`; from source (`npm run agent`, the server's worker) it is set by `useSourceMcp()`.
 */
export function mcpCommand(): { command: string; args: string[] } {
  if (!globalThis.__inktraceMcp) throw new Error('no MCP server command set (useSourceMcp() or the desktop app sets it)')
  return globalThis.__inktraceMcp
}

interface Sessions {
  [source: string]: { id: string; last_task: string; at: string }
}

const said = (name: string, items: Array<{ text: string; at: string }>) => items.map((m) => `Message from ${name} (${m.at.slice(11, 16)} UTC): ${m.text}`).join('\n')

export async function runWork(api: WorkerApi, runtime: DocRuntime, task: WorkerTask, opts: WorkOptions, runner: 'claude-code' | 'codex' | 'api') {
  const started = Date.now()
  const p = task.params as Record<string, any>
  const root = opts.workRoot ?? defaultWorkRoot(p.where === 'local')
  await mkdir(root, { recursive: true })
  void pruneWorkspaces(root)
  const m = modelOf(task)
  const source = runner === 'api' ? `key:${String(p.key_id ?? '')}` : m.source
  const files = await api.files(task.doc_id)
  const key = String(task.workspace || task.doc_id)
  const ws = await openWorkspace(root, key, files)
  const sessionsFile = path.join(ws.home, 'sessions.json')
  const sessions: Sessions = await readFile(sessionsFile, 'utf8').then((s) => JSON.parse(s)).catch(() => ({}))
  const name = String(p.user_name || 'the requester')

  // what people follow: each thing it does, as it does it; a stop ends it
  const trace: Array<{ step: number; note: string; did: Did[]; saw: null }> = []
  const ctl = new AbortController()
  let note = ''
  let posted = 0
  let pendingPost: ReturnType<typeof setTimeout> | null = null
  const post = () => {
    pendingPost = null
    posted = Date.now()
    const last = trace[trace.length - 1]
    void api
      .progress(task.id, { progress: { step: trace.length || 1, note: note.slice(0, 200), doing: last?.did ?? [] } })
      .then((r) => r.status !== 'running' && ctl.abort())
      .catch(() => {})
  }
  const onEvent = (e: { did?: Did[]; note?: string }) => {
    if (e.note) note = e.note.replace(/\s+/g, ' ').trim()
    if (e.did?.length) trace.push({ step: trace.length + 1, note: note.slice(0, 300), did: e.did, saw: null })
    if (!e.did?.length && !e.note) return
    if (Date.now() - posted > 800) post()
    else pendingPost ??= setTimeout(post, 800)
  }

  const brief = async (resumed: boolean) => {
    const s = sessions[source]
    const b = await api.brief!(task.id, { runner, resumed, ...(resumed && s ? { since_task: s.last_task } : {}) })
    const changed = resumed && ws.changedSince.length ? `\n\nChanged in the paper since your last request (by people, or as proposals were accepted): ${ws.changedSince.join(', ')}` : ''
    return { system: b.system, prompt: b.prompt + changed, tools: b.tools }
  }

  // the token, for the MCP server: in a file only this user can read, not on a command line
  const tokenFile = path.join(ws.home, 'token')
  await writeFile(tokenFile, opts.connection.token, { mode: 0o600 })
  await chmod(tokenFile, 0o600)
  const mcp = { ...mcpCommand(), env: { INKTRACE_MCP_SERVER: opts.connection.server, INKTRACE_MCP_TASK: task.id, INKTRACE_MCP_DIR: ws.dir, INKTRACE_MCP_TOKEN_FILE: tokenFile } }
  const configFile = path.join(ws.home, 'mcp.json')
  await writeFile(configFile, JSON.stringify({ mcpServers: { inktrace: { type: 'stdio', command: mcp.command, args: mcp.args, env: mcp.env } } }), { mode: 0o600 })

  let tools: Awaited<ReturnType<typeof brief>>['tools'] = []
  const once = async (prompt: string, system: string, resume: string | null): Promise<ProgramRun> => {
    if (runner === 'api') return runApiAgent(api, task, opts, { ws, system, prompt, resume, tools, signal: ctl.signal, onEvent })
    const prog = opts.models.program!(runner)!
    return runProgram(
      { kind: runner, bin: prog.bin, env: prog.env, dir: ws.dir, system, prompt, resume, model: m.model || undefined, effort: m.effort || undefined, mcp, signal: ctl.signal, timeoutMs: opts.timeoutMs ?? 40 * 60_000, onEvent },
      configFile,
    )
  }

  let run: ProgramRun
  // "new conversation": the person asked for a fresh start
  if (p.fresh === true) delete sessions[source]
  let resumed = !!sessions[source]
  try {
    let b = await brief(resumed)
    tools = b.tools
    run = await once(b.prompt, b.system, resumed ? sessions[source].id : null)
    // its conversation is gone (another computer, cleared): a new one, told everything
    if (run.lost) {
      delete sessions[source]
      resumed = false
      b = await brief(false)
      run = await once(b.prompt, b.system, null)
    }
    if (run.session) {
      sessions[source] = { id: run.session, last_task: task.id, at: new Date().toISOString() }
      await writeFile(sessionsFile, JSON.stringify(sessions))
    }
    // said while it worked, after its last look: once more, with that
    for (let round = 0; round < 2 && run.ok && run.session; round++) {
      const late = (await api.inbox?.(task.id).catch(() => [])) ?? []
      if (!late.length) break
      onEvent({ note: late[late.length - 1].text })
      const more = await once(`${said(name, late)}\n\n(They said this while you worked; do what it asks, then reply again.)`, b.system, run.session)
      run = { ...more, costUsd: (run.costUsd ?? 0) + (more.costUsd ?? 0) || null, reply: more.reply || run.reply, session: more.session ?? run.session }
    }
  } catch (err) {
    if (err instanceof NoTools) {
      opts.log?.('the model did not work with tools; the older way instead', { task: task.id, err: err.message })
      if (pendingPost) clearTimeout(pendingPost)
      await rm(tokenFile, { force: true }).catch(() => {})
      await rm(configFile, { force: true }).catch(() => {})
      return runEdit(api, runtime, task, opts)
    }
    run = { ok: false, reply: '', session: null, costUsd: null, error: failText(err), lost: false, stopped: false }
  } finally {
    if (pendingPost) clearTimeout(pendingPost)
    await rm(tokenFile, { force: true }).catch(() => {})
    await rm(configFile, { force: true }).catch(() => {})
  }
  const extra = { ms: Date.now() - started, cost_usd: run.costUsd, runner, session: resumed ? 'resumed' : 'new', ...(trace.length ? { steps: trace.slice(-200) } : {}) }
  if (run.stopped) return finish(api, task, 'cancelled', { ...extra, reason: 'stopped' })

  // what it changed in its copy
  const changes = await workChanges(ws)
  let edits: EditSpec[] = changes.edits
  // a selection bounds the edits
  const scope = p.scope && typeof p.scope === 'object' ? p.scope : null
  if (scope) {
    const out = edits.filter((e) => e.path === scope.path && (e.near ?? 0) + e.find.length >= Number(scope.start) && (e.near ?? 0) <= Number(scope.end))
    if (out.length < edits.length) opts.log?.('edits outside the selection left out', { task: task.id, n: edits.length - out.length })
    edits = out
  }
  if (!run.ok && !edits.length && !changes.files.length) {
    opts.log?.('agent failed', { task: task.id, err: run.error })
    return finish(api, task, 'failed', { ...extra, reason: run.error ?? 'failed' })
  }
  const reply = run.ok ? run.reply : [run.reply, `⚠ ${run.error ?? 'stopped before it finished'}`].filter(Boolean).join('\n')
  return deliver(
    api,
    runtime,
    task,
    { reply, edits, files: changes.files.slice(0, 20), decisions: [], remember: [], notes: '', actions: [] },
    opts,
    { ...extra, ...(changes.removed.length ? { not_removed: changes.removed } : {}), ...(changes.binary.length ? { not_added: changes.binary } : {}) },
  )
}

/** Remove a person's copy of a paper and its conversations (a fresh start). */
export async function forgetWorkspace(root: string, key: string) {
  await rm(path.join(root, key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)), { recursive: true, force: true })
}
export type { Workspace }
