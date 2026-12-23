/**
 * 提交放行（`commitApproved` 的 `commit` 桶）按仓库落盘（#135）。
 *
 * 为什么另落一份：`quality-guard.ts` 的 `states` 是进程内 Map，重启 / 新会话就丢，用户每开一个会话
 * 都要重新确认一次提交（「assisted 会话内一次」只活在一个进程里）。提交放行是**仓库级**的用户决定：
 * 同一仓库确认过一次 `git commit` / `board_link_commit`，重启后、新会话里仍然算数
 * （`<DEVA_HOME>/data/commit-approval.json`）。`git push` 不放进来：不可逆动作重启 / 新会话要再问。
 *
 * **按仓库记，不按 worktree 记**：入参叫 `repoRoot`，调用方传 `ctx.memoryScopeRoot`
 * （`worktree/scope.ts` 的口径：worktree 会话下它是主仓库根，其余情况等于工作区）。所以主仓库批准过，
 * 在该仓库任一 worktree 里都算数，反之亦然。名字里不出现 `workspaceRoot`：那个词在本仓专指工作目录
 * （worktree 路径），`worktree/scope.ts` 明令两者不得混用。
 *
 * 怎么判：
 * - 键是仓库比较键（`worktree/paths.ts` 的 `compareKeyOfPath`，大小写 / 斜杠 / 盘符 / 尾点归一），
 *   同一个仓库的两种写法不会各记一份；没挂载仓库（空串 / 纯空白 / null）→ 不落盘也不查盘，只记会话级；
 * - 读失败 / 文件缺失 / JSON 坏 / `version` 不是 1 / 结构不对 / 记录不是带数字 `approvedAt` 的对象
 *   一律**回落未放行**（宁可多问一次，不能因为读不出来就放行）；
 * - 写用 `writeFileAtomic()`（配置类写盘唯一实现），读-改-写合并；整个「读 → 合并 → 写」是同步完成的，
 *   单进程内两次批准不会互相覆盖（跨进程同时批准才会丢一边，后果只是下次再问一次）；
 *   写失败静默——只影响跨重启记忆，不拦本次放行（调用方已放行）；
 * - 只存「哪个仓库、什么时候放的」，不存会话 / 任务：放行是仓库级，跨会话共用。
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-write'
import { getDevaHome } from './config'
import { compareKeyOfPath } from './worktree/paths'

/** 放行记录文件。判据据此造坏文件验证「读失败回落未放行」。 */
export function commitApprovalFile(): string {
  return join(getDevaHome(), 'data', 'commit-approval.json')
}

interface CommitApprovalRecord {
  /** 放行时间（毫秒）。只作留痕与调试，不参与判定。 */
  approvedAt: number
}

interface CommitApprovalFile {
  version: number
  /** 键 = 仓库比较键（`compareKeyOfPath` 的输出）。 */
  repos: Record<string, CommitApprovalRecord>
}

/** 文件格式版本：只认 1（写了就校验，不认别的版本，避免把别处的结构当成本文件）。 */
const FILE_VERSION = 1

/** 仓库比较键；空串 / 纯空白 / 异常一律返回空串（= 不落盘、不查盘）。 */
function repoApprovalKeyOf(repoRoot: string | null | undefined): string {
  const raw = typeof repoRoot === 'string' ? repoRoot.trim() : ''
  if (!raw) return ''
  try {
    return compareKeyOfPath(raw)
  } catch {
    return ''
  }
}

function readApprovalFile(): CommitApprovalFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(commitApprovalFile(), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const { version, repos } = parsed as { version?: unknown; repos?: unknown }
    if (version !== FILE_VERSION) return null
    if (!repos || typeof repos !== 'object' || Array.isArray(repos)) return null
    return { version: FILE_VERSION, repos: repos as Record<string, CommitApprovalRecord> }
  } catch {
    /* 文件不存在 / 读不动 / 不是 JSON：一律当作「没放过」（回落未放行） */
    return null
  }
}

/** 一条记录得是对象且 `approvedAt` 是数字（`null` / 字符串 / 数组都不算放行）。 */
function isRecord(v: unknown): v is CommitApprovalRecord {
  return !!v && typeof v === 'object' && !Array.isArray(v) && typeof (v as { approvedAt?: unknown }).approvedAt === 'number'
}

/** 这个仓库是否已放过提交（读失败回落 false）。 */
export function isRepoCommitApproved(repoRoot: string | null | undefined): boolean {
  const key = repoApprovalKeyOf(repoRoot)
  if (!key) return false
  const file = readApprovalFile()
  if (!file) return false
  return Object.prototype.hasOwnProperty.call(file.repos, key) && isRecord(file.repos[key])
}

/** 记下这个仓库已放行提交（合并写回；写失败静默——只影响跨重启记忆，本次会话仍放行）。 */
export function rememberRepoCommitApproval(repoRoot: string | null | undefined): void {
  const key = repoApprovalKeyOf(repoRoot)
  if (!key) return
  try {
    const file = readApprovalFile() ?? { version: FILE_VERSION, repos: {} }
    file.repos[key] = { approvedAt: Date.now() }
    const target = commitApprovalFile()
    mkdirSync(dirname(target), { recursive: true })
    writeFileAtomic(target, JSON.stringify(file, null, 2))
  } catch {
    /* 写失败不拦本次放行：只是重启后还要再问一次 */
  }
}
