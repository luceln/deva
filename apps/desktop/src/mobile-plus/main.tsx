/// <reference types="vite/client" />
import React, { useEffect } from 'react'
import ReactDOM from 'react-dom/client'
import '../mobile/mobile.css'
import './plus.css'
import { parseWebPageParams } from '../shared/remote-web'
import { hideBoot, prepareIosStartupImage } from '../mobile/splash'
import { App } from '../mobile/App'
import { createMockBridge, plusOnFrame, usePlusBridge, type MockBridge } from './plus-bridge'

// 页面开着时又扫了一次码（浏览器复用了这个标签页，只改了 # 后面）：带票据的地址要重新走一遍启动流程。
window.addEventListener('hashchange', () => {
  const p = parseWebPageParams(location.hash)
  if (p.p || p.i || p.o) location.reload()
})

/** 首屏渲染好后撤掉启动底层（index.html 的 #boot）。 */
function Root({ children }: { children: React.ReactNode }): React.JSX.Element {
  useEffect(hideBoot, [])
  return <>{children}</>
}

/**
 * 开发预览：只在 vite 开发模式（`import.meta.env.DEV`）加 `?mock=1` 时进入 mock 模式。
 * 渲染的仍是真实 `<App/>`，由 mock 后端提供假 Link 与看板 / 模型数据；生产构建里 DEV 为 false，
 * 这一整段与 mock 模块都在构建时被剔除，界面上没有任何 mock 入口。
 */
function bootMock(): boolean {
  return import.meta.env.DEV && new URLSearchParams(location.search).get('mock') === '1'
}

function boot(): void {
  const root = ReactDOM.createRoot(document.getElementById('root')!)
  if (bootMock()) {
    void import('./mock/backend')
      .then(({ createMockBackend }) => {
        const mock = createMockBackend() as unknown as MockBridge
        root.render(
          <React.StrictMode>
            <Root>
              <App bridge={createMockBridge(mock)} />
            </Root>
          </React.StrictMode>
        )
      })
      // 动态 chunk 拉取失败（dev 下改了文件、网络中断等）：页面停在启动层不做切换，也不进入真实配对流程
      // （预览页没有可用的连接票据），只在控制台留下线索。
      .catch((err) => {
        console.error('[mock] 加载 mock 后端失败', err)
      })
    return
  }
  root.render(
    <React.StrictMode>
      <Root>
        <App bridge={{ use: usePlusBridge, onFrame: plusOnFrame }} />
      </Root>
    </React.StrictMode>
  )
}

/** 手机网页端二开入口（`src/mobile-plus/index.html`）：原版 `src/mobile/main.tsx` 保持不动。 */
boot()
prepareIosStartupImage()
