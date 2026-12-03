/**
 * Download a document's PDF. A document that asks for tagging (a PDF screen readers can follow)
 * compiles without it while someone edits; the PDF to take away is tagged, and for a long paper
 * that takes a minute or two. Safari and the desktop app give up on a request with no answer
 * after a minute, so no request waits more than 25 seconds: a compile still running answers
 * "pending", and is asked for again.
 */
import { api, ApiError, withToken } from './api'
import { toast } from './ui'
import { tr } from './i18n'

type Reply = {
  compile?: { ok: boolean; errors: number; pdf_url: string | null; issues: Array<{ level: string; message: string }> }
  pending?: boolean
  hash?: string
}

const running = new Set<string>()

export async function downloadPdf(docId: string): Promise<void> {
  const say = () => toast(tr('正在生成 PDF，好了会自动下载'), 'info', 600_000)
  if (running.has(docId)) return void say()
  running.add(docId)
  // a quick one (nothing changed, no tagging) just downloads; a slow one says so
  let close: (() => void) | null = null
  const slow = window.setTimeout(() => (close = say()), 1200)
  try {
    const url = `/v1/docs/${docId}/compile?tagged=1&wait=25`
    let r = await api<Reply>(url, {})
    for (let misses = 0; r.pending && r.hash; ) {
      try {
        r = await api<Reply>(`${url}&hash=${encodeURIComponent(r.hash)}`)
        misses = 0
      } catch (err) {
        if (err instanceof ApiError || ++misses > 3) throw err
        await new Promise((ok) => setTimeout(ok, 2000))
      }
    }
    const c = r.compile
    if (!c?.pdf_url) throw new Error(tr('编译没有生成 PDF：') + (c?.issues.find((i) => i.level === 'error')?.message ?? ''))
    const a = document.createElement('a')
    a.href = withToken(c.pdf_url + (c.pdf_url.includes('?') ? '&' : '?') + 'download=1')
    a.download = ''
    document.body.append(a)
    a.click()
    a.remove()
    if (c.errors) toast(tr('下载的 PDF 编译时有 {0} 个错误', c.errors), 'err', 8000)
  } catch (err) {
    toast(err instanceof Error ? err.message : String(err), 'err', 8000)
  } finally {
    clearTimeout(slow)
    ;(close as (() => void) | null)?.()
    running.delete(docId)
  }
}
