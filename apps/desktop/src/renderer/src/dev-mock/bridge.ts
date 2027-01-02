/**
 * 纯浏览器里给 `window.deva` 挂一份**假实现**，让真实 renderer 能离开 Electron 跑起来。
 *
 * ## 为什么桩在这个位置
 *
 * renderer 有 200+ 处直接调 `window.deva.<ns>.<method>()`，且全仓 **0 处** `!window.deva` 守卫
 * （见 dev-mock/README 的实测）。逐个调用点加判空不可行，所以唯一不改组件代码的注入点就是
 * **模块级**：在 `main.tsx` 的最前一个 import 里把假对象挂到 `window`，早于任何组件求值。
 *
 * ## 两条硬规则
 *
 * 1. **Electron 里什么都不做。** 判断条件只有 `if (window.deva) return`——真实桥存在就立即退出。
 *    不用 `import.meta.env.DEV`、不用 URL 开关：`window.deva` 在不在天然区分两个环境，零开关。
 *    这同时意味着**打包进生产也不会生效**（Electron 里 window.deva 一定存在）。
 * 2. **首屏方法必须给真实形状，不能给空。** Proxy 兜底返回 `Promise.resolve(null)` 对
 *    「列表为空」是安全的，对「`config.getSync()` 返回 null」就是崩溃/白屏。所以 `config` /
 *    `chat` / `personas` / `tasks` / `profile` / `secrets` / `worktree` 这些挂载即调的部分逐个实现。
 *
 * ## 哪些是「挂载即调」（实测自各 Provider 的 useEffect）
 *
 * ```
 * ThemeProvider   config.getSync().theme            ThemeContext.tsx:26
 *                 window.setOverlaySymbolColor       ThemeContext.tsx:77
 * I18nProvider    config.getSync().locale           i18n.tsx:31
 * ModelsProvider  secrets.list / secrets.available  models.tsx:153
 *                 config.get()                      models.tsx:213
 * ExtensionsProv  skills.onChanged / skills.list    extensions.tsx:238
 *                 mcp.onStatus / mcp.list           extensions.tsx:256
 *                 personas.list                     extensions.tsx:294
 * ProfileProvider profile.get                       profile.tsx:25
 * ChatProvider    chat.listSessions / onEvent       chat.tsx:1421 / :1648
 *                 chat.onSessionsChanged            chat.tsx:1937
 * TaskProvider    tasks.list / tasks.onChanged      tasks.tsx:51 / :57
 * WorktreeProv    worktree.list / onChanged / onSize worktree.tsx:100 / :119 / :133
 * ChatFirstShell  window.onFullScreen / isFullScreen ChatFirstShell.tsx:65 / :66
 *                 tasks.onNavigate                  ChatFirstShell.tsx:422
 * ```
 */
import {
  CONFIG,
  MEMBER_SESSIONS,
  MEMBERS,
  MESSAGES,
  MODELS,
  PERSONAS,
  PROFILE,
  SESSIONS,
  TASKS,
  WORKTREE_SNAPSHOT
} from './data'
import { BOARD_ALL_CARDS, BOARD_META } from './board-data'
import { COMMIT_DEMO, COMMIT_FILES, findDemoCommit } from './board-commits'
import { COMMIT_MANY } from './board-commits-many'
import { isStorageBlocked, NO_STORAGE_NOTE } from './storage'
import { createMemoryMock } from './memory-mock'
import { mockBrief, mockBriefSummaries, mockDoc } from './research-mock'
import { CHAT_MOCK_STORAGE_VERSION, readChatSnapshot, writeChatSnapshot } from './chat-persist'
import {
  addTeamMock,
  createSessionMock,
  deleteSessionMock,
  groupDispatchMock,
  renameSessionMock,
  removeMemberMock,
  renameTeamMock,
  sendMock,
  setArchivedMock,
  setGroupMock,
  setGroupPersonaMock,
  setGroupTeamLimitMock,
  stopMemberMock
} from './group-mock'
import type { ChatMockState } from './group-mock'
/* 「谁是归类」的判据与界面**共用一份**（`board-shared.ts` 的 `hasChildren`）：
   界面按它决定卡进不进列，mock 按它决定拦不拦换列。两边各写一套
   就会出现「mock 允许拖、界面里那张卡不在任何列」这种对不上的现象。 */
import { categoryStatus, hasChildren } from '../redesign/board-shared'
import { BOARD_COLUMN_ORDER, effectiveCardType } from '../../../shared/board-protocol'
import type {
  BoardCardCheck,
  BoardQueueState,
  BoardTestGateState,
  BoardWriteFailure,
  BoardWriteFailureKind
} from '../../../shared/board-protocol'
/* #77 · A9：结项准入与推进门的判定在 `shared/board-gates.ts`（主进程同一份），不再在 mock 里照抄。
   拒绝文案要求与主进程逐字一致，共用同一份才不会再漂。 */
import {
  closeoutGate,
  closedParentMessage,
  evaluateAdvance,
  evaluateAdvanceTargets,
  formatAdvanceBlockReport,
  gatesBetween,
  openChildren
} from '../../../shared/board-gates'
import type { BoardAdvanceGate } from '../../../shared/board-protocol'
import type { GateOpts } from '../../../shared/board-gates'
import { normalizeSourcePrefix, RELEASES_URL, type UpdateState } from '../../../shared/update'
/* #170：原型入口判定与交付卡共用一份（shared/previews.ts），别在 mock 里再抄一遍。 */
import { previewKindOfSource } from '../../../shared/previews'
/* 事项总览的假数据按「一句话事项」协议给出（`shared/items-overview.ts`，主进程 `items:overview`
   的返回形状）：mock 是协议的镜子，不从渲染层 import 类型。 */
import type {
  SentenceCardRef,
  SentenceItem,
  SentenceOverview,
  SentenceSessionRef
} from '../../../shared/items-overview'
/* 变更汇总（#113）的形状：正式协议待主进程落 `shared/release-summary.ts`，
   那之前先借渲染层的临时类型定义（`redesign/release-summary.ts`），字段名与将来 shared 保持一致。 */
import type { ReleaseSummary } from '../redesign/release-summary'

/* ══════════════ 看板持久化（预览态） ══════════════
 *
 * 让用户能在 5173 预览里**持续试用看板**（记真需求），刷新不丢。只在浏览器预览生效：
 * `install.ts` 的 `if (window.deva) return` 保证 Electron 里整段不执行（真实桥存在即退出），
 * 所以 localStorage 逻辑不会漏进真机。
 *
 * 存的是**整个 board 状态**（cards + 自增序号 + 设置），一个键、一次写。理由：
 * 卡片之间无外键约束，单独存增量反而要处理「删了一半」的中间态；整存整取最省心。
 * key 带版本号 `v1`：将来 mock 数据结构大改时，把版本号 +1 即可让旧数据自然失效、
 * 回落种子（不必写迁移）——这也正是「清理测试数据」后旧 key 需要失效的机制。
 * 现状 v8（队列 red 态演示）：`card_req_scope`（#92）加 `claims: sess_preview_1`，
 * 并在 `queueState()` 里为它放一条 `dueAt` 已过期的队列项 —— 让认领胶囊的「卡住」红点态
 * 在 5173 上看得见（此前只有「待处理」橙点一态可验）。
 * 从 v7 ↑ v8，让旧 v7 快照自动失效、回落到含这条新认领关系的新种子。
 *
 * v7（会话内草稿卡确认）：新增 `card_req_26`——`draft:true` 且 `sessionId` 指向
 * `sess_preview_1` 的演示草稿卡，用来验「胶囊出现 → 点开确认窗 → 转正 + 入 claims」。
 * 从 v6 ↑ v7，让旧 v6 快照自动失效、回落到含这张草稿卡的新种子。旧 v6 还含 `card_req_7` 的认领。
 */
/* 17 ↑ 18（Deva-78）：种子加了 `board-groups.ts` 那一批（10 个归类 + 59 张工作项 + 1 张无归类，
   全部由 `sess_preview_1` 认领），另把 `card_req_scope` 挂到 `card_cat_101` 下。
    18 ↑ 19：`card_req_scope` 的 `lastActiveAt` 提到 `NOW - H`（「当前卡」改按它选，见 `RequirementBar.tsx`）。
   19 ↑ 20：认领收窄——`sess_preview_1` 只剩 5 张（3 在办 + 1 待澄清 + 1 结项，另加草稿 #26），
   其余 54 张 + `card_free_1` 改挂 `sess_preview_2`（会话多卡并行：在办 3 / 共 5，结项 #121 不计入也不展示）。
   顺手把 `BOARD_STORAGE_VERSION` 与 key 统一成 20（之前 key 是 v19、常量还停在 18，靠 `v !== 18` 回落）。
   不升的话 5173 里遗留的旧快照会把旧认领关系挡回来。
   20 ↑ 21（#100）：`board-groups.ts` 的种子给几张卡补了 `acceptance`（验收标准），
   不升的话旧快照里没有这个字段，详情里看不到验收标准区块。
   21 ↑ 22（#142）：种子新增极限长文本样例卡 `card_req_longtext`（seq 99），
   不升的话 5173 里遗留的 v21 快照里没有这张卡，长文本样例看不到。
   22 ↑ 23（#222）：种子给 `card_req_7` 与 `card_req_longtext` 补了 `research` 调研指针，
   不升的话旧快照里没有这个字段，调研页签看不到样例。 */
const BOARD_STORAGE_KEY = 'deva:board-mock:v23'
/** 快照版本。与 key 里的版本号一致；`readBoardSnapshot` 也校验它（防手改 key 或旧结构混入）。
 *  本轮从 12 ↑ 13（#36 第十四批收尾）：`card_req_7`（归类）描述里那段 Markdown 任务列表挪到
 *  `card_req_scope`（#92）—— 归类已经没有功能点页签，描述里再挂着四个勾选框，会被读成
 *  「归类怎么还有功能点」。种子内容变了就要升，否则浏览器里的旧快照会继续把它留在归类上。
 *
 *  上一轮 11 ↑ 12：种子给**每一张卡**补了 `cardType`（有子卡的三张是 `'category'`，其余
 *  `'item'`），另加一张无子卡的空归类 `card_req_95`。旧快照里没有 `cardType`，界面按 `'item'`
 *  处理 —— 于是 #7 / #9 / #24 会同时出现在左栏归类组和列里，看着像「归类又混进列了」。 */
const BOARD_STORAGE_VERSION = 23

/* 15 ↑ 16（#58）：种子给 4 张卡补了 `testCommand` / `testCheck`（#11 通过、#13 失败带输出尾部、
   #17 stale-head、#92 stale-command），不升的话旧快照里没有这几个字段，测试命令区不出现。
   16 ↑ 17（#59）：种子没再改，但最近事项总览换了形状（三组 + 徽标改取 `badge`）；
   让 5173 里遗留的 v16 看板快照失效、回落新种子，免得旧数据混在验证里。 */

/** 看板持久化快照的形状。`cards` 是原样存的 boardCards（Record 数组）。 */
interface BoardPersistSnapshot {
  v: number
  cards: Array<Record<string, unknown>>
  lastSeq: number
  settings: Record<string, unknown>
}

/** 种子卡：从 `BOARD_ALL_CARDS` 克隆，并给两张演示卡挂上各自的提交数据（与原逻辑一致）。 */
function seedBoardCards(demoCardId: string, manyCommitsCardId: string): Array<Record<string, unknown>> {
  return BOARD_ALL_CARDS.map((c) =>
    c.id === demoCardId
      ? { ...c, commits: COMMIT_DEMO.map((x) => ({ ...x })) }
      : c.id === manyCommitsCardId
        ? { ...c, commits: COMMIT_MANY.map((x) => ({ ...x })) }
        : { ...c }
  )
}

/* `localStorage` 在空来源 / sandboxed iframe 里碰一下就抛 `SecurityError`：那属于「这个环境没有持久化」，
   按正常回落（内存态 / 种子）处理、不报红字——判法与提示语在 `dev-mock/storage.ts`（看板与会话 mock 共用一份）。 */

/**
 * 读持久化快照。**任何异常都回落 `null`**（调用方据此用种子）：
 * 坏 JSON、版本不符、结构不对——一个坏 localStorage 不能让看板白屏。
 * 结构校验只做到「是不是对象、cards 是不是数组」，深层字段交给消费方各自兜底。
 */
function readBoardSnapshot(): BoardPersistSnapshot | null {
  try {
    const raw = localStorage.getItem(BOARD_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as BoardPersistSnapshot | null
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
      console.error('[board-mock] localStorage 数据结构不对，回落到种子数据', parsed)
      return null
    }
    if (typeof parsed.v !== 'number') {
      console.error('[board-mock] localStorage 缺版本号，回落种子数据')
      return null
    }
    /* 版本不符（如刚清理了测试数据、把 key 升到 v2）→ 丢弃旧快照，回落种子。 */
    if (parsed.v !== BOARD_STORAGE_VERSION) {
      console.error(`[board-mock] localStorage 版本 ${parsed.v} 与当前 ${BOARD_STORAGE_VERSION} 不符，回落种子数据`)
      return null
    }
    return parsed
  } catch (e) {
    if (isStorageBlocked(e)) {
      console.warn(NO_STORAGE_NOTE)
      return null
    }
    console.error('[board-mock] 读取 localStorage 失败（坏 JSON？），回落到种子数据', e)
    return null
  }
}

/** 写持久化快照。`QuotaExceededError` 明确报错，不静默（否则用户以为存上了、其实没存）。 */
function writeBoardSnapshot(snapshot: BoardPersistSnapshot): void {
  try {
    localStorage.setItem(BOARD_STORAGE_KEY, JSON.stringify(snapshot))
  } catch (e) {
    if (isStorageBlocked(e)) {
      // 空来源 / sandboxed：本来就没有持久化，改动只留在内存里（刷新回到种子）
      console.warn(NO_STORAGE_NOTE)
      return
    }
    if (e instanceof DOMException && (e.name === 'QuotaExceededError' || e.code === 22)) {
      console.error('[board-mock] localStorage 容量超限，本次改动未持久化（刷新后会丢）。请清理浏览器 localStorage 或换一个浏览器配置。', e)
    } else {
      console.error('[board-mock] 写 localStorage 失败，本次改动未持久化', e)
    }
  }
}

/** 发起「永不触发」的订阅，返回可用的退订函数（组件在清理时一定会调它）。 */
const noopSub = (): (() => void) => () => {}

/* 「手机版」在预览里的内存状态：`relayUrl` 空串 = 官方中转（与主进程同一语义）。 */
type PhoneMockDevice = {
  id: string
  name: string
  kind?: 'browser' | 'standalone'
  via: 'relay' | 'lan'
  pairedAt: number
  lastSeen?: number
  online: boolean
  push: boolean
}
type PhoneMockState = {
  added: boolean
  enabled: boolean
  lastVia: 'relay' | 'lan'
  relayUrl: string
  lastSelfRelayUrl: string
  links: { relay: { state: string }; lan: { state: string } }
  devices: PhoneMockDevice[]
}
let phoneMock: PhoneMockState = {
  added: true,
  enabled: true,
  lastVia: 'relay',
  relayUrl: '',
  lastSelfRelayUrl: '',
  links: { relay: { state: 'off' }, lan: { state: 'off' } },
  devices: [
    { id: 'mock-phone-relay', name: '预览手机（远程）', kind: 'standalone', via: 'relay', pairedAt: Date.now() - 3_600_000, online: true, push: true },
    { id: 'mock-phone-lan', name: '预览手机（局域网）', kind: 'browser', via: 'lan', pairedAt: Date.now() - 7_200_000, online: false, push: false }
  ]
}
const phoneListeners = new Set<(s: PhoneMockState) => void>()

/**
 * 模拟一点点延迟：同步 resolve 会让「加载中」状态一闪而过，看不到骨架屏。
 * 延迟很短（<=60ms），不拖慢打开速度，只让 loading 分支能被看到。
 */
const delay = <T,>(v: T, ms = 40): Promise<T> =>
  new Promise((r) => setTimeout(() => r(v), ms))

/**
 * 预览态的项目列表（`board.listProjects` / `getProject` 共用）。
 *
 * `default` 必须是第一个：`useBoardProjects` 当前项目不在列表里时回落到 `list[0]`，
 * 而所有演示卡都不写 `projectId`（按协议缺省归 `default`）—— 放第一个才能保证打开预览
 * 仍是「默认项目」、看得到全部演示卡。第二个是 #142 的**超长项目样例**：项目名 ≥60 汉字、
 * `root` 是一条无空格长路径（≥40 字符），验项目选择器 / 卡详情页对长名字与长路径的省略与折行；
 * 判据 `.deva/qa/check-mock-extremes.cjs` 的项目名字段域会量这两个值。它下面没有卡，切过去是空板。
 */
const mockProjects = () => [
  { id: 'default', name: '默认项目', root: null, createdAt: Date.now(), updatedAt: Date.now() },
  {
    id: 'extreme',
    name: '看板二开与上游合并冲突治理专项（冬季第二阶段）：跨端渲染层与主进程密钥轮换、审计追踪与灰度回滚预案，以及移动端窄屏适配、合并冲突治理与回归判据补齐',
    root: 'E:\\deva\\worktrees\\board-extremes-2026-winter-phase-two-and-merge-conflict-governance',
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
]

/**
 * 「卡住」红点那条队列项的 `dueAt`：**模块级常量，装载时定一次，之后不再变**。
 *
 * 为什么不用 `Date.now() - 60000` 现算：`BoardClaimBar` 每 5 秒轮询 `queueState()` 一次，
 * 现算等于让「本该开始的时刻」跟着当前时间往后跑 —— 胶囊上那个「已等 N 分钟」会一路涨上去
 * （实测 6 秒内从 1 分钟跳到 2 分钟）。真机里 `dueAt` 是入队的合并窗口到期时刻，固定不动。
 * 取 30 秒：远超 `BoardClaimBar` 的 `STUCK_GRACE_MS`（5 秒）→ 稳定判红；
 * 而胶囊上那个数走 `Math.ceil((now - dueAt)/60000)`，30 秒 → 显示「已等 1 分钟」，
 * 是最像真机「刚卡住」的说法（90 秒会被 ceil 成 2 分钟，显得夸张）。
 */
const STUCK_SEED_AT = Date.now() - 30_000

/**
 * 列的中文名。真源是 `shared/board-protocol.ts:80` 的 `BOARD_COLUMN_LABEL`，
 * 这里抄一份是为了让 mock 的拒绝文案与主进程逐字一致（`closeoutCard` 的
 * 「只能在『实现中』结项（当前在『待澄清』）」就是拿它拼的）。
 * 主进程改措辞时这里要跟着改 —— 界面上显示的必须和后端给的理由同一个说法。
 */
const COLUMN_LABEL: Record<string, string> = {
  clarify: '待澄清',
  clarified: '澄清确认',
  planned: '方案确认',
  building: '实现中',
  cancel: '已取消'
}

/* ── 事项总览的 9 个情景（#76 事实活动流；`normal` / `empty` / `error` / `long` / `merged` / `stress` 五个真情景，
      `noCache` / `summarizing` / `modelUnavailable` 是去 AI 摘要前的一代名词，现与 `normal` 等价、保留只为旧链接不报错）── */

/** 情景键（localStorage）。**只有 dev-mock 认识它**：产品组件不读 localStorage、不认识情景。 */
export const ITEMS_SCENARIO_KEY = 'dev-mock:items-scenario'

/** 9 个情景：正常 / 空 / 首次无缓存（=正常）/ 生成中（=正常）/ 模型不可用（=正常）/ 读不到 / 超长 / 合并跨组原因 / 极限数据（压测）。 */
export const ITEMS_SCENARIOS = [
  'normal',
  'empty',
  'noCache',
  'summarizing',
  'modelUnavailable',
  'error',
  'long',
  'merged',
  'stress'
] as const
export type ItemsScenario = (typeof ITEMS_SCENARIOS)[number]

const isItemsScenario = (v: string | null): v is ItemsScenario =>
  !!v && (ITEMS_SCENARIOS as readonly string[]).includes(v)

/**
 * 当前情景：URL `?items=<情景>` 优先（切一下顺手写进 localStorage，之后刷新不丢），否则读 localStorage，
 * 都没有就 `normal`（正常数据）。坏值一律回落 `normal`，不让预览白屏。
 *
 * `stress`（极限数据）与 `long`（超长样例）只是拿 `?items=stress` / `?items=long` 手动切进去看的压测情景，
 * 不再是默认——默认态要跟生产同形。
 */
export function readItemsScenario(): ItemsScenario {
  const fromUrl = new URLSearchParams(window.location.search).get('items')
  if (isItemsScenario(fromUrl)) {
    try {
      localStorage.setItem(ITEMS_SCENARIO_KEY, fromUrl)
    } catch {
      /* 空来源 / sandboxed 无 localStorage：本次仍按 URL 情景，只是不记住 */
    }
    return fromUrl
  }
  try {
    const saved = localStorage.getItem(ITEMS_SCENARIO_KEY)
    if (isItemsScenario(saved)) return saved
  } catch (e) {
    // 空来源 / sandboxed 没有 localStorage：不是「情景读坏了」，静默回落默认情景（normal）
    if (isStorageBlocked(e)) return 'normal'
    console.warn('[dev-mock] 读事项总览情景失败，回落默认情景（normal）', e)
  }
  return 'normal'
}

/**
 * 变更汇总（`release:summary`）的假数据 —— 覆盖界面要验的几种形态：
 *
 * - **board**（默认）：有看板数据。四段俱全（功能线 / 半成品 / 新建卡 / 未提交），
 *   功能线里含一条 `cardRef` 指向已删卡（`title=''` → 显示「#N 已不存在」）与一条 `scope` 线（`cardRef=null`）。
 * - **none**（`?release=none`）：没接看板，只出功能线 / 未提交两段；未提交为空（验空段）。
 * - **incomplete**（`?release=incomplete`）：在 board 基础上带未完成归类（#150）：顶部警示块、
 *   事项视图「未完成归类」段（可展开未完成子卡）、功能线 / 半成品上的「所属归类 #N」。
 *
 * 卡片视图的分组（需求 / Bug / 归类）由 `cards[].cardRef.kind` 决定，这里三组都给到。
 */
function readReleaseScenario(): 'board' | 'none' | 'incomplete' {
  try {
    const v = new URLSearchParams(window.location.search).get('release')
    return v === 'none' || v === 'incomplete' ? v : 'board'
  } catch {
    return 'board'
  }
}

function releaseSummaryMock(): ReleaseSummary {
  const now = Date.now()
  const D = 24 * 60 * 60 * 1000
  const ref = (
    cardId: string,
    seq: number,
    title: string,
    kind: 'req' | 'bug' | 'category',
    column: string,
    closedAt: number | null = null
  ): ReleaseSummary['cards'][number]['cardRef'] => ({ cardId, seq, title, kind, column, closedAt })

  const base = { kind: 'tag' as const, name: 'v0.1.18-plus.4', sha: '52e7345', at: now - 3 * D }
  const head = { branch: 'dev', sha: '40067ac8' }

  if (readReleaseScenario() === 'none') {
    return {
      base,
      head,
      ahead: 5,
      cardSource: 'none',
      note: '没接入看板，只能按提交归并；半成品与新建卡无法列出。',
      groups: [
        {
          key: 'scope:proto',
          kind: 'scope',
          title: '原型预览：内置浏览器打开 + 设备预设',
          cardRef: null,
          commits: [
            { sha: '40067ac8', message: '交付原型在内置浏览器打开并加设备预设' },
            { sha: 'b17638b2', message: '新增 PC 原型托管与手机缩放预览' }
          ]
        },
        {
          key: 'scope:misc',
          kind: 'scope',
          title: '杂项：文案与构建',
          cardRef: null,
          commits: [{ sha: '231a63f1', message: '手机端看板归类解散' }]
        }
      ],
      newCards: [],
      cards: [],
      halfDone: [],
      incomplete: [],
      uncommitted: { files: 0, additions: 0, deletions: 0 }
    }
  }

  const summary: ReleaseSummary = {
    base,
    head,
    ahead: 12,
    cardSource: 'board',
    note: '',
    groups: [
      {
        key: 'card:10',
        kind: 'card',
        title: '看板四列的语义与拖拽标记',
        cardRef: ref('card_req_10', 10, '看板四列的语义与拖拽标记', 'req', 'building'),
        commits: [
          /* 提交标题给完整原文（`type(scope): 中文说明 Deva-N / English`）：界面的概括句与提交行
             都由 `release-summary.ts` 的 `parseCommitSubject` 现拆，mock 不预切。 */
          {
            sha: '40067ac8',
            message: 'feat(board): 列滚动条不再挤压卡片 Deva-10 / overlay the column scrollbar'
          },
          { sha: '7e20645a', message: 'fix(board): 拖拽落点指示线 Deva-10 / draw the drop indicator' }
        ]
      },
      {
        key: 'card:21',
        kind: 'card',
        title: '窗口拉窄后空列收窄就不再自愈',
        cardRef: ref('card_bug_21', 21, '窗口拉窄后空列收窄就不再自愈', 'bug', 'clarified'),
        commits: [
          {
            sha: 'b17638b2',
            message: 'fix(board): 空列按容器宽度重算 Deva-21 / recompute empty column width'
          },
          {
            sha: '9c3d4e5f',
            message: 'fix(board): 空列宽度缓存没随容器更新 Deva-21 / stale cached column width'
          }
        ]
      },
      {
        /* 已删卡：cardId 还在、title 为空 → 界面显示「#500 已不存在」、不可点。 */
        key: 'card:500',
        kind: 'card',
        title: '',
        cardRef: ref('card_deleted_500', 500, '', 'req', ''),
        commits: [
          { sha: '231a63f1', message: 'fix: 已删需求的历史提交 Deva-500 / legacy commit of a deleted card' }
        ]
      },
      {
        key: 'scope:misc',
        kind: 'scope',
        title: '杂项：文案与构建',
        cardRef: null,
        commits: [
          { sha: 'a1b2c3d4', message: 'chore: 统一导入失败文案口径 / unify import failure copy' }
        ]
      }
    ],
    newCards: [
      { cardRef: ref('card_req_11', 11, '评论要能标已解决，计数随之减一', 'req', 'clarified'), createdAt: now - 2 * D },
      { cardRef: ref('card_bug_23', 23, '评论提交后计数没有刷新', 'bug', 'clarify'), createdAt: now - 1 * D }
    ],
    cards: [
      {
        cardRef: ref('card_req_10', 10, '看板四列的语义与拖拽标记', 'req', 'building'),
        draft: false,
        commitCount: 2,
        halfDoneReason: ''
      },
      {
        cardRef: ref('card_req_11', 11, '评论要能标已解决，计数随之减一', 'req', 'clarified'),
        draft: false,
        commitCount: 3,
        halfDoneReason: ''
      },
      {
        cardRef: ref('card_req_14', 14, '草稿：看板列表要能按需加载，几千张卡不一次拉完', 'req', 'clarify'),
        draft: true,
        commitCount: 0,
        halfDoneReason: '只拉了首屏，按需加载还没接'
      },
      {
        cardRef: ref('card_bug_21', 21, '窗口拉窄后空列收窄就不再自愈', 'bug', 'clarified'),
        draft: false,
        commitCount: 1,
        halfDoneReason: ''
      },
      {
        cardRef: ref('card_bug_23', 23, '评论提交后计数没有刷新', 'bug', 'clarify'),
        draft: true,
        commitCount: 0,
        halfDoneReason: ''
      },
      {
        /* 归类卡（cardType='category'）：卡片视图单列一组。 */
        cardRef: ref('card_req_9', 9, '新工作区要能选起点分支，别默认从主目录分叉', 'category', 'building'),
        draft: false,
        commitCount: 4,
        halfDoneReason: ''
      },
      {
        cardRef: ref('card_bug_24', 24, '主目录有未提交文件时，新工作区提示没有说明改动会留在哪', 'category', 'planned', now - 4 * D),
        draft: false,
        commitCount: 2,
        halfDoneReason: ''
      }
    ],
    halfDone: [ref('card_req_14', 14, '草稿：看板列表要能按需加载，几千张卡不一次拉完', 'req', 'clarify')],
    incomplete: [],
    uncommitted: { files: 3, additions: 42, deletions: 8 }
  }

  if (readReleaseScenario() === 'incomplete') {
    /* 未完成归类（#150）：**多归类、多子卡**（「未完成子卡很多时」的验收形态）。
       3 个归类 `#101` / `#103` / `#107`。数字与子卡清单**从种子 `BOARD_ALL_CARDS` 现算**
       （与左栏 `categoryStatus(childrenOf)` 同一批在册子卡、同口径），不再手填；改了 board mock 也不会漂。
       子卡取自 board mock 的 `board-groups.ts` 与 `board-data.ts`（#101 另有 `card_req_scope` #92），
       点警示 / 展开后的条目能落到卡详情并显示同一标题。 */
    /* 与 `board.list()` 同一份数据：有持久化快照就用快照（预览里拖过 / 结过项之后左栏读的是它），
       否则用种子。不读内存里的 `boardCards`——那是另一个闭包里的变量，这里取不到。 */
    const all = (readBoardSnapshot()?.cards ?? BOARD_ALL_CARDS) as unknown as Array<Record<string, unknown>>
    summary.incomplete = ['card_cat_101', 'card_cat_103', 'card_cat_107'].flatMap((id) => {
      const cat = all.find((c) => c.id === id)
      if (!cat) return []
      /* 与 `board.list()` 同范围：未结项、未进回收站；已结项子卡不算在册（左栏同口径）。 */
      const kids = all.filter((c) => c.parentId === id && !c.closedAt && !c.discardedAt)
      const st = categoryStatus(kids as never)
      const open = openChildren(id, all as never) as unknown as Array<Record<string, unknown>>
      return [
        {
          category: ref(
            String(cat.id),
            Number(cat.seq),
            String(cat.title),
            'category',
            String(cat.column ?? 'clarify')
          ),
          delivered: st.delivered,
          dropped: st.dropped,
          shelved: st.shelved,
          open: open.map((k) =>
            ref(
              String(k.id),
              Number(k.seq),
              String(k.title),
              (k.kind as 'req' | 'bug' | 'category') ?? 'req',
              String(k.column ?? 'clarify')
            )
          ),
          stage: st.stage
        }
      ]
    })
    /* 功能线与半成品各挂一条所属归类（`parentSeq`），验单卡上的「所属归类 #N」；
       两条线挂在两个不同归类上（#101 / #103），三条归类都出现在警示块。 */
    const first = summary.groups[0]
    if (first?.cardRef) first.cardRef = { ...first.cardRef, parentSeq: 101 }
    summary.halfDone = summary.halfDone.map((r) => (r.seq === 14 ? { ...r, parentSeq: 103 } : r))
  }

  return summary
}

/**
 * 事项总览的假数据（`items:overview`）：按第 #76 定稿的「事实活动流」形状给（`shared/items-overview.ts`）。
 *
 * 卡与会话 id 都取自 `board-data.ts` / `data.ts` 里真实存在的（点一行能落到卡详情 / 切到会话）。
 * 各情景验什么：
 *  - `normal`（**#76 定稿口径**）：三档摆齐——「正在做」4 条（2 条在跑 + 1 张实现中的卡 + 1 张方案确认的卡）、
 *    「准备做」9 条（8 张近几天新建的待澄清卡，带 `createdDaysAgo`，按创建时间倒序 + 1 条带清单的会话）、
 *    「已完成」3 条。原来的「等你回答」那条整条删了（等用户回答的条目不进列表，停靠区已有入口）。
 *  - `empty`：`items: []` → 空态（与「读不到」是两回事）；
 *  - `noCache` / `summarizing` / `modelUnavailable`：去 AI 摘要后协议里没有 `summary` / `sentence`，
 *    这三个旧情景与 `normal` 相同（情景键照留，旧的 URL / localStorage 不报错）；
 *  - `error`：`items.overview()` 直接 reject（见 `items` 命名空间）→ 读不到 + 重试；
 *  - `long`：超长文本样例——超长卡标题（`card_req_longtitle`）+ 超长会话标题 + 8 张卡 6 个会话的展开区
 *    （折行与「还有 N 条」）；
 *  - `merged`：**一条已合并的事项**，`reasons` 同时含不同组的原因（`building` + `closed` + `member`），
 *    验展开区「其他原因」按 token 本地化，不露裸 token（`closed` / `member` 不得显示成英文）。
 */
function itemsOverviewMock(): SentenceOverview {
  const now = Date.now()
  const WINDOW_DAYS = 7

  /** `createdDaysAgo` 是协议字段（#76 定稿）：主进程按卡的实际创建时间填，mock 里不传就按今天（0）。 */
  const cardRef = (
    id: string,
    seq: number,
    title: string,
    column: SentenceCardRef['column'],
    d: number,
    created?: number
  ): SentenceCardRef => ({
    id,
    seq,
    title,
    column,
    activityDaysAgo: d,
    createdDaysAgo: created ?? 0
  })

  const sessionRef = (id: string, title: string, d: number): SentenceSessionRef => ({
    id,
    title,
    activityDaysAgo: d
  })

  const scenario = readItemsScenario()

  if (scenario === 'empty') {
    return { at: now, windowDays: WINDOW_DAYS, badge: 0, items: [] }
  }

  /*
   * ── #76 定稿三档（用户原话）：
   *  正在做（最上面）：已动工的——在跑会话置顶，其余按最近活动倒序（实现中 / 方案确认的卡）；
   *  准备做（第二段）：最近几天新创建、还没动工的卡（待澄清 / 澄清确认）与待办清单，按创建时间倒序；
   *  已完成（最底，默认折叠）：结项 / 完成了的。
   * 「等你处理」一档与等用户回答的条目（`ask` 这类）整条不进列表——停靠区已有入口。
   * `state` 就是这三组（`doing` / `prep` / `done`）；去 AI 摘要后协议里没有 `sentence` / `summary`。
   */
  const prepCard = (
    id: string,
    seq: number,
    title: string,
    column: SentenceCardRef['column'],
    d: number,
    createdDaysAgo: number
  ): SentenceItem => ({
    key: `item:${id}`,
    state: 'prep',
    reason: column,
    reasons: [column],
    cards: [cardRef(id, seq, title, column, d, createdDaysAgo)],
    sessions: [],
    daysAgo: d
  })

  const normalItems: SentenceItem[] = [
    /* ── 正在做：在跑（`running`）的两条置顶——屏幕上唯一「此刻在动」的。 ──────────────── */
    {
      key: 'item:board-columns',
      state: 'doing',
      reason: 'running',
      reasons: ['running', 'todos'],
      cards: [cardRef('card_req_10', 10, '看板四列的语义与拖拽标记', 'building', 1, 2)],
      sessions: [sessionRef('mem_preview_a', '界面', 0)],
      daysAgo: 0
    },
    {
      key: 'item:import-columns',
      state: 'doing',
      reason: 'running',
      reasons: ['running'],
      cards: [
        cardRef('card_req_scope', 92, '导入面板的失败原因分三列显示', 'building', 0, 1),
        cardRef('card_req_detail', 93, '看板卡面标签最多显示两个，其余折成 +N', 'building', 1, 3)
      ],
      sessions: [sessionRef('sess_preview_5', '决策卡三形态预览', 0)],
      daysAgo: 0
    },
    /* 正在做但没在跑：已动工的两张卡（实现中 / 方案确认），按最近活动倒序。 */
    {
      key: 'item:workspace-start',
      state: 'doing',
      reason: 'building',
      reasons: ['building'],
      cards: [cardRef('card_req_9', 9, '新工作区要能选起点分支，别默认从主目录分叉', 'building', 2, 5)],
      sessions: [sessionRef('sess_preview_2', '新工作区选择器的起点', 1)],
      daysAgo: 1
    },
    {
      key: 'item:retry-keyring',
      state: 'doing',
      reason: 'planned',
      reasons: ['planned'],
      cards: [cardRef('card_req_8', 8, '导入时密钥库损坏要能重试，而不是整批放弃', 'planned', 2, 4)],
      sessions: [],
      daysAgo: 2
    },
    /* ── 准备做：近几天新创建、还没动工的卡（按创建时间倒序：最新建的在上）。 ─────────────── */
    prepCard('card_req_14', 14, '草稿：看板列表要能按需加载，几千张卡不一次拉完', 'clarify', 0, 0),
    prepCard('card_req_15', 15, '记忆归纳期间被改动时不要覆盖用户的手改', 'clarify', 1, 1),
    prepCard('card_req_26', 26, 'AI 提案：会话内确认后把草稿转正', 'clarify', 1, 1),
    prepCard('card_req_17', 17, '备份页的竖排卡片改成设置行结构', 'clarify', 2, 2),
    prepCard('card_req_18', 18, '看板设置里的列宽改了之后，刷新会回到默认值', 'clarify', 2, 2),
    prepCard('card_req_19', 19, '卡详情里改完优先级，卡面要立刻跟着变', 'clarify', 3, 3),
    prepCard('card_bug_22', 22, '看板草稿卡会串到另一张板上', 'clarify', 3, 3),
    prepCard('card_bug_23', 23, '评论提交后计数没有刷新', 'clarify', 4, 4),
    /* 带待办清单的会话（没有卡，也就没有创建时间）：排在准备做最后，按最近活动倒序。 */
    {
      key: 'item:backend-todos',
      state: 'prep',
      reason: 'todos',
      reasons: ['todos'],
      cards: [],
      sessions: [sessionRef('mem_preview_b', '后端', 2)],
      daysAgo: 2
    },
    /* ── 已完成（默认折在底部，铁底）。 ─────────────────────────────────────────────── */
    {
      key: 'item:lazy-list',
      state: 'done',
      reason: 'closed',
      reasons: ['closed'],
      cards: [cardRef('card_req_closed', 62, '会话列表按需加载（已结项）', 'building', 0)],
      sessions: [],
      daysAgo: 0
    },
    {
      key: 'item:task-history',
      state: 'done',
      reason: 'todos',
      reasons: ['todos', 'member'],
      cards: [],
      sessions: [sessionRef('sess_preview_3', '定时任务的运行历史', 1)],
      daysAgo: 1
    },
    {
      key: 'item:qa-check',
      state: 'done',
      reason: 'member',
      reasons: ['member'],
      cards: [],
      sessions: [sessionRef('mem_preview_qa', '测试', 0)],
      daysAgo: 0
    }
  ]

  /* 徽标口径（#76 定稿）：与主进程同一行代码——`badge = 合并后 state === 'doing' 的条数`。 */
  const badgeOf = (items: SentenceItem[]): number => items.filter((i) => i.state === 'doing').length

  /* `noCache` / `summarizing` / `modelUnavailable` 三个旧情景（一句话生成态）去 AI 摘要后与 `normal`
     没有差别，落到底部同一个返回；情景键照留，旧的 URL / localStorage 不报错。 */

  if (scenario === 'long') {
    const longItem: SentenceItem = {
      key: 'item:long',
      state: 'doing',
      reason: 'building',
      reasons: ['building'],
      cards: [
        /* 第一张卡是超长标题卡（`board-data.ts` 的 `card_req_longtitle`，100+ 字）：行标题取自
           第一张卡，超长样例要落在**真会被渲染的那个字段**上。 */
        cardRef('card_req_longtitle', 27, '窗口在 1280 宽以下时，把每一列单独收起之后再点列头的折叠按钮恢复，整块看板会横向抖动一下，而且刚才收起的那一列宽度不会回到收起之前的数值，得手动再拖一次才行', 'clarify', 0, 4),
        cardRef('card_req_scope', 92, '导入面板的失败原因分三列显示', 'building', 0),
        cardRef('card_req_7', 7, '失败文案统一改写为规范用语', 'planned', 1),
        cardRef('card_req_8', 8, '导入时密钥库损坏要能重试，而不是整批放弃', 'planned', 2),
        cardRef('card_req_9', 9, '新工作区要能选起点分支，别默认从主目录分叉', 'building', 0),
        cardRef('card_req_10', 10, '看板四列的语义与拖拽标记', 'building', 1),
        cardRef('card_req_11', 11, '评论要能标已解决，计数随之减一', 'clarified', 2),
        cardRef('card_req_13', 13, '定时任务的运行历史只留最近 50 条', 'clarified', 2),
        cardRef('card_req_14', 14, '草稿：看板列表要能按需加载，几千张卡不一次拉完', 'clarify', 1)
      ],
      sessions: [
        sessionRef('sess_preview_longtitle', '把导入面板的失败原因按密钥文件、会话文件与看板快照分成三列显示，同时把重复写了两遍文件名的提示语收成一句，并统一「无法 + 动词」的正式句式', 0),
        sessionRef('sess_preview_1', '把导入失败文案统一口径', 0),
        sessionRef('sess_preview_2', '新工作区选择器的起点', 1),
        sessionRef('sess_preview_5', '决策卡三形态预览', 0),
        sessionRef('mem_preview_a', '界面', 0),
        sessionRef('mem_preview_b', '后端', 1),
        sessionRef('mem_preview_docs', '文档', 0)
      ],
      daysAgo: 0
    }
    const items = [longItem, ...normalItems.slice(0, 2)]
    return { at: now, windowDays: WINDOW_DAYS, badge: badgeOf(items), items }
  }

  if (scenario === 'merged') {
    /*
     * 主进程 `mergeItems` 之后的真实形态：一张已结项的父卡（done / closed）与它下面还在做的子卡
     * （doing / building）共享同一张卡 → 合成一条，状态取最紧急 doing、原因全留（跨组：
     * `building` 来自 doing，`closed` / `member` 来自 done）。行上 `reasons[0]` = building（实现中），
     * 展开区「其他原因」= closed / member —— 必须显示成「已结项 / 成员已交差」，不能露裸 token。
     * mock 不跑主进程的合并逻辑，所以这里直接给合并后的形状（这条就是给合并 UI 用的）。
     */
    const mergedItem: SentenceItem = {
      key: 'merge:card_req_scope+card_req_7+session:mem_preview_a',
      state: 'doing',
      reason: 'building',
      reasons: ['building', 'closed', 'member'],
      cards: [
        cardRef('card_req_scope', 92, '导入面板的失败原因分三列显示', 'building', 0),
        cardRef('card_req_7', 7, '失败文案统一改写为规范用语', 'planned', 1)
      ],
      sessions: [sessionRef('mem_preview_a', '界面', 0)],
      daysAgo: 0
    }
    const items = [mergedItem, ...normalItems.slice(0, 2)]
    return { at: now, windowDays: WINDOW_DAYS, badge: badgeOf(items), items }
  }

  if (scenario === 'stress') {
    /*
     * 极限数据（#76 压测，用户要看「占满整个面板还要溢出」）：正在做 200（在跑 5 + 实现中/方案确认 195）、
     * 准备做 40（创建时间 0~6 天、长中文 100+ 字 / 无空格长英文单词 / 短标题混排）、已完成 15。
     * 验的是：徽标两位数不撑坏、面板只在外层 `.cf-list` 滚、无段内滚动条、长标题不压到右侧箭头、
     * 「还有 N 条」一次展开全出。id 是合成的（`card_stress_*` / `sess_stress_*`），压测只看版式，
     * 点进去没有对应卡 / 会话。
     */
    const LONG_CN =
      '窗口在 1280 宽以下时，把每一列单独收起之后再点列头的折叠按钮恢复，整块看板会横向抖动一下，而且刚才收起的那一列宽度不会回到收起之前的数值，得手动再拖一次才行'
    const LONG_EN =
      'IncomprehensibilitiesSupercalifragilisticexpialidociousAntidisestablishmentarianism'
    const PREP_TITLES = [
      /* 100+ 字中文超长标题 */
      LONG_CN,
      /* 无空格长英文单词 */
      LONG_EN,
      /* 长英文单词夹在中文里 */
      `修复 ${LONG_EN} 导致的重复提交提示`,
      '短标题',
      '把导入失败提示统一成「无法 + 动词」的句式并补齐主语',
      '看板设置里的列宽改了之后，刷新会回到默认值',
      'AI 提案：会话内确认后把草稿转正',
      '备份页的竖排卡片改成设置行结构',
      `长串一体化标识编号 ${'A1B2C3D4E5F6G7H8I9J0'.repeat(3)} 需要整行容纳`,
      '卡详情里改完优先级，卡面要立刻跟着变'
    ]
    const DOING_TAILS = [
      '把看板列头折叠按钮恢复后的列宽记住',
      '导入失败提示按密钥库与会话文件分列',
      '定时任务运行历史只留最近 50 条',
      '成员交差回流开关的三态菜单'
    ]
    const DONE_TITLES = [
      '会话列表按需加载（已结项）',
      '评论提交后计数没有刷新（已结项）',
      '看板四列的语义与拖拽标记（已结项）',
      '草稿转正确认后立刻落到看板（已结项）',
      '设置页的竖排卡片改成设置行结构（已结项）'
    ]

    const stressItems: SentenceItem[] = []
    /* 正在做 200：前 5 条在跑（含长标题），其余 195 条为实现中 / 方案确认的卡。
       超长样例只留前两条（i=0 长中文、i=1 长英文夹中文），其余用短标题循环，免得 200 条全是超长串。 */
    for (let i = 0; i < 200; i++) {
      const running = i < 5
      const column: SentenceCardRef['column'] = running || i % 2 === 0 ? 'building' : 'planned'
      const title =
        i === 0
          ? LONG_CN
          : i === 1
            ? `长英文单词 ${LONG_EN}`
            : i < 5
              ? `在跑任务 ${i + 1}：${DOING_TAILS[i % DOING_TAILS.length]}`
              : `正在做的卡 ${i + 1}：${DOING_TAILS[i % DOING_TAILS.length]}`
      stressItems.push({
        key: `item:stress-doing-${i}`,
        state: 'doing',
        reason: running ? 'running' : column,
        reasons: running ? ['running', column] : [column],
        cards: [cardRef(`card_stress_d${i}`, 200 + i, title, column, i % 5, 10 + i)],
        sessions: running
          ? [
              sessionRef(
                `sess_stress_${i}`,
                i === 0 ? `${LONG_CN}` : `在跑的会话 ${i + 1}`,
                i % 3
              )
            ]
          : [],
        daysAgo: i % 5
      })
    }
    /* 准备做 40：创建时间 0~6 天（`Math.floor(i / 6)` 恰好铺满 0..6），标题长短混排。 */
    for (let i = 0; i < 40; i++) {
      const created = Math.floor(i / 6)
      const column: SentenceCardRef['column'] = i % 2 === 0 ? 'clarify' : 'clarified'
      const title = PREP_TITLES[i % PREP_TITLES.length]
      stressItems.push(prepCard(`card_stress_p${i}`, 300 + i, title, column, created, created))
    }
    /* 已完成 15：三种 done 原因（`closed` / `todos` + `member` / `member`）混排，卡与会话交替。 */
    for (let i = 0; i < 15; i++) {
      const kind = i % 3
      const reasons = kind === 0 ? ['closed'] : kind === 1 ? ['todos', 'member'] : ['member']
      const title = DONE_TITLES[i % DONE_TITLES.length]
      stressItems.push({
        key: `item:stress-done-${i}`,
        state: 'done',
        reason: reasons[0],
        reasons,
        cards: i % 2 === 0 ? [cardRef(`card_stress_x${i}`, 500 + i, title, 'building', i % 4)] : [],
        sessions: i % 2 === 1 ? [sessionRef(`sess_stress_done_${i}`, title, i % 4)] : [],
        daysAgo: i % 4
      })
    }
    return { at: now, windowDays: WINDOW_DAYS, badge: badgeOf(stressItems), items: stressItems }
  }

  return { at: now, windowDays: WINDOW_DAYS, badge: badgeOf(normalItems), items: normalItems }
}

/** 假桥。命名空间与方法的形状照 `preload/index.ts:678` 的 `api`，返回类型照各自真实声明。 */
function createMockApi(): Record<string, unknown> {
  /** #195 预览用：每次点「导出日志」给不同的保存路径，便于连点两次验证成功态会刷新。 */
  let exportCount = 0
  /* 配置是唯一一份「跨调用保持」的状态：config.set 写进来，config.getSync 读得到，
     否则改主题/语言后界面会立刻弹回，看起来像坏了。
     **跨刷新也要保持**（与真实主进程写 config.json 一致）：主题、语言、左栏宽度 / 收起态都是用户偏好，
     刷新就丢会让人以为「改了没生效」。落 localStorage，读到坏数据就回落种子。
     v2：旧键里的 models.providers 是历史回写（全 disabled、无模型），会遮住 CONFIG 里
     新配的可用模型；升版本号让新种子生效。旧键保留不删。 */
  /* v4：模型总览的预览需要多家服务商（正常 / 长名 / 缺密钥各一家）与一个真实默认模型。
     旧键里 `models` 整段会盖掉新种子（v3 只有一家 DeepSeek、且 `activeModelId` 为 null）——
     与 v2 同理由，升版本号让新种子生效，旧键保留不删。 */
  const CONFIG_STORAGE_KEY = 'deva:config-mock:v4'
  const readConfig = (): Record<string, unknown> => {
    try {
      const raw = localStorage.getItem(CONFIG_STORAGE_KEY)
      if (!raw) return { ...CONFIG }
      const parsed = JSON.parse(raw) as Record<string, unknown>
      return parsed && typeof parsed === 'object' ? { ...CONFIG, ...parsed } : { ...CONFIG }
    } catch (e) {
      // 空来源 / sandboxed 没有 localStorage：按「无持久化」正常回落种子配置，不报错
      if (isStorageBlocked(e)) {
        console.warn(NO_STORAGE_NOTE)
        return { ...CONFIG }
      }
      console.error('[board-mock] 读取 config localStorage 失败（坏 JSON？），回落到种子配置', e)
      return { ...CONFIG }
    }
  }
  let config: Record<string, unknown> = readConfig()

  /* 看板也是可变的：拖列、确认草稿、加评论都要真的改掉，否则界面点完弹回原位，
     看不出来交互到底通没通。数据在 dev-mock/board-data.ts。 */
  /* 把演示提交挂到第一张卡上：覆盖三种 `source` 与「有包 / 无包」。
     只挂一张——提交区是详情页里的区块，卡面上不显示，多挂几张也没有额外界面状态可验。
     另外给 `card_req_14` 挂 20 条（W1 边界「多」）：验长列表的滚动与按包分组。
     **card_req_9 不挂了**——它是结项 AI 候选演示的卡，要保留自己在 board-data 里那几条
     真实提交（带包与来源），好让候选从真实留痕抽出来。 */
  const demoCardId = BOARD_ALL_CARDS[0]?.id
  const manyCommitsCardId = 'card_req_14'
  /**
   * 新评论 / 新决策的 id 计数器。
   *
   * **必须自增，不能用 `Date.now()` 当唯一后缀**：实测同一毫秒内连加 4 条评论时
   * `cm_mock_${Date.now()}` 生成的全部相同，于是 `setCommentResolved(cardId, id)`
   * 按 id 一查改中 4 条——界面上点一条「标已解决」，4 条一起折叠。
   * 真后端用 `randomUUID()` 不会有这个问题，但预览态跑的就是这份桥，必须自洽。
   */
  let mockSeq = 0
  const nextMockId = (prefix: string): string => `${prefix}_${(mockSeq += 1)}`
  /* 初始状态：**先读 localStorage**，读不到 / 坏掉 / 版本不符再回落种子（见 `readBoardSnapshot`）。
     设置与序号也一样从快照恢复，否则刷新后自增序号会跳回、设置会重置。 */
  const persisted = readBoardSnapshot()
  let boardCards: Array<Record<string, unknown>> =
    persisted?.cards ?? seedBoardCards(demoCardId, manyCommitsCardId)
  const boardSubs = new Set<() => void>()
  /*
   * 写盘失败状态（#152，预览态）：真机是主进程 `board-write-state.ts` 的模块级状态
   * + `taskboard:write-failure-changed` 推送。预览里没有真实写盘冲突，所以由
   * `__previewWriteFailure(kind)` 直接设 / 清，用来演示提示条与「重新载入看板」按钮。
   *
   * 三种 kind 对应主进程的 `BoardWriteFailureKind`（文案照主进程 `board-merge.ts` 的口径）：
   *   conflict / io / load-failed；传 `null` 或不传 = 恢复到正常（推 null）。
   * 初始值读 URL `?writeFailure=conflict|io|load-failed`（判据 / 预览直接看那条提示条）。
   */
  const writeFailureSubs = new Set<(s: BoardWriteFailure | null) => void>()
  const writeFailureSample = (kind: BoardWriteFailureKind): BoardWriteFailure => {
    if (kind === 'conflict') {
      return {
        kind,
        /** 照主进程冲突文案（冲突卡号 / 盘上那份保留 / 重新载入看板恢复）的骨架：一条真实的长句。 */
        message:
          '检测到外部写入与本次改动冲突：卡片 #7「滚动跟随时不要抢用户的手动位置」的标题已被别的进程改过，两边改的是同一张卡，无法自动合并。本次没有写入 board.json，盘上那份原样保留。点「重新载入看板」可以按盘上的内容重新载入（内存里尚未保存的改动会丢失），之后就能正常写入。',
        at: Date.now()
      }
    }
    if (kind === 'io') {
      return {
        kind,
        message: '无法写入 board.json：文件被其他程序占用或没有写权限。本次改动只在内存里，没有存到磁盘。释放占用或修好权限后点「重新载入看板」；在此之前不要关闭应用，否则这次改动会丢失。',
        at: Date.now()
      }
    }
    return {
      kind,
      message: '读取 board.json 失败：文件内容不是合法的 JSON，已把原文件改名保留（board.json.corrupt-<时间戳>），写盘被拦住以免覆盖。修好文件后点「重新载入看板」。',
      at: Date.now()
    }
  }
  const readWriteFailureScenario = (): BoardWriteFailureKind | null => {
    try {
      const v = new URLSearchParams(window.location.search).get('writeFailure')
      return v === 'conflict' || v === 'io' || v === 'load-failed' ? v : null
    } catch {
      return null
    }
  }
  let writeFailureState: BoardWriteFailure | null = (() => {
    const k = readWriteFailureScenario()
    return k ? writeFailureSample(k) : null
  })()
  const pushWriteFailure = (next?: BoardWriteFailureKind | null): BoardWriteFailure | null => {
    writeFailureState = next ? writeFailureSample(next) : null
    writeFailureSubs.forEach((f) => f(writeFailureState))
    return writeFailureState
  }
  /*
   * 队列状态订阅（预览态）：真机走主进程 `board-comments-queue.ts` 的 60ms 合批广播
   * （`taskboard:queue-changed`，载荷与 `queueState()` 同形）→ preload 的 `board.onQueueChanged`。
   * 预览里队列不会自己变，`board.__previewQueueChanged(entries?)` 改快照并推一次，
   * 用来验「订阅之后靠推送更新，不用等 5 秒轮询」。`queueState()` 与推送读同一份快照。
   */
  const queueSubs = new Set<(s: BoardQueueState) => void>()
  const seedQueueSnapshot = (): BoardQueueState => ({
    entries: [
      { sessionId: 'sess_preview_1', cardId: 'card_req_7', comments: 1, dueAt: Date.now() + 600000 },
      /* 30 秒前已到期：远超 `STUCK_GRACE_MS`（5 秒）→ 稳定判红，又不会让「已等 N 分钟」看起来夸张。 */
      { sessionId: 'sess_preview_1', cardId: 'card_req_scope', comments: 2, dueAt: STUCK_SEED_AT }
    ]
  })
  let queueSnapshot: BoardQueueState = seedQueueSnapshot()
  const pushQueueChanged = (next?: BoardQueueState): BoardQueueState => {
    queueSnapshot = next ?? seedQueueSnapshot()
    queueSubs.forEach((f) => f(queueSnapshot))
    return queueSnapshot
  }
  /*
   * 「接收预览版更新」与检查更新（#155，预览态）：真机是主进程 `updater.ts` 的模块级 state（`update:state`
   * 推送）+ `update:set-accept-preview`。这里只照最小一份，不演完整状态机：
   *  - `acceptPreview` 是每个 phase 都带的状态字段，默认关；`setAcceptPreview(v)` 改它并推一次 `onState`
   *    （同主进程 `syncAcceptPreview`：下载中 / 已下好只换开关值、不动 phase；其余 phase 旧候选作废，回 idle）。
   *  - `check()` 的结果受开关影响：关时只出正式版（预览里就是「已是最新版本」），开时能查到预览版（`available`）。
   *  - 不做持久化：刷新预览回到默认关（真机写 config.json）。
   *  - #285 下载与取消：`download()` 在 `mode === 'auto'`（Windows 安装版的应用内下载）时演一段进度
   *    （25% 一档推到 `downloaded`），`cancel()` 打断它并把状态推回 `idle`（与主进程 `update:cancel` 同口径）；
   *    预览的候选是 `manual`（浏览器下载），所以要看下载中 / 失败态用 `__previewUpdate(...)` 直接摆状态。
   */
  let updateState: UpdateState = { phase: 'idle', acceptPreview: false }
  const updateSubs = new Set<(s: UpdateState) => void>()
  const pushUpdateState = (next: UpdateState): void => {
    updateState = next
    updateSubs.forEach((f) => f(updateState))
  }
  /* #285 预览态的下载演出：定时器只留一个，重复 download / cancel 先清旧的。 */
  let updateDownloadTimer: number | null = null
  const stopUpdateDownload = (): void => {
    if (updateDownloadTimer !== null) {
      window.clearInterval(updateDownloadTimer)
      updateDownloadTimer = null
    }
  }
  const downloadUpdateMock = (): Promise<void> => {
    if (updateState.phase !== 'available') return Promise.resolve()
    const { release, mode, acceptPreview } = updateState
    if (mode !== 'auto') return Promise.resolve()
    stopUpdateDownload()
    pushUpdateState({ phase: 'downloading', release, percent: 0, acceptPreview })
    updateDownloadTimer = window.setInterval(() => {
      if (updateState.phase !== 'downloading') {
        stopUpdateDownload()
        return
      }
      const percent = Math.min(100, updateState.percent + 25)
      if (percent >= 100) {
        stopUpdateDownload()
        pushUpdateState({ phase: 'downloaded', release, acceptPreview })
      } else {
        pushUpdateState({ ...updateState, percent })
      }
    }, 400)
    return Promise.resolve()
  }
  const cancelUpdateMock = (): Promise<void> => {
    stopUpdateDownload()
    if (updateState.phase === 'downloading') {
      pushUpdateState({ phase: 'idle', acceptPreview: updateState.acceptPreview })
    }
    return Promise.resolve()
  }
  const applyAcceptPreview = (next: boolean): boolean => {
    if (updateState.acceptPreview === next) return true
    if (updateState.phase === 'downloading' || updateState.phase === 'downloaded') {
      pushUpdateState({ ...updateState, acceptPreview: next })
    } else {
      pushUpdateState({ phase: 'idle', acceptPreview: next })
    }
    return true
  }
  /*
   * 更新源前缀（#158 / #277，预览态）：真机是 config.json 的 `update.mirrorUrl`，走 `update:get-mirror` /
   * `update:set-mirror`。这里与主进程共用 shared/update.ts 的 `normalizeSourcePrefix`（同一份纯逻辑，不另写）：
   *  - 去首尾空白、无协议前缀补 `https://`、去末尾斜杠；空串 = 未配置（清除，改用预置源）；
   *  - 补完不是合法 http(s) URL → 返回 false 且不改当前值；
   *  - 与当前值相同短路返回 true（不写盘）。
   * 初值给一条**超长无空格前缀**（≥ 40 字符）：既是 `.deva/qa/check-mock-extremes.cjs` 的 `update.mirrorUrl`
   * 输入框超长样例，也是首选源那行 host 省略的超长样例（首选源显示的就是它的 host）。不做持久化：
   * 刷新预览回到这条初值。
   */
  let updateMirror =
    'https://update-mirror-with-a-very-long-hostname-for-extreme-length-check-1234567890.example.com/update'
  /** 预览的缺省前缀（上面这条）：`getSources` 用它区分「还是缺省前缀」与「用户自己存过前缀」。 */
  const UPDATE_MIRROR_DEFAULT = updateMirror
  /* 地址规范化与主进程共用 `shared/update.ts` 的 `normalizeSourcePrefix`（同一份纯逻辑，mock 直接 import，不再复刻）。 */
  const setMirrorMock = (v: unknown): boolean => {
    const next = normalizeSourcePrefix(v)
    if (next === null) return false
    if (next === updateMirror) return true
    updateMirror = next
    return true
  }
  /*
   * 更新源前缀 / 预置公共代理 / 测速结果（#277，预览态）：真机是 config.json 的 `update.mirrorUrl`、
   * `update.usePresetProxies` 与主进程 update-sources 的测速缓存（`update:get-sources` 等，主进程另写）。
   * 这里只照状态化一份，能切换：
   *  - 公共代理开关默认关（同主进程缺省），`setPresetProxies(v)` 改它（非布尔回 false、不改值）；
   *  - `getSources()` 的**候选集合与主进程 `getSourcesReport` 同一口径**：feed 侧是自定义前缀（若配置）+ 预置
   *    自建 feed `https://120.46.60.188`（自定义前缀就是它时去重；前缀留空时也照样有它）。**feed 侧有一条缓存
   *    条目（yml 判活通过就落条目，不要求测到速）→ 检查不走 GitHub 分支，代理用不上、不列**；只有 feed 侧
   *    没有缓存条目（`cold` 态）才列已启用的三条预置公共代理（以及自定义代理前缀）。GitHub 直连
   *    （`RELEASES_URL`，kind `'github'`）恒列。**按吞吐降序取第一条为首选**（同主进程「吞吐降序、TTFB 平手」）。
   *  - 测速口径（同主进程）：`speedBps` / `ttfbMs` / `measuredAt` 只给有新鲜测速的行，过期条目与下载成功占位
   *    一律 null（旧速不留）；`chosen` 只标在新鲜测速里最快的行，或占位态里上次下载成功的预置 feed（lastGood）。
   *    测速假数据：用户自己存过的前缀 1.5 MB/s、缺省前缀（超长 host 那条）1 MB/s、预置 feed 256 KB/s、
   *    公共代理 2 MB/s / 1.5 MB/s / 1 MB/s（wget.la 最快）、GitHub 直连没测（null）。
   *  - `__previewUpdateSources(next)` 直接改 getSources 的结果（传一条 `chosen: true` 但 `measuredAt: null`
   *    的候选，或传 `{ sources: [] }`，都看「未测速」态；传 null 恢复默认）；`__previewUpdateSourcesMode(mode)`
   *    切合成口径的四种态：`'fresh'`（缺省：feed 类有 TTL 内测速、标 chosen）、`'expired'`（测速全过期：
   *    三字段全 null、一条 chosen 都没有）、`'placeholder'`（只有下载成功占位：三字段全 null、chosen 在预置
   *    feed 上）、`'cold'`（feed 侧没有缓存条目：feed 行全 null，开了代理才列代理行并带测速、首选最快代理）。
   *    默认态按前缀 / 开关现拼，不持久化：刷新预览回到默认。
   */
  let usePresetProxiesMock = false
  let updateSourcesOverride: { sources: Array<Record<string, unknown>> } | null = null
  type UpdateSourcesMockMode = 'fresh' | 'expired' | 'placeholder' | 'cold'
  let updateSourcesModeMock: UpdateSourcesMockMode = 'fresh'
  /** 与主进程 update-sources.ts 的 PRESET_FEED / PRESET_GITHUB_PROXIES 同一组值（预览用，含测速假数据）。 */
  const UPDATE_PRESET_FEED = 'https://120.46.60.188'
  const UPDATE_PRESET_PROXIES: Array<[string, number]> = [
    ['https://wget.la', 2097152],
    ['https://gh-proxy.org', 1572864],
    ['https://gh-proxy.com', 1048576]
  ]
  const buildUpdateSources = (): { sources: Array<Record<string, unknown>> } => {
    const mode = updateSourcesModeMock
    const measuredAt = Date.now() - 60000
    const rows: Array<Record<string, unknown>> = []
    /** 加一行候选；`fresh` = 该行有 TTL 内的测速值（没有的话三个测速字段全是 null，旧值不留）。 */
    const add = (
      prefix: string,
      kind: 'feed' | 'proxy' | 'github',
      speedBps: number | null,
      ttfbMs: number | null,
      fresh: boolean
    ): void => {
      if (!prefix || rows.some((r) => r.prefix === prefix)) return
      const measured = fresh && speedBps !== null
      rows.push({
        prefix,
        kind,
        speedBps: measured ? speedBps : null,
        ttfbMs: measured ? ttfbMs : null,
        chosen: false,
        measuredAt: measured ? measuredAt : null
      })
    }
    const isPresetProxy = UPDATE_PRESET_PROXIES.some(([p]) => p === updateMirror)
    const isDefault = updateMirror === UPDATE_MIRROR_DEFAULT
    // feed 侧候选：`cold` 态没有缓存条目（探测没跑过 / 都没通过），其余三态都有条目——过期条目也算「有条目」
    const feedFresh = mode === 'fresh'
    if (updateMirror && !isPresetProxy) add(updateMirror, 'feed', isDefault ? 1048576 : 1572864, isDefault ? 420 : 78, feedFresh)
    if (updateMirror !== UPDATE_PRESET_FEED) add(UPDATE_PRESET_FEED, 'feed', 262144, 92, feedFresh)
    /*
     * 同主进程 `feedReachable = rows.some(r => r.entry)`：feed 侧有缓存条目 → 检查直接收口、不走 GitHub 分支，
     * 代理用不上、不列（`cold` 态才有代理行）。代理行的测速只在 `cold` 态给（刚探测完的假数据），其余态没有。
     */
    const feedReachable = mode !== 'cold'
    if (!feedReachable) {
      if (updateMirror && isPresetProxy) add(updateMirror, 'proxy', 1572864, 78, true)
      if (usePresetProxiesMock) {
        for (const [i, [prefix, speedBps]] of UPDATE_PRESET_PROXIES.entries())
          add(prefix, 'proxy', speedBps, 110 + i * 25, true)
      }
    }
    add(RELEASES_URL, 'github', null, null, false)
    /*
     * 首选（同主进程 `ranked.find(r => r.fresh) ?? ranked.find(r => r.lastGood)`）：有新鲜测速的行取吞吐第一；
     * 没有就只在占位态标上次下载成功的预置 feed；过期态 / 冷缓存且代理没测速时不标 chosen（界面写「未测速」）。
     */
    const freshRows = rows.filter((r) => r.measuredAt !== null)
    if (freshRows.length) {
      let best = freshRows[0]
      for (const r of freshRows.slice(1)) {
        if ((Number(r.speedBps) || -1) > (Number(best.speedBps) || -1)) best = r
      }
      best.chosen = true
    } else if (mode === 'placeholder') {
      const row = rows.find((r) => r.prefix === UPDATE_PRESET_FEED) ?? rows[0]
      if (row) row.chosen = true
    }
    return { sources: rows }
  }
  const setPresetProxiesMock = (v: unknown): boolean => {
    if (typeof v !== 'boolean') return false
    usePresetProxiesMock = v
    return true
  }
  /*
   * 镜像自带的版本说明正文（#158 收尾）：真机是 `<镜像>/notes/<版本>.md` 的 Markdown 原文，只在候选来自
   * 更新镜像时才有（来自 GitHub 时 release 没有 notes，界面只给 pageUrl 链接）。这里给一段带标题、列表与
   * 一条**超长行**（无空格长串 ≥ 40 字符，供 check-mock-extremes 的 `update.releaseNotes` 文本域量折行）的样例；
   * 只有填了更新镜像（`updateMirror` 非空）时才挂到 release 上——清空镜像保存后再检查，就是「没有 notes」那一态。
   */
  const UPDATE_NOTES_MOCK = `## 更新内容

- 设置 › 关于新增「更新镜像地址」：留空直连 GitHub，填了先走镜像、失败再回落 GitHub
- 镜像源下载更新时直接显示版本说明正文，不再只能点 GitHub 的更新说明链接

完整变更日志：https://github.com/luceln/deva/releases/tag/v0.1.19-preview.1/very-long-changelog-path-without-any-space-1234567890
`
  const checkUpdateMock = (): Promise<void> => {
    if (
      updateState.phase === 'checking' ||
      updateState.phase === 'downloading' ||
      updateState.phase === 'downloaded'
    )
      return Promise.resolve()
    const acceptPreview = updateState.acceptPreview
    /* 发起检查时就记下有没有镜像：中途改镜像地址不影响这一轮结果（同主进程的 checkSeq 口径）。 */
    const hasMirror = updateMirror !== ''
    pushUpdateState({ phase: 'checking', acceptPreview })
    window.setTimeout(() => {
      /* 发起检查后开关变了 / 中途换了 phase：这份结果按主进程的 checkSeq 口径作废，不覆盖 state。 */
      if (updateState.phase !== 'checking' || updateState.acceptPreview !== acceptPreview) return
      if (!acceptPreview) {
        pushUpdateState({ phase: 'latest', acceptPreview })
        return
      }
      pushUpdateState({
        phase: 'available',
        acceptPreview,
        release: {
          version: '0.1.19-preview.1',
          pageUrl: `${RELEASES_URL}/tag/v0.1.19-preview.1`,
          /* 同主进程：只有候选来自更新镜像时才带 notes；没填镜像（GitHub 候选）就不带这个字段。 */
          ...(hasMirror ? { notes: UPDATE_NOTES_MOCK } : {})
        },
        /* 预览版走手动下载：界面给出更新说明链接与安装说明，不演 Windows 增量更新那一路。 */
        mode: 'manual',
        file: null
      })
    }, 300)
    return Promise.resolve()
  }
  /* 会话事件订阅：预览态复刻主进程 `chat:event` 广播。当前只服务「结项卡重新分析」的两段演出
     （① 打回分析中 ② 重跑完成回填），其余场景仍无推送。 */
  const chatEventSubs = new Set<(payload: { sessionId: string; event: unknown }) => void>()
  /** #224 预览种子只推一次（订阅可能多次挂上）。 */
  let seededProgress = false
  /** 预览里「回合进行中插入」的待送达消息（键 = 会话 id）；`__previewDeliverInserts` 清空它验「已读」。 */
  const pendingInsertMock = new Map<string, Array<{ text: string; attachments: string[] }>>()
  const chatEmit = (payload: { sessionId: string; event: unknown }): void => {
    chatEventSubs.forEach((f) => f(payload))
  }
  /* #144：主会话 `sess_preview_5` 里「成员会话 `mem_preview_a`」仍待确认的一张联网调研卡（reqresearch）。
     默认就有一条，打开预览点成员会话的「界面」等待胶囊即可看到卡片；同意 / 取消走 resolveReq 后置空
     并广播 `card_resolved(card:'req')`，主会话等待区随 pendingMemberReqs 刷新撤下它。 */
  const MEMBER_RESEARCH_ID = 'reqresearch_member_preview_1'
  let pendingMemberResearch: {
    sid: string
    memberName: string
    block: Record<string, unknown>
  } | null = {
    sid: 'mem_preview_a',
    memberName: '界面',
    block: {
      kind: 'reqresearch',
      id: MEMBER_RESEARCH_ID,
      query: '成员会话里的联网调研审批卡，主会话能不能直接看到并处置',
      found: '本地代码与 notes 已查到 #106 的联网门与 #144 的主会话投影',
      gaps: ['上游 req-research 的真实响应格式', '知识库条目的引用写法'],
      queries: ['req-research response schema', 'knowledge brief web citation format'],
      maxRounds: 2,
      status: 'pending'
    }
  }
  /* `config:changed` 的订阅者（`config.onChanged` 注册进来）。见 config 命名空间的注释：
     只有 `__externalChange` 会往里 emit，`set` 不 emit —— 与真实主进程「不广播自己写的盘」一致。 */
  const configSubs = new Set<(p: { keys: string[]; source: 'import' | 'external' }) => void>()
  /* 已配置密钥的 providerId。空集合 = 预览里所有服务商都是「未配置密钥」。
     外部写入用 `secrets.__externalAdd` 模拟，models store 靠窗口重新获得焦点时补读。

     **预览给三家种子密钥**（preview / anthropic / qwen）：模型总览的候选里要有能选的模型，
     否则一整列都是「这个服务商还没填密钥」，看不出表格本身长什么样。
     `google` 与旧的 `deepseek` 故意不给 —— 一个演示「服务商在、密钥没填」的失效原因，
     一个演示候选里「列出来但不可选」的写法。 */
  const secretIds = new Set<string>(['preview', 'anthropic', 'qwen'])
  /* 预览态会话清单的**可变副本**：模型总览换模型要真的改掉（否则点完弹回旧值，看不出通没通）。
     与 messages 同法，深拷贝种子。 */
  /* 预览态的会话清单与消息：**可变的**，用户在预览里做的事（新建团队群 / 加入团队 / 转为团队群 /
     改名 / 归档 / 删除 / 发消息）都真的改它们，并落 localStorage（`chat-persist.ts`）——刷新后还在。
     读到坏快照 / 版本不符就回落种子。改了 `data.ts` 的会话或消息种子时，把 `CHAT_MOCK_STORAGE_VERSION`
     与 key 一起 +1，旧快照自然失效、新种子生效（不必让用户清缓存）。 */
  const persistedChat = readChatSnapshot()
  const mockSessions: Array<Record<string, unknown>> = persistedChat?.sessions ?? [
    /* 成员名单挂在主对话上（`ChatSessionMeta.members`）——模型总览按它列出「主对话 + 每位成员」。 */
    { ...SESSIONS[0], members: MEMBERS },
    ...SESSIONS.slice(1).map((s) => ({ ...s })),
    ...MEMBER_SESSIONS.map((s) => ({ ...s }))
  ]
  /**
   * 模型引用能不能用 —— 与主进程 `model-availability.ts` 的**分类口径**一致（只做预览够用的四种）：
   * missing（服务商或模型不在配置里）/ disabled（服务商停用）/ model-disabled（模型停用）/ nokey（服务商没密钥）。
   * malformed 也需要：老数据里可能是手改的 `" p:m "` 这种。
   *
   * 为什么不复用渲染层的 `findActive`：那是按 store 的 providers 找到模型对象，判不出
   * 「服务商停用」和「密钥没填」两类不同出路。这里按 config 判，恰好是主进程读的同一份配置。
   */
  const availabilityOf = (
    ref: string
  ): { ok: boolean; kind?: 'malformed' | 'missing' | 'disabled' | 'model-disabled' | 'nokey' } => {
    if (!ref) return { ok: true }
    const trimmed = ref.trim()
    const at = trimmed.indexOf(':')
    if (at <= 0 || at === trimmed.length - 1) return { ok: false, kind: 'malformed' }
    const pid = trimmed.slice(0, at)
    const mid = trimmed.slice(at + 1)
    const models = config.models as { providers?: Array<Record<string, unknown>> } | undefined
    const providers = models?.providers ?? []
    const p = providers.find((x) => x.id === pid)
    if (!p) return { ok: false, kind: 'missing' }
    if (p.enabled === false) return { ok: false, kind: 'disabled' }
    const m = (p.models as Array<Record<string, unknown>> | undefined)?.find((x) => x.id === mid)
    if (!m) return { ok: false, kind: 'missing' }
    if (m.enabled === false) return { ok: false, kind: 'model-disabled' }
    if (p.apiHost && !secretIds.has(pid)) return { ok: false, kind: 'nokey' }
    return { ok: true }
  }
  /** 会话变更订阅（`chat.onSessionsChanged`）。真主进程每次改会话属性都广播，渲染层据此重拉清单。 */
  const sessionSubs = new Set<() => void>()
  /** 只失败一次的会话（演示「部分成功 + 重试」用，见 `chat.setModel`）。 */
  const failedOnce = new Set<string>()
  /** 授权开关「写失败一次」的演示位：`__previewAutonomyFailOnce()` 置位，下次 Set 回 ok:false。 */
  let autonomyFailOnce = false
  /* #201 成员交差回流开关的预览态两份值：全局默认（出厂 true）与「写失败一次」演示位。
     会话级那一份直接挂在 mockSessions 行上（`row.memberWakeReport`，undefined = 跟随全局）。 */
  let wakeReportDefault = true
  let wakeReportFailOnce = false
  const publishSessions = (): void => {
    sessionSubs.forEach((f) => f())
  }
  /** 授权开关读写定位到的会话行（预览态就是 mockSessions 里那一条）。 */
  const autonomyRow = (mainId: string): Record<string, unknown> | undefined =>
    mockSessions.find((x) => x.id === mainId)

  /* 预览态会话消息的**可变副本**：重新分析要就地清空/回填结项卡四组，`loadSession` 需反映最新内容。
     深拷贝自 data.ts 的 MESSAGES（只读种子），避免直接改种子污染下次刷新；有持久化快照时用快照。 */
  const messages: Record<string, unknown[]> =
    persistedChat?.messages ?? JSON.parse(JSON.stringify(MESSAGES))
  /** 会话 / 团队群写操作的落盘：整份快照一次写（同看板）。 */
  const persistChat = (): void =>
    writeChatSnapshot({ v: CHAT_MOCK_STORAGE_VERSION, sessions: mockSessions, messages })
  /** 交给 `group-mock.ts` 的可变状态（新建 / 加入团队 / 发消息等写操作都走它，改完即落盘 + 广播）。 */
  const chatState: ChatMockState = {
    sessions: mockSessions,
    messages,
    nextId: nextMockId,
    persist: persistChat,
    publish: publishSessions,
    emit: chatEmit,
    now: () => Date.now(),
    /* 团队的后台任务回读数（`__previewTeamTasks` 摆），停团队时按它给「N/M 已停」回执。 */
    teamTasks: {}
  }
  /* 种子里两位团队的工作副本目录 → 分支名（`worktree:list` 的 `branch` 字段，界面拿它当标签显示）。
     之后在预览里「加入团队」新建的团队由 `group-mock` 直接写 `branch`，不在表里。 */
  const TEAM_BRANCHES: Record<string, string> = {
    'e:\\deva-worktrees\\deva-team-ui': 'team/ui',
    'e:\\deva-worktrees\\deva-team-api': 'team/api'
  }
  /** 预览里被「清理工作副本」删掉的路径（`worktree:list` 不再返回它们，界面上的分支标签随之消失）。 */
  const removedWt = new Set<string>()
  /** 按会话的 `focusRoot` 现拼 `WorktreeListItem`（形状见 shared/worktree-protocol.ts 的 `WorktreeListItem`）。 */
  const worktreeItems = (): Array<Record<string, unknown>> => {
    const out: Array<Record<string, unknown>> = []
    for (const s of mockSessions) {
      if (typeof s.focusRoot !== 'string' || !s.focusRoot) continue
      const path = s.focusRoot
      const branch = typeof s.branch === 'string' && s.branch ? s.branch : TEAM_BRANCHES[path.toLowerCase()]
      if (!branch) continue
      out.push({
        path,
        compareKey: path.toLowerCase(),
        repoRoot: typeof s.repoRoot === 'string' ? s.repoRoot : 'E:\\deva',
        branch,
        baseSha: '4f2c9a1b0d3e5f6a7b8c9d0e1f2a3b4c5d6e7f80',
        baseLabel: 'dev',
        targetBranch: 'dev',
        createdAt: s.createdAt,
        state: 'ok',
        deps: 'skipped',
        sessionCount: 1,
        independentSessionCount: 1,
        sizeBytes: 12451840,
        lockHolder: null,
        dirtyCount: 0,
        mergeInProgress: null,
        mergeGate: { mayMerge: true },
        insideRoot: true
      })
    }
    return out
  }
  /* 工作区根目录（设置 › 工作区 的「根目录」行）：种子里的工作副本都在 `E:\deva-worktrees` 下。 */
  const WT_DEFAULT_ROOT = 'C:\\Users\\preview-user\\.deva-plus\\worktrees'
  let wtRootView = { root: 'E:\\deva-worktrees', isDefault: false, defaultRoot: WT_DEFAULT_ROOT }
  /* 把某个会话里指定 `toolUseId` 的结项卡四组替换成给定值（并清 error）。重新分析的两段演出用。 */
  const patchCloseoutGroups = (
    sid: string,
    toolUseId: string,
    groups: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }
  ): void => {
    const block = findAssistantBlock(sid, toolUseId, 'reqcloseout')
    if (block) {
      block.groups = { ...groups }
      delete block.error
    }
  }
  /** 在会话的 assistant 消息里按 `id`（toolUseId）找块；可选要求 `kind` 匹配。 */
  const findAssistantBlock = (
    sid: string,
    toolUseId: string,
    kind?: string
  ): Record<string, unknown> | undefined => {
    const list = messages[sid] ?? []
    for (const m of list as Array<{ role?: string; blocks?: Array<Record<string, unknown>> }>) {
      if (m?.role !== 'assistant' || !Array.isArray(m.blocks)) continue
      const b = m.blocks.find(
        (x) => x && (x as { id?: string }).id === toolUseId && (!kind || (x as { kind?: string }).kind === kind)
      )
      if (b) return b as Record<string, unknown>
    }
    return undefined
  }

  /* ══════════ #170 交付卡「重新登记」演练场 ══════════
   *
   * 真主进程里 `deliverables:inspect` 对原型入口会自动尝试托管登记（`autoHostDeliveredPreview`），
   * 失败时只当普通文件、不带 `preview`；`previews:ensure` 是手动重登入口。mock 里给同一形状：
   *   · `registeredPreviews` 预置一份「已登记」的 PC 原型（`pc-registered`）→ 交付卡上它是原型行；
   *   · 另两条原型入口（手机 / PC）**没登记** → 显示「重新登记」；
   *   · `previews.ensure` 默认成功并把登记写进这份表，再 `inspect` 就能带 `preview`（「查看原型」出现）；
   *     带 `?deliverPreview=fail` 打开预览时 ensure 回 `ok:false`（照主进程产物缺失的提示文案），
   *     验失败时行内红字显示 `message`。
   * 只在浏览器预览生效（`install.ts` 的 `if (window.deva) return` 保证 Electron 里不挂）。 */
  const PREVIEW_FAIL =
    typeof window !== 'undefined' &&
    (() => {
      try {
        return new URLSearchParams(window.location.search).get('deliverPreview') === 'fail'
      } catch {
        return false
      }
    })()
  interface MockPreviewReg {
    id: string
    kind: 'mobile' | 'pc'
    source: string
  }
  const registeredPreviews = new Map<string, MockPreviewReg>()
  const previewKey = (sid: string, source: string): string => `${sid}\u0000${source}`
  registeredPreviews.set(
    previewKey('sess_preview_deliver', 'E:\\deva\\demo\\pc-registered\\out\\pc-preview\\index.html'),
    { id: 'pc', kind: 'pc', source: 'E:\\deva\\demo\\pc-registered\\out\\pc-preview\\index.html' }
  )
  /** `deliverables:inspect` 的假实现：从会话里那次 present_files 的路径现算 `DeliverableInfo[]`。 */
  const deliverableInfos = (sid: string, toolUseId: string): Array<Record<string, unknown>> => {
    const block = findAssistantBlock(sid, toolUseId, 'tool')
    const paths = (block?.args as { paths?: unknown } | undefined)?.paths
    if (!Array.isArray(paths)) return []
    return (paths as unknown[])
      .filter((p): p is string => typeof p === 'string' && p !== '')
      .map((p) => {
        const cut = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
        const name = p.slice(cut + 1)
        const reg = previewKindOfSource(p) ? registeredPreviews.get(previewKey(sid, p)) : undefined
        const info: Record<string, unknown> = {
          path: p,
          name,
          dir: p.slice(0, Math.max(cut, 0)),
          size: name.endsWith('.md') ? 1234 : 48213,
          openable: true
        }
        if (reg) {
          info.preview = {
            id: reg.id,
            kind: reg.kind,
            path: p,
            localUrl: `http://127.0.0.1:17800/preview/${sid}/${reg.id}/`,
            lanUrl: null
          }
        }
        return info
      })
  }
  /* 看板设置：3 个开关 + 3 个设置项。默认值与 board-data.ts 的 BOARD_META 无关，
     是界面自己的偏好，所以写在这里。首次为默认，之后随快照持久化。 */
  const DEFAULT_SETTINGS: Record<string, unknown> = {
    showDrafts: true, //  草稿卡是否显示（关掉时草稿从列里消失，计数也跟着变）
    autoConfirm: false, // 拖到最后一列时自动确认（关掉则保持「手工改列，未确认」）
    columnWidth: '240', // 列宽：'200' | '240' | '280'
    defaultKind: 'all' // 默认打开哪块板：all（需求与 Bug 一起）/ req / bug
  }
  let boardSettings: Record<string, unknown> = persisted?.settings ?? { ...DEFAULT_SETTINGS }
  /* 序号：真实 nextSeq() 是 lastSeq += 1（board.ts:180），删卡不复用。
         不能用「lastSeq + cards.length」——那会随卡数跳号，和主进程对不上。 */
  let lastSeq = typeof persisted?.lastSeq === 'number' ? persisted.lastSeq : Number(BOARD_META.lastSeq)

  /* **单点写回**：所有 `boardCards` / `lastSeq` / `boardSettings` 的变更路径都必须经过这里
     （`boardCards` 每处赋值后面紧跟 `okCard()` 或 `notifyBoard()`，已 grep 核实无遗漏）。
     在这里统一落 localStorage，比逐个改那 20+ 处赋值省事且不会漏。 */
  const persist = (): void => writeBoardSnapshot({ v: BOARD_STORAGE_VERSION, cards: boardCards, lastSeq, settings: boardSettings })
  const notifyBoard = (): void => {
    persist()
    boardSubs.forEach((f) => f())
  }
  const okCard = (card: unknown) => {
    notifyBoard()
    return { ok: true as const, card }
  }
  const cardById = (id: string) => boardCards.find((c) => c.id === id)
  /**
   * 父子互锁（#150）：工作项的归属归类已结项时返回拒绝结果，否则 null。
   * 谓词与文案取自 `shared/board-gates.ts` 的 `closedParentMessage`（主进程 `board-child.ts` 同一份），
   * 这里只做「查归类 → 走共享函数 → 包成拒绝结果」。
   */
  const closedParentReject = (c: Record<string, unknown>) => {
    const parent = typeof c.parentId === 'string' ? cardById(c.parentId) : undefined
    const message = closedParentMessage(c as never, parent as never)
    if (!message) return null
    return { ok: false as const, reason: 'invalid' as const, message, card: c }
  }
  /* #57 误挂纠正的预览数据：一条能真的迁（确认后改 mock 卡并广播），一条确认会被拒（演示失败路径）。
     形状照 `main/services/board-correction.ts` 的 `BoardCorrectionProposal`。预览态不按 sessionId 过滤，
     这样无论打开哪个会话都看得到这两条（真机按会话过滤）。 */
  const mockCorrections: Array<{
    proposalId: string
    sessionId: string
    createdAt: number
    reason?: string
    source: { cardId: string }
    target: { cardId: string }
    records: Array<{ kind: 'comment' | 'decision' | 'verification' | 'milestone' | 'commit'; recordId: string }>
    appliedAt?: number
  }> = [
    {
      proposalId: 'corr_preview_migrate',
      sessionId: 'sess_preview_1',
      createdAt: Date.now() - 60_000,
      reason: '这两条是 #8 的验收与里程碑，被误记到了 #7',
      source: { cardId: 'card_req_7' },
      target: { cardId: 'card_req_8' },
      records: [
        { kind: 'milestone', recordId: 'ms_7_1' },
        { kind: 'verification', recordId: 'vf_7_1' }
      ]
    },
    {
      proposalId: 'corr_preview_reject',
      sessionId: 'sess_preview_1',
      createdAt: Date.now() - 30_000,
      reason: '这条验收挂在 #9，但目标卡看着像 #8',
      source: { cardId: 'card_req_9' },
      target: { cardId: 'card_req_8' },
      records: [{ kind: 'verification', recordId: 'vf_9_1' }]
    }
  ]
  /* 记录种类 → 卡上的数组字段（照 `board-correction.ts` 的 `pushRecord` / `dropRecord`）。 */
  const CORRECTION_ARRAY: Record<string, string> = {
    comment: 'comments',
    decision: 'decisions',
    verification: 'verifications',
    milestone: 'milestones',
    commit: 'commits'
  }
  const correctionIdOf = (kind: string, item: Record<string, unknown>): string =>
    kind === 'commit' ? String(item.sha ?? '') : String(item.id ?? '')

  /** 与界面 / 主进程同一条有效类型判据：显式 `cardType` 优先，老数据缺省时看有无子卡。 */
  const effectiveTypeOf = (card: Record<string, unknown>): 'category' | 'item' =>
    effectiveCardType(card as { cardType?: 'category' | 'item' }, hasChildren(card, boardCards))

  /** 有效项目 id：空按主进程 `DEFAULT_PROJECT_ID`（`'default'`）口径。 */
  const projectOf = (card: Record<string, unknown>): string =>
    typeof card.projectId === 'string' && card.projectId.trim() ? card.projectId.trim() : 'default'

  /*
   * 结项准入（`closeoutGate`）与推进门（`evaluateGate` / `gatesBetween` / `evaluateAdvanceTargets` /
   * `evaluateAdvance` / `formatAdvanceBlockReport`）**直接用 shared 里那一份**（#77 · A9）：
   * 之前这里整段照抄主进程（带 `jscpd:ignore`），现在判定只有 `shared/board-gates.ts` 一个源头——
   * 主进程与预览的拒绝文案因此是同一条（判据 `check-board-conversation-sync.cjs`）。
   * `formatAdvanceBlockReport` 直接 import，别的几个也是。
   */

  /*
   * 门的档位开关（#100）：真机缺省 `antiHandroll.level=off`，`gateOpts()` 给出
   * `{ requireAcceptance: false, requireFailFirst: false }`（`main/services/quality-guard.ts:54`）。
   * 预览照这个形状钉住同一组字段名（`GateOpts` 就这两个键），不然预览会拦真机不拦的推列 / 结项，
   * 等于「预览测的是另一套行为」。
   * **要让预览演「门真的会拦」，把 mock config 的 `antiHandroll.level` 写成 `standard`
   * 并让这里跟着读档位**，不要改这里的常量猜——那是两套口径漂移的起点。
   */
  const MOCK_GATE_OPTS: GateOpts = { requireAcceptance: false, requireFailFirst: false }


  /* ── #58 测试门（只读视图，mock 用卡上已有字段按主进程 `evaluateTestGate` 的判定顺序模拟） ──
     判定顺序与 `board-gates.ts` 的 `evaluateTestGate` 同口径：
     缺检查 → 命令变了 → HEAD 变了 → 失败 / 超时 / 未能执行；全过才是 passed。
     HEAD 用模块级常量（预览态没有 git）：卡上的 `testCheck.headSha` 与它比对即得出 expired。 */
  const MOCK_HEAD = 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d'
  const MOCK_DEFAULT_TEST_TIMEOUT_MS = 120_000
  const mockTestTimeoutOf = (card: Record<string, unknown>): number => {
    const v = card.testTimeoutMs
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return MOCK_DEFAULT_TEST_TIMEOUT_MS
    return Math.min(600_000, Math.max(100, Math.round(v)))
  }
  const mockTestGateState = (card: Record<string, unknown>): BoardTestGateState => {
    const command = typeof card.testCommand === 'string' ? card.testCommand.trim() : ''
    const timeoutMs = mockTestTimeoutOf(card)
    const check =
      card.testCheck && typeof card.testCheck === 'object'
        ? (card.testCheck as BoardCardCheck)
        : null
    const gate: BoardTestGateState['gate'] = (() => {
      if (!command) return { ok: true, reason: 'not-configured', message: '' }
      if (!check)
        return {
          ok: false,
          reason: 'missing',
          message: `配置了测试命令 \`${command}\`，但这张卡还没有跑过测试。挂提交或结项时服务层会自动执行一次。`
        }
      if (String(check.command ?? '').trim() !== command)
        return { ok: false, reason: 'stale-command', message: `测试命令已改（当前 \`${command}\`），那次结果已过期。` }
      if ((check.headSha ?? null) !== MOCK_HEAD)
        return { ok: false, reason: 'stale-head', message: 'HEAD 已变化，那次测试结果已过期。' }
      if (check.timedOut === true) return { ok: false, reason: 'timeout', message: '测试命令超时被终止。' }
      if (check.error) return { ok: false, reason: 'spawn-error', message: String(check.error) }
      if (check.ok !== true || check.exitCode !== 0)
        return { ok: false, reason: 'failed', message: `测试未通过（退出码 ${check.exitCode === null ? '无' : String(check.exitCode)}）。` }
      return { ok: true, reason: 'passed', message: '' }
    })()
    return { configured: !!command, command, timeoutMs, lastCheck: check, gate }
  }

  /**
   * 写一条**提交评论**（一级或二级）。两条通道（`addCommitComment` / `addCommitReply`）
   * 共用这一份实现：真实主进程里也是一条链路，只是 preload 目前只暴露了不带 parentId 的那个。
   *
   * 归一规则与卡评论（`addComment`）同口径：`parentId` 必须指向**这次提交下**存在的评论；
   * 指向二级时挂到它的一级父（两层封顶）；二级不承载 `resolved`。
   */
  const writeCommitComment = (
    cardId: string,
    sha: string,
    body: string,
    parentId?: string
  ): Promise<{ ok: boolean; card?: unknown; reason?: string; message?: string }> => {
    const cur = cardById(cardId)
    if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
    const list = (cur.commits as Array<Record<string, unknown>>) ?? []
    const target = list.find((c) => String(c.sha) === sha)
    if (!target) return Promise.resolve({ ok: false as const, reason: 'not-found' })
    const thread = ((target.comments as Array<Record<string, unknown>>) ?? []).slice()
    let normalized: string | undefined
    if (parentId) {
      const parent = thread.find((x) => x.id === parentId)
      if (!parent) {
        return Promise.resolve({
          ok: false as const,
          reason: 'invalid',
          message: '要回复的那条评论不存在（或不属于这次提交）'
        })
      }
      normalized = parent.parentId ? String(parent.parentId) : String(parent.id)
    }
    const at = Date.now()
    const nextList = list.map((c) =>
      String(c.sha) === sha
        ? {
            ...c,
            comments: [
              ...thread,
              {
                id: nextMockId('cc'),
                /* 与卡评论同一套作者口径：本机用户固定 `'user'`，界面据此判人/AI。
                   预览态没有 AI 在提交上留言，所以这里不造 AI 评论。 */
                authorId: 'user',
                author: '本机用户',
                body,
                createdAt: at,
                ...(normalized ? { parentId: normalized } : {})
              }
            ]
          }
        : c
    )
    const next = { ...cur, commits: nextList, updatedAt: at }
    boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
    return Promise.resolve(okCard(next) as { ok: boolean; card?: unknown })
  }
  /**
   * 查一张卡里的一条评论，返回 `{ card, list, target }`；任一层找不到就返回 `null`。
   *
   * **抽出来的理由**：`setCommentResolved` 与 `removeComment` 的前半段完全相同
   * （查卡 → 空返回 not-found → 查评论 → 空返回 not-found），
   * 各自照抄一遍会被 jscpd 判成新重复（实测就判了）。
   */
  function findComment(cardId: string, commentId: string) {
    const card = cardById(cardId)
    if (!card) return null
    const list = (card.comments as Array<Record<string, unknown>>) ?? []
    const target = list.find((x) => x.id === commentId)
    if (!target) return null
    return { card, list, target }
  }
  /**
   * 改一条**一级**评论上的布尔标记（`resolved` / `blocking` 共用这一份）。
   * 二级回复不承载这两个状态 → `invalid`；`message` 由调用方给，说清拒的是哪一个。
   */
  const setRootCommentFlag = (
    cardId: string,
    commentId: string,
    field: 'resolved' | 'blocking',
    value: boolean,
    message: string
  ) => {
    const found = findComment(cardId, commentId)
    if (!found) return Promise.resolve({ ok: false as const, reason: 'not-found' })
    const { card: cur, list, target } = found
    if (target.parentId) return Promise.resolve({ ok: false as const, reason: 'invalid', message })
    const at = Date.now()
    const next = {
      ...cur,
      comments: list.map((x) => (x.id === commentId ? { ...x, [field]: value === true } : x)),
      updatedAt: at
    }
    boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
    return Promise.resolve(okCard(next as never))
  }
  /**
   * 按 id 就地更新一张卡：算新对象、写回列表、广播、返回写结果。
   *
   * 决策那一组写操作（改状态 / 改层级 / 删一条）的骨架完全一样，只有「列表怎么变」不同，
   * 所以把那一段作为入参传进来。**只替换这一张卡**，其余卡对象引用保持不变
   * （界面按 `id` 做浅比较，整体重造会让所有卡重渲染）。
   *
   * `mutate` 返回 `null` 表示「这条记录不存在」，转成 `not-found` 写结果——
   * 不能靠抛异常：那会变成未捕获的 rejected promise，界面拿不到 `ok:false`。
   */
  const writeCard = (
    cardId: string,
    mutate: (card: Record<string, unknown>, at: number) => Record<string, unknown> | null
  ) => {
    const cur = cardById(cardId)
    if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
    const at = Date.now()
    const next = mutate(cur as Record<string, unknown>, at)
    if (!next) return Promise.resolve({ ok: false as const, reason: 'not-found' })
    boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
    return Promise.resolve(okCard(next))
  }

  /**
   * 换列的**唯一实现**（原地改 `boardCards` 里那张卡，**不 persist、不广播**，收尾交给调用方）。
   *
   * `setColumn` 与 `setColumnWithNote` 共用这一份，避免两处换列逻辑漂移（主进程也是把校验
   * 收在 `applySetColumn` 一处，合成方法复用它、不复制）。
   *
   * ## 校验逐条对齐 `main/services/board-card.ts:447` 的 `applySetColumn`
   *
   * | 条件 | 结果 | 出处 |
   * | --- | --- | --- |
   * | 卡不存在 | `not-found` | board-card.ts:454（走 `writableCard`） |
   * | 已结项 | `invalid`「已经结项，不能再改」 | board-store.ts:572 |
   * | 在回收站里 | `invalid`「先恢复再操作」 | board-store.ts:573 |
   * | 列名不在四列 + cancel 里 | `invalid` | board-card.ts:462 |
   * | **归类卡**（名下有子卡） | `forbidden`「归类不占列」 | 本仓 Deva-36（见下） |
   * | **草稿卡挪去 clarify 以外** | `forbidden` | 本仓既有（主进程不拦，见下） |
   *
   * ## 有两处**故意**比主进程更严，以及一处故意更松
   *
   * 1. **归类卡不许换列**（更严）。主进程 `applySetColumn` 不拦这个——它不知道「谁是归类」，
   *    那是卡片间关系。但界面已经按「归类退出列」渲染（Deva-36）：一张名下有子卡的卡不出现在
   *    任何一列里，让它被写进 `column` 会造出「界面上看不见、数据上在某列」的卡。这里的拒绝是
   *    **界面口径的守门**，接真后端时这一条要在主进程补上（已列入交付说明）。
   * 2. **草稿卡只能留待澄清**（更严，本仓既有）：主进程不拦草稿换列，草稿的列本来也没意义。
   * 3. **不做「AI 一次只能推一格」**（更松）。那是 `BoardCaller` 权限：人在界面上拖到哪都是
   *    他的决定；mock 里所有调用都来自界面点击，没有 AI 侧入口，所以那条规则在这里
   *    没有可执行对象。真机上界面走的也是人这条路径。
   */
  const applyColumnMove = (
    cardId: string,
    column: string,
    dragged: boolean
  ):
    | { ok: true; card: Record<string, unknown> }
    | { ok: false; reason: string; message?: string; card?: Record<string, unknown> } => {
    const cur = cardById(cardId)
    if (!cur) return { ok: false, reason: 'not-found', message: `没有这张卡：${cardId}` }
    if (cur.closedAt)
      return { ok: false, reason: 'invalid', message: '这张卡已经结项，不能再改', card: cur }
    if (cur.discardedAt)
      return { ok: false, reason: 'invalid', message: '这张卡在回收站里，先恢复再操作', card: cur }
    if (!COLUMN_LABEL[column])
      return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(column)}` }
    if (hasChildren(cur, boardCards))
      return {
        ok: false,
        reason: 'forbidden',
        message: '这是归类，它不占列；它的进度由名下子卡决定',
        card: cur
      }
    if (cur.draft === true && column !== 'clarify')
      return {
        ok: false,
        reason: 'forbidden',
        message: '草稿卡只能留在「待澄清」，先确认成立再推进',
        card: cur
      }
    const now = Date.now()
    const next = {
      ...cur,
      column,
      dragged,
      /* 进列时刻只在列真的变了时刷新（board-card.ts:498）。拖回原列不该重置停滞计时。 */
      ...(column !== cur.column ? { enteredColumnAt: now } : {}),
      updatedAt: now
    }
    boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
    return { ok: true, card: next }
  }

  /* #51 向前推进的唯一写入口（与 `main/services/board-advance.ts` 的 advanceCard 同口径）：
     证据不齐整段拒绝（除非 force），经过的每个列补一条里程碑；强推额外写一条系统留痕评论。 */
  const advanceCardMock = (
    cardId: string,
    target: string,
    dragged: boolean,
    force: boolean,
    reason?: string
  ):
    | { ok: true; card: Record<string, unknown>; gates: BoardAdvanceGate[]; forced?: boolean }
    | {
        ok: false
        reason: string
        message?: string
        card?: Record<string, unknown>
        gates: BoardAdvanceGate[]
        maxReachable: string | null
      } => {
    const cur = cardById(cardId)
    if (!cur)
      return { ok: false, reason: 'not-found', message: `没有这张卡：${cardId}`, gates: [], maxReachable: null }
    if (cur.closedAt)
      return { ok: false, reason: 'invalid', message: '这张卡已经结项，不能再改', card: cur, gates: [], maxReachable: null }
    if (cur.discardedAt)
      return { ok: false, reason: 'invalid', message: '这张卡在回收站里，先恢复再操作', card: cur, gates: [], maxReachable: null }
    if (effectiveTypeOf(cur) === 'category')
      return {
        ok: false,
        reason: 'invalid',
        message: `#${String(cur.seq)} 是归类卡（不占列），不按列推进；进度由子卡汇总`,
        card: cur,
        gates: [],
        maxReachable: null
      }
    if (!COLUMN_LABEL[target])
      return { ok: false, reason: 'invalid', message: `不是合法的列名：${String(target)}`, card: cur, gates: [], maxReachable: null }
    const fromIdx = BOARD_COLUMN_ORDER.indexOf(cur.column as never)
    const toIdx = BOARD_COLUMN_ORDER.indexOf(target as never)
    if (toIdx < 0 || fromIdx < 0 || toIdx <= fromIdx)
      return {
        ok: false,
        reason: 'invalid',
        message: `目标列「${String(target)}」不在当前列「${String(cur.column)}」之后（推进只处理向前移动；回退 / 取消走 setColumn）`,
        card: cur,
        gates: [],
        maxReachable: String(cur.column)
      }
    if (cur.draft === true && target !== 'clarify')
      return {
        ok: false,
        reason: 'forbidden',
        message: '草稿卡只能留在「待澄清」，先确认成立再推进',
        card: cur,
        gates: [],
        maxReachable: null
      }
    const check = evaluateAdvance(cur as never, target as never, MOCK_GATE_OPTS)
    const forced = !check.ok && force === true
    if (!check.ok && !forced)
      return {
        ok: false,
        reason: 'invalid',
        message: formatAdvanceBlockReport(target as never, check),
        card: cur,
        gates: check.gates,
        maxReachable: check.maxReachable
      }
    const now = Date.now()
    const next: Record<string, unknown> = { ...cur }
    if (forced) {
      const failed = check.gates.filter((gate) => !gate.ok)
      const labels = {
        clarify: COLUMN_LABEL.clarify,
        clarified: COLUMN_LABEL.clarified,
        planned: COLUMN_LABEL.planned,
        building: COLUMN_LABEL.building,
        cancel: COLUMN_LABEL.cancel
      }
      const bodyLines = [
        `**强推记录**：用户带缺口把 #${String(cur.seq)} 从「${labels[String(cur.column) as keyof typeof labels] ?? String(cur.column)}」强推到「${labels[target as keyof typeof labels] ?? target}」`,
        ...failed.map((gate) => `- ${gate.column}：${gate.missing.join('；')}`),
        ...(reason && reason.trim() ? [`说明：${reason.trim()}`] : [])
      ]
      const comments = Array.isArray(next.comments)
        ? (next.comments as Array<Record<string, unknown>>).slice()
        : []
      comments.push({
        id: nextMockId('cm_mock'),
        authorId: 'user',
        authorName: '本机用户',
        createdAt: now,
        body: bodyLines.join('\n'),
        systemNote: 'advance-force',
        kind: 'event'
      })
      next.comments = comments
    }
    const milestones = Array.isArray(next.milestones)
      ? (next.milestones as Array<Record<string, unknown>>).slice()
      : []
    const fallbackDetail = dragged
      ? '用户拖动换列，未附说明'
      : forced
        ? '用户带缺口强推，未附说明'
        : '用户确认推进，未附说明'
    for (let i = fromIdx + 1; i <= toIdx; i++) {
      const col = BOARD_COLUMN_ORDER[i]
      const stage = col === 'clarified' ? 'clarify' : col === 'planned' ? 'plan' : col === 'building' ? 'build' : undefined
      if (!stage) continue
      milestones.push({
        id: nextMockId('ms_mock'),
        at: now,
        stage,
        title: `推进到『${COLUMN_LABEL[col] ?? col}』`,
        detail: reason && reason.trim() ? reason.trim() : fallbackDetail
      })
    }
    next.milestones = milestones
    next.column = target
    next.enteredColumnAt = now
    next.dragged = dragged === true
    next.updatedAt = now
    boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
    const base = okCard(next) as { ok: true; card: Record<string, unknown> }
    return { ...base, gates: check.gates, ...(forced ? { forced: true } : {}) }
  }

  const advancePreviewMock = (cardId: string, to?: string) => {
    const cur = cardById(cardId)
    if (!cur)
      return { ok: false, gatesOk: false, gates: [], targets: [], maxReachable: null, message: `没有这张卡：${cardId}` }
    if (cur.closedAt)
      return { ok: false, gatesOk: false, from: cur.column, gates: [], targets: [], maxReachable: null, message: '这张卡已经结项，不能再改' }
    if (cur.discardedAt)
      return { ok: false, gatesOk: false, from: cur.column, gates: [], targets: [], maxReachable: null, message: '这张卡在回收站里，先恢复再操作' }
    if (effectiveTypeOf(cur) === 'category')
      return {
        ok: false,
        gatesOk: false,
        from: cur.column,
        gates: [],
        targets: [],
        maxReachable: null,
        message: `#${String(cur.seq)} 是归类卡（不占列），不按列推进；进度由子卡汇总`
      }
    const { targets, maxReachable } = evaluateAdvanceTargets(cur as never, MOCK_GATE_OPTS)
    if (to === undefined) return { ok: true, gatesOk: false, from: cur.column, gates: [], targets, maxReachable }
    const fromIdx = BOARD_COLUMN_ORDER.indexOf(cur.column as never)
    const toIdx = BOARD_COLUMN_ORDER.indexOf(to as never)
    if (toIdx < 0 || fromIdx < 0 || toIdx <= fromIdx)
      return {
        ok: false,
        gatesOk: false,
        from: cur.column,
        to,
        gates: [],
        targets,
        maxReachable,
        message: `目标列「${String(to)}」不在当前列「${String(cur.column)}」之后`
      }
    const gates = gatesBetween(cur as never, to as never, MOCK_GATE_OPTS)
    return {
      ok: true,
      gatesOk: gates.length > 0 && gates.every((g) => g.ok),
      from: cur.column,
      to,
      gates,
      targets,
      maxReachable
    }
  }

  return {
    /* process.platform 的字面量。**必须在模块求值期就有值**：shell-common.tsx:37 模块级就读它。 */
    platform: 'win32',

    window: {
      minimize: () => Promise.resolve(),
      toggleMaximize: () => Promise.resolve(),
      close: () => Promise.resolve(),
      isFullScreen: () => Promise.resolve(false),
      onFullScreen: noopSub,
      setOverlaySymbolColor: () => Promise.resolve()
    },

    config: {
      /* 首屏同步读：主题、语言、布局都从这里取，返回 null 会白屏。 */
      getSync: () => config,
      get: () => delay({ ...config }),
      /* 顶层浅合并（真实主进程就是这么做的，见 resizable.tsx:60 的注释）。 */
      set: (patch: Record<string, unknown>) => {
        config = { ...config, ...patch }
        try {
          localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config))
        } catch {
          /* 隐私模式 / 配额满：内存里仍生效，只是不跨刷新。 */
        }
        return Promise.resolve({ ok: true })
      },
      /*
       * 真订阅（原来这里是 noopSub）。
       *
       * 为什么必须是真的：`store/models.tsx` 靠 `config:changed` 递增 reloadNonce 才重读模型配置。
       * 假订阅让「主进程广播 → 渲染层刷新」这条链在预览里根本不跑，广播丢了也看不出来。
       *
       * **`set` 刻意不广播**，与真实主进程一致（自己写的盘不再通知自己，否则
       * 广播 → 重载 → 回写 → 写盘 会自激）。所以在预览里 `set` 完看不到刷新是对的，
       * 要演「外部改动」用下面的 `__externalChange`。
       */
      onChanged: (cb: (p: { keys: string[]; source: 'import' | 'external' }) => void) => {
        configSubs.add(cb)
        return () => configSubs.delete(cb)
      },
      /*
       * 只在浏览器预览存在的桥接：模拟「别处（magpie / 手改 config.json）改了配置」。
       *
       * 怎么用（5173 里开控制台）：
       *   const cur = await window.deva.config.get()
       *   window.deva.config.__externalChange({
       *     models: { ...cur.models, activeModelId: 'magpie-probe:hot-1' }
       *   })
       * 效果等价于一次真实外部写入：内存与 localStorage 都更新，并广播 `{ keys, source: 'external' }`。
       * 想还原就把原 `models` 段再传一次（它同样是「整段替换」语义）。
       *
       * 不含 `models` 的键照样广播 —— 真实主进程按「真的变了哪些顶层键」发，
       * 渲染层自己决定认不认（models store 只认 models）。
       */
      __externalChange: (patch: Record<string, unknown>) => {
        const keys: string[] = []
        for (const [k, v] of Object.entries(patch)) {
          if (JSON.stringify(config[k]) === JSON.stringify(v)) continue
          keys.push(k)
        }
        config = { ...config, ...patch }
        try {
          localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(config))
        } catch {
          /* 同上 */
        }
        if (keys.length > 0) configSubs.forEach((f) => f({ keys, source: 'external' }))
        return Promise.resolve({ ok: true, keys })
      }
    },

    secrets: {
      /* 密钥状态可被动变化：`__externalAdd` 模拟「magpie 往 secrets.json 写了钥」。
         默认空数组 —— 预览里所有服务商显示「未配置密钥」，与真实首次运行一致。 */
      list: () => Promise.resolve([...secretIds]),
      available: () => Promise.resolve(true),
      has: (id: string) => Promise.resolve(secretIds.has(id)),
      set: (id: string) => {
        secretIds.add(id)
        return Promise.resolve({ ok: true })
      },
      delete: (id: string) => {
        secretIds.delete(id)
        return Promise.resolve({ ok: true })
      },
      /*
       * 只在浏览器预览存在的桥接：模拟「外部进程写了密钥文件」。
       * 用法：`window.deva.secrets.__externalAdd('deepseek')`，然后让窗口重新获得焦点
       * （切走再切回来）—— models store 靠 focus / visibilitychange 补读，角标随即消失。
       * 第二个参数传 false 表示删掉某个 id。
       */
      __externalAdd: (id: string, present = true) => {
        if (present) secretIds.add(id)
        else secretIds.delete(id)
        return Promise.resolve([...secretIds])
      }
    },

    personas: {
      list: () => delay(PERSONAS.map((p) => ({ ...p }))),
      get: (id: string) => Promise.resolve(PERSONAS.find((p) => p.id === id) ?? null),
      upsert: (input: Record<string, unknown>) => Promise.resolve({ ...PERSONAS[0], ...input }),
      remove: () => Promise.resolve({ ok: true }),
      setEnabled: () => Promise.resolve({ ok: true }),
      reorder: () => Promise.resolve({ ok: true }),
      setAvatarImage: () => Promise.resolve(''),
      clearAvatarImage: () => Promise.resolve({ ok: true }),
      onChanged: noopSub
    },

    profile: {
      get: () => delay({ ...PROFILE }),
      setAvatar: () => Promise.resolve({ ok: true }),
      setAvatarImage: () => Promise.resolve(''),
      onChanged: noopSub
    },

    chat: {
      listSessions: () => delay(mockSessions.filter((s) => !s.archived).map((s) => ({ ...s }))),
      /* 会话内容：返回 DisplayMessage[]（形状见 shared/chat-protocol.ts:573）。 */
      loadSession: (id: string) => delay(messages[id] ?? []),
      /* 首次打开会话时主进程会把轮次 id / 开始时刻一起给回来（chat.tsx:1307 解构）。 */
      attachSession: (id: string) =>
        delay({ messages: messages[id] ?? [], turnId: null, startedAt: null }),
      /* 事件流：预览态默认无实时事件，但「结项卡重新分析」要能演出「分析中 → 回填」。
         订阅走这里的 Set，`resolveReq` 的 reanalyze 分支会往里 emit。 */
      onEvent: (cb: (payload: { sessionId: string; event: unknown }) => void) => {
        chatEventSubs.add(cb)
        /* #224 预览种子：首次订阅后推一条 member_progress（主对话末尾的进度胶囊），
           预览里就有「悬停看已完成 / 正在做「任务」　已用 N 秒」这条可看。带上 `task` 与 `since`
           （协议里是必有字段），`since` 定在 90 秒前，悬停立刻能看到「已用 1 分 30 秒」并每秒走。 */
        if (!seededProgress) {
          seededProgress = true
          window.setTimeout(() => {
            chatEmit({
              sessionId: 'sess_preview_5',
              event: {
                type: 'member_progress',
                groups: [
                  {
                    items: [
                      {
                        sid: 'mem_preview_design',
                        name: '设计',
                        status: 'done',
                        task: '把待确认停靠区的卡片高度改成可拖',
                        since: null
                      },
                      {
                        sid: 'mem_preview_a',
                        name: '界面',
                        status: 'running',
                        task: '弹窗头部统一换原版样式',
                        since: Date.now() - 90000
                      }
                    ]
                  }
                ]
              }
            })
          }, 700)
        }
        return () => chatEventSubs.delete(cb)
      },
      /* 真订阅：`setModel` 改完会话属性要广播，store 才会重拉清单、模型总览的「当前模型」列才跟着变。
         原来这里是 noopSub，于是预览里换完模型界面纹丝不动（看着像没生效）。 */
      onSessionsChanged: (cb: () => void) => {
        sessionSubs.add(cb)
        return () => sessionSubs.delete(cb)
      },
      /* remote-sync.ts:36 直接 `useEffect(() => window.deva.chat.onRemoteChange(...))`。
         不补这个，Proxy 兜底会返回 Promise.resolve(null)，React 拿它当 cleanup 调用 → 整棵树卸载
         （表现为「一点 tab 就白屏」，且报错只有 destroy is not a function，误导性极强）。 */
      onRemoteChange: noopSub,
      todos: () =>
        Promise.resolve({ active: null }),
      contextUsage: () => delay({ used: 0, limit: 0 }),
      /* 主对话 + 成员的会话属性（含 members 名单），供左侧列表与成员条读取。
         读的是**可变的** `mockSessions`（新建 / 加入团队 / 改名都会改它），与 `listSessions` 同一份。 */
      listAllSessions: () => delay(mockSessions.map((s) => ({ ...s }))),
      /* #144 主会话可见的成员会话待决需求卡：预览里默认给主会话 sess_preview_5 一张成员 mem_preview_a 的
         联网调研（reqresearch）样例。真实主进程按成员会话 parentId 归属匹配；这里直接按主会话 id 给。 */
      pendingMemberReqs: (sessionId: string) =>
        delay(sessionId === 'sess_preview_5' && pendingMemberResearch ? [pendingMemberResearch] : []),
      /* 发一句：真的写进 mock 消息（用户消息 + 预览回复）并按流事件演一遍，所以发完能看到气泡、
         刷新后也还在。原来这里固定回 `{ turnId: null }`，界面会一直停在「思考中」。 */
      send: (req: { sessionId: string; text?: string }) => {
        const { turnId } = sendMock(chatState, req)
        return delay({ turnId })
      },
      /*
       * 停止：预览态没有模型可打断，照旧只回 ok。
       */
      abort: () => Promise.resolve({ ok: true }),
      /*
       * 回合进行中插入（P1-3 回执验收用）：真把待送达写进 `inserts` 事件，界面才显示「排队中」。
       * 追加式：多条「立即插话」各占一条，撤回 / 送达一起清。
       */
      insert: (req: { sessionId: string; text?: string }) => {
        const sid = String(req?.sessionId ?? '')
        const list = pendingInsertMock.get(sid) ?? []
        list.push({ text: String(req?.text ?? ''), attachments: [] })
        pendingInsertMock.set(sid, list)
        chatEmit({ sessionId: sid, event: { type: 'inserts', pending: pendingInsertMock.get(sid) ?? [] } })
        return delay({ ok: true as const })
      },
      /* **只在预览存在**：把某个会话待送达的插入消息标记为已送达（清空 pending），验「已读」回执。 */
      __previewDeliverInserts: (sessionId: string) => {
        pendingInsertMock.delete(sessionId)
        chatEmit({ sessionId, event: { type: 'inserts', pending: [] } })
        return Promise.resolve(true)
      },
      /*
       * 定时任务名片的两颗按钮（create / dismiss）。**必须显式实现，不能靠 Proxy 兜底**：
       * 兜底返回 `Promise.resolve(null)`，而 `store/chat.tsx:2738` 紧接着读 `res.ok` ——
       * 点「确认」/「忽略」会直接抛 `Cannot read properties of null`。
       * 真形状见 `shared/chat-protocol.ts:497` 的 `ResolveAutotaskResult`。
       *
       * 预览态不真建任务（没有主进程、不落盘），但**要回一个成功终态**，否则名片会一直停在
       * pending：`create` 回 `{ok:true, status:'created', taskId}`，store 随即把该块打成 created。
       * 这里让 `taskId` 指向种子里的绑定任务，终态卡上的「打开该任务会话」也点得动。
       */
      resolveAutotask: (_sessionId: string, _toolUseId: string, action: 'create' | 'dismiss') =>
        action === 'dismiss'
          ? Promise.resolve({ ok: true as const, status: 'dismissed' as const })
          : Promise.resolve({
              ok: true as const,
              status: 'created' as const,
              taskId: 'task_preview_owner_1'
            }),
      /*
       * 会话需求卡处置（B/C/D/F/G）。**必须显式实现**：Proxy 兜底返回 `Promise.resolve(null)`，
       * store 的 `resolveReq` 紧接着读 `res.ok` → 点按钮会抛 `Cannot read properties of null`。
       * 预览态不落盘，只回成功终态（store 据此把卡收成终态），让交互能整条演出来：
       *   · `closeout`（结项卡确认入库）→ `done`；`cancel`（取消）→ `held`；
       *   · 其余卡的处置回 `accepted`（确认类）或 `rejected`（取消类）以对齐各自收态。
       */
      resolveReq: (
        sessionId: string,
        toolUseId: string,
        decision: string,
        _payload?: { groups?: Record<string, string[]>; target?: string; reason?: string }
      ) => {
        /* #144 成员会话里的联网调研卡（主会话投影的样例）：同意→accepted、取消→rejected；
           从待确认列表撤下并广播 card_resolved(card:'req')，主会话等待区随之刷新。 */
        if (sessionId === 'mem_preview_a' && toolUseId === MEMBER_RESEARCH_ID) {
          const status = decision === 'accept' ? 'accepted' : decision === 'cancel' ? 'rejected' : null
          if (status) {
            pendingMemberResearch = null
            chatEmit({ sessionId, event: { type: 'card_resolved', card: 'req', toolUseId, status } })
            return Promise.resolve({ ok: true as const, status, toolUseId })
          }
        }
        /* 「重新分析」：复刻主进程两段演出，让「分析中 → 回填」在预览里真能看到。
           ① 立刻 emit `card_resolved: pending`（store 据此把同块四组清空 → 转「分析中」）；
           ② ~1.2s 后把这些四组换成新结果，emit `done`（store 在非本层流式时 reloadIntoRuntime，
              loadSession 读上面的可变副本即得新四组，回填到同一块）。 */
        if (decision === 'reanalyze') {
          const sid = sessionId
          const groupKeys = ['stable1', 'stable2', 'improve1', 'improve2'] as const
          const filled = (arr: string[], tag: string): string[] => arr.map((s) => `${s}（${tag}）`)
          const current: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] } = {
            stable1: [],
            stable2: [],
            improve1: [],
            improve2: []
          }
          // 从当前可变副本读出这张卡的四组原始文案，作为「重跑」的基础。
          for (const m of (messages[sid] ?? []) as Array<{ role?: string; blocks?: Array<Record<string, unknown>> }>) {
            if (m?.role !== 'assistant' || !Array.isArray(m.blocks)) continue
            for (const b of m.blocks) {
              if (b && b.kind === 'reqcloseout' && b.id === toolUseId) {
                const g = b.groups as Record<string, string[]> | undefined
                if (g) for (const k of groupKeys) current[k] = Array.isArray(g[k]) ? [...g[k]] : []
              }
            }
          }
          // ① 打回分析中：清空四组 + 清 error。
          patchCloseoutGroups(sid, toolUseId, { stable1: [], stable2: [], improve1: [], improve2: [] })
          chatEmit({ sessionId: sid, event: { type: 'card_resolved', card: 'req', toolUseId, status: 'pending' } })
          // ② 模拟 AI 重跑完成：换新四组 + done，store 会 reloadIntoRuntime 回填。
          window.setTimeout(() => {
            const next = {
              stable1: filled(current.stable1, '重跑'),
              stable2: filled(current.stable2, '重跑'),
              improve1: filled(current.improve1, '重跑'),
              improve2: filled(current.improve2, '重跑')
            }
            patchCloseoutGroups(sid, toolUseId, next)
            chatEmit({ sessionId: sid, event: { type: 'done', stopReason: 'end_turn' } })
          }, 1200)
          return Promise.resolve({ ok: true as const, status: 'pending' as const, toolUseId })
        }
        /* 「有疑问」(#240) `discuss`：**不结案**——回执不带 `status`，store 不会 patch 卡片状态，
           卡仍留在 pending（真实主进程也是这个口径：discuss 只把「有疑问」这件事记下来，AI 下一轮反问）。
           `payload.note` 是用户可空补充，预览里不落盘，忽略即可。必须放在下面通用分支之前，
           否则会被当成「非肯定决策」误收成 `rejected`。 */
        if (decision === 'discuss') {
          return Promise.resolve({ ok: true as const, toolUseId })
        }
        /* F 卡（列推进，#51）：确认时按 payload.target（缺省 seed.to）重评证据并真正推进；
           先不动只收 held、板上零变化；卡已被改列 → stale。 */
        let reqAdvanceBlock: Record<string, unknown> | undefined = findAssistantBlock(
          sessionId,
          toolUseId,
          'reqadvance'
        )
        if (reqAdvanceBlock && (decision === 'advance' || decision === 'hold')) {
          if (decision === 'hold') {
            reqAdvanceBlock.status = 'held'
            return Promise.resolve({ ok: true as const, status: 'held' as const, toolUseId })
          }
          const cardId = String(reqAdvanceBlock.cardId ?? '')
          const card = cardById(cardId)
          if (!card)
            return Promise.resolve({
              ok: false as const,
              error: 'not-found',
              message: `#${String(reqAdvanceBlock.seq ?? '?')} 这张卡不在了`
            })
          if (card.column !== reqAdvanceBlock.from) {
            reqAdvanceBlock.status = 'held'
            const nowLabel = COLUMN_LABEL[String(card.column)] ?? String(card.column)
            const wasLabel = COLUMN_LABEL[String(reqAdvanceBlock.from)] ?? String(reqAdvanceBlock.from)
            return Promise.resolve({
              ok: false as const,
              error: 'stale',
              message: `#${String(card.seq)}「${String(card.title)}」已被改动（现在在「${nowLabel}」，提议时在「${wasLabel}」），没有推进，请重新看`
            })
          }
          /* 目标列：任意与起始列不同的工作流列都接受（含更早的列 = 回退）；同列 / 非链上列被拒。
             与 `main/services/req-resolve.ts` 的 resolveAdvance 同口径。 */
          let target = String(reqAdvanceBlock.to)
          if (_payload?.target !== undefined) {
            const fromIdx = BOARD_COLUMN_ORDER.indexOf(String(reqAdvanceBlock.from) as never)
            const toIdx = BOARD_COLUMN_ORDER.indexOf(String(_payload.target) as never)
            if (toIdx < 0 || fromIdx < 0 || toIdx === fromIdx) {
              reqAdvanceBlock.status = 'held'
              const wasLabel = COLUMN_LABEL[String(reqAdvanceBlock.from)] ?? String(reqAdvanceBlock.from)
              return Promise.resolve({
                ok: false as const,
                error: 'invalid',
                message: `目标列「${String(_payload.target)}」不可用：它不是合法的列，或与提议起始列「${wasLabel}」相同，没有移动`
              })
            }
            target = String(_payload.target)
          }
          const fromIdxNow = BOARD_COLUMN_ORDER.indexOf(String(reqAdvanceBlock.from) as never)
          const forward = BOARD_COLUMN_ORDER.indexOf(target as never) > fromIdxNow
          if (forward) {
            const adv = advanceCardMock(cardId, target, false, false, String(reqAdvanceBlock.basis ?? ''))
            if (!adv.ok) {
              reqAdvanceBlock.status = 'held'
              return Promise.resolve({
                ok: false as const,
                error: adv.reason ?? 'invalid',
                message: adv.message
              })
            }
          } else {
            /* 回退：走既有换列写入（`applyColumnMove`，不过推进门），成功后追加一条 rollback 留痕评论
               （正文与主进程 `backNote` 逐字一致：说了原因原样记下，没说让 AI 先问用户）。 */
            const backReason = typeof _payload?.reason === 'string' ? _payload.reason.trim() : ''
            const moved = applyColumnMove(cardId, target, false)
            if (!moved.ok) {
              reqAdvanceBlock.status = 'held'
              return Promise.resolve({
                ok: false as const,
                error: moved.reason ?? 'invalid',
                message: moved.message
              })
            }
            const fromLabel = COLUMN_LABEL[String(reqAdvanceBlock.from)] ?? String(reqAdvanceBlock.from)
            const toLabel = COLUMN_LABEL[target] ?? target
            const body = backReason
              ? `**确认回退**：用户把这张卡从「${fromLabel}」退回「${toLabel}」，原因：${backReason}` +
                `\n请据此重新确认（决策 / 方案 / 需求），不要照旧再推一次。`
              : `**确认回退**：用户把这张卡从「${fromLabel}」退回「${toLabel}」，未说明原因。` +
                `\n请先问用户：是决策有问题、方案有问题，还是需求要补充？别直接重推。`
            const at = Date.now()
            const comments = ((moved.card.comments as Array<Record<string, unknown>>) ?? []).concat({
              id: nextMockId('cm_mock'),
              authorId: 'user',
              authorName: '本机用户',
              createdAt: at,
              body,
              systemNote: 'rollback'
            })
            const next = { ...moved.card, comments, updatedAt: at }
            boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
          }
          reqAdvanceBlock.status = 'done'
          reqAdvanceBlock.to = target
          return Promise.resolve({ ok: true as const, status: 'done' as const, toolUseId })
        }
        /*
         * 终态按**卡种**给（与 `req-resolve.ts` 一致）：B/C/D 收 `accepted`/`rejected`，
         * F/G 收 `done`/`held`。此前一律回 `done`/`held`，而 store 的 B/C/D 只认
         * `accepted`/`rejected`——B/C/D 卡点确认后停在 pending、看着像坏了。
         * 卡种从种子消息里按 toolUseId 找（与上面 reanalyze 的扫描同法）；找不到就当 B/C/D 档。
         */
        const kindBlock = findAssistantBlock(sessionId, toolUseId)
        const kind = typeof kindBlock?.kind === 'string' ? kindBlock.kind : ''
        const affirmative =
          decision === 'create' ||
          decision === 'confirm' ||
          decision === 'accept' ||
          decision === 'advance' ||
          decision === 'closeout'
        /*
         * F/G 的卡种**从 decision 就能判定**（`advance`/`hold` → F，`closeout` → G），
         * 不必依赖上面按 toolUseId 扫消息——预览里注入的合成卡不在 `messages` 里，
         * 扫不到会把 F 误当 B/C/D 回 `accepted`，store 不认（F/G 只收 done/held）。
         * 只有 `cancel` 含糊（C 的取消 → rejected，G 的取消 → held），才靠扫到的 kind 分辨。
         */
        const isAdvanceOrCloseout =
          decision === 'advance' ||
          decision === 'hold' ||
          decision === 'closeout' ||
          (decision === 'cancel' && kind === 'reqcloseout')
        const status = isAdvanceOrCloseout
          ? affirmative
            ? ('done' as const)
            : ('held' as const)
          : affirmative
            ? ('accepted' as const)
            : ('rejected' as const)
        return Promise.resolve({ ok: true as const, status, toolUseId })
      },
      /*
       * 换某个会话的模型并落库（真实现见 main/services/chat.ts 的 setSessionModel：主对话、成员会话都吃，
       * 成员会话还会记 `modelSet`，此后派任务不再按主对话覆盖）。
       *
       * 预览里真的改 `mockSessions` 并广播 —— 否则「点应用 → 表格没变」看不出这条链通没通。
       *
       * **`mem_preview_b` 第一次故意失败一次**（原型里也用「一项失败」演出部分成功）：
       * 不制造一次失败，就永远看不到「部分成功 + 重试失败项」这一屏。第二次会成功，重试路径可验。
       */
      setModel: (req: { sessionId: string; modelRef: string }) => {
        const row = mockSessions.find((x) => x.id === req?.sessionId)
        if (!row) return Promise.resolve({ ok: false })
        if (req.sessionId === 'mem_preview_b' && !failedOnce.has(req.sessionId)) {
          failedOnce.add(req.sessionId)
          return delay({ ok: false })
        }
        row.model = req.modelRef
        row.updatedAt = Date.now()
        publishSessions()
        return delay({ ok: true })
      },
      setEffort: () => Promise.resolve({ ok: true }),
      /* 新建会话 / 团队群（带 `group` + `baseRepo`）：真的进 `mockSessions` 并广播，左侧立刻多出一行、
         当前会话切进去能看到它。回形是 preload 的 `{ ok: true } | { ok: false; error }`——
         原来回的 `{ id, error: null }` 让 `r.ok` 为 undefined，界面当成失败弹一次空警告再重试。 */
      createSession: (req: Record<string, unknown>) => delay(createSessionMock(chatState, req ?? {})),
      renameSession: (req: Record<string, unknown>) => delay(renameSessionMock(chatState, req ?? {})),
      setArchived: (req: Record<string, unknown>) => Promise.resolve(setArchivedMock(chatState, req ?? {})),
      deleteSession: (id: string) => delay(deleteSessionMock(chatState, id)),
      /* #154 转为团队群 / 取消（`chat:set-group`）：真的打上 / 摘掉群标记，列表「群」标与右键菜单随之变。 */
      setGroup: (req: Record<string, unknown>) => delay(setGroupMock(chatState, req ?? {})),
      /* #154 加入团队（`chat:add-team`）：真建团队会话（或拉已有会话）并挂进群成员名单，
         头部成员条 / 成员下拉 / 会话列表都跟着变；重复点幂等（回 already）。 */
      addTeam: (req: Record<string, unknown>) => delay(addTeamMock(chatState, req ?? {})),
      /* #154 改团队名（`chat:rename-team`）：
         预览里真改成员台账的 name 与会话标题，分支名不动。 */
      renameTeam: (req: Record<string, unknown>) => delay(renameTeamMock(chatState, req ?? {})),
      /* #154 移除成员 / 移除团队（`chat:remove-member`）：以前桥上**没有**这一支，界面点了抛错没反应。
         团队走「台账摘掉 + 清 parentId（回顶层，群保留）」；会话内成员照旧标 removed。 */
      removeMember: (sessionId: string, memberSessionId: string) =>
        delay(removeMemberMock(chatState, sessionId, memberSessionId)),
      /* #154 P0-5 停掉一个团队（`chat:stop-member`）：按契约回 { ok, turnAborted, tasks }，
         并发 done 清掉该团队的流式态（界面从「工作中」回「空闲」）。停止 ≠ 移除。 */
      stopMember: (sessionId: string, memberSessionId: string) =>
        delay(stopMemberMock(chatState, sessionId, memberSessionId)),
      /* #154 P1-1 群设置里换群管理角色（`chat:set-group-persona`）：预览真改群会话的角色。 */
      setGroupPersona: (req: Record<string, unknown>) => delay(setGroupPersonaMock(chatState, req ?? {})),
      /* #223 群设置里的「团队数上限」（`chat:set-group-team-limit`）：预览真改群会话的 teamLimit。 */
      setGroupTeamLimit: (req: Record<string, unknown>) => delay(setGroupTeamLimitMock(chatState, req ?? {})),
      /* #154 群分发判定：界面暂不调用，显式给一份形状正确的结果（免得兜底 Proxy 的 null 被读字段）。 */
      groupDispatch: (req: Record<string, unknown>) => delay(groupDispatchMock(chatState, req ?? {})),
      markRead: () => Promise.resolve({ ok: true }),
      /* 扫本对话（主对话 + 未移除成员）里模型引用失效的会话。形状见 shared/chat-protocol.ts 的 BrokenRef。
         判据走上面那份 `availabilityOf`（与主进程同一套分类），渲染层不再自己推一遍。 */
      scanModelSwap: (req: { mainId: string }) => {
        const mainId = req?.mainId ?? ''
        const main = mockSessions.find((x) => x.id === mainId)
        const ids = [mainId, ...((main?.members as Array<{ sessionId: string; removed?: boolean }> | undefined) ?? [])
          .filter((m) => !m.removed)
          .map((m) => m.sessionId)]
        const out = ids.flatMap((id) => {
          const s = mockSessions.find((x) => x.id === id)
          if (!s) return []
          const ref = String(s.model ?? '')
          const a = availabilityOf(ref)
          if (a.ok) return []
          const name =
            id === mainId
              ? String(s.title ?? '')
              : String(
                  ((main?.members as Array<{ sessionId: string; name: string }> | undefined) ?? []).find(
                    (m) => m.sessionId === id
                  )?.name ?? s.title ?? ''
                )
          return [{ sessionId: id, name, ref, kind: a.kind }]
        })
        return delay(out)
      },
      /* 密钥用不了的服务商（全量，不管有没有会话引用它）：候选里把它们名下的模型标成不可选。
         名字按 preload 的 `chat.blockedProviders`（不是 modelSwapBlockedProviders）。 */
      blockedProviders: () => {
        const models = config.models as { providers?: Array<Record<string, unknown>> } | undefined
        return Promise.resolve(
          (models?.providers ?? [])
            .filter((p) => p.purpose !== 'design' && p.enabled !== false && p.apiHost && !secretIds.has(String(p.id)))
            .map((p) => ({ id: String(p.id), kind: 'nokey' as const }))
        )
      },
      applyModelSwap: () => Promise.resolve({ changed: [], skipped: [], failed: [] }),
      /*
       * #44 会话级授权开关（真实现见 main/services/member-model-autonomy.ts）。预览里存在会话属性上，
       * 读默认 false；Set 真写 `mockSessions` 并广播，界面读回、开关翻转才成立。
       * `__previewAutonomyFailOnce()` 让下一次 Set 回 ok:false，验失败保留原值 + toast。
       */
      memberModelAutonomyGet: (mainId: string) =>
        delay(autonomyRow(mainId)?.memberModelAutonomy === true),
      memberModelAutonomySet: (req: { mainId: string; enabled: boolean }) => {
        const row = autonomyRow(req?.mainId ?? '')
        if (!row) return delay({ ok: false })
        if (autonomyFailOnce) {
          autonomyFailOnce = false
          return delay({ ok: false })
        }
        row.memberModelAutonomy = req?.enabled === true
        publishSessions()
        return delay({ ok: true })
      },
      __previewAutonomyFailOnce: () => {
        autonomyFailOnce = true
        return Promise.resolve(true)
      },
      /*
       * #201 成员交差回流开关（真实现见 main/services/member-wake-report.ts）。
       * get 回**会话层显式设置的三态**（null = 没设过、跟随全局默认）；set 真写 `mockSessions` 并广播，
       * 菜单重开时勾选才跟着变。全局默认那一路存在 `wakeReportDefault`（出厂 true）。
       * `__previewWakeReportFailOnce()` 让下一次 Set 回 ok:false，验失败保留原值 + toast。
       */
      memberWakeReportGet: (mainId: string) => {
        const v = autonomyRow(mainId)?.memberWakeReport
        return delay(v === true || v === false ? v : null)
      },
      memberWakeReportSet: (req: { mainId: string; enabled: boolean | null }) => {
        const row = autonomyRow(req?.mainId ?? '')
        if (!row) return delay({ ok: false })
        if (wakeReportFailOnce) {
          wakeReportFailOnce = false
          return delay({ ok: false })
        }
        if (req?.enabled === true || req?.enabled === false) row.memberWakeReport = req.enabled
        else delete row.memberWakeReport
        publishSessions()
        return delay({ ok: true })
      },
      memberWakeReportDefaultGet: () => delay(wakeReportDefault),
      memberWakeReportDefaultSet: (req: { enabled: boolean }) => {
        if (wakeReportFailOnce) {
          wakeReportFailOnce = false
          return delay({ ok: false })
        }
        wakeReportDefault = req?.enabled === true
        return delay({ ok: true })
      },
      __previewWakeReportFailOnce: () => {
        wakeReportFailOnce = true
        return Promise.resolve(true)
      },
      /*
       * **只在预览存在**：演一个成员「正在运行」，验模型总览里那行禁用 + 「运行中」状态。
       * 用法（5173 控制台）：`window.deva.chat.__previewRunning('mem_preview_qa', true)`。
       * 走真实事件通道（`turn_start` / `done`），store 的 `sessionStates[].streaming` 才会变 ——
       * 直接改渲染层状态就验不到「别的入口也按同一份活动态禁用」这条。
       */
      /*
       * **只在预览存在**：演一轮「AI 调 board_move 提出列推进确认卡」的流式回合
       * （`turn_start` → `tool_call` → `tool_result` 带 `reqproposal` → `done`），走真实 `chat:event` 通道。
       * 种子照主进程 `fillAdvanceSeed` 同口径填好 `gates`（目标列逐门判定）与 `targets`（> from 的合法目标）——
       * 验「列推卡第一次渲染就带齐推进门判定与下拉」（先前 store 的 `reqBlockFromSeed` 丢了这两个键，
       * 流式铸出的卡只有文字，要等重建才长出控件）。
       * 用法（5173 控制台 / 判据）：`window.deva.chat.__previewAdvanceProposal('sess_preview_1', cardId?, to?)`。
       */
      __previewAdvanceProposal: (
        sessionId: string,
        cardId?: string,
        to?: 'clarified' | 'planned' | 'building'
      ) => {
        const card =
          (cardId ? cardById(cardId) : undefined) ??
          boardCards.find((c) => {
            const col = BOARD_COLUMN_ORDER.indexOf(String(c.column) as never)
            return col >= 0 && col < BOARD_COLUMN_ORDER.length - 1
          })
        if (!card) return Promise.resolve({ ok: false as const })
        const from = String(card.column) as 'clarify' | 'clarified' | 'planned' | 'building'
        const fromIdx = BOARD_COLUMN_ORDER.indexOf(from)
        const target =
          to && BOARD_COLUMN_ORDER.indexOf(to) > fromIdx ? to : BOARD_COLUMN_ORDER[fromIdx + 1]
        if (!target) return Promise.resolve({ ok: false as const })
        const check = evaluateAdvance(card as never, target, MOCK_GATE_OPTS)
        const { targets } = evaluateAdvanceTargets(card as never, MOCK_GATE_OPTS)
        const toolUseId = `tu_adv_${Date.now()}`
        const basis = '演示：推进跨质量门，需要你确认'
        const seq = Number(card.seq)
        const title = String(card.title)
        const seed: Record<string, unknown> = {
          kind: 'reqadvance',
          cardId: card.id,
          seq,
          title,
          from,
          to: target,
          basis,
          ...(check.gates.length > 0 ? { gates: check.gates } : {}),
          ...(targets.length > 0 ? { targets } : {})
        }
        /* 同一份也补进 mock 会话消息：流式 `done` 后 store 会以主进程为准重载，重载读的就是这份；
           不补的话重载后这张卡会被冲掉。 */
        const list = (messages[sessionId] ??= []) as Array<Record<string, unknown>>
        list.push({ role: 'user', text: '（预览）推进这张卡', attachments: [] })
        list.push({
          role: 'assistant',
          blocks: [
            { kind: 'text', text: '这张卡要先过一道推进门，确认一下。' },
            {
              kind: 'reqadvance',
              id: toolUseId,
              cardId: card.id,
              seq,
              title,
              from,
              to: target,
              basis,
              ...(check.gates.length > 0 ? { gates: check.gates } : {}),
              ...(targets.length > 0 ? { targets } : {}),
              status: 'pending'
            }
          ]
        })
        chatEmit({
          sessionId,
          event: { type: 'turn_start', user: { text: '（预览）推进这张卡', attachments: [] } }
        })
        window.setTimeout(() => {
          chatEmit({
            sessionId,
            event: {
              type: 'tool_call',
              id: toolUseId,
              name: 'board_move',
              args: { cardId: card.id, column: target, reason: basis }
            }
          })
          window.setTimeout(() => {
            chatEmit({
              sessionId,
              event: {
                type: 'tool_result',
                id: toolUseId,
                name: 'board_move',
                summary: '已提出列推进确认卡',
                isError: false,
                reqproposal: seed
              }
            })
          }, 30)
        }, 30)
        window.setTimeout(() => {
          chatEmit({ sessionId, event: { type: 'done', stopReason: 'end_turn' } })
        }, 450)
        return Promise.resolve({
          ok: true as const,
          toolUseId,
          cardId: card.id,
          seq,
          title,
          from,
          to: target,
          targets: targets.map((t) => t.to)
        })
      },
      __previewRunning: (sessionId: string, running = true) => {
        if (running) {
          chatEmit({
            sessionId,
            event: { type: 'turn_start', user: { text: '正在执行任务…', attachments: [] } }
          })
        } else {
          chatEmit({ sessionId, event: { type: 'done' } })
        }
        return Promise.resolve(running)
      },
      /*
       * **只在预览存在**（#154 判据用）：把某个团队摆成指定状态。
       * state = 'failed'：台账条目的 `last.status` 记失败 → 胶囊 / 侧栏显示「失败」并出「重试」。
       * state = 'idle'：清掉 last → 回到空闲。
       */
      __previewTeamState: (memberSessionId: string, state: 'failed' | 'idle' = 'failed') => {
        for (const row of mockSessions) {
          const list = (row.members as Array<Record<string, unknown>> | undefined) ?? []
          const hit = list.find((m) => m.sessionId === memberSessionId)
          if (!hit) continue
          if (state === 'failed') {
            hit.last = { status: 'failed', text: '上次任务失败', task: '重做界面缺口清单', at: Date.now() }
          } else {
            delete hit.last
          }
          break
        }
        publishSessions()
        return Promise.resolve(true)
      },
      /*
       * **只在预览存在**（#224 判据用）：往某个会话推一条 `member_progress`（主对话末尾那颗进度胶囊）。
       * 每个 item 都带 `task` 与 `since`（协议里是必有字段）：running 的 since 是开始时间（已用时起点），
       * 已交差的 since 恒 null。事件由 store 按 sessionId 记下（`progressStates`）。
       */
      __previewMemberProgress: (
        sessionId: string,
        groups: Array<{
          items: Array<{ sid: string; name: string; status: 'done' | 'running'; task: string; since: number | null }>
        }>
      ) => {
        chatEmit({ sessionId, event: { type: 'member_progress', groups } })
        return Promise.resolve(true)
      },
      /*
       * **只在预览存在**（#154 判据用）：让某个团队「等你处理」——
       * 往它最后一条助手消息追加一张未答的提问卡，并发 ask_user 事件（store 记进 pendingCards，
       * 胶囊 / 侧栏行随即显示「等你处理」）。团队本来没消息时补一条空的助手消息承卡。
       */
      __previewTeamAsk: (memberSessionId: string) => {
        const list = (messages[memberSessionId] ??= [])
        const key = `ask_team_${Date.now()}`
        const questions = [{ question: '这一步按哪个方案做？', options: [{ label: '方案 A' }, { label: '方案 B' }], multi: false, required: true }]
        const last = list[list.length - 1] as Record<string, unknown> | undefined
        if (!last || last.role !== 'assistant') {
          list.push({ role: 'assistant', blocks: [{ kind: 'ask', key, questions }] })
        } else {
          last.blocks = [...((last.blocks as Array<Record<string, unknown>> | undefined) ?? []), { kind: 'ask', key, questions }]
        }
        chatEmit({ sessionId: memberSessionId, event: { type: 'ask_user', key, questions } })
        persistChat()
        publishSessions()
        return Promise.resolve(true)
      },
      /** **只在预览存在**：摆某个团队的后台任务数（停团队时回执里的 total / stopped / remaining）。 */
      __previewTeamTasks: (memberSessionId: string, n = 1) => {
        if (chatState.teamTasks) chatState.teamTasks[memberSessionId] = { total: n, stopped: 0, remaining: n }
        return Promise.resolve(true)
      },
      attachmentImage: () => Promise.resolve(null)
    },

    tasks: {
      list: () => delay(TASKS.map((t) => ({ ...t }))),
      get: (id: string) => Promise.resolve(TASKS.find((t) => t.id === id) ?? null),
      create: () => Promise.resolve({ ok: false, error: 'invalid-input' }),
      update: () => Promise.resolve(null),
      remove: () => Promise.resolve({ ok: true }),
      setStatus: () => Promise.resolve(null),
      runNow: () => Promise.resolve({ ok: false, reason: 'preview' }),
      /*
       * 日程预览：`TaskConfirmCard` 靠它填「时间」那一行与「下次触发」，并在 `ok:false` 时
       * 把名片打成「日程无效」红字 + 自动展开编辑态（`TaskConfirmCard.tsx:249` / `:253`）。
       * 原实现返回 `{ok:false, error:'preview'}` —— 那个 error 码**根本不在**协议联合类型里
       * （只有 invalid-input / invalid-tz / invalid-cron / invalid-once），于是预览里的名片
       * 一出现就是「坏的名片」。这里按真 `previewSchedule()`（`main/services/tasks.ts:461`）
       * 的形状返回：合法日程一律 `ok:true` + 人读摘要 + 下次触发时刻。
       *
       * **摘要只做 mock 数据里那几个 cron 的最小实现**，不是完整 cron 解析：
       * 真实现是 `main/services/schedule.ts` 的 `describeSchedule` / `nextRun`，
       * 但那是主进程模块（import 会把 Node 侧依赖拽进浏览器）。预览只求形态对。
       */
      preview: (schedule: { kind?: string; at?: string; cron?: string }) => {
        const now = new Date()
        if (schedule?.kind === 'once') {
          const at = String(schedule.at ?? '')
          if (!at) return Promise.resolve({ ok: false as const, error: 'invalid-once' as const })
          return Promise.resolve({
            ok: true as const,
            description: `${at.replace('T', ' ')} 一次`,
            nextRunAt: new Date(at).getTime() || null
          })
        }
        /* recurring：只认 mock 里用的「每天 H:MM」这一种写法（`0 9 * * *`）。 */
        const m = /^(\d+)\s+(\d+)\s+\*\s+\*\s+\*$/.exec(String(schedule?.cron ?? '').trim())
        if (!m) return Promise.resolve({ ok: false as const, error: 'invalid-cron' as const })
        const [h, min] = [Number(m[2]), Number(m[1])]
        const next = new Date(now)
        next.setHours(h, min, 0, 0)
        if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
        return Promise.resolve({
          ok: true as const,
          description: `每天 ${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`,
          nextRunAt: next.getTime()
        })
      },
      onChanged: noopSub,
      onNavigate: noopSub
    },

    /* 工作区快照：种子的 `WORKTREE_SNAPSHOT.items` 是空的，这里按会话的 focusRoot 现拼出记录——
       群里的团队（`branch` 由 `group-mock` 建团队时写入，或下面这张种子表）各挂一个工作副本，
       左侧团队行与成员条上的「分支标签」就靠它（`useWorktreeLabelOf` 查不到会回落目录名）。 */
    worktree: {
      list: () =>
        delay({
          ...WORKTREE_SNAPSHOT,
          items: [...WORKTREE_SNAPSHOT.items, ...worktreeItems()].filter(
            (w) => !removedWt.has(String(w.path).toLowerCase())
          )
        }),
      onChanged: noopSub,
      onSize: noopSub,
      /* 形状照 `WorktreeRootView`：设置 › 工作区 里「根目录」那一行要读 root / isDefault / defaultRoot。 */
      root: () => Promise.resolve({ ...wtRootView }),
      setRoot: (root: string) => {
        const next = String(root ?? '').trim()
        if (!next) return Promise.resolve({ ok: false as const, reason: 'bad-path' as const, message: '根目录不能为空。' })
        wtRootView = { root: next, isDefault: next === WT_DEFAULT_ROOT, defaultRoot: WT_DEFAULT_ROOT }
        return Promise.resolve({ ok: true as const, root: next, isDefault: next === WT_DEFAULT_ROOT })
      },
      precheck: () =>
        Promise.resolve({ ok: false, reason: 'no-git', candidates: [], branches: [] }),
      create: () => Promise.resolve({ ok: false, reason: 'error' }),
      /* 「清理工作副本」（P1-6）：真的从列表里去掉这条；分支默认保留（`deleteBranch` 不传即保留）。 */
      remove: (req: { path?: string; deleteBranch?: boolean }) => {
        const p = String(req?.path ?? '').trim()
        if (!p) return Promise.resolve({ ok: false as const, reason: 'not-found' as const, message: '找不到这个工作副本。' })
        const key = p.replace(/[\\/]+$/, '').toLowerCase()
        removedWt.add(key)
        // 预览里同步摘掉会话上的 focusRoot，界面上的分支 / 目录标签随之消失（真机由 worktree:changed 触发重取）。
        for (const row of mockSessions) {
          if (typeof row.focusRoot === 'string' && row.focusRoot.replace(/[\\/]+$/, '').toLowerCase() === key) {
            row.focusRoot = null
            delete row.branch
          }
        }
        persistChat()
        publishSessions()
        return Promise.resolve({
          ok: true as const,
          worktreeRemoved: true,
          dirRemoved: true,
          recordRemoved: true,
          branchRemoved: req?.deleteBranch === true,
          branchKept: req?.deleteBranch !== true,
          warnings: req?.deleteBranch === true ? [] : ['分支已保留（清理工作副本不删分支）']
        })
      },
      installDeps: () => Promise.resolve({ ok: false, reason: 'not-found' })
    },

    skills: {
      list: () => Promise.resolve([]),
      get: () => Promise.resolve(null),
      onChanged: noopSub,
      setEnabled: () => Promise.resolve({ ok: true })
    },

    mcp: {
      list: () => Promise.resolve([]),
      get: () => Promise.resolve(null),
      onStatus: noopSub,
      hasSecret: () => Promise.resolve(false)
    },

    provider: {
      listModels: () => delay(MODELS)
    },

    /* BrowserCapsule.tsx:65 直接下标访问 s.handoff / s.operating / s.current，
       缺任何一个都会抛 Cannot read properties of undefined。真实 getState 这三个都是对象
       （空对象表示「该会话没有标签」），不是可选字段——所以必须给空对象，不能省。 */
    browser: {
      getState: () =>
        Promise.resolve({ tabs: [], active: null, docked: false, handoff: {}, operating: {}, current: {} }),
      onState: noopSub,
      /* BrowserCapsule.tsx:93 直接 `useEffect(() => api.onLiveFrame(...))`；缺它同样会被 Proxy
         兜底成 Promise，卸载时崩。其余几个是预览卡会调的 IPC，补上避免再被兜底成 null。 */
      onLiveFrame: noopSub,
      thumbnail: () => Promise.resolve(null),
      liveStart: () => Promise.resolve(true),
      liveStop: () => Promise.resolve({ ok: true }),
      setPreviewPinned: () => Promise.resolve({ ok: true }),
      ready: () =>
        Promise.resolve({ tabs: [], active: null, docked: false, handoff: {}, operating: {}, current: {} })
    },

    update: {
      getState: () => Promise.resolve(updateState),
      check: () => checkUpdateMock(),
      download: () => downloadUpdateMock(),
      /* #285：取消下载（同主进程 `update:cancel`：打断下载并把状态推回 idle）。 */
      cancel: () => cancelUpdateMock(),
      install: () => Promise.resolve(),
      /* #285 只在预览存在：把更新状态直接摆成给定值（null = 回 idle）。用来在预览 / 判据里看
         downloading、error（下载失败带候选 / 检查失败）这些只有主进程真的下载才会出现的状态。 */
      __previewUpdate: (next: UpdateState | null) => {
        stopUpdateDownload()
        pushUpdateState(next ?? { phase: 'idle', acceptPreview: updateState.acceptPreview })
        return Promise.resolve(true)
      },
      /* 同主进程 `update:set-accept-preview`：非布尔不收（返回 false）；写成功返回 true 并推新 state。 */
      setAcceptPreview: (v: boolean) => Promise.resolve(typeof v === 'boolean' ? applyAcceptPreview(v) : false),
      /* 更新镜像地址（#158）：读当前值（空串 = 未配置）；写返回是否保存（非法值 false 且不改值）。 */
      getMirror: () => Promise.resolve(updateMirror),
      setMirror: (v: string) => Promise.resolve(setMirrorMock(v)),
      /* #277 预置公共 GitHub 代理开关：读当前值（默认关）；写返回是否保存（非布尔 false 且不改值）。 */
      getPresetProxies: () => Promise.resolve(usePresetProxiesMock),
      setPresetProxies: (v: boolean) => Promise.resolve(setPresetProxiesMock(v)),
      /* #277 候选更新源与测速结果：{ sources: [{ prefix, kind, speedBps, ttfbMs, chosen, measuredAt }] }。 */
      getSources: () => Promise.resolve(updateSourcesOverride ?? buildUpdateSources()),
      /* 只在预览存在：改 getSources 的结果（传 `{ sources: [] }` 或一条 measuredAt: null 的候选看「未测速」态，传 null 恢复默认）。 */
      __previewUpdateSources: (next: { sources: Array<Record<string, unknown>> } | null) => {
        updateSourcesOverride = next
        return Promise.resolve(true)
      },
      /* 只在预览存在：切合成测速结果的四种口径态——'fresh' 有 TTL 内测速并标 chosen / 'expired' 全过期（无 chosen、
       * speedBps / ttfbMs / measuredAt 全 null）/ 'placeholder' 只有下载成功占位（有 chosen、三字段全 null）/
       * 'cold' feed 侧没有缓存条目（开代理才列代理行并带测速）；非法值回 false。 */
      __previewUpdateSourcesMode: (mode: UpdateSourcesMockMode) => {
        if (mode !== 'fresh' && mode !== 'expired' && mode !== 'placeholder' && mode !== 'cold')
          return Promise.resolve(false)
        updateSourcesModeMock = mode
        return Promise.resolve(true)
      },
      onState: (cb: (state: UpdateState) => void) => {
        updateSubs.add(cb)
        return () => {
          updateSubs.delete(cb)
        }
      }
    },

    clipboard: {
      readText: () => Promise.resolve(''),
      writeText: () => Promise.resolve({ ok: true })
    },

    /* 事项总览（`items:overview`）。只读聚合，假数据按 9 个情景切（见 `itemsOverviewMock` 与 `ITEMS_SCENARIOS`）。
       `error` 情景必须真的 reject：界面的「读不到 + 重试」只有在 Promise 失败时才走得到。
       去 AI 摘要后与 preload 一致只有 `overview` 一个方法（不再有变更事件订阅）。 */
    items: {
      overview: () =>
        readItemsScenario() === 'error'
          ? new Promise((_, reject) =>
              setTimeout(() => reject(new Error('dev-mock: items:overview 读不到（error 情景）')), 40)
            )
          : delay(itemsOverviewMock())
    },

    /* 变更汇总（#113，`release:summary`）。只读聚合，假数据见 `releaseSummaryMock`：
       默认有看板；`?release=none` 切到「没接看板」形态。 */
    release: {
      summary: () => delay(releaseSummaryMock())
    },

    fs: {
      openFolder: () => Promise.resolve(null),
      revealFolder: () => Promise.resolve({ ok: true }),
      readDir: () => Promise.resolve([]),
      readFile: () => Promise.resolve({ ok: false, error: 'preview' }),
      writeFile: () => Promise.resolve({ ok: true }),
      droppedEntries: () => Promise.resolve([]),
      pickAttachments: () => Promise.resolve([]),
      attachmentImage: () => Promise.resolve(null),
      pasteAttachment: () => Promise.resolve({ ok: false })
    },

    deliverables: {
      open: () => Promise.resolve({ ok: true }),
      reveal: () => Promise.resolve({ ok: true }),
      openFile: () => Promise.resolve({ ok: true }),
      /* #170：交付卡按会话 + 调用 id 取条目；原型是否带 preview 由 above 的登记表决定。 */
      inspect: (sid: string, toolUseId: string) => delay(deliverableInfos(sid, toolUseId)),
      thumbnail: () => Promise.resolve(null)
    },

    /* #170：`previews:ensure`（手动重新登记原型）。成功写进 mock 登记表 → 再 inspect 就带 preview；
       `?deliverPreview=fail` 时回「产物不存在」失败，验行内红字。 */
    previews: {
      ensure: (
        sid: string,
        opts?: { kind?: 'mobile' | 'pc'; id?: string; title?: string; source?: string }
      ) => {
        const kind = opts?.kind === undefined ? 'mobile' : opts.kind
        const id = opts?.id === undefined ? kind : opts.id
        const source = typeof opts?.source === 'string' ? opts.source : ''
        if (PREVIEW_FAIL) {
          const label = kind === 'pc' ? 'PC 原型' : '手机原型'
          const dir = kind === 'pc' ? 'pc-preview' : 'mobile-preview'
          /* 与主进程 `previews.ts` 的 `not-built` 同口径：只说产物路径约定，不写死本机绝对路径或构建脚本名
             （那句是给所有用户看的，用户项目里没有本仓的 `E:\deva` 与 `npm run …`）。 */
          return delay({
            ok: false as const,
            error: 'not-built' as const,
            message: `${label}产物不存在：请先把原型生成到该目录（out/${dir}/index.html）。`
          })
        }
        registeredPreviews.set(previewKey(sid, source), { id, kind, source })
        return delay({
          ok: true as const,
          preview: {
            id,
            sessionId: sid,
            kind,
            source,
            path: `/preview/${sid}/${id}/`,
            localUrl: `http://127.0.0.1:17800/preview/${sid}/${id}/`,
            lanUrl: null
          },
          reused: false
        })
      }
    },

    /* 看板（命名空间 board，通道 taskboard:*）。形状照 preload/index.ts:1250 与
       main/services/board.ts 的导出函数 + BoardWriteResult。
       预览态要能真的拖、真的确认、真的加评论，所以是一份可变的内存表，不是只读快照。
       onChanged 的回调带全量卡（真实广播是 send('taskboard:changed', listCards())）。 */
    board: {
      /* 看板列里显示的卡：未结项 + 未丢弃（软删）。回收站 / 已结项各有独立通道。 */
      list: () =>
        delay(
          boardCards
            .filter((c) => !c.closedAt && !c.discardedAt)
            /* 列内顺序对齐真机：真机 `listCards()` 按 `a.seq - b.seq` 升序（board.ts:930）。
               mock 原先不排序，导致 5173 预览的列内顺序与真机不一致。 */
            .sort((a, b) => Number(a.seq) - Number(b.seq))
            .map((c) => ({ ...c }))
        ),
      get: (id: string) => Promise.resolve(cardById(id) ?? null),
      /* ── #57 误挂纠正 ──
       * 预览态不按 sessionId 过滤（见 `mockCorrections` 注释），保证打开哪个会话都看得到演示数据。
       * 一条能真迁（改 mock 卡 + 广播），一条固定回 stale（演示失败路径）。 */
      correctionList: (_sessionId: string) =>
        delay(mockCorrections.filter((p) => !p.appliedAt).map((p) => ({ ...p }))),
      correctionConfirm: (proposalId: string) => {
        const p = mockCorrections.find((x) => x.proposalId === proposalId)
        if (!p) return delay({ ok: false, reason: 'not-found', message: `没有这条纠正提议：${proposalId}` })
        if (p.appliedAt) return delay({ ok: true, message: '这条纠正已经执行过，不重复迁移' })
        if (p.proposalId === 'corr_preview_reject')
          return delay({ ok: false, reason: 'stale', message: '源卡已变化：提议之后被修改，请让 AI 重新提议' })
        const src = cardById(p.source.cardId)
        const tgt = cardById(p.target.cardId)
        if (!src || !tgt)
          return delay({ ok: false, reason: 'not-found', message: '源卡或目标卡已不存在，纠正作废' })
        /* **在副本上改、再整体替换回 `boardCards`**：种子卡对象被 `board-data.ts` 按引用复用，
           直接 `splice` 会连种子一起改掉，刷新后种子也带着脏数据（实测）。 */
        const srcNext: Record<string, unknown> = { ...src }
        const tgtNext: Record<string, unknown> = { ...tgt }
        for (const r of p.records) {
          const field = CORRECTION_ARRAY[r.kind]
          if (!field) continue
          const from = Array.isArray(srcNext[field]) ? (srcNext[field] as Array<Record<string, unknown>>) : []
          /* 评论连带整条回复线程（一级 + 它的直接回复），与真机 `planMove` 同口径。 */
          const moving =
            r.kind === 'comment'
              ? from.filter((c) => correctionIdOf('comment', c) === r.recordId || c.parentId === r.recordId)
              : from.filter((c) => correctionIdOf(r.kind, c) === r.recordId)
          if (!moving.length) continue
          srcNext[field] = from.filter((c) => !moving.includes(c))
          const to = Array.isArray(tgtNext[field]) ? (tgtNext[field] as Array<Record<string, unknown>>) : []
          tgtNext[field] = [...to, ...moving]
        }
        const now = Date.now()
        const comments = Array.isArray(tgtNext.comments)
          ? (tgtNext.comments as Array<Record<string, unknown>>)
          : []
        tgtNext.comments = [
          ...comments,
          {
            id: `corr_${proposalId}`,
            authorId: 'deva-correction',
            authorName: '看板归属纠正',
            createdAt: now,
            body: `【看板归属纠正】从 #${String(src.seq)}「${String(src.title)}」迁移了 ${p.records.length} 项记录到本卡。`
          }
        ]
        srcNext.updatedAt = now
        tgtNext.updatedAt = now
        boardCards = boardCards.map((c) =>
          c.id === srcNext.id ? srcNext : c.id === tgtNext.id ? tgtNext : c
        )
        p.appliedAt = now
        notifyBoard()
        return delay({
          ok: true,
          message: `已把 ${p.records.length} 项记录从 #${String(src.seq)} 迁移到 #${String(tgt.seq)}「${String(tgt.title)}」`
        })
      },
      /* ── 项目（多项目）──
       * ⚠️ **必须显式实现，不能靠 Proxy 兜底。**
       * 兜底返回 `Promise.resolve(null)`：对 `listProjects` 就是「零项目」→ 选择器
       * 拿不到名字，只能显示当前 id（实测界面上就是那个 `default`）；
       * 对 `onProjectsChanged` 更糟 —— 调用方 `return` 它的结果当 effect 清理函数，
       * React 卸载时调 `null()`，报 `destroy is not a function`，`BoardPane` 整块白屏。
       * 这两处正好是 `bridge.ts` 文件头第 15 行说的「首屏方法必须给真实形状」。
       *
       * 预览态给两个项目：默认项目（所有演示卡都归它，`projectId` 缺省按它解释）以及
       * 一个**超长名字的项目**（#142 极限长文本样例，验选择器与卡详情页项目名的省略 / 折行）。
       * 默认项目放在第一个：`useBoardProjects` 当前项目不在列表里时回落到 `list[0]`，
       * 放第一个才能保证打开预览仍是「默认项目」、看得到全部演示卡。 */
      listProjects: () => delay(mockProjects()),
      getProject: (id: string) =>
        Promise.resolve(mockProjects().find((p) => p.id === id) ?? null),
      createProject: (input: { name?: string }) =>
        Promise.resolve({ ok: true, card: { id: 'mock-proj', name: String(input?.name ?? ''), root: null, createdAt: Date.now(), updatedAt: Date.now() } }),
      updateProject: (id: string, patch: { name?: string }) =>
        Promise.resolve({ ok: true, card: { id, name: String(patch?.name ?? ''), root: null, createdAt: Date.now(), updatedAt: Date.now() } }),
      archiveProject: () => Promise.resolve({ ok: true, card: null }),
      unarchiveProject: () => Promise.resolve({ ok: true, card: null }),
      deleteProject: () => Promise.resolve({ ok: true, card: null }),
      /** 订阅类**一律 `noopSub`**：返回值必须是函数（见文件头第 15 行）。 */
      onProjectsChanged: noopSub,
      create: (input: Record<string, unknown>) => {
        const parentId = typeof input?.parentId === 'string' ? input.parentId.trim() : ''
        let parent: Record<string, unknown> | undefined
        if (parentId) {
          parent = cardById(parentId)
          if (!parent)
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: `父卡不存在：${parentId}`
            })
          if (parent.parentId)
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: `父卡 ${parentId} 自己就是子卡，子卡不许再有子卡（只准一层）`
            })
          if (parent.closedAt)
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: `父卡 ${parentId} 已结项，不能再往它下面加子卡`
            })
          if (parent.discardedAt)
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: `父卡 ${parentId} 在回收站里，先恢复再加子卡`
            })
        }
        lastSeq += 1
        const seq = lastSeq
        const now = Date.now()
        /* 建子卡的归一规则照抄主进程 `createCard`：继承父卡列与项目、`childOrder` 追加末尾
           （`childOrder ?? seq` 最大值 +1）、`childState` 缺省 `pending`、`draft` 跟随父卡
           （草稿父卡允许建子卡，子卡一起草稿）。 */
        const childOrder = parent
          ? boardCards
              .filter((c) => c.parentId === parentId)
              .reduce(
                (max, c) =>
                  Math.max(
                    max,
                    (c.childOrder as number | undefined) ?? (c.seq as number | undefined) ?? 0
                  ),
                0
              ) + 1
          : undefined
        const draft = parent ? parent.draft !== false : input?.draft !== false
        const column = parent ? (parent.column as string) : ((input?.column as string) ?? 'clarify')
        const projectId = parent
          ? typeof parent.projectId === 'string'
            ? parent.projectId
            : ''
          : typeof input?.projectId === 'string'
            ? input.projectId
            : ''
        const card = {
          id: `card_mock_${now}`,
          seq,
          title: String(input?.title ?? ''),
          kind: (input?.kind as string) ?? 'req',
          /* 归类还是工作项（#36 第十四批）。**缺省 `'item'`**：老调用方（工具建卡、
             AI 建卡）都没有这个概念，一律当工作项，不能因为少个字段就变成归类。
             `kind`（需求板 / Bug 板）与本字段无关，两个都要写 —— 一张归类照样属于某块板。 */
          cardType: input?.cardType === 'category' ? 'category' : 'item',
          column,
          draft,
          dragged: false,
          createdAt: now,
          updatedAt: now,
          /* 进入当前列的时刻：停滞天数按它算（见 `board-protocol.ts` 的 `enteredColumnAt`）。
             新建卡落在 `clarify`，所以此刻就是进列时刻。**只在换列时写，别的写入不碰它**。 */
          enteredColumnAt: now,
          comments: [],
          creator: input?.creator ?? { id: 'user', name: '本机用户' },
          ...(projectId ? { projectId } : {}),
          ...(parentId ? { parentId } : {}),
          ...(childOrder !== undefined ? { childOrder } : {}),
          ...(parentId ? { childState: 'pending' as const } : {}),
          /* 来源会话（谁建的这张卡）。AI 用 board_create 建卡时会带上，
             界面上靠 `draft && sessionId === 当前会话` 判「本会话建的草稿」。缺省不写。 */
          ...(typeof input?.sessionId === 'string' && input.sessionId ? { sessionId: input.sessionId } : {}),
          ...(typeof input?.sessionTitle === 'string' && input.sessionTitle ? { sessionTitle: input.sessionTitle } : {})
        }
        boardCards = [...boardCards, card]
        return Promise.resolve(okCard(card))
      },
      update: (input: Record<string, unknown>) => {
        const id = String(input?.id ?? '')
        const cur = cardById(id)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const next = { ...cur, ...input, updatedAt: Date.now() }
        boardCards = boardCards.map((c) => (c.id === id ? next : c))
        return Promise.resolve(okCard(next))
      },
      /* 软删除：打 `discardedAt` 时间戳，不真删（进回收站，30 天内可恢复）。
         恢复时列与卡号原样保留 —— `discardedAt` 清掉即可，`column`/`seq` 从未动过。

         **有子卡的卡（归类）不许删**：子卡的 `parentId` 会指向一张进了回收站的卡，
         于是子卡既不在左栏归类组（归类没了）、也不在列里（它自己是子卡但归类不渲染）——
         一张真实存在、能导出、却**在任何地方都看不见**的孤儿卡。要删先摘出或解散。 */
      remove: (id: string) => {
        const cur = cardById(id)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const kids = boardCards.filter((c) => c.parentId === cur.id && !c.discardedAt && !c.closedAt)
        if (kids.length > 0)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `这是归类，名下还有 ${kids.length} 项。先移走这些项，或解散归类，再删它`,
            card: cur
          })
        const next = { ...cur, discardedAt: Date.now(), updatedAt: Date.now() }
        boardCards = boardCards.map((c) => (c.id === id ? next : c))
        notifyBoard()
        return Promise.resolve({ ok: true as const, card: next })
      },
      /* 回收站列表：带 `discardedAt` 且未结项的卡（结项优先，不该同时进回收站）。
         附带 `discardedAt` 供界面算「剩余 N 天」。 */
      listTrash: () =>
        delay(
          boardCards
            .filter((c) => c.discardedAt && !c.closedAt)
            .map((c) => ({ ...c }))
        ),
      /* 从回收站恢复：清掉 `discardedAt` 即回到原来的列、卡号不变（`column`/`seq` 全程没动）。 */
      restoreDiscarded: (id: string) => {
        const cur = cardById(id)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        if (!cur.discardedAt) return Promise.resolve({ ok: false as const, reason: 'invalid' })
        const next: Record<string, unknown> = { ...cur, updatedAt: Date.now() }
        delete next.discardedAt
        boardCards = boardCards.map((c) => (c.id === id ? next : c))
        return Promise.resolve(okCard(next))
      },
      /* 已结项列表（归档视图「已结项」tab）。 */
      listClosed: () =>
        delay(
          boardCards
            .filter((c) => c.closedAt)
            .map((c) => ({ ...c }))
        ),
      /* 重新打开一张已结项卡：清 `closedAt`/`closeout`，回到它结项时所在的列（column 没动过）。 */
      reopen: (id: string) => {
        const cur = cardById(id)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        if (!cur.closedAt) return Promise.resolve({ ok: false as const, reason: 'invalid' })
        const next: Record<string, unknown> = { ...cur, updatedAt: Date.now() }
        delete next.closedAt
        delete next.closeout
        boardCards = boardCards.map((c) => (c.id === id ? next : c))
        return Promise.resolve(okCard(next))
      },
      /*
       * 结项按钮 → 打开这张卡的结项对话。真机走 `taskboard:launch-closeout`（主进程建/取会话，
       * 回 `{ ok, sessionId }`）。预览态没有主进程建会话，直接指到种子里放有结项卡的那条会话
       * （`sess_preview_1` 的 `reqcloseout_*`），让「点结项 → 跳到会话里那张卡」整条链路能演出来。
       */
      launchCloseout: (_cardId: string) =>
        delay({ ok: true as const, sessionId: 'sess_preview_1', created: false }),
      /*
       * 结项落板（`taskboard:closeout`）。
       *
       * 真机上「点结项」走的是 `launchCloseout` → 会话里 AI 出结项卡 → 人确认 → 主进程写板；
       * 但**主进程也暴露了直写通道**（`req-resolve.ts` 最后调的就是 `closeoutCard`），
       * 所以预览里必须实现它——否则详情页 / 任何直接调它的入口在 mock 下都是空的。
       *
       * ## 校验逐条照抄 `main/services/board-card.ts` 的 `closeoutCard`
       *
       * | 顺序 | 条件 | 结果 | 出处 |
       * | --- | --- | --- | --- |
       * | 1 | 卡不存在 | `not-found` | board-card.ts:807 |
       * | 2 | 已结项 | `invalid`「不覆盖原结论」 | board-card.ts:808 |
       * | 3 | 列不是 `building` | `invalid`「只能在『实现中』结项」 | board-card.ts:838 |
       * | 4 | 在回收站里 | `invalid`「不能结项」 | board-card.ts:846 |
       * | 5 | `closeoutGate` 不过 | `invalid` + 具体缺什么 | board-card.ts:863 |
       *
       * **第 3 与第 4 的顺序不能换**（主进程注释 board-card.ts:834 写明了理由）：一张两个标记
       * 都有的卡该说「已经结项过」，而不是「只能在实现中结项」。
       *
       * ## `closeoutGate`（`shared/board-gates.ts`，与主进程同一份判定）两道门
       *
       * - **留痕**：决策 / 验收 / 提交各要 ≥1（`board-record-gaps.ts:89` 的 `missingCoreRecords`）。
       *   两条豁免：**有子卡的卡豁免**（它是容器，账在子卡上）、**`childState === 'dropped'` 豁免**
       *   （决定不做，本来就没有提交）。
       * - **子卡结算**：名下的活子卡必须全 `done` / `dropped`（`shared/board-gates.ts` 的 `unsettledChildren`）。
       *   搁置中的子卡**不算结算**（`childState` 还是原来那一态，没做就是没做）。
       *
       * ## 与主进程的一处故意不同：内容为空不拒
       *
       * 主进程 `closeoutCard` **不检查四项内容空不空**（board-card.ts:797：「存下来、别丢用户填的
       * 东西」；界面的提交按钮自己拦）。所以 mock 也不拦，保持一致。
       */
      closeout: (cardId: string, values: Record<string, unknown>) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        if (cur.closedAt)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '这张卡已经结项过，不覆盖原结论',
            card: cur
          })
        if (effectiveTypeOf(cur) !== 'category' && cur.column !== 'building')
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `只能在「实现中」结项（当前在「${COLUMN_LABEL[String(cur.column)] ?? String(cur.column)}」）`,
            card: cur
          })
        if (cur.discardedAt)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '这张卡在回收站里，不能结项',
            card: cur
          })
        /* 与真机缺省档一致（`level=off` → `gateOpts()` 的 `requireFailFirst: false`）：预览里的卡不该
           因为缺省档就永远挂着「先失败后通过」缺口，那样看起来像永远结不了项。
           `testGapOf` 不传（预览没有 git 与项目根），只能靠占位参数跳过它。 */
        const gate = closeoutGate(cur as never, boardCards as never, undefined, MOCK_GATE_OPTS)
        if (!gate.ok)
          return Promise.resolve({ ok: false as const, reason: 'invalid', message: gate.message, card: cur })
        const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
        const now = Date.now()
        const next = {
          ...cur,
          closeout: {
            stable1: s(values?.stable1),
            stable2: s(values?.stable2),
            improve1: s(values?.improve1),
            improve2: s(values?.improve2),
            closedAt: now
          },
          closedAt: now,
          updatedAt: now
        }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },
      /*
       * 子卡状态 / 搁置。真机走 `taskboard:child-state`，preload 暴露 `board.childState`；
       * 这里保持同名同形，签名 `{ cardId, state? | shelved? }`。
       *
       * 校验逐条照抄 `main/services/board-child.ts`，包括拒绝文案：
       * - 不是子卡 → `invalid`「这张卡不是子卡（没有 parentId）…」（board-child.ts:62）
       * - `state` 不在四态 → `invalid`（board-child.ts:70）
       * - **已搁置 → `invalid`「先解冻再改状态」**（board-child.ts:78）。
       *   注意主进程的顺序：先判四态、后判搁置，所以「搁置中 + 传个非法状态」报的是状态非法。
       * - 改成同一个状态 → **照常成功**（幂等，board-child.ts:52）
       * - 搁置：幂等时**不刷新时间戳**、不落盘（board-child.ts:120）；`childState` 一个字都不动。
       * - `state` 与 `shelved` 同时传 → `invalid`（与工具层 `runBoardChildState` 同口径，
       *   不能静默挑一个）。
       *
       * **两处与主进程的差异，都是我特意没复刻的**：
       * ① 主进程 `writableCard` 会拦「已结项 / 在回收站里」（board-store.ts:565），mock 没有结项中的
       *    子卡这条路径（子卡不能结项），但**回收站拦截补上了**；
       * ② 主进程 `touchClaim` 会记「谁改的」（认领留痕）——预览没有认领身份，不写。
       */
      childState: (arg: { cardId?: string; state?: string; shelved?: boolean }) => {
        const cur = cardById(String(arg?.cardId ?? ''))
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        if (cur.closedAt)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '这张卡已经结项，不能再改',
            card: cur
          })
        if (cur.discardedAt)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '这张卡在回收站里，先恢复再操作',
            card: cur
          })
        if (arg?.state !== undefined && arg?.shelved !== undefined)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message:
              'state 与 shelved 只能给一个：state 是「做到哪」（做完了 / 不做了），shelved 是「先不做」。',
            card: cur
          })
        if (!cur.parentId)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '这张卡不是子卡（没有 parentId），它没有「子卡状态」；父卡的进度在列上',
            card: cur
          })
        /* 父子互锁（#150）：所属归类已结项时，改状态 / 搁置都拒。 */
        const lockedParent = closedParentReject(cur)
        if (lockedParent) return Promise.resolve(lockedParent)
        const now = Date.now()
        const shelvedNow = typeof cur.shelvedAt === 'number' && cur.shelvedAt > 0
        let next: Record<string, unknown>
        if (typeof arg?.shelved === 'boolean') {
          /* 搁置 / 解冻：幂等时不刷时间戳（否则「搁置了多久」变成「最后一次点它是什么时候」）。 */
          if (shelvedNow === arg.shelved) return Promise.resolve({ ok: true as const, card: cur })
          next = { ...cur, updatedAt: now }
          if (arg.shelved) next.shelvedAt = now
          else delete next.shelvedAt
        } else {
          const state = String(arg?.state ?? '')
          if (!['pending', 'doing', 'done', 'dropped'].includes(state))
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: `状态只能是 pending / doing / done / dropped 之一，收到：${state}`,
              card: cur
            })
          if (shelvedNow)
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: '这张子卡已搁置，先解冻再改状态',
              card: cur
            })
          next = { ...cur, childState: state, updatedAt: now }
        }
        boardCards = boardCards.map((c) => (c.id === cur.id ? next : c))
        return Promise.resolve(okCard(next))
      },
      /*
       * 改归属（拖进 / 拖出归类）。真机走 `taskboard:assign-child`，preload 暴露
       * `board.assignChild`；这里保持同名同形。
       *
       * 校验与归一逐条对齐主进程 `board-child.ts` 的 `assignChild`：
       * - 同父重复挂入 → 幂等返回、**不重排**；独立卡再移出 → 幂等返回；
       * - 父卡必须存在、不是自己、不是子卡；已结项 / 在回收站 → `invalid`；
       * - **父卡必须是归类**（`effectiveCardType`），草稿归类 → `forbidden`；
       * - 自己名下已有子卡或自己是归类 → `invalid`；跨项目 → `invalid`；
       * - `childOrder` 追加末尾 = 现有兄弟最大 `childOrder ?? seq` + 1；
       * - `childState` 缺省 `pending`（已有状态保留）；`draft` 跟随父卡。
       */
      assignChild: (arg: { cardId?: string; parentId?: string | null }) => {
        const cur = cardById(String(arg?.cardId ?? ''))
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        if (cur.closedAt || cur.discardedAt)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: cur.closedAt ? '这张卡已经结项，不能再改' : '这张卡在回收站里，先恢复再操作',
            card: cur
          })
        /* 父子互锁（#150）：从已结项归类里摘出 / 改挂别的归类也算改写这张工作项。 */
        const lockedParent = closedParentReject(cur)
        if (lockedParent) return Promise.resolve(lockedParent)
        const pid = typeof arg?.parentId === 'string' ? arg.parentId.trim() : ''
        const now = Date.now()
        if (!pid) {
          if (!cur.parentId) return Promise.resolve({ ok: true as const, card: cur })
          /* 脱离归类：清掉子卡专属字段，避免留下「没有父卡的子卡」（那种卡界面上说不通）。
             **`draft` 不动**：它是从归类继承来的，摘出只是「不再属于这个归类」，
             不是「这张卡成立」——转正是人的动作（`confirmDraft`），不能顺手替用户做。 */
          const next: Record<string, unknown> = { ...cur, updatedAt: now }
          delete next.parentId
          delete next.childOrder
          delete next.childState
          delete next.shelvedAt
          boardCards = boardCards.map((c) => (c.id === cur.id ? next : c))
          return Promise.resolve(okCard(next))
        }
        /* 同父幂等：重复点击 / 重试不该把卡片挪到末尾。 */
        if (cur.parentId === pid) return Promise.resolve({ ok: true as const, card: cur })
        const parent = cardById(pid)
        if (!parent)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `父卡不存在：${pid}`,
            card: cur
          })
        if (parent.id === cur.id)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '不能把一张卡挂到它自己下面',
            card: cur
          })
        if (parent.parentId)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `父卡 ${pid} 自己就是子卡，子卡不许再有子卡（只准一层）`,
            card: cur
          })
        if (parent.closedAt)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `父卡 ${pid} 已结项，不能再往它下面挂卡`,
            card: cur
          })
        if (parent.discardedAt)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `父卡 ${pid} 在回收站里，先恢复再挂卡`,
            card: cur
          })
        if (effectiveTypeOf(parent) !== 'category')
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `父卡 ${pid} 不是归类（工作项不能挂子卡）`,
            card: cur
          })
        /* **草稿归类不许挂卡**：子卡的 `draft` 跟随父卡（见下方 `draft: parent.draft`），
           挂进去会跟着变草稿、从列里消失（草稿开关），用户会以为「东西丢了」。
           而草稿转正是人的动作（`confirmDraft`），不能借挂一张卡绕过这一步。 */
        if (parent.draft === true)
          return Promise.resolve({
            ok: false as const,
            reason: 'forbidden',
            message: '这张归类还是草稿，先确认它再往里挂',
            card: cur
          })
        if (hasChildren(cur, boardCards) || effectiveTypeOf(cur) === 'category')
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '这张卡自己是归类（名下已有子卡），不能再挂到别的归类下',
            card: cur
          })
        if (projectOf(parent) !== projectOf(cur))
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `不能跨项目挂：这张卡属于 ${projectOf(cur)}，父卡属于 ${projectOf(parent)}`,
            card: cur
          })
        const siblings = boardCards.filter((c) => c.parentId === pid && c.id !== cur.id)
        const maxOrder = siblings.reduce(
          (m, c) =>
            Math.max(
              m,
              (c.childOrder as number | undefined) ?? (c.seq as number | undefined) ?? 0
            ),
          0
        )
        const next = {
          ...cur,
          parentId: pid,
          childOrder: maxOrder + 1,
          /* 子卡状态缺省 `pending`（显式写出来，免得出导出的 JSON 两副样子）；
             已经是子卡（在别的归类下）时保留原状态——搬家不该把「做完了」变回「没开始」。 */
          childState: cur.childState ?? 'pending',
          /* 子卡的 draft 跟随父卡（board-card.ts:188），与主进程建子卡同口径。 */
          draft: parent.draft === true,
          updatedAt: now
        }
        boardCards = boardCards.map((c) => (c.id === cur.id ? next : c))
        return Promise.resolve(okCard(next))
      },
      /*
       * confirmDraft 的真实语义（`board-card.ts:338`，方案 D9 / #15）：只清 `draft`/`dragged`，
       * **列不动、`enteredColumnAt` 也不动**——转正只表示「这张卡成为真卡」，不是过质量门
       * （推进是 F 卡确认 / 手动拖动的事）。此前这里错写成「前进一列」，会让点确认的卡
       * 从「待澄清」自动跳「澄清确认」，与主进程真机行为不符。
       */
      confirmDraft: (id: string) => {
        const cur = cardById(id)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const now = Date.now()
        const next = {
          ...cur,
          draft: false,
          dragged: false,
          updatedAt: now
        }
        boardCards = boardCards.map((c) => (c.id === id ? next : c))
        return Promise.resolve(okCard(next))
      },
      /* addComment(cardId, input) —— 与 `main/services/board.ts` 的三条回复规则一致：
         ① parentId 必须指向本卡存在的评论；② 指向二级时挂到它的一级父；
         ③ 回复已解决的一级评论 → 把它重新打开（resolved: false）。 */
      addComment: (cardId: string, input: Record<string, unknown>) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        if (!String(input?.authorId ?? '').trim())
          return Promise.resolve({ ok: false as const, reason: 'invalid', message: 'authorId 不能为空' })
        const list = (cur.comments as Array<Record<string, unknown>>) ?? []
        const rawParent = String(input?.parentId ?? '').trim()
        let parentId: string | undefined
        let reopen: Record<string, unknown> | undefined
        if (rawParent) {
          const target = list.find((x) => x.id === rawParent)
          if (!target)
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: '要回复的那条评论不存在（或不属于这张卡）'
            })
          if (target.parentId) {
            parentId = String(target.parentId)
            reopen = list.find((x) => x.id === parentId)
          } else {
            parentId = String(target.id)
            reopen = target
          }
        }
        const at = Date.now()
        const comment = {
          id: nextMockId('cm_mock'),
          authorId: String(input.authorId),
          authorName: String(input.authorName ?? input.authorId),
          createdAt: at,
          body: String(input.body ?? ''),
          ...(parentId ? { parentId } : {}),
          /* resolved 只落在一级评论上：二级不承载解决状态（与主进程同口径）。 */
          ...(!parentId && input.resolved === true ? { resolved: true } : {}),
          /* blocking 同样只落在一级评论上；**不传就不写**，缺省由 shared 的
             `isBlockingComment` 按作者判（人写算待处理、AI 写算记录）。 */
          ...(!parentId && input.blocking !== undefined ? { blocking: input.blocking === true } : {}),
          ...(input.systemNote ? { systemNote: String(input.systemNote) } : {})
        }
        /* 重开只改 resolved，不动 createdAt / 正文：历史顺序不能变。 */
        const comments = [
          ...list.map((x) => (reopen && x.id === reopen.id && x.resolved ? { ...x, resolved: false } : x)),
          comment
        ]
        const next = { ...cur, comments, updatedAt: at }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next as never))
      },
      /* setCommentResolved(cardId, commentId, resolved) —— 只对一级有效（二级返回 invalid）。 */
      setCommentResolved: (cardId: string, commentId: string, resolved: boolean) =>
        setRootCommentFlag(
          cardId,
          commentId,
          'resolved',
          resolved === true,
          '这是一条回复（二级评论），不承载解决状态'
        ),
      /* setCommentBlocking(cardId, commentId, blocking) —— 待处理 / 记录切换，同样只对一级有效。
         与 `setCommentResolved` 共用 `setRootCommentFlag`（查卡、拒二级、写回重算同一套）。 */
      setCommentBlocking: (cardId: string, commentId: string, blocking: boolean) =>
        setRootCommentFlag(
          cardId,
          commentId,
          'blocking',
          blocking === true,
          '这是一条回复（二级评论），不承载待处理标记'
        ),
      /* removeComment(cardId, commentId) —— 删一级评论会**连它的二级回复一起删**。
         `removed` 是实际删掉的条数（含回复本身），界面据此提示「连同 N 条回复一起删」。
         与真实实现同口径：删一级 = 1 + 它的回复数；删二级 = 1。 */
      removeComment: (cardId: string, commentId: string) => {
        const found = findComment(cardId, commentId)
        if (!found) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const { card: cur, list, target } = found
        /* 一级的删除范围 = 自己 + parentId 指向它的回复；二级只删自己。 */
        const doomed = new Set<string>([commentId])
        if (!target.parentId) {
          for (const x of list) {
            if (x.parentId === commentId) doomed.add(String(x.id))
          }
        }
        const next = {
          ...cur,
          comments: list.filter((x) => !doomed.has(String(x.id))),
          updatedAt: Date.now()
        }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve({ ...okCard(next as never), removed: doomed.size })
      },
      /* unclaim(cardId, sessionId) —— 撤掉**那一个会话**的认领，其它会话的认领不动。
         认领本来就没了时返回 `not-found`（界面要提示，不能静默）。 */
      unclaim: (cardId: string, sessionId: string) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const claims = (cur.claims as Array<Record<string, unknown>>) ?? []
        const kept = claims.filter((c) => c.sessionId !== sessionId)
        if (kept.length === claims.length)
          return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const next = { ...cur, claims: kept, updatedAt: Date.now() }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next as never))
      },
      /* claim(cardId, sessionId, sessionName?) —— 让一个会话认领这张卡（写 claims）。
         已认领则只刷新 lastActiveAt，不重复追加（同主进程 `claim` 的语义）。
         会话页「草稿卡确认」用它做「确认后关联」。 */
      claim: (cardId: string, sessionId: string, sessionName?: string) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const claims = (cur.claims as Array<Record<string, unknown>>) ?? []
        const now = Date.now()
        const exists = claims.some((c) => c.sessionId === sessionId)
        const nextClaims = exists
          ? claims.map((c) => (c.sessionId === sessionId ? { ...c, lastActiveAt: now } : c))
          : [...claims, { sessionId, name: sessionName ?? sessionId, lastActiveAt: now }]
        const next = { ...cur, claims: nextClaims, updatedAt: now }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        notifyBoard()
        return Promise.resolve({ ok: true as const, card: next })
      },
         /* ───── 决策 ─────
         三个方法都只写内存。真实实现里 `addDecision` 要拦 `reason` 为空（AI 会调这条路，
         界面的校验管不到它），`setDecisionStatus` 要拦「写 confirmed 的是不是人」。 */
      addDecision: (cardId: string, input: Record<string, unknown>) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        /* 三条必填校验：`reason` / `conclusion` / `scope` 与主进程 `board-decision.ts:61-63`
           逐条对齐（`reason: 'invalid'` + 同一句 message）。**mock 不能自造 reason 字面量**：
           `BoardWriteResult` 只允许 `not-found|write-failed|invalid|forbidden|conflict`，
           越界的值在界面按 `reason` 分支时对不上，接真机就会分叉。 */
        if (!String(input?.conclusion ?? '').trim())
          return Promise.resolve({ ok: false as const, reason: 'invalid', message: '决策的结论不能为空' })
        if (!String(input?.reason ?? '').trim())
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '决策的理由不能为空（只有结论没法复用）'
          })
        if (!String(input?.scope ?? '').trim())
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '决策的生效范围（scope）不能为空'
          })
        const at = Date.now()
        const decision = {
          id: `dc_mock_${at}_${Math.random().toString(36).slice(2, 6)}`,
          conclusion: String(input.conclusion),
          ...(String(input.rejected ?? '').trim() ? { rejected: String(input.rejected) } : {}),
          reason: String(input.reason),
          scope: String(input.scope),
          stage: String(input.stage ?? 'detail'),
          status: String(input.status ?? 'proposed'),
          ...(input.supersedes ? { supersedes: String(input.supersedes) } : {}),
          decidedBy: String(input.decidedBy ?? 'user'),
          createdAt: at
        }
        const list = [...(((cur.decisions as unknown[]) ?? []) as unknown[]), decision]
        const next = { ...cur, decisions: list, updatedAt: at }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },
      /* 改状态。四处与主进程 `board-decision.ts` 的 `setDecisionStatus` **逐条对齐**——别按
         「mock 宽松点没事」处理：mock 比真机宽松正是这轮踩到的坑（预览里点得通、接真机回 `invalid`，
         用户以为功能坏了）。对齐的是：
           1. `superseded` **必须给 `supersedes`**（协议要求，缺了主进程直接 invalid）；
           2. **只有待确认 / 已确认能被标失效**：已驳回（这条方案本身被否过）、已失效（已在链上）
              再被取代会让取代链断在半路，主进程回 invalid，mock 也要回；
           3. 状态真变了才写 `decidedAt`（`confirmed → confirmed` 只改结论不算新裁决）；
           4. 确认一条带 `replaces` 的候选 = **两笔写**：本条 `confirmed` + 它要取代的旧条 `superseded`
              （旧条 `supersedes` 反向指向本条），意图随后清掉；旧条已不可被取代时只清意图、不报错
              （不能因为一条失效的意图让用户确认不了）。`replace === false`（「仅采纳新的」）
              = **只确认本条、旧条原样留着**，同样把 `replaces` 意图清掉。
         **第 5 个参数 `rejectReason`** 与 `BoardDecisionStatusInput.rejectReason` 同口径：
         驳回时把理由并进同一次写；切到别的状态一律丢掉理由（理由只属于「被驳回」那条）。
         身份校验（AI 不能写 confirmed / rejected）mock 不做——预览里点按钮的永远是人。 */
      setDecisionStatus: (
        cardId: string,
        decisionId: string,
        status: string,
        supersedes?: string,
        rejectReason?: string,
        replace?: boolean
      ) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const target = ((cur.decisions as Array<Record<string, unknown>>) ?? []).find((d) => d.id === decisionId)
        if (!target) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        /* 语义约束放在写之前：命中就直接回 `invalid`，一个字都不落盘。 */
        if (status === 'superseded') {
          if (!supersedes || !String(supersedes).trim())
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: '标为「已失效」时必须给出被哪条决策取代（supersedes）'
            })
          if (target.status !== 'proposed' && target.status !== 'confirmed')
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: `这条决策当前是「${target.status === 'rejected' ? '已驳回' : '已失效'}」，不能被取代：只有待确认 / 已确认的决策可以标为已失效`
            })
        }
        return writeCard(cardId, (cur2, at) => {
          const list = ((cur2.decisions as Array<Record<string, unknown>>) ?? []).map((d) => {
            if (d.id !== decisionId) return d
            const next: Record<string, unknown> = { ...d, status }
            if (status === 'superseded' && supersedes) next.supersedes = supersedes
            else delete next.supersedes
            /* 裁决时刻：状态真变了才写（同主进程）。转回 `proposed`（「重新考虑」）＝撤回裁决，删字段。 */
            if (d.status !== status) {
              if (status === 'proposed') delete next.decidedAt
              else next.decidedAt = at
            }
            if (status === 'rejected') {
              const reason = typeof rejectReason === 'string' ? rejectReason.trim() : ''
              /* 缺失 = 用户未说明：不写字段，也不写空串（同主进程）。 */
              if (reason) next.rejectReason = reason
              else delete next.rejectReason
              next.decidedBy = 'user'
            } else {
              delete next.rejectReason
            }
            return next
          })
          /* 列表里找不到这条：说明 id 不对，不能装作写成功。 */
          const self = list.find((d) => d.id === decisionId)
          if (!self) return null
          /* 第二笔：确认一条带 `replaces` 的候选 → 把旧条标失效。顺序「先新的、再旧的」，同主进程
             （反过来先标旧的话，中途失败会留下「旧的已失效、新的还没确认」，正是取代链断掉的样子）。
             `replace === false`（「仅采纳新的」）时**只清意图、不动旧条**——两件事并行成立。 */
          if (status === 'confirmed' && target.status !== 'confirmed' && typeof self.replaces === 'string') {
            const oldId = self.replaces
            if (replace !== false) {
              const idx = list.findIndex((d) => d.id === oldId)
              const old = idx >= 0 ? list[idx] : null
              if (old && oldId !== decisionId && (old.status === 'proposed' || old.status === 'confirmed')) {
                list[idx] = { ...old, status: 'superseded', supersedes: decisionId, decidedAt: at }
              }
            }
            /* 意图已落地（或人明确不要取代）：清掉，链只留一个方向（旧条的 `supersedes` 指向本条）。 */
            delete self.replaces
          }
          return { ...cur2, decisions: list, updatedAt: at }
        })
      },
      /* 只给一条**已被驳回**的决策补 / 改 / 清理由（空串 = 撤回，删字段不留空串）。
         两条边界与主进程 `setDecisionRejectReason` 对齐：决策不存在 → `not-found`；
         没被驳回 → `invalid`（没被否过就没有「驳回理由」可补，先驳后补）。 */
      setDecisionRejectReason: (cardId: string, decisionId: string, rejectReason: string) => {
        const target = ((cardById(cardId)?.decisions as Array<Record<string, unknown>>) ?? []).find(
          (d) => d.id === decisionId
        )
        if (target && target.status !== 'rejected') {
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '这条决策还没被驳回，没有「驳回理由」可补（先驳回）'
          })
        }
        return writeCard(cardId, (cur, at) => {
          let found = false
          const list = ((cur.decisions as Array<Record<string, unknown>>) ?? []).map((d) => {
            if (d.id !== decisionId) return d
            found = true
            const reason = typeof rejectReason === 'string' ? rejectReason.trim() : ''
            const next: Record<string, unknown> = { ...d }
            if (reason) next.rejectReason = reason
            else delete next.rejectReason
            return next
          })
          if (!found) return null
          return { ...cur, decisions: list, updatedAt: at }
        })
      },
      /* 删一条决策。删完列表空了也不删区块——空区块由界面按「有没有内容」判断，
         数据层照样返回空数组，免得界面拿不到「原本有几条」。 */
      removeDecision: (cardId: string, decisionId: string) =>
        writeCard(cardId, (cur, at) => {
          const list = ((cur.decisions as Array<Record<string, unknown>>) ?? []).filter(
            (d) => d.id !== decisionId
          )
          return { ...cur, decisions: list, updatedAt: at }
        }),
      /* 改层级。退回建议按它分流（semantic → 澄清确认 / scope → 方案确认 / detail → 不回退）。 */
      setDecisionStage: (cardId: string, decisionId: string, stage: string) =>
        writeCard(cardId, (cur, at) => {
          const list = ((cur.decisions as Array<Record<string, unknown>>) ?? []).map((d) =>
            d.id === decisionId ? { ...d, stage } : d
          )
          if (!list.some((d) => d.id === decisionId)) return null
          return { ...cur, decisions: list, updatedAt: at }
        }),
      /* setColumn(cardId, column, dragged)：只改 column 与 dragged，绝不动 draft（board-card.ts:260）。
         拖完是「未确认」，要再点确认才算真确认。
         换列本体走 `applyColumnMove`（与 `setColumnWithNote` 共用一份校验与写入），
         连它的 `message` 一起原样回传——界面把这句话直接显示给用户，
         所以拒绝理由必须与主进程同一句，不能换成「操作失败」。 */
      setColumn: (cardId: string, column: string, dragged: boolean) => {
        /* 向前移动已改走 advanceCard（#51）：证据门不齐整段拒绝；回退 / 取消仍走 applyColumnMove。 */
        const cur = cardById(cardId)
        const fromIdx = cur ? BOARD_COLUMN_ORDER.indexOf(cur.column as never) : -1
        const toIdx = BOARD_COLUMN_ORDER.indexOf(column as never)
        if (cur && fromIdx >= 0 && toIdx > fromIdx) {
          return Promise.resolve(advanceCardMock(cardId, column, dragged, false))
        }
        const g = applyColumnMove(cardId, column, dragged)
        if (!g.ok) return Promise.resolve(g)
        return Promise.resolve(okCard(g.card))
      },
      /* #51 推进预检（只读）：返回逐门缺口、所有合法目标列与 maxReachable。 */
      advanceCheck: (cardId: string, to?: string) => Promise.resolve(advancePreviewMock(cardId, to)),
      /* #51 人类带缺口强推：写一条 systemNote: 'advance-force' 的系统留痕并广播。 */
      advanceForce: (cardId: string, column: string, dragged = false) =>
        Promise.resolve(advanceCardMock(cardId, column, dragged, true)),
      /* #58 测试门只读视图（`taskboard:test-gate-state`）：不运行测试、不写卡；卡不存在返回 null。 */
      testGateState: (cardId: string) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve(null)
        return Promise.resolve(mockTestGateState(cur))
      },
      /* setColumnWithNote(cardId, column, note) —— 对齐主进程 M2 的**合成语义**：
         「换列 + 写依据评论」一次成型，消灭「先 addComment 再 setColumn」两次调用之间
         那次落盘 + 广播留下的半成品窗口（别的窗口先看到「列没变但有依据」，或换列被拒时
         留下「有依据但没退」的孤儿评论）。

         mock 是内存态、没有真正的「中间落盘」窗口，所以**不模拟两次持久化**；但**行为结果必须
         与主进程一致**，尤其这条：
           - 换列被拒（`not-found` / 草稿跨列 `forbidden`）时**评论一个字都不写**——先调
             `applyColumnMove`，它失败就直接返回、不碰评论。
           - `note.body` trim 为空、或 `authorId` 为空 → 只换列、不写评论（回落普通 `setColumn`，
             与主进程 `if (!body || !authorId) return setColumn(...)` 同口径）。
         换列成功后才把 `systemNote: 'rollback'` 的依据评论塞进 `comments`，再一次性 okCard（单次广播）。 */
      setColumnWithNote: (
        cardId: string,
        column: string,
        note: { authorId?: string; authorName?: string; body?: string }
      ) => {
        const body = typeof note?.body === 'string' ? note.body.trim() : ''
        const authorId = typeof note?.authorId === 'string' ? note.authorId.trim() : ''
        /* 没有依据可写 → 退回普通换列（与主进程一致，不让调用方各判一次）。 */
        if (!body || !authorId) {
          const g = applyColumnMove(cardId, column, false)
          if (!g.ok) return Promise.resolve(g)
          return Promise.resolve(okCard(g.card))
        }
        /* 先换列：被拒时评论一个字都不写（无孤儿）。 */
        const g = applyColumnMove(cardId, column, false)
        if (!g.ok) return Promise.resolve(g)
        /* 换列已接受，再补那条系统留痕依据评论（形状同 addComment 造评论那段，但故意不入队——
           主进程也不入队，避免 AI 对着自己的依据再回一轮）。 */
        const at = Date.now()
        const comment = {
          id: nextMockId('cm_mock'),
          authorId,
          authorName:
            typeof note?.authorName === 'string' && note.authorName.trim() ? note.authorName.trim() : authorId,
          createdAt: at,
          body,
          systemNote: 'rollback'
        }
        const comments = ((g.card.comments as Array<Record<string, unknown>>) ?? []).concat(comment)
        const next = { ...g.card, comments, updatedAt: at }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },
      /* 撤销「推进到下一列」：还原 column / enteredColumnAt / dragged，与主进程
         `restoreColumn` 同语义（见 board.ts）。`expectColumn` 是竞态安全阀：
         当前列对不上就 `conflict`，不盲写覆盖用户后来的操作。 */
      restoreColumn: (
        cardId: string,
        snapshot: { column: string; enteredColumnAt?: number; dragged?: boolean },
        expectColumn?: string
      ) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        if (expectColumn !== undefined && cur.column !== expectColumn) {
          return Promise.resolve({ ok: false as const, reason: 'conflict', card: cur })
        }
        const next = {
          ...cur,
          column: snapshot.column,
          dragged: snapshot.dragged === true,
          ...(typeof snapshot.enteredColumnAt === 'number'
            ? { enteredColumnAt: snapshot.enteredColumnAt }
            : { enteredColumnAt: undefined }),
          /* updatedAt 取现在（不还原旧值），同主进程理由。 */
          updatedAt: Date.now()
        }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },
      /* 订阅 taskboard:changed，回调收到全量卡（照 preload:1275 的签名）。 */
      onChanged: (cb: (cards: unknown[]) => void) => {
        const fn = (): void =>
          cb(boardCards.filter((c) => !c.closedAt && !c.discardedAt).map((c) => ({ ...c })))
        boardSubs.add(fn)
        return () => {
          boardSubs.delete(fn)
        }
      },

      /* ───── 以下是对应真机通道已在主进程实现、预览里走 mock 的动作 ───── */

      /* 看板设置：6 行 3 开关。存在内存，刷新页面回默认值。 */
      getSettings: () => Promise.resolve({ ...boardSettings }),
      /*
       * 队列状态（预览态）。真实形状见协议 `BoardQueueState`：
       * `{ entries: Array<{ sessionId, cardId, comments, dueAt }> }`。
       *
       * **两条条目，分别演示认领胶囊的两个非灰态**（四态各对应一条，另两态 mock 给不了：
       * 「处理中」要真流式回合、「队列不可知」要让本方法返回 null —— 都会连带影响全部胶囊，不做）：
       *   1. `card_req_7`：`dueAt` = 当下 + 10 分钟，**未到期**、落在合并窗口内
       *      → 橙点「有 N 条评论待处理」（`BoardClaimBar` 的 pending 态）。
       *   2. `card_req_scope`（#92，同样由 sess_preview_1 认领）：`dueAt` **已过去 1 分钟**，
       *      远超 `STUCK_GRACE_MS`（5 秒）→ 红点 + 三角警告 +「已等 N 分钟」（stuck 态）。
       *      挂在**另一张卡**上是必须的：同一张卡在 `mineQueue` 里只能占一项，
       *      挂在 #7 上会把橙点那条盖掉、主流程的「待处理」态就看不到了。
       *
       * **`dueAt` 必须是模块级的固定时刻，不能每次调用现算 `Date.now() - 60000`。**
       * 原先 `BoardClaimBar` 每 5 秒轮询一次，现算会让「已等 N 分钟」随轮询一直往上漂
       * （实测 6 秒内从「已等 1 分钟」跳到「已等 2 分钟」）——真机的 `dueAt` 是入队那一刻的
       * 死值，不会自己往后走。所以这里用一个在 mock 装载时定下、之后不再变的基准
       * （现在改走订阅推送，快照也只在 `__previewQueueChanged` 时整份替换）。
       */
      queueState: () => Promise.resolve({ entries: queueSnapshot.entries.map((e) => ({ ...e })) }),
      /* 订阅 `taskboard:queue-changed`（照 preload:1611 的签名）：返回取消函数。 */
      onQueueChanged: (cb: (state: BoardQueueState) => void) => {
        queueSubs.add(cb)
        return () => {
          queueSubs.delete(cb)
        }
      },
      /*
       * **只在预览存在**：改一份队列快照并推给所有订阅者（省略参数 = 还原种子快照）。
       * 用法（5173 控制台 / 判据）：`window.deva.board.__previewQueueChanged({ entries: [...] })`。
       */
      __previewQueueChanged: (next?: BoardQueueState) => Promise.resolve(pushQueueChanged(next)),
      /*
       * ── 写盘失败状态与「重新载入看板」（#152，预览态）──
       * 照 preload 的签名：`writeFailure()` 取现状、`onWriteFailureChanged(cb)` 订阅（返回退订）、
       * `reload()` 以盘上为准重载。预览里「盘上」= 种子快照（没有 localStorage 就是 BOARD_ALL_CARDS），
       * 重载成功 → 清写盘失败状态并广播一次 `taskboard:changed`（界面整列重绘）。
       * `?writeFailure=conflict` 或控制台 `__previewWriteFailure('conflict')` 演示提示条。
       */
      writeFailure: () => Promise.resolve(writeFailureState ? { ...writeFailureState } : null),
      onWriteFailureChanged: (cb: (state: BoardWriteFailure | null) => void) => {
        writeFailureSubs.add(cb)
        return () => {
          writeFailureSubs.delete(cb)
        }
      },
      reload: (): Promise<{ ok: boolean; message?: string }> => {
        /* 重载：把内存里的卡整份换回种子（= 盘上那份），清失败状态，广播一次让界面重绘。 */
        boardCards = seedBoardCards(demoCardId, manyCommitsCardId)
        try {
          localStorage.removeItem(BOARD_STORAGE_KEY)
        } catch {
          /* localStorage 不可用（sandboxed iframe）：内存态已经重置，不影响本次演示 */
        }
        pushWriteFailure(null)
        boardSubs.forEach((f) => f())
        return Promise.resolve({ ok: true })
      },
      /* 只在预览存在：`__previewWriteFailure('conflict' | 'io' | 'load-failed' | null)` 设 / 清失败态。 */
      __previewWriteFailure: (kind?: BoardWriteFailureKind | null) =>
        Promise.resolve(pushWriteFailure(kind ?? null)),
      setSettings: (patch: Record<string, unknown>) => {
        const clean = { ...patch }
        /* 与主进程 `writeBoardSettings` 同口径：defaultKind 只接受三者之一，非法值忽略。 */
        if ('defaultKind' in clean) {
          const k = clean.defaultKind
          if (k !== 'req' && k !== 'bug' && k !== 'all') delete clean.defaultKind
        }
        boardSettings = { ...boardSettings, ...clean }
        persist()
        /* 形状按协议 `BoardWriteResult<BoardSettings>`：成功态是 `card` 而不是 `settings`。
           主进程 `board-settings.ts` 失败时也把磁盘上的正确值放在 `card` 里带回，
           界面据此回滚——mock 用同一个字段名，两条分支（成功 / 失败回滚）才都测得真。 */
        return Promise.resolve({ ok: true as const, card: { ...boardSettings } })
      },

      /* 保存卡详情那组字段（描述 / 步骤 / 附件 / 优先级 / 标签）。
         浅合并进卡：这组字段彼此独立，界面每次只改一个（改优先级不该把描述冲掉）。
         `undefined` 的键不覆盖——否则「只改标签」会把描述写成 undefined。 */
      saveDetail: (cardId: string, patch: Record<string, unknown>) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const clean: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(patch ?? {})) if (v !== undefined) clean[k] = v
        const next = { ...cur, ...clean, updatedAt: Date.now() }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },

      /*
       * 功能点：按 id 局部写（`taskboard:feature-write`）。
       *
       * **不能复用上面的 `saveDetail`**：它是浅合并，`features` 会被整体覆盖——
       * 真后端按 id 只动数组里一个元素，两个人同时改不同条目不会互相覆盖。这里必须仿真。
       *
       * 五种 action 的返回口径与 `main/services/board-features.ts` 对齐：
       * - `toggle` 遇到 `dropped` → `invalid`（不能把「不做」勾成「做完」）
       * - `set-text` / `add` 空文本 → `invalid`
       * - 找不到 id → `not-found`
       * - `set-status` 非 `dropped` 时清掉 `dropReason`（留着会出现「已完成却显示废弃原因」）
       */
      features: (cardId: string, action: Record<string, unknown>) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const list: Array<Record<string, unknown>> = Array.isArray(cur.features)
          ? (cur.features as Array<Record<string, unknown>>)
          : []
        const kind = String(action?.action ?? '')
        const id = String(action?.id ?? '')
        const oneLine = (v: unknown): string => String(v ?? '').replace(/\s+/g, ' ').trim()
        const idx = list.findIndex((f) => f.id === id)

        /* 按 id 找条目：找不到就回 `not-found`（与主进程同一句话的语义）。 */
        const miss = { ok: false as const, reason: 'not-found', message: `这张卡上没有这个功能点：${id}` }
        let nextList: Array<Record<string, unknown>>

        if (kind === 'add') {
          const text = oneLine(action?.text)
          if (!text) return Promise.resolve({ ok: false as const, reason: 'invalid', message: '功能点的内容不能为空' })
          nextList = [...list, { id: `fp_mock_${Date.now()}_${list.length}`, text, status: 'todo' }]
        } else if (idx < 0) {
          return Promise.resolve(miss)
        } else if (kind === 'toggle') {
          const fp = list[idx]
          if (fp.status === 'dropped') {
            return Promise.resolve({
              ok: false as const,
              reason: 'invalid',
              message: '这条功能点已标记为「不做」，要恢复请先改状态'
            })
          }
          nextList = list.map((f, i) => (i === idx ? { ...f, status: f.status === 'done' ? 'todo' : 'done' } : f))
        } else if (kind === 'remove') {
          nextList = list.filter((_, i) => i !== idx)
        } else if (kind === 'set-text') {
          const text = oneLine(action?.text)
          if (!text) return Promise.resolve({ ok: false as const, reason: 'invalid', message: '功能点的内容不能为空' })
          nextList = list.map((f, i) => (i === idx ? { ...f, text } : f))
        } else if (kind === 'set-status') {
          const status = String(action?.status ?? '')
          if (status !== 'todo' && status !== 'done' && status !== 'dropped') {
            return Promise.resolve({ ok: false as const, reason: 'invalid', message: `不是合法的功能点状态：${status}` })
          }
          const reason = status === 'dropped' ? oneLine(action?.dropReason) : ''
          nextList = list.map((f, i) =>
            i === idx
              ? { id: f.id, text: f.text, status, ...(reason ? { dropReason: reason } : {}) }
              : f
          )
        } else {
          return Promise.resolve({ ok: false as const, reason: 'invalid', message: `未知的功能点动作：${kind}` })
        }

        const next = { ...cur, features: nextList, updatedAt: Date.now() }
        /* 空了就删字段（与主进程 `removeFeature` 一致），别留一个空数组。 */
        if (!nextList.length) delete (next as Record<string, unknown>).features
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },

      /* 关联一个提交。**同一 sha 幂等**：两条机制（AI 主动写 + git log 反查）
         会各报一次同一次提交，这里去重是必需的，不是防御性编程。 */
      addCommit: (cardId: string, commit: Record<string, unknown>) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const sha = String(commit?.sha ?? '')
        if (!sha)
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: '提交的 sha 不能为空'
          })
        const list = ((cur.commits as Array<Record<string, unknown>>) ?? []).filter(
          (c) => String(c.sha) !== sha
        )
        const next = { ...cur, commits: [...list, { ...commit, sha }], updatedAt: Date.now() }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },

      /*
       * 验收（`board_verify` 的落库那一半，`main/services/board-verify.ts:92` 的 `runVerification`）。
       *
       * ⚠️ **真机没有这条 IPC**：验收结论只由 AI 在会话里调 `board_verify` 写，
       * 界面全程只读。mock 实现它不是因为界面要能写，而是因为**结项准入要读它**
       * （`closeoutGate` 的「缺验收」那一项）：没有这条通道，预览里任何卡都永远结不了项，
       * 结项这条路根本演不出来。所以它和 `childState` / `assignChild` 一样是
       * **预览优先的写口**，接真后端时由会话工具覆盖同一个字段。
       *
       * 口径照抄 `runVerification`：
       * - `title` 空 → `invalid`；`category` 不在三选一 → `invalid`；`result` 不在三选一 → `invalid`
       * - **同 `title` = 同一条用例重跑**：旧的结论进 `history`（末尾追加，最旧在前），
       *   新的接替顶层四字段。所以同一个用例跑三次只有一条条目。
       */
      runVerification: (cardId: string, input: Record<string, unknown>) => {
        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const title = String(input?.title ?? '').trim()
        if (!title)
          return Promise.resolve({ ok: false as const, reason: 'invalid', message: '用例标题（title）不能为空', card: cur })
        const category = String(input?.category ?? '')
        if (!['positive', 'negative', 'regression'].includes(category))
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `category 只能是 positive / negative / regression 之一，收到：${category}`,
            card: cur
          })
        const result = String(input?.result ?? '')
        if (!['pass', 'fail', 'pending'].includes(result))
          return Promise.resolve({
            ok: false as const,
            reason: 'invalid',
            message: `result 只能是 pass / fail / pending 之一，收到：${result}`,
            card: cur
          })
        const now = Date.now()
        const command = String(input?.command ?? '').trim()
        const evidence = String(input?.evidence ?? '').trim()
        const list = ((cur.verifications as Array<Record<string, unknown>>) ?? []).slice()
        const prev = list.find((v) => String(v.title) === title)
        let next: Record<string, unknown>
        if (prev) {
          const prevRun: Record<string, unknown> = {
            result: prev.result,
            at: prev.createdAt,
            ...(prev.command ? { command: prev.command } : {}),
            ...(prev.evidence ? { evidence: prev.evidence } : {})
          }
          const history = [...((prev.history as Array<Record<string, unknown>>) ?? []), prevRun].slice(-20)
          next = {
            ...prev,
            category,
            result,
            createdAt: now,
            ...(command ? { command } : {}),
            ...(evidence ? { evidence } : {}),
            history
          }
        } else {
          next = {
            id: nextMockId('vf_mock'),
            title,
            category,
            result,
            createdAt: now,
            ...(command ? { command } : {}),
            ...(evidence ? { evidence } : {})
          }
        }
        const verifications = prev
          ? list.map((v) => (String(v.title) === title ? next : v))
          : [...list, next]
        const card = { ...cur, verifications, updatedAt: now }
        boardCards = boardCards.map((c) => (c.id === cardId ? card : c))
        return Promise.resolve(okCard(card))
      },

      /* 解除关联（手动补错了要能撤）。 */
      removeCommit: (cardId: string, sha: string) => {        const cur = cardById(cardId)
        if (!cur) return Promise.resolve({ ok: false as const, reason: 'not-found' })
        const list = ((cur.commits as Array<Record<string, unknown>>) ?? []).filter(
          (c) => String(c.sha) !== sha
        )
        const next = { ...cur, commits: list, updatedAt: Date.now() }
        boardCards = boardCards.map((c) => (c.id === cardId ? next : c))
        return Promise.resolve(okCard(next))
      },

      /* 解析 sha 前缀：预览态从手写数据里找。真实实现由主进程跑 `git show`。 */
      resolveCommit: (prefix: string) => Promise.resolve(findDemoCommit(prefix)),

      /* 一次提交的文件改动。真实实现：`git show <sha> --numstat` + 逐文件 diff。 */
      getCommitFiles: (sha: string) => Promise.resolve(COMMIT_FILES[sha] ?? []),

      /* 挂在**提交**上的评论（不是卡上的）：CR 式评审意见，不套三段校验。
         `parentId` 有值时是二级回复——与卡评论同一套归一规则：
         ① parentId 必须指向这次提交下存在的评论；② 指向二级时挂到它的一级父。 */
      addCommitComment: (cardId: string, sha: string, body: string, parentId?: string) => {
        return writeCommitComment(cardId, sha, body, parentId)
      },

      /* 二级回复的独立入口。**与 addCommitComment 同一实现**：真机 preload 的
         `addCommitComment` 没有 parentId 参数位，渲染层通过 `commitReplyChannel()`
         探测「有没有这条通道」——预览态有、真机没有，界面据此决定是否渲染「回复」按钮。 */
      addCommitReply: (cardId: string, sha: string, parentId: string, body: string) =>
        writeCommitComment(cardId, sha, body, parentId)
    },

    /* 以下几组预览态用不到，交给 Proxy 兜底也行；显式列出是为了让「未实现」与「故意为空」分清。 */
    terminal: { create: () => Promise.resolve({ id: '' }), listShells: () => Promise.resolve([]) },
    git: { available: () => Promise.resolve(false), status: () => Promise.resolve(null), onCommitMessageDelta: noopSub },
    /* 记忆：全局 / 角色 / 项目三层，形状照 `preload` 的 `MemorySnapshot`（`{ entries, used, budget,
       maxEntries, maxTitle, maxBody }`）。原来回的老形状 `{ global, role, project }` 让角色资料页
       读 `mem.entries.length` 直接抛 TypeError、整棵树崩掉（「点角色就白屏」）。 */
    memory: createMemoryMock(),
    /* #222 调研页签：真机通道是 #180 的 `knowledge:briefs(sessionId)` / `knowledge:brief(sessionId, ts)`，
       preload 现在还没有这个命名空间，这里按约定形状给 mock 假桥（界面用结构化探测：没有通道就按空态）。
       `doc(path)` 是原型阶段的文档元信息通道（文件名 / 更新时间 / 正文 / 是否存在），真机待 #180 一起落。 */
    knowledge: {
      briefs: (sessionId: string) => delay(mockBriefSummaries(sessionId)),
      brief: (sessionId: string, ts: string) => delay(mockBrief(sessionId, ts)),
      doc: (path: string) => delay(mockDoc(path))
    },
    workspace: {},
    import: {},
    backup: { onExportProgress: noopSub, onRestoreProgress: noopSub },
    /* #195 运行日志：预览里点「导出日志」要能看到成功态（含超长路径的折行样例）与真实形状。
       `exportLogs` 每次返回成功且轮换路径，落盘是主进程的事，浏览器里没有文件系统。
       返回路径故意超长（无空格长串 ≥40 字符），走查时看得到折行而不撑破行宽。 */
    logs: {
      write: () => Promise.resolve({ ok: true }),
      exportLogs: () => {
        exportCount += 1
        const stamp = `2026-12-25-${String(exportCount).padStart(2, '0')}`
        return Promise.resolve({
          ok: true,
          path: `C:\\Users\\preview-user\\AppData\\Roaming\\devaplus\\logs\\devaplus-logs-export-${stamp}-runtime-diagnostics.zip`
        })
      }
    },
    remote: { getState: () => Promise.resolve({ bots: [] }), onChanged: noopSub, onScan: noopSub },
    /* 赞助商内置中转站（上游 0.1.19 并入，`store/models.tsx` 挂载时 `const off = api.sponsor.onChanged(apply)`：
       `useEffect` 把返回值当卸载回调调用）。缺这一组会落到 Proxy 兜底、`onChanged` 返回 Promise，
       卸载时 `off is not a function` → ModelsProvider 整棵树卸载，预览一片空白。
       预览态给「还没验证完」的空结果（真实桥的 `verified: false` 语义），渲染层照内置默认走、什么都不加。 */
    sponsor: {
      getConfig: () => Promise.resolve({ verified: false, provider: null }),
      onChanged: noopSub
    },
    /* 手机版：mock 里当作「已添加、已启用、还没配对设备」，面板能直接点进去看详情。
       缺 `added` 时列表里没有这一行，详情页也就到不了。
       `setRelay` 真的改内存里的 `relayUrl` 并推 `onChanged`，这样「保存 → 地址变化 → 提示重扫」
       在预览里能整条演出来；不落盘，刷新回到官方中转。空串 = 官方中转（与主进程语义一致）。 */
    phone: {
      getState: () => Promise.resolve(phoneMock),
      setRelay: (relayUrl: string) => {
        /* 非空才记「上次自建地址」（与主进程 `setRelay` 语义一致，切官方 = 空串不动它）。 */
        phoneMock = { ...phoneMock, relayUrl, ...(relayUrl ? { lastSelfRelayUrl: relayUrl } : {}) }
        for (const fn of phoneListeners) fn(phoneMock)
        return Promise.resolve(phoneMock)
      },
      /* 按 via 清设备：切中转时前端只清 relay，局域网设备保留。 */
      removeDevices: (arg?: { via?: 'relay' | 'lan' }) => {
        const via = arg?.via
        phoneMock = {
          ...phoneMock,
          devices: via ? phoneMock.devices.filter((d) => d.via !== via) : []
        }
        for (const fn of phoneListeners) fn(phoneMock)
        return Promise.resolve(phoneMock)
      },
      /* 假二维码：1×1 透明 PNG，够 QrBox 的 <img> 加载成功并显示占位，预览不需要真能扫。
         地址不可用（自建未填且无 lastSelf）由前端遮罩成加载态，不会走到这里。 */
      qr: (_via?: 'relay' | 'lan') =>
        Promise.resolve({
          ok: true as const,
          url: 'https://relay.example.com/',
          qr: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
          expiresAt: Date.now() + 120_000
        }),
      qrCancel: () => Promise.resolve({ ok: true as const }),
      onChanged: (fn: (s: PhoneMockState) => void) => {
        phoneListeners.add(fn)
        return () => phoneListeners.delete(fn)
      },
      onPaired: noopSub
    }
  }
}

/**
 * 给命名空间套一层兜底：未显式实现的方法一律返回 `Promise.resolve(null)`，未实现的属性递归返回 Proxy。
 *
 * 为什么要 Proxy 而不是手写全部：真实桥有 25 个命名空间、200+ 个方法，
 * 预览只用到其中一小撮。缺一个方法 → 组件里一次 `undefined is not a function` → 整屏白。
 * Proxy 把「没实现」变成「返回 null」，让界面能继续访问，代价是**静默**——
 * 所以凡是首屏必须的（文件头那张表）都显式写了真实形状，不靠兜底。
 *
 * 关键细节：未知属性必须返回**既能当函数调、又能继续取属性**的东西。
 * 只返回普通函数的话，`window.deva.foo.bar()` 会在 `.bar` 上炸；
 * 只返回对象的话，`window.deva.foo()` 会「不是函数」。所以返回一个**函数**，
 * 并给这个函数本身也套上同一层 Proxy（函数是对象，可以这么做）。
 */
function fallbackNode(): unknown {
  const callable = (..._args: unknown[]) => Promise.resolve(null)
  return new Proxy(callable, {
    get(target, prop) {
      if (prop === 'then') return undefined // 不让 Promise 链误判它是 thenable
      if (typeof prop === 'symbol') return undefined
      if (prop in target) return (target as unknown as Record<string, unknown>)[prop]
      return fallbackNode()
    },
    has() {
      return true
    },
    apply() {
      return Promise.resolve(null)
    }
  })
}

function withFallback(ns: Record<string, unknown>): Record<string, unknown> {
  return new Proxy(ns, {
    get(target, prop) {
      /* symbol 先判：`Symbol.toPrimitive` / `Symbol.iterator` 这类探测不该被兜底成函数。 */
      if (typeof prop === 'symbol') return undefined
      if (prop in target) return target[prop]
      return fallbackNode()
    },
    has() {
      /* 让 `'x' in window.deva.ns`「总为真」，组件里按存在性判断的可选能力不会走进 undefined 分支。 */
      return true
    }
  })
}

export function createMockDeva(): Record<string, unknown> {
  const raw = createMockApi()
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(raw)) {
    out[k] = v && typeof v === 'object' ? withFallback(v as Record<string, unknown>) : v
  }
  /* 顶层也要兜底：只在**已有**命名空间里兜底不够——组件里 `window.deva.<某个没列的命名空间>` 一样会崩。
     实测漏掉这层时 `window.deva.notARealNamespace.doStuff()` 直接抛 TypeError。
     与命名空间层同一策略：未知属性当作「返回 Promise.resolve(null) 的方法」。 */
  return withFallback(out)
}