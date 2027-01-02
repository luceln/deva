import { useSyncExternalStore } from 'react'
import type { ComposerAttachment, ComposerAttachments } from '../../../mobile/app-bridge'

/**
 * #121 阶段 2 输入框草稿（按会话分开，内存里）：正文 + 引用条。
 *
 * 为什么放在二开层而不是原版 `Composer` 里：原版对话页按 sid 挂载（`<ChatPage key={sid}>`），
 * 切换会话就卸载，输入框自己的局部状态会丢；撤回 / 退回的插入消息也要在切走再切回后还在。
 * 电脑端同样是「按会话存在内存里、不落盘、重启清空」（renderer/src/redesign/Composer.tsx 的 composerDrafts）。
 *
 * 只存非空的；空草稿直接删键，读出来是同一个空对象（`useSyncExternalStore` 的快照要稳定）。
 */
export interface ComposerDraft {
  /** 输入框正文（不含引用条）。 */
  text: string
  /** 引用条（`> ` 开头的 Markdown 引用）；空串 = 没有引用。 */
  quote: string
}

const EMPTY: ComposerDraft = { text: '', quote: '' }
const drafts = new Map<string, ComposerDraft>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const cb of [...listeners]) cb()
}

export function getComposerDraft(sid: string): ComposerDraft {
  return drafts.get(sid) ?? EMPTY
}

function put(sid: string, next: ComposerDraft): void {
  const cur = drafts.get(sid)
  const empty = !next.text && !next.quote
  if (empty) {
    if (!cur) return
    drafts.delete(sid)
  } else {
    if (cur && cur.text === next.text && cur.quote === next.quote) return
    drafts.set(sid, next)
  }
  emit()
}

/** 改正文（原版输入框的 `onTextChange`）。 */
export function setDraftText(sid: string, text: string): void {
  put(sid, { ...getComposerDraft(sid), text })
}

/** 改引用条（长按「引用」放进来、点「取消引用」清掉）。 */
export function setDraftQuote(sid: string, quote: string): void {
  put(sid, { ...getComposerDraft(sid), quote })
}

/** 清空某会话的草稿（发送成功后）。 */
export function clearDraft(sid: string): void {
  put(sid, EMPTY)
}

/**
 * 把撤回 / 退回的插入消息正文放回输入框：排在已有内容之前、中间空一行（同电脑端 `restoreToComposer`），
 * 撤回几条合并成的一段也能直接接着改。
 */
export function restoreDraftText(sid: string, text: string): void {
  if (!text.trim()) return
  const cur = getComposerDraft(sid)
  put(sid, { ...cur, text: cur.text.trim() ? `${text}\n\n${cur.text}` : text })
}

export function subscribeDrafts(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** 某会话的草稿（原版输入框按它受控）。 */
export function useComposerDraft(sid: string): ComposerDraft {
  return useSyncExternalStore(subscribeDrafts, () => getComposerDraft(sid))
}

/* ── #286 撤回排队消息后要放回输入框的附件 ─────────────────────────────────── */

/**
 * 撤回排队消息成功、电脑端把附件的上传 uid 还回来（`TakenInserts.attachments[].uid`）时放在这里，
 * 原版 `Composer` 按 `seq` 注入待发列表后清掉（`takeDraftAttachments`）。
 * 与草稿正文一样按会话存内存：撤回后切走再切回，正文与附件都还在。
 */
const EMPTY_ATTACHMENTS: ComposerAttachments = { seq: 0, files: [] }
const attachments = new Map<string, ComposerAttachments>()
let attachSeq = 0

export function getDraftAttachments(sid: string): ComposerAttachments {
  return attachments.get(sid) ?? EMPTY_ATTACHMENTS
}

/** 把撤回拿回的附件排进该会话的待放回队列；`seq` 递增，输入框据此只注入一次（多次撤回在上一次注入前到达就并在一起）。 */
export function restoreDraftAttachments(sid: string, files: ComposerAttachment[]): void {
  if (!files.length) return
  const cur = attachments.get(sid)
  attachments.set(sid, { seq: ++attachSeq, files: [...(cur?.files ?? []), ...files] })
  emit()
}

/** 原版输入框已把这一份注入待发列表：清掉它（`seq` 对不上说明期间又来了新的放回，留着给下一次注入）。 */
export function takeDraftAttachments(sid: string, seq: number): void {
  const cur = attachments.get(sid)
  if (!cur || cur.seq !== seq) return
  attachments.delete(sid)
  emit()
}

/** 某会话待放回输入框的附件（原版输入框按它注入）。 */
export function useDraftAttachments(sid: string): ComposerAttachments {
  return useSyncExternalStore(subscribeDrafts, () => getDraftAttachments(sid))
}
