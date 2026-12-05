/**
 * Claude Code and Codex as agents: each works in the copy of the paper with
 * its own file tools and InkTrace's (through the MCP server), and goes on in
 * the conversation it had there before. Nothing else of the computer is open
 * to them: Claude Code gets only its file tools, which stay inside the copy;
 * Codex gets no shell and no web search, and writes only inside the copy.
 */
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

/** one thing the agent did, for people to follow */
export interface Did {
  tool: string
  path?: string
  text?: string
}
export interface ProgramEvent {
  /** the conversation's id (Codex tells it as it starts) */
  session?: string
  did?: Did[]
  /** what it says meanwhile */
  note?: string
}
export interface ProgramRun {
  ok: boolean
  /** its last message: the reply */
  reply: string
  session: string | null
  costUsd: number | null
  /** why it failed */
  error: string | null
  /** the conversation to go on in was not found */
  lost: boolean
  stopped: boolean
}
export interface ProgramRequest {
  kind: 'claude-code' | 'codex'
  bin: string
  env: NodeJS.ProcessEnv
  dir: string
  system: string
  prompt: string
  /** go on in this conversation; null starts a new one */
  resume: string | null
  model?: string
  effort?: string
  /** how the agent reaches InkTrace's tools */
  mcp: { command: string; args: string[]; env: Record<string, string> }
  signal: AbortSignal
  timeoutMs: number
  onEvent: (e: ProgramEvent) => void
}

/** a path in the copy, as the paper names it (the copy may be reached through a link, as /var is /private/var on a Mac) */
const rel = (dir: string, p: unknown) => {
  const s = String(p ?? '')
  for (const d of [dir, realDir(dir)]) if (s.startsWith(d + '/')) return s.slice(d.length + 1)
  const i = s.lastIndexOf('/paper/')
  return i >= 0 && s.startsWith('/') ? s.slice(i + '/paper/'.length) : s
}
const realDir = (dir: string) => {
  try {
    return realpathSync(dir)
  } catch {
    return dir
  }
}
const short = (s: unknown, n = 80) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

/** what a Claude Code tool use was, for people */
function claudeDid(dir: string, name: string, input: any): Did {
  if (name === 'Read') return { tool: 'read', path: rel(dir, input?.file_path) }
  if (name === 'Edit' || name === 'MultiEdit' || name === 'Write') return { tool: 'edit', path: rel(dir, input?.file_path) }
  if (name === 'Grep' || name === 'Glob') return { tool: 'search', text: short(input?.pattern, 60) }
  if (name.startsWith('mcp__inktrace__')) return inktraceDid(name.slice('mcp__inktrace__'.length), input)
  return { tool: name.toLowerCase() }
}
/** one of InkTrace's own tools, for people */
export function inktraceDid(name: string, args: any): Did {
  const d: Did = { tool: name }
  if (args?.path) d.path = String(args.path)
  if (name === 'search' || name === 'history' || name === 'proposals') if (args?.text) d.text = short(args.text, 60)
  if (name === 'page' && args?.page) d.text = String(args.page)
  if (name === 'figure' && args?.name) d.text = String(args.name)
  return d
}

const toml = (s: string) => JSON.stringify(s)

/** The command line for one request. */
export function programArgs(r: ProgramRequest, configFile: string | null): string[] {
  if (r.kind === 'claude-code') {
    return [
      '-p',
      '--tools', 'Read,Edit,Write,Glob,Grep',
      '--allowedTools', 'mcp__inktrace',
      '--permission-mode', 'acceptEdits',
      '--strict-mcp-config', '--mcp-config', configFile!,
      '--setting-sources', '',
      '--disable-slash-commands',
      '--output-format', 'stream-json', '--verbose',
      '--system-prompt', r.system,
      ...(r.resume ? ['--resume', r.resume] : ['--session-id', randomUUID()]),
      ...(r.model ? ['--model', r.model] : []),
      ...(r.effort ? ['--effort', r.effort] : []),
    ]
  }
  const env = '{' + Object.entries(r.mcp.env).map(([k, v]) => `${k}=${toml(v)}`).join(', ') + '}'
  return [
    'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules',
    '-s', 'workspace-write', '-C', r.dir,
    '-c', 'features.shell_tool=false',
    '-c', 'web_search="disabled"',
    '-c', 'features.apps=false',
    '-c', 'features.image_generation=false',
    '-c', `developer_instructions=${toml(r.system)}`,
    '-c', `mcp_servers.inktrace.command=${toml(r.mcp.command)}`,
    '-c', `mcp_servers.inktrace.args=[${r.mcp.args.map(toml).join(', ')}]`,
    '-c', `mcp_servers.inktrace.env=${env}`,
    '-c', 'mcp_servers.inktrace.default_tools_approval_mode="approve"',
    '-c', 'mcp_servers.inktrace.startup_timeout_sec=30',
    '-c', 'mcp_servers.inktrace.tool_timeout_sec=900',
    ...(r.model ? ['-m', r.model] : []),
    ...(r.effort ? ['-c', `model_reasoning_effort=${toml(r.effort)}`] : []),
    ...(r.resume ? ['resume', r.resume] : []),
    '-',
  ]
}

/** Run Claude Code or Codex on one request, reporting what it does as it goes. */
export async function runProgram(r: ProgramRequest, configFile: string | null): Promise<ProgramRun> {
  const args = programArgs(r, configFile)
  const env = { ...r.env, ...(r.kind === 'claude-code' ? { MCP_TOOL_TIMEOUT: '900000', MCP_TIMEOUT: '30000' } : {}) }
  const child = spawn(r.bin, args, { cwd: r.dir, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
  let reply = ''
  let session: string | null = r.resume
  let cost: number | null = null
  let error: string | null = null
  let stderr = ''
  let done = false
  let stopped = false
  const kill = () => {
    if (child.exitCode !== null) return
    try {
      // the whole group: the MCP server it started goes too
      if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM')
      else child.kill('SIGTERM')
    } catch {
      child.kill('SIGTERM')
    }
    setTimeout(() => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        /* gone */
      }
    }, 3000).unref()
  }
  const timer = setTimeout(() => {
    error = 'it took too long'
    kill()
  }, r.timeoutMs)
  const abort = () => {
    stopped = true
    kill()
  }
  r.signal.addEventListener('abort', abort, { once: true })
  child.stderr.on('data', (b: Buffer) => {
    if (stderr.length < 200_000) stderr += b.toString('utf8')
  })
  child.stdin.on('error', () => {})
  child.stdin.end(r.prompt)

  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      return
    }
    if (r.kind === 'claude-code') {
      if (o.type === 'system' && o.subtype === 'init' && o.session_id) {
        session = String(o.session_id)
        r.onEvent({ session })
      } else if (o.type === 'assistant') {
        const blocks = Array.isArray(o.message?.content) ? o.message.content : []
        const did = blocks.filter((b: any) => b.type === 'tool_use').map((b: any) => claudeDid(r.dir, String(b.name), b.input))
        const text = blocks.filter((b: any) => b.type === 'text').map((b: any) => String(b.text ?? '')).join('\n').trim()
        if (did.length || text) r.onEvent({ ...(did.length ? { did } : {}), ...(text ? { note: text } : {}) })
      } else if (o.type === 'result') {
        done = true
        if (o.session_id) session = String(o.session_id)
        if (typeof o.total_cost_usd === 'number') cost = o.total_cost_usd
        if (o.is_error || String(o.subtype ?? '').startsWith('error')) error = short(o.result || o.subtype || 'error', 400)
        else reply = String(o.result ?? '').trim()
      }
      return
    }
    // Codex
    if (o.type === 'thread.started' && o.thread_id) {
      session = String(o.thread_id)
      r.onEvent({ session })
    } else if (o.type === 'item.started' || o.type === 'item.completed') {
      const it = o.item ?? {}
      if (it.type === 'agent_message' && o.type === 'item.completed') {
        reply = String(it.text ?? '').trim()
        r.onEvent({ note: reply })
      } else if (it.type === 'file_change' && o.type === 'item.completed') r.onEvent({ did: (it.changes ?? []).map((c: any) => ({ tool: 'edit', path: rel(r.dir, c.path) })) })
      else if (it.type === 'mcp_tool_call' && o.type === 'item.started') r.onEvent({ did: [inktraceDid(String(it.tool), it.arguments)] })
    } else if (o.type === 'turn.completed') done = true
    else if (o.type === 'turn.failed') error = short(o.error?.message ?? 'failed', 400)
    else if (o.type === 'error') error = short(o.message ?? 'failed', 400)
  })
  const code = await new Promise<number | null>((resolve) => {
    child.on('error', (err) => {
      error = String(err.message)
      resolve(null)
    })
    child.on('close', (c) => resolve(c))
  })
  clearTimeout(timer)
  r.signal.removeEventListener('abort', abort)
  if (!done && !error && !stopped) error = short(stderr.split('\n').filter((l) => l.trim() && !/^Reading (prompt|additional input)/.test(l)).slice(-3).join(' ') || `exited with ${code}`, 400)
  const lost = !!r.resume && !done && /no conversation found|not found|could not find|no session|unknown (session|thread)|does not exist/i.test(`${error ?? ''} ${stderr}`)
  return { ok: done && !error && !stopped, reply, session, costUsd: cost, error, lost, stopped }
}
