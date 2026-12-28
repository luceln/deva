import type { ReactNode } from 'react'
import { useI18n } from '../i18n/i18n'
import './dialog-head.css'

/**
 * 普通表单弹层的头部：原版设置 / 任务弹窗那套 `.cf-modal__head` + `.cf-modal__title` +
 * 右上角 ✕（`.cf-modal__close`）。
 *
 * 为什么单独抽一个组件：二开弹层（群设置 / 选仓库 / 加入团队 / 看板几个弹层…）原先各写一行
 * `.modal__title`，没有 ✕——用户点名「还有好多弹窗，没有按照原版弹窗样式做」。
 * 抽成一处后，标题文案、✕ 的 title / aria-label / 禁用态、拖动区都只定义一次。
 *
 * `titleId` 传给 `<Modal labelledBy>`，读屏念的是这行标题。
 */
export function DialogHead({
  titleId,
  title,
  icon,
  busy,
  onClose
}: {
  titleId?: string
  title: ReactNode
  /** 标题前的图标（如回滚面板的 RotateCcw）；不传就只有文字。 */
  icon?: ReactNode
  /** 提交中：✕ 与「取消」同一个动作，一起禁用，避免半途关掉正在落盘的弹层。 */
  busy?: boolean
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="cf-modal__head cf-dlghead" data-modal-drag>
      <span className="cf-modal__title" id={titleId}>
        {icon}
        {title}
      </span>
      <button
        type="button"
        className="cf-modal__close"
        title={t('common.close')}
        aria-label={t('common.close')}
        disabled={busy}
        onClick={onClose}
      >
        ✕
      </button>
    </div>
  )
}
