/** The agent's loop, shared by the server's worker and a person's own agent: claim a task, run it, repeat. */
import type { ModelSources } from '@inktrace/models'
import { runEdit, runReplaceReview, runRevise } from './agent'
import { runHome } from './home'
import { runWork, workRunner } from './work'
import { runReplaceTerm, type DocRuntime, type WorkerApi, type WorkerTask } from './worker'

export interface LoopOptions {
  api: WorkerApi
  runtime: DocRuntime
  models: ModelSources
  stepMs: number
  log: (msg: string, extra?: Record<string, unknown>) => void
  stopping: () => boolean
  idleMs?: number
  /** how often a running task says it is still at it (a task without word for 3 minutes is taken over) */
  beatMs?: number
  /** the server and token this agent signs in with: an agent that works in a copy of the paper needs them for InkTrace's tools */
  connection?: { server: string; token: string }
  /** where copies of papers are kept (default: ~/.inktrace/agent on a person's computer, a temporary folder on a server) */
  workRoot?: string
}

export async function runTask(o: LoopOptions, task: WorkerTask) {
  const { api, runtime, models, stepMs, log } = o
  if (!['replace_term', 'edit', 'revise', 'home'].includes(task.kind)) {
    await api.progress(task.id, { status: 'failed', report: { reason: `unsupported task kind ${task.kind}` } })
    return
  }
  // still at it, also while a model thinks for minutes
  const beat = setInterval(() => void api.beat?.(task.id, task.epoch).catch(() => {}), o.beatMs ?? 30_000)
  try {
    const opts = { stepMs, log, models }
    // Claude Code, Codex, or a model with a person's key: in a copy of the paper, with tools; a server without that, the older way
    let runner = o.connection && api.brief ? workRunner(task, opts) : null
    if (runner === 'api' && (await api.credential(task.id).catch(() => null))?.provider === 'compatible') runner = null
    const result =
      task.kind === 'edit' && runner
        ? await runWork(api, runtime, task, { ...opts, connection: o.connection!, workRoot: o.workRoot }, runner)
        : task.kind === 'edit'
        ? await runEdit(api, runtime, task, opts)
        : task.kind === 'home'
          ? await runHome(api, task, opts)
          : task.kind === 'revise'
            ? await runRevise(api, runtime, task, opts)
            : task.params.mode === 'review'
              ? await runReplaceReview(api, task)
              : await runReplaceTerm(api, runtime, task, { stepMs, log })
    log('task finished', { task: task.id, ...result })
  } catch (err) {
    log('task crashed', { task: task.id, err: String(err) })
    await api.progress(task.id, { status: 'failed', report: { reason: String(err) } }).catch(() => {})
  } finally {
    clearInterval(beat)
  }
}

export async function runLoop(o: LoopOptions) {
  while (!o.stopping()) {
    try {
      const task = await o.api.claim()
      if (!task) {
        await new Promise((r) => setTimeout(r, o.idleMs ?? 800))
        continue
      }
      o.log('task claimed', { task: task.id, title: task.title })
      await runTask(o, task)
    } catch (err) {
      o.log('agent loop error; retrying', { err: String(err) })
      await new Promise((r) => setTimeout(r, 2000))
    }
  }
}
