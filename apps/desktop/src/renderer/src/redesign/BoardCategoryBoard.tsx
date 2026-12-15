import { useMemo } from 'react'
import type { BoardCard } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { activityLabel, cardLastAt, categoryProgress } from './board-shared'
import { fill } from './shell-common'

/**
 * 归类看板：把所有**归类**排成一张卡片网格（第十六批，用户拍板「既要又要」）。
 *
 * ## 它为什么存在
 *
 * 左栏归类组只能显示「名字 + N/M」，用户原话：「这样能看清楚都有哪些归类，
 * 而且归类相关信息有一部分能直接展示在看板卡片上。现在只能看到一个名字。」
 * 于是左栏保留当**导航**，这里加一层**概览**：一张卡上摊开它对外的全部身份信息
 * （序号、标题、描述摘要、进度、标签、最近活动），扫一眼就知道每张归类分别是什么、走到哪了。
 *
 * ## 它不是什么
 *
 * - **不是归类视图**：归类视图（点详情里的「看板视图」）是「这张归类名下的需求，按列排」，
 *   一次只看一张归类、且要显示子卡的工作项字段。这里一次看全部归类，只显示归类自己的属性。
 * - **不显示子卡**：子卡的明细在归类详情的「子卡」页签里。这一屏放进来就是把概览做成了列表。
 *
 * ## 空归类的处理
 *
 * 进度区写「未拆解」而不是 `0/0`：`0/0` 与满进度（`5/5`）在一条空进度条上长得几乎一样，
 * 网格里扫一遍分不出哪张还没拆。空归类是正常状态（第十四批起身份由 `cardType` 定），
 * 不是脏数据，所以也不能整张卡画成禁用色。
 */
export function BoardCategoryBoard({
  categories,
  kidsOf,
  searching = false,
  onOpen
}: {
  /** 要展示的归类。**调用方已按搜索词筛过**（未筛时就是当前板的全部归类）。 */
  categories: BoardCard[]
  /** 归类 id → 它的子卡。与列视图共用 `BoardPane.childrenOf`，不另算一份。 */
  kidsOf: Map<string, BoardCard[]>
  /** 是否处在「有搜索词」的状态：决定空态说「还没有归类」还是「没有匹配的归类」。 */
  searching?: boolean
  /** 点整张卡 → 进这张归类的详情页。 */
  onOpen: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()

  /* 按最近活动倒序：最近动过的排前面（用户要的是「哪些归类还在动」这个视角）。
     排序键与卡面「最近活动」同源（`cardLastAt`），不另编一个「最后修改时间」口径。 */
  const items = useMemo(() => {
    const rows = categories.map((card) => {
      const kids = kidsOf.get(card.id) ?? []
      return { card, kids, progress: categoryProgress(kids), at: cardLastAt(card) }
    })
    return rows.sort((a, b) => b.at - a.at)
  }, [categories, kidsOf])

  if (items.length === 0) {
    return (
      <div className="bd__allmt">
        {/* 空态复用整板空态那一套（`.bd__allmt` + `.cf-empty`）：同一屏里「没东西」长一个样，
            用户不用学两种空。文案必须说清下一步 —— 「还没有归类」本身不解决任何问题。
            **两种情况分开说**：一张归类都没有（给下一步：去新建），还是搜索没命中
            （给下一步：清掉搜索词）。以前两者都写「还没有归类」，搜一次就以为归类没了。 */}
        <div className="cf-empty">
          {searching ? t('cf.board.categorySearchEmpty') : t('cf.board.categoryBoardEmpty')}
        </div>
      </div>
    )
  }

  return (
    <div className="bd__catboard">
      <div className="bd__catgrid">
        {items.map(({ card, progress, at }) => {
          const empty = progress.total === 0
          /* 进度条按已做完的比例填充；总数为 0 时留一条空条，配合下面的「未拆解」。 */
          const pct = progress.total > 0 ? Math.round((progress.settled / progress.total) * 100) : 0
          const summary = summaryOf(card.description)

          return (
            <button
              key={card.id}
              type="button"
              className="bd__catcard"
              /* 整张卡可点（用户的期望就是这个卡本身是入口），`title` 兜住被截断的标题。 */
              title={card.title}
              onClick={() => onOpen(card.id)}
            >
              <span className="bd__catcardhd">
                <span className="bd__catcardseq">#{card.seq}</span>
                {/* 有子卡才写 `done/total`；空归类的数在下面进度行里用文字说明，
                    这里再写一个 `0/0` 就是同一件事两遍。 */}
                {!empty && (
                  <span className="bd__catcardn">
                    {`${progress.settled}/${progress.total}`}
                  </span>
                )}
              </span>
              <span className="bd__catcardtitle">{card.title}</span>
              {/* 摘要与标签行**恒定占位**（`min-height` + 空节点照样渲染）：
                  网格里没有标签 / 没有描述的归类会少一整行，四张卡排在一起高矮不齐、
                  第二行只有它一张时看着像掉队（用户实测：#95 171px vs 其余 202px）。
                  占位的代价是一小块空白，换来的是同一屏里所有卡边长一致、扫读时不跳行。 */}
              <span className="bd__catcardsum">{summary}</span>
              <span className="bd__catcardprog">
                <span className={`bd__catcardbar${empty ? ' is-empty' : ''}`}>
                  <span className="bd__catcardfill" style={{ width: `${pct}%` }} />
                </span>
                <span className="bd__catcardptext">
                  {empty
                    ? t('cf.board.categoryNoKids')
                    : `${progress.settled}/${progress.total}`}
                </span>
              </span>
              <span className="bd__catcardtags">
                {(card.tags ?? []).slice(0, CATEGORY_TAG_LIMIT).map((tag) => (
                  <span key={tag} className="cf-badge bd__tag" title={tag}>
                    {tag}
                  </span>
                ))}
                {(card.tags?.length ?? 0) > CATEGORY_TAG_LIMIT && (
                  <span className="bd__tagmore">
                    {`+${(card.tags?.length ?? 0) - CATEGORY_TAG_LIMIT}`}
                  </span>
                )}
              </span>
              <span className="bd__catcardact">
                {fill(t('cf.board.categoryLastActivity'), { at: activityLabel(at, t) })}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

/**
 * 归类卡上最多摆几个标签。
 *
 * 比卡面的 `CARD_TAG_LIMIT`（2）多：这张卡宽 280px 起、没有列宽硬约束，放得下；
 * 而概览屏的价值恰恰是「一眼看清这张归类挂在哪几个标签下」。
 */
const CATEGORY_TAG_LIMIT = 3

/**
 * 取描述的**摘要**：一行，交给 UI 截两行。
 *
 * 描述是 Markdown 正文，直接塞进卡面会把图片（内联 dataUrl，几百字符）、代码块、
 * 表格渲染成一堆乱码样的字符 —— 实测 #7 的摘要第二行后面就跟着 `t('cf.import.readFailed'…)`。
 * 所以按 Markdown 的结构筛：**围栏代码块整段跳过**（连里面的行一起丢），
 * 另外丢掉图片行、表格行、标题行、任务列表行；行内标记（`*`、反引号）剥掉。
 *
 * **中英拼接规则不同**：上一行以汉字或全角标点结尾就直接接上，否则补一个空格 ——
 * 中文里「句式。 口径以…」中间多出一个空格读着像错字，而英文段落直接相接会粘成一串。
 *
 * 不做 Markdown 解析：卡面不需要格式，只要「这段话在说什么」。
 */
function summaryOf(desc?: string): string {
  if (!desc) return ''
  const parts: string[] = []
  let inFence = false
  for (const raw of desc.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence || line === '') continue
    if (
      line.startsWith('![') ||
      line.startsWith('|') ||
      line.startsWith('#') ||
      /^[-*]\s+\[[ x]\]/.test(line)
    ) {
      continue
    }
    parts.push(line.replace(/[*`]/g, ''))
  }
  return parts.reduce(
    (acc, l) =>
      acc === ''
        ? l
        : acc + (/[\u4e00-\u9fff。，、；：！？）」』】…—]/.test(acc.charAt(acc.length - 1)) ? '' : ' ') + l,
    ''
  )
}
