/**
 * 输入框：草稿、/指令、插话胶囊；模型、思考等级与上下文占用在 ModelPanel.tsx。
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  Clock,
  FolderPlus,
  Paperclip,
  Plus,
  Puzzle,
  RotateCcw,
  Shrink,
  Square,
  UserPlus,
  X
} from 'lucide-react'
import {
  triggerReplaceEnd,
  useComposerEditor,
  type ComposerKey,
  type ComposerTrigger
} from './composer-editor'
import { AttachmentList } from './attachments'
import type { Persona } from '../mock/extensions'
import { TodoCapsule } from '../features/chat/Todos'
import { BackgroundCapsule } from '../features/chat/BackgroundTasks'
import { BrowserCapsule } from '../features/browser/BrowserCapsule'
import { useDockOrder } from '../features/chat/dockOrder'
import type { MemberProgressGroup } from '../../../shared/chat-protocol'
import { type AttachKind, type SendAttachment, useChatState, useChatActions } from '../store/chat'
import { rolesAllow, useExtensions } from '../store/extensions'
import { NEW_MEMBER_TOKENS, mentionRanges } from '../../../shared/mention'
import { formatDuration } from '../features/chat/blocks'
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import {
  COMPOSER_DEFAULT,
  ResizeHandle,
  clampComposer,
  loadLayout,
  saveLayout,
  useViewport
} from './resizable'
import {
  avatarDataUri,
  parseAvatarSpec
} from '../components/humation'
import { samePath, DEFAULT_PERSONA_ID, fill, AvatarStack, Avatar } from './shell-common'
import { useAnchoredPopover } from './use-anchored-popover'
import { GitWidget, WorkspaceMenu } from './GitWidget'
// 模型与思考等级、上下文占用在同一块 ModelPanel 里（上游 9daa64f 重写）。
// 二开的「模型失效标红 + 批量替换」已嫁接到上游三贴片形态上（见 ModelPanel.tsx）：失效时模型贴片换成
// BrokenChip（chip is-broken）并直接开「模型总览」对话框；密钥用不了的服务商由 ModelMenu 的 blocked 标成不可选。
import { leadingQuote, quotePlain, withQuote } from '../../../shared/quote'
import { ModelPanel } from './ModelPanel'

/**
 * 一次挑选返回的附件（与 preload PickedAttachment 结构一致）；拖入 / 粘贴的文件夹也放这里，kind 为 folder。
 * kind 为 file：内容读不进消息（Word 等格式、超过体积上限），发送时只把位置交给模型。
 */
interface Picked {
  path: string
  name: string
  ext: string
  size: number
  kind: 'image' | 'document' | 'text' | 'folder' | 'file' | 'unsupported'
  supported: boolean
  reason?: string
}

/**
 * 输入框「/ 指令」联想的一个候选项。
 * `command` = 渲染层自有指令（/compact 见 store/chat 的手动压缩分支；/rewind 在 Composer.submit 拦截）；
 * `skill` = 已启用技能，由主进程按 `/name` 匹配并把 SKILL.md 正文预置进本轮消息。
 */
export interface SlashCommand {
  name: string
  desc: string
  /**
   * mention = 「@ 成员 / 角色」联想（光标处的词以 @ 开头时），采纳后写回 `@name `；
   * newMember = 「新建成员」，采纳后写回 `@新建成员 `（name 即此标记，见 shared/mention.ts），接着写需求。
   */
  kind: 'command' | 'skill' | 'mention' | 'newMember'
  /** mention：候选的头像。 */
  persona?: Persona
  /** mention：已是本对话成员（名字后标「成员」）。 */
  member?: boolean
  /** 浮层里显示的名字（缺省按 kind 写成 `@name` / `/name`）。 */
  label?: string
}

/**
 * 各会话未发送的输入（正文 + 待发附件），按会话 id 存在内存里：切走时存下、切回来接着写，也不会把 A 会话
 * 没写完的内容带到 B。只存非空的；不落盘，重启应用后清空。
 * 会话列表据此在其他会话行上显示「[草稿] …」（见 useDraftPreview）：只在进出会话时变动，打字不刷新列表。
 */
type ComposerDraft = { text: string; pending: Picked[]; quote?: string }

/**
 * 输入框预填（一次性、不发送）：nonce 使相同文本也能重复触发。quote=true 时 text 是引用（`> ` 格式），放进引用条；
 * 否则整体替换输入框（开头的引用拆回引用条，见 leadingQuote）。
 */
export type ComposerPrefill = { text: string; nonce: number; quote?: boolean }

const composerDrafts = new Map<string, ComposerDraft>()

const draftListeners = new Set<() => void>()

/** 写入（null = 清除）某会话的草稿，并通知会话列表。 */
function setComposerDraft(id: string, draft: ComposerDraft | null): void {
  if (draft) composerDrafts.set(id, draft)
  else if (!composerDrafts.delete(id)) return
  for (const notify of draftListeners) notify()
}

function subscribeDrafts(onChange: () => void): () => void {
  draftListeners.add(onChange)
  return () => {
    draftListeners.delete(onChange)
  }
}

/**
 * 正在显示的输入框（随会话切换更新）：插入的消息被撤回或退回时，正是这个会话就直接放回输入框，否则并进那个
 * 会话的草稿（见 restoreToComposer）。
 */
let liveComposer: { sessionId: string; restore: (text: string, attachments: Picked[]) => void } | null = null

/** 把放回来的附件并进待发附件：排在已有的之前（同文字），按路径去重。 */
function mergePicked(back: Picked[], cur: Picked[]): Picked[] {
  if (!back.length) return cur
  const seen = new Set(back.map((p) => p.path))
  return [...back, ...cur.filter((p) => !seen.has(p.path))]
}

/**
 * 把文字与附件放回某会话的输入框：文字排在已有内容之前，中间空一行。开头的引用放回引用条；引用条里已有引用时，
 * 这段引用就留在文字里（不覆盖用户新放的引用）。附件（撤回或退回的插入消息带的）放回待发附件。
 */
export function restoreToComposer(sessionId: string, text: string, attachments: SendAttachment[] = []): void {
  if (!text.trim() && !attachments.length) return
  // 这些附件发出去之前就在待发附件里，路径仍是主进程授权过的。
  const back: Picked[] = attachments.map((a) => ({
    path: a.path,
    name: a.name,
    ext: '',
    size: a.size ?? 0,
    kind: a.kind,
    supported: true
  }))
  if (liveComposer?.sessionId === sessionId) {
    liveComposer.restore(text, back)
    return
  }
  const d = composerDrafts.get(sessionId)
  const lq = text.trim() && !d?.quote ? leadingQuote(text) : null
  const body = lq ? lq.rest : text
  setComposerDraft(sessionId, {
    text: d?.text.trim() ? (body ? `${body}\n\n${d.text}` : d.text) : body,
    pending: mergePicked(back, d?.pending ?? []),
    quote: lq?.quote ?? d?.quote
  })
}

/**
 * 用户添加过的附件描述，按绝对路径索引。
 *
 * 为什么要缓存：撤回 / 回合结束退回时，主进程只能给回**路径**（`withdraw-inserts` 的返回值与
 * `inserts_returned` 事件都是 `string[]`），而输入框的附件条需要 `kind` / `size` / `supported`。
 * 后三者的判定规则在主进程（`services/attachments.ts`），渲染层重算一遍必然漂移——某天主进程加了
 * 一种新格式，这里就会把用户能发的文件标成不支持。故直接记住当初 `pickAttachments` /
 * `pasteAttachment` 给的那份描述，原样还回去。
 *
 * 命中率：这些路径都来自本次 renderer 会话里用户自己加的附件，而待送达的插入消息只活在内存里，
 * 所以撤回 / 退回时一定命中。查不到时的兜底见 `pickedOfPath`。
 */
const pickedByPath = new Map<string, Picked>()

/**
 * 把退回的附件并进草稿已有的附件里，按路径去重。
 *
 * 为什么去重：同一张图可能被贴两次（第一张还在草稿里、第二张随插话退回），
 * 重复的 chip 没法分辨，用户删一个还剩一个，只会觉得「怎么还在」。
 */
export function mergeDraftAttachments(cur: Picked[], paths: string[]): Picked[] {
  if (paths.length === 0) return cur
  const seen = new Set(cur.map((c) => c.path))
  const add = paths.filter((p) => !seen.has(p)).map(pickedOfPath)
  return add.length ? [...cur, ...add] : cur
}

/**
 * 待发附件描述 → 发送用的附件（`send` / `insert` 同一套）。
 *
 * `kind` 里的 `unsupported` 已被 `supported` 过滤掉，故收窄时断言成 `AttachKind`；
 * 文件夹不报 `size`（它没有意义，主进程也不会为目录算体积）。两处（普通发送、插话）共用一份，
 * 免得将来只改了一处、另一处漏了某个字段。
 */
export function toSendAttachments(picked: Picked[]): SendAttachment[] {
  return picked.map((p) => ({
    path: p.path,
    name: p.name,
    kind: p.kind as AttachKind,
    ...(p.kind === 'folder' ? {} : { size: p.size })
  }))
}

/**
 * 路径 → 附件描述。优先用缓存里那份**原样**描述；查不到时按扩展名做最小兜底。
 *
 * 兜底为什么把 `supported` 判成 true：查不到说明这份描述不在本会话缓存里（理论上不该发生）。
 * 此时宁可先放回输入框让用户看见、由主进程在发送时做最终判定（它才是权威），
 * 也不要在这里按扩展名悄悄判成「不支持」把图丢掉——图丢了用户只能重新截。
 */
export function pickedOfPath(path: string): Picked {
  const hit = pickedByPath.get(path)
  if (hit) return hit
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  const kind: Picked['kind'] = /^(png|jpe?g|gif|webp|bmp|svg)$/.test(ext) ? 'image' : 'file'
  return { path, name, ext, size: 0, kind, supported: true }
}

/**
 * 待送达的插入消息（输入框上方，与待办清单、后台任务胶囊同一排）：回合进行中插入、当前步骤还没结束的消息。
 * 「撤回」把文字与附件放回输入框，可以改完再插入；送达后胶囊消失，消息出现在执行步骤里。多条显示条数，送达时合并成一条。
 * 带附件的在文字后加一枚回形针（多个时带数量），附件名挂在悬停上——胶囊文字最多 160px，写文件名会把正文挤没；
 * 只有附件没有文字时，文字位置写附件名（多个写「N 个附件」）。
 */
function InsertCapsule({
  sessionId,
  ackAt,
  ackText
}: {
  sessionId: string
  /** 最近一次插入成功的时刻（0 = 没插过）：据此显示「已收到 / 已读」这两个瞬时回执。 */
  ackAt: number
  ackText: string
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { pendingInserts } = useChatState()
  const { withdrawInserts } = useChatActions()
  const [busy, setBusy] = useState(false)
  const order = useDockOrder(pendingInserts.length > 0 || !!ackAt, sessionId)
  // 每 400ms 刷一次，让「已收到」自然过渡到「排队中」、「排队中」到「已读」。
  const [tick, setTick] = useState(Date.now())
  useEffect(() => {
    if (!ackAt && pendingInserts.length === 0) return
    const id = window.setInterval(() => setTick(Date.now()), 400)
    return () => window.clearInterval(id)
  }, [ackAt, pendingInserts.length])
  const since = ackAt ? tick - ackAt : Number.POSITIVE_INFINITY
  const phase: 'received' | 'queued' | 'read' | null =
    pendingInserts.length > 0
      ? since < 700
        ? 'received'
        : 'queued'
      : since < 2600
        ? 'read'
        : null
  if (pendingInserts.length === 0 && phase !== 'read') return null
  const readOnly = pendingInserts.length === 0
  const words = readOnly ? ackText : pendingInserts.map((p) => p.text).filter(Boolean).join('  ')
  const files = readOnly ? [] : pendingInserts.flatMap((p) => p.attachments)
  const text =
    words || (files.length === 1 ? files[0] : t('cf.insert.files').replace('{n}', String(files.length)))
  const title = [words, ...files.map((name) => `[${name}]`), t('cf.insert.pendingHint')].filter(Boolean).join('\n')
  const withdraw = (): void => {
    setBusy(true)
    void withdrawInserts()
      .then((back) => restoreToComposer(sessionId, back.text, back.attachments))
      .finally(() => setBusy(false))
  }
  const phaseKey =
    phase === 'received' ? 'cf.insert.received' : phase === 'queued' ? 'cf.insert.queued' : 'cf.insert.read'
  return (
    <div className="cf-ins" style={{ order }}>
      {/* 消息文字最多 160px（见 .cf-dock），完整内容挂在悬停上 */}
      <div className={`cf-bg__pill cf-ins__pill${readOnly ? ' is-read' : ''}`} title={title}>
        <Clock size={13} className="cf-ins__icon" />
        <span className="cf-bg__label cf-ins__label">{t('cf.insert.pending')}</span>
        <span className="cf-bg__name">{text}</span>
        {files.length > 0 && (
          <span className="cf-ins__files">
            <Paperclip size={12} />
            {/* 没有文字时数量已写在「N 个附件」里，不再重复 */}
            {files.length > 1 && words && files.length}
          </span>
        )}
        {!readOnly && pendingInserts.length > 1 && (
          <span className="cf-ins__count">{t('cf.insert.count').replace('{n}', String(pendingInserts.length))}</span>
        )}
        {/* P1-3 回执标签：已收到 → 排队中 → 已读（送达）。只读（已读）时不再给撤回键。 */}
        <span className={`cf-ins__state is-${phase ?? 'queued'}`}>{t(phaseKey)}</span>
        {!readOnly && (
          <button type="button" className="cf-bg__stop" disabled={busy} onClick={withdraw}>
            {t('cf.insert.withdraw')}
          </button>
        )}
      </div>
    </div>
  )
}

/**
 * 等主角色汇总的成员进度（对比稿 design/member-chat.html 方案 G1）：对话末尾一条居中的灰底提醒，已完成成员的头像
 * 叠放（最多 3 个，超出同技能「可用角色」的 +N），后面写「前端已完成」；多于一位时只写「2 位成员已完成」，不列名字。
 * 第一位完成前不显示（派发那条回复已写明交给了谁）；全部交回时主进程删去该组，提示随之消失，主角色接着汇总。
 * 出错 / 被停止的交给主角色处理，这里不出现。悬停看每位的状态。
 */
export function MemberProgressNotice({
  ownerName,
  faceOf
}: {
  ownerName: string
  faceOf: (sid: string) => Persona | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { memberProgress } = useChatState()
  const shown = memberProgress
    .map((g) => ({ g, done: g.items.filter((i) => i.status === 'done') }))
    .filter((x) => x.done.length > 0)
  /* #224：还在做的那项带 `task`（任务标题）与 `since`（开始时间）——悬停里写「正在做「任务」　已用 1 分 20 秒」，
     已用时要走，所以有带 since 的进行中项时每秒重渲染一次（同 MemberBar 的用时）。 */
  const ticking = shown.some(({ g }) => g.items.some((i) => i.status === 'running' && typeof i.since === 'number'))
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!ticking) return
    const id = window.setInterval(() => setTick((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [ticking])
  if (!shown.length) return null
  return (
    <>
      {shown.map(({ g, done }, k) => {
        const faces = done.flatMap((i) => {
          const p = faceOf(i.sid)
          return p ? [p] : []
        })
        const text =
          done.length === 1
            ? fill(t('cf.member.progressOne'), { name: done[0].name })
            : fill(t('cf.member.progressMany'), { n: String(done.length) })
        const title = [
          ...g.items
            .filter((i) => i.status === 'done' || i.status === 'running')
            .map((i) => progressItemLine(i, t)),
          fill(t('cf.member.progressHint'), { owner: ownerName })
        ].join('\n')
        return <MemberProgressPill key={k} text={text} tip={title} faces={faces} />
      })}
    </>
  )
}

/**
 * 一条进度胶囊 + 悬停提示。
 *
 * 不用原生 `title`：提示里带「已用 N 秒」，每秒更新会让 Chromium 把原生 tooltip 关掉再一次重开
 * （title 属性一变就重置），悬停时看起来一闪一闪、不常驻（#273）。改成自绘只读浮层，复用看板 +N
 * 提示的那套（portal + `useAnchoredPopover` + `.select-menu` 外壳 + 悬停宽限），鼠标从胶囊移到浮层上
 * 也不关闭；「已用 N 秒」照旧每秒更新，但只是浮层里的文字变，浮层本身不卸载。
 */
function MemberProgressPill({
  text,
  tip,
  faces
}: {
  text: string
  tip: string
  faces: Persona[]
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const pillRef = useRef<HTMLDivElement>(null)
  const closeTimer = useRef<number | null>(null)
  const tipId = useId()
  const clearClose = useCallback((): void => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }, [])
  /** 悬停关闭的宽限（ms）：让指针从胶囊移到提示浮层上时不被判成「离开」而误关（同看板 +N）。 */
  const scheduleClose = useCallback((): void => {
    clearClose()
    closeTimer.current = window.setTimeout(() => setOpen(false), 160)
  }, [clearClose])
  useEffect(() => clearClose, [clearClose])
  const openTip = useCallback((): void => {
    clearClose()
    setOpen(true)
  }, [clearClose])
  return (
    <div className="cf-mprogress">
      <div
        ref={pillRef}
        className={`cf-mprogress__pill${faces.length ? '' : ' is-noface'}`}
        aria-describedby={open ? tipId : undefined}
        onMouseEnter={openTip}
        onMouseLeave={scheduleClose}
      >
        {faces.length > 0 && <AvatarStack personas={faces} size={18} plain />}
        <span className="cf-mprogress__text">{text}</span>
      </div>
      {open && pillRef.current && (
        <MemberProgressTip
          id={tipId}
          anchor={pillRef.current}
          text={tip}
          onEnter={clearClose}
          onLeave={scheduleClose}
        />
      )}
    </div>
  )
}

/** 进度胶囊的悬停提示浮层：portal 到 body，按胶囊定位，外壳复用 `.select-menu`（同看板提示浮层）。 */
function MemberProgressTip({
  id,
  anchor,
  text,
  onEnter,
  onLeave
}: {
  id: string
  anchor: HTMLElement
  text: string
  onEnter: () => void
  onLeave: () => void
}): React.JSX.Element {
  const { ref, pos } = useAnchoredPopover(anchor, onLeave, false)
  return createPortal(
    <div
      ref={ref}
      id={id}
      role="tooltip"
      className="select-menu cf-mprogress__tip"
      style={{ position: 'fixed', top: pos.top, left: pos.left }}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      {text.split('\n').map((line, i) => (
        <div key={i} className="cf-mprogress__tipline">
          {line}
        </div>
      ))}
    </div>,
    document.body
  )
}

/**
 * 进度悬停里的一位成员（#224）：已交差写「已完成「任务标题」」；还在做写「正在做「任务标题」　已用 1 分 20 秒」
 * （`since` 是开始时间，没有就不写用时；`task` 为空时退回旧的「工作中」/「已完成」，不显示空引号）。
 */
function progressItemLine(i: MemberProgressGroup['items'][number], t: (key: string) => string): string {
  const task = (i.task || '').trim()
  if (i.status === 'done')
    return `${i.name}　${task ? fill(t('cf.member.progressDone'), { task }) : t('cf.member.progressStDone')}`
  const doing = task ? fill(t('cf.member.progressDoing'), { task }) : t('cf.member.working')
  const used =
    typeof i.since === 'number'
      ? `　${fill(t('cf.member.progressUsed'), {
          time: formatDuration(Math.max(0, Math.floor((Date.now() - i.since) / 1000)), t)
        })}`
      : ''
  return `${i.name}　${doing}${used}`
}

/** 某会话草稿的一行摘要：正文（空白归一），只有附件时为附件名；没有草稿为 null。 */
export function useDraftPreview(id: string): string | null {
  return useSyncExternalStore(subscribeDrafts, () => {
    const d = composerDrafts.get(id)
    if (!d) return null
    return (
      d.text.replace(/\s+/g, ' ').trim() ||
      d.pending.map((p) => p.name).join(' ') ||
      (d.quote ? quotePlain(d.quote) : '') ||
      null
    )
  })
}

// 包 memo：流式输出时对话流每帧重渲染，输入框的 props 不变就不跟着重渲染（回调见 Conversation 的 useStableCallback）。
export const Composer = memo(function Composer({
  sessionId,
  owner,
  groupManager,
  mentionables,
  roleId,
  streaming,
  focusRoot,
  onMount,
  onSend,
  onStop,
  showJump,
  onJump,
  onRewind,
  prefill,
  onPrefillConsumed,
  onDispatch,
  onAddTeam,
  groupTeams,
  groupManagerName,
  dispatchOverlay,
  pendingDock
}: {
  /** 当前会话：输入框里的草稿按它分开保存（见 composerDrafts）。 */
  sessionId: string
  owner?: Persona
  /** #154 群会话：发言对象在界面上叫「群管理」（不是所选角色的名字），输入框占位提示也写它。 */
  groupManager?: boolean
  /** 「@」联想候选：本对话成员与可加入的角色。 */
  mentionables: SlashCommand[]
  /** 技能按哪个角色过滤（缺省 = owner）：成员对话里是成员的设定来源角色。 */
  roleId?: string
  streaming: boolean
  focusRoot: string | null
  onMount: (path: string | null) => void
  onSend: (text: string, attachments?: SendAttachment[]) => Promise<boolean>
  onStop: () => void
  showJump: boolean
  onJump: () => void
  /** 打开检查点回滚面板（/rewind、双击 Esc）；返回 false 表示此刻不可用（未打开）。 */
  onRewind: () => boolean
  prefill: ComposerPrefill | null
  onPrefillConsumed: () => void
  /**
   * 「＋ 新工作区」：点了**浮出起点选择器**（不再直接开空白会话，也不再拉一张确认卡）。
   * 见 `NewWorktreePicker.tsx`——真建目录、建好把空白会话挂上去。
   *
   * 派发确认卡另有其路：**模型自己提议**时落一张 `.msg__mount` 卡
   * （`agent-loop.ts` 发 `dispatch_request` → `blocks.tsx` 渲染），不需要输入框旁再挂一颗常驻按钮。
   * 用户拍板（2026-11-27）：没有讨论就点「带结论新建」，进去也是空的，不如直接开新工作区在新会话里聊。
   */
  onDispatch?: () => void
  /**
   * #154 群聊：「加入团队」—— 放在输入框左下角、占原「＋ 新工作区」那个位置（同一个 `.cf-wschip` 样式）。
   * 只在团队群里传（普通会话这个位置留空：新工作区入口已隐藏）。点了弹「新建团队 / 拉已有会话」弹层。
   */
  onAddTeam?: () => void
  /**
   * #154 群聊：群里可被 @ 的团队（名字 + 当前四态 + 有没有工作副本）。
   * 有它时输入框上方按当前输入实时给出「谁会响应」提示（P1-2）；普通会话不传。
   */
  groupTeams?: Array<{ name: string; state: 'working' | 'waiting' | 'failed' | 'idle'; available: boolean }>
  /** 群管理在界面上的称呼（提示里用）。 */
  groupManagerName?: string
  /**
   * 输入盒上方那一层（「＋ 新工作区」的起点选择器）。由外壳决定内容与开关，
   * Composer 只负责把它挂到**定位锚**上——`.cf-composer__inner` 是 `position: relative`，
   * 而 `.cf-box` 不是（它的 `relative` 只服务拖拽手柄），挂错地方浮层会跑进输入盒里面。
   *
   * 为什么不放进 `.cf-box`：`.cf-box:focus-within` 会把整块输入盒点亮，而焦点这时候
   * 在浮层的输入框上，那是个假焦点反馈。
   */
  dispatchOverlay?: React.ReactNode
  /**
   * 待确认停靠区（决策聚合卡 + 待确认 F 卡）。由外壳算好塞进来，Composer 只负责挂到输入盒**正上方**。
   *
   * 为什么不放在消息流末尾：那块位置与流式输出争同一个「活边」，卡一多就把正在写的正文顶到视口上方
   * （VS Code 1.116 的工具确认轮播同理，放在输入框上方，用户不必滚对话就能看到）。
   * 挂在 `.cf-composer__inner` 的常规流里（不是 `bottom:100%` 浮层）才真正占高，消息区相应变矮，
   * 输出区因此始终可见。
   */
  pendingDock?: React.ReactNode
}): React.JSX.Element {
  const { t, locale } = useI18n()
  const { skills: allSkills } = useExtensions()
  // 本对话角色能用的技能（已启用、且可用角色含该角色；内置恒可用）——同主进程的过滤，/ 联想与上色只认它们。
  const ownerId = roleId ?? owner?.id ?? DEFAULT_PERSONA_ID
  const skills = useMemo(
    () => allSkills.filter((s) => s.enabled && (s.source === 'builtin' || rolesAllow(s.roles, ownerId))),
    [allSkills, ownerId]
  )
  const toast = useToast()
  const { insert: onInsert } = useChatActions()
  const [input, setInput] = useState('')
  /** P1-3：最近一次插入成功的时刻与正文（胶囊据此显示「已收到 / 排队中 / 已读」）。 */
  const [insertAck, setInsertAck] = useState<{ at: number; text: string }>({ at: 0, text: '' })
  /**
   * #154 群聊 P1-2：发送前的「谁会响应」提示。
   * 输入里直接 @ 到的团队算「直接点名」；一个都没 @ 就是群管理分发。
   * @名字 用 `shared/mention.ts` 的 `mentionRanges` 认（与主进程同一套最长匹配，避免「@设计」误中「@设计师」）。
   * 没有工作副本的团队列为不可用（它收不到派活）。输入为空时不显示（没什么可提示的）。
   */
  const groupRespondHint = useMemo(() => {
    if (!groupTeams || !input.trim()) return ''
    const names = groupTeams.map((g) => g.name)
    const mentioned = new Set(mentionRanges(input, names).map((r) => input.slice(r.start + 1, r.end)))
    const direct = groupTeams.filter((g) => mentioned.has(g.name)).map((g) => g.name)
    const who = direct.length
      ? fill(t('cf.group.respondDirect'), { names: direct.join(t('cf.member.nameSep')) })
      : fill(t('cf.group.respondManager'), { name: groupManagerName ?? t('cf.group.manager') })
    const missing = groupTeams.filter((g) => !g.available).map((g) => g.name)
    const line = fill(t('cf.group.respondLine'), { who })
    return missing.length ? `${line}，${fill(t('cf.group.respondMissing'), { names: missing.join(t('cf.member.nameSep')) })}` : line
  }, [groupTeams, groupManagerName, input, t])
  const [pending, setPending] = useState<Picked[]>([])
  const pendingRef = useRef(pending)
  pendingRef.current = pending
  /**
   * 输入框顶部的引用条（右键「引用」，同 TG 的回复）：存 `> ` 格式的引用，'' = 没有。一次一条，再引用就替换；
   * 发送时拼在消息开头（见 withQuote），只有引用也能发。随草稿按会话保存。
   */
  const [quote, setQuote] = useState('')
  const quoteRef = useRef(quote)
  quoteRef.current = quote
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  // 输入框高度：固定高、不随内容长高，内容多了框内滚动；只能靠顶边手柄拖动调整。
  // 与侧栏同理，存用户意图值、渲染时按窗口高再夹取。
  const viewport = useViewport()
  const [composerH, setComposerH] = useState(() => loadLayout().composerHeight ?? COMPOSER_DEFAULT)
  const boxH = clampComposer(composerH, viewport.h)
  const boxHRef = useRef(boxH)
  boxHRef.current = boxH
  /**
   * #245：输入区叠在消息区底部（.cf-composer 绝对定位），消息区底部留白与渐隐位置都要知道它的实际高度。
   * 只量这一份：ResizeObserver 观察 .cf-composer 的边框盒（停靠区展开 / 拖高、输入框拖高都会变），
   * 把高度写到 .cf-conv 的 --cf-composer-h。写 CSS 变量、不走 state——拖动时每帧重渲染整段消息太贵。
   * 写父元素（.cf-conv）而不是自己：.cf-msgs 的 padding-bottom 与 .cf-convmid::after 都从那里读。
   */
  const composerRootRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = composerRootRef.current
    const conv = el?.parentElement
    if (!el || !conv) return
    const write = (): void => {
      conv.style.setProperty('--cf-composer-h', `${el.getBoundingClientRect().height}px`)
    }
    write()
    const ro = new ResizeObserver(write)
    ro.observe(el)
    return () => {
      ro.disconnect()
      conv.style.removeProperty('--cf-composer-h')
    }
  }, [])
  /** 「/ 指令」联想：当前高亮项下标（随查询词变化复位）。 */
  const [slashSel, setSlashSel] = useState(0)
  /** Esc 收起联想；任何一次输入改动都会复位，重新键入即可再唤出。 */
  const [slashOff, setSlashOff] = useState(false)
  /** 光标处以 / 或 @ 开头的词（开头或正文中间都算，见 composer-editor 的 ComposerTrigger）：据此弹出联想。 */
  const [trigger, setTrigger] = useState<ComposerTrigger | null>(null)
  /** 输入框是否持有焦点：失焦即收起联想（采纳项走 mousedown+preventDefault，不会触发失焦）。 */
  const [focused, setFocused] = useState(false)
  const slashRef = useRef<HTMLDivElement>(null)
  /** 上一次「空输入框里按 Esc」的时刻：500ms 内再按一次即打开回滚面板。 */
  const lastEscRef = useRef(0)

  // 预填（不发送）：把父层注入的文本写进输入框，聚焦并将光标移到末尾，交由用户自己发送。
  // 引用只换引用条、不动文字；整体替换时开头的引用拆回引用条（回滚填回带引用的原问题）。
  // nonce 变化触发一次；消费后立即回调置空（父层 prefill→null），guard 防重入与重挂载复活。
  useEffect(() => {
    if (!prefill) return
    if (prefill.quote) {
      setQuote(prefill.text)
      composer.focusEnd()
    } else {
      const lq = leadingQuote(prefill.text)
      setQuote(lq ? lq.quote : '')
      composer.setText(lq ? lq.rest : prefill.text, true)
    }
    onPrefillConsumed()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.nonce])

  // 指令表：渲染层自有的 /compact、/rewind 置顶，其后是本角色可用的技能（停用或不对本角色开放的主进程也不认）。
  // 同名技能会被自有指令遮蔽（渲染层先拦截），按小写名去重、保留先者，不给出点了没反应的候选。
  const slashCommands = useMemo<SlashCommand[]>(() => {
    const out: SlashCommand[] = [
      { name: 'compact', desc: t('cf.slash.compact'), kind: 'command' },
      { name: 'rewind', desc: t('cf.slash.rewind'), kind: 'command' }
    ]
    const seen = new Set(out.map((c) => c.name.toLowerCase()))
    for (const s of skills) {
      if (!s.enabled) continue
      const key = s.name.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ name: s.name, desc: s.desc, kind: 'skill' })
    }
    return out
  }, [skills, t])

  // 光标处正在敲的 `/词`、`@词`（开头或正文中间都可以）：「@」联想与「/」共用同一个浮层，@ 时候选换成成员与角色。
  const slashQuery = trigger?.char === '/' ? trigger.query : null
  const mentionQuery = trigger?.char === '@' && mentionables.length > 0 ? trigger.query : null
  const suggestQuery = slashQuery ?? mentionQuery
  // /compact、/rewind 只在输入框里只有这一个词时可选（同 submit 的拦截）；其余情况只列技能。
  const slashAlone = !!trigger?.alone
  // 排序：前缀命中优先于子串命中，组内保持原序（/compact 在前，技能按扩展页顺序）。
  const slashMatches = useMemo<SlashCommand[]>(() => {
    if (suggestQuery === null) return []
    const pool =
      slashQuery === null ? mentionables : slashAlone ? slashCommands : slashCommands.filter((c) => c.kind === 'skill')
    const q = suggestQuery.toLowerCase()
    if (!q) return pool
    const head: SlashCommand[] = []
    const tail: SlashCommand[] = []
    for (const c of pool) {
      const n = c.name.toLowerCase()
      if (n.startsWith(q)) head.push(c)
      else if (n.includes(q)) tail.push(c)
    }
    return [...head, ...tail]
  }, [slashCommands, mentionables, slashQuery, suggestQuery, slashAlone])
  const slashOpen = focused && suggestQuery !== null && slashMatches.length > 0 && !slashOff
  // 高亮下标就地夹紧：命中集随输入收缩时，无需等 effect 落地即为合法值。
  const slashCur = slashOpen ? Math.min(slashSel, slashMatches.length - 1) : -1

  // 查询词一变就回到第一项（最贴合用户刚敲的那几个字母）。
  useEffect(() => {
    setSlashSel(0)
  }, [suggestQuery])
  // 光标移到了另一个 / @ 词上（没打字）：Esc 收起的联想也重新可唤出。
  useEffect(() => {
    setSlashOff(false)
  }, [trigger?.start, trigger?.char])

  // 键盘上下移动时把高亮项滚进可视区（列表超高时才有实际位移）。
  useEffect(() => {
    if (!slashOpen) return
    slashRef.current?.querySelector('[data-on="1"]')?.scrollIntoView({ block: 'nearest' })
  }, [slashCur, slashOpen])

  /**
   * 采纳候选：只把光标处已敲的 `/词`、`@词` 换成 `/name `、`@name `，光标后原有的文字不动（见 triggerReplaceEnd），
   * 光标留在它之后。尾随空格便于接着写、也把名字与后面的文字隔开（发送前会被 trim）；后面本来就是空白则不再加。
   */
  const applySlash = (c: SlashCommand): void => {
    if (!trigger) return
    const token = c.kind === 'mention' || c.kind === 'newMember' ? `@${c.name}` : `/${c.name}`
    const end = triggerReplaceEnd(input, trigger, c.name)
    const next = input.charAt(end)
    composer.replaceRange(trigger.start, end, next && /\s/.test(next) ? token : `${token} `)
  }

  const name = groupManager ? t('cf.group.manager') : (owner?.name ?? t('cf.assistant'))
  // 回合进行中：输入框里的文字会插入当前这一轮，占位提示说明送达时机。
  const placeholder =
    (streaming
      ? t('cf.insert.placeholder').replace('{name}', name)
      : locale === 'en'
        ? `Message ${name}…`
        : `跟 ${name} 说点什么…`)
  const supported = pending.filter((p) => p.supported)
  const canSend = Boolean(input.trim()) || supported.length > 0 || Boolean(quote)
  // 回合进行中有文字、引用或附件：唯一的按键是「发送」（插入当前轮），附件随这条消息一并插入。
  const canInsert = streaming && canSend
  /** 上一次插入的时刻：插入后输入框清空、同一位置随即变成停止键，短时间内不认停止，防双击把任务停掉。 */
  const insertedAtRef = useRef(0)
  const stopTurn = (): void => {
    if (Date.now() - insertedAtRef.current < 600) return
    onStop()
  }
  const mounted = Boolean(focusRoot)

  // 挂载工作区（放在输入区工具条，取代原顶部头部的入口）：仅未挂载态的 chip 调用，选了才挂载，取消则保持现状。
  // 已挂载态不提供直接更换（见 WorkspaceMenu），卸载由尾随的 ✕ 图标承担，避免「取消对话框＝卸载」的意外语义。
  const pickWorkspace = (): void => {
    void (async () => {
      const r = await window.deva.fs.openFolder()
      if (r) onMount(r.path)
    })()
  }

    // 新增附件并入 pending：不支持 / 过大的不加入（加了也发不出去），toast 说明哪些被跳过；按路径去重。
  const addPicked = (picked: Picked[]): void => {
    const bad = picked.filter((p) => !p.supported)
    if (bad.length) {
      const names = bad.map((p) => p.name).join(locale === 'en' ? ', ' : '、')
      toast.show({ variant: 'warning', message: t('cf.attachSkipped').replace('{names}', names) })
    }
    // 记住描述：插话被撤回 / 退回时要按路径还回去（见 pickedByPath）。
    for (const p of picked) pickedByPath.set(p.path, p)
    setPending((prev) => {
      const seen = new Set(prev.map((p) => p.path))
      const out = [...prev]
      for (const p of picked) {
        if (!p.supported || seen.has(p.path)) continue
        seen.add(p.path)
        out.push(p)
      }
      return out
    })
  }

  const pickFiles = async (): Promise<void> => {
    addPicked((await window.deva.fs.pickAttachments()) as Picked[])
  }

  // 粘贴 / 拖入的文件：与「附加文件」同一条链路（主进程落盘授权 → pending 附件条）。
  // 只交字节不交路径，渲染层仍无法让主进程读任意路径。文件夹不走这里，见 ingest。
  const addFiles = async (files: File[]): Promise<void> => {
    const results = await Promise.allSettled(
      files.map(async (f) =>
        window.deva.fs.pasteAttachment({
          name: f.name,
          mime: f.type,
          size: f.size,
          // 超过最大附件上限（PDF 20MB）的不读字节，只报体积，主进程据此判「过大」。
          data: f.size > 20 * 1024 * 1024 ? null : new Uint8Array(await f.arrayBuffer())
        })
      )
    )
    // 同一文件多次粘贴 / 拖入只留一份：主进程按内容去重、重复的返回同一路径，addPicked 按路径过滤即可。
    addPicked(results.flatMap((r) => (r.status === 'fulfilled' ? [r.value as Picked] : [])))
  }

  // 挂载 chip 闪一下浅主题色底：拖入的文件夹刚被挂载，或拖入的正是已挂载的那个（表示「已经挂着」）。
  // 刚挂载时 chip 要等 focusRoot 生效才渲染出来，故记下目标路径，等 chip 显示的正是它再闪。
  // className 是静态的，React 不会改写它，手动加的 is-flash 留到动画结束（onAnimationEnd）再摘。
  const wsRef = useRef<HTMLSpanElement>(null)
  const [wsFlash, setWsFlash] = useState<{ path: string } | null>(null)
  useEffect(() => {
    const el = wsRef.current
    if (!wsFlash || !el || !focusRoot || !samePath(focusRoot, wsFlash.path)) return
    el.classList.remove('is-flash')
    void el.offsetWidth // 重排一次，连续两次闪烁时动画才会重新开始
    el.classList.add('is-flash')
    setWsFlash(null)
  }, [wsFlash, focusRoot])

  /*
   * 从「没挂」变成「挂上了」也闪一下。
   *
   * 为什么需要这条：上面那条 `wsFlash` 只在**拖入 / 粘贴文件夹**时设置。而新建 worktree 之后
   * 用户看到的是「凭空多出一个已挂载的目录」，没有任何动作提示——`.cf-wschip--mounted`
   * 直接出现，容易被当成一直就在那里。闪一下是告诉用户「它刚挂上」。
   *
   * 只在 `null → 有值` 这一跳触发：同一会话内换目录（挂到别处）不走这里，
   * 那种情况用户自己点了菜单，不需要再提示。
   */
  const prevFocusRef = useRef<string | null>(focusRoot)
  useEffect(() => {
    const prev = prevFocusRef.current
    prevFocusRef.current = focusRoot
    if (!prev && focusRoot) setWsFlash({ path: focusRoot })
  }, [focusRoot])

  // 拖入 / 粘贴的文件夹：只记位置，不读内容。未挂载时恰好一个文件夹 → 直接挂载（同「挂载文件夹」）；
  // 一次多个不猜哪个是项目，全部作为文件夹贴片。拖入的正是已挂载的那个 → 不加贴片，挂载 chip 闪一下。
  // 回合进行中不替用户挂载（工作目录在一轮中途换掉，正在跑的步骤会对不上），一律作为文件夹贴片随消息插入。
  const addFolders = (dirs: { path: string; name: string }[]): void => {
    if (!focusRoot && dirs.length === 1 && !streaming) {
      onMount(dirs[0].path)
      setWsFlash({ path: dirs[0].path })
      return
    }
    const refs: Picked[] = []
    for (const d of dirs) {
      if (focusRoot && samePath(d.path, focusRoot)) setWsFlash({ path: d.path })
      else refs.push({ path: d.path, name: d.name, ext: '', size: 0, kind: 'folder', supported: true })
    }
    if (refs.length) addPicked(refs)
  }

  // 粘贴 / 拖入的条目：先交主进程按真实路径认（文件夹、文件同选择框——读不进消息的只交位置），取不到路径的
  // （截图等）照旧交字节。等待期间切走了会话就作罢，免得把这个会话的文件夹挂到别的会话上。
  const ingest = async (files: File[]): Promise<void> => {
    const sid = sessionRef.current
    const entries = await window.deva.fs.droppedEntries(files).catch(() => [])
    if (sessionRef.current !== sid) return
    const folders = entries.flatMap((e) => (e && 'folder' in e ? [e.folder] : []))
    if (folders.length) addFolders(folders)
    const picked = entries.flatMap((e) => (e && 'file' in e ? [e.file as Picked] : []))
    if (picked.length) addPicked(picked)
    const rest = files.filter((_, i) => !entries[i])
    if (rest.length) await addFiles(rest)
  }

  // 剪贴板带纯文本时一律按文本粘贴——Word / Excel 复制内容会顺带一张渲染图，不能把它变成附件。
  // 回合进行中也收：插话要能贴截图（这正是用户要的「截图让你看」）。
  const onPaste = (e: ClipboardEvent): boolean => {
    const files = Array.from(e.clipboardData?.files ?? [])
    if (!files.length || e.clipboardData?.getData('text/plain')) return false
    e.preventDefault()
    void ingest(files)
    return true
  }

  // 拖入文件 / 文件夹：整个窗口都可放下。Chromium 对未拦截的文件拖放默认「打开该文件」
  // （导航离开应用），故凡带文件的 dragover / drop 都 preventDefault。回复中照常附加，随插入的消息发出。
  const ingestRef = useRef(ingest)
  ingestRef.current = ingest
  useEffect(() => {
    const hasFiles = (e: DragEvent): boolean => Boolean(e.dataTransfer?.types.includes('Files'))
    const onDragOver = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    }
    const onDrop = (e: DragEvent): void => {
      if (!hasFiles(e)) return
      e.preventDefault()
      const files = Array.from(e.dataTransfer?.files ?? [])
      if (files.length) void ingestRef.current(files)
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', onDrop)
    }
  }, [])

  const removePending = (path: string): void =>
    setPending((prev) => prev.filter((p) => p.path !== path))

  /** 待发附件里能发出去的，换成发送 / 插入用的形状。 */
  const sendable = (): SendAttachment[] =>
    pending
      .filter((p) => p.supported)
      .map((p) => ({
        path: p.path,
        name: p.name,
        kind: p.kind as AttachKind,
        ...(p.kind === 'folder' ? {} : { size: p.size })
      }))

  /**
   * 取当前输入框要发出去的整句与附件；没得发（空输入，或是回合中不可用的 `/compact`、`/rewind` 本地指令）时返回 null。
   * 插入（「发送」与「立即插入」）共用同一份取法。
   */
  const outgoingDraft = (): { full: string; atts: SendAttachment[] } | null => {
    const text = composer.getText()
    const q = quote
    const atts = sendable()
    if ((!text.trim() && !q && !atts.length) || (!q && !atts.length && /^\/(compact|rewind)$/i.test(text.trim())))
      return null
    return { full: withQuote(q, text), atts }
  }

  // 插入当前轮：清空输入框交给主进程，当前步骤结束后送达；没插进去（原因已 toast）就把文字与附件放回（引用回到引用条）。
  // immediate（立即插入）：不等当前步骤结束，直接中断本轮、把这条消息作为下一轮立刻发出。
  const insertNow = (immediate = false): void => {
    const draft = outgoingDraft()
    if (!draft) return
    const { full, atts } = draft
    const sid = sessionId
    insertedAtRef.current = Date.now()
    composer.setText('')
    composer.clearHistory()
    setPending([])
    setQuote('')
    void onInsert(full, atts, immediate).then((ok) => {
      if (ok) setInsertAck({ at: Date.now(), text: full })
      else restoreToComposer(sid, full, atts)
    })
  }

  const submit = (immediate = false): void => {
    if (streaming) {
      insertNow(immediate)
      return
    }
    const text = composer.getText()
    const q = quote
    const atts = sendable()
    if (!text.trim() && atts.length === 0 && !q) return
    // /rewind 纯渲染层指令：打开回滚面板、不发消息；此刻不可用则原样留在输入框。
    if (text.trim().toLowerCase() === '/rewind' && atts.length === 0) {
      if (onRewind()) composer.setText('')
      return
    }
    const prevPending = pending
    const sid = sessionId
    composer.setText('')
    composer.clearHistory()
    setPending([])
    setQuote('')
    void onSend(withQuote(q, text), atts).then((sent) => {
      // 未发出（未选模型 / 请求失败，原因已 toast）：把草稿放回——但别覆盖用户在此期间新敲的内容；
      // 此间已切到别的会话的，放回原会话的草稿里。
      if (sent) return
      if (sessionRef.current !== sid) {
        if (!composerDrafts.has(sid)) setComposerDraft(sid, { text, pending: prevPending, quote: q })
        return
      }
      if (!composer.getText()) composer.setText(text)
      setPending((cur) => (cur.length ? cur : prevPending))
      setQuote((cur) => cur || q)
    })
  }

  const onKey = (key: ComposerKey, e: KeyboardEvent): boolean => {
    const plain = !e.shiftKey && !e.ctrlKey && !e.altKey
    // 「/ 指令」联想打开时这几个键先归联想；其余（含 Shift+Enter 换行）照旧落到输入框。
    if (slashOpen) {
      if (plain && (key === 'down' || key === 'up')) {
        e.preventDefault()
        const d = key === 'down' ? 1 : -1
        setSlashSel((i) => {
          const n = slashMatches.length
          return (Math.min(i, n - 1) + d + n) % n
        })
        return true
      }
      if (key === 'tab' || (plain && key === 'enter')) {
        e.preventDefault()
        const pick = slashMatches[slashCur]
        if (pick) applySlash(pick)
        return true
      }
      if (key === 'escape') {
        e.preventDefault()
        setSlashOff(true)
        return true
      }
    }
    // 双击 Esc（仅空输入框、无待发附件时）打开回滚面板；联想浮层开着时 Esc 已在上面被它吃掉。
    if (key === 'escape' && plain && !input.trim() && pending.length === 0 && !quote && !streaming) {
      const now = Date.now()
      if (now - lastEscRef.current <= 500) {
        lastEscRef.current = 0
        e.preventDefault()
        onRewind()
        return true
      }
      lastEscRef.current = now
      return false
    }
    if (key !== 'enter') return false // 其余交给编辑器（Shift+Enter 换行）
    // Ctrl+Enter（macOS 的 ⌘+Enter）＝ 立即插入：回合进行中才有效，否则与 Enter 同义。
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault()
      submit(true)
      return true
    }
    if (!plain) return false
    e.preventDefault()
    submit(false)
    return true
  }

  // 开头 `/name` 会不会生效（决定是否上色）：/compact、/rewind 须整条只有它且无附件（同 submit 与 store 的拦截）；
  // 其余按本角色可用技能的显示名或文件夹名、不分大小写匹配（同主进程 loadSkillInstructionsByName）。
  const noAtts = supported.length === 0
  const isToken = (name: string, whole: string): boolean => {
    const n = name.toLowerCase()
    if ((n === 'compact' || n === 'rewind') && noAtts && whole.toLowerCase() === `/${n}`) return true
    return skills.some((s) => s.enabled && (s.name.toLowerCase() === n || s.id.toLowerCase() === n))
  }
  // 正文里会做成成员标签的 `@名字`：本对话成员、可 @ 的角色，以及「新建成员」的标记（几种写法都认，同主进程
  // handleMentions）。只在主对话里有（成员对话没有 @ 联想，主进程也不认）。
  const mentionNames = useMemo<string[]>(
    () =>
      mentionables.length
        ? [...mentionables.filter((c) => c.kind === 'mention').map((c) => c.name), ...NEW_MEMBER_TOKENS]
        : [],
    [mentionables]
  )
  // 成员标签的头像：按名字找候选的身份；「新建成员」没有头像。
  const mentionFace = (name: string): string | null => {
    const p = mentionables.find((c) => c.kind === 'mention' && c.name === name)?.persona
    return p ? avatarDataUri(p.id, parseAvatarSpec(p.avatar), p.avatarImage) || null : null
  }

  const composer = useComposerEditor({
    onChange: (text) => {
      setInput(text)
      setSlashOff(false) // 又动了输入：Esc 收起的联想重新可唤出
    },
    onTrigger: setTrigger,
    onKey,
    onPaste,
    isToken,
    mentionNames,
    mentionFace
  })

  // 判定依据（技能启停、有无附件、可 @ 的名字）变了而文本没变：重新识别一次要上色的片段。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => composer.refreshToken(), [skills, noAtts, mentionNames.join('\n')])

  // 草稿按会话分开：进入会话（含挂载）换上它的草稿，没有则清空；离开（切换会话或卸载，如进入选择删除）时
  // 把当前内容存到它名下。撤销历史一并清掉，免得撤销把别的会话的内容找回来。用 layout effect，切过去时
  // 不会先闪一下上一个会话的文字。
  useLayoutEffect(() => {
    const draft = composerDrafts.get(sessionId)
    setComposerDraft(sessionId, null)
    composer.setText(draft?.text ?? '')
    composer.clearHistory()
    setPending(draft?.pending ?? [])
    setQuote(draft?.quote ?? '')
    return () => {
      const text = composer.getText()
      const kept = pendingRef.current
      const q = quoteRef.current
      if (text.trim() || kept.length || q) setComposerDraft(sessionId, { text, pending: kept, quote: q || undefined })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  // 登记为「正在显示的输入框」：撤回或退回的插入消息若属于本会话，直接放回这里（排在已有内容之前）。
  useLayoutEffect(() => {
    const entry = {
      sessionId,
      restore: (text: string, attachments: Picked[]): void => {
        setPending((cur) => mergePicked(attachments, cur))
        if (!text.trim()) return
        // 开头的引用放回引用条；引用条里已有（用户新放的）就留在文字里，不覆盖。
        const lq = text.trim() && !quoteRef.current ? leadingQuote(text) : null
        if (lq) setQuote(lq.quote)
        const body = lq ? lq.rest : text
        const cur = composer.getText()
        // 只有附件没有正文时不碰文字（否则会把用户正在打的内容清成空串）。
        if (body || cur.trim()) {
          composer.setText(cur.trim() ? (body ? `${body}\n\n${cur}` : cur) : body, true)
        }
        // 附件已在函数开头 mergePicked 放回，这里不再重复（否则同一批附件会并两次）。
      }
    }
    liveComposer = entry
    return () => {
      if (liveComposer === entry) liveComposer = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId])

  return (
    <div className="cf-composer" ref={composerRootRef}>
      {/* 回到最新：仅当用户上滚离开底部且已有消息时浮现，锚在输入区正上方居中 */}
      {showJump && (
        <button
          className="cf-jump"
          type="button"
          onClick={onJump}
          title={t('chat.jumpToLatest')}
          aria-label={t('chat.jumpToLatest')}
        >
          <ChevronDown size={18} />
        </button>
      )}
      {/*
       * 待确认停靠区（见 `PendingDock`）：**在 `.cf-composer__inner` 之外**，是 `.cf-composer` 的常规流块。
       *
       * 为什么不能放 `.cf-composer__inner` 里：`.cf-dock`（胶囊排）与 `.cf-slash`（/ 联想）都用
       * `bottom: 100%` 锚在那个容器上——停靠区一旦进容器，这两个浮层会被顶到停靠区**上方**
       * （实测胶囊排被推到 300px 之外），/ 联想面板也离输入框一大截。
       * 放在容器之外后，容器底边仍是「输入盒上沿」，两个浮层的相对位置一点没变。
       */}
      {pendingDock}
      <div className="cf-composer__inner">
        {slashOpen && (
          <div className="cf-slash" ref={slashRef}>
            <div
              className="cf-slash__list"
              role="listbox"
              aria-label={t(mentionQuery !== null ? 'cf.slash.mentionTitle' : 'cf.slash.title')}
            >
              {slashMatches.map((c, i) => {
                const on = i === slashCur
                return (
                  <button
                    key={`${c.kind}:${c.name}`}
                    type="button"
                    role="option"
                    aria-selected={on}
                    data-on={on ? '1' : undefined}
                    className={`cf-slash__item${on ? ' is-on' : ''}`}
                    title={c.desc}
                    // 鼠标按下即采纳：抢在 blur 之前，输入框不失焦、光标不丢。
                    onMouseDown={(e) => {
                      e.preventDefault()
                      applySlash(c)
                    }}
                    onMouseEnter={() => setSlashSel(i)}
                  >
                    {c.kind === 'newMember' ? (
                      // 新建成员：虚线圈加号代替头像，与真实成员一眼分开
                      <span className="cf-slash__newface" aria-hidden="true">
                        <Plus size={11} strokeWidth={2.4} />
                      </span>
                    ) : c.kind === 'mention' ? (
                      <Avatar persona={c.persona} size={18} />
                    ) : c.kind === 'skill' ? (
                      <Puzzle size={14} />
                    ) : c.name === 'rewind' ? (
                      <RotateCcw size={14} />
                    ) : (
                      <Shrink size={14} />
                    )}
                    <span className={`cf-slash__name${c.kind === 'newMember' ? ' is-plain' : ''}`}>
                      {c.label ?? (c.kind === 'mention' ? `@${c.name}` : `/${c.name}`)}
                    </span>
                    {c.member && <span className="cf-slash__tag">{t('cf.member.tag')}</span>}
                    <span className="cf-slash__desc">{c.desc}</span>
                  </button>
                )
              })}
            </div>
            <div className="cf-slash__hint">{t('cf.slash.hint')}</div>
          </div>
        )}
        {/*
         * 输入框上方的胶囊排：待办清单、后台任务、浏览网页、插入对话，各自有内容才出现。
         * 实际先后按出现的先后（新出现的在最右，见 useDockOrder）；这里的书写顺序只在切会话、几枚同时出现时起作用——
         * 越常驻的越靠左，插入对话最短暂、最需要用户留意，放最后。
         */}
        <div className="cf-dock">
          <TodoCapsule />
          <BackgroundCapsule />
          <BrowserCapsule sessionId={sessionId} />
          <InsertCapsule sessionId={sessionId} ackAt={insertAck.at} ackText={insertAck.text} />
        </div>
        {/* #154 群聊 P1-2：发送前「谁会响应」。只在群里有内容输入时出现，不占常驻高度。 */}
        {!!groupRespondHint && <div className="cf-group-hint">{groupRespondHint}</div>}
        <div className="cf-box">
          {/* 拖拽手柄压在输入框上边框：向上拖加高输入框。 */}
          <ResizeHandle
            axis="y"
            className="cf-resizer--box"
            value={boxH}
            restoreValue={composerH}
            title={t('cf.resizeComposer')}
            onChange={(v) => {
              // 返回夹取后的实际值：ResizeHandle 用它同步键盘步进的基准（到上限后继续按不累积虚高值）。
              const h = clampComposer(v, window.innerHeight)
              setComposerH(h)
              return h
            }}
            onCommit={(moved) => {
              // 无位移点击不落盘（ResizeHandle 传 moved=false）
              if (moved) saveLayout({ composerHeight: boxHRef.current })
            }}
            onCancel={(base) => setComposerH(base)}
            onReset={() => {
              setComposerH(COMPOSER_DEFAULT)
              saveLayout({ composerHeight: undefined })
            }}
          />
          {/* 待发附件：图片缩略图（点开看大图）在前，文件 / 文件夹卡片在后；悬停露出右上角的移除键。 */}
          <AttachmentList
            key={sessionId}
            variant="composer"
            entries={pending.map((p) => ({
              id: p.path,
              name: p.name,
              // 不受支持的进不了 pending（addPicked 已滤掉），兜底按文本卡片画。
              kind: p.kind === 'unsupported' ? 'text' : p.kind,
              size: p.kind === 'folder' ? undefined : p.size,
              title: p.kind === 'folder' || p.kind === 'file' ? p.path : p.reason || p.name,
              src: p.kind === 'image' ? { path: p.path } : undefined
            }))}
            onRemove={removePending}
          />
          {/* 回合进行中：说清这些附件会随**这条插话**带进去，而不是留在输入框等下一轮。
              不说的话，用户看着 chip 会以为等回合结束才会发出去。 */}
          {streaming && supported.length > 0 && (
            <p className="cf-attach__insertnote">{t('cf.insert.withAttachments').replace('{n}', String(supported.length))}</p>
          )}
          {/* 引用条（右键「引用」，同 TG 的回复）：在附件之后、文字之前；左竖线 + 灰字一行，悬停看全文；
              ✕ 取消引用，焦点回到输入框。 */}
          {quote && (
            <div className="cf-quotebar">
              <span className="cf-quotebar__text" title={quotePlain(quote, true)}>
                {quotePlain(quote)}
              </span>
              <button
                type="button"
                className="cf-quotebar__x"
                title={t('cf.quoteRemove')}
                aria-label={t('cf.quoteRemove')}
                onClick={() => {
                  setQuote('')
                  composer.focusEnd()
                }}
              >
                <X size={13} />
              </button>
            </div>
          )}
          {/* 输入区：Lexical 接管的 contentEditable（子节点归编辑器管，React 不渲染内容）；占位提示叠在其上。 */}
          <div className="cf-draft" style={{ height: boxH }}>
            <div
              ref={composer.rootRef}
              className="cf-draft__input"
              contentEditable
              role="textbox"
              aria-multiline
              aria-label={placeholder}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
            />
            {composer.empty && <div className="cf-draft__ph">{placeholder}</div>}
          </div>
          <div className="cf-box__bar">
            {/*
              「＋ 新工作区」（本按钮）：点了浮出起点选择器，真的建一个 worktree 目录，
              然后把空白新会话挂上去（`NewWorktreePicker.tsx`）。

              工具栏最左这个位置是原样保留的：右边 `.cf-mp` 用 `margin-left:auto` 吸右，
              左边这一串（本按钮 / 附件 / 挂载胶囊）都是「对这一轮对话做的事」，放一起才读得通。

              「带结论新建」那颗常驻按钮已删除（用户拍板 2026-11-27）。派发卡走的是
              **模型自己提议**那条路：`agent-loop.ts` 发 `dispatch_request` → `blocks.tsx` 落卡。
              常驻按钮只是「用户手动拉卡」，而用户从没讨论过就点它、进去是空的，不如不开。

              样式复用同位置的「挂载工作区」胶囊 `.cf-wschip`。
            */}
            {onAddTeam && (
              <button
                type="button"
                className="cf-wschip"
                title={t('cf.group.addTeam')}
                aria-label={t('cf.group.addTeam')}
                onClick={onAddTeam}
              >
                {/* #154 群聊：占原「＋ 新工作区」那个位置（同 `.cf-wschip` 样式、同左侧起点），
                    只在团队群里出现；普通会话这里留空。 */}
                <UserPlus size={15} />
                {t('cf.group.addTeam')}
              </button>
            )}
            {onDispatch && (
              <button
                type="button"
                className="cf-wschip"
                title={t('chat.dispatch.newBlankHint')}
                aria-label={t('chat.dispatch.newBlankHint')}
                onClick={onDispatch}
              >
                {/*
                  图标照原型 worktree-tree.html:3356 的 #composerNewWs：文件夹+＋。
                  别去掉它——我上一版以「＋ 与图标重复」为由删了图标，那是拿
                  dispatch-card.html:3232 那版（用 .btn 且文案自带 ＋）当依据，而 W1 定稿的是
                  worktree-tree 这版（用 .cf-wschip + 图标，文案里没有 ＋）。
                  现在文案已按这版改成「新工作区」（不带 ＋），图标不再重复，留着它才与旁边的
                  挂载胶囊对称。
                */}
                <FolderPlus size={15} />
                {t('chat.dispatch.newBlank')}
              </button>
            )}
            <button
              className="cf-iconbtn"
              title={t('cf.attach')}
              aria-label={t('cf.attach')}
              onClick={() => void pickFiles()}
            >
              <Paperclip size={16} />
            </button>
            {mounted && focusRoot ? (
              <span
                ref={wsRef}
                className="cf-wschip cf-wschip--mounted is-on"
                onAnimationEnd={(e) => {
                  if (e.target === e.currentTarget) e.currentTarget.classList.remove('is-flash')
                }}
              >
                <WorkspaceMenu root={focusRoot} />
                <GitWidget root={focusRoot} streaming={streaming} />
                <button
                  type="button"
                  className="cf-wschip__x"
                  title={t('cf.unmountHint')}
                  aria-label={t('cf.unmountHint')}
                  onClick={() => onMount(null)}
                >
                  <X size={13} />
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="cf-wschip"
                title={t('cf.mountHint')}
                onClick={pickWorkspace}
              >
                <FolderPlus size={15} />
                {t('cf.mountWorkspace')}
              </button>
            )}
            <ModelPanel />
            {/* 回合进行中只有一枚键：输入框有文字＝「发送」（插入当前轮），空＝「停止」（只放图标，与发送同宽不跳动）。
                有文字时不出停止，要停先清空输入框。 */}
            {streaming ? (
              canInsert ? (
                <>
                  <button
                    className="cf-send"
                    type="button"
                    title={t('cf.insert.hint').replace('{name}', name)}
                    onClick={() => insertNow()}
                  >
                    {t('cf.send')}
                  </button>
                  {/* 立即插入：中断正在进行的思考 / 生成 / 工具执行，马上把这条消息作为下一轮发出。 */}
                  <button
                    className="cf-send cf-send--now"
                    type="button"
                    title={t('cf.insert.nowHint').replace('{name}', name)}
                    onClick={() => insertNow(true)}
                  >
                    {t('cf.insert.now')}
                  </button>
                </>
              ) : (
                <button
                  className="cf-send is-stop"
                  type="button"
                  title={t('chat.stop')}
                  aria-label={t('chat.stop')}
                  onClick={stopTurn}
                >
                  <Square size={14} fill="currentColor" />
                </button>
              )
            ) : (
              <button className="cf-send" type="button" disabled={!canSend} onClick={() => submit(false)}>
                {t('cf.send')}
              </button>
            )}
          </div>
        </div>
        {dispatchOverlay}
      </div>
    </div>
  )
})
