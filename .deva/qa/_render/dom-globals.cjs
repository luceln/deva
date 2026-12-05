/**
 * 给 SSR 准备最小的浏览器全局（有些组件在模块顶层或渲染期读 `window` / `document`）。
 *
 * 这不是浏览器模拟：只是让 `document.documentElement.setAttribute` 这类无害调用不炸。
 * 任何**依赖真实布局**的断言都不该在这里做（要布局请用 puppeteer + 真浏览器）。
 */
function installDomGlobals() {
  if (global.__devaQaDom) return
  const noop = () => {}
  const el = () => ({
    style: {},
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    setAttribute: noop,
    getAttribute: () => null,
    appendChild: noop,
    removeChild: noop,
    addEventListener: noop,
    removeEventListener: noop,
    getBoundingClientRect: () => ({ top: 0, left: 0, width: 0, height: 0, bottom: 0, right: 0 })
  })
  const localStorage = {
    getItem: () => null,
    setItem: noop,
    removeItem: noop,
    clear: noop
  }
  global.localStorage = localStorage
  global.document = {
    documentElement: el(),
    body: el(),
    head: el(),
    createElement: el,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: noop,
    removeEventListener: noop
  }
  global.navigator = { language: 'zh-CN', languages: ['zh-CN'], userAgent: 'node-qa' }
  global.window = {
    deva: {
      config: { get: async () => null, set: async () => {} },
      chat: {},
      extension: undefined
    },
    localStorage,
    document: global.document,
    addEventListener: noop,
    removeEventListener: noop,
    matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }),
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    cancelAnimationFrame: noop
  }
  global.matchMedia = global.window.matchMedia
  global.requestAnimationFrame = global.window.requestAnimationFrame
  global.__devaQaDom = true
}

module.exports = { installDomGlobals }