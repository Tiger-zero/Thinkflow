import { after } from 'node:test'
import { createServer } from 'vite'

// Exercise the production module graph without opening a listening port.
const vite = await createServer({
  configFile: false, logLevel: 'silent', appType: 'custom',
  server: { middlewareMode: true, hmr: false },
  optimizeDeps: { noDiscovery: true, include: [] },
})
after(() => vite.close())
export const loadWeb = path => vite.ssrLoadModule('/web/' + path)
