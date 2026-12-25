#!/usr/bin/env node
/**
 * #121 判据：手机端消费 `plus_chat_stream` / `plus_chat_todos` / `plus_chat_act` + `plus_chat_act_result`
 * 与回滚面板（真无头 Chrome）。
 *
 * ## 守什么
 * A 真实帧路径（`plus-harness.html#o=harness-desk.s1`，`plus_caps.features` 含 `chat` / `rewind`）：
 *   A1 流式草稿：`k:'delta'` 的 think / text 逐字追加（不是替换）；同一 `rev` 重复帧丢弃（不重复追加）；
 *      `tool` 整帧快照替换（同一工具 id 只占一行、命令换成新快照的值，不拼接）；`reset:true` 丢弃重来；
 *      reset 之后比手上更小的 `rev` 被丢弃（不会把旧帧补回来）。
 *   A2 显示档位：`all` 档草稿里思考 / 工具过程块各一行（`.mx-dl__item`），`brief` 档过程块全藏、只剩正文；
 *      隐藏只影响显隐，正文仍在。
 *   A3 待办清单（`plus_chat_todos`）：胶囊显示进行中项与完成数；第二帧整份替换后胶囊跟着变；
 *      点开弹层看全部条目；`active:null` 后胶囊消失。
 *   A4 会话动作（`plus_chat_act`）：菜单四行 → 回滚列表（`rewind-list`）→ 详情（`rewind-preview`，
 *      文件 / 冲突勾选 / 命令提示）→ 应用（`rewind-apply` 带 mode）；失败按 `PlusChatActError` 七码给可读提示、
 *      弹层留在原屏且按钮仍可点（重试后成功）；电脑端给了 message 时原样显示；
 *      撤销上次回滚（`rewind-undo`）、多选删除（`delete-turns`）、压缩（`compact`）、撤回（`withdraw`）。
 *   A5 能力收回（`plus_caps` 不再含 `chat`）：动作入口、草稿、待办全部收起。
 *   A6 整轮 live 帧（`history` 带 `live:true`）：草稿气泡消失、内容由历史消息承接且不重复；
 *      其后同一 mid 更大 rev 的 delta 追加到「替换后的空白草稿」，不是拼在旧内容后面。
 *   A7 清理与失败收口：在途 `plus_chat_act` 遇重连（`ok` 帧触发 reset）按失败收口并给可读错误；
 *      `session_gone` 清掉草稿与待办（同一 sid 重开不带回来）；会话转空闲（`session` 帧）清草稿；
 *      成员条目 gone（`plus_members_delta` / 快照差集）清掉该成员的草稿与待办。
 *   A8 能力位：只声明 `chat` 不声明 `rewind` 时，菜单没有回滚 / 删除，只留压缩与撤回。
 *   A4 附带：每次进删除屏都重拉轮次统计（成功改写动作 / 关掉弹层后旧的 stats 作废）。
 * B mock 预览（`?mock=1#o=mock-desk.mock-main`）：发一条消息 → 草稿按 `MOCK_STREAM` 逐帧推进（思考 / 工具 / 正文）
 *   且待办胶囊随回合出现、结束收起 → 回合结束草稿收成历史消息；会话操作菜单四动作在 mock 里都能走通。
 * B2 流式草稿增长时的贴底滚动（同 mock 主对话，关掉浏览器滚动锚定 `overflow-anchor:none` 量对话页自己的逻辑）：
 *   F1 一直在底部：草稿每次增长（思考 / 工具 / 正文增量）落定后 gap<2，回合收尾正文进 history 后仍贴底；
 *   F2 用户手动上滑后：后续增长与正文到达都不抢滚（仍停在原处、gap>100）；
 *   F3 `prefers-reduced-motion: reduce`：直接跳到底，全程没有平滑滚动的中间帧（gap 始终 <2）。
 *   草稿不在 history 里，靠 `ext.followKey`（plus-bridge 传 `live.stream`，每次增量换新对象）触发同一套贴底规则。
 * B3 空头像判据（`?mock=1#o=mock-desk.mock-chat-blocks`，带思考 / 工具过程行的会话，全部消息档位）：
 *   F4 流式草稿的每一帧（DOM 每次变化 + 每个 rAF）都不存在「有头像但 `ga__col` 内无内容」的 `.ga` 组
 *   （高度 0 即视为无内容）。原版三点与二开草稿之间切换时，只藏三点不撤头像会漏出这样的空组；
 *   现在由 `ChatExt.dotsHidden`（plus-bridge 按 `draftShown` 判定）整组不渲染原版三点。
 *
 * ## 反向注入（`--break=…`）
 *   dup-rev              把 `stream-draft.ts` 的 rev 单调守卫改坏（重复帧照收）→ A1 重复 rev 断言必须变红。
 *   no-level-filter      让 `DraftReply.tsx` 草稿忽略当前档位（两处判定都换成恒可见 / all 档）→ A2 brief 档隐藏过程块断言必须变红。
 *   no-live-reset        让 `stream-draft.ts` 的 `draftAfterLive` 原样返回（整轮 live 帧不清草稿）→ A6 整轮替换断言必须变红。
 *   no-fail-pending-chat 把 `plus-real.ts` 的 `failPendingChatActs` 变空实现 → A7 重连时在途动作按失败收口的断言必须变红。
 *   no-rewind-gate       让 `ChatActs.tsx` 忽略 `rewind` 能力位（回滚 / 删除入口恒显示）→ A8 断言必须变红。
 *   no-draft-follow      把 `plus-bridge.tsx` 的 `ext.followKey = live?.stream` 改成 `void 0` → F1 贴底断言必须变红。
 *   empty-avatar         让 `chat.tsx` 忽略 `ext.dotsHidden`（三点照画）并在 `plus.css` 加回「有草稿时藏 `.bb--dots`」
 *                        → F4 空头像断言必须变红（只藏点、头像留着的老形态）。
 *
 * 用法：
 *   node .deva/qa/check-121-mobile-chat.cjs
 *   node .deva/qa/check-121-mobile-chat.cjs --break=dup-rev
 *   node .deva/qa/check-121-mobile-chat.cjs --break=no-level-filter
 *   node .deva/qa/check-121-mobile-chat.cjs --break=no-live-reset
 *   node .deva/qa/check-121-mobile-chat.cjs --break=no-fail-pending-chat
 *   node .deva/qa/check-121-mobile-chat.cjs --break=no-rewind-gate
 *   node .deva/qa/check-121-mobile-chat.cjs --break=no-draft-follow
 *   node .deva/qa/check-121-mobile-chat.cjs --break=empty-avatar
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
const PORT = Number(process.env.QA121_PORT || 5221)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CFG = path.join(APP, '.qa121.tmp.config.ts')
const DRAFT = path.join(APP, 'src', 'mobile-plus', 'features', 'chat', 'stream-draft.ts')
const DRAFT_REPLY = path.join(APP, 'src', 'mobile-plus', 'features', 'chat', 'DraftReply.tsx')
const PLUS_REAL = path.join(APP, 'src', 'mobile-plus', 'plus-real.ts')
const CHAT_ACTS = path.join(APP, 'src', 'mobile-plus', 'features', 'chat', 'ChatActs.tsx')
const PLUS_BRIDGE = path.join(APP, 'src', 'mobile-plus', 'plus-bridge.tsx')
const PLUS_CSS = path.join(APP, 'src', 'mobile-plus', 'plus.css')
const CHAT_TSX = path.join(APP, 'src', 'mobile', 'chat.tsx')
const DRAFT_REV_RE = /if \(same && f\.rev <= cur\.rev\) return cur/
// 带 /g：DraftReply.tsx 里有两处同样写法的调用（草稿是否显示 + 渲染草稿正文），只换首处会让注入改到
// 不参与渲染的那一处、A2 仍绿（#160 验收抓到）。两处都要换，所以这里必须全局替换。
const DRAFT_VISIBLE_RE = /draftMessage\(draft, level, partVisible\)/g
const DRAFT_PART_RE = /renderDisplayPart\(p, \{ level, expand \}\)/
const DRAFT_AFTER_LIVE_RE = /return \{ mid: draft\.mid, rev: draft\.rev, text: '', steps: \[\] \}/
const FAIL_PENDING_CHAT_RE = /(private failPendingChatActs\(message: string\): void \{\r?\n\s*)if \(!this\.pendingChatActs\.size\) return/
const REWIND_GATE_RE = /\{rewind && \(/g
const FOLLOW_KEY_RE = /ext\.followKey = live\?\.stream/

const BREAKS = ['dup-rev', 'no-level-filter', 'no-live-reset', 'no-fail-pending-chat', 'no-rewind-gate', 'no-draft-follow', 'empty-avatar']
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))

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

/* ── 临时 vite 配置（同 vite.mobile-plus.config.ts，换端口） ──────────────── */
function writeConfig() {
  const cfg = String.raw`import { resolve } from 'path'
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
    req.setTimeout(2000, () => {
      req.destroy()
      resolve(0)
    })
  })
}

async function waitServer(timeout) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if ((await httpGet(BASE + '/index.html')) === 200) return true
    await sleep(300)
  }
  return false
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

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

async function mkPage(browser, width) {
  const page = await browser.newPage()
  await page.setViewport({ width, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const errors = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  return { page, errors }
}

function setLevelOnNewDocument(page, level) {
  return page.evaluateOnNewDocument((lv) => {
    try {
      localStorage.setItem('deva.pref.displayLevel', lv)
    } catch {
      /* ignore */
    }
  }, level)
}

function overflow(page) {
  return page.evaluate(() => {
    const de = document.documentElement
    return { sw: de.scrollWidth, cw: de.clientWidth }
  })
}

/* ── harness 帧工具（真实帧路径） ─────────────────────────────────────────── */
const emit = (page, f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
const sentLen = (page) => page.evaluate(() => (window.__plusHarness && window.__plusHarness.sent ? window.__plusHarness.sent.length : 0))
const sentFrames = (page) => page.evaluate(() => ((window.__plusHarness && window.__plusHarness.sent) || []).map((f) => ({ t: f.t, sid: f.sid, act: f.act })))

/** 等 `sent` 里从 `from` 起出现第一个 `plus_chat_act` 帧，返回 { len, frame }。 */
async function nextAct(page, from, timeout = 4000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const res = await page.evaluate((f) => {
      const s = (window.__plusHarness && window.__plusHarness.sent) || []
      for (let i = f; i < s.length; i++) if (s[i] && s[i].t === 'plus_chat_act') return { len: s.length, frame: s[i] }
      return null
    }, from)
    if (res) return res
    await sleep(40)
  }
  return null
}

const actResult = (page, rid, result) =>
  emit(page, { t: 'plus_chat_act_result', rid, ...result })

const dialogText = (page) =>
  page.evaluate(() => {
    const d = document.querySelector('dialog.sheet')
    return d ? d.innerText || '' : null
  })

const closeDialog = (page) =>
  page.evaluate(() => {
    const d = document.querySelector('dialog.sheet')
    if (!d) return false
    d.click()
    return true
  })

/* ── A 真实帧路径 ─────────────────────────────────────────────────────────── */
async function openHarness(browser, width, level) {
  const { page, errors } = await mkPage(browser, width)
  await setLevelOnNewDocument(page, level)
  await page.goto(BASE + '/plus-harness.html#o=harness-desk.s1', { waitUntil: 'domcontentloaded', timeout: 20000 })
  const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
  return { page, errors, chat }
}

/** A1：delta 追加 / 重复 rev 丢弃 / tool 快照替换 / reset 重来。 */
async function runStream(page) {
  const sid = 's1'
  const delta = (rev, extra) => emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_1', rev, k: 'delta', ...extra })
  const draftText = () => page.evaluate(() => (document.querySelector('.mx-draft') ? document.querySelector('.mx-draft').innerText || '' : null))
  const draftCount = () => page.evaluate(() => document.querySelectorAll('.mx-draft').length)

  /* 思考块默认折叠：点开折叠行看全文（`.mx-dl__body`）。 */
  const expandThink = () =>
    page.evaluate(() => {
      const b = document.querySelector('.mx-draft .mx-dl__line')
      if (b) b.click()
    })
  const thinkBody = () =>
    page.evaluate(() => {
      const el = document.querySelector('.mx-draft .mx-dl__body')
      return el ? el.innerText || '' : ''
    })

  await delta(1, { think: '先想' })
  const d1 = await waitFn(page, () => (document.querySelector('.mx-draft') ? true : null), null, 3000)
  check('A1 首帧 think 出现草稿气泡（.mx-draft）', !!d1)
  await expandThink()
  const th1 = await waitFn(page, () => {
    const el = document.querySelector('.mx-draft .mx-dl__body')
    const t = el ? el.innerText || '' : ''
    return t.includes('先想') ? t : null
  }, null, 2000)
  check('A1 think 首字进入草稿（展开折叠行可见）', !!th1, th1 || '')

  await delta(2, { think: '一下' })
  const th2 = await waitFn(page, () => {
    const el = document.querySelector('.mx-draft .mx-dl__body')
    const t = el ? el.innerText || '' : ''
    return t.includes('先想一下') ? t : null
  }, null, 2000)
  check('A1 think 第二帧追加（先想一下，不是替换）', !!th2, th2 || '')

  await delta(3, { text: '你好' })
  await delta(4, { text: '世界' })
  await sleep(150)
  const t4 = (await draftText()) || ''
  check('A1 正文两帧追加成「你好世界」', t4.includes('你好世界'), t4.slice(-40))

  /* 同一 rev 重复帧（重连重发 / 网络重放）不能再追加一遍。 */
  await delta(4, { text: '世界' })
  await sleep(150)
  const t4b = (await draftText()) || ''
  check('A1 重复 rev 帧丢弃（正文仍是「你好世界」，没有「世界世界」）', t4b.includes('你好世界') && !t4b.includes('世界世界'), t4b.slice(-40))

  /* tool 整帧快照：running → ok 换命令 + 摘要，同一 id 只占一行，不拼接。 */
  const tool = (extra) => ({ id: 'tc1', name: 'Bash', args: { command: 'ls' }, ...extra })
  await delta(5, { tool: tool({ status: 'running', command: 'ls' }) })
  await sleep(150)
  const items5 = await page.evaluate(() => [...document.querySelectorAll('.mx-draft .mx-dl__item')].map((e) => e.innerText || ''))
  check('A1 工具 running 快照出现一行（all 档）', items5.length === 2 && items5[1].includes('ls'), JSON.stringify(items5))

  await delta(6, { tool: tool({ status: 'ok', command: 'ls --all', summary: 'done-out' }) })
  await sleep(150)
  const items6 = await page.evaluate(() => [...document.querySelectorAll('.mx-draft .mx-dl__item')].map((e) => e.innerText || ''))
  check('A1 工具 ok 快照整帧替换（仍 2 行、命令变 ls --all）', items6.length === 2 && items6[1].includes('ls --all'), JSON.stringify(items6))
  check('A1 工具命令不拼接（不是 ls ls --all）', items6.length === 2 && !items6[1].includes('ls ls'), JSON.stringify(items6))

  /* 展开工具行看摘要：是替换后的 done-out，不是拼上去的。 */
  await page.evaluate(() => {
    const lines = [...document.querySelectorAll('.mx-draft .mx-dl__line')]
    if (lines[1]) lines[1].click()
  })
  await sleep(120)
  const body6 = await page.evaluate(() => {
    const item = [...document.querySelectorAll('.mx-draft .mx-dl__item')][1]
    const el = item ? item.querySelector('.mx-dl__body') : null
    return el ? el.innerText || '' : ''
  })
  check('A1 工具摘要整帧替换（done-out，且只出现一次）', body6.includes('done-out') && body6.split('done-out').length === 2, body6)

  /* reset：丢掉这一轮已画出的内容重来。 */
  await delta(7, { reset: true })
  await sleep(150)
  const afterReset = await draftCount()
  check('A1 reset 帧丢弃当前草稿（.mx-draft 消失）', afterReset === 0, `count=${afterReset}`)

  await delta(8, { text: '重来' })
  await sleep(150)
  const t8 = (await draftText()) || ''
  check('A1 reset 之后的新 delta 重新起一条草稿', t8.includes('重来') && !t8.includes('你好世界'), t8.slice(0, 60))

  /* reset 之后比手上更小的 rev（旧帧重放）不能补回来。 */
  await delta(7, { text: '旧帧' })
  await sleep(150)
  const t8b = (await draftText()) || ''
  check('A1 reset 后更小 rev 的旧帧丢弃', t8b.includes('重来') && !t8b.includes('旧帧'), t8b.slice(0, 60))
}

/** A3：待办清单胶囊 + 弹层 + 整份替换 + 收起。 */
async function runTodos(page) {
  const sid = 's1'
  const todo = (items) =>
    emit(page, {
      t: 'plus_chat_todos',
      sid,
      state: {
        active: {
          id: 'td1',
          title: '这一轮要做的事',
          items,
          createdAt: Date.now() - 1000,
          updatedAt: Date.now()
        }
      }
    })
  await todo([
    { content: '读取历史', status: 'in_progress' },
    { content: '跑类型检查', status: 'pending' }
  ])
  const cap = await waitFn(page, () => (document.querySelector('.mx-todo') ? true : null), null, 3000)
  check('A3 plus_chat_todos 出现待办胶囊', !!cap)
  const c1 = await page.evaluate(() => {
    const el = document.querySelector('.mx-todo')
    return el ? el.innerText || '' : ''
  })
  check('A3 胶囊显示进行中项与完成数（0/2）', c1.includes('读取历史') && c1.includes('0/2'), c1)

  /* 第二帧整份替换：第一项完成、第二项进行中。 */
  await todo([
    { content: '读取历史', status: 'completed' },
    { content: '跑类型检查', status: 'in_progress' }
  ])
  const c2 = await waitFn(
    page,
    () => {
      const el = document.querySelector('.mx-todo')
      const t = el ? el.innerText || '' : ''
      return t.includes('跑类型检查') && t.includes('1/2') ? t : null
    },
    null,
    3000
  )
  check('A3 待办状态变化整份替换（胶囊变成「跑类型检查 1/2」）', !!c2, c2 || '')

  /* 点开弹层看全部条目。 */
  await page.evaluate(() => {
    const b = document.querySelector('.mx-todo')
    if (b) b.click()
  })
  const sheet = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-todo__items') ? true : null), null, 2000)
  const st = await dialogText(page)
  check('A3 点胶囊打开待办弹层（两条条目都在）', !!sheet && !!st && st.includes('读取历史') && st.includes('跑类型检查'), st || '')
  const marks = await page.evaluate(() => [...document.querySelectorAll('dialog.sheet .mx-todo__item')].map((e) => e.className))
  check('A3 弹层按状态标完成 / 进行中', marks.length === 2 && marks[0].includes('is-completed') && marks[1].includes('is-in_progress'), JSON.stringify(marks))
  await closeDialog(page)
  const closed = await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)
  check('A3 待办弹层可关闭', !!closed)

  /* 空状态（清单全部完成 / 取消）→ 胶囊收起。 */
  await emit(page, { t: 'plus_chat_todos', sid, state: { active: null } })
  const gone = await waitFn(page, () => (document.querySelector('.mx-todo') ? null : true), null, 3000)
  check('A3 active:null 后待办胶囊收起', !!gone)
}

/** A4：会话动作七动作（含错误码、重试、成功收口）。 */
async function runActs(page) {
  const sid = 's1'
  const open = await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (!b) return false
    b.click()
    return true
  })
  const menu = await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  const mt = (await dialogText(page)) || ''
  check('A4 点开动作弹层，菜单四行齐全', !!open && !!menu && mt.includes('回滚到某一轮') && mt.includes('删除消息') && mt.includes('压缩历史') && mt.includes('撤回待送达消息'), mt.replace(/\n/g, ' | '))

  /* ── 回滚列表 ── */
  let len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '回滚到某一轮')
  let act = await nextAct(page, len)
  check('A4 回滚列表发 rewind-list 帧', !!act && act.frame.act && act.frame.act.k === 'rewind-list' && act.frame.sid === sid, JSON.stringify(act && act.frame.act))
  const turns = [
    { turn: 0, fileCount: 2, added: 20, removed: 3, approx: false, hasExec: false },
    { turn: 1, fileCount: 1, added: 4, removed: 0, approx: true, hasExec: true }
  ]
  await actResult(page, act.frame.rid, { ok: true, k: 'rewind-list', data: { turns, canUndo: false } })
  const listN = await waitFn(page, () => document.querySelectorAll('dialog.sheet .mx-acts__turn').length || null, null, 3000)
  check('A4 rewind-list 回执渲染轮次列表（2 条，新轮在上）', listN === 2, `count=${listN}`)
  const turnRows = await page.evaluate(() =>
    [...document.querySelectorAll('dialog.sheet .mx-acts__turn')].map((e) => {
      const idx = e.querySelector('.mx-acts__idx')
      return { idx: idx ? idx.innerText || '' : '', exec: !!e.querySelector('.mx-acts__exec') }
    })
  )
  check(
    'A4 轮次行带轮号、新轮在上（第 2 轮 / 第 1 轮）',
    turnRows.length === 2 && turnRows[0].idx.trim() === '2' && turnRows[1].idx.trim() === '1',
    JSON.stringify(turnRows)
  )
  const exec = await page.evaluate(() => document.querySelectorAll('dialog.sheet .mx-acts__exec').length)
  check('A4 命令图标只落在 hasExec 那一轮（第 2 轮有、第 1 轮无）', exec === 1 && turnRows[0].exec && !turnRows[1].exec, `exec=${exec} rows=${JSON.stringify(turnRows)}`)

  /* ── 详情：rewind-preview ── */
  len = await sentLen(page)
  await page.evaluate(() => {
    const b = document.querySelector('dialog.sheet .mx-acts__turn')
    if (b) b.click()
  })
  act = await nextAct(page, len)
  check('A4 点轮次发 rewind-preview 帧（带 turn）', !!act && act.frame.act.k === 'rewind-preview' && act.frame.act.turn === 1, JSON.stringify(act && act.frame.act))
  const files = [
    { path: '/w/src/a.tsx', rel: 'src/a.tsx', action: 'restore', status: 'ok', added: 3, removed: 1 },
    { path: '/w/src/b.css', rel: 'src/b.css', action: 'restore', status: 'conflict', added: 1, removed: 0 }
  ]
  await actResult(page, act.frame.rid, { ok: true, k: 'rewind-preview', data: { files, commands: ['npm test'] } })
  const detail = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-acts__files') ? true : null), null, 3000)
  const dt = (await dialogText(page)) || ''
  check('A4 预览详情显示文件、冲突状态、仍然覆盖勾选与命令提示', !!detail && dt.includes('src/a.tsx') && dt.includes('src/b.css') && dt.includes('回滚点之后被外部修改过，默认跳过') && dt.includes('仍然覆盖') && dt.includes('这一轮起运行过 1 条命令'), dt.replace(/\n/g, ' | '))
  const btns = await page.evaluate(() => [...document.querySelectorAll('dialog.sheet .mx-acts__actions .btn')].map((b) => ({ t: b.innerText || '', d: b.disabled })))
  check('A4 详情底部三种恢复方式（仅恢复代码 / 仅恢复对话 / 恢复代码和对话，与电脑端同一套词）', btns.length === 3 && btns[0].t.includes('仅恢复代码') && btns[1].t.includes('仅恢复对话') && btns[2].t.includes('恢复代码和对话'), JSON.stringify(btns))

  /* ── 失败七码：留在原屏、可读提示、按钮仍可点 ── */
  const codes = [
    ['bad-action', '这台电脑不认识这个操作'],
    ['invalid', '操作参数不对，没有执行'],
    ['not-found', '这个对话或这一轮不在了'],
    ['busy', '这个对话正在进行中，等它结束后再试一次'],
    ['no-undo', '没有可以撤销的回滚'],
    ['bad-turn', '这一轮不存在，刷新后再试'],
    ['error', '操作没有成功，请重试']
  ]
  let applyFrame = null
  let allGood = true
  for (const [code, want] of codes) {
    len = await sentLen(page)
    const clicked = await clickTextSel(page, 'dialog.sheet .mx-acts__actions .btn', '代码和对话')
    act = clicked ? await nextAct(page, len) : null
    if (!act) {
      allGood = false
      check(`A4 失败码 ${code}：点应用发 rewind-apply`, false)
      break
    }
    applyFrame = act.frame
    await actResult(page, act.frame.rid, { ok: false, error: code })
    const got = await waitFn(
      page,
      (w) => {
        const el = document.querySelector('dialog.sheet .mx-acts__err')
        const t = el ? el.innerText || '' : ''
        return t.includes(w) ? t : null
      },
      want,
      2500
    )
    const stillOpen = await page.evaluate(() => {
      const d = document.querySelector('dialog.sheet')
      const b = d ? d.querySelector('.mx-acts__actions .btn--primary') : null
      return !!d && !!b && b.disabled === false
    })
    if (!got || !stillOpen) allGood = false
    check(`A4 失败码 ${code} → 可读提示「${want}」且弹层留着、按钮可重试`, !!got && stillOpen, got || '')
  }
  check('A4 rewind-apply 帧带 turn 与 mode', !!applyFrame && applyFrame.act.turn === 1 && applyFrame.act.mode === 'both', JSON.stringify(applyFrame && applyFrame.act))

  /* 电脑端给了 message 时原样显示。 */
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet .mx-acts__actions .btn', '代码和对话')
  act = await nextAct(page, len)
  if (act) {
    await actResult(page, act.frame.rid, { ok: false, error: 'error', message: '电脑端原话：这一轮刚被别的设备改了' })
    const raw = await waitFn(
      page,
      () => {
        const el = document.querySelector('dialog.sheet .mx-acts__err')
        const t = el ? el.innerText || '' : ''
        return t.includes('电脑端原话') ? t : null
      },
      null,
      2500
    )
    check('A4 失败带电脑端 message 时原样显示', !!raw, raw || '')
  } else {
    check('A4 失败带电脑端 message 时原样显示', false, '未发出 rewind-apply')
  }

  /* 重试成功：弹层关闭、toast 报结果、重拉历史。 */
  len = await sentLen(page)
  const sentBefore = await sentFrames(page)
  await clickTextSel(page, 'dialog.sheet .mx-acts__actions .btn', '代码和对话')
  act = await nextAct(page, len)
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'rewind-apply', data: { ok: true, restored: ['src/a.tsx'], skipped: [{ rel: 'src/b.css', reason: 'conflict' }] } })
  const closedAfter = await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 3000)
  const toast1 = await waitFn(page, () => {
    const els = [...document.querySelectorAll('.toast')]
    const el = els.find((e) => (e.innerText || '').includes('已回滚'))
    return el ? el.innerText || '' : null
  }, null, 3000)
  check('A4 重试成功：弹层关闭 + toast「已回滚，恢复了 1 个文件，1 个文件被跳过」', !!closedAfter && !!toast1 && toast1.includes('恢复了 1 个文件') && toast1.includes('1 个文件被跳过'), toast1 || '')
  const sentAfter = await sentFrames(page)
  check('A4 改写历史后重拉最新一页（history 帧）', sentAfter.length > sentBefore.length && sentAfter.some((f) => f.t === 'history' && f.sid === sid), JSON.stringify(sentAfter.slice(-3)))

  /* ── 撤销上次回滚（rewind-undo） ── */
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '回滚到某一轮')
  act = await nextAct(page, len)
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'rewind-list', data: { turns, canUndo: true } })
  const undoRow = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-acts__undo') ? true : null), null, 3000)
  check('A4 canUndo 时列表顶部出现「撤销上次回滚」', !!undoRow)
  len = await sentLen(page)
  await page.evaluate(() => {
    const b = document.querySelector('dialog.sheet .mx-acts__undo')
    if (b) b.click()
  })
  act = await nextAct(page, len)
  check('A4 撤销发 rewind-undo 帧', !!act && act.frame.act.k === 'rewind-undo', JSON.stringify(act && act.frame.act))
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'rewind-undo', data: { ok: true, restored: ['src/a.tsx'], skipped: [] } })
  const toast2 = await waitFn(page, () => {
    const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes('已撤销回滚'))
    return el ? el.innerText || '' : null
  }, null, 3000)
  check('A4 撤销成功 toast「已撤销回滚，恢复了 1 个文件」', !!toast2 && toast2.includes('恢复了 1 个文件'), toast2 || '')
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)

  /* ── 多选删除（delete-turns） ── */
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '删除消息')
  const delStats = await nextAct(page, len, 800)
  check('A4 进删除屏发 rewind-list 重拉轮次统计（成功改写动作后旧 stats 已作废）', !!delStats && !!delStats.frame.act && delStats.frame.act.k === 'rewind-list', JSON.stringify(delStats && delStats.frame.act))
  if (delStats) await actResult(page, delStats.frame.rid, { ok: true, k: 'rewind-list', data: { turns, canUndo: false } })
  const picks = await waitFn(page, () => document.querySelectorAll('dialog.sheet .mx-acts__pick').length || null, null, 3000)
  check('A4 删除屏列出可删的轮（2 条，按钮初始置灰）', picks === 2 && (await page.evaluate(() => document.querySelector('dialog.sheet .mx-acts__actions .btn').disabled === true)), `count=${picks}`)

  /* 关掉弹层再进一次：上次那份 stats 已随关闭作废，必须再拉一次（不能拿旧轮次给人勾）。 */
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '删除消息')
  const delStats2 = await nextAct(page, len, 800)
  check('A4 关掉弹层再进删除屏仍重拉 rewind-list（关闭时 stats 已作废）', !!delStats2 && !!delStats2.frame.act && delStats2.frame.act.k === 'rewind-list', JSON.stringify(delStats2 && delStats2.frame.act))
  if (delStats2) await actResult(page, delStats2.frame.rid, { ok: true, k: 'rewind-list', data: { turns, canUndo: false } })
  await waitFn(page, () => (document.querySelectorAll('dialog.sheet .mx-acts__pick').length === 2 ? true : null), null, 3000)
  await page.evaluate(() => {
    const b = document.querySelector('dialog.sheet .mx-acts__pick')
    if (b) b.click()
  })
  await sleep(120)
  const delBtn = await page.evaluate(() => {
    const b = document.querySelector('dialog.sheet .mx-acts__actions .btn')
    return b ? { t: b.innerText || '', d: b.disabled } : null
  })
  check('A4 勾选一轮后按钮变「删除选中的 1 条」并可点', !!delBtn && !delBtn.d && delBtn.t.includes('删除选中的 1 条'), JSON.stringify(delBtn))
  len = await sentLen(page)
  await page.evaluate(() => {
    const b = document.querySelector('dialog.sheet .mx-acts__actions .btn')
    if (b) b.click()
  })
  act = await nextAct(page, len)
  check('A4 删除发 delete-turns 帧（带选中轮号）', !!act && act.frame.act.k === 'delete-turns' && Array.isArray(act.frame.act.turns) && act.frame.act.turns.length === 1 && act.frame.act.turns[0] === 1, JSON.stringify(act && act.frame.act))
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'delete-turns', data: [] })
  const toast3 = await waitFn(page, () => {
    const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes('已删除 1 轮'))
    return el ? el.innerText || '' : null
  }, null, 3000)
  check('A4 删除成功 toast「已删除 1 轮」', !!toast3, toast3 || '')

  /* ── 压缩（compact） ── */
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '压缩历史')
  act = await nextAct(page, len)
  check('A4 压缩发 compact 帧', !!act && act.frame.act.k === 'compact', JSON.stringify(act && act.frame.act))
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'compact', data: { status: 'compacted' } })
  const toast4 = await waitFn(page, () => {
    const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes('历史已压缩'))
    return el ? el.innerText || '' : null
  }, null, 3000)
  check('A4 压缩成功 toast「历史已压缩」', !!toast4, toast4 || '')

  /* ── 撤回（withdraw） ── */
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '撤回待送达消息')
  act = await nextAct(page, len)
  check('A4 撤回发 withdraw 帧', !!act && act.frame.act.k === 'withdraw', JSON.stringify(act && act.frame.act))
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'withdraw', data: { text: '这条还没送达', attachments: [{ name: 'a.png' }] } })
  const taken = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-acts__taken-text') ? true : null), null, 3000)
  const tk = (await dialogText(page)) || ''
  check('A4 撤回成功显示取回的文本与附件数', !!taken && tk.includes('这条还没送达') && tk.includes('1 个附件'), tk.replace(/\n/g, ' | '))
  const doneBtn = await clickTextSel(page, 'dialog.sheet .mx-acts__taken .btn--primary', '完成')
  const closedTaken = await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)
  check('A4 撤回结果点「完成」关闭弹层', !!doneBtn && !!closedTaken)

  /* 撤回空手：失败提示「没有待送达的消息可撤回」，不进结果屏。 */
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '撤回待送达消息')
  act = await nextAct(page, len)
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'withdraw', data: { text: '', attachments: [] } })
  const toast5 = await waitFn(page, () => {
    const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes('没有待送达的消息可撤回'))
    return el ? el.innerText || '' : null
  }, null, 3000)
  check('A4 没有待送达消息时提示「没有待送达的消息可撤回」', !!toast5, toast5 || '')
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)
}

/** A5：能力收回后草稿、待办、动作入口全收起。 */
async function runCapsRevoke(page) {
  const sid = 's1'
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_9', rev: 1, k: 'delta', text: '还在写' })
  await emit(page, {
    t: 'plus_chat_todos',
    sid,
    state: { active: { id: 't9', title: 'x', items: [{ content: '一项', status: 'in_progress' }], createdAt: 1, updatedAt: 1 } }
  })
  const before = await waitFn(page, () => (document.querySelector('.mx-draft') && document.querySelector('.mx-todo') ? true : null), null, 3000)
  check('A5 收回前草稿与待办都在', !!before)
  await emit(page, { t: 'plus_caps', v: 1, features: ['board'] })
  const after = await waitFn(page, () => (!document.querySelector('.mx-draft') && !document.querySelector('.mx-todo') && !document.querySelector('.mx-acts__open') ? true : null), null, 3000)
  check('A5 caps 不再含 chat 后：草稿 / 待办 / 动作入口全部收起', !!after)
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
  await waitFn(page, () => (document.querySelector('.mx-acts__open') ? true : null), null, 3000)
}

/** harness 里那条主对话（与 `plus-harness.tsx` 的 SESSIONS[0] 同形；`ok` / `session` / `sessions` 帧要用）。 */
const HARNESS_SESSION = {
  id: 's1',
  title: '测试对话',
  personaId: 'general',
  createdAt: 1,
  updatedAt: 2,
  preview: '你好',
  busy: false,
  waiting: false,
  kind: 'chat',
  members: [
    { id: 'm_backend', name: '后端' },
    { id: 'm_review', name: '审查' }
  ]
}

/** A6：整轮 live 帧替换草稿（live 整轮替换、其后的同 mid delta 追加到替换后的空白草稿）。 */
async function runLiveReset(page) {
  const sid = 's1'
  const delta = (rev, extra) => emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_live', rev, k: 'delta', ...extra })
  await delta(1, { think: '先想' })
  await delta(2, { text: '正在写的一段' })
  const before = await waitFn(
    page,
    () => {
      const d = document.querySelector('.mx-draft')
      return d && (d.innerText || '').includes('正在写的一段') ? true : null
    },
    null,
    3000
  )
  check('A6 live 帧前：草稿气泡里有正在写的内容', !!before)

  /* 整轮 live 帧（`history` 带 live:true）：多步回合每步落盘都会推一次整轮 live 帧。 */
  await emit(page, {
    t: 'history',
    sid,
    messages: [
      { id: '1', role: 'assistant', parts: [{ k: 'text', text: '你好' }] },
      { id: '2', role: 'assistant', parts: [{ k: 'text', text: '已落盘的一段' }] }
    ],
    start: 0,
    end: 2,
    total: 2,
    live: true
  })
  const cleared = await waitFn(page, () => (document.querySelector('.mx-draft') ? null : true), null, 3000)
  check('A6 整轮 live 帧后：草稿气泡消失（内容已由历史消息承接）', !!cleared)
  const body = await page.evaluate(() => {
    const p = document.querySelector('.page--chat')
    return p ? p.innerText || '' : ''
  })
  check(
    'A6 live 帧后：内容不重复（已落盘的一段只出现一次，旧草稿文本不在页面上）',
    body.split('已落盘的一段').length === 2 && !body.includes('正在写的一段'),
    `落盘段出现 ${body.split('已落盘的一段').length - 1} 次；旧稿残留=${body.includes('正在写的一段')}`
  )

  /* 同一轮（同 mid）后续更大的 rev：在替换后的空白草稿上继续追加，不是拼在旧内容后面。 */
  await delta(3, { text: '后续一段' })
  const next = await waitFn(
    page,
    () => {
      const d = document.querySelector('.mx-draft')
      const t = d ? d.innerText || '' : ''
      return t.includes('后续一段') ? t : null
    },
    null,
    3000
  )
  check('A6 同 mid 更大 rev 的 delta 追加到空白草稿（不是拼在旧内容后）', !!next && !next.includes('正在写的一段'), next || '')
}

/** A7a：在途会话动作遇重连（`ok` 帧触发 reset）按失败收口；重新握手后入口能再次发起动作。 */
async function runResetFailure(page) {
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  let len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '回滚到某一轮')
  const pending = await nextAct(page, len)
  check('A7 在途动作：已发 rewind-list 帧且尚未回执', !!pending && !!pending.frame.act && pending.frame.act.k === 'rewind-list')

  /* 重连：`ok` 帧 → plus 层 reset（能力与快照收回，在途会话动作按失败收口）。 */
  await emit(page, {
    t: 'ok',
    v: 1,
    desk: { id: 'harness-desk', computer: '测试电脑' },
    device: { id: 'harness-device', name: '手机' },
    sessions: [HARNESS_SESSION],
    prompts: [],
    vapid: null
  })
  const toast = await waitFn(
    page,
    () => {
      const el = [...document.querySelectorAll('.toast.is-error')].find((e) => (e.innerText || '').includes('连接已断开'))
      return el ? el.innerText || '' : null
    },
    null,
    2500
  )
  check('A7 重连时在途会话动作按失败收口：弹出可读错误「连接已断开，操作未完成」', !!toast && toast.includes('连接已断开，操作未完成'), toast || '')
  const gone = await waitFn(page, () => (!document.querySelector('dialog.sheet') && !document.querySelector('.mx-acts__open') ? true : null), null, 3000)
  check('A7 重连后能力收回：动作弹层与入口一并收起', !!gone)

  /* 重新握手后入口回来、能再次发起动作（失败没有把界面卡死）。 */
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
  const back = await waitFn(page, () => (document.querySelector('.mx-acts__open') ? true : null), null, 3000)
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  len = await sentLen(page)
  await clickTextSel(page, 'dialog.sheet button', '回滚到某一轮')
  const again = await nextAct(page, len)
  check('A7 重新握手后能再次发起会话动作（rewind-list 帧发出）', !!back && !!again && !!again.frame.act && again.frame.act.k === 'rewind-list', JSON.stringify(again && again.frame.act))
  if (again) await actResult(page, again.frame.rid, { ok: true, k: 'rewind-list', data: { turns: [], canUndo: false } })
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)
}

/** A7b：会话转空闲清草稿；`session_gone` 清草稿与待办（同一 sid 重开不带回来）。 */
async function runSessionCleanup(page) {
  const sid = 's1'
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_idle', rev: 1, k: 'delta', text: '写了一半' })
  const had = await waitFn(page, () => (document.querySelector('.mx-draft') ? true : null), null, 3000)
  check('A7 会话转空闲前草稿在', !!had)
  await emit(page, { t: 'session', s: { ...HARNESS_SESSION, busy: false, waiting: false } })
  const idleGone = await waitFn(page, () => (document.querySelector('.mx-draft') ? null : true), null, 3000)
  check('A7 会话转空闲（session 帧）后草稿收起', !!idleGone)

  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_gone', rev: 1, k: 'delta', text: '即将消失' })
  await emit(page, {
    t: 'plus_chat_todos',
    sid,
    state: { active: { id: 'tg', title: 'x', items: [{ content: '一项', status: 'in_progress' }], createdAt: 1, updatedAt: 1 } }
  })
  const both = await waitFn(page, () => (document.querySelector('.mx-draft') && document.querySelector('.mx-todo') ? true : null), null, 3000)
  check('A7 session_gone 前草稿与待办都在', !!both)
  await emit(page, { t: 'session_gone', sid })
  const popped = await waitFn(page, () => (document.querySelector('.page--chat') ? null : true), null, 3000)
  check('A7 session_gone 后对话页退回列表', !!popped)

  /* 同一 sid 从列表帧回来（标成 busy：免得被「空闲会话清草稿」顺带清掉，分不清是谁清的）。 */
  await emit(page, { t: 'sessions', list: [{ ...HARNESS_SESSION, busy: true }] })
  const row = await waitFn(page, () => (document.querySelector('.rows .row') ? true : null), null, 3000)
  await page.evaluate(() => {
    const r = document.querySelector('.rows .row')
    if (r) r.click()
  })
  const reopened = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 3000)
  await sleep(150)
  const left = await page.evaluate(() => ({ draft: document.querySelectorAll('.mx-draft').length, todo: document.querySelectorAll('.mx-todo').length }))
  check('A7 session_gone 清掉草稿与待办：同一 sid 重开后不带回来', !!row && !!reopened && left.draft === 0 && left.todo === 0, JSON.stringify(left))
}

/** A7c：成员条目 gone（主对话被删）→ 该成员的草稿与待办一并清掉。 */
async function runMemberGone(page) {
  const sid = 's1'
  const mid = 'm_live'
  const member = (id, name) => ({ id, parentSid: sid, parentName: 'Deva', name, origin: 'created', personaId: 'general', runtime: { state: 'idle' } })
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind', 'members'] })
  await emit(page, { t: 'plus_members', rev: 1, members: [member(mid, '后端')] })
  const pill = await waitFn(page, () => (document.querySelector('.mx-members__pill') ? true : null), null, 3000)
  check('A7 成员能力 + 快照后出现成员入口', !!pill)
  const openMember = async () => {
    await page.evaluate(() => {
      const b = document.querySelector('.mx-members__pill')
      if (b) b.click()
    })
    await waitFn(page, () => (document.querySelector('dialog.sheet .mx-members__row') ? true : null), null, 3000)
    await page.evaluate(() => {
      const b = document.querySelector('dialog.sheet .mx-members__row')
      if (b) b.click()
    })
    return waitFn(page, () => (document.querySelector('.page--chat .mx-memberhead') ? true : null), null, 3000)
  }
  const inMember = await openMember()
  await emit(page, { t: 'plus_chat_stream', sid: mid, mid: 'turn_m', rev: 1, k: 'delta', text: '成员在写' })
  await emit(page, {
    t: 'plus_chat_todos',
    sid: mid,
    state: { active: { id: 'tm', title: 'x', items: [{ content: '一项', status: 'in_progress' }], createdAt: 1, updatedAt: 1 } }
  })
  const onMember = await waitFn(page, () => (document.querySelector('.mx-draft') && document.querySelector('.mx-todo') ? true : null), null, 3000)
  check('A7 成员会话页显示草稿与待办', !!inMember && !!onMember)

  await emit(page, { t: 'plus_members_delta', rev: 2, changed: [], gone: [mid] })
  const popped = await waitFn(page, () => (document.querySelector('.page--chat .mx-memberhead') ? null : true), null, 3000)
  check('A7 成员 gone 后退出成员会话页', !!popped)

  /* 同一 id 的成员再回来：重开成员会话，不能带着旧草稿 / 旧待办。 */
  await emit(page, { t: 'plus_members', rev: 3, members: [member(mid, '后端')] })
  await waitFn(page, () => (document.querySelector('.mx-members__pill') ? true : null), null, 3000)
  const backIn = await openMember()
  await sleep(150)
  const left = await page.evaluate(() => ({ draft: document.querySelectorAll('.mx-draft').length, todo: document.querySelectorAll('.mx-todo').length }))
  check('A7 成员 gone 清掉该成员的草稿与待办（同一 id 重开后不带回来）', !!backIn && left.draft === 0 && left.todo === 0, JSON.stringify(left))
}

/** A8：只声明 `chat` 不声明 `rewind` 时，回滚 / 删除入口不出现（只留压缩与撤回）。 */
async function runNoRewind(page) {
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat'] })
  await sleep(200)
  const hasActs = await page.evaluate(() => !!document.querySelector('.mx-acts__open'))
  await page.evaluate(() => {
    const b = document.querySelector('.mx-acts__open')
    if (b) b.click()
  })
  const menu = await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2000)
  const mt = (await dialogText(page)) || ''
  check(
    'A8 只声明 chat 不声明 rewind：菜单没有回滚 / 删除，只留压缩与撤回',
    !!hasActs && !!menu && !mt.includes('回滚到某一轮') && !mt.includes('删除消息') && mt.includes('压缩历史') && mt.includes('撤回待送达消息'),
    mt.replace(/\n/g, ' | ')
  )
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
  await waitFn(page, () => (document.querySelector('.mx-acts__open') ? true : null), null, 3000)
}

/** A2：brief 档过程块全藏、只剩正文。 */
async function runBriefLevel(page) {
  const sid = 's1'
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_b', rev: 1, k: 'delta', think: '想了很久' })
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_b', rev: 2, k: 'delta', tool: { id: 'tb', name: 'Bash', args: {}, command: 'echo hi', status: 'ok' } })
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_b', rev: 3, k: 'delta', text: '只剩正文' })
  const ok = await waitFn(
    page,
    () => {
      const d = document.querySelector('.mx-draft')
      return d && (d.innerText || '').includes('只剩正文') ? true : null
    },
    null,
    3000
  )
  const info = await page.evaluate(() => {
    const d = document.querySelector('.mx-draft')
    return {
      items: d ? d.querySelectorAll('.mx-dl__item').length : -1,
      text: d ? d.innerText || '' : '',
      thinking: d ? d.innerText.includes('已思考') : null,
      tool: d ? d.innerText.includes('已运行') : null
    }
  })
  check('A2 brief 档：草稿正文照常显示', !!ok, JSON.stringify(info))
  check('A2 brief 档：思考 / 工具过程块全藏（.mx-dl__item = 0，无「已思考 / 已运行」）', info.items === 0 && info.thinking === false && info.tool === false, JSON.stringify(info))
}

/** A（all 档）开头：先断言过程块确实渲染（与 brief 档成对）。 */
async function runAllLevelHead(page) {
  const sid = 's1'
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_a', rev: 1, k: 'delta', think: '想一想' })
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_a', rev: 2, k: 'delta', tool: { id: 'ta', name: 'Bash', args: {}, command: 'echo hi', status: 'ok', summary: 'hi' } })
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_a', rev: 3, k: 'delta', text: '正文也来了' })
  const ok = await waitFn(
    page,
    () => {
      const d = document.querySelector('.mx-draft')
      return d && (d.innerText || '').includes('正文也来了') ? true : null
    },
    null,
    3000
  )
  const info = await page.evaluate(() => {
    const d = document.querySelector('.mx-draft')
    return {
      items: d ? d.querySelectorAll('.mx-dl__item').length : -1,
      thinking: d ? (d.innerText || '').includes('已思考') : false,
      tool: d ? (d.innerText || '').includes('已运行') : false
    }
  })
  check('A2 all 档：思考块与工具块各一行（.mx-dl__item = 2）', !!ok && info.items === 2 && info.thinking && info.tool, JSON.stringify(info))
  /* 换一轮 mid，草稿从头起（上一轮残留不留在新草稿里）。 */
  await emit(page, { t: 'plus_chat_stream', sid, mid: 'turn_a2', rev: 4, k: 'delta', text: '新一轮' })
  const fresh = await waitFn(
    page,
    () => {
      const d = document.querySelector('.mx-draft')
      const t = d ? d.innerText || '' : ''
      return t.includes('新一轮') && !t.includes('正文也来了') ? t : null
    },
    null,
    3000
  )
  check('A1 换 mid（新一轮）草稿从头起，不带上一轮内容', !!fresh, fresh || '')
}

async function runHarness(browser, width) {
  const { page, errors, chat } = await openHarness(browser, width, 'all')
  try {
    check(`W${width} A 打开对话页（真实帧 harness）`, !!chat)
    const hasActs = await waitFn(page, () => (document.querySelector('.mx-acts__open') ? true : null), null, 4000)
    check(`W${width} A caps 含 chat/rewind 后标题栏出现会话操作入口`, !!hasActs)
    await runAllLevelHead(page)
    await runStream(page)
    await runTodos(page)
    const ov = await overflow(page)
    check(`W${width} A 对话页（草稿 / 待办胶囊）无横向溢出`, ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)
    await runActs(page)
    await runCapsRevoke(page)
    await runNoRewind(page)
    await runLiveReset(page)
    await runResetFailure(page)
    await runSessionCleanup(page)
    await runMemberGone(page)
    check(`W${width} A 真实帧页无 pageerror`, errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }

  const b = await openHarness(browser, width, 'brief')
  try {
    check(`W${width} A brief 档页打开对话`, !!b.chat)
    await runBriefLevel(b.page)
    check(`W${width} A brief 档页无 pageerror`, b.errors.length === 0, b.errors.join(' | '))
  } finally {
    await b.page.close().catch(() => {})
  }
}

/* ── B mock 预览 ──────────────────────────────────────────────────────────── */
async function runMock(browser, width) {
  const { page, errors } = await mkPage(browser, width)
  await setLevelOnNewDocument(page, 'all')
  try {
    await page.goto(BASE + '/?mock=1#o=mock-desk.mock-main', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    check(`W${width} B mock 主对话打开`, !!chat)
    const acts = await waitFn(page, () => (document.querySelector('.mx-acts__open') ? true : null), null, 5000)
    check(`W${width} B mock 主对话有会话操作入口`, !!acts)

    await page.type('.cmp__input', '测试流式回复')
    await sleep(100)
    const sendOk = await page.evaluate(() => {
      const b = document.querySelector('.cmp__go')
      if (!b || b.classList.contains('is-stop') || b.classList.contains('is-off')) return false
      b.click()
      return true
    })
    check(`W${width} B 输入并点发送`, sendOk)

    /* 回合进行中：待办胶囊 + 草稿（思考 / 工具 / 正文）。 */
    const todoSeen = await waitFn(page, () => (document.querySelector('.mx-todo') ? true : null), null, 1500)
    check(`W${width} B 回合进行中出现待办胶囊`, !!todoSeen)
    const draftText = await waitFn(
      page,
      () => {
        const d = document.querySelector('.mx-draft')
        const t = d ? d.innerText || '' : ''
        return t.includes('这是一段 mock 流式回复') ? { t, items: d.querySelectorAll('.mx-dl__item').length } : null
      },
      null,
      6000
    )
    check(`W${width} B 草稿逐帧出现思考 / 工具 / 正文`, !!draftText && draftText.items === 2 && draftText.t.includes('已思考') && draftText.t.includes('已运行'), JSON.stringify(draftText && { items: draftText.items }))

    /* 回合结束：草稿收成历史消息、待办收起。 */
    const settled = await waitFn(
      page,
      () => {
        const d = document.querySelector('.mx-draft')
        const todo = document.querySelector('.mx-todo')
        const msgs = document.querySelector('.msgs')
        const t = msgs ? msgs.innerText || '' : ''
        return !d && !todo && t.includes('这是一段 mock 流式回复') ? true : null
      },
      null,
      7000
    )
    check(`W${width} B 回合结束草稿落成历史消息、待办胶囊收起`, !!settled)

    /* mock 里的会话操作：回滚 → 应用 → 撤销 → 删除 → 压缩 → 撤回。 */
    const openMenu = async () => {
      await page.evaluate(() => {
        const b = document.querySelector('.mx-acts__open')
        if (b) b.click()
      })
      return waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2500)
    }
    const waitToast = (text) =>
      waitFn(
        page,
        (w) => {
          const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes(w))
          return el ? el.innerText || '' : null
        },
        text,
        4000
      )

    await openMenu()
    await clickTextSel(page, 'dialog.sheet button', '回滚到某一轮')
    const turnN = await waitFn(page, () => document.querySelectorAll('dialog.sheet .mx-acts__turn').length || null, null, 4000)
    check(`W${width} B mock 回滚列表列出轮次`, !!turnN && turnN >= 2, `count=${turnN}`)
    await page.evaluate(() => {
      const b = document.querySelector('dialog.sheet .mx-acts__turn')
      if (b) b.click()
    })
    const filesN = await waitFn(page, () => document.querySelectorAll('dialog.sheet .mx-acts__file').length || null, null, 4000)
    check(`W${width} B mock 回滚详情列出文件`, !!filesN && filesN >= 1, `count=${filesN}`)
    await clickTextSel(page, 'dialog.sheet .mx-acts__actions .btn', '代码和对话')
    const t1 = await waitToast('已回滚')
    check(`W${width} B mock 回滚成功 toast「已回滚」`, !!t1, t1 || '')
    const sheetClosed = await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 3000)
    check(`W${width} B mock 回滚后弹层关闭`, !!sheetClosed)

    await openMenu()
    await clickTextSel(page, 'dialog.sheet button', '回滚到某一轮')
    const undoBtn = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-acts__undo') ? true : null), null, 4000)
    check(`W${width} B mock 回滚后列表出现「撤销上次回滚」`, !!undoBtn)
    if (undoBtn) {
      await page.evaluate(() => {
        const b = document.querySelector('dialog.sheet .mx-acts__undo')
        if (b) b.click()
      })
      const t2 = await waitToast('已撤销回滚')
      check(`W${width} B mock 撤销回滚成功`, !!t2, t2 || '')
    }
    await closeDialog(page)
    await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)

    await openMenu()
    await clickTextSel(page, 'dialog.sheet button', '删除消息')
    const pickN = await waitFn(page, () => document.querySelectorAll('dialog.sheet .mx-acts__pick').length || null, null, 4000)
    check(`W${width} B mock 删除屏列出可删的轮`, !!pickN && pickN >= 2, `count=${pickN}`)
    if (pickN) {
      await page.evaluate(() => {
        const b = document.querySelector('dialog.sheet .mx-acts__pick')
        if (b) b.click()
      })
      await sleep(150)
      await page.evaluate(() => {
        const b = document.querySelector('dialog.sheet .mx-acts__actions .btn')
        if (b) b.click()
      })
      const t3 = await waitToast('已删除 1 轮')
      check(`W${width} B mock 删除一轮成功`, !!t3, t3 || '')
    }
    await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)

    await openMenu()
    await clickTextSel(page, 'dialog.sheet button', '压缩历史')
    const t4 = await waitToast('历史已压缩')
    check(`W${width} B mock 压缩成功 toast「历史已压缩」`, !!t4, t4 || '')
    await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)

    /* 撤回（mock）：回合进行中再插一条成为「待送达」，再从动作菜单撤回取回文本（回合正常收尾后待送达已清空，撤不回）。 */
    const clickSend = () =>
      page.evaluate(() => {
        const b = document.querySelector('.cmp__go')
        if (!b || b.classList.contains('is-stop') || b.classList.contains('is-off') || b.disabled) return false
        b.click()
        return true
      })
    await page.type('.cmp__input', '先发一条')
    await sleep(80)
    await clickSend()
    await waitFn(page, () => (document.querySelector('.cmp__go.is-stop') ? true : null), null, 3000)
    await page.type('.cmp__input', '待送达的那句')
    await sleep(80)
    await clickSend()
    await waitFn(page, () => (document.querySelector('.mx-ins') ? true : null), null, 1500)
    await openMenu()
    await clickTextSel(page, 'dialog.sheet button', '撤回待送达消息')
    const taken = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-acts__taken-text') ? true : null), null, 4000)
    const tk = (await dialogText(page)) || ''
    check(`W${width} B mock 撤回取回待送达文本`, !!taken && tk.includes('待送达的那句'), tk.replace(/\n/g, ' | '))
    await closeDialog(page)
    await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)

    const ov = await overflow(page)
    check(`W${width} B mock 对话页无横向溢出`, ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)
    check(`W${width} B mock 页无 pageerror`, errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── B2 流式草稿增长时的贴底滚动（mock 主对话，390×844） ───────────────────── */
/** 挂 16ms 采样器：记录 `.msgs` 的 scrollHeight / clientHeight / scrollTop / gap 与草稿文字长度。 */
function startScrollTrace(page) {
  return page.evaluate(() => {
    window.__trace = []
    const el = document.querySelector('.msgs')
    if (!el) return false
    const t0 = performance.now()
    window.__timer = setInterval(() => {
      const d = document.querySelector('.mx-draft')
      window.__trace.push({
        t: Math.round(performance.now() - t0),
        sh: el.scrollHeight,
        ch: el.clientHeight,
        st: Math.round(el.scrollTop * 100) / 100,
        gap: Math.round((el.scrollHeight - el.clientHeight - el.scrollTop) * 100) / 100,
        draft: d ? (d.innerText || '').length : -1
      })
    }, 16)
    return true
  })
}
/** 增长点（scrollHeight 变大）与每个增长点落定后的 gap（到下一次增长前的最小 gap）。 */
function growthSettle(trace) {
  const growth = []
  for (let i = 1; i < trace.length; i++) if (trace[i].sh > trace[i - 1].sh) growth.push(i)
  return growth.map((gi, k) => {
    const end = k + 1 < growth.length ? growth[k + 1] : trace.length
    let min = Infinity
    for (let j = gi; j < end; j++) if (trace[j].gap < min) min = trace[j].gap
    return { sh: trace[gi].sh, draft: trace[gi].draft, settleGap: min }
  })
}
/**
 * 流式草稿（思考 / 工具行 / 正文）不在 history 里：每帧增量都必须靠 `ext.followKey` 触发同一套贴底规则。
 * 用例关掉浏览器的滚动锚定（`overflow-anchor: none`），免得锚定把「贴底逻辑没触发」掩盖掉。
 *   F1 一直在底部：草稿每次增长 + 回合收尾后 gap<2；
 *   F2 用户手动上滑后：后续增长与正文到达都不抢滚；
 *   F3 prefers-reduced-motion：直接跳到底，全程没有平滑滚动的中间帧（gap 始终 <2）。
 */
async function runMockFollow(browser) {
  const open = async ({ reducedMotion = false } = {}) => {
    const { page, errors } = await mkPage(browser, 390)
    if (reducedMotion) await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    await setLevelOnNewDocument(page, 'all')
    await page.goto(BASE + '/?mock=1#o=mock-desk.mock-main', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    await sleep(1200)
    await page.addStyleTag({ content: '.msgs{overflow-anchor:none}' })
    return { page, errors, chat }
  }
  const send = async (page) => {
    await page.type('.cmp__input', '测一下贴底滚动')
    await sleep(80)
    return page.evaluate(() => {
      const b = document.querySelector('.cmp__go')
      if (!b || b.classList.contains('is-stop') || b.classList.contains('is-off')) return false
      b.click()
      return true
    })
  }
  const settled = (page) =>
    waitFn(
      page,
      () => {
        const d = document.querySelector('.mx-draft')
        const m = document.querySelector('.msgs')
        return !d && m && (m.innerText || '').includes('这是一段 mock 流式回复') ? true : null
      },
      null,
      9000
    )
  const stopTrace = (page) =>
    page.evaluate(() => {
      clearInterval(window.__timer)
      return window.__trace
    })

  /* F1 一直在底部：每次增长后贴底 */
  {
    const { page, errors, chat } = await open()
    try {
      check('F1 贴底用例：mock 对话页打开', !!chat)
      check('F1 贴底用例：挂上滚动采样', await startScrollTrace(page))
      check('F1 贴底用例：发送消息', await send(page))
      check('F1 贴底用例：回合结束', !!(await settled(page)))
      await sleep(500)
      const trace = await stopTrace(page)
      const grows = growthSettle(trace)
      const draftGrows = grows.filter((g) => g.draft >= 0)
      const draftWorst = Math.max(...draftGrows.map((g) => g.settleGap))
      const worst = Math.max(...grows.map((g) => g.settleGap))
      check('F1 贴底用例：流式草稿有多次增长（思考 / 工具 / 正文）', draftGrows.length >= 4, `draft=${draftGrows.length} all=${grows.length}`)
      // 草稿每次增长落定后都贴到底（gap<2）。发出消息那次增长离第一帧草稿只有 200ms，平滑滚动可能差最后一帧就被下一帧接上，故整体只要求 gap≤2。
      check(
        'F1 在底部时每次增长后贴底（草稿每次增长落定 gap<2）',
        draftGrows.length >= 4 && draftWorst < 2,
        `draftWorst=${draftWorst} gaps=${JSON.stringify(grows.map((g) => g.settleGap))}`
      )
      check('F1 增长之间没有被甩开（每次增长落定 gap≤2）', grows.length >= 5 && worst <= 2, `worst=${worst}`)
      const last = trace[trace.length - 1]
      check('F1 回合收尾（正文进 history）后仍贴底', last.gap < 2, `gap=${last.gap}`)
      check('F1 贴底用例：无 pageerror', errors.length === 0, errors.join(' | '))
    } finally {
      await page.close().catch(() => {})
    }
  }
  /* F2 用户手动上滑后不再跟随 */
  {
    const { page, errors } = await open()
    try {
      check('F2 上滑用例：发送消息', await send(page))
      const hasDraft = await waitFn(page, () => (document.querySelector('.mx-draft') ? true : null), null, 3000)
      check('F2 上滑用例：草稿出现', !!hasDraft)
      await sleep(150)
      const up = await page.evaluate(() => {
        const el = document.querySelector('.msgs')
        // 先 touchstart（手指一动就不再算自动滚动），再上滑 400px 离开底部。
        el.dispatchEvent(new Event('touchstart', { bubbles: true }))
        el.scrollTop = el.scrollTop - 400
        return { st: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop }
      })
      check('F2 上滑用例：手动上滑离开底部', up.gap > 100, JSON.stringify(up))
      check('F2 上滑用例：回合结束', !!(await settled(page)))
      await sleep(500)
      const end = await page.evaluate(() => {
        const el = document.querySelector('.msgs')
        return { st: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop }
      })
      check(
        'F2 用户上滑后流式增长与正文到达都不抢滚',
        end.gap > 100 && end.st <= up.st + 20,
        JSON.stringify({ up, end })
      )
      check('F2 上滑用例：无 pageerror', errors.length === 0, errors.join(' | '))
    } finally {
      await page.close().catch(() => {})
    }
  }
  /* F3 prefers-reduced-motion 直接跳到底 */
  {
    const { page, errors } = await open({ reducedMotion: true })
    try {
      check('F3 reduced-motion 用例：挂上滚动采样', await startScrollTrace(page))
      check('F3 reduced-motion 用例：发送消息', await send(page))
      check('F3 reduced-motion 用例：回合结束', !!(await settled(page)))
      await sleep(400)
      const trace = await stopTrace(page)
      const maxGap = Math.max(...trace.map((s) => s.gap))
      check('F3 prefers-reduced-motion 直接跳到底（全程无平滑中间帧 gap>2）', trace.length > 0 && maxGap < 2, `maxGap=${maxGap}`)
      check('F3 reduced-motion 用例：无 pageerror', errors.length === 0, errors.join(' | '))
    } finally {
      await page.close().catch(() => {})
    }
  }
}

/**
 * F4 空头像判据：流式草稿期间任何时刻都不存在「有头像但 `ga__col` 里没内容」的 `.ga` 组。
 * 场景：`mock-chat-blocks`（带思考 / 工具过程行的会话），全部消息档位；回合进行中草稿反复重画
 * （思考 → 工具 → 正文），原版「三点」与二开草稿之间每切换一次都可能漏出空组。
 * 检查挂在 MutationObserver（DOM 每次变化）+ rAF（每帧）上，`.ga__col` 高度 < 1 即算无内容。
 */
async function runMockAvatar(browser) {
  const { page, errors } = await mkPage(browser, 390)
  try {
    await setLevelOnNewDocument(page, 'all')
    await page.goto(BASE + '/?mock=1#o=mock-desk.mock-chat-blocks', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    check('F4 空头像用例：mock 对话页打开', !!chat)
    await sleep(600)
    /* mock 主对话一开始标成进行中：先停掉回到空闲，再发一条自己的消息看完整一轮。 */
    await page.evaluate(() => {
      const b = document.querySelector('.cmp__go.is-stop')
      if (b) b.click()
    })
    await sleep(600)
    const armed = await page.evaluate(() => {
      const msgs = document.querySelector('.msgs')
      if (!msgs) return false
      const out = { bad: [], checks: 0, drafts: 0 }
      window.__ava = out
      const check = () => {
        out.checks++
        if (document.querySelector('.mx-draft')) out.drafts++
        for (const g of msgs.querySelectorAll('.ga')) {
          if (!g.querySelector('.ava')) continue
          const col = g.querySelector(':scope > .ga__col')
          const h = col ? col.getBoundingClientRect().height : -1
          if (h < 1) {
            out.bad.push({ h: Math.round(h * 10) / 10, cls: g.className, html: g.outerHTML.replace(/\s+/g, ' ').slice(0, 220) })
          }
        }
      }
      window.__avaObs = new MutationObserver(check)
      window.__avaObs.observe(msgs, { subtree: true, childList: true, characterData: true, attributes: true })
      const loop = () => {
        check()
        window.__avaRaf = requestAnimationFrame(loop)
      }
      window.__avaRaf = requestAnimationFrame(loop)
      check()
      return true
    })
    check('F4 空头像用例：挂上逐帧检查（DOM 变化 + rAF）', armed)
    await page.type('.cmp__input', '测空头像')
    await sleep(60)
    const sent = await page.evaluate(() => {
      const b = document.querySelector('.cmp__go')
      if (!b || b.classList.contains('is-off') || b.classList.contains('is-stop')) return false
      b.click()
      return true
    })
    check('F4 空头像用例：发送消息', sent)
    const done = await waitFn(
      page,
      () => {
        const d = document.querySelector('.mx-draft')
        const b = document.querySelector('.cmp__go')
        return !d && b && !b.classList.contains('is-stop') ? true : null
      },
      null,
      9000
    )
    await sleep(300)
    const res = await page.evaluate(() => {
      cancelAnimationFrame(window.__avaRaf)
      if (window.__avaObs) window.__avaObs.disconnect()
      return { bad: window.__ava.bad, checks: window.__ava.checks, drafts: window.__ava.drafts }
    })
    check(
      'F4 空头像用例：回合跑完、草稿阶段被采到',
      !!done && res.drafts > 0 && res.checks > 10,
      JSON.stringify({ done: !!done, drafts: res.drafts, checks: res.checks })
    )
    check(
      'F4 任何时刻都不存在「有头像但 ga__col 内无内容」的组',
      res.bad.length === 0,
      res.bad.length ? `${res.bad.length} 次，如 ${JSON.stringify(res.bad[0])}` : `checks=${res.checks}`
    )
    check('F4 空头像用例：无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── 反向注入（改磁盘文件，跑完还原） ─────────────────────────────────────── */
/** 被改过的源文件原文（还原用；一次 --break 可能改多处 / 多个文件）。 */
let orig = []
function patchFile(file, re, to) {
  const cur = fs.readFileSync(file, 'utf8')
  if (!re.test(cur)) throw new Error(`反向注入锚点未命中：${path.basename(file)} 无 ${re}`)
  if (!orig.some((o) => o.file === file)) orig.push({ file, text: cur })
  // 带 /g 的正则 test 会推进 lastIndex，replace 前重置一次。
  re.lastIndex = 0
  fs.writeFileSync(file, cur.replace(re, to))
}
function patchDisk() {
  if (BREAK === 'dup-rev') patchFile(DRAFT, DRAFT_REV_RE, 'if (false) return cur')
  else if (BREAK === 'no-level-filter') {
    patchFile(DRAFT_REPLY, DRAFT_VISIBLE_RE, 'draftMessage(draft, level, () => true)')
    patchFile(DRAFT_REPLY, DRAFT_PART_RE, "renderDisplayPart(p, { level: 'all', expand })")
  } else if (BREAK === 'no-live-reset') patchFile(DRAFT, DRAFT_AFTER_LIVE_RE, 'return draft')
  else if (BREAK === 'no-fail-pending-chat') patchFile(PLUS_REAL, FAIL_PENDING_CHAT_RE, '$1if (this.pendingChatActs.size >= 0) return')
  else if (BREAK === 'no-rewind-gate') patchFile(CHAT_ACTS, REWIND_GATE_RE, '{true && (')
  else if (BREAK === 'no-draft-follow') patchFile(PLUS_BRIDGE, FOLLOW_KEY_RE, 'void 0')
  else if (BREAK === 'empty-avatar') {
    patchFile(CHAT_TSX, /const showDots = typing && !ext\?\.dotsHidden/, 'const showDots = typing')
    patchFile(PLUS_CSS, /(\.mx \.mx-todo \{)/, '.mx .msgs:has(.mx-draft) .bb--dots { display: none; }\n$1')
  }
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

/**
 * 每个 --break 对应「必须变红的那条断言」（id 前缀）与说明。
 * `run` 是喂给页面的那一段用例：断点只让其中一条（或几条）变红，其余仍应正常走完。
 */
const BREAK_CASES = {
  'dup-rev': {
    level: 'all',
    run: (page) => runStream(page),
    red: 'A1 重复 rev 帧丢弃',
    say: '破坏 rev 守卫后重复 rev 断言确变红'
  },
  'no-level-filter': {
    level: 'brief',
    run: (page) => runBriefLevel(page),
    red: 'A2 brief 档：思考 / 工具过程块全藏',
    say: '去掉 partVisible 过滤后 brief 档隐藏断言确变红'
  },
  'no-live-reset': {
    level: 'all',
    run: (page) => runLiveReset(page),
    red: 'A6 整轮 live 帧后：草稿气泡消失',
    say: 'draftAfterLive 原样返回后整轮 live 替换断言确变红'
  },
  'no-fail-pending-chat': {
    level: 'all',
    run: (page) => runResetFailure(page),
    red: 'A7 重连时在途会话动作按失败收口',
    say: 'failPendingChatActs 空实现后在途动作失败收口断言确变红'
  },
  'no-rewind-gate': {
    level: 'all',
    run: (page) => runNoRewind(page),
    red: 'A8 只声明 chat 不声明 rewind',
    say: '不按 rewind 能力位收口后回滚入口隐藏断言确变红'
  },
  'no-draft-follow': {
    mock: true,
    red: 'F1 在底部时每次增长后贴底',
    say: '去掉 ext.followKey 后流式草稿增长的贴底断言确变红'
  },
  'empty-avatar': {
    mock: true,
    avatar: true,
    red: 'F4 任何时刻都不存在「有头像但 ga__col 内无内容」的组',
    say: '只藏三点不撤头像后空头像断言确变红'
  }
}

async function runBreak(browser) {
  const c = BREAK_CASES[BREAK]
  if (c.avatar) await runMockAvatar(browser)
  else if (c.mock) await runMockFollow(browser)
  else {
    const { page, errors, chat } = await openHarness(browser, 390, c.level)
    try {
      check(`break ${BREAK} 注入生效：对话页打开`, !!chat)
      await c.run(page)
      check(`break ${BREAK} 无 pageerror`, errors.length === 0, errors.join(' | '))
    } finally {
      await page.close().catch(() => {})
    }
  }
  const red = results.find((r) => r.id.startsWith(c.red))
  const ok = !!red && !red.good
  console.log(ok ? `\n[qa] 反向通过：${c.say}` : `\n[qa] 反向失败：${c.red} 仍绿（注入没生效？）`)
  process.exitCode = ok ? 0 : 1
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
  if (BREAK) patchDisk()
  startServer()
  const up = await waitServer(45000)
  if (!up) {
    console.error('[qa] dev server 未就绪，日志尾部：\n' + serverLog.slice(-4000))
    stopServer()
    restoreDisk()
    cleanup()
    process.exit(1)
  }
  try {
    browser = await launchQaBrowser(puppeteer, {
      label: 'check-121-mobile-chat',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu', '--lang=zh-CN'],
      viewport: { width: 390, height: 844 }
    })
    if (BREAK) await runBreak(browser)
    else {
      for (const width of [390, 320]) await runHarness(browser, width)
      await runMock(browser, 390)
      await runMockFollow(browser)
      await runMockAvatar(browser)
    }
  } catch (e) {
    console.error('判据崩了：', e && e.stack ? e.stack : e)
    infraError = true
    process.exitCode = 1
  } finally {
    if (browser) await browser.close().catch(() => {})
    stopServer()
    restoreDisk()
    cleanup()
  }
  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)
  if (!BREAK) process.exit(infraError ? 1 : fail > 0 ? 1 : 0)
  else process.exit(infraError ? 1 : process.exitCode || 0)
}

process.on('exit', () => {
  stopServer()
  restoreDisk()
  cleanup()
})

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
