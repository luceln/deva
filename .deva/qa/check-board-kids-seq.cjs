/*
 * 真机判据：归类详情的子卡列表每行显示 `#seq`，窄窗下不换行错位；术语「子卡」。
 *
 * 前置：`node .deva/qa/_seed-board-kids.cjs` 造数据 → 重启 dev 实例
 *      （`pnpm dev --remote-debugging-port=9500`；**必须重启**，主进程启动时把 board.json 读进内存）。
 *      隔离实例：`DEVA_HOME=<临时目录> node .deva/qa/_seed-board-kids.cjs`（seed 认 DEVA_HOME，缺省仍是 dev 目录）。
 *
 * 层级（Deva-36 层级重构后）：父卡按「归类」呈现 —— 左栏归类清单 → 归类视图 →「归类详情」→ 子卡页签。
 * 判据：
 *   1. 归类详情的「子卡」页签里 4 张子卡每行都有 `#seq`，且与卡号一致
 *   2. `#seq` 与标题在同一行（不因窄窗换行错位）：两者垂直中心差 <= 4px，且 `#seq` 在标题之前
 *   3. 900 / 1100 / 1400 三个宽度下子卡列表与每行都不溢出（scrollWidth <= clientWidth）
 *   4. 归类统计写「子卡总数 / 子卡已达成」、页签写「子卡」；渲染层不再出现「子项」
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
/* 默认**不**把 dev 实例窗口拉到前台：`bringToFront()` 会激活 Electron 窗口、把夜间息屏顶掉。
   需要前台（人工盯屏看它点）时才显式开：`QA_BRING_FRONT=1` 或 `--bring-front`。 */
const BRING_FRONT = process.env.QA_BRING_FRONT === '1' || process.argv.includes('--bring-front')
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
  /* 归类详情「子卡」页签的列表：`ul.bd-catd__rows > li.bd-catd__row`，行内是 `.bd-catd__kidrow` 按钮。 */
  const rows = [...document.querySelectorAll('.bd-catd__rows > li.bd-catd__row')]
  const list = document.querySelector('.bd-catd__rows')
  const seqs = rows.map((r) => {
    const seq = r.querySelector('.bd-catd__kidseq')
    const title = r.querySelector('.bd-catd__kidtitle')
    const box = r.querySelector('.bd-catd__kidrow') || r
    const rb = box.getBoundingClientRect()
    const sb = seq ? seq.getBoundingClientRect() : null
    const tb = title ? title.getBoundingClientRect() : null
    return {
      text: seq ? seq.textContent.trim() : null,
      /* `#seq` 与标题是否同一视觉行：两者的垂直中心差 */
      dy: sb && tb ? Math.round(Math.abs((sb.top + sb.bottom) / 2 - (tb.top + tb.bottom) / 2)) : null,
      seqLeft: sb ? Math.round(sb.left) : null,
      /* `#seq` 与标题是同一个按钮里并排的两个 span：`#seq` 的右边界不能越过标题起点。 */
      seqRight: sb ? Math.round(sb.right) : null,
      titleLeft: tb ? Math.round(tb.left) : null,
      rowW: Math.round(rb.width),
      over: box.scrollWidth - box.clientWidth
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
    console.log('  起实例：pnpm dev --remote-debugging-port=9500（主进程启动时读会话索引，改完代码要重启）')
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
  let pageErrors = []
  try {
    const pages = await browser.pages()
    const page = pages.find((p) => /^http:\/\/127\.0\.0\.1:\d+/.test(p.url())) || pages[0]
    page.on('pageerror', (e) => pageErrors.push(String(e && e.message ? e.message : e)))
    if (BRING_FRONT) await page.bringToFront()

    /* 可重跑：上一次可能停在归类详情页（全宽、没有左栏），先点顶栏的返回按钮退出来。
       详情页的返回按钮文案随来源变化（「返回 #N」/「返回看板」），按 `.bd__backbtn` 找。 */
    for (let i = 0; i < 4; i++) {
      const st = await page.evaluate(() => {
        if (document.querySelector('.bd-navroute')) return 'ready'
        const b = document.querySelector('.bd__backbtn')
        if (b) {
          b.click()
          return 'clicked'
        }
        return 'none'
      })
      if (st !== 'clicked') break
      await sleep(900)
    }

    /* 点左侧「看板」页签（不在看板 tab 时），再切到「归类」集合。 */
    const nav = await page.evaluate(() => {
      if (document.querySelector('.bd-navroute')) return 'already'
      const btn = [...document.querySelectorAll('.cf-navbtn')].find((b) => /看板/.test(b.textContent || '') || b.getAttribute('title') === '看板')
      if (btn) btn.click()
      return btn ? 'clicked' : false
    })
    await sleep(1500)
    const onBoard = await page.evaluate(() => !!document.querySelector('.bd-navroute'))
    chk(onBoard, '进到看板', String(nav))

    const toCats = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.bd-navroute')].find((b) =>
        /归类|Groups/.test((b.querySelector('.bd-navroute__label') || b).textContent || '')
      )
      if (!btn) return false
      btn.click()
      return true
    })
    chk(toCats, '切到「归类」集合', String(toCats))
    await sleep(1200)

    console.log('\n--- 1. 归类统计与术语 ---')
    const catPage = await page.evaluate(() => ({
      labels: [...document.querySelectorAll('.bd-catb__statlabel')].map((e) => e.textContent.trim()),
      body: document.body.innerText
    }))
    chk(catPage.labels.includes('子卡总数'), '归类统计写「子卡总数」', JSON.stringify(catPage.labels))
    chk(catPage.labels.includes('子卡已达成'), '归类统计写「子卡已达成」', JSON.stringify(catPage.labels))
    chk(!/子项/.test(catPage.body), '归类集合页不出现「子项」', '')

    /* 左栏归类清单 → 归类视图 →「归类详情」→ 子卡页签（层级重构后的路径）。 */
    const openedCat = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.bd__catitem')].find(
        (c) => /QA-KIDS 父卡/.test(c.textContent || '') || /QA-KIDS 父卡/.test(c.getAttribute('title') || '')
      )
      if (!el) return false
      el.click()
      return true
    })
    chk(openedCat, '点左栏归类「QA-KIDS 父卡」', String(openedCat))
    await sleep(1200)
    const toDetail = await page.evaluate(() => {
      const b = document.querySelector('.bd__catheaddetail')
      if (!b) return false
      b.click()
      return true
    })
    chk(toDetail, '点「归类详情」进详情', String(toDetail))
    await sleep(1200)

    console.log('\n--- 2. 每行带 #seq ---')
    /* 归类详情默认落「子卡」页签；这里仍显式点一次，避免上轮停在别的页签。 */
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
      m.seqs.length === 4 && m.seqs.every((s) => s.seqRight !== null && s.titleLeft !== null && s.seqRight <= s.titleLeft),
      '#seq 在标题文字之前（同一行内，`#seq` 右边界不超过标题起点）',
      JSON.stringify(m.seqs.map((s) => `${s.seqLeft}..${s.seqRight} <= ${s.titleLeft}`))
    )

    console.log('\n--- 3. 多宽度不溢出 ---')
    for (const w of [900, 1100, 1400]) {
      await page.setViewport({ width: w, height: 1000, deviceScaleFactor: 1 })
      await sleep(400)
      const mm = await page.evaluate(MEASURE)
      chk(mm.listOver !== null && mm.listOver <= 0, `[${w}] 子卡列表不溢出`, `over=${mm.listOver}`)
      chk(mm.seqs.length === 4 && mm.seqs.every((s) => s.over <= 0), `[${w}] 每行不溢出`, JSON.stringify(mm.seqs.map((s) => s.over)))
      chk(mm.seqs.length === 4 && mm.seqs.every((s) => s.dy !== null && s.dy <= 4), `[${w}] #seq 与标题仍同行`, JSON.stringify(mm.seqs.map((s) => s.dy)))
      chk(mm.docOver <= 0, `[${w}] 无横向滚动`, `over=${mm.docOver}`)
      /* 动画关掉再截：界面有无限动画时 `page.screenshot` 会一直等动画静止直到超时。 */
      if (w === 900) await page.screenshot({ path: path.join(OUT, 'kids-900.png'), fullPage: false, animations: 'disabled' })
      if (w === 1400) await page.screenshot({ path: path.join(OUT, 'kids-1400.png'), fullPage: false, animations: 'disabled' })
    }
    await page.setViewport({ width: 1200, height: 1000, deviceScaleFactor: 1 })
    await sleep(300)

    console.log('\n--- 4. 详情页术语「子卡」 ---')
    const terms = await page.evaluate(() => ({
      sectionTitle: (document.querySelector('.bd-catd__sectiontitle') || {}).textContent || '',
      kidsCount: (document.querySelector('.bd-catd__kidn') || {}).textContent || '',
      body: document.body.innerText
    }))
    chk(/^子卡$/.test(terms.sectionTitle.trim()), '子卡区标题写「子卡」', JSON.stringify(terms.sectionTitle))
    chk(/张子卡/.test(terms.kidsCount), '子卡区计数写「N 张子卡」', JSON.stringify(terms.kidsCount))
    chk(!/子项/.test(terms.body), '归类详情页不出现「子项」', '')
    chk(pageErrors.length === 0, '页面无未捕获异常', pageErrors.join(' | '))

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
