/**
 * The agent's copy of a paper: the paper's text files in a folder of their own,
 * kept for each person and paper so that the agent's conversation (which Claude
 * Code keeps by folder) goes on from one request to the next. Before each
 * request the copy is made the same as the paper; after it, what the agent
 * changed becomes edits and new files.
 */
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isTextPath, normalizePath, textChanges } from '@inktrace/document-core'
import type { EditSpec, WorkerFile } from './worker'

export interface Workspace {
  /** the folder for this person and paper: its copy, conversation and settings */
  home: string
  /** the copy of the paper (the agent's working directory) */
  dir: string
  /** the paper's text files as they were put in the copy */
  base: Map<string, string>
  /** files of the paper that changed since the copy was last made (by people, or proposals accepted) */
  changedSince: string[]
}

/** hidden files and folders, and the agent programs' own: not the paper's */
const ignored = (rel: string) => rel.split('/').some((part) => part.startsWith('.') || part === 'node_modules' || part === '__pycache__')

async function walk(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (ignored(r)) continue
    if (e.isDirectory()) out.push(...(await walk(dir, r)))
    else if (e.isFile()) out.push(r)
  }
  return out
}

/** Make the copy the same as the paper (its text files). */
export async function openWorkspace(root: string, key: string, files: WorkerFile[]): Promise<Workspace> {
  const safe = key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)
  const home = path.join(root, safe)
  const dir = path.join(home, 'paper')
  await mkdir(dir, { recursive: true })
  const texts = new Map(files.filter((f) => f.kind === 'text' && typeof f.text === 'string' && normalizePath(f.path) === f.path).map((f) => [f.path, f.text!]))
  // what the copy was made from last time: files changed since then are named to the agent
  const before = await readFile(path.join(home, 'base.json'), 'utf8')
    .then((s) => new Map(Object.entries(JSON.parse(s) as Record<string, string>)))
    .catch(() => null)
  const changedSince = before ? [...new Set([...texts.keys(), ...before.keys()])].filter((p) => texts.get(p) !== before.get(p)).sort() : []
  for (const rel of await walk(dir)) {
    if (texts.has(rel)) continue
    await rm(path.join(dir, rel), { force: true })
  }
  await removeEmptyDirs(dir)
  for (const [rel, text] of texts) {
    const at = path.join(dir, rel)
    if ((await readFile(at, 'utf8').catch(() => null)) === text) continue
    await mkdir(path.dirname(at), { recursive: true })
    await writeFile(at, text)
  }
  await writeFile(path.join(home, 'base.json'), JSON.stringify(Object.fromEntries(texts)))
  return { home, dir, base: texts, changedSince }
}

async function removeEmptyDirs(dir: string, rel = ''): Promise<boolean> {
  let empty = true
  for (const e of await readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory() && !ignored(r) && (await removeEmptyDirs(dir, r))) await rmdir(path.join(dir, r)).catch(() => {})
    else empty = false
  }
  return empty
}

/** The text files in the copy now (what the agent's tools that typeset or build figures take along). */
export async function copyTexts(dir: string, max = 20_000_000) {
  const out: Record<string, string> = {}
  let total = 0
  for (const rel of await walk(dir)) {
    if (!isTextPath(rel) || normalizePath(rel) !== rel) continue
    const st = await stat(path.join(dir, rel)).catch(() => null)
    if (!st || st.size > 5_000_000 || total + st.size > max) continue
    const text = await readFile(path.join(dir, rel), 'utf8').catch(() => null)
    if (text === null || text.includes('\u0000')) continue
    out[rel] = text
    total += st.size
  }
  return out
}

export interface WorkChanges {
  edits: EditSpec[]
  files: Array<{ path: string; content: string }>
  /** files it deleted (not carried over: deleting is not something it may do) */
  removed: string[]
  /** files it made that are not text (not carried over) */
  binary: string[]
}

/**
 * What the agent changed in its copy: edits to the paper's files (found in the text the copy
 * was made from) and new text files.
 */
export async function workChanges(ws: Workspace): Promise<WorkChanges> {
  const now = await copyTexts(ws.dir)
  const edits: EditSpec[] = []
  const files: WorkChanges['files'] = []
  const binary: string[] = []
  for (const [rel, base] of ws.base) {
    const cur = now[rel]
    if (cur === undefined || cur === base) continue
    for (const c of textChanges(base, cur)) edits.push({ path: rel, find: c.find, replace: c.replace, near: c.near })
  }
  for (const [rel, text] of Object.entries(now)) if (!ws.base.has(rel)) files.push({ path: rel, content: text })
  for (const rel of await walk(ws.dir)) if (!ws.base.has(rel) && !(rel in now)) binary.push(rel)
  const removed = [...ws.base.keys()].filter((rel) => !existsSync(path.join(ws.dir, rel)))
  return { edits, files, removed, binary }
}

/** Copies not used for a month are removed (their conversations go with them). */
export async function pruneWorkspaces(root: string, days = 30) {
  const cut = Date.now() - days * 86_400_000
  for (const e of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue
    const at = path.join(root, e.name)
    const st = await stat(path.join(at, 'base.json')).catch(() => null)
    if (st && st.mtimeMs < cut) await rm(at, { recursive: true, force: true }).catch(() => {})
  }
}
