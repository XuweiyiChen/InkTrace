/**
 * A person's library for bids: scans and PDFs (business licence, certificates, test reports,
 * contracts, CVs) and pieces of text (company profile, service plan) kept to use again, each with
 * the date it expires. Opened from the avatar menu to keep it, or from a bid to put one in.
 */
import { api, ApiError, uploadFile, withToken } from './api'
import { confirmDialog, esc, icon, modal, toast } from './ui'
import { tr } from './i18n'

export interface LibItem {
  id: string
  title: string
  kind: 'license' | 'certificate' | 'report' | 'contract' | 'person' | 'text' | 'other'
  file: boolean
  bytes: number
  mime: string | null
  filename: string | null
  text: string | null
  issued_at: string | null
  expires_at: string | null
  note: string
  updated_at: string
}

const KINDS: Array<[LibItem['kind'], () => string]> = [
  ['license', () => tr('证照')],
  ['certificate', () => tr('证书')],
  ['report', () => tr('检测报告')],
  ['contract', () => tr('合同和业绩')],
  ['person', () => tr('人员')],
  ['text', () => tr('文字')],
  ['other', () => tr('其他')],
]
const kindName = (k: string) => KINDS.find((x) => x[0] === k)?.[1]() ?? k
const size = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)

/** expired, or expiring within 30 days: a chip */
export function expiryChip(date: string | null, against = new Date()) {
  if (!date) return ''
  const days = Math.floor((new Date(date + 'T23:59:59').getTime() - against.getTime()) / 86_400_000)
  if (days < 0) return `<span class="chip bad" title="${esc(date)}">${tr('已过期')}</span>`
  if (days <= 30) return `<span class="chip warn" title="${esc(date)}">${tr('{0} 天后过期', days)}</span>`
  return `<span class="muted small">${tr('{0} 到期', esc(date))}</span>`
}

/**
 * The library dialog. With `pick`, each item has a button to put it in the open project
 * (`pick` does it, and says whether to close).
 */
export function libraryDialog(opts: { pick?: (item: LibItem) => Promise<boolean>; against?: Date } = {}) {
  const { root, close } = modal(opts.pick ? tr('从资料库插入') : tr('资料库'), `<div class="lib"><p class="muted">${tr('加载中…')}</p></div>`)
  root.querySelector('.modal')?.classList.add('wide')
  const box = root.querySelector<HTMLElement>('.lib')!
  let items: LibItem[] = []
  let editing: string | null = null
  let filter = ''
  const paint = () => {
    const shown = items.filter((x) => !filter || `${x.title} ${x.note} ${x.filename ?? ''} ${kindName(x.kind)}`.toLowerCase().includes(filter.toLowerCase()))
    box.innerHTML = `
      <p class="muted small">${tr('营业执照、资质证书、检测报告、业绩合同、人员证书这类扫描件，和公司简介、售后方案这类常用文字，存一次，以后每份标书都能直接插入。填上有效期，快过期时会提醒，交标前检查也会查。只有你看得到。')}</p>
      <div class="lib-bar">
        <input class="field sm" type="search" placeholder="${tr('搜索')}" value="${esc(filter)}" data-filter>
        <span class="grow"></span>
        <label class="btn sm">${icon('upload')}${tr('上传扫描件')}<input type="file" accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" multiple hidden data-upload></label>
        <button class="btn sm" type="button" data-add-text>${icon('plus')}${tr('添加文字')}</button>
      </div>
      <ul class="lib-list">${
        shown
          .map((x) =>
            editing === x.id
              ? `<li class="lib-item editing" data-id="${esc(x.id)}">
                  <div class="lib-form">
                    <label>${tr('名称')}<input class="field sm" data-f="title" value="${esc(x.title)}"></label>
                    <label>${tr('类别')}<select class="field sm" data-f="kind">${KINDS.map(([k, n]) => `<option value="${k}" ${k === x.kind ? 'selected' : ''}>${esc(n())}</option>`).join('')}</select></label>
                    <label>${tr('发证日期')}<input class="field sm" type="date" data-f="issued_at" value="${esc(x.issued_at ?? '')}"></label>
                    <label>${tr('有效期至')}<input class="field sm" type="date" data-f="expires_at" value="${esc(x.expires_at ?? '')}"></label>
                    <label class="wide">${tr('备注')}<input class="field sm" data-f="note" value="${esc(x.note)}"></label>
                    ${x.file ? '' : `<label class="wide">${tr('文字')}<textarea class="field notes-text" rows="6" data-f="text">${esc(x.text ?? '')}</textarea></label>`}
                  </div>
                  <div class="lib-acts"><button class="btn sm primary" type="button" data-save>${icon('check')}${tr('保存')}</button><button class="btn sm ghost" type="button" data-cancel>${tr('取消')}</button></div>
                </li>`
              : `<li class="lib-item" data-id="${esc(x.id)}">
                  <span class="chip">${esc(kindName(x.kind))}</span>
                  <div class="lib-main"><b>${esc(x.title)}</b>
                    <span class="muted small">${x.file ? `${esc(x.filename ?? '')} · ${size(x.bytes)}` : esc((x.text ?? '').replace(/\s+/g, ' ').slice(0, 80))}${x.note ? ' · ' + esc(x.note) : ''}</span>
                  </div>
                  ${expiryChip(x.expires_at, opts.against)}
                  <div class="lib-acts">
                    ${opts.pick ? `<button class="btn sm primary" type="button" data-pick>${icon('plus')}${tr('插入')}</button>` : ''}
                    ${x.file ? `<a class="btn sm ghost" href="${esc(withToken(`/v1/me/library/${x.id}/file`))}" target="_blank" rel="noopener" title="${tr('打开')}">${icon('eye')}</a>` : ''}
                    <button class="btn sm ghost" type="button" data-edit title="${tr('编辑')}">${icon('pen')}</button>
                    <button class="btn sm ghost" type="button" data-del title="${tr('删除')}">${icon('trash')}</button>
                  </div>
                </li>`,
          )
          .join('') || `<li class="muted">${items.length ? tr('没有找到。') : tr('资料库还是空的。')}</li>`
      }</ul>`
  }
  const load = async () => {
    try {
      items = (await api<{ items: LibItem[] }>('/v1/me/library')).items
      paint()
    } catch (err) {
      toast(err instanceof ApiError ? err.message : String(err), 'err')
    }
  }
  const fail = (err: unknown) => toast(err instanceof ApiError ? err.message : String(err), 'err')
  box.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement
    if (t.matches('[data-filter]')) {
      filter = t.value
      const at = t.selectionStart
      paint()
      const f = box.querySelector<HTMLInputElement>('[data-filter]')!
      f.focus()
      f.setSelectionRange(at, at)
    }
  })
  box.addEventListener('change', async (e) => {
    const t = e.target as HTMLInputElement
    if (!t.matches('[data-upload]') || !t.files?.length) return
    for (const f of [...t.files]) {
      try {
        const kind = /执照|license/i.test(f.name) ? 'license' : /证书|certif/i.test(f.name) ? 'certificate' : /报告|report/i.test(f.name) ? 'report' : /合同|contract/i.test(f.name) ? 'contract' : 'other'
        const r = await uploadFile<{ item: LibItem }>(`/v1/me/library?filename=${encodeURIComponent(f.name)}&kind=${kind}`, f)
        items.push(r.item)
        editing = r.item.id
      } catch (err) {
        fail(err)
      }
    }
    paint()
  })
  box.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement
    const li = t.closest<HTMLElement>('[data-id]')
    const item = li ? items.find((x) => x.id === li.dataset.id) : null
    if (t.closest('[data-add-text]')) {
      try {
        const r = await api<{ item: LibItem }>('/v1/me/library', { title: tr('新的文字'), text: tr('（在这里写公司简介、售后方案这类常用文字）') })
        items.push(r.item)
        editing = r.item.id
        paint()
      } catch (err) {
        fail(err)
      }
      return
    }
    if (!item) return
    if (t.closest('[data-edit]')) {
      editing = item.id
      paint()
    }
    if (t.closest('[data-cancel]')) {
      editing = null
      paint()
    }
    if (t.closest('[data-save]')) {
      const v = (k: string) => li!.querySelector<HTMLInputElement>(`[data-f="${k}"]`)?.value
      try {
        const r = await api<{ item: LibItem }>(`/v1/me/library/${item.id}`, { title: v('title'), kind: v('kind'), issued_at: v('issued_at') || null, expires_at: v('expires_at') || null, note: v('note') ?? '', ...(item.file ? {} : { text: v('text') ?? '' }) })
        items = items.map((x) => (x.id === item.id ? r.item : x))
        editing = null
        paint()
        toast(tr('已保存'))
      } catch (err) {
        fail(err)
      }
    }
    if (t.closest('[data-del]') && (await confirmDialog(tr('从资料库删除“{0}”？已经插进标书的不受影响。', item.title), tr('删除')))) {
      try {
        await api(`/v1/me/library/${item.id}/delete`, {})
        items = items.filter((x) => x.id !== item.id)
        paint()
      } catch (err) {
        fail(err)
      }
    }
    if (t.closest('[data-pick]') && opts.pick) {
      try {
        if (await opts.pick(item)) close()
      } catch (err) {
        fail(err)
      }
    }
  })
  load()
}
