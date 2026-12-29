/**
 * 团队群（`#154` / `#223`）的群管理动作：改团队名、换群管理角色、改团队数上限。
 *
 * 为什么单独一个文件：`chat.ts` 已 1800+ 行，新 IPC 的处理函数（校验、落盘、广播）放这里，
 * `chat.ts` 只留一行 `ipcMain.handle` 转调，与 `team-worktree.ts` 同一个做法。
 *
 * 依赖方向单向：本文件 → `chat-store` / `members` / `team-worktree` / `personas` / `chat-bus`，
 * 它们都不反向 import 本文件。
 */
import { publishSessionsChanged } from './chat-bus'
import { getSession, save as saveProject } from './chat-store'
import { getPersona } from './personas'
import { activeMembers, MAX_MEMBERS, type MemberRef } from './members'
import { teamNameError } from './team-worktree'
import { isEn } from '../locale'

/** 改名团队的结果（`chat:rename-team`）：成功回最终团队名，失败给一句原因。 */
export type RenameTeamResult = { ok: true; name: string } | { ok: false; message: string }

/** 换群管理角色的结果（`chat:set-group-persona`）：成功回落盘的角色 id。 */
export type SetGroupPersonaResult = { ok: true; personaId: string } | { ok: false; message: string }

/** 改团队数上限的结果（`chat:set-group-team-limit`）。 */
export type SetGroupTeamLimitResult = { ok: true } | { ok: false; message: string }

/** 这条会话是团队群（群管理）吗；不是就回一句「只有团队群才能……」。 */
function groupOrErr(sessionId: string, en: boolean, enMsg: string, zhMsg: string): string | null {
  const s = getSession(sessionId)
  if (!s) return en ? 'Conversation not found.' : '会话不存在。'
  if (s.group !== true) return en ? enMsg : zhMsg
  return null
}

/**
 * 改群里的一个团队名（`chat:rename-team`）。
 *
 * **只改台账上的名字与团队会话标题，不改 `team/<slug>` 分支名**：分支已经建出、还可能已经
 * 有提交在它上面，改分支名会让既有工作副本（`focusRoot` 指向它）与提交记录对不上。
 *
 * 校验与 `joinTeam` / 界面 `group-name.ts` 同一套：不超过 `TEAM_NAME_MAX` 字、不含空白与 `@`、
 * 群里不重名（大小写不敏感，排除自己）。名字空（`name` 缺省）直接拒，不回退到会话标题。
 */
export function renameTeamInGroup(sessionId: string, memberSessionId: string, rawName: string): RenameTeamResult {
  const en = isEn()
  const err = groupOrErr(sessionId, en, 'Only a team group can rename a team.', '只有团队群才能改团队名。')
  if (err) return { ok: false, message: err }
  const main = getSession(sessionId)!
  const teams = activeMembers(main.members).filter((m) => m.team === true)
  const ref = teams.find((m) => m.sessionId === memberSessionId)
  if (!ref) return { ok: false, message: en ? 'That team is not in this group.' : '这个团队不在群里。' }

  const name = (rawName ?? '').trim()
  const nameErr = teamNameError(name)
  if (nameErr) return { ok: false, message: nameErr }
  const dup = teams.find((m) => m.sessionId !== memberSessionId && m.name.toLowerCase() === name.toLowerCase())
  if (dup)
    return {
      ok: false,
      message: en ? `This group already has a team named "${name}". Pick another name.` : `群里已有叫「${name}」的团队了，换个名字。`
    }

  ref.name = name
  saveProject(sessionId)
  const sub = getSession(memberSessionId)
  if (sub) {
    sub.title = name
    saveProject(memberSessionId)
  }
  publishSessionsChanged()
  return { ok: true, name }
}

/**
 * 换群管理角色（`chat:set-group-persona`）：只改群会话自己的 `personaId`（群管理帽子的设定来源）。
 *
 * 校验角色存在（`getPersona`）后再写；不动任何成员、不动历史。与界面「群设置」里那一项同义。
 */
export function setGroupPersona(sessionId: string, personaIdRaw: string): SetGroupPersonaResult {
  const en = isEn()
  const err = groupOrErr(sessionId, en, 'Only a team group can change the group manager role.', '只有团队群才能换群管理角色。')
  if (err) return { ok: false, message: err }
  const personaId = (personaIdRaw ?? '').trim()
  if (!personaId)
    return { ok: false, message: en ? 'Pick a group manager role.' : '请选择一个群管理角色。' }
  if (!getPersona(personaId))
    return { ok: false, message: en ? 'That role does not exist anymore. Pick another one.' : '这个角色已经不存在了，请换一个。' }

  const s = getSession(sessionId)!
  s.personaId = personaId
  saveProject(sessionId)
  publishSessionsChanged()
  return { ok: true, personaId }
}

/**
 * 改「团队数上限」（`chat:set-group-team-limit`，#223）：群会话自己的 `teamLimit`。
 *
 * 取值与界面同一口径：**1 到 `MAX_MEMBERS` 之间的整数**（`group-state.ts` 的 `MAX_TEAM_MEMBERS`
 * 与 `members.ts` 的 `MAX_MEMBERS` 同值 10；`DEFAULT_TEAM_LIMIT = 3` 是渲染层缺省，主进程只存显式值）。
 * 0 / 负数 / 小数 / 超上限一律拒，不夹不取整——界面已经做过一遍，这里是权威判定。
 */
export function setGroupTeamLimit(sessionId: string, raw: number): SetGroupTeamLimitResult {
  const en = isEn()
  const err = groupOrErr(sessionId, en, 'Only a team group can set a team limit.', '只有团队群才能设置团队数上限。')
  if (err) return { ok: false, message: err }
  const n = Number(raw)
  if (!Number.isFinite(n) || Math.floor(n) !== n || n < 1 || n > MAX_MEMBERS)
    return {
      ok: false,
      message: en
        ? `Team limit must be a whole number from 1 to ${MAX_MEMBERS}.`
        : `团队数上限要填 1 到 ${MAX_MEMBERS} 之间的整数。`
    }
  const s = getSession(sessionId)!
  s.teamLimit = n
  saveProject(sessionId)
  publishSessionsChanged()
  return { ok: true }
}

/** 供别的模块读「这条群会话的团队数上限」时的统一口径（缺省 3，夹到 1..MAX_MEMBERS）。 */
export const DEFAULT_TEAM_LIMIT = 3

export function teamLimitOfGroup(s: { teamLimit?: number } | undefined): number {
  const raw = s?.teamLimit
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_TEAM_LIMIT
  return Math.min(MAX_MEMBERS, Math.max(1, Math.floor(raw)))
}

/** 群里的团队数（只算 `team: true` 且未移除的；会话内成员不算）。 */
export function teamCountOf(main: { members?: MemberRef[] } | undefined): number {
  return activeMembers(main?.members).filter((m) => m.team === true).length
}
