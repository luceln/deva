#!/usr/bin/env node
/*
 * #76 最近事项（事实活动流）渲染层判据：真实组件树 + dev-mock 假桥，esbuild 打包后 headless Chrome 打开。
 *
 * 覆盖（正常 / 空 / 错 / 长 / 极限滚动 / 重复）：
 *   N  默认情景必须是 normal（`readItemsScenario()` 回落 normal，不是 stress）：
 *      入口徽标 = 主进程协议 badge（正在做 4 条）、顶行计数、三段头（正在做 4 / 准备做 9 / 已完成 3）、
 *      三组顺序与行内 tag / 天数、正在做组内顺序、准备做按创建天数、默认折叠（正在做展开，其余收起）、
 *      展开一条看关联卡/会话/其他原因、没有模型入口与摘要占位、无横向溢出。
 *   T  折叠与「还有 N 条」：准备做展开只露 5 条 + 「还有 4 条」→ 点后 9 条全出、按钮消失；再收起 → 0 条；
 *      已完成展开 3 条、再收起。
 *   E  空态（`?items=empty`）：入口无徽标、面板出空态文案、无段头。
 *   R  读不到（`?items=error`）：入口无徽标、面板出读不到 + 重试；点重试仍走读不到（Promise reject），不崩。
 *   L  超长（`?items=long`）：超长标题落在真渲染字段上且不撑出横向溢出；展开后卡片只露 4 条 + 「还有 5 条」、
 *      会话 4 条 + 「还有 3 条」。
 *   S  极限（`?items=stress`）：徽标三位数；正在做 200 条不截断；唯一滚动容器是 `.cf-items`（`.cf-rel__cards`
 *      不设 overflow / max-height）；滚动后正在做段头吸顶（sticky top 贴容器顶）；滚动不改段折叠状态。
 *   P  重复：关面板再开 → 回到默认折叠（正在做开、其余收）；准备做开→收→开结果一致；无 pageerror。
 *
 * 用法：`node .deva/qa/check-items-ui.cjs`（退出码 0 = 全过；不需要先起 5173）
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const REPO = path.resolve(__dirname, '..', '..')
const ENTRY = path.join(REPO, 'apps/desktop/src/renderer/src/main.tsx')
const SHOTS = path.join(REPO, '.deva/design/shots')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
const fails = []
function ok(name, cond, detail) {
  if (cond) {
    pass++
    console.log('  PASS ' + name + (detail === undefined ? '' : ' :: ' + fmt(detail)))
  } else {
    fails.push(name + (detail === undefined ? '' : ' -> ' + fmt(detail)))
    console.log('  FAIL ' + name + (detail === undefined ? '' : ' -> ' + fmt(detail)))
  }
}
function eq(name, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(name, same, same ? actual : { actual, expected })
}
function fmt(v) {
  if (typeof v === 'string') return v
  try {
    return JSON.stringify(v)
  } catch {
    return String(v)
  }
}
function findChrome() {
  return ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe']
    .filter(Boolean)
    .find((p) => fs.existsSync(p))
}

async function buildPage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-76-ui-'))
  await esbuild.build({
    entryPoints: [ENTRY],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(dir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' }
  })
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./app.css">',
      '</head><body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )
  return { dir, url: 'file:///' + path.join(dir, 'index.html').split(path.sep).join('/') }
}

/** 面板快照：入口 / 顶行 / 三个段头 / 当前渲染出来的行 / 溢出量。 */
function PANEL() {
  const entryBtn = [...document.querySelectorAll('.cf-items__entry')].find((x) => (x.textContent || '').includes('最近事项'))
  const box = document.querySelector('.cf-items')
  return {
    entry: entryBtn ? { text: entryBtn.textContent.trim(), badge: entryBtn.querySelector('.cf-badge')?.textContent.trim() || null } : null,
    title: document.querySelector('.cf-rail__title')?.textContent.trim() || null,
    count: document.querySelector('.cf-rail__count')?.textContent.trim() || null,
    heads: [...document.querySelectorAll('.cf-items__hd')].map((h) => ({
      label: h.querySelector('.cf-items__hdt')?.textContent.trim(),
      count: h.querySelector('.cf-items__hdc')?.textContent.trim(),
      open: h.getAttribute('aria-expanded')
    })),
    rows: [...document.querySelectorAll('.cf-items .cf-rel__cards > li.cf-rel__card')].map((li) => ({
      title: li.querySelector('.cf-rel__cardtitle')?.textContent.trim(),
      tag: li.querySelector('.cf-items__tag')?.textContent.trim() || null,
      age: li.querySelector('.cf-items__age')?.textContent.trim() || null,
      open: li.querySelector('.cf-rel__cardhd')?.getAttribute('aria-expanded')
    })),
    more: [...document.querySelectorAll('.cf-items__more')].map((b) => b.textContent.trim()),
    modelEls: document.querySelectorAll('[class*="cf-items__model"]').length,
    text: box ? box.textContent || '' : '',
    box: box
      ? (() => {
          const r = box.getBoundingClientRect()
          return { sw: box.scrollWidth, cw: box.clientWidth, sh: box.scrollHeight, ch: box.clientHeight, top: r.top, bottom: r.bottom }
        })()
      : null,
    docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth
  }
}

/** 打开前先读入口行（面板一开，入口行就换成顶行标题了，读不到了）。 */
async function openOverview(page, url, query) {
  await page.goto(url + (query || ''), { waitUntil: 'load' })
  await sleep(1000)
  const entry = await page.evaluate(() => {
    const b = [...document.querySelectorAll('.cf-items__entry')].find((x) => (x.textContent || '').includes('最近事项'))
    return b ? { text: b.textContent.trim(), badge: b.querySelector('.cf-badge')?.textContent.trim() || null } : null
  })
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('.cf-items__entry')].find((x) => (x.textContent || '').includes('最近事项'))
    b?.click()
  })
  await page.waitForFunction(() => !!document.querySelector('.cf-items'), { timeout: 8000 })
  await sleep(500)
  return entry
}

/** 某一段（按段头文字找）当前渲染出来的行 + 该段底部按钮（遇到下一个段头就停）。 */
async function sectionRows(page, label) {
  return page.evaluate((lb) => {
    const head = [...document.querySelectorAll('.cf-items__hd')].find(
      (x) => (x.querySelector('.cf-items__hdt')?.textContent || '').trim() === lb
    )
    if (!head) return null
    let el = head.nextElementSibling
    const rows = []
    const more = []
    while (el && !(el.classList && el.classList.contains('cf-items__hd'))) {
      if (el.tagName === 'UL') {
        for (const li of el.children) {
          rows.push({
            title: li.querySelector('.cf-rel__cardtitle')?.textContent.trim(),
            tag: li.querySelector('.cf-items__tag')?.textContent.trim() || null,
            age: li.querySelector('.cf-items__age')?.textContent.trim() || null,
            open: li.querySelector('.cf-rel__cardhd')?.getAttribute('aria-expanded')
          })
        }
      }
      if (el.classList && el.classList.contains('cf-items__more')) more.push(el.textContent.trim())
      el = el.nextElementSibling
    }
    return { rows, more }
  }, label)
}
async function closeOverview(page) {
  await page.evaluate(() => document.querySelector('.cf-rail__back')?.click())
  await page.waitForFunction(() => !document.querySelector('.cf-items'), { timeout: 5000 })
  await sleep(300)
}
async function clickHead(page, label) {
  await page.evaluate((lb) => {
    const h = [...document.querySelectorAll('.cf-items__hd')].find(
      (x) => (x.querySelector('.cf-items__hdt')?.textContent || '').trim() === lb
    )
    h?.click()
  }, label)
  await sleep(350)
}

async function main() {
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const built = await buildPage()
  fs.mkdirSync(SHOTS, { recursive: true })
  const browser = await launchQaBrowser(puppeteer, { label: 'check-items-ui', executablePath: chrome, args: ['--no-sandbox'] })
  const pageErrors = []
  const shot = async (page, name) => {
    await page.screenshot({ path: path.join(SHOTS, `items76-facts-${name}.png`) })
  }
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => pageErrors.push(String(e.message || e).slice(0, 300)))
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 })

    /* ── 默认（无查询串，无 localStorage）必须是 normal ── */
    console.log('\n-- N 默认情景 normal --')
    const entryNormal = await openOverview(page, built.url)
    await shot(page, 'normal-default')
    let d = await page.evaluate(PANEL)
    eq('N1 入口行是「最近事项」且徽标 = 4（默认是 normal 不是 stress）', entryNormal, { text: '最近事项4', badge: '4' })
    eq('N2 面板顶行标题 / 计数', [d.title, d.count], ['最近事项', '4'])
    eq('N3 三段头顺序 + 计数', d.heads, [
      { label: '正在做', count: '4', open: 'true' },
      { label: '准备做', count: '9', open: 'false' },
      { label: '已完成', count: '3', open: 'false' }
    ])
    eq('N4 默认只渲染正在做 4 行（在跑置顶 → 最近活动倒序）', d.rows.map((r) => r.title), [
      '#10看板四列的语义与拖拽标记',
      '#92导入面板的失败原因分三列显示',
      '#9新工作区要能选起点分支，别默认从主目录分叉',
      '#8导入时密钥库损坏要能重试，而不是整批放弃'
    ])
    eq('N5 正在做 tag / 天数', d.rows.map((r) => [r.tag, r.age]), [
      ['在跑', '今天'],
      ['在跑', '今天'],
      ['实现中', '1 天前'],
      ['方案确认', '2 天前']
    ])
    ok('N6 没有模型入口 / 摘要占位', d.modelEls === 0 && !/生成模型|正在整理|摘要暂不可用|模型不可用/.test(d.text), { modelEls: d.modelEls })
    ok('N7 面板与整页无横向溢出', d.box.sw <= d.box.cw + 1 && d.docOver <= 1, { box: d.box, docOver: d.docOver })

    /* 展开一条（在跑那条有 2 个原因） */
    await page.evaluate(() => document.querySelector('.cf-items .cf-rel__cards > li.cf-rel__card .cf-rel__cardhd')?.click())
    await sleep(350)
    const detail = await page.evaluate(() => {
      const li = document.querySelector('.cf-items .cf-rel__cards > li.cf-rel__card')
      const refs = li?.querySelector('.cf-items__refs')
      if (!refs) return null
      return {
        open: li.querySelector('.cf-rel__cardhd')?.getAttribute('aria-expanded'),
        groups: [...refs.querySelectorAll('.cf-items__refhd')].map((x) => x.textContent.trim()),
        reasons: [...refs.querySelectorAll('.cf-items__reasons .cf-items__chip')].map((x) => x.textContent.trim()),
        cards: [...refs.querySelectorAll('.cf-items__refcard')].map((x) => x.textContent.trim()),
        sessions: [...refs.querySelectorAll('.cf-items__refsession')].map((x) => x.textContent.trim())
      }
    })
    ok('N8 展开第一条：其他原因 / 关联卡 / 关联会话', !!detail && detail.open === 'true' && detail.groups.join('|') === '其他原因|关联卡|关联会话' && detail.reasons.join('|') === '清单', detail)
    ok('N9 关联卡与关联会话各 1 条（含列名与天数）', !!detail && detail.cards.length === 1 && /实现中/.test(detail.cards[0]) && /1 天前/.test(detail.cards[0]) && detail.sessions.length === 1 && /界面/.test(detail.sessions[0]) && /今天/.test(detail.sessions[0]), detail && { cards: detail.cards, sessions: detail.sessions })
    await page.evaluate(() => document.querySelector('.cf-items .cf-rel__cards > li.cf-rel__card .cf-rel__cardhd')?.click())
    await sleep(300)
    ok('N10 再点收起展开区', await page.evaluate(() => !document.querySelector('.cf-items__refs')))

    /* ── T 折叠 + 「还有 N 条」 ── */
    console.log('\n-- T 折叠 / 还有 N 条 --')
    await clickHead(page, '准备做')
    d = await page.evaluate(PANEL)
    let sec = await sectionRows(page, '准备做')
    ok('T1 准备做展开后先露 5 条 + 「还有 4 条」', sec.rows.length === 5 && sec.more.join('|') === '还有 4 条' && sec.rows[0].title.startsWith('#14') && sec.rows[4].title.startsWith('#18'), { n: sec.rows.length, more: sec.more })
    eq('T2 准备做按创建时间倒序（今天创建 → 2 天前创建）', sec.rows.map((r) => [r.title.slice(0, 3), r.age, r.tag]), [
      ['#14', '今天创建', '待澄清'],
      ['#15', '1 天前创建', '待澄清'],
      ['#26', '1 天前创建', '待澄清'],
      ['#17', '2 天前创建', '待澄清'],
      ['#18', '2 天前创建', '待澄清']
    ])
    await page.evaluate(() => {
      const head = [...document.querySelectorAll('.cf-items__hd')].find(
        (x) => (x.querySelector('.cf-items__hdt')?.textContent || '').trim() === '准备做'
      )
      let el = head?.nextElementSibling
      while (el && !(el.classList && el.classList.contains('cf-items__hd'))) {
        if (el.classList && el.classList.contains('cf-items__more')) el.click()
        el = el.nextElementSibling
      }
    })
    await sleep(350)
    sec = await sectionRows(page, '准备做')
    ok('T3 点「还有 4 条」后 9 条全出、按钮消失', sec.rows.length === 9 && sec.more.length === 0 && sec.rows[8].title === '后端' && sec.rows[8].age === '2 天前', { n: sec.rows.length, last: sec.rows[8], more: sec.more })
    eq('T4 后 4 条顺序（3 天 / 3 天 / 4 天 / 纯会话）', sec.rows.slice(5).map((r) => [r.title.slice(0, 3), r.age]), [
      ['#19', '3 天前创建'],
      ['#22', '3 天前创建'],
      ['#23', '4 天前创建'],
      ['后端', '2 天前']
    ])

    await clickHead(page, '已完成')
    d = await page.evaluate(PANEL)
    sec = await sectionRows(page, '已完成')
    ok('T5 已完成展开 3 条（已结项 / 清单 / 成员已交差）', d.heads.find((h) => h.label === '已完成').open === 'true' && sec.rows.length === 3 && sec.rows.map((r) => r.tag).join('|') === '已结项|清单|成员已交差', { head: d.heads.find((h) => h.label === '已完成'), rows: sec.rows.map((r) => [r.title, r.tag]) })
    await clickHead(page, '已完成')
    d = await page.evaluate(PANEL)
    sec = await sectionRows(page, '已完成')
    ok('T6 已完成再点收起', d.heads.find((h) => h.label === '已完成').open === 'false' && sec.rows.length === 0)
    await clickHead(page, '准备做')
    d = await page.evaluate(PANEL)
    sec = await sectionRows(page, '准备做')
    ok('T7 准备做再点收起（9 行 → 0）', d.heads.find((h) => h.label === '准备做').open === 'false' && sec.rows.length === 0 && d.rows.length === 4, { rows: sec.rows.length })

    /* ── E 空态 ── */
    console.log('\n-- E 空态 --')
    const entryEmpty = await openOverview(page, built.url, '?items=empty')
    d = await page.evaluate(PANEL)
    await shot(page, 'empty')
    ok('E1 入口无徽标', entryEmpty && entryEmpty.badge === null && entryEmpty.text === '最近事项', entryEmpty)
    ok('E2 面板出空态文案、无段头', d.heads.length === 0 && /最近没有在推进的事/.test(d.text), { heads: d.heads, text: d.text.slice(0, 80) })

    /* ── R 读不到 + 重试 ── */
    console.log('\n-- R 读不到 / 重试 --')
    const entryError = await openOverview(page, built.url, '?items=error')
    d = await page.evaluate(PANEL)
    await shot(page, 'error')
    ok('R1 入口无徽标（读不到不显示 0）', entryError && entryError.badge === null, entryError)
    ok('R2 面板出「读不到事项总览」+ 重试按钮', /读不到事项总览/.test(d.text) && d.heads.length === 0, { text: d.text.slice(0, 100) })
    const retryBefore = await page.evaluate(() => !!document.querySelector('.cf-empty__action'))
    await page.evaluate(() => document.querySelector('.cf-empty__action')?.click())
    await sleep(500)
    d = await page.evaluate(PANEL)
    const retryAfter = await page.evaluate(() => !!document.querySelector('.cf-empty__action'))
    ok('R3 点重试仍走读不到（Promise reject 复现）、按钮仍在', retryBefore && /读不到事项总览/.test(d.text) && retryAfter, { text: d.text.slice(0, 60), retryAfter })

    /* ── L 超长 ── */
    console.log('\n-- L 超长 --')
    await openOverview(page, built.url, '?items=long')
    d = await page.evaluate(PANEL)
    await shot(page, 'long')
    ok('L1 超长标题落在真渲染字段上', d.rows.length >= 1 && /窗口在 1280 宽以下时/.test(d.rows[0].title), d.rows[0]?.title)
    ok('L2 长标题不撑出横向溢出', d.box.sw <= d.box.cw + 1 && d.docOver <= 1, { box: d.box, docOver: d.docOver })
    await page.evaluate(() => document.querySelector('.cf-items .cf-rel__cards > li.cf-rel__card .cf-rel__cardhd')?.click())
    await sleep(400)
    const longRefs = await page.evaluate(() => {
      const refs = document.querySelector('.cf-items__refs')
      if (!refs) return null
      return {
        cards: refs.querySelectorAll('.cf-items__refcard').length,
        sessions: refs.querySelectorAll('.cf-items__refsession').length,
        rest: [...refs.querySelectorAll('.cf-items__rest')].map((x) => x.textContent.trim()),
        over: refs.scrollWidth - refs.clientWidth
      }
    })
    ok('L3 展开后卡片 4 条 + 还有 5 条 / 会话 4 条 + 还有 3 条', !!longRefs && longRefs.cards === 4 && longRefs.sessions === 4 && longRefs.rest.join('|') === '还有 5 条|还有 3 条', longRefs)
    ok('L4 展开区无横向溢出', !!longRefs && longRefs.over <= 1, longRefs && longRefs.over)

    /* ── S 极限（长列表 + 单滚动 + 吸顶） ── */
    console.log('\n-- S 极限 / 滚动 --')
    const entryStress = await openOverview(page, built.url, '?items=stress')
    await sleep(500)
    d = await page.evaluate(PANEL)
    await shot(page, 'stress')
    ok('S1 徽标 = 200（三位数），顶行计数 = 200', entryStress?.badge === '200' && d.count === '200', { entry: entryStress, count: d.count })
    ok('S2 正在做 200 条全显（不截断），其余两段默认收起', d.rows.length === 200 && d.heads.map((h) => [h.label, h.count, h.open]).join(',') === '正在做,200,true,准备做,40,false,已完成,15,false', { rows: d.rows.length, heads: d.heads })
    ok('S3 唯一滚动容器 .cf-items 且可滚', d.box.sh > d.box.ch + 1 && d.box.sw <= d.box.cw + 1, { sh: d.box.sh, ch: d.box.ch, sw: d.box.sw, cw: d.box.cw })
    const scrollAudit = await page.evaluate(() => {
      const panel = document.querySelector('.cf-items')
      const hit = []
      for (const el of panel.querySelectorAll('*')) {
        const cs = getComputedStyle(el)
        const scrollable = /(auto|scroll)/.test(cs.overflowY) || /(auto|scroll)/.test(cs.overflowX)
        const clamped = cs.maxHeight !== 'none'
        if (scrollable || clamped) hit.push({ cls: String(el.className), overflowY: cs.overflowY, maxHeight: cs.maxHeight })
      }
      return hit
    })
    ok('S4 段内列表不设滚动 / max-height（无嵌套滚动条）', scrollAudit.length === 0, scrollAudit.slice(0, 5))
    const sticky = await page.evaluate(async () => {
      const panel = document.querySelector('.cf-items')
      panel.scrollTop = 1200
      await new Promise((r) => setTimeout(r, 400))
      const pr = panel.getBoundingClientRect()
      const h = document.querySelector('.cf-items .cf-items__hd.is-open')
      const hr = h.getBoundingClientRect()
      return {
        scrolled: panel.scrollTop,
        delta: Math.round((hr.top - pr.top) * 100) / 100,
        open: h.getAttribute('aria-expanded'),
        rows: document.querySelectorAll('.cf-items .cf-rel__cards > li.cf-rel__card').length,
        stickyPos: getComputedStyle(h).position
      }
    })
    ok('S5 滚动后正在做段头吸顶（sticky 贴容器顶，差 ≤2px）', sticky.scrolled > 500 && Math.abs(sticky.delta) <= 2 && sticky.stickyPos === 'sticky', sticky)
    ok('S6 滚动不改折叠状态（正在做仍展开、200 行仍在）', sticky.open === 'true' && sticky.rows === 200, sticky)
    await shot(page, 'stress-scrolled')

    /* ── P 重复：关掉再开回到默认；同一操作三次一致 ── */
    console.log('\n-- P 重复 --')
    await page.evaluate(() => {
      const el = document.querySelector('.cf-items')
      if (el) el.scrollTop = 0
    })
    await closeOverview(page)
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.cf-items__entry')].find((x) => (x.textContent || '').includes('最近事项'))
      b?.click()
    })
    await page.waitForFunction(() => !!document.querySelector('.cf-items'), { timeout: 5000 })
    await sleep(500)
    d = await page.evaluate(PANEL)
    ok('P1 关面板再开回到默认折叠（正在做开、准备做/已完成收）', d.heads.map((h) => h.open).join(',') === 'true,false,false' && d.rows.length === 200, { heads: d.heads, rows: d.rows.length })
    const seq = []
    for (let i = 0; i < 3; i++) {
      await clickHead(page, '准备做')
      seq.push(await page.evaluate(() => document.querySelector('.cf-items__more')?.textContent.trim() || ''))
    }
    eq('P2 准备做连续开→收→开结果一致', seq, ['还有 35 条', '', '还有 35 条'])

    /* 回到 normal 再截一张窄窗，确认 760 宽也不溢出 */
    await openOverview(page, built.url, '?items=normal')
    await page.setViewport({ width: 760, height: 820, deviceScaleFactor: 1 })
    await sleep(400)
    const narrow = await page.evaluate(PANEL)
    await shot(page, 'normal-760')
    ok('P3 760 窄窗面板不横向溢出', narrow.box && narrow.box.sw <= narrow.box.cw + 1 && narrow.docOver <= 1, narrow.box)

    ok('P4 全程无 pageerror', pageErrors.length === 0, pageErrors)
  } finally {
    await browser.close()
    try {
      fs.rmSync(built.dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) {
    console.log('失败项：')
    for (const f of fails) console.log('  - ' + f)
  }
  process.exit(fails.length ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(2)
})
