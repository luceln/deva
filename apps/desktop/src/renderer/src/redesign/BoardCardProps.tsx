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
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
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

/** 标签行尾部那枚 `+N` 徽标的宽度估算（含与右侧「＋」按钮之间的 gap）。
 *  只在**首次测量**时用，量到真徽标之后一律以 `offsetWidth` 为准。 */
const MORE_BADGE_W = 36
/** 标签之间 / 标签与按钮之间的 gap，与 `.bd__tagbox { gap: 6px }` 同值。
 *  两者必须一致：`fitTagCount` 用这个值算宽度，写错就会算出多一个标签、行刚好溢出。 */
const TAG_GAP = 6

/**
 * 按容器可用宽度算出「一行能放下前几个标签」。
 *
 * 为什么要真量而不是按字符数估：中英文标签宽度差一倍（「i18n」vs「文案」），
 * 按字数算必然在某类标签上错位。这里对每个标签读一次 `offsetWidth`——它们本来就已经
 * 渲染在 DOM 里（下面用 `visibility: hidden` 藏起溢出的部分），不触发额外布局。
 *
 * **必须同时扣掉末尾「＋ 标签」按钮的宽度**：它是常驻的，忘了扣就会算多一个标签，
 * 结果标签行刚好溢出、`+N` 被挤出可视区（实测 960px 下 tbSW 853 > tbW 842，`+N` 整枚不见）。
 *
 * 返回 `count === tags.length` 表示全部放得下，不需要 `+N`。
 */
function fitTagCount(
  box: HTMLDivElement | null,
  tagEls: HTMLElement[],
  addBtnW: number,
  moreW: number
): number {
  if (!box) return tagEls.length
  const avail = box.clientWidth - addBtnW - (addBtnW > 0 ? TAG_GAP : 0)
  if (avail <= 0) return 0
  let used = 0
  for (let i = 0; i < tagEls.length; i++) {
    const w = tagEls[i].offsetWidth + (i > 0 ? TAG_GAP : 0)
    /* 放下这一个之后，还要给末尾的 `+N` 留位（只在真的需要折叠时）。 */
    const remaining = tagEls.length - i - 1
    const needMore = remaining > 0
    const after = used + w + (needMore ? TAG_GAP + moreW : 0)
    if (after > avail) return i
    used += w
  }
  return tagEls.length
}

export function BoardCardProps({
  card,
  hideWorkFields,
  priority,
  tags,
  tagInput,
  onTagInput,
  onAddTags,
  onRemoveTag,
  onPickPriority,
  onChangeColumn,

  onOpenSession,
  onClaim,
  onUnclaim,
  readOnly = false
}: {
  card: BoardCardFull
  priority: BoardPriority | undefined
  tags: string[]
  tagInput: string
  onTagInput: (v: string) => void
  /** 提交输入框里的原始文本：父层负责**按分隔符拆成多个标签**（逗号 / 分号 / 换行 / 顿号）、
   *  逐条 trim、与已有标签去重后再落盘。本组件只管把「要提交的原始串」交出去。 */
  onAddTags: (raw: string) => void
  onRemoveTag: (tag: string) => void
  onPickPriority: (p: BoardPriority) => void
  /**
   * 就地改状态：选四列之一。
   *
   * 这一格从详情头搬回属性区（2026-12 详情头精简）：详情头只留「返回 + 卡号标题 + 展开」，
   * 原先挂在头部的那颗可点状态胶囊（`Select`）连同「草稿 / 手工改列」两个未确认徽标一起
   * 落在这里。它和优先级、负责会话是同一类「可改的配置」，本来就该并排。
   */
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
  /**
   * 只读 / 归档态。`true` 时属性表**只展示值、不给编辑**：
   * 状态与优先级退化成纯文字（不出下拉）、隐藏指派/更换/结束负责按钮、
   * 标签不给 × 与「＋标签」入口（`+N` 仍可展开查看全部，但浮层里也不能改）。
   * 用于从「已结项 / 回收站」点开的详情——看内容，不改数据。
   */
  readOnly?: boolean
  /**
   * 归类（`cardType === 'category'`）为 `true`：**状态 / 优先级 / 在管三栏整段不渲染**，
   * 只留标签（Deva-36 第十四批）。
   *
   * 为什么不是「只读」而是一起拿掉：归类不进列、不推进、不认领会话，这三栏对它不是
   * 「暂时不能改」，而是**没有意义** —— 留着空的「状态：—」「优先级：没定」会让人以为
   * 归类也能被推进，点进去发现改不了，比不显示更糟。
   */
  hideWorkFields?: boolean
}): React.JSX.Element {
  const { t } = useI18n()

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
        {/* 「状态 / 优先级 / 在管」三格是**工作项**才有的（Deva-36 第十四批）。
            归类（`hideWorkFields`）整行不渲染，只剩下面的标签行。 */}
        {!hideWorkFields && (<>
        {/* ── 第 1 行：状态 + 优先级 + 负责会话 ──
            状态格在 9d214a2 曾删掉（理由是「顶栏那颗胶囊已能改列，属性区是同一屏写两遍」）。
            2026-12 详情头精简后顶栏不再放可点控件（只留返回 + 卡号标题 + 展开），
            换列控件没有别处可去，于是搬回这里——它不是重复，是它唯一的落点。
            草稿 / 手工改列两个「未确认」徽标跟着回来：它们是状态的一部分。 */}
        <div className="bd__prow bd__prow--pair">
        <div className="bd__pcell">
          <span className="bd__pcell__k">{t('cf.board.fieldStatus')}</span>
          <span className="bd__pcell__v">
            {card.closedAt ? (
              /* 已结项：状态值显示「已结项」，原列名降级为灰色小字，保留「这张卡原本在哪一列」的信息。 */
              <span className={`bd__attrtext bd__closedstatus`}>
                {t('cf.board.closedStatus')}
                <span className="bd__closedfrom">
                  {fill(t('cf.board.closedFromCol'), { col: t(COLUMN_LABEL_KEY[card.column]) })}
                </span>
              </span>
            ) : readOnly ? (
              <span className="bd__attrtext">{t(COLUMN_LABEL_KEY[card.column])}</span>
            ) : (
              <Select
                inline
                className="bd__attrsel"
                aria-label={t('cf.board.fieldStatus')}
                items={BOARD_COLUMN_ORDER.map((col) => ({ value: col, label: t(COLUMN_LABEL_KEY[col]) }))}
                value={card.column}
                onChange={(col) => onChangeColumn(col)}
                display={<span className="bd__attrtext">{t(COLUMN_LABEL_KEY[card.column])}</span>}
              />
            )}
            {card.draft && <span className="cf-badge is-accent">{t('cf.board.draftTag')}</span>}
            {card.dragged && <span className="cf-badge is-accent">{t('cf.board.draggedTag')}</span>}
          </span>
        </div>
        {/* ── 第 1 行尾：优先级 ── */}
        <div className="bd__pcell bd__pcell--pri">
          <span className="bd__pcell__k">{t('cf.board.fieldPriority')}</span>
          <span className="bd__pcell__v">
            {readOnly ? (
              <span className={`bd__attrtext${priority ? '' : ' bd__attrempty'}`}>
                {priority ? priority : t('cf.board.priUnset')}
              </span>
            ) : (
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
            )}
          </span>
        </div>

        {/* ── 第 1 行尾：负责会话（谁**正在管**这张卡），与「来源」（谁建的）是两件事 ──
            **位置在第一行、优先级右侧**（用户点名要求）：它是个短值，跟状态、优先级同类；
            放在第二行会被标签挤压、窄窗时把标签挤折叠。标签则独占第二行，右端不再有空洞。
            **无认领时是待补状态**：空看板里所有卡都是人建的，claims 一开始必然为空，
            不提示就等于「这张卡的评论永远不会唤醒任何人」。所以用橙色短词 + 指派入口。
            有认领时给「更换」，因为指派错了要能改（认领由人触发，也必须能由人纠正）。
            会话名**可点**，点了切到那个对话去看它在干什么；`›` 用来表明「这个能点」。 */}
        <div className="bd__pcell bd__pcell--claims">
          <span className="bd__pcell__k">{t('cf.board.claimsLabel')}</span>
          <span className="bd__pcell__v">
            {/* 无认领 / 有认领两块，原来在标签行末尾，整体搬到这里。 */}
            {!card.claims?.length ? (
              <>
                <span className="cf-setrow__note--warn" title={t('cf.board.claimNoneFull')}>{t('cf.board.claimNone')}</span>
                {/* 「指派」做成**文字链 + `→`**（参考图就是这种），不用实心按钮：
                    这一行是属性值，实心按钮会比状态、标签都重，抢走视线。
                    颜色用 `--fg-muted` 而非 accent：它是次级入口，不是当前页的主动作。
                    归档只读态（readOnly）下不渲染——不能在这里改认领。 */}
                {!readOnly && (
                <button type="button" className="bd__assignlink" onClick={onClaim}>
                  {t('cf.board.claimAssign')}
                  <span className="bd__assignarrow" aria-hidden="true">→</span>
                </button>
                )}
              </>
            ) : (
              <>
                {/*
                  只显示**最近活跃**那一个会话，其余折叠成「N 个会话负责」。
                  为什么不把三条平铺：一行里放不下三个会话名，
                  而用户关心的通常就是「最近那个是谁」。
                  名字缺失（老数据 / 会话已删）时回落显示 id 前 8 位——**不留空白**。

                  **不加「活跃」徽标**：这一格有内容本身就说明有会话在负责，
                  徽标只是把「有会话」这件事说第二遍。加上它之后一格塞五段
                  （活跃 / 名字 / N 个会话负责 / 更换 / 结束负责），实测 330px 里挤成一串，
                  名字被压到 108px 只看得见 7 个字。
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
                  /* `+2` 不是「更多」菜单，是「另有 2 个会话也在负责」。单独一个 `+N`
                     会被读成「展开更多」，所以 `title` 里补全整句。 */
                  <span
                    className="bd__claimmore"
                    title={fill(t('cf.board.claimCountFull'), { n: String((card.claims ?? []).length - 1) })}
                  >
                    {fill(t('cf.board.claimCount'), { n: String((card.claims ?? []).length - 1) })}
                  </span>
                )}

                {!readOnly && (
                <>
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
                 * 更换是主动作，「结束负责」是退出动作，不该一样重。
                 */}
                <button
                  type="button"
                  className="btn btn--sm btn--ghost"
                  onClick={() =>
                    void onUnclaim((card.claims ?? [])[0].sessionId).catch(() => {
                      /* 失败提示由上层统一弹；这里只保证 promise 不悬空。 */
                    })
                  }
                >
                  {t('cf.board.claimRelease')}
                </button>
                </>
                )}
              </>
            )}
          </span>
        </div>
        </div>
        </>)}

        {/* ── 第 2 行：标签，永不换行、放不下折叠成 `+N`。**独占一行**（负责会话已上移） ── */}
        {/* 第 2 行：标签。实现在 `BoardCardTags`（归类详情也要用同一份，不许各写一套）。 */}
        <BoardCardTags
          tags={tags}
          tagInput={tagInput}
          onTagInput={onTagInput}
          onAddTags={onAddTags}
          onRemoveTag={onRemoveTag}
          readOnly={readOnly}
        />
      </div>
  )
}

/**
 * 指标卡：四个**只读**计数 / 派生数（停滞 / 工作项完成 / 决策待确认 / 提交）。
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
/**
 * 标签行：胶囊 + 「＋ 标签」+ 折叠 `+N` + 输入浮层。
 *
 * ## 为什么从 `BoardCardProps` 里拆出来
 *
 * 逻辑一字未改，只是搬到独立组件。原因是**归类详情也要用同一份**：归类没有状态 / 优先级 /
 * 在管，只剩标签这一行（用户要能在归类上改标签，它会在左栏归类行与看板卡面上显示）。
 * 照抄一份的话，「放不下折叠成 +N」的实测算法、IME 合成态处理、浮层的点外关闭
 * 就会两处分叉 —— 那套 IME 处理踩过：Safari 在「确认候选」的 Enter 上 `isComposing` 是 false。
 *
 * `compact`：归类详情用 —— 不带「标签」二字、不套属性表的 `.bd__prow` 行
 * （「左标签右值」是属性表的语法，详情页标题下只要「胶囊 + ＋」）。
 */
export function BoardCardTags({
  tags,
  tagInput,
  onTagInput,
  onAddTags,
  onRemoveTag,
  readOnly = false,
  compact = false
}: {
  tags: string[]
  tagInput: string
  onTagInput: (v: string) => void
  /** 收原始串（逗号 / 分号 / 顿号由父层拆）：拆分口径只在父层一处。 */
  onAddTags: (raw: string) => void
  onRemoveTag: (tag: string) => void
  readOnly?: boolean
  compact?: boolean
}): React.JSX.Element {
  const { t } = useI18n()

  const [tagOpen, setTagOpen] = useState(false)
  const tagRef = useRef<HTMLInputElement | null>(null)
  /** 标签格整体（触发按钮 + 浮层）——外部点击判定用它，浮层里点啥都不算「外部」。 */
  const tagsCellRef = useRef<HTMLDivElement | null>(null)
  /**
   * IME（中文/日文等输入法）合成态标记。
   *
   * ## 为什么必须自己维护，不能只信 `nativeEvent.isComposing`
   * 拼音输入时按 Enter 是「确认候选字」，浏览器仍处在合成中。多数浏览器此时
   * `isComposing === true`，但 **Safari / 部分 IME 在「确认候选」那一下的 Enter 上
   * `isComposing` 会是 `false`**——只靠它，Enter 仍会被当成「提交标签」，把还没成词的
   * 拼音字母（如 `asdf`）存成标签，同时关掉弹层、输入框被卸载（用户看到「光标跳走」）。
   * 所以用 `onCompositionStart/End` 自行置位，`onKeyDown` 里 `isComposing || composingRef.current`
   * 任一为真就跳过提交。合成结束后再开一个极短窗口（见 `composingJustEndedRef`）兜住
   * 「compositionend 与 Enter 同帧、顺序不定」的浏览器差异。
   */
  const composingRef = useRef(false)
  /** 合成刚结束的短窗口（ms 级）：此窗口内的 Enter 也不当作提交，避免漏判。 */
  const composingJustEndedRef = useRef(false)
  const composeEndTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(
    () => () => {
      if (composeEndTimerRef.current) clearTimeout(composeEndTimerRef.current)
    },
    []
  )
  /** 统一的「把一段原始文本提交出去」入口——按钮、Enter、粘贴共用，避免逻辑漂移。
   *  拆分 / 去重交给父层（`onAddTags` 收原始串）。 */
  const submitTags = useCallback(
    (raw: string) => {
      onAddTags(raw)
      /* 父层落盘后自己也会清 `tagInput`；这里再清一次是幂等兜底（清空是提交成功后用户可见的必须行为）。 */
      onTagInput('')
      setTagOpen(false)
    },
    [onAddTags, onTagInput]
  )
  const addTagFromInput = useCallback(() => submitTags(tagInput), [submitTags, tagInput])
  /** 当前是否处在「不该提交」的合成窗口内（键盘/输入法合成中）。 */
  const isComposing = useCallback(
    () => composingRef.current || composingJustEndedRef.current,
    []
  )

  /* 点外部关掉标签浮层。**现在是纯点击浮层**：打开只靠点「＋标签 / +N」，关闭只靠
     点外部 / Esc / 提交成功。**不再有 hover 打开、hover 离开延时关闭**——
     那套是给「+N 悬停看一眼」做的，实测鼠标从标签行划向「编辑描述」就被误触发关闭。
     为什么不用 `.select-menu__backdrop`：它是 `position: fixed; inset: 0` 的全屏层，
     这里只用 document 级 `mousedown` 判外部点击即可（点浮层内 = 不算外部）。 */
  useEffect(() => {
    if (!tagOpen) return
    const onDown = (e: MouseEvent) => {
      if (tagsCellRef.current && !tagsCellRef.current.contains(e.target as Node)) setTagOpen(false)
    }
    /* Esc 关闭（readOnly 下浮层里没有输入框，keydown 得挂在 document 上才收得到）。 */
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setTagOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [tagOpen])

  /* ── 标签折叠 ──────────────────────────────────────────────────
   * 标签行永不换行；放不下时最后一位换成 `+N`，点/悬停展开全部。
   *
   * 为什么按实测宽度算而不是固定「最多显示 4 个」：容器宽度随窗口和左右分栏变化，
   * 固定数量在窄窗会溢出、宽窗又浪费。`fitTagCount` 逐个读 `offsetWidth`。
   */
  const tagboxRef = useRef<HTMLDivElement | null>(null)
  const tagElsRef = useRef<Map<string, HTMLElement>>(new Map())
  const [shownTags, setShownTags] = useState(tags.length)

  const remeasure = useCallback(() => {
    const els = tags.map((tg) => tagElsRef.current.get(tg)).filter((e): e is HTMLElement => !!e)
    /* 还没渲染全（首次布局前）就先按全量显示，量到之后立刻纠正。 */
    if (els.length !== tags.length) {
      setShownTags(tags.length)
      return
    }
    /* `+N` 与常驻的「＋ 标签」按钮都用实测宽度（都在 DOM 里），没有才用常量兜底。 */
    const box = tagboxRef.current
    const moreEl = box?.querySelector('.bd__tagmore') as HTMLElement | null
    const addEl = box?.querySelector('.bd__addbtn') as HTMLElement | null
    setShownTags(
      fitTagCount(box, els, addEl?.offsetWidth ?? 0, moreEl?.offsetWidth ?? MORE_BADGE_W)
    )
  }, [tags])

  /* 宽度变化（窗口缩放、左右分栏、字体加载）都要重算。 */
  useLayoutEffect(() => {
    remeasure()
    const box = tagboxRef.current
    if (!box || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => remeasure())
    ro.observe(box)
    return () => ro.disconnect()
  }, [remeasure])

  /* 标签浮层打开时把焦点给输入框：用户点「＋」就是要打字。 */
  useEffect(() => {
    if (tagOpen) tagRef.current?.focus()
  }, [tagOpen])

  const cell = (
        <div className="bd__pcell bd__pcell--tags" ref={tagsCellRef}>
          {!compact && <span className="bd__pcell__k">{t('cf.board.fieldTags')}</span>}
          <span className="bd__pcell__v">
            <div className="bd__tagbox" ref={tagboxRef}>
              {tags.map((tag, i) => {
                const hidden = i >= shownTags
                return (
                  <span
                    key={tag}
                    className="cf-badge bd__tag"
                    title={tag}
                    ref={(el) => {
                      if (el) tagElsRef.current.set(tag, el)
                      else tagElsRef.current.delete(tag)
                    }}
                    style={hidden ? { position: 'absolute', visibility: 'hidden', pointerEvents: 'none' } : undefined}
                    aria-hidden={hidden || undefined}
                  >
                    {/* 文本单独包一层做省略号：截断发生在胶囊内（`.bd__tagtext` 负责 ellipsis），
                        × 是 `flex:none` 兄弟，永远落在末尾、不被一起裁掉（#4）。 */}
                    <span className="bd__tagtext">{tag}</span>
                    {!readOnly && (
                    <button
                      className="bd__tagx"
                      type="button"
                      onClick={() => onRemoveTag(tag)}
                      title={t('cf.board.tagRemove')}
                    >
                      <X size={10} aria-hidden />
                    </button>
                    )}
                  </span>
                )
              })}
              {/* 折叠徽标 `+N`：**纯点击打开**（不再悬停打开）。键盘可 Tab 到、Enter/Space 触发。 */}
              {shownTags < tags.length && (
                <button
                  className="cf-badge bd__tagmore"
                  type="button"
                  aria-haspopup="dialog"
                  aria-expanded={tagOpen}
                  title={t('cf.board.tagMore')}
                  onClick={() => setTagOpen(true)}
                >
                  +{tags.length - shownTags}
                </button>
              )}
              {!readOnly && (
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
              )}
            </div>
          </span>

          {/*
            标签浮层：**不在 `Select` 的覆盖范围**（它选的是一个已有选项，这里要新造一个值），
            所以仍然用产品的 `.select-menu` 外壳（`Rail.tsx` 的筛选浮层同款结构）。
            位置由 CSS 相对「＋」按钮定位（`.bd__tagpop`），不手写内联 style。

            **只列被折叠的标签（`tags.slice(shownTags)`），不重复行里已经看得见的那些**：
            溢出的 popover 只补充主视图看不到的部分，再列一遍是噪音、面板也挤。
            行内可见判定与这里取的隐藏集合共用同一份 `shownTags`（不各算各的）。
            归档只读态（readOnly）下，`+N` 仍能展开查看被折叠的标签，但浮层内不出现输入框（不能新增）。
          */}
          {tagOpen && (
            <div className="select-menu bd__attrpop" role="dialog" aria-label={t('cf.board.fieldTags')}>
              {/* 只放隐藏项；长标签在面板里**换行显示全文**（面板是看全被折叠内容的唯一机会，
                  与行内那排的「省略号」分工不同）。超长单标签也不会被裁。 */}
              {tags.length > shownTags && (
                <div className="bd__tagpoplist">
                  {tags.slice(shownTags).map((tag) => (
                    <span key={tag} className="cf-badge bd__tag">
                      <span className="bd__tagtext">{tag}</span>
                      {!readOnly && (
                      <button
                        className="bd__tagx"
                        type="button"
                        onClick={() => onRemoveTag(tag)}
                        title={t('cf.board.tagRemove')}
                      >
                        <X size={10} aria-hidden />
                      </button>
                      )}
                    </span>
                  ))}
                </div>
              )}
              {!readOnly && (
              <div className="bd__attrpop--tag">
                <input
                  ref={tagRef}
                  className="cf-input"
                  value={tagInput}
                  placeholder={t('cf.board.tagPlaceholder')}
                  onChange={(e) => onTagInput(e.target.value)}
                  onPaste={(e) => {
                    /* 单行 `<input>` 会把粘贴文本里的换行消毒成空格，等到 `onChange` 已经丢了分隔边界。
                       所以在 paste 阶段直接读剪贴板原文：含换行（或逗号/分号）就是多值粘贴，一次拆成多个标签；
                       普通单值仍走默认粘贴（保留用户随后继续编辑的能力）。 */
                    const text = e.clipboardData.getData('text')
                    if (/[\n\r,，;；、]/.test(text)) {
                      e.preventDefault()
                      submitTags(text)
                    }
                  }}
                  onCompositionStart={() => {
                    composingRef.current = true
                    composingJustEndedRef.current = false
                    if (composeEndTimerRef.current) clearTimeout(composeEndTimerRef.current)
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false
                    /* compositionend 与 Enter 谁先到因浏览器而异：结束后再开一个 60ms 窗口，
                       窗口内的 Enter 一律不提交（用户还要继续敲或刚选定候选字）。 */
                    composingJustEndedRef.current = true
                    if (composeEndTimerRef.current) clearTimeout(composeEndTimerRef.current)
                    composeEndTimerRef.current = setTimeout(() => {
                      composingJustEndedRef.current = false
                    }, 60)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      /* IME 合成中按 Enter 是「确认候选字」，绝不当提交。 */
                      if (e.nativeEvent.isComposing || isComposing()) return
                      e.preventDefault()
                      addTagFromInput()
                    }
                    if (e.key === 'Escape') setTagOpen(false)
                  }}
                />
                <button
                  className="btn btn--sm btn--primary bd__attrpop--tagadd"
                  type="button"
                  onClick={addTagFromInput}
                  disabled={!tagInput.trim()}
                >
                  {t('cf.board.tagAdd')}
                </button>
                {/* 批量添加提示：输入框下常驻一行小字，否则没人知道能一次加多个（提示与实际行为一致——
                    逗号/分号/顿号都会在 submitTags 里拆开）。 */}
                <span className="cf-setrow__note bd__tagbatchnote">{t('cf.board.tagBatchNote')}</span>
              </div>
              )}
            </div>
          )}
        </div>
  )

  return compact ? cell : <div className="bd__prow">{cell}</div>
}

export function BoardCardMetrics({
  staleDays,
  staleTitle,
  kidsSettled,
  kidsTotal,
  decisionsPending,
  decisionsTotal
}: {
  staleDays: number
  /** 停滞卡片的 title 提示（含完整口径说明）。 */
  staleTitle: string
  kidsSettled: number
  kidsTotal: number
  decisionsPending: number
  decisionsTotal: number
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="bd__kpis">
      {/* **首屏只留「当前列」与必要异常。** 这一排原来有四格（停滞 / 工作项 / 决策 / 提交），
          其中「0/0」「0」这类空读数每张卡都占一格：读者从「有没有事」变成「读四个数」。
          现在：停滞只在真的停滞时出现（不再画一个「—」占位）；
          工作项没有就说「未拆解」，不写 0/0；决策没有就整格不渲染；
          提交数归「提交」页签（那里本来就有计数），首屏不再重复。 */}
      {staleDays > 0 && (
        <div className="bd__kpi">
          <span className="bd__kpi__k">{t('cf.board.fieldStale')}</span>
          <span className="bd__kpi__n is-warn" title={staleTitle}>
            {staleDays}
            <span className="bd__kpi__u">{t('cf.board.unitDay')}</span>
          </span>
        </div>
      )}

      <div className="bd__kpi">
        <span className="bd__kpi__k">{t('cf.board.metricKidsDone')}</span>
        {kidsTotal > 0 ? (
          <span className="bd__kpi__n">
            {kidsSettled}
            <span className="bd__kpi__u">/ {kidsTotal}</span>
          </span>
        ) : (
          /* 没有工作项不是「完成了 0/0」，是「还没拆」。 */
          <span className="bd__kpi__n is-muted">{t('cf.board.categoryNoKids')}</span>
        )}
      </div>

      {decisionsTotal > 0 && (
        <div className="bd__kpi">
          <span className="bd__kpi__k">{t('cf.board.metricDecisionsPending')}</span>
          <span className="bd__kpi__n">
            {decisionsPending}
            <span className="bd__kpi__u">/ {decisionsTotal}</span>
          </span>
        </div>
      )}
    </div>
  )
}
