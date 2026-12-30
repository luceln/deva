#!/usr/bin/env node
/**
 * #139 / #138 行为判据：内置浏览器「打开原型」与设备预设、PC 原型缩放换算。
 *
 * 测的是**产品真身**（esbuild 打包 host.ts / pages.ts / errors.ts / device-presets.ts /
 * pc-preview-geom.ts，electron 用桩），不是从源码抽文本、也不在判据里复刻一份逻辑：
 *   D  并发判重：同一 URL 同一 tick 两次 / Promise.all 两次 → 只建一个标签，intendedUrl 生效
 *   R  预览新鲜度：openUrlInBrowser 传 refreshUrl 时复用分支也按最新地址重新载入（不靠 reload 旧内容）；
 *                同址不同 ?v= 仍只开一个标签（版本戳不参与判重）
 *   S  scale 钳制：applyDeviceToPage 在不同容器宽高下把 scale 夹在 [0.1, 1]
 *   P  默认预设：defaultPresetForKind('mobile')==='iphone-16'、('pc')==='auto'；
 *                openUrlInBrowser 按 kind 给新标签落对应预设（mobile→iphone-16，pc/缺省→auto）
 *   E  错误文案：loadErrorText 对 ERR_CONNECTION_REFUSED / ERR_CERT_* 输出中文
 *   G  缩放纯函数：pcPreviewScale(boxW) / pcViewportHeight(boxH, scale)
 *
 * 用法：
 *   node .deva/qa/check-proto-open-behavior.cjs
 *   node .deva/qa/check-proto-open-behavior.cjs --break=dedup|fresh|scale|default|errtext|geom
 * 退出码：0 全通过；1 有失败 / 反向注入没变色
 */
const esbuild = require('esbuild')
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src')
const BROWSER = path.join(SRC, 'main/services/browser')
const OUT = path.join(QA, 'dist', 'proto-open-behavior')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

/* --------------------------------------------------------------------------
 * electron 桩：只实现被测路径（打开窗口 / 建标签 / 设备模拟）会碰到的 API。
 * 每个 wc 把 enableDeviceEmulation / disableDeviceEmulation / loadURL 的调用记下来，
 * 判据从「页面对象的 wc」上直接读，不靠猜。
 * ------------------------------------------------------------------------ */
const ELECTRON_STUB = `
const registry = { windows: [], views: [], contentSize: [1280, 820], wcs: [] }

function makeWebContents(tag) {
  const listeners = new Map()
  const wc = {
    __tag: tag,
    __emulation: [],
    __disabled: 0,
    __loadedUrls: [],
    __dbgAttached: false,
    isDestroyed: () => false,
    close() {},
    destroy() {},
    setAudioMuted() {},
    setWindowOpenHandler() {},
    setFrameRate() {},
    insertCSS: async () => 'key',
    executeJavaScript: async () => undefined,
    capturePage: async () => ({}),
    loadURL: async (url) => { wc.__loadedUrls.push(url) },
    getURL: () => wc.__currentUrl || 'about:blank',
    getTitle: () => '',
    isLoading: () => false,
    stop() {},
    reload() {},
    send() {},
    navigationHistory: {
      length: () => 0,
      getActiveIndex: () => -1,
      getEntryAtIndex: () => null,
      removeEntryAtIndex() {},
      canGoBack: () => false,
      canGoForward: () => false
    },
    debugger: {
      isAttached: () => wc.__dbgAttached === true,
      attach: () => { wc.__dbgAttached = true },
      detach() {},
      on() {},
      off() {},
      sendCommand: async () => ({})
    },
    enableDeviceEmulation: (opts) => { wc.__emulation.push(opts) },
    disableDeviceEmulation: () => { wc.__disabled += 1 },
    on: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn) },
    once: (ev, fn) => { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn) },
    off: () => {},
    emit(ev, ...args) { for (const fn of listeners.get(ev) || []) fn(...args) }
  }
  registry.wcs.push(wc)
  return wc
}

class BrowserWindow {
  constructor(opts) {
    this.__opts = opts || {}
    this.__destroyed = false
    this.__bounds = { x: 0, y: 0, width: this.__opts.width || 1280, height: this.__opts.height || 820 }
    this.webContents = makeWebContents('window-wc')
    this.contentView = { addChildView() {}, removeChildView() {} }
    registry.windows.push(this)
  }
  isDestroyed() { return this.__destroyed }
  destroy() { this.__destroyed = true }
  close() {}
  on() {}
  once() {}
  off() {}
  loadURL() { return Promise.resolve() }
  loadFile() { return Promise.resolve() }
  show() {}
  showInactive() {}
  focus() {}
  blur() {}
  isMinimized() { return false }
  isMaximized() { return false }
  isFullScreen() { return false }
  isFocused() { return false }
  restore() {}
  unmaximize() {}
  maximize() {}
  setBounds(b) { this.__bounds = b }
  getBounds() { return this.__bounds }
  getContentSize() { return registry.contentSize.slice() }
  setSkipTaskbar() {}
  setAlwaysOnTop() {}
  setPosition() {}
  setTitleBarOverlay() {}
}

class WebContentsView {
  constructor(opts) {
    this.__opts = opts || {}
    this.webContents = makeWebContents('view-wc')
    this.__bounds = { x: 0, y: 0, width: 0, height: 0 }
    registry.views.push(this)
  }
  setBounds(b) { this.__bounds = b }
  getBounds() { return this.__bounds }
  setVisible() {}
}

const sessionObj = {
  setUserAgent() {},
  getUserAgent: () => 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130 Safari/537.36 Electron/33',
  setPermissionRequestHandler() {},
  setPermissionCheckHandler() {},
  on() {}
}

const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 }]

module.exports = {
  app: {
    isPackaged: false,
    getPath: (k) => (k === 'downloads' ? require('os').tmpdir() : require('os').tmpdir()),
    getName: () => 'deva',
    getVersion: () => '0.0.0-test',
    whenReady: async () => {},
    on() {},
    once() {}
  },
  BrowserWindow,
  WebContentsView,
  session: { fromPartition: () => sessionObj },
  screen: {
    on() {},
    getAllDisplays: () => displays,
    getDisplayMatching: () => displays[0]
  },
  Menu: { buildFromTemplate: (items) => ({ popup: (o) => { if (o && o.callback) o.callback() } }), setApplicationMenu() {} },
  clipboard: { writeText() {}, readText: () => '' },
  nativeTheme: { shouldUseDarkColors: false, on() {}, off() {} },
  shell: { openExternal: async () => {} },
  ipcMain: { handle() {}, handleOnce() {}, on() {}, once() {}, off() {}, removeHandler() {} },
  nativeImage: {
    createFromPath: () => ({ isEmpty: () => true, toDataURL: () => '', addRepresentation() {} }),
    createFromBuffer: () => ({ isEmpty: () => true, toDataURL: () => '', addRepresentation() {} }),
    createEmpty: () => ({ isEmpty: () => true, toDataURL: () => '', addRepresentation() {} })
  },
  Notification: class Notification { static isSupported() { return false } on() {} show() {} },
  __test: {
    registry,
    setContentSize(w, h) { registry.contentSize = [w, h] },
    resetContentSize() { registry.contentSize = [1280, 820] }
  }
}
`

function writeStubs() {
  fs.mkdirSync(OUT, { recursive: true })
  const electron = path.join(OUT, 'electron-stub.cjs')
  fs.writeFileSync(electron, ELECTRON_STUB, 'utf8')
  const toolkit = path.join(OUT, 'toolkit-stub.cjs')
  fs.writeFileSync(toolkit, 'module.exports = { is: { dev: false, devKeys: [], mac: false, linux: false, windows: true } }\n', 'utf8')
  const locale = path.join(OUT, 'locale-stub.cjs')
  fs.writeFileSync(locale, 'module.exports = { isEn: () => false }\n', 'utf8')
  const tray = path.join(OUT, 'tray-stub.cjs')
  fs.writeFileSync(tray, 'module.exports = { getAppIcon: () => null }\n', 'utf8')
  return { electron, toolkit, locale, tray }
}

function swap(src, anchor, repl, tag) {
  if (!src.includes(anchor)) throw new Error(`break ${tag} 锚点没命中：${anchor}`)
  return src.replace(anchor, repl)
}

/* --------------------------------------------------------------------------
 * --break 反向注入：每项故意弄坏一条被测行为，对应断言必须变红。
 * ------------------------------------------------------------------------ */
function breakPlugin(stubs) {
  const loadPatched = (filter, patch) => ({
    name: 'break-proto-open',
    setup(build) {
      build.onLoad({ filter }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        src = patch(src)
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  })
  const patches = []
  if (BREAK === 'dedup') {
    patches.push(
      loadPatched(/browser[\\/]host\.ts$/, (src) =>
        swap(src, '  if (p.intendedUrl && samePageUrl(p.intendedUrl, url)) return true', '  if (false) return true', 'dedup')
      )
    )
  }
  if (BREAK === 'scale') {
    patches.push(
      loadPatched(/browser[\\/]host\.ts$/, (src) =>
        swap(
          src,
          '  const scale = Math.max(0.1, Math.min(1, c.width / preset.width, c.height / preset.height))',
          '  const scale = Math.min(1, c.width / preset.width, c.height / preset.height)',
          'scale'
        )
      )
    )
  }
  if (BREAK === 'default') {
    patches.push(
      loadPatched(/shared[\\/]device-presets\.ts$/, (src) =>
        swap(src, "  return kind === 'mobile' ? 'iphone-16' : 'auto'", "  return kind === 'mobile' ? 'auto' : 'iphone-16'", 'default')
      )
    )
  }
  if (BREAK === 'errtext') {
    patches.push(
      loadPatched(/browser[\\/]errors\.ts$/, (src) =>
        swap(src, "  ERR_CONNECTION_REFUSED: '连接被拒绝（服务可能没有启动）',", "  ERR_CONNECTION_REFUSED: 'connection refused',", 'errtext')
      )
    )
  }
  if (BREAK === 'fresh') {
    /* 预览地址不刷新：复用分支不再重新载入 → R2 必须变红（R1 走新建分支，不受影响） */
    patches.push(
      loadPatched(/browser[\\/]host\.ts$/, (src) =>
        swap(src, '    if (refreshUrl && !sameUrl(existing.intendedUrl ?? existing.wc.getURL(), url)) {', '    if (false) {', 'fresh')
      )
    )
  }
  if (BREAK === 'geom') {
    patches.push(
      loadPatched(/mobile-plus[\\/]pc-preview-geom\.ts$/, (src) =>
        swap(src, '  return boxW > 0 ? boxW / PC_VIEWPORT_WIDTH : 0', '  return boxW > 0 ? boxW / 1000 : 0', 'geom')
      )
    )
  }
  return patches
}

async function buildBundle() {
  const stubs = writeStubs()
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const bundle = path.join(OUT, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(
    entry,
    [
      `export * from ${JSON.stringify(path.join(BROWSER, 'host.ts'))}`,
      `export * as pages from ${JSON.stringify(path.join(BROWSER, 'pages.ts'))}`,
      `export { loadErrorText } from ${JSON.stringify(path.join(BROWSER, 'errors.ts'))}`,
      `export { defaultPresetForKind, DEVICE_PRESETS } from ${JSON.stringify(path.join(SRC, 'shared/device-presets.ts'))}`,
      `export { pcPreviewScale, pcViewportHeight, PC_VIEWPORT_WIDTH } from ${JSON.stringify(path.join(SRC, 'mobile-plus/pc-preview-geom.ts'))}`,
      `export * as __electronStub from ${JSON.stringify(stubs.electron)}`
    ].join('\n'),
    'utf8'
  )

  const stubPlugin = {
    name: 'stub-deps',
    setup(build) {
      build.onResolve({ filter: /^@electron-toolkit\/utils$/ }, () => ({ path: stubs.toolkit }))
      build.onResolve({ filter: /^\.\.\/\.\.\/locale$/ }, () => ({ path: stubs.locale }))
      build.onResolve({ filter: /^\.\.\/tray-icon$/ }, () => ({ path: stubs.tray }))
    }
  }

  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile: bundle,
    logLevel: 'error',
    alias: { electron: stubs.electron },
    plugins: [stubPlugin, ...breakPlugin(stubs)]
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  return bundle
}

/* --------------------------------------------------------------------------
 * 断言
 * ------------------------------------------------------------------------ */
let pass = 0
let fail = 0
const results = []
const check = (id, label, cond, detail) => {
  const good = !!cond
  results.push({ id, good })
  if (good) {
    pass++
    console.log(`  PASS ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fail++
    console.log(`  FAIL ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}
const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const bundle = await buildBundle()
  const mod = require(bundle)
  const stub = mod.__electronStub
  const reg = stub.__test.registry

  /* 注册窗口页工厂：让 createPage(visible=true) 走 kind='window' 的真路径（openUrlInBrowser 只认 window 标签）。 */
  mod.registerBrowserIpc()
  stub.__test.setContentSize(1280, 820)

  const norm = (u) => new URL(u).href
  const urlA = 'http://127.0.0.1:9/preview/index.html'
  /* 每个对话/全局都有标签上限（每对话 3、合计 6），测完一组就清空，避免互相挤掉导致断言失真。 */
  const closeAll = () => mod.pages.disposeAllPages()

  /* ── D：并发判重 ── */
  {
    const r1 = mod.openUrlInBrowser('s-conc-1', urlA)
    const r2 = mod.openUrlInBrowser('s-conc-1', urlA)
    const pages = mod.pages.sessionPages('s-conc-1')
    check('D1', '同一 tick 两次 openUrlInBrowser 只建一个标签', pages.length === 1 && r1.ok && r2.ok && r1.tabId === r2.tabId, JSON.stringify({ r1, r2, n: pages.length }))
    check('D2', '新标签 intendedUrl = 规范化后的网址', !!pages[0] && pages[0].intendedUrl === norm(urlA), pages[0] && pages[0].intendedUrl)
    closeAll()

    const pair = await Promise.all([
      Promise.resolve().then(() => mod.openUrlInBrowser('s-conc-2', urlA)),
      Promise.resolve().then(() => mod.openUrlInBrowser('s-conc-2', urlA))
    ])
    const pages2 = mod.pages.sessionPages('s-conc-2')
    check('D3', 'Promise.all 两次并发也只有一个标签', pages2.length === 1 && pair[0].tabId === pair[1].tabId, JSON.stringify({ pair, n: pages2.length }))
    closeAll()

    /* 反向保护：不同 URL 不该被误判为同一个（判重不能过度） */
    const d1 = mod.openUrlInBrowser('s-conc-3', urlA)
    const d2 = mod.openUrlInBrowser('s-conc-3', 'http://127.0.0.1:9/other/index.html')
    check('D4', '不同 URL 各建一个标签（不误合并）', mod.pages.sessionPages('s-conc-3').length === 2 && d1.tabId !== d2.tabId, JSON.stringify({ d1, d2 }))
    closeAll()

    /* 末尾斜杠：sameUrl 忽略尾部斜杠，仍算同一个 */
    const e1 = mod.openUrlInBrowser('s-conc-4', 'http://127.0.0.1:9/preview/')
    const e2 = mod.openUrlInBrowser('s-conc-4', 'http://127.0.0.1:9/preview')
    check('D5', '仅末尾斜杠不同的 URL 复用同一标签', mod.pages.sessionPages('s-conc-4').length === 1 && e1.tabId === e2.tabId, JSON.stringify({ e1, e2 }))
    closeAll()

    /* intendedUrl 之后被清掉后，同 URL 仍靠 wc.getURL() 命中（模拟已落地导航） */
    const f1 = mod.openUrlInBrowser('s-conc-5', urlA)
    const fp = mod.pages.sessionPages('s-conc-5')[0]
    if (fp) {
      fp.wc.__currentUrl = norm(urlA)
      fp.intendedUrl = undefined
    }
    const f2 = mod.openUrlInBrowser('s-conc-5', urlA)
    check('D6', '已落地同 URL（无 intendedUrl）也复用已有标签', !!fp && mod.pages.sessionPages('s-conc-5').length === 1 && f1.tabId === f2.tabId, JSON.stringify({ f1, f2, n: mod.pages.sessionPages('s-conc-5').length }))
    closeAll()
  }

  /* ── R：预览地址每次打开都重新取（防「点交付卡看到旧页面」） ──
     交付卡的 localUrl 在 inspect 那一刻算好、存进 React state；预览重新登记（产物更新）后，
     用户再点「查看原型」拿到的仍是旧字符串。旧标签又被 openUrlInBrowser 复用（同 URL 不重载），
     于是同 URL 的第二次打开看不到新页面。这里锁住两件事：
       R1 同一个标签再次打开时，先取最新地址（refreshUrl 被调用），把带版本戳的新 URL 载入；
       R2 判重按「URL 去掉查询串与尾部斜杠」比较，版本戳不参与，不会同页开成两个标签。 */
  {
    let calls = 0
    const r1 = mod.openUrlInBrowser('s-fresh-1', urlA, undefined, () => {
      calls++
      return `${urlA}?v=${calls}`
    })
    const p1 = mod.pages.sessionPages('s-fresh-1')[0]
    await wait(10) // loadURL 在 ensureCdp 之后：给它几个 tick 落地
    check('R1', '新建标签时取最新地址并载入（refreshUrl 被调用一次）', r1.ok && calls === 1 && !!p1 && p1.wc.__loadedUrls[p1.wc.__loadedUrls.length - 1] === `${urlA}?v=1`, JSON.stringify({ calls, loaded: p1 && p1.wc.__loadedUrls }))
    closeAll()

    // 产物已更新：标签还在（同页），refreshUrl 这次给新版本戳 → 必须复用标签并重新载入新地址
    let calls2 = 0
    const a1 = mod.openUrlInBrowser('s-fresh-2', urlA, undefined, () => `${urlA}?v=${++calls2}`)
    await wait(10)
    const ap = mod.pages.sessionPages('s-fresh-2')[0]
    if (ap) {
      ap.wc.__currentUrl = norm(`${urlA}?v=1`)
      ap.intendedUrl = undefined
    }
    const before = ap ? ap.wc.__loadedUrls.length : 0
    let reloaded = null
    if (ap) ap.wc.reload = () => { reloaded = 'reload' }
    const a2 = mod.openUrlInBrowser('s-fresh-2', urlA, undefined, () => `${urlA}?v=${++calls2}`)
    await wait(10) // 复用分支的重新载入同样排在 ensureCdp 之后
    const loadedNew = !!ap && ap.wc.__loadedUrls.length > before && ap.wc.__loadedUrls[ap.wc.__loadedUrls.length - 1] === `${urlA}?v=2`
    check(
      'R2',
      '复用已有标签时也重新取地址并载入新版本（不靠 reload 同一份旧内容）',
      !!a1.ok && !!a2.ok && a1.tabId === a2.tabId && mod.pages.sessionPages('s-fresh-2').length === 1 && loadedNew && reloaded === null,
      JSON.stringify({ a1, a2, calls2, loaded: ap && ap.wc.__loadedUrls, reloaded })
    )
    closeAll()

    // 版本戳不参与判重：同 URL 不同 ?v= 仍只开一个标签
    const b1 = mod.openUrlInBrowser('s-fresh-3', `${urlA}?v=7`)
    const b2 = mod.openUrlInBrowser('s-fresh-3', `${urlA}?v=8`)
    check('R3', '同址不同版本戳仍复用同一个标签（版本戳不参与判重）', b1.ok && b2.ok && b1.tabId === b2.tabId && mod.pages.sessionPages('s-fresh-3').length === 1, JSON.stringify({ b1, b2, n: mod.pages.sessionPages('s-fresh-3').length }))
    closeAll()
  }

  /* ── S：scale 钳制 ── */
  {
    const preset = mod.DEVICE_PRESETS.find((p) => p.id === 'iphone-16')
    const run = (sid, w, h) => {
      stub.__test.setContentSize(w, h)
      mod.openUrlInBrowser(sid, `http://127.0.0.1:9/scale/${sid}.html`, 'mobile')
      const page = mod.pages.sessionPages(sid)[0]
      const em = page.wc.__emulation[page.wc.__emulation.length - 1]
      const view = reg.views.find((x) => x.webContents === page.wc)
      const bounds = view ? { ...view.getBounds() } : null
      closeAll()
      return { page, em, bounds }
    }

    const big = run('s-scale-big', 2000, 2000)
    check('S1', '大容器 → scale 封顶 1（不超过 1）', big.em && big.em.scale === 1, JSON.stringify(big.em))
    check('S2', 'enableDeviceEmulation 用 iphone-16 视口（393×852, dpr 3）', big.em && big.em.viewSize && big.em.viewSize.width === preset.width && big.em.viewSize.height === preset.height && big.em.deviceScaleFactor === preset.dpr, JSON.stringify(big.em))

    const tiny = run('s-scale-tiny', 120, 100)
    check('S3', '极小容器 → scale 被夹到下限 0.1', tiny.em && tiny.em.scale === 0.1, JSON.stringify(tiny.em))

    const wideShort = run('s-scale-wide-short', 1200, 500)
    const narrowTall = run('s-scale-narrow-tall', 300, 1000)
    for (const [id, name, got] of [['S4', '宽矮容器（高受限）', wideShort], ['S5', '窄高容器（宽受限）', narrowTall]]) {
      const em = got.em
      const s = em ? em.scale : null
      check(id, `${name} → scale 落在 (0.1, 1) 内`, typeof s === 'number' && s > 0.1 && s < 1, JSON.stringify(em))
      // 用视图实际 bounds 核对：scale = min(1, cw/393, ch/852) 四舍五入到 3 位
      const b = got.bounds
      const expected = b ? Math.round(Math.min(1, b.width / preset.width, b.height / preset.height) * 1000) / 1000 : null
      check(id + 'e', `${name} → scale 等于容器宽高算出的值`, !!b && s === expected, JSON.stringify({ scale: s, expected, bounds: b }))
    }

    const mid = run('s-scale-mid', 500, 600)
    const midScale = mid.em ? mid.em.scale : null
    check('S6', '中间容器 scale 与容器同向变化（500 宽 < 2000 宽的 1）', typeof midScale === 'number' && midScale < 1 && midScale > 0.1, JSON.stringify(mid.em))
    check('S7', '所有容器 scale 都在 [0.1, 1] 内', [big, tiny, wideShort, narrowTall, mid].every((x) => x.em && x.em.scale >= 0.1 && x.em.scale <= 1), JSON.stringify([big, tiny, wideShort, narrowTall, mid].map((x) => x.em && x.em.scale)))
  }

  /* ── P：默认预设 ── */
  {
    check('P1', "defaultPresetForKind('mobile') === 'iphone-16'", mod.defaultPresetForKind('mobile') === 'iphone-16', mod.defaultPresetForKind('mobile'))
    check('P2', "defaultPresetForKind('pc') === 'auto'", mod.defaultPresetForKind('pc') === 'auto', mod.defaultPresetForKind('pc'))

    const m = mod.openUrlInBrowser('s-preset-mobile', 'http://127.0.0.1:9/p/m.html', 'mobile')
    const pm = mod.pages.sessionPages('s-preset-mobile')[0]
    check('P3', "openUrlInBrowser(kind='mobile') → 标签 device=iphone-16 并启用模拟", m.ok && pm && pm.device === 'iphone-16' && pm.wc.__emulation.length > 0, JSON.stringify({ device: pm && pm.device, em: pm && pm.wc.__emulation.length }))

    const c = mod.openUrlInBrowser('s-preset-pc', 'http://127.0.0.1:9/p/pc.html', 'pc')
    const pc = mod.pages.sessionPages('s-preset-pc')[0]
    check('P4', "openUrlInBrowser(kind='pc') → 标签 device=auto 并关闭模拟", c.ok && pc && pc.device === 'auto' && pc.wc.__disabled > 0 && pc.wc.__emulation.length === 0, JSON.stringify({ device: pc && pc.device, disabled: pc && pc.wc.__disabled }))

    const n = mod.openUrlInBrowser('s-preset-none', 'http://127.0.0.1:9/p/none.html')
    const pn = mod.pages.sessionPages('s-preset-none')[0]
    check('P5', 'openUrlInBrowser 不给 kind → 默认 auto（不模拟）', n.ok && pn && pn.device === 'auto' && pn.wc.__disabled > 0, JSON.stringify({ device: pn && pn.device }))
    closeAll()
  }

  /* ── E：错误文案 ── */
  {
    const refused = mod.loadErrorText('ERR_CONNECTION_REFUSED')
    check('E1', 'ERR_CONNECTION_REFUSED 输出中文「连接被拒绝」', hasCjk(refused) && refused.includes('连接被拒绝'), refused)

    const cert = mod.loadErrorText('ERR_CERT_AUTHORITY_INVALID')
    check('E2', 'ERR_CERT_* 输出中文「证书」', hasCjk(cert) && cert.includes('证书'), cert)

    const cert2 = mod.loadErrorText('net::ERR_CERT_DATE_INVALID at https://x')
    check('E3', '带前缀的 net::ERR_CERT_DATE_INVALID 也识别出证书错误', hasCjk(cert2) && cert2.includes('证书'), cert2)

    const other = mod.loadErrorText('SOMETHING_ELSE')
    check('E4', '未知错误回退中文「页面加载失败」', hasCjk(other) && other.includes('页面加载失败'), other)
  }

  /* ── G：PC 原型缩放纯函数 ── */
  {
    check('G1', 'pcPreviewScale(0) = 0（容器没量到不渲染）', mod.pcPreviewScale(0) === 0, mod.pcPreviewScale(0))
    check('G2', 'pcPreviewScale(640) = 0.5', mod.pcPreviewScale(640) === 0.5, mod.pcPreviewScale(640))
    check('G3', 'pcPreviewScale(1280) = 1', mod.pcPreviewScale(1280) === 1, mod.pcPreviewScale(1280))
    check('G4', 'pcPreviewScale(320) = 0.25', mod.pcPreviewScale(320) === 0.25, mod.pcPreviewScale(320))
    check('G5', 'pcViewportHeight(800, 0.5) = 1600（容器高 / scale）', mod.pcViewportHeight(800, 0.5) === 1600, mod.pcViewportHeight(800, 0.5))
    check('G6', 'pcViewportHeight(800, 1) = 800', mod.pcViewportHeight(800, 1) === 800, mod.pcViewportHeight(800, 1))
    check('G7', 'pcViewportHeight(800, 0) = 0（scale 为 0 不除零）', mod.pcViewportHeight(800, 0) === 0, mod.pcViewportHeight(800, 0))
    check('G8', 'PC_VIEWPORT_WIDTH = 1280', mod.PC_VIEWPORT_WIDTH === 1280, mod.PC_VIEWPORT_WIDTH)
  }

  await wait(20)

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)

  if (!BREAK) {
    process.exit(fail > 0 ? 1 : 0)
  }

  const BREAKS = {
    dedup: ['D1', 'D3', 'D5'],
    /* 预览地址不刷新：复用分支直接用旧 URL → R2 变红（R1 只覆盖新建，不受影响） */
    fresh: ['R2'],
    scale: ['S3'],
    default: ['P1', 'P2', 'P3'],
    errtext: ['E1'],
    geom: ['G2', 'G3', 'G4']
  }
  const want = BREAKS[BREAK]
  if (!want) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAKS).join(' / ')}）`)
    process.exit(1)
  }
  const red = new Set(results.filter((r) => !r.good).map((r) => r.id))
  const missed = want.filter((id) => !red.has(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
})
