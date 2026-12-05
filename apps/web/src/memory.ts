/**
 * What the agent keeps in mind for a person, in all their papers: preferences it learned from
 * what they said and from their notes on rejected proposals, and ones they added themselves; and
 * skills, ways of working it learned with them, which it uses only once they approve them.
 */
import { api, ApiError } from './api'
import { esc, icon, modal, toast } from './ui'
import { tr } from './i18n'

interface Memory {
  id: string
  text: string
  source: 'said' | 'learned'
  created_at: string
}
interface Skill {
  id: string
  name: string
  description: string
  body: string
  status: 'proposed' | 'active' | 'off'
  uses: number
}

export function memoryDialog() {
  const { root, close } = modal(tr('agent 记住的'), `<div class="mem"><p class="muted">${tr('加载中…')}</p></div>`)
  const box = root.querySelector<HTMLElement>('.mem')!
  let list: Memory[] = []
  let skills: Skill[] = []
  const skillRow = (k: Skill) => `<li class="skill ${k.status}">
      <details><summary><b>${esc(k.name)}</b> <span class="muted small">${esc(k.description)}</span></summary><div class="skill-body small">${esc(k.body)}</div></details>
      <div class="skill-acts">
        ${k.status === 'proposed' ? `<span class="chip warn">${tr('等你批准')}</span><button type="button" class="btn sm primary" data-skill="${esc(k.id)}" data-to="active">${icon('check')}${tr('批准')}</button><button type="button" class="btn sm ghost" data-skill-del="${esc(k.id)}">${tr('不要')}</button>` : ''}
        ${k.status === 'active' ? `<span class="chip ok">${tr('在用')}</span><span class="muted small">${tr('用过 {0} 次', k.uses)}</span><button type="button" class="btn sm ghost" data-skill="${esc(k.id)}" data-to="off">${tr('关闭')}</button>` : ''}
        ${k.status === 'off' ? `<span class="chip">${tr('已关闭')}</span><button type="button" class="btn sm ghost" data-skill="${esc(k.id)}" data-to="active">${tr('启用')}</button><button type="button" class="btn sm ghost" data-skill-del="${esc(k.id)}" title="${tr('删除')}">${icon('trash')}</button>` : ''}
      </div>
    </li>`
  const paint = () => {
    const order = { proposed: 0, active: 1, off: 2 }
    box.innerHTML = `
      <p class="muted small">${tr('agent 改你的所有论文时都会照这些来。它从你说的话、拒绝提议时写的意见里学，你也可以自己加。')}</p>
      <ul class="mem-list">${
        list.map((m) => `<li><span class="mem-t">${esc(m.text)}</span>${m.source === 'learned' ? `<span class="chip sm">${tr('学到的')}</span>` : ''}<button type="button" class="btn sm ghost" data-del="${esc(m.id)}" title="${tr('删除')}">${icon('trash')}</button></li>`).join('') ||
        `<li class="muted small">${tr('还没有。')}</li>`
      }</ul>
      <form class="mem-add"><input class="field" name="text" maxlength="300" required placeholder="${tr('例如：不要用破折号；结论写得保守一些')}"><button class="btn sm primary" type="submit">${icon('plus')}${tr('添加')}</button></form>
      <div class="pane-h">${tr('技能')}</div>
      <p class="muted small">${tr('agent 在活里摸索出、以后还用得上的做法。你批准以后，它在以后的请求里按需拿来用。')}</p>
      <ul class="mem-list skills">${[...skills].sort((a, b) => order[a.status] - order[b.status]).map(skillRow).join('') || `<li class="muted small">${tr('还没有技能。')}</li>`}</ul>`
  }
  const fail = (err: unknown) => toast(err instanceof ApiError ? err.message : String(err), 'err')
  const run = async (p: Promise<{ memories: Memory[] }>) => {
    try {
      list = (await p).memories
      paint()
    } catch (err) {
      fail(err)
    }
  }
  const runSkills = async (p: Promise<{ skills: Skill[] }>) => {
    try {
      skills = (await p).skills
      paint()
    } catch (err) {
      fail(err)
    }
  }
  box.addEventListener('click', (e) => {
    const t = e.target as HTMLElement
    const del = t.closest<HTMLElement>('[data-del]')
    if (del) run(api(`/v1/me/memory/${encodeURIComponent(del.dataset.del!)}/delete`, {}))
    const sk = t.closest<HTMLElement>('[data-skill]')
    if (sk) runSkills(api(`/v1/me/skills/${encodeURIComponent(sk.dataset.skill!)}`, { status: sk.dataset.to }))
    const skDel = t.closest<HTMLElement>('[data-skill-del]')
    if (skDel) runSkills(api(`/v1/me/skills/${encodeURIComponent(skDel.dataset.skillDel!)}/delete`, {}))
  })
  box.addEventListener('submit', (e) => {
    e.preventDefault()
    const input = box.querySelector<HTMLInputElement>('[name=text]')!
    const text = input.value.trim()
    if (text) run(api('/v1/me/memory', { text }))
  })
  Promise.all([api<{ memories: Memory[] }>('/v1/me/memory'), api<{ skills: Skill[] }>('/v1/me/skills')]).then(
    ([m, s]) => {
      list = m.memories
      skills = s.skills
      paint()
    },
    fail,
  )
  return { close }
}
