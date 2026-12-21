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
import type { ResearchBrief } from '../../shared/research-brief'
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

export interface ValidateOpts {
  /** 改界面任务（`compare` 必填）。 */
  uiTask: boolean
  /** 本轮调过 `ask_user` 且用户已答（`selfBuild` / 自造词确认的前提）。 */
  askedThisTurn: boolean
  /** 简报里相对路径的解析根（`resolveBriefRoot(workspaceRoot)`）。 */
  root: string | null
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

/**
 * 校验一份简报。纯函数（除读文件数行号外无副作用），判据可直接调。
 * `prov` 传 `getProvenance(sessionId)`。
 */
export function validateBrief(brief: ResearchBrief, prov: ProvEntry[], opts: ValidateOpts): ValidateResult {
  const issues: BriefIssue[] = []
  const add = (field: string, message: string): void => {
    issues.push({ field, message })
  }

  /* ── 顶层 ── */
  if (brief.tier !== 0 && brief.tier !== 1 && brief.tier !== 2) add('tier', '字段 tier 缺失或类型不对（只能是 0 / 1 / 2）')
  if (typeof brief.query !== 'string' || !brief.query.trim()) add('query', '字段 query 缺失或为空')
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

  /* ── selfBuild：非空须本轮经 ask_user 拍板 ── */
  if (typeof brief.selfBuild !== 'string') {
    add('selfBuild', '字段 selfBuild 缺失或类型不对（没有自研给空串）')
  } else if (brief.selfBuild.trim() && !opts.askedThisTurn) {
    add('selfBuild', '填了自研理由但本轮没经 ask_user 拍板（先问用户，再回填）')
  }

  /* ── outOfScope / acceptance：非空 ── */
  if (Array.isArray(brief.outOfScope) && !(nonEmptyStrings(brief.outOfScope) ?? []).length) {
    add('outOfScope', 'outOfScope 为空（不做什么，至少 1 条）')
  }
  if (Array.isArray(brief.acceptance) && !(nonEmptyStrings(brief.acceptance) ?? []).length) {
    add('acceptance', 'acceptance 为空（至少 1 条验收标准）')
  }

  /* ── terms：非空；自造词须用户确认 ── */
  if (Array.isArray(brief.terms)) {
    if (brief.terms.length === 0) add('terms', 'terms 为空（至少 1 条：关键概念的业界叫法与出处）')
    brief.terms.forEach((t, i) => {
      const term = typeof t?.term === 'string' ? t.term.trim() : ''
      if (!term) add(`terms[${i}]`, `terms[${i}] 的 term 为空`)
      const source = typeof t?.source === 'string' ? t.source.trim() : ''
      const coined = t?.coined === true || source.startsWith('自造')
      if (coined && !opts.askedThisTurn) {
        add(`terms[${i}]`, `自造词「${term}」未经用户确认（自造词须本轮经 ask_user 拍板）`)
      }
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
