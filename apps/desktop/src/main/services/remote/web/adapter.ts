import { BrowserWindow, powerMonitor } from 'electron'
import { hostname } from 'node:os'
import { b64uEncode, formatTicket } from '../../../../shared/remote-crypto'
import {
  PHONE_SID_RE,
  WEB_PROTOCOL_VERSION,
  type WebClientFrame,
  type WebModel,
  type WebPrompt,
  type WebPushSub,
  type WebServerFrame,
  type WebSession
} from '../../../../shared/remote-web'
import type { InsertAttachment } from '../../../../shared/chat-protocol'
import { PLUS_PROTOCOL_VERSION, type MessageLevel } from '../../../../shared/remote-web-plus'
import { getChatRuntime } from '../../chat'
import { onBackgroundChanged, onChatEvent, onReadChanged, onSessionsChanged, onStepSaved, type ChatEventPayload } from '../../chat-bus'
import { onConfigChanged, onConfigWritten } from '../../config'
import { markRead, readAtOf } from '../../read-sync'
import { loadDisplay, pendingReqBlocks } from '../../chat-display'
import { backfillPreview, cachedSession, getSession, listSessions, persistIndex, type ChatSessionMeta } from '../../chat-store'
import { onBoardChanged } from '../../board-store'
import { resolveDefaultEffort, resolveDefaultModel, resolveModelRefOrNull } from '../../model-resolve'
import { todoState } from '../../todos'
import { getPersona } from '../../personas'
import { listTasks, onTasksChanged } from '../../tasks'
import { RETRY_TEXT, TOOL_HINTS, attachOpenPrompts, createSessionFor, removePairedUser, runningTurnOf, sessionWaiting } from '../hub'
import type { AdapterHost, ChannelId, ChatAddress, MessageHandle, NoticeView, PromptView, RemoteAdapter } from '../types'
import { BoardFeed } from './board'
import { handlePlusAct } from './board-act'
import { handlePlusChatAct } from './chat-act'
import { ChatBgHub } from './chat-bg'
import { ChatInsertsHub } from './chat-inserts'
import { ChatStreamHub } from './chat-stream'
import { ChatTodosHub } from './chat-todos'
import type { Conn, ConnHandlers, ConnSink } from './conn'
import { createDevice, forgetDeviceKey, getDevice, issueTicket, listDevices, patchDevice } from './devices'
import { DisplayFeed, displayChangedByKeys, handlePlusDisplayAct, readDisplayLevel } from './display'
import { GuardFeed, guardChangedByKeys } from './guard'
import { sendAttachmentImage, sendDelivered, takeUploads, uploadBegin, uploadCancel, uploadChunk, uploadEnd } from './files'
import { MembersFeed, handleMemberSession, memberHistoryPage, memberLiveFrame, memberStateChanged } from './members'
import { ModelsFeed, handlePlusModelsAct, modelsChangedByKeys } from './models'
import { onUpdateState, syncAcceptPreviewFromConfig } from '../../updater'
import { onPreviewsChanged, retryFailedPreviews } from '../../previews'
import { UpdateFeed, handlePlusUpdateAct, updateChangedByKeys } from './update'
import { PreviewFeed } from './preview'
import { sendPush, vapidOf, type PushMessage } from './push'
import { RequestsFeed, handlePlusReqFrame, requestChanged } from './requests'
import { taskAction, taskList } from './tasks'
import { handlePlusThinking } from './thinking'
import {
  fitToBudget,
  lastUserMessageId,
  memberWaitText,
  modelList,
  personaList,
  previewOf,
  promptMember,
  sessionExtras,
  sessionModel,
  toWebRange,
  turnStartIndex
} from './views'

/**
 * Deva 手机版的电脑端：手机端是电脑上 Deva 的手机形态——对话列表、角色、任意对话的历史与最终回复、交互卡、交付文件。
 *
 *  · 连接由传输层（phone.ts 起的中转客户端 / 局域网服务）经安全层（secure.ts）握手后交到这里，收发的都是明文帧。
 *  · 对话记录的真源是电脑上的对话文件：历史按需拉（展示投影，只取正文），进行中只推「正在做什么」一行状态，
 *    回合结束再推一次对话摘要。
 *  · hub 负责交互卡（提问 / 计划 / 挂载 / 名片）的生成与决议、应用通知：按已配对用户（= 设备）推到 renderPrompt /
 *    sendNotice，这里转成帧发给该设备的连接；设备不在前台时改发推送。
 */

export interface PhoneAdapterOptions {
  deskId: string
  /** 设备增删改（面板刷新）。 */
  onDevicesChanged(): void
  /** 有手机扫码配对成功（面板上的二维码原地变成「已连接」）。 */
  onPaired(did: string): void
}

/** 进行中的对话：状态行与回合 id。 */
interface Live {
  turnId: string
  status?: string
  since: number
  /** 连接中断 / 自动重试的说明。 */
  retry?: string
  /** 上次推送之后又有了要给手机看的内容（正文、插入的消息、交付的文件），等这一步落盘再推（见 pushTurn）。 */
  dirty: boolean
}

const HISTORY_PAGE = 40
/** 同一对话两次状态推送的最小间隔。 */
const PUSH_MIN_MS = 400

/** 电脑这一两分钟没人操作，就算 Deva 窗口还在前台也当作人不在电脑前。 */
const AWAY_IDLE_SEC = 90

/** 用户正坐在电脑前看着 Deva（窗口在前台且最近有键鼠操作）：不往手机推「回复完成」。 */
function atDesktop(): boolean {
  const focused = BrowserWindow.getAllWindows().some((w) => !w.isDestroyed() && w.isFocused())
  if (!focused) return false
  try {
    return powerMonitor.getSystemIdleTime() < AWAY_IDLE_SEC
  } catch {
    return true
  }
}

export class PhoneAdapter implements RemoteAdapter, ConnSink {
  readonly platform = 'web' as const
  readonly minUpdateMs = 300
  readonly pageChars = 20_000

  private host: AdapterHost | null = null
  private conns = new Set<Conn>()
  private stopped = false
  private unsubscribe: (() => void)[] = []
  private live = new Map<string, Live>()
  private prompts = new Map<string, WebPrompt>()
  /** 已为哪些「卡片 key|设备」发过推送（同一张卡只推一次）。 */
  private promptPushed = new Set<string>()
  /** 旧索引缺 preview 的会话正在后台回填（见 backfillPreviews）。 */
  private backfilling = false
  private pushTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private pushedAt = new Map<string, number>()
  private listTimer: ReturnType<typeof setTimeout> | null = null
  private seq = 0
  /** 从手机发起的回合（对话 id）：结束时一定推送，不管电脑前有没有人。 */
  private fromPhone = new Set<string>()
  /** plus 扩展：看板 / 成员 / 待确认请求只读下发的状态机（rev、基线与去抖都在各自的 Feed 里）。 */
  private readonly boardFeed = new BoardFeed(() => this.feedBroadcast())
  private readonly membersFeed = new MembersFeed(() => this.feedBroadcast())
  private readonly requestsFeed = new RequestsFeed(() => this.feedBroadcast())
  private readonly modelsFeed = new ModelsFeed(() => this.feedBroadcast())
  private readonly displayFeed = new DisplayFeed(() => this.feedBroadcast())
  /** 质量护栏档位（#165 尾巴）：手机端看板推进门 / 结项门的 GateOpts 按它算（只读下发）。 */
  private readonly guardFeed = new GuardFeed(() => this.feedBroadcast())
  /** 上次见到的消息显示档位（#137）：只有档位真变了才给正在看的会话重发历史（手机按新档位重取过程块）。 */
  private displayLevelSeen: MessageLevel | null = null
  /** 档位重发已排到下一轮事件循环（#194）：同一轮里多次改档位只重发一次。 */
  private displaySyncPending = false
  private readonly updateFeed = new UpdateFeed(() => this.feedBroadcast())
  private readonly previewFeed = new PreviewFeed(() => this.feedBroadcast())
  /** 对话流式增量（#121）：节流合并正文 / 思考 / 工具步，只推给正看着该会话的连接（viewersOf）。 */
  private readonly chatStream = new ChatStreamHub((sid, frame) => {
    for (const c of this.viewersOf(sid)) c.send(frame)
  })
  /** 待办清单状态（#121）：状态变化才广播（整份替换 state）。 */
  private readonly chatTodos = new ChatTodosHub((frame) => this.broadcast(frame))
  /** 待送达的插入消息（#121 阶段 2）：变化才广播（整份快照 pending）；退回输入框是一次性事件，另见 sendReturned。 */
  private readonly chatInserts = new ChatInsertsHub((frame) => this.broadcast(frame))
  /** 后台任务（#121 阶段 3）：状态变化才广播（整份快照 list）；步骤来自带 bg 戳的工具事件。 */
  private readonly chatBg = new ChatBgHub((frame) => this.broadcast(frame))

  constructor(
    readonly id: ChannelId,
    private opts: PhoneAdapterOptions
  ) {}

  async start(host: AdapterHost): Promise<void> {
    this.host = host
    this.stopped = false
    this.displayLevelSeen = readDisplayLevel()
    this.unsubscribe.push(
      onChatEvent((p) => {
        this.onEvent(p)
        // 流式增量（#121）：正文 / 思考 / 工具步的节流增量，只推给正看着该会话的连接；终态不新增帧。
        this.chatStream.onEvent(p.turnId, p.sessionId, p.event)
        // 待办清单（#121）：状态变化才广播（整份替换）。
        if (p.event.type === 'todos') this.chatTodos.note(p.sessionId, p.event.state)
        // 待送达的插入消息（#121 阶段 2）：变化才广播整份快照；回合被停止 / 出错时退回输入框是一次性事件，
        // 只发正看着该会话的连接（不进快照、重连不重放）。
        if (p.event.type === 'inserts') this.chatInserts.note(p.sessionId, p.event.pending)
        else if (p.event.type === 'inserts_returned') this.sendReturned(p.sessionId, p.event)
        // 后台任务（#121 阶段 3）：子智能体内部的工具事件（bg）折算成它当前的步骤；只有步骤真变了才广播新快照。
        this.chatBg.onEvent(p.sessionId, p.event)
        // 成员开始 / 结束一轮、停下等用户处理：去抖后只推变了的那几位成员。
        if (memberStateChanged(p.event.type)) this.membersFeed.schedule()
        // 新铸出的需求卡 / 需求卡已决议：去抖后只推变了的那几条待确认请求。
        if (requestChanged(p.event)) this.requestsFeed.schedule()
      }),
      onSessionsChanged(() => {
        this.scheduleList()
        // 成员名单 / 任务 / 最近交差 / 主对话标题都在会话索引里：一并看成员变没变。
        this.membersFeed.schedule()
        // 会话被删 / 标题变了：待确认请求跟着重算（删会话会带走它的请求）。
        this.requestsFeed.schedule()
      }),
      onStepSaved((sid) => this.onStepSaved(sid)),
      // 后台子智能体开始 / 结束（#121 阶段 3）：重算该会话的后台任务快照，变了才广播 plus_chat_bg。
      onBackgroundChanged((sid) => this.chatBg.refresh(sid)),
      // 在电脑或手机上看过了：手机的未读红点跟着变。
      onReadChanged((c) => this.pushSession(c.sessionId)),
      onTasksChanged(() => this.scheduleList()),
      // 看板变了（任何写入口落盘都会走 emitChanged）：去抖后只把变化的卡推给手机。
      // 待确认请求也跟着重算：C 草稿卡是否待确认以卡本身的 draft 为准（看板上转正后要收掉）。
      onBoardChanged(() => {
        this.boardFeed.schedule()
        this.requestsFeed.schedule()
      }),
      // 配置被外部改动 / 本进程写盘（电脑端改模型、手机端写操作）与密钥库变化：去抖后只推变了的服务商。
      // 两条都只 schedule（只读不写），不会与渲染层的 config:set 回写形成循环。
      onConfigChanged((p) => {
        if (modelsChangedByKeys(p.keys)) this.modelsFeed.schedule()
      }),
      onConfigWritten(() => this.modelsFeed.schedule()),
      // 消息显示档位（#137）：手机 act 写成功会 publishConfigChanged（keys 含 display）→ 这里 schedule；
      // PC 端 config:set 写盘走 onConfigWritten（不带 keys，任何写盘都 schedule，档位没变则不发帧）。
      onConfigChanged((p) => {
        if (displayChangedByKeys(p.keys)) {
          this.displayFeed.schedule()
          this.scheduleDisplaySync()
        }
      }),
      onConfigWritten(() => {
        this.displayFeed.schedule()
        this.scheduleDisplaySync()
      }),
      // 质量护栏档位（#165 尾巴）：只读下发，手机端按它算 GateOpts。
      // PC 端设置页改档位走 config:set 写盘（onConfigWritten，任何写盘都 schedule，没变不发）；
      // 手改 config.json 走 onConfigChanged（keys 含 antiHandroll）。两条都只读不写，不会自激。
      onConfigChanged((p) => {
        if (guardChangedByKeys(p.keys)) this.guardFeed.schedule()
      }),
      onConfigWritten(() => this.guardFeed.schedule()),
      // 远程更新（#140）：updater 每次 setState 都通知这里，去抖后只推变了的 state。
      onUpdateState(() => this.updateFeed.schedule()),
      // 预览版通道（#155）：config.json 的 `update` 段被外部改（手改文件 / 外部广播）时先把 state 对齐再推；
      // 本进程写盘（电脑 IPC / 手机 act）走 onConfigWritten，与 display 同一写法。
      onConfigChanged((p) => {
        if (updateChangedByKeys(p.keys)) {
          syncAcceptPreviewFromConfig()
          this.updateFeed.schedule()
        }
      }),
      onConfigWritten(() => {
        syncAcceptPreviewFromConfig()
        this.updateFeed.schedule()
      }),
      // 原型清单（#147）：登记成功 / 自动托管进行中 / 失败都由 onPreviewsChanged 通知，去抖后整份重发。
      onPreviewsChanged(() => this.previewFeed.schedule())
    )
  }

  async stop(): Promise<void> {
    this.stopped = true
    for (const off of this.unsubscribe.splice(0)) off()
    for (const t of this.pushTimers.values()) clearTimeout(t)
    this.pushTimers.clear()
    if (this.listTimer) clearTimeout(this.listTimer)
    this.listTimer = null
    this.boardFeed.stop()
    this.membersFeed.stop()
    this.requestsFeed.stop()
    this.modelsFeed.stop()
    this.displayFeed.stop()
    this.guardFeed.stop()
    this.updateFeed.stop()
    this.previewFeed.stop()
    this.chatStream.stop()
    this.chatTodos.clear()
    this.chatInserts.clear()
    this.chatBg.clear()
    for (const c of [...this.conns]) c.close()
    this.conns.clear()
  }

  /** 设备被移除（电脑上点了移除）：断开它的连接。 */
  dropDevice(did: string): void {
    for (const c of [...this.conns])
      if (c.device === did) {
        c.send({ t: 'removed' })
        c.close()
      }
  }

  /** 设备增删改：通知面板（子类可在此做别的，如按设备启停通道）。 */
  protected devicesChanged(): void {
    this.opts.onDevicesChanged()
  }

  /** 在线的设备 id。 */
  onlineDevices(): Set<string> {
    return new Set([...this.conns].map((c) => c.device).filter((d): d is string => !!d))
  }

  // ───────── 连接（ConnSink）─────────

  attach(conn: Conn): ConnHandlers {
    this.conns.add(conn)
    return {
      onFrame: (f) => {
        void this.onFrame(conn, f as WebClientFrame).catch((e) =>
          console.warn('[remote/web] 处理帧失败：', (e as Error)?.message ?? e)
        )
      },
      onClose: () => {
        this.conns.delete(conn)
        if (conn.device) patchDevice(this.id, conn.device, { lastSeen: Date.now() })
      }
    }
  }

  private async onFrame(conn: Conn, f: WebClientFrame): Promise<void> {
    if (f.t === 'hello') return this.hello(conn, f)
    const did = conn.device
    if (!did) return conn.close()
    switch (f.t) {
      case 'refresh':
        conn.send({ t: 'sessions', list: this.sessionList() })
        // #170：刷新时顺带重试过了防抖的 failed 原型托管（不 await，失败只留痕）；要在快照之前发起，
        // 重试的 building 状态才赶得上这次 plus_preview 快照。
        retryFailedPreviews()
        await this.pushPlusSnapshot(conn)
        return
      case 'plus_board':
        return this.boardFeed.snapshotTo((f) => conn.send(f), typeof f.rid === 'string' ? f.rid : undefined)
      case 'plus_models':
        return this.modelsFeed.snapshotTo((f) => conn.send(f), typeof f.rid === 'string' ? f.rid : undefined)
      case 'plus_models_act':
        return handlePlusModelsAct((f) => conn.send(f), f.rid, f.act)
      case 'plus_display':
        return this.displayFeed.snapshotTo((f) => conn.send(f), typeof f.rid === 'string' ? f.rid : undefined)
      case 'plus_display_act':
        return handlePlusDisplayAct((f) => conn.send(f), f.rid, f.act)
      case 'plus_guard':
        return this.guardFeed.snapshotTo((f) => conn.send(f), typeof f.rid === 'string' ? f.rid : undefined)
      case 'plus_update_act':
        return handlePlusUpdateAct((f) => conn.send(f), f.rid, f.op, f.acceptPreview)
      case 'plus_act':
        return handlePlusAct((f) => conn.send(f), f.rid, f.act)
      case 'plus_chat_act':
        return handlePlusChatAct((f) => conn.send(f), f.rid, f.sid, f.act)
      case 'plus_thinking':
        return handlePlusThinking((f) => conn.send(f), f)
      case 'plus_member_session':
        handleMemberSession(conn, f.memberId, f.before, f.limit)
        // 只打开成员页、没打开主对话时，也要把成员会话来源的交互卡补发给这台手机。
        // before 有值 = 往前翻旧页，不是当前入口，不补发（避免翻历史时重复推卡）。
        if (conn.device && typeof f.memberId === 'string' && typeof f.before !== 'number')
          attachOpenPrompts({ channel: this.id, chatId: conn.device }, f.memberId)
        // 成员会话刚载入内存：它**带着**待确认需求卡时才需要重算待确认请求并补进增量（见 requests.ts 文件头）。
        // 没卡就不 schedule——否则每打开一个成员页都去抖后跑一次全量扫描（本机 53 个会话 0.4 秒，实测 #219）。
        const opened = typeof f.memberId === 'string' ? cachedSession(f.memberId) : undefined
        if (opened && pendingReqBlocks(opened).length) this.requestsFeed.schedule()
        // 打开的是最新一页（handleMemberSession 已把 conn.viewing 记成它）：补发当前待办清单状态与待送达插入消息。
        if (conn.device && conn.viewing === f.memberId) {
          this.sendTodosTo(conn, conn.viewing)
          this.sendInsertsTo(conn, conn.viewing)
          this.sendBgTo(conn, conn.viewing)
        }
        return
      case 'plus_resolve_req':
      case 'plus_closeout_launch':
        return handlePlusReqFrame((f) => conn.send(f), f)
      case 'history':
        return this.history(conn, f.sid, f.before, f.limit)
      case 'send':
        return this.sendText(conn, did, f)
      case 'stop':
        return this.stopTurn(f.sid)
      case 'new':
        return this.newSession(conn, f.rid, f.personaId, f.sid)
      case 'action':
        return this.action(conn, did, f.rid, f.value, f.form)
      case 'up_begin':
        return uploadBegin(did, f, conn.send)
      case 'up_chunk':
        return uploadChunk(did, f, conn.send)
      case 'up_end':
        return uploadEnd(did, f.uid, conn.send)
      case 'up_cancel':
        return uploadCancel(did, f.uid)
      case 'file':
        return sendDelivered(f, conn.send)
      case 'image':
        return sendAttachmentImage(f, conn.send)
      case 'install': {
        // 添加到主屏幕前：发一张安装票据，主屏幕图标首次打开时用它换自己的设备凭证。
        if (typeof f.rid !== 'string') return
        const t = issueTicket('install')
        return conn.send({ t: 'install', rid: f.rid, ticket: formatTicket(t.id, t.secret) })
      }
      case 'push':
        return this.setPush(conn, did, f.rid, f.sub)
      case 'visible':
        conn.visible = f.visible === true
        return
      case 'rename':
        return this.rename(conn, did, f.rid, f.name)
      case 'read':
        if (typeof f.sid === 'string') markRead(f.sid, 'remote')
        return
      case 'archive':
        return this.archive(conn, f.rid, f.sid, f.archived)
      case 'delete':
        return this.remove(conn, f.rid, f.sid)
      case 'models':
        if (typeof f.rid === 'string') conn.send({ t: 'models', rid: f.rid, list: modelList() })
        return
      case 'set_model':
        return this.setModel(conn, f.rid, f.sid, f.ref)
      case 'task':
        if (typeof f.rid === 'string') conn.send({ t: 'result', rid: f.rid, ...taskAction(f.id, f.action) })
        return
      case 'bye':
        return this.bye(did)
    }
  }

  private async hello(conn: Conn, f: Extract<WebClientFrame, { t: 'hello' }>): Promise<void> {
    if (conn.device) return
    if (f.v !== WEB_PROTOCOL_VERSION) {
      // code 必须是 'version'（手机端 link.ts 只认它才会显示「需要更新」页；'bad_request' 会被静默重连）
      conn.send({ t: 'err', code: 'version', message: '手机网页与电脑端 Deva 的版本不匹配，请刷新页面或更新电脑上的 Deva。' })
      return conn.close()
    }
    const kind = f.kind === 'standalone' ? 'standalone' : 'browser'
    const name = typeof f.name === 'string' && f.name.trim() ? f.name.trim().slice(0, 40) : '手机'
    let did: string
    if (conn.auth.kind === 'resume') {
      if (!getDevice(this.id, conn.auth.id)) {
        conn.send({ t: 'removed' })
        return conn.close()
      }
      did = conn.auth.id
      patchDevice(this.id, did, { lastSeen: Date.now(), kind, via: conn.via })
    } else {
      const made = await createDevice(this.id, name, kind, conn.via)
      if (!made) {
        conn.send({ t: 'err', code: 'bad_request', message: '电脑上的系统密钥存储不可用，无法安全保存这台手机的凭证。' })
        return conn.close()
      }
      did = made.id
      conn.send({ t: 'paired', device: did, key: b64uEncode(made.key) })
      if (conn.auth.kind === 'pair') this.opts.onPaired(did)
    }
    conn.device = did
    this.devicesChanged()
    const vapid = await vapidOf(this.id)
    conn.send({
      t: 'ok',
      v: WEB_PROTOCOL_VERSION,
      desk: { id: this.opts.deskId, computer: hostname() },
      device: { id: did, name: getDevice(this.id, did)?.name ?? name },
      sessions: this.sessionList(),
      prompts: [...this.prompts.values()].filter((p) => p.view.state === 'open'),
      vapid: vapid?.pub ?? null
    })
    // 角色 / 任务 / 能力声明 + plus 扩展的四个只读快照（顺序见 pushPlusSnapshot）。
    // #170：握手时顺带重试过了防抖的 failed 原型托管（不 await，失败只留痕）；在快照之前发起，building 赶得上首份清单。
    retryFailedPreviews()
    await this.pushPlusSnapshot(conn)
  }

  /**
   * 角色 / 任务 / 能力声明 + plus 扩展的只读快照（看板、成员、待确认请求、模型设置、显示档位、质量护栏档位、电脑端更新）。
   * hello 与 refresh 共用这一份，顺序固定：先声明能力再发快照；模型设置快照要读密钥有无（异步），
   * 放最后并 await，免得后续增量抢在快照前面到。
   * #189：电脑端更新快照紧跟 caps / preview 发（不等模型快照读密钥），否则手机端要等 10 秒才出「设置 → 电脑端更新」。
   */
  private async pushPlusSnapshot(conn: Conn): Promise<void> {
    // 角色带头像图片，体积可能不小：单独一帧，免得首帧太大。
    conn.send({ t: 'personas', list: personaList() })
    conn.send({ t: 'tasks', list: taskList() })
    // plus 扩展（可选帧）：先声明能力，再给看板、成员与待确认请求的只读快照。旧手机忽略这些帧。
    conn.send(this.capsFrame())
    // 原型清单紧随能力声明发出（契约：caps 之后紧接着首份清单帧，首帧带当前全量，空清单也发 []）。
    this.previewFeed.snapshotTo((f) => conn.send(f))
    // 电脑端更新快照也提前到模型快照（要读密钥、异步）之前（#189），手机端不必等它。
    this.updateFeed.snapshotTo((f) => conn.send(f))
    // #219：成员快照排在 board 之前——看板帧本机实测 2.4MB / 13 帧，手机右上角成员图标要等它发完才出现。
    this.membersFeed.snapshotTo((f) => conn.send(f))
    this.boardFeed.snapshotTo((f) => conn.send(f))
    this.requestsFeed.snapshotTo((f) => conn.send(f))
    await this.modelsFeed.snapshotTo((f) => conn.send(f))
    this.displayFeed.snapshotTo((f) => conn.send(f))
    this.guardFeed.snapshotTo((f) => conn.send(f))
  }

  // ───────── 列表与历史 ─────────

  /**
   * 同电脑端的对话列表：「在会话中运行」的定时任务，任务对话不进列表（从所在对话进入），所在对话上打闹钟图标；
   * 独立运行的任务对话照常列出。
   */
  private taskIndex(): { hidden: Set<string>; owned: Map<string, string[]> } {
    const hidden = new Set<string>()
    const owned = new Map<string, string[]>()
    for (const t of listTasks()) {
      if (!t.ownerSessionId) continue
      hidden.add(t.sessionId)
      owned.set(t.ownerSessionId, [...(owned.get(t.ownerSessionId) ?? []), t.title])
    }
    return { hidden, owned }
  }

  /**
   * 发给手机的对话：成员会话不发；**群会话（#154）本阶段也不发**——手机端群聊还没做，
   * 把半成品暴露出去只会让手机点进去看到一条没有成员区、没有分发入口的空会话。
   * 「在会话中运行」的任务对话照发但标 hidden——不进列表，从任务详情「查看对话」进入
   * （同电脑端）；已归档的带上标记，手机在「已归档」里列出。
   */
  private visible(m: ChatSessionMeta): boolean {
    return !m.parentId && m.group !== true
  }

  private sessionList(): WebSession[] {
    const { hidden, owned } = this.taskIndex()
    const models = modelList()
    const visible = listSessions().filter((s) => this.visible(s))
    // 旧索引没带 preview 的会话（升级后第一次连接）：先按空串显示，后台逐个回填再推一帧 session（#219）。
    this.backfillPreviews(visible)
    return visible.map((m) => this.sessionView(m, owned.get(m.id), models, hidden.has(m.id)))
  }

  /**
   * 旧索引里缺 `preview` 的会话：分帧回填（每帧一条，不把主线程一口气占满），补完落一次索引；
   * 每条补上都推一帧 `session`，手机列表的预览行随之出现。只回填手机列表会展示的（可见）会话。
   */
  private backfillPreviews(metas: ChatSessionMeta[]): void {
    if (this.backfilling) return
    const todo = metas.filter((m) => m.preview === undefined).map((m) => m.id)
    if (!todo.length) return
    this.backfilling = true
    const step = (): void => {
      const id = todo.shift()
      if (!id || this.stopped) {
        this.backfilling = false
        if (!this.stopped) persistIndex()
        return
      }
      if (backfillPreview(id)) this.pushSession(id, true)
      setImmediate(step)
    }
    setImmediate(step)
  }

  private sessionView(m: ChatSessionMeta, tasks?: string[], models?: WebModel[], hidden = false): WebSession {
    const live = this.live.get(m.id)
    return {
      id: m.id,
      title: m.title || '新对话',
      personaId: m.personaId,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      // 预览读索引（metaOf 写入，每次保存刷新），不再为列表第二行把整份会话读进内存（#219）。
      preview: m.preview ?? '',
      previewRole: m.previewRole,
      busy: !!live || (getChatRuntime()?.isBusy(m.id) ?? false),
      waiting: sessionWaiting(m.id),
      status: live?.status,
      since: live?.since,
      retry: live?.retry,
      readAt: readAtOf(m.id),
      archived: m.archived || undefined,
      hidden: hidden || undefined,
      kind: m.id.startsWith('task-') ? 'task' : 'chat',
      tasks: tasks?.length ? tasks : undefined,
      ...sessionExtras(m),
      ...sessionModel(m, models)
    }
  }

  /**
   * 某会话的列表预览：优先用索引里的 `preview`（每次保存都会刷新）；旧索引缺这个字段时当场算一次
   * （只有单条会话的调用方——推送通知正文——才走这里，列表路径不读会话，见 `sessionView`）。
   */
  private previewOfMeta(m: ChatSessionMeta): { text: string; role?: 'user' | 'assistant' } {
    if (m.preview !== undefined) return { text: m.preview, role: m.previewRole }
    const s = getSession(m.id)
    return s ? previewOf(s) : { text: '' }
  }

  /**
   * 历史：before = 往前翻一页；没有 = 最新一页。要最新一页说明手机正看着这个对话：记在连接上，
   * 进行中有了新内容直接推给它（见 pushTurn）。
   */
  private history(conn: Conn, sid: unknown, before: unknown, limit: unknown): void {
    if (typeof sid !== 'string' || !getSession(sid))
      return conn.send({ t: 'err', code: 'gone', message: '这个对话不存在或已被删除。' })
    const all = loadDisplay(sid)
    // 刚载入内存的会话可能带着待确认请求（hello 时还没在缓存里的）：去抖后补进增量。
    this.requestsFeed.schedule()
    const n = typeof limit === 'number' && limit > 0 ? Math.min(limit, 200) : HISTORY_PAGE
    const older = typeof before === 'number' && before >= 0
    if (!older) {
      conn.viewing = sid
      // 切到某会话：把该会话仍 open 的交互卡补发给这台手机（对齐 useSession 给 IM 私聊补发，见 attachOpenPrompts）。
      if (conn.device) attachOpenPrompts({ channel: this.id, chatId: conn.device }, sid)
    }
    const end = older ? Math.min(before, all.length) : all.length
    const start = Math.max(0, end - n)
    const messages = toWebRange(all, start, end, getChatRuntime()?.isBusy(sid) ?? false, sid)
    // #203：一页装不下（密封后超中转单帧）就从页头整组丢消息，`start` 跟着前移（手机按它续翻）。
    const page = fitToBudget(messages, start, { t: 'history', sid, start, end, total: all.length })
    conn.send({ t: 'history', sid, messages: page.messages, start: page.start, end, total: all.length })
    // 打开最新一页 = 正看着这个会话：补发它当前的待办清单状态与待送达的插入消息（（#121）此后按变化广播）。
    if (!older) {
      this.sendTodosTo(conn, sid)
      this.sendInsertsTo(conn, sid)
      this.sendBgTo(conn, sid)
    }
  }

  /**
   * 给正看着某会话的连接发一份该会话的当前待办清单状态（#121）。
   * 打开会话时补一份；之后状态变化由 ChatTodosHub 按变化广播给所有已认证连接。
   */
  private sendTodosTo(conn: Conn, sid: string): void {
    const s = getSession(sid)
    conn.send({ t: 'plus_chat_todos', sid, state: todoState(s?.todos, s?.todoCancelled) })
  }

  /**
   * 给正看着某会话的连接发一份该会话当前待送达的插入消息（#121 阶段 2）。
   * 打开会话 / 重连拉最新一页时补一份；之后变化由 ChatInsertsHub 按变化广播给所有已认证连接。
   */
  private sendInsertsTo(conn: Conn, sid: string): void {
    conn.send({ t: 'plus_chat_inserts', sid, pending: this.chatInserts.snapshot(sid) })
  }

  /** 给正看着某会话的连接发一份该会话当前的后台任务快照（#121 阶段 3）。之后状态变化由 ChatBgHub 按变化广播。 */
  private sendBgTo(conn: Conn, sid: string): void {
    conn.send({ t: 'plus_chat_bg', sid, list: this.chatBg.take(sid) })
  }

  /**
   * 回合被停止 / 出错，未送达的插入消息退回手机输入框（#121 阶段 2）：**一次性事件**，只发正看着该会话的连接
   * （`viewersOf`），不进快照、重连不重放。附件只给文件名（手机拿不到电脑上的路径）。
   */
  private sendReturned(sid: string, event: { text: string; attachments?: InsertAttachment[] }): void {
    const frame = {
      t: 'plus_chat_returned' as const,
      sid,
      text: event.text,
      attachments: (event.attachments ?? []).map((a) => a.name)
    }
    const viewers = this.viewersOf(sid)
    for (const c of viewers) c.send(frame)
  }

  /** 正看着某个会话的手机连接（`conn.device && conn.viewing === sid`）：流式增量 / live 帧共用这一处。 */
  private viewersOf(sid: string): Conn[] {
    return [...this.conns].filter((c) => c.device && c.viewing === sid)
  }

  /**
   * 进行中这一轮有了新内容（用户消息已落进记录、又写完一段、插入的消息已送达、交付了文件）：把这一轮（从它的
   * 用户消息起）直接推给正看着这个对话的手机，不让手机收到通知再来拉一趟。
   * 成员会话走 plus 的成员帧（同形、同用 WebMessage）：原版 history 帧只认主对话。
   */
  private pushTurn(sid: string): void {
    const to = this.viewersOf(sid)
    if (!to.length) return
    const all = loadDisplay(sid)
    const start = turnStartIndex(all)
    const messages = toWebRange(all, start, all.length, getChatRuntime()?.isBusy(sid) ?? false, sid)
    const frame: WebServerFrame = getSession(sid)?.parentId
      ? memberLiveFrame(sid, messages, start, all.length)
      : { t: 'history', sid, messages, start, end: all.length, total: all.length, live: true }
    for (const c of to) c.send(frame)
  }

  /**
   * 档位变了：把「给正在看的连接按新档位重发最新一页历史」排到当前调用栈之外（#194）。
   *
   * 重发是同步重投影（`loadDisplay` + `toWebRange`，成员会话还要过 `memberHistoryPage`），会话长时
   * 能把调用方整个拖住几秒。手机 `plus_display_act` 要等 `plus_display_act_result` 才换档位文字，
   * 而这步又是在「写配置 → publishConfigChanged」的同步栈上被触发的——回执排在重发后面，手机就
   * 卡三四秒才变。写配置本身必须同步（回执要如实反映写盘结果），所以只把重发这一步挪后。
   */
  private scheduleDisplaySync(): void {
    if (this.displaySyncPending) return
    this.displaySyncPending = true
    setImmediate(() => {
      this.displaySyncPending = false
      if (this.stopped) return
      this.syncDisplayLevel()
    })
  }

  /**
   * 消息显示档位真变了（#137）：给正在看某会话的连接重发最新一页历史，手机据此按新档位重取过程块。
   * 投影本身按档位过滤（views.toWebMessages），这里只补「已加载的历史还停在旧档位」这一段；重复写同一档位不发帧。
   */
  private syncDisplayLevel(): void {
    const level = readDisplayLevel()
    if (level === this.displayLevelSeen) return
    const had = this.displayLevelSeen !== null
    this.displayLevelSeen = level
    if (!had) return
    for (const c of this.conns) {
      if (!(c.device && c.viewing)) continue
      const sid = c.viewing
      const s = getSession(sid)
      if (!s) continue
      if (s.parentId) {
        const r = memberHistoryPage(sid, undefined, undefined)
        if (r) c.send(r.frame)
        continue
      }
      const all = loadDisplay(sid)
      const end = all.length
      const start = Math.max(0, end - HISTORY_PAGE)
      const messages = toWebRange(all, start, end, getChatRuntime()?.isBusy(sid) ?? false, sid)
      const page = fitToBudget(messages, start, { t: 'history', sid, start, end, total: all.length })
      c.send({ t: 'history', sid, messages: page.messages, start: page.start, end, total: all.length })
    }
  }

  // ───────── 发送 / 停止 / 新建 / 卡片动作 ─────────

  private async sendText(conn: Conn, did: string, f: Extract<WebClientFrame, { t: 'send' }>): Promise<void> {
    const id = typeof f.sid === 'string' ? f.sid : ''
    const reply = (ok: boolean, message?: string, at?: string): void => {
      if (typeof f.cid === 'string') conn.send({ t: 'sent', cid: f.cid, sid: id, ok, message, at })
    }
    const body = typeof f.text === 'string' ? f.text.trim() : ''
    const rt = getChatRuntime()
    if (!rt) return reply(false, 'Deva 还没准备好，请稍后再试。')
    const session = getSession(id)
    if (!session) return reply(false, '这个对话不存在或已被删除。')
    if (sessionWaiting(id)) return reply(false, '对话正在等你在卡片上决定，请先处理卡片。')
    const busy = rt.isBusy(id)
    const files = takeUploads(did, f.files)
    if (!files) return reply(false, '附件已失效，请重新添加。')
    if (!body && !files.length) return reply(false, '消息为空。')
    const persona = session.personaId ? getPersona(session.personaId) : null
    const model =
      resolveModelRefOrNull(session.model) ?? resolveModelRefOrNull(persona?.model) ?? resolveDefaultModel()
    if (!model) return reply(false, '还没有可用的模型，请先在电脑端的设置里配置并选定模型。')

    // 对话正在进行：与电脑上一样插入当前这一轮，当前步骤结束后交给模型（带附件也一样，见 insertMessage）。
    if (busy) {
      const r = rt.insert({
        sessionId: id,
        text: body,
        model,
        ...(files.length ? { attachments: files } : {})
      })
      if (r.ok) return reply(true, '已插入进行中的这一轮。')
      return reply(false, r.reason === 'busy' ? '上一轮还在进行中，稍后再试。' : '没能插入这条消息。')
    }
    try {
      await rt.send({
        sessionId: id,
        text: body,
        model,
        workspaceRoot: null,
        modelRef: `${model.providerId}:${model.model}`,
        effort: session.effort ?? resolveDefaultEffort(),
        attachments: files.length ? files.map((a) => a.path) : undefined
      })
      this.fromPhone.add(id)
      reply(true, undefined, lastUserMessageId(loadDisplay(id)))
    } catch (e) {
      reply(false, (e as Error)?.message ?? String(e))
    }
  }

  private stopTurn(sid: unknown): void {
    if (typeof sid !== 'string') return
    const turnId = runningTurnOf(sid) ?? this.live.get(sid)?.turnId
    if (turnId) getChatRuntime()?.abort(turnId)
  }

  private newSession(conn: Conn, rid: unknown, personaId: unknown, sid: unknown): void {
    if (typeof rid !== 'string') return
    // 对话 id 由手机先定好（手机不等回执就进入对话页）。id 会用作对话文件名：格式不对的一律不收。
    if (typeof sid !== 'string' || !PHONE_SID_RE.test(sid)) return conn.send({ t: 'created', rid, error: '无效的对话编号。' })
    // 已经建过（同一请求重发）：直接回成功。
    if (getSession(sid)) return conn.send({ t: 'created', rid, sid })
    let pid: string | undefined
    if (typeof personaId === 'string' && personaId) {
      const p = getPersona(personaId)
      if (!p || !p.enabled) return conn.send({ t: 'created', rid, error: '这个角色已不可用。' })
      pid = personaId
    }
    createSessionFor(this.id, pid, sid)
    conn.send({ t: 'created', rid, sid })
    this.scheduleList()
  }

  private async action(conn: Conn, did: string, rid: unknown, value: unknown, form: unknown): Promise<void> {
    const reply = (ok: boolean, message: string): void => {
      if (typeof rid === 'string') conn.send({ t: 'result', rid, ok, message })
    }
    if (!value || typeof value !== 'object' || typeof (value as { k?: unknown }).k !== 'string')
      return reply(false, '无效的操作。')
    try {
      const r = await this.host!.onAction({
        chat: this.chat(did),
        user: { id: did, name: getDevice(this.id, did)?.name },
        value: value as Parameters<AdapterHost['onAction']>[0]['value'],
        form: form && typeof form === 'object' ? (form as Record<string, string | string[]>) : undefined
      })
      reply(r.ok, r.message)
    } catch (e) {
      reply(false, (e as Error)?.message ?? String(e))
    }
  }

  // ───────── 对话：归档 / 删除 / 切换模型 ─────────

  private archive(conn: Conn, rid: unknown, sid: unknown, archived: unknown): void {
    if (typeof rid !== 'string' || typeof sid !== 'string') return
    const rt = getChatRuntime()
    const on = archived === true
    if (on && rt?.isBusy(sid)) return conn.send({ t: 'result', rid, ok: false, message: '进行中的对话不能归档。' })
    const ok = !!rt?.setArchived(sid, on)
    conn.send({ t: 'result', rid, ok, message: ok ? '' : '没能归档这个对话，请稍后再试。' })
  }

  private remove(conn: Conn, rid: unknown, sid: unknown): void {
    if (typeof rid !== 'string' || typeof sid !== 'string') return
    const rt = getChatRuntime()
    if (!rt || !getSession(sid)) return conn.send({ t: 'result', rid, ok: false, message: '这个对话不存在或已被删除。' })
    rt.deleteSession(sid)
    this.live.delete(sid)
    conn.send({ t: 'result', rid, ok: true, message: '' })
  }

  private setModel(conn: Conn, rid: unknown, sid: unknown, ref: unknown): void {
    if (typeof rid !== 'string' || typeof sid !== 'string') return
    const reply = (ok: boolean, message = ''): void => conn.send({ t: 'result', rid, ok, message })
    if (typeof ref !== 'string' || !modelList().some((m) => m.ref === ref)) return reply(false, '这个模型已不可用。')
    if (!getChatRuntime()?.setModel(sid, ref)) return reply(false, '这个对话不存在或已被删除。')
    reply(true)
    this.pushSession(sid, true)
  }

  // ───────── 设备：推送订阅 / 改名 / 断开 ─────────

  private setPush(conn: Conn, did: string, rid: unknown, sub: unknown): void {
    const reply = (ok: boolean, message = ''): void => {
      if (typeof rid === 'string') conn.send({ t: 'result', rid, ok, message })
    }
    if (sub === null) {
      patchDevice(this.id, did, { push: undefined })
      return reply(true)
    }
    const s = sub as WebPushSub
    if (!s || typeof s.endpoint !== 'string' || !s.keys || typeof s.keys.p256dh !== 'string' || typeof s.keys.auth !== 'string')
      return reply(false, '推送订阅无效。')
    if (!/^https:\/\//.test(s.endpoint) || s.endpoint.length > 1000) return reply(false, '推送订阅无效。')
    patchDevice(this.id, did, { push: { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth } } })
    reply(true)
  }

  private rename(conn: Conn, did: string, rid: unknown, name: unknown): void {
    const n = typeof name === 'string' ? name.trim().slice(0, 40) : ''
    if (typeof rid !== 'string') return
    if (!n) return conn.send({ t: 'result', rid, ok: false, message: '名字不能为空。' })
    patchDevice(this.id, did, { name: n })
    this.devicesChanged()
    conn.send({ t: 'result', rid, ok: true, message: '' })
  }

  private async bye(did: string): Promise<void> {
    await removeDevice(this.id, did)
    this.dropDevice(did)
    this.devicesChanged()
  }

  // ───────── 推送 ─────────

  /** 给不在前台的设备推通知（电脑前有人时 skipIfDesk 的不推）。 */
  private notifyDevices(msg: Omit<PushMessage, 'deskId'>, opts: { only?: string; skipIfDesk?: boolean } = {}): void {
    if (opts.skipIfDesk && atDesktop()) return
    for (const d of listDevices(this.id)) {
      const dev = d as { id: string; push?: WebPushSub }
      if (!dev.push || (opts.only && dev.id !== opts.only)) continue
      if ([...this.conns].some((c) => c.device === dev.id && c.visible)) continue
      void sendPush(this.id, dev.push, { ...msg, deskId: this.opts.deskId }).then((r) => {
        if (r === 'gone') patchDevice(this.id, dev.id, { push: undefined })
      })
    }
  }

  // ───────── 会话总线：进行中的状态与结束 ─────────

  private onEvent({ turnId, sessionId, event }: ChatEventPayload): void {
    if (this.stopped) return
    const cur = this.live.get(sessionId)
    const mine = cur?.turnId === turnId ? cur : undefined
    /** 改这一轮的进行中状态；有变化就推给手机（now = 不等限频）。 */
    const touch = (patch: Partial<Live>, now = false): void => {
      const base: Live = mine ?? { turnId, since: Date.now(), dirty: false }
      const next = { ...base, ...patch }
      this.live.set(sessionId, next)
      if (!mine || next.status !== base.status || next.retry !== base.retry) this.pushSession(sessionId, now)
    }
    switch (event.type) {
      case 'turn_start':
        // 本轮的用户消息已在对话记录里：马上推给正看着的手机（别处发起的一轮也立刻看到这条消息）。
        touch({ status: '正在处理…', retry: undefined, dirty: false }, true)
        return this.pushTurn(sessionId)
      case 'text_delta':
        if (mine) {
          mine.dirty = true
          if (mine.retry) touch({ retry: undefined })
        }
        return
      case 'insert':
        if (mine) mine.dirty = true
        return
      case 'tool_call':
        if (event.depth || event.bg) return
        if (mine && event.name === 'present_files') mine.dirty = true
        return touch({ status: `${TOOL_HINTS[event.name] ?? '正在调用工具'}…`, retry: undefined })
      case 'ask_user':
      case 'plan_review':
      case 'mount_request':
        return touch({ status: '等待你的决定', retry: undefined })
      case 'interaction_resolved':
        return touch({ status: '正在处理…', retry: undefined })
      case 'reconnecting':
        return touch({ retry: `连接中断，正在重连（${event.attempt}/${event.max}）` })
      case 'auto_retry':
        return touch({ retry: `${RETRY_TEXT[event.reason] ?? '正在重试'}（${event.attempt}/${event.max}）` })
      case 'error':
        return touch({ status: undefined, retry: undefined })
      case 'done':
        this.live.delete(sessionId)
        this.pushSession(sessionId, true)
        // 落盘与标题更新可能晚于 done 事件：稍后再推一次，并据此发「回复完成」推送。
        setTimeout(() => {
          this.pushSession(sessionId, true)
          this.notifyDone(sessionId)
        }, 600)
        return
      default:
        return
    }
  }

  /** 这一步已落进对话记录：上一步以来有新的正文 / 插入的消息 / 交付的文件，就推给正看着的手机。 */
  private onStepSaved(sid: string): void {
    const l = this.live.get(sid)
    if (this.stopped || !l?.dirty) return
    l.dirty = false
    // 先后边界（#121）：先把节流窗口里未发的增量 flush 出去，再推整轮 live 帧（中间不能 await）。
    // 反过来的话，最后一步的 live 帧之后还会冒出一帧尾量 delta，手机会把它当新内容再画一遍。
    this.chatStream.flush(sid)
    this.pushTurn(sid)
  }

  private notifyDone(sid: string): void {
    const phoneTurn = this.fromPhone.delete(sid)
    const m = listSessions().find((s) => s.id === sid)
    if (!m || m.parentId || m.archived) return
    const pv = this.previewOfMeta(m)
    if (pv.role !== 'assistant' || !pv.text) return
    const persona = m.personaId ? getPersona(m.personaId) : null
    this.notifyDevices(
      { title: m.title || '新对话', body: `${persona?.name ?? 'Deva'}：${pv.text}`, sid, tag: sid },
      { skipIfDesk: !phoneTurn }
    )
  }

  /** 推某对话的最新摘要（限频；immediate 跳过限频）。 */
  private pushSession(sid: string, immediate = false): void {
    if (this.stopped || !this.conns.size) return
    const wait = immediate ? 0 : Math.max(0, (this.pushedAt.get(sid) ?? 0) + PUSH_MIN_MS - Date.now())
    const cur = this.pushTimers.get(sid)
    if (cur) {
      if (!immediate) return
      clearTimeout(cur)
    }
    this.pushTimers.set(
      sid,
      setTimeout(() => {
        this.pushTimers.delete(sid)
        this.pushedAt.set(sid, Date.now())
        const m = listSessions().find((s) => s.id === sid)
        const { hidden, owned } = this.taskIndex()
        if (!m) {
          // 会话没了：流式增量与待办 / 插入消息指纹一并丢掉，免得同 id 重建时沿用旧状态。
          this.chatStream.forget(sid)
          this.chatTodos.forget(sid)
          this.chatInserts.forget(sid)
          this.chatBg.forget(sid)
          return this.broadcast({ t: 'session_gone', sid })
        }
        // 成员会话不进原版对话列表（由 plus 成员帧下发）：它变了不发 session_gone，免得手机当成这个对话没了。
        if (!this.visible(m)) return
        this.broadcast({ t: 'session', s: this.sessionView(m, owned.get(m.id), undefined, hidden.has(m.id)) })
      }, wait)
    )
  }

  /** 对话列表变了（新建 / 删除 / 归档 / 改标题）：整份重推（去抖）。 */
  private scheduleList(): void {
    if (this.stopped || this.listTimer) return
    this.listTimer = setTimeout(() => {
      this.listTimer = null
      if (!this.conns.size) return
      this.broadcast({ t: 'sessions', list: this.sessionList() })
      // 任务的状态、所在对话的标题、任务对话在不在都会跟着变：一并重发（很小）。
      this.broadcast({ t: 'tasks', list: taskList() })
    }, 300)
  }

  // ───────── plus 扩展：看板只读 + 写操作 ─────────

  private capsFrame(): WebServerFrame {
    return {
      t: 'plus_caps',
      v: PLUS_PROTOCOL_VERSION,
      features: ['board', 'board-write', 'members', 'requests', 'models', 'display', 'update', 'preview', 'chat', 'rewind', 'chat-bg', 'thinking', 'guard']
    }
  }

  /** plus 的只读下发（看板 / 成员 / 待确认请求）用的发送器：一条已认证连接都没有时返回 null（feed 不发、也不动基线）。 */
  private feedBroadcast(): ((f: WebServerFrame) => void) | null {
    if (![...this.conns].some((c) => c.device)) return null
    return (f) => this.broadcast(f)
  }

  private broadcast(frame: WebServerFrame): void {
    for (const c of this.conns) if (c.device) c.send(frame)
  }

  private emit(did: string, frame: WebServerFrame): void {
    for (const c of this.conns) if (c.device === did) c.send(frame)
  }

  private chat(did: string): ChatAddress {
    return { channel: this.id, chatId: did }
  }

  // ───────── RemoteAdapter：hub 推来的交互卡与通知 ─────────

  /** 回合卡片 / 聊天式回复 / 正在输入 / 删消息：手机版不经 hub 的私聊绑定，这些永远不会被调用。 */
  async renderTurn(): Promise<MessageHandle | undefined> {
    return undefined
  }
  async sendReply(): Promise<MessageHandle | undefined> {
    return undefined
  }
  async startTyping(): Promise<void> {}
  async stopTyping(): Promise<void> {}
  async deleteMessage(): Promise<void> {}

  async renderPrompt(chat: ChatAddress, view: PromptView): Promise<MessageHandle | undefined> {
    const prev = this.prompts.get(view.key)
    // 成员在等你的卡显示在主对话里（手机上看不到成员对话），通知也点进主对话。
    const member = prev?.member ?? promptMember(view)
    const p: WebPrompt = { view, at: prev?.at ?? Date.now(), ...(member ? { member } : {}) }
    if (view.state === 'open') this.prompts.set(view.key, p)
    else this.prompts.delete(view.key)
    this.emit(chat.chatId, { t: 'prompt', p })
    const sid = member?.sid ?? view.sessionId
    this.pushSession(sid)
    const mark = `${view.key}|${chat.chatId}`
    if (view.state !== 'open') this.promptPushed.delete(mark)
    else if (!this.promptPushed.has(mark)) {
      this.promptPushed.add(mark)
      const title = member ? getSession(sid)?.title || '新对话' : view.sessionTitle || 'Deva'
      this.notifyDevices(
        { title, body: member ? memberWaitText(view, member) : promptText(view), sid, tag: sid },
        { only: chat.chatId, skipIfDesk: !this.fromPhone.has(sid) }
      )
    }
    return view.key
  }

  async sendNotice(chat: ChatAddress, view: NoticeView): Promise<MessageHandle | undefined> {
    const id = `n${++this.seq}`
    this.emit(chat.chatId, {
      t: 'notice',
      n: { id, at: Date.now(), title: view.title, text: view.text, tone: view.tone, sessionId: view.sessionId }
    })
    this.notifyDevices(
      { title: view.title || 'Deva', body: view.text, sid: view.sessionId, tag: view.sessionId ?? id },
      { only: chat.chatId }
    )
    return id
  }

  /** 手机版的「私聊」就是设备本身。 */
  async openDirect(userId: string, view: NoticeView): Promise<string | undefined> {
    await this.sendNotice(this.chat(userId), view)
    return userId
  }
}

/** 交互卡的推送正文。 */
function promptText(view: PromptView): string {
  switch (view.kind) {
    case 'ask':
      return `想问你：${view.questions[0]?.question ?? '有问题需要你回答'}`
    case 'plan':
      return '计划写好了，等你批准'
    case 'mount':
      return '需要你选一个文件夹'
    case 'dispatch':
      return '可以另开一个工作区做这件事'
    case 'autotask':
      return `请确认定时任务「${view.title}」`
    case 'agent':
      return `请确认新角色「${view.name}」`
  }
}

/** 移除设备：hub 删白名单与绑定，再删设备密钥。 */
export async function removeDevice(botId: ChannelId, did: string): Promise<void> {
  removePairedUser(botId, did)
  await forgetDeviceKey(botId, did)
}
