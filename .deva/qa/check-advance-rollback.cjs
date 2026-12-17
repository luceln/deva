/*
 * 列推卡 F（`reqadvance`）回退原因与 mock 回退逻辑判据。
 *
 * 口径（用户 / Deva）：
 *   · 下拉选到**比当前列更早**的列（真正回退）时，才出「原因（可选）」输入，不填也能退；
 *     确认时以 `payload.reason` 带上去，mock 走换列（不过推进门）并追加一条 `rollback` 留痕评论。
 *   · 选往前列（哪怕比 AI 目标列更保守）**不出**原因输入、payload 也不带 `reason`。
 *   · 原因输入跟着下拉选择显示 / 收起。
 *
 * 走真实流事件（mock `chat.__previewAdvanceProposal`）造两张待确认 F 卡：
 *   A 卡：AI 目标 = 实现中；改选 方案确认（往前、比 AI 目标保守）→ 无原因框，提交 payload 只有 target。
 *   B 卡：改选 待澄清（回退）→ 出原因框、推进门区收起；切回往前列收起；再切回填原因提交 →
 *         payload 带 reason；mock 卡列变 clarify、评论多一条 systemNote=rollback 且正文含原因；
 *         卡面终态写「已回退到「待澄清」」。
 *
 * 截图：.deva/design/shots/req-advance-rollback-1280.png（回退态：选中待澄清 + 原因框已填）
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

const CARD_FIND = `(t) => [...document.querySelectorAll('.autotaskcard')].find(
  (x) => x.querySelector('.autotaskcard__ctitle')?.textContent === '#' + t.seq + ' ' + t.title
)`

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

    /* 拦一层 resolveReq 记录实际提交的 payload（不改它的行为）。 */
    await page.evaluate(() => {
      window.__reqCalls = []
      const chat = window.deva.chat
      const orig = chat.resolveReq.bind(chat)
      chat.resolveReq = (...args) => {
        window.__reqCalls.push(args)
        return orig(...args)
      }
    })

    const cards = await page.evaluate(async () => {
      const list = await window.deva.board.list()
      return list
        .filter((c) => c.column === 'clarified' && !c.closedAt && !c.discardedAt)
        .slice(0, 2)
        .map((c) => ({ id: c.id, seq: c.seq, title: c.title, col: c.column }))
    })
    ok('找到两张「澄清确认」列的未结项卡（A 往前 / B 回退）', cards.length === 2, JSON.stringify(cards))
    if (cards.length < 2) throw new Error('mock 里澄清确认列不足两张卡')

    const scrollCardIntoDock = async (t) => {
      await page.evaluate(({ t, CARD_FIND }) => {
        // eslint-disable-next-line no-new-func
        const find = eval(CARD_FIND)
        const el = find(t)
        const body = el?.closest('.cf-pending__body')
        if (!el || !body) return
        body.scrollTop += el.getBoundingClientRect().top - body.getBoundingClientRect().top - 8
      }, { t, CARD_FIND })
      await sleep(180)
    }
    const clickCardSelect = async (t) => {
      await scrollCardIntoDock(t)
      const pt = await page.evaluate(({ t, CARD_FIND }) => {
        // eslint-disable-next-line no-new-func
        const el = eval(CARD_FIND)(t)?.querySelector('.select')
        const r = el?.getBoundingClientRect()
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
      }, { t, CARD_FIND })
      if (!pt) throw new Error('找不到下拉按钮')
      await page.mouse.click(pt.x, pt.y)
      await sleep(120)
    }
    const pickOption = async (label) => {
      const pt = await page.evaluate((label) => {
        const o = [...document.querySelectorAll('.select-menu__opt')].find(
          (x) => (x.querySelector('.select-menu__name')?.textContent || '').trim() === label
        )
        const r = o?.getBoundingClientRect()
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
      }, label)
      if (!pt) throw new Error('菜单里找不到选项：' + label)
      await page.mouse.click(pt.x, pt.y)
      await sleep(160)
    }
    const cardState = async (t) =>
      page.evaluate(({ t, CARD_FIND }) => {
        // eslint-disable-next-line no-new-func
        const el = eval(CARD_FIND)(t)
        if (!el) return null
        const input = el.querySelector('.reqcard__backreason')
        return {
          selectText: (el.querySelector('.select')?.textContent || '').replace(/\s+/g, ' ').trim(),
          hasReason: Boolean(input),
          reasonPh: input?.getAttribute('placeholder') ?? null,
          reasonRequired: input ? input.hasAttribute('required') : null,
          reasonAria: input?.getAttribute('aria-label') ?? null,
          hasGates: Boolean(el.querySelector('.reqcard__gates')),
          acceptText: (el.querySelector('.autotaskcard__cfoot .btn--primary')?.textContent || '').trim(),
          text: (el.textContent || '').replace(/\s+/g, ' ').trim()
        }
      }, { t, CARD_FIND })

    const spawn = async (card, to) => {
      const started = await page.evaluate(
        (id, to) => window.deva.chat.__previewAdvanceProposal('sess_preview_1', id, to),
        card.id,
        to
      )
      await sleep(1600)
      return started
    }

    /* ── A 卡：往前推（选比 AI 目标更保守的「方案确认」）→ 不出原因框、payload 不带 reason ── */
    const cardA = cards[0]
    const tA = { seq: cardA.seq, title: cardA.title }
    const startedA = await spawn(cardA, 'building')
    ok(
      'A 卡：AI 目标列 = 实现中（building）',
      startedA?.ok === true && startedA?.to === 'building',
      JSON.stringify(startedA)
    )
    await clickCardSelect(tA)
    await pickOption('方案确认')
    const stateA1 = await cardState(tA)
    ok(
      'A 卡改选往前列「方案确认」：不出原因框（只有真正回退才出）',
      stateA1?.selectText === '方案确认' && stateA1?.hasReason === false && stateA1?.acceptText === '确认推进',
      JSON.stringify(stateA1 && { selectText: stateA1.selectText, hasReason: stateA1.hasReason })
    )
    {
      const pt = await page.evaluate(({ t, CARD_FIND }) => {
        // eslint-disable-next-line no-new-func
        const b = eval(CARD_FIND)(t)?.querySelector('.autotaskcard__cfoot .btn--primary')
        const r = b?.getBoundingClientRect()
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
      }, { t: tA, CARD_FIND })
      await page.mouse.click(pt.x, pt.y)
      await sleep(500)
    }
    const callA = await page.evaluate(
      (id) => window.__reqCalls.find((a) => a[1] === id) ?? null,
      startedA.toolUseId
    )
    ok(
      'A 卡确认提交的 payload 只有 target=planned，没有 reason 字段',
      Boolean(
        callA &&
          callA[2] === 'advance' &&
          JSON.stringify(callA[3]) === JSON.stringify({ target: 'planned' })
      ),
      JSON.stringify(callA)
    )

    /* ── B 卡：回退到「待澄清」→ 出原因框；切回往前收起；填原因提交带 reason ── */
    const cardB = cards[1]
    const tB = { seq: cardB.seq, title: cardB.title }
    const startedB = await spawn(cardB)
    ok('B 卡：AI 目标列 = 方案确认（planned）', startedB?.ok === true && startedB?.to === 'planned', JSON.stringify(startedB))

    await clickCardSelect(tB)
    await pickOption('待澄清')
    const stateB1 = await cardState(tB)
    ok(
      'B 卡改选更早的列「待澄清」：出原因输入框（可选、带占位提示、不标必填），推进门区收起',
      stateB1?.selectText === '待澄清' &&
        stateB1?.hasReason === true &&
        stateB1?.reasonRequired === false &&
        /比如/.test(stateB1?.reasonPh || '') &&
        stateB1?.hasGates === false &&
        stateB1?.acceptText === '确认回退',
      JSON.stringify(stateB1 && { ...stateB1, text: undefined })
    )

    await clickCardSelect(tB)
    await pickOption('方案确认')
    const stateB2 = await cardState(tB)
    ok(
      'B 卡切回往前列「方案确认」：原因输入框收起',
      stateB2?.selectText === '方案确认' && stateB2?.hasReason === false && stateB2?.acceptText === '确认推进',
      JSON.stringify(stateB2 && { selectText: stateB2.selectText, hasReason: stateB2.hasReason })
    )

    await clickCardSelect(tB)
    await pickOption('待澄清')
    await scrollCardIntoDock(tB)
    const reason = '方案不对，先回待澄清'
    {
      const pt = await page.evaluate(({ t, CARD_FIND }) => {
        // eslint-disable-next-line no-new-func
        const i = eval(CARD_FIND)(t)?.querySelector('.reqcard__backreason')
        const r = i?.getBoundingClientRect()
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
      }, { t: tB, CARD_FIND })
      await page.mouse.click(pt.x, pt.y)
      await page.keyboard.type(reason)
      await sleep(120)
    }
    const stateB3 = await cardState(tB)
    ok('原因框可输入（填完仍可选其他列 / 不挡确认按钮）', Boolean(stateB3?.hasReason), JSON.stringify(stateB3 && { ...stateB3, text: undefined }))

    await page.screenshot({ path: path.join(OUT, 'req-advance-rollback-1280.png') })

    {
      const pt = await page.evaluate(({ t, CARD_FIND }) => {
        // eslint-disable-next-line no-new-func
        const b = eval(CARD_FIND)(t)?.querySelector('.autotaskcard__cfoot .btn--primary')
        const r = b?.getBoundingClientRect()
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
      }, { t: tB, CARD_FIND })
      await page.mouse.click(pt.x, pt.y)
      await sleep(700)
    }
    const callB = await page.evaluate(
      (id) => window.__reqCalls.find((a) => a[1] === id) ?? null,
      startedB.toolUseId
    )
    ok(
      'B 卡确认提交 payload 带 target=clarify 与 reason（用户填的原因）',
      Boolean(
        callB &&
          callB[2] === 'advance' &&
          callB[3]?.target === 'clarify' &&
          callB[3]?.reason === reason
      ),
      JSON.stringify(callB)
    )

    const after = await page.evaluate(async (id) => {
      const list = await window.deva.board.list()
      const c = list.find((x) => x.id === id)
      const comments = Array.isArray(c?.comments) ? c.comments : []
      const last = comments[comments.length - 1]
      return { column: c?.column, lastNote: last?.systemNote, lastBody: last?.body, n: comments.length }
    }, cardB.id)
    ok(
      'mock 回退成功：卡列变 clarify，并追加一条 rollback 留痕评论（正文含原因）',
      after.column === 'clarify' &&
        after.lastNote === 'rollback' &&
        String(after.lastBody || '').includes('确认回退') &&
        String(after.lastBody || '').includes(reason),
      JSON.stringify(after)
    )
    const stateB4 = await cardState(tB)
    ok(
      'B 卡终态显示「已回退到「待澄清」」（不是「已推进到」）',
      Boolean(stateB4 && stateB4.text.includes('已回退到「待澄清」') && !stateB4.text.includes('已推进到')),
      stateB4?.text?.slice(0, 80)
    )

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
