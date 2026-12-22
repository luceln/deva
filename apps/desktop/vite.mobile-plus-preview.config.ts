import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * #138 阶段 1：手机端原型预览的独立构建（`src/mobile-plus/preview.html` → `out/mobile-preview/`）。
 * 与正式构建（`vite.mobile-plus.config.ts` → `out/mobile/`）互不影响：只打 preview 入口、恒开 mock，
 * 产物相对路径且自包含，供 PC 托管到 `http://127.0.0.1:17800/preview/<sid>/<id>/` 后给同 Wi-Fi 手机打开。
 * publicDir 一并复制 favicon 等静态资源，保证产物目录不依赖 dev server 或外部路径。
 */
export default defineConfig({
  root: resolve(__dirname, 'src/mobile-plus'),
  base: './',
  publicDir: resolve(__dirname, 'src/mobile/public'),
  resolve: {
    alias: { '@renderer': resolve(__dirname, 'src/renderer/src') }
  },
  plugins: [
    react(),
    // 输入文件叫 preview.html（与产品 index.html 区分），产物改名为 index.html：
    // 主进程在 `/preview/<sid>/<id>/` 下直接按目录根文件托管，静态服务器默认认 index.html。
    {
      name: 'preview-html-as-index',
      enforce: 'post' as const,
      generateBundle(_options, bundle) {
        const html = bundle['preview.html']
        if (!html) return
        delete bundle['preview.html']
        html.fileName = 'index.html'
        bundle['index.html'] = html
      }
    }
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
