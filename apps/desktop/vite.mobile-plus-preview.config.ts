import { resolve } from 'path'
import { defineConfig } from 'vite'
import { viteSingleFile } from 'vite-plugin-singlefile'
import { previewHeadPlugin } from './vite.preview-shared'

/**
 * #138 阶段 1/3：手机端原型预览的独立构建（`src/mobile-plus/preview.html` → `out/mobile-preview/`）。
 * 与正式构建（`vite.mobile-plus.config.ts` → `out/mobile/`）互不影响：只打 preview 入口、恒开 mock，
 * 产物自包含，供 PC 托管到 `http://127.0.0.1:17800/preview/<sid>/<id>/` 后给同 Wi-Fi 手机打开。
 *
 * 阶段 3：`vite-plugin-singlefile` 把 JS / CSS 内联进单个 HTML；输入文件仍叫 `preview.html`，
 * 用插件的 `outputFileName: 'index.html'` 改名（主进程在 `/preview/<sid>/<id>/` 下按目录根文件托管，
 * 静态服务器默认认 index.html），替掉原先手写的 preview-html-as-index 插件。
 * head 里注入预览专用窄 CSP，见 `vite.preview-shared.ts` 的 `previewHeadPlugin()`。
 * `publicDir` 保留：favicon.svg 等静态资源仍复制到产物目录，LAN 托管时手机标签页有图标。
 */
export default defineConfig({
  root: resolve(__dirname, 'src/mobile-plus'),
  base: './',
  publicDir: resolve(__dirname, 'src/mobile/public'),
  plugins: [
    previewHeadPlugin(),
    viteSingleFile({ useRecommendedBuildConfig: true, outputFileName: 'index.html' })
  ],
  build: {
    outDir: resolve(__dirname, 'out/mobile-preview'),
    emptyOutDir: true,
    target: 'es2020',
    rollupOptions: {
      input: resolve(__dirname, 'src/mobile-plus/preview.html')
    }
  }
})
