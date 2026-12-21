/**
 * 反手搓质量护栏（#100）的主进程状态与判定：档位读取、按轮切的状态表、写前拦截、
 * 人工审批门、`exit_plan` 四段校验、评审轮次计数、遥测接口（空实现）。
 *
 * 为什么单独一个文件：这些判定被 `agent-loop.ts`（loopTools）、`tools.ts`（board_move /
 * knowledge_brief）、`board-advance.ts`、`req-proposal.ts`、`subagent-run.ts` 五处共用，
 * 且判据要直接调纯函数。状态放进程内 `Map<sessionId, GuardState>`（不落盘、不加边车字段），
 * 按 `turnId` 切轮：`state.turnId !== turnId` 就清掉轮内字段，只留会话级的 `commitApproved`。
 *
 * 档位：`config.json` 顶层 `antiHandroll.level`，缺省 / 非法 / 读配置失败一律 `standard`
 * （关掉护栏是显式动作，不能因为读配置失败悄悄关掉，同 `knowledgeEnabled()` 的口径）。
 */

import { relative, resolve } from 'node:path'
import type { AskQuestion } from '../../shared/chat-protocol'
import type { GateOpts } from '../../shared/board-gates'
import { DEFAULT_UI_BASELINE_DIRS, type ResearchBrief } from '../../shared/research-brief'
import type { Message } from '../providers/types'
import { getConfig } from './config'
import { saveBrief } from './brief-store'

export type GuardLevel = 'off' | 'standard' | 'strict'

/** 读档位：合法值原样，其余一律 `standard`。 */
export function readGuardLevel(): GuardLevel {
  try {
    const raw = getConfig().antiHandroll
    if (raw && typeof raw === 'object') {
      const lv = (raw as { level?: unknown }).level
      if (lv === 'off' || lv === 'standard' || lv === 'strict') return lv
    }
  } catch {
    /* 读配置失败按默认（standard）——不能因为配置读不出来就把护栏关掉 */
  }
  return 'standard'
}

/** 给 `shared/board-gates.ts` 的推进门用：`off` 档不要求 `acceptance`。 */
export function gateOpts(): GateOpts {
  return { requireAcceptance: readGuardLevel() !== 'off' }
}

// ── 按轮状态 ─────────────────────────────────────────────────────────────────

interface GuardState {
  turnId: string
  /** 本轮 `knowledge_brief` 通过了校验。 */
  briefValidated: boolean
  /** 通过校验的那份简报（写前拦截查 compare / 未确认新增项用）。 */
  brief?: ResearchBrief
  /** 本轮用户豁免。 */
  exempt: boolean
  /** 本轮调过 `ask_user` 且用户已答。 */
  asked: boolean
  /** 本轮已经放过一次写（后续写不再重复问）。 */
  firstWriteDone: boolean
  /** 会话级：用户已确认提交（不随轮清）。 */
  commitApproved: boolean
  /** 本轮用户确认过的「基线没有」新增项。 */
  newItemsConfirmed: string[]
}

const states = new Map<string, GuardState>()

function stateOf(sessionId: string, turnId: string): GuardState {
  let st = states.get(sessionId)
  if (!st) {
    st = {
      turnId,
      briefValidated: false,
      exempt: false,
      asked: false,
      firstWriteDone: false,
      commitApproved: false,
      newItemsConfirmed: []
    }
    states.set(sessionId, st)
    return st
  }
  if (st.turnId !== turnId) {
    /* 换轮：清掉轮内字段，保留会话级的 commitApproved（「确认后本会话放行」）。 */
    st.turnId = turnId
    st.briefValidated = false
    st.brief = undefined
    st.exempt = false
    st.asked = false
    st.firstWriteDone = false
    st.newItemsConfirmed = []
  }
  return st
}

/** 删会话时清状态（与 `clearProvenance` 同一处调）。 */
export function clearGuard(sessionId: string): void {
  states.delete(sessionId)
}

/** `knowledge_brief` 校验通过后登记。 */
export function noteBriefValidated(sessionId: string, turnId: string, brief: ResearchBrief): void {
  const st = stateOf(sessionId, turnId)
  st.briefValidated = true
  st.brief = brief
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

/** 会话级提交放行是否已给。 */
export function isCommitApproved(sessionId: string, turnId: string): boolean {
  return stateOf(sessionId, turnId).commitApproved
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

// ── 基线目录（改界面任务判定） ────────────────────────────────────────────────

/** 默认的界面基线目录（路径段匹配）：唯一一份在 `shared/research-brief.ts`（生成器也用）。 */
export const DEFAULT_BASELINE_DIRS: readonly string[] = DEFAULT_UI_BASELINE_DIRS

function baselineDirs(): string[] {
  try {
    const raw = getConfig().antiHandroll
    if (raw && typeof raw === 'object') {
      const dirs = (raw as { baselineDirs?: unknown }).baselineDirs
      if (Array.isArray(dirs)) {
        const list = dirs
          .map((d) => (typeof d === 'string' ? d.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '') : ''))
          .filter((d) => d.length > 0)
        if (list.length) return list
      }
    }
  } catch {
    /* 读配置失败按默认目录 */
  }
  return [...DEFAULT_BASELINE_DIRS]
}

/**
 * 相对路径是否落在界面基线目录里。**按路径段匹配**，不是子串：
 * `apps/desktop/src/renderer/src/x.tsx` 真、`docs/renderer.md` 假。
 */
export function isBaselinePath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
  if (!norm) return false
  const segs = norm.split('/')
  for (const d of baselineDirs()) {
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
  toolName: string
  args: unknown
  workspaceRoot: string | null
  baseDir: string | null
  /** 子轮深度（> 0 = 子智能体的写入，不拦：写入归父轮任务，父轮本身要过门）。 */
  depth?: number
  /** 是否交互式（`false` = 定时任务等无人值守，不拦：没有用户在场出确认卡）。 */
  interactive?: boolean
  ask: GuardAsk
}

type BaselineGap = { kind: 'missing' } | { kind: 'unconfirmed'; items: string[] } | null

function baselineGapOf(brief: ResearchBrief): BaselineGap {
  const c = brief.compare
  if (!c || !Array.isArray(c.baseline) || c.baseline.length === 0) return { kind: 'missing' }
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

const EXEMPT_NOTE = '用户已豁免本轮的前置条件检查，请重新调用刚才的工具。'

/**
 * 写类工具（`write_file` / `edit_file`）的写前拦截。返回 `null` = 放行（落回原工具执行）。
 *
 * 判定顺序见方案 §2.3：`off` 放行 → 本轮已放过写放行 → 简报已通过 / 已豁免（改界面路径再过基线对照）
 * → 否则出确认卡（复用 `ask_user`）。
 */
export async function checkWriteGate(input: WriteGateInput): Promise<GuardOutcome | null> {
  const { sessionId, turnId, toolName } = input
  /* 子轮与定时任务不拦（方案 §2.1）：没有用户在场出确认卡。 */
  if ((input.depth ?? 0) > 0 || input.interactive === false) return null
  const level = readGuardLevel()
  if (level === 'off') return null
  const st = stateOf(sessionId, turnId)
  if (st.firstWriteDone) return null
  const ev = (kind: GuardEventKind, detail?: string): void =>
    recordGuardEvent({ at: Date.now(), sessionId, turnId, kind, detail })

  const abs = targetAbsPath(input.args, input.baseDir)
  const rel = abs ? relForBaseline(abs, input.workspaceRoot) : ''
  const ui = rel ? isBaselinePath(rel) : false

  /* 简报已通过校验：放行前先过基线对照（改界面路径时）。 */
  if (st.briefValidated && st.brief) {
    if (ui) {
      const gap = baselineGapOf(st.brief)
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
        const brief = st.brief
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
    }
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
    '用户选择先做调研：请先调 `knowledge_brief` 出上下文简报，按提示回填字段（rejected / selfBuild / outOfScope / acceptance / terms / compare…），校验通过后再写文件。',
    '需先做上下文简报'
  )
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
 */
export function isCommitCommand(command: string): 'commit' | 'push' | null {
  if (typeof command !== 'string' || !command.trim()) return null
  const segments = command.split(/&&|\|\||[;|\n]/)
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
    if (sub === 'commit') return 'commit'
    if (sub === 'push') return 'push'
  }
  return null
}

export interface ApprovalGateInput {
  sessionId: string
  turnId: string
  toolName: 'run_command' | 'board_link_commit'
  args: unknown
  history: readonly Message[]
  interactive: boolean
  depth: number
  ask: GuardAsk
}

/**
 * 人工审批门（方案 §7）：`git commit` / `git push` 与 `board_link_commit` 未获确认不放行。
 * 返回 `null` = 放行（落回 `runGatedTool` 正常执行）。`off` 档不拦；无人值守 / 子轮不弹卡直接拒。
 */
export async function checkApprovalGate(input: ApprovalGateInput): Promise<GuardOutcome | null> {
  const { sessionId, turnId, toolName } = input
  const level = readGuardLevel()
  if (level === 'off') return null

  let what = ''
  if (toolName === 'run_command') {
    const cmd = input.args && typeof input.args === 'object' ? (input.args as { command?: unknown }).command : undefined
    const kind = isCommitCommand(typeof cmd === 'string' ? cmd : '')
    if (!kind) return null
    what = kind === 'push' ? 'git push' : 'git commit'
  } else if (toolName === 'board_link_commit') {
    what = 'board_link_commit'
  } else {
    return null
  }

  const ev = (kind: GuardEventKind, detail?: string): void =>
    recordGuardEvent({ at: Date.now(), sessionId, turnId, kind, detail })
  const st = stateOf(sessionId, turnId)

  /* strict：挂提交前本会话至少跑过 1 轮 Review 评审。 */
  if (level === 'strict' && toolName === 'board_link_commit' && countSessionReviewRounds(input.history) < 1) {
    return deny(
      'strict 档要求挂提交前本会话至少跑过 1 轮 Review 评审：先用 `run_subagent({ agent: "Review", prompt: … })` 评审改动差异，处理完问题再挂提交。',
      '缺评审轮次'
    )
  }

  if (st.commitApproved) return null

  if (!input.interactive || input.depth > 0) {
    return deny(`无人值守（定时任务或子智能体）不能执行 ${what}：等用户明确确认后再提交。`, '无人值守不能提交')
  }

  ev('commit-ask', what)
  const answers = await input.ask([
    {
      question: `即将执行 ${what}，确认提交吗？`,
      options: [{ label: '确认提交' }, { label: '暂不提交' }],
      multi: false,
      required: true
    }
  ])
  if (answers === null) {
    ev('commit-deny', `${what}：用户取消`)
    return deny(`用户取消了确认，未执行 ${what}。`, '用户取消')
  }
  const a = (answers[0] ?? '').trim()
  if (a.startsWith('确认')) {
    st.commitApproved = true
    ev('commit-approve', what)
    return null
  }
  ev('commit-deny', what)
  return deny(`用户没有确认这次 ${what}，未执行。改完等用户明确确认后再提交。`, '用户未确认提交')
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
