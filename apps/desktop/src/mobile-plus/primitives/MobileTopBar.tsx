import { ChevronLeft } from 'lucide-react'
import { t } from '../strings'

/**
 * 二开页面的顶部返回栏：返回键 + 标题，右侧可带操作按钮（`right`）。
 * 看板 / 卡片 / 归档 / 模型设置四个页面共用；DOM 与原版 `.mx-top` / `.mx-top__title` 结构一致。
 */
export function MobileTopBar({
  title,
  onBack,
  right
}: {
  title: React.ReactNode
  onBack: () => void
  right?: React.ReactNode
}): React.JSX.Element {
  return (
    <div className="mx-top">
      <button type="button" className="ib mx-iconbtn" aria-label={t('boardBack')} onClick={onBack}>
        <ChevronLeft size={26} strokeWidth={1.8} />
      </button>
      <h1 className="mx-top__title">{title}</h1>
      {right}
    </div>
  )
}
