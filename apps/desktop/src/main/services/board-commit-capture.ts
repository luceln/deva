/**
 * 提交 → 看板卡「自动留痕」（#23）。
 *
 * 一次 `git commit` 成功后，主进程按提交信息里**中文侧**声明的卡号 `Deva-N`（大小写不敏感）
 * 把这次提交挂到对应卡上，用户不用再来回切到看板手动「关联提交」。实现在这里、由 `git.ts`
 * 的 `git:commit` 成功分支调一行——`git.ts` 是上游文件，改动面压到最小（只加 import + 几行 + 注释标记）。
 *
 * 卡号格式的历史：早先写 `#N`，已废弃（GitHub 会把它当 Issue 引用渲染成上游链接）。
 * 这里只认新格式；**读历史提交**的宽松解析是另一个函数（`parseLegacyCardSeqs`），
 * 不在这条路径上——新提交落进来的那一刻，旧写法就该被拒。
 *
 * ## 三条必须守住的语义
 *
 * 1. **幂等**：`addCommit` 已按 sha 去重（同 sha 覆盖而非新增），所以「AI 主动挂 + 本捕获再挂」
 *    不会重复。这里不重复判。
 * 2. **rebase / amend**：同一条提交被 amend 或 rebase 后 sha 会变、message 不变。若卡上已有
 *    「同 message、旧 sha」的条目，用新 sha 替换它，不留死链（先加新、成功后再删旧）。
 * 3. **不静默吞**：卡不存在 / 已结项被 `writableCard` 拒 → **跳过但把原因返回给调用方**，
 *    由调用方在回执里说「#N 指向的卡不存在或已结项，未挂」。历史踩过的坑就是这类静默。
 */
import type { BoardCommitRef } from '../../shared/board-protocol'
import { addCommit, removeCommit } from './board-commits'
import { allCards } from './board-store'
import { parseCardSeqs } from './board-commit-parse'
import { noCardSeqHint } from './board-nocard'

export interface CaptureResult {
  seq: number
  ok: boolean
  /** 未挂上的原因（`ok:false` 时必有）。 */
  skipped?: 'not-found' | 'closed' | 'write-failed'
  /** 给人看的一句话说明。 */
  message?: string
}

export interface CaptureInput {
  /** 提交时所在的工作目录（当前实现不读它，保留给「按仓库反查卡号」的将来）。 */
  dir?: string
  /** 完整提交信息（可能多行）。 */
  message: string
  /** 完整 sha（40 位）。 */
  sha: string
  /** 触发方会话 id（AI 走工具面时才有）；没有就不认领，只挂提交。 */
  sessionId?: string
  personaId?: string
}

/**
 * 把一次提交挂到它声明卡号的各张卡上。返回逐卡结果（空数组 = 这条提交没声明卡号）。
 *
 * 全部同步完成（`addCommit` / `removeCommit` 都是同步领域写），失败只体现在返回值的
 * `ok:false` 上，不抛异常——调用方（`git.ts`）不因留痕失败而让提交本身「看起来失败」。
 */
export function captureCommit(input: CaptureInput): CaptureResult[] {
  const seqs = parseCardSeqs(input.message)
  if (seqs.length === 0) return []
  const sha = String(input.sha ?? '').trim()
  if (!sha) return seqs.map((seq) => ({ seq, ok: false, skipped: 'write-failed' as const, message: '提交 sha 为空，未挂' }))

  const firstLine = String(input.message ?? '').split('\n')[0].trim()
  const claim = input.sessionId ? { sessionId: input.sessionId, personaId: input.personaId } : undefined
  const results: CaptureResult[] = []

  for (const seq of seqs) {
    /* `allCards()` 含已结项 / 回收站里的卡：这样「Deva-N 指向已结项的卡」能走到 addCommit 被拒、
     * 拿到 invalid，进而报 `closed`；用 `listCards()` 会直接找不到，说不清是「卡不存在」还是「已结项」。 */
    const card = allCards().find((c) => c.seq === seq)
    if (!card) {
      results.push({ seq, ok: false, skipped: 'not-found', message: `Deva-${seq} 指向的卡不存在，未挂\n${noCardSeqHint()}` })
      continue
    }
    /* rebase / amend：同 message、不同 sha 的旧条目先记下，新 sha 挂成功后再删它。 */
    const stale = (card.commits ?? []).find((k) => k.message === firstLine && k.sha !== sha)

    const commit: BoardCommitRef = { sha, message: firstLine, at: Date.now(), source: 'agent' }
    const r = addCommit(card.id, commit, claim)
    if (!r.ok) {
      const skipped = r.reason === 'invalid' ? ('closed' as const) : r.reason === 'not-found' ? ('not-found' as const) : ('write-failed' as const)
      results.push({ seq, ok: false, skipped, message: `Deva-${seq} ${r.message ?? '未挂'}` })
      continue
    }
    if (stale) removeCommit(card.id, stale.sha)
    results.push({ seq, ok: true })
  }
  return results
}