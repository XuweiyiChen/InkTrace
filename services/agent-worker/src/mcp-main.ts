/** `node mcp-main.ts`: the MCP server an agent program starts (see mcp-proxy.ts). */
import { runMcpProxy } from './mcp-proxy'

runMcpProxy().then(
  () => process.exit(0),
  (err) => {
    process.stderr.write(String((err as Error)?.message ?? err) + '\n')
    process.exit(1)
  },
)
