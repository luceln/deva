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
  /**
   * 不在 `history` 里的新内容（二开流式草稿）：值 / 引用一变就按「在底部才跟随」的规则再贴一次底。
   * 草稿每次增量都换新对象（`mobile-plus/features/chat/stream-draft.ts`），直接传它即可。缺省只看原有依赖。
   */
  followKey?: unknown
  /**
   * afterOutgoing 里已经画了「正在写的回复」（流式草稿）时为 true：原版那三个跳动的点不再渲染（独立的一组和
   * 末尾回复里的都不画）。只藏点会留下头像 + 空的 ga__col，所以必须整组不渲染。缺省 = 原版照旧显示。
   */
  dotsHidden?: boolean
  /** 包住 Composer（状态行 + 停靠区）。 */
  footer?(composer: ReactNode): ReactNode
  /** 输入框扩展（#121 阶段 2）：引用条、/ 指令与 @ 提及联想、提交前拦截。缺省 = 原版输入框。 */
  composer?: ComposerExt
  /** 长按（电脑浏览器右键）一条消息：给出消息 id、角色与纯文本（助手消息取各段正文拼接）。 */
  onMessageLongPress?(m: MessagePress): void
  /** 用户消息正文的自定义渲染（引用分段、@ 提及上色）；返回 null / undefined 交回原版纯文本。 */
  renderUserText?(text: string): ReactNode
}

/** 长按一条消息时给二开层的信息。 */
export interface MessagePress {
  id: string
  role: 'user' | 'assistant'
  /** 消息的纯文本（没有文字的消息为空串）。 */
  text: string
}

/** 输入框联想候选（`/` 指令与 `@` 提及共用一份形状）。 */
export interface ComposerSuggestItem {
  /** 稳定键（列表渲染用）。 */
  key: string
  /** 写回输入框的名字（不含 `/` `@` 前缀）。 */
  name: string
  /** 候选行主文字（缺省用 name）。 */
  label?: string
  /** 副说明（指令用途 / 成员职责）。 */
  desc?: string
  /** 名字后的短标签（「成员」）。 */
  tag?: string
}

export interface ComposerSuggest {
  /** 浮层标题（「指令」/「请成员协助」）。 */
  title: string
  items: ComposerSuggestItem[]
}

/** #286：撤回排队消息后要放回输入框的附件（已上传，uid 可直接再次发送；preview 是手机本机预览）。 */
export interface ComposerAttachment {
  uid: string
  name: string
  preview?: string
}

/** #286：一次附件放回。`seq` 每次放回递增，原版输入框按它只注入一次。 */
export interface ComposerAttachments {
  seq: number
  files: ComposerAttachment[]
}

/**
 * 输入框扩展（#121 阶段 2）：缺省字段一律不生效，行为与原版输入框完全一致。
 * 原版只负责「文字 / 附件 / 发送」这些通用动作；正文草稿、引用、指令、提及都由二开层在这里挂进来。
 */
export interface ComposerExt {
  /** 受控正文（二开层按会话存草稿、接退回的插入消息）：给了就由二开层持有，原版只在编辑时回调 `onTextChange`。 */
  text?: string
  onTextChange?(text: string): void
  /** #286 撤回排队消息后放回输入框的附件：`seq` 一变就追加进待发列表（已上传，uid 直接可用）。 */
  attachments?: ComposerAttachments
  /** 原版把 `attachments` 注入待发列表后回调，二开层据此清掉待放回的那份。 */
  onAttachmentsTaken?(seq: number): void
  /** 输入框上方的一行（引用条等），返回 null 不占位。 */
  top?: ReactNode
  /** 按当前文字与光标位置给联想候选；没有候选返回 null。 */
  suggest?(text: string, caret: number): ComposerSuggest | null
  /** 采纳候选：返回替换后的整段文字与光标位置。 */
  pick?(text: string, caret: number, item: ComposerSuggestItem): { text: string; caret: number }
  /** 实际发出的文本（引用在前、空一行接正文）。缺省用输入框原文。 */
  compose?(text: string): string
  /**
   * 提交前拦截（发送键 / 回车都走这里）：
   *  - 'send'：照常发送（正文取 `compose` 的结果）；
   *  - 'handled'：二开层已处理（如 /rewind 打开了回滚面板），输入框清空、不发送；
   *  - 'keep'：不发送也不清空（如回合进行中敲了本地指令）。
   */
  submit?(text: string, ctx: { insert: boolean }): 'send' | 'handled' | 'keep'
}
