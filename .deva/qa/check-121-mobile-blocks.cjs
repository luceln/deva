#!/usr/bin/env node
/**
 * #121 阶段 3 判据：手机端后台任务胶囊（`BgCapsule`）+ 三种新消息块（`BlockViews`）+ 交付物卡（`path` / `size` / `reveal`）。
 *
 * ## 守什么
 * C 静态（把 `mobile-plus/mock/data.ts` 用 esbuild 打包后 import 真数据）：
 *   C1 mock 的三种新块（compaction / error / notice）都带非空 `text`（旧手机不认新块时走 `note` 原样显示）；
 *   C2 mock 里三种新块都出现过（compaction 含 steps / first / 普通三种形态，error 与 notice 各至少一条）；
 *   C3 mock 的交付物卡同时有「带 path + size」与「不带 path」两种（后者不显示元信息行）；
 *   C4 mock 的后台任务有运行中与已结束两种（停止按钮只给运行中的）。
 *   （超长样例的 60/40 阈值口径归 `check-mock-extremes.cjs` 的 `mobile.bg.*` / `mobile.part.summary` /
 *   `mobile.deliverable.path` 统一判，本判据不重复量一遍。）
 * A 真实帧路径（`plus-harness.html#o=harness-desk.s1`，`plus_caps.features` 含 `chat` / `chat-bg`）：
 *   A1 后台任务胶囊（`plus_chat_bg` 整份快照）：没收到过快照时不显示；收到后显示首条运行中任务的标题 / agent / step
 *      与在跑数；点开弹层列出全部任务（运行中的才有「停止」）；点「停止」发出 `plus_chat_act` 的
 *      `{ k:'stop-subagent', id }` 并收到回执 toast；第二份快照整份替换（旧任务消失，不是合并）；
 *      空列表快照后胶囊消失；`stop-subagent` 回 not-found 时原样 toast 电脑端的 message 且按钮可重试。
 *   A3 能力位：`plus_caps.features` 不含 `chat-bg` 时不显示胶囊（收到快照也不收）；声明后显示；能力位收回后胶囊收起。
 *   A5 两条胶囊的显隐与合并（后台任务 `plus_chat_bg` + 待办 `plus_chat_todos`，位置不变）：
 *      无在跑任务（全部已结束）且清单全完成 → 两胶囊都不渲染；只有在跑任务 → 单个后台任务胶囊（弹层仍列全部任务）；
 *      只有未完成清单（含已完成项）→ 单个待办胶囊；两者都有 → 合并成一行摘要（在跑数 + 待办完成数），
 *      点开弹层分两段（后台任务段 + 待办段，各带标题与列表），能点开关闭；长标题 / 长条目在 390 与 320 宽不溢出、无横向滚动。
 *   A2 三种新块：compaction 显示「此前 N 步已压缩为摘要 / 较早的对话 / 以上对话」三种标题，摘要默认折叠、
 *      点开看 summary（不是 text）、再点收起；`first` 带 `is-first`；error 原样显示 message（保留换行、可选中）；
 *      notice 按 code 定样式（`mx-notice--<code>`）正文用 text；窄屏下不横向溢出。
 *   A4 交付物卡：带 `path` / `size` 的卡片显示路径行与大小（`20 KB`）；不带的不显示元信息行（沿用原版卡片）；
 *      点「在电脑上显示」发出 `{ k:'reveal', tool, index }` 并 toast 成功；失败原样 toast 电脑端 message 且可重试。
 * B mock 预览（`?mock=1#o=mock-desk.mock-chat-blocks`，390 与 320 两档）：胶囊显示 mock 后台任务、弹层列 3 条、
 *   停一条后 toast 且条目变已结束、胶囊在跑数减一；发一条消息让待办清单出现 → 两条合并成一行摘要，
 *   弹层分两段（后台任务 3 条含超长标题 + 待办 3 条含超长条目）、可关闭、不横向溢出；
 *   三种新块与交付物卡都渲染出来、摘要可展开、reveal 成功 toast、超长文本不横向溢出、无 pageerror。
 *
 * ## 反向注入（`--break=…`）
 *   no-cap-gate     `plus-real.ts` 的 `chat-bg` 能力位判断改成恒真 → A3 无能力位不显示胶囊断言必须变红。
 *   merge-bg        `plus-real.ts` 的 `onChatBg` 改成按旧列表拼接（合并）→ A1 第二份快照整份替换断言必须变红。
 *   no-block-text   `mock/data.ts` 的 error 块去掉 `text` → C1 三种新块都带非空 text 断言必须变红。
 *   no-reveal       `DeliverableCard.tsx` 的 reveal 改成发错 tool / index → A4 reveal 帧断言必须变红。
 *   no-capsule-gate `BgCapsule.tsx` 的 `runningBg` 改成返回全部任务（含已结束）→ A5「两条都不渲染」断言必须变红。
 *   no-capsule-merge `InputCapsules.tsx` 两条都有时改回各自渲染 → A5「合并成一个胶囊」断言必须变红。
 *
 * 用法：
 *   node .deva/qa/check-121-mobile-blocks.cjs
 *   node .deva/qa/check-121-mobile-blocks.cjs --break=no-cap-gate
 *   node .deva/qa/check-121-mobile-blocks.cjs --break=merge-bg
 *   node .deva/qa/check-121-mobile-blocks.cjs --break=no-block-text
 *   node .deva/qa/check-121-mobile-blocks.cjs --break=no-reveal
 *   node .deva/qa/check-121-mobile-blocks.cjs --break=no-capsule-gate
 *   node .deva/qa/check-121-mobile-blocks.cjs --break=no-capsule-merge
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
const PORT = Number(process.env.QA121B_PORT || 5231)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CFG = path.join(APP, '.qa121b.tmp.config.ts')
const PLUS_REAL = path.join(APP, 'src', 'mobile-plus', 'plus-real.ts')
const DELIV = path.join(APP, 'src', 'mobile-plus', 'features', 'chat', 'DeliverableCard.tsx')
const DATA = path.join(APP, 'src', 'mobile-plus', 'mock', 'data.ts')
const BG_CAPSULE = path.join(APP, 'src', 'mobile-plus', 'features', 'chat', 'BgCapsule.tsx')
const INPUT_CAPSULES = path.join(APP, 'src', 'mobile-plus', 'features', 'chat', 'InputCapsules.tsx')
const MOCK_SID = 'mock-chat-blocks'

const CAP_GATE_RE = /const chatBg = f\.features\.includes\('chat-bg'\)/
const BG_REPLACE_RE = /const map = new Map\(this\.chatBg\)\r?\n    if \(next\.length\) map\.set\(f\.sid, next\)/
const BLOCK_TEXT_RE = /\{ k: 'error', text: [^\n]+\},/
const REVEAL_ARGS_RE = /tool: file\.tool, index: file\.index/
const BG_RUNNING_RE = /return tasks \? tasks\.filter\(\(x\) => x\.running\) : \[\]/
const CAPS_MERGE_RE = /return <MergedCapsule sid=\{sid\} tasks=\{tasks\} running=\{running\.length\} todo=\{active\} act=\{act\} onNotice=\{onNotice\} \/>/

const BREAKS = ['no-cap-gate', 'merge-bg', 'no-block-text', 'no-reveal', 'no-capsule-gate', 'no-capsule-merge']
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

/* ── 静态：把 mock/data.ts 打包成 CJS 后 import 真数据 ───────────────────── */
const OUT = path.join(QA, 'dist', 'mock-121-blocks')
let BUNDLE = ''
async function buildMock() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  BUNDLE = path.join(OUT, `bundle-${process.pid}.cjs`)
  const b = await esbuild.build({
    entryPoints: [DATA],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'error',
    nodePaths: [path.join(REPO, 'node_modules'), path.join(APP, 'node_modules')]
  })
  fs.writeFileSync(BUNDLE, b.outputFiles[0].text)
}
function cleanupBundle() {
  try {
    if (BUNDLE) fs.unlinkSync(BUNDLE)
  } catch {
    /* ignore */
  }
  if (BUNDLE) {
    try {
      fs.rmdirSync(OUT)
    } catch {
      /* 目录非空 / 已被别处删掉：忽略 */
    }
  }
  BUNDLE = ''
}

function runStatic() {
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
  const ns = require(BUNDLE)
  const parts = Object.values(ns.MESSAGES || {}).flatMap((arr) => (arr || []).flatMap((m) => (m && m.parts) || []))
  const cmps = parts.filter((p) => p && p.k === 'compaction')
  const errs = parts.filter((p) => p && p.k === 'error')
  const nots = parts.filter((p) => p && p.k === 'notice')
  const news = [...cmps, ...errs, ...nots]
  const emptyText = news.filter((p) => typeof p.text !== 'string' || !p.text.trim()).map((p) => p.k)
  check(
    'C1 mock 的三种新块都带非空 text（旧手机 note 兜底）',
    news.length >= 4 && emptyText.length === 0,
    `共 ${news.length} 块；缺 text：${emptyText.join(', ') || '无'}`
  )
  const hasSteps = cmps.some((p) => typeof p.steps === 'number' && p.steps > 0)
  const hasFirst = cmps.some((p) => p.first === true)
  const hasPlain = cmps.some((p) => !p.first && typeof p.steps !== 'number')
  check(
    'C2 mock 三种新块都出现（compaction 含 steps / first / 普通，error 与 notice 各 ≥1）',
    hasSteps && hasFirst && hasPlain && errs.length >= 1 && nots.length >= 2 && nots.some((p) => p.code === 'truncated') && nots.some((p) => p.code === 'restored'),
    `compaction ${cmps.length}（steps=${hasSteps} first=${hasFirst} plain=${hasPlain}）；error ${errs.length}；notice ${nots.length}`
  )
  const bg = ns.MOCK_BG || []
  const files = parts.filter((p) => p && p.k === 'file').map((p) => p.file)
  const withMeta = files.filter((f) => typeof f.path === 'string' && typeof f.size === 'number')
  const plainFile = files.filter((f) => typeof f.path !== 'string')
  check(
    'C3 mock 的交付物卡同时有带 path+size 与不带 path 两种',
    withMeta.length >= 1 && plainFile.length >= 1,
    `带元信息 ${withMeta.length} 张；纯旧卡 ${plainFile.length} 张`
  )
  check(
    'C4 mock 的后台任务有运行中与已结束两种（停止按钮只给运行中的）',
    bg.some((x) => x.running === true && typeof x.step === 'string') && bg.some((x) => x.running === false),
    `在跑 ${bg.filter((x) => x.running).length} / 已结束 ${bg.filter((x) => !x.running).length}`
  )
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

const waitToast = (page, text) =>
  waitFn(
    page,
    (w) => {
      const el = [...document.querySelectorAll('.toast')].find((e) => (e.innerText || '').includes(w))
      return el ? el.innerText || '' : null
    },
    text,
    4000
  )

/* ── A 真实帧路径 ─────────────────────────────────────────────────────────── */
const BG_T1 = { id: 't1', agent: '后端', title: '接后台任务胶囊', running: true, step: '正在跑类型检查' }
const BG_T2 = { id: 't2', agent: '审查', title: '审查交付物卡', running: false }
const BG_T3 = { id: 't3', agent: '验收', title: '复测窄屏', running: true, step: '正在复测 320 宽' }

const LONG_PATH =
  '/Users/deva/workspace/deva/docs/reports/2026/12/mobile-blocks/very-long-directory-name-for-deliverable-card-wrap-check/report.md'

async function openHarness(browser, width, features) {
  const { page, errors } = await mkPage(browser, width)
  await page.goto(BASE + '/plus-harness.html#o=harness-desk.s1', { waitUntil: 'domcontentloaded', timeout: 20000 })
  const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
  await emit(page, { t: 'plus_caps', v: 1, features })
  return { page, errors, chat }
}

/** A1：后台任务胶囊（快照、列表、step、stop 回执、整份替换、空态、失败可重试）。 */
async function runBg(page, width) {
  const sid = 's1'
  const bgFrame = (list) => emit(page, { t: 'plus_chat_bg', sid, list })
  const capsule = () => page.evaluate(() => { const el = document.querySelector('.mx-bg'); return el ? el.innerText || '' : null })

  /* 空态：没收到过 plus_chat_bg 时不显示胶囊。 */
  await sleep(400)
  const none = await page.evaluate(() => !!document.querySelector('.mx-bg'))
  check('A1 没收到 plus_chat_bg 快照时不显示后台任务胶囊', !none, `W${width} capsule=${none}`)

  await bgFrame([BG_T1, BG_T2])
  const cap = await waitFn(page, () => { const el = document.querySelector('.mx-bg'); return el ? el.innerText || '' : null }, null, 3000)
  check(
    'A1 后台任务胶囊显示首条运行中任务的标题 / agent / step 与在跑数',
    !!cap && cap.includes(BG_T1.title) && cap.includes(BG_T1.agent) && cap.includes(BG_T1.step) && cap.includes('1 个在跑'),
    `W${width} :: ${(cap || '').replace(/\n/g, ' | ')}`
  )

  await page.evaluate(() => { const b = document.querySelector('.mx-bg'); if (b) b.click() })
  const sheet = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-bg__items') ? true : null), null, 3000)
  const st = (await dialogText(page)) || ''
  const items = await page.evaluate(() => document.querySelectorAll('dialog.sheet .mx-bg__item').length)
  const stops = await page.evaluate(() => document.querySelectorAll('dialog.sheet .mx-bg__stop').length)
  check(
    'A1 点开胶囊列出全部后台任务，只有运行中的有停止按钮',
    !!sheet && items === 2 && stops === 1 && st.includes(BG_T1.title) && st.includes(BG_T1.step) && st.includes(BG_T2.title) && st.includes('已结束'),
    `W${width} items=${items} stops=${stops} :: ${st.replace(/\n/g, ' | ')}`
  )

  /* 点「停止」→ 发 stop-subagent，回执成功后 toast。 */
  let len = await sentLen(page)
  const clicked = await page.evaluate(() => { const b = document.querySelector('dialog.sheet .mx-bg__stop'); if (!b) return false; b.click(); return true })
  const act = clicked ? await nextAct(page, len) : null
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'stop-subagent', data: null })
  check(
    'A1 点「停止」发出 plus_chat_act 的 stop-subagent（带任务 id）',
    !!act && act.frame.sid === sid && act.frame.act && act.frame.act.k === 'stop-subagent' && act.frame.act.id === 't1',
    `W${width} :: ${act ? JSON.stringify(act.frame.act) : '未发出 plus_chat_act 帧'}`
  )
  const t1 = await waitToast(page, '已停止「接后台任务胶囊」')
  check('A1 stop-subagent 回执成功后 toast「已停止「<标题>」」', !!t1, `W${width} :: ${t1 || ''}`)

  /* 第二份快照整份替换：t1 消失、t3 进来（合并实现会留下 t1，条数变 4）。 */
  await bgFrame([BG_T3, BG_T2])
  const replaced = await waitFn(
    page,
    () => {
      const d = document.querySelector('dialog.sheet')
      const t = d ? d.innerText || '' : ''
      const n = document.querySelectorAll('dialog.sheet .mx-bg__item').length
      return n === 2 && !t.includes('接后台任务胶囊') && t.includes('复测窄屏') ? { n } : null
    },
    null,
    3000
  )
  const afterItems = await page.evaluate(() => document.querySelectorAll('dialog.sheet .mx-bg__item').length)
  const afterText = (await dialogText(page)) || ''
  check(
    'A1 第二份 plus_chat_bg 快照整份替换（旧任务消失，不合并）',
    !!replaced && afterItems === 2 && !afterText.includes('接后台任务胶囊') && afterText.includes(BG_T3.title),
    `W${width} items=${afterItems} :: ${afterText.replace(/\n/g, ' | ').slice(0, 140)}`
  )

  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)
  const cap2 = await capsule()
  check('A1 快照替换后胶囊显示新任务', !!cap2 && cap2.includes(BG_T3.title) && !cap2.includes('接后台任务胶囊'), `W${width} :: ${(cap2 || '').replace(/\n/g, ' | ')}`)

  /* 空列表快照：胶囊消失。 */
  await bgFrame([])
  const gone = await waitFn(page, () => (document.querySelector('.mx-bg') ? null : true), null, 3000)
  check('A1 空列表快照后后台任务胶囊消失', !!gone, `W${width}`)

  /* 停止失败：回 not-found 时原样 toast 电脑端 message，按钮可重试。 */
  const goneTask = { id: 'gone_task', agent: '验收', title: '已经结束的任务', running: true, step: '收尾' }
  await bgFrame([goneTask])
  await waitFn(page, () => (document.querySelector('.mx-bg') ? true : null), null, 3000)
  await page.evaluate(() => { const b = document.querySelector('.mx-bg'); if (b) b.click() })
  await waitFn(page, () => (document.querySelector('dialog.sheet .mx-bg__stop') ? true : null), null, 3000)
  len = await sentLen(page)
  const c2 = await page.evaluate(() => { const b = document.querySelector('dialog.sheet .mx-bg__stop'); if (!b) return false; b.click(); return true })
  const act2 = c2 ? await nextAct(page, len) : null
  if (act2) await actResult(page, act2.frame.rid, { ok: false, error: 'not-found', message: '任务已经结束' })
  const t2 = await waitToast(page, '任务已经结束')
  const retry = await waitFn(page, () => { const b = document.querySelector('dialog.sheet .mx-bg__stop'); return b && !b.disabled ? true : null }, null, 3000)
  check(
    'A1 stop-subagent 回 not-found 时原样 toast 电脑端 message，且按钮可重试',
    !!act2 && act2.frame.act && act2.frame.act.id === 'gone_task' && !!t2 && !!retry,
    `W${width} ${t2 || ''} retry=${!!retry}`
  )
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)
  await bgFrame([])
  await waitFn(page, () => (document.querySelector('.mx-bg') ? null : true), null, 3000)
}

/** A5：两条胶囊的显隐与合并（`plus_chat_bg` + `plus_chat_todos`，输入框上方、位置不变）。 */
const CAP_LONG_BG = {
  id: 'cl1',
  agent: '负责后台任务调度的超长成员名称样例用来验证胶囊弹层里的成员名在窄屏下能正常折行而不把状态和停止按钮挤出屏幕再补一些文字确保超过六十字',
  title: '超长后台任务标题样例用来验证胶囊里的标题在窄屏下被省略号截断而点开弹层后能完整折行显示不横向溢出容器再延长一些文字确保超过六十字阈值',
  running: true,
  step: '超长步骤说明样例用来验证胶囊副标题在窄屏下的省略以及弹层里步骤行的完整折行显示不被截断再延长一些文字确保超过六十字阈值方便走查'
}
const CAP_LONG_TODO_TITLE = '超长待办清单标题样例用来验证合并弹层里待办段的标题在窄屏下被省略号截断而不把右侧完成数挤出屏幕再补一些文字确保超过六十字'
const CAP_LONG_TODO_ITEM =
  '把这一轮的改动整理成回复，并在窄屏下逐行检查合并胶囊弹层里的长条目能否正常折行不被截断，这里刻意写得很长以确保超过六十个中文字的阈值'

async function runCapsules(page, width) {
  const sid = 's1'
  const bgFrame = (list) => emit(page, { t: 'plus_chat_bg', sid, list })
  const todoFrame = (active) => emit(page, { t: 'plus_chat_todos', sid, state: { active } })
  const todoOf = (items, title = '这一轮要做的事') => ({ id: 'cap_td', title, items, createdAt: 1, updatedAt: 1 })
  const caps = () =>
    page.evaluate(() => ({
      bg: document.querySelectorAll('.mx-bg').length,
      todo: document.querySelectorAll('.mx-todo').length,
      both: document.querySelectorAll('.mx-caps').length
    }))

  /* ① 无在跑任务（全部已结束）且清单全完成 → 两胶囊都不渲染。 */
  await bgFrame([
    { id: 'c1', agent: '审查', title: '审查交付物卡', running: false },
    { id: 'c2', agent: '后端', title: '接后台任务胶囊', running: false }
  ])
  await todoFrame(todoOf([{ content: '读取历史', status: 'completed' }, { content: '跑类型检查', status: 'completed' }]))
  await sleep(400)
  const none = await caps()
  check('A5 无在跑任务且清单全完成时两条胶囊都不渲染', none.bg === 0 && none.todo === 0 && none.both === 0, `W${width} ${JSON.stringify(none)}`)

  /* ② 只有在跑任务 → 单个后台任务胶囊（弹层仍列出含已结束的全部任务）。 */
  await todoFrame(null)
  await bgFrame([
    { id: 'c1', agent: '审查', title: '审查交付物卡', running: false },
    { id: 'c3', agent: '后端', title: '接后台任务胶囊', running: true, step: '正在跑类型检查' }
  ])
  const onlyBg = await waitFn(page, () => (document.querySelector('.mx-bg') ? true : null), null, 3000)
  const c2 = await caps()
  check('A5 只有在跑任务时只渲染后台任务胶囊', !!onlyBg && c2.bg === 1 && c2.todo === 0 && c2.both === 0, `W${width} ${JSON.stringify(c2)}`)
  await page.evaluate(() => { const b = document.querySelector('.mx-bg'); if (b) b.click() })
  const bgItems = await waitFn(page, () => (document.querySelectorAll('dialog.sheet .mx-bg__item').length === 2 ? true : null), null, 3000)
  check('A5 后台任务胶囊弹层仍列出全部任务（含已结束）', !!bgItems, `W${width}`)
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)

  /* ③ 只有未完成清单 → 单个待办胶囊（有已完成项但还有未完成项时仍显示）。 */
  await bgFrame([])
  await waitFn(page, () => (document.querySelector('.mx-bg') ? null : true), null, 3000)
  await todoFrame(todoOf([{ content: '读取历史', status: 'completed' }, { content: '跑类型检查', status: 'in_progress' }]))
  const onlyTodo = await waitFn(page, () => (document.querySelector('.mx-todo') ? true : null), null, 3000)
  const c3 = await caps()
  check('A5 只有未完成清单时只渲染待办胶囊', !!onlyTodo && c3.bg === 0 && c3.todo === 1 && c3.both === 0, `W${width} ${JSON.stringify(c3)}`)

  /* ④ 两者都有 → 合并成一行摘要，点开弹层分两段（后台任务段 + 待办段），能点开关闭。 */
  await bgFrame([CAP_LONG_BG, { id: 'c4', agent: '审查', title: '审查交付物卡', running: false }])
  await todoFrame(todoOf([{ content: '读取历史', status: 'completed' }, { content: CAP_LONG_TODO_ITEM, status: 'in_progress' }], CAP_LONG_TODO_TITLE))
  const merged = await waitFn(
    page,
    () => {
      const el = document.querySelector('.mx-caps')
      const t = el ? el.innerText || '' : ''
      return t.includes('1 个在跑') && t.includes('待办 1/2') ? t : null
    },
    null,
    3000
  )
  const c4 = await caps()
  check(
    'A5 两者都有时合并成一个胶囊（一行摘要：在跑数 + 待办完成数）',
    !!merged && c4.both === 1 && c4.bg === 0 && c4.todo === 0,
    `W${width} ${JSON.stringify(c4)} :: ${(merged || '').replace(/\n/g, ' | ')}`
  )
  await page.evaluate(() => { const b = document.querySelector('.mx-caps'); if (b) b.click() })
  const sheetOk = await waitFn(page, () => (document.querySelectorAll('dialog.sheet .mx-caps__sec').length === 2 ? true : null), null, 3000)
  const secInfo = await page.evaluate(() => {
    const d = document.querySelector('dialog.sheet')
    if (!d) return null
    const secs = [...d.querySelectorAll('.mx-caps__sec')]
    return {
      title: (d.querySelector('.sheet__t') ? d.querySelector('.sheet__t').innerText : '').trim(),
      heads: secs.map((s) => (s.querySelector('.mx-caps__head') ? s.querySelector('.mx-caps__head').innerText || '' : '').replace(/\n/g, ' | ')),
      bgItems: secs[0] ? secs[0].querySelectorAll('.mx-bg__item').length : 0,
      bgStops: secs[0] ? secs[0].querySelectorAll('.mx-bg__stop').length : 0,
      todoItems: secs[1] ? secs[1].querySelectorAll('.mx-todo__item').length : 0,
      text: d.innerText || ''
    }
  })
  check(
    'A5 合并弹层分两段：后台任务段（全部任务，运行中的可停）+ 待办段（全部条目）',
    !!sheetOk &&
      !!secInfo &&
      secInfo.heads[0].includes('后台任务') &&
      secInfo.heads[0].includes('1 个在跑') &&
      secInfo.heads[1].includes(CAP_LONG_TODO_TITLE) &&
      secInfo.heads[1].includes('1/2') &&
      secInfo.bgItems === 2 &&
      secInfo.bgStops === 1 &&
      secInfo.todoItems === 2 &&
      secInfo.text.includes('审查交付物卡') &&
      secInfo.text.includes(CAP_LONG_TODO_ITEM),
    `W${width} ${JSON.stringify(secInfo && { heads: secInfo.heads, bg: secInfo.bgItems, stops: secInfo.bgStops, todo: secInfo.todoItems })}`
  )
  await closeDialog(page)
  const closed = await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)
  check('A5 合并弹层可关闭', !!closed, `W${width}`)

  /* ⑤ 长标题在 390 / 320 宽不溢出、不顶出横向滚动（胶囊摘要一行省略，页面无横向滚动）。 */
  const fit = await page.evaluate(() => {
    const el = document.querySelector('.mx-caps')
    const de = document.documentElement
    const sum = el ? el.querySelector('.mx-caps__sum') : null
    return {
      page: { sw: de.scrollWidth, cw: de.clientWidth },
      cap: el ? { sw: el.scrollWidth, cw: el.clientWidth, h: el.getBoundingClientRect().height } : null,
      sum: sum ? { sw: sum.scrollWidth, cw: sum.clientWidth } : null
    }
  })
  check(
    'A5 合并胶囊长摘要不溢出（页面无横向滚动、胶囊单行内省略）',
    !!fit.cap && fit.page.sw <= fit.page.cw + 1 && fit.cap.sw <= fit.cap.cw + 1 && fit.sum.sw <= fit.sum.cw + 1 && fit.cap.h < 60,
    `W${width} ${JSON.stringify(fit)}`
  )
  await page.evaluate(() => { const b = document.querySelector('.mx-caps'); if (b) b.click() })
  await waitFn(page, () => (document.querySelector('dialog.sheet .mx-caps__sec') ? true : null), null, 3000)
  const sheetFit = await page.evaluate(() => {
    const d = document.querySelector('dialog.sheet')
    const de = document.documentElement
    return { sw: d ? d.scrollWidth : 0, cw: d ? d.clientWidth : 0, psw: de.scrollWidth, pcw: de.clientWidth }
  })
  check('A5 合并弹层长标题 / 长条目在窄屏不横向溢出', sheetFit.sw <= sheetFit.cw + 1 && sheetFit.psw <= sheetFit.pcw + 1, `W${width} ${JSON.stringify(sheetFit)}`)
  await closeDialog(page)
  await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)

  /* 收尾：清掉这一轮的帧，后面的用例不受影响。 */
  await todoFrame(null)
  await bgFrame([])
  await waitFn(page, () => (!document.querySelector('.mx-caps') && !document.querySelector('.mx-todo') && !document.querySelector('.mx-bg') ? true : null), null, 3000)
}

/** A3：能力位（无 chat-bg 不显示；声明后显示；收回后收起）。 */
async function runNoCap(page, width) {
  const sid = 's1'
  await emit(page, { t: 'plus_chat_bg', sid, list: [BG_T1] })
  await sleep(500)
  const shown = await page.evaluate(() => !!document.querySelector('.mx-bg'))
  check('A3 无 chat-bg 能力位时不显示胶囊（收到快照也不收）', !shown, `W${width} shown=${shown}`)

  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat', 'chat-bg'] })
  await emit(page, { t: 'plus_chat_bg', sid, list: [BG_T1] })
  const on = await waitFn(page, () => (document.querySelector('.mx-bg') ? true : null), null, 3000)
  check('A3 声明 chat-bg 能力位后胶囊显示', !!on, `W${width}`)

  await emit(page, { t: 'plus_caps', v: 1, features: ['board', 'chat'] })
  const off = await waitFn(page, () => (document.querySelector('.mx-bg') ? null : true), null, 3000)
  check('A3 能力位收回后胶囊收起', !!off, `W${width}`)
}

const BLOCKS_MSG = [
  {
    id: '1',
    role: 'assistant',
    parts: [
      { k: 'compaction', text: '此前 3 步已压缩为摘要', summary: '## 摘要\n\n- 摘要正文第一条\n- 摘要正文第二条', steps: 3 },
      { k: 'text', text: '压缩好了。' },
      { k: 'error', text: '请求失败：上游超时\n第二行保留换行' },
      { k: 'notice', code: 'truncated', text: '这一轮回复太长被截断了' }
    ]
  },
  {
    id: '2',
    role: 'assistant',
    parts: [
      { k: 'compaction', text: '较早的对话已压缩为摘要', summary: '较早的摘要正文', first: true },
      { k: 'compaction', text: '以上对话已压缩为摘要', summary: '两轮之间的摘要正文' },
      { k: 'notice', code: 'restored', text: '已从历史里恢复上一步' }
    ]
  }
]

/** A2：三种新块（compaction / error / notice）。 */
async function runBlocks(page, width) {
  await emit(page, { t: 'history', sid: 's1', messages: BLOCKS_MSG, start: 0, end: 2, total: 2, live: true })
  const cmpN = await waitFn(page, () => document.querySelectorAll('.mx-cmp').length || null, null, 5000)
  check('A2 compaction 渲染成压缩块（3 条）', cmpN === 3, `W${width} count=${cmpN}`)
  const labels = await page.evaluate(() => [...document.querySelectorAll('.mx-cmp__label')].map((e) => e.innerText))
  check(
    'A2 compaction 标题按 steps / first / 普通区分',
    labels[0] === '此前 3 步已压缩为摘要' && labels[1] === '较早的对话已压缩为摘要' && labels[2] === '以上对话已压缩为摘要',
    `W${width} ${JSON.stringify(labels)}`
  )
  const firstCls = await page.evaluate(() => {
    const els = [...document.querySelectorAll('.mx-cmp')]
    return els.length === 3 ? els[1].classList.contains('is-first') && !els[0].classList.contains('is-first') : false
  })
  check('A2 first 压缩块带 is-first', firstCls, `W${width}`)

  const folded = await page.evaluate(() => ({
    bodies: document.querySelectorAll('.mx-cmp__body').length,
    expanded: document.querySelector('.mx-cmp__head') ? document.querySelector('.mx-cmp__head').getAttribute('aria-expanded') : null
  }))
  check('A2 压缩摘要默认折叠（aria-expanded=false、无摘要正文）', folded.bodies === 0 && folded.expanded === 'false', `W${width} ${JSON.stringify(folded)}`)

  await page.evaluate(() => { const b = document.querySelector('.mx-cmp__head'); if (b) b.click() })
  const body = await waitFn(page, () => { const el = document.querySelector('.mx-cmp__body'); return el ? el.innerText || '' : null }, null, 3000)
  check(
    'A2 点开压缩块显示 summary（不是 text）',
    !!body && body.includes('摘要正文第一条') && body.includes('摘要正文第二条') && !body.includes('此前 3 步已压缩为摘要'),
    `W${width} :: ${(body || '').replace(/\n/g, ' | ').slice(0, 90)}`
  )
  const exp = await page.evaluate(() => (document.querySelector('.mx-cmp__head') ? document.querySelector('.mx-cmp__head').getAttribute('aria-expanded') : null))
  check('A2 展开后 aria-expanded=true', exp === 'true', `W${width}`)
  await page.evaluate(() => { const b = document.querySelector('.mx-cmp__head'); if (b) b.click() })
  const folded2 = await waitFn(page, () => (document.querySelector('.mx-cmp__body') ? null : true), null, 3000)
  check('A2 再点收起压缩摘要', !!folded2, `W${width}`)

  const err = await page.evaluate(() => {
    const el = document.querySelector('.mx-err')
    return el ? { role: el.getAttribute('role'), text: (el.querySelector('.mx-err__text') || {}).innerText || '' } : null
  })
  check(
    'A2 error 块原样显示原始 message（保留换行、role=alert）',
    !!err && err.role === 'alert' && err.text.includes('请求失败：上游超时\n第二行保留换行'),
    `W${width} ${JSON.stringify(err && err.text)}`
  )

  const notices = await page.evaluate(() =>
    [...document.querySelectorAll('.mx-notice')].map((e) => ({ cls: e.className, text: (e.querySelector('.mx-notice__text') || {}).innerText || '' }))
  )
  check(
    'A2 notice 块按 code 定样式、正文用 text',
    notices.length === 2 &&
      notices[0].cls.includes('mx-notice--truncated') &&
      notices[0].text === '这一轮回复太长被截断了' &&
      notices[1].cls.includes('mx-notice--restored') &&
      notices[1].text === '已从历史里恢复上一步',
    `W${width} ${JSON.stringify(notices)}`
  )
  const ov = await overflow(page)
  check('A2 新块在窄屏下无横向溢出', ov.sw <= ov.cw + 1, `W${width} doc ${ov.sw}/${ov.cw}`)
}

/** A4：交付物卡（path / size / reveal）。 */
async function runDeliverable(page, width) {
  const messages = [
    {
      id: '1',
      role: 'assistant',
      parts: [
        { k: 'file', file: { tool: 'present_files', index: 0, name: 'report.md', path: LONG_PATH, size: 20480 } },
        { k: 'file', file: { tool: 'present_files', index: 1, name: 'plain.txt' } },
        { k: 'file', file: { tool: 'gone_tool', index: 0, name: 'gone.md', path: '/tmp/gone.md', size: 12 } }
      ]
    }
  ]
  await emit(page, { t: 'history', sid: 's1', messages, start: 0, end: 1, total: 1, live: true })
  const deliv = await waitFn(page, () => (document.querySelectorAll('.file--deliv').length === 2 ? true : null), null, 5000)
  check('A4 带 path / size 的交付物走 DeliverableCard（2 张）', !!deliv, `W${width}`)

  const meta = await page.evaluate(() => {
    const card = document.querySelector('.file--deliv')
    if (!card) return null
    const p = card.querySelector('.file__path')
    const s = card.querySelector('.file__size')
    return { path: p ? p.innerText : null, size: s ? s.innerText : null, reveal: !!card.querySelector('.file__reveal') }
  })
  check(
    'A4 交付物卡显示 path 与 size（20 KB）',
    !!meta && meta.path === LONG_PATH && meta.size === '20 KB' && meta.reveal,
    `W${width} ${JSON.stringify(meta)}`
  )
  const plain = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('.file:not(.file--deliv)')]
    return { n: cards.length, meta: cards.filter((c) => c.querySelector('.file__meta') || c.querySelector('.file__reveal')).length }
  })
  check('A4 无 path / size 的交付物沿用原版卡片（不显示元信息行）', plain.n === 1 && plain.meta === 0, `W${width} ${JSON.stringify(plain)}`)

  /* 点「在电脑上显示」→ 发 reveal 帧 → 回执成功 toast。 */
  let len = await sentLen(page)
  const clicked = await page.evaluate(() => { const b = document.querySelector('.file--deliv .file__reveal'); if (!b) return false; b.click(); return true })
  const act = clicked ? await nextAct(page, len) : null
  if (act) await actResult(page, act.frame.rid, { ok: true, k: 'reveal', data: null })
  check(
    'A4 点「在电脑上显示」发出 reveal 帧（tool + index）',
    !!act && act.frame.sid === 's1' && act.frame.act && act.frame.act.k === 'reveal' && act.frame.act.tool === 'present_files' && act.frame.act.index === 0,
    `W${width} :: ${act ? JSON.stringify(act.frame.act) : '未发出 plus_chat_act 帧'}`
  )
  const t1 = await waitToast(page, '已在电脑上显示')
  const reenabled = await waitFn(page, () => { const b = document.querySelector('.file--deliv .file__reveal'); return b && !b.disabled ? true : null }, null, 3000)
  check('A4 reveal 回执成功后 toast「已在电脑上显示」且按钮可再点', !!t1 && !!reenabled, `W${width} ${t1 || ''}`)

  /* reveal 失败：回 not-found 时原样 toast 电脑端 message，按钮可重试。 */
  len = await sentLen(page)
  const clicked2 = await page.evaluate(() => {
    const bs = [...document.querySelectorAll('.file--deliv .file__reveal')]
    const b = bs[1]
    if (!b) return false
    b.click()
    return true
  })
  const act2 = clicked2 ? await nextAct(page, len) : null
  if (act2) await actResult(page, act2.frame.rid, { ok: false, error: 'not-found', message: '文件已经不在电脑上了' })
  const t2 = await waitToast(page, '文件已经不在电脑上了')
  const retry = await waitFn(page, () => {
    const bs = [...document.querySelectorAll('.file--deliv .file__reveal')]
    return bs[1] && !bs[1].disabled ? true : null
  }, null, 3000)
  check(
    'A4 reveal 回 not-found 时原样 toast 电脑端 message，且按钮可重试',
    !!act2 && act2.frame.act && act2.frame.act.tool === 'gone_tool' && !!t2 && !!retry,
    `W${width} ${t2 || ''} retry=${!!retry}`
  )
  const ov = await overflow(page)
  check('A4 交付物卡长路径在窄屏下无横向溢出', ov.sw <= ov.cw + 1, `W${width} doc ${ov.sw}/${ov.cw}`)
}

async function runHarness(browser, width) {
  const a = await openHarness(browser, width, ['board', 'chat', 'chat-bg'])
  try {
    check(`W${width} A 真实帧对话页打开`, !!a.chat)
    await runBg(a.page, width)
    await runCapsules(a.page, width)
    await runBlocks(a.page, width)
    await runDeliverable(a.page, width)
    check(`W${width} A 真实帧页无 pageerror`, a.errors.length === 0, a.errors.join(' | '))
  } finally {
    await a.page.close().catch(() => {})
  }

  const b = await openHarness(browser, width, ['board', 'chat'])
  try {
    check(`W${width} A 无 chat-bg 能力位页打开`, !!b.chat)
    await runNoCap(b.page, width)
    check(`W${width} A 能力位页无 pageerror`, b.errors.length === 0, b.errors.join(' | '))
  } finally {
    await b.page.close().catch(() => {})
  }
}

/* ── B mock 预览 ──────────────────────────────────────────────────────────── */
async function runMock(browser, width) {
  const { page, errors } = await mkPage(browser, width)
  await setLevelOnNewDocument(page, 'all')
  try {
    await page.goto(BASE + '/?mock=1#o=mock-desk.' + MOCK_SID, { waitUntil: 'domcontentloaded', timeout: 20000 })
    const chat = await waitFn(page, () => (document.querySelector('.page--chat') ? true : null), null, 15000)
    check(`W${width} B mock 演示会话打开`, !!chat)

    const cap = await waitFn(page, () => { const el = document.querySelector('.mx-bg'); return el ? el.innerText || '' : null }, null, 6000)
    check(
      `W${width} B mock 后台任务胶囊显示在跑任务与在跑数`,
      !!cap && cap.includes('接手机端后台任务胶囊') && cap.includes('后端') && cap.includes('正在跑类型检查') && cap.includes('2 个在跑'),
      (cap || '').replace(/\n/g, ' | ')
    )

    await page.evaluate(() => { const b = document.querySelector('.mx-bg'); if (b) b.click() })
    const sheetOk = await waitFn(page, () => (document.querySelector('dialog.sheet .mx-bg__items') ? true : null), null, 3000)
    const items = await page.evaluate(() => document.querySelectorAll('dialog.sheet .mx-bg__item').length)
    const stops = await page.evaluate(() => document.querySelectorAll('dialog.sheet .mx-bg__stop').length)
    const st = (await dialogText(page)) || ''
    check(`W${width} B mock 弹层列出 3 条后台任务（2 条可停 + 1 条已结束）`, !!sheetOk && items === 3 && stops === 2 && st.includes('已结束'), `items=${items} stops=${stops}`)
    check(
      `W${width} B mock 弹层显示超长标题 / 成员名 / 步骤`,
      st.includes('超长后台任务标题样例') && st.includes('负责后台任务调度的超长成员名称样例') && st.includes('超长步骤说明样例'),
      st.replace(/\n/g, ' | ').slice(0, 120)
    )

    const clicked = await page.evaluate(() => { const b = document.querySelector('dialog.sheet .mx-bg__stop'); if (!b) return false; b.click(); return true })
    const toast = clicked ? await waitToast(page, '已停止「接手机端后台任务胶囊」') : null
    check(`W${width} B mock 停止后台任务成功 toast`, !!toast, toast || '')
    const stopped = await waitFn(
      page,
      () => {
        const n = document.querySelectorAll('dialog.sheet .mx-bg__stop').length
        const first = document.querySelector('dialog.sheet .mx-bg__item')
        const t = first ? first.innerText || '' : ''
        return n === 1 && t.includes('已结束') ? true : null
      },
      null,
      3000
    )
    check(`W${width} B mock 停止后该条变已结束、停止按钮消失`, !!stopped)
    await closeDialog(page)
    await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)
    const cap2 = await waitFn(page, () => { const el = document.querySelector('.mx-bg'); const t = el ? el.innerText || '' : ''; return t.includes('1 个在跑') ? t : null }, null, 3000)
    check(`W${width} B mock 停一条后胶囊在跑数减一`, !!cap2, (cap2 || '').replace(/\n/g, ' | '))

    /* 两条胶囊合并（dev-mock）：该会话还有 1 条在跑的后台任务，发一条消息让待办清单出现 → 合并成一行摘要。 */
    await page.type('.cmp__input', '测两条胶囊合并')
    await sleep(80)
    const sentMsg = await page.evaluate(() => {
      const b = document.querySelector('.cmp__go')
      if (!b || b.classList.contains('is-stop') || b.classList.contains('is-off')) return false
      b.click()
      return true
    })
    const mergedCap = sentMsg
      ? await waitFn(
          page,
          () => {
            const el = document.querySelector('.mx-caps')
            const t = el ? el.innerText || '' : ''
            return t.includes('1 个在跑') && t.includes('待办 0/3') ? t : null
          },
          null,
          3000
        )
      : null
    const mc = await page.evaluate(() => ({
      both: document.querySelectorAll('.mx-caps').length,
      bg: document.querySelectorAll('.mx-bg').length,
      todo: document.querySelectorAll('.mx-todo').length
    }))
    check(
      `W${width} B mock 在跑任务 + 未完成清单合并成一个胶囊（1 个在跑 + 待办 0/3）`,
      !!mergedCap && mc.both === 1 && mc.bg === 0 && mc.todo === 0,
      `${JSON.stringify(mc)} :: ${(mergedCap || '').replace(/\n/g, ' | ')}`
    )
    await page.evaluate(() => { const b = document.querySelector('.mx-caps'); if (b) b.click() })
    const mSheet = await waitFn(page, () => (document.querySelectorAll('dialog.sheet .mx-caps__sec').length === 2 ? true : null), null, 3000)
    const mInfo = await page.evaluate(() => {
      const d = document.querySelector('dialog.sheet')
      if (!d) return null
      const secs = [...d.querySelectorAll('.mx-caps__sec')]
      return {
        title: (d.querySelector('.sheet__t') ? d.querySelector('.sheet__t').innerText : '').trim(),
        heads: secs.map((s) => (s.querySelector('.mx-caps__head') ? s.querySelector('.mx-caps__head').innerText || '' : '').replace(/\n/g, ' | ')),
        bgItems: secs[0] ? secs[0].querySelectorAll('.mx-bg__item').length : 0,
        bgStops: secs[0] ? secs[0].querySelectorAll('.mx-bg__stop').length : 0,
        todoItems: secs[1] ? secs[1].querySelectorAll('.mx-todo__item').length : 0,
        text: d.innerText || ''
      }
    })
    check(
      `W${width} B mock 合并弹层分两段（后台任务 3 条含超长标题 + 待办 3 条含超长条目）`,
      !!mSheet &&
        !!mInfo &&
        mInfo.heads[0].includes('后台任务') &&
        mInfo.heads[0].includes('1 个在跑') &&
        mInfo.heads[1].includes('Mock 流式回合') &&
        mInfo.heads[1].includes('0/3') &&
        mInfo.bgItems === 3 &&
        mInfo.bgStops === 1 &&
        mInfo.todoItems === 3 &&
        mInfo.text.includes('超长后台任务标题样例') &&
        mInfo.text.includes('把这一轮的改动整理成回复'),
      `W${width} ${JSON.stringify(mInfo && { heads: mInfo.heads, bg: mInfo.bgItems, stops: mInfo.bgStops, todo: mInfo.todoItems })}`
    )
    await closeDialog(page)
    const mClosed = await waitFn(page, () => (document.querySelector('dialog.sheet') ? null : true), null, 2500)
    check(`W${width} B mock 合并弹层可关闭`, !!mClosed)
    const mFit = await page.evaluate(() => {
      const el = document.querySelector('.mx-caps')
      const de = document.documentElement
      const sum = el ? el.querySelector('.mx-caps__sum') : null
      return {
        page: { sw: de.scrollWidth, cw: de.clientWidth },
        cap: el ? { sw: el.scrollWidth, cw: el.clientWidth } : null,
        sum: sum ? { sw: sum.scrollWidth, cw: sum.clientWidth } : null
      }
    })
    check(
      `W${width} B mock 合并胶囊不横向溢出`,
      !!mFit.cap && mFit.page.sw <= mFit.page.cw + 1 && mFit.cap.sw <= mFit.cap.cw + 1 && mFit.sum.sw <= mFit.sum.cw + 1,
      JSON.stringify(mFit)
    )

    const cmpN = await waitFn(page, () => document.querySelectorAll('.mx-cmp').length || null, null, 6000)
    check(`W${width} B mock 压缩块渲染 3 条（steps / first / 普通）`, cmpN === 3, `count=${cmpN}`)
    const cmpLabels = await page.evaluate(() => [...document.querySelectorAll('.mx-cmp__label')].map((e) => e.innerText))
    check(
      `W${width} B mock 压缩块标题按 steps / first 区分`,
      cmpLabels[0] === '此前 3 步已压缩为摘要' && cmpLabels[1] === '较早的对话已压缩为摘要' && cmpLabels[2] === '以上对话已压缩为摘要',
      JSON.stringify(cmpLabels)
    )
    const firstCls = await page.evaluate(() => !!document.querySelector('.mx-cmp.is-first'))
    check(`W${width} B mock first 压缩块带 is-first`, firstCls)
    const folded = await page.evaluate(() => document.querySelectorAll('.mx-cmp__body').length)
    check(`W${width} B mock 压缩摘要默认折叠`, folded === 0, `body=${folded}`)
    await page.evaluate(() => { const b = document.querySelector('.mx-cmp__head'); if (b) b.click() })
    const body = await waitFn(page, () => { const el = document.querySelector('.mx-cmp__body'); return el ? el.innerText || '' : null }, null, 3000)
    check(
      `W${width} B mock 点开压缩块显示超长 summary（不是 text）`,
      !!body && body.includes('上一轮把手机端的三种新块接进了消息流') && !body.includes('此前 3 步已压缩为摘要'),
      (body || '').replace(/\n/g, ' | ').slice(0, 80)
    )
    await page.evaluate(() => { const b = document.querySelector('.mx-cmp__head'); if (b) b.click() })
    const folded2 = await waitFn(page, () => (document.querySelector('.mx-cmp__body') ? null : true), null, 3000)
    check(`W${width} B mock 再点收起压缩摘要`, !!folded2)

    const errText = await page.evaluate(() => { const el = document.querySelector('.mx-err__text'); return el ? el.innerText || '' : '' })
    check(
      `W${width} B mock 报错块原样显示超长原始 message（保留换行）`,
      errText.includes('请求失败：上游在 60000ms 后超时') && errText.includes('\n第二行：保留换行'),
      errText.slice(0, 50)
    )
    const notice = await page.evaluate(() => { const el = document.querySelector('.mx-notice--truncated'); return el ? el.innerText || '' : '' })
    check(`W${width} B mock 提示块按 code 定样式、正文用 text`, notice.includes('这一轮回复太长被截断了'), notice.slice(0, 50))
    const restored = await page.evaluate(() => !!document.querySelector('.mx-notice--restored'))
    check(`W${width} B mock restored 提示块存在`, restored)

    const deliv = await waitFn(page, () => (document.querySelectorAll('.file--deliv').length === 1 ? true : null), null, 6000)
    const pathTxt = await page.evaluate(() => { const el = document.querySelector('.file--deliv .file__path'); return el ? el.innerText || '' : '' })
    const sizeTxt = await page.evaluate(() => { const el = document.querySelector('.file--deliv .file__size'); return el ? el.innerText || '' : '' })
    check(
      `W${width} B mock 交付物卡显示超长 path 与 size`,
      !!deliv && pathTxt.includes('very-long-directory-name-for-deliverable-card-wrap-check') && sizeTxt === '20 KB',
      `path=${pathTxt.slice(0, 36)} size=${sizeTxt}`
    )
    const plain = await page.evaluate(() => ({
      n: document.querySelectorAll('.file:not(.file--deliv)').length,
      meta: document.querySelectorAll('.file:not(.file--deliv) .file__meta').length
    }))
    check(`W${width} B mock 无 path/size 的交付物走原版卡片（不显示元信息行）`, plain.n === 1 && plain.meta === 0, JSON.stringify(plain))
    await page.evaluate(() => { const b = document.querySelector('.file--deliv .file__reveal'); if (b) b.click() })
    const tRev = await waitToast(page, '已在电脑上显示')
    check(`W${width} B mock 点「在电脑上显示」成功 toast`, !!tRev, tRev || '')

    const ov = await overflow(page)
    check(`W${width} B mock 对话页无横向溢出`, ov.sw <= ov.cw + 1, `doc ${ov.sw}/${ov.cw}`)
    check(`W${width} B mock 页无 pageerror`, errors.length === 0, errors.join(' | '))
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
  if (BREAK === 'no-cap-gate') patchFile(PLUS_REAL, CAP_GATE_RE, 'const chatBg = true')
  else if (BREAK === 'merge-bg')
    patchFile(
      PLUS_REAL,
      BG_REPLACE_RE,
      'const prev = this.chatBg.get(f.sid) ?? []\n    const map = new Map(this.chatBg)\n    if (next.length) map.set(f.sid, [...prev, ...next])'
    )
  else if (BREAK === 'no-block-text') patchFile(DATA, BLOCK_TEXT_RE, "{ k: 'error' },")
  else if (BREAK === 'no-reveal') patchFile(DELIV, REVEAL_ARGS_RE, "tool: 'wrong', index: -1")
  else if (BREAK === 'no-capsule-gate') patchFile(BG_CAPSULE, BG_RUNNING_RE, 'return tasks ? [...tasks] : []')
  else if (BREAK === 'no-capsule-merge')
    patchFile(
      INPUT_CAPSULES,
      CAPS_MERGE_RE,
      'return (\n    <>\n      <BgCapsule sid={sid} tasks={tasks} act={act} onNotice={onNotice} />\n      <TodoCapsule state={todo} />\n    </>\n  )'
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

/** 每个 --break 对应「必须变红的那条断言」与说明。 */
const BREAK_CASES = {
  'no-cap-gate': {
    features: ['board', 'chat'],
    run: (page) => runNoCap(page, 390),
    red: 'A3 无 chat-bg 能力位时不显示胶囊（收到快照也不收）',
    say: '去掉 chat-bg 能力位判断后「无能力位不显示胶囊」断言确变红'
  },
  'merge-bg': {
    features: ['board', 'chat', 'chat-bg'],
    run: (page) => runBg(page, 390),
    red: 'A1 第二份 plus_chat_bg 快照整份替换（旧任务消失，不合并）',
    say: '把快照整份替换改成合并后「第二份快照整份替换」断言确变红'
  },
  'no-block-text': {
    staticOnly: true,
    red: 'C1 mock 的三种新块都带非空 text（旧手机 note 兜底）',
    say: '去掉 error 块的 text 后「三种新块都带非空 text」断言确变红'
  },
  'no-reveal': {
    features: ['board', 'chat', 'chat-bg'],
    run: (page) => runDeliverable(page, 390),
    red: 'A4 点「在电脑上显示」发出 reveal 帧（tool + index）',
    say: '把 reveal 参数改错后「发出 reveal 帧（tool + index）」断言确变红'
  },
  'no-capsule-gate': {
    features: ['board', 'chat', 'chat-bg'],
    run: (page) => runCapsules(page, 390),
    red: 'A5 无在跑任务且清单全完成时两条胶囊都不渲染',
    say: '把「有在跑任务」的判定改成列表非空后「两条都不渲染」断言确变红'
  },
  'no-capsule-merge': {
    features: ['board', 'chat', 'chat-bg'],
    run: (page) => runCapsules(page, 390),
    red: 'A5 两者都有时合并成一个胶囊（一行摘要：在跑数 + 待办完成数）',
    say: '两条都有时改回各自渲染后「合并成一个胶囊」断言确变红'
  }
}

async function runBreak(browser) {
  const c = BREAK_CASES[BREAK]
  if (!c.staticOnly) {
    const { page, errors, chat } = await openHarness(browser, 390, c.features)
    try {
      check(`break ${BREAK} 注入生效：对话页打开`, !!chat)
      await c.run(page)
      check(`break ${BREAK} 无 pageerror`, errors.length === 0, errors.join(' | '))
    } finally {
      await page.close().catch(() => {})
    }
  }
  const red = results.find((r) => r.id === c.red)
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
  await buildMock()
  runStatic()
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
      label: 'check-121-mobile-blocks',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu', '--lang=zh-CN'],
      viewport: { width: 390, height: 844 }
    })
    if (BREAK) await runBreak(browser)
    else {
      for (const width of [390, 320]) {
        await runHarness(browser, width)
        await runMock(browser, width)
      }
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
  cleanupBundle()
})

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
