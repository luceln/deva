#!/usr/bin/env node
/**
 * #193 判据：手机端两处回归（真无头 Chrome + `plus-harness.html` 的真帧路径）。
 *
 * 用户报的现象：远程连接进会话，点最新一条的「已思考」展开像没内容，返回主页再进才有；
 * 成员会话进着进着被弹回去（主页 / 上一页）。
 *
 * ## 守什么
 * G 流式草稿里点开过程块后不被贴底抢滚（`mobile/chat.tsx`）：
 *   G1 在底部时点开「已思考」：折叠行展开、正文进入视口；
 *   G2 之后再来一帧思考增量：**展开的正文仍停在原处**（不在视口上方、gap 没有被拉回 0），后继文字照常追加；
 *   G3 滚回底部后重新跟随：再来增量仍贴底（gap<2）——停止跟随不等于永久不跟；
 *   G4 差 30px（仍在跟随阈值内）时点开：先收起再展开，增量到达同样不被拽走。
 * M 成员会话不因「成员快照还没到」被误判已删而退回（`plus-bridge.tsx` 的 `knownMember` + `PlusSource.membersLoaded`）：
 *   M1 进成员会话 → 重连（`ok` → 重置 → `plus_caps` 先到、`plus_members` 还没到）：仍停在成员会话页，
 *      不被弹回上一页；成员快照补到后照旧；
 *   M2 成员真的不在快照里（主对话被删 / 成员被移除）：仍要退回上一页（判据不能被放宽成「永远不退」）。
 *
 * ## 反向注入（`--break=…`）
 *   no-hold-on-click   把 `chat.tsx` 里点控件就停跟随的那行改成空操作 → G2 必须变红。
 *   no-members-loaded  把 `plus-bridge.tsx` 的 `membersLoaded` 闸门去掉 → M1 必须变红。
 *
 * 用法：
 *   node .deva/qa/check-193-mobile-chat.cjs
 *   node .deva/qa/check-193-mobile-chat.cjs --break=no-hold-on-click
 *   node .deva/qa/check-193-mobile-chat.cjs --break=no-members-loaded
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
const PORT = Number(process.env.QA193_PORT || 5233)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CFG = path.join(APP, '.qa193.tmp.config.ts')
const CHAT_TSX = path.join(APP, 'src', 'mobile', 'chat.tsx')
const PLUS_BRIDGE = path.join(APP, 'src', 'mobile-plus', 'plus-bridge.tsx')

const BREAKS = ['no-hold-on-click', 'no-members-loaded']
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ── 反向注入：改源码 → 跑 → 还原 ─────────────────────────────────────────── */
let orig = []
function patchFile(file, re, to) {
  const cur = fs.readFileSync(file, 'utf8')
  if (!re.test(cur)) throw new Error(`反向注入锚点未命中：${path.basename(file)} 无 ${re}`)
  if (!orig.some((o) => o.file === file)) orig.push({ file, text: cur })
  re.lastIndex = 0
  fs.writeFileSync(file, cur.replace(re, to))
}
function patchDisk() {
  if (BREAK === 'no-hold-on-click')
    patchFile(
      CHAT_TSX,
      /stick\.current = false\n\s+auto\.current = false/,
      'void 0'
    )
  else if (BREAK === 'no-members-loaded')
    patchFile(PLUS_BRIDGE, /if \(plus\?\.membersLoaded && topSid && knownMember\.current === topSid/, 'if (plus && topSid && knownMember.current === topSid')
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
async function waitFn(page, fn, arg, timeout = 8000, interval = 80) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const v = await page.evaluate(fn, arg).catch(() => null)
    if (v) return v
    await sleep(interval)
  }
  return null
}
const emit = (page, f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)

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

async function openHarness(browser, level) {
  const page = await browser.newPage()
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  await page.evaluateOnNewDocument((lv) => {
    try {
      localStorage.setItem('deva.pref.displayLevel', lv)
    } catch {
      /* ignore */
    }
  }, level)
  const errors = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  await page.goto(BASE + '/plus-harness.html#o=harness-desk.s1', { waitUntil: 'domcontentloaded', timeout: 20000 })
  const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
  return { page, errors, chat }
}

/* ── G：流式草稿里点开过程块后不被贴底抢滚 ────────────────────────────────── */
async function runHold(browser) {
  const { page, errors, chat } = await openHarness(browser, 'all')
  try {
    check('G0 打开对话页（真实帧 harness，全部消息档）', !!chat)
    await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
    const sid = 's1'
    let rev = 0
    const delta = (extra) => emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_1', rev: ++rev, k: 'delta', ...extra })
    const geom = () =>
      page.evaluate(() => {
        const el = document.querySelector('.msgs')
        const body = document.querySelector('.mx-draft .mx-dl__body')
        const item = document.querySelector('.mx-draft .mx-dl__item')
        const r = body ? body.getBoundingClientRect() : null
        return {
          gap: el ? Math.round(el.scrollHeight - el.clientHeight - el.scrollTop) : null,
          vh: window.innerHeight,
          open: item ? item.className.includes('is-open') : false,
          bodyTop: r ? Math.round(r.top) : null,
          text: body ? body.innerText || '' : ''
        }
      })

    // 够长的思考，展开后把底部顶出屏幕
    await delta({ think: '思考内容。'.repeat(200) })
    const first = await waitFn(page, () => (document.querySelector('.mx-draft .mx-dl__line') ? true : null), null, 4000)
    check('G1 草稿出现「已思考」折叠行', !!first)
    await sleep(400)
    const atBottom = await geom()
    check('G1 进页面先贴底（gap<2）', atBottom.gap !== null && Math.abs(atBottom.gap) < 2, `gap=${atBottom.gap}`)

    await page.evaluate(() => {
      const b = document.querySelector('.mx-draft .mx-dl__line')
      if (b) b.click()
    })
    const opened = await geom()
    check('G1 点「已思考」：折叠行展开且正文在视口里', opened.open && opened.bodyTop !== null && opened.bodyTop >= 0 && opened.bodyTop < opened.vh, JSON.stringify({ open: opened.open, top: opened.bodyTop }))
    check('G1 展开的正文有内容', opened.text.includes('思考内容'), `len=${opened.text.length}`)

    // 再来一帧增量（真实场景里思考还在继续）：贴底不许把展开的正文拽走
    await delta({ think: '【后续思考】' })
    await sleep(600)
    const after = await geom()
    check('G2 增量到达后展开的正文仍停在原处（没被贴底拽到底部）', after.gap > 100 && Math.abs((after.bodyTop ?? 0) - (opened.bodyTop ?? 0)) <= 4, `gap=${after.gap} top=${after.bodyTop} was=${opened.bodyTop}`)
    check('G2 折叠行保持展开、后继文字照常追加', after.open && after.text.includes('【后续思考】'), JSON.stringify({ open: after.open, len: after.text.length }))

    // 滚回底部恢复跟随
    await page.evaluate(() => {
      const el = document.querySelector('.msgs')
      if (el) el.scrollTop = el.scrollHeight
    })
    await sleep(300)
    await delta({ think: '【滚回底部后】' })
    await sleep(900)
    const resumed = await geom()
    check('G3 滚回底部后重新贴底（gap<2）', resumed.gap !== null && resumed.gap < 2, `gap=${resumed.gap}`)

    // G4 不贴底（滚动条还差 30px，仍在跟随阈值内）时点开「已思考」：同样不许被拽回底部
    await page.evaluate(() => {
      const el = document.querySelector('.msgs')
      if (el) el.scrollTop = el.scrollHeight - el.clientHeight - 30
    })
    await sleep(600)
    const nearBottom = await geom()
    check('G4 先滚到差 30px（仍在跟随阈值内）', nearBottom.gap !== null && nearBottom.gap >= 20 && nearBottom.gap <= 40, `gap=${nearBottom.gap}`)
    await page.evaluate(() => {
      const b = document.querySelector('.mx-draft .mx-dl__line')
      if (b) b.click()
    })
    await sleep(100)
    const reopened = await geom()
    check('G4 再点「已思考」折叠行已收起', reopened.open === false, JSON.stringify({ open: reopened.open }))
    await page.evaluate(() => {
      const b = document.querySelector('.mx-draft .mx-dl__line')
      if (b) b.click()
    })
    const openedAgain = await geom()
    await delta({ think: '【差 30px 时点开后】' })
    await sleep(600)
    const afterNear = await geom()
    check('G4 差 30px 时点开展开块后增量到达仍不拽走', afterNear.gap >= 20 && Math.abs((afterNear.bodyTop ?? 0) - (openedAgain.bodyTop ?? 0)) <= 4, `gap=${afterNear.gap} top=${afterNear.bodyTop} was=${openedAgain.bodyTop}`)
    check('G 无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── M：成员会话不因「成员快照还没到」被弹回去 ─────────────────────────────── */
const OK_FRAME = {
  t: 'ok',
  v: 1,
  desk: { id: 'harness-desk', computer: '测试电脑' },
  device: { id: 'harness-device', name: '手机' },
  sessions: [
    {
      id: 's1',
      title: '测试对话',
      personaId: 'general',
      createdAt: 1,
      updatedAt: 1,
      preview: '你好',
      busy: false,
      waiting: false,
      kind: 'chat',
      members: [{ id: 'm_backend', name: '后端' }]
    }
  ],
  prompts: [],
  vapid: null
}
const CAPS = { t: 'plus_caps', v: 1, features: ['board', 'members', 'requests', 'display', 'update', 'preview'] }
const MEMBER = {
  id: 'm_backend',
  parentSid: 's1',
  parentName: '测试对话',
  name: '后端',
  origin: 'created',
  personaId: 'general',
  runtime: { state: 'idle' }
}
const membersFrame = (rev, list) => ({ t: 'plus_members', rev, members: list })

async function runMember(browser) {
  const { page, errors, chat } = await openHarness(browser, 'brief')
  try {
    check('M0 打开对话页（真实帧 harness）', !!chat)
    await emit(page, CAPS)
    await emit(page, membersFrame(1, [MEMBER]))
    const pill = await waitFn(page, () => (document.querySelector('.mx-members__pill') ? true : null), null, 4000)
    check('M1 主对话标题栏出现成员胶囊', !!pill)
    await page.evaluate(() => {
      const b = document.querySelector('.mx-members__pill')
      if (b) b.click()
    })
    await waitFn(page, () => (document.querySelector('.mx-members__row') ? true : null), null, 3000)
    await page.evaluate(() => {
      const r = document.querySelector('.mx-members__row')
      if (r) r.click()
    })
    const inMember = await waitFn(page, () => !!document.querySelector('.mx-memberhead'), null, 3000)
    check('M1 点成员进成员会话页', !!inMember)

    // 重连：ok → RealPlusClient.reset() → plus_caps 先到，plus_members 还没到（真机上中间隔着看板快照的整批推送）。
    // 这一段里 plus 被整体清掉，成员会话页会短暂退回原版外壳（没有成员标题栏），但**不许被弹回上一页**：
    // 上一页是主对话 s1，它会显示 harness 给的历史「你好」。
    await emit(page, OK_FRAME)
    await sleep(120)
    await emit(page, CAPS)
    await sleep(400)
    const midFlight = await page.evaluate(() => ({
      chat: !!document.querySelector('.page--chat'),
      onMainChat: ((document.querySelector('.msgs') && document.querySelector('.msgs').innerText) || '').includes('你好')
    }))
    check('M1 重连后成员快照还没到：仍停在成员会话页（没被弹回主对话）', midFlight.chat && !midFlight.onMainChat, JSON.stringify(midFlight))

    await emit(page, membersFrame(2, [MEMBER]))
    await sleep(300)
    const settled = await page.evaluate(() => ({ memberHead: !!document.querySelector('.mx-memberhead') }))
    check('M1 成员快照补到后仍是成员会话页', settled.memberHead, JSON.stringify(settled))

    // M2 成员真的没了（快照里没有它）：仍要退回上一页
    await emit(page, membersFrame(3, []))
    await sleep(400)
    const gone = await page.evaluate(() => ({
      memberHead: !!document.querySelector('.mx-memberhead'),
      chat: !!document.querySelector('.page--chat'),
      hash: location.hash
    }))
    check('M2 成员快照里确实没有它：退回上一页', !gone.memberHead && gone.chat, JSON.stringify(gone))
    check('M 无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── 主流程 ───────────────────────────────────────────────────────────────── */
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
      label: 'check-193-mobile-chat',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu', '--lang=zh-CN'],
      viewport: { width: 390, height: 844 }
    })
    try {
      await runHold(browser)
      await runMember(browser)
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
    const red = BREAK === 'no-hold-on-click' ? 'G2' : 'M1 重连后'
    const failed = results.some((r) => r.id.startsWith(red) && !r.good)
    console.log(failed ? `[qa] 反向通过：${BREAK} 注入让 ${red} 变红` : `[qa] 反向失败：${BREAK} 注入后 ${red} 仍绿（注入没生效？）`)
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
