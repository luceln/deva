/**
 * #121 阶段 2 手机端输入框能力判据（`mobile/` 通用接缝 + `mobile-plus/` 引用 / `/` 指令 / `@` 提及 / 插入胶囊 / 退回）。
 *
 * 判据覆盖：
 *   A 真实帧路径（`plus-harness.html#o=harness-desk.s1`，`plus_caps.features` 含 `chat` / `rewind` / `members`）：
 *   A1 长按一条消息 → 「复制 / 引用」菜单 → 引用进引用条（`.cmp__quote`）→ 只有引用也能发；
 *      发出的 `send` 帧文本是 `> 引用\n\n正文`（`shared/quote.ts` 的 `withQuote`），发完引用条与正文清空。
 *   A2 引用条点 ✕ 取消引用，之后发的是纯正文。
 *   A3 `/` 指令联想：只在整条输入框只有这个词时给候选（`/compact`、`/rewind`）；采纳写回 `/compact `；
 *      `/compact` 照常发 `send` 帧；`/rewind` 是本地指令，唤出回滚面板（发 `rewind-list`、不发 `send`、清空输入框）；
 *      回合进行中（busy）`/rewind` 不发送也不清空，原样留在输入框。
 *   A4 `@` 提及联想：第一项「新建成员」、其后本对话成员（标「成员」），前缀过滤（`@后` → 只剩「后端」），
 *      采纳写回 `@后端 `；用户消息里的引用段（`.mx-utext__quote`）与 `@名字`（`.mx-mention`）按 `renderUserText` 渲染。
 *   A5 待送达插入胶囊（`plus_chat_inserts`）：整份快照出现 / 多条计数 / 「撤回」发 `withdraw`、回执后正文放回输入框；
 *      #286：回执带 `uid` 时附件放回输入框待发列表（再次发送沿用同一 uid、发完附件条清空）；旧电脑端不带 `uid`
 *      只给中性提示（非错误样式）。`pending: []` 后胶囊收起。
 *   A6 退回输入框（`plus_chat_returned`）：正文排在已有草稿之前、中间空一行；#286：退回帧只有附件名（无 uid）
 *      时用中性提示说明（非错误样式）。
 *   A7 能力收回（`plus_caps` 不再含 `chat`）：输入框回到原版（不再有 `/` 联想、不受二开草稿控制）。
 *   A8 回合进行中（busy）带附件的消息照常发出：不再被拦（无「带附件的消息请等这一轮结束」toast），`send` 帧带附件 id，
 *      输入框清空；待送达插入胶囊只有附件时显示附件名、带文字时显示回形针计数。
 *   S #287 输入框上方「正在处理」状态行（390 / 320 两个宽度都量）：主对话 `session.status` 进行中显示状态行；
 *      固定单行（高度 = 行高 = 28px、nowrap）、长任务省略号截断（nowrap / overflow hidden / ellipsis / min-width 0）、
 *      耗时不换行不被挤成竖排（flex none、单行高、有宽度）、不撑出横向溢出；主对话 + 忙着的成员并发聚合成
 *      「处理中 2 项」；主对话这一轮结束只剩成员任务；全部结束整行移除；旧电脑端 `session` 不带 `status` 不显示。
 *   B mock 预览（`?mock=1#o=mock-desk.mock-main`）：长按引用 → 发送后消息里出现引用块；回合进行中插一句出现插入胶囊、
 *      送达前不占对话流气泡；点停止后插入消息退回输入框、发件箱里这条跟着撤掉（不留「消息没有送达」）；
 *      `/rewind` 打开回滚面板；无 pageerror、无横向溢出。
 *   S2 mock 主对话状态行（#287，390 / 320）：初始状态取最近一条用户消息（不再写死旧样例）、停止后状态行移除、
 *      发一条超长消息后状态行显示这条消息且单行不换行、回合结束状态行移除。
 *   C mock 回合进行中插入带附件的消息：不弹拦截 toast、出现带附件名的待送达胶囊、输入框清空、outbox 对上回执
 *      （历史里出现带附件的用户消息，无乐观气泡 / 失败态），回合收尾胶囊收起。
 *
 * ## 反向注入（`--break=…`）
 *   no-quote-compose     `PlusComposer` 的 `compose` 不拼引用（原样返回正文）→ A1 引用随正文发出的断言必须变红。
 *   no-mention           `buildMentionables` 恒返回空 → A4 `@` 提及断言必须变红。
 *   no-rewind-cmd        `submit` 不认 `/rewind` → A3 `/rewind` 唤出回滚面板的断言必须变红。
 *   no-insert-capsule    不渲染 `InsertCapsule` → A5 插入胶囊断言必须变红。
 *   no-returned-restore  收到 `plus_chat_returned` 不放回草稿 → A6 退回输入框断言必须变红。
 *   no-busy-attach       把「busy + 附件」拦截注回 `Composer.send` → A8 带附件照常发出的断言必须变红。
 *   insert-optimistic    插入重新按普通消息在对话流里乐观上屏（`chat.tsx` 去掉插入过滤）→ B「未送达前不占气泡」必须变红。
 *   no-returned-attach   #286 撤回回执带 uid 时不再把附件放回输入框待发列表 → A5「附件放回输入框待发列表」必须变红。
 *   status-wrap          #287 `.mx-status__task` 的任务文本允许换行（去掉 nowrap）→ S「状态行固定单行」必须变红。
 *
 * 用法：
 *   node .deva/qa/check-121-mobile-input.cjs
 *   node .deva/qa/check-121-mobile-input.cjs --break=no-quote-compose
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
const PORT = Number(process.env.QA121_INPUT_PORT || 5222)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CFG = path.join(APP, '.qa121-input.tmp.config.ts')
const PLUS_COMPOSER = path.join(APP, 'src', 'mobile-plus', 'features', 'chat', 'PlusComposer.tsx')
const PLUS_BRIDGE = path.join(APP, 'src', 'mobile-plus', 'plus-bridge.tsx')
const COMPOSER = path.join(APP, 'src', 'mobile', 'composer.tsx')
const CHAT = path.join(APP, 'src', 'mobile', 'chat.tsx')
const PLUS_CSS = path.join(APP, 'src', 'mobile-plus', 'plus.css')
/** 判据上传用的临时附件（真实文件，上传走后返回文件名的路径）；跑完删掉。 */
const TMP_ATTACH_NAME = 'qa-attach-report.txt'
const TMP_ATTACH = path.join(require('os').tmpdir(), `deva-qa-${process.pid}-${TMP_ATTACH_NAME}`)

const BREAKS = [
  'no-quote-compose',
  'no-mention',
  'no-rewind-cmd',
  'no-insert-capsule',
  'no-returned-restore',
  'no-busy-attach',
  'insert-optimistic',
  'no-returned-attach',
  'status-wrap'
]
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

function overflow(page) {
  return page.evaluate(() => {
    const de = document.documentElement
    return { sw: de.scrollWidth, cw: de.clientWidth }
  })
}

/* ── harness 帧工具（真实帧路径） ─────────────────────────────────────────── */
const emit = (page, f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
const sentFrames = (page) => page.evaluate(() => ((window.__plusHarness && window.__plusHarness.sent) || []).map((f) => ({ t: f.t, sid: f.sid, text: f.text, act: f.act })))
const sentLen = (page) => page.evaluate(() => (window.__plusHarness && window.__plusHarness.sent ? window.__plusHarness.sent.length : 0))

/** 等 `sent` 里从 `from` 起出现第一个满足 `t === kind` 的帧，返回 { len, frame }。 */
async function nextFrame(page, from, kind, timeout = 4000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const res = await page.evaluate(
      (f, k) => {
        const s = (window.__plusHarness && window.__plusHarness.sent) || []
        for (let i = f; i < s.length; i++) if (s[i] && s[i].t === k) return { len: s.length, frame: s[i] }
        return null
      },
      from,
      kind
    )
    if (res) return res
    await sleep(40)
  }
  return null
}

const actResult = (page, rid, result) => emit(page, { t: 'plus_chat_act_result', rid, ...result })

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

const inputValue = (page) => page.evaluate(() => (document.querySelector('.cmp__input') ? document.querySelector('.cmp__input').value : null))
const quoteText = (page) => page.evaluate(() => (document.querySelector('.cmp__quote') ? document.querySelector('.cmp__quote').innerText || '' : null))

/** 清空输入框（全选后 Backspace；走真实键盘事件，React onChange 才认）。 */
async function clearInput(page) {
  await page.evaluate(() => {
    const el = document.querySelector('.cmp__input')
    if (!el) return
    el.focus()
    el.setSelectionRange(0, el.value.length)
  })
  await page.keyboard.press('Backspace')
  await sleep(60)
}

/** 输入框里键入一段文字（先清空）。 */
async function typeInput(page, text) {
  await clearInput(page)
  if (text) await page.type('.cmp__input', text)
  await sleep(80)
}

/** 点发送键（`.cmp__go`，不是停止键也不是置灰态）。返回是否点到了。 */
function clickSend(page) {
  return page.evaluate(() => {
    const b = document.querySelector('.cmp__go')
    if (!b || b.classList.contains('is-stop') || b.classList.contains('is-off') || b.disabled) return false
    b.click()
    return true
  })
}

/** 等这一轮的停止键出现（会话帧可能比输入框晚到）→ 点它 → 等到会话回到空闲（`.cmp__go.is-stop` 消失）。 */
async function stopTurnAndWaitIdle(page, timeout = 6000) {
  const end = Date.now() + timeout
  let clicked = false
  while (Date.now() < end) {
    const st = await page.evaluate(() => {
      const go = document.querySelector('.cmp__go')
      if (!go) return 'loading'
      if (!go.classList.contains('is-stop')) return 'idle'
      if (go.disabled) return 'disabled'
      go.click()
      return 'clicked'
    })
    if (st === 'clicked') {
      clicked = true
      continue
    }
    if (clicked && st === 'idle') return true
    await sleep(100)
  }
  return false
}

/** 长按（电脑浏览器右键）一个元素：派发 pointerdown，等过 LONG_PRESS_MS，再派发 pointerup。 */
async function longPress(page, selector) {
  const ok = await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (!el) return false
    el.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 7, clientX: 120, clientY: 300 }))
    return true
  }, selector)
  if (!ok) return false
  await sleep(620)
  await page.evaluate((sel) => {
    const el = document.querySelector(sel)
    if (el) el.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerId: 7, clientX: 120, clientY: 300 }))
  }, selector)
  return true
}

/** 挂 toast 观察器：记下这之后出现过的每条 toast 文字（toast 会自己消失，事后轮询会漏）。 */
const watchToasts = (page) =>
  page.evaluate(() => {
    window.__toasts = []
    if (window.__toastObs) window.__toastObs.disconnect()
    const scan = () => {
      for (const el of document.querySelectorAll('.toast')) {
        const t = el.innerText || ''
        if (t && !window.__toasts.includes(t)) window.__toasts.push(t)
      }
    }
    window.__toastObs = new MutationObserver(scan)
    window.__toastObs.observe(document.body, { subtree: true, childList: true, characterData: true })
    scan()
  })
const readToasts = (page) =>
  page.evaluate(() => {
    if (window.__toastObs) window.__toastObs.disconnect()
    return window.__toasts || []
  })

const waitToast = (page, text, timeout = 4000) =>
  waitFn(
    page,
    (w) => {
      const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes(w))
      return el ? el.innerText || '' : null
    },
    text,
    timeout
  )

/** #286：等一条 toast 并带回它是不是错误样式（红底 `.toast.is-error`）——附件提示改成中性样式后要断这一点。 */
const waitToastInfo = (page, text, timeout = 4000) =>
  waitFn(
    page,
    (w) => {
      const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes(w))
      return el ? { text: el.innerText || '', error: el.classList.contains('is-error') } : null
    },
    text,
    timeout
  )

/* ── A 真实帧路径 ─────────────────────────────────────────────────────────── */
async function openHarness(browser, width) {
  const { page, errors } = await mkPage(browser, width)
  await page.goto(BASE + '/plus-harness.html#o=harness-desk.s1', { waitUntil: 'domcontentloaded', timeout: 20000 })
  const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
  return { page, errors, chat }
}

/** A1 + A2：长按引用 → 引用条 → 只有引用也能发 → 引用随正文发出 → 取消引用。 */
async function runQuote(page) {
  const sid = 's1'
  /* 长按助手消息（`.ga`）→ 「复制 / 引用」菜单。 */
  const pressed = await longPress(page, '.msgs .ga')
  const menu = await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2500)
  const mt = (await dialogText(page)) || ''
  check('A1 长按一条消息弹出「复制 / 引用」菜单', !!pressed && !!menu && mt.includes('复制') && mt.includes('引用'), mt.replace(/\n/g, ' | '))

  const clicked = await clickTextSel(page, 'dialog.sheet button', '引用')
  const closed = await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)
  const q1 = await waitFn(page, () => {
    const el = document.querySelector('.cmp__quote')
    const t = el ? el.innerText || '' : ''
    return t.includes('你好') ? t : null
  }, null, 2500)
  check('A1 点「引用」后引用条出现（显示被引用消息的纯文字）', !!clicked && !!closed && !!q1, q1 || '')

  /* 只有引用、没写正文：发送键可点，发出的 `send` 帧就是引用块。 */
  let len = await sentLen(page)
  const canQuoteOnly = await clickSend(page)
  const f1 = canQuoteOnly ? await nextFrame(page, len, 'send') : null
  check('A1 只有引用也能发送（send 帧文本是 `> 你好`）', !!f1 && f1.frame.sid === sid && (f1.frame.text || '').trim() === '> 你好', f1 ? JSON.stringify(f1.frame.text) : '未发出 send 帧')
  const cleared1 = await waitFn(page, () => (document.querySelector('.cmp__quote') ? null : true), null, 2500)
  const empty1 = await inputValue(page)
  check('A1 发出后引用条消失、输入框清空', !!cleared1 && empty1 === '', JSON.stringify({ cleared1, empty1 }))

  /* 再引用一次 + 写正文：发出的文本是 `> 你好\n\n正文`。 */
  await longPress(page, '.msgs .ga')
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2500)
  await clickTextSel(page, 'dialog.sheet button', '引用')
  await waitFn(page, () => (document.querySelector('.cmp__quote') ? true : null), null, 2500)
  await typeInput(page, '正文一段')
  len = await sentLen(page)
  const sent2 = await clickSend(page)
  const f2 = sent2 ? await nextFrame(page, len, 'send') : null
  check(
    'A1 引用随正文一起发出（`> 你好\\n\\n正文一段`）',
    !!f2 && (f2.frame.text || '') === '> 你好\n\n正文一段',
    f2 ? JSON.stringify(f2.frame.text) : '未发出 send 帧'
  )
  await waitFn(page, () => (document.querySelector('.cmp__quote') ? null : true), null, 2500)

  /* A2：引用后点 ✕ 取消引用，再发的是纯正文。 */
  await longPress(page, '.msgs .ga')
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2500)
  await clickTextSel(page, 'dialog.sheet button', '引用')
  await waitFn(page, () => (document.querySelector('.cmp__quote') ? true : null), null, 2500)
  const xClicked = await page.evaluate(() => {
    const b = document.querySelector('.cmp__quote-x')
    if (!b) return false
    b.click()
    return true
  })
  const qGone = await waitFn(page, () => (document.querySelector('.cmp__quote') ? null : true), null, 2000)
  check('A2 引用条点 ✕ 取消引用', !!xClicked && !!qGone)
  await typeInput(page, '纯正文')
  len = await sentLen(page)
  const sent3 = await clickSend(page)
  const f3 = sent3 ? await nextFrame(page, len, 'send') : null
  check('A2 取消引用后发的是纯正文（没有 `>` 前缀）', !!f3 && f3.frame.text === '纯正文', f3 ? JSON.stringify(f3.frame.text) : '未发出 send 帧')
}

/** A3：`/` 指令联想 → 采纳 `/compact` → 发出；`/rewind` 唤出回滚面板（不发 send）；busy 时 `/rewind` 原样留着。 */
async function runSlash(page) {
  const sid = 's1'
  await typeInput(page, '/')
  const panel = await waitFn(page, () => {
    const el = document.querySelector('.cmp__suggest')
    return el ? el.innerText || '' : null
  }, null, 2500)
  check('A3 输入 `/` 出现指令联想（标题「指令」，含 /compact 与 /rewind）', !!panel && panel.includes('指令') && panel.includes('/compact') && panel.includes('/rewind'), (panel || '').replace(/\n/g, ' | '))

  /* 正文中间敲 `/`（不是整条输入框只有这个词）：不给指令候选。 */
  await typeInput(page, '看下 /comp')
  await sleep(200)
  const midPanel = await page.evaluate(() => !!document.querySelector('.cmp__suggest'))
  check('A3 `/` 夹在正文中间时不给指令候选（只在整条输入框只有这个词时给）', !midPanel)

  /* 采纳 `/compact`：写回 `/compact `，再点发送发的是 send 帧。 */
  await typeInput(page, '/')
  await waitFn(page, () => (document.querySelector('.cmp__suggest') ? true : null), null, 2500)
  const picked = await clickTextSel(page, '.cmp__suggest-row', '/compact')
  await sleep(120)
  const afterPick = await inputValue(page)
  check('A3 采纳 `/compact` 写回输入框（`/compact `，带一个空格）', !!picked && afterPick === '/compact ', JSON.stringify(afterPick))
  let len = await sentLen(page)
  const sentC = await clickSend(page)
  const fc = sentC ? await nextFrame(page, len, 'send') : null
  check('A3 `/compact` 照常发 send 帧（主进程自己认这个指令）', !!fc && (fc.frame.text || '').trim() === '/compact', fc ? JSON.stringify(fc.frame.text) : '未发出 send 帧')
  await sleep(120)

  /* `/rewind`：本地指令，唤出回滚面板（发 rewind-list），不发 send、清空输入框。 */
  await typeInput(page, '/rewind')
  len = await sentLen(page)
  const sentR = await clickSend(page)
  const act = await nextFrame(page, len, 'plus_chat_act')
  check(
    'A3 `/rewind` 唤出回滚面板（发 rewind-list、不发 send）',
    !!sentR && !!act && act.frame.act && act.frame.act.k === 'rewind-list',
    JSON.stringify(act && act.frame.act)
  )
  const frames = await sentFrames(page)
  const sentAfter = frames.slice(len).some((f) => f.t === 'send')
  check('A3 `/rewind` 没有当成消息发出（无 send 帧）', !sentAfter)
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'rewind-list', data: { turns: [], canUndo: false } })
  const sheet = await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2500)
  const st = (await dialogText(page)) || ''
  check('A3 回滚面板打开（标题「回到检查点」）', !!sheet && st.includes('回到检查点'), st.replace(/\n/g, ' | '))
  const afterR = await inputValue(page)
  check('A3 `/rewind` 处理后输入框清空', afterR === '', JSON.stringify(afterR))
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2000)

  /* 回合进行中（busy）敲 `/rewind`：不打开面板、不发消息、文字原样留着。 */
  const busySession = {
    id: sid,
    title: '测试对话',
    personaId: 'general',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    preview: '你好',
    busy: true,
    waiting: false,
    kind: 'chat'
  }
  await emit(page, { t: 'session', s: busySession })
  await sleep(200)
  await typeInput(page, '/rewind')
  len = await sentLen(page)
  await clickSend(page)
  await sleep(350)
  const busyFrames = (await sentFrames(page)).slice(len)
  const busySheet = await page.evaluate(() => !!document.querySelector('dialog.sheet'))
  const busyVal = await inputValue(page)
  check(
    'A3 回合进行中 `/rewind` 不发送、不开面板、文字原样留着',
    !busyFrames.some((f) => f.t === 'send' || f.t === 'plus_chat_act') && !busySheet && busyVal === '/rewind',
    JSON.stringify({ busyFrames, busySheet, busyVal })
  )
  await clearInput(page)
  await emit(page, { t: 'session', s: { ...busySession, busy: false } })
  await sleep(200)
}

/** A4：`@` 提及候选（成员标「成员」、前缀过滤、采纳写回）+ 用户消息里的引用块与 @ 上色。 */
async function runMention(page) {
  const sid = 's1'
  const member = (id, name, duty) => ({
    id,
    parentSid: sid,
    parentName: 'Deva',
    name,
    duty,
    origin: 'created',
    personaId: 'general',
    runtime: { state: 'idle' }
  })
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind', 'members'] })
  await emit(page, { t: 'plus_members', rev: 1, members: [member('m_backend', '后端', '写后端')] })
  await sleep(250)

  await typeInput(page, '@')
  const panel = await waitFn(page, () => {
    const el = document.querySelector('.cmp__suggest')
    return el ? el.innerText || '' : null
  }, null, 2500)
  const rows = await page.evaluate(() => [...document.querySelectorAll('.cmp__suggest-row')].map((e) => e.innerText || ''))
  check(
    'A4 输入 `@` 出现提及联想（「请成员协助」：新建成员在前、本对话成员标「成员」）',
    !!panel && panel.includes('请成员协助') && rows.length >= 2 && rows[0].includes('新建成员') && rows[1].includes('@后端') && rows[1].includes('成员'),
    JSON.stringify(rows)
  )

  await typeInput(page, '@后')
  await sleep(200)
  const filtered = await page.evaluate(() => [...document.querySelectorAll('.cmp__suggest-row')].map((e) => e.innerText || ''))
  check('A4 提及按前缀过滤（`@后` 只剩「@后端」）', filtered.length === 1 && filtered[0].includes('@后端'), JSON.stringify(filtered))

  const picked = await clickTextSel(page, '.cmp__suggest-row', '@后端')
  await sleep(120)
  const val = await inputValue(page)
  check('A4 采纳 `@后端` 写回输入框（`@后端 `）', !!picked && val === '@后端 ', JSON.stringify(val))
  let len = await sentLen(page)
  const sent = await clickSend(page)
  const f = sent ? await nextFrame(page, len, 'send') : null
  check('A4 提及随消息发出（send 帧文本 `@后端`）', !!f && (f.frame.text || '').trim() === '@后端', f ? JSON.stringify(f.frame.text) : '未发出 send 帧')
  await sleep(120)

  /* 用户消息里的引用段与 @ 名字：`renderUserText` 把 `> ` 段画成 `.mx-utext__quote`、`@后端` 画成 `.mx-mention`。 */
  await emit(page, {
    t: 'history',
    sid,
    messages: [{ id: '11', role: 'user', text: '> 旧话一句\n\n@后端 看一下' }],
    start: 0,
    end: 1,
    total: 1
  })
  const rendered = await waitFn(
    page,
    () => {
      const q = document.querySelector('.msgs .mx-utext__quote')
      const m = document.querySelector('.msgs .mx-mention')
      return q && m ? { q: q.innerText || '', m: m.innerText || '' } : null
    },
    null,
    3000
  )
  check(
    'A4 用户消息里的引用段与 @ 名字分别渲染（引用块「旧话一句」、@ 标签「@后端」）',
    !!rendered && rendered.q.includes('旧话一句') && !rendered.q.includes('>') && rendered.m === '@后端',
    JSON.stringify(rendered)
  )
}

/** A5：待送达插入胶囊（整份快照 / 多条计数 / 撤回发 withdraw、正文放回输入框、附件 toast 说明 / 空快照收起）。 */
async function runInserts(page) {
  const sid = 's1'
  await emit(page, { t: 'plus_chat_inserts', sid, pending: [{ text: '插一句', attachments: ['a.png'] }] })
  const cap = await waitFn(page, () => {
    const el = document.querySelector('.mx-ins')
    return el ? el.innerText || '' : null
  }, null, 2500)
  check('A5 plus_chat_inserts 出现待送达插入胶囊（待插入 + 文本）', !!cap && cap.includes('待插入') && cap.includes('插一句'), cap || '')

  /* 多条：整份替换 + 计数「2 条」。 */
  await emit(page, { t: 'plus_chat_inserts', sid, pending: [{ text: '第一条', attachments: [] }, { text: '第二条', attachments: [] }] })
  const multi = await waitFn(page, () => {
    const el = document.querySelector('.mx-ins')
    const t = el ? el.innerText || '' : ''
    return t.includes('2 条') && t.includes('第一条') ? t : null
  }, null, 2500)
  check('A5 多条插入整份替换并显示条数（「2 条」）', !!multi, multi || '')

  /* 撤回（旧电脑端回执不带 uid）：发 withdraw → 回执后正文放回输入框，附件用中性提示说明（#286 起不再红底报错）。 */
  await emit(page, { t: 'plus_chat_inserts', sid, pending: [{ text: '插一句', attachments: ['a.png'] }] })
  await sleep(150)
  let len = await sentLen(page)
  const clicked = await page.evaluate(() => {
    const b = document.querySelector('.mx-ins__btn')
    if (!b) return false
    b.click()
    return true
  })
  const act = clicked ? await nextFrame(page, len, 'plus_chat_act') : null
  check('A5 点「撤回」发 withdraw 帧', !!act && act.frame.act && act.frame.act.k === 'withdraw', JSON.stringify(act && act.frame.act))
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'withdraw', data: { text: '插一句', attachments: [{ name: 'a.png' }] } })
  const restored = await waitFn(page, () => {
    const el = document.querySelector('.cmp__input')
    return el && el.value === '插一句' ? el.value : null
  }, null, 3000)
  check('A5 撤回回执后正文放回输入框', !!restored, JSON.stringify(await inputValue(page)))
  const toast = await waitToastInfo(page, '1 个附件未随消息带回，可重新添加')
  check(
    'A5 旧电脑端不带 uid：附件走中性提示（「1 个附件未随消息带回，可重新添加」、非错误样式）',
    !!toast && toast.error === false,
    JSON.stringify(toast)
  )

  /* #286：回执带上传 uid → 附件放回输入框待发列表（有预览可看的 chip），不是只弹提示；再次发送沿用同一个 uid。 */
  await waitFn(page, () => (document.querySelector('.toast') ? null : true), null, 5000)
  await watchToasts(page)
  await clearInput(page)
  await emit(page, { t: 'plus_chat_inserts', sid, pending: [{ text: '带附件的插入', attachments: ['a.png'] }] })
  await sleep(150)
  len = await sentLen(page)
  const clicked2 = await page.evaluate(() => {
    const b = document.querySelector('.mx-ins__btn')
    if (!b) return false
    b.click()
    return true
  })
  const act2 = clicked2 ? await nextFrame(page, len, 'plus_chat_act') : null
  if (act2)
    await actResult(page, act2.frame.rid, {
      ok: true,
      k: 'withdraw',
      data: { text: '带附件的插入', attachments: [{ path: '', name: 'a.png', kind: 'file', uid: 'u-286' }] }
    })
  const chip = await waitFn(
    page,
    () => {
      const list = [...document.querySelectorAll('.cmp__files .chip')]
      if (list.length !== 1) return null
      const c = list[0]
      // 已传完的附件：非错误态、不再带上传进度环（`chip__prog` 只在没 uid 的在传附件上出现）。
      return { text: c.innerText || '', err: c.classList.contains('is-error'), prog: !!c.querySelector('.chip__prog') }
    },
    null,
    3000
  )
  check('A5 撤回回执带 uid：附件放回输入框待发列表', !!chip && !chip.err && !chip.prog, JSON.stringify(chip))
  const textRestored = await waitFn(page, () => {
    const el = document.querySelector('.cmp__input')
    return el && el.value === '带附件的插入' ? el.value : null
  }, null, 3000)
  const toastsAfter = await readToasts(page)
  check(
    'A5 附件已放回：不再弹「未随消息带回」提示',
    !!textRestored && !toastsAfter.some((x) => x.includes('未随消息带回')),
    JSON.stringify(toastsAfter)
  )
  len = await sentLen(page)
  const resent = await clickSend(page)
  const f2 = resent ? await nextFrame(page, len, 'send') : null
  const files2 = f2 && Array.isArray(f2.frame.files) ? f2.frame.files : []
  check(
    'A5 放回的附件再次发送仍用同一个上传 uid（send 帧 files 含 u-286）',
    !!f2 && files2.length === 1 && files2[0] === 'u-286',
    f2 ? JSON.stringify(f2.frame) : '未发出 send 帧'
  )
  const chipGone = await waitFn(page, () => (document.querySelector('.cmp__files .chip') ? null : true), null, 2500)
  check('A5 放回的附件发出去后附件条清空', !!chipGone)

  /* 快照清空 → 胶囊收起。 */
  await emit(page, { t: 'plus_chat_inserts', sid, pending: [] })
  const gone = await waitFn(page, () => (document.querySelector('.mx-ins') ? null : true), null, 2500)
  check('A5 pending 为空后插入胶囊收起', !!gone)
  await clearInput(page)
}

/** A6：退回输入框（`plus_chat_returned`）：正文排在已有草稿之前、中间空一行；附件只有文件名（无 uid），用中性提示说明。 */
async function runReturned(page) {
  const sid = 's1'
  await typeInput(page, '已有草稿')
  await emit(page, { t: 'plus_chat_returned', sid, text: '被退回的话', attachments: ['b.png'] })
  const val = await waitFn(page, () => {
    const el = document.querySelector('.cmp__input')
    return el && (el.value || '').includes('被退回的话') ? el.value : null
  }, null, 3000)
  check('A6 plus_chat_returned 把正文放回输入框、排在已有草稿之前（空一行）', val === '被退回的话\n\n已有草稿', JSON.stringify(val))
  const toast = await waitToastInfo(page, '1 个附件未随消息带回，可重新添加')
  check('A6 退回帧只有附件名（无 uid）：中性提示说明、非错误样式', !!toast && toast.error === false, JSON.stringify(toast))

  /* 只有附件、没有正文的退回：输入框不动，只提示。 */
  await clearInput(page)
  await emit(page, { t: 'plus_chat_returned', sid, text: '', attachments: ['c.png'] })
  await sleep(250)
  const emptyVal = await inputValue(page)
  const toast2 = await waitToastInfo(page, '1 个附件未随消息带回，可重新添加')
  check('A6 只有附件的退回：输入框保持为空，附件用中性提示说明', emptyVal === '' && !!toast2 && toast2.error === false, JSON.stringify({ emptyVal, toast2 }))
}

/** A7：能力收回（不再含 `chat`）→ 输入框回原版：不再给 `/` 联想。 */
async function runRevoke(page) {
  await emit(page, { t: 'plus_caps', v: 1, features: ['board'] })
  await sleep(250)
  await typeInput(page, '/')
  await sleep(250)
  const panel = await page.evaluate(() => !!document.querySelector('.cmp__suggest'))
  const val = await inputValue(page)
  check('A7 能力收回后输入框回原版（敲 `/` 不再给指令联想，文字照常输入）', !panel && val === '/', JSON.stringify({ panel, val }))
  await clearInput(page)
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
  await sleep(200)
}

/**
 * A8：回合进行中（busy）带附件的消息照常发出（不再被 `Composer.send` 拦下）。
 * 走真实 `Link` 接缝：附件先传完（harness 的 `upload` 直接给 id）→ 点发送 → `send` 帧带 `files`、输入框清空、无拦截 toast；
 * 待送达插入胶囊：只有附件时写附件名、带文字时写回形针计数。
 */
async function runBusyAttach(page) {
  const sid = 's1'
  const busySession = {
    id: sid,
    title: '测试对话',
    personaId: 'general',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    preview: '你好',
    busy: true,
    waiting: false,
    kind: 'chat'
  }
  await emit(page, { t: 'session', s: busySession })
  await sleep(200)

  const inputs = await page.$$('.cmp input[type=file]')
  await inputs[inputs.length - 1].uploadFile(TMP_ATTACH)
  const uploaded = await waitFn(
    page,
    () => {
      const c = document.querySelector('.cmp__files .chip')
      if (!c || c.classList.contains('is-error') || c.querySelector('.chip__prog')) return null
      const b = document.querySelector('.cmp__go')
      return b && !b.classList.contains('is-stop') && !b.classList.contains('is-off') ? true : null
    },
    null,
    5000
  )
  check('A8 回合进行中选好附件：传完、发送键可点', !!uploaded)

  await typeInput(page, '看图')
  await watchToasts(page)
  const len = await sentLen(page)
  const sent = await clickSend(page)
  const f = sent ? await nextFrame(page, len, 'send') : null
  const files = f && Array.isArray(f.frame.files) ? f.frame.files : []
  check(
    'A8 回合进行中带附件照常发出（send 帧带附件 id）',
    !!f && f.frame.sid === sid && (f.frame.text || '') === '看图' && files.length === 1 && /^h-up-/.test(files[0]),
    f ? JSON.stringify(f.frame) : '未发出 send 帧'
  )
  const toastsA8 = await readToasts(page)
  check(
    'A8 回合进行中带附件不再弹拦截 toast',
    !toastsA8.some((x) => /带附件的消息请等|还在进行中/.test(x)),
    JSON.stringify(toastsA8)
  )
  const after = await page.evaluate(() => ({
    val: document.querySelector('.cmp__input') ? document.querySelector('.cmp__input').value : null,
    chips: document.querySelectorAll('.cmp__files .chip').length
  }))
  check('A8 带附件发出后输入框清空、附件条消失', after.val === '' && after.chips === 0, JSON.stringify(after))

  /* 待送达插入胶囊的附件显示：只有附件 → 文字位置写附件名；文字 + 多个附件 → 回形针旁写数量。 */
  await emit(page, { t: 'plus_chat_inserts', sid, pending: [{ text: '', attachments: [TMP_ATTACH_NAME] }] })
  const onlyFile = await waitFn(
    page,
    (name) => {
      const el = document.querySelector('.mx-ins')
      const t = el ? el.innerText || '' : ''
      return t.includes(name) ? t : null
    },
    TMP_ATTACH_NAME,
    2500
  )
  const clip1 = await page.evaluate(() => !!document.querySelector('.mx-ins__files'))
  check('A8 只有附件的待送达插入胶囊显示附件名', !!onlyFile && clip1 && !/个附件/.test(onlyFile), onlyFile || '')

  await emit(page, { t: 'plus_chat_inserts', sid, pending: [{ text: '插一句', attachments: [TMP_ATTACH_NAME, 'b.png'] }] })
  const withWords = await waitFn(
    page,
    () => {
      const el = document.querySelector('.mx-ins')
      if (!el) return null
      const n = el.querySelector('.mx-ins__files')
      return (n && (n.innerText || '').includes('2') && (el.innerText || '').includes('插一句')) ? true : null
    },
    null,
    2500
  )
  check('A8 文字 + 多个附件的待送达插入胶囊显示回形针数量', !!withWords)
  await emit(page, { t: 'plus_chat_inserts', sid, pending: [] })
  await waitFn(page, () => (document.querySelector('.mx-ins') ? null : true), null, 2500)
  await emit(page, { t: 'session', s: { ...busySession, busy: false } })
  await sleep(200)
}

/* ── S #287 状态行 ───────────────────────────────────────────────────────── */

/** 状态行的量测：高度 / 行高 / 文本与耗时的换行、截断与尺寸（390 / 320 都要过）。 */
const statusGeom = (page) =>
  page.evaluate(() => {
    const st = document.querySelector('.mx-status')
    if (!st) return null
    const task = st.querySelector('.mx-status__task')
    const time = st.querySelector('.mx-status__time')
    const cs = getComputedStyle(st)
    const ts = task ? getComputedStyle(task) : null
    const ms = time ? getComputedStyle(time) : null
    const tr = task ? task.getBoundingClientRect() : null
    const mr = time ? time.getBoundingClientRect() : null
    return {
      text: (st.innerText || '').split('\n').join(' | '),
      h: Math.round(st.getBoundingClientRect().height),
      lineHeight: Math.round(parseFloat(cs.lineHeight)),
      ws: cs.whiteSpace,
      taskWs: ts ? ts.whiteSpace : null,
      taskOverflow: ts ? ts.textOverflow : null,
      taskOverflowX: ts ? ts.overflowX : null,
      taskMinW: ts ? ts.minWidth : null,
      taskH: tr ? Math.round(tr.height) : null,
      taskScrollW: task ? task.scrollWidth : null,
      taskClientW: task ? task.clientWidth : null,
      timeFlex: ms ? ms.flex : null,
      timeWs: ms ? ms.whiteSpace : null,
      timeH: mr ? Math.round(mr.height) : null,
      timeW: mr ? Math.round(mr.width) : null,
      timeText: time ? time.innerText || '' : ''
    }
  })

/** 单行 + 截断 + 耗时不竖排的断言（S2–S5；harness 与 mock 两处共用）。 */
function checkStatusGeometry(label, width, geo, clip = true) {
  check(
    `${label} 状态行固定单行（高度 = 行高 = 28px、nowrap）`,
    !!geo && geo.h === 28 && geo.h === geo.lineHeight && geo.ws === 'nowrap' && geo.taskH !== null && geo.taskH <= geo.lineHeight && geo.timeH !== null && geo.timeH <= geo.lineHeight,
    JSON.stringify(geo)
  )
  check(
    `${label} 长任务单行省略号截断（nowrap / overflow hidden / ellipsis / min-width 0）`,
    !!geo && geo.taskWs === 'nowrap' && geo.taskOverflow === 'ellipsis' && geo.taskOverflowX === 'hidden' && geo.taskMinW === '0px' && (!clip || geo.taskScrollW > geo.taskClientW),
    JSON.stringify(geo)
  )
  check(
    `${label} 耗时不换行、不被挤成竖排（flex none、nowrap、单行高、有宽度）`,
    // `flex: none` 的 computed 值是 `0 0 auto`（grow 0 / shrink 0）：不被任务文本挤压缩窄。
    !!geo && geo.timeFlex === '0 0 auto' && geo.timeWs === 'nowrap' && geo.timeH <= geo.lineHeight && geo.timeW >= 20 && /\d/.test(geo.timeText),
    JSON.stringify(geo)
  )
}

const STATUS_LONG = '正在运行命令：pnpm --filter devaplus typecheck && pnpm --filter devaplus test，并核对手机端全部判据在窄屏下的状态行是否仍然保持单行显示不换行、耗时不竖排、长任务省略号截断不溢出'

/** S：#287 真实帧路径状态行（主对话 session.status + 本对话忙着的成员，完成即移除，旧电脑端不带 status 不显示）。 */
async function runStatus(page, width) {
  const sid = 's1'
  const base = {
    id: sid,
    title: '测试对话',
    personaId: 'general',
    createdAt: Date.now() - 60_000,
    updatedAt: Date.now(),
    preview: '你好',
    waiting: false,
    kind: 'chat'
  }
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind', 'members'] })
  await emit(page, { t: 'session', s: { ...base, busy: false } })
  await sleep(200)

  await emit(page, { t: 'session', s: { ...base, busy: true, status: STATUS_LONG, since: Date.now() - 9000 } })
  const st = await waitFn(
    page,
    () => {
      const el = document.querySelector('.mx-status')
      const t = el ? el.innerText || '' : ''
      return t.includes('正在运行命令') ? t : null
    },
    null,
    3000
  )
  check(`W${width} S1 主对话进行中（session.status）显示「正在处理」状态行`, !!st, JSON.stringify(st))
  const geo = await statusGeom(page)
  checkStatusGeometry(`W${width} S2–S4`, width, geo)
  const ov = await overflow(page)
  check(`W${width} S5 长任务状态行不撑出横向溢出`, ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)

  /* 并发：主对话 + 一个忙着的成员 → 聚合成「处理中 2 项」（耗时取队头：主对话 9 秒 < 成员 30 秒）。 */
  const member = (runtime) => ({
    id: 'm_backend',
    parentSid: sid,
    parentName: '测试对话',
    name: '后端',
    origin: 'created',
    personaId: 'general',
    task: '给手机端补看板 IPC',
    runtime
  })
  await emit(page, {
    t: 'plus_members',
    rev: 1,
    members: [member({ state: 'working', since: Date.now() - 30_000, task: '给手机端补看板 IPC' })]
  })
  const multi = await waitFn(
    page,
    () => {
      const el = document.querySelector('.mx-status')
      const t = el ? el.innerText || '' : ''
      return /处理中 2 项/.test(t) ? t : null
    },
    null,
    3000
  )
  check(`W${width} S6 主对话 + 成员并发 → 聚合「处理中 2 项」`, !!multi, JSON.stringify(multi))

  /* 主对话这一轮结束 → 这一项立刻移除，只剩仍忙的成员任务。 */
  await emit(page, { t: 'session', s: { ...base, busy: false } })
  const onlyMember = await waitFn(
    page,
    () => {
      const el = document.querySelector('.mx-status')
      const t = el ? el.innerText || '' : ''
      return t.includes('给手机端补看板 IPC') && !/处理中/.test(t) ? t : null
    },
    null,
    3000
  )
  check(`W${width} S7 主对话结束即移除这一项，只显示仍忙的成员任务`, !!onlyMember, JSON.stringify(onlyMember))

  /* 成员也结束 → 整行移除。 */
  await emit(page, { t: 'plus_members', rev: 2, members: [member({ state: 'idle' })] })
  const gone = await waitFn(page, () => (document.querySelector('.mx-status') ? null : true), null, 3000)
  check(`W${width} S8 任务全部结束 → 状态行移除`, !!gone)

  /* 旧电脑端 session 不带 status：主对话忙也不显示状态行（回落不显示）。 */
  await emit(page, { t: 'session', s: { ...base, busy: true } })
  await sleep(300)
  const oldNo = await page.evaluate(() => !!document.querySelector('.mx-status'))
  check(`W${width} S9 旧电脑端 session 不带 status：不显示状态行`, oldNo === false)
  await emit(page, { t: 'session', s: { ...base, busy: false } })
  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'rewind'] })
  await sleep(200)
}

/** S2：#287 mock 主对话状态行——初始取最近一条用户消息（不再写死旧样例）、停止移除、发送后显示所发消息、回合结束移除。 */
async function runMockStatus(browser, width) {
  const longMsg = '帮我跑一下类型检查，然后把手机端全部判据都过一遍，确认窄屏下的状态行仍然单行显示不换行也不把耗时挤成竖排'
  const { page, errors } = await mkPage(browser, width)
  try {
    /* 主对话一开始这一轮在跑 + 后端成员也忙：并发聚合，不再显示写死的旧样例。 */
    await page.goto(BASE + '/?mock=1#o=mock-desk.mock-main', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    check(`W${width} S2 mock 主对话打开`, !!chat)
    /* 会话帧与成员快照先后到达：等主对话这一轮 + 忙成员两件都齐（聚合「处理中 2 项」）。 */
    const init = await waitFn(
      page,
      () => {
        const el = document.querySelector('.mx-status')
        const t = el ? el.innerText || '' : ''
        return t.includes('处理中 2 项') ? t : null
      },
      null,
      5000
    )
    check(
      `W${width} S2 mock 主对话初始状态行不再显示写死的旧样例（主对话 + 忙成员并发 → 处理中 2 项）`,
      !!init && !init.includes('接真实 App 与 mock 数据'),
      JSON.stringify(init)
    )
    const geo0 = await statusGeom(page)
    checkStatusGeometry(`W${width} S2 mock 初始`, width, geo0, false)

    /* 停掉主对话这一轮 → 这一项移除，只剩忙着的成员任务。 */
    const stopped = await stopTurnAndWaitIdle(page)
    const onlyMember = stopped
      ? await waitFn(
          page,
          () => {
            const el = document.querySelector('.mx-status')
            const t = el ? el.innerText || '' : ''
            return t.includes('给手机端补看板 IPC') && !/处理中/.test(t) ? t : null
          },
          null,
          3000
        )
      : null
    check(`W${width} S2 mock 停掉主对话后只显示仍忙的成员任务`, !!onlyMember, JSON.stringify(onlyMember))
    check(`W${width} S2 mock 主对话状态行无 pageerror`, errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }

  /* 单任务（没有忙成员的对话）：发一条超长消息 → 状态行按电脑端口径显示进行中短状态（不是用户正文），
     单行不换行、耗时不竖排；回合结束移除。超长状态的省略号截断由上面 harness S 段的长状态帧覆盖。 */
  const p2 = await mkPage(browser, width)
  try {
    await p2.page.goto(BASE + '/?mock=1#o=mock-desk.mock-chat-board', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat2 = await waitFn(p2.page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    check(`W${width} S2 mock 单任务对话打开`, !!chat2)
    const idle = await p2.page.evaluate(() => !document.querySelector('.mx-status'))
    check(`W${width} S2 mock 空闲对话没有状态行`, idle === true)
    await p2.page.type('.cmp__input', longMsg)
    await sleep(120)
    const sent = await clickSend(p2.page)
    const live = await waitFn(
      p2.page,
      () => {
        const el = document.querySelector('.mx-status')
        const t = el ? el.innerText || '' : ''
        return t.includes('正在处理…') ? t : null
      },
      null,
      3000
    )
    check(
      `W${width} S2 mock 发送后状态行是电脑端口径的进行中短状态（「正在处理…」，不是用户正文）`,
      !!sent && !!live && !live.includes(longMsg.slice(0, 12)) && !live.includes('正在处理：'),
      JSON.stringify(live)
    )
    const geo1 = await statusGeom(p2.page)
    checkStatusGeometry(`W${width} S2 mock 发送中`, width, geo1, false)
    const ov = await overflow(p2.page)
    check(`W${width} S2 mock 发送中状态行不撑出横向溢出`, ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)
    const endGone = await waitFn(p2.page, () => (document.querySelector('.mx-status') ? null : true), null, 8000)
    check(`W${width} S2 mock 回合结束状态行移除`, !!endGone)
    check(`W${width} S2 mock 状态行无 pageerror`, p2.errors.length === 0, p2.errors.join(' | '))
  } finally {
    await p2.page.close().catch(() => {})
  }
}

async function runHarness(browser, width) {
  const { page, errors, chat } = await openHarness(browser, width)
  try {
    check(`W${width} A 对话页打开`, !!chat)
    await runQuote(page)
    await runSlash(page)
    await runMention(page)
    await runInserts(page)
    await runReturned(page)
    await runRevoke(page)
    await runBusyAttach(page)
    await runStatus(page, width)
    const ov = await overflow(page)
    check(`W${width} A 对话页无横向溢出`, ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)
    check(`W${width} A 无 pageerror`, errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── B mock 预览 ─────────────────────────────────────────────────────────── */
async function runMock(browser, width) {
  const { page, errors } = await mkPage(browser, width)
  try {
    await page.goto(BASE + '/?mock=1#o=mock-desk.mock-main', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    check(`W${width} B mock 主对话打开`, !!chat)

    /* mock 的主对话一开始标成进行中（`busy: true`，没有在跑的流）：先点停止回到空闲，后面才是一条正常的「发送」而不是插入。
       停止键在输入框就绪前是 disabled（点了没反应），这里等它可点再点、并等到会话真的回空闲，免得后面那条发成插入。 */
    const __ok = await stopTurnAndWaitIdle(page)

    /* 长按助手消息 → 引用 → 写正文发送 → 消息里出现引用块，引用条消失。 */
    const msgSel = '.msgs .ga'
    await waitFn(page, () => (document.querySelector('.msgs .ga') ? true : null), null, 5000)
    const pressed = await longPress(page, msgSel)
    const menu = await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 2500)
    check(`W${width} B 长按消息出现「复制 / 引用」菜单`, !!pressed && !!menu)
    await clickTextSel(page, 'dialog.sheet button', '引用')
    const q = await waitFn(page, () => (document.querySelector('.cmp__quote') ? true : null), null, 2500)
    check(`W${width} B 引用后出现引用条`, !!q)
    await page.type('.cmp__input', '测试引用')
    await sleep(120)
    const sent = await clickSend(page)
    const quoted = await waitFn(
      page,
      () => {
        const q2 = document.querySelector('.msgs .mx-utext__quote')
        const msgs = document.querySelector('.msgs')
        return q2 && msgs && (msgs.innerText || '').includes('测试引用') ? true : null
      },
      null,
      4000
    )
    check(`W${width} B 发送后消息里出现引用块、正文可见`, !!sent && !!quoted)
    const qGone = await waitFn(page, () => (document.querySelector('.cmp__quote') ? null : true), null, 2500)
    check(`W${width} B 发送后引用条消失`, !!qGone)

    /* 回合进行中（mock 流式）再插一句 → 出现插入胶囊（只有这一条待送达）；点停止 → 插入消息退回输入框。 */
    await waitFn(page, () => (document.querySelector('.mx-draft') ? true : null), null, 5000)
    await page.type('.cmp__input', '插一句')
    await sleep(100)
    const __busy = await page.evaluate(() => !!document.querySelector('.cmp__go.is-stop'))
    const insSent = await clickSend(page)
    const cap = await waitFn(
      page,
      () => {
        const el = document.querySelector('.mx-ins')
        const t = el ? el.innerText || '' : ''
        return t.includes('插一句') ? t : null
      },
      null,
      3000
    )
    const capN = await page.evaluate(() => document.querySelectorAll('.mx-ins').length)
    check(`W${width} B 回合进行中插入一句出现待送达胶囊（仅 1 条）`, !!insSent && !!cap && capN === 1 && !cap.includes('条'), `${(cap || '').replace(/\n/g, ' | ')}`)

    /*
     * 插入在送达之前不是对话里的一条消息（主进程还挂在 `pendingInserts` 队列里，能撤回）；电脑端那时也只有
     * 输入框上方的待送达胶囊，所以手机端不把这条画进对话流，免得比电脑端先上屏、送达后又跳到回复中间。
     */
    const insBubble = await page.evaluate(
      () => [...document.querySelectorAll('.msgs .u-wrap.is-out')].filter((e) => (e.innerText || '').includes('插一句')).length
    )
    check(`W${width} B 回合进行中插入未送达前不占对话流气泡`, insBubble === 0, `is-out 含「插一句」=${insBubble}`)

    /* 停止这一轮（输入框已清空 → 按钮是停止键）：未送达的插入退回输入框。 */
    const stopped = await stopTurnAndWaitIdle(page)
    const back = await waitFn(
      page,
      () => {
        const el = document.querySelector('.cmp__input')
        return el && el.value === '插一句' ? el.value : null
      },
      null,
      3000
    )
    check(`W${width} B 停止回合后待送达的插入退回输入框（输入框正好是「插一句」）`, !!stopped && !!back, JSON.stringify(back))
    const insGone = await waitFn(page, () => (document.querySelector('.mx-ins') ? null : true), null, 3000)
    check(`W${width} B 退回后插入胶囊收起`, !!insGone)
    /* 退回输入框之后发件箱里那条插入也要没了：留着会在一轮结束后变成「消息没有送达」挂在对话流末尾，正文却已在输入框里。 */
    const gone = await sleep(600).then(() =>
      page.evaluate(() => ({
        out: [...document.querySelectorAll('.msgs .u-wrap.is-out')].filter((e) => (e.innerText || '').includes('插一句')).length,
        fail: document.querySelectorAll('.msgs .u-fail').length
      }))
    )
    check(`W${width} B 退回输入框后发件箱不再挂着这条插入`, gone.out === 0 && gone.fail === 0, JSON.stringify(gone))
    await clearInput(page)

    /* `/rewind`：mock 里唤出回滚面板并列出轮次。 */
    await page.type('.cmp__input', '/rewind')
    await sleep(100)
    const rewindSent = await clickSend(page)
    const sheet = await waitFn(page, () => (document.querySelector('dialog.sheet') ? true : null), null, 3000)
    const st = (await dialogText(page)) || ''
    check(`W${width} B mock 里 /rewind 打开回滚面板（标题「回到检查点」）`, !!rewindSent && !!sheet && st.includes('回到检查点'), st.replace(/\n/g, ' | ').slice(0, 120))
    await closeDialog(page)
    await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)

    const ov = await overflow(page)
    check(`W${width} B mock 对话页无横向溢出`, ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)
    check(`W${width} B mock 页无 pageerror`, errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── C mock：回合进行中插入带附件的消息（mock 主对话一开始就是 busy，没有在跑的流） ───────── */
async function runMockAttach(browser) {
  const { page, errors } = await mkPage(browser, 390)
  try {
    await page.goto(BASE + '/?mock=1#o=mock-desk.mock-main', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    check('C 回合进行中带附件：mock 主对话打开', !!chat)
    const busy = await waitFn(page, () => (document.querySelector('.cmp__go.is-stop') ? true : null), null, 5000)
    check('C 回合进行中带附件：会话一开始处于进行中（输入框是停止键）', !!busy)

    const inputs = await page.$$('.cmp input[type=file]')
    await inputs[inputs.length - 1].uploadFile(TMP_ATTACH)
    const uploaded = await waitFn(
      page,
      () => {
        const c = document.querySelector('.cmp__files .chip')
        if (!c || c.classList.contains('is-error') || c.querySelector('.chip__prog')) return null
        const b = document.querySelector('.cmp__go')
        return b && !b.classList.contains('is-stop') && !b.classList.contains('is-off') ? true : null
      },
      null,
      5000
    )
    check('C 回合进行中带附件：选好文件传完、发送键可点（不是停止键）', !!uploaded)

    await watchToasts(page)
    const sent = await clickSend(page)
    const cap = await waitFn(
      page,
      (name) => {
        const el = document.querySelector('.mx-ins')
        const t = el ? el.innerText || '' : ''
        return t.includes(name) ? t : null
      },
      TMP_ATTACH_NAME,
      3000
    )
    const clip = await page.evaluate(() => !!document.querySelector('.mx-ins__files'))
    check('C 回合进行中插入带附件的消息：出现待送达胶囊并显示附件名', !!sent && !!cap && clip, (cap || '').replace(/\n/g, ' | '))

    const toastsC = await readToasts(page)
    check(
      'C 回合进行中带附件不再被拦（无「带附件的消息请等这一轮结束」toast）',
      !toastsC.some((x) => /带附件的消息请等|还在进行中/.test(x)),
      JSON.stringify(toastsC)
    )

    const cleared = await page.evaluate(() => ({
      val: document.querySelector('.cmp__input') ? document.querySelector('.cmp__input').value : null,
      chips: document.querySelectorAll('.cmp__files .chip').length
    }))
    check('C 带附件插入发出后输入框清空、附件条消失', cleared.val === '' && cleared.chips === 0, JSON.stringify(cleared))

    /* outbox 回执：附件消息落进对话记录（只出现一次）、乐观气泡被换掉、无失败态。 */
    const landed = await waitFn(
      page,
      (name) => {
        const msgs = document.querySelector('.msgs')
        if (!msgs) return null
        const atts = [...msgs.querySelectorAll('.atts')].filter((e) => (e.innerText || '').includes(name)).length
        const out = msgs.querySelectorAll('.u-wrap.is-out').length
        const failed = msgs.querySelectorAll('.u-fail').length
        return atts === 1 && out === 0 && failed === 0 ? { atts, out, failed } : null
      },
      TMP_ATTACH_NAME,
      4000
    )
    check('C 回合进行中插入带附件的消息：outbox 对上回执（记录里正好一条带附件消息、无乐观气泡 / 失败态）', !!landed, JSON.stringify(landed))

    /* 回合收尾（mock 流式 2450ms 结束）：待送达胶囊收起，附件消息还在，无失败态。 */
    const settled = await waitFn(
      page,
      () => {
        const d = document.querySelector('.mx-draft')
        const ins = document.querySelector('.mx-ins')
        const b = document.querySelector('.cmp__go')
        return !d && !ins && b && !b.classList.contains('is-stop') ? true : null
      },
      null,
      9000
    )
    const after = await page.evaluate(() => ({
      out: document.querySelectorAll('.u-wrap.is-out').length,
      failed: document.querySelectorAll('.u-fail').length,
      atts: [...document.querySelectorAll('.msgs .atts')].filter((e) => (e.innerText || '').includes('qa-attach-report')).length
    }))
    check('C 回合收尾后待送达胶囊收起、附件消息保留且无失败态', !!settled && after.out === 0 && after.failed === 0 && after.atts === 1, JSON.stringify(after))

    const ov = await overflow(page)
    check('C 回合进行中带附件：对话页无横向溢出', ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)
    check('C 回合进行中带附件：无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/* ── 反向注入（改磁盘文件，跑完还原） ─────────────────────────────────────── */
let orig = []
function patchFile(file, re, to) {
  const cur = fs.readFileSync(file, 'utf8')
  if (!re.test(cur)) throw new Error(`反向注入锚点未命中：${path.basename(file)} 无 ${re}`)
  if (!orig.some((o) => o.file === file)) orig.push({ file, text: cur })
  re.lastIndex = 0
  fs.writeFileSync(file, cur.replace(re, to))
}
function patchDisk() {
  if (BREAK === 'no-quote-compose') patchFile(PLUS_COMPOSER, /compose: \(text\) => withQuote\(draft\.quote, text\)/, 'compose: (text) => text')
  else if (BREAK === 'no-mention') patchFile(PLUS_COMPOSER, /if \(member\) return \[\]/, 'return []')
  else if (BREAK === 'no-rewind-cmd') patchFile(PLUS_COMPOSER, /if \(word === '\/rewind'\) \{/, 'if (false) {')
  else if (BREAK === 'no-insert-capsule')
    patchFile(PLUS_BRIDGE, /\{plus\.chatAct && live\?\.inserts && live\.inserts\.length > 0 && \(/, '{false && live?.inserts && live.inserts.length > 0 && (')
  else if (BREAK === 'no-returned-restore') patchFile(PLUS_BRIDGE, /restoreDraftText\(ev\.sid, ev\.text\)/, 'void ev.text')
  else if (BREAK === 'no-busy-attach')
    patchFile(
      COMPOSER,
      /if \(verdict !== 'send'\) return\n/,
      "if (verdict !== 'send') return\n    if (busy && okFiles.length) return store.toast('这一轮还在进行中，带附件的消息请等它结束后再发。', false)\n"
    )
  else if (BREAK === 'insert-optimistic')
    patchFile(
      CHAT,
      /const outgoing = \(store\.outbox\.get\(sid\) \?\? \[\]\)\.filter\(\(o\) => !o\.insert \|\| o\.state === 'failed'\)/,
      'const outgoing = store.outbox.get(sid) ?? []'
    )
  else if (BREAK === 'no-returned-attach')
    patchFile(PLUS_BRIDGE, /if \(restored\.length\) restoreDraftAttachments\(sid, restored\)/, 'if (restored.length) void restored')
  else if (BREAK === 'status-wrap')
    patchFile(
      PLUS_CSS,
      /\.mx \.mx-status__task \{\n  flex: 0 1 auto;\n  min-width: 0;\n  overflow: hidden;\n  white-space: nowrap;/,
      '.mx .mx-status__task {\n  flex: 0 1 auto;\n  min-width: 0;\n  overflow: hidden;\n  white-space: normal;'
    )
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

const BREAK_CASES = {
  'no-quote-compose': { run: (page) => runQuote(page), red: 'A1 引用随正文一起发出', say: '去掉引用拼接后引用随正文发出的断言确变红' },
  'no-mention': { run: (page) => runMention(page), red: 'A4 输入 `@` 出现提及联想', say: '提及候选恒空后 @ 提及断言确变红' },
  'no-rewind-cmd': { run: (page) => runSlash(page), red: 'A3 `/rewind` 唤出回滚面板', say: '不认 /rewind 后唤出回滚面板的断言确变红' },
  'no-insert-capsule': { run: (page) => runInserts(page), red: 'A5 plus_chat_inserts 出现待送达插入胶囊', say: '不渲染插入胶囊后胶囊断言确变红' },
  'no-returned-restore': { run: (page) => runReturned(page), red: 'A6 plus_chat_returned 把正文放回输入框', say: '退回不放回草稿后退回输入框断言确变红' },
  'no-busy-attach': { run: (page) => runBusyAttach(page), red: 'A8 回合进行中带附件照常发出', say: '把 busy + 附件拦截注回后带附件照常发出的断言确变红' },
  'no-returned-attach': {
    run: (page) => runInserts(page),
    red: 'A5 撤回回执带 uid：附件放回输入框待发列表',
    say: '撤回回执不再把附件放回待发列表后「附件放回输入框待发列表」的断言确变红'
  },
  'status-wrap': {
    run: (page) => runStatus(page, 390),
    red: 'W390 S2–S4 状态行固定单行',
    say: '状态行任务文本允许换行后「状态行固定单行」的断言确变红'
  },
  'insert-optimistic': {
    /* 这条断言在 mock 页（B 段），要整台 browser 自己开页，不走 runBreak 的 harness 页。 */
    ownPage: true,
    run: (browser) => runMock(browser, 390),
    red: 'W390 B 回合进行中插入未送达前不占对话流气泡',
    say: '把插入按普通消息乐观上屏后「未送达前不占气泡」的断言确变红'
  }
}

async function runBreak(browser) {
  const c = BREAK_CASES[BREAK]
  if (c.ownPage) await c.run(browser)
  else {
    const { page, errors, chat } = await openHarness(browser, 390)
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
  try {
    if (fs.existsSync(TMP_ATTACH)) fs.unlinkSync(TMP_ATTACH)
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
  fs.writeFileSync(TMP_ATTACH, 'qa attach content\n')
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
      label: 'check-121-mobile-input',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu', '--lang=zh-CN'],
      viewport: { width: 390, height: 844 }
    })
    if (BREAK) await runBreak(browser)
    else {
      for (const width of [390, 320]) await runHarness(browser, width)
      for (const width of [390, 320]) await runMockStatus(browser, width)
      await runMock(browser, 390)
      await runMockAttach(browser)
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
