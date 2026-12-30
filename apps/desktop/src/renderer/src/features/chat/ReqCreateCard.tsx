import { useState } from 'react'
import {
  Check,
  FolderPlus,
  X,
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { type ChatBlock, useChatActions } from '../../store/chat'
import { fillVars, reqErrorKey, DoneCardHead, DoneCardRows, useDoubt, DoubtNote, DoubtFoot, DoubtButton } from './req-cards-shared'

/**
 * B. 建卡确认卡：AI 在会话里提议一个**新**需求（从无到有），等用户核对后建卡 + 认领本会话。
 *
 * 与定时任务名片同构：卡头可编辑（标题做成输入框，不做「展开表单」两态——建卡字段只有三个、
 * 且都是短文本），键值行承载「类型 / 描述」，底栏「不建 / 创建并认领」。
 *
 * ## 演示语义（接后端时对照）
 *   · 「创建并认领」→ 建一张**正式卡** + 认领本会话（卡片转 created 终态）
 *   · 「不建」→ 板上不留任何东西（卡片转 dismissed 终态）
 *
 * ## 判重命中提示
 * 板上已有同主题卡时（主进程 `findDuplicateCard` 在提议那一刻判出），种子里带 `dup`，
 * 界面据此在描述下方出一句提示。**句子在 i18n 里，主进程只给数据**：
 * `{ seq, title, draft, closed }` 四项，选句顺序与 `board-dup.ts` 的 `dupHintOf()` 逐条对应
 * （先 `closed`、再 `draft`、否则普通）。没命中 `dup` 时这行**整块不渲染**。
 */
export function ReqCreateCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqcard' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  const [title, setTitle] = useState(block.title)
  const [desc, setDesc] = useState(block.desc)
  /**
   * 卡片终态：**直接由 `block.status` 派生**，不用 `useState`。
   *
   * 为什么不能是 state：终态是后端回执驱动的 —— `store` 的 `resolveReq` 成功后会 patch 这个块
   * （重开对话时主进程按 `StoredSession.reqproposals` 边车重建也一样）。`useState` 只在挂载时读
   * 一次初值，之后 props 变了它不会跟着变，卡就会一直停在「待确认」——正是这轮要修的症状。
   */
  const status: 'pending' | 'created' | 'dismissed' =
    block.status === 'accepted' ? 'created' : block.status === 'rejected' ? 'dismissed' : 'pending'
  /**
   * 判重命中提示：**没有 `dup` 就是 `null`**（那一行整块不渲染）。
   *
   * 选句顺序与 `main/services/board-dup.ts` 的 `dupHintOf()` 逐条对应：先 `closed`、再 `draft`、
   * 否则普通。主进程只传 `{ seq, title, draft, closed }` 四个数据，句子在这里按 i18n 取
   * ——所以切英文时这句话跟着变，不是主进程拼好的中文串。
   */
  const dupHint: string | null = !block.dup
    ? null
    : fillVars(
        t(
          block.dup.closed
            ? 'cf.board.dupClosed'
            : block.dup.draft
              ? 'cf.board.dupDraft'
              : 'cf.board.dupPlain'
        ),
        { seq: String(block.dup.seq), title: block.dup.title }
      )
  /** 请求中：防双击（第二次点击不发请求）。失败后放开，卡回到可重试。 */
  const [busy, setBusy] = useState(false)
  /** 「有疑问」(#240)：点它不结案，露出可选输入 +「发给我」，把这张卡当上下文发回 AI 让它反问。 */
  const doubt = useDoubt(block.id)

  /** 失败提示：就地一行（卡不翻页、不退化成终态）。 */
  const [err, setErr] = useState<string | null>(null)

  /**
   * 用户真改过的字段（没改就不带）。
   *
   * 为什么不能「原样回填一遍」：主进程读到 `title`，就当「这是用户认可过的标题」去建卡；
   * 回填等于把「用户逐字核过」和「用户没看就点了确认」压成同一件事，让「有没有编辑」
   * 这条信息在数据里永久消失。所以只带 `当前值 !== 初始值` 的那些字段。
   *
   * 比较用 `trim()` 后值：前后空格不算编辑（没人拿空格表达意思），发出去的也是 trim 后的值，
   * 主进程不必再洗一遍。标题被**整段清空**是有效编辑（`''` 也是一个值），照传。
   */
  const collectEdits = (): { title?: string; description?: string } | undefined => {
    const edits: { title?: string; description?: string } = {}
    if (title.trim() !== block.title.trim()) edits.title = title.trim()
    if (desc.trim() !== block.desc.trim()) edits.description = desc.trim()
    return edits.title === undefined && edits.description === undefined ? undefined : edits
  }

  /** 处置：`decision` 是后端 `ReqDecision` 的 B 卡取值（`create` / `dismiss`）。 */
  const decide = async (decision: 'create' | 'dismiss'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    /* 编辑值只在「建卡」这条路上有意义；`dismiss` 不落任何数据，别把改过的字带进去。 */
    const res = await resolveReq(block.id, decision, decision === 'create' ? collectEdits() : undefined)
    setBusy(false)
    /*
     * 成功：store 已把本块按回执 `status` 改成终态，下一条渲染就切终态卡。
     * 失败：**什么都不改**——卡留在待确认，用户修好环境或重新看过之后能再点。
     */
    if (res.ok) return
    /*
     * `stale` 说清「没建成、没写入」并带上后端那句人话（含已有 #N 的卡号）；
     * 其余按 error 查表。都不显示成成功。
     */
    setErr(res.message || t(reqErrorKey(res.error)))
    toast.show({ variant: 'error', message: res.message || t(reqErrorKey(res.error)) })
  }

  if (status === 'dismissed') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <FolderPlus size={16} />
        </span>
        <span className="autotaskcard__done-text">{t('cf.board.createDismissed')}</span>
      </div>
    )
  }

  if (status === 'created') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <DoneCardHead
          icon={<FolderPlus size={15} />}
          kindLabel={t('cf.board.createKind')}
          title={title.trim() || t('cf.board.untitled')}
          doneLabel={t('cf.board.createDone')}
        />
        <DoneCardRows
          firstLabel={t('cf.board.rowKind')}
          firstValue={t(`cf.board.kind_${block.cardKind}`)}
          claimLabel={t('cf.board.rowClaim')}
          sessionTitle={block.sessionTitle}
        />
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <FolderPlus size={15} />
        {/* B 的 kind：明确「AI 提议新需求」，与 C「草稿转正」区分开（文案本身已带括注，不再叠中点）。 */}
        <span className="autotaskcard__kind">{t('cf.board.createKind')}</span>
      </div>
      <div className="autotaskcard__form">
        <label className="autotaskcard__field">
          <span className="autotaskcard__label">{t('cf.board.fTitle')}</span>
          <input
            className="autotaskcard__input"
            value={title}
            placeholder={t('cf.board.fTitlePlaceholder')}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>
        <div className="autotaskcard__field">
          <span className="autotaskcard__label">{t('cf.board.fKind')}</span>
          {/* 类型只有两档（需求 / Bug），用本仓既有的分段控件（`.cf-seg` + `.cf-seg__opt`），不引下拉。 */}
          <div className="cf-seg reqcard__seg">
            <span className={`cf-seg__opt${block.cardKind === 'req' ? ' is-on' : ''}`}>{t('cf.board.kind_req')}</span>
            <span className={`cf-seg__opt${block.cardKind === 'bug' ? ' is-on' : ''}`}>{t('cf.board.kind_bug')}</span>
          </div>
        </div>
        <label className="autotaskcard__field">
          <span className="autotaskcard__label">{t('cf.board.fDesc')}</span>
          <textarea
            className="autotaskcard__textarea"
            value={desc}
            placeholder={t('cf.board.fDescPlaceholder')}
            onChange={(e) => setDesc(e.target.value)}
          />
        </label>
        {/* 判重命中才出这一行（主进程给了 `dup` 才有）；没命中整块不渲染，不留空 `<p>`。 */}
        {dupHint && <p className="reqcard__hint">{dupHint}</p>}
        {/* 失败原因：就地一行，卡留在待确认可重试（stale 时这里是后端那句「已有 #N…」）。 */}
        {err && <p className="reqcard__hint">{err}</p>}
        {doubt.opening && <DoubtNote note={doubt.note} onChange={doubt.setNote} />}
        <div className="autotaskcard__actions reqcard__actions">
          {doubt.opening ? (
            <DoubtFoot busy={doubt.busy} onCancel={doubt.cancel} onSend={doubt.send} />
          ) : (
            <>
              <button className="btn btn--sm" disabled={busy} onClick={() => void decide('dismiss')}>
                <X size={13} /> {t('cf.board.createDecline')}
              </button>
              <DoubtButton busy={busy} onClick={doubt.open} />
              <button
                className="btn btn--primary btn--sm"
                disabled={busy || !title.trim()}
                onClick={() => void decide('create')}
              >
                <Check size={13} /> {t('cf.board.createAccept')}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
