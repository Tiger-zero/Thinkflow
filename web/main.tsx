/// <reference types="vite/client" />
import { createRoot } from 'react-dom/client'
import App from './App'
import { feature } from './feature'
import './workspace.css'

// Take the fingerprint before Vite injects links for dynamically loaded features.
const release = Array.from(document.querySelectorAll('script[src], link[rel="stylesheet"], link[rel="modulepreload"]'))
  .map(el => el.getAttribute('src') || el.getAttribute('href') || '')
  .filter(path => path.startsWith('/assets/'))
  .map(path => path.slice('/assets/'.length))
  .sort().join('~')

function prepareOffline() {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return
  void navigator.serviceWorker
    .register('/sw.js?v=' + encodeURIComponent(release), { updateViaCache: 'none' })
    .catch((err) => console.warn('离线应用壳注册失败', err))
}

// Never bootstrap the personal workspace (including its offline identity)
// for a sharing URL, even if an old service worker serves the app shell.
const root = createRoot(document.getElementById('root')!)
if (location.pathname.startsWith('/s/')) {
  document.title = 'Thinkflow · 只读分享'
  const Reader = feature('分享页', () => import('./sharing/Reader'))
  root.render(<Reader id={location.pathname.slice(3).replace(/\/$/, '')} />)
} else {
  root.render(<App prepareOffline={prepareOffline} />)
}
