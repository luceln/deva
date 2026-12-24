/**
 * 看板各屏共用的常量与纯函数（PC 渲染层与手机端共用）。
 *
 * 为什么单独一份：详情、结项、设置、手机端几个屏都要用到段标题、列名映射、缺段判定。
 * 放在各自文件里就会出现「详情认三段、结项认四段」这种漂移，所以只留一份。
 *
 * 纯逻辑，不 import 任何 React / 产品组件 / DOM / electron，便于单独看清单条规则。
 * 从 `renderer/src/redesign/board-shared.ts` 抽出来（原文件转导出，调用点不变）；
 * 依赖 `board-record-gaps` 时走 `shared/board-record-gaps.ts`（纯函数），不碰 main。
 */
import type { BoardCard, BoardColumn, BoardDecision, BoardFeaturePoint } from './board-protocol'
import { BOARD_COLUMN_ORDER, effectiveCardType } from './board-protocol'
import {
  recordGaps,
  STALE_DAYS,
  blockLastAt as blockLastAtOf,
  cardLastAt as cardLastAtOf,
  type BlockName,
  type RecordGap
} from './board-record-gaps'
import { isOpenChild } from './board-gates'
/* ══════════════════════ 列：工作流链 vs 展示序 ══════════════════════
 *
 * ## 为什么「已取消」只加在渲染层，不加进 shared 的 `BoardColumn`
 *
 * 用户在 2026 预览阶段只要「前端 + mock 能看到效果」，`main/` 明确禁止改。而
 * `main/services/tools.ts:1645` 有一处穷尽映射 `COLUMN_LABEL: Record<BoardColumn, string>`——
 * 往 `shared/board-protocol.ts` 的 `BoardColumn` 里加 `'cancel'` 会让它缺一个 key、**main 编译报错**。
 * 所以本阶段把 `cancel` 只当作**渲染层本地列**：`RendererColumn = BoardColumn | 'cancel'`。
 *
 * ## 工作流链与展示序必须拆开（这是加列最容易踩的坑）
 *
 * `BOARD_COLUMN_ORDER`（shared）是**线性工作流**：clarify→clarified→planned→building。
 * `cancel` 不是「building 的下一列」，它是**旁路终点**——任何列都可能被判「不做」。
 * 若直接把 cancel 拼到 shared 数组末尾并沿用旧的「下一列 = 数组下一个」：
 *  - `nextColumnOf('building')` 会返回 `'cancel'` → 实现中的卡长出「推进到已取消」按钮；
 *  - `isLastColumn('building')` 变 false → 结项入口从「实现中」跑到「已取消」列。
 * 所以下面所有「推进 / 末列」判断只走 `BOARD_COLUMN_ORDER`（不含 cancel），
 * `cancel` 单独用 `isCancelColumn` 判。将来若 cancel 正式进协议，把 `RENDERER_COLUMN_ORDER`
 * 换成 shared 的数组即可，本文件的函数不用改逻辑。
 */

/** 渲染层列 = 协议四列 + 预览期的 `cancel`（见上方注释：cancel 暂不进 shared）。 */
export type RendererColumn = BoardColumn | 'cancel'

/** 看板面板的板视图：需求 / Bug / 全部（与协议 `BoardSettings.defaultKind` 同口径）。 */
export type { BoardViewKind } from './board-protocol'

/** 界面渲染的列序（左→右）。`cancel` 排在最后作为终点列。 */
export const RENDERER_COLUMN_ORDER: readonly RendererColumn[] = [
  ...BOARD_COLUMN_ORDER,
  'cancel'
] as const

/** 是否「已取消」列（旁路终点，不参与推进链）。 */
export function isCancelColumn(col: RendererColumn): boolean {
  return col === 'cancel'
}

/**
 * 列名 → 词条键。键集合覆盖渲染层全部列（含 cancel）。
 *
 * 键名统一为 `cf.board.col_<列 id>`（snake）：`features/chat` 里按 `cf.board.col_${col}` 动态取键
 * （ReqAdvanceCard / ReqMoveNotice），`features/` 不能 import 本目录（依赖方向单向），
 * 键名沿用模板拼出来的那一套才只有一份真源。A4 前另有一份 camelCase 的 `colClarify`… 与
 * `RequirementBar.tsx` 的 `COL_KEY`，已删。
 */
export const COLUMN_LABEL_KEY: Record<RendererColumn, string> = {
  clarify: 'cf.board.col_clarify',
  clarified: 'cf.board.col_clarified',
  planned: 'cf.board.col_planned',
  building: 'cf.board.col_building',
  cancel: 'cf.board.col_cancel'
}

/**
 * 下一列。末列 / 已取消列返回 `null`——没有「往下走」这回事，调用方据此决定要不要画推进入口。
 *
 * 列序直接从 `BOARD_COLUMN_ORDER` 取，不在这里重抄一遍：
 * 抄一份的话，将来协议加/删列时这里会悄悄错位（推进到错的列），而且不报错。
 * **`cancel` 不在这个链里**（见上方「工作流链 vs 展示序」）：building 的下一列是 null，不是 cancel。
 */
export function nextColumnOf(col: RendererColumn): RendererColumn | null {
  const i = BOARD_COLUMN_ORDER.indexOf(col as BoardColumn)
  return i >= 0 && i < BOARD_COLUMN_ORDER.length - 1 ? BOARD_COLUMN_ORDER[i + 1] : null
}

/** 末列（实现中）：只有这一列的卡能结项。`cancel` 不算末列（它另有「重新打开」出口）。
 *  不写死 `'building'`：走「工作流链末列」判，将来链变了这里不用跟着改（同原注释口径）。 */
export function isLastColumn(col: RendererColumn): boolean {
  return !isCancelColumn(col) && nextColumnOf(col) === null
}

/* ══════════════════════ 层级：归类 / 需求（Deva-36） ══════════════════════ */

/**
 * 这张卡是不是**归类**（原「归类」）。
 *
 * 判据与主进程共用 `shared/board-protocol.ts` 的 `effectiveCardType`：显式 `cardType`
 * 优先；老数据缺失时按「有没有工作项」推断（有工作项按归类，否则工作项）。调用方传
 * `hasChildren(card, allCards)` 的结果，避免两边各写一套在旧数据上打架。
 *
 * 为什么不只看工作项数（Deva-36 第十四批，见
 * `notes/implemented/2026-12-11-board-category-separation.md`）：派生式身份会**漂移** ——
 * 同一张卡今天没工作项就进列当普通卡，明天挂了工作项就出列变左栏的归类；把最后一张工作项移走，
 * 它当场从左栏消失、带着旧 `column` 跳回列里（用户看到的「普通卡跟归类混杂在一起」）。
 * 8 个主流工具里 0 个用「有无工作项」决定对象身份，容器一律不进工作项列表。
 */
export function isCategory(card: BoardCard, withKids: boolean): boolean {
  return effectiveCardType(card, withKids) === 'category'
}

/**
 * 这张卡**下面有没有工作项** —— 只回答「有没有」，**不再是身份判据**（那是 `isCategory`）。
 *
 * 展示用：归类的 `N/M` 进度、左栏「解散归类」、mock 删卡前的「先摘出工作项」校验。
 * 归类即使工作项被全部移走也还是归类（`cardType` 没变），只是这张卡下面空了。
 *
 * 入参是最小形状 `{ id }[]`：mock（`dev-mock/bridge.ts`）手里的卡是
 * `Record<string, unknown>`，套不进 `BoardCard[]`，但它需要与界面同一条判据 ——
 * 界面按 A 算、mock 按 B 算，就会出现「mock 允许拖、界面不显示那张卡」这类对不上的现象。
 */
export function hasChildren(
  card: { id?: unknown },
  allCards: readonly { id?: unknown; parentId?: unknown }[]
): boolean {
  return allCards.some((c) => c.parentId === card.id)
}

/**
 * 工作项状态的四个值。**与协议 `BoardCard.childState` 同形**（`shared/board-protocol.ts:863`）。
 *
 * 为什么在渲染层单列一个名字：这个值有四个界面消费方（卡面归属行、归类详情页的行内动作、
 * 归类的 `N/M` 进度、详情页的完成计数），各写 `'pending' | 'doing' | 'done' | 'dropped'`
 * 迟早有一处漏加。留在这里让它们共用一个类型。
 */
export type BoardKidState = 'pending' | 'doing' | 'done' | 'dropped'

/**
 * 归类的进度：**已交付与已取消分开数**，不把 `dropped` 算成「已完成」。
 *
 * 为什么要分开（#42）：旧口径把 `done` 与 `dropped` 合成一个 `settled`，「十项做完六项、
 * 放弃四项」显示 `10/10`——作为「全部处理完了」没错，作为「交付了多少」会把进度条画满。
 * 取消是终态但不是交付，所以 `dropped` 单独成数，进度条只按 `delivered` 算。
 *
 * 口径与 `BoardCardChildren.isChildSettled` 同源：搁置中的工作项**两边都不算**（它可能解冻后继续做，
 * 算进任一边都会让「4/4 做完，可以结项」提前出现）。这里不 import 它，是为了让本文件不依赖组件文件
 * （依赖方向：组件 → shared）。
 *
 * @returns `delivered` 已交付 / `dropped` 已取消 / `total` 工作项总数。`total` 为 0 时调用方不该显示进度。
 */
export function categoryProgress(kids: BoardCard[]): { delivered: number; dropped: number; total: number } {
  let delivered = 0
  let dropped = 0
  for (const k of kids) {
    if (k.shelvedAt) continue
    const s = k.childState ?? 'pending'
    if (s === 'done') delivered++
    else if (s === 'dropped') dropped++
  }
  return { delivered, dropped, total: kids.length }
}

/**
 * 归类（需求容器）的派生状态（#150）。**不落盘**：同一份 `kids` 每次算出来都一样，存进卡里只会漂。
 *
 * - `total` 工作项总数（含搁置）；`delivered` / `dropped` 与 `categoryProgress` 同口径（搁置两边都不算）；
 * - `shelved` 搁置中（`shelvedAt` 有值）的数量，`open` 未结算且未搁置的数量（`pending` + `doing`）；
 * - `stage`：
 *   - `empty` 一个工作项都没有（未结项）；结项的空归类是 `closed`；
 *   - `done` 全部结算完（只剩 done / dropped / 搁置，搁置中的活不算）——**优先于 `closed`**：已结项的归类仍要看出下面是否留着未结算的工作项；
 *   - `closed` 归类本身已结项（`opts.closed`）且还有没结算的工作项；
 *   - `in-progress` 有 `doing`，或有 `done`/`dropped`（已动过），或调用方给了 `opts.active`（归类本身有活动）；
 *   - `backlog` 其余：全 `pending` 且没有活动。
 * - `childStates` 四态各几个（搁置中的按它记着的原状态计，与 `isChildSettled` 的「保留原状态」一致）。
 */
export interface CategoryStatus {
  total: number
  delivered: number
  dropped: number
  shelved: number
  open: number
  stage: 'empty' | 'backlog' | 'in-progress' | 'done' | 'closed'
  childStates: { pending: number; doing: number; done: number; dropped: number }
}

export function categoryStatus(
  kids: ReadonlyArray<Pick<BoardCard, 'childState' | 'shelvedAt'>> | undefined,
  opts?: { closed?: boolean; active?: boolean }
): CategoryStatus {
  const list = kids ?? []
  const p = categoryProgress(list as BoardCard[])
  const childStates = { pending: 0, doing: 0, done: 0, dropped: 0 }
  let shelved = 0
  let open = 0
  let started = false
  for (const k of list) {
    const s = k.childState ?? 'pending'
    if (s in childStates) childStates[s as keyof typeof childStates]++
    if (k.shelvedAt) {
      shelved++
      continue
    }
    if (isOpenChild(k)) open++
    if (s !== 'pending') started = true
  }
  let stage: CategoryStatus['stage']
  /* 「全结算」按任务视角算：只剩 done / dropped / 搁置（搁置中的活两边都不算，`categoryProgress` 同口径）。
     `open` 是「未结算且未搁置」（含 doing），故 `open === 0` 即全结算。
     全结算先于 `closed`：已结项的归类仍要看出它下面是否还留着未结算的工作项（#150 互锁提示用），
     `stage` 是派生状态、不是是否结项；结项与否看 `ReleaseCardRef.closedAt`。 */
  if (list.length === 0) stage = opts?.closed ? 'closed' : 'empty'
  else if (open === 0) stage = 'done'
  else if (opts?.closed) stage = 'closed'
  else if (childStates.doing > 0 || started || opts?.active) stage = 'in-progress'
  else stage = 'backlog'
  return {
    total: list.length,
    delivered: p.delivered,
    dropped: p.dropped,
    shelved,
    open,
    stage,
    childStates
  }
}

/**
 * 功能点进度：`(done + dropped) / total`，一条都没有返回 `null`（调用方据此不显示计数，而不是显示 `0/0`）。
 *
 * 「决定不做」（dropped）也算「了结」，否则一条被废弃就永远到不了 100%。手机卡面、归类工作项行与
 * PC `BoardCardFeatures` 三处同口径，收在这里一处实现。主进程 `board-features.ts` 的 `featureProgress`
 * 仍用 `{ done, total }` 且被 `board_get` 工具输出消费，字段名与本函数（`settled`）不同，未强行合并——
 * 合并要连带改工具回执文案，风险大于收益，故保留两处、仅在此注明同源。
 */
export function featureProgress(
  features: readonly BoardFeaturePoint[] | undefined
): { settled: number; total: number } | null {
  const list = features ?? []
  if (!list.length) return null
  return { settled: list.filter((f) => f.status === 'done' || f.status === 'dropped').length, total: list.length }
}

/**
 * 评论折叠态的摘要：去掉 Markdown 记号的纯文本前 60 字。
 *
 * 不渲染 Markdown 再截：那要先挂完整渲染器、再靠 CSS 截断，几十条评论一起折时会明显卡；它只是
 * 「这条大概讲什么」，点开就有全文。手机评论页签与 PC `BoardCommentThread` 共用这一份。
 */
export function plainPreview(body: string): string {
  const plain = body
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_`>~-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > 60 ? `${plain.slice(0, 60)}…` : plain
}

/**
 * 工作项 → 它所属的归类。没有归类、或归类不在这一批卡里（手改过文件）时返回 `null`。
 *
 * 为什么要有「归类不在」这一支：`cards` 是当前项目的全量卡，但工作项的 `parentId` 可能指向
 * 一张已结项 / 已删的卡。那时卡面不能写「属于 #undefined」，退回不显示归属行。
 */
export function parentOf(card: BoardCard, allCards: BoardCard[]): BoardCard | null {
  if (!card.parentId) return null
  return allCards.find((c) => c.id === card.parentId) ?? null
}

/* ══════════════════════ 决策失效 → 退回建议（W3） ══════════════════════ */

/**
 * `stage` → 该退回的列。`null` 表示**不回退**（实现细节变了，原地改就行）。
 *
 * 规则来自原文（`.deva/art/article.md:128`）：「如果评论涉及需求语义或范围变更，会回到
 * requirements 或 plan 阶段重新确认，而不是在当前层面硬改」。拆到这张板的四列上：
 * - `semantic`（做什么变了）→ 澄清确认（`clarified`）
 * - `scope`（做多少变了）→ 方案确认（`planned`）
 * - `detail`（换个函数名的级别）→ 不回退
 *
 * **为什么不是「退一列」**：语义级变更可能要从「实现中」一路退到「澄清确认」，
 * 退一列根本不够（方案 D13 明确「往回可以跨格」；#51 起往前跨列由逐门证据把关）。
 */
export function rollbackTargetOf(stage: BoardDecision['stage']): BoardColumn | null {
  if (stage === 'semantic') return 'clarified'
  if (stage === 'scope') return 'planned'
  return null
}

/**
 * 算这张卡该退到哪：**取所有已失效决策里退得最远的那条**（最保守）。
 *
 * 为什么取最远：一条语义级失效已经说明「做什么变了」，那么范围级的失效不可能单独成立——
 * 前提都变了，只退到方案确认等于在错的依据上继续做。取最远是唯一自洽的口径。
 *
 * 返回 `null` 的三种情况（调用方据此不显示提示）：
 * 1. 没有已失效的决策
 * 2. 已失效的全是 `detail` 级（不回退）
 * 3. 目标列不在卡当前列的**前面**（已经在那一列或更前，没有可退的）
 */
export function rollbackSuggestionFor(
  decisions: readonly BoardDecision[],
  currentColumn: BoardColumn
): { target: BoardColumn; decisions: BoardDecision[] } | null {
  const superseded = decisions.filter((d) => d.status === 'superseded')
  if (superseded.length === 0) return null

  /* 只算「有目标列」的那些，并按列序比远近（索引越小越靠前 = 退得越远）。 */
  const withTarget = superseded
    .map((d) => ({ d, target: rollbackTargetOf(d.stage) }))
    .filter((x): x is { d: BoardDecision; target: BoardColumn } => x.target !== null)
  if (withTarget.length === 0) return null

  const curIdx = BOARD_COLUMN_ORDER.indexOf(currentColumn)
  /* 只保留真能往前退的：目标必须严格在当前位置之前。 */
  const candidates = withTarget.filter((x) => BOARD_COLUMN_ORDER.indexOf(x.target) < curIdx)
  if (candidates.length === 0) return null

  const farthest = candidates.reduce((a, b) =>
    BOARD_COLUMN_ORDER.indexOf(a.target) <= BOARD_COLUMN_ORDER.indexOf(b.target) ? a : b
  )
  /* 把落到这一目标的所有失效决策一起带回去：依据里要列全，否则用户看到「退到澄清确认」
     却不知道为什么这一条也算。 */
  const target = farthest.target
  return {
    target,
    decisions: candidates.filter((x) => x.target === target).map((x) => x.d)
  }
}

/* ══════════════════════ 文案占位替换（内部用） ══════════════════════ */

/**
 * `{name}` → 值的就地替换，同一占位可出现多次。**模块私有，不导出。**
 *
 * 为什么不直接用 `shell-common.tsx` 的 `fill`：那个文件 import 了 React，
 * 而本文件是纯逻辑库（文件头声明不 import 产品组件）。行为与 `fill` 完全一致。
 *
 * 为什么不导出给组件用：组件那边有 `fill`，这里导出会变成两套入口。
 */
function subPlaceholders(s: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s)
}

/**
 * 生成「按建议退回」那一刻写进评论区的依据正文。
 *
 * **为什么要写这么长**：方案 D11 的原文是「回退由 AI 自己执行，但必须先把依据写在评论里」，
 * 理由是「『卡自己动了』是最难查的一类问题——隔一天回来发现卡在澄清确认，不知道是谁、
 * 为什么退的，只能整张卡重读一遍」。所以这段文字要能独立回答三件事：
 * 哪条（几条）决策失效了、按什么规则退到哪、依据的原文出处。
 *
 * **「三个月后看得懂」的判据**：一个没参与这次讨论的人只看这条评论，能说出
 * 「(1) 原来定的什么被推翻了 (2) 为什么退两格而不是一格 (3) 按哪条规则」。
 *
 * 传入 `t` 而不在这里 import i18n：这个文件是纯函数库，不依赖 React / i18n 上下文。
 * **变量替换就地做**：`useI18n()` 的 `t` 只接受一个 key（不认 `{name}` 占位），
 * 传进来的 `t` 拿不到第二参，所以占位必须在这里自己替换，否则文案里会留着 `{from}`。
 */
export function rollbackEvidenceBody(
  suggestion: { target: BoardColumn; decisions: BoardDecision[] },
  from: BoardColumn,
  t: (key: string) => string
): string {
  const targetName = t(COLUMN_LABEL_KEY[suggestion.target])
  const fromName = t(COLUMN_LABEL_KEY[from])
  const items = suggestion.decisions
    .map((d) =>
      subPlaceholders(t('cf.board.rollbackEvidenceItem'), {
        conclusion: d.conclusion,
        scope: d.scope,
        stage: t(`cf.board.decisionStage.${d.stage}`)
      })
    )
    .join('\n')
  return [
    t('cf.board.rollbackEvidenceTitle'),
    '',
    subPlaceholders(t('cf.board.rollbackEvidenceRule'), { from: fromName, target: targetName }),
    '',
    t('cf.board.rollbackEvidenceDecisions'),
    items,
    '',
    t('cf.board.rollbackEvidenceSource')
  ].join('\n')
}


/**
 * 这条评论带没带「可回溯」的东西：提交 sha、代码块，或 PASS / FAIL 这类验证结论。
 *
 * 出处：`.deva/art/article.md` 3.4 的硬要求「每条评论都带 commit link、CR link 和验证证据，
 * 方便后续回溯」。**只用来在提交前出一句建议，不拦截**——「补充说明」型评论（取舍过程、
 * 阻塞、回复提问）本来就是合法的一类（用户 2026-12-08 在 #35 确认的口径），不该被格式卡住。
 *
 * sha 取 7–40 位十六进制（`git rev-parse --short` 与完整 sha 都在内），大小写都认。
 */
export function commentHasEvidence(body: string): boolean {
  if (/\b[0-9a-f]{7,40}\b/i.test(body)) return true
  if (body.includes('```')) return true
  return /\b(PASS|FAIL)\b/.test(body)
}

/* ══════════════════════ 留痕缺口（复用主进程同一套判定） ══════════════════════ */

/**
 * 这张卡该有的留痕，哪些是空的。
 *
 * **判定本身一行都不在这里写**：直接调主进程的 `recordGaps`（纯函数，不 import electron / fs，
 * 渲染层可以安全 import）。缺口口径同时驱动会话回执、看板列表、结项准入与 `board_get`，
 * 在这里另写一份必然漂移——漂了就是满屏假缺口。
 *
 * ## 投放前必须剔归类
 *
 * `recordGaps` 只看单张卡，看不出「谁有工作项」；归类自己的账在工作项上（`closeoutGate` 对此有豁免），
 * 不剔就是归类固定报一串假缺口。**剔除有两道，两处都要有**（实测过：只留一道时归类仍会漏报或漏剔）：
 *  - 这里按 `cards[]` 判：有别的卡 `parentId` 指向它 → 归类；
 *  - 详情页（`BoardCardDetail`）另按 `kids.length > 0` 判：它手上就是自己的工作项，不依赖整张板。
 *
 * 判据是协议的扁平 `parentId` 链，不用 `children` 之类不存在的字段。
 */
export function gapsOf(card: BoardCard, _cards: BoardCard[], now: number): RecordGap[] {
  if (_cards.some((c) => c.parentId === card.id)) return []
  return recordGaps(card, now)
}

/**
 * 卡面徽标：这个缺口值不值得挂到卡上。**只在「实现中」和「已结项」两列 + 只挂硬事实缺口**。
 *
 * 两道门槛，缺一个都会刷屏：
 *  - **列**（用户 2026-12-08 拍板）：待澄清列没有决策、没有提交都是正常的（还没开始谈），
 *    全列显示会让用户学会忽略徽标，正是要防的「自动痕迹变噪音」。这两列缺留痕才是真问题。
 *    「已结项」不是一个 column，`closedAt` 有值即可（结项只写 `closedAt`、`column` 不动）。
 *  - **种类**：`stale` 不挂。它是「7 天没动」的时间流逝，不是漏写；拿它当徽标，任何卡放够一周
 *    都会亮（含留痕一条不缺的卡），徽标立刻失去区分力。要提醒「很久没动」的是卡面已有的停滞天数，
 *    不必再加一个徽标说同一件事。
 */
export function showsBadgeFor(card: BoardCard, kind: RecordGap['kind']): boolean {
  /* ⚠️ 列必须按**卡自己的 `column`** 判，不能拿 `BoardColumnView` 传进来的 `column` 参数：
     那是「这一列在渲染什么」，卡在自己的 `column` 之外也会被渲染到（已结项卡停在「实现中」
     —— 结项只写 `closedAt`，列不动），判断一混就会出现「同一张卡在两处结论不同」。 */
  if (card.column !== 'building' && !card.closedAt) return false
  return kind !== 'stale'
}

/**
 * 卡上的区块名——**指的就是详情页的页签**，枚举与 `board-record-gaps.ts` 的 `BlockName` 同一份。
 *
 * `activity`（动态页签）**不是一块独立数据**：它是五类留痕合并成的时间线，没有自己的数组，
 * 所以它不做「本块 N 条」这种统计（会与里程碑那块的条数打架），只有「最近一次是什么时候」，
 * 由渲染层的 `timelineLastAt` 现算。
 */
export type CardBlock = BlockName

export function blockLastAt(card: BoardCard, block: CardBlock): number | null {
  return blockLastAtOf(card, block)
}

/**
 * 动态页签的「最近操作」：**五类留痕里最晚的那一个**。
 *
 * 动态页签没有自己的数据数组（它是 `cardTimeline` 合并出来的时间线），所以不能只问
 * `blockLastAt(card, 'milestones')`——那样页签里列着 36 条，标题右边却写「本区还没有记录」
 * （2026-12-08 在 5173 上实测到）。**标题必须与内容同源**，这里就按时间线的五类取最晚的一个。
 */
export function timelineLastAt(card: BoardCard): number | null {
  let max: number | null = null
  for (const block of ['milestones', 'commits', 'decisions', 'comments', 'verify'] as CardBlock[]) {
    const at = blockLastAt(card, block)
    if (at !== null && (max === null || at > max)) max = at
  }
  return max
}

/**
 * 整卡「最近动过」的时刻（区块落后判定与它比）。
 *
 * 实现在主进程 `board-record-gaps.ts`（`updatedAt` 缺失时退回 `createdAt`），此处只转导出——
 * 与 `board_get` 报「落后整卡 N 天」共用同一个基线，两处口径不会漂。
 */
export function cardLastAt(card: BoardCard): number {
  return cardLastAtOf(card)
}

/**
 * 「这块多久没动」的口径，三态。**阈值只在这里出现一次**（`STALE_DAYS`，复用 `recordGaps` 的）：
 *  - `none`：一条记录都没有（`at === null`）→ 说「本区还没有记录」；
 *  - `idle`：落后整卡 ≥ `STALE_DAYS` 天 → **只换颜色（橙）**，措辞与 `recent` 同一句；
 *  - `recent`：其余 → 灰字。
 *
 * **三态最终落成三档措辞**（用户 2026-12-08 拍板，`blockNoteTier`）：日期统一成绝对日期后
 * 读不出「落后」，所以落后量要写进句子；但精确天数只说到第 6 天——再往上是「多久以前」已经
 * 不重要，重要的是「这块废了」。于是 `idle` 换成档位化的说法（`{n} 天以上没动`）并转橙：
 * **换句式是第一重信号，颜色是第二重**，不让颜色独自承担区分。
 *
 * 为什么要有这道门槛：每块都挂一个时间戳，读者两天就学会无视它；**时间只有有落差时才是信息**
 * （用户 2026-12-08 的原话转述）。所以把「落后于整卡」的那块标出来。
 *
 * 为什么描述 / 工作项也走这个函数：它们的「最后活动」不是留痕数组，但**同一把尺子**要量
 * （否则会出现「这块 20 天没动不橙、那块 8 天就橙」）。调用方只管传进来一个时刻。
 */
export function blockNoteState(at: number | null, whole: number): 'none' | 'idle' | 'recent' {
  if (at === null) return 'none'
  return whole - at >= STALE_DAYS * 86400000 ? 'idle' : 'recent'
}

/**
 * 落后了多少天（整卡最后活动 − 本区最后活动，按天向下取整，最小 1）。
 *
 * **与 `blockNoteState` 同一把尺子**：两者都拿 `whole - at` 与 `STALE_DAYS` 比，
 * 所以「`blockNoteTier` 说 stale 的天数」与「`blockNoteState` 说 idle」不会互相矛盾。
 * 只在 `at !== null` 时有意义（调用方先过 `blockNoteState`）。
 */
export function blockBehindDays(at: number, whole: number): number {
  return Math.max(1, Math.floor((whole - at) / 86400000))
}

/**
 * 措辞档位。**精确天数只到第 6 天**，第 7 天起换句式（`stale`）：
 *  - `fresh`：没有落后（整卡并不比这块新）；
 *  - `behind`：落后 1–(STALE_DAYS-1) 天，句子里带精确天数；
 *  - `stale`：落后 ≥ `STALE_DAYS` 天，句子换成「{n} 天以上没动」，颜色转橙，
 *    精确天数退到 `title` 悬停里（想查的人能查到，不想查的人不被它烦）。
 *
 * 为什么不把 `stale` 也写成精确天数：那和第 6 天只差一个数字，读者要靠颜色才能分辨；
 * 而**句式变了本身就是「这块不对劲」的提示**，色觉障碍下也读得出来。
 */
export function blockNoteTier(at: number, whole: number): 'fresh' | 'behind' | 'stale' {
  if (whole - at < 86400000) return 'fresh'
  return whole - at >= STALE_DAYS * 86400000 ? 'stale' : 'behind'
}

/** 这一块是不是**明显落后**整卡（`blockNoteState` 的布尔形态，判定口径同一处）。 */
export function blockLagging(card: BoardCard, block: CardBlock, _now: number): boolean {
  return blockNoteState(blockLastAt(card, block), cardLastAt(card)) === 'idle'
}

/**
 * 缺口种类 → i18n 键。**措辞不在判定层写**：`recordGaps` 的 `detail` 是给 AI 看的事实句
 * （「已推进到「实现中」，卡上还没有任何决策」），界面上要的是短名（「还没有决策」），
 * 一行里拼四条长句读不动。两处说的是同一件事，各自用自己的语气。
 */
export function gapKeyOf(kind: RecordGap['kind']): string {
  return `cf.board.gap_${kind.replace(/-/g, '_')}`
}

/* ══════════════════════ 留痕时间线（详情页「动态」页签） ══════════════════════ */

/**
 * 时间线一条的类型。**顺序即同刻并列时的显示序**（下面的 `KIND_ORDER`）：
 * 同一毫秒里发生的事，人的因果直觉大致是「先有验证、才落决策、才结项」，其次才是评论。
 */
export type TimelineKind = 'milestone' | 'commit' | 'decision' | 'comment' | 'verification'

/** 同刻（`at` 相等）时谁排前面。稳定排序的兜底，避免同一份数据两次渲染顺序不同。 */
const KIND_ORDER: Record<TimelineKind, number> = {
  milestone: 0,
  verification: 1,
  decision: 2,
  commit: 3,
  comment: 4
}

export interface TimelineEntry {
  /** React key：`类型:id`。五类 id 空间各自独立，不拼类型会撞。 */
  key: string
  kind: TimelineKind
  at: number
  /** 主文本（里程碑标题 / 提交信息首行 / 结论 / 评论正文 / 验收标题）。 */
  text: string
  /** 次要文本：里程碑阶段名（i18n 键，不在纯函数里翻）/ 提交作者 / 评论作者。 */
  meta?: string
  /** 提交的完整 sha。短 sha 是**显示**格式（`shortSha`），渲染层需要原文才能不丢信息。 */
  sha?: string
  /** 决策的状态、验收的结果——徽标与 PASS/FAIL 用。 */
  state?: string
  /** 里程碑附带的提交或 CR 引用。 */
  link?: { kind: 'commit' | 'cr'; ref: string }
  /** 评论上的系统留痕标记（#51）：`advance-force` 之类显示专用标题。 */
  systemNote?: 'rollback' | 'advance-force'
}

/**
 * 五类留痕合并成一条时间线，**按时间倒序**（最新在上）。
 *
 * ## 为什么是「合并」而不是再存一份
 *
 * 用户 2026-12-08 提：「让 AI 知道自己做的看板，里面的内容都多久没动了。」这个问题的答案
 * 散在五个数组里，每个数组只回答自己那一格。合并成一条时间线才能一眼看出「上次动是什么时候、
 * 动的是哪一块」。**零协议改动**：这五类的时刻字段本来就有，不新增 `card.timeline[]`
 * （多一份就要多一份同步，五处写入方各漏一次就长期不一致）。
 *
 * ## 只放「已经发生的事实」，不放状态转移
 *
 * 换列 / 认领 / 搁置**不在数据模型里**（协议不存状态转移历史），所以这里不造。
 * 换列现在是里程碑的一种（主进程在换列时回刷里程碑），以里程碑出现是对的——同一件事
 * 只该有一个入口，别再单独造一套。
 *
 * ## 排序口径
 *
 * 严格按 `at` 倒序；`at` 相同按 `KIND_ORDER`。**缺失时刻的条目排最后**（`-Infinity` 不好比较，
 * 这里用 `at ?? 0` 并把「有没有时刻」单独判断——老提交可能没有 `at`，它仍然该出现在时间线里，
 * 只是没法定位到某一天）。
 */
export function cardTimeline(card: BoardCard): TimelineEntry[] {
  const out: TimelineEntry[] = []

  for (const m of card.milestones ?? []) {
    out.push({
      key: `milestone:${m.id}`,
      kind: 'milestone',
      at: m.at,
      text: m.title,
      /* 阶段名存 i18n 键，翻译交给渲染层：纯函数里没有 `t`。 */
      meta: MILESTONE_STAGE_I18N_KEY[m.stage],
      link: m.link
    })
  }
  for (const c of card.commits ?? []) {
    out.push({
      key: `commit:${c.sha}`,
      kind: 'commit',
      at: c.at ?? 0,
      text: firstLine(c.message),
      meta: c.author,
      sha: c.sha
    })
  }
  for (const d of card.decisions ?? []) {
    out.push({
      key: `decision:${d.id}`,
      kind: 'decision',
      at: d.createdAt,
      text: d.conclusion,
      state: d.status
    })
  }
  for (const c of card.comments ?? []) {
    out.push({
      key: `comment:${c.id}`,
      kind: 'comment',
      at: c.createdAt,
      text: c.body,
      meta: c.authorName,
      ...(c.systemNote ? { systemNote: c.systemNote } : {})
    })
  }
  for (const v of card.verifications ?? []) {
    out.push({
      key: `verification:${v.id}`,
      kind: 'verification',
      at: v.createdAt,
      text: v.title,
      state: v.result
    })
  }

  return out.sort((a, b) => {
    if (b.at !== a.at) return b.at - a.at
    return KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
  })
}

/** 里程碑阶段 → i18n 键。渲染层拿它调 `t()`；定义留在纯函数模块，免得两处各存一份映射。 */
export const MILESTONE_STAGE_I18N_KEY: Record<BoardMilestoneStage, string> = {
  clarify: 'cf.board.stageClarify',
  plan: 'cf.board.stagePlan',
  build: 'cf.board.stageBuild',
  cr: 'cf.board.stageCr',
  verify: 'cf.board.stageVerify',
  close: 'cf.board.stageClose'
}

type BoardMilestoneStage = 'clarify' | 'plan' | 'build' | 'cr' | 'verify' | 'close'

/** 提交信息只取首行：多行正文塞进时间线会把一条记录撑成一段。 */
function firstLine(text: string): string {
  const line = text.split(/\r?\n/)[0] ?? ''
  return line.trim() || text.trim()
}

/**
 * 时间线一页显示多少条。
 *
 * 为什么要有上限：五类合并后条数会超过任何单个页签——一张活跃卡上可能有 28 条评论 +
 * 6 条决策 + 一批提交，一次全渲染既慢又没人读到底。50 是「一屏半左右、够看清最近发生了什么」
 * 的量；再多就点「加载更多」，而不是给时间线装虚拟滚动（那是列表组件的事，这里不值得）。
 */
export const TIMELINE_PAGE = 50

/* ══════════════════════ 停滞（stale） ══════════════════════ */

/** 停滞阈值（天）。三档，与筛选栏的三个选项一一对应。 */
export const STALE_THRESHOLDS = [7, 14, 30] as const
export type StaleDays = (typeof STALE_THRESHOLDS)[number]

/**
 * 取「进入当前列的时刻」。
 *
 * **只认 `enteredColumnAt` 一个名字。** 旧名 `columnEnteredAt` 已在 W7 清干净：
 * 兼容层留着的代价是半年后没人知道哪个是对的、新代码可能又写回旧名，
 * 所以这次一次清完（协议字段声明、mock 数据、这里的三方兜底全删）。
 *
 * 旧数据（`board.json` 里写的是旧名）的转换在**主进程读盘时**做，不在这里做：
 * 那是迁移（读旧写新），不是兼容层（同时接受两种）。
 */
export function columnEnteredOf(card: BoardCard): number | undefined {
  return card.enteredColumnAt
}

/**
 * 停滞天数：卡在当前列待了几天（向下取整）。
 *
 * **只按进入列的时刻算，不按 `updatedAt`**。这是方案 D9 的核心：
 * AI 写一条评论就刷新 `updatedAt`，用它算停滞永远触发不了——一张在「方案确认」
 * 卡了 30 天、AI 天天写报告的卡，算出来会是「刚更新」。两个数分开，
 * 停滞回答「需求在往前走吗」，最近活动回答「有人在管吗」。
 *
 * 缺进入时刻时退回 `updatedAt`：老数据没有这个字段，退回去至少能算出个近似值，
 * 比整张卡不参与停滞筛选好（否则旧卡永远筛不出来，用户会以为筛选坏了）。
 */
export function daysInColumn(card: BoardCard, now: number): number {
  const since = columnEnteredOf(card) ?? card.updatedAt
  return Math.max(0, Math.floor((now - since) / 86400000))
}

/** 这张卡是否停滞（在当前列待够 `days` 天）。`days` 为 0 表示不筛。 */
export function isStale(card: BoardCard, now: number, days: number): boolean {
  return days > 0 && daysInColumn(card, now) >= days
}

/* ══════════════════════ 提交的显示格式（卡面与提交详情共用） ══════════════════════ */

/**
 * 短 sha：8 个字符。
 *
 * 放在这里而不是各组件里：卡面提交行、提交详情页顶栏、手动补提交的确认行三处都要显示它，
 * 三份实现里只要有一处改了长度，同一提交在两个屏上就会显示成两个样子。
 */
export function shortSha(sha: string): string {
  return sha.slice(0, 8)
}

/**
 * 绝对时间：精确到分钟，方便对上 `git log`。
 *
 * 卡面提交行拿它做 `title`（hover 看精确时间），提交详情页直接把它当正文显示。
 * 相对时间见 `activityLabel`——两者用途不同，不要合并。
 */
export function absoluteTime(at: number): string {
  const d = new Date(at)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 「刚 / N 分钟 / N 小时」三档（**一天以内**）。两处相对时间共用同一套阈值：
 * 卡面「最近活动」`activityLabel` 与评论时间戳 `relativeTime`。
 *
 * 返回 `null` 表示已过一天，由调用方按各自口径收尾：`activityLabel` 30 天后切成绝对日期
 * （卡面空间小，久远的日期读起来更具体），`relativeTime` 一直按天给（读的人要的是「多久前发的」）。
 */
function withinDayLabel(at: number, t: (k: string) => string): string | null {
  const min = Math.floor((Date.now() - at) / 60_000)
  if (min < 1) return t('cf.board.timeJustNow')
  if (min < 60) return subPlaceholders(t('cf.board.timeMinutes'), { n: String(min) })
  const hour = Math.floor(min / 60)
  if (hour < 24) return subPlaceholders(t('cf.board.timeHours'), { n: String(hour) })
  return null
}

/** 过了多少天（整数向下取整）。与 `withinDayLabel` 同一套 `Math.floor` 链，档位不会互相错一格。 */
function daysSince(at: number): number {
  return Math.floor(Math.floor(Math.floor((Date.now() - at) / 60_000) / 60) / 24)
}

/**
 * **最近活动**：相对时间（列表与详情共用）。
 * 一小时内按分钟、一天内按小时、30 天内按天，更早给日期。
 *
 * `updatedAt` 是「任何写入都会刷新」的那个时间戳（评论、提交、改描述、换列都算），
 * 所以它回答的是「有人在管吗」，与停滞（`enteredColumnOf` / `daysInColumn`）是两个数。
 *
 * 放在这里而不是某个组件里：卡面与详情页都要显示它，两份实现迟早会漂。
 */
export function activityLabel(at: number, t: (k: string) => string): string {
  const within = withinDayLabel(at, t)
  if (within !== null) return within
  const day = daysSince(at)
  if (day < 30) return subPlaceholders(t('cf.board.timeDays'), { n: String(day) })
  return new Date(at).toLocaleDateString()
}

/**
 * 时间戳 → `YYYY/M/D`（**不补零**），给「本区最近 X 有更新」这类一句话里的日期用。
 *
 * 为什么不直接用 `toLocaleDateString()`：它按系统语言给顺序和分隔符——中文是 `2026/11/7`、
 * 英文会变成 `11/7/2026`，同一个界面换个语言日期就换个读法。也不走 `formatDate`
 * （那个是 `YYYY-MM-DD`，给结项 / 归档这类元信息用，补零、带连字符）。
 *
 * 与右上角「最近活动」的日期**长得一样**（中文环境下它就是 `toLocaleDateString()` 的输出）：
 * 用户 2026-12-08 指出的就是同一页两套时间写法，这里对齐它。
 */
export function formatDaySlash(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}

/**
 * 时间戳 → `YYYY-MM-DD`（结项时间、归档元信息这类「某天发生」的只读展示用，不要时分）。
 * 放在这里：结项内容面板与归档行都要显示结项 / 丢弃日期，两份实现迟早漂。
 */
export function formatDate(ts?: number): string {
  if (typeof ts !== 'number') return '—'
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 把结项内容里的一个 `\n` 串拆成条目数组：逐行 trim、丢掉空行。
 *
 * **实现已搬到 `shared/board-protocol.ts`**（主进程 `board_get` 也要读结项四组，而主进程
 * 不能 import 本文件——这里依赖 `lucide-react`）。此处只做 re-export，保持界面现有调用点不变。
 * 新代码请从 `shared/board-protocol` 或本文件取，**不要另写一份 split**。
 */
export { closeoutItems } from './board-protocol'

/**
 * **评论元信息里的相对时间**：一直按「刚 / N 分钟 / N 小时 / N 天」的粒度给，
 * 不像 `activityLabel` 那样 30 天后切成绝对日期。
 *
 * 为什么和 `activityLabel` 分开：`activityLabel` 是卡面「最近活动」的口径（30 天后给日期，
 * 因为卡面空间小、久远的日期读起来更具体）；评论时间戳在详情页，读的人要的是「这条多久前发的」，
 * 「25 天前」比「2024-05-01」更贴题。两者共用同一批 `cf.board.time*` 键，只是粒度不同。
 */
export function relativeTime(at: number, t: (k: string) => string): string {
  const within = withinDayLabel(at, t)
  if (within !== null) return within
  return subPlaceholders(t('cf.board.timeDays'), { n: String(daysSince(at)) })
}

/* ══════════════════════ 搜索 ══════════════════════ */

/**
 * 搜索命中：标题 + 评论正文 + 标签，**以及卡号**（输入 `14` 或 `#14` 按 `seq` 匹配）。
 *
 * **评论正文必须搜**（用户第 8 条）：只搜标题是 Trello 被诟病的点，
 * 而这张板里最有信息量的内容恰恰在评论报告里（「关键发现」那些）。
 *
 * **卡号也要能搜**：用户报缺陷时张口就是「#14」，只看标题/描述搜不到号，还得自己翻列找。
 * 只认「纯数字」或「# + 数字」（`^#?\d+$`）才走 seq 精确匹配，避免把标题里的
 * 「2026」这类数字误当成卡号；非纯数字的查询照旧走文字包含。
 *
 * 大小写不敏感：中文没有大小写，但标签里有英文，用户不会注意大小写。
 * 空白查询返回 true（不筛），由调用方判空，不在这里特判成「全不匹配」。
 */
export function matchesQuery(card: BoardCard, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  // 卡号：`14` / `#14`（允许中间有空格已被 trim），只按 seq 精确比，不参与文字包含。
  const seqHit = /^#?(\d+)$/.exec(needle)
  if (seqHit && String(card.seq) === seqHit[1]) return true
  const hay = [
    card.title,
    ...card.comments.map((c) => c.body),
    ...((card as { tags?: string[] }).tags ?? [])
  ]
  return hay.some((s) => s.toLowerCase().includes(needle))
}

/* ══════════════════════ 缺失（missing） ══════════════════════ */

/** 缺失口径。现在只有一条「该有的东西没有」。 */
export type MissingKind = 'noComment'

/**
 * 这张卡缺什么。返回 `null` 表示不缺。
 *
 * - `noComment`：**一条评论都没有**。只数「有没有」，**不判评论写得合不合某个格式**——
 *   三段模板（事实源读取 / 关键发现 / 待确认口径）是二开时自造的界面约定，`.deva/art/article.md`
 *   要的是「每条评论带 commit link、CR link 和验证证据」，不是段落标题必须三段；按三段算，
 *   每条自由叙述的 AI 评论都会被标成「未写报告」（用户实测：所有评论上都挂着一条警告）。
 *
 * （原来的 `noArtifact` 口径随产物一起删掉了：这张板不再有产物这个对象。）
 */
export function missingKindOf(card: BoardCard): MissingKind | null {
  if (card.comments.length === 0) return 'noComment'
  return null
}

/* ══════════════════════ 优先级 / 标签（卡面用） ══════════════════════ */

/** 卡面最多显示几个标签，其余折成「+N」。
 *  从 2 收到 1（#36 P0-2）：一屏 77 个徽标里近一半是标签，两枚标签 + 优先级 + 状态徽标挤在
 *  140px 的卡头行里，卡头比标题还重。留 1 枚代表标签 + `+N`，悬停 `+N` 仍能看全。 */
export const CARD_TAG_LIMIT = 1
/**
 * 筛选条件。**四个维度互相独立**，可以叠加（用户第 3 条）：
 * - `query`  搜索词（标题 + 评论正文 + 标签）
 * - `stale`  停滞天数阈值，0 表示不筛
 * - `missing` 缺失口径，`null` 表示不筛
 * - `drafts` 只看草稿（保留原筛选项）
 *
 * 为什么不用原来那种「一个 filter 枚举」：那是**互斥**的（全部/我负责的/我创建的/草稿 只能选一个），
 * 而搜索 + 停滞 + 缺失天生可以叠加（「搜索里含密钥、且停滞超 7 天、且没写报告」是合理诉求）。
 * 互斥枚举做不了这件事，硬塞进去就会出现「点了停滞就丢掉搜索词」。
 *
 * 定义放在这里而不是 `BoardPane` 里：侧栏拆出去之后两边都要这个类型
 * （`BoardSidebar` 收 `filters` + 回调），从组件文件导出会让「侧栏 ← 看板主体」反向依赖。
 */
export interface BoardFilters {
  query: string
  stale: number
  missing: MissingKind | null
  drafts: boolean
}

export const EMPTY_FILTERS: BoardFilters = { query: '', stale: 0, missing: null, drafts: false }

/* ══════════════════════ 页签 roving tabindex ══════════════════════ */

/**
 * 页签键盘导航：给定当前索引、按键与页签数，返回下一个索引（不处理则返回 `null`）。
 *
 * 方向键「右 / 下」下一项、「左 / 上」上一项，首尾循环；`Home` / `End` 直达首尾。
 * 抽到共享处的理由：`BoardCardTabs` 与 `BoardArchive` 各写了一遍同一段
 * （连 `handled` 键位列表也是抄的），改键位就会漏改一处。
 */
export function nextTabIndex(current: number, key: string, count: number): number | null {
  if (count <= 0) return null
  if (key === 'ArrowRight' || key === 'ArrowDown') return (current + 1) % count
  if (key === 'ArrowLeft' || key === 'ArrowUp') return (current - 1 + count) % count
  if (key === 'Home') return 0
  if (key === 'End') return count - 1
  return null
}

