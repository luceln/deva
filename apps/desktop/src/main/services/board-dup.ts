/**
 * 看板 · **精确判重**（M2，§7-N3）：同项目 + 同 kind + 标题规范化后完全相同 → 视为同一件事。
 *
 * ## 为什么单独一个文件，且不复用 `normalizeCard`
 *
 * 方案 §7-N3 已核实全仓无判重实现，`normalizeCard`（`board-normalize.ts`）**不是**标题相似度函数
 * ——它是白名单式字段重建，职责是「把脏 JSON 重建成合法 `BoardCard`」。拿它判重会得到
 * 「读进来有这张卡」这种恒真结果，不是「这两张卡说的是同一件事」。
 *
 * 放在 `board-normalize.ts` 旁而不塞进去的理由：那个文件的职责是**读盘归一**（纯函数、只被
 * `board-store` 的载入路径调用）；判重是**写前查询**（被工具层调用），两者的调用时机与
 * 消费方完全不同。混在一起会让「什么时候会读盘」变得不可预测。
 *
 * ## 规范化的口径：只做机械归一，不做语义相似
 *
 * 已拍板（N3）：**宁少勿多**。所以只做四类**无损**归一：
 *
 *  1. `trim()` —— 首尾空白；
 *  2. 连续空白压成一个 —— 「登录页  改版」与「登录页 改版」是同一句；
 *  3. 全角 → 半角（含全角空格、全角 ASCII 区、全角标点里的括号 / 冒号这一类）；
 *  4. 大小写不敏感 —— 「Login Page」与「login page」。
 *
 * **不做**：编辑距离、词序、同义词、中英文互译、「改版」≈「改造」。
 * 后果是「登录页改版」与「登录界面改造」不会被判成同一件事——这是**故意**的：
 * 误判成同一件会让真正的第二个需求被吞掉（用户提的新需求消失），比多建一张卡严重得多。
 *
 * ## 匹配范围为什么包含草稿与已结项的卡
 *
 * - **草稿要算**：`board_propose_create` 的意义正是「板上还没有这张卡，只想提议」。
 *   若同主题的草稿已经在了，正确回应是「已有 #N 相似草稿」而不是再提议建一张；
 * - **已结项的要算**：结项只是从看板移出（`isClosed`），卡还在 `board.json` 里。
 *   同一件事做完又提一遍，多数是重复，让用户看到「#N 已做过」比静默再建一张有用。
 * - **回收站里的不算**：用户主动丢掉的东西不该挡住新提议。
 */
import { allCards, isClosed, isDiscarded } from './board-store'
import type { BoardKind } from '../../shared/board-protocol'

/**
 * 标题规范化（判重口径）。见文件头的四类归类，**只做这四类**。
 *
 * 实现要点：全角 → 半角必须在压缩空白**之前**，因为全角空格 `\u3000` 压不掉（它不属于 `\s`
 * 的语义范围时会被忽略），先换成半角空格再压缩才干净。
 */
export function normalizeTitleForDup(title: string): string {
  let s = typeof title === 'string' ? title : ''
  /*
   * 全角 ASCII 区（U+FF01–U+FF5E）→ 半角（U+0021–U+007E）：差 0xFEE0。
   * 这一段覆盖了全角的英文字母、数字、括号、冒号、逗号等，是最常见的手输入差异来源。
   */
  s = s.replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  /* 全角空格 → 半角空格（不在上面那一段里，单独换）。 */
  s = s.replace(/\u3000/g, ' ')
  /* 连续空白压成一个，再 trim。顺序不能反：先 trim 再压，中间的连续空白一样要压。 */
  s = s.replace(/\s+/g, ' ').trim()
  return s.toLowerCase()
}

/** 判重命中的那张卡（给界面 / 工具回执用）。 */
export interface DupHit {
  cardId: string
  seq: number
  title: string
  /** 命中时那张卡是不是草稿（回执里「合并还是新建」的语义不同）。 */
  draft: boolean
  /** 命中时那张卡是否已结项（提示「这件事已经做完了」而不是「已有相似草稿」）。 */
  closed: boolean
}

/**
 * 找同一件事已存在的卡。`null` = 没有 → 可以新建 / 可以提议。
 *
 * `projectId` 为空串时按「不限项目」比：`board_create` 那条路上的项目已由
 * `resolveProjectArg(required: true)` 解析成具体 id，所以实际不会走到那个分支；
 * 留它是为了工具层不必为「项目未知」再造一个分支。
 */
export function findDuplicateCard(input: {
  title: string
  kind: BoardKind
  projectId: string
}): DupHit | null {
  const want = normalizeTitleForDup(input.title)
  /* 空标题不判重：「（未命名）」那类空标题互相之间不构成「同一件事」。 */
  if (!want) return null
  /*
   * 遍历**全部**卡，含已结项的：`listCards()` 会过滤掉结项（结项 = 从看板移出），
   * 于是「同一件事去年做过、今年又提」永远判不出重复，而那恰是最容易重复建卡的场景。
   */
  for (const c of allCards()) {
    if (isDiscarded(c)) continue
    if (c.kind !== input.kind) continue
    /* 项目：两边都有值时比；任一侧缺 `projectId`（老卡）时用 `DEFAULT_PROJECT_ID` 口径对齐。 */
    if (input.projectId && (c.projectId ?? 'default') !== input.projectId) continue
    if (normalizeTitleForDup(c.title) !== want) continue
    return { cardId: c.id, seq: c.seq, title: c.title, draft: c.draft === true, closed: isClosed(c) }
  }
  return null
}

/**
 * 判重命中时给**模型/AI 回执用**的一句话（`tools.ts` 的 `dupNote`，进 `content`，面向 AI 不面向用户）。
 *
 * ⚠️ **界面不许调它**：这句话是中文硬编码、只给模型看。用户界面那句提示必须走 i18n 词条
 * （中英同键），由界面按 `seed.dup` / `DisplayBlock.reqcard.dup` 的 `draft` / `closed` 自己选词条
 * ——见 `shared/chat-protocol.ts` 里 `dup` 字段的注释。别让后来人以为界面该调这个函数。
 */
export function dupHintOf(hit: DupHit): string {
  if (hit.closed) return `已有 #${hit.seq}「${hit.title}」已结项，内容看起来是同一件事——是重做还是新建一张？`
  if (hit.draft) return `已有 #${hit.seq}「${hit.title}」是同主题的草稿，合并还是新建？`
  return `已有 #${hit.seq}「${hit.title}」看起来是同一件事，合并还是新建？`
}