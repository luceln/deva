/**
 * 聊天 IPC 协议：主进程、preload 与渲染层共用的请求 / 展示消息 / 流事件类型。
 * 原先三处各抄一份，已出现漂移（如 preload 缺 insert 块），改为只在这里定义。
 * 只放类型，不引用主进程模块（渲染层的 web 编译也要读它）。
 */

import type { AgentDraft, AutotaskDraft } from './drafts'
import type { EffortLevel } from './effort'
import type { BoardAdvanceGate, BoardAdvanceTarget } from './board-protocol'

// ── 被协议引用的小类型（原定义处已改为从这里再导出）──

/**
 * 归一化的终止原因。
 * 'refusal' = 模型拒绝作答、或被服务端内容策略拦截（OpenAI finish_reason 'content_filter' /
 * 智谱 'sensitive' / Anthropic stop_reason 'refusal'）。**必须与 end_turn 区分**：这类回合同样「自然结束且无正文」，
 * 混作 end_turn 会让空回合被一律归咎于「上下文接近上限」，给出完全错误的排查方向。
 * 'step_limit' / 'repeated' = 引擎层的终止原因（与 aborted / error 同属循环层，服务端不会给）：定时任务达到
 * 单次运行的步数上限 / 同一工具同参数同结果连续出现到上限（原地打转），收尾后停下（见 shared/limits.ts）。
 * 'degenerate' 同属引擎层：回复（正文或思考）陷入逐字复读，重试后仍如此，截掉复读段后停下（见 repetition.ts）。
 * **同样必须与 end_turn 区分**：任务没做完，运行记录须记失败而非成功，对话里也要留下说明。
 */
export type StopReason =
  | 'end_turn'
  | 'tool_use'
  | 'max_tokens'
  | 'stop'
  | 'refusal'
  | 'aborted'
  | 'error'
  | 'step_limit'
  | 'repeated'
  | 'degenerate'

export type CompactStatus = 'compacted' | 'none' | 'failed'

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
}

/** 折叠后的一个清单（推给渲染层的形态）。 */
export interface TodoList {
  id: string
  title: string
  items: TodoItem[]
  createdAt: number
  updatedAt: number
}

/** 推给渲染层的状态：胶囊要显示的当前清单（无则 null）。较早的清单不展示，故不下发。 */
export interface TodoState {
  active: TodoList | null
}

/** 一次交接在主对话里的展示信息（见 chat.ts DisplayMessage.handoff）。 */
export interface HandoffInfo {
  /** 任务名。 */
  title: string
  /** 一句话摘要（居中一行上显示）。 */
  summary: string
  /** 全文（点开看）。 */
  content: string
  /** 需要主角色处理（已唤醒它）；false = 只是告知。 */
  needsAction: boolean
}

/** 成员一次任务的结局。 */
export type MemberRunStatus = 'done' | 'failed' | 'stopped'

/**
 * 成员交差的一条「按步骤」记录（W4，AC7）：做了什么、遇到什么、怎么解决。
 * 没波折的活只有 did 一步——缺掉的那两步本身就是「没出事」的信号，不硬写「遇到什么：没有」。
 */
export interface MemberReportStep {
  label: 'did' | 'hit' | 'fix'
  text: string
}

/** 根会话读过改动后的判断（AC8）：能合 / 先不合，依据里必须点出实际改动内容。 */
export interface MemberVerdict {
  conclusion: 'merge' | 'hold'
  /** 判断依据：读到了什么、据此说什么。不是「改了 3 个文件」这种计数。 */
  why: string
  /** 读过的每个文件各一句「改了什么、为什么」。 */
  files: { path: string; note: string }[]
  /** 一条风险（可缺省）。 */
  risk?: string
}

/**
 * 成员交差的结构化回传（W4）。编码在主对话那条轮起点消息的正文里（见 chat-members.ts buildReportBlock），
 * 由 toDisplayMessages 解析出来挂到 DisplayMessage.report 上；界面据此渲染回传卡（features/chat/MemberReportCard.tsx）。
 *
 * 为什么不放边车：这段数据在交差那一刻就定了，且要跟着消息一起被压缩/重排——编码进正文天然跟着走。
 * 判断（verdict）与用户拍板（decision）是**之后**才产生的，它们才落边车，按 id 索引。
 */
export interface MemberReport {
  /** 交差 id：判断与拍板边车的键（编码在正文里，压缩重排不影响）。 */
  id: string
  /** 成员名。 */
  member: string
  /** 任务标题。 */
  title: string
  /** 一行摘要（要拍板时显示在卡头下面；纯汇报不用）。 */
  summary: string
  steps: MemberReportStep[]
  /** 要拍板（有判断块与按钮）；false = 纯汇报，一张淡卡。 */
  needsVerdict: boolean
  /** 改动涉及的文件（相对仓库根）；空 = 没有改动可取。 */
  files: string[]
  /**
   * 判据结果（团队交差结构 = 摘要 + 判据结果 + 链接）：成员交差正文里以「验证 / 判据 / 测试」开头的行，
   * 每条压成一行（截断到 200 字）。空数组 = 这次交差没写验证怎么做的；老消息同样给空数组，不是缺字段。
   */
  checks: string[]
  /**
   * 出处链接：成员交差正文里的 http(s) 地址，按出现顺序去重、最多 5 条。
   * 空数组 = 这次交差没带链接。
   */
  links: string[]
  /** 改动没取到 / 被截断了，判断只在有限信息上做出（卡片上如实说明）。 */
  diffNote?: string
  /** 根会话的判断（边车；没提交时缺省 → 卡片显示「等它看过改动后给判断」）。 */
  verdict?: MemberVerdict
  /** 用户拍板的决定（边车；缺省 = 还没拍）。 */
  decision?: { kind: 'merge' | 'hold'; at: number }
}

/**
 * 要主智能体汇总的一组派发（同一主轮派出、wake 不是 never）的进度：主对话里显示「前端已完成」「2 位成员已完成」
 * 的居中提示（带已完成成员的头像），全部交差时整组消失、主智能体开始汇总。items 里已交差的在前（按交差先后），
 * 还在做的（running）在后；sid 是成员会话 id（渲染层据此画头像）。
 *
 * task / since 是 #224 加的必有字段（不加 `?`：消费方按必有读）：task = 这一项的任务标题（没有则 ''）；
 * since = 还在做的那项的开始时间（已用时起点，没有则 null），已交差的不在跑、恒 null。
 */
export type MemberProgressGroup = {
  items: {
    sid: string
    name: string
    status: MemberRunStatus | 'running'
    task: string
    since: number | null
  }[]
}

/** 成员会话里主智能体派来的任务（见 members.ts MEMBER_TASK_MARKER）：工作记录里画成「X 派来的任务」。 */
export interface MemberTask {
  owner: string
  title: string
  quote: string
  note: string
}

// ── 请求 ──

export type AdapterKind = 'anthropic' | 'openai' | 'responses'

export interface ChatModelConfig {
  adapter: AdapterKind
  providerId: string
  baseURL: string
  model: string
}

export interface ChatSendRequest {
  sessionId: string
  text: string
  model: ChatModelConfig
  workspaceRoot: string | null
  /** 用户经原生选择框挑选的附件绝对路径（正文由主进程读取，base64 不经渲染层）。 */
  attachments?: string[]
  /**
   * 对话优先外壳：本对话绑定的 persona id（首发落库时绑定，一对话一身份）。
   * 缺省 = 不绑定（旧对话），本轮按默认角色执行。
   */
  personaId?: string
  /**
   * 本对话的聚焦工作区绝对路径；null/缺省 = 全机通用助手（无聚焦）。
   * 「挂载目录」是纯粹的对话属性：决定聚焦工作区、终端 cwd、权限作用域键，与「对话存哪里/列不列」无关
   * （对话已无分桶概念）。
   */
  focusRoot?: string | null
  /**
   * 本对话的模型引用 `"providerId:modelId"`；缺省 = 不改（沿用会话已存值）；空串 = 显式回落全局默认。
   * **快照固定 / 只改当前对话**：新建对话由渲染层带上角色偏好快照；聊天中切换模型即随本字段更新（仅本
   * 对话）。runTurn 经 resolveModelRef(session.model, model) 解析，删除的模型自动回落 model（全局默认）。
   */
  modelRef?: string
  /** 本对话生效的思考等级：发送时恒带上并落库（同 modelRef，防别处切换串到本对话）；缺省 = 不改。 */
  effort?: EffortLevel
}

/**
 * 回合进行中插入一条消息（见 chat:insert）：当前步骤结束、下一次请求模型之前交给模型；来不及（模型已在写
 * 最后的回复）就在本轮结束后作为普通消息发出。model 只在后一种情况下用作回落（同 chat:send）。
 */
export interface ChatInsertRequest {
  sessionId: string
  text: string
  model: ChatModelConfig
  /** 随这条消息带的附件；只有附件、没有文字也能插入。 */
  attachments?: InsertAttachment[]
  /**
   * 立即插入：不等当前步骤结束，直接中断本轮（停掉正在进行的思考 / 生成 / 工具执行，与按停止键同一条链路），
   * 把本条消息作为下一轮立刻发出。缺省走上面的常规插入。
   */
  immediate?: boolean
}

/**
 * 随插入消息带的附件。path 须是主进程已授权的路径（用户亲手选中 / 粘贴 / 拖入的，见 attachments.ts），送达时才读内容；
 * 名称、类型、大小只用于显示，以及撤回 / 退回时放回输入框。
 */
export interface InsertAttachment {
  path: string
  name: string
  kind: AttachmentChip['kind']
  size?: number
  /**
   * #286：手机端上传件的上传编号（`remote/web/files.ts` 的 uploads 表键）。只有经手机上传的附件带它；
   * 撤回排队消息时原样随 `TakenInserts.attachments` 还回手机，手机据此把附件放回输入框、再次发送时仍用同一个 uid。
   */
  uid?: string
}

/** 一条待送达的插入消息（输入框上方的胶囊）：原文与附件名。 */
export interface PendingInsertInfo {
  text: string
  attachments: string[]
}

/** 撤回 / 退回的插入消息：几条合并后的原文，连同它们的附件。 */
export interface TakenInserts {
  text: string
  attachments: InsertAttachment[]
}

/**
 * idle = 该对话此刻没有回合在跑（刚结束）：调用方改走普通发送；
 * busy = 正在跑的回合不接受插入（定时任务、压缩、回滚）；empty = 正文为空。
 */
export type ChatInsertResult = { ok: true } | { ok: false; reason: 'idle' | 'busy' | 'empty' }

/** 手动 /compact 请求：无用户文本、无后续模型轮，只压缩历史并回发结果事件。 */
export interface ChatCompactRequest {
  sessionId: string
  model: ChatModelConfig
  workspaceRoot: string | null
}

/**
 * 执行回滚（见 chat:rewind-apply）。mode：both=代码与对话 / conversation=仅对话 / code=仅代码。
 * force = 用户勾选「仍然覆盖」的冲突文件路径——主进程只认重算出的计划里确为冲突的那些。
 */
export interface ChatRewindApplyRequest {
  sessionId: string
  turn: number
  mode: 'both' | 'conversation' | 'code'
  force?: string[]
}

/* ── 检查点回滚（#121 起九件套类型从 preload 与 services/checkpoints.ts 搬来，单一定义；两处转导出） ── */

/** 回滚列表里每轮自身的改动量。 */
export interface RewindTurnStat {
  turn: number
  fileCount: number
  added: number
  removed: number
  /** 含近似 / 二进制 / 过大等无法精确计数的文件。 */
  approx: boolean
  hasExec: boolean
}

/** 回滚对单个文件的动作：写回 / 删除（目标是不存在）/ 重建（现已不存在）/ 无需改动。 */
export type RewindAction = 'restore' | 'delete' | 'create' | 'none'
/** ok=可回滚；conflict=回滚点之后被外部改过；link=链接文件跳过。 */
export type RewindStatus = 'ok' | 'conflict' | 'link' | 'blob_missing' | 'too_large'

/** 回滚预览里的一个文件（只有摘要，不含内容）。 */
export interface RewindFile {
  path: string
  rel: string
  action: RewindAction
  status: RewindStatus
  added?: number
  removed?: number
  approx?: boolean
  binary?: boolean
}

export interface RewindPreview {
  files: RewindFile[]
  /** 目标轮起跑过的命令：其影响无法撤销，面板只提示条数不逐条列出。 */
  commands: string[]
}

/** 回滚模式：both=代码与对话 / conversation=仅对话 / code=仅代码。 */
export type RewindMode = 'both' | 'conversation' | 'code'

export type RewindApplyRequest = ChatRewindApplyRequest

export type RewindApplyResult =
  | {
      ok: true
      messages: DisplayMessage[]
      restored: string[]
      skipped: { rel: string; reason: RewindStatus | 'error' }[]
    }
  | { ok: false; error: 'no-session' | 'busy' | 'bad-turn' }

export type RewindUndoResult =
  | { ok: true; messages: DisplayMessage[]; restored: string[]; skipped: string[] }
  | { ok: false; error: 'no-undo' | 'busy' }

/** 立即建档一条空对话（对话优先外壳：绑定信息随之落库，首发前即持久化）。见 chat:create-session。 */
export interface ChatCreateSessionRequest {
  sessionId: string
  workspaceRoot: string | null
  personaId?: string
  focusRoot?: string | null
  modelRef?: string
  /**
   * 新建时是否带上另一个对话的讨论结论作为首条消息（W3）。
   *
   * **必填**：按 `shared/AGENTS.md` 的约定，协议字段宁可必有 + 显式给默认值，也不加可选——
   * 可选字段等于放宽契约，消费方会假设它必有。缺省语义由 `{ kind: 'none' }` 表达。
   */
  seed: ChatSeed
  /**
   * 这条新建的会话是「团队群」（#154）吗。缺省 = 普通会话。
   *
   * 有 `group` 就不建 worktree、不选目录：它只引用 `baseRepo` 作分支起点，方向是「先建群、再把团队拉进来」。
   * 与 `ChatSetGroupRequest.group` 同义（一个是新建时带，一个是之后「转为团队群」）。
   */
  group?: boolean
  /** 群会话的分支起点仓库根（绝对路径）：`group === true` 时用。见 StoredSession.baseRepo。 */
  baseRepo?: string
  /**
   * `seed.kind === 'dispatch'` 时，预览时拿到的 `revision`（并发防护）。
   *
   * 主进程比对：与此刻历史的 revision 不一致 → 拒绝新建。理由：用户在卡上勾选期间
   * 根会话可能又跑了一轮，`turnIndex` 已偏移，按旧 id 排除会**静默排除错条目**
   * （用户取消的是第 3 条，实际删掉的是挪位后的另一条）。宁可让他重开卡。
   *
   * `kind === 'none'` 时传 0（不校验）。
   */
  revision: number
}

/**
 * 新建会话时的「带结论开局」方式。
 *
 * - `none`：空会话（默认，行为与 W3 之前完全一致）；
 * - `dispatch`：把 `sourceSessionId` 里的讨论结论作为首条 user 消息写进新会话，
 *   并跳过用户在卡上取消掉的条目（`excludeIds`）。
 */
export type ChatSeed =
  | { kind: 'none' }
  | {
      kind: 'dispatch'
      /** 结论的来源会话。 */
      sourceSessionId: string
      /** 用户取消掉的条目 id（`<turnIndex>:<blockIndex>`）。 */
      excludeIds: string[]
    }

/** 一条可取消的结论条目（见 `chat:seed-preview`）。 */
export interface ChatSeedItem {
  /**
   * `<turnIndex>:<blockIndex>`，**与文本内容无关**。
   *
   * 不用文本哈希：用户取消几条后重开卡时，同一句话可能在历史里出现两次（模型复述用户请求
   * 就会这样），哈希会把两条映成同一个 id，取消一条等于取消两条。
   */
  id: string
  /** 已按上限（200 字）截断后的文本。 */
  text: string
  /** 截断前的完整长度，界面据此显示省略号。 */
  fullLength: number
}

/** 预览请求：只读，不改任何状态。 */
export interface ChatSeedPreviewRequest {
  sourceSessionId: string
}

export interface ChatSeedPreviewResult {
  items: ChatSeedItem[]
  /** 被上限（12 条）截掉的条数；`>0` 时界面**必须**显式说明「还有 N 条未列出」。 */
  droppedCount: number
  /**
   * 会话当前的 revision（历史指纹，**不是 `updatedAt`**——同一毫秒跑两轮会撞）。
   * 提交时比对：不一致说明用户勾选期间根会话又跑了一轮，`turnIndex` 已偏移，
   * 必须拒绝并让界面重开卡，不能按错位 id 静默排除。
   */
  revision: number
}


/** 对话输入框切换本对话模型（立即落库，不等下一次发送）。见 chat:set-model。 */
export interface ChatSetModelRequest {
  sessionId: string
  modelRef: string
}

/** 对话输入框切换本对话思考等级（立即落库，不等下一次发送）。见 chat:set-effort。 */
export interface ChatSetEffortRequest {
  sessionId: string
  effort: EffortLevel
}

/**
 * 本对话的上下文占用（见 chat:context-usage），供输入框模型面板显示。
 * used：发给模型的提示 token——回合进行中取最近一步的真实读数，回合结束后取最后一次请求的读数；
 * 没有读数（刚压缩完、删过轮、旧对话）时为字符估算，estimated=true；对话还没有任何消息时为 null。
 * window：该模型生效的上下文窗口。trigger：自动压缩线；关闭了自动压缩为 null。
 */
export interface ContextUsage {
  used: number | null
  estimated: boolean
  window: number
  trigger: number | null
  /** 各部分占用（token，字符估算；有真实读数时按比例对齐到 used）。还没发过请求、不知道系统提示词与工具多大时缺省。 */
  breakdown?: ContextBreakdown
}

/** 上下文占用分项（见 main/services/context-breakdown.ts）。 */
export interface ContextBreakdown {
  /** 系统提示词（含角色设定、记忆规则、项目说明）。 */
  system: number
  /** 内置工具的定义（名称、说明、参数结构）。 */
  tools: number
  /** MCP 工具的定义。 */
  mcpTools: number
  /** 随消息下发的技能 / 记忆 / 工具用法 / 成员清单。 */
  listings: number
  /** 子智能体：派发调用与它们交回的结果。 */
  subagents: number
  /** 其余对话消息（含普通工具调用与结果、压缩摘要）。 */
  messages: number
}

/** 挂载 / 卸载本对话的聚焦工作区（立即落库，不等下一次发送）。见 chat:set-focus。 */
export interface ChatSetFocusRequest {
  sessionId: string
  focusRoot: string | null
}

/** 重命名对话（立即落库）；title 为空即恢复自动标题。见 chat:rename-session。 */
export interface ChatRenameSessionRequest {
  sessionId: string
  title: string
}

/** 归档 / 取消归档对话（立即落库）。见 chat:set-archived。 */
export interface ChatSetArchivedRequest {
  sessionId: string
  archived: boolean
}

/**
 * 设为团队群 / 取消（#154，见 chat:set-group）。**新模型**（2026-12-27 拍板）：`group=true` 不是给这条
 * 会话自己打标记，而是**新建一条群会话**（群管理）并把这条会话整体挂成它的第一个团队（历史、原有成员班子、
 * 原目录保留，另开 `team/<slug>` 工作副本）。
 */
export interface ChatSetGroupRequest {
  sessionId: string
  /** true = 转为团队群；false = 取消群标记（回到普通会话；已建的团队 worktree 保留）。 */
  group: boolean
  /** 分支起点仓库根（绝对路径）。`group === true` 时必填：团队 worktree 从它的 `dev` HEAD 切。 */
  baseRepo?: string
}

/**
 * 转为团队群的结果（`chat:set-group`）。
 *
 * 成功回**新群会话的 id**（`groupId`，`group=false` 取消时是原会话 id）——界面据此切到新群会话；
 * 失败回一句原因（校验在改任何字段之前做完，不留半成品）。
 */
export type ChatSetGroupResult =
  | { ok: true; /** 新群会话的 id（`group=false` 取消时是原会话 id）。 */ groupId: string }
  | { ok: false; message: string }

/** 把一个已有会话拉进群当「团队」（#154，见 chat:add-team）：入群 + 自动建 worktree。 */
export interface ChatAddTeamRequest {
  /** 群会话（群管理）的 id。 */
  sessionId: string
  /** 要拉进群的会话 id；省略则新建一个团队会话（配 `name` / `duty`）。 */
  memberSessionId?: string
  /** 新团队的名称（最多 16 个字，同一群内唯一）。`memberSessionId` 给出时按该会话自己取。 */
  name?: string
  /** 一句话职责。 */
  duty?: string
}

/**
 * 加入团队的结果（`chat:add-team`）。**失败已回滚、可重试**；重复点幂等。
 *
 * 刻意做成带 `ok` 的判别联合：界面要能分清「加进去了 / 本来就在（`already`）/ 为什么没加成」，
 * 不能把任何失败报成成功。
 */
export type ChatAddTeamResult =
  | {
      ok: true
      /** 群名单里的那一条（`team: true`）。 */
      memberId: string
      name: string
      /** 团队分支（`team/<slug>`）。 */
      branch: string
      /** 团队工作副本目录（= 团队会话的 focusRoot）。 */
      path: string
      /** 真 = 这个团队本来就在群里（重复点），这次什么都没建。 */
      already?: boolean
    }
  | { ok: false; message: string }

/**
 * 群分发判定的一句落点（`chat:group-dispatch`）。
 *
 * 五选一的判定由群管理（主智能体）做，**「该不该建卡、还是追加」由主进程定**：
 * 判准（用户 2026-12-24 拍板）——会动代码 / 产出交付物就必须有看板记录（建草稿卡），
 * 纯聊天问答不建；同一句话重发判重命中 → 按「追加」处理、不新建卡。
 */
/**
 * 群分发的五个去向（方案「主流程」第 2 条）。**唯一一份**：类型由这个常量派生，
 * 主进程的 `tools.ts` 校验 `route` 入参、`team-worktree.ts` 的 `GroupRoute` 都引用它。
 */
export const CHAT_GROUP_ROUTES = ['chat', 'discuss', 'new-task', 'append', 'ask'] as const
export type ChatGroupRoute = (typeof CHAT_GROUP_ROUTES)[number]

export interface ChatGroupDispatchResult {
  route: ChatGroupRoute
  /** 新建或判重命中的那张卡；纯聊天 / 讨论 / 判不准 / 空群时为 null。 */
  card: { id: string; seq: number; draft: boolean; duplicated: boolean } | null
  /** 给模型 / 界面的一句话说明（空串 = 无话可说）。 */
  note: string
}

/**
 * 停掉某个成员 / 团队（`chat:stop-member`，#154 群聊 P0-5：群里直接停掉某个团队）的结果。
 *
 * **停止 ≠ 移除**：团队还在群里（`removed` 不动），只是中止它在跑的这一轮、并把它的后台子任务一并停掉。
 * `tasks` 是停完后的**回读值**（读 `backgroundSubagents` 的实际状态），不是拿「总数 - 停掉数」算出来的假设值。
 * 找不到这个成员时回 `{ ok: false, turnAborted: false, tasks: { total: 0, stopped: 0, remaining: 0 } }`。
 */
export interface ChatStopMemberResult {
  /** 找到了这个成员并执行了停止。 */
  ok: boolean
  /** 该成员的会话当时有在跑的回合、且被中止了（没有回合 → false）。 */
  turnAborted: boolean
  /** 该成员会话的后台子任务（`backgroundSubagents`）状态。 */
  tasks: {
    /** 停止前登记在跑的数量。 */
    total: number
    /** 本次成功叫停的数量。 */
    stopped: number
    /** 回读：停完后仍未叫停（还在跑）的数量，正常为 0。 */
    remaining: number
  }
}

/**
 * 改群里的一个团队名（`chat:rename-team`，#154 群头部团队胶囊上的铅笔）。
 *
 * **只改台账上的名字与团队会话标题，不改 `team/<slug>` 分支名**（分支已建出、可能已有提交在上面）。
 * 校验与 `chat:add-team` 同一套：不超过 16 个字、不含空白与 `@`、群里不重名（大小写不敏感）。
 */
export interface ChatRenameTeamRequest {
  /** 群会话（群管理）的 id。 */
  sessionId: string
  /** 要改名的那个团队会话 id。 */
  memberSessionId: string
  /** 新名字（最多 16 个字，不含空格与 @）。 */
  name: string
}

/** 改团队名的结果：成功回最终团队名。 */
export type ChatRenameTeamResult = { ok: true; name: string } | { ok: false; message: string }

/**
 * 换群管理角色（`chat:set-group-persona`，#154 P1-1 群设置）：只改群会话自己的 `personaId`。
 * 角色必须存在。不动成员、不动历史。
 */
export interface ChatSetGroupPersonaRequest {
  sessionId: string
  personaId: string
}

/** 换群管理角色的结果：成功回落盘的角色 id。 */
export type ChatSetGroupPersonaResult = { ok: true; personaId: string } | { ok: false; message: string }

/**
 * 改「团队数上限」（`chat:set-group-team-limit`，#223 群设置里的数字项）：群会话自己的 `teamLimit`，
 * 取值 1..`MAX_MEMBERS` 的整数（`MAX_MEMBERS` 在 `main/services/members.ts`，= 10）。
 */
export interface ChatSetGroupTeamLimitRequest {
  sessionId: string
  teamLimit: number
}

/** 改团队数上限的结果。 */
export type ChatSetGroupTeamLimitResult = { ok: true } | { ok: false; message: string }

// ── 模型可用性 / 批量替换（见 services/model-availability.ts、model-swap.ts）──

/**
 * 一个模型引用失效的原因，六类分开是为了让界面能给出**各自不同的出路**：
 * - malformed：引用本身不合 `providerId:modelId` 格式（旧数据 / 手改配置）→ 重新选一个；
 * - missing：配置里**找不到**该服务商，或该服务商下找不到该模型（含模型被删）→ 去设置里加回来，或换一个；
 * - disabled：**服务商**被停用（`enabled === false`）→ 去「设置 › 模型」把服务商重新启用；
 * - model-disabled：服务商正常，但**这个模型**被停用 → 去「设置 › 模型」把这个模型重新启用；
 * - nokey：服务商与模型都在、也都启用，只是没配 API 密钥——**应引导去填密钥，不该逼用户换模型**；
 * - keyunreadable：密文在、但解不开（换 OS 账户 / 换机器 / 本机没有可用加密）——**处置与 nokey 不同**：
 *   不是「还没填」，是「填过但现在读不出来」，要重填或装 libsecret。
 *
 * ⚠️ `disabled` 专指**服务商**，模型被停用一律是 `model-disabled`。两者字面都是「停用」，但用户要点的
 * 开关在设置里不同的位置，混用会让界面又变成一句「模型不可用」。
 */
export type AvailabilityKind =
  | 'malformed'
  | 'missing'
  | 'disabled'
  | 'model-disabled'
  | 'nokey'
  | 'keyunreadable'

/**
 * 一个模型引用能不能用的判定结果（主进程 model-availability.ts 唯一产出，渲染层只消费，不复算）。
 * ok 为真时 kind 缺省；为假时 kind 必有。detail 只写技术定位（provider / model id），给排查与日志用，
 * 面向用户的文案由渲染层按 kind 出（要跟界面语言走）。
 */
export interface AvailabilityResult {
  ok: boolean
  kind?: AvailabilityKind
  detail?: string
}

/**
 * 一个「模型引用已失效」的会话。name 由主进程填好（成员名，主对话则是对话标题），渲染层不再按 id 查一遍——
 * 免得出现两套取名字规则。ref 是它当前存的引用原文（给替换流程做精确匹配用）。
 */
export interface BrokenRef {
  sessionId: string
  name: string
  ref: string
  kind: AvailabilityKind
}

/**
 * 一个「密钥用不了」的服务商（不管有没有会话引用它）。
 *
 * 为什么要单列：批量替换的候选是「所有可用模型」，而排除依据不能只从 scan 结果反推——scan 只包含
 * **有会话引用的**失效项，于是「缺密钥但没有会话在用」的服务商会漏掉，用户换过去还是不能用。
 */
export interface BlockedProviderRef {
  id: string
  kind: 'nokey' | 'keyunreadable'
}

/**
 * 一次批量替换的结果：
 * - `changed` = 真被改成目标模型**且已写进磁盘**的会话；
 * - `skipped` = 引用与 fromRef 不同而原样保留的（用户单独给它们指定过别的模型，属于正常保留，界面上可展开看是哪些）；
 * - `failed` = 引用匹配、内存已改但**写盘失败**的会话（已回滚内存）。必须单独一栏：混进 `changed` 就是
 *   「界面说换好了、重启后全部变回」；混进 `skipped` 则会被解释成「它用的是别的模型」，也不是事实。
 */
export interface ModelSwapResult {
  changed: BrokenRef[]
  skipped: BrokenRef[]
  failed: BrokenRef[]
  /**
   * 主 JSON 已落盘、但派生索引没写成功的会话（P2-⑦）。
   *
   * 它们**不是失败**：磁盘上已经是新模型，`ensureIndex()` 下次读会扫目录重建索引。单列出来是为了让界面
   * 不要把这些算进 failed（那会提示「这些没换成」，而其实换了），也便于在结果里说明「列表刷新一次即可」。
   * 缺省 = 没有这种情况（旧调用方/旧持久化数据不受影响）。
   */
  indexStale?: BrokenRef[]
  /**
   * 复核发现状态已变、因此**放弃本次提交**的会话（P2-⑥）：用户在批量替换的异步间隙里改了这个会话的模型，
   * 或把成员移除了。这里刻意不覆盖用户的新选择——`ref` 报的是**当前真实引用**，不是快照值。
   *
   * 它既不是 `failed`（没写失败，也没回滚）也不是 `skipped`（`skipped` 的语义是「本来就引用了别的模型」）。
   * 缺省 = 没有这种情况。
   */
  superseded?: BrokenRef[]
  /**
   * 会话文件已做成新模型，但**关联绑定没落盘**（P2-10）：任务记录（`tasks.json`）或成员名单（父会话文件）
   * 的一次保存失败。
   *
   * 为什么不能并进 `failed`：主文件里模型确实已经是新值，回滚反而制造不一致。
   * 为什么不能并进 `changed`：绑定没存下去，重启后派任务会按旧绑定把它改回主对话的模型，用户会看到
   * 「换成功了又变回去」。所以单列，界面按「已换，但绑定没存下来，下次派任务前可能回退」来讲。
   * 缺省 = 没有这种情况。
   */
  unbound?: BrokenRef[]
}

/** 扫本对话里模型引用已失效的会话（主对话 + 未移除成员）。只读。见 chat:model-swap-scan。 */
export interface ChatModelSwapScanRequest {
  mainId: string
}

/**
 * 把本对话里所有引用 fromRef 的会话改成 toRef。引用不同的原样跳过；目标不可用则整批拒绝、一个都不改。
 * 见 chat:model-swap-apply。
 */
export interface ChatModelSwapApplyRequest {
  mainId: string
  fromRef: string
  toRef: string
}

/**
 * 「允许 AI 按任务自主切换本对话成员模型」的授权开关（#44）。
 *
 * 语义（用户已拍板，界面与主进程都要照此讲）：
 *  - 只管**成员**模型；不连带主对话、全局默认、角色偏好；
 *  - 开启**不立即**批量换模，只表示「以后可以」；
 *  - 关闭只阻止新的自主切换，**不回滚**已经换过的；
 *  - 手动选过模型**不**隐式锁定本开关，它始终是一个看得见的独立开关；
 *  - 默认关闭。
 *
 * 存在会话属性上（`StoredSession.memberModelAutonomy`），不是全局配置：一个对话一个授权。
 */
export interface ChatMemberModelAutonomySetRequest {
  mainId: string
  enabled: boolean
}

/**
 * 「成员交差回流主智能体」开关（#201）的会话级写入请求。
 *
 * 语义（用户已拍板，决策 eec4588b）：
 *  - 只管「交差」这一档（成员任务完成时回不回流主智能体），不管讨论期的「发言档」；
 *  - `enabled = true / false`：写这一格的会话设置——它是**真正生效的那一层**，可覆盖全局默认；
 *  - `enabled = null`：恢复跟随全局默认（删掉会话设置）；
 *  - 群聊会话（`group === true`，见 #154）在交差档恒回流、这里关不掉。
 *
 * 存在会话属性上（`StoredSession.memberWakeReport`）；全局默认在 `config.json` 的
 * `memberWakeReport.default`（「新建会话默认是否回流」，出厂 true）。见 chat:member-wake-report-set。
 */
export interface ChatMemberWakeReportSetRequest {
  mainId: string
  enabled: boolean | null
}

/** 写「新建会话默认是否回流」（全局默认，出厂 true）的请求。见 chat:member-wake-report-default-set。 */
export interface ChatMemberWakeReportDefaultSetRequest {
  enabled: boolean
}

/**
 * 切换单个成员模型的结果（服务层唯一判定，见 chat-members.ts switchMemberModel）。
 *
 * 刻意做成带 `status` 的判别联合而不是布尔：用户与模型都要能分清
 * 「真的换了 / 本来就是它（无需更改）/ 被拒 / 没换成 / 换了但绑定没落盘」，
 * 不能把任何一种失败报成成功。
 */
export type MemberModelSwitchStatus =
  /** 已成功换成目标模型（成员会话已落盘）。 */
  | 'ok'
  /** 已经是这个模型，什么都没改。 */
  | 'unchanged'
  /** 本对话没有授权 AI 自主切换成员模型（开关关闭）。 */
  | 'denied'
  /** 没换成（原因见 `reason`）。 */
  | 'failed'
  /**
   * 模型已换、成员会话已落盘，但「用户定过模型」（modelSet）标记没存下去：
   * 重启后派任务可能被主对话模型覆盖。不是完整成功，也不能当失败回滚（磁盘已是新模型）。
   */
  | 'unbound'

export interface MemberModelSwitchResult {
  status: MemberModelSwitchStatus
  /** 成员名（回给模型 / 界面）。 */
  member: string
  /** 切换前的引用（ok / unbound 时给出）。 */
  fromRef?: string
  /** 切换后的引用（ok / unbound 时给出）。 */
  toRef?: string
  /** `failed` 的细分原因；其余状态缺省。 */
  reason?: 'not-found' | 'session-missing' | 'target-unavailable' | 'bad-ref' | 'write-failed'
  /** 技术定位（给日志 / 排查用），面向用户的文案由调用方按 status/reason 出。 */
  detail?: string
  /**
   * #57 结构化操作摘要：每次切换给一个稳定 `operationId`，便于与看板留痕（审计评论）对账。
   * `ok` / `unbound` / `unchanged` 时给出。
   */
  operationId?: string
  /**
   * #57 看板留痕结果。**只有在调用方显式给了目标卡快照时才写板**（`applied: true`）；
   * 没给目标 → `{ cardId: '', applied: false, reason: 'no-target' }`，不落到任何默认卡，
   * 也不按标题匹配（避免「默认落到某张流程卡」这种误挂）。
   */
  boardTrace?: {
    cardId: string
    applied: boolean
    reason?: 'no-target' | 'invalid-target' | 'stale' | 'write-failed'
  }
}

/**
 * 手机等别的设备对对话做的改动，主进程转给渲染层同步（chat:remote-change）：
 * read = 已在别处看过（清掉未读红点）；deleted / archived = 已删除 / 归档（正开着就离开）；
 * model = 模型已改（撤掉本地记的模型，以对话里存的为准）。
 */
export interface ChatRemoteChange {
  sessionId: string
  kind: 'read' | 'deleted' | 'archived' | 'model'
}

/**
 * chat:resolve-autotask 的返回：create 成功带已建任务 id；dismiss 成功；失败带稳定错误码（渲染层本地化）。
 * 错误码含 createTask 的全部码 + 编排层的 no-session / no-input。
 */
export type ResolveAutotaskResult =
  | { ok: true; status: 'created'; taskId: string }
  | { ok: true; status: 'dismissed' }
  | {
      ok: false
      error:
        | 'invalid-input'
        | 'invalid-tz'
        | 'invalid-cron'
        | 'invalid-once'
        | 'expired'
        | 'no-session'
        | 'no-input'
    }

// ── 展示消息（主进程从对话记录重建，渲染层据此画气泡）──

/** 用户消息上的附件贴片（名称 + 类型；文件夹另带绝对路径，供悬停显示）。 */
export interface AttachmentChip {
  name: string
  /** file = 只把位置交给模型的文件（见 attachments.ts ATTACH_PATH_PREFIX），带 path。 */
  kind: 'image' | 'document' | 'text' | 'folder' | 'file'
  path?: string
  /** 文件大小（字节；文件夹没有）：附件卡片上显示「PDF · 1.2 MB」。 */
  size?: number
  /**
   * 图片在对话记录里的位置「消息下标:内容块下标:指纹」（见 imageRef）：界面据此取缩略图与原图
   * （chat:attachment-image），不随展示消息回传 base64。
   */
  ref?: string
}

/**
 * 「这条候选打算取代哪条决策」的**快照**（提议时刻的结论 + 理由 + 当时的状态）。
 *
 * 为什么存快照、不存一个 `replaces: string`（只留 id）：
 * 协议的既定口径是「种子存提议时刻的快照，不是活数据」（见 `ReqProposalSeed` 的注释）。
 * 只存 id 的话，界面要显示「将取代『X』」就得实时回查看板——旧决策事后被改结论、被删、
 * 或卡被结项归档，历史卡就会显示空白或显示成别的内容，用户会以为自己上次批的是另一件事。
 *
 * **为什么 `status` 是必填、不是可选**：卡上那句预告不能是睁眼瞎话——目标「待确认」时写
 * 「将取代一条已确认决策」就是假话（还没有人确认过它）。界面必须按这个值分支措辞。
 * 可选字段的坑见 `shared/AGENTS.md`：消费方会按必有写死，缺了就当默认值用。这里宁可让
 * 构造点显式给值（构建点只有 `seedForDecision` 一处），拿不到就整个 `replaces` 键不出现。
 *
 * 这个 `status` 是**发起那一刻**的值，之后目标被确认 / 被驳回都不改这张历史卡；
 * 想判断「现在还能不能取代」去看实时数据，别信这张卡上的旧值。
 */
export interface ReqDecisionReplaces {
  /** 被取代那条决策的 id（仅作标识，不当活引用用）。 */
  id: string
  /** 发起那一刻那条决策的状态——只有这两档可以成为取代目标（见 `addDecision` 的 `invalid-target`）。 */
  status: 'proposed' | 'confirmed'
  /** 提议时刻那条决策的结论原文。 */
  conclusion: string
  /** 提议时刻那条决策的理由原文（必填理由的后端口径，可能是空串）。 */
  reason: string
}

/**
 * 知识条目来源的种类（`knowledge.ts` 的 `KnowledgeSource.kind` 与提议卡种子共用同一套取值）。
 *  - `closeout-stable`：结项卡 `closeout.stable1/stable2`（看板卡，带 `cardId` / `seq`）；
 *  - `notes-implemented`：`notes/implemented/*.md` 的小节（带 `pointer: path:line`）；
 *  - `memory`：长期记忆条目（带 `memoryId`，只读引用）；
 *  - `network`：网络调研（带 `pointer: URL`）；
 *  - `manual`：手写 / 会话沉淀（可无指针）。
 */
export type KnowledgeSourceKind = 'closeout-stable' | 'notes-implemented' | 'memory' | 'network' | 'manual'

/**
 * 知识条目来源的**引用指针**（提议卡种子与 `items.json` 条目共用）。
 * 各字段都可选：不同来源填不同的那几项，不写 `undefined` 键。
 */
export interface KnowledgeSourceRef {
  kind: KnowledgeSourceKind
  /** 看板卡 id（`closeout-stable` 时）。 */
  cardId?: string
  /** 看板卡号（`closeout-stable` 时，卡面 `#N`）。 */
  seq?: number
  /** 指针：`path:line` 或 URL；`manual` 时可为空串 / 缺省。 */
  pointer?: string | null
  /** 记忆条目 id（`memory` 时，只读引用，不写记忆）。 */
  memoryId?: string
}

/**
 * 回合终态提示码（弱化提示气泡）。**唯一来源**：`DisplayBlock`（主进程展示投影）、`StoredNotice`（会话边车）、
 * 渲染层 store 的 `ChatBlock`、`WebNoticeCode`（手机端 `notice` 块）都引用这一份，不各自手写。
 * - truncated=达输出上限被截断 / empty=通篇无回复 / refused=模型拒绝或内容策略拦截 / restored=仅回滚了代码 /
 * - aborted=用户中止本轮 / step_limit=达到单次运行步数上限 / repeated=相同工具调用无进展 / degenerate=输出重复。
 */
export const NOTICE_CODES = [
  'truncated',
  'empty',
  'refused',
  'restored',
  'aborted',
  'step_limit',
  'repeated',
  'degenerate'
] as const

/** 回合终态提示码（`NOTICE_CODES` 的成员类型）。 */
export type NoticeCode = (typeof NOTICE_CODES)[number]

/** 重建历史用的展示消息（主进程从 provider Message[] 归约，去掉 base64 负载）。 */
export type DisplayBlock =
  | { kind: 'text'; text: string }
  /** status=running 仅见于仍在后台运行的子智能体 Task 卡（见 backgroundSubagents）。 */
  | { kind: 'tool'; id: string; name: string; args: unknown; status: 'ok' | 'error' | 'running'; summary?: string }
  /**
   * 弱化提示气泡：truncated=达输出上限被截断 / empty=通篇无回复 / restored=仅回滚了代码 /
   * aborted=用户中止了本轮（由 StoredNotice 边车还原）。
   */
  | { kind: 'notice'; code: NoticeCode }
  /**
   * 压缩提示（由 messages 里的摘要标记还原），摘要正文默认折叠。两轮之间压缩：自成一条，分隔线 +「以上对话
   * 已压缩为摘要」（first = 前面没有任何消息，旧版压缩删掉了原文，改写「较早的对话已压缩为摘要」）。
   * 一轮进行中压缩：steps 有值，是这一轮执行步骤里的一个节点（「此前 N 步已压缩为摘要」）。
   */
  | { kind: 'compaction'; summary: string; steps?: number; first?: boolean }
  /**
   * 清空上下文分隔线（不删消息，只在边界画一条线）。`count` = 该标记之前的消息条数
   * （界面文案「之上 N 条不再发给模型」用它；也是「从此分支」的 `at`）。见 chat:clear-context。
   */
  | { kind: 'cleared'; count: number }
  /** 请求失败红框：由 StoredNotice 边车还原（原样展示错误文案）。 */
  | { kind: 'error'; message: string }
  /** 角色名片：propose_agent 的提议。status 终态（accepted/rejected）由 StoredSession.proposals 边车持久化。 */
  | { kind: 'agentcard'; id: string; draft: AgentDraft; status: 'pending' | 'accepted' | 'rejected' }
  /**
   * 定时任务确认名片：create_task 的提议。status 终态（created/dismissed）由 StoredSession.autotasks 边车持久化，
   * taskId 记已创建任务 id（供名片「打开该任务会话」跳转）。pending = 待用户在名片里议定授权后创建。
   */
  | {
      kind: 'autotaskcard'
      id: string
      draft: AutotaskDraft
      status: 'pending' | 'created' | 'dismissed'
      taskId?: string
    }
  /**
   * ask_user 询问：重建为问答卡。问题从 tool_use 入参重解析，答案由 StoredSession.asks 边车还原。
   * answers 有值（含空数组）= 已答/已取消（渲染为「已答态·逐题回述」，不可交互）；
   * null = 取消/中止（渲染层归一为空数组作已答态）；undefined = 从未答复（罕见：闭应用于问询挂起时）。
   */
  | { kind: 'ask'; id: string; questions: AskQuestion[]; answers?: string[] | null }
  /**
   * exit_plan 计划卡：重建为**已决**的计划审阅卡。计划正文从 tool_use 入参（input.plan）还原，
   * decision 由 StoredSession.plans 边车还原：'approve'/'keep' = 用户的决定；'cancelled' = 中止 / 未决。
   * **恒为终态、绝不留「待批准」**：历史重建只发生在回合结束之后，主进程的 pendingPlan 待决键早已随
   * 回合解开删除（且重建卡用的是 toolUseId，本就与那把键不同名），此时若还画出按钮，点了必然石沉大海。
   * feedback = 选「继续完善」时用户在卡上写的回复（边车同记）；未写则缺省。
   */
  | {
      kind: 'plan'
      id: string
      plan: string
      decision: 'approve' | 'keep' | 'ignore' | 'cancelled'
      feedback?: string
    }
  /**
   * 已完成的待办清单卡：画在令清单全部完成的那次 todo_write 处，条目取自 todos 边车里该次写入的快照。
   * 其余 todo_write 调用在对话流里不画（进度只在输入框上方的胶囊里显示）。
   */
  | { kind: 'todolist'; id: string; title: string; items: TodoItem[] }
  /** 回合进行中插入的消息（见 INSERT_MARKER）：执行步骤里的一个节点，排在它送达时的两步之间。 */
  | { kind: 'insert'; text: string; attachments?: AttachmentChip[] }
  /*
   * ────────────────────────────────────────────────────────────────────────────
   * 会话内的五张「需求卡」（M1）。**必须进 shared**，理由与 `agentcard` / `autotaskcard` 相同：
   *
   *  · **主进程要产出它们** —— 提议发生在 agent loop 里，`DisplayBlock` 是主进程 → 渲染层 → preload
   *    → mobile 四方共用的唯一通道。不进协议，主进程产出的块会在渲染层的兜底分支里被做成
   *    「无名工具卡」（读不存在的 `name`），娱乐性崩溃。
   *  · **重开要重建终态** —— B/C/D/F 都是「待确认 / 已确认」，重开对话必须还原用户上次批了什么，
   *    否则卡片退回 pending、还能再点一次。终态存在 `StoredSession.reqproposals` 边车，按 toolUseId。
   *  · **mobile 要对齐** —— 实测 `mobile/` 不消费 `DisplayBlock`（`grep -rn "DisplayBlock" mobile/`
   *    零命中，它走 `shared/remote-views.ts` 的 `PromptView`），所以本次只涉及 main + renderer 两侧。
   *
   * 字段与渲染层原型（曾只挂在渲染层 `store/chat.tsx` 的 `ChatBlock`）逐字一致——那边的 prototype
   * 阶段是**临时态**，接后端时按本段搬进了协议，字段名一个都没改，界面因此零改动。
   *
   * A（顶部需求徽标）不是消息块，是会话头部的一个入口，见 `redesign/RequirementBar.tsx`。
   */
  /**
   * B 建卡确认卡：AI 提议一个**用户从没提过**的新需求（`board_propose_create`，M2 才有该工具），
   * 等用户核对后建卡 + 认领本会话。M1 里主进程不会产出它（无对应工具），渲染层已能渲染。
   */
  | {
      kind: 'reqcard'
      id: string
      /** 提议的卡标题（可编辑）。 */
      title: string
      /** 提议的卡正文（可编辑）。 */
      desc: string
      /** 卡类型：需求 / Bug。 */
      cardKind: 'req' | 'bug'
      /** 「创建并认领」时写进 claims 的会话名。 */
      sessionTitle: string
      /**
       * 提议时撞上的同主题卡（同 `ReqProposalSeed.reqcard.dup`）。没命中时**不带这个键**。
       *
       * 界面按 `draft` / `closed` 选 i18n 词条（先 `closed`、再 `draft`、否则普通）——
       * **句子在界面组装，主进程只给这份判断依据**（成品句等于中文硬编码，切英文无解）。
       */
      dup?: { seq: number; title: string; draft: boolean; closed: boolean }
      /** 终态（`StoredSession.reqproposals` 边车；缺省 = 待确认）。 */
      status?: 'pending' | 'accepted' | 'rejected'
    }
  /**
   * C 草稿转正确认卡：本会话里 AI 用 `board_create` 建出的草稿卡（`draft:true`、`claims` 空），
   * 等用户确认转正 + 关联本会话。**M1 的出卡来源就是这条链路**（N8 已定：草稿已建，等转正）。
   */
  | {
      kind: 'reqdraft'
      id: string
      /** 卡号（卡面的 `#N`）。 */
      seq: number
      title: string
      /** 当前所在列的显示名（已本地化，主进程按 `COLUMN_LABEL` 给成品文案）。 */
      columnLabel: string
      sessionTitle: string
      /** 终态（`StoredSession.reqproposals` 边车；缺省 = 待确认）。 */
      status?: 'pending' | 'accepted' | 'rejected'
      /** 落板后的真实卡 id（`status=accepted` 时），供「查看卡片」跳转。 */
      cardId?: string
      /**
       * 确认时是否**同时认领给本会话**。缺省 true（`board_create` 建草稿后的 C 卡）；
       * `false` = 只转正不认领（#239）。界面据此把按钮从「转正并认领」改成「转正」。
       */
      claim?: boolean
      /** 写盘失败原因：界面据此显示「未保存」。 */
      error?: string
    }
  /** D 决策候选确认卡：AI 用 `board_propose_decision` 提的一条决策候选，等用户确认入库 / 驳回。 */
  | {
      kind: 'reqdecision'
      id: string
      /** 提议的决策结论（可编辑）。 */
      conclusion: string
      /**
       * 决策理由原文。**必有，缺省空串**——决策 D5「每行必须显示卡号 + conclusion + reason」，
       * 没有理由的批量确认等于让用户盲点（`BoardDecision.reason` 在后端是必填）。
       *
       * 为什么设成必有而不是 `reason?: string`：可选字段是放宽契约，渲染层的批量确认卡会
       * 按「必有」写死长度与行高；老边车缺这个字段时由主进程重建时补空串（见 `chat-display.ts`），
       * 渲染层不需要再写缺省分支。
       *
       * 只读展示用：确认仍按 `conclusion` 文本认目标，reason 不参与确认逻辑。
       */
      reason: string
      /**
       * 这条候选**打算取代**哪条决策（提议时刻的快照，形状见 `ReqDecisionReplaces`）。
       *
       * 为什么需要它：确认这条候选有两种正当选择——「确认并让旧结论失效」与「只采纳新的、
       * 旧的留着」。界面得先说清「将取代『旧结论』」，用户才知道那两句按钮各自会发生什么；
       * 没有这两行，第三选项就是一句空话。
       *
       * **不带这个键 = 这条候选没有取代对象**（不是「取代了一个空」）——渲染层按
       * `replaces` 在不在决定要不要出三选项，所以缺省时**不写 `undefined`**。
       */
      replaces?: ReqDecisionReplaces
      /**
       * 建议落在哪个 stage。**三档与后端 `BoardDecision.stage` 同一套**（`semantic` / `scope` / `detail`）：
       * 早期原型第二档写作 `acceptance`「验收口径」，那是后端 enum 里没有的值，接后端会被拒；
       * 已拍板改为 `detail`「实现细节」（见方案 §4 的 E1）。
       */
      stage: 'semantic' | 'scope' | 'detail'
      /** 决策归属的那张卡（展示用）。 */
      seq: number
      cardTitle: string
      /** 终态（`StoredSession.reqproposals` 边车；缺省 = 待确认）。 */
      status?: 'pending' | 'accepted' | 'rejected'
      /** 落板后的真实卡 id（`status=accepted` 时），供「查看卡片」跳转。 */
      cardId?: string
      /** 写盘失败原因：界面据此显示「未保存」。 */
      error?: string
    }
  /**
   * E 状态回刷通知卡：AI 已把某张卡挪列，事后告知。**不需要用户处置**，所以没有按钮组，只有「查看卡片」。
   *
   * 它**不落边车**（`reqproposals` 没有它）：事已经写进 `board.json` 的 `column` / `closedAt`，
   * 刷新后卡片消失是对的——去板上就能看到新列。若强行落边车，等于把「历史事件」和「待确认事项」混成一张表。
   */
  | {
      kind: 'reqmove'
      id: string
      cardId: string
      seq: number
      title: string
      /**
       * 原列 / 新列（渲染层按 `cf.board.col_*` 本地化）。
       *
       * **只允许四个真列**（没有旁路终点 `cancel`）：E 卡只讲「换列」这一件事。
       *
       * **结项不进本协议**：结项是卡片的一个终态标记（`closedAt`），由人经
       * `taskboard:closeout`（`board-card.ts` 的 `closeoutCard`）写入，**不改 `column`**，
       * 也不会产生 E 卡——AI 没有任何结项入口。「已结项」的展示由看板自己读 `closedAt`，
       * 不靠会话里的通知卡。
       *
       * 早期原型把结项写进过本类型（曾当成一个叫 `done` 的列），但 `BoardColumn` 里没有
       * 这一列，接后端会被 enum 拒绝；后来试过加一个 `closed` 标记，因其**永远没有产出方**
       * 一并删除——没有实现路径的协议字段不留「待接入」。
       */
      from: 'clarify' | 'clarified' | 'planned' | 'building'
      to: 'clarify' | 'clarified' | 'planned' | 'building'
    }
  /**
   * F 列推进确认卡：AI 用 `board_move` 把某张卡推进过「关键质量门」时，先要人确认。
   *
   * ## 什么时候出这张卡（用户拍板的门控，§7-N5 的注释修正口径）
   *
   * 看板列序 `clarify → clarified → planned → building`，`cancel` 不在链上。
   * **只有目标是 `clarified` / `planned` / `building` 这三处**（质量门）才出卡要人确认。
   *
   * ⚠️ 写注释时别写成「其余小步 AI 自己走」：AI 往前推进的每一步目标都是质量门（clarified /
   * planned / building），质量门开着时出这张卡要人确认；#51 起 AI 可以一次跨多列，经过区间里
   * 只要有一列门开着就仍出这一张卡——往前推进不会免确认。E（`reqmove`）的适用范围实际只有**回退**。
   */
  | {
      kind: 'reqadvance'
      id: string
      cardId: string
      /** 卡号（卡面 `#N`）。 */
      seq: number
      title: string
      /** 起始列（含 `clarified`，故比 E 多这一档）。 */
      from: 'clarify' | 'clarified' | 'planned' | 'building'
      /**
       * 目标列。提议时是 AI 选的推进目标；确认时用户可选任意与 `from` 不同的工作流列（含更早的列
       * = 回退），回退成功后边车种子的 `to` 会同步成实际落到的列，所以这里也含 `clarify`。
       */
      to: 'clarify' | 'clarified' | 'planned' | 'building'
      /** 推进依据：AI 给的一句话理由。 */
      basis: string
      /**
       * 目标列 `to` 的逐门证据（#51）。**产出方恒带这个键**（主进程 `fillAdvanceSeed` 与
       * `chat-display.ts` 重建都写它，卡读不到 / 旧边车时给空数组）：流式铸卡与重开重建读同一份，
       * 卡一出现「已满足 / 缺什么」就在。类型上仍标可选只为兼容旧版本存下的历史消息。
       * 确认时**不拿这份快照当通过依据**，服务层会当场重新评估。
       */
      gates?: BoardAdvanceGate[]
      /**
       * 所有 `> from` 合法目标列及其逐门结果（#51），供界面改选目标列。**产出方恒带**（同上）；
       * 未通过的目标同样在数组里，`ok=false` 且逐门 `missing` 写明缺什么。`to` 列与 `gates` 同口径。
       */
      targets?: BoardAdvanceTarget[]
      /** 终态（`StoredSession.reqproposals` 边车；缺省 = 待确认）。done = 已推进，held = 先不动。 */
      status?: 'pending' | 'done' | 'held'
      /** 写盘失败原因：界面据此显示「未保存」。 */
      error?: string
    }
  /**
   * G 结项提议卡：把结项从「独立结项屏」改为「会话内嵌卡」。AI 从这张卡的留痕里拟出四组候选，
   * 用户逐条改/删/加后确认入库。
   *
   * 四组与结项屏 `GROUPS` 同字段、同顺序：`stable1`（这次定下来的事实）/ `stable2`（值得沉淀的做法）/
   * `improve1`（下次该照做的有效经验）/ `improve2`（下次该避免的弯路）。
   *
   * 产出方：AI 调 `board_propose_closeout` 工具（不写盘），返回 `reqcloseout` 提议种子，agent-loop 记进
   * `StoredSession.reqproposals` 边车、流式铸这张卡。用户点「确认入库」走 `chat:resolve-req`（decision
   * `closeout`，带用户编辑后的 `payload.groups`）→ `closeoutCard` 落盘；「取消」走 `cancel`，板上零变化。
   */
  | {
      kind: 'reqcloseout'
      id: string
      cardId: string
      /** 卡号（卡面 `#N`）。 */
      seq: number
      title: string
      /**
       * 终态（缺省 = 待确认 = 分析后候选态）。stale = 分析没结果 / 已过期。
       *
       * **「分析中」没有独立取值**：它是 `pending` + 四组全空（`ReqCloseoutCard` 据此转圈）。
       * 「重新分析」正是把同一块打回这个形态、等新结果原地回填（见 `ReqProposalEntry.refresh`）。
       */
      status?: 'pending' | 'done' | 'held' | 'stale'
      /** 四组候选，键与结项屏 `GroupField` 逐字一致；每格若干条纯文本。 */
      groups: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }
      /** 降级手填原因：有值 = AI 没分析成功、四组空、顶部亮橙字提示（`stale` 亦用它占位）。 */
      error?: string
    }
  /**
   * H 知识入库确认卡（#106）：AI 用 `knowledge_write` 提一条待入库知识，**不写盘**；
   * 用户点「确认入库」走 `chat:resolve-req`（decision `accept`）→ `resolveKnowledge()` 写
   * `~/.deva-plus/knowledge/items.json`；点「取消」（`cancel`）→ 知识库零变化。
   *
   * 种子是唯一真源（同 `reqdecision`）：流式铸卡与重开重建都读 `ReqProposalSeed.reqknowledge`。
   */
  | {
      kind: 'reqknowledge'
      id: string
      /** 知识标题（≤60 字）。 */
      title: string
      /** 知识正文（≤1500 字）。 */
      body: string
      /** 标签（可空数组）。 */
      tags: string[]
      /** 来源引用（`kind` 决定带哪几项）。 */
      source: KnowledgeSourceRef
      /**
       * 提议时判重命中的已有条目（同 `reqcard` 的 `dup`：只搬数据，提示句子由界面按 i18n 词条组装）。
       * 没命中时**不带这个键**。
       */
      dupOf?: { id: string; title: string }
      /** 更新已有条目时，提议时刻那条的 `version`（乐观锁；确认时比对，变了回 `stale` 不覆盖）。 */
      baseVersion?: number
      /** 更新已有条目时的目标条目 id（缺省 = 新增）。 */
      itemId?: string
      /** 这条新知识要取代的旧条目 id（取代链：旧条目标 `superseded`，双向链接同一次写落）。 */
      supersedes?: string
      /**
       * 终态（`StoredSession.reqproposals` 边车；缺省 = 待确认）。
       * `accepted` = 已入库；`rejected` = 用户取消；`stale` = 确认时撞版本 / 撞重（`error` 写明原因）。
       */
      status?: 'pending' | 'accepted' | 'rejected' | 'stale'
      /** 写盘失败原因：界面据此显示「未保存」。 */
      error?: string
    }
  /**
   * I 联网调研确认卡（#106）：`knowledge_brief` 判为档 2 时先出这张卡，**不触网**；
   * 用户点「同意联网」（`accept`）→ 回灌让 AI 下一轮带 `networkApproved: true` 再调
   * `knowledge_brief` 跑网络路；点「取消」（`cancel`）→ 不联网，简报 `gaps` 记
   * 「未做网络调研（用户未同意）」。
   */
  | {
      kind: 'reqresearch'
      id: string
      /** 这次调研为哪个需求 / 问题（原样回带查询词）。 */
      query: string
      /** 本地查到了什么（一句话）。 */
      found: string
      /** 还缺什么（缺口列表）。 */
      gaps: string[]
      /** 准备查什么（查询词列表）。 */
      queries: string[]
      /** 轮数上限（默认 2、上限 3）。 */
      maxRounds: number
      /** 终态（`StoredSession.reqproposals` 边车；缺省 = 待确认）。 */
      status?: 'pending' | 'accepted' | 'rejected'
      /** 写盘 / 校验失败原因。 */
      error?: string
    }

/**
 * 需求卡的具名别名。联合类型的分支本身没法直接 import，渲染层（`store/chat.tsx` 的
 * `ChatBlock`）要用 `Extract<…>` 或这些别名来指名某一张卡，故在此各给一个名字。
 */
export type ReqCardBlock = Extract<DisplayBlock, { kind: 'reqcard' }>
export type ReqDraftBlock = Extract<DisplayBlock, { kind: 'reqdraft' }>
export type ReqDecisionBlock = Extract<DisplayBlock, { kind: 'reqdecision' }>
export type ReqMoveBlock = Extract<DisplayBlock, { kind: 'reqmove' }>
export type ReqAdvanceBlock = Extract<DisplayBlock, { kind: 'reqadvance' }>
export type ReqCloseoutBlock = Extract<DisplayBlock, { kind: 'reqcloseout' }>
export type ReqKnowledgeBlock = Extract<DisplayBlock, { kind: 'reqknowledge' }>
export type ReqResearchBlock = Extract<DisplayBlock, { kind: 'reqresearch' }>

/** 仍待确认的需求卡块（七种；不含纯通知的 E 卡 `reqmove`）。 */
export type PendingReqBlock =
  | ReqCardBlock
  | ReqDraftBlock
  | ReqDecisionBlock
  | ReqAdvanceBlock
  | ReqCloseoutBlock
  | ReqKnowledgeBlock
  | ReqResearchBlock

/**
 * 成员会话里仍待用户确认的需求卡（#144 主会话投影）。
 * `sid` 是成员会话 id——处置（`chat:resolve-req`）与回执都落回这个会话，不是主会话。
 */
export interface PendingMemberReq {
  sid: string
  /** 成员显示名（主对话 members 里的名字，取不到回落成员会话标题）。 */
  memberName: string
  block: PendingReqBlock
}

/**
 * 需求卡提议的**重建种子**：`tool_use` 入参里推不出来、必须当时存一份的那几项。
 *
 * 存的是**提议时刻的快照**，不是活数据：卡事后被改名、被挪列、被结项，历史卡显示的都还是当时的样子
 * （否则重开一次对话，历史卡片会跟着看板一起变，用户会以为自己上次批的是另一件事）。
 *
 * 为什么 `reqmove`（E）不在这里：它没有待确认的东西，事已写进 `board.json` 的 `column` / `closedAt`
 * （见方案 §3.5），落边车等于把「历史事件」与「待确认事项」混成一张表。
 */
export type ReqProposalSeed =
  /**
   * C 草稿转正：卡号 / 标题 / 当时的列名 / 关联的会话名。
   *
   * `claim`（缺省 true）：确认时是否**同时认领给本会话**。`board_create` 建草稿后的 C 卡恒 true；
   * 工具 `board_propose_confirm_draft`（#239，对一张**已存在**的草稿发起转正）写 `false`，只转正不认领。
   */
  | { kind: 'reqdraft'; cardId: string; seq: number; title: string; columnLabel: string; sessionTitle: string; claim?: boolean }
  /** D 决策候选：归属卡的卡号与自述标题（结论 / stage 从工具入参取）。 */
  | {
      kind: 'reqdecision'
      cardId: string
      seq: number
      title: string
      cardTitle: string
      /**
       * 决策结论原文（M2 补）。**为什么要进种子而不是只从工具入参取**：
       *
       * D 卡在流式时（`tool_result` 到达那一刻）与重开时（`chat-display.ts` 重建）都要画同一张卡。
       * 若流式从事件里的种子取、重开从 `tool_use` 入参取，则两处是**两份数据源**——字段名不一致、
       * 「用户编辑过结论」只落在一边、旧数据缺字段时行为不同，三种漂移迟早出现。
       *
       * 所以定成：**种子是唯一真源**，`reqCardBlock` 读不到时才回落入参（兼容 M1 时期的旧边车）。
       */
      conclusion: string
      /**
       * 决策理由原文。**同 `conclusion` 的理由进种子**：流式铸卡（`tool_result` 事件）与重开重建
       * （`chat-display.ts`）都读这一份，两处形状天然一致。
       *
       * 老边车（M1 / M2 早期）没有这一项，重建时按空串回落，再由 `chat-display.ts` 兜底读工具入参。
       */
      reason: string
      /**
       * 这条候选打算取代哪条决策（提议时刻的快照，见 `ReqDecisionReplaces`）。
       *
       * **进种子而不是让重建时回查看板**：同 `conclusion` / `reason` 的理由——种子是唯一真源，
       * 流式铸卡与重开重建读同一份；回查看板会让「重开后的历史卡」跟着看板变（旧条被删就空白）。
       *
       * 缺这个键 = 这条候选没有取代对象。**不写 `undefined`**（同 B 卡的 `dup`，见 `chat-display.ts`）。
       */
      replaces?: ReqDecisionReplaces
      /** 决策层级（`semantic` / `scope` / `detail`），同 `conclusion` 的理由进种子。 */
      stage: 'semantic' | 'scope' | 'detail'
      /**
       * 落板后的**决策条目 id**（`board_propose_decision` 成功时 `addDecision` 铸的 `id`）。
       *
       * 确认 / 驳回都优先按它精确定位那一条，避免「按 conclusion 文本匹配」在「用户改了结论文本」
       * 或「同卡两条同名候选」时认错。旧边车没有这个字段时，`resolveDecision` 回落按文本匹配。
       */
      decisionId?: string
    }
  /** F 列推进：卡号 / 标题 / 起止列 / AI 给的一句话依据。 */
  | {
      kind: 'reqadvance'
      cardId: string
      seq?: number
      title?: string
      from: 'clarify' | 'clarified' | 'planned' | 'building'
      /** 目标列：提议时是 AI 选的推进目标（`> from`）；用户确认改选回退成功后同步成实际落到的列。 */
      to: 'clarify' | 'clarified' | 'planned' | 'building'
      basis: string
      /**
       * 提议时刻的逐门证据与所有合法目标（#51）。**产出方恒带这两个键**（`fillAdvanceSeed`，
       * 卡读不到时给空数组），渲染层铸卡原样拷进 `DisplayBlock`；标可选只为兼容旧边车。
       * 确认时重新评估，不拿快照当放行依据。
       */
      gates?: BoardAdvanceGate[]
      targets?: BoardAdvanceTarget[]
    }
  /**
   * B 建卡确认（**M2 新增**）：`board_propose_create` 不写盘，板上没有卡，所以卡面
   * （标题 / 正文 / 类型）只能从**工具入参**取；这里只存「推不出来的那几项」：
   *
   *  - `projectId`：入参里的 `project` 可能是名字或省略（按挂载目录推导），
   *    真正落卡时用的是解析后的 id。**必须在提议那一刻定格**——用户确认时挂载目录可能已经变了，
   *    再解析一次就会落到另一个项目（用户看到的卡与落下的卡不是同一件事）；
   *  - `sessionTitle`：「创建并认领」写进 `claims.name` 的那行，同理要定格；
   *  - `dup`：提议时判重命中的结果。**确认时不重新判重**——判重是「提议时刻的事实」，
   *    确认时再算会让同一张卡前后提示不一致（而且用户已经看过那句提示才点的按钮）；
   *  - `description`：AI 提议时给的卡描述（#216）。进种子是因为确认时「用户没改描述」也要把
   *    AI 那段落到卡上，而确认路径只能从 tool_use 入参读——入参被截断 / 历史被改写后就读不回来。
   *    和 `dup` 一样是**提议时刻的快照**；**空描述 / 没传时不带这个键**（不是 undefined）。
   */
  | {
      kind: 'reqcard'
      projectId: string
      sessionTitle: string
      /**
       * 提议时就撞上的同主题卡（`board-dup.ts` 的 `DupHit` 精简版）。没命中时**不带这个键**。
       *
       * `draft` / `closed` 是**给界面「选哪句词条」的判断依据**，不是成品句子——
       * 句子在界面按 i18n 词条组装（界面切英文时同一份数据要换一套英文词条）。
       * 主进程不许拼面向用户的成品句：那就是中文硬编码，界面换语言时无解。
       * 判断顺序（与 `dupHintOf()` 逐条对应）：先 `closed`、再 `draft`、否则普通。
       */
      dup?: { seq: number; title: string; draft: boolean; closed: boolean }
      /** AI 提议的卡描述（#216）。没传 / 空白时**不带这个键**；确认建卡时写进卡的 `description`。 */
      description?: string
    }
  /**
   * G 结项提议（`board_propose_closeout`）：不写盘，只登记提议；用户确认后由 `chat:resolve-req` 调
   * `closeoutCard` 落盘。
   *
   *  - `column`：**提议时刻的列**（恒为 `building`，因为结项只允许在实现中），供确认时 stale 比对——
   *    卡在此期间被人拖离 `building` 就不能再结项；
   *  - `groups`：提议快照（AI 拟的四组）。确认时**优先用 `payload.groups`（用户编辑后的终稿）**，
   *    取不到才回落这份快照。种子里的 `groups` 是重开对话重建卡片的唯一来源（工具入参里也有，但
   *    种子是唯一真源，避免流式与重开两处数据源漂移——同 `reqdecision` 的结论进种子）。
   */
  | {
      kind: 'reqcloseout'
      cardId: string
      seq: number
      title: string
      /** 提议时刻的列（结项只允许在 `building`，供 stale 比对）。 */
      column: 'building'
      /** 四组候选快照（AI 拟）。确认时优先用用户编辑后的 payload.groups。 */
      groups: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }
    }
  /**
   * H 知识入库（#106，`knowledge_write`）：不写盘，只登记提议；用户点「确认入库」后由
   * `chat:resolve-req` 调 `commitKnowledgeWrite` 写 `~/.deva-plus/knowledge/items.json`。
   *
   * 标题 / 正文 / 标签 / 来源**全进种子**：流式铸卡与重开重建都读这一份（同 `reqdecision`
   * 的结论进种子），两处形状天然一致。
   *
   *  - `itemId` + `baseVersion`：更新已有条目时的目标与提议时刻的版本（乐观锁）；
   *  - `dupOf`：提议时判重命中的已有条目（没命中时不带这个键）；
   *  - `supersedes`：这条新知识要取代的旧条目 id（取代链，旧条目标 `superseded`）。
   */
  | {
      kind: 'reqknowledge'
      title: string
      body: string
      tags: string[]
      source: KnowledgeSourceRef
      dupOf?: { id: string; title: string }
      baseVersion?: number
      itemId?: string
      supersedes?: string
    }
  /**
   * I 联网调研确认（#106，`knowledge_brief` 档 2）：不触网，只登记提议；用户点「同意联网」后
   * 现有回灌机制把结果写回那条 `tool_result`，AI 下一轮带 `networkApproved: true` 再调
   * `knowledge_brief` 跑网络路。
   */
  | {
      kind: 'reqresearch'
      query: string
      /** 本地查到了什么（一句话）。 */
      found: string
      gaps: string[]
      queries: string[]
      maxRounds: number
    }

/**
 * 提议边车的一条记录（`StoredSession.reqproposals[<toolUseId>]`）。
 *
 * 合在一处的原因：**终态**与**重建字段**必须一起读写——重建时先看 `status` 决定卡片形态，
 * 再用 `seed` 拼卡片正文；分成两张表会让重建逻辑两处对表，迟早有一处漏。
 */
export interface ReqProposalEntry {
  /** `pending` = 还没处置（重建时显示按钮）；其余为终态。 */
  status: 'pending' | 'accepted' | 'rejected' | 'done' | 'held'
  seed: ReqProposalSeed
  /** 写盘失败等原因：界面据此显示「未保存」而非「已成功」（M2 起会用）。 */
  error?: string
  /**
   * 重算中的指针（只有 G 结项卡用）：`toolUseId` → **让这张卡重算的那次调用**的 id。
   *
   * ## 它解决什么
   *
   * 「重新分析」是**同一张卡原地换内容**，不新增第二张卡。但 AI 重跑是另一个回合、另一次
   * `board_propose_closeout` 调用（有自己的 `tool_use` id）。若不记这个指针，新结果只会按新 id
   * 落进边车、处置时又写到**另一张卡**上，旧卡就永远停在「分析中」——这就是要避免的形态。
   *
   * 有了它，`registerReqProposal` 会把新调用的种子**回填到原条目**（`seed` 换新、`status` 回
   * `pending`、清空 `error`、删掉本指针），于是边车只有一个条目、`chat-display` 重建出来也只有
   * 一块——历史重放不会残留「旧块 + 新块」两份内容。
   *
   * 指针**不随 tool_use 剪枝**：两次调用的 tool_use 都在历史里，指向的那个 id 一定活得比指针久。
   */
  refresh?: string
}

/**
 * 会话需求卡（B/C/D/F）的处置动作。**取值按卡固定**（界面按钮与此一一对应）：
 *
 * | 卡 | 确认 | 不确认 |
 * | --- | --- | --- |
 * | B `reqcard` | `create` | `dismiss` |
 * | C `reqdraft` | `confirm` | `cancel` |
 * | D `reqdecision` | `accept` | `reject` |
 * | F `reqadvance` | `advance` | `hold` |
 * | G `reqcloseout` | `closeout` | `cancel` |
 * | H `reqknowledge` | `accept` | `cancel` |
 * | I `reqresearch` | `accept` | `cancel` |
 *
 * 刻意不统一成 accept/reject：`create` / `confirm` / `advance` 三者在回执、幂等、终态名上
 * 各不相同，统一命名会让处置逻辑里到处是「这是哪种卡」的判断。
 */
export type ReqDecision =
  | 'create'
  | 'dismiss'
  | 'confirm'
  | 'cancel'
  | 'accept'
  | 'reject'
  | 'advance'
  | 'hold'
  | 'closeout'
  /**
   * 通用「讨论」中间态（#240）：用户对这张卡**有疑问、想先问清楚**。
   *
   * 不是终态：**不结案、不改边车 `status`（仍 `pending`）、不改 `messages` / `tool_result`**。
   * 主进程投一条 `wake:true` 通知让 AI 接话，卡片留在停靠区可继续确认 / 驳回。覆盖所有卡 kind。
   */
  | 'discuss'
  /**
   * G 结项卡专有：**同一张卡原地重算四组候选**。
   *
   * 不是终态、**不写板**、也不新增第二张卡：主进程把发起时那张提议卡的边车重置成 `pending` +
   * 空四组（渲染成「分析中」），再往本会话投一条 wake 通知让 AI 重跑（`board_get` →
   * `board_propose_closeout`），新结果**回填到同一张卡**（见 `ReqProposalEntry.refresh`）。
   */
  | 'reanalyze'

/**
 * `chat:resolve-req` 的回执。
 *
 * `ok: false` 的 `error` 取值（界面按此文案化，不要直接显示英文码）：
 *
 *  - `no-session` / `no-proposal`：找不到会话或那条提议（旧数据 / 已被清理）；
 *  - `locked`：会话正在压缩 / 回滚，历史正在被改写，稍后再点（**回合进行中不拦**：卡本来就是在
 *    那一轮里弹出来的，见 `req-resolve.ts` 入口锁的说明）；
 *  - `busy`：同一会话的这条提议正在处置中（连点 / 双提交的第二次）；
 *  - `bad-action`：这个卡的终态不接受这个动作（例如对已确认的卡再点确认）；
 *  - `stale`：卡已被别人改动，**没有写入**，需要用户重新看；
 *  - `forbidden` / `invalid` / `not-found` / `write-failed`：看板写入层的原样拒绝。
 */
export interface ResolveReqResult {
  ok: boolean
  /** 落定后的边车终态（`ok: true` 时给出），供界面把卡收成终态而**不必**等广播。 */
  status?: ReqProposalEntry['status']
  /** 失败码（见上）。 */
  error?: string
  /** 给人看的一句话原因（stale / write-failed 用）。 */
  message?: string
}

/**
 * `chat:resolve-req` 的额外载荷（**仅 D 驳回 与 reqcloseout 用**，其它卡不传）。
 *
 * 结项卡允许用户在卡上逐条改/删/加四组候选，确认时要把**用户编辑后的终稿**送进来落盘——
 * 种子里的 `groups` 只是 AI 提议时的快照，不是用户认可的终稿。
 *
 * `rejectReason`：D 决策候选点「驳回」时用户填的理由（可空=未说明）。落进
 * `BoardDecision.rejectReason`，与 AI 当初的 `reason` 一起进结项材料。
 */
export interface ChatResolveReqPayload {
  groups?: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }
  /** D 卡「驳回」时用户填的理由（可空）。仅 `reqdecision` 驳回分支读取。 */
  rejectReason?: string
  /**
   * B 卡（`reqcard` 创建并认领）用户改过的**标题**。
   * 给了就覆盖 AI 原值（`toolInputOf` 的 title），不给就沿用工具入参（向后兼容旧前端）。
   */
  title?: string
  /** B 卡用户改过的**描述**；语义同上（给了覆盖、不给沿用工具入参）。 */
  description?: string
  /**
   * D 卡（`reqdecision` 确认入库）用户改过的**结论**。
   * 给了就覆盖那条决策的 `conclusion`（确认时一并写盘），不给就沿用工具入参。
   */
  conclusion?: string
  /**
   * D 卡第三选项：**要不要连带把旧结论标为已失效**。
   *
   * 省略 = 是（这条候选声明了 `replaces` 时，确认即取代）；`false` = 「仅采纳新的，旧的留着」。
   * 与 `conclusion` 同一个载荷：都是「用户在这一下里多做了个选择」，不该再开一条 IPC。
   */
  replace?: boolean
  /**
   * F 卡（`reqadvance` 确认推进）用户改选的**目标列**（#51）。
   * 接受任意与提议起始列 `seed.from` 不同的工作流列（`clarify` / `clarified` / `planned` /
   * `building`，含比起始列更早的列 = 回退）；等于起始列或不在四列链上被拒。向前推进时服务层
   * 一律重新评估逐门证据（不信任提议时的快照），回退不过推进门、按既有退回写入路径落盘。
   * 不给沿用提议快照的 `seed.to`。
   */
  target?: 'clarify' | 'clarified' | 'planned' | 'building'
  /**
   * F 卡（`reqadvance` 确认）用户附的一句**原因**（可选）。回退到更早的列时落成卡上一条系统留痕
   * 评论（`systemNote: 'rollback'`）——AI 下一轮读卡能看到「人把它退回到哪列、为什么」，不会看到
   * 门满足就再推一次。不填也能退（留痕写「未填原因」）。向前推进时本字段被忽略（依据沿用种子）。
   */
  reason?: string
  /**
   * `discuss`（#240）时用户附的一句**疑问**（可选）：随那条 wake 通知带给 AI，让它知道用户具体在问什么。
   * 只陈述用户说的话，不替用户表态。其它 decision 忽略本字段。
   */
  note?: string
}

export type DisplayMessage =
  | {
      role: 'user'
      text: string
      attachments: AttachmentChip[]
      /** 后台任务通知（见 NOTIFY_MARKER）：展示为一行系统通知而非用户气泡，text 为其标题。 */
      notify?: true
      /**
       * 成员交差的通知（含 <成员通知>）：不显示（其后主角色的回复就是交差内容），只留作一轮的起点。
       */
      quiet?: true
      /**
       * 成员会话里主智能体派来的任务（见 members.ts MEMBER_TASK_MARKER）：工作记录里画成「X 派来的任务」
       * （任务说明；旧记录还有用户原话），而不是用户气泡。text 为任务说明。
       */
      task?: MemberTask
      /**
       * 绑定的定时任务交来的结果（见 handoff.ts）：需要处理的画成居中一行「任务名 摘要」、点开看全文（其后是主角色
       * 的回复）；只是告知的不显示这一行（quiet），其后那条回复以任务的身份显示。
       */
      handoff?: HandoffInfo
      /**
       * 成员交差的结构化回传（W4，见 MemberReport）：画成一张回传卡——按步骤列（AC7）+（要拍板时）判断块与
       * 拍板按钮（AC8/AC9）。带它的这条消息同时是 quiet 的轮起点（不画用户气泡）。
       */
      report?: MemberReport
    }
  /** durationMs：本轮耗时（来自 durations 边车），工作过程折叠条据此显示「已处理 X」；未记录则缺省。 */
  | { role: 'assistant'; blocks: DisplayBlock[]; durationMs?: number }

// ── 交互卡 ──

/** ask_user 的候选项（description 为可选补充说明）。 */
export interface AskOption {
  label: string
  description?: string
}

/** ask_user 的单个问题：题干 + 候选项 + 是否多选 + 是否必答。 */
export interface AskQuestion {
  question: string
  options: AskOption[]
  /** true=多选（可勾多项）；false=单选。 */
  multi: boolean
  /** false=可跳过（允许空答，回灌「未作答」交由模型合理默认）；缺省/true=必答。 */
  required: boolean
}

export interface AskResponse {
  key: string
  /** 用户对每个问题的答复（answers[i] 对应 questions[i]，选中项或自由输入）；null 表示取消/中止。 */
  answers: string[] | null
}

/** 用户对 exit_plan 计划审阅的决定：approve=批准并执行 / keep=继续完善。 */
export interface PlanResponse {
  key: string
  decision: 'approve' | 'keep' | 'ignore'
  /** 选「继续完善」时在卡上直接写的回复；缺省 / 空 = 未写，等用户下一条消息再给。 */
  feedback?: string
}

/** 用户对「请求挂载工作区」的回应：path=已选目录（渲染层已经 fs.openFolder 受信）；null=暂不挂载。 */
export interface MountResponse {
  key: string
  path: string | null
}

/**
 * 用户对「提议派发」卡的答复。
 *
 * `newSessionId` 由**界面**在用户点「建好并进去」并成功 `chat:create-session` 之后填入；
 * 点「先不用」时传 `null`。
 *
 * 为什么 id 由界面给、不由主进程自己建：建会话的时机必须正好在用户点按钮那一刻
 * （带着用户刚在卡上取消掉的那几条），而主进程无从知道用户勾了什么。主进程只负责把结果
 * 交回给模型，并在两边对不上时拒收（`newSessionId` 必须真实存在）。
 */
export interface DispatchResponse {
  key: string
  /**
   * 已建好的新会话 id，或 `null`（没建成）。`null` 再按 `reason` 分两种情况：
   * 没有 `reason` = 用户主动点了「先不用」；有 `reason` = 界面尝试建会话但失败了。
   */
  newSessionId: string | null
  /**
   * 仅当 `newSessionId` 为 `null` 且**有值**时表示「回执不合格」：界面尝试建会话但失败了
   * （磁盘写不动、工作区被占等），原因如实带回来。
   *
   * 缺省 / 空串 = 用户主动拒绝（「先不用」）。
   *
   * ## 为什么这里允许可选（`shared/AGENTS.md` 的例外）
   *
   * 该约定要防的是「加了可选字段、消费方却按必有写死」——所以放宽必须与消费方的缺省分支
   * 同一次改完。这里三态（建成 / 拒绝 / 失败）本来是 `newSessionId: string | null` 表达不了的：
   * `null` 被「拒绝」占着，用哨兵值冒充「失败」下一个人会当 bug 改掉。
   *
   * 缺省语义**明确等于「用户拒绝」**，不是「不知道」——三个消费方（`chat.ts` 的
   * `answerDispatch`、`preload`、`seed-bridge`）都在同一次改动里按这个缺省写了分支。
   */
  reason?: string
}

// ── 流事件（主进程 → 渲染层 / 远程通道）──

/**
 * repetition：回复陷入逐字复读，丢弃本步重试（上下文长时先压缩，见 runAgentLoop 自愈⑤）；
 * output_fit：服务商默认的输出预留让输入 + 预留超窗，改为显式发送输出预算重发（自愈⑥）。
 */
export type AutoRetryReason =
  | 'truncated'
  | 'empty'
  | 'context'
  | 'output_limit'
  | 'effort'
  | 'repetition'
  | 'output_fit'

/** 发往渲染层的富事件（比 provider 的 StreamEvent 多了工具执行/权限阶段）。 */
export type ChatStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  /**
   * depth>0 + agent + parent：本事件来自某子智能体（渲染层据此折叠进 parent 指向的那张
   * 「子智能体任务」卡）。parent = 派生它的那次 run_subagent 调用 id —— 多个子智能体**并行**跑时，
   * 唯有按 id 归属才不会把彼此的嵌套事件串进同一张卡。
   * bg：来自后台运行的子智能体，不属于任何回合（turnId 为空串），Task 卡可能在任意一条历史消息里。
   */
  | {
      type: 'tool_call'
      id: string
      name: string
      args: unknown
      depth?: number
      agent?: string
      parent?: string
      bg?: true
    }
  | {
      type: 'tool_result'
      id: string
      name: string
      summary: string
      isError: boolean
      /** depth>0 + agent + parent：来自子智能体的工具结果（折叠进 parent 那张 Task 卡）。 */
      depth?: number
      agent?: string
      parent?: string
      /** 后台子智能体：嵌套结果，或（depth 0）它结束时给自己那张 Task 卡定格的壳结果。 */
      bg?: true
      /**
       * 流式铸卡用：这条工具结果要铸成一张**会话需求卡**（B/C/D/F）时，附上它的重建种子。
       *
       * 与 `StoredSession.reqproposals` 边车**同源**（主进程构造一次，两边都用这份）：渲染层据此
       * 就地替换那张工具卡（不必等重开对话）；重开时仍由 `chat-display.ts` 的 `reqCardBlock`
       * 按同一边车还原。两处共用一份形状，就不可能出现「流式显示的卡」与「重开后的卡」字段对不上。
       *
       * **缺省 = 该工具不产卡**。注意是「键不存在」而不是 `undefined`：主进程按
       * `...(seed ? { reqproposal: seed } : {})` 展开，渲染层用 `'reqproposal' in ev` 判断即可，
       * 不会把「没有」误读成「有但空」。
       */
      reqproposal?: ReqProposalSeed
    }
  /** 征求决策/澄清：暂停循环，向用户抛出一个或多个问题，等其一次性作答后回灌为 tool_result。 */
  | { type: 'ask_user'; key: string; questions: AskQuestion[] }
  /**
   * 成员向**主智能体**求援（`ask_main`）：与 `ask_user` 一样暂停循环等答复，但问的对象不是用户——答复来自主对话的
   * `ask_main_reply`（见 `chat-members.ts` 的 `mainMemberTool`），回灌为该工具的 tool_result，成员随即继续干活。
   *
   * 渲染层**有意不画卡**：求助不是让用户回答的（用户看到的会是主智能体处理后的结论）。这个事件只用于观察与调试，
   * 落在成员会话的流上。`why` = 成员说明「为什么非问不可」，主智能体据此决定是自己答还是升级给用户。
   */
  | { type: 'ask_main'; key: string; question: string; why: string }
  /** 计划审阅：exit_plan 提交计划，暂停循环等用户批准（approve=批准后按计划执行 / keep=继续完善 / 取消）。 */
  | { type: 'plan_review'; key: string; plan: string }
  /**
   * 待办清单的整体状态（会话级）：每次 todo_write 后、以及按轮删除 / 回滚 / 收起清单后推送。
   * 后几种不属于任何回合，turnId 为空串。
   */
  | { type: 'todos'; state: TodoState }
  /** 本次 todo_write 令清单全部完成：在对话流里落一张「已完成清单」卡（与重开时同形）。 */
  | { type: 'todo_done'; id: string; title: string; items: TodoItem[] }
  /**
   * **E 卡（状态回刷通知）**：AI 已经把某张卡挪了列，事后告知（M1）。
   *
   * 为什么它走独立的流事件、而不像 B/C/D/F 那样从 `tool_use` 重建：E 没有「待用户处置」的东西，
   * 落边车等于把「历史事件」和「待确认事项」混成一张表（方案 §3.5）。所以刷新页面后这张卡消失是对的
   * ——事已发生，去板上就看得到新列。
   *
   * `id` = 那次 `board_move` 的 toolUseId（渲染层拿去当 key，并保证与同轮重建出来的卡不撞）。
   *
   * **只讲换列**：`from` / `to` 都是真列，没有 `cancel`、也没有 `closed` 标记。
   * **结项不进 E 卡**——结项是人经 `taskboard:closeout` 写入 `closedAt`，AI 没有结项入口，
   * 也不会产生这条事件；口径同 `DisplayBlock.reqmove` 的注释。
   */
  | {
      type: 'reqmove'
      id: string
      cardId: string
      seq: number
      title: string
      from: 'clarify' | 'clarified' | 'planned' | 'building'
      to: 'clarify' | 'clarified' | 'planned' | 'building'
    }
  /**
   * 请求挂载工作区：模型调用 mount_workspace（用户要处理某个已有的项目却没挂载），暂停循环等用户选文件夹。
   * question = 卡片上的问句（模型给的，可缺省）。目录只能由用户选，模型给不了路径。
   * member：为成员选择它负责的文件夹（create_member 的 pick_folder，或成员会话里的 mount_workspace）。
   */
  | { type: 'mount_request'; key: string; question?: string; member?: string }
  /**
   * 提议派发（模型调用 offer_dispatch）：模型判断「当前讨论的这件事可以派出去独立干」时提议，
   * 暂停循环等用户点「建好并进去」/「先不用」。
   *
   * **只是提议**：用户不点按钮就不会建任何会话，模型也拿不到自己建会话的能力。
   * 用户确认后新会话由界面走 `chat:create-session`（seed.kind='dispatch'）创建，
   * 主进程再把新会话 id 回灌给模型（见 `interaction_resolved.kind==='dispatch'` 的 `newSessionId`）。
   *
   * - `key`：与 mount_request 同口径，答复时带回；
   * - `summary`：提议理由，显示成卡上的加粗问句（模型给的，必有）；
   * - `hint`：一行灰字补充，可空串（必有字段，空串表示不显示）。
   */
  | { type: 'dispatch_request'; key: string; summary: string; hint: string }
  /** 用量。input 为总提示 token（含缓存命中/写入）；cacheRead/cacheWrite 供观测缓存是否生效。 */
  | { type: 'usage'; input: number; output: number; cacheRead?: number; cacheWrite?: number }
  /** 连接中断、正在自动重连（transient；attempt/max 供 UI 显示进度）。 */
  | { type: 'reconnecting'; attempt: number; max: number }
  /** 重连前置：丢弃本步骤已画出的残缺尾部，随后重新流式（无法无缝续传，只能重发本步）。 */
  | { type: 'stream_reset' }
  /**
   * 引擎正在自愈（transient，同 reconnecting 一样显示为状态横幅，任何真实内容到达即收起）：
   * truncated=输出撞上长度上限，已引导模型续写 / 拆小；empty=上一步无任何输出，已追问；
   * context=上下文超限，已压缩后重试；output_limit=输出预算超出模型允许范围，已降档重发；
   * effort=模型 / 网关不认所选思考等级，已去掉该参数重发。
   * limit：context 时 = 报错里解析出的真实窗口（比配置小才带）；output_limit 时 = 降档后的输出上限
   * （仅当被拒的是用户在模型详情页填的值才带）。渲染层据此弹 toast，提示去模型设置里改。
   */
  | { type: 'auto_retry'; reason: AutoRetryReason; attempt: number; max: number; limit?: number }
  | { type: 'error'; kind: string; message: string }
  /**
   * 上下文压缩结果（自动或手动 /compact）。渲染层据此在助手气泡追加软提示块；
   * status: compacted=已压缩 / none=无需压缩 / failed=失败（历史未动）。
   */
  | { type: 'compacted'; scope: 'auto' | 'manual'; status: CompactStatus; message?: string }
  /**
   * 正在压缩上下文（自动、轮中或手动 /compact）：真正开始请求摘要时发 active=true，结束（不论结果）发
   * active=false，成对出现；无可压的那次不发。渲染层据此把底部状态行换成「正在压缩」。结果另见 compacted。
   */
  | { type: 'compacting'; active: boolean }
  /**
   * 某张交互卡（问答 / 计划审阅 / 挂载请求）已被答复——不论答复来自桌面还是远程通道（飞书等）。
   * 同一张卡可能同时显示在多端：先到的答复生效，其余端据此把卡收成已决态，免得留下点了没反应的卡。
   * 回合中止时的批量取消不发此事件（各端在 done 时自行收敛）。
   */
  | {
      type: 'interaction_resolved'
      key: string
      kind: 'ask' | 'plan' | 'mount' | 'dispatch'
      answers?: string[] | null
      decision?: 'approve' | 'keep' | 'ignore' | null
      /** 计划卡「继续完善」时附的回复。 */
      feedback?: string
      path?: string | null
      /**
       * 仅 `kind==='dispatch'`：主进程侧判定为**失败**时的原因。
       *
       * 与 `DispatchResponse.reason` 同一语义、同一来源：界面把「建会话失败」的原样原因带回来，
       * 主进程校验后经此字段再广播给各端。有值即表示这次派发**没派成且不是用户的决定**
       * （磁盘写不动、工作区被占、回执不合格）。
       *
       * 为什么非加不可：`remote-views.ts` 的 `PromptView` 早声明了 `state: '... | failed | ...'`，
       * `remote-receipts.ts` 也写好了 `failed` 的文案，但 `interaction_resolved` 里没有能让
       * 各端知道「这是失败」的字段，于是那两处全是**走不到的死代码**，手机上把失败显示成「已跳过」。
       * 那个语义是错的：用户看到「已跳过」会以为是自己没点，而实际是环境出了问题。
       */
      reason?: string
      /**
       * 仅 `kind==='dispatch'`：用户确认后新建会话的 id；`null` = 没建成（拒绝或失败，看 `reason`）。
       *
       * 放在这里而不是让界面另发一条事件：各端（桌面 / 手机）都要能把同一张卡收成已决态，
       * 「派了没有、派到哪条会话」是这张卡的结果，两者必须一起到，否则有的端收卡了却不知道派没派。
       */
      newSessionId?: string | null
    }
  /**
   * 角色名片 / 定时任务确认名片 / **会话需求卡（B/C/D/F）** 已决议（桌面或手机端）。不属于任何回合
   * （这些卡在回合结束后仍可操作），故以空 turnId 发出；各端按 sessionId + toolUseId 把同一张卡收成终态。
   *
   * ## `card` 的取值与需求卡的对应
   *
   * `req` 是 M2 新增的第四支，覆盖**四张需求卡**（B `reqcard` / C `reqdraft` / D `reqdecision` /
   * F `reqadvance`）。不拆成四个取值：界面侧都是「同一个 toolUseId 的那张卡收成终态」，
   * 而 `status` 已经说清了收成哪一种（见下）。
   */
  | {
      type: 'card_resolved'
      card: 'agent' | 'autotask' | 'req'
      toolUseId: string
      /**
       * 需求卡的终态多两档：
       *
       *  - `held`：F 卡「先不动」**以及**任何 stale（卡已被别人改动）。前者是用户选的，
       *    后者是「没写成，请重新看」；界面一律显示成弱化的「保留在原列 / 已过期」。
       *  - `done`：F 卡的「已推进」终态（与 B/C/D 的 `accepted` 是同一个意思，用 `done`
       *    是为了与 `accepted` 的「已确认入库」区分开——F 卡并没有「入库」什么，只是换了列）。
       *
       * 其余沿用：`accepted` = B 已建卡 / C 已转正 / D 已入库；`rejected` = 用户选了「不」。
       */
      /**
       * `pending`：需求卡**回到待确认**（目前只有 G 结项卡的「重新分析」用）——同一张卡原地重算，
       * 四组清空、回到「分析中」。它不是终态：别的窗口收到这条应把同一块的四组清空，而不是收掉卡片。
       */
      status: 'accepted' | 'rejected' | 'created' | 'dismissed' | 'held' | 'done' | 'pending'
      taskId?: string
    }
  /**
   * 回合开始（总是本轮第一个事件）：带上本轮的用户消息。桌面、手机端、定时任务发起的回合都发——
   * 各端据此把「别处发起的一轮」当本地回合呈现（用户气泡 + 流式 + 可停止）；自己发起的按 turnId 认出并跳过。
   */
  | {
      type: 'turn_start'
      /**
       * notify：本轮由后台任务通知自动发起（见 NOTIFY_MARKER），text 为通知标题；
       * task：成员会话里主智能体派来的任务（见 DisplayMessage）。
       */
      user: {
        text: string
        attachments: AttachmentChip[]
        notify?: true
        quiet?: true
        task?: MemberTask
        handoff?: HandoffInfo
      }
    }
  /** 插入的消息已随本步工具结果交给模型（回合事件）：渲染层在执行步骤里添一个节点。 */
  | { type: 'insert'; text: string; attachments?: AttachmentChip[] }
  /**
   * 该对话待送达的插入消息有变（会话级，以空 turnId 发出）：插入、送达、撤回、回合结束时都发。
   * pending 为各条的原文与附件名，空数组 = 没有待送达的。
   */
  | { type: 'inserts'; pending: PendingInsertInfo[] }
  /**
   * 回合被停止或出错，待送达的插入消息不再发出（会话级，空 turnId）：渲染层把 text 与附件放回该对话的输入框。
   * 附件一并退回——插话带的截图不能因为回合被停就丢了。
   */
  | { type: 'inserts_returned'; text: string; attachments?: InsertAttachment[] }
  /**
   * durationMs：本轮耗时（扣除等用户处置的时间），渲染层据此给工作过程折叠条显示「已处理 X」。
   * interrupted：本轮被插入的消息打断，紧接着会以那条消息起新一轮——渲染层不补「已中止」提示。
   */
  | { type: 'done'; stopReason: StopReason; durationMs?: number; interrupted?: boolean }
  /**
   * 成员交差已记进主对话、以成员的身份显示（会话级，空 turnId；见 commitMemberReports）：渲染层从主进程重载该对话。
   */
  | { type: 'member_report' }
  /**
   * 主对话里要汇总的成员派发组的进度（会话级，空 turnId；见 emitMemberProgress）：派出、交差时都发，
   * 空数组 = 没有在等的组。渲染层据此在对话末尾显示「前端、后端已完成」。
   */
  | { type: 'member_progress'; groups: MemberProgressGroup[] }
