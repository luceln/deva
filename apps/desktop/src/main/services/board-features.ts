import { randomUUID } from 'crypto'
import {
  type BoardCard,
  type BoardFeaturePoint,
  type BoardFeatureStatus,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { persist, touchClaim, writableCard, writeFailedText, type BoardClaimSource } from './board-store'

/**
 * 看板 · 功能点（主进程）：独立字段的读写 + 从描述正文的一次性迁移。
 *
 * ## 为什么独立成一个文件
 *
 * #29 把功能点从「描述正文里的 `- [ ]`」改成 `BoardCard.features`（用户拍板：描述是叙述，
 * 功能点是结构化字段，两者分开）。这里放三件事，都不该塞进已经很大的 `board-card.ts`：
 *
 *  1. **局部写入口**：`addFeature` / `toggleFeature` / `removeFeature` / `setFeatureText` /
 *     `setFeatureStatus`——全部**按 id** 改数组（不按下标：并发增删下下标会指错条目）；
 *  2. **进度**：`featureProgress`，口径与工作项 `childStats` 一致（`(done + dropped) / total`）；
 *  3. **迁移**：`featuresFromDescription`（纯函数，只算不写）+ `migrateFeaturesIntoFields`
 *     （由 `board-store.ts` 的 `ensureLoaded` 调用，负责备份与落盘）。
 *
 * 依赖方向单向：本文件 → `board-store`（同 `board-decision.ts` / `board-comment.ts`）。
 */

/** 铸一个功能点 id（主进程铸，渲染层传什么都会被忽略）。 */
function newFeatureId(): string {
  /* `fp_<毫秒>_<随机>`：时间在前，人工看文件时顺序可读；随机段防同一毫秒内批量建重号。 */
  return `fp_${Date.now()}_${randomUUID().slice(0, 8)}`
}

/**
 * 从描述正文里找出任务列表（`- [ ]` / `- [x]`），返回**行号 + 文本 + 勾选态**。
 *
 * 只给迁移用。**这是第二份解析实现**——渲染层 `redesign/board-shared.ts` 的 `taskItems`
 * 还在服务「正文里的任务列表」这件过渡期的事（界面改完就删）。两份必须同口径，否则
 * 「界面上看到 3 条、迁移出 2 条」这种对不上账会直接变成用户数据问题。
 * 判据 `.deva/qa/check-feature-points.cjs` 用同一批样例比对两份实现。
 *
 * 规则（与渲染层那份逐条对齐）：
 *  - **围栏代码块里的不认**（``` / ~~~ 内的 `- [ ]` 是示例代码，不是功能点）；
 *  - **行内代码里的不认**（`` `- [ ]` `` 同理）——先剥掉反引号再匹配；
 *  - **缩进的子项也认**（压平成一层，已知副作用：层级信息迁移后丢失，用户接受）；
 *  - 文本取**原始行**去掉列表前缀，保留行内 Markdown。
 */
export function taskItemsInDescription(md: string | undefined): Array<{ line: number; text: string; checked: boolean }> {
  const out: Array<{ line: number; text: string; checked: boolean }> = []
  if (!md) return out
  let inFence = false
  let fenceMark = ''
  md.split(/\r?\n/).forEach((line, lineNo) => {
    const fence = /^\s*(```+|~~~+)/.exec(line)
    if (fence) {
      if (!inFence) {
        inFence = true
        fenceMark = fence[1][0]
      } else if (fence[1][0] === fenceMark) {
        inFence = false
      }
      return
    }
    if (inFence) return
    /* 去掉行内代码再匹配：`- [ ]` 若被反引号包着就是示例文本，不是任务。 */
    const bare = line.replace(/`[^`]*`/g, '')
    const m = /^[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+\S/.exec(bare)
    if (!m) return
    out.push({
      line: lineNo,
      checked: m[1] !== ' ',
      text: line.replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/, '')
    })
  })
  return out
}

/**
 * 功能点进度。**空数组返回 `null`**（调用方据此不显示计数，而不是显示 `0/0`）。
 *
 * 口径与工作项 `childStats` 同：`done + dropped` 算「了结」——「决定不做」也是了结，
 * 否则一张卡只要有一条被废弃就永远到不了 100%。
 */
export function featureProgress(features: readonly BoardFeaturePoint[] | undefined): { done: number; total: number } | null {
  const list = features ?? []
  if (!list.length) return null
  const done = list.filter((f) => f.status === 'done' || f.status === 'dropped').length
  return { done, total: list.length }
}

/** 单行化：功能点是一行一条，文本里混进换行会让渲染与写回分裂成两行。 */
function oneLine(text: string): string {
  return String(text ?? '').replace(/\s*\n\s*/g, ' ').trim()
}

/** 从描述正文抽出来的条目 → 功能点（`checked` 映射成三态里的两档）。 */
export function featuresFromDescription(
  description: string | undefined
): { features: BoardFeaturePoint[]; lines: number[] } {
  const items = taskItemsInDescription(description)
  return {
    features: items.map((it) => ({
      id: newFeatureId(),
      text: oneLine(it.text),
      status: it.checked ? ('done' as const) : ('todo' as const)
    })),
    lines: items.map((it) => it.line)
  }
}

/**
 * 从描述正文里删掉指定行，并把连续空行压成一个；删完没有实际内容 → `undefined`。
 *
 * 为什么按**行号**删而不是按文本删：两条功能点文本可以完全相同（「登录页能打开」写了两遍），
 * 按文本删永远删第一条。行号来自同一次解析，天然区分重复文本。
 *
 * 为什么「删完为空 → undefined」而不是留空串：协议里 `description` 是可选字段，
 * 空串与缺省在界面上都是「没有描述」，但空串会让 `board.json` 里多一行 `"description": ""`，
 * 且 `board_get` 的判断（`description?.trim()`）之外的地方要各自再判空。
 */
export function removeDescriptionLines(description: string, lines: readonly number[]): string | undefined {
  const drop = new Set(lines)
  const kept = description
    .split(/\r?\n/)
    .filter((_, i) => !drop.has(i))
    .join('\n')
    /* 连续空行压成一个（删掉一段列表后常会留下「\n\n\n」）。 */
    .replace(/\n{2,}/g, '\n\n')
    .trim()
  return kept ? kept : undefined
}

/* ── 局部写入口（按 id，不按下标）────────────────────────────────────────────── */

/** 取到可写的卡；失败时把 `writableCard` 的拒绝结果原样返回。 */
function writable(cardId: string): { card: BoardCard } | { reject: BoardWriteResult<BoardCard> } {
  const g = writableCard(cardId)
  return g.card ? { card: g.card } : { reject: g.reject }
}

/** 写盘并组织结果（与 `board-decision.ts` 同一套三态回执）。 */
function commit(card: BoardCard): BoardWriteResult<BoardCard> {
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card }
  }
  return { ok: true, card }
}

/**
 * 加一条功能点。**AI 与人都能加**（这不是「只有人能做的动作」——功能点是需求拆解的一部分，
 * 本次 #29 就是让 AI 把活拆成条目写进来）。
 */
export function addFeature(
  cardId: string,
  text: string,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writable(cardId)
  if ('reject' in g) return g.reject
  const c = g.card
  const t = oneLine(text)
  if (!t) return { ok: false, reason: 'invalid', message: '功能点的内容不能为空' }
  c.features = [...(c.features ?? []), { id: newFeatureId(), text: t, status: 'todo' }]
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '加功能点')
  return commit(c)
}

/** 在数组里按 id 找条目；找不到返回 `undefined`（调用方据此给 `not-found`）。 */
function findFeature(card: BoardCard, featureId: string): { index: number; fp: BoardFeaturePoint } | undefined {
  const index = (card.features ?? []).findIndex((f) => f.id === featureId)
  if (index < 0) return undefined
  return { index, fp: card.features![index] }
}

/** `not-found` 的统一文案（三处写入口共用，避免各自写一句不一样的话）。 */
function notFound(featureId: string): BoardWriteResult<BoardCard> {
  return { ok: false, reason: 'not-found', message: `这张卡上没有这个功能点：${featureId}` }
}

/** 切换一条：`todo` ↔ `done`。`dropped` 不参与切换（废弃是终态，要复活用 `setFeatureStatus`）。 */
export function toggleFeature(cardId: string, featureId: string, claimFrom?: BoardClaimSource): BoardWriteResult<BoardCard> {
  const g = writable(cardId)
  if ('reject' in g) return g.reject
  const c = g.card
  const hit = findFeature(c, featureId)
  if (!hit) return notFound(featureId)
  if (hit.fp.status === 'dropped') {
    /* 不把「废弃」勾成「完成」：那会让「决定不做」变成「做完了」，进度与结项结论都会撒谎。 */
    return { ok: false, reason: 'invalid', message: '这条功能点已标记为「不做」，要恢复请先改状态' }
  }
  c.features![hit.index] = { ...hit.fp, status: hit.fp.status === 'done' ? 'todo' : 'done' }
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '勾功能点')
  return commit(c)
}

/** 删一条（真的从数组移除，不是标废弃）。 */
export function removeFeature(cardId: string, featureId: string, claimFrom?: BoardClaimSource): BoardWriteResult<BoardCard> {
  const g = writable(cardId)
  if ('reject' in g) return g.reject
  const c = g.card
  const hit = findFeature(c, featureId)
  if (!hit) return notFound(featureId)
  c.features = c.features!.filter((f) => f.id !== featureId)
  if (!c.features.length) delete c.features
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '删功能点')
  return commit(c)
}

/** 改一条的文本。 */
export function setFeatureText(
  cardId: string,
  featureId: string,
  text: string,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writable(cardId)
  if ('reject' in g) return g.reject
  const c = g.card
  const hit = findFeature(c, featureId)
  if (!hit) return notFound(featureId)
  const t = oneLine(text)
  if (!t) return { ok: false, reason: 'invalid', message: '功能点的内容不能为空' }
  c.features![hit.index] = { ...hit.fp, text: t }
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '改功能点')
  return commit(c)
}

/**
 * 改一条的状态（三态都能设，含从 `dropped` 复活）。
 *
 * `dropReason` 只在 `dropped` 时保留；设成别的状态时**顺手清掉**——留着会出现
 * 「状态 done 却显示已废弃原因」这种自相矛盾（归一里也是同一个口径）。
 */
export function setFeatureStatus(
  cardId: string,
  featureId: string,
  status: BoardFeatureStatus,
  dropReason?: string,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writable(cardId)
  if ('reject' in g) return g.reject
  const c = g.card
  const hit = findFeature(c, featureId)
  if (!hit) return notFound(featureId)
  if (status !== 'todo' && status !== 'done' && status !== 'dropped') {
    return { ok: false, reason: 'invalid', message: `不是合法的功能点状态：${String(status)}` }
  }
  const reason = status === 'dropped' ? oneLine(dropReason ?? '') : ''
  c.features![hit.index] = {
    id: hit.fp.id,
    text: hit.fp.text,
    status,
    ...(reason ? { dropReason: reason } : {})
  }
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '改功能点状态')
  return commit(c)
}

/**
 * 载入期一次性迁移：把描述正文里的 `- [ ]` 抽成 `features`，并把这些行从描述里删掉。
 *
 * ## 三条准入（四条决策里的「迁移」那条）
 *
 *  - **只在 `features` 缺失或为空时做**：已经有字段就是已经迁过 / 用户新建的，绝不再从描述里抓；
 *  - **描述里真有任务列表才做**：没有就是一张普通卡，不动；
 *  - **`features` 有值但描述里又有 `- [ ]` → 不迁**（用户后来手写进描述的那种）。
 *    这条正是「不覆盖」：宁可留一段没迁的正文，也不把已有字段按正文重算一遍。
 *
 * ## 为什么放在 `ensureLoaded` 而不是 `normalizeCard`
 *
 * `normalizeCard` 是**最纯的归一**（未知 JSON → 协议形状，不写盘）。迁移会改内容、要备份、
 * 要落盘——那是「读变成了写」，混进归一里会让每一处调用 `normalizeCard` 的测试都摸到磁盘。
 *
 * 返回被迁移的卡数（0 表示没有变化，也不落盘、不备份）。
 */
/**
 * 有多少张卡**将要**被迁移（只数不改）。
 *
 * 存在的理由：迁移是**破坏性**的（改写用户已有的描述正文）。`board-store.ts` 要先用它判断
 * 「这次到底有没有活」，**在动内存之前先把 `board.json` 备份好**——备份失败就整个跳过，
 * 绝不在没有备份的情况下改写用户数据。
 */
export function pendingFeatureMigrations(cards: Iterable<BoardCard>): number {
  let n = 0
  for (const c of cards) {
    if (c.features && c.features.length) continue
    if (taskItemsInDescription(c.description).length) n++
  }
  return n
}

export function migrateFeaturesIntoFields(cards: Iterable<BoardCard>): number {
  let changed = 0
  for (const c of cards) {
    if (c.features && c.features.length) continue
    const { features, lines } = featuresFromDescription(c.description)
    if (!features.length) continue
    c.features = features
    const rest = removeDescriptionLines(c.description ?? '', lines)
    if (rest === undefined) delete c.description
    else c.description = rest
    changed++
  }
  return changed
}