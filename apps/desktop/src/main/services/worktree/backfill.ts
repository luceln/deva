/**
 * 回灌（backfill）：把 `dev` 的新提交合进**团队分支**（`team/<slug>`），#154 群聊并行开发。
 *
 * 方案「分支模型」（`notes/proposed/2026-12-24-group-chat-team-worktree.md`）：
 * 团队分支从 `dev` 的 HEAD 切出后一路往下做，`dev` 会继续往前走；回灌方向**只能是 `dev` → 团队分支**，
 * 绝不把未完成的团队分支反向合入 `dev`（合入 `dev` 走既有 W4 合并卡）。
 *
 * ## 三条硬约束（改之前先看）
 *
 * 1. **不自动 abort / reset**：冲突时工作副本留在「合并进行中」，涉及路径原样报出来，由团队会话自己解。
 *    自动 abort 会把冲突现场抹掉，团队下一次看到的只是「莫名干净了」。
 * 2. **脏工作副本不硬合**：有未提交改动时直接拒（`dirty`），不让 git 把改动卷进合并里。
 * 3. **只在团队分支上做**：`branch` 不以 `team/` 开头的记录不是团队工作副本，一律不碰（`not-team`）。
 *    否则用户自己建的普通工作区也会被按「回灌」卷进 dev 的合并。
 */
import { publishWorktreeChanged } from '../chat-bus'
import { publishAppNotice } from '../chat-bus'
import { isEn } from '../../locale'
import { runGitRaw } from '../git'
import { withGitLock } from './lock'
import { getRecord, listRecords } from './store'
import { parseBlockedPaths, parseConflictPaths } from './merge'
import type { WorktreeBackfillReason, WorktreeBackfillResult } from '../../../shared/worktree-protocol'

/** 团队分支前缀（`team/<slug>`）。只认它，别的记录不参与回灌。 */
const TEAM_BRANCH_PREFIX = 'team/'

/** 失败分类与结果形状的唯一来源在 `shared/worktree-protocol.ts`（渲染层要消费它，协议不放主进程）。 */
export type BackfillReason = WorktreeBackfillReason
export type BackfillResult = WorktreeBackfillResult

/** `dev` 上有多少提交还没进这条团队分支（`git rev-list --count <branch>..dev`）。 */
export async function countBehindDev(worktreePath: string, branch: string): Promise<number | null> {
  const r = await runGitRaw(worktreePath, ['rev-list', '--count', `${branch}..dev`])
  if (r.code !== 0) return null
  const n = Number(r.stdout.trim())
  return Number.isFinite(n) ? n : null
}

/**
 * 回灌一个团队工作副本（`worktree:backfill`）：把 `dev` 合进它的团队分支。
 *
 * 不抛错；每一条失败都有分类（`reason`）与给人看的话（`message`，按界面语言）。
 */
export async function backfillWorktree(path: string): Promise<BackfillResult> {
  const en = isEn()
  const rec = getRecord(path)
  if (!rec) {
    return {
      ok: false,
      reason: 'not-a-worktree',
      path,
      message: en ? 'This directory is not a registered workspace.' : '这个目录不是已登记的工作区。'
    }
  }
  if (!rec.branch.startsWith(TEAM_BRANCH_PREFIX)) {
    return {
      ok: false,
      reason: 'not-team',
      path,
      branch: rec.branch,
      message: en
        ? `Not a team branch (${rec.branch}): only team branches take backfill.`
        : `这不是团队分支（${rec.branch}）：只有团队分支需要回灌。`
    }
  }
  const devOk = await runGitRaw(rec.repoRoot, ['rev-parse', '--verify', '--quiet', 'refs/heads/dev'])
  if (devOk.code !== 0) {
    return {
      ok: false,
      reason: 'no-dev',
      path,
      branch: rec.branch,
      message: en
        ? 'The project has no `dev` branch: nothing to backfill from.'
        : '仓库里没有 dev 分支：没有可回灌的内容。'
    }
  }
  const behind = await countBehindDev(rec.path, rec.branch)
  if (behind === null) {
    return {
      ok: false,
      reason: 'not-a-worktree',
      path,
      branch: rec.branch,
      message: en
        ? 'Cannot read the workspace state (the directory may be missing or broken).'
        : '读不出这个工作副本的状态（目录可能已被删除或损坏）。'
    }
  }
  if (behind === 0) {
    return {
      ok: true,
      reason: 'up-to-date',
      path,
      branch: rec.branch,
      behindDev: 0,
      message: en ? 'The team branch already contains `dev`: nothing to backfill.' : '团队分支已经包含 dev：不需要回灌。'
    }
  }
  // 脏工作副本不硬合：git 会把未提交改动卷进合并，出事后分不清谁改的
  const st = await runGitRaw(rec.path, ['status', '--porcelain'])
  if (st.code === 0 && st.stdout.split('\n').some((l) => l.trim() !== '')) {
    return {
      ok: false,
      reason: 'dirty',
      path,
      branch: rec.branch,
      behindDev: behind,
      message: en
        ? 'The workspace has uncommitted changes: commit or clean them before backfilling.'
        : '这个工作副本有未提交的改动：先提交或清理，再回灌。'
    }
  }

  const run = async (): Promise<BackfillResult> => {
    const r = await runGitRaw(rec.path, ['merge', '--no-ff', '--no-edit', 'dev'])
    const out = `${r.stdout}\n${r.stderr}`.trim()
    if (r.code !== 0) {
      // 两条来源都要：`parseBlockedPaths` 认「未跟踪文件会被覆盖」的拦路，`parseConflictPaths` 认内容 / 改删冲突；
      // 只认前者的话，内容冲突会被报成「0 个文件上冲突」，模型与用户都不知道该去解哪个文件。
      const blocked = [...new Set([...parseBlockedPaths(out), ...parseConflictPaths(out)])]
      const conflict = /CONFLICT/i.test(out) || blocked.length > 0
      return {
        ok: false,
        reason: conflict ? 'conflict' : 'merge-failed',
        path,
        branch: rec.branch,
        behindDev: behind,
        message: conflict
          ? en
            ? `Backfill conflicts with \`dev\` on ${blocked.length} path(s). Resolve them in the workspace (the merge is left in progress).`
            : `回灌与 dev 在 ${blocked.length} 个文件上冲突：请在工作副本里解冲突（合并停在半途，没有自动撤销）。`
          : en
            ? 'Backfill failed (see git output).'
            : '回灌失败（见 git 原文）。',
        ...(blocked.length ? { blockedPaths: blocked } : {}),
        gitOutput: out
      }
    }
    return {
      ok: true,
      path,
      branch: rec.branch,
      behindDev: behind,
      message: en ? `Backfilled ${behind} commit(s) from \`dev\`.` : `已从 dev 回灌 ${behind} 个提交。`,
      gitOutput: out
    }
  }

  // 持锁：与删除 / 合并同一套（写 `.git/` 共享区与这个检出）
  const res = await withGitLock([rec.repoRoot, rec.path], `backfill ${rec.branch}`, run)
  if (res.ok) publishWorktreeChanged()
  return res
}

/** 一条「该回灌了」的提示（周期检查用）。 */
export interface BackfillDue {
  path: string
  branch: string
  behind: number
}

/**
 * 扫全部登记的工作区，找出落后 `dev` 的团队分支（**只读**，不合并）。
 *
 * 给周期检查与界面提示用：落后了不等于现在要合（团队可能正忙），提醒用户 / 群管理去回灌。
 */
export async function teamsBehindDev(): Promise<BackfillDue[]> {
  const out: BackfillDue[] = []
  for (const rec of listRecords()) {
    if (!rec.branch.startsWith(TEAM_BRANCH_PREFIX)) continue
    const n = await countBehindDev(rec.path, rec.branch)
    if (n && n > 0) out.push({ path: rec.path, branch: rec.branch, behind: n })
  }
  return out
}

/**
 * 周期检查的节流间隔：调度器 30s 一个 tick（`scheduler.ts`），这里只每 30 分钟真查一次。
 * 不新起定时器——挂在既有周期任务机制上，理由见 `scheduler.ts` 的 `tick`。
 */
const CHECK_EVERY_MS = 30 * 60_000
let lastCheckAt = 0
/** 已提示过的（路径 → 落后数）：同一个落后数不重复提示，落后变多了再提一次。 */
const notified = new Map<string, number>()

/**
 * 周期检查（`scheduler.ts` 的 tick 调用）：团队分支落后 `dev` 就提示一条。
 *
 * 提示走 `publishAppNotice`（应用内通知，同时同步到远程通道）；**同一个落后数只提一次**，
 * 免得 30 分钟一条把人吵死。用户选择回灌（`worktree:backfill`）或团队分支不再落后时不提示。
 */
export async function backfillWatchTick(now = Date.now()): Promise<void> {
  if (now - lastCheckAt < CHECK_EVERY_MS) return
  lastCheckAt = now
  try {
    const due = await teamsBehindDev()
    for (const d of due) {
      if (notified.get(d.path) === d.behind) continue
      notified.set(d.path, d.behind)
      publishAppNotice({
        title: isEn() ? 'Team branch lags behind `dev`' : '团队分支落后 dev',
        body: isEn()
          ? `${d.branch} is ${d.behind} commit(s) behind \`dev\`; backfill it from its branch before merging.`
          : `${d.branch} 落后 dev ${d.behind} 个提交，合并前记得回灌一次（把 dev 合进团队分支）。`
      })
    }
  } catch {
    /* 周期检查失败不该影响调度器 tick；下一轮再查 */
  }
}

/** 清掉「已提示」记录（测试与回灌成功后调用）。 */
export function forgetBackfillNotices(): void {
  notified.clear()
  lastCheckAt = 0
}
