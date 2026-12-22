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
function boot(): void {
  const root = ReactDOM.createRoot(document.getElementById('root')!)
  const mock = createMockBackend() as unknown as MockBridge
  root.render(
    <React.StrictMode>
      <App bridge={createMockBridge(mock)} />
    </React.StrictMode>
  )
}

boot()
