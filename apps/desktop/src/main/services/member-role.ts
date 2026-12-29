import { getSession, type StoredSession } from './chat-store'

/**
 * 一个会话在「谁管谁」上的角色。群聊（#154）引入「团队」后，`parentId` 有值不再等于「普通子成员」：
 *
 *  - `main`   普通主对话（无 `parentId`）：管理自己的一套成员；本身是团队群时还能用 `group_dispatch`。
 *  - `team`   团队的会话（`parentId` 指向一条**团队群**）：既向群管理交差回流，又**继续管理自己那一套班子**
 *             （它是从一条普通会话整体转成群里的第一个团队得来的，原成员班子与目录都保留）。
 *  - `member` 普通子成员 / fork（`parentId` 指向**普通会话**，不是群）：只能读主对话、交差回流，不建成员。
 *
 * 判据只看父会话是不是团队群（`group === true`）：群里的成员都是走 `addTeamMember` 挂进来的**团队**，
 * 所以「父是群」与「团队台账」同源。普通会话的成员 / fork 的父不是群，仍是普通成员。
 *
 * 之前 `chat-turns.ts` 用 `isMember = !!session.parentId` 一刀切，把转群后的团队也当成了普通成员，
 * 于是它被禁掉了 `create_member` / `member_send` / 名单，管不动自己的班子。抽出这个纯函数做**最小角色识别**：
 * 只按父会话区分团队与普通成员，不全局解禁 member（普通成员 / fork 的限制照旧）。
 */
export type SessionRole = 'main' | 'team' | 'member'

export function roleOfSession(session: Pick<StoredSession, 'parentId'>): SessionRole {
  if (!session.parentId) return 'main'
  const parent = getSession(session.parentId)
  return parent?.group === true ? 'team' : 'member'
}

/**
 * 一个角色的成员能力范围。**模型请求的工具集合与执行闸门两端共用这一处判定**，避免「请求里给了、执行时拦掉」
 * 或反过来。普通成员 / fork 仍收窄（`restrictMemberTools`），团队与主对话都不收窄。
 */
export interface RoleCapabilities {
  /** 成员侧工具：read_main / report_to_main / reply_task / ask_main。 */
  memberSide: boolean
  /** 主成员工具：create_member / member_send / member_stop / member_status / set_member_model …（管自己的班子）。 */
  mainMember: boolean
  /** 群分发工具 group_dispatch 的资格（只在「是团队群的主对话」时挂上，见 chat-turns 里的 session.group）。 */
  groupDispatch: boolean
  /** 随消息注入自己的成员名单。 */
  listMembers: boolean
  /** 用 MEMBER_EXCLUDED 收窄工具表（只有普通成员 / fork 需要）。 */
  restrictMemberTools: boolean
}

export function roleCapabilities(role: SessionRole): RoleCapabilities {
  if (role === 'main')
    return { memberSide: false, mainMember: true, groupDispatch: true, listMembers: true, restrictMemberTools: false }
  if (role === 'team')
    return { memberSide: true, mainMember: true, groupDispatch: false, listMembers: true, restrictMemberTools: false }
  return { memberSide: true, mainMember: false, groupDispatch: false, listMembers: false, restrictMemberTools: true }
}
