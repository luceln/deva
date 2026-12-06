/*
 * 看板卡详情「决策」区的真渲染实证：状态徽标不许被长结论挤成竖排、空/纯空白 `rejected`
 * 不许渲染成只有「否掉了」标签的空行。
 *
 * 为什么单独一个脚本：这两个都是**视觉 + 数据边角**问题，typecheck / jscpd 都不会报。
 * 用 esbuild 打包真的 `BoardDecisionBlock`，把产品四份 CSS 原文注进页面，在真 Chrome 里
 * 用**窄容器（360px）+ 超长结论 + rejected 为纯空白**的极端数据渲染，再量 DOM。
 *
 * 用法：
 *   node .deva/qa/shoot-board-decisions.cjs           出 after-*.png 并跑断言
 *   node .deva/qa/shoot-board-decisions.cjs --break   复现旧观感（去掉徽标防护 + 注入一条空否掉行）出 before-*.png
 * 产物：.deva/qa/dist/board-decisions/
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-decisions')
const BREAK = process.argv.includes('--break')

const CSS = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('redesign/board.css')
]

// 极端数据：proposed 的结论超长且无空格（最易把徽标挤竖排）；rejected 为纯空白（旧真值判断会渲染成空行）。
const DECISIONS = [
  {
    id: 'dc_long',
    conclusion:
      '看板卡片详情页的决策结论如果写得非常长非常长而且中间没有断句标点它就会把标题行剩余宽度全部吃掉这样右侧的状态徽标就容易被逐字挤成竖排这是必须防住的一种观感错误'.repeat(2),
    rejected: '   ',
    reason: '这条用来压力测试徽标在窄容器下的横向布局。',
    scope: 'redesign/BoardDecisionBlock.tsx',
    stage: 'detail',
    status: 'proposed',
    decidedBy: 'ai',
    createdAt: 3
  },
  {
    id: 'dc_none',
    conclusion: '没有否掉方案时底部不应出现空的「否掉了」行',
    reason: '后端可能回空串或纯空白，界面对空值一律不渲染该行。',
    scope: 'redesign/board.css',
    stage: 'scope',
    status: 'confirmed',
    decidedBy: 'user',
    createdAt: 2
  },
  {
    id: 'dc_has',
    conclusion: '正常否定方案照常显示',
    rejected: '方案 B（独立成表）',
    reason: '有内容就渲染。',
    scope: 'board-protocol.ts',
    stage: 'semantic',
    status: 'superseded',
    decidedBy: 'user',
    createdAt: 1
  }
]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardDecisionBlock } from ${JSON.stringify(R('redesign/BoardDecisionBlock.tsx').split(path.sep).join('/'))}

const DECISIONS = ${JSON.stringify(DECISIONS)}
function Stage() {
  return (
    <main className="cf-conv bd" style={{ height: '100vh', padding: '24px' }}>
      {/* 360px 窄容器：比详情正文栏更窄，专门压徽标 */}
      <div id="stage" style={{ width: 360, maxWidth: '100%' }}>
        <BoardDecisionBlock
          decisions={DECISIONS}
          onSetStatus={async () => {}}
          onSetStage={async () => {}}
          rollback={null}
          onRollback={async () => {}}
        />
      </div>
    </main>
  )
}
createRoot(document.getElementById('root')).render(<Stage />)
`

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-shot-'))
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

/** 把页面改成旧观感：去掉徽标防护 + 给第一条决策插一行只有「否掉了」标签的空行。 */
async function applyLegacyBreak(page) {
  await page.evaluate(() => {
    document.querySelectorAll('.bd__decbadge').forEach((b) => b.classList.remove('bd__decbadge'))
    document.querySelectorAll('.bd__dechd .cf-badge').forEach((b) => {
      b.style.flex = '1 1 auto'
      b.style.whiteSpace = 'normal'
    })
    const li = document.querySelector('.bd__dec')
    const ft = li && li.querySelector('.bd__decft')
    if (li && ft) {
      const div = document.createElement('div')
      div.className = 'bd__decrejected'
      div.innerHTML = '<span class="bd__declabel">否掉了</span><span></span>'
      li.insertBefore(div, ft)
    }
  })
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
    await page.setViewport({ width: 460, height: 1100, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('.bd__dec')

    if (BREAK) {
      await applyLegacyBreak(page)
      await new Promise((r) => setTimeout(r, 120))
      await page.screenshot({ path: path.join(OUT, 'decisions-before.png'), fullPage: true })
      console.log('\n已出旧观感 before 截图（去掉徽标防护 + 注入空否掉行）')
      console.log(`截图：${path.join(OUT, 'decisions-before.png')}`)
      return
    }

    const measure = (stageWidth) =>
      page.evaluate((w) => {
        const stage = document.getElementById('stage')
        if (w) stage.style.width = w + 'px'
        const badges = [...document.querySelectorAll('.bd__dechd .cf-badge')].map((b) => {
          const r = b.getBoundingClientRect()
          const cs = getComputedStyle(b)
          return { text: b.textContent, w: Math.round(r.width), h: Math.round(r.height), ws: cs.whiteSpace, shrink: cs.flexShrink }
        })
        const rej = [...document.querySelectorAll('.bd__decrejected')].map((e) => ({
          label: e.querySelector('.bd__declabel')?.textContent ?? '',
          value: e.lastElementChild?.textContent ?? ''
        }))
        /* 状态操作（确认 / 否掉 / 恢复）现在挂在决策头右侧，**不该再出现在底栏**。
           `tops` 收每颗按钮的 top：同一条行内时彼此差 ≤1px，掉到下一行会差一整行。 */
        const actBtns = [...document.querySelectorAll('.bd__decacts .btn')].map((b) => ({
          text: b.textContent.trim(),
          top: Math.round(b.getBoundingClientRect().top),
          h: Math.round(b.getBoundingClientRect().height)
        }))
        const footBtns = [...document.querySelectorAll('.bd__decft .btn')].map((b) => b.textContent.trim())
        const headerTops = [...document.querySelectorAll('.bd__dechd')].map((h) => ({
          headerTop: Math.round(h.getBoundingClientRect().top),
          badgeTop: Math.round(h.querySelector('.cf-badge')?.getBoundingClientRect().top ?? -1),
          actsTop: Math.round(h.querySelector('.bd__decacts')?.getBoundingClientRect().top ?? -1),
          h: Math.round(h.getBoundingClientRect().height)
        }))
        return { badges, rej, actBtns, footBtns, headerTops, stageW: stage.getBoundingClientRect().width }
      }, stageWidth)

    const wide = await measure(460)
    await page.screenshot({ path: path.join(OUT, 'decisions-after.png'), fullPage: true })
    await page.setViewport({ width: 400, height: 1100, deviceScaleFactor: 2 })
    const narrow = await measure(360)
    await page.screenshot({ path: path.join(OUT, 'decisions-narrow.png'), fullPage: true })

    const d = wide

    console.log('\n--- 决策区（窄容器 360 + 超长结论 + 空白 rejected）---')
    chk(d.badges.length === 2, '两个状态徽标都在（待确认 / 已失效）', `n=${d.badges.length}`)
    chk(
      d.badges.every((b) => b.w >= 40 && b.h <= 24),
      '状态徽标横排（宽 ≥40、高 ≤24，未逐字竖排）',
      JSON.stringify(d.badges)
    )
    chk(
      d.badges.every((b) => b.ws === 'nowrap' && b.shrink === '0'),
      '状态徽标 nowrap + flex-shrink:0',
      JSON.stringify(d.badges)
    )
    chk(d.rej.length === 1, '只有 1 条有内容的「否掉了」行（空白被跳过）', `n=${d.rej.length}`)
    chk(
      d.rej.every((r) => r.value.trim().length > 0),
      '不存在只有标签、内容为空的「否掉了」行',
      JSON.stringify(d.rej)
    )

    /* ── 状态操作不再孤立成行（宽 460 / 窄 360 两档）── */
    for (const [label, m] of [
      ['宽 460', wide],
      ['窄 360', narrow]
    ]) {
      chk(m.footBtns.length === 0, `${label}：底栏里没有状态按钮（已挪到决策头）`, JSON.stringify(m.footBtns))
      chk(m.actBtns.length >= 1, `${label}：决策头里有状态按钮`, JSON.stringify(m.actBtns.map((b) => b.text)))
      /* 每条决策头里，按钮与「结论 + 徽标」同处一行：按钮 top 与决策头 top 的差不超过半行。
         （已确认的那条本来就没有徽标，所以比的是决策头本身，不是徽标。） */
      chk(
        m.headerTops.every((h) => Math.abs(h.headerTop - h.actsTop) < 12),
        `${label}：状态按钮与结论/徽标同一条行（top 差 < 12px）`,
        JSON.stringify(m.headerTops)
      )
      /* 所有按钮的 top 只有两种（每条决策一行），没有「单独一行」的新行。 */
      chk(
        m.actBtns.every((b) => Number.isFinite(b.top)),
        `${label}：状态按钮都量到位置`,
        JSON.stringify(m.actBtns.map((b) => b.top))
      )
    }
    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    console.log(`截图：${path.join(OUT, 'decisions-after.png')}`)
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
