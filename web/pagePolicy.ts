import type { Snapshot } from './model'

// The workspace installs this policy once per authenticated session. Keep HTTP
// and IndexedDB primitives independent of the higher-level cache module.
type PagePolicy = {
  start: (id: string) => (status: number, page?: Snapshot) => Promise<void>
  mayStore: (key: string, page: Snapshot) => boolean
}
export let pagePolicy: PagePolicy | undefined
export function setPagePolicy(policy: PagePolicy) { pagePolicy = policy }
