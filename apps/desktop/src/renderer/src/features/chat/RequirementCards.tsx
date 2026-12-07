/**
 * 会话内「需求卡」的五种内联形态（**原型**，只服务 dev-mock 预览）。
 *
 * ## 五种形态（B–F）与职责边界
 *
 * · **B 建卡确认卡**（`ReqCreateCard`）：AI 在会话里提议一个**新**需求（从无到有），
 *   确认「创建并认领」后**直接成为正式卡**并认领本会话。
 * · **C 草稿转正卡**（`ReqDraftCard`）：针对**看板上已存在的一张草稿卡**，
 *   确认「确认成立」转正式。
 * · **D 决策候选卡**（`ReqDecisionCard`）：AI 提议一条决策，「驳回 / 确认入库」。
 * · **E 状态回刷通知卡**（`ReqMoveNotice`）：AI 自己换列 / 结项后的事后告知（无语义处置）。
 * · **F 列推进确认卡**（`ReqAdvanceCard`）：推进**跨越质量门**（clarified / planned / building
 *   三处）时才出，要人确认；其余小步 AI 自己走，事后用 E 通知。
 *
 * B 与 C 都「建/转成正式卡」，卡头 `kind` 文案必须一眼分清：
 * B =「建卡确认（AI 提议新需求）」，C =「草稿转正」。见各自 `kind` 词条。
 *
 * ## 为什么在 `features/chat/` 而不是 `redesign/`
 *
 * `features/` 从不 import `redesign/`（本仓依赖方向硬线，见 `features/AGENTS.md`）。
 * 这些卡是**消息流里的块**，由 `features/chat/blocks.tsx` 的 `BlockView` 渲染，所以落在这里。
 * 而 A（顶部需求徽标）是**会话头部入口**，挂在外壳层，所以在 `redesign/RequirementBar.tsx`。
 *
 * ## 为什么内联、不做弹窗
 *
 * 用户原话：「抄定时任务这个方案」。定时任务确认名片（`features/chat/TaskConfirmCard.tsx`）
 * 是内联在消息流里的一张卡：卡头（图标 + 「分类 ·」+ 标题 + 右上动作）+ 键值行 + 底部右对齐按钮组，
 * 点确认才生效。会话内需求卡全部照这套骨架与类名层级做，**不是**弹窗。
 * 现有 `DraftConfirmDialog.tsx` 是弹窗形态，本次保留不动（用户要求「先保留原文件别删」）。
 *
 * ## 复用了什么
 *
 * 类名一律沿用 `.autotaskcard*` 骨架（`styles/app.css:5632` 起）：`.autotaskcard` 的 accent 描边、
 * `--card` 的无内边距卡壳、`__chead` / `__kind` / `__ctitle` / `__headacts` / `__rows` / `__k` / `__v` /
 * `__cfoot` 全部直接复用 —— 不另造一套平行样式，五张卡与定时任务名片看起来是同一族。
 * 只补少量**本文件专属**的类（见同目录 `req-card.css`）。
 *
 * ## 当前边界（M2 已接后端）
 *
 * 四个有按钮的卡（B/C/D/F）的处置**真的调后端**：`useChatActions().resolveReq(block.id, decision)` →
 * `window.deva.chat.resolveReq` → `chat:resolve-req`（逻辑在 `main/services/req-resolve.ts`）。
 *
 * 三条规矩：
 *  1. **成功才转终态，并用回执里的 `status`**（不在渲染层自己映射字面量，两端各写一份迟早对不上）；
 *  2. **失败保持待确认可重试**（`locked` / `write-failed` 是临时性的），按 `error` 给**具体**原因，
 *     绝不一律「操作失败」；
 *  3. **`stale` 绝不显示成成功**：后端一笔都没写，界面必须说「已过期 / 没推进，请重新看」。
 *
 * 数据形状见 `shared/chat-protocol.ts` 的 `DisplayBlock`（`reqcard` / `reqdraft` /
 * `reqdecision` / `reqmove` / `reqadvance`，经 `store/chat.tsx` 的 `ChatBlock` 转出）。
 */
import { useEffect, useState } from 'react'
import { useChatActions } from '../../store/chat'
import {
  ArrowRight,
  ArrowRightLeft,
  AlertTriangle,
  Check,
  ClipboardCheck,
  ClipboardList,
  FolderPlus,
  Gavel,
  Info,
  Loader2,
  Pencil,
  Plus,
  Sparkles,
  X
} from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { useDialog } from '../../components/DialogProvider'
import { type ChatBlock } from '../../store/chat'
import './req-card.css'

/**
 * 文案占位替换：`{name}` → vars.name（同一占位可出现多次）。
 *
 * 为什么不在 `features/` 里 import `redesign/shell-common` 的 `fill`：`features/` **从不** import
 * `redesign/`（本仓依赖方向硬线，见 `features/AGENTS.md`）。就地写一份（同目录
 * `DispatchRequestCard.tsx` 也有同做法的先例）。
 */
function fillVars(s: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s)
}

/** `{to}` → 列名（`fillVars` 的单占位用法）。 */
function fillTo(s: string, to: string): string {
  return fillVars(s, { to })
}

/**
 * `chat:resolve-req` 的失败原因 → 给人看的一句话（i18n 键）。
 *
 * **每种 error 都有对应文案**（用户要求：不许一律「操作失败」）。后端那个英文码
 * （`no-session` / `no-proposal` / `locked` / `bad-action` / `invalid` / `stale` /
 * `write-failed` / `forbidden` / `not-found`）不进界面，只作查表用。
 *
 * `stale` 例外：后端 `message` 里已经写好了人话（含命中卡号、当前列），**优先用它**，
 * 这里的 `errStale` 只是它没给 message 时的兜底。
 */
export function reqErrorKey(error: string | undefined): string {
  switch (error) {
    case 'stale':
      return 'cf.board.errStale'
    case 'locked':
      return 'cf.board.errLocked'
    case 'no-proposal':
      return 'cf.board.errNoProposal'
    case 'write-failed':
      return 'cf.board.errWriteFailed'
    case 'bad-action':
      return 'cf.board.errBadAction'
    case 'invalid':
      return 'cf.board.errInvalid'
    case 'not-found':
      return 'cf.board.errNotFound'
    case 'forbidden':
      return 'cf.board.errForbidden'
    case 'no-session':
      return 'cf.board.errNoSession'
    default:
      return 'cf.board.errUnknown'
  }
}

/**
 * 结项四组的分区定义（`ReqCloseoutCard` 与卡详情「结项」只读页签 `BoardCloseoutPanel` 共用语义）。
 * 字段名必须与协议和主进程写入的形状逐字对齐（`stable1/stable2/improve1/improve2`）——
 * `reqcloseout.groups`（会话内确认入库）与结项屏写入用的是同一套四组键。
 *
 * 为什么不从 `redesign/` import 那份：`features/` 从不 import `redesign/`（依赖方向硬线）。
 * 就地写一份四行常量，不算「另造一套实现」。词条复用 `cf.board.closeoutStable1..2` 与 `improve1..2` 系列。
 */
type GroupField = 'stable1' | 'stable2' | 'improve1' | 'improve2'
const GROUPS: { field: GroupField; title: string; guide: string }[] = [
  { field: 'stable1', title: 'cf.board.closeoutStable1', guide: 'cf.board.closeoutStable1Guide' },
  { field: 'stable2', title: 'cf.board.closeoutStable2', guide: 'cf.board.closeoutStable2Guide' },
  { field: 'improve1', title: 'cf.board.closeoutImprove1', guide: 'cf.board.closeoutImprove1Guide' },
  { field: 'improve2', title: 'cf.board.closeoutImprove2', guide: 'cf.board.closeoutImprove2Guide' }
]

/* ─────────────────────────── B. 建卡确认卡 ─────────────────────────── */
/**
 * B（建卡）/ C（草稿转正）两张卡**转终态后**（`is-done`）的同构卡头：
 * 图标 + 类型词 + 卡名 + 对勾徽标。两处只差这四样，其余逐字相同。
 *
 * 就地抽成小件而不是复制 JSX：卡头结构一改（位次、徽标写法）就得同时改两处，
 * 漏一处就是两张终态卡长得不一样。
 */
function DoneCardHead({
  icon,
  kindLabel,
  title,
  doneLabel
}: {
  icon: React.ReactNode
  kindLabel: string
  title: React.ReactNode
  doneLabel: string
}): React.JSX.Element {
  return (
    <div className="autotaskcard__chead">
      {icon}
      <span className="autotaskcard__kind">{kindLabel}</span>
      <span className="autotaskcard__ctitle">{title}</span>
      <span className="autotaskcard__headacts">
        <span className="autotaskcard__ok" title={doneLabel} aria-label={doneLabel}>
          <Check size={15} />
        </span>
      </span>
    </div>
  )
}

/**
 * 同上两张终态卡的**两行元信息**：第一行（类型 / 所在列）+ 认领会话。
 * 标签与值都由调用方给，因为 B 是「类型 + 类型名」、C 是「所在列 + 列名」。
 */
function DoneCardRows({
  firstLabel,
  firstValue,
  claimLabel,
  sessionTitle
}: {
  firstLabel: string
  firstValue: string
  claimLabel: string
  sessionTitle: string
}): React.JSX.Element {
  return (
    <div className="autotaskcard__rows">
      <span className="autotaskcard__k">{firstLabel}</span>
      <span className="autotaskcard__v">{firstValue}</span>
      <span className="autotaskcard__k">{claimLabel}</span>
      <span className="autotaskcard__v">{sessionTitle}</span>
    </div>
  )
}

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
        <div className="autotaskcard__actions reqcard__actions">
          <button className="btn btn--sm" disabled={busy} onClick={() => void decide('dismiss')}>
            <X size={13} /> {t('cf.board.createDecline')}
          </button>
          <button
            className="btn btn--primary btn--sm"
            disabled={busy || !title.trim()}
            onClick={() => void decide('create')}
          >
            <Check size={13} /> {t('cf.board.createAccept')}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ─────────────────────── C. 草稿转正确认卡（内联版） ─────────────────────── */

/**
 * C. 草稿转正卡：针对**看板上已存在的一张草稿卡**，等你确认转正 ——
 * `DraftConfirmDialog`（弹窗）的内联版。
 *
 * 与 B 的区别（卡头文案就写明）：
 *   · B =「建卡确认（AI 提议新需求）」——从无到有新建；
 *   · C =「草稿转正」——把一张已存在的草稿卡转成正式。
 *
 * 保留弹窗版的信息层级（卡号 / 标题 /「待澄清」+「草稿，尚未确认」徽标 / 一句说明 / 两个按钮），
 * 只是搬进消息流、改成卡片骨架。用 #26 那张草稿卡的数据。
 */
export function ReqDraftCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqdraft' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  /** 终态由 `block.status` 派生（后端回执 / 重开重建都在那里），见 B 卡同处注释。 */
  const status: 'pending' | 'confirmed' | 'cancelled' =
    block.status === 'accepted' ? 'confirmed' : block.status === 'rejected' ? 'cancelled' : 'pending'
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  /** 处置：C 卡的后端取值是 `confirm` / `cancel`（**不是** accept/reject）。 */
  const decide = async (decision: 'confirm' | 'cancel'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, decision)
    setBusy(false)
    if (res.ok) {
      toast.show({ variant: 'success', message: t('cf.board.draftDone') })
      return
    }
    /* 失败保持可点；`stale` 用后端那句（「已经是正式卡了，不用再确认」）而不是自编。 */
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  if (status === 'cancelled') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <ClipboardList size={16} />
        </span>
        <span className="autotaskcard__done-text">{t('cf.board.draftCancelled')}</span>
      </div>
    )
  }

  if (status === 'confirmed') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <DoneCardHead
          icon={<ClipboardList size={15} />}
          kindLabel={t('cf.board.draftKind')}
          title={
            <>
              #{block.seq} {block.title}
            </>
          }
          doneLabel={t('cf.board.draftDone')}
        />
        <DoneCardRows
          firstLabel={t('cf.board.rowColumn')}
          firstValue={block.columnLabel}
          claimLabel={t('cf.board.rowClaim')}
          sessionTitle={block.sessionTitle}
        />
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <ClipboardList size={15} />
        <span className="autotaskcard__kind">{t('cf.board.draftKind')}</span>
        {/* 卡号前置、标题后随：与弹窗版的标题顺序一致（#26 在左）。 */}
        <span className="autotaskcard__ctitle">
          #{block.seq} {block.title}
        </span>
        <span className="autotaskcard__headacts">
          <span className="reqcard__badge">{t('cf.board.draftBadge')}</span>
        </span>
      </div>
      <div className="autotaskcard__rows">
        <span className="autotaskcard__k">{t('cf.board.rowColumn')}</span>
        <span className="autotaskcard__v">{block.columnLabel}</span>
        <span className="autotaskcard__k">{t('cf.board.rowState')}</span>
        <span className="autotaskcard__v reqcard__note">{t('cf.board.draftBody')}</span>
      </div>
      {err && <p className="reqcard__hint">{err}</p>}
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy} onClick={() => void decide('cancel')}>
          {t('cf.board.draftCancel')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void decide('confirm')}>
          <Check size={13} /> {t('cf.board.draftConfirm')}
        </button>
      </div>
    </div>
  )
}

/* ─────────────────────── D. 决策候选确认卡 ─────────────────────── */

/**
 * AI 提议记一条决策（`board_propose_decision` 的产物），等你确认入库。
 *
 * 一行摘要 + 建议 stage；底栏「驳回 / 确认入库」。与定时任务名片同为「AI 提议、人批准」的授权卡。
 */
export function ReqDecisionCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqdecision' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  /** 终态由 `block.status` 派生（后端回执 / 重开重建都在那里），见 B 卡同处注释。 */
  const status: 'pending' | 'accepted' | 'rejected' =
    block.status === 'accepted' ? 'accepted' : block.status === 'rejected' ? 'rejected' : 'pending'
  const [editing, setEditing] = useState(false)
  const [conclusion, setConclusion] = useState(block.conclusion)
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /**
   * 驳回理由框：**驳回不再一步执行**。
   *
   * 原来点「驳回」直接落终态，理由一个字都没地方写——而用户要的是「否决也要留痕，理由能后补」。
   * 改成先展开一行可选输入 + 「确认驳回」，理由随 `rejectReason` 一起提交；
   * 不填也能驳（批量场合没人愿意连填 7 次），缺省由详情页兜底「用户未说明理由」。
   */
  const [rejecting, setRejecting] = useState(false)
  const [rejectReason, setRejectReason] = useState('')

  /** 处置：D 卡的后端取值是 `accept` / `reject`；两条路各带各的载荷。 */
  const decide = async (decision: 'accept' | 'reject'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const reason = rejectReason.trim()
    /*
     * 驳回 → 带理由（`rejectReason`）；入库 → 带用户改过的结论（`conclusion`）。
     *
     * 结论**只在真改过时**才带：主进程拿到 `conclusion` 会把它当作入库的那条结论，
     * 回填一遍 AI 原值等于替用户表态「我认可原文」，也让「改没改过」无从判断。
     * 改空了不带（空结论在这条路上没有语义；按钮本身也按空值禁用）。
     */
    const edited = conclusion.trim()
    const payload =
      decision === 'reject'
        ? reason
          ? { rejectReason: reason }
          : undefined
        : edited && edited !== block.conclusion.trim()
          ? { conclusion: edited }
          : undefined
    const res = await resolveReq(block.id, decision, payload)
    setBusy(false)
    if (res.ok) {
      toast.show({ variant: 'success', message: t('cf.board.decisionDone') })
      return
    }
    /* 失败保持可点（`stale` = 那条候选被人删了 / `write-failed` = 没写进去）。 */
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  if (status === 'rejected') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <Gavel size={16} />
        </span>
        {/* 现在**留痕了**：驳回落进这张卡的决策区（`status: 'rejected'`），所以文案写清记到哪张卡。
            原来写「不留痕」，与本轮之后的行为相反。 */}
        <span className="autotaskcard__done-text">
          {t('cf.board.decisionRejected').replace('{seq}', String(block.seq))}
        </span>
      </div>
    )
  }

  if (status === 'accepted') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <div className="autotaskcard__chead">
          <Gavel size={15} />
          <span className="autotaskcard__kind">{t('cf.board.decisionKind')} ·</span>
          <span className="autotaskcard__ctitle">{conclusion}</span>
          <span className="autotaskcard__headacts">
            <span className="autotaskcard__ok" title={t('cf.board.decisionDone')} aria-label={t('cf.board.decisionDone')}>
              <Check size={15} />
            </span>
          </span>
        </div>
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.rowStage')}</span>
          <span className="autotaskcard__v">{t(`cf.board.stage_${block.stage}`)}</span>
          {/* 理由：空串不画这一行（与聚合卡同一口径）。 */}
          {block.reason && (
            <>
              <span className="autotaskcard__k">{t('cf.board.decisionReasonLabel')}</span>
              <span className="autotaskcard__v">{block.reason}</span>
            </>
          )}
          <span className="autotaskcard__k">{t('cf.board.rowCard')}</span>
          <span className="autotaskcard__v">
            #{block.seq} {block.cardTitle}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <Gavel size={15} />
        <span className="autotaskcard__kind">{t('cf.board.decisionKind')}</span>
        <span className="autotaskcard__headacts">
          <button className="btn btn--ghost btn--sm autotaskcard__headact" onClick={() => setEditing(!editing)}>
            <Pencil size={12} /> {editing ? t('cf.board.collapse') : t('cf.board.edit')}
          </button>
        </span>
      </div>
      <div className="autotaskcard__rows">
        <span className="autotaskcard__k">{t('cf.board.rowConclusion')}</span>
        {editing ? (
          <span className="autotaskcard__v">
            <input className="autotaskcard__input" value={conclusion} onChange={(e) => setConclusion(e.target.value)} />
          </span>
        ) : (
          <span className="autotaskcard__v">{conclusion}</span>
        )}
        <span className="autotaskcard__k">{t('cf.board.rowStage')}</span>
        <span className="autotaskcard__v">
          {t(`cf.board.stage_${block.stage}`)}
          <span className="autotaskcard__dim"> · {t('cf.board.stageSuggested')}</span>
        </span>
        {/* 理由：空串不画这一行（与聚合卡同一口径）。 */}
        {block.reason && (
          <>
            <span className="autotaskcard__k">{t('cf.board.decisionReasonLabel')}</span>
            <span className="autotaskcard__v">{block.reason}</span>
          </>
        )}
        <span className="autotaskcard__k">{t('cf.board.rowCard')}</span>
        <span className="autotaskcard__v">
          #{block.seq} {block.cardTitle}
        </span>
      </div>
      {err && <p className="reqcard__hint">{err}</p>}
      {/* 驳回理由：**可选**，与卡里其它「键值行」同一骨架（`.autotaskcard__rows/__k/__v`），
          不另造一套表单。文本框压矮用 `.reqcard__co-edit`（本目录既有目标，压掉 `.cf-textarea`
          的 96px 最小高度）。 */}
      {rejecting && (
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.decisionRejectReasonLabel')}</span>
          <span className="autotaskcard__v">
            <textarea
              className="cf-textarea reqcard__co-edit"
              value={rejectReason}
              placeholder={t('cf.board.decisionRejectReasonHint')}
              onChange={(e) => setRejectReason(e.target.value)}
              autoFocus
            />
          </span>
        </div>
      )}
      <div className="autotaskcard__cfoot">
        {rejecting ? (
          <>
            <button
              className="btn btn--sm btn--ghost"
              disabled={busy}
              onClick={() => {
                setRejecting(false)
                setRejectReason('')
              }}
            >
              {t('cf.board.descCancel')}
            </button>
            {/* 「确认驳回」与「驳回」分开两颗：展开理由框之后，这一步才是真正落终态的。
                驳回子流程里**不挂「确认入库」**——两颗「确认」并排（驳回 / 入库）看着像同一个决定
                的两个按钮，实则相反；要入库就「取消」回到初始底栏。 */}
            <button className="btn btn--sm" disabled={busy} onClick={() => void decide('reject')}>
              <X size={13} /> {t('cf.board.decisionRejectConfirm')}
            </button>
          </>
        ) : (
          <>
            <button className="btn btn--sm" disabled={busy} onClick={() => setRejecting(true)}>
              <X size={13} /> {t('cf.board.decisionRejectAction')}
            </button>
            <button
              className="btn btn--primary btn--sm"
              disabled={busy || !conclusion.trim()}
              onClick={() => void decide('accept')}
            >
              <Check size={13} /> {t('cf.board.decisionAccept')}
            </button>
          </>
        )}
      </div>
    </div>
  )
}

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

/* ─────────────────────── F. 列推进确认卡（新增） ─────────────────────── */

/**
 * F. 列推进确认卡：AI 要把某张卡**推进过一道「关键质量门」**时，先要人确认。
 *
 * ## 门控（用户拍板）
 *
 * 看板列序 `clarify → clarified → planned → building → cancel`。**只有目标是 `clarified` /
 * `planned` / `building` 三处**才出这张卡；其余小步（结项、取消等）AI 自己走，事后用 E 通知。
 * 依据 D8/D13：一次只推一列、不跳列。
 *
 * ## 形态与 B/C/D 同族
 *
 * 卡头「列推进 · #seq 标题」；键值行「从 {起列} → 到 {目标列}」「依据：<一句>」；
 * 底栏「先不动 / 确认推进」。
 * 终态：确认 → 卡转 done（「已推进到 {列}」）；先不动 → 弱态「保留在原列」。
 */
export function ReqAdvanceCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqadvance' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  /** 终态由 `block.status` 派生（后端回执 / 重开重建都在那里），见 B 卡同处注释。 */
  const status: 'pending' | 'advanced' | 'held' =
    block.status === 'done' ? 'advanced' : block.status === 'held' ? 'held' : 'pending'
  const [busy, setBusy] = useState(false)
  /**
   * 卡过期（stale）：卡在你确认前被别人换了列。**与「先不动」共用 `held` 终态**（后端也这么落），
   * 但文案必须分开——「你选的先不动」和「没推进、请重新看」是两件事，混用会让用户以为自己的动作生效了。
   */
  const [stale, setStale] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  /** 处置：F 卡的后端取值是 `advance` / `hold`。 */
  const decide = async (decision: 'advance' | 'hold'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, decision)
    setBusy(false)
    if (res.ok) {
      /* 成功：store 按回执 `status`（done / held）把本块收成终态。 */
      if (decision === 'advance') {
        toast.show({
          variant: 'success',
          message: fillTo(t('cf.board.advanceDoneTo'), t(`cf.board.col_${block.to}`))
        })
      }
      return
    }
    /*
     * **stale 特殊处理**：后端提示里写着「已被改动…没有推进」，必须照它说，绝不能显示成「已推进」。
     * 后端同时把卡落成 `held` 并广播，`store` 那边会收成 held；这里本地也标一下，
     * 免得回执到达前那一瞬卡片还显示成「待确认可点」。
     */
    if (res.error === 'stale') setStale(true)
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  /* 「先不动」→ 弱化的一行「保留在原列」。与 B/C/D 的 dismissed 分支同构。 */
  if (status === 'held' || stale) {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <ArrowRightLeft size={16} />
        </span>
        {/* stale 与「先不动」共用 held 外观，但显示各自那句：过期要说清「没推进」。 */}
        <span className="autotaskcard__done-text">
          {stale ? t('cf.board.advanceStale') : t('cf.board.advanceHeld')}
        </span>
      </div>
    )
  }

  /* 「确认推进」→ 转 done 终态，回显「已推进到 {目标列}」。 */
  if (status === 'advanced') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <div className="autotaskcard__chead">
          <ArrowRightLeft size={15} />
          <span className="autotaskcard__kind">{t('cf.board.advanceKind')}</span>
          <span className="autotaskcard__ctitle">
            #{block.seq} {block.title}
          </span>
          <span className="autotaskcard__headacts">
            <span className="autotaskcard__ok" title={t('cf.board.advanceDoneAria')} aria-label={t('cf.board.advanceDoneAria')}>
              <Check size={15} />
            </span>
          </span>
        </div>
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.rowMove')}</span>
          <span className="autotaskcard__v">
            {fillTo(t('cf.board.advanceDoneTo'), t(`cf.board.col_${block.to}`))}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <ArrowRightLeft size={15} />
        <span className="autotaskcard__kind">{t('cf.board.advanceKind')}</span>
        <span className="autotaskcard__ctitle">
          #{block.seq} {block.title}
        </span>
      </div>
      <div className="autotaskcard__rows">
        <span className="autotaskcard__k">{t('cf.board.rowMove')}</span>
        <span className="autotaskcard__v reqcard__move">
          {t(`cf.board.col_${block.from}`)}
          <ArrowRight size={12} className="reqcard__movearrow" aria-hidden />
          {t(`cf.board.col_${block.to}`)}
        </span>
        <span className="autotaskcard__k">{t('cf.board.rowBasis')}</span>
        <span className="autotaskcard__v reqcard__note">{block.basis}</span>
      </div>
      {err && <p className="reqcard__hint">{err}</p>}
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy} onClick={() => void decide('hold')}>
          {t('cf.board.advanceHold')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void decide('advance')}>
          <Check size={13} /> {t('cf.board.advanceAccept')}
        </button>
      </div>
    </div>
  )
}

/* ─────────────────────── G. 结项提议卡（内嵌） ─────────────────────── */

/**
 * G. 结项提议卡：结项的过程放在会话里（不再有独立的结项屏）。
 *
 * ## 与卡详情「结项」页签的关系
 *
 * 卡详情里「结项」只读页签（`redesign/BoardCloseoutPanel`）展示**已经结项**的结果；
 * 本卡是**结项的过程**：AI 分析这张卡的留痕后给出四组候选（`stable1 / stable2 / improve1 / improve2`，
 * 与 `redesign` 那份同字段同顺序），用户逐条编辑 / 删除 / 添加，确认后写入。
 * 卡壳 / 卡头 / 键值行 / 底栏沿用 `.autotaskcard*` 骨架；四组候选区是本卡专属结构
 * （见 req-card.css 的 `.reqcard__co*`）——整屏那套 `.bd__co-*` 属于 `redesign/`，`features/` 不能反向 import。
 *
 * ## 三态（由会话流给出，靠 mock / 主进程造）
 *
 *  · **分析中**：四组皆空、无 `error`、用户未手动动过 —— 转圈 + 「正在分析这张卡的留痕…」；
 *  · **有候选**：四组填好 —— 直接编辑；
 *  · **降级手填**：四组皆空、有 `error` —— 顶部一行橙字提示「AI 没分析成功，请手填」。
 *
 * 判定顺序很重要：先判「有内容 / 有 error」，**全空、无 error、且用户没手动动过，才当分析中**——否则
 * 降级态（也是全空）会被误判成一直在转圈；用户把四组手动删空也不该误入「分析中」（否则底栏整块消失、
 * 无出路），靠 `touched` 标记区分（见 `analyzing` 处注释）。
 *
 * ## 处置（真 IPC）
 *
 *  · `确认入库` → `resolveReq(block.id, 'closeout', { groups: 当前编辑后的四组 })`；
 *  · `取消` → `resolveReq(block.id, 'cancel')`；
 *  · `重新分析` → 先弹确认框（会覆盖当前候选），确认后 `resolveReq(block.id, 'reanalyze')`；
 *    主进程把本卡在同一 `toolUseId` 上打回「分析中」（四组清空、清 error）并让本会话重跑，
 *    新结果回填到**同一块**（不新建卡）。成功后 store 按回执 `pending` 与后续广播重建。
 * 成功后 store 按回执 `status`（done / held）把本块收成终态。
 */
export function ReqCloseoutCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqcloseout' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const dialog = useDialog()
  const { resolveReq } = useChatActions()
  /**
   * 终态：**由 `block.status` 派生**（后端回执 / 重开重建都在那里，见 B/F 卡同处注释）。
   * `stale` 与「取消」共用 `held` 外观，但文案分开（过期要说清「没入库」）。
   */
  const status: 'pending' | 'done' | 'held' | 'stale' =
    block.status === 'done' ? 'done' : block.status === 'held' ? 'held' : block.status === 'stale' ? 'stale' : 'pending'
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /**
   * 四组候选 → 可编辑行的种子。抽成具名函数是为了让「初值」与「block.groups 变化后重 seed」共用同一套规则：
   * `rows[i]` 是这一组的文本数组；空串代表「刚加的空条目」。
   * 降级态（`error` 有值）每组预置一条空行，用户可直接填、不用先点「添加」。
   */
  const seedRowsFrom = (groups: typeof block.groups, error?: string): Record<GroupField, string[]> => {
    const seed = (arr: string[]): string[] => (error && arr.length === 0 ? [''] : arr)
    return {
      stable1: seed(groups.stable1),
      stable2: seed(groups.stable2),
      improve1: seed(groups.improve1),
      improve2: seed(groups.improve2)
    }
  }
  const [rows, setRows] = useState<Record<GroupField, string[]>>(() => seedRowsFrom(block.groups, block.error))
  /**
   * 用户是否**手动动过**四组（改/删/加）。用来区分「数据恰好全空」的两种来源：
   *  · 真的在等 AI 分析（未动过，应显示转圈）；
   *  · 用户自己把最后一条删空（动过）。
   * 不加这个标记的话，用户把四组删光 → `allEmpty` 变 true → 卡被误判成「正在分析…」永久转圈，
   * 且底栏三颗按钮整块不渲染，无出路。**`reanalyze` 打回 pending 是新一轮分析，随 `block.groups`
   * 重 seed 时一并重置**（见下面 effect）。
   */
  const [touched, setTouched] = useState(false)
  /**
   * **必须跟随 `block.groups` 重 seed**：本卡「重新分析」时后端在同一 `toolUseId` 上把四组清空、清 error
   * 并广播 `card_resolved: pending`，store 会换掉 `block.groups` 引用。若 `rows` 只在挂载时 seed 一次，
   * 就会一直停在旧内容 → `allEmpty` 恒 false → 「分析中」态压根显示不出来、新结果也回填不进来。
   * 依赖是 `block.groups`（引用）与 `block.error`，store 每次都换新对象，故能可靠触发。
   * 同时重置 `touched`：这是新一批内容（重新分析打回 or 回填），用户此前的手动编辑不再适用。
   */
  useEffect(() => {
    setRows(seedRowsFrom(block.groups, block.error))
    setTouched(false)
  }, [block.groups, block.error])

  /**
   * 三态判定：整组是否全空 + 有没有 error + 用户是否动过。
   *  · `allEmpty`：四组合计没有任何非空文本；
   *  · `hasError`：降级 / 过期。
   * 分析中 = `allEmpty && !hasError && !touched`（用户手动删空时不算，底栏保留）。
   */
  const groupKeys = GROUPS.map((g) => g.field)
  const allEmpty = groupKeys.every((k) => rows[k].every((s) => !s.trim()))
  const hasError = Boolean(block.error)
  const analyzing = allEmpty && !hasError && status === 'pending' && !touched

  /** 改某组某条。 */
  const editRow = (field: GroupField, idx: number, text: string): void => {
    setTouched(true)
    setRows((prev) => ({ ...prev, [field]: prev[field].map((s, i) => (i === idx ? text : s)) }))
  }
  /** 删某组某条。 */
  const removeRow = (field: GroupField, idx: number): void => {
    setTouched(true)
    setRows((prev) => ({ ...prev, [field]: prev[field].filter((_, i) => i !== idx) }))
  }
  /** 某组加一条空行（降级态额外给 `addRow` 的入口）。 */
  const addRow = (field: GroupField): void => {
    setTouched(true)
    setRows((prev) => ({ ...prev, [field]: [...prev[field], ''] }))
  }

  /**
   * 「重新分析」：让本会话 AI 就地重跑四组候选（同一 `toolUseId` 原地重算，不新建卡、不写板）。
   *
   * 契约（主进程 `req-resolve.ts` 的 `reanalyzeCloseout`）：调 `resolveReq(block.id, 'reanalyze')`，
   * **不传 payload**；回执 `{ ok:true, status:'pending' }` = 成功（卡被打回「分析中」：四组清空、error 清掉）。
   * 原地换内容会覆盖用户已编辑的四组，所以**无条件先弹确认框**；取消则什么都不做。
   * 失败按 `error` 给具体提示（`closed`/`discarded`/`not-building` 后端带人话 message，直接用）。
   * 连点对 pending 是幂等的（主进程 `entry.status === 'pending' && decision === 'reanalyze'` 放行），安全。
   */
  const reanalyze = async (): Promise<void> => {
    if (busy) return
    const ok = await dialog.confirm({
      title: t('cf.board.closeoutReanalyzeConfirmTitle'),
      message: t('cf.board.closeoutReanalyzeConfirmBody'),
      confirmText: t('cf.board.closeoutReanalyze'),
      variant: 'danger'
    })
    if (!ok) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, 'reanalyze')
    setBusy(false)
    if (res.ok) return // 卡由 store 按回执 pending 与后续广播重建为「分析中」，本端不臆造
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  /**
   * 处置：把当前编辑后的四组（去空行、trim）交给 `chat:resolve-req`。
   * · `closeout`：确认入库，带 `payload.groups`；
   * · `cancel`：取消（不带 payload）。
   * 成功后 store 按回执 `status` 把本块收成 done / held；失败按 `error` 给具体提示并保持可重试。
   */
  const decide = async (decision: 'closeout' | 'cancel'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const payload =
      decision === 'closeout'
        ? {
            groups: Object.fromEntries(
              groupKeys.map((k) => [k, rows[k].map((s) => s.trim()).filter((s) => s.length > 0)])
            )
          }
        : undefined
    const res = await resolveReq(block.id, decision, payload)
    setBusy(false)
    if (res.ok) {
      toast.show({
        variant: 'success',
        message: t(decision === 'closeout' ? 'cf.board.closeoutDone' : 'cf.board.closeoutCardCanceled')
      })
      return
    }
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  /* ── 终态：确认入库后（done）／取消或过期后（held）── 与 B/C/D/F 同构。 */
  if (status === 'held' || status === 'stale') {
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <ClipboardCheck size={16} />
        </span>
        <span className="autotaskcard__done-text">{t('cf.board.closeoutCardCanceled')}</span>
      </div>
    )
  }
  if (status === 'done') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <div className="autotaskcard__chead">
          <ClipboardCheck size={15} />
          <span className="autotaskcard__kind">{t('cf.board.closeoutCardKind')}</span>
          <span className="autotaskcard__ctitle">
            #{block.seq} {block.title}
          </span>
          <span className="autotaskcard__headacts">
            <span className="autotaskcard__ok" title={t('cf.board.closeoutDone')} aria-label={t('cf.board.closeoutDone')}>
              <Check size={15} />
            </span>
          </span>
        </div>
      </div>
    )
  }

  /* ── 分析中 ── */
  if (analyzing) {
    const steps = ['cf.board.closeoutAnalyzeStep1', 'cf.board.closeoutAnalyzeStep2', 'cf.board.closeoutAnalyzeStep3']
    return (
      <div className="autotaskcard autotaskcard--card">
        <div className="autotaskcard__chead">
          <ClipboardCheck size={15} />
          <span className="autotaskcard__kind">{t('cf.board.closeoutCardKind')}</span>
          <span className="autotaskcard__ctitle">
            #{block.seq} {block.title}
          </span>
        </div>
        <div className="reqcard__co-analyze">
          <Loader2 size={20} className="cf-spin" />
          <p className="reqcard__co-analyzetitle">{t('cf.board.closeoutAnalyzing')}</p>
          <ul className="reqcard__co-steps">
            {steps.map((k) => (
              <li key={k} className="reqcard__co-step">
                <span className="reqcard__co-stepdot" />
                {t(k)}
              </li>
            ))}
          </ul>
        </div>
      </div>
    )
  }

  /* ── 候选态 / 降级手填态（共用同一套表单；降级多一行橙字提示 + 每组预置一条空行）── */
  return (
    <div className="autotaskcard autotaskcard--card">
      <div className="autotaskcard__chead">
        <ClipboardCheck size={15} />
        <span className="autotaskcard__kind">{t('cf.board.closeoutCardKind')}</span>
        <span className="autotaskcard__ctitle">
          #{block.seq} {block.title}
        </span>
      </div>

      <div className="reqcard__co-body">
        {/* 降级提示：AI 没分析成功，四组空、要手填。一行橙字（复用 .cf-setrow__note--warn 的风险提示样式）。 */}
        {hasError && (
          <div className="cf-setrow__note--warn reqcard__co-degraded">
            <AlertTriangle size={12} />
            <span>{t('cf.board.closeoutCardDegradedHint')}</span>
          </div>
        )}

        {/* 四组分区：标题（复用结项屏词条 title/guide）+ 条目列表 + 添加。 */}
        {GROUPS.map((g) => {
          const list = rows[g.field]
          /* 降级态下每组即使全空也给一条空行入口（初值已含 ['']），候选态空组则显示一行灰字提示。 */
          const showEmptyNote = !hasError && list.every((s) => !s.trim())
          return (
            <section key={g.field} className="reqcard__co-group">
              <div className="reqcard__co-grouphd">
                <h3 className="reqcard__co-legend">{t(g.title)}</h3>
              </div>
              <p className="reqcard__co-guide">{t(g.guide)}</p>
              <ul className="reqcard__co-cands">
                {list.map((text, idx) => (
                  <li key={idx} className="reqcard__co-cand">
                    <textarea
                      className="cf-textarea reqcard__co-edit"
                      value={text}
                      placeholder={t('cf.board.closeoutManualPh')}
                      onChange={(e) => editRow(g.field, idx, e.target.value)}
                    />
                    <button
                      type="button"
                      className="reqcard__co-del"
                      aria-label={t('cf.board.closeoutDeleteItem')}
                      title={t('cf.board.closeoutDeleteItem')}
                      onClick={() => removeRow(g.field, idx)}
                    >
                      <X size={14} />
                    </button>
                  </li>
                ))}
              </ul>
              {showEmptyNote && <p className="reqcard__co-empty">{t('cf.board.closeoutEmptyGroup')}</p>}
              <button
                type="button"
                className="btn btn--sm btn--ghost reqcard__co-add"
                onClick={() => addRow(g.field)}
              >
                <Plus size={14} />
                {t('cf.board.closeoutCardAdd')}
              </button>
            </section>
          )
        })}
      </div>

      {err && <p className="reqcard__hint">{err}</p>}

      {/* 底栏：重新分析（确认后真跑，busy 期间禁用）/ 取消 / 确认入库（唯一 primary）。 */}
      <div className="autotaskcard__cfoot reqcard__co-foot">
        <button
          type="button"
          className="btn btn--sm btn--ghost reqcard__co-reanalyze"
          disabled={busy}
          onClick={() => void reanalyze()}
        >
          <Sparkles size={13} /> {t('cf.board.closeoutReanalyze')}
        </button>
        <button type="button" className="btn btn--sm" disabled={busy} onClick={() => void decide('cancel')}>
          {t('cf.board.closeoutCancel')}
        </button>
        <button
          type="button"
          className="btn btn--primary btn--sm"
          disabled={busy}
          onClick={() => void decide('closeout')}
        >
          <Check size={13} /> {t('cf.board.closeoutConfirm')}
        </button>
      </div>
    </div>
  )
}