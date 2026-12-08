import { runGitRaw } from '../git'
import { getRecord, type WorktreeRecord } from './store'

/**
 * 「成员交差要不要出**合并判断卡**」的唯一判据。
 *
 * ## 只用于一个场景
 *
 * 成员在**独立 worktree** 里干活、那批改动要**合回主工作区的 dev（`targetBranch`）**，且用户正处在
 * **主工作区**会话里。其余情况——单工作区直接改、只读 / 无改动的交差、没有可合并提交——都**不该弹卡**。
 *
 * ## 为什么不能只看「要不要唤醒」
 *
 * 派任务时的 `wake`（三态：never / group / now）是通用的「完成后唤醒主智能体」（见 `member_send` 参数说明），
 * 与「能不能合」无关。早先 `needsVerdict = wake && !deferred` 把「唤醒」当成了「合并判断」，于是单工作区的只读
 * 交差也弹出合并 / 先不合按钮。现把「唤醒」与「合并卡」拆开：唤醒仍看 `wake` / `needsVerdict`（`chat-members.ts`
 * 的 `planConclusion` 不变；`now` 只是让唤醒不等同组，`needsVerdict` 仍等于 `wake && !deferred`），合并卡在
 * `deliverPlan` 里另按本函数判。
 *
 * ## 四条判据（任一不满足即不出卡；判不出来时也按「不出」——宁可少弹一张，也不误弹）
 *
 *  ① 根会话在**主工作区**：它的 `focusRoot` 不是已登记的 worktree（null / 未挂载也算主工作区）；
 *  ② 成员在 **worktree** 里：其 `focusRoot` 命中 worktree 记录且 `phase === 'active'`；
 *  ③ 该 worktree 有**合回目标**（`targetBranch`，通常是 dev）；没选目标就无从合起（合并面板同此前提）；
 *  ④ 确有**待合并的实际改动**：worktree 分支相对 targetBranch 有提交（`rev-list target..HEAD > 0`）
 *     或有未提交改动（`status --porcelain` 非空）。两者都没有 = 没东西可合，不该让用户拍板。
 */
export interface MergeGateResult {
  /** 是否该出「合并判断卡」。 */
  show: boolean
  /** show=true 时的 diff 对比基准（合回目标分支），供 `readMemberDiff` 取「合并会带来的差异」。 */
  against?: string
}

/** 两次 git 探测（rev-list / status）的超时：比改动预取更短，它只判「有没有东西」，不该久等。 */
const GIT_GATE_TIMEOUT = 8000

/**
 * @param mainFocusRoot 主会话（卡片落在这里的那个会话）的 `focusRoot`。
 * @param memberFolder 交差成员的 `focusRoot`（它干活的目录）。
 */
export async function worktreeMergeGate(
  mainFocusRoot: string | null | undefined,
  memberFolder: string | null | undefined,
  timeout = GIT_GATE_TIMEOUT
): Promise<MergeGateResult> {
  const no: MergeGateResult = { show: false }
  // ① 根会话在主工作区（focusRoot 不是 worktree）
  if (mainFocusRoot && getRecord(mainFocusRoot)) return no
  // ② 成员在 worktree 里
  const rec = memberFolder ? getRecord(memberFolder) : null
  if (!rec || rec.phase !== 'active') return no
  // ③ 有合回目标
  const target = rec.targetBranch
  if (!target) return no
  // ④ 有实际待合并改动：已提交（ahead）或未提交（dirty）
  const ahead = await runGitRaw(rec.path, ['rev-list', '--count', `${target}..HEAD`], timeout)
  const aheadN = ahead.code === 0 ? Number.parseInt(ahead.stdout.trim(), 10) : 0
  if (Number.isFinite(aheadN) && aheadN > 0) return { show: true, against: target }
  const st = await runGitRaw(rec.path, ['status', '--porcelain'], timeout)
  const dirty = st.code === 0 && st.stdout.split('\n').some((l) => l.trim() !== '')
  if (dirty) return { show: true, against: target }
  return no
}

/**
 * 用户点「合并」后交给主会话的那条通知的标题与正文（纯文本，无副作用，便于判据逐字校验）。
 *
 * 主进程**自己不跑 `git merge`**（不在 main 里操作工作区）：只把「合哪个分支、合回哪、在哪个目录执行、
 * 冲突怎么办」写清楚，交给主智能体在它那一轮里用 git 工具执行（见 `chat-members.ts` 的 `wakeForMerge`）。
 *
 * 合并方向：`${targetBranch}` 检出在主仓库（`repoRoot`），worktree 独占的是 `rec.branch`，所以**要在
 * `repoRoot` 里把 `rec.branch` 合进来**（`git merge <branch>`）——不能反过来在 worktree 里 merge 目标分支，
 * 那是把目标分支合进 worktree，方向相反。正文里把这条写死，免得 AI 在错误目录里合。
 *
 * @param memberName 成员名（回传块的 `member`）。
 * @param rec 该成员的 worktree 记录（`targetBranch` 必须非空——调用方已判）。
 */
export function buildMergeNotice(
  memberName: string,
  rec: WorktreeRecord & { targetBranch: string }
): { headline: string; body: string } {
  return {
    headline: `用户同意合并「${memberName}」的改动`,
    body: [
      `用户已同意把成员「${memberName}」在 worktree \`${rec.path}\`（分支 \`${rec.branch}\`）的改动合回 \`${rec.targetBranch}\`。请现在执行合并：`,
      `- 在 \`${rec.repoRoot}\`（\`${rec.targetBranch}\` 所在的主工作区）里合并该 worktree 分支：\`git merge ${rec.branch}\`（用 git 工具；不要 --force / -f，不要丢弃任何改动）。`,
      '- 有冲突或合不了，务必如实回报（哪些文件冲突、卡在哪一步），停下来让用户决定；不要强推，也不要自行猜着解决冲突。',
      '- 合并结果（成功 / 冲突 / 失败，实际执行了什么）简短回报给用户。'
    ].join('\n')
  }
}
