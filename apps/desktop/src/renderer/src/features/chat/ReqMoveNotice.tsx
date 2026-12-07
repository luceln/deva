import {
  ArrowRight,
  Info,
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { type ChatBlock } from '../../store/chat'

/* ─────────────────────── E. 状态回刷通知卡 ─────────────────────── */

/**
 * AI 把某张卡挪了列的「事后告知」：一句说清「哪张卡从哪列到哪列」，右侧一个跳转。
 *
 * 形态是**通知**不是待确认，所以没有按钮组，只有一句正文 + 一个「查看卡片」。
 * 用 `.autotaskcard` 骨架但走 `--dismissed` 那种一行紧凑布局（`reqcard__notify` 放开换行）。
 */
export function ReqMoveNotice({
  block,
  onOpenCard
}: {
  block: Extract<ChatBlock, { kind: 'reqmove' }>
  onOpenCard?: (cardId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="autotaskcard autotaskcard--card is-done reqcard--notice">
      <div className="autotaskcard__rows reqcard__notifyrow">
        <span className="reqcard__notifyicon">
          <Info size={15} />
        </span>
        <span className="reqcard__notify">
          {t('cf.board.moveBody')
            .replace('{seq}', String(block.seq))
            .replace('{title}', block.title)
            .replace('{from}', t(`cf.board.col_${block.from}`))
            .replace('{to}', t(`cf.board.col_${block.to}`))}
        </span>
        <button
          className="btn btn--ghost btn--sm reqcard__notifybtn"
          onClick={() => onOpenCard?.(block.cardId)}
        >
          {t('cf.board.moveOpen')} <ArrowRight size={12} />
        </button>
      </div>
    </div>
  )
}
