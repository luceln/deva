/**
 * 看板写操作：**纯 IPC + 提示，不碰 React 状态**。
 *
 * 从 `BoardPane.tsx` 搬出来的（它一度到 845 行，超过 `redesign/AGENTS.md` 与根
 * `AGENTS.md` 写的「源文件超过约 800 行时，新功能放新模块」）。搬的判据是
 * 「这个函数要不要用到组件的本地 state」：
 *
 * - **留** `setColumn` / `confirmCard` / `confirmColumn` / `advanceCard` / `discardDraft` /
 *   `rollbackBySuggestion` —— 它们碰 `setScreen`、滚动位置还原、派生值，搬走要把一大把
 *   setter 传进来，等于把组件状态搬出去，得不偿失。
 * - **搬到这里** 只依赖 `{ t, toast, reload }` 的那批。本文件目前只有
 *   `removeComment` 与 `unclaimCard`（随「删评论 / 撤回认领」两个通道一起加的，
 *   纯 IPC 加弹提示，零本地 state）。
 *
 * ## 为什么不并进 `board-api.ts`
 *
 * 那一层是 **IPC 包装**：只负责 `boardApi()` 取 `window.deva.board`、把失败折成
 * 可判定的返回值（如 `readQueueState` 的 `null`），不含界面语义。这里的函数**要弹 toast、
 * 要写中文文案、要知道「几条」怎么说**——是界面行为，放进去会让那一层同时承担协议与表达。
 *
 * ## 依赖注入而不是 hook
 *
 * 入参 `{ t, toast, reload }` 由调用方（组件）在渲染期取好后传入。不用
 * `useToast()` / `useI18n()`：**这两个 hook 只能在组件函数体里调用**，本文件的函数
 * 是普通 async 函数、不在任何组件树里调。而把依赖当参数传的另一个好处是
 * 「谁提供环境」一目了然——读代码时不用猜 toast 是从哪继承来的。
 */

import { boardApi } from './board-api'
import { fill } from './shell-common'
import type { ToastApi } from '../components/ToastProvider'

/** 本模块需要的运行环境：文案、提示、刷新。由调用方（组件）提供。 */
export interface BoardWriteDeps {
  /** i18n 的 `t`（`useI18n().t`）。用来把 `cf.board.*` 键翻成当前语言。 */
  t: (key: string) => string
  /** toast 的 `show`（`useToast().show`）。成功 / 失败都要说，不静默。 */
  toast: ToastApi
  /**
   * 重读看板列表并刷新界面。
   *
   * **调用方要保证它已 `useCallback` / 稳定引用**：这里不做依赖去重，
   * 每次写成功都直接 `await` 一次（刷新本就是这层的职责，不是副作用）。
   */
  reload: () => Promise<void>
}

/**
 * 删一条评论（**只有人能调**，AI 走 `board_comment` 没有删除动作）。
 *
 * 删一级评论会连它下面所有回复一起删 —— 主进程在 `removed` 里回报实际删掉的条数。
 * **必须把条数说出来**：静默删掉 N 条回复，用户会以为自己看漏了，
 * 「谁删了我的回复」也变成无人可查的事。所以 1 条和 1 条以上分开报。
 *
 * **为什么必须 try/catch**：`ipcRenderer.invoke` 在「主进程没注册这个通道」时是
 * **抛异常**而不是返回 `{ok:false}`（实测 `No handler registered for
 * 'taskboard:remove-comment'`）。不接住就是个未处理的 promise rejection，
 * 用户点了「删除」什么反应也没有，以为按钮坏了。
 */
export async function removeComment(
  { t, toast, reload }: BoardWriteDeps,
  cardId: string,
  commentId: string
): Promise<void> {
  let r: { ok: boolean; removed?: number }
  try {
    r = await boardApi().removeComment(cardId, commentId)
  } catch {
    toast.show({ variant: 'error', message: t('cf.board.confirmFailed') })
    return
  }
  if (!r.ok) {
    toast.show({ variant: 'error', message: t('cf.board.confirmFailed') })
    return
  }
  /* `removed` 是实际删掉的条数（含回复）。1 条 = 只删了自己，不带后缀。 */
  const removed = r.removed ?? 1
  toast.show({
    variant: 'success',
    message:
      removed > 1
        ? fill(t('cf.board.commentDeletedWith'), { n: String(removed - 1) })
        : t('cf.board.commentDeleted')
  })
  await reload()
}

/**
 * 撤回某个会话对这张卡的认领（`taskboard:unclaim`）。
 *
 * **重复撤回返回 `not-found`**：那条认领可能被别处先撤掉了（另一个窗口、
 * 或会话自己结束了）。这时**要提示**，不能静默刷新 —— 点了按钮什么也没发生，
 * 用户会以为按钮坏了。
 */
export async function unclaimCard(
  { t, toast, reload }: BoardWriteDeps,
  cardId: string,
  sessionId: string
): Promise<void> {
  /* 同 `removeComment`：通道未注册时 `invoke` 是抛异常，不接住就毫无反馈。 */
  let r: { ok: boolean; reason?: string }
  try {
    r = await boardApi().unclaim(cardId, sessionId)
  } catch {
    toast.show({ variant: 'error', message: t('cf.board.confirmFailed') })
    return
  }
  if (r.ok) {
    toast.show({ variant: 'success', message: t('cf.board.claimReleased') })
    await reload()
    return
  }
  toast.show({
    variant: 'error',
    message: r.reason === 'not-found' ? t('cf.board.claimReleaseMissing') : t('cf.board.confirmFailed')
  })
  /* 即便 `not-found` 也刷新一次：本地视图与盘上已经不一致了，刷新才能对齐。 */
  await reload()
}