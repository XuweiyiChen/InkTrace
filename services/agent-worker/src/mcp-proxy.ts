/**
 * The MCP server Claude Code and Codex start for a request: InkTrace's tools,
 * passed through to the InkTrace server. The tools that typeset or build a
 * figure take the agent's copy of the text files along.
 *
 * Started with INKTRACE_MCP_SERVER, INKTRACE_MCP_TASK, INKTRACE_MCP_DIR (the
 * copy) and INKTRACE_MCP_TOKEN_FILE (a file only this user can read).
 */
import { readFileSync } from 'node:fs'
import { serveMcp, type McpTool } from './mcp'
import { copyTexts } from './workspace'

interface ServerTool extends McpTool {
  workspace?: boolean
}

export async function runMcpProxy(env: NodeJS.ProcessEnv = process.env) {
  const server = String(env.INKTRACE_MCP_SERVER ?? '').replace(/\/+$/, '')
  const task = String(env.INKTRACE_MCP_TASK ?? '')
  const dir = String(env.INKTRACE_MCP_DIR ?? '')
  const token = readFileSync(String(env.INKTRACE_MCP_TOKEN_FILE ?? ''), 'utf8').trim()
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(server + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(900_000),
    })
    const j: any = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(`${r.status} ${j.error ?? ''}`.trim())
    return j
  }
  let tools: ServerTool[] | null = null
  const list = async () => (tools ??= ((await call(`/v1/tasks/${task}/tools`)).tools ?? []) as ServerTool[])
  await serveMcp(
    {
      tools: async () => (await list()).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      call: async (name, args) => {
        const t = (await list()).find((x) => x.name === name)
        const workspace = t?.workspace && dir ? await copyTexts(dir) : undefined
        const r = await call(`/v1/tasks/${task}/tool`, { name, args, ...(workspace ? { workspace } : {}) })
        return { text: String(r.text ?? ''), error: !!r.error }
      },
    },
    { log: (s) => process.stderr.write(s + '\n') },
  )
}
