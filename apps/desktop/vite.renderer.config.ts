import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import pkg from './package.json'

/**
 * **只跑 renderer** 的 vite 配置：在纯浏览器里打开真实前端（配合 `src/renderer/src/dev-mock/`）。
 *
 * 与 `electron.vite.config.ts` 的关系：那份是 Electron 开发/构建用的（主进程 + preload + renderer），
 * 不能动。这份是它的 renderer 段的**独立副本**，只为了让 `vite` 单独起一个 http 服务。
 * 两者共享的项（alias / react 插件 / __APP_VERSION__）必须保持一致，改一处要同步另一处 ——
 * `__APP_VERSION__` 尤其：`define` 里缺它，引用 `__APP_VERSION__` 的代码会在运行时报未定义。
 *
 * 用法：`pnpm dev:renderer`（见 package.json），然后开 http://127.0.0.1:5173
 * 不走这个配置时（Electron 开发）：`pnpm dev`。
 */
export default defineConfig({
  /* root 指向 renderer，index.html 就在这里；否则 vite 会去仓库根找入口。 */
  root: resolve('src/renderer'),
  resolve: {
    alias: {
      '@renderer': resolve('src/renderer/src')
    }
  },
  plugins: [react()],
  /* 与 electron.vite.config.ts:39-41 一致：版本号唯一来源是本包 package.json。 */
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version)
  },
  server: {
    /* 沿用既有约定：显式绑 IPv4 回环 + 定端口。
       Node 18+ 下 localhost 可能先解析到 ::1，浏览器若走 IPv4 就会 ERR_CONNECTION_REFUSED；
       绑 127.0.0.1 即根治。strictPort：5173 被占就报错，**不要自动换端口** ——
       换了端口用户按文档打不开，还以为服务没起。 */
    host: '127.0.0.1',
    port: 5173,
    strictPort: true
  },
  build: {
    /* 只为验证配置有效（构建能过）；产物落 tmp 目录，不覆盖 out/ 里 Electron 的产物。 */
    outDir: resolve('../../.deva/qa/dist/renderer-preview'),
    emptyOutDir: true
  }
})