import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../i18n/i18n'
import { Modal } from '../components/Modal'
import { useToast } from '../components/ToastProvider'
import { fill } from './shell-common'
import { boardApi } from './board-api'
import { DialogHead } from './DialogHead'
import type { BoardProjectLite } from './BoardProjectPicker'
import './board-project.css'

/**
 * 项目管理弹层：改名 / 归档 / 恢复 / 删除。
 *
 * ## 为什么删除要分两种情况
 *
 * 后端 `deleteProject(id, del?)` 对**有卡**的项目会拒绝无参调用，要求显式声明
 * 那些卡怎么办：`{mode:'archive'}` 归档整个项目（卡不动），或 `{mode:'move', moveTo}` 把卡迁到另一个项目并删项目。
 * 这不是后端多事 —— 静默连卡一起删，用户会以为只是删了个空壳。
 *
 * **无卡的项目不问「卡怎么办」**：那是问一个不存在的问题（「哪些卡？」）。
 * 有卡才弹询问框，无卡走一句普通确认。判据来自 `cards`（上层已有的那张表，
 * 不额外查一次）；就算这份数据过期，后端也会拒绝，用户看到拒绝再重试，
 * 这比每次都问一个空问题好。
 *
 * ## 什么时候会提示「卡号变了」
 *
 * 卡号 `seq` 是**全局唯一**的（`board.ts` 的 `lastSeq` 是模块级单值、`nextSeq()` 全局递增），
 * 所以「删项目时把卡迁到另一个项目」**不会重新编号**——后端 `moved` 里 `from === to` 恒成立。
 * 因此这块提示**只在卡号真的变了时才出现**（界面只取 `from !== to` 的条目），现状下它基本不弹，
 * 删项目后走正常的成功 toast。保留这段逻辑是为了将来若改成「按项目编号」、迁卡会重编号时
 * 它自动生效，那时不用再动这里。
 *
 * 卡号一旦真的变了就是不可逆的：用户嘴里「#3 那张」迁完可能变 #7，之后所有口头引用都对不上。
 * 所以真出现时这块提示**不做成 toast**（一两秒就消失、来不及对新旧号），
 * 做成弹层里一块**留到用户点「知道了」为止**的确认区，清单可反复看。
 *
 * ## 已知限制（#10，本轮不做）
 *
 * 当前项目在**另一个窗口**里被归档/删除时，这里是静默回落到第一个项目、没有提示。
 * 要提示得把 `onChanged` 扩成带事件（谁被删了、当前项目是否受影响），那是改协议；
 * 单用户单机场景下「另一个窗口删了项目」很罕见，先记为已知限制。
 */
export function BoardProjectManage({
  projects,
  currentId,
  cards,
  onClose,
  onChanged
}: {
  /** 全部未归档项目（至少含当前项目）。 */
  projects: BoardProjectLite[]
  currentId: string
  /** 所有卡（只用来判断「这个项目下有没有卡」，不做展示）。
   *  ⚠️ 只要 `projectId` 一个字段：`BoardCard` 现在还没有它（项目的归属字段在主进程
   *  项目功能落地时才加）。用结构类型而不是 `BoardCard[]`，免得这里的类型先于协议往前跑。 */
  cards: ReadonlyArray<{ projectId?: string }>
  onClose: () => void
  /** 任何写操作成功后调，让上层重拉列表并按需回落当前项目。 */
  onChanged: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const [editing, setEditing] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [fail, setFail] = useState<string | null>(null)
  /** 正在问「这个项目的卡怎么办」的那个项目 id。 */
  const [deleting, setDeleting] = useState<string | null>(null)
  /** 刚删的空项目，等一句普通确认（有卡的走 `deleting` 那个询问框）。 */
  const [confirmEmpty, setConfirmEmpty] = useState<BoardProjectLite | null>(null)
  /** 刚迁完的卡号映射 + 目标项目名。空数组 = 没有要提示的。 */
  const [moved, setMoved] = useState<{ to: string; pairs: Array<{ from: number; to: number }> } | null>(
    null
  )
  /**
   * 已归档项目。**弹层自己拉一份**（`listProjects(true)` 再滤出有 `archivedAt` 的），
   * 不用上层传入：
   *
   * 1. 上层的 `projects` 是 `useBoardProjects` 的、**只含未归档**——选择器就该只看到它们。
   *    为了这个弹层把 hook 改成「返回全量再各自过滤」，会让选择器那边多一层过滤义务，
   *    将来漏一处就把已归档项目塞回选择器了。
   * 2. 归档状态只在这个弹层里被修改，就近持有、改完就地重拉，不需要惊动整个看板。
   *
   * 失败（通道未注册等）保持空数组：标题区不显示，比显示「0 个」更诚实。
   */
  const [archived, setArchived] = useState<BoardProjectLite[]>([])

  const loadArchived = useCallback(async (): Promise<void> => {
    try {
      const all = (await boardApi().listProjects(true)) as BoardProjectLite[]
      setArchived(all.filter((p) => p.archivedAt))
    } catch {
      setArchived([])
    }
  }, [])

  useEffect(() => {
    void loadArchived()
  }, [loadArchived])

  /** 这个项目下有几张卡。用来决定删除时走哪个确认。 */
  function cardCount(id: string): number {
    return cards.filter((c) => c.projectId === id).length
  }

  /**
   * 跑一次项目写操作，统一处理忙碌闸门 / 失败提示 / 成功刷新。
   *
   * **抽出来是为了不让四个写操作各抄一遍 `busy` + try/catch + `onChanged`**：
   * 那段骨架在 jscpd 眼里就是重复（第一版就被判了）。更重要的是
   * **「失败要说、成功要刷新」这条规则只写一次**，将来加第五个操作不会漏。
   *
   * ## 失败文案按 `reason` 分开，不搞一刀切
   *
   * 原实现 `ok:false` 一律显示「项目名或目录不合适」。这是错的：
   * 用户点「归档」看到一个**已不存在的项目**时，主进程返回
   * `{ok:false, reason:'not-found', message:'项目不存在：xxx'}`，
   * 界面却让他「改一下项目名再试」—— 方向完全指错，他改十次也没用。
   *
   * 四类分开（`BoardWriteResult` 的 reason 全集）：
   * - `not-found`：项目没了 → 说清「已在别处被删」**并重拉列表**（见下）
   * - `invalid`：这才是名字/目录不合适
   * - `write-failed`：磁盘/权限，与名字无关
   * - `forbidden`：不允许
   *
   * ## 为什么优先用主进程的 `message`
   *
   * 主进程每个失败点都带中文原因（如「项目名重复：xxx」「项目不存在：xxx」），
   * 比界面猜的准。界面这层的文案是**兜底**：拿到 `message` 就把它附在通用文案后面，
   * 拿不到才只显示通用那句。**不吞掉 `message`** —— 吞了之后排查只能翻日志。
   */
  async function runWrite<T extends { ok: boolean }>(
    run: () => Promise<T>
  ): Promise<T | null> {
    if (busy) return null
    setBusy(true)
    setFail(null)
    try {
      const r = await run()
      if (!r.ok) {
        const res = r as { reason?: string; message?: string }
        setFail(failText(res.reason, res.message))
        /* **项目不存在 = 这份列表已陈旧**（项目在别处被删/归档）。
           不只是报个错就完：立刻重拉，否则用户会对着一个点不动的幽灵继续点。
           `onChanged` 是上层的 `reload`，它只取未归档项目——正好把幽灵清掉。 */
        if (res.reason === 'not-found') onChanged()
        return null
      }
      onChanged()
      return r
    } catch {
      setFail(t('cf.board.confirmFailed'))
      return null
    } finally {
      setBusy(false)
    }
  }

  /**
   * `reason` → 一句话。`message` 有就附在后面当细节（见 `runWrite` 注释）。
   *
   * 未知 reason 走 `projectErrUnknown` 而不是 `projectErrInvalid`：
   * 猜成「名字不合适」的代价是用户白改一通；说「没成功」至少不误导。
   */
  function failText(reason?: string, message?: string): string {
    const base =
      reason === 'not-found'
        ? t('cf.board.projectErrNotFound')
        : reason === 'invalid'
          ? t('cf.board.projectErrInvalid')
          : reason === 'write-failed'
            ? t('cf.board.projectErrWriteFailed')
            : reason === 'forbidden'
              ? t('cf.board.projectErrForbidden')
              : t('cf.board.projectErrUnknown')
    return message ? `${base}（${message}）` : base
  }

  /**
   * 恢复一个已归档的项目。
   *
   * **这是「归档」这个按钮的必要配套**：归档后项目从 `listProjects(false)` 消失，
   * 选择器和管理列表都看不到它；没有恢复入口，归档就等于单向陷阱
   * （主进程 `unarchiveProject` 一直是好的，只是界面上没接）。
   */
  async function unarchive(p: BoardProjectLite): Promise<void> {
    const r = await runWrite(() => boardApi().unarchiveProject(p.id))
    if (!r) return
    /* 恢复后要动两份列表：本地的「已归档」分区（项目要从这里消失），
       以及上层的 `projects`（`onChanged` 已调，项目要回到选择器）。 */
    void loadArchived()
    toast.show({
      variant: 'default',
      message: fill(t('cf.board.projectUnarchived'), { name: p.name })
    })
  }

  async function rename(id: string): Promise<void> {
    const next = name.trim()
    if (!next) return
    const r = await runWrite(() => boardApi().updateProject(id, { name: next }))
    if (r) setEditing(null)
  }

  async function archive(id: string): Promise<void> {
    const wasCurrent = id === currentId
    const nameOf = projects.find((p) => p.id === id)?.name ?? id
    /* 切走之后会落到哪个项目：`use-board-projects` 的回落规则是「列表里第一个」，
       所以这里也取第一个「不是被归档的那个」。提前算是因为 `onChanged()` 之后
       `projects` 会少一项，那时再找就晚了。 */
    const nextName = projects.find((p) => p.id !== id)?.name ?? ''
    const r = await runWrite(() => boardApi().archiveProject(id))
    if (!r) return
    /* 弹层里的「已归档」分区是本地一份数据，归档成功后必须重拉，
       否则项目从上面消失了、却没在下面出现，看起来像被删了。 */
    void loadArchived()
    /* **归档的是当前项目**：用户点的那一刻注意力在弹层上，回到看板只发现项目变了、
       未必能联想到是自己刚归档的。给一句轻提示说清「换成了哪个」。
       归档不是当前项目时什么也不说——那个项目从他的视野里消失，本就是他要的结果。 */
    if (wasCurrent) {
      toast.show({
        variant: 'default',
        message: fill(t('cf.board.projectArchivedSwitch'), { name: nameOf, name2: nextName })
      })
    }
  }

  /**
   * 删一个项目。`mode` 决定它下面的卡怎么办 —— 但两种模式的**后果不同**，
   * 而且差别不在卡上，在**项目本身**：
   *
   * - `archive`：**整个项目归档**，卡留在原项目。后端在这个分支直接 `return`，
   *   不会走到 `projects.delete(id)` —— 也就是说**项目没被删**，它进了已归档区，
   *   之后可以恢复。所以这个分支的反馈是「已归档」。
   * - `move`：卡迁到 `moveTo`，然后项目**真的被删**。
   * - `empty`（无卡项目）：真删，不带 `cards` 参数。
   *
   * 早先界面把 `archive` 也叫「删除项目」、反馈也说「已删除」，用户按字面理解
   * 以为项目没了，回头在已归档区发现它还在。这是本函数注释与按钮文案必须
   * 分开写的根本原因。
   *
   * **`busy` 闸门是「连点两次」的防线**：第一次点下去 `busy=true`，
   * 第二次点击直接 return。后端本身也会因为「项目已不存在」而拒绝，
   * 但让第二次点击无声失败不如从一开始就不发出去 —— 否则用户会看到
   * 「删除失败：项目不存在」这种自己造成的报错。
   *
   * **无卡项目传 `undefined`**：后端对「有卡却没声明去向」才拒绝，无卡时不带
   * `cards` 参数就是正确调用。**不要为了走同一条代码路径而硬塞 `{cards:'archive'}`**
   * ——那是让界面去回答一个它没问过的问题（而且会把项目归档而不是删掉）。
   */
  async function remove(
    project: BoardProjectLite,
    mode: 'archive' | 'move' | 'empty',
    moveTo?: string
  ): Promise<void> {
    const wasCurrent = project.id === currentId
    const targetName = moveTo ? (projects.find((p) => p.id === moveTo)?.name ?? moveTo) : ''
    /* `runWrite` 已经把「连点两次」挡住（`busy` 时返回 null）。 */
    const r = await runWrite(() =>
      boardApi().deleteProject(
        project.id,
        mode === 'empty' ? undefined : mode === 'archive' ? { mode: 'archive' } : { mode: 'move', moveTo: moveTo! }
      )
    )
    setDeleting(null)
    setConfirmEmpty(null)
    if (!r) return
    /* 只取**卡号真的变了**的条目（`from !== to`）。现状 seq 全局唯一、迁卡不重编号，
       后端 `moved` 恒为 `from === to`，所以 `changed` 为空 → 不弹「卡号变了」，走下面的成功提示。
       若将来改成按项目编号、迁卡会重编号，这里自动变成非空、弹出对照清单，无需再改。
       **不并进下面的 toast**：一个会自己消失，一个要用户确认过才关，语义不同。 */
    const changed = (r.moved ?? []).filter((m) => m.from !== m.to)
    if (changed.length) {
      setMoved({ to: targetName, pairs: changed.map((m) => ({ from: m.from, to: m.to })) })
      return
    }
    if (mode === 'archive') {
      /* 归档的项目进了「已归档」分区，本地区块要重拉才看得见。 */
      void loadArchived()
      toast.show({
        variant: 'default',
        message: fill(t('cf.board.projectArchivedOk'), { name: project.name })
      })
      return
    }
    /* 删除（move / empty）的成功提示。**不能只在删当前项目时才提示**：删一个非当前项目时
       原来这里一句都没有（迁移提示一旦不再触发就成了「什么也不发生」）。分支与文案沿用原来的：
       删的是当前项目 → 说清换到了哪个；删的是别的项目 → 只说删掉了哪个。 */
    if (wasCurrent) {
      /* 删的是当前项目：同 `archive` 里那条，说清「已经换到哪个项目了」。 */
      const next = projects.find((p) => p.id !== project.id)
      toast.show({
        variant: 'default',
        message: next
          ? fill(t('cf.board.projectDeletedSwitch'), { name: project.name, name2: next.name })
          : fill(t('cf.board.projectDeletedNoTarget'), { name: project.name })
      })
    } else {
      toast.show({
        variant: 'default',
        message: fill(t('cf.board.projectDeletedOk'), { name: project.name })
      })
    }
  }

  return (
    <Modal open onClose={onClose} width={520} labelledBy="bdp-manage-title" className="bd-dialog">
      <DialogHead titleId="bdp-manage-title" title={t('cf.board.projectManage')} onClose={onClose} />
      <div className="bdp__dlg">
        {/* 归档到底是什么，常驻写在这里。**不是 tooltip**（用户不会去 hover），
            **也不是 toast**（一闪就过）——用户第一次看到这个按钮就问「归档是什么用处？」，
            点下去只看见项目消失，自然会想「这是删了吗？我的卡还在吗？」。
            三件事压成一句：还在 / 能恢复 / 和删除的区别在卡的处理。
            「删除才需要处理卡的去向」这句还顺带解释了下面删除按钮为什么要问一遍。 */}
        <div className="bdp__hint bdp__archivehint">{t('cf.board.projectArchiveHint')}</div>

        <div className="bdp__list">
          {projects.map((p) => {
            const isCurrent = p.id === currentId
            return (
              <div key={p.id} className="bdp__row">
                {editing === p.id ? (
                  <>
                    <input
                      className="cf-input bdp__rename"
                      value={name}
                      maxLength={40}
                      autoFocus
                      onChange={(e) => setName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') void rename(p.id)
                        if (e.key === 'Escape') setEditing(null)
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn--sm btn--primary"
                      disabled={!name.trim() || busy}
                      onClick={() => void rename(p.id)}
                    >
                      {t('cf.board.projectSaveName')}
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost"
                      onClick={() => setEditing(null)}
                    >
                      {t('cf.board.cancel')}
                    </button>
                  </>
                ) : (
                  <>
                    <span className="bdp__rowname" title={p.name}>
                      {p.name}
                      {isCurrent && <span className="cf-badge is-accent">{t('cf.board.projectCurrent')}</span>}
                    </span>
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost"
                      onClick={() => {
                        setEditing(p.id)
                        setName(p.name)
                      }}
                    >
                      {t('cf.board.projectRename')}
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost"
                      disabled={busy}
                      onClick={() => void archive(p.id)}
                    >
                      {t('cf.board.projectArchive')}
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm btn--ghost bdp__danger"
                      disabled={busy}
                      onClick={() => {
                        /* **有卡才问「卡怎么办」**；无卡只确认「删掉这个项目？」。
                           判据用 `cards`（上层已有），不额外查一次。 */
                        if (cardCount(p.id) > 0) setDeleting(p.id)
                        else setConfirmEmpty(p)
                      }}
                    >
                      {t('cf.board.projectDelete')}
                    </button>
                  </>
                )}
              </div>
            )
          })}
        </div>

        {/* 已归档分区：**只在真有归档项目时出现**。
            归档是「退出默认视图」，这些项目在选择器里看不到，唯一入口就是这里——
            没有它，归档就是单向不可逆（主进程的 `unarchiveProject` 白放着）。
            恢复后就回到上面的活跃列表，也回到看板选择器。 */}
        {archived.length > 0 && (
          <>
            <div className="bdp__grouphd">{t('cf.board.projectArchivedGroup')}</div>
            <div className="bdp__list">
              {archived.map((p) => (
                <div key={p.id} className="bdp__row is-archived">
                  <span className="bdp__rowname" title={p.name}>
                    {p.name}
                  </span>
                  <button
                    type="button"
                    className="btn btn--sm btn--ghost"
                    disabled={busy}
                    onClick={() => void unarchive(p)}
                  >
                    {t('cf.board.projectUnarchive')}
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        {deleting && (
          <DeleteProjectAsk
            project={projects.find((p) => p.id === deleting)!}
            others={projects.filter((p) => p.id !== deleting)}
            count={cardCount(deleting)}
            busy={busy}
            onCancel={() => setDeleting(null)}
            onConfirm={(mode, moveTo) =>
              void remove(projects.find((p) => p.id === deleting)!, mode, moveTo)
            }
          />
        )}

        {/* 无卡项目的删除确认：一句话 + 两个按钮。
            **单独一块而不是复用上面的询问框**——两者的问句不同，
            复用会让「这个项目下没有卡」也长出「卡怎么办」的选项。 */}
        {confirmEmpty && (
          <div className="bdp__ask">
            <div className="bdp__asktitle">
              {fill(t('cf.board.projectDeleteSimple'), { name: confirmEmpty.name })}
            </div>
            <div className="bdp__acts">
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => setConfirmEmpty(null)}>
                {t('cf.board.cancel')}
              </button>
              <button
                type="button"
                className="btn btn--sm btn--primary"
                disabled={busy}
                onClick={() => void remove(confirmEmpty, 'empty')}
              >
                {t('cf.board.projectDeleteConfirm')}
              </button>
            </div>
          </div>
        )}

        {/* 迁卡之后：卡号变了，**这块留到用户点「知道了」才关**（不是 toast）。
            清单可反复对照，因为卡号变了就意味着他记住的旧号全部作废。 */}
        {moved && (
          <div className="bdp__ask bdp__moved">
            <div className="bdp__asktitle">{fill(t('cf.board.projectMovedTitle'), { to: moved.to })}</div>
            <div className="bdp__hint">{t('cf.board.projectMovedHint')}</div>
            <ul className="bdp__movedlist">
              {moved.pairs.map((m) => (
                <li key={`${m.from}-${m.to}`}>
                  {fill(t('cf.board.projectMovedItem'), { from: String(m.from), to: String(m.to) })}
                </li>
              ))}
            </ul>
            <div className="bdp__acts">
              <button
                type="button"
                className="btn btn--sm btn--primary"
                onClick={() => setMoved(null)}
              >
                {t('cf.board.projectMovedOk')}
              </button>
            </div>
          </div>
        )}

        {fail && <div className="cf-setrow__note--warn">{fail}</div>}

        <div className="bdp__acts">
          <button type="button" className="btn btn--sm btn--ghost" onClick={onClose}>
            {t('cf.board.projectManageClose')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

/**
 * 「这个项目下面还有卡，删除前先安置它们」—— 删除前的唯一一次询问。
 *
 * 三个去向里只给两个（归档 / 迁走），**不给「连卡一起删」**：
 * 后端也不提供这个选项，卡片是留痕，删项目不该顺手抹掉历史。
 *
 * **两个选项的问句主语是「项目」，不是「卡」。** 这点很关键：
 * 选「归档」时被归档的是**整个项目**（卡连带一起保留），项目本身不会消失，
 * 只是从默认视图里收起来。早先文案写成「把卡归档」，接着一个「删除项目」按钮，
 * 用户会以为项目删了、卡留下了 —— 实际完全相反。
 */
function DeleteProjectAsk({
  project,
  others,
  count,
  busy,
  onCancel,
  onConfirm
}: {
  project: BoardProjectLite
  others: BoardProjectLite[]
  /** 这个项目下的卡数（只在问句里报数，不列卡名）。 */
  count: number
  busy: boolean
  onCancel: () => void
  onConfirm: (mode: 'archive' | 'move', moveTo?: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [mode, setMode] = useState<'archive' | 'move'>('archive')
  const [moveTo, setMoveTo] = useState<string>(others[0]?.id ?? '')

  return (
    <div className="bdp__ask">
      <div className="bdp__asktitle">{fill(t('cf.board.projectDeleteAsk'), { n: String(count) })}</div>
      <div className="cf-setrow__note--warn">{project.name}</div>

      <label className="bdp__opt">
        <input
          type="radio"
          name="bdp-cards"
          checked={mode === 'archive'}
          onChange={() => setMode('archive')}
        />
        {t('cf.board.projectCardsArchive')}
      </label>

      <label className="bdp__opt">
        <input
          type="radio"
          name="bdp-cards"
          checked={mode === 'move'}
          disabled={others.length === 0}
          onChange={() => setMode('move')}
        />
        {t('cf.board.projectCardsMove')}
        {others.length === 0 && <span className="bdp__hint">{t('cf.board.projectNoTarget')}</span>}
      </label>

      {mode === 'move' && others.length > 0 && (
        <select
          className="cf-input bdp__movepick"
          value={moveTo}
          onChange={(e) => setMoveTo(e.target.value)}
        >
          {others.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      )}

      <div className="bdp__acts">
        <button type="button" className="btn btn--sm btn--ghost" onClick={onCancel}>
          {t('cf.board.cancel')}
        </button>
        {/* **按钮文字跟着选中的模式变**。
            `archive` 模式下项目**不会被删**（后端归档分支直接 return，走不到 delete），
            所以这里绝不能写「删除项目」——那是一个说谎的按钮。
            `move` 模式才是真删。 */}
        <button
          type="button"
          className="btn btn--sm btn--primary"
          disabled={busy || (mode === 'move' && !moveTo)}
          onClick={() => onConfirm(mode, mode === 'move' ? moveTo : undefined)}
        >
          {mode === 'archive'
            ? t('cf.board.projectArchiveConfirm')
            : t('cf.board.projectDeleteConfirm')}
        </button>
      </div>
    </div>
  )
}
