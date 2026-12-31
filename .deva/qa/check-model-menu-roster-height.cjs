#!/usr/bin/env node
/**
 * 输入框模型下拉里「模型总览」入口行（`.cf-mp__roster`）的高度判据（2026-12-31，用户截图反馈）。
 *
 *   缺陷（修前实测，真机 CDP + dev-mock）：`.model-pick__menu.cf-mp__menu` 是列向 flex，
 *   列表 `.cf-mp__list` 是 `flex: 1; min-height: 0`。模型多到撑满菜单上限（460px）时，
 *   flex 收缩按内容大小分摊到兄弟节点，`.cf-mp__roster`（默认 `flex-shrink: 1`、`min-height: auto`）
 *   被压到 min-content ≈ 16.6px（应 32px）：文字贴着上边框、底部留白消失。
 *   模型少（列表不溢出）时才是 32px —— 所以只看「无模型 / 少模型」看不出问题。
 *
 * 断言（headless Chrome + dev-mock 假桥，真实组件树 + 计算样式 + 几何）：
 *   R0 dev-mock 默认（模型少、不溢出）：入口行 32px
 *   R1 列表撑满菜单上限（复制服务商组直到溢出）：入口行仍是 32px（修前 17px → 红）
 *   R2 溢出时菜单仍限高 460px 且列表可滚（不是把菜单撑高换来的 32px）
 *   R3 溢出时列表滚到底，入口行不被菜单裁掉：roster.bottom ≤ menu.bottom − 6（1px 边框 + 5px 内边距）
 *   R4 空模型（换成 `.model-pick__empty`）：入口行 32px
 *   R5 单组一行：入口行 32px
 *   R6 分隔线仍在：border-top 1px solid，且 roster.top 与 list.bottom 相接（差 ≤ 0.5px）
 *   R7 入口行自身文字不被裁：scrollHeight ≤ clientHeight + 1，无横向溢出
 *   R9–R12 对齐上方真实模型项（.model-pick__item：13px、padding 7px 8px、高 ~32px、文字左缘 8px），
 *     菜单四态（默认 / 列表撑满 460 上限 / 单组一行 / 空模型）各一遍：
 *     R9 字号 13px、文案行高同高（修前 12px / 16px → 红）
 *     R10 四边内边距 7px 8px（修前 0 12px → 红）
 *     R11 总高与模型项差 ≤ 1px（溢出态修前 17px → 红）
 *     R12 入口图标左缘对齐模型项文字左缘（同为 8px；修前图标在 12px → 红）
 *   R8 全程无 pageerror / console error
 *
 * 反向注入：
 *   `--break=roster-old`：入口行整段退回修前（`flex-shrink: 1`、`width: 100%`、`padding: 0 12px`、`font-size: 12px`）
 *     → R1（溢出被压到 ~17px）、R9、R10、R11（溢出态高度 17px 对不上模型项）、R12、E1、E2 应转红；
 *     R0/R4/R5 不溢出本来就 32，不要求红。
 *     注：竖向 padding 7px 本身也把 min-content 抬到 32px，所以单撤 `flex: none` 压不下去，必须连 padding 一起退。
 *   `--break=roster-inset`：只撤满宽贴边（`width: 100%`、无负外边距）→ E1、E2 应转红，其余全绿。
 *
 * 用法：
 *   node .deva/qa/check-model-menu-roster-height.cjs
 *   node .deva/qa/check-model-menu-roster-height.cjs --break=roster-old
 *   node .deva/qa/check-model-menu-roster-height.cjs --break=roster-inset
 * 退出码：0 全通过（注入模式 = 该红的都红了且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SHOTS = path.join(REPO, '.deva', 'design', 'shots')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAK_ANCHOR = {
  /* 入口行整段退回「修高度 + 对齐 + 贴边」之前：可被 flex 压缩 + 0 12px / 12px 字号 + inset 在菜单内边距里。 */
  'roster-old': {
    file: 'renderer/src/redesign/model-panel.css',
    edits: [
      { from: '  flex: none;\n  align-items: center;', to: '  flex-shrink: 1;\n  align-items: center;' },
      { from: '  align-self: stretch;\n  width: auto;\n  margin: 0 -5px -5px;', to: '  width: 100%;' },
      {
        from:
          '  padding: 7px 8px;\n  border: 0;\n  border-top: 1px solid var(--border);\n  background: var(--bg-elevated);\n  color: var(--fg-muted);\n  font-size: 13px;',
        to:
          '  padding: 0 var(--space-3);\n  border: 0;\n  border-top: 1px solid var(--border);\n  background: var(--bg-elevated);\n  color: var(--fg-muted);\n  font-size: 12px;'
      }
    ]
  },
  /* 只撤「满宽贴边」（保留高度与字号 / 内边距修正）：退回 width 100%、无负外边距。 */
  'roster-inset': {
    file: 'renderer/src/redesign/model-panel.css',
    edits: [{ from: '  align-self: stretch;\n  width: auto;\n  margin: 0 -5px -5px;', to: '  width: 100%;' }]
  }
}
const BREAK_WANT = {
  'roster-old': ['R1', 'R9', 'R10', 'R11', 'R12', 'E1', 'E2'],
  'roster-inset': ['E1', 'E2']
}
if (BREAK && !BREAK_ANCHOR[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAK_ANCHOR).join(' / ')}）`)
  process.exit(1)
}

const results = []
const anchorHits = []
const check = (id, label, fn) => {
  let p
  try {
    p = fn()
  } catch (e) {
    p = ['断言抛错：' + (e && e.message)]
  }
  const ok = p === true || (Array.isArray(p) && p.length === 0)
  results.push({ id, label, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${id} ${label}`)
  if (!ok) for (const x of Array.isArray(p) ? p : [String(p)]) console.log('       → ' + x)
}

const SHOT = process.env.NO_SHOT !== '1'
const H_ROW = 32
const near = (a, b, tol = 0.5) => Math.abs(a - b) <= tol

async function main() {
  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].find((p) => fs.existsSync(p))
  if (!chromePath) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))

  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-menu-roster-'))
  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      if (!BREAK) return
      const a = BREAK_ANCHOR[BREAK]
      b.onLoad({ filter: /\.(ts|tsx|css)$/ }, (args) => {
        const norm = args.path.replace(/\\/g, '/')
        if (!norm.endsWith('/' + a.file)) return null
        let src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        for (const e of a.edits) {
          const hits = src.split(e.from).length - 1
          anchorHits.push({ file: a.file, hits })
          if (hits !== 1)
            throw new Error(`--break=${BREAK} 锚点在 ${a.file} 命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(e.from.slice(0, 60))}`)
          src = src.replace(e.from, () => e.to)
        }
        return { contents: src, loader: 'css' }
      })
    }
  }

  await esbuild.build({
    plugins: [breakPlugin],
    entryPoints: [path.join(SRC, 'renderer/src/main.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(uiDir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' }
  })
  fs.writeFileSync(
    path.join(uiDir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./app.css">',
      '</head><body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )

  const browser = await launchQaBrowser(puppeteer, { label: 'menu-roster', executablePath: chromePath, args: ['--no-sandbox'] })
  const errs = []
  let f = {}
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => errs.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console: ' + m.text())
    })
    await page.setViewport({ width: 1440, height: 900 })
    await page.goto('file:///' + path.join(uiDir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await sleep(1800)

    // 打开输入框模型贴片的下拉菜单
    await page.evaluate(() => document.querySelector('.cf-mp__model')?.click())
    await page.waitForSelector('.cf-mp__menu .cf-mp__roster', { timeout: 8000 })
    await sleep(300)

    /** 量当前菜单里入口行 / 列表 / 菜单的几何与计算样式。 */
    const measure = () =>
      page.evaluate(() => {
        const menu = document.querySelector('.cf-mp__menu')
        const roster = menu.querySelector('.cf-mp__roster')
        const list = menu.querySelector('.cf-mp__list')
        const empty = menu.querySelector('.model-pick__empty')
        const box = (el) => {
          const b = el.getBoundingClientRect()
          return {
            t: +b.top.toFixed(1),
            b: +b.bottom.toFixed(1),
            l: +b.left.toFixed(1),
            r: +b.right.toFixed(1),
            h: +b.height.toFixed(1),
            w: +b.width.toFixed(1)
          }
        }
        const cs = getComputedStyle(roster)
        const icon = roster.querySelector('svg')
        const label = roster.querySelector('span')
        /* 对照：上方第一个真实模型项（.model-pick__item），入口行要跟它同字号 / 同内边距 / 同高。 */
        const item = menu.querySelector('.model-pick__list .model-pick__item') || menu.querySelector('.model-pick__item')
        const ics = item ? getComputedStyle(item) : null
        const name = item ? item.querySelector('.model-pick__name') : null
        const off = (el, base) => (el ? +(el.getBoundingClientRect().left - base.getBoundingClientRect().left).toFixed(1) : null)
        const vOff = (el, base) => (el ? +(el.getBoundingClientRect().top - base.getBoundingClientRect().top).toFixed(1) : null)
        const textBox = (el, base) =>
          el ? { h: +el.getBoundingClientRect().height.toFixed(1), top: vOff(el, base), left: off(el, base) } : null
        return {
          menu: { ...box(menu), maxH: getComputedStyle(menu).maxHeight, sh: menu.scrollHeight },
          roster: {
            ...box(roster),
            flex: cs.flex,
            cssH: cs.height,
            scrollH: roster.scrollHeight,
            clientH: roster.clientHeight,
            scrollW: roster.scrollWidth,
            clientW: roster.clientWidth,
            borderTop: cs.borderTopWidth + ' ' + cs.borderTopStyle,
            text: (roster.textContent || '').trim(),
            font: cs.fontSize,
            padT: cs.paddingTop,
            padR: cs.paddingRight,
            padB: cs.paddingBottom,
            padL: cs.paddingLeft,
            iconLeft: off(icon, roster),
            labelLeft: off(label, roster),
            label: textBox(label, roster)
          },
          item: item
            ? {
                h: +item.getBoundingClientRect().height.toFixed(1),
                font: ics.fontSize,
                padT: ics.paddingTop,
                padR: ics.paddingRight,
                padB: ics.paddingBottom,
                padL: ics.paddingLeft,
                name: textBox(name, item)
              }
            : null,
          list: list ? { ...box(list), sh: list.scrollHeight, ch: list.clientHeight } : null,
          empty: empty ? box(empty) : null,
          groups: menu.querySelectorAll('.cf-mp__group').length
        }
      })

    f.normal = await measure()

    // 把列表塞到溢出菜单上限：复制现有的服务商组
    f.overflow = await page.evaluate((targetH) => {
      const menu = document.querySelector('.cf-mp__menu')
      const list = menu.querySelector('.cf-mp__list')
      const groups = [...list.querySelectorAll('.cf-mp__group')]
      if (!groups.length) return { err: '列表里没有服务商组' }
      const clone = (g) => {
        const c = g.cloneNode(true)
        c.querySelectorAll('button').forEach((b) => b.removeAttribute('id'))
        return c
      }
      // 上限 460：一直复制到列表内容远超上限（最多 60 轮，防死循环）
      for (let i = 0; i < 60 && list.scrollHeight <= targetH * 3; i++) for (const g of groups) list.appendChild(clone(g))
      list.scrollTop = list.scrollHeight
      return { groups: list.querySelectorAll('.cf-mp__group').length, sh: list.scrollHeight }
    }, 460)
    await sleep(200)
    f.overflowM = await measure()
    if (SHOT) {
      await page.screenshot({ path: path.join(SHOTS, BREAK ? 'model-menu-roster-break-overflow.png' : 'model-menu-roster-overflow.png') })
    }

    // 单组一行（不溢出）
    await page.evaluate(() => {
      const list = document.querySelector('.cf-mp__menu .cf-mp__list')
      const g = list.querySelector('.cf-mp__group')
      const keep = g.cloneNode(true)
      while (list.firstChild) list.removeChild(list.firstChild)
      keep.querySelectorAll('.cf-mp__group').forEach((x) => x.remove())
      list.appendChild(keep)
    })
    await sleep(200)
    f.single = await measure()

    // 空模型：拿掉列表，换成空态节点
    await page.evaluate(() => {
      const menu = document.querySelector('.cf-mp__menu')
      menu.querySelector('.cf-mp__list')?.remove()
      const e = document.createElement('div')
      e.className = 'model-pick__empty'
      e.textContent = '还没有可用模型'
      menu.insertBefore(e, menu.firstChild)
    })
    await sleep(200)
    f.empty = await measure()
  } finally {
    await browser.close()
  }

  const H = (s) => (s && s.roster ? `${s.roster.h}px` : '缺数据')

  check('R0', `dev-mock 默认（不溢出）入口行 ${H_ROW}px`, () =>
    near(f.normal.roster.h, H_ROW) ? true : [`roster.h=${H(f.normal)}（应 ${H_ROW}px）`]
  )
  check('R1', `列表撑满菜单上限时入口行仍 ${H_ROW}px`, () => {
    const p = []
    if (!f.overflowM || f.overflowM.roster.h === undefined) return ['缺测量数据']
    if (!near(f.overflowM.roster.h, H_ROW)) p.push(`roster.h=${H(f.overflowM)}（应 ${H_ROW}px），flex=${f.overflowM.roster.flex}`)
    return p
  })
  check('R2', `溢出时菜单仍限高 460px、列表可滚`, () => {
    const p = []
    if (f.overflow && f.overflow.err) return [f.overflow.err]
    if (f.overflowM.menu.h > 460.5) p.push(`menu.h=${f.overflowM.menu.h}（超过 460px 上限）`)
    if (!f.overflowM.list || f.overflowM.list.sh <= f.overflowM.list.ch) p.push('列表内容没有溢出（fixture 没把列表塞满）')
    return p
  })
  check('R3', `溢出时入口行完整落在菜单卡片内（roster.bottom ≤ menu.bottom）`, () => {
    const p = []
    const m = f.overflowM
    if (!m || m.roster.h === undefined) return ['缺测量数据']
    if (m.roster.b > m.menu.b + 0.5) p.push(`roster.bottom=${m.roster.b}，menu.bottom=${m.menu.b}（被裁）`)
    return p
  })
  check('R4', `空模型（空态节点）入口行 ${H_ROW}px`, () => {
    if (!f.empty || f.empty.roster.h === undefined) return ['缺测量数据']
    return near(f.empty.roster.h, H_ROW) ? true : [`roster.h=${H(f.empty)}（应 ${H_ROW}px）`]
  })
  check('R5', `单组一行（不溢出）入口行 ${H_ROW}px`, () => {
    if (!f.single || f.single.roster.h === undefined) return ['缺测量数据']
    return near(f.single.roster.h, H_ROW) ? true : [`roster.h=${H(f.single)}（应 ${H_ROW}px）`]
  })
  check('R6', '入口行上边框（分隔线）1px solid 且与列表底相接', () => {
    const p = []
    const m = f.overflowM
    if (!m || m.roster.h === undefined) return ['缺测量数据']
    if (m.roster.borderTop !== '1px solid') p.push(`border-top=${m.roster.borderTop}`)
    if (m.list && Math.abs(m.roster.t - m.list.b) > 0.5) p.push(`roster.top=${m.roster.t}，list.bottom=${m.list.b}（应相接）`)
    return p
  })
  check('R7', '入口行自身内容不被裁（纵向 scrollHeight ≤ clientHeight + 1，无横向溢出）', () => {
    const p = []
    const m = f.overflowM
    if (!m || m.roster.h === undefined) return ['缺测量数据']
    if (m.roster.scrollH > m.roster.clientH + 1) p.push(`scrollHeight=${m.roster.scrollH} > clientHeight=${m.roster.clientH}`)
    if (m.roster.scrollW > m.roster.clientW + 1) p.push(`scrollWidth=${m.roster.scrollW} > clientWidth=${m.roster.clientW}`)
    if (!/模型总览/.test(m.roster.text)) p.push(`入口行文案不对：${JSON.stringify(m.roster.text)}`)
    return p
  })
  /* —— 入口行与上方模型项（.model-pick__item）的排版对齐（用户截图：字号 / 内边距不统一）——
     四种菜单状态都看：默认（不溢出）/ 列表撑满 460 上限 / 单组一行 / 空模型。 */
  const base = f.normal.item
  const STATES = [
    ['默认', f.normal],
    ['溢出满高', f.overflowM],
    ['单模型', f.single],
    ['空模型', f.empty]
  ]
  const eachState = (fn) => {
    if (!base) return ['没有模型项可对照（默认态没量到 .model-pick__item）']
    const p = []
    for (const [name, s] of STATES) {
      if (!s || !s.roster || s.roster.font === undefined) {
        p.push(`${name}：缺入口行测量`)
        continue
      }
      const msg = fn(s.roster, base)
      if (msg) p.push(`${name}：${msg}`)
    }
    return p
  }
  check('R9', '四种状态入口行字号与模型项一致（13px、文案行高同高）', () =>
    eachState((r, b) => {
      if (r.font !== b.font) return `字号 ${r.font} ≠ 模型项 ${b.font}`
      if (Math.abs(r.label.h - b.name.h) > 0.5) return `文案行高 ${r.label.h} ≠ 模型项 ${b.name.h}`
      return null
    })
  )
  check('R10', '四种状态入口行四边内边距与模型项一致（7px 8px）', () =>
    eachState((r, b) => {
      const diff = ['padT', 'padR', 'padB', 'padL'].filter((k) => r[k] !== b[k]).map((k) => `${k}: ${r[k]} ≠ ${b[k]}`)
      return diff.length ? diff.join('；') : null
    })
  )
  check('R11', '四种状态入口行总高与模型项一致（差 ≤ 1px）', () =>
    eachState((r, b) => (Math.abs(r.h - b.h) <= 1 ? null : `h=${r.h} vs 模型项 ${b.h}`))
  )
  check('R12', '四种状态入口行图标左缘对齐模型项文字左缘（差 ≤ 0.5px）', () =>
    eachState((r, b) => (Math.abs(r.iconLeft - b.name.left) <= 0.5 ? null : `图标 left=${r.iconLeft}，模型项文字 left=${b.name.left}`))
  )
  /* —— 入口行满宽贴住菜单卡片内边框（用户截图：灰色底没贴到左右边缘、底部留一圈菜单内边距）——
     菜单 .model-pick__menu 自带 5px 内边距、1px 边框；入口行要跨过那 5px，left/right/bottom 贴到内边框，
     hover 底色与上边框贯穿菜单底部整宽。 */
  const cardState = (fn) => {
    const p = []
    for (const [name, s] of STATES) {
      if (!s || !s.roster || !s.menu || s.roster.l === undefined || s.menu.l === undefined) {
        p.push(`${name}：缺菜单/入口行测量`)
        continue
      }
      const msg = fn(s)
      if (msg) p.push(`${name}：${msg}`)
    }
    return p
  }
  check('E1', '四种状态入口行左右贴住菜单内边框（left=menu.left+1、right=menu.right−1，差 ≤ 0.5px）', () =>
    cardState(({ roster, menu }) => {
      const dl = Math.abs(roster.l - (menu.l + 1))
      const dr = Math.abs(roster.r - (menu.r - 1))
      if (dl > 0.5 || dr > 0.5)
        return `roster [${roster.l}, ${roster.r}] vs 菜单内边框 [${(menu.l + 1).toFixed(1)}, ${(menu.r - 1).toFixed(1)}]（左差 ${dl.toFixed(1)}，右差 ${dr.toFixed(1)}）`
      return null
    })
  )
  check('E2', '四种状态入口行底边贴住菜单内边框（bottom=menu.bottom−1，差 ≤ 0.5px）', () =>
    cardState(({ roster, menu }) => {
      const d = Math.abs(roster.b - (menu.b - 1))
      return d > 0.5 ? `roster.bottom=${roster.b} vs 菜单内边框 bottom=${(menu.b - 1).toFixed(1)}（差 ${d.toFixed(1)}）` : null
    })
  )
  check('E3', '溢出态菜单不被负外边距撑宽（menu.w 与默认态一致，差 ≤ 0.5px）', () => {
    const a = f.normal.menu
    const b = f.overflowM.menu
    return Math.abs(a.w - b.w) <= 0.5 ? true : [`默认 w=${a.w} vs 溢出 w=${b.w}`]
  })
  check('R8', '全程无 pageerror / console error', () => errs.slice())

  f.overflowGroups = f.overflow && f.overflow.groups
  console.log('\n  数值：' + JSON.stringify({ normal: f.normal && f.normal.roster.h, overflow: f.overflowM && f.overflowM.roster.h, single: f.single && f.single.roster.h, empty: f.empty && f.empty.roster.h, menuH: f.overflowM && f.overflowM.menu.h, listScrollH: f.overflowM && f.overflowM.list && f.overflowM.list.sh, listClientH: f.overflowM && f.overflowM.list && f.overflowM.list.ch, flex: f.overflowM && f.overflowM.roster.flex }))
  if (f.normal && f.normal.item)
    console.log('  对照（默认态）：' + JSON.stringify({ item: f.normal.item, roster: { h: f.normal.roster.h, font: f.normal.roster.font, pad: [f.normal.roster.padT, f.normal.roster.padR, f.normal.roster.padB, f.normal.roster.padL], iconLeft: f.normal.roster.iconLeft, label: f.normal.roster.label } }))

  const failed = results.filter((r) => !r.ok).map((r) => r.id)
  if (BREAK) {
    const want = BREAK_WANT[BREAK]
    const missing = want.filter((id) => !failed.includes(id))
    const extra = failed.filter((id) => !want.includes(id))
    console.log(`\n反向注入 ${BREAK}：应为红的 [${want.join(', ')}]，实际红 [${failed.join(', ') || '无'}]`)
    if (missing.length) {
      console.log(`  没打红：${missing.join(', ')}`)
      process.exit(1)
    }
    if (extra.length) {
      console.log(`  预期外的红：${extra.join(', ')}`)
      process.exit(1)
    }
    console.log('  注入命中预期')
    process.exit(0)
  }
  console.log(`\n合计 ${results.filter((r) => r.ok).length} PASS / ${failed.length} FAIL`)
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
