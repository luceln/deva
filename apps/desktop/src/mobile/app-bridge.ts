import type { ReactNode } from 'react'
import type { WebClientFrame, WebServerFrame, WebSession, WebPersona, WebPart, WebDelivered } from '../shared/remote-web'
import type { Auth } from './link'
import type { CachedHistory } from './cache'
import type { Link } from './link'
import type { Outbox } from './outbox'
import type { Page, Store } from './App'

/**
 * 入口注入的可选扩展：原版 App 只认这些字段，不关心扩展拿它们做什么。
 * 不传时 App 的行为与没有这份文件时完全一致（原版构建不会加载扩展实现）。
 */
export interface AppBridge {
  /** 没有就按本机凭证启动（原版行为）。 */
  initialTarget?(): { deskId: string; computer: string; auth: Auth; pairing: boolean } | null
  initialDesks?(): Store['desks']
  /** 没有就 `new Link(...)`。 */
  createLink?(deskId: string, auth: Auth, events: LinkEventsOf, deviceName: string): Link
  /** 连接换了：给出新连接的 send（`null` = 断开）。 */
  onLink?(send: ((f: WebClientFrame) => boolean) | null): void
  /** 每收到一帧都会调（含 `ok` 与未知帧）。 */
  onFrame?(f: WebServerFrame): void
  /** 系统返回：返回 true 表示本次 popstate 已消费，页面栈不动。 */
  onPop?(e: PopStateEvent): boolean
  /** 响应式部分。入口传稳定引用，App 每次渲染固定调一次；返回值各页面插槽用。 */
  use?(api: AppBridgeApi): AppBridgeState
}

export type LinkEventsOf = ConstructorParameters<typeof Link>[2]

/** hook 需要从 App 拿到的状态与操作（每次渲染都是新对象，hook 内不要存）。 */
export interface AppBridgeApi {
  link: Link | null
  hist: Map<string, CachedHistory>
  sessions: Map<string, WebSession>
  personas: Map<string, WebPersona>
  /** 当前页是对话页时的 sid，否则 null。 */
  topSid: string | null
  /** 发件箱读的历史视图（成员会话也认得）：hook 里可覆盖成合并后的 Map。 */
  outboxHistRef: { current: Map<string, CachedHistory> }
  toast(text: string, ok?: boolean): void
  open(p: Page): void
  back(): void
  outbox: Outbox
}

export interface AppBridgeState {
  onFrame?(f: WebServerFrame): void
  /** 扩展自己的页面（看板 / 卡片 / 归档等）；返回 null 交回原版页面。 */
  renderPage?(page: Page): ReactNode | null
  /** 对话页插槽。 */
  chatExt?: ChatExt
  /** 抽屉底部追加的入口（设置按钮之前）。 */
  drawerExtra?: ReactNode
  /** 设置页「管理」与「提醒与显示」之间追加的分组。 */
  settingsExtra?: ReactNode
  /** 设置页「提醒与显示」分组里、字号行之后追加的一行（#137 显示档位）。 */
  settingsDisplay?: ReactNode
  /** 交付文件页的整块内容插槽（#138 阶段 2 PC 原型缩放预览）：返回节点则替代原版取字节预览，返回 null 交回原版。 */
  filePreview?(args: { sid: string; file: WebDelivered }): ReactNode | null
}

/**
 * 对话页插槽：原版 ChatPage 的可选 `ext`，缺省字段一律走原逻辑。
 * 当前会话的身份 / 历史 / 运行态 / 标题栏 / 底部停靠区 / 内联请求卡都从这里给。
 */
export interface ChatExt {
  /** 追加到根节点的 class（`mx` 之类的作用域类）。 */
  className?: string
  session?: WebSession
  history?: CachedHistory
  persona?: WebPersona
  seed?: string
  busy?: boolean
  waiting?: boolean
  /** 气泡上方显示的发言人（成员会话里是成员名）。 */
  speaker?: string
  emptyText?: string
  /**
   * 当前是成员会话时，填该成员的会话 id（= 成员 id）。给了它，页面会把归属这个成员的交互卡
   * （`p.member.id` 或 `p.view.sessionId` 等于它）也当成本页自己的卡渲染，让成员会话里也能看到
   * 并答复它的审批 / 计划 / 挂载卡（#143）。主对话页不填。
   */
  memberId?: string
  hideMemberAsks?: boolean
  /** 进入 / 更新时拉最新一页（缺省走 `link.history(sid)`）。 */
  loadLatest?(): void
  /** 往前翻页（缺省走 `link.history(sid, { before })`）。 */
  loadOlder?(before: number): void
  /** 整体替换标题栏左侧内容（成员身份标题栏）。 */
  header?: ReactNode
  headerClass?: string
  /** 标题栏右侧追加（「更多」按钮之前）。 */
  headerExtra?: ReactNode
  /** 自定义 part 渲染（#137）：返回 null 隐藏该 part，返回 undefined 交回原版渲染。 */
  renderPart?(p: WebPart): ReactNode | null | undefined
  /** 发件箱之后追加的内联卡。 */
  afterOutgoing?: ReactNode
  /** 包住 Composer（状态行 + 停靠区）。 */
  footer?(composer: ReactNode): ReactNode
}
