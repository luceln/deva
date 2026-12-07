/*
 * 看板卡详情「决策」区的真渲染实证：状态徽标不许被长结论挤成竖排、空/纯空白 `rejected`
 * 不许渲染成只有「否掉了」标签的空行。
 *
 * 为什么单独一个脚本：这两个都是**视觉 + 数据边角**问题，typecheck / jscpd 都不会报。
 * 用 esbuild 打包真的 `BoardDecisionBlock`，把产品四份 CSS 原文注进页面，在真 Chrome 里
 * 用**窄容器（360px）+ 超长结论 + rejected 为纯空白 + 已驳回两态（有/无理由）**的极端数据渲染，
 * 再量 DOM，并真点一次「补充/修改理由」确认输入框能开、`.cf-textarea` 在。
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
  },
  /* 「已驳回」两态：一条带**多行**驳回理由（证明换行不塌成一行），一条没有理由（证明界面兜底
     「用户未说明理由」而不是把空串画成空行）。两条都给了 `rejected`（旧方案）——
     已驳回条目**不该**再画那行「否掉了」，否则「这条提议没选的替代方案」会被读成「被否的提议」。 */
  {
    id: 'dc_rejected',
    /* 结论刻意写**20 字**：这是「一条放得下、但经不起两颗按钮挤」的长度。
       旧布局把徽标 + 重新考虑 + 补充/修改理由全挂在标题行右侧（≈260px），
       它就会被压成两行（真实卡上的截图）；标题行只剩标题 + 徽标时它一行读完。
       下面 B 段有一条 `lines === 1` 的断言专门钉这个宽度。 */
    conclusion: '暗色主题的对比度要在同一档容器里逐个量过',
    rejected: '跟随系统（旧方案）',
    reason: '多数使用者长时间在夜间开着它。',
    rejectReason: '首屏截图要进文档，暗色在打印稿上几乎看不清。\n第二行：证明换行不会被 CSS 塌成一行。',
    scope: 'redesign/theme.ts',
    stage: 'detail',
    status: 'rejected',
    decidedBy: 'user',
    createdAt: 0
  },
  {
    id: 'dc_rejected_noreason',
    conclusion: '决策区放在描述之后、提交之前',
    reason: '先结论后证据。',
    scope: 'redesign/BoardDecisionBlock.tsx',
    stage: 'scope',
    status: 'rejected',
    decidedBy: 'user',
    createdAt: -1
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
          onSetStatus={async (id, status) => { (window as any).__writes.push(['status', id, status]) }}
          onSetStage={async () => {}}
          onSetRejectReason={async (id, reason) => { (window as any).__writes.push(['reason', id, reason]) }}
          onReject={async (id, reason) => { (window as any).__writes.push(['reject', id, reason]) }}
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
      '<script>window.deva = { platform: "win32" }; window.__writes = []</script>',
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
        /* 状态操作（确认 / 否掉 / 恢复）在**标题行之下**的 `.bd__decactrow` 里，
           **不该再挂回决策头**（挂回去就会把标题挤成两行，见下一段的 lines 断言）。 */
        const actBtns = [...document.querySelectorAll('.bd__decactrow .bd__decacts .btn')].map((b) => ({
          text: b.textContent.trim(),
          top: Math.round(b.getBoundingClientRect().top),
          h: Math.round(b.getBoundingClientRect().height)
        }))
        const footBtns = [...document.querySelectorAll('.bd__decft .btn')].map((b) => b.textContent.trim())
        /* danger 真值（从 token 取，不写死色值）：拿它比「已驳回」徽标是不是真的红了。 */
        const probe = document.createElement('span')
        probe.style.color = 'var(--danger)'
        document.body.appendChild(probe)
        const danger = getComputedStyle(probe).color
        probe.remove()
        /* 逐条摘要：DOM 顺序与 DECISIONS 一一对应，按结论文字定位条目（比按下标稳）。 */
        const items = [...document.querySelectorAll('.bd__dec')].map((li) => {
          const badge = li.querySelector('.cf-badge')
          const concl = li.querySelector('.bd__decconcl')
          const hd = li.querySelector('.bd__dechd')
          const row = li.querySelector('.bd__decactrow')
          const cRect = concl?.getBoundingClientRect()
          const lineH = concl ? parseFloat(getComputedStyle(concl).lineHeight) : 0
          return {
            concl: concl?.textContent ?? '',
            badge: badge?.textContent ?? '',
            badgeColor: badge ? getComputedStyle(badge).color : '',
            badgeBorder: badge ? getComputedStyle(badge).borderColor : '',
            acts: [...li.querySelectorAll('.bd__decactrow .bd__decacts .btn')].map((b) => b.textContent.trim()),
            /* 标题行里还剩几颗按钮：**必须为 0**，否则就是又挤回标题行了。 */
            hdActs: li.querySelectorAll('.bd__dechd .btn').length,
            /* 折行数与宽度：标题被控件挤压时这两个值立刻变形（行数 2、宽度掉到 ~250）。 */
            lines: cRect && lineH ? Math.round(cRect.height / lineH) : 0,
            conclW: cRect ? Math.round(cRect.width) : 0,
            conclBottom: cRect ? Math.round(cRect.bottom) : null,
            actsTop: row ? Math.round(row.getBoundingClientRect().top) : null,
            actsRight: row ? Math.round(row.getBoundingClientRect().right) : null,
            hdRight: hd ? Math.round(hd.getBoundingClientRect().right) : null,
            rows: [...li.querySelectorAll('.bd__decreason')].map((r) => {
              const v = r.querySelector('span:last-child')
              return {
                label: r.querySelector('.bd__declabel')?.textContent ?? '',
                value: v?.textContent ?? '',
                ws: v ? getComputedStyle(v).whiteSpace : ''
              }
            }),
            rejRows: li.querySelectorAll('.bd__decrejected').length,
            line: concl ? getComputedStyle(concl).textDecorationLine : '',
            danger
          }
        })
        return { badges, rej, actBtns, footBtns, items, stageW: stage.getBoundingClientRect().width }
      }, stageWidth)

    const wide = await measure(460)
    await page.screenshot({ path: path.join(OUT, 'decisions-after.png'), fullPage: true })
    await page.setViewport({ width: 400, height: 1100, deviceScaleFactor: 2 })
    const narrow = await measure(360)
    await page.screenshot({ path: path.join(OUT, 'decisions-narrow.png'), fullPage: true })

    const d = wide

    console.log('\n--- 决策区（窄容器 360 + 超长结论 + 空白 rejected）---')
    chk(
      d.badges.length === 4,
      '四个状态徽标都在（待确认 ×1、已失效 ×1、已驳回 ×2）',
      `n=${d.badges.length} :: ${JSON.stringify(d.badges.map((b) => b.text))}`
    )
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

    /* ── 第四态「已驳回」：徽标、两行理由、兜底文案、动作、不画旧方案 ── */
    const rejItems = d.items.filter((i) => i.badge === '已驳回')
    chk(rejItems.length === 2, '「已驳回」两条都挂上徽标', JSON.stringify(d.items.map((i) => i.badge)))
    chk(
      rejItems.length > 0 && rejItems.every((i) => i.badgeColor === i.danger && i.badgeBorder === i.danger),
      '「已驳回」徽标是 danger 红（与「已失效」的中性灰分开）',
      JSON.stringify(rejItems.map((i) => ({ c: i.badgeColor, b: i.badgeBorder, d: i.danger })))
    )
    chk(
      rejItems.length > 0 && rejItems.every((i) => i.line === 'line-through'),
      '「已驳回」结论划删除线',
      JSON.stringify(rejItems.map((i) => i.line))
    )
    chk(
      rejItems.length > 0 && rejItems.every((i) => i.rejRows === 0),
      '「已驳回」条目不画「否掉了」（那行说的是没选的替代方案，与「提议被否」不是一回事）',
      JSON.stringify(rejItems.map((i) => i.rejRows))
    )
    chk(
      rejItems.length > 0 && rejItems.every((i) => i.rows.map((r) => r.label).join('/') === '提议理由/驳回理由'),
      '「已驳回」条目两行理由：提议理由 + 驳回理由',
      JSON.stringify(rejItems.map((i) => i.rows.map((r) => r.label)))
    )
    const noReasonItem = d.items.find((i) => i.concl.includes('决策区放在描述之后'))
    const noReasonValue = noReasonItem?.rows.find((r) => r.label === '驳回理由')?.value ?? ''
    chk(noReasonValue === '用户未说明理由', '没有驳回理由时说「用户未说明理由」，不画空行', JSON.stringify(noReasonValue))
    const multiLineValue = rejItems.find((i) => i.concl.includes('暗色主题'))?.rows.find((r) => r.label === '驳回理由')?.value ?? ''
    chk(multiLineValue.includes('\n'), '多行驳回理由原样保留换行', JSON.stringify(multiLineValue))
    chk(
      rejItems.every((i) => i.rows.filter((r) => r.label === '驳回理由').every((r) => r.ws === 'pre-wrap')),
      '驳回理由值 white-space: pre-wrap（换行不塌成一行）',
      JSON.stringify(rejItems.map((i) => i.rows.map((r) => r.ws)))
    )
    chk(
      rejItems.length > 0 && rejItems.every((i) => i.acts.join('/') === '重新考虑/补充/修改理由'),
      '「已驳回」动作：重新考虑 + 补充/修改理由',
      JSON.stringify(rejItems.map((i) => i.acts))
    )
    /* ── 标题不许被控件挤成两行（回归钉）────────────────────────────────
       徽标 + 「重新考虑」+「补充/修改理由」曾经一起挂在标题行右侧，吃掉约 260px，
       把 20 字的结论压成两行（真实卡截图）。现在按钮挪到标题行之下，
       所以这里同时钉三件事：标题行里没有按钮、标题行数、标题实际拿到的宽度。 */
    const longRej = d.items.find((i) => i.concl.includes('对比度'))
    chk(
      longRej !== undefined && longRej.lines === 1,
      '「已驳回」20 字结论在 460 宽度下一行读完（标题行没有按钮挤它）',
      JSON.stringify({ lines: longRej?.lines, concl: longRej?.concl })
    )
    chk(
      longRej !== undefined && longRej.conclW > 300,
      '「已驳回」结论拿到整个阅读栏宽度（>300px，未被徽标 + 按钮压窄）',
      JSON.stringify({ w: longRej?.conclW })
    )
    const confirmedItem = d.items.find((i) => i.concl.includes('没有否掉方案时'))
    chk(confirmedItem?.acts.length === 0, '「已确认」不给「否掉」（缺 supersedes，本期不做推翻）', JSON.stringify(confirmedItem?.acts))
    const proposedActs = d.items.find((i) => i.badge === '待确认')?.acts.join('/')
    chk(proposedActs === '确认/否掉', '「待确认」动作：确认 + 否掉', JSON.stringify(proposedActs))

    /* ── 真点一次「补充/修改理由」：输入框能开、用的是 `.cf-textarea`、取消能收 ── */
    const clickAct = (conclPart, label) =>
      page.evaluate(
        async (part, text) => {
          const li = [...document.querySelectorAll('.bd__dec')].find((x) =>
            (x.querySelector('.bd__decconcl')?.textContent ?? '').includes(part)
          )
          const btn = [...(li?.querySelectorAll('.bd__decacts .btn') ?? [])].find((b) => b.textContent.trim() === text)
          if (!btn) return { found: false }
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
          await new Promise((r) => setTimeout(r, 80))
          const ta = li.querySelector('textarea')
          return {
            found: true,
            hasTextarea: !!ta,
            isCfTextarea: !!ta && ta.classList.contains('cf-textarea'),
            placeholder: ta?.getAttribute('placeholder') ?? ''
          }
        },
        conclPart,
        label
      )
    const opened = await clickAct('决策区放在描述之后', '补充/修改理由')
    await page.screenshot({ path: path.join(OUT, 'decisions-edit.png'), fullPage: true })
    chk(opened.found === true && opened.hasTextarea === true, '点「补充/修改理由」开出驳回理由输入框', JSON.stringify(opened))
    chk(opened.isCfTextarea === true, '输入框用 `.cf-textarea`（不手写内联样式，免得露浏览器默认框）')
    chk(opened.placeholder === '为什么不要它（可选）', '输入框占位说清「可选」', JSON.stringify(opened.placeholder))
    const closed = await page.evaluate(async () => {
      const li = [...document.querySelectorAll('.bd__dec.is-rejected')].find((x) => x.querySelector('textarea'))
      const btn = [...(li?.querySelectorAll('.bd__decacts .btn') ?? [])].find((b) => b.textContent.trim() === '取消')
      if (!btn) return { foundCancel: false }
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 80))
      return { foundCancel: true, stillOpen: !!li.querySelector('textarea') }
    })
    chk(closed.foundCancel === true && closed.stillOpen === false, '点「取消」收起输入框', JSON.stringify(closed))

    /* ── 看板侧「否掉一条待确认」：当场也能填理由，且**只走一个语义动作** `onReject` ──
       「是先落状态再补理由、还是合成一次写」属于后端的次序，组件不该知道：
       所以这里断言点完「确认驳回」只发出一次 `reject` 调用、理由原样外发，
       而不是断言（旧实现里的）两次写。 */
    const boardReject = await page.evaluate(async () => {
      window.__writes.length = 0
      const li = [...document.querySelectorAll('.bd__dec')].find((x) =>
        (x.querySelector('.bd__decconcl')?.textContent ?? '').includes('看板卡片详情页的决策结论')
      )
      const open = [...(li?.querySelectorAll('.bd__decactrow .bd__decacts .btn') ?? [])].find(
        (b) => b.textContent.trim() === '否掉'
      )
      if (!open) return { foundOpen: false }
      open.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 80))
      const ta = li.querySelector('textarea')
      const confirm = [...li.querySelectorAll('.btn')].find((b) => b.textContent.trim() === '确认驳回')
      if (!ta || !confirm) return { foundOpen: true, hasTextarea: !!ta, hasConfirm: !!confirm }
      /* 展开输入框后，状态动作行必须整行收起：否则「确认」（入库）与「确认驳回」两颗
         含义不同的按钮并排，点错就是两种相反的结果。 */
      const actsWhileEditing = li.querySelectorAll('.bd__decactrow .btn').length
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, '先落状态再补理由')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 60))
      confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      await new Promise((r) => setTimeout(r, 150))
      return {
        foundOpen: true,
        hasTextarea: true,
        isCfTextarea: ta.classList.contains('cf-textarea'),
        hasConfirm: true,
        actsWhileEditing,
        writes: window.__writes
      }
    })
    chk(boardReject.foundOpen === true, '「待确认」条目上能找到「否掉」')
    chk(boardReject.hasTextarea === true, '点「否掉」展开理由框（不一步落终态）', JSON.stringify(boardReject))
    chk(boardReject.isCfTextarea === true, '看板侧理由框也用 `.cf-textarea`')
    chk(
      boardReject.actsWhileEditing === 0,
      '展开理由框时状态动作行整行收起（不出现两颗含义不同的「确认」）',
      JSON.stringify({ n: boardReject.actsWhileEditing })
    )
    chk(
      JSON.stringify(boardReject.writes) === JSON.stringify([['reject', 'dc_long', '先落状态再补理由']]),
      '确认驳回只走一次 `onReject`，理由随同外发（写几次由调用方决定）',
      JSON.stringify(boardReject.writes)
    )
    await page.screenshot({ path: path.join(OUT, 'decisions-reject.png'), fullPage: true })

    /* ── 状态操作的位置：**在标题行之下、正文栏之内**（宽 460 / 窄 360 两档）── */
    for (const [label, m] of [
      ['宽 460', wide],
      ['窄 360', narrow]
    ]) {
      chk(m.footBtns.length === 0, `${label}：底栏里没有状态按钮（挪到了独立的动作行）`, JSON.stringify(m.footBtns))
      chk(m.actBtns.length >= 1, `${label}：动作行里有状态按钮`, JSON.stringify(m.actBtns.map((b) => b.text)))
      /* 标题行里一颗按钮都不许留：留一颗就把标题按回两行（上面 `lines === 1` 的前提）。 */
      chk(
        m.items.every((i) => i.hdActs === 0),
        `${label}：决策头（标题行）里没有按钮`,
        JSON.stringify(m.items.map((i) => i.hdActs))
      )
      /* 动作行整行落在标题之下，不与标题重叠。 */
      chk(
        m.items.every((i) => i.actsTop === null || i.actsTop >= i.conclBottom - 1),
        `${label}：状态按钮在标题下方（不压标题）`,
        JSON.stringify(m.items.map((i) => ({ acts: i.actsTop, conclBottom: i.conclBottom })))
      )
      /* 动作行不溢出正文栏：右缘与标题栏对齐（超出去就是横向挤压/溢出）。 */
      chk(
        m.items.every((i) => i.actsRight === null || i.actsRight <= i.hdRight + 1),
        `${label}：动作行不超出正文栏右缘`,
        JSON.stringify(m.items.map((i) => ({ actsRight: i.actsRight, hdRight: i.hdRight })))
      )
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
