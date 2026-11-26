/**
 * 在**真浏览器**里跑真组件，供判据断言「由 effect 驱动的界面状态」。
 *
 * ## 为什么需要它
 * `render-tsx.cjs` 是 SSR：只跑首帧，`useEffect` 不执行。派发卡的清单（3 条可勾选行、
 * 徽标计数、dropped 提示）全部由 `useEffect` 拉完预览后才出现，SSR 永远拿不到。
 * 这不是「测不了」，是「换一种测法」——把同一个组件打进浏览器 bundle，让 React 真跑 effect。
 *
 * ## 桩什么
 * 与 SSR 同一套（`stub-env.cjs`）：只桩 provider hook（i18n / Toast / store 的 hook），
 * 组件 JSX、分支、类名、文案全是真的。`window.deva.chat.seedPreview` 由判据自己给出，
 * 那是主进程的 IPC 边界——桩它是为了不连真主进程，不是为了绕开组件逻辑。
 *
 * ## 产物落地
 * 全部写在 `os.tmpdir()` 下的临时目录，跑完即删，不进仓库、不进 `dist/`。
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = path.join(__dirname, '..')
const REPO = path.join(QA, '..', '..')
const DIST = path.join(QA, 'dist')
const STUB = path.join(__dirname, 'stub-env.cjs')

/** 与 SSR 同一份：这些入口换成桩。 */
const STUB_TARGETS = ['/i18n/i18n', '/components/ToastProvider', '/store/chat', '/store/extensions', '/store/models']

/** 浏览器里没有 node 的 `path`，`stub-env.cjs` / `i18n-zh.cjs` 却 require 了它。 */
const PATH_SHIM = [
  'const j = (...a) => a.filter(Boolean).join("/").split("\\\\").join("/").replace(/\\/{2,}/g, "/")',
  'const dirname = (p) => j(p).split("/").slice(0, -1).join("/")',
  '// CJS 与 ESM 两种取法都给：esbuild 的互操作会按 default / 命名导出各取所需',
  'const path = j',
  'path.join = j',
  'path.resolve = j',
  'path.dirname = dirname',
  'path.sep = "/"',
  'path.default = path',
  'module.exports = path'
].join('\n')

const CHROME_CANDIDATES = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : null,
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].filter(Boolean)

/**
 * 找本机 Chrome。**`CHROME_PATH` 优先**，命中候选表只是兜底。
 *
 * 环境变量设了但文件不存在 → **直接抛错，不回落候选表**：回落的后果是用户以为自己指定了
 * 那个路径、实际用的是候选表里另一个，排查时看哪都对不上。宁可当场炸。
 */
function findChrome() {
  const env = process.env.CHROME_PATH
  if (env) {
    if (!fs.existsSync(env)) {
      throw new Error(`CHROME_PATH 指向的文件不存在：${env}`)
    }
    return env
  }
  for (const p of CHROME_CANDIDATES) if (fs.existsSync(p)) return p
  return null
}

/**
 * 打包一个浏览器 bundle + 宿主页。
 *
 * @param {object} o
 * @param {string} o.entry      组件 .tsx 的绝对路径（可以是**副本**，反向验证用）
 * @param {string} o.entrySource 浏览器入口源码（含 createRoot(...) 的整段 tsx）
 * @param {string} o.tag        产物名（临时目录内，无需唯一）
 * @returns {Promise<{dir: string, url: string}>}
 */
async function buildPage({ entry, entrySource, tag = 'app' }) {
  await require('./render-tsx.cjs').ensureMessages()

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-qa-browser-'))
  fs.writeFileSync(path.join(dir, 'path-shim.cjs'), PATH_SHIM)

  // 浏览器里没有 require，词条必须在打包时就变成静态 JSON
  const msgs = require(path.join(DIST, 'messages.cjs'))
  const zh = msgs.messages['zh-CN']
  const i18nShim = path.join(dir, 'i18n-zh-shim.cjs')
  fs.writeFileSync(i18nShim, 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')

  const entryFile = path.join(dir, 'entry.tsx')
  fs.writeFileSync(entryFile, entrySource)

  const result = await esbuild.build({
    entryPoints: [entryFile],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(dir, `${tag}.js`),
    jsx: 'automatic',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    logLevel: 'error',
    /* 记录这次打包**真正**收进了哪些文件（绝对路径）。判据据此证明「被渲染的就是产品文件」——
       只靠组件自己写进 window 的字符串，证明的是「我想让它 import 谁」，不是「esbuild 打了谁」。
       见 `.deva/qa/check-w7-new-worktree.cjs` 的 P1。 */
    metafile: true,
    // 入口在临时目录里，自身解析不到仓库的 node_modules → 显式给搜索路径
    nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [
      {
        name: 'qa-stub',
        setup(b) {
          b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir, 'path-shim.cjs') }))
          b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: i18nShim }))
          b.onResolve({ filter: /(i18n\/i18n|components\/ToastProvider|store\/chat|store\/extensions|store\/models)$/ }, (a) => {
            const norm = a.path.split(path.sep).join('/')
            if (!STUB_TARGETS.some((t) => norm.endsWith(t))) return null
            if (!a.resolveDir || !a.resolveDir.split(path.sep).join('/').includes('/renderer/src')) return null
            return { path: STUB }
          })
        }
      }
    ]
  })

  const html = [
    '<!doctype html><html><head><meta charset="utf-8">',
    '</head><body><div id="root"></div>',
    `<script src="./${tag}.js"></script></body></html>`
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'index.html'), html)

  return {
    dir,
    url: 'file://' + path.join(dir, 'index.html').split(path.sep).join('/'),
    /* 被打包的模块绝对路径清单（去掉临时目录里的入口与桩，判据只关心仓库里的文件）。 */
    inputs: Object.keys(result.metafile.inputs).map((p) => path.resolve(dir, p)),
    /** 调用方声明要渲染的那个组件，原样带回——判据拿它和 `inputs` 对照。 */
    entry: entry || null
  }
}

/**
 * 跑一段浏览器交互，返回 `drive(page)` 的结果。
 *
 * `drive` 在 Node 侧执行，可用 `page.evaluate` / `page.click` 等 puppeteer API。
 *
 * @param {object} o
 * @param {string} o.entry        组件 .tsx 绝对路径
 * @param {string} o.entrySource  浏览器入口源码
 * @param {(page: import('puppeteer').Page) => Promise<any>} o.drive
 * @param {number} [o.settleMs]   首帧后等待 effect 完成的毫秒数（默认 800）
 */
async function runInBrowser({ entry, entrySource, drive, settleMs = 800, tag }) {
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')

  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const built = await buildPage({ entry, entrySource, tag })
  const { dir, url } = built
  const browser = await puppeteer.launch({
    // 只用 findChrome() 的结果：两处各判一次容易分叉（一处认环境变量、另一处不认）
    executablePath: chrome,
    args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage']
  })
  const pageErrors = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e.message)))
    await page.goto(url)
    await new Promise((r) => setTimeout(r, settleMs))
    const result = await drive(page)
    return { result, pageErrors, build: { inputs: built.inputs, entry: built.entry } }
  } finally {
    await browser.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

module.exports = { runInBrowser, buildPage, findChrome }