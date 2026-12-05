/**
 * 看板各屏共用的常量与纯函数。
 *
 * 为什么单独一份：详情、结项、设置三个屏都要用到段标题、列名映射、缺段判定。
 * 放在各自文件里就会出现「详情认三段、结项认四段」这种漂移，所以只留一份。
 *
 * 纯逻辑，不 import 任何 React / 产品组件，便于单独看清单条规则。
 */
import type { BoardCard, BoardColumn, BoardDecision } from '../../../shared/board-protocol'
import { BOARD_COLUMN_ORDER } from '../../../shared/board-protocol'
import type { LucideIcon } from 'lucide-react'
import { Inbox, MessageCircleQuestion, ClipboardList, Hammer, CircleSlash } from 'lucide-react'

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

/** 界面渲染的列序（左→右）。`cancel` 排在最后作为终点列。 */
export const RENDERER_COLUMN_ORDER: readonly RendererColumn[] = [
  ...BOARD_COLUMN_ORDER,
  'cancel'
] as const

/** 是否「已取消」列（旁路终点，不参与推进链）。 */
export function isCancelColumn(col: RendererColumn): boolean {
  return col === 'cancel'
}

/** 列名 → 词条键。键集合覆盖渲染层全部列（含 cancel）。 */
export const COLUMN_LABEL_KEY: Record<RendererColumn, string> = {
  clarify: 'cf.board.colClarify',
  clarified: 'cf.board.colClarified',
  planned: 'cf.board.colPlanned',
  building: 'cf.board.colBuilding',
  cancel: 'cf.board.colCancel'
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
 * 退一列根本不够（方案 D13 明确「往回可以跨格，往前只能一格」）。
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
 * 列 → 空列图标。`Record<RendererColumn, …>` 是刻意的：将来协议加列时这里会**编译报错**，
 * 逼着补一个图标，而不是悄悄留一个没有图标的空列。
 *
 * 选型按列在做的事，不是按列名猜字面：
 * - 待澄清 `Inbox`  收件箱：刚进来、还没分拣
 * - 澄清确认 `MessageCircleQuestion`  还要问清
 * - 方案确认 `ClipboardList`  清单式方案
 * - 实现中 `Hammer`  在敲
 * - 已取消 `CircleSlash`  划掉、不做了
 * 都核实过是 `lucide-react` 的真实导出。
 */
export const COLUMN_EMPTY_ICON: Record<RendererColumn, LucideIcon> = {
  clarify: Inbox,
  clarified: MessageCircleQuestion,
  planned: ClipboardList,
  building: Hammer,
  cancel: CircleSlash
}

/**
 * 评论报告必须写到的三段（界面约定，不是协议约定——board-protocol.ts:71 明确说协议不定义段数）。
 *
 * **每一项既是校验比对的 Markdown 二级标题，也是拦截提示里显示给用户的名字。**
 * 以前这里是 `{ heading, label }` 两个字段：校验比对 `heading`，提示显示 `label`，
 * 结果提示教用户写「读了什么」，而校验只认「事实源读取」——照提示写满三段仍被拦住，
 * 用户卡在死循环里。一个字段从根上没机会不一致：提示说什么，就是该写的标题。
 */
export const REPORT_SECTIONS: readonly string[] = ['事实源读取', '关键发现', '待确认口径']

/** 从 Markdown 里取出二三级标题正文（`## xxx` / `### xxx`）。
 *  评论报告段用二级标题；这里放宽到三级，是因为正文里常有 `## 段` 下嵌 `### 子项`，
 *  只认二级会把子项当段。一级标题不取：文档大标题不承担「这一段讲什么」的职责。 */
export function headingsOf(md: string): string[] {
  const out: string[] = []
  for (const line of md.split('\n')) {
    const m = /^#{2,3}\s+(.+?)\s*$/.exec(line)
    if (m) out.push(m[1])
  }
  return out
}

/** 评论缺哪几段（返回该写的标题）。空数组表示合规。
 *  空内容不在这里判：`submit()` 已提前用 `commentEmpty` 提示，那段语义不同（还没开始写 vs 写偏了）。 */
export function missingReportSections(body: string): string[] {
  const heads = headingsOf(body)
  return REPORT_SECTIONS.filter((s) => !heads.includes(s))
}

/**
 * **这条评论**缺哪几段——三段模板校验只对 AI 生效。
 *
 * ## 为什么人写的不校验
 *
 * 三段模板（`## 事实源读取` / `## 关键发现` / `## 待确认口径`）是**AI 交报告**的约定：
 * 它干完活要说清「读了什么、发现什么、还要你定什么」。人不是来交报告的——
 * 用户原话的场景是「人写一句『这里不对』」，那种句子天生没有这三段。
 *
 * 不改的效果（改前实测）：人写一句「原因列该自带主语」，提交后正文上方挂一条橙色
 * 「这份评论缺一段：事实源读取、关键发现、待确认口径」。那是在用人不理解也不该遵守的格式
 * 去指责人，而人只会照做一次然后不再写评论。
 *
 * ## 判据用 `authorId`
 *
 * 不用 `authorName`（可能被改成中文名）、不用 `systemNote`（那只标系统留痕）。
 * 用户本人的 id 恒为 `'user'`（`BOARD_HUMAN_CALLER`），角色 / 成员的 id 都不是它，
 * 所以「人 vs AI」就等价于「authorId 是不是 user」。**二级回复同样按作者判**：
 * 人回复 AI 的一句「还是不对」一样不该被拦。
 */
export function missingSectionsOf(comment: { authorId: string; body: string; systemNote?: string }): string[] {
  /* 系统留痕不是报告（理由见 `BoardComment.systemNote`）。 */
  if (comment.systemNote) return []
  /* 人写的不套 AI 的报告模板。 */
  if (comment.authorId === 'user') return []
  return missingReportSections(comment.body)
}

/**
 * 描述正文里任务列表的进度（`- [ ]` / `- [x]`）。
 *
 * **为什么从正文解析而不是存字段**：步骤已并入描述正文（用户：删独立区块，步骤进描述）。
 * 计数的唯一来源必须是那段正文本身，否则会存在两份真值——正文改了、计数不动。
 * GitHub 对 issue 里的 tasklist 也给同样的进度摘要，这条路有先例。
 *
 * 容错口径（实测这三类都要算上）：
 * - `- [x]`（小写）与 `- [X]`（大写）都算勾上
 * - `*` / `+` 作为列表符号也接受（Markdown 三者等价）
 * - **缩进的子项也算**（`  - [ ] 子步骤`），否则嵌套清单的进度会漏
 * - 行内代码/围栏代码块里的 `- [ ]` **不算**：那不是任务项，只是文本
 *
 * 返回 `null` 表示「正文里没有任务列表」——调用方据此**不显示计数**（不要显示 `0/0`）。
 */
export function taskProgress(md: string): { done: number; total: number } | null {
  let inFence = false
  let done = 0
  let total = 0
  for (const line of md.split('\n')) {
    /* 围栏代码块开关：``` 或 ~~~ 起止。块内一切都是文本，不可能是任务项。 */
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    /* 去掉行内代码再匹配：`- [ ]` 若被反引号包着就是示例文本，不是任务。 */
    const bare = line.replace(/`[^`]*`/g, '')
    const m = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+\S/.exec(bare)
    if (!m) continue
    total += 1
    if (m[1] !== ' ') done += 1
  }
  return total > 0 ? { done, total } : null
}

/**
 * 结项报告必须填的 4 项，按**校验顺序**排列（事实 → 做法 → 照做 → 避免）。
 *
 * 面板早已改版成「四个语义卡片」直接平铺（见 `BoardCloseout.tsx` 的 `SECTION_KEYS`），
 * 这里不再保留分组/小标题/说明——那些是旧版两栏布局的产物，已无消费者。本表只服务校验顺序。
 *
 * 边界（验收后照这两条补判据）：
 * - 四项**任一为空即拒绝提交**，并在对应块下方给轻提示；不能只汇总一句「有几项没填」，
 *   用户得知道是哪几项。空数组表示合规。
 * - 判「空」用 `trim()`：只敲空格不算填了。清单块拼出来的空串同样判缺。
 */
export const CLOSEOUT_FIELDS: readonly string[] = ['stable1', 'stable2', 'improve1', 'improve2']

/** 结项缺哪几项（返回字段键），按 `CLOSEOUT_FIELDS` 的顺序。 */
/**
 * 结项候选抽取（**纯函数**，从卡的真实字段抽，不改数据）。
 *
 * ## 为什么在 `board-shared.ts` 而不是留在 `BoardCloseout.tsx`
 *
 * 这套规则要能被单独测（`.deva/qa/probe-board-split.cjs` 的判据）。留在组件里就只能靠
 * 渲染一张结项屏去观察，而「哪些字段进候选」是纯逻辑，不该绑在 React 上。
 * 另外它是三个问题（事实 / 做法 / 照做 / 避免）的唯一实现，组件只负责把它渲染成可勾选的卡片。
 *
 * ## 只吃「学到了什么」，不吃「发生了什么事」
 *
 * 四组的输入分别是：决策的结论 / 提交的 message / 验收的 pass 用例 / 验收 fail + 被取代的决策。
 *
 * **里程碑（`milestones`）一概不进候选**——它是流程事件的时间线（`.deva/art/article.md:129`
 * 那六个节点是 AI 自动回刷的），title 是「澄清完成 / 结项」这类节点名，不是知识。
 * 具体理由与「为什么连 clarify 也不要」写在 `BoardCloseout.tsx` 那段注释里（改动时要一起看）。
 * 曾经这里有两处 `stage === 'clarify' || 'close'` 的循环，AI 开始回刷后会把「结项」
 * 抽成「稳定知识」——AI 自己给自己喂素材。
 */
export interface CloseoutCandidate {
  /** 组内唯一 id（渲染时的 React key）。 */
  id: string
  text: string
  checked: boolean
  /** 出处标签的 i18n 键（cf.board.closeoutSrc*）。 */
  srcKey: string
  /** 出处标签里的变量（模块名 / sha 等）。 */
  srcVar?: string
}

export type CloseoutGroup = 'stable1' | 'stable2' | 'improve1' | 'improve2'

export function buildCloseoutCandidates(card: BoardCard): Record<CloseoutGroup, CloseoutCandidate[]> {
  const out: Record<CloseoutGroup, CloseoutCandidate[]> = { stable1: [], stable2: [], improve1: [], improve2: [] }
  let seq = 0
  /**
   *  pushed：同组内已出现过的文本。
   *
   * 为什么必须去重（真机实测发现）：一条决策走 `proposed → confirmed` 会在卡里留下**两条
   * conclusion 相同**的记录（谓词相同、只是状态变了）。不去重时兜底会把同一句话放进「事实」
   * 组两次、且都默认勾选，用户点确认入库就把同一句写下两遍。
   * 这不是「界面看着重复」，是**会写进卡的数据重复**，所以在这里挡。
   * 只在组内去重：同一条文本出现在不同组是有意的（事实 vs 避免）。
   */
  const pushed = new Map<CloseoutGroup, Set<string>>()
  const push = (field: CloseoutGroup, c: Omit<CloseoutCandidate, 'id' | 'checked'>): void => {
    const text = (c.text ?? '').trim()
    if (!text) return /* 空条目没意义，别占一行。 */
    let seen = pushed.get(field)
    if (!seen) {
      seen = new Set()
      pushed.set(field, seen)
    }
    if (seen.has(text)) return
    seen.add(text)
    out[field].push({ id: `${field}_${seq++}`, checked: true, ...c, text })
  }

  /* 事实：决策的 conclusion（`superseded` 的另进「避免」组，它的 reason 才是教训）。 */
  for (const d of card.decisions ?? []) {
    if (d.status === 'superseded') continue
    push('stable1', { text: d.conclusion, srcKey: 'cf.board.closeoutSrcDecision', srcVar: d.scope })
  }

  /* 做法：提交的 message（体现怎么落地的）。 */
  for (const c of card.commits ?? []) {
    push('stable2', { text: c.message, srcKey: 'cf.board.closeoutSrcCommit', srcVar: c.sha.slice(0, 7) })
  }

  /* 照做：验收里 pass 的用例标题。 */
  for (const v of card.verifications ?? []) {
    if (v.result === 'pass') push('improve1', { text: v.title, srcKey: 'cf.board.closeoutSrcVerify' })
  }

  /* 避免：验收 fail 的用例，及被取代决策的教训（用其 reason）。 */
  for (const v of card.verifications ?? []) {
    if (v.result === 'fail') push('improve2', { text: v.title, srcKey: 'cf.board.closeoutSrcVerify' })
  }
  for (const d of card.decisions ?? []) {
    if (d.status === 'superseded') {
      push('improve2', { text: d.reason, srcKey: 'cf.board.closeoutSrcDecision', srcVar: d.scope })
    }
  }

  return out
}

export function missingCloseoutFields(values: Record<string, string>): string[] {
  const out: string[] = []
  for (const f of CLOSEOUT_FIELDS) {
    if (!String(values[f] ?? '').trim()) out.push(f)
  }
  return out
}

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
 * **最近活动**：相对时间（列表与详情共用）。
 * 一小时内按分钟、一天内按小时、30 天内按天，更早给日期。
 *
 * `updatedAt` 是「任何写入都会刷新」的那个时间戳（评论、提交、改描述、换列都算），
 * 所以它回答的是「有人在管吗」，与停滞（`enteredColumnOf` / `daysInColumn`）是两个数。
 *
 * 放在这里而不是某个组件里：卡面与详情页都要显示它，两份实现迟早会漂。
 */
export function activityLabel(at: number, t: (k: string) => string): string {
  const diff = Date.now() - at
  const min = Math.floor(diff / 60000)
  if (min < 1) return t('cf.board.timeJustNow')
  if (min < 60) return subPlaceholders(t('cf.board.timeMinutes'), { n: String(min) })
  const hour = Math.floor(min / 60)
  if (hour < 24) return subPlaceholders(t('cf.board.timeHours'), { n: String(hour) })
  const day = Math.floor(hour / 24)
  if (day < 30) return subPlaceholders(t('cf.board.timeDays'), { n: String(day) })
  return new Date(at).toLocaleDateString()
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
export { closeoutItems } from '../../../shared/board-protocol'

/**
 * **评论元信息里的相对时间**：一直按「刚 / N 分钟 / N 小时 / N 天」的粒度给，
 * 不像 `activityLabel` 那样 30 天后切成绝对日期。
 *
 * 为什么和 `activityLabel` 分开：`activityLabel` 是卡面「最近活动」的口径（30 天后给日期，
 * 因为卡面空间小、久远的日期读起来更具体）；评论时间戳在详情页，读的人要的是「这条多久前发的」，
 * 「25 天前」比「2024-05-01」更贴题。两者共用同一批 `cf.board.time*` 键，只是粒度不同。
 */
export function relativeTime(at: number, t: (k: string) => string): string {
  const diff = Date.now() - at
  const min = Math.floor(diff / 60000)
  if (min < 1) return t('cf.board.timeJustNow')
  if (min < 60) return subPlaceholders(t('cf.board.timeMinutes'), { n: String(min) })
  const hour = Math.floor(min / 60)
  if (hour < 24) return subPlaceholders(t('cf.board.timeHours'), { n: String(hour) })
  const day = Math.floor(hour / 24)
  return subPlaceholders(t('cf.board.timeDays'), { n: String(day) })
}

/* ══════════════════════ 搜索 ══════════════════════ */

/**
 * 搜索命中：标题 + 评论正文 + 标签。
 *
 * **评论正文必须搜**（用户第 8 条）：只搜标题是 Trello 被诟病的点，
 * 而这张板里最有信息量的内容恰恰在评论报告里（「关键发现」那些）。
 *
 * 大小写不敏感：中文没有大小写，但标签里有英文，用户不会注意大小写。
 * 空白查询返回 true（不筛），由调用方判空，不在这里特判成「全不匹配」。
 */
export function matchesQuery(card: BoardCard, q: string): boolean {
  const needle = q.trim().toLowerCase()
  if (!needle) return true
  const hay = [
    card.title,
    ...card.comments.map((c) => c.body),
    ...((card as { tags?: string[] }).tags ?? [])
  ]
  return hay.some((s) => s.toLowerCase().includes(needle))
}

/* ══════════════════════ 缺失（missing） ══════════════════════ */

/** 缺失口径。现在只有一条「该有的东西没有」。 */
export type MissingKind = 'noReport'

/**
 * 这张卡缺什么。返回 `null` 表示不缺。
 *
 * - `noReport`：**一条合规评论都没有**。判据用 `missingReportSections`，与详情页的橙色提示同源——
 *   否则会出现「详情页说缺段、筛选说没缺」这种自相矛盾。
 *
 * （原来的 `noArtifact` 口径随产物一起删掉了：这张板不再有产物这个对象。）
 */
export function missingKindOf(card: BoardCard): MissingKind | null {
  /* 口径与详情页同源（`missingSectionsOf`）：人写的一级评论也算「有报告」——
     否则人写了一句「这里不对」，筛选里这张卡仍被标成「未写报告」，与详情页不显示警告矛盾。 */
  const hasCompliant = card.comments.some((c) => missingSectionsOf(c).length === 0)
  if (!hasCompliant) return 'noReport'
  return null
}

/* ══════════════════════ 优先级 / 标签（卡面用） ══════════════════════ */

/** 卡面最多显示几个标签，其余折成「+N」。2 个是 222px 卡宽下不换行的上限（实测）。 */
export const CARD_TAG_LIMIT = 2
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
