import type { BoardAdvanceGate, BoardCard, BoardColumn, BoardDecision, BoardFeatureWriteAction, BoardKind, BoardPriority, BoardProject } from '../shared/board-protocol'
import type {
  PendingInsertInfo,
  ReqAdvanceBlock,
  ReqCardBlock,
  ReqCloseoutBlock,
  ReqDecisionBlock,
  ReqDraftBlock,
  ReqKnowledgeBlock,
  ReqResearchBlock,
  TodoState
} from '../shared/chat-protocol'
import type { EffortLevel } from '../shared/effort'
import type {
  GuardLevel,
  MessageLevel,
  PlusChatAct,
  PlusChatActError,
  PlusChatActKey,
  PlusChatBgTask,
  PlusModelDef,
  PlusProvider as WirePlusProvider,
  PlusPreviewItem as WirePlusPreviewItem,
  PlusThinkingError
} from '../shared/remote-web-plus'
import type { UpdateMode, UpdateState } from '../shared/update'
import type { WebDelivered, WebMessage, WebPart, WebServerFrame, WebPartSrc } from '../shared/remote-web'

/**
 * 二开手机端的共享类型（`plus/` 内唯一数据入口）。
 *
 * 这一层不认识原版 `Store` 与连接协议：看板 / 确认卡 / 成员都由外部注入一份 `PlusSource`，
 * 当前由 `plus/mock` 提供，将来由电脑下发时换数据源即可，界面组件不用改。
 */

/**
 * X 误挂纠正卡：把来源卡上的几条记录迁到目标卡（电脑端 `redesign/BoardCorrectionCard.tsx`）。
 *
 * 电脑端这类提议不在会话消息里，而是单独轮询 `taskboard:list-corrections`；手机端统一收进停靠区，
 * 用同一个 `PlusRequest` 承载，因此只在本层加一个本地块，不进 `shared/chat-protocol.ts`。
 */
export interface PlusReqCorrectionBlock {
  kind: 'reqcorrection'
  id: string
  proposalId: string
  source: { id: string; seq: number; title: string } | null
  target: { id: string; seq: number; title: string } | null
  /** 要迁走的记录（mock 里 `refId` 指向来源卡上的具体记录）。 */
  records: { kind: 'comment' | 'decision' | 'verification' | 'milestone' | 'commit'; text?: string; refId?: string }[]
  counts: { kind: 'comment' | 'decision' | 'verification' | 'milestone' | 'commit'; count: number }[]
  total: number
  reason?: string
  status?: 'pending' | 'done' | 'dismissed'
}

/** 会话内的需求确认卡：B 建卡 / C 草稿转正 / D 决策 / F 推进 / G 结项 / H 知识入库 / I 联网调研 / X 误挂纠正。 */
export type PlusRequestBlock =
  | ReqCardBlock
  | ReqDraftBlock
  | ReqDecisionBlock
  | ReqAdvanceBlock
  | ReqCloseoutBlock
  | ReqKnowledgeBlock
  | ReqResearchBlock
  | PlusReqCorrectionBlock

export interface PlusRequest {
  sid: string
  block: PlusRequestBlock
}

/** 确认卡上的三种处置：确认 / 驳回 / 先不动。 */
export type PlusReqChoice = 'accept' | 'reject' | 'hold' | 'discuss'

/**
 * 处置时附带的载荷（电脑端 `ChatResolveReqPayload` 里手机用得到的那几项）：
 * - `replace`：D 卡带 `replaces` 时候用，`false` = 只采纳新的、旧的保留；缺省 = 确认并取代；
 * - `rejectReason`：单条 D 卡驳回时填的理由；
 * - `groups`：G 结项卡确认时用户改过的四组。
 */
export interface PlusReqPayload {
  replace?: boolean
  rejectReason?: string
  groups?: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }
  /**
   * `discuss`（#240）时用户附的一句疑问（可选）：随那条 wake 通知带给 AI，让它知道用户具体在问什么。
   * 可留空；其它 decision 忽略本字段。
   */
  note?: string
}

export type PlusReqAct = (
  item: PlusRequest,
  choice: PlusReqChoice,
  payload?: PlusReqPayload
) => Promise<{ ok: boolean; message?: string }>

/** 看板数据：项目 + 扁平卡片（归类关系靠 `parentId`）。 */
export interface PlusBoardData {
  projects: BoardProject[]
  cards: BoardCard[]
  /**
   * 测试门的只读上下文（mock 用）：每张卡对应的仓库 HEAD 与项目根是否找得到。
   * 真实接入时由电脑端 `taskboard:test-gate-state` 直接给判定结果，界面不再自己算。
   */
  testGate?: Record<string, { headSha?: string | null; rootFound?: boolean }>
}

export interface PlusNewCard {
  title: string
  kind: BoardKind
  cardType: 'item' | 'category'
  draft: boolean
  owner: string
  parentId?: string
}

/** 工作项的四个状态（搁置是 `shelvedAt` 标记，不是第五态）。 */
export type PlusChildState = 'pending' | 'doing' | 'done' | 'dropped'

/** 评论的新增参数：`parentId` = 二级回复；`blocking` 只对一级评论有意义（缺省按待处理）。 */
export interface PlusCommentInput {
  parentId?: string
  blocking?: boolean
}

/**
 * 一次看板写操作的回执。真实连接按 `plus_act_result` 回传，mock 立即给成功；
 * 界面不再做乐观改本地，失败时 `message` 是电脑端原文（门禁拒绝会带逐门信息），由调用层 toast。
 */
export interface PlusActOutcome {
  ok: boolean
  message?: string
  reason?: string
  card?: BoardCard | null
  /** 新建卡成功时的卡 id（真实回执的 card.id，mock 也带）。 */
  cardId?: string
  gates?: BoardAdvanceGate[]
  maxReachable?: BoardColumn | null
  forced?: boolean
  removed?: number
}

/**
 * 看板写操作。由 IPC 后端实现，界面只通过这一组方法改看板数据。
 * 所有方法都是异步的：真实连接等 `plus_act_result` 后返回，界面按回执决定成功提示 / 失败 toast；
 * 写成功后的看板变化由电脑端推送 `plus_board_delta`，不在本地先改。
 */
export interface PlusBoardAct {
  create(input: PlusNewCard): Promise<PlusActOutcome>
  confirmDraft(id: string): Promise<PlusActOutcome>
  discardDraft(id: string): Promise<PlusActOutcome>
  advance(id: string): Promise<PlusActOutcome>
  /** 带缺口强推（电脑端 `advanceForce`）：证据门没过也换列，缺口由服务层记系统留痕；`dragged` 同电脑端拖动语义。 */
  advanceForce(id: string, to: BoardColumn, dragged?: boolean): Promise<PlusActOutcome>
  /** 手工改过的卡「确认留在此列」（电脑端 `update({dragged:false})`）：只清 `dragged`，列不动。 */
  confirmColumn(id: string): Promise<PlusActOutcome>
  /** 换列（电脑端 `setColumn`）：`dragged` = 手工改列未确认（正常推进传 false，拖拽/按钮换列传 true）。 */
  setColumn(id: string, column: BoardColumn, dragged?: boolean): Promise<PlusActOutcome>
  setPriority(id: string, priority: BoardPriority | undefined): Promise<PlusActOutcome>
  setTags(id: string, tags: string[]): Promise<PlusActOutcome>
  setDescription(id: string, text: string): Promise<PlusActOutcome>
  featureWrite(id: string, action: BoardFeatureWriteAction): Promise<PlusActOutcome>
  trash(id: string): Promise<PlusActOutcome>
  restore(id: string): Promise<PlusActOutcome>
  /** 已取消的卡重新打开：回到待澄清（电脑端 `reopenCancelled`）。 */
  reopenCancelled(id: string): Promise<PlusActOutcome>
  /** 已结项的卡重新打开：回到结项时那一列（电脑端 `taskboard:reopen`）。 */
  reopenClosed(id: string): Promise<PlusActOutcome>
  moveToCancel(id: string): Promise<PlusActOutcome>
  /** 工作项移出归类，变回独立需求。 */
  detach(id: string): Promise<PlusActOutcome>
  /** 把卡挂到归类名下（添加工作项）；`parentId` 为空 = 移出。 */
  assignParent(id: string, parentId: string | null): Promise<PlusActOutcome>
  setChildState(id: string, state: PlusChildState): Promise<PlusActOutcome>
  setShelved(id: string, shelved: boolean): Promise<PlusActOutcome>
  claim(id: string, sessionId: string, sessionName?: string): Promise<PlusActOutcome>
  unclaim(id: string, sessionId: string): Promise<PlusActOutcome>
  decisionConfirm(id: string, decisionId: string): Promise<PlusActOutcome>
  decisionReject(id: string, decisionId: string, reason?: string): Promise<PlusActOutcome>
  /** 已驳回的决策撤回裁决，回到待确认（电脑端 `decisionReconsider`）。 */
  decisionReconsider(id: string, decisionId: string): Promise<PlusActOutcome>
  /** 改决策状态（电脑端 `decisionSetStatus`）：`superseded` 必须带取代者 id；确认带 `replaces` 的候选会一并把旧条标失效。 */
  decisionSetStatus(id: string, decisionId: string, status: BoardDecision['status'], supersedes?: string, replace?: boolean): Promise<PlusActOutcome>
  /** 改决策层级（语义 / 范围 / 实现细节）。 */
  decisionSetStage(id: string, decisionId: string, stage: BoardDecision['stage']): Promise<PlusActOutcome>
  /** 改驳回理由（只改理由、不碰状态；传空 = 回到「用户未说明」）。 */
  decisionSetRejectReason(id: string, decisionId: string, reason?: string): Promise<PlusActOutcome>
  /** 删决策（电脑端 `taskboard:remove-decision`）。 */
  decisionRemove(id: string, decisionId: string): Promise<PlusActOutcome>
  commentAdd(id: string, body: string, input?: PlusCommentInput): Promise<PlusActOutcome>
  commentResolve(id: string, commentId: string, resolved: boolean): Promise<PlusActOutcome>
  commentSetBlocking(id: string, commentId: string, blocking: boolean): Promise<PlusActOutcome>
  commentDelete(id: string, commentId: string): Promise<PlusActOutcome>
  /** 结项入库：写 `closeout` 与 `closedAt`（列不动，与电脑端一致）。 */
  closeout(id: string, values: { stable1: string[]; stable2: string[]; improve1: string[]; improve2: string[] }): Promise<PlusActOutcome>
}

export interface PlusMemberLast {
  task?: string
  status: 'done' | 'failed' | 'stopped'
  at: number
}

/** 成员元数据；运行态（忙 / 等）由 `PlusRuntime` 按会话单独给。 */
export interface PlusMember {
  id: string
  name: string
  duty?: string
  task?: string
  last?: PlusMemberLast
  /** 所属主对话；成员会话的返回按钮与标题用。 */
  parentSid?: string
  parentName?: string
  /** 已从主对话名单移除：不再进成员入口，成员会话历史仍可看。 */
  removed?: true
}

/** 已拉到的一段成员会话消息（与主对话 `CachedHistory` 同形）。 */
export interface PlusMemberHistory {
  messages: WebMessage[]
  start: number
  total: number
}

/** 当前会话的运行态（底部状态行与成员行共用）。 */
export interface PlusRuntime {
  busy: boolean
  waiting?: boolean
  status?: string
  since?: number
  /** 正在做什么；空闲时为空。 */
  task?: string
}

/** 模型服务商（与电脑端 `plus_models` 下发的 `PlusProvider` 同形；不含密钥明文 / 掩码 / 自定义请求头）。 */
export type PlusProvider = WirePlusProvider
export type PlusProviderAdapter = PlusProvider['adapter']
/** 模型定义（`PlusModelDef` 的别名；真实连接下模型嵌在 `provider.models` 里，id 即 API 模型 id）。 */
export type PlusModel = PlusModelDef

export interface PlusModelSettingsData {
  providers: PlusProvider[]
  activeModelId: string | null
  activeEffort: EffortLevel
  secretsAvailable: boolean
}

export interface PlusNewModelInput {
  providerId: string
  modelId: string
}

export interface PlusModelPatch {
  name?: string
  /** `null` = 清除覆盖（恢复自动）；缺省 = 不动原值。 */
  contextWindow?: number | null
  maxOutput?: number | null
}

/**
 * 模型设置写操作：mock 实现内存版，真实连接映射为 `plus_models_act` 并等 `plus_models_act_result`。
 * 所有方法异步返回是否成功（失败 toast 由实现统一弹出）；成功后界面不乐观改本地，等电脑端 delta 刷新。
 */
export interface PlusModelAct {
  /** 新建一个自定义服务商并返回 id（真实连接会先发 `provider.save`，失败返回 null）。 */
  addProvider(name: string): Promise<string | null>
  removeProvider(id: string): Promise<boolean>
  renameProvider(id: string, name: string): Promise<boolean>
  toggleProvider(id: string, enabled: boolean): Promise<boolean>
  setAdapter(id: string, adapter: PlusProviderAdapter): Promise<boolean>
  setBaseUrl(id: string, url: string): Promise<boolean>
  /** 设置 / 覆盖密钥；空白 = 不修改（不发送）。删除密钥走 `deleteKey`。 */
  setKey(id: string, key: string): Promise<boolean>
  deleteKey(id: string): Promise<boolean>
  toggleModel(providerId: string, modelId: string, enabled: boolean): Promise<boolean>
  addModel(input: PlusNewModelInput): Promise<boolean>
  updateModel(providerId: string, modelId: string, patch: PlusModelPatch): Promise<boolean>
  removeModel(providerId: string, modelId: string): Promise<boolean>
}

export interface PlusModelSource extends PlusModelSettingsData {
  act: PlusModelAct
}

/** 档位写入结果：成功以服务器回的 `level` 为准，失败带人话 `message`（界面 toast 后保持原选中）。 */
export interface PlusDisplayActOutcome {
  ok: boolean
  level?: MessageLevel
  message?: string
}

/**
 * #137 消息显示档位写入：真实连接映射为 `plus_display_act` 并等 `plus_display_act_result`；
 * mock 内存版直接改内存值。界面不乐观改本地，等服务器回调值再更新。
 */
export interface PlusDisplayAct {
  set(level: MessageLevel): Promise<PlusDisplayActOutcome>
}

/**
 * 消息显示档位（一个电脑一个值，所有连接手机共用）：`level` 以电脑端下发的快照 / 增量为权威，
 * `act` 用来改档。真实连接仅在 `plus_caps.features` 含 `display` 时提供。
 */
export interface PlusDisplaySource {
  level: MessageLevel
  act: PlusDisplayAct
}

/**
 * 质量护栏档位（`config.json` 的 `antiHandroll.level`）：值域单源在 `shared/remote-web-plus.ts`
 * 的 `GuardLevel`（主进程 `quality-guard.ts` 也从那里转导出），这里只换个名字供 `mobile-plus/` 用。
 *
 * 电脑端通过 `plus_guard` / `plus_guard_delta` 帧下发（`plus_caps.features` 含 `guard` 才启用），
 * 手机端只读消费、没有写操作帧；拿不到（老电脑端 / 还没收到快照）时 `gateOptsOf` 按 `off`。
 */
export type PlusGuardLevel = GuardLevel

/** 远程更新操作（#140）的回执：失败优先带电脑端原文，界面对失败原因给出可操作提示。 */
export interface PlusUpdateActOutcome {
  ok: boolean
  message?: string
  /**
   * 电脑端的失败码（`PlusUpdateActResult` 的 error，原样透传）：`busy` = 当前状态不接受这个操作（如不在下载中
   * 却点了取消，见 #285），界面当无操作、不报错；其余码按 message 提示。
   */
  error?: string
}

/** 远程更新操作（#140）：检查 / 应用内下载 / 重启并安装；只有 `installMode === 'auto'` 才提供下载。 */
export interface PlusUpdateAct {
  check(): Promise<PlusUpdateActOutcome>
  download(): Promise<PlusUpdateActOutcome>
  install(): Promise<PlusUpdateActOutcome>
  /** 取消正在进行的下载（#285）：电脑端停下并清掉临时文件，状态随后由 `plus_update` 推回 `idle`。 */
  cancel(): Promise<PlusUpdateActOutcome>
  /** 切换「接收预览版更新」（#155）：电脑端写设置后推 `plus_update` 快照，界面以快照的 `acceptPreview` 为准。 */
  setAcceptPreview(next: boolean): Promise<PlusUpdateActOutcome>
}

/**
 * 电脑端更新（#140）：`version` / `installMode` / `state` 以电脑端 `plus_update` 快照 / 增量为权威。
 * 真实连接只在 `plus_caps.features` 含 `update` 时提供；快照未到 `version` 为空串（界面显示「—」并禁用按钮）。
 * `acceptPreview`（#155）：电脑端是否接收预览版更新，默认关闭。
 */
export interface PlusUpdateSource {
  version: string
  installMode: UpdateMode
  state: UpdateState
  acceptPreview: boolean
  act: PlusUpdateAct
}

/**
 * 原型预览清单项（#138 阶段 4 #148）：与 `shared/remote-web-plus.ts` 的 `PlusPreviewItem` 同形，
 * 这里只是给二开界面一个本地名字。
 */
export type PlusPreviewItem = WirePlusPreviewItem

/**
 * 原型预览清单（#138 阶段 4 #148）：真实连接只在 `plus_caps.features` 含 `preview` 且收到 `plus_preview`
 * 清单帧时提供；缺省时原型入口隐藏、页面不出现。mock 直接注入同样形状的清单。
 * `items` 是整份清单（每次帧到达整份替换，不做增量追加），断线重连后由首帧恢复，不会堆重复条目。
 */
export interface PlusPreviewSource {
  items: PlusPreviewItem[]
}

export interface PlusSource {
  board: PlusBoardData
  act: PlusBoardAct
  /**
   * 真实连接按 `plus_caps.features` 是否包含 `board-write` 决定：不支持写操作时界面隐藏 / 置灰写入口，
   * `act` 是只读空实现；支持时为 false（可写）。mock 不设（可写）。
   */
  readOnly?: boolean
  /**
   * 真实连接按 `plus_caps.features` 是否包含 `requests` 决定：不支持时停靠区不显示请求卡、
   * 看板卡菜单也不提供「结项」入口；mock / 旧注入源不设（按支持处理）。
   */
  requestsEnabled?: boolean
  /** 停靠区里的待确认项（B/C/D/F/G/H/I；B 在消息流里，其余在停靠区）。 */
  requests: PlusRequest[]
  reqAct: PlusReqAct
  members: PlusMember[]
  /**
   * 成员列表快照（`plus_members`）是否已经到过。重连 / 能力重声明后 `members` 会暂时为空——
   * 那是「还没到」不是「成员都没了」，成员会话页不能据此退回上一页（#193）。
   * mock 与旧注入源恒为 true（它们的 members 是常量）。
   */
  membersLoaded: boolean
  /** 成员 -> 运行态（成员会话 id 作键）。 */
  runtime: Map<string, PlusRuntime>
  /**
   * 真实连接下已拉到的成员会话消息（成员会话 id 作键）；mock 走原版历史缓存，不填这里。
   * 进入成员会话 / 往前翻由 `loadMemberHistory` 发 `plus_member_session`。
   */
  memberHistories?: Map<string, PlusMemberHistory>
  /** 真实连接：进入成员会话或往前翻页（`before` = 更早一页的起点）。 */
  loadMemberHistory?(memberId: string, opts?: { before?: number }): void
  /** 主对话 id 与标题（成员会话的返回目标）。 */
  mainSid: string
  mainTitle: string
  /**
   * 发起结项：真实连接走 `plus_closeout_launch`（与电脑端 `taskboard:launch-closeout` 同一入口），
   * 成功后切到回执里的 `sessionId` 会话；返回值只表示请求是否成功发出。
   */
  closeoutLaunch(id: string): boolean
  /** 模型设置：真实连接仅在 `plus_caps.features` 含 `models` 时提供；缺省时入口隐藏、页面显示空态。 */
  modelSettings?: PlusModelSource
  /** 消息显示档位：真实连接仅在 `plus_caps.features` 含 `display` 时提供；缺省时界面回落本地缓存。 */
  display?: PlusDisplaySource
  /**
   * 质量护栏档位（#165 尾巴）：推进门 / 结项门的 `GateOpts` 按它算（见 `features/board/gate-opts.ts`）。
   * 真实连接仅在 `plus_caps.features` 含 `guard` 且已收到 `plus_guard` 快照时提供；
   * 缺省（老电脑端 / 快照还没到）时 `gateOptsOf` 按 `off`，与 `readGuardLevel()` 的回落同一条规则。
   */
  guardLevel?: PlusGuardLevel
  /** 电脑端更新（#140）：真实连接仅在 `plus_caps.features` 含 `update` 时提供。 */
  update?: PlusUpdateSource
  /** 原型预览清单：真实连接仅在 `plus_caps.features` 含 `preview` 时提供；缺省时入口隐藏。 */
  previews?: PlusPreviewSource
  /** #121 实时会话状态（流式草稿 + 待办清单）：真实连接仅在 `plus_caps.features` 含 `chat` 时提供。 */
  chatLive?: (sid: string) => PlusChatLive
  /** #121 会话动作（撤回 / 压缩 / 回滚 / 删轮）：真实连接仅在 `plus_caps.features` 含 `chat` 时提供；缺省时入口隐藏。 */
  chatAct?: PlusChatActApi
  /**
   * 电脑端是否声明 `rewind` 能力（`plus_caps.features`）：回滚面板与按轮删除（依赖 `rewind-list` 的轮次统计）
   * 只在为 true 时出现；只声明 `chat` 时菜单只留压缩 / 撤回。
   */
  chatRewind?: boolean
  /**
   * #121 阶段 2 插入消息退回（`plus_chat_returned`，一次性事件）：回合被停止 / 出错时未送达的插入合并后退回输入框。
   * 真实连接与 mock 都提供；旧电脑端没有这条帧、也不会调回调。
   */
  chatReturned?(cb: (ev: PlusChatReturned) => void): () => void
  /**
   * #203 思考块按需拉取：真实连接仅在 `plus_caps.features` 含 `thinking` 时提供（旧电脑端没有这条帧、
   * 也不会出占位块）；mock 直接按内存里的表回。缺省时占位块点开只能显示加载失败。
   */
  chatThinking?: PlusChatThinking
}

/** 页面之间的跳转由宿主给（原版 App 用导航栈，mock 用自己的状态）。 */
export interface PlusNav {
  openCard(id: string, tab?: string): void
  openBoard(): void
  openArchive(tab?: 'closed' | 'trash'): void
  openSettings(): void
  openModelSettings(): void
  openPreviews(): void
  back(): void
  /** 一次性结果提示：走原版 `store.toast`（顶部 `.toast`，2.6 秒消失；`ok=false` 为错误态）。 */
  toast(text: string, ok?: boolean): void
}

/* ───────── #121：流式草稿 / 待办 / 会话动作（`plus_chat_stream`、`plus_chat_todos`、`plus_chat_act`） ───────── */

import type { StreamDraft } from './features/chat/stream-draft'
export type { StreamDraft, DraftStep, ChatStreamDelta } from './features/chat/stream-draft'
export type { PlusChatAct, PlusChatActError, PlusChatActKey, PlusChatBgTask } from '../shared/remote-web-plus'
export type { WebNoticeCode } from '../shared/remote-web'

/**
 * 对话页上可发起的会话动作（`shared/remote-web-plus.ts` 的 `PlusChatAct`）：
 * 撤回 / 压缩 / 回滚 / 删轮 + 阶段 3 的 stop-subagent / reveal + #170 原型重试 `preview-retry`。
 * `preview-retry` 只由原型预览页的失败行发起，`id` = 清单项 `item.id`（`mobile` / `pc`）。
 */
export type PlusChatAction = PlusChatAct

/** 一次会话动作的结果：成功带电脑端回的 `data`（形状按 `k`），失败带错误码与可读文案 `message`。 */
export type PlusChatActOutcome =
  | { ok: true; k: PlusChatActKey; data: unknown }
  | { ok: false; error: PlusChatActError; message: string }

/**
 * #121 手机端会话动作（`plus_chat_act`）：真实连接按 sid 发帧并等 `plus_chat_act_result`（rid 关联）；
 * mock 直接走内存模拟。失败时 `message` 已按 `PlusChatActError` 翻成人话，界面原样提示并保持可重试。
 */
export interface PlusChatActApi {
  run(sid: string, act: PlusChatAction): Promise<PlusChatActOutcome>
}

/** #203 思考块按需拉取的结果（`plus_thinking`）：成功带全文；失败带错误码（`failed` = 断线 / 超时等本地原因）。 */
export type PlusThinkingOutcome =
  | { ok: true; text: string }
  | { ok: false; error: PlusThinkingError | 'failed'; message?: string }

/**
 * #203 拉一段思考块的全文（`plus_thinking`）：`sid` 是主会话或成员会话的 id，`src` / `id` 来自占位块
 * （`WebPart` 的 thinking 变体；`src` 缺省按 `'step'`）。真实连接按 rid 等头帧 + 分块，mock 直接查表。
 */
export type PlusChatThinking = (sid: string, src: WebPartSrc, id: string) => Promise<PlusThinkingOutcome>

/** #121 阶段 3 `plus_chat_bg` 帧：某会话后台任务的**整份快照**（全量替换，不做增量合并）。 */
export type PlusChatBgFrame = Extract<WebServerFrame, { t: 'plus_chat_bg' }>

/**
 * 当前会话的实时状态（`plus_chat_stream` + `plus_chat_todos` + `plus_chat_bg`）：
 * - `stream`：正在写的草稿（`mid` = 这一轮的 turnId；没有在用流式时缺省）；`rev` 单调，乱序 / 重复帧丢弃；
 * - `todos`：该会话的待办清单状态（整份替换；没有发过 `plus_chat_todos` 时缺省 = 未知，不显示胶囊）；
 * - `bg`：该会话的后台任务（`plus_chat_bg` 整份快照；电脑端没声明 `chat-bg` 能力 / 没收到过时缺省）。
 */
export interface PlusChatLive {
  /** 本会话当前的流式草稿（按 sid 取用）。 */
  stream?: StreamDraft
  /** 本会话的待办清单状态；`undefined` = 还没收到过。 */
  todos?: TodoState
  /** 本会话待送达的插入消息（`plus_chat_inserts` 整份快照）；`undefined` = 还没收到过，空数组 = 没有。 */
  inserts?: PendingInsertInfo[]
  /** 本会话的后台任务（`plus_chat_bg` 整份快照）；`undefined` = 没有 / 电脑端没声明 `chat-bg` 能力。 */
  bg?: PlusChatBgTask[]
}

/* ───────── #121 阶段 3：三种新消息块 / 交付物路径大小（`shared/remote-web.ts` 的 `WebPart` / `WebDelivered` 同批扩展） ───────── */

/**
 * 阶段 3 新增的三种消息块，直接取共享 `WebPart` 对应的分支（三种都带 `text`：旧手机走 `note` 兜底原样显示）：
 * - `compaction`：压缩提示。`steps` 有值 = 一轮进行中压缩（「此前 N 步已压缩为摘要」）；`first` = 较早的对话；
 *   都没有 = 两轮之间压缩（「以上对话已压缩为摘要」）。新手机用 `summary` / `steps` / `first` 自己拼，不拿 `text` 当摘要。
 * - `error`：请求失败，`text` 是原始 message。
 * - `notice`：回合终止说明，`text` 是电脑端算好的整句文案（`code` 见 `WebNoticeCode`，只用来定样式 / 图标）。
 */
export type PlusCompactionPart = Extract<WebPart, { k: 'compaction' }>
export type PlusErrorPart = Extract<WebPart, { k: 'error' }>
export type PlusNoticePart = Extract<WebPart, { k: 'notice' }>
export type PlusExtraPart = PlusCompactionPart | PlusErrorPart | PlusNoticePart

/** 交付物卡用的文件信息：共享 `WebDelivered`（阶段 3 起带可选 `path` / `size`，只对已交付文件下发）。 */
export type PlusDelivered = WebDelivered

/** #121 阶段 2 退回输入框的插入消息（`plus_chat_returned`）：正文已合并，附件只有文件名。 */
export interface PlusChatReturned {
  sid: string
  text: string
  attachments: string[]
}
