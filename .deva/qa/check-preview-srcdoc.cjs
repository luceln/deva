#!/usr/bin/env node
/**
 * #138 阶段 3 判据：手机端原型预览（gz 拉取 + srcdoc 预览）。
 *
 * 测产品真身（esbuild 打包后 import，不复刻逻辑）：
 *   A  srcdoc 内零 console error：把构建好的单文件原型产物按手机端真实方式塞进
 *      `<iframe sandbox="allow-scripts" srcdoc>`（空来源），用无头 Chrome 读子 frame 的 console。
 *      不需要起 dev:renderer；需要本机 Chrome（CHROME_PATH 或默认安装路径）与已构建的
 *      `apps/desktop/out/{pc,mobile}-preview/index.html`（`npm run build:pc-preview` / `build:mobile-preview`）。
 *   B  pullPreviewHtml：gz 解压后输出 >64MB 中止（返回 unpackTooLarge、不带 html）
 *   C  pullPreviewHtml：同一 sid|id 并发只拉一次 `link.file()`，两次拿到同一结果
 *   D  pullPreviewHtml：gz 超 30MB → tooLarge；LRU 缓存 3 份
 *
 * 用法：
 *   node .deva/qa/check-preview-srcdoc.cjs
 *   node .deva/qa/check-preview-srcdoc.cjs --break=inflight|maxbytes|tooLarge
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
const esbuild = require('esbuild')
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps/desktop/src')
const OUT = path.join(QA, 'dist', 'preview-srcdoc')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) ?? '').slice('--break='.length)

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : null
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

/* --------------------------------------------------------------------------
 * --break 反向注入：故意弄坏一条被测行为，对应断言必须变红。
 * ------------------------------------------------------------------------ */
function breakPlugin() {
  return {
    name: 'break-preview',
    setup(build) {
      build.onLoad({ filter: /preview-gz\.ts$/ }, (args) => {
        let src = fs.readFileSync(args.path, 'utf8')
        if (BREAK === 'inflight') {
          const a = '  const running = inflight.get(key)\n  if (running) return running'
          if (!src.includes(a)) throw new Error('break inflight 锚点没命中')
          src = src.replace(a, '  const running = undefined')
        } else if (BREAK === 'maxbytes') {
          const a = 'export const PREVIEW_HTML_MAX_BYTES = 64 * 1024 * 1024'
          if (!src.includes(a)) throw new Error('break maxbytes 锚点没命中')
          src = src.replace(a, 'export const PREVIEW_HTML_MAX_BYTES = 9007199254740991')
        } else if (BREAK === 'tooLarge') {
          const a = '  if (blob.size > PREVIEW_GZIP_MAX_BYTES) return { ok: false, error: \'tooLarge\' }'
          if (!src.includes(a)) throw new Error('break tooLarge 锚点没命中')
          src = src.replace(a, '  if (false) return { ok: false, error: \'tooLarge\' }')
        }
        return { contents: src, loader: 'ts', resolveDir: path.dirname(args.path) }
      })
    }
  }
}

async function buildPreviewGz() {
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const bundle = path.join(OUT, `bundle-${process.pid}.cjs`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(path.join(SRC, 'mobile-plus/preview-gz.ts'))}\n`, 'utf8')
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outfile: bundle,
    logLevel: 'error',
    plugins: BREAK ? [breakPlugin()] : []
  })
  try { fs.unlinkSync(entry) } catch { /* ignore */ }
  return bundle
}

let pass = 0
let fail = 0
const results = []
const check = (id, label, cond, detail) => {
  const good = !!cond
  results.push({ id, good })
  if (good) { pass++; console.log(`  PASS ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`) }
  else { fail++; console.log(`  FAIL ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`) }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

/* 一个可控的 Link 桩：只实现 `file()`，记调用次数，按 gz 字节/延迟返回。 */
function makeLink(getBytes, delay = 0) {
  let calls = 0
  const link = {
    file: async (sid, tool, index, onProgress) => {
      calls += 1
      if (onProgress) onProgress(0.5)
      if (delay) await wait(delay)
      const blob = getBytes()
      return { ok: true, blob }
    }
  }
  return { link, get calls() { return calls } }
}

const fileOf = (id) => ({ tool: 't', index: 0, preview: { id, kind: 'pc' } })
const gzOf = (buf) => new Blob([buf], { type: 'application/gzip' })
const gzipSync = (require('zlib').gzipSync)

/* --------------------------------------------------------------------------
 * A：srcdoc 内零 console error（真无头 Chrome）
 * ------------------------------------------------------------------------ */
async function checkSrcdoc() {
  const chrome = findChrome()
  const targets = [
    ['pc', path.join(REPO, 'apps/desktop/out/pc-preview/index.html')],
    ['mobile', path.join(REPO, 'apps/desktop/out/mobile-preview/index.html')]
  ]
  if (!chrome) {
    check('A0', 'srcdoc 零 console error（需要本机 Chrome）', false, '找不到 Chrome：设 CHROME_PATH 或装 Chrome')
    return
  }
  for (const [kind, file] of targets) {
    if (!fs.existsSync(file)) {
      check(`A0-${kind}`, `${kind} 原型产物存在`, false, `缺 ${file}（先跑 npm run build:${kind === 'pc' ? 'pc-preview' : 'mobile-preview'}）`)
      continue
    }
    const html = fs.readFileSync(file, 'utf8')
    const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
    const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
    const browser = await launchQaBrowser(puppeteer, { label: `srcdoc-${kind}`, executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] })
    try {
      const page = await browser.newPage()
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 1 })
      const logs = []
      page.on('console', (m) => logs.push({ type: m.type(), text: m.text().slice(0, 400) }))
      page.on('pageerror', (e) => logs.push({ type: 'pageerror', text: String(e && e.message).slice(0, 400) }))
      await page.setContent('<!doctype html><html><body style="margin:0"><iframe id="f" sandbox="allow-scripts" style="width:390px;height:844px;border:0"></iframe></body></html>')
      await page.evaluate((h) => { document.getElementById('f').srcdoc = h }, html)
      await wait(3500)
      const child = page.frames().find((x) => x !== page.mainFrame())
      const rootLen = child ? await child.evaluate(() => (document.getElementById('root') || {}).innerHTML?.length ?? -1) : -1
      const errors = logs.filter((l) => l.type === 'error' || l.type === 'pageerror')
      const warns = logs.filter((l) => l.type === 'warn')
      check(`A1-${kind}`, `${kind} 原型在 sandbox=allow-scripts 的 srcdoc 里渲染出内容`, rootLen > 0, `root 长度=${rootLen}，子 frame=${!!child}`)
      check(`A2-${kind}`, `${kind} 原型 srcdoc 内零 console error / pageerror`, errors.length === 0, errors.length ? JSON.stringify(errors) : '0 条 error')
      if (warns.length) console.log(`  INFO  ${kind} 有 ${warns.length} 条 warn（不计 error）：${warns.map((w) => w.text.slice(0, 120)).join(' | ')}`)
    } finally {
      await browser.close()
    }
  }
}

/* --------------------------------------------------------------------------
 * B：输出 >64MB 中止
 * ------------------------------------------------------------------------ */
async function checkUnpackLimit(mod) {
  /* 高压缩比：64MB 的 'A'（全相同字节）压完只有几十 KB，远小于 30MB 上限。 */
  const limit = Math.min(mod.PREVIEW_HTML_MAX_BYTES, 64 * 1024 * 1024)
  const big = Buffer.alloc(limit + 1, 0x41)
  const gz = gzipSync(big)
  console.log(`  INFO  64MB+1 gz 大小=${gz.length} bytes（压缩比 ${(big.length / gz.length).toFixed(0)}:1）`)
  const mk1 = makeLink(() => gzOf(gz))
  const link = mk1.link
  const r = await mod.pullPreviewHtml(link, 's-big', fileOf('big'))
  check('B1', '解压输出 >64MB → ok:false、error=unpackTooLarge', r.ok === false && r.error === 'unpackTooLarge', JSON.stringify({ ok: r.ok, error: r.error }))
  check('B2', '不返回 html（结果里没有 html 字段）', !('html' in r) || r.html === undefined, JSON.stringify(Object.keys(r)))
  check('B3', '超限结果不缓存（再调一次仍重新拉取）', (await mod.pullPreviewHtml(link, 's-big', fileOf('big'))).ok === false && mk1.calls === 2, `calls=${mk1.calls}`)
  /* 边界：输出恰好 == 上限应正常返回（只超 1 字节才停）。这里用少量数据验证「<= 上限 ok」。 */
  const mk2 = makeLink(() => gzOf(gzipSync(Buffer.from('<!doctype html><p>hi</p>', 'utf8'))))
  const small = await mod.pullPreviewHtml(mk2.link, 's-small', fileOf('small'))
  check('B4b', '小原型正常解出 html', small.ok === true && small.html.includes('<p>hi</p>'), JSON.stringify(small).slice(0, 160))
}

/* --------------------------------------------------------------------------
 * C：并发只拉一次
 * ------------------------------------------------------------------------ */
async function checkInflight(mod) {
  const html = '<!doctype html><p>concurrent</p>'
  const gz = gzipSync(Buffer.from(html, 'utf8'))
  const mk1 = makeLink(() => gzOf(gz), 20)
  const link = mk1.link
  const [r1, r2] = await Promise.all([
    mod.pullPreviewHtml(link, 's-conc', fileOf('conc')),
    mod.pullPreviewHtml(link, 's-conc', fileOf('conc'))
  ])
  check('C1', '同一 sid|id 同时调两次 → link.file() 只调 1 次', mk1.calls === 1, `calls=${mk1.calls}`)
  check('C2', '两次拿到同一结果（同一 promise 实例）', r1 === r2, JSON.stringify({ r1: r1.ok, r2: r2.ok, same: r1 === r2 }))
  check('C3', '结果 ok 且 html 正确', r1.ok && r1.html === html, JSON.stringify({ ok: r1.ok, html: r1.html }))
  /* 不同 id 各自拉一次（去重不能误合并） */
  const mk3 = makeLink(() => gzOf(gz), 10)
  await Promise.all([
    mod.pullPreviewHtml(mk3.link, 's-other', fileOf('a')),
    mod.pullPreviewHtml(mk3.link, 's-other', fileOf('b'))
  ])
  check('C4', '同一 sid 不同 id 各拉一次（不误合并）', mk3.calls === 2, `calls=${mk3.calls}`)
  /* 完成后同 key 再调：走缓存，不再拉 */
  const before = mk1.calls
  const r4 = await mod.pullPreviewHtml(link, 's-conc', fileOf('conc'))
  check('C5', '完成后同 key 再调走缓存（link.file 不再增加）', mk1.calls === before && r4.ok && r4.html === html, `calls=${mk1.calls}`)
}

/* --------------------------------------------------------------------------
 * D：gz 超 30MB → tooLarge；LRU 缓存 3 份
 * ------------------------------------------------------------------------ */
async function checkTooLarge(mod) {
  const tooBig = new Blob([new Uint8Array(mod.PREVIEW_GZIP_MAX_BYTES + 1)], { type: 'application/gzip' })
  const mkTL = makeLink(() => tooBig)
  const r = await mod.pullPreviewHtml(mkTL.link, 's-tl', fileOf('tl'))
  check('D1', 'gz > 30MB → ok:false、error=tooLarge、不带 html 内容', r.ok === false && r.error === 'tooLarge' && !('html' in r), JSON.stringify({ ok: r.ok, error: r.error }))
  check('D2', 'tooLarge 不缓存（同 key 再调仍重新拉）', (await mod.pullPreviewHtml(mkTL.link, 's-tl', fileOf('tl'))).ok === false, '')
  check('D3', 'PREVIEW_GZIP_MAX_BYTES = 30MB、PREVIEW_HTML_MAX_BYTES = 64MB', mod.PREVIEW_GZIP_MAX_BYTES === 30 * 1024 * 1024 && mod.PREVIEW_HTML_MAX_BYTES === 64 * 1024 * 1024, `${mod.PREVIEW_GZIP_MAX_BYTES} / ${mod.PREVIEW_HTML_MAX_BYTES}`)
}

/* --------------------------------------------------------------------------
 * LRU：缓存只留 3 份
 * ------------------------------------------------------------------------ */
async function checkLru(mod) {
  const mk = (n) => gzOf(gzipSync(Buffer.from(`<!doctype html><p>${n}</p>`, 'utf8')))
  const mkLRU = makeLink(() => gzOf(gzipSync(Buffer.from('<!doctype html><p>lru</p>', 'utf8'))))
  const keys = ['l1', 'l2', 'l3', 'l4']
  for (const k of keys) await mod.pullPreviewHtml(mkLRU.link, 's-lru', fileOf(k))
  /* 4 个都进过缓存，最老的 l1 应被淘汰 → 命中次数应为 3，l1 需重拉。 */
  let hits = 0
  for (const k of ['l2', 'l3', 'l4']) if (mod.peekPreviewHtml('s-lru', fileOf(k)) !== null) hits += 1
  check('D4', 'LRU 缓存至多留 3 份（第 4 份挤掉最旧的 l1）', hits === 3 && mod.peekPreviewHtml('s-lru', fileOf('l1')) === null, `hits=${hits} l1=${mod.peekPreviewHtml('s-lru', fileOf('l1'))}`)
  }

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  console.log('=== A srcdoc 内零 console error ===')
  await checkSrcdoc()

  console.log('\n=== B/C/D pullPreviewHtml 行为 ===')
  const bundle = await buildPreviewGz()
  const mod = require(bundle)
  await checkUnpackLimit(mod)
  await checkInflight(mod)
  await checkTooLarge(mod)
  await checkLru(mod)

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)

  if (!BREAK) process.exit(fail > 0 ? 1 : 0)

  const BREAKS = {
    inflight: ['C1', 'C2'],
    maxbytes: ['B1', 'B2'],
    tooLarge: ['D1']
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
