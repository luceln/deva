import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, GitBranch, Loader2 } from 'lucide-react'
import type { ChatSeed, ChatSeedItem, ChatSeedPreviewResult } from '../../../../shared/chat-protocol'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { useChatActions, useChatState, type ChatBlock } from '../../store/chat'
import { fetchSeedPreview } from './seed-bridge'
import './dispatch-card.css'

/**
 * 派发确认卡：问「新建工作区并带上这段讨论？」，列出要带过去的上下文，可逐条取消。
 *
 * ## 三个入口，一张卡（用户拍板，别拆成多个组件）
 *
 * - **输入框旁「＋ 新工作区」**：点了**直接开**空白会话，不弹这张卡（AC6「随时开」）。
 *   接线在 `Composer` 的 `onDispatch`，与这里无关。
 * - **输入框旁「带讨论新建」**：用户主动点开，`question`/`hint` 用默认文案，`pending: false`。
 * - **模型提议**（`dispatch_request` 事件 → `ChatBlock{kind:'dispatch'}`）：`pending: true`，
 *   用模型给的 `question`/`hint`，两个按钮都必须把结果回给主进程——模型在等，不回就**永久挂住**
 *   （`timedWait` 没有超时，只有中止回合或退出应用才解得开）。
 *
 * ## 复用情况
 *
 * 卡片外形 `msg__mount*`（app.css:3295）、清单行头 `cf-setrow*`（redesign.css:3457）、
 * 计数 `cf-badge`、按钮 `.btn` / `.btn--primary`、风险提示 `cf-setrow__note--warn`
 * 全部是产品既有类。产品没有的只有「可展开清单容器 / 勾选行 / 卡内状态行」三样，
 * 带 `proto-` 前缀，见 `dispatch-card.css`。
 */

/** 卡片形态。 */
type Phase =
  | { kind: 'loading' }
  /** 预览拿不到（主进程未实现 / IPC 抛错）：显式失败，不画空清单（会被读成「没有上下文可带」）。 */
  | { kind: 'loadFailed' }
  | { kind: 'ready'; preview: ChatSeedPreviewResult }
  /** 提交中：两个按钮都禁用，避免连点开出两个工作区。 */
  | { kind: 'submitting' }
  /** 提交失败（磁盘写不动、工作区被占等）：原因原样留着，卡停在可重试态。 */
  | { kind: 'failed'; reason: string }
  | { kind: 'done'; kept: number }

/** 按钮点下后回给主进程的答复形状（null = 先不用）—— 直接用共享类型，别在这儿再声明一份。 */
export type { DispatchResponse } from './seed-bridge'

/**
 * 派发卡「回应」处理器的签名（三参：没有 `sessionId`）。
 *
 * 这是**唯一一份三参定义**；四参版 `DispatchReqHandler` 就紧接在它下面，由它推导。
 * 收敛前同一概念在六处各抄一遍：卡片自己（本文件）、`blocks.tsx`、`ConvMessage.tsx`、
 * `Conversation.tsx`、`store/chat.tsx` 的类型与实现。加参数时漏改任何一处，表现是
 * 「在成员的卡上点按钮，答复回错会话」；jscpd 只报跨文件达阈值的，抄在第三、四个
 * 文件里的残例它看不见——所以只能靠共用一份定义，不能靠判据。
 *
 * 为什么定义在这里而不是 `shared/`：只有 renderer 用得上；也不放 `redesign/`，
 * 因为 `store/chat.tsx` 要用它，而 `store` 反向 import `redesign/` 会成环（`redesign/`
 * 大量 import `store`）。`features/` 从不 import `redesign/`（`features/AGENTS.md` 的
 * 硬约定），所以载体放 features 层最安全——且放在最具体的实现文件里，谁改这个函数
 * 谁就顺手看到签名。
 *
 * `reason` 只在**建会话失败**时传（有值 = 第三态「失败」）。用户点「先不用」传
 * `(key, null)` 不带 reason——带 reason 会被模型当成失败而不是「用户不要」。
 */
export type DispatchRespond = (key: string, newSessionId: string | null, reason?: string) => void

/**
 * 同上的**四参**版本：多一个 `sessionId`，供 `redesign/` 用。
 *
 * 为什么需要两个：`store` 与 `features` 侧答复的是「当前对话」里的卡，第三参之后没有
 * 会话位置；而 `redesign/` 的成员卡可能代表**别的会话**在提问（在主对话里答成员的卡），
 * 答复必须回到那边去，所以要多传一个 `sessionId`。
 *
 * 为什么不重抄参数、而是用 `Parameters<DispatchRespond>` 推导：重抄的话，基础类型加参数时
 * 这里不会跟着变，两处就分叉了——那正是这次收敛要消掉的隐患。推导之后 `DispatchRespond`
 * 一变，凡是还按旧签名赋值的地方当场 typecheck 报错，指到具体行。
 *
 * 定义位置与 `DispatchRespond` 相邻：两者是同一个概念的两个宽度，改一个必然要想到另一个。
 * 下沉到 `features/` 是因为 `store/chat.tsx` 也要用它——`store` 反向 import `redesign/` 会成环，
 * 而 `features/` 从不 import `redesign/`（`features/AGENTS.md` 的硬约定），方向安全。
 *
 * `sessionId` 缺省为当前对话；在主对话里答成员的卡时传成员会话 id。
 */
export type DispatchReqHandler = (...args: [...Parameters<DispatchRespond>, sessionId?: string]) => void

export function DispatchRequestCard({
  block,
  onRespond,
  onClose,
  bare
}: {
  /**
   * 模型提议的那张（来自 `dispatch_request` 事件）。缺省 = 用户自己点开的浮卡。
   * 两种来源共用本组件，区别只在 `block.pending` 与文案取值。
   */
  block?: Extract<ChatBlock, { kind: 'dispatch' }>
  /**
   * 把答复 resolve 回主进程。**模型提议时两个按钮都必须调用**，否则模型会永久挂住
   * （`timedWait` 没有超时，只有中止回合或退出应用才解得开）。
   *
   * 三态语义见 `DispatchRespond` 的类型注释（那是唯一一份定义）。
   */
  onRespond?: DispatchRespond
  /** 收起浮卡（仅用户自己点开的那种需要；模型提议的由主进程答复后转为终态）。 */
  onClose?: () => void
  /** 待处理卡不画卡头（主对话末尾成员胶囊已写明谁在等什么）。 */
  bare?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { currentSessionId } = useChatState()
  const { dispatchSession } = useChatActions()

  /*
   * 模型在等这一段答复吗？
   * - 有 block 且 pending = 模型提议：两个按钮都必须 onRespond，一条都不能漏。
   * - 没有 block（用户自己点开）= 没人在等，按钮只负责收起/建会话。
   */
  const pending = block?.pending === true
  const key = block?.key ?? ''
  /** 卡片是否已定终态（模型提议的卡答复后要停在终态，不能再点第二次）。 */
  const decided = block?.decided !== undefined

  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  /** 被取消掉的条目 id；空集 = 全带（默认全勾）。 */
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set())
  /** 清单默认收起：卡上先只看「带 N 条」这个结论，要逐条挑再展开。 */
  const [listOpen, setListOpen] = useState(false)

  /** 提交时原样带回的 revision。用 ref：只在提交那一刻与主进程对账，进 state 是多余重渲染。 */
  const revisionRef = useRef<number | null>(null)
  /** 最近一次成功拉到的预览：提交以非 stale 原因失败时用它回到可操作态。 */
  const previewRef = useRef<ChatSeedPreviewResult | null>(null)
  /** 卸载后不再 setState（预览与提交都是异步的，用户可能中途切走对话）。 */
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadPreview = useCallback(async (): Promise<void> => {
    setPhase({ kind: 'loading' })
    const preview = await fetchSeedPreview(currentSessionId)
    if (!aliveRef.current) return
    if (!preview) {
      setPhase({ kind: 'loadFailed' })
      return
    }
    revisionRef.current = preview.revision
    previewRef.current = preview
    setPhase({ kind: 'ready', preview })
  }, [currentSessionId])

  // 打开即拉一次。不做轮询：卡只在挑上下文时需要这份数据；期间对话若又长了，
  // 提交时主进程按 revision 发现并让界面重拉（见 submit 的 stale 分支）。
  useEffect(() => {
    // 已定终态的卡不再拉预览：它只显示结果，不该再发只读请求。
    if (decided) return
    void loadPreview()
  }, [loadPreview, decided])

  /*
   * 提交失败后卡仍停在可操作态：清单照常显示（用户能改勾选再试），只多一行失败原因。
   * 所以「能挑上下文」这件事由 `ready` 或 `failed` 都满足。
   */
  const canPick = phase.kind === 'ready' || phase.kind === 'failed'
  const preview = phase.kind === 'ready' ? phase.preview : phase.kind === 'failed' ? previewRef.current : null
  const items = preview?.items ?? []
  const dropped = preview?.droppedCount ?? 0
  const failReason = phase.kind === 'failed' ? phase.reason : null
  const keptCount = useMemo(() => items.filter((it) => !excluded.has(it.id)).length, [items, excluded])

  const toggle = (id: string): void => {
    setExcluded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const submit = (): void => {
    if (decided) return
    if (phase.kind !== 'ready' && phase.kind !== 'failed') return
    const revision = revisionRef.current
    if (revision === null) return
    const seed: ChatSeed = { kind: 'dispatch', sourceSessionId: currentSessionId, excludeIds: [...excluded] }
    const kept = keptCount
    void (async () => {
      setPhase({ kind: 'submitting' })
      const r = await dispatchSession(seed, revision)
      if (!aliveRef.current) return
      if (!r.ok) {
        /*
         * 先判「是不是预览过期」：主进程在 revision 不符时只回一句文案（不带结构化标记），
         * 靠文案匹配会随界面语言失效。所以**重拉一次预览比对 revision**——这是唯一与语言无关、
         * 且与主进程同一判据的辨识方式。不一致 = 勾选期间根会话又跑了一轮，turnIndex 已偏移，
         * 按旧 id 排除会静默排除错条目（用户取消的是第 3 条，实际删掉的是挪位后的另一条）。
         * 此时**不能拿旧 id 静默再提交**：清空勾选、重拉，让用户对着新清单再确认一次。
         */
        const fresh = await fetchSeedPreview(currentSessionId)
        if (!aliveRef.current) return
        if (fresh && fresh.revision !== revision) {
          revisionRef.current = fresh.revision
          previewRef.current = fresh
          setExcluded(new Set())
          setPhase({ kind: 'ready', preview: fresh })
          return
        }
        /*
         * 其余失败（磁盘写不动、工作区被占等）：把主进程给的原因**原样**弹出来，卡停在可重试态。
         *
         * `message` 直接用 `r.error`，与 `mountFocus` 同口径（store/chat.tsx 里那句
         * 「提示直接用主进程给的文案」）——那里的原因已经说清「被谁占着、为什么写不动」，
         * 界面再包一层固定文案只会把具体信息盖掉。用户要能据此判断「换个目录 / 先关掉谁」。
         *
         * **必须回执，而且要带 reason**：模型那边 `timedWait` 没有超时——不回就是永久挂住，
         * 只有中止回合或退出应用才解得开。回 `(key, null)` 不带 reason 会被它当成「用户不要了」，
         * 那是替用户做了拒绝的决定；带 reason 才是第三态「你没建成，原因是这个」。
         */
        if (pending && onRespond) onRespond(key, null, r.error)
        toast.show({ variant: 'warning', message: r.error, duration: 8000 })
        setPhase({ kind: 'failed', reason: r.error })
        return
      }
      // 建成了：先把新会话 id 回给等着的那段循环，再转终态（顺序不能反，模型可能立刻用它）。
      if (pending && onRespond) onRespond(key, r.sessionId)
      setPhase({ kind: 'done', kept })
    })()
  }

  /**
   * 「先不用」。
   *
   * 模型提议时**必须回 declined**——这是任务里点明的「没有点了不回」的那一半：
   * 用户明确不要，模型应立刻知道并继续（而不是挂着等超时）。
   * 用户自己点开的卡没有模型在等，收起来就行。
   */
  const decline = (): void => {
    if (decided) return
    /*
     * **不带 reason**：这是用户主动「不要」，不是「没建成」。
     * 协议里 `reason` 有值 = 失败（第三态），带上它模型会以为派发失败而不是用户拒绝。
     */
    if (pending && onRespond) onRespond(key, null)
    onClose?.()
  }

  /*
   * 模型提议的卡在答复后停在终态：显示结果，不能再点第二次。
   *
   * 四态各显示各的：`declined` 是用户的决定，`failed` 是技术故障（原因原样显示），
   * `aborted` 是回合被中止——三者都「没建成」，但对用户和模型的意义完全不同，
   * 全画成「先不用」等于替用户编了一句他没说过的话。
   */
  if (decided) {
    const state = block?.decided
    const accepted = state === 'accepted'
    const failed = state === 'failed'
    const aborted = state === 'aborted'
    const title = accepted
      ? t('chat.dispatch.doneTitle')
      : failed
        ? t('chat.dispatch.failedTitle')
        : aborted
          ? t('chat.dispatch.abortedTitle')
          : t('chat.dispatch.declinedTitle')
    const badge = accepted
      ? t('chat.tool.completed')
      : failed
        ? t('chat.dispatch.failedBadge')
        : aborted
          ? t('chat.dispatch.abortedBadge')
          : t('chat.dispatch.declined')
    const body = accepted
      ? t('chat.dispatch.doneAccepted')
      : failed
        ? // 原因原样显示（主进程给的具体信息）；没有原因时才回落到固定文案。
          (block?.failReason || t('chat.dispatch.failedBody'))
        : aborted
          ? t('chat.dispatch.abortedBody')
          : t('chat.dispatch.declinedBody')
    return (
      <div className={`msg__mount is-decided${accepted ? ' is-ok' : ''}`}>
        <div className="msg__mount-head">
          <GitBranch size={14} />
          <span className="msg__mount-title">{title}</span>
          <span className={`msg__mount-badge${accepted ? ' msg__mount-badge--ok' : ''}`}>{badge}</span>
        </div>
        {/* 失败原因用本卡专门的橙字行（可换行、12px），与徽标分开——原因是一整句，塞进徽标会挤成一团。 */}
        <div className={`msg__mount-body${failed ? ' proto-dispatch-fail' : ''}`}>
          <span>{body}</span>
        </div>
      </div>
    )
  }

  if (phase.kind === 'done') {
    return (
      <div className="msg__mount is-decided is-ok">
        <div className="msg__mount-head">
          <GitBranch size={14} />
          <span className="msg__mount-title">{t('chat.dispatch.doneTitle')}</span>
          <span className="msg__mount-badge msg__mount-badge--ok">{t('chat.tool.completed')}</span>
        </div>
        <div className="msg__mount-body">
          <span>{phase.kept > 0 ? fill(t('chat.dispatch.doneKept'), phase.kept) : t('chat.dispatch.doneBlank')}</span>
        </div>
        <div className="msg__mount-actions">
          <div className="msg__mount-actions-end">
            <button type="button" className="btn btn--sm" onClick={onClose}>
              {t('cf.close')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  const busy = phase.kind === 'submitting'
  /*
   * 文案取值：模型给了就用模型的（那是它「提一句」的原话），没给用默认。
   * 都是**纯文本**——React 的 {expr} 天然转义，绝不用 dangerouslySetInnerHTML。
   * hint 是必有字段、空串表示不显示（`??` 而非 `||`：空串是模型明确「不用说」的意图）。
   */
  const question = block?.summary ?? t('chat.dispatch.title')
  const hint = block ? block.hint : t('chat.dispatch.sub')

  return (
    <div className="msg__mount">
      {!bare && (
        <div className="msg__mount-head">
          <GitBranch size={14} />
          <span className="msg__mount-title">{question}</span>
        </div>
      )}
      {bare ? (
        <>
          <div className="msg__mount-q">{question}</div>
          {hint && <div className="msg__mount-sub">{hint}</div>}
        </>
      ) : (
        hint && (
          <div className="msg__mount-body">
            <span>{hint}</span>
          </div>
        )
      )}

      {phase.kind === 'loading' && (
        <div className="proto-seed__status">
          <Loader2 size={13} className="proto-seed__spin" />
          <span>{t('chat.dispatch.loading')}</span>
        </div>
      )}

      {phase.kind === 'loadFailed' && (
        <div className="proto-seed__status proto-seed__status--fail">{t('chat.dispatch.loadFailed')}</div>
      )}
      {/*
        提交失败：把主进程给的原因原样显示（它不是固定文案，是「工作区被谁占着 / 磁盘写不动」
        这类具体信息）。与 toast 同时出现——toast 8 秒后消失，而用户可能切走再回来，
        这行留在卡上，重试前还看得到原因。
      */}
      {failReason && <div className="proto-seed__status proto-seed__status--fail">{failReason}</div>}

      {canPick && (
        <div className={`proto-seed${listOpen ? ' is-open' : ''}`}>
          {/*
            折叠头用 button[aria-expanded] 而不是原生 <details>/<summary>：
            后者不继承主题色、cursor 与 --cs 字号缩放（渲染层全库 0 处用它）。
            行内排版复用产品 `.cf-setrow` 三件套。
          */}
          <button
            type="button"
            className="proto-seed__head"
            aria-expanded={listOpen}
            onClick={() => setListOpen((v) => !v)}
          >
            <span className="cf-setrow">
              <span className="cf-setrow__open">
                <span className="cf-setrow__name">
                  <span className="cf-setrow__label">{t('chat.dispatch.ctxLabel')}</span>
                </span>
                <span className="cf-badge">
                  {keptCount > 0 ? fill(t('chat.dispatch.ctxCount'), keptCount) : t('chat.dispatch.ctxNone')}
                </span>
                <ChevronRight size={14} className="cf-setrow__chevron" aria-hidden />
              </span>
            </span>
          </button>

          {listOpen && (
            <ul className="proto-seed__list">
              {items.map((it) => (
                <SeedRow
                  key={it.id}
                  item={it}
                  on={!excluded.has(it.id)}
                  onToggle={() => toggle(it.id)}
                />
              ))}
            </ul>
          )}

          {/*
            droppedCount > 0 必须明说「还有 N 条未列出」——用户拍板的行为，默认全带。
            静默丢会让人在看清单时以为「全在这儿了」。
          */}
          {dropped > 0 && <p className="cf-setrow__note--warn">{fill(t('chat.dispatch.ctxDropped'), dropped)}</p>}
        </div>
      )}

      <div className="msg__mount-actions">
        <div className="msg__mount-actions-end">
          {/*
            「先不用」**永远可点**（即使预览还在 loading 或失败）。
            模型提议时这一颗必须能回 declined——预览拿不到就锁住它，模型会**永久挂住**
            （`timedWait` 无超时，只有中止回合才解得开）。
          */}
          <button type="button" className="btn btn--sm" onClick={decline} disabled={busy}>
            {t('chat.dispatch.skip')}
          </button>
          <button type="button" className="btn btn--sm btn--primary" onClick={submit} disabled={busy || !canPick}>
            {busy ? t('chat.dispatch.submitting') : t('chat.dispatch.go')}
          </button>
        </div>
      </div>
    </div>
  )
}

/** 清单一行：勾选框 + 文本。取消后整行变灰并划掉，看得出「这条不带过去」。 */
function SeedRow({ item, on, onToggle }: {
  item: ChatSeedItem
  on: boolean
  onToggle: () => void
}): React.JSX.Element {
  const id = `seed-${item.id.replace(':', '-')}`
  // fullLength 大于文本长度 = 主进程截断过，行尾补省略号（不靠猜字符数）
  const truncated = item.fullLength > item.text.length
  return (
    <li className={`proto-seed__item${on ? '' : ' is-off'}`}>
      <input id={id} type="checkbox" checked={on} onChange={onToggle} />
      <label htmlFor={id}>
        <span>
          {item.text}
          {truncated ? '…' : ''}
        </span>
      </label>
    </li>
  )
}

/** `{n}` 占位替换（本地一份：`fill` 在 redesign/ 里，features/ 不能反向 import 它）。 */
function fill(s: string, n: number): string {
  return s.split('{n}').join(String(n))
}
