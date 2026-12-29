/**
 * #154 团队名的界面侧校验（新建团队 / 拉已有会话 / 改名三处共用）。
 *
 * 常量与合法字符规则只有一份：`shared/team-name.ts`（`TEAM_NAME_MAX` / `TEAM_NAME_BAD_CHARS` /
 * `teamNameProblem`）——主进程 `main/services/team-worktree.ts` 的 `teamNameError` 用的也是它，
 * 这里直接转导出、不另抄一份，免得「界面放行、主进程拒绝」。重名（大小写不敏感）单独判：
 * 主进程 `findMember` 也是这个比法。
 *
 * 为什么单独成文件：`GroupDialogs.tsx`（弹层）等界面共用同一套判定，放一处免得两边各写一份。
 */
export { TEAM_NAME_MAX, TEAM_NAME_MIN, teamNameProblem, type TeamNameProblem } from '../../../shared/team-name'

/** 名字是否与已有团队重名（大小写不敏感；`taken` 由调用方给，不含自己）。 */
export function isDupTeamName(raw: string, taken: string[]): boolean {
  const want = raw.trim().toLowerCase()
  if (!want) return false
  return taken.some((n) => n.trim().toLowerCase() === want)
}
