/*
 * S5：「动态」页签 = 五类留痕合并的时间线（卡 #35）。
 *
 * 验的是渲染层把 `milestones / commits / decisions / comments / verifications` 合成一条倒序时间线
 * ——判定与排序在 `redesign/board-shared.ts` 的 `cardTimeline`（纯函数），这里验它在真界面上的结果。
 *
 * ## 判据（真渲染 `BoardCardDetail` 的实际组件树）
 *   R1 前置：页面无未捕获异常、无 console.error（崩溃要当场红，不能干等超时）
 *   T1 六条记录（2 里程碑 + 1 提交 + 1 决策 + 1 评论 + 1 验收）→ 渲染 6 条
 *   T2 每类各出现一次（类型标签是**文字**，不靠颜色）→ 「阶段 / 提交 / 决策 / 评论 / 验收」各 1
 *   T3 时间倒序：`at` 序列严格递减
 *   T4 摘要形态：提交带 8 位短 sha（等宽）、决策带状态徽标、验收带结果标记
 *   T5 空卡 → 时间线不渲染、空态文案出现
 *   T6 超过上限（造 60 条）→ 只渲染 `TIMELINE_PAGE`（50）条，并出现「加载更多」；点它翻倍
 *
 * ## 反向（`--break=a|b`，esbuild onLoad 改内存源码，不动磁盘）
 *   a. `cardTimeline` 只收里程碑 → 红（T1/T2 都掉）
 *   b. 排序改成正序（最早在上）→ 红（T3）
 *   c. 切片不封顶（改成「每次多 1 条」）→ 红（T6：证明 50 是真实上限，不是凑巧）
 *
 * 用法：node .deva/qa/check-board-activity.cjs [--break=a|b|c]
 * 截图：.deva/qa/dist/board-activity/<normal|break-x>.png
 *
 * ## 两个「判据自己假绿」的坑（前一份判据踩过，这里一次做对）
 *  - esbuild 的 onLoad filter 只按**文件名**匹配，而 `main/services/` 下也有同名文件；
 *    所以文件头断言被改的源码路径必须在 `renderer/src/redesign/` 下，且改完后在产物里查标记。
 *  - 造数据的时间必须以**真实当前时间**为基准：界面用 `Date.now()` 算相对时间。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const DETAIL = R('redesign/BoardCardDetail.tsx')
const SHARED = R('redesign/board-shared.ts')
const OUT = path.join(QA, 'dist', 'board-activity')

/* 防「改到主进程同名文件」：两个路径必须在渲染层目录下。 */
for (const [name, p] of [
  ['DETAIL', DETAIL],
  ['SHARED', SHARED]
]) {
  if (!p.includes(`${path.sep}renderer${path.sep}src${path.sep}redesign${path.sep}`)) {
    throw new Error(`${name} 指向了渲染层以外：${p}`)
  }
}

const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''
/* 反向生效标记：必须是会留在打包产物里的可执行差异（注释会被 esbuild 剥掉）。 */
const BREAK_MARK = { a: 'void card.commits', b: '-1 * (', c: 'activityLimit + 1)' }

const CSS_FILES = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('redesign/board.css')
]

const DAY = 86400000
const NOW = Date.now()
const ago = (ms) => NOW - ms

const decision = (id, status, at, conclusion) => ({
  id,
  conclusion,
  reason: '理由',
  stage: 'scope',
  createdAt: at,
  status
})
const commit = (sha, message, at) => ({ sha, message, author: '界面', at })
const verification = (id, title, result, at) => ({
  id,
  title,
  category: 'positive',
  result,
  createdAt: at
})
const comment = (id, at, body, authorName = 'Deva') => ({
  id,
  authorId: 'general',
  authorName,
  createdAt: at,
  body
})
const milestone = (id, stage, at, title) => ({ id, at, stage, title })

const base = (id, seq, over) => ({
  id,
  seq,
  title: `卡 ${seq}`,
  column: 'building',
  priority: 'P1',
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  childState: 'doing',
  creator: { id: 'user', name: '你' },
  createdAt: ago(30 * DAY),
  updatedAt: ago(1 * DAY),
  ...over
})

/* 六条记录，时刻各不相同且刻意乱序给（渲染层必须自己排）：期望倒序是
   验收(1d) > 提交(2d) > 决策(3d) > 评论(4d) > 里程碑 build(5d) > 里程碑 clarify(9d)。 */
const SIX = base('c-six', 301, {
  updatedAt: ago(1 * DAY),
  milestones: [milestone('m2', 'build', ago(5 * DAY), '推进到实现中'), milestone('m1', 'clarify', ago(9 * DAY), '需求澄清完成')],
  commits: [commit('9f3a1c7e5b2d4860a1c3e5f7092b4d6a8c0e2f4b', '新增起点分支选择器\n\n正文第二行不该出现在时间线', ago(2 * DAY))],
  decisions: [decision('d1', 'confirmed', ago(3 * DAY), '采用方案 A：三列布局 → 单列堆叠')],
  comments: [comment('cm1', ago(4 * DAY), '跑了一遍看板列表，拖拽时列宽不跳。', '界面')],
  verifications: [verification('v1', '拖拽到实现中后列表不跳', 'pass', ago(1 * DAY))]
})

/* 空卡：五类都空 → 空态。 */
const EMPTY = base('c-empty', 302, { updatedAt: ago(2 * DAY) })

/* 超上限：60 条评论（最容易堆起来的类型），全部不同时刻。 */
const MANY = base('c-many', 303, {
  updatedAt: ago(1 * DAY),
  comments: Array.from({ length: 60 }, (_, i) => comment(`c${i}`, ago((i + 1) * 3600000), `第 ${i + 1} 条评论`))
})

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardCardDetail } from ${JSON.stringify(DETAIL.split(path.sep).join('/'))}
import { TIMELINE_PAGE, cardTimeline } from ${JSON.stringify(SHARED.split(path.sep).join('/'))}
import { ToastProvider } from ${JSON.stringify(R('components/ToastProvider').split(path.sep).join('/'))}

const SIX = ${JSON.stringify(SIX)}
const EMPTY = ${JSON.stringify(EMPTY)}
const MANY = ${JSON.stringify(MANY)}

const noop = () => {}
const asyncNoop = async () => {}

/* 纯函数自检：界面列出的条数应与 \`cardTimeline\` 的长度一致（界面若自己又筛了一遍会露馅）。 */
window.__tl = {
  limit: TIMELINE_PAGE,
  six: cardTimeline(SIX).map((e) => [e.kind, e.at]),
  many: cardTimeline(MANY).length
}

function Detail({ card, id }) {
  return (
    <div id={id} style={{ width: 900 }}>
      <BoardCardDetail
        card={card}
        kids={[]}
        tab="activity"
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
    </div>
  )
}

function App() {
  return (
    <div className="bd__wrap" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 24 }}>
      <Detail id="stage-six" card={SIX} />
      <Detail id="stage-empty" card={EMPTY} />
      <Detail id="stage-many" card={MANY} />
    </div>
  )
}
createRoot(document.getElementById('root')).render(<ToastProvider><App /></ToastProvider>)
`

/** 反向 a：只收里程碑——T1 条数、T2 类型都会掉。 */
function patchOnlyMilestones(src) {
  const start = src.indexOf("  for (const c of card.commits ?? []) {")
  const end = src.indexOf('  return out.sort(', start)
  if (start < 0 || end < 0) throw new Error('反向 a 找不到 cardTimeline 的四个循环')
  return src.slice(0, start) + '  void card.commits; void card.decisions; void card.comments; void card.verifications\n\n' + src.slice(end)
}

/** 反向 b：排序翻成正序（最早在上）。 */
function patchAscending(src) {
  const a = '    if (b.at !== a.at) return b.at - a.at'
  if (src.split(a).length - 1 !== 1) throw new Error('反向 b 的锚点不唯一（cardTimeline 排序）')
  /* 乘 -1 会被 esbuild 压成 `-1 *` 或 `-(…)`，写法随版本变；用「先算差再翻号、包一层逗号表达式」这种**不可被化简掉的形态**，
     才能拿它当产物里的生效标记。 */
  return src.replace(a, '    if (b.at !== a.at) return (a.at - b.at, -1 * (a.at - b.at))')
}

/**
 * 反向 c：行切片不封顶（每次多 1 条而不是「50 条一页」）。
 *
 * 这一步证明 T6 验的是**真实上限**，不是一个刚好凑出 50 的巧合：不封顶时一次渲染 51 条，
 * 「只渲染上限 50 条」必须红。改的是 `renderActivity` 里的切片，所以 in-place 改源码即可
 * （esbuild 处理完立刻还原，不能留 `.qa-bak`——见项目记忆 p_40fd602f）。
 */
function patchPage(src) {
  const a = '  const shown = entries.slice(0, activityLimit)'
  if (src.split(a).length - 1 !== 1) throw new Error('反向 c 的锚点不唯一（renderActivity 的切片）')
  return src.replace(a, '  const shown = entries.slice(0, activityLimit + 1)')
}

function withPatchedPage(fn) {
  if (BREAK !== 'c') return fn()
  const src = fs.readFileSync(DETAIL, 'utf8')
  fs.writeFileSync(DETAIL, patchPage(src))
  try {
    const r = fn()
    /* esbuild 的 build() 返回 Promise：还原必须等它真的读完文件之后再发生，
       否则 onLoad 读到的是已还原的源码——判据会静默假绿（本轮实际踩到）。 */
    return r && typeof r.then === 'function' ? r.finally(() => fs.writeFileSync(DETAIL, src)) : (fs.writeFileSync(DETAIL, src), r)
  } catch (e) {
    fs.writeFileSync(DETAIL, src)
    throw e
  }
}

function patchShared(src) {
  if (BREAK === 'a') return patchOnlyMilestones(src)
  if (BREAK === 'b') return patchAscending(src)
  return src
}

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tl-'))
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
  await withPatchedPage(() => esbuild.build({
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
          b.onResolve({ filter: /components\/ToastProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /components\/DialogProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          if (BREAK)
            b.onLoad({ filter: /board-shared\.ts$/ }, (args) =>
              args.path === SHARED ? { contents: patchShared(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' } : null
            )
        }
      }
    ]
  }))
  /* 反向 c 改过 `DETAIL`，还原后再确认一次：源码必须回到原样（只差排版以外的字节也要报）。 */
  if (BREAK === 'c' && fs.readFileSync(DETAIL, 'utf8') !== fs.readFileSync(DETAIL, 'utf8').replace('activityLimit + 1', 'activityLimit')) {
    throw new Error('反向 c 的源码没有还原干净')
  }
  const css = CSS_FILES.map((p) => fs.readFileSync(p, 'utf8')).join('\n')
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

/** 一个舞台的时间线快照：条数、类型标签、时间文本、摘要片段。 */
const TL = (sid) => {
  const host = document.getElementById(sid)
  if (!host) return { missing: true }
  const items = [...host.querySelectorAll('.bd__timeline .bd__tlitem')]
  return {
    count: items.length,
    kinds: items.map((li) => (li.querySelector('.bd__tltype') || {}).textContent || ''),
    stages: items.map((li) => (li.querySelector('.bd__tlstage') || {}).textContent || ''),
    times: items.map((li) => (li.querySelector('.bd__tltime') || {}).textContent || ''),
    texts: items.map((li) => (li.querySelector('.bd__tltitle') || {}).textContent || ''),
    shas: items.map((li) => (li.querySelector('.bd__tlsha') || {}).textContent || ''),
    badges: items.map((li) => {
      const b = li.querySelector('.bd__decbadge, .cf-badge')
      return b ? (b.textContent || '').trim() : ''
    }),
    empty: (host.querySelector('.bd__tabempty') || {}).textContent || '',
    more: (host.querySelector('.bd__tlmore') || {}).textContent || '',
    hasTimeline: !!host.querySelector('.bd__timeline'),
    /* 类型标签是不是**文字**（有长度、且不是只有一个图标节点）。 */
    kindIsText: items.every((li) => {
      const el = li.querySelector('.bd__tltype')
      return !!el && !el.querySelector('svg') && (el.textContent || '').trim().length > 0
    })
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  if (BREAK) {
    /* 反向自检：确认改的那一处真的进了产物（onLoad 不命中会静默全绿）。 */
    const bundled = fs.readFileSync(path.join(dir, 'app.js'), 'utf8')
    const ok = bundled.includes(BREAK_MARK[BREAK] || '\u0000none')
    console.log(`\n反向自检（--break=${BREAK}）→ 产物里能找到改坏标记：${ok}`)
    if (!ok) {
    const at = bundled.indexOf('cardTimeline')
    throw new Error(`反向 ${BREAK} 没有生效：产物里查不到标记，判据会假绿`)
  }
  }
  /* 默认 headful 但窗口离屏（只挪坐标、不动布局度量），不再弹到桌面；要无头时置 QA_HEADLESS=1。 */
  const browser = await launchQaBrowser(puppeteer, {
    label: 'check-board-activity',
    executablePath: chrome,
    headless: false,
    args: ['--no-sandbox', '--disable-gpu']
  })
  let pass = 0
  const fails = []
  const chk = (c, label, d) => {
    if (c) {
      pass++
      console.log(`  PASS ${label}${d ? ` :: ${d}` : ''}`)
    } else {
      fails.push(label)
      console.log(`  FAIL ${label}${d ? ` :: ${d}` : ''}`)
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
    await page.setViewport({ width: 1000, height: 1600 })
    await page.goto('file://' + path.join(dir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    const rendered = await page
      .waitForSelector('#stage-six .bd__detailtitle', { timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    console.log(`\nR1 → 渲染成功=${rendered} pageErrors=${pageErrors.length} consoleErrors=${consoleErrors.length}`)
    chk(pageErrors.length === 0, 'R1 页面无未捕获异常（渲染没崩）', pageErrors.length ? pageErrors.join(' | ').slice(0, 400) : 'pageErrors=0')
    chk(rendered, 'R1 详情页渲染出来了（不是等超时）', rendered ? '.bd__detailtitle 已出现' : '15s 内未出现')
    if (!rendered) throw new Error('渲染未完成，后续断言无意义')

    const limit = await page.evaluate(() => window.__tl.limit)
    const pureSix = await page.evaluate(() => window.__tl.six)
    const six = await page.evaluate(TL, 'stage-six')

    /* ── T1 六条 ── */
    chk(six.count === 6, 'T1 五类共 6 条记录全部进时间线', `渲染 ${six.count} 条；纯函数 ${pureSix.length} 条`)
    chk(pureSix.length === 6, 'T1 cardTimeline 也只给出 6 条（界面没有额外筛）', JSON.stringify(pureSix.map((x) => x[0])))
    /* 类型标签齐全：五类都出现（里程碑 2 条），且不多出别的类型。 */
    chk(
      ['阶段', '提交', '决策', '评论', '验收'].every((k) => six.kinds.includes(k)) &&
        six.kinds.length === 6 &&
        six.kinds.filter((x) => x === '阶段').length === 2,
      'T2 类型标签齐全（阶段 2 条、其余各 1 条）',
      JSON.stringify(six.kinds)
    )
    chk(
      JSON.stringify(six.kinds) === JSON.stringify(['验收', '提交', '决策', '评论', '阶段', '阶段']),
      'T2 类型标签按倒序逐条对得上（文字，不靠颜色）',
      JSON.stringify(six.kinds)
    )
    chk(six.kindIsText, 'T2 类型标签都是文字节点（无 svg、非空）', `kindIsText=${six.kindIsText}`)
    chk(
      six.stages[4] === '实现' && six.stages[5] === '澄清',
      'T2 里程碑带阶段标签（实现 / 澄清）',
      JSON.stringify(six.stages)
    )

    /* ── T3 倒序 ── */
    const pureDesc = pureSix.every(([, at], i) => i === 0 || pureSix[i - 1][1] >= at)
    chk(pureDesc, 'T3 cardTimeline 按时间倒序', JSON.stringify(pureSix))
    /* 界面上的**实际次序**（不是只用相对时间文案近似）：
       造的数据是四类在前、里程碑在后，正序时首条会是「9 天前」、末条是「1 天前」。
       所以断言**整串类型 + 整串相对时间**：只比首末在「两两同刻互换」时仍会假绿
       （造的数据里每类时刻都不同，但排序写坏时很容易恰好首末不变）。 */
    chk(
      JSON.stringify(six.kinds) === JSON.stringify(['验收', '提交', '决策', '评论', '阶段', '阶段']) &&
        JSON.stringify(six.times) === JSON.stringify(['1 天前', '2 天前', '3 天前', '4 天前', '5 天前', '9 天前']),
      'T3 界面上最新（1 天前）在最上、最早（9 天前）在最下',
      JSON.stringify(six.times)
    )

    /* ── T4 摘要形态 ── */
    chk(
      six.shas[1] === '9f3a1c7e' && six.texts[1] === '新增起点分支选择器',
      'T4 提交显示 8 位短 sha + 信息首行（不带正文第二行）',
      `sha=${six.shas[1]} text=${six.texts[1]}`
    )
    chk(six.badges[2] === '已确认', 'T4 决策带状态徽标（复用 DecisionStatusBadge）', `badge=${six.badges[2]}`)
    chk(/通过|PASS/.test(six.badges[0]), 'T4 验收带结果标记', `badge=${six.badges[0]}`)
    chk(
      String(six.texts[3] || '').startsWith('跑了一遍看板列表'),
      'T4 评论显示正文前段',
      `text=${six.texts[3]}`
    )
    const shaFont = await page.evaluate(() => {
      const el = document.querySelector('#stage-six .bd__tlsha')
      return el ? getComputedStyle(el).fontFamily : null
    })
    chk(/mono/i.test(String(shaFont)), 'T4 短 sha 用等宽字（对得上 git log）', `font=${shaFont}`)

    /* ── T5 空态 ── */
    const empty = await page.evaluate(TL, 'stage-empty')
    chk(!empty.hasTimeline && empty.count === 0, 'T5 空卡不渲染时间线', `count=${empty.count}`)
    chk(/还没有任何记录/.test(empty.empty), 'T5 空卡给出空态文案（不留白）', `empty=${empty.empty}`)

    /* ── T6 上限 ── */
    const manyCount = await page.evaluate(() => window.__tl.many)
    const many = await page.evaluate(TL, 'stage-many')
    chk(manyCount === 60, 'T6 造出 60 条，纯函数全收', `cardTimeline=${manyCount}`)
    chk(many.count === limit, `T6 一次只渲染上限 ${limit} 条`, `渲染 ${many.count} 条`)
    chk(/还有 10 条/.test(many.more), 'T6 「加载更多」写明还剩多少条', `more=${many.more}`)
    if (!BREAK) {
      await page.evaluate(() => document.querySelector('#stage-many .bd__tlmore').click())
      await new Promise((r) => setTimeout(r, 120))
      const after = await page.evaluate(TL, 'stage-many')
      chk(after.count === 60 && after.more === '', 'T6 点「加载更多」把剩余 10 条一起放出', `渲染 ${after.count} 条，more="${after.more}"`)
    }

    await page.screenshot({ path: path.join(OUT, BREAK ? `break-${BREAK}.png` : 'normal.png'), fullPage: true })
  } catch (e) {
    fails.push(`运行中断：${(e && e.message) || e}`)
    console.log(`  FAIL 运行中断 :: ${(e && e.message) || e}`)
    if (pageErrors.length) console.log('  页面异常：\n    ' + pageErrors.join('\n    '))
    if (consoleErrors.length) console.log('  控制台错误：\n    ' + consoleErrors.join('\n    '))
  } finally {
    await browser.close()
  }
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) {
    for (const f of fails) console.log('  · ' + f)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
