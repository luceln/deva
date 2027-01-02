/**
 * 更新类判据脚本（check-preview-update / check-plus-update）共用脚手架。
 * 另外导出 `buildToolSpecsBundle`：读打包后 `toolSpecs` 的那两条判据
 * （check-card-desc-headings / check-board-testfirst-desc）共用同一份装配，见该函数注释。
 *
 * 两个脚本都靠「esbuild 把真源码打成一份内存产物 → 在临时 DEVA_HOME 里 require → 读挂在
 * globalThis 上的控制对象」跑产品真身。路径常量、临时配置目录、esbuild 打包与桩解析、
 * `--break` 反向注入、断言计数与退出码这些**与用例无关**的部分只写这一份：
 * 两边各抄一遍的后果是改一个坑（比如 esbuild 的 nodePaths）要同时改两处，漏一处就假绿。
 *
 * 留在各自脚本里的只有：控制对象字段（fresh 的默认值）、桩的来源里与用例有关的钩子
 * （通过控制对象上的函数回调注入，见 `updaterStubs`）、用例断言与 `BREAKS` / `BREAK_WANT`。
 *
 * 桩的接线约定（`updaterStubs(globalName)` 生成的五个虚拟模块）：
 *   electron            app.getVersion → C.version、isPackaged → C.packaged、ipcMain.handle 记到
 *                       C.ipcHandlers、shell.openExternal 记到 C.openCalls；net.fetch / net.request
 *                       优先调 C.netFetch / C.netRequest（没有就记一次调用并抛错）
 *   electron-updater    autoUpdater：on/emit、checkForUpdates（按 allowPrerelease 选
 *                       C.plusYmlVersion ?? C.latestYmlVersion，C.allowAtCheck 存在时记下当时的取值）、
 *                       downloadUpdate（C.euDownloads 是数组时记一次被调，C.downloadGate / C.downloadError）、quitAndInstall；
 *                       `channel` 按真 AppUpdater 的访问器语义：赋值会把 allowDowngrade 置 true，
 *                       已有值时再赋非字符串 / 空串抛错（AppUpdater.js:34-46）——没有这条，
 *                       「channel 赋值后 allowDowngrade 被复位」的断言会恒绿
 *   http                httpFetch：记 C.httpCalls、C.httpGate 闸门、C.httpError 抛错；有 C.httpImpl
 *                       就交给它（否则返回 { tag_name: C.latestTag, assets: C.assets }）
 *   chat                settleActiveTurns 记 C.settleCalls
 *   portable            installedByNsis / isPortable → C.installedByNsis / C.portable
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = path.resolve(__dirname, '..')
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SVC = path.join(SRC, 'main', 'services')
const WEB = path.join(SVC, 'remote', 'web')
const SHARED = path.join(SRC, 'shared')
const STUB = path.join(QA, 'stub-electron.cjs')

/**
 * `./chat-store` 的桩：`board-store` / `board-merge` 只从它取会话标题（`cachedSession` / `sessionMetaOf`）
 * 与既有调用（`getSession`）。判据不跑真会话，三者都返回 null（`?.title` 落到 undefined）。
 * 产品里 `board-store.ts` 的 import 一变，这里只改一处，免得 5 份桩逐份补导出漏掉一份。
 */
const CHAT_STORE_STUB =
  'export function getSession(): any { return null }\n' +
  'export function cachedSession(): any { return null }\n' +
  'export function sessionMetaOf(): any { return null }\n'

/** 取 `--break=<name>` 里的名字（没有就空串）。 */
function breakArg(argv = process.argv) {
  return (argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
}

/**
 * 临时 DEVA_HOME + config.json 读写助手。判据绝不碰用户真实配置（见 .deva/qa/AGENTS.md）。
 * 返回的 root 由脚本在 exit 钩子里删掉。
 */
function makeTempHome(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const home = path.join(root, 'home')
  process.env.DEVA_HOME = home
  process.env.TEST_HOME = home
  process.env.TEST_APPDATA = path.join(root, 'app')
  process.env.TEST_TMP = root
  for (const k of ['DEVA_HOME', 'TEST_HOME', 'TEST_APPDATA', 'TEST_TMP']) fs.mkdirSync(process.env[k], { recursive: true })
  const cfgFile = path.join(home, 'config.json')
  const writeCfg = (obj) =>
    fs.writeFileSync(cfgFile, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2))
  const readCfg = () => JSON.parse(fs.readFileSync(cfgFile, 'utf8'))
  writeCfg({})
  return { root, home, cfgFile, writeCfg, readCfg }
}

/** 断言计数与逐行输出（PASS id label :: detail）。 */
function createReporter() {
  const state = { pass: 0, fail: 0, results: [] }
  function check(id, label, cond, detail) {
    const good = !!cond
    state.results.push({ id, good })
    if (good) {
      state.pass += 1
      console.log(`  PASS ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
    } else {
      state.fail += 1
      console.log(`  FAIL ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
    }
  }
  return { check, state }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 800) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return true
    await wait(5)
  }
  return !!fn()
}
const deferred = () => {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}

/* ── 虚拟桩模块源码（控制对象名由调用方给出） ──────────────────────────────────── */

function updaterStubs(globalName) {
  const head = `const C = globalThis.${globalName}\n`
  return {
    electron:
      head +
      `exports.app = {
  getVersion: () => C.version,
  get isPackaged() { return C.packaged },
  get runningUnderARM64Translation() { return false },
  whenReady: () => Promise.resolve(),
  on() {},
  once() {}
}
exports.ipcMain = { handle(ch, fn) { C.ipcHandlers[ch] = fn } }
exports.shell = { openExternal: (u) => { C.openCalls.push(String(u)); return Promise.resolve() } }
exports.BrowserWindow = class {}
exports.net = {
  fetch: (u, opts) => {
    const s = String(u)
    if (typeof C.netFetch === 'function') return C.netFetch(s, opts)
    C.netCalls.push(s)
    return Promise.reject(new Error('net.fetch 不应被调用: ' + s))
  },
  request: (opts) => {
    if (typeof C.netRequest === 'function') return C.netRequest(opts)
    C.netRequests.push(1)
    throw new Error('net.request 不应被调用')
  }
}
`,
    'electron-updater':
      head +
      `class CancellationToken {
  constructor() { this._cancelled = false; this._handlers = [] }
  get cancelled() { return this._cancelled }
  cancel() {
    if (this._cancelled) return
    this._cancelled = true
    for (const h of this._handlers.splice(0)) h()
  }
  onCancel(h) { if (this._cancelled) h(); else this._handlers.push(h) }
  dispose() { this._handlers.length = 0 }
}
class CancellationError extends Error { constructor() { super('cancelled') } }
exports.CancellationToken = CancellationToken
exports.CancellationError = CancellationError
const handlers = Object.create(null)
let _channel = null
const au = {
  autoDownload: true,
  allowPrerelease: false,
  allowDowngrade: false,
  autoInstallOnAppQuit: false,
  disableWebInstaller: false,
  get channel() { return _channel },
  set channel(v) {
    if (_channel != null && (typeof v !== 'string' || v.length === 0)) {
      throw new Error('ERR_UPDATER_INVALID_CHANNEL: ' + String(v))
    }
    _channel = v
    au.allowDowngrade = true
  },
  on(ev, fn) { (handlers[ev] || (handlers[ev] = [])).push(fn); return au },
  emit(ev, payload) { for (const fn of handlers[ev] || []) fn(payload) },
  async checkForUpdates() {
    C.updChecks += 1
    if (C.allowAtCheck) C.allowAtCheck.push(au.allowPrerelease)
    const version = au.allowPrerelease ? (C.plusYmlVersion ?? C.latestYmlVersion) : C.latestYmlVersion
    return { updateInfo: { version } }
  },
  async downloadUpdate(token) {
    if (Array.isArray(C.euDownloads)) C.euDownloads.push(1)
    // #285：记下传进来的 CancellationToken，判据据此断言 updater 真的把 token 交给了 eu
    if (C.downloadTokens) C.downloadTokens.push(token)
    if (typeof C.downloadImpl === 'function') await C.downloadImpl(token)
    if (C.downloadGate) await C.downloadGate
    // #285：取消后 eu 抛 CancellationError（与真 AppUpdater.downloadUpdate 的取消路径一致）
    if (token && token.cancelled) throw new CancellationError()
    if (C.downloadError) {
      const msg = C.downloadError
      // failFirstDownload：只让第一次（镜像）失败，切回 GitHub 重试那一次成功
      if (C.failFirstDownload) C.downloadError = null
      throw new Error(msg)
    }
  },
  // #158：按本次来源切 feed（镜像 generic / GitHub github）。记下来给判据断言，行为本身由 checkForUpdates 的桩数据决定。
  setFeedURL(opts) {
    if (!C.feedCalls) C.feedCalls = []
    C.feedCalls.push(opts)
  },
  quitAndInstall(a, b) { C.quitCalls.push({ at: Date.now(), args: [a, b] }) }
}
C.autoUpdater = au
exports.autoUpdater = au
`,
    http:
      head +
      `exports.httpFetch = async (url, init) => {
  const u = String(url)
  C.httpCalls.push(u)
  if (C.httpGate) await C.httpGate
  if (C.httpError) throw new Error(C.httpError)
  if (typeof C.httpImpl === 'function') return C.httpImpl(u, init)
  return {
    ok: true,
    status: 200,
    json: async () => ({ tag_name: C.latestTag, assets: C.assets }),
    text: async () => (C.httpText ?? '')
  }
}
`,
    chat: head + `exports.settleActiveTurns = async (ms) => { C.settleCalls.push(ms) }\n`,
    portable:
      head +
      `exports.installedByNsis = () => C.installedByNsis
exports.isPortable = () => C.portable
`
  }
}

/* ── esbuild：真源码 + 虚拟桩 + --break 内存注入 ─────────────────────────────────── */

/**
 * 把入口代码打成一份 cjs 产物，返回产物路径（调用方在 exit 钩子里删）。
 * `stubs` 是 { 模块名: 源码 }；`electron` / `electron-updater` 以及 updater 依赖的
 * `../http` / `./chat` / `./portable`（只对 updater.ts）走虚拟模块，其余按正常解析。
 */
async function buildBundle({ outDir, entryCode, stubs, BREAK, BREAKS, extraPlugins }) {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(outDir, { recursive: true })
  const entry = path.join(outDir, `entry-${process.pid}.ts`)
  fs.writeFileSync(entry, entryCode)
  const plugins = [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }))
        b.onResolve({ filter: /^electron-updater$/ }, () => ({ path: 'electron-updater', namespace: 'stub' }))
        b.onResolve({ filter: /^\.\.\/http$/ }, (a) =>
          /(updater|update-sources)\.ts$/.test(a.importer) ? { path: 'http', namespace: 'stub' } : undefined
        )
        b.onResolve({ filter: /^\.\/chat$/ }, (a) =>
          /updater\.ts$/.test(a.importer) ? { path: 'chat', namespace: 'stub' } : undefined
        )
        b.onResolve({ filter: /^\.\/portable$/ }, (a) =>
          /updater\.ts$/.test(a.importer) ? { path: 'portable', namespace: 'stub' } : undefined
        )
        b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
          contents: stubs[a.path],
          loader: 'js',
          resolveDir: outDir
        }))
      }
    }
  ]
  let b
  try {
    /* 调用方自带插件（如把 `./chat-store` 换成桩）：排在桩插件之后、break 之前，
       与原先手写 buildBundle 时的顺序一致——先解析、再改源码。 */
    if (Array.isArray(extraPlugins)) plugins.push(...extraPlugins)
    if (BREAK) plugins.push(makeBreakPlugin(BREAK, BREAKS))
    b = await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      logLevel: 'error',
      nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')],
      plugins
    })
  } finally {
    // 构建失败（比如 --break 锚点不在）也删掉入口，别在 dist 里留临时 .ts
    try {
      fs.unlinkSync(entry)
    } catch {
      /* ignore */
    }
  }
  const bundle = path.join(outDir, `bundle-${process.pid}-${Math.random().toString(36).slice(2, 8)}.cjs`)
  fs.writeFileSync(bundle, b.outputFiles[0].text)
  return bundle
}

/**
 * 打一份 `toolSpecs` 的 bundle，供「读打包后的真实工具描述」类判据用
 * （`check-card-desc-headings.cjs` / `check-board-testfirst-desc.cjs`）。
 *
 * 这两条判据断的都是 `tools.ts` 里拼出来的工具描述文本，不是源码字符串（断源码会被注释与
 * 常量绕过去），所以都要「esbuild 打 `tools.ts` → require → 读 `toolSpecs`」。
 * 装配部分（`board-store` / `board-merge` 的 `./chat-store` 换成桩、entryCode、electron 桩、
 * 产物清理）两边各抄一遍的后果是：`tools.ts` 的依赖图一变，桩的过滤条件要同时改两处，
 * 漏一处就假绿（见文件头）。所以只写这一份。
 *
 * `outDir` 由调用方给（各自在 `dist/<判据名>` 下，互不干扰）；`BREAK` / `BREAKS` 原样交给
 * `buildBundle`（`check-card-desc-headings.cjs` 的注入改运行时数据，不需要传）。
 * 产物在进程 exit 时自动删除，调用方不用再挂 `onExit`。
 */
async function buildToolSpecsBundle({ outDir, BREAK, BREAKS, extraPlugins }) {
  const stubPath = path.join(outDir, 'chat-store-stub.ts')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(stubPath, CHAT_STORE_STUB)
  const stubChatStore = {
    name: 'stub-chat-store',
    setup(b) {
      b.onResolve({ filter: /^\.\/chat-store$/ }, (args) => {
        if (/board-(store|merge)\.ts$/.test(args.importer)) return { path: stubPath }
        return null
      })
    }
  }
  const bundle = await buildBundle({
    outDir,
    entryCode: `export { toolSpecs } from ${JSON.stringify(path.join(SVC, 'tools'))}\n`,
    stubs: { electron: fs.readFileSync(STUB, 'utf8') },
    BREAK,
    BREAKS,
    extraPlugins: [stubChatStore, ...(Array.isArray(extraPlugins) ? extraPlugins : [])]
  })
  onExit(() => {
    try {
      fs.unlinkSync(bundle)
    } catch {
      /* ignore */
    }
  })
  return bundle
}

/** `--break=<name>` 的 esbuild 插件：在内存里改源码，锚点不在就抛错（防「反向注入其实是锚点失效」）。 */
function makeBreakPlugin(BREAK, BREAKS) {
  const spec = BREAKS[BREAK]
  if (!spec) throw new Error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAKS).join(' / ')}）`)
  return {
    name: 'break',
    setup(b) {
      b.onLoad({ filter: spec.file }, (a) => {
        let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
        for (const [from, to] of spec.edits) {
          if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from.slice(0, 60)}`)
          src = src.replace(from, to)
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
      })
    }
  }
}

/**
 * 每次 fresh：写一份新的配置、装新的控制对象到 globalThis[controlGlobal]、清 require 缓存后重新
 * require bundle（模块级状态全新）。`defaults` 是该脚本控制对象的默认字段（对象或返回新对象的函数，
 * 含数组的用函数免得多次 fresh 共用同一个数组），`over` 覆盖之；
 * `over.config` 是写进 config.json 的配置对象（缺省 `{}`）。
 */
function loadFresh({ bundle, controlGlobal, defaults, over, writeCfg, onCreate }) {
  const { config, ...rest } = over || {}
  if (writeCfg) writeCfg(config ?? {})
  const C = { ...(typeof defaults === 'function' ? defaults() : defaults), ...rest }
  globalThis[controlGlobal] = C
  delete require.cache[require.resolve(bundle)]
  const mod = require(bundle)
  if (onCreate) onCreate(mod, C)
  return { mod, C }
}

/** exit 钩子里依次跑的清理函数（删临时产物 / 删临时目录 / 还原 process.platform）。 */
const exitHooks = []
let exitHooked = false
function onExit(fn) {
  if (!exitHooked) {
    exitHooked = true
    process.on('exit', () => {
      for (const f of exitHooks) {
        try {
          f()
        } catch {
          /* ignore */
        }
      }
    })
  }
  exitHooks.push(fn)
}

/**
 * 收尾：打印 PASS/FAIL；没有 `--break` 时 fail>0 退 1；有 `--break` 时核对该红的断言确实红了。
 * `BREAK_WANT[name]` 是这条反向注入该弄红的断言 id 列表。
 * `STRICT`（可选，名字数组）：这些断言的失败集合必须**严格等于** `BREAK_WANT[name]`——多红一条也算反向失败
 * （老注入允许连带红，新判据用严格集合防止「注入改坏了别的行为却没人发现」）。
 */
function finish({ state, BREAK, BREAK_WANT, STRICT }) {
  console.log(`\n结果：PASS ${state.pass} / FAIL ${state.fail}`)
  if (!BREAK) {
    process.exit(state.fail > 0 ? 1 : 0)
  }
  const want = BREAK_WANT[BREAK]
  if (!want) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAK_WANT).join(' / ')}）`)
    process.exit(1)
  }
  const red = new Set(state.results.filter((r) => !r.good).map((r) => r.id))
  const missed = want.filter((id) => !red.has(id))
  for (const id of want) console.log(`  ${red.has(id) ? 'RED ' : 'GREEN'} ${id}（注入 ${BREAK} 后应当变红）`)
  const strict = Array.isArray(STRICT) && STRICT.includes(BREAK)
  const extra = strict ? [...red].filter((id) => !want.includes(id)) : []
  if (extra.length) console.log(`  反向失败：严格集合多红了 ${extra.join(', ')}`)
  console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
  process.exit(missed.length > 0 || extra.length > 0 ? 1 : 0)
}

module.exports = {
  QA,
  REPO,
  SRC,
  SVC,
  WEB,
  SHARED,
  STUB,
  CHAT_STORE_STUB,
  breakArg,
  makeTempHome,
  createReporter,
  wait,
  waitFor,
  deferred,
  updaterStubs,
  buildBundle,
  buildToolSpecsBundle,
  makeBreakPlugin,
  loadFresh,
  onExit,
  finish
}
