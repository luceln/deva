import { useState } from 'react'
import { BookPlus, Check } from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { type ChatBlock, useChatActions } from '../../store/chat'
import type { KnowledgeSourceKind } from '../../../../shared/chat-protocol'
import { fillVars, reqErrorKey, DoneCardHead, PendingCardHead } from './req-cards-shared'

/* ─────────────────────── H. 知识入库提议卡（#106） ─────────────────────── */

/**
 * 来源种类 → 词条键。
 *
 * 不写成 `cf.board.knowledgeSource_${kind}` 的动态拼键：`closeout-stable` / `notes-implemented`
 * 带连字符，拼出来的键不是合法标识符写法、也搜不到，逐项列出来才查得到出处。
 */
const SOURCE_KIND_KEY: Record<KnowledgeSourceKind, string> = {
  'closeout-stable': 'cf.board.knowledgeSourceCloseoutStable',
  'notes-implemented': 'cf.board.knowledgeSourceNotes',
  memory: 'cf.board.knowledgeSourceMemory',
  network: 'cf.board.knowledgeSourceNetwork',
  manual: 'cf.board.knowledgeSourceManual'
}

/**
 * H. 知识入库提议卡：AI 调 `knowledge_write` 提议把一条知识写进知识库，等你确认。
 *
 * ## 字段与状态
 *
 * 种子与显示块共有 `title` / `body` / `tags` / `source`，可选 `dupOf` / `baseVersion` /
 * `itemId` / `supersedes`（缺省时不出现这个键）。显示块另带 `id` / `status` / `error`。
 *
 * 终态**直接由 `block.status` 派生**（同 B/C 卡）：`accepted` = 已入库、`rejected` = 已取消、
 * `stale` = 确认时撞版本 / 撞重（`error` 写明原因），`pending` 且带 `error` = 写盘失败
 * （`items.json` 读不出来），卡留在待确认、修好环境后可再点。
 *
 * ## 按钮
 *
 * 「确认入库」→ `resolveReq(id, 'accept')`、「取消」→ `resolveReq(id, 'cancel')`。
 * 成功按回执 `status` 收终态（store 里 patch），失败保持可点并就地写原因；
 * 与同族一致，只在正向动作（确认入库）上弹成功 toast。
 *
 * ## 卡面
 *
 * 骨架沿用 `.autotaskcard*`（同 B–G 卡）：卡头（类型词 + 标题 + 更新徽标 + 展开详情）、
 * 摘要行（正文）、展开区（标签 / 来源 / 判重命中 / 取代旧条目）、底栏两颗 `.btn`。
 * `baseVersion` 是乐观锁版本号，只给主进程比对用，不展示（对用户没有可读含义）。
 */
export function ReqKnowledgeCard({
  block
}: {
  block: Extract<ChatBlock, { kind: 'reqknowledge' }>
}): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { resolveReq } = useChatActions()
  const status: 'pending' | 'accepted' | 'rejected' | 'stale' =
    block.status === 'accepted'
      ? 'accepted'
      : block.status === 'rejected'
        ? 'rejected'
        : block.status === 'stale'
          ? 'stale'
          : 'pending'
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  /** 详情默认收起（#50 第二步：默认只露正文 + 按钮，标签 / 来源 / 提示收进展开态）。 */
  const [detailOpen, setDetailOpen] = useState(false)

  /** 来源一行：种类名 + 该种类对应的指针（卡号 / 路径:行 / 记忆 id / URL），都没指针时只写种类。 */
  const src = block.source
  const kindLabel = t(SOURCE_KIND_KEY[src.kind] ?? 'cf.board.knowledgeSourceManual')
  const detail =
    src.kind === 'closeout-stable'
      ? src.seq !== undefined
        ? `#${src.seq}`
        : (src.cardId ?? '')
      : src.kind === 'memory'
        ? (src.memoryId ?? '')
        : (src.pointer ?? '')
  const sourceText = detail
    ? fillVars(t('cf.board.knowledgeSourceWith'), { kind: kindLabel, detail })
    : kindLabel

  /** 判重命中提示（提议时主进程判出）：没命中整块不渲染，命中时句子在这里按 i18n 组装。 */
  const dupHint = block.dupOf
    ? fillVars(t('cf.board.knowledgeDupHint'), { title: block.dupOf.title, id: block.dupOf.id })
    : null

  /** 处置：`decision` 是后端 `ReqDecision` 的 H 卡取值（`accept` / `cancel`）。 */
  const decide = async (decision: 'accept' | 'cancel'): Promise<void> => {
    if (busy) return
    setBusy(true)
    setErr(null)
    const res = await resolveReq(block.id, decision)
    setBusy(false)
    if (res.ok) {
      /* 取消不弹 toast：卡片自己会切到「已取消，未写入知识库」灰态，再弹成功是重复告知；
         与 B/C/F 卡同一约定，只在正向动作上报表成功。 */
      if (decision === 'accept') toast.show({ variant: 'success', message: t('cf.board.knowledgeDone') })
      return
    }
    const msg = res.message || t(reqErrorKey(res.error))
    setErr(msg)
    toast.show({ variant: 'error', message: msg })
  }

  if (status === 'rejected' || status === 'stale') {
    /*
     * 两种终态共用紧凑的一行灰态（与 C/F 卡的「取消 / 保留在原列」同构），文案分开：
     * stale 是「撞版本 / 撞重，没写入」，优先用后端那句（写明撞了哪条 / 哪个版本）。
     */
    const staleText = block.error ?? err ?? t('cf.board.knowledgeStale')
    return (
      <div className="autotaskcard autotaskcard--dismissed">
        <span className="autotaskcard__icon">
          <BookPlus size={16} />
        </span>
        <span className="autotaskcard__done-text">
          {status === 'stale' ? staleText : t('cf.board.knowledgeCanceled')}
        </span>
      </div>
    )
  }

  if (status === 'accepted') {
    return (
      <div className="autotaskcard autotaskcard--card is-done">
        <DoneCardHead
          icon={<BookPlus size={15} />}
          kindLabel={t('cf.board.knowledgeKind')}
          title={block.title}
          doneLabel={t('cf.board.knowledgeDone')}
        />
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.knowledgeRowSource')}</span>
          <span className="autotaskcard__v">{sourceText}</span>
        </div>
      </div>
    )
  }

  /** 待确认态的就地失败原因：本地刚失败的 `err` 优先，其次重建带回来的 `block.error`。 */
  const shownErr = err ?? block.error ?? null

  return (
    <div className="autotaskcard autotaskcard--card">
      <PendingCardHead
        icon={<BookPlus size={15} />}
        kindLabel={t('cf.board.knowledgeKind')}
        title={block.title}
        detailOpen={detailOpen}
        onToggle={() => setDetailOpen((v) => !v)}
        extraActs={
          block.itemId ? <span className="reqcard__badge">{t('cf.board.knowledgeUpdateBadge')}</span> : undefined
        }
      />
      {block.body && (
        <div className="autotaskcard__rows">
          <span className="autotaskcard__k">{t('cf.board.knowledgeRowBody')}</span>
          <span className="autotaskcard__v reqcard__prewrap">{block.body}</span>
        </div>
      )}
      <div className="reqcard__detail" hidden={!detailOpen}>
        <div className="autotaskcard__rows">
          {block.tags.length > 0 && (
            <>
              <span className="autotaskcard__k">{t('cf.board.knowledgeRowTags')}</span>
              <span className="autotaskcard__v reqcard__tags">
                {block.tags.map((tag, i) => (
                  <span className="cf-badge" key={`${tag}-${i}`}>
                    {tag}
                  </span>
                ))}
              </span>
            </>
          )}
          <span className="autotaskcard__k">{t('cf.board.knowledgeRowSource')}</span>
          <span className="autotaskcard__v">{sourceText}</span>
          {dupHint && <p className="reqcard__rowhint">{dupHint}</p>}
          {block.supersedes && (
            <p className="reqcard__rowhint">
              {fillVars(t('cf.board.knowledgeSupersedesHint'), { id: block.supersedes })}
            </p>
          )}
        </div>
      </div>
      {shownErr && <p className="reqcard__hint reqcard__hint--inset">{shownErr}</p>}
      <div className="autotaskcard__cfoot">
        <button className="btn btn--sm" disabled={busy} onClick={() => void decide('cancel')}>
          {t('cf.board.knowledgeCancel')}
        </button>
        <button className="btn btn--primary btn--sm" disabled={busy} onClick={() => void decide('accept')}>
          <Check size={13} /> {t('cf.board.knowledgeAccept')}
        </button>
      </div>
    </div>
  )
}
