/**
 * store/chat 的桩（供 Conversation 依赖链里 import `/store/chat` 的模块使用）。
 *
 * 本用例的状态由 `entry.tsx` 的 Harness 直接以 props 喂给 `Conversation`，
 * 这里只需把依赖链上其它组件会读的字段都补成空值，别让它们读到 undefined 而崩。
 */
export function useChatStream() {
  return { messages: [], streaming: false, streamStatus: { elapsedSec: 0, reconnecting: null, compacting: false } }
}

export function useChatState() {
  return {
    messages: [],
    streaming: false,
    streamStatus: { elapsedSec: 0, reconnecting: null, compacting: false },
    todos: { active: null },
    currentSessionId: 's1',
    currentBinding: { focusRoot: null },
    sessions: [],
    allSessions: [],
    sessionStates: {},
    draftSession: null,
    pendingCards: {},
    /* 最近事项触发签名还要派发卡的待决 key（Rail → overviewTriggerOf 里 Object.keys 它）；缺了整棵外壳渲染即崩。 */
    pendingDispatchCards: {},
    brokenModels: {},
    memberProgress: [],
    pendingInserts: [],
    /* #144：Conversation 读它并在末尾渲染成员需求等待卡；缺了会 `.map` 崩。 */
    pendingMemberReqs: []
  }
}

const noop = () => undefined
const pf = () => Promise.resolve(true)
export function useChatActions() {
  return {
    cancelTodoList: noop,
    stopSubagent: noop,
    insert: pf,
    send: pf,
    withdrawInserts: () => Promise.resolve({ text: '', attachments: [] }),
    resolveReq: () => Promise.resolve({ ok: true }),
    /* 以下供外壳 ChatFirstShell 挂载时解构（它渲染侧栏 ResizeHandle 做键盘边界回归用；动作本用例不触发） */
    stop: noop,
    newSession: pf,
    newGroupSession: pf,
    convertToGroup: pf,
    selectSession: noop,
    deleteSession: pf,
    renameSession: pf,
    setArchived: pf,
    deleteSessions: pf,
    deleteTurns: pf,
    clearContext: pf,
    undoClear: noop,
    branchFromClear: noop,
    archiveBeforeClear: noop,
    deleteBeforeClear: noop,
    mountFocus: noop,
    respondAsk: noop,
    respondPlan: noop,
    respondMount: noop,
    respondDispatch: noop,
    removeMember: noop,
    retryTeam: pf,
    onInsertsReturned: noop,
    resolveReport: noop
  }
}

/** 草稿预览：Composer 之外也有引用。 */
export function useDraftPreview() {
  return null
}

/** #144 加入：MemberBar 用它把需求卡里的 resolveReq 重定向到成员会话；桩里只需透传 children。 */
export function ChatActionsOverride({ children }) {
  return children
}
