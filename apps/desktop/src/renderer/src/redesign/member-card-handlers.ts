/**
 * `redesign/` 内部共用的成员卡回应处理器类型。
 *
 * 为什么单独成文件：`Conversation.tsx`（主对话里答成员卡）与 `MemberBar.tsx`
 * （成员栏里的待处理卡片）用的是**同一套签名**，各自内联写一遍就成了重复代码
 * ——jscpd 报了新克隆。两处都写同一份类型时，改动也会分叉：一处加了 `sessionId`、
 * 另一处忘了，表现为「在主对话里答成员的卡，答案跑到自己会话里」。
 *
 * 依赖方向：只被本目录内部引用；`DispatchReqHandler` 不是在这里定义的，见下。
 */
export interface MemberCardHandlers {
  /** sessionId 缺省为当前对话；在主对话里答成员的卡时传成员会话 id（三个回应同）。 */
  onAsk: (key: string, answers: string[], sessionId?: string) => void
  onPlan: (key: string, decision: 'approve' | 'keep' | 'ignore', feedback?: string, sessionId?: string) => void
  /** 回应「请求挂载工作区」（path=用户选定目录 / null=暂不挂载）。 */
  onMountReq: (key: string, path: string | null, sessionId?: string) => void
}

/**
 * 派发卡的回应处理器（四参：比 `DispatchRespond` 多一个 `sessionId`）。
 *
 * **定义在 `features/chat/DispatchRequestCard.tsx`，与三参版 `DispatchRespond` 相邻**，
 * 这里只转出去：`store/chat.tsx` 也要用这个类型，而 `store` 反向 import `redesign/` 会成环
 * （`redesign/` 大量 import `store`）。`features/` 从不 import `redesign/`，所以载体只能放
 * features 层——`redesign/` 从 `features/` 取是允许的方向。
 *
 * 保留这条 re-export 是为了本目录内部的 import 不用逐个改路径；三态语义与推导说明见
 * 定义处，不在这里重复（重复就会漂移）。
 */
export type { DispatchReqHandler } from '../features/chat/DispatchRequestCard'