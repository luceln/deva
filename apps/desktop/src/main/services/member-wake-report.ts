/**
 * 「成员交差回流主智能体」开关（#201）的读写与判定入口。
 *
 * ## 口径（用户已确认，决策 eec4588b）
 *  1. **全局层 = 默认值**：`config.json` 的 `memberWakeReport.default`（设置页那一项「新建会话默认是否回流」），
 *     出厂 **true**。改它只改默认值，不去改写已有会话各自的设置。
 *  2. **会话层 = 真正生效的那一层**：`StoredSession.memberWakeReport`（`undefined` = 跟随全局默认），
 *     可覆盖全局——这也是用户说的「设置里给个开关」真正落的那一格。
 *  3. **群聊层 = 强制**：`group === true` 的会话在交差档恒回流、任何设置都关不掉（#154 已落 `StoredSession.group`，
 *     判定见 `memberWakeReportOn` 里的 `if (session.group === true) return true`）。
 *  优先级：群聊强制 > 会话设置 > 全局默认。
 *
 * ## 只管「交差」这一档
 * 开关管的是成员**任务完成**时回不回流主智能体（判定在 `chat-members.ts` 的 `effectiveWake`），
 * 不管讨论期的「发言档」：群聊里各团队的观点仍以团队身份直连群。
 *
 * ## 什么时候读
 * **交付时读**（`effectiveWake` 每次交差现读），不在派发时把结论写进派发的 `wake`：这样在飞的派发也跟着
 * 开关变化生效，且不把开关状态冻结进历史。三个地方必须同源（只改一处会出现「提示说交给主智能体了却不唤醒」）：
 * `planConclusion`（分流）、`recordConclusion`（进度提示）、`sendToMember`（回执文案）。
 */
import { getConfig, isConfigHeld, setConfigDetailed } from './config'
import { getSession, save as saveProject } from './chat-store'
import { publishSessionsChanged } from './chat-bus'

/** 出厂默认：新建会话的成员交差默认回流主智能体（用户原话「我个人更喜欢通过主智能体帮我梳理判断处理」）。 */
export const DEFAULT_MEMBER_WAKE_REPORT = true

/** `config.json` 顶层 `memberWakeReport` 段现在的原始内容（写回时先摊开它，别把同段的其它键冲掉）。 */
function section(): Record<string, unknown> {
  const v = getConfig().memberWakeReport
  return v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {}
}

/**
 * 全局默认（`config.json` 的 `memberWakeReport.default` = 「新建会话默认是否回流」）。
 * 严格 `=== false` 才算关；缺省、手改坏、非布尔一律按出厂默认 **true**——要关掉必须是显式的设置动作。
 */
export function readMemberWakeReportDefault(): boolean {
  return section().default === false ? false : DEFAULT_MEMBER_WAKE_REPORT
}

/**
 * 写全局默认，返回是否落到了磁盘。
 * 值没变就短路返回 true（同值连设两次幂等，不多一次写盘）；配置导入中（`isConfigHeld`）与写盘失败都返回 false
 * 且不写（同 updater 的 setAcceptPreview 口径，内存里的 config 也由 setConfigDetailed 回滚）。
 */
export function setMemberWakeReportDefault(enabled: boolean): boolean {
  const next = enabled === true
  if (readMemberWakeReportDefault() === next) return true
  if (isConfigHeld()) return false
  const r = setConfigDetailed({ memberWakeReport: { ...section(), default: next } })
  if (!r.ok) {
    console.warn(`[member-wake-report] 写「成员交差回流默认」失败：${r.code ?? 'unknown'}`)
    return false
  }
  return true
}

/**
 * 这个会话里成员交差要不要回流主智能体（有效值，主进程唯一判定）。
 *
 * `session.memberWakeReport` 显式设过就按它（会话层覆盖全局）；`undefined`（从没设过、用户选了「恢复跟随
 * 全局」、以及本功能上线前的旧会话）按全局默认。`session` 缺失（会话已删 / 还没建档）时不启用本开关，保持原行为。
 */
export function memberWakeReportOn(
  session: { memberWakeReport?: boolean; group?: boolean } | undefined
): boolean {
  if (!session) return false
  /*
   * 群聊层（#154）：`group === true` 的会话在交差档恒回流、任何设置都关不掉——优先于会话设置与全局默认。
   *
   * 只管**交差档**（`chat-members.ts` 的 `effectiveWake`）：发言档（`wake === 'never'` 且 `codeChange !== true`）
   * 的豁免判在 effectiveWake 里、根本不经过这里；这里的 true 意思只是「一切交差都回流群管理」。
   */
  if (session.group === true) return true
  const v = session.memberWakeReport
  if (v === true || v === false) return v
  return readMemberWakeReportDefault()
}

/**
 * 会话层**显式设置**的那一格（界面读的三态）：`true` / `false` = 本对话自己设过；`null` = 没显式设过
 * （`StoredSession.memberWakeReport === undefined`，跟随全局默认）。
 *
 * 为什么回三态而不是只回有效值：界面要分清「跟随全局」与「显式设成与全局相同」——只回有效值这两态分不开。
 * 有效值（真正生效的判定）走 `memberWakeReportOn`，两者别混。
 */
export function getMemberWakeReportSetting(mainId: string): boolean | null {
  if (typeof mainId !== 'string' || !mainId) return null
  const v = getSession(mainId)?.memberWakeReport
  return v === true || v === false ? v : null
}

/**
 * 设置本对话的开关并落盘。`enabled = null` = 恢复跟随全局默认（删掉会话属性）。
 *
 * 值没变就不写盘（幂等）；落盘失败时把内存回滚，避免「界面显示已开、重启又变回关」
 * （同 setMemberModelAutonomy）。会话不存在（尚未建档）时无处可存，返回 false。
 */
export function setMemberWakeReport(mainId: string, enabled: boolean | null): boolean {
  if (typeof mainId !== 'string' || !mainId) return false
  const session = getSession(mainId)
  if (!session) return false
  const prev = session.memberWakeReport
  const next = enabled === true ? true : enabled === false ? false : undefined
  if (prev === next) return true
  if (next === undefined) delete session.memberWakeReport
  else session.memberWakeReport = next
  const wrote = saveProject(mainId)
  if (!wrote) {
    if (prev === undefined) delete session.memberWakeReport
    else session.memberWakeReport = prev
    return false
  }
  publishSessionsChanged()
  return true
}
