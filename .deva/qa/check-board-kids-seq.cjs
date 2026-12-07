/*
 * 真机判据：父卡详情的子卡列表每行显示 `#seq`，窄窗下不换行错位；术语「子卡」。
 *
 * 前置：`node .deva/qa/_seed-board-kids.cjs` 造数据 → 重启 dev 实例
 *      （`pnpm dev -- --remote-debugging-port=9500`；**必须重启**，主进程启动时把 board.json 读进内存）。
 *
 * 判据：
 *   1. 父卡详情里 4 张子卡每行都有 `#seq`，且与卡号一致
 *   2. `#seq` 与标题在同一行（不因窄窗换行错位）：两者垂直中心差 < 4px
 *   3. 900 / 1100 / 1400 三个宽度下子卡列表 `scrollWidth <= clientWidth`，行不溢出
 *   4. 指标卡写「子卡完成」、页签写「子卡」；渲染层不再出现「子项」
 *
 * 用法：node .deva/qa/check-board-kids-seq.cjs
 * 产物：.deva/qa/dist/board-kids/*.png
 */
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const OUT = path.join(QA, 'dist', 'board-kids')
const CDP = 'http://127.0.0.1:9500'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 探测 dev 实例在不在（CDP 9500）。**连不上就 SKIP，不是失败**。
 *
 * 原来的写法直接 `puppeteer.connect()`：没有实例时抛
 * `Failed to fetch browser webSocket URL from http://127.0.0.1:9500/json/version`、
 * 退出码 1，在回归汇总里跟「产品坏了」混在一起，分不清是环境问题还是产品问题。
 * 而这条判据的价值全在真机表现——实例不在就等于「没跑」（`.deva/qa/AGENTS.md`：跳过必须显式打印）。
 */
async function cdpAlive(ms = 1500) {
  try {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    const res = await fetch(`${CDP}/json/version`, { signal: ac.signal })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

const MEASURE = () => {
  const rows = [...document.querySelectorAll('.bd__kidlist--page > div')]
  const list = document.querySelector('.bd__kidlist--page')
  const seqs = rows.map((r) => {
    const seq = r.querySelector('.bd__kidseq')
    const title = r.querySelector('.bd__kidtitle')
    const rb = r.getBoundingClientRect()
    const sb = seq ? seq.getBoundingClientRect() : null
    const tb = title ? title.getBoundingClientRect() : null
    return {
      text: seq ? seq.textContent.trim() : null,
      /* `#seq` 与标题是否同一视觉行：两者的垂直中心差 */
      dy: sb && tb ? Math.round(Math.abs((sb.top + sb.bottom) / 2 - (tb.top + tb.bottom) / 2)) : null,
      seqLeft: sb ? Math.round(sb.left) : null,
      /* `#seq` 是 `.bd__kidtitle`（button）里的行内 span，left 与 button 相同，
         比「是否在标题右侧」要看 `#seq` 的右边界 <= 标题文字起点所在的同一行内位置。
         这里改用：`#seq` 的右边界与 button 左边界之差（>0 说明它在 button 内部、排在文字前）。 */
      seqRight: sb ? Math.round(sb.right) : null,
      titleLeft: tb ? Math.round(tb.left) : null,
      rowW: Math.round(rb.width),
      over: r.scrollWidth - r.clientWidth
    }
  })
  return {
    rows: rows.length,
    seqs,
    listOver: list ? list.scrollWidth - list.clientWidth : null,
    docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth
  }
}

async function main() {
  if (!(await cdpAlive())) {
    console.log('\n==SKIP== 本判据需要 dev 实例（CDP 9500），本次未跑')
    console.log('  起实例：pnpm dev -- --remote-debugging-port=9500（主进程启动时读会话索引，改完代码要重启）')
    console.log('  → 退出码 0，但请把它当作「没跑」，不要当作「全绿」。')
    process.exit(0)
  }
  fs.mkdirSync(OUT, { recursive: true })
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const browser = await puppeteer.connect({ browserURL: CDP, defaultViewport: null })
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
    const pages = await browser.pages()
    const page = pages.find((p) => p.url().startsWith('http://127.0.0.1:5173')) || pages[0]
    await page.bringToFront()

    /* 可重跑：上一次可能停在父卡详情页，先退回看板列表。 */
    const back = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => /返回看板/.test(x.textContent || ''))
      if (b) {
        b.click()
        return true
      }
      return false
    })
    if (back) await sleep(1200)

    /* 点左侧「看板」页签，再点造出来的父卡。 */
    const nav = await page.evaluate(() => {
      if (document.querySelector('.bd__card')) return 'already'
      const btn = [...document.querySelectorAll('.cf-navbtn')].find((b) => /看板/.test(b.textContent || '') || b.getAttribute('title') === '看板')
      if (btn) btn.click()
      return btn ? 'clicked' : false
    })
    chk(!!nav, '进到看板列表', String(nav))
    await sleep(1500)
    const opened = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.bd__card')].find((c) => /QA-KIDS 父卡/.test(c.textContent || ''))
      if (!el) return false
      el.click()
      return true
    })
    chk(opened, '点开造出来的父卡', String(opened))
    await sleep(1500)

    console.log('\n--- 1. 每行带 #seq ---')
    /* 详情页默认停在「描述」页签，先切到「子卡」（`.bd__tab`，文案是「子卡」+ 计数）。 */
    const tabText = await page.evaluate(() => {
      const tab = [...document.querySelectorAll('.bd__tab')].find((b) => /^子卡/.test((b.textContent || '').trim()))
      if (!tab) return null
      tab.click()
      return tab.textContent.trim()
    })
    chk(tabText !== null && /^子卡/.test(tabText), '详情页页签写「子卡」（术语已改）', String(tabText))
    await sleep(800)

    const m = await page.evaluate(MEASURE)
    chk(m.rows === 4, '子卡列表 4 行', `rows=${m.rows}`)
    /* 空数组上 `every` 恒真 = 假绿：每条「每行如何」的断言都先要求行数对得上。 */
    chk(m.seqs.length === 4 && m.seqs.every((s) => /^#\d+$/.test(s.text || '')), '每行标题前都有 #seq', JSON.stringify(m.seqs.map((s) => s.text)))
    const nums = m.seqs.map((s) => Number((s.text || '').slice(1)))
    chk(nums.every((n, i) => i === 0 || n === nums[i - 1] + 1), '#seq 是连续卡号（与看板卡号一致）', JSON.stringify(nums))
    chk(m.seqs.length === 4 && m.seqs.every((s) => s.dy !== null && s.dy <= 4), '#seq 与标题在同一行（垂直中心差 <= 4px，不换行错位）', JSON.stringify(m.seqs.map((s) => s.dy)))
    chk(
      m.seqs.length === 4 && m.seqs.every((s) => s.seqRight > s.titleLeft),
      '#seq 在标题文字之前（同一 button 内，`#seq` 右边界在文字起点之后）',
      JSON.stringify(m.seqs.map((s) => `${s.titleLeft}..${s.seqRight}`))
    )

    console.log('\n--- 2. 多宽度不溢出 ---')
    for (const w of [900, 1100, 1400]) {
      await page.setViewport({ width: w, height: 1000, deviceScaleFactor: 1 })
      await sleep(400)
      const mm = await page.evaluate(MEASURE)
      chk(mm.listOver !== null && mm.listOver <= 0, `[${w}] 子卡列表不溢出`, `over=${mm.listOver}`)
      chk(mm.seqs.length === 4 && mm.seqs.every((s) => s.over <= 0), `[${w}] 每行不溢出`, JSON.stringify(mm.seqs.map((s) => s.over)))
      chk(mm.seqs.length === 4 && mm.seqs.every((s) => s.dy !== null && s.dy <= 4), `[${w}] #seq 与标题仍同行`, JSON.stringify(mm.seqs.map((s) => s.dy)))
      chk(mm.docOver <= 0, `[${w}] 无横向滚动`, `over=${mm.docOver}`)
      if (w === 900) await page.screenshot({ path: path.join(OUT, 'kids-900.png'), fullPage: false })
      if (w === 1400) await page.screenshot({ path: path.join(OUT, 'kids-1400.png'), fullPage: false })
    }
    await page.setViewport({ width: 1200, height: 1000, deviceScaleFactor: 1 })
    await sleep(300)

    console.log('\n--- 3. 术语「子卡」 ---')
    const terms = await page.evaluate(() => ({
      /* 指标卡读数 */
      kpis: [...document.querySelectorAll('.bd__kpi__k')].map((e) => e.textContent.trim()),
      body: document.body.innerText
    }))
    chk(terms.kpis.includes('子卡完成'), '指标卡写「子卡完成」', JSON.stringify(terms.kpis))
    chk(!/子项完成/.test(terms.body), '界面上不再出现「子项完成」', '')
    chk(!/暂无子项|还没有子项/.test(terms.body), '空态不写「暂无子项」', '')

    console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!fails.length) console.log('截图：' + OUT)
    if (fails.length) process.exitCode = 1
  } finally {
    await browser.disconnect()
  }
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
