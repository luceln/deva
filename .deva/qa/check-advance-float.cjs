/*
 * 待确认 F 卡（`reqadvance` 列推进确认）**浮到滚动内容最末**的真渲染判据。
 *
 * 用户原话（2026-12-08）：「还是要优化一下，找了我半天」——一张列推进确认卡留在它当初那条
 * 工具调用旁边，而那条消息可能在一百多条之前，用户翻半天找不到，甚至以为卡没生成。
 *
 * 做法照 `DecisionBatchCard` 的 D 卡聚合（同一套 `DecisionBatchGate` + `useDecisionHidden`）：
 * 待确认的 F 卡从原位置搬出来、排在批量决策卡**之后**（更贴近输入框：批量卡可能十几行，
 * F 卡只有一张，单张的放最后，滚到底第一眼就是它）。终态（done / held）不浮，留在原位。
 *
 * ## 判据（都在真渲染出来的 DOM 上量，不看源码串）
 *   A1 早位 F 卡（挂在第一条消息上）：全页只有 1 份、是 `.cf-msgs__inner` 的**最后一个直接子**、
 *      不在任何 `.cf-msg` 里、**排在批量决策卡之后**
 *   A2 两张待确认 F 卡：都在末尾、按消息流出现顺序排（后出现的更靠末）
 *   A3 终态不浮：`done` / `held` 都在原位（`.cf-msg` 里）、末尾没有它们
 *   A4 760 窄窗：无横向溢出
 *
 * ## 反向（`--break=a|b|c`，用 esbuild onLoad 改打包内存里的源码，不动磁盘）
 *   A. `blocks.tsx` 的 `reqadvance` 分支退回「无条件渲染」→ A1 红在「出现 2 份」
 *   B. `floatingCardIds` 不再并入 F 卡 id（原位藏不住）→ A1 红在「出现 2 份」
 *   C. `pendingAdvanceBlocks` 用严格 `status !== 'pending'`（老边车缺 status 的卡被漏掉）
 *      → A1 红在「不在末尾 / 仍在原位」，顺带证明 `?? 'pending'` 这个缺省方向是必需的
 *
 * 用法：node .deva/qa/check-advance-float.cjs [--break=a|b|c]
 * 产物：.deva/qa/dist/advance-float/tail.png、tail-760.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'advance-float')
const BLOCKS = R('features/chat/blocks.tsx')
const CARD = R('features/chat/DecisionBatchCard.tsx')
const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''

const CSS_FILES = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('features/chat/req-card.css')]

/* ── 夹具 ── */

/** 一条 F 卡：字段照 `shared/chat-protocol.ts` 的 `DisplayBlock.reqadvance`。
 *  `status` 只在传了时才写进对象——「键不存在」就是老边车 / 刚提议的形态（缺省 = 待确认）。 */
const adv = (id, seq, title, status) => ({
  kind: 'reqadvance',
  id,
  cardId: `card-${seq}`,
  seq,
  title,
  from: 'planned',
  to: 'building',
  basis: '三处质量门都过完了，可以进构建',
  ...(status ? { status } : {})
})

const dec = (id, seq, cardTitle, conclusion) => ({
  kind: 'reqdecision',
  id,
  seq,
  cardTitle,
  conclusion,
  stage: 'scope',
  reason: '',
  cardId: `card-${seq}`
})

const text = (s) => ({ kind: 'text', text: s })

/* 早位：F 卡挂在**第一条**消息上，后面隔 8 条普通消息才是批量决策卡。
   判据只量结构（在哪、几份），不量视觉距离——8 条 filler 不渲染也能验出「搬没搬」。 */
const EARLY = [
  { role: 'assistant', blocks: [text('很早的一条回复'), adv('f1', 77, '早位的列推进确认卡')] },
  ...Array.from({ length: 8 }, (_, i) => ({ role: 'assistant', blocks: [text(`中间的一条消息 ${i + 1}`)] })),
  { role: 'assistant', blocks: [dec('d1', 9, '#9 批量决策卡夹具', '结论一'), dec('d2', 9, '#9 批量决策卡夹具', '结论二')] }
]

/* 两张待确认：验顺序稳定（按消息流出现顺序）。 */
const TWO = [
  { role: 'assistant', blocks: [adv('f1', 77, '先出现的那张')] },
  { role: 'assistant', blocks: [text('中间')] },
  { role: 'assistant', blocks: [adv('f2', 78, '后出现的那张')] }
]

/* 终态：done / held 都不许浮（留在原位）。 */
const SETTLED = [
  { role: 'assistant', blocks: [adv('f3', 77, '已经推进过的那张', 'done')] },
  { role: 'assistant', blocks: [text('中间')] },
  { role: 'assistant', blocks: [adv('f4', 78, '先不动的那张', 'held')] }
]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BlockView } from ${JSON.stringify(BLOCKS.split(path.sep).join('/'))}
import { ReqAdvanceCard } from ${JSON.stringify(R('features/chat/RequirementCards.tsx').split(path.sep).join('/'))}
import {
  DecisionBatchCard, DecisionBatchGate, batchDecisionsOf, pendingAdvanceBlocks, floatingCardIds
} from ${JSON.stringify(CARD.split(path.sep).join('/'))}

const EARLY = ${JSON.stringify(EARLY)}
const TWO = ${JSON.stringify(TWO)}
const SETTLED = ${JSON.stringify(SETTLED)}

/* 照产品结构套外壳：\`--cf-main\` 定义在 \`.cf-shell\` 上；批量卡与 F 卡都必须是
   \`.cf-msgs__inner\` 的**直接子**（Conversation.tsx 就是这么放的），放进 \`.cf-msg__body\`
   会带上 80% 宽度上限，量出来的「不溢出 / 在末尾」都是假的。 */
function Stage({ domId, messages }: { domId: string; messages: any[] }) {
  const advances = pendingAdvanceBlocks(messages)
  const groups = batchDecisionsOf(messages)
  const ids = floatingCardIds(groups, advances)
  /* 原位那几张：不管状态都交回 BlockView，由它查隐藏表决定画不画——这正是产品里的那条路径。 */
  const all = messages.flatMap((m) => m.blocks).filter((b: any) => b.kind === 'reqadvance')
  return (
    <div className="cf-msgs">
      <div className="cf-msgs__inner" id={domId}>
        <DecisionBatchGate ids={ids}>
          {all.map((b: any, i: number) => (
            <div className="cf-msg" key={b.id}>
              <div className="cf-ava" />
              <div className="cf-msg__body">
                <p className="probe-gap">消息 {i + 1}</p>
                <BlockView block={b} thinkingDone onAsk={() => {}} />
              </div>
            </div>
          ))}
        </DecisionBatchGate>
        {groups.map((g: any) => (
          <DecisionBatchCard key={String(g.cardId) + String(g.seq)} group={g} />
        ))}
        {advances.map((b: any) => <ReqAdvanceCard key={'tail-' + b.id} block={b} />)}
      </div>
    </div>
  )
}

function App() {
  return (
    <>
      <Stage domId="stage-p" messages={EARLY} />
      <Stage domId="stage-two" messages={TWO} />
      <Stage domId="stage-settled" messages={SETTLED} />
    </>
  )
}
createRoot(document.getElementById('root')).render(<App />)
`

/* ── 反向：改打包内存里的源码 ── */

function patchCard(src) {
  if (BREAK === 'b') {
    /* 反向 B：隐藏表不再收 F 卡 id——原位置藏不住，卡片会出现两份。 */
    const a = '  for (const a of advances) ids.add(a.id)\n'
    if (src.split(a).length - 1 !== 1) throw new Error('反向 B 的锚点不唯一')
    return src.replace(a, '')
  }
  if (BREAK === 'c') {
    /* 反向 C：缺省方向反了（老边车没有 `status` 的卡被当成终态漏掉）——它既不浮、也不在末尾。 */
    const a = "      if (b.kind !== 'reqadvance') continue\n      if ((b.status ?? 'pending') !== 'pending') continue"
    if (src.split(a).length - 1 !== 1) throw new Error('反向 C 的锚点不唯一')
    return src.replace(a, "      if (b.kind !== 'reqadvance') continue\n      if (b.status !== 'pending') continue")
  }
  return src
}

function patchBlocks(src) {
  if (BREAK === 'a') {
    /* 反向 A：原位无条件渲染（不查隐藏表）——同一张卡出现两次。 */
    const a = "if (block.kind === 'reqadvance') return floatingHidden ? null : <ReqAdvanceCard block={block} />"
    if (src.split(a).length - 1 !== 1) throw new Error('反向 A 的锚点不唯一')
    return src.replace(a, "if (block.kind === 'reqadvance') return <ReqAdvanceCard block={block} />")
  }
  return src
}

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'af-'))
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
  fs.writeFileSync(
    path.join(dir, 'store-stub.ts'),
    [
      'export function useChatActions() {',
      '  return { resolveReq: async (id: string, decision: string) => {',
      '    ;(window as any).__calls.push({ id, decision })',
      '    return { ok: true, status: decision === "advance" ? "done" : "held" }',
      '  } }',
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
          b.onResolve({ filter: /components\/DialogProvider$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /store\/chat$/ }, () => ({ path: path.join(dir, 'store-stub.ts') }))
          b.onLoad({ filter: /DecisionBatchCard\.tsx$/ }, (args) =>
            args.path === CARD ? { contents: patchCard(fs.readFileSync(CARD, 'utf8')), loader: 'tsx' } : null
          )
          b.onLoad({ filter: /blocks\.tsx$/ }, (args) =>
            args.path === BLOCKS ? { contents: patchBlocks(fs.readFileSync(BLOCKS, 'utf8')), loader: 'tsx' } : null
          )
        }
      }
    ]
  })
  const css = CSS_FILES.map((p) => fs.readFileSync(p, 'utf8')).join('\n')
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      '<script>window.__calls = []</script>',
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

/* 量一个舞台：每个 seq 的 F 卡在哪、几份；顺便记批量卡位置与溢出。 */
const MEASURE = (stageId, seqs, needles) => {
  const inner = document.getElementById(stageId)
  if (!inner) return { missing: true }
  const all = [...inner.querySelectorAll('.autotaskcard')]
  const info = (el, els) => ({
    count: els.length,
    inMsg: els.filter((e) => !!e.closest('.cf-msg')).length,
    parentIsInner: el.parentElement === inner,
    last: inner.lastElementChild === el,
    index: [...inner.children].indexOf(el),
    text: (el.textContent || '').replace(/\s+/g, ' ').slice(0, 40)
  })
  const out = { seqs: {}, texts: {}, batchIndex: [...inner.children].findIndex((c) => c.classList.contains('reqbatch')) }
  for (const seq of seqs) {
    const els = all.filter((el) => (el.textContent || '').includes('#' + seq + ' '))
    out.seqs[seq] = els[0] ? info(els[0], els) : { count: 0 }
  }
  /* 终态卡（尤其 held）文本里没有卡号——按那句话本身定位，不靠 `#seq`。 */
  for (const needle of needles || []) {
    const els = all.filter((el) => (el.textContent || '').includes(needle))
    out.texts[needle] = els[0] ? info(els[0], els) : { count: 0 }
  }
  out.directCards = [...inner.children].filter((c) => c.classList.contains('autotaskcard')).length
  out.docOver = document.documentElement.scrollWidth - document.documentElement.clientWidth
  out.cardOver = all.filter((c) => c.scrollWidth > c.clientWidth + 1).length
  return out
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  /* 默认 headful 但窗口离屏（只挪坐标、不动布局度量），不再弹到桌面；要无头时置 QA_HEADLESS=1。 */
  const browser = await launchQaBrowser(puppeteer, { label: 'check-advance-float', executablePath: chrome, headless: false, args: ['--no-sandbox', '--disable-gpu'] })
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
    await page.setViewport({ width: 1200, height: 900 })
    await page.goto('file://' + path.join(dir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    await page.waitForSelector('#stage-p .autotaskcard', { timeout: 15000 })

    const p = await page.evaluate(MEASURE, 'stage-p', [77])
    console.log(`\nA1 早位 F 卡（#77，缺省 status） → ${JSON.stringify(p.seqs[77])} batchIndex=${p.batchIndex} directCards=${p.directCards}`)
    chk(p.seqs[77].count === 1, 'A1 早位 F 卡只画一份（原位置没有第二份）', `count=${p.seqs[77].count}`)
    chk(p.seqs[77].parentIsInner === true, 'A1 浮到滚动内容末尾（.cf-msgs__inner 的直接子）', `parentIsInner=${p.seqs[77].parentIsInner}`)
    chk(p.seqs[77].inMsg === 0, 'A1 不在任何 .cf-msg 里（原位置已让出）', `inMsg=${p.seqs[77].inMsg}`)
    chk(p.seqs[77].last === true, 'A1 是 .cf-msgs__inner 的最后一个子元素', `last=${p.seqs[77].last} index=${p.seqs[77].index}`)
    chk(
      p.batchIndex >= 0 && p.seqs[77].index > p.batchIndex,
      'A1 排在批量决策卡之后',
      `advIndex=${p.seqs[77].index} batchIndex=${p.batchIndex}`
    )

    const two = await page.evaluate(MEASURE, 'stage-two', [77, 78])
    console.log(`\nA2 两张待确认 → 77=${JSON.stringify(two.seqs[77])} 78=${JSON.stringify(two.seqs[78])}`)
    chk(
      two.seqs[77].count === 1 && two.seqs[78].count === 1 && two.seqs[77].parentIsInner && two.seqs[78].parentIsInner,
      'A2 两张待确认 F 卡都在末尾、各一份',
      `77=${two.seqs[77].count}/${two.seqs[77].parentIsInner} 78=${two.seqs[78].count}/${two.seqs[78].parentIsInner}`
    )
    chk(
      two.seqs[77].index < two.seqs[78].index && two.seqs[78].last === true,
      'A2 顺序稳定：按消息流出现顺序排，后出现的更靠末',
      `77@${two.seqs[77].index} 78@${two.seqs[78].index}`
    )

    const settled = await page.evaluate(MEASURE, 'stage-settled', [77], ['保留在原列'])
    console.log(`\nA3 终态 → done(77)=${JSON.stringify(settled.seqs[77])} held=${JSON.stringify(settled.texts['保留在原列'])}`)
    chk(
      settled.seqs[77].count === 1 && settled.seqs[77].inMsg === 1 && settled.seqs[77].last === false,
      'A3 done 不浮：仍在原位（.cf-msg 里），末尾没有它',
      `count=${settled.seqs[77].count} inMsg=${settled.seqs[77].inMsg} last=${settled.seqs[77].last}`
    )
    const held = settled.texts['保留在原列']
    chk(
      held.count === 1 && held.inMsg === 1 && held.last === false,
      'A3 held 不浮：仍在原位，末尾没有它',
      `count=${held.count} inMsg=${held.inMsg} last=${held.last} text=${held.text}`
    )
    chk(settled.directCards === 0, 'A3 终态一张都没进末尾层（.cf-msgs__inner 下没有 F 卡直接子）', `directCards=${settled.directCards}`)

    await page.setViewport({ width: 760, height: 900 })
    await new Promise((r) => setTimeout(r, 300))
    const narrow = await page.evaluate(MEASURE, 'stage-p', [77])
    chk(narrow.docOver === 0 && narrow.cardOver === 0, 'A4 760 窄窗无横向溢出', `docOver=${narrow.docOver} cardOver=${narrow.cardOver}`)

    await page.screenshot({ path: path.join(OUT, BREAK ? `break-${BREAK}.png` : 'tail-760.png') })
    await page.setViewport({ width: 1200, height: 900 })
    await new Promise((r) => setTimeout(r, 300))
    if (!BREAK) await page.screenshot({ path: path.join(OUT, 'tail.png') })
  } finally {
    await browser.close()
  }
  console.log(`\n结论：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL${BREAK ? `（--break=${BREAK}）` : ''}`)
  if (fails.length) {
    for (const f of fails) console.log('  · ' + f)
    process.exit(1)
  }
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
