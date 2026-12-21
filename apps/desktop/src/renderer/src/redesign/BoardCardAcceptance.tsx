/**
 * 卡详情的「验收标准」只读区（#100）。
 *
 * ## 为什么单独一个文件
 *
 * `BoardCardDetail.tsx` 已经 1400 行，远超 AGENTS.md 的 800 行线；这块与功能点区块
 * （`BoardCardFeatures.tsx`）一样自洽（只读展示一个字段），所以单独成文件，由概览的阅读轨道组合。
 *
 * ## 只读，且与「验收」页签分开
 *
 * `card.acceptance` 是「什么算做完」的验收标准（就绪定义用，AI 经 `board_update` 写）；
 * 「验收」页签展示的是 `card.verifications`（跑过什么、结果如何的验收证据，`board_verify` 写）。
 * 两者不是一回事，所以这里**只读**、不放任何写入入口，也不与验收证据混进同一个列表。
 *
 * ## 老卡没有就不显示
 *
 * `acceptance` 是可选字段，老卡没有就是没有：没有非空条目时整块不渲染，不摆一个空标题占位。
 *
 * ## 样式从哪来
 *
 * 一行都不新造：区块外壳用 `.bd__dsec` / `.bd__dsechd`（与描述、功能点同一套），
 * 条目列表复用结项面板的 `.bd__closedlist` / `.bd__closeditem`（只读 bullet 清单）。
 */
import type { BoardCard } from '../../../shared/board-protocol'
import { acceptanceItems } from '../../../shared/board-gates'
import { useI18n } from '../i18n/i18n'

export function BoardCardAcceptance({ card }: { card: BoardCard }): React.JSX.Element | null {
  const { t } = useI18n()
  /* 逐条 trim、去空：与主进程 / 门判定用同一份（`shared/board-gates.ts` 的 `acceptanceItems`）。 */
  const items = acceptanceItems(card)
  if (items.length === 0) return null
  return (
    <section className="bd__dsec" aria-label={t('cf.board.acceptanceTitle')}>
      <h2 className="bd__dsechd">{t('cf.board.acceptanceTitle')}</h2>
      <ul className="bd__closedlist">
        {items.map((text, i) => (
          <li key={i} className="bd__closeditem">
            {text}
          </li>
        ))}
      </ul>
    </section>
  )
}
