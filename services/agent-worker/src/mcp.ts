/**
 * A Model Context Protocol server over stdio: how Claude Code and Codex reach
 * InkTrace's tools (compile, the conversation, the proposals, …) while they work
 * in a copy of the paper. The tools and what they do come from the InkTrace
 * server, so new ones need no new agent: this only passes calls through.
 *
 * Messages are JSON-RPC 2.0, one per line.
 */
import { createInterface } from 'node:readline'

export interface McpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}
export interface McpHandler {
  tools(): Promise<McpTool[]>
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; error?: boolean }>
}

const LATEST = '2025-06-18'

/** Serve `h` on stdin/stdout until stdin ends. */
export function serveMcp(h: McpHandler, io: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream; log?: (s: string) => void } = {}) {
  const input = io.input ?? process.stdin
  const output = io.output ?? process.stdout
  const send = (m: unknown) => output.write(JSON.stringify(m) + '\n')
  const reply = (id: unknown, result: unknown) => send({ jsonrpc: '2.0', id, result })
  const fail = (id: unknown, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } })
  const rl = createInterface({ input })
  rl.on('line', async (line) => {
    if (!line.trim()) return
    let m: any
    try {
      m = JSON.parse(line)
    } catch {
      return fail(null, -32700, 'parse error')
    }
    const { id, method, params } = m ?? {}
    // notifications (no id) need no answer
    if (id === undefined || id === null) return
    try {
      if (method === 'initialize') {
        return reply(id, {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : LATEST,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'inktrace', version: '1' },
          instructions: 'InkTrace: tools for the paper you are working on (typesetting, its conversation, proposals, notes, files that are not text).',
        })
      }
      if (method === 'ping') return reply(id, {})
      if (method === 'tools/list') return reply(id, { tools: await h.tools() })
      if (method === 'tools/call') {
        const r = await h.call(String(params?.name ?? ''), (params?.arguments ?? {}) as Record<string, unknown>)
        return reply(id, { content: [{ type: 'text', text: r.text }], isError: !!r.error })
      }
      if (method === 'resources/list') return reply(id, { resources: [] })
      if (method === 'prompts/list') return reply(id, { prompts: [] })
      return fail(id, -32601, `no method ${method}`)
    } catch (err) {
      io.log?.(String((err as Error)?.message ?? err))
      if (method === 'tools/call') return reply(id, { content: [{ type: 'text', text: `failed: ${String((err as Error)?.message ?? err).slice(0, 500)}` }], isError: true })
      return fail(id, -32603, String((err as Error)?.message ?? err).slice(0, 500))
    }
  })
  return new Promise<void>((resolve) => rl.on('close', () => resolve()))
}
