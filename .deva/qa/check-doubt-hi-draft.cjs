#!/usr/bin/env node
/**
 * 判据（UI 真交互）：H 知识入库 / I 联网调研两张卡要有「有疑问」并接 discuss；
 * C 草稿卡 `claim=false` 的确认 toast 与终态卡 `doneLabel` 要用「仅转正、未认领」语义
 * （不能沿用「并关联到本会话」）。
 *
 * 连接 dev-mock 预览（127.0.0.1:5173），按真实点击路径取证，不读源码字符串。
 * 用法：node .deva/qa/check-doubt-hi-draft.cjs
 */
'use strict'
const fs = require('fs')
const path = require('path')

const REPO = path.join(__dirname, '..', '..')
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let pass = 0
let fail = 0
const ok = (n, cond, d) => {
  if (cond) { pass++; console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`) }
  else { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }
}
const bad = (n, d) => { fail++; console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`) }

function findChrome() {
  for (const p of ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe']) if (fs.existsSync(p)) return p
  return process.env.CHROME_PATH
}

async function cardText(page, el) {
  return page.evaluate((e) => (e.textContent || '').replace(/\s+/g, ' ').trim(), el)
}

async function findCard(page, musts) {
  for (const c of await page.$$('.autotaskcard')) {
    const tx = await cardText(page, c)
    if (musts.every((m) => tx.includes(m))) return c
  }
  return null
}

async function buttonTexts(page, card) {
  return page.evaluate((el) => Array.from(el.querySelectorAll('button')).map((b) => (b.textContent || '').trim()), card)
}

async function clickByText(page, card, text) {
  for (const b of await card.$$('button')) {
    if ((await page.evaluate((el) => (el.textContent || '').trim(), b)) === text) { await b.click(); return true }
  }
  return false
}

/** 点「有疑问」→（可选填 note）→ 点「发给我」→ 返回发送后该卡是否仍待确认（未转终态）。 */
async function doubtFlow(page, matcher, label, note) {
  const card = await findCard(page, matcher)
  if (!card) { bad(`${label} 卡存在`, '找不到卡'); return }
  ok(`${label} 卡存在`, true)
  const btns = await buttonTexts(page, card)
  ok(`${label} 底栏有「有疑问」`, btns.includes('有疑问'), btns.join(' / '))
  if (!btns.includes('有疑问')) return
  await clickByText(page, card, '有疑问')
  await wait(300)
  // 展开后确认按钮被「取消 / 发给我」替换，不能再按原 matcher 找：全局找唯一带「发给我」的卡。
  let open = null
  for (const c of await page.$$('.autotaskcard')) {
    if ((await buttonTexts(page, c)).includes('发给我')) { open = c; break }
  }
  const hasSend = Boolean(open)
  ok(`${label} 展开后有「发给我」`, hasSend)
  if (!hasSend) return
  const ta = await open.$('textarea')
  if (ta && note) await ta.type(note)
  await clickByText(page, open, '发给我')
  await wait(500)
  const after = await findCard(page, matcher)
  const cls = after ? await page.evaluate((el) => el.className, after) : ''
  ok(`${label} 发送后仍待确认（未结案）`, Boolean(after) && !/is-done|autotaskcard--dismissed/.test(cls), after ? cls : '卡已消失')
}

async function ensureTimelineOpen(page) {
  await page.evaluate(() => {
    for (const b of document.querySelectorAll('.cf-msgs button')) {
      const t = (b.textContent || '')
      const collapsed = b.getAttribute('aria-expanded') === 'false'
      if (collapsed && (t.includes('步') || t.includes('已处理') || t.includes('工作过程'))) b.click()
    }
  })
  await wait(500)
}

;(async () => {
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const browser = await puppeteer.launch({ executablePath: findChrome(), headless: 'new', args: ['--no-sandbox', '--disable-gpu'] })
  const page = await browser.newPage()
  await page.setViewport({ width: 1440, height: 1400, deviceScaleFactor: 2 })
  const errs = []
  page.on('console', (m) => { if (m.type() === 'error' && !m.text().includes('404')) errs.push(m.text()) })
  await page.goto('http://127.0.0.1:5173/', { waitUntil: 'networkidle0', timeout: 60000 })
  await page.waitForSelector('.cf-pending', { timeout: 20000 })
  await wait(1000)

  // 切到「导入失败文案统一口径」（B/C/H/I 等样例都在这条会话）
  for (const t of await page.$$('.cf-thread')) {
    const tx = await page.evaluate((el) => (el.textContent || '').trim(), t)
    if (tx.includes('导入失败文案统一口径')) { await t.click(); break }
  }
  await wait(1300)

  console.log('-- H/I 「有疑问」 --')
  await doubtFlow(page, ['知识入库', '确认入库'], 'H 知识入库', '这条知识的来源我还想问清楚')
  await doubtFlow(page, ['联网调研', '同意联网'], 'I 联网调研', '')

  console.log('-- H/I 原有确认 / 取消不回归 --')
  const iCard = await findCard(page, ['同意联网'])
  if (iCard) {
    await clickByText(page, iCard, '取消')
    await wait(600)
    const still = await findCard(page, ['同意联网'])
    ok('I 取消后不再有「同意联网」待确认卡', !still)
    await ensureTimelineOpen(page)
    const row = await page.evaluate(() => {
      for (const el of document.querySelectorAll('.tl__line')) {
        if ((el.textContent || '').includes('未做联网调研')) return el.textContent.replace(/\s+/g, ' ').trim()
      }
      return null
    })
    ok('I 取消后时间轴记「未做联网调研」', Boolean(row), row ?? '未找到')
  }
  const hCard = await findCard(page, ['确认入库'])
  if (hCard) {
    await clickByText(page, hCard, '确认入库')
    await wait(700)
    const done = await page.evaluate(() => document.body.innerText.includes('已写入知识库'))
    ok('H 确认后切已入库', done)
  }

  console.log('-- C claim=false 语义 --')
  // #31 = 仅转正未认领；待确认态的说明行（原「状态」行）也不能承诺认领本会话。
  const noClaimIdle = await findCard(page, ['#31', '仅转正，未认领'])
  ok('C #31 待确认卡存在', Boolean(noClaimIdle))
  if (noClaimIdle) {
    const idleTx = await cardText(page, noClaimIdle)
    ok('C #31 待确认态说明不说「关联到本会话」', !/关联到本会话/.test(idleTx), idleTx.slice(0, 160))
    ok('C #31 待确认态说明不说「唤醒本会话」', !/唤醒本会话/.test(idleTx), idleTx.slice(0, 160))
    ok('C #31 待确认态说明不承诺评论唤起', !/评论会唤/.test(idleTx), idleTx.slice(0, 160))
    ok('C #31 待确认态说明写明只转正', /仅转正|不认领/.test(idleTx), idleTx.slice(0, 160))
    ok('C #31 待确认态不显示会话名', !idleTx.includes('把导入失败文案统一口径'), idleTx.slice(0, 100))
    await clickByText(page, noClaimIdle, '确认成立')
    await wait(700)
    // toast 文案
    const toastTx = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('[class*="toast"], .toast, [role="status"], [role="alert"]'))
      return nodes.map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim()).join(' | ')
    })
    ok('C #31 确认 toast 说「未认领」', /未认领/.test(toastTx), toastTx)
    ok('C #31 确认 toast 不说「关联到本会话」', !/关联到本会话/.test(toastTx), toastTx)
  }
  // 终态样例 #32（accepted + claim=false）：终态卡收进「工作过程」，用户看到的是时间轴那一行
  // （`chat.flow.req.draftDone` = 已转正为正式卡）。先展开折叠条再校验它不夹带「关联到本会话」。
  await ensureTimelineOpen(page)
  const doneRow = await page.evaluate(() => {
    for (const el of document.querySelectorAll('.tl__line')) {
      if ((el.textContent || '').includes('#32')) return el.textContent.replace(/\s+/g, ' ').trim()
    }
    return null
  })
  ok('C #32 终态行存在', Boolean(doneRow), doneRow ?? '未找到时间轴行')
  if (doneRow) {
    ok('C #32 终态行说「已转正为正式卡」', /已转正为正式卡/.test(doneRow), doneRow)
    ok('C #32 终态行不说「关联到本会话」', !/关联到本会话/.test(doneRow), doneRow)
    ok('C #32 终态行不显示会话名', !doneRow.includes('把导入失败文案统一口径'), doneRow)
  }

  // #26 = 有认领，对照：toast 仍说「关联到本会话」
  const claimIdle = await findCard(page, ['#26', '确认成立'])
  ok('C #26 待确认卡存在', Boolean(claimIdle))
  if (claimIdle) {
    const claimTx = await cardText(page, claimIdle)
    ok('C #26 待确认态说明仍承诺关联本会话', /关联到本会话/.test(claimTx), claimTx.slice(0, 160))
    await clickByText(page, claimIdle, '确认成立')
    await wait(700)
    const toastTx = await page.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll('[class*="toast"], .toast, [role="status"], [role="alert"]'))
      return nodes.map((n) => (n.textContent || '').replace(/\s+/g, ' ').trim()).join(' | ')
    })
    ok('C #26 确认 toast 说「关联到本会话」', /关联到本会话/.test(toastTx), toastTx)
  }

  ok('无 console 报错', errs.length === 0, errs.slice(0, 3).join(' | '))

  console.log(`\n${fail === 0 ? 'OK' : 'FAIL'}  共 ${pass + fail} 条断言，失败 ${fail} 条`)
  await browser.close()
  process.exit(fail === 0 ? 0 : 1)
})().catch((e) => { console.error(e); process.exit(1) })
