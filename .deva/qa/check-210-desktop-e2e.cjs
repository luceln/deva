#!/usr/bin/env node
/**
 * #210 判据：桌面端真机 e2e 可跑、且判据自己能被反向注入打红。
 *
 * 被测对象：`apps/desktop/playwright.electron.config.ts` + `apps/desktop/e2e-electron/`。
 * 与手机端 mock 预览那套（`playwright.config.ts` → `./e2e`，跑 5199 上的 vite mock）**并存**：
 * 那条路是「无 Electron、无主进程」的界面预览，这条是 `_electron.launch` 起真主进程、走真 IPC。
 *
 * 判据口径：
 *   S  静态（剥注释）：
 *      S1 独立配置：testDir 指向 e2e-electron、workers 1、retries 0、失败留 trace
 *      S2 手机端那套没被本卡改动：`playwright.config.ts` 的 testDir 仍是 `./e2e`、`test:e2e` 脚本照旧
 *      S3 spec 里没有恒真断言，且关键断言咬住「运行时才知道的值」（落盘标题 / scrollWidth 对比 /
 *         console 错误数 / 两处 `expect(x.missing).toEqual([])`——那两行是「选择器命中 0 不算通过」的钉子，
 *         删掉它们 overflow 断言会对着空集恒绿）
 *      S4 spec 不用 CSS 隐藏去掩盖渲染问题（禁 style.display / visibility / hidden 注入）
 *      S5 每个场景独立进程 + 临时 DEVA_HOME（helper 里 mkdtemp + DEVA_HOME + 必关应用）
 *      S6 预构建产物不比源码旧：e2e 起的是 `out/main/index.js` + `out/renderer/index.html`，
 *         产物一过期，跑绿的就是「上一份源码」的绿灯（实测过一次：src/main 09:19 有改动，
 *         `out/` 还是 12-26 的，`out/main/index.js` 里 grep 不到当天新增的文案）。过期就
 *         `cd apps/desktop && npx electron-vite build` 再来。
 *   E  运行时（真主进程，来自 Playwright 结果）：
 *      E1 正常：新建卡走真 IPC → 卡面可见 → board.json 真落盘 → 重开应用仍可见
 *      E2 空：看板空态与会话起点文案正确、无 console error
 *      E3 长：60 字以上中文 + 无空格超长串，卡面与页面都不横向溢出
 *      E4 重复：同一套用例连跑两遍，逐条状态一致且都绿（不 flaky）
 *      E6 串行且不靠重试：workers=1、每个用例 retry 都是 0
 *      E7 截图留证：产物目录里有非空 png
 *      N1 错：故意让主进程抛错 → Playwright 报失败、留 trace、退出码非 0（不误报通过）
 *      E5 审美与操作便利的可点控件 ≥44px 一条**只测不判**（见 PENDING 行：本仓按钮实测 18～40px，
 *         属产品既有事实，本轮范围不含 renderer 改动；不谎报 PASS，也不让它把整条 e2e 判据恒压成红）
 *
 * 用法：
 *   node .deva/qa/check-210-desktop-e2e.cjs
 *   node .deva/qa/check-210-desktop-e2e.cjs --static-only       # 只跑 S 静态段（不跑 Playwright，改静态断言时用）
 *   node .deva/qa/check-210-desktop-e2e.cjs --break=stub-locator   # 把选择器改成不存在的 → E1/E3 必红
 *   node .deva/qa/check-210-desktop-e2e.cjs --break=true-assert     # 把关键断言改成恒真 → S3 必红
 *   node .deva/qa/check-210-desktop-e2e.cjs --break=no-missing-assert  # 删掉 missing 命中为空的钉子 → S3 必红
 * 退出码：0 全通过；1 有失败 / 反向注入没变色。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')
const { stripComments } = require('./lib/strip-comments.cjs')
const H = require('./lib/updater-harness.cjs')

const { REPO, QA } = H
const APP = path.join(REPO, 'apps', 'desktop')
const E2E = path.join(APP, 'e2e-electron')
const CONFIG = path.join(APP, 'playwright.electron.config.ts')
const RESULTS_DIR = path.join(APP, 'test-results', 'electron')
const BREAK_DIR = path.join(QA, 'dist', 'e2e-210-break')
const CLI = path.join(REPO, 'node_modules', '@playwright', 'test', 'cli.js')
const BREAK = H.breakArg()
const STATIC_ONLY = process.argv.includes('--static-only')
const { check, state } = H.createReporter()

/* 每个用例的 id 与 Playwright 标题前缀一致；标题变了判据会红（避免「跑了一堆却没人对上号」）。 */
const TITLES = {
  E1: '正常：新建卡走真 IPC，卡面可见且重开应用仍在',
  E2: '空：看板空态与会话起点文案正确，无 console error',
  E3: '长：60 字以上中文 + 无空格超长串，卡面与页面都不横向溢出',
  N1: '错：主进程抛错时必须报失败并留 trace'
}

/* ── 反向注入：改的是**拷贝**，不动仓库里的 spec ──────────────────────────── */

const BREAKS = {
  // 把建卡入口的选择器改成页面上不存在的东西：e2e 必须建不出卡而失败
  'stub-locator': {
    file: 'board.spec.ts',
    edits: [["name: '新建卡'", "name: '新建卡_不存在'"]]
  },
  // 把「落盘标题等于本次运行唯一值」这条断言改成恒真：静态检查必须抓到
  'true-assert': {
    file: 'board.spec.ts',
    edits: [['expect(saved.title).toBe(title)', 'expect(true).toBe(true)']]
  },
  // 把一个量测选择器改回不存在的类名：S3b 必须抓到（曾经就是这么恒绿的）
  'bad-class': {
    file: 'helpers/app.ts',
    edits: [["'.bd__card'", "'.bd-card'"]]
  },
  // 删掉「missing 命中为空」那两行断言：S3 必须抓到（删了它们 overflow 断言会对着空集恒绿）
  'no-missing-assert': {
    file: 'board.spec.ts',
    edits: [
      ['expect(detail.missing).toEqual([])', 'void detail.missing'],
      ['expect(board.missing).toEqual([])', 'void board.missing']
    ]
  }
}

/* ── S：静态 ─────────────────────────────────────────────────────────────── */

function readSrc(root, file) {
  const p = path.join(root, file)
  return fs.existsSync(p) ? stripComments(fs.readFileSync(p, 'utf8')) : ''
}

/** renderer 全部源码（剥注释），用于核对选择器类名真的存在。读一次缓存住。 */
let _rendererSrc = null
function readRendererSource() {
  if (_rendererSrc !== null) return _rendererSrc
  const root = path.join(APP, 'src', 'renderer', 'src')
  const parts = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.(tsx?|css)$/.test(e.name)) parts.push(stripComments(fs.readFileSync(p, 'utf8')))
    }
  }
  walk(root)
  _rendererSrc = parts.join('\n')
  return _rendererSrc
}

function staticTests(specRoot) {
  /* S1 独立配置 */
  const cfg = fs.existsSync(CONFIG) ? stripComments(fs.readFileSync(CONFIG, 'utf8')) : ''
  check(
    'S1',
    '独立配置：testDir 指 e2e-electron、workers 1、retries 0、失败留 trace',
    /testDir:\s*'\.\/e2e-electron'/.test(cfg) &&
      /workers:\s*1/.test(cfg) &&
      /retries:\s*0/.test(cfg) &&
      /trace:\s*'retain-on-failure'/.test(cfg),
    JSON.stringify({
      testDir: /testDir:\s*'\.\/e2e-electron'/.test(cfg),
      workers: /workers:\s*1/.test(cfg),
      retries: /retries:\s*0/.test(cfg),
      trace: /trace:\s*'retain-on-failure'/.test(cfg)
    })
  )

  /* S2 手机端那套没被碰 */
  const mobileCfg = stripComments(fs.readFileSync(path.join(APP, 'playwright.config.ts'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'))
  check(
    'S2',
    '手机端 mock e2e 照旧：playwright.config.ts 的 testDir 仍是 ./e2e、test:e2e 脚本未变',
    /testDir:\s*'\.\/e2e'/.test(mobileCfg) && pkg.scripts['test:e2e'] === 'playwright test',
    JSON.stringify({ testDir: /testDir:\s*'\.\/e2e'/.test(mobileCfg), script: pkg.scripts['test:e2e'] })
  )

  /* S3 断言咬内容、不恒真 */
  const all = ['board.spec.ts', 'helpers/app.ts', 'negative.spec.ts'].map((f) => readSrc(specRoot, f)).join('\n')
  const triviallyTrue = /expect\(\s*(?:true|false|\d+)\s*\)/.test(all)
  const bitesSavedTitle = /expect\(saved\.title\)\.toBe\(title\)/.test(all)
  const bitesOverflow = /expect\([^\n]*scrollWidth[^\n]*\)\.toBeLessThanOrEqual\(/.test(all)
  const bitesConsole = /expect\([^)\n]*errors[^)\n]*\)\.toEqual\(\[\]\)/.test(all)
  const uniqueRunId = /const title = `[^`]*\$\{/.test(all)
  /* 「命中 0 不算通过」那两行（详情页 / 看板各一处）：删掉它们，overflow 断言会对着空集恒绿，
     S3 / S3b / E3 都不会变色——所以这里把两行的存在数钉住。 */
  const missingPins = (all.match(/expect\(\w+\.missing\)\.toEqual\(\[\]\)/g) || []).length
  check(
    'S3',
    'spec 断言咬住运行时值（落盘标题 / scrollWidth 对比 / console 错误数 / missing 命中为空的钉子），且没有恒真断言',
    !triviallyTrue && bitesSavedTitle && bitesOverflow && bitesConsole && uniqueRunId && missingPins >= 2,
    JSON.stringify({ triviallyTrue, bitesSavedTitle, bitesOverflow, bitesConsole, uniqueRunId, missingPins })
  )

  /* S3b 布局量测用的类名必须真在 renderer 源码里有定义：
     写错一个（曾把 `.bd__card` 写成 `.bd-card`）→ querySelectorAll 命中 0 → overflow 断言恒绿。 */
  const helper = readSrc(specRoot, 'helpers/app.ts')
  const boxesBlock = (helper.match(/export const LAYOUT_BOXES = \[([\s\S]*?)\] as const/) || [])[1] || ''
  const reqBlock = (helper.match(/export const REQUIRED_HITS[^=]*= \{([\s\S]*?)\n\}/) || [])[1] || ''
  const pick = (s) => Array.from(s.matchAll(/'(\.[\w-]+)'/g)).map((m) => m[1])
  const boxes = pick(boxesBlock)
  const required = pick(reqBlock)
  const rendererSrc = readRendererSource()
  const missingInRenderer = [...new Set([...boxes, ...required])].filter(
    (cls) => !new RegExp(`(?<![\\w-])${cls.slice(1)}(?![\\w-])`).test(rendererSrc)
  )
  const requiredNotInBoxes = required.filter((c) => !boxes.includes(c))
  check(
    'S3b',
    '布局量测的选择器类名都在 renderer 源码里有定义（命中 0 就不会被当空跑通过）',
    boxes.length >= 4 && required.length >= 3 && missingInRenderer.length === 0 && requiredNotInBoxes.length === 0,
    JSON.stringify({ boxes: boxes.length, required: required.length, missingInRenderer, requiredNotInBoxes })
  )

  /* S4 不许用 CSS 隐藏掩盖渲染 */
  const masks = /style\.display\s*=|style\.visibility\s*=|\.hidden\s*=\s*true|display:\s*none!?important/.test(all)
  check('S4', 'spec 不靠 CSS 隐藏掩盖渲染问题（无 display/visibility/hidden 注入）', !masks, JSON.stringify({ masks }))

  /* S5 独立进程 + 临时 DEVA_HOME */
  check(
    'S5',
    '每个场景独立进程 + 临时 DEVA_HOME（mkdtemp + DEVA_HOME + 每个用例必关应用）',
    /mkdtempSync\(/.test(helper) && /DEVA_HOME:\s*home/.test(helper) && /app\.close\(\)/.test(helper),
    JSON.stringify({
      mkdtemp: /mkdtempSync\(/.test(helper),
      devaHome: /DEVA_HOME:\s*home/.test(helper),
      close: /app\.close\(\)/.test(helper)
    })
  )

  /* S6 预构建产物新鲜度：`_electron.launch` 起的是 `out/main/index.js`（渲染层走 `out/renderer/`），
     不看源码。产物旧了这条 e2e 照样全绿，但验的是上一份源码——「11:12 的绿灯验 12-26 的产物」
     就是这么来的。判据只能比 mtime：内容对不对得靠 E 段真跑。 */
  const newestIn = (dirs) => {
    let newest = { p: null, t: 0 }
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name)
        if (e.isDirectory()) walk(p)
        else if (/\.(tsx?|css)$/.test(e.name)) {
          const t = fs.statSync(p).mtimeMs
          if (t > newest.t) newest = { p, t }
        }
      }
    }
    for (const d of dirs) {
      const abs = path.join(APP, d)
      if (fs.existsSync(abs)) walk(abs)
    }
    return newest
  }
  const mtimeOf = (rel) => {
    const abs = path.join(APP, rel)
    return fs.existsSync(abs) ? fs.statSync(abs).mtimeMs : 0
  }
  /* main 与 preload 打在 out/main/index.js（preload 只换路径），renderer 打在 out/renderer/index.html。 */
  const mainNewest = newestIn(['src/main', 'src/shared', 'src/preload'])
  const webNewest = newestIn(['src/renderer/src'])
  const mainAt = mtimeOf('out/main/index.js')
  const webAt = mtimeOf('out/renderer/index.html')
  const staleMain = mainNewest.t > mainAt
  const staleWeb = webNewest.t > webAt
  check(
    'S6',
    '预构建产物不比源码旧：out/main/index.js ≥ src/main·shared·preload、out/renderer/index.html ≥ src/renderer/src（过期就先 npx electron-vite build）',
    mainAt > 0 && webAt > 0 && !staleMain && !staleWeb,
    JSON.stringify({
      staleMain,
      staleWeb,
      mainNewest: mainNewest.p && path.relative(APP, mainNewest.p),
      webNewest: webNewest.p && path.relative(APP, webNewest.p),
      mainLagMs: mainNewest.t > mainAt ? Math.round(mainNewest.t - mainAt) : 0,
      webLagMs: webNewest.t > webAt ? Math.round(webNewest.t - webAt) : 0
    })
  )
}

/* ── 跑 Playwright ──────────────────────────────────────────────────────── */

function prepareBreakCopy() {
  const b = BREAKS[BREAK]
  if (!b) return null
  fs.rmSync(BREAK_DIR, { recursive: true, force: true })
  fs.cpSync(E2E, BREAK_DIR, { recursive: true, filter: (s) => !s.includes('.artifacts') })
  const target = path.join(BREAK_DIR, b.file)
  let src = fs.readFileSync(target, 'utf8')
  for (const [from, to] of b.edits) {
    if (!src.includes(from)) throw new Error(`反向注入锚点没命中（${b.file}）：${from}`)
    src = src.split(from).join(to)
  }
  fs.writeFileSync(target, src)
  /* 配置用**真配置原文**改路径，不手抄一份：手抄的第二份配置会与真配置悄悄漂移（真配置改了这边不跟）。 */
  const subs = [
    [/testDir:\s*'\.\/e2e-electron'/, `testDir: ${JSON.stringify(BREAK_DIR)}`],
    [
      /outputDir:\s*'\.\/test-results\/electron'/,
      `outputDir: ${JSON.stringify(path.join(BREAK_DIR, 'out'))}`
    ],
    [
      /outputFile:\s*'\.\/test-results\/electron\/results\.json'/,
      `outputFile: ${JSON.stringify(path.join(BREAK_DIR, 'results.json'))}`
    ]
  ]
  let text = fs.readFileSync(CONFIG, 'utf8')
  for (const [re, to] of subs) {
    if (!re.test(text)) throw new Error(`反向注入：真配置里没找到锚点 ${re}`)
    text = text.replace(re, to)
  }
  const cfg = path.join(BREAK_DIR, 'playwright.electron.config.ts')
  fs.writeFileSync(cfg, text, 'utf8')
  return { config: cfg, e2e: BREAK_DIR, results: path.join(BREAK_DIR, 'results.json'), out: path.join(BREAK_DIR, 'out') }
}

function runPlaywright({ config, results, out, grep, invert, appDir }) {
  const args = [CLI, 'test', `--config=${config}`]
  if (out) args.push(`--output=${out}`)
  if (grep) args.push(`--grep=${grep}`)
  if (invert) args.push('--grep-invert=@negative')
  const t0 = Date.now()
  const r = spawnSync(process.execPath, args, {
    cwd: appDir,
    encoding: 'utf8',
    env: { ...process.env, DEVA_E2E_APP_PATH: appDir },
    timeout: 900_000
  })
  const ms = Date.now() - t0
  const raw = fs.existsSync(results) ? JSON.parse(fs.readFileSync(results, 'utf8')) : null
  return { code: r.status, ms, out: `${r.stdout || ''}${r.stderr || ''}`, json: raw }
}

/** 把 JSON reporter 的树摊平成 { 标题 -> { ok, retry, error, title } }。 */
function flatten(json) {
  const rows = []
  const walk = (suite, file) => {
    for (const s of suite.specs || []) {
      const res = (s.tests || []).flatMap((t) => t.results || [])
      const last = res[res.length - 1]
      rows.push({
        title: s.title,
        file: file || s.file || '',
        ok: !!s.ok,
        status: last ? last.status : 'missing',
        retry: res.length ? Math.max(...(s.tests || []).map((t) => t.results.length)) - 1 : 0,
        error: last && last.error ? String(last.error.message || '').split('\n')[0].slice(0, 200) : ''
      })
    }
    for (const c of suite.suites || []) walk(c, file || c.file)
  }
  for (const s of json.suites || []) walk(s, s.file)
  return rows
}

const byId = (rows) => {
  const m = {}
  for (const id of Object.keys(TITLES)) {
    m[id] = rows.find((r) => r.title.startsWith(`[${id}]`)) || null
  }
  return m
}

function shotPngs(outDir) {
  const hits = []
  const walk = (d) => {
    if (!fs.existsSync(d)) return
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/\.png$/i.test(e.name)) hits.push({ p, size: fs.statSync(p).size })
    }
  }
  walk(outDir)
  return hits
}

function traceZips(outDir) {
  const hits = []
  const walk = (d) => {
    if (!fs.existsSync(d)) return
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (/^trace\.zip$/i.test(e.name)) hits.push(p)
    }
  }
  walk(outDir)
  return hits
}

/** 在产物目录里递归找指定文件名（Playwright 把每个用例的附件放在各自子目录下）。 */
function findFile(dir, name) {
  if (!fs.existsSync(dir)) return null
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      const hit = findFile(p, name)
      if (hit) return hit
    } else if (e.name === name) {
      return p
    }
  }
  return null
}

function readMeasure(outDir) {
  const p = findFile(outDir, 'measure.json')
  if (!p) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

/* ── E：运行时 ───────────────────────────────────────────────────────────── */

function runtimeTests(run1, run2, neg, ctx) {
  const r1 = byId(flatten(run1.json))
  const r2 = byId(flatten(run2.json))

  /* E1 正常 */
  const e1 = r1.E1
  check(
    'E1',
    '正常：真主进程走通建卡 → 卡面可见 → board.json 落盘 → 重开仍在',
    !!e1 && e1.ok,
    e1 ? `${e1.status}${e1.error ? ` :: ${e1.error}` : ''}` : '用例不存在'
  )
  const e2 = r1.E2
  check('E2', '空：看板空态与会话起点文案正确、无 console error', !!e2 && e2.ok, e2 ? `${e2.status}${e2.error ? ` :: ${e2.error}` : ''}` : '用例不存在')
  const e3 = r1.E3
  check('E3', '长：中文长标题 + 无空格长串都不横向溢出', !!e3 && e3.ok, e3 ? `${e3.status}${e3.error ? ` :: ${e3.error}` : ''}` : '用例不存在')

  /* E4 重复：两遍逐条一致且都绿 */
  const ids = Object.keys(TITLES).filter((id) => id !== 'N1')
  const same = ids.every((id) => {
    const a = r1[id]
    const b = r2[id]
    return !!a && !!b && a.ok === b.ok && a.status === b.status && a.ok
  })
  check(
    'E4',
    '重复：同一套用例连跑两遍，逐条状态一致且都绿（不 flaky，不靠重试）',
    same,
    ids.map((id) => `${id}:${r1[id] ? r1[id].status : 'missing'}/${r2[id] ? r2[id].status : 'missing'}`).join(' ')
  )

  /* E6 串行 + 不靠重试 */
  const rows1 = flatten(run1.json)
  const maxRetry = rows1.length ? Math.max(...rows1.map((r) => r.retry)) : -1
  check(
    'E6',
    '并发/串行：单实例串行、每个用例 retry 为 0（结果不是靠重试得来的）',
    maxRetry === 0 && run1.json.stats && run1.json.stats.flaky === 0,
    JSON.stringify({ maxRetry, flaky: run1.json.stats ? run1.json.stats.flaky : null, specs: rows1.length })
  )

  /* E7 截图留证 */
  const pngs = shotPngs(ctx.out1)
  check(
    'E7',
    '截图留证：产物目录里有非空 png',
    pngs.length >= 3 && pngs.every((p) => p.size > 1000),
    `${pngs.length} 张，最小 ${pngs.length ? Math.min(...pngs.map((p) => p.size)) : 0} 字节`
  )

  /* N1 负例：主进程抛错必须报失败 + 留 trace + 退出码非 0 */
  const n1 = byId(flatten(neg.json)).N1
  const zips = traceZips(ctx.outNeg)
  const negRows = flatten(neg.json)
  check(
    'N1',
    '错：故意让主进程抛错时 Playwright 报失败、留 trace、退出码非 0（不误报通过）',
    !!n1 && !n1.ok && neg.code !== 0 && zips.length >= 1 && negRows.length === 1,
    JSON.stringify({ status: n1 ? n1.status : 'missing', exit: neg.code, traces: zips.length, rows: negRows.length, error: n1 ? n1.error : '' })
  )

  /* E5 只测不判：可点控件 ≥44px */
  const m = readMeasure(ctx.out1)
  if (!m) {
    console.log('  PENDING E5 可点控件 ≥44px :: 没读到 measure.json（用例没跑到量测那步）')
  } else {
    console.log(
      `  PENDING E5 可点控件 ≥44px :: 实测 ${m.ok44}/${m.total} 达标，最小 ${m.minH}×${m.minW}，目标 ≥44×44`
    )
    console.log(`    （未达标样例：${(m.sample || []).map((s) => `${s.t} ${s.h}×${s.w}`).join(' / ')}）`)
    console.log('    （产品既有事实：本仓导航 40×40、工具按钮 26 高；renderer 不在 #210 范围，故不判红也不谎报 PASS）')
  }
}

/* ── 主流程 ─────────────────────────────────────────────────────────────── */

const BREAK_WANT = {
  'stub-locator': ['E1'],
  'true-assert': ['S3'],
  'bad-class': ['S3b'],
  'no-missing-assert': ['S3']
}

function main() {
  console.log(`工作目录：${APP}`)
  if (STATIC_ONLY && BREAK) throw new Error('--static-only 不与 --break 合用：反向注入要核对哪条断言变红，缺了 E 段核不全')

  /* 反向注入先做：静态检查要读**被注入的那份拷贝**，否则「断言改成恒真 → S3 必红」永远验不出来。 */
  const breakCtx = BREAK ? prepareBreakCopy() : null
  if (BREAK && !breakCtx) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAKS).join(' / ')}）`)
    process.exit(1)
  }
  const specRoot = breakCtx ? breakCtx.e2e : E2E

  console.log('=== S 静态 ===')
  staticTests(specRoot)
  if (STATIC_ONLY) {
    /* 只跑静态段：改静态断言时用它快速迭代，不用每次等 Playwright 那三趟。 */
    console.log(`\n静态段：PASS ${state.pass} / FAIL ${state.fail}（--static-only，没跑 Playwright）`)
    process.exit(state.fail > 0 ? 1 : 0)
  }

  let target = {
    config: CONFIG,
    results: path.join(RESULTS_DIR, 'results.json'),
    out1: path.join(RESULTS_DIR, 'pass1'),
    out2: path.join(RESULTS_DIR, 'pass2'),
    outNeg: path.join(RESULTS_DIR, 'negative'),
    appDir: APP
  }
  if (breakCtx) {
    target = {
      config: breakCtx.config,
      results: breakCtx.results,
      out1: path.join(breakCtx.out, 'pass1'),
      out2: path.join(breakCtx.out, 'pass2'),
      outNeg: path.join(breakCtx.out, 'negative'),
      appDir: APP
    }
    console.log(`\n=== 反向注入 ${BREAK}（改的是 ${breakCtx.e2e} 里的拷贝）===`)
  }

  /* 只有正常那趟才清自己的证据目录：反向那趟的产物在 BREAK_DIR 里，删 RESULTS_DIR 会把
     上次正常跑的证据清掉（复审指出：注入一次，产物目录就空了）。 */
  if (!breakCtx) fs.rmSync(RESULTS_DIR, { recursive: true, force: true })

  console.log('\n=== E 运行时：第 1 遍 ===')
  const run1 = runPlaywright({ ...target, results: target.results, out: target.out1, invert: true, appDir: target.appDir })
  process.stdout.write(run1.out)
  console.log(`第 1 遍退出码 ${run1.code}，耗时 ${run1.ms}ms`)
  if (!run1.json) throw new Error(`没读到 Playwright 结果（${target.results}）`)

  console.log('\n=== E 运行时：第 2 遍（重复性）===')
  const run2 = runPlaywright({ ...target, results: target.results, out: target.out2, invert: true, appDir: target.appDir })
  console.log(`第 2 遍退出码 ${run2.code}，耗时 ${run2.ms}ms`)

  console.log('\n=== N 负例：只跑 @negative（期望失败）===')
  const neg = runPlaywright({ ...target, results: target.results, out: target.outNeg, grep: '@negative', appDir: target.appDir })
  console.log(`负例退出码 ${neg.code}（期望非 0）`)

  console.log('\n=== 汇总 ===')
  runtimeTests(run1, run2, neg, target)
  H.finish({ state, BREAK, BREAK_WANT })
}

H.onExit(() => {
  if (BREAK) fs.rmSync(BREAK_DIR, { recursive: true, force: true })
})

try {
  main()
} catch (e) {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exit(1)
}
