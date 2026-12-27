import { useEffect, useRef, useState } from 'react'
import { api } from '../http'
import type { Page, SiteScope, Snapshot } from '../model'
import { snapshotKey } from '../snapshot'
import { list, read, store } from '../storage'
import {
  dailyRequest, localDate, offlineToday, pageRequest, requestKey, requestPrefix, sendCreation, Unconfirmed,
  type Creation, type PageInput, type PageSettings,
} from './creation'

const settingsKey = (userId: string) => userId + '/page-settings'
const staleSite = '账号或站点已变化，请刷新后重试。'

async function getSettings(userId: string, instanceId?: string, timeZone?: string) {
  const settings = timeZone
    ? await api<PageSettings>('timezone', 'PUT', {timeZone, baseInstanceId: instanceId, baseUserId: userId})
    : await api<PageSettings>('page-settings')
  if (settings.userId !== userId || !settings.instanceId || (instanceId && settings.instanceId !== instanceId))
    throw Error(staleSite)
  await store([[settingsKey(userId), settings]]).catch(() => {})
  return settings
}

type Refresh = () => Promise<Page[]>

// Keep the request journal separate from page snapshots and draft sessions.
// Only an explicit retry may replay a request whose acknowledgement was lost.
export function usePageCreation(
  userId: string, instanceId: string | undefined, pages: Page[], refresh: Refresh, close: () => void,
) {
  const [pending, setPending] = useState<Creation[]>([])
  const [settings, setSettings] = useState<PageSettings>()
  const sending = useRef(false)
  const scopeInstance = instanceId ?? settings?.instanceId

  useEffect(() => {
    let live = true
    async function load() {
      const site = await getSettings(userId).catch(err => {
        if (err instanceof TypeError) return read<PageSettings>(settingsKey(userId))
      })
      if (!live || site?.userId !== userId) return
      setSettings(site)
    }
    void load().catch(() => {})
    return () => { live = false }
  }, [userId])

  useEffect(() => {
    if (!scopeInstance) return
    let live = true
    void list<Creation>(requestPrefix({userId, instanceId: scopeInstance}))
      .then(saved => { if (live) setPending(saved) })
      .catch(() => {}) // Creating a page still requires a successful journal read.
    return () => { live = false }
  }, [userId, scopeInstance])

  async function site(): Promise<SiteScope> {
    if (instanceId) return {userId, instanceId}
    return settings ?? getSettings(userId)
  }

  async function submit(request: Creation, replay = false) {
    if (sending.current) throw Error('正在确认建页结果，请稍候。')
    const {key, baseUserId} = request.body
    if (baseUserId !== userId || !['pages','today'].includes(request.endpoint)) throw Error(staleSite)
    sending.current = true
    try {
      const id = await sendCreation(request, store, replay)
      setPending(old => old.filter(item => item.body.key !== key))
      // A successful POST must not be reported as a failed creation just
      // because the sidebar refresh failed. Opening the returned ID is enough.
      await refresh().catch(() => {})
      return id
    } catch (err) {
      if (err instanceof Unconfirmed) {
        setPending(old => [request, ...old.filter(item => item.body.key !== key)])
        close()
      }
      throw err
    } finally {
      sending.current = false
    }
  }

  async function createPage(input: PageInput, recoveredDraft = false) {
    const scope = recoveredDraft ? await getSettings(userId) : await site()
    // Do not race a slow initial settings request, or a reload after a lost
    // response. A matching title is only a prompt to review, never a replay.
    const saved = await list<Creation>(requestPrefix(scope))
    if (saved.some(item => item.endpoint === 'pages' &&
        item.title === input.title.trim() && item.body.parentId === (input.parentId || null))) {
      setPending(saved)
      close()
      throw new Unconfirmed()
    }
    return submit(pageRequest(scope, input))
  }

  async function today() {
    let current
    try {
      current = await getSettings(userId, instanceId)
    } catch (err) {
      if (!(err instanceof TypeError)) throw err
      const cached = await read<PageSettings>(settingsKey(userId))
      if (cached?.userId !== userId || (instanceId && cached.instanceId !== instanceId))
        throw Error('本机没有今日速记的离线副本，请联网后打开或创建。')
      const now = new Date(), date = localDate(cached.timeZone, now)
      const page = pages.find(p => p.dailyDate === date)
      const snapshot = page && await read<Snapshot>(snapshotKey(userId, page.id))
      return offlineToday(cached, pages, snapshot, now)
    }
    setSettings(current)
    const existing = pending.find(item => item.endpoint === 'today' &&
      item.body.baseInstanceId === current.instanceId && item.body.date === current.date && item.body.timeZone === current.timeZone)
    return submit(existing ?? dailyRequest(current), !!existing)
  }

  async function refreshSettings() {
    try { setSettings(await getSettings(userId, instanceId)) }
    catch (err) {
      if (!(err instanceof TypeError)) setSettings(undefined)
    }
  }

  async function setTimeZone(zone: string) {
    const account = await site()
    setSettings(await getSettings(userId, account.instanceId, zone))
  }

  async function toggleTemplate(page: Page) {
    const account = await site()
    await api('pages/' + page.id, 'PATCH', {isTemplate: !page.isTemplate, baseInstanceId: account.instanceId, baseUserId: userId})
    await refresh()
  }

  async function retry(item: Creation) {
    if (item.body.baseInstanceId !== (await site()).instanceId) throw Error(staleSite)
    return submit(item, true)
  }
  async function dismiss(item: Creation) {
    await store([[requestKey(item), undefined]])
    setPending(old => old.filter(entry => entry.body.key !== item.body.key))
  }

  return { createPage, today, toggleTemplate, settings, refreshSettings, setTimeZone, pending, retry, dismiss }
}
