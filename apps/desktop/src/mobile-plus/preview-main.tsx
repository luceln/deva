/// <reference types="vite/client" />
import React from 'react'
import ReactDOM from 'react-dom/client'
import '../mobile/mobile.css'
import './plus.css'
import { App } from '../mobile/App'
import { createMockBridge, type MockBridge } from './plus-bridge'
import { createMockBackend } from './mock/backend'

/**
 * #138 阶段 1「专用 preview 入口」：产物供 PC 托管在 17800 上、被同 Wi-Fi 手机浏览器打开的原型页。
 *
 * 与产品入口 `main.tsx` 的区别只有一个：**恒开 mock**，不看 `import.meta.env.DEV` 也不看 `?mock=1`
 * （产品构建仍会把 mock 剔除，那个门保持不动）。界面与交互仍是真实 `<App/>` + `createMockBridge`，
 * 与 `?mock=1` 开发预览同一套装配，不复制界面。
 *
 * 构建：`vite build --config vite.mobile-plus-preview.config.ts` → `out/mobile-preview/`（相对路径、自包含）。
 */
/**
 * #138 阶段 3：原型预览页会被手机端以 `srcdoc` + `sandbox="allow-scripts"`（空来源）塞进 iframe。
 * 空来源下读 `navigator.serviceWorker` 这个 getter 会抛 SecurityError（`?.` 可选链挡不住抛异常的 getter），
 * 而 App 启动时的 `registerSW()` 与 `navigator.serviceWorker?.addEventListener(...)` 都会读它；
 * 未捕获的异常会让 React 卸载整棵树、原型白屏。原型预览只读本地 mock，不需要离线外壳与推送，
 * 入口先把 ServiceWorker 摘掉（`'serviceWorker' in navigator` 守卫随之为 false，push.ts 直接返回 null）。
 */
function dropServiceWorker(): void {
  try {
    delete (Navigator.prototype as { serviceWorker?: unknown }).serviceWorker
  } catch {
    /* 删不掉就退一步：在 navigator 实例上盖一个 undefined，避开会抛异常的 getter */
  }
  if ('serviceWorker' in navigator) {
    try {
      Object.defineProperty(navigator, 'serviceWorker', { value: undefined, configurable: true })
    } catch {
      /* 实在盖不住就按原样走 */
    }
  }
}

function boot(): void {
  dropServiceWorker()
  const root = ReactDOM.createRoot(document.getElementById('root')!)
  const mock = createMockBackend() as unknown as MockBridge
  root.render(
    <React.StrictMode>
      <App bridge={createMockBridge(mock)} />
    </React.StrictMode>
  )
}

boot()
