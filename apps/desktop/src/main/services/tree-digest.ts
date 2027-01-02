import { createHash } from 'node:crypto'
import { runGitRawSync } from './git'

/**
 * 看板 · 源码指纹（#235）：给「这条验收证据是在哪个源码状态下跑出来的」一个可比较的短标识。
 *
 * 用途：`board_verify` 记证据时把它写进 `BoardVerification.fingerprint`；之后
 * `criterionEvidenceState` 拿当前指纹来比，对不上就判 `stale-source`（源码变了没重跑）。
 *
 * ## 算什么
 *
 * 四样拼起来哈希：`HEAD` sha + `git status --porcelain`（已跟踪改动的状态行）+ `git diff HEAD`
 * （已跟踪改动的完整差异）+ 未跟踪文件的路径列表。
 *  - 只算 `HEAD` 不够：改了工作区没提交时 HEAD 不变，但源码已经变了；
 *  - 只算已跟踪改动也不够：新加的文件（还没 `git add`）同样会改变行为，所以把未跟踪路径也算进去
 *    （只看路径列表、不读内容——未跟踪文件可能很多很大，读内容会把这里变成一次全盘扫描）。
 *
 * ## 边界
 *
 * 不是 git 仓库 / git 不可用 / 任一命令失败 → 返回 `null`（调用方据此不写 `fingerprint`，
 * 不把「算不出指纹」当成「源码变了」）。这是纯读操作，不写盘、不改仓库状态。
 *
 * ## 超时（成本）
 *
 * 它在 `board_verify` 写证据与结项 / 缺口判定（同步链）上被调用，不能让 git 把主进程卡住：
 * 每步各自封顶（HEAD 1.5s、status 1.5s、diff 2s，最坏 5s），超时按失败处理回 `null`。
 */
const DIGEST_HEAD_TIMEOUT_MS = 1500
const DIGEST_STATUS_TIMEOUT_MS = 1500
const DIGEST_DIFF_TIMEOUT_MS = 2000

export function treeDigest(root: string): string | null {
  if (!root) return null
  const head = runGitRawSync(root, ['rev-parse', 'HEAD'], DIGEST_HEAD_TIMEOUT_MS)
  if (head.code !== 0) return null
  const status = runGitRawSync(root, ['status', '--porcelain'], DIGEST_STATUS_TIMEOUT_MS)
  if (status.code !== 0) return null
  const diff = runGitRawSync(root, ['diff', 'HEAD'], DIGEST_DIFF_TIMEOUT_MS)
  if (diff.code !== 0) return null
  const untracked = status.stdout
    .split('\n')
    .filter((line) => line.startsWith('?? '))
    .map((line) => line.slice(3).trim())
    .filter((p) => p.length > 0)
    .sort()
  const h = createHash('sha1')
  h.update(head.stdout.trim())
  h.update('\n')
  h.update(status.stdout)
  h.update('\n')
  h.update(diff.stdout)
  h.update('\n')
  h.update(untracked.join('\n'))
  return h.digest('hex')
}
