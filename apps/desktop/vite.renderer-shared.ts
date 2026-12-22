import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import pkg from './package.json'

/**
 * renderer 的 **dev 与预览构建共用**的 vite 配置片段（唯一来源）：`@renderer` 别名、react 插件、`__APP_VERSION__`。
 *
 * 由 `vite.renderer.config.ts`（`dev:renderer`）与 `vite.renderer-preview.config.ts`（`build:pc-preview`）展开复用，
 * 避免同一组共享项在两份 config 里各写一遍——`__APP_VERSION__` 漏一处，引用它的代码就会在运行时报未定义。
 *
 * `dir` 传各 config 自己的 `__dirname`：config 被 vite 打包执行后 `__dirname` 的语义会漂，
 * 由调用方给出配置所在目录更稳（本函数内不再依赖 `__dirname`）。
 *
 * 注：`electron.vite.config.ts`（上游文件）的 renderer 段仍自带同样的 alias / react / define，
 * 那是 Electron 开发与正式构建入口，改它属于上游合并面，这里不接管。
 */
export function rendererShared(dir: string) {
  return {
    resolve: {
      alias: { '@renderer': resolve(dir, 'src/renderer/src') }
    },
    plugins: [react()],
    // 与 electron.vite.config.ts 一致：版本号唯一来源是本包 package.json。
    define: { __APP_VERSION__: JSON.stringify(pkg.version) }
  }
}
