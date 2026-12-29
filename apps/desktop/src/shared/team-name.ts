/**
 * 团队名 / 成员名规则（#154）：主进程、界面与 dev-mock 共用的唯一一份。
 *
 * 原先各写一份：主进程 `team-worktree.ts` 的 `TEAM_NAME_MAX` 与 `/[\s@]/`、界面
 * `redesign/group-name.ts` 的 `TEAM_NAME_MAX = 16`、dev-mock 的又一份 `TEAM_NAME_MAX = 16`。
 * 改一处漏一处就会「界面放行、主进程拒绝」（或反过来）。现在常量、合法字符规则、默认团队名 /
 * 群标题的派生都只在这里，主进程与渲染层引用同一份。
 *
 * 只放纯逻辑与常量：不 import 任何运行时（shared 要能被主进程 / preload / 渲染层 / mobile 四方引用）。
 */

/** 团队名（= 成员名）长度上限：字数按 `String.length`。 */
export const TEAM_NAME_MAX = 16

/** 团队名最小长度：1 个字就够（「A」「B」这类单字名也是有效团队名），0 字才算缺名。 */
export const TEAM_NAME_MIN = 1

/**
 * 团队名里不许出现的字符：空白与 `@`。
 * `@` 是「@某团队」的触发符，名字里带它分不清是在叫谁；空白让名单与提示里的名字断成两截。
 */
export const TEAM_NAME_BAD_CHARS = /[\s@]/

/** 名字不合法的原因（缺名 / 超长 / 含非法字符）；合法返回 null。 */
export type TeamNameProblem = 'empty' | 'tooLong' | 'badChars'

/**
 * 团队名不合法的原因；合法返回 null。
 *
 * `TEAM_NAME_MIN` 只有 1：空串（或比它更短）归到 `empty`，调用方按「缺少团队名」处理。
 */
export function teamNameProblem(raw: string): TeamNameProblem | null {
  const name = (raw ?? '').trim()
  if (!name || name.length < TEAM_NAME_MIN) return 'empty'
  if (name.length > TEAM_NAME_MAX) return 'tooLong'
  if (TEAM_NAME_BAD_CHARS.test(name)) return 'badChars'
  return null
}

/** 把会话标题变成团队名：去掉空白与 `@`、截到上限；什么都不剩时用「团队」。 */
export function teamNameOf(title: string): string {
  const n = (title ?? '').replace(/[\s@]+/g, '').slice(0, TEAM_NAME_MAX)
  return n || '团队'
}

/** 团队群默认标题：`<原会话标题> 的团队群`（不用中点，之后可在群里改名）；原会话没标题时用中性默认。 */
export function teamGroupTitleOf(origTitle: string): string {
  const t = (origTitle ?? '').replace(/\s+/g, ' ').trim()
  return t ? `${t} 的团队群` : '新团队群'
}
