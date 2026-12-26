/**
 * 上下文简报校验器（#100）：结构化输出校验 + 引用溯源核验。
 *
 * 为什么单独一个文件：`research-brief.ts` 是生成器（已近行数上限），校验器要读 fs、要读溯源表，
 * 是另一件事；拆开也便于判据直接调纯函数。**不引 ajv**：按 `shared/research-brief.ts` 的类型
 * 逐字段手写校验（字段在不在、类型对不对、数组非空、引用能不能核到）。
 *
 * 规则表见 `notes/proposed/2026-12-20-anti-handroll-impl.md` §1.4，字段口径与那张表一一对应。
 */

import { readFileSync, statSync } from 'node:fs'
import type { BriefTier, ResearchBrief } from '../../shared/research-brief'
import {
  provenanceCovers,
  provenanceHasUrl,
  resolveRefPath,
  type ProvEntry
} from './brief-provenance'

export interface BriefIssue {
  field: string
  message: string
}

/** 调研强度（#131 分级回填）：决定回填要凑多少项。 */
export type BriefIntensity = 'none' | 'light' | 'full'

export interface ValidateOpts {
  /** 改界面任务：**恒升 `full`**（`compare` 必填），与 `briefIntensityOf` 的「改界面路径即升 full」同一口径。 */
  uiTask: boolean
  /** 本轮调过 `ask_user` 且用户已答（`selfBuild` / 自造词确认的前提，与强度无关）。 */
  askedThisTurn: boolean
  /** 简报里相对路径的解析根（`resolveBriefRoot(workspaceRoot)`）。 */
  root: string | null
  /**
   * 调研强度（#131 分级回填）：
   *  - `none`：只校验 query 有效，其余全免（`trivial:true` 走这里，修掉空壳 reuse 为空过不了门的死路）；
   *  - `light`：要求 `rejected` ≥1 + `acceptance` ≥1 + `restatement` 非空 + `externalAcceptance` 非空（#151）；
   *  - `full`：全套（含改界面 `compare`、`terms[*]` 四要素与 `sourceRef` 可核、`clarifications` 须问过用户）。
   * **缺省 / 非法一律回落 `full`（安全侧）**：写前门将来由信任分（#130）传入，现在不传即按 full 校验。
   * **`uiTask` 为真时不管传什么都升 `full`**（改界面路径即升 full）。
   * `selfBuild` 非空、`terms` 含 `coined:true` 的 `ask_user` 前置与强度无关，始终检查。
   */
  intensity?: BriefIntensity
}

/**
 * 分档 → 调研强度（#131，方案 §4.6）：**强度映射的唯一一份**（回填侧 `tools.ts` 与写门 `quality-guard.ts` 都调它）。
 *  - **改界面路径（`uiTask`）→ 恒 `full`**：用户在 #131 拍板「改界面路径即升 full（写 renderer 必补 compare）」，
 *    档 0 的 trivial 撞上界面路径也一样升，不出现「简报按档 0 免 compare、写门按路径又要 compare」两套口径打架；
 *  - 档 2（本地无命中 / 动协议或主进程 / 新依赖或新算法 / 返工≥3）→ `full`：全套；
 *  - 档 0（`trivial` 空壳）→ `none`：只校验 query，修掉「空壳 reuse 为空反而过不了门」的死路；
 *  - `light`：`rejected` + `acceptance` + `restatement` + `externalAcceptance`（#151 起，reframe/sharpen 收尾必填）。
 *
 * 方案 §4.5 的最终口径是「由信任分（#130）决定强度，模型自报只作参考」。信任分未落地前，
 * 这里用已确定性的 `classifyBriefTier` 结果作代理，不另造一套信号；#130 落地后只需换本函数的来源，
 * `validateBrief` 的分级接口不变。
 */
export function briefIntensityOf(tier: BriefTier, uiTask: boolean): BriefIntensity {
  if (uiTask || tier === 2) return 'full'
  if (tier === 0) return 'none'
  return 'light'
}

export interface ValidateResult {
  ok: boolean
  issues: BriefIssue[]
}

const PATH_LINE_RE = /^(.+):(\d+)$/
const CARD_REF_RE = /^#\d+$/
const KNOWLEDGE_ID_RE = /^k_[A-Za-z0-9_-]+$/
/** 校验行号时最多读这么大的文件：再大就不逐行数了（视作核验不了）。 */
const MAX_CHECK_BYTES = 16 * 1024 * 1024

/** 与 `tools.ts` 的 `numberedText` 同口径数行：`\r\n|\r|\n` 切分，末尾换行不算一行。 */
function countLines(abs: string): number | null {
  try {
    const st = statSync(abs)
    if (!st.isFile() || st.size > MAX_CHECK_BYTES) return null
    const lines = readFileSync(abs, 'utf8').split(/\r\n|\r|\n/)
    if (lines.length && lines[lines.length - 1] === '') lines.pop()
    return lines.length
  } catch {
    return null
  }
}

/**
 * 核一条引用：返回问题描述（不通过时）或 `null`（通过）。
 * `path:line` 要过三关：文件在、行号不越界、本会话溯源表覆盖这一行。
 */
export function checkRef(ref: string, prov: ProvEntry[], root: string | null): string | null {
  const r = ref.trim()
  if (!r) return '引用为空'
  if (/^https?:\/\//i.test(r)) return provenanceHasUrl(prov, r) ? null : `该网址本会话没抓取过（${r}）`
  if (CARD_REF_RE.test(r) || KNOWLEDGE_ID_RE.test(r) || r.startsWith('knowledge:')) return null
  const m = PATH_LINE_RE.exec(r)
  if (!m) return `引用格式不认识（${r}）；可用 path:line / #N / k_xxx / knowledge:k_xxx / http(s)://…`
  const abs = resolveRefPath(root, m[1])
  const line = Number(m[2])
  if (!line || line < 1) return `行号越界（${r}）`
  const total = countLines(abs)
  if (total === null) return `文件不存在或读不出（${m[1]}）`
  if (line > total) return `行号越界（${r}，文件共 ${total} 行）`
  if (!provenanceCovers(prov, abs, line)) return `本会话没读过这一行（${r}）`
  return null
}

function nonEmptyStrings(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null
  return v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((x) => x.length > 0)
}

/** restatement（用术语重写后的需求）非空：light / full 都要求（reframe 收尾）。 */
function checkRestatement(brief: ResearchBrief, add: (field: string, message: string) => void): void {
  if (typeof brief.restatement !== 'string' || !brief.restatement.trim()) {
    add('restatement', 'restatement 为空（用术语重写后的需求）')
  }
}

/** externalAcceptance（外部可验证的验收）非空数组且每条非空：light / full 都要求（sharpen）。 */
function checkExternalAcceptance(brief: ResearchBrief, add: (field: string, message: string) => void): void {
  const ea = Array.isArray(brief.externalAcceptance) ? brief.externalAcceptance : []
  if (ea.length === 0) {
    add('externalAcceptance', 'externalAcceptance 为空（至少 1 条：除你我之外什么能证明结果正确，如测试 / 命令 / 观察）')
    return
  }
  ea.forEach((x, i) => {
    if (typeof x !== 'string' || !x.trim()) add(`externalAcceptance[${i}]`, `externalAcceptance[${i}] 为空`)
  })
}

/**
 * 校验一份简报。纯函数（除读文件数行号外无副作用），判据可直接调。
 * `prov` 传 `getProvenance(sessionId)`。
 */
export function validateBrief(brief: ResearchBrief, prov: ProvEntry[], opts: ValidateOpts): ValidateResult {
  const issues: BriefIssue[] = []
  const add = (field: string, message: string): void => {
    issues.push({ field, message })
  }
  /* 强度缺省 / 非法一律回落 full（安全侧：放宽是显式动作，不能因为漏传就放宽）。
     改界面任务（`uiTask`）恒升 full：即便调用方传了 none / light，只要目标是界面路径也按 full 查（含 compare），
     与 `briefIntensityOf` 的「改界面路径即升 full」同一口径，不留一条免 compare 的缝。 */
  const requested: BriefIntensity =
    opts.intensity === 'none' || opts.intensity === 'light' ? opts.intensity : 'full'
  let intensity: BriefIntensity = opts.uiTask ? 'full' : requested
  /*
   * 空基线兜底（#205 / #207）：full 档（改界面 `uiTask` 或档 2）要求 `compare.baseline` 非空且引用可核，
   * 但本机**确实没有基线**时这是死路。这里放行两种合法情形，改按 `light` 强度校验（只要求
   * rejected / acceptance / restatement / externalAcceptance）：
   *   - 显式声明 `compare.noBaseline: true`（本机无基线）；
   *   - 简报里已有 ≥1 条**可核**的 reuse 引用（`checkRef` 过、本会话溯源覆盖），证明模型确实读过东西。
   * **有基线时不受影响**：`baseline` 非空仍走 full、逐条核引用，不放成摆设。
   */
  if (
    intensity === 'full' &&
    brief.compare &&
    Array.isArray(brief.compare.baseline) &&
    brief.compare.baseline.length === 0
  ) {
    const hasVerifiableReuse = (Array.isArray(brief.reuse) ? brief.reuse : []).some((item) => {
      const ref = typeof item?.ref === 'string' ? item.ref.trim() : ''
      return ref !== '' && checkRef(ref, prov, opts.root) === null
    })
    if (hasVerifiableReuse || brief.compare.noBaseline === true) intensity = 'light'
  }

  /* ── query：所有强度都要有效 ── */
  if (typeof brief.query !== 'string' || !brief.query.trim()) add('query', '字段 query 缺失或为空')

  /* ── 与强度无关：selfBuild 非空须本轮 ask_user 拍板 ── */
  if (typeof brief.selfBuild === 'string' && brief.selfBuild.trim() && !opts.askedThisTurn) {
    add('selfBuild', '填了自研理由但本轮没经 ask_user 拍板（先问用户，再回填）')
  }
  /* ── 与强度无关：terms 含自造词须本轮 ask_user 拍板（terms 为空时无操作） ── */
  if (Array.isArray(brief.terms)) {
    brief.terms.forEach((t, i) => {
      const term = typeof t?.term === 'string' ? t.term.trim() : ''
      const source = typeof t?.source === 'string' ? t.source.trim() : ''
      const coined = t?.coined === true || source.startsWith('自造')
      if (coined && !opts.askedThisTurn) {
        add(`terms[${i}]`, `自造词「${term}」未经用户确认（自造词须本轮经 ask_user 拍板）`)
      }
    })
  }

  /* ── none：只要求 query 有效（上面已查），其余全免；修掉 trivial 空壳过不了门的死路 ── */
  if (intensity === 'none') return { ok: issues.length === 0, issues }

  /* ── light：要求 rejected ≥1 + acceptance ≥1，另加 restatement 非空 + externalAcceptance 非空（#151） ──
   * 有意不查 `clarifications` / 术语四要素 / `sourceRef`（那些只在 full 档）：light 是「小改、本地有命中」档，
   * 与批准方案一致，避免把完整澄清流程强加到每次小改。 */
  if (intensity === 'light') {
    if (!(nonEmptyStrings(brief.rejected) ?? []).length) add('rejected', 'rejected 为空（至少 1 条：考虑过什么、为什么不选）')
    if (!(nonEmptyStrings(brief.acceptance) ?? []).length) add('acceptance', 'acceptance 为空（至少 1 条验收标准）')
    checkRestatement(brief, add)
    checkExternalAcceptance(brief, add)
    return { ok: issues.length === 0, issues }
  }

  /* ── full：维持现全套 ── */
  /* 顶层 */
  if (brief.tier !== 0 && brief.tier !== 1 && brief.tier !== 2) add('tier', '字段 tier 缺失或类型不对（只能是 0 / 1 / 2）')
  if (typeof brief.generatedAt !== 'number' || !Number.isFinite(brief.generatedAt)) add('generatedAt', '字段 generatedAt 缺失或类型不对')
  const arrayFields = ['reuse', 'rejected', 'outOfScope', 'acceptance', 'gaps', 'terms', 'citations', 'pendingReview'] as const
  for (const k of arrayFields) {
    if (!Array.isArray(brief[k])) add(k, `字段 ${k} 缺失或类型不对（须是数组）`)
  }

  /* ── reuse：非空、每条 text 非空、ref 必填且可核 ── */
  const reuse = Array.isArray(brief.reuse) ? brief.reuse : []
  if (reuse.length === 0) add('reuse', 'reuse 为空（至少 1 条：复用对象 + 引用）')
  reuse.forEach((item, i) => {
    const text = typeof item?.text === 'string' ? item.text.trim() : ''
    if (!text) add(`reuse[${i}]`, `reuse[${i}] 没有 text`)
    const ref = typeof item?.ref === 'string' ? item.ref.trim() : ''
    if (!ref) {
      add(`reuse[${i}]`, `reuse[${i}] 没有引用（ref）`)
      return
    }
    const bad = checkRef(ref, prov, opts.root)
    if (bad) add(`reuse[${i}]`, `reuse[${i}] 引用的 \`${ref}\`：${bad}`)
  })

  /* ── rejected：非空数组，每条非空串 ── */
  if (Array.isArray(brief.rejected)) {
    const list = nonEmptyStrings(brief.rejected)
    if (!list || list.length === 0) add('rejected', 'rejected 为空（至少 1 条：考虑过什么、为什么不选）')
  }

  /* ── compare：改界面任务必填 ── */
  if (opts.uiTask && !brief.compare) {
    add('compare', '改界面任务的简报缺基线对照（compare：baseline / current / add）')
  }
  if (brief.compare) {
    const c = brief.compare
    const baseline = Array.isArray(c.baseline) ? c.baseline : []
    if (baseline.length === 0) add('compare.baseline', 'compare.baseline 为空（基线有什么，至少 1 条带引用）')
    baseline.forEach((item, i) => {
      const ref = typeof item?.ref === 'string' ? item.ref.trim() : ''
      if (!ref) {
        add(`compare.baseline[${i}]`, `compare.baseline[${i}] 没有引用（ref）`)
        return
      }
      const bad = checkRef(ref, prov, opts.root)
      if (bad) add(`compare.baseline[${i}]`, `compare.baseline[${i}] 引用的 \`${ref}\`：${bad}`)
    })
    const cur = nonEmptyStrings(c.current)
    if (!cur || cur.length === 0) add('compare.current', 'compare.current 为空（现状有什么）')
    const adds = Array.isArray(c.add) ? c.add : []
    if (adds.length === 0) add('compare.add', 'compare.add 为空（要加什么）')
    adds.forEach((item, i) => {
      const text = typeof item?.text === 'string' ? item.text.trim() : ''
      if (!text) add(`compare.add[${i}]`, `compare.add[${i}] 没有 text`)
      if (typeof item?.inBaseline !== 'boolean') {
        add(`compare.add[${i}]`, `compare.add[${i}] 缺 inBaseline（基线里有没有同类做法）`)
        return
      }
      if (item.inBaseline === false && item.confirmed !== true) {
        add(`compare.add[${i}]`, `compare.add[${i}]「${text}」标了基线没有、还没有用户确认（confirmed: true）`)
      }
    })
  }

  /* ── selfBuild：类型检查（非空须拍板已在上方与强度无关处统一检查） ── */
  if (typeof brief.selfBuild !== 'string') {
    add('selfBuild', '字段 selfBuild 缺失或类型不对（没有自研给空串）')
  }

  /* ── outOfScope / acceptance：非空 ── */
  if (Array.isArray(brief.outOfScope) && !(nonEmptyStrings(brief.outOfScope) ?? []).length) {
    add('outOfScope', 'outOfScope 为空（不做什么，至少 1 条）')
  }
  if (Array.isArray(brief.acceptance) && !(nonEmptyStrings(brief.acceptance) ?? []).length) {
    add('acceptance', 'acceptance 为空（至少 1 条验收标准）')
  }

  /* ── restatement / externalAcceptance（#151）：full 也必填 ── */
  checkRestatement(brief, add)
  checkExternalAcceptance(brief, add)

  /* ── terms：非空 + term 非空 + 四要素（plain / quote / sourceRef / askFor）非空 + sourceRef 可核 ──
   * 自造词（`coined: true` 或 `source` 以「自造」开头）**免 sourceRef**：按定义查不到通行叫法，
   * 逼模型填只会拿不相干的 path:line 顶上；它的把关是上面的 `askedThisTurn`（本轮问过用户）。 */
  if (Array.isArray(brief.terms)) {
    if (brief.terms.length === 0) add('terms', 'terms 为空（至少 1 条：关键概念的业界叫法与出处）')
    brief.terms.forEach((t, i) => {
      const term = typeof t?.term === 'string' ? t.term.trim() : ''
      if (!term) add(`terms[${i}]`, `terms[${i}] 的 term 为空`)
      const plain = typeof t?.plain === 'string' ? t.plain.trim() : ''
      if (!plain) add(`terms[${i}]`, `terms[${i}] 缺 plain（用一句话说清这个词是什么意思）`)
      const quote = typeof t?.quote === 'string' ? t.quote.trim() : ''
      if (!quote) add(`terms[${i}]`, `terms[${i}] 缺 quote（需求原话里被这个词命名的片段）`)
      const askFor = typeof t?.askFor === 'string' ? t.askFor.trim() : ''
      if (!askFor) add(`terms[${i}]`, `terms[${i}] 缺 askFor（用它之后能让 agent 去要什么）`)
      const source = typeof t?.source === 'string' ? t.source.trim() : ''
      const coined = t?.coined === true || source.startsWith('自造')
      if (coined) return
      const sourceRef = typeof t?.sourceRef === 'string' ? t.sourceRef.trim() : ''
      if (!sourceRef) {
        add(`terms[${i}]`, `terms[${i}] 缺 sourceRef（业界的标准 / 文档 / 论文 / 仓内命名出处，须可核）`)
      } else {
        const bad = checkRef(sourceRef, prov, opts.root)
        if (bad) add(`terms[${i}]`, `terms[${i}] 的 sourceRef \`${sourceRef}\`：${bad}`)
      }
    })
  }

  /* ── clarifications：有歧义先问过用户才准回填（sharpen） ── */
  if (Array.isArray(brief.clarifications) && brief.clarifications.length > 0) {
    if (!opts.askedThisTurn) {
      add('clarifications', '填了澄清记录但本轮没经 ask_user 问过用户（有歧义先列 2–3 个选项再问，问过再回填）')
    }
    brief.clarifications.forEach((c, i) => {
      const question = typeof c?.question === 'string' ? c.question.trim() : ''
      const chosen = typeof c?.chosen === 'string' ? c.chosen.trim() : ''
      if (!question) add(`clarifications[${i}]`, `clarifications[${i}] 缺 question`)
      if (!chosen) add(`clarifications[${i}]`, `clarifications[${i}] 缺 chosen（用户选定 / 采纳的做法）`)
    })
  }

  /* ── citations：只查形状（由生成器填，extract 过的才进） ── */
  if (Array.isArray(brief.citations)) {
    brief.citations.forEach((c, i) => {
      if (typeof c?.url !== 'string' || !c.url.trim()) add(`citations[${i}]`, `citations[${i}] 缺 url`)
      if (typeof c?.fetchedAt !== 'number' || !Number.isFinite(c.fetchedAt)) add(`citations[${i}]`, `citations[${i}] 缺 fetchedAt`)
    })
  }

  return { ok: issues.length === 0, issues }
}

/** 把校验问题拼成给模型看的一段（工具回执用）。 */
export function formatBriefIssues(issues: BriefIssue[]): string {
  return issues.map((it, i) => `${i + 1}. [${it.field}] ${it.message}`).join('\n')
}
