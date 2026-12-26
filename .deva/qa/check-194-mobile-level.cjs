#!/usr/bin/env node
/**
 * #194 手机端判据：改「消息显示档位」是乐观更新（点了立刻换字，回执再收口）。
 *
 * 用户报的现象：手机上调显示档位，要卡三四秒档位文字才换。主进程侧已把「按新档位重发历史」挪出回执
 * 调用栈（`adapter.ts` 的 `scheduleDisplaySync`，见 check-194-display-act-reply.cjs）；本判据守手机端这一半：
 * `mobile-plus/plus-bridge.tsx` 的 `onLevel` 点了就换本地档位，不再等 `plus_display_act_result`。
 *
 * 判据口径（真无头 Chrome + `plus-harness.html` 的真帧路径，`plus_display_act` 由脚本自己回执）：
 *   L1 点「全部消息」：**回执还没发**，设置页那一行已经显示「全部消息」，本机缓存已是 all，且发出了
 *      `plus_display_act {op:'set', level:'all'}`（乐观切档真的落地，不是没发帧的自嗨）
 *   L2 回执成功（ok + level=all）：仍是「全部消息」，缓存 all；随后电脑端推 `plus_display_delta` 同值也不跳
 *   L3 回执失败（ok:false + message）：滚回电脑端已确认的档位（「全部消息」），缓存跟着回滚，并 toast 出原因
 *   L4 连点两次不同档位（noThink → brief），**旧回执（ok, level=noThink）迟到**：不许把刚点的 brief 盖掉；
 *      最新那次回执（ok, level=brief）到后才收口，最终是 brief
 *   L5 连点两次同一档位（已经是 all 再点 all）：不再发第二帧 `plus_display_act`
 *   L6 没有电脑端可写（未声明 display 能力）时仍是点了就生效（本地回落路径没坏）
 *
 * 反向注入（`--break=…`，都要让指定的那条断言变红）：
 *   wait-reply       把 `onLevel` 里的乐观 setLevel/saveLevel 去掉（只剩等回执才改）→ L1 必须变红
 *   no-stale-guard   去掉 serverLevel 效应的 `levelTarget` 闸门 → L4「旧回执迟到不盖掉新档」必须变红
 *
 * 用法：
 *   node .deva/qa/check-194-mobile-level.cjs
 *   node .deva/qa/check-194-mobile-level.cjs --break=wait-reply
 *   node .deva/qa/check-194-mobile-level.cjs --break=no-stale-guard
 * 退出码：0 全通过（反向则「确实变红」才算通过）；1 有失败 / 反向没变色 / 基础设施出错。
 */
'use strict'
const fs = require('fs')
const http = require('http')
const path = require('path')
const { spawn } = require('child_process')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const APP = path.join(REPO, 'apps', 'desktop')
const PORT = Number(process.env.QA194_PORT || 5234)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CFG = path.join(APP, '.qa194.tmp.config.ts')
const BRIDGE = path.join(APP, 'src', 'mobile-plus', 'plus-bridge.tsx')

const BREAKS = ['wait-reply', 'no-stale-guard']
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 断言计数 ─────────────────────────────────────────────────────────────── */
let pass = 0
let fail = 0
const results = []
function check(label, cond, detail) {
  const good = !!cond
  results.push({ id: label, good })
  if (good) {
    pass++
    console.log(`  PASS ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fail++
    console.log(`  FAIL ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}

/* ── 临时 vite 配置（同 vite.mobile-plus.config.ts，只换端口） ──────────────── */
function writeConfig() {
  fs.writeFileSync(
    CFG,
    String.raw`import { resolve } from 'path'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: resolve(__dirname, 'src/mobile-plus'),
  base: './',
  publicDir: resolve(__dirname, 'src/mobile/public'),
  resolve: { alias: { '@renderer': resolve(__dirname, 'src/renderer/src') } },
  plugins: [react()],
  server: { host: '127.0.0.1', port: ${PORT}, strictPort: true }
})
`
  )
}

let server = null
function startServer() {
  writeConfig()
  const viteBin = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js')
  server = spawn(process.execPath, [viteBin, '--config', CFG], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  server.stdout.on('data', () => {})
  server.stderr.on('data', () => {})
  console.log(`[qa] dev server pid=${server.pid} port=${PORT}${BREAK ? ` break=${BREAK}` : ''}`)
}
function stopServer() {
  const pid = server && server.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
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
    req.setTimeout(2000, () => {
      req.destroy()
      resolve(0)
    })
  })
}
async function waitServer(timeout) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if ((await httpGet(BASE + '/plus-harness.html')) === 200) return true
    await sleep(300)
  }
  return false
}

/* ── 反向注入：改源码 → 跑 → 还原 ─────────────────────────────────────────── */
let orig = []
/**
 * 锚点按 LF 归一后的文本匹配，写回时还原原文件的换行（`core.autocrlf=true` 时工作区是 CRLF，
 * 多行锚点只写 `\n` 会永远命中不了）；`orig` 存原始字节，还原时原样写回。
 */
function patchFile(file, re, to) {
  const cur = fs.readFileSync(file, 'utf8')
  const crlf = cur.includes('\r\n')
  const lf = crlf ? cur.replace(/\r\n/g, '\n') : cur
  if (!re.test(lf)) throw new Error(`反向注入锚点未命中：${path.basename(file)} 无 ${re}`)
  if (!orig.some((o) => o.file === file)) orig.push({ file, text: cur })
  re.lastIndex = 0
  const next = lf.replace(re, to)
  fs.writeFileSync(file, crlf ? next.replace(/\n/g, '\r\n') : next)
}
function patchDisk() {
  // 去掉乐观切档的两行（setLevel / saveLevel），退回「等回执才换字」的旧行为。
  if (BREAK === 'wait-reply') patchFile(BRIDGE, /    setLevel\(next\)\n    saveLevel\(next\)\n    void display\.act\.set\(next\)/, '    void display.act.set(next)')
  // 去掉 serverLevel 效应的闸门（`levelTarget`）：旧回执带来的服务端档位直接盖掉正在等回执的新档。
  else if (BREAK === 'no-stale-guard')
    patchFile(BRIDGE, /if \(levelTarget\.current !== null && serverLevel !== levelTarget\.current\) return/, 'void 0')
}
function restoreDisk() {
  for (const o of orig) {
    try {
      fs.writeFileSync(o.file, o.text)
    } catch {
      /* ignore */
    }
  }
  orig = []
}

/* ── 页面工具 ─────────────────────────────────────────────────────────────── */
async function waitFn(page, fn, arg, timeout = 8000, interval = 60) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await page.evaluate(fn, arg).catch(() => null)
    if (v) return v
    await sleep(interval)
  }
  return null
}
const emit = (page, f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
const sent = (page) => page.evaluate(() => (window.__plusHarness ? window.__plusHarness.sent.slice() : []))
const acts = async (page) => (await sent(page)).filter((f) => f.t === 'plus_display_act')

/** 设置页「显示档位」那一行现在显示的文字 + 本机缓存值。 */
const rowState = (page) =>
  page.evaluate(() => {
    const row = document.querySelector('.scroll.set button.cell[aria-haspopup="dialog"]')
    const text = row ? (row.querySelector('.cell__v')?.textContent || '').trim() : null
    return { text, pref: localStorage.getItem('deva.pref.displayLevel'), sheet: !!document.querySelector('.sheet__list') }
  })

/** 打开设置页 → 点开档位弹层（已经开着就什么都不做）。 */
async function openLevelSheet(page) {
  const st = await rowState(page)
  if (st.sheet) return
  await page.evaluate(() => {
    const row = document.querySelector('.scroll.set button.cell[aria-haspopup="dialog"]')
    if (row) row.click()
  })
  await waitFn(page, () => (document.querySelector('.sheet__list') ? true : null), null, 3000)
}

/** 在弹层里点某一档（按文案）。 */
async function pickLevel(page, label) {
  await openLevelSheet(page)
  const ok = await page.evaluate((lb) => {
    const btns = [...document.querySelectorAll('.sheet__list .mrow')]
    const b = btns.find((x) => (x.textContent || '').trim() === lb)
    if (!b) return false
    b.click()
    return true
  }, label)
  await sleep(60)
  return ok
}

const LABEL = { brief: '精简', noTools: '不显示工具调用', noThink: '不展示思考', all: '全部消息' }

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

/** 打开 harness → ok → plus_caps（含 display）→ plus_display 快照（level=brief）→ 进设置页。 */
async function openSettings(browser, withDisplay) {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await page.evaluateOnNewDocument(() => {
    try {
      localStorage.clear()
    } catch {
      /* ignore */
    }
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  await page.goto(BASE + '/plus-harness.html', { waitUntil: 'domcontentloaded', timeout: 20000 })
  await waitFn(page, () => (document.querySelector('.page header.tb h1') ? true : null), null, 15000)
  // 抽屉 → 设置
  await page.evaluate(() => {
    const b = document.querySelector('.page header.tb button.ib')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('.drawer__foot .nav') ? true : null), null, 3000)
  await page.evaluate(() => {
    const b = document.querySelector('.drawer__foot .nav')
    if (b) b.click()
  })
  const onSettings = await waitFn(page, () => (document.querySelector('.scroll.set') ? true : null), null, 3000)
  if (withDisplay) {
    await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'display', 'chat'] })
    await emit(page, { t: 'plus_display', rev: 1, level: 'brief' })
    await sleep(200)
  }
  return { page, errors, onSettings }
}

/* ── 主体 ─────────────────────────────────────────────────────────────────── */
async function run(browser) {
  const { page, errors, onSettings } = await openSettings(browser, true)
  try {
    check('L0 进到设置页', !!onSettings)
    const st0 = await rowState(page)
    check('L0 起点：档位行显示「精简」、缓存 brief', st0.text === LABEL.brief && st0.pref === 'brief', JSON.stringify(st0))

    /* L1：点了立刻变字（回执还没发） */
    const picked = await pickLevel(page, LABEL.all)
    const st1 = await rowState(page)
    const acts1 = await acts(page)
    check('L1 点「全部消息」的弹层项存在并点上', picked)
    check('L1 回执还没发就已经换字（乐观切档）', st1.text === LABEL.all, JSON.stringify(st1))
    check('L1 本机缓存同步成 all', st1.pref === 'all', JSON.stringify(st1.pref))
    const act1 = acts1[acts1.length - 1]
    check(
      'L1 确实发出了 plus_display_act {op:set, level:all}',
      !!act1 && act1.act && act1.act.op === 'set' && act1.act.level === 'all',
      JSON.stringify(act1 && act1.act)
    )

    /* L2：回执成功收口 */
    await emit(page, { t: 'plus_display_act_result', rid: act1.rid, result: { ok: true, level: 'all' } })
    await sleep(200)
    const st2 = await rowState(page)
    check('L2 成功回执后仍是「全部消息」、缓存 all', st2.text === LABEL.all && st2.pref === 'all', JSON.stringify(st2))
    await emit(page, { t: 'plus_display_delta', rev: 2, level: 'all' })
    await sleep(150)
    const st2b = await rowState(page)
    check('L2 随后推同值 plus_display_delta 不跳档', st2b.text === LABEL.all, JSON.stringify(st2b))

    /* L3：回执失败 → 回滚 + toast 说原因 */
    const picked3 = await pickLevel(page, LABEL.noTools)
    const st3a = await rowState(page)
    check('L3 点「不显示工具调用」后立刻换字', picked3 && st3a.text === LABEL.noTools, JSON.stringify(st3a))
    const act3 = (await acts(page)).slice(-1)[0]
    await emit(page, {
      t: 'plus_display_act_result',
      rid: act3.rid,
      result: { ok: false, error: 'write-failed', message: '电脑上写配置失败，请重试' }
    })
    await sleep(200)
    const st3b = await page.evaluate(() => {
      const row = document.querySelector('.scroll.set button.cell[aria-haspopup="dialog"]')
      return {
        text: row ? (row.querySelector('.cell__v')?.textContent || '').trim() : null,
        pref: localStorage.getItem('deva.pref.displayLevel'),
        toasts: [...document.querySelectorAll('.toasts .toast')].map((x) => (x.textContent || '').trim())
      }
    })
    check('L3 失败回滚到电脑端已确认的档位（「全部消息」）', st3b.text === LABEL.all && st3b.pref === 'all', JSON.stringify(st3b))
    check('L3 失败把原因 toast 出来（不静默）', st3b.toasts.some((x) => x.includes('写配置失败')), JSON.stringify(st3b.toasts))

    /* L4：连点两次不同档位，旧回执迟到不许盖掉新档 */
    await pickLevel(page, LABEL.noThink)
    const stA = await rowState(page)
    check('L4 第一次点「不展示思考」立刻换字', stA.text === LABEL.noThink, JSON.stringify(stA))
    const ridA = (await acts(page)).slice(-1)[0].rid
    await pickLevel(page, LABEL.brief)
    const stB = await rowState(page)
    check('L4 紧接着点「精简」立刻换字', stB.text === LABEL.brief, JSON.stringify(stB))
    const ridB = (await acts(page)).slice(-1)[0].rid
    check('L4 两次点击各发了一帧（rid 不同）', ridA !== ridB, `${ridA} / ${ridB}`)
    await emit(page, { t: 'plus_display_act_result', rid: ridA, result: { ok: true, level: 'noThink' } })
    await sleep(200)
    const st4a = await rowState(page)
    check('L4 旧回执（noThink）迟到：不把刚点的 brief 盖掉', st4a.text === LABEL.brief && st4a.pref === 'brief', JSON.stringify(st4a))
    await emit(page, { t: 'plus_display_act_result', rid: ridB, result: { ok: true, level: 'brief' } })
    await sleep(200)
    const st4b = await rowState(page)
    check('L4 最新回执（brief）收口后仍是 brief', st4b.text === LABEL.brief && st4b.pref === 'brief', JSON.stringify(st4b))

    /* L5：连点两次同一档位 → 不再发第二帧 */
    await pickLevel(page, LABEL.all)
    await emit(page, { t: 'plus_display_act_result', rid: (await acts(page)).slice(-1)[0].rid, result: { ok: true, level: 'all' } })
    await sleep(200)
    const beforeSame = (await acts(page)).length
    await pickLevel(page, LABEL.all)
    await sleep(200)
    const afterSame = (await acts(page)).length
    const st5 = await rowState(page)
    check('L5 已经是 all 再点 all：不发第二帧、文字仍是「全部消息」', afterSame === beforeSame && st5.text === LABEL.all, `acts=${beforeSame}→${afterSame} text=${st5.text}`)

    // 顺带确认失败回滚不会把「已确认档位」记成乐观值：先切到 noTools 成功，再切 all 失败 → 回到 noTools
    await pickLevel(page, LABEL.noTools)
    await emit(page, { t: 'plus_display_act_result', rid: (await acts(page)).slice(-1)[0].rid, result: { ok: true, level: 'noTools' } })
    await sleep(200)
    await pickLevel(page, LABEL.all)
    const ridFail2 = (await acts(page)).slice(-1)[0].rid
    await emit(page, { t: 'plus_display_act_result', rid: ridFail2, result: { ok: false, error: 'busy' } })
    await sleep(200)
    const st7 = await rowState(page)
    check('L7 已确认档位是 noTools 时切 all 失败 → 回滚到 noTools（不是更早的档位）', st7.text === LABEL.noTools && st7.pref === 'noTools', JSON.stringify(st7))

    check('L 无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── L6：未声明 display 能力 → 本地就地生效 ────────────────────────────────── */
async function runLocal(browser) {
  const { page, errors } = await openSettings(browser, false)
  try {
    const st0 = await rowState(page)
    check('L6 没有 display 能力时也显示档位行（本地回落）', !!st0.text, JSON.stringify(st0))
    const picked = await pickLevel(page, LABEL.noThink)
    const st1 = await rowState(page)
    check('L6 点了就地生效（不依赖电脑端）', picked && st1.text === LABEL.noThink && st1.pref === 'noThink', JSON.stringify(st1))
    check('L6 没有 display 能力时不发 plus_display_act', (await acts(page)).length === 0, JSON.stringify(await acts(page)))
    check('L6 无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

async function main() {
  if (BREAK) patchDisk()
  startServer()
  try {
    if (!(await waitServer(30000))) throw new Error('vite dev server 没起来（30s）')
    const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
    const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
    const chrome = findChrome()
    if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
    const browser = await launchQaBrowser(puppeteer, {
      label: 'check-194-mobile-level',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu', '--lang=zh-CN'],
      viewport: { width: 390, height: 844 }
    })
    try {
      await run(browser)
      await runLocal(browser)
    } finally {
      await browser.close().catch(() => {})
    }
  } finally {
    restoreDisk()
    stopServer()
    try {
      if (fs.existsSync(CFG)) fs.unlinkSync(CFG)
    } catch {
      /* ignore */
    }
  }

  console.log(`\n[qa] ${pass} pass / ${fail} fail`)
  if (BREAK) {
    const WANT = {
      'wait-reply': 'L1',
      'no-stale-guard': 'L4 旧回执（noThink）迟到：不把刚点的 brief 盖掉'
    }
    const want = WANT[BREAK]
    const failed = results.some((r) => r.id.startsWith(want) && !r.good)
    console.log(failed ? `[qa] 反向通过：${BREAK} 注入让 ${want} 变红` : `[qa] 反向失败：${BREAK} 注入后 ${want} 仍绿（注入没生效？）`)
    process.exitCode = failed ? 0 : 1
    return
  }
  process.exitCode = fail === 0 ? 0 : 1
}

main().catch((e) => {
  console.error('[qa] 基础设施出错：', e && e.stack ? e.stack : e)
  restoreDisk()
  stopServer()
  process.exit(1)
})
