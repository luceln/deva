import { useState } from 'react'
import { Check, Telescope } from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { type ChatBlock, useChatActions } from '../../store/chat'
import { fillVars, reqErrorKey, DoneCardHead, PendingCardHead } from './req-cards-shared'

/* ─────────────────────── I. 联网调研确认卡（#106） ─────────────────────── */

/**
 * I. 联网调研确认卡：AI 调 `knowledge_brief` 在本地只查到一部分，提议联网补缺口，等你同意。
 *
 * ## 字段与状态
 *
 * 种子与显示块共有 `query`（要回答的问题）/ `found`（本地查到什么，一句话）/ `gaps`
 * （还缺什么）/ `queries`（拟查的问题）/ `maxRounds`（轮数上限，默认 2、上限 3）；
 * 显示块另带 `id` / `status` / `error`。
 *
 * 终态直接由 `block.status` 派生：`accepted` = 已同意联网（AI 下一轮带
 * `networkApproved: true` 再调 `knowledge_brief`）、`rejected` = 已取消（不做网络调研）。
 *
 * ## 按钮
 *
 * 「同意联网」→ `resolveReq(id, 'accept')`、「取消」→ `resolveReq(id, 'cancel')`。
 * 只在正向动作上弹成功 toast（同 B/C/F/H 卡）。
 *
 * ## 卡面
 *
 * 骨架沿用 `.autotaskcard*`：卡头标题是 `query`（这张卡要回答的问题），摘要行是本地查到的
 * 那一句；缺口 / 拟查问题 / 轮数上限收进展开区，不展开也能看到结论与按钮。
 */
export function ReqResearchCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqresearch' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  const status: 'pending' | 'accepted' | 'rejected' =
    block.status === 'accepted' ? 'accepted' : block.status === 'rejected' ? 'rejected' : 'pending'
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /** 详情默认收起（#50 第二步：默认只露本地查到什么 + 按钮，缺口 / 拟查问题 / 轮数收进展开态）。 */
  const [detailOpen, setDetailOpen] = useState(false)

  const foundText = block.found.trim() || t('cf.board.researchFoundEmpty')

  /** 处置：`decision` 是后端 `ReqDecision` 的 I 卡取值（`accept` / `cancel`）。 */
  const decide = async (decision: 'accept' | 'cancel'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, decision)
    setBusy(false)
    if (res.ok) {
      /* 取消不弹 toast：卡片自己会切到「已取消，未做网络调研」灰态（同 B/C/F/H 卡）。 */
      if (decision === 'accept') toast.show({ variant: 'success', message: t('cf.board.researchDone') })
      return
    }
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  if (status === 'rejected') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <Telescope size={16} />
        </span>
        <span className="autotaskcard__done-text">{t('cf.board.researchCanceled')}</span>
      </div>
    )
  }

  if (status === 'accepted') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <DoneCardHead
          icon={<Telescope size={15} />}
          kindLabel={t('cf.board.researchKind')}
          title={block.query}
          doneLabel={t('cf.board.researchDone')}
        />
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.researchRowFound')}</span>
          <span className="autotaskcard__v reqcard__prewrap">{foundText}</span>
        </div>
      </div>
    )
  }

  /** 待确认态的就地失败原因：本地刚失败的 `err` 优先，其次重建带回来的 `block.error`。 */
  const shownErr = err ?? block.error ?? null

  return (
    <div className="autotaskcard autotaskcard--card">
      <PendingCardHead
        icon={<Telescope size={15} />}
        kindLabel={t('cf.board.researchKind')}
        title={block.query}
        detailOpen={detailOpen}
        onToggle={() => setDetailOpen((v) => !v)}
      />
      <div className="autotaskcard__rows">
        <span className="autotaskcard__k">{t('cf.board.researchRowFound')}</span>
        <span className="autotaskcard__v reqcard__prewrap">{foundText}</span>
      </div>
      <div className="reqcard__detail" hidden={!detailOpen}>
        <div className="autotaskcard__rows">
          {block.gaps.length > 0 && (
            <>
              <span className="autotaskcard__k">{t('cf.board.researchRowGaps')}</span>
              <div className="autotaskcard__v">
                <ul className="reqcard__list">
                  {block.gaps.map((g, i) => (
                    <li className="reqcard__prewrap" key={`gap-${i}`}>
                      {g}
                    </li>
                  ))}
                </ul>
              </div>
            </>
          )}
          {block.queries.length > 0 && (
            <>
              <span className="autotaskcard__k">{t('cf.board.researchRowQueries')}</span>
              <div className="autotaskcard__v">
                <ul className="reqcard__list">
                  {block.queries.map((q, i) => (
                    <li className="reqcard__prewrap" key={`query-${i}`}>
                      {q}
                    </li>
                  ))}
                </ul>
              </div>
            </>
          )}
          <span className="autotaskcard__k">{t('cf.board.researchRowRounds')}</span>
          <span className="autotaskcard__v">
            {fillVars(t('cf.board.researchRoundsValue'), { n: String(block.maxRounds) })}
          </span>
        </div>
      </div>
      {shownErr && <p className="reqcard__hint reqcard__hint--inset">{shownErr}</p>}
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy} onClick={() => void decide('cancel')}>
          {t('cf.board.researchCancel')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void decide('accept')}>
          <Check size={13} /> {t('cf.board.researchAccept')}
        </button>
      </div>
    </div>
  )
}
