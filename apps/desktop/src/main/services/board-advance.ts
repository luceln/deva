/**
 * `advanceCard` —— **所有「向前推进」的唯一写入口**（#51）。
 *
 * 为什么收口成一个函数：`board_move`（AI 工具）、F 卡确认（`resolveAdvance`）、人类拖拽 / 强推
 * 原先各走各的 `setColumn`，校验口径分散。现在三处一律经这里：
 *  1. 逐列硬证据由 `board-gates.ts` 强制判定，不齐时**整体拒绝目标列**，回执带每道门 ✓/✗、
 *     缺口事实与 `maxReachable`，不自动降级；
 *  2. 经过的每一列都追加一条里程碑（纯内存 `appendMilestone`），与换列同一次落盘——不再有
 *     「列变了、时间线没动」或「推两格只记一格」；
 *  3. 人类带缺口强推（`opts.force`）才放行，并把这次缺口写进一条系统记录（`systemNote: 'advance-force'`）；
 *  4. 整段内存改动 + 一次 `persist()` 包在 `board-tx.ts` 的 `transaction()` 里，落盘失败还原
 *     内存 / `revision` / `cardContentHashes` 指纹。
 *
 * 不放开 `setColumn` 的既有 AI 一格限制：本函数对 AI 调用同样拒绝跨格（`forbidden`），
 * 回退 / 取消 / 旧调用仍留在 `setColumn` / `setColumnWithNote`（它们也各自包了 `transaction()`）。
 */
import { randomUUID } from 'node:crypto'
import {
  BOARD_COLUMN_LABEL,
  BOARD_COLUMN_ORDER,
  effectiveCardType,
  type BoardAdvanceGate,
  type BoardAdvancePreview,
  type BoardAdvanceResult,
  type BoardCaller,
  type BoardCard,
  type BoardColumn
} from '../../shared/board-protocol'
import {
  allCards,
  getCard,
  isClosed,
  isDiscarded,
  isHuman,
  persist,
  touchClaim,
  writableCard,
  type BoardClaimSource
} from './board-store'
import { transaction } from './board-tx'
import { gateOpts } from './quality-guard'
import { noCardContent } from './board-nocard'
import { appendMilestone } from './board-milestone'
import { columnMilestoneStage } from './board-card'
import {
  evaluateAdvance,
  evaluateAdvanceTargets,
  formatAdvanceBlockReport,
  gatesBetween
} from './board-gates'

export interface AdvanceCardOpts {
  /** 换列说明（写进经过的每列里程碑的 detail）。 */
  reason?: string
  /** 界面拖拽入口传 true（卡面「手工改列，未确认」用）。 */
  dragged?: boolean
  /** 仅人类可用：证据不齐时仍然推过去，并把缺口写进一条系统记录。 */
  force?: boolean
  claimFrom?: BoardClaimSource
}

/** 归类卡（`effectiveCardType === 'category'`）不占列，不接受列推进。 */
export function isCategoryCard(card: BoardCard): boolean {
  return effectiveCardType(card, allCards().some((c) => c.parentId === card.id)) === 'category'
}

function columnLabel(column: BoardColumn): string {
  return BOARD_COLUMN_LABEL[column] ?? column
}

/**
 * 推进预检（只读，不写盘）：`taskboard:advance-check` 与界面的人类强推确认共用。
 *
 * 返回 `targets`（所有 `> 当前列` 的合法列及逐门结果）与 `maxReachable`；`to` 给了就附带
 * 它的 `gates` 与 `gatesOk`。`ok` 只表示预检本身能做（卡存在、不是归类、目标合法）。
 */
export function advancePreview(cardId: string, to?: BoardColumn): BoardAdvancePreview {
  const card = getCard(cardId)
  if (!card) {
    return { ok: false, gatesOk: false, gates: [], targets: [], maxReachable: null, message: noCardContent(cardId) }
  }
  if (isClosed(card)) {
    return {
      ok: false,
      gatesOk: false,
      from: card.column,
      gates: [],
      targets: [],
      maxReachable: null,
      message: `这张卡已经结项，不能再改`
    }
  }
  if (isDiscarded(card)) {
    return {
      ok: false,
      gatesOk: false,
      from: card.column,
      gates: [],
      targets: [],
      maxReachable: null,
      message: `这张卡在回收站里，先恢复再操作`
    }
  }
  if (isCategoryCard(card)) {
    return {
      ok: false,
      gatesOk: false,
      from: card.column,
      gates: [],
      targets: [],
      maxReachable: null,
      message: `#${card.seq} 是归类卡（不占列），不按列推进；进度由工作项汇总`
    }
  }
  const { targets, maxReachable } = evaluateAdvanceTargets(card, gateOpts())
  if (to === undefined) {
    return { ok: true, gatesOk: false, from: card.column, gates: [], targets, maxReachable }
  }
  const fromIdx = BOARD_COLUMN_ORDER.indexOf(card.column)
  const toIdx = BOARD_COLUMN_ORDER.indexOf(to)
  if (toIdx < 0 || fromIdx < 0 || toIdx <= fromIdx) {
    return {
      ok: false,
      gatesOk: false,
      from: card.column,
      to,
      gates: [],
      targets,
      maxReachable,
      message: `目标列「${String(to)}」不在当前列「${card.column}」之后`
    }
  }
  const gates = gatesBetween(card, to, gateOpts())
  return {
    ok: true,
    gatesOk: gates.length > 0 && gates.every((g) => g.ok),
    from: card.column,
    to,
    gates,
    targets,
    maxReachable
  }
}

export function advanceCard(
  cardId: string,
  target: BoardColumn,
  caller: BoardCaller | undefined,
  opts: AdvanceCardOpts = {}
): BoardAdvanceResult {
  const g = writableCard(cardId)
  if (!g.card) {
    const reject = g.reject as {
      ok: false
      reason: Extract<BoardAdvanceResult, { ok: false }>['reason']
      message?: string
      card?: BoardCard
    }
    return {
      ok: false,
      reason: reject.reason,
      message: reject.message,
      card: reject.card,
      gates: [],
      maxReachable: null
    }
  }
  const c = g.card

  if (isCategoryCard(c)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `#${c.seq} 是归类卡（不占列），不按列推进；进度由工作项汇总`,
      card: c,
      gates: [],
      maxReachable: null
    }
  }

  const fromIdx = BOARD_COLUMN_ORDER.indexOf(c.column)
  const toIdx = BOARD_COLUMN_ORDER.indexOf(target)
  if (toIdx < 0 || fromIdx < 0 || toIdx <= fromIdx) {
    return {
      ok: false,
      reason: 'invalid',
      message: `目标列「${String(target)}」不在当前列「${c.column}」之后（推进只处理向前移动；回退 / 取消走 setColumn）`,
      card: c,
      gates: [],
      maxReachable: c.column
    }
  }

  if (opts.force === true && !isHuman(caller)) {
    return {
      ok: false,
      reason: 'forbidden',
      message: '带缺口强推只有用户本人能决定，AI 不能代做',
      card: c,
      gates: [],
      maxReachable: null
    }
  }

  if (!isHuman(caller) && toIdx - fromIdx > 1) {
    return {
      ok: false,
      reason: 'forbidden',
      message: `AI 往前只能推一格（${c.column} → ${target} 跨了 ${toIdx - fromIdx} 格）；往回不限，跨格往前要用户本人拖或确认`,
      card: c,
      gates: [],
      maxReachable: null
    }
  }

  const check = evaluateAdvance(c, target, gateOpts())
  const forced = !check.ok && opts.force === true && isHuman(caller)
  if (!check.ok && !forced) {
    return {
      ok: false,
      reason: 'invalid',
      message: formatAdvanceBlockReport(target, check),
      card: c,
      gates: check.gates,
      maxReachable: check.maxReachable
    }
  }

  const reason = typeof opts.reason === 'string' ? opts.reason.trim() : ''
  const fallbackDetail = isHuman(caller)
    ? opts.dragged
      ? '用户拖动换列，未附说明'
      : forced
        ? '用户带缺口强推，未附说明'
        : '用户确认推进，未附说明'
    : 'AI 换列，未附说明'

  return transaction(() => {
    const now = Date.now()
    const fromColumn = c.column
    /*
     * 强推缺口记录：先把这次跨了哪些门、各缺什么写进一条系统留痕评论。与换列同一次落盘，
     * 不会出现「推过去了但缺口没记」或反之。`systemNote: 'advance-force'` 是协议值域里的
     * 新成员，界面按系统留痕展示，不参与三段模板校验。
     */
    if (forced) {
      const failed = check.gates.filter((gate) => !gate.ok)
      const bodyLines = [
        `**强推记录**：用户带缺口把 #${c.seq} 从「${columnLabel(fromColumn)}」强推到「${columnLabel(target)}」`,
        ...failed.map((gate) => `- ${gate.column}：${gate.missing.join('；')}`),
        ...(reason ? [`说明：${reason}`] : [])
      ]
      c.comments.push({
        id: randomUUID(),
        authorId: caller?.id ?? 'user',
        authorName: caller?.name ?? '本机用户',
        createdAt: now,
        body: bodyLines.join('\n'),
        systemNote: 'advance-force',
        /* 系统留痕恒记录型（不挡澄清门），与 `addComment` 对 `systemNote` 的口径一致。 */
        blocking: false,
        kind: 'event'
      })
    }

    /* 经过的每一列各补一条里程碑（纯内存追加，不单独写盘 / 广播）。 */
    for (let i = fromIdx + 1; i <= toIdx; i++) {
      const col = BOARD_COLUMN_ORDER[i]
      const stage = columnMilestoneStage(col)
      if (!stage) continue
      appendMilestone(c, {
        stage,
        title: `推进到『${columnLabel(col)}』`,
        detail: reason || fallbackDetail
      })
    }

    c.column = target
    c.enteredColumnAt = now
    c.dragged = opts.dragged === true
    c.updatedAt = now
    touchClaim(c, opts.claimFrom?.sessionId, opts.claimFrom?.personaId, '换列')

    /* 事务内 `persist()` 只标记脏，退出时统一落一次盘；失败由 `transaction()` 回滚并返回 write-failed。 */
    persist()
    return {
      ok: true as const,
      card: c,
      gates: check.gates,
      ...(forced ? { forced: true } : {})
    }
  })
}

/** 推进门拦截结果的合并门清单（给强推确认 / 记录用）。 */
export function failedGates(gates: readonly BoardAdvanceGate[]): BoardAdvanceGate[] {
  return gates.filter((g) => !g.ok)
}
