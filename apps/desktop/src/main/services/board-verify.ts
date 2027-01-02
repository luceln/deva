import {
  type BoardCard,
  type BoardVerification,
  type BoardVerificationCategory,
  type BoardVerificationResult,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { persist, writableCard, writeFailedText, type BoardClaimSource, touchClaim } from './board-store'
import { transaction } from './board-tx'
import { randomUUID } from 'crypto'
import { acceptanceItems, evidenceFingerprint } from './board-gates'
import { cardDigest } from './board-checks'

/**
 * 看板 · 验收留痕（主进程）：**AI 专属的写入口**。
 *
 * ## 为什么单独一个文件
 *
 * 协议里 `BoardVerification` 一直有（`board-protocol.ts:814`），界面侧「验收」页签也一直读它
 * （`BoardCardDetail.tsx:480`），但**主进程此前只有读盘归一、没有任何写入口**：
 * 字段永远为空，页签永远走空态。这里补上唯一那条写入口。
 *
 * 依赖方向：**本文件 → `board-store`**，反向不成立。与 `board-comment.ts` /
 * `board-commits.ts` 平级，不互相 import。
 *
 * ## 「按用例维度」而不是「按运行记录堆」（这条决定了参数形状）
 *
 * 协议注释（`BoardVerification` 上的说明）把模型定成了**用例维度**：
 * `result` / `command` / `evidence` / `createdAt` 是「最新一次运行」，
 * 跑过的旧结果放 `history`（默认折叠、不计入顶部汇总）。所以：
 *
 *  - 同一条用例**重跑** → 追加到它的 `history`，并把最新的写进顶层四字段；
 *  - **新用例** → 新建一条，`history` 留空（第一次运行没有「历史」）。
 *
 * 若按「一次调用 = 平铺一条」实现，同一个用例跑三次会在界面上出现三条同名条目，
 * 顶部汇总把 `pass` 数成 3 —— 数字全错。所以 `runVerification` 用 `title` 认用例。
 *
 * #235 起多了「按验收项记证据」这条路径：带 `criterionId` 时按 `(criterionId, command)` 认证据位
 * （见 `matchVerification`）——同一个验收项换命令重跑是另一条证据（旧命令的证据仍然说明旧命令的结果）。
 * 不带 `criterionId` 的老调用方语义完全不变。
 *
 * ## 谁能调
 *
 * **只有 AI**（用户定调：「ai搞，人不点，用户发现问题可以去评论」）。
 *
 * 这条约束**由「没有入口」来保证，不是由权限判断来保证**：本模块的函数不出现在
 * `board-ipc.ts` 与 `preload` 里，界面上没有任何路径能调到它。人想改验收，走的是评论
 * （评论有完整的 `kind` / 权限体系）。
 *
 * 为什么不像 `board-archive.ts` 那样加一个反向的 `requireAI()`：
 * 那种守卫要判 caller，而 caller 是调用方传进来的——**判它等于信任它**。这里真正想要的是
 * 「人根本调不到」，那就别开通道，比开一条通道再在入口处判断可靠。将来若真有人类入口要复用
 * 本模块，那时再加权限层，并连同 `board-ipc` 一起加。
 */

// ── 参数里能写什么 ──────────────────────────────────────────────────────────

/**
 * 一次验收运行的入参（`runVerification` 用）。
 *
 * 不含 `id` / `createdAt` / `history`：前者主进程铸，后两者由本模块按「用例维度」自己维护。
 */
export interface BoardVerificationInput {
  /** 用例标题（一句话说清验的是什么）。不带 `criterionId` 时**用它认用例**：同名 = 同一条用例的重跑。 */
  title: string
  category: BoardVerificationCategory
  result: BoardVerificationResult
  command?: string
  evidence?: string
  /**
   * 这条证据挂在哪个验收项上（#235，`AC-n`）。给了它就必须是卡上**未退役**的验收项编号：
   * 不存在 / 已退役 → `invalid`（不静默丢，不然证据会记到一条不存在的标准上）。
   *
   * 目标条目绑定了 `command` 时**必须同时给 `command`**（按编号记的证据要能对上是哪条命令跑的）；
   * 只有 `manual` 绑定的条目可以只给 `criterionId`。
   */
  criterionId?: string
  /*
   * 没有 `fingerprint` 入参（#235）：源码指纹由服务端在写入时算（`treeDigest` 项目根 + 本条 command
   * → `evidenceFingerprint`），调用方传的指纹一律不收——自己填指纹等于自己声明「没过期」。
   */
}

/**
 * 一条用例最多留下的历史条数。
 *
 * 为什么设上限：`history` 进 `board.json`，是**每张卡**都带着的数据，而验收可以一天跑很多轮。
 * 不封顶的话一张老卡的 `board.json` 会随 CI 次数线性膨胀，而界面默认折叠、没人会翻到第 50 条。
 * 留 20 条（含最新那次在外）足够回溯「最近哪几轮开始红的」。
 *
 * 丢弃方向：**丢最旧的**（`history` 末尾 = 最旧，见下方追加顺序）。
 *
 * 截断会滚掉旧 fail，所以「曾经失败过」不能只靠 `history`——`runVerification` 另把它记进
 * `BoardVerification.everFailed`（黏性事实，只置 true 不置回），结项门「先失败后通过」读的是它。
 */
const MAX_HISTORY = 20

const CATEGORIES: readonly string[] = ['positive', 'negative', 'regression']
const RESULTS: readonly string[] = ['pass', 'fail', 'pending']

/**
 * 认「同一条证据」的键（#235）：**给 `criterionId` 时按 `(criterionId, command)`**，
 * 不给时保持老规矩按 `title`（#235 之前记下的老证据没有 `criterionId`，两种不能互相认错）。
 *
 * 工具层算「这一条是第几次运行」也调它——判定与回执必须同一份口径。
 */
export function matchVerification(
  list: readonly BoardVerification[],
  input: Pick<BoardVerificationInput, 'title' | 'criterionId' | 'command'>
): BoardVerification | undefined {
  const cid = typeof input.criterionId === 'string' ? input.criterionId.trim() : ''
  if (cid) {
    const cmd = typeof input.command === 'string' ? input.command.trim() : ''
    return list.find((v) => v.criterionId === cid && (v.command ?? '').trim() === cmd)
  }
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  return list.find((v) => v.title === title && !v.criterionId)
}

// ── 写入口 ──────────────────────────────────────────────────────────────────

/**
 * 追加一次验收运行。**同 `title` 视为同一条用例的重跑**（旧的进 `history`）。
 *
 * 边界：
 *  - 卡不存在 → `not-found`；已结项 / 在回收站里 → `invalid`（走 `writableCard`，与其它写入口同口径）。
 *  - `title` 为空 → `invalid`（用例得有名字，否则界面上是一行空白）。
 *  - `category` / `result` 不在枚举里 → `invalid`。**不回落**：验收结果错了会误导人
 *    （一个打错的 `"ok"` 回落成 `pass` 比报错危险得多）。
 *  - `evidence` / `command` 传空串 → 当作没传（不写空键进文件，同 `normalizeCard` 的口径）。
 *  - **同名用例重跑时 `category` 改了**：以新的为准（人会改分类，这是意图不是脏数据）。
 */
/** 一次运行里懒算的 digest 缓存（批量写时整批共用一次 git 调用，不每条各跑三趟）。 */
interface DigestCache {
  v?: string | null
}

export function runVerification(
  cardId: string,
  input: BoardVerificationInput,
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  return runVerificationWith(cardId, input, claimFrom, {})
}

function runVerificationWith(
  cardId: string,
  input: BoardVerificationInput,
  claimFrom: BoardClaimSource | undefined,
  digestCache: DigestCache
): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card

  const title = typeof input?.title === 'string' ? input.title.trim() : ''
  if (!title) return { ok: false, reason: 'invalid', message: '用例标题（title）不能为空', card: c }
  if (!CATEGORIES.includes(input?.category as string)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `category 只能是 positive / negative / regression 之一，收到：${String(input?.category)}`,
      card: c
    }
  }
  if (!RESULTS.includes(input?.result as string)) {
    return {
      ok: false,
      reason: 'invalid',
      message: `result 只能是 pass / fail / pending 之一，收到：${String(input?.result)}`,
      card: c
    }
  }
  const command = typeof input.command === 'string' && input.command.trim() ? input.command : undefined
  /* #235：给了 criterionId 就必须是卡上未退役的验收项编号（不静默丢证据）。 */
  const criterionId = typeof input.criterionId === 'string' ? input.criterionId.trim() : ''
  if (criterionId) {
    const items = acceptanceItems(c)
    const target = items.find((x) => x.id === criterionId)
    if (!target) {
      const have = items.map((x) => x.id).join('、') || '（这张卡上还没有验收项）'
      return {
        ok: false,
        reason: 'invalid',
        message: `验收项 ${criterionId} 不在卡上（现有：${have}）；先看 board_get 的「验收标准」一节`,
        card: c
      }
    }
    if (target.retired) {
      return {
        ok: false,
        reason: 'invalid',
        message: `验收项 ${criterionId} 已退役（retired），不再接受新证据；要验这条请先恢复它或新开一条验收项`,
        card: c
      }
    }
    /*
     * 目标条目绑定了命令时，按编号记的证据必须带 `command`：状态机按「最新证据的命令是否在绑定里」
     * 判 `stale-command`，不带命令的证据永远对不上号（还会被当成一条合法的 pass）。只有纯 `manual`
     * 绑定的条目（没有 command 绑定）才允许只给 `criterionId`。
     */
    const boundCmds = (target.verify ?? [])
      .filter((v): v is Extract<{ kind: 'command'; command: string }, { kind: 'command' }> => v.kind === 'command')
      .map((v) => v.command.trim())
    if (boundCmds.length > 0 && !command) {
      return {
        ok: false,
        reason: 'invalid',
        message: `验收项 ${criterionId} 绑定了命令 \`${boundCmds[0]}\`：按验收项记证据要带 command（只有 manual 绑定的条目才能只给 criterionId）`,
        card: c
      }
    }
  }

  const now = Date.now()
  const evidence = typeof input.evidence === 'string' && input.evidence.trim() ? input.evidence : undefined
  /*
   * 源码指纹由服务端算（#235）：项目根的 `treeDigest` 与本条 `command` 混成 `evidenceFingerprint`。
   * 算不出（非 git 目录 / 项目根没绑 / git 超时失败）就不写指纹——不把「算不出」当成「源码变了」。
   * 没有 command 的证据不写指纹（指纹是「这条命令在这个源码状态下跑的」的绑定，没有命令无从谈起），
   * 所以**没有 command 时根本不去算 digest**（manual 绑定 / 不带命令的 verify 不再白跑三次 git）。
   */
  let fingerprint: string | undefined
  if (command) {
    if (digestCache.v === undefined) digestCache.v = cardDigest(c)
    const digest = digestCache.v
    if (digest) fingerprint = evidenceFingerprint(command, digest)
  }

  const list = c.verifications ?? []
  const prev = matchVerification(list, { title, criterionId, command })
  /*
   * 「历史上出现过 fail」的黏性事实（#209）：旧的最新结果、旧标记、这一次的 result 任一为 fail 就置 true。
   * 只置 true、从不改回 false——`history` 有上限（`MAX_HISTORY`），滚掉旧 fail 不等于没红过。
   * 老卡没有这个字段：只有真的见过 fail 才写 `everFailed: true`（不写 false，不凭空给老数据添键）。
   */
  const everFailed =
    prev?.everFailed === true || prev?.result === 'fail' || input.result === 'fail' ? true : undefined

  /*
   * 顶层四字段 = 最新一次运行：新给的写进去，**没给的不从上一次继承**（那是上一次的事实）。
   * 重跑时 `command` 不继承 `prev.command` 是**有意的**（#235 复核确认）：这条证据说的是「这一次跑的
   * 是什么命令、结果如何」，上一次的命令已随 `prevRun` 进了 `history`；继承会让「换了命令重跑」看起来
   * 还是旧命令，`stale-command` 永远判不出来。
   */
  const fresh: BoardVerification = {
    id: prev?.id ?? randomUUID(),
    title,
    category: input.category,
    result: input.result,
    createdAt: now,
    ...(command ? { command } : {}),
    ...(evidence ? { evidence } : {}),
    ...(criterionId ? { criterionId } : {}),
    ...(fingerprint ? { fingerprint } : {}),
    ...(everFailed ? { everFailed } : {})
  }
  let next: BoardVerification
  if (prev) {
    /*
     * 重跑：上一次「最新」的那次进 history，新的接替顶层字段。
     *
     * 历史追加在**末尾**（最旧在前），界面按 `history` 原顺序渲染即可，
     * 不必在渲染侧再排一次——排序只写在这里一处。
     */
    const prevRun = {
      result: prev.result,
      at: prev.createdAt,
      ...(prev.command ? { command: prev.command } : {}),
      ...(prev.evidence ? { evidence: prev.evidence } : {})
    }
    const history = [...(prev.history ?? []), prevRun]
    next = { ...fresh, ...(history.length ? { history: history.slice(-MAX_HISTORY) } : {}) }
  } else {
    next = fresh
  }

  c.verifications = prev ? list.map((v) => (v.id === prev.id ? next : v)) : [...list, next]
  c.updatedAt = now
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '写验收')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

/**
 * 一次写多条验收用例（`board_verify` 的 `items` 数组，挂卡 #119）。
 *
 * ## 为什么有这个入口
 *
 * 每条 `runVerification` 都自带「`target.revision` 快照比对」，而 `persist()` 成功一次 `revision`
 * 就 +1。模型并发 / 连续把 8 条同卡验收一次性发来时，第一条成功、其余全部撞「目标卡已变化，
 * 重新读取」——实测 #112 一次 8 条、7 条失败。唯一的出路本是逐条 `board_get` 再写。
 *
 * 做法：整批包进 `board-tx.ts` 的 `transaction()`。事务里 `persist()` 只标脏、不写盘，所以
 * 批内每一条看到的 `revision` 都还是批次开始时的快照（`assertBoardTarget` 在工具层已过，
 * 服务层逐条仍照常校验），**整批只落一次盘、revision 只 +1**。任一条返回 `{ok:false}` 就把它
 * 原样交回——`transaction()` 会整体回滚内存，前几条的改动一条都不留。
 *
 * ## 边界
 *
 * - `items` 为空数组：`transaction()` 里 `dirty=false`，**不写盘**；返回 `{ok:true}` 的空 batch
 *   （`card` 为当前卡，`written: []`）——「什么都没做」不该报错，但绝不能让调用方以为写了。
 * - 每条的校验规则**唯一来源是 `runVerification`**，这里不重复判枚举 / 空标题。
 * - 失败信息前缀「第 N 条：」（N 从 1 起，按传入顺序），原话照搬 `runVerification` 的 message，
 *   不另写一套文案——模型据「第 3 条：title 不能为空」就知道改哪里。
 * - 同 `title` 重跑仍按 `runVerification` 的老规矩进 `history`；批内两条同名也照此叠加。
 */
export interface BoardVerificationBatchResult {
  /** 写进去的条目（按传入顺序，同名重跑时是合并后的那一条）。 */
  written: Array<{ title: string; result: BoardVerificationResult; runs: number }>
  /** 批后的卡（`ok:true` 时）。 */
  card?: BoardCard
}

/** 批量写验收的返回值：成功带回整批逐条结果，失败沿用 `BoardWriteResult` 的失败形状。 */
export type BoardVerifyBatchResult =
  | { ok: true; card: BoardCard; written: BoardVerificationBatchResult['written'] }
  | Extract<BoardWriteResult<BoardCard>, { ok: false }>

export function runVerifications(
  cardId: string,
  items: BoardVerificationInput[],
  claimFrom?: BoardClaimSource
): BoardVerifyBatchResult {
  if (!Array.isArray(items)) {
    return { ok: false, reason: 'invalid', message: 'items 必须是数组' }
  }
  if (items.length === 0) {
    /* 空批：不写盘、不广播，回当前卡（取不到则照 writableCard 的原话报错）。 */
    const g = writableCard(cardId)
    if (!g.card) return g.reject as Extract<BoardWriteResult<BoardCard>, { ok: false }>
    return { ok: true, card: g.card, written: [] }
  }
  return transaction(() => {
    const written: BoardVerificationBatchResult['written'] = []
    /* 整批共用一次 digest 计算（第一条算完缓存，后面直接取）。 */
    const digestCache: DigestCache = {}
    let card: BoardCard | undefined
    for (let i = 0; i < items.length; i++) {
      const r = runVerificationWith(cardId, items[i], claimFrom, digestCache)
      if (!r.ok) {
        /* 把「第 N 条：」包在最外层，不另造文案：`transaction()` 看到 ok:false 会整体回滚。 */
        return { ...r, message: `第 ${i + 1} 条：${r.message ?? ''}` }
      }
      card = r.card
      const title = typeof items[i]?.title === 'string' ? items[i].title.trim() : ''
      const mine = matchVerification(r.card.verifications ?? [], items[i])
      const runs = mine ? (mine.history?.length ?? 0) + 1 : 1
      written.push({ title, result: items[i].result, runs })
    }
    /* 循环非空且每条都成功，card 必已赋值（首条 runVerification 成功即赋值）。 */
    return { ok: true as const, card: card as BoardCard, written }
  })
}

/**
 * 撤回一条验收用例（AI 发现自己记错了用）。
 *
 * 为什么需要：验收结论是 AI 写的，它可能记错（跑的是旧命令、结论填反）。
 * 没有撤回入口的话唯一出路是让用户去手改 `board.json`。
 *
 * 边界：卡不存在 → `not-found`；已结项 / 回收站 → `invalid`；`verificationId` 不在卡上
 * → `not-found`（不静默成功——「点了没反应」比报错更难查）。
 *
 * **只删整条用例，不删单次历史**：历史是「同一用例怎么变过」的账，删中间一条会让
 * 「最近一次是什么」与「以前跑过什么」对不上。要改结论就再跑一次（新的那次如实写）。
 */
export function removeVerification(cardId: string, verificationId: string): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  const list = c.verifications ?? []
  if (!list.some((v) => v.id === verificationId)) {
    return { ok: false, reason: 'not-found', message: `这张卡上没有这条验收用例：${verificationId}`, card: c }
  }
  c.verifications = list.filter((v) => v.id !== verificationId)
  /* 清空后删键：不留 `verifications: []`（同 `normalizeCard` 的「空数组不写回」口径）。 */
  if (!c.verifications.length) delete c.verifications
  c.updatedAt = Date.now()
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}