import { useEffect, useState } from 'react'
import { AlertCircle, ChevronLeft, ClipboardList, Loader2, Users } from 'lucide-react'
import { t, fmtDuration } from '../../strings'
import type { PlusMember, PlusRuntime } from '../../plus-types'
import type { WebPersona, WebSession } from '../../../shared/remote-web'
import { Avatar } from '../../../mobile/avatar'
import { Sheet } from '../../primitives/Sheet'
import { relativeTime } from '../board/board-model'

/** 二开层成员相关：会话头成员入口、成员弹层、状态行与成员会话标题栏。 */

export function memberCountLabel(n: number): string {
  return n === 1 ? t('membersOne') : t('membersCount', { n })
}

/**
 * 成员的显示身份（照电脑端 `MemberBar.tsx:memberPersona`）：主智能体建的成员以成员会话 id 为种子生成头像，
 * 名字与职责取成员自己的。手机端协议里成员没有独立头像字段，统一走这条，头像与列表群组头像、消息头像一致。
 */
export function memberPersona(m: PlusMember): WebPersona {
  return {
    id: m.id,
    name: m.name,
    description: m.duty ?? '',
    model: '',
    avatar: '',
    avatarImage: '',
    enabled: true
  }
}

/** 成员弹层里每行第二行：等待 / 工作中 / 最近一次结果 / 职责（照电脑端 MemberBar 的 sub）。 */
function MemberSub({ m, rt }: { m: PlusMember; rt?: PlusRuntime }): React.JSX.Element {
  if (rt?.waiting) {
    return <span className="mx-members__text">{rt.task || m.task || m.duty || ''}</span>
  }
  if (rt?.busy) {
    return (
      <>
        <Loader2 size={12} className="mx-members__now" aria-hidden />
        <span className="mx-members__text">{rt.task || m.task || t('memberDoingUnknown')}</span>
        {rt.since ? <span className="mx-members__time">{fmtDuration(Math.max(0, Date.now() - rt.since))}</span> : null}
      </>
    )
  }
  if (m.last) {
    const done = m.last.status === 'done'
    const word = done
      ? t('memberRecentDone')
      : m.last.status === 'failed'
        ? t('memberRecentFailed')
        : t('memberRecentStopped')
    return (
      <>
        {done ? (
          <ClipboardList size={12} className="mx-members__task" aria-hidden />
        ) : (
          <AlertCircle size={12} className="mx-members__bad" aria-hidden />
        )}
        <span className="mx-members__text">{m.last.task || m.task || word}</span>
        <span className="mx-members__time">{relativeTime(m.last.at)}</span>
      </>
    )
  }
  return <span className="mx-members__text">{m.duty || t('memberNeverTasked')}</span>
}

/**
 * 会话头成员入口：外观照原版 `SessionFace` 的群组头像（主角色 + 最多 3 位成员，共 4 个人像），
 * 点击展开成员弹层（复用 `primitives/Sheet` 的原生 `<dialog>` 与焦点归还）。
 * 弹层每行照电脑端 `MemberBar`：头像 + 名字 + 「在等你处理」签，第二行是任务与用时 / 最近一次结果 / 职责；
 * 给了 `onOpenMember` 时整行是按钮可点进成员会话；没给时行渲染成非交互元素。
 */
export function MembersPill({
  members,
  runtime,
  onOpenMember,
  placeholder
}: {
  members: PlusMember[]
  runtime: Map<string, PlusRuntime>
  onOpenMember?(id: string): void
  /** #219：成员快照（`plus_members`）还没到，名单来自 `session.members` 占位——只有名字，没有职责 / 任务 / 运行态。 */
  placeholder?: boolean
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const [, setTick] = useState(0)
  // 弹层开着且有成员在工作时每秒刷新用时（同电脑端 MemberBar）。
  const anyBusy = members.some((m) => runtime.get(m.id)?.busy)
  useEffect(() => {
    if (!open || !anyBusy) return
    const id = window.setInterval(() => setTick((n) => n + 1), 1000)
    return () => window.clearInterval(id)
  }, [open, anyBusy])
  if (!members.length) return null
  const label = memberCountLabel(members.length)
  return (
    <div className="mx-members">
      <button
        type="button"
        className="ib mx-members__pill"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Users size={15} aria-hidden />
        <span className="mx-members__count">{members.length}</span>
      </button>
      {open && (
        <Sheet title={label} onClose={() => setOpen(false)}>
          <div className="mx-members__sheet">
            {members.map((m) => {
              const rt = runtime.get(m.id)
              const content = (
                <>
                  <Avatar persona={memberPersona(m)} size={30} />
                  <span className="mx-members__main">
                    <span className="mx-members__line">
                      <span className="mx-members__name">{m.name}</span>
                      {/* 只标要你处理的；工作中不加标签（第二行已有转圈 + 任务 + 用时） */}
                      {rt?.waiting && <span className="mx-members__state is-wait">{t('memberWaitShort')}</span>}
                    </span>
                    <span className="mx-members__sub">
                      {/* 占位态没有职责 / 任务 / 运行态：第二行留空，别写「还没派过任务」误导。 */}
                      {!placeholder && <MemberSub m={m} rt={rt} />}
                    </span>
                  </span>
                </>
              )
              return onOpenMember ? (
                <button
                  type="button"
                  className="mx-members__row"
                  key={m.id}
                  onClick={() => {
                    setOpen(false)
                    onOpenMember(m.id)
                  }}
                >
                  {content}
                </button>
              ) : (
                <div className="mx-members__row" key={m.id}>
                  {content}
                </div>
              )
            })}
          </div>
        </Sheet>
      )}
    </div>
  )
}

/** #287 状态行里的一项「正在处理」任务：已成形的一句话 + 开始时间（有就给用时）。 */
export interface ChatStatusTask {
  text: string
  since?: number
}

/**
 * #287 从当前连接状态里取「正在处理」的任务：
 * - 主对话这一轮：`session.busy` 且有 `status`（电脑端下发的进行中提示，如「正在运行命令…」；旧电脑端不带
 *   `status` → 这一项不出现，整行也就不显示）；
 * - 本对话下忙着的成员（`plus.runtime`）：一项，文案取运行态任务名，没有任务名用通用的「正在处理」。
 * 多项并发由 `ChatStatus` 聚合；完成 / 停下后这些来源不再忙，整行随之消失（完成即移除）。
 */
export function chatStatusTasks(
  sid: string,
  session: WebSession | undefined,
  members: PlusMember[],
  runtime: Map<string, PlusRuntime>
): ChatStatusTask[] {
  const tasks: ChatStatusTask[] = []
  if (session?.busy && session.status) {
    tasks.push({ text: session.status, ...(session.since !== undefined ? { since: session.since } : {}) })
  }
  for (const m of members) {
    if (m.removed || m.parentSid !== sid) continue
    const rt = runtime.get(m.id)
    if (!rt?.busy) continue
    const task = rt.task || m.task
    tasks.push({
      text: task ? t('statusDoing', { task }) : t('statusBusy'),
      ...(rt.since !== undefined ? { since: rt.since } : {})
    })
  }
  return tasks
}

/**
 * #287 底部状态行：输入框上方一行，显示当前正在处理的任务与用时（单行，长任务省略不换行）。
 * 只有一项时显示那项的文字；并发多项时聚合成「处理中 N 项」，用时取队头（最早开始的那项）。
 * 没有进行中的任务时整行不渲染。
 */
export function ChatStatus({ tasks }: { tasks: ChatStatusTask[] }): React.JSX.Element | null {
  if (!tasks.length) return null
  const head = tasks.reduce((a, b) => ((a.since ?? Infinity) <= (b.since ?? Infinity) ? a : b))
  const elapsed = head.since ? fmtDuration(Math.max(0, Date.now() - head.since)) : ''
  const text = tasks.length > 1 ? t('statusMulti', { n: tasks.length }) : head.text
  return (
    <div className="mx-status" role="status">
      <span className="mx-status__task" title={text}>
        {text}
      </span>
      {elapsed && <span className="mx-status__time">{elapsed}</span>}
    </div>
  )
}

/**
 * 成员会话标题栏（照电脑端 `TaskBar.tsx:MemberLogHead`）：
 * 「‹ 主角色名」返回主对话 + 分隔线 + 成员头像（工作中带扫光）+ 成员名（悬停看职责）。
 * 工作中不加「工作中」标签，状态由头像表示；没有成员身份时由调用方回退到普通标题栏。
 */
export function MemberChatHeader({
  member,
  ownerName,
  busy,
  onBack,
  extra
}: {
  member: PlusMember
  ownerName: string
  busy?: boolean
  onBack(): void
  /** 标题栏右侧追加（#121 会话操作按钮，排在原版「更多」之前）。 */
  extra?: React.ReactNode
}): React.JSX.Element {
  const back = t('memberBack', { owner: ownerName })
  return (
    <>
      <button type="button" className="ib mx-back" aria-label={back} title={back} onClick={onBack}>
        <ChevronLeft size={20} strokeWidth={1.8} />
        <span>{ownerName}</span>
      </button>
      <span className="mx-members__sep" aria-hidden="true" />
      <Avatar persona={memberPersona(member)} size={24} busy={busy} />
      <b className="tb__title mx-member__name" title={member.duty || undefined}>
        {member.name}
      </b>
      {extra}
    </>
  )
}
