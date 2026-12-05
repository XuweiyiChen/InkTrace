/**
 * From source, the MCP server an agent program starts is Node with the same TypeScript loader
 * running mcp-main.ts. A loader named by package (`--import tsx`) is found from where the program
 * starts, which is the copy of the paper: so its full path is given.
 */
import { fileURLToPath } from 'node:url'

export function useSourceMcp() {
  const args = process.execArgv.filter((a) => !a.startsWith('--inspect'))
  const full = args.map((a, i) => {
    if (i === 0 || !['--import', '--loader', '--require', '-r'].includes(args[i - 1]) || /^(\.|\/|file:)/.test(a)) return a
    try {
      return import.meta.resolve(a)
    } catch {
      return a
    }
  })
  globalThis.__inktraceMcp ??= { command: process.execPath, args: [...full, fileURLToPath(new URL('./mcp-main.ts', import.meta.url))] }
}
