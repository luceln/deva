import { randomUUID } from 'crypto'
import {
  MAX_MILESTONES,
  type BoardCard,
  type BoardMilestone,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { runGitRaw } from './git'
import { listRoots } from './fs-guard'
import { persist, touchClaim, writableCard, writeFailedText, type BoardClaimSource } from './board-store'

/**
 * 看板 · 里程碑回刷（主进程）：**AI 专属的写入口**。
 *
 * ## 这是什么（来源决定一切）
 *
 * `.deva/art/article.md:129` 原文：
 *
 * > 「与此同时，需求推进的重大节点会通过 Aone milestone 评论**回刷**：澄清完成、方案确认、
 * > 进入 TDD、代码完成、CR 反馈处理、验收通过。每条评论都带 commit link、CR link 和验证证据，
 * > 方便后续回溯。」
 *
 * 所以里程碑是 **AI 在推进需求时自动回刷的进展事件**，不是人手工记的规划，也不是结项知识
 * （后者见 `BoardCloseout.tsx` 里那段「里程碑不参与候选抽取」的说明）。协议
 * `board-protocol.ts:835` 的注释也是这么定的：「**AI 写入，界面只读**」。
 *
 * ## 只准一层时间线，不去重（这是最容易做错的地方）
 *
 * 「同一张卡的同一个 `stage` 能写几条」的答案：**几条都行，全部保留**。
 *
 * 为什么不做幂等合并（对比 `addCommit` 按 `sha` 去重、`runVerification` 按 `title` 合并）：
 * 那两个是**状态**（同一个 sha 还是那个提交、同一条用例还是那个用例）；里程碑是**事件**。
 * 「验收通过」被退回后又通过一次，是两件事，都必须留在时间线上——否则时间线会撒谎，
 * 看起来像「一次通过」。文章的用途就是「方便后续回溯」，抹掉重跑等于抹掉回溯依据。
 *
 * 要做的是**提醒**而不是拦截：同 `stage` 在短时间内重复写时，回执里点出来。让模型自己
 * 判断是「真的又发生了一次」还是「我重复调了」，而不是由服务层替它决定。
 *
 * ## `cr` 与 `close` 两个 stage 的处置
 *
 * - `cr`：`link.kind === 'cr'` 需要**有真实 CR 实体**才能写。本仓没有 CR/PR 实体
 *   （只有 `commits`），所以 `link: { kind: 'cr' }` **一律拒绝**，并告诉模型改传 commit。
 *   不造假数据：存一个点不进去的 ref，界面上就是一条死链（与 `board_link_commit` 那条
 *   「先经 git 校验 sha」的理由完全一致）。
 * - `close`：**允许 AI 写，但结项流程自己也会落一条**（`closeoutCard` 里）。这不是重复——
 *   AI 写的是「我判断可以结项了」，结项写的是「用户已经确认把它结掉了」，两者时间与主体都不同。
 *   若在结项时由 `closeoutCard` 顺手替 AI 补一条，会出现「卡已结项但没有 close 事件」
 *   （脚本 / 旧版本直接调 IPC 结项时 AI 从没写过），而结项事件本身是**事实**，该由落盘那一刻记。
 */

/** 六个阶段值。与 `board-protocol.ts:844` 同一组（那份是协议的权威来源）。 */
const STAGES: readonly string[] = ['clarify', 'plan', 'build', 'cr', 'verify', 'close']

/** 一次回刷的入参。`id` / `at` 由本模块铸。 */
export interface BoardMilestoneInput {
  stage: BoardMilestone['stage']
  /** 一句话说清发生了什么（「澄清完成：边界口径与用户对齐」）。不是结项结论。 */
  title: string
  detail?: string
  /** 关联链接：一次提交（`commit`）或一个 CR（`cr`，见下方「cr 没有实体」）。 */
  link?: { kind: 'commit' | 'cr'; ref: string }
}

/*
 * 上限 `MAX_MILESTONES` 在协议里（两处共用：本模块与结项）。
 * 理由同 `runVerification` 的 `MAX_HISTORY`：`milestones` 进 `board.json`、每张卡都带着，
 * 而回刷是一天几十次的事；不封顶会让老卡的 `board.json` 线性膨胀。
 * 丢弃方向：**丢最旧的**（里程碑是时间线，最旧的先出视野符合直觉）。
 */

/** 同 stage 重复写的提醒窗口（毫秒）。只在回执里提一句，不拦截。 */
const SAME_STAGE_HINT_MS = 60_000

// ── `cr` 有没有实体 ─────────────────────────────────────────────────────────

/**
 * 本仓有没有「CR」这个实体？
 *
 * **没有**。全仓只有 `commits`（`board-commits.ts` 把 sha 解析成 `BoardCommitRef`），
 * 没有任何 PR / MR / CR 的数据结构、没有远端平台接口。协议里 `link.kind` 的 `'cr'`
 * 是为**将来接真实 CR** 留的位置（见 `BoardMilestone.link` 的注释），当前写它只会得到
 * 一条点不开的字符串。
 *
 * 所以这里是**显式拒绝**而不是「想办法凑一个 ref」：凑出来的 ref 会进用户文件、
 * 被界面渲染成一个链接，而它指向的东西不存在——比不写更糟。
 */
/* 留一个名字而不是散落的 `false`：将来真接了 CR，改这一处即可。 */
export const CR_ENTITY_EXISTS = false

// ── 写入口 ──────────────────────────────────────────────────────────────────

/**
 * 回刷一条里程碑。
 *
 * 边界（每条都说明「错了会怎样」）：
 *  - 卡不存在 → `not-found`；已结项 / 在回收站里 → `invalid`（走 `writableCard`，与其它写入口同口径）。
 *    **已结项不能回刷**：结项是终态，之后不该再冒出新事件（`close` 那条由结项自己落）。
 *  - `stage` 不在六值里 → `invalid`，不回落（回落成 `build` 会把「验收通过」记成「实现」）。
 *  - `title` 为空 → `invalid`。里程碑的 title 是时间线上唯一读得懂的字段。
 *  - `link.kind === 'cr'` → `invalid` + 说清原因（见 `CR_ENTITY_EXISTS`）。
 *  - `link.kind === 'commit'` 的 `ref`：**不在这里做 git 校验**。理由与 `addCommit` 不同：
 *    里程碑的 link 是「这件事关联了哪个提交」，而该提交应当已经由 `board_link_commit`
 *    挂到这张卡上并经 git 校验；这里再查一遍会跑一次 git、并在「提交属于另一个仓库」
 *    这类正常情形下误拒。做法是**软校验**：`ref` 不在卡的 `commits` 里时，回执提醒
 *    「建议先 board_link_commit」，不拒绝（模型可能在同一次回复里先写里程碑后挂提交）。
 */
/**
 * 把一条里程碑**就地**追加到卡上：构造字段 + 截断到 `MAX_MILESTONES` + 刷 `updatedAt`。
 *
 * **不落盘、不 `touchClaim`、不校验**——给「已经在自己那条写盘路径里」的调用方复用：
 * 换列自动回刷（`board-advance.ts` 的 `advanceCard`）必须与换列落在**同一次** `persist()` 里，
 * 否则别的窗口会先看到「列变了、时间线没动」。`addMilestone` 是「一次写一条」的门面
 * （校验 + 落盘），两者共用这一处，免得截断口径和字段顺序各写一份、迟早漂移。
 */
export function appendMilestone(
  c: BoardCard,
  input: { stage: BoardMilestone['stage']; title: string; detail?: string; link?: BoardMilestone['link'] }
): BoardMilestone {
  const now = Date.now()
  const entry: BoardMilestone = {
    id: randomUUID(),
    at: now,
    stage: input.stage,
    title: input.title,
    ...(typeof input.detail === 'string' && input.detail.trim() ? { detail: input.detail } : {}),
    ...(input.link ? { link: input.link } : {})
  }
  /*
   * 追加在**末尾**（时间线顺序 = 写入顺序）。界面按 `at` 自己排（`BoardCardDetail.tsx:780`），
   * 所以这里顺序只是为了「同一毫秒写入时也有稳定次序」，不承担排序职责。
   */
  c.milestones = [...(c.milestones ?? []), entry].slice(-MAX_MILESTONES)
  c.updatedAt = now
  return entry
}

export function addMilestone(
  cardId: string,
  input: BoardMilestoneInput,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card

  const stage = input?.stage
  if (!STAGES.includes(stage as string)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `stage 只能是 clarify / plan / build / cr / verify / close 之一，收到：${String(stage)}`,
      card: c
    }
  }
  const title = typeof input?.title === 'string' ? input.title.trim() : ''
  if (!title) {
    return { ok: false, reason: 'invalid', message: '里程碑的 title 不能为空（它是时间线上唯一读得懂的字段）', card: c }
  }

  const link = input?.link
  let normalizedLink: BoardMilestone['link'] | undefined
  if (link) {
    if (link.kind === 'cr') {
      return {
        ok: false,
        reason: 'invalid',
        message:
          '这一版没有 CR / PR 实体，`link.kind: "cr"` 写不了（存进去只会是一条点不开的死链）。' +
          '请改传 `link: { kind: "commit", ref: "<sha>" }`，或干脆不带 link，把 CR 情况写进 detail。',
        card: c
      }
    }
    if (link.kind !== 'commit') {
      return { ok: false, reason: 'invalid', message: `link.kind 只能是 commit 或 cr，收到：${String(link.kind)}`, card: c }
    }
    const ref = typeof link.ref === 'string' ? link.ref.trim() : ''
    if (!ref) return { ok: false, reason: 'invalid', message: 'link.ref（commit sha）不能为空', card: c }
    normalizedLink = { kind: 'commit', ref }
  }

  appendMilestone(c, {
    stage: stage as BoardMilestone['stage'],
    title,
    ...(typeof input.detail === 'string' && input.detail.trim() ? { detail: input.detail } : {}),
    ...(normalizedLink ? { link: normalizedLink } : {})
  })
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '回刷里程碑')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 回执要提的两件事（**提醒，不拦截**）：同 stage 刚刚写过、link 指向的提交还没挂到这张卡。
 *
 * 为什么放在工具层而不是服务层：这两条是「给模型看的话」，不是数据规则。
 * 服务层返回 `{ok:true, card}` 就够——它不该知道「怎么措辞提醒」。
 */
export function milestoneReminders(card: BoardCard, stage: BoardMilestone['stage'], linkRef?: string): string[] {
  const out: string[] = []
  const same = (card.milestones ?? []).filter((m) => m.stage === stage)
  if (same.length > 1) {
    const latest = same[same.length - 1]
    const prev = same[same.length - 2]
    if (latest && prev && latest.at - prev.at <= SAME_STAGE_HINT_MS) {
      out.push(
        `这张卡的 \`${stage}\` 阶段刚刚已经回刷过一条（「${prev.title}」），你在 1 分钟内又写了一条。` +
          `如果这是「同一件事重复调了」，请删掉多余那条；如果确实又发生了一次（比如验收被退回后又通过），留着是对的。`
      )
    }
  }
  if (linkRef && !(card.commits ?? []).some((c) => c.sha === linkRef) && !(card.commits ?? []).some((c) => c.sha.startsWith(linkRef) || linkRef.startsWith(c.sha))) {
    out.push(`link 里的提交 \`${linkRef}\` 还没挂到这张卡上，建议先 \`board_link_commit\` 挂上（界面上那条链接点开才有内容）。`)
  }
  return out
}

/**
 * 提交 link 的**软校验**：能不能在某个受信根里认出这个 sha。
 *
 * 与 `board-commits.ts` 的 `repoRootFor` 同一个做法，但**不在这里调**——见
 * `addMilestone` 的边界说明（软校验不阻断写入）。这里保留它给工具层用：能认出时回执说
 * 「已校验」，认不出时说「未校验」，两种情况都不拒绝。**不假装校验过**（同
 * `board_link_commit` 的 `no-workspace` 分支）。
 */
export async function canResolveCommit(sha: string): Promise<boolean> {
  const ref = typeof sha === 'string' ? sha.trim() : ''
  if (!ref || !/^[0-9a-f]{4,40}$/i.test(ref)) return false
  for (const root of listRoots()) {
    const r = await runGitRaw(root, ['cat-file', '-e', `${ref}^{commit}`], 5000)
    if (r.code === 0) return true
  }
  return false
}