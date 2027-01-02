import type {
  BoardAcceptanceCriterion,
  BoardAcceptanceCriterionInput,
  BoardAcceptanceInput,
  BoardAcceptanceVerify
} from '../../shared/board-protocol'
import {
  acceptanceNumberOf,
  criterionTextHash,
  normalizeAcceptance,
  normalizeAcceptanceVerify,
  ACCEPTANCE_ID_PREFIX
} from './board-gates'

/**
 * 看板 · 验收项的写侧合并（#235）：`board_update` / `updateCard` 的 `acceptance` 分支唯一实现。
 *
 * ## 为什么单独一个文件
 *
 * `board-card.ts` 已过 800 行（项目约定：超了就新逻辑另起模块），而「按编号合并 + 逐项校验
 * + 分配新编号」这段本身自成一件事、可以独立测。`updateCard` 里只调 `applyAcceptanceUpdate`，
 * 拿到 `next` 写回（空就是删键）。
 *
 * ## 入参数组 = 新的完整清单（按 id 合并，不是整体覆盖）
 *
 * - **不带 `id`** 的条目 = 新增：编号从卡上的**高水位** `acceptanceSeq` + 1 起分配（`AC-<seq+1>`），
 *   **不复用空号**——删了 AC-2 / 删了末号 / 清空过，新条目都拿没发过的号（编号是证据的挂靠点，
 *   复用会让旧证据认错条目）；
 * - **带 `id`** 的条目 = 改卡上已存在的那一条，**只改传了的字段**（退休只带 `id` + `retired: true` 就够，
 *   文字 / 绑定原样保留）；
 * - 数组里没列出的旧编号 = 删掉（号留空不复用，高水位不降）；
 * - `retired: true` 的条目**保留在数组里**（留痕），照样占编号，但不再算数、不再收新证据。
 *
 * ## 两个哈希由服务端写（不接受调用方传）
 *
 * - 当前文字哈希（`criterionTextHash(text)`）不落盘，比较时现算；
 * - `reviewedTextHash`：新建条目 = 当前文字哈希（新建即已复核）；`reviewed: true` = 当前文字哈希
 *   （确认复核）；否则沿用上一条的 `reviewedTextHash`——改了文字而没复核，它不动，该条自然进 `suspect`。
 *   老条目（没有复核记录）第一次被写到时：文字没变按「已复核」补上，文字变了记旧文字哈希（新文字待复核）。
 *
 * ## 为什么空 text 是 `invalid` 而不是静默丢掉
 *
 * 旧实现 `.map(trim).filter(Boolean)` 会悄悄少一条：模型以为写了 3 条、落盘只有 2 条，
 * 编号也对不上。所以逐条校验、指明第几条，由调用方决定要不要重发。
 */
export type AcceptanceUpdateResult =
  | { ok: true; next: BoardAcceptanceCriterion[]; seq: number }
  | { ok: false; message: string }

function invalidAt(n: number, why: string): { ok: false; message: string } {
  return { ok: false, message: `acceptance 第 ${n} 条：${why}` }
}

/** 现存条目的最大编号（`AC-7` → 7）；空卡 / 没有数字编号返回 0。 */
function maxAcceptanceNumber(existing: readonly BoardAcceptanceCriterion[]): number {
  return existing.reduce((m, x) => Math.max(m, acceptanceNumberOf(x.id)), 0)
}

/**
 * 把 `input`（新形态对象或老调用方的纯文字数组）合并到卡上现有的 `existingRaw` 上，返回新的完整清单
 * 与新的高水位 `seq`（调用方写回 `card.acceptanceSeq`）。纯函数：不改入参，不读盘。
 * 空数组 / `null` 的清空由调用方处理（这里只吃非空数组）。
 *
 * `seqBase` = 卡上的高水位（`acceptanceSeqOf(card)`，含证据里出现过的 `criterionId`）。
 */
export function applyAcceptanceUpdate(
  existingRaw: unknown,
  input: readonly BoardAcceptanceInput[],
  seqBase = 0
): AcceptanceUpdateResult {
  const existing = normalizeAcceptance(existingRaw)
  const byId = new Map(existing.map((x) => [x.id, x]))
  let seq = Math.max(Number.isFinite(seqBase) && seqBase > 0 ? Math.floor(seqBase) : 0, maxAcceptanceNumber(existing))
  let nextNum = seq + 1
  const seen = new Set<string>()
  const next: BoardAcceptanceCriterion[] = []

  for (let i = 0; i < input.length; i++) {
    const n = i + 1
    const raw = input[i]
    let obj: BoardAcceptanceCriterionInput
    if (typeof raw === 'string') obj = { text: raw }
    else if (raw && typeof raw === 'object' && !Array.isArray(raw)) obj = raw as BoardAcceptanceCriterionInput
    else return invalidAt(n, '必须是对象或字符串')

    const idRaw = typeof obj.id === 'string' ? obj.id.trim() : ''
    let id: string
    let base: BoardAcceptanceCriterion | undefined
    if (idRaw) {
      if (seen.has(idRaw)) return invalidAt(n, `id "${idRaw}" 重复了（前面已经有一条用它）`)
      base = byId.get(idRaw)
      if (!base) {
        const have = existing.map((x) => x.id).join('、') || '（这张卡上还没有验收项）'
        return invalidAt(n, `id "${idRaw}" 不在卡上（现有：${have}）；带 id 只能改已有条目，新增请不要带 id`)
      }
      id = idRaw
    } else {
      id = `${ACCEPTANCE_ID_PREFIX}${nextNum}`
      nextNum += 1
    }
    seen.add(id)
    seq = Math.max(seq, acceptanceNumberOf(id))

    let text: string
    if (obj.text !== undefined) {
      if (typeof obj.text !== 'string') return invalidAt(n, 'text 必须是字符串')
      text = obj.text.trim()
      if (!text) return invalidAt(n, 'text 不能为空')
    } else if (base) {
      text = base.text
    } else {
      return invalidAt(n, '新增一条必须给 text（这条标准是什么）')
    }

    let verify: BoardAcceptanceVerify[] | undefined
    if (obj.verify !== undefined) {
      if (obj.verify === null) verify = undefined
      else if (!Array.isArray(obj.verify)) return invalidAt(n, 'verify 必须是数组（或 null 清除绑定）')
      else {
        const cleaned: BoardAcceptanceVerify[] = []
        for (let k = 0; k < obj.verify.length; k++) {
          const v = normalizeAcceptanceVerify(obj.verify[k])
          if (!v) {
            return invalidAt(
              n,
              `verify 第 ${k + 1} 项不合法：kind 只认 command / manual；command 的 command 不能为空、manual 的 note 不能为空`
            )
          }
          cleaned.push(v)
        }
        verify = cleaned.length ? cleaned : undefined
      }
    } else {
      verify = base?.verify
    }

    if (obj.reviewed !== undefined && typeof obj.reviewed !== 'boolean') {
      return invalidAt(n, 'reviewed 必须是 true / false')
    }

    const textHash = criterionTextHash(text)
    let reviewedTextHash: string
    if (obj.reviewed === true) reviewedTextHash = textHash
    else if (base?.reviewedTextHash) reviewedTextHash = base.reviewedTextHash
    else if (base) reviewedTextHash = text === base.text ? textHash : criterionTextHash(base.text)
    else reviewedTextHash = textHash

    let retired: boolean | undefined
    if (obj.retired !== undefined) {
      if (typeof obj.retired !== 'boolean') return invalidAt(n, 'retired 必须是 true / false')
      retired = obj.retired
    } else {
      retired = base?.retired
    }

    next.push({
      id,
      text,
      ...(verify && verify.length ? { verify } : {}),
      reviewedTextHash,
      ...(retired ? { retired: true } : {})
    })
  }
  return { ok: true, next, seq }
}
