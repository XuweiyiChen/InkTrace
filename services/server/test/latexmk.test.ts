/**
 * How many TeX passes a compile took, and what made each run: read from latexmk's output and
 * written to the server log. The real-TeX part needs INKTRACE_TEXLIVE_BIN.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Snapshot } from '@inktrace/document-core'
import { BlobStore } from '../src/blobs'
import { TexToolchain, latexmkRuns } from '../src/tex'

// what latexmk 4.90 prints, TeX's own output cut short
const OUT = `Latexmk: This is Latexmk, John Collins, 25 November 2026. Version 4.90.
Force everything to be remade.
Latexmk: applying rule 'lualatex'...
Rule 'lualatex':  Reasons for rerun
Category 'other':
  Rerun of 'lualatex' forced or previously required:
    Reason or flag: 'go_mode'

------------
Run number 1 of rule 'lualatex'
------------
------------
Running 'lualatex  -interaction=nonstopmode -recorder  "main.tex"'
------------
This is LuaHBTeX, Version 1.24.0 (TeX Live 2026)
  (./main.tex
Transcript written on main.log.
Latexmk: References changed.
Latexmk: applying rule 'bibtex main'...
Rule 'bibtex main':  Reasons for rerun
Category 'other':
  Rerun of 'bibtex main' forced or previously required:
    Reason or flag: 'Initial set up of rule'

------------
Run number 1 of rule 'bibtex main'
------------
Running 'bibtex  "main.aux"'
Latexmk: applying rule 'lualatex'...
Rule 'lualatex':  Reasons for rerun
Changed files or newly in use/created:
  main.aux
  main.bbl

------------
Run number 2 of rule 'lualatex'
------------
  (./main.tex
Latexmk: All targets (main.pdf) are up-to-date
`

describe('latexmk passes', () => {
  it('reads each step and what made it run', () => {
    const r = latexmkRuns(OUT)
    expect(r.runs).toEqual([
      { rule: 'lualatex', why: ['go_mode'] },
      { rule: 'bibtex main', why: ['Initial set up of rule'] },
      { rule: 'lualatex', why: ['main.aux', 'main.bbl'] },
    ])
    expect(r.passes).toBe(2)
    expect(r.unstable).toBe(false)
  })
  it('says when latexmk gave up before the files settled', () => {
    expect(latexmkRuns(OUT + "Latexmk: Maximum runs of lualatex reached without getting stable files\n").unstable).toBe(true)
    expect(latexmkRuns('')).toEqual({ runs: [], passes: 0, unstable: false })
  })
})

const texBin = process.env.INKTRACE_TEXLIVE_BIN
const ASSETS = fileURLToPath(new URL('../assets', import.meta.url))

describe.skipIf(!texBin)('latexmk passes in a real compile', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'inktrace-passes-'))
  const logs: Array<Record<string, unknown>> = []
  const tex = new TexToolchain({
    texBin: texBin!,
    pandoc: 'pandoc',
    sandbox: process.platform === 'linux' && existsSync('/usr/bin/bwrap') ? 'bwrap' : 'none',
    dataDir,
    assetsDir: ASSETS,
    log: (msg, extra) => logs.push({ msg, ...extra }),
  })
  afterAll(() => tex.close())
  const doc = (word: string): Snapshot => ({
    main: 'main.tex',
    compiler: 'pdflatex',
    texts: [
      { path: 'main.tex', text: `\\documentclass{article}\n\\begin{document}\nSee Section~\\ref{x} and \\cite{k}, ${word}.\n\\section{A}\\label{x}\n\\bibliographystyle{plain}\n\\bibliography{r}\n\\end{document}\n` },
      { path: 'r.bib', text: '@misc{k, title={T}, author={A}, year={2020}}\n' },
    ],
    blobs: [],
  })

  it('logs the passes of each compile and why they ran', async () => {
    const blobs = new BlobStore(path.join(dataDir, 'blobs'))
    expect((await tex.compile('p1', doc('first'), blobs)).ok).toBe(true)
    const first = logs.filter((l) => l.msg === 'compile').pop()!
    // a reference and a citation: TeX, bibtex, TeX again (and once more for the reference)
    expect(first.passes).toBeGreaterThanOrEqual(2)
    expect((first.runs as string[])[0]).toMatch(/^pdflatex ← .*go_mode/)
    expect((first.runs as string[]).some((x) => x.startsWith('bibtex main'))).toBe(true)
    expect((first.runs as string[]).some((x) => /^pdflatex ← .*main\.(aux|bbl)/.test(x))).toBe(true)
    // the text changes, the references don't: one pass is enough
    expect((await tex.compile('p1', doc('second'), blobs)).ok).toBe(true)
    expect(logs.filter((l) => l.msg === 'compile').pop()!.passes).toBe(1)
  }, 120_000)
})
