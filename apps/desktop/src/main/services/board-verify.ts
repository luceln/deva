import {
  type BoardCard,
  type BoardVerification,
  type BoardVerificationCategory,
  type BoardVerificationResult,
  type BoardWriteResult
} from '../../shared/board-protocol'
import { persist, writableCard, type BoardClaimSource, touchClaim } from './board-store'
import { randomUUID } from 'crypto'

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
  /** 用例标题（一句话说清验的是什么）。**用它认用例**：同名 = 同一条用例的重跑。 */
  title: string
  category: BoardVerificationCategory
  result: BoardVerificationResult
  command?: string
  evidence?: string
}

/**
 * 一条用例最多留下的历史条数。
 *
 * 为什么设上限：`history` 进 `board.json`，是**每张卡**都带着的数据，而验收可以一天跑很多轮。
 * 不封顶的话一张老卡的 `board.json` 会随 CI 次数线性膨胀，而界面默认折叠、没人会翻到第 50 条。
 * 留 20 条（含最新那次在外）足够回溯「最近哪几轮开始红的」。
 *
 * 丢弃方向：**丢最旧的**（`history` 末尾 = 最旧，见下方追加顺序）。
 */
const MAX_HISTORY = 20

const CATEGORIES: readonly string[] = ['positive', 'negative', 'regression']
const RESULTS: readonly string[] = ['pass', 'fail', 'pending']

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
export function runVerification(
  cardId: string,
  input: BoardVerificationInput,
  claimFrom?: BoardClaimSource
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

  const now = Date.now()
  const command = typeof input.command === 'string' && input.command.trim() ? input.command : undefined
  const evidence = typeof input.evidence === 'string' && input.evidence.trim() ? input.evidence : undefined

  const list = c.verifications ?? []
  const prev = list.find((v) => v.title === title)

  let next: BoardVerification
  if (prev) {
    /*
     * 重跑：上一次「最新」的那次进 history，新的接替顶层四字段。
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
    next = {
      ...prev,
      category: input.category,
      result: input.result,
      createdAt: now,
      ...(command ? { command } : {}),
      ...(evidence ? { evidence } : {}),
      ...(history.length ? { history: history.slice(-MAX_HISTORY) } : {})
    }
  } else {
    next = {
      id: randomUUID(),
      title,
      category: input.category,
      result: input.result,
      createdAt: now,
      ...(command ? { command } : {}),
      ...(evidence ? { evidence } : {})
    }
  }

  c.verifications = prev ? list.map((v) => (v.title === title ? next : v)) : [...list, next]
  c.updatedAt = now
  touchClaim(c, claimFrom?.sessionId, claimFrom?.personaId, '写验收')
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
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
    return { ok: false, reason: 'write-failed', message: '内存已更新，但写入 board.json 失败', card: c }
  }
  return { ok: true, card: c }
}