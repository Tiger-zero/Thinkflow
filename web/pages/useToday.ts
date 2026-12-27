import { useEffect, useState } from 'react'
import { type Page, type SiteScope } from '../data'
import { readAllowed } from '../pageCache'
import { dailyDoc } from '../Templates'
import { accountDate, cachedSettings, dailyPage, localDate, offlineToday, offlineUnavailable, type PageSettings } from './today'

export function useToday(scope: SiteScope, pages: Page[], settingsOpen: boolean) {
  const [settings, setSettings] = useState<PageSettings>()
  const { userId, instanceId } = scope
  useEffect(() => {
    if (!settingsOpen || !instanceId) return
    let live = true
    void accountDate({userId, instanceId}).then(value => {
      if (live) setSettings(value)
    }, () => { if (live) setSettings(undefined) })
    return () => { live = false }
  }, [settingsOpen, userId, instanceId])

  async function today() {
    let current: PageSettings
    try {
      current = await accountDate(scope)
    } catch (error) {
      if (!(error instanceof TypeError)) throw error
      const cached = await cachedSettings(scope)
      if (!cached || cached.userId !== userId || cached.instanceId !== instanceId)
        throw new Error(offlineUnavailable)
      const now = new Date()
      const date = localDate(cached.timeZone, now)
      const page = pages.find(item => item.dailyDate === date)
      const snapshot = page && await readAllowed({...scope, pageId: page.id})
      return {id: offlineToday(cached, pages, snapshot, now), offline:true}
    }
    setSettings(current)
    return {id: await dailyPage(current, dailyDoc()), offline:false}
  }
  async function changeZone(zone: string) {
    setSettings(await accountDate(scope, zone))
  }
  return {today, changeZone, zone: settings?.timeZone}
}
