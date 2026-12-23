/**
 * 看板 · 目标卡快照校验（#57「防误挂」的服务层硬门）。
 *
 * ## 它解决什么
 *
 * 之前的写工具只收一个 `cardId`：AI 若把「A 卡的结论」写到 B 卡（记错 id、照抄上一张卡，
 * 或多张卡来回切时张冠李戴），服务层完全拦不住——`writableCard(cardId)` 只查这张卡能不能写，
 * 不查「你以为在写的那张」是不是这张。于是结论、验收、里程碑、提交就挂到了错的卡上，
 * 而界面上看不出任何异常。
 *
 * 现在读卡（`board_get` / `board_list` / `board_search`）会一并给出身份字段（projectId、cardType、
 * parentId、revision）。AI 写回时把这些原样带进 `target`，服务层在这里逐项比对：
 *  - 卡不存在 / 已结项 / 在回收站 → `invalid-target`（根本不该写）；
 *  - project / cardType / parentId 与快照不符 → `invalid-target`（多半是**写错了卡**）；
 *  - `revision` 与快照不符 → `stale`（卡没错，但你读的是旧快照，需要重读）。
 *
 * 两档失败分开，是为了让模型收到不同指令：前者「核对是不是找错卡」，后者「重读再写」。
 *
 * ## 为什么集中在一个纯校验函数里
 *
 * 十几个写入口各写一遍「取卡 + 比 project + 比 revision」必然漂（漏一处 = 那个入口的门形同虚设）。
 * 这里只做**读与比**，不含任何写入——各写入口在动手前调一次即可，写不写、怎么写仍由它们自己负责。
 */
import { effectiveCardType, type BoardCard, type BoardTargetCheck, type BoardTargetSnapshot } from '../../shared/board-protocol'
import { allCards, DEFAULT_PROJECT_ID, getCard, isClosed, isDiscarded } from './board-store'
import { noCardContent } from './board-nocard'

/**
 * 有效 cardType：**与 `board_get` / `closeoutGate` 同一个函数**（`shared/board-protocol.ts`）。
 *
 * 曾经这里写「缺省按 item」，而 `board_get` 对老卡按「有工作项 = 归类」显示，两边打架：
 * 模型照 `board_get` 回传 `category`，这里按 item 比对 → `invalid-target`，那张老卡写不进去。
 * 现在两处都调 `effectiveCardType(card, hasChildren)`，不会再分叉。
 */
function cardTypeOf(c: BoardCard): 'category' | 'item' {
  return effectiveCardType(c, allCards().some((x) => x.parentId === c.id))
}

/** 有效 projectId：空按 `DEFAULT_PROJECT_ID`（协议约定：多项目之前建的卡都属于默认项目）。 */
export function effectiveProjectId(c: BoardCard): string {
  return c.projectId && c.projectId.trim() ? c.projectId.trim() : DEFAULT_PROJECT_ID
}

/** 从一张卡构造「满快照」（读卡输出 / 回执里回填 target 用，保证读与写用同一套口径）。 */
export function snapshotOf(c: BoardCard): Required<Pick<BoardTargetSnapshot, 'cardId' | 'projectId' | 'cardType' | 'parentId' | 'revision'>> {
  return {
    cardId: c.id,
    projectId: effectiveProjectId(c),
    cardType: cardTypeOf(c),
    parentId: c.parentId && c.parentId.trim() ? c.parentId.trim() : null,
    revision: c.revision ?? 0
  }
}

/**
 * 「直接用这份最新 target 重试」里的可粘贴片段（`target: {...}`，#92）。
 *
 * 两个调用点共用：`assertBoardTarget` 的 stale 拒写文案、以及 `tools.ts` 写成功回执里的
 * `revisionHint`。两处必须同构，否则模型看到的「照抄重试」和「接着写」两种提示格式会打架。
 *
 * **为什么不再说「内容不必重读」**：revision 变了恰恰说明别人刚写过这张卡，内容 / 字段可能已经变了
 * （例如别人刚补了一条「方案改了，别按旧方案写」的评论）；让模型「不必重读」有风险。这里只给可粘贴的
 * target，要据最新内容判断时仍应 `board_get`。
 */
export function targetRetryHint(card: BoardCard): string {
  return `target: ${JSON.stringify(snapshotOf(card))}`
}

/**
 * 校验 AI 带来的目标快照。返回 `{ ok:true }` 才允许写。
 *
 * **宽容只在「快照没给某个字段」时**：老调用点 / 内部写若不传 projectId / cardType / parentId / revision，
 * 那几项就不比（只查存在 / 未结项 / 未回收）。一旦给了就严格比——这样既能挡住误挂，又不破坏既有调用。
 */
export function assertBoardTarget(target: BoardTargetSnapshot | undefined | null): BoardTargetCheck {
  if (!target || typeof target !== 'object' || typeof target.cardId !== 'string' || !target.cardId.trim()) {
    return { ok: false, reason: 'invalid-target', message: '缺少目标卡快照（target.cardId），无法确认要写的是哪张卡' }
  }
  const c = getCard(target.cardId)
  /* 快照语义（`invalid-target` / `stale`）保持原样；这里只把「卡真的不存在」的文案接上统一的下一步。 */
  if (!c) return { ok: false, reason: 'invalid-target', message: noCardContent(target.cardId) }
  if (isClosed(c)) {
    return { ok: false, reason: 'invalid-target', message: `卡 #${c.seq} 已结项，不能再写` }
  }
  if (isDiscarded(c)) {
    return { ok: false, reason: 'invalid-target', message: `卡 #${c.seq} 在回收站里，先恢复再写` }
  }
  if (target.projectId !== undefined && target.projectId !== null && target.projectId !== '') {
    if (target.projectId !== effectiveProjectId(c)) {
      return {
        ok: false,
        reason: 'invalid-target',
        message: `目标项目不符：快照是 ${target.projectId}，这张卡实际属于 ${effectiveProjectId(c)}——确认是不是找错了卡`
      }
    }
  }
  if (target.cardType !== undefined && target.cardType !== null) {
    const actualType = cardTypeOf(c)
    if (target.cardType !== actualType) {
      return {
        ok: false,
        reason: 'invalid-target',
        message: `卡类型不符：快照是 ${target.cardType}，这张卡实际是 ${actualType}`
      }
    }
  }
  if (target.parentId !== undefined) {
    const want = typeof target.parentId === 'string' && target.parentId.trim() ? target.parentId.trim() : null
    const actual = c.parentId && c.parentId.trim() ? c.parentId.trim() : null
    if (want !== actual) {
      return {
        ok: false,
        reason: 'invalid-target',
        message: `归类不符：快照是 ${want ?? '（顶层卡）'}，这张卡实际是 ${actual ?? '（顶层卡）'}`
      }
    }
  }
  if (target.revision !== undefined && target.revision !== null) {
    const actual = c.revision ?? 0
    const want = typeof target.revision === 'number' && Number.isFinite(target.revision) ? target.revision : 0
    if (want !== actual) {
      return {
        ok: false,
        reason: 'stale',
        message:
          `这张卡已被改动（快照 revision ${want}，实际 ${actual}）：` +
          `请直接用 ${targetRetryHint(c)} 重试（若还要据最新内容判断，先 board_get）`
      }
    }
  }
  return { ok: true }
}
