import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import pkg from './package.json'

/**
 * #138 阶段 2：PC 原型预览的独立构建（`src/renderer/index.html` → `out/pc-preview/`）。
 *
 * 复用产品渲染层入口、不另建 preview 入口：`src/renderer/src/main.tsx` 首行是 `dev-mock/install`，
 * 纯浏览器（没有 Electron 的 `window.deva`）里自动挂假桥——产物一打开就是带 mock 数据的 PC 界面。
 * 与正式构建（`electron-vite build` → `out/renderer`）互不影响。
 *
 * `base: './'`：同一份产物要由桌面端自带 HTTP 服务挂在 `/preview/<sid>/<id>/` 子路径下，
 * 绝对 `/assets/...` 会 404（同 `vite.mobile-plus-preview.config.ts`）。
 *
 * 共享项（alias `@renderer` / `react()` / `__APP_VERSION__`）与 `vite.renderer.config.ts`、
 * `electron.vite.config.ts` 的 renderer 段保持一致，改一处要同步另一处——`__APP_VERSION__` 尤其，
 * `define` 里缺它，引用它的代码会在运行时报未定义（见 `vite.renderer.config.ts` 顶部注释）。
 *
 * 用法：`npm run build:pc-preview`（已挂进 `build` 链），产物 `out/pc-preview/index.html` + `assets/`。
 */
export default defineConfig({
  root: resolve(__dirname, 'src/renderer'),
  base: './',
  resolve: {
    alias: { '@renderer': resolve(__dirname, 'src/renderer/src') }
  },
  plugins: [
    react(),
    /* 预览产物自带一个空 favicon：`/favicon.ico` 在源站根、不在 `/preview/<sid>/<id>/` 下，
       不写 `<link rel="icon">` 时 Chrome 会自动去请求它并 404（#138 阶段 2 验收 FAIL）。
       只注入到预览构建产物，产品 renderer 的 index.html 与原版 favicon 行为不动。 */
    {
      name: 'preview-empty-favicon',
      transformIndexHtml: {
        order: 'post' as const,
        handler: (html: string) =>
          html.replace('</head>', '    <link rel="icon" href="data:," />\n  </head>')
      }
    }
  ],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version)
  },
  build: {
    outDir: resolve(__dirname, 'out/pc-preview'),
    emptyOutDir: true,
    target: 'es2020'
  }
})
