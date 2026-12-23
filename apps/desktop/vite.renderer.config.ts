import { resolve } from 'path'
import { defineConfig } from 'vite'
import { rendererShared } from './vite.renderer-shared'

/**
 * **只跑 renderer** 的 vite 配置：在纯浏览器里打开真实前端（配合 `src/renderer/src/dev-mock/`）。
 *
 * 与 `electron.vite.config.ts` 的关系：那份是 Electron 开发/构建用的（主进程 + preload + renderer），
 * 不能动。这份只为了让 `vite` 单独起一个 http 服务。
 * 与预览构建共用的项（`@renderer` 别名 / react 插件 / `__APP_VERSION__`）来自 `vite.renderer-shared.ts`，
 * 只在那里改一次，不再各写一份。
 *
 * 用法：`pnpm dev:renderer`（见 package.json），然后开 http://127.0.0.1:5173
 * 不走这个配置时（Electron 开发）：`pnpm dev`。
 */
export default defineConfig({
  /* root 指向 renderer，index.html 就在这里；否则 vite 会去仓库根找入口。 */
  root: resolve('src/renderer'),
  ...rendererShared(__dirname),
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
