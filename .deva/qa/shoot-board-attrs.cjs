/*
 * 详情页属性区改版（属性表格 + 指标卡）的**真渲染实证**。
 *
 * 为什么要它：改的是视觉结构，读代码证不了「一栏一字段、上名下值」是否真的排出来了。
 * 这里用 esbuild 打包真组件（BoardCardProps + BoardCardMetrics），把产品四份 CSS 原文注进页面，
 * 在真 Chrome 里渲染，出浅色/窄窗截图并跑 DOM 断言。
 *
 * 用法：node .deva/qa/shoot-board-attrs.cjs
 * 产物：.deva/qa/dist/board-attrs/attr-light.png / attr-narrow.png / kpis-light.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-attrs')

const CSS = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('redesign/board.css')
]

// 真实那张卡：真数据造 BoardCardFull 需要的字段
const CARD = {
  id: 'bc_attr_demo',
  seq: 1,
  title: '真实链路验证：评论能否唤醒会话',
  kind: 'req',
  column: 'clarified',
  draft: true,
  dragged: true,
  createdAt: Date.now() - 3 * 86400000,
  updatedAt: Date.now() - 60000,
  enteredColumnAt: Date.now() - 21 * 86400000,
  comments: [],
  decisions: [
    { id: 'd1', conclusion: '失败原因统一用「无法 + 动词」句式', reason: 'x', scope: 'i18n', stage: 'semantic', status: 'confirmed', decidedBy: 'user', createdAt: 1 },
    { id: 'd2', conclusion: '对象列已显示文件名时原因列不复述', reason: 'x', scope: 'i18n', stage: 'scope', status: 'confirmed', decidedBy: 'user', createdAt: 2 },
    { id: 'd3', conclusion: '详情页用单列滚动', reason: 'x', scope: 'ui', stage: 'detail', status: 'proposed', decidedBy: 'ai', createdAt: 3 }
  ],
  tags: [],
  priority: undefined,
  commits: [
    { sha: 'a'.repeat(40), message: 'm1' },
    { sha: 'b'.repeat(40), message: 'm2' },
    { sha: 'c'.repeat(40), message: 'm3' },
    { sha: 'd'.repeat(40), message: 'm4' }
  ],
  claims: [{ sessionId: 'sess-abcdef12', name: '请在看板 #1' }],
  sessionId: 'sess-abcdef12',
  sessionTitle: '请在看板 #1',
  creator: { id: 'user', name: '你' }
}
const KIDS = [
  { id: 'k1', seq: 2, title: 'a', kind: 'req', column: 'clarified', draft: false, dragged: false, createdAt: 1, updatedAt: 1, comments: [], childState: 'done', parentId: 'bc_attr_demo', creator: { id: 'user', name: '你' } },
  { id: 'k2', seq: 3, title: 'b', kind: 'req', column: 'clarified', draft: false, dragged: false, createdAt: 1, updatedAt: 1, comments: [], childState: 'pending', parentId: 'bc_attr_demo', creator: { id: 'user', name: '你' } },
  { id: 'k3', seq: 4, title: 'c', kind: 'req', column: 'clarified', draft: false, dragged: false, createdAt: 1, updatedAt: 1, comments: [], childState: 'pending', parentId: 'bc_attr_demo', creator: { id: 'user', name: '你' } },
  { id: 'k4', seq: 5, title: 'd', kind: 'req', column: 'clarified', draft: false, dragged: false, createdAt: 1, updatedAt: 1, comments: [], childState: 'dropped', parentId: 'bc_attr_demo', creator: { id: 'user', name: '你' } }
]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardCardProps, BoardCardMetrics } from ${JSON.stringify(R('redesign/BoardCardProps.tsx').split(path.sep).join('/'))}

const CARD = ${JSON.stringify(CARD)}
const KIDS = ${JSON.stringify(KIDS)}

function Stage() {
  const [priority, setPriority] = React.useState(undefined)
  const [tags, setTags] = React.useState([])
  const [tagInput, setTagInput] = React.useState('')
  const settled = 1, total = KIDS.length
  return (
    <main className="cf-conv bd" style={{ height: '100vh' }}>
      {/* 固定顶栏 */}
      <div className="bd__detailtop">
        <button className="btn btn--sm btn--ghost" type="button">‹ 返回看板</button>
        <span className="cf-badge bd__colbadge">方案确认</span>
      </div>
      {/* 滚动区：整页滚、页签栏吸顶 */}
      <div className="bd__dtabs" data-scroller>
        {/* 标题区 + 身份行 */}
        <div className="bd__dtitlewrap">
          <div className="bd__dcol bd__dcol--head">
            <div className="bd__dmeta">
              <span className="bd__dheadseq">#1</span>
              <span className="bd__dheadproj">Deva 任务平台</span>
              <span className="bd__dmetadot">·</span>
              <button className="bd__dsrc">来源 请在看板 #1</button>
              <span className="bd__dactivity">最近活动 1 分钟前</span>
            </div>
            <h1 className="bd__detailtitle">真实链路验证：评论能否唤醒会话</h1>
          </div>
        </div>
        {/* 属性表 */}
        <div className="bd__metrics">
          <div className="bd__dcol">
            <BoardCardProps
              card={CARD} priority={priority} tags={tags} tagInput={tagInput}
              onTagInput={setTagInput}
              onAddTag={() => { const t = tagInput.trim(); if (t) { setTags([...tags, t]); setTagInput('') } }}
              onRemoveTag={(t) => setTags(tags.filter(x => x !== t))}
              onPickPriority={setPriority}
              onChangeColumn={() => {}} onOpenSession={() => {}} onClaim={() => {}}
              onUnclaim={async () => {}}
            />
          </div>
        </div>
        {/* 指标卡 */}
        <div className="bd__kpiwrap">
          <div className="bd__dcol">
            <BoardCardMetrics
              staleDays={21} staleTitle="在这列已停留 21 天"
              kidsSettled={settled} kidsTotal={total}
              decisionsPending={1} decisionsTotal={3} commitsCount={4}
            />
          </div>
        </div>
        {/* 页签栏 + 正文（正文故意做很长，模拟真实长内容验证整页滚动） */}
        <div className="bd__dtabwrap">
          <div className="bd__dcol bd__dcol--tabs">
            <div className="bd__tabs">
              <span className="bd__tab is-on">描述</span>
              <span className="bd__tab">决策 <span className="bd__tabn">1</span></span>
              <span className="bd__tab">提交</span>
              <span className="bd__tab">评论 <span className="bd__tabn">5</span></span>
            </div>
            <div className="bd__tabbody">
              <section className="bd__dsec">
                <h2 className="bd__dsechd">描述</h2>
                {Array.from({ length: 26 }).map((_, i) => (
                  <p key={i} style={{ fontSize: 13.5, lineHeight: 1.7, margin: '0 0 10px', color: '#c8cede' }}>
                    第 {i + 1} 段：48 条失败原因现有 12 条超过 40 字，还有 4 条用了口语句式。口径以 design-system.md §五之三 为准。
                  </p>
                ))}
              </section>
            </div>
          </div>
        </div>
      </div>
    </main>
  )
}
createRoot(document.getElementById('root')).render(<Stage />)
`

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-shot-'))
  // path 垫片（浏览器无 node path）
  fs.writeFileSync(path.join(dir, 'path-shim.cjs'),
    ['const j=(...a)=>a.filter(Boolean).join("/").split("\\\\").join("/").replace(/\\/{2,}/g,"/")',
     'const path=j','path.join=j','path.resolve=j','path.dirname=(p)=>j(p).split("/").slice(0,-1).join("/")',
     'path.sep="/"','path.default=path','module.exports=path'].join('\n'))
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY)

  await esbuild.build({
    entryPoints: [path.join(dir, 'entry.tsx')],
    bundle: true, platform: 'browser', format: 'iife',
    outfile: path.join(dir, 'app.js'), jsx: 'automatic', logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [{
      name: 'stub',
      setup(b) {
        b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir, 'path-shim.cjs') }))
        b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: path.join(dir, 'i18n-zh-shim.cjs') }))
        b.onResolve({ filter: /i18n\/i18n$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
        b.onResolve({ filter: /store\/profile$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
      }
    }]
  })
  const css = CSS.map((p) => `/* ==== ${path.basename(p)} ==== */\n` + fs.readFileSync(p, 'utf8')).join('\n')
  fs.writeFileSync(path.join(dir, 'index.html'), [
    '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
    `<style>${css}</style>`,
    '<script>window.deva = { platform: "win32" }</script>',
    '</head><body><div id="root"></div>',
    '<script src="./app.js"></script></body></html>'
  ].join('\n'))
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
  let pass = 0, fail = 0
  const chk = (c, label, d) => { c ? (pass++, console.log(`  PASS ${label}${d ? ' :: ' + d : ''}`)) : (fail++, console.log(`  FAIL ${label}${d ? ' :: ' + d : ''}`)) }
  try {
    // 宽窗：900 内容列
    const p = await browser.newPage()
    const errs = []
    p.on('pageerror', (e) => errs.push(String(e.message)))
    p.on('console', (m) => { if (m.type() === 'error') errs.push('console: ' + m.text()) })
    await p.setViewport({ width: 1120, height: 560, deviceScaleFactor: 2 })
    await p.goto(url, { waitUntil: 'networkidle0' })
    try { await p.waitForFunction(() => document.querySelector('.bd__ptable'), { timeout: 8000 }) }
    catch (e) { throw new Error('没渲染出 .bd__ptable。报错：' + (errs.join(' | ') || '无')) }

    /*
     * 断言 0：属性区是「行叠行 × 每行名左值右」的 **flex** 结构，不是网格。
     *
     * 2026-12 的详情页改版把四列 grid 换成了 `.bd__ptable`(flex column) >
     * `.bd__prow`(flex row) > `.bd__pcell`(flex row，名 + 值横排)。旧断言数
     * `gridTemplateColumns` 的列数：在 flex 容器上它恒为 `none`（split 出 1 段），
     * 于是「四列/两列」永远红——判的不是产品错，是判据过时。
     *
     * 现在按真实布局判：容器方向、每行方向、每格「名在值左且不重叠」、每行不横向溢出。
     * 这些都能被「改回 grid」「把值塞到名下面」「让内容顶破行宽」各自打红，不是空断言。
     */
    const layout = await p.evaluate(() => {
      const table = document.querySelector('.bd__ptable')
      const ts = getComputedStyle(table)
      const rows = [...document.querySelectorAll('.bd__ptable > .bd__prow')]
      const pairs = []
      for (const c of document.querySelectorAll('.bd__ptable .bd__pcell')) {
        const k = c.querySelector('.bd__pcell__k')
        const v = c.querySelector('.bd__pcell__v')
        if (k && v) pairs.push(Math.round(v.getBoundingClientRect().left - k.getBoundingClientRect().right))
      }
      const kpis = document.querySelector('.bd__kpis')
      const kd = getComputedStyle(kpis)
      return {
        tableDisplay: ts.display,
        tableDir: ts.flexDirection,
        rowCount: rows.length,
        rowDirs: rows.map((r) => getComputedStyle(r).flexDirection),
        rowOverflow: rows.map((r) => r.scrollWidth - r.clientWidth),
        pairCount: pairs.length,
        pairGap: pairs.length ? Math.min(...pairs) : null,
        kpisDisplay: kd.display,
        kpisDir: kd.flexDirection
      }
    })
    chk(layout.tableDisplay === 'flex' && layout.tableDir === 'column', '属性区是纵向 flex 表（行叠行）', `${layout.tableDisplay}/${layout.tableDir}`)
    chk(layout.rowCount >= 2, '属性区至少 2 行（状态+优先级+在管 / 标签）', `行数 ${layout.rowCount}`)
    chk(layout.rowDirs.every((d) => d === 'row'), '每行内部横排', layout.rowDirs.join(','))
    chk(
      layout.pairCount >= 4 && layout.pairGap >= 0,
      '每格「名在左、值在右」且不重叠（≥4 格）',
      `格 ${layout.pairCount} 个，名与值最小间隙 ${layout.pairGap}px`
    )
    chk(layout.rowOverflow.every((d) => d <= 1), '宽窗每行都不横向溢出', `行溢出 ${layout.rowOverflow.join(',')}`)
    chk(layout.kpisDisplay === 'flex' && layout.kpisDir === 'row', '指标区是横向 flex（4 张并排）', `${layout.kpisDisplay}/${layout.kpisDir}`)

    // 断言 1：四个属性格（状态/优先级/标签/在管），说明停滞/活动已移出属性表
    const cellCount = await p.$$eval('.bd__ptable .bd__pcell', (els) => els.length)
    chk(cellCount === 4, '属性表 4 格（停滞/活动已移出）', `实际 ${cellCount}`)
    // 断言 2：指标卡「名在上、值在下」（`.bd__kpi` 是 flex column，与属性格的横排相反）
    const kpiStacked = await p.$$eval('.bd__kpis .bd__kpi', (els) => els.every((e) => {
      const k = e.querySelector('.bd__kpi__k'); const n = e.querySelector('.bd__kpi__n')
      if (!k || !n) return false
      return k.getBoundingClientRect().bottom <= n.getBoundingClientRect().top + 2
    }))
    chk(kpiStacked, '指标卡「名在上、值在下」')
    // 断言 3：指标卡 4 张
    const kpis = await p.$$eval('.bd__kpis .bd__kpi', (els) => els.length)
    chk(kpis === 4, '指标卡 4 张', `实际 ${kpis}`)
    // 断言 4：停滞卡是 warning 橙（--warning #d9860b）
    const staleColor = await p.$eval('.bd__kpi__n.is-warn', (el) => getComputedStyle(el).color)
    chk(staleColor === 'rgb(217, 134, 11)', '停滞数字用 warning 橙', staleColor)
    // 断言 5：停滞值=21 天
    const staleTxt = await p.$eval('.bd__kpi .bd__kpi__n', (el) => el.textContent)
    chk(/21/.test(staleTxt) && /天/.test(staleTxt), '停滞显示「21 天」', staleTxt)
    // 断言 6：子项完成 1 / 4（done + dropped 都算结算）
    const kidsTxt = await p.$$eval('.bd__kpi__n', (els) => els[1].textContent)
    chk(/1/.test(kidsTxt) && /4/.test(kidsTxt), '子项完成「1 / 4」', kidsTxt)

    // 截图：整块（属性表 + 指标卡）
    await p.screenshot({ path: path.join(OUT, 'attr-kpis-light.png') })
    // 单独属性表
    const table = await p.$('.bd__ptable')
    await table.screenshot({ path: path.join(OUT, 'attr-table-light.png') })
    // 单独指标卡
    const kpiEl = await p.$('.bd__kpis')
    await kpiEl.screenshot({ path: path.join(OUT, 'kpis-light.png') })

    // ── 整页滚动 + 页签吸顶（用户报的 bug：整页无法滚动、只能滚 tab）──
    const canScroll = await p.$eval('.bd__dtabs', (el) => el.scrollHeight > el.clientHeight + 20)
    chk(canScroll, '整页（.bd__dtabs）可滚动 :: 溢出高度 > 0')
    const tabBodyScrolls = await p.$eval('.bd__tabbody', (el) => el.scrollHeight > el.clientHeight + 1 && getComputedStyle(el).overflowY === 'auto')
    chk(!tabBodyScrolls, 'tab 正文不再自己滚（滚动交给整页）')
    const topBefore = await p.$eval('.bd__detailtop', (el) => Math.round(el.getBoundingClientRect().top))
    await p.$eval('.bd__dtabs', (el) => { el.scrollTop = 520 })
    await new Promise((r) => setTimeout(r, 80))
    const m = await p.evaluate(() => {
      const sc = document.querySelector('.bd__dtabs').getBoundingClientRect()
      const tabs = document.querySelector('.bd__tabs').getBoundingClientRect()
      const top = document.querySelector('.bd__detailtop').getBoundingClientRect()
      const h2 = document.querySelector('.bd__dsechd').getBoundingClientRect()
      return { scrolled: document.querySelector('.bd__dtabs').scrollTop, tabsTop: Math.round(tabs.top), scTop: Math.round(sc.top), topTop: Math.round(top.top), h2Top: Math.round(h2.top) }
    })
    chk(m.scrolled > 300, '整页真的滚下去了', `scrollTop=${m.scrolled}`)
    chk(Math.abs(m.tabsTop - m.scTop) <= 2, '页签栏吸附在滚动区顶部', `tabsTop=${m.tabsTop} scTop=${m.scTop}`)
    chk(Math.abs(m.topTop - topBefore) <= 1, '顶栏（返回）固定不动', `roll前 ${topBefore} / 滚后 ${m.topTop}`)
    chk(m.h2Top >= m.tabsTop + 30, '分节标题吸在页签栏下方（不叠）', `h2Top=${m.h2Top} tabsTop=${m.tabsTop}`)
    await p.screenshot({ path: path.join(OUT, 'scroll-sticky.png') })

    // 窄窗：740（<980 断点）→ 属性行放不下时折行，但不许横向溢出
    await p.setViewport({ width: 740, height: 640, deviceScaleFactor: 2 })
    await p.reload({ waitUntil: 'networkidle0' })
    await p.waitForFunction(() => document.querySelector('.bd__ptable'), { timeout: 8000 })
    const narrow = await p.evaluate(() => {
      const rows = [...document.querySelectorAll('.bd__ptable > .bd__prow')]
      const pair = document.querySelector('.bd__prow--pair') || rows[0]
      return {
        rowOverflow: rows.map((r) => r.scrollWidth - r.clientWidth),
        tableOverflow: document.querySelector('.bd__ptable').scrollWidth - document.querySelector('.bd__ptable').clientWidth,
        kpisOverflow: document.querySelector('.bd__kpis').scrollWidth - document.querySelector('.bd__kpis').clientWidth,
        wrap: pair ? getComputedStyle(pair).flexWrap : 'none'
      }
    })
    chk(
      narrow.rowOverflow.every((d) => d <= 1) && narrow.tableOverflow <= 1,
      '窄窗属性行不横向溢出（放不下就折行）',
      `行溢出 ${narrow.rowOverflow.join(',')} 表溢出 ${narrow.tableOverflow}`
    )
    chk(narrow.wrap === 'wrap', '窄窗那行允许折行（flex-wrap: wrap）', narrow.wrap)
    chk(narrow.kpisOverflow <= 1, '窄窗指标区不横向溢出', String(narrow.kpisOverflow))
    // 断言：窄窗无横向溢出
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1)
    chk(!overflow, '窄窗无横向溢出')
    await p.screenshot({ path: path.join(OUT, 'attr-narrow.png'), fullPage: true })

    console.log(`\n${pass} PASS / ${fail} FAIL`)
    if (errs.length) console.log('页面报错：', errs.join(' | '))
  } finally {
    await browser.close()
  }
  process.exit(fail ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(2) })
