/**
 * The agent's notes on a paper, one set for each person: what it learned about the paper and its
 * files, kept between requests and updated as it finishes one. Only that person sees them; they
 * can edit them, and go back to an earlier version.
 */
import { api, ApiError } from './api'
import { ago, esc, icon, modal, toast } from './ui'
import { tr } from './i18n'

interface Notes {
  rev: number
  text: string
  by: 'agent' | 'person'
  created_at: string
}

export function notesDialog(docId: string) {
  const { root } = modal(tr('agent 对这篇论文的笔记'), `<div class="mem notes"><p class="muted">${tr('加载中…')}</p></div>`)
  root.querySelector('.modal')?.classList.add('wide')
  const box = root.querySelector<HTMLElement>('.notes')!
  let cur: Notes | null = null
  let versions: Notes[] = []
  const paint = () => {
    box.innerHTML = `
      <p class="muted small">${tr('agent 每做完一个请求，会把这篇论文里要记住的事写在这里：文件是什么、定下的决定、页数这类限制、还没做完的事。下次请求时它会先看这份笔记。只有你和 agent 看得到，你可以改。')}</p>
      <textarea class="field notes-text" maxlength="4000" rows="10" placeholder="${tr('还没有笔记。agent 做完请求后会写在这里，你也可以自己写。')}">${esc(cur?.text ?? '')}</textarea>
      <div class="notes-bar"><span class="muted small">${cur ? tr('第 {0} 版 · {1} · {2}', cur.rev, cur.by === 'agent' ? 'agent' : tr('你'), ago(cur.created_at)) : ''}</span><span class="grow"></span><button class="btn sm primary" type="button" data-save>${icon('check')}${tr('保存')}</button></div>
      ${
        versions.length > 1
          ? `<details class="notes-old"><summary>${tr('以前的版本（{0}）', versions.length - 1)}</summary><ul class="mem-list">${versions
              .slice(1)
              .map(
                (v) =>
                  `<li><span class="mem-t"><span class="muted small">${tr('第 {0} 版 · {1} · {2}', v.rev, v.by === 'agent' ? 'agent' : tr('你'), ago(v.created_at))}</span><br>${esc(v.text.length > 300 ? v.text.slice(0, 299) + '…' : v.text) || `<span class="muted">${tr('（空）')}</span>`}</span><button type="button" class="btn sm ghost" data-restore="${v.rev}">${icon('undo')}${tr('恢复')}</button></li>`,
              )
              .join('')}</ul></details>`
          : ''
      }`
  }
  const save = async (text: string) => {
    try {
      const r = await api<{ notes: Notes; versions: Notes[] }>(`/v1/docs/${docId}/notes`, { text, base_rev: cur?.rev ?? 0 })
      cur = r.notes
      versions = r.versions
      paint()
      toast(tr('笔记已保存'))
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
      if (err instanceof ApiError && err.status === 409) load()
    }
  }
  const load = async () => {
    try {
      const r = await api<{ notes: Notes | null; versions: Notes[] }>(`/v1/docs/${docId}/notes`)
      cur = r.notes
      versions = r.versions
      paint()
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  }
  box.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    if (t.closest('[data-save]')) save(box.querySelector<HTMLTextAreaElement>('.notes-text')!.value)
    const back = t.closest<HTMLElement>('[data-restore]')
    if (back) {
      const v = versions.find((x) => String(x.rev) === back.dataset.restore)
      if (v) save(v.text)
    }
  })
  load()
}
