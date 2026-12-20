/*
 * 真机判据：决策聚合卡（#28 后续）在 dev 实例（CDP 9500）里的实际表现。
 *
 * 前置：`node .deva/qa/_seed-reqbatch.cjs` 造数据 → 重启 dev 实例
 *      （`pnpm dev -- --remote-debugging-port=9500`；**必须重启**，主进程启动时把会话索引读进内存，
 *      进程活着时往 `_index.json` 加条目不会被看见）。
 *
 * 判据：
 *   1. 6 张卡各出一张聚合卡、卡头带各自卡号（按各组第一条出现顺序 18,21,17,15,1,16）
 *   2. 单条那张不聚合，由停靠区渲染成普通决策卡（消息流原位已隐藏，不出现两份）
 *   3. 默认收起：卡里 0 行、无底栏；点展开出 20 行（21 条里 1 条是单条卡、不进聚合）
 *   4. 溢出：每张卡、每一行 `scrollWidth <= clientWidth`，900 / 1100 / 1400 + 拉窄 760 都过
 *   5. 全部否决：取消全选后仍可用，二次确认后调用全是 reject，条目消失
 *   6. 刷新会话（重开）后被否决的条目不再出现
 *
 * 用法：node .deva/qa/check-reqbatch-real.cjs
 * 产物：.deva/qa/dist/reqbatch-real/*.png
 */
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const OUT = path.join(QA, 'dist', 'reqbatch-real')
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
  const cards = [...document.querySelectorAll('.reqbatch')]
  const rows = [...document.querySelectorAll('.reqbatch__row')]
  /*
   * 容器基准取 `.cf-msgs__inner` 的**内容右边界**（`right - paddingRight`），不是 `.cf-msg__body`：
   * 聚合卡渲染在 `Conversation.tsx` 里 `.cf-msgs__inner` 的直接子位置（消息流最末），
   * 不在 `.cf-msg__body` 内；后者带 `max-width: 80%`，拿它当基准会算出假的 44px「溢出」
   * （实测：inner 780 宽 / padding 20 → 内容 740，卡正好 740）。
   */
  const inner = document.querySelector('.cf-msgs__inner')
  let limit = Infinity
  if (inner) {
    const s = getComputedStyle(inner)
    limit = inner.getBoundingClientRect().right - parseFloat(s.paddingRight)
  }
  return {
    cardOver: cards.map((c, i) => ({ i, by: c.scrollWidth - c.clientWidth })).filter((x) => x.by > 0),
    rowOver: rows.map((r, i) => ({ i, by: r.scrollWidth - r.clientWidth })).filter((x) => x.by > 0),
    cardPastBody: cards
      .map((c, i) => ({ i, by: Math.round(c.getBoundingClientRect().right - limit) }))
      .filter((x) => x.by > 0),
    limit: Math.round(limit),
    docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    cards: cards.length,
    rows: rows.length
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
    if (BRING_FRONT) await page.bringToFront()

    /* 点开造好的会话（会话行是 `.cf-thread`，按标题认）。 */
    const opened = await page.evaluate(() => {
      const el = [...document.querySelectorAll('.cf-thread')].find((e) => /QA 聚合卡 21 条/.test(e.textContent || ''))
      if (!el) return false
      el.click()
      return true
    })
    if (!opened) throw new Error('左侧列表里找不到造数据会话（先跑 _seed-reqbatch.cjs 并重启 dev 实例）')
    await sleep(1500)

    /*
     * 前置：判据会真的确认/否决，跑完数据就变了（#1 被否决后不再出现）。
     * 所以这个脚本**只能在刚 seed 过的实例上跑一次**；不是初始态就直接说清怎么复位，
     * 别让后面的 `.click()` 抛 `undefined` 让人去猜。
     */
    const pristine = await page.evaluate(() => {
      const owners = [...document.querySelectorAll('.reqbatch__owner')].map((e) => e.textContent.trim().split(' ')[0])
      return { owners, rows: document.querySelectorAll('.reqbatch__row').length }
    })
    if (!pristine.owners.includes('#1'))
      throw new Error(
        `数据不是初始态（聚合卡卡头：${pristine.owners.join(',') || '无'}）。` +
          '本脚本会真的确认/否决，跑完必须复位：node .deva/qa/_seed-reqbatch.cjs 后重启 dev 实例'
      )

    console.log('\n--- 1. 分组 ---')
    const owners = await page.evaluate(() =>
      [...document.querySelectorAll('.reqbatch__owner')].map((e) => e.textContent.replace(/\s+/g, ' ').trim())
    )
    chk(owners.length === 6, '6 张卡 → 6 张聚合卡', `n=${owners.length}`)
    chk(
      owners.map((x) => x.split(' ')[0]).join(',') === '#18,#21,#17,#15,#1,#16',
      '卡头各写自己的卡号、组间按各组第一条出现顺序',
      JSON.stringify(owners.map((x) => x.split(' ')[0]))
    )
    /* 单条那张仍渲染成普通卡（不是聚合卡），但位置在**停靠区**里、消息流原位不再出现一份：
       两处都判定，避免「停靠区一张 + 原位一张」这种双份渲染混过去。 */
    const solo = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.autotaskcard:not(.reqbatch)')]
      return cards.map((c) => ({
        text: (c.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
        inDock: !!c.closest('.cf-pending'),
        inMsgs: !!c.closest('.cf-msgs__inner')
      }))
    })
    chk(
      solo.some((x) => /这条只有一条/.test(x.text) && x.inDock && !x.inMsgs),
      '单条那张不聚合，且只在停靠区出现（消息流原位已隐藏）',
      JSON.stringify(solo.slice(0, 2))
    )

    console.log('\n--- 2. 默认收起 ---')
    const collapsed = await page.evaluate(() => ({
      rows: document.querySelectorAll('.reqbatch__row').length,
      foot: document.querySelectorAll('.reqbatch .autotaskcard__cfoot').length,
      heads: document.querySelectorAll('.reqbatch .autotaskcard__chead').length
    }))
    chk(collapsed.rows === 0 && collapsed.foot === 0 && collapsed.heads === 6, '收起时只有 6 个卡头，没有行与底栏', JSON.stringify(collapsed))
    await page.screenshot({ path: path.join(OUT, 'real-collapsed.png'), fullPage: false })

    await page.evaluate(() => document.querySelectorAll('.reqbatch__toggle').forEach((b) => b.click()))
    await sleep(400)
    const expandedRows = await page.evaluate(() => document.querySelectorAll('.reqbatch__row').length)
    chk(expandedRows === 20, '展开后 20 行全出来（21 条 − 1 条单条卡）', `rows=${expandedRows}`)

    /* 卡改名：#16 那张卡先以「待定」提 1 条、改名后又提 2 条，三条同 cardId。 */
    const renamed = await page.evaluate(() => {
      const c = [...document.querySelectorAll('.reqbatch')].find((x) => /^#16 /.test(x.querySelector('.reqbatch__owner').textContent.trim()))
      if (!c) return null
      return {
        head: c.querySelector('.reqbatch__owner').textContent.replace(/\s+/g, ' ').trim(),
        rows: c.querySelectorAll('.reqbatch__row').length
      }
    })
    chk(renamed !== null, '#16 那张卡有一张聚合卡（改名没让它分裂出去）', JSON.stringify(renamed))
    chk(renamed?.rows === 3, '改名前后提的 3 条都收在同一张卡里', `rows=${renamed?.rows}`)
    chk(!!renamed && /工作项列表每行显示卡号/.test(renamed.head) && !/待定/.test(renamed.head), '卡头显示改名后的新标题（不是旧快照「待定」）', renamed?.head ?? '')
    await page.screenshot({ path: path.join(OUT, 'real-expanded.png'), fullPage: false })

    console.log('\n--- 3. 溢出（多宽度）---')
    for (const w of [900, 1100, 1400, 760]) {
      await page.setViewport({ width: w, height: 1000, deviceScaleFactor: 1 })
      await sleep(350)
      const m = await page.evaluate(MEASURE)
      chk(m.cardOver.length === 0, `[${w}] 每张卡 scrollWidth <= clientWidth`, JSON.stringify(m.cardOver))
      chk(m.rowOver.length === 0, `[${w}] 每一行 scrollWidth <= clientWidth`, JSON.stringify(m.rowOver))
      chk(m.cardPastBody.length === 0, `[${w}] 卡的右边界不越过消息体`, JSON.stringify(m.cardPastBody))
      chk(m.docOver <= 0, `[${w}] 无横向滚动`, `over=${m.docOver}`)
      if (w === 900) await page.screenshot({ path: path.join(OUT, 'real-width-900.png'), fullPage: false })
      if (w === 760) await page.screenshot({ path: path.join(OUT, 'real-width-760.png'), fullPage: false })
    }
    await page.setViewport({ width: 1200, height: 1000, deviceScaleFactor: 1 })
    await sleep(300)

    console.log('\n--- 4. 确认只作用于勾选项、且不串组 ---')
    const conf = await page.evaluate(async () => {
      const cards = [...document.querySelectorAll('.reqbatch')]
      const before = cards.map((c) => c.querySelectorAll('.reqbatch__row').length)
      const c0 = cards[0]
      /* 取消勾第 2 条，再点确认：只该动 4 条，第 2 条留着。 */
      c0.querySelectorAll('.reqbatch__box')[1].click()
      await new Promise((r) => setTimeout(r, 120))
      const checked = [...c0.querySelectorAll('.reqbatch__box')].map((b) => b.checked)
      const btn = c0.querySelector('.btn--primary').textContent.trim()
      c0.querySelector('.btn--primary').click()
      return { before, checked, btn }
    })
    chk(conf.checked.filter(Boolean).length === 4 && !conf.checked[1], '取消勾选第 2 条后剩 4 条勾着', JSON.stringify(conf.checked))
    chk(conf.btn.includes('(4)'), '按钮写「确认选中 (4)」', conf.btn)
    await sleep(2500)
    const confAfter = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.reqbatch')]
      return {
        rows: cards.map((c) => c.querySelectorAll('.reqbatch__row').length),
        errs: [...(cards[0]?.querySelectorAll('.reqbatch__err') ?? [])].map((e) => e.textContent.trim()),
        toast: [...document.querySelectorAll('.toast')].map((e) => (e.textContent || '').trim())
      }
    })
    /*
     * 造的数据里 `cardId` 是假的（板上没有这些卡），所以后端必然回 stale。
     * 这正好验到「逐条报结果」：失败的留在列表里并显示后端那句话。
     * 真正写盘成功那条路径由单卡（`RequirementCards`）既有判据覆盖——聚合卡只改调用分流。
     */
    chk(confAfter.errs.length === 4 && confAfter.errs.every((x) => /#18 这张卡不在了/.test(x)), '失败的逐条报出后端原因（4 条 stale）', JSON.stringify(confAfter.errs.slice(0, 2)))
    chk(confAfter.rows[0] === conf.before[0], '失败的不被移除（仍 5 行，含未勾那条）', `rows=${confAfter.rows[0]} was=${conf.before[0]}`)
    chk(
      confAfter.rows.slice(1).join(',') === conf.before.slice(1).join(','),
      '别的组一行都没少（不串组）',
      JSON.stringify({ after: confAfter.rows, before: conf.before })
    )
    chk(confAfter.toast.some((x) => /4 条未能确认/.test(x)), 'toast 一行摘要「4 条未能确认」', JSON.stringify(confAfter.toast))
    await page.screenshot({ path: path.join(OUT, 'real-confirm-stale.png'), fullPage: false })

    console.log('\n--- 5. 全部否决（取最后一张聚合卡）---')
    const target = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.reqbatch')]
      const c = cards[cards.length - 1]
      const owner = c.querySelector('.reqbatch__owner').textContent.trim()
      const n = c.querySelectorAll('.reqbatch__row').length
      c.querySelectorAll('.reqbatch__box').forEach((b) => {
        if (b.checked) b.click()
      })
      /*
       * 底栏**按角色找按钮，不能按下标**：`feat/reqbatch-overflow` 把「全选 / 取消全选」
       * 从单独一行（`.reqbatch__bar`）挪进了底栏最左，底栏变成
       * `[全选][否决][确认选中]` 三个按钮。原来写死 `bs[0]`=否决、`bs[1]`=确认，
       * 于是本条判据把「全选」当成否决读 textContent、把「否决」当成确认读 disabled，
       * 后续点击也点在「全选」上（不弹确认框），一节 9 条断言全红——判据过时，不是产品错。
       */
      const btns = [...c.querySelectorAll('.autotaskcard__cfoot .btn')]
      const confirmBtn = c.querySelector('.autotaskcard__cfoot .btn--primary')
      const rejectBtn = btns.find((b) => /否决/.test(b.textContent || ''))
      const selectAllBtn = c.querySelector('.autotaskcard__cfoot .reqbatch__selectall')
      return {
        owner,
        n,
        btnCount: btns.length,
        selectAllText: selectAllBtn ? selectAllBtn.textContent.trim() : null,
        confirmText: confirmBtn ? confirmBtn.textContent.trim() : null,
        confirmDisabled: confirmBtn ? confirmBtn.disabled : null,
        rejectText: rejectBtn ? rejectBtn.textContent.trim() : null,
        rejectDisabled: rejectBtn ? rejectBtn.disabled : null
      }
    })
    const seq = target.owner.split(' ')[0]
    chk(/^#\d+ /.test(target.owner), `最后一张聚合卡是 ${seq}，${target.n} 条`, target.owner)
    chk(target.btnCount === 3 && target.selectAllText === '全选', '底栏三个按钮：全选 / 否决 / 确认选中', `btn=${target.btnCount} 全选按钮=${target.selectAllText}`)
    chk(target.confirmDisabled === true, '取消全选后「确认选中」禁用', `disabled=${target.confirmDisabled} 文案=${target.confirmText}`)
    chk(
      target.rejectDisabled === false && (target.rejectText || '').includes(`(${target.n})`),
      `「全部否决」仍可用、作用于全部 ${target.n} 条`,
      `disabled=${target.rejectDisabled} 文案=${target.rejectText}`
    )

    /* 记下否决前后的条数，用来验「重开后不再出现」。 */
    const beforeRows = await page.evaluate(() => document.querySelectorAll('.reqbatch__row').length)
    const beforeCards = await page.evaluate(() => document.querySelectorAll('.reqbatch').length)
    await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.reqbatch')]
      const c = cards[cards.length - 1]
      const btn = [...c.querySelectorAll('.autotaskcard__cfoot .btn')].find((b) => /否决/.test(b.textContent || ''))
      if (!btn) throw new Error('底栏里找不到「否决」按钮')
      btn.click()
    })
    await sleep(400)
    /* 二次确认框在 Electron 里是页面内 DOM（`useDialog`），点它的确认按钮。 */
    const dialogText = await page.evaluate(() => {
      const d = document.querySelector('[class*="dialog"], [role="dialog"]')
      return d ? (d.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120) : ''
    })
    chk(dialogText.includes(`否决这 ${target.n} 条决策候选`), '点「全部否决」先弹二次确认（写清条数）', dialogText)
    await page.screenshot({ path: path.join(OUT, 'real-reject-confirm.png'), fullPage: false })
    const confirmed = await page.evaluate(() => {
      const d = document.querySelector('[class*="dialog"], [role="dialog"]')
      if (!d) return false
      const btn = [...d.querySelectorAll('button')].find((b) => /否决/.test(b.textContent || ''))
      if (!btn) return false
      btn.click()
      return true
    })
    chk(confirmed, '确认框里点到「否决」按钮', String(confirmed))
    await sleep(1200)
    const afterReject = await page.evaluate(() => ({
      cards: document.querySelectorAll('.reqbatch').length,
      rows: document.querySelectorAll('.reqbatch__row').length,
      owners: [...document.querySelectorAll('.reqbatch__owner')].map((e) => e.textContent.trim().split(' ')[0]),
      toast: [...document.querySelectorAll('.toast')].map((e) => (e.textContent || '').trim())
    }))
    chk(afterReject.cards === beforeCards - 1, `否决后 ${seq} 那张聚合卡消失`, `cards=${afterReject.cards} was=${beforeCards}`)
    chk(afterReject.rows === beforeRows - target.n, `该组 ${target.n} 条从列表移除`, `rows=${afterReject.rows} was=${beforeRows}`)
    chk(afterReject.toast.some((x) => x.includes(`已否决 ${target.n} 条`)), `toast 报「已否决 ${target.n} 条」`, JSON.stringify(afterReject.toast))
    chk(!afterReject.owners.includes(seq), `${seq} 不再出现在任何聚合卡卡头`, JSON.stringify(afterReject.owners))
    await page.screenshot({ path: path.join(OUT, 'real-rejected.png'), fullPage: false })

    console.log('\n--- 5. 重开后不再出现 ---')
    /* 切到别的会话再切回来：走的是同一条重建链路（`chat-display.ts` 读边车终态）。 */
    await page.evaluate(() => {
      const el = [...document.querySelectorAll('.cf-thread')].find((e) => /你好，你能做什么/.test(e.textContent || ''))
      if (el) el.click()
    })
    await sleep(1200)
    await page.evaluate(() => {
      const el = [...document.querySelectorAll('.cf-thread')].find((e) => /QA 聚合卡 21 条/.test(e.textContent || ''))
      if (el) el.click()
    })
    await sleep(1500)
    const reopened = await page.evaluate(() => ({
      cards: document.querySelectorAll('.reqbatch').length,
      owners: [...document.querySelectorAll('.reqbatch__owner')].map((e) => e.textContent.trim().split(' ')[0])
    }))
    chk(reopened.cards === afterReject.cards && !reopened.owners.includes(seq), `重开后 ${seq} 那张不再出现（终态已落边车）`, JSON.stringify(reopened))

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
