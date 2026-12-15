/**
 * 归类的详情页：**两栏骨架**（左=子卡清单，右=页签）。
 *
 * ## 为什么单独一个文件
 *
 * 到本轮为止，归类与需求共用 `BoardCardDetail.tsx`（1369 行），靠 `isCategoryCard` 在
 * 同一套骨架里开关字段。结果是归类看上去就是「少了几个字段的需求」——结构没变，只是内容少了。
 * 用户要的是**骨架级**区别：一进归类就该看到「它装了什么、做到哪了」，
 * 而一进需求该看到「这张卡要做什么、走到哪一列」。
 *
 * 所以归类走的这套拆成独立组件：`BoardCardDetail` 在 `cardType === 'category'` 时
 * 直接渲染它并 return，不再往下走工作项那套（属性表 / 指标 / 功能点 / 提交 / 验收）。
 *
 * ## 结构（自上而下）
 *
 * ```
 * 顶栏（返回 + 「归类」徽标；右侧 138px 留给系统窗口按钮）
 * 身份行（#7 · 项目 · 最近活动）      ← 与需求详情同一套类名，只少「来源会话」
 * 标题（前面带容器图标 Boxes）
 * 概览条（子卡数 · 进度 · 进度条 · 看板视图 / ＋添加子卡）
 * ├ 左：子卡（按列分组）      ┬ 右：描述 / 决策 / 动态 / 评论
 * ```
 *
 * ## 三条定死的口径
 *
 * 1. **页签里没有「子卡」**：子卡内容已经提为主位（左栏），再留一个页签就是同一份数据两处入口。
 *    剩下的四个页签用 `BoardCardTabs` 的 `category + hideKids` 裁剪，外壳与 sticky 吸附
 *    行为完全复用，不在这里另造一套页签条。
 * 2. **空列不显示分组**：四个列名挂着「0」排下来，读者要扫过四行才知道「这张归类还没拆」；
 *    一行都不显示、只留一句空态，说的是同一件事但短得多。
 * 3. **不用颜色区分列**：本仓没有「列色 token」，列一直靠列名 + 形状语言区分（界面铁律 3）。
 *    所以左栏每行不画彩色状态点，状态由**分组标题**（列名 + 计数）承担 —— 自造一套列色
 *    会与本仓「不用颜色表达状态」的既定做法打架。
 *
 * ## 窄窗
 *
 * 两栏在 1100px 以下退成单栏纵向堆叠（子卡在上、页签在下）：右栏正文最窄要给到
 * 640px 才读着不挤，加上左栏最小 320px 与栏间距，1100px 是两者的分界。
 */
import { useMemo } from 'react'
import { ChevronLeft, Columns3, Layers, Plus } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { BoardCardTabs, type BoardCardTab } from './BoardCardTabs'
import { BoardCardTags } from './BoardCardProps'
import {
  COLUMN_LABEL_KEY,
  RENDERER_COLUMN_ORDER,
  activityLabel,
  categoryProgress,
  type RendererColumn
} from './board-shared'
import { fill } from './shell-common'
import type { BoardCardFull } from './board-api'

export function BoardCategoryDetail({
  card,
  onBack,
  backLabel,
  projectName,
  kids,
  onOpenKid,
  tab,
  onTabChange,
  decisions,
  comments,
  renderPane,
  onAddChild,
  onOpenBoardView,
  tags,
  tagInput,
  onTagInput,
  onAddTags,
  onRemoveTag,
  readOnly = false
}: {
  card: BoardCardFull
  onBack: () => void
  /** 与需求详情同义：返回键文案跟着落点走（回归档 / 回父卡 / 回看板）。 */
  backLabel?: string
  /** 项目显示名。多项目后必给：`#7` 只在项目内唯一。 */
  projectName?: string
  /** 子卡（已按 `childOrder` 排好）。由上层传 —— 卡列表与写操作都在 `BoardPane` 手里。 */
  kids: BoardCardFull[]
  onOpenKid: (id: string) => void
  /** 当前页签（受控，按卡记忆在 `BoardPane`）。 */
  tab: BoardCardTab
  onTabChange: (tab: BoardCardTab) => void
  /** 右栏页签上的计数（只传归类用得上的两个）。 */
  decisions: number
  comments: number
  /** 页签正文由 `BoardCardDetail` 注入：描述/决策/动态/评论那几块渲染逻辑留在那里，
   *  本轮只搬骨架，不搬 600 行 pane 代码（一起搬会让这次改动无法按屏验收）。 */
  renderPane: (tab: BoardCardTab) => React.ReactNode
  /** 「＋ 添加子卡」：开添加弹层。**归档只读态不传**，按钮整颗不渲染。 */
  onAddChild?: () => void
  /** 「看板视图」：这张归类名下需求的四列过滤视图。归档只读态不传。 */
  onOpenBoardView?: () => void
  /**
   * 标签。**归类只有标签是能改的字段**（状态 / 优先级 / 在管对归类没有意义，第十四批）。
   *
   * 交互与需求卡详情共用 `BoardCardTags`（同一份折叠算法 / IME 处理 / 浮层），
   * 本组件只负责把它摆在标题与概览条之间。
   */
  tags: string[]
  tagInput: string
  onTagInput: (v: string) => void
  /** 收原始串，拆分与落盘在 `BoardPane` 那一层（`addTags`）。 */
  onAddTags: (raw: string) => void
  onRemoveTag: (tag: string) => void
  /** 归档只读态：只显示标签，不显示「＋ 标签」与 ×。 */
  readOnly?: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const progress = categoryProgress(kids)
  const pct = progress.total > 0 ? Math.round((progress.settled / progress.total) * 100) : 0
  const groups = useMemo(() => groupByColumn(kids), [kids])
  /* 页签可能还停在「子卡」（旧记录 / 从需求卡返回）：这一屏没有那个页签了，
     退回「描述」而不是渲染一个不存在的 pane。 */
  const safeTab: BoardCardTab = tab === 'kids' ? 'desc' : tab

  return (
    <>
      <div className="bd__detailtop">
        <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {backLabel ?? t('cf.board.back')}
        </button>
        {/* 归类的身份徽标。**不放列名**：归类不进列，`column` 只是历史残留字段。 */}
        <span className="cf-badge bd__colbadge">{t('cf.board.categoryTag')}</span>
      </div>

      <div className="bd__dtabs">
        <div className="bd__dtitlewrap">
          <div className="bd__dcol bd__dcol--head bd__catd__head">
            <div className="bd__dmeta">
              <span className="bd__dheadseq">#{card.seq}</span>
              {projectName && <span className="bd__dheadproj">{projectName}</span>}
              <span className="bd__dactivity" title={t('cf.board.activityTitleFull')}>
                {t('cf.board.fieldActivity')} {activityLabel(card.updatedAt, t)}
              </span>
            </div>
            <h1 className="bd__detailtitle bd__catd__title" title={card.title}>
              {/* 容器图标：一眼分出「这是一个装东西的归类」而不是一条需求。
                  区分靠结构（图标 / 概览条 / 左栏），不靠配色（用户本轮明确要求）。 */}
              <Layers size={22} aria-hidden className="bd__catd__titleicon" />
              <span className="bd__catd__titletext">{card.title}</span>
            </h1>
          </div>
        </div>

        {/* ── 标签行：归类唯一能改的字段 ───────────────────────────────────────
            与需求卡详情同一个组件（`BoardCardTags`），只是不套属性表的行结构。
            **0 个标签也要渲染**：那一行就是「＋ 标签」入口本身，不渲染等于没地方加。 */}
        <div className="bd__catd__tagswrap">
          <BoardCardTags
            tags={tags}
            tagInput={tagInput}
            onTagInput={onTagInput}
            onAddTags={onAddTags}
            onRemoveTag={onRemoveTag}
            readOnly={readOnly}
            compact
          />
        </div>

        {/* ── 概览条：这张归类「装了几张、做完多少、还能去哪」 ───────────────── */}
        <div className="bd__catd__ovwrap">
          <div className="bd__catd__ov">
            <span className="bd__catd__ovkids">
              {fill(t('cf.board.catdKidsCount'), { n: String(progress.total) })}
            </span>
            {progress.total > 0 && (
              <>
                <span className="bd__catd__ovprog">
                  {fill(t('cf.board.categoryProgress'), {
                    done: String(progress.settled),
                    total: String(progress.total)
                  })}
                </span>
                {/* 进度条**复用归类卡面那一条**（`.bd__catcardbar` / `.bd__catcardfill`）：
                    同一件事两处画会漂成两种粗细与两种空态。 */}
                <span className="bd__catcardbar bd__catd__ovbar">
                  <span className="bd__catcardfill" style={{ width: `${pct}%` }} />
                </span>
              </>
            )}
            <div className="bd__catd__ovacts">
              {onOpenBoardView && (
                <button type="button" className="btn btn--sm btn--ghost" onClick={onOpenBoardView}>
                  <Columns3 size={13} aria-hidden />
                  {t('cf.board.categoryBoardView')}
                </button>
              )}
              {onAddChild && (
                <button type="button" className="btn btn--sm btn--primary" onClick={onAddChild}>
                  <Plus size={13} aria-hidden />
                  {t('cf.board.addKid')}
                </button>
              )}
            </div>
          </div>
        </div>

        {/* ── 两栏：左子卡清单 / 右页签 ──────────────────────────────────────── */}
        <div className="bd__catd__cols">
          <aside className="bd__catd__kids" aria-label={t('cf.board.catdKidsPane')}>
            {groups.length === 0 ? (
              /* 空态一行字，不画插画：它要回答「确实没有、去哪加」，不是宣传功能。 */
              <p className="bd__catd__empty">
                {onAddChild ? t('cf.board.catdKidsEmpty') : t('cf.board.catdKidsEmptyReadOnly')}
              </p>
            ) : (
              groups.map(({ col, cards }) => (
                <section key={col} className="bd__catd__group">
                  <h3 className="bd__catd__grouphd">
                    <span className="bd__catd__groupname">{t(COLUMN_LABEL_KEY[col])}</span>
                    <span className="bd__catd__groupn">{cards.length}</span>
                  </h3>
                  <ul className="bd__catd__list">
                    {cards.map((kid) => (
                      <li key={kid.id}>
                        <button
                          type="button"
                          className="bd__catd__row"
                          title={kid.title}
                          onClick={() => onOpenKid(kid.id)}
                        >
                          <span className="bd__catd__seq">#{kid.seq}</span>
                          <span className="bd__catd__rowtitle">{kid.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              ))
            )}
          </aside>

          <div className="bd__catd__main">
            <BoardCardTabs
              tab={safeTab}
              onTabChange={onTabChange}
              decisions={decisions}
              /* 提交 / 验收 / 功能点 / 子卡都不参与归类：计数给 0，页签由 `category` 白名单裁掉。 */
              commits={0}
              verifications={0}
              comments={comments}
              features={0}
              kids={0}
              category
              hideKids
              closed={false}
              renderPane={(next) => renderPane(next === 'kids' ? 'desc' : next)}
            />
          </div>
        </div>
      </div>
    </>
  )
}

/**
 * 按列分组：顺序走 `RENDERER_COLUMN_ORDER`（待澄清 → 澄清确认 → 方案确认 → 实现中 → 已取消），
 * **空列不产出分组**。列序不在这里重抄一遍 —— 协议加列时抄的那份会悄悄错位。
 */
function groupByColumn(
  kids: BoardCardFull[]
): Array<{ col: RendererColumn; cards: BoardCardFull[] }> {
  const byCol = new Map<string, BoardCardFull[]>()
  for (const kid of kids) {
    const list = byCol.get(kid.column)
    if (list) list.push(kid)
    else byCol.set(kid.column, [kid])
  }
  const out: Array<{ col: RendererColumn; cards: BoardCardFull[] }> = []
  for (const col of RENDERER_COLUMN_ORDER) {
    const cards = byCol.get(col)
    if (cards && cards.length > 0) out.push({ col, cards })
  }
  /* 列值不在渲染层列序里（手改过文件 / 将来协议加列）：附在最后，别把卡弄丢 ——
     「少显示一张子卡」比「排在最后」难查得多。 */
  for (const [col, cards] of byCol) {
    if (!(RENDERER_COLUMN_ORDER as readonly string[]).includes(col)) {
      out.push({ col: col as RendererColumn, cards })
    }
  }
  return out
}
