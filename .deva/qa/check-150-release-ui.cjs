#!/usr/bin/env node
/*
 * #150 判据（界面层）：拆卡联动的三个界面位置在 dev-mock 页面里真渲染。
 *
 * 覆盖（真实组件树 + 真实 mock 数据，esbuild 打包后以 file:// 页面在 headless Chrome 打开，不需要预览服务）：
 *   A. 变更汇总面板（`ReleaseSummaryPane`，`?release=incomplete`）：
 *      W1..W6 顶部警示块：存在、role=alert、标题「发版前还有未完成的归类」、3 条归类
 *             （#101 11 张 / #103 7 张 / #107 7 张，合计 25 张未完成）、搁置另计（#107「另搁置 1 张」）、
 *             25 个未完成子卡 chip 的编号与悬停标题与 mock 一致；
 *      I1..I5 事项视图「未完成归类」段：段存在、计数 3、3 张归类卡文案（未完成/搁置/已交付/取消）、
 *             默认折叠、逐个展开后合计 25 张子卡（每归类 11/7/7）、再折叠回到 0；
 *      P1「所属归类 #N」副文（功能线 #101、半成品 #103）；
 *      L1..L3 布局：1280 / 760 / 320 三档无横向溢出、无 pageerror / console.error。
 *   N. 负向对照（`?release=board`，同一组选择器必须为空/不存在）：证明上面断言不是恒真——
 *      若选择器或文案写错成「永远命中」，这里会立刻红。
 *   B. 左栏归类状态副文（`BoardSidebar` 的 `.bd-navcat__status`，默认预览）：
 *      B1 每行的副文与 `window.deva.board.list()` 现算的 open / shelved / total 一致
 *         （「核对显示的与实际用的是同一个值」）；
 *      B2 至少有「未完成 N 张，搁置 M 张」（join）、「可结项」、「未开始 N 张」、「未拆解=空副文」
 *         四种形态各出现（词条形态覆盖，不只一种）。
 *
 * 用法：`node .deva/qa/check-150-release-ui.cjs`（退出码 0 = 全过；**不需要先起 5173**）
 * 运行方式照 `check-board-gaps-ui.cjs`：esbuild 在内存打包 `renderer/src/main.tsx`（含 dev-mock 假桥）
 * 到临时目录，用 file:// 页面打开，查环境不需要预览服务、也不读磁盘上的产品文件。
 * 说明：本判据只读 DOM；「反向验证」用负向对照（?release=board）+ 逐值现算，不靠改源码注入 break。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const REPO = path.resolve(__dirname, '..', '..')
const ENTRY = path.join(REPO, 'apps/desktop/src/renderer/src/main.tsx')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
const fails = []
function ok(cond, name, detail) {
  if (cond) {
    pass++
    console.log('  PASS ' + name + (detail === undefined ? '' : ' :: ' + fmt(detail)))
  } else {
    fails.push(name + (detail === undefined ? '' : ' → ' + fmt(detail)))
    console.log('  FAIL ' + name + (detail === undefined ? '' : ' → ' + fmt(detail)))
  }
}
function eq(name, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(same, name, same ? actual : { 实际: actual, 期望: expected })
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

/* 未完成归类的期望夹具：与 dev-mock 的 `?release=incomplete` 现算结果对齐（数字来自 board mock 种子，
   与左栏 `categoryStatus(childrenOf)` 同一批子卡、同口径：
   #101 = `board-groups.ts` 的 i1..i10（i11、i12 已结项不在册）+ `board-data.ts` 的 `card_req_scope` #92；
   #103 = i1..i7（i8 已结项不在册）；
   #107 = `board-groups.ts` 的 i1..i2（另有 2 张已结项不在册）+ `card_ipfx_1..8`（含 1 张 done、1 张 dropped、
   1 张 shelved，其中 `card_ipfx_2` 在 cancel 列但未结算，仍算 open）。 */
const EXPECT_INCOMPLETE = [
  {
    seq: 101,
    title: '界面外壳与布局',
    openSeqs: [92, 111, 112, 113, 114, 115, 116, 117, 118, 119, 120],
    shelved: 0,
    delivered: 0,
    dropped: 0
  },
  { seq: 103, title: '模型与供应商', openSeqs: [132, 133, 134, 135, 136, 137, 138], shelved: 0, delivered: 0, dropped: 0 },
  { seq: 107, title: '导入导出与备份', openSeqs: [158, 159, 171, 172, 176, 177, 178], shelved: 1, delivered: 1, dropped: 1 }
]
const ALL_CHIPS = EXPECT_INCOMPLETE.flatMap((c) => c.openSeqs.map((s) => '#' + s))

/** esbuild 打包 `main.tsx`（第一行 import dev-mock/install，假桥随包挂上）到临时目录，返回 file:// 页面地址。 */
async function buildPage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-150-'))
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
    ].join(String.fromCharCode(10))
  )
  return { dir, url: 'file:///' + path.join(dir, 'index.html').split(path.sep).join('/') }
}

async function main() {
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const built = await buildPage()
  const PAGE = built.url

  const browser = await launchQaBrowser(puppeteer, { label: '150-release-ui', executablePath: chrome, args: ['--no-sandbox'] })
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text())
    })
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 })

    const openRelease = async (query) => {
      await page.goto(PAGE + query, { waitUntil: 'load' })
      await sleep(900)
      await page.evaluate(() => {
        const b = [...document.querySelectorAll('.cf-items__entry')].find((x) => (x.textContent || '').includes('变更记录'))
        b?.click()
      })
      await page.waitForFunction(() => !!document.querySelector('.cf-rel__sectitle'), { timeout: 8000 })
      await sleep(500)
    }

    /* ══ A. ?release=incomplete：警示块 / 未完成段 / 所属归类 ══ */
    console.log('-- A. ReleaseSummaryPane（?release=incomplete）--')
    await openRelease('?release=incomplete')
    const a = await page.evaluate(() => {
      const txt = (sel) => [...document.querySelectorAll(sel)].map((e) => (e.textContent || '').replace(/\s+/g, ' ').trim())
      const warn = document.querySelector('.cf-rel__warn')
      return {
        warnExists: !!warn,
        warnRole: warn ? warn.getAttribute('role') : null,
        warnTitle: txt('.cf-rel__warnhd'),
        warnItems: txt('.cf-rel__warnitem'),
        chips: txt('.cf-rel__warnchip'),
        chipTitles: [...document.querySelectorAll('.cf-rel__warnchip')].map((e) => e.getAttribute('title') || ''),
        secTitles: txt('.cf-rel__sectitle'),
        counts: txt('.cf-rel__seccount'),
        incCards: txt('.cf-rel__inccard'),
        parents: txt('.cf-rel__parent'),
        toggles: [...document.querySelectorAll('.cf-rel__inctoggle')].map((e) => e.getAttribute('aria-expanded')),
        kids: document.querySelectorAll('.cf-rel__inckid').length
      }
    })
    ok(a.warnExists && a.warnRole === 'alert', 'W1 顶部警示块存在且 role=alert', { exists: a.warnExists, role: a.warnRole })
    eq('W2 警示块标题', a.warnTitle, ['发版前还有未完成的归类'])
    eq('W3 警示块条目数 = 3 个归类', a.warnItems.length, 3)
    for (const c of EXPECT_INCOMPLETE) {
      const item = a.warnItems.find((s) => s.includes(`归类 #${c.seq}「${c.title}」`))
      ok(
        !!item && item.includes(`还有 ${c.openSeqs.length} 张工作项未完成`),
        `W4 警示条目 #${c.seq} 带归类名与未完成张数`,
        { 条目: item, 期望张数: c.openSeqs.length }
      )
      if (c.shelved > 0) {
        ok(
          !!item && item.includes(`另搁置 ${c.shelved} 张`),
          `W5 警示条目 #${c.seq} 单独标出搁置 ${c.shelved} 张（不并进未完成数）`,
          item
        )
      }
    }
    eq(`W6 警示块未完成子卡 chip 编号（合计 ${ALL_CHIPS.length} 个）`, a.chips, ALL_CHIPS)
    ok(
      a.chipTitles.every((t) => /^#\d+ .+/.test(t)),
      'W6b 每个 chip 的悬停标题是「#序号 标题」',
      a.chipTitles.slice(0, 3)
    )

    eq('I1 事项视图有「未完成归类」段', a.secTitles.includes('未完成归类'), true)
    const incCount = a.counts[a.secTitles.indexOf('未完成归类')]
    eq('I2 未完成归类段计数 = 3', incCount, '3')
    eq('I3 未完成归类卡条数 = 3', a.incCards.length, 3)
    for (const c of EXPECT_INCOMPLETE) {
      const card = a.incCards.find((s) => s.includes(`#${c.seq}`) && s.includes(c.title))
      ok(
        !!card &&
          card.includes(`未完成 ${c.openSeqs.length} 张`) &&
          card.includes(`已交付 ${c.delivered}，取消 ${c.dropped}`),
        `I4 归类卡 #${c.seq} 带「未完成 N 张」与「已交付/取消」计数`,
        card
      )
      if (c.shelved > 0) ok(!!card && card.includes(`另搁置 ${c.shelved} 张`), `I4b 归类卡 #${c.seq} 标出「另搁置 ${c.shelved} 张」`, card)
    }
    eq('I5 未完成归类默认折叠（3 个展开器都 aria-expanded=false）', a.toggles, ['false', 'false', 'false'])
    eq('I5b 折叠时渲染的未完成子卡数 = 0', a.kids, 0)

    /* 逐个展开：每归类展示它自己的 open 子卡；合计 ALL_CHIPS.length 张。 */
    const perCat = await page.evaluate(async () => {
      const rows = [...document.querySelectorAll('.cf-rel__inccard')]
      const out = []
      for (const row of rows) {
        const toggle = row.querySelector('.cf-rel__inctoggle')
        toggle?.click()
      }
      return rows.length
    })
    await sleep(400)
    const afterExpand = await page.evaluate(() => ({
      expanded: [...document.querySelectorAll('.cf-rel__inctoggle')].map((e) => e.getAttribute('aria-expanded')),
      kids: document.querySelectorAll('.cf-rel__inckid').length,
      kidSeq: [...document.querySelectorAll('.cf-rel__inckid .cf-items__seq')].map((e) => (e.textContent || '').trim())
    }))
    eq('I6 三个展开器点开后均 aria-expanded=true', afterExpand.expanded, ['true', 'true', 'true'])
    eq(`I7 展开后未完成子卡合计 ${ALL_CHIPS.length} 张`, afterExpand.kids, ALL_CHIPS.length)
    eq('I7b 展开出的子卡序号与 open 清单一致', afterExpand.kidSeq, ALL_CHIPS.map((s) => s))

    /* 再折叠回去：子卡回到 0（交互可逆）。 */
    await page.evaluate(() => [...document.querySelectorAll('.cf-rel__inctoggle')].forEach((t) => t.click()))
    await sleep(300)
    const afterCollapse = await page.evaluate(() => document.querySelectorAll('.cf-rel__inckid').length)
    eq('I8 再点一次折叠回 0 张子卡', afterCollapse, 0)

    eq('P1 所属归类副文（功能线 #101、半成品 #103）', a.parents, ['所属归类 #101', '所属归类 #103'])
    ok(perCat === 3, 'P1b 展开遍历了 3 个归类行', perCat)

    /* 切到卡片视图：警示块两视图共用仍在，卡片分组仍渲染。 */
    await page.evaluate(() => {
      const tab = [...document.querySelectorAll('.cf-seg__opt')].find((b) => (b.textContent || '').trim() === '卡片')
      tab?.click()
    })
    await sleep(400)
    const cardsView = await page.evaluate(() => ({
      warn: !!document.querySelector('.cf-rel__warn'),
      titles: [...document.querySelectorAll('.cf-rel__sectitle')].map((e) => (e.textContent || '').trim())
    }))
    ok(cardsView.warn, 'P2 切到卡片视图后警示块仍在（两视图共用）')
    ok(cardsView.titles.includes('归类'), 'P2b 卡片分组含「归类」组', cardsView.titles)

    /* 布局：1280（已） / 760 / 320 三档无横向溢出。 */
    for (const w of [760, 320]) {
      await page.setViewport({ width: w, height: 900, deviceScaleFactor: 1 })
      await sleep(450)
      const m = await page.evaluate(() => ({
        sw: document.documentElement.scrollWidth,
        iw: window.innerWidth
      }))
      ok(m.sw <= m.iw + 1, `L 宽 ${w} 无横向溢出`, m)
    }
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 })
    await sleep(300)

    /* ══ N. 负向对照：?release=board 下同一组选择器应为空/不存在 ══ */
    console.log('-- N. 负向对照（?release=board）--')
    await openRelease('?release=board')
    const neg = await page.evaluate(() => ({
      warn: !!document.querySelector('.cf-rel__warn'),
      chips: document.querySelectorAll('.cf-rel__warnchip').length,
      secTitles: [...document.querySelectorAll('.cf-rel__sectitle')].map((e) => (e.textContent || '').trim()),
      incCards: document.querySelectorAll('.cf-rel__inccard').length,
      parents: document.querySelectorAll('.cf-rel__parent').length
    }))
    ok(!neg.warn && neg.chips === 0, 'N1 无未完成数据时警示块不存在、chip=0（断言非恒真）', neg)
    ok(!neg.secTitles.includes('未完成归类') && neg.incCards === 0, 'N2 无未完成数据时不渲染「未完成归类」段', neg)
    ok(neg.parents === 0, 'N3 无未完成数据时无「所属归类」副文', neg.parents)
    eq('N4 整个流程无 pageerror / console.error', errors, [])

    /* ══ B. 左栏归类状态副文（默认预览） ══ */
    console.log('-- B. BoardSidebar 归类状态副文 --')
    await page.goto(PAGE, { waitUntil: 'load' })
    await sleep(900)
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.cf-navbtn')].find((x) => (x.getAttribute('aria-label') || '').includes('看板'))
      b?.click()
    })
    await page.waitForFunction(() => document.querySelectorAll('.bd__left .bd__catrow').length > 0, { timeout: 8000 })
    await sleep(500)
    const side = await page.evaluate(async () => {
      /* 与 BoardPane 同口径：`categories` 来自 `list()`（按项目过滤），归类判定底集还要并进
         `listClosed()` / `listTrash()`（老数据无 cardType 的旧归类靠「有工作项」推断）。
         工作项计数只用 `list()`（`childrenOf` 就是它）。 */
      const live = await window.deva.board.list()
      const archived = [...(await window.deva.board.listClosed()), ...(await window.deva.board.listTrash())]
      const catalog = [...live, ...archived]
      const hasKids = new Set(catalog.filter((c) => c.parentId).map((c) => c.parentId))
      const isCat = (c) => c.cardType === 'category' || (!c.cardType && hasKids.has(c.id))
      const kidsOf = new Map()
      for (const c of live) {
        if (!c.parentId) continue
        if (!kidsOf.has(c.parentId)) kidsOf.set(c.parentId, [])
        kidsOf.get(c.parentId).push(c)
      }
      const cats = live.filter(isCat)
      const rows = [...document.querySelectorAll('.bd__left .bd__catrow')].map((r) => ({
        seq: (r.querySelector('.bd__catitemseq')?.textContent || '').replace(/^#/, '').trim(),
        status: (r.querySelector('.bd-navcat__status')?.textContent || '').trim()
      }))
      const bySeq = {}
      for (const cat of cats) {
        const kids = kidsOf.get(cat.id) || []
        let open = 0
        let shelved = 0
        for (const k of kids) {
          if (k.shelvedAt) {
            shelved++
            continue
          }
          const s = k.childState || 'pending'
          if (s === 'pending' || s === 'doing') open++
        }
        bySeq[String(cat.seq)] = { total: kids.length, open, shelved }
      }
      return { rows, bySeq }
    })

    ok(side.rows.length > 0, 'B0 左栏渲染了归类行', side.rows.length)
    const mism = []
    const forms = { join: 0, done: 0, backlog: 0, empty: 0, openOnly: 0 }
    for (const row of side.rows) {
      const exp = side.bySeq[row.seq]
      if (!exp) {
        mism.push({ seq: row.seq, reason: 'list() 里找不到该归类' })
        continue
      }
      /* 期望副文：total=0 → 空；open>0 → 「未完成/未开始 N 张」（+ 搁置 M 张）；open=0 → 「可结项」（+ 搁置 M 张）。 */
      let okForm = false
      if (exp.total === 0) {
        okForm = row.status === ''
        forms.empty++
      } else if (exp.open === 0) {
        okForm = row.status.startsWith('可结项') && (exp.shelved > 0 ? row.status === `可结项，搁置 ${exp.shelved} 张` : row.status === '可结项')
        forms.done++
      } else {
        const head = row.status.startsWith(`未完成 ${exp.open} 张`) || row.status.startsWith(`未开始 ${exp.open} 张`)
        const tailOk = exp.shelved > 0 ? row.status.endsWith(`，搁置 ${exp.shelved} 张`) : !row.status.includes('搁置')
        okForm = head && tailOk
        if (row.status.startsWith('未开始')) forms.backlog++
        else forms.openOnly++
        if (exp.shelved > 0 && okForm) forms.join++
      }
      if (!okForm) mism.push({ seq: row.seq, status: row.status, 期望: exp })
    }
    eq('B1 每行状态副文与 board.list() 现算的 open/shelved/total 一致', mism, [])
    ok(forms.join > 0, 'B2a 覆盖「未完成 N 张，搁置 M 张」连接形态', forms)
    ok(forms.done > 0, 'B2b 覆盖「可结项」形态', forms)
    ok(forms.backlog > 0, 'B2c 覆盖「未开始 N 张」形态', forms)
    ok(forms.empty > 0, 'B2d 空归类（未拆解）不挂状态副文', forms)
    eq('B3 看板流程无 pageerror / console.error', errors, [])
  } finally {
    await browser.close()
    fs.rmSync(built.dir, { recursive: true, force: true })
  }

  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) fails.forEach((f) => console.log('  红：' + f))
  process.exit(fails.length ? 1 : 0)
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e)
  process.exit(1)
})
