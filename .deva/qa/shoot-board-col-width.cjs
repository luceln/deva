/*
 * 看板列宽取证：有纵向滚动条的列与无滚动条的列，卡面宽度必须相等。
 *
 * ## 为什么需要它
 * 缺陷是「滚动条只在需要时占宽」：一列卡多出滚动条后可用宽度少 8px，同列宽下卡面窄一截，
 * 两列外框一样宽、里面卡片不一样宽（用户截图）。typecheck / jscpd 都不会报；
 * 肉眼看两张截图也未必对齐，所以量 `getBoundingClientRect().width`。
 *
 * **它只验「相等」，不复现「差 8px」**：headless 的滚动条是覆盖式的（不占宽），把
 * `scrollbar-gutter` 打回 `auto` 也量不出差异。旧观感的真实量值来自跑着的预览里当场量的
 * 135px（有滚动条）vs 143px（无滚动条）；本脚本守的是「改完之后两列必须一样宽」。
 *
 * 用法：node .deva/qa/shoot-board-col-width.cjs
 * 产物：.deva/qa/dist/board-col-width/after.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-col-width')

const CSS = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('redesign/board.css')]

const card = (i) => ({
  id: 'c' + i,
  seq: 100 + i,
  title: '第 ' + i + ' 张卡，用来把这一列撑到出现纵向滚动条',
  kind: 'req',
  column: 'clarify',
  draft: false,
  creator: { id: 'ai', name: 'AI' },
  comments: [],
  decisions: [],
  updatedAt: Date.now(),
  createdAt: Date.now()
})

const MANY = Array.from({ length: 8 }, (_, i) => card(i + 1))
const ONE = [card(99)]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardColumnView } from ${JSON.stringify(R('redesign/BoardColumnView.tsx').split(path.sep).join('/'))}

const MANY = ${JSON.stringify(MANY)}
const ONE = ${JSON.stringify(ONE)}
const noop = () => {}

function Col({ cards, column }) {
  return (
    <BoardColumnView
      column={column}
      cards={cards}
      childrenOf={new Map()}
      openKids={new Set()}
      onToggleKids={noop}
      onOpen={noop}
      onOpenComments={noop}
      onDraftDragAttempt={noop}
      onDropCard={noop}
      onConfirm={noop}
      onConfirmColumn={noop}
      onAdvance={noop}
      onReopen={noop}
      onTrash={noop}
      onMoveToCancel={noop}
    />
  )
}

function Stage() {
  return (
    <main className="cf-conv bd__main" style={{ padding: '16px' }}>
      {/* 高度必须顶住：bd__cols 自带 flex:1，不覆盖它就会被父容器拉满，列永远不滚。 */}
      <div id="stage" className="bd__cols" style={{ ['--bd-col-w']: '240px', height: 420, flex: 'none', minHeight: 0 }}>
        <Col cards={MANY} column="clarify" />
        <Col cards={ONE} column="clarified" />
      </div>
    </main>
  )
}
createRoot(document.getElementById('root')).render(<Stage />)
`

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'colwidth-'))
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
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [
      {
        name: 'stub',
        setup(b) {
          b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir, 'path-shim.cjs') }))
          b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: path.join(dir, 'i18n-zh-shim.cjs') }))
          b.onResolve({ filter: /i18n\/i18n$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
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
  const dir = await build()
  const url = 'file://' + path.join(dir, 'index.html').split(path.sep).join('/')
  const browser = await puppeteer.launch({
    executablePath: chrome,
    /* 关掉 overlay 滚动条：headless 默认用覆盖式滚动条（不占宽），那样「有没有滚动条」量不出差别，
       本脚本要验的正是占宽那一种。真机 Windows 上也是占宽滚动条。 */
    args: ['--no-sandbox', '--disable-gpu', '--disable-features=OverlayScrollbar,OverlayScrollbars']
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
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 520, height: 620, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('.bd__card')
    const d = await page.evaluate(measureSrc)
    await page.screenshot({ path: path.join(OUT, 'after.png'), fullPage: true })

    console.log('\n--- 两列（左 8 张有滚动条 / 右 1 张无滚动条）---')
    chk(d.cols.length === 2, '两列都渲染出来', `n=${d.cols.length}`)
    chk(d.cols[0].hasScroll === true, '左列真的出现纵向滚动条', `hasScroll=${d.cols[0].hasScroll}`)
    chk(d.cols[1].hasScroll === false, '右列确实不滚动', `hasScroll=${d.cols[1].hasScroll}`)
    chk(
      d.cols.every((c) => c.gutter === 'stable'),
      '列体 scrollbar-gutter 为 stable',
      d.cols.map((c) => c.gutter).join('/')
    )
    chk(
      new Set(d.cols.map((c) => c.cardW)).size === 1,
      '两列卡面宽度相等',
      d.cols.map((c) => `${c.name}=${c.cardW}`).join(' / ')
    )
    chk(
      new Set(d.cols.map((c) => c.clientW)).size === 1,
      '两列可用宽度相等',
      d.cols.map((c) => `${c.name}=${c.clientW}`).join(' / ')
    )
    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    console.log(`截图：${path.join(OUT, 'after.png')}`)
    if (fails.length) process.exitCode = 1
  } finally {
    await browser.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

/* 在页面里量：每列的滚动状态、可用宽度、卡面宽度。 */
function measureSrc() {
  const cols = [...document.querySelectorAll('.bd__col')].map((col) => {
    const body = col.querySelector('.bd__colbody')
    const cards = [...col.querySelectorAll(':scope > .bd__colbody > .bd__card')]
    return {
      name: col.querySelector('.bd__colname')?.textContent,
      hasScroll: body.scrollHeight > body.clientHeight,
      scrollH: body.scrollHeight,
      clientH: body.clientHeight,
      colH: Math.round(col.getBoundingClientRect().height),
      gutter: getComputedStyle(body).scrollbarGutter,
      clientW: body.clientWidth,
      cardW: cards.length ? Math.round(cards[0].getBoundingClientRect().width) : -1
    }
  })
  return { cols }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})