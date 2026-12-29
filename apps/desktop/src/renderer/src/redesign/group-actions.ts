/**
 * #154 群聊里「团队」的动作通道（真机走 preload 上的同名方法，预览由 dev-mock/bridge.ts 的假桥接住）。
 *
 * ## 类型与断言的边界
 *
 * 入参 / 出参类型统一用 `shared/chat-protocol.ts` 的那一份（`ChatStopMemberResult` 等），本模块不再复述。
 * preload 的 `chat` 接口还没声明这几支方法，所以只在「取方法」这一处做结构断言；方法不存在时回兜底值
 * （界面据此给「当前版本还不支持」），等 preload 补齐声明后把断言换成直接调即可。
 *
 * 停止团队的约定（与主进程 `chat:stop-member` 对齐）：
 *   `(sessionId, memberSessionId)` → `{ ok, turnAborted, tasks: { total, stopped, remaining } }`
 *   `tasks` 是停完后**回读**的后台任务状态，界面回执必须按它如实写，不能只写「已停止」。
 *   停止 ≠ 移除：不改 `removed`，团队留在群里。
 */
import type {
  ChatRenameTeamRequest,
  ChatRenameTeamResult,
  ChatSetGroupPersonaRequest,
  ChatSetGroupPersonaResult,
  ChatSetGroupTeamLimitRequest,
  ChatSetGroupTeamLimitResult,
  ChatStopMemberResult
} from '../../../shared/chat-protocol'

/** 找不到成员 / 通道未接入时的兜底值（与主进程的 not-found 返回同形）。 */
const EMPTY_STOP: ChatStopMemberResult = { ok: false, turnAborted: false, tasks: { total: 0, stopped: 0, remaining: 0 } }

/** 停掉一个团队（在忙时用）。找不到成员 / 通道未接入时回 ok:false。 */
export async function callStopMember(
  sessionId: string,
  memberSessionId: string
): Promise<ChatStopMemberResult> {
  const chat = window.deva.chat as unknown as {
    stopMember?: (sessionId: string, memberSessionId: string) => Promise<ChatStopMemberResult>
  }
  if (typeof chat.stopMember !== 'function') return EMPTY_STOP
  return chat.stopMember(sessionId, memberSessionId)
}

/** 改群管理角色（`chat:set-group-persona`）：只改群会话自己的角色。通道未接入时回 ok:false + 空 message。 */
export async function callSetGroupPersona(
  req: ChatSetGroupPersonaRequest
): Promise<ChatSetGroupPersonaResult> {
  const chat = window.deva.chat as unknown as {
    setGroupPersona?: (req: ChatSetGroupPersonaRequest) => Promise<ChatSetGroupPersonaResult>
  }
  if (typeof chat.setGroupPersona !== 'function') return { ok: false, message: '' }
  return chat.setGroupPersona(req)
}

/** 改「团队数上限」（`chat:set-group-team-limit`）：通道不在时回 ok:false + 空 message（界面给「当前版本还不支持」那句）。 */
export async function callSetGroupTeamLimit(
  req: ChatSetGroupTeamLimitRequest
): Promise<ChatSetGroupTeamLimitResult> {
  const chat = window.deva.chat as unknown as {
    setGroupTeamLimit?: (req: ChatSetGroupTeamLimitRequest) => Promise<ChatSetGroupTeamLimitResult>
  }
  if (typeof chat.setGroupTeamLimit !== 'function') return { ok: false, message: '' }
  return chat.setGroupTeamLimit(req)
}

/** 改群里的团队名（`chat:rename-team`）：只改台账名字与会话标题，分支名不动。通道不在时回 ok:false + 空 message。 */
export async function callRenameTeam(req: ChatRenameTeamRequest): Promise<ChatRenameTeamResult> {
  const chat = window.deva.chat as unknown as {
    renameTeam?: (req: ChatRenameTeamRequest) => Promise<ChatRenameTeamResult>
  }
  if (typeof chat.renameTeam !== 'function') return { ok: false, message: '' }
  return chat.renameTeam(req)
}
