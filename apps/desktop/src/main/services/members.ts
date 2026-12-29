/**
 * 项目成员（多 Agent 协作，方案见 design/project-members-plan.html）。
 *
 * 一个主对话可以有至多 MAX_MEMBERS 个成员。每个成员是一个**独立的成员会话**（真正的对话文件，`parentId`
 * 指向主对话，不进左侧列表），有自己的历史、压缩、待办与回滚；主智能体用 member_send 派任务，成员在后台
 * 干完后把最终回复作为结论：成员以自己的身份（头像和名字）在主对话里回一条结论原文（不调用模型）；出错时不显示，
 * 唤醒主智能体处理。派任务时 `wake` 不为 `'never'` 才唤醒主智能体处理结果（`'group'` 等同一轮派出的几项都交差、
 * `'now'` 一交差就唤醒；等汇总时主对话里显示带头像的进度提示）；`'never'` 时是否回流主智能体由**本对话的设置**
 * 「成员交差回流主智能体」决定（#201，归一在 `chat-members.ts` 的 `effectiveWake`）。
 * 成员可直接向用户提问、提交计划（主对话里显示为通知行）。
 *
 * 成员有两种来源：
 *  · created：主智能体分析项目后用 create_member 创建，使用默认角色 Deva 的设定（不随主对话的角色），名字与职责由主智能体给出，
 *    头像以成员会话 id 为种子生成；
 *  · mention：用户在主对话里 @ 一个已有角色，系统自动把它加为成员，使用该角色的设定、名字与头像。
 *
 * 名单存在主对话的 `members` 属性里（不在消息里），压缩、按轮删除都不影响；移除只做标记，成员会话保留。
 * 主智能体通过随消息下发的【成员名单】（见 listing.ts memberListingPart）得知名单，增减成员不改工具表与系统提示词。
 */
import type { MemberReport, MemberReportStep, MemberRunStatus } from '../../shared/chat-protocol'
import { TEAM_NAME_MAX } from '../../shared/team-name'
import { isAbsolute, resolve } from 'path'
import type { Message, ToolSpec } from '../providers/types'
import { isAutoNudge, isCompactionSummary, isClearedMarker, isTaskNotification } from './compaction'
import { shownText } from './skill-invoke'

/** 一个主对话的成员上限（含已移除的不算）。 */
export const MAX_MEMBERS = 10

/** 成员名（= 团队名）长度上限；`create_member` 与团队名校验共用这一处口径（唯一来源：`shared/team-name.ts` 的 `TEAM_NAME_MAX`）。 */
export const MEMBER_NAME_MAX = TEAM_NAME_MAX

/**
 * 派给成员的任务消息的标记前缀（成员会话里的 user 消息）：标记 + 首行「【X 派来的任务】标题」，其后是任务说明、
 * 主智能体的附注、主对话最近几轮正文（仅首次派发）。成员工作记录里据此画成「X 派来的任务」，而不是用户气泡。
 */
export const MEMBER_TASK_MARKER = '⟦deva:member-task⟧'

/**
 * 成员通知正文的开头标签（交给主智能体的结论、用户直接跟成员说话的同步）。主对话里含它的后台任务通知
 * 不显示那一行（见 chat-display.ts toDisplayMessages 的 quiet）：交差内容由其后主角色的回复呈现。
 */
export const MEMBER_NOTICE_TAG = '<成员通知>'

/**
 * 成员交差的结构化回传块的首尾标签（W4）：写在主对话那条轮起点消息的正文里（见 chat-members.ts
 * commitMemberReports → buildReportBlock），toDisplayMessages 据此解析出来挂到 DisplayMessage.report 上，
 * 界面渲染成回传卡（按步骤列 / 判断块 / 拍板按钮）。
 *
 * 为什么编码进正文而不走边车：这段数据在交差那一刻就定了，且要跟着消息一起被压缩、按轮删除——写在消息里
 * 天然跟着走，不必再维护一份与 messages 对齐的边车。判断（verdict）与拍板（decision）是之后才产生的，
 * 那两个才落 StoredSession.reports 边车（按 id 索引，同 proposals）。
 */
export const REPORT_TAG = '<成员回传>'
export const REPORT_END = '</成员回传>'

/** 回传块里的固定行前缀（与 handoff.ts 的 TITLE_LINE 那套同样的写法）。 */
const R_ID = '交差：'
const R_MEMBER = '成员：'
const R_TITLE = '任务：'
const R_SUMMARY = '摘要：'
const R_NEED = '拍板：'
const R_FILES = '改动：'
const R_DIFFNOTE = '改动说明：'
const R_STEP = '步骤：'
const R_STEP_DID = '做了什么：'
const R_STEP_HIT = '遇到什么：'
const R_STEP_FIX = '怎么解决：'
/** 判据结果（团队交差结构 = 摘要 + 判据结果 + 链接）：一条一行，重复出现。 */
const R_CHECKS = '判据：'
/** 出处链接：一条一行，重复出现。 */
const R_LINKS = '链接：'

/**
 * 拼回传块（写进主对话那条轮起点消息）。放在通知正文之前——toDisplayMessages 见到 REPORT_TAG 就解析，
 * 剩下的部分仍是给模型的说明（系统代发、不是用户说的）。
 *
 * 行格式固定：值里出现换行会破坏解析，所以每个字段都压成单行（步骤本来就是一句话）。
 */
export function buildReportBlock(r: MemberReport): string {
  const lines = [REPORT_TAG, `${R_ID}${oneLine(r.id)}`, `${R_MEMBER}${oneLine(r.member)}`, `${R_TITLE}${oneLine(r.title)}`]
  if (r.summary.trim()) lines.push(`${R_SUMMARY}${oneLine(r.summary)}`)
  lines.push(`${R_NEED}${r.needsVerdict ? '需要' : '告知'}`)
  if (r.files.length) lines.push(`${R_FILES}${r.files.map(oneLine).join('、')}`)
  if (r.diffNote) lines.push(`${R_DIFFNOTE}${oneLine(r.diffNote)}`)
  const label: Record<MemberReportStep['label'], string> = {
    did: R_STEP_DID,
    hit: R_STEP_HIT,
    fix: R_STEP_FIX
  }
  for (const s of r.steps) if (s.text.trim()) lines.push(`${R_STEP}${label[s.label]}${oneLine(s.text)}`)
  // 判据结果与链接：老调用方传的对象没有这两个字段（`?? []`），不因为缺字段崩。
  for (const c of r.checks ?? []) if (c.trim()) lines.push(`${R_CHECKS}${oneLine(c)}`)
  for (const l of r.links ?? []) if (l.trim()) lines.push(`${R_LINKS}${oneLine(l)}`)
  lines.push(REPORT_END)
  return lines.join('\n')
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/**
 * 从成员的最终回复里提取「按步骤」（W4，AC7：做了什么 / 遇到什么 / 怎么解决）。
 *
 * 为什么解析 Markdown 小标题、而不加一个「报步骤」的工具（survey.md §6 取舍 B，采纳 B1）：
 * 成员交差就是它的最终回复，多一个工具等于让它在收尾前多调一次、而且工具参数里还得再写一遍正文——
 * 同一份内容写两遍必然漂移。小标题是模型写长回复时最自然的分段方式，提示词一处引导即可（见 chat-prompts.ts
 * 与 report_to_main 的工具说明）。
 *
 * 三条约束（manifest 的坑 3）：每步只留「撞到什么、怎么处理」，所以这里**只取每段的首句或前两行**，
 * 且剥掉代码块与行内代码——不抄代码、不贴日志原文，否则根会话的上下文会被撑爆。
 *
 * 认不出的那些段（没有小标题的回复）：整段当「做了什么」一步，取第一句。屏 A 的淡卡正是这个形态。
 */
export function parseReplySteps(text: string): MemberReportStep[] {
  const lines = text.split('\n')
  /*
   * 小标题的三种写法：# 标题 / **加粗** / 独立的「做了什么：」。
   *
   * 中文词后面**不能**用 `\b`：`\b` 的定义是「一侧是 \w、另一侧不是」，而汉字不属于 \w，
   * 所以 `(做了什么)\b` 要求「了」的右边是 \w——中文后面永远不成立，整条正则匹配不上，
   * 三个小标题都被当成正文塞进第一节。这里改用「后面是行尾 / 冒号 / 空白 / 星号」的显式收尾。
   */
  const heads: { label: MemberReportStep['label']; re: RegExp }[] = [
    { label: 'did', re: /^(?:#{1,6}\s*|\*\*)?\s*(?:做了什么|已做的|做法|done)(?=$|[\s:：*])/i },
    { label: 'hit', re: /^(?:#{1,6}\s*|\*\*)?\s*(?:遇到什么|遇到的问题|卡住|hit|blocked)(?=$|[\s:：*])/i },
    { label: 'fix', re: /^(?:#{1,6}\s*|\*\*)?\s*(?:怎么解决|如何解决|解决办法|fix|resolved)(?=$|[\s:：*])/i }
  ]
  const sections: { label: MemberReportStep['label']; body: string[] }[] = []
  let cur: (typeof sections)[number] | null = null
  for (const raw of lines) {
    const line = raw.trim()
    const hit = heads.find((h) => h.re.test(line))
    if (hit) {
      cur = { label: hit.label, body: [] }
      sections.push(cur)
      // 标题行本身若在「：」后带了正文（`做了什么：改了 X`），把那段收进来。
      const after = line.replace(hit.re, '').replace(/^[\s:：*]+/, '').replace(/\*+\s*$/, '').trim()
      if (after) cur.body.push(after)
      continue
    }
    if (cur) cur.body.push(line)
  }
  const clean = (body: string[]): string => {
    const joined = body
      .join('\n')
      // 代码块整段丢掉（「不抄代码」），行内代码只留反引号里的词、不留整句原样
      .replace(/```[\s\S]*?```/g, '')
      .replace(/`([^`]{1,40})`/g, '$1')
      .trim()
    // 首句：到第一个句末标点为止；没有标点就取第一行。
    const firstLine = joined.split('\n').find((l) => l.trim())?.trim() ?? ''
    const stop = firstLine.search(/[。；!！?？]/)
    const one = stop > 0 ? firstLine.slice(0, stop) : firstLine
    return one.replace(/\s+/g, ' ').trim()
  }
  const out: MemberReportStep[] = []
  for (const s of sections) {
    const t = clean(s.body)
    if (t) out.push({ label: s.label, text: t })
  }
  if (out.length) return out
  // 没有小标题：整段当「做了什么」，取第一句。
  const fallback = clean(lines)
  return fallback ? [{ label: 'did', text: fallback }] : []
}

/** 判据结果最多留几条（再多就不是「结果」而是日志了，会把根会话上下文撑爆）。 */
const MAX_CHECKS = 5
/** 每条判据结果最多留多少字。 */
const MAX_CHECK_CHARS = 200
/** 链接最多留几条（同名地址多次出现只记第一条）。 */
const MAX_LINKS = 5

/**
 * 判据行允许的五类前缀词（唯一来源）：验证 / 判据 / 测试 / 实测 / 校验。
 * 成员习惯在结果行首写这五类词之一；两条正则都从这里派生，避免口径分叉。
 */
const CHECK_HEADS = '验证|判据|测试|实测|校验'
/** 认一行是不是判据：行首是五类词之一，且后面是行尾 / 冒号 / 空白（`判据结果如下` 这种不算）。 */
const CHECK_LINE_RE = new RegExp(`^(?:${CHECK_HEADS})(?=$|[\\s:：])`)
/** 去掉判据行首的前缀词与分隔符（冒号 / 空白），只留结果正文。 */
const CHECK_PREFIX_RE = new RegExp(`^(?:${CHECK_HEADS})[：:\\s]+`)

/**
 * 从成员的最终回复里取「判据结果」（团队交差结构 = 摘要 + 判据结果 + 链接，用户 2026-12-29 拍板）。
 *
 * 取法：**不以小标题分节、不改工具**，只认回复里以「验证 / 判据 / 测试 / 实测 / 校验」开头的行
 * （行首的 # / 列表符 / 加粗标记先去掉），每行压成一句、截断到 200 字。
 * 代码块里的内容跳过（那是命令原文，不是结果）。最多 5 条。
 *
 * 前缀在这里就剥掉：`buildReportBlock` 落盘时会给每条加统一前缀「判据：」，若这里保留原文的
 * 「验证：」/「测试」等，回传块里就会出现「判据：验证：…」「判据：判据：…」叠字。统一做法是
 * 五类前缀都在解析时剥掉、只存正文，展示层（buildReportBlock）再加唯一的那一个「判据：」。
 */
export function parseReplyChecks(text: string): string[] {
  const out: string[] = []
  let inFence = false
  for (const raw of text.split('\n')) {
    const t = raw.trim()
    if (t.startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const line = t
      .replace(/^(?:#{1,6}\s*|[-*+]\s+|\d+[.)]\s+)/, '')
      .replace(/^\*\*/, '')
      .trim()
    if (!CHECK_LINE_RE.test(line)) continue
    const body = oneLine(line.replace(/`/g, '')).replace(CHECK_PREFIX_RE, '').trim()
    if (body) out.push(body.length > MAX_CHECK_CHARS ? body.slice(0, MAX_CHECK_CHARS) + '…' : body)
    if (out.length >= MAX_CHECKS) break
  }
  return out
}

/**
 * 从成员的最终回复里取出处链接（团队交差结构里的「链接」）：http(s) 地址、按出现顺序去重、最多 5 条。
 * markdown 链接 `[文字](url)` 只取 url；句末的标点不算进链接。
 */
export function parseReplyLinks(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'）)\]，。；、]+/g)) {
    const url = m[0].replace(/[.,;:!?]+$/, '')
    if (url && !out.includes(url)) out.push(url)
    if (out.length >= MAX_LINKS) break
  }
  return out
}

/**
 * 从消息正文里解析回传块（不含标签则 null）。步骤按出现顺序收集（did / hit / fix），
 * 各自缺失即视为「没这一步」——没波折的活只有「做了什么」。
 */
export function parseReportBlock(text: string): MemberReport | null {
  const start = text.indexOf(REPORT_TAG)
  if (start < 0) return null
  const end = text.indexOf(REPORT_END, start)
  if (end < 0) return null
  const lines = text.slice(start + REPORT_TAG.length, end).split('\n')
  const steps: MemberReportStep[] = []
  let member = ''
  let title = ''
  let summary = ''
  let needsVerdict = false
  let files: string[] = []
  let diffNote: string | undefined
  const checks: string[] = []
  const links: string[] = []
  for (const raw of lines) {
    const l = raw.trimEnd()
    if (l.startsWith(R_MEMBER)) member = l.slice(R_MEMBER.length).trim()
    else if (l.startsWith(R_TITLE)) title = l.slice(R_TITLE.length).trim()
    else if (l.startsWith(R_SUMMARY)) summary = l.slice(R_SUMMARY.length).trim()
    else if (l.startsWith(R_NEED)) needsVerdict = l.slice(R_NEED.length).trim() === '需要'
    else if (l.startsWith(R_FILES))
      files = l
        .slice(R_FILES.length)
        .split('、')
        .map((s) => s.trim())
        .filter(Boolean)
    else if (l.startsWith(R_DIFFNOTE)) diffNote = l.slice(R_DIFFNOTE.length).trim() || undefined
    else if (l.startsWith(R_CHECKS)) {
      const c = l.slice(R_CHECKS.length).trim()
      if (c) checks.push(c)
    } else if (l.startsWith(R_LINKS)) {
      const u = l.slice(R_LINKS.length).trim()
      if (u) links.push(u)
    } else if (l.startsWith(R_STEP)) {
      const body = l.slice(R_STEP.length)
      const kind: MemberReportStep['label'] | null = body.startsWith(R_STEP_DID)
        ? 'did'
        : body.startsWith(R_STEP_HIT)
          ? 'hit'
          : body.startsWith(R_STEP_FIX)
            ? 'fix'
            : null
      if (!kind) continue
      const head = kind === 'did' ? R_STEP_DID : kind === 'hit' ? R_STEP_HIT : R_STEP_FIX
      const text2 = body.slice(head.length).trim()
      if (text2) steps.push({ label: kind, text: text2 })
    }
  }
  // id 由成员名 + 标题 + 首步正文派生是**不行的**：同一成员可能先后派同名任务两次，拍板会串到上一次。
  // 交差 id 由写入方（commitMemberReports）生成并塞进块里，解析时在这里取回。
  const idLine = lines.find((l) => l.startsWith(R_ID))
  const id = idLine ? idLine.slice(R_ID.length).trim() : ''
  if (!id || !member) return null
  return {
    id,
    member,
    title,
    summary,
    steps,
    needsVerdict,
    files,
    checks,
    links,
    ...(diffNote ? { diffNote } : {})
  }
}

export interface MemberRef {
  /** 成员会话 id（也是生成头像的种子）。 */
  sessionId: string
  /** 成员名（主对话内唯一，大小写不敏感）。 */
  name: string
  origin: 'created' | 'mention'
  /** 设定来源角色：created = 默认角色 Deva（2026-11-09 前建的是当时主对话的角色），mention = 被 @ 的角色。 */
  personaId: string
  /**
   * 负责的文件夹（绝对路径）；null = 没有文件夹（用户可在成员对话里自己挂）。与成员会话的 focusRoot 同步，读取以成员会话为准
   * （见 chat-members.ts memberFolder）：2026-11-09 前 null 表示「跟随主对话」，那些成员会话的 focusRoot 已是当时主对话的目录。
   */
  root: string | null
  /** 一句话职责。 */
  duty: string
  /**
   * 头像形状（shared/avatar-shape.ts 的形状名）：主智能体建的成员创建时挑定、存下，此后固定。
   * @ 加入的角色用角色自己的头像，不存；2026-11-11 前建的成员没有，显示时按旧取法（legacyAutoShape）现算。
   */
  shape?: string
  addedAt: number
  /** 已移除：不再派任务，成员会话保留。 */
  removed?: boolean
  /** 最近一次的任务标题：主智能体派来的，或用户在成员会话里直接交代的那条消息开头。成员卡片显示它。 */
  task?: string
  /** 最近一次结论（截断）、结局与当时的任务标题。 */
  last?: { text: string; at: number; status: MemberRunStatus; task?: string }
  /**
   * 主智能体派来、还没交差的任务，按派出先后（派出时记下，交差才去掉；被停止、出错或 Deva 重启中断的都留着）：
   * 用户之后在成员会话里接着说话（如「继续」），那一轮就算接着做这几项，结束时照常交回主对话。落盘，重启后仍在。
   * 成员空闲时派来的新任务取代没做完的旧任务；正忙时插进来的追加在后面，各自交差（见 chat-members.ts）。
   * 主智能体 member_stop 叫停、成员被移除时清掉（那是不要了，不是没做完）。
   */
  openTasks?: OpenTask[]
  /** 旧版只记一项（2026-11-13 前）：读取时当作只有这一项的 openTasks（见 chat-members.ts openTasksOf）。 */
  openTask?: OpenTask
  /**
   * 用户在成员会话里亲自改过模型 / 思考等级：此后以成员会话为准，派任务时不再按主对话同步覆盖。
   */
  modelSet?: boolean
  effortSet?: boolean
  /**
   * 这个成员是群会话里的「团队」（#154）：带自己的 worktree，群分发只派给它们。
   *
   * 缺省 / false = **会话内成员**（各负责一个方向、共用主对话的目录）——「转为团队群」时原会话已有的
   * 成员**不升级**成团队，仍然归它自己。真正的区分只看这一个字段，不看有没有 root / 有没有成员。
   */
  team?: boolean
}

/**
 * 一项派来、还没交差的任务。toolUseId = 主对话里 member_send 的调用 id；group = 派出它的主轮 id（要汇总的几项
 * 按它合并唤醒）；task = 任务标题（交差时的标题，旧记录没有）。
 *
 * `wake` 三态（见 `MemberWake`）。旧会话的记录里没有它、只有布尔 `reportToMe`——**读一律经
 * `chat-members.ts` 的 `openTaskWake()` 归一**，不要直接读这两个字段。新派的任务总是写入具体档位：
 * 派单时没传 wake 的，`sendToMember` 当场按 `effectiveWake` 的缺省档（普通会话 `'now'`、群会话 `'group'`）
 * 落下来，重启后接着做时档位不变。
 */
export interface OpenTask {
  toolUseId: string
  wake?: MemberWake
  /** 旧字段（三态之前，2026-12-08 前落的盘）：只在读旧会话时出现，新写入一律不写它。 */
  reportToMe?: boolean
  group: string
  task?: string
  /** 派出时间（`Date.now()`，新派的任务必须写；旧记录没有）。调度表（`scheduleOf`）的 `at` 读它。 */
  at?: number
  /**
   * 这一项会不会动代码 / 产出交付物（#154 群聊两档的凭据，经 `member_send` 的 `code_change` 传入）。
   * 随主对话落盘，重启后仍在——`effectiveWake` 靠它把 `wake: never` 的涉代码派单升回交差档。
   * 缺省 = 不动代码（= 发言档）。见 `chat-members.ts` 的 `parseCodeChange` / `effectiveWake`。
   */
  codeChange?: boolean
}

/**
 * 成员交差时是否唤醒主智能体，三档：
 *
 * - `'never'`：不唤醒，成员以自己的身份在主对话里直接回复用户。**但本对话开了「成员交差回流主智能体」
 *   （#201）时它被归一成 `'group'`** —— 归一在 `chat-members.ts` 的 `effectiveWake`，交付时现读开关。
 * - `'group'`：等**同一轮派出的**、都要唤醒的几项都交差后，唤醒一次汇总（避免一个成员一完成就打一轮）。
 * - `'now'`：这一项一交差**立刻**唤醒，不等同组其余项（`group` 的 `deferred` 压制对它不生效）。
 *
 * 派单时**没传** wake（`undefined`，不是 `'never'`）是缺省档，由 `chat-members.ts` 的 `effectiveWake` 按会话定：
 * 普通会话 `'now'`（逐项交差即唤醒）、群会话 `'group'`（仍攒批）——见 #224。
 *
 * 只在主进程内用（`main/`），渲染层不区分这三档，故不进 `shared/`。
 */
export type MemberWake = 'now' | 'group' | 'never'

export type { MemberRunStatus } from '../../shared/chat-protocol'

export type { MemberProgressGroup } from '../../shared/chat-protocol'

/** 未移除的成员。 */
export function activeMembers(list: MemberRef[] | undefined): MemberRef[] {
  return (list ?? []).filter((m) => !m.removed)
}

/** 按名字找未移除的成员（去掉开头的 @、大小写不敏感）。 */
export function findMember(list: MemberRef[] | undefined, name: string): MemberRef | undefined {
  const want = name.trim().replace(/^@/, '').toLowerCase()
  if (!want) return undefined
  return activeMembers(list).find((m) => m.name.toLowerCase() === want)
}

/** 成员没有文件夹时名单里的写法。 */
export const NO_FOLDER = '未指定'

/** 文件夹在名单与界面上的写法：主对话工作目录下的写相对路径，其余写绝对路径；没有文件夹写「未指定」。 */
export function rootLabel(root: string | null, mainRoot: string | null): string {
  if (!root) return NO_FOLDER
  if (mainRoot) {
    const base = mainRoot.replace(/[\\/]+$/, '')
    const lowerRoot = root.toLowerCase()
    const lowerBase = base.toLowerCase()
    if (lowerRoot === lowerBase) return '项目根目录'
    if (lowerRoot.startsWith(lowerBase) && /[\\/]/.test(root.charAt(base.length)))
      return `${root.slice(base.length + 1).replace(/\\/g, '/')}/`
  }
  return root
}

/**
 * create_member 的 folder 参数 → 绝对路径（相对路径以主对话的当前工作目录为基准，「.」= 它本身）。
 * 空 = 不指定文件夹（null）；没有基准时相对路径解析不了，也是 null（调用方报错）。
 */
export function resolveMemberFolder(folder: string, mainRoot: string | null): string | null {
  const f = folder.trim()
  if (!f) return null
  if (isAbsolute(f)) return resolve(f)
  return mainRoot ? resolve(mainRoot, f) : null
}

// ── 主对话正文 ────────────────────────────────────────────────────────────────

/** 一条真实用户消息的正文（展示层取最后一个 text 块作气泡正文，这里同口径）；不是真实用户消息则 null。 */
export function realUserText(m: Message): string | null {
  if (m.role !== 'user') return null
  if (isCompactionSummary(m) || isAutoNudge(m) || isTaskNotification(m) || isClearedMarker(m)) return null
  if (typeof m.content === 'string') return shownText(m.content)
  if (m.content.some((p) => p.type === 'tool_result')) return null
  for (let i = m.content.length - 1; i >= 0; i--) {
    const p = m.content[i]
    if (p.type === 'text') return shownText(p)
  }
  return ''
}

function assistantText(m: Message): string {
  if (typeof m.content === 'string') return m.content
  return m.content
    .filter((p): p is Extract<typeof p, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n')
}

interface Round {
  user: string
  reply: string
}

/** 每段最多保留的字数：回复保留结尾（最终答复在后），提问保留开头。 */
const ROUND_CHARS = 1500

function clipHead(s: string): string {
  return s.length > ROUND_CHARS ? `${s.slice(0, ROUND_CHARS)}…` : s
}
function clipTail(s: string): string {
  return s.length > ROUND_CHARS ? `…${s.slice(-ROUND_CHARS)}` : s
}

/** 主对话按轮切分的正文：每轮 = 一条真实用户消息 + 其后的助手正文（不含工具调用、思考、通知）。 */
function roundsOf(messages: Message[]): Round[] {
  const out: Round[] = []
  for (const m of messages) {
    const u = realUserText(m)
    if (u !== null) {
      out.push({ user: u.trim(), reply: '' })
      continue
    }
    if (m.role !== 'assistant') continue
    const t = assistantText(m).trim()
    if (!t) continue
    if (!out.length) out.push({ user: '', reply: '' })
    const cur = out[out.length - 1]
    cur.reply = cur.reply ? `${cur.reply}\n${t}` : t
  }
  return out
}

function formatRound(r: Round, owner: string): string {
  const lines: string[] = []
  if (r.user) lines.push(`【用户】${clipHead(r.user)}`)
  if (r.reply) lines.push(`【${owner}】${clipTail(r.reply)}`)
  return lines.join('\n')
}

/**
 * 成员会话里最近一次交差的结论全文（没有则空串）：正常收尾的回复（有正文、没有工具调用），或轮中用 reply_task
 * 先交回的结论，取较晚的那次。member_status 据此给出结论全文。
 */
export function lastReplyText(memberMessages: Message[]): string {
  for (let i = memberMessages.length - 1; i >= 0; i--) {
    const m = memberMessages[i]
    if (m.role !== 'assistant') continue
    if (typeof m.content !== 'string' && m.content.some((p) => p.type === 'tool_use')) {
      // 受理了的 reply_task（结果没报错；被拒的不算交差）。
      const next = memberMessages[i + 1]
      const results = next && typeof next.content !== 'string' ? next.content : []
      for (let j = m.content.length - 1; j >= 0; j--) {
        const p = m.content[j]
        if (p.type !== 'tool_use' || p.name !== 'reply_task') continue
        const ok = results.some((r) => r.type === 'tool_result' && r.toolUseId === p.id && !r.isError)
        const c = (p.input as { conclusion?: unknown } | null)?.conclusion
        if (ok && typeof c === 'string' && c.trim()) return c.trim()
      }
      continue
    }
    const t = assistantText(m).trim()
    if (t) return t
  }
  return ''
}

/** 成员会话里用户最近一次直接说的话（不是主智能体派来的任务；没有则空串）。 */
export function lastDirectUserText(memberMessages: Message[]): string {
  for (let i = memberMessages.length - 1; i >= 0; i--) {
    const t = realUserText(memberMessages[i])
    if (t === null || t.startsWith(MEMBER_TASK_MARKER)) continue
    return t.trim()
  }
  return ''
}

/** 首次派任务时附带的主对话最近几轮正文（含当前这一轮：用户的请求与主智能体派任务前说的话）。 */
export function recentMainContext(messages: Message[], owner: string, rounds = 3): string {
  return roundsOf(messages)
    .slice(-rounds)
    .map((r) => formatRound(r, owner))
    .filter(Boolean)
    .join('\n\n')
}

/** read_main：主对话正文的一页（默认最近 PAGE_ROUNDS 轮；before = 只看第 before 轮之前的，轮号从 1 开始）。 */
const PAGE_ROUNDS = 5
export function readMainPage(messages: Message[], owner: string, before?: number): string {
  const all = roundsOf(messages)
  if (!all.length) return '主对话还没有内容。'
  const end =
    typeof before === 'number' && Number.isFinite(before)
      ? Math.max(0, Math.min(Math.floor(before) - 1, all.length))
      : all.length
  const start = Math.max(0, end - PAGE_ROUNDS)
  if (end <= 0) return '已经到主对话开头了，没有更早的内容。'
  const shown = all.slice(start, end)
  const body = shown.map((r, i) => `── 第 ${start + i + 1} 轮 ──\n${formatRound(r, owner)}`).join('\n\n')
  const tail =
    start > 0
      ? `（主对话共 ${all.length} 轮，以上是第 ${start + 1}–${end} 轮；更早的内容用 read_main 并传 before=${start + 1} 查看。）`
      : `（主对话共 ${all.length} 轮，以上已到开头。）`
  // 每轮的用户消息与回复各只给前 / 后 ROUND_CHARS 字（带「…」）：被截的要读全文，按轮号取。
  const clipped = shown.some((r) => r.user.length > ROUND_CHARS || r.reply.length > ROUND_CHARS)
  const more = clipped ? '\n（带「…」的轮被截短了：要看某一轮的全文，用 read_main 并传 round=轮号。）' : ''
  return `${body}\n\n${tail}${more}`
}

/** read_main 读一轮全文时每次给出的字数：更长的分段读，结果末尾给出下一段的 offset。 */
const ROUND_PAGE_CHARS = 8000

/** read_main 传 round：主对话第 round 轮（从 1 开始）的全文，从 offset 字起最多 ROUND_PAGE_CHARS 字。 */
export function readMainRound(messages: Message[], owner: string, round: number, offset = 0): string {
  const all = roundsOf(messages)
  const n = Math.floor(round)
  if (!all.length) return '主对话还没有内容。'
  if (!Number.isFinite(n) || n < 1 || n > all.length) return `没有第 ${round} 轮：主对话共 ${all.length} 轮（轮号从 1 开始）。`
  const r = all[n - 1]
  const full = [r.user && `【用户】${r.user}`, r.reply && `【${owner}】${r.reply}`].filter(Boolean).join('\n')
  const from = Math.max(0, Math.min(Math.floor(offset) || 0, full.length))
  const to = Math.min(full.length, from + ROUND_PAGE_CHARS)
  const head = `── 第 ${n} 轮${from > 0 ? `（接第 ${from} 字）` : ''} ──`
  const tail =
    to < full.length
      ? `（第 ${n} 轮共 ${full.length} 字，以上是第 ${from + 1}–${to} 字；接着读用 read_main 并传 round=${n}、offset=${to}。）`
      : `（第 ${n} 轮共 ${full.length} 字，已读完。）`
  return `${head}\n${full.slice(from, to)}\n\n${tail}`
}

// ── 任务消息 ──────────────────────────────────────────────────────────────────

/** 旧版任务消息附带的用户原话段（现在不再附，只为解析旧记录保留）。 */
const QUOTE_HEAD = '【用户原话】'
const NOTE_HEAD = '【任务说明】'
const CONTEXT_HEAD = '【主对话最近几轮】（供参考；更早的内容可用 read_main 查看）'
/** 插进成员当前工作的任务附带的说明（只给模型看，成员工作记录里不显示）。 */
const INSERT_HEAD = '【插入说明】'
const INSERT_NOTE =
  `${INSERT_HEAD}这项任务是在你做别的任务时插进来的。它与手上的任务无关、能单独先做完时，做完先用 reply_task 交回它的结论，` +
  '再接着做原来的任务；它是对当前任务的补充说明或修改意见时，合在一起做，最后在最终回复里一并交代。'
/** 任务说明段的标题（旧版叫「X的附注」）。 */
const NOTE_RE = /^【(?:.+的附注|任务说明)】$/
const TITLE_RE = /^【(.+)派来的任务】(.*)$/

/**
 * 派给成员的任务消息正文（成员会话里的一条 user 消息）：标题 + 主智能体写的任务说明（+ 首次派发时主对话最近几轮）。
 * 不附用户原话：任务由主智能体理解后派发，说明里写完整。inserted = 成员正忙、这条插进它当前的工作：末尾附插入说明。
 */
export function buildTaskMessage(p: {
  owner: string
  task: string
  note: string
  context: string
  inserted?: boolean
}): string {
  const lines = [`${MEMBER_TASK_MARKER}【${p.owner}派来的任务】${p.task}`]
  if (p.note) lines.push('', NOTE_HEAD, p.note)
  if (p.context) lines.push('', CONTEXT_HEAD, p.context)
  if (p.inserted) lines.push('', INSERT_NOTE)
  return lines.join('\n')
}

export interface ParsedTask {
  owner: string
  task: string
  quote: string
  note: string
}

/** 解析任务消息（不是任务消息则 null）：成员工作记录据此画「X 派来的任务」。 */
export function parseTaskMessage(text: string): ParsedTask | null {
  if (!text.startsWith(MEMBER_TASK_MARKER)) return null
  const lines = text.slice(MEMBER_TASK_MARKER.length).split('\n')
  const head = TITLE_RE.exec(lines[0] ?? '')
  const out: ParsedTask = { owner: head?.[1] ?? '', task: (head?.[2] ?? '').trim(), quote: '', note: '' }
  let section: 'quote' | 'note' | 'context' | null = null
  const buf: Record<'quote' | 'note', string[]> = { quote: [], note: [] }
  for (const line of lines.slice(1)) {
    if (line.startsWith(QUOTE_HEAD)) section = 'quote'
    else if (NOTE_RE.test(line)) section = 'note'
    else if (line === CONTEXT_HEAD || line.startsWith(INSERT_HEAD)) section = 'context'
    else if (section === 'quote' || section === 'note') buf[section].push(line)
  }
  out.quote = buf.quote.join('\n').trim()
  out.note = buf.note.join('\n').trim()
  return out
}

// ── 工具 ──────────────────────────────────────────────────────────────────────

/** 主对话（主智能体）的成员工具名。 */
export const MAIN_MEMBER_TOOLS = new Set([
  'create_member',
  'member_send',
  'member_stop',
  'member_status',
  // W4：根会话读过改动后提交「能不能合」的判断（见 chat-members.ts recordVerdict）。
  'report_merge_verdict',
  // P2：答复成员的 ask_main 求援（见 chat-members.ts mainMemberTool）。
  'ask_main_reply'
])
/** 成员会话的成员工具名。 */
export const MEMBER_SIDE_TOOLS = new Set(['read_main', 'report_to_main', 'reply_task', 'ask_main'])

/**
 * 按需加载的成员工具（见 tool-search.ts）：没有成员的对话用不上，工具表里只留这句话与参数骨架；有成员时用法随
 * 成员名单附上（见 chat.ts），模型用到时已看过完整说明。create_member 不按需加载（「默认不建成员」须在决定前看到），
 * member_stop 本身就短。
 */
export const DEFERRED_MEMBER_TOOLS: Record<string, string> = {
  member_send: '把任务（或对上次结果的修改意见）交给一个项目成员，成员在后台完成。',
  member_status: '查看项目成员的当前状态与最近一次结论。',
  set_member_model:
    '把一个成员按任务需要换到更合适的模型（仅在本对话授权 AI 自主切换成员模型时生效）。'
}

/**
 * 主智能体的成员工具：创建、派任务、中止、查状态。描述写死（名单随消息下发），工具表稳定，提示缓存不受增减成员影响。
 * 这里是完整定义；进工具表前按 DEFERRED_MEMBER_TOOLS 换成按需加载的版本（见 chat.ts）。
 */
export function mainMemberTools(): ToolSpec[] {
  return [
    {
      name: 'create_member',
      description:
        `创建一个项目成员：成员在自己的独立会话里、以默认角色 Deva 的设定工作，长期负责项目里的一块（通常是一个文件夹），由你用 member_send 派任务。默认不建成员：同一个项目分几块的工作，你自己做，或用 run_subagent 分头并行。只有同时满足两点才使用：① 这块工作和其他部分差别大——在不同的目录或仓库、技术栈不同，或是不同的工作场景（如部署、测试、功能开发）；② 这块工作在本对话里会持续、反复地做（多轮修改、反复验证），值得保留它自己的上下文。一次性的任务即使跨了几块，也用 run_subagent；调研、小事不建成员。用户明确要求时照做。你为分工建过成员后（你是管理者），与现有成员都不相关的新项目或工作块，直接新建成员负责，不受第②点限制；用户 @ 请来的协助者不算分工，不改变这条。建之前先了解项目结构，一块一个成员。成员最多 ${MAX_MEMBERS} 个；现有成员见系统随消息附带的【成员名单】。用户在消息里 @ 一个角色时，系统会自动把它加为成员，无需调用本工具。`,
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: `成员名，按职责起，最多 ${MEMBER_NAME_MAX} 个字，如「前端」「后端」「部署」。同一对话内不能重名。`
          },
          folder: {
            type: 'string',
            description:
              '它负责的文件夹：相对当前工作目录的路径（如 web，不存在会自动建好；整个当前工作目录写 .）或已存在的绝对路径。省略表示不指定文件夹（成员没有工作目录，用户之后可以在成员的对话里为它选）。'
          },
          pick_folder: {
            type: 'boolean',
            description:
              '不知道它负责的文件夹在哪（不在当前工作目录下，用户也没给路径）时设为 true：系统会在对话里请用户点选文件夹，不要用文字问路径。'
          },
          duty: { type: 'string', description: '一句话职责，如「负责前端，React + Vite」。' }
        },
        required: ['name', 'duty']
      }
    },
    {
      name: 'member_send',
      description:
        '把任务交给一个成员，成员在后台工作。成员负责的文件夹里的工作（读代码、排查、验证、修改、跑构建）都交给它，不要自己先查一遍再派。' +
        '成员看不到你和用户的对话（只有第一次派任务时附上主对话最近几轮，之后它需要时自己用 read_main 翻），所以在 message 里把任务写完整：要做什么、范围（哪些模块 / 文件）、已知的事实（需求单内容、报错原文、截图位置等原样附上）、约束（如只查不改）和怎样算完成。忠实于用户的要求，不擅自扩大范围。' +
        '成员工作中需要用户回答或批准时，会直接向用户提问、提交计划，不经过你。成员完成后默认回流到你这里（普通会话的缺省档就是 now）：系统会唤醒你、由你判断后再回复用户；只有显式传 wake: \'never\' 且本对话没开「成员交差回流主智能体」（设置项）时，它才以自己的身份（头像和名字）在对话里直接回复用户（不经过你），你的历史里也会有这条，不必再转述。成员出错时用户看不到，系统会唤醒你处理。' +
        '需要你接着处理结果时（要据此安排下一步、要把几个成员的结果合起来、或用户要你汇总），用 wake 指定这一项的唤醒档位：' +
        "`wake: 'group'` 等同一轮派出的几项都交差后一起唤醒你（要汇总几项结果时传它）；`wake: 'now'` 这一项一交差就立刻唤醒你、不等同组；" +
        '不传 wake 时按会话定：普通会话默认 now（这一项一交差就唤醒你，逐项处理，不必再指定）；群会话仍是 group（同一轮派出的几项都交差后一起唤醒你）。显式传 never 照旧：本对话开了「成员交差回流主智能体」就等同 group，没开就是成员完成后以自己的身份直接回复用户（群聊里 never 且不涉代码 = 发言档）。成员发现要你处理时（如要用它没有的工具），也会自己把结论交给你并唤醒你。' +
        '**群聊（团队群）里分两档，由 wake + code_change 决定，不看设置开关**：' +
        '① **发言档**（开会讨论、用户 @ 团队问一句）—— `wake: \'never\'` 且不传 `code_change`：团队以它自己的身份直连群发言，不回流群管理，你用 `member_send` 叫某个方向的团队负责人表态就传这一档；' +
        '② **交差档**（派任务、产出交付物、会动代码的一切情形）—— `wake: \'group\'`（必须，群会话恒回流、设置开关关不掉），并且**会动代码 / 产出交付物时传 `code_change: true`**：团队交差后结论先回流群管理、由它汇总后再回群，不直接刷进群；' +
        '派单时只传 `wake: \'never\'` 却会动代码的，系统会按 `code_change: true` 把它升回交差档——所以涉代码的派单两样都要给（`wake: \'group\'` 且 `code_change: true`）。群里的 `@某团队` 是叫它发言，不是派任务。' +
        '成员没有创建角色、技能、MCP、定时任务和呈交文件的工具，这些事你自己做，不要派给成员；用户点名要成员做也一样，由你来做并简短说明。' +
        '派出后不要等待、轮询或猜测它的结果，可以接着派其他成员、做别的事，或先简短回复用户。多个成员可以同时工作。对成员上一次结果的修改意见也用它转交。成员正在忙时，这条会插入它当前的工作。',
      inputSchema: {
        type: 'object',
        properties: {
          member: { type: 'string', description: '成员名（见【成员名单】）。' },
          task: { type: 'string', description: '任务标题，10 个字左右，会显示在界面上。' },
          message: {
            type: 'string',
            description: '任务说明：要做什么、范围、已知事实（原样附上需求单 / 报错等）、约束和完成标准。成员只看得到这段（与标题），写完整。'
          },
          wake: {
            type: 'string',
            enum: ['now', 'group', 'never'],
            description:
              "这一项交差时要不要唤醒你处理结果。不传：普通会话默认 'now'（这一项一交差就立刻唤醒你）、群会话仍是 'group'（等同一轮派出的几项都交差后一起唤醒你）；'group'：等同一轮派出的几项都交差后一起唤醒你，适合要汇总几项结果、或据此安排下一步；'now'：一交差就立刻唤醒、不等同组（会让主对话多起一轮，只有它单独就很急时才用）；'never'：不要求唤醒——本对话开了「成员交差回流主智能体」就等同 'group'，没开就是成员以自己的身份直接回复用户。群聊（团队群）里：派任务 / 会动代码用 'group'（恒回流群管理）；只有叫团队发言（讨论、被 @ 问一句）才用 'never' 且不传 code_change。"
          },
          code_change: {
            type: 'boolean',
            description:
              '这一项会不会动代码 / 产出交付物（群聊两档的凭据）。会动代码、写文件、跑构建、产出交付物时传 true；纯讨论 / 只读咨询不传。群聊里 `wake: never` 且没传它 = 发言档（团队直接回复群）；传了它即使 wake 给了 never 也按交差档回流群管理（群会话的开关关不掉）。'
          },
          report_to_me: {
            type: 'boolean',
            description:
              '兼容旧参数，等价于 wake 传 group（true）/ never（false）。新调用不要再传它，用 wake。'
          }
        },
        required: ['member', 'task', 'message']
      }
    },
    {
      name: 'member_stop',
      description: '中止一个成员当前的任务。只在用户要求停下，或这项任务已不再需要时使用。',
      inputSchema: {
        type: 'object',
        properties: { member: { type: 'string', description: '成员名。' } },
        required: ['member']
      }
    },
    {
      name: 'member_status',
      description:
        '查看成员的当前状态与最近一次结论：谁在工作（正在做什么、已用多久）、谁在等用户回答或批准、最近一次交差的结论全文。' +
        '用户问进展、要你汇总各成员的情况，或较早的交差内容已被压缩成摘要时使用。不要为了等结果反复调用：成员完成后系统会转告。',
      inputSchema: {
        type: 'object',
        properties: { member: { type: 'string', description: '可选：只看这个成员；省略则看全部成员。' } }
      }
    },
    {
      name: 'set_member_model',
      description:
        '把一个成员换到更合适的模型（按这项任务的能力 / 成本需要）。' +
        '只有本对话已授权「允许 AI 自主切换成员模型」时才会生效；未授权会被拒绝（那时请让用户决定，不要反复尝试）。' +
        '只改这个成员的模型，不动你自己（主对话）的模型、全局默认和角色偏好；换完从它下一轮开始生效，不影响正在进行的这一轮。' +
        '目标必须是已配置且当前可用的模型（用 providerId:modelId 的引用）；已经是这个模型时无需调用。',
      inputSchema: {
        type: 'object',
        properties: {
          member: { type: 'string', description: '成员名（见【成员名单】）。' },
          model: {
            type: 'string',
            description: '要换成的模型引用 `providerId:modelId`（从已配置的可用模型里选）。'
          },
          target: {
            type: 'object',
            description:
              '可选：这次切换是为了哪张**工作项（item）卡**。给了就在那张卡上留一条带 operationId 的留痕；' +
              '不给就不写看板（绝不默认落到某张流程卡，也不按标题匹配）。只填 board_get 读到的 cardId 与 revision。',
            properties: {
              cardId: { type: 'string', description: '目标工作项卡的 id。' },
              revision: { type: 'number', description: '读卡时看到的 revision。' }
            },
            required: ['cardId']
          }
        },
        required: ['member', 'model']
      }
    },
    {
      name: 'report_merge_verdict',
      description:
        '对刚交差的那项改动给出「能不能合」的判断，显示在用户看到的回传卡上（用户据此拍板合并还是先不合）。' +
        '只在收到「成员交差、要你判断能不能合」的通知时用：那时通知里已经带着系统预取的改动（diff），' +
        '你要**读过它**再判断，依据里点出实际改了什么，而不是「改了 N 个文件」。' +
        '用户拍板之前可以改口（重新提交会更新为最新一份）；拍板之后就不能再改。' +
        '不要用它汇报进展、总结对话或回答用户别的问题。',
      inputSchema: {
        type: 'object',
        properties: {
          report: {
            type: 'string',
            description: '这次判断针对的交差编号（通知正文里写的「这条交差的编号是 …」）。同时有几条待判断时必须填，只有一条时可省。'
          },
          conclusion: {
            type: 'string',
            enum: ['merge', 'hold'],
            description:
              'merge = 能合（改动完整、与任务一致、没发现会坏的地方）；hold = 先别合（有风险、没做完、或与别的改动冲突）。'
          },
          why: {
            type: 'string',
            description:
              '判断依据（1-3 句）：读到了什么、据此说什么。必须点出实际改动内容（哪个文件改了什么逻辑），不是文件数量或有无冲突这种计数。'
          },
          files: {
            type: 'array',
            description: '读过的每个改动文件各一句「改了什么、为什么」。只列真读过的，没读过的不要写。',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: '文件路径（相对仓库根，同 diff 里显示的那样）。' },
                note: { type: 'string', description: '一句话：这个文件改了什么、为什么改。' }
              },
              required: ['path', 'note']
            }
          },
          risk: { type: 'string', description: '发现的唯一风险（可选）；没有就不填，不要写「无风险」这种话。' }
        },
        required: ['conclusion', 'why', 'files']
      }
    },
    // P2：答复成员的 ask_main 求援。不按需加载——它只在「成员正在等你」那一刻有用，模型得当场看见它。
    askMainReplyTool()
  ]
}

/** 成员会话的 read_main 工具：往前翻主对话的正文。 */
export function readMainTool(): ToolSpec {
  return {
    name: 'read_main',
    description:
      '往前翻主对话（用户与主 Agent 的对话）的正文：用户的消息和主 Agent 的回复（含其他成员的交差），不含工具调用与思考过程。' +
      '不传参数时返回最近几轮，每轮较长的内容会截短（带「…」）；传 before 往前翻页；传 round 读某一轮的全文（很长时分段，结果末尾给出下一段的 offset）。',
    inputSchema: {
      type: 'object',
      properties: {
        before: { type: 'number', description: '只看第 before 轮之前的内容（轮号从 1 开始，见上一次结果末尾的提示）。' },
        round: { type: 'number', description: '读第 round 轮的全文（轮号见翻页结果里的「第 N 轮」）。' },
        offset: { type: 'number', description: '与 round 一起用：从第 offset 字接着读（见上一次结果末尾的提示）。' }
      }
    }
  }
}

/**
 * 成员会话的 report_to_main 工具：本轮的结论交给主智能体处理（唤醒它），不以成员的身份直接回复用户。
 * 成员自己判断：要做的事得用它没有的工具（创建角色 / 技能 / MCP / 定时任务、呈交文件），或要别的成员配合、要主智能体
 * 据此安排下一步。效果在本轮结束时生效（见 chat-members.ts reportMemberTurn），最终回复照常写，作为交给主智能体的结论。
 */
export function reportToMainTool(): ToolSpec {
  return {
    name: 'report_to_main',
    description:
      '本轮结束时，把你的结论交给主 Agent 处理（会唤醒它），而不是以你的身份直接回复用户。以下情况使用：' +
      '① 要做的事需要你没有的工具——创建角色、技能、MCP 或定时任务，把文件呈交给用户，这些只有主 Agent 能做；' +
      '② 需要别的成员配合（改不归你负责的部分）；③ 你的结果需要主 Agent 据此安排下一步。' +
      '调用后照常写完最终回复，它会作为结论交给主 Agent：写清要它做什么，并原样附上它需要的材料（如角色草案全文）——主 Agent 看不到你的工具调用和结果。' +
      // 行首词与小标题白名单和 parseReplySteps 一致：回传卡靠它抽执行步骤，成员不按此分段则步骤为空。
      '最终回复里按「做了什么 / 遇到什么 / 怎么解决」各自单独起行分步写（没波折的只写「做了什么」），主对话的回传卡据此展示你的执行步骤。' +
      '自己能做完的事不要用它；一轮只需调用一次。',
    inputSchema: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: '一句话说明要主 Agent 做什么（20 字以内），会显示在主对话里，如「用草案生成角色名片」「请后端改接口返回格式」。'
        }
      },
      required: ['reason']
    }
  }
}

/**
 * 成员会话的 reply_task 工具：不等本轮结束，先交回其中一项派来的任务的结论（成员正忙时插进来、与手上的任务无关的
 * 那项）。交差方式与本轮结束时相同：派任务时 wake 不是 'never' 的交给主智能体处理，其余按本对话的设置
 * （开了「成员交差回流」就回流主智能体，没开则以成员的身份回复用户，见 chat-members.ts replyTask）。
 * 补充说明一类的插入不用它，合进最终回复一并交代。
 */
export function replyTaskTool(): ToolSpec {
  return {
    name: 'reply_task',
    description:
      '先交回一项派来的任务的结论，不等本轮结束。只在手上同时有几项派来的任务（工作中又插进来新任务）、其中一项与其余的无关且已经做完时使用：' +
      '结论马上交回（交给主 Agent 还是以你的身份回复用户，按派发的唤醒要求与本对话的设置来），你接着做其余的任务。' +
      // 与 report_to_main 同口径：结论里的执行步骤按 parseReplySteps 的小标题白名单分段，回传卡据此展开。
      '结论里按「做了什么 / 遇到什么 / 怎么解决」各自单独起行分步写（没波折的只写「做了什么」）。' +
      '插进来的是对当前任务的补充说明、修改意见或与它相关的事时不要用它，合在一起做，最后在最终回复里一并交代。' +
      '只剩一项任务时不要用它，直接写最终回复。每项任务只交一次：交过的，最终回复里不要再重复它的结论。',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '要交回的任务标题：任务消息开头「【…派来的任务】」后面的标题，原样填写。'
        },
        conclusion: {
          type: 'string',
          description:
            '这项任务的结论，按最终回复的要求写（直接写结果，写明做了什么、验证情况、遗留问题），会原样交给用户或主 Agent——他们看不到你的工具调用和结果。'
        }
      },
      required: ['task', 'conclusion']
    }
  }
}

/**
 * 成员会话的 ask_main 工具：向主智能体求援并**等它答复**，答复到了继续干活（不是交差）。
 *
 * 与另外两个工具的分界：
 * - 问用户 → `ask_user`（成员自己就能问，不用经过主智能体）；
 * - 交回结论、结束这一轮 → `report_to_main` / `reply_task`；
 * - **只要一句话（调度、改范围、主智能体才知道的事）且还要接着干 → 本工具**。
 *
 * 叫醒主会话与 `wake` 档位无关：`never` 派来的成员求助照样能叫醒它（见 chat-members.ts memberSideTool）。
 */
export function askMainTool(): ToolSpec {
  return {
    name: 'ask_main',
    description:
      '向主 Agent 问一句话、等它答复后继续干活（不结束这一轮）。**只在你不该自己拿主意时用**：' +
      '① 要做的事超出你这一块的范围（该改哪、要不要改、算不算你的活）；② 需要它调度——派别的成员配合、和别人的改动会撞、谁先做；' +
      '③ 只有它知道的事（用户的整体意图、它之前跟用户定的方案）。' +
      '能自己判断的（读代码、查事实、按职责该你决定的）不要问，先自己定；问用户能答的也用 ask_user，不必绕它。' +
      '一轮只能问一次，问之前把问题写成它能直接回答的一句话，并在 why 里说清为什么非问不可（它要据此决定是自己答还是转问用户）。' +
      '答复只是话，不是授权：取消列、草稿转正、删卡这类仍需用户在界面上确认。',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '要问主 Agent 什么，写完整（它看不到你这一轮在干什么，只有你这条消息）；一句话能答最好。'
        },
        why: {
          type: 'string',
          description: '一句话说明为什么非问不可（为什么要它决定 / 为什么不自己定），它会据此判断要不要打断用户。'
        }
      },
      required: ['question', 'why']
    }
  }
}

/**
 * 主对话的 ask_main_reply 工具：答复某个成员的 `ask_main` 求援。
 *
 * 用户拍板的处理口径写在描述里：**你先判断，能自己答就答，答不了再升级给用户（用 ask_user）**——不是每条求助都转手。
 * 另有一条硬边界：**答复只是话，不是授权**。取消列 / 草稿转正 / 删卡这类走 `requireHuman`（界面上的确认），
 * 主智能体在答复里写「同意」不能替代用户点那一按。
 */
export function askMainReplyTool(): ToolSpec {
  return {
    name: 'ask_main_reply',
    description:
      '答复成员的 ask_main 求援，成员收到后用你的话继续干活。key 从通知里取（「求援编号」）。' +
      '**先自己判断要不要答**：它问的是调度、范围、你不知道它那块的具体情况——这种你直接答，不必打扰用户；' +
      '只有涉及「用户想要什么 / 要不要改用户已经定下的东西 / 取消、转正、删这类要用户拍板的操作」才转去问用户（用 ask_user），' +
      '拿到用户的答复后再用本工具回给它。内容写具体结论，不要写「你自己看着办」，它没法执行。' +
      '**你的答复只是话，不是授权**：需要用户确认的操作（取消列、草稿转正、删卡）仍要用户在界面上点，你写「同意」不算数。',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: '求援编号：通知里写着「求援编号 xxxxx」，原样填，不要自己编。'
        },
        answer: {
          type: 'string',
          description: '答复内容：写具体结论或要他怎么做；你转问过用户的，把用户的答复转述给它。'
        }
      },
      required: ['key', 'answer']
    }
  }
}
