/**
 * 左栏归类行的状态副文（#150，值来自 shared 的 `categoryStatus`）。
 *
 * 抽成纯函数是为了让判据能直接 import 验：未完成按「未完成 N 张」；搁置单独计数，不并进未完成；
 * 全部结算写「可结项」，已结项写「已结项」；空归类已有「未拆解」那一行，这里返回空串不重复。
 */
import type { CategoryStatus } from './board-shared'
import { fill } from './shell-common'

/** 与 `useI18n()` 的 `t` 同签名；调用方传进来，纯函数本身不依赖 React。 */
export type Translate = (key: string) => string

export interface CategoryStatusInput extends CategoryStatus {
  /** 归类是否已结项（`categoryStatus` 的 stage 只表示子卡派生状态，结项与否看它）。 */
  closedAt?: number | null
}

export function categoryStatusText(c: CategoryStatusInput, t: Translate): string {
  if (c.total === 0) return ''
  let base: string
  if (c.closedAt != null || c.stage === 'closed') base = t('cf.board.categoryStatusClosed')
  else if (c.stage === 'done') base = t('cf.board.categoryStatusDone')
  else if (c.stage === 'backlog') base = fill(t('cf.board.categoryStatusBacklog'), { n: String(c.open) })
  else if (c.stage === 'in-progress') base = fill(t('cf.board.categoryStatusOpen'), { n: String(c.open) })
  else base = c.open > 0 ? fill(t('cf.board.categoryStatusOpen'), { n: String(c.open) }) : t('cf.board.categoryStatusDone')
  if (c.shelved > 0) {
    base = fill(t('cf.board.categoryStatusJoin'), {
      a: base,
      b: fill(t('cf.board.categoryStatusShelved'), { n: String(c.shelved) })
    })
  }
  return base
}
