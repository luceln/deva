import { useSyncExternalStore } from 'react'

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
