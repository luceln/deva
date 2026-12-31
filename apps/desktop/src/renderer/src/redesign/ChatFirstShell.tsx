import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BotsPane } from './BotsPane'
import { BoardPane } from './BoardPane'
import type { BoardScreen } from './BoardPane'
// 关于页的应用图标：直接用安装包图标的源文件，图形只维护一份
import './redesign.css'
import type { Persona } from '../mock/extensions'
import type { MemberMeta, TaskRecord } from '../../../preload'
import {
  type ChatBlock,
  type SessionMeta,
  useChatState,
  useChatActions
} from '../store/chat'
import { useExtensions } from '../store/extensions'
import { useTasks } from '../store/tasks'
import { useI18n } from '../i18n/i18n'
import { useDialog } from '../components/DialogProvider'
import { useToast } from '../components/ToastProvider'
import {
  ICONRAIL_W,
  ICONRAIL_W_MAC,
  ResizeHandle,
  SIDEBAR_COLLAPSE_AT,
  SIDEBAR_DEFAULT,
  clampSidebar,
  loadLayout,
  saveLayout,
  useViewport
} from './resizable'
import { clipName, IS_MAC, DEFAULT_PERSONA_ID, fill } from './shell-common'
import { type MemberEntry, memberPersona } from './MemberBar'
import { type RailTab, IconRail, Rail, QuickStart, RosterEmpty } from './Rail'
import { isTeamMember, teamsOf } from './GroupThread'
import { GroupSettingsDialog, type GroupSettingsPatch } from './GroupSettingsDialog'
import { callSetGroupPersona, callSetGroupTeamLimit, callStopMember } from './group-actions'
import type { ChatStopMemberResult } from '../../../shared/chat-protocol'
import { isDupTeamName, teamNameProblem } from './group-name'
import { teamLimitOf } from './group-state'
import { TasksPane, TaskFormModal } from './TasksPane'
import { LiveConversation } from './Conversation'
import { GroupRepoDialog, AddTeamDialog, RenameTeamDialog } from './GroupDialogs'
import { type SlashCommand, type ComposerPrefill, restoreToComposer } from './Composer'
import { registerModelSettingsOpener } from './modelSettingsBus'
import { type EditorState, ProfileView, PersonaEditor } from './ProfileView'
import { type SettingsInit, Settings } from './SettingsPane'

/**
 * 「对话优先」外壳（已接真实 store）。
 *
 * 形态（借鉴 IM 应用的单人对话）：
 *  - 左栏两个 tab：消息（对话列表，来自 useChatState().sessions）/ 角色（花名册，来自 useExtensions().personas）
 *  - 一对话一身份：中列是「我 ↔ 某一个角色」的单人对话，头顶显示当值角色（persona 单选、首发绑定后不可改）
 *  - 角色可查看资料、可反复发起对话；「添加/编辑角色」走 PersonaEditor（round-trip upsertPersona）
 *  - 工作区可选：头部一个 chip，挂了文件夹就「聚焦中」（focusRoot），没挂就是全机通用助手
 *  - 动手全内联：复用 features/chat/blocks 的 BlockView / StatusIndicator / deriveActivity 渲染工具/权限/思考/子智能体
 *
 * 安全不变式全程不动：角色不收窄工具，每次调用都过同一闸门；聚焦挂载复用 fs.openFolder 的
 * trustRoot；Agent 文件读写与命令执行不设任何限制。旧壳（PREVIEW_CHAT_FIRST=false）零回归靠后端 personaId 缺省 gate。
 */

/**
 * macOS 左上角红绿灯（关闭/最小化/全屏）当前是否可见：可见时图标栏加宽并在顶部为它让位。
 * 全屏时系统会隐藏红绿灯，此时回到常规布局；其他平台恒为 false。
 */
function useTrafficLights(): boolean {
  const [fullScreen, setFullScreen] = useState(false)
  useEffect(() => {
    if (!IS_MAC) return
    let alive = true
    const off = window.deva.window.onFullScreen(setFullScreen)
    void window.deva.window.isFullScreen().then((on) => alive && setFullScreen(on))
    return () => {
      alive = false
      off()
    }
  }, [])
  return IS_MAC && !fullScreen
}

export function ChatFirstShell(): React.JSX.Element {
  const {
    sessions: storedSessions,
    allSessions,
    currentSessionId,
    sessionStates,
    currentBinding,
    draftSession,
    pendingCards,
    pendingDispatchCards,
    brokenModels
  } = useChatState()
  const {
    send,
    stop,
    newSession,
    newGroupSession,
    convertToGroup,
    selectSession,
    deleteSession,
    renameSession,
    setArchived,
    deleteSessions,
    deleteTurns,
    clearContext,
    undoClear,
    branchFromClear,
    archiveBeforeClear,
    deleteBeforeClear,
    mountFocus,
    respondAsk,
    respondPlan,
    respondMount,
    respondDispatch,
    removeMember,
    retryTeam,
    onInsertsReturned,
    resolveReport
  } = useChatActions()
  const { personas, remove, reorderPersonas } = useExtensions()
  const { tasks, setStatus: setTaskStatus, runNow: runTaskNow, update: updateTask, remove: removeTask } = useTasks()
  const { t, locale } = useI18n()
  const dialog = useDialog()
  const toast = useToast()
  // 绑定在某个主对话上的定时任务（见 design/task-entry-README.md）：任务对话不进左侧列表、不算「其他对话有动静」，
  // 从主对话标题栏的闹钟入口进入。
  const boundTasks = useMemo(() => tasks.filter((x) => !!x.ownerSessionId), [tasks])
  const boundTaskSessions = useMemo(() => new Set(boundTasks.map((x) => x.sessionId)), [boundTasks])

  // 回合被停止或出错时还没送达的插入消息：放回所属会话的输入框（正在看就直接放进去，否则进那个会话的草稿）。
  useEffect(() => onInsertsReturned(restoreToComposer), [onInsertsReturned])

  const [railTab, setRailTab] = useState<RailTab>('chats')
  // 归档次数（右键归档 / 清空分隔线里归档都加一）：变化时在「新建对话」+ 右上角短暂亮归档角标。
  const [archiveHint, setArchiveHint] = useState(0)
  // 图标栏「对话」按钮的红点：其他对话有新消息或待你处理时亮起（与头像红点同口径）。只认列表里看得到的对话：
  // 删除正在跑的对话时回合被中止，随后的 done 仍会给它记一条未读；已归档的不再提醒（含仍待确认的名片）。
  // 不过滤就成了点开找不到的红点。
  const chatAlert = useMemo(() => {
    const visible = new Set(
      storedSessions.filter((s) => !s.archived && !boundTaskSessions.has(s.id)).map((s) => s.id)
    )
    return Object.entries(sessionStates).some(
      ([id, st]) => id !== currentSessionId && visible.has(id) && (st.unread || st.attention)
    )
  }, [sessionStates, currentSessionId, storedSessions, boundTaskSessions])
  // 左侧对话面板宽（可拖动）：存的是用户意图值，渲染时按窗口宽再夹取——窗口缩小时自动收窄、放大后复原。
  const viewport = useViewport()
  const trafficLights = useTrafficLights()
  const railW = trafficLights ? ICONRAIL_W_MAC : ICONRAIL_W
  const [sidebarW, setSidebarW] = useState(() => loadLayout().sidebarWidth ?? SIDEBAR_DEFAULT)
  const sidebarShown = clampSidebar(sidebarW, viewport.w, railW)
  const sidebarRef = useRef(sidebarShown)
  sidebarRef.current = sidebarShown
  // 收起会话列表：只有「对话」页能收起（角色页右侧只是资料卡，收起没意义；定时任务 / 机器人页本就占满）。
  // 收起状态记住（切页再回来、重启都保持）。收起时悬停「对话」图标，列表整块浮在对话区上方（peek），
  // 点会话即切过去（列表留着，可以接着点别的，鼠标离开才收回）——不用先展开就能换对话。
  const [listCollapsed, setListCollapsed] = useState(() => loadLayout().sidebarCollapsed ?? false)
  const collapsed = railTab === 'chats' && listCollapsed
  /* 看板当前是否停在「整页替换」的子屏（卡详情 / 提交详情 / 关闭页）。由 `BoardPane` 上报：
     那几屏没有自己的左列表列、整块跨列占满，第二列宽必须归零。
     **不能按 tab 名一律归零**：`tasks` / `bots` / 看板列表页各自渲染了 `.cf-rail` 列表列，
     它们就靠第二列吃饭（实测拖动第二列，这三个页面的列表列 300 → 360 跟着变）。 */
  const [boardFullWidth, setBoardFullWidth] = useState(false)
  /* 看板左栏（筛选栏）是否被用户**主动**收起。与会话列表的 `listCollapsed` 各自独立：
     两者的宽度共享 `sidebarWidth`（主流产品默认共享同一侧栏宽度，见任务说明），收起只是布尔、与宽度无关。
     **不复用 `listCollapsed`**：那只在对话页生效，看板页读的是它自己的这一个。 */
  const [boardSideCollapsed, setBoardSideCollapsed] = useState(
    () => loadLayout().boardSideCollapsed ?? false
  )
  /*
   * 看板当前停在哪一屏（`BoardPane` 的受控状态）。
   *
   * **为什么提到外壳层**：`BoardPane` 只在 `railTab === 'board'` 时渲染，
   * 从看板点会话名跳到对话时它会被卸载，组件内 state 随之丢失——
   * 用户切回看板会落到列表页，找不到刚才那张卡（破坏性跳转）。
   * 把 `screen` 放在这里，卸载/重挂之间状态还在。
   *
   * 重启应用不保留：这是「本次会话内的导航位置」，不是需要落盘的偏好。
   */
  const [boardScreen, setBoardScreen] = useState<BoardScreen>(null)
  /* 第二列（列表列）当前是否有东西占着。判据是**侧栏 DOM 实际存在**，不是 tab 名：
     - `chats` / `roster`：`Rail` 渲染 `.cf-rail`，展开时占着；
     - `tasks` / `bots`：各自渲染 `<aside className="cf-rail">` 列表列（实测拖动第二列，列表 300 → 360 跟着变）；
     - `board`：列表页有自己的筛选栏 `.cf-rail.bd__left`；进了卡详情 / 提交详情 / 关闭页就是整页替换，不再占列。
       列表页**被用户主动收起**（`boardSideCollapsed`）时也不占列。
     **只用于决定第二列宽（`--cf-side`）**，不决定手柄。 */
  const sideColumn = railTab === 'board' ? !boardFullWidth && !boardSideCollapsed : !collapsed
  /* 拖侧栏手柄是否存在。判据是「这条列表列拖宽有用 / 需要拖拽交互」，与 `sideColumn` 是两个不同的问题，所以分开写：
     - `chats` / `roster` / `tasks` / `bots`：列表里是会话行、角色行、任务行，拖宽能放下更多条目，
       有实际收益。`tasks` 是原作者明确共享这个手柄的（见下面 ResizeHandle 处的原注释
       「定时任务 tab 的列表列同宽同享」）。
     - `board` 列表页：第 2 列是筛选栏。原来不挂手柄（拖宽只是把等分按钮拉长、挤掉列），但用户要求
       「像会话列表那样拖到一定宽度收起」，所以**挂上同一个手柄**（复用 `clampSidebar` + 阈值 + 落盘）：
       拖宽照常生效（主区变窄、五列走横向滚动兜底，这是预期），往左拖过 `SIDEBAR_COLLAPSE_AT` 收起。
       整页屏（`boardFullWidth`）不挂。
     - 收起态（`collapsed` / `boardSideCollapsed`）没有可拖的侧栏，手柄卸下。 */
  const hasSidebar = railTab === 'board' ? !boardFullWidth && !boardSideCollapsed : sideColumn
  /* 看板左栏主动收起 / 展开：布尔状态与宽度无关（收起只把列归零，宽度仍记着 `sidebarWidth`）。 */
  const setBoardSideCollapsedPersist = (next: boolean): void => {
    setBoardSideCollapsed(next)
    saveLayout({ boardSideCollapsed: next || undefined })
  }
  /* 窄窗自动收起筛选栏（#36 P1-3）。
   * 看板四列的最小主区宽 = 4×200（列宽下限）+ 3×12（列距）+ 2×12（列内距）= 860；
   * 窗口再窄时筛选栏还占着 300px，四列会被压到 200 以下（实测 1024 下触底 160，已抬到 200，
   * 所以这里把「放不下四列」的窗口直接改走收起态，让列拿回 200+ 的宽度）。
   * 判据用「窗口 - 图标栏 - 筛选栏」而不是固定窗口宽：筛选栏被拖宽，触发点会跟着提前。
   * **边沿触发**：只在跨过阈值的那一次动作（首进/变窄→收、变宽→展开），
   * 否则用户在窄窗里手动点「展开筛选栏」会被 useEffect 立刻收回去。
   * 自动收 / 展不落盘（`saveLayout` 只给用户手动操作），重启后按当时的窗口重新判断。 */
  const BOARD_MAIN_MIN_W = 4 * 200 + 3 * 12 + 2 * 12
  const boardFitsRef = useRef<boolean | null>(null)
  const boardAutoCollapsedRef = useRef(false)
  useEffect(() => {
    if (railTab !== 'board' || boardFullWidth) {
      boardFitsRef.current = null
      return
    }
    const fits = viewport.w - railW - sidebarShown >= BOARD_MAIN_MIN_W
    const prev = boardFitsRef.current
    boardFitsRef.current = fits
    if (fits) {
      if (prev === false && boardAutoCollapsedRef.current) {
        boardAutoCollapsedRef.current = false
        setBoardSideCollapsed(false)
      }
      return
    }
    if (!boardSideCollapsed && (prev === null || prev)) {
      boardAutoCollapsedRef.current = true
      setBoardSideCollapsed(true)
    }
  }, [railTab, boardFullWidth, viewport.w, railW, sidebarShown, boardSideCollapsed])
  const [peek, setPeek] = useState(false)
  const peekTimer = useRef<number | null>(null)
  const clearPeekTimer = (): void => {
    if (peekTimer.current !== null) window.clearTimeout(peekTimer.current)
    peekTimer.current = null
  }
  const setCollapsed = (next: boolean): void => {
    clearPeekTimer()
    setPeek(false)
    setListCollapsed(next)
    saveLayout({ sidebarCollapsed: next || undefined })
  }
  // 浮出：停 0.2 秒才浮出（鼠标路过不弹）；离开图标与列表 0.15 秒才收回（从图标移到列表要穿过图标栏右侧
  // 约 9px 的空白；再长收回就显得拖沓。同「新建对话」悬停菜单的 0.14 秒）。
  // 已浮出时再进入只取消待收回、不排定时器——否则点了会话（收回）后排着的定时器会把它重新打开。
  const peekEnter = (): void => {
    if (!collapsed) return
    clearPeekTimer()
    if (!peek) peekTimer.current = window.setTimeout(() => setPeek(true), 200)
  }
  // 进入浮出的列表：只取消待收回。浮出只由悬停「对话」图标触发——收起过程中（或刚拖动收起）鼠标还停在
  // 列表上，不该因此又浮出来。
  const peekHover = useRef(false)
  const peekStay = (): void => {
    peekHover.current = true
    if (peek) clearPeekTimer()
  }
  // 正在浮出列表的输入框（搜索框、菜单里的筛选框）里打字：打字时鼠标常挪开、输入法候选框也会盖到指针上，
  // 这时不因鼠标离开而收回，等焦点离开输入框再说（见 peekFocusOut）。
  const typingInPeek = (): boolean => {
    const el = document.activeElement
    return el instanceof HTMLInputElement && el.closest('.cf-rail.is-peek') !== null
  }
  const peekLeave = (): void => {
    peekHover.current = false
    if (!collapsed) return
    clearPeekTimer()
    peekTimer.current = window.setTimeout(() => {
      if (!typingInPeek()) setPeek(false)
    }, 150)
  }
  // 焦点离开浮出列表里的输入框（点了别处、切走窗口）：鼠标也不在列表上就收回。
  const peekFocusOut = (): void => {
    if (peek && !peekHover.current) setPeek(false)
  }
  useEffect(() => clearPeekTimer, [])
  // 离开对话页：收回浮出列表。切换对话不收回——可以连着点开几个看，鼠标离开列表才收回。
  useEffect(() => {
    clearPeekTimer()
    setPeek(false)
  }, [railTab])
  // Esc 收回浮出列表；Ctrl+B / ⌘B 在对话页收起 / 展开会话列表。
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && peek) {
        clearPeekTimer()
        setPeek(false)
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.code === 'KeyB' && railTab === 'chats') {
        e.preventDefault()
        setCollapsed(!listCollapsed)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peek, railTab, listCollapsed])
  /**
   * 「角色」tab 当前选中的角色（右侧显示其资料卡）。仅当 railTab==='roster' 时生效——右侧内容整体由
   * railTab 决定，故「消息」tab 与「角色」tab 各自记住自己的右侧（当前对话 / 当前角色），彼此独立、
   * 切 tab 时右侧随之切换（见下方渲染分支）。
   */
  const [viewPersonaId, setViewPersonaId] = useState<string | null>(null)
  /**
   * 「定时任务」tab 的外部导航意图：对话里点已创建任务名片「查看任务」时置为目标任务 id，切到 tasks tab
   * 后由 TasksPane 消费（直选该任务详情）并回清为 null——使之后手动进本 tab 仍复位到未选中空态。
   */
  const [tasksTarget, setTasksTarget] = useState<string | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsInit, setSettingsInit] = useState<SettingsInit>({})
  /**
   * 每次 `openSettings` 递增，作 `Settings` 的 key。
   *
   * 为什么不能只拿 `section` 当 key：`Settings` 里 `section` 是 `useState(initial?.section)`，初值只在
   * 挂载时读一次。用户点「去设置 › 模型」跳到模型页后 `settingsInit.section` 就是 `'models'`；若他再点
   * 导航切回「导入」，`Settings` 内部 section 变成 import 而 settingsInit 没变，这时再按「去设置 › 模型重填」
   * 算出的 section 仍是 `'models'`——key 不变、面板不重挂，按钮又没反应。
   * 递增的 nonce 让「要求跳页」这件事本身成为变化，彻底绕开这个死角。
   *
   * ⚠️ 重挂会连带卸载 `ImportPane`，所以导入报告必须先提到模块级（见 redesign/importSession.ts）。
   */
  const [settingsNonce, setSettingsNonce] = useState(0)
  const openSettings = (init: SettingsInit = {}): void => {
    setSettingsInit(init)
    setSettingsNonce((n) => n + 1)
    setSettingsOpen(true)
  }
  // 输入框里的模型失效对话框需要「去填密钥」直达设置 › 模型：登记一个打开入口（见 modelSettingsBus），
  // 免得为这一个按钮把回调从外壳逐层传到 Composer。卸载时撤掉，避免指向已卸载组件的 setState。
  useEffect(() => {
    registerModelSettingsOpener(() => openSettings({ section: 'models' }))
    return () => registerModelSettingsOpener(null)
    // openSettings 只读两个 setState（引用恒定），无需进依赖。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  /** 非空时打开角色编辑器（Part G）。 */
  const [editor, setEditor] = useState<EditorState | null>(null)
  /**
   * 输入框预填（一次性、不自动发送）：用于「通过对话添加角色」——把引导语放进输入框交由用户
   * 自己审阅/修改后发送，而非替他发出。nonce 使相同文本也能重复触发；Composer 消费后回调置空。
   * quote：放进输入框顶部的引用条（右键「引用」），不动输入的文字。
   */
  const [composerPrefill, setComposerPrefill] = useState<ComposerPrefill | null>(null)

  /** 兜底身份：优先 general，其次首个（花名册非空时）。 */
  const defaultPersona = useMemo(
    () => personas.find((p) => p.id === DEFAULT_PERSONA_ID) ?? personas[0],
    [personas]
  )
  const defaultPersonaId = defaultPersona?.id

  // 定时任务以自己的身份发言时的头像用任务所用的角色（未指定或角色已删 = 默认角色，同主进程执行时），见 TaskSpeakerFace。
  // 消息里只记了任务名：先找在当前对话中运行的同名任务，再找全部（改为独立运行后，旧消息仍按原角色画）。
  const taskPersonaOf = useCallback(
    (title: string): Persona | undefined => {
      const name = title.trim()
      const task =
        tasks.find((x) => x.ownerSessionId === currentSessionId && x.title === name) ??
        tasks.find((x) => x.title === name)
      const pid = task?.auth.personaId
      return (pid ? personas.find((p) => p.id === pid) : undefined) ?? defaultPersona
    },
    [tasks, personas, defaultPersona, currentSessionId]
  )

  // 对话归属的角色：未绑定、或绑定的角色已不存在（如手动删了角色文件）一律算默认角色，与主进程执行时一致
  // （见 personas.ts resolvePersonaId）。列表头像、筛选、搜索、资料卡都读这里；只改显示，不改对话里存的绑定。
  const sessions = useMemo(() => {
    if (!defaultPersonaId) return storedSessions
    const ids = new Set(personas.map((p) => p.id))
    const known = (s: SessionMeta): boolean => !!s.personaId && ids.has(s.personaId)
    return storedSessions.every(known)
      ? storedSessions
      : storedSessions.map((s) => (known(s) ? s : { ...s, personaId: defaultPersonaId }))
  }, [storedSessions, personas, defaultPersonaId])

  // 说明（去掉了旧的「自动绑定通用」effect）：从前只要当前对话未绑定且为空，就自动落一条绑定到默认身份
  // 的空会话——这会在「删空左侧所有对话」后立刻重建一条，导致永远无法真正清空、也进不了「快速开启」空态。
  // 现在改为：空对话由用户显式动作（点头像 / ＋开始对话 / 通过对话添加）才创建并落盘（见 startWith）；
  // 左侧无任何对话时，中列改渲染 QuickStart（列出全部角色，点头像直接开聊）。

  /*
   * 成员对话：当前会话是某个主对话的**成员会话**（成员会话不进列表，名单挂在主对话上，见 store SessionMeta.members）。
   *
   * #154：**团队不算成员**。群的 `members` 台账里 `team: true` 的那几条是团队（一条会话 + 它自己的成员班子 +
   * 一份工作副本），不是「会话内成员」。把带成员的会话拉进群当团队时，它自己会出现在群台账里——以前这里
   * 不看 `team` 标记，整页把它当成成员会话渲染（成员条消失、头部变成员视图），用户看到的就是「原本的会话变了」。
   */
  const memberOf = useMemo(() => {
    // 台账挂在会话自身上：**遍历全部会话**（`allSessions`），团队会话自己的成员也要认得出它的父会话
    // （团队会话不在顶层 `sessions` 里，只遍历 `sessions` 就找不到它的成员还记得谁是主）。
    for (const s of allSessions) {
      const member = s.members?.find((m) => m.sessionId === currentSessionId && !isTeamMember(m))
      if (member) return { parent: s, member }
    }
    return null
  }, [allSessions, currentSessionId])

  // #154 团队：当前会话是某个群名下的一条团队（头部给它挂一枚「团队」身份标）。与成员会话是两回事：
  // 团队会话照自己的完整会话视图渲染——自己的历史、自己的成员条、自己的任务。
  const teamOf = useMemo(() => {
    for (const s of allSessions) {
      const member = s.members?.find(
        (m) => m.sessionId === currentSessionId && isTeamMember(m) && m.removed !== true
      )
      if (member) return { group: s, member }
    }
    return null
  }, [allSessions, currentSessionId])

  // 任务对话：当前会话是某个绑定任务的任务对话（标题栏换成「‹ 主角色 | 闹钟 任务名」）。主对话已不在时按普通对话看。
  const taskOf = useMemo(() => {
    const task = boundTasks.find((x) => x.sessionId === currentSessionId)
    const parent = task ? sessions.find((x) => x.id === task.ownerSessionId) : undefined
    return task && parent ? { task, parent } : null
  }, [boundTasks, sessions, currentSessionId])
  // 看着任务对话时任务被删（任务对话随之删除）：回到它的主对话；主对话也没了（连带删除）则回列表第一条。
  const lastTaskViewRef = useRef<{ sid: string; owner: string } | null>(null)
  useEffect(() => {
    const prev = lastTaskViewRef.current
    if (taskOf) {
      lastTaskViewRef.current = { sid: taskOf.task.sessionId, owner: taskOf.parent.id }
      return
    }
    if (!prev || prev.sid !== currentSessionId) return
    lastTaskViewRef.current = null
    const target = sessions.some((x) => x.id === prev.owner)
      ? prev.owner
      : sessions.find((x) => !x.archived && !boundTaskSessions.has(x.id))?.id
    if (target) selectSession(target)
  }, [taskOf, currentSessionId, sessions, boundTaskSessions, selectSession])

  /** 当值身份（当前对话绑定的 persona；未绑定或已不存在时为默认角色，同上）。看成员记录时是它所属主对话的角色。 */
  const owner =
    personas.find((p) => p.id === (memberOf ? memberOf.parent.personaId : currentBinding.personaId)) ??
    defaultPersona
  const toMemberEntry = (m: MemberMeta): MemberEntry => ({ meta: m, persona: memberPersona(m, personas, defaultPersona) })
  /*
   * 当前会话自己的那一行（含成员会话 / 团队会话）：`sessions` 只含顶层会话（`!parentId`），
   * 被拉进群的团队、被派的成员会话都得从 `allSessions` 找——团队的成员班子、是不是群、归档态都读它的台账。
   */
  const currentMeta = useMemo(
    () => allSessions.find((s) => s.id === currentSessionId),
    [allSessions, currentSessionId]
  )
  // 当前主对话的成员（未移除的），标题栏头像与 @ 联想用。
  // 团队的台账条目（`team: true`）不在这里滤掉：群的团队条（`GroupTeamBar`）就从这里拿团队；
  // 团队会话自己读到的则是它自己的成员班子（与群台账是两份，互不干扰）。
  const currentMembers = useMemo<MemberEntry[]>(
    () =>
      memberOf
        ? []
        : (currentMeta?.members ?? [])
            .filter((m) => !m.removed)
            .map((m) => ({ meta: m, persona: memberPersona(m, personas, defaultPersona) })),
    [memberOf, currentMeta, personas, defaultPersona]
  )
  /* #154 群聊：当前主对话是不是群（成员 / 任务对话不算）。群的头部多一个「＋ 加入团队」入口、
     空消息态给「先加入团队」提示。 */
  const currentIsGroup = useMemo(
    () => !memberOf && !taskOf && currentMeta?.group === true,
    [memberOf, taskOf, currentMeta]
  )
  // 当前主对话里已移除的成员：对话里旧的派任务步骤、交差回复照样按名字认出头像。
  const formerMembers = useMemo<MemberEntry[]>(
    () =>
      memberOf
        ? []
        : (currentMeta?.members ?? [])
            .filter((m) => m.removed)
            .map((m) => ({ meta: m, persona: memberPersona(m, personas, defaultPersona) })),
    [memberOf, currentMeta, personas, defaultPersona]
  )
  // 输入框开头敲 @ 的联想（对比稿 design/mention-panel.html 方案 A）：第一项「新建成员」（写需求由主角色建），
  // 其后本对话的成员（标「成员」），再后其他已启用的角色（@ 即加入本对话）。
  const mentionables = useMemo<SlashCommand[]>(() => {
    if (memberOf) return []
    const out: SlashCommand[] = [
      {
        name: t('cf.member.newToken'),
        label: t('cf.member.newMember'),
        desc: fill(t('cf.member.newMemberDesc'), { owner: owner?.name ?? '' }),
        kind: 'newMember'
      }
    ]
    for (const m of currentMembers)
      out.push({ name: m.meta.name, desc: m.meta.duty, kind: 'mention', persona: m.persona, member: true })
    const hint = fill(t('cf.member.mentionHint'), { owner: owner?.name ?? '' })
    for (const p of personas)
      if (p.enabled && p.id !== owner?.id && !out.some((c) => c.kind === 'mention' && c.name === p.name))
        out.push({ name: p.name, desc: p.desc || hint, kind: 'mention', persona: p })
    return out
  }, [memberOf, currentMembers, personas, owner, t])
  // 移除成员：一律先确认；它正在工作时另说明当前任务会中止。
  // #154 移除团队是另一回事（台账摘掉这条 + 团队会话回到顶层列表，群保留）：文案与确认键单独一套。
  const removeMemberFrom = (mainId: string, m: MemberMeta): void => {
    const busy = !!sessionStates[m.sessionId]?.streaming
    const team = isTeamMember(m)
    void (async () => {
      const ok = await dialog.confirm({
        title: fill(t(team ? 'cf.group.removeTeamTitle' : 'cf.member.removeTitle'), { name: m.name }),
        message: fill(
          t(team ? (busy ? 'cf.group.removeTeamBusyMessage' : 'cf.group.removeTeamMessage') : busy ? 'cf.member.removeBusyMessage' : 'cf.member.removeMessage'),
          { name: m.name, owner: owner?.name ?? '' }
        ),
        variant: 'danger',
        confirmText: t(team ? 'cf.group.removeTeam' : 'cf.member.remove')
      })
      if (ok) removeMember(mainId, m.sessionId)
    })()
  }

  /**
   * #223 把会话行拖到群行上（入群）：已在群里不接；正在工作 / 团队数已满直接 toast（不弹确认框）；
   * 其余弹输入框改团队名（预填会话标题，当场校验可改名），确认后 `chat:add-team` 把它拉进群。
   */
  const dropSessionOnGroup = (sessionId: string, groupId: string): void => {
    const group = allSessions.find((s) => s.id === groupId)
    const sess = allSessions.find((s) => s.id === sessionId)
    if (!group || !sess || groupId === sessionId) return
    const teams = teamsOf(group)
    // 已经在群里：不接（静默忽略，不打扰）。
    if (teams.some((m) => m.sessionId === sessionId)) return
    if (sessionStates[sessionId]?.streaming) {
      toast.show({ variant: 'warning', message: fill(t('cf.group.dropJoinBusy'), { name: sess.title || '' }) })
      return
    }
    const limit = teamLimitOf(group)
    if (teams.length >= limit) {
      toast.show({ variant: 'warning', message: fill(t('cf.group.membersFull'), { n: String(limit) }) })
      return
    }
    void (async () => {
      const taken = teams.map((m) => m.name)
      const name = await dialog.prompt({
        title: fill(t('cf.group.dropJoinTitle'), { name: sess.title || '' }),
        message: t('cf.group.dropJoinMessage'),
        label: t('cf.group.dropJoinLabel'),
        placeholder: t('cf.group.addNamePlaceholder'),
        defaultValue: sess.title || '',
        confirmText: t('cf.group.dropJoinConfirm'),
        validate: (v) => teamNameProblem(v) === null && !isDupTeamName(v, taken)
      })
      if (name === null) return
      const r = await window.deva.chat.addTeam({ sessionId: groupId, memberSessionId: sessionId, name })
      if (!r.ok) {
        toast.show({ variant: 'error', message: r.message || t('cf.group.dropJoinFailed') })
        return
      }
      toast.show({
        message: fill(t(r.already ? 'cf.group.addAlready' : 'cf.group.addDone'), { name: r.name })
      })
    })()
  }

  /** #223 从「拖到这里移出群」条松手：走与团队行尾「移除」同一个确认流程（removeMemberFrom）。 */
  const dropTeamOut = (groupId: string, memberSessionId: string): void => {
    const group = allSessions.find((s) => s.id === groupId)
    const m = group ? teamsOf(group).find((x) => x.sessionId === memberSessionId) : undefined
    if (m) removeMemberFrom(groupId, m)
  }

  // 左侧列表数据源：把「草稿会话」（尚未落库的空对话）并到已落库会话之前——与角色开启新对话时，该对话
  // 立即出现在聊天列表（内容可为空）。草稿 id 必不在 sessions 中（见 store.draftSession），无需去重；
  // 首发落库后 draftSession 转 null、真值并入 sessions，列表项按同 id 无缝接管。
  // 绑定任务的任务对话不进列表（从主对话标题栏的闹钟入口进入）。
  const railSessions = useMemo(
    () => (draftSession ? [draftSession, ...sessions] : sessions).filter((s) => !boundTaskSessions.has(s.id)),
    [draftSession, sessions, boundTaskSessions]
  )
  // 列表里一条对话都没有（已归档的不算）、右侧也没开着已归档对话或成员记录 / 任务对话 → 右侧显示快速开启页。
  const noThreads =
    !memberOf && !taskOf && !teamOf && !railSessions.some((s) => !s.archived || s.id === currentSessionId)

  // 打开某对话 → 切到「消息」tab（右侧内容随 railTab 切换）。不清 viewPersonaId：让「角色」tab 记住
  // 自己上次查看的角色，两个 tab 的右侧彼此独立。
  const openThread = (id: string): void => {
    selectSession(id)
    setRailTab('chats')
  }
  // 查看某角色资料 → 切到「角色」tab 并选中该角色（右侧随之显示其资料卡）。
  const openProfile = (personaId: string): void => {
    setViewPersonaId(personaId)
    setRailTab('roster')
  }
  /** 点角色名片 → 打开预填的编辑器（propose 态，接受才落盘）。 */
  const openProposal = (block: Extract<ChatBlock, { kind: 'agentcard' }>): void =>
    setEditor({ mode: 'propose', draft: block.draft, toolId: block.id })
  /**
   * 点已创建定时任务名片「查看任务」→ 切到「定时任务」tab 并直选该任务详情。
   * 不再打开其独占会话：会话要等任务首次触发才由 runScheduledTurn 建，创建后立即打开必为空；
   * 查看任务详情（日程 / 授权 / 运行历史）才是此刻有意义的落点。
   */
  const openAutotask = (taskId: string): void => {
    setTasksTarget(taskId)
    setRailTab('tasks')
  }
  // 主进程导航意图（tasks:navigate）：通知点击带 `{sessionId}` → 打开该对话（定时任务独占会话 / 刚回复完的对话）并回消息视图；
  // 托盘「定时任务概览」带 `{pane:'tasks'}` → 切到 Tasks 标签。窗口从托盘唤起时随即落到目标视图。
  useEffect(() => {
    const off = window.deva?.tasks?.onNavigate?.((payload) => {
      if (payload?.sessionId) {
        selectSession(payload.sessionId)
        setRailTab('chats')
      } else if (payload?.pane === 'tasks') {
        setRailTab('tasks')
      }
    })
    return () => off?.()
  }, [selectSession])

  /** 与某身份发起新对话：新建空会话（首发落绑定，并快照该身份当时的偏好模型）→ 回到消息视图。 */
  const startWith = (personaId: string): void => {
    newSession(personaId, undefined, personas.find((p) => p.id === personaId)?.model)
    setRailTab('chats')
  }
  /**
   * 右键菜单「新开对话」：以选中对话的**原角色**发起一条全新对话（复用 startWith → 新建空会话并
   * 快照该角色当前偏好模型）。原角色已删（或为旧无绑定会话）时回落兜底身份，绝不无绑定裸建。
   */
  const newChatFromThread = (id: string): void => {
    const source = railSessions.find((s) => s.id === id)
    const personaId = source?.personaId ?? defaultPersonaId
    if (personaId) startWith(personaId)
  }
  /*
   * #154 群聊：三个入口的真交互（预览里走 dev-mock 的假桥，界面调的都是 preload 上那几个同名接口）。
   *  · 新建会话菜单「团队群」→ 弹层里选仓库（`baseRepo`）+ 群管理角色（默认当前默认角色）→ 建群会话并切进去；
   *  · 会话右键「转为团队群」→ 选仓库 → `chat.setGroup({ group: true, baseRepo })`：新模型是**新建一条群会话**
   *    （群管理，主智能体角色沿用原会话的）并把原会话整体挂成它的第一个团队 → 切到新群（见 `convertToGroup`）；
   *  · 「加入团队」→ 弹层两路（新建团队 / 拉已有会话）→ `chat.addTeam(...)`。
   * 两个弹层自己显示失败原因（不关闭，能直接重试），成功后才关闭并 toast。
   */
  const [groupRepo, setGroupRepo] = useState<{ mode: 'new' } | { mode: 'convert'; sessionId: string } | null>(null)
  const [addTeamOpen, setAddTeamOpen] = useState(false)
  /** #154 P1-1 群设置弹层：记群会话 id（null = 关）。 */
  const [groupSettingsId, setGroupSettingsId] = useState<string | null>(null)
  /** #154 重命名群里的一个团队（团队条胶囊上的铅笔）：记下群与那条团队。 */
  const [renameTeam, setRenameTeam] = useState<{ groupId: string; sessionId: string; name: string } | null>(null)
  const startGroupFlow = (): void => setGroupRepo({ mode: 'new' })
  const convertToGroupFlow = (id: string): void => setGroupRepo({ mode: 'convert', sessionId: id })
  const confirmGroupRepo = async (baseRepo: string, personaId?: string): Promise<string | null> => {
    if (!groupRepo) return null
    if (groupRepo.mode === 'new') {
      const pid = personaId || defaultPersonaId
      if (!pid) return t('cf.group.createFailed')
      const r = await newGroupSession(baseRepo, pid)
      if (!r.ok) return r.error || t('cf.group.createFailed')
      setGroupRepo(null)
      setRailTab('chats')
      return null
    }
    const r = await convertToGroup(groupRepo.sessionId, baseRepo)
    if (!r.ok) return r.error || t('cf.group.convertFailed')
    setGroupRepo(null)
    setRailTab('chats')
    toast.show({ message: r.attached ? t('cf.group.convertedTeam') : t('cf.group.converted') })
    return null
  }
  const openAddTeam = (): void => setAddTeamOpen(true)

  // ── #154 P0-4 / P0-5 / P1-1 / P1-6 群里的团队动作 ──────────────────────────────
  /**
   * 某个团队所属的群 id：从团队会话自己的 `parentId` 取，并核对那个群现在还装着它（未移除）。
   * 不拿「当前会话」或「第一个装着它的群」反查——团队被移出群后那些都不是它的归属，取不到就回空串
   * （调用方按「停止失败」处理，绝不去停别的会话）。
   */
  const groupIdOf = (m: MemberMeta): string => {
    const team = allSessions.find((s) => s.id === m.sessionId)
    const gid = team?.parentId
    if (!gid) return ''
    const g = allSessions.find((s) => s.id === gid)
    const holds =
      g?.group === true && !!g.members?.some((x) => x.sessionId === m.sessionId && !x.removed && isTeamMember(x))
    return holds ? gid : ''
  }
  /** 停止回执文案：按主进程回读的 tasks 如实写（总 / 已停 / 仍在跑），不能只写「已停止」。 */
  const stopReceiptText = (r: ChatStopMemberResult, name: string): string => {
    const { total, stopped, remaining } = r.tasks
    if (total === 0) return fill(t('cf.group.stoppedNoTask'), { name })
    if (remaining === 0) return fill(t('cf.group.stoppedAll'), { name, stopped: String(stopped), total: String(total) })
    return fill(t('cf.group.stoppedSome'), { name, remaining: String(remaining), total: String(total) })
  }
  /** P0-5 停掉一个团队：确认（说明会中止当前任务）→ chat:stop-member → 按回读状态给回执。 */
  const stopTeam = (m: MemberMeta): void => {
    const gid = groupIdOf(m)
    if (!gid) {
      toast.show({ variant: 'error', message: fill(t('cf.group.stopFailed'), { name: m.name }) })
      return
    }
    const busy = !!sessionStates[m.sessionId]?.streaming
    void (async () => {
      const ok = await dialog.confirm({
        title: fill(t('cf.group.stopTeamTitle'), { name: m.name }),
        message: fill(t(busy ? 'cf.group.stopTeamBusyMessage' : 'cf.group.stopTeamMessage'), { name: m.name }),
        variant: 'danger',
        confirmText: t('cf.group.stopTeam')
      })
      if (!ok) return
      const r = await callStopMember(gid, m.sessionId)
      if (!r.ok) {
        toast.show({ variant: 'error', message: fill(t('cf.group.stopFailed'), { name: m.name }) })
        return
      }
      toast.show({ message: stopReceiptText(r, m.name) })
    })()
  }
  /** P0-5 重试一个失败的团队：不新增 IPC，走现有发送路径把重试消息发进那条团队会话。 */
  const retryTeamTask = (m: MemberMeta): void => {
    const task = m.last?.task || m.task || m.name
    const text = fill(t('cf.group.retryText'), { task })
    void retryTeam(m.sessionId, text).then((ok) => {
      toast.show({
        variant: ok ? 'success' : 'warning',
        message: fill(t(ok ? 'cf.group.retrySent' : 'cf.group.retryFailed'), { name: m.name })
      })
    })
  }
  /** P0-4 点开在等你处理的团队：进它的会话并滚到那张待确认卡。 */
  const openWaitingTeam = (sid: string): void => {
    selectSession(sid)
    window.setTimeout(() => {
      document.querySelector('.cf-msgs .ask')?.scrollIntoView({ block: 'center' })
    }, 320)
  }
  /** P1-1 群设置保存：只提交变了的字段；逐项失败就把原因留在弹层里。 */
  const saveGroupSettings = async (patch: GroupSettingsPatch): Promise<string | null> => {
    const gid = groupSettingsId
    if (!gid) return null
    let err = ''
    if (patch.baseRepo) {
      const r = await window.deva.chat.setGroup({ sessionId: gid, group: true, baseRepo: patch.baseRepo })
      if (!r.ok) err = r.message || t('cf.group.settingsFailed')
    }
    if (!err && patch.personaId) {
      const r = await callSetGroupPersona({ sessionId: gid, personaId: patch.personaId })
      if (!r.ok) err = r.message || t('cf.group.personaUnsupported')
    }
    if (!err && patch.teamLimit !== undefined) {
      const r = await callSetGroupTeamLimit({ sessionId: gid, teamLimit: patch.teamLimit })
      if (!r.ok) err = r.message || t('cf.group.teamLimitUnsupported')
    }
    if (!err && patch.title) renameSession(gid, patch.title)
    if (!err) toast.show({ message: t('cf.group.settingsSaved') })
    return err || null
  }
  /** P1-6 清理工作副本：确认后删目录 / 记录，默认保留分支（worktree:remove 不传 deleteBranch）。 */
  const cleanupWorktree = (path: string): void => {
    void (async () => {
      const ok = await dialog.confirm({
        title: t('cf.group.cleanupTitle'),
        message: t('cf.group.cleanupMessage'),
        variant: 'danger',
        confirmText: t('cf.group.cleanupWorktree')
      })
      if (!ok) return
      const r = await window.deva.worktree.remove({ path })
      if (!r.ok) {
        toast.show({ variant: 'error', message: r.message || t('cf.group.cleanupFailed') })
        return
      }
      // `ok: true` 不等于全删干净（WorktreeRemoveResult 契约）：没做到的部分在 warnings 里，逐条弹出。
      for (const w of r.warnings) toast.show({ variant: 'warning', message: w })
      toast.show({ message: t(r.branchRemoved === false ? 'cf.group.cleanupDoneKept' : 'cf.group.cleanupDone') })
    })()
  }
  /** 群设置弹层对应的群会话（关闭时为 undefined）。 */
  const groupSettingsMeta = groupSettingsId ? allSessions.find((x) => x.id === groupSettingsId) : undefined
  /**
   * 「通过对话添加角色」：新建一个绑定兜底身份（通常「通用」）的空对话，把引导语**预填进输入框**，
   * 交由用户自己发送（不自动发出）——用户可先审阅/修改，确认后再发起；Agent 收到后一步步引导澄清
   * 需求、最后调 propose_agent 铸名片供确认（不写盘，接受才落盘）。
   */
  const addPersonaByChat = (): void => {
    newSession(defaultPersonaId, undefined, defaultPersona?.model)
    setRailTab('chats')
    setComposerPrefill({ text: t('cf.addByChatPrompt'), nonce: Date.now() })
  }
  /**
   * 「通过对话添加定时任务」：同上，仅把引导语换成定时任务模板（含【时间间隔】【具体任务】占位，
   * 交由用户补全后自己发送）。Agent 收到后照常澄清需求、调 create_task 铸确认名片待批。
   */
  const addTaskByChat = (): void => {
    newSession(defaultPersonaId, undefined, defaultPersona?.model)
    setRailTab('chats')
    setComposerPrefill({ text: t('tasks.addByChatPrompt'), nonce: Date.now() })
  }
  const viewPersona = viewPersonaId ? personas.find((p) => p.id === viewPersonaId) : undefined

  // 绑定任务的操作（标题栏闹钟列表、任务对话标题栏）：立即运行（同管理页的提示）、暂停 / 继续、编辑（同管理页的表单）。
  const [editTaskId, setEditTaskId] = useState<string | null>(null)
  const editTask = useMemo(() => tasks.find((x) => x.id === editTaskId) ?? null, [tasks, editTaskId])
  const runBoundTask = (task: TaskRecord): void => {
    void (async () => {
      const res = await runTaskNow(task.id)
      if (res.ok && res.already) {
        const running = res.already === 'running'
        toast.show({
          title: t(running ? 'tasks.runNowAlreadyRunning' : 'tasks.runNowAlreadyQueued'),
          message: t(running ? 'tasks.runNowAlreadyRunningHint' : 'tasks.runNowAlreadyQueuedHint')
        })
      } else if (res.ok) {
        toast.show({ title: t('tasks.runNowStarted'), variant: 'success' })
      } else {
        await dialog.confirm({ title: t('tasks.runNowFailed'), message: res.reason || '', confirmText: t('common.close') })
      }
    })()
  }
  const toggleBoundTask = (task: TaskRecord): void => {
    void setTaskStatus(task.id, task.status === 'active' ? 'paused' : 'active')
  }
  // 对话里定时任务列表的「删除」：先弹确认框（同定时任务页）；在会话中运行的任务连它的任务对话一起删（见主进程
  // tasks.ts deleteTask）。
  const deleteBoundTask = (task: TaskRecord): void => {
    const name = clipName(task.title || t('chat.untitled'))
    void (async () => {
      const ok = await dialog.confirm({
        title: locale === 'en' ? `Delete task “${name}”?` : `删除定时任务 ${name} ？`,
        message: t(task.ownerSessionId ? 'tasks.deleteBoundConfirm' : 'tasks.deleteConfirm'),
        variant: 'danger',
        confirmText: t('cf.delete')
      })
      if (ok) await removeTask(task.id)
    })()
  }

  // 右键删除（对话 / 角色）：先弹居中确认框（破坏性 → 红色确认键），确认后才走既有删除通路——
  // 对话经 deleteSession（中止在跑回合 + 落盘删除 + 切到最近会话），角色经 remove('persona')。
  // 标题直接写成「删除对话 xxx ？/删除角色 xxx ？」这一动作问句（比裸标题更醒目），随语言拼装；
  // 名字经 clipName 限长，过长截断补「…」，免得撑宽 / 撑高弹框。
  // 主对话的成员及它们的对话会一并删除；在它里面运行的定时任务改为独立运行：确认框里写明。
  const deleteThread = (id: string, title: string): void => {
    const name = clipName(title || t('chat.untitled'))
    const target = sessions.find((x) => x.id === id)
    const sep = t('cf.member.nameSep')
    const owned = boundTasks.filter((x) => x.ownerSessionId === id)
    // 归属该会话的定时任务不跟着删、改为独立运行：确认框里（群聊与普通对话两路都）补这一句。
    const tasksAlone = owned.length
      ? fill(t('cf.deleteChatTasksAlone'), { n: String(owned.length), names: owned.map((x) => x.title).join(sep) })
      : ''
    // #154 解散群（决策 68a95c3c）：删的是群会话本身，名下团队**不删**——只清 parentId，回到顶层列表，
    // 各自的历史 / 成员 / 工作副本都保留。确认框按「群 + 几个团队」说清，不套用「删除对话会一并删除成员」。
    if (target?.group === true) {
      const teams = (target.members ?? []).filter((m) => !m.removed && isTeamMember(m))
      const message =
        (teams.length
          ? fill(t('cf.group.dissolveMessage'), { n: String(teams.length) })
          : t('cf.group.dissolveNoTeam')) + tasksAlone
      void (async () => {
        const ok = await dialog.confirm({
          title: fill(t('cf.group.dissolveTitle'), { name }),
          message,
          variant: 'danger',
          confirmText: t('cf.group.dissolve')
        })
        if (ok) deleteSession(id)
      })()
      return
    }
    const heading = locale === 'en' ? `Delete conversation “${name}”?` : `删除对话 ${name} ？`
    const mem = (target?.members ?? []).filter((m) => !m.removed)
    const items = mem.length
      ? [fill(t('cf.deleteChatMembers'), { n: String(mem.length), names: mem.map((m) => m.name).join(sep) })]
      : []
    const message =
      (items.length
        ? `${t('cf.deleteChatConfirm')}${fill(t('cf.deleteChatCascade'), { items: items.join(locale === 'en' ? '; ' : '；') })}`
        : t('cf.deleteChatConfirm')) + tasksAlone
    void (async () => {
      const ok = await dialog.confirm({
        title: heading,
        message,
        variant: 'danger',
        confirmText: t('cf.delete')
      })
      if (ok) deleteSession(id)
    })()
  }
  // 聊天区右键的「清空上下文」：先弹居中确认框，确认后走 store.clearContext——在记录末尾插边界标记
  // （不删消息），模型之后的请求只看到标记之后的内容，分隔线上还能撤销或从此处分支。
  const clearCurrentContext = (): void => {
    void (async () => {
      const ok = await dialog.confirm({
        title: t('chat.panel.clearContext'),
        message: t('chat.panel.clearConfirm'),
        variant: 'danger',
        confirmText: t('chat.panel.clearOk')
      })
      if (!ok) return
      const done = await clearContext()
      if (!done) toast.show({ variant: 'warning', message: t('chat.panel.clearBusy') })
    })()
  }
  // 清空分隔线上的操作（撤销 / 分支对话 / 归档）：成功 toast 一条，失败（会话正忙 / 历史被改写）统一提示先停止本轮。
  const runClearAction = (fn: () => Promise<boolean>, doneKey: string): void => {
    void (async () => {
      if (await fn()) toast.show({ message: t(doneKey) })
      else toast.show({ variant: 'warning', message: t('chat.notice.clearedBusy') })
    })()
  }
  // 归档清空前的记录：与右键归档同一套反馈——toast + 「新建对话」+ 右上角归档角标动效（提示去已归档对话里找回）。
  const archiveCleared = (): void => {
    void (async () => {
      if (await archiveBeforeClear()) {
        toast.show({ message: t('chat.notice.clearedArchiveDone') })
        setArchiveHint((n) => n + 1)
      } else {
        toast.show({ variant: 'warning', message: t('chat.notice.clearedBusy') })
      }
    })()
  }
  // 删除清空前的记录：不可恢复，先弹居中确认框；确认后走 store.deleteBeforeClear。
  const deleteCleared = (count: number): void => {
    void (async () => {
      const n = String(count)
      const ok = await dialog.confirm({
        title: fill(t('chat.notice.clearedDeleteConfirmTitle'), { n }),
        message: fill(t('chat.notice.clearedDeleteConfirmMsg'), { n }),
        variant: 'danger',
        confirmText: t('chat.notice.clearedDeleteConfirmOk')
      })
      if (!ok) return
      const done = await deleteBeforeClear()
      if (done) toast.show({ message: fill(t('chat.notice.clearedDeleteDone'), { n }) })
      else toast.show({ variant: 'warning', message: t('chat.notice.clearedBusy') })
    })()
  }
  // 重命名对话：居中输入框，预填当前标题并全选。没改不让提交；清空也可提交（= 恢复自动标题）。
  const renameThread = (id: string, title: string): void => {
    void (async () => {
      const next = await dialog.prompt({
        title: t('cf.renameChatTitle'),
        defaultValue: title,
        placeholder: t('cf.renamePlaceholder'),
        confirmText: t('cf.renameChat'),
        validate: (v) => v.replace(/\s+/g, ' ').trim() !== title
      })
      if (next !== null) renameSession(id, next)
    })()
  }
  // 右键归档：从列表移走，提示条带「撤销」。归档的是当前对话时右侧随之打开列表第一条（见 store.setArchived），
  // 撤销则把它重新打开。名字经 clipName 限长，随语言拼装。
  const archiveThread = (id: string, title: string): void => {
    const wasCurrent = id === currentSessionId
    setArchived(id, true)
    setArchiveHint((n) => n + 1)
    const name = clipName(title || t('chat.untitled'))
    toast.show({
      message: locale === 'en' ? `Archived “${name}”` : `已归档「${name}」`,
      action: {
        label: t('cf.undo'),
        onClick: () => {
          setArchived(id, false)
          if (wasCurrent) openThread(id)
        }
      }
    })
  }
  // 按「轮」删除当前对话的选中轮次（同步删上下文）：先弹居中破坏性确认，确认后走 store.deleteTurns。
  // 返回是否已删——Conversation 据此退出选择态并清空选择（未确认则保持选择态供继续调整）。
  const deleteTurnsWithConfirm = async (indices: number[]): Promise<boolean> => {
    if (indices.length === 0) return false
    const heading =
      locale === 'en'
        ? `Delete ${indices.length} selected turn${indices.length > 1 ? 's' : ''}?`
        : `删除选中的 ${indices.length} 轮对话？`
    const ok = await dialog.confirm({
      title: heading,
      message: t('cf.deleteTurnsConfirm'),
      variant: 'danger',
      confirmText: t('cf.delete')
    })
    if (!ok) return false
    // 对话正在进行 / 压缩 / 回滚时不删（含主进程自己起的轮，如定时任务、手机端消息）：保留选择，等结束后再删。
    if (!(await deleteTurns(indices))) {
      toast.show({ variant: 'warning', message: t('cf.deleteTurnsBusy') })
      return false
    }
    return true
  }
  const deletePersona = (id: string, name: string): void => {
    // 系统默认角色不可删除（UI 侧菜单项已禁用，此处再兜一道，防其他触发路径）。
    if (id === DEFAULT_PERSONA_ID) return
    // 该角色名下已落库的对话（草稿未落库不计），删角色时一并清除；数量用于提示影响面。
    // 定时任务的独占对话不在此列：任务改由 Deva 执行，对话随之改挂 Deva（主进程删角色时处理）。
    const taskSessionIds = new Set(tasks.map((x) => x.sessionId))
    const relatedIds = sessions
      .filter((s) => s.personaId === id && !taskSessionIds.has(s.id))
      .map((s) => s.id)
    const shown = clipName(name)
    const heading = locale === 'en' ? `Delete persona “${shown}”?` : `删除角色 ${shown} ？`
    // 有关联对话 → 提示「同时删除 N 个对话」；无 → 用不涉及对话的简短文案。
    const message =
      relatedIds.length > 0
        ? t('cf.deletePersonaConfirmWithChats').replace('{count}', String(relatedIds.length))
        : t('cf.deletePersonaConfirm')
    void (async () => {
      const ok = await dialog.confirm({
        title: heading,
        message,
        variant: 'danger',
        confirmText: t('cf.delete')
      })
      if (!ok) return
      // 先清对话再删角色：避免出现「角色已删、对话仍引用缺失角色」的空窗渲染。
      if (relatedIds.length > 0) deleteSessions(relatedIds)
      remove('persona', id)
    })()
  }

  return (
    <div
      /*
       * 两个平台类，互为镜像，都是「顶部有一条系统窗口控件占着的带」：
       *
       * - `has-traffic-lights`（macOS，且**非全屏**）：红绿灯在**左上角**，`x 0~72 / y 0~40`。
       *   全屏时红绿灯隐藏，主进程不挂 overlay，所以这个类跟着 `trafficLights` 走（它已含全屏判断）。
       * - `has-overlay-buttons`（Windows / Linux）：**没有 `trafficLights` 的反面写**——
       *   `titleBarOverlay: { height: 40 }` 由 `main/index.ts` 的 `overlayOptions()` 显式给出，
       *   **全屏也仍然存在**（主进程没有在全屏时撤掉 overlay），所以这里只判平台、不判全屏。
       *   按钮在**右上角**，`x (W-138)~W / y 0~40`。
       *
       * **为什么不用 `env(titlebar-area-height)`**：本项目是裸 Vite 页面、没有 web app manifest，
       * Chromium 不进 WCO 模式，`env()` 全部返回 fallback（实测 `9001px`），
       * `matchMedia('(display-mode: window-controls-overlay)').matches === false`。
       * 按 env() 算会得到 0 / 9001px，比不修更糟。**40px 是硬值，与主进程同一个数。**
       *
       * 这两个类**只管「有没有这条带」**，具体哪个元素要让位由各屏自己决定（见 redesign.css / board.css）。
       * 不在这里统一加 padding：图标栏、左栏、内容列对这条带的处理方式本来就不同。
       */
      className={`cf-shell${IS_MAC ? ' is-mac' : ''}${
        trafficLights ? ' has-traffic-lights' : ''
      }${IS_MAC ? '' : ' has-overlay-buttons'}`}
    >
      {/* 无独立标题栏（微信式）：最小化/最大化/关闭用系统原生窗口控件叠加（titleBarOverlay），
          此处不再自绘按钮，避免与原生按钮重影。拖拽交给图标栏与对话头。 */}
      <div
        className={`cf-body${collapsed && peek ? ' is-peeking' : ''}`}
        style={
          {
            '--cf-rail-w': `${railW}px`,
            /* 第二列宽跟「这一屏是否真有东西占第 2 列」走（见 `sideColumn` 注释）：
               没有侧栏也没有自家列表列（看板卡详情 / 提交详情 / 关闭页）时归零，
               免得网格还留着 300px 空列、变量与实际布局不一致。 */
            '--cf-side': sideColumn ? `${sidebarShown}px` : '0px',
            /* 收起态列表要保留展开时的宽度（`.cf-rail.is-collapsed` 用它，浮出时按这个宽度画）：
               所以这里的语义是「侧栏自己的宽度」，与第二列当前是否被占无关，不跟着归零。 */
            '--cf-side-open': `${sidebarShown}px`
          } as React.CSSProperties
        }
      >
        {/* 面板右缘拖拽手柄（覆盖在分隔线上，绝对定位不占网格单元）；定时任务 tab 的列表列同宽同享。
            对话页：往左拖过下限继续拖即收起（手柄随之卸下、这次拖动结束）。收起后不显示手柄：往外拖要拖够
            距离才生效、中间没有跟手的反馈，展开交给「对话」图标 / Ctrl+B。
            **只在 `hasSidebar` 时渲染**：看板卡详情这类整页替换的屏里没有任何可拖的东西，
            手柄留着就是一条压在标题上的竖线（cursor 还变 col-resize）。 */}
        {hasSidebar && (
          <ResizeHandle
            axis="x"
            value={sidebarShown}
            restoreValue={sidebarW}
            title={t('cf.resizeSidebar')}
            style={{ left: `calc(${railW}px + ${sidebarShown}px)` }}
            onChange={(v) => {
              // 会话列表与看板共用「拖过阈值即收起、拖回阈值右侧即展开」这一套；宽度计算、阈值、落盘全部同一份。
              // 收起方向各自记各自的布尔：看板 `boardSideCollapsed`、会话列表 `listCollapsed`。
              if (v < SIDEBAR_COLLAPSE_AT && (railTab === 'chats' || railTab === 'board')) {
                // 收起后手柄卸下、不再走 onCommit：拖到下限前改过的宽度在这里落盘（宽度共享同一份）。
                saveLayout({ sidebarWidth: sidebarRef.current })
                if (railTab === 'board') setBoardSideCollapsedPersist(true)
                else setCollapsed(true)
                return
              }
              // 拖宽 / 拖窄都走这里：clampSidebar 双向夹取（SIDEBAR_MIN…SIDEBAR_MAX），与会话列表完全一致。
              // 返回夹取后的实际值：ResizeHandle 用它同步键盘步进的基准（到上限后继续按不累积虚高值）。
              const w = clampSidebar(v, window.innerWidth, railW)
              setSidebarW(w)
              return w
            }}
            onCommit={(moved) => {
              // 无位移点击不落盘（ResizeHandle 传 moved=false）
              if (moved) saveLayout({ sidebarWidth: sidebarRef.current })
            }}
            onCancel={(base) => setSidebarW(base)}
            onReset={() => {
              setSidebarW(SIDEBAR_DEFAULT)
              saveLayout({ sidebarWidth: undefined })
            }}
          />
        )}
        <IconRail
          tab={railTab}
          // 点亮着的「对话」图标 = 收起 / 展开会话列表；点亮着的「看板」图标 = 收起 / 展开筛选栏；点别的图标照常切页。
          onTab={(tab) => {
            if (tab === 'chats' && railTab === 'chats') return setCollapsed(!listCollapsed)
            /* 看板整页子屏（详情 / 结项 / 提交详情）里筛选栏已被整页替换、不显示：
               此时点「看板」图标是「返回看板列表」，**不能**去切 `boardSideCollapsed`——
               那样栏不在却改了持久化状态，退回列表才发现筛选栏被偷偷收起（操作与反馈脱节）。
               只有列表页（筛选栏可能显示）才把该图标当收起/展开开关。 */
            if (tab === 'board' && railTab === 'board')
              return boardFullWidth
                ? setBoardScreen(null)
                : setBoardSideCollapsedPersist(!boardSideCollapsed)
            setRailTab(tab)
          }}
          listCollapsed={collapsed}
          boardSideCollapsed={boardSideCollapsed}
          boardFullWidth={boardFullWidth}
          onChatsHover={peekEnter}
          onChatsLeave={peekLeave}
          onOpenSettings={() => openSettings()}
          chatAlert={chatAlert}
        />
        {railTab === 'bots' ? (
          // 「机器人」tab：同定时任务，占满列表列 + 右侧内容（机器人列表 + 详情）。
          <BotsPane />
        ) : railTab === 'tasks' ? (
          // 「定时任务」tab：占满列表列 + 右侧内容的整块空间，作独立管理面（列表 + 每行操作）。
          // 与「消息 / 角色」正交——不渲染 Rail 列表列，故 Rail 的 tab 只会拿到 'chats' | 'roster'。
          <TasksPane
            target={tasksTarget}
            onTargetConsumed={() => setTasksTarget(null)}
            onAddByChat={addTaskByChat}
            onOpenChat={openThread}
          />
        ) : railTab === 'board' ? (
          // 「看板」tab：同定时任务，占满列表列 + 右侧内容（筛选栏 + 四列看板 + 卡详情）。
          <BoardPane
            onFullWidthChange={setBoardFullWidth}
            screen={boardScreen}
            onScreenChange={setBoardScreen}
            sideCollapsed={boardSideCollapsed}
            /* 点会话名 → 真的切到对话。`openThread` 会 `selectSession` + `setRailTab('chats')`，
               `boardScreen` 留在外壳层，所以切回来还在原来那张卡上。 */
            onOpenSession={openThread}
          />
        ) : (
          <>
            <Rail
              tab={railTab}
              sessions={railSessions}
              personas={personas}
              // 看成员记录时，列表里高亮它所属的主对话。
              currentSessionId={memberOf ? memberOf.parent.id : currentSessionId}
              // 群里的团队行要亮的是那条成员会话本身（见 Rail 的 activeSessionId）。
              activeSessionId={currentSessionId}
              sessionStates={sessionStates}
              pendingCards={pendingCards}
              pendingDispatchCards={pendingDispatchCards}
              brokenModels={brokenModels}
              viewPersonaId={viewPersonaId}
              onOpenThread={openThread}
              onOpenProfile={openProfile}
              /* 与会话头部「看板认领胶囊」同一条路：跳到看板并打开那张卡（`boardScreen` 在外壳层，跨卸载保留）。 */
              onOpenBoardCard={(cardId) => {
                setBoardScreen({ kind: 'detail', cardId })
                setRailTab('board')
              }}
              onStartPersona={startWith}
              onStartGroup={startGroupFlow}
              onConvertToGroup={convertToGroupFlow}
              onAddPersona={() => setEditor({ mode: 'create' })}
              onAddPersonaByChat={addPersonaByChat}
              onNewChatFromThread={newChatFromThread}
              onRenameThread={renameThread}
              onArchiveThread={archiveThread}
              onUnarchiveThread={(id) => setArchived(id, false)}
              onDeleteThread={deleteThread}
              onOpenGroupSettings={(id) => setGroupSettingsId(id)}
              onDropSessionOnGroup={dropSessionOnGroup}
              onDropTeamOut={dropTeamOut}
              draftSessionId={draftSession?.id}
              onCleanupWorktree={cleanupWorktree}
              onDeletePersona={deletePersona}
              onReorderPersonas={reorderPersonas}
              boundTasks={boundTasks}
              archiveHint={archiveHint}
              collapsed={collapsed}
              peek={collapsed && peek}
              onHover={peekStay}
              onLeave={peekLeave}
              onInputBlur={peekFocusOut}
            />
            {railTab === 'roster' ? (
              // 「角色」tab：右侧显示选中角色的资料卡；未选中（或角色已删）则给出提示。
              // 与「消息」tab 的右侧彼此独立——切 tab 即切右侧内容。
              viewPersona ? (
                <ProfileView
                  persona={viewPersona}
                  sessions={railSessions}
                  onOpenThread={openThread}
                  onStart={() => startWith(viewPersona.id)}
                  onEdit={() => setEditor({ mode: 'edit', persona: viewPersona })}
                  onManageCaps={(ext) => openSettings({ section: 'extensions', ext })}
                />
              ) : (
                <RosterEmpty />
              )
            ) : noThreads ? (
              <QuickStart personas={personas} onStart={startWith} />
            ) : (
              <LiveConversation
                // 成员记录里助手消息是成员说的：头像与名字用成员的身份。
                owner={memberOf ? memberPersona(memberOf.member, personas, defaultPersona) : owner}
                currentSessionId={currentSessionId}
                focusRoot={currentBinding.focusRoot}
                onOpenProfile={openProfile}
                onSend={send}
                onStop={stop}
                onMount={mountFocus}
                onAsk={respondAsk}
                onPlan={respondPlan}
                onMountReq={respondMount}
                onDispatchReq={respondDispatch}
                onOpenProposal={openProposal}
                onOpenAutotask={openAutotask}
                onResolveReport={resolveReport}
                onUndoClear={() => runClearAction(undoClear, 'chat.notice.clearedUndoDone')}
                onBranchFromClear={() => runClearAction(branchFromClear, 'chat.notice.clearedBranchDone')}
                onArchiveClear={archiveCleared}
                onDeleteClear={deleteCleared}
                onDeleteTurns={deleteTurnsWithConfirm}
                onClearContext={clearCurrentContext}
                archived={!!currentMeta?.archived}
                onUnarchive={() => setArchived(currentSessionId, false)}
                /* 会话头部「看板认领胶囊」点击：跳到看板并打开那张卡。
                   `boardScreen` 在外壳层（跨卸载保留），所以这里只是两条 setState，
                   不需要新造导航机制 —— 与看板内部 `openCard` 落到的是同一个 state。 */
                onOpenBoardCard={(cardId) => {
                  setBoardScreen({ kind: 'detail', cardId })
                  setRailTab('board')
                }}
                attention={sessionStates[currentSessionId]?.attention ?? false}
                prefill={composerPrefill}
                onPrefill={(text, quote) => setComposerPrefill({ text, nonce: Date.now(), quote })}
                onPrefillConsumed={() => setComposerPrefill(null)}
                /* #154：「＋ 新工作区」按钮已隐（建工作区收进「加入团队」内部），不再传 onDispatch，
                   所以 Composer 那颗按钮不渲染（Composer.tsx 的分支保留，供旧壳与判据用）。 */
                isGroup={currentIsGroup}
                onAddTeam={openAddTeam}
                members={currentMembers}
                formerMembers={formerMembers}
                sessionStates={sessionStates}
                mentionables={mentionables}
                onOpenMember={(id) => selectSession(id)}
                onOpenWaiting={openWaitingTeam}
                onRemoveMember={(m) => removeMemberFrom(currentSessionId, m)}
                onRenameMember={(m) => setRenameTeam({ groupId: currentSessionId, sessionId: m.sessionId, name: m.name })}
                onStopTeam={stopTeam}
                onRetryTeam={retryTeamTask}
                pendingCards={pendingCards}
                boundTasks={taskOf || memberOf ? [] : boundTasks.filter((x) => x.ownerSessionId === currentSessionId)}
                taskPersonaOf={taskPersonaOf}
                onOpenTask={(task) => selectSession(task.sessionId)}
                onRunTask={runBoundTask}
                onToggleTask={toggleBoundTask}
                onDeleteTask={deleteBoundTask}
                onEditTask={(task) => setEditTaskId(task.id)}
                teamInfo={
                  teamOf
                    ? { name: teamOf.member.name, groupTitle: String(teamOf.group.title ?? '') }
                    : undefined
                }
                taskView={
                  taskOf
                    ? {
                        task: taskOf.task,
                        owner: personas.find((p) => p.id === taskOf.parent.personaId) ?? defaultPersona,
                        onBack: () => selectSession(taskOf.parent.id),
                        backAlert: !!(
                          sessionStates[taskOf.parent.id]?.unread || sessionStates[taskOf.parent.id]?.attention
                        )
                      }
                    : undefined
                }
                memberView={
                  memberOf
                    ? {
                        entry: toMemberEntry(memberOf.member),
                        owner,
                        mainRoot: memberOf.parent.focusRoot ?? null,
                        onBack: () => selectSession(memberOf.parent.id),
                        backAlert: !!(
                          sessionStates[memberOf.parent.id]?.unread || sessionStates[memberOf.parent.id]?.attention
                        )
                      }
                    : undefined
                }
              />
            )}
          </>
        )}
      </div>

      {editor && <PersonaEditor initial={editor} onClose={() => setEditor(null)} />}
      {/* #154 群聊两个弹层（选仓库 / 加入团队）：只在外壳挂一次，Rail 与 Conversation 的入口都开到这来。 */}
      {groupRepo && (
        <GroupRepoDialog
          mode={groupRepo.mode}
          personas={groupRepo.mode === 'new' ? personas : undefined}
          defaultPersonaId={groupRepo.mode === 'new' ? defaultPersonaId : undefined}
          onClose={() => setGroupRepo(null)}
          onConfirm={confirmGroupRepo}
        />
      )}
      {addTeamOpen && (
        <AddTeamDialog
          groupId={currentSessionId}
          inGroup={currentMembers.map((m) => ({ sessionId: m.meta.sessionId, name: m.meta.name }))}
          onClose={() => setAddTeamOpen(false)}
          onDone={(message) => {
            setAddTeamOpen(false)
            toast.show({ message })
          }}
        />
      )}
      {renameTeam && (
        <RenameTeamDialog
          groupId={renameTeam.groupId}
          member={{ sessionId: renameTeam.sessionId, name: renameTeam.name }}
          inGroup={currentMembers.map((m) => ({ sessionId: m.meta.sessionId, name: m.meta.name }))}
          onClose={() => setRenameTeam(null)}
          onDone={(message) => {
            setRenameTeam(null)
            toast.show({ message })
          }}
        />
      )}
      {/* #154 P1-1 群设置：群名 / 群管理角色 / 仓库 / 团队清单（含移除）/ 解散。 */}
      {groupSettingsMeta && (
        <GroupSettingsDialog
          group={groupSettingsMeta}
          personas={personas}
          onClose={() => setGroupSettingsId(null)}
          onSave={saveGroupSettings}
          onRemoveTeam={(m) => removeMemberFrom(groupSettingsMeta.id, m)}
          onDissolve={() => {
            const gid = groupSettingsMeta.id
            const title = groupSettingsMeta.title || ''
            setGroupSettingsId(null)
            deleteThread(gid, title)
          }}
        />
      )}
      {/* key 用 settingsNonce：让「要求跳页」本身成为变化，见 openSettings 上方那段注释。 */}
      {settingsOpen && (
        <Settings
          key={settingsNonce}
          initial={settingsInit}
          onClose={() => setSettingsOpen(false)}
        />
      )}
      {/* 从任务对话标题栏「编辑任务」打开的表单（同管理页）。不显示运行方式：这里是从某个对话进来的，改到别的对话后
          「返回」就会回到那个对话；运行方式到定时任务页里改。 */}
      {editTask && (
        <TaskFormModal
          key={editTask.id}
          task={editTask}
          hideRunMode
          onClose={() => setEditTaskId(null)}
          onSubmit={async (input) => {
            await updateTask({ id: editTask.id, ...input })
            setEditTaskId(null)
            return null
          }}
        />
      )}
    </div>
  )
}

