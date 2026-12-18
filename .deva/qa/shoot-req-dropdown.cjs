/*
 * 关联需求弹层「按归类分组」的预览取证（mock，127.0.0.1:5173）。
 *
 * 2026-12-18 会话多卡并行改口径后：大组密度（10 个归类、50+ 张）挂在 `sess_preview_2`
 * 「新工作区选择器的起点」下；`sess_preview_1` 只剩 3 在办 + 1 非在办 + 草稿 #26
 * （已结项 #121 不计入、不展示），它的「在办 3 / 共 5」判据在 `check-reqbar-inprogress.cjs`。
 * 本脚本负责分组视觉与结构性断言。
 *
 * 出的图（`.deva/design/shots/`）：
 *   req-drawer-grouped-1280       宽窗、默认态（所有含在办卡的组展开）
 *   req-drawer-grouped-900        窄窗同一态
 *   req-drawer-collapsed-1280     全部折叠（11 个组头一屏）
 *   req-drawer-grouped-dark-1280  深色下同一态
 *   req-drawer-scrolled-1280      滚到组中间（组头吸顶）
 *   req-drawer-confirm-draft-kept-1280  #26 确认成立后不掉出弹层
 *
 * 断言（控制台打印，FAIL 会让退出码非 0）：
 *   · 默认展开 = **所有含在办卡的组**，其余折叠
 *   · 组头文案形如 `#101 … 3/11 · 在办 3`；有在办的组带「在办 k」，无在办的组不出现「在办」、
 *     保持列名（#98 在办 = 正式卡、未结项、不在 cancel 列、未搁置、childState 非 done/dropped，
 *     且列在 building 或 任一留痕非空：decisions / milestones / commits / verifications / comments / features）
 *   · 胶囊与组头在办数都按新口径：sess_preview_2 = 在办 20 / 共 52（#8 评论留痕 + #107 三张留痕样本），
 *     #107 组头 `3/12 · 在办 3`；无在办组只剩 #108–#110
 *   · 分节序 = 实现中 → 方案确认 → 澄清确认 → 待澄清（不出现「已结项」分节）
 *   · 弹层自身能滚、滚起来组头吸顶；点组头能收起（全收起 = 11 个组头一屏）
 *   · 圆点（最近活动那张）全场唯一、且弹层里没有任何「当前」文字
 *   · #26（来源会话草稿）确认成立后仍在弹层里，组头总数不变
 *
 * 用法：先 `npm run dev:renderer`（或已有 Electron dev 实例占着 5173），再跑本脚本。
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
    /* 预览沿用本地主题（这台机器是深色）；先钉浅色拍正片，深色单独一张。 */
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await sleep(200)

    const openSession = async (title) => {
      await page.evaluate((t) => {
        const hit = [...document.querySelectorAll('.cf-thread')].find((e) => (e.textContent || '').includes(t))
        hit?.click()
      }, title)
      await sleep(1200)
    }

    const openDrawer = async () => {
      await page.evaluate(() => {
        const pill = [...document.querySelectorAll('.cf-members__entry')].find((b) =>
          /关联需求/.test(b.getAttribute('aria-label') || '')
        )
        pill?.click()
      })
      await sleep(500)
    }

    const state = () =>
      page.evaluate(() => {
        const dd = document.querySelector('.cf-members__dd')
        if (!dd) return { dd: false }
        const grps = [...dd.querySelectorAll('.reqbar__grp')]
        const open = grps.filter((g) => g.classList.contains('is-open'))
        const info = grps.map((g) => ({
          head: g.querySelector('.reqbar__grphead')?.innerText.replace(/\s+/g, ' ').trim(),
          open: g.classList.contains('is-open'),
          hasInprog: g.querySelectorAll('.reqbar__row.is-inprogress').length > 0,
          /* 实际渲染出来的在办行数（折叠的组不渲染行，返回 0）。 */
          inprogRows: g.querySelectorAll('.reqbar__row.is-inprogress').length,
          sections: [...g.querySelectorAll('.reqbar__sectname')].map((e) => e.textContent.trim()),
          sectionNs: [...g.querySelectorAll('.reqbar__sectn')].map((e) => Number(e.textContent))
        }))
        const entry = [...document.querySelectorAll('.cf-members__entry')].find((x) =>
          /关联需求/.test(x.getAttribute('aria-label') || '')
        )
        return {
          dd: true,
          groups: grps.length,
          pillText: entry?.innerText.replace(/\s+/g, ' ').trim() ?? null,
          openCount: open.length,
          /* 默认展开是否恰好等于「含在办卡的组」集合（不多不少）。 */
          openEqualsInprog: grps.every((g) => g.classList.contains('is-open') === (g.querySelectorAll('.reqbar__row.is-inprogress').length > 0)),
          head: dd.querySelector('.cf-members__head')?.textContent?.trim(),
          heads: info.map((x) => x.head),
          info,
          openHead: info.find((x) => x.open)?.head,
          recentRows: [...dd.querySelectorAll('.reqbar__row.is-recent .cf-members__name')].map((e) => e.textContent.trim()),
          recentDots: dd.querySelectorAll('.reqbar__recentdot').length,
          curTagNodes: dd.querySelectorAll('.reqbar__curtag, .reqbar__grpcur').length,
          curTextHits: (dd.textContent || '').split('当前').length - 1,
          rows: [...dd.querySelectorAll('.reqbar__row .cf-members__name')].map((e) => e.textContent.trim()),
          scrollH: dd.scrollHeight,
          clientH: dd.clientHeight,
          bodyText: dd.textContent || ''
        }
      })

    await openSession('新工作区选择器的起点')
    await openDrawer()
    const s1 = await state()
    ok('弹层出现', s1.dd === true)
    ok('组数 11（10 归类 + 无归类）', s1.groups === 11, `groups=${s1.groups}`)
    ok('胶囊按 #98 留痕口径显示「在办 20 / 共 52」', s1.pillText === '在办 20 / 共 52', String(s1.pillText))
    ok('默认展开 = 全部含在办卡的组（不多不少）', s1.openEqualsInprog === true, `openCount=${s1.openCount}`)
    const head101 = s1.info.find((x) => /^#101 /.test(x.head || ''))?.head
    ok(
      '组头带序号/进度/最紧急列（有在办时尾项是「在办 k」）',
      /^#\d+ .+ \d+\/\d+ · (在办 \d+|实现中|方案确认|澄清确认|待澄清)$/.test(head101 || ''),
      String(head101)
    )
    const head107 = s1.info.find((x) => /^#107 /.test(x.head || ''))?.head
    ok(
      '#107 组头 = 3/12 · 在办 3（留痕样本三张算在办；草稿 / 取消 / 搁置 / done / dropped 五张不算）',
      head107 === '#107 导入导出与备份 3/12 · 在办 3',
      String(head107)
    )
    const g101 = s1.info.find((x) => /^#101 /.test(x.head || ''))
    ok(
      '#101 分节序 = 实现中→方案确认→澄清确认（3/3/2，无已结项）',
      JSON.stringify(g101?.sections) === JSON.stringify(['实现中', '方案确认', '澄清确认']) &&
        JSON.stringify(g101?.sectionNs) === JSON.stringify([3, 3, 2]),
      JSON.stringify({ s: g101?.sections, n: g101?.sectionNs })
    )
    ok(
      '任何组里都没有「已结项」分节（已结项卡整体不展示）',
      s1.info.every((g) => !g.sections.includes('已结项')) && !/已结项/.test(s1.bodyText || ''),
      JSON.stringify(s1.info.map((g) => g.sections).filter((s) => s.includes('已结项')))
    )
    ok(
      '圆点唯一（最近活动那张），且弹层里没有「当前」文字 / 标签',
      s1.recentRows.length === 1 && s1.recentDots === 1 && s1.curTagNodes === 0 && s1.curTextHits === 0,
      `recent=${JSON.stringify(s1.recentRows)} dots=${s1.recentDots} cur=${s1.curTagNodes}/${s1.curTextHits}`
    )
    ok('弹层自身可滚', s1.scrollH > s1.clientH, `${s1.scrollH} > ${s1.clientH}`)

    /* 组头在办数：有在办的组在组头显式写出「在办 k」（与组内 is-inprogress 行数逐组一致、总和 = 胶囊在办数），
       无在办的组保持列名、不出现「在办」。 */
    const inprogOfHead = (head) => {
      const m = /在办\s*(\d+)/.exec(head || '')
      return m ? Number(m[1]) : 0
    }
    const groupsWithInprog = s1.info.filter((g) => inprogOfHead(g.head) > 0)
    const groupsWithout = s1.info.filter((g) => inprogOfHead(g.head) === 0)
    const pillK = Number((/在办\s*(\d+)/.exec(s1.pillText || '') || [])[1] ?? -1)
    ok(
      '有在办的组在组头显示「在办 k」，并与组内 is-inprogress 行数逐组一致',
      s1.openCount === groupsWithInprog.length &&
        groupsWithInprog.every((g) => g.inprogRows === inprogOfHead(g.head)),
      JSON.stringify(groupsWithInprog.map((g) => ({ head: g.head, rows: g.inprogRows })))
    )
    ok(
      '组头在办数之和 = 胶囊上的在办数',
      groupsWithInprog.reduce((n, g) => n + inprogOfHead(g.head), 0) === pillK && pillK > 0,
      `pill=${s1.pillText} sum=${groupsWithInprog.reduce((n, g) => n + inprogOfHead(g.head), 0)}`
    )
    ok(
      '无在办的组不出现「在办」，组头保持列名',
      groupsWithout.length === s1.groups - groupsWithInprog.length &&
        groupsWithout.every((g) => /·\s*(实现中|方案确认|澄清确认|待澄清)$/.test(g.head || '')),
      JSON.stringify(groupsWithout.map((g) => g.head))
    )

    const shoot = async (name) => {
      const dd = await page.$('.cf-members__dd')
      await dd.screenshot({ path: path.join(OUT, `${name}.png`) })
    }
    const shootPage = async (name) => {
      await page.screenshot({ path: path.join(OUT, `${name}.png`), clip: { x: 0, y: 0, width: 1280, height: 760 } })
    }

    await shoot('req-drawer-grouped-1280')
    await shootPage('req-drawer-grouped-page-1280')

    /* 深色下同一态（先拍，免得后面切换当前卡后内容对不上）。 */
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await sleep(300)
    await shoot('req-drawer-grouped-dark-1280')
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await sleep(200)

    /* 吸顶：滚进 #101 那个长组的中间（组头应贴住滚动区顶边）。滚到短组（无归类只有 2 行）
       会把它的组头整个滚出去，判不出吸顶——所以挑 #101。 */
    const sticky = await page.evaluate(() => {
      const dd = document.querySelector('.cf-members__dd')
      const grp = [...dd.querySelectorAll('.reqbar__grp')].find((g) =>
        /^#101 /.test(g.querySelector('.reqbar__grphead')?.innerText.replace(/\s+/g, ' ').trim() || '')
      )
      const dr = dd.getBoundingClientRect()
      const gr = grp.getBoundingClientRect()
      dd.scrollTop += gr.top - dr.top + 180
      const head = grp.querySelector('.reqbar__grphead')
      const a = head.getBoundingClientRect()
      const b = dd.getBoundingClientRect()
      return { gap: Math.round(a.top - b.top), scrollTop: dd.scrollTop }
    })
    await sleep(200)
    ok('滚起来后组头吸顶', Math.abs(sticky.gap) <= 6, `gap=${sticky.gap}px scrollTop=${sticky.scrollTop}`)
    await shoot('req-drawer-scrolled-1280')

    /* 全折叠：逐个点掉展开的组头 → 11 个组头一屏。
       **必须一次点一个、中间等 React 重渲染**：同一 tick 里连点，每个 click 闭包读到的
       `openedGroups` 都是旧集合，只会生效最后一个。 */
    await page.evaluate(() => {
      document.querySelector('.cf-members__dd').scrollTop = 0
    })
    for (let i = 0; i < 12; i++) {
      const clicked = await page.evaluate(() => {
        const h = document.querySelector('.reqbar__grp.is-open .reqbar__grphead')
        if (!h) return false
        h.click()
        return true
      })
      if (!clicked) break
      await sleep(140)
    }
    const s2 = await state()
    ok('点组头能收起（全部折叠）', s2.openCount === 0, `openCount=${s2.openCount}`)
    await shoot('req-drawer-collapsed-1280')

    /* 只展开 #101（点一下）并拍图：确认单组展开独立于默认集合。 */
    await page.evaluate(() => {
      const g = [...document.querySelectorAll('.reqbar__grp')].find((x) =>
        /^#101 /.test(x.querySelector('.reqbar__grphead')?.innerText.replace(/\s+/g, ' ').trim() || '')
      )
      g?.querySelector('.reqbar__grphead')?.click()
    })
    await sleep(400)
    const s2b = await state()
    ok('手动只展开一组可行', s2b.openCount === 1 && /^#101 /.test(s2b.openHead || ''), `${s2b.openCount} ${s2b.openHead}`)

    /* 最近活动那张换到「不属于任何归类」里的 #170：mock claim 把本会话的 lastActiveAt 刷成 now。
       #170 在折叠着的无归类组里（行不渲染）→ 先点开那组，再看圆点落在哪一行。 */
    await page.evaluate(() => window.deva.board.claim('card_free_1', 'sess_preview_2', '新工作区选择器的起点'))
    await sleep(500)
    await page.evaluate(() => {
      const g = [...document.querySelectorAll('.reqbar__grp')].find((x) => /不属于任何归类/.test(x.textContent || ''))
      if (!g?.classList.contains('is-open')) g?.querySelector('.reqbar__grphead')?.click()
    })
    await sleep(400)
    const s3 = await state()
    ok(
      '最近动的那张（#170）拿到圆点',
      s3.recentRows.length === 1 && (s3.recentRows[0] || '').startsWith('#170 ') && s3.recentDots === 1,
      JSON.stringify(s3.recentRows)
    )
    ok('圆点仍唯一、弹层仍无「当前」文字', s3.curTagNodes === 0 && s3.curTextHits === 0, `cur=${s3.curTagNodes}/${s3.curTextHits}`)

    /* 窄窗 900：重载回默认态，再走一遍打开路径。 */
    await page.setViewport({ width: 900, height: 900, deviceScaleFactor: 2 })
    await page.reload({ waitUntil: 'networkidle0' })
    await sleep(900)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await openSession('新工作区选择器的起点')
    await openDrawer()
    const s4 = await state()
    ok('窄窗默认展开仍 = 含在办卡的组', s4.openEqualsInprog === true, `openCount=${s4.openCount}`)
    ok(
      '窄窗下弹层在视口内',
      await page.evaluate(() => {
        const dd = document.querySelector('.cf-members__dd')
        if (!dd) return false
        const r = dd.getBoundingClientRect()
        return r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0 && r.bottom <= window.innerHeight + 1
      })
    )
    await page.screenshot({ path: path.join(OUT, 'req-drawer-grouped-900.png'), clip: { x: 0, y: 0, width: 900, height: 820 } })

    /* ── 回 sess_preview_1：来源会话草稿 #26 确认成立后仍留在弹层里（不写 claims） ── */
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 })
    await page.reload({ waitUntil: 'networkidle0' })
    await sleep(900)
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'))
    await openSession('把导入失败文案统一口径')
    await openDrawer()
    const s5 = await state()
    ok(
      'sess_preview_1 圆点落在 lastActiveAt 最新的 #92，且无「当前」文字',
      s5.recentRows.length === 1 && (s5.recentRows[0] || '').startsWith('#92 ') && s5.curTagNodes === 0 && s5.curTextHits === 0,
      JSON.stringify(s5.recentRows)
    )
    ok('sess_preview_1 默认展开 = 含在办卡的两组（#101、#102）', s5.openCount === 2 && s5.openEqualsInprog, `openCount=${s5.openCount}`)

    const probeBefore = await page.evaluate(async () => {
      const all = await window.deva.board.list()
      const c = all.find((x) => x.id === 'card_req_26')
      return { draft: c?.draft, claims: (c?.claims ?? []).length, sessionId: c?.sessionId }
    })
    ok(
      '前置：#26 确认前是草稿、无 claims、来源会话是本会话',
      probeBefore.draft === true && probeBefore.claims === 0 && probeBefore.sessionId === 'sess_preview_1',
      JSON.stringify(probeBefore)
    )
    await page.evaluate(() => window.deva.board.confirmDraft('card_req_26'))
    await sleep(500)
    const probeAfter = await page.evaluate(async () => {
      const all = await window.deva.board.list()
      const c = all.find((x) => x.id === 'card_req_26')
      return { draft: c?.draft, claims: (c?.claims ?? []).length, sessionId: c?.sessionId }
    })
    ok(
      '前置：#26 确认后 draft=false 且 claims 仍为空（confirmDraft 不写 claims）',
      probeAfter.draft === false && probeAfter.claims === 0 && probeAfter.sessionId === 'sess_preview_1',
      JSON.stringify(probeAfter)
    )
    /* 「不属于任何归类」组默认折叠，先点开它才看得到 #26 行。 */
    await page.evaluate(() => {
      const g = [...document.querySelectorAll('.reqbar__grp')].find((x) => /不属于任何归类/.test(x.textContent || ''))
      if (!g?.classList.contains('is-open')) g?.querySelector('.reqbar__grphead')?.click()
    })
    await sleep(400)
    const s6 = await state()
    const noneHead = s6.heads.find((h) => /^不属于任何归类/.test(h || ''))
    ok(
      '确认成立后卡仍在弹层里（#26 没掉出去）',
      s6.rows.some((r) => r.startsWith('#26 ')) && !(s6.recentRows[0] || '').startsWith('#26 '),
      JSON.stringify(s6.rows)
    )
    ok(
      '不属任何归类那组的总数没少（0/1 · 待澄清）',
      /^不属于任何归类 0\/1 · 待澄清$/.test(noneHead || ''),
      String(noneHead)
    )
    await page.screenshot({
      path: path.join(OUT, 'req-drawer-confirm-draft-kept-1280.png'),
      clip: { x: 0, y: 0, width: 1280, height: 760 }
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
