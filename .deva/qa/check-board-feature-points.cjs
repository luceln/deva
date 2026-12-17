/*
 * 子卡「功能点」清单（#27）的真渲染判据。
 *
 * 背景：子卡按协议不可能有子卡（`board-protocol.ts:750`），原来的「子项」页签对子卡是死区。
 * 现在子卡那一页改成把描述正文里的 `- [ ]` 清单渲染成可勾选「功能点」，勾选写回正文那一行。
 *
 * ## 为什么不能只看 `taskProgress`
 * `taskProgress` 只给 `{done,total}`，拿不到「第几行」。写回必须按**行号**定位，
 * 否则两条同文本任务会认错行（按文本 indexOf 首次匹配永远改第一条）。本判据专门卡这一点：
 * 点**第二条**重复项，断言只第二行变、第一行不变。
 *
 * ## 判据
 *   1. 3 条清单 → 3 行，勾选态与正文一致（2 勾 1 未勾），标题显示 2/3
 *   2. 两条同文本：点第二条 → 只第二行 `[x]`，第一行不变
 *   3. 空描述 → 空态，不出现 `0/0`
 *   4. 父卡 → 无「功能点」清单（`.bd__fplist` 0 个），仍是子卡列表
 *
 * ## 反向（`--break`）
 *   A. 把写回改成按文本 indexOf 首次匹配（onLoad 注入 buggy 版 `board-shared.ts`）→ 判据 2 红
 *   B. 把子卡分支短路（`if (isChildCard)` → `if (false)`，回落到子卡列表渲染）→ 判据 1 红
 *   两条反向都靠 esbuild onLoad 在打包期注入，改的是「被编译进去的那份源码」，不是断言本身。
 *
 * 用法：node .deva/qa/check-board-feature-points.cjs [--break]
 * 产物：.deva/qa/dist/board-feature-points/{child,empty,parent}.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-feature-points')
/* 反向分两路，各自单独打包一次（同时打会把子卡分支也短路掉，A 点不到复选框）：
   --break 或 --break=a → A：按文本 indexOf 写回，验判据 2 变红
   --break=b           → B：子卡回落子卡列表，验判据 1 变红 */
const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''

const SHARED = R('redesign/board-shared.ts')
const DETAIL = R('redesign/BoardCardDetail.tsx')

const CSS = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('redesign/board.css')]

/* 子卡：parentId 非空。描述正文含清单。 */
const CHILD_3 = {
  id: 'bc_fp_child',
  seq: 11,
  title: '子卡：功能点演示',
  kind: 'req',
  column: 'clarified',
  draft: false,
  parentId: 'bc_fp_parent',
  createdAt: 1,
  updatedAt: 1,
  description: '- [x] 第一条已完成\n- [ ] 第二条待办\n- [x] 第三条已完成',
  comments: [],
  decisions: []
}
const CHILD_DUP = { ...CHILD_3, id: 'bc_fp_dup', seq: 12, description: '- [ ] 重复项\n- [ ] 重复项' }
const CHILD_EMPTY = { ...CHILD_3, id: 'bc_fp_empty', seq: 13, description: '' }
const PARENT = {
  id: 'bc_fp_parent',
  seq: 10,
  title: '父卡：子卡列表',
  kind: 'req',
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
      onSaveDetail={async (patch) => { window.__saved.push(patch) }}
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
      <div id="stage-three" style={{ width: 900 }}><Detail card={CHILD_3} kids={[]} tab="kids" /></div>
      <div id="stage-dup" style={{ width: 900 }}><Detail card={CHILD_DUP} kids={[]} tab="kids" /></div>
      <div id="stage-empty" style={{ width: 900 }}><Detail card={CHILD_EMPTY} kids={[]} tab="kids" /></div>
      <div id="stage-parent" style={{ width: 900 }}><Detail card={PARENT} kids={[KID]} tab="kids" /></div>
    </div>
  )
}
createRoot(document.getElementById('root')).render(<ToastProvider><App /></ToastProvider>)
`

function patchSharedBuggy(src) {
  /* 把 toggleTaskItem 换成「按文本 indexOf 首次匹配」的错版，用于反向验证判据 2。 */
  const start = src.indexOf('export function toggleTaskItem')
  if (start < 0) throw new Error('找不到 toggleTaskItem（board-shared.ts 结构变了？）')
  const end = src.indexOf('\n}\n', start)
  if (end < 0) throw new Error('找不到 toggleTaskItem 结尾')
  const buggy = [
    'export function toggleTaskItem(md: string, index: number): string {',
    '  const items = taskItems(md)',
    '  const target = items[index]',
    '  if (!target) return md',
    '  const lines = md.split("\\n")',
    '  const at = lines.findIndex((l) => l.includes(target.text))',
    '  if (at < 0) return md',
    '  lines[at] = lines[at].replace(/^([ \\t]*[-*+][ \\t]+\\[)([ xX])(\\])/, (_m, h, mk, t) => h + (mk === " " ? "x" : " ") + t)',
    '  return lines.join("\\n")'
  ].join('\n')
  return src.slice(0, start) + buggy + src.slice(end)
}

function patchDetailToKids(src) {
  const a = '    if (isChildCard) {'
  if (src.split(a).length - 1 !== 1) throw new Error('BoardCardDetail 里 isChildCard 分支不唯一，反向替换有歧义')
  return src.replace(a, '    if (false) {')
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
          /* 反向：把被编译进去的那份源码换掉（onLoad，不改磁盘文件）。按 which 只打一路。 */
          if (which === 'a') {
            b.onLoad({ filter: /board-shared\.ts$/ }, (args) =>
              args.path === SHARED ? { contents: patchSharedBuggy(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' } : null
            )
          }
          if (which === 'b') {
            b.onLoad({ filter: /BoardCardDetail\.tsx$/ }, (args) =>
              args.path === DETAIL ? { contents: patchDetailToKids(fs.readFileSync(DETAIL, 'utf8')), loader: 'tsx' } : null
            )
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

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build(BREAK)
  const url = 'file://' + path.join(dir, 'index.html').split(path.sep).join('/')
  /* 默认 headful 但窗口离屏（只挪坐标、不动布局度量），不再弹到桌面；要无头时置 QA_HEADLESS=1。 */
  const browser = await launchQaBrowser(puppeteer, { label: 'check-board-feature-points', executablePath: chrome, headless: false, args: ['--no-sandbox', '--disable-gpu'] })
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
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  try {
    const page = await browser.newPage()
    page.on('console', (m) => console.log('  [page]', m.type(), m.text()))
    page.on('pageerror', (e) => console.log('  [pageerror]', e.message))
    await page.setViewport({ width: 1000, height: 1400, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('.bd__fplist, .cf-empty')

    const rows = (id) =>
      page.evaluate((sid) => {
        const host = document.getElementById(sid)
        const items = [...host.querySelectorAll('.bd__fplist .bd__fpitem')]
        return {
          count: items.length,
          checked: items.map((li) => li.querySelector('input').checked),
          texts: items.map((li) => li.querySelector('.bd__fptext').textContent),
          header: host.querySelector('.bd__stepcount')?.textContent ?? null,
          hasEmpty: !!host.querySelector('.cf-empty'),
          childRows: host.querySelectorAll('.bd__kidlist .bd__kidrow, .bd__kidlist > *').length,
          rawText: host.textContent || ''
        }
      }, id)

    const three = await rows('stage-three')
    const dup = await rows('stage-dup')
    const empty = await rows('stage-empty')
    const parent = await rows('stage-parent')

    if (BREAK === 'a') {
      console.log('\n--- 反向 A（按文本 indexOf 写回）---')
      await page.evaluate(() => {
        document.getElementById('stage-dup').querySelectorAll('.bd__fplist input')[1].click()
      })
      await sleep(200)
      const savedA = await page.evaluate(() => window.__saved[window.__saved.length - 1]?.description ?? '')
      const linesA = savedA.split('\n')
      chk(
        linesA[0] !== '- [ ] 重复项',
        '判据 2 能红：按文本首次匹配时，点第二条会改到第一条',
        `line0=${JSON.stringify(linesA[0])} line1=${JSON.stringify(linesA[1])}`
      )
    } else if (BREAK === 'b') {
      console.log('\n--- 反向 B（子卡回落子卡列表）---')
      chk(three.count !== 3, '判据 1 能红：子卡回落到子卡列表渲染，渲染不出 3 行功能点', `fplist=${three.count}`)
    } else {
      console.log('\n--- 子卡 3 条清单 ---')
      chk(three.count === 3, '渲染 3 行清单', `n=${three.count} texts=${JSON.stringify(three.texts)}`)
      chk(
        JSON.stringify(three.checked) === JSON.stringify([true, false, true]),
        '勾选态与正文一致（[x]→勾、[ ]→未勾）',
        JSON.stringify(three.checked)
      )
      chk(three.header === '2/3', '标题进度 2/3', `header=${three.header}`)
      await page.screenshot({ path: path.join(OUT, 'child.png'), fullPage: true })

      console.log('\n--- 两条同文本 ---')
      chk(dup.count === 2 && dup.texts[0] === dup.texts[1], '两条清单文本确实相同', JSON.stringify(dup.texts))
      await page.evaluate(() => {
        document.getElementById('stage-dup').querySelectorAll('.bd__fplist input')[1].click()
      })
      await sleep(200)
      const savedDup = await page.evaluate(() => window.__saved[window.__saved.length - 1]?.description ?? '')
      const dl = savedDup.split('\n')
      chk(
        dl[0] === '- [ ] 重复项' && dl[1] === '- [x] 重复项',
        '点第二条重复项 → 只第二行变 [x]，第一行仍 [ ]',
        `line0=${JSON.stringify(dl[0])} line1=${JSON.stringify(dl[1])}`
      )
      /* 勾选后组件内勾选态也应更新为 [false,true] */
      const dupAfter = await rows('stage-dup')
      chk(JSON.stringify(dupAfter.checked) === JSON.stringify([false, true]), 'UI 勾选态同步（第二行变勾）', JSON.stringify(dupAfter.checked))

      console.log('\n--- 空描述 ---')
      chk(empty.count === 0 && empty.hasEmpty === true, '空描述 → 空态、无清单行', `fplist=${empty.count} empty=${empty.hasEmpty}`)
      chk(!/0\/0/.test(empty.rawText), '空态不出现 0/0', '')
      await page.screenshot({ path: path.join(OUT, 'empty.png'), fullPage: true })

      console.log('\n--- 父卡 ---')
      chk(parent.count === 0, '父卡无「功能点」清单', `fplist=${parent.count}`)
      chk(parent.childRows > 0, '父卡仍是子卡列表', `childRows=${parent.childRows}`)
      await page.screenshot({ path: path.join(OUT, 'parent.png'), fullPage: true })
    }

    console.log(`\n结论${BREAK ? '[反向验证（期望红）]' : '[正常]'}：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK) console.log('截图：' + ['child.png', 'empty.png', 'parent.png'].map((f) => path.join(OUT, f)).join('\n      '))
    if (fails.length) process.exitCode = 1
  } finally {
    await browser.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
