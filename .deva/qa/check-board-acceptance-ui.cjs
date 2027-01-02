#!/usr/bin/env node
/**
 * #235 判据（界面层）：验收标准只读区的 `{ id, text, verify?, retired? }` 新形态渲染。
 *
 * 覆盖两处：桌面 `BoardCardAcceptance.tsx`（红改外壳）与手机端 `CardOverview.tsx` 的
 * `AcceptanceSection`（390 宽）。真组件 + 真 CSS + 真 `acceptanceItems`（不桩 shared），
 * esbuild 打两份 bundle、无头 Chrome 打开本地 HTML 断言 DOM / 几何 / 计算样式。
 *
 * 断言（桌面，900 与 600 两档宽度）：
 *   A1 编号前缀 `AC-n` 逐条渲染（4 条），等宽小字（computed font-family 是 mono 那族）
 *   A2 `verify`：command 显示等宽命令文本（`.bd__accmd`），manual 显示「手动：note」小字
 *   A3 `retired`：li 带 `is-retired`、有 `.cf-badge`「已退役」、文字色 = `--fg-muted` 且比未退役的浅
 *   A4 老 `string[]` 按序补 `AC-1`、`AC-2`（`acceptanceItems` 归一，不另写一套）
 *   A5 全是空白文字的条目（归一后为空）与没有 `acceptance` 的卡：整块不渲染
 *   A6 900 宽：区块 / 条目 / 命令 / 长文字 / 页面均无横向溢出
 *   A7 600 宽：同上，且超长命令确实折行（高度 > 单行）
 *   A8 全程无 pageerror
 *   A9 「待复核」徽标（#235 复核）：`reviewedTextHash` 与当前文字对不上的条目才标，颜色走 `--warning`；
 *      已复核（哈希一致）的不标；退役条不标（门里先判 retired）；「已退役」与「待复核」不串
 *   A10 600 宽：待复核卡（长文字 + 徽标）仍无横向溢出
 * 断言（手机端，390 宽）：
 *   M1 编号 `AC-n` 逐条渲染（4 条），等宽小字
 *   M2 `verify`：command 等宽命令、manual「手动：note」
 *   M3 `retired`：`is-retired` + `.mx-chip.mx-acbadge`「已退役」+ 文字色 = `--fg-muted`
 *   M4 390 宽无横向溢出（document / 滚动区 / 清单 / 命令）
 *   M5 空白条目卡：不渲染验收标准区块
 *   M7 「待复核」徽标同 A9（只标对不上的条目、颜色走 `--warning`、退役条不标）
 *   M8 390 宽：待复核卡（长文字 + 徽标）仍无横向溢出
 *   （手机端与桌面端的 pageerror 由 A8 统一判，没有单独的 M6。）
 *
 * 反向注入（`--break=<名>`，打包期 onLoad 内存改源码，不动磁盘）：
 *   no-id         桌面不渲染编号 `.bd__acid` → A1 / A4 红
 *   no-retired    桌面不渲染「已退役」徽标 → A3 红
 *   no-review     桌面不渲染「待复核」徽标 → A9 红
 *   cmd-nowrap    桌面 `.bd__accmd` 回到 `pre` 不折行 → A6 / A7 红
 *   mx-no-retired 手机端不渲染「已退役」徽标 → M3 红
 *   mx-no-review  手机端不渲染「待复核」徽标 → M7 红
 *   mx-cmd-nowrap 手机端 `.mx-accmd` 不折行 → M4 红
 *
 * 用法：node .deva/qa/check-board-acceptance-ui.cjs [--break=<名>]
 * 产物：.deva/qa/dist/board-acceptance-ui/{desktop-900,desktop-600,mobile-390,mobile-390-review}.png
 * 退出码：0 通过（注入模式 = 该红的都红且无预期外的红）；1 失败 / 注入未变红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require(path.join(__dirname, '..', '..', 'node_modules', 'esbuild'))
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))
const { findChrome } = require(path.join(__dirname, '_render', 'browser-run.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const R = (p) => path.join(SRC, 'renderer', 'src', p)
const MP = (p) => path.join(SRC, 'mobile-plus', p)
const OUT = path.join(QA, 'dist', 'board-acceptance-ui')

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAK_ANCHOR = {
  'no-id': {
    file: 'redesign/BoardCardAcceptance.tsx',
    from: '<span className="bd__acid">{item.id}</span>',
    to: '<span className="bd__acid" hidden />'
  },
  'no-retired': {
    file: 'redesign/BoardCardAcceptance.tsx',
    from: "{item.retired && <span className=\"cf-badge\">{t('cf.board.acceptanceRetired')}</span>}",
    to: "{false && <span className=\"cf-badge\">{t('cf.board.acceptanceRetired')}</span>}"
  },
  'no-review': {
    file: 'redesign/BoardCardAcceptance.tsx',
    from: "{needsReview && <span className=\"cf-badge bd__acreview\">{t('cf.board.acceptanceNeedsReview')}</span>}",
    to: "{false && <span className=\"cf-badge bd__acreview\">{t('cf.board.acceptanceNeedsReview')}</span>}"
  },
  'cmd-nowrap': {
    file: 'redesign/board.css',
    from: '.bd__accmd {\n  min-width: 0;\n  padding: 0 6px;\n  border: 1px solid var(--border);\n  border-radius: var(--radius-sm);\n  background: var(--bg-inset);\n  font-family: var(--font-mono, monospace);\n  font-size: 12px;\n  line-height: 1.5;\n  color: var(--fg-muted);\n  /* 命令里的路径可能很长：折行而不是横向滚动条（与验收标准正文同一个「读全」口径）。 */\n  white-space: pre-wrap;\n  overflow-wrap: anywhere;\n}',
    to: '.bd__accmd {\n  min-width: 0;\n  padding: 0 6px;\n  border: 1px solid var(--border);\n  border-radius: var(--radius-sm);\n  background: var(--bg-inset);\n  font-family: var(--font-mono, monospace);\n  font-size: 12px;\n  line-height: 1.5;\n  color: var(--fg-muted);\n  white-space: pre;\n  overflow-wrap: normal;\n}'
  },
  'mx-no-retired': {
    file: 'features/board/CardOverview.tsx',
    from: "{item.retired && <span className=\"mx-chip mx-acbadge\">{t('boardAcceptanceRetired')}</span>}",
    to: "{false && <span className=\"mx-chip mx-acbadge\">{t('boardAcceptanceRetired')}</span>}"
  },
  'mx-no-review': {
    file: 'features/board/CardOverview.tsx',
    from: "{needsReview && <span className=\"mx-chip mx-acbadge mx-acreview\">{t('boardAcceptanceNeedsReview')}</span>}",
    to: "{false && <span className=\"mx-chip mx-acbadge mx-acreview\">{t('boardAcceptanceNeedsReview')}</span>}"
  },
  'mx-cmd-nowrap': {
    file: 'plus.css',
    from: '.mx .mx-accmd {\n  min-width: 0;\n  padding: 0 5px;\n  border: 1px solid var(--border);\n  border-radius: 6px;\n  background: var(--bg-inset);\n  font-family: var(--font-mono);\n  font-size: 12px;\n  line-height: 1.5;\n  color: var(--fg-muted);\n  white-space: pre-wrap;\n  overflow-wrap: anywhere;\n}',
    to: '.mx .mx-accmd {\n  min-width: 0;\n  padding: 0 5px;\n  border: 1px solid var(--border);\n  border-radius: 6px;\n  background: var(--bg-inset);\n  font-family: var(--font-mono);\n  font-size: 12px;\n  line-height: 1.5;\n  color: var(--fg-muted);\n  white-space: pre;\n  overflow-wrap: normal;\n}'
  }
}
const BREAK_WANT = {
  'no-id': ['A1', 'A4'],
  'no-retired': ['A3'],
  'no-review': ['A9'],
  'cmd-nowrap': ['A6', 'A7'],
  'mx-no-retired': ['M3'],
  'mx-no-review': ['M7'],
  'mx-cmd-nowrap': ['M4']
}
if (BREAK && !BREAK_WANT[BREAK]) {
  console.log(`--break=${BREAK} 不认识（可选：${Object.keys(BREAK_WANT).join(' / ')}）`)
  process.exit(1)
}

/* ── 夹具：真 `acceptanceItems` 会按新协议归一（老 string[] 补 AC-n、空文字剔除、verify 规整） ── */

const LONG_CMD =
  'npm run test:board -- advance --criterion=AC-1 --report=out/acceptance/very-long-report-name-without-any-spaces-0123456789abcdefghijklmnopqrstuvwxyz'
const LONG_TEXT =
  '把窗口拉到最窄时这条很长的验收标准仍然完整折行显示不出横向滚动条也不截断成省略号因为验收标准读不全等于没写再补一些字凑够六十字阈值'
const LONG_URL = 'https://example.com/downloads/2026/12/very-long-file-name-without-any-spaces-abcdef1234567890.tar.gz'
const MANUAL_NOTE = '把窗口拉到 600 宽看一眼排版是否正常'

const ACCEPTANCE = [
  { id: 'AC-1', text: '推进到实现中后卡片列跟着变', verify: [{ kind: 'command', command: LONG_CMD }] },
  { id: 'AC-2', text: '窄窗下内容完整可读', verify: [{ kind: 'manual', note: MANUAL_NOTE }] },
  { id: 'AC-3', text: '旧版验收项已退役但保留留痕', retired: true },
  { id: 'AC-4', text: LONG_TEXT + '：' + LONG_URL }
]

const cardBase = { seq: 1, title: '验收区样例', kind: 'req', cardType: 'item', column: 'clarified', draft: false, createdAt: 1, updatedAt: 1, comments: [], decisions: [] }
const FULL = { ...cardBase, id: 'card_full', acceptance: ACCEPTANCE }
const LEGACY = { ...cardBase, id: 'card_legacy', acceptance: ['老卡第一条', '老卡第二条'] }
const BLANK = { ...cardBase, id: 'card_blank', acceptance: [{ id: 'AC-1', text: '' }, { id: 'AC-2', text: '   ' }] }
const NONE = { ...cardBase, id: 'card_none' }

/* 文字哈希不在这里手抄算法：把 shared 的 `board-gates.ts` 打成一个 cjs 直接 require，用真实现
   （`criterionTextHash` 是复核判定的唯一算法，判据里再写一份 FNV-1a 就成第二份事实源）。 */
const HASH_MOD = path.join(os.tmpdir(), `deva-277-criterion-hash-${process.pid}.cjs`)
esbuild.buildSync({
  entryPoints: [path.join(SRC, 'shared', 'board-gates.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: HASH_MOD,
  logLevel: 'error'
})
const { criterionTextHash } = require(HASH_MOD)
fs.rmSync(HASH_MOD, { force: true })

/* 「待复核」夹具（#235 复核）：四条各验一件事——
   AC-1 `reviewedTextHash` 与当前文字对不上 → 标「待复核」；
   AC-2 哈希就是当前文字 → 已复核，不标；
   AC-3 退役 + 对不上 → 门里先判 retired，不标「待复核」；
   AC-4 超长文字 + 对不上 → 600 / 390 宽下徽标跟在长文字后不撑出横向溢出。
   不给它挂 `command` verify：命令折行另有 A7 / M4 在量，混进来会让 `cmd-nowrap` 注入多红一条。 */
const REVIEWED_TEXT = '这条已经复核过，文字没再改'
const REVIEW = {
  ...cardBase,
  id: 'card_review',
  acceptance: [
    { id: 'AC-1', text: '这条文字改过还没复核', reviewedTextHash: criterionTextHash('改之前的旧文字') },
    { id: 'AC-2', text: REVIEWED_TEXT, reviewedTextHash: criterionTextHash(REVIEWED_TEXT) },
    { id: 'AC-3', text: '已退役的条目不标待复核', retired: true, reviewedTextHash: criterionTextHash('退役前那一版文字') },
    { id: 'AC-4', text: LONG_TEXT + '：' + LONG_URL, reviewedTextHash: criterionTextHash('上一版的长文字') }
  ]
}

const DESKTOP_ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardCardAcceptance } from ${JSON.stringify(R('redesign/BoardCardAcceptance').split(path.sep).join('/'))}
const FULL = ${JSON.stringify(FULL)}
const LEGACY = ${JSON.stringify(LEGACY)}
const BLANK = ${JSON.stringify(BLANK)}
const NONE = ${JSON.stringify(NONE)}
const REVIEW = ${JSON.stringify(REVIEW)}
const stage = (w) => ({ width: w, padding: 16 })
function App() {
  return (
    <>
      <span id="probe-muted" style={{ color: 'var(--fg-muted)' }}>m</span>
      <span id="probe-fg" style={{ color: 'var(--fg)' }}>f</span>
      <span id="probe-warning" style={{ color: 'var(--warning)' }}>w</span>
      <div id="stage-900" style={stage(900)}><BoardCardAcceptance card={FULL} /></div>
      <div id="stage-600" style={stage(600)}><BoardCardAcceptance card={FULL} /></div>
      <div id="stage-legacy" style={stage(900)}><BoardCardAcceptance card={LEGACY} /></div>
      <div id="stage-blank" style={stage(900)}><BoardCardAcceptance card={BLANK} /></div>
      <div id="stage-none" style={stage(900)}><BoardCardAcceptance card={NONE} /></div>
      <div id="stage-review" style={stage(900)}><BoardCardAcceptance card={REVIEW} /></div>
      <div id="stage-review-600" style={stage(600)}><BoardCardAcceptance card={REVIEW} /></div>
    </>
  )
}
createRoot(document.getElementById('root')).render(<App />)
`

const MOBILE_ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { CardOverview } from ${JSON.stringify(MP('features/board/CardOverview').split(path.sep).join('/'))}
const FULL = ${JSON.stringify(FULL)}
const BLANK = ${JSON.stringify(BLANK)}
const REVIEW = ${JSON.stringify(REVIEW)}
const act = new Proxy({}, { get: () => async () => ({ ok: true }) })
const source = { board: {}, mainSid: 'main', mainTitle: '主对话', members: [] }
function App() {
  return (
    <>
      <span id="probe-muted" style={{ color: 'var(--fg-muted)' }}>m</span>
      <span id="probe-fg" style={{ color: 'var(--fg)' }}>f</span>
      <span id="probe-warning" style={{ color: 'var(--warning)' }}>w</span>
      <div id="stage-full"><CardOverview card={FULL} all={[FULL]} source={source} act={act} readOnly /></div>
      <div id="stage-blank"><CardOverview card={BLANK} all={[BLANK]} source={source} act={act} readOnly /></div>
      <div id="stage-review"><CardOverview card={REVIEW} all={[REVIEW]} source={source} act={act} readOnly /></div>
    </>
  )
}
createRoot(document.getElementById('root')).render(<App />)
`

const PATH_SHIM = [
  'const j=(...a)=>a.filter(Boolean).join("/").split("\\\\").join("/").replace(/\\/{2,}/g,"/")',
  'const path=j',
  'path.join=j',
  'path.resolve=j',
  'path.dirname=(p)=>j(p).split("/").slice(0,-1).join("/")',
  'path.sep="/"',
  'path.default=path',
  'module.exports=path'
].join('\n')

const DESKTOP_CSS = ['styles/tokens.css', 'styles/app.css', 'redesign/redesign.css', 'redesign/board.css'].map((p) => R(p))
const MOBILE_CSS = [path.join(SRC, 'mobile', 'mobile.css'), MP('plus.css')]

async function build() {
  await require(path.join(QA, '_render', 'render-tsx.cjs')).ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-277-ac-ui-'))
  fs.writeFileSync(path.join(dir, 'path-shim.cjs'), PATH_SHIM)
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')

  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      const a = BREAK_ANCHOR[BREAK]
      if (!BREAK || a.file.endsWith('.css')) return
      b.onLoad({ filter: /\.tsx$/ }, (args) => {
        const norm = args.path.replace(/\\/g, '/')
        if (!norm.endsWith('/' + a.file)) return null
        const src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        const hits = src.split(a.from).length - 1
        if (hits !== 1) throw new Error(`--break=${BREAK} 的锚点在 ${a.file} 命中 ${hits} 次（必须恰好 1 次）`)
        return { contents: src.replace(a.from, () => a.to), loader: 'tsx' }
      })
    }
  }
  /* CSS 不经过 esbuild（直接读文件内联进 HTML），所以 CSS 锚点在这里改。 */
  const cssText = (p) => {
    let s = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n')
    const a = BREAK_ANCHOR[BREAK]
    if (a && a.file.endsWith('.css') && p.replace(/\\/g, '/').endsWith('/' + a.file)) {
      const hits = s.split(a.from).length - 1
      if (hits !== 1) throw new Error(`--break=${BREAK} 的锚点在 ${a.file} 命中 ${hits} 次（必须恰好 1 次）`)
      s = s.replace(a.from, () => a.to)
    }
    return s
  }

  const shared = {
    bundle: true,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    logLevel: 'error',
    loader: { '.ts': 'ts', '.tsx': 'tsx' },
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    nodePaths: [path.join(REPO, 'node_modules')]
  }
  const stubs = {
    name: 'stubs',
    setup(b) {
      b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir, 'path-shim.cjs') }))
      b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: path.join(dir, 'i18n-zh-shim.cjs') }))
      b.onResolve({ filter: /i18n\/i18n$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
      b.onResolve({ filter: /components\/ToastProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
    }
  }

  fs.writeFileSync(path.join(dir, 'desktop.tsx'), DESKTOP_ENTRY)
  await esbuild.build({
    ...shared,
    entryPoints: [path.join(dir, 'desktop.tsx')],
    outfile: path.join(dir, 'desktop.js'),
    plugins: [stubs, breakPlugin]
  })
  fs.writeFileSync(
    path.join(dir, 'desktop.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">',
      `<style>${DESKTOP_CSS.map(cssText).join('\n')}</style>`,
      '<script>window.deva = { platform: "win32" }</script>',
      '</head><body><div id="root"></div><script src="./desktop.js"></script></body></html>'
    ].join('\n')
  )

  fs.writeFileSync(path.join(dir, 'mobile.tsx'), MOBILE_ENTRY)
  await esbuild.build({
    ...shared,
    entryPoints: [path.join(dir, 'mobile.tsx')],
    outfile: path.join(dir, 'mobile.js'),
    plugins: [breakPlugin]
  })
  fs.writeFileSync(
    path.join(dir, 'mobile.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width,initial-scale=1">',
      `<style>${MOBILE_CSS.map(cssText).join('\n')}</style>`,
      '</head><body><div class="mx"><div class="mx-scroll" id="root"></div></div><script src="./mobile.js"></script></body></html>'
    ].join('\n')
  )
  return dir
}

/* ── 断言工具 ── */

let pass = 0
const fails = []
const chk = (id, cond, label, detail) => {
  if (cond) {
    pass++
    console.log(`  PASS ${id} ${label}${detail ? ` :: ${detail}` : ''}`)
  } else {
    fails.push(`${id} ${label}`)
    console.log(`  FAIL ${id} ${label}${detail ? ` :: ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const fileUrl = (dir, name) => 'file:///' + path.join(dir, name).split(path.sep).join('/')

/* 页内取一份「验收区」快照：只读 DOM / 几何 / 计算样式，不碰组件内部状态。 */
const SNAP = `(sid, sel) => {
  const host = document.getElementById(sid)
  /* 卡概览里还有属性 / 描述 / 功能点等别的 .mx-sec：按小标题文案认「验收标准」那一块。 */
  const secs = [...host.querySelectorAll(sel.section)]
  const sec = secs.find((s) => ((s.querySelector('h2, h3')?.textContent || '').trim() === sel.label)) || null
  if (!sec) return { hasSection: false }
  const items = [...sec.querySelectorAll(sel.item)]
  const cs = (el) => (el ? getComputedStyle(el) : null)
  const rect = (el) => (el ? el.getBoundingClientRect() : null)
  const over = (el) => (el ? el.scrollWidth > el.clientWidth + 1 : false)
  /* 行内元素（code 等）的 scrollWidth / clientWidth 恒为 0，量不到溢出：拿它每个行盒（getClientRects）
     的最右缘跟清单容器的内容右缘比，超出多少 px 就是溢出多少。 */
  const list = sec.querySelector(sel.list)
  const overPx = (el) => {
    if (!el || !list) return 0
    const b = list.getBoundingClientRect()
    const right = b.left + list.clientLeft + list.clientWidth
    let max = 0
    for (const r of el.getClientRects()) max = Math.max(max, r.right)
    return Math.max(0, Math.round(max - right))
  }
  const texts = [...sec.querySelectorAll(sel.text)]
  const probe = (id) => cs(document.getElementById(id)).color
  const idEls = [...sec.querySelectorAll(sel.id)]
  const retired = items.filter((li) => li.classList.contains(sel.retiredClass))
  const cmds = [...sec.querySelectorAll(sel.cmd)]
  const notes = [...sec.querySelectorAll(sel.note)]
  return {
    hasSection: true,
    title: (sec.querySelector('h2, h3')?.textContent || '').trim(),
    count: items.length,
    ids: idEls.map((e) => (e.textContent || '').trim()),
    idHidden: idEls.map((e) => e.hasAttribute('hidden')),
    idFont: idEls[0] ? cs(idEls[0]).fontFamily : '',
    idSize: idEls[0] ? cs(idEls[0]).fontSize : '',
    texts: texts.map((e) => (e.textContent || '').trim()),
    textColor: texts.map((e) => cs(e).color),
    retiredCount: retired.length,
    retiredBadge: retired.length ? (retired[0].querySelector(sel.badge)?.textContent || '').trim() : null,
    /* 每条 li 下挂的徽标文案（已退役 / 待复核都在这族徽标里），按条目顺序。 */
    itemBadges: items.map((li) => [...li.querySelectorAll(sel.badge)].map((b) => (b.textContent || '').trim())),
    /* 「待复核」徽标的计算色（没渲染就空串）。 */
    reviewColor: (() => {
      const b = [...sec.querySelectorAll(sel.badge)].find((e) => (e.textContent || '').trim() === '待复核')
      return b ? cs(b).color : ''
    })(),
    cmdText: cmds.length ? (cmds[0].textContent || '').trim() : null,
    cmdFont: cmds[0] ? cs(cmds[0]).fontFamily : '',
    cmdOver: cmds.map(over),
    cmdOverPx: cmds.map(overPx),
    textOverPx: texts.map(overPx),
    cmdH: cmds[0] ? Math.round(rect(cmds[0]).height) : 0,
    cmdLh: cmds[0] ? Math.round(parseFloat(cs(cmds[0]).lineHeight) || 0) : 0,
    notes: notes.map((e) => (e.textContent || '').trim()),
    secOver: over(sec),
    itemOver: items.map(over),
    docOver: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
    docW: document.documentElement.scrollWidth,
    viewW: document.documentElement.clientWidth,
    muted: probe('probe-muted'),
    fg: probe('probe-fg'),
    warning: probe('probe-warning')
  }
}`

const DESKTOP_SEL = {
  label: '验收标准',
  section: '.bd__dsec',
  list: '.bd__closedlist',
  item: '.bd__closedlist > li',
  id: '.bd__acid',
  text: '.bd__actext',
  retiredClass: 'is-retired',
  badge: '.cf-badge',
  cmd: '.bd__accmd',
  note: '.bd__acnote'
}
const MOBILE_SEL = {
  label: '验收标准',
  section: '.mx-sec',
  list: '.mx-closedlist',
  item: '.mx-closedlist > li',
  id: '.mx-acid',
  text: '.mx-actext',
  retiredClass: 'is-retired',
  badge: '.mx-acbadge',
  cmd: '.mx-accmd',
  note: '.mx-acnote'
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  const browser = await launchQaBrowser(puppeteer, { label: 'check-board-acceptance-ui', executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] })
  const errs = []
  try {
    /* ── 桌面 ── */
    const page = await browser.newPage()
    page.on('pageerror', (e) => errs.push('desktop pageerror: ' + e.message))
    await page.setViewport({ width: 1000, height: 1200, deviceScaleFactor: 2 })
    await page.goto(fileUrl(dir, 'desktop.html'), { waitUntil: 'networkidle0' })
    await page.waitForSelector('#stage-900 .bd__dsec')
    const snapD = (sid) => page.evaluate(`(${SNAP})(${JSON.stringify(sid)}, ${JSON.stringify(DESKTOP_SEL)})`)
    const full = await snapD('stage-900')
    const narrow = await snapD('stage-600')
    const legacy = await snapD('stage-legacy')
    const blank = await snapD('stage-blank')
    const none = await snapD('stage-none')
    const rev = await snapD('stage-review')
    const revNarrow = await snapD('stage-review-600')

    console.log('\n--- 桌面 BoardCardAcceptance（900 宽）---')
    chk('A1', full.hasSection && full.count === 4 && JSON.stringify(full.ids) === JSON.stringify(['AC-1', 'AC-2', 'AC-3', 'AC-4']) && !full.idHidden.some(Boolean) && /mono|Cascadia|Consolas/i.test(full.idFont), '4 条编号 AC-1..AC-4，等宽小字', `ids=${JSON.stringify(full.ids)} font=${full.idFont} size=${full.idSize}`)
    chk(
      'A2',
      full.cmdText === LONG_CMD && /mono|Cascadia|Consolas/i.test(full.cmdFont) && full.notes.includes('手动：' + MANUAL_NOTE),
      'verify：command 等宽命令文本、manual 显示「手动：note」',
      `cmdLen=${(full.cmdText || '').length} cmdFont=${full.cmdFont} notes=${JSON.stringify(full.notes)}`
    )
    chk(
      'A3',
      full.retiredCount === 1 && full.retiredBadge === '已退役' && full.textColor[2] === full.muted && full.textColor[2] !== full.textColor[0],
      'retired 条：徽标「已退役」+ 文字色降到 --fg-muted',
      `retired=${full.retiredCount} badge=${full.retiredBadge} retiredColor=${full.textColor[2]} muted=${full.muted} normal=${full.textColor[0]}`
    )
    await page.screenshot({ path: path.join(OUT, 'desktop-900.png'), fullPage: true })
    const narrowEl = await page.$('#stage-600')
    await narrowEl.screenshot({ path: path.join(OUT, 'desktop-600.png'), animations: 'disabled' })

    console.log('\n--- 桌面老 string[] 与空条目 ---')
    chk('A4', legacy.hasSection && JSON.stringify(legacy.ids) === JSON.stringify(['AC-1', 'AC-2']) && JSON.stringify(legacy.texts) === JSON.stringify(['老卡第一条', '老卡第二条']), '老 string[] 按序补 AC-1 / AC-2', `ids=${JSON.stringify(legacy.ids)} texts=${JSON.stringify(legacy.texts)}`)
    chk('A5', !blank.hasSection && !none.hasSection, '全空白条目 / 无条目：整块不渲染', `blank=${blank.hasSection} none=${none.hasSection}`)

    console.log('\n--- 桌面「待复核」徽标（#235 复核）---')
    const hasReview = (b) => Array.isArray(b) && b.includes('待复核')
    chk(
      'A9',
      rev.hasSection &&
        rev.count === 4 &&
        hasReview(rev.itemBadges[0]) &&
        !rev.itemBadges[0].includes('已退役') &&
        rev.itemBadges[1].length === 0 &&
        !hasReview(rev.itemBadges[2]) &&
        hasReview(rev.itemBadges[3]) &&
        rev.reviewColor === rev.warning,
      '待复核：只标哈希对不上的条目（已复核 / 退役条不标），徽标色走 --warning',
      `badges=${JSON.stringify(rev.itemBadges)} color=${rev.reviewColor} warning=${rev.warning}`
    )
    /* A10 / M8 只量待复核卡自己的区块与条目，不量页面 / 滚动容器：那两处与 FULL 卡共用，
       `cmd-nowrap` 注入把 FULL 的命令撑开时会把它们带红，A10 / M8 就多红一条、不再是「单红」。 */
    chk(
      'A10',
      revNarrow.hasSection && !revNarrow.secOver && revNarrow.itemOver.every((x) => !x) && revNarrow.textOverPx.every((x) => x === 0),
      '600 宽：待复核卡（长文字 + 徽标）无横向溢出',
      `sec=${revNarrow.secOver} item=${JSON.stringify(revNarrow.itemOver)} textPx=${JSON.stringify(revNarrow.textOverPx)}`
    )

    console.log('\n--- 桌面宽度溢出（900 / 600）---')
    chk(
      'A6',
      !full.secOver && !full.docOver && full.cmdOver.every((x) => !x) && full.itemOver.every((x) => !x) && full.cmdOverPx.every((x) => x === 0) && full.textOverPx.every((x) => x === 0),
      '900 宽：区块 / 条目 / 命令 / 文字 / 页面均无横向溢出',
      `sec=${full.secOver} item=${JSON.stringify(full.itemOver)} cmd=${JSON.stringify(full.cmdOver)} cmdPx=${JSON.stringify(full.cmdOverPx)} textPx=${JSON.stringify(full.textOverPx)} doc=${full.docW}/${full.viewW}`
    )
    chk(
      'A7',
      !narrow.secOver && !narrow.docOver && narrow.cmdOver.every((x) => !x) && narrow.cmdOverPx.every((x) => x === 0) && narrow.textOverPx.every((x) => x === 0) && narrow.cmdH > narrow.cmdLh,
      '600 宽：无横向溢出，超长命令确实折行',
      `sec=${narrow.secOver} cmd=${JSON.stringify(narrow.cmdOver)} cmdPx=${JSON.stringify(narrow.cmdOverPx)} textPx=${JSON.stringify(narrow.textOverPx)} cmdH=${narrow.cmdH} lh=${narrow.cmdLh} doc=${narrow.docW}/${narrow.viewW}`
    )
    await page.close()

    /* ── 手机端（390 宽）── */
    const mpage = await browser.newPage()
    mpage.on('pageerror', (e) => errs.push('mobile pageerror: ' + e.message))
    await mpage.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
    await mpage.evaluateOnNewDocument(() => {
      try {
        Object.defineProperty(navigator, 'language', { get: () => 'zh-CN', configurable: true })
      } catch {
        /* ignore */
      }
    })
    await mpage.goto(fileUrl(dir, 'mobile.html'), { waitUntil: 'networkidle0' })
    await mpage.waitForSelector('#stage-full .mx-acid')
    const snapM = (sid) => mpage.evaluate(`(${SNAP})(${JSON.stringify(sid)}, ${JSON.stringify(MOBILE_SEL)})`)
    const mFull = await snapM('stage-full')
    const mBlank = await snapM('stage-blank')
    const mRev = await snapM('stage-review')
    const scrollOf = (sid) =>
      mpage.evaluate((id) => {
        const sc = document.querySelector('.mx-scroll')
        const list = document.querySelector('#' + id + ' .mx-closedlist')
        return {
          scrollOver: sc.scrollWidth > sc.clientWidth + 1,
          listOver: list ? list.scrollWidth > list.clientWidth + 1 : false,
          docW: document.documentElement.scrollWidth
        }
      }, sid)
    const scrollSnap = await scrollOf('stage-full')
    const scrollRev = await scrollOf('stage-review')
    /* 手机端截图取元素而不是 fullPage：isMobile 仿真下 fullPage 会把布局视口撑宽再按 390 截，
       截出来的图文字像被右侧裁掉（实测 element 截图里命令与长文字都是正常折行的）。 */
    await (await mpage.$('#stage-full')).screenshot({ path: path.join(OUT, 'mobile-390.png') })
    await (await mpage.$('#stage-review')).screenshot({ path: path.join(OUT, 'mobile-390-review.png') })

    console.log('\n--- 手机端 CardOverview（390 宽）---')
    chk('M1', mFull.hasSection && mFull.count === 4 && JSON.stringify(mFull.ids) === JSON.stringify(['AC-1', 'AC-2', 'AC-3', 'AC-4']) && /mono|Cascadia|Consolas/i.test(mFull.idFont), '4 条编号 AC-1..AC-4，等宽小字', `ids=${JSON.stringify(mFull.ids)} font=${mFull.idFont}`)
    chk('M2', mFull.cmdText === LONG_CMD && /mono|Cascadia|Consolas/i.test(mFull.cmdFont) && mFull.notes.includes('手动：' + MANUAL_NOTE), 'verify：command 等宽命令文本、manual 显示「手动：note」', `notes=${JSON.stringify(mFull.notes)}`)
    chk('M3', mFull.retiredCount === 1 && mFull.retiredBadge === '已退役' && mFull.textColor[2] === mFull.muted && mFull.textColor[2] !== mFull.textColor[0], 'retired 条：徽标「已退役」+ 文字色降到 --fg-muted', `badge=${mFull.retiredBadge} color=${mFull.textColor[2]} muted=${mFull.muted}`)
    chk(
      'M4',
      !mFull.secOver && !mFull.docOver && !scrollSnap.scrollOver && !scrollSnap.listOver && mFull.cmdOver.every((x) => !x) && mFull.itemOver.every((x) => !x) && mFull.cmdOverPx.every((x) => x === 0) && mFull.textOverPx.every((x) => x === 0) && scrollSnap.docW <= 390,
      '390 宽：页面 / 滚动区 / 清单 / 条目 / 命令 / 文字均无横向溢出',
      `sec=${mFull.secOver} scroll=${scrollSnap.scrollOver} list=${scrollSnap.listOver} cmd=${JSON.stringify(mFull.cmdOver)} cmdPx=${JSON.stringify(mFull.cmdOverPx)} textPx=${JSON.stringify(mFull.textOverPx)} doc=${scrollSnap.docW}`
    )
    chk('M5', !mBlank.hasSection, '全空白条目卡：不渲染验收标准区块', `hasSection=${mBlank.hasSection}`)
    console.log('\n--- 手机端「待复核」徽标（#235 复核）---')
    chk(
      'M7',
      mRev.hasSection &&
        mRev.count === 4 &&
        hasReview(mRev.itemBadges[0]) &&
        !mRev.itemBadges[0].includes('已退役') &&
        mRev.itemBadges[1].length === 0 &&
        !hasReview(mRev.itemBadges[2]) &&
        hasReview(mRev.itemBadges[3]) &&
        mRev.reviewColor === mRev.warning,
      '待复核：只标哈希对不上的条目（已复核 / 退役条不标），徽标色走 --warning',
      `badges=${JSON.stringify(mRev.itemBadges)} color=${mRev.reviewColor} warning=${mRev.warning}`
    )
    chk(
      'M8',
      mRev.hasSection &&
        !mRev.secOver &&
        !mRev.docOver &&
        !scrollRev.listOver &&
        mRev.itemOver.every((x) => !x) &&
        mRev.textOverPx.every((x) => x === 0) &&
        scrollRev.docW <= 390,
      '390 宽：待复核卡（长文字 + 徽标）无横向溢出',
      `sec=${mRev.secOver} list=${scrollRev.listOver} item=${JSON.stringify(mRev.itemOver)} textPx=${JSON.stringify(mRev.textOverPx)} doc=${scrollRev.docW}`
    )
    await mpage.close()

    console.log('\n--- 全程无 pageerror ---')
    chk('A8', errs.length === 0, '无 pageerror', errs.length ? errs.join(' | ') : 'none')

    console.log(`\n结论${BREAK ? `[反向验证 --break=${BREAK}（期望红）]` : '[正常]'}：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK) {
      if (fails.length) process.exitCode = 1
      console.log('截图：' + ['desktop-900.png', 'desktop-600.png', 'mobile-390.png', 'mobile-390-review.png'].map((f) => path.join(OUT, f)).join('\n      '))
    } else {
      const want = BREAK_WANT[BREAK]
      const redIds = fails.map((f) => f.split(' ')[0])
      const missed = want.filter((id) => !redIds.includes(id))
      const extra = redIds.filter((id) => !want.includes(id))
      for (const id of want) console.log(`  ${missed.includes(id) ? 'GREEN' : 'RED  '} ${id}（注入 ${BREAK} 后应当变红）`)
      for (const id of extra) console.log(`  EXTRA ${id}（不在预期清单里，不该红）`)
      if (missed.length) console.log(`  反向失败：${missed.join(', ')} 没变红`)
      if (extra.length) console.log(`  反向失败：${extra.join(', ')} 不该红却红了`)
      if (!missed.length && !extra.length) console.log('  反向通过：预期红的都红了，其余保持通过')
      process.exitCode = missed.length || extra.length ? 1 : 0
    }
  } finally {
    await browser.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
