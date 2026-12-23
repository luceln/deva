#!/usr/bin/env node
/**
 * #143 判据：手机端成员 plan 卡的投递与摆放（真 `?mock=1` App，真无头 Chrome）。
 *
 * ## 守什么
 * 一张成员会话产生的 plan（`member.sid` = 主对话、`view.sessionId` = 成员会话 `m_review`）
 * 和一张主对话自身的 plan（`sessionId` = 主对话、无 member）。断言：
 *   A 主对话：成员 plan 走 `MemberAsks` 胶囊（`mWaitPlan`「审查在等你批准计划」），展开可见计划正文
 *     （标记 `plan-member-143`）与三个按钮；点「批准并执行」收成回执「已批准审查的计划」，
 *     且确实发出 plan 动作帧（`window.__mockActions` 里有 `{k:'plan',key:'plan_member_review',d:'approve'}`）。
 *   B 主对话：自身 plan 内联显示（`.pslot`，标记 `plan-main-143`）+ 三按钮；点批准得到回执「已批准计划」。
 *   C 进入成员会话页（`memberId` 层）：同一张成员 plan 就地显示在三按钮卡里并可批准（回执「已批准计划」），
 *     主对话自身的 plan 不串进成员页。
 *   每个页面在 390 / 320 宽都不出现横向溢出（documentElement.scrollWidth <= clientWidth），且无 pageerror。
 *
 * ## 反向注入（`--break=drop-memberid`）
 *   esbuild/vite 内存里把 `mobile/chat.tsx` 的 memberId 过滤分支 `|| (memberId != null && (...))` 去掉
 *   （等价 #143 修之前的状态），成员页就看不到这张 plan → 断言 C 必须变红。脚本同时抓模块文本自证注入生效。
 *
 * ## 溢出判据（#142 独立验收发现）
 *   看板卡详情「决策」页签，`decisions.scope` 长路径落在 `.mx-chip`（nowrap）里把 `.mx-scroll` 撑宽。
 *   导航 主对话→抽屉→看板→「超长卡片标题」卡→决策页签，量 `.mx-scroll` 的 scrollWidth/clientWidth（390 / 320）。
 *
 * 用法：
 *   node .deva/qa/check-143-mobile-plan.cjs
 *   node .deva/qa/check-143-mobile-plan.cjs --break=drop-memberid   （反向：成员页看不到 plan 才算对）
 * 退出码：0 全通过（反向则「确实变红」才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const APP = path.join(REPO, 'apps', 'desktop')
const PORT = Number(process.env.QA143_PORT || 5219)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CFG = path.join(APP, '.qa143.tmp.config.ts')
const CHAT = path.join(APP, 'src', 'mobile', 'chat.tsx')
const CHAT_BREAK_RE = /\|\|\s*\(memberId\s*!=\s*null\s*&&\s*\([^)]*p\.view\.sessionId\s*===\s*memberId\)\)/
let origChat = null
const DIST = path.join(QA, 'dist', 'mobile-plan')

const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))

const BREAKS = ['drop-memberid']
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

/* ── 断言计数 ─────────────────────────────────────────────────────────────── */
let pass = 0
let fail = 0
const results = []
/** check(描述, 条件, 明细?)。描述即断言 id。 */
function check(label, cond, detail) {
  const id = label
  const good = !!cond
  results.push({ id, good })
  if (good) {
    pass++
    console.log(`  PASS ${id}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fail++
    console.log(`  FAIL ${id}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}

/* ── 写临时 vite 配置（复制 mobile-plus 配置 + 可选 break 插件） ──────────────── */
function writeConfig() {
  const cfg = String.raw`import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: resolve(__dirname, 'src/mobile-plus'),
  base: './',
  publicDir: resolve(__dirname, 'src/mobile/public'),
  resolve: { alias: { '@renderer': resolve(__dirname, 'src/renderer/src') } },
  plugins: [
    react(),
    {
      name: 'qa143-break',
      transform(code) {
        if (!process.env.QA143_BREAK) return null
        const re = /\|\|\s*\(memberId\s*!=\s*null\s*&&\s*\([^)]*p\.view\.sessionId\s*===\s*memberId\)\)/
        if (!re.test(code)) return null
        return { code: code.replace(re, ''), map: null }
      }
    }
  ],
  server: { host: '127.0.0.1', port: ${PORT}, strictPort: true }
})
`
  fs.writeFileSync(CFG, cfg)
}

/* ── 起 / 停 dev server ───────────────────────────────────────────────────── */
let server = null
let serverLog = ''
function startServer() {
  writeConfig()
  const viteBin = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js')
  server = spawn(process.execPath, [viteBin, '--config', CFG], {
    cwd: APP,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  server.stdout.on('data', (d) => (serverLog += d.toString()))
  server.stderr.on('data', (d) => (serverLog += d.toString()))
  console.log(`[qa] dev server pid=${server.pid} port=${PORT}${BREAK ? ` break=${BREAK}` : ''}`)
}

function httpGet(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      res.resume()
      resolve(res.statusCode || 0)
    })
    req.on('error', () => resolve(0))
    req.setTimeout(1000, () => {
      req.destroy()
      resolve(0)
    })
  })
}

async function waitServer(ms) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await httpGet(BASE + '/') === 200) return true
    await sleep(300)
  }
  return false
}

function stopServer() {
  if (!server) return
  const pid = server.pid
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    else process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      server.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }
  console.log(`[qa] dev server pid=${pid} stopped`)
  server = null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* 本机 Chrome（puppeteer 缓存里没装浏览器，沿用其它判据的做法指定系统 Chrome）。 */
function findChrome() {
  const cands = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe') : null
  ].filter(Boolean)
  for (const p of cands) if (fs.existsSync(p)) return p
  return null
}

/* ── 页面工具 ─────────────────────────────────────────────────────────────── */
async function waitFn(page, fn, arg, timeout = 8000, interval = 100) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await page.evaluate(fn, arg).catch(() => null)
    if (v) return v
    await sleep(interval)
  }
  return null
}

/** 按文本点某个 CSS 选择器命中的元素（React onClick 用原生 click 即可触发）。 */
function clickTextSel(page, sel, text) {
  return page.evaluate(
    (s, t) => {
      const els = [...document.querySelectorAll(s)]
      const el = els.find((e) => (e.textContent || '').includes(t))
      if (!el) return false
      el.click()
      return true
    },
    sel,
    text
  )
}

function overflow(page, selector) {
  return page.evaluate((s) => {
    const de = document.documentElement
    const el = s ? document.querySelector(s) : null
    return {
      docSW: de.scrollWidth,
      docCW: de.clientWidth,
      sel: s,
      sw: el ? el.scrollWidth : null,
      cw: el ? el.clientWidth : null
    }
  }, selector)
}

module.exports = {}

async function mkPage(browser, width) {
  const page = await browser.newPage()
  await page.setViewport({ width, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const errors = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  return { page, errors }
}

/** 打开主对话（deep-link `#o=desk.sid`），等主对话自身的 plan 出现。 */
async function openMain(page) {
  await page.goto(BASE + '/?mock=1#o=mock-desk.mock-main', { waitUntil: 'domcontentloaded', timeout: 20000 })
  return !!(await waitFn(page, () => (document.body.innerText.includes('plan-main-143') ? true : null), null, 15000))
}

/** 从主对话点成员胶囊 → 「审查」行 → 进入成员会话页。 */
async function openMemberPage(page) {
  await page.evaluate(() => {
    const b = document.querySelector('.mx-members__pill')
    if (b) b.click()
  })
  const rows = await waitFn(page, () => (document.querySelector('.mx-members__row') ? true : null), null, 6000)
  if (!rows) return false
  const clicked = await clickTextSel(page, '.mx-members__row', '审查')
  if (!clicked) return false
  const header = await waitFn(
    page,
    () => {
      const el = document.querySelector('.mx-member__name')
      return el && el.textContent.includes('审查') ? true : null
    },
    null,
    8000
  )
  return !!header
}

async function runNormal(browser) {
  for (const width of [390, 320]) {
    /* ── A/B：主对话（成员 plan 胶囊 + 主对话自身 plan 内联） ── */
    {
      const { page, errors } = await mkPage(browser, width)
      try {
        const readyMain = await openMain(page)
        check(`W${width} 主对话打开且主对话自身 plan 出现`, readyMain)

        const mainCard = await page.evaluate(() => {
          const ps = [...document.querySelectorAll('.pslot')]
          const el = ps.find((e) => (e.innerText || '').includes('plan-main-143'))
          if (!el) return null
          const t = el.innerText || ''
          return {
            inMasks: !!el.closest('.masks'),
            keep: t.includes('继续完善'),
            ignore: t.includes('忽略'),
            approve: t.includes('批准并执行')
          }
        })
        check(`W${width} A 主对话自身 plan 内联显示（.pslot 内、不在 .masks）`, mainCard && !mainCard.inMasks, JSON.stringify(mainCard))
        check(`W${width} A 主对话自身 plan 三按钮`, !!(mainCard && mainCard.keep && mainCard.ignore && mainCard.approve))

        const memberPill = await page.evaluate(() => {
          const pill = [...document.querySelectorAll('.masks .mask__pill')].find((e) => (e.innerText || '').includes('在等你批准计划'))
          return pill ? pill.innerText || '' : null
        })
        check(`W${width} B 成员 plan 胶囊「审查在等你批准计划」`, !!memberPill && memberPill.includes('审查'), memberPill || '')

        const masks = await page.evaluate(() => {
          const m = document.querySelector('.masks')
          if (!m) return null
          const t = m.innerText || ''
          return { marker: t.includes('plan-member-143'), keep: t.includes('继续完善'), ignore: t.includes('忽略'), approve: t.includes('批准并执行') }
        })
        check(`W${width} B 成员 plan 卡正文可见`, !!(masks && masks.marker))
        check(`W${width} B 成员 plan 卡三按钮`, !!(masks && masks.keep && masks.ignore && masks.approve))

        const ov = await overflow(page, null)
        check(`W${width} 主对话无横向溢出`, ov.docSW <= ov.docCW + 1, `doc ${ov.docSW}/${ov.docCW}`)

        const clickMember = await clickTextSel(page, '.masks button', '批准并执行')
        check(`W${width} B 点成员 plan「批准并执行」`, clickMember)
        const memberReceipt = await waitFn(
          page,
          () => {
            const m = document.querySelector('.masks')
            return m && (m.innerText || '').includes('已批准审查的计划') ? true : null
          },
          null,
          900
        )
        check(`W${width} B 成员 plan 回执「已批准审查的计划」`, !!memberReceipt)
        let acts = await page.evaluate(() => (window.__mockActions || []).map((a) => ({ k: a.value && a.value.k, key: a.value && a.value.key, d: a.value && a.value.d })))
        check(
          `W${width} B 成员 plan 走 plan 动作帧（approve）`,
          acts.some((a) => a.k === 'plan' && a.key === 'plan_member_review' && a.d === 'approve'),
          JSON.stringify(acts)
        )

        const clickMain = await clickTextSel(page, '.pslot button', '批准并执行')
        check(`W${width} A 点主对话自身 plan「批准并执行」`, clickMain)
        const mainReceipt = await waitFn(
          page,
          () => ([...document.querySelectorAll('.pslot')].some((e) => (e.innerText || '').includes('已批准计划')) ? true : null),
          null,
          2000
        )
        check(`W${width} A 主对话自身 plan 回执「已批准计划」`, !!mainReceipt)
        acts = await page.evaluate(() => (window.__mockActions || []).map((a) => ({ k: a.value && a.value.k, key: a.value && a.value.key, d: a.value && a.value.d })))
        check(
          `W${width} A 主对话自身 plan 走 plan 动作帧（approve）`,
          acts.some((a) => a.k === 'plan' && a.key === 'plan_main_regression' && a.d === 'approve'),
          JSON.stringify(acts)
        )
        check(`W${width} 主对话无 pageerror`, errors.length === 0, errors.join(' | '))
      } finally {
        await page.close().catch(() => {})
      }
    }

    /* ── C：成员会话页（memberId 层生效） ── */
    {
      const { page, errors } = await mkPage(browser, width)
      try {
        await openMain(page)
        const opened = await openMemberPage(page)
        check(`W${width} C 进入成员会话页（审查）`, opened)
        const memInline = await page.evaluate(() => {
          const ps = [...document.querySelectorAll('.pslot')]
          const el = ps.find((e) => (e.innerText || '').includes('plan-member-143'))
          const mainEl = ps.find((e) => (e.innerText || '').includes('plan-main-143'))
          const t = el ? el.innerText || '' : ''
          return { marker: !!el, keep: t.includes('继续完善'), ignore: t.includes('忽略'), approve: t.includes('批准并执行'), mainLeak: !!mainEl }
        })
        check(`W${width} C 成员 plan 就地显示在三按钮卡里`, !!(memInline && memInline.marker && memInline.keep && memInline.ignore && memInline.approve), JSON.stringify(memInline))
        check(`W${width} C 主对话自身 plan 不串进成员页`, !memInline.mainLeak)
        const ov = await overflow(page, null)
        check(`W${width} 成员页无横向溢出`, ov.docSW <= ov.docCW + 1, `doc ${ov.docSW}/${ov.docCW}`)

        const clickMem = await clickTextSel(page, '.pslot button', '批准并执行')
        check(`W${width} C 在成员页点「批准并执行」`, clickMem)
        const receipt = await waitFn(
          page,
          () => ([...document.querySelectorAll('.pslot')].some((e) => (e.innerText || '').includes('已批准计划')) ? true : null),
          null,
          2000
        )
        check(`W${width} C 成员页 plan 回执「已批准计划」`, !!receipt)
        const acts = await page.evaluate(() => (window.__mockActions || []).map((a) => ({ k: a.value && a.value.k, key: a.value && a.value.key, d: a.value && a.value.d })))
        check(
          `W${width} C 成员页 plan 走 plan 动作帧（approve）`,
          acts.some((a) => a.k === 'plan' && a.key === 'plan_member_review' && a.d === 'approve'),
          JSON.stringify(acts)
        )
        check(`W${width} 成员页无 pageerror`, errors.length === 0, errors.join(' | '))
      } finally {
        await page.close().catch(() => {})
      }
    }

    /* ── 决策页签长 scope 溢出 ── */
    {
      const ovb = await runBoardOverflow(browser, width)
      check(
        `W${width} 决策页签（长 scope）无横向溢出`,
        !!(ovb && ovb.sw <= ovb.cw + 1 && ovb.docSW <= ovb.docCW + 1),
        JSON.stringify({ sw: ovb && ovb.sw, cw: ovb && ovb.cw, docSW: ovb && ovb.docSW, docCW: ovb && ovb.docCW })
      )
      check(
        `W${width} 决策页签反向：去掉折行后确会溢出（判据有效）`,
        !!(ovb && ovb.breakOverflow),
        JSON.stringify({ breakSW: ovb && ovb.breakSW, breakCW: ovb && ovb.breakCW })
      )
      check(`W${width} 看板无 pageerror`, !!(ovb && ovb.errors === 0), (ovb && ovb.errText) || '')
    }
  }
}

async function runBoardOverflow(browser, width) {
  const { page, errors } = await mkPage(browser, width)
  const fail = (stage) => ({ sw: 999999, cw: 0, docSW: 999999, docCW: 0, errors: errors.length, errText: `${stage} | ${errors.join(' | ')}` })
  try {
    await page.goto(BASE + '/?mock=1', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const home = await waitFn(page, () => (document.querySelector('.row__title') ? true : null), null, 10000)
    if (!home) return fail('home 未就绪')
    await page.evaluate(() => {
      const b = document.querySelector('header.tb .ib')
      if (b) b.click()
    })
    const nav = await waitFn(page, () => (document.querySelector('.nav') ? true : null), null, 6000)
    if (!nav) return fail('抽屉未开')
    await clickTextSel(page, '.nav', '看板')
    const board = await waitFn(page, () => (document.querySelector('.mx-card__main') ? true : null), null, 10000)
    if (!board) return fail('看板未就绪')

    let found = await page.evaluate(() => [...document.querySelectorAll('.mx-card__main')].some((e) => (e.innerText || '').includes('超长卡片标题')))
    if (!found) {
      await page.evaluate(() => {
        ;[...document.querySelectorAll('.mx-group__head')].forEach((h) => {
          if (h.getAttribute('aria-expanded') === 'false') h.click()
        })
      })
      await sleep(400)
      found = await page.evaluate(() => [...document.querySelectorAll('.mx-card__main')].some((e) => (e.innerText || '').includes('超长卡片标题')))
    }
    if (!found) return fail('未找到「超长卡片标题」卡')
    await page.evaluate(() => {
      const el = [...document.querySelectorAll('.mx-card__main')].find((e) => (e.innerText || '').includes('超长卡片标题'))
      if (el) el.click()
    })
    const tabs = await waitFn(page, () => (document.querySelector('.mx-tabs') ? true : null), null, 8000)
    if (!tabs) return fail('卡片详情未就绪')
    await clickTextSel(page, '[role="tab"]', '决策')
    const dec = await waitFn(page, () => (document.querySelector('.mx-dec__sline') ? true : null), null, 8000)
    if (!dec) return fail('决策页签未渲染')
    const ov = await overflow(page, '.mx-scroll')
    /* 反向自证：把范围胶囊强制回 nowrap（等价没有修复），量到溢出才算这条判据真的在量东西。 */
    await page.addStyleTag({ content: '.mx .mx-dec__scope{white-space:nowrap!important;max-width:none!important;overflow-wrap:normal!important}' })
    await sleep(150)
    const broken = await overflow(page, '.mx-scroll')
    return { ...ov, errors: errors.length, errText: errors.join(' | '), breakSW: broken.sw, breakCW: broken.cw, breakOverflow: broken.sw > broken.cw + 1 }
  } finally {
    await page.close().catch(() => {})
  }
}

async function runBreak(browser) {
  const width = 390
  const { page, errors } = await mkPage(browser, width)
  try {
    const okMain = await openMain(page)
    check('break 主对话打开（数据仍在）', okMain)
    const pill = await page.evaluate(() => {
      const p = [...document.querySelectorAll('.masks .mask__pill')].find((e) => (e.innerText || '').includes('在等你批准计划'))
      return p ? p.innerText || '' : null
    })
    check('break 主对话成员 plan 胶囊仍在（数据未丢）', !!pill, pill || '')

    /* 自证注入生效：chat.tsx 磁盘上的 memberId 过滤分支已被去掉（node 侧直接读文件核对）。 */
    const disk = fs.readFileSync(CHAT, 'utf8')
    check('break 注入已生效（chat.tsx 磁盘已去掉 memberId 过滤分支）', !CHAT_BREAK_RE.test(disk))

    const opened = await openMemberPage(page)
    check('break 进入成员会话页（审查）', opened)
    const present = await page.evaluate(() => [...document.querySelectorAll('.pslot')].some((e) => (e.innerText || '').includes('plan-member-143')))
    /* 反向目标：memberId 过滤去掉后，成员页应看不到这张 plan（红）。 */
    check('RED 成员页看不到成员 plan（memberId 层被去掉）', !present)
    check('break 无 pageerror', errors.length === 0, errors.join(' | '))

    const openedOk = results.find((r) => r.id.startsWith('break 进入成员会话页'))?.good
    const injOk = results.find((r) => r.id.startsWith('break 注入已生效'))?.good
    const redOk = results.find((r) => r.id.startsWith('RED'))?.good
    if (redOk && injOk && openedOk) {
      console.log('\n[qa] 反向通过：去掉 memberId 过滤后成员页确实看不到 plan')
      process.exitCode = 0
    } else {
      console.log('\n[qa] 反向失败：注入未生效或成员页仍能看到 plan')
      process.exitCode = 1
    }
  } finally {
    await page.close().catch(() => {})
  }
}

function cleanup() {
  try {
    if (fs.existsSync(CFG)) fs.unlinkSync(CFG)
  } catch {
    /* ignore */
  }
}

async function main() {
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  let browser = null
  let infraError = false
  if (BREAK) {
    /* 反向注入：把 chat.tsx 的 memberId 过滤分支临时从磁盘去掉（跑完在 finally 还原，原样写回）。 */
    origChat = fs.readFileSync(CHAT, 'utf8')
    const patched = origChat.replace(CHAT_BREAK_RE, '')
    if (patched === origChat) {
      console.error('[qa] 反向注入锚点未命中，chat.tsx 可能已改结构')
      process.exit(1)
    }
    fs.writeFileSync(CHAT, patched)
  }
  startServer()
  const up = await waitServer(45000)
  if (!up) {
    console.error('[qa] dev server 未就绪，日志尾部：\n' + serverLog.slice(-4000))
    stopServer()
    cleanup()
    restoreChat()
    process.exit(1)
  }
  try {
    browser = await launchQaBrowser(puppeteer, {
      label: 'check-143-mobile-plan',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu'],
      viewport: { width: 390, height: 844 }
    })
    if (BREAK) await runBreak(browser)
    else await runNormal(browser)
  } catch (e) {
    console.error('判据崩了：', e && e.stack ? e.stack : e)
    infraError = true
    process.exitCode = 1
  } finally {
    if (browser) await browser.close().catch(() => {})
    stopServer()
    restoreChat()
    cleanup()
  }
  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  if (!BREAK) process.exit(infraError ? 1 : fail > 0 ? 1 : 0)
  else process.exit(infraError ? 1 : process.exitCode || 0)
}

function restoreChat() {
  if (origChat != null) {
    try {
      fs.writeFileSync(CHAT, origChat)
    } catch {
      /* ignore */
    }
    origChat = null
  }
}

process.on('exit', () => {
  stopServer()
  restoreChat()
  cleanup()
})

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
