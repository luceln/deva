#!/usr/bin/env node
/**
 * 「验收」页签横向溢出判据（#209 第 3 条 UI 半边）。
 *
 * ## 为什么单独一份
 *
 * #209 第 3 条要求「验收页签在 1280 / 900 两宽度不横向溢出」。此前 `.deva/qa` 里引用
 * `BoardCardDetail` 的三份判据（`check-board-gaps-ui` / `check-board-feature-points` /
 * `check-board-activity`）**都没有** scrollWidth 断言，`check-board-gaps-ui` 的 900 舞台里
 * 页签也**没有 verify 那一档**（只有 desc / decisions / commits），所以这条一直标着「未覆盖」。
 *
 * ## 怎么造，以及为什么这么造
 *
 *  - 真渲染 `BoardCardDetail`（`tab="verify"`），外壳用产品自己的 `cf-conv bd bd__detailwrap`
 *    ——`@container bd-detail` 断点挂在 `.bd__detailwrap` 上（`board.css:2033`）。只拿一个裸 div
 *    当舞台的话容器查询永不命中，900 宽度会按「宽」那一套排，量出来的数是假的（R3 钉住这点）。
 *  - 夹具是「长」那一档：一条用例带 **21 次历史** + 很长结论（中文 85 字）＋ 无空格长串（60 字符）
 *    ＋ 120 字符长 URL ＋ 260 字符长命令；另有 fail / pending / 回归各一条，四个用例分三组。
 *  - 历史默认折叠 → 量测前**逐个点开**「历史 N 次」。不点开的话 21 条记录根本没进 DOM，
 *    量出来「不溢出」等于没量（R2 断言展开后历史行数 = 23）。
 *  - 断点真的切了才量得出差异：900 与 1280 舞台的 `.bd__dtabs` 内距不相等、且两宽落在
 *    `board.css` 里 `@container bd-detail (max-width: Npx)` 某条断点的两侧（断点从 CSS 读，
 *    不写死 12px / 20px 这类视觉数值，见 R3b）。
 *
 * ## 断言（逐行 `PASS/FAIL <id> <label> :: detail`）
 *
 *   R1 渲染成功、无 pageerror / console.error
 *   R2 两个舞台都真渲染了验收页签：`.bd__verifyrow` 命中 4、展开前历史行 0、展开后 23，
 *      15 个布局选择器逐个命中 ≥1（**命中 0 的选择器单独列出来判红**——写错一个类名就「不溢出」是假绿）
 *   R3 容器查询生效：`.bd__detailwrap` 的 `container-name` 是 `bd-detail`；两宽 `.bd__dtabs`
 *      内距不相等，且 900 / 1280 落在 CSS 里 bd-detail 断点的两侧
 *   R4 夹具真的是「长」的：长结论文本在 DOM 里且长度 ≥60；`.bd__verifytitle` 至少一条真被截断
 *      （scrollWidth > clientWidth 且 text-overflow: ellipsis）；`.bd__verifycmd` 真在内部横向滚
 *   O<宽>a 舞台根（`.bd__detailwrap`）自身 scrollWidth ≤ clientWidth
 *   O<宽>b 一路容器与行都不横向溢出（15 个 `.bd__*` 选择器逐个量）
 *   O<宽>c 每个验收行 / 证据 / 历史行的右缘不越出舞台右缘（`overflow-x:hidden` 裁掉也算红）
 *   O<宽>d 文档级不出现横向滚动（documentElement.scrollWidth ≤ clientWidth）
 *
 * ## 两个「故意可滚 / 故意截断」的例外（点名断言，不静默跳过）
 *
 *  · `.bd__verifycmd` 是 `white-space: pre; overflow-x: auto`（长命令内部横滚，不撑破整行）
 *    → 不进「不溢出」名单，改为断言它**真的在滚**（scrollWidth > clientWidth）。
 *  · `.bd__verifytitle` 是 `nowrap + ellipsis`（长标题截断）→ 同样不进名单，改为断言它
 *    `text-overflow: ellipsis` 且**真的截到了**。
 *  · `.bd__tabs` 自身 `overflow-x: auto`（`board.css:4905` 写明「窄窗页签横向滚而不是折行」）
 *    → 不量它自己，量它的父级 `.bd__tabbar` 有没有被撑宽。
 *
 * ## 反向（`--break=`，必须变红；改的是构建产物里的 CSS / 入口，不动磁盘上的产品源码）
 *
 * 反向模式逐条核对「该红的 id 真变红了」：该红的都红 → 退出码 0（反向验证通过，与
 * `.deva/qa/lib/updater-harness.cjs` 的 `finish()` 同口径）；正常模式有 FAIL → 退出码 1。
 *
 *  `--break=nowrap`        撤销 `.bd__verifyev` / `.bd__verifyhistev` 的换行 → O*b 必红
 *                          （O*c 不红是正常的：溢出发生在行盒**内部**，内容被 `.bd__dtabs` 的
 *                          `overflow-x: hidden` 裁掉，盒子本身的 rect 没变宽——那一条管的是
 *                          「盒子整体跑出舞台」，与 O*b 互补，不是重复）
 *  `--break=no-container`  舞台换成裸 div（容器查询失效）→ R3a / R3b 必红
 *
 * 用法：`node .deva/qa/check-board-verify-tab-overflow.cjs [--break=nowrap|no-container]`
 * 截图：`.deva/qa/dist/board-verify-tab-overflow/{normal|break-*}.png`
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const DETAIL = R('redesign/BoardCardDetail.tsx')
const OUT = path.join(QA, 'dist', 'board-verify-tab-overflow')

/* 防「改到主进程同名文件」：被渲染的组件必须在渲染层目录下。 */
if (!DETAIL.includes(`${path.sep}renderer${path.sep}src${path.sep}redesign${path.sep}`)) {
  throw new Error(`DETAIL 指向了渲染层以外：${DETAIL}`)
}

const BREAK_ARG = process.argv.find((a) => a.startsWith('--break='))
const BREAK = BREAK_ARG ? BREAK_ARG.slice('--break='.length) : ''
const BREAKS = ['nowrap', 'no-container']
if (BREAK && !BREAKS.includes(BREAK)) {
  console.log(`--break=${BREAK} 不认识（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}
/* 反向生效标记：必须是会留在产物里的可执行差异（注释会被 esbuild 剥掉）。 */
const BREAK_MARK = 'QA-VERIFY-TAB-OVERFLOW-BREAK'
/* 该红的断言 id（反向模式逐条核对，不是「有红就算」）。 */
const BREAK_WANT = {
  nowrap: ['O1280b', 'O900b'],
  'no-container': ['R3a', 'R3b']
}
const NAIVE_NL = String.fromCharCode(10)

/* 与产品同样的加载顺序（main.tsx → ChatFirstShell → BoardPane: board.css / workspace / stage / refresh）。 */
const CSS_FILES = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('redesign/board.css'),
  R('redesign/board-workspace.css'),
  R('redesign/board-stage.css'),
  R('redesign/board-refresh.css')
]

const NOW = Date.now()
const MIN = 60000
const HOUR = 60 * MIN

/** 很长结论：中文 85 字（远超「中文 ≥60 字」这条超长样例线）。 */
const LONG_CN =
  '长结论：验收时把 21 条历史用例逐条重跑了一遍，结论是所有断言都通过，但过程中发现两处断言口径与实现不一致的地方，已一并记录在证据里，等下一轮回归一起看。'
/** 无空格长串：60 字符（> 40 字符那条线）。 */
const NO_SPACE = 'verifytab_overflow_probe_0123456789abcdefghijklmnopqrstuvwxyz'
/** 长 URL：整串可点、无空格、120 字符。 */
const LONG_URL =
  'https://example.com/qa/verify-tab/overflow/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
/** 长命令：260 字符（`white-space: pre` + 内部横滚，超过 1280 舞台内容宽才会滚）。 */
const LONG_CMD =
  'node .deva/qa/check-board-verify-tab-overflow.cjs --fixture=verify-tab-with-21-history-runs-and-very-long-evidence --case=' +
  'overflow_at_1280_and_900_with_long_history_' +
  'x'.repeat(160)
/** 长标题：中文 120 字左右（1280 舞台也放不下 → 一定会被 ellipsis 截断）。 */
const LONG_TITLE =
  '验收页签长标题：把二十一次历史运行和很长结论一起铺开看会不会把行撑破，这条标题故意写得很长很长，长到在 1280 宽的面板里也放不下，只能被省略号截断，好让溢出断言咬住真实长度而不是凑巧短标题。'

/** 21 次历史：前 2 次 fail（写进 `everFailed` 的来路），其后 19 次 pass；最后两条带长证据。 */
const HISTORY = Array.from({ length: 21 }, (_, i) => {
  const n = i + 1
  const fail = n <= 2
  const evidence = n === 21 ? LONG_CN : n === 20 ? LONG_URL : `第 ${n} 次运行：输出见附件`
  return { result: fail ? 'fail' : 'pass', at: NOW - (30 - i) * HOUR, evidence }
})

const LONG = {
  id: 'c-verify-long',
  seq: 401,
  title: '验收页签横向溢出：21 条历史 + 很长结论 + 长 URL + 无空格长串',
  kind: 'req',
  column: 'building',
  priority: 'P1',
  comments: [],
  decisions: [],
  commits: [],
  milestones: [],
  verifications: [
    {
      id: 'v-1',
      title: LONG_TITLE,
      category: 'positive',
      result: 'pass',
      createdAt: NOW - 1 * HOUR,
      everFailed: true,
      command: LONG_CMD,
      evidence: LONG_CN,
      history: HISTORY
    },
    {
      id: 'v-2',
      title: '回归：长 URL 证据不把行挤宽 ' + NO_SPACE,
      category: 'positive',
      result: 'fail',
      createdAt: NOW - 2 * HOUR,
      everFailed: true,
      evidence: LONG_URL,
      history: [
        { result: 'pass', at: NOW - 3 * HOUR, evidence: '首轮通过' },
        { result: 'fail', at: NOW - 2 * HOUR, evidence: LONG_CN }
      ]
    },
    {
      id: 'v-3',
      title: '反例：' + NO_SPACE,
      category: 'negative',
      result: 'pending',
      createdAt: NOW - 4 * HOUR,
      evidence: '还没跑：' + NO_SPACE
    },
    {
      id: 'v-4',
      title: '回归：命令与结论都长',
      category: 'regression',
      result: 'pass',
      createdAt: NOW - 5 * HOUR,
      command: 'npm test -- --runInBand',
      evidence: LONG_CN
    }
  ],
  createdAt: NOW - 40 * HOUR,
  updatedAt: NOW - 1 * HOUR,
  enteredColumnAt: NOW - 20 * HOUR,
  childState: 'doing',
  creator: { id: 'user', name: '你' },
  acceptance: ['验收页签在 1280 / 900 两宽度不横向溢出']
}

/** 历史展开后的行数：21 + 2。 */
const WANT_HISTORY_ROWS = HISTORY.length + 2
/** 用例行数。 */
const WANT_ROWS = LONG.verifications.length

/* 舞台宽度：与产品「详情面板宽」对齐（1280 = 宽窗口 / 900 = 检查栏右栏那一档）。 */
const WIDTHS = [1280, 900]

/* 要逐个量「不横向溢出」的选择器（`.bd__detailwrap` 是舞台根，单独量）。 */
const NO_OVERFLOW_BOXES = [
  '.bd__detailtop',
  '.bd__tabbar',
  '.bd__dtabs',
  '.bd__tabbody',
  '.bd__dsec',
  '.bd__verifysum',
  '.bd__verifygroup',
  '.bd__verifylist',
  '.bd__verifyrow',
  '.bd__verifyhead',
  '.bd__verifyhistwrap',
  '.bd__verifyhist',
  '.bd__verifyhistrow',
  '.bd__verifyev',
  '.bd__verifyhistev'
]
/* 右缘不许越出舞台的元素。 */
const RIGHT_EDGE_BOXES = [
  '.bd__dsec',
  '.bd__verifysum',
  '.bd__verifygroup',
  '.bd__verifylist',
  '.bd__verifyrow',
  '.bd__verifyev',
  '.bd__verifyhistrow',
  '.bd__verifyhistev',
  '.bd__verifycmd'
]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardCardDetail } from ${JSON.stringify(DETAIL.split(path.sep).join('/'))}
import { ToastProvider } from ${JSON.stringify(R('components/ToastProvider').split(path.sep).join('/'))}

const LONG = ${JSON.stringify(LONG)}
const STAGE_CLASS = ${JSON.stringify(BREAK === 'no-container' ? 'bd' : 'cf-conv bd bd__detailwrap')}

const noop = () => {}
const asyncNoop = async () => {}

function Detail({ tab }) {
  return (
    <BoardCardDetail
      card={LONG}
      kids={[]}
      tab={tab}
      /* 身份显式给：不传时产品按「有没有子卡」推断，这张卡没子卡会被判成需求卡（同一个结果），
         但显式给能避免将来「推断规则改了」让夹具悄悄变成归类骨架。 */
      category={false}
      onTabChange={noop}
      onBack={noop}
      onAddComment={asyncNoop}
      onResolveComment={asyncNoop}
      onDeleteComment={asyncNoop}
      onSaveDetail={asyncNoop}
      onOpenCommit={noop}
      onOpenSession={noop}
      onChangeColumn={noop}
      onSetDecisionStatus={asyncNoop}
      onSetDecisionStage={asyncNoop}
      onRollback={asyncNoop}
      onClaim={async () => null}
      onUnclaim={asyncNoop}
      onOpenKid={noop}
    />
  )
}

function Stage({ id, width }) {
  return (
    <div id={id} className={STAGE_CLASS} style={{ width, height: 1600 }}>
      <Detail tab="verify" />
    </div>
  )
}

function App() {
  return (
    <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 24, alignItems: 'flex-start' }}>
      <Stage id="stage-1280" width={1280} />
      <Stage id="stage-900" width={900} />
    </div>
  )
}
createRoot(document.getElementById('root')).render(<ToastProvider><App /></ToastProvider>)
`

/** 反向 nowrap：撤掉结论与历史证据的换行 → 长文本把行撑宽。 */
function breakCss(css) {
  if (BREAK !== 'nowrap') return css
  return (
    css +
    NAIVE_NL +
    `/* ${BREAK_MARK} */` +
    NAIVE_NL +
    '.bd__verifyev, .bd__verifyhistev { white-space: nowrap; word-break: normal; overflow-wrap: normal; }' +
    NAIVE_NL
  )
}

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-'))
  fs.writeFileSync(
    path.join(dir, 'path-shim.cjs'),
    [
      'const j = (...a) => a.filter(Boolean).join("/").replace(/\\/{2,}/g, "/")',
      'const p = { join: j, resolve: j, dirname: (x) => j(x).split("/").slice(0, -1).join("/"), sep: "/" }',
      'p.default = p',
      'module.exports = p'
    ].join('\n')
  )
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY)
  await esbuild.build({
    entryPoints: [path.join(dir, 'entry.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(dir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [
      {
        name: 'stub',
        setup(b) {
          b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir, 'path-shim.cjs') }))
          b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: path.join(dir, 'i18n-zh-shim.cjs') }))
          b.onResolve({ filter: /i18n\/i18n$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /components\/ToastProvider$/ }, () => ({
            path: path.join(QA, '_render', 'stub-env.cjs')
          }))
          b.onResolve({ filter: /components\/DialogProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /store\/chat$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
        }
      }
    ]
  })
  const css = breakCss(CSS_FILES.map((p) => fs.readFileSync(p, 'utf8')).join(NAIVE_NL))
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      '<script>window.process = { env: {}, platform: "browser", versions: {} }</script>',
      /* `shell-common.tsx` 在模块作用域读 `window.deva.platform`，判据环境没有 preload。 */
      '<script>window.deva = window.deva || { platform: "win32" }</script>',
      '</head><body><div id="root"></div>',
      '<script src="./app.js"></script></body></html>'
    ].join('\n')
  )
  return dir
}

/* 找 Chrome 只有一处实现：`_render/browser-run.cjs` 的 `findChrome`。
   它比这里原先那份严一档——`CHROME_PATH` 设了但文件不存在会直接抛错，不静默回落候选表
   （回落的后果是「以为指定了路径，实际用另一个」，排查时看哪都对不上）。 */
function findChrome() {
  return require(path.join(__dirname, '_render', 'browser-run.cjs')).findChrome()
}

/**
 * 一个舞台的量测：每个选择器命中多少 + 哪些 `scrollWidth > clientWidth` + 哪些越出舞台右缘。
 *
 * `scrollWidth > clientWidth` 是「内容被撑得比盒子宽」；`overflow-x: hidden` 的容器会把它裁掉、
 * 界面上看不出滚动条，但 `scrollWidth` 照样把内容宽度报出来——所以右缘那一条要单独量，
 * 否则「被裁剪的溢出」会被当成不溢出。
 */
const MEASURE = ({ sid, boxes, edgeBoxes }) => {
  const host = document.getElementById(sid)
  if (!host) return { missingStage: true }
  const hits = {}
  const over = []
  for (const sel of boxes) {
    const found = Array.from(host.querySelectorAll(sel))
    hits[sel] = found.length
    for (const el of found) {
      if (el.scrollWidth > el.clientWidth + 1) {
        over.push({
          sel,
          cls: String(el.className || '').slice(0, 48),
          sw: el.scrollWidth,
          cw: el.clientWidth
        })
      }
    }
  }
  const hr = host.getBoundingClientRect()
  const past = []
  for (const sel of edgeBoxes) {
    for (const el of Array.from(host.querySelectorAll(sel))) {
      const r = el.getBoundingClientRect()
      if (r.width > 0 && Math.round(r.right - hr.right) > 1) {
        past.push({ sel, by: Math.round(r.right - hr.right), t: (el.textContent || '').trim().slice(0, 24) })
      }
    }
  }
  const cs = getComputedStyle(host)
  const dtabs = host.querySelector('.bd__dtabs')
  const dcs = dtabs ? getComputedStyle(dtabs) : null
  const rows = host.querySelectorAll('.bd__verifyrow').length
  const histRows = host.querySelectorAll('.bd__verifyhistrow').length
  const toggles = host.querySelectorAll('.bd__verifyhisttoggle').length
  const titles = Array.from(host.querySelectorAll('.bd__verifytitle')).map((el) => ({
    sw: el.scrollWidth,
    cw: el.clientWidth,
    ellipsis: getComputedStyle(el).textOverflow,
    ws: getComputedStyle(el).whiteSpace
  }))
  const cmds = Array.from(host.querySelectorAll('.bd__verifycmd')).map((el) => ({
    sw: el.scrollWidth,
    cw: el.clientWidth,
    ox: getComputedStyle(el).overflowX
  }))
  const evs = Array.from(host.querySelectorAll('.bd__verifyev, .bd__verifyhistev')).map((el) => ({
    len: (el.textContent || '').length,
    sw: el.scrollWidth,
    cw: el.clientWidth,
    ws: getComputedStyle(el).whiteSpace
  }))
  return {
    hits,
    over,
    past,
    rows,
    histRows,
    toggles,
    titles,
    cmds,
    evs,
    host: { sw: host.scrollWidth, cw: host.clientWidth, cls: String(host.className) },
    containerName: cs.containerName,
    dtabsPadL: dcs ? dcs.paddingLeft : null,
    dtabsPadR: dcs ? dcs.paddingRight : null,
    doc: { sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()

  if (BREAK) {
    /* 反向自检：注入必须真进了产物。CSS / 入口类名都留在 index.html 或 app.js 里，
       写错分支时判据会静默按「没注入」跑一遍仍全绿。 */
    const html = fs.readFileSync(path.join(dir, 'index.html'), 'utf8')
    const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8')
    const ok = BREAK === 'nowrap' ? html.includes(BREAK_MARK) : !js.includes('bd__detailwrap')
    console.log(`\n反向自检（--break=${BREAK}）→ 注入进了产物：${ok}`)
    if (!ok) throw new Error(`反向 ${BREAK} 没有生效：产物里看不到注入痕迹，判据会假绿`)
  }

  const browser = await launchQaBrowser(puppeteer, {
    label: 'check-board-verify-tab-overflow',
    executablePath: chrome,
    args: ['--no-sandbox', '--disable-gpu']
  })
  let pass = 0
  const fails = []
  const chk = (id, label, cond, detail) => {
    if (cond) {
      pass++
      console.log(`  PASS ${id} ${label}${detail ? ` :: ${detail}` : ''}`)
    } else {
      fails.push(`${id} ${label}`)
      console.log(`  FAIL ${id} ${label}${detail ? ` :: ${detail}` : ''}`)
    }
  }
  const pageErrors = []
  const consoleErrors = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => {
      pageErrors.push(String((e && e.stack) || (e && e.message) || e))
      console.log('  [pageerror]', String((e && e.message) || e))
    })
    page.on('console', (m) => {
      if (m.type() !== 'error') return
      consoleErrors.push(m.text())
      console.log('  [console.error]', m.text())
    })
    /* 视口 = 1280 舞台 + 左右各 20 内距 + 余量：这样「舞台没把页面撑宽」这条断言才有意义。 */
    await page.setViewport({ width: 1340, height: 1200 })
    await page.goto('file://' + path.join(dir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    const rendered = await page
      .waitForSelector('#stage-1280 .bd__verifyrow', { timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    console.log(`\nR1 → 渲染成功=${rendered} pageErrors=${pageErrors.length} consoleErrors=${consoleErrors.length}`)
    chk(
      'R1a',
      '页面无未捕获异常（渲染没崩）',
      pageErrors.length === 0,
      pageErrors.length ? pageErrors.join(' | ').slice(0, 400) : 'pageErrors=0'
    )
    chk(
      'R1b',
      '页面无 console.error',
      consoleErrors.length === 0,
      consoleErrors.length ? consoleErrors.join(' | ').slice(0, 400) : 'consoleErrors=0'
    )
    chk('R1c', '验收页签渲染出来了（不是等超时）', rendered, rendered ? '.bd__verifyrow 已出现' : '15s 内未出现')
    if (!rendered) throw new Error('渲染未完成，后续断言无意义')

    /* 展开前：历史是折叠的——先记下来，后面能证明「点开之前一行历史都没有」。 */
    const folded = await page.evaluate(
      ({ ids }) => ids.map((sid) => document.querySelectorAll(`#${sid} .bd__verifyhistrow`).length),
      { ids: WIDTHS.map((w) => `stage-${w}`) }
    )
    /* 逐个点开「历史 N 次」（React 合成事件：走真实 click，不直接改 DOM）。 */
    const toggleCount = await page.$$eval('.bd__verifyhisttoggle', (els) => els.length)
    for (let i = 0; i < toggleCount; i++) {
      const t = (await page.$$('.bd__verifyhisttoggle'))[i]
      await t.click()
      await new Promise((r) => setTimeout(r, 60))
    }
    await page
      .waitForFunction(
        (n) => document.querySelectorAll('.bd__verifyhistrow').length >= n * 2,
        { timeout: 8000 },
        WANT_HISTORY_ROWS
      )
      .catch(() => null)

    const measured = {}
    for (const w of WIDTHS) {
      measured[w] = await page.evaluate(MEASURE, {
        sid: `stage-${w}`,
        boxes: NO_OVERFLOW_BOXES,
        edgeBoxes: RIGHT_EDGE_BOXES
      })
    }
    for (const w of WIDTHS) {
      const m = measured[w]
      console.log(`
舞台 ${w} → rows=${m.rows} histRows=${m.histRows} toggles=${m.toggles} container=${m.containerName} dtabsPadL=${m.dtabsPadL}`)
      console.log(`  命中=${JSON.stringify(m.hits)}`)
      console.log(`  溢出=${JSON.stringify(m.over)} 越界=${JSON.stringify(m.past)}`)
      console.log(`  titles=${JSON.stringify(m.titles)} cmds=${JSON.stringify(m.cmds)}`)
    }

    /* ── R2：两个舞台都真渲染了验收页签，且量测选择器全都命中 ── */
    const missingBoxes = WIDTHS.flatMap((w) =>
      NO_OVERFLOW_BOXES.filter((sel) => !(measured[w].hits[sel] > 0)).map((sel) => `${w}:${sel}`)
    )
    chk(
      'R2a',
      '两个舞台的选择器全部命中 ≥1（命中 0 就会让「不溢出」变成假绿）',
      missingBoxes.length === 0,
      missingBoxes.length ? JSON.stringify(missingBoxes) : `${NO_OVERFLOW_BOXES.length} 个选择器 × 2 个宽度全命中`
    )
    chk(
      'R2b',
      `两个舞台各渲染 ${WANT_ROWS} 条验收用例`,
      WIDTHS.every((w) => measured[w].rows === WANT_ROWS),
      JSON.stringify(Object.fromEntries(WIDTHS.map((w) => [w, measured[w].rows])))
    )
    chk(
      'R2c',
      `历史点开前折叠（0 行），点开后每个舞台 ${WANT_HISTORY_ROWS} 行（21 + 2）`,
      folded.every((n) => n === 0) && WIDTHS.every((w) => measured[w].histRows === WANT_HISTORY_ROWS),
      JSON.stringify({ folded, after: WIDTHS.map((w) => measured[w].histRows), toggles: toggleCount })
    )

    /* ── R3：容器查询真生效（不然 900 宽度按「宽」那套排，量出来的数是假的）── */
    chk(
      'R3a',
      '舞台是产品的 .bd__detailwrap（container-name = bd-detail）',
      WIDTHS.every((w) => measured[w].containerName === 'bd-detail'),
      JSON.stringify(Object.fromEntries(WIDTHS.map((w) => [w, measured[w].containerName])))
    )
    /* 容器查询真的按宽度切了：不写死 12px / 20px 这类视觉数值，改判两件事——
       (a) 两个舞台的内距不相等（真的走了两套规则），(b) 900 与 1280 落在 board.css 里
       `@container bd-detail (max-width: Npx)` 某条断点的两侧（断点从 CSS 里读，改了数值不用改判据）。 */
    const bps = Array.from(
      fs.readFileSync(R('redesign/board.css'), 'utf8').matchAll(/@container bd-detail \(max-width: (\d+)px\)/g)
    ).map((m) => Number(m[1]))
    const straddles = bps.filter((bp) => 900 <= bp && 1280 > bp)
    chk(
      'R3b',
      '容器查询真按宽度切了：900 与 1280 舞台的 .bd__dtabs 内距不相等，且两个宽度落在 board.css 里 bd-detail 断点的两侧',
      straddles.length > 0 &&
        measured[900].dtabsPadL !== measured[1280].dtabsPadL &&
        measured[900].dtabsPadR !== measured[1280].dtabsPadR,
      JSON.stringify({
        bps,
        straddles,
        pads: Object.fromEntries(WIDTHS.map((w) => [w, [measured[w].dtabsPadL, measured[w].dtabsPadR]]))
      })
    )

    /* ── R4：夹具真的是「长」的（不是拿一两条短数据蒙一条绿）── */
    const longestEv = Math.max(...Object.values(measured).flatMap((m) => m.evs.map((e) => e.len)))
    const truncated = Object.fromEntries(
      WIDTHS.map((w) => [w, measured[w].titles.filter((t) => t.sw > t.cw + 1).length])
    )
    const ellipsisOk = Object.values(measured).every((m) =>
      m.titles.every((t) => t.ellipsis === 'ellipsis' && t.ws === 'nowrap')
    )
    chk(
      'R4a',
      '长结论真的渲染进 DOM（最长证据 ≥60 字符）',
      longestEv >= 60,
      `最长证据长度=${longestEv}`
    )
    chk(
      'R4b',
      '长标题两个宽度下都真被 ellipsis 截断（title 的溢出是设计，不是意外）',
      ellipsisOk && WIDTHS.every((w) => truncated[w] >= 1),
      JSON.stringify({ truncated, ellipsisOk, titles: measured[900].titles })
    )
    chk(
      'R4c',
      '长命令两个宽度下都在 .bd__verifycmd 内部横向滚动（至少一条 scrollWidth>clientWidth，且都是 overflow-x auto）',
      WIDTHS.every(
        (w) =>
          measured[w].cmds.length > 0 &&
          measured[w].cmds.some((c) => c.sw > c.cw + 1) &&
          measured[w].cmds.every((c) => /auto|scroll/.test(c.ox))
      ),
      JSON.stringify(Object.fromEntries(WIDTHS.map((w) => [w, measured[w].cmds])))
    )

    /* ── O：两个宽度的溢出断言 ── */
    for (const w of WIDTHS) {
      const m = measured[w]
      chk(
        `O${w}a`,
        `舞台根（${w} 宽）自身不横向溢出`,
        m.host.sw <= m.host.cw + 1,
        `scrollWidth=${m.host.sw} clientWidth=${m.host.cw} cls=${m.host.cls}`
      )
      chk(
        `O${w}b`,
        `验收页签一路容器与行在 ${w} 宽下都不横向溢出（${NO_OVERFLOW_BOXES.length} 个选择器逐个量）`,
        m.over.length === 0,
        m.over.length ? JSON.stringify(m.over).slice(0, 500) : 'scrollWidth ≤ clientWidth+1 全部成立'
      )
      chk(
        `O${w}c`,
        `验收行 / 证据 / 历史行的右缘不越出舞台右缘（${w} 宽）`,
        m.past.length === 0,
        m.past.length ? JSON.stringify(m.past).slice(0, 500) : `越界 0 项（量了 ${RIGHT_EDGE_BOXES.length} 个选择器）`
      )
      chk(
        `O${w}d`,
        `文档级无横向滚动（${w} 宽，视口 1340）`,
        m.doc.sw <= m.doc.cw + 1,
        `documentElement.scrollWidth=${m.doc.sw} clientWidth=${m.doc.cw}`
      )
    }

    await page.screenshot({ path: path.join(OUT, BREAK ? `break-${BREAK}.png` : 'normal.png'), fullPage: true })
  } catch (e) {
    fails.push(`运行中断：${(e && e.message) || e}`)
    console.log(`  FAIL 运行中断 :: ${(e && e.message) || e}`)
    if (pageErrors.length) console.log('  页面异常：\n    ' + pageErrors.join('\n    '))
    if (consoleErrors.length) console.log('  控制台错误：\n    ' + consoleErrors.join('\n    '))
  } finally {
    await browser.close()
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) {
    for (const f of fails) console.log('  · ' + f)
  }
  /* 反向模式下逐条核对「该红的 id 真变红了」：只看退出码分不清「断言验到了」与「锚点过期 / 别处先崩」。
     该红的都红了 → 退出码 0（反向验证通过），与 `.deva/qa/lib/updater-harness.cjs` 的 `finish()` 同一口径。 */
  if (BREAK) {
    const want = BREAK_WANT[BREAK]
    const missed = want.filter((id) => !fails.some((f) => f.startsWith(`${id} `)))
    for (const id of want) console.log(`  ${missed.includes(id) ? 'GREEN' : 'RED  '} ${id}（注入 ${BREAK} 后应当变红）`)
    console.log(missed.length ? `\n  反向失败：${missed.join(', ')} 没变色` : '\n  反向通过：该红的都红了')
    process.exit(missed.length > 0 ? 1 : 0)
  }
  if (fails.length) process.exit(1)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
