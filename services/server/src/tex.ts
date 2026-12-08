/**
 * TeX toolchain (spec v0.5): compile, DOCX -> LaTeX import, LaTeX -> DOCX export.
 *
 * Every tool runs on untrusted input, so each run is sandboxed with
 * bubblewrap: no network, the host visible read-only (/usr, TeX Live, pandoc),
 * only the job directory writable, plus CPU, memory and file-size limits and
 * a wall-clock timeout. Without bwrap (a developer laptop) tools run directly
 * and the server logs a warning.
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { constants, existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { totalmem } from 'node:os'
import { StringDecoder } from 'node:string_decoder'
import { copyFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { unzipSync } from 'fflate'
import { texLang, docxLanguage, strikePackages } from './texlang'
import { compileDir, engineFor, isTextPath, normalizePath, snapshotHash, type Compiler, type Snapshot } from '@inktrace/document-core'
import type { BlobStore } from './blobs'
import { L, LocalMsg, MsgError } from './i18n'
import { BID_FIELDS, BID_INFO, BID_PRICES, BID_REQUIREMENTS, bidForWord, fieldsTex, outsideVerb, parseJson, readInfo, readPrices, readRequirements } from '@inktrace/document-core'
import type { Msg } from '@inktrace/i18n'

export interface TexConfig {
  /** TeX Live bin dir (contains latexmk, xelatex ...); null = use PATH */
  texBin: string | null
  pandoc: string
  /** PDF to text (poppler-utils), for the agent to read PDFs in a project (default: pdftotext on PATH) */
  pdftotext?: string
  /** LibreOffice (soffice), to import old Word files (.doc); null: not on this server */
  soffice?: string | null
  sandbox: 'bwrap' | 'none'
  dataDir: string
  assetsDir: string
  compileTimeoutMs?: number
  convertTimeoutMs?: number
  maxConcurrent?: number
  /** Python with matplotlib (scripts/setup-figures.sh); without it figures don't build */
  figurePython?: string | null
  /**
   * Fast preview for LuaTeX documents: a compile keeps page snapshots, and a later change is typeset
   * from the page before it, in about a second (see assets/tex/inktrace-snap.lua). Needs the bwrap
   * sandbox; on by default there.
   */
  fastPreview?: boolean
  /** seconds of typesetting between snapshots (default 1) */
  snapEvery?: number
  /**
   * Memory all documents' snapshots may hold together, in MB (default 30% of the machine's).
   * The most recently compiled document keeps its snapshots; the others go, oldest first.
   */
  previewMemoryMb?: number
  /** how long a preview may take before the full compile is left to answer (default 20 s) */
  previewTimeoutMs?: number
  /** documents that keep their snapshots at once (each holds memory; default 4) */
  maxSessions?: number
  /** a document's snapshots end after this long without use (default 20 minutes) */
  sessionIdleMs?: number
  log: (msg: string, extra?: Record<string, unknown>) => void
}

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  ms: number
}

export interface TexIssue {
  level: 'error' | 'warning' | 'badbox'
  file: string | null
  line: number | null
  message: string
  /** our own messages (not TeX's), translatable */
  i18n?: Msg
}

export interface CompileResult {
  ok: boolean
  hash: string
  pdf: string | null
  pdfBytes: number
  log: string
  issues: TexIssue[]
  ms: number
  at: string
  /** the program that ran, e.g. "lualatex-dev" */
  engine?: string
  cached?: boolean
  timedOut?: boolean
  /** a fingerprint of every page (fast preview: LuaTeX documents) */
  pages?: string[]
  /** the document asks for tagging, and this PDF was made without it (while editing) */
  draft?: boolean
  /** the tagged PDF of such a document (built in a folder of its own) */
  tagged?: boolean
}

/**
 * A change typeset from a snapshot: the pages that changed, on top of the PDF of the compile
 * the snapshots came from (`base`).
 */
export interface PreviewResult {
  id: string
  /** the hash of the document text it shows */
  hash: string
  /** the compile whose PDF it goes on top of */
  base: string
  /** a PDF with only the changed pages (null: no page changed) */
  pdf: string | null
  /** page `page` of the document is page `from` of `pdf` */
  pages: Array<{ page: number; from: number }>
  /** pages in the document now */
  total: number
  /** a fingerprint of every page now */
  fingerprints: string[]
  /** the snapshot it started from (0: the start of the document) */
  from: number
  ms: number
}

/** Why a change could not be previewed: the whole compile shows it instead. */
export type PreviewWhy = 'off' | 'engine' | 'no snapshots' | 'no change' | 'other change' | 'definition' | 'preamble' | 'failed'

interface Session {
  docId: string
  slot: string
  /** the build folder of its compile, and the folder TeX ran in (real paths) */
  dir: string
  cwd: string
  ctl: string
  kill: () => void
  hash: string
  main: string
  compiler: Compiler
  texts: Map<string, string>
  blobs: Map<string, string>
  pages: string[]
  pdfName: string
  /** memory its processes hold (MB, proportional share), measured after its compile */
  mb: number
  used: number
  busy: number
  retired: boolean
  timer: NodeJS.Timeout | null
  n: number
}

interface SnapMeta {
  n: number
  page: number
  open: Array<{ pos: number; path: string }>
  closed: Set<string>
}

const SNAP_LUA = 'tex/inktrace-snap.lua'
const MARK = '@@INKTRACE-EXIT'
/**
 * Changes near these are left to the whole compile: they can change what TeX remembers (macros,
 * category codes, lengths, files read) in ways the snapshots cannot compare.
 */
const RISKY = /\\(?:[egx]?def|let|futurelet|(?:re)?newcommand|providecommand|Declare\w*|(?:New|Renew|Provide)Document\w*|(?:re)?newenvironment|newtheorem|newif|(?:set|addto|step|refstep|new)counter|(?:set|addto|new)length|(?:new)?savebox|sbox|setbox|catcode|makeat(?:letter|other)|usepackage|RequirePackage|input|include|subimport|import|csname|expandafter|global|(?:char|count|dimen|skip|toks)def|every\w+|At(?:Begin|End)Document|AddToHook|directlua|luaexec|hypersetup|tikzset|pgfplotsset|definecolor|colorlet|setlist|setmainfont|fontspec|selectfont|newfontfamily)(?![a-zA-Z])/

/** files TeX writes that the next run reads: carried to the other build folder */
const CARRY = /\.(aux|bbl|bcf|toc|lof|lot|out|nav|snm|idx|ind|ilg|glo|gls|glg|ist|acn|acr|alg|xdy|thm|loa|lol|run\.xml)$/i

/**
 * The newest snapshot that has not read any changed text yet: each changed file is either
 * not opened at that point, or open and read only up to before its first changed byte.
 */
export function pickSnapshot(metas: SnapMeta[], edits: Array<{ path: string; a: number }>): SnapMeta | null {
  let best: SnapMeta | null = null
  for (const m of metas) {
    const ok = edits.every((e) => !m.closed.has(e.path) && m.open.every((o) => o.path !== e.path || o.pos - 1 <= e.a))
    if (ok && (!best || m.page > best.page || (m.page === best.page && m.n > best.n))) best = m
  }
  return best
}

export function parseMeta(text: string): SnapMeta | null {
  const n = Number(/^snap (\d+)$/m.exec(text)?.[1])
  const page = Number(/^page (\d+)$/m.exec(text)?.[1])
  if (!Number.isFinite(n) || !Number.isFinite(page)) return null
  const open: SnapMeta['open'] = []
  const closed = new Set<string>()
  for (const line of text.split('\n')) {
    let m = /^open (\d+) (.+)$/.exec(line)
    if (m) open.push({ pos: Number(m[1]), path: m[2] })
    m = /^closed (.+)$/.exec(line)
    if (m) closed.add(m[1])
  }
  return { n, page, open, closed }
}

/** First and last changed byte between two texts (UTF-8): the common prefix and suffix are left out. */
export function changedRange(before: string, after: string) {
  const a = Buffer.from(before)
  const b = Buffer.from(after)
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  let tail = 0
  while (tail < a.length - start && tail < b.length - start && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  return { a: start, oldEnd: a.length - tail, newEnd: b.length - tail, bytes: b }
}

export interface FigureBuild {
  ok: boolean
  /** what plot.py printed, and the error if it failed */
  log: string
  pdf: Buffer | null
  png: Buffer | null
  /** where the parts of the figure landed (the standard plot.py writes it) */
  layout: unknown | null
  ms: number
}

export interface ImportedProject {
  texts: Array<{ path: string; text: string }>
  blobs: Array<{ path: string; bytes: Buffer }>
  main: string
  compiler: Compiler
  warnings: string[]
}

const ENGINE_FLAG: Record<Compiler, string> = { xelatex: '-xelatex', pdflatex: '-pdf', lualatex: '-lualatex' }
const CAP = 1024 * 1024
/** a compile may run for this long by default (INKTRACE_COMPILE_TIMEOUT): a tagged LuaLaTeX paper takes a few passes of a minute each */
const COMPILE_TIMEOUT_MS = 480_000

/**
 * Tagging (`\DocumentMetadata{tagging=on}`: a PDF that screen readers can follow) makes each TeX
 * pass a third slower or more. While someone edits, such a document compiles as a draft without
 * it; the PDF they take away is tagged. Whether the main file asks for tagging:
 */
export function asksForTagging(mainText: string): boolean {
  const text = mainText.replace(/(^|[^\\])%.*$/gm, '$1')
  const at = text.search(/\\DocumentMetadata\s*\{/)
  if (at < 0) return false
  const open = text.indexOf('{', at)
  let end = open
  for (let depth = 0; end < text.length; end++) {
    if (text[end] === '{') depth++
    else if (text[end] === '}' && --depth === 0) break
  }
  const keys = text.slice(open + 1, end)
  return /\btagging\s*=\s*\{?\s*(on|draft)\b|\btagging-setup\b|\btestphase\s*=\s*(\{[^}]*|[^,]*)\b(latest|tagpdf|phase-)/.test(keys)
}

/** TeX run before a draft's main file: its \DocumentMetadata gets `tagging=off` last, and the last key wins */
const DRAFT_PRETEX = '\\let\\InkTraceDocumentMetadata\\DocumentMetadata\\def\\DocumentMetadata#1{\\InkTraceDocumentMetadata{#1,tagging=off}}'
/** the tagged builds of such a document live next to its own, under this suffix */
export const TAGGED = '.tagged'
/** fast: may keep fast-preview snapshots; draft: tagging off; tagged: the tagged build of a document that drafts */
type BuildKind = { fast: boolean; draft?: boolean; tagged?: boolean }

export class TexToolchain {
  private running = 0
  private queue: Array<() => void> = []
  private byDoc = new Map<string, { hash: string; promise: Promise<CompileResult> }>()
  /** the newest version of each document someone asked to compile: older waiting ones give way */
  private wanted = new Map<string, { hash: string; snap: Snapshot; blobs: BlobStore }>()
  private last = new Map<string, CompileResult>()
  private texRoot: string | null
  private sessions = new Map<string, Session>()
  private readonly fast: boolean
  private readonly snapLua: string
  private pdfTool: Promise<'qpdf' | 'poppler' | null> | null = null

  constructor(private cfg: TexConfig) {
    this.texRoot = cfg.texBin ? path.resolve(cfg.texBin, '..', '..') : null
    if (cfg.sandbox === 'none') cfg.log('tex sandbox disabled: tools run without isolation')
    this.snapLua = path.join(cfg.assetsDir, SNAP_LUA)
    this.fast = (cfg.fastPreview ?? cfg.sandbox === 'bwrap') && process.platform === 'linux' && existsSync(this.snapLua)
  }

  /** Whether a change to a LuaTeX document can be previewed from page snapshots. */
  get fastPreview() {
    return this.fast
  }

  /** End every document's snapshots (the server is stopping). */
  close() {
    for (const id of [...this.sessions.keys()]) this.endSession(id)
  }

  // ---------------------------------------------------------------- running
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    const max = this.cfg.maxConcurrent ?? 4
    if (this.running >= max) await new Promise<void>((r) => this.queue.push(r))
    this.running++
    try {
      return await fn()
    } finally {
      this.running--
      this.queue.shift()?.()
    }
  }

  private sandboxArgs(jobDir: string, ro: string[] = []): string[] {
    const a = ['--unshare-all', '--die-with-parent', '--new-session', '--clearenv']
    a.push('--ro-bind', '/usr', '/usr')
    for (const d of ['/bin', '/lib', '/lib64', '/sbin']) {
      if (!existsSync(d)) continue
      const st = lstatSync(d)
      if (st.isSymbolicLink()) a.push('--symlink', readlinkSync(d), d)
      else a.push('--ro-bind', d, d)
    }
    for (const d of ['/etc/fonts', '/etc/ld.so.cache', '/etc/alternatives', '/var/cache/fontconfig']) a.push('--ro-bind-try', d, d)
    if (this.texRoot) a.push('--ro-bind', this.texRoot, this.texRoot)
    const pandocRoot = path.resolve(path.dirname(this.cfg.pandoc), '..')
    if (path.isAbsolute(this.cfg.pandoc) && !pandocRoot.startsWith('/usr')) a.push('--ro-bind', pandocRoot, pandocRoot)
    // after /tmp: a folder of these may live under /tmp
    a.push('--tmpfs', '/tmp', '--proc', '/proc', '--dev', '/dev')
    for (const d of ro) if (d && path.isAbsolute(d) && !d.startsWith('/usr')) a.push('--ro-bind', d, d)
    a.push('--bind', jobDir, jobDir)
    return a
  }

  /**
   * Run a tool in `cwd` (which must be inside `jobDir`). With `keep`, what the tool started stays
   * alive after it finishes (a compile's snapshots): the result comes when the tool is done, and
   * `kill` ends everything it left.
   */
  run(cmd: string, args: string[], opts: { jobDir: string; cwd: string; timeoutMs: number; env?: Record<string, string>; ro?: string[]; keep?: boolean; cap?: number }): Promise<RunResult & { kill?: () => void }> {
    const env: Record<string, string> = {
      PATH: [this.cfg.texBin, '/usr/bin', '/bin'].filter(Boolean).join(':'),
      HOME: opts.jobDir,
      // LuaTeX's font loader needs a writable cache; the TeX tree is read-only in the sandbox.
      // Read the shared font index from the tree (built by scripts/setup-tex.sh), write per-job caches here.
      TEXMFVAR: path.join(opts.jobDir, '.texmf-var'),
      ...(this.texRoot ? { TEXMFCACHE: [path.join(this.texRoot, 'texmf-var'), path.join(opts.jobDir, '.texmf-var')].join(':') } : {}),
      LANG: 'C.UTF-8',
      LC_ALL: 'C.UTF-8',
      TMPDIR: '/tmp',
      openout_any: 'p',
      max_print_line: '10000',
      ...(opts.env ?? {}),
    }
    let file = cmd
    let argv = args
    if (opts.keep) {
      // the shell stays (and with it, in the sandbox, everything the tool left) until killed
      file = '/bin/sh'
      argv = ['-c', `"$@"; echo "${MARK} $?"; exec sleep 2147483647`, 'sh', cmd, ...args]
    }
    if (this.cfg.sandbox === 'bwrap') {
      const inner = [...this.sandboxArgs(opts.jobDir, opts.ro)]
      for (const [k, v] of Object.entries(env)) inner.push('--setenv', k, v)
      inner.push('--chdir', opts.cwd, '--', file, ...argv)
      file = 'prlimit'
      argv = ['--as=' + 6 * 1024 ** 3, '--cpu=600', '--fsize=' + 512 * 1024 ** 2, '--nofile=1024', '--', 'bwrap', ...inner]
    }
    const t0 = Date.now()
    return new Promise((resolve) => {
      const child = spawn(file, argv, {
        cwd: opts.cwd,
        env: this.cfg.sandbox === 'bwrap' ? { PATH: '/usr/bin:/bin' } : { ...process.env, ...env },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let tail = ''
      let settled = false
      const cap = opts.cap ?? CAP
      const kill = () => {
        try {
          process.kill(-child.pid!, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      // a character split between two chunks is decoded whole (Chinese is three bytes)
      const outText = new StringDecoder('utf8')
      const errText = new StringDecoder('utf8')
      child.stdout.on('data', (d: Buffer) => {
        const text = outText.write(d)
        if (stdout.length < cap) stdout += text
        if (!opts.keep || settled) return
        tail = (tail + text).slice(-400)
        const m = new RegExp(`(?:^|\\n)${MARK} (\\d+)\\n`).exec(tail)
        if (m) {
          settled = true
          clearTimeout(timer)
          resolve({ code: Number(m[1]), stdout: stdout.replace(new RegExp(`\\n?${MARK} \\d+\\n?$`), ''), stderr, timedOut, ms: Date.now() - t0, kill })
        }
      })
      child.stderr.on('data', (d: Buffer) => {
        if (stderr.length < cap) stderr += errText.write(d)
      })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        kill()
      }, opts.timeoutMs)
      const done = (code: number | null) => {
        clearTimeout(timer)
        if (settled) return
        settled = true
        resolve({ code, stdout, stderr, timedOut, ms: Date.now() - t0 })
      }
      child.on('error', (err) => {
        stderr += String(err)
        done(-1)
      })
      child.on('close', (code) => done(code))
    })
  }

  // ---------------------------------------------------------------- files
  /** Write a snapshot into dir; removes files it wrote before that are gone now. */
  private async materialize(dir: string, snap: Snapshot, blobs: BlobStore) {
    await mkdir(dir, { recursive: true })
    const manifestFile = path.join(dir, '.inktrace-files.json')
    let before: string[] = []
    try {
      before = JSON.parse(await readFile(manifestFile, 'utf8'))
    } catch {
      /* first build */
    }
    const now = new Set<string>()
    const target = (p: string) => {
      const safe = normalizePath(p)
      if (!safe || safe !== p || safe.startsWith('.inktrace')) return null
      const full = path.resolve(dir, safe)
      return full.startsWith(path.resolve(dir) + path.sep) ? full : null
    }
    for (const t of snap.texts) {
      const full = target(t.path)
      if (!full) continue
      now.add(t.path)
      await mkdir(path.dirname(full), { recursive: true })
      let same = false
      try {
        same = (await readFile(full, 'utf8')) === t.text
      } catch {
        /* new file */
      }
      if (!same) await writeFile(full, t.text)
    }
    for (const b of snap.blobs) {
      const full = target(b.path)
      if (!full) continue
      now.add(b.path)
      await mkdir(path.dirname(full), { recursive: true })
      const src = blobs.file(b.sha256)
      let same = false
      try {
        same = (await stat(full)).size === (await stat(src)).size && sha256(await readFile(full)) === b.sha256
      } catch {
        /* new file */
      }
      if (!same) await copyFile(src, full)
    }
    for (const p of before) {
      if (now.has(p)) continue
      const full = target(p)
      if (full) await rm(full, { force: true })
    }
    await writeFile(manifestFile, JSON.stringify([...now]))
  }

  // ---------------------------------------------------------------- compile
  lastResult(docId: string): CompileResult | null {
    return this.last.get(docId) ?? null
  }

  /**
   * Compile a snapshot. Same hash as the last result: returned from cache.
   * One compile per document at a time; callers asking for the same hash
   * share the running compile.
   *
   * `fast: false`: no fast-preview snapshots for this one (the agent's trial copies keep no session).
   * A document that asks for tagging compiles as a draft without it, unless `tagged`: a PDF to
   * take away, built in a folder of its own so neither undoes the other's files.
   */
  async compile(docId: string, snap: Snapshot, blobs: BlobStore, opts: { fast?: boolean; tagged?: boolean } = {}): Promise<CompileResult> {
    if (!asksForTagging(snap.texts.find((t) => t.path === snap.main)?.text ?? '')) return this.build(docId, snap, blobs, { fast: opts.fast !== false })
    if (opts.tagged) return this.build(docId + TAGGED, snap, blobs, { fast: false, tagged: true })
    return this.build(docId, snap, blobs, { fast: opts.fast !== false, draft: true })
  }

  private async build(docId: string, snap: Snapshot, blobs: BlobStore, how: BuildKind): Promise<CompileResult> {
    const hash = snapshotHash(snap)
    const last = this.last.get(docId)
    if (last && last.hash === hash && existsSync(last.pdf ?? '')) return { ...last, cached: true }
    const cur = this.byDoc.get(docId)
    if (cur) {
      if (cur.hash === hash) return cur.promise
      this.wanted.set(docId, { hash, snap, blobs })
      await cur.promise.catch(() => {})
      // a newer version came in while this one waited: compile that one (once) instead
      const want = this.wanted.get(docId)
      if (want && want.hash !== hash) return this.build(docId, want.snap, want.blobs, how)
      return this.build(docId, snap, blobs, how)
    }
    this.wanted.delete(docId)
    const promise = this.slot(() => this.doCompile(docId, snap, blobs, hash, how))
    this.byDoc.set(docId, { hash, promise })
    try {
      const res = await promise
      this.last.set(docId, res)
      return res
    } finally {
      this.byDoc.delete(docId)
    }
  }

  private async doCompile(docId: string, snap: Snapshot, blobs: BlobStore, hash: string, how: BuildKind): Promise<CompileResult> {
    const at = new Date().toISOString()
    const fail = (m: LocalMsg): CompileResult => ({ ok: false, hash, pdf: null, pdfBytes: 0, log: String(m), issues: [{ level: 'error', file: null, line: null, message: String(m), i18n: m.toJSON() }], ms: 0, at })
    if (!snap.main) return fail(L('没有找到主文件（需要一个含 \\documentclass 的 .tex 文件）'))
    const mainText = snap.texts.find((t) => t.path === snap.main)?.text ?? ''
    // the main file may ask for its engine (% !TeX program = lualatex-dev) or need one (\RequireLuaTeX)
    const eng = engineFor(mainText, snap.compiler)
    const root = path.join(this.cfg.dataDir, 'build', docId)
    // fast preview: two build folders in turn, so this compile never writes where the snapshots
    // of the last one read from; the files TeX wrote last time come along
    const fast = how.fast && this.fast && eng.compiler === 'lualatex'
    const draft = !!how.draft
    const live = this.sessions.get(docId)
    const slot = fast ? (live?.slot === '.slot-a' ? '.slot-b' : '.slot-a') : ''
    const jobDir = slot ? path.join(root, slot) : root
    if (slot) await carryOver(live?.dir ?? root, jobDir, snap)
    await this.materialize(jobDir, snap, blobs)
    // run where the main file's paths resolve (project root or its own folder); the other one is searched too
    const cwdRel = compileDir(snap.main, mainText, [...snap.texts.map((t) => t.path), ...snap.blobs.map((b) => b.path)])
    const cwd = path.join(jobDir, cwdRel)
    const mainDirRel = path.posix.dirname(snap.main) === '.' ? '' : path.posix.dirname(snap.main)
    const also = path.join(jobDir, cwdRel === mainDirRel ? '' : mainDirRel)
    const search = `.:${also}/:`
    const base = path.posix.basename(snap.main).replace(/\.tex$/i, '')
    const pdfFile = path.join(cwd, base + '.pdf')
    const logFile = path.join(cwd, base + '.log')
    await rm(pdfFile, { force: true })
    const latexmk = this.cfg.texBin ? path.join(this.cfg.texBin, 'latexmk') : 'latexmk'
    const dev = eng.dev && (!this.cfg.texBin || existsSync(path.join(this.cfg.texBin, eng.compiler + '-dev')))
    const program = eng.compiler + (dev ? '-dev' : '')
    const ctl = path.join(jobDir, '.inktrace', 'ctl')
    if (fast) {
      await rm(path.join(jobDir, '.inktrace'), { recursive: true, force: true })
      await mkdir(ctl, { recursive: true })
    }
    // %P: a draft's TeX code first, then the main file (%S alone otherwise)
    const engineCmd = fast || dev || draft ? [`-${eng.compiler}=${program}${fast ? ` --lua="${this.snapLua}"` : ''} %O ${draft ? '%P' : '%S'}`] : []
    const r = await this.run(
      latexmk,
      [ENGINE_FLAG[eng.compiler], ...engineCmd, ...(draft ? ['-pretex=' + DRAFT_PRETEX] : []), '-norc', '-f', '-g', '-interaction=nonstopmode', '-file-line-error', '-synctex=1', '-no-shell-escape', path.posix.relative(cwdRel || '.', snap.main)],
      {
        jobDir,
        cwd,
        env: { TEXINPUTS: search, BIBINPUTS: search, BSTINPUTS: search, ...(fast ? { SNAP_CTL: ctl, SNAP_EVERY: String(this.cfg.snapEvery ?? 1) } : {}) },
        timeoutMs: this.cfg.compileTimeoutMs ?? COMPILE_TIMEOUT_MS,
        // all of latexmk's output, TeX's included: which passes it ran, and why, is spread through it
        cap: 16 * 1024 * 1024,
        ...(fast ? { keep: true, ro: [path.dirname(this.snapLua)] } : {}),
      },
    )
    let log = ''
    try {
      log = await readFile(logFile, 'utf8')
    } catch {
      log = (r.stdout + '\n' + r.stderr).slice(-20000)
    }
    const issues = parseLog(log, snap.main, cwdRel)
    if (r.timedOut) {
      const m = L('编译超时（{0} 秒）', Math.round((this.cfg.compileTimeoutMs ?? COMPILE_TIMEOUT_MS) / 1000))
      issues.unshift({ level: 'error', file: null, line: null, message: String(m), i18n: m.toJSON() })
    }
    let pdf: string | null = null
    let pdfBytes = 0
    try {
      const st = await stat(pdfFile)
      if (st.size > 0) {
        const outDir = path.join(this.cfg.dataDir, 'pdf', docId)
        await mkdir(outDir, { recursive: true })
        pdf = path.join(outDir, hash.replace(/[^0-9a-z]/gi, '') + '.pdf')
        await copyFile(pdfFile, pdf)
        pdfBytes = st.size
        // keep SyncTeX next to its PDF: a point on the page leads back to a file and line
        const sync = path.join(cwd, base + '.synctex.gz')
        if (existsSync(sync)) await copyFile(sync, pdf.replace(/\.pdf$/, '.synctex.gz'))
        // and its .aux: the pages and numbers of labels, for a Word export of the same text
        const aux = path.join(cwd, base + '.aux')
        if (existsSync(aux)) await copyFile(aux, pdf.replace(/\.pdf$/, '.aux'))
        await pruneDir(outDir, 12)
      }
    } catch {
      /* no pdf */
    }
    if (!pdf && !issues.some((i) => i.level === 'error')) {
      const tail = (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')
      const m = L('编译没有生成 PDF')
      issues.unshift(tail ? { level: 'error', file: null, line: null, message: tail } : { level: 'error', file: null, line: null, message: String(m), i18n: m.toJSON() })
    }
    const res: CompileResult = {
      ok: !!pdf && !issues.some((i) => i.level === 'error'),
      hash,
      pdf,
      pdfBytes,
      log: log.slice(-200_000),
      issues,
      ms: r.ms,
      at,
      engine: program,
      ...(r.timedOut ? { timedOut: true } : {}),
      ...(draft ? { draft: true } : {}),
      ...(how.tagged ? { tagged: true } : {}),
    }
    if (fast) {
      // the run's snapshots become this document's: the next change is typeset from them
      const pages = parsePages(await readFile(path.join(ctl, 'pages'), 'utf8').catch(() => ''))
      const done = Number((await readFile(path.join(ctl, 'done'), 'utf8').catch(() => '')).trim())
      if (pages.length) res.pages = pages
      if (r.kill && pdf && done > 0 && pages.length === done) {
        this.adopt({
          docId,
          slot,
          dir: realpathSync(jobDir),
          cwd: realpathSync(cwd),
          ctl,
          kill: r.kill,
          hash,
          main: snap.main,
          compiler: snap.compiler,
          texts: new Map(snap.texts.map((t) => [t.path, t.text])),
          blobs: new Map(snap.blobs.map((b) => [b.path, b.sha256])),
          pages,
          pdfName: base + '.pdf',
          mb: 0,
          used: Date.now(),
          busy: 0,
          retired: false,
          timer: null,
          n: 0,
        })
      } else r.kill?.()
    }
    const runs = latexmkRuns(r.stdout + '\n' + r.stderr)
    this.cfg.log('compile', {
      docId,
      engine: program,
      ...(draft ? { draft: true } : {}),
      ...(how.tagged ? { tagged: true } : {}),
      ok: res.ok,
      ms: r.ms,
      // TeX passes, and each step latexmk took with what made it run (a changed .aux, a missing .bbl ...)
      passes: runs.passes,
      runs: runs.runs.map((x) => x.rule + (x.why.length ? ' ← ' + x.why.slice(0, 4).join(', ') + (x.why.length > 4 ? ` +${x.why.length - 4}` : '') : '')),
      ...(runs.unstable ? { unstable: true } : {}),
      issues: issues.length,
      pdfBytes,
      code: r.code,
      ...(fast ? { snapshots: this.sessions.get(docId)?.hash === hash } : {}),
    })
    return res
  }

  /**
   * Where a point of a compiled PDF comes from (SyncTeX): `page` from 1, `x`
   * and `y` in PDF points from the top left. Null when nothing there maps to
   * a file of the project (a class file, an empty margin).
   */
  async sourceAt(docId: string, hash: string, page: number, x: number, y: number): Promise<{ path: string; line: number; column: number } | null> {
    const outDir = path.join(this.cfg.dataDir, 'pdf', docId)
    const name = hash.replace(/[^0-9a-z]/gi, '')
    const pdf = path.join(outDir, name + '.pdf')
    if (!name || !existsSync(pdf) || !existsSync(path.join(outDir, name + '.synctex.gz'))) return null
    const bin = this.cfg.texBin ? path.join(this.cfg.texBin, 'synctex') : 'synctex'
    const r = await this.run(bin, ['edit', '-o', `${page}:${x.toFixed(2)}:${y.toFixed(2)}:${pdf}`], { jobDir: outDir, cwd: outDir, timeoutMs: 15_000 })
    const input = /^Input:(.+)$/m.exec(r.stdout)?.[1]?.trim()
    const line = Number(/^Line:(-?\d+)$/m.exec(r.stdout)?.[1])
    const column = Number(/^Column:(-?\d+)$/m.exec(r.stdout)?.[1] ?? -1)
    if (!input || !(line > 0)) return null
    // the build folder holds the project's files under their own paths (fast preview: in .slot-a or .slot-b)
    const jobDir = realpathOr(path.join(this.cfg.dataDir, 'build', docId))
    const rel = path.relative(jobDir, path.resolve(jobDir, input)).replace(/^\.slot-[ab][\\/]/, '')
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
    return { path: rel.split(path.sep).join('/'), line, column }
  }

  // ---------------------------------------------------------------- fast preview
  private adopt(s: Session) {
    const old = this.sessions.get(s.docId)
    this.sessions.set(s.docId, s)
    if (old) this.retire(old)
    this.touch(s)
    void this.budget(s)
  }

  /**
   * Snapshots hold memory (a long tagged paper: a GB or two). Keep the newest document's; drop
   * the others, oldest first, beyond the budget or the number of documents; drop all when the
   * machine runs short.
   */
  private async budget(newest: Session) {
    newest.mb = await processMemory(newest.dir)
    const limit = this.cfg.previewMemoryMb ?? Math.round((totalmem() / 2 ** 20) * 0.3)
    const max = this.cfg.maxSessions ?? 4
    const others = [...this.sessions.values()].filter((x) => x !== newest).sort((a, b) => a.used - b.used)
    let total = newest.mb + others.reduce((n, x) => n + x.mb, 0)
    for (const x of others) {
      if (total <= limit && this.sessions.size <= max) break
      total -= x.mb
      this.endSession(x.docId)
    }
    this.cfg.log('preview snapshots', { docId: newest.docId, mb: newest.mb, totalMb: total, limitMb: limit })
    const free = await availableMb()
    if (free !== null && free < 700) {
      this.cfg.log('preview snapshots dropped: memory is short', { availableMb: free })
      for (const id of [...this.sessions.keys()]) this.endSession(id)
    }
  }

  private touch(s: Session) {
    s.used = Date.now()
    if (s.timer) clearTimeout(s.timer)
    s.timer = setTimeout(() => this.sessions.get(s.docId) === s && this.endSession(s.docId), this.cfg.sessionIdleMs ?? 20 * 60_000)
    s.timer.unref()
  }

  /** A session that is no longer the document's: ends once no preview is using it. */
  private retire(s: Session) {
    s.retired = true
    if (s.timer) clearTimeout(s.timer)
    if (!s.busy) s.kill()
  }

  endSession(docId: string) {
    const s = this.sessions.get(docId)
    if (!s) return
    this.sessions.delete(docId)
    this.retire(s)
  }

  /**
   * Typeset a change from the document's snapshots: about a second instead of a whole compile.
   * Null when it cannot (no snapshots, another engine, a changed image or package file, or a
   * change before the first snapshot); the full compile answers then.
   */
  async quick(docId: string, snap: Snapshot): Promise<PreviewResult | null> {
    const r = await this.preview(docId, snap)
    return typeof r === 'string' ? null : r
  }

  /** As quick(), or why not: one of PreviewWhy. */
  async preview(docId: string, snap: Snapshot): Promise<PreviewResult | PreviewWhy> {
    if (!this.fast) return 'off'
    const s = this.sessions.get(docId)
    if (!s || s.retired) return this.last.get(docId)?.engine?.startsWith('lualatex') === false ? 'engine' : 'no snapshots'
    const t0 = Date.now()
    const hash = snapshotHash(snap)
    if (hash === s.hash) return 'no change'
    // why a change goes to the whole compile instead (in the log, to see how often)
    const skip = <R extends PreviewWhy>(reason: string, why: R) => (this.cfg.log('preview skipped', { docId, reason }), why)
    if (snap.main !== s.main || snap.compiler !== s.compiler) return skip('main file or compiler', 'other change')
    if (snap.texts.length !== s.texts.size || snap.blobs.length !== s.blobs.size) return skip('files added or removed', 'other change')
    if (snap.blobs.some((b) => s.blobs.get(b.path) !== b.sha256)) return skip('a binary file changed', 'other change')
    const edits: Array<{ path: string; a: number; oldEnd: number; newEnd: number; bytes: Buffer }> = []
    for (const t of snap.texts) {
      const before = s.texts.get(t.path)
      if (before === undefined) return skip('files renamed', 'other change')
      if (before === t.text) continue
      const r = changedRange(before, t.text)
      // the change with some text around it, before and after: no definitions there
      const near = (text: Buffer, end: number) => text.subarray(Math.max(0, r.a - 80), Math.min(text.length, end + 80)).toString('utf8')
      if (RISKY.test(near(Buffer.from(before), r.oldEnd)) || RISKY.test(near(r.bytes, r.newEnd))) return skip('a definition near the change', 'definition')
      edits.push({ path: path.join(s.dir, t.path), ...r })
    }
    if (!edits.length) return 'no change'
    const metas: SnapMeta[] = []
    for (const f of await readdir(s.ctl).catch(() => [] as string[])) {
      if (!/^snap-\d+\.meta$/.test(f)) continue
      const m = parseMeta(await readFile(path.join(s.ctl, f), 'utf8').catch(() => ''))
      if (m) metas.push(m)
    }
    const from = pickSnapshot(metas, edits)
    if (!from) return metas.length ? skip('the change is before the first snapshot', 'preamble') : skip('no snapshots', 'no snapshots')

    s.busy++
    this.touch(s)
    const id = `${Date.now().toString(36)}${(++s.n).toString(36)}`
    const dir = path.join(s.dir, '.inktrace', 'r-' + id)
    try {
      await mkdir(dir, { recursive: true })
      const lines = [`resume ${dir}`]
      for (const [i, e] of edits.entries()) {
        const file = path.join(dir, `edit-${i}`)
        await writeFile(file, e.bytes)
        lines.push(['file', e.a, e.oldEnd, e.newEnd, file, e.path].join('\t'))
      }
      // the snapshot waits on its pipe; if it is gone, opening fails at once instead of hanging
      let fh
      try {
        fh = await open(path.join(s.ctl, `snap-${from.n}.fifo`), constants.O_WRONLY | constants.O_NONBLOCK)
      } catch {
        this.endSession(docId)
        return skip('the snapshot is gone', 'no snapshots')
      }
      await fh.write(lines.join('\n') + '\n')
      await fh.close()
      const limit = t0 + (this.cfg.previewTimeoutMs ?? 20_000)
      let status = ''
      while (Date.now() < limit) {
        status = await readFile(path.join(dir, 'status'), 'utf8').catch(() => '')
        if (/^(finished|error) /m.test(status)) break
        await new Promise((r) => setTimeout(r, 25))
      }
      if (!/^finished /m.test(status)) {
        // too slow, or it failed: the full compile answers; this run stops at its next page
        await writeFile(path.join(dir, 'stop'), '').catch(() => {})
        this.cfg.log('preview failed', { docId, from: from.page, status: status.trim().split('\n').pop() ?? 'timeout' })
        return 'failed'
      }
      const typeset = new Map<number, string>()
      for (const m of status.matchAll(/^page (\d+) (\S+) /gm)) typeset.set(Number(m[1]), m[2])
      const realigned = Number(/^realigned (\d+) /m.exec(status)?.[1] ?? 0)
      const last = Number(/^finished \S+ (\d+)/m.exec(status)?.[1] ?? 0)
      const total = realigned ? s.pages.length : last
      const fingerprints: string[] = []
      for (let p = 1; p <= total; p++) fingerprints.push(p > from.page && typeset.has(p) ? typeset.get(p)! : s.pages[p - 1] ?? '')
      const changed = fingerprints.map((f, i) => i + 1).filter((p) => p > from.page && fingerprints[p - 1] !== s.pages[p - 1])
      let pdf: string | null = null
      let pages: PreviewResult['pages'] = []
      if (changed.length) {
        const out = await this.pickPages(path.join(dir, s.pdfName), changed, dir)
        if (!out) return skip('the preview wrote no PDF', 'failed')
        const target = path.join(this.cfg.dataDir, 'pdf', docId, 'preview')
        await mkdir(target, { recursive: true })
        pdf = path.join(target, id + '.pdf')
        await rename(out.file, pdf).catch(async () => copyFile(out.file, pdf!))
        await pruneDir(target, 6)
        pages = changed.map((page, i) => ({ page, from: out.whole ? page : i + 1 }))
      }
      const res: PreviewResult = { id, hash, base: s.hash, pdf, pages, total, fingerprints, from: from.page, ms: Date.now() - t0 }
      this.cfg.log('preview', { docId, from: from.page, changed: changed.length, total, ms: res.ms })
      return res
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      s.busy--
      if (s.retired && !s.busy) s.kill()
    }
  }

  /**
   * A PDF of just these pages of `pdf` (qpdf, or poppler's pdfseparate and pdfunite), made in the
   * sandbox; without either tool, the whole PDF (`whole`) and the viewer takes the pages it needs.
   */
  private async pickPages(pdf: string, pages: number[], dir: string): Promise<{ file: string; whole: boolean } | null> {
    if (!existsSync(pdf)) return null
    this.pdfTool ??= (async () => (existsSync('/usr/bin/qpdf') ? 'qpdf' : existsSync('/usr/bin/pdfseparate') && existsSync('/usr/bin/pdfunite') ? 'poppler' : null))()
    const tool = await this.pdfTool
    const out = path.join(dir, 'pages.pdf')
    if (tool === 'qpdf') {
      const r = await this.run('/usr/bin/qpdf', ['--empty', '--pages', pdf, pages.join(','), '--', out], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
      if (r.code === 0 || (r.code === 3 && existsSync(out))) return { file: out, whole: false }
    } else if (tool === 'poppler') {
      const one: string[] = []
      for (const p of pages) {
        const f = path.join(dir, `p-${p}.pdf`)
        const r = await this.run('/usr/bin/pdfseparate', ['-f', String(p), '-l', String(p), pdf, f], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
        if (r.code !== 0) return { file: pdf, whole: true }
        one.push(f)
      }
      if (one.length === 1) return { file: one[0], whole: false }
      const r = await this.run('/usr/bin/pdfunite', [...one, out], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
      if (r.code === 0) return { file: out, whole: false }
    }
    return { file: pdf, whole: true }
  }

  /** The text of each page of a PDF (poppler's pdftotext, in the sandbox); null without it. */
  async pageTexts(pdf: string): Promise<string[] | null> {
    if (!existsSync(pdf) || !existsSync('/usr/bin/pdftotext')) return null
    const dir = path.dirname(pdf)
    const r = await this.run('/usr/bin/pdftotext', ['-enc', 'UTF-8', pdf, '-'], { jobDir: dir, cwd: dir, timeoutMs: 30_000 })
    if (r.code !== 0) return null
    const pages = r.stdout.split('\f')
    if (pages.length && !pages[pages.length - 1].trim()) pages.pop()
    return pages
  }

  // ---------------------------------------------------------------- figures
  get figuresReady() {
    return !!this.cfg.figurePython
  }
  /**
   * Run a figure's plot.py on its folder's files, in the sandbox. It writes
   * <name>.pdf; with INKTRACE_PREVIEW it also writes a PNG and the layout.
   */
  async buildFigure(name: string, files: Array<{ path: string; bytes: Buffer }>, opts: { preview?: boolean } = {}): Promise<FigureBuild> {
    const py = this.cfg.figurePython
    if (!py) return { ok: false, log: String(L('这台服务器没有装图表工具（scripts/setup-figures.sh）')), pdf: null, png: null, layout: null, ms: 0 }
    return this.slot(async () => {
      const jobDir = path.join(this.cfg.dataDir, 'jobs', `fig-${randomBytes(6).toString('hex')}`)
      const dir = path.join(jobDir, 'figures', name)
      try {
        await mkdir(dir, { recursive: true })
        for (const f of files) {
          const full = path.resolve(dir, f.path)
          if (!full.startsWith(dir + path.sep)) continue
          await mkdir(path.dirname(full), { recursive: true })
          await writeFile(full, f.bytes)
        }
        // the font list built by setup-figures.sh, so a build doesn't scan the fonts again
        const home = path.resolve(py, '..', '..', '..')
        const mpl = path.join(jobDir, '.mpl')
        await mkdir(mpl, { recursive: true })
        for (const f of await readdir(path.join(home, 'mplconfig')).catch(() => [] as string[])) if (f.endsWith('.json')) await copyFile(path.join(home, 'mplconfig', f), path.join(mpl, f))
        const preview = path.join(jobDir, 'preview.png')
        const r = await this.run(py, ['plot.py'], {
          jobDir,
          cwd: dir,
          timeoutMs: 90_000,
          ro: [home],
          env: { MPLCONFIGDIR: mpl, PYTHONDONTWRITEBYTECODE: '1', MPLBACKEND: 'agg', ...(opts.preview ? { INKTRACE_PREVIEW: preview } : {}) },
        })
        const read = (f: string) => readFile(f).catch(() => null)
        const pdf = await read(path.join(dir, name + '.pdf'))
        const png = opts.preview ? await read(preview) : null
        let layout: unknown = null
        try {
          layout = opts.preview ? JSON.parse(await readFile(preview.replace(/\.png$/, '.json'), 'utf8')) : null
        } catch {
          /* custom code without a layout */
        }
        let log = (r.stdout + (r.stderr ? '\n' + r.stderr : '')).trim()
        if (r.timedOut) log += '\n' + String(L('图表生成超时（{0} 秒）', 90))
        else if (!pdf && r.code === 0) log += '\n' + String(L('plot.py 运行完了，但没有写出 {0}.pdf', name))
        const ok = r.code === 0 && !!pdf
        this.cfg.log('figure', { name, ok, ms: r.ms })
        return { ok, log: log.slice(-6000), pdf, png, layout, ms: r.ms }
      } finally {
        await rm(jobDir, { recursive: true, force: true })
      }
    })
  }

  /**
   * A large scan made smaller for a document: at most 2480 pixels on its long side (A4 at 300
   * dpi), JPEG; a PNG with transparency stays PNG. Needs the figure Python (it has Pillow);
   * without it, or when it would not be smaller, the bytes come back as they were.
   */
  async compressImage(bytes: Buffer, mime: string): Promise<{ bytes: Buffer; mime: string }> {
    const py = this.cfg.figurePython
    if (!py || !/^image\/(jpeg|png)$/.test(mime) || bytes.length < 1_500_000) return { bytes, mime }
    const jobDir = path.join(this.cfg.dataDir, 'jobs', `img-${randomBytes(6).toString('hex')}`)
    try {
      await mkdir(jobDir, { recursive: true })
      await writeFile(path.join(jobDir, 'in'), bytes)
      await writeFile(
        path.join(jobDir, 'shrink.py'),
        [
          'from PIL import Image',
          'im = Image.open("in")',
          'im.thumbnail((2480, 2480))',
          'if im.mode in ("RGBA", "LA", "P") and "transparency" in im.info or im.mode in ("RGBA", "LA"):',
          '    im.save("out.png", optimize=True)',
          'else:',
          '    im.convert("RGB").save("out.jpg", quality=85, optimize=True)',
        ].join('\n'),
      )
      const home = path.resolve(py, '..', '..', '..')
      await this.run(py, ['shrink.py'], { jobDir, cwd: jobDir, timeoutMs: 60_000, ro: [home], env: { PYTHONDONTWRITEBYTECODE: '1' } })
      for (const [f, m] of [['out.jpg', 'image/jpeg'], ['out.png', 'image/png']] as const) {
        const out = await readFile(path.join(jobDir, f)).catch(() => null)
        if (out && out.length < bytes.length) return { bytes: out, mime: m }
      }
      return { bytes, mime }
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }

  /** this server can turn an old Word file (.doc) into a .docx */
  get docReady() {
    return !!this.cfg.soffice
  }
  /** An old Word file (.doc) as a .docx, by LibreOffice, in the sandbox. */
  async docToDocx(doc: Buffer): Promise<Buffer> {
    if (!this.cfg.soffice) throw new MsgError(L('这台服务器没有装 LibreOffice，不能导入旧版 .doc：请在 Word 或 WPS 里另存为 .docx 再导入；也可以把 .doc 放进项目，agent 能读它的文字'))
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'doc-' + randomBytes(6).toString('hex'))
    await mkdir(jobDir, { recursive: true })
    try {
      await writeFile(path.join(jobDir, 'in.doc'), doc)
      // LibreOffice reads part of its setup from /etc/libreoffice: it is shown in the sandbox too
      const ro = existsSync('/etc/libreoffice') ? ['/etc/libreoffice'] : []
      const r = await this.run(this.cfg.soffice, ['-env:UserInstallation=file://' + path.join(jobDir, 'lo'), '--headless', '--norestore', '--convert-to', 'docx', '--outdir', jobDir, 'in.doc'], { jobDir, cwd: jobDir, ro, timeoutMs: this.cfg.convertTimeoutMs ? this.cfg.convertTimeoutMs * 3 : 240_000 })
      const out = await readFile(path.join(jobDir, 'in.docx')).catch(() => null)
      if (!out) throw new MsgError(L('转换 .doc 失败：{0}', ((r.timedOut ? 'timed out' : r.stderr || r.stdout) || `exit ${r.code}`).trim().slice(0, 300)))
      return out
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------- import
  /**
   * Pictures Word keeps as Windows metafiles (EMF, WMF: drawings, some scans) TeX cannot read, and
   * one stops the whole document compiling: they become PDFs (LibreOffice), drawn in the box Word
   * gave them without stretching; without LibreOffice, or if it fails, a note where each was.
   */
  private async windowsPictures(jobDir: string, out: string, cjk: boolean) {
    const found: string[] = []
    const walk = async (rel: string) => {
      for (const e of await readdir(path.join(out, rel), { withFileTypes: true }).catch(() => [])) {
        const p = rel ? `${rel}/${e.name}` : e.name
        if (e.isDirectory()) await walk(p)
        else if (/\.(emf|wmf)$/i.test(e.name)) found.push(p)
      }
    }
    await walk('')
    if (!found.length) return
    const converted = new Set<string>()
    if (this.cfg.soffice) {
      const ro = existsSync('/etc/libreoffice') ? ['/etc/libreoffice'] : []
      for (const dir of new Set(found.map((f) => path.posix.dirname(f)))) {
        const names = found.filter((f) => path.posix.dirname(f) === dir).map((f) => path.posix.basename(f))
        await this.run(this.cfg.soffice, ['-env:UserInstallation=file://' + path.join(jobDir, 'lo'), '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', '.', ...names], { jobDir, cwd: path.join(out, dir), ro, timeoutMs: 240_000 })
        for (const n of names) if (existsSync(path.join(out, dir, n.replace(/\.(emf|wmf)$/i, '.pdf')))) converted.add(`${dir}/${n}`)
      }
    }
    const texFile = path.join(out, 'main.tex')
    let tex = await readFile(texFile, 'utf8')
    for (const f of found) {
      const esc = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      tex = tex.replace(new RegExp(`\\\\includegraphics(\\[[^\\]]*\\])?\\{${esc}\\}`, 'g'), (_m, opt: string | undefined) =>
        converted.has(f)
          ? `\\includegraphics${opt ? opt.replace(/\]$/, ',keepaspectratio]') : ''}{${f.replace(/\.(emf|wmf)$/i, '.pdf')}}`
          : `\\fbox{${cjk ? '图片' : 'Picture'} \\detokenize{${path.posix.basename(f)}}${cjk ? '：这种格式（Windows 图元文件）转换不了' : ': this format (a Windows metafile) could not be converted'}}`,
      )
      await rm(path.join(out, f), { force: true })
    }
    await writeFile(texFile, tex)
  }

  async docxToLatex(docx: Buffer): Promise<ImportedProject> {
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'import-' + randomBytes(6).toString('hex'))
    await mkdir(jobDir, { recursive: true })
    try {
      let xml = ''
      let styles = ''
      try {
        const parts = unzipSync(new Uint8Array(docx), { filter: (f) => f.name === 'word/document.xml' || f.name === 'word/styles.xml' })
        xml = Buffer.from(parts['word/document.xml'] ?? new Uint8Array()).toString('utf8')
        styles = Buffer.from(parts['word/styles.xml'] ?? new Uint8Array()).toString('utf8')
      } catch {
        throw new MsgError(L('这不是有效的 DOCX 文件'))
      }
      if (!xml) throw new MsgError(L('DOCX 里没有正文（word/document.xml）'))
      // the document's language: by script, and for Latin script by what Word recorded (w:lang)
      const words = xml.replace(/<w:instrText[^>]*>[\s\S]*?<\/w:instrText>/g, '').replace(/<[^>]+>/g, ' ')
      const wordLangs = [...(styles + xml).matchAll(/<w:lang\b[^>]*\bw:val="([^"]+)"/g)].map((m) => m[1])
      const lang = texLang(docxLanguage(words, wordLangs))
      const cjk = lang.docclass === 'ctexart'
      const langVars = cjk || lang.code === 'en'
        ? []
        : ['-V', `langclass=${lang.docclass}`, '-V', `langoptions=${lang.classOptions}`, '-V', `langpreamble=${lang.preamble}`, '-V', `langstrike=${strikePackages(lang)}`]
      await writeFile(path.join(jobDir, 'source.docx'), docx)
      await copyFile(path.join(this.cfg.assetsDir, 'pandoc', 'inktrace.latex'), path.join(jobDir, 'inktrace.latex'))
      await copyFile(path.join(this.cfg.assetsDir, 'pandoc', 'import.lua'), path.join(jobDir, 'import.lua'))
      const out = path.join(jobDir, 'out')
      await mkdir(out)
      const r = await this.run(
        this.cfg.pandoc,
        [
          '../source.docx', '-f', 'docx', '-t', 'latex-smart', '-s', '--wrap=none',
          '--template=../inktrace.latex', '--lua-filter=../import.lua', '--track-changes=accept',
          '--extract-media=figures', ...(cjk ? ['-V', 'cjk=1'] : langVars), '-o', 'main.tex',
        ],
        { jobDir, cwd: out, timeoutMs: this.cfg.convertTimeoutMs ?? 60_000 },
      )
      if (r.code !== 0) throw new MsgError(L('pandoc 转换失败：{0}', (r.stderr || r.stdout).trim().slice(0, 300)))
      const res: ImportedProject = { texts: [], blobs: [], main: 'main.tex', compiler: cjk ? 'xelatex' : langVars.length ? lang.compiler : 'pdflatex', warnings: r.stderr.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 50) }
      await this.windowsPictures(jobDir, out, cjk)
      await collect(out, '', res)
      return res
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }

  /**
   * A file people put in a project, as text for the agent to read: Word and OpenDocument as
   * LaTeX (the body only), a PDF as its text.
   */
  async readableText(kind: 'docx' | 'odt' | 'pdf' | 'doc', bytes: Buffer): Promise<string> {
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'read-' + randomBytes(6).toString('hex'))
    await mkdir(jobDir, { recursive: true })
    try {
      await writeFile(path.join(jobDir, 'in.' + kind), bytes)
      const how = { jobDir, cwd: jobDir, timeoutMs: this.cfg.convertTimeoutMs ?? 60_000, cap: 8 * 1024 * 1024 }
      const r =
        kind === 'pdf'
          ? await this.run(this.cfg.pdftotext ?? 'pdftotext', ['-layout', '-enc', 'UTF-8', 'in.pdf', '-'], how)
          : kind === 'doc'
            ? // an old Word file: its text, table cells ending in tabs (the system's Python reads it; no office suite needed)
              await copyFile(path.join(this.cfg.assetsDir, 'doctext.py'), path.join(jobDir, 'doctext.py')).then(() => this.run('python3', ['-I', 'doctext.py', 'in.doc'], how))
          : await this.run(this.cfg.pandoc, ['in.' + kind, '-f', kind, '-t', 'latex', '--wrap=none', ...(kind === 'docx' ? ['--track-changes=accept'] : [])], how)
      // said to the agent, in English like the rest of what it reads
      if (r.code !== 0) throw new Error((r.timedOut ? 'timed out' : (r.stderr || r.stdout).trim().slice(0, 300)) || `exit ${r.code}`)
      return r.stdout
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }

  // ---------------------------------------------------------------- export
  /**
   * Word from the LaTeX, as close to the PDF as pandoc allows: page references and numbers come
   * from the typeset run (`aux`), so a scoring index shows its pages; PDF scans become their pages
   * as pictures; signatures and seals are pictures; \newpage is a page break; a table of contents
   * is Word's own.
   */
  async latexToDocx(docId: string, snap: Snapshot, blobs: BlobStore, referenceDoc: string | null, opts: { aux?: string | null } = {}): Promise<string> {
    if (!snap.main) throw new MsgError(L('没有找到主文件'))
    const jobDir = path.join(this.cfg.dataDir, 'jobs', `docx-${docId}-${randomBytes(4).toString('hex')}`)
    try {
      const labels = auxLabels(opts.aux ?? '')
      const word = { ...snap, texts: snap.texts.map((t) => ({ ...t })) }
      // a bid: pandoc cannot expand its commands, so each volume gets them written out, with the pages
      const text = (p: string) => word.texts.find((t) => t.path === p)?.text
      const info = text(BID_INFO)
      const data = info === undefined ? null : {
        info: readInfo(parseJson(info).value),
        prices: text(BID_PRICES) === undefined ? null : readPrices(parseJson(text(BID_PRICES)!).value),
        reqs: text(BID_REQUIREMENTS) === undefined ? null : readRequirements(parseJson(text(BID_REQUIREMENTS)!).value),
      }
      // (a bid/fields.tex of the project's own is left to pandoc)
      const own = text(BID_FIELDS)
      const bid = data && (own === undefined || own === fieldsTex(data.info, data.prices, data.reqs)) ? data : null
      const pages = (id: string) => {
        const a = labels.get('req:' + id)?.page
        const b = labels.get('req:' + id + '-end')?.page
        return a ? (b && b !== a ? `P${a}–${b}` : `P${a}`) : '/'
      }
      const pdfs = new Set<string>()
      for (const t of word.texts) {
        if (!/\.tex$/i.test(t.path)) continue
        if (bid && t.path !== BID_FIELDS) t.text = bidForWord(t.text, bid.info, bid.prices, bid.reqs, pages)
        t.text = outsideVerb(t.text, (s) =>
          plainTableSpecs(s)
            .replace(/\\pageref\*?\{([^}]+)\}/g, (m, k) => labels.get(k)?.page ?? m)
            .replace(/\\(?:auto|c|C)?ref\*?\{([^}]+)\}/g, (m, k) => labels.get(k)?.num ?? m)
            .replace(/\\(?:BidMaterial|includepdf)(?:\[[^\]]*\])?\{([^}]+\.pdf)\}/gi, (_m, p) => (pdfs.add(p), `\\INKPDFPAGES{${p}}`))
            .replace(/\\BidMaterial\{([^}]+)\}/g, '\\includegraphics[width=\\linewidth]{$1}'),
        )
      }
      // simple signatures and seals, before the document's own definitions; and the underlines of
      // Chinese text (Word files come in with \ul as \CJKunderline): pandoc drops what it doesn't know, text and all
      const main = word.texts.find((t) => t.path === snap.main)
      if (main) main.text = main.text.replace(/(\\documentclass(?:\[[^\]]*\])?\{[^}]*\}[^\n]*\n)/, '$1\\newcommand{\\InkSign}[2]{\\includegraphics[height=1.2cm]{#1}}\n\\newcommand{\\InkStamp}[2]{\\includegraphics[height=3cm]{#1}}\n\\newcommand{\\InkDate}[1]{#1}\n\\newcommand{\\CJKunderline}[1]{\\underline{#1}}\n\\newcommand{\\CJKunderdblline}[1]{\\underline{#1}}\n\\newcommand{\\CJKunderwave}[1]{\\underline{#1}}\n\\newcommand{\\CJKunderdot}[1]{\\underline{#1}}\n\\newcommand{\\CJKsout}[1]{\\sout{#1}}\n')
      await this.materialize(jobDir, word, blobs)
      const mainDir = path.dirname(path.join(jobDir, snap.main))
      // a PDF scan: its pages as pictures (Word does not show PDF pictures)
      for (const p of pdfs) {
        const at = [path.join(mainDir, p), path.join(jobDir, p)].find((f) => existsSync(f))
        let pics: string[] = []
        if (at) {
          const prefix = at.replace(/\.pdf$/i, '') + '-inkpage'
          await this.run('pdftoppm', ['-r', '110', '-png', at, prefix], { jobDir, cwd: jobDir, timeoutMs: 120_000 })
          pics = (await readdir(path.dirname(prefix)).catch(() => [] as string[]))
            .filter((f) => f.startsWith(path.basename(prefix)) && f.endsWith('.png'))
            .sort((a, b) => Number(/-(\d+)\.png$/.exec(a)?.[1]) - Number(/-(\d+)\.png$/.exec(b)?.[1]))
            .map((f) => path.relative(mainDir, path.join(path.dirname(prefix), f)))
        }
        const body = pics.length ? pics.map((f) => `\\includegraphics[width=\\linewidth]{${f}}`).join('\n\n\\newpage\n\n') : `\\textbf{(${p})}`
        for (const t of word.texts) {
          if (!t.text.includes(`\\INKPDFPAGES{${p}}`)) continue
          t.text = t.text.split(`\\INKPDFPAGES{${p}}`).join(body)
          await writeFile(path.join(jobDir, t.path), t.text)
        }
      }
      await writeFile(path.join(jobDir, '.inktrace-docx.lua'), DOCX_LUA)
      const args = [path.basename(snap.main), '-f', 'latex+raw_tex', '-t', 'docx', '-o', path.join(jobDir, '.inktrace-out.docx'), '--resource-path=' + [mainDir, jobDir].join(':'), '--lua-filter=' + path.join(jobDir, '.inktrace-docx.lua')]
      if (word.texts.some((t) => /\\tableofcontents\b/.test(t.text))) args.push('--toc')
      if (referenceDoc) {
        await copyFile(referenceDoc, path.join(jobDir, '.inktrace-reference.docx'))
        args.push('--reference-doc=' + path.join(jobDir, '.inktrace-reference.docx'))
      }
      const bibs = snap.texts.filter((t) => t.path.endsWith('.bib')).map((t) => path.join(jobDir, t.path))
      if (bibs.length) args.push('--citeproc', ...bibs.map((b) => '--bibliography=' + b))
      // a bid volume can have hundreds of scans: pandoc takes minutes to put them in, not seconds
      const pictures = word.blobs.length + (word.texts.map((t) => (t.text.match(/\\includegraphics/g) ?? []).length).reduce((x, y) => x + y, 0))
      const limit = Math.max(this.cfg.convertTimeoutMs ?? 60_000, Math.min(900_000, 60_000 + pictures * 2_000))
      const r = await this.run(this.cfg.pandoc, args, { jobDir, cwd: mainDir, timeoutMs: limit })
      if (r.timedOut) throw new MsgError(L('导出 Word 超时（{0} 秒）：图片太多或太大', Math.round(limit / 1000)))
      if (r.code !== 0) throw new MsgError(L('pandoc 导出失败：{0}', ((r.stderr || r.stdout).trim() || `exit ${r.code}`).slice(0, 300)))
      const out = path.join(this.cfg.dataDir, 'exports', `${docId}-${randomBytes(4).toString('hex')}.docx`)
      await mkdir(path.dirname(out), { recursive: true })
      await copyFile(path.join(jobDir, '.inktrace-out.docx'), out)
      return out
    } finally {
      await rm(jobDir, { recursive: true, force: true })
    }
  }

  async version(): Promise<{ latexmk: string | null; pandoc: string | null; sandbox: string; fastPreview: boolean }> {
    const jobDir = path.join(this.cfg.dataDir, 'jobs', 'version')
    await mkdir(jobDir, { recursive: true })
    const first = (r: RunResult) => (r.code === 0 ? r.stdout.split('\n').find((l) => l.trim())?.trim() ?? null : null)
    const latexmk = this.cfg.texBin ? path.join(this.cfg.texBin, 'latexmk') : 'latexmk'
    const [a, b] = await Promise.all([
      this.run(latexmk, ['-v'], { jobDir, cwd: jobDir, timeoutMs: 10_000 }),
      this.run(this.cfg.pandoc, ['--version'], { jobDir, cwd: jobDir, timeoutMs: 10_000 }),
    ])
    return { latexmk: first(a), pandoc: first(b), sandbox: this.cfg.sandbox, fastPreview: this.fast }
  }
}

/** the index just after the group that opens at `at` (a "{"), or -1 */
function groupEnd(s: string, at: number) {
  let depth = 0
  for (let i = at; i < s.length; i++) {
    if (s[i] === '\\') i++
    else if (s[i] === '{') depth++
    else if (s[i] === '}' && --depth === 0) return i + 1
  }
  return -1
}
/**
 * Tables as pandoc reads them whole. Word files come into LaTeX with columns like
 * >{\centering\arraybackslash}p{…}, and pandoc's reader empties every cell of such a column that
 * holds only a number (a 序号, a quantity, a price cap) and loses a \multicolumn with one; so for
 * Word the columns keep their widths without those, and a merged cell is a plain l, c or r.
 */
export function plainTableSpecs(text: string): string {
  const strip = (spec: string) => {
    let out = ''
    for (let i = 0; i < spec.length; ) {
      if ((spec[i] === '>' || spec[i] === '<') && spec[i + 1] === '{') {
        const e = groupEnd(spec, i + 1)
        if (e < 0) return spec
        i = e
      } else out += spec[i++]
    }
    return out
  }
  const re = /\\begin\{(?:longtable|tabular)\}(?:\[[^\]]*\])?\{|\\multicolumn\{\d+\}\{/g
  let out = ''
  let from = 0
  for (let m; (m = re.exec(text)); ) {
    const open = m.index + m[0].length - 1
    const end = groupEnd(text, open)
    if (end < 0) continue
    const spec = text.slice(open + 1, end - 1)
    const plain = m[0].startsWith('\\multicolumn') ? (/\\centering/.test(spec) ? 'c' : /\\raggedleft/.test(spec) ? 'r' : 'l') : strip(spec)
    out += text.slice(from, open + 1) + plain + '}'
    from = end
    re.lastIndex = end
  }
  return out + text.slice(from)
}

function sha256(b: Buffer | Uint8Array): string {
  return createHash('sha256').update(b).digest('hex')
}

async function collect(root: string, rel: string, out: ImportedProject) {
  for (const ent of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const p = rel ? rel + '/' + ent.name : ent.name
    if (ent.isDirectory()) await collect(root, p, out)
    else if (ent.isFile()) {
      const safe = normalizePath(p)
      if (!safe) continue
      const buf = await readFile(path.join(root, p))
      if (isTextPath(safe)) out.texts.push({ path: safe, text: buf.toString('utf8') })
      else out.blobs.push({ path: safe, bytes: buf })
    }
  }
}

/** Memory held by the processes working in `dir` (a document's snapshots), in MB. */
async function processMemory(dir: string): Promise<number> {
  let kb = 0
  for (const pid of await readdir('/proc').catch(() => [] as string[])) {
    if (!/^\d+$/.test(pid)) continue
    try {
      if (!readlinkSync(`/proc/${pid}/cwd`).startsWith(dir)) continue
      kb += Number(/^Pss:\s+(\d+)/m.exec(await readFile(`/proc/${pid}/smaps_rollup`, 'utf8'))?.[1] ?? 0)
    } catch {
      /* gone, or not ours */
    }
  }
  return Math.round(kb / 1024)
}

async function availableMb(): Promise<number | null> {
  const m = /^MemAvailable:\s+(\d+)/m.exec(await readFile('/proc/meminfo', 'utf8').catch(() => ''))
  return m ? Math.round(Number(m[1]) / 1024) : null
}

/** The fingerprint of each page, from the snapshot script's list. */
function parsePages(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/^page (\d+) (\S+)/gm)) out[Number(m[1]) - 1] = m[2]
  return out.length && !out.includes(undefined as unknown as string) ? out : []
}

function realpathOr(p: string) {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

/**
 * What latexmk ran, from what it prints: each step ("lualatex", "bibtex main" ...) in order, with
 * what made it run: the files that changed ("main.aux") or a flag ("go_mode" for -g). `passes`
 * counts the TeX runs; `unstable` is latexmk giving up after its last allowed pass.
 */
export function latexmkRuns(out: string): { runs: Array<{ rule: string; why: string[] }>; passes: number; unstable: boolean } {
  const runs: Array<{ rule: string; why: string[] }> = []
  let why: string[] | null = null
  for (const line of out.split('\n')) {
    if (/^Rule '[^']+':\s+Reasons for rerun/.test(line)) {
      why = []
      continue
    }
    const run = /^Run number \d+ of rule '([^']+)'/.exec(line)
    if (run) {
      runs.push({ rule: run[1], why: why ?? [] })
      why = null
      continue
    }
    if (!why) continue
    const flag = /Reason or flag: '([^']*)'/.exec(line)
    if (flag) why.push(flag[1])
    // a file under "Changed files or newly in use/created:" and the like
    else if (/^ {2}\S/.test(line) && !line.trimEnd().endsWith(':')) why.push(line.trim())
  }
  return { runs, passes: runs.filter((x) => /^(pdf|lua|xe)?latex$/.test(x.rule)).length, unstable: /Maximum runs of \S+ reached/.test(out) }
}

/** Files TeX wrote last time (.aux, .bbl ...) into the folder this compile uses: fewer passes. */
async function carryOver(from: string, to: string, snap: Snapshot) {
  if (from === to || !existsSync(from)) return
  const project = new Set([...snap.texts.map((t) => t.path), ...snap.blobs.map((b) => b.path)])
  const walk = async (rel: string, depth: number): Promise<void> => {
    if (depth > 6) return
    for (const ent of await readdir(path.join(from, rel), { withFileTypes: true }).catch(() => [])) {
      const p = rel ? rel + '/' + ent.name : ent.name
      if (ent.isDirectory()) {
        if (!ent.name.startsWith('.')) await walk(p, depth + 1)
      } else if (ent.isFile() && CARRY.test(ent.name) && !project.has(p)) {
        await mkdir(path.dirname(path.join(to, p)), { recursive: true })
        await copyFile(path.join(from, p), path.join(to, p)).catch(() => {})
      }
    }
  }
  await walk('', 0)
}

async function pruneDir(dir: string, keep: number) {
  const all = await Promise.all((await readdir(dir)).map(async (f) => ({ f, st: await stat(path.join(dir, f)) })))
  const files = all.filter((x) => x.st.isFile()).map((x) => ({ f: x.f, m: x.st.mtimeMs }))
  files.sort((a, b) => b.m - a.m)
  for (const x of files.slice(keep)) await rm(path.join(dir, x.f), { force: true })
}

/**
 * Errors and warnings from a TeX log written with -file-line-error.
 * Paths are made relative to the project root.
 */
/** `cwd`: the folder TeX ran in, relative to the project root (default: the main file's folder). */
export function parseLog(log: string, main: string, cwd?: string): TexIssue[] {
  const issues: TexIssue[] = []
  const mainDir = cwd === undefined ? path.posix.dirname(main) : cwd || '.'
  const rel = (f: string) => {
    let p = f.replace(/^\.\//, '')
    if (mainDir !== '.') p = path.posix.normalize(mainDir + '/' + p)
    return p
  }
  const lines = log.split('\n')
  for (let i = 0; i < lines.length && issues.length < 200; i++) {
    const l = lines[i]
    let m = /^(\.?\/?[^:\s][^:]*\.(?:tex|sty|cls|bbl|ltx|def|cfg)):(\d+): (.*)$/.exec(l)
    if (m && !m[1].startsWith('/')) {
      let msg = m[3]
      const ctx = lines.slice(i + 1, i + 4).find((x) => /^l\.\d+/.test(x))
      if (ctx) msg += ' — ' + ctx.replace(/^l\.\d+\s*/, '').trim()
      issues.push({ level: 'error', file: rel(m[1]), line: Number(m[2]), message: msg.trim() })
      continue
    }
    if (m) {
      issues.push({ level: 'error', file: null, line: null, message: `${path.posix.basename(m[1])}:${m[2]}: ${m[3]}` })
      continue
    }
    if (/^! /.test(l)) {
      issues.push({ level: 'error', file: null, line: null, message: l.slice(2).trim() })
      continue
    }
    m = /^(?:LaTeX|Package (\S+)|Class (\S+)) Warning: (.*)$/.exec(l)
    if (m) {
      let msg = m[3]
      for (let k = i + 1; k < lines.length && /^\(\S*\)\s/.test(lines[k]) && k < i + 6; k++) msg += ' ' + lines[k].replace(/^\(\S*\)\s+/, '')
      const at = /on input line (\d+)/.exec(msg)
      issues.push({ level: 'warning', file: null, line: at ? Number(at[1]) : null, message: (m[1] || m[2] ? `[${m[1] ?? m[2]}] ` : '') + msg.trim() })
      continue
    }
    m = /^(Overfull|Underfull) \\[hv]box .*?(?:at lines? (\d+))?/.exec(l)
    if (m) issues.push({ level: 'badbox', file: null, line: m[2] ? Number(m[2]) : null, message: l.trim() })
  }
  return issues
}

/** \newlabel{key}{{number}{page}…} in an .aux: what \ref and \pageref print */
export function auxLabels(aux: string) {
  const out = new Map<string, { num: string; page: string }>()
  for (const m of aux.matchAll(/\\newlabel\{([^}]+)\}\{\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}\{([^{}]*)\}/g)) out.set(m[1], { num: m[2].replace(/\\[a-zA-Z@]+\s*/g, '').trim(), page: m[3].trim() })
  return out
}

/** pandoc, for Word: \newpage and \clearpage as page breaks */
const DOCX_LUA = String.raw`local function isbreak(t)
  return t:match('^%s*\\newpage') or t:match('^%s*\\clearpage') or t:match('^%s*\\pagebreak') or t:match('^%s*\\cleardoublepage')
end
function RawBlock(el)
  if el.format:match('tex') and isbreak(el.text) then return pandoc.RawBlock('openxml', '<w:p><w:r><w:br w:type="page"/></w:r></w:p>') end
end
function RawInline(el)
  if el.format:match('tex') and isbreak(el.text) then return pandoc.RawInline('openxml', '<w:r><w:br w:type="page"/></w:r>') end
end
`
