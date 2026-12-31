import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { COLUMN_LABEL_KEY } from './board-shared'
import type { SentenceItem, SentenceOverview } from '../../../shared/items-overview'

/** 展开后每类先露这么多条，其余折成「还有 N 条」——一张事项挂十几张卡时不把左栏撑爆。 */
const REFS_PREVIEW = 4
/**
 * 每段先渲染这么多条，其余由底部「还有 N 条」一次性展开（GitLab Pajamas 的 Show more 写法；
 * Vercel Geist 建议截断前先展示 5–10 行）。展开后不会再有「收起」。
 */
const SHOW_FIRST = 5

/** 三组：正在做 / 准备做 / 已完成（协议 `SentenceState`，主进程已分组排序，界面只按它分段落）。 */
type ItemBucket = 'doing' | 'prep' | 'done'

/** 「在跑」= 这条事项的 `reasons` 里有正在跑回合的会话（主进程放在最前，合并后也保留）。 */
const isLive = (item: SentenceItem): boolean => item.reasons.includes('running')

/**
 * #76 段头缝的根因与修法。
 *
 * 根因不是布局缝隙（段头 rect 层面严丝合缝），而是**非整数 DPR 下的抗锯齿混色**：滚动内容里的段头
 * 边缘落在设备像素中间（dpr 1.25 时 29.328px 的段头高 × 1.25 不是整数），抗锯齿把滚过的卡片 / 字
 * 混进边界那半行；段头随滚动每动 1px，边界在设备像素格里的落点也变，混出来的量随之变，肉眼就是
 * 「贴底段头上一行隐隐透字」。
 *
 * 修法：在贴底段头的背后垫一条**固定不动的不透明面板色**（`.cf-items__band`，sticky 贴在滚动视口
 * 底部、z-index 低于段头、盖在内容之上）。它的高度取贴底段头高度的整设备像素累加（+1 设备像素余量
 * 吃抗锯齿尾巴），且不随滚动移动 → 上下边都落在整设备像素上，本身画出来是硬边；段头边缘那半行
 * 混到的就是同色面板，不再透字。段头高度与行内 `bottom` 同样取整到整设备像素，让贴底组的外沿也
 * 落在整设备像素上。
 */
/**
 * 左栏「最近事项」面板：整列替换会话列表（`Rail.tsx` 的 `overviewView`），不新增列、不改列宽。
 *
 * ## #76 定稿：近 7 天事实活动流
 *
 * - **不调模型、没有 AI 摘要**：标题由事实直接拼：有卡用第一张卡（`#seq 标题`），纯会话用会话名。
 *   没有「正在整理…」/「摘要暂不可用」这类占位，也没有模型选择入口。
 * - **三组由主进程给出并排好序**（`SentenceItem.state`：`doing` / `prep` / `done`），渲染层只按
 *   `state` 分段渲染、不再自己重算分档或重排（两处规则迟早不一致）。协议口径见 `shared/items-overview.ts`。
 * - **正在做**（最上面，常显）：在跑会话置顶，其余按最近活动倒序（实现中 / 方案确认的卡）。
 * - **准备做**（第二段）：还没动工的卡（待澄清 / 澄清确认）与带未完成清单的会话，按创建时间倒序。
 * - **已完成**（最底，铁底）：结项 / 清单完成 / 刚交差的成员会话。
 * - **三段同一形态、都可折叠**（用户定稿：不另造样式区分）：段头（chevron + 标题 + 数量）用
 *   `cf-items__hd is-btn cf-rel__sechd`，展开后是 `cf-rel__cards`。
 * - **段头吸顶 + 收起段头贴底（#76 第九版，最终模型 v2，用户定稿）**：整面板就是 `.cf-items` 一个
 *   滚动容器，按固定顺序平铺「正在做 → 准备做 → 已完成」：段头 → 条目 → 段头 → 条目…。
 *   三个段头都是滚动容器的直接子元素（收起的头只有头大小还要能贴底，包进 section 就没有可粘范围）。
 *   - 展开的段头 `is-open`：`position: sticky; top: 0`（不透明底），吸顶边界 = 整个滚动内容，
 *     下一个段头顶上来把它自然顶掉，往回滚恢复。
 *   - 收起的段头 `is-closed`：`position: sticky; bottom: 0`（不透明底）。它自然位置在内容末尾，
 *     内容一屏装得下时就在自然位置跟着走；内容多、滚不到它时贴在滚动视口底部；多个收起头按
 *     行内 `bottom` 叠放（最后一个 head bottom:0、前一个 = 后一个头高 …），滚到最后回到自然位置。
 *   点段头只翻转本段（`aria-expanded` 同步、chevron 一直渲染），不动别的段的头与内容、
 *   不做互斥手风琴、不自动滚动。默认：正在做展开，准备做、已完成收起。
 * - **一根滚动条**：`.cf-items`（height:100% 撑满 `.cf-list`，外层不再滚）是唯一滚动容器；
 *   段内不自设 max-height（段内滚动 = 嵌套滚动条）。
 *   「正在做」是主内容段、**全显不截断**；「准备做」「已完成」两段先渲染前 `SHOW_FIRST` 条，
 *   多了在底部给一行「还有 N 条」一次性展开（展开后按钮消失、不留收起）。
 * - **等用户回答的条目不进列表**：主进程已把待决请求丢掉（停靠区已有入口），协议里也不再出现
 *   `ask` / `plan` / `mount` / `dispatch` 这类原因 token。
 * - **状态一眼可分**：在跑＝成功色圆点 + 字；其余（实现中 / 方案确认 / 待澄清…）是灰字。
 *   不整行染色、不堆单边色轨。
 *
 * 视觉照「变更记录」面板（`ReleaseSummaryPane.tsx`）的三级层次：段标题 12/600 muted + 1px 分隔 →
 * 条目卡 13/600 带 1px 边框 → 次级信息 11 subtle。
 *
 * 数据为空 vs 读不到：`data === null` 是「没取到」（`failed` 时给一句话 + 重试）；`data.items` 为空
 * 才是「真的没有在推进的事」——两者不能画成同一个样子（见 `use-items-overview.ts` 的注释）。
 */
export function ItemsOverviewPane({
  data,
  failed,
  onRetry,
  onOpenThread,
  onOpenBoardCard
}: {
  data: SentenceOverview | null
  /** 取数失败（`data` 为 null 时才有意义）：给一句话 + 重试，不拿空数据假装「没有事」。 */
  failed: boolean
  onRetry: () => void
  onOpenThread: (id: string) => void
  onOpenBoardCard: (cardId: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  /** 当前展开的事项（同时只展开一条：左栏窄，两条一起展开就把别的挤走了）。 */
  const [openKey, setOpenKey] = useState<string | null>(null)
  /**
   * 三段都在同一个滚动流里、都可折叠：正在做默认展开，准备做、已完成默认收起。
   * 状态放在这里：数据刷新重渲染时不重置；滚动绝不改任何段的状态，点开也不自动滚动。
   */
  const [doingOpen, setDoingOpen] = useState(true)
  const [prepOpen, setPrepOpen] = useState(false)
  const [doneOpen, setDoneOpen] = useState(false)
  const headRefs = useRef<Record<ItemBucket, HTMLButtonElement | null>>({ doing: null, prep: null, done: null })
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const bandRef = useRef<HTMLDivElement | null>(null)
  const topBandRef = useRef<HTMLDivElement | null>(null)
  /**
   * 段头一律 `sticky; top: 0` + 行内 `bottom: <下方段头高度累加>`（不分展开 / 收起，见 CSS 注释）：
   * - 自然位置还在视口下方 → `bottom` 约束把它顶在滚动视口底部；多个同时被顶住时叠成一列；
   * - 自然位置进入视口 → 在自然位置跟内容走（既不贴顶也不贴底）；
   * - 滚过之后 → `top: 0` 贴顶。
   * 这里只写行内值、不 setState：段头的整设备像素高度与 bottom 累加，以及两块垫色（`.cf-items__band`，
   * 贴顶组 / 贴底组各一块）的整数 CSS 高度与 translateY 微调，见上面注释。滚动回调里只在
   * 贴顶 / 贴底组变化时才写 style。
   */
  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    const order: ItemBucket[] = ['doing', 'prep', 'done']
    const keys = order.filter((k) => headRefs.current[k])
    if (!scroller || keys.length === 0) return
    const els = keys.map((k) => headRefs.current[k] as HTMLButtonElement)
    let heightsDev: number[] = []
    let offsetsDev: number[] = []
    let raf = 0

    /** 把一块垫色放到「从 sr 的某一边起、跨 dev 个设备像素」的位置：高度给整数 CSS、再用 transform 顶边到整设备像素。 */
    const placeBand = (el: HTMLDivElement | null, fromTop: boolean, dev: number, sr: DOMRect, dpr: number): void => {
      if (!el) return
      let next = '0'
      if (dev > 0) {
        const hCss = Math.ceil(dev / dpr)
        let nudged: number
        if (fromTop) {
          const bottomCss = sr.top + hCss
          nudged = Math.round(bottomCss * dpr) / dpr - bottomCss
        } else {
          const topCss = sr.bottom - hCss
          nudged = Math.round(topCss * dpr) / dpr - topCss
        }
        next = `${hCss}|${nudged.toFixed(4)}`
      }
      if (el.dataset.k === next) return
      el.dataset.k = next
      const [h, ty] = next === '0' ? ['0', ''] : next.split('|')
      el.style.height = `${h}px`
      el.style.transform = ty ? `translateY(${ty}px)` : ''
    }

    /**
     * 按当前滚动位置算两头的垫色高度：贴底段头后缀（+1 设备像素余量）与贴顶段头前缀（+1 设备像素）。
     * 段头边缘的抗锯齿只混到同色垫色上，不再透字。
     */
    const syncBand = (): void => {
      const dpr = window.devicePixelRatio || 1
      const sr = scroller.getBoundingClientRect()
      const rects = els.map((el) => el.getBoundingClientRect())
      let topCount = 0
      for (let i = 0; i < els.length; i++) {
        if (Math.abs(rects[i].top - sr.top) < 0.01) topCount = i + 1
        else break
      }
      /* 从头往后数贴底的后缀：第 i 个头贴底 ⇔ 底边 = 视口底 - 它后面的头高累加。 */
      let bottomStart = els.length
      for (let i = els.length - 1; i >= 0; i--) {
        const expectedBottom = sr.bottom - offsetsDev[i] / dpr
        if (Math.abs(rects[i].bottom - expectedBottom) < 0.01 && i >= topCount) bottomStart = i
        else break
      }
      const topDev = topCount === 0 ? 0 : heightsDev.slice(0, topCount).reduce((a, b) => a + b, 0) + 1
      const bottomDev = bottomStart === els.length ? 0 : heightsDev.slice(bottomStart).reduce((a, b) => a + b, 0) + 1
      placeBand(topBandRef.current, true, topDev, sr, dpr)
      placeBand(bandRef.current, false, bottomDev, sr, dpr)
    }

    /** 量自然高度 → 取整到整设备像素 → 写 height 与 bottom 累加 → 更新垫色高度。dpr / 尺寸变了要重来。 */
    const measure = (): void => {
      const dpr = window.devicePixelRatio || 1
      for (const el of els) el.style.height = ''
      heightsDev = els.map((el) => Math.max(1, Math.round(el.getBoundingClientRect().height * dpr)))
      els.forEach((el, i) => {
        el.style.height = `${(heightsDev[i] / dpr).toFixed(4)}px`
      })
      /* 写完后按实测高度重读（内容有 min-height 等约束时以实际为准），再算 bottom 累加。 */
      heightsDev = els.map((el) => Math.max(1, Math.round(el.getBoundingClientRect().height * dpr)))
      offsetsDev = els.map((_, i) => heightsDev.slice(i + 1).reduce((a, b) => a + b, 0))
      els.forEach((el, i) => {
        el.style.bottom = `${(offsetsDev[i] / dpr).toFixed(4)}px`
      })
      syncBand()
    }

    const onScroll = (): void => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        syncBand()
      })
    }
    let mq: MediaQueryList | null = null
    function bindDpr(): void {
      mq?.removeEventListener('change', onDprChange)
      mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      mq.addEventListener('change', onDprChange)
    }
    function onDprChange(): void {
      bindDpr()
      measure()
    }
    measure()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', measure)
    bindDpr()
    return () => {
      if (raf) cancelAnimationFrame(raf)
      scroller.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', measure)
      mq?.removeEventListener('change', onDprChange)
    }
  }, [doingOpen, prepOpen, doneOpen, data])
  /**
   * 段头是开关（原地展开 / 收起）：只翻转本段，不动别的段的头与内容（不做互斥手风琴），也不自动滚动。
   */
  const toggleSegment = (which: ItemBucket): void => {
    if (which === 'doing') setDoingOpen(!doingOpen)
    else if (which === 'prep') setPrepOpen(!prepOpen)
    else setDoneOpen(!doneOpen)
  }
  /**
   * 「准备做」「已完成」两段先渲染前 `SHOW_FIRST` 条，底部一行「还有 N 条」一次性展开
   * （展开后按钮消失、不留收起）。截断时不渲染后面的行（不进 tab 顺序）；「正在做」全显不截断。
   */
  const [shown, setShown] = useState<Record<'prep' | 'done', number>>({
    prep: SHOW_FIRST,
    done: SHOW_FIRST
  })

  if (!data) {
    return (
      <div className="cf-items">
        <div className="cf-empty">
          {failed ? t('cf.items.loadFailed') : t('cf.items.title')}
          {failed && (
            <button className="cf-empty__action" onClick={onRetry}>
              {t('cf.items.retry')}
            </button>
          )}
        </div>
      </div>
    )
  }

  const ageText = (days: number): string =>
    days <= 0 ? t('cf.items.today') : fill(t('cf.items.daysAgo'), { n: String(days) })
  /** 准备做按创建时间排，那一行上的天数也按创建说（`cards[0].createdDaysAgo`，主进程算好）。 */
  const createdText = (days: number): string =>
    days <= 0 ? t('cf.items.createdToday') : fill(t('cf.items.createdDaysAgo'), { n: String(days) })

  /**
   * 原因 token → 文案。查表顺序：先问非列名的原因 token（`running` / `todos` / `closed` / `member`），
   * 再问看板列名（`building` / `planned` / `clarify` / `clarified` 这类），都查不到就**原样露出**
   * 这个字符串，绝不换成中性占位——露出来才看得出是漏了映射。
   */
  const REASON_KEY: Record<string, string> = {
    running: 'cf.items.running',
    todos: 'cf.items.chipTodos',
    closed: 'cf.items.viaClosed',
    member: 'cf.items.viaMember'
  }
  const reasonText = (r: string | undefined): string => {
    if (!r) return ''
    const key = REASON_KEY[r] ?? (COLUMN_LABEL_KEY as Record<string, string | undefined>)[r]
    return key ? t(key) : r
  }

  const colText = (column: string): string => {
    const key = (COLUMN_LABEL_KEY as Record<string, string | undefined>)[column]
    return key ? t(key) : column
  }

  /** 行标题：有卡用第一张卡（`#92 标题`），纯会话用会话名。文案全来自事实。 */
  const headOf = (item: SentenceItem): { seq: number | null; text: string } => {
    const c = item.cards[0]
    if (c) return { seq: c.seq, text: c.title }
    const s = item.sessions[0]
    return { seq: null, text: s ? s.title || t('chat.untitled') : '' }
  }

  /**
   * 行上显示的原因：直接取主进程给的 `reason`（= `reasons[0]`，已按紧急度排好，在跑时就是 `running`）。
   * 渲染层不再自己重排优先级。
   */
  const topReasonOf = (item: SentenceItem): string => item.reason || item.reasons[0] || ''

  /** 行内状态标记：在跑＝成功色圆点 + 字；其余是灰字（实现中 / 方案确认 / 待澄清 / 清单 / 已结项…）。 */
  const statusTag = (item: SentenceItem): React.JSX.Element | null => {
    if (isLive(item)) {
      return <span className="cf-items__tag is-live">{t('cf.items.running')}</span>
    }
    const txt = reasonText(topReasonOf(item))
    return txt ? <span className="cf-items__tag">{txt}</span> : null
  }

  /** 「其余原因」：展开后列 `reasons` 里除行上那个之外的其余 token（合并后不丢原因）。 */
  const restReasonsOf = (item: SentenceItem): string[] => {
    const top = topReasonOf(item)
    return Array.from(new Set(item.reasons)).filter((r) => r !== top)
  }

  /** 展开区（关联卡 / 关联会话 / 其余原因）：三档条目共用，不各写一份。 */
  const refsOf = (item: SentenceItem): React.JSX.Element => {
    const restReasons = restReasonsOf(item)
    return (
      <div className="cf-items__refs">
        {restReasons.length > 0 && (
          <div className="cf-items__refgroup">
            <div className="cf-items__refhd">{t('cf.items.otherReasons')}</div>
            <div className="cf-items__reasons">
              {restReasons.map((r) => (
                <span key={r} className="cf-items__chip">
                  {reasonText(r)}
                </span>
              ))}
            </div>
          </div>
        )}
        {item.cards.length > 0 && (
          <div className="cf-items__refgroup">
            <div className="cf-items__refhd">{t('cf.items.refsCards')}</div>
            {item.cards.slice(0, REFS_PREVIEW).map((c) => (
              <button
                type="button"
                key={c.id}
                className="cf-items__refcard"
                onClick={() => onOpenBoardCard(c.id)}
              >
                <span className="cf-items__reftitle">
                  <span className="cf-items__seq">#{c.seq}</span>
                  {c.title}
                </span>
                <span className="cf-items__chip">{colText(c.column)}</span>
                <span className="cf-items__age">{ageText(c.activityDaysAgo)}</span>
              </button>
            ))}
            {item.cards.length > REFS_PREVIEW && (
              <div className="cf-items__rest">
                {fill(t('cf.items.more'), { n: String(item.cards.length - REFS_PREVIEW) })}
              </div>
            )}
          </div>
        )}
        {item.sessions.length > 0 && (
          <div className="cf-items__refgroup">
            <div className="cf-items__refhd">{t('cf.items.refsSessions')}</div>
            {item.sessions.slice(0, REFS_PREVIEW).map((s) => (
              <button
                type="button"
                key={s.id}
                className="cf-items__refsession"
                onClick={() => onOpenThread(s.id)}
              >
                <span className="cf-items__reftitle">{s.title || t('chat.untitled')}</span>
                <span className="cf-items__age">{ageText(s.activityDaysAgo)}</span>
              </button>
            ))}
            {item.sessions.length > REFS_PREVIEW && (
              <div className="cf-items__rest">
                {fill(t('cf.items.more'), { n: String(item.sessions.length - REFS_PREVIEW) })}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  /** 正在做 / 准备做 / 已完成 的条目：一张带边框的卡（标题在上、状态与计数在下）。 */
  const itemRow = (item: SentenceItem): React.JSX.Element => {
    const open = openKey === item.key
    const head = headOf(item)
    const headLabel = head.seq != null ? `#${head.seq} ${head.text}` : head.text
    /* 准备做按创建时间排，行上的天数也跟着显示「创建了几天」（有卡时），不然看着像乱序。 */
    const created = item.state === 'prep' && item.cards[0] ? item.cards[0].createdDaysAgo : null
    return (
      <li key={item.key} className="cf-rel__card">
        <button
          type="button"
          className="cf-items__refcard cf-rel__cardhd"
          aria-expanded={open}
          onClick={() => setOpenKey(open ? null : item.key)}
        >
          <span className="cf-items__cardmain">
            <span className="cf-rel__cardtitle" title={headLabel}>
              {head.seq != null && <span className="cf-items__seq">#{head.seq}</span>}
              {head.text}
            </span>
            <span className="cf-items__meta">
              {statusTag(item)}
              {item.cards.length > 0 && (
                <span className="cf-items__chip">
                  {fill(t('cf.items.cardCount'), { n: String(item.cards.length) })}
                </span>
              )}
              {item.sessions.length > 0 && (
                <span className="cf-items__chip">
                  {fill(t('cf.items.sessionCount'), { n: String(item.sessions.length) })}
                </span>
              )}
              <span className="cf-items__age">
                {created != null ? createdText(created) : ageText(item.daysAgo)}
              </span>
            </span>
          </span>
          <ChevronRight size={12} className={`cf-items__chev${open ? ' is-open' : ''}`} aria-hidden />
        </button>
        {open && refsOf(item)}
      </li>
    )
  }

  /*
   * 分段：按主进程给的 `state` 分三段、保持协议顺序（分档与组内排序都在主进程做，见
   * `shared/items-overview.ts`；渲染层不再自己重排一遍）。
   */
  const doing = data.items.filter((i) => i.state === 'doing')
  const prep = data.items.filter((i) => i.state === 'prep')
  const done = data.items.filter((i) => i.state === 'done')

  if (doing.length === 0 && prep.length === 0 && done.length === 0) {
    return (
      <div className="cf-items">
        <div className="cf-empty">{t('cf.items.empty')}</div>
      </div>
    )
  }

  /** 准备做 / 已完成两段的条目列表 + 底部一行「还有 N 条」（超过 `SHOW_FIRST` 才出；点后一次性全出、按钮消失）。 */
  const rowsOf = (bucket: 'prep' | 'done', items: SentenceItem[]): React.JSX.Element => {
    const limit = shown[bucket]
    return (
      <>
        <ul className="cf-rel__cards">{items.slice(0, limit).map(itemRow)}</ul>
        {items.length > limit && (
          <button
            type="button"
            className="cf-items__more"
            onClick={() => setShown((s) => ({ ...s, [bucket]: items.length }))}
          >
            {fill(t('cf.items.more'), { n: String(items.length - limit) })}
          </button>
        )}
      </>
    )
  }

  /*
   * 段头（带 chevron 的整行开关）：三段同一形态，原地 toggle 本段；chevron 永远在（展开向下 / 收起向右）。
   * 展开 / 收起都 `sticky; top: 0` + 行内 `bottom`（贴顶 / 贴底由自然位置决定，见 CSS 注释与上面的
   * useLayoutEffect），所以点开一个贴底的段头，它的头仍在底部贴底不动。
   */
  const segHead = (which: ItemBucket, label: string, count: number, open: boolean): React.JSX.Element => (
    <button
      ref={(el) => {
        headRefs.current[which] = el
      }}
      type="button"
      className={`cf-items__hd is-btn cf-rel__sechd ${open ? 'is-open' : 'is-closed'}`}
      aria-expanded={open}
      onClick={() => toggleSegment(which)}
    >
      {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
      <span className="cf-items__hdt cf-rel__sectitle">{label}</span>
      <span className="cf-items__hdc cf-rel__seccount">{count}</span>
    </button>
  )

  /*
   * 布局（#76 第九版，最终模型 v3「所有段头统一 sticky top + bottom」）：整面板就是 `.cf-items`
   * 一个滚动容器，按固定顺序平铺：口径行 → 正在做头 → 正在做条目 → 准备做头 → 准备做条目 →
   * 已完成头 → 已完成条目。段头都是滚动容器的直接子元素，不分展开 / 收起都 sticky（top:0 +
   * 行内 bottom，见 segHead 与 CSS），收起的头只有头大小也不影响贴底：包进 section 会没有可粘范围。
   * 空段不渲染（连段头一起）。
   */
  return (
    <div className="cf-items__wrap">
      <div className="cf-items" ref={scrollerRef}>
      <div className="cf-items__window">
        {fill(t('cf.items.window'), { n: String(data.windowDays) })}
      </div>

      {doing.length > 0 && segHead('doing', t('cf.items.stateDoing'), doing.length, doingOpen)}
      {doing.length > 0 && doingOpen && <ul className="cf-rel__cards">{doing.map(itemRow)}</ul>}

      {prep.length > 0 && segHead('prep', t('cf.items.statePrep'), prep.length, prepOpen)}
      {prep.length > 0 && prepOpen && rowsOf('prep', prep)}

      {done.length > 0 && segHead('done', t('cf.items.stateDone'), done.length, doneOpen)}
      {done.length > 0 && doneOpen && rowsOf('done', done)}
      </div>
      {/* 贴底段头背后的不透明垫色（#76 段头缝）：高度由 layout effect 写进 `--cf-items-band`。
          放在滚动容器外面（不是 sticky）——sticky 元素随滚动会有亚像素晃动，自己就成了一条缝。 */}
      <div className="cf-items__band cf-items__band--top" aria-hidden="true" ref={topBandRef} />
      <div className="cf-items__band" aria-hidden="true" ref={bandRef} />
    </div>
  )
}
