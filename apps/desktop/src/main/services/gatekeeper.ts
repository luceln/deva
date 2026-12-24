/**
 * 灰区 Gatekeeper 的接线（#130 第 5 条）：把 `quality-guard.ts` 的 `runGatekeeper`（信任分灰区 / 信号边界或
 * 冲突时调）接到既有的子轮编排上。
 *
 * 为什么单独一个文件：`quality-guard.ts` 被 `agent-loop.ts`、`subagent-run.ts` 等共用（它们都 import 它），
 * 反过来让它 import `subagent-run.ts` 会成环。这里用「模块初始化时注入」的方式（与 `setGuardTaskIdResolver`
 * 同一套路）：`gatekeeper.ts` 被 `agent-loop.ts` 导入 → 在模块加载时把执行器与模型解析器注册进 quality-guard。
 *
 * 硬约束（#130 决策 / notes/proposed/2026-12-21-quality-gate-model-approval.md §4.4）：
 *  - **不得自己拼 `streamChat`**：一律走 `runGatekeeperReview` → `runAgentLoop`（与 `run_subagent` 同一套）；
 *  - 默认**换模型类**（`antiHandroll.gatekeeperModel`，`providerId:modelId`），解析不到回落父轮并提示；
 *  - reasoning-blind 输入（评审包由 `buildGatekeeperBrief` 拼：用户消息 + 工具调用名与参数 + 溯源摘要）；
 *  - **只记不拦**（灰度）：结论只写 `recordGuardEvent` / 日志，不改变写门判定；
 *  - 超时 / 失败 / 未配置模型 → 有可读错误，且主会话不卡住（写门不等它，`withTimeout` 兜超时）。
 */
import { setGatekeeperModelResolver, setGatekeeperRunner, type GatekeeperDecision } from './quality-guard'
import { runGatekeeperReview } from './subagent-run'
import { GATEKEEPER_SUBAGENT } from './subagents'
import { resolveModelRefOrNull } from './model-resolve'
import { getSession } from './chat-store'
import { roleHome } from './role-home'

/** 模型引用 `providerId:modelId` → 规范化后的同形引用；解析不到 / 未启用 → null。 */
function resolveGatekeeperRef(ref: string): string | null {
  const r = resolveModelRefOrNull(ref)
  if (!r) return null
  return `${r.providerId}:${r.model}`
}

setGatekeeperModelResolver(resolveGatekeeperRef)

/** 从评审者输出里解析三态结论（模型可能裹在代码块或前后废话里，按 JSON 取）。 */
export function parseGatekeeperOutput(text: string): {
  decision?: GatekeeperDecision
  reasons?: string[]
  error?: string
} {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw) return { error: '灰区评审没有输出内容' }
  const candidates: string[] = []
  candidates.push(raw)
  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw)
  if (fence) candidates.push(fence[1].trim())
  const brace = /\{[\s\S]*\}/.exec(raw)
  if (brace) candidates.push(brace[0])
  for (const c of candidates) {
    try {
      const obj = JSON.parse(c) as { decision?: unknown; reasons?: unknown }
      const d = obj?.decision
      if (d === 'pass' || d === 'research' || d === 'ask') {
        const reasons = Array.isArray(obj.reasons)
          ? obj.reasons.map((x) => String(x ?? '').trim()).filter(Boolean)
          : []
        return { decision: d, reasons }
      }
    } catch {
      /* 试下一个候选 */
    }
  }
  return { error: `灰区评审输出无法解析为三态 JSON：${raw.slice(0, 120)}` }
}

setGatekeeperRunner(async (input) => {
  const session = getSession(input.sessionId)
  const personaId = (session as { personaId?: string } | undefined)?.personaId ?? 'general'
  const dir = { root: null as string | null, home: roleHome(personaId) ?? null }
  const parentRef = `${input.parentModel.providerId}:${input.parentModel.model}`
  /* 默认换模型类：配置了可用模型就按它跑；没配 / 不可用 → 回落父轮（note 已在外层给出）。 */
  const modelRef = input.modelRef ?? parentRef
  const resolved = resolveModelRefOrNull(modelRef) ?? resolveModelRefOrNull(parentRef)
  if (!resolved) {
    return { error: `灰区评审模型不可用（既没有可用评审模型，父轮模型 ${parentRef} 也解析不到）` }
  }
  const controller = new AbortController()
  try {
    const r = await runGatekeeperReview({
      sessionId: input.sessionId,
      turnId: input.turnId,
      model: resolved,
      personaId,
      ctx: { workspaceRoot: dir.root, memoryScopeRoot: dir.root, homeDir: dir.home },
      controller,
      brief: input.brief,
      dir,
      def: GATEKEEPER_SUBAGENT
    })
    if (r.isErr) return { error: r.error ?? '灰区评审调用失败' }
    return parseGatekeeperOutput(r.text)
  } finally {
    /* 超时由外层 withTimeout 拒绝 → 这里在收尾时兜一次 abort，避免评审子轮挂在后台。 */
    try {
      controller.abort()
    } catch {
      /* ignore */
    }
  }
})
