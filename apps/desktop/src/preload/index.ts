import { contextBridge, ipcRenderer, webUtils } from 'electron'
import type { EffortLevel } from '../shared/effort'
import type { UpdateSourcesReport, UpdateState } from '../shared/update'
import type { DeliverableInfo } from '../shared/deliverables'
import type { PreviewEnsureOptions, PreviewEnsureResult, PreviewInfo } from '../shared/previews'
import type { PhoneLinkResult, PhonePairedEvent, PhoneQrResult, PhoneState, PhoneVia } from '../shared/phone'
import type { AgentDraft, AutotaskDraft } from '../shared/drafts'
import type { SentenceOverview } from '../shared/items-overview'
import type { ReleaseSummary } from '../shared/release-summary'
import type { BrowserLiveFrame, BrowserUiState } from '../shared/browser'
import type { DevicePresetId } from '../shared/device-presets'
import type { SponsorResolution } from '../shared/sponsor'
import type {
  ChatSendRequest,
  ChatInsertRequest,
  ChatInsertResult,
  TakenInserts,
  ChatCompactRequest,
  ChatCreateSessionRequest,
  ChatSeedPreviewRequest,
  ChatSeedPreviewResult,
  ChatSetModelRequest,
  ChatSetEffortRequest,
  ChatSetFocusRequest,
  ChatAddTeamRequest,
  ChatAddTeamResult,
  ChatGroupDispatchResult,
  ChatGroupRoute,
  ChatSetGroupRequest,
  ChatSetGroupResult,
  ChatStopMemberResult,
  ChatRenameTeamRequest,
  ChatRenameTeamResult,
  ChatSetGroupPersonaRequest,
  ChatSetGroupPersonaResult,
  ChatSetGroupTeamLimitRequest,
  ChatSetGroupTeamLimitResult,
  ChatModelSwapApplyRequest,
  ChatModelSwapScanRequest,
  ChatMemberModelAutonomySetRequest,
  ChatMemberWakeReportSetRequest,
  ChatMemberWakeReportDefaultSetRequest,
  ChatRenameSessionRequest,
  ChatRemoteChange,
  DisplayMessage,
  AskResponse,
  PlanResponse,
  TodoState,
  TodoItem,
  MountResponse,
  PendingMemberReq,
  DispatchResponse,
  ResolveAutotaskResult,
  ReqDecision,
  ResolveReqResult,
  ChatResolveReqPayload,
  ChatStreamEvent,
  ContextUsage,
  BlockedProviderRef,
  BrokenRef,
  ModelSwapResult,
  RewindTurnStat,
  RewindPreview,
  RewindApplyRequest,
  RewindApplyResult,
  RewindUndoResult
} from '../shared/chat-protocol'
import type { ConfigChangedEvent, ConfigSetResult } from '../shared/config-protocol'
// 二开独有的两块通道独立成模块（上游没有这些功能，搬出去可避免上游改动本文件时冲突）。
import { importApi } from './import'
import { backupApi } from './backup'
import { worktreeApi } from './worktree'
import { logsApi } from './logs'
import type {
  BoardAdvancePreview,
  BoardAdvanceResult,
  BoardCard,
  BoardCardCreate,
  BoardCardDetailPatch,
  BoardCardUpdate,
  BoardCloseoutLaunchResult,
  BoardCloseoutValues,
  BoardColumn,
  BoardCommentInput,
  BoardCommitFile,
  BoardCommitRef,
  BoardDecision,
  BoardDecisionInput,
  BoardFeatureWriteAction,
  BoardProject,
  BoardProjectCreate,
  BoardProjectDeleteMode,
  BoardProjectUpdate,
  BoardQueueState,
  BoardReloadResult,
  BoardSettings,
  BoardTestGateState,
  BoardWriteFailure,
  BoardWriteResult
} from '../shared/board-protocol'
/**
 * 聊天 IPC 协议类型：与主进程共用 shared/chat-protocol.ts。
 *
 * 这里用 `export type *` 一次性转发，**不再手抄类型名清单**：
 * 上面那条 `import type { … }` 已经把本文件 `api` 用到的类型引进来了，
 * 若再抄一份名字 export，两份就会逐字相同——jscpd 会把它当新克隆（W3 增量恰好把它推过
 * 60 token 阈值）。而且手抄清单本身有隐患：chat-protocol 新增类型时容易漏加，
 * 表现为「renderer 从 preload 导不到那个类型」。
 *
 * 代价：preload 对外暴露的 chat-protocol 类型面比原来宽（原来只挑 37 个）。
 * 对本仓是好事——renderer 本来就该能拿到这些协议类型，少一道手抄筛选。
 */
export type * from '../shared/chat-protocol'
/**
 * 看板协议类型：与主进程共用 `shared/board-protocol.ts`，同样整份转发。
 *
 * 为什么不用手抄清单：`board` 命名空间用到 `BoardCard` / `BoardWriteResult` 等十来个类型，
 * 手抄一份就多一处漂移点；而渲染层本来就该能拿到这些协议类型。
 * 注意：`export type *` 只转类型，**常量不转**（`BOARD_COLUMN_ORDER` 这类要在各侧自己 import）。
 */
export type * from '../shared/board-protocol'

/** 目录项（单层）。 */
export interface DirEntry {
  name: string
  path: string
  type: 'dir' | 'file'
}

/** 打开文件夹结果。 */
export interface OpenFolderResult {
  path: string
  name: string
}

/** 读取文件结果（可能因过大 / 二进制而不含正文）。 */
export interface ReadFileResult {
  path: string
  content: string
  tooLarge?: boolean
  binary?: boolean
}

/** 思考等级：定义在主进程 / 渲染层共用模块（含模型能力表），此处转出供渲染层按既有方式取用。 */
export type { EffortLevel }

/** 附件类型（与 services/attachments.ts 对齐）。 */
/** file = 只把位置交给模型的文件（Word 等读不进消息的格式、超过体积上限的）。 */
export type AttachmentKind = 'image' | 'document' | 'text' | 'file' | 'unsupported'

/** 一次挑选返回的附件描述（不含正文/base64）。 */
export interface PickedAttachment {
  path: string
  name: string
  ext: string
  size: number
  kind: AttachmentKind
  supported: boolean
  reason?: string
}

/** 拖入 / 粘贴的条目里认出的文件夹（与 services/attachments.ts 对齐）。 */
export interface DroppedFolder {
  path: string
  name: string
}

/** 拖入 / 粘贴的一项：文件夹，或带真实路径的文件（与 services/attachments.ts 对齐）。 */
export type DroppedEntry = { folder: DroppedFolder } | { file: PickedAttachment }

/** 会话元信息（左侧列表用，与 chat-store.ts 对齐）。 */
export interface ChatSessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 绑定的 persona id（对话优先外壳：驱动列表头像/主题色）。旧壳会话缺省。 */
  personaId?: string
  /** 聚焦工作区绝对路径；null = 全机通用助手。 */
  focusRoot?: string | null
  /** 本对话模型引用 `"providerId:modelId"`；空串/缺省 = 跟随全局默认。见 ChatSendRequest.modelRef。 */
  model?: string
  /** 本对话思考等级；缺省 = 尚未定格（渲染层打开时定格为「最近使用」）。 */
  effort?: EffortLevel
  /** 已归档（不在左侧对话列表里显示）；缺省 = 未归档。 */
  archived?: boolean
  /** 项目成员名单（主对话；含已移除的，见 MemberMeta.removed）。 */
  members?: MemberMeta[]
  /** 成员会话所属的主对话 id（成员会话不进左侧列表，故列表里的对话恒无此字段）。 */
  parentId?: string
  /** 群会话（团队群，#154）：列表与头部据此认「团队群」，分发只派给 `team === true` 的成员。见 StoredSession.group。 */
  group?: boolean
  /** 群会话的分支起点仓库根。见 StoredSession.baseRepo。 */
  baseRepo?: string
  /** 群会话的团队数上限（#223，1..MAX_MEMBERS）。见 StoredSession.teamLimit。 */
  teamLimit?: number
  /**
   * 这条会话有没有待确认的需求卡（#193，与 `chat-store.ts` 的 `ChatSessionMeta.pendingReq` 对齐）。
   * 只给主进程的 `plus_requests` 聚合扫描用来跳过读盘，渲染层不读它。
   */
  pendingReq?: boolean
  /**
   * 有没有一轮对话（至少一条 user / assistant 消息）。**仅主进程消费**：`items:overview` 只读索引时
   * 用它判可见性（与 `chat-store.ts` 的 `ChatSessionMeta.hasDialogue` 对齐）。
   */
  hasDialogue?: boolean
  /**
   * 清单状态摘要。**仅主进程消费**：`items:overview` 只读索引时据此判「准备做 / 已完成」，与
   * `chat-store.ts` 的 `ChatSessionMeta.todoState`（类型 `todos.ts` 的 `TodoStateSummary`）对齐。
   * 缺省 = 旧索引尚未回填，**不能当成没有清单**。
   */
  todoState?: SessionTodoStateSummary
}

/** 与 `main/services/todos.ts` 的 `TodoStateSummary` 对齐（preload 不能 import 主进程，故镜像一份）。 */
export interface SessionTodoStateSummary {
  /** 进行中的清单；没有时 `id` / `title` 为 `''`、`items` 为 `[]`。 */
  id: string
  title: string
  items: TodoItem[]
  /** 最近一份清单已全部完成、且没被取消。 */
  done: boolean
}

/** 项目成员（与 services/members.ts 的 MemberRef 对齐）。 */
export interface MemberMeta {
  /** 成员会话 id（也是生成头像的种子）。 */
  sessionId: string
  name: string
  /** created = 主智能体创建（用主对话角色的设定）；mention = 用户 @ 加入的角色。 */
  origin: 'created' | 'mention'
  /** 设定来源角色 id。 */
  personaId: string
  /** 负责的文件夹（绝对路径）；null = 没有文件夹（不跟随主对话）。以成员会话的 focusRoot 为准。 */
  root: string | null
  duty: string
  /** 头像形状（主智能体建的成员创建时存下；@ 加入的与老成员没有）。 */
  shape?: string
  addedAt: number
  removed?: boolean
  /** 团队群里的「团队」（带独立工作副本的成员）；会话内成员没有这个字段。见 services/members.ts 的 MemberRef.team。 */
  team?: boolean
  /** 最近一次派来的任务标题。 */
  task?: string
  /** 最近一次结论（截断）与结局。 */
  last?: { text: string; at: number; status: 'done' | 'failed' | 'stopped'; task?: string }
  /** 用户在成员会话里亲自选过模型 / 思考等级（此后不再跟随主对话）。 */
  modelSet?: boolean
  effortSet?: boolean
}

/** 名片草稿（角色 / 定时任务）：主进程与渲染层共用 shared/drafts.ts。 */
export type { AgentDraft, AutotaskDraft }

/** 回滚（#121）：九件套类型唯一来源在 shared/chat-protocol.ts，由上面的 `export type *` 整份转发，不再复述。 */

/** 技能记录（与 services/skills.ts 的 SkillRecord 对齐）。 */
export interface SkillRecord {
  id: string
  name: string
  description: string
  trigger: string
  allowedTools: string[]
  license: string
  compatibility: string
  metadata: Record<string, string>
  instructions: string
  enabled: boolean
  /** 可用角色（角色 id）；null = 全部角色。内置技能恒为 null。 */
  roles: string[] | null
  /** 来源：`builtin` = 应用内置（不可删/编辑、恒启用）；`custom` = 用户创建/导入。 */
  source: 'builtin' | 'custom'
}

/** 技能导入结果（skills:import 回传；error 为稳定错误码，渲染层据此本地化）。 */
export interface SkillImportResult {
  ok: boolean
  id?: string
  name?: string
  error?: string
}

/** Agent 提示词记录（与 services/personas.ts 的 PersonaRecord 对齐）。 */
export interface PersonaRecord {
  id: string
  name: string
  /** 专长，一句话（frontmatter description）。 */
  description: string
  /** 头像 spec（Humation AvatarSpec 的 JSON 字符串；空 → 由 id 确定性生成）。 */
  avatar: string
  /**
   * 自定义头像图片（data URI；空串 = 无，回落生成头像）。**只读派生字段**：真源是主进程磁盘上的
   * 图片文件，不入 upsert 入参——改图走 setAvatarImage / clearAvatarImage。
   */
  avatarImage: string
  /** 偏好模型引用 `"providerId:modelId"`；空串 = 跟随主对话默认。 */
  model: string
  /** 工作区（绝对路径；空串 = 用角色的默认工作区）。设了则绑定此角色的新对话一开始就挂载它。 */
  workspace: string
  /** 正文 = 追加进主智能体系统提示词的内容。 */
  prompt: string
  enabled: boolean
  /** 仅当角色文件没能写盘时出现（upsert 返回）：提示「重启后会消失」，别当成功。 */
  writeFailed?: boolean
}

/** 本机用户资料（与 services/profile.ts 对齐）。 */
export interface UserProfile {
  /** 头像 spec（Humation AvatarSpec 的 JSON 字符串；空 → 固定 seed 默认头像）。 */
  avatar: string
  /** 自定义头像图片（data URI；空串 = 无）。只读派生字段，改图走 profile.setAvatarImage。 */
  avatarImage: string
}

/** 记忆类型：user 用户 / feedback 做事方式 / project 进展 / reference 资料（与 services/memory.ts 对齐）。 */
export type MemoryType = 'user' | 'feedback' | 'project' | 'reference'
/** 记忆条目（全局 / 角色 / 项目共用，与 services/memory.ts 对齐）。 */
export interface MemoryEntry {
  id: string
  type: MemoryType
  /** 一句话标题（进索引）。 */
  title: string
  /** 正文，可为空。 */
  body: string
  createdAt: number
  updatedAt: number
}
export interface MemorySnapshot {
  entries: MemoryEntry[]
  /** 当前索引总字数（与随消息下发同一口径）。 */
  used: number
  /** 索引总字数上限：写入后超出即拒写。 */
  budget: number
  maxEntries: number
  maxTitle: number
  maxBody: number
}
/** 记忆作用域：省略 = 全局；字符串 = 该工作区的项目记忆；`{ personaId }` = 该角色的记忆。 */
export type MemoryScopeArg = string | { personaId: string }
export type MemoryErrorCode = 'empty' | 'tooLong' | 'full' | 'budget' | 'notFound' | 'duplicate' | 'badType'
export type MemoryIpcResult = { ok: true; snapshot: MemorySnapshot } | { ok: false; code: MemoryErrorCode }

/**
 * 「一键整理记忆」的结果（`memory:condense`）。
 *
 * ⚠️ 这是**破坏性操作**：会改 / 删用户的记忆条目。所以成功分支把「动了什么」全带出来——
 * 界面必须如实显示，尤其是 `freedSpace === false` 时**不要说**「已腾出空间」。
 *
 * `ok: false` 的 `code`：
 *  - `empty`：这个作用域还没有条目，没什么可整理；
 *  - `model-unavailable`：没有可用的默认模型（不存在 / 被停用 / 密钥读不出来）。`reason` 已是一句
 *    可直接显示的话，`detail` 是技术定位。这类**没有修改任何记忆**；
 *  - `failed`：模型跑失败（网络 / 超时 / 返回不可解析 / 写盘失败）。同样没有修改记忆；
 *  - `aborted`：被中止；
 *  - `concurrent-change`：等待模型期间记忆被改 / 删 / 新增，**整轮没提交**（记忆未动），可再点一次；
 *  - `over-limit`：模型给出的集合仍超限，未提交（记忆未动），需要先删几条再整理。
 */
export type MemoryCondenseResult =
  | {
      ok: true
      before: { count: number; used: number }
      after: { count: number; used: number }
      /** 腾出多少字（负数表示反而变多）。 */
      freed: number
      /** 被改动或删除的旧条目数。 */
      changed: number
      /** 是否真的腾出了空间。`false` 时界面不能说「已腾出空间」。 */
      freedSpace: boolean
      /**
       * 整理结果里被跳过的条目：等模型返回期间，用户改过（`modified`）或删掉（`deleted`）了这几条。
       *
       * 跳过的意思是「这次整理对这几条没生效」——已删除的不复活、已改动的不顶掉用户版本。
       * 界面应如实提示，否则用户会以为整理没跑。
       */
      skipped: Array<{
        id: string
        reason: 'deleted' | 'modified'
        /** 归纳结果原本想写成的样子（`null` = 归纳结果里没有这条，原本要删掉它）。 */
        content: string | null
        /** 当前存储里的样子（`deleted` 时为 `null`）。 */
        current: string | null
      }>
      /** 用哪个模型做的（`providerId:modelId`）。 */
      model: string
    }
  | {
      ok: false
      code: 'empty' | 'model-unavailable' | 'failed' | 'aborted' | 'concurrent-change' | 'over-limit' | 'readFailed'
      reason: string
      detail?: string
      /** 只有 `concurrent-change` 带：被改动 / 删除 / 新增的条目 id。 */
      changed?: string[]
    }

/** Agent 提示词新建/更新入参（有 id 覆盖，无 id 新建）。 */
export interface PersonaUpsertInput {
  id?: string
  name: string
  description?: string
  avatar?: string
  model?: string
  /** 工作区（空串 = 改回默认工作区；缺省 = 保持原值）。 */
  workspace?: string
  prompt?: string
  enabled?: boolean
}

/** MCP「线缆类型」（与 services/mcp.ts + mcp-config.ts 对齐，按既定模式在 preload 内复述）。 */
export type McpTransport = 'stdio' | 'sse' | 'http'
export type McpStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'needs_config'
  | 'needs_secret'
/** env / header 值：明文字符串，或指向加密库的引用（真实值在主进程 `mcp:<id>:<secretRef>`）。 */
export type McpValue = string | { secretRef: string }

/** MCP 服务配置（不含运行期状态；`mcp:get` 返回此形状）。 */
export interface McpServerConfig {
  id: string
  name: string
  description: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, McpValue>
  url?: string
  headers?: Record<string, McpValue>
}

/** MCP 新建/更新入参（有 id 覆盖，无 id 新建）。 */
export interface McpServerInput {
  id?: string
  name: string
  description?: string
  transport: McpTransport
  command?: string
  args?: string[]
  env?: Record<string, McpValue>
  url?: string
  headers?: Record<string, McpValue>
  enabled?: boolean
}

/** 回渲染层的合并视图（配置 + 启用态 + 运行期状态）。 */
export interface McpServerView extends McpServerConfig {
  enabled: boolean
  /** 可用角色（角色 id）；null = 全部角色。 */
  roles: string[] | null
  scope: 'global'
  source: 'custom'
  status: McpStatus
  toolCount: number
  lastError: string | null
  /** status=needs_secret 时尚未填写的密钥字段名。 */
  missingSecrets: string[]
  /** 已发现工具的展示清单（原始名 + 命名空间化名 + 描述）。 */
  tools: { name: string; fqName: string; description: string }[]
}

/** 定时任务类型（与 services/tasks-types.ts 对齐，按既定模式在 preload 内复述）。 */
export type TaskStatus = 'active' | 'paused' | 'completed' | 'error'
export interface TaskSchedule {
  kind: 'once' | 'recurring'
  at?: string
  cron?: string
  tz: string
}
export interface TaskAuthorization {
  personaId: string | null
  modelRef: string | null
}
export interface TaskRun {
  firedAt: number
  finishedAt?: number
  status: 'ok' | 'error' | 'skipped' | 'aborted'
  summary?: string
  error?: string
  /** 绑定任务这次交给主角色的结果（见 services/handoff.ts）；没交接则缺省。 */
  handoff?: { summary: string; needsAction: boolean }
}
export interface TaskRecord {
  id: string
  title: string
  prompt: string
  schedule: TaskSchedule
  auth: TaskAuthorization
  sessionId: string
  /** 运行方式「在会话中运行」所在的会话 id（见 services/tasks-types.ts）；缺省 = 独立运行。 */
  ownerSessionId?: string
  /** 在哪个对话里创建的（对话里的确认名片）。 */
  originSessionId?: string
  status: TaskStatus
  createdAt: number
  updatedAt: number
  lastRunAt: number | null
  nextRunAt: number | null
  consecutiveErrors: number
  runs: TaskRun[]
}
export interface TaskCreateInput {
  title: string
  prompt: string
  schedule: TaskSchedule
  auth: TaskAuthorization
  /** 在哪个对话里创建的（由主进程 resolveAutotask 填，渲染层不传）。 */
  originSessionId?: string
  /** 运行方式：在这个会话中运行；缺省 = 独立运行。 */
  ownerSessionId?: string
}
export interface TaskUpdateInput {
  id: string
  title?: string
  prompt?: string
  schedule?: TaskSchedule
  auth?: Partial<TaskAuthorization>
  /** 运行方式：会话 id = 在该会话中运行，null = 独立运行，缺省 = 不改。 */
  ownerSessionId?: string | null
}
/** 创建结果：成功带记录，失败带稳定错误码（渲染层据此本地化）。 */
export type CreateTaskResult =
  | { ok: true; task: TaskRecord }
  | { ok: false; error: 'invalid-input' | 'invalid-tz' | 'invalid-cron' | 'invalid-once' | 'expired' }

/** 日程预览结果（确认名片实时校验，与 services/tasks.ts 的 PreviewScheduleResult 对齐）。 */
export type PreviewScheduleResult =
  | { ok: true; description: string; nextRunAt: number | null }
  | { ok: false; error: 'invalid-input' | 'invalid-tz' | 'invalid-cron' | 'invalid-once' }

/** 终端「线缆类型」（与 services/terminal.ts 对齐，按既定模式在 preload 内复述）。 */
export interface TerminalCreateOptions {
  cols: number
  rows: number
  cwd: string | null
  /** 选定的 shell 配置 id（来自 listShells）；空则用主进程默认。 */
  shellId?: string | null
}
/** 可选 shell 配置（渲染层只见 id/label/isDefault；path/args 留在主进程）。 */
export interface ShellProfile {
  id: string
  label: string
  isDefault?: boolean
}
export interface TerminalDataPayload {
  id: string
  data: string
}
export interface TerminalExitPayload {
  id: string
  exitCode: number
}

/** Git「线缆类型」（与 services/git.ts 对齐，按既定模式在 preload 内复述）。 */
export type GitStatusLetter = 'M' | 'A' | 'D' | 'U' | 'R' | 'C' | 'T'
export interface GitFileStatus {
  path: string
  rel: string
  name: string
  dir: string
  letter: GitStatusLetter
  staged: boolean
  unstaged: boolean
  conflicted: boolean
  untracked: boolean
}
export interface GitStatus {
  isRepo: boolean
  root: string
  branch: string | null
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  remotes: string[]
  mergeInProgress: boolean
  staged: GitFileStatus[]
  unstaged: GitFileStatus[]
  conflicts: GitFileStatus[]
}
export interface GitDiffLine {
  type: 'ctx' | 'add' | 'del' | 'hunk'
  oldNo?: number
  newNo?: number
  text: string
}
export interface GitCommit {
  oid: string
  short: string
  author: string
  email: string
  timestamp: number
  subject: string
}
export interface GitBranch {
  /** 本地分支为短名；远程分支含远程名前缀（origin/x） */
  name: string
  current: boolean
  /** 远程分支所属远程名；本地分支为 null */
  remote: string | null
  /** 本地分支的上游；无则 null */
  upstream: string | null
}
export type GitFailReason =
  | 'auth'
  | 'network'
  | 'rejected'
  | 'conflict'
  | 'dirty'
  | 'identity-needed'
  | 'empty'
  | 'unmerged'
  | 'no-git'
  | 'canceled'
  | 'error'
export type GitAvailable = { available: false } | { available: true; version: string; path: string }
export interface GitOpResult {
  ok: boolean
  reason?: GitFailReason
  message?: string
  /** delete-branch 回 unmerged 时：未合并到当前 HEAD 的提交数 */
  count?: number
}

/** AI 生成提交信息所用的模型配置（与 chat 的模型形状一致；密钥仍在主进程按 providerId 解密）。 */
export interface GitGenModel {
  adapter: 'anthropic' | 'openai' | 'responses'
  providerId: string
  baseURL: string
  model: string
}
/** 生成语言：跟随界面语言；主进程只区分 en 与其余（回退简体中文）。 */
export type GitGenLocale = 'zh-CN' | 'en'
/** 生成结果：成功时 text 为提交信息；失败时 reason/message 说明原因。 */
export interface GitGenerateResult {
  ok: boolean
  text?: string
  /** 被用户中断：text 为已生成的部分（可能为空串）。 */
  aborted?: boolean
  reason?: GitFailReason
  message?: string
}

/** 服务商探针「线缆类型」（与 services/provider.ts 对齐）。 */
export interface ProbeConfig {
  adapter: 'anthropic' | 'openai' | 'responses'
  providerId: string
  baseURL: string
}

export interface ProviderListModelsResult {
  ok: boolean
  models?: string[]
  kind?: string
  message?: string
}

/** IM 机器人（远程通道）状态，与 services/remote/index.ts 的 BotView / ScanEvent 对齐。 */
export type BotPlatform = 'feishu' | 'telegram' | 'web'
export type BotReplyMode = 'stream' | 'final'
/** 回复范围：all 全部 / personas 选中角色的对话 / sessions 选中的对话（两份清单都保留，切模式不丢）。 */
export interface BotReplyScope {
  mode: 'all' | 'personas' | 'sessions'
  personas: string[]
  sessions: string[]
}
export interface BotView {
  id: string
  platform: BotPlatform
  name: string
  region?: 'cn' | 'intl'
  username?: string
  enabled: boolean
  state: 'off' | 'connecting' | 'connected' | 'error'
  error?: string
  replyMode: BotReplyMode
  scope: BotReplyScope
  users: { id: string; name?: string; pairedAt: number }[]
}
export interface RemoteState {
  bots: BotView[]
}
export type BotScanEvent =
  | { scanId: string; status: 'done'; botId: string }
  | { scanId: string; status: 'denied' | 'expired' | 'cancelled' }
  | { scanId: string; status: 'error'; error: string }

export interface ChatEventPayload {
  turnId: string
  sessionId: string
  event: ChatStreamEvent
}

/**
 * 白名单 API：只向渲染层暴露明确、受控的能力。
 * 绝不暴露原始 ipcRenderer 或任何 Node 模块。
 * 详见 docs/architecture/security.md。
 */
const api = {
  platform: process.platform,
  window: {
    minimize: (): Promise<void> => ipcRenderer.invoke('window:minimize'),
    toggleMaximize: (): Promise<void> => ipcRenderer.invoke('window:toggle-maximize'),
    close: (): Promise<void> => ipcRenderer.invoke('window:close'),
    /** 窗口是否全屏（macOS 全屏时红绿灯隐藏，图标栏不再为它让位） */
    isFullScreen: (): Promise<boolean> => ipcRenderer.invoke('window:is-fullscreen'),
    onFullScreen: (cb: (on: boolean) => void): (() => void) => {
      const listener = (_e: unknown, on: boolean): void => cb(on)
      ipcRenderer.on('window:fullscreen', listener)
      return () => ipcRenderer.removeListener('window:fullscreen', listener)
    },
    /** 主题切换时同步原生标题栏控件（min/max/close）的图标配色 */
    setOverlaySymbolColor: (color: string): Promise<void> =>
      ipcRenderer.invoke('window:set-overlay', color)
  },
  /** 工作区文件系统：打开文件夹、读目录、读写文件、挑选附件。 */
  fs: {
    openFolder: (): Promise<OpenFolderResult | null> => ipcRenderer.invoke('fs:open-folder'),
    /** 在系统文件管理器中打开目录（仅限受信根内的目录，文件一律拒绝） */
    revealFolder: (path: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('fs:reveal-folder', path),
    readDir: (path: string): Promise<DirEntry[]> => ipcRenderer.invoke('fs:read-dir', path),
    readFile: (path: string): Promise<ReadFileResult> => ipcRenderer.invoke('fs:read-file', path),
    writeFile: (path: string, content: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('fs:write-file', path, content),
    /** 原生多选对话框挑选附件；返回描述（含是否受支持），base64 留在主进程 */
    pickAttachments: (): Promise<PickedAttachment[]> => ipcRenderer.invoke('fs:pick-attachments'),
    /** 粘贴的文件（截图 / 复制的文件）：交字节由主进程落临时目录并授权；data=null 表示过大不读，仅报体积 */
    pasteAttachment: (file: {
      name: string
      mime: string
      size: number
      data: Uint8Array | null
    }): Promise<PickedAttachment> => ipcRenderer.invoke('fs:paste-attachment', file),
    /** 已选为附件的图片：缩略图，full 为 true 时取原图（data URI）；不是本次选中的图片或读不到为 null */
    attachmentImage: (path: string, full = false): Promise<string | null> =>
      ipcRenderer.invoke('fs:attachment-image', path, full),
    /**
     * 拖入 / 粘贴的条目：按下标返回文件夹的位置，或带真实路径的文件（已判定并授权，同选择框）；取不到路径的
     * （截图等）为 null，由调用方照旧交字节。路径在这里从 File 对象取出、直接交主进程——页面只能递 File，
     * 递不了路径，伪造不出「用户拖入的文件 / 文件夹」。
     */
    droppedEntries: (files: File[]): Promise<(DroppedEntry | null)[]> => {
      const paths = files.map((f) => {
        try {
          return webUtils.getPathForFile(f)
        } catch {
          return ''
        }
      })
      return ipcRenderer.invoke('fs:dropped-entries', paths)
    }
  },
  /** 应用配置（~/.deva-plus/config.json 非敏感项）：同步读（首帧防闪烁）+ 异步读/写。 */
  config: {
    /** 同步取整份配置，供首帧读取主题/语言，避免闪烁 */
    getSync: (): Record<string, unknown> => ipcRenderer.sendSync('config:get-sync'),
    get: (): Promise<Record<string, unknown>> => ipcRenderer.invoke('config:get'),
    /**
     * 顶层浅合并补丁（值为 undefined 删除该键）。`models` 段走**合并**语义：渲染层整段回写的是它加载时的快照，
     * 主进程会以当前配置为基准合并（同 id 覆盖、未知 id 保留、新增追加），所以陈旧快照抹不掉别人后来写的 provider。
     *
     * 同 id provider 的 `models` 数组也是逐条合并的：磁盘上多出来、这份补丁里没有的模型会被追加保留
     * （外部写入如 magpie 新增的模型不能被快照抹掉）。
     *
     * **删除必须显式声明**：合并语义下「没传」不等于「用户删了」（也可能只是快照旧或者外部刚写进来的）。
     *  - 删 provider：`removedProviders: string[]`（provider id）
     *  - 删模型：`removedModels: Record<string, string[]>`（provider id → 该 provider 下要删的 model id）
     *    键值分开而不是拼 `pid:mid`，因为模型 id 允许含冒号。
     * 两个键都只是内部簿记，不会落进 config.json。
     */
    set: (
      patch: Record<string, unknown> & { removedProviders?: string[]; removedModels?: Record<string, string[]> }
    ): Promise<ConfigSetResult> => ipcRenderer.invoke('config:set', patch),
    /**
     * 订阅「配置被外部批量改动」（如从原版导入并入服务商 / 角色启用态）。
     * 渲染层据此重载模型、角色列表，不必重启或切页。返回取消订阅函数。
     * 注意：自己的 `set` 回写不会触发它（主进程刻意不在 setConfig 里广播，避免刷新循环）。
     */
    onChanged: (cb: (p: ConfigChangedEvent) => void): (() => void) => {
      const listener = (_e: unknown, p: ConfigChangedEvent): void => cb(p)
      ipcRenderer.on('config:changed', listener)
      return () => ipcRenderer.removeListener('config:changed', listener)
    }
  },
  /** 赞助商内置中转站启动验证结果（内置默认配置随包集成；每次启动向官方中转验证一次）。 */
  sponsor: {
    getConfig: (): Promise<SponsorResolution> => ipcRenderer.invoke('sponsor:get-config'),
    onChanged: (cb: (resolution: SponsorResolution) => void): (() => void) => {
      const listener = (_e: unknown, resolution: SponsorResolution): void => cb(resolution)
      ipcRenderer.on('sponsor:changed', listener)
      return () => ipcRenderer.removeListener('sponsor:changed', listener)
    }
  },
  /** 技能（全局 ~/.deva-plus/skills）：列出 / 读取 / 上传导入 / 删除 / 启停。渲染层不写技能文件——创建经上传，或经对话（create_skill 工具 / 主智能体直接写技能目录）。 */
  skills: {
    list: (): Promise<SkillRecord[]> => ipcRenderer.invoke('skills:list'),
    get: (id: string): Promise<SkillRecord | null> => ipcRenderer.invoke('skills:get', id),
    import: (): Promise<SkillImportResult> => ipcRenderer.invoke('skills:import'),
    /** 删除 = 技能文件夹移到系统回收站；ok:false 表示未能移入，技能原样保留。 */
    remove: (id: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('skills:remove', id),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('skills:set-enabled', id, enabled),
    /** 设置可用角色（角色 id 数组；null = 全部角色）。内置技能不可设置。 */
    setRoles: (id: string, roles: string[] | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('skills:set-roles', id, roles),
    /** 订阅 skills:changed（技能目录变化后推送的全表），返回取消订阅函数（仿 tasks.onChanged）。 */
    onChanged: (cb: (skills: SkillRecord[]) => void): (() => void) => {
      const listener = (_e: unknown, skills: SkillRecord[]): void => cb(skills)
      ipcRenderer.on('skills:changed', listener)
      return () => ipcRenderer.removeListener('skills:changed', listener)
    }
  },
  import: importApi,
  /** 备份包：导出到本地文件 / 从本地文件还原（整机复原，与 import 的「补缺」是两件事）。 */
  backup: backupApi,
  /** 运行日志（#195）：回传 warn/error 与导出近 3 天日志 zip。 */
  logs: logsApi,
  /** 本机用户资料（个人资料面板）：头像 spec 存 config.json，图片另存 ~/.deva-plus/profile/。 */
  profile: {
    get: (): Promise<UserProfile> => ipcRenderer.invoke('profile:get'),
    /** ok=false 表示配置没写进磁盘（权限 / 磁盘满），重启后会回到旧头像。 */
    setAvatar: (spec: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('profile:set-avatar', spec),
    /** 写入头像图片（data URI）；空串 = 清除。返回读回的 data URI（失败 / 清除为空串）。 */
    setAvatarImage: (dataUri: string): Promise<string> =>
      ipcRenderer.invoke('profile:set-avatar-image', dataUri)
  },
  /**
   * 记忆：查看 / 增改删 / 清空，与模型的 memory_* 工具同一套校验。
   * 末位可选 scope：省略 = 全局记忆（~/.deva/memory.json）；字符串 = 该工作区的项目记忆（~/.deva/projects/<key>/）；
   * `{ personaId }` = 该角色的记忆（~/.deva/personas/memory/<id>.json）。
   */
  memory: {
    list: (scope?: MemoryScopeArg): Promise<MemorySnapshot> => ipcRenderer.invoke('memory:list', scope),
    /** 无 id 新增（type、title 必填），有 id 更新（省略的字段保持原值）。 */
    write: (
      input: { type?: MemoryType; title?: string; body?: string },
      id?: string,
      scope?: MemoryScopeArg
    ): Promise<MemoryIpcResult> => ipcRenderer.invoke('memory:write', input, id, scope),
    remove: (id: string, scope?: MemoryScopeArg): Promise<MemoryIpcResult> =>
      ipcRenderer.invoke('memory:delete', id, scope),
    clear: (scope?: MemoryScopeArg): Promise<MemoryIpcResult> => ipcRenderer.invoke('memory:clear', scope),
    /**
     * 用当前默认模型把已有条目精简一遍腾空间，**不新增任何内容**（二开独有，上游没有这个入口）。
     *
     * 破坏性（会改 / 删条目，归纳前自动备份）。模型不可用时**不会跑一半**——点下去就返回
     * `code: 'model-unavailable'` 并说明原因。
     */
    condense: (scope?: MemoryScopeArg): Promise<MemoryCondenseResult> => ipcRenderer.invoke('memory:condense', scope)
  },
  /** Agent 提示词（全局 ~/.deva-plus/personas）：列出 / 读取 / 新建更新 / 删除 / 启停。 */
  personas: {
    list: (): Promise<PersonaRecord[]> => ipcRenderer.invoke('personas:list'),
    get: (id: string): Promise<PersonaRecord | null> => ipcRenderer.invoke('personas:get', id),
    upsert: (input: PersonaUpsertInput): Promise<PersonaRecord> =>
      ipcRenderer.invoke('personas:upsert', input),
    remove: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('personas:remove', id),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('personas:set-enabled', id, enabled),
    /** 覆盖手动排序：整表按传入 id 顺序落盘（花名册拖拽 / 置顶）。 */
    reorder: (ids: string[]): Promise<{ ok: true }> =>
      ipcRenderer.invoke('personas:reorder', ids),
    /**
     * 写入自定义头像（data URI，png/jpeg/webp）。返回落盘后读回的 data URI；参数非法 / 写失败返回空串。
     * 同一 id 重复上传即覆盖。新建角色须**先 upsert 拿到 id** 再调用。
     */
    setAvatarImage: (id: string, dataUri: string): Promise<string> =>
      ipcRenderer.invoke('personas:set-avatar-image', id, dataUri),
    /** 清除自定义头像（回落 Humation 生成头像）。 */
    clearAvatarImage: (id: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('personas:clear-avatar-image', id)
  },
  /**
   * MCP 服务（全局 ~/.deva-plus/mcp.json）：列出 / 读取 / 增改删 / 启停 / 重试 / 密钥。
   * 启用即连接：连接由主进程按启用态、配置、密钥自动对账，渲染层不直接连 / 断。
   * 连接、子进程 spawn、密钥解密全部在主进程；渲染层只见配置与运行期状态，明文密钥永不回传。
   */
  mcp: {
    list: (): Promise<McpServerView[]> => ipcRenderer.invoke('mcp:list'),
    get: (id: string): Promise<McpServerConfig | null> => ipcRenderer.invoke('mcp:get', id),
    upsert: (input: McpServerInput): Promise<McpServerConfig> =>
      ipcRenderer.invoke('mcp:upsert', input),
    remove: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('mcp:remove', id),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: true }> =>
      ipcRenderer.invoke('mcp:set-enabled', id, enabled),
    /** 设置可用角色（角色 id 数组；null = 全部角色）。只影响哪些角色的对话里能用，不重连。 */
    setRoles: (id: string, roles: string[] | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('mcp:set-roles', id, roles),
    /** 连接失败后手动重试（按当前配置重新对账），返回最新视图。 */
    retry: (id: string): Promise<McpServerView | null> => ipcRenderer.invoke('mcp:retry', id),
    /** 写入某服务的某密钥字段（空串即删除；明文永不回渲染层）。 */
    setSecret: (
      id: string,
      field: string,
      value: string
    ): Promise<{ ok: boolean; available: boolean }> =>
      ipcRenderer.invoke('mcp:set-secret', id, field, value),
    /** 是否已配置某密钥字段（布尔，不回显明文）。 */
    hasSecret: (id: string, field: string): Promise<boolean> =>
      ipcRenderer.invoke('mcp:has-secret', id, field),
    /** 订阅 mcp:status 状态广播，返回取消订阅函数（仿 chat.onEvent）。 */
    onStatus: (cb: (view: McpServerView) => void): (() => void) => {
      const listener = (_e: unknown, view: McpServerView): void => cb(view)
      ipcRenderer.on('mcp:status', listener)
      return () => ipcRenderer.removeListener('mcp:status', listener)
    }
  },
  /** 密钥安全存储：只写不读明文（set 空串即删除）。 */
  secrets: {
    set: (providerId: string, key: string): Promise<{ ok: boolean; available: boolean }> =>
      ipcRenderer.invoke('secrets:set', providerId, key),
    has: (providerId: string): Promise<boolean> => ipcRenderer.invoke('secrets:has', providerId),
    delete: (providerId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('secrets:delete', providerId),
    list: (): Promise<string[]> => ipcRenderer.invoke('secrets:list'),
    available: (): Promise<boolean> => ipcRenderer.invoke('secrets:available')
  },
  /** 服务商探针：拉取模型清单（在主进程发起，密钥不出主进程）。 */
  provider: {
    listModels: (cfg: ProbeConfig): Promise<ProviderListModelsResult> =>
      ipcRenderer.invoke('provider:list-models', cfg)
  },
  /** 会话：发送、中止、重置、列表/载入/删除、回应权限、订阅流式事件。 */
  chat: {
    send: (req: ChatSendRequest): Promise<{ turnId: string }> =>
      ipcRenderer.invoke('chat:send', req),
    /** 回合进行中插入一条消息（见 ChatInsertRequest）。 */
    insert: (req: ChatInsertRequest): Promise<ChatInsertResult> => ipcRenderer.invoke('chat:insert', req),
    /** 撤回某对话全部待送达的插入消息，返回合并后的原文（没有则为空串）与附件。 */
    withdrawInserts: (sessionId: string): Promise<TakenInserts> =>
      ipcRenderer.invoke('chat:withdraw-inserts', sessionId),
    /** 手动压缩历史（/compact）：无后续模型轮，只回发 compacted + done 事件。 */
    compact: (req: ChatCompactRequest): Promise<{ turnId: string }> =>
      ipcRenderer.invoke('chat:compact', req),
    /** 立即建档一条空对话（对话优先外壳）：首发前即落盘，重启仍在。工作区被别的会话占用时 ok=false。 */
    createSession: (req: ChatCreateSessionRequest): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('chat:create-session', req),
    /**
     * 带结论开新对话的预览（W3）：只读，返回可逐句取消的结论条目、被上限截掉的条数与 revision。
     * 提交时把 revision 原样交给 createSession，主进程据此拒绝已过期的勾选。
     */
    seedPreview: (req: ChatSeedPreviewRequest): Promise<ChatSeedPreviewResult> =>
      ipcRenderer.invoke('chat:seed-preview', req),
    /** 切换本对话模型并立即落库（不等下一次发送）。 */
    setModel: (req: ChatSetModelRequest): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:set-model', req),
    /**
     * 模型引用体检：本对话（主对话 + 未移除成员）里引用已失效的会话清单。只读。
     * 判定只在主进程做（可用性规则唯一一份），渲染层只消费结果、不复算。
     */
    scanModelSwap: (req: ChatModelSwapScanRequest): Promise<BrokenRef[]> =>
      ipcRenderer.invoke('chat:model-swap-scan', req),
    /**
     * **全量**服务商里密钥用不了的（`nokey` / `keyunreadable`），不论有没有会话引用它。
     * 批量替换的候选集据此排除，否则「缺密钥但没会话在用」的服务商会漏掉，用户换过去还是不能用。
     */
    blockedProviders: (): Promise<BlockedProviderRef[]> =>
      ipcRenderer.invoke('chat:model-swap-blocked-providers'),
    /**
     * 批量替换：把本对话里所有引用 fromRef 的会话改成 toRef（引用不同的原样跳过）。
     * 目标模型不可用时整批拒绝、回 { error }（文案已在主进程按界面语言出好）。
     */
    applyModelSwap: (req: ChatModelSwapApplyRequest): Promise<ModelSwapResult | { error: string }> =>
      ipcRenderer.invoke('chat:model-swap-apply', req),
    /** #44：本对话是否已授权 AI 自主切换成员模型（默认关闭）。只读，界面据此显示开关状态。 */
    memberModelAutonomyGet: (mainId: string): Promise<boolean> =>
      ipcRenderer.invoke('chat:member-model-autonomy-get', { mainId }),
    /**
     * #44：开关「允许 AI 自主切换成员模型」。只改授权布尔、不触发任何换模；关闭不回滚已换的模型。
     * ok=false 表示没落盘（内存已回滚），界面应提示稍后重试。
     */
    memberModelAutonomySet: (req: ChatMemberModelAutonomySetRequest): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:member-model-autonomy-set', req),
    /**
     * #201：本对话的「成员交差回流主智能体」**显式设置**（三态）。`null` = 没设过、跟随全局默认；
     * `true` / `false` = 本对话自己设过。有效值（会话值 ?? 全局默认）由主进程在交付时算，界面不复算。
     */
    memberWakeReportGet: (mainId: string): Promise<boolean | null> =>
      ipcRenderer.invoke('chat:member-wake-report-get', { mainId }),
    /**
     * #201：开关本对话的「成员交差回流」。`enabled` 传 `null` = 恢复跟随全局默认（删掉会话设置）。
     * ok=false 表示没落盘（内存已回滚），界面应提示稍后重试。
     */
    memberWakeReportSet: (req: ChatMemberWakeReportSetRequest): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:member-wake-report-set', req),
    /**
     * #201：全局默认「新建会话默认是否回流」（`config.json` 的 `memberWakeReport.default`，出厂 true）。
     * 改它只改默认值，不去改已有会话各自的设置。
     */
    memberWakeReportDefaultGet: (): Promise<boolean> =>
      ipcRenderer.invoke('chat:member-wake-report-default-get'),
    /** #201：写全局默认（只管新建会话的默认）。ok=false 表示没落盘（配置导入中或写盘失败）。 */
    memberWakeReportDefaultSet: (
      req: ChatMemberWakeReportDefaultSetRequest
    ): Promise<{ ok: boolean }> => ipcRenderer.invoke('chat:member-wake-report-default-set', req),
    /** 切换本对话思考等级并立即落库（不等下一次发送）。 */
    setEffort: (req: ChatSetEffortRequest): Promise<{ ok: true }> =>
      ipcRenderer.invoke('chat:set-effort', req),
    /** 挂载 / 卸载本对话的聚焦工作区并立即落库（不等下一次发送）。被别的会话占用时 ok=false，error 点名占用者。 */
    setFocus: (req: ChatSetFocusRequest): Promise<{ ok: true } | { ok: false; error: string }> =>
      ipcRenderer.invoke('chat:set-focus', req),
    /** 重命名对话并立即落库，回传最终标题（清空即恢复自动标题）；尚未建档的会话回 null。 */
    renameSession: (req: ChatRenameSessionRequest): Promise<{ title: string } | null> =>
      ipcRenderer.invoke('chat:rename-session', req),
    /** 归档 / 取消归档并立即落库（不改顺序）；尚未建档的会话回 ok:false。 */
    setArchived: (req: { sessionId: string; archived: boolean }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:set-archived', req),
    abort: (turnId: string): Promise<{ ok: true }> => ipcRenderer.invoke('chat:abort', turnId),
    /** 停止一个后台运行的子智能体（toolUseId = 其 Task 卡 id）；已结束 / 不存在回 ok:false。 */
    stopSubagent: (sessionId: string, toolUseId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:stop-subagent', sessionId, toolUseId),
    /** 某项目下的会话清单（按 updatedAt 倒序） */
    listSessions: (workspaceRoot: string | null): Promise<ChatSessionMeta[]> =>
      ipcRenderer.invoke('chat:list-sessions', workspaceRoot),
    /** 载入某会话历史，重建展示气泡 */
    loadSession: (sessionId: string, workspaceRoot: string | null): Promise<DisplayMessage[]> =>
      ipcRenderer.invoke('chat:load-session', sessionId, workspaceRoot),
    /**
     * 主会话可见的成员会话待决需求卡（#144）：传主会话 id，按成员会话 parentId 归属匹配。
     * 返回项 `{ sid, memberName, block }`，`sid` 是成员会话 id；处置与回执落该会话。
     */
    pendingMemberReqs: (sessionId: string): Promise<PendingMemberReq[]> =>
      ipcRenderer.invoke('chat:pending-member-reqs', sessionId),
    /** 对话记录里的图片附件（ref 见 AttachmentChip）：缩略图，full 为 true 时取原图（data URI）；对不上为 null */
    attachmentImage: (sessionId: string, ref: string, full = false): Promise<string | null> =>
      ipcRenderer.invoke('chat:attachment-image', sessionId, ref, full),
    /** 载入历史 + 进行中回合的 turnId（同一时刻取出，用于接上别处发起、仍在跑的一轮） */
    /** 接上某会话：历史 + 进行中的回合（turnId 与开始时刻 startedAt，空闲时都为 null）。 */
    attachSession: (
      sessionId: string
    ): Promise<{ messages: DisplayMessage[]; turnId: string | null; startedAt: number | null }> =>
      ipcRenderer.invoke('chat:attach-session', sessionId),
    /** 删除某会话（主对话连同它的成员会话一并删除） */
    deleteSession: (sessionId: string, workspaceRoot: string | null): Promise<{ ok: true }> =>
      ipcRenderer.invoke('chat:delete-session', sessionId, workspaceRoot),
    /** 移除主对话的一个成员（不再派任务，进行中的任务中止，成员会话保留）。 */
    removeMember: (sessionId: string, memberSessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:remove-member', sessionId, memberSessionId),
    /**
     * #154 设为 / 取消团队群（「转为团队群」）：`group=true` 时 `baseRepo` 必填（团队分支从它的 dev 切出）。
     * 新模型：新建一条群会话、原会话整体挂成它的第一个团队（历史与原有成员班子保留，另开工作副本）。
     * 成功回新群会话的 id（`groupId`）；失败回 `{ ok:false, message }`（已校验，不留半成品）。
     */
    setGroup: (req: ChatSetGroupRequest): Promise<ChatSetGroupResult> =>
      ipcRenderer.invoke('chat:set-group', req),
    /**
     * #154 加入团队（入群即开工作副本）：建成员会话（或拉已有会话）+ 自动建 worktree 并绑定目录。
     * 失败已回滚、可重试；重复点幂等（返回里 `already: true` 且成员是原来那个）。
     */
    addTeam: (req: ChatAddTeamRequest): Promise<ChatAddTeamResult> =>
      ipcRenderer.invoke('chat:add-team', req),
    /**
     * #154 群分发的一句判定落点：建草稿卡 / 判重命中按「追加」/ 纯聊天讨论不建卡 / 空群回提示。
     * 判定口径只在主进程这一处，界面不要自己判「该不该建卡」。
     */
    groupDispatch: (req: {
      sessionId: string
      route: ChatGroupRoute
      /** 要派的团队名（群里的团队；会话内成员会被拒）。 */
      team?: string
      text?: string
      title?: string
    }): Promise<ChatGroupDispatchResult> => ipcRenderer.invoke('chat:group-dispatch', req),
    /** #154 停掉群里的某个团队（`chat:stop-member`）：中止它这一轮 + 停掉后台子任务；停止 ≠ 移除（团队还在群里）。 */
    stopMember: (sessionId: string, memberSessionId: string): Promise<ChatStopMemberResult> =>
      ipcRenderer.invoke('chat:stop-member', sessionId, memberSessionId),
    /** #154 改群里的一个团队名（`chat:rename-team`）：只改台账名字与团队会话标题，不动 `team/<slug>` 分支。 */
    renameTeam: (req: ChatRenameTeamRequest): Promise<ChatRenameTeamResult> =>
      ipcRenderer.invoke('chat:rename-team', req),
    /** #154 群设置里换群管理角色（`chat:set-group-persona`）：只改群会话自己的 personaId，不动成员、不动历史。 */
    setGroupPersona: (req: ChatSetGroupPersonaRequest): Promise<ChatSetGroupPersonaResult> =>
      ipcRenderer.invoke('chat:set-group-persona', req),
    /** #223 群设置里的「团队数上限」（`chat:set-group-team-limit`）：群会话自己的 teamLimit（1..MAX_MEMBERS 的整数）。 */
    setGroupTeamLimit: (req: ChatSetGroupTeamLimitRequest): Promise<ChatSetGroupTeamLimitResult> =>
      ipcRenderer.invoke('chat:set-group-team-limit', req),
    /**
     * 按「轮」删除对话（同步删上下文）：turnIndices 为 0 基轮下标集合，
     * 返回删除后重建的展示气泡（供渲染层就地替换，保证展示与落盘一致、重启不变）；
     * 对话正在进行 / 压缩 / 回滚时不删，回 null。
     */
    deleteTurns: (
      sessionId: string,
      workspaceRoot: string | null,
      turnIndices: number[]
    ): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:delete-turns', sessionId, workspaceRoot, turnIndices),
    /**
     * 清空上下文：在记录末尾插一条边界标记（不删消息），模型之后的请求只看到标记之后的内容。
     * 返回重建后的展示气泡；对话正在进行 / 压缩 / 回滚时不改，回 null。
     */
    clearContext: (sessionId: string): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:clear-context', sessionId),
    /** 撤销最后一次清空（摘掉那条标记，模型视图退回清理前）。返回重建后的展示气泡；没有可撤的标记时回 null。 */
    undoClear: (sessionId: string): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:undo-clear', sessionId),
    /**
     * 从某一条清空处分出新会话（继承那次清空之前的全部历史），返回新会话 id；没有清空标记时回 null。
     * `at` = 清空标记在记录里的绝对下标（cleared 块的 count）；省略 = 最后一条清空。
     */
    branchFromClear: (sessionId: string, at?: number): Promise<{ id: string } | null> =>
      ipcRenderer.invoke('chat:branch-from-clear', sessionId, at),
    /**
     * 归档清空前的记录：另存为一条已归档的新对话，并从当前对话移除清空前的全部消息（含清空标记）。
     * 不切换当前对话。返回新对话 id 与当前对话重建后的展示气泡；无法操作（无清空 / 历史正被改写）回 null。
     */
    archiveBeforeClear: (sessionId: string): Promise<{ id: string; messages: DisplayMessage[] } | null> =>
      ipcRenderer.invoke('chat:archive-before-clear', sessionId),
    /**
     * 删除清空前的记录：永久移除最后一次清空之前的全部消息与该清空标记。返回重建后的展示气泡；
     * 无法操作（无清空 / 历史正被改写）回 null。
     */
    deleteBeforeClear: (sessionId: string): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:delete-before-clear', sessionId),
    /**
     * 全部清除：清空这段对话的全部上下文（消息、待办、边车、检查点），对话本身保留、标题回到自动标题。
     * 返回清空后重建的展示气泡（此时为空数组）；对话正忙（进行中 / 压缩 / 回滚）时不执行，回 null。
     */
    clearAllContext: (sessionId: string, workspaceRoot: string | null): Promise<DisplayMessage[] | null> =>
      ipcRenderer.invoke('chat:clear-all-context', sessionId, workspaceRoot),
    /** 待办清单：某会话的当前状态（切到该会话时拉取，此后的变化走 todos 事件）。 */
    todos: (sessionId: string): Promise<TodoState> => ipcRenderer.invoke('chat:todos', sessionId),
    /** 上下文占用：按 modelRef（本对话生效模型）算窗口与压缩线；模型解析不了回 null。 */
    contextUsage: (sessionId: string, modelRef: string): Promise<ContextUsage | null> =>
      ipcRenderer.invoke('chat:context-usage', sessionId, modelRef),
    /** 手动取消当前清单（回合进行中不受理）：胶囊收起，下一条消息告知模型。返回取消后的状态。 */
    cancelTodoList: (sessionId: string): Promise<TodoState> =>
      ipcRenderer.invoke('chat:todo-cancel', sessionId),
    /** 检查点回滚·列表：每轮的改动量 + 能否撤销上次回滚。 */
    rewindList: (sessionId: string): Promise<{ turns: RewindTurnStat[]; canUndo: boolean }> =>
      ipcRenderer.invoke('chat:rewind-list', sessionId),
    /** 检查点回滚·预览：回到第 turn 轮之前要动的文件与撤不回的命令；会话或轮不存在回 null。 */
    rewindPreview: (sessionId: string, turn: number): Promise<RewindPreview | null> =>
      ipcRenderer.invoke('chat:rewind-preview', sessionId, turn),
    /** 检查点回滚·执行（主进程重算计划，不信任渲染层预览）；返回重建的展示气泡。 */
    rewindApply: (req: RewindApplyRequest): Promise<RewindApplyResult> =>
      ipcRenderer.invoke('chat:rewind-apply', req),
    /** 撤销上次回滚（仅当其后没有新消息 / 压缩 / 删轮）。 */
    rewindUndo: (sessionId: string): Promise<RewindUndoResult> =>
      ipcRenderer.invoke('chat:rewind-undo', sessionId),
    /** 落定角色名片终态（接受/拒绝）：持久化 proposals 边车，防重开退回 pending / 重复建角色。 */
    resolveProposal: (
      sessionId: string,
      toolUseId: string,
      status: 'accepted' | 'rejected'
    ): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:resolve-proposal', sessionId, toolUseId, status),
    /**
     * 成员回传卡拍板（W4）：merge=合并 / hold=先不合。只记决定，主进程不跑 git merge。
     * error：no-session / no-report（没这条交差）/ decided（已拍过板，不可撤销）/
     *        compacting（这段会话正在压缩，历史正在改写，稍后再点）。
     */
    resolveReport: (
      sessionId: string,
      reportId: string,
      kind: 'merge' | 'hold'
    ): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('chat:resolve-report', sessionId, reportId, kind),
    /**
     * 落定定时任务确认名片——**唯一的授权时刻**：
     * create（带完整信封 taskInput）即在主进程建任务本体 + 独占会话，成功回 taskId；dismiss 记忽略。
     * 创建后触发零交互，故一切授权须在此 taskInput 里议定完毕。
     */
    resolveAutotask: (
      sessionId: string,
      toolUseId: string,
      action: 'create' | 'dismiss',
      taskInput?: TaskCreateInput
    ): Promise<ResolveAutotaskResult> =>
      ipcRenderer.invoke('chat:resolve-autotask', sessionId, toolUseId, action, taskInput),
    /**
     * 会话里 B/C/D/F/G 五张需求卡的处置（M2 / 结项）：用户在卡上点按钮 → 以 `confirmed` 身份真实落板。
     *
     * `decision` 取值按卡固定（见 `ReqDecision`）：B=`create|dismiss`、C=`confirm|cancel`、
     * D=`accept|reject`、F=`advance|hold`、G(结项)=`closeout|cancel`。
     *
     * `payload` **仅 G 结项卡用**：带用户在卡上编辑后的四组终稿 `{groups}`；其它四种卡不传。
     * 结项确认时主进程优先用它落盘（取不到才回落种子里的提议快照）。
     *
     * 回执里的 `status` 供**本地立即**把卡收成终态；别的窗口 / 手机端靠 `card_resolved` 广播
     * （`card: 'req'`）。失败时 `ok:false` 且带 `error` / `message`，界面按 `error` 文案化，
     * 不要直接显示英文码。
     */
    resolveReq: (
      sessionId: string,
      toolUseId: string,
      decision: ReqDecision,
      payload?: ChatResolveReqPayload
    ): Promise<ResolveReqResult> =>
      ipcRenderer.invoke('chat:resolve-req', sessionId, toolUseId, decision, payload),
    /** 回应 ask_user 询问（每题的选中项标签或自由输入；answers 为 null 表示取消） */
    respondAsk: (payload: AskResponse): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:ask-response', payload),
    /** 回应 exit_plan 计划审阅（approve=批准并执行 / keep=继续完善） */
    respondPlan: (payload: PlanResponse): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:plan-response', payload),
    /** 回应「请求挂载工作区」（path=已选目录 / null=暂不挂载） */
    respondMount: (payload: MountResponse): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:mount-response', payload),
    /**
     * 回应「提议派发」卡（见 dispatch-offer.ts）。
     *
     * 三种回执，缺省语义明确：
     * - `newSessionId` 有值 → 建成了；
     * - `newSessionId: null` 且**没有** `reason` → 用户点了「先不用」（拒绝）；
     * - `newSessionId: null` 且**有** `reason` → 界面尝试建会话但失败了（磁盘写不动、工作区被占等），
     *   原因原样带回，主进程据此判为「没派成」而不是「用户拒绝」。
     */
    respondDispatch: (payload: DispatchResponse): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('chat:dispatch-response', payload),
    /** 订阅 chat:event，返回取消订阅函数 */
    onEvent: (cb: (payload: ChatEventPayload) => void): (() => void) => {
      const listener = (_e: unknown, payload: ChatEventPayload): void => cb(payload)
      ipcRenderer.on('chat:event', listener)
      return () => ipcRenderer.removeListener('chat:event', listener)
    },
    /** 对话清单在别处变了（手机上新建的空对话），需重新 listSessions；返回取消订阅函数 */
    onSessionsChanged: (cb: () => void): (() => void) => {
      const listener = (): void => cb()
      ipcRenderer.on('chat:sessions-changed', listener)
      return () => ipcRenderer.removeListener('chat:sessions-changed', listener)
    },
    /** 正在看这个对话：记为已读（与手机共用，手机上的红点随之消掉）。 */
    markRead: (sessionId: string): Promise<{ ok: true }> => ipcRenderer.invoke('chat:mark-read', sessionId),
    /** 手机等别的设备改了对话（看过 / 删除 / 归档 / 改模型）；返回取消订阅函数 */
    onRemoteChange: (cb: (c: ChatRemoteChange) => void): (() => void) => {
      const listener = (_e: unknown, c: ChatRemoteChange): void => cb(c)
      ipcRenderer.on('chat:remote-change', listener)
      return () => ipcRenderer.removeListener('chat:remote-change', listener)
    }
  },
  /** git worktree 并行工作区（二开独有）：通道实现在 ./worktree.ts，说明随模块搬走了。 */
  worktree: worktreeApi,
  /** 集成终端：列出已装 shell、建 PTY、写输入、改尺寸、销毁；订阅数据/退出事件。 */
  terminal: {
    /** 本机可用 shell 清单（PowerShell / cmd / Git Bash / pwsh 等，按平台探测） */
    listShells: (): Promise<ShellProfile[]> => ipcRenderer.invoke('terminal:list-shells'),
    create: (opts: TerminalCreateOptions): Promise<{ id: string }> =>
      ipcRenderer.invoke('terminal:create', opts),
    write: (id: string, data: string): void => ipcRenderer.send('terminal:input', id, data),
    resize: (id: string, cols: number, rows: number): void =>
      ipcRenderer.send('terminal:resize', id, cols, rows),
    dispose: (id: string): void => ipcRenderer.send('terminal:dispose', id),
    /** 订阅 terminal:data，返回取消订阅函数 */
    onData: (cb: (payload: TerminalDataPayload) => void): (() => void) => {
      const listener = (_e: unknown, payload: TerminalDataPayload): void => cb(payload)
      ipcRenderer.on('terminal:data', listener)
      return () => ipcRenderer.removeListener('terminal:data', listener)
    },
    /** 订阅 terminal:exit，返回取消订阅函数 */
    onExit: (cb: (payload: TerminalExitPayload) => void): (() => void) => {
      const listener = (_e: unknown, payload: TerminalExitPayload): void => cb(payload)
      ipcRenderer.on('terminal:exit', listener)
      return () => ipcRenderer.removeListener('terminal:exit', listener)
    }
  },
  /**
   * Git 源代码管理（调用系统 git，对标 VS Code）。
   * 凭据全交系统 git / 凭据管理器——此处**无任何凭据相关方法**。
   * 所有涉及仓库的方法都收 `dir`（受信项目根），主进程先 assertInside 校验。
   */
  git: {
    /** git 是否可用（定位成功 + --version 跑通） */
    available: (): Promise<GitAvailable> => ipcRenderer.invoke('git:available'),
    /** 完整状态（分支 / upstream / ahead-behind / 分组文件） */
    status: (dir: string): Promise<GitStatus> => ipcRenderer.invoke('git:status', dir),
    /** 文件级 diff（staged=index↔HEAD；否则 worktree↔index；untracked=读全文件当新增） */
    diff: (
      dir: string,
      path: string,
      opts: { staged?: boolean; untracked?: boolean }
    ): Promise<GitDiffLine[]> => ipcRenderer.invoke('git:diff', dir, path, opts),
    stage: (dir: string, paths: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:stage', dir, paths),
    unstage: (dir: string, paths: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:unstage', dir, paths),
    /** 丢弃（破坏性，UI 先确认）：tracked→checkout HEAD 还原；untracked→删文件 */
    discard: (dir: string, tracked: string[], untracked: string[]): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:discard', dir, tracked, untracked),
    commit: (dir: string, message: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:commit', dir, message),
    /** 设置身份（identity-needed 后回写；global 决定 --global/--local） */
    setConfig: (dir: string, name: string, email: string, global: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:set-config', dir, name, email, global),
    branches: (dir: string): Promise<GitBranch[]> => ipcRenderer.invoke('git:branches', dir),
    checkout: (dir: string, ref: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:checkout', dir, ref),
    createBranch: (dir: string, name: string, checkout: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:create-branch', dir, name, checkout),
    /** 检出远程分支为本地跟踪分支（checkout --track origin/x） */
    checkoutRemote: (dir: string, remoteRef: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:checkout-remote', dir, remoteRef),
    /** 合并 ref 到当前分支；冲突回 reason=conflict */
    merge: (dir: string, ref: string): Promise<GitOpResult> => ipcRenderer.invoke('git:merge', dir, ref),
    mergeAbort: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:merge-abort', dir),
    /** 删除本地分支；未合并时回 reason=unmerged + count，UI 确认后 force=true 强删 */
    deleteBranch: (dir: string, name: string, force: boolean): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:delete-branch', dir, name, force),
    renameBranch: (dir: string, oldName: string, newName: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:rename-branch', dir, oldName, newName),
    /** 删除远程分支（破坏性，UI 先确认） */
    deleteRemoteBranch: (dir: string, remote: string, branch: string): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:delete-remote-branch', dir, remote, branch),
    log: (dir: string, depth?: number): Promise<GitCommit[]> =>
      ipcRenderer.invoke('git:log', dir, depth),
    init: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:init', dir),
    fetch: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:fetch', dir),
    pull: (dir: string): Promise<GitOpResult> => ipcRenderer.invoke('git:pull', dir),
    /** 推送（无 upstream 时传 branch 触发 -u origin <branch> 首推，否则传 null） */
    push: (dir: string, setUpstreamBranch: string | null): Promise<GitOpResult> =>
      ipcRenderer.invoke('git:push', dir, setUpstreamBranch),
    /**
     * AI 生成提交信息：把「将要提交」的 diff 交模型生成（密钥在主进程解密，不经渲染层）；locale 跟随界面语言。
     * 带 reqId 时边生成边经 onCommitMessageDelta 推送原始片段，并可用 cancelCommitMessage 中断。
     */
    generateCommitMessage: (
      dir: string,
      model: GitGenModel,
      locale: GitGenLocale,
      reqId?: string
    ): Promise<GitGenerateResult> =>
      ipcRenderer.invoke('git:generate-commit-message', dir, model, locale, reqId),
    /** 中断 reqId 对应的生成（已结束则无操作） */
    cancelCommitMessage: (reqId: string): Promise<boolean> =>
      ipcRenderer.invoke('git:cancel-commit-message', reqId),
    /** 订阅生成中的原始文本片段，返回取消订阅函数 */
    onCommitMessageDelta: (cb: (reqId: string, text: string) => void): (() => void) => {
      const listener = (_e: unknown, reqId: string, text: string): void => cb(reqId, text)
      ipcRenderer.on('git:commit-gen-delta', listener)
      return () => ipcRenderer.removeListener('git:commit-gen-delta', listener)
    }
  },
  /**
   * 定时任务 / 自动任务（全局 ~/.deva-plus/tasks.json）：列出 / 读取 / 创建 / 更新 / 删除 / 启停 / 立即运行。
   * 创建时批准、执行时零交互——授权信封在任务创建时议定，触发执行不再弹任何确认。
   */
  tasks: {
    list: (): Promise<TaskRecord[]> => ipcRenderer.invoke('tasks:list'),
    get: (id: string): Promise<TaskRecord | null> => ipcRenderer.invoke('tasks:get', id),
    create: (input: TaskCreateInput): Promise<CreateTaskResult> =>
      ipcRenderer.invoke('tasks:create', input),
    update: (input: TaskUpdateInput): Promise<TaskRecord | null> =>
      ipcRenderer.invoke('tasks:update', input),
    remove: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('tasks:delete', id),
    setStatus: (id: string, status: TaskStatus): Promise<TaskRecord | null> =>
      ipcRenderer.invoke('tasks:set-status', id, status),
    /** 「完成后通知本对话」开关：开 = 绑定创建它的对话，关 = 独立运行。 */
    /**
     * 立即运行（委托调度器串行队列；调度器未就绪则 ok:false）。
     * 同一任务已在运行 / 排队时不重复入队，返回 ok:true + already。
     */
    runNow: (
      id: string
    ): Promise<{ ok: boolean; reason?: string; already?: 'running' | 'queued' }> =>
      ipcRenderer.invoke('tasks:run-now', id),
    /**
     * 校验日程并返回人读摘要 + 下次触发（确认名片实时预览，只读不建任务）。
     * `allowPast`：任务列表/详情展示已创建任务时传 true——一次性时间虽已过但日程合法则回落人读摘要，
     * 不把「已完成」误标为「日程无效」（名片编辑态省略，默认严格：过期即报错）。
     */
    preview: (
      schedule: TaskSchedule,
      locale: 'zh-CN' | 'en',
      allowPast?: boolean
    ): Promise<PreviewScheduleResult> =>
      ipcRenderer.invoke('tasks:preview', schedule, locale, allowPast === true),
    /** 订阅 tasks:changed 全量广播，返回取消订阅函数（仿 mcp.onStatus）。 */
    onChanged: (cb: (tasks: TaskRecord[]) => void): (() => void) => {
      const listener = (_e: unknown, tasks: TaskRecord[]): void => cb(tasks)
      ipcRenderer.on('tasks:changed', listener)
      return () => ipcRenderer.removeListener('tasks:changed', listener)
    },
    /**
     * 订阅 tasks:navigate 导航意图，返回取消订阅函数。
     * 主进程发起：通知点击带 `{sessionId}`（打开定时任务独占会话 / 刚回复完的对话）；托盘「定时任务概览」带 `{pane:'tasks'}`（切到 Tasks 标签）。
     */
    onNavigate: (cb: (payload: { sessionId?: string; pane?: 'tasks' }) => void): (() => void) => {
      const listener = (_e: unknown, payload: { sessionId?: string; pane?: 'tasks' }): void =>
        cb(payload)
      ipcRenderer.on('tasks:navigate', listener)
      return () => ipcRenderer.removeListener('tasks:navigate', listener)
    }
  },
  /**
   * 看板（AI 的需求中台）。通道前缀 `taskboard:`，见 `main/services/board.ts` 与
   * `shared/board-protocol.ts`。
   *
   * **这里没有身份参数**：主进程把「经渲染层 IPC 来的写操作」一律当作用户本人操作
   * （`BOARD_HUMAN_CALLER`）。AI 走 `board_*` 工具，那条路的身份由主进程从 `ToolContext` 构造。
   * 渲染层永远不该能声明自己是人还是 AI——能声明就等于能提权。
   */
  board: {
    /** 全部未结项的卡（按 seq 升序）。已结项的不在列表里。 */
    list: (): Promise<BoardCard[]> => ipcRenderer.invoke('taskboard:list'),
    /** 单张卡（含已结项）。 */
    get: (id: string): Promise<BoardCard | null> => ipcRenderer.invoke('taskboard:get', id),
    create: (input: BoardCardCreate): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:create', input),
    update: (input: BoardCardUpdate): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:update', input),
    /** 删卡。只有人能删（AI 没有这个工具）。 */
    remove: (id: string): Promise<BoardWriteResult<null>> => ipcRenderer.invoke('taskboard:remove', id),
    /** 确认草稿卡：清 draft/dragged 并前进一列。只有人能确认。 */
    confirmDraft: (id: string): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:confirm-draft', id),
    /**
     * 人工指派认领会话（并立刻通知那个会话）。
     * `sessionId` 由界面从会话列表里选；`sessionName` 只用于通知文案。
     */
    claim: (cardId: string, sessionId: string, sessionName?: string): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:claim', cardId, sessionId, sessionName),
    /**
     * 撤回一条认领：把这个会话从这张卡的 `claims` 里摘掉。
     *
     * 用途是清掉「会话已删、认领还挂着」的幽灵条目（指派是替换语义，换不了单条）。
     * 删空是合法的：`claims = []` 表示「没人管，等人指派」。
     */
    unclaim: (cardId: string, sessionId: string): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:unclaim', cardId, sessionId),
    addComment: (cardId: string, input: BoardCommentInput): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:add-comment', cardId, input),
    /**
     * 删一条评论。**只有人能用**（AI 没有对应工具，见 `services/board.ts` 的权限说明）。
     *
     * 删一级评论会**连同它的二级回复一起删**（`removed` 是实际删掉的条数，
     * 界面可据此提示「连同 N 条回复一起删」）。
     */
    removeComment: (
      cardId: string,
      commentId: string
    ): Promise<BoardWriteResult<BoardCard> & { removed?: number }> =>
      ipcRenderer.invoke('taskboard:remove-comment', cardId, commentId),
    /*
     * 标记 / 取消标记一条一级评论已解决。二级（回复）不承载解决状态，主进程会拒。
     * 走 IPC 时身份恒为人类（`BOARD_HUMAN_CALLER`）：人能解任意评论，
     * 「AI 标错了我来纠正」正是这个入口的用途（见 `services/board.ts` 的注释）。
     */
    setCommentResolved: (
      cardId: string,
      commentId: string,
      resolved: boolean
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:set-comment-resolved', cardId, commentId, resolved),
    /**
     * 切换一条一级评论「待处理 / 记录」（#79）。`blocking = true` 表示它挡
     * 「待澄清 → 澄清确认」的门；`false` 是记录型（只留痕）。
     *
     * **只有人能切**（主进程 `setCommentBlocking` 走 `requireHuman`）：AI 写的评论恒为记录型，
     * 要不要升级成待处理由人在界面上点。二级（回复）返回 `invalid`，不承载这个标记。
     */
    setCommentBlocking: (
      cardId: string,
      commentId: string,
      blocking: boolean
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:set-comment-blocking', cardId, commentId, blocking),
    setColumn: (
      cardId: string,
      column: BoardColumn,
      dragged: boolean
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:set-column', cardId, column, dragged),
    /**
     * 推进预检（#51，只读，不写板）：返回当前卡的逐门证据（`gates`）、所有 `> 当前列` 的
     * 合法目标（`targets`）与 `maxReachable`；传 `to` 时附带该目标的 `gatesOk`。
     * 归类卡 / 已结项 / 回收站卡返回 `ok:false` 与 `message`。
     */
    advanceCheck: (cardId: string, to?: BoardColumn): Promise<BoardAdvancePreview> =>
      ipcRenderer.invoke('taskboard:advance-check', cardId, to),
    /**
     * 测试门只读视图（#58）：卡上的测试命令、最近一次检查结果与当前判定（未跑过 / 已过期 /
     * 未通过等都体现在 `gate.reason` 与 `gate.message`）。只读，不运行测试、不写卡。
     * 卡不存在返回 null。
     */
    testGateState: (cardId: string): Promise<BoardTestGateState | null> =>
      ipcRenderer.invoke('taskboard:test-gate-state', cardId),
    /**
     * 人类带缺口强推（#51）：界面先展示缺口，用户确认后再调。
     * 服务层走同一 `advanceCard` 入口（caller 恒为人类），把这次缺口写进一条系统记录
     * （`systemNote: 'advance-force'`）并一次性落盘。证据齐时与普通推进等价。
     */
    advanceForce: (
      cardId: string,
      column: BoardColumn,
      dragged = false
    ): Promise<BoardAdvanceResult> =>
      ipcRenderer.invoke('taskboard:advance-force', cardId, column, dragged),
    /**
     * 换列 + 记一条退回依据，**一次落盘、一次广播**。
     *
     * 界面「按建议退回」用它替代原先的 `addComment` + `setColumn` 两次调用：
     * 两次调用的中间会落盘并广播，别的窗口先看到「列没变但有依据」（或顺序反过来时
     * 留下「有依据但没退」的孤儿评论）。
     *
     * `note` 是那条依据评论：`authorId` / `authorName` 由界面给（谁点的就是谁），
     * `body` 为退回依据正文。主进程会把它标成 `systemNote: 'rollback'`。
     * `body` trim 后为空时只换列、不写评论。
     */
    setColumnWithNote: (
      cardId: string,
      column: BoardColumn,
      note: { authorId: string; authorName: string; body: string }
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:set-column-with-note', cardId, column, note),
    /**
     * 撤销一次「推进到下一列」：还原列 / 进列时刻 / 待确认标记。
     * 与 `setColumn` 分开的理由见主进程 `restoreColumn` 的注释 —— 撤销是还原快照，
     * 不是「再做一次换列」（那会把 `enteredColumnAt` 刷成现在、并把 `dragged` 置 true）。
     * `expectColumn`：撤销时这张卡应该还在的那一列；对不上就拒绝，避免覆盖用户后来的操作。
     */
    restoreColumn: (
      cardId: string,
      snapshot: { column: BoardColumn; enteredColumnAt?: number; dragged?: boolean },
      expectColumn?: BoardColumn
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:restore-column', cardId, snapshot, expectColumn),
    addDecision: (cardId: string, input: BoardDecisionInput): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:add-decision', cardId, input),
    setDecisionStatus: (
      cardId: string,
      decisionId: string,
      status: BoardDecision['status'],
      supersedes?: string,
      rejectReason?: string,
      replace?: boolean
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:set-decision-status', cardId, decisionId, {
        status,
        supersedes,
        rejectReason,
        replace
      }),
    setDecisionStage: (
      cardId: string,
      decisionId: string,
      stage: BoardDecision['stage']
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:set-decision-stage', cardId, decisionId, stage),
    removeDecision: (cardId: string, decisionId: string): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:remove-decision', cardId, decisionId),
    /** 给一条已被驳回的决策补 / 改「驳回理由」（空串=改回未说明）。 */
    setDecisionRejectReason: (
      cardId: string,
      decisionId: string,
      rejectReason: string
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:set-decision-reject-reason', cardId, decisionId, rejectReason),
    /** 关联提交（同 sha 幂等）。 */
    addCommit: (cardId: string, commit: BoardCommitRef): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:add-commit', cardId, commit),
    removeCommit: (cardId: string, sha: string): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:remove-commit', cardId, sha),
    /**
     * 写一条提交评论。第 4 个参数 `parentId` 非空即**二级回复**：
     * 指向同一次提交下的某条评论（指向二级时主进程自动挂到它的一级父，最多两级）；
     * 回复一条已解决的一级评论会把它重开。
     *
     * 一级评论照旧传三个参数即可（`parentId` 省略）。
     */
    addCommitComment: (
      cardId: string,
      sha: string,
      body: string,
      parentId?: string
    ): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:add-commit-comment', cardId, sha, body, parentId),
    /** 结项：写 4 项 + closedAt（时刻由主进程铸），此后这张卡从列表与广播里消失。 */
    closeout: (cardId: string, values: BoardCloseoutValues): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:closeout', cardId, values),
    /**
     * 改子卡状态 / 搁置（#36）。`state` 与 `shelved` 二选一：都给或都缺会被主进程拒（`invalid`）。
     *
     * 通道 `taskboard:child-state`，服务层是 `board-child.ts` 的 `setChildState` / `setChildShelved`。
     * 返回的 `card` 是改后的卡（失败时 `message` 就是给人看的那句理由）。
     */
    childState: (arg: {
      cardId: string
      state?: 'pending' | 'doing' | 'done' | 'dropped'
      shelved?: boolean
    }): Promise<BoardWriteResult<BoardCard>> => ipcRenderer.invoke('taskboard:child-state', arg),
    /**
     * 改归属（#36）：把一张卡挂到某个归类下，或从归类里摘出来（`parentId: null`）。
     *
     * 通道 `taskboard:assign-child`，服务层是 `board-child.ts` 的 `assignChild`。
     * 校验（只准一层 / 草稿归类不收 / 跨项目不收 / 自己是归类不能再挂）都在服务层，界面不必预判。
     */
    assignChild: (arg: {
      cardId: string
      parentId?: string | null
    }): Promise<BoardWriteResult<BoardCard>> => ipcRenderer.invoke('taskboard:assign-child', arg),
    /** #57 误挂纠正：列出某会话待确认的提议（只读，不写板）。 */
    correctionList: (sessionId: string): Promise<unknown[]> =>
      ipcRenderer.invoke('taskboard:correction-list', sessionId),
    /** #57 误挂纠正：用户确认后执行迁移（服务层复核 revision，原子搬运）。 */
    correctionConfirm: (proposalId: string): Promise<unknown> =>
      ipcRenderer.invoke('taskboard:correction-confirm', proposalId),
    /**
     * 打开这张卡的**结项对话**（不再有全屏结项页 / AI 候选通道）。
     *
     * 结项改为「会话内 AI 调工具出结项卡、人确认后写板」。本方法不产候选、不写板，只负责
     * 定位/新建会话并起一轮，返回 `{ ok, sessionId, created }`（或 `{ ok:false, reason }`）；
     * 渲染层据 `sessionId` 切到那个对话。卡有来源会话就复用，没有（或已删）就新建一个。
     */
    launchCloseout: (cardId: string): Promise<BoardCloseoutLaunchResult> =>
      ipcRenderer.invoke('taskboard:launch-closeout', cardId),
    /*
     * ── 回收站（软删）与归档 ──
     *
     * `remove` 的语义是**移到回收站**（不是真删）：主进程写 `discardedAt`，卡仍在 board.json 里。
     * 上面那几条是「能取回来」的另一半。
     */
    /** 回收站列表（有 `discardedAt` 且未结项，30 天内）。 */
    listTrash: (): Promise<BoardCard[]> => ipcRenderer.invoke('taskboard:trash'),
    /** 从回收站恢复：清 `discardedAt`，回原列、`seq` 不变。不在回收站 → `invalid`。 */
    restoreDiscarded: (id: string): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:restore-discarded', id),
    /** 已结项列表（有 `closedAt`），按结项时间降序。 */
    listClosed: (): Promise<BoardCard[]> => ipcRenderer.invoke('taskboard:closed'),
    /** 重新打开已结项的卡：清 `closedAt` / `closeout`，回原列、`seq` 不变。 */
    reopen: (id: string): Promise<BoardWriteResult<BoardCard>> => ipcRenderer.invoke('taskboard:reopen', id),
    /** 保存卡详情那组字段（描述 / 优先级 / 标签）。`commits` 等界面自造字段被主进程忽略。 */
    saveDetail: (cardId: string, patch: BoardCardDetailPatch): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:save-detail', cardId, patch),
    /**
     * 功能点（#29）的**局部**写入口：新增 / 勾选 / 删除 / 改文本 / 改状态，一次只按 `id` 动一条。
     *
     * 不复用 `saveDetail`：那是「整段存」，两个人各改一条时后保存的会抹掉先保存的；这里每条
     * 只动数组里的一个元素。`action` 的五种形态见 `shared/board-protocol.ts` 的
     * `BoardFeatureWriteAction`。界面那半整体还没做（归 #36 重构），先把通道打通。
     */
    features: (cardId: string, action: BoardFeatureWriteAction): Promise<BoardWriteResult<BoardCard>> =>
      ipcRenderer.invoke('taskboard:feature-write', cardId, action),
    /**
     * 解析 sha 前缀 → 提交摘要（手动补入口用，**先给用户确认再写入**）。
     * 不传仓库路径：主进程自己从受信根里找。
     */
    resolveCommit: (shaPrefix: string): Promise<BoardCommitRef | null> =>
      ipcRenderer.invoke('taskboard:resolve-commit', shaPrefix),
    /** 取一次提交的文件改动（进提交详情页用；现算，不落盘）。 */
    getCommitFiles: (sha: string): Promise<BoardCommitFile[]> =>
      ipcRenderer.invoke('taskboard:commit-files', sha),
    /** 看板设置（缺文件时主进程返回默认值）。 */
    getSettings: (): Promise<BoardSettings> => ipcRenderer.invoke('taskboard:get-settings'),
    /**
     * 队列状态快照：哪些会话、哪张卡、几条待处理、合并窗口何时到期。
     *
     * **只用来取初值**（事件只报变化，进会话时队列里若已经有待处理，不会有推送过来）。
     * 之后的状态全部走 `onQueueChanged` 的推送，不要再按秒轮询。
     */
    queueState: (): Promise<BoardQueueState> => ipcRenderer.invoke('taskboard:queue-state'),
    /*
     * ── 写盘失败状态与「重新载入看板」（#152）──
     *
     * 盘上 board.json 被外部改过、且与本进程内存里的同卡改动合不上时，主进程拒写盘并保持拒写
     * （不重载就一直撞同一冲突）。界面据 `writeFailure()` / `onWriteFailureChanged` 显示提示，
     * 用户点「重新载入看板」调 `reload()`：丢掉内存里尚未落盘的改动，以盘上那份为准重新载入，
     * 之后写盘恢复。
     */
    /**
     * 重新载入看板：清空内存态并以盘上 `board.json` 为准重新载入（语义同重启）。
     * 内存里尚未保存的改动会被丢弃；失败时返回 `{ ok:false, message }`（文件损坏时原文件已改名保留）。
     */
    reload: (): Promise<BoardReloadResult> => ipcRenderer.invoke('taskboard:reload'),
    /** 最近一次写盘失败的状态（写成功 / 重新载入成功后为 null）。 */
    writeFailure: (): Promise<BoardWriteFailure | null> => ipcRenderer.invoke('taskboard:write-failure'),
    /**
     * 订阅写盘失败状态变化（`taskboard:write-failure-changed`）。
     * 载荷 = `BoardWriteFailure | null`（`null` 表示已恢复：写盘成功或重新载入成功）。返回取消订阅函数。
     */
    onWriteFailureChanged: (cb: (state: BoardWriteFailure | null) => void): (() => void) => {
      const listener = (_e: unknown, state: BoardWriteFailure | null): void => cb(state)
      ipcRenderer.on('taskboard:write-failure-changed', listener)
      return () => ipcRenderer.removeListener('taskboard:write-failure-changed', listener)
    },
    /*
     * ── 项目（多项目）──
     *
     * 项目是**互斥单值归属**（不是标签）：一张卡只属于一个项目。
     * **`seq` 不按项目独立**（全局唯一，迁卡不重新编号）。
     * 删项目必须显式指定处置方式（`mode: 'archive' | 'move'`），没有「连带删卡」这个选项——
     * 见 `shared/board-protocol.ts` 的 `BoardProjectDeleteMode`。
     */
    listProjects: (includeArchived = false): Promise<BoardProject[]> =>
      ipcRenderer.invoke('taskboard:projects', includeArchived),
    getProject: (id: string): Promise<BoardProject | null> =>
      ipcRenderer.invoke('taskboard:project-get', id),
    createProject: (input: BoardProjectCreate): Promise<BoardWriteResult<BoardProject>> =>
      ipcRenderer.invoke('taskboard:project-create', input),
    updateProject: (id: string, patch: BoardProjectUpdate): Promise<BoardWriteResult<BoardProject>> =>
      ipcRenderer.invoke('taskboard:project-update', id, patch),
    archiveProject: (id: string): Promise<BoardWriteResult<BoardProject>> =>
      ipcRenderer.invoke('taskboard:project-archive', id),
    unarchiveProject: (id: string): Promise<BoardWriteResult<BoardProject>> =>
      ipcRenderer.invoke('taskboard:project-unarchive', id),
    /**
     * 删项目。项目下还有卡时**必须**显式给 `del`（`{mode:'archive'}` 归档整个项目 /
     * `{mode:'move',moveTo}` 迁卡并删项目），否则拒绝并说明——
     * 删项目不该顺手抹掉用户的需求与留痕。
     *
     * 返回里的 `moved` 是迁卡明细（旧号 → 新号）。注意当前 `seq` 全局唯一、迁卡不改号，
     * 所以 `from === to`（详见主进程 `deleteProject` 注释）。
     */
    deleteProject: (
      id: string,
      del?: BoardProjectDeleteMode
    ): Promise<BoardWriteResult<null> & { moved?: Array<{ id: string; from: number; to: number }> }> =>
      ipcRenderer.invoke('taskboard:project-delete', id, del),
    setSettings: (patch: Partial<BoardSettings>): Promise<BoardWriteResult<BoardSettings>> =>
      ipcRenderer.invoke('taskboard:set-settings', patch),
    /**
     * 订阅 taskboard:changed。
     *
     * 回调**第一个参数是全量未结项卡**（老签名，保持不动）；**第二个参数是全量项目**
     * （含已归档），新增。老消费点只看第一个参数，不受影响。
     *
     * 为什么加参数而不是换成一个对象：`BoardPane.tsx` / `BoardClaimBar.tsx` 把第一参数
     * 直接当数组用（`setCards(list)`），换成对象会当场炸（`list.filter is not a function`）。
     * 渲染层不归本模块改，所以选「加一个可选参数」这条兼容路。
     */
    onChanged: (cb: (cards: BoardCard[], projects: BoardProject[]) => void): (() => void) => {
      const listener = (_e: unknown, cards: BoardCard[], projects: BoardProject[]): void =>
        cb(cards, projects)
      ipcRenderer.on('taskboard:changed', listener)
      return () => ipcRenderer.removeListener('taskboard:changed', listener)
    },
    /**
     * 只关心项目变更时用这个（内部仍是同一个广播，只是把入参收窄到 projects）。
     *
     * 为什么不单独开一个 `taskboard:projects-changed` 通道：项目和卡本来就该一起变
     * （删项目 → 它下面的卡也得重算），分两条通道会引入「projects 到了但 cards 还是旧的」的
     * 时序缝隙。同一份广播、两个消费口味，比为它再造一条通道干净。
     */
    onProjectsChanged: (cb: (projects: BoardProject[]) => void): (() => void) => {
      const listener = (_e: unknown, _cards: BoardCard[], projects: BoardProject[]): void =>
        cb(projects)
      ipcRenderer.on('taskboard:changed', listener)
      return () => ipcRenderer.removeListener('taskboard:changed', listener)
    },
    /**
     * 订阅**队列状态变化**（`taskboard:queue-changed`）。
     *
     * 载荷 = `BoardQueueState` 全量快照，与 `queueState()` 同一个形状（主进程
     * `board-comments-queue.ts` 的 `onQueueChanged` 在入队 / 起轮取出 / 整队列丢弃时推，
     * 60ms 合批窗口内只推一条）。界面用它替掉 5 秒轮询：进会话先 `queueState()` 取一次初值，
     * 之后靠这条推送覆盖。
     *
     * 为什么不搭 `onChanged` 的便车：那条是「卡或项目变了」的广播（`taskboard:changed`），
     * 队列变化不写盘、卡也没变，塞进同一条会让每个消费方为它多接一个参数。
     */
    onQueueChanged: (cb: (state: BoardQueueState) => void): (() => void) => {
      const listener = (_e: unknown, state: BoardQueueState): void => cb(state)
      ipcRenderer.on('taskboard:queue-changed', listener)
      return () => ipcRenderer.removeListener('taskboard:queue-changed', listener)
    }
  },
  /**
   * 事项总览（只读聚合，「最近事项」事实活动流）。见 `main/services/items-overview.ts` 与
   * `shared/items-overview.ts`。
   *
   * 单独一个 `items:` 命名空间，不塞进 `board` 或 `chat`：它跨这两个域取数（会话清单 + 看板卡），
   * 挂在任何一边都会让那一边的语义变糊。
   *
   * 只有一次取数、**没有变更事件**：#76 去 AI 摘要后主进程不再有后台生成，也就没有「生成完推一次」
   * 的通道；界面按挂载 / 打开面板 / 回合跑完三个时机自己重取。
   */
  items: {
    /**
     * 一次拿到：最近 7 天有活动的事项（三组：正在做 / 准备做 / 已完成，组内已排序），
     * 状态位与天数已由主进程算好；标题由界面按事实拼，不调模型。
     */
    overview: (): Promise<SentenceOverview> => ipcRenderer.invoke('items:overview')
  },
  /**
   * 变更汇总（#113，`release:summary`，只读聚合）。见 `main/services/release-summary.ts` 与
   * `shared/release-summary.ts`。`root` 是仓库目录（看板项目绑定的目录），省略时主进程退到第一个绑定项目。
   * 打开面板取一次即可，不轮询、不订阅变更事件。
   */
  release: {
    summary: (opts: { root?: string }): Promise<ReleaseSummary> =>
      ipcRenderer.invoke('release:summary', opts ?? {})
  },
  /**
   * 系统剪贴板纯文本读写（走主进程原生 clipboard）。
   * sandbox 下 navigator.clipboard.readText 不可靠，故读/写统一走这里。
   */
  clipboard: {
    readText: (): Promise<string> => ipcRenderer.invoke('clipboard:read-text'),
    writeText: (text: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('clipboard:write-text', text)
  },
  /**
   * 交付卡（present_files）。只传对话 id + 调用 id + 序号：路径由主进程从该对话历史里那次调用取，
   * 只能作用于模型交付给用户的文件。
   */
  deliverables: {
    inspect: (sessionId: string, toolUseId: string): Promise<DeliverableInfo[]> =>
      ipcRenderer.invoke('deliverables:inspect', sessionId, toolUseId),
    /** 系统缩略图（取不到回落文件图标）的 data URL；文件不存在等返回 null。 */
    thumbnail: (sessionId: string, toolUseId: string, index: number): Promise<string | null> =>
      ipcRenderer.invoke('deliverables:thumbnail', sessionId, toolUseId, index),
    /** 用默认应用打开（仅成品类扩展名，见 DeliverableInfo.openable）。 */
    open: (sessionId: string, toolUseId: string, index: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('deliverables:open', sessionId, toolUseId, index),
    /** 在系统文件管理器中显示并选中该文件。 */
    reveal: (sessionId: string, toolUseId: string, index: number): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('deliverables:reveal', sessionId, toolUseId, index)
  },
  /**
   * 原型预览（#138 阶段 1）：把构建产物登记到 DEVA_HOME/previews/<sid>/<id>/ 并拿内网 server 的地址。
   * `ensure` 幂等（同一 <sid>/<id> 重复登记复用）；`source` 传交付物路径时，deliverables:inspect 会把它标为原型。
   */
  previews: {
    ensure: (sessionId: string, opts?: PreviewEnsureOptions): Promise<PreviewEnsureResult> =>
      ipcRenderer.invoke('previews:ensure', sessionId, opts ?? {}),
    list: (sessionId: string): Promise<PreviewInfo[]> => ipcRenderer.invoke('previews:list', sessionId)
  },
  /** 角色的默认工作区（没挂载工作区时的落点，见 main/services/role-home.ts）：角色编辑页用。 */
  workspace: {
    /** 角色的默认工作区路径（还没写过文件时 exists 为 false）。 */
    roleHome: (personaId: string): Promise<{ path: string; exists: boolean }> =>
      ipcRenderer.invoke('workspace:role-home', personaId)
  },
  /**
   * 检查更新（设置 → 关于）。状态由主进程持有，经 onState 推送；check / download / install 只负责触发。
   * download：Windows exe 安装的在应用内下载，其余在浏览器里打开安装包直链。
   */
  /**
   * 内置浏览器（Deva 操作网页用）。主窗口输入框上方的胶囊与「Deva 浏览器」窗口的外框共用：状态经 onState 推送；
   * 窗口收起时网页在屏幕外继续运行。
   */
  browser: {
    getState: (): Promise<BrowserUiState> => ipcRenderer.invoke('browser:state'),
    /** 外框界面载入完成，拉一次状态。 */
    ready: (): Promise<BrowserUiState> => ipcRenderer.invoke('browser:ready'),
    onState: (cb: (state: BrowserUiState) => void): (() => void) => {
      const listener = (_e: unknown, state: BrowserUiState): void => cb(state)
      ipcRenderer.on('browser:state', listener)
      return () => ipcRenderer.removeListener('browser:state', listener)
    },
    /** 展开窗口：切到指定标签，或某个对话的当前标签。 */
    open: (opts: { tab?: string; sessionId?: string } = {}): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:open', opts),
    /**
     * 在内置浏览器里打开一个网址（#139，交付卡「查看原型」等）：窗口没开先展开，复用本对话同 URL 标签或新建；
     * kind 决定新标签的默认设备预设（mobile→iPhone 16，pc→auto）。返回新/复用的 tabId 或错误。
     */
    openUrl: (
      sessionId: string,
      opts: { url: string; kind?: 'mobile' | 'pc' }
    ): Promise<{ ok: true; tabId: string } | { ok: false; error: string }> =>
      ipcRenderer.invoke('browser:open-url', sessionId, opts),
    /** 设置某标签的设备预设（#139，per-tab）：auto = 关闭模拟。 */
    setDevice: (tabId: string, presetId: DevicePresetId): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('browser:set-device', tabId, presetId),
    /** 弹出系统原生设备预设菜单（#139，单选、当前项打勾）；返回选中的 presetId，取消返回 null。 */
    presetMenu: (tabId: string, at: { x: number; y: number }): Promise<{ presetId: DevicePresetId | null }> =>
      ipcRenderer.invoke('browser:preset-menu', tabId, at),
    /** 收起到胶囊（网页继续在后台运行）。 */
    dock: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:dock'),
    /** 关闭某对话打开的全部网页（正等用户操作时不关，返回 ok:false）。 */
    closeSession: (sessionId: string): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:close-session', sessionId),
    /** 胶囊预览卡「固定」着看哪个标签（null = 没固定）：用户正在看，Deva 关不掉、闲置也不回收。 */
    setPreviewPinned: (tab: string | null): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:preview-pinned', tab),
    /** 预览卡开始显示某个标签的实时画面（同一时间只推一个标签）；帧经 onLiveFrame 到达。 */
    liveStart: (tab: string): Promise<boolean> => ipcRenderer.invoke('browser:live-start', tab),
    liveStop: (): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:live-stop'),
    onLiveFrame: (cb: (frame: BrowserLiveFrame) => void): (() => void) => {
      const listener = (_e: unknown, frame: BrowserLiveFrame): void => cb(frame)
      ipcRenderer.on('browser:live-frame', listener)
      return () => ipcRenderer.removeListener('browser:live-frame', listener)
    },
    pin: (on: boolean): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:pin', on),
    activate: (tab: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:activate', tab),
    closeTab: (tab: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:close-tab', tab),
    nav: (tab: string, what: 'back' | 'forward' | 'reload' | 'stop'): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:nav', tab, what),
    /**
     * 标签条「⋯」的系统菜单（前进 / 刷新 / 复制链接 / 在系统浏览器中打开），弹在窗口内坐标 at；菜单关闭后才返回。
     * labels 是各项文案（forward、reload、stopLoading、copyLink、openExternal），由外框按界面语言传入。
     */
    menu: (tab: string, labels: Record<string, string>, at: { x: number; y: number }): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:menu', tab, labels, at),
    /** 网页当前画面的缩略图（data URL，宽 480）；取不到返回 null。 */
    thumbnail: (tab: string): Promise<string | null> => ipcRenderer.invoke('browser:thumbnail', tab),
    /** 等用户操作时的「完成，继续」/「跳过」。 */
    handoff: (sessionId: string, answer: 'done' | 'skip'): Promise<{ ok: boolean }> =>
      ipcRenderer.invoke('browser:handoff', sessionId, answer),
    /** 停止该对话正在进行的回合。 */
    stop: (sessionId: string): Promise<{ ok: boolean }> => ipcRenderer.invoke('browser:stop', sessionId)
  },
  update: {
    getState: (): Promise<UpdateState> => ipcRenderer.invoke('update:get-state'),
    check: (): Promise<void> => ipcRenderer.invoke('update:check'),
    download: (): Promise<void> => ipcRenderer.invoke('update:download'),
    /** #285：取消在途下载（状态由主进程推回 idle，op 的返回值界面不读）。 */
    cancel: (): Promise<void> => ipcRenderer.invoke('update:cancel').then(() => undefined),
    install: (): Promise<void> => ipcRenderer.invoke('update:install'),
    /** 切「接收预览版更新」（#155）：写 config.json 的 `update.acceptPreview`，返回是否写入成功。 */
    setAcceptPreview: (v: boolean): Promise<boolean> => ipcRenderer.invoke('update:set-accept-preview', v),
    /** 更新镜像地址（#158）：读 config.json 的 `update.mirrorUrl`，空串 = 没配（只走 GitHub）。 */
    getMirror: (): Promise<string> => ipcRenderer.invoke('update:get-mirror'),
    /** 写更新镜像地址（#158）：空串清空；非法地址 / 写盘失败返回 false。 */
    setMirror: (v: string): Promise<boolean> => ipcRenderer.invoke('update:set-mirror', v),
    /** 预置公共 GitHub 代理开关（#277）：读 config.json 的 `update.usePresetProxies`，缺省 false。 */
    getPresetProxies: (): Promise<boolean> => ipcRenderer.invoke('update:get-preset-proxies'),
    /** 切预置公共代理开关：写入成功返回 true；非法入参 / 写盘失败返回 false。 */
    setPresetProxies: (v: boolean): Promise<boolean> => ipcRenderer.invoke('update:set-preset-proxies', v),
    /** 候选更新源与缓存里的测速结果（只读缓存，不发网络请求）。 */
    getSources: (): Promise<UpdateSourcesReport> => ipcRenderer.invoke('update:get-sources'),
    onState: (cb: (state: UpdateState) => void): (() => void) => {
      const listener = (_e: unknown, state: UpdateState): void => cb(state)
      ipcRenderer.on('update:state', listener)
      return () => ipcRenderer.removeListener('update:state', listener)
    }
  },
  /** 远程通道 / 手机端（飞书、Telegram 等 IM 机器人）。密钥只写不读。 */
  remote: {
    getState: (): Promise<RemoteState> => ipcRenderer.invoke('remote:get-state'),
    /** 开始扫码创建机器人：返回二维码（data URL）；结果经 onScan 推回。Telegram 需带 @BotFather 给的 Token。 */
    scanStart: (
      platform: BotPlatform,
      opts?: { token?: string }
    ): Promise<
      | { ok: true; scanId: string; qr: string; link?: string; userCode?: string; expiresAt: number }
      | { ok: false; error: string }
    > => ipcRenderer.invoke('remote:scan-start', platform, opts),
    scanCancel: (scanId: string): Promise<{ ok: true }> => ipcRenderer.invoke('remote:scan-cancel', scanId),
    setEnabled: (id: string, enabled: boolean): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('remote:set-enabled', id, enabled),
    setReplyMode: (id: string, mode: BotReplyMode): Promise<{ ok: true }> =>
      ipcRenderer.invoke('remote:set-reply-mode', id, mode),
    setScope: (id: string, scope: BotReplyScope): Promise<{ ok: true }> =>
      ipcRenderer.invoke('remote:set-scope', id, scope),
    deleteBot: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('remote:delete-bot', id),
    pairCode: (id: string): Promise<{ code: string; expiresAt: number }> =>
      ipcRenderer.invoke('remote:pair-code', id),
    pairCancel: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('remote:pair-cancel', id),
    removeUser: (id: string, userId: string): Promise<{ ok: true }> =>
      ipcRenderer.invoke('remote:remove-user', id, userId),
    onChanged: (cb: (state: RemoteState) => void): (() => void) => {
      const listener = (_e: unknown, state: RemoteState): void => cb(state)
      ipcRenderer.on('remote:changed', listener)
      return () => ipcRenderer.removeListener('remote:changed', listener)
    },
    onScan: (cb: (ev: BotScanEvent) => void): (() => void) => {
      const listener = (_e: unknown, ev: BotScanEvent): void => cb(ev)
      ipcRenderer.on('remote:scan', listener)
      return () => ipcRenderer.removeListener('remote:scan', listener)
    }
  },
  /** Deva 手机版（「手机」面板里，用户添加后才有，最多一个）。 */
  phone: {
    getState: (): Promise<PhoneState> => ipcRenderer.invoke('phone:get-state'),
    /** 添加 Deva 手机版（默认没有，最多一个；已有就返回现状）。 */
    add: (): Promise<PhoneState> => ipcRenderer.invoke('phone:add'),
    /** 删除 Deva 手机版：已连接的手机全部断开。 */
    remove: (): Promise<PhoneState> => ipcRenderer.invoke('phone:remove'),
    setEnabled: (enabled: boolean): Promise<PhoneState> => ipcRenderer.invoke('phone:set-enabled', enabled),
    /**
     * 改中转地址（空串 = 回到官方中转）。地址非法时**抛错**，`message` 就是给人看的那句话。
     * 改完主进程会重建通道，旧配对链接一并作废。
     */
    setRelay: (relayUrl: string): Promise<PhoneState> => ipcRenderer.invoke('phone:set-relay', relayUrl),
    /** 重连出错的通道（不等自动重试）。 */
    retry: (): Promise<{ ok: true }> => ipcRenderer.invoke('phone:retry'),
    /** 新的配对二维码（一次性票据，2 分钟有效）：via = 扫码后手机走哪条路，对应的通道随之开启。 */
    qr: (via: PhoneVia): Promise<PhoneQrResult> => ipcRenderer.invoke('phone:qr', via),
    /** 网页版的一次性链接（复制链接；10 分钟内有效）。 */
    link: (via: PhoneVia): Promise<PhoneLinkResult> => ipcRenderer.invoke('phone:link', via),
    /** 二维码收起：作废还挂着的配对票据。 */
    qrCancel: (): Promise<{ ok: true }> => ipcRenderer.invoke('phone:qr-cancel'),
    removeDevice: (id: string): Promise<{ ok: true }> => ipcRenderer.invoke('phone:remove-device', id),
    /**
     * 批量移除已连接的手机（保留「Deva 手机版」本身）。
     * `via` 省略 = 全清；传 `'relay'` / `'lan'` 只清走那条路连过的设备（换中转时前端传 `'relay'`）。
     */
    removeDevices: (opts?: { via?: PhoneVia }): Promise<PhoneState> =>
      ipcRenderer.invoke('phone:remove-devices', opts ?? {}),
    onChanged: (cb: (state: PhoneState) => void): (() => void) => {
      const listener = (_e: unknown, state: PhoneState): void => cb(state)
      ipcRenderer.on('phone:changed', listener)
      return () => ipcRenderer.removeListener('phone:changed', listener)
    },
    onPaired: (cb: (ev: PhonePairedEvent) => void): (() => void) => {
      const listener = (_e: unknown, ev: PhonePairedEvent): void => cb(ev)
      ipcRenderer.on('phone:paired', listener)
      return () => ipcRenderer.removeListener('phone:paired', listener)
    }
  }
}

if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('deva', api)
  } catch (error) {
    console.error(error)
  }
} else {
  // @ts-ignore (仅在未启用隔离的回退场景)
  window.deva = api
}

export type DevaApi = typeof api
