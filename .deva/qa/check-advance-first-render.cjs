/*
 * 列推卡（`reqadvance`）首次渲染完整性的判据：卡一出现就带齐「推进门」区与下拉，不存在
 * 「先出文字版、过一会才长出控件」的两段式。
 *
 * 用户报过两处，前一处（「下拉只许给下一格」）被用户自己撤回：AI 允许跨列推进，下拉里同时给
 * 出多格（方案确认 / 实现中）是设计如此。真实现象是：列推卡刚出现时只有文字，过一会「推进门」
 * （已满足 / 缺失）和下拉框才补上来。根因在渲染层 `store/chat.tsx` 的 `reqBlockFromSeed`：
 * 流式铸卡（`tool_result.reqproposal`）没把种子里已算好的 `gates` / `targets` 带进块，
 * 要等 `done` 后重载（主进程重建 `chat-display.ts` 才带）才「长出」控件。
 *
 * 本判据走真实流事件通道（mock `chat.__previewAdvanceProposal`：turn_start → tool_call →
 * tool_result(reqproposal) → done），用 MutationObserver 在 DOM 里记下这张卡**每一次插入**
 * 当时的形态：
 *   1. 首次插入当帧就同时有 `.reqcard__gates` 与 `.select`（不是文字版）
 *   2. 之后重载重插也没有任何一次缺控件
 *   3. 终态卡完整（推进门区 + 下拉）
 *   4. 下拉**默认选中 AI 提议的目标列**（`block.to`，本卡 = 方案确认）；选项是**全部工作流列
 *      去掉当前列**：澄清确认 → 待澄清（回退）/ 方案确认 / 实现中 三项都在；往前两项带
 *      「已满足 / 缺失」副标题、回退项不带；菜单里默认高亮 AI 目标列。
 * 反向注入：把 `reqBlockFromSeed` 里的 gates/targets 拷贝删掉（回到修前）→ 第 1、2 条红。
 *
 * 产物：.deva/design/shots/req-advance-first-render-1280.png（展开下拉）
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

const LABEL = { clarify: '待澄清', clarified: '澄清确认', planned: '方案确认', building: '实现中' }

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

    await page.evaluate(() => {
      const hit = [...document.querySelectorAll('.cf-thread')].find((e) =>
        (e.textContent || '').includes('把导入失败文案统一口径')
      )
      hit?.click()
    })
    await sleep(1100)

    /* 取一张「澄清确认」列（没有就退「待澄清」）的未结项卡：前者下标恰好是用户截图那一档
       （当前列 澄清确认，下拉给出 方案确认 / 实现中 两项跨格候选）。 */
    const target = await page.evaluate(async () => {
      const cards = await window.deva.board.list()
      const pick =
        cards.find((c) => c.column === 'clarified' && !c.closedAt && !c.discardedAt) ||
        cards.find((c) => c.column === 'clarify' && !c.closedAt && !c.discardedAt)
      return pick ? { id: pick.id, seq: pick.seq, title: pick.title, col: pick.column } : null
    })
    ok('找到用于演示的未结项卡（澄清确认 / 待澄清）', Boolean(target), JSON.stringify(target))
    if (!target) throw new Error('mock 里没有可用卡')

    /* 先挂观察器：记录这张列推卡每一次插入 DOM 当时是否已带推进门与下拉。 */
    await page.evaluate(({ seq, title }) => {
      window.__advProbe = { insertions: [], target: { seq, title } }
      const scan = (root) => {
        if (!root || root.nodeType !== 1) return
        const els = root.matches?.('.autotaskcard')
          ? [root]
          : [...(root.querySelectorAll?.('.autotaskcard') ?? [])]
        for (const el of els) {
          if (el.__probed) continue
          const t = el.querySelector('.autotaskcard__ctitle')?.textContent || ''
          if (t !== `#${seq} ${title}`) continue
          el.__probed = true
          window.__advProbe.insertions.push({
            t: Math.round(performance.now()),
            hasGates: Boolean(el.querySelector('.reqcard__gates')),
            hasSelect: Boolean(el.querySelector('.select'))
          })
        }
      }
      window.__advProbeScan = scan
      scan(document.body)
      const mo = new MutationObserver((muts) => {
        for (const m of muts) for (const n of m.addedNodes) scan(n)
      })
      mo.observe(document.body, { childList: true, subtree: true })
      window.__advProbeMo = mo
    }, target)

    const started = await page.evaluate(
      (id) => window.deva.chat.__previewAdvanceProposal('sess_preview_1', id),
      target.id
    )
    ok('mock 推出一轮流式列推提议（走真实 chat:event）', started?.ok === true, JSON.stringify(started))
    /* 等 done 重载完（helper 450ms 发 done）。 */
    await sleep(1600)

    const probe = await page.evaluate(() => window.__advProbe)
    ok(
      '列推卡首次插入的那一帧就同时带推进门区与下拉（不是先文字后长控件）',
      Boolean(probe.insertions[0]?.hasGates && probe.insertions[0]?.hasSelect),
      JSON.stringify(probe.insertions)
    )
    ok(
      '之后重载重插也没有任何一次缺控件（无两段式）',
      probe.insertions.length >= 1 && probe.insertions.every((x) => x.hasGates && x.hasSelect),
      JSON.stringify(probe.insertions)
    )

    /* 终态卡与下拉选项（展开下拉量）。 */
    const cardState = await page.evaluate(({ seq, title }) => {
      const cards = [...document.querySelectorAll('.autotaskcard')].filter(
        (el) => el.querySelector('.autotaskcard__ctitle')?.textContent === `#${seq} ${title}`
      )
      const el = cards[cards.length - 1]
      const sel = el?.querySelector('.select')
      return {
        n: cards.length,
        gates: Boolean(el?.querySelector('.reqcard__gates')),
        gateRows: el ? el.querySelectorAll('.reqcard__gate').length : 0,
        selectText: sel?.textContent?.replace(/\s+/g, ' ').trim() ?? null,
        hasSelect: Boolean(sel)
      }
    }, target)
    ok(
      '终态列推卡完整：推进门区 + 下拉（当前按钮文字 = 目标列名）',
      cardState.n === 1 && cardState.gates && cardState.gateRows >= 1 && cardState.hasSelect,
      JSON.stringify(cardState)
    )

    /* 展开下拉（真实鼠标点击）：量「点击 → 菜单可见」并对选项做逐项比对。 */
    const selHandle = await page.evaluateHandle(({ seq, title }) => {
      const el = [...document.querySelectorAll('.autotaskcard')].find(
        (x) => x.querySelector('.autotaskcard__ctitle')?.textContent === `#${seq} ${title}`
      )
      return el?.querySelector('.select')
    }, target)
    /* 把这张卡滚进「待你确认」停靠区可视范围（停靠区有自己的滚动体，滚消息列表没用），
       截图里才看得到卡与展开的菜单。 */
    await page.evaluate(({ seq, title }) => {
      const el = [...document.querySelectorAll('.autotaskcard')].find(
        (x) => x.querySelector('.autotaskcard__ctitle')?.textContent === `#${seq} ${title}`
      )
      const body = el?.closest('.cf-pending__body')
      if (!el || !body) return
      const delta = el.getBoundingClientRect().top - body.getBoundingClientRect().top - 8
      body.scrollTop += delta
    }, target)
    await sleep(200)
    const box = await selHandle.asElement()?.boundingBox()
    let openInfo = { items: [], ms: -1, visible: false }
    if (box) {
      const t0 = Date.now()
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
      for (let i = 0; i < 40; i++) {
        const got = await page.evaluate(() => {
          const menu = document.querySelector('.select-menu')
          if (!menu) return null
          const r = menu.getBoundingClientRect()
          return {
            visible: r.width > 0 && r.height > 0,
            items: [...menu.querySelectorAll('.select-menu__opt .select-menu__name')].map((n) =>
              (n.textContent || '').trim()
            )
          }
        })
        if (got?.visible) {
          openInfo = { ...got, ms: Date.now() - t0 }
          break
        }
        await sleep(5)
      }
    }
    ok('点下拉后菜单可见（真实鼠标点击）', openInfo.visible === true, JSON.stringify(openInfo))

    ok(
      '默认选中 AI 提议的目标列（block.to = 方案确认），不是别的列',
      cardState.selectText === LABEL[started.to],
      `${cardState.selectText} vs ${LABEL[started.to]}`
    )

    const cols = ['clarify', 'clarified', 'planned', 'building']
    const expected = cols.filter((c) => c !== target.col).map((c) => LABEL[c])
    ok(
      '下拉选项包含全部工作流列（去掉当前列）：含回退项「待澄清」与往后的「方案确认」「实现中」',
      JSON.stringify(openInfo.items) === JSON.stringify(expected),
      `${JSON.stringify(openInfo.items)} vs ${JSON.stringify(expected)}`
    )

    const menuDetail = await page.evaluate(() => {
      const menu = document.querySelector('.select-menu')
      if (!menu) return null
      return [...menu.querySelectorAll('.select-menu__opt')].map((o) => ({
        label: (o.querySelector('.select-menu__name')?.textContent || '').trim(),
        sub: (o.querySelector('.select-menu__sub')?.textContent || '').trim(),
        active: o.classList.contains('is-on'),
        disabled: o.classList.contains('is-disabled')
      }))
    })
    ok(
      '回退项「待澄清」可选且不带门副标题；往前各项带「已满足 / 缺失」副标题',
      Boolean(
        menuDetail &&
          menuDetail.length === expected.length &&
          menuDetail.every((o) => !o.disabled) &&
          menuDetail[0]?.label === LABEL.clarify &&
          menuDetail[0]?.sub === '' &&
          menuDetail.filter((o) => o.sub).length === expected.length - 1
      ),
      JSON.stringify(menuDetail)
    )
    ok(
      '菜单里默认高亮 AI 目标列（方案确认）',
      Boolean(menuDetail && menuDetail.find((o) => o.active)?.label === LABEL[started.to]),
      JSON.stringify(menuDetail)
    )

    await page.screenshot({ path: path.join(OUT, 'req-advance-first-render-1280.png') })

    ok('控制台无报错', errors.length === 0, errors.slice(0, 3).join(' | '))
  } finally {
    await browser.close()
  }
}

main()
  .catch((e) => {
    log.push('FAIL 脚本异常 :: ' + (e && e.stack ? e.stack.split('\n')[0] : String(e)))
  })
  .finally(() => {
    const failed = log.filter((l) => l.startsWith('FAIL')).length
    console.log(log.join('\n'))
    console.log(`\n${log.length - failed}/${log.length} passed`)
    process.exit(failed ? 1 : 0)
  })
