/*
 * 看板列滚动条取证：**滚动条不许挤压卡片宽度**（overlay 自绘滑块）。
 *
 * ## 为什么需要它
 * 缺陷有两代：
 *   ① 原生滚动条按需占宽 —— 同列宽下，滚动那列的卡面窄 8px（实测 135 vs 143）；
 *   ② 用 `scrollbar-gutter: stable` 兜 —— 卡宽统一了，但右留白多出一条槽（左 8 / 右 16），
 *      整列看着「左贴右宽」，用户明确否掉（原话「原来两端对齐的卡硬是搞成右侧宽了」）。
 * 两代都是「占位」思路。现在是 Radix ScrollArea 那套：隐藏原生条 + 自绘浮层滑块，
 * **滑块不占内容宽度**。判据必须直接量结果，不许再量「两列 clientWidth 相等」这种间接口径。
 *
 * ## 判据（每条都可红）
 *   1. 卡宽恒定：同一列，溢出（出滑块）与不溢出（无滑块）时卡面宽度相同
 *   2. 左右留白对称：`cardLeft - colbodyLeft` == `colbodyRight - cardRight`，误差 ≤1px
 *   3. 三列卡宽一致
 *   4. 原生滚动条占宽为 0（overlay 的前提）
 *   5. 滑块可见、不压卡面
 *   6. 滑块能拖、滚轮能滚、键盘能滚
 *   7. 窄视口 ~500px 下 2/3 仍成立
 *
 * ## 反向验证（`--break`）
 * 把滚动层改回「原生滚动条可见且占宽」，判据 1、2 必须变红。脚本会自己判这件事成立与否：
 * 变化量必须真的出现在量值里，否则说明这套判据量不到缺陷，等于假绿。
 *
 * 用法：
 *   node .deva/qa/shoot-board-col-width.cjs            # 正常跑
 *   node .deva/qa/shoot-board-col-width.cjs --break    # 反向验证（必须红）
 * 产物：.deva/qa/dist/board-col-width/{cols,scroll-on,scroll-off,gaps,break}.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-col-width')
const BREAK = process.argv.includes('--break')

const CSS = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('redesign/board.css')]

const card = (i, column) => ({
  id: column + i,
  seq: 100 + i,
  title: '第 ' + i + ' 张卡，用来把这一列撑到出现纵向滚动条',
  kind: 'req',
  column,
  draft: false,
  creator: { id: 'ai', name: 'AI' },
  comments: [],
  decisions: [],
  updatedAt: Date.now(),
  createdAt: Date.now()
})

const MANY = Array.from({ length: 12 }, (_, i) => card(i + 1, 'clarify'))
const ONE = [card(99, 'clarified')]
const FEW = Array.from({ length: 2 }, (_, i) => card(i + 1, 'planned'))

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardColumnView } from ${JSON.stringify(R('redesign/BoardColumnView.tsx').split(path.sep).join('/'))}

const MANY = ${JSON.stringify(MANY)}
const ONE = ${JSON.stringify(ONE)}
const FEW = ${JSON.stringify(FEW)}
const noop = () => {}

function Col({ cards, column }) {
  return (
    <BoardColumnView
      column={column}
      cards={cards}
      /* prop 契约变更时同步此处：a87f9f4 把 childrenOf 改名为 parentsOf（子卡 id → 所属归类卡），
         并新增必填 onDetach（⋯ 菜单「移出归类」）。少传任一项，整个 BoardColumnView 渲染即抛错。 */
      parentsOf={new Map()}
      onDetach={noop}
      onOpen={noop}
      onOpenComments={noop}
      onDraftDragAttempt={noop}
      onDropCard={noop}
      onConfirm={noop}
      onConfirmColumn={noop}
      onAdvance={noop}
      onReopen={noop}
      onCloseout={noop}
      onTrash={noop}
      onMoveToCancel={noop}
    />
  )
}

function Stage() {
  return (
    <main className="cf-conv bd__main" style={{ padding: '16px' }}>
      {/* 高度必须顶住：bd__cols 自带 flex:1，不覆盖它就会被父容器拉满，列永远不滚。 */}
      <div id="stage" className="bd__cols" style={{ ['--bd-col-w']: '240px', height: 640, flex: 'none', minHeight: 0 }}>
        <Col cards={MANY} column="clarify" />
        <Col cards={ONE} column="clarified" />
        <Col cards={FEW} column="planned" />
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

/* 在页面里量：每列外框、滚动层、卡面、左右留白、滑块矩形。 */
function measureSrc() {
  const cols = [...document.querySelectorAll('.bd__col')].map((col) => {
    const body = col.querySelector('.bd__colbody')
    const sc = col.querySelector('.bd__colbody__scroller')
    const rail = col.querySelector('.bd__colbody__rail')
    const thumb = col.querySelector('.bd__colbody__thumb')
    const cards = [...sc.querySelectorAll(':scope > .bd__card')]
    const br = body.getBoundingClientRect()
    const kr = cards.length ? cards[0].getBoundingClientRect() : null
    const tr = thumb ? thumb.getBoundingClientRect() : null
    return {
      name: col.querySelector('.bd__colname')?.textContent,
      bodyW: +br.width.toFixed(1),
      bodyL: +br.left.toFixed(1),
      bodyR: +br.right.toFixed(1),
      /* 外层是否被原生滚动条占掉宽度（overlay 方案下必须是 0） */
      bodyNativeBar: body.offsetWidth - body.clientWidth,
      scNativeBar: sc.offsetWidth - sc.clientWidth,
      scClientW: sc.clientWidth,
      hasOverflow: sc.scrollHeight > sc.clientHeight + 1,
      scrollTop: Math.round(sc.scrollTop),
      cardW: kr ? +kr.width.toFixed(1) : null,
      cardR: kr ? +kr.right.toFixed(1) : null,
      gapL: kr ? +(kr.left - br.left).toFixed(1) : null,
      gapR: kr ? +(br.right - kr.right).toFixed(1) : null,
      symDiff: kr ? +Math.abs(kr.left - br.left - (br.right - kr.right)).toFixed(1) : null,
      thumbShown: !!rail && !rail.hasAttribute('data-empty'),
      thumb: tr && tr.width > 0 ? { w: +tr.width.toFixed(1), h: +tr.height.toFixed(1), l: +tr.left.toFixed(1), t: +tr.top.toFixed(1) } : null
    }
  })
  return { cols }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  const url = 'file://' + path.join(dir, 'index.html').split(path.sep).join('/')
  /* 默认无头（见 lib/qa-browser.cjs）：它去掉了 puppeteer 无头的 `--hide-scrollbars`，原生滚动条
     在无头下照常占宽（实测 15px / 本仓 `::-webkit-scrollbar` 8px，与真机 Electron 一致），
     所以「原生条占宽 0」这条判据与 `--break` 反向在无头下照样成立。 */
  const browser = await launchQaBrowser(puppeteer, {
    label: 'shoot-board-col-width',
    executablePath: chrome,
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
  try {
    const page = await browser.newPage()
    await page.setViewport({ width: 780, height: 900, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('.bd__card')

    if (BREAK) {
      /* 反向验证：把滚动层改回「原生滚动条可见且占宽」。判据 1（卡宽恒定）、
         2（左右对称）必须变红，否则说明本脚本量不到这类缺陷。 */
      await page.evaluate(() => {
        const st = document.createElement('style')
        st.textContent = '.bd__colbody__scroller::-webkit-scrollbar { display: block; width: 8px }'
        document.head.appendChild(st)
        for (const sc of document.querySelectorAll('.bd__colbody__scroller')) {
          sc.style.scrollbarWidth = 'auto'
          sc.style.overflowY = 'auto'
        }
      })
    }

    const d0 = await page.evaluate(measureSrc)
    if (!BREAK) {
      await page.screenshot({ path: path.join(OUT, 'cols.png'), fullPage: true })
      console.log('\n--- 基线（三列：8 张溢出 / 1 张不溢出 / 3 张不溢出）---')
      chk(d0.cols.length === 3, '三列都渲染出来', `n=${d0.cols.length}`)
      chk(d0.cols[0].hasOverflow === true, '左列（8 张）真的溢出', `scrollTop 可动`)
      chk(d0.cols[1].hasOverflow === false && d0.cols[2].hasOverflow === false, '中右两列不溢出')
      chk(
        d0.cols.every((c) => c.bodyNativeBar === 0 && c.scNativeBar === 0),
        '原生滚动条占宽为 0（overlay 的前提）',
        d0.cols.map((c) => `${c.name}=${c.scNativeBar}`).join(' / ')
      )
      chk(
        d0.cols.every((c) => c.symDiff !== null && c.symDiff <= 1),
        '左右留白对称（≤1px）',
        d0.cols.map((c) => `${c.name}=${c.gapL}/${c.gapR}`).join(' / ')
      )
      chk(
        new Set(d0.cols.map((c) => c.cardW)).size === 1,
        '三列卡宽一致',
        d0.cols.map((c) => `${c.name}=${c.cardW}`).join(' / ')
      )
      chk(d0.cols[0].thumbShown === true, '溢出列的滑块可见', `h=${d0.cols[0].thumb?.h}`)
      chk(d0.cols[1].thumbShown === false, '不溢出列不画滑块（不是空槽）')
      chk(
        !!d0.cols[0].thumb && d0.cols[0].thumb.l >= d0.cols[0].cardR,
        '滑块不压卡面（落在右侧留白里）',
        `thumb.l=${d0.cols[0].thumb?.l} card.r=${d0.cols[0].cardR}`
      )

      /* 判据 1：同一列，滑块出现 / 不出现时卡宽必须相同。
         把舞台撑高到内容装得下 → 不再溢出、滑块消失，再量一次。 */
      console.log('\n--- 同一列：溢出（有滑块）vs 撑高不溢出（无滑块）---')
      await page.screenshot({ path: path.join(OUT, 'scroll-on.png'), fullPage: true })
      await page.evaluate(() => {
        document.getElementById('stage').style.height = '2400px'
      })
      await new Promise((r) => setTimeout(r, 250))
      await page.screenshot({ path: path.join(OUT, 'scroll-off.png'), fullPage: true })
      const dTall = await page.evaluate(measureSrc)
      chk(
        dTall.cols[0].hasOverflow === false && dTall.cols[0].thumbShown === false,
        '撑高后确实不再溢出、滑块消失',
        `overflow=${dTall.cols[0].hasOverflow} thumb=${dTall.cols[0].thumbShown}`
      )
      chk(
        d0.cols[0].cardW === dTall.cols[0].cardW,
        '卡宽不随滚动条出现而变',
        `有滑块 ${d0.cols[0].cardW} / 无滑块 ${dTall.cols[0].cardW}`
      )
      chk(
        dTall.cols.every((c) => c.symDiff !== null && c.symDiff <= 1),
        '撑高后左右仍对称',
        dTall.cols.map((c) => `${c.name}=${c.gapL}/${c.gapR}`).join(' / ')
      )
      await page.evaluate(() => {
        document.getElementById('stage').style.height = '640px'
      })
      await new Promise((r) => setTimeout(r, 250))

      /* 交互：滑块拖动 / 滚轮 / 键盘。三者都只验「真的滚了」，不验像素位移。 */
      console.log('\n--- 滚动条可用性 ---')
      const thumbBox = await page.evaluate(() => {
        const t = document.querySelector('.bd__colbody__thumb')
        const r = t.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })
      await page.mouse.move(thumbBox.x, thumbBox.y)
      await page.mouse.down()
      await page.mouse.move(thumbBox.x, thumbBox.y + 40, { steps: 6 })
      await page.mouse.up()
      const dDrag = await page.evaluate(measureSrc)
      chk(dDrag.cols[0].scrollTop > 0, '拖滑块能滚动', `scrollTop=${dDrag.cols[0].scrollTop}`)

      /* 键盘：滚动层有 `tabIndex=0`，焦点给它之后靠原生键盘滚动（不另写 keydown 处理）。
         无头下也量得出（实测方向键 scrollTop=40）。 */
      await page.evaluate(() => {
        document.querySelector('.bd__colbody__scroller').scrollTop = 0
      })
      await page.focus('.bd__colbody__scroller')
      await page.keyboard.press('ArrowDown')
      await new Promise((r) => setTimeout(r, 150))
      const dKey = await page.evaluate(measureSrc)
      chk(dKey.cols[0].scrollTop > 0, '键盘（方向键）能滚', `scrollTop=${dKey.cols[0].scrollTop}`)

      await page.evaluate(() => {
        document.querySelector('.bd__colbody__scroller').scrollTop = 0
      })
      const colBox = await page.evaluate(() => {
        const c = document.querySelector('.bd__card').getBoundingClientRect()
        return { x: c.left + c.width / 2, y: c.top + c.height / 2 }
      })
      await page.mouse.move(colBox.x, colBox.y)
      /* 无头下 `move` 与 `wheel` 之间不给一帧，滚轮事件偶尔落在还没切换的命中目标上（scrollTop 恒 0）：
         先让指针停一帧再滚；仍为 0 就重试一次（实测 5 跑里 1 次抖，补上后 3/3 稳）。 */
      await new Promise((r) => setTimeout(r, 80))
      await page.mouse.wheel({ deltaY: 200 })
      await new Promise((r) => setTimeout(r, 250))
      let dWheel = await page.evaluate(measureSrc)
      if (dWheel.cols[0].scrollTop === 0) {
        await page.mouse.wheel({ deltaY: 200 })
        await new Promise((r) => setTimeout(r, 300))
        dWheel = await page.evaluate(measureSrc)
      }
      chk(dWheel.cols[0].scrollTop > 0, '滚轮能滚', `scrollTop=${dWheel.cols[0].scrollTop}`)

      /* ③ 左右留白量值图：把量到的两个数直接写在列体上，图能自查。
         先 blur：上面键盘那步把焦点留在滚动层上，`:focus-visible` 的蓝色光圈会跟着进图，干扰判读。 */
      await page.evaluate(() => document.activeElement?.blur())
      await page.evaluate(() => {
        const cols = [...document.querySelectorAll('.bd__col')]
        for (const col of cols) {
          const body = col.querySelector('.bd__colbody')
          const card = body.querySelector('.bd__card')
          const br = body.getBoundingClientRect()
          const kr = card.getBoundingClientRect()
          const tag = (val, x, color) => {
            const el = document.createElement('div')
            el.textContent = val
            el.style.cssText = `position:fixed;left:${x}px;top:${br.top + 4}px;font:600 12px/1 monospace;color:${color};z-index:9999;background:#fff;padding:1px 3px;border-radius:3px`
            document.body.appendChild(el)
          }
          tag('L=' + Math.round(kr.left - br.left), br.left + 2, '#c00')
          tag('R=' + Math.round(br.right - kr.right), br.right - 44, '#06c')
        }
        document.querySelector('.bd__colbody__scroller').scrollTop = 0
      })
      await new Promise((r) => setTimeout(r, 200))
      await page.screenshot({ path: path.join(OUT, 'gaps.png'), fullPage: true })

      /* 窄视口：判据 2、3 必须仍成立。 */
      console.log('\n--- 窄视口 500px ---')
      await page.setViewport({ width: 500, height: 620, deviceScaleFactor: 2 })
      await new Promise((r) => setTimeout(r, 350))
      const dNarrow = await page.evaluate(measureSrc)
      chk(
        dNarrow.cols.every((c) => c.symDiff !== null && c.symDiff <= 1),
        '窄视口左右仍对称（≤1px）',
        dNarrow.cols.map((c) => `${c.name}=${c.gapL}/${c.gapR}`).join(' / ')
      )
      chk(
        new Set(dNarrow.cols.map((c) => c.cardW)).size === 1,
        '窄视口三列卡宽仍一致',
        dNarrow.cols.map((c) => `${c.name}=${c.cardW}`).join(' / ')
      )
    } else {
      /* 反向验证：把舞台撑高再量，卡宽在「有原生条」时必然变窄，判据 1/2 应红。 */
      await page.screenshot({ path: path.join(OUT, 'break.png'), fullPage: true })
      const before = d0.cols[0].cardW
      await page.evaluate(() => {
        document.getElementById('stage').style.height = '2400px'
      })
      await new Promise((r) => setTimeout(r, 250))
      const dTall = await page.evaluate(measureSrc)
      const after = dTall.cols[0].cardW
      const asym = d0.cols.filter((c) => c.symDiff !== null && c.symDiff > 1)
      console.log('\n--- 反向验证（原生滚动条可见且占宽）---')
      chk(d0.cols.some((c) => c.scNativeBar > 0), '原生条真的占宽了', d0.cols.map((c) => `${c.name}=${c.scNativeBar}`).join(' / '))
      chk(before !== after, '判据 1 能红：卡宽随滚动条出现而变', `有滑块 ${before} / 无滑块 ${after}`)
      chk(asym.length > 0, '判据 2 能红：左右留白不对称', asym.map((c) => `${c.name}=${c.gapL}/${c.gapR}`).join(' / '))
    }

    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK) {
      console.log('截图：' + ['cols.png', 'scroll-on.png', 'scroll-off.png', 'gaps.png'].map((f) => path.join(OUT, f)).join('\n      '))
    }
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