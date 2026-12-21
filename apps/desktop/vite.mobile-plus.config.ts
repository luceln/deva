import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * 手机网页端二开层（src/mobile-plus）：在原版 src/mobile 之上追加二开页面与入口。
 * 独立的 Vite 构建，产物同样输出到 out/mobile，由桌面端自带的 HTTP 服务托管。
 * base 用相对路径：同一份产物既能挂在根路径，也能挂在子路径或经反代访问。
 */
export default defineConfig({
  root: resolve(__dirname, 'src/mobile-plus'),
  base: './',
  publicDir: resolve(__dirname, 'src/mobile/public'),
  resolve: {
    // 复用渲染层的头像组件（components/humation.tsx）等。
    alias: { '@renderer': resolve(__dirname, 'src/renderer/src') }
  },
  plugins: [react()],
  // 手机预览要能被同一局域网内的真机访问：监听所有网卡，端口固定 5199（被占用时直接报错，不偷偷换端口）。
  server: {
    host: true,
    port: 5199,
    strictPort: true
  },
  build: {
    outDir: resolve(__dirname, 'out/mobile'),
    emptyOutDir: true,
    target: 'es2020'
  }
})
