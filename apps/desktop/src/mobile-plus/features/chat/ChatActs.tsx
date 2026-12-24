import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronLeft,
  ChevronRight,
  History,
  ListMinus,
  Minimize2,
  RotateCcw,
  SquareTerminal,
  Undo2,
  UndoDot
} from 'lucide-react'
import type {
  CompactStatus,
  RewindAction,
  RewindFile,
  RewindMode,
  RewindPreview,
  RewindStatus,
  RewindTurnStat
} from '../../../shared/chat-protocol'
import type { WebMessage } from '../../../shared/remote-web'
import { Sheet } from '../../primitives/Sheet'
import type { PlusChatActApi, PlusChatActOutcome, PlusChatAction } from '../../plus-types'
import { isEn, t, type StrKey } from '../../strings'
import { subscribeChatActs } from './chat-acts-open'

/**
 * #121 会话操作（`plus_chat_act` 七动作的移动端入口）：
 *  撤回（withdraw）/ 压缩（compact）/ 回滚（rewind-list → rewind-preview → rewind-apply / rewind-undo）/
 *  多选删除（delete-turns）。
 *
 * 入口在对话页标题栏右侧（`headerExtra`，原版「更多」按钮之前）的一个图标按钮，点开底部弹层（`Sheet` 原生 dialog）：
 *  - 菜单屏：四个动作各一行（手机上没有右键菜单，回滚 / 删轮从轮次列表里选，够「按轮」的粒度）；
 *  - 回滚：列表屏（新轮在上，可「撤销上次回滚」）→ 详情屏（将被撤回的文件 + 无法撤销的命令 + 三种恢复方式），
 *    与电脑端 `RewindModal` 同一套信息与操作顺序；
 *  - 删除：按轮多选（勾选 → 底部「删除选中的 N 条」）。
 *
 * 失败一律**留在当前屏**、把可读原因写在内容上方，按钮保持可点（可重试）；成功才关弹层并让对话页重拉最新一页。
 * 轮次下标与电脑端同源（每遇一条用户消息 +1，0 基）：手机历史只载了后一页时，按 `rewind-list` 的轮数从后往前对齐。
 */

type RewindStats = { turns: RewindTurnStat[]; canUndo: boolean }

type View =
  | { k: 'menu' }
  | { k: 'rewind' }
  | { k: 'rewindDetail'; turn: number }
  | { k: 'delete' }
  | { k: 'withdrawn'; text: string; files: number }

/** 列表里的一轮（与电脑端 `RewindTurnItem` 同构）：turn 与主进程 `turnRanges` 同源（0 基）。 */
interface TurnItem {
  turn: number
  text: string
}

const TURN_TEXT_MAX = 80

/**
 * 取历史里各轮的用户提问摘要（与电脑端 `tocItems` / `promptOf` 同源：每遇 role=user +1，0 基）。
 * 纯附件轮回落到附件名，再空用占位文案。
 */
export function turnItems(messages: WebMessage[]): TurnItem[] {
  const out: TurnItem[] = []
  let turn = -1
  for (const m of messages) {
    if (m.role !== 'user') continue
    turn++
    const raw = (m.text ?? '').replace(/\s+/g, ' ').trim()
    const files = m.attachments?.map((a) => a.name).join(' ') ?? ''
    const full = raw || files || t('rewindTurnUntitled')
    out.push({ turn, text: full.length > TURN_TEXT_MAX ? full.slice(0, TURN_TEXT_MAX) + '…' : full })
  }
  return out
}

export function ChatActs({
  sid,
  act,
  rewind,
  messages,
  onMutated,
  onNotice
}: {
  sid: string
  act: PlusChatActApi
  /** 电脑端声明了 `rewind` 能力：回滚面板与按轮删除（依赖 `rewind-list` 的轮次统计）才可用。 */
  rewind: boolean
  /** 当前会话已载入的历史（`ext.history` 或原版 hist）：轮次摘要与列表行从这里算。 */
  messages: WebMessage[]
  /** 改写了历史（回滚 / 撤销 / 删轮 / 压缩）后重拉最新一页。 */
  onMutated(): void
  /** 一次性结果提示（原版 `.toast`）。 */
  onNotice(text: string, ok?: boolean): void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [view, setView] = useState<View>({ k: 'menu' })
  const [stats, setStats] = useState<RewindStats | null>(null)
  const [statsErr, setStatsErr] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [preview, setPreview] = useState<{ turn: number; data: RewindPreview | null } | null>(null)
  const [force, setForce] = useState<Set<string>>(() => new Set())
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  const call = async (a: PlusChatAction): Promise<PlusChatActOutcome> => {
    try {
      return await act.run(sid, a)
    } catch {
      return { ok: false, error: 'error', message: t('chatActFailed') }
    }
  }

  /**
   * 拉回滚轮次统计（列表屏与删除屏都要：它给出整份会话的轮次总数，用于对齐手机只载了一页时的轮下标）。
   * 每次进屏都重拉（进屏前先把手上那份作废）：改写过历史（回滚 / 撤销 / 删轮 / 压缩）后轮次与可撤销态都变了，
   * 拿旧统计会让删除屏勾到已经错位的轮号。
   */
  const loadStats = async (): Promise<RewindStats | null> => {
    setStats(null)
    setLoading(true)
    setStatsErr(null)
    const out = await call({ k: 'rewind-list' })
    setLoading(false)
    if (!out.ok) {
      setStatsErr(out.message)
      return null
    }
    const d = out.data as Partial<RewindStats> | null
    const clean: RewindStats = { turns: Array.isArray(d?.turns) ? d!.turns : [], canUndo: d?.canUndo === true }
    setStats(clean)
    return clean
  }

  const toRewind = (): void => {
    setView({ k: 'rewind' })
    setErr(null)
    void loadStats()
  }

  const toDelete = (): void => {
    setView({ k: 'delete' })
    setErr(null)
    setSelected(new Set())
    // 无条件重拉：上次进屏留下的 stats 可能已经过期（期间回滚 / 删轮 / 撤销过）。
    void loadStats()
  }

  const openDetail = (turn: number): void => {
    setView({ k: 'rewindDetail', turn })
    setErr(null)
    setForce(new Set())
    setPreview(null)
  }

  // 输入框的 `/rewind` 指令（见 chat-acts-open.ts）：唤出回滚屏，与菜单按钮进同一屏；没有 rewind 能力时忽略。
  // 经 ref 取最新的 toRewind / rewind，订阅只按 sid 建一次。
  const actsRef = useRef({ toRewind, rewind })
  actsRef.current = { toRewind, rewind }
  useEffect(
    () =>
      subscribeChatActs((s, view) => {
        if (s !== sid) return
        if (view === 'rewind') {
          if (!actsRef.current.rewind) return
          actsRef.current.toRewind()
          setOpen(true)
          return
        }
        setView({ k: 'menu' })
        setErr(null)
        setOpen(true)
      }),
    [sid]
  )

  // 详情屏：进屏就取该轮预览（`undefined` 语义用「preview 不是这一轮」表达 = 加载中）。
  const detailTurn = view.k === 'rewindDetail' ? view.turn : -1
  useEffect(() => {
    if (!open || detailTurn < 0) return
    let alive = true
    void call({ k: 'rewind-preview', turn: detailTurn }).then((out) => {
      if (!alive) return
      if (out.ok) setPreview({ turn: detailTurn, data: out.data as RewindPreview })
      else {
        setPreview({ turn: detailTurn, data: null })
        setErr(out.message)
      }
    })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, detailTurn])

  const doCompact = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const out = await call({ k: 'compact' })
    setBusy(false)
    if (!out.ok) {
      setErr(out.message)
      return
    }
    const d = out.data as { status?: CompactStatus; message?: string } | null
    if (d?.status === 'failed') {
      setErr(d.message || t('chatActCompactFailed'))
      return
    }
    if (d?.status === 'none') {
      onNotice(t('chatActCompactNone'), false)
      return
    }
    onNotice(t('chatActCompactDone'), true)
    setStats(null)
    onMutated()
    setOpen(false)
  }

  const doWithdraw = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const out = await call({ k: 'withdraw' })
    setBusy(false)
    if (!out.ok) {
      setErr(out.message)
      return
    }
    const d = out.data as { text?: string; attachments?: unknown[] } | null
    const text = typeof d?.text === 'string' ? d.text : ''
    const files = Array.isArray(d?.attachments) ? d.attachments.length : 0
    if (!text.trim() && files === 0) {
      onNotice(t('chatActWithdrawNone'), false)
      return
    }
    setStats(null)
    onMutated()
    setView({ k: 'withdrawn', text, files })
  }

  const doUndo = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const out = await call({ k: 'rewind-undo' })
    setBusy(false)
    if (!out.ok) {
      setErr(out.message)
      return
    }
    const d = out.data as { restored?: string[]; skipped?: unknown[] } | null
    const restored = Array.isArray(d?.restored) ? d.restored.length : 0
    const skipped = Array.isArray(d?.skipped) ? d.skipped.length : 0
    onNotice(withCount(t('rewindUndone'), restored, skipped), true)
    setStats(null)
    onMutated()
    if (view.k === 'rewind') void loadStats()
    else setOpen(false)
  }

  const doApply = async (mode: RewindMode): Promise<void> => {
    if (busy || view.k !== 'rewindDetail') return
    setBusy(true)
    setErr(null)
    const turn = view.turn
    const out = await call({ k: 'rewind-apply', turn, mode, ...(force.size ? { force: [...force] } : {}) })
    setBusy(false)
    if (!out.ok) {
      setErr(out.message)
      return
    }
    const d = out.data as { ok?: boolean; restored?: string[]; skipped?: unknown[] } | null
    const restored = Array.isArray(d?.restored) ? d.restored.length : 0
    const skipped = Array.isArray(d?.skipped) ? d.skipped.length : 0
    onNotice(withCount(t('rewindDone'), restored, skipped), true)
    setStats(null)
    onMutated()
    setOpen(false)
  }

  const doDelete = async (): Promise<void> => {
    if (busy || !selected.size) return
    setBusy(true)
    setErr(null)
    const turns = [...selected].sort((a, b) => a - b)
    const out = await call({ k: 'delete-turns', turns })
    setBusy(false)
    if (!out.ok) {
      setErr(out.message)
      return
    }
    onNotice(t('chatActDeleteDone', { n: turns.length }), true)
    setStats(null)
    onMutated()
    setOpen(false)
  }

  const close = (): void => {
    setOpen(false)
    setErr(null)
    setStats(null)
    setView({ k: 'menu' })
  }

  const total = stats?.turns.length ?? 0
  const local = useMemo(() => turnItems(messages), [messages])
  // 手机只载了后一页时，本地第 i 轮对应整份会话的第 (total - local.length + i) 轮（本地是后缀）。
  const offset = total > 0 && local.length <= total ? total - local.length : 0
  const textOf = (turn: number): string => local[turn - offset]?.text ?? t('rewindTurnN', { n: String(turn + 1) })

  const title =
    view.k === 'menu'
      ? t('chatActs')
      : view.k === 'rewind'
        ? t('rewindTitle')
        : view.k === 'rewindDetail'
          ? t('rewindDetailHint')
          : view.k === 'delete'
            ? t('chatActDelete')
            : t('chatActWithdraw')

  const toggleForce = (path: string): void =>
    setForce((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })

  const toggleTurn = (turn: number): void =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(turn)) next.delete(turn)
      else next.add(turn)
      return next
    })

  return (
    <>
      <button
        type="button"
        className="ib mx-acts__open"
        aria-label={t('chatActs')}
        aria-haspopup="dialog"
        onClick={() => {
          setView({ k: 'menu' })
          setErr(null)
          setOpen(true)
        }}
      >
        <History size={20} strokeWidth={1.8} />
      </button>
      {open && (
        <Sheet title={title} onClose={close}>
          {err && (
            <div className="mx-acts__err" role="alert">
              {err}
            </div>
          )}
          {view.k === 'menu' && (
            <>
              {rewind && (
                <button type="button" className="mrow mx-acts__row" disabled={busy} onClick={toRewind}>
                  <RotateCcw size={18} aria-hidden />
                  <span className="mrow__name">{t('chatActRewind')}</span>
                  <ChevronRight size={16} className="mx-acts__chev" />
                </button>
              )}
              {rewind && (
                <button type="button" className="mrow mx-acts__row" disabled={busy} onClick={toDelete}>
                  <ListMinus size={18} aria-hidden />
                  <span className="mrow__name">{t('chatActDelete')}</span>
                  <ChevronRight size={16} className="mx-acts__chev" />
                </button>
              )}
              <button type="button" className="mrow mx-acts__row" disabled={busy} onClick={() => void doCompact()}>
                <Minimize2 size={18} aria-hidden />
                <span className="mrow__name">{t('chatActCompact')}</span>
                {busy && <span className="spin" aria-hidden />}
              </button>
              <button type="button" className="mrow mx-acts__row" disabled={busy} onClick={() => void doWithdraw()}>
                <Undo2 size={18} aria-hidden />
                <span className="mrow__name">{t('chatActWithdraw')}</span>
                {busy && <span className="spin" aria-hidden />}
              </button>
            </>
          )}

          {view.k === 'rewind' && (
            <>
              {stats?.canUndo && (
                <button type="button" className="mrow mx-acts__row mx-acts__undo" disabled={busy} onClick={() => void doUndo()}>
                  <UndoDot size={18} aria-hidden />
                  <span className="mrow__name">{t('rewindUndoLast')}</span>
                  {busy && <span className="spin" aria-hidden />}
                </button>
              )}
              <p className="mx-acts__hint">{t('rewindListHint')}</p>
              {loading && !stats ? (
                <div className="mx-acts__wait">{t('rewindLoading')}</div>
              ) : statsErr && !stats ? (
                <div className="mx-acts__retry">
                  <span>{statsErr}</span>
                  <button type="button" className="btn" disabled={loading} onClick={() => void loadStats()}>
                    {t('chatRetry')}
                  </button>
                </div>
              ) : total === 0 ? (
                <div className="mx-acts__wait">{t('rewindEmpty')}</div>
              ) : (
                <div className="mx-acts__list">
                  {[...stats!.turns].reverse().map((st) => (
                    <button key={st.turn} type="button" className="mx-acts__turn" onClick={() => openDetail(st.turn)}>
                      <span className="mx-acts__idx">{st.turn + 1}</span>
                      <span className="mx-acts__text">{textOf(st.turn)}</span>
                      <span className="mx-acts__meta">
                        {st.hasExec && (
                          <span className="mx-acts__exec" title={t('rewindHasExec')} aria-label={t('rewindHasExec')}>
                            <SquareTerminal size={13} aria-hidden />
                          </span>
                        )}
                        {st.fileCount > 0 && (
                          <span className="mx-acts__stat">
                            <span className="mx-acts__add">{`${st.approx ? '~' : ''}+${st.added}`}</span>
                            <span className="mx-acts__del">{`${st.approx ? '~' : ''}−${st.removed}`}</span>
                            <span>{t('rewindFilesN', { n: st.fileCount })}</span>
                          </span>
                        )}
                      </span>
                      <ChevronRight size={14} className="mx-acts__chev" aria-hidden />
                    </button>
                  ))}
                </div>
              )}
            </>
          )}

          {view.k === 'rewindDetail' && (
            <RewindDetailView
              turn={view.turn}
              text={textOf(view.turn)}
              loaded={preview?.turn === view.turn ? preview.data : undefined}
              force={force}
              busy={busy}
              onToggleForce={toggleForce}
              onBack={() => {
                setView({ k: 'rewind' })
                setErr(null)
                if (!stats) void loadStats()
              }}
              onApply={(mode) => void doApply(mode)}
              onRetry={() => openDetail(view.turn)}
            />
          )}

          {view.k === 'delete' && (
            <DeleteView
              total={total}
              local={local}
              textOf={textOf}
              loading={loading && !stats}
              statsErr={statsErr && !stats ? statsErr : null}
              selected={selected}
              busy={busy}
              onToggle={toggleTurn}
              onRetry={() => void loadStats()}
              onDelete={() => void doDelete()}
            />
          )}

          {view.k === 'withdrawn' && (
            <div className="mx-acts__taken">
              {view.text && <div className="mx-acts__taken-text">{view.text}</div>}
              {view.files > 0 && <div className="mx-acts__hint">{t('chatActWithdrawFiles', { n: view.files })}</div>}
              <div className="mx-acts__done">
                {view.text && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      void navigator.clipboard?.writeText(view.text).then(() => onNotice(t('chatActCopied'), true))
                    }}
                  >
                    {t('chatActCopy')}
                  </button>
                )}
                <button type="button" className="btn btn--primary" onClick={close}>
                  {t('chatActSelectDone')}
                </button>
              </div>
            </div>
          )}
        </Sheet>
      )}
    </>
  )
}

/** 回滚文件动作 → 文案键（词与电脑端 `cf.rewind.action.*` 同源，见 `strings.ts` 的 `rewindAction*`）。 */
const ACTION_KEY: Record<RewindAction | 'skip', StrKey> = {
  restore: 'rewindActionRestore',
  delete: 'rewindActionDelete',
  create: 'rewindActionCreate',
  none: 'rewindActionNone',
  skip: 'rewindActionSkip'
}

/** 回滚文件状态 → 文案键（词与电脑端 `cf.rewind.status.*` 同源，见 `strings.ts` 的 `rewindStatus*`）。 */
const STATUS_KEY: Record<Exclude<RewindStatus, 'ok'>, StrKey> = {
  conflict: 'rewindStatusConflict',
  link: 'rewindStatusLink',
  blob_missing: 'rewindStatusBlobMissing',
  too_large: 'rewindStatusTooLarge'
}

/** 「已回滚，恢复了 2 个文件，跳过了 1 个」：有数量才拼，避免「已回滚，」这种空尾。 */
function withCount(head: string, restored: number, skipped: number): string {
  const parts: string[] = []
  if (restored > 0) parts.push(t('rewindRestoredN', { n: restored }))
  if (skipped > 0) parts.push(t('rewindSkippedN', { n: skipped }))
  return parts.length ? [head, ...parts].join(isEn ? ', ' : '，') : head
}

/** 回滚详情屏：将被撤回的文件（动作徽标 + 路径 + 行数 + 冲突勾选）与命令提示 + 三种恢复方式。 */
function RewindDetailView({
  turn,
  text,
  loaded,
  force,
  busy,
  onToggleForce,
  onBack,
  onApply,
  onRetry
}: {
  turn: number
  text: string
  /** undefined = 加载中；null = 该轮已不存在（会话被改写 / 已删）。 */
  loaded: RewindPreview | null | undefined
  force: Set<string>
  busy: boolean
  onToggleForce(path: string): void
  onBack(): void
  onApply(mode: RewindMode): void
  onRetry(): void
}): React.JSX.Element {
  const files = loaded?.files ?? []
  const commands = loaded?.commands?.length ?? 0
  // 全是「无需改动」时仅恢复代码什么也不会做，涉及代码的两个按钮一并收起（同电脑端）。
  const codeable = files.some((f) => f.action !== 'none')
  const ready = loaded !== undefined && loaded !== null
  return (
    <>
      <div className="mx-acts__head">
        <button type="button" className="btn btn--ghost mx-acts__back" onClick={onBack}>
          <ChevronLeft size={14} aria-hidden />
          {t('rewindBack')}
        </button>
        <span className="mx-acts__idx">{turn + 1}</span>
      </div>
      {text && <blockquote className="mx-acts__quote">{text}</blockquote>}
      {loaded === undefined ? (
        <div className="mx-acts__wait">{t('rewindLoading')}</div>
      ) : loaded === null ? (
        <div className="mx-acts__retry">
          <span>{t('rewindBadTurn')}</span>
          <button type="button" className="btn" onClick={onRetry}>
            {t('chatRetry')}
          </button>
        </div>
      ) : (
        <>
          <div className="mx-acts__label">{t('rewindFilesHeading')}</div>
          {files.length === 0 ? (
            <p className="mx-acts__hint">{t('rewindNoFiles')}</p>
          ) : (
            <ul className="mx-acts__files">
              {files.map((f) => (
                <FileRow key={f.path} file={f} forced={force.has(f.path)} onToggle={() => onToggleForce(f.path)} />
              ))}
            </ul>
          )}
          {commands > 0 && (
            <div className="mx-acts__label mx-acts__label--warn">
              <SquareTerminal size={13} aria-hidden />
              {t('rewindCommandsHint', { n: commands })}
            </div>
          )}
        </>
      )}
      <div className="mx-acts__actions">
        {codeable && (
          <button type="button" className="btn" onClick={() => onApply('code')} disabled={busy || !ready}>
            {t('rewindCode')}
          </button>
        )}
        <button
          type="button"
          className={`btn${codeable ? '' : ' btn--primary'}`}
          onClick={() => onApply('conversation')}
          disabled={busy || !ready}
        >
          {t('rewindConversation')}
        </button>
        {codeable && (
          <button type="button" className="btn btn--primary" onClick={() => onApply('both')} disabled={busy || !ready}>
            {busy ? <span className="spin" aria-hidden /> : null}
            {t('rewindBoth')}
          </button>
        )}
      </div>
    </>
  )
}

/** 预览里的一个文件（同电脑端 `FileRow`：动作徽标、路径、行数、非 ok 状态说明与「仍然覆盖」勾选）。 */
function FileRow({ file, forced, onToggle }: { file: RewindFile; forced: boolean; onToggle(): void }): React.JSX.Element {
  // 冲突之外的非 ok 状态主进程一律给 action=none（根本没算动作），徽标显「跳过」而非误导的「无需改动」。
  const blocked = file.status !== 'ok' && file.status !== 'conflict'
  const skipped = blocked || (file.status === 'conflict' && !forced)
  const badge: RewindAction | 'skip' = blocked ? 'skip' : file.action
  return (
    <li className={`mx-acts__file${skipped || file.action === 'none' ? ' is-dim' : ''}`}>
      <div className="mx-acts__fileline">
        <span className={`mx-acts__badge is-${badge}`}>{t(ACTION_KEY[badge])}</span>
        <span className="mx-acts__path">{file.rel}</span>
        {file.action !== 'none' &&
          (file.binary ? (
            <span className="mx-acts__changed">{t('rewindChanged')}</span>
          ) : file.added !== undefined || file.removed !== undefined ? (
            <span className="mx-acts__stat">
              <span className="mx-acts__add">{`${file.approx ? '~' : ''}+${file.added ?? 0}`}</span>
              <span className="mx-acts__del">{`${file.approx ? '~' : ''}−${file.removed ?? 0}`}</span>
            </span>
          ) : null)}
      </div>
      {file.status !== 'ok' && (
        <div className="mx-acts__status">
          <span>{t(STATUS_KEY[file.status])}</span>
          {file.status === 'conflict' && (
            <label className="mx-acts__force">
              <input type="checkbox" checked={forced} onChange={onToggle} />
              {t('rewindForce')}
            </label>
          )}
        </div>
      )}
    </li>
  )
}

/** 删轮屏：按轮多选（每行显示轮号 + 提问摘要），底部「删除选中的 N 条」。 */
function DeleteView({
  total,
  local,
  textOf,
  loading,
  statsErr,
  selected,
  busy,
  onToggle,
  onRetry,
  onDelete
}: {
  total: number
  local: TurnItem[]
  textOf(turn: number): string
  loading: boolean
  statsErr: string | null
  selected: Set<number>
  busy: boolean
  onToggle(turn: number): void
  onRetry(): void
  onDelete(): void
}): React.JSX.Element {
  // 能删的轮：回滚列表给出总轮数时以它为全集（手机只载一页也要对齐绝对轮号）；没拿到前先用本地轮列表。
  const turns =
    total > 0
      ? Array.from({ length: total }, (_, i) => total - 1 - i)
      : local.map((x) => x.turn).reverse()
  return (
    <>
      <p className="mx-acts__hint">{t('chatActDeleteHint')}</p>
      {loading ? (
        <div className="mx-acts__wait">{t('rewindLoading')}</div>
      ) : statsErr ? (
        <div className="mx-acts__retry">
          <span>{statsErr}</span>
          <button type="button" className="btn" onClick={onRetry}>
            {t('chatRetry')}
          </button>
        </div>
      ) : turns.length === 0 ? (
        <div className="mx-acts__wait">{t('rewindEmpty')}</div>
      ) : (
        <>
          <div className="mx-acts__list">
            {turns.map((turn) => {
              const on = selected.has(turn)
              return (
                <button
                  key={turn}
                  type="button"
                  className={`mx-acts__pick${on ? ' is-on' : ''}`}
                  role="checkbox"
                  aria-checked={on}
                  aria-label={`${turn + 1} ${textOf(turn)}`}
                  onClick={() => onToggle(turn)}
                >
                  <span className="mx-acts__check" aria-hidden>
                    {on && <Check size={13} />}
                  </span>
                  <span className="mx-acts__idx">{turn + 1}</span>
                  <span className="mx-acts__text">{textOf(turn)}</span>
                </button>
              )
            })}
          </div>
          <div className="mx-acts__actions">
            <button type="button" className="btn btn--primary" disabled={busy || !selected.size} onClick={onDelete}>
              {busy ? <span className="spin" aria-hidden /> : null}
              {selected.size ? t('chatActDeleteSelected', { n: selected.size }) : t('chatActDeleteNone')}
            </button>
          </div>
        </>
      )}
    </>
  )
}
