/**
 * #154 群聊（团队群）的侧栏与头部：群行当父行、团队会话缩进挂在它下面；群头部成员条按团队条显示。
 *
 * ## 为什么单独成文件
 *
 * `Rail.tsx` / `Conversation.tsx` 都已超过 800 行（仓库约定：超过 800 行的源文件，新功能放新模块）。
 * 这里只放群相关的两块，`Rail` 与 `Conversation` 各自 import 一处，不反向依赖。
 *
 * ## 与真机数据的关系
 *
 * 团队的来源就是群会话自己的 `members`（`MemberRef`，`team: true` 的那几条）——不另查成员会话清单：
 * 「拉已有会话进群」后那条会话变成成员会话（`parentId` 指向群），照样只从 `members` 里取得到。
 *
 * `preload` 的 `MemberMeta` 类型目前还没声明 `team` 字段（主进程 `main/services/members.ts` 的
 * `MemberRef` 有，落盘与 IPC 都带过来了），所以经 `group-state.ts` 的 {@link isTeamMember} 一处结构断言读它，
 * 等 preload 的类型补上后把断言去掉即可（只改那一处）。
 */
import { useMemo, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  Globe,
  Layers,
  Pencil,
  RotateCcw,
  Square,
  TriangleAlert,
  UserMinus
} from 'lucide-react'
import type { MemberMeta, TaskRecord } from '../../../preload'
import type { Persona } from '../mock/extensions'
import type { SessionLiveState, SessionMeta } from '../store/chat'
import { useI18n } from '../i18n/i18n'
import { Avatar, AvatarStack, fill, MembersPill, ThreadTaskBadge, usePopClose, useRelativeTime } from './shell-common'
import { type MemberEntry, memberPersona } from './MemberBar'
import { useWorktreeLabelOf } from './worktree-label'
import { isTeamMember, orderTeams, teamStateKey, teamStateOf, type TeamState } from './group-state'
import { DRAG_SESSION_MIME, DRAG_TEAM_MIME, encodeTeamDrag } from './group-state'

/* `isTeamMember` 已挪到 `group-state.ts`（`MemberBar` 的 `memberPersona` 也要用，放这里会形成循环依赖）；
   仍从这里转出，原来的 import 点（Rail / Conversation / ChatFirstShell）不用改。 */
export { isTeamMember }

/** 群会话里还没移除的团队（按加入先后）。 */
export function teamsOf(s: SessionMeta): MemberMeta[] {
  return (s.members ?? []).filter((m) => !m.removed && isTeamMember(m))
}

/** 团队四态（供 Rail / Conversation 复用同一口径）。 */
export function teamStateIn(states: Record<string, SessionLiveState>, m: MemberMeta): TeamState {
  const live = states[m.sessionId]
  return teamStateOf(m, live, !!live?.attention)
}

/** 群行左下角那句摘要：「2 个团队」；一个都没有时写「还没有团队」。折叠后仍显示它。 */
function useTeamSummary(s: SessionMeta, states: Record<string, SessionLiveState>): string {
  const { t } = useI18n()
  const teams = teamsOf(s)
  if (!teams.length) return t('cf.group.noTeam')
  const busy = teams.filter((m) => teamStateIn(states, m) === 'working').length
  const base = fill(t('cf.group.teamCount'), { n: String(teams.length) })
  return busy ? `${base}，${fill(t('cf.group.teamWorkingN'), { n: String(busy) })}` : base
}

/** 团队行尾的状态词 / 徽标（四态统一从 `group-state.ts` 取词）。 */
function stateLabel(t: (k: string) => string, state: TeamState): string {
  return state === 'idle' ? '' : t(teamStateKey(state))
}

/**
 * 侧栏里一条团队会话（缩进挂在群行下）。
 * 抽成独立组件，避免 `GroupThreadRow` 一个函数里塞两套行结构（函数大小约束 ≥150 行要拆）。
 */
function TeamKidRow({
  m,
  groupId,
  personas,
  owner,
  states,
  activeSessionId,
  dragging,
  onDragStart,
  onDragEnd,
  onOpen
}: {
  m: MemberMeta
  /** 所属群会话 id（#223 拖出群时载荷要带它）。 */
  groupId: string
  personas: Persona[]
  owner?: Persona
  states: Record<string, SessionLiveState>
  activeSessionId: string
  /** #223 正被拖动（淡化 + 抓握手势，参考花名册 `.cf-prow.is-dragging`）。 */
  dragging?: boolean
  onDragStart?: (memberSessionId: string) => void
  onDragEnd?: () => void
  onOpen: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const labelOf = useWorktreeLabelOf()
  const persona = memberPersona(m, personas, owner)
  const live = states[m.sessionId]
  const state = teamStateOf(m, live, !!live?.attention)
  const on = m.sessionId === activeSessionId
  const label = m.root ? labelOf(m.root) : ''
  const word = stateLabel(t, state)
  return (
    <button
      type="button"
      data-team-state={state}
      draggable={!!onDragStart}
      onDragStart={
        onDragStart
          ? (e) => {
              e.dataTransfer.setData(DRAG_TEAM_MIME, encodeTeamDrag(groupId, m.sessionId))
              e.dataTransfer.effectAllowed = 'move'
              onDragStart(m.sessionId)
            }
          : undefined
      }
      onDragEnd={onDragEnd}
      className={`cf-thread cf-thread--team${on ? ' is-active' : ''}${state === 'working' ? ' is-working' : ''}${state === 'waiting' ? ' is-wait' : ''}${state === 'failed' ? ' is-failed' : ''}${dragging ? ' is-dragging' : ''}`}
      onClick={() => onOpen(m.sessionId)}
    >
      <span className="cf-thread__face">
        <Avatar persona={persona} size={28} busy={state === 'working'} plain />
      </span>
      <span className="cf-thread__main">
        <span className="cf-thread__top">
          <span className="cf-thread__title">{m.name}</span>
          <span className={`cf-thread__time cf-gteam__state${state === 'working' ? ' is-working' : ''}${state === 'waiting' ? ' is-wait' : ''}${state === 'failed' ? ' is-failed' : ''}`}>
            {word}
          </span>
        </span>
        <span className="cf-thread__sub">
          {label ? (
            <span className="cf-thread__owner cf-thread__owner--ws" title={m.root ?? undefined}>
              <Folder size={11} />
              <span className="cf-thread__wsname">{label}</span>
            </span>
          ) : (
            <span className="cf-thread__owner">{m.duty || t('cf.group.idle')}</span>
          )}
        </span>
      </span>
    </button>
  )
}

/** 群行左侧的折叠箭头：只管折叠、不切会话（stopPropagation）；空群不画（见上方注释）。 */
function GroupChevron({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <button
      type="button"
      className="cf-gthread__chev"
      aria-label={collapsed ? t('cf.group.expandTeams') : t('cf.group.collapseTeams')}
      title={collapsed ? t('cf.group.expandTeams') : t('cf.group.collapseTeams')}
      onClick={(e) => {
        e.stopPropagation()
        onToggle()
      }}
    >
      {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
    </button>
  )
}

/**
 * #223 群行当「入群」落点：只在拖的是普通会话（`text/deva-session`）时接，悬停时整行高亮。
 * 抽成小 hook，免得 `GroupThreadRow` 超函数大小（≥150 行要拆）。
 */
function useSessionDropTarget(onDropSession?: (sessionId: string) => void): {
  dropOn: boolean
  handlers: {
    onDragOver: (e: React.DragEvent) => void
    onDragLeave: (e: React.DragEvent) => void
    onDrop: (e: React.DragEvent) => void
  }
} {
  const [dropOn, setDropOn] = useState(false)
  const accept = (e: React.DragEvent): boolean =>
    !!onDropSession && e.dataTransfer.types.includes(DRAG_SESSION_MIME)
  return {
    dropOn,
    handlers: {
      onDragOver: (e) => {
        if (!accept(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        if (!dropOn) setDropOn(true)
      },
      onDragLeave: (e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return
        setDropOn(false)
      },
      onDrop: (e) => {
        if (!accept(e)) return
        e.preventDefault()
        e.stopPropagation()
        setDropOn(false)
        const id = e.dataTransfer.getData(DRAG_SESSION_MIME)
        if (id) onDropSession?.(id)
      }
    }
  }
}

/**
 * 侧栏里一条群会话：父行（群本身）+ 缩进挂在下面的团队会话行。
 *
 * - 点父行 → 进群会话；点父行左边的 chevron → 折叠 / 展开下面的团队（不切会话）。
 * - 父行与普通对话行长得不一样：左边一条主题色竖条 + 叠头像（GroupFace）+「群」标 + 副标题写团队数。
 * - 团队行：头像小一号、标题小一档，第二行挂分支 / 目录标签（`useWorktreeLabelOf`：worktree 显示分支名，
 *   普通目录回落目录名）；行尾写四态之一（工作中 / 等你处理 / 失败）。
 */
export function GroupThreadRow({
  session,
  personas,
  owner,
  states,
  activeSessionId,
  face,
  broken,
  tasks,
  browserPages,
  collapsed,
  onToggle,
  onOpen,
  onContext,
  onDropSession,
  onTeamDragStart,
  onTeamDragEnd,
  draggingTeamId
}: {
  session: SessionMeta
  personas: Persona[]
  owner?: Persona
  states: Record<string, SessionLiveState>
  /** 当前正开着的会话（可能是群本身，也可能是它下面的某个团队）。 */
  activeSessionId: string
  /** 群头像（由 Rail 用 GroupFace 拼好传入，免得这里再引 Rail 造成循环依赖）。 */
  face: React.ReactNode
  broken: 'broken' | 'nokey' | null
  tasks: TaskRecord[]
  browserPages: number
  collapsed: boolean
  onToggle: () => void
  onOpen: (id: string) => void
  onContext: (e: React.MouseEvent) => void
  /** #223 会话行拖到本群行上松手（会话 id）——外壳弹改名输入框并 addTeam。 */
  onDropSession?: (sessionId: string) => void
  /** #223 团队行开始 / 结束拖动（Rail 据此在列表底部出「移出群」落点条）。 */
  onTeamDragStart?: (memberSessionId: string) => void
  onTeamDragEnd?: () => void
  /** #223 正被拖动的团队会话 id（那一行淡化）。 */
  draggingTeamId?: string | null
}): React.JSX.Element {
  const { t } = useI18n()
  const rel = useRelativeTime()
  const summary = useTeamSummary(session, states)
  // P1-7：在忙 / 等你处理 / 失败的团队排前面，同档按加入顺序。
  const teams = useMemo(() => orderTeams(teamsOf(session), (m) => teamStateIn(states, m)), [session, states])
  const isActive = session.id === activeSessionId
  const isTask = session.id.startsWith('task-')
  const { dropOn, handlers: dropHandlers } = useSessionDropTarget(onDropSession)
  return (
    <div className="cf-gthread">
      <div
        className={`cf-thread cf-thread--group${teams.length ? '' : ' is-empty'}${isActive ? ' is-active' : ''}${dropOn ? ' is-drop' : ''}`}
        {...dropHandlers}
        role="button"
        tabIndex={0}
        aria-expanded={teams.length ? !collapsed : undefined}
        onClick={() => onOpen(session.id)}
        onContextMenu={onContext}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onOpen(session.id)
          }
        }}
      >
        {/* chevron：只管折叠，不切会话（stopPropagation，免得点一下把群也打开）。
            空群没有可折叠的东西，**连占位都不画**：占着 16px 那一列会把整行（含头像）推右 20px，
            看着像平白缩进了一级（用户反馈「空群怎么缩进了」）。不占位时行按普通对话行对齐（见 .is-empty）。 */}
        {teams.length > 0 && <GroupChevron collapsed={collapsed} onToggle={onToggle} />}
        <span className="cf-thread__face">{face}</span>
        <div className="cf-thread__main">
          <div className="cf-thread__top">
            <span className="cf-thread__title">{session.title || t('chat.untitled')}</span>
            <span className="cf-thread__time">{rel(session.updatedAt)}</span>
          </div>
          <div className="cf-thread__sub">
            <div className="cf-thread__owner">{summary}</div>
            <span className="cf-thread__badges">
              <span className="cf-thread__badge cf-thread__badge--group" title={t('cf.group.teamGroup')}>
                {t('cf.group.marker')}
              </span>
              {broken && (
                <span
                  className={`cf-thread__badge cf-thread__badge--broken${broken === 'nokey' ? ' is-nokey' : ''}`}
                  title={broken === 'nokey' ? t('cf.modelSwap.noKey') : t('cf.modelSwap.broken')}
                >
                  <TriangleAlert size={13} />
                </span>
              )}
              <ThreadTaskBadge isTask={isTask} tasks={tasks} />
              {browserPages > 0 && (
                <span
                  className="cf-thread__badge"
                  title={t('browser.threadBadge').replace('{n}', String(browserPages))}
                >
                  <Globe size={12} />
                </span>
              )}
            </span>
          </div>
        </div>
      </div>
      {teams.length > 0 && !collapsed && (
        <div className="cf-gthread__kids">
          {teams.map((m) => (
            <TeamKidRow
              key={m.sessionId}
              m={m}
              groupId={session.id}
              personas={personas}
              owner={owner}
              states={states}
              activeSessionId={activeSessionId}
              dragging={draggingTeamId === m.sessionId}
              onDragStart={onTeamDragStart}
              onDragEnd={onTeamDragEnd}
              onOpen={onOpen}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 下拉里的一行团队：头像 + 名字 + 状态签 + 分支 / 职责 + 行尾动作。
 * 动作按状态给：在忙 → 停止；失败 → 重试；铅笔改名与移除始终在（给了回调才出）。
 * 抽成独立组件，避免 `GroupTeamBar` 一个函数里塞整段行结构（函数大小约束）。
 */
function TeamDdRow({
  meta,
  persona,
  state,
  label,
  onOpen,
  onOpenWaiting,
  onRename,
  onRemove,
  onStop,
  onRetry
}: {
  meta: MemberMeta
  persona?: Persona
  state: TeamState
  label: string
  onOpen: () => void
  onOpenWaiting?: () => void
  onRename?: () => void
  onRemove?: () => void
  onStop?: () => void
  onRetry?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const working = state === 'working'
  const wait = state === 'waiting'
  return (
    <div className="cf-members__row" data-team-state={state}>
      <button
        type="button"
        className="cf-members__open"
        onClick={() => (wait && onOpenWaiting ? onOpenWaiting() : onOpen())}
      >
        <Avatar persona={persona} size={28} plain busy={working} />
        <span className="cf-members__main">
          <span className="cf-members__line">
            <span className="cf-members__name">{meta.name}</span>
            <span
              className={`cf-gteam__state${working ? ' is-working' : ''}${wait ? ' is-wait' : ''}${state === 'failed' ? ' is-failed' : ''}`}
              title={wait ? t('cf.group.waitingHint') : state === 'failed' ? t('cf.group.failedHint') : undefined}
            >
              {t(teamStateKey(state))}
            </span>
          </span>
          <span className="cf-members__sub">
            <span className="cf-members__text" title={meta.root ?? undefined}>
              {label || meta.duty || t('cf.group.idle')}
            </span>
          </span>
        </span>
      </button>
      {working && onStop && (
        <button
          type="button"
          className="cf-members__del cf-gteam__stop"
          aria-label={fill(t('cf.group.stopTeamOf'), { name: meta.name })}
          title={t('cf.group.stopTeam')}
          onClick={onStop}
        >
          <Square size={13} fill="currentColor" />
        </button>
      )}
      {state === 'failed' && onRetry && (
        <button
          type="button"
          className="cf-members__del cf-gteam__retry"
          aria-label={fill(t('cf.group.retryTeamOf'), { name: meta.name })}
          title={t('cf.group.retryTeam')}
          onClick={onRetry}
        >
          <RotateCcw size={14} />
        </button>
      )}
      {onRename && (
        <button
          type="button"
          className="cf-members__del cf-gteam__edit"
          aria-label={t('cf.group.renameAction')}
          title={t('cf.group.renameAction')}
          onClick={onRename}
        >
          <Pencil size={14} />
        </button>
      )}
      {onRemove && (
        <button
          type="button"
          className="cf-members__del cf-gteam__remove"
          aria-label={fill(t('cf.group.removeTeamOf'), { name: meta.name })}
          title={t('cf.group.removeTeam')}
          onClick={onRemove}
        >
          <UserMinus size={14} />
        </button>
      )}
    </div>
  )
}

/**
 * 群头部的团队入口：照成员入口（`MembersPill`「👥 N」）收成一枚紧凑胶囊——层叠图标（`Layers`，与成员的 `Users`
 * 区分开）+ 最多 3 枚叠放头像 + 计数（如「5 个团队」）；只有一个团队时不写计数、直接写团队名，认得出是谁。
 * 点开下拉列出**全部**团队：头像 + 名字 + 分支 + 状态（四态），行尾按状态给停止 / 重试，另有铅笔改名与移除。
 * 点一行进它的单聊（在等你处理的点开直达那张待确认卡）。
 *
 * 不再「一枚团队一枚长胶囊」：团队最多 10 位，那样会把头部撑成两三行、还挤扁角色名。
 * 窄窗口（≤1080px）收起头像叠放与完整文案，只留图标 + 数字（单个团队仍留名字），头部始终一行。
 * 没有团队时返回 null（空群的头部不放任何占位，加入入口在输入框左下角）。
 */
export function GroupTeamBar({
  members,
  sessionStates,
  onOpen,
  onOpenWaiting,
  onRename,
  onRemove,
  onStop,
  onRetry
}: {
  members: MemberEntry[]
  sessionStates: Record<string, SessionLiveState>
  onOpen: (memberSessionId: string) => void
  /** 在等你处理的团队被点开：直达它的待确认卡（缺省同 onOpen）。 */
  onOpenWaiting?: (memberSessionId: string) => void
  /** 重命名这个团队（省略就不出铅笔按钮）。 */
  onRename?: (m: MemberMeta) => void
  /** 移除这个团队（省略就不出移除按钮）：台账摘掉它、团队会话回到顶层列表，群保留。 */
  onRemove?: (m: MemberMeta) => void
  /** 停掉这个团队（在忙时出）：连带停后台任务并回读状态，给回执。 */
  onStop?: (m: MemberMeta) => void
  /** 重试这个团队（失败时出）：走现有发送路径重新派任务。 */
  onRetry?: (m: MemberMeta) => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const labelOf = useWorktreeLabelOf()
  // 下拉浮层相对入口的左边距（入口贴右时是负数）；null = 收起。
  const [at, setAt] = useState<number | null>(null)
  const ref = useRef<HTMLDivElement>(null)
  const open = at !== null
  usePopClose(open, ref, setAt)
  const stateOf = (m: MemberMeta): TeamState => teamStateIn(sessionStates, m)
  // P1-7：在忙 / 等你处理 / 失败置前，其余按加入先后。
  const teams = orderTeams(
    members.filter((m) => isTeamMember(m.meta)),
    (e) => stateOf(e.meta)
  )
  if (!teams.length) return null
  const count = fill(t('cf.group.teamCount'), { n: String(teams.length) })
  const single = teams.length === 1 ? teams[0].meta.name : ''
  const full = single || count
  const short = single || String(teams.length)
  /* 入口只摆前 3 枚头像叠放（`AvatarStack`；≤ max 时不加「+N」遮罩，人数靠旁边的计数表达） */
  const stack = teams
    .slice(0, 3)
    .map((e) => e.persona)
    .filter((p): p is Persona => !!p)
  const toggle = (): void => {
    if (open) return setAt(null)
    const left = ref.current?.getBoundingClientRect().left ?? 0
    setAt(Math.min(0, window.innerWidth - left - 340))
  }
  return (
    <div className="cf-gteambar" ref={ref}>
      <MembersPill open={open} countText={full} onToggle={toggle}>
        <Layers size={13} className="cf-gteambar__icon" aria-hidden />
        {stack.length > 0 && (
          <span className="cf-gteambar__stack">
            <AvatarStack personas={stack} size={18} max={3} plain />
          </span>
        )}
        <span className="cf-gteambar__full">{full}</span>
        <span className="cf-gteambar__short" aria-hidden>
          {short}
        </span>
      </MembersPill>
      {open && (
        <div className="cf-members__dd cf-gteam__dd" style={{ left: at }}>
          <div className="cf-members__head">{count}</div>
          {teams.map(({ meta, persona }) => {
            const state = stateOf(meta)
            const label = meta.root ? labelOf(meta.root) : ''
            return (
              <TeamDdRow
                key={meta.sessionId}
                meta={meta}
                persona={persona}
                state={state}
                label={label}
                onOpen={() => {
                  setAt(null)
                  onOpen(meta.sessionId)
                }}
                onOpenWaiting={
                  onOpenWaiting
                    ? () => {
                        setAt(null)
                        onOpenWaiting(meta.sessionId)
                      }
                    : undefined
                }
                onRename={
                  onRename
                    ? () => {
                        setAt(null)
                        onRename(meta)
                      }
                    : undefined
                }
                onRemove={
                  onRemove
                    ? () => {
                        setAt(null)
                        onRemove(meta)
                      }
                    : undefined
                }
                onStop={
                  onStop
                    ? () => {
                        setAt(null)
                        onStop(meta)
                      }
                    : undefined
                }
                onRetry={
                  onRetry
                    ? () => {
                        setAt(null)
                        onRetry(meta)
                      }
                    : undefined
                }
              />
            )
          })}
        </div>
      )}
    </div>
  )
}

/** 让 `useState` 折叠态跟着列表重排不丢：Rail 里用它保存每个群的折叠态。 */
export type GroupCollapseState = Record<string, boolean>
export const toggleCollapsed = (cur: GroupCollapseState, id: string): GroupCollapseState => ({
  ...cur,
  [id]: !cur[id]
})
/** 折叠态读法：默认展开（`true` 才是折叠）。 */
export const isCollapsed = (s: GroupCollapseState, id: string): boolean => s[id] === true
/** 供 Rail 用的小 hook（把 useState 收在这一处，免得 Rail 再写一遍）。 */
export function useGroupCollapse(): [GroupCollapseState, (id: string) => void] {
  const [state, setState] = useState<GroupCollapseState>({})
  return [state, (id: string) => setState((cur) => toggleCollapsed(cur, id))]
}
