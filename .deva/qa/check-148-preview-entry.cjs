#!/usr/bin/env node
/**
 * #148 判据：手机端原型入口消费 `plus_preview` 清单帧（真 `?mock=1` App + 真 frame harness + 真无头 Chrome）。
 *
 * ## 守什么
 * A mock 入口：抽屉「原型预览」进入清单页，列出 ready / building / failed 三态；building 显示进行中提示、
 *   failed 显示错误文案（不白屏）、ready 可点。
 * B 打开预览：点 ready 项 → 原生 dialog 全屏浮层，里面是既有 `PreviewFrame` 的 iframe（sandbox="allow-scripts"、
 *   srcdoc 带 `data-mock-preview="pv_mobile"`，证明走的是既有 gz+srcdoc 链路而不是自拼路径）；可关闭回列表。
 * C 390 / 320 两宽无横向溢出（documentElement.scrollWidth <= clientWidth），无 pageerror。
 * D 空态 / 重连恢复（真实帧路径，`plus-harness.html`）：`plus_caps` 含 preview 但清单为空 → 空态；
 *   收到 `plus_preview` 清单 → 2 条；重复同 rev 帧 → 仍 2 条；模拟重连（`ok` 重置 → caps → 整份清单）
 *   → 仍 2 条（不堆重复）。
 * E #170 失败行「重试」（真实帧路径，`plus-harness.html`）：failed 行有「重试」按钮、building / ready 行没有；
 *   点击发 `plus_chat_act` 帧带 `{ k:'preview-retry', id }`（`sid` = 主对话）；点击后该行先显示「构建中」且按钮消失（防连点）；
 *   回执 `data.ok:false` 显示 `data.message` 并恢复可点；帧级 `ok:false` 显示其 message 并恢复；缺 message 时用兜底文案；
 *   回执 `ok:true` 后清单把该 id 变 building → ready，行变成可点（可打开）。
 *
 * ## 反向注入
 *   `--break=drop-preview-frame`   临时从磁盘去掉 `plus-real.ts` 的 `case 'plus_preview'` 分支 → D 的清单必为空（红）。
 *   `--break=drop-mock-previews`   临时去掉 `mock/backend.ts` 注入的 `previews` 字段 → mock 入口必消失（红）。
 *   `--break=no-retry-button`      临时去掉 `PreviewsPage.tsx` 的「重试」按钮 → E 的「failed 行有重试按钮」必红。
 *   `--break=retry-wrong-id`       把 `PreviewsPage.tsx` 发出的 `preview-retry` 的 `id` 改错 → E 的「帧带 item.id」必红。
 *
 * 用法：
 *   node .deva/qa/check-148-preview-entry.cjs
 *   node .deva/qa/check-148-preview-entry.cjs --break=drop-preview-frame
 *   node .deva/qa/check-148-preview-entry.cjs --break=drop-mock-previews
 *   node .deva/qa/check-148-preview-entry.cjs --break=no-retry-button
 *   node .deva/qa/check-148-preview-entry.cjs --break=retry-wrong-id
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
const PORT = Number(process.env.QA148_PORT || 5221)
const BASE = `http://127.0.0.1:${PORT}`
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''
const CFG = path.join(APP, '.qa148.tmp.config.ts')
const REAL = path.join(APP, 'src', 'mobile-plus', 'plus-real.ts')
const BACKEND = path.join(APP, 'src', 'mobile-plus', 'mock', 'backend.ts')
const REAL_RE = /( *)case 'plus_preview':\r?\n\s*this\.onPreview\(f\)\r?\n\s*return\r?\n/
const BACKEND_RE = /,(\r?\n\s*)previews: \{ items: PREVIEWS \}/
const PREVIEWS_PAGE = path.join(APP, 'src', 'mobile-plus', 'features', 'previews', 'PreviewsPage.tsx')
/** 反向注入锚点：去掉重试按钮 / 把 preview-retry 的 id 改错。 */
const RETRY_BTN_RE = /item\.status === 'failed' && !retrying && canRetry && \(/
const RETRY_ID_RE = /k: 'preview-retry', id: item\.id/
const PLUS_V = 1

const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))

const BREAKS = ['drop-preview-frame', 'drop-mock-previews', 'no-retry-button', 'retry-wrong-id']
if (BREAK && !BREAKS.includes(BREAK)) {
  console.error(`未知的 --break=${BREAK}（可选：${BREAKS.join(' / ')}）`)
  process.exit(1)
}

let pass = 0
let fail = 0
const results = []
function check(id, cond, detail) {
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

let server = null
let serverLog = ''
function startServer() {
  writeConfig()
  const viteBin = path.join(REPO, 'node_modules', 'vite', 'bin', 'vite.js')
  server = spawn(process.execPath, [viteBin, '--config', CFG], { cwd: APP, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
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
    if ((await httpGet(BASE + '/')) === 200) return true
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

async function waitFn(page, fn, arg, timeout = 8000, interval = 100) {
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
function overflow(page, selector) {
  return page.evaluate((s) => {
    const de = document.documentElement
    const el = s ? document.querySelector(s) : null
    return { docSW: de.scrollWidth, docCW: de.clientWidth, sw: el ? el.scrollWidth : null, cw: el ? el.clientWidth : null }
  }, selector)
}
async function mkPage(browser, width) {
  const page = await browser.newPage()
  await page.setViewport({ width, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true })
  const errors = []
  page.on('pageerror', (e) => errors.push(String((e && e.message) || e)))
  return { page, errors }
}

/** 打开抽屉并点「原型预览」；返回是否进入清单页。 */
async function gotoPreviews(page) {
  if (await page.evaluate(() => !!document.querySelector('.mx-previews'))) return true
  await page.evaluate(() => {
    const b = document.querySelector('header.tb .ib')
    if (b) b.click()
  })
  const hasEntry = await waitFn(page, () => ([...document.querySelectorAll('.nav')].some((e) => (e.innerText || '').includes('原型预览')) ? true : null), null, 6000)
  if (!hasEntry) return false
  await clickTextSel(page, '.nav', '原型预览')
  return !!(await waitFn(page, () => (document.querySelector('.mx-previews') ? true : null), null, 8000))
}

function previewRows(page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.mx-pvlist .mx-card')].map((card) => {
      const q = (s) => card.querySelector(s)
      return {
        title: (q('.mx-card__title')?.textContent || '').trim(),
        chip: (q('.mx-pvst')?.textContent || '').trim(),
        chipClass: q('.mx-pvst')?.className || '',
        err: (q('.mx-pv__err')?.textContent || '').trim(),
        hint: (q('.mx-pv__hint')?.textContent || '').trim(),
        warn: (q('.mx-pv__warn')?.textContent || '').trim(),
        clickable: !!card.querySelector('button.mx-card__main'),
        retry: !!q('button.mx-pv__retry')
      }
    })
  )
}

async function runMock(browser, width) {
  const { page, errors } = await mkPage(browser, width)
  try {
    await page.goto(BASE + '/?mock=1', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const home = await waitFn(page, () => (document.querySelector('.row__title') ? true : null), null, 12000)
    check(`W${width} 首页就绪`, home)
    const entered = await gotoPreviews(page)
    check(`W${width} 抽屉「原型预览」进入清单页`, entered)

    const rows = await previewRows(page)
    check(`W${width} 清单列出 5 条（ready/building/failed + 长标题）`, rows.length === 5, `count=${rows.length}`)
    const ready = rows.filter((r) => r.chipClass.includes('mx-pvst--ready'))
    const building = rows.find((r) => r.chipClass.includes('mx-pvst--building'))
    const failed = rows.find((r) => r.chipClass.includes('mx-pvst--failed'))
    check(`W${width} ready 项为可点按钮`, ready.length >= 2 && ready.every((r) => r.clickable), JSON.stringify(ready.map((r) => r.clickable)))
    check(`W${width} building 显示「构建中」+ 进行中提示`, !!building && building.chip === '构建中' && building.hint.length > 0, JSON.stringify(building))
    check(`W${width} failed 显示「构建失败」+ 错误文案（不白屏）`, !!failed && failed.chip === '构建失败' && failed.err.includes('构建失败'), JSON.stringify(failed))
    check(`W${width} 超长标题样例存在（中文≥60）`, rows.some((r) => [...r.title].filter((c) => /\p{Script=Han}/u.test(c)).length >= 60), rows.map((r) => [...r.title].length).join(','))

    const ovList = await overflow(page, '.mx-scroll')
    check(`W${width} 清单页无横向溢出`, ovList.docSW <= ovList.docCW + 1 && ovList.sw <= ovList.cw + 1, JSON.stringify(ovList))

    /* 打开手机端 ready 预览（既有 sandbox iframe） */
    const clicked = await page.evaluate(() => {
      const card = [...document.querySelectorAll('.mx-pvlist .mx-card')].find((c) => (c.querySelector('.mx-card__title')?.textContent || '').includes('手机端原型预览'))
      const b = card && card.querySelector('button.mx-card__main')
      if (!b) return false
      b.click()
      return true
    })
    check(`W${width} 点 ready 项`, clicked)
    const opened = await waitFn(page, () => (document.querySelector('dialog.mx-pvover[open]') ? true : null), null, 6000)
    check(`W${width} 打开全屏浮层`, opened)
    const frame = await waitFn(
      page,
      () => {
        const d = document.querySelector('dialog.mx-pvover[open]')
        const f = d && d.querySelector('iframe.pv__frame')
        if (!f) return null
        const sd = f.getAttribute('srcdoc') || ''
        if (!sd.includes('data-mock-preview="pv_mobile"')) return null
        return { sandbox: f.getAttribute('sandbox') || '', hasMarker: sd.includes('data-mock-preview="pv_mobile"') }
      },
      null,
      12000
    )
    check(`W${width} 走既有 sandbox iframe（srcdoc + allow-scripts）`, !!(frame && frame.sandbox === 'allow-scripts' && frame.hasMarker), JSON.stringify(frame))
    /* 原型外壳不挂「假数据」角标：它浮在预览右上角会挡住原型内容，原型要与正式界面一致。
       外壳的拉取中 / 失败 / 重试是产品功能，仍要保留（见 E 段），这里只守角标不回来。 */
    const badge = await page.evaluate(() => {
      const d = document.querySelector('dialog.mx-pvover[open]')
      if (!d) return null
      return { badges: d.querySelectorAll('.pv__badge').length, hasMockText: (d.innerText || '').includes('假数据') }
    })
    check(`W${width} 预览无「假数据」角标`, !!badge && badge.badges === 0 && !badge.hasMockText, JSON.stringify(badge))
    const ovOver = await overflow(page, null)
    check(`W${width} 浮层全屏且无横向溢出`, ovOver.docSW <= ovOver.docCW + 1, JSON.stringify(ovOver))
    const closed = await page.evaluate(() => {
      const b = document.querySelector('dialog.mx-pvover[open] button.mx-iconbtn')
      if (!b) return false
      b.click()
      return true
    })
    const gone = await waitFn(page, () => (document.querySelector('dialog.mx-pvover[open]') ? null : true), null, 4000)
    check(`W${width} 关闭浮层回到清单`, closed && !!gone)
    check(`W${width} mock 清单页无 pageerror`, errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/** 真实帧路径：caps 含 preview、空清单空态、清单 2 条、重复帧不重复、重连整份恢复 2 条。 */
async function runHarness(browser) {
  const { page, errors } = await mkPage(browser, 390)
  try {
    await page.goto(BASE + '/plus-harness.html', { waitUntil: 'domcontentloaded', timeout: 20000 })
    const home = await waitFn(page, () => (document.querySelector('.row__title') ? true : null), null, 12000)
    check('H 真实帧 harness 就绪', home)
    const emit = (f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)

    await emit({ t: 'plus_caps', v: PLUS_V, features: ['board', 'preview'] })
    const entered = await gotoPreviews(page)
    check('H caps 含 preview 后入口出现', entered)
    const emptyText = await waitFn(
      page,
      () => {
        const el = document.querySelector('.mx-previews .mx-empty')
        return el && (el.innerText || '').includes('还没有可查看的原型') ? true : null
      },
      null,
      5000
    )
    check('H 空清单显示空态', !!emptyText)

    const items = [
      { id: 'h_mobile', title: '手机端原型 A', status: 'ready', updatedAt: Date.now(), sid: 's1', tool: 'present_files', index: 0, kind: 'mobile' },
      { id: 'h_building', title: '还在构建的原型 B', status: 'building', updatedAt: Date.now() - 1000 }
    ]
    await emit({ t: 'plus_preview', k: 'list', rev: 1, items })
    let n = await waitFn(page, () => document.querySelectorAll('.mx-pvlist .mx-card').length || null, null, 6000)
    check('H 收到清单帧后显示 2 条', n === 2, `count=${n}`)

    await emit({ t: 'plus_preview', k: 'list', rev: 1, items })
    await sleep(400)
    n = await page.evaluate(() => document.querySelectorAll('.mx-pvlist .mx-card').length)
    check('H 同 rev 重复帧不重复堆条目', n === 2, `count=${n}`)

    /* 模拟断线重连：ok 会 reset 清空，随后 caps + 整份清单按「首帧带当前值」重建。 */
    await emit({ t: 'ok', v: 1, desk: { id: 'harness-desk', computer: '测试电脑' }, device: { id: 'harness-device', name: '手机' }, sessions: [], prompts: [], vapid: null })
    await emit({ t: 'plus_caps', v: PLUS_V, features: ['board', 'preview'] })
    await emit({ t: 'plus_preview', k: 'list', rev: 2, items })
    const reentered = await gotoPreviews(page)
    check('H 重连后仍能进入清单页', reentered)
    n = await waitFn(page, () => document.querySelectorAll('.mx-pvlist .mx-card').length || null, null, 6000)
    check('H 断线重连后清单恢复 2 条（不堆重复）', n === 2, `count=${n}`)
    const ovH = await overflow(page, '.mx-scroll')
    check('H 清单页 390 无横向溢出', ovH.docSW <= ovH.docCW + 1 && ovH.sw <= ovH.cw + 1, JSON.stringify(ovH))
    check('H 真实帧页无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

/** 真实帧 harness：声明 preview + chat 能力，进原型页，发一份指定清单；返回 emit。 */
async function openRetryHarness(browser, items) {
  const { page, errors } = await mkPage(browser, 390)
  await page.goto(BASE + '/plus-harness.html', { waitUntil: 'domcontentloaded', timeout: 20000 })
  const home = await waitFn(page, () => (document.querySelector('.row__title') ? true : null), null, 12000)
  const emit = (f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
  if (home) {
    await emit({ t: 'plus_caps', v: PLUS_V, features: ['board', 'preview', 'chat'] })
    await gotoPreviews(page)
    await emit({ t: 'plus_preview', k: 'list', rev: 1, items })
    await waitFn(page, () => (document.querySelectorAll('.mx-pvlist .mx-card').length ? true : null), null, 6000)
  }
  return { page, errors, emit, home }
}

/** 点某一行里的「重试」按钮；返回是否点到了。 */
function clickRetry(page, titlePart) {
  return page.evaluate((t) => {
    const card = [...document.querySelectorAll('.mx-pvlist .mx-card')].find((c) =>
      (c.querySelector('.mx-card__title')?.textContent || '').includes(t)
    )
    const b = card && card.querySelector('button.mx-pv__retry')
    if (!b) return false
    b.click()
    return true
  }, titlePart)
}

/** 取最后一条 `plus_chat_act` 且 `act.k === 'preview-retry'` 的发送帧。 */
function lastRetryFrame(page) {
  return waitFn(
    page,
    () => {
      const list = ((window.__plusHarness && window.__plusHarness.sent) || []).filter(
        (x) => x.t === 'plus_chat_act' && x.act && x.act.k === 'preview-retry'
      )
      return list.length ? list[list.length - 1] : null
    },
    null,
    3000
  )
}

/** E #170：失败行「重试」按钮 → 发帧 → 回执（成功 / 两种失败）→ 清单变 building → ready。 */
async function runRetry(browser) {
  const now = Date.now()
  const failItem = { id: 'h_failed', title: '失败的原型', status: 'failed', updatedAt: now, error: '构建失败：第一次的旧错误', kind: 'mobile' }
  const buildItem = { id: 'h_building', title: '构建中的原型', status: 'building', updatedAt: now - 1000, kind: 'mobile' }
  const readyItem = { id: 'h_ready', title: '可查看的原型', status: 'ready', updatedAt: now - 2000, sid: 's1', tool: 'present_files', index: 0, kind: 'mobile' }
  const { page, errors, emit, home } = await openRetryHarness(browser, [failItem, buildItem, readyItem])
  try {
    check('E 真实帧 harness 就绪（含 preview + chat 能力）', home)
    let rows = await previewRows(page)
    const failed0 = rows.find((r) => r.title.includes('失败的原型'))
    const build0 = rows.find((r) => r.title.includes('构建中的原型'))
    const ready0 = rows.find((r) => r.title.includes('可查看的原型'))
    check('E failed 行有「重试」按钮', !!failed0 && failed0.retry, JSON.stringify(failed0))
    check('E building / ready 行没有「重试」按钮', !!build0 && !build0.retry && !!ready0 && !ready0.retry, JSON.stringify([build0, ready0]))

    /* 点「重试」→ 发帧 → 行先变「构建中」且按钮消失 */
    check('E 点 failed 行的「重试」', await clickRetry(page, '失败的原型'))
    const act1 = await lastRetryFrame(page)
    check(
      'E 点击发出 plus_chat_act 帧带 { k:preview-retry, id }',
      !!act1 && act1.act.id === 'h_failed' && typeof act1.rid === 'string' && !!act1.rid,
      JSON.stringify(act1)
    )
    check('E 帧的 sid 用主对话（失败项没有自己的 sid 时回落）', !!act1 && act1.sid === 's1', act1 && act1.sid)
    rows = await previewRows(page)
    const failedBusy = rows.find((r) => r.title.includes('失败的原型'))
    check(
      'E 点击后该行先显示「构建中」且按钮消失（防连点）',
      !!failedBusy && failedBusy.chip === '构建中' && !failedBusy.retry,
      JSON.stringify(failedBusy)
    )
    const sentBefore = await page.evaluate(() => (window.__plusHarness.sent || []).filter((x) => x.t === 'plus_chat_act').length)
    const again = await clickRetry(page, '失败的原型')
    await sleep(200)
    const sentAfter = await page.evaluate(() => (window.__plusHarness.sent || []).filter((x) => x.t === 'plus_chat_act').length)
    check('E 重试在途时点不到按钮（不发第二条帧）', again === false && sentAfter === sentBefore, `again=${again} ${sentBefore}->${sentAfter}`)

    /* 回执 data.ok:false：显示 data.message，恢复可点 */
    await emit({ t: 'plus_chat_act_result', rid: act1.rid, ok: true, k: 'preview-retry', data: { ok: false, error: 'not-built', message: '构建失败：重试回执里的新文案' } })
    const dataFail = await waitFn(
      page,
      (msg) => {
        const r = [...document.querySelectorAll('.mx-pvlist .mx-card')]
          .map((card) => ({ title: (card.querySelector('.mx-card__title')?.textContent || '').trim(), err: (card.querySelector('.mx-pv__err')?.textContent || '').trim(), retry: !!card.querySelector('button.mx-pv__retry') }))
          .find((x) => x.title.includes('失败的原型'))
        return r && r.err.includes(msg) && r.retry ? r : null
      },
      '重试回执里的新文案',
      3000
    )
    check('E 回执 data.ok:false 时行内显示 data.message 并恢复「重试」', !!dataFail, JSON.stringify(dataFail))

    /* 帧级 ok:false：显示其 message，恢复可点 */
    check('E 第二次点「重试」', await clickRetry(page, '失败的原型'))
    const act2 = await lastRetryFrame(page)
    await emit({ t: 'plus_chat_act_result', rid: act2.rid, ok: false, error: 'invalid', message: '电脑端拒绝了这次重试' })
    const frameFail = await waitFn(
      page,
      (msg) => {
        const r = [...document.querySelectorAll('.mx-pvlist .mx-card')]
          .map((card) => ({ title: (card.querySelector('.mx-card__title')?.textContent || '').trim(), err: (card.querySelector('.mx-pv__err')?.textContent || '').trim(), retry: !!card.querySelector('button.mx-pv__retry') }))
          .find((x) => x.title.includes('失败的原型'))
        return r && r.err.includes(msg) && r.retry ? r : null
      },
      '电脑端拒绝了这次重试',
      3000
    )
    check('E 回执 ok:false 时行内显示 message 并恢复「重试」', !!frameFail, JSON.stringify(frameFail))

    /* data.ok:false 但没有 message：用现有兜底文案 */
    check('E 第三次点「重试」', await clickRetry(page, '失败的原型'))
    const act3 = await lastRetryFrame(page)
    await emit({ t: 'plus_chat_act_result', rid: act3.rid, ok: true, k: 'preview-retry', data: { ok: false } })
    const fallback = await waitFn(
      page,
      (msg) => {
        const r = [...document.querySelectorAll('.mx-pvlist .mx-card')]
          .map((card) => ({ title: (card.querySelector('.mx-card__title')?.textContent || '').trim(), err: (card.querySelector('.mx-pv__err')?.textContent || '').trim(), retry: !!card.querySelector('button.mx-pv__retry') }))
          .find((x) => x.title.includes('失败的原型'))
        return r && r.err.includes(msg) && r.retry ? r : null
      },
      '原型构建失败，请在电脑上查看原因',
      3000
    )
    check('E data.ok:false 缺 message 时用现有兜底文案', !!fallback, JSON.stringify(fallback))

    /* 成功：回执 ok → 清单变 building → ready，行变成可点（可打开） */
    check('E 第四次点「重试」', await clickRetry(page, '失败的原型'))
    const act4 = await lastRetryFrame(page)
    await emit({ t: 'plus_chat_act_result', rid: act4.rid, ok: true, k: 'preview-retry', data: { ok: true } })
    await emit({
      t: 'plus_preview',
      k: 'list',
      rev: 2,
      items: [{ ...failItem, status: 'building', updatedAt: now + 1000 }, buildItem, readyItem]
    })
    const buildingAfter = await waitFn(
      page,
      () => {
        const r = [...document.querySelectorAll('.mx-pvlist .mx-card')]
          .map((card) => ({ title: (card.querySelector('.mx-card__title')?.textContent || '').trim(), chip: (card.querySelector('.mx-pvst')?.textContent || '').trim(), retry: !!card.querySelector('button.mx-pv__retry') }))
          .find((x) => x.title.includes('失败的原型'))
        return r && r.chip === '构建中' && !r.retry ? r : null
      },
      null,
      4000
    )
    check('E 回执 ok 后清单变 building：该行显示「构建中」且无「重试」', !!buildingAfter, JSON.stringify(buildingAfter))
    await emit({
      t: 'plus_preview',
      k: 'list',
      rev: 3,
      items: [{ ...failItem, status: 'ready', updatedAt: now + 2000, sid: 's1', tool: 'present_files', index: 0 }, buildItem, readyItem]
    })
    const readyAfter = await waitFn(
      page,
      () => {
        const card = [...document.querySelectorAll('.mx-pvlist .mx-card')].find((c) =>
          (c.querySelector('.mx-card__title')?.textContent || '').includes('失败的原型')
        )
        if (!card) return null
        const chip = (card.querySelector('.mx-pvst')?.textContent || '').trim()
        const openable = !!card.querySelector('button.mx-card__main')
        const retry = !!card.querySelector('button.mx-pv__retry')
        return chip === '可查看' && openable && !retry ? { chip, openable, retry } : null
      },
      null,
      4000
    )
    check('E 回执 ok 后清单变 ready：该行变成可点（可打开）', !!readyAfter, JSON.stringify(readyAfter))
    check('E 重试用例无 pageerror', errors.length === 0, errors.join(' | '))
  } finally {
    await page.close().catch(() => {})
  }
}

async function runBreak(browser) {
  if (BREAK === 'no-retry-button' || BREAK === 'retry-wrong-id') {
    const disk = fs.readFileSync(PREVIEWS_PAGE, 'utf8')
    const anchor = BREAK === 'no-retry-button' ? RETRY_BTN_RE : RETRY_ID_RE
    check(`break 注入已生效（PreviewsPage.tsx 锚点已改）`, !anchor.test(disk))
    const now = Date.now()
    const items = [
      { id: 'h_failed', title: '失败的原型', status: 'failed', updatedAt: now, error: '构建失败：旧错误', kind: 'mobile' },
      { id: 'h_ready', title: '可查看的原型', status: 'ready', updatedAt: now - 1000, sid: 's1', tool: 'present_files', index: 0, kind: 'mobile' }
    ]
    const { page, errors } = await openRetryHarness(browser, items)
    try {
      if (BREAK === 'no-retry-button') {
        const rows = await previewRows(page)
        const failed = rows.find((r) => r.title.includes('失败的原型'))
        check('RED 去掉重试按钮后 failed 行确实没有按钮（预期断言变红）', !!failed && !failed.retry, JSON.stringify(failed))
      } else {
        await clickRetry(page, '失败的原型')
        const act = await lastRetryFrame(page)
        check('RED 把 preview-retry 的 id 改错后帧里的 id 不再是 item.id（预期断言变红）', !!act && act.act.id !== 'h_failed', JSON.stringify(act && act.act))
      }
      check('break 无 pageerror', errors.length === 0, errors.join(' | '))
      process.exitCode = results.every((r) => r.good) ? 0 : 1
      console.log(results.every((r) => r.good) ? '\n[qa] 反向通过：注入后预期断言确变红' : '\n[qa] 反向失败：断言未变红')
    } finally {
      await page.close().catch(() => {})
    }
    return
  }
  if (BREAK === 'drop-preview-frame') {
    const disk = fs.readFileSync(REAL, 'utf8')
    check('break 注入已生效（plus-real.ts 已去掉 plus_preview 分支）', !REAL_RE.test(disk))
    const { page, errors } = await mkPage(browser, 390)
    try {
      await page.goto(BASE + '/plus-harness.html', { waitUntil: 'domcontentloaded', timeout: 20000 })
      await waitFn(page, () => (document.querySelector('.row__title') ? true : null), null, 12000)
      const emit = (f) => page.evaluate((x) => window.__plusHarness && window.__plusHarness.emit(x), f)
      await emit({ t: 'plus_caps', v: PLUS_V, features: ['board', 'preview'] })
      await gotoPreviews(page)
      await emit({ t: 'plus_preview', k: 'list', rev: 1, items: [{ id: 'x', title: '原型 X', status: 'ready', updatedAt: Date.now(), sid: 's1', tool: 'present_files', index: 0, kind: 'mobile' }] })
      await sleep(600)
      const n = await page.evaluate(() => document.querySelectorAll('.mx-pvlist .mx-card').length)
      check('RED 去掉 plus_preview 分支后清单为空（帧管道被切断）', n === 0, `count=${n}`)
      check('break 无 pageerror', errors.length === 0, errors.join(' | '))
      process.exitCode = results.every((r) => r.good) ? 0 : 1
      console.log(results.every((r) => r.good) ? '\n[qa] 反向通过：切断帧管道后清单确为空' : '\n[qa] 反向失败：清单仍有条目')
    } finally {
      await page.close().catch(() => {})
    }
    return
  }
  /* drop-mock-previews */
  const disk = fs.readFileSync(BACKEND, 'utf8')
  check('break 注入已生效（mock/backend.ts 已去掉 previews 注入）', !BACKEND_RE.test(disk))
  const { page, errors } = await mkPage(browser, 390)
  try {
    await page.goto(BASE + '/?mock=1', { waitUntil: 'domcontentloaded', timeout: 20000 })
    await waitFn(page, () => (document.querySelector('.row__title') ? true : null), null, 12000)
    const entered = await gotoPreviews(page)
    check('RED 去掉 mock previews 注入后原型入口消失', !entered)
    check('break 无 pageerror', errors.length === 0, errors.join(' | '))
    process.exitCode = results.every((r) => r.good) ? 0 : 1
    console.log(results.every((r) => r.good) ? '\n[qa] 反向通过：去掉 mock 清单注入后入口确消失' : '\n[qa] 反向失败：入口仍出现')
  } finally {
    await page.close().catch(() => {})
  }
}

let origReal = null
let origBackend = null
let origPage = null
function patchDisk() {
  if (BREAK === 'no-retry-button' || BREAK === 'retry-wrong-id') {
    origPage = fs.readFileSync(PREVIEWS_PAGE, 'utf8')
    const re = BREAK === 'no-retry-button' ? RETRY_BTN_RE : RETRY_ID_RE
    const patched = origPage.replace(
      re,
      BREAK === 'no-retry-button' ? 'false && (' : "k: 'preview-retry', id: 'wrong-' + item.id"
    )
    if (patched === origPage) throw new Error(`反向注入锚点未命中：PreviewsPage.tsx ${BREAK}`)
    fs.writeFileSync(PREVIEWS_PAGE, patched)
  } else if (BREAK === 'drop-preview-frame') {
    origReal = fs.readFileSync(REAL, 'utf8')
    const patched = origReal.replace(REAL_RE, '')
    if (patched === origReal) throw new Error('反向注入锚点未命中：plus-real.ts 无 plus_preview 分支')
    fs.writeFileSync(REAL, patched)
  } else if (BREAK === 'drop-mock-previews') {
    origBackend = fs.readFileSync(BACKEND, 'utf8')
    const patched = origBackend.replace(BACKEND_RE, '')
    if (patched === origBackend) throw new Error('反向注入锚点未命中：backend.ts 无 previews 注入')
    fs.writeFileSync(BACKEND, patched)
  }
}
function restoreDisk() {
  try {
    if (origReal != null) fs.writeFileSync(REAL, origReal)
    if (origBackend != null) fs.writeFileSync(BACKEND, origBackend)
    if (origPage != null) fs.writeFileSync(PREVIEWS_PAGE, origPage)
  } catch {
    /* ignore */
  }
  origReal = null
  origBackend = null
  origPage = null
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
  let browser = null
  let infraError = false
  try {
    browser = await launchQaBrowser(puppeteer, {
      label: 'check-148-preview-entry',
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-gpu'],
      viewport: { width: 390, height: 844 }
    })
    if (BREAK) await runBreak(browser)
    else {
      for (const width of [390, 320]) await runMock(browser, width)
      await runHarness(browser)
      await runRetry(browser)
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
