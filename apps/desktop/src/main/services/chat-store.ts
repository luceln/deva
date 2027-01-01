import { createHash } from 'crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'fs'
import { join } from 'path'
import { writeFileAtomic } from './atomic-write'
import { getDevaHome } from './config'
import { historyLocked } from './chat-locks'
import { clearDirty, indexTrusted, markDirty } from './index-dirty'
import { hydrateMessages, mediaReplacer } from './media-store'
import { modelFirst } from './model-view'
import {
  attachColdFields,
  carryColdMeta,
  COLD_FIELDS,
  coldDegradedReason,
  coldFileName,
  inlineColdFields,
  isColdFileName,
  mainDocFor,
  writeColdFile
} from './session-cold'
import { removeToolResults } from './tool-results'
import { clearProvenance } from './brief-provenance'
import { clearGuard } from './quality-guard'
import type { ContentPart, EffortLevel, Message } from '../providers/types'
import type { CheckpointRec } from './checkpoints'
import type { MemberVerdict, NoticeCode, ReqProposalEntry } from '../../shared/chat-protocol'
import type { MemberRef } from './members'
import type { TodoEntry } from './todos'
import { todoStateSummaryOf, type TodoStateSummary } from './todos'
import type { PromptShape } from './context-breakdown'

/**
 * 对话持久化（主进程）· 一对话一文件。
 * 对话优先外壳：对话不再「按项目分桶」，而是各自独立成文件 `<DEVA_HOME>/data/chats/<id>.json`，
 * 另有一份仅含元信息（不含正文）的索引 `_index.json` 供左侧列表 O(1) 读取（索引缺失则扫描目录自愈）。
 * 这样单条对话读写互不牵连，避免「每说一句就整文件全量重写所有历史对话」的瓶颈；
 * 对话极多时也只重写当前这一条 + 轻量索引，磁盘写放大与单点写坏风险都被限定在一条对话内。
 *
 * 主进程持有的 provider `Message[]` 是模型上下文的**唯一真源**（续聊时回灌给模型），因此持久化落在主
 * 进程；渲染层仅按需拉取会话清单 / 重建展示。明文 JSON，可手改 / 备份（对标 config.json）；
 * 根目录随 DEVA_HOME 覆盖 —— 便携安装 / 想整体挪到别的盘（如 D:）时设置该环境变量即可。
 *
 * **无「项目 / 分桶」概念**：对话优先外壳是唯一页面（旧 IDE 式 AppShell 已删），对话不再按项目归桶。
 * 每条对话独立成文件、直接落盘，`listSessions` 一次列全部（按 updatedAt 倒序），左侧列表就是全部对话。
 * 「挂载目录」纯粹是**对话属性** `focusRoot`（可挂/卸，决定聚焦工作区、终端 cwd、权限模式键），与「对话
 * 存在哪里 / 列不列出」彻底无关。历史文件里可能残留 `bucket` 字段（旧实现遗留），读时忽略、写时不再产生。
 */

export interface StoredSession {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  /** 完整对话记录（内存里始终完整；落盘时按压缩边界拆分，见 compacted）。 */
  messages: Message[]
  /**
   * 对话文件按压缩边界拆分存盘：模型已看不到的前 count 条消息存在同目录的 file 里（JSON Lines，一行一条，
   * 只追加；前面的消息变了才换新文件整份重写），主文件的 messages 只存其后的部分——对话再长，每步也只重写
   * 这一小段。缺省 = 没拆分。见 save / loadSessionFile。
   */
  compacted?: { count: number; file: string }
  /**
   * 上一轮真实输入 token 数（来自 provider 的 usage.input）。
   * 上下文压缩的**首选触发依据**（最准，天然覆盖图片/工具场景）；缺失时压缩逻辑回退字符估算。
   * 压缩后清零（历史已缩短，旧计数失效）。见 services/compaction.ts。
   */
  lastInputTokens?: number
  /**
   * 上一轮的**提示缓存**用量（provider 报告的命中 / 写入 token）。**纯观测字段，不参与任何判定**。
   * 用于核对缓存是否真的生效：命中长期为 0，说明前缀被破坏、或未达该模型的最小可缓存长度。
   * Anthropic 需显式断点才会非零；OpenAI/DeepSeek 是服务端自动前缀缓存，只有命中量没有写入量。
   */
  lastCacheRead?: number
  lastCacheWrite?: number
  /**
   * 最近一轮主轮请求的固定开销估算（系统提示词、内置 / MCP 工具定义的 token 数）。**纯观测字段**：只供上下文卡片
   * 分项显示，并补进没有真实读数时的估算总量。见 services/context-breakdown.ts。
   */
  promptShape?: PromptShape
  /**
   * 主轮最近一次收到模型用量的时间（毫秒时间戳），即提示缓存最后一次被用到的时刻。开新一轮时据此判断缓存
   * 是否已过期，过期才清理较早的工具结果（见 tool-results.ts）。缺省（旧对话）时退回 updatedAt。
   */
  lastRequestAt?: number
  /**
   * 最近一次「有动作」的时刻与当时用户说的话（#59 最近事项用）。**只在回合里调过工具时刷新**
   * （见 chat-turns.ts 收尾）：纯聊天回复不刷新，免得每个普通问答都算「在推进」。可缺省（旧对话）。
   * 总览「进行中」用它决定会话的最近活动时间（与 `updatedAt` 取大）与那句 `activityText`。
   */
  lastActivityAt?: number
  lastActivityText?: string
  /**
   * 绑定的 persona id（对话优先外壳：一对话一身份，单选当值）。
   * 缺省 = 旧版遗留的未绑定对话，执行与显示都按默认角色（见 personas.ts resolvePersonaId）。首发落库后绑定不再改。
   */
  personaId?: string
  /**
   * 该对话的聚焦工作区绝对路径；null/缺省 = 全机通用助手（无聚焦）。
   * 纯对话属性：决定聚焦范围/终端 cwd/权限作用域键，与「对话存哪里/列不列」无关（对话已无分桶概念）。
   */
  focusRoot?: string | null
  /**
   * 本对话的模型引用 `"providerId:modelId"`；空串/缺省 = 跟随全局默认模型（runTurn 的 config）。
   * **快照固定**：随角色新建对话时快照该角色当时的偏好模型（渲染层在 newSession 落进覆盖层、首发时随
   * chat:send 落库）；聊天中切换模型即更新此值——故一对话一模型，同角色的多个对话模型可各不相同，且
   * 日后改角色偏好模型不影响已建对话。偏好模型被删除时，runTurn 经 resolveModelRef 回落全局默认。
   */
  model?: string
  /**
   * 本对话的思考等级（与 model 同一套：对话输入框切换即落库，发送时恒记下生效值）。
   * 缺省 = 尚未定格——runTurn 按 'default'（不发思考参数）处理；渲染层打开对话时会把「最近使用」定格进来。
   */
  effort?: EffortLevel
  /**
   * 已归档：从左侧对话列表移走（经「新建对话」浮层底部的「已归档对话」查看），内容与上下文不受影响。
   * 缺省 = 未归档。在已归档的对话里开始新一轮（发消息 / 定时任务运行 / 后台任务通知）即自动取消。
   */
  archived?: boolean
  /**
   * 「允许 AI 按任务自主切换本对话成员模型」的授权开关（#44）。缺省 = 关闭。
   *
   * 只存一个布尔、只在本对话生效：不连带主对话模型、全局默认、角色偏好。关闭只阻止新的自主切换，
   * 不回滚已经换过的。判定在服务层读它（见 member-model-autonomy.ts），不靠提示词。
   */
  memberModelAutonomy?: boolean
  /**
   * 「成员交差回流主智能体」开关（#201）：本对话里成员完成任务（交差）时，结论先回流主智能体、由它判断后回复
   * 用户，还是成员以自己的身份（头像和名字）直接回复用户。缺省（`undefined`）= 跟随全局默认
   * （`config.json` 的 `memberWakeReport.default`，出厂 true）——旧会话与「恢复跟随全局」都是这一态。
   *
   * 它是**真正生效的那一层**（可覆盖全局）；群聊会话在交差档恒回流、关不掉（`group === true`，见 `group` 字段）。
   * 只管「交差」这一档，不管讨论期的「发言档」。**交付时读**（见 chat-members.ts 的 effectiveWake，
   * 读写判定见 member-wake-report.ts），不在派发时把结果写进派发的 `wake`——在飞的派发也跟着生效。
   */
  memberWakeReport?: boolean
  /**
   * 项目成员名单（主对话上；见 services/members.ts）。存在对话属性里而不在消息里：压缩、按轮删除都不影响；
   * 移除只做标记（removed），成员会话保留。缺省 = 没有成员。
   */
  members?: MemberRef[]
  /**
   * 成员会话所属的主对话 id（有此字段即为成员会话）：不进左侧列表与手机端列表，只从主对话的成员头像打开查看；
   * 删除主对话时一并删除（群会话除外，见下 `group`）。
   */
  parentId?: string
  /**
   * 群聊（团队群，#154）：这条会话是「团队群」的群管理——它不绑工作目录（`focusRoot` 空），只引用
   * `baseRepo` 作分支起点；成员名单里 `team === true` 的才是「团队」（各绑一个 worktree），其余是会话内成员。
   *
   * **第一个消费点是 `member-wake-report.ts` 的 `memberWakeReportOn`**：`group === true` 时交差档恒回流
   * 群管理、设置开关关不掉（唯一的豁免是发言档：`wake === 'never'` 且 `codeChange !== true`，见
   * `chat-members.ts` 的 `effectiveWake`）。另外删群会话不连带删团队会话（见 `chat.ts` 的 `deleteSessionAll`）。
   * 另一个消费点是 `chat-members.ts` 的 `effectiveWake` 缺省档（#224）：派单时没传 wake，群会话走 `'group'`（攒批）、
   * 普通会话走 `'now'`（逐项唤醒）。
   * 缺省 = 普通会话。
   */
  group?: boolean
  /**
   * 群会话的分支起点仓库根（绝对路径，`group === true` 时才有）：团队 worktree 从这个仓库的 `dev` HEAD 切。
   * 普通会话不读它（它们的起点由 `focusRoot` 决定）。缺省 = 还没选仓库。
   */
  baseRepo?: string
  /**
   * 群会话的「团队数上限」（#223，1..`MAX_MEMBERS`，`chat:set-group-team-limit` 写）。缺省 = 渲染层
   * `group-state.ts` 的 `DEFAULT_TEAM_LIMIT`（3）。只有群会话读它；普通会话不会有这个字段。
   */
  teamLimit?: number
  /**
   * 角色名片（propose_agent 提议）的终态边车，按 toolUseId 记录 accepted/rejected。
   * 名片本体随 Message[] 天然存活，但其接受/拒绝终态无处落——此边车确保重开不退回 pending、
   * 不重复建角色。pending 不入表（缺省即 pending）。见 chat.ts:chat:resolve-proposal。
   */
  proposals?: Record<string, 'accepted' | 'rejected'>
  /**
   * 回合终态提示（错误红框 / 截断 / 空回合）的持久化边车。
   * 这些是**纯展示产物**：请求失败、被截断、通篇无回复等，本身不属于模型上下文，故**绝不**写进
   * messages（不发给模型，保持上下文纯净）；但它们此前只作为易逝的流事件画在渲染层，重开对话就消失，
   * 用户只看得到自己发的消息。此边车让它们随对话落盘、重开时按位置还原。
   * `after` = 该提示产生时其前方的消息条数（= 插入位置）；压缩重排 messages 时随之调整/丢弃。
   * 见 chat.ts:toDisplayMessages / recordTurnNotice、compaction.ts 的锚点调整。
   */
  notices?: StoredNotice[]
  /**
   * ask_user 询问的答复边车，按 toolUseId 记录用户逐题答案（answers[i] 对应该次询问第 i 题）。
   * 问题本体可从 tool_use 入参重解析（parseAskQuestions），但用户答案只活在易逝的 tool_result 文本里，
   * 无法结构化还原——此边车让重开对话把问答卡忠实重建为「已答态·逐题回述」，而非退化成一张空工具卡。
   * `answers=null` = 用户取消/中止了该次询问。按 toolUseId 记录，故压缩重排 messages 时无需调整（同 proposals）。
   * 见 chat.ts:toDisplayMessages / runTurn 的 onAskAnswered。
   */
  asks?: Record<string, { answers: string[] | null }>
  /**
   * 工具调用结论摘要边车，按 toolUseId 记录 tool_result 的一句话 summary（如「已读取 20 行」）。
   * summary 是纯展示产物、不属于模型上下文（上下文里存的是完整 tool_result content），故绝不写进 messages；
   * 此前只作易逝流事件画在渲染层，重开即丢、工具卡只剩状态徽标。此边车让重开时补回结论摘要。
   * 按 toolUseId 记录，压缩重排 messages 时无需调整（同 proposals/asks）。见 chat.ts:runTurn 的 onToolSummary。
   */
  summaries?: Record<string, string>
  /**
   * 交付文件（present_files）边车，按 toolUseId 记录这次交付的文件：已解析为绝对路径（相对路径以调用时的
   * 工作区为基准）并去重。交付卡与「打开 / 在文件夹中显示」据此取路径；messages 里保留模型原样发出的参数——
   * 改写它会让模型看到的调用与它发出的不符，误以为自己没照做而反复重试。按轮删除时随 tool_use 修剪。
   */
  delivered?: Record<string, string[]>
  /**
   * 后台子智能体的状态边车，按开出它的 run_subagent / send_to_subagent 调用 id 记录（只有后台派出的才有，
   * 重开时也据此判断 Task 卡是否后台运行——调用参数看不出来：默认后台，定时任务与成员会话一律前台）。
   * 历史里那条调用的 tool_result 只是「已在后台启动」，真正的结局在回合之外才揭晓，故 Task 卡的终态记在这里：
   * running=派出时写入（进程退出后仍是 running 即视为被中断），ok / error=结束时改写。按轮删除时随 tool_use 修剪。
   */
  background?: Record<string, 'running' | 'ok' | 'error'>
  /**
   * 回合耗时边车（毫秒），按该轮第一个 tool_use 的 id 记录：工作过程折叠条显示「已处理 X」。
   * 扣除了等用户作答 / 批准计划 / 挂载工作区的时间，只算 Deva 自己在干活的时长。没有工具调用的轮不记——
   * 重开后它没有可折叠的过程（思考块不重建）。按轮删除时随 tool_use 修剪。
   */
  durations?: Record<string, number>
  /**
   * 思考过程边车（#121）：按该步**首个** tool_use 的 id 记录这一步的思考全文（思考不进 messages、不回放给模型，
   * 只作展示）。手机端 `plus_chat_stream` 流式帧之外的「历史回看 / 重连补发」据它还原思考块（见 views.ts 的
   * toWebMessages）。按 toolUseId 记录，故压缩重排 messages 无需调整；按轮删除时随 tool_use 修剪（同 durations）。
   * 旧会话没有这个字段：不产出思考块。没有工具调用的收尾步不入这里，改记 `thinkingTail`（#195）。
   */
  thinking?: Record<string, string>
  /**
   * 收尾步思考边车（#195）：**没有工具调用**的最终回答那一步，思考没有 tool_use id 可作键，
   * 改按最终回答正文的稳定锚点记（键 = `thinkingTailAnchor(最终回答正文)`，见 services/thinking-anchor.ts）。
   * 同样是纯展示产物、不进 messages；旧会话没有该字段 → 不产思考块。
   * 按轮删除时按存活消息里的 text 块重算锚点修剪（同 reports 的 pruneReports 思路）；
   * 删空全部轮时清成 `{}`。已知代价：两条逐字相同的最终回答共用同一段思考（见 thinking-anchor.ts 的注释）。
   */
  thinkingTail?: Record<string, string>
  /**
   * @deprecated 已废弃的「项目分桶键」（旧 IDE 式外壳遗留）。对话优先外壳无项目概念、`listSessions` 列全部，
   * 故此字段不再读写；仅为兼容历史 JSON 保留可选声明（读时忽略、新存不产生）。见文件头注释。
   */
  bucket?: string
  /**
   * 计划模式（plan mode）exit_plan 的决定态边车，按 toolUseId 记录用户对该计划的决定。
   * 计划正文可从 tool_use 入参（input.plan）重解析还原，故此边车**只需记决定态**（同 proposals）：
   * 'approve'=已批准（该回合已退出计划模式转执行）/'keep'=用户选择继续完善/'ignore'=用户忽略该计划/
   * null=中止未决。feedback = 继续完善时用户在卡上写的回复（未写则缺省）。
   * 缺省即未决（pending）。按 toolUseId 记录，压缩重排 messages 时无需调整。
   * 见 chat.ts:toDisplayMessages / runTurn 的 onPlanDecided。
   */
  plans?: Record<string, { decision: 'approve' | 'keep' | 'ignore' | null; feedback?: string }>
  /**
   * 定时任务确认名片（create_task 提议）的终态边车，按 toolUseId 记录用户对该名片的决定。
   * 名片本体随 Message[] 天然存活（tool_use 入参含 title/kind/prompt/schedule），但其「已创建 / 已忽略」
   * 终态无处落——此边车确保重开不退回 pending、不重复建任务。`taskId` 记已创建任务的 id（供名片显示
   * 「打开该任务会话」跳转）。pending 不入表（缺省即 pending）。按 toolUseId 记录，压缩重排 messages
   * 时无需调整（同 proposals）。见 chat.ts:chat:resolve-autotask。
   */
  autotasks?: Record<string, { status: 'created' | 'dismissed'; taskId?: string }>
  /**
   * 待办清单（todo_write）的写入日志：每次调用记一条完整快照（按 toolUseId），清单现状由日志折叠得出。
   * 纯展示产物、不进模型上下文。按 toolUseId 记录，故压缩重排 messages 时无需调整；按轮删除 / 回滚时
   * 删掉被删轮里的那几条快照（**不按存活 tool_use 修剪**：被压缩掉的写入仍是清单的现状）。见 services/todos.ts。
   */
  todos?: TodoEntry[]
  /**
   * 已取消的清单 id（不再进行：模型 todo_write 传 cancel，或用户在面板里手动取消）：胶囊不再显示它，
   * 直到模型再次写入该清单（视为恢复）。见 services/todos.ts 文件头「取消」。
   */
  todoCancelled?: string[]
  /** 用户手动取消清单后待告知模型的说明：下一次 chat:send 作为独立 text 块注入，注入即清空（同 restoreNote）。 */
  todoCancelNote?: string
  /**
   * 文件检查点记录（供回滚），按 toolUseId 记录该次工具调用的写入 / 命令（子智能体的写入归到父级
   * run_subagent 的 id）。**不存轮下标**：回滚时由 tool_use 所在的轮反查，故压缩 / 删轮后不会错位。
   * 按轮删除 / 压缩时随 tool_use 一并清理（同 proposals）。见 services/checkpoints.ts。
   */
  checkpoints?: Record<string, CheckpointRec[]>
  /** 路径键 → Deva 最近一次写入或回滚后该文件内容的 hash（null = 不存在）。回滚时据此检测外部改动。 */
  lastKnown?: Record<string, string | null>
  /** 路径键 → 本会话第一次动这个文件前的内容 hash（给日后的完整 diff 功能留底）。 */
  baselines?: Record<string, string | null>
  /**
   * 「仅恢复代码」后待告知模型的说明：下一次 chat:send 作为该条用户消息的**首个**独立 text 块注入，
   * 注入即清空（展示层取最后一个 text 块，故不出现在气泡里）。
   */
  restoreNote?: string
  /**
   * 成员交差的判断与拍板边车（W4），按交差 id 记录。回传卡的本体（摘要 / 步骤 / 改动清单）编码在主对话
   * 那条轮起点消息的正文里，跟着消息走；这里只放**之后才产生**的两样：
   *  - verdict：根会话读过改动后经 report_merge_verdict 提交的判断（能合 / 先不合 + 依据）
   *  - decision：用户在卡上拍的板（合并 / 先不合）
   * 按 id 记录，所以**压缩**重排 messages 时无需调整位置（同 proposals/asks）——压缩只是把早先的轮换成
   * 一条摘要插进去（compaction.ts:689），消息本身不删，回传块所在的那条也还在，id 照样解析得出来。
   * 会清它的只有**删轮**：整轮删空（chat.ts 里 `s.reports = {}`）与按轮删的 `pruneReports`
   * （消息正文里再也 parseReportBlock 不出这个 id 就丢掉）。不接这两处的话，记录会跟着会话文件无界累积。
   * 见 chat-members.ts。
   */
  reports?: Record<string, { verdict?: MemberVerdict; decision?: { kind: 'merge' | 'hold'; at: number } }>
  /**
   * 会话内需求卡（M1：`reqcard` / `reqdraft` / `reqdecision` / `reqadvance`）的终态边车，按 **toolUseId** 记录。
   *
   * 为什么可以只记终态：卡片本体（标题、卡号、结论、列名…）都能从对应 `tool_use` 的入参重解析出来，
   * 与 `proposals`（角色名片）、`autotasks`（定时任务名片）完全同构。边车只补「之后才产生的」那部分
   * ——用户批没批、批成之后落到哪张卡上、有没有写盘失败。
   *
   * 为什么按 toolUseId 而不是消息下标：压缩只是把早先的轮换成一条摘要插进去，消息本身不删，
   * tool_use 及其 id 仍在，所以**压缩重排 messages 时无需调整**（同 proposals/asks/summaries）。
   * 删轮时由 `deleteTurns` 的 `prune(liveUseIds)` 顺手剪掉（键就是 toolUseId，套得进去）。
   *
   * 四个终态对应五张卡：
   *  · `reqcard` / `reqdraft` / `reqdecision`（B/C/D）：`accepted` | `rejected`
   *  · `reqadvance`（F）：`done`（已推进）| `held`（先不动）
   *  · `reqmove`（E）：**不进本边车**——它是「AI 已经做完，事后告知」，事已写在 `board.json` 的
   *    `column` / `closedAt` 里，没有待用户处置的东西，落边车等于把「历史事件」和「待确认事项」混成一张表。
   * `pending` 入表：重建时要靠它区分「还没处置（显示按钮）」与「边车被清过（旧数据）」。见 chat-display.ts。
   */
  reqproposals?: Record<string, ReqProposalEntry>
  /**
   * 上一轮**没走到收尾**（进程崩溃 / 被强杀 / 关窗时正跑到一半）：`runTurn` 开轮时置 true，走到
   * finally 收尾时清掉。下一次起轮若读到它仍为 true，说明那一轮是「被打断」的——
   * 「继续」仍算同一轮次（见 model-view.ts 的 lapStartOf），「轮次内保留思考」的边界据此不划断。
   */
  turnOpen?: boolean
}

/** 回合终态提示（持久化边车项）。见 StoredSession.notices。 */
export interface StoredNotice {
  /** 插入位置：该提示产生时其前方的消息条数（messages.length）。 */
  after: number
  /** error=请求失败红框（原样展示 message）；notice=弱化提示（按 code 在渲染层翻译）。 */
  kind: 'error' | 'notice'
  /** kind='error' 时的错误文案。 */
  message?: string
  /** kind='notice' 时的提示码（aborted=用户中止了本轮，其前内容为中止前已产出的部分）。 */
  code?: NoticeCode
}

/** 会话元信息（左侧列表用，不含正文）。 */
export interface ChatSessionMeta {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  personaId?: string
  focusRoot?: string | null
  /** 本对话的模型引用 `"providerId:modelId"`；空串/缺省 = 跟随全局默认。见 StoredSession.model。 */
  model?: string
  /** 本对话的思考等级。见 StoredSession.effort。 */
  effort?: EffortLevel
  /** 已归档。见 StoredSession.archived。 */
  archived?: boolean
  /** 项目成员名单（主对话）。见 StoredSession.members。 */
  members?: MemberRef[]
  /** 成员会话所属的主对话 id。见 StoredSession.parentId。 */
  parentId?: string
  /** 群会话（团队群，#154）。见 StoredSession.group。 */
  group?: boolean
  /** 群会话的分支起点仓库根。见 StoredSession.baseRepo。 */
  baseRepo?: string
  /** 群会话的团队数上限（#223，1..MAX_MEMBERS）。见 StoredSession.teamLimit。 */
  teamLimit?: number
  /** 最近一次「有动作」（回合里调过工具）的时刻与当时用户原话摘要（#59 最近事项用）。见 StoredSession.lastActivityAt。 */
  lastActivityAt?: number
  lastActivityText?: string
  /**
   * 这条会话里有没有**待确认**的需求卡（`reqproposals` 里存在 `status === 'pending'` 的条目）。
   *
   * `plus_requests` 的聚合扫描要遍历全部会话（`remote/web/requests.ts` 的 `readRequestsState`），
   * 而要判断「有没有」原本只能把整份会话文件 `readFileSync + JSON.parse` 一遍——本机 53 个会话 105MB
   * 实测 2.8 秒，还会把主进程 event loop 占死、把手机首屏的 `history` 帧挡在后面（#193）。有了这个
   * 布尔，绝大多数会话只读索引就能跳过，不必开文件。
   *
   * `undefined` = 旧索引 / 还没回填，**不能当成「没有」**：那会把坏文件或尚未回填的会话里的待确认卡漏掉，
   * 调用方遇到 `undefined` 仍然要读盘，读到之后再回填（见 `markPendingReq`）。
   */
  pendingReq?: boolean
  /**
   * 对话列表第二行的预览（最近一条有正文的消息，截断到 80 字）。见 `previewOf`。
   *
   * 写进索引是为了手机连接时**不再为列表里每个会话整读一遍文件**（#219）：21 个可见会话 28MB，
   * 逐个 `getSession` 实测 3.4–4.1 秒，全耗在列表第二行这一句上。
   *
   * `undefined` = 旧索引没这个字段（不是「没有预览」）：调用方先按空串显示，再由 `backfillPreview`
   * 逐个读文件回填并落盘——回填在后台分帧做，不挡住连接。
   */
  preview?: string
  /** 预览那句是谁说的（手机列表给用户消息加「我：」）。与 `preview` 一起写入。 */
  previewRole?: 'user' | 'assistant'
  /**
   * 这条会话里有没有一轮对话（至少一条 `user` / `assistant` 消息）——`items:overview` 只读索引判
   * 「可见会话」用，与 `peekSessionLite` 同一口径（`hasDialogueMessages`）。
   *
   * `undefined` = 旧索引还没回填，**不能当成「没有」**：调用方读一次盘回填（见 `backfillOverviewFields`）。
   */
  hasDialogue?: boolean
  /**
   * 清单状态摘要（`todos.ts` 的 `todoStateSummaryOf`：进行中的清单 + 「最近一份已全部完成」标记）——
   * `items:overview` 只读索引判「准备做 / 已完成」用，不再逐个读会话文件（以前 18 个窗口内会话
   * 116MB，冷启动 6.5 秒）。类型是 `TodoStateSummary`，别跟 `todos.ts` 的 `todoState()`（返回
   * `{ active }`）混。
   *
   * `undefined` = 旧索引还没回填，**不能当成「没有清单」**：调用方读一次盘回填（见 `backfillOverviewFields`）。
   */
  todoState?: TodoStateSummary
}

/**
 * 工作区绝对路径 → 稳定的文件名安全键。**不再用于对话分桶**（对话已无项目概念）；
 * 现仅供权限系统按目录区分权限模式（permissions.ts）、以及 runTurn 的权限作用域键（modeKey）。
 * null（未挂载目录）统一映射到固定键，代表「全机通用助手」这一权限作用域。
 */
export function projectKey(workspaceRoot: string | null): string {
  if (!workspaceRoot) return 'no-project'
  const norm = workspaceRoot.replace(/[\\/]+$/, '').toLowerCase()
  return createHash('sha1').update(norm).digest('hex').slice(0, 24)
}

function chatsDir(): string {
  const dir = join(getDevaHome(), 'data', 'chats')
  try {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  } catch {
    /* 创建失败：读写各自兜底 */
  }
  return dir
}

/** 索引文件名（下划线前缀，与对话文件区分；扫描重建时据此排除自身）。 */
const INDEX_FILE = '_index.json'

/** 会话 id → 文件名安全化：id 来自渲染层，只保留白名单字符，杜绝路径穿越（../、盘符、分隔符）。 */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '')
}

function fileForId(id: string): string {
  return join(chatsDir(), `${safeId(id)}.json`)
}

/**
 * 冷字段旁文件（#272，命名与读写都在 services/session-cold.ts）：主文件不再内嵌的五个字段
 * （checkpoints / summaries / thinking / thinkingTail / durations）落在这里，载入时由 `attachColdFields` 合并回来。
 */
function coldFileForId(id: string): string {
  return join(chatsDir(), coldFileName(safeId(id)))
}

function indexPath(): string {
  return join(chatsDir(), INDEX_FILE)
}

// id -> 该对话全量（内存缓存，惰性载入；messages 数组引用被 Agent 循环原地改写）。
const sessionCache = new Map<string, StoredSession>()
// id -> 元信息（左侧列表的真源，内存态）。ensureSession 即时写入、save 落盘；null = 尚未载入。
let indexCache: Map<string, ChatSessionMeta> | null = null
/*
 * 回填 `hasDialogue` / `todoState` 失败过的会话：`id → "<mtimeMs>:<size>"`（进程内负缓存，见
 * `backfillOverviewFields`）。同一份读不出来的文件（例如损坏的 21MB 会话）不每次总览都重读一遍；
 * 文件变了（指纹不同）或进程重启后就再试。不落盘，也不代表「没有对话 / 没有清单」。
 */
const overviewBackfillFailed = new Map<string, string>()

/*
 * 会话对象的「改动戳」：每次 saveOutcome 给它换一个新号。`chat-display.ts` 的展示投影缓存
 * （`displayOf`）以它 + 对象身份判定是否作废——不另存一份内容真值，只看这份会话对象被保存过没有（#219）。
 * 用 WeakMap 按对象记：删会话 / 清缓存后重新载入的是新对象，自然不命中，不必另做清理。
 */
const sessionStamps = new WeakMap<StoredSession, number>()
let sessionStampSeq = 0

/** 某会话对象当前的改动戳（从没保存过的是 0）。见 `saveOutcome` 与 `chat-display.ts` 的 `displayOf`。 */
export function sessionStamp(s: StoredSession): number {
  return sessionStamps.get(s) ?? 0
}

/** 待确认需求卡的判定：`reqproposals` 里有没有 `status === 'pending'` 的条目（索引标记与读盘函数同一口径）。 */
function hasPendingReq(props: StoredSession['reqproposals']): boolean {
  if (!props || typeof props !== 'object' || Array.isArray(props)) return false
  return Object.values(props).some((e) => e?.status === 'pending')
}

/**
 * 会话对象 → 清单日志与取消表（形状不对一律当空）。
 * `peekTodos` / `metaOf` / `backfillOverviewFields` 共用这一份取值口径，别各自判 `Array.isArray`。
 */
function todoLogOf(s: Pick<StoredSession, 'todos' | 'todoCancelled'>): { todos: TodoEntry[]; cancelled: string[] } {
  return {
    todos: Array.isArray(s.todos) ? s.todos : [],
    cancelled: Array.isArray(s.todoCancelled) ? s.todoCancelled : []
  }
}

/** 列表第二行预览最多保留多少字（超出加省略号）。 */
const PREVIEW_CHARS = 80

/**
 * 列表第二行：最近一条有正文的消息（用户或助手），去掉标记与多余空白。
 *
 * 只在这里实现一份：`metaOf` 把它写进索引（`preview` / `previewRole`），手机端列表直接读索引，
 * 不再为了这一句把整份会话读进内存（#219，见 `ChatSessionMeta.preview`）。
 */
export function previewOf(s: Pick<StoredSession, 'messages'>): { text: string; role?: 'user' | 'assistant' } {
  const messages = s.messages ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const parts: ContentPart[] = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content
    const text = parts
      .filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text' && !p.listing)
      .map((p) => p.text)
      .join(' ')
      .replace(/<[^>]{1,80}>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (!text) continue
    return { text: text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text, role: m.role }
  }
  return { text: '' }
}

function metaOf(s: StoredSession): ChatSessionMeta {
  const pv = previewOf(s)
  const todoLog = todoLogOf(s)
  return {
    id: s.id,
    title: s.title,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    personaId: s.personaId,
    focusRoot: s.focusRoot ?? null,
    model: s.model,
    effort: s.effort,
    archived: s.archived,
    ...(s.members?.length ? { members: s.members } : {}),
    ...(s.parentId ? { parentId: s.parentId } : {}),
    // 群标记（#154）同样要进索引：渲染层从 `listSessions()` 读它画「群」标记，漏了这里列表就认不出群。
    ...(s.group === true ? { group: true } : {}),
    ...(s.group === true && s.baseRepo ? { baseRepo: s.baseRepo } : {}),
    ...(s.group === true && typeof s.teamLimit === 'number' ? { teamLimit: s.teamLimit } : {}),
    ...(typeof s.lastActivityAt === 'number' ? { lastActivityAt: s.lastActivityAt } : {}),
    ...(typeof s.lastActivityText === 'string' && s.lastActivityText ? { lastActivityText: s.lastActivityText } : {}),
    pendingReq: hasPendingReq(s.reqproposals),
    preview: pv.text,
    ...(pv.role ? { previewRole: pv.role } : {}),
    hasDialogue: hasDialogueMessages(s.messages),
    todoState: todoStateSummaryOf(todoLog.todos, todoLog.cancelled)
  }
}

/**
 * 惰性载入索引；文件缺失/损坏/或**存在脏标记**则扫描目录重建（自愈），并回写一份。
 *
 * ## 为什么读索引前要先看 dirty
 *
 * 「主文件写成功、索引写失败」会留下一份**合法的旧索引**：它格式正确、内容过时。只看「能不能解析」
 * 就会一直读到它，列表停在旧模型上，而且刷新也不修（索引文件一直「能读」）。
 * 脏标记表达「上一轮索引没写全」，所以看到它就跳过旧索引、直接全量重建。
 *
 * 重建 → 写索引成功之后才清标记（由 `persistIndex` 统一处理）；重建或写回失败**不清**，
 * 下次启动仍会重建——宁可多扫一次目录，也不能拿一份缺条目的索引当可信。
 */
function ensureIndex(): Map<string, ChatSessionMeta> {
  if (indexCache) return indexCache
  const map = new Map<string, ChatSessionMeta>()
  const trusted = indexTrusted(chatsDir())
  if (trusted) {
    try {
      const raw = readFileSync(indexPath(), 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        for (const m of parsed as ChatSessionMeta[]) if (m && typeof m.id === 'string') map.set(m.id, m)
        indexCache = map
        return map
      }
    } catch {
      /* 无索引 / 解析失败 → 落到扫描重建 */
    }
  }
  // 扫描重建：读每个对话文件的头部信息，重建索引（首启无索引 / 索引损坏 / 上一轮索引没写全时的兜底）。
  try {
    for (const name of readdirSync(chatsDir())) {
      if (name === INDEX_FILE || !name.endsWith('.json')) continue
      // 冷字段旁文件（`<id>.cold.json`）也以 .json 结尾，但它不是会话、里面也没有 id：
      // 不排掉就等于重建索引时把每条会话的十几 MB 冷字段整份解析一遍（#272 拆分要省掉的正是这一步）。
      if (isColdFileName(name)) continue
      try {
        const s = JSON.parse(readFileSync(join(chatsDir(), name), 'utf8')) as StoredSession
        if (s && typeof s.id === 'string') map.set(s.id, metaOf(s))
      } catch {
        /* 跳过坏文件 */
      }
    }
  } catch {
    /* 目录不可读 → 空索引 */
  }
  indexCache = map
  persistIndex()
  return map
}

/** 索引当前是否可信（有有效脏标记 = 不可信）。供调用方在报告里如实说明「列表可能陈旧」。 */
export function isIndexTrusted(): boolean {
  return indexTrusted(chatsDir())
}

/**
 * 索引落盘（**唯一**清 dirty 的地方）。**返回是否写成功。**
 *
 * 导出给 `remote/web/requests.ts` 的 `readRequestsState` 用：它把旧索引缺的 `pendingReq` 一次性回填完
 * 再调这里落一次盘（#193，见那里的顶部注释）。
 *
 * 以前静默吞掉：理由是「单条对话文件已是真源，下次成功保存即自愈」。作为后台自愈路径这没问题，但
 * `save()` 必须知道结果——索引没更新，`listSessions` 读到的仍是旧列表，用户那边就是「没保存」。
 * `indexCache` 尚未建立（还没列过会话）时返回 true：没有要写的东西，不算失败。
 *
 * ## dirty 的清除条件是「写出的索引完整」，不是「这次 writeFileAtomic 返回成功」
 *
 * 若某次写索引只带了几个条目就落了盘，清掉标记等于宣布「索引可信」——下次启动直接读这份缺条目的索引。
 * 所以清标记放在**写出成功之后**，而且写出的是 `indexCache` 的全量（`indexCache` 由 ensureIndex 全量重建
 * 或由 save 逐条维护，两者都保证覆盖所有已知会话）。
 */
export function persistIndex(): boolean {
  if (!indexCache) return true
  try {
    writeFileAtomic(indexPath(), JSON.stringify([...indexCache.values()], null, 2))
    // 索引已完整写出 → 标记可以清了。清不掉只是下次多重扫一遍，不影响正确性。
    clearDirty(chatsDir())
    return true
  } catch (e) {
    console.warn('[chat-store] 会话索引落盘失败：', (e as Error)?.message ?? e)
    return false
  }
}

/**
 * 丢掉**两个**缓存并删掉索引文件，让下次 listSessions() 重新扫盘。
 *
 * ## ⚠️ 当前生产代码没有任何调用点（只被测试用）
 *
 * 它和 `invalidateIndexOnly` 只差一个后缀，但语义差别是**会不会丢数据**：
 * 清 `sessionCache` 会让「导入期间正在跑的那一轮对话」此后所有 `save()` 静默 return（见 `invalidateIndexOnly`
 * 的注释）。导入器已改用窄版本，别处也没有依赖「清空会话缓存」的路径——审查已全仓确认过。
 *
 * 留着它是给「整份数据目录被换掉」这类将来可能出现的场景（那时清会话缓存才是对的）。**用之前先确认
 * 当前场景真的需要丢掉会话缓存**，只是想刷新列表就用 `invalidateIndexOnly`。
 *
 * 为什么两个缓存都要清：`sessionCache` 与 `indexCache` 是模块私有、进程内常驻，`ensureIndex()` 第一行就是
 * 「有缓存就直接返回」。只删 `_index.json` 根本没用——内存里那份 Map 还在，界面照旧看不到新会话。
 *
 * 为什么删索引文件而不是手工补条目：ensureIndex() 在索引缺失时会扫目录重建并回写，是现成的自愈路径，
 * 不用手工补字段、也不会漏。手工维护反而要跟 metaOf 的字段演进保持同步。
 */
export function invalidateIndex(): void {
  sessionCache.clear()
  indexCache = null
  /*
   * 删索引文件本身就是「索引不再可信」这个事实的声明。不立标记的话，删文件失败（Windows 上被占用很常见）
   * 会留下一份**合法但已过时**的索引，下次启动照读它，和没失效过一样。
   */
  markDirty(chatsDir())
  try {
    rmSync(indexPath(), { force: true })
  } catch {
    /* 删不掉也无妨：标记已立，下次 ensureIndex 会跳过旧索引直接重建 */
  }
}

/**
 * **只**清索引缓存并删 `_index.json`，**不动 `sessionCache`**（导入收尾专用）。
 *
 * ## 为什么必须留一个不动 sessionCache 的版本（P0-1，确定性数据丢失）
 *
 * `save(id)` 第一行是 `sessionCache.get(id); if (!s) return`——**缓存里没有就静默不写**。而一轮正在跑的对话
 * （`chat-turns.ts` 的 `ensureSession()` 返回值）全程持有**对象引用**，中途不会重新 `getSession`。导入要跑几十秒，
 * 用户「中途点开另一个对话继续说几句」是最常见动作；收尾若清空 `sessionCache`，那一轮之后的所有 `saveProject()`
 * （`onStep`、`finally` 各一处）全部静默 return：消息留在内存里，进程一退就没了，界面还显示得好好的。
 *
 * 导入真正需要刷新的是**索引**（让新会话出现在列表里）。会话文件本身的缓存反而必须保住，否则就是在给「正在
 * 写入的对话」挖坑。
 *
 * ## 为什么删文件、不在这里立刻重建
 *
 * `ensureIndex()` 在索引缺失时会扫目录重建并回写——那是**读取时**的自愈路径（`listSessions()` 调它）。这里若
 * 主动调一次重建，等于每次导入收尾都重写 `_index.json`：内容虽然一样，但目录与文件的 mtime 每次都变，
 * 「重复导入目标零变化」这条幂等性就破了。让重建留到下次读，收尾只做「让缓存失效」这一件事。
 *
 * `invalidateIndex()` 保持原语义（两个缓存都清）——它是通用函数，别的调用路径（如「数据目录换了」）依赖它
 * 把会话缓存也丢掉。导入这种「只加了文件」的场景用这个窄版本。
 */
export function invalidateIndexOnly(): void {
  indexCache = null
  /*
   * 与 invalidateIndex 同样先立标记：删文件可能失败（被别的进程占着），而那份文件此刻**已经不完整**
   * ——磁盘上多了新会话文件，索引里还没有它们。留着标记，下次读时才能确定要重建。
   *
   * 注意这里只让**索引**失效，sessionCache 原样保留（导入收尾专用，见上方说明）。
   */
  markDirty(chatsDir())
  try {
    rmSync(indexPath(), { force: true })
  } catch {
    /* 删不掉也无妨：标记已立，下次 ensureIndex 会跳过旧索引直接重建 */
  }
}

// ── 拆分存盘（见 StoredSession.compacted）─────────────────────────────────────
// 已写进拆分文件的那段消息（对象引用）：保存时逐个比对，前缀原样还在就只追加新的，否则换新文件重写。
const persistedPrefix = new WeakMap<StoredSession, Message[]>()

/** 拆分文件名：`<id>.compacted-<时间>.jsonl`。不以 .json 结尾，扫描重建索引时天然被排除。 */
function compactedPrefix(id: string): string {
  return `${safeId(id)}.compacted-`
}

function toLines(messages: Message[]): string {
  // 同主文件：图片 / PDF 外置为 blob 引用（媒体清扫也扫 .jsonl，见 media-store.ts）。
  return messages.map((m) => `${JSON.stringify(m, mediaReplacer)}\n`).join('')
}

/** 读拆分文件的前 count 行（之后多出的是追加后没来得及更新主文件的，忽略）；缺失 / 损坏 / 不足 → null。 */
function readCompacted(c: { count: number; file: string }): Message[] | null {
  try {
    const lines = readFileSync(join(chatsDir(), c.file), 'utf8').split('\n')
    const out: Message[] = []
    for (const line of lines) {
      if (out.length >= c.count) break
      if (line) out.push(JSON.parse(line) as Message)
    }
    return out.length === c.count ? out : null
  } catch {
    return null
  }
}

/** 删掉该对话除 keep 以外的拆分文件（换文件后的旧文件、崩溃留下的半截新文件）。 */
function removeCompactedFiles(id: string, keep?: string): void {
  const prefix = compactedPrefix(id)
  try {
    for (const name of readdirSync(chatsDir()))
      if (name.startsWith(prefix) && name !== keep) rmSync(join(chatsDir(), name), { force: true })
  } catch {
    /* 清理失败无害：下次载入再清 */
  }
}

/**
 * 删掉该会话的冷字段旁文件（与 `deleteSession` 一起收口）。
 *
 * 主文件没了，旁文件就是一份没人认领的大文件（十几 MB，且不会再被任何路径读到——载入永远先看主文件），
 * 留着只是占盘。删不掉（被占用等）不抛：没有主文件时它不会被载入，下次对着同一个 id 保存会原子覆盖它。
 */
function removeColdFile(id: string): void {
  try {
    rmSync(coldFileForId(id), { force: true })
  } catch (e) {
    // 删不掉无害（主文件已删，旁文件不会再被读进来），但要留一条痕迹：它一直占着盘，排查能看到。
    console.warn(`[chat-store] 删除冷字段旁文件失败（已随主文件一起孤立，不影响读取）：`, (e as Error)?.message ?? e)
  }
}

/**
 * 让拆分文件恰好存着 messages 里模型已看不到的那段（见 model-view.ts 的 modelFirst），并更新 s.compacted。
 * 返回写完主文件后要删的旧拆分文件名。顺序保证崩溃安全：拆分文件先写、主文件后写——追加后崩溃，主文件
 * 记的条数还是旧的，多出的行载入时忽略；换新文件后崩溃，主文件仍指向旧文件。
 */
function syncCompacted(s: StoredSession): string | null {
  const cut = modelFirst(s.messages)
  const prev = s.compacted
  if (cut === 0) {
    // 没压缩过 / 回滚、删轮回到了第一次压缩之前：不拆分，旧文件在主文件写好后删。
    persistedPrefix.delete(s)
    delete s.compacted
    return prev?.file ?? null
  }
  const saved = persistedPrefix.get(s) ?? []
  let intact = !!prev && saved.length === prev.count && saved.length <= cut
  for (let i = 0; intact && i < saved.length; i++) if (s.messages[i] !== saved[i]) intact = false
  if (intact && prev) {
    if (cut > prev.count) appendFileSync(join(chatsDir(), prev.file), toLines(s.messages.slice(prev.count, cut)))
    s.compacted = { count: cut, file: prev.file }
    persistedPrefix.set(s, s.messages.slice(0, cut))
    return null
  }
  // 首次拆分，或前面的消息变了（删轮 / 回滚 / 修补改到了这一段）：换新文件整份写。文件名带随机后缀，
  // 同一毫秒里连着换两次也不会与旧文件同名（同名的话，写完主文件后删旧文件就删掉了新写的）。
  let file: string
  do file = `${compactedPrefix(s.id)}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}.jsonl`
  while (file === prev?.file)
  writeFileSync(join(chatsDir(), file), toLines(s.messages.slice(0, cut)), 'utf8')
  s.compacted = { count: cut, file }
  persistedPrefix.set(s, s.messages.slice(0, cut))
  return prev?.file ?? null
}

/** 载入单条对话（缓存优先；不存在 / 解析失败 → undefined）。拆分存盘的对话在内存里拼回完整记录。 */
function loadSessionFile(id: string): StoredSession | undefined {
  const cached = sessionCache.get(id)
  if (cached) return cached
  try {
    const s = JSON.parse(readFileSync(fileForId(id), 'utf8')) as StoredSession
    if (s && typeof s.id === 'string') {
      /*
       * 冷热分离（#272）：主文件不再内嵌的那五个字段从旁文件补回来（主文件仍内嵌时只认主文件，
       * 旁文件缺失 / 损坏时降级——消息与 todos 都在主文件里，一条不丢）。见 session-cold.ts。
       */
      attachColdFields(s, coldFileForId(id))
      // 读不出较早记录时不清理拆分文件：可能只是暂时被占用，留着下次还能读回来。
      let tidy = true
      if (Array.isArray(s.messages)) {
        if (s.compacted) {
          const older = readCompacted(s.compacted)
          if (older) {
            s.messages = [...older, ...s.messages]
            persistedPrefix.set(s, older)
          } else {
            // 拆分文件缺失 / 损坏：只剩主文件里的部分（模型看到的内容完整，丢的是更早的显示记录）。
            // 提示锚点按完整记录记的，整体前移；下次保存重新判断要不要拆分。
            const n = s.compacted.count
            console.warn(`[chat-store] 对话 ${id} 的较早记录读取失败（${s.compacted.file}），只载入其后的部分`)
            if (s.notices) s.notices = s.notices.filter((nt) => nt.after >= n).map((nt) => ({ ...nt, after: nt.after - n }))
            delete s.compacted
            tidy = false
          }
        }
        hydrateMessages(s.messages)
      }
      // 主文件不引用的拆分文件（换文件后没删掉的旧文件、写到一半崩溃的新文件）顺手清掉。
      if (tidy) removeCompactedFiles(id, s.compacted?.file)
      sessionCache.set(id, s)
      return s
    }
  } catch {
    /* 首次运行 / 文件不存在 / 解析失败 → undefined */
  }
  return undefined
}

/**
 * `save()` 的可区分结果（P2-⑦）。
 *
 * 以前只有 `boolean`，于是「主 JSON 已原子写入、只有索引落盘失败」与「主 JSON 根本没写进去」对调用方
 * 完全一样。批量替换据此回滚内存并报失败——而磁盘上其实已经是新值：用户看到「失败」，重启后模型却是新的。
 *
 * 索引是**派生数据**（`ensureIndex()` 会扫目录重建），主文件才是真源。所以这里分开：
 *  - `saved`：主文件与索引都写成功；
 *  - `saved-index-stale`：主文件已落盘、索引待重建。**不得**回滚内存，也**不得**报成整体失败；
 *  - `not-saved`：主文件没写（缓存里没有 / 序列化或写盘抛错）。调用方该回滚、该报失败。
 */
export type SaveOutcome = 'saved' | 'saved-index-stale' | 'not-saved'

/**
 * 保存单条对话：写该对话文件 + 刷新其索引条目并落盘。
 * 只重写这一条 + 轻量索引，与其它对话无关（这是一对话一文件的核心收益）；压缩过的对话只重写模型还看得到的
 * 那部分，更早的追加进拆分文件（见 syncCompacted）。
 *
 * **`saveOutcome` 返回三态；`save` 是它的布尔投影**（保留既有调用方，不必全仓改签名）。
 *
 * 为什么必须能区分：以前是 `void` 且 `catch { return }`，于是「保存失败」与「保存成功」对调用方完全一样。
 * 用返回值表达失败的函数被当语句调用，是本项目最危险的一类静默——批量替换 `applyModelSwap` 就是这样把
 * 「磁盘没改」算成「已替换 N 个」（P1-2）。之后又加了「索引失败也返回 false」，却把**已落盘**也算成没保存，
 * 于是出现反向错误：磁盘已新、界面报失败、内存被回滚（P2-⑦）。
 *
 * 在 `not-saved` 之前还有两种「没写」：
 *  - 缓存里没有这条对话（`sessionCache` 被清过）；
 *  - 序列化 / 写盘抛错（磁盘满、被占、权限）。
 *
 * ## 调用方什么时候**必须**检查返回值
 *
 * 只有在「向用户承诺某个操作已完成」时。这类调用点目前是 `model-swap.ts` 的批量替换：界面会说「已替换 N 个」，
 * 而 N 若不排除写盘失败，重启后全部变回且零提示（P1-2）。
 *
 * 其余 30+ 处都是**一轮正在跑的日常存盘**（每步都存、失败后本轮还会再存，界面没有对某一步作出承诺），
 * 忽略返回值是对的——把它们都改成检查，只会到处加没人能处理的错误分支。
 *
 * ⚠️ 将来若有新的「承诺型」操作复用这个函数，这里会重演 P1-2：请把返回值接上去、把失败送到界面。
 */
export function saveOutcome(id: string): SaveOutcome {
  const s = sessionCache.get(id)
  // 缓存里没有 = 不知道要写什么。明确返回 not-saved：静默返回会让调用方以为存过了。
  if (!s) return 'not-saved'
  // 这次保存可能带着刚写进内存的改动（甚至写盘失败）：换一个改动戳，让展示投影缓存作废（#219）。
  sessionStamps.set(s, ++sessionStampSeq)
  /*
   * ⚠️ **write-ahead**：先立脏标记，再写主数据。
   *
   * 顺序不能反：主文件写完、索引还没写的那一刻若进程退出，磁盘上就是「新主文件 + 旧索引」。
   * 旧索引是合法 JSON，下次启动照读，列表停在旧模型上，刷新也不修。立了标记，重启时 ensureIndex
   * 会跳过旧索引直接重建。
   *
   * 标记立不起来（目录 / 符号链接 / 垃圾占位 / 无权限）就**不写主数据**：那样等于放弃了
   * 「索引随后会被更新」这条保证，写下去只会让磁盘进入不一致状态且无从发现。
   */
  if (!markDirty(chatsDir())) return 'not-saved'
  let stale: string | null
  try {
    stale = syncCompacted(s)
    const live = s.compacted ? s.messages.slice(s.compacted.count) : s.messages
    /*
     * 冷热分离（#272）：五个冷字段（checkpoints / summaries / thinking / thinkingTail / durations，占大会话文件
     * 九成以上）整份写到旁文件 `<id>.cold.json`，主文件只留 messages / todos 等热字段——索引重建、列表预览、
     * 总览回填、导入比对这些「只读主文件」的路径从此不必再解析那十几 MB。
     *
     * ⚠️ **先写旁文件、再写主文件**，顺序不能反：主文件一旦写出就不再内嵌冷字段，若旁文件还没写成，
     * 读回来就是「主文件是新的、冷字段整块没了」。反过来（旁文件已写、主文件没写成）：
     *  - 主文件还是旧的内嵌格式 → 载入时内嵌优先，丢的只是这一次还没落盘的保存（内存里的 s 还在，下次重来）；
     *  - 主文件已是新格式 → 主文件里的 `coldRev` 与旁文件的新指纹对不上，`attachColdFields` 判出中途态后
     *    不合并、只 warn（见 session-cold.ts 的降级规则），不会把两个时刻的字段拼成一份假快照；
     *    下一次保存（含进程重启后）会以磁盘那份旁文件为底把主/旁整对重写成同一个新指纹，自愈回正常更新。
     */
    const cold = writeColdFile(s, coldFileForId(id))
    // 图片 / PDF 的 base64 外置为 blob 引用（见 media-store.ts），对话文件只留哈希。
    writeFileAtomic(fileForId(id), JSON.stringify(mainDocFor(s, live, cold), mediaReplacer, 2))
  } catch (e) {
    console.warn(`[chat-store] 对话 ${id} 落盘失败：`, (e as Error)?.message ?? e)
    /*
     * 主数据没写成：标记保留（不清）。它表达的是「索引可能没有如实反映磁盘」，而此刻主文件也没更新，
     * 下次启动多重建一次索引完全无害；反过来若在这里清掉，一旦主文件其实写成功了一半，就再无自愈路径。
     */
    return 'not-saved'
  }
  if (stale) removeCompactedFiles(id, s.compacted?.file)
  ensureIndex().set(id, metaOf(s))
  // 主文件已经落地（上面的 writeFileAtomic 没抛）。索引失败只降级为「待重建」，不能反过来说没保存。
  return persistIndex() ? 'saved' : 'saved-index-stale'
}

/** 布尔投影：`saved` 以外都为 false（索引待重建对「列表能不能看到」在当下仍算不完整）。 */
export function save(id: string): boolean {
  return saveOutcome(id) === 'saved'
}

/** 全部会话清单（无分桶——对话优先外壳一次列全部，按 updatedAt 倒序）。 */
export function listSessions(): ChatSessionMeta[] {
  return [...ensureIndex().values()]
    .map((m) => ({ ...m, focusRoot: m.focusRoot ?? null }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/**
 * 取某会话的索引条目（不读会话文件、不载入 `sessionCache`）。
 * 索引里没有这条（还没落盘 / 已删除）→ undefined。
 */
export function sessionMetaOf(id: string): ChatSessionMeta | undefined {
  return ensureIndex().get(id)
}

/** 取某对话全量（id 全局唯一）。 */
export function getSession(id: string): StoredSession | undefined {
  return loadSessionFile(id)
}

/**
 * 已载入内存的会话（不读盘、不建缓存）：`plus_requests` 帧的只读旁路用。
 *
 * 为什么不遍历全部会话去 `getSession`：那会把所有历史读进 `sessionCache` 常驻（同 `peekTodos` 的理由）。
 * 没载入的会话不在这里出现——手机看某个会话时 `history` / `plus_member_session` 会把它载入（`loadDisplay`），
 * 随后请求快照 / 增量就会带上它；正在跑回合的会话本来就在缓存里。
 */
export function cachedSession(id: string): StoredSession | undefined {
  return sessionCache.get(id)
}

/**
 * 只取某对话的待办日志与取消表（`items:overview` 改读索引 `todoState` 后生产代码已无调用方）。
 *
 * **保留不动**：判据的反向注入（`--break`）按函数名引用它，删掉会让注入点失效。
 *
 * ## 为什么不用 `getSession`
 *
 * `getSession` 会把**整条对话**（含全部消息）读进 `sessionCache` 常驻，旁路判清单用它等于把全部历史塞进
 * 内存常驻。这里只解析文件、只取两个字段，解析出来的对象用完即弃（不进 `sessionCache`）。
 *
 * ## 边界
 *
 * - 已在缓存里的会话直接读缓存（不重复读盘）：它就在内存里，何必再读一次文件。
 * - 文件不存在 / 解析失败 / 字段形状不对 → 空值。**只读旁路，不该因为一条坏会话报错**。
 */
export function peekTodos(id: string): { todos: TodoEntry[]; cancelled: string[] } {
  const cached = sessionCache.get(id)
  if (cached) return todoLogOf(cached)
  try {
    const s = JSON.parse(readFileSync(fileForId(id), 'utf8')) as StoredSession
    return todoLogOf(s ?? ({} as StoredSession))
  } catch {
    return { todos: [], cancelled: [] }
  }
}

/**
 * 只取某对话有没有一轮对话（`hasDialogueMessages`）。同 `peekTodos`：`items:overview` 改读索引
 * `hasDialogue` 后生产代码已无调用方，**保留不动**（判据反向注入按名引用它）。
 */
export function peekSessionLite(id: string): { hasDialogue: boolean } {
  const cached = sessionCache.get(id)
  if (cached) return { hasDialogue: hasDialogueMessages(cached.messages) }
  try {
    const s = JSON.parse(readFileSync(fileForId(id), 'utf8')) as StoredSession
    return { hasDialogue: hasDialogueMessages(s?.messages) }
  } catch {
    return { hasDialogue: false }
  }
}

/**
 * 只取某对话的需求卡边车（`reqproposals`），用于 `plus_requests` 覆盖**未载入内存**的会话。
 *
 * 同 `peekTodos` 的理由：`getSession` 会把整条对话读进 `sessionCache` 常驻，而待确认请求要去重地扫全部会话。
 * 这里只解析文件、只回边车（不进缓存）；请求侧据此先判「有没有 pending」，有才去载入那条会话重建块。
 * 缓存里已有该会话就直接读缓存（与 `peekTodos` 一致：已在内存里，不必再读盘）。
 * 文件不存在 / 解析失败 / 字段形状不对 → undefined。
 */
export function peekReqProposals(id: string): Record<string, ReqProposalEntry> | undefined {
  const r = probeReqProposals(id)
  if (!r.ok) return undefined
  return Object.keys(r.props).length ? r.props : undefined
}

/**
 * 读出某会话的需求卡边车的**原始**结果，把「读不出来」与「读出来了、里面没有」分开（#193）。
 *
 * `peekReqProposals` 把两者都压成 `undefined`——对它的两个调用方没问题（读不出就当没有），但
 * `readRequestsState` 要拿这个结论**回填索引**并永久跳过该会话：把「读不出来」也标成「没有 pending」，
 * 坏文件里的待确认卡就再也不会出现在手机上。所以这里保留三态，回填只在 `ok` 时才写。
 */
function probeReqProposals(id: string): { ok: true; props: Record<string, ReqProposalEntry> } | { ok: false } {
  const cached = sessionCache.get(id)
  if (cached) {
    const props = cached.reqproposals
    return { ok: true, props: props && typeof props === 'object' && !Array.isArray(props) ? props : {} }
  }
  try {
    const s = JSON.parse(readFileSync(fileForId(id), 'utf8')) as StoredSession
    const props = s?.reqproposals
    return { ok: true, props: props && typeof props === 'object' && !Array.isArray(props) ? props : {} }
  } catch {
    return { ok: false }
  }
}

/**
 * 只读判断某会话有没有**待确认**的需求卡（#193）。`true` / `false` = 真的读到了；`undefined` = 读不出来
 * （文件不在 / 解析失败）。调用方不能把 `undefined` 当成「没有」——那会把坏文件里的卡永久漏掉。
 *
 * 与 `peekReqProposals` 同源（同一份读盘逻辑），只是多保留了「读不出来」这一态。
 */
export function peekPendingReq(id: string): boolean | undefined {
  const r = probeReqProposals(id)
  if (!r.ok) return undefined
  return hasPendingReq(r.props)
}

/**
 * 把「有没有待确认需求卡」的结论回填进索引（#193）。只改内存里这一条，**不落盘**：调用方遍历完一起
 * `persistIndex()` 一次，免得一个会话写一趟 `_index.json`。返回是否真有变化（没变化不必写盘）。
 *
 * 索引里没有这条（还没建索引 / 会话已删）时返回 false——那种情况本来就没有可回填的条目。
 */
export function markPendingReq(id: string, pending: boolean): boolean {
  const m = indexCache?.get(id)
  if (!m || m.pendingReq === pending) return false
  indexCache!.set(id, { ...m, pendingReq: pending })
  return true
}

/**
 * 给旧索引里缺 `preview` 的那一条补上预览（#219）：读一次会话文件算 `previewOf`，写回内存索引。
 * **不落盘**（调用方回填完一批再 `persistIndex()` 一次，同 `markPendingReq`）。返回是否真有变化。
 *
 * - 已在 `sessionCache` 里的会话直接读缓存，不重复读盘。
 * - 只读主文件，**不读拆分文件（compacted jsonl）**：预览要的是最后一条有正文的消息，主文件里那段
 *   「模型还看得到」的尾部已经够了（压缩前的旧消息不会是最近一条）。
 * - 文件不存在 / 解析失败 → 不回填（返回 false），下次再试；把「读不出」当成「空预览」会让那条
 *   会话以后永远显示空行。
 * - 索引里没有这条 / 已经有 `preview` → 不动。
 */
export function backfillPreview(id: string): boolean {
  const m = indexCache?.get(id)
  if (!m || m.preview !== undefined) return false
  const cached = sessionCache.get(id)
  let pv: { text: string; role?: 'user' | 'assistant' }
  if (cached) pv = previewOf(cached)
  else {
    try {
      const s = JSON.parse(readFileSync(fileForId(id), 'utf8')) as StoredSession
      if (!s || !Array.isArray(s.messages)) return false
      pv = previewOf(s)
    } catch {
      return false
    }
  }
  indexCache!.set(id, { ...m, preview: pv.text, ...(pv.role ? { previewRole: pv.role } : {}) })
  return true
}

/**
 * 给旧索引里缺 `hasDialogue` / `todoState` 的那一条补上（`items:overview` 只读索引用，同 #193 的
 * `markPendingReq` / #219 的 `backfillPreview` 一个模式）：读一次会话文件（或内存缓存）算这两个字段，
 * 写回内存索引。**不落盘**（调用方回填完一批再 `persistIndex()` 一次）。返回是否真有变化。
 *
 * - 已在 `sessionCache` 里的会话直接读缓存，不重复读盘。
 * - 文件不存在 / 解析失败 / 连 `messages` 都不是数组 → **不回填**（返回 false）：
 *   把「读不出来」当成「没有对话 / 没有清单」，那条会话会在总览里永久消失。**读不出来的原样重试会有
 *   代价**（损坏的 21MB 会话每次总览都重读一遍），所以按 `id → mtime:size` 指纹记一条进程内负缓存
 *   （`overviewBackfillFailed`）：同一份文件跳过不读，文件变了或进程重启后再试；负缓存不落盘、
 *   也不写进索引。
 * - 只读主文件，**不读拆分文件（compacted jsonl）**：与 `peekSessionLite` / `peekTodos` 同口径
 *   （清单与取消表是顶层边车，本来就不拆；`hasDialogue` 看主文件里模型还看得到的那段）。
 * - 索引里没有这条 / 两个字段都已有 → 不动。
 */
export function backfillOverviewFields(id: string): boolean {
  const m = indexCache?.get(id)
  if (!m || (m.hasDialogue !== undefined && m.todoState !== undefined)) return false
  const cached = sessionCache.get(id)
  let s: StoredSession
  if (cached) s = cached
  else {
    const path = fileForId(id)
    let fingerprint: string
    try {
      const st = statSync(path)
      fingerprint = `${st.mtimeMs}:${st.size}`
    } catch {
      // 文件不在：一个 stat 而已，不必负缓存；下次（文件出现后）仍会重试。
      return false
    }
    // 同一份（mtime + size 没变）读不出来的文件：跳过整份读盘，等文件变了或重启后再试。
    if (overviewBackfillFailed.get(id) === fingerprint) return false
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as StoredSession
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.messages)) {
        overviewBackfillFailed.set(id, fingerprint)
        return false
      }
      s = parsed
    } catch {
      overviewBackfillFailed.set(id, fingerprint)
      return false
    }
    overviewBackfillFailed.delete(id)
  }
  const todoLog = todoLogOf(s)
  indexCache!.set(id, {
    ...m,
    hasDialogue: hasDialogueMessages(s.messages),
    todoState: todoStateSummaryOf(todoLog.todos, todoLog.cancelled)
  })
  return true
}

/** 消息里有没有一轮对话（至少一条 `user` 或 `assistant` 角色的消息）。见 `peekSessionLite`。 */
function hasDialogueMessages(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false
  for (const m of messages) {
    const role = (m as { role?: unknown } | null)?.role
    if (role === 'user' || role === 'assistant') return true
  }
  return false
}

/**
 * 外部（导入器）刚改写了磁盘上的会话文件时，把它**已载入的缓存对象**换成磁盘上的新内容。
 *
 * ## 为什么不能直接 copyFileSync 了事（P1-①）
 *
 * `save(id)` 只认 `sessionCache` 里的对象。导入期间用户点开过这个对话，缓存里就留着一份旧对象；
 * 导入器随后直接覆盖磁盘文件，缓存仍是旧的。下一次正常保存（一轮对话的 onStep / finally）就把旧消息集
 * 写回去——上游新同步过来的消息**静默消失**，界面还显示得正常。
 *
 * ## 为什么是「就地换内容」而不是清缓存 / 换对象
 *
 * 一轮正在跑的对话全程持有**对象引用**（`chat-turns.ts` 的 `ensureSession()` 返回值），不会重新 getSession。
 * 清 `sessionCache` 会让那轮之后所有 `save()` 因「缓存里没有」静默 return（P0-1）；换成新对象则让那轮的引用
 * 指向一份不再被 save 认的孤儿。所以只把**同一个对象**的字段替换成磁盘内容，引用不变、save 继续可用。
 *
 * ## 返回值（第二轮审查第 1 / 10 条后改）
 *
 * - `outcome: 'adopted'`：缓存里有这条且已成功换成磁盘内容；
 * - `outcome: 'not-cached'`：缓存里本来就没有（未载入），磁盘就是真源，下次 getSession 自然读到新内容——
 *   这**不是失败**（导入未载入的会话走这里，不能报进 failed）；
 * - `outcome: 'failed'`：缓存里有这条、但这次没换成（读盘失败 / 解析失败 / 缺 id / 历史被锁）——
 *   调用方必须当失败处理：此刻缓存还是旧内容，谁接着调 saveOutcome 就会把磁盘上刚写的新内容盖回去。
 *
 * `degraded` 是替换后冷字段的降级原因（`adoptSessionFile` 要把新版旁文件的降级状态如实带出来，
 * 否则调用方无从判断；不降级为 null）。
 *
 * ## 冷字段怎么取（第二轮审查第 1 / 10 条）
 *
 * 主文件里内嵌的冷字段照旧优先；缺的那些**默认读旁文件**（`attachColdFields`）。但同进程里缓存对象
 * 早就载入过五个字段、而这次调用方没动过旁文件（`reloadCold` 不为 true：updated / skipped 分支）时，
 * 直接沿用缓存里那份，不再重读十几 MB 旁文件——`skipped` 分支尤其没必要。
 * 导入的 copied 分支换了旁文件，调用方必须传 `reloadCold: true` 强制重读。
 */
export interface AdoptResult {
  outcome: 'adopted' | 'not-cached' | 'failed'
  degraded: string | null
}

export function adoptSessionFile(id: string, opts?: { reloadCold?: boolean }): AdoptResult {
  const cached = sessionCache.get(id)
  if (historyLocked(id) || !cached) return { outcome: 'not-cached', degraded: null }
  let parsed: StoredSession
  try {
    parsed = JSON.parse(readFileSync(fileForId(id), 'utf8')) as StoredSession
  } catch {
    // 读不出来就不动内存：宁可让缓存保持旧的一致快照，也不要用半份内容替换掉它
    return { outcome: 'failed', degraded: coldDegradedReason(cached) }
  }
  if (!parsed || typeof parsed.id !== 'string') return { outcome: 'failed', degraded: coldDegradedReason(cached) }
  /*
   * 冷字段：主文件内嵌优先；缺的从旁文件补。两种取法分开，别每次都读十几 MB 旁文件：
   *  - need.length === 0：五个都内嵌齐了，attach 不会读盘（早返回），只负责清掉降级标记；
   *  - 缓存里这五个都已载入、且这次调用方没动过旁文件 → 沿用缓存里的值 + 它的降级 / 指纹状态；
   *  - 其余（缓存里缺字段、或 reloadCold）→ attachColdFields 读旁文件。
   */
  const inline = inlineColdFields(parsed)
  const need = COLD_FIELDS.filter((k) => !inline.includes(k))
  const cachedDoc = cached as unknown as Record<string, unknown>
  const parsedDoc = parsed as unknown as Record<string, unknown>
  const reuseCached = !opts?.reloadCold && need.length > 0 && need.every((k) => cachedDoc[k] !== undefined)
  let degraded: string | null
  if (need.length === 0) {
    degraded = attachColdFields(parsed, coldFileForId(id)).degraded
  } else if (reuseCached) {
    for (const k of need) parsedDoc[k] = cachedDoc[k]
    // 降级标记 / 磁盘指纹是不可枚举属性，Object.assign 带不过去，显式搬到 parsed 上再跟下面一起搬回 live
    carryColdMeta(cached, parsed)
    degraded = coldDegradedReason(parsed)
  } else {
    degraded = attachColdFields(parsed, coldFileForId(id)).degraded
  }
  const live = cached
  /*
   * 磁盘上的主文件只存「压缩边界之后」的那段；缓存里必须是完整记录，否则下次 save 会把模型看不到的历史丢掉。
   * 拆分文件读不出来时保持与 loadSessionFile 同样的降级：只用主文件那段（不臆造历史）。
   */
  let older: Message[] | null = null
  if (Array.isArray(parsed.messages) && parsed.compacted) {
    older = readCompacted(parsed.compacted)
    if (older) parsed.messages = [...older, ...parsed.messages]
  }
  if (Array.isArray(parsed.messages)) hydrateMessages(parsed.messages)
  // old persistedPrefix 属于旧对象，先丢；下面的 assign 结束后再按新内容记一次
  persistedPrefix.delete(live)
  for (const key of Object.keys(live) as (keyof StoredSession)[]) {
    if (!(key in parsed)) delete live[key]
  }
  Object.assign(live, parsed)
  /*
   * ⚠️ 不可枚举的冷字段状态（降级标记 / 磁盘指纹）不在 Object.keys 里，`Object.assign` 不会带过去。
   * 不显式搬一遍的话，live 上 `coldDegradedReason` 变回 null → 下一次 `writeColdFile` 不再拒写，
   * 坏旁文件会被空 / 残缺冷字段覆盖（第二轮审查第 1 条：守卫失效）。
   */
  carryColdMeta(parsed, live)
  /*
   * ⚠️ 前缀必须记在 **live** 上，不能记在临时解析出来的 parsed 对象上（b9127cf 的漏洞）。
   * `save()` 用 `persistedPrefix.get(s)` 取，s 是缓存里那个对象——记在 parsed 上等于没记：
   * 下一次保存会认为「已写进拆分文件的那段不在了」，于是换新文件名整份重写，旧文件被删、
   * 压缩边界平白漂移一次。指针 count 没变，但文件身份变了，正是 P1-② 要保住的东西。
   */
  if (older) persistedPrefix.set(live, older)
  return { outcome: 'adopted', degraded }
}

/**
 * 取会话；不存在则新建（仅入内存缓存，尚未落盘，待 save）。对话无分桶概念，故无归属参数。
 * 新建的不登记进索引，save 时才登记：索引每次都整份落盘，提前登记的话，这条还没落盘的对话会随别的对话
 * 保存写进 _index.json，重启后列表多出一条点开空白的对话。
 * `opts.personaId`/`opts.focusRoot`：首发绑定——新建时写入；已存在会话仅当当前为 undefined 才补 persona
 * （**绝不覆盖**已绑定值），focusRoot 可由 mountFocus 后续更新（显式提供即应用，含 null 卸载）。
 * `opts.model`：本对话模型引用（快照固定）——新建时写入角色偏好快照；已存在会话显式提供即应用（聊天中
 * 切换模型，与 focusRoot 同为「可变·显式即覆盖」；空串=显式回落全局默认）。见 StoredSession.model。
 * `opts.effort`：本对话思考等级，同 model「可变·显式即覆盖」。见 StoredSession.effort。
 * `opts.focusRootGuard`：占用校验（W2 / AC2）。**缺省走默认实现**（`worktree/occupancy` 的
 * `checkWorkspaceFree`），只在最终 `focusRoot` 是非空路径时才跑。调用方传自己的实现是为了
 * 在同一处复用已算好的结果或换措辞；传 `null` 表示明确跳过（导入、测试等不需要占用语义的场景）。
 * 默认实现用**延迟 require**：`occupancy.ts` 反过来依赖本模块的 `listSessions`，
 * 顶层 import 会成环；`worktree/list.ts` 的 `sessionCounts` 同样用这个手法。
 * 返回非空字符串 = 拒绝挂载，那句话原样作为失败原因抛给调用方。
 */
export function ensureSession(
  id: string,
  opts?: {
    personaId?: string
    focusRoot?: string | null
    model?: string
    effort?: EffortLevel
    focusRootGuard?: ((root: string) => string | null) | null
  }
): StoredSession {
  let s = loadSessionFile(id)
  /*
   * 占用校验要在**改值之前**记下原值：`loadSessionFile` 返回的是缓存里的同一个对象，
   * 赋值之后再去读只会读到刚写进去的新值，回退等于没退。
   */
  const beforeFocusRoot = s ? (s.focusRoot ?? null) : null
  let created = false
  if (!s) {
    created = true
    const now = Date.now()
    s = {
      id,
      title: '',
      createdAt: now,
      updatedAt: now,
      messages: [],
      personaId: opts?.personaId,
      focusRoot: opts?.focusRoot ?? null,
      model: opts?.model,
      effort: opts?.effort
    }
    sessionCache.set(id, s)
  } else {
    // personaId：一次性绑定，绝不覆盖已绑定值。
    if (s.personaId === undefined && opts?.personaId !== undefined) s.personaId = opts.personaId
    // focusRoot：可变（挂/卸），显式提供（含 null 卸载）即应用；未提供（undefined）则不动。
    if (opts && opts.focusRoot !== undefined) s.focusRoot = opts.focusRoot
    // model：可变（聊天中切换），显式提供即应用（空串=回落默认）；未提供（undefined）则不动。
    if (opts && opts.model !== undefined) s.model = opts.model
    if (opts && opts.effort !== undefined) s.effort = opts.effort
  }
  /*
   * 占用校验放在**赋值之后**取最终值、返回之前 —— 这样不必区分「新建 / 更新」两条分支。
   *
   * ## 为什么 `created` 时不判（这条最关键，别改回去）
   *
   * 新建的会话此刻还没有任何历史、也还没写过那个目录；而**成员建档**正是这条路径：
   * `chat-members.ts` 先 `ensureSession(...focusRoot...)`、**之后**才 `sub.parentId = main.id`。
   * 也就是说此刻这个新成员还没挂在主对话名下，`findOccupant` 看不出「同树」，
   * 会把成员判成被自己的主对话占用 → 成员一建就失败。实测过：不加这个判断时 M1/M2 语义直接崩。
   *
   * 新建的准入放在 IPC 入口（`chat:create-session` / `chat:set-focus`）与首发检查（见下），
   * 那里有足够的上下文（能确定发起方是谁、属于哪棵树）。
   *
   * ## 为什么已有会话改挂时要判
   *
   * 这是「把一个已经装了历史的会话挪到别人的目录上」，正是 AC2 要防的静默写坏。
   * 卸载（null）不触发，用户被占住时也能自己卸下来。
   * 拒绝时把刚写进内存的值退回原样，内存里不留没通过校验的 focusRoot。
   */
  if (!created && typeof s.focusRoot === 'string' && s.focusRoot) {
    const guard =
      opts?.focusRootGuard === undefined ? defaultFocusRootGuard(id) : opts.focusRootGuard
    const reason = guard ? guard(s.focusRoot) : null
    if (reason) {
      s.focusRoot = beforeFocusRoot
      throw new Error(reason)
    }
  }
  return s
}

/**
 * 默认的占用校验实现：延迟 require `worktree/occupancy`（顶层 import 会成环，理由见 `ensureSession` 注释）。
 *
 * `selfId` 就是本次 `ensureSession` 的会话 id —— 占用判定要排除它自己（重新挂同一目录不该被自己挡）。
 *
 * 拿不到模块（构建裁剪、单测环境）时返回 `null` = 不校验：这是**新增的保护**，
 * 它自己不可用时应当保持原有行为（能挂上），而不是让用户挂不上任何目录。
 */
function defaultFocusRootGuard(selfId: string): ((root: string) => string | null) | null {
  try {
    const { findOccupant } = require('./worktree/occupancy') as typeof import('./worktree/occupancy')
    return (root) => {
      const occ = findOccupant(root, selfId)
      if (!occ) return null
      return `「${root}」已被会话「${occ.title}」（${occ.sessionId}）占用。一个工作区只能归一个会话使用，请换一个工作区，或先在那边卸载。`
    }
  } catch {
    return null
  }
}

/**
 * 改绑对话角色：仅当当前绑定的是 `from` 时改为 `to`，返回是否改动。常规对话的角色一次性绑定
 * （见 ensureSession）；这里只供「绑定的角色被删、由别的角色接管」时用。不动 updatedAt，列表顺序不变。
 */
export function rebindSessionPersona(id: string, from: string, to: string): boolean {
  // 先查索引：不相干的对话不必读整份历史。
  if (ensureIndex().get(id)?.personaId !== from) return false
  const s = loadSessionFile(id)
  if (!s || s.personaId !== from) return false
  s.personaId = to
  save(id)
  return true
}

/**
 * 定时任务改了角色 / 模型：同步到它的独占对话（两边以同一个为准，见 tasks.ts updateTask）。对话不存在
 * （任务从没运行过）则什么都不做。personaId 缺省 = 不动；model 空串 = 跟随全局默认。
 * 返回是否改动。不动 updatedAt，列表顺序不变。
 */
export function syncSessionBinding(id: string, b: { personaId?: string; model: string }): boolean {
  if (!ensureIndex().has(id)) return false
  const s = loadSessionFile(id)
  if (!s) return false
  let changed = false
  if (b.personaId && s.personaId !== b.personaId) {
    s.personaId = b.personaId
    changed = true
  }
  if ((s.model ?? '') !== b.model) {
    s.model = b.model
    changed = true
  }
  if (changed) save(id)
  return changed
}

/** 归档 / 取消归档并落盘，返回是否找到该对话。不动 updatedAt（列表顺序不变）。 */
export function setSessionArchived(id: string, archived: boolean): boolean {
  const s = loadSessionFile(id)
  if (!s) return false
  if (!!s.archived === archived) return true
  if (archived) s.archived = true
  else delete s.archived
  save(id)
  return true
}

/**
 * 删除某对话：清缓存 + 索引 + 磁盘文件（含拆分存盘的较早记录、冷字段旁文件、它存下的超长工具结果）。
 *
 * 顺序与 `saveOutcome` 同一套：**先立脏标记**再动磁盘。删除同样是「主数据 → 索引」两步，
 * 中途退出会留下「文件已删、索引里还有这条」的索引，下次启动点进去是一篇空白对话。
 * 标记立不起来时仍然继续删（删除是用户明确要求的动作，不能因为索引机制失效就拒绝），
 * 只是这次索引的更新不带有「可信」保证。
 */
export function deleteSession(id: string): void {
  sessionCache.delete(id)
  markDirty(chatsDir())
  /*
   * 索引里有这条才需要重写索引；没有就没有「新索引」可写，此时**不清标记**——
   * 没有写出过完整索引，就没有「索引可信」这个事实，留着让下次启动重建一遍。
   */
  if (ensureIndex().delete(id)) persistIndex()
  /*
   * 先删主文件、**删成了**才删冷字段旁文件：反过来的话主文件删失败（被占用 / 无权限）而旁文件删成功，
   * 磁盘上就剩一份「新格式主文件 + 冷字段全没」的会话——原来至少还读得到，现在被我们自己搞丢了。
   * 主文件删失败就原样留着（旁文件也留），下次再删能自愈。
   */
  let mainRemoved = true
  try {
    rmSync(fileForId(id), { force: true })
  } catch (e) {
    mainRemoved = false
    console.warn(`[chat-store] 删除会话主文件失败，保留冷字段旁文件待下次处理：`, (e as Error)?.message ?? e)
  }
  if (mainRemoved) removeColdFile(id)
  removeCompactedFiles(id)
  removeToolResults(safeId(id))
  /* #100：进程内状态随会话一起清（溯源登记表 + 护栏按轮状态）。 */
  clearProvenance(id)
  clearGuard(id)
}

/** 从首条用户文本派生标题（单行、截断）。 */
export function deriveTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim()
  if (!oneLine) return ''
  return oneLine.length > 30 ? `${oneLine.slice(0, 30)}…` : oneLine
}
