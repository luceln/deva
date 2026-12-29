/**
 * 群管理统一发起合并 / 回灌（`group_merge`，#154）。
 *
 * 方案（`notes/proposed/2026-12-24-group-chat-team-worktree.md` 第 28 行，用户 2026-12-24 拍板）：
 * 「合并由群聊管理统一做」——几个团队都改动了同一批文件时，各团队自己合容易撞，由群管理统一发起：
 * 决定先合哪个团队、合并后通知还没合的团队回灌 `dev` 再重解冲突。**合入 `dev` 仍走既有的 W4 合并卡由用户拍板**
 * （确认门不因合并归群聊管理而取消）。
 *
 * ## 两个动作，都只针对**一个**团队（逐团队发起；不自动批量合、不做队列 / 排序算法）
 *
 *  · `request`  —— 为某个团队**出合并确认**：复用成员交差那套 W4 合并判断卡（`worktreeMergeGate` 门控 →
 *    `readMemberDiff` 预取改动 → `reportBlockOf` 编码回传块 → `enqueueNotice` 带 `reportBlock` 交回本会话），
 *    由群管理读过改动后用 `report_merge_verdict` 提交判断，用户在卡片上拍板「合并 / 先不合」。
 *    **本动作不跑 `git merge`**：拍板走既有的 `resolveReport → wakeForMerge`（主智能体在它那一轮里执行合并）。
 *  · `backfill` —— 把 `dev` 的新提交合进这个团队的团队分支：**直接复用** `worktree:backfill` 的
 *    `backfillWorktree`（不自动 abort / reset、脏工作副本不硬合、只认 `team/` 分支），成功后清掉「落后」提示
 *    （`forgetBackfillNotices`）；冲突时把涉及路径原样报出来，现场保留。
 *
 * ## 为什么单独一个文件
 *
 * `chat-members.ts`（2000+ 行）与 `team-worktree.ts`（650 行）都过或接近文件大小门；本模块只把两个既有实现
 * 接到群管理这一个入口上，不改它们的判定。依赖方向单向：本文件 → chat-members / team-worktree / worktree/*，
 * 它们都不反向 import 本文件。
 */
import { enqueueNotice } from './background-tasks'
import { getSession } from './chat-store'
import { isEn } from '../locale'
import { formatDiffForModel, readMemberDiff } from './member-diff'
import { MEMBER_NOTICE_TAG, buildReportBlock } from './members'
import { reportBlockOf } from './chat-members'
import { teamsOf } from './team-worktree'
import { worktreeMergeGate } from './worktree/pending'
import { backfillWorktree, forgetBackfillNotices } from './worktree/backfill'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import type { ToolSpec } from '../providers/types'

/** 工具名（`chat-turns.ts` 按 `session.group === true` 加进工具表，`tools.ts` 的 `toolHandlers` 处理）。 */
export const GROUP_MERGE_TOOL = 'group_merge'

/** 两个动作：发起合并确认 / 回灌（把 dev 合进团队分支）。 */
export const GROUP_MERGE_ACTIONS = ['request', 'backfill'] as const
export type GroupMergeAction = (typeof GROUP_MERGE_ACTIONS)[number]

export interface GroupMergeResult {
  /** 动作是否办成（false = 被拒或失败：`note` 写原因，`group_merge` 工具据此回 `isError`）。 */
  ok: boolean
  action: GroupMergeAction
  /** 目标团队名（原样回显，空串 = 没给）。 */
  team: string
  /** 给模型 / 上层逻辑的一句话说明（不进用户界面文案表）。 */
  note: string
  /** `backfill` 冲突时涉及的路径（`worktree/backfill.ts` 原样透传）。 */
  blockedPaths?: string[]
  /** `request` 出的那条合并确认的编号（回传块 id，模型据此调 `report_merge_verdict`）。 */
  reportId?: string
}

/** 群管理（主智能体）的 `group_merge` 工具规格。只在团队群会话提供（见 `chat-turns.ts`）。 */
export function buildGroupMergeTool(): ToolSpec {
  return {
    name: GROUP_MERGE_TOOL,
    description:
      '团队群里，由群管理**统一发起合并 / 回灌**（逐团队一次，只对一个团队）：' +
      '`request` 为某个团队**出合并确认**——系统会预取这个团队工作副本的改动并交回给你判断，你读过改动后用 `report_merge_verdict` 提交判断，用户在合并卡上拍板「合并 / 先不合」，**合入 dev 永远由用户拍板，你不自己跑 git merge**；' +
      '`backfill` 把 `dev` 的新提交**回灌**进这个团队的团队分支（合并后通知还没合的团队先回灌再解冲突用），冲突时把涉及路径报出来、合并停在半途不自动撤销，由团队自己解。' +
      '`team` 填群里的团队名（会话内成员不算团队，会被拒）。不要自动对所有团队批量发起：一次只对一个团队，先合谁由你按改动交叠情况决定。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [...GROUP_MERGE_ACTIONS],
          description: '`request` 发起合并确认（出合并卡，等用户拍板）；`backfill` 把 dev 回灌进这个团队的团队分支。'
        },
        team: { type: 'string', description: '目标团队名（写群里的团队名，如「前端」）。一次只填一个团队。' }
      },
      required: ['action', 'team']
    }
  }
}

/** 群管理发起的合并确认的通知标题（给模型看的通知行 / 卡片标题来源）。 */
function requestHeadline(team: string): string {
  return isEn() ? `Changes from team "${team}" are ready to merge` : `团队「${team}」的改动待合并`
}

/**
 * 群管理统一发起合并 / 回灌的落点（`group_merge` 的可测入口）。
 *
 * 判定与执行全部复用既有实现：`request` → `worktreeMergeGate` + `readMemberDiff` + `reportBlockOf` + `enqueueNotice`；
 * `backfill` → `backfillWorktree` + `forgetBackfillNotices`。这里只做「是不是群 / 是不是群里的团队 / 有没有工作副本」
 * 的入口校验与结果排版。
 */
export async function planGroupMerge(input: {
  sessionId: string
  action: string
  team: string
}): Promise<GroupMergeResult> {
  const en = isEn()
  const rawAction = (input.action ?? '').trim()
  const teamName = (input.team ?? '').trim()
  const action = (GROUP_MERGE_ACTIONS as readonly string[]).includes(rawAction)
    ? (rawAction as GroupMergeAction)
    : 'request'
  const fail = (note: string, extra: Partial<GroupMergeResult> = {}): GroupMergeResult => ({
    ok: false,
    action,
    team: teamName,
    note,
    ...extra
  })
  if (!(GROUP_MERGE_ACTIONS as readonly string[]).includes(rawAction))
    return fail(en ? `action must be one of ${GROUP_MERGE_ACTIONS.join(' / ')}.` : `action 只能是 ${GROUP_MERGE_ACTIONS.join(' / ')} 之一。`)
  const main = getSession(input.sessionId)
  if (!main) return fail(en ? 'Conversation not found.' : '会话不存在。')
  if (main.group !== true)
    return fail(en ? 'Not a team group.' : '这条会话不是团队群：合并 / 回灌由群管理统一发起。')
  if (!teamName) return fail(en ? 'team is required: name one team.' : '缺少 team：一次只对一个团队发起，填群里的团队名。')
  const teams = teamsOf(main)
  const team = teams.find((t) => t.name === teamName)
  if (!team) {
    const inner = (main.members ?? []).find((m) => m.name === teamName && !m.removed && m.team !== true)
    return fail(
      inner
        ? en
          ? `"${teamName}" is a member of this conversation, not a team of the group: only teams have their own workspace.`
          : `「${teamName}」是会话内成员，不是群里的团队：只有团队才有自己的工作副本。`
        : en
          ? `No team called "${teamName}" in this group: the teams are ${teams.map((t) => `"${t.name}"`).join(', ') || '(none)'}.`
          : `群里没有叫「${teamName}」的团队：现有团队是 ${teams.map((t) => `「${t.name}」`).join('、') || '（无）'}。要加团队请让用户点「加入团队」。`
    )
  }
  const folder = getSession(team.sessionId)?.focusRoot ?? null
  if (!folder)
    return fail(
      en
        ? `Team "${teamName}" has no workspace: cannot merge or backfill it.`
        : `团队「${teamName}」没有工作副本：无从合并或回灌。`
    )

  if (action === 'backfill') {
    const r = await backfillWorktree(folder)
    if (!r.ok) {
      const paths = r.blockedPaths?.length ? `（涉及：${r.blockedPaths.join('、')}）` : ''
      return fail(`${r.message}${paths}`, { ...(r.blockedPaths?.length ? { blockedPaths: r.blockedPaths } : {}) })
    }
    // 回灌成功：清掉「团队分支落后 dev」的提示记录（见 worktree/backfill.ts 的 forgetBackfillNotices）。
    forgetBackfillNotices()
    return { ok: true, action, team: teamName, note: r.message }
  }

  // ── request：出合并确认（W4 合并判断卡），本函数不跑 git merge ──
  const gate = await worktreeMergeGate(main.focusRoot, folder).catch(() => ({ show: false as const }))
  if (!gate.show)
    return fail(
      en
        ? `Team "${teamName}" has nothing to merge (its workspace is clean, or it has no merge target).`
        : `团队「${teamName}」现在没有待合并的改动（工作副本干净，或没设合回目标），不用发合并确认。`
    )
  const diff = await readMemberDiff(folder, gate.against).catch(() => null)
  const report = reportBlockOf(
    {
      name: team.name,
      headline: requestHeadline(team.name),
      conclusion: en
        ? `Team "${team.name}" has changes waiting to be merged back.`
        : `团队「${team.name}」的改动待合并回 dev。`,
      needsVerdict: true
    },
    diff ?? null
  )
  const block = buildReportBlock(report)
  const ask = en
    ? `(This merge request's id is ${report.id}. The diff above was fetched by the system. Read it and decide whether it can be merged, then submit with report_merge_verdict (report = ${report.id}); the user will decide on the card.)`
    : `（这条合并确认的编号是 ${report.id}。以上改动是系统预取的。请你据此判断「能不能合」：读改动本身，不要只看改了几个文件；` +
      `说完用 report_merge_verdict 提交结论，report 填 ${report.id}，用户会在合并卡上拍板「合并 / 先不合」。）`
  const model =
    resolveModelRefOrNull(main.model) ??
    resolveDefaultModel() ?? { adapter: 'openai' as const, providerId: '', baseURL: '', model: '' }
  enqueueNotice(main.id, {
    toolUseId: `group-merge-${report.id}`,
    headline: requestHeadline(team.name),
    body: [
      MEMBER_NOTICE_TAG,
      `群管理为团队「${team.name}」发起了合并确认（逐团队发起，等用户拍板）。`,
      ...(diff ? [formatDiffForModel(diff), '', ask] : ['没能取到工作区改动。' + ask]),
      '</成员通知>'
    ].join('\n'),
    wake: true,
    model,
    reportBlock: block
  })
  return {
    ok: true,
    action,
    team: teamName,
    reportId: report.id,
    note: en
      ? `Merge request for team "${teamName}" is ready (id ${report.id}). Read the diff and submit your verdict with report_merge_verdict; the user decides on the card.`
      : `已为团队「${teamName}」出合并确认（编号 ${report.id}）：读过改动后用 report_merge_verdict 提交判断，用户在合并卡上拍板。`
  }
}
