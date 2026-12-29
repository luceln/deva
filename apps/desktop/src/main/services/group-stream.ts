/**
 * 团队群（`#154`）的消息流投影：把群会话的展示消息分成「用户说的 / 团队以自己身份说的 / 群管理说的」
 * 三类，供界面与判据区分**发言档**（团队身份直连群）与**交差档**（回流群管理、由群管理汇总回群）。
 *
 * ## 为什么用投影而不是新落一层数据
 *
 * 成员交差的两条路已经在 `chat-members.ts` 里落成了消息：
 *  - **发言档**（`effectiveWake === 'never'`）：`commitMemberReports` 写一条不显示的成员通知
 *    + 一条以「<团队名>已完成：<任务>」开头的回复，界面按成员头像与名字画（电脑端 `Conversation.tsx`
 *    的 `reportOf`、手机端 `remote/web/views.ts` 的 `reportOf` 是同一套判法）；
 *  - **交差档**（回流）：成员结论走通知唤醒群管理（`enqueueNotice`），群管理汇总后再回复群
 *    —— 群里那条是**群管理自己**的回复，不是团队身份的消息。
 *
 * 所以「这条是团队说的还是群管理说的」完全由消息本身决定，不需要新字段。本文件只做归类，
 * 判法必须与上面两处 `reportOf` 一致（前一条是 quiet 通知 + 本条以通知标题开头 + 标题以成员名开头）。
 */
import { displayOf } from './chat-display'
import { getSession } from './chat-store'

/** 一条群消息流的条目。 */
export interface GroupStreamEntry {
  /** 谁说的：`user` 用户本人；`team` 团队以自己身份直连群（发言档）；`manager` 群管理（含交差汇总）。 */
  from: 'user' | 'team' | 'manager'
  /** `from === 'team'` 时的团队名（名单里那个名字，含已移除的）。 */
  team?: string
  /** `from === 'manager'` 且这一轮是「成员交差回流后的汇总」时为 true（群管理汇总回群那条）。 */
  summary?: boolean
  /** 展示用正文（团队发言已去掉「<团队名>已完成：<任务>」那行标题）。 */
  text: string
}

/**
 * 群会话的消息流（按展示顺序）。**只读**，不改任何状态。
 *
 * 不属于群会话（`group !== true`）时返回空数组：这个投影只对团队群有意义。
 */
export function groupStreamOf(sessionId: string): GroupStreamEntry[] {
  const s = getSession(sessionId)
  if (!s || s.group !== true) return []
  const msgs = displayOf(s)
  const members = s.members ?? []
  const out: GroupStreamEntry[] = []
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i]
    if (m.role === 'user') {
      // 轮起点（成员交差的通知 / 定时任务告知 / 需求卡）：不是用户说的话，不进流
      if (m.quiet) continue
      if (m.notify) continue
      if (!m.text.trim()) continue
      out.push({ from: 'user', text: m.text })
      continue
    }
    const prev = msgs[i - 1]
    const first = m.blocks[0]
    /*
     * 上一轮起点是 quiet 的「成员通知」吗：`chat-display.ts:412` 只在正文含 `MEMBER_NOTICE_TAG`
     * （或非待处理的定时任务告知）时置 quiet，这里排掉定时任务告知，剩下的就是成员交差的通知。
     */
    const prevQuiet = !!prev && prev.role === 'user' && prev.quiet === true && !prev.handoff
    const headline = prevQuiet && prev.role === 'user' ? textOfUser(prev) : ''
    const teamName =
      headline && first?.kind === 'text' && first.text.startsWith(headline)
        ? teamNameOf(headline, members)
        : undefined
    if (teamName && first && first.kind === 'text') {
      // 发言档（wake: never 且不涉代码）：团队以自己身份直连群（同一判法在 Conversation.tsx / views.ts 的 reportOf）
      out.push({
        from: 'team',
        team: teamName,
        text: first.text.slice(headline.length).replace(/^\s+/, '')
      })
      continue
    }
    // 其余都是群管理自己的回复；紧跟在成员通知后的那一轮 = 成员交差回流后群管理的汇总
    const summary = prevQuiet
    const text = m.blocks
      .map((b) => (b.kind === 'text' ? b.text : ''))
      .join('')
      .trim()
    if (!text) continue
    out.push({ from: 'manager', ...(summary ? { summary: true } : {}), text })
  }
  return out
}

/** 一条用户展示消息的正文（quiet 通知的标题就写在 text 里）。 */
function textOfUser(m: Extract<ReturnType<typeof displayOf>[number], { role: 'user' }>): string {
  return (m.text ?? '').trim()
}

/** 从「<团队名>已完成：<任务>」这样的标题里认出团队名（名单里最长的那个前缀，含已移除的）。 */
function teamNameOf(
  headline: string,
  members: { name: string }[]
): string | undefined {
  const lower = headline.toLowerCase()
  return members
    .filter((x) => x.name && lower.startsWith(x.name.toLowerCase()))
    .sort((a, b) => b.name.length - a.name.length)[0]?.name
}
