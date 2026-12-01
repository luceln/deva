/**
 * 卡详情标题下方那一块：**上名称、下值的属性表**。
 *
 * ## 为什么从「一行平铺」改成「表格」
 *
 * 旧形态是一整行 `flex-wrap` 的异构属性（状态 / 优先级 / 标签 / 在管 / 停滞 / 最近活动），
 * 标签与值同一行、六项挤在一条流里。实测的问题：
 * - 标签和值糊成一片（`状态 澄清确认` 连读），读不出「哪段是名、哪段是值」；
 * - 两行参差——`指派` 独占一行、`停滞 24 天` 被拆散，宽窄窗口还不一样；
 * - 已失效的只读派生值（停滞 / 最近活动）和可编辑项并排，分不清哪个能点。
 *
 * 改成网格后：**每一项一格，格内 name 在上、value 在下**，竖线连成一条表，
 * 同类信息对齐，扫一眼就是「一栏一栏的字段」。这就是这一块该有的形状。
 *
 * ## 只放「可改的配置」
 *
 * 状态 / 优先级 / 标签 / 在管 —— 四样都是能就地改的。**停滞 / 最近活动不在这里**：
 * 它们是只读派生值，挪去下面的指标卡（`BoardCardMetrics`），值不和可改项混在一起。
 * 来源会话也不在这里：它是「这张卡从哪来」的身份信息，挪到标题行。
 *
 * ## 下拉必须是产品现成的 `components/Select.tsx`
 *
 * 早先自己拼过一套 `role="listbox"`，展开是一串带框圆角块（用户原话「下拉选项怎么这么丑」）。
 * 现在直接用 `Select`：portal 定位不被裁、完整键盘、ARIA 齐全，外观与产品其它下拉一致。
 * `Select` 缺的只有「触发态就是一行文字」这一档，用它的 `inline` + `className` 覆盖实现，**没有复制组件**。
 */
import { useEffect, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import type { BoardColumn } from '../../../shared/board-protocol'
import { BOARD_COLUMN_ORDER } from '../../../shared/board-protocol'
import { Select } from '../components/Select'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { COLUMN_LABEL_KEY } from './board-shared'
import type { BoardCardFull, BoardPriority } from './board-api'

/** 优先级三档，顺序即控件顺序（P0 最紧）。 */
const PRIORITIES: readonly BoardPriority[] = ['P0', 'P1', 'P2']

/**
 * 认领会话的显示名：**有名字用名字，没有回落 id 前 8 位**。
 *
 * 为什么回落而不是留空：空白会让人以为界面坏了，或者以为「没人管」。
 * 为什么只取前 8 位：完整 uuid 36 位会把格子撑爆，而前 8 位足够在
 * `title`（完整 id 列表）里对上号。**绝不伪造一个名字**（如「会话 1」）——那会让人以为真有这个对话。
 */
function claimNameOf(claim: { sessionId: string; name?: string } | undefined): string {
  if (!claim) return ''
  const n = typeof claim.name === 'string' ? claim.name.trim() : ''
  return n || claim.sessionId.slice(0, 8)
}

export function BoardCardProps({
  card,
  priority,
  tags,
  tagInput,
  onTagInput,
  onAddTag,
  onRemoveTag,
  onPickPriority,
  onChangeColumn,
  onOpenSession,
  onClaim,
  onUnclaim
}: {
  card: BoardCardFull
  priority: BoardPriority | undefined
  tags: string[]
  tagInput: string
  onTagInput: (v: string) => void
  onAddTag: () => void
  onRemoveTag: (tag: string) => void
  onPickPriority: (p: BoardPriority) => void
  /** 就地改状态：选四列之一。 */
  onChangeColumn: (col: BoardColumn) => void
  onOpenSession: (sessionId: string) => void
  /**
   * 人工指派认领会话（弹层由父级挂，这里只负责触发）。
   * 为什么不在本组件内挂弹层：本组件是「属性表」的纯展示 + 就地编辑，
   * 弹层的开关状态属于页面级（换卡时要关掉），放这里会与父级的卡切换打架。
   */
  onClaim: () => void
  /**
   * 撤回某个会话的认领（`taskboard:unclaim`）。参数是**那一个会话的 id**：
   * 一张卡可以被多个会话共管，「结束在管」只撤当前显示的那个，不撤整张卡。
   */
  onUnclaim: (sessionId: string) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const [tagOpen, setTagOpen] = useState(false)
  const tagRef = useRef<HTMLInputElement | null>(null)

  /* 标签浮层打开时把焦点给输入框：用户点「＋」就是要打字。 */
  useEffect(() => {
    if (tagOpen) tagRef.current?.focus()
  }, [tagOpen])

  /**
   * 优先级选项。「没定」作为**同一列表里的一个选项**（不是分隔线下面另起一档）：
   * `Select` 自己管高亮与键盘，替它排除一个特殊项会拆成两套判定。
   * 值用 `''` 代表「没定」——`Select` 的 `value` 要和 option 的 `value` 同类型，不能用 undefined。
   */
  const priorityItems = [
    ...PRIORITIES.map((p) => ({ value: p as string, label: p })),
    { value: '', label: t('cf.board.priUnset') }
  ]

  return (
    <div className="bd__ptable">
      {/* ── 状态：当前列名，点开选四列之一 ── */}
      <div className="bd__pcell">
        <span className="bd__pcell__k">{t('cf.board.fieldStatus')}</span>
        <span className="bd__pcell__v">
          <Select
            inline
            className="bd__attrsel"
            aria-label={t('cf.board.fieldStatus')}
            items={BOARD_COLUMN_ORDER.map((col) => ({ value: col, label: t(COLUMN_LABEL_KEY[col]) }))}
            value={card.column}
            onChange={(col) => onChangeColumn(col)}
            display={<span className="bd__attrtext">{t(COLUMN_LABEL_KEY[card.column])}</span>}
          />
          {/*
           * **`draft` / `dragged` 的只读提示：详情页不放确认按钮，但这两个状态必须看得见。**
           *
           * 「未确认」是这张卡当前最重要的不确定性：草稿卡还没成立，拖过列的卡还没确认留在这里。
           * 详情页是阅读视图 —— **读的时候最该知道「这张卡状态不确定」**，只是不能在这里操作。
           *
           * 复用卡面同一对词条（`draftTag` / `draggedTag`），两处措辞逐字一致：
           * 同一个状态在两个屏上说法不同，会让人以为是两件事。
           * **做成 `.cf-badge.is-accent` 而不是按钮**：它是状态，不是动作。
           */}
          {card.draft && <span className="cf-badge is-accent">{t('cf.board.draftTag')}</span>}
          {card.dragged && <span className="cf-badge is-accent">{t('cf.board.draggedTag')}</span>}
        </span>
      </div>

      {/* ── 优先级：P0/P1/P2，与状态同一种视觉（文字 + 箭头），不做彩色 pill ── */}
      <div className="bd__pcell">
        <span className="bd__pcell__k">{t('cf.board.fieldPriority')}</span>
        <span className="bd__pcell__v">
          <Select
            inline
            className="bd__attrsel"
            aria-label={t('cf.board.fieldPriority')}
            items={priorityItems}
            value={priority ?? ''}
            /* 再点一次同一档 = 取消（三档之外还有「没定」这一态）。 */
            onChange={(v) => onPickPriority(v === (priority ?? '') ? ((priority ?? '') as BoardPriority) : (v as BoardPriority))}
            display={
              priority ? (
                /* 与「状态」保持**同一种视觉**：纯文字 + 箭头，不做彩色 pill
                   （用户明确要求「要 pill 都 pill，要文字都文字」）。 */
                <span className="bd__attrtext">{priority}</span>
              ) : (
                /* 三档之外还有「没定」这一态：写成可点的占位，暗示能点。 */
                <span className="bd__attrtext bd__attrempty">{t('cf.board.priUnset')}</span>
              )
            }
          />
        </span>
      </div>

      {/* ── 标签：标签条铺在格内，点「＋」加。`position: relative` 是标签浮层的定位基准 ── */}
      <div className="bd__pcell bd__pcell--tags">
        <span className="bd__pcell__k">{t('cf.board.fieldTags')}</span>
        <span className="bd__pcell__v">
          <span className="bd__tagbox">
            {tags.map((tag) => (
              <span key={tag} className="cf-badge bd__tag">
                {tag}
                <button
                  className="bd__tagx"
                  type="button"
                  onClick={() => onRemoveTag(tag)}
                  title={t('cf.board.tagRemove')}
                >
                  <X size={10} aria-hidden />
                </button>
              </span>
            ))}
            <button
              className="bd__addbtn"
              type="button"
              aria-haspopup="dialog"
              aria-expanded={tagOpen}
              title={t('cf.board.tagPlaceholder')}
              onClick={() => setTagOpen((v) => !v)}
            >
              <Plus size={11} aria-hidden />
              {t('cf.board.tagAdd')}
            </button>
          </span>
        </span>

        {/*
          标签输入浮层：**不在 `Select` 的覆盖范围**（它选的是一个已有选项，这里要新造一个值），
          所以仍然用产品的 `.select-menu` 外壳（`Rail.tsx` 的筛选浮层同款结构）。
          位置由 CSS 相对「＋」按钮定位（`.bd__tagpop`），不手写内联 style。
        */}
        {tagOpen && (
          <>
            <div className="select-menu__backdrop" role="presentation" onClick={() => setTagOpen(false)} />
            <div className="select-menu bd__attrpop" role="dialog" aria-label={t('cf.board.tagAdd')}>
              <div className="bd__attrpop--tag">
                <input
                  ref={tagRef}
                  className="cf-input"
                  value={tagInput}
                  placeholder={t('cf.board.tagPlaceholder')}
                  onChange={(e) => onTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      onAddTag()
                      setTagOpen(false)
                    }
                    if (e.key === 'Escape') setTagOpen(false)
                  }}
                />
                <button
                  className="btn btn--sm btn--primary bd__attrpop--tagadd"
                  type="button"
                  onClick={() => {
                    onAddTag()
                    setTagOpen(false)
                  }}
                  disabled={!tagInput.trim()}
                >
                  {t('cf.board.tagAdd')}
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* ── 在管（方案第二步）：谁**正在管**这张卡，与「来源」（谁建的）是两件事 ──
          **无认领时是待补状态**：空看板里所有卡都是人建的，claims 一开始必然为空，
          不提示就等于「这张卡的评论永远不会唤醒任何人」。所以用橙色提示 + 指派入口。
          有认领时给「更换」，因为指派错了要能改（认领由人触发，也必须能由人纠正）。
          会话名**可点**，点了切到那个对话去看它在干什么；`›` 用来表明「这个能点」。 */}
      <div className="bd__pcell">
        <span className="bd__pcell__k">{t('cf.board.claimsLabel')}</span>
        <span className="bd__pcell__v">
          {!card.claims?.length ? (
            <>
              <span className="cf-setrow__note--warn">{t('cf.board.claimNone')}</span>
              <button type="button" className="btn btn--sm" onClick={onClaim}>
                {t('cf.board.claimAssign')}
              </button>
            </>
          ) : (
            <>
              {/* 「在管」这个状态用现有淡色徽标标出来（`.cf-badge.is-accent`），不另造颜色；
                  它是状态而非动作，所以不做成按钮。 */}
              <span className="cf-badge is-accent">{t('cf.board.claimActive')}</span>
              {/*
                只显示**最近活跃**那一个会话，其余折叠成「N 个会话在管」。
                为什么不把三条平铺：格子本来就窄，三个会话名会把这一格撑爆，
                而用户关心的通常就是「最近那个是谁」。
                名字缺失（老数据 / 会话已删）时回落显示 id 前 8 位——**不留空白**。
              */}
              <button
                type="button"
                className="bd__sessionlink bd__claimname"
                title={(card.claims ?? []).map((c) => c.name ?? c.sessionId).join('\n')}
                onClick={() => onOpenSession((card.claims ?? [])[0].sessionId)}
              >
                {claimNameOf((card.claims ?? [])[0])}
                <span className="bd__claimgo" aria-hidden="true">
                  ›
                </span>
              </button>
              {(card.claims ?? []).length > 1 && (
                <span className="bd__claimmore">
                  {fill(t('cf.board.claimCount'), { n: String((card.claims ?? []).length) })}
                </span>
              )}
              <button type="button" className="btn btn--sm" onClick={onClaim}>
                {t('cf.board.claimChange')}
              </button>
              {/*
               * **撤回认领（`taskboard:unclaim`）只撤当前显示的这一个会话。**
               *
               * 为什么用**接收 sessionId 的函数**而不是无参回调：一张卡能被多个会话共管，
               * 界面上只显示最近活跃那一个。无参回调会让实现方按「卡上的第一个认领」去撤，
               * 而用户点的是**屏幕上那一个名字**——「显示的」和「实际撤的」必须是同一个。
               *
               * `.btn--ghost` 而非普通 `.btn`：它与「更换」是同一行的两个动作，
               * 更换是主动作，「结束在管」是退出动作，不该一样重。
               */}
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => void onUnclaim((card.claims ?? [])[0].sessionId).catch(() => {
                  /* 失败提示由上层统一弹；这里只保证 promise 不悬空。 */
                })}
              >
                {t('cf.board.claimRelease')}
              </button>
            </>
          )}
        </span>
      </div>
    </div>
  )
}

/**
 * 指标卡：四个**只读**计数 / 派生数（停滞 / 子项完成 / 决策待确认 / 提交）。
 *
 * ## 为什么单独成块、不和属性表混在一起
 *
 * 这些是算出来的读数，不是能改的配置。放同一个网格里会让用户分不清「哪个能点」。
 * 做成卡片：白底、细边、圆角，格内 name 在上、大数字在下——一眼是「读数」。
 *
 * ## 停滞用 warning 色
 *
 * 停滞天数越久越是负向信号，用 `--warning` 橙；其余数字用正文色。
 * **不用 success 绿**：绿会让人读成「正常 / 已完成」，与「很久没动」正好相反。
 */
export function BoardCardMetrics({
  staleDays,
  staleTitle,
  kidsSettled,
  kidsTotal,
  decisionsPending,
  decisionsTotal,
  commitsCount
}: {
  staleDays: number
  /** 停滞卡片的 title 提示（含完整口径说明）。 */
  staleTitle: string
  kidsSettled: number
  kidsTotal: number
  decisionsPending: number
  decisionsTotal: number
  commitsCount: number
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="bd__kpis">
      <div className="bd__kpi">
        <span className="bd__kpi__k">{t('cf.board.fieldStale')}</span>
        {staleDays > 0 ? (
          <span className="bd__kpi__n is-warn" title={staleTitle}>
            {staleDays}
            <span className="bd__kpi__u">{t('cf.board.unitDay')}</span>
          </span>
        ) : (
          <span className="bd__kpi__n is-muted" title={staleTitle}>
            —
          </span>
        )}
      </div>

      <div className="bd__kpi">
        <span className="bd__kpi__k">{t('cf.board.metricKidsDone')}</span>
        <span className="bd__kpi__n">
          {kidsSettled}
          <span className="bd__kpi__u">/ {kidsTotal}</span>
        </span>
      </div>

      <div className="bd__kpi">
        <span className="bd__kpi__k">{t('cf.board.metricDecisionsPending')}</span>
        <span className="bd__kpi__n">
          {decisionsPending}
          <span className="bd__kpi__u">/ {decisionsTotal}</span>
        </span>
      </div>

      <div className="bd__kpi">
        <span className="bd__kpi__k">{t('cf.board.commits')}</span>
        <span className="bd__kpi__n">{commitsCount}</span>
      </div>
    </div>
  )
}
