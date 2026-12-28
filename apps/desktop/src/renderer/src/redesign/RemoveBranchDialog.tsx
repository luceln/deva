import { Modal } from '../components/Modal'
import { DialogHead } from './DialogHead'
import { useI18n } from '../i18n/i18n'

/**
 * 「分支怎么办」——删除工作区时的第二次确认（W6 / AC11）。
 *
 * ## 为什么不走 `dialog.confirm`
 *
 * `components/DialogProvider.tsx:124` 的确认按钮**硬编码了 `autoFocus`**，而 `confirm` 只有
 * 「确认 / 取消」两个出口。用它承载「连分支一起删除」的后果是：对话框一打开焦点就落在**那个破坏性
 * 按键**上，用户看着提示写着「默认保留分支」，按 Enter 却删掉分支 —— 提示与默认按键方向相反，
 * 比改动前的「说保留、实际删」更容易中招（键盘用户根本看不到焦点在哪一行）。
 *
 * 所以这里自绘一个：**安全键（保留分支）拿 `autoFocus`**，破坏性键是次要样式、需要 Tab 过去才按得到。
 * 不给 `DialogProvider` 加开关是有意的：它在 `components/`（原版目录），改动会波及全 app 每一个
 * 确认框的键盘习惯，为这一个场景不值当。`redesign/` 里自绘 `Modal` 已有先例
 * （`ModelRosterDialog` / `RewindModal` / `GitWidget`）。
 *
 * ## 三个出口都指向「保留」
 *
 * - 点「保留分支」→ `onDone(false)`
 * - 按 Enter（焦点在安全键上）→ `onDone(false)`
 * - 按 Esc / 点遮罩 → `Modal` 的 `onClose` → `onDone(false)`
 *
 * 只有明确点到「连分支一起删除」才会传 `true`。删除目录本身由前一次确认决定，这里只回答分支。
 */
export function RemoveBranchDialog({
  branch,
  onDone
}: {
  branch: string
  /** `true` = 用户明确要连分支一起删；`false` = 保留（也代表「跳过这一问，继续删目录」）。 */
  onDone: (deleteBranch: boolean) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <Modal open onClose={() => onDone(false)} labelledBy="cf-wt-branchask-title">
      <DialogHead
        titleId="cf-wt-branchask-title"
        title={t('cf.wt.remove.branchAsk').replace('{branch}', branch)}
        onClose={() => onDone(false)}
      />
      <div className="modal__body">{t('cf.wt.remove.branchAskBody').replace('{branch}', branch)}</div>
      <div className="modal__actions">
        {/* 破坏性那个：次要样式、不拿焦点，Tab 才到得了 */}
        <button type="button" className="btn btn--ghost btn--danger" onClick={() => onDone(true)}>
          {t('cf.wt.remove.branchDelete')}
        </button>
        {/* 安全那个：主样式 + autoFocus。Enter / Esc 都落在这里 */}
        <button type="button" className="btn btn--primary" autoFocus onClick={() => onDone(false)}>
          {t('cf.wt.remove.branchKeep')}
        </button>
      </div>
    </Modal>
  )
}