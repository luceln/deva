import { parseUnifiedDiff, runGitRaw } from './git'
import { listRoots } from './fs-guard'
import type { BoardCommitFile, BoardCommitRef } from '../../shared/board-protocol'

/**
 * 提交解析（主进程）：把 sha 前缀变成 `BoardCommitRef`、把一次提交的文件改动解析成 diff 行。
 *
 * ## 为什么单独一个文件
 *
 * `board.ts` 是**数据层**（读写 board.json），不该碰 git；这两个函数是**只读的 git 查询**，
 * 与看板数据无关（结果也不落盘——见下）。混进 `board.ts` 会让那个文件同时依赖 fs 与 git，
 * 而它现在的依赖只有「一个 JSON 文件」，简单得可以一眼看完。
 *
 * ## 为什么不传仓库路径
 *
 * 渲染层不知道当前工作区根在哪，也不该知道——主进程持有工作区状态（`fs-guard` 的受信根）。
 * 让界面传路径只会逼着它去拼一个它不拥有的值，还得防它拼出根外路径。
 *
 * ## 为什么 diff 不落盘
 *
 * `BoardCommitRef` 只存 sha 与摘要（协议明文：看板不是 code review 工具）。
 * diff 会随代码变化而过期，而 sha 不会——每次进详情页现算，永远与仓库一致。
 * 代价是打开详情页要跑一次 git（本地操作，几十毫秒）。
 */

/** 从受信根里挑一个能认出这个 sha 的仓库。 */
async function repoRootFor(sha: string): Promise<string | null> {
  for (const root of listRoots()) {
    const r = await runGitRaw(root, ['cat-file', '-e', `${sha}^{commit}`], 5000)
    if (r.code === 0) return root
  }
  return null
}

/**
 * 解析一个 sha 前缀 → 提交摘要。解析不到返回 `null`。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - 前缀太短（1 位）git 会报 ambiguous → `null`，不猜。
 *  - 不是 git 仓库 / 没有 git → `null`。
 *  - 前缀不在任何已打开的项目里 → `null`（不扫全盘）。
 *  - 时间取 `%ct`（提交时间，epoch 秒）→ 乘 1000 转毫秒，与协议里其它时间字段同单位。
 */
export async function resolveCommitRef(shaPrefix: string): Promise<BoardCommitRef | null> {
  const prefix = typeof shaPrefix === 'string' ? shaPrefix.trim() : ''
  if (!prefix) return null
  // 只允许十六进制：防止把 `--upload-pack=...` 这类参数注入进 git 命令。
  if (!/^[0-9a-fA-F]{4,40}$/.test(prefix)) return null
  const root = await repoRootFor(prefix)
  if (!root) return null
  // `%H` 完整 sha、`%s` 首行信息、`%an` 作者、`%ct` 提交时间（epoch 秒）。
  const r = await runGitRaw(root, ['show', '-s', '--format=%H%x1f%s%x1f%an%x1f%ct', prefix], 10_000)
  if (r.code !== 0) return null
  const [full, message, author, ct] = r.stdout.trim().split('\x1f')
  if (!full) return null
  const at = Number(ct)
  return {
    sha: full,
    message: message ?? '',
    ...(author ? { author } : {}),
    ...(Number.isFinite(at) ? { at: at * 1000 } : {})
  }
}

/**
 * 校验用：解析 sha 并**区分「没法校验」与「校验失败」**。
 *
 * 为什么不直接用 `resolveCommitRef`：那个返回 `null == 解析不到`，把三种情况压成一种——
 * 没挂载工作区（无从校验）、格式不是十六进制、真的没有这个提交。对「挂提交到卡上」这个动作，
 * 这三种必须分开处理（见 `runBoardLinkCommit`）：前一种是**环境不具备**，放行并说明未校验；
 * 后一种是**数据是错的**，必须拒绝，否则界面上会留一条点进去 diff 为空的死链。
 *
 * 判据顺序有意为之：**先查有没有受信根**，没有就直接返回 `no-workspace`。
 * 反过来的话，一个没挂工作区的会话会被报成「找不到这个提交」，把人引去怀疑 sha。
 */
export type CommitResolve =
  | { kind: 'ok'; ref: BoardCommitRef }
  /** 没有受信根（没打开过项目）：无从校验，不是「这个 sha 错了」。 */
  | { kind: 'no-workspace' }
  /** sha 格式不合法（不是 4-40 位十六进制）。 */
  | { kind: 'bad-format' }
  /** 有工作区、格式也对，但仓库里找不到这个提交。 */
  | { kind: 'not-found' }

export async function resolveCommitChecked(shaInput: string): Promise<CommitResolve> {
  const prefix = typeof shaInput === 'string' ? shaInput.trim() : ''
  if (listRoots().length === 0) return { kind: 'no-workspace' }
  if (!prefix || !/^[0-9a-fA-F]{4,40}$/.test(prefix)) return { kind: 'bad-format' }
  const ref = await resolveCommitRef(prefix)
  return ref ? { kind: 'ok', ref } : { kind: 'not-found' }
}

/**
 * 取一次提交的文件改动（进提交详情页用）。
 *
 * 两步：
 * 1. `git show <sha> --numstat` 拿每个文件的增删数；
 * 2. 对每个文件 `git show <sha> -- <path>` 拿统一 diff，交给 `parseUnifiedDiff`。
 *
 * 第二步逐文件跑是有意的：一次 `git show` 拿全部 diff 还要自己按 `diff --git` 切分，
 * 而切分规则（含重命名、二进制、路径带空格）比逐文件跑更容易错。文件数通常个位数。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - sha 不存在 / 不在仓库里 → 空数组（界面显示「没有改动」比报错好）。
 *  - 二进制文件：`--numstat` 给的是 `-`，解析成 0；diff 里是 `Binary files` 一行，
 *    `parseUnifiedDiff` 会把它当 hunk 保留（不会算出假行号）。
 *  - 文件数上限：超过 200 个时只解析前 200 个（再多的详情页也没人看，而每文件一次 git
 *    会让打开详情页等好几秒）。
 *  - **路径一律转成仓库相对**：`--numstat` 给的就是相对路径，原样用；不做 `resolve`。
 */
export async function readCommitFiles(sha: string): Promise<BoardCommitFile[]> {
  const target = typeof sha === 'string' ? sha.trim() : ''
  if (!target || !/^[0-9a-fA-F]{4,40}$/.test(target)) return []
  const root = await repoRootFor(target)
  if (!root) return []

  const numstat = await runGitRaw(root, ['show', '--numstat', '--format=', target], 20_000)
  if (numstat.code !== 0) return []

  const entries: Array<{ path: string; additions: number; deletions: number }> = []
  for (const line of numstat.stdout.split('\n')) {
    if (!line.trim()) continue
    // 格式：<增>\t<删>\t<路径>；二进制给 `-\t-\t<路径>`。
    const [a, d, ...rest] = line.split('\t')
    const path = rest.join('\t').trim()
    if (!path) continue
    entries.push({
      path,
      additions: a === '-' ? 0 : Number(a) || 0,
      deletions: d === '-' ? 0 : Number(d) || 0
    })
    if (entries.length >= 200) break
  }
  if (!entries.length) return []

  return Promise.all(
    entries.map(async (e) => {
      const diff = await runGitRaw(root, ['show', '--format=', target, '--', e.path], 20_000)
      const lines = diff.code === 0 && diff.stdout.trim() ? parseUnifiedDiff(diff.stdout) : []
      return { path: e.path, additions: e.additions, deletions: e.deletions, ...(lines.length ? { lines } : {}) }
    })
  )
}
