/*
 * 看板列滚动条**可见度**取证（#26）：滑块静止淡、进本列才实、底部 24px 渐隐、到底去掉渐隐。
 *
 * 与 `shoot-board-col-width.cjs` 的分工：
 *   那边验 #21「滚动条不挤压卡片宽度」（overlay 滑块不占布局宽度）；
 *   这边验 #26「滑块更不显眼 + 底部渐隐」。两者同用一套舞台（真 `BoardColumnView` + 真 CSS），
 *   但判据对象不同，故单列一个脚本。
 *
 * ## 判据（每条都可红）
 *   1. 静止态滑块 computed opacity ≈ 0.35（从**计算样式**读，不读源码里的数字）
 *   2. 鼠标进入某一列 → 只该列 opacity=1，兄弟溢出列仍 ≈0.35
 *   3. 滚到底 → `data-at-bottom` 为真，且 mask-image 为 none（最后一张卡不被吃掉下沿）
 *   4. 滚到中间 → 无 `data-at-bottom`，mask-image 是含 `linear-gradient` 的渐变
 *   5. 不溢出列：滑块轨道 display:none，且无渐隐（data-at-bottom 恒真）
 *   6. 拖动滑块时保持不透明（拖拽中不能淡回去）
 *   7. 幂等：同一 scrollTop 连算两次，`--thumb-y` 相同
 *   8. 深色主题下静止态仍淡、悬停仍实
 *   9. forced-colors: active → 不靠透明度，opacity 退回 1
 *
 * ## 反向验证（`--break`）
 *   注入 `.bd__colbody__thumb{opacity:1!important}` → 判据 1 必须红；
 *   滚到底后手动清掉 `data-at-bottom` → 判据 3 必须红。
 *
 * ## 必须真 CSS
 *   把 tokens/app/redesign/board 四个 CSS 原文拼进 `<style>`。用空 CSS 的 browser-run 会让
 *   所有 token 变透明，判 opacity/mask 全是假绿。
 *
 * 用法：
 *   node .deva/qa/check-board-scroll-fade.cjs            # 正常跑（应全绿）
 *   node .deva/qa/check-board-scroll-fade.cjs --break    # 反向（判据 1、3 必须红）
 * 产物：.deva/qa/dist/board-scroll-fade/{static,hover,dark,break}.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-scroll-fade')
const BREAK = process.argv.includes('--break')

const CSS = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('redesign/board.css')]

const card = (i, column) => ({
  id: column + i,
  seq: 100 + i,
  title: '第 ' + i + ' 张卡，把这一列撑到出纵向滚动条，用来看滑块与底部渐隐',
  kind: 'req',
  column,
  draft: false,
  creator: { id: 'ai', name: 'AI' },
  comments: [],
  decisions: [],
  updatedAt: Date.now(),
  createdAt: Date.now()
})

const MANY_A = Array.from({ length: 12 }, (_, i) => card(i + 1, 'clarify'))
const MANY_B = Array.from({ length: 12 }, (_, i) => card(i + 1, 'clarified'))
const ONE = [card(99, 'planned')]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardColumnView } from ${JSON.stringify(R('redesign/BoardColumnView.tsx').split(path.sep).join('/'))}

const MANY_A = ${JSON.stringify(MANY_A)}
const MANY_B = ${JSON.stringify(MANY_B)}
const ONE = ${JSON.stringify(ONE)}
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
      <div id="stage" className="bd__cols" style={{ ['--bd-col-w']: '240px', height: 640, flex: 'none', minHeight: 0 }}>
        <Col cards={MANY_A} column="clarify" />
        <Col cards={MANY_B} column="clarified" />
        <Col cards={ONE} column="planned" />
      </div>
    </main>
  )
}
createRoot(document.getElementById('root')).render(<Stage />)
`

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrollfade-'))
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

/* 读每列的可见度状态：滑块 computed opacity / 轨道是否隐藏 / scroller 的 mask 与 data-at-bottom。 */
function probeSrc() {
  const cols = [...document.querySelectorAll('.bd__col')].map((col) => {
    const body = col.querySelector('.bd__colbody')
    const sc = col.querySelector('.bd__colbody__scroller')
    const rail = col.querySelector('.bd__colbody__rail')
    const thumb = col.querySelector('.bd__colbody__thumb')
    const cs = thumb ? getComputedStyle(thumb) : null
    const scs = getComputedStyle(sc)
    const max = sc.scrollHeight - sc.clientHeight
    return {
      name: col.querySelector('.bd__colname')?.textContent,
      overflow: max > 1,
      thumbOpacity: cs ? +(+cs.opacity).toFixed(2) : null,
      thumbBg: cs ? cs.backgroundColor : null,
      railHidden: rail ? getComputedStyle(rail).display === 'none' : null,
      atTop: sc.hasAttribute('data-at-top'),
      atBottom: sc.hasAttribute('data-at-bottom'),
      mask: scs.maskImage || scs.webkitMaskImage,
      scrollTop: Math.round(sc.scrollTop),
      max: Math.round(max),
      thumbY: rail ? parseInt(getComputedStyle(rail).getPropertyValue('--thumb-y') || '0', 10) : null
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
  /* 默认 headful 但窗口离屏（只挪坐标、不动布局度量），不再弹到桌面；要无头时置 QA_HEADLESS=1。 */
  const browser = await launchQaBrowser(puppeteer, {
    label: 'check-board-scroll-fade',
    executablePath: chrome,
    /* headful：原生条在 headless 恒为覆盖式，且 :hover / forced-colors 的真机行为跟真窗口一致，
       截图也要能落给人看。 */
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
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const moveAway = async () => {
    await page.mouse.move(2, 2)
    await sleep(220)
  }
  const bodyCenter = async (i) =>
    page.evaluate((idx) => {
      const b = document.querySelectorAll('.bd__colbody')[idx].getBoundingClientRect()
      return { x: b.left + b.width / 2, y: b.top + b.height / 2 }
    }, i)

  let page
  try {
    page = await browser.newPage()
    await page.setViewport({ width: 820, height: 900, deviceScaleFactor: 2 })
    await page.goto(url, { waitUntil: 'networkidle0' })
    await page.waitForSelector('.bd__card')
    await moveAway()

    const d0 = await page.evaluate(probeSrc)
    /* 渐隐判据：computed mask 用 rgba(0,0,0,0) 表示 transparent（Chrome 会把关键字归一成 rgb 形式），
       所以两端都得认这两种写法。 */
    const hasTopFade = (m) => /^linear-gradient\(\s*(?:transparent|rgba\(0,\s*0,\s*0,\s*0\))/.test(m || '')
    const hasBottomFade = (m) => /(?:transparent|rgba\(0,\s*0,\s*0,\s*0\))\s*\)\s*$/.test((m || '').trim())
    console.log('\n--- 基线（左/中列 12 张卡溢出，右列 1 张不溢出）---')
    chk(d0.cols.length === 3, '三列都渲染出来', `n=${d0.cols.length}`)
    chk(d0.cols[0].overflow && d0.cols[1].overflow, '左、中列真的溢出')
    chk(d0.cols[2].overflow === false, '右列不溢出')

    if (BREAK) {
      /* 反向验证：把滑块强行不透明（旧形态）→ 判据 1 必须红。 */
      await page.evaluate(() => {
        const st = document.createElement('style')
        st.textContent = '.bd__colbody__thumb{opacity:1 !important}'
        document.head.appendChild(st)
      })
      await sleep(200)
      const db = await page.evaluate(probeSrc)
      await page.screenshot({ path: path.join(OUT, 'break.png'), fullPage: true })
      console.log('\n--- 反向验证（滑块常驻不透明 / 清掉 data-at-bottom）---')
      chk(db.cols[0].thumbOpacity > 0.9, '反向前提：注入后滑块确实变实', `opacity=${db.cols[0].thumbOpacity}`)
      chk(
        !(db.cols[0].thumbOpacity <= 0.5),
        '判据 1 能红：静止态 opacity≈0.35 在常驻不透明下不成立',
        `实测 ${db.cols[0].thumbOpacity}`
      )
      /* 判据 3 反向：把「到底去掉渐隐」那条 CSS 规则覆盖掉（等价于删掉 data-at-bottom 判据）。
         不能靠手摘属性——MutationObserver 会立刻把它补回来（这是对的行为），反证会假红。 */
      await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
        sc.scrollTop = sc.scrollHeight
      })
      await sleep(200)
      const atBot = await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
        return { atBottom: sc.hasAttribute('data-at-bottom'), mask: getComputedStyle(sc).maskImage }
      })
      chk(
        atBot.atBottom && (atBot.mask === 'none' || !/(?:transparent|rgba\(0,\s*0,\s*0,\s*0\))\s*\)\s*$/.test(atBot.mask)),
        '反向前提：到底时本来没有底部渐隐',
        `mask=${atBot.mask}`
      )
      await page.evaluate(() => {
        const st = document.createElement('style')
        st.textContent =
          '.bd__colbody__scroller[data-at-bottom]{-webkit-mask-image:linear-gradient(to bottom,#000 calc(100% - 24px),transparent) !important;mask-image:linear-gradient(to bottom,#000 calc(100% - 24px),transparent) !important}'
        document.head.appendChild(st)
      })
      await sleep(120)
      const leaked = await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
        return getComputedStyle(sc).maskImage
      })
      chk(
        /(?:transparent|rgba\(0,\s*0,\s*0,\s*0\))\s*\)\s*$/.test(leaked.trim()),
        '判据 3 能红：去掉「到底去渐隐」后，底部渐隐重新出现',
        `mask=${leaked.slice(0, 60)}`
      )

      /* 判据 2 反向：覆盖掉 `[data-at-top]` 那条（到顶只留底部渐隐）→ 到顶时顶部渐隐还在，判据 2 必红。 */
      await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
        sc.scrollTop = 0
      })
      await sleep(200)
      await page.evaluate(() => {
        const st = document.createElement('style')
        st.textContent =
          '.bd__colbody__scroller[data-at-top]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 24px,#000 calc(100% - 24px),transparent) !important;mask-image:linear-gradient(to bottom,transparent,#000 24px,#000 calc(100% - 24px),transparent) !important}'
        document.head.appendChild(st)
      })
      await sleep(120)
      const topLeak = await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
        return { atTop: sc.hasAttribute('data-at-top'), mask: getComputedStyle(sc).maskImage }
      })
      chk(
        topLeak.atTop && /^linear-gradient\(\s*(transparent|rgba\(0,\s*0,\s*0,\s*0\))/.test(topLeak.mask),
        '判据 2 能红：覆盖 [data-at-top] 后，到顶仍有顶部渐隐',
        `mask=${topLeak.mask.slice(0, 46)}`
      )

      /* 判据 4 反向：覆盖掉 `[data-at-top][data-at-bottom]` 那条 → 不溢出列也会冒出渐变，判据 4 必红。 */
      await page.evaluate(() => {
        const st = document.createElement('style')
        st.textContent =
          '.bd__colbody__scroller[data-at-top][data-at-bottom]{-webkit-mask-image:linear-gradient(to bottom,transparent,#000 24px,#000 calc(100% - 24px),transparent) !important;mask-image:linear-gradient(to bottom,transparent,#000 24px,#000 calc(100% - 24px),transparent) !important}'
        document.head.appendChild(st)
      })
      await sleep(120)
      const emptyLeak = await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[2]
        return {
          atTop: sc.hasAttribute('data-at-top'),
          atBottom: sc.hasAttribute('data-at-bottom'),
          mask: getComputedStyle(sc).maskImage
        }
      })
      chk(
        emptyLeak.atTop && emptyLeak.atBottom && /linear-gradient/.test(emptyLeak.mask),
        '判据 4 能红：覆盖 [data-at-top][data-at-bottom] 后，不溢出列也出现渐隐',
        `mask=${emptyLeak.mask.slice(0, 46)}`
      )
    } else {
      /* 1. 静止态 opacity ≈ 0.35 */
      chk(
        d0.cols[0].thumbOpacity !== null && Math.abs(d0.cols[0].thumbOpacity - 0.35) <= 0.06,
        '静止态滑块 computed opacity ≈ 0.35',
        `opacity=${d0.cols[0].thumbOpacity}`
      )
      /* 4. 顶部/中间：无 data-at-bottom，mask 是渐变 */
      chk(
        d0.cols[0].atBottom === false && /linear-gradient/.test(d0.cols[0].mask),
        '在顶部时底部渐隐存在（mask 是 linear-gradient）',
        `atBottom=${d0.cols[0].atBottom} mask=${(d0.cols[0].mask || '').slice(0, 36)}`
      )
      /* 5. 不溢出列：轨道隐藏且无渐隐 */
      chk(
        d0.cols[2].railHidden === true && d0.cols[2].atTop === true && d0.cols[2].atBottom === true && d0.cols[2].mask === 'none',
        '不溢出列：滑块轨道 display:none，两个 data 属性都为真、mask=none',
        `railHidden=${d0.cols[2].railHidden} atTop=${d0.cols[2].atTop} atBottom=${d0.cols[2].atBottom} mask=${d0.cols[2].mask}`
      )
      await page.screenshot({ path: path.join(OUT, 'static.png'), fullPage: true })
      /* 滑块只有 4px，整页缩略看不出 0.35 是否「还看得见」。把第一列右缘（轨道+滑块）放大截一张。 */
      const clipThumb = async (file) => {
        const b = await page.evaluate(() => {
          const r = document.querySelectorAll('.bd__colbody')[0].getBoundingClientRect()
          return { x: r.right - 24, y: r.top, w: 24, h: Math.min(360, r.height) }
        })
        await page.screenshot({
          path: path.join(OUT, file),
          clip: { x: b.x, y: b.y, width: b.w, height: b.h }
        })
      }
      await clipThumb('thumb-static.png')

      /* 2. 悬停左列 → 只左列变实，中列不变 */
      const a = await bodyCenter(0)
      await page.mouse.move(a.x, a.y)
      await sleep(260)
      const dHover = await page.evaluate(probeSrc)
      await page.screenshot({ path: path.join(OUT, 'hover.png'), fullPage: true })
      await clipThumb('thumb-hover.png')
      chk(dHover.cols[0].thumbOpacity === 1, '悬停左列 → 左列滑块 opacity=1', `opacity=${dHover.cols[0].thumbOpacity}`)
      chk(
        Math.abs(dHover.cols[1].thumbOpacity - 0.35) <= 0.06,
        '兄弟中列不受影响（仍 ≈0.35）',
        `opacity=${dHover.cols[1].thumbOpacity}`
      )
      /* 8. 移开后回到淡 */
      await moveAway()
      const dAway = await page.evaluate(probeSrc)
      chk(Math.abs(dAway.cols[0].thumbOpacity - 0.35) <= 0.06, '鼠标离开后回到 ≈0.35', `opacity=${dAway.cols[0].thumbOpacity}`)

      /* 3. 滚到底 → data-at-bottom 真、mask=none */
      await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
        sc.scrollTop = sc.scrollHeight
      })
      await sleep(220)
      const dBot = await page.evaluate(probeSrc)
      chk(
        dBot.cols[0].atBottom === true && dBot.cols[0].atTop === false && !hasBottomFade(dBot.cols[0].mask),
        '滚到底 → data-at-bottom 真，底部渐隐已去掉（mask 终点是 #000，最后一张卡不被吃角）',
        `atTop=${dBot.cols[0].atTop} atBottom=${dBot.cols[0].atBottom} mask=${(dBot.cols[0].mask || '').slice(0, 80)}`
      )
      /* 4. 回到中间 → 渐隐恢复 */
      await page.evaluate(() => {
        const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
        sc.scrollTop = Math.round((sc.scrollHeight - sc.clientHeight) / 2)
      })
      await sleep(220)
      const dMid = await page.evaluate(probeSrc)
      chk(
        dMid.cols[0].atBottom === false && /linear-gradient/.test(dMid.cols[0].mask),
        '滚到中间 → 无 data-at-bottom，mask 渐变恢复',
        `atBottom=${dMid.cols[0].atBottom}`
      )
      /* 新增（#26 追加）：四态里的「中间」——上下两段渐隐都在 */
      chk(
        dMid.cols[0].atTop === false && hasTopFade(dMid.cols[0].mask) && hasBottomFade(dMid.cols[0].mask),
        '中间位置：顶部与底部两段渐隐同时存在',
        `mask=${(dMid.cols[0].mask || '').slice(0, 90)}`
      )
      await page.screenshot({ path: path.join(OUT, 'mid.png'), fullPage: true })
      /* 新增：滚到顶 → data-at-top 真，mask 起点是 #000（不再有顶部渐隐），终点仍 transparent */
      await page.evaluate(() => {
        document.querySelectorAll('.bd__colbody__scroller')[0].scrollTop = 0
      })
      await sleep(220)
      const dTop = await page.evaluate(probeSrc)
      chk(
        dTop.cols[0].atTop === true && dTop.cols[0].atBottom === false,
        '滚到顶 → data-at-top 真、data-at-bottom 假',
        `atTop=${dTop.cols[0].atTop} atBottom=${dTop.cols[0].atBottom}`
      )
      chk(
        !hasTopFade(dTop.cols[0].mask) && hasBottomFade(dTop.cols[0].mask),
        '滚到顶 → 无顶部渐隐（mask 起点是 #000）、只留底部渐隐',
        `mask=${(dTop.cols[0].mask || '').slice(0, 90)}`
      )
      await page.screenshot({ path: path.join(OUT, 'top.png'), fullPage: true })
      /* 新增：滚到底已有 dBot，补一条「终点不是 transparent」→ 顶部那段仍在 */
      chk(
        hasTopFade(dBot.cols[0].mask) && !hasBottomFade(dBot.cols[0].mask),
        '滚到底 → 有顶部渐隐（mask 终点是 #000），底部渐隐已去掉',
        `mask=${(dBot.cols[0].mask || '').slice(0, 90)}`
      )
      /* 7. 幂等：同一 scrollTop 连设两次，--thumb-y 与两个 data 属性都相同 */
      const snap = () =>
        page.evaluate(() => {
          const sc = document.querySelectorAll('.bd__colbody__scroller')[0]
          sc.scrollTop = 120
          sc.dispatchEvent(new Event('scroll'))
          const rail = document.querySelectorAll('.bd__colbody__rail')[0]
          return {
            y: parseInt(getComputedStyle(rail).getPropertyValue('--thumb-y') || '0', 10),
            atTop: sc.hasAttribute('data-at-top'),
            atBottom: sc.hasAttribute('data-at-bottom')
          }
        })
      const s1 = await snap()
      const s2 = await snap()
      chk(
        s1.y === s2.y && s1.atTop === s2.atTop && s1.atBottom === s2.atBottom,
        '幂等：同一 scrollTop 连算两次 --thumb-y 与两个 data 属性都相同',
        `${JSON.stringify(s1)} / ${JSON.stringify(s2)}`
      )

      /* 6. 拖动滑块时保持不透明 */
      await page.evaluate(() => {
        document.querySelectorAll('.bd__colbody__scroller')[0].scrollTop = 0
      })
      await sleep(150)
      const tb = await page.evaluate(() => {
        const t = document.querySelectorAll('.bd__colbody__thumb')[0]
        const r = t.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })
      await page.mouse.move(tb.x, tb.y)
      await page.mouse.down()
      await page.mouse.move(tb.x, tb.y + 30, { steps: 5 })
      await sleep(150)
      const dDrag = await page.evaluate(probeSrc)
      await page.mouse.up()
      chk(dDrag.cols[0].thumbOpacity === 1, '拖动滑块时保持不透明', `opacity=${dDrag.cols[0].thumbOpacity}`)

      /* 8b. 深色主题：静止淡、悬停实 */
      await moveAway()
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
      await sleep(150)
      const dDark = await page.evaluate(probeSrc)
      chk(
        Math.abs(dDark.cols[0].thumbOpacity - 0.35) <= 0.06 && dDark.cols[0].thumbBg !== 'rgba(0, 0, 0, 0)',
        '深色主题：静止态仍 ≈0.35 且有可见底色',
        `opacity=${dDark.cols[0].thumbOpacity} bg=${dDark.cols[0].thumbBg}`
      )
      await page.screenshot({ path: path.join(OUT, 'dark.png'), fullPage: true })
      await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
      await sleep(120)

      /* 9. forced-colors: active → opacity 退回 1 */
      await page.emulateMediaFeatures([{ name: 'forced-colors', value: 'active' }])
      await sleep(200)
      const dHC = await page.evaluate(probeSrc)
      await page.emulateMediaFeatures([])
      chk(dHC.cols[0].thumbOpacity === 1, 'forced-colors: active 下 opacity 退回 1（不靠透明度）', `opacity=${dHC.cols[0].thumbOpacity}`)

      /* 窗口拉窄：滑块位置仍正确（--thumb-y 有值、轨道在右侧留白内） */
      await page.setViewport({ width: 520, height: 700, deviceScaleFactor: 2 })
      await sleep(300)
      const dNarrow = await page.evaluate(probeSrc)
      chk(
        dNarrow.cols[0].overflow === true && dNarrow.cols[0].railHidden === false && typeof dNarrow.cols[0].thumbY === 'number',
        '窗口拉窄后滑块仍在（位置由 ResizeObserver 重算）',
        `thumbY=${dNarrow.cols[0].thumbY}`
      )
    }

    console.log(`\n结论${BREAK ? '[反向验证（期望红）]' : '[正常]'}：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK) {
      console.log('截图：' + ['static.png', 'hover.png', 'mid.png', 'top.png', 'dark.png'].map((f) => path.join(OUT, f)).join('\n      '))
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
