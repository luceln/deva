/**
 * 从产品 `i18n/messages.ts` 抽出的中文词条（**运行时读打包产物，不手抄**）。
 *
 * 由 `render-tsx.cjs` 的 `ensureBundles()` 用 esbuild 把 messages.ts 打成
 * `dist/messages.cjs`，这里只取 `messages['zh-CN']`。
 * 词条改了 → 打包产物跟着变 → 组件渲染出的话跟着变 → 断言才有意义。
 */
const path = require('path')

const DIST = path.join(__dirname, '..', 'dist')

function loadZh() {
  // `QA_I18N_ENTRY` 由 `_render/render-tsx.cjs` 的 `ensureMessages()` 配合使用：
  // 反向验证时指向一份**词条文件副本**（删掉某键），注入只发生在副本上，产品源码不动。
  const override = process.env.QA_I18N_ENTRY
  const file = override ? 'messages-override.cjs' : 'messages.cjs'
  const m = require(path.join(DIST, file))
  const zh = m.messages['zh-CN']
  if (!zh) throw new Error(`${file} 里没有 zh-CN`)
  return zh
}

module.exports = { get zh() { return loadZh() } }