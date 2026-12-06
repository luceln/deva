/**
 * 决策候选**批量确认**卡（#28）：把本会话所有 `pending` 的 D 卡（`reqdecision`）收拢成一张卡，
 * 一次勾选、一次确认。
 *
 * ## 为什么是界面聚合，而不是后端批量接口
 *
 * 一次回合可能提 7 条决策候选（7 个独立 `tool_use`），逐条点 7 次是用户最先提的痛点。
 * 但 `chat:resolve-req` **只收一条**（`toolUseId: string`），而且 `resolveReq` 整段同步
 * （`req-resolve.ts` 进窄锁 → 出锁），所以这里逐条 `await` 串行调用就是安全的——
 * 不需要事务，也不需要动主进程或工具契约。
 *
 * ## 复用关系
 *
 * 做法照 `main/services/chat-display.ts` 的 `floatPendingCloseouts`：**把待确认的卡从原位置搬出来、
 * 收拢到最末**，其余块与顺序一概不动。那边搬的是 `reqcloseout`（结项卡，在主进程重建气泡时搬），
 * 这边搬的是 `reqdecision`（决策卡，主进程没有对应逻辑、也不该为此加）。搬到渲染层是因为
 * 它只是**展示顺序**：卡片内容与处置链路都没变，原卡仍按 `block.id` 走同一个 `resolveReq`。
 *
 * 原位置隐藏靠 `DecisionBatchGate`（context 给一组 id），`BlockView` 渲染 D 卡时查这张表。
 * 只有 1 条 pending 时不聚合——单卡原样显示（聚合卡对一条没有意义，还多一次点击）。
 *
 * ## 边界
 *
 * - **默认全选**，可逐条取消；未勾选的保持 pending，不会被动到；
 * - **逐条串行**确认，不并发（并发下错误归属更难看清）；
 * - **逐条报结果**：成功的从列表移除，失败的留在卡里并显示该条的原因（stale / 已确认 / 卡被删）；
 * - 连点两次：`busy` 挡住，已确认的那条后端走幂等拒绝，不重复写；
 * - 通知（`board-notice`）按 session 合并，这里 toast 也**只发一行摘要**，不按条数刷屏。
 */
import { createContext, useContext, useState } from 'react'
import { Check, Gavel, X } from 'lucide-react'
import type { ChatMessage, ChatBlock } from '../../store/chat'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { useChatActions } from '../../store/chat'
import { reqErrorKey } from './RequirementCards'

type ReqDecisionBlock = Extract<ChatBlock, { kind: 'reqdecision' }>

/** 本会话里所有**待确认**的决策候选，按消息流出现顺序（同一 `block.id` 只算一次）。 */
export function pendingDecisionBlocks(messages: ChatMessage[]): ReqDecisionBlock[] {
  const seen = new Set<string>()
  const out: ReqDecisionBlock[] = []
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind !== 'reqdecision') continue
      /* 缺省 = 待确认（终态由边车写 `status`，见 `chat-protocol.ts` 的 DisplayBlock）。 */
      if ((b.status ?? 'pending') !== 'pending') continue
      if (seen.has(b.id)) continue
      seen.add(b.id)
      out.push(b)
    }
  }
  return out
}

/**
 * 聚合口径：**只有 2 条及以上才聚合**。
 * 1 条时聚合卡没有意义（还多一次点击），按原样单卡显示；0 条什么都不出。
 */
export function batchDecisionsOf(messages: ChatMessage[]): ReqDecisionBlock[] {
  const list = pendingDecisionBlocks(messages)
  return list.length > 1 ? list : []
}

/* ── 原位置隐藏 ── */

const NO_IDS: ReadonlySet<string> = new Set()

const HiddenContext = createContext<ReadonlySet<string>>(NO_IDS)

/** 把一批 D 卡的 id 交给子树：这些卡不再原地渲染（它们被搬进聚合卡）。 */
export function DecisionBatchGate({
  ids,
  children
}: {
  ids: ReadonlySet<string>
  children: React.ReactNode
}): React.JSX.Element {
  return <HiddenContext.Provider value={ids}>{children}</HiddenContext.Provider>
}

/** 这张 D 卡是否已被搬进聚合卡。没套 `DecisionBatchGate` 时恒为 false（照常单卡渲染）。 */
export function useDecisionHidden(id: string): boolean {
  return useContext(HiddenContext).has(id)
}

/* ── 聚合卡 ── */

/** `{n}` 模板填空：本仓 i18n 的 `fill` 在 `redesign/`，features 不能反向 import，这里本地替换。 */
function n(template: string, n: number): string {
  return template.replace('{n}', String(n))
}

export function DecisionBatchCard({ decisions }: { decisions: ReqDecisionBlock[] }): React.JSX.Element | null {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  /** 勾选表：**缺省 = 勾上**（默认全选），取消过的才写 `false`，所以新增候选自动是勾上的。 */
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [succeeded, setSucceeded] = useState<ReadonlySet<string>>(NO_IDS)
  const [failed, setFailed] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)

  const rows = decisions.filter((d) => !succeeded.has(d.id))
  const checked = (id: string): boolean => picked[id] ?? true
  const targets = rows.filter((d) => checked(d.id))
  const allChecked = rows.length > 0 && targets.length === rows.length

  /** 一次确认选中项：**逐条串行** `await`（`resolveReq` 整段同步，串行即可，不用事务）。 */
  const confirm = async (): Promise<void> => {
    if (busy || targets.length === 0) return
    setBusy(true)
    const ok: string[] = []
    const errs: Record<string, string> = {}
    for (const d of targets) {
      const res = await resolveReq(d.id, 'accept')
      if (res.ok) ok.push(d.id)
      /* 失败的留在列表里：`stale`（那条候选已不在）/ `no-proposal` / `write-failed` 等，
         优先用后端写好人话的 message，没有才查表。 */
      else errs[d.id] = res.message || t(reqErrorKey(res.error))
    }
    if (ok.length) setSucceeded((prev) => new Set([...prev, ...ok]))
    setFailed((prev) => ({ ...prev, ...errs }))
    setBusy(false)
    /* **一行摘要**：确认 7 条也只弹一次（对应 N 次 enqueue 由 `board-notice` 按 session 合并）。 */
    if (!Object.keys(errs).length) {
      toast.show({ variant: 'success', message: n(t('cf.board.decisionBatchConfirmed'), ok.length) })
    } else {
      toast.show({ variant: 'error', message: n(t('cf.board.decisionBatchFailed'), Object.keys(errs).length) })
    }
  }

  /* 行全清掉（全部成功、或父级把它们都置成终态）后卡片消失。 */
  if (rows.length === 0) return null

  return (
    <div className="autotaskcard autotaskcard--card reqbatch">
      <div className="autotaskcard__chead">
        <Gavel size={15} />
        <span className="autotaskcard__kind">{n(t('cf.board.decisionBatchTitle'), rows.length)}</span>
        <span className="autotaskcard__headacts">
          <button
            className="btn btn--ghost btn--sm autotaskcard__headact"
            disabled={busy}
            onClick={() => {
              const next: Record<string, boolean> = { ...picked }
              for (const d of rows) next[d.id] = !allChecked
              setPicked(next)
            }}
          >
            {allChecked ? t('cf.board.decisionBatchUnselectAll') : t('cf.board.decisionBatchSelectAll')}
          </button>
        </span>
      </div>
      <ul className="reqbatch__list">
        {rows.map((d) => (
          <li key={d.id} className={`reqbatch__row${failed[d.id] ? ' is-failed' : ''}`}>
            <label className="reqbatch__pick">
              <input
                type="checkbox"
                className="reqbatch__box"
                checked={checked(d.id)}
                disabled={busy}
                onChange={() => setPicked((prev) => ({ ...prev, [d.id]: !checked(d.id) }))}
              />
              <span className="reqbatch__card">
                #{d.seq} {d.cardTitle}
              </span>
            </label>
            <span className="reqbatch__concl">{d.conclusion}</span>
            <span className="reqbatch__stage">{t(`cf.board.stage_${d.stage}`)}</span>
            {/* 理由：**空串不画这一行**（不要「理由：」后面空着）。reason 在协议里必有、缺省空串，
                老边车由主进程补空串，所以这里只需要判空。 */}
            {d.reason && (
              <p className="reqbatch__reason">
                <span className="reqbatch__reasonk">{t('cf.board.decisionReasonLabel')}：</span>
                {d.reason}
              </p>
            )}
            {failed[d.id] && <p className="reqbatch__err">{failed[d.id]}</p>}
          </li>
        ))}
      </ul>
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy || targets.length === 0} onClick={() => void confirm()}>
          <Check size={13} /> {n(t('cf.board.decisionBatchConfirm'), targets.length)}
        </button>
        {Object.keys(failed).length > 0 && (
          <span className="reqbatch__failhint">
            <X size={12} /> {n(t('cf.board.decisionBatchKeepTip'), Object.keys(failed).length)}
          </span>
        )}
      </div>
    </div>
  )
}