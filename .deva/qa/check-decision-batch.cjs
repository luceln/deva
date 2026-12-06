/*
 * 决策候选批量确认聚合卡（#28）的真渲染判据。
 *
 * 用户原话：「如果一堆决策需要我确认的话，我更希望给一个一键批量确认，你把哪些卡集中一起，
 * 我看完一键确认，不用点半天」。一次工作产出 7 条候选，逐条点 7 次。
 *
 * ## 判据
 *   1. 3 条 pending → 1 张聚合卡、3 行、**默认全选**、按钮写「确认选中 (3)」
 *   2. 1 条 pending → **不聚合**（`batchDecisionsOf` 返回 0 条），原位置仍是单卡
 *   3. 取消勾选 1 条 → 只调 2 次，未勾那条仍在列表里（不被动到）
 *   4. 一条 stale → 该条显示后端那句话，其余成功、成功的从列表移除
 *
 * ## 反向（`--break`）
 *   A. 把聚合口径退回逐条渲染（`batchDecisionsOf` 恒返回空）→ 判据 1 红
 *   B. 把「默认全选」改成「默认不选」（`picked[id] ?? false`）→ 判据 1 红
 *   反向用 esbuild onLoad 在打包期替换被编译进去的源码，不改磁盘文件。
 *
 * 用法：node .deva/qa/check-decision-batch.cjs [--break=a|--break=b]
 * 产物：.deva/qa/dist/decision-batch/{batch.png,unchecked.png}
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'decision-batch')
const CARD = R('features/chat/DecisionBatchCard.tsx')
const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''

const CSS = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('features/chat/req-card.css')
]

/* 一条 pending 的决策候选块：字段照 `shared/chat-protocol.ts` 的 DisplayBlock.reqdecision。 */
const dec = (id, seq, cardTitle, conclusion, stage, reason) => ({
  kind: 'reqdecision',
  id,
  seq,
  cardTitle,
  conclusion,
  stage,
  reason
})
const msgs = (...blocks) => [{ role: 'assistant', blocks }]
const THREE = msgs(
  dec('d1', 7, '决策批量确认', '聚合卡只在本会话范围内收拢', 'scope', '逐条点 7 次太费手'),
  dec('d2', 7, '决策批量确认', '逐条串行确认，不并发', 'detail', '并发下错误归属看不清'),
  dec('d3', 9, '看板列滚动条', '滚动条做浮层，不挤压卡宽', 'semantic', '挤压卡宽会让正文换行变乱')
)
const ONE = msgs(dec('s1', 7, '决策批量确认', '单条时不聚合', 'scope', '一条没有批量的必要'))
const STALE = msgs(
  dec('k1', 7, '决策批量确认', '第一条会成功', 'scope', '这条理由会随成功一起消失'),
  dec('k2', 8, '已被删掉的卡', '第二条会 stale', 'detail', '这条失败的理由要留在行里'),
  dec('k3', 9, '看板列滚动条', '第三条会成功', 'semantic', '这条也会随成功消失')
)
/* 空理由：老边车由主进程补空串，界面**不该画一行空的「理由：」**。 */
const EMPTY_REASON = msgs(
  dec('e1', 7, '决策批量确认', '这条有理由', 'scope', '有理由就显示'),
  dec('e2', 7, '决策批量确认', '这条理由为空串', 'detail', '')
)

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import {
  DecisionBatchCard, DecisionBatchGate, batchDecisionsOf, useDecisionHidden
} from ${JSON.stringify(CARD.split(path.sep).join('/'))}
import { ReqDecisionCard } from ${JSON.stringify(R('features/chat/RequirementCards.tsx').split(path.sep).join('/'))}

const THREE = ${JSON.stringify(THREE)}
const ONE = ${JSON.stringify(ONE)}
const STALE = ${JSON.stringify(STALE)}
const EMPTY_REASON = ${JSON.stringify(EMPTY_REASON)}
const batch3 = batchDecisionsOf(THREE)
const batch1 = batchDecisionsOf(ONE)
const batchStale = batchDecisionsOf(STALE)
const batchEmpty = batchDecisionsOf(EMPTY_REASON)

function HiddenProbe() {
  return <span className="probe">{useDecisionHidden('d1') ? 'hidden' : 'shown'}</span>
}

function App() {
  return (
    <div style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 24 }}>
      <div id="stage-batch" style={{ width: 880 }}>
        <DecisionBatchGate ids={new Set(batch3.map((d) => d.id))}>
          <DecisionBatchCard decisions={batch3} />
          <HiddenProbe />
        </DecisionBatchGate>
      </div>
      <div id="stage-single" style={{ width: 880 }}>
        <p className="probe">batchOfOne={batch1.length}</p>
        <ReqDecisionCard block={ONE[0].blocks[0]} />
        <DecisionBatchCard decisions={batch1} />
      </div>
      <div id="stage-stale" style={{ width: 880 }}>
        <DecisionBatchCard decisions={batchStale} />
      </div>
      <div id="stage-empty-reason" style={{ width: 880 }}>
        <DecisionBatchCard decisions={batchEmpty} />
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')).render(<App />)
`

function patchDetail(src) {
  if (BREAK === 'a') {
    /* 反向 A：把 reason 那一行删掉（条件恒假 = 不渲染），判据「每行含 reason」必须红。 */
    const a = '            {d.reason && ('
    if (src.split(a).length - 1 !== 1) throw new Error('reason 渲染行不唯一，反向 A 有歧义')
    return src.replace(a, '            {false && (')
  }
  if (BREAK === 'b') {
    const a = 'picked[id] ?? true'
    if (src.split(a).length - 1 !== 1) throw new Error('默认全选那一处不唯一，反向 B 有歧义')
    return src.replace(a, 'picked[id] ?? false')
  }
  return src
}

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-'))
  /* path 桩：stub-env 里 `require('path')` 在浏览器打包里没有内置模块，给它一个纯函数版。 */
  const shim = [
    'const j = (...a) => a.filter(Boolean).join("/").replace(/\\/{2,}/g, "/")',
    'const p = { join: j, resolve: j, dirname: (x) => j(x).split("/").slice(0, -1).join("/"), sep: "/" }',
    'p.default = p',
    'module.exports = p'
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'path-shim.cjs'), shim)
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY)

  /* 判据桩：`resolveReq` 记录调用、按 `__verdict` 返回结果（后端只在失败时给 message）。 */
  fs.writeFileSync(
    path.join(dir, 'store-stub.ts'),
    [
      'export function useChatActions() {',
      '  return {',
      '    resolveReq: async (id: string, decision: string) => {',
      '      ;(window as any).__calls.push({ id, decision })',
      '      const v = (window as any).__verdict[id]',
      '      return v || { ok: true, status: "accepted" }',
      '    }',
      '  }',
      '}',
      'export function useChatState() { return {} }',
      'export function useChatStream() { return { messages: [] } }',
      'export const useI18n = undefined'
    ].join('\n')
  )
  await esbuild.build({
    entryPoints: [path.join(dir, 'entry.tsx')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    outfile: path.join(dir, 'app.js'),
    jsx: 'automatic',
    logLevel: 'error',
    loader: { '.ts': 'ts', '.tsx': 'tsx' },
    define: { 'process.env.NODE_ENV': '"development"', __dirname: '"/"' },
    nodePaths: [path.join(REPO, 'node_modules')],
    plugins: [
      {
        name: 'stub',
        setup(b) {
          b.onResolve({ filter: /^(node:)?path$/ }, () => ({ path: path.join(dir, 'path-shim.cjs') }))
          b.onResolve({ filter: /i18n-zh\.cjs$/ }, () => ({ path: path.join(dir, 'i18n-zh-shim.cjs') }))
          b.onResolve({ filter: /i18n\/i18n$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /components\/ToastProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /store\/chat$/ }, () => ({ path: path.join(dir, 'store-stub.ts') }))
          if (BREAK) {
            b.onLoad({ filter: /DecisionBatchCard\.tsx$/ }, (args) =>
              args.path === CARD ? { contents: patchDetail(fs.readFileSync(CARD, 'utf8')), loader: 'tsx' } : null
            )
          }
        }
      }
    ]
  })
  const css = CSS.map((p) => `/* ==== ${path.basename(p)} ==== */\n` + fs.readFileSync(p, 'utf8')).join('\n')
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      '<script>window.__calls = []; window.__verdict = { k2: { ok: false, error: "stale", message: "卡 #8 已被删除，这条候选不在任何待确认卡上了" } }</script>',
      '</head><body><div id="root"></div>',
      '<script src="./app.js"></script></body></html>'
    ].join('\n')
  )
  return dir
}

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  const browser = await puppeteer.launch({ executablePath: chrome, headless: false, args: ['--no-sandbox', '--disable-gpu'] })
  let pass = 0
  const fails = []
  const chk = (c, label, d) => {
    if (c) {
      pass++
      console.log(`  PASS ${label}${d ? ` :: ${d}` : ''}`)
    } else {
      fails.push(label)
      console.log(`  FAIL ${label}${d ? ` :: ${d}` : ''}`)
    }
  }
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => console.log('  [pageerror]', e.message))
    await page.setViewport({ width: 960, height: 1200, deviceScaleFactor: 2 })
    await page.goto('file://' + path.join(dir, 'index.html').split(path.sep).join('/'), { waitUntil: 'networkidle0' })
    await page.waitForSelector('#stage-batch .reqbatch')

    const state = (sel) =>
      page.evaluate((s) => {
        const host = document.querySelector(s)
        if (!host) return null
        return {
          cards: host.querySelectorAll('.reqbatch').length,
          rows: host.querySelectorAll('.reqbatch__row').length,
          checked: [...host.querySelectorAll('.reqbatch__box')].map((i) => i.checked),
          cardsText: [...host.querySelectorAll('.reqbatch__card')].map((e) => e.textContent.trim()),
          concls: [...host.querySelectorAll('.reqbatch__concl')].map((e) => e.textContent.trim()),
          reasons: [...host.querySelectorAll('.reqbatch__reason')].map((e) => e.textContent.trim()),
          singleReasons: [...host.querySelectorAll('.autotaskcard:not(.reqbatch) .autotaskcard__v')].map((e) => e.textContent.trim()),
          errs: [...host.querySelectorAll('.reqbatch__err')].map((e) => e.textContent.trim()),
          button: host.querySelector('.autotaskcard__cfoot .btn')?.textContent.trim() ?? '',
          singleReqs: host.querySelectorAll('.autotaskcard:not(.reqbatch)').length
        }
      }, sel)

    const three = await state('#stage-batch')
    const single = await state('#stage-single')
    const hidden = await page.evaluate(() => document.querySelector('#stage-batch .probe')?.textContent ?? '')

    if (BREAK === 'a') {
      console.log('\n--- 反向 A（删掉 reason 渲染行）---')
      chk(three.reasons.length !== 3, '判据 1 能红：删掉 reason 行后，每行含 reason 的断言不成立', `reasons=${JSON.stringify(three.reasons)}`)
    } else if (BREAK === 'b') {
      console.log('\n--- 反向 B（默认不选）---')
      await page.screenshot({ path: path.join(OUT, 'batch.png'), fullPage: true })
      chk(three.checked.length === 3 && !three.checked.some(Boolean), '判据 1 能红：默认不选时 3 行都没勾上', JSON.stringify(three.checked))
    } else {
      console.log('\n--- 3 条 pending ---')
      chk(three.cards === 1, '出 1 张聚合卡', `cards=${three.cards}`)
      chk(three.rows === 3, '卡内 3 行', `rows=${three.rows} cardsText=${JSON.stringify(three.cardsText)}`)
      chk(JSON.stringify(three.checked) === JSON.stringify([true, true, true]), '默认全选', JSON.stringify(three.checked))
      chk(/\(3\)/.test(three.button), '按钮写「确认选中 (3)」', three.button)
      chk(three.cardsText[0].startsWith('#7 ') && three.cardsText[2].startsWith('#9 '), '每行带所属卡号', JSON.stringify(three.cardsText))
      chk(hidden === 'hidden', '原位置的 D 卡被隐藏（context 生效）', hidden)
      chk(
        three.reasons.length === 3 && /逐条点 7 次太费手/.test(three.reasons[0]),
        '每行含 reason 文本（结论下方）',
        JSON.stringify(three.reasons)
      )

      const er = await state('#stage-empty-reason')
      chk(er.rows === 2, '空理由场景 2 行', `rows=${er.rows}`)
      chk(er.reasons.length === 1, '空串那条不画理由行', `reasons=${JSON.stringify(er.reasons)}`)
      chk(!er.reasons.some((x) => /理由：?$/.test(x)), '不出现空的「理由：」', JSON.stringify(er.reasons))
      await page.screenshot({ path: path.join(OUT, 'batch.png'), fullPage: true })

      console.log('\n--- 取消勾选 1 条再确认 ---')
      await page.evaluate(() => {
        document.querySelectorAll('#stage-batch .reqbatch__box')[1].click()
      })
      await sleep(150)
      const afterPick = await state('#stage-batch')
      chk(JSON.stringify(afterPick.checked) === JSON.stringify([true, false, true]), '第二行取消勾选', JSON.stringify(afterPick.checked))
      chk(/\(2\)/.test(afterPick.button), '按钮随之变「确认选中 (2)」', afterPick.button)
      await page.screenshot({ path: path.join(OUT, 'unchecked.png'), fullPage: true })
      await page.evaluate(() => {
        document.querySelector('#stage-batch .autotaskcard__cfoot .btn').click()
      })
      await sleep(500)
      const calls = await page.evaluate(() => window.__calls)
      chk(calls.length === 2, '只调用 2 次', JSON.stringify(calls.map((c) => c.id)))
      chk(calls.every((c) => c.decision === 'accept'), '两次都是 accept', JSON.stringify(calls.map((c) => c.decision)))
      const afterConfirm = await state('#stage-batch')
      chk(
        afterConfirm.rows === 1 && /逐条串行/.test(afterConfirm.concls[0] || ''),
        '未勾那条仍留在聚合卡里（成功两条已移除）',
        JSON.stringify({ rows: afterConfirm.concls })
      )

      console.log('\n--- 1 条 pending ---')
      chk(single.singleReqs === 1, '1 条时按原样单卡显示', `singleReqs=${single.singleReqs}`)
      chk(single.cards === 0, '1 条时不出聚合卡', `batchCards=${single.cards}`)
      chk(single.singleReasons.includes('一条没有批量的必要'), '单卡也显示 reason', JSON.stringify(single.singleReasons))

      console.log('\n--- 一条 stale ---')
      const stale0 = await state('#stage-stale')
      chk(stale0.rows === 3, 'stale 场景初始 3 行', `rows=${stale0.rows}`)
      await page.evaluate(() => {
        document.querySelector('#stage-stale .autotaskcard__cfoot .btn').click()
      })
      await sleep(500)
      const stale1 = await state('#stage-stale')
      chk(stale1.rows === 1, '成功的移除、失败的留存', `rows=${stale1.rows}`)
      chk(/已被删除/.test(stale1.errs[0] || ''), '失败那条显示后端给的原因', JSON.stringify(stale1.errs))
      chk((stale1.cardsText[0] || '').includes('已被删掉的卡'), '留存的是失败的那条', JSON.stringify(stale1.cardsText))
    }

    console.log(`\n结论${BREAK ? '[反向验证（期望红）]' : '[正常]'}：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK) console.log('截图：' + ['batch.png', 'unchecked.png'].map((f) => path.join(OUT, f)).join('\n      '))
    if (fails.length) process.exitCode = 1
  } finally {
    await browser.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})