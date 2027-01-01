/*
 * #50 第二步：压扁待确认卡默认高度 + 结项卡统一进停靠区。
 *
 * 判据（真渲染 PendingDock 与各张待确认卡，不写假 HTML）：
 *   1. 默认每张卡只露「一句话结论 + 按钮」：`.reqcard__detail` 全部不可见，
 *      被否方案 / 依据 / 四组候选表单 / 草稿说明默认都看不到；点「展开详情」才出现，再点收起。
 *   2. 结项卡在停靠区里只出现一次（不重复），且原位隐藏（`floatingCardIds` 含它的 id）。
 *   3. `DecisionBatchCard` 条数分档不变：≤5 条默认展开，>5 条默认收起（点开可展开）。
 *   4. `selecting` 多选态不出现停靠区（源码口径：`pendingDock={ selecting ? null : (...) }`）。
 *   5. 空态不占位：没有待确认卡时 PendingDock 返回 null，不渲染 `.cf-pending`。
 *
 * ## 反向注入（`--break=<name>`，只改 esbuild 打包内存里的源码，不动磁盘）
 *   openall     所有待确认卡 `detailOpen` 初值改成 true → 判据 1 必须红
 *   tier        聚合卡 `open` 初值改成恒 true → 判据 3 的大卡默认收起必须红
 *   hidecloseout `floatingCardIds` 漏掉 closeouts → 判据 2 的原位隐藏必须红
 *   noempty     PendingDock 去掉 `total === 0` 早退 → 判据 5 空态不占位必须红
 *   head-pad    （#174）卡头右内边距退回 8px → 判据 6 的「与下方一致」必须红
 *   title-cap   （#274/#174）标题加回写死的 45% 上限 → 判据 6 的「省略号紧贴右侧动作」必须红
 *
 * 用法：node .deva/qa/check-pending-cards-collapsed.cjs [--break=openall|tier|hidecloseout|noempty|head-pad|title-cap]
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'pending-cards-collapsed')
const { launchQaBrowser } = require(path.join(QA, 'lib', 'qa-browser.cjs'))

const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'openall' : (BREAK_ARG || '').split('=')[1] || ''

const DOCK = R('redesign/PendingDock.tsx')
const BATCH = R('features/chat/DecisionBatchCard.tsx')
const CARDS = [
  R('features/chat/ReqDraftCard.tsx'),
  R('features/chat/ReqDecisionCard.tsx'),
  R('features/chat/ReqAdvanceCard.tsx'),
  R('features/chat/ReqCloseoutCard.tsx')
]
const CONVERSATION = R('redesign/Conversation.tsx')

const CSS_FILES = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('features/chat/req-card.css')]

/* ── 夹具：六张卡（C / D 单条 / 两个聚合档 / F / G），seq 与标题各不相同便于定位 ── */
const dec = (id, cardId, seq, cardTitle, conclusion, reason, stage, extra) => ({
  kind: 'reqdecision',
  id,
  conclusion,
  reason,
  stage,
  seq,
  cardTitle,
  ...(cardId ? { cardId } : {}),
  ...(extra || {})
})

const DRAFT = {
  kind: 'reqdraft',
  id: 'draft-1',
  seq: 107,
  title: '草稿甲',
  columnLabel: '待澄清',
  sessionTitle: '压扁测试会话'
}

const SINGLE = dec(
  'dec-single',
  'card-108',
  108,
  '单决策乙',
  '单条结论ABC',
  '单条理由XYZ',
  'scope',
  {
    replaces: { id: 'old-1', status: 'confirmed', conclusion: '旧结论OLD', reason: '旧理由OLD' }
  }
)

const SMALL = [
  dec('s1', 'card-109', 109, '聚合小', '小卡结论一', '小卡理由一', 'scope'),
  dec('s2', 'card-109', 109, '聚合小', '小卡结论二', '小卡理由二', 'detail'),
  dec('s3', 'card-109', 109, '聚合小', '小卡结论三', '', 'semantic')
]

const BIG = Array.from({ length: 6 }, (_, i) =>
  dec('b' + (i + 1), 'card-110', 110, '聚合大', `大卡结论${i + 1}`, `大卡理由${i + 1}`, 'scope')
)

const GATE = { column: 'clarified', ok: true, evidence: ['澄清评论已解决'], missing: [] }
const ADVANCE = {
  kind: 'reqadvance',
  id: 'adv-1',
  cardId: 'card-111',
  seq: 111,
  title: '列推丙',
  from: 'clarify',
  to: 'clarified',
  basis: '推进依据ABC',
  gates: [GATE],
  targets: [{ to: 'clarified', ok: true, gates: [GATE] }]
}

const CLOSEOUT = {
  kind: 'reqcloseout',
  id: 'co-1',
  cardId: 'card-112',
  seq: 112,
  title: '结项丁',
  groups: {
    stable1: ['事实一条'],
    stable2: ['做法一条', '做法二条'],
    improve1: [],
    improve2: ['弯路一条']
  }
}

const MESSAGES = [
  {
    role: 'assistant',
    blocks: [DRAFT, SINGLE, ...SMALL, ...BIG, ADVANCE, CLOSEOUT]
  }
]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { PendingDock } from ${JSON.stringify(DOCK.split(path.sep).join('/'))}
import {
  DecisionBatchGate, useDecisionHidden, floatingCardIds, batchDecisionsOf,
  singleDecisionBlocks, pendingAdvanceBlocks, pendingDraftBlocks, pendingCloseoutBlocks
} from ${JSON.stringify(BATCH.split(path.sep).join('/'))}
import { ReqDraftCard, ReqDecisionCard, ReqAdvanceCard, ReqCloseoutCard } from ${JSON.stringify(
  R('features/chat/RequirementCards.tsx').split(path.sep).join('/')
)}

const MESSAGES = ${JSON.stringify(MESSAGES)}
const groups = batchDecisionsOf(MESSAGES)
const singles = singleDecisionBlocks(MESSAGES)
const advances = pendingAdvanceBlocks(MESSAGES)
const drafts = pendingDraftBlocks(MESSAGES)
const closeouts = pendingCloseoutBlocks(MESSAGES)
const floating = floatingCardIds(groups, advances, drafts, ${BREAK === 'hidecloseout' ? '[]' : 'closeouts'}, singles)

function HiddenProbe() {
  const singleHidden = useDecisionHidden('dec-single') ? 'hidden' : 'shown'
  const closeoutHidden = useDecisionHidden('co-1') ? 'hidden' : 'shown'
  return (
    <span className="probe-hidden" data-floating={floating.has('co-1') ? 'has' : 'lacks'}>
      {singleHidden}/{closeoutHidden}
    </span>
  )
}

function App() {
  return (
    <div className="cf-shell">
      <div className="cf-msgs">
        <div className="cf-msgs__inner">
          <DecisionBatchGate ids={floating}>
            <HiddenProbe />
          </DecisionBatchGate>
          <p className="probe-counts">
            g={groups.length} s={singles.length} a={advances.length} d={drafts.length} c={closeouts.length}
          </p>
        </div>
      </div>
      <div id="dock-host">
        <PendingDock
          sessionId="sess-qa-dock"
          groups={groups}
          singles={singles}
          advances={advances}
          drafts={drafts}
          closeouts={closeouts}
          narrow={false}
        />
      </div>
      <div id="dock-empty">
        <PendingDock
          sessionId="sess-qa-empty"
          groups={[]}
          singles={[]}
          advances={[]}
          drafts={[]}
          closeouts={[]}
          narrow={false}
        />
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')).render(<App />)
`

/* ── 反向注入：只改内存打包内容，不动磁盘 ── */
function patchMemory(args, contents) {
  if (BREAK === 'openall' && CARDS.includes(args.path)) {
    const a = 'const [detailOpen, setDetailOpen] = useState(false)'
    if (contents.split(a).length - 1 !== 1) throw new Error('detailOpen 初值那一处不唯一: ' + args.path)
    return contents.replace(a, 'const [detailOpen, setDetailOpen] = useState(true)')
  }
  if (BREAK === 'tier' && args.path === BATCH) {
    const a = 'const [open, setOpen] = useState(decisions.length <= BATCH_OPEN_MAX)'
    if (contents.split(a).length - 1 !== 1) throw new Error('聚合卡 open 初值那一处不唯一')
    return contents.replace(a, 'const [open, setOpen] = useState(true)')
  }
  if (BREAK === 'hidecloseout' && args.path === BATCH) {
    const a = '  for (const c of closeouts) ids.add(c.id)\n'
    if (contents.split(a).length - 1 !== 1) throw new Error('floatingCardIds 里 closeouts 那一处不唯一')
    return contents.replace(a, '')
  }
  if (BREAK === 'noempty' && args.path === DOCK) {
    const a = 'if (total === 0) return null'
    if (contents.split(a).length - 1 !== 1) throw new Error('PendingDock 空态早退那一处不唯一')
    return contents.replace(a, 'if (false) return null')
  }
  return contents
}

/**
 * #174 / #274 的反向注入只改内存里的 CSS（不动磁盘）：两条各退回到修之前的写法。
 *   head-pad   卡头右内边距退回 8px → 判据 6 的「与下方一致」必红
 *   title-cap  标题加回写死的 45% 上限 → #274 的「省略号紧贴右侧动作」必红（宽容器下省略号后空一大片）
 */
function patchCssBreak(css) {
  if (BREAK === 'head-pad') {
    const a = '  padding: 0 12px;\n  border-bottom: 1px solid color-mix(in srgb, var(--accent) 22%, var(--border));'
    if (css.split(a).length - 1 !== 1) throw new Error('head-pad 锚点不唯一：.autotaskcard__chead 的 padding')
    return css.replace(a, '  padding: 0 8px 0 12px;\n  border-bottom: 1px solid color-mix(in srgb, var(--accent) 22%, var(--border));')
  }
  if (BREAK === 'title-cap') {
    const a = '时它跟着可用宽度自然收窄。 */\n  flex: 1 1 auto;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;'
    if (css.split(a).length - 1 !== 1) throw new Error('title-cap 锚点不唯一：.autotaskcard__ctitle 的 flex')
    return css.replace(a, '时它跟着可用宽度自然收窄。 */\n  max-width: 45%;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;')
  }
  return css
}

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pend-'))
  const shim = [
    'const j = (...a) => a.filter(Boolean).join("/").replace(/\\/{2,}/g, "/")',
    'const p = { join: j, resolve: j, dirname: (x) => j(x).split("/").slice(0, -1).join("/"), sep: "/" }',
    'p.default = p',
    'module.exports = p'
  ].join('\n')
  fs.writeFileSync(path.join(dir, 'path-shim.cjs'), shim)
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')
  /* #57 误挂纠正走 IPC，本判据不测它：桩成空清单。 */
  fs.writeFileSync(
    path.join(dir, 'board-correction-stub.ts'),
    [
      'export function useBoardCorrections() {',
      '  return { items: [], remove: () => {}, dismiss: () => {} }',
      '}'
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(dir, 'board-api-stub.ts'),
    [
      'export const confirmBoardCorrection = async () => ({ ok: true })',
      'export const boardApi = () => ({})',
      'export const listBoardCorrections = async () => []'
    ].join('\n')
  )
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY)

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
          b.onResolve({ filter: /store\/chat$/ }, () => ({ path: path.join(QA, '_render', 'stub-env.cjs') }))
          b.onResolve({ filter: /board-correction$/ }, () => ({ path: path.join(dir, 'board-correction-stub.ts') }))
          b.onResolve({ filter: /board-api$/ }, () => ({ path: path.join(dir, 'board-api-stub.ts') }))
          b.onLoad({ filter: /\.tsx?$/ }, (args) => {
            if (!args.path.startsWith(path.join(REPO, 'apps'))) return null
            const raw = fs.readFileSync(args.path, 'utf8')
            const next = patchMemory(args, raw)
            if (next === raw) return null
            return { contents: next, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
          })
        }
      }
    ]
  })
  let css = CSS_FILES.map((p) => `/* ==== ${path.basename(p)} ==== */\n` + fs.readFileSync(p, 'utf8')).join('\n')
  css = patchCssBreak(css)
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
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

/** #174 卡头几何量测（正常路径与反向注入共用）：把草稿卡标题换成超长串后，量内边距 / 标题占比 / 是否越界。 */
const measureHeadGeom = (page) =>
  page.evaluate(() => {
    const host = document.querySelector('#dock-host')
    const cards = [...host.querySelectorAll('.autotaskcard')]
    /* 第一次量完把标题换成了超长串，所以再量时按打的标记找回同一张卡（不再靠标题文字）。 */
    const card =
      cards.find((c) => c.getAttribute('data-qa-head174') === '1') ||
      cards.find(
        (c) =>
          c.querySelector('.reqcard__detailtoggle') &&
          (c.querySelector('.autotaskcard__ctitle')?.textContent || '').includes('#107')
      )
    if (!card) return null
    card.setAttribute('data-qa-head174', '1')
    const head = card.querySelector('.autotaskcard__chead')
    const title = card.querySelector('.autotaskcard__ctitle')
    const acts = card.querySelector('.autotaskcard__headacts')
    const toggle = card.querySelector('.reqcard__detailtoggle')
    const body = card.querySelector('.autotaskcard__rows')
    /* 超长标题：直接换文本（省略号由布局算，跟真实长标题同一条链路）。 */
    title.textContent = '#227 chat:remove-member 只标 removed 不清 sub.parentId：移出团队后会话从群里回到了顶层列表'
    const cr = card.getBoundingClientRect()
    const hr = head.getBoundingClientRect()
    const tr = toggle.getBoundingClientRect()
    const ar = acts.getBoundingClientRect()
    const tir = title.getBoundingClientRect()
    const hs = getComputedStyle(head)
    const bs = getComputedStyle(body)
    const ts = getComputedStyle(title)
    const px = (v) => Math.round(parseFloat(v) * 100) / 100
    return {
      headPadL: px(hs.paddingLeft),
      headPadR: px(hs.paddingRight),
      bodyPadL: px(bs.paddingLeft),
      bodyPadR: px(bs.paddingRight),
      /* 右侧动作（整组 + 那颗「展开详情」）离卡片右缘的距离：与下方内容的内边距对齐才不贴边 */
      actsGapRight: px(cr.right - ar.right),
      toggleGapRight: px(cr.right - tr.right),
      toggleInside: tr.right <= cr.right + 0.5 && tr.left >= cr.left,
      /* 标题：真的截断（scrollWidth > clientWidth）、占卡头宽度的比例、省略后到右侧动作的间隙（#274 核心：
         省略应发生在实际可用宽度的尽头，省略号与右侧动作之间不许还空一大截） */
      titleClipped: title.scrollWidth > title.clientWidth + 1,
      titleRatio: px(tir.width / hr.width),
      titleGapToActs: px(ar.left - tir.right),
      titleFlex: ts.flexGrow + '/' + ts.flexShrink + '/' + ts.flexBasis,
      actsShrink: getComputedStyle(acts).flexShrink,
      cardOverflow: card.scrollWidth > card.clientWidth + 1,
      cardW: px(cr.width)
    }
  })

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  /* 默认无头（见 lib/qa-browser.cjs）：只断言 DOM / 几何，无头下结论一致。 */
  const browser = await launchQaBrowser(puppeteer, {
    label: 'check-pending-cards-collapsed',
    executablePath: chrome,
    args: ['--no-sandbox', '--disable-gpu']
  })
  let pass = 0
  const fails = []
  const chk = (c, label, d) => {
    if (c) {
      pass++
      console.log(`  PASS ${label}${d ? ' :: ' + d : ''}`)
    } else {
      fails.push(label)
      console.log(`  FAIL ${label}${d ? ' :: ' + d : ''}`)
    }
  }
  try {
    const page = await browser.newPage()
    const errors = []
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message))
    page.on('console', (m) => {
      if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text())
    })
    await page.setViewport({ width: 960, height: 1200, deviceScaleFactor: 1 })
    await page.goto('file://' + path.join(dir, 'index.html').split(path.sep).join('/'), { waitUntil: 'networkidle0' })
    await page.waitForSelector('#dock-host .cf-pending .autotaskcard', { timeout: 15000 })
    await sleep(250)

    const counts = await page.evaluate(() => document.querySelector('.probe-counts')?.textContent.replace(/\s+/g, ' ').trim())
    const hidden = await page.evaluate(() => ({
      text: document.querySelector('.probe-hidden')?.textContent.trim(),
      floating: document.querySelector('.probe-hidden')?.getAttribute('data-floating')
    }))

    if (BREAK) {
      console.log(`\n--- 反向 ${BREAK}（期望红）---`)
      if (BREAK === 'openall') {
        const vis = await page.evaluate(
          () =>
            [...document.querySelectorAll('#dock-host .autotaskcard')].filter((c) =>
              [...c.querySelectorAll('.reqcard__detail')].some((d) => d.getClientRects().length > 0)
            ).length
        )
        chk(vis !== 0, '判据 1 能红：详情初值改成 true 后默认不再是「只看结论 + 按钮」', `visibleDetails=${vis}`)
      } else if (BREAK === 'tier') {
        const rows = await page.evaluate(() => {
          const host = document.querySelector('#dock-host')
          const big = [...host.querySelectorAll('.reqbatch')].find((x) =>
            (x.querySelector('.reqbatch__owner')?.textContent || '').includes('#110')
          )
          return big ? big.querySelectorAll('.reqbatch__row').length : -1
        })
        chk(rows !== 0, '判据 3 能红：>5 条聚合卡不再默认收起', `bigRows=${rows}`)
      } else if (BREAK === 'hidecloseout') {
        chk(hidden.text !== 'hidden/hidden' || hidden.floating !== 'has', '判据 2 能红：漏传 closeouts 后原位不再隐藏', JSON.stringify(hidden))
      } else if (BREAK === 'noempty') {
        const empty = await page.evaluate(() => document.querySelectorAll('#dock-empty .cf-pending').length)
        chk(empty !== 0, '判据 5 能红：去掉空态早退后空态占位了', `emptyDock=${empty}`)
      } else if (BREAK === 'head-pad' || BREAK === 'title-cap') {
        const g = await measureHeadGeom(page)
        if (BREAK === 'head-pad')
          chk(
            g && g.headPadR !== g.bodyPadR,
            '判据 6 能红：卡头右内边距退回 8px 后与下方内容不一致',
            `head=${g?.headPadL}/${g?.headPadR} body=${g?.bodyPadL}/${g?.bodyPadR}`
          )
        else
          chk(
            g && (g.titleGapToActs > 10 || !g.titleClipped),
            '判据 6 能红：标题加回 45% 上限后，省略号到右侧动作之间空一大片（或不再省略）',
            `gapToActs=${g?.titleGapToActs} clipped=${g?.titleClipped} ratio=${g?.titleRatio}`
          )
      }
      console.log(`\n结论[反向验证（期望红）]：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
      if (fails.length) process.exitCode = 1
      return
    }

    console.log('\n--- 夹具口径（真实 pending* 函数挑出）---')
    chk(counts === 'g=2 s=1 a=1 d=1 c=1', '挑出 2 组聚合 / 1 单条决策 / 1 推进 / 1 草稿 / 1 结项', counts)

    /* ── ① 默认只露一句话结论 + 按钮 ── */
    console.log('\n--- 1. 默认压扁（只露结论 + 按钮）---')
    const collapsed = await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      const vis = (el) => !!el && el.getClientRects().length > 0
      const cards = [...host.querySelectorAll('.autotaskcard')]
      const findCard = (q) =>
        cards.find((c) =>
          ((c.querySelector('.autotaskcard__ctitle')?.textContent || '') + ' ' + (c.textContent || '')).includes(q)
        )
      const detailVisible = (q) => {
        const c = findCard(q)
        return c ? [...c.querySelectorAll('.reqcard__detail')].some(vis) : null
      }
      return {
        cardCount: cards.length,
        visibleDetails: cards.filter((c) => [...c.querySelectorAll('.reqcard__detail')].some(vis)).length,
        toggles: host.querySelectorAll('.reqcard__detailtoggle').length,
        summaryVisible: [...host.querySelectorAll('.reqcard__summary')].filter(vis).length,
        cosummaryVisible: [...host.querySelectorAll('.reqcard__cosummary')].filter(vis).length,
        detailBy: {
          draft: detailVisible('#107'),
          single: detailVisible('单条结论ABC'),
          advance: detailVisible('#111'),
          closeout: detailVisible('#112')
        },
        repVisible: vis(findCard('#108')?.querySelector('.reqcard__repblock')),
        gatesVisible: vis(findCard('#111')?.querySelector('.reqcard__gates')),
        coBodyVisible: vis(findCard('#112')?.querySelector('.reqcard__co-body')),
        reasonVisible: vis([...document.querySelectorAll('#dock-host .autotaskcard')].find((c) => (c.textContent || '').includes('单条理由XYZ'))?.querySelector('.reqcard__detail'))
      }
    })
    chk(collapsed.cardCount === 6, '停靠区渲染 6 张待确认卡（含结项卡）', JSON.stringify(collapsed.cardCount))
    chk(collapsed.visibleDetails === 0, '默认没有任何一张卡的详情展开', `visible=${collapsed.visibleDetails}`)
    chk(collapsed.toggles === 4, '四张可折叠卡都带「展开详情」按钮（草稿 / 单条决策 / 推进 / 结项）', `toggles=${collapsed.toggles}`)
    chk(
      collapsed.detailBy.draft === false &&
        collapsed.detailBy.single === false &&
        collapsed.detailBy.advance === false &&
        collapsed.detailBy.closeout === false,
      '四张卡的详情默认都收起',
      JSON.stringify(collapsed.detailBy)
    )
    chk(collapsed.summaryVisible === 3 && collapsed.cosummaryVisible === 1, '摘要行可见（3 张键值行 + 1 行结项摘要）', JSON.stringify({ s: collapsed.summaryVisible, c: collapsed.cosummaryVisible }))
    chk(collapsed.repVisible === false, '被否方案（replaces）默认收在展开态里', String(collapsed.repVisible))
    chk(collapsed.gatesVisible === false, '推进依据 / 门默认收在展开态里', String(collapsed.gatesVisible))
    chk(collapsed.coBodyVisible === false, '结项四组候选表单默认收在展开态里', String(collapsed.coBodyVisible))
    await page.screenshot({ path: path.join(OUT, 'collapsed.png'), fullPage: true })

    /* 点开每张卡的「展开详情」 */
    await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      for (const c of host.querySelectorAll('.autotaskcard')) {
        const t = c.querySelector('.autotaskcard__ctitle')?.textContent || ''
        const body = c.textContent || ''
        if (['#107', '单条结论ABC', '#111', '#112'].some((q) => t.includes(q) || body.includes(q)))
          c.querySelector('.reqcard__detailtoggle')?.click()
      }
    })
    await sleep(200)
    const expanded = await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      const vis = (el) => !!el && el.getClientRects().length > 0
      const cards = [...host.querySelectorAll('.autotaskcard')]
      const findCard = (q) =>
        cards.find((c) =>
          ((c.querySelector('.autotaskcard__ctitle')?.textContent || '') + ' ' + (c.textContent || '')).includes(q)
        )
      return {
        visibleDetails: cards.filter((c) => [...c.querySelectorAll('.reqcard__detail')].some(vis)).length,
        repVisible: vis(findCard('单条结论ABC')?.querySelector('.reqcard__repblock')),
        repText: (findCard('单条结论ABC')?.querySelector('.reqcard__repblock')?.textContent || '').replace(/\s+/g, ' ').trim(),
        gatesVisible: vis(findCard('#111')?.querySelector('.reqcard__gates')),
        coBodyVisible: vis(findCard('#112')?.querySelector('.reqcard__co-body')),
        aria: [...host.querySelectorAll('.reqcard__detailtoggle')].map((b) => b.getAttribute('aria-expanded'))
      }
    })
    chk(expanded.visibleDetails === 4, '点「展开详情」后四张卡的详情都可见', `visible=${expanded.visibleDetails}`)
    chk(expanded.repVisible === true && expanded.repText.includes('旧结论OLD'), '展开后能看到被否方案（旧结论原文）', expanded.repText.slice(0, 60))
    chk(expanded.gatesVisible === true, '展开后能看到推进门 / 依据', String(expanded.gatesVisible))
    chk(expanded.coBodyVisible === true, '展开后能看到结项四组候选表单', String(expanded.coBodyVisible))
    chk(expanded.aria.every((a) => a === 'true'), '展开后按钮 aria-expanded 都是 true', JSON.stringify(expanded.aria))
    await page.screenshot({ path: path.join(OUT, 'expanded.png'), fullPage: true })

    /* 再点收起 */
    await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      for (const c of host.querySelectorAll('.autotaskcard')) {
        const t = c.querySelector('.autotaskcard__ctitle')?.textContent || ''
        const body = c.textContent || ''
        if (['#107', '单条结论ABC', '#111', '#112'].some((q) => t.includes(q) || body.includes(q)))
          c.querySelector('.reqcard__detailtoggle')?.click()
      }
    })
    await sleep(200)
    const recollapsed = await page.evaluate(
      () => document.querySelectorAll('#dock-host .reqcard__detail').length
    )
    const stillOpen = await page.evaluate(
      () =>
        [...document.querySelectorAll('#dock-host .reqcard__detail')].filter((d) => d.getClientRects().length > 0).length
    )
    chk(recollapsed > 0 && stillOpen === 0, '再点一次能收回去（详情重新隐藏）', `nodes=${recollapsed} visible=${stillOpen}`)

    /* ── ② 结项卡在停靠区只出现一次 + 原位隐藏 ── */
    console.log('\n--- 2. 结项卡统一进停靠区且不重复 ---')
    const closeout = await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      const cards = [...host.querySelectorAll('.autotaskcard')]
      const closeoutCards = cards.filter((c) => (c.querySelector('.autotaskcard__ctitle')?.textContent || '').includes('#112'))
      const anyCloseoutElsewhere = [...document.querySelectorAll('.autotaskcard')].filter(
        (c) => !host.contains(c) && (c.querySelector('.autotaskcard__ctitle')?.textContent || '').includes('#112')
      ).length
      return { inDock: closeoutCards.length, elsewhere: anyCloseoutElsewhere }
    })
    chk(closeout.inDock === 1, '结项卡在停靠区里只渲染一次（不重复）', JSON.stringify(closeout))
    chk(closeout.elsewhere === 0, '停靠区之外没有第二份结项卡', JSON.stringify(closeout))
    chk(hidden.text === 'hidden/hidden', '单条决策与结项卡在原位都被隐藏（DecisionBatchGate 查表命中）', JSON.stringify(hidden.text))
    chk(hidden.floating === 'has', 'floatingCardIds 收进了结项卡 id', String(hidden.floating))

    /* ── ③ 聚合卡条数分档不变 ── */
    console.log('\n--- 3. DecisionBatchCard 条数分档（≤5 展开 / >5 收起）---')
    const tier = await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      const batches = [...host.querySelectorAll('.reqbatch')]
      const pick = (q) => batches.find((x) => (x.querySelector('.reqbatch__owner')?.textContent || '').includes(q))
      const small = pick('#109')
      const big = pick('#110')
      return {
        smallRows: small ? small.querySelectorAll('.reqbatch__row').length : -1,
        smallExpanded: small?.querySelector('.reqbatch__toggle')?.getAttribute('aria-expanded'),
        bigRows: big ? big.querySelectorAll('.reqbatch__row').length : -1,
        bigExpanded: big?.querySelector('.reqbatch__toggle')?.getAttribute('aria-expanded')
      }
    })
    chk(tier.smallRows === 3 && tier.smallExpanded === 'true', '≤5 条（3 条）默认展开：3 行可见', JSON.stringify(tier))
    chk(tier.bigRows === 0 && tier.bigExpanded === 'false', '>5 条（6 条）默认收起：一行都不露', JSON.stringify(tier))
    await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      const big = [...host.querySelectorAll('.reqbatch')].find((x) =>
        (x.querySelector('.reqbatch__owner')?.textContent || '').includes('#110')
      )
      big?.querySelector('.reqbatch__toggle')?.click()
    })
    await sleep(200)
    const bigAfter = await page.evaluate(() => {
      const host = document.querySelector('#dock-host')
      const big = [...host.querySelectorAll('.reqbatch')].find((x) =>
        (x.querySelector('.reqbatch__owner')?.textContent || '').includes('#110')
      )
      return big ? big.querySelectorAll('.reqbatch__row').length : -1
    })
    chk(bigAfter === 6, '大聚合卡点开后 6 行都出来（分档只是默认值，仍可手点展开）', `rows=${bigAfter}`)

    /* ── ④ selecting 态不出停靠区（源码口径）── */
    console.log('\n--- 4. selecting 多选态不出现停靠区 ---')
    const src = stripComments(fs.readFileSync(CONVERSATION, 'utf8'))
    chk(
      /pendingDock=\{\s*selecting \? null : \(/.test(src),
      'Conversation：pendingDock 在 selecting 时为 null（不渲染停靠区）'
    )
    chk(
      /closeouts=\{pendingCloseouts\}/.test(src) &&
        /groups=\{batchGroups\}/.test(src) &&
        /singles=\{pendingSingles\}/.test(src),
      'Conversation：聚合 / 单条 / 结项都传进同一个 PendingDock'
    )
    chk(
      /floatingCardIds\(batchGroups, pendingAdvances, pendingDrafts, pendingCloseouts, pendingSingles\)/.test(src),
      'Conversation：floatingCardIds 把结项卡与单条决策一起并入原位隐藏集合'
    )
    const batchSrc = stripComments(fs.readFileSync(BATCH, 'utf8'))
    chk(
      /const \[open, setOpen\] = useState\(decisions\.length <= BATCH_OPEN_MAX\)/.test(batchSrc) &&
        /const BATCH_OPEN_MAX = 5/.test(batchSrc),
      'DecisionBatchCard：条数分档（BATCH_OPEN_MAX = 5）源码未被改动'
    )

    /* ── ⑤ 空态不占位 ── */
    console.log('\n--- 5. 空态不占位 ---')
    const empty = await page.evaluate(() => ({
      pending: document.querySelectorAll('#dock-empty .cf-pending').length,
      children: document.querySelector('#dock-empty')?.childElementCount ?? -1
    }))
    chk(empty.pending === 0 && empty.children === 0, '没有待确认卡时 PendingDock 返回 null，不渲染空槽', JSON.stringify(empty))

    /* ── ⑥ #174 卡头对齐与标题省略 ── */
    console.log('\n--- 6. #174 卡头内边距与下方一致、长标题提前省略、右侧动作不被挤出 ---')
    const headGeom = await measureHeadGeom(page)
    console.log('    量测：' + JSON.stringify(headGeom))
    chk(!!headGeom, '#174 找到带「展开详情」的卡头（草稿卡 #107）')
    if (headGeom) {
      chk(
        headGeom.headPadL === headGeom.bodyPadL && headGeom.headPadR === headGeom.bodyPadR,
        '#174 卡头左右内边距与下方内容区一致（同一左右起止）',
        `head=${headGeom.headPadL}/${headGeom.headPadR} body=${headGeom.bodyPadL}/${headGeom.bodyPadR}`
      )
      chk(
        headGeom.toggleInside && headGeom.actsGapRight >= headGeom.bodyPadR - 0.5,
        '#174 右侧「展开详情」不贴卡片右缘（整组右缘至少留出与下方一致的内边距）',
        `gap=${headGeom.actsGapRight} 需 ≥ ${headGeom.bodyPadR}`
      )
      chk(
        headGeom.titleClipped && headGeom.titleGapToActs <= 10 && headGeom.titleGapToActs >= 0,
        '#274 长标题按实际可用宽度省略：省略号紧贴右侧动作（间隙 ≤ gap 容差），不提前留一大片空白',
        `clipped=${headGeom.titleClipped} gapToActs=${headGeom.titleGapToActs}`
      )
      chk(headGeom.actsShrink === '0', '#174 右侧动作组 flex-shrink: 0（任何标题长度都不被压缩）', headGeom.actsShrink)
      chk(!headGeom.cardOverflow, '#174 卡头无横向溢出', `overflow=${headGeom.cardOverflow}`)
    }

    /* 窄容器（把停靠区容器压到 420px，约等于窗口 940 最小宽 + 侧栏拉到最宽时主列的宽度）：
       卡头仍不溢出、展开详情仍留在卡内、标题照样省略。 */
    await page.evaluate(() => {
      document.querySelector('#dock-host').style.width = '420px'
    })
    await sleep(250)
    const narrowGeom = await measureHeadGeom(page)
    console.log('    窄容器量测：' + JSON.stringify(narrowGeom))
    chk(
      !!narrowGeom && narrowGeom.cardW < 440 && narrowGeom.toggleInside && !narrowGeom.cardOverflow,
      '#174 窄容器（容器 420px）：卡头不溢出、展开详情仍在卡内',
      `cardW=${narrowGeom?.cardW} inside=${narrowGeom?.toggleInside} overflow=${narrowGeom?.cardOverflow}`
    )
    chk(!!narrowGeom && narrowGeom.titleClipped, '#174 窄容器：长标题仍省略', `clipped=${narrowGeom?.titleClipped}`)
    chk(
      !!narrowGeom && narrowGeom.titleGapToActs <= 10 && narrowGeom.titleGapToActs >= 0,
      '#274 窄容器：省略号同样紧贴右侧动作（不提前留白）',
      `gapToActs=${narrowGeom?.titleGapToActs}`
    )
    await page.screenshot({ path: path.join(OUT, 'head-174-narrow.png'), fullPage: true })
    await page.evaluate(() => {
      document.querySelector('#dock-host').style.width = ''
    })
    await sleep(200)
    await page.screenshot({ path: path.join(OUT, 'head-174-long.png'), fullPage: true })

    chk(errors.length === 0, '页面无报错', errors.slice(0, 3).join(' | '))

    console.log(`\n结论[正常]：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    console.log('截图：' + ['collapsed.png', 'expanded.png'].map((f) => path.join(OUT, f)).join('\n      '))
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
