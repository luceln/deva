/*
 * S2：看板留痕缺口在界面上的投放（卡 #35）。
 *
 * 判定本身在主进程 `main/services/board-record-gaps.ts`（`recordGaps`），与结项准入共用同一套
 * 字段判定。这份判据验的是**渲染层怎么用它**：
 *   1. 详情页标题下一行「这张卡缺：…」，只在有缺口时出现，父卡不出现；
 *   2. 卡面缺留痕徽标，**只在「实现中」和「已结项」两列**出现；
 *   3. **页签上不许有任何时间**（原 C 组「页签最后活动时间」已按用户要求撤销）；
 *   4. **「最近操作时间」贴着区块标题词**（`bd__blocknote`，E 组）——不独占一行，描述 / 子卡也有。
 *
 * ## 页签时间为什么被撤销（不是「换个显示方式」）
 *
 * S2 曾在页签上挂「决策 4 2天前」，用户 2026-12-08 明确否掉：「不应该显示在哪里」。
 * 原因是那条信息本来就只该给 AI 看——它走 `board_get` 回执（R3 投放点，S3 已实现）；
 * 界面上再挂一遍，读起来既像「4 2天前」那样的糊字，又给每张卡都刷一层同等强度的痕迹，
 * 正是要防的「自动痕迹变噪音」。所以**页签恢复成「页签名 + 计数」**，
 * C 组原来的三条断言（带 is-lag / 灰字 / 无数据不显示）与 `--break=c` 的改法一并移除，
 * PASS 数随之下降——**这是对的**，不是判据变弱。
 *
 * 换来的是一条守护断言（见 C1/C2）：将来有人「好心」把时间加回页签，判据要能红。
 *
 * ## 判据（真渲染 `BoardCardDetail` / `BoardColumnView` 的实际组件树）
 *   R1 前置：页面无未捕获异常、无 console.error（渲染崩了要当场说崩，不能干等超时）
 *   A  齐备的卡：**没有**缺口摘要；缺决策 / 全缺的卡各有一行，且文案里能读到对应短名
 *   B  父卡（有子卡）不显示摘要
 *   C  页签：整行文本只有「名字 + 计数」，不含任何时间；`.bd__tabt` / `.is-lag` 节点数为 0
 *   E  区块标题右边的「最近操作时间」：**绝对日期 `YYYY/M/D`**，措辞分三档（没落后只报日期 /
 *      落后 1–6 天补「已落后 N 天」/ 落后 ≥7 天**换句式**「已 7 天以上没动」+ 橙，精确天数进 title）、
 *      与标题词同一行（垂直中心差 ≤ 3px）且在其右边；
 *      子卡（子卡 `updatedAt` 最大值）有这条；**描述区没有**（产品已显式去掉，理由见 E5 注释）
 *      无论哪块都不许出现相对时间词
 *   D  卡面徽标：building 列缺留痕 → 有；clarify 列缺留痕 → **没有**；已结项缺留痕 → 有；齐备 → 没有
 *
 * ## 反向（`--break=a|b|c`，esbuild onLoad 改内存源码，不动磁盘）
 *   a. 撤掉两道父卡剔除（`gapsOf` 的 `parentId` 检查 + 详情页的 `kids.length > 0 ? [] :`）→ B 红
 *   b. `showsBadgeFor` 改成「无条件」→ D 红（clarify 列、只欠 stale 的卡都亮出徽标）
 *   c. 往 `BoardCardTabs` 里塞回一段时间渲染（`.bd__tabt` + 「2 天前」）→ C 红
 *   d. 把标题行改成竖排（CSS `flex-direction: column`）→ 时间掉到下一行，E4/E6 红
 *      （用户否掉的「独占一行」形态，用几何断言兜住；E5 守的是「描述区不许有时间」，不吃这条）
 *   e. 把 `blockNoteTier` 改成只有一个 `behind` 档（≥7 天塌回「已落后 N 天」同一句式，
 *      也就是「只有颜色、没有换句式」）→ E1 / E11 / E12 红
 *
 * 用法：node .deva/qa/check-board-gaps-ui.cjs [--break=a|b|c|d|e]
 * 截图：.deva/qa/dist/board-gaps/<detail|break-x>.png
 *       .deva/qa/dist/board-gaps-ui/tabs-no-time.png（页签那一行的改后形态）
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
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
/* esbuild 的 `onLoad` 传来的 `args.path` 是**平台风格**（Windows 上全反斜杠），
   而 `SHARED` / `DETAIL` / `TABS` 是 `path.join` 出来的混合风格（分隔符里混着 `/`）。
   直接 `args.path === SHARED` 在 Windows 上**永远为 false** → onLoad 静默不命中、产物还是原源码，
   反向就只剩「产物里找不到标记」这一句报错（本轮 `--break=e` 就是这么坏的）。
   统一 normalize 再比：盘符大小写用 `path.resolve` 抹平，分隔符用 `path.normalize` 抹平。 */
const samePath = (a, b) => path.resolve(a) === path.resolve(b)
const OUT = path.join(QA, 'dist', 'board-gaps')
/* 页签那一行的单独截图（改后形态）。用户明确要求存这里。 */
const TABS_OUT = path.join(QA, 'dist', 'board-gaps-ui')
const DETAIL = R('redesign/BoardCardDetail.tsx')
const TABS = R('redesign/BoardCardTabs.tsx')
const COLUMN = R('redesign/BoardColumnView.tsx')
/* 反向 d 改的是**样式**（CSS 进 index.html，不进 app.js），所以它的生效标记单独查。 */
const BREAK_D_MARK = 'qa-break-stack-headings'
/* 换行符与「永不存在的标记」用 `String.fromCharCode` 拼：这个文件里的前导转义串会被工具链吃掉一层，
   写 `join('
')` 拼出来是**真换行**，整份判据语法报错（本轮踩过）。 */
const NAIVE_NL = String.fromCharCode(10)
const NOTHING = String.fromCharCode(0) + 'none'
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
const BREAK_MARK = { token: { a: 'typeof _cards === "undefined" && false', b: '"___never___"', c: 'bd__tabt', e: 'QA_BREAK_STALE_TIER' } }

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

/* 一条决策 / 提交 / 验收 / 评论 / 里程碑的**完整合法形状**。
   ⚠️ 字段名必须与 `shared/board-protocol.ts` 一致，不能只填「算缺口够用」的那几个：
   这份判据现在会真的渲染决策 / 提交 / 验收页（内容区那行跟着页签走），
   缺字段时组件里 `scope.split(...)`、`message.split(...)` 直接抛，整页白屏——
   第一次就是这么崩的（`subject` 不是提交字段、`scope` 漏了就炸 `DecisionItem`）。 */
const decision = (at) => ({
  id: `d${at}`,
  conclusion: '采用方案 A：三列布局 → 单列堆叠',
  reason: '列宽在 1280 下不再挤压',
  scope: 'renderer/board',
  stage: 'scope',
  status: 'confirmed',
  decidedBy: 'user',
  decidedAt: at,
  createdAt: at
})
const commit = (at) => ({ sha: '3f2a91c0deadbeef00112233445566778899aabb', message: '修页签时间 / drop tab time', at })
const verification = (at) => ({ id: `v${at}`, title: '拖到实现中后列表不跳', category: 'positive', result: 'pass', createdAt: at })
const comment = (at) => ({ id: `c${at}`, authorId: 'general', authorName: 'Deva', createdAt: at, body: '结论已经确认。' })
const milestone = (at) => ({ id: `m${at}`, at, stage: 'build', title: '推进到实现中' })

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
  features: [{ id: 'fp_1', text: '三列布局在 1280 宽下不再挤压', status: 'done' }],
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
/* 页签时间：整卡刚动过，决策区 20 天前（→ stale）、其余刚过整点（→ fresh）。
   整卡 `updatedAt` 必须是 NOW，否则「落后多少天」里混进整卡自己的滞后，三张卡的档位没法并排比。

   ⚠️ **fresh 那一侧不能贴整天数写 `ago(1 * DAY)`**（本轮踩到）：`ago()` 是 `NOW - ms`，
   页面里算时刻时又晚了几十毫秒，于是「整卡 − 本区」变成 1 天零 40ms → 不是 fresh，
   而是 `behind`、n=1，句子里会冒出「已落后 1 天」，E2/E13 就红在一个与设计无关的取整上。
   所以 fresh 的夹具一律 `1 * DAY - HOUR`（差 23 小时，任何抖动都翻不过 24 小时这道线）。 */
const FRESH_AT = 1 * DAY - HOUR
const LAGGY = card('c-lag', 206, {
  updatedAt: NOW,
  decisions: [decision(ago(20 * DAY))],
  commits: [commit(ago(FRESH_AT))],
  verifications: [verification(ago(FRESH_AT))],
  comments: [comment(ago(FRESH_AT))]
})
/* 措辞三档（`blockNoteTier`）各一张卡。整卡 `updatedAt` 都是「刚刚」，落后量只由区块自己的时刻决定；
   天数**留 1 小时余量**（`D*n + H`）：正好压在整天数上会被向下取整掉到下一档，验错档还看不出来。
   - LAGGY：决策 20 天 → stale（换句式 + 橙）、提交 1 天 → fresh（整卡刚动，1 天 1 小时其实也算落后 0 天）
   - BEHIND_ONE：区块 1 天 1 小时前 → behind、n=1
   - BEHIND_N：区块 4 天 1 小时前 → behind、n=4 */
const BEHIND_ONE = card('c-one', 207, {
  updatedAt: NOW,
  decisions: [decision(ago(1 * DAY + HOUR))],
  commits: [],
  verifications: [],
  comments: []
})
const BEHIND_N = card('c-n', 208, {
  updatedAt: NOW,
  decisions: [decision(ago(4 * DAY + HOUR))],
  commits: [],
  verifications: [],
  comments: []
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
  features: [{ id: 'fp_2', text: '三列布局在 1280 宽下不再挤压', status: 'done' }],
  milestones: [milestone(ago(40 * DAY))],
  commits: [commit(ago(40 * DAY))],
  verifications: [verification(ago(40 * DAY))]
})
const BADGE_FULL = card('c-b4', 214, {
  decisions: [decision(ago(1 * DAY))],
  features: [{ id: 'fp_3', text: '三列布局在 1280 宽下不再挤压', status: 'done' }],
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
const BEHIND_ONE = ${JSON.stringify(BEHIND_ONE)}
const BEHIND_N = ${JSON.stringify(BEHIND_N)}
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

function Detail({ card, kids, tab, category }) {
  return (
    <BoardCardDetail
      card={card}
      kids={kids}
      tab={tab}
      /* 身份显式给：不传时产品按「有没有子卡」推断（isCategory），PARENT 有子卡就会被判成
         归类卡、整套换成归类骨架，页签里没有「子卡」——E6 拿到的永远是空节点。 */
      category={category}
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
        /* prop 契约变更时同步此处：a87f9f4 把 childrenOf 改名为 parentsOf（子卡 id → 所属归类卡），
           并新增必填 onDetach（⋯ 菜单「移出归类」）。少传任一项，整个 BoardColumnView 渲染即抛错。 */
        parentsOf={new Map()}
        onDetach={noop}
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
      {/* 父卡舞台也是需求卡（category={false}）：不传时会被判成归类卡，归类骨架里压根没有
          缺口摘要这一行，B 就成了「没有可显示的东西」而不是「有缺口但被剔除」——反向 a 也就
          注入不动它（原来 --break=a 一直静默全绿，原因在这里）。 */}
      <div id="stage-parent" style={{ width: 900 }}><Detail card={PARENT} kids={[KID]} tab="desc" category={false} /></div>
      <div id="stage-lag" style={{ width: 900 }}><Detail card={LAGGY} kids={[]} tab="desc" /></div>
      {/* 区块时间的两档措辞各一个舞台：
          - stage-lag-dec：决策 20 天前 → ≥7 天档（换句式 + 橙）
          - stage-fresh-com：提交 23 小时前 → 没落后档（只报日期，不带落后字样）
          两个都从 LAGGY 取，但取不同的页签；原来的 stage-lag-com（同一张卡也换到提交页）已删：
          它当时只是日志用，留着容易被下一个人当成 fresh 舞台再借一次（本轮就借错了）。
          ⚠️ 这个 ENTRY 是模板字符串，注释里不能写反引号（会提前截断，踩过两次）。 */}
      <div id="stage-lag-dec" style={{ width: 900 }}><Detail card={LAGGY} kids={[]} tab="decisions" /></div>
      <div id="stage-fresh-com" style={{ width: 900 }}><Detail card={LAGGY} kids={[]} tab="commits" /></div>
      {/* 另外两档措辞：落后 1 天 / 落后 4 天（≥7 天那档就是上面的 stage-lag-dec）。 */}
      <div id="stage-behind-1" style={{ width: 900 }}><Detail card={BEHIND_ONE} kids={[]} tab="decisions" /></div>
      <div id="stage-behind-n" style={{ width: 900 }}><Detail card={BEHIND_N} kids={[]} tab="decisions" /></div>
      {/* 一条记录都没有的块：ALL_MISSING 的评论页 → 「本区还没有记录」。 */}
      <div id="stage-none-com" style={{ width: 900 }}><Detail card={ALL_MISSING} kids={[]} tab="comments" /></div>
      {/* 描述 / 子卡两块的「最近操作时间」：
          - 子卡：取子卡 updatedAt 的最大值，插在「子卡」标题行里（E6 验）；
          - 描述：产品已显式去掉（BoardCardDetail.blockNoteFor 里 tab === desc 直接
            return null，理由：它取的就是 card.updatedAt，与标题行右上的「最近活动」同一时刻，
            同屏出现两遍）。所以 stage-desc 现在用来断言「该区块没有时间」，别再当成有时间的舞台。
          ⚠️ 这个 ENTRY 是模板字符串，注释里**不能写反引号**，会把字符串提前截断（踩过）。 */}
      <div id="stage-desc" style={{ width: 900 }}><Detail card={LAGGY} kids={[]} tab="desc" /></div>
      {/* 子卡区块的舞台必须是需求卡（category={false}）：归类卡把子卡铺在左栏、
          根本没有「子卡」页签，传 kids 也不会走 renderKids（E6 原来红在这里，不是产品没实现）。 */}
      <div id="stage-kids" style={{ width: 900 }}><Detail card={PARENT} kids={[KID]} tab="kids" category={false} /></div>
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
  if (BREAK === 'e') {
    /* 反向 e：**把 ≥7 天那一档塌回同一句式**——也就是「只有颜色、没有换句式」。
       用户定的核心设计是「第 6→7 天换句式」，塌掉之后 `blockNoteTier` 永不放回 'stale'，
       橙也就跟着没了，所以 E 组的三档里 stale 一条 + 橙一条必须红。
       这是**行为层**的反向（改返回档位），不是改文案：改文案只能验「句子对不对」，
       验不到「这一档到底走没走单独的分支」。

       ⚠️ 标记必须是**可执行代码**（`undefined && "..."` 这种），不能写成行内注释：
       esbuild 打包默认清掉注释，标记会被一并抹掉，自检就会报「注入没生效」——
       而实际上注入是成功的（本项目第二轮踩到，`--break=e` 一直坏在这里）。 */
    const start = src.indexOf('export function blockNoteTier')
    const end = src.indexOf(String.fromCharCode(10) + '}', start)
    if (start < 0 || end < 0) throw new Error('反向 e 找不到 blockNoteTier 函数体')
    const body =
      'export function blockNoteTier(at: number, whole: number): "fresh" | "behind" | "stale" {' +
      String.fromCharCode(10) +
      '  const QA_BREAK_STALE_TIER = true' +
      String.fromCharCode(10) +
      '  if (QA_BREAK_STALE_TIER && false) return "stale"' +
      String.fromCharCode(10) +
      '  void QA_BREAK_STALE_TIER' +
      String.fromCharCode(10) +
      '  if (whole - at < 86400000) return "fresh"' +
      String.fromCharCode(10) +
      '  return "behind"' +
      String.fromCharCode(10) +
      '}'
    return src.slice(0, start) + body + src.slice(end + 2)
  }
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
  return src
}

/**
 * 反向 c：**把页签时间塞回去**。
 *
 * 这不是「随机改坏一处」，而是模拟将来有人「好心」把时间加回页签——用户已明确否掉的形态。
 * 判据里必须有这条，否则撤掉的东西没人拦得住被加回来（撤除类改动的唯一回归价值就在此）。
 *
 * 改的是 JSX：在页签名后面插一个 `.bd__tabt` 的「2 天前」。锚点取「计数那段」的结尾，
 * 保证插在每个页签按钮**里面**——插到按钮外面的话页签文本不含它，判据抓不到（假绿）。
 */
const TABS_ANCHOR = '            {n > 0 && <span className="bd__tabn">{n}</span>}'

function patchTabs(src) {
  if (src.split(TABS_ANCHOR).length - 1 !== 1) throw new Error('反向 c 的锚点不唯一（页签计数行）')
  /* 必须**另起一行**插一个 JSX 元素，不能拼进同一个 `{cond && …}` 表达式：
     `{cond && <a/> <b/>}` 是两个相邻子节点，`&&` 的右操作数只能是一个表达式，语法就错了。
     换行符用 `charCodeAt` 拼，不在本文件里写转义串（写错过一次：转义被吞成真换行，整份判据语法报错）。 */
  const nl = src.includes(String.fromCharCode(13, 10)) ? String.fromCharCode(13, 10) : String.fromCharCode(10)
  return src.replace(TABS_ANCHOR, [TABS_ANCHOR, '            <span className="bd__tabt">2 天前</span>'].join(nl))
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
              if (!samePath(args.path, SHARED)) return null
              return { contents: patchShared(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' }
            })
          if (BREAK === 'a')
            /* 详情页侧还有一道「归类卡就跳过缺口」（`isCategoryCard ? [] : …`）。反向要模拟
               「没人剔父卡」，两道都得撤——只撤一道时父卡仍然不报（实测）。
               锚点必须**当场核对命中次数**：原来的锚点写的是 `kids.length > 0 ? [] : …`，
               产品改成按 `isCategoryCard` 判之后那串就不存在了，`replace` 一声不响地返回原串，
               于是 `--break=a` 变成「不注入也全绿」。 */
            b.onLoad({ filter: /BoardCardDetail\.tsx$/ }, (args) => {
              if (!samePath(args.path, DETAIL)) return null
              const anchor = 'isCategoryCard ? [] : gapsOf(card, kids, Date.now())'
              const srcDetail = fs.readFileSync(DETAIL, 'utf8')
              if (srcDetail.split(anchor).length - 1 !== 1) {
                throw new Error('反向 a 的详情页锚点不唯一或已改名：' + anchor)
              }
              return {
                contents: srcDetail.replace(anchor, 'gapsOf(card, kids, Date.now()) /* QA-BREAK */'),
                loader: 'tsx'
              }
            })
          if (BREAK === 'e')
            b.onLoad({ filter: /board-shared\.ts$/ }, (args) =>
              samePath(args.path, SHARED) ? { contents: patchShared(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' } : null
            )
          if (BREAK === 'b')
            b.onLoad({ filter: /board-shared\.ts$/ }, (args) =>
              samePath(args.path, SHARED) ? { contents: patchShared(fs.readFileSync(SHARED, 'utf8')), loader: 'ts' } : null
            )
          if (BREAK === 'c')
            b.onLoad({ filter: /BoardCardTabs\.tsx$/ }, (args) =>
              samePath(args.path, TABS) ? { contents: patchTabs(fs.readFileSync(TABS, 'utf8')), loader: 'tsx' } : null
            )
        }
      }
    ]
  })
  let css = CSS_FILES.map((p) => fs.readFileSync(p, "utf8")).join(NAIVE_NL)
  if (BREAK === "d") {
    /* 反向 d：**把标题行改成竖排**——时间就从「标题词右边」掉到下一行，正是用户否掉的
       「独占一行」形态。用 CSS 模拟而不是改 JSX：标题行散在 3 个子组件 + 详情页 4 处，
       逐个改既费事又容易漏；而「是不是同一行」本来就该由几何来回答。 */
    css += NAIVE_NL + "/* " + BREAK_D_MARK + " */" + NAIVE_NL
    css += ".bd__dsechd, .bd__dsechdtxt { flex-direction: column; align-items: flex-start; }" + NAIVE_NL
  }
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

/** 一个详情舞台：缺口摘要一行、每个页签的完整文本、页签上时间节点（`.bd__tabt`）的个数。 */
const DETAIL_PROBE = (sid) => {
  const host = document.getElementById(sid)
  if (!host) return { missing: true }
  const warn = host.querySelector('.bd__gapswarn')
  const tabs = [...host.querySelectorAll('.bd__tab')].map((b) => ({
    key: (b.id || '').replace('bd-tab-', ''),
    /* 整个按钮的可见文本：页签名 + 计数（时间若被加回来也会出现在这里，躲不掉）。 */
    text: (b.textContent || '').replace(/\s+/g, ' ').trim(),
    /* 计数字单独取：用来区分「数字是条数」还是「数字是时间」。 */
    n: (b.querySelector('.bd__tabn') || {}).textContent || ''
  }))
  return {
    gaps: warn ? (warn.textContent || '').trim() : null,
    hasWarn: !!host.querySelector('.bd__gapswarn'),
    tabs,
    /* 撤除类断言的核心指标：整页任何页签上都**不该**存在时间节点。 */
    timeNodes: host.querySelectorAll('.bd__tabt, .bd__tabt.is-lag').length
  }
}

/* 期望的绝对日期串：与产品 `board-shared.formatDaySlash` 同一规则（`YYYY/M/D`、不补零）。
   期望值**从注入给页面的同一批时间戳算**，所以不依赖跑判据那天是几号。 */
const dslash = (ts) => {
  const d = new Date(ts)
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}
/* 相对时间词：日期统一成绝对日期后，这几种词**一律不许出现在这行里**（用户 2026-12-08 拍板）。 */
const RELATIVE_WORDS = /刚刚|天前|小时前|分钟前/
/* 落后天数：与产品 `board-shared.blockBehindDays` **同一规则**（整卡 − 本区，按天向下取整，最小 1）。
   不能在断言里写死 4 / 20——`ago()` 是 `NOW - ms`，页面里算的时候已经过去了几十毫秒，
   正好压在整天数上的夹具会掉到下一档；现算才和界面同一个数。 */
const behindDays = (at, whole) => Math.max(1, Math.floor((whole - at) / DAY))
/* `blockNoteTier` 的同一规则，用来断言「这一档到底该不该换句式」。 */
const tierOf = (at, whole) => (whole - at < DAY ? 'fresh' : whole - at >= 7 * DAY ? 'stale' : 'behind')

/** 一个舞台的「最近操作时间」标签：文本、颜色档、以及**它跟标题词是不是同一行**。
 *
 * 判「同一行」不看 DOM 结构（可以塞进 h2、也可以塞进 div），只看**几何**：
 * 两者的**垂直中心差 ≤ 3px**、且标签在标题词**右边**。这样将来改结构也不会误判，
 * 而「独占一行」（用户否掉的那个形态）会立刻差出十几像素。 */
const NOTE_PROBE = (sid) => {
  const host = document.getElementById(sid)
  if (!host) return { missing: true }
  const el = host.querySelector('.bd__blocknote')
  if (!el) return { present: false }
  const cs = getComputedStyle(el)
  const r = el.getBoundingClientRect()
  /* 标题词的位置：取容器里标签**之前**的第一个非空文本节点，用 `Range` 量它的矩形。
     不能拿 `box.children[0]` 代替——描述 / 验收那种标题是「h2 里直接写文字」，
     第一个**元素**子节点就是标签自己，量出来 `headText=''`、`dy=null`，
     而 `null <= 3` 在 JS 里为真，断言会假绿（第一版就是这么过的）。 */
  const box = el.parentElement
  let hr = null
  let headText = ''
  if (box) {
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
    let n = null
    while ((n = walker.nextNode())) {
      if (el.contains(n)) continue
      const txt = (n.textContent || '').replace(/\s+/g, ' ').trim()
      if (!txt) continue
      const rg = document.createRange()
      rg.selectNodeContents(n)
      const rr = rg.getBoundingClientRect()
      if (rr.width <= 0) continue
      hr = rr
      headText = txt
      break
    }
  }
  const cy = r.top + r.height / 2
  const hcy = hr ? hr.top + hr.height / 2 : null
  return {
    present: true,
    text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
    /* 悬停文案：≥7 天那档把精确天数放在 title 里（句子里只留「7 天以上」）。 */
    title: el.getAttribute('title'),
    warn: /cf-setrow__note--warn/.test(el.className),
    color: cs.color,
    /* 与标题词的垂直中心差（同一行为 0~2px） */
    dy: hcy === null ? null : Math.round(Math.abs(cy - hcy)),
    /* 是否在标题词右边 */
    rightOfHead: hr ? r.left >= hr.right - 2 : null,
    /* 是否自己独占一行：父容器只有它、或它把父容器撑成两个行盒 */
    parentIsHeading: !!box && (box.classList.contains('bd__dsechd') || box.tagName === 'H2'),
    headText,
    /* 不在页签里（用户要的是「内容里面」） */
    insideTabs: !!el.closest('.bd__tabs'),
    ws: cs.whiteSpace,
    fontSize: cs.fontSize,
    fontWeight: cs.fontWeight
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
    const bundled =
      BREAK === "d"
        ? fs.readFileSync(path.join(dir, "index.html"), "utf8")
        : fs.readFileSync(path.join(dir, "app.js"), "utf8")
    const needle = BREAK === "d" ? BREAK_D_MARK : BREAK_MARK.token[BREAK] || NOTHING
    const ok = bundled.includes(needle)
    console.log(`
反向自检（--break=${BREAK}）→ 产物里能找到被改坏的标记：${ok}`)
    if (!ok) throw new Error(`反向 ${BREAK} 没有生效：产物里找不到标记，判据会假绿`)
    /* `--no-launch`：只验到「注入进产物」就停，不开浏览器。排查注入链路时用
       （正常跑判据**不要**带它，带它就不在验界面了）。 */
    if (process.argv.includes('--no-launch')) {
      /* 顺手把被改的那一段打出来：光有「标记在」还不够，得亲眼看到档位真的塌了。 */
      const at = bundled.indexOf('function blockNoteTier')
      if (BREAK === 'e' && at >= 0) console.log(`${NAIVE_NL}注入后的 blockNoteTier：${NAIVE_NL}${bundled.slice(at, at + 220)}`)
      console.log(`${NAIVE_NL}--no-launch：注入已确认进产物，到此停止（未启动浏览器、未验界面）`)
      return
    }
  }
  /* 默认无头（见 lib/qa-browser.cjs）：只断言 DOM / 几何，无头下结论一致。 */
  const browser = await launchQaBrowser(puppeteer, {
    label: 'check-board-gaps-ui',
    executablePath: chrome,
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

    /* ── C：页签上不许有任何时间（撤除类守护） ── */
    const lag = await page.evaluate(DETAIL_PROBE, 'stage-lag')
    /* 判「是不是时间」用**整行文本里出现时间词**，不用类名：把 `.bd__tabt` 换成别的类名偷偷加回来，
       这条照样红。中英都覆盖（判据只渲染中文，英文词留着防止有人照英文稿加）。 */
    const TIME_RE = /天前|天未动|小时前|分钟前|(days?|hours?|minutes?) ago/
    const dirty = (lag.tabs || []).filter((x) => TIME_RE.test(x.text))
    console.log(`
C 页签 → ${JSON.stringify(lag.tabs)} timeNodes=${lag.timeNodes}`)
    chk(
      (lag.tabs || []).length > 0 && dirty.length === 0,
      'C1 页签那一行不含任何时间文字（逐字检查全部页签）',
      dirty.length ? JSON.stringify(dirty) : `tabs=${(lag.tabs || []).length} 全部干净`
    )
    chk(lag.timeNodes === 0, 'C2 页签里找不到任何时间节点（.bd__tabt / .is-lag）', `timeNodes=${lag.timeNodes}`)
    const byKey = Object.fromEntries((lag.tabs || []).map((x) => [x.key, x]))
    chk(
      /* 页签名与计数之间没有分隔符（计数是紧邻的 `<span>`），期望值就是「决策1」这种连写；
         用的是 `.bd__tabn` 的真实文本，不是我在判据里拼出来的串。 */
      byKey.decisions?.text === '决策' + byKey.decisions?.n &&
        byKey.decisions?.n === '1' &&
        byKey.commits?.text === '提交' + byKey.commits?.n &&
        byKey.commits?.n === '1' &&
        byKey.verify?.text === '验收' + byKey.verify?.n &&
        byKey.verify?.n === '1' &&
        byKey.comments?.text === '评论' + byKey.comments?.n &&
        byKey.comments?.n === '1',
      'C3 页签回到「名字 + 计数」：决策 / 提交 / 验收 / 评论都是「名字 + 条数」',
      JSON.stringify({ decisions: byKey.decisions?.text, commits: byKey.commits?.text, verify: byKey.verify?.text, comments: byKey.comments?.text })
    )
    /* 页签文案**从产品词条取**，不写死：`4d5ff77` 把这一页从「描述」改名为「概览」
       （`cf.board.detailOverviewTab`），写死的字面量会跟着改名假红。
       取的是**产品源码**编出来的词条（`dist/messages.cjs`，`ensureMessages()` 每次现编），
       不是页面自己渲染的文本——后者拿自己比自己，怎么改都绿。 */
    const tabOverviewLabel = require(path.join(QA, 'dist', 'messages.cjs')).messages['zh-CN'].cf.board.detailOverviewTab
    chk(
      byKey.desc?.text === tabOverviewLabel && !/\d/.test(byKey.desc?.text || ''),
      `C4 没有计数的页签（${tabOverviewLabel}）只有名字，一个字都不多`,
      `desc=${JSON.stringify(byKey.desc?.text)} 期望=${JSON.stringify(tabOverviewLabel)}`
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

    /* ── E：「最近操作时间」贴着区块标题词（不独占一行） ── */
    const lagDec = await page.evaluate(NOTE_PROBE, 'stage-lag-dec')
    /* E2/E13 验「没落后」，用一个**真正 fresh** 的舞台（`stage-fresh-com`）。
       它曾借 LAGGY 的提交页，而那个提交是 `ago(1*DAY)`——页面里晚了 40ms 算，就成了 behind 档 n=1，
       E2/E13 红在「期望不符」上、看不出是夹具选错档。夹具与 E14 自检一起钉住，别再回头借别人的页。 */
    const freshCom = await page.evaluate(NOTE_PROBE, 'stage-fresh-com')
    const noneCom = await page.evaluate(NOTE_PROBE, 'stage-none-com')
    const desc = await page.evaluate(NOTE_PROBE, 'stage-desc')
    const kids = await page.evaluate(NOTE_PROBE, 'stage-kids')
    const behind1 = await page.evaluate(NOTE_PROBE, 'stage-behind-1')
    const behindN = await page.evaluate(NOTE_PROBE, 'stage-behind-n')
    console.log(`
E 决策=${JSON.stringify(lagDec)}`)
    console.log(`E 新鲜=${JSON.stringify(freshCom)} 空=${JSON.stringify(noneCom)}`)
    console.log(`E 描述=${JSON.stringify(desc)} 子卡=${JSON.stringify(kids)}`)
    console.log(`E 落后1天=${JSON.stringify(behind1)} 落后4天=${JSON.stringify(behindN)}`)
    /* 措辞分三档（`blockNoteTier`）：
       没落后只报日期；落后 1–6 天补「已落后 N 天」；**落后 ≥7 天换句式**「已 7 天以上没动」+ 橙，
       精确天数进 `title`。第 6→7 天换句式是关键：颜色只是第二重信号，不独自承担区分。 */
    const lagAt = LAGGY.decisions[0].createdAt
    const lagDays = behindDays(lagAt, LAGGY.updatedAt)
    const wantStale = `本区最近 ${dslash(lagAt)} 有更新，已 7 天以上没动`
    const wantFresh = `本区最近 ${dslash(LAGGY.commits[0].at)} 有更新`
    const oneAt = BEHIND_ONE.decisions[0].createdAt
    const wantBehind1 = `本区最近 ${dslash(oneAt)} 有更新，已落后 ${behindDays(oneAt, BEHIND_ONE.updatedAt)} 天`
    /* 夹具有没有被造在它想验的那一档里——先自检，避免「夹具错了、断言却绿」。 */
    console.log(
      `E 档位自检：LAGGY=${tierOf(lagAt, LAGGY.updatedAt)}(${lagDays}天) BEHIND_ONE=${tierOf(oneAt, BEHIND_ONE.updatedAt)} BEHIND_N=${tierOf(BEHIND_N.decisions[0].createdAt, BEHIND_N.updatedAt)}`
    )
    chk(
      lagDec.present === true && lagDec.text === wantStale && lagDec.warn === true,
      `E1 ≥7 天档：橙字 + 换句式「${wantStale}」`,
      `${JSON.stringify(lagDec.text)} 期望=${JSON.stringify(wantStale)} warn=${lagDec.warn} color=${lagDec.color}`
    )
    /* 先单独钉一句「E2/E13 取到的确实是 fresh 档那个舞台」，再验它的文案。
       顺序有讲究：夹具漂了要红在这一条（说的是「舞台不对」），而不是红在 E2 的期望不符上。 */
    chk(
      freshCom.present === true && !/落后/.test(freshCom.text || '') && !/没动/.test(freshCom.text || ''),
      'E2 前置：E2/E13 用的舞台处于没落后档（句子里没有落后 / 没动字样）',
      JSON.stringify(freshCom.text)
    )
    chk(
      freshCom.present === true && freshCom.text === wantFresh && freshCom.warn === false,
      `E2 没落后档：灰字只报日期「${wantFresh}」`,
      `${JSON.stringify(freshCom.text)} 期望=${JSON.stringify(wantFresh)} warn=${freshCom.warn}`
    )
    chk(
      behind1.present === true && behind1.text === wantBehind1 && behind1.warn === false,
      `E9 落后 1 天档：灰字「${wantBehind1}」`,
      `${JSON.stringify(behind1.text)} 期望=${JSON.stringify(wantBehind1)} warn=${behind1.warn}`
    )
    /* 2–6 天那档：句子里必须带精确天数（`已落后 4 天`），且**不许**出现 stale 的档位说法。 */
    const nAt = BEHIND_N.decisions[0].createdAt
    const nDays = behindDays(nAt, BEHIND_N.updatedAt)
    const wantBehindN = `本区最近 ${dslash(nAt)} 有更新，已落后 ${nDays} 天`
    chk(
      behindN.present === true && behindN.text === wantBehindN && behindN.warn === false,
      `E10 落后 2–6 天档：精确天数「${wantBehindN}」`,
      `${JSON.stringify(behindN.text)} 期望=${JSON.stringify(wantBehindN)} warn=${behindN.warn}`
    )
    /* **四个舞台都要自检**，包括 E2/E13 用的那个 fresh：上一轮只自检了 stale/one/n 三个，
       E2/E13 却在验 LAGGY 的提交页（其实是 behind 档），E14 照样绿、错误一路飘到 E2/E13 才炸。 */
    const freshAt = LAGGY.commits[0].at
    const freshTier = tierOf(freshAt, LAGGY.updatedAt)
    chk(
      tierOf(lagAt, LAGGY.updatedAt) === 'stale' &&
        tierOf(oneAt, BEHIND_ONE.updatedAt) === 'behind' &&
        tierOf(nAt, BEHIND_N.updatedAt) === 'behind' &&
        freshTier === 'fresh' &&
        nDays >= 2 &&
        nDays <= 6,
      'E14 夹具落在它想验的档里（≥7 天 / 没落后 / 落后 1 天 / 落后 2–6 天）',
      `stale=${tierOf(lagAt, LAGGY.updatedAt)} fresh=${freshTier}(${LAGGY.updatedAt - freshAt}ms) one=${tierOf(oneAt, BEHIND_ONE.updatedAt)} n=${tierOf(nAt, BEHIND_N.updatedAt)} nDays=${nDays}`
    )
    /* 换句式这条设计要单独钉住：stale 那句里**不许**出现「已落后」，behind 那句里**不许**出现「以上没动」。
       只断言完整句子相等也能拦，但句子一改就会同时红一片，看不出是哪条设计被破坏了。 */
    chk(
      !/已落后/.test(lagDec.text || '') && !/以上没动/.test(behindN.text || ''),
      'E11 第 6→7 天真的换了句式（stale 不说「已落后 N 天」、behind 不说「以上没动」）',
      `stale=${JSON.stringify(lagDec.text)} behind=${JSON.stringify(behindN.text)}`
    )
    /* ≥7 天那档的精确天数在 `title` 里（20 天）。 */
    chk(
      lagDec.present === true && lagDec.title === `已 ${lagDays} 天没动`,
      `E12 ≥7 天档的 title 悬停里给出精确天数「已 ${lagDays} 天没动」`,
      JSON.stringify(lagDec.title)
    )
    /* 统一绝对日期：五处小标签里一个相对时间词都不许有。
       不依赖具体哪一块，专拦「某处又退回相对时间」这种改一半 */
    const noteTexts = { 决策: lagDec.text, 提交: freshCom.text, 评论空: noneCom.text, 描述: desc.text, 子卡: kids.text }
    const relativeHit = Object.entries(noteTexts).filter(([, v]) => RELATIVE_WORDS.test(v || ''))
    chk(
      relativeHit.length === 0,
      'E8 全部小标签一律绝对日期（无 刚刚 / N 天前 / N 小时前 / N 分钟前）',
      relativeHit.length ? JSON.stringify(relativeHit) : JSON.stringify(noteTexts)
    )
    chk(
      noneCom.present === true && /本区还没有记录/.test(noneCom.text) && noneCom.warn === false,
      'E3 一条记录都没有的块 → 灰字「本区还没有记录」',
      JSON.stringify(noneCom.text)
    )
    /* 没落后那条不该出现任何「落后 / 没动」字样——那些词只属于落后档，
       混进来会让「看着正常」和「已经不对劲」读起来一样。 */
    chk(
      !/落后/.test(freshCom.text || '') && !/没动/.test(freshCom.text || ''),
      'E13 没落后那条不含「落后」「没动」字样',
      JSON.stringify(freshCom.text)
    )
    /* 位置：用户否掉的就是「独占一行」。判几何（垂直中心差），不判 DOM 结构。 */
    for (const [name, p] of [
      ['决策', lagDec],
      ['提交（新鲜）', freshCom],
      ['评论（空）', noneCom],
      ['落后1天', behind1],
      ['落后4天', behindN]
    ]) {
      chk(
        p.present === true && p.dy !== null && p.dy <= 3,
        `E4-${name} 时间与标题词**在同一行**（垂直中心差 ≤ 3px，不独占一行）`,
        `dy=${p.dy} head=${JSON.stringify(p.headText)}`
      )
      chk(
        p.present === true && p.rightOfHead === true && p.insideTabs === false,
        `E4-${name} 时间在标题词**右边**、且在内容区（不在页签里）`,
        `rightOfHead=${p.rightOfHead} insideTabs=${p.insideTabs} parentIsHeading=${p.parentIsHeading}`
      )
    }
    /* 描述区块：**不再期望它有「最近操作」**。
       产品 `BoardCardDetail.blockNoteFor` 里 `tab === 'desc'` 显式 `return null`（提交 d7590ae），
       理由写在源码注释里：它取的就是 `card.updatedAt`，与标题行右上的「最近活动」是同一时刻，
       同屏两遍是重复。旧断言按 2026-12-08 的形态写的「描述也挂时间」，产品改了之后就永远红。
       现在反过来守：这块**不许**再长出时间标签（哪天有人「好心」加回来，这条会红）。 */
    chk(
      desc.present === false,
      'E5 描述区**不再**挂「最近操作」（与标题行「最近活动」同一时刻，重复）',
      `present=${desc.present} text=${JSON.stringify(desc.text)}`
    )
    /* 子卡：仍在（`renderKids` 的标题行里），取子卡 updatedAt 的最大值。
       舞台必须传 `category={false}`——不传就被判成归类卡、没有「子卡」页签（见 ENTRY 里的注释）。 */
    chk(
      kids.present === true &&
        kids.dy !== null &&
        kids.dy <= 3 &&
        kids.text === `本区最近 ${dslash(KID.updatedAt)} 有更新`,
      'E6 子卡区也有最后操作时间且与「子卡」同一行',
      `text=${JSON.stringify(kids.text)} dy=${kids.dy} head=${JSON.stringify(kids.headText)}`
    )
    chk(
      /11px/.test(freshCom.fontSize || '') && /400/.test(String(freshCom.fontWeight)),
      'E7 时间是 11px / 400（比 12px 600 的区块标签退一档，不抢标题）',
      `${freshCom.fontSize} / ${freshCom.fontWeight}`
    )

    await page.screenshot({ path: path.join(OUT, BREAK ? `break-${BREAK}.png` : 'detail.png'), fullPage: true })
    /* 页签那一行的单独取证：用户要看「现在是什么样」时不用在整页截图里找。 */
    fs.mkdirSync(TABS_OUT, { recursive: true })
    const tabRow = await page.$('#stage-lag .bd__tabs')
    if (tabRow) {
      await tabRow.screenshot({ path: path.join(TABS_OUT, BREAK ? `tabs-break-${BREAK}.png` : 'tabs-no-time.png') })
    }
    /* 内容区顶部那行的取证：页签栏 + 紧接的那一行，一张图说清「时间搬到了内容区」。 */
    const tabsBox = await (await page.$('#stage-lag-dec .bd__tabs')).boundingBox()
    const noteBox = await (await page.$('#stage-lag-dec .bd__blocknote')).boundingBox()
    if (tabsBox && noteBox) {
      /* **必须用 `scrollIntoView` 之前的坐标**：页面很长，`page.screenshot({clip})` 的坐标系是
         **整页**（`captureBeyondViewport` 的那套），元素在视口外时 clip 会截到别处——
         我第一次就拿到了上一张舞台的内容。所以先滚到该元素，再量它的绝对位置。 */
      await page.evaluate(() => {
        document.getElementById('stage-lag-dec').scrollIntoView({ block: 'start' })
      })
      await new Promise((r) => setTimeout(r, 80))
      const abs = await page.evaluate(() => {
        const host = document.getElementById('stage-lag-dec')
        const tabs = host.querySelector('.bd__tabs')
        const note = host.querySelector('.bd__blocknote')
        const r1 = tabs.getBoundingClientRect()
        const r2 = note.getBoundingClientRect()
        /* `page.screenshot({clip})` 的坐标是**整页文档坐标**，`getBoundingClientRect()` 给的是
           **视口坐标**，滚过页面后两者差一个 `scrollY`——不补这一步会截到页面顶部那张舞台
           （我第一次就拿到了 stage-full 的「描述」页签，还以为舞台配错了）。 */
        return { x: r1.left, y: r1.top + window.scrollY, width: r1.width, height: r2.bottom + 6 - r1.top }
      })
      await page.screenshot({
        path: path.join(TABS_OUT, BREAK ? `content-note-break-${BREAK}.png` : 'content-note.png'),
        clip: { x: abs.x, y: abs.y, width: abs.width, height: Math.max(48, abs.height) }
      })
    }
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