/**
 * A document that asks for tagging compiles as a draft without it while someone edits (each TeX
 * pass a third faster or more); the PDF to take away is tagged, built in a folder of its own.
 * The real-TeX part needs INKTRACE_TEXLIVE_BIN; the fast-preview part also Linux and bwrap.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Snapshot } from '@inktrace/document-core'
import { BlobStore } from '../src/blobs'
import { TexToolchain, asksForTagging } from '../src/tex'

describe('which documents ask for tagging', () => {
  it('reads the keys of \\DocumentMetadata', () => {
    const meta = (keys: string) => `% !TeX program = lualatex\n\\DocumentMetadata{\n${keys}\n}\n\\documentclass{article}\n`
    expect(asksForTagging(meta('lang=en-US,\n  pdfstandard=ua-2,\n  tagging=on,\n  tagging-setup={math/setup=mathml-SE}'))).toBe(true)
    expect(asksForTagging(meta('tagging = draft'))).toBe(true)
    expect(asksForTagging(meta('tagging-setup={math/setup=mathml-SE}'))).toBe(true)
    expect(asksForTagging(meta('testphase={phase-III,math}'))).toBe(true)
    expect(asksForTagging(meta('testphase=latest'))).toBe(true)
    // no tagging asked for: compiled as it is
    expect(asksForTagging(meta('pdfversion=2.0, lang=de'))).toBe(false)
    expect(asksForTagging(meta('tagging=off'))).toBe(false)
    expect(asksForTagging(meta('testphase=math'))).toBe(false)
    expect(asksForTagging('\\documentclass{article}\n% tagging=on\n\\begin{document}\\end{document}\n')).toBe(false)
    // commented out
    expect(asksForTagging('%\\DocumentMetadata{tagging=on}\n\\documentclass{article}\n')).toBe(false)
    expect(asksForTagging('\\DocumentMetadata{lang=en, % tagging=on\n}\n\\documentclass{article}\n')).toBe(false)
    // only the metadata counts, not the text after it
    expect(asksForTagging('\\DocumentMetadata{lang=en}\n\\documentclass{article}\n\\begin{document}tagging=on\\end{document}\n')).toBe(false)
  })
})

const texBin = process.env.INKTRACE_TEXLIVE_BIN
const ASSETS = fileURLToPath(new URL('../assets', import.meta.url))
const bwrap = process.platform === 'linux' && existsSync('/usr/bin/bwrap')

// with metadata, the log says whether tagging was on
const doc = (body: string, metadata = '\\DocumentMetadata{lang=en-US, pdfstandard=ua-2, tagging=on}\n'): Snapshot => ({
  main: 'main.tex',
  compiler: 'lualatex',
  texts: [{ path: 'main.tex', text: `${metadata}\\documentclass{article}\n\\begin{document}\n${metadata ? '\\typeout{TAGGING=\\GetDocumentProperty{document/tagging}}\n' : ''}${body}\n\\end{document}\n` }],
  blobs: [],
})

describe.skipIf(!texBin)('draft and tagged compiles', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'inktrace-draft-'))
  const blobs = new BlobStore(path.join(dataDir, 'blobs'))
  const logs: Array<Record<string, unknown>> = []
  const tex = new TexToolchain({ texBin: texBin!, pandoc: 'pandoc', sandbox: bwrap ? 'bwrap' : 'none', dataDir, assetsDir: ASSETS, log: (msg, extra) => logs.push({ msg, ...extra }) })
  afterAll(() => tex.close())

  it('compiles a draft while editing, and the tagged PDF apart from it', async () => {
    const d = doc('See Section~\\ref{a}.\n\\section{A}\\label{a}\nHello $x^2$.')
    const draft = await tex.compile('t1', d, blobs)
    expect(draft.ok).toBe(true)
    expect(draft.draft).toBe(true)
    expect(draft.log).toMatch(/TAGGING=inactive/)
    expect(logs.filter((l) => l.msg === 'compile').pop()).toMatchObject({ draft: true })

    const tagged = await tex.compile('t1', d, blobs, { tagged: true })
    expect(tagged.ok).toBe(true)
    expect(tagged.tagged).toBe(true)
    expect(tagged.draft).toBeUndefined()
    expect(tagged.log).toMatch(/TAGGING=active/)
    expect(tagged.pdf).not.toBe(draft.pdf)
    expect(existsSync(draft.pdf!) && existsSync(tagged.pdf!)).toBe(true)

    // each keeps its own: nothing changed, nothing compiles again
    expect(await tex.compile('t1', d, blobs)).toMatchObject({ cached: true, draft: true, pdf: draft.pdf })
    expect(await tex.compile('t1', d, blobs, { tagged: true })).toMatchObject({ cached: true, tagged: true, pdf: tagged.pdf })
    // SyncTeX still leads from the page of a draft back to the file
    let hit = null
    for (let y = 100; !hit && y < 400; y += 12) hit = await tex.sourceAt('t1', draft.hash, 1, 200, y)
    expect(hit?.path).toBe('main.tex')
  }, 240_000)

  it('compiles a document that asks for no tagging once, for both', async () => {
    const d = doc('Plain.', '')
    const first = await tex.compile('t2', d, blobs)
    expect(first.ok).toBe(true)
    expect(first.draft).toBeUndefined()
    expect(await tex.compile('t2', d, blobs, { tagged: true })).toMatchObject({ cached: true, pdf: first.pdf })
  }, 120_000)
})

describe.skipIf(!texBin || !bwrap)('fast preview of a draft', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'inktrace-draft-fast-'))
  const blobs = new BlobStore(path.join(dataDir, 'blobs'))
  const tex = new TexToolchain({ texBin: texBin!, pandoc: 'pandoc', sandbox: 'bwrap', dataDir, assetsDir: ASSETS, fastPreview: true, snapEvery: 0, log: () => {} })
  afterAll(() => tex.close())

  const words = 'alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa'.split(' ')
  const para = (i: number) => Array.from({ length: 90 }, (_, k) => words[(i * 7 + k * 3) % words.length]).join(' ') + '.'
  const body = Array.from({ length: 5 }, (_, s) => `\\section{Part ${s + 1}}\n${Array.from({ length: 6 }, (_, p) => para(s * 6 + p)).join('\n\n')}`).join('\n')

  it('previews a change from the snapshots of a draft', async () => {
    const first = await tex.compile('f1', doc(body), blobs)
    expect(first.ok).toBe(true)
    expect(first.draft).toBe(true)
    expect(first.pages!.length).toBeGreaterThan(3)
    const later = body.slice(0, body.length * 0.7) + body.slice(body.length * 0.7).replace(/golf/, 'GOLF')
    const p = await tex.quick('f1', doc(later))
    expect(p).not.toBeNull()
    expect(p!.from).toBeGreaterThan(0)
    expect(p!.pages.length).toBeGreaterThan(0)
  }, 240_000)
})
