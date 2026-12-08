/*
 * S2：看板留痕缺口在界面上的三处投放 + 页签最后活动时间（卡 #35）。
 *
 * 判定本身在主进程 `main/services/board-record-gaps.ts`（`recordGaps`），与结项准入共用同一套
 * 字段判定。这份判据验的是**渲染层怎么用它**：
 *   1. 详情页标题下一行「这张卡缺：…」，只在有缺口时出现，父卡不出现；
 *   2. 卡面缺留痕徽标，**只在「实现中」和「已结项」两列**出现；
 *   3. 页签上的「最后动过」，只有明显落后整卡的那一块加亮（`.is-lag`），其余灰字。
 *
 * ## 判据（真渲染 `BoardCardDetail` / `BoardColumnView` 的实际组件树）
 *   R1 前置：页面无未捕获异常、无 console.error（渲染崩了要当场说崩，不能干等超时）
 *   A  齐备的卡：**没有**缺口摘要；缺决策 / 全缺的卡各有一行，且文案里能读到对应短名
 *   B  父卡（有子卡）不显示摘要
 *   C  页签：决策区 20 天前、整卡昨天动过的那块带 `is-lag`，评论（昨天）不带；无数据的块不显示时间
 *   D  卡面徽标：building 列缺留痕 → 有；clarify 列缺留痕 → **没有**；已结项缺留痕 → 有；齐备 → 没有
 *
 * ## 反向（`--break=a|b|c`，esbuild onLoad 改内存源码，不动磁盘）
 *   a. 撤掉两道父卡剔除（`gapsOf` 的 `parentId` 检查 + 详情页的 `kids.length > 0 ? [] :`）→ B 红
 *   b. `showsBadgeFor` 改成「无条件」→ D 红（clarify 列、只欠 stale 的卡都亮出徽标）
 *   c. 页签时间一律加亮（`blockLagging` 恒 true）→ C 红（评论那块也带 is-lag）
 *
 * 用法：node .deva/qa/check-board-gaps-ui.cjs [--break=a|b|c]
 * 截图：.deva/qa/dist/board-gaps/<detail|break-x>.png
 *
 * ## 这一轮踩到的两个「判据自己假绿」
 *  1. **路径撞名**：主进程也有一份 `main/services/board-shared.ts`，而 esbuild 的 onLoad filter
 *     只按文件名匹配（`R('redesign/board-shared.ts')` 这个常量当初写错成了 `main` 那份的路径），
 *     反向改的是主进程那份、产物里却加载渲染层那份——跑了也全绿。现在文件头断言 SHARED 必须在
 *     `renderer/src/redesign/` 下，并在产物里查改写标记。
 *  2. **造数据的时间基准**：界面算缺口用 `Date.now()`，判据里的 `now` 若写死成固定时刻，
 *     跑起来时「昨天」早已是一年前，每张卡都会多一条 stale。改成取真实当前时间。
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'board-gaps')
const DETAIL = R('redesign/BoardCardDetail.tsx')
const COLUMN = R('redesign/BoardColumnView.tsx')
/* ⚠️ 渲染层的 board-shared 在 `renderer/src/redesign/` 下。主进程也有一份**同名文件**
   `main/services/board-shared.ts`（R() 的 basename 目录 + `board-shared` 会命中它），
   esbuild 的 onLoad filter 只按文件名匹配，一开始就改错了那份：反向跑了也全绿。 */
const SHARED = R('redesign/board-shared.ts')
if (!SHARED.includes('renderer') || !SHARED.includes('redesign')) {
  throw new Error('SHARED 指向了错误的 board-shared：' + SHARED)
}

const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''
/* 反向验证生效的标记：必须是**留在打包产物里的可执行差异**（注释会被剥掉）。 */
const BREAK_MARK = { token: { a: 'typeof _cards === "undefined" && false', b: '"___never___"', c: 'whole - at >= -1' } }

const CSS_FILES = [
  R('styles/tokens.css'),
  R('styles/app.css'),
  R('redesign/redesign.css'),
  R('redesign/board.css')
]

const MIN = 60000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
/* ⚠️ **必须取真实当前时间**：界面里算缺口用的是 `Date.now()`（详情页与卡面各自调 `gapsOf`），
   造数据的时刻若写死成固定值，跑起来时「昨天」早已是「一年前」，所有卡都会多一条 stale，
   断言就验在假数据上了（我第一次就是写死 NOW，齐备卡照样报「很久没有新留痕」）。 */
const NOW = Date.now()
const ago = (ms) => NOW - ms

/* 一条决策 / 提交 / 验收 / 评论 / 里程碑的最小合法形状。 */
const decision = (at) => ({ id: `d${at}`, conclusion: '结论', reason: '', stage: 'scope', createdAt: at, status: 'confirmed' })
const commit = (at) => ({ sha: '3f2a91c0deadbeef', subject: '提交', at })
const verification = (at) => ({ id: `v${at}`, summary: '跑了一遍', result: 'pass', createdAt: at })
const comment = (at) => ({ id: `c${at}`, authorId: 'general', authorName: 'Deva', createdAt: at, body: '结论已经确认。' })
const milestone = (at) => ({ at, kind: 'move', text: '推到实现中' })

/** 一张卡：`extra` 里的字段直接覆盖。`updatedAt` 默认「昨天」= 整卡最近动过。 */
const card = (id, seq, over) => ({
  id,
  seq,
  title: `卡 ${seq}`,
  column: 'building',
  priority: 'P1',
  comments: [],
  decisions: [],
  commits: [],
  verifications: [],
  milestones: [],
  createdAt: ago(40 * DAY),
  updatedAt: ago(1 * DAY),
  childState: 'doing',
  creator: { id: 'user', name: '你' },
  ...over
})

/* 齐备：五样都有、都是昨天的，且 `updatedAt` 也是昨天 → `recordGaps` 一条都不报。
   ⚠️ `updatedAt` 必须与最旧的留痕同一档，否则「整卡很久没动」会让 `stale` 混进来，
   把 A1「齐备不显示摘要」验成假红（这是判据自身造数据的问题，不是产品的问题）。 */
const FULL = card('c-full', 201, {
  updatedAt: ago(1 * DAY),
  decisions: [decision(ago(1 * DAY))],
  commits: [commit(ago(1 * DAY))],
  verifications: [verification(ago(1 * DAY))],
  comments: [comment(ago(1 * DAY))],
  milestones: [milestone(ago(1 * DAY))]
})
/* 缺决策：已推进到 building 却没有决策（`no-decision`），里程碑也空（`no-milestone`）。 */
const NO_DECISION = card('c-nodec', 202, {
  decisions: [],
  commits: [commit(ago(2 * DAY))],
  verifications: [verification(ago(2 * DAY))],
  comments: [comment(ago(2 * DAY))]
})
/* 全缺：building 列、什么都没有、还停滞（`no-decision`+`no-milestone`+`stale`）。 */
const ALL_MISSING = card('c-all', 203, { createdAt: ago(30 * DAY), updatedAt: ago(12 * DAY) })
/* 父卡：自己有子卡 → 不显示摘要。父卡自己也空（否则测不出「是不是靠剔除才不显示」）。 */
const PARENT = card('c-parent', 204, { decisions: [], commits: [], verifications: [], comments: [] })
const KID = card('c-kid', 205, { parentId: 'c-parent', column: 'building', comments: [comment(ago(1 * DAY))] })
/* 页签时间：整卡昨天动过，决策区 20 天前，评论昨天。 */
const LAGGY = card('c-lag', 206, {
  decisions: [decision(ago(20 * DAY))],
  commits: [commit(ago(1 * DAY))],
  verifications: [verification(ago(1 * DAY))],
  comments: [comment(ago(1 * DAY))]
})
/* 卡面徽标：同一份「缺决策 + 缺里程碑」的卡，只改列。
   ⚠️ 只传「这一列在渲染什么」不够——徽标按**卡自己的 `column`** 判（已结项卡停在原列），
   所以 `column` 必须真的写到卡上（我先漏了这行，待澄清那张卡实际还是 building）。 */
const clampCard = (id, seq, column, over) => card(id, seq, { column, decisions: [], milestones: [], ...over })
const BADGE_BUILDING = clampCard('c-b1', 211, 'building')
const BADGE_CLARIFY = clampCard('c-b2', 212, 'clarify')
const BADGE_CLOSED = clampCard('c-b3', 213, 'building', { closedAt: ago(1 * DAY) })
/* 全齐但 12 天没动：只欠 `stale`，**不该挂徽标**——「一周没动」任何卡放够都会亮，
   拿它当徽标等于让徽标恒亮（卡面已有停滞天数在说这件事）。 */
const BADGE_STALE_ONLY = card('c-b5', 215, {
  updatedAt: ago(12 * DAY),
  decisions: [decision(ago(40 * DAY))],
  milestones: [milestone(ago(40 * DAY))],
  commits: [commit(ago(40 * DAY))],
  verifications: [verification(ago(40 * DAY))]
})
const BADGE_FULL = card('c-b4', 214, {
  decisions: [decision(ago(1 * DAY))],
  milestones: [milestone(ago(1 * DAY))],
  commits: [commit(ago(1 * DAY))],
  verifications: [verification(ago(1 * DAY))]
})

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import { BoardCardDetail } from ${JSON.stringify(DETAIL.split(path.sep).join('/'))}
import { BoardColumnView } from ${JSON.stringify(COLUMN.split(path.sep).join('/'))}
import { showsBadgeFor, gapsOf } from ${JSON.stringify(SHARED.split(path.sep).join('/'))}
import { ToastProvider } from ${JSON.stringify(R('components/ToastProvider').split(path.sep).join('/'))}

const FULL = ${JSON.stringify(FULL)}
const NO_DECISION = ${JSON.stringify(NO_DECISION)}
const ALL_MISSING = ${JSON.stringify(ALL_MISSING)}
const PARENT = ${JSON.stringify(PARENT)}
const KID = ${JSON.stringify(KID)}
const LAGGY = ${JSON.stringify(LAGGY)}
const BADGE_BUILDING = ${JSON.stringify(BADGE_BUILDING)}
const BADGE_CLARIFY = ${JSON.stringify(BADGE_CLARIFY)}
const BADGE_CLOSED = ${JSON.stringify(BADGE_CLOSED)}
const BADGE_STALE_ONLY = ${JSON.stringify(BADGE_STALE_ONLY)}
const BADGE_FULL = ${JSON.stringify(BADGE_FULL)}

const noop = () => {}
const asyncNoop = async () => {}
/* 把纯函数暴露到 window 供断言直接调：界面结论 + 门槛自检两路对照，
   只验界面的话，「clarify 亮了徽标」分不清是产品漏门槛还是判据数据不对。 */
window.__gapProbe = () => ({
  columnGate: showsBadgeFor(BADGE_CLARIFY, 'no-decision'),
  staleGate: showsBadgeFor(BADGE_BUILDING, 'stale'),
  buildingTrue: showsBadgeFor(BADGE_BUILDING, 'no-decision'),
  gapsClarify: gapsOf(BADGE_CLARIFY, [], Date.now()).map((g) => g.kind),
  gapsParent: gapsOf(PARENT, [KID], Date.now()).map((g) => g.kind),
})

function Detail({ card, kids, tab }) {
  return (
    <BoardCardDetail
      card={card}
      kids={kids}
      tab={tab}
      onTabChange={noop}
      onBack={noop}
      onAddComment={asyncNoop}
      onResolveComment={asyncNoop}
      onDeleteComment={asyncNoop}
      onSaveDetail={asyncNoop}
      onOpenCommit={noop}
      onOpenSession={noop}
      onChangeColumn={noop}
      onSetDecisionStatus={asyncNoop}
      onSetDecisionStage={asyncNoop}
      onRollback={asyncNoop}
      onClaim={async () => null}
      onUnclaim={asyncNoop}
      onOpenKid={noop}
    />
  )
}

/* 卡面：一列一张卡，套产品同款 \`.bd__cols\`，宽度按真实列宽（222px 起因见 board.css）。 */
function Col({ id, column, cards }) {
  return (
    <div id={id} style={{ width: 260 }}>
      <BoardColumnView
        column={column}
        cards={cards}
        childrenOf={new Map()}
        openKids={new Set()}
        onToggleKids={noop}
        onOpen={noop}
        onOpenComments={noop}
        onDraftDragAttempt={noop}
        onDropCard={noop}
        onConfirm={noop}
        onConfirmColumn={noop}
        onAdvance={noop}
        onReopen={noop}
        onTrash={noop}
        onMoveToCancel={noop}
      />
    </div>
  )
}

function App() {
  return (
    <div className="bd__wrap" style={{ padding: 16, display: 'flex', gap: 24, flexWrap: 'wrap' }}>
      <div id="stage-full" style={{ width: 900 }}><Detail card={FULL} kids={[]} tab="desc" /></div>
      <div id="stage-nodec" style={{ width: 900 }}><Detail card={NO_DECISION} kids={[]} tab="desc" /></div>
      <div id="stage-all" style={{ width: 900 }}><Detail card={ALL_MISSING} kids={[]} tab="desc" /></div>
      <div id="stage-parent" style={{ width: 900 }}><Detail card={PARENT} kids={[KID]} tab="desc" /></div>
      <div id="stage-lag" style={{ width: 900 }}><Detail card={LAGGY} kids={[]} tab="desc" /></div>
      <Col id="stage-b1" column="building" cards={[BADGE_BUILDING]} />
      <Col id="stage-b2" column="clarify" cards={[BADGE_CLARIFY]} />
      <Col id="stage-b3" column="building" cards={[BADGE_CLOSED]} />
      <Col id="stage-b4" column="building" cards={[BADGE_FULL]} />
      <Col id="stage-b5" column="building" cards={[BADGE_STALE_ONLY]} />
    </div>
  )
}
createRoot(document.getElementById('root')).render(<ToastProvider><App /></ToastProvider>)
`

/* ── 反向 ── */

function patchShared(src) {
  if (BREAK === 'a') {
    /* 反向 a：让「谁都没剔父卡」——父卡就会报一串假缺口。
       剔除有**两道**，必须一起撤，只撤一道父卡仍然不报（实测过两次）：
         1. `board-shared` 的 `gapsOf`：看 `cards[]` 里有没有人 `parentId` 指向它（在下面这里改）
         2. `BoardCardDetail` 的 `kids.length > 0 ? [] :`：本组件拿到的子卡（在 onLoad 里改）
       源码是 CRLF，锚点不拼换行符：定位函数体首尾整段替换。 */
    const start = src.indexOf('export function gapsOf')
    const end = src.indexOf(String.fromCharCode(10) + '}', start)
    if (start < 0 || end < 0) throw new Error('反向 a 找不到 gapsOf 函数体')
    const body =
      'export function gapsOf(card: BoardCard, _cards: BoardCard[], now: number): RecordGap[] {' +
      String.fromCharCode(10) +
      '  void _cards; typeof _cards === "undefined" && false' +
      String.fromCharCode(10) +
      '  return recordGaps(card, now)' +
      String.fromCharCode(10)
    return src.slice(0, start) + body + src.slice(end)
  }
  if (BREAK === 'b') {
    /* 反向 b：徽标改成「无门槛」——既不看列、也不看种类。
       锚点取「排除 stale 的那一行」并注掉它上面的列门槛行（两处一起改，否则只改一处仍被列拦住）。 */
    const A = "  if (card.column !== 'building' && !card.closedAt) return false"
    const B = "  return kind !== 'stale'"
    const okA = src.split(A).length - 1
    const okB = src.split(B).length - 1
    if (okA !== 1 || okB !== 1) throw new Error('反向 b 两行锚点不唯一: A=' + okA + ' B=' + okB + ' 源串长=' + src.length)
    /* 两行一起换成一句恒假：既不看列、也不排除 stale。`B` 顺带当产物标记。 */
    return src.replace(A, '  void 0').replace(B, '  return kind !== "___never___"')
  }
  if (BREAK === 'c') {
    /* 反向 c：区块时间一律加亮——「每个页签都挂同等强调」正是要防的形态。 */
    const a = '  return whole - at >= STALE_DAYS * 86400000'
    if (src.split(a).length - 1 !== 1) throw new Error('反向 c 的锚点不唯一（blockLagging）')
    return src.replace(a, '  return whole - at >= -1')
  }
  return src
}

async function build() {
  await require('./_render/render-tsx.cjs').ensureMessages()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gap-'))
  fs.writeFileSync(
    path.join(dir, 'path-shim.cjs'),
    [
      'const j = (...a) => a.filter(Boolean).join("/").replace(/\\/{2,}/g, "/")',
      'const p = { join: j, resolve: j, dirname: (x) => j(x).split("/").slice(0, -1).join("/"), sep: "/" }',
      'p.default = p',
      'module.exports = p'
    ].join('\n')
  )
  const zh = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN']
  fs.writeFileSync(path.join(dir, 'i18n-zh-shim.cjs'), 'module.exports = { zh: ' + JSON.stringify(zh) + ' }')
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
          b.onResolve({ filter: /store\/chat$/ }, () => ({ path: path.join(dir, 'store-stub.ts') }))
          if (BREAK === 'a')
            b.onLoad({ filter: /board-shared\.ts$/ }, (args) => {
              /* filter 按**文件名**匹配（不含路径分隔符），带 `\/` 的写法在 Windows 绝对路径上
                 永不命中——静默全绿，所以下面还要用产物标记自检一次。 */
              if (args.path !== SHARED) return null
              return { contents: patchShared(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' }
            })
          if (BREAK === 'a')
            /* 详情页侧还有一道「有子卡就跳过」（`kids.length > 0 ? [] : …`）。反向要模拟
               「没人剔父卡」，两道都得撤——只撤一道时父卡仍然不报（实测）。 */
            b.onLoad({ filter: /BoardCardDetail\.tsx$/ }, (args) =>
              args.path === DETAIL
                ? {
                    contents: fs
                      .readFileSync(DETAIL, 'utf8')
                      .replace('kids.length > 0 ? [] : gapsOf(card, kids, Date.now())', 'gapsOf(card, kids, Date.now()) /* QA-BREAK */'),
                    loader: 'tsx'
                  }
                : null
            )
          if (BREAK === 'b' || BREAK === 'c')
            b.onLoad({ filter: /board-shared\.ts$/ }, (args) =>
              args.path === SHARED ? { contents: patchShared(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' } : null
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
      /* 产品里 `shell-common.tsx` 在模块作用域读 `window.deva.platform`，判据环境没有 preload。 */
      '<script>window.deva = { platform: "win32" }</script>',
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

/** 一个详情舞台：缺口摘要一行、各页签的时间与加亮态。 */
const DETAIL_PROBE = (sid) => {
  const host = document.getElementById(sid)
  if (!host) return { missing: true }
  const warn = host.querySelector('.bd__gapswarn')
  const tabs = [...host.querySelectorAll('.bd__tab')].map((b) => ({
    key: (b.id || '').replace('bd-tab-', ''),
    label: (b.querySelector('.bd__tabt') || {}).textContent || '',
    lag: !!b.querySelector('.bd__tabt.is-lag')
  }))
  return {
    gaps: warn ? (warn.textContent || '').trim() : null,
    hasWarn: !!host.querySelector('.bd__gapswarn'),
    tabs
  }
}

/** 一个卡面舞台：有没有缺留痕徽标。 */
const CARD_PROBE = (sid) => {
  const host = document.getElementById(sid)
  if (!host) return { missing: true }
  const cards = [...host.querySelectorAll('.bd__card')]
  return {
    cards: cards.length,
    badges: cards.map((c) => {
      const b = c.querySelector('.bd__gapbadge')
      return b ? (b.textContent || '').trim() : null
    })
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  if (BREAK) {
    /* 反向自检：确认改的那一处**真的进了产物**。esbuild 会把注释剥掉，所以标记必须是
       会留在产物里的可执行差异（下面三处 patch 各改出一个 token）。写错 filter 时 onLoad
       静默不命中，判据照样全绿而验的还是没改过的源码——这条自检就是为了让那种情况当场报错。 */
    const bundled = fs.readFileSync(path.join(dir, 'app.js'), 'utf8')
    const ok = bundled.includes(BREAK_MARK.token[BREAK] || '\u0000none')
    console.log(`
反向自检（--break=${BREAK}）→ 产物里能找到被改坏的标记：${ok}`)
    if (!ok) throw new Error(`反向 ${BREAK} 没有生效：产物里找不到标记，判据会假绿`)
  }
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: false,
    args: ['--no-sandbox', '--disable-gpu']
  })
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
  const pageErrors = []
  const consoleErrors = []
  try {
    const page = await browser.newPage()
    page.on('pageerror', (e) => {
      pageErrors.push(String((e && e.stack) || (e && e.message) || e))
      console.log('  [pageerror]', String((e && e.message) || e))
    })
    page.on('console', (m) => {
      if (m.type() !== 'error') return
      consoleErrors.push(m.text())
      console.log('  [console.error]', m.text())
    })
    await page.setViewport({ width: 1200, height: 1400 })
    await page.goto('file://' + path.join(dir, 'index.html').split(path.sep).join('/'), { waitUntil: 'load' })
    const rendered = await page
      .waitForSelector('#stage-all .bd__detailtitle', { timeout: 15000 })
      .then(() => true)
      .catch(() => false)
    console.log(`\nR1 → 渲染成功=${rendered} pageErrors=${pageErrors.length} consoleErrors=${consoleErrors.length}`)
    chk(pageErrors.length === 0, 'R1 页面无未捕获异常（渲染没崩）', pageErrors.length ? pageErrors.join(' | ').slice(0, 400) : 'pageErrors=0')
    chk(rendered, 'R1 详情页渲染出来了（不是等超时）', rendered ? '.bd__detailtitle 已出现' : '15s 内未出现')
    if (!rendered) throw new Error('渲染未完成，后续断言无意义')

    /* ── A：缺口摘要 ── */
    const full = await page.evaluate(DETAIL_PROBE, 'stage-full')
    const nodec = await page.evaluate(DETAIL_PROBE, 'stage-nodec')
    const all = await page.evaluate(DETAIL_PROBE, 'stage-all')
    console.log(`\nA 齐备=${JSON.stringify(full.gaps)} 缺决策=${JSON.stringify(nodec.gaps)} 全缺=${JSON.stringify(all.gaps)}`)
    chk(full.gaps === null, 'A 齐备的卡不显示缺口摘要（一行不写）', `gaps=${full.gaps}`)
    chk(!!nodec.gaps && /还没有决策/.test(nodec.gaps), 'A 缺决策的卡显示摘要且含「还没有决策」', `gaps=${nodec.gaps}`)
    chk(
      !!all.gaps && /还没有决策/.test(all.gaps) && /里程碑/.test(all.gaps) && /很久没有新留痕/.test(all.gaps),
      'A 全缺的卡一次列出决策 / 里程碑 / 停滞三类',
      `gaps=${all.gaps}`
    )
    chk(!!all.gaps && /这张卡缺/.test(all.gaps), 'A 摘要以「这张卡缺：」起句（不是一串裸词）', `gaps=${all.gaps}`)
    const warnStyle = await page.evaluate(() => {
      const el = document.querySelector('#stage-all .bd__gapswarn')
      if (!el) return null
      const s = getComputedStyle(el)
      return { cls: el.className, color: s.color, ws: s.whiteSpace }
    })
    chk(
      !!warnStyle && /cf-setrow__note--warn/.test(warnStyle.cls) && warnStyle.ws !== 'nowrap',
      'A 摘要用橙色风险提示（.cf-setrow__note--warn）且允许换行',
      JSON.stringify(warnStyle)
    )

    /* ── B：父卡不显示 ── */
    const parent = await page.evaluate(DETAIL_PROBE, 'stage-parent')
    chk(parent.gaps === null, 'B 父卡（有子卡）不显示缺口摘要', `gaps=${parent.gaps}`)
    /* 同一件事的第二道：DOM 里不许有 `.bd__gapswarn`（父卡换列也不该冒出来）。 */
    chk(!parent.hasWarn, 'B 父卡的 header 里找不到缺口摘要节点', `hasWarn=${parent.hasWarn}`)

    /* ── C：页签时间与加亮 ── */
    const lag = await page.evaluate(DETAIL_PROBE, 'stage-lag')
    const byKey = Object.fromEntries((lag.tabs || []).map((x) => [x.key, x]))
    console.log(`\nC 页签 → ${JSON.stringify(lag.tabs)}`)
    chk(
      !!byKey.decisions && byKey.decisions.label !== '' && byKey.decisions.lag === true,
      'C 决策区 20 天前：显示时间且带 is-lag 高亮',
      JSON.stringify(byKey.decisions)
    )
    chk(
      !!byKey.comments && byKey.comments.label !== '' && byKey.comments.lag === false,
      'C 评论昨天动过：显示时间但不加亮（不是每个页签都同等强调）',
      JSON.stringify(byKey.comments)
    )
    chk(
      !!byKey.activity && byKey.activity.label === '' && byKey.activity.lag === false,
      'C 一条数据都没有的页签不显示时间',
      JSON.stringify(byKey.activity)
    )
    const tabCounts = await page.evaluate(() => {
      const host = document.getElementById('stage-lag')
      return [...host.querySelectorAll('.bd__tab')].map((b) => ({
        key: (b.id || '').replace('bd-tab-', ''),
        n: (b.querySelector('.bd__tabn') || {}).textContent || ''
      }))
    })
    const cnt = Object.fromEntries(tabCounts.map((x) => [x.key, x.n]))
    console.log(`C 计数 → ${JSON.stringify(tabCounts)}`)
    chk(
      cnt.decisions === '1' && cnt.commits === '1' && cnt.verify === '1' && cnt.comments === '1',
      'C 决策 / 提交 / 验收 / 评论四个页签都带条数',
      JSON.stringify(cnt)
    )

    /* ── D：卡面徽标 ── */
    /* 自检：`showsBadgeFor` 的两道门槛在被编译进来的那份源码里真的生效了吗。
       只验界面结论的话，「clarify 有徽标」到底是产品漏了列门槛、还是判据数据不对，分不清。 */
    const gate = await page.evaluate(() => window.__gapProbe && window.__gapProbe())
    chk(
      !!gate && gate.columnGate === false && gate.staleGate === false && gate.buildingTrue === true,
      'D 门槛自检：clarify 列 false、只欠 stale false、building 硬缺口 true',
      JSON.stringify(gate)
    )
    const b1 = await page.evaluate(CARD_PROBE, 'stage-b1')
    const b2 = await page.evaluate(CARD_PROBE, 'stage-b2')
    const b3 = await page.evaluate(CARD_PROBE, 'stage-b3')
    const b4 = await page.evaluate(CARD_PROBE, 'stage-b4')
    const b5 = await page.evaluate(CARD_PROBE, 'stage-b5')
    console.log(`\nD 实现中=${JSON.stringify(b1)} 待澄清=${JSON.stringify(b2)} 已结项=${JSON.stringify(b3)} 齐备=${JSON.stringify(b4)}`)
    chk(b1.cards === 1 && b1.badges[0] === '缺留痕', 'D 实现中列缺留痕 → 显示徽标', JSON.stringify(b1.badges))
    chk(b2.cards === 1 && b2.badges[0] === null, 'D 待澄清列缺留痕 → 不显示（那列缺决策是正常的）', JSON.stringify(b2.badges))
    chk(b3.cards === 1 && b3.badges[0] === '缺留痕', 'D 已结项且缺留痕 → 显示徽标', JSON.stringify(b3.badges))
    chk(b4.cards === 1 && b4.badges[0] === null, 'D 留痕齐备 → 不显示徽标', JSON.stringify(b4.badges))
    chk(
      b5.cards === 1 && b5.badges[0] === null,
      'D 只欠「很久没动」（留痕一条不缺）→ 不显示徽标（停滞天数已经在说这件事）',
      JSON.stringify(b5.badges)
    )
    const badgeCls = await page.evaluate(() => {
      const el = document.querySelector('#stage-b1 .bd__gapbadge')
      return el ? el.className : null
    })
    chk(!!badgeCls && /\bcf-badge\b/.test(badgeCls) && !/is-accent/.test(badgeCls), 'D 徽标用现有 .cf-badge、不新增强调色', `cls=${badgeCls}`)

    await page.screenshot({ path: path.join(OUT, BREAK ? `break-${BREAK}.png` : 'detail.png'), fullPage: true })
  } catch (e) {
    fails.push(`运行中断：${(e && e.message) || e}`)
    console.log(`  FAIL 运行中断 :: ${(e && e.message) || e}`)
    if (pageErrors.length) console.log('  页面异常：\n    ' + pageErrors.join('\n    '))
    if (consoleErrors.length) console.log('  控制台错误：\n    ' + consoleErrors.join('\n    '))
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