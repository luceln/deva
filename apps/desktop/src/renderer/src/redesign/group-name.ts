/**
 * #154 团队名的界面侧校验（新建团队 / 拉已有会话 / 改名三处共用）。
 *
 * 规则与主进程 `main/services/team-worktree.ts` 的 `TEAM_NAME_MAX` 同值——主进程是权威，
 * 最终判定仍由 `chat:add-team` / `chat:rename-team` 返回（这里只为了「填的时候就看到原因」，
 * 不必等一次提交）。重名（大小写不敏感）单独判：主进程 `findMember` 也是这个比法。
 *
 * 为什么单独成文件：`GroupDialogs.tsx`（弹层）与 `dev-mock/group-mock.ts`（预览假桥）都要用同一套
 * 判定，放一处免得两边各写一份、改了一边忘了另一边。本文件不 import 任何东西（叶子模块）。
 */

/** 团队名上限（字数，按 `String.length`）。 */
export const TEAM_NAME_MAX = 16

/** 团队名不合法的原因。 */
export type TeamNameProblem = 'empty' | 'tooLong' | 'badChars'

/** 名字本身不合法时的原因；合法返回 null。 */
export function teamNameProblem(raw: string): TeamNameProblem | null {
  const name = raw.trim()
  if (!name) return 'empty'
  if (name.length > TEAM_NAME_MAX) return 'tooLong'
  if (/[\s@]/.test(name)) return 'badChars'
  return null
}

/** 名字是否与已有团队重名（大小写不敏感；`taken` 由调用方给，不含自己）。 */
export function isDupTeamName(raw: string, taken: string[]): boolean {
  const want = raw.trim().toLowerCase()
  if (!want) return false
  return taken.some((n) => n.trim().toLowerCase() === want)
}
