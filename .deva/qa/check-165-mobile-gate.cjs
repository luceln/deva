#!/usr/bin/env node
/**
 * #165 判据：手机端看板推进门的档位口径跟电脑端一致（真 `?mock=1` App，真无头 Chrome）。
 *
 * 报的现象：审查复核 #209/#210 时发现 `mobile-plus/features/board/BoardPage.tsx` 的
 * `evaluateGate` / `evaluateAdvance` 不传 `opts`，落回 shared 的「缺省 true」；而电脑端
 * `main/services/quality-guard.ts:54` 的 `gateOpts()` 是 `on = readGuardLevel() !== 'off'`，
 * 缺省档 `off` 给 `{ requireAcceptance: false, requireFailFirst: false }`。同一张卡在手机上被拦、
 * 在桌面不拦。现在手机端按电脑端下发的档位（`source.guardLevel`）算同一组开关
 * （`features/board/gate-opts.ts` 的 `gateOptsOf`），拿不到档位按 `off`（与 `readGuardLevel()` 同一条回落）。
 *
 * 夹具：`mock/data.ts` 的 `card_107`（方案确认列、决策已 confirmed、**没写验收标准**）——
 * 它只在 building 门这道「要 `acceptance`」上分档，不受其它门影响。mock 的档位取本机缓存
 * `deva.pref.mockGuardLevel`（不设 = 缺省 `off`）。
 *
 * 断言：
 *   O1 缺省（没设档位 → `off`）：点「推进到实现中」**不弹缺口框**，卡直接进「实现中」（旧口径会在这里被拦）
 *   O2 `standard`：同一张卡弹缺口框且文案含「验收标准为空」，卡仍在「方案确认」
 *   O3 `strict`：同 O2（「非 off」不能只认 `standard` 一个值）
 *   O4 非法值 `bogus`：按 `off`（与 `readGuardLevel()` 的回落同一条规则）→ 同 O1
 *   O5 `standard` 档弹框后点「带缺口强推」：卡被强推进「实现中」（原来的强推出口没被这轮改动弄坏）
 *
 * 反向注入（`--break=…`，各自要红到点名的断言，其余仍绿）：
 *   ignore-level  界面忽略下发档位（恒按 `standard` 算）→ O1 / O4 必红
 *   always-off    `gateOptsOf` 恒返回关 → O2 / O3 / O5 必红
 *
 * 用法：
 *   node .deva/qa/check-165-mobile-gate.cjs
 *   node .deva/qa/check-165-mobile-gate.cjs --break=ignore-level
 *   node .deva/qa/check-165-mobile-gate.cjs --break=always-off
 * 退出码：0 全通过（反向则「该红的都红了」才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const APP = path.join(REPO, 'apps', 'desktop')
const PORT = Number(process.env.QA165_PORT || 5237)
const BASE = `http://127.0.0.1:${PORT}`
const CFG = path.join(APP, '.qa165.tmp.config.ts')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

const H = require(path.join(QA, 'lib', 'updater-harness.cjs'))
const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
const { check, state } = H.createReporter()

const BREAKS = ['ignore-level', 'always-off']
const BREAK_WANT = {
  'ignore-level': ['O1', 'O4'],
  'always-off': ['O2', 'O3', 'O5']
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

/* 反向注入：在内存里改源码（不碰磁盘），锚点不在就抛错——防「锚点失效被读成注入成功」。 */
function qa165Break() {
  return {
    name: 'qa165-break',
    transform(code, id) {
      const brk = process.env.QA165_BREAK
      if (!brk) return null
      if (brk === 'ignore-level') {
        if (!/features[\\/]board[\\/]BoardPage\.tsx$/.test(id)) return null
        const re = /gateOptsOf\(source\.guardLevel\)/
        if (!re.test(code)) throw new Error('qa165 break ignore-level 锚点未命中：BoardPage 里找不到 gateOptsOf(source.guardLevel)')
        return { code: code.replace(re, "gateOptsOf('standard')"), map: null }
      }
      if (brk === 'always-off') {
        if (!/features[\\/]board[\\/]gate-opts\.ts$/.test(id)) return null
        /* 锚点用转译后的形状：vite 内置 esbuild 先把 TS 转成 JS（类型注解没了、引号换成双引号），
           这里只取不含引号的那一段，免得被引号风格变化弄断。 */
        const re = /\? GATE_OPTS_ON : GATE_OPTS_OFF/
        if (!re.test(code)) throw new Error('qa165 break always-off 锚点未命中：gate-opts.ts 的 gateOptsOf 返回式变了')
        return { code: code.replace(re, '? GATE_OPTS_OFF : GATE_OPTS_OFF'), map: null }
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
  plugins: [qa165Break(), react()],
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
    env: { ...process.env, QA165_BREAK: BREAK },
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

/** 点阶段条上的某一列（「方案确认」/「实现中」…）。 */
async function clickStage(page, label) {
  const ok = await clickTextSel(page, '.mx-stages__btn', label)
  await sleep(200)
  return ok
}

/**
 * 一档一幕：进 mock 看板 → 点「方案确认」→ 对 card_107 点「推进到实现中」→ 看有没有缺口框。
 * `force = true` 时再点框里的「带缺口强推」，验强推出口还能用。
 */
async function scenario(browser, { level, force = false }) {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const errors = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  try {
    /* 每个场景都把 mock 的档位缓存钉死 / 清掉（同一浏览器上下文共享 localStorage，不清会串味）。 */
    await page.evaluateOnNewDocument((lv) => {
      try {
        if (lv === null) localStorage.removeItem('deva.pref.mockGuardLevel')
        else localStorage.setItem('deva.pref.mockGuardLevel', lv)
      } catch {
        /* ignore */
      }
    }, level ?? null)
    await page.goto(BASE + '/?mock=1', { waitUntil: 'domcontentloaded', timeout: 20000 })
    if (!(await waitFn(page, () => (document.querySelector('.row__title') ? true : null), null, 12000))) {
      return { stage: 'home 未就绪', errors }
    }
    await page.evaluate(() => {
      const b = document.querySelector('header.tb .ib')
      if (b) b.click()
    })
    if (!(await waitFn(page, () => (document.querySelector('.nav') ? true : null), null, 6000))) {
      return { stage: '抽屉未开', errors }
    }
    await clickTextSel(page, '.nav', '看板')
    if (!(await waitFn(page, () => (document.querySelector('.mx-board') ? true : null), null, 12000))) {
      return { stage: '看板未就绪', errors }
    }
    await clickStage(page, '方案确认')
    const card = '[data-board-card="card_107"]'
    if (!(await waitFn(page, (s) => (document.querySelector(s) ? true : null), card, 8000))) {
      return { stage: '方案确认列里找不到 card_107', errors }
    }
    const clicked = await page.evaluate((s) => {
      const el = document.querySelector(`${s} .mx-card__act`)
      if (!el) return false
      el.click()
      return true
    }, card)
    if (!clicked) return { stage: '卡片上没有流转按钮', errors }

    /* 等结论落定：要么弹缺口框，要么卡从「方案确认」里消失（推进成功）。 */
    const settled = await waitFn(
      page,
      (s) => {
        const dlg = document.querySelector('dialog.dlg[open]')
        const still = document.querySelector(s)
        return dlg || !still ? 'settled' : null
      },
      card,
      6000
    )
    if (!settled) return { stage: '点击后既没弹框卡也没动', errors }

    const st = await page.evaluate(() => {
      const dlg = document.querySelector('dialog.dlg[open]')
      return {
        dialogText: dlg ? (dlg.querySelector('.dlg__k')?.innerText || '').trim() : null,
        inPlanned: !!document.querySelector('[data-board-card="card_107"]')
      }
    })
    let inBuilding = false
    if (st.dialogText === null) {
      /* 没弹框：卡应当已经挪进「实现中」。 */
      await clickStage(page, '实现中')
      inBuilding = !!(await waitFn(
        page,
        (s) => (document.querySelector(s) ? true : null),
        '[data-board-card="card_107"]',
        5000
      ))
    } else if (force) {
      const okBtn = await page.evaluate(() => {
        const b = [...document.querySelectorAll('dialog.dlg[open] .dlg__btns button')].find((x) =>
          (x.textContent || '').includes('带缺口强推')
        )
        if (!b) return false
        b.click()
        return true
      })
      if (okBtn) {
        await waitFn(page, () => (document.querySelector('dialog.dlg[open]') ? null : true), null, 5000)
        await sleep(200)
        await clickStage(page, '实现中')
        inBuilding = !!(await waitFn(
          page,
          (s) => (document.querySelector(s) ? true : null),
          '[data-board-card="card_107"]',
          5000
        ))
      }
    }
    return { stage: null, errors, dialogText: st.dialogText, inPlanned: st.inPlanned, inBuilding }
  } finally {
    await page.close().catch(() => {})
  }
}

const BLOCKED_TEXT = '验收标准为空'

function noErrors(r) {
  return Array.isArray(r.errors) && r.errors.length === 0
}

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
    label: 'check-165-mobile-gate',
    executablePath: chrome,
    args: ['--no-sandbox', '--disable-gpu'],
    viewport: { width: 390, height: 844 }
  })
  try {
    /* O1 缺省（没设档位 → off）：不弹缺口框，卡直接进「实现中」 */
    const o1 = await scenario(browser, { level: null })
    check(
      'O1',
      'off 档（缺省，未设档位）：不弹缺口框，卡直接进「实现中」',
      !o1.stage && o1.dialogText === null && o1.inPlanned === false && o1.inBuilding === true && noErrors(o1),
      JSON.stringify({ stage: o1.stage, dialog: o1.dialogText, inPlanned: o1.inPlanned, inBuilding: o1.inBuilding, err: o1.errors.join(' | ') })
    )

    /* O2 standard：弹缺口框，卡仍在「方案确认」 */
    const o2 = await scenario(browser, { level: 'standard' })
    check(
      'O2',
      'standard 档：弹缺口框（含「验收标准为空」），卡仍在方案确认',
      !o2.stage &&
        typeof o2.dialogText === 'string' &&
        o2.dialogText.includes(BLOCKED_TEXT) &&
        o2.inPlanned === true &&
        noErrors(o2),
      JSON.stringify({ stage: o2.stage, dialog: (o2.dialogText || '').slice(0, 120), inPlanned: o2.inPlanned, err: o2.errors.join(' | ') })
    )

    /* O3 strict：同 standard（「非 off」不能只认一个值） */
    const o3 = await scenario(browser, { level: 'strict' })
    check(
      'O3',
      'strict 档：同样弹缺口框（非 off 两档都拦）',
      !o3.stage &&
        typeof o3.dialogText === 'string' &&
        o3.dialogText.includes(BLOCKED_TEXT) &&
        o3.inPlanned === true &&
        noErrors(o3),
      JSON.stringify({ stage: o3.stage, dialog: (o3.dialogText || '').slice(0, 120), inPlanned: o3.inPlanned, err: o3.errors.join(' | ') })
    )

    /* O4 非法值：按 off 回落 */
    const o4 = await scenario(browser, { level: 'bogus' })
    check(
      'O4',
      '非法档位值按 off 回落（与 readGuardLevel 同规则）：不弹框直接推进',
      !o4.stage && o4.dialogText === null && o4.inPlanned === false && o4.inBuilding === true && noErrors(o4),
      JSON.stringify({ stage: o4.stage, dialog: o4.dialogText, inPlanned: o4.inPlanned, inBuilding: o4.inBuilding, err: o4.errors.join(' | ') })
    )

    /* O5 standard 档 + 框里点「带缺口强推」 */
    const o5 = await scenario(browser, { level: 'standard', force: true })
    check(
      'O5',
      'standard 档缺口框里「带缺口强推」仍能把卡推进「实现中」',
      !o5.stage &&
        typeof o5.dialogText === 'string' &&
        o5.dialogText.includes(BLOCKED_TEXT) &&
        o5.inBuilding === true &&
        noErrors(o5),
      JSON.stringify({ stage: o5.stage, dialog: (o5.dialogText || '').slice(0, 120), inBuilding: o5.inBuilding, err: o5.errors.join(' | ') })
    )
  } finally {
    await browser.close().catch(() => {})
    stopServer()
    cleanup()
  }
  if (BREAK) {
    /* H.finish 只看「该红的红了」，不看「不该红的有没有跟着红」：注入把页面弄崩（白屏 / 模块 500）
       时全部断言都红，它照样判「反向通过」。这里补一条：不在 BREAK_WANT 里的断言必须保持绿。 */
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
