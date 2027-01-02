import { TextQuote, X } from 'lucide-react'
import { quotePlain, withQuote } from '../../../shared/quote'
import type { ComposerAttachments, ComposerExt, ComposerSuggestItem } from '../../../mobile/app-bridge'
import type { PlusMember } from '../../plus-types'
import { t } from '../../strings'
import { setDraftQuote, setDraftText, takeDraftAttachments, type ComposerDraft } from './composer-draft'
import { buildSuggest, pickComposer } from './composer-suggest'

/**
 * #121 阶段 2 手机端输入框能力：把电脑端 Composer 的引用条 / `/` 指令 / `@` 提及 / 回合中插入交给原版 `Composer`
 * 的通用接缝（`mobile/app-bridge.ts` 的 `ComposerExt`），自身不含输入框骨架。
 *
 * 口径与电脑端 `renderer/src/redesign/Composer.tsx` 逐条对齐：
 *  - 引用：一次一条，再引用就替换；随草稿按会话保存；发送时拼在正文前面（`withQuote`），只有引用也能发；
 *  - `/` 指令：只在整条输入框只有这个词时给候选（`/compact` 照常发送给主进程，`/rewind` 是本地指令，唤出回滚面板）；
 *    回合进行中这两个都不插入（原样留在输入框）；
 *  - `@` 提及：只主对话给（成员会话不给，主进程也不认），第一项「新建成员」，其后本对话成员（标「成员」），再后其他已启用的角色。
 */

/** `/` 指令候选：`/compact` 总在；`/rewind` 只在电脑端声明了 rewind 能力时给（否则选了也开不了面板）。 */
export function buildCommands(canRewind: boolean): ComposerSuggestItem[] {
  const out: ComposerSuggestItem[] = [
    { key: 'cmd:compact', name: 'compact', label: '/compact', desc: t('composerCmdCompact') }
  ]
  if (canRewind) out.push({ key: 'cmd:rewind', name: 'rewind', label: '/rewind', desc: t('composerCmdRewind') })
  return out
}

/**
 * `@` 提及候选（与电脑端 `ChatFirstShell.tsx` 的 `mentionables` 同序同源）：
 * 新建成员 → 本对话成员（标「成员」）→ 其他已启用角色（@ 即加入本对话）。成员会话返回空数组（不给 @ 联想）。
 */
export function buildMentionables(args: {
  member: PlusMember | undefined
  sessionMembers: PlusMember[]
  personas: Map<string, { id: string; name: string; description: string; enabled: boolean }>
  ownerId: string
  ownerName: string
}): ComposerSuggestItem[] {
  const { member, sessionMembers, personas, ownerId, ownerName } = args
  if (member) return []
  const out: ComposerSuggestItem[] = [
    {
      key: 'new-member',
      name: t('composerNewToken'),
      label: `@${t('composerNewMember')}`,
      desc: t('composerNewMemberDesc', { owner: ownerName })
    }
  ]
  for (const m of sessionMembers) {
    if (m.removed) continue
    out.push({ key: `m:${m.id}`, name: m.name, label: `@${m.name}`, desc: m.duty, tag: t('composerMemberTag') })
  }
  const hint = t('composerMentionJoin', { owner: ownerName })
  for (const p of personas.values()) {
    if (!p.enabled || p.id === ownerId) continue
    if (out.some((c) => c.key !== 'new-member' && !c.key.startsWith('m:') && c.name === p.name)) continue
    out.push({ key: `p:${p.id}`, name: p.name, label: `@${p.name}`, desc: p.description || hint })
  }
  return out
}

/** 引用条（输入框上方一行）：显示引用纯文字（空白并成一个空格），点 ✕ 取消引用；完整引用在 title 里。 */
function QuoteBar({ quote, onRemove }: { quote: string; onRemove(): void }): React.JSX.Element {
  return (
    <div className="cmp__quote">
      <TextQuote size={13} aria-hidden className="cmp__quote-ico" />
      <span className="cmp__quote-text" title={quotePlain(quote, true)}>
        {quotePlain(quote)}
      </span>
      <button type="button" className="cmp__quote-x" aria-label={t('composerQuoteRemove')} title={t('composerQuoteRemove')} onClick={onRemove}>
        <X size={14} strokeWidth={2.2} />
      </button>
    </div>
  )
}

export interface ComposerHost {
  sid: string
  /** 该会话当前的草稿（正文 + 引用条，见 composer-draft.ts）；由 bridge 订阅后传进来。 */
  draft: ComposerDraft
  /** #286：撤回排队消息后待放回输入框的附件（见 composer-draft.ts）。 */
  attachments: ComposerAttachments
  /** `/` 指令候选（见 buildCommands）。 */
  commands: ComposerSuggestItem[]
  /** `@` 提及候选（见 buildMentionables）。 */
  mentions: ComposerSuggestItem[]
  /** `/rewind` 可用：电脑端声明了 rewind 能力且动作通道在。 */
  canRewind: boolean
  /** 唤出回滚面板（`ChatActs` 的 rewind 屏）。 */
  onRewind(): void
}

/** 组装交给原版 `Composer` 的扩展对象（每次渲染新对象没问题：原版只按 `bind` 是否存在绑定一次）。 */
export function buildComposerExt(host: ComposerHost): ComposerExt {
  const { sid, draft } = host
  return {
    text: draft.text,
    onTextChange: (text) => setDraftText(sid, text),
    // #286：撤回排队消息放回的附件（已上传，uid 可再次发送），注入后清掉待放回的那份。
    attachments: host.attachments,
    onAttachmentsTaken: (seq) => takeDraftAttachments(sid, seq),
    top: draft.quote ? <QuoteBar quote={draft.quote} onRemove={() => setDraftQuote(sid, '')} /> : null,
    suggest: (text, caret) =>
      buildSuggest(text, caret, {
        commands: { title: t('composerCmdTitle'), items: host.commands },
        mentions: { title: t('composerMentionTitle'), items: host.mentions }
      }),
    pick: pickComposer,
    compose: (text) => withQuote(draft.quote, text),
    submit: (text, ctx) => {
      const word = text.trim().toLowerCase()
      // `/rewind` 是本地指令：唤出回滚面板、不发送；回合进行中或没有回滚能力时原样留在输入框（同电脑端）。
      if (word === '/rewind') {
        if (ctx.insert || !host.canRewind) return 'keep'
        host.onRewind()
        return 'handled'
      }
      // `/compact` 照常发给主进程（主进程自己压缩）；回合进行中不插入，原样留在输入框。
      if (word === '/compact' && ctx.insert) return 'keep'
      // 真正发出：引用条随这条一起发出，清掉（正文由原版发送后清空并回调 onTextChange）。
      if (draft.quote) setDraftQuote(sid, '')
      return 'send'
    }
  }
}
