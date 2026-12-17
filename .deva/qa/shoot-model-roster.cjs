/*
 * #80 模型总览弹窗打磨 + #79 评论两态的界面取证（mock 预览，127.0.0.1:5173）。
 *
 * 出的图（`.deva/design/shots/`）：
 *   model-roster-empty-light   仅失效 0 条时的空态（明）
 *   model-roster-empty-dark    同上（暗）
 *   model-roster-select-light  「统一目标」下拉收起态（明，看底边）
 *   model-roster-select-open-light 展开态（明，焦点光圈）
 *   model-roster-select-dark   收起态（暗）
 *   model-roster-narrow-empty  窄窗（720 卡片容器查询）空态
 *
 * 断言：
 *   · 空态里有图标 + 一句话 + 「查看全部」链接式动作，`.mr__scroll` 高度跟着内容走
 *   · 总览里的 `.select` 与 `.cf-input` 的边框/底色/高度同档（同 token、同 34px、`--bg`）
 *   · #79：卡 #91 的评论头写「30 条评论，1 条待处理」；已解决/系统留痕评论没有「转为记录/标为待处理」
 *   · 控制台 error 条数
 *
 * 用法：先起预览（npm run dev:renderer），再 node .deva/qa/shoot-model-roster.cjs
 */
const fs = require('fs')
const path = require('path')
const REPO = path.join(__dirname, '..', '..')
const OUT = path.join(REPO, '.deva', 'design', 'shots')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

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
    const consoleErrors = []
    page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message))
    // 预览没有 favicon（5173 直接 404），这条不算应用错误；其余资源失败照记。
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) consoleErrors.push(m.text())
    })
    page.on('response', (r) => {
      if (r.status() >= 400 && !/favicon\.ico/.test(r.url())) consoleErrors.push(`http ${r.status()} ${r.url()}`)
    })
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 })
    await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle0' })
    // mock 的 scan 结论置空：「仅失效」0 条（空态）
    await page.evaluate(() => {
      window.deva.chat.scanModelSwap = async () => []
    })

    const theme = async (t) => {
      await page.evaluate((v) => document.documentElement.setAttribute('data-theme', v), t)
      await sleep(120)
    }
    const shootCard = async (name) => {
      const el = await page.$('.mr__card')
      await el.screenshot({ path: path.join(OUT, `${name}.png`) })
    }
    const shootDialog = async (name) => {
      const el = await page.$('.mr__card')
      if (el) await el.screenshot({ path: path.join(OUT, `${name}.png`) })
    }

    /*
     * 取某一行的「改成」下拉**下边框那一像素**的颜色。
     * 只看 computed style 看不出「被渐隐糊掉」——边框色仍是 --border-strong，但上面盖了半透明渐变。
     * 所以这里按元素截图的实际像素采样：下边框最后一像素应等于边框色，不能接近行底色。
     */
    const sharp = require('sharp')
    const sampleSelectBottom = async (selector) => {
      const dialog = await page.$('.mr__card')
      const geo = await page.evaluate((sel) => {
        const d = document.querySelector('.mr__card').getBoundingClientRect()
        const e = document.querySelector(sel)
        if (!e) return null
        const r = e.getBoundingClientRect()
        return { dx: d.x, dy: d.y, dw: d.width, sx: r.x, sw: r.width, sy: r.y, sh: r.height }
      }, selector)
      if (!geo) return null
      const buf = await dialog.screenshot()
      const img = sharp(buf)
      const meta = await img.metadata()
      const scale = meta.width / geo.dw
      const { data, info } = await img.raw().toBuffer({ resolveWithObject: true })
      const x = Math.round((geo.sx + geo.sw / 2 - geo.dx) * scale)
      const rowAt = (cssY) => {
        const y = Math.round((cssY - geo.dy) * scale)
        const i = (y * info.width + x) * info.channels
        return [data[i], data[i + 1], data[i + 2]]
      }
      const borderY = geo.sy + geo.sh - 1
      return {
        scale,
        border: rowAt(borderY),
        borderUp: rowAt(borderY - 1.5),
        fill: rowAt(geo.sy + 6)
      }
    }

    // ── 打开模型总览 ──
    await page.evaluate(() => {
      const chip = document.querySelector('.cf-mp__model')
      if (!chip) throw new Error('没有模型贴片')
      chip.click()
    })
    await page.waitForSelector('.cf-mp__roster', { timeout: 8000 })
    await page.evaluate(() => document.querySelector('.cf-mp__roster').click())
    await page.waitForSelector('.mr__scroll', { timeout: 8000 })
    await sleep(600)

    const filterByText = async (kw) => {
      const hit = await page.evaluate((k) => {
        const b = [...document.querySelectorAll('.mr__filters button')].find((x) => (x.innerText || '').includes(k))
        if (!b) return false
        b.click()
        return true
      }, kw)
      await sleep(250)
      return hit
    }

    // ── 空态（明 / 暗 / 窄窗）──
    await theme('light')
    await filterByText('仅失效')
    const empty = await page.evaluate(() => {
      const box = document.querySelector('.mr__empty')
      const cf = box && box.querySelector('.cf-empty')
      const scroll = document.querySelector('.mr__scroll')
      return {
        rows: document.querySelectorAll('.mr__table tbody tr').length,
        hasEmpty: !!box,
        hasIcon: !!(cf && cf.querySelector('.cf-empty__icon svg')),
        text: cf ? (cf.innerText || '').replace(/\s+/g, ' ').trim() : null,
        scrollH: scroll ? scroll.getBoundingClientRect().height : null,
        iconSize: (() => {
          const i = cf && cf.querySelector('.cf-empty__icon')
          if (!i) return null
          const r = i.getBoundingClientRect()
          return `${Math.round(r.width)}x${Math.round(r.height)}`
        })()
      }
    })
    ok('空态渲染 .cf-empty + 图标', empty.hasEmpty && empty.hasIcon, JSON.stringify(empty))
    ok('空态有动作入口「查看全部」', !!empty.text && empty.text.includes('查看全部'), empty.text)
    ok('空态高度跟内容走（> 1 行 36px）', (empty.scrollH ?? 0) > 80, String(empty.scrollH))
    await shootDialog('model-roster-empty-light')
    await theme('dark')
    await shootDialog('model-roster-empty-dark')

    // ── 下拉（收起 / 展开，明暗）──
    await theme('light')
    await filterByText('全部')
    const sel = await page.evaluate(() => {
      const pick = (el) => {
        const cs = getComputedStyle(el)
        const r = el.getBoundingClientRect()
        return {
          cls: el.className,
          borderBottom: `${cs.borderBottomWidth} ${cs.borderBottomStyle} ${cs.borderBottomColor}`,
          borderTop: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
          bg: cs.backgroundColor,
          h: Math.round(r.height),
          radius: cs.borderTopLeftRadius
        }
      }
      const batch = document.querySelector('.mr__batchsel')
      const row = document.querySelector('.mr__rowsel')
      return { batch: batch && pick(batch), row: row && pick(row) }
    })
    ok('统一目标下拉与输入框同档（--border-strong / 34px / --bg）', !!sel.batch &&
      sel.batch.borderBottom.includes('rgb(213, 213, 219)') && sel.batch.h === 34 && sel.batch.bg === 'rgb(255, 255, 255)',
      JSON.stringify(sel.batch))
    ok('每行「改成」下拉同档', !!sel.row && sel.row.h === 34 && sel.row.bg === 'rgb(255, 255, 255)', JSON.stringify(sel.row))
    ok('收起态四边框同色（底边不浅）', !!sel.row && sel.row.borderBottom === sel.row.borderTop, `${sel.row && sel.row.borderBottom} vs ${sel.row && sel.row.borderTop}`)

    const clickSelect = async () => {
      const box = await page.evaluate(() => {
        const el = document.querySelector('.mr__batchsel')
        if (!el) return null
        const r = el.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
      })
      if (!box) return false
      await page.mouse.click(box.x, box.y)
      await sleep(300)
      return true
    }
    ok('能点开统一目标下拉', await clickSelect())
    const openState = await page.evaluate(() => {
      const el = document.querySelector('.mr__batchsel')
      const menu = document.querySelector('.select-menu')
      const cs = el ? getComputedStyle(el) : null
      return {
        open: !!el && el.classList.contains('is-open'),
        hasMenu: !!menu,
        border: cs ? cs.borderTopColor : null,
        shadow: cs ? cs.boxShadow : null
      }
    })
    ok('展开态 is-open + 菜单出现', openState.open && openState.hasMenu, JSON.stringify(openState))
    ok('展开态用主题色边框 + 光圈', openState.border === 'rgb(91, 91, 214)', JSON.stringify(openState))
    if (openState.open) {
      // 菜单是 portal 到 body 的，元素截图拍不到；拍整块视口，且把对话框下沿放进裁切框。
      await sleep(400)
      const rect = await page.evaluate(() => {
        const r = document.querySelector('.mr__card').getBoundingClientRect()
        const m = document.querySelector('.select-menu')?.getBoundingClientRect()
        const bottom = Math.max(r.bottom, m ? m.bottom : 0) + 16
        return { x: Math.max(0, r.x - 8), y: Math.max(0, r.y - 8), width: r.width + 16, height: bottom - r.y + 8 }
      })
      void rect
      await page.screenshot({ path: path.join(OUT, 'model-roster-select-open-light.png') })
    }
    if (openState.open) {
      // 收起再拍收起态：点标题行（外部点击），不用 Esc —— Modal 的 Esc 会把整个对话框关掉。
      await page.mouse.click(400, 300)
      await sleep(250)
    }
    await shootDialog('model-roster-select-light')
    await theme('dark')
    await shootDialog('model-roster-select-dark')

    // ── 最后一行是否被底部渐隐盖住（#80 补：渐隐只在溢出时出现）──
    await theme('light')
    await filterByText('全部')
    await sleep(400)
    const fit = await page.evaluate(() => {
      const s = document.querySelector('.mr__scroll')
      const rows = [...s.querySelectorAll('tbody tr')]
      const last = rows[rows.length - 1]
      const r = s.getBoundingClientRect()
      const lr = last.getBoundingClientRect()
      const sel = last.querySelector('.mr__rowsel')
      const sr = sel ? sel.getBoundingClientRect() : null
      return {
        rows: rows.length,
        clientH: s.clientHeight,
        scrollH: s.scrollHeight,
        overflow: s.scrollHeight - s.clientHeight,
        after: getComputedStyle(s, '::after').display,
        cls: s.className,
        lastRowGap: +(lr.bottom - r.bottom).toFixed(2),
        lastSelGap: sr ? +(sr.bottom - r.bottom).toFixed(2) : null
      }
    })
    ok('6 行一屏放得下（不溢出）', fit.overflow <= 1, JSON.stringify(fit))
    ok('不溢出时底部渐隐关闭', fit.after === 'none', fit.after)
    ok('最后一行不越过列表底边', fit.lastRowGap <= 0.5, `gap=${fit.lastRowGap}`)
    const px = await sampleSelectBottom('tbody tr:last-child .mr__rowsel')
    const near = (c, v, tol) => c && c.every((n) => Math.abs(n - v) <= tol)
    ok('最后一行下拉底边框像素仍是边框色（未被糊掉）', near(px && px.border, 213, 8), JSON.stringify(px))

    // 反向验证：把渐隐强行打开（模拟旧的无条件 ::after），同一像素应被糊白 → 证明判据能红。
    await page.evaluate(() => {
      const s = document.querySelector('.mr__scroll')
      s.classList.add('is-scrollable')
      s.classList.remove('is-at-end')
    })
    await sleep(200)
    const pxOld = await sampleSelectBottom('tbody tr:last-child .mr__rowsel')
    ok('反向验证：旧的无条件渐隐会糊掉同一条底边', !!pxOld && !near(pxOld.border, 213, 8) && pxOld.border[0] > 222, JSON.stringify(pxOld))
    await shootDialog('model-roster-last-row-light-faded')
    await page.evaluate(() => {
      const s = document.querySelector('.mr__scroll')
      s.classList.remove('is-scrollable')
      s.classList.add('is-at-end')
    })
    await sleep(250)
    await shootDialog('model-roster-last-row-light')
    await theme('dark')
    await shootDialog('model-roster-last-row-dark')
    await theme('light')

    // ── 溢出时：渐隐出现、滚到底收起、最后一行完整 ──
    await page.setViewport({ width: 1280, height: 460, deviceScaleFactor: 2 })
    await sleep(500)
    const ov = await page.evaluate(() => {
      const s = document.querySelector('.mr__scroll')
      return {
        clientH: s.clientHeight, scrollH: s.scrollHeight, overflow: s.scrollHeight - s.clientHeight,
        after: getComputedStyle(s, '::after').display, cls: s.className, top: s.scrollTop
      }
    })
    ok('溢出时列表可滚', ov.overflow > 1, JSON.stringify(ov))
    ok('溢出且不在底部时渐隐出现', ov.after === 'block', ov.after)
    await shootDialog('model-roster-overflow-light')
    const scrollBottom = await page.evaluate(() => {
      const s = document.querySelector('.mr__scroll')
      s.scrollTop = s.scrollHeight
      return s.scrollTop
    })
    await sleep(300)
    const ov2 = await page.evaluate(() => {
      const s = document.querySelector('.mr__scroll')
      const rows = [...s.querySelectorAll('tbody tr')]
      const lr = rows[rows.length - 1].getBoundingClientRect()
      const r = s.getBoundingClientRect()
      const sel = rows[rows.length - 1].querySelector('.mr__rowsel')
      const sr = sel.getBoundingClientRect()
      return {
        top: s.scrollTop, after: getComputedStyle(s, '::after').display, cls: s.className,
        lastRowGap: +(lr.bottom - r.bottom).toFixed(2), lastSelGap: +(sr.bottom - r.bottom).toFixed(2)
      }
    })
    ok('滚到底后渐隐收起', ov2.after === 'none', JSON.stringify({ ...ov2, scrollBottom }))
    ok('滚到底后最后一行完整（不越过底边）', ov2.lastRowGap <= 0.5, `rowGap=${ov2.lastRowGap}, selGap=${ov2.lastSelGap}`)
    const pxBottom = await sampleSelectBottom('tbody tr:last-child .mr__rowsel')
    ok('滚到底后最后一行下拉底边框像素可见', near(pxBottom && pxBottom.border, 213, 8), JSON.stringify(pxBottom))
    await shootDialog('model-roster-overflow-bottom-light')
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 })
    await sleep(300)

    // ── 窄窗空态（卡片容器查询在 720 以下切换成三行网格）──
    await theme('light')
    await page.setViewport({ width: 640, height: 900, deviceScaleFactor: 2 })
    await sleep(300)
    await filterByText('仅失效')
    await sleep(300)
    const narrow = await page.evaluate(() => {
      const box = document.querySelector('.mr__empty')
      const scroll = document.querySelector('.mr__scroll')
      return { hasEmpty: !!box, h: scroll ? scroll.getBoundingClientRect().height : null }
    })
    ok('窄窗空态也渲染', narrow.hasEmpty && (narrow.h ?? 0) > 80, JSON.stringify(narrow))
    await shootDialog('model-roster-narrow-empty')
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 2 })

    // ── #79：评论计数与切换按钮的显示面 ──
    await page.keyboard.press('Escape')
    await sleep(300)
    const closeBtn = await page.$('.mr__card .cf-modal__close')
    if (closeBtn) await closeBtn.click()
    await sleep(300)
    const openBoard = await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((x) => {
        const label = x.getAttribute('aria-label') || x.title || ''
        return label === '看板' || (x.innerText || '').trim() === '看板'
      })
      if (!b) return false
      b.click()
      return true
    })
    ok('打开看板', openBoard)
    await sleep(900)
    const openCard = await page.evaluate(() => {
      const cards = [...document.querySelectorAll('.bd__card, .bd__cardtitle, [class*="bd__card"]')]
      const hit = cards.find((c) => (c.innerText || '').includes('决策留痕'))
      if (!hit) return false
      let el = hit
      while (el && !(typeof el.className === 'string' && /(^|\s)bd__card(\s|$)/.test(el.className))) el = el.parentElement
      ;(el || hit).click()
      return true
    })
    ok('打开 #91 卡详情', openCard)
    await sleep(900)
    // 切到「评论」页签
    const commentsTab = await page.evaluate(() => {
      const b = [...document.querySelectorAll('.bd__dtab, .bd__tab, button')].find(
        (x) => (x.innerText || '').trim().startsWith('评论')
      )
      if (!b) return false
      b.click()
      return true
    })
    ok('切到评论页签', commentsTab)
    await sleep(700)
    // 造一条系统留痕评论（mock 里没有现成的），验「系统留痕不给切换按钮」。
    await page.evaluate(() =>
      window.deva.board.addComment('card_req_comments', {
        authorId: 'user',
        authorName: '本机用户',
        body: '强推留痕（自检注入）',
        systemNote: 'advance-force'
      })
    )
    await sleep(700)
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.bd__dtab, .bd__tab, button')].find((x) => (x.innerText || '').trim().startsWith('评论'))
      if (b) b.click()
    })
    await sleep(600)
    const cm = await page.evaluate(() => {
      const head = [...document.querySelectorAll('.bd__dsechd')].map((x) => (x.innerText || '').replace(/\s+/g, ' ').trim())
      const threads = [...document.querySelectorAll('.bd__thread')]
      const items = threads.map((t) => {
        const body = (t.querySelector('.bd__cbody, .bd__csum')?.innerText || '').slice(0, 24)
        const stateText = (t.querySelector('.bd__cstate')?.innerText || '').trim()
        const resolved = stateText.includes('已解决')
        const system = stateText.includes('强推')
        const actions = [...t.querySelectorAll('button')].map((b) => (b.innerText || '').trim()).filter(Boolean)
        const badge = !!t.querySelector('.bd__cblocking')
        return { body, stateText, resolved, system, badge, hasToggle: actions.some((a) => a === '转为记录' || a === '标为待处理') }
      })
      return { head, total: threads.length, items }
    })
    const headLine = (cm.head || []).find((h) => h.includes('条评论')) || ''
    // 30 条种子评论 + 上面注入的 1 条系统留痕 = 31；待处理仍只有 1 条（注入那条不挡门）。
    ok('#79 评论头按「待处理」计数', /3\d 条评论.*1 条待处理/.test(headLine), headLine)
    const resolvedItems = cm.items.filter((i) => i.resolved)
    const systemItems = cm.items.filter((i) => i.system)
    ok('已解决评论样本存在', resolvedItems.length > 0, `resolved=${resolvedItems.length}`)
    ok('系统留痕样本存在', systemItems.length > 0, `system=${systemItems.length} :: ${JSON.stringify(systemItems[0] || null)}`)
    ok(
      '#79 已解决/系统留痕评论没有切换按钮',
      resolvedItems.length > 0 && systemItems.length > 0 &&
        [...resolvedItems, ...systemItems].every((i) => !i.hasToggle),
      `resolved=${resolvedItems.length}, system=${systemItems.length}, 带按钮=${[...resolvedItems, ...systemItems].filter((i) => i.hasToggle).length}`
    )
    const blockingItem = cm.items.find((i) => i.body.includes('验收命令'))
    const recordItem = cm.items.find((i) => i.body.includes('留个记录'))
    ok('#79 待处理评论有徽标 + 切换按钮', !!blockingItem && blockingItem.badge && blockingItem.hasToggle, JSON.stringify(blockingItem))
    ok('#79 记录型评论无徽标但可切换', !!recordItem && !recordItem.badge && recordItem.hasToggle, JSON.stringify(recordItem))

    ok('控制台无 error', consoleErrors.length === 0, consoleErrors.slice(0, 5).join(' | '))
    console.log(log.join('\n'))
    console.log(`\nshots -> ${OUT}`)
    console.log(`console errors: ${consoleErrors.length}`)
  } finally {
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
