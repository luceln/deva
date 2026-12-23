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
 *
 * ## 反向注入
 *   `--break=drop-preview-frame`   临时从磁盘去掉 `plus-real.ts` 的 `case 'plus_preview'` 分支 → D 的清单必为空（红）。
 *   `--break=drop-mock-previews`   临时去掉 `mock/backend.ts` 注入的 `previews` 字段 → mock 入口必消失（红）。
 *
 * 用法：
 *   node .deva/qa/check-148-preview-entry.cjs
 *   node .deva/qa/check-148-preview-entry.cjs --break=drop-preview-frame
 *   node .deva/qa/check-148-preview-entry.cjs --break=drop-mock-previews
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
const PLUS_V = 1

const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))

const BREAKS = ['drop-preview-frame', 'drop-mock-previews']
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
        clickable: !!card.querySelector('button.mx-card__main')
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

async function runBreak(browser) {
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
function patchDisk() {
  if (BREAK === 'drop-preview-frame') {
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
  } catch {
    /* ignore */
  }
  origReal = null
  origBackend = null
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
