/**
 * 看板各屏共用的常量与纯函数（PC 渲染层入口）。
 *
 * 纯逻辑本体已搬到 `shared/board-shared-logic.ts`（手机端也要用同一份口径）；
 * 这里只转导出，外加依赖 `lucide-react` 的列空态图标表。调用点一行不改。
 */
import type { LucideIcon } from 'lucide-react'
import { Inbox, MessageCircleQuestion, ClipboardList, Hammer, CircleSlash } from 'lucide-react'
import type { RendererColumn } from '../../../shared/board-shared-logic'

export * from '../../../shared/board-shared-logic'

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
