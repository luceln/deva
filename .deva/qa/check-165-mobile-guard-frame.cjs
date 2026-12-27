#!/usr/bin/env node
/**
 * #165 尾巴（手机端消费侧）：`plus-real.ts` 收电脑端下发的质量护栏档位（`plus_guard` / `plus_guard_delta`），
 * 看板推进门按它算 `GateOpts`（`off` → 两道开关关，非 `off` → 开），与桌面端 `gateOpts()` 同口径。
 *
 * 走真帧路径（`plus-harness.html`：App 挂在只发帧的假 Link 上，`plus` 走 `RealPlusClient`），
 * 不是 `?mock=1`（mock 路径由 `check-165-mobile-gate.cjs` 守）。看板数据从 mock 的 `BOARD` 原样喂进
 * `plus_board` / `plus_board_chunk`，夹具卡是 `card_107`（方案确认、决策已 confirmed、没写验收标准）：
 * 它只在 building 门的「要 acceptance」上分档。
 *
 * 断言（都是「点推进到实现中」之后的判定）：
 *   G1 caps 含 `guard` 但还没收到快照 → 按 `off`：不弹缺口框，发出 `plus_act set-column`（旧口径会在这里拦人）
 *   G2 caps 含 `guard` 且未加载 → 手机端主动发 `plus_guard` 请求帧要快照
 *   G3 `plus_guard {rev:1, level:'standard'}` → 弹缺口框（含「验收标准为空」），不发 `plus_act`
 *   G4 随后 `plus_guard_delta {rev:2, level:'off'}` → 再点推进不弹框、发出 `plus_act`
 *   G5a 再 `plus_guard_delta {rev:3, level:'standard'}` → 又拦（增量能来回切）
 *   G5b 迟到的旧帧 `plus_guard_delta {rev:2, level:'off'}` → 丢弃（仍拦，rev 只认更大的）
 *   G6 caps 不含 `guard`（老电脑端）→ 不发 `plus_guard` 请求，按 `off` 不拦、发出 `plus_act`
 *   G7 快照 `level` 非法（`bogus`）→ 整帧忽略，仍按 `off` 不拦、发出 `plus_act`
 *
 * 反向注入（`--break=…`，各自要红到点名的断言，其余保持绿）：
 *   ignore-guard-caps  caps 里不认 `guard`（恒 false）→ G3 / G5a / G5b 必红
 *   no-delta           `onGuardDelta` 直接 return（只认快照不认增量）→ G4 必红
 *   no-rev-check       去掉 rev 比较（旧帧也应用）→ G5b 必红
 *
 * 用法：
 *   node .deva/qa/check-165-mobile-guard-frame.cjs
 *   node .deva/qa/check-165-mobile-guard-frame.cjs --break=ignore-guard-caps
 *   node .deva/qa/check-165-mobile-guard-frame.cjs --break=no-delta
 *   node .deva/qa/check-165-mobile-guard-frame.cjs --break=no-rev-check
 * 退出码：0 全通过（反向则「该红的都红了、其余没误伤」才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const APP = path.join(REPO, 'apps', 'desktop')
const PORT = Number(process.env.QA165F_PORT || 5238)
const BASE = `http://127.0.0.1:${PORT}`
const CFG = path.join(APP, '.qa165f.tmp.config.ts')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const H = require(path.join(QA, 'lib', 'updater-harness.cjs'))
const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
const { check, state } = H.createReporter()

const BREAKS = ['ignore-guard-caps', 'no-delta', 'no-rev-check']
const BREAK_WANT = {
  'ignore-guard-caps': ['G2', 'G3', 'G5a', 'G5b'],
  'no-delta': ['G4'],
  'no-rev-check': ['G5b']
}
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 临时 vite 配置（同 vite.mobile-plus.config.ts，只换端口 + 反向注入插件） ──────── */
function writeConfig() {
  fs.writeFileSync(
    CFG,
    String.raw`import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/* 反向注入：在内存里改源码（不碰磁盘），锚点不在就抛错——防「锚点失效被读成注入成功」。
   vite 内置 esbuild 先把 TS 转成 JS（类型注解没了、引号变双引号），锚点按转译后的形状写。 */
function qa165fBreak() {
  return {
    name: 'qa165f-break',
    transform(code, id) {
      const brk = process.env.QA165F_BREAK
      if (!brk) return null
      if (!/plus-real\.ts$/.test(id)) return null
      if (brk === 'ignore-guard-caps') {
        const re = /const guard = f\.features\.includes\("guard"\)/
        if (!re.test(code)) throw new Error('qa165f break ignore-guard-caps 锚点未命中：plus-real 的 guard 能力判定变了')
        return { code: code.replace(re, 'const guard = false'), map: null }
      }
      if (brk === 'no-delta') {
        const re = /onGuardDelta\(f\) \{\n/
        if (!re.test(code)) throw new Error('qa165f break no-delta 锚点未命中：找不到 onGuardDelta')
        return { code: code.replace(re, '$&    return\n'), map: null }
      }
      if (brk === 'no-rev-check') {
        /* 只改 onGuardDelta 里的 rev 判定：快照的 rev 规则不动，免得连 G3 都红。 */
        const re = /(onGuardDelta\(f\) \{[\s\S]*?)if \(!Number\.isInteger\(f\.rev\) \|\| f\.rev <= this\.guardRev\) return/
        if (!re.test(code)) throw new Error('qa165f break no-rev-check 锚点未命中：onGuardDelta 的 rev 判定变了')
        return { code: code.replace(re, '$1'), map: null }
      }
      return null
    }
  }
}

export default defineConfig({
  root: resolve(__dirname, 'src/mobile-plus'),
  base: './',
  publicDir: resolve(__dirname, 'src/mobile/public'),
  resolve: { alias: { '@renderer': resolve(__dirname, 'src/renderer/src') } },
  plugins: [qa165fBreak(), react()],
  server: { host: '127.0.0.1', port: ${PORT}, strictPort: true }
})
`
  )
}

/* ── 起 / 停 dev server ───────────────────────────────────────────────────── */
let server = null
let serverLog = ''
function startServer() {
  writeConfig()
  const viteBin = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js')
  server = spawn(process.execPath, [viteBin, '--config', CFG], {
    cwd: APP,
    env: { ...process.env, QA165F_BREAK: BREAK },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  server.stdout.on('data', (d) => (serverLog += d.toString()))
  server.stderr.on('data', (d) => (serverLog += d.toString()))
  console.log(`[qa] dev server pid=${server.pid} port=${PORT}${BREAK ? ` break=${BREAK}` : ''}`)
}

function stopServer() {
  const pid = server && server.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    else process.kill(pid, 'SIGTERM')
  } catch {
    /* ignore */
  }
  console.log(`[qa] dev server pid=${pid} stopped`)
  server = null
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
    if ((await httpGet(BASE + '/')) === 200) return true
    await sleep(300)
  }
  return false
}

/* ── 本机 Chrome（同其它手机端判据） ─────────────────────────────────────── */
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
async function waitFn(page, fn, arg, timeout = 8000, interval = 80) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await page.evaluate(fn, arg).catch(() => null)
    if (v) return v
    await sleep(interval)
  }
  return null
}

const clickTextSel = (page, sel, text) =>
  page.evaluate(
    (s, t) => {
      const el = [...document.querySelectorAll(s)].find((e) => (e.textContent || '').includes(t))
      if (!el) return false
      el.click()
      return true
    },
    sel,
    text
  )

const emit = (page, f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
const sentFrames = (page) => page.evaluate(() => (window.__plusHarness ? window.__plusHarness.sent.slice() : []))

const CARD = 'card_107'
const BLOCKED_TEXT = '验收标准为空'

/** 开一个 harness 页：发 caps → 发看板快照（mock 的 BOARD 原样）→ 进看板点「方案确认」。 */
async function openBoard(browser, { capsGuard }) {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const errors = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  await page.goto(BASE + '/plus-harness.html', { waitUntil: 'domcontentloaded', timeout: 20000 })
  /* 等首页真的连上（会话列表出现）：`HarnessLink.start()` 的 `ok` 帧在 10ms 后才发，
     在此之前 `window.__plusHarness.emit` 会把帧丢掉（`events` 还是 null）。 */
  if (
    !(await waitFn(
      page,
      () => (document.querySelector('.page header.tb') && document.body.innerText.includes('测试对话') ? true : null),
      null,
      15000
    ))
  ) {
    return { page, errors, stage: 'harness 首页未就绪' }
  }
  await emit(page, {
    t: 'plus_caps',
    v: 1,
    features: capsGuard ? ['board', 'board-write', 'guard'] : ['board', 'board-write']
  })
  const boardOk = await page.evaluate(async () => {
    try {
      const m = await import('/mock/data.ts')
      const b = m.BOARD
      window.__plusHarness.emit({
        t: 'plus_board',
        rev: 1,
        projects: b.projects,
        total: b.cards.length,
        chunks: 1,
        testGate: b.testGate
      })
      window.__plusHarness.emit({ t: 'plus_board_chunk', rev: 1, i: 0, cards: b.cards })
      return b.cards.length
    } catch (e) {
      return String((e && e.message) || e)
    }
  })
  if (typeof boardOk !== 'number') return { page, errors, stage: '看板快照喂不进去：' + boardOk }
  await sleep(400)
  /* 抽屉 → 看板 → 「方案确认」列 → 夹具卡在列里 */
  await page.evaluate(() => {
    const b = document.querySelector('.page header.tb button.ib')
    if (b) b.click()
  })
  if (!(await waitFn(page, () => (document.querySelector('.nav') ? true : null), null, 5000))) {
    return { page, errors, stage: '抽屉未开' }
  }
  await clickTextSel(page, '.nav', '看板')
  if (!(await waitFn(page, () => (document.querySelector('.mx-board') ? true : null), null, 10000))) {
    const diag = await page.evaluate(() => ({
      navs: [...document.querySelectorAll('.nav')].map((e) => (e.textContent || '').trim().slice(0, 20)),
      sent: (window.__plusHarness ? window.__plusHarness.sent : []).map((f) => f.t),
      body: document.body.innerText.slice(0, 200)
    }))
    return { page, errors, stage: '看板未就绪 ' + JSON.stringify(diag) }
  }
  await clickTextSel(page, '.mx-stages__btn', '方案确认')
  await sleep(200)
  if (
    !(await waitFn(
      page,
      (id) => (document.querySelector(`[data-board-card="${id}"] .mx-card__act`) ? true : null),
      CARD,
      6000
    ))
  ) {
    return { page, errors, stage: '「方案确认」列里找不到夹具卡（或卡上没有流转按钮）' }
  }
  return { page, errors, stage: null }
}

/** 点夹具卡的「推进到实现中」，等「弹缺口框」或「发出 plus_act」先到的那个。 */
async function clickAdvance(page) {
  const before = (await sentFrames(page)).length
  const clicked = await page.evaluate((id) => {
    const el = document.querySelector(`[data-board-card="${id}"] .mx-card__act`)
    if (!el) return false
    el.click()
    return true
  }, CARD)
  if (!clicked) return { clicked: false, kind: 'no-button' }
  const res = await waitFn(
    page,
    (n) => {
      const dlg = document.querySelector('dialog.dlg[open]')
      if (dlg) return { kind: 'dialog', text: (dlg.querySelector('.dlg__k')?.innerText || '').trim() }
      const s = window.__plusHarness ? window.__plusHarness.sent : []
      const acts = s.slice(n).filter((f) => f.t === 'plus_act')
      if (acts.length > 0) return { kind: 'act', acts }
      return null
    },
    before,
    4000
  )
  return { clicked: true, ...(res || { kind: 'none' }) }
}

async function dismissDialog(page) {
  await page.evaluate(() => {
    const b = document.querySelector('dialog.dlg[open] .dlg__btns button')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.dlg[open]') ? null : true), null, 3000)
}

const isBlocked = (r) => r.kind === 'dialog' && typeof r.text === 'string' && r.text.includes(BLOCKED_TEXT)
const isAct = (r) => r.kind === 'act' && Array.isArray(r.acts) && r.acts.length > 0

async function main() {
  startServer()
  if (!(await waitServer(45000))) {
    console.error('[qa] dev server 未就绪，日志尾部：\n' + serverLog.slice(-4000))
    stopServer()
    process.exit(1)
  }
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const browser = await launchQaBrowser(puppeteer, {
    label: 'check-165-mobile-guard-frame',
    executablePath: chrome,
    args: ['--no-sandbox', '--disable-gpu'],
    viewport: { width: 390, height: 844 }
  })
  try {
    /* ── P1：caps 含 guard、还没收到快照 → 按 off；并且主动发了 plus_guard 请求 ── */
    {
      const { page, errors, stage } = await openBoard(browser, { capsGuard: true })
      try {
        const frames = await sentFrames(page)
        const asked = frames.some((f) => f.t === 'plus_guard')
        check('G2', 'caps 含 guard 且未加载 → 主动发 plus_guard 请求帧', !stage && asked, JSON.stringify({ stage, asked }))
        const r = stage ? { kind: 'no-page' } : await clickAdvance(page)
        check(
          'G1',
          'caps 含 guard 但没收到快照：按 off，不弹缺口框、发出 plus_act',
          !stage && isAct(r) && errors.length === 0,
          JSON.stringify({ stage, kind: r.kind, acts: r.acts ? r.acts.length : 0, err: errors.join(' | ') })
        )
      } finally {
        await page.close().catch(() => {})
      }
    }

    /* ── P2：快照 standard → 拦；delta off → 放；delta standard → 拦；旧 rev 的 off → 仍拦 ── */
    {
      const { page, errors, stage } = await openBoard(browser, { capsGuard: true })
      try {
        await emit(page, { t: 'plus_guard', rev: 1, level: 'standard' })
        await sleep(200)
        const g3 = stage ? { kind: 'no-page' } : await clickAdvance(page)
        check(
          'G3',
          'plus_guard level=standard：弹缺口框（含「验收标准为空」）、不发 plus_act',
          !stage && isBlocked(g3),
          JSON.stringify({ stage, kind: g3.kind, text: (g3.text || '').slice(0, 60) })
        )
        if (g3.kind === 'dialog') await dismissDialog(page)

        await emit(page, { t: 'plus_guard_delta', rev: 2, level: 'off' })
        /* 等 >500ms：`requestAdvance` 对同一张卡有 500ms 去抖（`lastAdvance`），刚推进过的卡立刻再点会被吞掉。 */
        await sleep(700)
        const g4 = stage ? { kind: 'no-page' } : await clickAdvance(page)
        check(
          'G4',
          'plus_guard_delta level=off：不弹框、发出 plus_act',
          !stage && isAct(g4),
          JSON.stringify({ stage, kind: g4.kind, acts: g4.acts ? g4.acts.length : 0 })
        )
        if (g4.kind === 'dialog') await dismissDialog(page)

        await emit(page, { t: 'plus_guard_delta', rev: 3, level: 'standard' })
        await sleep(700)
        const g5a = stage ? { kind: 'no-page' } : await clickAdvance(page)
        check(
          'G5a',
          'plus_guard_delta level=standard：又拦（增量能来回切）',
          !stage && isBlocked(g5a),
          JSON.stringify({ stage, kind: g5a.kind, text: (g5a.text || '').slice(0, 60) })
        )
        if (g5a.kind === 'dialog') await dismissDialog(page)

        await emit(page, { t: 'plus_guard_delta', rev: 2, level: 'off' })
        await sleep(200)
        const g5b = stage ? { kind: 'no-page' } : await clickAdvance(page)
        check(
          'G5b',
          '旧 rev 的 delta（rev 2 < 手上 3）被丢弃：仍拦',
          !stage && isBlocked(g5b),
          JSON.stringify({ stage, kind: g5b.kind, text: (g5b.text || '').slice(0, 60) })
        )
        check('G5c', 'P2 全程无页面报错', errors.length === 0, errors.join(' | '))
      } finally {
        await page.close().catch(() => {})
      }
    }

    /* ── P3：caps 不含 guard（老电脑端）→ 不发请求，按 off 不拦 ── */
    {
      const { page, errors, stage } = await openBoard(browser, { capsGuard: false })
      try {
        const asked = (await sentFrames(page)).some((f) => f.t === 'plus_guard')
        const r = stage ? { kind: 'no-page' } : await clickAdvance(page)
        check(
          'G6',
          'caps 不含 guard（老电脑端）：不发 plus_guard 请求，按 off 不拦、发出 plus_act',
          !stage && !asked && isAct(r) && errors.length === 0,
          JSON.stringify({ stage, asked, kind: r.kind, err: errors.join(' | ') })
        )
      } finally {
        await page.close().catch(() => {})
      }
    }

    /* ── P4：快照 level 非法 → 整帧忽略，仍按 off 不拦 ── */
    {
      const { page, errors, stage } = await openBoard(browser, { capsGuard: true })
      try {
        await emit(page, { t: 'plus_guard', rev: 1, level: 'bogus' })
        await sleep(200)
        const r = stage ? { kind: 'no-page' } : await clickAdvance(page)
        check(
          'G7',
          'plus_guard level 非法（bogus）：整帧忽略，仍按 off 不拦、发出 plus_act',
          !stage && isAct(r) && errors.length === 0,
          JSON.stringify({ stage, kind: r.kind, err: errors.join(' | ') })
        )
      } finally {
        await page.close().catch(() => {})
      }
    }
  } finally {
    await browser.close().catch(() => {})
    stopServer()
    cleanup()
  }
  if (BREAK) {
    /* H.finish 只看「该红的红了」：注入把页面弄崩时全红也算通过。这里补一条：其余断言必须保持绿。 */
    const want = new Set(BREAK_WANT[BREAK])
    const collateral = state.results.filter((r) => !r.good && !want.has(r.id))
    if (collateral.length > 0) {
      console.log(`\n  反向误伤：${collateral.map((r) => r.id).join(', ')} 不该红（注入可能把页面弄崩或判据不稳）`)
      console.log('--- server log tail ---\n' + serverLog.slice(-2000))
      process.exit(1)
    }
  }
  H.finish({ state, BREAK, BREAK_WANT })
}

function cleanup() {
  try {
    if (fs.existsSync(CFG)) fs.unlinkSync(CFG)
  } catch {
    /* ignore */
  }
}

process.on('exit', () => {
  stopServer()
  cleanup()
})

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  stopServer()
  cleanup()
  process.exitCode = 1
})
