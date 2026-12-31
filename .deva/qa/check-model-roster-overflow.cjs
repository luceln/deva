#!/usr/bin/env node
/**
 * 模型总览（`.mr__card`）目标列长模型名溢出的判据（2026-12-31，用户截图反馈）：
 *
 *   选中一行 → 右侧「改成」目标下拉选一个长模型名（mock 的「Qwen3-Coder-480B-A35B-Instruct-2025-09-Optimized」）→
 *   该行进入「待应用」，下拉同一行右侧出现 `.mr__slot.is-pending`（「待应用」）。
 *
 *   缺陷（修前实测）：`.mr__rowsel { display: block }`（model-roster.css，晚于 app.css 加载）盖掉了
 *   `.select { display: flex }`，`<button>` 变成块容器里的行内 span，`.select__label` 的
 *   `overflow: hidden; text-overflow: ellipsis` 对行内元素不生效 → 长名字从按钮右边溢出去，
 *   压过右侧「待应用」文本（label right 1186.5 vs 按钮 right 1055，td 右缘 1071）。
 *
 * 断言（宽窗 1440 与窄窗 700 各一遍，真浏览器几何 + 计算样式）：
 *   W1 目标下拉的触发框是 flex 容器，且内部 label 是块化的弹性项（不是行内）
 *   W2 label 落在按钮内：label.right ≤ 按钮 right − 1（含 1px 边框），caret.right ≤ 按钮 right
 *   W3 长名字被省略：label.scrollWidth > label.clientWidth（text-overflow 生效），且 text-overflow 仍是 ellipsis
 *   W4 行内状态（待应用 `.mr__slot.is-pending`）还在、与按钮不重叠：slot.left ≥ 按钮 right，label.right ≤ slot.left
 *   W5 表格区没有横向溢出：`.mr__scroll.scrollWidth ≤ clientWidth + 1`
 *   W6 该行仍是 36px 高（状态出现不改行高，宽窗）
 *   W7 其余行的目标下拉照旧（「保持不变」），行数与行顺序不变
 *   E  全程无 pageerror / console error
 *
 * 反向注入（`--break=block-rowsel`）：把 `.mr__rowsel` 的 `display: block` 加回去 → W1–W4、WN1–WN4、W5 应转红。
 *
 * 用法：
 *   node .deva/qa/check-model-roster-overflow.cjs
 *   node .deva/qa/check-model-roster-overflow.cjs --break=block-rowsel
 * 退出码：0 全通过（注入模式 = 该红的都红了且没有预期外的红）；1 有失败 / 注入没打红。
 */
'use strict'
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const SHOTS = path.join(REPO, '.deva', 'design', 'shots')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
const BREAK_ANCHOR = {
  'block-rowsel': {
    file: 'renderer/src/redesign/model-roster.css',
    from: '.mr__rowsel {\n  width: 100%;\n  min-width: 0;\n}',
    to: '.mr__rowsel {\n  display: block;\n  width: 100%;\n  min-width: 0;\n}'
  }
}
const BREAK_WANT = {
  'block-rowsel': ['W1', 'W2', 'W3', 'W4', 'WN1', 'WN2', 'WN3', 'WN4', 'W5']
}
if (BREAK && !BREAK_ANCHOR[BREAK]) {
  console.error(`未知的 --break=${BREAK}（可选：${Object.keys(BREAK_ANCHOR).join(' / ')}）`)
  process.exit(1)
}

const results = []
const anchorHits = []
const check = (id, label, fn) => {
  let p
  try {
    p = fn()
  } catch (e) {
    p = ['断言抛错：' + (e && e.message)]
  }
  const ok = p === true || (Array.isArray(p) && p.length === 0)
  results.push({ id, label, ok })
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${id} ${label}`)
  if (!ok) for (const x of Array.isArray(p) ? p : [String(p)]) console.log('       → ' + x)
}

const SHOT = process.env.NO_SHOT !== '1'

async function main() {
  const chromePath = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'
  ].find((p) => fs.existsSync(p))
  if (!chromePath) throw new Error('找不到本机 Chrome')
  const puppeteer = require(path.join(REPO, 'node_modules', 'puppeteer'))
  const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))

  const uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-roster-overflow-'))
  const breakPlugin = {
    name: 'qa-break',
    setup(b) {
      if (!BREAK) return
      const a = BREAK_ANCHOR[BREAK]
      b.onLoad({ filter: /\.(ts|tsx|css)$/ }, (args) => {
        const norm = args.path.replace(/\\/g, '/')
        if (!norm.endsWith('/' + a.file)) return null
        const src = fs.readFileSync(args.path, 'utf8').replace(/\r\n/g, '\n')
        const hits = src.split(a.from).length - 1
        anchorHits.push({ file: a.file, hits })
        if (hits !== 1)
          throw new Error(`--break=${BREAK} 锚点在 ${a.file} 命中 ${hits} 次（必须恰好 1 次）：${JSON.stringify(a.from.slice(0, 60))}`)
        return { contents: src.replace(a.from, () => a.to), loader: a.file.endsWith('.css') ? 'css' : 'tsx' }
      })
    }
  }

  await esbuild.build({
    plugins: [breakPlugin],
    entryPoints: [path.join(SRC, 'renderer/src/main.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(uiDir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"development"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl', '.webp': 'dataurl' }
  })
  fs.writeFileSync(
    path.join(uiDir, 'index.html'),
    [
      '<!doctype html><html lang="zh-CN" data-theme="dark"><head><meta charset="utf-8">',
      '<link rel="stylesheet" href="./app.css">',
      '</head><body><div id="root"></div><script src="./app.js"></script></body></html>'
    ].join('\n')
  )

  const browser = await launchQaBrowser(puppeteer, { label: 'roster-overflow', executablePath: chromePath, args: ['--no-sandbox'] })
  const errs = []
  const f = {}
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => errs.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console: ' + m.text())
    })
    await page.setViewport({ width: 1440, height: 900 })
    await page.goto('file:///' + path.join(uiDir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await sleep(1800)

    const q = (fn, ...args) => page.evaluate(fn, ...args)

    /** 打开模型总览（输入框模型贴片 → 菜单里的「模型总览」入口）。 */
    const openRoster = async () => {
      await page.evaluate(() => document.querySelector('.cf-mp__model')?.click())
      await sleep(400)
      await page.evaluate(() => document.querySelector('.cf-mp__roster')?.click())
      await page.waitForSelector('.mr__card .mr__table tbody tr', { timeout: 8000 })
      await sleep(400)
    }

    /** 某行里点开目标下拉，选长名选项。返回是否成功。 */
    const pickLongTarget = async (rowIndex) => {
      const opened = await q((i) => {
        const tr = document.querySelectorAll('.mr__table tbody tr')[i]
        const btn = tr?.querySelector('.mr__target .select')
        if (!btn) return false
        btn.click()
        return true
      }, rowIndex)
      if (!opened) return false
      await sleep(450)
      const picked = await q(() => {
        const opts = [...document.querySelectorAll('.select-menu__opt')]
        const opt = opts.find((o) => /Qwen3-Coder/.test(o.textContent))
        if (!opt) return false
        opt.click()
        return true
      })
      await sleep(500)
      return picked
    }

    /** 量当前行长模型目标下拉的几何与计算样式。 */
    const measure = (rowIndex) =>
      q((i) => {
        const trs = [...document.querySelectorAll('.mr__table tbody tr')]
        const tr = trs[i]
        if (!tr) return { err: 'no row' }
        const box = (el) => {
          const b = el.getBoundingClientRect()
          return { l: +b.left.toFixed(1), r: +b.right.toFixed(1), t: +b.top.toFixed(1), b: +b.bottom.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1) }
        }
        const td = tr.querySelector('.mr__targetcol')
        const sel = td?.querySelector('.select')
        const label = sel?.querySelector('.select__label')
        const caret = sel?.querySelector('.select__caret')
        const slot = td?.querySelector('.mr__slot')
        if (!td || !sel || !label || !caret) return { err: '缺元素', html: td ? td.outerHTML.slice(0, 300) : null }
        const cs = getComputedStyle(sel)
        const ls = getComputedStyle(label)
        const scroll = document.querySelector('.mr__scroll')
        const rows = trs.map((t) => ({
          selText: t.querySelector('.mr__target .select')?.textContent.replace(/\s+/g, ' ').trim() ?? null,
          slot: !!t.querySelector('.mr__slot')
        }))
        return {
          td: box(td), sel: box(sel), label: box(label), caret: box(caret), slot: slot ? box(slot) : null, tr: box(tr),
          selDisplay: cs.display, selOverflow: cs.overflow, selScrollW: sel.scrollWidth, selClientW: sel.clientWidth,
          labelDisplay: ls.display, labelOverflow: ls.overflow, labelTextOverflow: ls.textOverflow, labelWhiteSpace: ls.whiteSpace,
          labelScrollW: label.scrollWidth, labelClientW: label.clientWidth,
          slotClass: slot ? slot.className : null, slotText: slot ? slot.textContent.replace(/\s+/g, ' ').trim() : null,
          scrollOverflowX: scroll ? scroll.scrollWidth - scroll.clientWidth : null,
          rows
        }
      }, rowIndex)

    /** 按行文本找行下标：取「当前模型 ≠ 长名」且有目标下拉的第一行（选完后会出现「待应用」）。 */
    const findRowIndex = () =>
      q(() => {
        const trs = [...document.querySelectorAll('.mr__table tbody tr')]
        for (let i = 0; i < trs.length; i++) {
          const tr = trs[i]
          const sel = tr.querySelector('.mr__target .select')
          if (!sel) continue
          if (/Qwen3-Coder/.test(sel.textContent)) continue
          return i
        }
        return -1
      })

    const rowText = (i) =>
      q((i) => (document.querySelectorAll('.mr__table tbody tr')[i]?.textContent || '').replace(/\s+/g, ' ').trim(), i)

    const wide = {}
    await openRoster()
    wide.totalRows = await q(() => document.querySelectorAll('.mr__table tbody tr').length)
    wide.rowIndex = await findRowIndex()
    wide.ok = wide.rowIndex >= 0 && (await pickLongTarget(wide.rowIndex))
    if (!wide.ok) throw new Error('宽窗：没能给某一行选上长名目标（open=' + wide.ok + '，rowIndex=' + wide.rowIndex + '）')
    wide.m = await measure(wide.rowIndex)
    wide.text = await rowText(wide.rowIndex)
    await page.screenshot({ path: path.join(SHOTS, BREAK ? 'items-roster-overflow-break-1440.png' : 'items-roster-overflow-1440.png') })

    // 窄窗 380（≤760 走三段式行布局）：整页重载，再来一遍；此时长名仍放不下，必须省略
    await page.setViewport({ width: 380, height: 900 })
    await page.reload({ waitUntil: 'load' })
    await sleep(1800)
    await openRoster()
    const narrow = {}
    narrow.rowIndex = await findRowIndex()
    narrow.ok = narrow.rowIndex >= 0 && (await pickLongTarget(narrow.rowIndex))
    if (!narrow.ok) throw new Error('窄窗：没能给某一行选上长名目标（rowIndex=' + narrow.rowIndex + '）')
    narrow.m = await measure(narrow.rowIndex)
    await page.screenshot({ path: path.join(SHOTS, BREAK ? 'items-roster-overflow-break-380.png' : 'items-roster-overflow-380.png') })

    f.wide = wide.m
    f.narrow = narrow.m
    f.wideRow = wide.rowIndex
    f.narrowRow = narrow.rowIndex
    f.wideTotal = wide.totalRows
    f.wideText = wide.text

    for (const [tag, m, vw] of [
      ['W', wide.m, 1440],
      ['WN', narrow.m, 380]
    ]) {
      const t = tag === 'W' ? 'W' : 'WN'
      check(`${t}1`, `${vw} 触发框是 flex 容器、label 是块化弹性项（display 不是 inline）`, () => {
        const p = []
        if (m.err) return [m.err]
        if (m.selDisplay !== 'flex') p.push(`触发框 display=${m.selDisplay}（应 flex，被 .mr__rowsel 的 display 盖了）`)
        if (m.labelDisplay === 'inline') p.push('label display=inline（text-overflow 对行内元素不生效）')
        return p
      })
      check(`${t}2`, `${vw} label 与 caret 都在按钮内（label.right ≤ 按钮 right − 1）`, () => {
        const p = []
        if (m.err) return [m.err]
        if (m.label.r > m.sel.r - 1) p.push(`label.right=${m.label.r} > 按钮 right−1=${(m.sel.r - 1).toFixed(1)}（文字溢出按钮）`)
        if (m.caret.r > m.sel.r) p.push(`caret.right=${m.caret.r} > 按钮 right=${m.sel.r}`)
        return p
      })
      check(`${t}3`, `${vw} 长名字被省略号截断（scrollWidth > clientWidth 且 text-overflow: ellipsis）`, () => {
        const p = []
        if (m.err) return [m.err]
        if (m.labelTextOverflow !== 'ellipsis') p.push(`text-overflow=${m.labelTextOverflow}`)
        if (!(m.labelScrollW > m.labelClientW)) p.push(`label 未发生横向溢出（scrollW=${m.labelScrollW} clientW=${m.labelClientW}），省略号没生效`)
        if (m.selScrollW > m.selClientW + 1) p.push(`按钮自身内容溢出：scrollW=${m.selScrollW} clientW=${m.selClientW}`)
        return p
      })
      check(`${t}4`, `${vw} 行内「待应用」仍在且与下拉不重叠（label.right ≤ slot.left）`, () => {
        const p = []
        if (m.err) return [m.err]
        if (!m.slot) return ['没有 .mr__slot（选完长目标后应有「待应用」）']
        if (!/is-pending/.test(m.slotClass || '')) p.push(`slot class=${m.slotClass}`)
        if (m.slot.l < m.sel.r) p.push(`slot.left=${m.slot.l} < 按钮 right=${m.sel.r}（重叠）`)
        if (m.label.r > m.slot.l) p.push(`label.right=${m.label.r} > slot.left=${m.slot.l}（文字压到状态上）`)
        return p
      })
    }
    check('W5', '表格区没有横向溢出（.mr__scroll.scrollWidth ≤ clientWidth + 1）', () => {
      const p = []
      for (const [name, m] of [['1440', f.wide], ['380', f.narrow]]) {
        if (m.err) return [m.err]
        if (m.scrollOverflowX > 1) p.push(`${name}: 横向溢出 ${m.scrollOverflowX}px`)
      }
      return p
    })
    check('W6', '1440 该行仍是 36px 高（状态出现不改行高）', () => {
      const m = f.wide
      if (m.err) return [m.err]
      if (m.tr.h < 35 || m.tr.h > 37.5) return [`行高=${m.tr.h}（36 + 1px 边框，应 ~36–37）`]
      return []
    })
    check('W7', '其余行的目标下拉照旧（「保持不变」），行数不变', () => {
      const p = []
      const rows = f.wide.rows || []
      if (rows.length !== f.wideTotal) p.push(`行数 ${rows.length} ≠ ${f.wideTotal}`)
      const others = rows.filter((r, i) => i !== f.wideRow)
      const bad = others.filter((r) => r.selText !== '保持不变' || r.slot)
      if (bad.length) p.push('其他行被影响：' + JSON.stringify(bad.slice(0, 3)))
      const mine = rows[f.wideRow]
      if (!mine || !/Qwen3-Coder/.test(mine.selText || '')) p.push('长名没落在所选行的下拉里：' + JSON.stringify(mine))
      return p
    })
    check('E', '全程无 pageerror / console error', () => errs)
  } finally {
    await browser.close()
  }

  const failed = results.filter((r) => !r.ok)
  console.log(`\nPASS ${results.length - failed.length} / FAIL ${failed.length}`)
  if (BREAK) {
    const failedIds = failed.map((r) => r.id)
    const want = BREAK_WANT[BREAK]
    const missed = want.filter((id) => !failedIds.includes(id))
    const extra = failedIds.filter((id) => !want.includes(id))
    console.log(`\n[反向注入 --break=${BREAK}] 锚点命中：${JSON.stringify(anchorHits)}`)
    console.log(`  应红：${want.join(' / ')}；实红：${failedIds.join(' / ') || '（无）'}`)
    if (!anchorHits.length || anchorHits.some((h) => h.hits !== 1)) console.log('  MISSED（注入没生效：锚点没命中）')
    if (missed.length) console.log(`  MISSED（注入没打红）：${missed.join(' / ')}`)
    if (extra.length) console.log(`  EXTRA（预期外的红）：${extra.join(' / ')}`)
    if (missed.length || extra.length || !anchorHits.length) process.exit(1)
    console.log('  注入验证通过：该红的都红了，没有预期外的红')
    process.exit(0)
  }
  process.exit(failed.length ? 1 : 0)
}

main().catch((e) => {
  console.error('判据自身出错：', e)
  process.exit(1)
})
