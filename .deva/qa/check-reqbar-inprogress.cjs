/*
 * 会话多卡并行（在办集合 + 单焦点）判据 —— RequirementBar 的回归断言（5173 mock，headless 单页）。
 *
 * 断言（按验收口径，选会话「把导入失败文案统一口径」）：
 *   0. 弹层里**没有任何「当前」文字/标签**（用户取消了这个名分），唯一的文字状态词是「在办」
 *   1. 胶囊可视文字「在办 3 / 共 5」，无障碍文案「在办 3 张，共 5 张关联需求」
 *      （已结项卡 #121 不计入总数：会话弹层不再展示 / 统计已结项卡）
 *   2. 默认展开的组 = 含在办卡的两组（#101、#102）；「不属于任何归类」在最上但折叠
 *   3. 在办 3 行带 `.reqbar__acttag`（#92 / #112 / #123）；其余行没有
 *   4. 圆点（`.reqbar__recentdot`，含义 = 最近活动那张）唯一、只落在 #92 行上；#92 同时带「在办」与卡住红三角
 *   5. #101 分节 = 实现中 2 / 待澄清 1；#102 = 实现中 1；弹层里没有「已结项」分节 / 行 / 文字（#121 被过滤）
 *   6. hover 只留行高亮、没有第二个动作按钮（行内无 `.cf-members__ib`）；点 #112 行本体 → 打开 #112 那张卡
 *   7. 关掉重开 → 回到默认（两组展开、圆点仍只落 #92）
 *   8. k=0 回落：把三张在办卡挪出「实现中」列（#92 挪「已取消」列——新口径下它有决策留痕，
 *      只挪去待澄清仍算在办；#112 / #123 没留痕，挪去待澄清），胶囊只显总数「5」、无障碍回
 *      「5 张关联需求」、无「在办」标签、默认只展开最近活动那张所在组（#101）
 *   9. 流式期间不做卡住判定：`chat.__previewRunning('sess_preview_1', true)` 后 #92 不带红三角、
 *      入口总点不亮红（其余「在办」/圆点不变）；`__previewRunning(..., false)` 后按真实队列状态恢复红标
 *  10. 队列订阅（5 秒轮询已撤）：`board.__previewQueueChanged({ entries: [...加一条待处理] })` 后
 *      100ms 内行内待处理橙点出现（入口总点仍是红，卡住优先于待处理），不是等轮询；
 *      推回种子快照后橙点消失、只剩 #92 红三角
 *  11. 组头在办数：有在办的组在组头显式显示「在办 k」（#101 在办 2、#102 在办 1，与胶囊同口径：
 *      各组之和 = 胶囊在办数）；无在办的组（不属于任何归类）不出现「在办」、保持列名；
 *      k=0 时所有组头都不出现「在办」
 *  12. 自动刷新：板数据一变（mock 桥写盘 + 广播），不刷新页面胶囊与组头在 100ms 内跟着变
 *      （k=0 态下把 #123 强推回「实现中」→ 胶囊「在办 1 / 共 5」、#102 组头出现「在办 1」，#101 仍无）
 *  13. #98 在办新口径（看留痕）：换会话 sess_preview_2 —— 胶囊「在办 20 / 共 52」（#8 停在方案确认
 *      但带 2 条评论 → 算在办）；归类 #107 的 8 张判定样本：
 *      · 反向：草稿 / 已取消列（带评论）/ 已搁置 / childState done / childState dropped 五张都渲染成
 *        普通行、无在办标签，也不进组头与胶囊计数；#107 组头「3/12 · 在办 3」（done 那张仍计入进度分子）
 *      · 正向：只有评论（#176）/ 决策（#177）/ 功能点（#178）留痕、不在实现中的三张都算在办并带「在办」标签
 *      · 不属于任何归类组头「0/2 · 在办 2」（#8 + #170）；无在办组 #108–#110 保持列名；各组之和 = 20
 *
 * 口径注（#98）：在办 = 正式卡（`!draft`）、未结项（`!closedAt`）、不在 `cancel` 列、未搁置
 * （`!shelvedAt`）、`childState` 不是 done / dropped，且（列在 `building` 或 任一留痕非空：
 * decisions / milestones / commits / verifications / comments / features）。
 *
 * 用法：先把 5173 预览起着（`npm run dev:renderer` 或正在跑的 Electron dev 实例），
 *       再 `node .deva/qa/check-reqbar-inprogress.cjs`。
 */
const fs = require('fs')
const path = require('path')
const REPO = path.join(__dirname, '..', '..')
const OUT = path.join(REPO, '.deva', 'design', 'shots')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const findChrome = () =>
  [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ]
    .filter(Boolean)
    .find((p) => fs.existsSync(p))

const log = []
const ok = (name, cond, extra) => log.push(`${cond ? 'PASS' : 'FAIL'} ${name}${extra ? ' :: ' + extra : ''}`)

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const browser = await puppeteer.launch({ executablePath: chrome, headless: 'new', args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text())
    })
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 })
    await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle0' })
    await sleep(900)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await sleep(150)

    const openSession = async (title) => {
      await page.evaluate((t) => {
        const hit = [...document.querySelectorAll('.cf-thread')].find((e) => (e.textContent || '').includes(t))
        hit?.click()
      }, title)
      await sleep(1100)
    }
    /* 会话头有多个 `.cf-members__entry`（定时任务 / 成员 / 关联需求），按 aria-label 认得需求徽标。 */
    const pillInfo = () =>
      page.evaluate(() => {
        const b = [...document.querySelectorAll('.cf-members__entry')].find((x) =>
          /关联需求/.test(x.getAttribute('aria-label') || '')
        )
        return { text: b?.innerText.replace(/\s+/g, ' ').trim() ?? null, aria: b?.getAttribute('aria-label') ?? null, open: b?.getAttribute('aria-expanded') }
      })
    const clickPill = async () => {
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('.cf-members__entry')].find((x) =>
          /关联需求/.test(x.getAttribute('aria-label') || '')
        )
        b?.click()
      })
      await sleep(500)
    }
    const drawer = () =>
      page.evaluate(() => {
        const dd = document.querySelector('.cf-members__dd')
        if (!dd) return { dd: false }
        const grps = [...dd.querySelectorAll('.reqbar__grp')].map((g) => ({
          head: g.querySelector('.reqbar__grphead')?.innerText.replace(/\s+/g, ' ').trim(),
          open: g.classList.contains('is-open'),
          rows: [...g.querySelectorAll('.reqbar__row')].map((r) => ({
            name: r.querySelector('.cf-members__name')?.textContent?.trim(),
            recent: r.classList.contains('is-recent'),
            inprog: r.classList.contains('is-inprogress'),
            acttag: Boolean(r.querySelector('.reqbar__acttag')),
            dot: Boolean(r.querySelector('.reqbar__recentdot')),
            stuck: Boolean(r.querySelector('.reqbar__st.is-stuck'))
          })),
          sections: [...g.querySelectorAll('.reqbar__sect')].map((s) => ({
            name: s.querySelector('.reqbar__sectname')?.textContent?.trim(),
            n: Number(s.querySelector('.reqbar__sectn')?.textContent ?? '0')
          }))
        }))
        const rows = grps.flatMap((g) => g.rows)
        return {
          dd: true,
          groups: grps.length,
          openHeads: grps.filter((g) => g.open).map((g) => g.head),
          allHeads: grps.map((g) => g.head),
          grps,
          acttagCount: rows.filter((r) => r.acttag).length,
          inprogCount: rows.filter((r) => r.inprog).length,
          recentRows: rows.filter((r) => r.recent).map((r) => r.name),
          recentDots: rows.filter((r) => r.dot).length,
          dotNodes: dd.querySelectorAll('.reqbar__recentdot').length,
          text: dd.textContent || '',
          /* 「当前」必须是零：标签节点数 + 弹层可见文字里出现「当前」的次数。 */
          curTagNodes: dd.querySelectorAll('.reqbar__curtag, .reqbar__grpcur').length,
          curTextHits: (dd.textContent || '').split('当前').length - 1
        }
      })

    await openSession('把导入失败文案统一口径')
    const p1 = await pillInfo()
    ok('胶囊可视文字 = 在办 3 / 共 5（已结项 #121 不计入）', p1.text === '在办 3 / 共 5', String(p1.text))
    ok('胶囊无障碍文案 = 在办 3 张，共 5 张关联需求', p1.aria === '在办 3 张，共 5 张关联需求', String(p1.aria))

    await clickPill()
    const d1 = await drawer()
    ok('弹层出现', d1.dd === true)
    /* 只有本会话关联到卡的组才出现：无归类 + #101 + #102 共 3 组
       （10 个归类的大组密度在 sess_preview_2「新工作区选择器的起点」那边验）。 */
    ok('组数 3（无归类 + #101 + #102）', d1.groups === 3, `groups=${d1.groups}`)
    ok('「不属于任何归类」排最上', /^不属于任何归类/.test(d1.allHeads[0] || ''), d1.allHeads[0])
    ok(
      '默认只展开含在办卡的两组（#101、#102）',
      d1.openHeads.length === 2 &&
        /^#101 /.test(d1.openHeads[0] || '') &&
        /^#102 /.test(d1.openHeads[1] || ''),
      JSON.stringify(d1.openHeads)
    )
    ok(
      '弹层里没有任何「当前」文字 / 标签（唯一的文字状态词是「在办」）',
      d1.curTagNodes === 0 && d1.curTextHits === 0,
      `curTagNodes=${d1.curTagNodes} curTextHits=${d1.curTextHits}`
    )
    ok('在办 3 行、全部带「在办」标签', d1.inprogCount === 3 && d1.acttagCount === 3, `inprog=${d1.inprogCount} acttag=${d1.acttagCount}`)
    const inprogNames = d1.grps.flatMap((g) => g.rows).filter((r) => r.inprog).map((r) => r.name)
    ok(
      '在办三行 = #92 / #112 / #123',
      JSON.stringify(inprogNames.map((n) => (n || '').split(' ')[0])) === JSON.stringify(['#92', '#112', '#123']),
      JSON.stringify(inprogNames.map((n) => (n || '').split(' ')[0]))
    )
    ok(
      '圆点唯一、只落在最近活动那张 #92 行上',
      d1.recentRows.length === 1 && /^#92 /.test(d1.recentRows[0] || '') && d1.recentDots === 1 && d1.dotNodes === 1,
      `recent=${JSON.stringify(d1.recentRows)} dots=${d1.recentDots}/${d1.dotNodes}`
    )
    const recent92 = d1.grps.flatMap((g) => g.rows).find((r) => /^#92 /.test(r.name || ''))
    ok('#92 带「在办」标签、前置圆点与卡住红三角', Boolean(recent92 && recent92.acttag && recent92.dot && recent92.stuck), JSON.stringify(recent92))
    const g101 = d1.grps.find((g) => /^#101 /.test(g.head || ''))
    const g102 = d1.grps.find((g) => /^#102 /.test(g.head || ''))
    ok(
      '#101 分节 = 实现中 2 / 待澄清 1（没有已结项分节）',
      JSON.stringify(g101?.sections) ===
        JSON.stringify([
          { name: '实现中', n: 2 },
          { name: '待澄清', n: 1 }
        ]),
      JSON.stringify(g101?.sections)
    )
    ok('#102 分节 = 实现中 1', JSON.stringify(g102?.sections) === JSON.stringify([{ name: '实现中', n: 1 }]), JSON.stringify(g102?.sections))
    const r120 = g101?.rows.find((r) => /^#120 /.test(r.name || ''))
    ok('「待澄清」一行普通行（无在办标签、无圆点）', Boolean(r120 && !r120.acttag && !r120.dot), JSON.stringify({ r120 }))
    /* 已结项卡不再展示也不计数：#121 是 sess_preview_1 的已结项关联卡（#101 下 closedAt），
       它必须被过滤掉——整张弹层没有「已结项」分节 / 行 / 文字。 */
    const allSectionNames = d1.grps.flatMap((g) => g.sections.map((s) => s.name))
    const allRowNames = d1.grps.flatMap((g) => g.rows.map((r) => r.name || ''))
    ok(
      '弹层不展示已结项卡：#121 不出现、无「已结项」分节、文字里无「已结项」',
      !allSectionNames.includes('已结项') &&
        !allRowNames.some((n) => /^#121 /.test(n)) &&
        !/已结项/.test(d1.text || ''),
      `sections=${JSON.stringify(allSectionNames)} rows=${JSON.stringify(allRowNames.map((n) => n.split(' ')[0]))}`
    )

    /* 组头在办数：有在办的组在组头显式写出「在办 k」（与胶囊同口径），无在办的组保持列名。 */
    const inprogOfHead = (head) => {
      const m = /在办\s*(\d+)/.exec(head || '')
      return m ? Number(m[1]) : 0
    }
    const head101 = g101?.head
    const head102 = g102?.head
    const gNone = d1.grps.find((g) => /^不属于任何归类/.test(g.head || ''))
    ok(
      '组头有在办时显示「在办 k」：#101 在办 2、#102 在办 1',
      inprogOfHead(head101) === 2 && inprogOfHead(head102) === 1,
      JSON.stringify({ head101, head102 })
    )
    ok(
      '组头进度按归类全部子卡算（含已结项子卡，不漏算）：#101 = 2/13、#102 = 3/9',
      / 2\/13 · /.test(head101 || '') && / 3\/9 · /.test(head102 || ''),
      JSON.stringify({ head101, head102 })
    )
    ok(
      '组头在办数与胶囊同口径：各组之和 = 胶囊在办 3',
      d1.grps.reduce((s, g) => s + inprogOfHead(g.head), 0) === 3,
      JSON.stringify(d1.grps.map((g) => g.head))
    )
    ok(
      '无在办的组不出现「在办」，保持列名：不属于任何归类 0/1 · 待澄清',
      /^不属于任何归类 0\/1 · 待澄清$/.test(gNone?.head || '') && !/在办/.test(gNone?.head || ''),
      String(gNone?.head)
    )

    await page.screenshot({
      path: path.join(OUT, 'req-drawer-inprogress-1280.png'),
      clip: { x: 0, y: 0, width: 1280, height: 780 }
    })

    /* ── 流式期间不做卡住判定（去掉假红标）；回合结束按真实队列状态恢复 ──
       `chat.__previewRunning` 走真实事件通道（turn_start / done），store 的 sessionStates[].streaming 才会变。 */
    const stuckProbe = () =>
      page.evaluate(() => {
        const dd = document.querySelector('.cf-members__dd')
        const rows = [...(dd?.querySelectorAll('.reqbar__row') ?? [])]
        const r92 = rows.find((r) => (r.querySelector('.cf-members__name')?.textContent || '').startsWith('#92 '))
        const entry = [...document.querySelectorAll('.cf-members__entry')].find((x) =>
          /关联需求/.test(x.getAttribute('aria-label') || '')
        )
        return {
          stuckMarks: dd ? dd.querySelectorAll('.reqbar__st.is-stuck').length : -1,
          r92Stuck: Boolean(r92?.querySelector('.reqbar__st.is-stuck')),
          r92Acttag: Boolean(r92?.querySelector('.reqbar__acttag')),
          r92Dot: Boolean(r92?.querySelector('.reqbar__recentdot')),
          entryStuckDot: Boolean(entry?.querySelector('.reqbar__entrydot.is-stuck'))
        }
      })
    const before = await stuckProbe()
    ok('前置：默认 #92 带卡住红三角、入口亮红点', before.stuckMarks === 1 && before.r92Stuck && before.entryStuckDot, JSON.stringify(before))
    await page.evaluate(() => window.deva.chat.__previewRunning('sess_preview_1', true))
    await sleep(500)
    const during = await stuckProbe()
    ok(
      'streaming 时不做卡住判定：无红三角、入口不亮红（在办标签与圆点照旧）',
      during.stuckMarks === 0 && !during.r92Stuck && !during.entryStuckDot && during.r92Acttag && during.r92Dot,
      JSON.stringify(during)
    )
    await page.evaluate(() => window.deva.chat.__previewRunning('sess_preview_1', false))
    await sleep(500)
    const after = await stuckProbe()
    ok('回合结束后按真实队列状态恢复红标', after.stuckMarks === 1 && after.r92Stuck && after.entryStuckDot, JSON.stringify(after))

    /* ── 队列订阅：mock 推一次变更，100ms 内出现待处理橙点（证明不是 5 秒轮询） ──
       `board.onQueueChanged` 订阅后只在该推送到达时更新；`setInterval(5000)` 已撤。 */
    const pushed = await page.evaluate(async () => {
      const t0 = performance.now()
      window.deva.board.__previewQueueChanged({
        entries: [
          { sessionId: 'sess_preview_1', cardId: 'card_req_7', comments: 1, dueAt: Date.now() + 600000 },
          { sessionId: 'sess_preview_1', cardId: 'card_req_scope', comments: 2, dueAt: Date.now() - 30000 },
          /* 新增一条：在办卡 `card_cat_101_i2` 来了 2 条待处理评论（橙点态）。 */
          { sessionId: 'sess_preview_1', cardId: 'card_cat_101_i2', comments: 2, dueAt: Date.now() + 600000 }
        ]
      })
      const deadline = t0 + 100
      while (performance.now() < deadline) {
        const dd = document.querySelector('.cf-members__dd')
        const pending = dd?.querySelector('.reqbar__st.is-pending')
        if (pending) {
          const row = pending.closest('.reqbar__row')
          const entry = [...document.querySelectorAll('.cf-members__entry')].find((x) =>
            /关联需求/.test(x.getAttribute('aria-label') || '')
          )
          return {
            ms: Math.round(performance.now() - t0),
            name: (row?.querySelector('.cf-members__name')?.textContent || '').slice(0, 14),
            pendingRows: dd.querySelectorAll('.reqbar__st.is-pending').length,
            entryDotClass: entry?.querySelector('.reqbar__entrydot')?.className || '',
            stuck: dd.querySelectorAll('.reqbar__st.is-stuck').length
          }
        }
        await new Promise((r) => setTimeout(r, 5))
      }
      return { ms: -1 }
    })
    ok(
      'mock 推队列变更后 100ms 内出现待处理橙点（订阅生效，不是 5 秒轮询）',
      pushed.ms >= 0 && pushed.ms <= 100 && /^#\d+ /.test(pushed.name || ''),
      JSON.stringify(pushed)
    )
    ok(
      '待处理橙点挂在行内（#112），入口总点仍是红（卡住优先于待处理）、#92 红三角仍在',
      pushed.pendingRows === 1 && /is-stuck/.test(pushed.entryDotClass || '') && pushed.stuck === 1,
      JSON.stringify(pushed)
    )
    await page.evaluate(() => window.deva.board.__previewQueueChanged())
    await sleep(120)
    const restoredQ = await page.evaluate(() => {
      const dd = document.querySelector('.cf-members__dd')
      return {
        pendingMarks: dd ? dd.querySelectorAll('.reqbar__st.is-pending').length : -1,
        stuckMarks: dd ? dd.querySelectorAll('.reqbar__st.is-stuck').length : -1
      }
    })
    ok(
      '推回种子快照后橙点消失、只剩 #92 红三角',
      restoredQ.pendingMarks === 0 && restoredQ.stuckMarks === 1,
      JSON.stringify(restoredQ)
    )

    /* ── 关掉重开：回到默认 ── */
    await clickPill()
    ok('再点胶囊收起弹层', (await drawer()).dd === false)
    await clickPill()
    const d3 = await drawer()
    ok(
      '重开后默认展开仍是 #101、#102 两组',
      d3.openHeads.length === 2 && /^#101 /.test(d3.openHeads[0] || '') && /^#102 /.test(d3.openHeads[1] || ''),
      JSON.stringify(d3.openHeads)
    )
    ok(
      '重开后圆点仍只落 #92、仍无「当前」文字',
      d3.recentRows.length === 1 && /^#92 /.test(d3.recentRows[0] || '') && d3.curTagNodes === 0 && d3.curTextHits === 0,
      JSON.stringify(d3.recentRows)
    )

    /* ── hover 不再出任何动作按钮；点 #112 行本体打开的是 #112 那张卡（不标任何名分） ── */
    const rowHandle = await page.evaluateHandle(() =>
      [...document.querySelectorAll('.reqbar__row')].find((r) => (r.querySelector('.cf-members__name')?.textContent || '').startsWith('#112 '))
    )
    if (rowHandle.asElement()) await rowHandle.asElement().hover()
    await sleep(200)
    const rowActs = await page.evaluate(
      (row) => ({
        ib: row ? row.querySelectorAll('.cf-members__ib').length : -1,
        acts: row ? row.querySelectorAll('.cf-members__acts').length : -1,
        ibInDd: document.querySelectorAll('.reqbar__row .cf-members__ib').length,
        hoverBg: row ? getComputedStyle(row).backgroundColor : null
      }),
      rowHandle
    )
    ok(
      'hover #112 行只留高亮、行内没有第二个动作按钮（无 .cf-members__ib / .cf-members__acts）',
      rowActs.ib === 0 && rowActs.acts === 0 && rowActs.ibInDd === 0 && rowActs.hoverBg !== 'rgba(0, 0, 0, 0)',
      JSON.stringify(rowActs)
    )
    const openBtn = await page.evaluateHandle((row) => row?.querySelector('.cf-members__open'), rowHandle)
    if (openBtn.asElement()) await openBtn.asElement().click()
    await sleep(900)
    const opened = await page.evaluate(() => {
      const detail = document.querySelector('.bd__detailwrap')
      return {
        detail: Boolean(detail),
        text: (detail?.textContent || '').replace(/\s+/g, ' ').slice(0, 400),
        has112: (detail?.textContent || '').includes('#112'),
        hasTitle: (detail?.textContent || '').includes('详情页页签吸顶后阴影过重')
      }
    })
    ok('点行本体后跳到看板并打开 #112 那张卡', opened.detail && opened.has112 && opened.hasTitle, JSON.stringify({ detail: opened.detail, has112: opened.has112, hasTitle: opened.hasTitle }))

    /* ── k=0 回落：重载回会话，把那三张在办卡挪出「实现中」列 ──
       新口径（#98）下 #92 有决策留痕，只挪到 clarify 仍然算在办；所以 #92 挪进「已取消」列
       （cancel 列优先于留痕，不算在办），没留痕的 #112 / #123 挪到 clarify。 */
    await page.reload({ waitUntil: 'networkidle0' })
    await sleep(900)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await openSession('把导入失败文案统一口径')
    await page.evaluate(async () => {
      await window.deva.board.setColumn('card_req_scope', 'cancel', false)
      for (const id of ['card_cat_101_i2', 'card_cat_102_i1']) {
        await window.deva.board.setColumn(id, 'clarify', false)
      }
    })
    await sleep(500)
    const p3 = await pillInfo()
    ok('k=0：胶囊只显总数「5」', p3.text === '5', String(p3.text))
    ok('k=0：无障碍文案回「5 张关联需求」', p3.aria === '5 张关联需求', String(p3.aria))
    await clickPill()
    const d4 = await drawer()
    ok('k=0：没有任何在办标签 / is-inprogress 行', d4.acttagCount === 0 && d4.inprogCount === 0, `acttag=${d4.acttagCount} inprog=${d4.inprogCount}`)
    ok('k=0：默认只展开最近活动那张所在组（#101）', d4.openHeads.length === 1 && /^#101 /.test(d4.openHeads[0] || ''), JSON.stringify(d4.openHeads))
    ok(
      'k=0：圆点仍只落 #92，弹层里仍没有「当前」文字',
      d4.recentRows.length === 1 && /^#92 /.test(d4.recentRows[0] || '') && d4.curTagNodes === 0 && d4.curTextHits === 0,
      JSON.stringify(d4.recentRows)
    )
    const g101b = d4.grps.find((g) => /^#101 /.test(g.head || ''))
    ok(
      'k=0：#101 分节 = 待澄清 2 / 已取消 1（#92 在已取消列；无已结项分节）',
      JSON.stringify(g101b?.sections) ===
        JSON.stringify([
          { name: '待澄清', n: 2 },
          { name: '已取消', n: 1 }
        ]),
      JSON.stringify(g101b?.sections)
    )
    ok(
      'k=0：弹层里仍无已结项卡 / 「已结项」文字',
      !d4.grps.flatMap((g) => g.rows.map((r) => r.name || '')).some((n) => /^#121 /.test(n)) && !/已结项/.test(d4.text || ''),
      `rows=${JSON.stringify(d4.grps.flatMap((g) => g.rows.map((r) => (r.name || '').split(' ')[0])))}`
    )
    ok(
      'k=0：所有组头都不出现「在办」，保持列名（#101 末尾是 · 待澄清）',
      d4.grps.every((g) => !/在办/.test(g.head || '')) && /^#101 .+ · 待澄清$/.test(g101b?.head || ''),
      JSON.stringify(d4.grps.map((g) => g.head))
    )
    await page.screenshot({
      path: path.join(OUT, 'req-drawer-inprogress-k0-1280.png'),
      clip: { x: 0, y: 0, width: 1280, height: 780 }
    })

    /* ── 自动刷新：板数据一变，胶囊与组头不刷新页面就在 100ms 内跟着变 ──
       此刻是 k=0（#92 在「已取消」、#112 / #123 在「待澄清」）。通过 mock 桥把 #123
       （card_cat_102_i1）从「待澄清」强推到「实现中」——走真实写入 + 广播（notifyBoard → onChanged），
       计时从写盘那一刻起，直到胶囊与 #102 组头同时反映新的在办数（1），#101 仍无「在办」。 */
    const refreshed = await page.evaluate(async () => {
      const t0 = performance.now()
      await window.deva.board.advanceForce('card_cat_102_i1', 'building', false)
      const read = () => {
        const entry = [...document.querySelectorAll('.cf-members__entry')].find((x) =>
          /关联需求/.test(x.getAttribute('aria-label') || '')
        )
        const headOf = (seq) =>
          [...document.querySelectorAll('.reqbar__grp')]
            .find((g) => new RegExp(`^#${seq} `).test(g.querySelector('.reqbar__grphead')?.innerText.replace(/\s+/g, ' ').trim() || ''))
            ?.querySelector('.reqbar__grphead')
            ?.innerText.replace(/\s+/g, ' ')
            .trim() ?? null
        return {
          pill: entry?.innerText.replace(/\s+/g, ' ').trim() ?? null,
          head102: headOf(102),
          head101: headOf(101)
        }
      }
      const deadline = t0 + 100
      let last = read()
      while (performance.now() < deadline) {
        last = read()
        if (last.pill === '在办 1 / 共 5' && /在办\s*1/.test(last.head102 || '')) break
        await new Promise((r) => setTimeout(r, 4))
      }
      return { ms: Math.round(performance.now() - t0), ...last }
    })
    ok(
      '自动刷新：把 #123 推回实现中，不刷新页面 100ms 内胶囊变「在办 1 / 共 5」、#102 组头出现「在办 1」、#101 仍无「在办」',
      refreshed.ms <= 100 &&
        refreshed.pill === '在办 1 / 共 5' &&
        /在办\s*1/.test(refreshed.head102 || '') &&
        !/在办/.test(refreshed.head101 || ''),
      JSON.stringify(refreshed)
    )

    /* ── #98 在办口径（看留痕）：换会话 sess_preview_2 验判定样本 ──
       mock 归类 #107 下挂 8 张样本（#171–#178）：
         · 反向五张（都在实现中列，各被一个条件刷掉）：#171 草稿、#172 已取消列（带评论）、
           #173 已搁置、#174 childState done、#175 childState dropped；
         · 正向三张（不在实现中列，只有一种留痕）：#176 评论、#177 决策、#178 功能点。
       另外 board-data 的 #8（方案确认、2 条评论）也按留痕进入在办 → 胶囊在办 20（16 实现中 + #8 + 3 张样本）。 */
    await page.reload({ waitUntil: 'networkidle0' })
    await sleep(900)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await openSession('新工作区选择器的起点')
    const p2 = await pillInfo()
    ok('sess2 胶囊：在办 20 / 共 52（#8 评论留痕 + #107 三张留痕样本计入）', p2.text === '在办 20 / 共 52', String(p2.text))
    ok('sess2 胶囊无障碍文案 = 在办 20 张，共 52 张关联需求', p2.aria === '在办 20 张，共 52 张关联需求', String(p2.aria))
    await clickPill()
    const d5 = await drawer()
    const g107 = d5.grps.find((g) => /^#107 /.test(g.head || ''))
    const gNone2 = d5.grps.find((g) => /^不属于任何归类/.test(g.head || ''))
    ok(
      'sess2：组数 11、默认展开 8 个含在办卡的组（#107 因留痕样本进入在办）',
      d5.groups === 11 && d5.openHeads.length === 8,
      `groups=${d5.groups} open=${d5.openHeads.length}`
    )
    ok(
      'sess2：各组组头在办数之和 = 胶囊在办 20',
      d5.grps.reduce((s, g) => s + inprogOfHead(g.head), 0) === 20,
      JSON.stringify(d5.grps.map((g) => g.head))
    )
    ok(
      '#107 组头 = 3/12 · 在办 3（done 样本仍计入进度分子，搁置 / dropped 不算已交付）',
      /^#107 导入导出与备份 3\/12 · 在办 3$/.test(g107?.head || ''),
      String(g107?.head)
    )
    ok(
      '#107 分节 = 实现中 4 / 方案确认 1 / 澄清确认 1 / 待澄清 3 / 已取消 1',
      JSON.stringify(g107?.sections) ===
        JSON.stringify([
          { name: '实现中', n: 4 },
          { name: '方案确认', n: 1 },
          { name: '澄清确认', n: 1 },
          { name: '待澄清', n: 3 },
          { name: '已取消', n: 1 }
        ]),
      JSON.stringify(g107?.sections)
    )
    const rows107 = g107?.rows ?? []
    const rowOf107 = (seq) => rows107.find((r) => new RegExp(`^#${seq} `).test(r.name || ''))
    const NEG = [
      [171, '草稿'],
      [172, '已取消列'],
      [173, '已搁置'],
      [174, 'childState done'],
      [175, 'childState dropped']
    ]
    const negBad = NEG.filter(([seq]) => {
      const r = rowOf107(seq)
      return !r || r.inprog || r.acttag
    })
    ok(
      '反向：草稿 / 已取消列（带评论）/ 已搁置 / childState done / dropped 五张都是普通行（无在办标签）',
      negBad.length === 0,
      negBad.length ? JSON.stringify(negBad.map(([s, n]) => `#${s}${n}`)) : JSON.stringify(NEG.map(([s]) => `#${s}`))
    )
    const POS = [
      [176, '评论'],
      [177, '决策'],
      [178, '功能点']
    ]
    const posBad = POS.filter(([seq]) => {
      const r = rowOf107(seq)
      return !r || !r.inprog || !r.acttag
    })
    ok(
      '正向：留痕但不在实现中的三张（#176 评论 / #177 决策 / #178 功能点）都算在办并带「在办」标签',
      posBad.length === 0 && rows107.filter((r) => r.inprog).length === 3 && rows107.filter((r) => r.acttag).length === 3,
      `${JSON.stringify(rows107.filter((r) => r.inprog).map((r) => (r.name || '').split(' ')[0]))} rows=${rows107.length}`
    )
    const row8 = (gNone2?.rows ?? []).find((r) => /^#8 /.test(r.name || ''))
    const row170 = (gNone2?.rows ?? []).find((r) => /^#170 /.test(r.name || ''))
    ok(
      '#8（方案确认、2 条评论）按留痕算在办；不属于任何归类组头 = 0/2 · 在办 2（#8 与 #170）',
      Boolean(row8 && row8.inprog && row8.acttag && row170 && row170.inprog && row170.acttag) &&
        /^不属于任何归类 0\/2 · 在办 2$/.test(gNone2?.head || ''),
      JSON.stringify({ head: gNone2?.head, r8: row8?.inprog, r170: row170?.inprog })
    )
    const noInprogHeads = d5.grps.filter((g) => !/在办/.test(g.head || '')).map((g) => g.head)
    ok(
      '无在办的组保持列名：#108 1/3 · 方案确认、#109 0/3 · 方案确认、#110 1/2 · 澄清确认',
      JSON.stringify(noInprogHeads) ===
        JSON.stringify([
          '#108 手机与远程 1/3 · 方案确认',
          '#109 浏览器面板 0/3 · 方案确认',
          '#110 内置终端 1/2 · 澄清确认'
        ]),
      JSON.stringify(noInprogHeads)
    )
    ok(
      'sess2 弹层仍不展示已结项卡（#122 不出现、无「已结项」文字）',
      !/已结项/.test(d5.text || '') &&
        !d5.grps.flatMap((g) => g.rows.map((r) => r.name || '')).some((n) => /^#122 /.test(n)),
      JSON.stringify(d5.grps.flatMap((g) => g.sections.map((s) => s.name)))
    )
    await page.screenshot({
      path: path.join(OUT, 'req-drawer-inprogress-trace-1280.png'),
      clip: { x: 0, y: 0, width: 1280, height: 780 }
    })

    ok('控制台无报错', errors.length === 0, errors.slice(0, 3).join(' | '))
  } finally {
    await browser.close()
  }
  console.log(log.join('\n'))
  const failed = log.filter((l) => l.startsWith('FAIL'))
  console.log(`\n${log.length - failed.length}/${log.length} passed`)
  if (failed.length) process.exitCode = 1
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
