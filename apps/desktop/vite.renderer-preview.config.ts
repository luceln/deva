import { resolve } from 'path'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { rendererShared } from './vite.renderer-shared'
import { previewHeadPlugin } from './vite.preview-shared'

/**
 * #138 阶段 2/3：PC 原型预览的独立构建（`src/renderer/index.html` → `out/pc-preview/`）。
 *
 * 复用产品渲染层入口、不另建 preview 入口：`src/renderer/src/main.tsx` 首行是 `dev-mock/install`，
 * 纯浏览器（没有 Electron 的 `window.deva`）里自动挂假桥——产物一打开就是带 mock 数据的 PC 界面。
 * 与正式构建（`electron-vite build` → `out/renderer`）互不影响。
 *
 * 阶段 3：用 `vite-plugin-singlefile` 把 JS / CSS 全部内联进一个 `index.html`（自包含、可整体下发）；
 * 同一份产物要由桌面端自带 HTTP 服务挂在 `/preview/<sid>/<id>/` 子路径下，所以 base 必须是相对路径。
 * head 里注入预览专用窄 CSP 与空 favicon，见 `vite.preview-shared.ts` 的 `previewHeadPlugin()`。
 *
 * 与 dev 配置共用的项（`@renderer` 别名 / react 插件 / `__APP_VERSION__`）来自 `vite.renderer-shared.ts`。
 *
 * 用法：`npm run build:pc-preview`（已挂进 `build` 链），产物 `out/pc-preview/index.html`。
 */
const shared = rendererShared(__dirname)

export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  resolve: shared.resolve,
  define: shared.define,
  plugins: [...shared.plugins, previewHeadPlugin(), viteSingleFile({ useRecommendedBuildConfig: true })],
  build: {
    outDir: resolve(__dirname, 'out/pc-preview'),
    emptyOutDir: true,
    target: 'es2020'
  }
})
