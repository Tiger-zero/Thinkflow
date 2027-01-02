import { useEffect, useRef, useState } from 'react'
import { list, store, type Page, type SiteScope, type User } from '../data'
import { prepareCreation, type TemplateSelection } from '../templateRequest'
import { requestKey, requestPrefix, sendCreation, storedCreation, Unconfirmed, type Creation } from './creation'

const saved = async (scope: SiteScope) => (await list<Creation>(requestPrefix(scope)))
  .map(item => storedCreation(scope,item)).filter(item => item !== undefined)

export function usePageCreation(user: User, instanceId: string | undefined, refresh: () => Promise<Page[]>) {
  const [pending, setPending] = useState<Creation[]>([])
  const sending = useRef(false)
  useEffect(() => {
    if (!instanceId) return
    let live = true
    void saved({userId:user.id, instanceId}).then(items => {
      if (live) setPending(items)
    }).catch(() => {})
    return () => { live = false }
  }, [user.id, instanceId])

  function remove(item: Creation) {
    setPending(old => old.filter(entry => requestKey(entry) !== requestKey(item)))
  }
  async function dismiss(item: Creation) {
    await store([[requestKey(item), undefined]])
    remove(item)
  }

  async function create(selection: TemplateSelection, parentId?: string | null) {
    if (sending.current) throw new Error('正在确认建页结果，请稍候。')
    sending.current = true
    try {
      const { attempt, remember } = selection
      let item = await prepareCreation(user, parentId ?? null, selection)
      let replay = !!attempt
      if (!attempt) {
        // A matching title is only a prompt to review, never an automatic replay.
        const records = await saved(item)
        const original = records.find(old => requestKey(old) === requestKey(item))
        if (original) {
          item = original
          replay = true
        } else if (records.some(old => old.path !== 'today' && (
          (item.zipKey && item.zipKey === old.zipKey) ||
          (old.body.title === item.body.title && old.body.parentId === item.body.parentId)
        ))) {
          setPending(records)
          throw new Error('页面的创建结果尚未确认，请关闭弹窗，在工作区重试原请求。')
        }
      }
      let id = item.createdId
      if (!id) {
        if (!attempt) remember?.(item)
        try {
          id = await sendCreation(item, store, replay)
        } catch (error) {
          if (error instanceof Unconfirmed) {
            setPending(old => [item, ...old.filter(entry => requestKey(entry) !== requestKey(item))])
          } else if (!replay) remember?.(undefined)
          throw error
        }
        remove(item)
        remember?.({ ...item, createdId: id })
      }
      // A failed directory read must never trigger a second POST.
      const pages = await refresh().catch(() => [])
      if (remember && !pages.some(page => page.id === id && !page.deletedAt))
        throw new Error('页面已创建，目录尚未更新。请重试打开页面。')
      return id
    } finally { sending.current = false }
  }
  function retry(item: Creation) {
    return create({title:item.body.title, attempt:item}, item.body.parentId)
  }
  return { pending, create, retry, dismiss }
}
