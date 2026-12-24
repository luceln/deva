import { randomUUID } from 'crypto'
import { parseUnifiedDiff, runGitRaw } from './git'
import { listRoots } from './fs-guard'
import type {
  BoardCard,
  BoardCommitComment,
  BoardCommitFile,
  BoardCommitRef,
  BoardWriteResult
} from '../../shared/board-protocol'
import { persist, touchClaim, writableCard, writeFailedText, type BoardClaimSource } from './board-store'

/**
 * 提交解析（主进程）：把 sha 前缀变成 `BoardCommitRef`、把一次提交的文件改动解析成 diff 行。
 *
 * ## 为什么单独一个文件
 *
 * 看板的数据层（`board-store.ts` / `board-card.ts` 等）读写 `board.json`，不该碰 git；
 * 上面两个函数是**只读的 git 查询**，与看板数据无关（结果也不落盘——见下）。
 * 混进去会让那些文件同时依赖 fs 与 git，而它们的依赖本该只有「一个 JSON 文件」。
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
 *
 * ## 下半部分为什么也在这里（`addCommit` / `removeCommit` / `addCommitComment`）
 *
 * 这三个是**写**入口（改卡上的 `commits` 并落盘），与上面两个只读的 git 查询在依赖上不对称：
 * 它们要用 `board-store` 的 `writableCard` / `persist` / `touchClaim`。放在同一个文件里，
 * 是因为它们都是「提交」这一个概念的读写面——提交挂在卡的 `commits` 字段上，拆到
 * `board-card.ts` 会让「卡 CRUD」同时持有 git 相关字段的全部写入，反而更乱。
 * 依赖方向仍是单向：**本文件 → `board-store`**，`board-store` 不 import 本文件。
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

// ── 提交 ────────────────────────────────────────────────────────────────────

/**
 * 关联一个提交。**同一 sha 重复调用必须幂等**（不产生重复条目）。
 *
 * 为什么幂等是硬要求、不是防御性编程：两条机制同时存在——AI 写完 commit 主动写一遍、
 * 扫 `git log` 反查卡号再补一遍。同一次提交被两边各报一次是**常态**，
 * 不去重的话每张卡都会有一倍重复的提交。
 *
 * 幂等的语义是**覆盖而非跳过**：同 sha 再来一次时，用新内容替换旧条目（保留已有评论）。
 * 为什么覆盖：AI 第二次报同一次提交时可能带来更准的 `package` / 增删数；
 * 跳过会让第一次的粗糙数据永远留着。
 *
 * 边界（如果我错了，怎么看得出来）：
 *  - `sha` 为空 → `invalid`。
 *  - 卡不存在 → `not-found`；已结项 → `invalid`。
 *  - 同 sha 连挂两次：`commits.length` 只 +1，且第二次的内容生效。
 *  - 已有评论不会被覆盖掉（评论挂在提交上，是用户/AI 的输入，不该被元数据刷新清掉）。
 */
export function addCommit(
  cardId: string,
  commit: BoardCommitRef,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const sha = typeof commit?.sha === 'string' ? commit.sha.trim() : ''
  if (!sha) return { ok: false, reason: 'invalid', message: '提交的 sha 不能为空' }

  const list = c.commits ?? []
  const prev = list.find((x) => x.sha === sha)
  const merged: BoardCommitRef = {
    ...commit,
    sha,
    message: typeof commit.message === 'string' ? commit.message : (prev?.message ?? ''),
    // 评论是人的输入，不被元数据刷新清掉。
    ...(prev?.comments?.length ? { comments: prev.comments } : {})
  }
  c.commits = [...list.filter((x) => x.sha !== sha), merged]
  c.updatedAt = Date.now()
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '挂提交')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 解除提交关联（手动补错了要能撤）。
 *
 * 边界：卡不存在 → `not-found`；sha 不在卡上 → `not-found`（不静默成功：
 * 「点了解除但没反应」比报错更让人困惑）；已结项 → `invalid`。
 */
export function removeCommit(cardId: string, sha: string): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const list = c.commits ?? []
  if (!list.some((x) => x.sha === sha)) {
    return { ok: false, reason: 'not-found', message: `这张卡上没有关联这个提交：${sha}` }
  }
  c.commits = list.filter((x) => x.sha !== sha)
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 给某次提交加一条评论（CR 式短评，不套卡评论那套三段校验）。
 *
 * ## `parentId`：二级回复（对齐卡评论 `addComment` 的三层规则）
 *
 * 1. `parentId` 必须指向**同一次提交下确实存在**的评论 → 否则 `invalid`（协议原话「否则会出现回复挂空」）。
 *    注意「同一提交」这个限定：卡上别的提交的评论 id 传进来也拒——回复挂到另一个提交的
 *    讨论串下，读的人永远找不到上下文。
 * 2. **最多两级**：指向一条二级评论时自动挂到它的一级父，**不报错**（同 `addComment` 规则 2）；
 *    二级回复不承载 `resolved`。
 * 3. 回复一条 `resolved` 的一级评论 → 把它 `resolved` 改回 `false`（同 `addComment` 规则 3）——
 *    「回复即重开」，否则回复落在一条已关闭的讨论串里，界面不展开就看不见。
 *
 * 边界：卡 / 提交不存在 → `not-found`；`body` 为空 → `invalid`（提交评论没有
 * 「占位」的用法，空评论只会让人以为界面坏了）；已结项 → `invalid`；在回收站 → `invalid`。
 */
export function addCommitComment(
  cardId: string,
  sha: string,
  body: string,
  author: string,
  parentId?: string
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const text = typeof body === 'string' ? body.trim() : ''
  if (!text) return { ok: false, reason: 'invalid', message: '提交评论不能为空' }
  const list = c.commits ?? []
  const target = list.find((x) => x.sha === sha)
  if (!target) return { ok: false, reason: 'not-found', message: `这张卡上没有关联这个提交：${sha}` }

  /*
   * 解析回复目标（规则 1 + 2）。只上挂一层：二级的父一定是一级（规则 2 保证了不变量），
   * 所以不需要循环。**搜索范围限定在 `target.comments` 里**，不是卡上的全部评论。
   */
  const rawParent = typeof parentId === 'string' ? parentId.trim() : ''
  let replyTo: string | undefined
  let parentComment: BoardCommitComment | undefined
  if (rawParent) {
    const siblings = target.comments ?? []
    const found = siblings.find((x) => x.id === rawParent)
    if (!found) {
      return {
        ok: false,
        reason: 'invalid',
        message: `回复的目标评论不存在（id: ${rawParent}）；它必须是这次提交下的评论`
      }
    }
    if (found.parentId) {
      /* 目标是二级 → 挂到它的一级父上（规则 2，不报错）。 */
      replyTo = found.parentId
      parentComment = siblings.find((x) => x.id === found.parentId)
      /*
       * 父找不到是数据损坏（目标有 parentId 但那条不存在，手改文件才会出现）。
       * 处理与 `addComment` 一致：不拒绝、不降级成一级，挂到 found 自身，并留痕。
       */
      if (!parentComment) {
        replyTo = found.id
        parentComment = found
        console.warn(
          `[board] 数据损坏：卡 ${c.id} 提交 ${sha} 的评论 ${found.id} 的 parentId 指向不存在的评论 ${found.parentId}；` +
            `本次回复已挂到该评论自身（不拒绝、不降级为一级）`
        )
      }
    } else {
      replyTo = found.id
      parentComment = found
    }
  }

  const now = Date.now()
  const comment: BoardCommitComment = {
    id: randomUUID(),
    author: author || '本机用户',
    body: text,
    createdAt: now,
    /* 二级回复不承载 `resolved`（协议「二级回复不承载 resolved」）。 */
    ...(replyTo ? { parentId: replyTo } : {})
  }
  target.comments = [...(target.comments ?? []), comment]

  /* 规则 3：回复已解决的一级评论 → 重开它。`parentComment` 一定是一级（上挂之后）。 */
  if (parentComment && parentComment.resolved === true) parentComment.resolved = false

  c.updatedAt = now
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}
