/*
 * 子卡「功能点」清单（#27 起，#29 换真值）的真渲染判据。
 *
 * 背景：#27 时功能点是从描述正文里的 `- [ ]` 解析出来的；#29 之后**真值换成独立字段
 * `card.features`**（`BoardFeaturePoint[]`，`shared/board-protocol.ts`），界面由
 * `BoardCardFeatures.tsx` 渲染（`.bd__fplist` / `.bd__fpitem` / `.bd__fptext` /
 * `.bd__stepcount`），挂在 `BoardCardDetail.tsx` 的阅读轨道（`renderOverview`）里。
 * 写回走 `onFeatureWrite(cardId, action)` 的**按 `id` 局部写**（`BoardFeatureWriteAction`），
 * 不按下标、也不整段重写描述（见 `shared/board-protocol.ts` 的注释）。
 *
 * ## 为什么不能只看进度数
 * 进度 `2/3` 只给 `{settled,total}`（`(done+dropped)/total`），取决于哪几条变了看不出来。
 * 「按 id 局部写」是协议硬要求：点第二条必须报第二条的 id，不能报第一条（按下标 / 按文本
 * indexOf 首次匹配都会指错）。本判据专门卡这一点。
 *
 * ## 判据
 *   F1  3 条 features → 3 行 `.bd__fpitem`
 *   F2  勾选态与状态一致（done 勾、todo / dropped 不勾；dropped 的框禁用）
 *   F3  标题进度 2/3（done + dropped 算了结）
 *   F4  两条同文本的 features 都渲染出两行
 *   F5  点第二条 → onFeatureWrite 收到 `{ action:'toggle', id: <第二条的 id> }`（按 id，不按下标）
 *   F6  不做乐观更新：父层没刷新前，界面勾选态不变（写成功由上层 reload 带快照回来）
 *   F7  空 features → 空态 `.cf-empty`、无清单行
 *   F8  空态不出现 `0/0`
 *   F9  父卡（归类）无「功能点」清单（`.bd__fplist` 0 个）
 *   F10 父卡仍是工作项列表（`.bd-catd__row` 有行）
 *
 * ## 反向（`--break`）——都在打包期 onLoad 注入，不动磁盘源码
 *   a（`--break` 或 `--break=a`）：`BoardCardFeatures.tsx` 的勾选写回改成按**数组下标 [0]** 的 id
 *      → F5 红（点第二条也报第一条的 id）。其余不动。
 *   b（`--break=b`）：`const empty = features.length === 0` → `true`（功能点区块短路成空态）
 *      → 所有读「行」的断言（F1 / F2 / F4 / F5 / F6）红（渲染不出行，点也点不到）；
 *      读「空态 / 父卡」的 F7–F10 与读标题计数的 F3 保持通过（计数仍由 features 算出）。
 *   两条反向都要求「该红的红了、不该红的没红」，逐条对 `BREAK_WANT` 核对，不是「有红就算」。
 *
 * 用法：node .deva/qa/check-board-feature-points.cjs [--break | --break=a | --break=b]
 * 产物：.deva/qa/dist/board-feature-points/{child,empty,parent}.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))
const { findChrome } = require(path.join(__dirname, '_render', 'browser-run.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-feature-points')
/* 反向分两路，各自单独打包一次（同时打会把功能点区块也短路掉，a 点不到复选框）：
   --break 或 --break=a → a：写回按数组下标 [0]，验 F5 变红
   --break=b           → b：功能点区块短路成空态，验 F1 / F4 / F5 变红 */
const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''
/* b 把功能点区块短路成空态：所有读「行」的断言（F1/F2/F4/F5/F6）必然一起红——那是同一个
   根因的下游，不是误伤。读「空态 / 父卡」的 F7–F10 与 header 的 F3 保持通过（计数仍在标题里）。 */
const BREAK_WANT = {
  a: ['F5'],
  b: ['F1', 'F2', 'F4', 'F5', 'F6']
}
if (BREAK && !BREAK_WANT[BREAK]) {
  console.log(`--break=${BREAK} 不认识（可选：a / b）`)
  process.exit(1)
}

const FEATURES = R('redesign/BoardCardFeatures.tsx')
const DETAIL = R('redesign/BoardCardDetail.tsx')

const CSS = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('redesign/board.css')]

/* 子卡（归类下的工作项）：真值在 `features` 数组，描述正文里没有清单行。
   done 勾、todo 不勾、dropped 不勾且框禁用；进度 (done+dropped)/total = 2/3。 */
const CHILD_3 = {
  id: 'bc_fp_child',
  seq: 11,
  title: '子卡：功能点演示',
  kind: 'req',
  cardType: 'item',
  column: 'clarified',
  draft: false,
  parentId: 'bc_fp_parent',
  createdAt: 1,
  updatedAt: 1,
  description: '普通描述，没有清单行。',
  features: [
    { id: 'fp_1', text: '第一条已完成', status: 'done' },
    { id: 'fp_2', text: '第二条待办', status: 'todo' },
    { id: 'fp_3', text: '第三条不做', status: 'dropped', dropReason: '不在本期' }
  ],
  comments: [],
  decisions: []
}
/* 两条**文本相同**、id 不同的功能点：按 id 写必须点到第二条的 id（按文本 indexOf / 按下标都会指错）。 */
const CHILD_DUP = {
  ...CHILD_3,
  id: 'bc_fp_dup',
  seq: 12,
  features: [
    { id: 'fp_dup_a', text: '重复项', status: 'todo' },
    { id: 'fp_dup_b', text: '重复项', status: 'todo' }
  ]
}
const CHILD_EMPTY = { ...CHILD_3, id: 'bc_fp_empty', seq: 13, description: '', features: [] }
/* 父卡：归类（显式 cardType: 'category'），带一个工作项。归类的页签里没有「功能点」。 */
const PARENT = {
  id: 'bc_fp_parent',
  seq: 10,
  title: '父卡：工作项列表',
  kind: 'req',
  cardType: 'category',
  column: 'clarify',
  draft: false,
  createdAt: 1,
  updatedAt: 1,
  description: '',
  comments: [],
  decisions: []
}
const KID = {
  id: 'bc_fp_child',
  seq: 11,
  title: '子卡：功能点演示',
  kind: 'req',
  cardType: 'item',
  column: 'clarified',
  draft: false,
  dragged: false,
  parentId: 'bc_fp_parent',
  createdAt: 1,
  updatedAt: 1,
  comments: [],
  childState: 'doing',
  creator: { id: 'user', name: '你' }
}

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardCardDetail } from ${JSON.stringify(DETAIL.split(path.sep).join('/'))}
import { ToastProvider } from ${JSON.stringify(R('components/ToastProvider').split(path.sep).join('/'))}

const CHILD_3 = ${JSON.stringify(CHILD_3)}
const CHILD_DUP = ${JSON.stringify(CHILD_DUP)}
const CHILD_EMPTY = ${JSON.stringify(CHILD_EMPTY)}
const PARENT = ${JSON.stringify(PARENT)}
const KID = ${JSON.stringify(KID)}
const noop = () => {}
const asyncNoop = async () => {}
window.__saved = []

function Detail({ card, kids, tab }) {
  return (
    <BoardCardDetail
      card={card}
      kids={kids}
      tab={tab}
      onTabChange={noop}
      onBack={noop}
      onAddComment={asyncNoop}
      onResolveComment={asyncNoop}
      onDeleteComment={asyncNoop}
      onSaveDetail={async (patch) => { window.__saved.push({ kind: 'detail', patch }) }}
      /* 功能点按 id 局部写：把收到的 (cardId, action) 原样存下来给断言读。写成功返回 true；
         组件不做乐观更新，界面刷新由上层 reload 负责（这里不重渲染）。 */
      onFeatureWrite={async (cardId, action) => { window.__saved.push({ kind: 'feature', cardId, action }); return true }}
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

function App() {
  return (
    <div className="bd__wrap" style={{ padding: 16, display: 'flex', gap: 24, flexWrap: 'wrap' }}>
      <div id="stage-three" style={{ width: 900 }}><Detail card={CHILD_3} kids={[]} tab="desc" /></div>
      <div id="stage-dup" style={{ width: 900 }}><Detail card={CHILD_DUP} kids={[]} tab="desc" /></div>
      <div id="stage-empty" style={{ width: 900 }}><Detail card={CHILD_EMPTY} kids={[]} tab="desc" /></div>
      <div id="stage-parent" style={{ width: 900 }}><Detail card={PARENT} kids={[KID]} tab="kids" /></div>
    </div>
  )
}
createRoot(document.getElementById('root')).render(<ToastProvider><App /></ToastProvider>)
`

/* ── 反向注入（onLoad 改的是被编译进去的那份源码，不动磁盘文件）── */

function patchBreakA(src) {
  const from = "onChange={() => void write({ action: 'toggle', id: f.id })}"
  const to = "onChange={() => void write({ action: 'toggle', id: features[0].id })}"
  if (src.split(from).length !== 2) throw new Error('BoardCardFeatures 的 toggle 写回锚点不唯一 / 不在了')
  return src.replace(from, to)
}

function patchBreakB(src) {
  const from = 'const empty = features.length === 0'
  if (src.split(from).length !== 2) throw new Error('BoardCardFeatures 的 empty 判定锚点不唯一 / 不在了')
  return src.replace(from, 'const empty = true')
}

async function build(which) {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-'))
  fs.writeFileSync(
    path.join(dir, 'path-shim.cjs'),
    [
      'const j=(...a)=>a.filter(Boolean).join("/").split("\\\\").join("/").replace(/\\/{2,}/g,"/")',
      'const path=j',
      'path.join=j',
      'path.resolve=j',
      'path.dirname=(p)=>j(p).split("/").slice(0,-1).join("/")',
      'path.sep="/"',
      'path.default=path',
      'module.exports=path'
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
    loader: { '.ts': 'ts', '.tsx': 'tsx' },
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
          if (which) {
            b.onLoad({ filter: /BoardCardFeatures\.tsx$/ }, (args) => {
              if (args.path !== FEATURES) return null
              const raw = fs.readFileSync(FEATURES, 'utf8')
              return { contents: which === 'a' ? patchBreakA(raw) : patchBreakB(raw), loader: 'tsx' }
            })
          }
        }
      }
    ]
  })
  const css = CSS.map((p) => `/* ==== ${path.basename(p)} ==== */\n` + fs.readFileSync(p, 'utf8')).join('\n')
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      '<script>window.deva = { platform: "win32" }</script>',
      '</head><body><div id="root"></div>',
      '<script src="./app.js"></script></body></html>'
    ].join('\n')
  )
  return dir
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build(BREAK)
  const url = 'file://' + path.join(dir, 'index.html').split(path.sep).join('/')
  /* 默认无头（见 lib/qa-browser.cjs）：只断言 DOM / 几何，无头下结论一致。 */
  const browser = await launchQaBrowser(puppeteer, { label: 'check-board-feature-points', executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] })
  let pass = 0
  const fails = []
  const chk = (id, c, label, d) => {
    if (c) {
      pass++
      console.log(`  PASS ${id} ${label}${d ? ` :: ${d}` : ''}`)
    } else {
      fails.push(`${id} ${label}`)
      console.log(`  FAIL ${id} ${label}${d ? ` :: ${d}` : ''}`)
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  try {
    const page = await browser.newPage()
    page.on('console', (m) => console.log('  [page]', m.type(), m.text()))
    page.on('pageerror', (e) => console.log('  [pageerror]', e.message))
    await page.setViewport({ width: 1000, height: 1400, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('.bd__fplist, .cf-empty')

    /* 只认「功能点」那一个区块（按小标题文案定位 `.bd__dsec`）：同一屏里还有别的 `.cf-empty` /
       `.bd__stepcount`（工作项区块），全局 querySelector 会认错块。 */
    const rows = (id) =>
      page.evaluate((sid) => {
        const host = document.getElementById(sid)
        const secs = [...host.querySelectorAll('.bd__dsec')]
        const sec = secs.find((s) => (s.querySelector('h2')?.textContent ?? '').trim().startsWith('功能点')) || null
        const items = sec ? [...sec.querySelectorAll('.bd__fplist .bd__fpitem')] : []
        return {
          hasSection: !!sec,
          count: items.length,
          checked: items.map((li) => li.querySelector('input.bd__fpbox')?.checked ?? null),
          disabled: items.map((li) => li.querySelector('input.bd__fpbox')?.disabled ?? null),
          texts: items.map((li) => li.querySelector('.bd__fptext')?.textContent ?? null),
          header: sec ? (sec.querySelector('.bd__stepcount')?.textContent ?? null) : null,
          hasEmpty: sec ? !!sec.querySelector('.cf-empty') : false,
          childRows: host.querySelectorAll('.bd-catd__row, .bd__kidlist > *').length,
          rawText: host.textContent || ''
        }
      }, id)

    const three = await rows('stage-three')
    const dup = await rows('stage-dup')
    const empty = await rows('stage-empty')
    const parent = await rows('stage-parent')

    console.log('\n--- 子卡 3 条功能点（done / todo / dropped）---')
    chk('F1', three.count === 3, '渲染 3 行功能点', `n=${three.count} texts=${JSON.stringify(three.texts)}`)
    chk(
      'F2',
      JSON.stringify(three.checked) === JSON.stringify([true, false, false]) &&
        JSON.stringify(three.disabled) === JSON.stringify([false, false, true]),
      '勾选态与状态一致（done 勾 / todo 不勾 / dropped 不勾且禁用）',
      `checked=${JSON.stringify(three.checked)} disabled=${JSON.stringify(three.disabled)}`
    )
    chk('F3', three.header === '2/3', '标题进度 2/3（done+dropped 算了结）', `header=${three.header}`)
    await page.screenshot({ path: path.join(OUT, 'child.png'), fullPage: true })

    console.log('\n--- 两条同文本：点第二条 → 按 id 写第二条 ---')
    chk('F4', dup.count === 2 && dup.texts[0] === dup.texts[1] && dup.texts[0] === '重复项', '两条功能点文本确实相同且都渲染', JSON.stringify(dup.texts))
    await page.evaluate(() => {
      window.__saved.length = 0
      const host = document.getElementById('stage-dup')
      const secs = [...host.querySelectorAll('.bd__dsec')]
      const sec = secs.find((s) => (s.querySelector('h2')?.textContent ?? '').trim().startsWith('功能点'))
      const box = sec ? sec.querySelectorAll('.bd__fplist input.bd__fpbox')[1] : null
      if (box) box.click()
    })
    await sleep(200)
    const saved = await page.evaluate(() => window.__saved.slice())
    const feat = saved.filter((x) => x.kind === 'feature').pop() || null
    chk(
      'F5',
      !!feat && feat.cardId === 'bc_fp_dup' && feat.action?.action === 'toggle' && feat.action?.id === 'fp_dup_b',
      '点第二条 → onFeatureWrite 收到按 id 的 toggle（第二条的 id，不是第一条 / 下标）',
      JSON.stringify(feat)
    )
    const dupAfter = await rows('stage-dup')
    chk(
      'F6',
      JSON.stringify(dupAfter.checked) === JSON.stringify([false, false]),
      '不做乐观更新：父层未刷新前界面勾选态不变（等上层带新快照回来）',
      JSON.stringify(dupAfter.checked)
    )

    console.log('\n--- 空 features ---')
    chk('F7', empty.count === 0 && empty.hasEmpty === true && empty.hasSection === true, '空 features → 空态、无清单行', `fplist=${empty.count} empty=${empty.hasEmpty} sec=${empty.hasSection}`)
    chk('F8', !/0\/0/.test(empty.rawText), '空态不出现 0/0', `header=${empty.header}`)
    await page.screenshot({ path: path.join(OUT, 'empty.png'), fullPage: true })

    console.log('\n--- 父卡（归类）---')
    chk('F9', parent.count === 0 && !parent.hasSection, '父卡无「功能点」区块 / 清单', `fplist=${parent.count} sec=${parent.hasSection}`)
    chk('F10', parent.childRows > 0, '父卡仍是工作项列表', `childRows=${parent.childRows}`)
    await page.screenshot({ path: path.join(OUT, 'parent.png'), fullPage: true })

    console.log(`\n结论${BREAK ? `[反向验证 --break=${BREAK}（期望红）]` : '[正常]'}：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK) {
      if (fails.length) process.exitCode = 1
      console.log('截图：' + ['child.png', 'empty.png', 'parent.png'].map((f) => path.join(OUT, f)).join('\n      '))
    } else {
      /* 反向模式逐条核对：该红的都红了，且**不该红的没红**（全红不算反向通过）。 */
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
