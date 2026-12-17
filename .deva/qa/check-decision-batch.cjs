/*
 * 决策候选聚合卡（#28）的真渲染判据。
 *
 * 用户原话：「如果一堆决策需要我确认的话，我更希望给一个一键批量确认，你把哪些卡集中一起，
 * 我看完一键确认，不用点半天」；后来追加三件事：
 *   · 「感觉是一张卡比较好，不然针对不同看板聚合会让用户感觉决策有些混乱，不知道这是哪个看板的决策」
 *     → 聚合单位从「整个会话」收到「一张看板卡」；
 *   · 「这个批量卡片有问题…内容超出卡片了」（左右超出）→ 长文本换行 + `min-width: 0` + 12px 内边距；
 *   · 「现在18条内容，一张卡一直显示在底部的确有点影响我看了」→ 曾一律默认收起（`3297bb7`）；
 *   · 「决策批量确认的卡片应该默认展开，而不是收起」→ 改**按条数分档**：≤5 条展开、>5 条收起
 *     （一卡一组后每组通常只有几条，且这是确认入口，收起时一条结论都看不到）；
 *   · 「我取消全选不能点了，那岂不是我必须任何一条决策吗？不能全部否决」→ 全部否决。
 *
 * ## 判据
 *   1. 分组：3 张卡各 3-5 条 → 3 张聚合卡，卡头带各自卡号；组内只有 1 条的卡不聚合，
 *      由停靠区渲染成一张普通 `ReqDecisionCard`（`singleDecisionBlocks`），原位两处都藏掉
 *   2. **默认展开/收起分档**：≤5 条（mixed 的 5/4/3）一进来 12 行全渲染、底栏在；
 *      >5 条（stage-long 的 6 条）只有卡头；手动折叠后经一次重渲染仍收起；
 *      `group` 换成更少条目（6→3，同 key 不重挂载）**不自动展开**
 *   3. **溢出**：每张卡、每一行 `scrollWidth <= clientWidth`，760 / 900 / 1100 / 1400 四个宽度都过；
 *      卡的右边界不超过消息体右边界（真「超出卡片」的判据，不只是被 `overflow:hidden` 裁掉）。
 *      **带 `replaces` 的候选**（mixed 组第 2 行）另算三项：取代块右缘 < 卡右缘、取代块及其后代
 *      没有 `scrollWidth > clientWidth`、760 下 `doc.scrollWidth === clientWidth === 760`。
 *      为什么单列：`#34` 之前这份夹具里 `replaces` 命中数是 0，窄窗下取代块有没有横向溢出
 *      **没有任何判据覆盖**（真机实测不溢出，但只在一次临时探针里验过）。
 *   4. 确认作用于勾选项：取消勾选 1 条 → 只调 N-1 次，未勾那条仍在
 *   5. **全部否决不看勾选**：取消全选后「确认选中」禁用、「全部否决」仍可用；
 *      二次确认后全部移除、调用全是 `reject`
 *   6. 混用：一组否决、另一组确认，各自结果正确（不串组）
 *   7. 一条 stale → 显示后端那句话，其余成功、成功的移除
 *
 * ## 反向（`--break=a..e`）证明断言能红，用 esbuild onLoad / CSS 文本替换，不改磁盘文件
 *   A. `batchDecisionsOf` 退回「一个组装全部」→ 判据 1 红
 *   B. 默认不选（`picked[id] ?? false`）→ 判据 4 红
 *   C. 退回「一律默认收起」（`useState(false)`）→ 判据 2 红（短卡该展开却没展开）
 *   D. 全部否决改成只看勾选 → 判据 5 红
 *   E. CSS 退回 `flex: none` 且去掉 `min-width: 0` → 判据 3 红（证明溢出断言真的能抓到）
 *   F. 分组键退回 `seq + cardTitle` → 判据 7 红
 *   G. 全选挪回自占一行 → 底栏几何判据红
 *   H. 加 `useEffect` 让展开状态跟随条目数 → 判据 2d 红（6 条掉到 3 条时自己弹开）
 *   W. `.reqbatch__repinfoold` 退回「不换行 + 允许撑宽」→ 判据 3 的取代块溢出项红
 *      （证明新加的窄窗取代块断言真的能抓到，而不是一条永远绿的空断言）
 *   S. `floatingCardIds` 漏传 `singles` → 判据 1 的「单条也隐藏」红
 *      （证明「停靠区出现单条卡」与「原位隐藏」这两条是绑在一起的，漏一半会被判据抓住）
 *
 * 用法：node .deva/qa/check-decision-batch.cjs [--break=a|b|c|d|e|f|g|h|w]
 * 产物：.deva/qa/dist/decision-batch/{default-open,long-collapsed,expanded,rejected,width-*}.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const esbuild = require('esbuild')
const { launchQaBrowser } = require(path.join(__dirname, 'lib', 'qa-browser.cjs'))

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const R = (p) => path.join(REPO, 'apps/desktop/src/renderer/src', p)
const OUT = path.join(QA, 'dist', 'decision-batch')
const CARD = R('features/chat/DecisionBatchCard.tsx')
const BREAK_ARG = process.argv.find((a) => a === '--break' || a.startsWith('--break='))
const BREAK = BREAK_ARG === '--break' ? 'a' : (BREAK_ARG || '').split('=')[1] || ''

const CSS_FILES = [R('styles/tokens.css'), R('styles/app.css'), R('redesign/redesign.css'), R('features/chat/req-card.css')]

/* 一条 pending 的决策候选块：字段照 `shared/chat-protocol.ts` 的 DisplayBlock.reqdecision。
   `cardId` 可选：不传就是「老边车没有这个字段」的形态（分组退 `seq + cardTitle`）。
   `replaces` 可选：传了就是「这条候选打算取代一条已确认决策」——那张卡会多出取代块与三选项。 */
const dec = (id, seq, cardTitle, conclusion, stage, reason, cardId, replaces) => ({
  kind: 'reqdecision',
  id,
  seq,
  cardTitle,
  conclusion,
  stage,
  reason,
  ...(cardId ? { cardId } : {}),
  // 键在不在是语义（协议：缺省不许写 `undefined`），所以只在有值时展开这个键。
  ...(replaces ? { replaces } : {})
})

/* 标题照用户截图那种长度：#18 就是用户截图里那条。 */
const T18 = '合并判断卡 W4: 只在 worktree→dev 触发 + UI 修（按钮/顺序/只读兜底/回滚路径/失败提示）'
const T21 = '决策候选批量确认聚合卡（#28）: 一键勾选 + 逐条串行确认 + 失败逐条报 + 全部否决 + 默认收起'
const T7 = '看板列滚动条改成浮层（不挤压卡宽 / 双击复位 / 拖拽同步 / 窄面板自动换行）'

/* 三张卡：5 + 4 + 3 = 12 条，另加一张只有 1 条的卡（不该聚合）。 */
/*
 * `a2` 带 `replaces`：这份夹具同时是**窄窗（760）取代块**的夹具。
 * 为什么挂在 5 条那组：它正好是「≤5 条默认展开」的边界组，一进来就是展开态，
 * 取代块（在 `{open && …}` 里）才可量；而**加一个字段不改条数**，5/6 的分档断言不受影响。
 * 被取代那条的结论与理由都取长一点：窄窗下真正会撑破的是这两段的换行。
 */
const MIXED = [
  {
    role: 'assistant',
    blocks: [
      dec('a1', 18, T18, '允许换行，不做单行省略：用户要能看清是哪张卡', 'scope', '省略号会把关键区别吃掉', 'card-18'),
      dec('a2', 18, T18, '加 min-width: 0，flex 子项默认 min-width: auto 是溢出的经典成因', 'detail', '', 'card-18', {
        id: 'dc-18-old',
        /*
         * 故意写长（≈90 字）：窄窗下要真会撑破的是这两段。原先是 ~50 字，在 760 下仍能塞进一行，
         * 反向 W 证明「不换行会溢出」时量不出红——夹具文本太短，判据就成了空断言。
         */
        conclusion:
          '旧结论：滚动条改成 fixed 定位 + transform 偏移，不占卡宽，也不挤压长标题的换行；拖拽时两端同步滚动位置，双击复位到顶部，窄面板下滚动条自动换行而不是浮在卡上挡按钮',
        reason: '当初的理由是浮层滚动条在窄面板会挡住最后一列的编辑按钮，实测被遮住的是保存键'
      }),
      dec('a3', 18, T18, '左右内边距对齐卡头卡尾的 12px，不另搞一套数值', 'semantic', '用户说过对齐其他页面的卡片间距', 'card-18'),
      dec('a4', 18, T18, '短标题', 'scope', '短标题也要能过', 'card-18'),
      dec('a5', 18, T18, '失败态那条的结论退成弱色，原因单独一行', 'detail', '逐条报结果，不合并成一句', 'card-18'),
      dec('b1', 21, T21, '聚合单位从整个会话收到一张看板卡', 'scope', '不同看板混一起用户不知道是哪张卡的决策', 'card-21'),
      dec('b2', 21, T21, '组内 2 条及以上才聚合，1 条由停靠区单卡显示', 'detail', '一条没有批量的必要', 'card-21'),
      dec('b3', 21, T21, '组间按各组第一条出现顺序排', 'semantic', '按 seq 排会让往上翻对不上号', 'card-21'),
      dec('b4', 21, T21, '全部否决作用于所有条目、不看勾选', 'scope', '想整批否决不该被迫先勾一遍', 'card-21'),
      dec('c1', 7, T7, '滚动条做浮层，不挤压卡宽', 'semantic', '挤压卡宽会让正文换行变乱', 'card-7'),
      dec('c2', 7, T7, '双击复位到顶部', 'detail', '', 'card-7'),
      dec('c3', 7, T7, '拖拽时同步两端的滚动位置', 'scope', '不同步会看着像卡住了', 'card-7')
    ]
  },
  { role: 'assistant', blocks: [dec('s1', 33, '单条卡: 不该进聚合卡', '这条只有一条，原样单卡显示', 'scope', '一条没有批量的必要')] }
]
/* 只有一张卡 3 条：验「确认选中」与「全部否决」不串组时用（与 MIXED 分开渲染，互不干扰）。 */
const ONE_GROUP = [
  {
    role: 'assistant',
    blocks: [
      dec('g1', 5, T18, '第一条结论', 'scope', ''),
      dec('g2', 5, T18, '第二条结论', 'detail', '有理由'),
      dec('g3', 5, T18, '第三条结论', 'semantic', '')
    ]
  }
]
/* 两条 stale：一条失败、一条成功，验失败留存。 */
/* 三条**同卡**：中间那条后端回 stale。同 `cardId` 才是一组（标题快照不参与认卡）。 */
const STALE = [
  {
    role: 'assistant',
    blocks: [
      dec('k1', 7, T7, '第一条会成功', 'scope', '这条理由会随成功一起消失', 'card-7'),
      dec('k2', 7, T7, '第二条会 stale', 'detail', '这条失败的理由要留在行里', 'card-7'),
      dec('k3', 7, T7, '第三条会成功', 'semantic', '这条也会随成功消失', 'card-7')
    ]
  }
]
/*
 * 卡改名：同一张卡（同 `cardId` / 同 `seq`），两条决策的 `cardTitle` 分别是旧标题与新标题。
 *
 * 这是真会发生的场景：用户把卡标题从「待定」改成具体描述，改名之前提的决策带旧快照、
 * 之后提的带新快照。分组键若用 `seq + cardTitle`，同一条 `seq` 会**分裂成两张聚合卡**
 * ——同一张卡的决策被拆到两处，用户得各确认一次。
 */
const RENAMED = [
  {
    role: 'assistant',
    blocks: [
      dec('r1', 12, '待定', '改名前提的结论', 'scope', '旧标题快照', 'card-12'),
      dec('r2', 12, '看板卡详情页的子卡列表每行显示卡号', '改名后提的结论', 'detail', '新标题快照', 'card-12'),
      dec('r3', 12, '看板卡详情页的子卡列表每行显示卡号', '改名后又提一条', 'semantic', '', 'card-12')
    ]
  }
]
/* 老边车：没有 `cardId`，只能按 `seq + cardTitle` 认卡——同标题仍要归一组（不能因缺字段就散开）。 */
const LEGACY = [
  {
    role: 'assistant',
    blocks: [
      dec('o1', 9, T21, '老边车第一条', 'scope', ''),
      dec('o2', 9, T21, '老边车第二条', 'detail', '')
    ]
  }
]
/*
 * 6 条同卡：验「超过 5 条默认收起」这条档线。
 * 5 条那档由 MIXED 的 #18 覆盖（正好是边界值，必须展开）。
 */
const LONG = [
  {
    role: 'assistant',
    blocks: [
      dec('l1', 33, '长卡: 六条决策候选', '第一条结论', 'scope', '第一条理由', 'card-33'),
      dec('l2', 33, '长卡: 六条决策候选', '第二条结论', 'detail', '', 'card-33'),
      dec('l3', 33, '长卡: 六条决策候选', '第三条结论', 'semantic', '第三条理由', 'card-33'),
      dec('l4', 33, '长卡: 六条决策候选', '第四条结论', 'scope', '', 'card-33'),
      dec('l5', 33, '长卡: 六条决策候选', '第五条结论', 'detail', '第五条理由', 'card-33'),
      dec('l6', 33, '长卡: 六条决策候选', '第六条结论', 'semantic', '', 'card-33')
    ]
  }
]

const ENTRY = `
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import {
  DecisionBatchCard, DecisionBatchGate, batchDecisionsOf, floatingCardIds, singleDecisionBlocks, useDecisionHidden
} from ${JSON.stringify(CARD.split(path.sep).join('/'))}
import { ReqDecisionCard } from ${JSON.stringify(R('features/chat/RequirementCards.tsx').split(path.sep).join('/'))}

const MIXED = ${JSON.stringify(MIXED)}
const ONE_GROUP = ${JSON.stringify(ONE_GROUP)}
const STALE = ${JSON.stringify(STALE)}
const RENAMED = ${JSON.stringify(RENAMED)}
const LEGACY = ${JSON.stringify(LEGACY)}
const LONG = ${JSON.stringify(LONG)}
const mixed = batchDecisionsOf(MIXED)
const one = batchDecisionsOf(ONE_GROUP)
const stale = batchDecisionsOf(STALE)
const renamed = batchDecisionsOf(RENAMED)
const legacy = batchDecisionsOf(LEGACY)
const long = batchDecisionsOf(LONG)
const single = MIXED[1].blocks[0]
/* 单条那一条（\`s1\`，同一张卡只有 1 条）：现在由停靠区显示、原位同样要藏。
   口径与产品同源——直接用 \`singleDecisionBlocks\` 挑，不在夹具里重写一遍判断。 */
const singles = singleDecisionBlocks(MIXED)
/* 反向 S：漏传 singles（= 停靠区加了单条卡、却忘了把它们从原位藏掉）。 */
const floating = floatingCardIds(mixed, [], [], [], ${BREAK === 's' ? '[]' : 'singles'})

function HiddenProbe() {
  return <span className="probe-hidden">{useDecisionHidden('a1') ? 'hidden' : 'shown'}/{useDecisionHidden('s1') ? 'hidden' : 'shown'}</span>
}

/* 照产品结构套外壳：\`--cf-main\` 定义在 \`.cf-shell\` 上，不套外壳列宽会被撑满视口，
   量出来的「不溢出」是假的（实测：不套外壳时 900 宽下列宽 892，套上才是 780 居中列）。 */
function App() {
  /*
   * 长卡条目数可调：验「6 条掉到 3 条时不得自己弹开」。
   * 改的是 group.decisions（props 变了、key 没变）→ 组件**不重挂载**，useState 初值不会重算，
   * 正是产品里「用户确认掉几条」的情形。
   */
  const [longRows, setLongRows] = React.useState(6)
  React.useEffect(() => { window.__setLongRows = setLongRows }, [])
  const longGroup = long[0] ? { ...long[0], decisions: long[0].decisions.slice(0, longRows) } : null
  return (
    <div className="cf-shell">
      <div className="cf-msgs">
        <div className="cf-msgs__inner">
          <div className="cf-msg">
            <div className="cf-ava" />
            <div className="cf-msg__body">
              <p className="probe-groups">mixed={mixed.length} seqs={mixed.map((g) => g.seq).join(',')} ids={mixed.reduce((a, g) => a + g.decisions.length, 0)}</p>
              <p className="probe-renamed">renamed={renamed.length} rows={renamed.reduce((a, g) => a + g.decisions.length, 0)} titles={renamed.map((g) => g.cardTitle).join('|')}</p>
              <p className="probe-legacy">legacy={legacy.length} rows={legacy.reduce((a, g) => a + g.decisions.length, 0)}</p>
              <DecisionBatchGate ids={floating}>
                <HiddenProbe />
                <div id="stage-single">
                  <ReqDecisionCard block={single} />
                </div>
              </DecisionBatchGate>
            </div>
          </div>
            {/* 聚合卡的位置照产品：.cf-msgs__inner 的**直接子**（Conversation.tsx 消息流最末，
                在 .cf-msg 之外）。放进 .cf-msg__body 就带了 max-width: 80%，
                放进 .cf-msg 会落进它的 32px 网格列，两种都是假的量测宽度。 */}
            <div id="stage-mixed">
              {mixed.map((g) => <DecisionBatchCard key={g.seq + g.cardTitle} group={g} />)}
            </div>
            <div id="stage-long">
              {longGroup ? <DecisionBatchCard key="long" group={longGroup} /> : null}
            </div>
            <div id="stage-one">
              {one.map((g) => <DecisionBatchCard key={g.seq + g.cardTitle} group={g} />)}
            </div>
            <div id="stage-stale">
              {stale.map((g) => <DecisionBatchCard key={g.seq + g.cardTitle} group={g} />)}
            </div>
            <div id="stage-renamed">
              {renamed.map((g) => <DecisionBatchCard key={g.cardId ?? g.seq + g.cardTitle} group={g} />)}
            </div>
            <div id="stage-legacy">
              {legacy.map((g) => <DecisionBatchCard key={g.cardId ?? g.seq + g.cardTitle} group={g} />)}
            </div>
        </div>
      </div>
    </div>
  )
}
createRoot(document.getElementById('root')).render(<App />)
`

function patchCard(src) {
  if (BREAK === 'a') {
    /* 反向 A：所有决策挤进同一组（分组键恒为常量）——判据 1「3 张卡各一张聚合卡」必须红。 */
    const a = '  return b.cardId ? `id:${b.cardId}` : `${b.seq}\\u0000${b.cardTitle}`'
    if (src.split(a).length - 1 !== 1) throw new Error('分组键那一处不唯一，反向 A 有歧义')
    return src.replace(a, '  return "one"')
  }
  if (BREAK === 'b') {
    const a = 'picked[id] ?? true'
    if (src.split(a).length - 1 !== 1) throw new Error('默认全选那一处不唯一，反向 B 有歧义')
    return src.replace(a, 'picked[id] ?? false')
  }
  if (BREAK === 'c') {
    /* 反向 C：退回「一律默认收起」（`3297bb7` 的写法）——判据 2 必须红（短卡该展开却没展开）。 */
    const a = 'const [open, setOpen] = useState(decisions.length <= BATCH_OPEN_MAX)'
    if (src.split(a).length - 1 !== 1) throw new Error('收起初值那一处不唯一，反向 C 有歧义')
    return src.replace(a, 'const [open, setOpen] = useState(false)')
  }
  if (BREAK === 'h') {
    /*
     * 反向 H：加一个 effect 让展开状态**跟随条目数**——判据 2d（6 条掉到 3 条不自动展开）必须红。
     * 这是任务说明里点名要防的写法：用户没点过，状态不该在背后变。
     */
    const imp = "import { createContext, useContext, useState } from 'react'"
    if (src.split(imp).length - 1 !== 1) throw new Error('react import 那一处不唯一，反向 H 有歧义')
    src = src.replace(imp, "import { createContext, useContext, useEffect, useState } from 'react'")
    const a = '  const rows = decisions.filter((d) => !succeeded.has(d.id))'
    if (src.split(a).length - 1 !== 1) throw new Error('rows 定义那一处不唯一，反向 H 有歧义')
    return src.replace(a, a + '\n  useEffect(() => { setOpen(decisions.length <= BATCH_OPEN_MAX) }, [decisions.length])')
  }
  if (BREAK === 'd') {
    /* 反向 D：全部否决退回「只看勾选」——判据 5（取消全选后仍可否决全部）必须红。 */
    const a = '    await run(\'reject\', rows)'
    if (src.split(a).length - 1 !== 1) throw new Error('rejectAll 调用那一处不唯一，反向 D 有歧义')
    return src.replace(a, "    await run('reject', targets)")
  }
  if (BREAK === 'f') {
    /* 反向 F：分组键退回「只用 seq + cardTitle」——判据 7（卡改名仍归 1 组）必须红。 */
    const a = '  return b.cardId ? `id:${b.cardId}` : `${b.seq}\\u0000${b.cardTitle}`'
    if (src.split(a).length - 1 !== 1) throw new Error('分组键那一处不唯一，反向 F 有歧义')
    return src.replace(a, '  return `${b.seq}\\u0000${b.cardTitle}`')
  }
  if (BREAK === 'g') {
    /*
     * 反向 G：把「全选」从底栏挪回**自占一行**——判据「同一行 / 底栏只有一行高」必须红。
     *
     * 关键是插到 `.autotaskcard__cfoot` **之前**（不是底栏内部包一层 div）：
     * 包在底栏里它仍是底栏的一行 flex 子项，量出来还是同一水平线，反向不会红。
     * 那正是修之前的形态：`<div className="reqbatch__bar">` 独立一行，卡头与列表之间多一道空白。
     */
    const a = '            <button\n              className="btn btn--ghost btn--sm reqbatch__selectall"'
    if (src.split(a).length - 1 !== 1) throw new Error('底栏全选按钮那一处不唯一，反向 G 有歧义')
    const btnStart = src.indexOf(a)
    const btnEnd = src.indexOf('</button>', btnStart) + 9
    const btn = src.slice(btnStart, btnEnd)
    const withoutBtn = src.slice(0, btnStart) + src.slice(btnEnd)
    /* 先摘掉按钮，再把它整段插到底栏开头之前，包进 `.reqbatch__bar`。 */
    const footOpen = '          <div className="autotaskcard__cfoot">'
    if (withoutBtn.split(footOpen).length - 1 !== 1) throw new Error('底栏开头那一处不唯一，反向 G 有歧义')
    return withoutBtn.replace(
      footOpen,
      '          <div className="reqbatch__bar">\n' + btn.replace(' reqbatch__selectall', '') + '\n          </div>\n' + footOpen
    )
  }
  return src
}

/**
 * 反向 E：把「长标题换行」退回「单行不换行 + 不许收缩」，证明溢出断言能红。
 *
 * 为什么反的是卡头而不是行内：修完分组后行内不再重复卡标题（`.reqbatch__card` 已从 JSX 摘掉），
 * 行内只剩结论，而结论带 `overflow-wrap: anywhere`，即使 `flex: none` 也不会撑破
 * （实测：只回退 `.reqbatch__pick` 的 `flex: none`，卡与行的 scrollWidth 都还是等宽，判据不会红）。
 * 现在长文本唯一可能出现的地方是卡头，所以反这里。
 */
function patchCss(text, file) {
  if (BREAK === 'w') {
    /*
     * 反向 W：旧结论那段退回「不换行」——取代块被长文本撑宽，判据 3 的取代块断言必须红。
     * 这是这份夹具原先缺覆盖的那一档：窄窗（760）下带了 replaces 的块会不会横向溢出，
     * 之前 `replaces` 命中数是 0，量不到。
     *
     * 实测红的是「右缘越出卡右缘」（`repPastCard`，越出 279px），不是 `repOver`：
     * 块作为 flex 项被内容顶宽时，它先越出卡，而不是在内部产生滚动溢出。
     * 两条是互补的——`repOver` 管「块自己内部被撑爆」，`repPastCard` 管「块整体跑出卡」。
     */
    if (!/req-card\.css$/.test(file)) return text
    const before = text
    text = text.replace(/\.reqbatch__repinfoold \{[^}]*\}/, '.reqbatch__repinfoold { margin: 5px 0 0; font-size: 12px; color: var(--fg-muted); white-space: nowrap; text-decoration: line-through; }')
    if (text === before) throw new Error('反向 W 没改到 req-card.css 的 .reqbatch__repinfoold，规则形状变了')
    return text
  }
  if (BREAK !== 'e') return text
  if (!/req-card\.css$/.test(file)) return text
  const before = text
  text = text.replace(/\.reqbatch__owner \{[^}]*\}/, '.reqbatch__owner { font-weight: 600; white-space: nowrap; }')
  text = text.replace(/\.reqbatch__ownertitle \{[^}]*\}/, '.reqbatch__ownertitle { font-weight: 600; white-space: nowrap; }')
  if (text === before) throw new Error('反向 E 没改到 req-card.css，规则形状变了')
  return text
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
      '      return v || { ok: true, status: decision === "reject" ? "rejected" : "accepted" }',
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
        }
      }
    ]
  })
  const css = CSS_FILES.map((p) => `/* ==== ${path.basename(p)} ==== */\n` + patchCss(fs.readFileSync(p, 'utf8'), p)).join('\n')
  fs.writeFileSync(
    path.join(dir, 'index.html'),
    [
      '<!doctype html><html data-theme="light"><head><meta charset="utf-8">',
      `<style>${css}</style>`,
      '<script>window.__calls = []; window.__verdict = { k2: { ok: false, error: "stale", message: "卡 #8 已被删除，这条候选不在任何待确认卡上了" } }</script>',
      /* 展开/收起现在按条数分档，判据里不能再假设「一律收起」：
         需要展开时调 __ensureOpen，需要收起时调 __ensureClosed（幂等，已是目标态就不点）。 */
      `<script>
        window.__ensureOpen = (sel) => {
          const c = document.querySelector(sel)
          if (!c) return false
          const t = c.querySelector('.reqbatch__toggle')
          if (t && t.getAttribute('aria-expanded') === 'false') t.click()
          return true
        }
        window.__ensureClosed = (sel) => {
          const c = document.querySelector(sel)
          if (!c) return false
          const t = c.querySelector('.reqbatch__toggle')
          if (t && t.getAttribute('aria-expanded') === 'true') t.click()
          return true
        }
      </script>`,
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

/*
 * 溢出量测：卡与行两级 `scrollWidth <= clientWidth`，再加「卡右边界不越过容器内容右边界」。
 *
 * 容器基准取 `.cf-msgs__inner` 的内容右边界（`right - paddingRight`）。**不能取 `.cf-msg__body`**：
 * 产品里聚合卡渲染在 `.cf-msgs__inner` 的直接子位置（`Conversation.tsx` 消息流最末），
 * 而 `.cf-msg__body` 带 `max-width: 80%`——拿它当基准会算出恒定 44px 的假溢出
 * （真机实测：inner 780 宽 / padding 20 → 内容 740，卡正好 740，`scrollWidth === clientWidth`）。
 */
const MEASURE = () => {
  const cards = [...document.querySelectorAll('.reqbatch')]
  const rows = [...document.querySelectorAll('.reqbatch__row')]
  const inner = document.querySelector('.cf-msgs__inner')
  let limit = Infinity
  if (inner) {
    const s = getComputedStyle(inner)
    limit = inner.getBoundingClientRect().right - parseFloat(s.paddingRight)
  }
  /*
   * 取代块（`.reqbatch__repinfo`）单独量三项：
   *  - `repOver`：块自身**和块内每个后代**都不许 `scrollWidth > clientWidth`（内部被撑爆）；
   *  - `repPastCard`：块右缘越到卡右缘之外（真「超出卡片」，不是被哪层 `overflow` 裁掉）；
   *  - `repCount`：夹具里到底有没有取代块——为 0 时上面两项恒空、断言恒绿，那是假绿。
   */
  const reps = [...document.querySelectorAll('.reqbatch__repinfo')]
  const repOver = reps.flatMap((r, i) =>
    [r, ...r.querySelectorAll('*')]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => ({ i, c: String(el.className).slice(0, 30), by: el.scrollWidth - el.clientWidth }))
  )
  const repPastCard = reps
    .map((r, i) => {
      const card = r.closest('.reqbatch')
      if (!card) return { i, by: -Infinity, why: 'no-card' }
      return { i, by: Math.round(r.getBoundingClientRect().right - card.getBoundingClientRect().right) }
    })
    .filter((x) => x.by > 0)
  /* 取代块应有的三样东西（缺任何一样，量出来的「不溢出」都没意义）。 */
  const repShape = reps.map((r) => ({
    hd: !!r.querySelector('.reqbatch__repinfohd'),
    old: (r.querySelector('.reqbatch__repinfoold') || {}).textContent || '',
    why: !!r.querySelector('.reqbatch__repinfowhy'),
    picks: r.querySelectorAll('.reqbatch__repinfopick input[type=radio]').length,
    /* 旧结论那段的量测值：红的时候靠这三个数判断是「没换行」还是「根本没量到」。 */
    oldSw: (r.querySelector('.reqbatch__repinfoold') || {}).scrollWidth ?? null,
    oldCw: (r.querySelector('.reqbatch__repinfoold') || {}).clientWidth ?? null,
    ws: r.querySelector('.reqbatch__repinfoold') ? getComputedStyle(r.querySelector('.reqbatch__repinfoold')).whiteSpace : null
  }))
  return {
    cardOver: cards.map((c, i) => ({ i, by: c.scrollWidth - c.clientWidth })).filter((x) => x.by > 0),
    rowOver: rows.map((r, i) => ({ i, by: r.scrollWidth - r.clientWidth })).filter((x) => x.by > 0),
    cardPastBody: cards.map((c, i) => ({ i, by: Math.round(c.getBoundingClientRect().right - limit) })).filter((x) => x.by > 0),
    limit: Math.round(limit),
    docOver: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    docSw: document.documentElement.scrollWidth,
    docCw: document.documentElement.clientWidth,
    repCount: reps.length,
    repOver,
    repPastCard,
    repShape,
    cards: cards.length,
    rows: rows.length
  }
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true })
  const chrome = findChrome()
  if (!chrome) throw new Error('找不到本机 Chrome（可用 CHROME_PATH 指定）')
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  const dir = await build()
  /* 默认 headful 但窗口离屏（只挪坐标、不动布局度量），不再弹到桌面；要无头时置 QA_HEADLESS=1。 */
  const browser = await launchQaBrowser(puppeteer, { label: 'check-decision-batch', executablePath: chrome, headless: false, args: ['--no-sandbox', '--disable-gpu'] })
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
    await page.waitForSelector('#stage-mixed .reqbatch')

    const groups = await page.evaluate(() => document.querySelector('.probe-groups').textContent)
    const hidden = await page.evaluate(() => document.querySelector('.probe-hidden').textContent)

    if (BREAK) {
      /* 反向只跑一条最相关的断言，输出期望红。 */
      console.log(`\n--- 反向 ${BREAK.toUpperCase()}（期望红）---`)
      if (BREAK === 'a') {
        const n = await page.evaluate(() => document.querySelectorAll('#stage-mixed .reqbatch').length)
        chk(n !== 3, '判据 1 能红：退回一个组装全部后，聚合卡数不是 3', `cards=${n} ${groups}`)
      } else if (BREAK === 's') {
        /* 反向 S：`floatingCardIds` 漏掉单条决策的 id → 单条不再隐藏，会和停靠区各出现一份。 */
        chk(hidden !== 'hidden/hidden', '判据 1 能红：漏传单条 id 后，单条决策在原位没有隐藏', hidden)
      } else if (BREAK === 'b') {
        const ck = await page.evaluate(() => window.__ensureOpen('#stage-mixed .reqbatch'))
        await sleep(150)
        const checked = await page.evaluate(() => [...document.querySelectorAll('#stage-mixed .reqbatch__box')].map((i) => i.checked))
        chk(!checked.every(Boolean), '判据 4 能红：默认不选时不是全勾', JSON.stringify(checked) + String(ck))
      } else if (BREAK === 'c') {
        /* 反向 C：一律收起 → 5 条的短卡本该展开，卡里却一行都没有。 */
        const rows = await page.evaluate(() => document.querySelectorAll('#stage-mixed .reqbatch__row').length)
        chk(rows !== 12, '判据 2 能红：退回一律收起后短卡（5/4/3 条）不再展开', `rows=${rows}`)
      } else if (BREAK === 'h') {
        /* 反向 H：effect 跟随条目数 → 6 条掉到 3 条时自己弹开。 */
        await page.evaluate(() => window.__setLongRows(3))
        await sleep(300)
        const rows = await page.evaluate(() => document.querySelectorAll('#stage-long .reqbatch__row').length)
        chk(rows !== 0, '判据 2d 能红：展开状态跟随条目数后，长卡掉到 3 条就自己弹开了', `rows=${rows}`)
      } else if (BREAK === 'd') {
        await page.evaluate(() => window.__ensureOpen('#stage-one .reqbatch'))
        await sleep(150)
        await page.evaluate(() => {
          const c = document.querySelector('#stage-one .reqbatch')
          c.querySelectorAll('.reqbatch__box').forEach((b) => b.click())
        })
        await sleep(150)
        await page.evaluate(() => {
          const c = document.querySelector('#stage-one .reqbatch')
          ;[...c.querySelectorAll('.autotaskcard__cfoot .btn')].find((b) => /全部否决/.test(b.textContent))?.click()
        })
        await sleep(400)
        const calls = await page.evaluate(() => window.__calls)
        chk(calls.length !== 3, '判据 5 能红：退回「只看勾选」后取消全选就否决不到全部', JSON.stringify(calls.map((c) => c.id)))
      } else if (BREAK === 'e') {
        await page.evaluate(() =>
          ['stage-mixed', 'stage-long', 'stage-one', 'stage-stale', 'stage-renamed', 'stage-legacy'].forEach((id) =>
            [...document.querySelectorAll('#' + id + ' .reqbatch')].forEach(() => window.__ensureOpen('#' + id + ' .reqbatch'))
          )
        )
        await sleep(200)
        await page.setViewport({ width: 900, height: 1600, deviceScaleFactor: 2 })
        await sleep(250)
        /* 修前截图：同一份数据、同一宽度（900），与 expanded.png 对比。 */
        await page.screenshot({ path: path.join(OUT, 'before-900.png'), fullPage: false })
        const m = await page.evaluate(MEASURE)
        chk(m.rowOver.length > 0 || m.cardOver.length > 0, '判据 3 能红：CSS 退回修复前写法后行/卡真的溢出', JSON.stringify(m))
      } else if (BREAK === 'f') {
        /*
         * 反向 F：分组键退回 seq + cardTitle → 卡改名那组必须分裂。
         *
         * 分裂后的形态不是「2 张聚合卡」而是「1 张聚合卡 + 1 张单条决策卡」：
         * 旧标题只 1 条，**1 条不聚合**（口径见 `batchDecisionsOf`），那条改由停靠区单条卡显示。
         * 因此判据是「组内收不齐 3 条」（rows 从 3 掉到 2），不是「聚合卡数变了」。
         */
        const renamed = await page.evaluate(() => document.querySelector('.probe-renamed').textContent)
        const cards = await page.evaluate(() => document.querySelectorAll('#stage-renamed .reqbatch').length)
        chk(!/rows=3/.test(renamed), '判据 7 能红：退回 seq + cardTitle 后旧标题那条被分裂出去（组内收不齐 3 条）', `${renamed} cards=${cards}`)
      } else if (BREAK === 'w') {
        /*
         * 反向 W：取代块被长文本撑宽 → 「取代块右缘不越出卡右缘」+「块内后代不溢出」必须红。
         * 只量 760（任务点名的窄窗），其余宽度不必重跑。
         */
        await page.setViewport({ width: 760, height: 1600, deviceScaleFactor: 1 })
        await sleep(300)
        const m = await page.evaluate(MEASURE)
        chk(
          m.repOver.length > 0 || m.repPastCard.length > 0,
          '判据 3 能红：取代块退回不换行后，窄窗下真的溢出',
          JSON.stringify({ n: m.repCount, shape: m.repShape, over: m.repOver.slice(0, 3), past: m.repPastCard })
        )
      } else if (BREAK === 'g') {
        /*
         * 反向 G：全选挪回自占一行 → 判据「同一行 / 底栏只有一行高」必须红。
         * 只跑这两条几何断言就够，不必重跑全套。
         * **必须先展开**：底栏在 `{open && ...}` 里，收起态量不到（会得到 footH=null 的假红）。
         */
        await page.evaluate(() => {
          const t = document.querySelector('#stage-mixed .reqbatch .reqbatch__toggle')
          if (t && t.getAttribute('aria-expanded') === 'false') t.click()
        })
        await sleep(250)
        const geo = await page.evaluate(() => {
          const c = document.querySelector('#stage-mixed .reqbatch')
          if (!c) return null
          const foot = c.querySelector('.autotaskcard__cfoot')
          const head = c.querySelector('.autotaskcard__chead')
          const list = c.querySelector('.reqbatch__list')
          const btns = foot ? [...foot.querySelectorAll('.btn')] : []
          const tops = btns.map((b) => Math.round(b.getBoundingClientRect().top))
          return {
            footH: foot ? Math.round(foot.getBoundingClientRect().height) : null,
            tops,
            sameRow: new Set(tops).size === 1,
            btnCount: btns.length,
            gapHeadToList: head && list ? Math.round(list.getBoundingClientRect().top - head.getBoundingClientRect().bottom) : null,
            strayBar: !!c.querySelector('.reqbatch__bar')
          }
        })
        chk(geo && (geo.btnCount === 2 || !geo.sameRow), '判据「三按钮同一行」能红：全选被挪出底栏', JSON.stringify(geo))
        chk(geo && (geo.strayBar || geo.gapHeadToList > 0), '判据「卡头与列表间无空行」能红：多余那行把两者撑开', JSON.stringify({ strayBar: geo && geo.strayBar, gap: geo && geo.gapHeadToList }))
      }
    } else {
      console.log('\n--- 1. 分组：一张看板卡一张聚合卡 ---')
      chk(/mixed=3 /.test(groups), '3 张卡 → 3 个组', groups)
      chk(/seqs=18,21,7 /.test(groups), '组间按各组第一条出现的先后排（18,21,7，不按 seq 升序）', groups)
      const heads = await page.evaluate(() => [...document.querySelectorAll('#stage-mixed .reqbatch__owner')].map((e) => e.textContent.trim()))
      chk(heads.length === 3 && heads[0].startsWith('#18 ') && heads[1].startsWith('#21 ') && heads[2].startsWith('#7 '), '每张聚合卡卡头写明是哪个卡号', JSON.stringify(heads))
      chk(heads[0].includes('worktree→dev'), '卡头带完整卡标题（不省略）', heads[0])
      /* 单条那一条仍渲染成**普通卡**（不是聚合卡）：停靠区就是拿这张 `ReqDecisionCard` 显示它的。
         这条断言守的是「别为了统一位置，把 1 条也塞进批量卡」——那会凭空多出勾选框与全部否决。 */
      const singleCards = await page.evaluate(() => document.querySelectorAll('#stage-single .autotaskcard:not(.reqbatch)').length)
      chk(singleCards === 1, '组内只有 1 条的卡不聚合，仍渲染成普通决策卡', `single=${singleCards}`)
      /* 两处都藏：聚合卡那几条（a1）+ 单条（s1）。漏掉单条就会「停靠区一张 + 原位一张」。 */
      chk(hidden === 'hidden/hidden', '被聚合的、以及单条决策，原位置都隐藏（只在停靠区出现一次）', hidden)

      console.log('\n--- 2. 默认展开/收起按条数分档（≤5 展开、>5 收起）---')
      /* 2a 短卡默认展开：mixed 的 5/4/3 条一进来就该全部铺开。 */
      const shortRows = await page.evaluate(() => document.querySelectorAll('#stage-mixed .reqbatch__row').length)
      chk(shortRows === 12, '短卡（5/4/3 条）默认展开：12 行一进来就全渲染', `rows=${shortRows}`)
      const shortFoot = await page.evaluate(() => document.querySelectorAll('#stage-mixed .reqbatch .autotaskcard__cfoot').length)
      chk(shortFoot === 3, '短卡默认展开时底栏（确认/否决）也在，不用先点一下', `foot=${shortFoot}`)
      /* 2b 边界：正好 5 条必须展开（口径是 `<=`，不是 `<`）。 */
      const fiveCard = await page.evaluate(() => {
        const c = document.querySelector('#stage-mixed .reqbatch')
        return {
          rows: c.querySelectorAll('.reqbatch__row').length,
          open: c.classList.contains('is-open'),
          expanded: c.querySelector('.reqbatch__toggle').getAttribute('aria-expanded'),
          concl: c.querySelector('.reqbatch__concl') ? c.querySelector('.reqbatch__concl').textContent.trim() : '',
          reason: c.querySelector('.reqbatch__reason') ? c.querySelector('.reqbatch__reason').textContent.trim() : ''
        }
      })
      chk(fiveCard.rows === 5 && fiveCard.open && fiveCard.expanded === 'true', '边界：正好 5 条的那张默认展开', JSON.stringify(fiveCard))
      chk(/允许换行/.test(fiveCard.concl) && /省略号/.test(fiveCard.reason), '展开的短卡里结论与理由都直接可读（收起时一条都看不到）', JSON.stringify({ concl: fiveCard.concl.slice(0, 20), reason: fiveCard.reason.slice(0, 20) }))
      await page.screenshot({ path: path.join(OUT, 'default-open.png'), fullPage: true })
      /* 2c 长卡（6 条）默认收起：一行都不渲染，只剩卡头。 */
      const longCollapsed = await page.evaluate(() => {
        const c = document.querySelector('#stage-long .reqbatch')
        return c
          ? {
              rows: c.querySelectorAll('.reqbatch__row').length,
              foot: c.querySelectorAll('.autotaskcard__cfoot').length,
              open: c.classList.contains('is-open'),
              head: c.querySelector('.autotaskcard__chead').textContent.replace(/\s+/g, ' ').trim()
            }
          : null
      })
      chk(longCollapsed && longCollapsed.rows === 0 && longCollapsed.foot === 0 && !longCollapsed.open,
        '长卡（6 条）默认收起：一行都不渲染、没有底栏', JSON.stringify(longCollapsed))
      chk(longCollapsed && /6 条待确认/.test(longCollapsed.head), '收起的长卡卡头写明条数（用户据此决定要不要点开）', longCollapsed && longCollapsed.head)
      /* 滚动容器是 `.cf-msgs`（不是文档），`fullPage` 截不到视口外的卡，所以先把它滚进视口再截。 */
      await page.evaluate(() => document.querySelector('#stage-long').scrollIntoView({ block: 'center' }))
      await sleep(250)
      await page.screenshot({ path: path.join(OUT, 'long-collapsed.png') })
      await page.evaluate(() => {
        const el = document.querySelector('.cf-msgs')
        if (el) el.scrollTop = 0
      })
      await sleep(200)
      /* 2d 条目数变少不得自动展开：6 条掉到 3 条（同 key 不重挂载，只变 props），
         用户没点过，卡不该自己弹开——初值只在挂载时算一次。 */
      await page.evaluate(() => window.__setLongRows(3))
      await sleep(300)
      const shrunk = await page.evaluate(() => {
        const c = document.querySelector('#stage-long .reqbatch')
        return { rows: c.querySelectorAll('.reqbatch__row').length, open: c.classList.contains('is-open') }
      })
      chk(shrunk.rows === 0 && !shrunk.open, '条目从 6 掉到 3（未点过）不自动展开：仍是收起态', JSON.stringify(shrunk))
      /* 2e 用户手动点开长卡 → 以他的操作为准。 */
      await page.evaluate(() => document.querySelector('#stage-long .reqbatch__toggle').click())
      await sleep(200)
      const longOpened = await page.evaluate(() => document.querySelectorAll('#stage-long .reqbatch__row').length)
      chk(longOpened === 3, '手动点开后长卡铺开（用户操作优先于分档初值）', `rows=${longOpened}`)
      /* 2f 手动折叠短卡后，父级重渲染不得把它弹回来（展开状态是用户的选择，不是派生值）。
         触发重渲染用 __setLongRows(6)：App 的 state 变 → 整棵树重渲染，key 不变、组件不重挂载。 */
      await page.evaluate(() => document.querySelector('#stage-mixed .reqbatch__toggle').click())
      await sleep(200)
      const afterManualCollapse = await page.evaluate(() => document.querySelectorAll('#stage-mixed .reqbatch__row').length)
      await page.evaluate(() => window.__setLongRows(6))
      await sleep(300)
      const afterRerender = await page.evaluate(() => ({
        rows: document.querySelectorAll('#stage-mixed .reqbatch__row').length,
        open: document.querySelector('#stage-mixed .reqbatch').classList.contains('is-open'),
        longRows: document.querySelectorAll('#stage-long .reqbatch__row').length
      }))
      chk(afterManualCollapse === 7 && afterRerender.rows === 7 && !afterRerender.open,
        '手动折叠短卡后，父级重渲染仍保持收起（7 行 = 另两张 4+3）', JSON.stringify({ afterManualCollapse, ...afterRerender }))
      chk(afterRerender.longRows === 6, '同一批重渲染里，手动展开过的长卡跟着条目数铺到 6 行', `rows=${afterRerender.longRows}`)
      /* 恢复短卡第一张展开，供后面的确认/否决判据用。 */
      await page.evaluate(() => document.querySelector('#stage-mixed .reqbatch__toggle').click())
      await sleep(200)
      const restored = await page.evaluate(() => document.querySelectorAll('#stage-mixed .reqbatch__row').length)
      chk(restored === 12, '再点一次展开，12 行回来', `rows=${restored}`)
      const footButtons = await page.evaluate(() =>
        [...document.querySelectorAll('#stage-mixed .reqbatch')].map((c) => [...c.querySelectorAll('.autotaskcard__cfoot .btn')].map((b) => b.textContent.trim()))
      )
      /* 底栏现在三个按钮：全选在最左，然后「全部否决」「确认选中」靠右。
         全选按钮用 `.reqbatch__selectall` 认（它靠 `margin-right: auto` 顶开右侧两个），
         后两个按「去掉全选之后剩下的两个」认——不按下标取，以后再加按钮也不会错位。 */
      chk(
        footButtons.length === 3 &&
          footButtons.every((bs) => {
            const rest = bs.filter((t) => !/全选/.test(t))
            return /全选/.test(bs[0]) && rest.length === 2 && /全部否决/.test(rest[0]) && /确认选中/.test(rest[1])
          }),
        '底栏三个按钮：取消全选（最左）+ 全部否决 + 确认选中',
        JSON.stringify(footButtons)
      )
      /* 全选与另两个按钮**必须同一行**：它原来自占一行（`.reqbatch__bar`，26px 高、
         只装一个按钮），把卡头和候选列表之间切出一道空白（用户截图里能直接看出来）。
         判据量两件事：
           1. 三个按钮在同一水平线（tops 全相等）；
           2. 卡头与候选列表之间没有多出来的行——`list.top === head.bottom`。 */
      const footGeom = await page.evaluate(() => {
        const c = document.querySelector('#stage-mixed .reqbatch')
        const foot = c.querySelector('.autotaskcard__cfoot')
        const head = c.querySelector('.autotaskcard__chead')
        const list = c.querySelector('.reqbatch__list')
        const bar = c.querySelector('.reqbatch__bar')
        const btns = [...foot.querySelectorAll('.btn')]
        const tops = btns.map((b) => Math.round(b.getBoundingClientRect().top))
        return {
          footH: Math.round(foot.getBoundingClientRect().height),
          tops,
          sameRow: new Set(tops).size === 1,
          btnCount: btns.length,
          /* 多余那行存在时它会插在卡头与列表之间，把两者撑开 */
          gapHeadToList: head && list ? Math.round(list.getBoundingClientRect().top - head.getBoundingClientRect().bottom) : null,
          strayBar: !!bar
        }
      })
      chk(footGeom.sameRow && footGeom.btnCount === 3, '三个按钮都在底栏同一行（全选不再自占一行）', JSON.stringify(footGeom))
      chk(footGeom.strayBar === false && footGeom.gapHeadToList === 0, '卡头与候选列表之间没有多出来的空行', JSON.stringify({ strayBar: footGeom.strayBar, gap: footGeom.gapHeadToList }))
      await page.screenshot({ path: path.join(OUT, 'expanded.png'), fullPage: true })

      console.log('\n--- 3. 溢出：卡与行都不许超 ---')
      const repShape = await page.evaluate(MEASURE)
      chk(
        repShape.repCount === 1 &&
          repShape.repShape[0]?.hd &&
          /滚动条改成 fixed 定位/.test(repShape.repShape[0]?.old || '') &&
          repShape.repShape[0]?.picks === 2,
        '夹具里有一条带 `replaces` 的候选，取代块齐三样（头行 / 旧结论 / 两选 radio）',
        JSON.stringify({ n: repShape.repCount, ...(repShape.repShape[0] || {}) })
      )
      for (const w of [760, 900, 1100, 1400]) {
        await page.setViewport({ width: w, height: 1600, deviceScaleFactor: 1 })
        await sleep(250)
        const m = await page.evaluate(MEASURE)
        chk(m.cardOver.length === 0, `[${w}] 每张卡 scrollWidth <= clientWidth`, JSON.stringify(m.cardOver))
        chk(m.rowOver.length === 0, `[${w}] 每一行 scrollWidth <= clientWidth`, JSON.stringify(m.rowOver))
        chk(m.cardPastBody.length === 0, `[${w}] 卡的右边界不越过消息体（真溢出，不是被 overflow:hidden 裁掉）`, JSON.stringify(m.cardPastBody))
        chk(m.docOver <= 0, `[${w}] 文档没有横向滚动`, `over=${m.docOver}`)
        /* 取代块：右缘在卡内、块内后代都不许溢出（窄窗最容易撑破的就是旧结论与理由两段长文本）。 */
        chk(m.repCount === 1 && m.repPastCard.length === 0, `[${w}] 取代块右缘不越出卡右缘`, JSON.stringify({ n: m.repCount, past: m.repPastCard }))
        chk(m.repOver.length === 0, `[${w}] 取代块及其后代 scrollWidth <= clientWidth`, JSON.stringify(m.repOver))
        if (w === 760) chk(m.docSw === 760 && m.docCw === 760, '[760] 文档宽度正好等于视口（无横向溢出）', `${m.docSw}/${m.docCw}`)
        if (w === 900 || w === 760) await page.screenshot({ path: path.join(OUT, `width-${w}.png`), fullPage: false })
      }
      /* 行内左右内边距对齐卡头卡尾的 12px。 */
      await page.setViewport({ width: 1100, height: 1600, deviceScaleFactor: 1 })
      await sleep(200)
      const pads = await page.evaluate(() => {
        const card = document.querySelector('#stage-mixed .reqbatch')
        const head = card.querySelector('.autotaskcard__chead')
        const row = card.querySelector('.reqbatch__row')
        const foot = card.querySelector('.autotaskcard__cfoot')
        const px = (el) => {
          const s = getComputedStyle(el)
          return { l: s.paddingLeft, r: s.paddingRight }
        }
        return { head: px(head), row: px(row), foot: px(foot) }
      })
      chk(pads.row.l === '12px' && pads.row.r === '12px', '行的左右内边距 = 12px（与卡头卡尾同一套）', JSON.stringify(pads))
      chk(pads.head.l === '12px' && pads.foot.l === '12px', '卡头 / 卡尾左侧也是 12px（不是另搞一套）', JSON.stringify(pads))

      console.log('\n--- 4. 确认只作用于勾选项 ---')
      await page.evaluate(() => {
        const c = document.querySelector('#stage-mixed .reqbatch')
        c.querySelectorAll('.reqbatch__box')[1].click()
      })
      await sleep(150)
      const afterPick = await page.evaluate(() => {
        const c = document.querySelector('#stage-mixed .reqbatch')
        return { checked: [...c.querySelectorAll('.reqbatch__box')].map((i) => i.checked), btn: c.querySelector('.btn--primary').textContent.trim() }
      })
      chk(afterPick.checked.filter(Boolean).length === 4 && !afterPick.checked[1], '取消勾选第 2 行', JSON.stringify(afterPick.checked))
      chk(/\(4\)/.test(afterPick.btn), '按钮变「确认选中 (4)」', afterPick.btn)
      await page.evaluate(() => document.querySelector('#stage-mixed .reqbatch .btn--primary').click())
      await sleep(500)
      const callsA = await page.evaluate(() => window.__calls)
      chk(callsA.length === 4 && callsA.every((c) => c.decision === 'accept'), '只确认了 4 条，全是 accept', JSON.stringify(callsA.map((c) => `${c.id}:${c.decision}`)))
      chk(!callsA.some((c) => c.id === 'b1'), '没勾的那条（b1）没被动到', JSON.stringify(callsA.map((c) => c.id)))
      const leftRows = await page.evaluate(() => document.querySelectorAll('#stage-mixed .reqbatch')[0].querySelectorAll('.reqbatch__row').length)
      chk(leftRows === 1, '成功的移除，只剩没勾那 1 条', `rows=${leftRows}`)
      const otherGroup = await page.evaluate(() => {
        const cs = [...document.querySelectorAll('#stage-mixed .reqbatch')]
        return cs.slice(1).map((c) => c.querySelectorAll('.reqbatch__row').length)
      })
      chk(otherGroup.join(',') === '4,3', '别的组一行都没少（不串组）', JSON.stringify(otherGroup))

      console.log('\n--- 5. 全部否决：不看勾选 ---')
      await page.evaluate(() => window.__ensureOpen('#stage-one .reqbatch'))
      await sleep(150)
      await page.evaluate(() => {
        const c = document.querySelector('#stage-one .reqbatch')
        c.querySelectorAll('.reqbatch__box').forEach((b) => b.click())
      })
      await sleep(150)
      const afterClear = await page.evaluate(() => {
        const c = document.querySelector('#stage-one .reqbatch')
        /* 按类名取，不按下标：底栏最左多了一个「取消全选」，按下标取会全错一位。 */
        const confirm = c.querySelector('.autotaskcard__cfoot .btn--primary')
        const reject = [...c.querySelectorAll('.autotaskcard__cfoot .btn')].find((b) => /全部否决/.test(b.textContent))
        return {
          checked: [...c.querySelectorAll('.reqbatch__box')].map((i) => i.checked),
          confirmDisabled: confirm.disabled,
          rejectDisabled: reject.disabled,
          rejectText: reject.textContent.trim()
        }
      })
      chk(afterClear.checked.every((x) => !x), '取消全选后一条都没勾', JSON.stringify(afterClear.checked))
      chk(afterClear.confirmDisabled === true, '「确认选中」禁用（没有可确认的）', String(afterClear.confirmDisabled))
      chk(afterClear.rejectDisabled === false && /\(3\)/.test(afterClear.rejectText), '「全部否决」仍可用、且作用于全部 3 条', `${afterClear.rejectDisabled} ${afterClear.rejectText}`)
      const dialogs = await page.evaluate(() => window.__dialogCalls.length)
      await page.evaluate(() => {
        const c = document.querySelector('#stage-one .reqbatch')
        ;[...c.querySelectorAll('.autotaskcard__cfoot .btn')].find((b) => /全部否决/.test(b.textContent))?.click()
      })
      await sleep(400)
      const afterDialog = await page.evaluate(() => ({ dialogs: window.__dialogCalls.length, calls: window.__calls.filter((c) => ['g1', 'g2', 'g3'].includes(c.id)) }))
      chk(afterDialog.dialogs === dialogs + 1, '点「全部否决」先弹二次确认', `dialogs=${afterDialog.dialogs}`)
      chk(afterDialog.calls.length === 3 && afterDialog.calls.every((c) => c.decision === 'reject'), '确认后 3 条全部走 reject', JSON.stringify(afterDialog.calls.map((c) => `${c.id}:${c.decision}`)))
      const oneGone = await page.evaluate(() => document.querySelectorAll('#stage-one .reqbatch').length)
      chk(oneGone === 0, '全部否决后整张卡消失', `cards=${oneGone}`)
      await page.screenshot({ path: path.join(OUT, 'rejected.png'), fullPage: true })

      console.log('\n--- 6. 一条 stale ---')
      await page.evaluate(() => window.__ensureOpen('#stage-stale .reqbatch'))
      await sleep(150)
      const staleRows0 = await page.evaluate(() => document.querySelectorAll('#stage-stale .reqbatch__row').length)
      chk(staleRows0 === 3, 'stale 场景初始 3 行（同卡 #7 三条）', `rows=${staleRows0}`)
      await page.evaluate(() => document.querySelector('#stage-stale .reqbatch .btn--primary').click())
      await sleep(500)
      const stale1 = await page.evaluate(() => {
        const c = document.querySelector('#stage-stale .reqbatch')
        return {
          rows: c.querySelectorAll('.reqbatch__row').length,
          errs: [...c.querySelectorAll('.reqbatch__err')].map((e) => e.textContent.trim()),
          concls: [...c.querySelectorAll('.reqbatch__concl')].map((e) => e.textContent.trim()),
          failed: c.querySelectorAll('.reqbatch__row.is-failed').length
        }
      })
      chk(stale1.rows === 1, '成功的移除、失败的留存', `rows=${stale1.rows}`)
      chk(/已被删除/.test(stale1.errs[0] || ''), '失败那条显示后端给的原因', JSON.stringify(stale1.errs))
      chk(stale1.failed === 1 && /第二条会 stale/.test(stale1.concls[0] || ''), '留存的是失败那条、且带 is-failed', JSON.stringify({ failed: stale1.failed, concls: stale1.concls }))

      console.log('\n--- 7. 分组键：cardId 优先（卡改名不分裂）---')
      const renamed = await page.evaluate(() => document.querySelector('.probe-renamed').textContent)
      /*
       * 三条同 `cardId`、同 `seq`，`cardTitle` 一旧两新（模拟改名）。
       * 按 `cardId` 认卡 → 1 组 3 条；若退回 `seq + cardTitle` → 会分裂成 2 组
       * （旧标题 1 条不成组 + 新标题 2 条成组），界面上就是「1 张聚合卡 + 1 张原位置单卡」。
       */
      chk(/renamed=1 /.test(renamed), '同卡不同 cardTitle（卡改名）仍归 1 组', renamed)
      chk(/rows=3/.test(renamed), '这一组收齐 3 条', renamed)
      const renamedCards = await page.evaluate(() => document.querySelectorAll('#stage-renamed .reqbatch').length)
      chk(renamedCards === 1, '渲染成 1 张聚合卡（不是 2 张）', `cards=${renamedCards}`)
      const renamedHead = await page.evaluate(() => document.querySelector('#stage-renamed .reqbatch__owner')?.textContent.replace(/\s+/g, ' ').trim() ?? '')
      chk(/^#12 /.test(renamedHead), '卡头仍是 #12', renamedHead)
      /*
       * 卡头标题取组内**最后一条**的快照：同一张卡的决策按消息流顺序排，最后那条最接近现在的卡名。
       * 取第一条的话，改名之后卡头会一直停在旧标题（「待定」），用户明明已经把卡改成具体描述了。
       */
      chk(renamedHead.includes('子卡列表每行显示卡号') && !renamedHead.includes('待定'), '卡头显示最新标题（不是改名前的旧快照）', renamedHead)

      console.log('\n--- 8. 老边车（没有 cardId）退回 seq + cardTitle ---')
      const legacy = await page.evaluate(() => document.querySelector('.probe-legacy').textContent)
      chk(/legacy=1 /.test(legacy) && /rows=2/.test(legacy), '老边车缺 cardId 时同标题仍归 1 组 2 条', legacy)
      const legacyCards = await page.evaluate(() => document.querySelectorAll('#stage-legacy .reqbatch').length)
      chk(legacyCards === 1, '老边车也渲染成 1 张聚合卡', `cards=${legacyCards}`)
    }

    console.log(`\n结论${BREAK ? '[反向验证（期望红）]' : '[正常]'}：${fails.length ? 'FAIL' : 'PASS'} —— ${pass} PASS, ${fails.length} FAIL`)
    if (!BREAK) console.log('截图：' + ['default-open.png', 'long-collapsed.png', 'expanded.png', 'rejected.png', 'width-760.png', 'width-900.png'].map((f) => path.join(OUT, f)).join('\n      '))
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
