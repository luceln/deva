/**
 * 卡详情的「验收标准」只读区（#100；#235 起每条带稳定编号 `AC-n`）。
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
 * ## 条目形态（统一走 `acceptanceItems`）
 *
 * `acceptanceItems(card)` 把老 `string[]` 与新 `{ id, text, verify?, retired? }[]` 归一成同一种条目数组
 * （老卡按序补 `AC-1..n`），渲染与门禁读的是同一份：
 * - 每条前缀是编号 `AC-n`（等宽小字）。**写清楚是 `AC-n` 而不是行号**：编号是条目身份，
 *   删掉一条不会让后面的重新编号、也不会和别处的记录对不上；
 * - 有 `verify` 就另起一行小字：`command` 给命令文本（等宽、可折行），`manual` 给「手动：note」；
 * - `retired`（已退役，保留留痕）标一枚 `.cf-badge` 的「已退役」，文字降一档对比度（`--fg-muted`，
 *   与功能点的 `is-done` / `is-dropped` 同一个取色理由：13px 正文压到 `--fg-subtle` 读不清）；
 * - **待复核**（文字改过、`reviewedTextHash` 与当前文字哈希对不上）标一枚 `.cf-badge.bd__acreview`
 *   的「待复核」（warning 色，同 `.bd__cblocking`）。判定走 shared 的 `criterionNeedsReview`，不自己
 *   再算一份哈希；退役条不标（门里 `evidenceStateOf` 先看 `retired` 再看 `suspect`，已退役的条目
 *   不再是任何一条证据的依据，标「待复核」只会让人去复核一条已经不用的条目）；
 * - 空条目时整块不渲染（老卡没有就是没有，不摆一个空标题占位）。
 *
 * ## 样式从哪来
 *
 * 区块外壳用 `.bd__dsec` / `.bd__dsechd`（与描述、功能点同一套），条目列表复用结项面板的
 * `.bd__closedlist` / `.bd__closeditem`（只读 bullet 清单）；编号、验证方式与退役态只加
 * `bd__ac*` 一族修饰（在 `board.css`），内容仍走既有 token，不写死色值。
 */
import type { BoardCard } from '../../../shared/board-protocol'
import { acceptanceItems, criterionNeedsReview } from '../../../shared/board-gates'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'

export function BoardCardAcceptance({ card }: { card: BoardCard }): React.JSX.Element | null {
  const { t } = useI18n()
  /* 与门禁 / 主进程同一份归一：老 `string[]` 在这里拿到补好的 `AC-1..n`。 */
  const items = acceptanceItems(card)
  if (items.length === 0) return null
  return (
    <section className="bd__dsec" aria-label={t('cf.board.acceptanceTitle')}>
      <h2 className="bd__dsechd">{t('cf.board.acceptanceTitle')}</h2>
      <ul className="bd__closedlist">
        {items.map((item) => {
          const needsReview = !item.retired && criterionNeedsReview(item)
          return (
            <li key={item.id} className={item.retired ? 'bd__closeditem bd__ac is-retired' : 'bd__closeditem bd__ac'}>
              <div className="bd__acline">
                <span className="bd__acid">{item.id}</span>
                <span className="bd__actext">{item.text}</span>
                {item.retired && <span className="cf-badge">{t('cf.board.acceptanceRetired')}</span>}
                {needsReview && <span className="cf-badge bd__acreview">{t('cf.board.acceptanceNeedsReview')}</span>}
              </div>
              {item.verify && item.verify.length > 0 && (
                <div className="bd__acverifies">
                  {item.verify.map((v, i) => (
                    <div key={i} className="bd__acverify">
                      {v.kind === 'command' ? (
                        <>
                          <code className="bd__accmd" title={v.command}>
                            {v.command}
                          </code>
                          {v.note && <span className="bd__acnote">{v.note}</span>}
                        </>
                      ) : (
                        <span className="bd__acnote">{fill(t('cf.board.acceptanceManual'), { note: v.note })}</span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </section>
  )
}
