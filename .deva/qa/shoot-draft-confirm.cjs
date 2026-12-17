/*
 * 草稿卡「确认成立」误触拖拽的回归取证：真 DOM + 真鼠标点击。
 *
 * ## 为什么必须这样测
 * 缺陷是 **pointerdown 与 click 两条路径没互斥**：卡面按钮外层只对 `click` 做了
 * `stopPropagation`，`pointerdown` 仍冒泡到 `<article>` 的草稿判定，于是一次点击同时
 * 触发「想拖草稿卡」（橙 toast）与「确认成立」（绿 toast）。
 * 只在代码里看「有没有 stopPropagation」证明不了：要**真的按下**才知道冒不冒泡。
 *
 * 做法：esbuild 打包真的 `BoardColumnView`（含它的卡片组件），把产品四份 CSS 注进页面，
 * 用 puppeteer 的 `page.mouse.click()` 落在按钮中心（真 pointerdown/pointerup/click 序列），
 * 数两个回调的调用次数。
 *
 * 用法：node .deva/qa/shoot-draft-confirm.cjs
 * 产物：.deva/qa/dist/draft-confirm/{after,card}.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'draft-confirm')

const CSS = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('redesign/board.css')]

const CARD = {
  id: 'c_draft',
  seq: 9,
  title: '草稿卡：确认成立时不该触发拖拽提示',
  kind: 'bug',
  column: 'clarify',
  draft: true,
  creator: { id: 'ai', name: 'AI' },
  comments: [],
  decisions: [],
  updatedAt: Date.now() - 3600_000,
  createdAt: Date.now() - 3600_000
}

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardColumnView } from ${JSON.stringify(R('redesign/BoardColumnView.tsx').split(path.sep).join('/'))}

const CARD = ${JSON.stringify(CARD)}
window.__calls = { dragAttempt: 0, confirm: 0, drop: 0, open: 0 }

function Stage() {
  return (
    <main className="cf-conv bd__main" style={{ padding: '24px' }}>
      <div className="bd__cols" style={{ ['--bd-col-w']: '260px' }}>
        <BoardColumnView
          column="clarify"
          cards={[CARD]}
          /* prop 契约变更时同步此处：a87f9f4 把 childrenOf 改名为 parentsOf（子卡 id → 所属归类卡），
             并新增必填 onDetach（⋯ 菜单「移出归类」）。少传任一项，整个 BoardColumnView 渲染即抛错。 */
          parentsOf={new Map()}
          onDetach={() => {}}
          onOpen={() => { window.__calls.open++ }}
          onOpenComments={() => {}}
          onDraftDragAttempt={() => { window.__calls.dragAttempt++ }}
          onDropCard={() => { window.__calls.drop++ }}
          onConfirm={() => { window.__calls.confirm++ }}
          onConfirmColumn={() => {}}
          onAdvance={() => {}}
          onReopen={() => {}}
          onTrash={() => {}}
          onMoveToCancel={() => {}}
        />
      </div>
    </main>
  )
}
createRoot(document.getElementById('root')).render(<Stage />)
`

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-confirm-'))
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
  const browser = await puppeteer.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-gpu'] })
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
    await page.setViewport({ width: 460, height: 720, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('.bd__card.is-draft')

    await page.screenshot({ path: path.join(OUT, 'card.png'), fullPage: true })

    const btn = await page.$('.bd__cardact .btn')
    chk(!!btn, '卡面上有「确认成立」按钮', btn ? '' : '没找到 .bd__cardact .btn')

    /* 真鼠标序列：mouse.click 会依次产生 pointerdown → pointerdown 冒泡 → pointerup → click。 */
    const box = await btn.boundingBox()
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    await new Promise((r) => setTimeout(r, 150))

    const afterClick = await page.evaluate(() => window.__calls)
    await page.screenshot({ path: path.join(OUT, 'after.png'), fullPage: true })

    console.log('\n--- 点「确认成立」一次（真 pointerdown/click 序列）---')
    chk(afterClick.confirm === 1, '确认回调被调用 1 次', `confirm=${afterClick.confirm}`)
    chk(
      afterClick.dragAttempt === 0,
      '「想拖草稿卡」回调 0 次（不再弹「要先确认成立才能拖」橙 toast）',
      `dragAttempt=${afterClick.dragAttempt}`
    )
    chk(afterClick.open === 0, '没有误开详情（按钮点击不冒泡成整卡点击）', `open=${afterClick.open}`)

    /* 反向对照：按在卡片空白处（不是按钮）仍要能触发「想拖草稿卡」提示，
       否则等于把这个提示整个删掉——那不是修根因。 */
    await page.evaluate(() => {
      window.__calls.dragAttempt = 0
    })
    const titleBox = await page.$eval('.bd__card', (el) => {
      const r = el.getBoundingClientRect()
      return { x: r.x, y: r.y, w: r.width, h: r.height }
    })
    await page.mouse.click(titleBox.x + titleBox.w / 2, titleBox.y + 12)
    await new Promise((r) => setTimeout(r, 150))
    const afterBlank = await page.evaluate(() => window.__calls)
    chk(
      afterBlank.dragAttempt === 1,
      '按卡片空白处仍触发拖拽提示 1 次（提示没被整个删掉）',
      `dragAttempt=${afterBlank.dragAttempt}`
    )

    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    console.log(`截图：${path.join(OUT, 'card.png')}`)
    console.log(`截图：${path.join(OUT, 'after.png')}`)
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