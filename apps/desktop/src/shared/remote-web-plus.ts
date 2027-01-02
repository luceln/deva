/**
 * 二开手机端接入后端的 plus 协议（从 `remote-web.ts` 拆出，原版文件只留 `WebClientFrame | PlusClientFrame`
 * 与 `WebServerFrame | PlusServerFrame` 两处接线，方便以后合并上游）。
 *
 * plus 帧全是可选的：电脑端在 `ok` 之后先发 `plus_caps` 声明自己支持哪些能力，手机端没收到它就知道对端还是
 * 旧版电脑。旧手机收到不认识的 `t` 直接忽略（`mobile/link.ts` 的 default 分支 + `App.tsx` 的 onFrame），
 * 所以 `WEB_PROTOCOL_VERSION` 不必动——升版本会逼所有旧手机重连、重扫码。
 *
 * 只依赖既有协议文件（board-protocol / chat-protocol / effort）与 `remote-web.ts` 里原版的 `WebMessage`
 * （`plus_member_history` 的 messages 就是它）；类型只读，编译后不产生运行时依赖。
 */
import type {
  BoardAdvanceGate,
  BoardCard,
  BoardCardCreate,
  BoardCardDetailPatch,
  BoardCardUpdate,
  BoardCloseoutLaunchResult,
  BoardCloseoutValues,
  BoardColumn,
  BoardCommentInput,
  BoardDecision,
  BoardDecisionInput,
  BoardDecisionStatusInput,
  BoardFeatureWriteAction,
  BoardMilestone,
  BoardProject,
  BoardProjectCreate,
  BoardProjectDeleteMode,
  BoardProjectUpdate,
  BoardVerificationCategory,
  BoardVerificationResult
} from './board-protocol'
import type {
  ChatResolveReqPayload,
  MemberRunStatus,
  PendingInsertInfo,
  ReqAdvanceBlock,
  ReqCardBlock,
  ReqCloseoutBlock,
  ReqDecisionBlock,
  ReqDraftBlock,
  ReqKnowledgeBlock,
  ReqResearchBlock,
  ResolveReqResult,
  RewindMode,
  TodoState
} from './chat-protocol'
import type { EffortLevel } from './effort'
import type { PreviewKind } from './previews'
import type { WebMessage, WebPartSrc } from './remote-web'
import type { UpdateMode, UpdateState } from './update'

/**
 * plus 扩展版本（二开手机端接入后端用，**不升** `WEB_PROTOCOL_VERSION`）。
 *
 * plus 帧全是可选的：电脑端在 `ok` 之后先发 `plus_caps` 声明自己支持哪些能力，手机端没收到它就知道对端还是
 * 旧版电脑。旧手机收到不认识的 `t` 直接忽略（`mobile/link.ts` 的 default 分支 + `App.tsx` 的 onFrame），
 * 所以协议版本不必动——升版本会逼所有旧手机重连、重扫码。
 */
export const PLUS_PROTOCOL_VERSION = 1

/** plus 扩展能力名：看板只读（`board`）、看板写操作（`board-write`，`plus_act`）、成员与成员会话（`members`）、待确认请求（`requests`）、模型设置与密钥（`models`）、消息显示档位（`display`）、远程更新（`update`）、原型预览清单（`preview`）、对话流式增量与待办（`chat`）、检查点回滚（`rewind`）、后台任务胶囊（`chat-bg`，`plus_chat_bg` 与 `plus_chat_act` 的 `stop-subagent`）、思考块按需拉取（`thinking`，`plus_thinking`）、质量护栏档位（`guard`，`plus_guard`）。 */
export type PlusFeature = 'board' | 'board-write' | 'members' | 'requests' | 'models' | 'display' | 'update' | 'preview' | 'chat' | 'rewind' | 'chat-bg' | 'thinking' | 'guard'

/**
 * #203 思考块按需拉取（`plus_thinking`）每块的字符上限：最坏 3 字节/字（中文）≈ 120KB UTF-8，
 * 密封后约 160KB，远小于中转 1MiB 的单帧上限（见 `secure.ts` 的出站兜底）。
 */
export const THINKING_CHUNK_CHARS = 40_000
/** #203 单个思考块的全文上限（字符）：再长手机也放不下，电脑端直接回 `too-large`，提示去电脑上看。 */
export const THINKING_MAX_CHARS = 2_000_000
/** `plus_thinking` 失败帧的错误码（手机端据此给提示 / 清缓存）。 */
export type PlusThinkingError = 'invalid' | 'not-found' | 'too-large' | 'error'

/**
 * 待确认请求的处置选择（`plus_resolve_req` 的 `choice`）：确认 / 驳回 / 先不动。
 * 选择与卡种无关，电脑端按卡的种类（边车 seed.kind）翻成 `chat:resolve-req` 的 decision
 * （B = create/dismiss、C = confirm/cancel、D = accept/reject、F = advance/hold、G = closeout/cancel、
 * H/I = accept/cancel），手机端不必自己记这张表，也不可能把 decision 送错卡种。
 */
export type PlusReqChoice = 'accept' | 'reject' | 'hold' | 'discuss'

/** 待确认请求块：会话需求卡的七种（B/C/D/F/G/H/I，直接复用 DisplayBlock 的 req* 分支类型）。 */
export type PlusRequestBlock =
  | ReqCardBlock
  | ReqDraftBlock
  | ReqDecisionBlock
  | ReqAdvanceBlock
  | ReqCloseoutBlock
  | ReqKnowledgeBlock
  | ReqResearchBlock

/**
 * 一条待确认请求：所在会话 + 需求卡块。手机端消费侧随后把 `mobile-plus/plus-types.ts` 的 PlusRequestBlock
 * 对齐到这里的七种（补 H/I 两种，correction 卡仍走它自己的轮询通道）。
 * `block.id` = 那条 tool_use 的 id（全端唯一），增量按它认：changed 整项覆盖、removed 给 id。
 */
export interface PlusRequest {
  sid: string
  block: PlusRequestBlock
}

/**
 * 测试门的只读上下文（看板快照 / 增量里按卡 id 给，仅配了测试命令的卡有）。
 * 判定本身由手机端用 `shared/board-gates.ts` 的 `evaluateTestGate` 算（与电脑端同一份口径），这里只给输入。
 */
export interface PlusBoardTestGate {
  /** 项目根当前的 HEAD sha；项目根不可用 / 不是 git 仓库时为 null。 */
  headSha: string | null
  /** 项目根是否可用（项目绑定了目录且目录存在）。false 时手机按「找不到项目根」显示。 */
  rootFound: boolean
}

/**
 * 手机端发来的看板写操作（`plus_act` 的 `act`）。一条 = 一次服务层调用，与 PC 的 `taskboard:*`
 * 通道一一对应（括号里是那条通道）；**只列后端真有的能力**，没有新造的动作。
 *
 * 身份恒为本机用户（`BOARD_HUMAN_CALLER`）：与 PC 看板 IPC 同一口径——人在手机上点的就是人做的；
 * 请求里不传 caller（那等于让手机自封身份）。
 */
export type PlusActRequest =
  /** 新建卡（`taskboard:create`）。creator 由电脑端填「本机用户」，不接受调用方指定。 */
  | { act: 'create'; input: Omit<BoardCardCreate, 'creator'> }
  /** 改卡协议字段（`taskboard:update`）：标题 / dragged / acceptance / owner / kind / 描述 / 优先级 / 标签等。 */
  | { act: 'update'; id: string; patch: Omit<BoardCardUpdate, 'id'> }
  /** 详情字段（`taskboard:save-detail`）：描述 / 优先级（null = 取消）/ 标签。 */
  | { act: 'save-detail'; id: string; patch: BoardCardDetailPatch }
  /** 草稿转正（`taskboard:confirm-draft`）：清 draft / dragged，列不动。 */
  | { act: 'confirm-draft'; id: string }
  /**
   * 换列（`taskboard:set-column`）：向前推进走 `advanceCard`（逐门复判，证据不齐整列拒绝），
   * 回退 / 取消 / 同列走 `setColumn`。`dragged` = 手工改列未确认（正常推进 false，手工拖拽 true）。
   */
  | { act: 'set-column'; id: string; column: BoardColumn; dragged?: boolean }
  /** 带缺口强推（`taskboard:advance-force`）：证据门没过也换列，缺口由电脑端写系统留痕。 */
  | { act: 'advance-force'; id: string; column: BoardColumn; dragged?: boolean }
  /** 移进回收站（`taskboard:remove`）。 */
  | { act: 'remove'; id: string }
  /** 从回收站恢复（`taskboard:restore-discarded`）。 */
  | { act: 'restore'; id: string }
  /** 已结项的卡重新打开（`taskboard:reopen`）。 */
  | { act: 'reopen'; id: string }
  /** 功能点局部写（`taskboard:feature-write`）：按 id 增 / 删 / 勾 / 改文本 / 改状态。 */
  | { act: 'feature-write'; id: string; action: BoardFeatureWriteAction }
  /** 工作项状态 / 搁置（`taskboard:child-state`）：`state` 与 `shelved` 只能给一个。 */
  | { act: 'child-state'; id: string; state?: BoardCard['childState']; shelved?: boolean }
  /** 挂到归类 / 移出归类（`taskboard:assign-child`）：`parentId` 为 null = 移出。 */
  | { act: 'assign-child'; id: string; parentId: string | null }
  /** 指派认领会话（`taskboard:claim`）。 */
  | { act: 'claim'; id: string; sessionId: string; sessionName?: string }
  /** 撤回认领（`taskboard:unclaim`）。 */
  | { act: 'unclaim'; id: string; sessionId: string }
  /** 写评论 / 回复（`taskboard:add-comment`）：`input.parentId` = 回复，`input.blocking` 只对一级有效。 */
  | { act: 'comment-add'; id: string; body: string; input?: Pick<BoardCommentInput, 'parentId' | 'blocking'> }
  /** 标记 / 取消「已解决」（`taskboard:set-comment-resolved`）。 */
  | { act: 'comment-resolve'; id: string; commentId: string; resolved: boolean }
  /** 切换「待处理 / 记录」（`taskboard:set-comment-blocking`，只有人能切）。 */
  | { act: 'comment-blocking'; id: string; commentId: string; blocking: boolean }
  /** 删评论（`taskboard:remove-comment`）：删一级会连回复一起删，回执带 `removed`。 */
  | { act: 'comment-remove'; id: string; commentId: string }
  /** 改决策状态（`taskboard:set-decision-status`）：确认 / 驳回 / 重新考虑 / 取代。 */
  | { act: 'decision-status'; id: string; decisionId: string; input: BoardDecisionStatusInput }
  /** 改决策层级（`taskboard:set-decision-stage`）。 */
  | { act: 'decision-stage'; id: string; decisionId: string; stage: BoardDecision['stage'] }
  /** 补 / 改驳回理由（`taskboard:set-decision-reject-reason`）。 */
  | { act: 'decision-reject-reason'; id: string; decisionId: string; reason: string }
  /** 删决策（`taskboard:remove-decision`）。 */
  | { act: 'decision-remove'; id: string; decisionId: string }
  /** 结项（`taskboard:closeout`）：先跑卡上的测试命令（测试门），再过结项门写 4 项与 closedAt。 */
  | { act: 'closeout'; id: string; values: BoardCloseoutValues }
  /**
   * 新增一条决策（`addDecision`）：手机人工发起。`status` 通常传 `proposed`（「提议」），人也能直接写 `confirmed`。
   * `decidedBy` 由电脑端按身份填（恒 `user`），请求里不接受（那是让手机自封身份）。
   */
  | { act: 'decision-add'; id: string; input: Omit<BoardDecisionInput, 'decidedBy'> }
  /** 记一次验收运行（`runVerification`）：同 `title` 视为同一用例的重跑，旧结论进 `history`；category / result 由服务层校验。 */
  | {
      act: 'verify'
      id: string
      input: {
        title: string
        category: BoardVerificationCategory
        result: BoardVerificationResult
        command?: string
        evidence?: string
      }
    }
  /** 记一条里程碑（`addMilestone`）：stage 六值之一；link.kind 只能是 `commit` 或 `cr`（#214 起 cr 可写）。 */
  | {
      act: 'milestone'
      id: string
      input: { stage: BoardMilestone['stage']; title: string; detail?: string; link?: BoardMilestone['link'] }
    }
  /**
   * 挂一个提交（与 `board_link_commit` 同源）：先 `resolveCommitChecked` 校验 sha（无工作区放行但注明「未校验」），
   * 再 `ensureTestCheck` 跑 #58 测试门（未过 / 超时 / 过期都不挂），最后 `addCommit` 落盘。sha 为 4-40 位十六进制。
   */
  | {
      act: 'commit-add'
      id: string
      sha: string
      message?: string
      author?: string
      package?: string
      additions?: number
      deletions?: number
    }
  /** 新建项目（`createProject`）：`input.name` 必填，`input.root` 可空（只记录、不探活）。 */
  | { act: 'project-create'; input: BoardProjectCreate }
  /** 改项目（`updateProject`）：改名 / 设根目录（`patch.name` / `patch.root`）。 */
  | { act: 'project-update'; id: string; patch: BoardProjectUpdate }
  /** 归档项目（`archiveProject`）：项目保留、卡一张不动，只是从列表收起。 */
  | { act: 'project-archive'; id: string }
  /** 恢复归档项目（`unarchiveProject`）。 */
  | { act: 'project-unarchive'; id: string }
  /** 删除项目（`deleteProject`）：`mode` 必填（`archive` 归档整个项目 / `move` 迁卡到 `moveTo` 后删）。 */
  | { act: 'project-delete'; id: string; mode: BoardProjectDeleteMode }

/**
 * `plus_act` 的回执：就是现有 `BoardWriteResult` / `BoardAdvanceResult` 的联合形状（值来自服务层
 * 函数的真实返回），只多两条通道字段：
 *  - `removed`：删评论时实际删掉的条数（含二级回复，同 `taskboard:remove-comment`）；
 *  - `reason: 'error'`：电脑端执行时抛了异常（不是入参问题，`message` 带原因）；入参不合法 /
 *    不认识的动作这类由电脑端判定的拒绝仍是 `invalid`。
 */
export type PlusActResult =
  | { ok: true; card: BoardCard | null; gates?: BoardAdvanceGate[]; forced?: boolean; removed?: number }
  | {
      ok: false
      reason: 'not-found' | 'invalid-target' | 'write-failed' | 'invalid' | 'forbidden' | 'conflict' | 'error'
      message?: string
      card?: BoardCard | null
      gates?: BoardAdvanceGate[]
      maxReachable?: BoardColumn | null
      removed?: number
    }

/**
 * 模型设置里的一个模型（config.json `models.providers[].models[]` 的投影）。
 * 字段与电脑端 `ModelDef` 同名同义；`contextWindow` / `maxOutput` 缺省 = 自动（见 shared/context.ts）。
 */
export interface PlusModelDef {
  id: string
  name: string
  enabled: boolean
  tags?: string[]
  contextWindow?: number
  maxOutput?: number
}

/**
 * 模型设置里的一个服务商（config.json `models.providers[]` 的投影）。
 *
 * ⚠️ **不含 `headers`**：自定义请求头可能带 Authorization / x-api-key 这类敏感值，不进协议、不下发。
 * 手机端改服务商时电脑端以磁盘上那份为底只覆盖手机给的字段，所以 headers 不会被抹掉。
 * `hasKey` 是布尔（已配置 / 未配置）；**不下发 `keyMasked`**——生成掩码要解密，等于把明文片段送到远端。
 */
export interface PlusProvider {
  id: string
  name: string
  kind: 'official' | 'custom'
  purpose: 'llm' | 'decision'
  adapter: 'anthropic' | 'openai' | 'responses' | 'jev'
  /** API 基础地址（电脑端 `apiHost`）。 */
  apiHost: string
  accent: string
  docUrl?: string
  enabled: boolean
  threshold?: number
  models: PlusModelDef[]
  /** 是否已配置密钥（布尔；明文永不出主进程）。 */
  hasKey: boolean
}

/** 手机端改服务商时能给的字段（没给的沿用电脑端那份；`headers` 等不在协议里，原样保留）。 */
export interface PlusProviderInput {
  id: string
  name?: string
  kind?: 'official' | 'custom'
  purpose?: 'llm' | 'decision'
  adapter?: 'anthropic' | 'openai' | 'responses' | 'jev'
  apiHost?: string
  enabled?: boolean
  threshold?: number
  docUrl?: string
  accent?: string
}

/**
 * 手机端增 / 改一个模型（`model.save`）。`contextWindow` / `maxOutput` 给 `null` = 清除该覆盖（恢复自动），
 * 不给 = 不动原值（新增时即自动）。id 允许含冒号（外部写入的模型 id 会带），只要求非空。
 */
export interface PlusModelInput {
  id: string
  name?: string
  enabled?: boolean
  tags?: string[]
  contextWindow?: number | null
  maxOutput?: number | null
}

/**
 * 手机端发来的模型设置写操作（`plus_models_act` 的 `act`）。一条 = 一次服务层调用，与 PC 的
 * `config:set` / `secrets:set` / `secrets:delete` 一一对应（括号里是那条通道）；没有新造的动作。
 *  - provider.save → `config:set`（`mergeModelsPatch` + `setConfig`；同 id 覆盖、新 id 追加）
 *  - provider.remove → `config:set`（带 `removedProviders` 声明删除）+ `deleteSecret`（同 PC 的 removeProvider）
 *  - model.save / model.remove → `config:set`（模型逐条合并，删除靠 `removedModels` 声明）
 *  - secret.set → `secrets.ts` 的 `setSecret`（空串 / 全空白 = 不修改，同 PC）
 *  - secret.delete → `secrets.ts` 的 `deleteSecret`
 */
export type PlusModelsAct =
  /** 新增或修改一个服务商（按 id upsert）：已存在只覆盖给出的字段，不存在则按给出字段新建。 */
  | { op: 'provider.save'; provider: PlusProviderInput }
  /** 删除服务商（连同它的密钥；官方预置服务商删掉后电脑端载入时会按预置复位，同 PC）。 */
  | { op: 'provider.remove'; id: string }
  /** 增 / 改模型（按 id upsert 进该服务商的 models；新增模型时自动启用该服务商，同 PC 的 addModels）。 */
  | { op: 'model.save'; providerId: string; models: PlusModelInput[] }
  /** 删模型（按 id 从该服务商的 models 里去掉）。 */
  | { op: 'model.remove'; providerId: string; modelIds: string[] }
  /** 设置 / 覆盖密钥（空 / 全空白 = 不修改；覆盖后自动启用该服务商，同 PC 的 setApiKey）。 */
  | { op: 'secret.set'; providerId: string; key: string }
  /** 删除密钥（不动启用态；幂等）。 */
  | { op: 'secret.delete'; providerId: string }

/** `plus_models_act` 的拒绝原因。 */
export type PlusModelsError =
  /** 不认识的操作 / 形状不对。 */
  | 'bad-action'
  /** 服务商 / 模型不存在。 */
  | 'not-found'
  /** 入参校验不过（id 为空、地址非法、适配器不认识…）。 */
  | 'invalid'
  /** 本机没有可用的加密存储（Linux 缺 libsecret 等），密钥写不进去。 */
  | 'unavailable'
  /** 密钥库文件读不出来（损坏 / 被占用），写会覆盖掉还能救的内容，拒绝。 */
  | 'store-unreadable'
  /** 电脑端正在导入配置（`isConfigHeld`），此刻不收写。 */
  | 'busy'
  /** 落盘失败。 */
  | 'write-failed'
  /** 执行时抛了异常（`message` 带原因）。 */
  | 'error'

/**
 * `plus_models_act` 的回执（只回发起连接，rid 原样带回）。
 * 成功时只带「密钥操作的结果」（`hasKey` 布尔 / `available`），**不含任何密钥内容**；
 * 服务商与模型的变更由随后的 `plus_models_delta` 统一下发。
 */
export type PlusModelsActResult =
  | { ok: true; hasKey?: boolean; available?: boolean }
  | { ok: false; error: PlusModelsError; message?: string }

/**
 * 消息显示档位（#137，`config.json` 顶层 `display.messageLevel`）。一个电脑一个值，所有连接手机共用。
 * 与手机端 `MsgLevel`、PC 端 `PhoneRelaySection` 同一套取值：精简 / 不显示工具调用 / 不展示思考 / 全部消息。
 * 注意：档位只决定「哪一类过程块不发」，投影过滤依赖 #121 的思考/工具明细帧，本轮只做设置与同步。
 */
export type MessageLevel = 'brief' | 'noTools' | 'noThink' | 'all'

/** 受显示档位控制的过程块种类：`thinking` = 思考过程块（#121），`tool` = 工具调用块。 */
export type ProcessPartKind = 'thinking' | 'tool'

/**
 * 「显示档位 → 过程块可见性」的**唯一判定**（#137 / #121）：主进程历史投影（`main/services/remote/web/views.ts`）
 * 与手机端折叠块（`mobile-plus` 的 display-level）共用这一处，别两边各写一套 `level === …`。
 * 四档：`brief` 全藏；`noTools` 只留思考；`noThink` 只留工具调用；`all` 都留。
 */
export function partVisible(level: MessageLevel, kind: ProcessPartKind): boolean {
  if (kind === 'thinking') return level === 'noTools' || level === 'all'
  return level === 'noThink' || level === 'all'
}

/**
 * 质量护栏档位（#165 尾巴，`config.json` 的 `antiHandroll.level`）。值域与主进程
 * `main/services/quality-guard.ts` 的 `GuardLevel` 同一份（那边从这里取，别再声明第二份）：
 * `off` 全关 / `standard` 全开 / `strict` 加严；缺省 / 非法 / 读配置失败一律按 `off`。
 * 手机端看板推进门 / 结项门的 `GateOpts` 按它换算（`on = level !== 'off'`，与 `gateOpts()` 同一条规则）。
 */
export type GuardLevel = 'off' | 'standard' | 'strict'

/** 手机端发来的档位写操作（`plus_display_act` 的 `act`）。 */
export type PlusDisplayAct = { op: 'set'; level: MessageLevel }

/** `plus_display_act` 的拒绝原因。 */
export type PlusDisplayError =
  /** 不认识的操作 / 形状不对。 */
  | 'bad-action'
  /** 档位取值不合法。 */
  | 'invalid'
  /** 电脑端正在导入配置（`isConfigHeld`），此刻不收写。 */
  | 'busy'
  /** 落盘失败。 */
  | 'write-failed'
  /** 执行时抛了异常（`message` 带原因）。 */
  | 'error'

/**
 * `plus_display_act` 的回执（只回发起连接，rid 原样带回）：成功带回写入后的档位。
 * 变更本身由随后的 `plus_display_delta` 广播给所有已认证连接。
 */
export type PlusDisplayActResult =
  | { ok: true; level: MessageLevel }
  | { ok: false; error: PlusDisplayError; message?: string }

/* ───────────── 远程更新（#140，`plus_update` / `plus_update_act`）───────────── */

/** 手机端发起的更新操作（`plus_update_act` 的 `op`）：检查 / 下载 / 重启并安装 / 取消下载 / 切「接收预览版更新」（#155 / #285）。 */
export type PlusUpdateOp = 'check' | 'download' | 'install' | 'cancel' | 'set-accept-preview'

/** `plus_update_act` 的回执（只回发起连接，rid 原样带回）。error 含义：bad-op = 不认识的 op；invalid = 入参形状不对
 * （如 set-accept-preview 的 acceptPreview 不是布尔）；busy = 当前 phase 不接受这个操作（与 updater 的守卫同源）；
 * unsupported = 当前安装方式不支持应用内下载；error = 执行时抛了异常或写设置失败（`message` 带原因）。 */
export type PlusUpdateActResult =
  | { ok: true }
  | { ok: false; error: 'bad-op' | 'invalid' | 'busy' | 'unsupported' | 'error'; message?: string }

/**
 * 成员的一次最近交差（同电脑端 `MemberRef.last`，status 与 `MemberRunStatus` 同一组）。
 * 不放结论原文：那是成员会话里的消息，要看全文进成员会话（`plus_member_session`）。
 */
export interface PlusMemberLast {
  task?: string
  status: MemberRunStatus
  at: number
}

/** 成员运行态：空闲 / 正在跑回合 / 停下等用户处理。 */
export type PlusMemberState = 'idle' | 'working' | 'waiting-user'

/** 在等用户处理什么：回答问题 / 批准计划 / 选择文件夹 / 确认提议派发。 */
export type PlusMemberWait = 'ask' | 'plan' | 'mount' | 'dispatch'

/** 成员运行态（与电脑端 MemberBar 同一优先级：在等你处理时不再显示工作中）。 */
export interface PlusMemberRuntime {
  state: PlusMemberState
  /** working：这一轮开始的时刻（毫秒），手机据此显示已用时长。 */
  since?: number
  /** working / waiting-user：当前任务标题（名单上的 task）。 */
  task?: string
  /** waiting-user：在等用户做什么。 */
  wait?: PlusMemberWait
}

/**
 * 成员（主对话名单里的一项）与它的运行态。`id` = 成员会话 id（头像种子、`runtime` 的键，也是 `plus_member_session` 的 memberId）。
 * 字段与电脑端 `MemberRef` 同名同义；已移除的成员也在名单里（带 `removed`，会话保留，仍可看历史）。
 */
export interface PlusMemberEntry {
  id: string
  /** 所属主对话（成员会话的返回目标）。 */
  parentSid: string
  parentName: string
  name: string
  duty?: string
  /** 来源：主智能体创建 / 用户 @ 加入的角色（mention 用角色本身的头像）。 */
  origin: 'created' | 'mention'
  personaId: string
  /** 创建时存下的头像形状（同 `MemberRef.shape`；老成员没有，手机按旧取法现算）。 */
  shape?: string
  /** 当前任务标题（最近派来的，或在成员会话里直接交代的那句）。 */
  task?: string
  last?: PlusMemberLast
  /** 已从名单移除：不再派任务，成员会话保留（手机按需隐藏或标「已移除」）。 */
  removed?: true
  runtime: PlusMemberRuntime
}

/** 手机端 → 电脑端的 plus 扩展帧（全部可选；定义见上）。 */
export type PlusClientFrame =
  /** plus 扩展：要一份看板只读快照（电脑端回 plus_board 头 + plus_board_chunk 分批；rid 原样带回）。 */
  | { t: 'plus_board'; rid?: string }
  /**
   * plus 扩展：对看板发起一次写操作（rid 由手机端生成，电脑端用 `plus_act_result` 原样带回）。
   * 电脑端走与 PC 看板 IPC（`board-ipc.ts`）相同的服务层函数：推进门 / 测试门在电脑端复判，
   * 强推的系统留痕由电脑端写；写成功后看板增量由 `plus_board_delta` 统一下发，不另推。
   */
  | { t: 'plus_act'; rid: string; act: PlusActRequest }
  /**
   * plus 扩展：取某个成员会话的消息（memberId = 成员条目的 id，即成员会话 id）。
   * before = 往前翻页；缺省取最新一页，同时表示正看着这个成员会话——之后进行中的新内容电脑直接推来
   * （plus_member_history 带 live）。不是成员会话 / 不存在时回现有的 err/gone。
   */
  | { t: 'plus_member_session'; memberId: string; before?: number; limit?: number }
  /**
   * plus 扩展：处置一条待确认请求（走与 `chat:resolve-req` 同一个服务层入口 `resolveReqWithTestGate`：
   * 校验 / 锁 / 幂等 / 结项测试门预跑都在电脑端，手机端不绕过）。
   * sid = 请求所在会话，reqId = 卡块 id（tool_use id），choice 见 PlusReqChoice，payload 同 `ChatResolveReqPayload`
   * （结项卡的分组终稿、D 驳回理由等才需要）。电脑端用 `plus_resolve_req_result` 原样带回 rid。
   */
  | {
      t: 'plus_resolve_req'
      rid: string
      sid: string
      reqId: string
      choice: PlusReqChoice
      payload?: ChatResolveReqPayload
    }
  /**
   * plus 扩展：从看板卡发起结项对话（同 PC 的 `taskboard:launch-closeout` → `launchCloseoutConversation`）。
   * 回执 `plus_closeout_launch_result` 的 result 是它的真实返回（ok + sessionId + created，或 ok:false + reason），
   * 手机端据此切到对应会话。
   */
  | { t: 'plus_closeout_launch'; rid: string; cardId: string }
  /** plus 扩展：要一份模型设置快照（电脑端回 `plus_models`；rid 原样带回）。hello / refresh 也会自动推。 */
  | { t: 'plus_models'; rid?: string }
  /**
   * plus 扩展：对模型设置发起一次写操作（rid 由手机端生成，电脑端用 `plus_models_act_result` 原样带回）。
   * 走与 PC 的 `config:set` / `secrets:set` / `secrets:delete` 同一服务层函数；写成功后电脑端把变更广播成
   * `plus_models_delta` 给所有已认证连接。
   */
  | { t: 'plus_models_act'; rid: string; act: PlusModelsAct }
  /** plus 扩展：要一份消息显示档位快照（电脑端回 `plus_display`；rid 原样带回）。hello / refresh 也会自动推。 */
  | { t: 'plus_display'; rid?: string }
  /**
   * plus 扩展（#165 尾巴）：要一份质量护栏档位快照（电脑端回 `plus_guard`；rid 原样带回）。
   * hello / refresh 也会自动推；只读，没有对应的写操作帧（档位只在电脑端设置页改）。
   */
  | { t: 'plus_guard'; rid?: string }
  /**
   * plus 扩展：设置消息显示档位（rid 由手机端生成，电脑端用 `plus_display_act_result` 原样带回）。
   * 走与 PC 的 `config:set` 同一服务层函数（`setConfigDetailed`），写成功后电脑端把新值广播成
   * `plus_display_delta` 给所有已认证连接，并 `publishConfigChanged({ keys: ['display'] })` 让 PC 渲染层刷新。
   */
  | { t: 'plus_display_act'; rid: string; act: PlusDisplayAct }
  /**
   * plus 扩展：远程更新操作（#140）：check = 检查更新；download = 应用内下载（仅 installMode === 'auto'）；
   * install = 重启并安装（仅 phase === 'downloaded'）；set-accept-preview = 切「接收预览版更新」（#155，该 op
   * 必须带布尔 `acceptPreview`，缺 / 非布尔回 invalid、不写设置；其余 op 不带）。电脑端用 `plus_update_act_result` 原样带回 rid。
   */
  | { t: 'plus_update_act'; rid: string; op: PlusUpdateOp; acceptPreview?: boolean }
  /**
   * plus 扩展（#121）：对一个会话发起动作（撤回 / 压缩 / 回滚列预览与应用撤销 / 删轮），请求-响应式：
   * 电脑端走与桌面同一条服务层入口（锁 / 闸门一视同仁），只回发起连接一条 `plus_chat_act_result`（rid 原样带回）。
   * act 见 `PlusChatAct`。sid = 目标会话（成员会话同样可用）。
   */
  | { t: 'plus_chat_act'; rid: string; sid: string; act: PlusChatAct }
  /**
   * #203 plus 扩展：拉一段思考块的全文（`WebPart` 的 thinking 占位块带 `src` / `id` / `chars`）。
   * `sid` 是主会话或成员会话的 id；`src` 缺省按 `'step'`；`id` 是占位块里的稳定键。
   * 电脑端回一条 `plus_thinking` 头帧（放得下就带全文 `chunks: 0`，否则随后按 i 升序发 `chunks` 条
   * `plus_thinking_chunk`），或一条 `ok: false` 的 `plus_thinking` 失败帧。只读，不改会话历史。
   */
  | { t: 'plus_thinking'; rid: string; sid: string; src?: WebPartSrc; id: string }

/** 电脑端 → 手机端的 plus 扩展帧（全部可选；定义见上）。 */
export type PlusServerFrame =
  /*
   * ───────── plus 扩展帧（二开手机端接入后端，全部可选，见 PLUS_PROTOCOL_VERSION）─────────
   * 电脑端连上后先发 plus_caps 声明能力，再推看板只读快照；之后看板有变化只推增量。
   * 旧手机收到这些帧直接忽略，不影响原版功能。
   */
  /** 能力声明（hello 成功后紧跟 ok 发出；refresh 时重发）：v = plus 扩展版本；features = 本端支持的 plus 能力。 */
  | { t: 'plus_caps'; v: number; features: PlusFeature[] }
  /**
   * 看板只读快照头：随后按 i 升序到达 chunks 个 plus_board_chunk（同一 rev），全部收齐才是完整快照。
   * rev 单调递增，客户端只接受比手上更新的 rev（乱序 / 重复到达的旧快照直接丢掉）。
   * projects 含已归档；cards 含已结项与回收站（客户端按 closedAt / discardedAt 自己分）；
   * testGate 只给配了测试命令的卡（没配的不出现）。
   */
  | {
      t: 'plus_board'
      rid?: string
      rev: number
      projects: BoardProject[]
      total: number
      chunks: number
      testGate: Record<string, PlusBoardTestGate>
    }
  /** 看板快照的一批卡：i 从 0 起，与头帧同 rev。 */
  | { t: 'plus_board_chunk'; rev: number; i: number; cards: BoardCard[] }
  /**
   * 看板增量（只在客户端已有一份快照之后发）：changed 按 id 整张覆盖，removed = 已不存在的卡 id；
   * projects / testGate 是全量（很小，直接替换）。rev 比手上大才应用。
   */
  | {
      t: 'plus_board_delta'
      rev: number
      projects: BoardProject[]
      changed: BoardCard[]
      removed: string[]
      testGate: Record<string, PlusBoardTestGate>
    }
  /**
   * `plus_act` 的回执（只回给发起这次操作的那条连接，rid 原样带回）。
   * `result` 就是服务层的 `BoardWriteResult` / `BoardAdvanceResult`（见 `PlusActResult`）：
   * `ok:false` 时看 `reason` 与 `message`，`write-failed` 带 `card`（内存已改、盘没写成）。
   */
  | { t: 'plus_act_result'; rid: string; result: PlusActResult }
  /**
   * 成员列表快照（hello / refresh 后紧跟看板快照发出）：所有主对话的成员（含已移除的）与当前运行态。
   * rev 单调递增，客户端只接受比手上更新的 rev。
   */
  | { t: 'plus_members'; rev: number; members: PlusMemberEntry[] }
  /**
   * 成员增量：changed 按 id 整项覆盖（成员信息或运行态变了）；gone = 整项已不存在（主对话被删）的成员 id。
   * 被移除的成员（removed: true）不是 gone——条目还在，会话历史仍可看。rev 比手上大才应用。
   */
  | { t: 'plus_members_delta'; rev: number; changed: PlusMemberEntry[]; gone: string[] }
  /**
   * 成员会话的一段消息（与 history 同形、同用 WebMessage）：memberId = 成员条目的 id；
   * 分页（start / end / total / before / limit）与主对话 history 同一口径；live = 进行中电脑主动推来的这一轮
   * （从它的用户消息起，接不上手机已有的那段就丢掉，同 history 的 live）。
   */
  | {
      t: 'plus_member_history'
      memberId: string
      messages: WebMessage[]
      start: number
      end: number
      total: number
      live?: true
    }
  /**
   * 待确认请求快照（hello / refresh 后紧跟成员快照发出）：当前待用户确认的会话需求卡（B/C/D/F/G/H/I）。
   * rev 单调递增，客户端只接受比手上更新的 rev；顺序 = 会话列表顺序（updatedAt 倒序）× 会话内消息先后。
   */
  | { t: 'plus_requests'; rev: number; requests: PlusRequest[] }
  /**
   * 待确认请求增量：changed 按 block.id 整项覆盖（新增 / 内容或状态变了）；removed = 已不在待确认里的 block.id。
   * rev 比手上大才应用。
   */
  | { t: 'plus_requests_delta'; rev: number; changed: PlusRequest[]; removed: string[] }
  /** `plus_resolve_req` 的回执（只回发起连接，rid 原样带回）：result 就是 `chat:resolve-req` 的 ResolveReqResult。 */
  | { t: 'plus_resolve_req_result'; rid: string; result: ResolveReqResult }
  /**
   * `plus_closeout_launch` 的回执（只回发起连接，rid 原样带回）：result 就是 `launchCloseoutConversation`
   * 的真实返回（`BoardCloseoutLaunchResult`：ok + sessionId + created，或 ok:false + reason + message）。
   */
  | { t: 'plus_closeout_launch_result'; rid: string; result: BoardCloseoutLaunchResult }
  /**
   * 模型设置快照（hello / refresh 后紧跟待确认请求快照发出）：服务商列表（含模型与 `hasKey` 布尔）、
   * 最近使用的模型与推理档、本机加密存储是否可用。**不含任何密钥明文、掩码或自定义请求头**。
   * rev 单调递增，客户端只接受比手上更新的 rev。
   */
  | {
      t: 'plus_models'
      rid?: string
      rev: number
      providers: PlusProvider[]
      activeModelId: string | null
      activeEffort: EffortLevel
      secretsAvailable: boolean
    }
  /**
   * 模型设置增量：changed 按 id 整项覆盖（服务商 / 模型 / 密钥有无变了）；removed = 已删除的服务商 id；
   * activeModelId / activeEffort / secretsAvailable 是全量（很小，直接替换）。rev 比手上大才应用。
   */
  | {
      t: 'plus_models_delta'
      rev: number
      changed: PlusProvider[]
      removed: string[]
      activeModelId: string | null
      activeEffort: EffortLevel
      secretsAvailable: boolean
    }
  /** `plus_models_act` 的回执（只回发起连接，rid 原样带回）：成功只带 hasKey / available，绝不含密钥内容。 */
  | { t: 'plus_models_act_result'; rid: string; result: PlusModelsActResult }
  /**
   * 消息显示档位快照（hello / refresh 后发出；`plus_display` 请求时也回）：一个电脑一个值。
   * rev 单调递增，客户端只接受比手上更新的 rev。
   */
  | { t: 'plus_display'; rid?: string; rev: number; level: MessageLevel }
  /** 消息显示档位增量（只在客户端已有一份快照之后发）：level 是全量，直接替换。rev 比手上大才应用。 */
  | { t: 'plus_display_delta'; rev: number; level: MessageLevel }
  /** `plus_display_act` 的回执（只回发起连接，rid 原样带回）：成功带回写入后的档位。 */
  | { t: 'plus_display_act_result'; rid: string; result: PlusDisplayActResult }
  /**
   * 质量护栏档位快照（#165 尾巴；hello / refresh 后发出，`plus_guard` 请求时也回）：一个电脑一个值。
   * `level` 就是 `config.json` 的 `antiHandroll.level`（`GuardLevel`，缺省 / 非法按 `off`）。
   * rev 单调递增，客户端只接受比手上更新的 rev。
   */
  | { t: 'plus_guard'; rid?: string; rev: number; level: GuardLevel }
  /** 质量护栏档位增量（只在客户端已有一份快照之后发）：level 是全量，直接替换。rev 比手上大才应用。 */
  | { t: 'plus_guard_delta'; rev: number; level: GuardLevel }
  /**
   * 更新状态快照 / 增量（#140，同型）：hello / refresh 后发快照，之后状态变了只发增量。
   * rev 单调递增，客户端只接受比手上更新的 rev；version / installMode 进程内恒定，增量只跟 state。
   */
  | { t: 'plus_update'; rid?: string; rev: number; version: string; installMode: UpdateMode; state: UpdateState }
  /** `plus_update_act` 的回执（只回发起连接，rid 原样带回）。 */
  | { t: 'plus_update_act_result'; rid: string; result: PlusUpdateActResult }
  /**
   * 原型清单帧（#138 阶段 4 手机端消费）：hello / refresh 后紧跟 `plus_caps` 发出，之后清单变化时重发。
   * **首帧必须带当前全量 `items`（空清单发 `[]`）**，手机端整份替换，断线重连才不会残留旧清单或堆重复条目。
   * `k: 'list'` 是目前唯一的清单形状；`rev` 可选、单调递增，客户端只接受比手上更新的 rev（不带 rev 时总是应用）。
   * `status: 'ready'` 的项带打开定位 `sid` + `tool` + `index`（与 `WebDelivered` 同口径），手机端据此走既有
   * `Link.file` 拉 gz + `srcdoc` 预览，不自己拼路径；`building` 显示进行中；`failed` 显示 `error` 文案。
   */
  | { t: 'plus_preview'; k: 'list'; rev?: number; items: PlusPreviewItem[] }
  /**
   * 对话流式增量（#121）：只发给正看着这个会话的连接（`conn.viewing === sid`），不按档位过滤——档位只决定
   * 历史消息里带不带过程块，正在发生的这一轮一律给。**判别字段是 `k`**（与 `plus_preview` 的 `k: 'list'`、
   * `plus_chat_act` 的 `k` 同一命名，不用 `kind`）。`mid` = 这一轮的 `turnId`（同一轮所有增量共用一个 mid，
   * 手机按它归并成一条正在写的消息；收尾时由 `history` / `plus_member_history` 的 live 帧整轮替换，故 mid
   * 不需要等于历史消息 id）；`rev` 整数单调，客户端只接受比手上更大的 rev；`reset` = 这一轮被重置（清空重来）。
   * `text` / `think` 是正文 / 思考增量（节流合并，对齐电脑端 250ms）；`tool` 是该步工具调用的整帧（running→ok/error）。
   * **终态不新增 done 帧**：收尾沿用既有 `history` / `plus_member_history` 的 live 帧；适配器推 live 帧前
   * 先 flush 未发增量（见 `chat-stream.ts` 契约），该步已含在 live 帧里的尾量不会在其后再补发一帧；但多步回合里
   * `onStepSaved` 每步落盘都推整轮 live 帧（`mid` 整轮固定为 `turnId`），live 帧之后仍会有下一步 / 工具结果的
   * 同 `mid` 增量帧，消费端按「live 整轮替换、其后的 delta 追加」处理。
   */
  | {
      t: 'plus_chat_stream'
      sid: string
      mid: string
      rev: number
      k: 'delta'
      text?: string
      think?: string
      tool?: PlusChatStreamTool
      reset?: true
    }
  /** 某会话待办清单状态（#121）：状态变化才发（整份替换 `state`，不按档位过滤）。 */
  | { t: 'plus_chat_todos'; sid: string; state: TodoState }
  /**
   * 某会话的后台任务（#121 阶段 3）：**整份快照**（`list` 为空数组 = 没有后台任务），任务名单 / 步骤变化才发
   * （指纹去重），打开会话 / 重连拉历史时随最新一页补发。没有 `k`、没有 `rev`——与 `plus_chat_todos` 同一口径。
   * 含正在运行的（`running: true`，带当前步骤 `step`）与本会话已结束的（`running: false`）。
   * 能力位 `chat-bg` 由电脑端在 `plus_caps` 里声明（单向，与其余 plus 帧同一惯例）：旧手机忽略不认识的帧，
   * 新手机按收到的 `plus_caps` 判断收不收；不设手机→电脑端的能力声明帧。
   */
  | { t: 'plus_chat_bg'; sid: string; list: PlusChatBgTask[] }
  /**
   * 某会话待送达的插入消息（#121 阶段 2，输入框能力）：**整份快照**（`pending` 为空数组 = 没有待送达），
   * 内容变化才发（指纹去重），打开会话 / 重连拉历史时随最新一页补发。没有 `k`、没有 `rev`——与 `plus_chat_todos`
   * 同一口径。`pending` 复用 `shared/chat-protocol.ts` 的 `PendingInsertInfo`（text + 附件名）。
   */
  | { t: 'plus_chat_inserts'; sid: string; pending: PendingInsertInfo[] }
  /**
   * 回合被停止 / 出错时未送达的插入退回输入框（#121 阶段 2）：**一次性事件**，只发正看着该会话的连接
   * （`viewersOf(sid)`），不进快照、重连不重放。`text` 是这些插入合并后的正文，`attachments` 是附件名。
   */
  | { t: 'plus_chat_returned'; sid: string; text: string; attachments: string[] }
  /** `plus_chat_act` 的回执（只回发起连接，rid 原样带回）：成功回显动作键 `k` + data；失败带错误码与可读 message。 */
  | { t: 'plus_chat_act_result'; rid: string; ok: true; k: PlusChatActKey; data: unknown }
  | { t: 'plus_chat_act_result'; rid: string; ok: false; error: PlusChatActError; message?: string }
  /**
   * #203 `plus_thinking` 的头帧（只回发起连接，rid 原样带回）：`chars` = 全文长度。
   * 放得下（≤ `THINKING_CHUNK_CHARS`）就直接带 `text` 且 `chunks: 0`；否则 `chunks > 0`，
   * 随后按 i 升序到达 `chunks` 条 `plus_thinking_chunk`，全部收齐拼起来才是全文。
   */
  | { t: 'plus_thinking'; rid: string; ok: true; chars: number; chunks: number; text?: string }
  | { t: 'plus_thinking'; rid: string; ok: false; error: PlusThinkingError; message?: string }
  /** #203 思考块的一块：`i` 从 0 起，与头帧同 rid，每块不超过 `THINKING_CHUNK_CHARS` 字符。 */
  | { t: 'plus_thinking_chunk'; rid: string; i: number; text: string }

/**
 * 原型清单里的一项（#138 阶段 4）：`status` 三态 + `updatedAt`；`ready` 时附打开定位。
 * 打开定位沿用 `WebDelivered` 的 `sid` + `tool` + `index` 三元组（电脑端指定，手机端只读不拼路径），
 * `kind` 区分手机/PC 原型（决定用 `PreviewFrame` 还是 `pc-preview` 渲染），与 `shared/previews.ts` 的 `PreviewKind` 一致。
 */
export interface PlusPreviewItem {
  id: string
  title: string
  status: 'building' | 'ready' | 'failed'
  updatedAt: number
  /** `failed` 时的错误文案（主进程给，手机端直接展示，不白屏）。 */
  error?: string
  /** `ready` 时的打开定位：所属会话 + 交付文件位置。缺任一项则手机端只能提示「在电脑上查看」。 */
  sid?: string
  tool?: string
  index?: number
  kind?: PreviewKind
}

/* ───────── #121：对话流式增量 / 待办 / 会话动作 的细分类型 ───────── */

/** 流式增量里的一个工具调用步（#121）：`args` 与状态摘要随 `tool_call` / `tool_result` 更新。 */
export interface PlusChatStreamTool {
  id: string
  name: string
  args: unknown
  status: 'running' | 'ok' | 'error'
  summary?: string
  command?: string
}

/**
 * 后台任务快照里的一项（#121 阶段 3，`plus_chat_bg`）：某会话的一个后台子智能体（数据源同电脑端 Task 卡：
 * `backgroundSubagents` 运行表 + 会话 `background` 边车，`running` 取运行表的实时状态）。
 * - `id` = 开出它的那次调用 id（即 Task 卡 id），也是 `stop-subagent` 的定位键；
 * - `agent` = 子智能体类型名（`General` / `Explore` …，同 Task 卡的显示名）；
 * - `title` = 任务标题（派发时的 `description`，没有则回落 `agent`）；
 * - `step` = 当前这一步在做什么（只在运行中给：有命令给命令，否则「工具名 + 文件路径」；缺省 = 没有步骤说明）。
 */
export interface PlusChatBgTask {
  id: string
  agent: string
  title: string
  running: boolean
  step?: string
}

/** 从工具入参里取展示用命令（`args.command`）：非空字符串才给、原样不截断。主进程两处共用（`views.ts` 历史工具块 / `chat-stream.ts` 流式 tool 帧），口径单源。 */
export function toolCommandOf(args: unknown): string | undefined {
  if (!args || typeof args !== 'object') return undefined
  const c = (args as { command?: unknown }).command
  return typeof c === 'string' && c.trim() ? c : undefined
}

/**
 * #203 工具块展开后的正文（`$ 完整命令` + 摘要；没有命令就只给摘要）：主进程按它算占位块的 `chars`、
 * 拉取帧（`plus_thinking` 的 `src: 'tool'`）按它回全文，手机端内联路径也照它拼，口径单源。
 */
export function toolBodyText(command?: string, summary?: string): string {
  const out = summary ?? ''
  if (!command) return out
  return out ? `$ ${command}\n${out}` : `$ ${command}`
}

/**
 * `plus_chat_act` 的动作（#121）：与电脑端会话动作一一对应，`k` 是动作键。
 * 回滚相关复用 `shared/chat-protocol.ts` 的类型（`RewindMode`），不另造字段。
 * 阶段 3 两动作：
 * - `stop-subagent`：停掉某个后台子智能体（`id` = `plus_chat_bg` 快照里的任务 id，同电脑端 `chat:stop-subagent`）；
 *   找不到 / 已结束回 `not-found`，缺 `id` 回 `invalid`；
 * - `reveal`：在电脑上显示交付物（`tool` + `index` = 该交付物卡的 `WebDelivered.tool` / `.index`，同 `deliverables:reveal`）；
 *   载荷缺字段 / 没有可用 path 的旧交付物回 `invalid`，目标对不上（无此调用 / 无此序号 / 文件不在磁盘上）回 `not-found`。
 * - `preview-retry`（#170）：重新登记一份原型预览，`id` = 预览 id（`mobile` | `pc`，同 `PlusPreviewItem.id`）。
 *   成功回 `{ ok: true, k: 'preview-retry', data }`，`data` = `{ ok: boolean; error?: string; message?: string }`：
 *   `ok:false` 时 `error` 是原因码（如 `not-built` / `write-failed`），`message` 可直接展示给用户；
 *   id 不认回帧级 `invalid`、会话不存在回 `not-found`。不新开 plus 能力名：`chat` 已覆盖本动作
 *   （手机端拿不到 `chat` 能力时不会发它）。
 */
export type PlusChatAct =
  | { k: 'withdraw' }
  | { k: 'compact' }
  | { k: 'rewind-list' }
  | { k: 'rewind-preview'; turn: number }
  | { k: 'rewind-apply'; turn: number; mode: RewindMode; force?: string[] }
  | { k: 'rewind-undo' }
  | { k: 'delete-turns'; turns: number[] }
  | { k: 'stop-subagent'; id: string }
  | { k: 'reveal'; tool: string; index: number }
  | { k: 'preview-retry'; id: string }

/** `plus_chat_act_result` 成功时回显的 `k`：与请求动作键同名（withdraw / compact / … / reveal）。 */
export type PlusChatActKey = PlusChatAct['k']

/** `plus_chat_act_result` 失败时的错误码：桌面端按动作语义翻成这些码，手机端据此给提示。 */
export type PlusChatActError =
  | 'bad-action'
  | 'invalid'
  | 'not-found'
  | 'busy'
  | 'no-undo'
  | 'bad-turn'
  | 'error'
