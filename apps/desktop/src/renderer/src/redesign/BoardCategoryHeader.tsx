import { ChevronLeft, PanelRight } from 'lucide-react'
import type { BoardCard } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'

/**
 * 归类视图的标题条：**一条通栏，不是卡**（用户已拍板「改成整行标题条」）。
 *
 * 左 `#N` + 标题（过长单行省略、`title` 兜全文），右 `N/M` 进度，底边一条分隔线。
 * **整条不可拖**：归类的进度由工作项决定，它自己不参与流程。
 * 点标题与右侧「归类详情」是同一个落点（`onOpenDetail`）；它不承担「退出」的职责 ——
 * 退出走面包屑「‹ 全部看板」，两个口含义不同。
 *
 * 抽成组件的原因：主区的归类视图与 `BoardColumnView` 里那份归类视图是同一屏的两种渲染路径，
 * 标题条各写一份必然漂移（进度算法、按钮样式、悬停说明三次踩过）。
 */
export function BoardCategoryHeader({
  category,
  progress,
  onOpenDetail,
  onBack
}: {
  category: Pick<BoardCard, 'seq' | 'title'>
  /** **必须是未筛选**的工作项进度：搜索时 `1/2` 不能变成 `1/1`（筛选只改展示子集，不改整体统计）。 */
  progress: { delivered: number; dropped: number; total: number }
  /** 进这张归类的详情页。 */
  onOpenDetail?: () => void
  /**
   * 返回「全部看板」。**并进这一条标题行**，不再单独占一行面包屑：
   * 归类视图原来有「面包屑 34px + 标题条 40px」两行，两行都只有一条信息，
   * 顶上还有工具条，三行 chrome 把列区推下去 110px。
   */
  onBack?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="bd__cathead">
      {onBack && (
        <>
          <button type="button" className="btn btn--sm btn--ghost bd__catheadback" onClick={() => onBack()}>
            <ChevronLeft size={14} aria-hidden />{t('cf.board.categoryBackAll')}
          </button>
          <span className="bd__catheadsep" aria-hidden />
        </>
      )}
      <button type="button" className="bd__catheadbtn" title={category.title} onClick={() => onOpenDetail?.()}>
        <span className="bd__catheadseq">#{category.seq}</span>
        <span className="bd__catheadtitle">{category.title}</span>
        <span className="bd__catheadn">
          {/* 进度**必须走 `categoryProgress()`**（`board-shared.ts`）：归类完成态是派生值
              （看工作项的 `childState`），不写 `closedAt`。这里曾自己数 `closedAt`，于是永远算出
              `0/4`，而左栏同一个数字是 `1/4` —— 同一个量两套算法，必然对不上。
              **0 张工作项写「未拆解」，不写 `0/0`**：与左栏、归类网格、详情 KPI 同一个口径；
              `0/0` 落在空进度条上和「全部完成」几乎一样，扫不出来。 */}
          {progress.total > 0
            ? fill(t('cf.board.categoryProgressParts'), {
                delivered: String(progress.delivered),
                dropped: String(progress.dropped),
                total: String(progress.total)
              })
            : t('cf.board.categoryNoKids')}
        </span>
      </button>
      {/* 归类详情的**显式入口**：左栏点归类改成进看板视图之后，详情不能再只靠「点标题条」
          这种暗入口。样式用 `.btn`（列表里点得动的那档），不用 `btn--ghost`：
          它是这一屏唯一的「进详情」动作，弱化到隐形就白加了。 */}
      {onOpenDetail && (
        <button type="button" className="btn btn--sm bd__catheaddetail" onClick={() => onOpenDetail()}>
          <PanelRight size={13} aria-hidden />
          {t('cf.board.categoryOpenDetail')}
        </button>
      )}
    </div>
  )
}
