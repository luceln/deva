/**
 * 反手搓质量护栏（#100）的主进程状态与判定：档位读取、按轮切的状态表、写前拦截、
 * 人工审批门、`exit_plan` 四段校验、评审轮次计数、遥测接口（空实现）。
 *
 * 为什么单独一个文件：这些判定被 `agent-loop.ts`（loopTools）、`tools.ts`（board_move /
 * knowledge_brief）、`board-advance.ts`、`req-proposal.ts`、`subagent-run.ts` 五处共用，
 * 且判据要直接调纯函数。状态放进程内 `Map<sessionId, GuardState>`（不落盘、不加边车字段），
 * 按**任务批次**（`taskId`）切状态：同一任务跨轮共享，只有 `taskId` 变了才清掉任务内字段，
 * 会话级的 `commitApproved` 不随任务清（见 `stateOf` 与 `startNewTask`）。
 * 唯一落盘的例外是提交放行 `commitApproved`（#135）：assisted / auto 下确认后按**仓库**（仓库根，不是 worktree）
 * 记进 `data/commit-approval.json`（见 `commit-approval-store.ts`），重启 / 新会话仍记得。
 *
 * 档位：`config.json` 顶层 `antiHandroll.level`，缺省 / 非法 / 读配置失败一律 `off`。
 * 2026-12-27 用户拍板：新用户没选过就不该被默认开着这套门（写前简报、界面基线对照、
 * 验收标准推进门、提交确认、方案四段），要开由设置页自己选；显式存了 `standard` / `strict`
 * 的老配置照旧生效。非法值 / 读配置失败与「缺省」同规则回落 `off`——用户没明确选过就不拦。
 */

import { readFileSync, readdirSync, type Dirent } from 'node:fs'
import { relative, resolve } from 'node:path'
import type { AskQuestion } from '../../shared/chat-protocol'
import type { GateOpts } from '../../shared/board-gates'
import {
  DEFAULT_CORE_SEGMENTS,
  DEFAULT_UI_BASELINE_DIRS,
  detectCoreSegments,
  detectUiBaselineDirs,
  type ResearchBrief,
  type WorkspaceSignals
} from '../../shared/research-brief'
import type { Message } from '../providers/types'
import { getConfig, type ApprovalMode, type ModelTrustLevel } from './config'
import type { ChatModelConfig } from '../../shared/chat-protocol'
import { saveBrief } from './brief-store'
import { briefIntensityOf, type BriefIntensity } from './brief-validate'
import { isRepoCommitApproved, rememberRepoCommitApproval } from './commit-approval-store'
import { getProvenance } from './brief-provenance'
import type { GuardLevel } from '../../shared/remote-web-plus'

/**
 * 质量护栏档位：定义在 `shared/remote-web-plus.ts`（手机端 `plus_guard` 帧的 `level` 也用它），
 * 这里只转导出，值域单源不另写一份。
 */
export type { GuardLevel }

/**
 * 会话级提交放行的两个桶（#135）：`commit` = `git commit` / `board_link_commit`（本地可撤可回滚），
 * `push` = `git push`（对外不可逆）。分桶的原因：一份「确认 git commit」的答复不能把 `git push` 也放过去。
 */
type CommitBucket = 'commit' | 'push'

/** 读档位：合法值原样，其余一律 `off`（缺省不拦，用户显式选了才开）。 */
export function readGuardLevel(): GuardLevel {
  try {
    const raw = getConfig().antiHandroll
    if (raw && typeof raw === 'object') {
      const lv = (raw as { level?: unknown }).level
      if (lv === 'off' || lv === 'standard' || lv === 'strict') return lv
    }
  } catch {
    /* 读配置失败按默认（off）——与缺省同一条规则：用户没明确选过就不拦 */
  }
  return 'off'
}

/** 给 `shared/board-gates.ts` 的推进门 / 结项门用：`off` 档不要求 `acceptance`，也不要求「先失败后通过」。 */
export function gateOpts(): GateOpts {
  const on = readGuardLevel() !== 'off'
  return { requireAcceptance: on, requireFailFirst: on }
}

const APPROVAL_MODES: readonly ApprovalMode[] = ['manual', 'assisted', 'auto', 'off']

/**
 * 审批方式（#130，`antiHandroll.approval`）。缺失 / 非法 / 读失败**一律回落 `assisted`**。
 *
 * ⚠️ 这里默认仍**不是 `off`**：审批方式只管「门存在时怎么判」，`level=off` 下整道门本就不存在
 * （`gatePreamble` / `checkApprovalGate` 先判 level）；而 `standard` / `strict` 下把 approval 误判成
 * `off` 会静默放开所有调研与提交门。合法值里的 `off` 是真的关（用户显式选的）。
 */
export function readApprovalMode(): ApprovalMode {
  try {
    const raw = getConfig().antiHandroll
    if (raw && typeof raw === 'object') {
      const v = (raw as { approval?: unknown }).approval
      if (typeof v === 'string' && (APPROVAL_MODES as readonly string[]).includes(v)) return v as ApprovalMode
    }
  } catch {
    /* 读配置失败按默认（assisted）——不能因为配置读不出来就放开调研门 */
  }
  return 'assisted'
}

/**
 * 模型强度信任档（#130，`antiHandroll.modelTrust`，键 `providerId:modelId`）。缺失 / 非法 / 读失败回落 `mid`。
 * 越弱扣信任分越多（high 0 / mid -15 / low -30），见 `scoreTrust`。
 */
export function readModelTrust(providerId: string, modelId: string): ModelTrustLevel {
  const pid = typeof providerId === 'string' ? providerId.trim() : ''
  const mid = typeof modelId === 'string' ? modelId.trim() : ''
  const key = pid && mid ? `${pid}:${mid}` : ''
  try {
    const raw = getConfig().antiHandroll
    if (raw && typeof raw === 'object' && key) {
      const table = (raw as { modelTrust?: unknown }).modelTrust
      if (table && typeof table === 'object') {
        const v = (table as Record<string, unknown>)[key]
        if (v === 'high' || v === 'mid' || v === 'low') return v
      }
    }
  } catch {
    /* 读配置失败按默认（mid） */
  }
  return 'mid'
}

/** 灰区评审模型引用 `providerId:modelId`（#130，可选）。没配 / 空串 / 读失败 → undefined。 */
export function readGatekeeperModel(): string | undefined {
  try {
    const raw = getConfig().antiHandroll
    if (raw && typeof raw === 'object') {
      const v = (raw as { gatekeeperModel?: unknown }).gatekeeperModel
      if (typeof v === 'string' && v.trim()) return v.trim()
    }
  } catch {
    /* 读配置失败按未配置 */
  }
  return undefined
}

// ── 按轮状态 ─────────────────────────────────────────────────────────────────

interface GuardState {
  /** 最近一次进来的回合（只用于遥测/调试；状态是否清空看 `taskId`，不看它）。 */
  turnId: string
  /** 任务批次 id：同一任务内多轮共享；变了才清任务内字段。 */
  taskId: string
  /** 本任务 `knowledge_brief` 通过了校验。 */
  briefValidated: boolean
  /** 通过校验的那份简报（写前拦截查 compare / 未确认新增项用）。 */
  brief?: ResearchBrief
  /** 本任务用户豁免。 */
  exempt: boolean
  /** 本任务调过 `ask_user` 且用户已答。 */
  asked: boolean
  /** 本任务已经放过一次写（后续写不再重复问）。 */
  firstWriteDone: boolean
  /**
   * 会话级：用户已确认过的提交类别（不随任务清；#135）。assisted / auto 下确认后置位，
   * `commit` 桶的放行还会按仓库落盘（见 `commit-approval-store.ts`）。
   */
  commitApproved: Set<CommitBucket>
  /** 本任务用户确认过的「基线没有」新增项。 */
  newItemsConfirmed: string[]
  /** 最近一次写门算出的信任分（#130，仅供遥测/调试，不参与放行判定）。 */
  trustScore?: number
  /** 最近一次写门的信任分结论（#130）。 */
  decision?: 'pass' | 'research' | 'ask'
}

const states = new Map<string, GuardState>()

/**
 * 任务批次 id 的解析器注入点（#131 缺陷 B：桶键必须全卡一个口径）。
 *
 * 为什么用注入：认领卡 id 在 `board-store`（`claimedCardIdForSession`），直接把板库拖进本文件会把
 * `chat-store → quality-guard → board-store → chat-store` 连成环。而如果各处调用点各自记得传
 * `taskId`，漏一处就出现「`knowledge_brief` 记在 `sess:<id>` 桶、写门查 `<cardId>` 桶」——
 * 简报刚说「已通过校验」，紧接着写门又弹确认卡。所以来源只注入一次、由 `resolveTaskId` 统一解析。
 */
let taskIdResolver: ((sessionId: string) => string | undefined) | null = null

/** 注入任务批次 id 的来源（`tools.ts` 模块初始化时注入 `board-store` 的 `claimedCardIdForSession`）。 */
export function setGuardTaskIdResolver(fn: (sessionId: string) => string | undefined): void {
  taskIdResolver = fn
}

/**
 * 解析任务批次 id：调用方显式给的 `taskId`（写门传的认领卡 id）→ 否则问注入的解析器
 * （`claimedCardIdForSession`）→ 再否则 `sess:<sessionId>`（未认领任何卡 / 判据单独加载本模块时：
 * 一个会话一个任务，跨轮不重置）。**所有读写状态的函数都经 `stateOf` 走这里**，不许绕过。
 */
function resolveTaskId(sessionId: string, taskId?: string): string {
  const t = typeof taskId === 'string' ? taskId.trim() : ''
  if (t) return t
  const injected = taskIdResolver ? taskIdResolver(sessionId) : undefined
  const r = typeof injected === 'string' ? injected.trim() : ''
  return r || `sess:${sessionId}`
}

/**
 * 返工次数（#130 第三个信任分信号）的来源注入点。
 *
 * 与 `taskIdResolver` 同样用注入而非直接 import：返工要从看板卡的验收失败 / 回滚记录现算，那在
 * `board-store`；直接把板库拖进来会成环（`chat-store → quality-guard → board-store → chat-store`）。
 * `tools.ts` 模块初始化时注入「按 cardId 现算 rollback + fail 数」的实现。取不到一律按 0。
 */
let reworkResolver: ((sessionId: string) => number) | null = null

/** 注入返工次数来源（`tools.ts` 模块初始化时注入；判据可注入桩）。 */
export function setGuardReworkResolver(fn: (sessionId: string) => number): void {
  reworkResolver = fn
}

/**
 * 解析本会话当前任务的返工次数（0 起）。返工信号本批（#130 B）先接占位 0，C 批由注入的解析器现算。
 * 异常 / 非数 / 负数一律按 0（宁可放过，不能因为算返工失败反而把用户拦死）。
 */
export function guardReworkCount(sessionId: string): number {
  try {
    const n = reworkResolver ? reworkResolver(sessionId) : 0
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  } catch {
    return 0
  }
}

// ── 成员继承主对话的调研放行（#133） ──────────────────────────────────────────

/**
 * 父会话 id 的来源注入点（#133）。成员会话的 `parentId` 在 `chat-store`，直接 import 会成环
 * （`chat-store → quality-guard → chat-store`）。`tools.ts` 模块初始化时注入 `(sid) => getSession(sid)?.parentId`。
 */
let parentResolver: ((sessionId: string) => string | undefined) | null = null

/** 注入父会话来源（`tools.ts` 注入 `getSession(sid)?.parentId`；判据可注入桩）。 */
export function setGuardParentResolver(fn: (sessionId: string) => string | undefined): void {
  parentResolver = fn
}

/** 成员继承令牌的默认有效期（30 分钟）：代表「本次派发批次」的时间窗，过期后成员重新各自过门。 */
const GROUP_PASS_TTL_MS = 30 * 60 * 1000

/**
 * 已通过令牌：`groupRoot → { issuedAt, expiresAt, taskId }`。
 * 主对话做完调研（简报通过）后给它的会话组挂一张，成员会话在写门 research 段可继承放行，
 * 消掉「N 成员 N 张调研卡」。**不落盘**（进程内 Map，与 `states` 同口径；设计 §10 不加边车字段）。
 */
const groupPasses = new Map<string, { issuedAt: number; expiresAt: number; taskId: string }>()

/**
 * 沿 `parentId` 链找会话组根（没有父会话的那个）；找不到 / 成环时回落自身。
 * 防成环：最多走 50 层，超过就按当前节点收口。
 */
function groupRootOf(sessionId: string): string {
  let cur = sessionId
  for (let i = 0; i < 50; i++) {
    let parent: string | undefined
    try {
      parent = parentResolver ? parentResolver(cur) : undefined
    } catch {
      parent = undefined
    }
    const p = typeof parent === 'string' ? parent.trim() : ''
    if (!p || p === cur) return cur
    cur = p
  }
  return cur
}

/**
 * 主对话（会话组根）调研通过后登记放行令牌（#133）。只给「根会话」记：成员自己做完调研不向上发牌，
 * 避免「某成员通过 → 其它成员跟着放」。`ttlMs` 仅供判据注入短有效期用，生产走默认。
 */
export function noteGroupPassed(sessionId: string, ttlMs?: number): void {
  if (groupRootOf(sessionId) !== sessionId) return
  const now = Date.now()
  const ttl = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : GROUP_PASS_TTL_MS
  groupPasses.set(sessionId, { issuedAt: now, expiresAt: now + ttl, taskId: resolveTaskId(sessionId) })
}

/** 清掉某会话组（或组内任一成员）的放行令牌（新任务 / 删会话时调）。 */
export function clearGroupPass(sessionId: string): void {
  const root = groupRootOf(sessionId)
  groupPasses.delete(root)
  groupPasses.delete(sessionId)
}

/**
 * 成员会话能否继承主对话的调研放行（#133）：自身不是根、且所属组的令牌未过期。
 * **只用于把 research 段（要调研）降为放行**——硬拒绝（ask / 硬红线）另判，不走这条（见调用点）。
 */
export function hasGroupPass(sessionId: string): boolean {
  const root = groupRootOf(sessionId)
  if (root === sessionId) return false
  const t = groupPasses.get(root)
  if (!t) return false
  return t.expiresAt > Date.now()
}

/**
 * 同一 taskId 上的「已放行任务」记录（#130 修正）：根会话在 assisted / auto 档被信任分判为 `pass` 放行
 * （非界面路径、非硬信号）时登记一次，30 分钟有效；成员会话**在同一 taskId** 上可继承放行，
 * 不再一个成员任务各弹一张调研卡。
 *
 * 只认「根会话主动放行」这一种，不认成员的豁免、不认 ask 后的豁免（那些由发送方用 `sharePass` 显式登记）。
 * 不同 taskId（换卡 / 新会话）不继承——`taskId` 对不上就不命中。
 */
const taskPasses = new Map<string, { taskId: string; expiresAt: number }>()

/** 登记某会话组当前 taskId 已被放行（`taskId` 传实际生效的任务批次 id）。只给根会话记。 */
export function noteTaskPassed(sessionId: string, taskId: string, ttlMs?: number): void {
  const root = groupRootOf(sessionId)
  if (root !== sessionId) return
  const t = typeof taskId === 'string' ? taskId.trim() : ''
  if (!t) return
  const now = Date.now()
  const ttl = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : GROUP_PASS_TTL_MS
  taskPasses.set(root, { taskId: t, expiresAt: now + ttl })
}

/**
 * 成员会话在同一 taskId 上可继承的放行（#130 修正）：自身不是根、所属组登记过放行、任务批次一致且未过期。
 * `hasPass` 不传时调用方先算出来再传，避免重复解析。
 */
export function hasTaskPass(sessionId: string, taskId?: string): boolean {
  const root = groupRootOf(sessionId)
  if (root === sessionId) return false
  const t = taskPasses.get(root)
  if (!t) return false
  if (t.expiresAt <= Date.now()) return false
  const cur = typeof taskId === 'string' && taskId.trim() ? taskId.trim() : resolveTaskId(sessionId)
  return t.taskId === cur
}

/** 清掉某会话组的「已放行任务」记录（开新任务 / 删会话时调，与 `clearGroupPass` 同处）。 */
export function clearTaskPass(sessionId: string): void {
  const root = groupRootOf(sessionId)
  taskPasses.delete(root)
  taskPasses.delete(sessionId)
}


/** 信任分判定的输入信号（#130 三信号 + 审批方式）。纯函数 `scoreTrust` 的入参。 */
export interface TrustSignals {
  /** 目标路径（相对 workspaceRoot 的 POSIX 路径）。通常 1 个（单次写一个文件）。 */
  relPaths: string[]
  /** 是否可能新增依赖（写 package.json / lock）。 */
  touchesDependency?: boolean
  /** 单次改动是否偏大（内容多）。 */
  bigChange?: boolean
  /** 模型强度信任档。 */
  modelTrust: ModelTrustLevel
  /** 返工次数（本会话当前任务，0 起）。 */
  reworkCount: number
  /** 审批方式（assisted / auto 影响阈值；manual / off 不走到本函数）。缺省 assisted。 */
  approval?: ApprovalMode
  /** 界面基线目录（#166）。写门传入按工作区探测的结果；缺省用「配置 + 历史默认」这一份。 */
  uiDirs?: string[]
  /** 核心目录段（#166）。同上：写门传入探测结果，缺省用「配置 + 历史默认」。 */
  coreSegments?: string[]
}

export interface TrustResult {
  /** 信任分（0–100）。 */
  score: number
  /** 三态结论：直接放行 / 要求调研 / 找人确认。 */
  decision: 'pass' | 'research' | 'ask'
  /** 调研强度（写门与回填侧同一映射的来源）。 */
  intensity: BriefIntensity
  /** 扣分 / 升级的原因（遥测与回执用）。 */
  reasons: string[]
  /** 是否命中硬红线（核心目录 + 弱模型 / 返工 → 直 ask）。 */
  hardRedline: boolean
}

/** 信任分阈值（assisted）：≥PASS 放行；RESEARCH≤score<PASS 调研；<RESEARCH 找人。 */
const TRUST_PASS = 70
const TRUST_RESEARCH = 40
/** 调研三态里的 full/light 分界（research 段的中段，与方案 §4.6 的强度一致）。 */
const TRUST_LIGHT = 55

/**
 * 信任分判定（#130 B）：起始 100，按**问题大小 / 模型强度 / 返工**三项扣分，得三态结论。
 *
 * 纯函数：所有信号由调用方给（写门从目标路径 + 模型 + 返工解析器取；`knowledge_brief` 回填侧从简报引用 +
 * 会话模型 + 返工解析器取）。界面/核心目录段可由 `uiDirs` / `coreSegments` 传入（#166 按工作区探测）；
 * 缺省时用 `isBaselinePath` / `touchesCorePath` 的默认口径（配置 + 历史默认），不再写死本仓目录名。阈值：
 *  - 问题大小：核心目录 -30、界面基线 -15、可能加依赖 -25、改动大 -20 / 1-3 文件 -10；
 *  - 模型强度：high 0 / mid -15 / low -30；
 *  - 返工：每项 -10，封顶 -30（3 项）。
 *  - 硬红线：**核心目录 + 弱模型（low）+ 返工记录 > 0 三条件同时** → 直接 ask（单条信号不够硬：核心目录普通小改、
 *    弱模型但不碰核心、核心目录但近期没返工，分别落在 research 段即可）。
 *  - `assisted`（默认）：pass≥70 / research 40–70（light 55–70、full 40–55）/ ask<40，且**界面路径否决 pass**
 *    （最低 research，强度至少 full，保住 #131 的 compare）；`auto`：除硬红线外几乎全 pass（界面路径仍留 research+full 保 compare）。
 */
export function scoreTrust(sig: TrustSignals): TrustResult {
  const reasons: string[] = []
  let score = 100
  const paths = Array.isArray(sig.relPaths) ? sig.relPaths.filter((p) => typeof p === 'string' && p.trim()) : []
  const core = paths.some((p) => touchesCorePath(p, sig.coreSegments))
  const ui = paths.some((p) => isBaselinePath(p, sig.uiDirs))
  const dep = sig.touchesDependency === true || paths.some(touchesDependencyPath)

  if (core) {
    score -= 30
    reasons.push('改核心目录 -30')
  }
  if (ui) {
    score -= 15
    reasons.push('改界面基线 -15')
  }
  if (dep) {
    score -= 25
    reasons.push('可能新增依赖 -25')
  }
  if (sig.bigChange === true || paths.length >= 4) {
    score -= 20
    reasons.push('单次改动大 -20')
  } else if (paths.length >= 1) {
    score -= 10
    reasons.push('小改(1-3 文件) -10')
  }
  if (sig.modelTrust === 'low') {
    score -= 30
    reasons.push('弱模型(low) -30')
  } else if (sig.modelTrust === 'mid') {
    score -= 15
    reasons.push('中等模型(mid) -15')
  }
  const rework = Math.max(0, Math.min(3, Math.floor(sig.reworkCount || 0)))
  if (rework > 0) {
    score -= rework * 10
    reasons.push(`返工 ${rework} 项 -${rework * 10}`)
  }
  score = Math.max(0, Math.min(100, score))

  const weak = sig.modelTrust === 'low'
  /* 三条件同时（#130 修正）：核心目录 + 弱模型 + 近期返工。缺一都只按分数走 research / pass。 */
  const hardRedline = core && weak && rework > 0
  const approval = sig.approval ?? 'assisted'

  let decision: TrustResult['decision']
  let intensity: BriefIntensity
  if (approval === 'auto') {
    /* 自动：除硬红线外几乎全放（阈值抬到几乎全 pass）。 */
    decision = hardRedline ? 'ask' : 'pass'
    intensity = hardRedline ? 'full' : 'none'
  } else if (score >= TRUST_PASS) {
    decision = 'pass'
    intensity = 'none'
  } else if (score >= TRUST_RESEARCH) {
    decision = 'research'
    intensity = score >= TRUST_LIGHT ? 'light' : 'full'
  } else {
    decision = 'ask'
    intensity = 'full'
  }

  if (hardRedline) {
    decision = 'ask'
    intensity = 'full'
    reasons.push('硬红线：核心目录 + 弱模型 + 近期返工 → 直接找人')
  }
  /* 界面路径否决 pass：#131 拍板「改界面路径即升 full」，最低 research 且强度至少 full（保 compare）。 */
  if (ui && decision === 'pass') {
    decision = 'research'
    intensity = 'full'
    reasons.push('界面路径否决 pass → 最低 research（full 保 compare）')
  } else if (ui && intensity !== 'full') {
    intensity = 'full'
  }

  return { score, decision, intensity, reasons, hardRedline }
}

function freshTaskFields(): Pick<
  GuardState,
  'briefValidated' | 'brief' | 'exempt' | 'asked' | 'firstWriteDone' | 'newItemsConfirmed'
> {
  return { briefValidated: false, brief: undefined, exempt: false, asked: false, firstWriteDone: false, newItemsConfirmed: [] }
}

function stateOf(sessionId: string, turnId: string, taskId?: string): GuardState {
  const tid = resolveTaskId(sessionId, taskId)
  let st = states.get(sessionId)
  if (!st) {
    st = { turnId, taskId: tid, ...freshTaskFields(), commitApproved: new Set<CommitBucket>() }
    states.set(sessionId, st)
    return st
  }
  /* 只有换 taskId（新任务）才清任务内字段；换 turnId 但同任务不清（跨轮放行）。commitApproved 会话级，从不清。 */
  if (st.taskId !== tid) {
    st.taskId = tid
    Object.assign(st, freshTaskFields())
  }
  st.turnId = turnId
  return st
}

/**
 * 「用户显式开新任务」的打断入口（预留，未接线）：清掉本会话当前任务内的放行状态，下一轮写会重新过门。
 * `commitApproved` 保留（会话级）。看板认领卡切换 / 用户明确说「这是新任务」时调它即可。
 */
export function startNewTask(sessionId: string): void {
  const st = states.get(sessionId)
  if (st) Object.assign(st, freshTaskFields())
  /* #133：开新任务（换卡/重认领）→ 清掉本会话组的放行令牌，成员不再继承上一批次的调研结论。 */
  clearGroupPass(sessionId)
  clearTaskPass(sessionId)
}

/** 删会话时清状态（与 `clearProvenance` 同一处调）。 */
export function clearGuard(sessionId: string): void {
  states.delete(sessionId)
  clearGroupPass(sessionId)
  clearTaskPass(sessionId)
}

/** `knowledge_brief` 校验通过后登记。 */
export function noteBriefValidated(sessionId: string, turnId: string, brief: ResearchBrief): void {
  const st = stateOf(sessionId, turnId)
  st.briefValidated = true
  st.brief = brief
  /* #133：主对话（会话组根）调研通过 → 给会话组挂放行令牌，成员写门 research 段可继承。 */
  noteGroupPassed(sessionId)
  /* 同上：口径一致的「已放行任务」，按当前任务批次登记。 */
  noteTaskPassed(sessionId, st.taskId)
}

/** 本轮通过校验的简报（没有则 undefined）。 */
export function getValidatedBrief(sessionId: string, turnId: string): ResearchBrief | undefined {
  const st = stateOf(sessionId, turnId)
  return st.briefValidated ? st.brief : undefined
}

/** `ask_user` 拿到答复（非取消）后登记：本轮用户确实拍过板。 */
export function noteAsked(sessionId: string, turnId: string): void {
  stateOf(sessionId, turnId).asked = true
}

/** 本轮调过 `ask_user` 且用户已答。 */
export function wasAsked(sessionId: string, turnId: string): boolean {
  return stateOf(sessionId, turnId).asked
}

// ── 遥测（#110 才实现落盘，这里只留接口与 kind） ─────────────────────────────

export type GuardEventKind =
  | 'gate-block'
  | 'gate-exempt'
  | 'gate-pass'
  | 'baseline-block'
  | 'baseline-confirm'
  | 'plan-reject'
  | 'review-round'
  | 'review-limit'
  | 'commit-ask'
  | 'commit-approve'
  | 'commit-deny'
  | 'gatekeeper'

export interface GuardEvent {
  at: number
  sessionId: string
  turnId?: string
  kind: GuardEventKind
  detail?: string
}

/**
 * 遥测接口点（#110 再实现写本地 jsonl）。一期**空实现**：`kind` 与字段在本卡定死，
 * 调用点已经全部接上，#110 只改这一个函数体、不动调用方。
 */
export function recordGuardEvent(_event: GuardEvent): void {
  /* #110：写 ~/.deva-plus/data/guard-events/<date>.jsonl */
}

// ── 灰区 Gatekeeper（#130 第 5 条） ──────────────────────────────────────────

/** 灰区评审的结论（与 `subagents.ts` 的 Gatekeeper 提示词三态一致）。 */
export type GatekeeperDecision = 'pass' | 'research' | 'ask'

/** 评审结果：成功带三态与理由；失败带可读错误（`error`），调用方按「只记不拦」继续。 */
export interface GatekeeperOutcome {
  ok: boolean
  decision?: GatekeeperDecision
  reasons?: string[]
  /** 失败时的可读原因（超时 / 模型未配置 / 调用失败 / 输出无法解析）。 */
  error?: string
  /** 实际用的模型引用（`providerId:modelId`；回落父轮时为父轮的引用）。 */
  modelRef?: string
  /** 是否换了模型（默认要求换模型类；没配 / 解析不到 → 回落父轮并提示）。 */
  switched: boolean
  /** 是否回落父轮。 */
  fallback: boolean
  /** 给用户/日志看的一行提示（如「未配置评审模型，已回落父轮」）。 */
  note?: string
}

/**
 * Gatekeeper 执行器：由 `subagents.ts` 侧注入（避免 quality-guard ↔ subagent-run 互相 import 成环）。
 * 入参是 reasoning-blind 的文本包（用户消息 + 工具调用名与参数 + 溯源摘要），返回三态结论。
 */
export type GatekeeperRunner = (input: {
  sessionId: string
  turnId: string
  /** 评审用的模型引用（`providerId:modelId`）：已按 `antiHandroll.gatekeeperModel` 解析过；没配为 undefined。 */
  modelRef?: string
  /** 父轮模型（回落时用）。 */
  parentModel: ChatModelConfig
  /** reasoning-blind 的评审包。 */
  brief: string
  /** 超时毫秒（默认 GATEKEEPER_TIMEOUT_MS）。 */
  timeoutMs: number
}) => Promise<{ decision?: GatekeeperDecision; reasons?: string[]; error?: string }>

let gatekeeperRunner: GatekeeperRunner | null = null

/** 注入 Gatekeeper 执行器（`subagents.ts` 模块初始化时调一次）。 */
export function setGatekeeperRunner(runner: GatekeeperRunner): void {
  gatekeeperRunner = runner
}

/** 灰区评审超时（毫秒）：超时按失败处理、只记不拦，主会话不卡住。 */
export const GATEKEEPER_TIMEOUT_MS = 30 * 1000

/**
 * 是否该调 Gatekeeper（#130 第 5 条）：只在**信任分落灰区 / 信号边界或冲突**时调，不是每次写都调。
 * 判据（纯函数）：
 *  - 分数落在阈值边界附近（±GATEKEEPER_BAND 内，阈值 70 / 40）；
 *  - 或信号冲突：模型强度 high 但改核心 / 弱模型但只改文档 / 返工 > 0 但分数仍高；
 *  - 或判 `ask`（含硬红线）——人已经要被问，多一个独立信号值得记。
 * 简单直白（score 明显高、无冲突）不调。
 */
const GATEKEEPER_BAND = 12

export function shouldAskGatekeeper(trust: TrustResult, sig: { core: boolean; weak: boolean; rework: number }): boolean {
  if (trust.decision === 'ask') return true
  const near = (t: number): boolean => Math.abs(trust.score - t) <= GATEKEEPER_BAND
  if (near(TRUST_PASS) || near(TRUST_RESEARCH)) return true
  /* 信号冲突：弱模型但改动很轻（不碰核心、无返工）→ 分数可能仍高，评审独立看一眼。 */
  if (sig.weak && !sig.core && sig.rework === 0 && trust.decision !== 'pass') return true
  /* 返工 > 0 但分数仍过阈值 → 冲突（近期返工却没扣到底），评审看一眼。 */
  if (sig.rework > 0 && trust.decision === 'pass') return true
  return false
}

/**
 * 调一次 Gatekeeper（#130 第 5 条）——**灰度：只记不拦**。返回值只用于遥测 / 日志，不影响写门判定。
 *
 * - 模型：`antiHandroll.gatekeeperModel`（`providerId:modelId`）经 `resolveModelRefOrNull` 解析；
 *   没配 / 解析不到 → **回落父轮模型**并在 note 里提示（默认要求换模型类，换不了就明说）。
 * - 超时 / 未配置 / 调用失败 / 输出解析不了 → 返回 `ok:false` 与可读 `error`，**不抛、不卡主会话**。
 * - 输入是 reasoning-blind 的文本包（调用方拼好）：只含用户消息 + 工具调用名与参数 + 溯源摘要。
 */
export async function runGatekeeper(input: {
  sessionId: string
  turnId: string
  parentModel: ChatModelConfig
  brief: string
  /** 调用方给的超时（判据可传短值）；缺省 GATEKEEPER_TIMEOUT_MS。 */
  timeoutMs?: number
}): Promise<GatekeeperOutcome> {
  const parentRef = `${input.parentModel.providerId}:${input.parentModel.model}`
  const wanted = readGatekeeperModel()
  let modelRef: string | undefined
  let note: string | undefined
  let fallback = true
  if (!wanted) {
    note = '未配置灰区评审模型（antiHandroll.gatekeeperModel），已回落父轮模型'
  } else {
    const resolved = resolveGatekeeperModelRef(wanted)
    if (!resolved) {
      note = `配置的灰区评审模型「${wanted}」不可用（未找到或未启用），已回落父轮模型`
    } else {
      modelRef = resolved
      fallback = resolved === parentRef
      if (fallback) note = '配置的灰区评审模型与父轮相同（未换模型）'
    }
  }
  if (!gatekeeperRunner) {
    return {
      ok: false,
      error: '灰区评审执行器未注入（Gatekeeper 未接线）',
      modelRef: modelRef ?? parentRef,
      switched: false,
      fallback,
      note
    }
  }
  const timeoutMs = input.timeoutMs && input.timeoutMs > 0 ? input.timeoutMs : GATEKEEPER_TIMEOUT_MS
  try {
    const r = await withTimeout(
      gatekeeperRunner({
        sessionId: input.sessionId,
        turnId: input.turnId,
        modelRef,
        parentModel: input.parentModel,
        brief: input.brief,
        timeoutMs
      }),
      timeoutMs
    )
    if (!r || r.error) {
      return {
        ok: false,
        error: r?.error || '灰区评审没有返回结论',
        modelRef: modelRef ?? parentRef,
        switched: !!modelRef && !fallback,
        fallback,
        note
      }
    }
    return {
      ok: true,
      decision: r.decision,
      reasons: r.reasons ?? [],
      modelRef: modelRef ?? parentRef,
      switched: !!modelRef && !fallback,
      fallback,
      note
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return {
      ok: false,
      error: msg === 'GATEKEEPER_TIMEOUT' ? `灰区评审超时（${timeoutMs}ms），已放弃` : `灰区评审失败：${msg}`,
      modelRef: modelRef ?? parentRef,
      switched: !!modelRef && !fallback,
      fallback,
      note
    }
  }
}

/** 超时包装：超时 reject 一个带标记的错误（外层转成可读文案）。 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((res, rej) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      rej(new Error('GATEKEEPER_TIMEOUT'))
    }, ms)
    p.then(
      (v) => {
        if (done) return
        done = true
        clearTimeout(timer)
        res(v)
      },
      (e) => {
        if (done) return
        done = true
        clearTimeout(timer)
        rej(e)
      }
    )
  })
}

/**
 * 解析 `antiHandroll.gatekeeperModel` 引用：交给 `model-resolve` 的 `resolveModelRefOrNull`（由调用方注入，
 * 避免 quality-guard 直接 import model-resolve → 可能成环）。注入缺省时视为「不可用」。
 * 返回值 = 规范化后的 `providerId:modelId`（与父轮引用同形，便于比较是否真换了模型）。
 */
let gatekeeperModelResolver: ((ref: string) => string | null) | null = null

/** 注入模型引用解析器（`subagents.ts` 初始化时调；返回规范化的 `providerId:modelId` 或 null）。 */
export function setGatekeeperModelResolver(resolver: (ref: string) => string | null): void {
  gatekeeperModelResolver = resolver
}

function resolveGatekeeperModelRef(ref: string): string | null {
  try {
    return gatekeeperModelResolver ? gatekeeperModelResolver(ref) : null
  } catch {
    return null
  }
}

// ── 基线目录（改界面任务判定） ────────────────────────────────────────────────

/** 默认的界面基线目录（路径段匹配）：唯一一份在 `shared/research-brief.ts`（生成器也用）。 */
export const DEFAULT_BASELINE_DIRS: readonly string[] = DEFAULT_UI_BASELINE_DIRS

/*
 * 工作区目录探测（#166）：默认目录不再写死 Deva 本仓的目录名。读盘信号 → 纯函数选目录（`detectUiBaselineDirs`
 * / `detectCoreSegments` 在 `shared/research-brief.ts`）。探测误判代价是「少拦一道」而非「误拦」（antiHandroll
 * 缺省 off，见 #165）：探测不出就回落历史默认，宁可漏判也不乱报。
 */

/** 探目录时跳过的重目录（`node_modules` 等不承载界面/核心源码）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'out', 'build', '.next', '.nuxt', 'coverage', '.cache', '.turbo'])
/** 目录扫描深度上限：`apps/desktop/src/main` 这类到第 5 段，取 6 留余量；再深意义不大、代价变大。 */
const SCAN_DEPTH = 6
/** 探测结果缓存（按根 + 60s TTL）：写门每次写都调，避免反复扫树；工作区变化慢，60s 足够。 */
const signalsCache = new Map<string, { at: number; sig: WorkspaceSignals }>()

/** 读工作区信号：package.json 依赖 + 前端配置 + 目录树（限深、跳过重目录与符号链接）。读失败一律当作空信号。 */
function workspaceSignals(root: string | null): WorkspaceSignals {
  const empty: WorkspaceSignals = { dirs: [], deps: [], configFiles: [] }
  if (!root) return empty
  const cached = signalsCache.get(root)
  if (cached && Date.now() - cached.at < 60_000) return cached.sig
  const sig: WorkspaceSignals = { dirs: [], deps: [], configFiles: [] }
  try {
    try {
      const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as Record<string, unknown>
      for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
        const o = pkg?.[key]
        if (o && typeof o === 'object') for (const name of Object.keys(o as Record<string, unknown>)) sig.deps.push(name)
      }
    } catch {
      /* 无 package.json / 解析失败：没有依赖信号 */
    }
    try {
      for (const name of readdirSync(root)) if (/^(vite|next|nuxt|svelte|astro)\.config\./.test(name)) sig.configFiles.push(name)
    } catch {
      /* 读根目录失败：没有配置文件信号 */
    }
    const walk = (base: string, prefix: string, depth: number): void => {
      if (depth > SCAN_DEPTH) return
      let entries: Dirent[]
      try {
        entries = readdirSync(base, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue
        if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
        const rel = prefix ? `${prefix}/${e.name}` : e.name
        sig.dirs.push(rel)
        walk(resolve(base, e.name), rel, depth + 1)
      }
    }
    walk(root, '', 1)
  } catch {
    /* 任何意外的 fs 错误都当作空信号（宁可漏判） */
  }
  signalsCache.set(root, { at: Date.now(), sig })
  return sig
}

/** 配置里的字符串目录表（去空白、去首尾斜杠、反斜杠转正），空 / 非法返回 undefined。 */
function configDirList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const list = raw
    .map((d) => (typeof d === 'string' ? d.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : ''))
    .filter((d) => d.length > 0)
  return list.length ? list : undefined
}

/** 读 `antiHandroll` 段（读配置失败返回 undefined，各取用点各自回落）。 */
function antiHandrollConfig(): Record<string, unknown> | undefined {
  try {
    const raw = getConfig().antiHandroll
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析界面基线目录（#166）：配置 `antiHandroll.baselineDirs` 优先 → 否则按工作区探测 →
 * 探测为空回落历史默认 `DEFAULT_BASELINE_DIRS`。传 `null` 根（无工作区上下文）时等于「只读配置 + 回落默认」。
 */
export function resolveBaselineDirs(root: string | null): string[] {
  const cfg = configDirList(antiHandrollConfig()?.baselineDirs)
  if (cfg) return cfg
  const detected = detectUiBaselineDirs(workspaceSignals(root))
  return detected.length ? detected : [...DEFAULT_BASELINE_DIRS]
}

/** 解析核心目录（#166）：配置 `antiHandroll.coreSegments` 优先 → 探测 → 探测为空回落历史默认。 */
export function resolveCoreSegments(root: string | null): string[] {
  const cfg = configDirList(antiHandrollConfig()?.coreSegments)
  if (cfg) return cfg
  const detected = detectCoreSegments(workspaceSignals(root))
  return detected.length ? detected : [...DEFAULT_CORE_SEGMENTS]
}

function baselineDirs(): string[] {
  return resolveBaselineDirs(null)
}

/**
 * 相对路径是否落在界面基线目录里。**按路径段匹配**，不是子串：
 * `apps/desktop/src/renderer/src/x.tsx` 真、`docs/renderer.md` 假。
 * `dirs` 缺省时用「配置 + 历史默认」这一份（写门会传入按工作区探测的结果，见 #166）。
 */
export function isBaselinePath(relPath: string, dirs?: string[]): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  if (!norm) return false
  const segs = norm.split('/')
  for (const d of dirs ?? baselineDirs()) {
    const want = d.split('/')
    if (want.length === 1) {
      if (segs.includes(want[0])) return true
    } else {
      for (let i = 0; i + want.length <= segs.length; i++) {
        if (want.every((w, j) => segs[i + j] === w)) return true
      }
    }
  }
  return false
}

function coreSegments(): string[] {
  return resolveCoreSegments(null)
}

/**
 * 相对路径是否落在核心目录（命中即 -30，见 `scoreTrust`），按路径段匹配。
 * `segments` 缺省时用「配置 + 历史默认」；写门传入按工作区探测的结果（#166）。
 */
export function touchesCorePath(relPath: string, segments?: string[]): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  if (!norm) return false
  const set = new Set(segments ?? coreSegments())
  return norm.split('/').some((seg) => set.has(seg))
}

/** 依赖清单文件名（#130 问题大小信号）：改这些 = 可能加依赖 -25。 */
const DEPENDENCY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'npm-shrinkwrap.json',
  'pnpm-workspace.yaml'
])

/** 相对路径是否指向依赖清单（可能新增依赖）。 */
export function touchesDependencyPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/')
  const base = norm.split('/').pop() ?? ''
  return DEPENDENCY_FILES.has(base)
}

/** 把工具入参里的 `path` 解析成绝对路径；没有 path 返回 null。 */
function targetAbsPath(args: unknown, baseDir: string | null): string | null {
  const p = args && typeof args === 'object' ? (args as { path?: unknown }).path : undefined
  if (typeof p !== 'string' || !p.trim()) return null
  return baseDir ? resolve(baseDir, p.trim()) : resolve(p.trim())
}

/** 绝对路径转「相对 workspaceRoot 的 POSIX 路径」；不在根内（或没根）就用绝对路径本身。 */
function relForBaseline(abs: string, workspaceRoot: string | null): string {
  if (workspaceRoot) {
    const rel = relative(resolve(workspaceRoot), abs)
    if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) return rel.replace(/\\/g, '/')
  }
  return abs.replace(/\\/g, '/')
}

// ── 写前拦截（前置条件检查 + 基线对照） ──────────────────────────────────────

/** 出确认卡用的提问函数（`agent-loop.ts` 传 `askUser` 的闭包）。返回 `null` = 用户取消。 */
export interface GuardAsk {
  (questions: AskQuestion[]): Promise<string[] | null>
}

/** 拦下/放行时交回 agent-loop 的形状（与 `LoopToolOutcome` 对齐）。 */
export interface GuardOutcome {
  content: string
  summary: string
  isError: boolean
}

export interface WriteGateInput {
  sessionId: string
  turnId: string
  /** 任务批次 id（可选）：看板认领卡 id 等；不传则「本会话同一任务」。见 `resolveTaskId`。 */
  taskId?: string
  toolName: string
  args: unknown
  workspaceRoot: string | null
  baseDir: string | null
  /** 子轮深度（> 0 = 子智能体的写入，不拦：写入归父轮任务，父轮本身要过门）。 */
  depth?: number
  /** 是否交互式（`false` = 定时任务等无人值守，不拦：没有用户在场出确认卡）。 */
  interactive?: boolean
  /** 当前模型 provider id（#130 信任分的「模型强度」信号；缺省 → modelTrust 回落 mid）。 */
  providerId?: string
  /** 当前模型 id（同上，与 providerId 组合查 `antiHandroll.modelTrust`）。 */
  modelId?: string
  /** 用户最近一条消息的原文（灰区 Gatekeeper 的 reasoning-blind 输入用；缺省 → 评审包不带用户消息）。 */
  userText?: string
  ask: GuardAsk
}

type BaselineGap = { kind: 'missing' } | { kind: 'unconfirmed'; items: string[] } | null

function baselineGapOf(brief: ResearchBrief): BaselineGap {
  const c = brief.compare
  if (!c) return { kind: 'missing' }
  if (!Array.isArray(c.baseline) || c.baseline.length === 0) {
    /* 本机无基线：显式声明 noBaseline，或简报里已有带引用的 reuse 证据 → 不再强求 compare.baseline
       （改界面 + 本地检索零命中曾是死路，见 #205 / #207）。其余情况照旧按 missing 拦。 */
    if (c.noBaseline === true) return null
    const hasReuseRef = (Array.isArray(brief.reuse) ? brief.reuse : []).some(
      (r) => typeof r?.ref === 'string' && r.ref.trim().length > 0
    )
    if (hasReuseRef) return null
    return { kind: 'missing' }
  }
  const pending = (Array.isArray(c.add) ? c.add : [])
    .filter((x) => x && x.inBaseline === false && x.confirmed !== true)
    .map((x) => String(x.text ?? '').trim())
    .filter((x) => x.length > 0)
  if (pending.length) return { kind: 'unconfirmed', items: pending }
  return null
}

function deny(content: string, summary: string): GuardOutcome {
  return { content, summary, isError: true }
}

/** 回填清单（写门 / 决策门指路文案共用，#151 起含 reframe/sharpen 四项）。 */
const BRIEF_FILLBACK_HINT =
  'rejected / selfBuild / outOfScope / acceptance / restatement（用术语重写后的需求）/ externalAcceptance（外部可验证的验收：测试 / 命令 / 观察）/ ' +
  'terms（每条四要素 plain + quote + sourceRef + askFor；自造词免 sourceRef，须本轮 ask_user 拍板）/ ' +
  '有歧义先列 2–3 个候选再 ask_user（问过填 clarifications）/ compare…'

/** 强度档 → 一句话说明（#151：light 起也要 restatement + externalAcceptance）。 */
function briefIntensityHint(intensity: BriefIntensity): string {
  return intensity === 'light'
    ? 'light：至少 rejected + acceptance + restatement + externalAcceptance'
    : intensity === 'full'
      ? 'full：全套（含 terms 四要素与可核 sourceRef（自造词免 sourceRef，须本轮 ask_user 拍板）、改界面 compare）'
      : 'none：只需 query'
}

const EXEMPT_NOTE = '用户已豁免本轮的前置条件检查，请重新调用刚才的工具。'

/** 写门 / 决策门的前导（两门共用）：放行条件 + 本轮状态 + 事件记录器。 */
interface GatePreamble {
  sessionId: string
  st: GuardState
  ev: (kind: GuardEventKind, detail?: string) => void
  approval: ApprovalMode
  /** 本会话是不是成员组的根（主对话）；成员会话为 false。 */
  isRoot: boolean
}

/**
 * 写门（`checkWriteGate`）与决策门（`checkDecisionGate`）共同的前导：
 * 子轮 / 定时任务不拦（方案 §2.1）、`level === 'off'`、`approval === 'off'` 一律放行（返回 null），
 * 否则给出本轮状态 `st`、事件记录器 `ev`、审批模式与是否根会话。
 */
function gatePreamble(input: {
  sessionId: string
  turnId: string
  taskId?: string
  depth?: number
  interactive?: boolean
}): GatePreamble | null {
  const { sessionId, turnId } = input
  if ((input.depth ?? 0) > 0 || input.interactive === false) return null
  if (readGuardLevel() === 'off') return null
  const approval = readApprovalMode()
  if (approval === 'off') return null
  const st = stateOf(sessionId, turnId, input.taskId)
  const ev = (kind: GuardEventKind, detail?: string): void =>
    recordGuardEvent({ at: Date.now(), sessionId, turnId, kind, detail })
  return { sessionId, st, ev, approval, isRoot: groupRootOf(sessionId) === sessionId }
}

/**
 * 写类工具（`write_file` / `edit_file`）的写前拦截。返回 `null` = 放行（落回原工具执行）。
 *
 * 判定顺序见方案 §2.3：`off` 放行 → 本轮已放过写放行 → 简报已通过 / 已豁免（改界面路径再过基线对照）
 * → 否则出确认卡（复用 `ask_user`）。
 */
export async function checkWriteGate(input: WriteGateInput): Promise<GuardOutcome | null> {
  const { toolName } = input
  /* 子轮与定时任务不拦（方案 §2.1）：没有用户在场出确认卡。 */
  const pre = gatePreamble(input)
  if (!pre) return null
  const { st, ev, approval } = pre

  const abs = targetAbsPath(input.args, input.baseDir)
  const rel = abs ? relForBaseline(abs, input.workspaceRoot) : ''
  const uiDirs = resolveBaselineDirs(input.workspaceRoot)
  const ui = rel ? isBaselinePath(rel, uiDirs) : false

  /* assisted / auto：信任分驱动（不沿用「本轮第一次后一律放行」）。 */
  if (approval !== 'manual') return runAssistedWriteGate(input, st, ev, rel, ui)

  /* ── manual：现状沿用（本轮已放过写 → 直接放行）。 ── */
  if (st.firstWriteDone) return null

  /* 简报已通过校验：放行前先过基线对照（改界面路径时）。 */
  if (st.briefValidated && st.brief) {
    const blocked = await checkBaselineForBrief(input, st, rel, ui, briefIntensityOf(st.brief.tier, ui), ev)
    if (blocked) return blocked
    st.firstWriteDone = true
    ev('gate-pass', toolName)
    return null
  }

  if (st.exempt) {
    st.firstWriteDone = true
    ev('gate-pass', `${toolName}：豁免`)
    return null
  }

  /* 没有通过校验的简报：出确认卡（复用 ask_user，阻塞等用户选）。 */
  ev('gate-block', `${toolName} → ${rel || '（无 path）'}`)
  const answers = await input.ask([
    {
      question: '本轮要写文件，但还没有通过校验的上下文简报。怎么处理？',
      options: [{ label: '先做调研（推荐）' }, { label: '本次豁免' }],
      multi: false,
      required: true
    }
  ])
  if (answers === null) {
    return deny('用户取消了本次写入（没有豁免）。请先用 knowledge_brief 出上下文简报并通过校验再写。', '用户取消')
  }
  const a = (answers[0] ?? '').trim()
  if (a.includes('豁免')) {
    st.exempt = true
    ev('gate-exempt', toolName)
    return deny(EXEMPT_NOTE, '用户已豁免本轮')
  }
  return deny(
    `用户选择先做调研：请先调 \`knowledge_brief\` 出上下文简报，按提示回填字段（${BRIEF_FILLBACK_HINT}），校验通过后再写文件。`,
    '需先做上下文简报'
  )
}

/** 单次写入内容的「改动大」阈值（#130 问题大小信号；单文件写按内容字符 / 行数估算）。 */
const BIG_WRITE_CHARS = 8000
const BIG_WRITE_LINES = 200

/** 单次写类调用（`write_file` / `edit_file`）的内容是否偏大。 */
function isBigWrite(args: unknown): boolean {
  if (!args || typeof args !== 'object') return false
  const a = args as Record<string, unknown>
  let text = ''
  if (typeof a.content === 'string') text = a.content
  else if (typeof a.new_string === 'string') text = a.new_string
  else if (Array.isArray(a.edits)) {
    text = a.edits
      .map((e) => (e && typeof e === 'object' ? String((e as { new_string?: unknown }).new_string ?? '') : ''))
      .join('\n')
  }
  if (!text) return false
  if (text.length >= BIG_WRITE_CHARS) return true
  let lines = 1
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++
  return lines >= BIG_WRITE_LINES
}

/**
 * 简报已通过后的「基线对照」（改界面路径时）：`full` 强度 + 界面路径才查 `compare`。
 * 返回非 null = 被拦（缺 compare / 新增项未确认）；`null` = 通过。manual 与 assisted 共用同一份。
 */
async function checkBaselineForBrief(
  input: WriteGateInput,
  st: GuardState,
  rel: string,
  ui: boolean,
  intensity: BriefIntensity,
  ev: (kind: GuardEventKind, detail?: string) => void
): Promise<GuardOutcome | null> {
  const { sessionId, toolName } = input
  const brief = st.brief
  if (!brief) return null
  if (!(intensity === 'full' && ui)) return null
  const gap = baselineGapOf(brief)
  if (gap && gap.kind === 'missing') {
    ev('baseline-block', `缺 compare：${rel}`)
    const answers = await input.ask([
      {
        question: `这次要改界面路径（${rel}），但本轮简报缺基线对照（compare：baseline / current / add）。怎么处理？`,
        options: [{ label: '先补简报（推荐）' }, { label: '本次豁免' }],
        multi: false,
        required: true
      }
    ])
    if (answers === null) return deny('用户取消了本次写入（没有豁免）。请先用 knowledge_brief 补基线对照并通过校验再写。', '用户取消')
    const a = (answers[0] ?? '').trim()
    if (a.includes('豁免')) {
      st.exempt = true
      ev('gate-exempt', `${toolName}：缺基线对照`)
      return deny(EXEMPT_NOTE, '用户已豁免本轮')
    }
    return deny(
      '缺基线对照：改界面任务（renderer/ / mobile/）的简报必须带 compare（baseline 带引用、current 现状、add 要加什么）。请重新调用 knowledge_brief 回填 compare 并通过校验后再写。',
      '缺基线对照'
    )
  }
  if (gap && gap.kind === 'unconfirmed') {
    ev('baseline-block', `未确认新增项：${gap.items.join('、')}`)
    const answers = await input.ask(
      gap.items.map((text) => ({
        question: `「${text}」是基线里没有的新增项，确认要加吗？`,
        options: [{ label: '确认要加' }, { label: '不加了' }],
        multi: false,
        required: true
      }))
    )
    if (answers === null) return deny('用户取消了本次写入（没有确认新增项）。', '用户取消')
    const confirmed: string[] = []
    const rejected: string[] = []
    gap.items.forEach((text, i) => {
      const a = (answers[i] ?? '').trim()
      if (a.includes('确认')) confirmed.push(text)
      else rejected.push(text)
    })
    if (rejected.length) {
      return deny(
        `用户没有确认这些新增项：${rejected.join('、')}。请把它们从 compare.add 里去掉（或改成基线里已有的做法），重新提交简报（knowledge_brief 回填 compare）并通过校验后再写。`,
        '新增项未获确认'
      )
    }
    st.newItemsConfirmed.push(...confirmed)
    ev('baseline-confirm', confirmed.join('、'))
    /* 确认结果写回简报文件（简报是落盘的，state 只做本轮放行）。 */
    if (brief.compare) {
      for (const item of brief.compare.add) {
        if (item.inBaseline === false && confirmed.includes(String(item.text ?? '').trim())) item.confirmed = true
      }
      try {
        saveBrief(sessionId, brief)
      } catch {
        /* 写盘失败不影响本轮放行 */
      }
    }
  }
  return null
}

/**
 * assisted / auto 档的写门（#130 B/C）：按 `scoreTrust` 三态分叉。
 *  - `pass`：静默放行；
 *  - `research`：要求先出简报（强度按分数，界面路径保底 full）；
 *  - `ask`：出确认卡找人（含硬红线）。
 * 关键：`firstWriteDone` **只对非硬信号**短路——核心目录 / 新依赖每次写都单独判，防「先小改后动核心」溜过。
 */
async function runAssistedWriteGate(
  input: WriteGateInput,
  st: GuardState,
  ev: (kind: GuardEventKind, detail?: string) => void,
  rel: string,
  ui: boolean
): Promise<GuardOutcome | null> {
  const { sessionId, toolName } = input
  const uiDirs = resolveBaselineDirs(input.workspaceRoot)
  const coreSegments = resolveCoreSegments(input.workspaceRoot)
  const core = rel ? touchesCorePath(rel, coreSegments) : false
  const dep = rel ? touchesDependencyPath(rel) : false
  const trust = scoreTrust({
    relPaths: rel ? [rel] : [],
    touchesDependency: dep,
    bigChange: isBigWrite(input.args),
    modelTrust: readModelTrust(input.providerId ?? '', input.modelId ?? ''),
    reworkCount: guardReworkCount(sessionId),
    approval: readApprovalMode(),
    uiDirs,
    coreSegments
  })
  st.trustScore = trust.score
  st.decision = trust.decision
  /* 灰区 Gatekeeper（#130 第 5 条）：只在灰区 / 信号边界或冲突时调；**灰度只记不拦**。 */
  maybeRunGatekeeper(input, st, rel, trust, core, dep)
  const isRoot = groupRootOf(sessionId) === sessionId
  const hardSignal = core || dep
  if (st.firstWriteDone && !hardSignal) return null

  /*
   * 同一 taskId 上已放行 / 已豁免的继承（#130 修正）：
   *  - 根会话在 assisted / auto 档按信任分判为 pass（或 research 但已做过调研）放行后，登记该任务批次已放行；
   *    成员会话在同一 taskId 上继承放行，不再每个成员任务各弹一张调研卡 / 确认卡（ask 含硬红线也继承——
   *    用户的放行是按任务批次给的，同一任务里不该再问一遍）。
   *  - 不同 taskId（换卡 / 新批次）不命中，仍各自独立判。
   *  - 根的豁免（`st.exempt`）不跨会话继承：豁免是「本轮这一张卡」的答复，由用户在确认卡里逐次给出。
   */
  if (isRoot && (trust.decision === 'pass' || (trust.decision === 'research' && st.briefValidated))) {
    noteTaskPassed(sessionId, st.taskId)
  }
  const inheritPass = !isRoot && hasTaskPass(sessionId, st.taskId)

  /*
   * 已豁免本轮（确认卡里选了「本次豁免」）：硬信号也放行。
   * **必须排在 ask 分支之前**：否则选完豁免重试时 `trust.decision === 'ask'` 先命中，
   * 又弹同一张卡，豁免在 ask 路径（含硬红线）永远没有出口。
   */
  if (st.exempt) {
    st.firstWriteDone = true
    ev('gate-pass', `${toolName}：豁免`)
    return null
  }

  /*
   * #133：成员会话继承主对话的调研结论——主对话（会话组根）已调研通过且令牌未过期时，成员写门的
   * research 段直接放行，不再各自出调研卡（消掉「N 成员 N 张卡」）。
   * **不绕过硬拒绝**：ask（含硬红线）不走这条，仍各判各的（见下一条分支）。
   */
  if (!isRoot && trust.decision !== 'ask' && hasGroupPass(sessionId)) {
    st.firstWriteDone = true
    ev('gate-pass', `${toolName}：成员继承主对话调研放行`)
    return null
  }

  /*
   * 简报已通过（#130 修正：ask 也有真出口）：
   * 用户选「先做调研」后模型调了 knowledge_brief 并通过校验 → 这里放行（ask 含硬红线同样走这条）。
   * **必须排在 ask 分支之前**：否则「先做调研」选项是个死循环——回来仍被 ask 拦，重复弹同一张卡。
   * 走之前照旧过基线对照（改界面路径缺 compare / 新增项未确认仍拦）。
   */
  if (st.briefValidated && st.brief) {
    const blocked = await checkBaselineForBrief(input, st, rel, ui, trust.intensity, ev)
    if (blocked) return blocked
    st.firstWriteDone = true
    if (isRoot) noteTaskPassed(sessionId, st.taskId)
    ev('gate-pass', `${toolName}：简报已通过(${trust.decision})`)
    return null
  }

  /*
   * 同一 taskId 上主对话已放行 → 成员继承（上面登记过）：research 段的成员不再各自出调研卡，
   * ask（含硬红线）同样继承。**不同 taskId 不命中**，仍各自独立判。
   * 必须排在 ask 分支之前（ask 的成员也继承——用户的放行按任务批次给）。
   */
  if (inheritPass) {
    st.firstWriteDone = true
    ev('gate-pass', `${toolName}：成员继承同任务放行（taskId=${st.taskId}）`)
    return null
  }

  /* ask（含硬红线）：出确认卡找人。简报已通过的上面已放行。 */
  if (trust.decision === 'ask') return askTrustCard(input, st, rel, trust, ev)

  if (trust.decision === 'pass') {
    st.firstWriteDone = true
    ev('gate-pass', `${toolName}：信任分放行 ${trust.score}`)
    return null
  }
  /*
   * #129 / #133 尾部分叉：
   *  - 根会话（主对话）：写前门降为兜底——research 段不再要求补简报、直接放行（调研主战场已在写决策节点）。
   *    但**界面路径仍要求基线对照**（#131）：改 renderer/mobile 没有 compare 的简报时仍拦，保住「改界面先看基线」。
   *  - 成员会话：未继承到主对话令牌时，research 段仍要求先做调研（保住「成员各自过门」的安全边界）；
   *    继承到令牌的在上面已放行。这样「N 成员 N 张卡」由继承消掉，而不是把成员的调研门整个拆掉。
   */
  if (!isRoot) {
    ev('gate-block', `${toolName} → ${rel || '（无 path）'} 需调研(${trust.intensity})（成员未继承令牌）`)
    return deny(
      `这次改动按信任分需要先做调研（${trust.reasons.join('；')}；分数 ${trust.score}）。` +
        `请先调 knowledge_brief 出上下文简报（强度 ${briefIntensityHint(trust.intensity)}），校验通过后再写文件。`,
      '需先做上下文简报'
    )
  }
  /* 界面路径兜底：即便写前门降级，改界面没有基线对照（compare）仍要拦（#131）。 */
  if (ui) {
    ev('baseline-block', `缺 compare（兜底）：${rel}`)
    const answers = await input.ask([
      {
        question: `这次要改界面路径（${rel}），但本轮还没有带基线对照（compare：baseline / current / add）的简报。怎么处理？`,
        options: [{ label: '先补简报（推荐）' }, { label: '本次豁免' }],
        multi: false,
        required: true
      }
    ])
    if (answers === null) return deny('用户取消了本次写入（没有豁免）。请先用 knowledge_brief 补基线对照并通过校验再写。', '用户取消')
    const a = (answers[0] ?? '').trim()
    if (a.includes('豁免')) {
      st.exempt = true
      ev('gate-exempt', `${toolName}：缺基线对照（兜底）`)
      return deny(EXEMPT_NOTE, '用户已豁免本轮')
    }
    return deny(
      '缺基线对照：改界面任务（renderer/ / mobile/）的简报必须带 compare（baseline 带引用、current 现状、add 要加什么）。请重新调用 knowledge_brief 回填 compare 并通过校验后再写。',
      '缺基线对照'
    )
  }
  st.firstWriteDone = true
  ev('gate-pass', `${toolName}：兜底放行（信任分 ${trust.score} ${trust.decision}）`)
  return null
}

/**
 * 灰区 Gatekeeper 的触发点（#130 第 5 条）：`shouldAskGatekeeper` 为真才调，**只记不拦**（灰度）。
 *
 * - 不 await（后台跑，不占写门时间）：写门本身不等评审结论，主会话不卡住；结果只写遥测 / 日志。
 * - 输入 reasoning-blind：由 `buildGatekeeperBrief` 拼（用户消息 + 工具调用名与参数 + 溯源摘要，**不含推理**）。
 * - 父轮模型来自 `input.providerId` + `input.modelId`；没给模型就不调（无法回落父轮）。
 */
function maybeRunGatekeeper(
  input: WriteGateInput,
  _st: GuardState,
  rel: string,
  trust: TrustResult,
  core: boolean,
  _dep: boolean
): void {
  try {
    const weak = readModelTrust(input.providerId ?? '', input.modelId ?? '') === 'low'
    const rework = guardReworkCount(input.sessionId)
    if (!shouldAskGatekeeper(trust, { core, weak, rework })) return
    const pid = (input.providerId ?? '').trim()
    const mid = (input.modelId ?? '').trim()
    if (!pid || !mid) return
    const parentModel: ChatModelConfig = {
      adapter: 'openai',
      providerId: pid,
      baseURL: '',
      model: mid
    }
    const brief = buildGatekeeperBrief({
      sessionId: input.sessionId,
      turnId: input.turnId,
      toolName: input.toolName,
      args: input.args,
      rel,
      trust,
      userText: input.userText
    })
    void runGatekeeper({
      sessionId: input.sessionId,
      turnId: input.turnId,
      parentModel,
      brief
    }).then((out) => {
      const detail = out.ok
        ? `灰区评审 ${out.decision ?? '?'}（${(out.reasons ?? []).join('；') || '无理由'}）` +
          `；模型 ${out.modelRef ?? '?'}${out.switched ? '（换模型）' : out.fallback ? '（回落父轮）' : ''}` +
          (out.note ? `；${out.note}` : '') +
          '；灰度只记不拦'
        : `灰区评审失败（只记不拦）：${out.error ?? '未知错误'}` + (out.note ? `；${out.note}` : '')
      recordGuardEvent({
        at: Date.now(),
        sessionId: input.sessionId,
        turnId: input.turnId,
        kind: 'gatekeeper',
        detail
      })
      try {
        console.warn(`[gatekeeper] ${input.sessionId} ${detail}`)
      } catch {
        /* 日志失败不影响 */
      }
    })
  } catch {
    /* 灰区评审任何异常都不影响写门（只记不拦） */
  }
}

/**
 * 拼 Gatekeeper 的 reasoning-blind 输入包：**只给可核实的事实**，不含模型推理 / 自述。
 * 内容：本次要写的工具名与参数摘要（路径、改动大小）、目标相对路径、信任分结论与理由、
 * 溯源摘要（本会话真实读过的来源计数），以及**当前用户消息**（由调用方传 `userText` 时附上）。
 */
export function buildGatekeeperBrief(input: {
  sessionId: string
  turnId: string
  toolName: string
  args: unknown
  rel: string
  trust: TrustResult
  /** 用户最近一条消息的原文（可选：没传时只给信号摘要）。 */
  userText?: string
}): string {
  const lines: string[] = []
  lines.push('【本次动作】')
  lines.push(`工具：${input.toolName}`)
  lines.push(`目标（相对工作区）：${input.rel || '（无 path）'}`)
  lines.push(`参数摘要：${summarizeArgsForGatekeeper(input.args)}`)
  lines.push('')
  lines.push('【信任分判定】')
  lines.push(`结论：${input.trust.decision}（分数 ${input.trust.score}）`)
  lines.push(`理由：${input.trust.reasons.join('；') || '（无）'}`)
  lines.push('')
  lines.push('【溯源摘要】')
  lines.push(provenanceDigest(input.sessionId))
  if (input.userText && input.userText.trim()) {
    lines.push('')
    lines.push('【用户最近一条消息】')
    lines.push(input.userText.trim())
  }
  return lines.join('\n')
}

/** 工具入参摘要（只留参数名与短值；不贴整份文件内容，避免把评审上下文撑爆）。 */
/**
 * reasoning-blind：工具入参里形如推理 / 自述的字段一律不进评审包（字段名含 thinking / reasoning /
 * thought / analysis / rationale / selfReflection 等）。模型自己写的推理就是评审要独立判断的东西，
 * 拿它当真值送过去等于提前把结论喂给评审者（#130 第 5 条要求 reasoning-blind）。
 */
const REASONING_ARG_KEYS = /thinking|reasoning|thought|analysis|rationale|reflect|self[-_]?\w*note|commentary/i

function summarizeArgsForGatekeeper(args: unknown): string {
  if (!args || typeof args !== 'object') return '（无）'
  const a = args as Record<string, unknown>
  const parts: string[] = []
  for (const k of Object.keys(a)) {
    if (REASONING_ARG_KEYS.test(k)) continue
    const v = a[k]
    if (typeof v === 'string') {
      const s = v.length > 120 ? `${v.slice(0, 120)}…（${v.length} 字符）` : v
      parts.push(`${k}=${JSON.stringify(s)}`)
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      parts.push(`${k}=${String(v)}`)
    } else if (Array.isArray(v)) {
      parts.push(`${k}=[${v.length} 项]`)
    } else if (v && typeof v === 'object') {
      parts.push(`${k}={…}`)
    }
  }
  return parts.join('；') || '（无）'
}

/** 溯源摘要：本会话真实读过的路径 / 抓取过的网址各几条（只给计数与少量样例，不含推理）。 */
function provenanceDigest(sessionId: string): string {
  try {
    const entries = getProvenance(sessionId)
    const paths = entries.filter((e) => e.kind === 'path')
    const urls = entries.filter((e) => e.kind === 'url')
    const sample = [
      ...paths.slice(-3).map((e) => (e.kind === 'path' ? e.path : '')),
      ...urls.slice(-3).map((e) => (e.kind === 'url' ? e.url : ''))
    ].filter(Boolean)
    return (
      `读过路径 ${paths.length} 处、抓取网址 ${urls.length} 个` +
      (sample.length ? `；样例：${sample.join('、')}` : '；尚无')
    )
  } catch {
    return '（溯源摘要不可用）'
  }
}

/** assisted/auto 档「信任分扣到 ask / 硬红线」的确认卡（先做调研 / 本次豁免）。 */
/**
 * 「先做调研 / 本次豁免」确认卡的唯一实现：写门 ask 分支（`askTrustCard`）与决策门 ask / research 分支共用，不各写一份。
 * - 选「本次豁免」→ 置 `st.exempt` 并返回带 `EXEMPT_NOTE` 的 deny（调用方重试即放行）；
 * - 选「先做调研」→ 返回指路 `knowledge_brief` 的 deny；
 * - 取消（`null`）→ 返回「用户取消」的 deny。
 * `where` 进事件详情、`subject` 进问题、`todo` 进后续动作、`cancelWhat` 进取消文案，
 * 让写门（这次改动 / 再写文件）与决策门（这条决策 / 再提这条决策）共用同一段逻辑。
 */
async function askResearchOrExemptCard(
  ask: GuardAsk,
  st: GuardState,
  trust: TrustResult,
  ev: (kind: GuardEventKind, detail?: string) => void,
  opts: { where: string; subject: string; todo: string; cancelWhat: string }
): Promise<GuardOutcome | null> {
  const { where, subject, todo, cancelWhat } = opts
  ev('gate-block', `${where} 信任分 ${trust.score} 需人工确认`)
  const answers = await ask([
    {
      question: `${subject}按信任分判定需要人工确认（${trust.reasons.join('；')}；分数 ${trust.score}）。怎么处理？`,
      options: [{ label: '先做调研（推荐）' }, { label: '本次豁免' }],
      multi: false,
      required: true
    }
  ])
  if (answers === null) return deny(`用户取消了${cancelWhat}（没有豁免）。请先调 knowledge_brief 出简报并通过校验后${todo}。`, '用户取消')
  const a = (answers[0] ?? '').trim()
  if (a.includes('豁免')) {
    st.exempt = true
    ev('gate-exempt', where)
    return deny(EXEMPT_NOTE, '用户已豁免本轮')
  }
  return deny(
    `用户选择先做调研：请先调 \`knowledge_brief\` 出上下文简报（强度 ${briefIntensityHint(trust.intensity)}），按提示回填字段（${BRIEF_FILLBACK_HINT}），校验通过后${todo}。`,
    '需先做上下文简报'
  )
}

async function askTrustCard(
  input: WriteGateInput,
  st: GuardState,
  rel: string,
  trust: TrustResult,
  ev: (kind: GuardEventKind, detail?: string) => void
): Promise<GuardOutcome | null> {
  return askResearchOrExemptCard(input.ask, st, trust, ev, {
    where: `${input.toolName} → ${rel || '（无 path）'}`,
    subject: '这次改动',
    todo: '再写文件',
    cancelWhat: '本次写入'
  })
}

// ── 写决策节点调研门（#129） ─────────────────────────────────────────────────

/**
 * 决策门输入。与 `WriteGateInput` 分开：写决策时还没有目标文件内容，判「问题大小」用的是
 * 决策的 `scope`（模块名 / 文件路径），而不是要写的文件。
 */
export interface DecisionGateInput {
  sessionId: string
  turnId: string
  /** 任务批次 id（可选）：看板认领卡 id 等；不传则「本会话同一任务」。见 `resolveTaskId`。 */
  taskId?: string
  /** 决策的生效范围（`board_propose_decision` 的 `scope`）：模块名或文件路径，用来估问题大小。 */
  scope: string
  /** 当前模型 provider id（信任分「模型强度」信号）。 */
  providerId?: string
  /** 当前模型 id。 */
  modelId?: string
  /** 子轮深度（> 0 不拦：子智能体写入归父轮任务，父轮本身要过门）。 */
  depth?: number
  /** 是否交互式（`false` = 无人值守，不拦：没有用户在场出确认卡）。 */
  interactive?: boolean
  ask: GuardAsk
}

/** 从决策 `scope` 里抽出像路径 / 文件名的 token，用来估「问题大小」。 */
function decisionScopePaths(scope: string): string[] {
  const raw = typeof scope === 'string' ? scope.trim() : ''
  if (!raw) return []
  return raw
    .split(/[、,，;；\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .filter((s) => /[\\/]/.test(s) || /\.[A-Za-z0-9]+$/.test(s))
}

/**
 * #129 写决策节点的调研门：`board_propose_decision` 落盘前（见 `agent-loop.ts` 的 `decisionGateLoopTools`）
 * 按信任分判一次要不要先做调研。
 *
 * 为什么挪到写决策：决策是「定方向」的那一刻，错了后面全错；写前门（`checkWriteGate`）降为兜底。
 * 判定复用同一套 `scoreTrust`（问题大小 / 模型强度 / 返工），不另起阈值：
 *  - `pass`：小修小补的策略决策 → 直接放行，不要求简报（也不联网）；
 *  - `research`：中段 → 返回 `isError` 指路 `knowledge_brief`（本地两路；联网只走现有 `reqresearch` 卡，不强制）；
 *  - `ask` / 硬红线：出确认卡（先做调研 / 本次豁免）。
 *
 * 本任务已通过简报（写过一次调研）的决策直接放行：一次调研覆盖同一任务内多个决策点，不重复拦。
 * 返回 `null` = 放行（落回 `board_propose_decision` 正常执行，决策才会写盘）。
 */
export async function checkDecisionGate(input: DecisionGateInput): Promise<GuardOutcome | null> {
  const pre = gatePreamble(input)
  if (!pre) return null
  const { sessionId, st, ev, isRoot, approval } = pre
  /* 同一 taskId 上主对话已放行 → 成员继承（与写门同口径；不同 taskId 不命中）。 */
  if (!isRoot && hasTaskPass(sessionId, st.taskId)) {
    ev('gate-pass', `决策：成员继承同任务放行（taskId=${st.taskId}）`)
    return null
  }

  /* 本任务已通过简报（决策前/别的决策点已做过调研）→ 放行，不重复拦。 */
  if (st.briefValidated && st.brief) {
    ev('gate-pass', `决策：本任务简报已通过`)
    return null
  }
  if (st.exempt) {
    ev('gate-pass', `决策：豁免`)
    return null
  }

  const relPaths = decisionScopePaths(input.scope)
  const trust = scoreTrust({
    relPaths,
    touchesDependency: relPaths.some(touchesDependencyPath),
    bigChange: false,
    modelTrust: readModelTrust(input.providerId ?? '', input.modelId ?? ''),
    reworkCount: guardReworkCount(sessionId),
    approval
  })
  st.trustScore = trust.score
  st.decision = trust.decision
  if (isRoot && trust.decision === 'pass') noteTaskPassed(sessionId, st.taskId)

  if (trust.decision === 'pass') {
    ev('gate-pass', `决策放行 ${trust.score}`)
    return null
  }
  /*
   * ask（硬红线 / 扣到底）与 research（中段）都出「先做调研 / 本次豁免」确认卡——复用写门同一张卡，
   * 不再对 research 直接 deny。原因：research 曾是不带豁免出口的死拦（#205 / #207 卡死根因），
   * 用户既没得选也没法继续；现在可选「本次豁免」放行，或「先做调研」补简报。
   * 非 pass 一律到这里出卡（不做静默放行兜底），三态之外的值也按需调研处理。
   */
  return askResearchOrExemptCard(input.ask, st, trust, ev, {
    where: `决策 → ${input.scope || '（无 scope）'}`,
    subject: '这条决策',
    todo: '再提这条决策',
    cancelWhat: '这条决策'
  })
}

// ── 人工审批门（提交门） ─────────────────────────────────────────────────────

/** 与 `tools.ts` 的 `autoCaptureCommitFromCommand` 共用同一份（挪来这里避免两份正则漂移）。 */
export const GIT_COMMIT_RE = /\bgit\b[^\n]*?\bcommit\b/
export const GIT_PUSH_RE = /\bgit\b[^\n]*?\bpush\b/

/** `git` 的子命令前可能出现的、带值的全局选项（跳过后才是子命令）。 */
const GIT_GLOBAL_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix'])

/**
 * 命令是不是提交类（`git commit` / `git push`）。
 *
 * 按**命令段**判而不是整串正则：`echo git commit` 里的 `git` 不是命令位的，不该拦；
 * `cd x && git commit -m y` 的第二段才是。一期仍是字面匹配：藏在 npm 脚本 / shell 别名里的
 * git 提交绕得过（方案 §10 记的缺口）。
 *
 * 复合命令里同时有 commit 与 push（`git commit -m x && git push`）时按 `push` 收口：
 * push 是不可逆的那个动作，档位判定必须按更严的来——否则 auto / 已放行会把整条命令静默放行，
 * 连带把 push 也放过去。
 */
export function isCommitCommand(command: string): 'commit' | 'push' | null {
  if (typeof command !== 'string' || !command.trim()) return null
  const segments = command.split(/&&|\|\||[;|\n]/)
  let sawCommit = false
  for (const seg of segments) {
    const tokens = seg.trim().replace(/^[($`]+/, '').split(/\s+/).filter(Boolean)
    /* 跳过前置的环境变量赋值（`FOO=1 git commit`）。 */
    let i = 0
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++
    const bin = tokens[i]
    if (!bin) continue
    const base = bin.replace(/\\/g, '/').split('/').pop() ?? ''
    if (base !== 'git' && base !== 'git.exe') continue
    i++
    while (i < tokens.length && tokens[i].startsWith('-')) {
      const t = tokens[i]
      i++
      if (GIT_GLOBAL_VALUE_OPTS.has(t)) i++
    }
    const sub = tokens[i]
    if (sub === 'push') return 'push'
    if (sub === 'commit') sawCommit = true
  }
  return sawCommit ? 'commit' : null
}

export interface ApprovalGateInput {
  sessionId: string
  turnId: string
  toolName: 'run_command' | 'board_link_commit'
  args: unknown
  history: readonly Message[]
  interactive: boolean
  depth: number
  /**
   * 提交放行落盘用的仓库根（#135）：调用方传 `ctx.memoryScopeRoot`——worktree 会话下是主仓库根，
   * 其余情况等于挂载的工作区；空串 / 纯空白 / null = 没挂载，只记会话级、不落盘。
   * 叫 `repoRoot` 不叫 `workspaceRoot`：后者在本仓专指工作目录（worktree 路径），见 `worktree/scope.ts`。
   */
  repoRoot?: string | null
  ask: GuardAsk
}

/** 一次提交确认的答复（并发时多个调用共享同一份）。 */
type CommitAskResult = 'approve' | 'deny' | 'cancel'

/** 提交类动作的三种来源：`git commit` / `git push` / `board_link_commit`。 */
type CommitKind = 'commit' | 'push' | 'link'

/** 动作 → 会话级放行桶：`git commit` 与 `board_link_commit` 共用 `commit` 桶，`git push` 单独一桶。 */
function bucketOf(kind: CommitKind): CommitBucket {
  return kind === 'push' ? 'push' : 'commit'
}

/**
 * 进行中的提交确认（#135）：键 = `会话组根:放行桶`（`commit` 桶 = `git commit` / `board_link_commit`；
 * `push` 桶单独一把），值 = 正在等用户答复的那一次询问 + 这次询问覆盖的动作集合。
 * 同一时刻同一桶只允许一张进行中的确认卡，答复回来即摘牌，之后的提交重新按档位判定。
 *
 * 真正会并发进这里的是**主会话与成员会话各跑各的轮**（agent 循环里同一步的工具调用是串行 `await` 的，
 * 同会话同一步的两次提交不会同时到达）：它们同属一个会话组，所以共用这张卡与同一次答复。
 *
 * 为什么 `git push` 单独一把：push 不可逆、始终要用户确认，不能被一份「确认 git commit」的答复顺带放行
 * （`manual` 档下尤其明显：提交卡没提过 push，用户没对它表过态）。
 */
const pendingCommitAsks = new Map<string, { promise: Promise<CommitAskResult>; whats: Set<string> }>()

/**
 * 出确认卡；同一会话组同一桶已有进行中的询问就复用它（并发去重）。
 * 卡面写这次询问覆盖的**全部**动作（同桶里可能既有 `git commit` 又有 `board_link_commit`），
 * 所以真正的 `ask` 推迟一个微任务再发：跨会话（主会话 + 成员）同一波到达的调用先到齐，卡面才写全。
 * 同一步里串行的第二次提交不会走这条（第一次已经确认过，被会话级放行短路）。
 * 遥测（`commit-ask` / `commit-approve` / `commit-deny`）只按**一次询问**记一条，不按等待者条数记。
 */
function askCommitOnce(
  key: string,
  what: string,
  ask: GuardAsk,
  ev: (kind: GuardEventKind, detail?: string) => void
): Promise<CommitAskResult> {
  const inflight = pendingCommitAsks.get(key)
  if (inflight) {
    inflight.whats.add(what)
    return inflight.promise
  }
  const whats = new Set<string>([what])
  const promise = (async (): Promise<CommitAskResult> => {
    await Promise.resolve()
    const label = [...whats].join(' / ')
    ev('commit-ask', label)
    const answers = await ask([
      {
        question: `即将执行 ${label}，确认提交吗？`,
        options: [{ label: '确认提交' }, { label: '暂不提交' }],
        multi: false,
        required: true
      }
    ])
    if (answers === null) {
      ev('commit-deny', `${label}：用户取消`)
      return 'cancel'
    }
    if ((answers[0] ?? '').trim().startsWith('确认')) {
      ev('commit-approve', label)
      return 'approve'
    }
    ev('commit-deny', label)
    return 'deny'
  })()
  pendingCommitAsks.set(key, { promise, whats })
  const clear = (): void => {
    if (pendingCommitAsks.get(key)?.promise === promise) pendingCommitAsks.delete(key)
  }
  promise.then(clear, clear)
  return promise
}

/**
 * 提交是否已放行（#135）：本会话该桶已确认 → 主会话（会话组根）该桶已确认（成员继承，与 #133 同向：
 * 成员继承主对话）→ 同仓库落盘已确认（跨重启 / 新会话）。只在 assisted / auto 下查：manual 每次问，
 * 不读任何放行记录。
 *
 * 两条边界：`push` 桶不读落盘（对外不可逆，重启 / 新会话要再问）；`commit` 桶的放行不会让 `push` 也免问。
 */
function commitAlreadyApproved(sessionId: string, repoRoot: string | null, bucket: CommitBucket): boolean {
  if (states.get(sessionId)?.commitApproved.has(bucket)) return true
  const root = groupRootOf(sessionId)
  if (root !== sessionId && states.get(root)?.commitApproved.has(bucket)) return true
  if (bucket === 'commit' && repoRoot && isRepoCommitApproved(repoRoot)) return true
  return false
}

/**
 * 人工审批门（方案 §7 + #135 接入 `approval` 档）：`git commit` / `git push` 与 `board_link_commit`
 * 未获确认不放行。返回 `null` = 放行（落回 `runGatedTool` 正常执行）。
 *
 * `level=off` 整道门不拦；否则按 `approval` 档：
 * - `manual`：每次提交都问（不记放行、不落盘）；
 * - `assisted`（默认）：会话内一次（按桶记：`commit` 桶 = `git commit` / `board_link_commit`，`push` 桶
 *   单独记）→ 成员继承主会话同桶放行 → 同仓库落盘（跨重启，只覆盖 `commit` 桶）→ 并发去重
 *   （主会话与成员会话并行提交时同桶只弹一张卡，卡面写全桶里出现的动作）；
 * - `auto`：`git commit` / `board_link_commit` 自动放行；`git push` 对外不可逆（方案 §8），
 *   仍走人工确认，口径同 assisted（会话内一次 / 成员继承）；
 * - `off`：提交门不拦（`level` 的写门 / 方案校验 / strict 评审要求照旧）。
 * `strict` 的「`board_link_commit` 前本会话 ≥ 1 轮 Review」按 level 判，与审批方式无关；
 * 无人值守 / 子轮（`!interactive || depth > 0`）不弹卡直接拒——这条排在放行 / auto 短路之前，
 * 所以无人值守不吃「已放行」，也不吃 auto 的自动放行（`approval=off` 整道门不拦，排在它之前）。
 */
export async function checkApprovalGate(input: ApprovalGateInput): Promise<GuardOutcome | null> {
  const { sessionId, turnId, toolName } = input
  const level = readGuardLevel()
  if (level === 'off') return null

  let what = ''
  let commitKind: CommitKind = 'commit'
  if (toolName === 'run_command') {
    const cmd = input.args && typeof input.args === 'object' ? (input.args as { command?: unknown }).command : undefined
    const k = isCommitCommand(typeof cmd === 'string' ? cmd : '')
    if (!k) return null
    commitKind = k
    what = k === 'push' ? 'git push' : 'git commit'
  } else if (toolName === 'board_link_commit') {
    commitKind = 'link'
    what = 'board_link_commit'
  } else {
    return null
  }

  const ev = (evKind: GuardEventKind, detail?: string): void =>
    recordGuardEvent({ at: Date.now(), sessionId, turnId, kind: evKind, detail })
  const st = stateOf(sessionId, turnId)
  const repoRoot = typeof input.repoRoot === 'string' && input.repoRoot.trim() ? input.repoRoot : null
  const bucket = bucketOf(commitKind)

  /* strict：挂提交前本会话至少跑过 1 轮 Review 评审（level 的事，与审批方式无关）。 */
  if (level === 'strict' && toolName === 'board_link_commit' && countSessionReviewRounds(input.history) < 1) {
    return deny(
      'strict 档要求挂提交前本会话至少跑过 1 轮 Review 评审：先用 `run_subagent({ agent: "Review", prompt: … })` 评审改动差异，处理完问题再挂提交。',
      '缺评审轮次'
    )
  }

  const approval = readApprovalMode()
  /* approval=off：提交门不拦（写门 / 方案校验按 level 另判，不在本函数里）。 */
  if (approval === 'off') return null

  /* 无人值守 / 子轮：不弹卡直接拒。排在放行与 auto 短路之前，所以不吃已放行、也不吃 auto。 */
  if (!input.interactive || input.depth > 0) {
    return deny(`无人值守（定时任务或子智能体）不能执行 ${what}：等用户明确确认后再提交。`, '无人值守不能提交')
  }

  /*
   * auto：`git commit` 与 `board_link_commit` 自动放行（本地提交可撤可回滚，不必每次问）；
   * `git push` 是对外不可逆动作，不自动放行，走下面的人工确认。
   */
  if (approval === 'auto' && commitKind !== 'push') {
    ev('commit-approve', `${what}：approval=auto 自动放行`)
    return null
  }

  if (approval !== 'manual' && commitAlreadyApproved(sessionId, repoRoot, bucket)) return null

  const result = await askCommitOnce(`${groupRootOf(sessionId)}:${bucket}`, what, input.ask, ev)
  if (result === 'cancel') return deny(`用户取消了确认，未执行 ${what}。`, '用户取消')
  if (result !== 'approve') {
    return deny(`用户没有确认这次 ${what}，未执行。改完等用户明确确认后再提交。`, '用户未确认提交')
  }
  /* manual 每次问：不记放行、不落盘；assisted / auto 记本会话的这个桶（同桶后续提交都放行）。 */
  if (approval !== 'manual') {
    st.commitApproved.add(bucket)
    /*
     * 落盘的两条边界：
     * - 只有主会话（会话组根）的放行才落盘：成员放行只在本次会话内有效，不向上、不跨会话扩散
     *   （与 #133 `noteGroupPassed` 的「只给根会话记」同一口径）；
     * - `git push` 的放行不落盘：不可逆动作重启 / 新会话要再问一次。
     */
    if (bucket === 'commit' && groupRootOf(sessionId) === sessionId) rememberRepoCommitApproval(repoRoot)
  }
  return null
}

// ── exit_plan 四段校验 ───────────────────────────────────────────────────────

interface PlanSectionDef {
  title: string
  synonyms: string[]
  what: string
}

/** 四段（方案 §4.2）：与 `exit_plan` 工具说明同一口径。 */
const PLAN_SECTIONS: PlanSectionDef[] = [
  {
    title: '复用调研',
    synonyms: ['复用调研', '复用', '已有实现', 'reuse'],
    what: '查过哪些仓内已有实现 / 基线 / 标准 / 成熟库可以复用，各自在哪'
  },
  {
    title: '否决的替代方案',
    synonyms: ['否决的替代方案', '否决的方案', '否决方案', '替代方案', '被否', 'rejected'],
    what: '至少写一条考虑过但没选的方案及否掉的原因'
  },
  {
    title: '验收标准',
    synonyms: ['验收标准', '验收用例', '验收', 'acceptance'],
    what: '正常 / 空 / 长 / 错 / 重复 / 并发，可执行、可测'
  },
  {
    title: '不做什么',
    synonyms: ['不做什么', '不做', '不在范围', 'outofscope'],
    what: '明确不做的边界，避免范围蔓延'
  }
]

function normHeading(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s#*`_~:：,，.。、;；!！?？()（）[\]【】「」『』"'“”‘’\-—–|]/g, '')
}

interface HeadingLine {
  text: string
  inlineBody: string
}

/** 一行算不算小标题（`## 标题` / 整行加粗 / 编号行 / `【标题】`），返回标题文本与同行正文。 */
function parseHeadingLine(line: string): HeadingLine | null {
  const raw = line.trim()
  if (!raw) return null
  /* `## 标题` 与 `##标题`（`#` 后空格可省，方案 §4.2 的宽容口径）；同行冒号后算正文。 */
  let m = /^#{1,6}\s*(.+?)\s*#*\s*$/.exec(raw)
  if (m) {
    const rest = m[1]
    const sep = /^([^：:]{1,30})[：:]\s*(.*)$/.exec(rest)
    return sep ? { text: sep[1], inlineBody: sep[2] ?? '' } : { text: rest, inlineBody: '' }
  }
  m = /^\*\*(.+?)\*\*\s*[:：]?\s*(.*)$/.exec(raw)
  if (m) return { text: m[1], inlineBody: m[2] ?? '' }
  m = /^【(.+?)】\s*(.*)$/.exec(raw)
  if (m) return { text: m[1], inlineBody: m[2] ?? '' }
  m = /^\d+[.、)]\s*(.+)$/.exec(raw)
  if (m) {
    const rest = m[1]
    const sep = /^([^：:]{1,20})[：:]\s*(.*)$/.exec(rest)
    if (sep) return { text: sep[1], inlineBody: sep[2] ?? '' }
    return { text: rest, inlineBody: '' }
  }
  return null
}

function matchSection(text: string): PlanSectionDef | null {
  const n = normHeading(text)
  if (!n) return null
  for (const sec of PLAN_SECTIONS) {
    for (const syn of sec.synonyms) {
      const s = normHeading(syn)
      if (s && n.includes(s)) return sec
    }
  }
  return null
}

export interface PlanSectionOpts {
  /** 每段正文最少字符数（去空白后）：`standard` 缺省 1，`strict` 传 20。 */
  minChars?: number
}

export interface PlanSectionResult {
  missing: string[]
  detail: string[]
}

/**
 * `exit_plan` 四段校验（方案 §4.2）：按行扫小标题（`##` / 整行加粗 / 编号行 / `【】` 都认），
 * 标题到下一个标题之间要有正文。返回缺的段名与逐段说明。
 */
export function validatePlanSections(plan: string, opts: PlanSectionOpts = {}): PlanSectionResult {
  const minChars = Math.max(1, opts.minChars ?? 1)
  const lines = String(plan ?? '').split(/\r?\n/)
  const found = new Map<string, number>()
  let current: PlanSectionDef | null = null
  let body = ''

  const flush = (): void => {
    if (!current) return
    const len = body.replace(/\s+/g, '').length
    if (len >= minChars) found.set(current.title, Math.max(found.get(current.title) ?? 0, len))
    current = null
    body = ''
  }

  for (const line of lines) {
    const h = parseHeadingLine(line)
    if (h) {
      flush()
      const sec = matchSection(h.text)
      if (sec) {
        current = sec
        body = h.inlineBody ?? ''
      }
      continue
    }
    if (current) body += `\n${line}`
  }
  flush()

  const missing: string[] = []
  const detail: string[] = []
  for (const sec of PLAN_SECTIONS) {
    if (found.has(sec.title)) continue
    missing.push(sec.title)
    detail.push(`缺「${sec.title}」：${sec.what}（可用小标题「## ${sec.title}」）`)
  }
  if (missing.length && minChars > 1) {
    detail.push(`当前档位（strict）要求每段正文不少于 ${minChars} 个非空白字符`)
  }
  return { missing, detail }
}

// ── 评审轮次（生成—评审循环） ────────────────────────────────────────────────

/** 评审默认建议轮数与硬上限（硬上限拦在 `subagent-run.ts` 的 `prepareNewSubagent`）。 */
export const REVIEW_SOFT_ROUNDS = 2
export const REVIEW_MAX_ROUNDS = 3

function isRealUserMessage(m: Message): boolean {
  if (m.role !== 'user') return false
  if (!Array.isArray(m.content)) return true
  return !m.content.some((p) => p.type === 'tool_result')
}

function countReviewToolUses(messages: readonly Message[]): number {
  let n = 0
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue
    for (const p of m.content) {
      if (p.type !== 'tool_use' || p.name !== 'run_subagent') continue
      const input = p.input as { agent?: unknown } | undefined
      if (typeof input?.agent === 'string' && input.agent.trim().toLowerCase() === 'review') n++
    }
  }
  return n
}

/**
 * 本轮（最后一条真正的用户消息之后）已发起过多少轮 `run_subagent(agent: 'Review')`。
 * 工具回灌的 `user` 消息（带 `tool_result` 的）不算用户发言。
 */
export function countReviewRounds(history: readonly Message[]): number {
  let start = 0
  for (let i = history.length - 1; i >= 0; i--) {
    if (isRealUserMessage(history[i])) {
      start = i + 1
      break
    }
  }
  return countReviewToolUses(history.slice(start))
}

/** 整个会话（跨轮）已发起过多少轮 Review：`strict` 档 `board_link_commit` 前要求 ≥ 1。 */
export function countSessionReviewRounds(history: readonly Message[]): number {
  return countReviewToolUses(history)
}
