/**
 * #154 群聊里「团队」的状态与排序（纯函数，界面与判据共用一份口径）。
 *
 * ## 四态从哪来
 *
 * 团队 = 一条会话（`MemberMeta.sessionId`）。界面能拿到的实时信号只有两样：
 *   · `sessionStates[sessionId]`：`streaming`（这轮在跑）、`attention`（有等你处理的卡）；
 *   · 台账条目自己的 `last.status`：最近一次任务结局（done / failed / stopped）。
 *
 * 合成四态（与 gap 文档 P1-5 一致）：
 *   working = 正在跑；
 *   waiting = 有等你处理的卡（提问 / 计划 / 选文件夹 / 网页登录）；
 *   failed  = 最近一次任务失败且现在既不跑也不等；
 *   idle    = 其余。
 *
 * **不用 `last.status === 'stopped'` 判失败**：用户主动停掉不是失败，按空闲显示。
 *
 * ## 排序（P1-7）
 *
 * 在忙与等你处理的排前面，其次失败，最后空闲；同档按加入先后（数组顺序即加入顺序）。
 * 排序只在「显示」层做，不改台账本身（台账顺序要稳定，不然移除 / 重加会跳位）。
 */
import type { MemberMeta } from '../../../preload'
import type { SessionLiveState, SessionMeta } from '../store/chat'

export type TeamState = 'working' | 'waiting' | 'failed' | 'idle'

/**
 * #223 群里团队数的上限：默认 3（用户拍板），群设置里可改；上限封顶见 {@link MAX_TEAM_MEMBERS}。
 * 界面判满用群自己的值（`teamLimitOf`）；主进程的成员总上限仍是最后一道兜底。
 */
export const DEFAULT_TEAM_LIMIT = 3

/** 成员总上限（与主进程 `members.ts` 的 `MAX_MEMBERS` 同值）——团队数上限最多调到这么多。 */
export const MAX_TEAM_MEMBERS = 10

/** 一个群的团队数上限：群会话上的 `teamLimit`（取整、夹到 1..MAX_TEAM_MEMBERS），没设过用默认 3。 */
export function teamLimitOf(s: SessionMeta): number {
  const raw = s.teamLimit
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_TEAM_LIMIT
  return Math.min(MAX_TEAM_MEMBERS, Math.max(1, Math.floor(raw)))
}

/*
 * #223 拖拽会话入群 / 移出群：两种自定义 dataTransfer 类型（不碰 text/plain 与 text/board-card——
 * 看板卡片拖拽用的就是 text/board-card）。dragover 阶段只能读 `e.dataTransfer.types`，落下时才读值。
 */
/** 普通会话行（拖到群行 = 入群），值是会话 id。 */
export const DRAG_SESSION_MIME = 'text/deva-session'
/** 团队行（拖到列表底部条 = 移出群），值是 `encodeTeamDrag` 的 JSON。 */
export const DRAG_TEAM_MIME = 'text/deva-team-kid'

/** 团队行的拖拽载荷（群 id + 团队会话 id）：拖出群时目标条是全局的，所以要带上群 id。 */
export function encodeTeamDrag(groupId: string, memberSessionId: string): string {
  return JSON.stringify({ groupId, memberSessionId })
}

/** 解团队行拖拽载荷；不是这个形状回 null（不抛错）。 */
export function decodeTeamDrag(raw: string): { groupId: string; memberSessionId: string } | null {
  if (!raw) return null
  try {
    const v = JSON.parse(raw) as { groupId?: unknown; memberSessionId?: unknown }
    if (typeof v?.groupId === 'string' && typeof v?.memberSessionId === 'string' && v.groupId && v.memberSessionId)
      return { groupId: v.groupId, memberSessionId: v.memberSessionId }
  } catch {
    /* 非 JSON（别的来源塞进来的）：当没有载荷 */
  }
  return null
}

/**
 * 这条成员是不是群里的「团队」（`MemberRef.team === true`；会话内成员不是）。
 *
 * `preload` 的 `MemberMeta` 类型还没声明 `team`（主进程 `main/services/members.ts` 的 `MemberRef` 有，
 * 落盘与 IPC 都带过来了），所以这里一处结构断言读它；等 preload 的类型补上后把断言去掉即可（只改这一处）。
 * 放这里而不是 `GroupThread.tsx`：`MemberBar.tsx` 的 `memberPersona` 也要判（团队头像形状），
 * 两处都从本模块取，避免循环依赖。
 */
export function isTeamMember(m: MemberMeta): boolean {
  return (m as MemberMeta & { team?: boolean }).team === true
}

/** 团队台账条目的 `last` 只需读 status；`MemberMeta.last` 已有该字段，这里窄化一下避免到处断言。 */
export function lastStatusOf(m: MemberMeta): 'done' | 'failed' | 'stopped' | undefined {
  return m.last?.status
}

/** 合成一个团队的四态。`waiting` 由调用方按会话活动态 / 待确认卡算好传进来。 */
export function teamStateOf(m: MemberMeta, live?: SessionLiveState, waiting?: boolean): TeamState {
  if (live?.streaming) return 'working'
  if (waiting || live?.attention) return 'waiting'
  if (lastStatusOf(m) === 'failed') return 'failed'
  return 'idle'
}

/** 四态对应的 i18n 键（状态词）。 */
export function teamStateKey(state: TeamState): string {
  if (state === 'working') return 'cf.group.working'
  if (state === 'waiting') return 'cf.group.waitingYou'
  if (state === 'failed') return 'cf.group.failed'
  return 'cf.group.idle'
}

const STATE_RANK: Record<TeamState, number> = { working: 0, waiting: 1, failed: 2, idle: 3 }

/**
 * 按「在忙 / 等你处理 → 失败 → 空闲」重排团队（同档保持加入顺序）。
 * `stateOf` 每个团队算一次，调用方自己决定信号来源。
 */
export function orderTeams<T>(teams: T[], stateOf: (t: T) => TeamState): T[] {
  return teams
    .map((m, i) => ({ m, i, rank: STATE_RANK[stateOf(m)] }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i)
    .map((x) => x.m)
}

/** 在忙 / 等你处理的团队数——群行摘要与胶囊计数用（只数这两类，失败不算在忙）。 */
export function hotCount<T>(teams: T[], stateOf: (t: T) => TeamState): number {
  return teams.filter((m) => {
    const s = stateOf(m)
    return s === 'working' || s === 'waiting'
  }).length
}
