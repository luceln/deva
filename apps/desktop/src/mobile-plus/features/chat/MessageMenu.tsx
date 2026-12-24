import { useSyncExternalStore } from 'react'
import { Copy, TextQuote } from 'lucide-react'
import type { MessagePress } from '../../../mobile/app-bridge'
import { Sheet } from '../../primitives/Sheet'
import { t } from '../../strings'
import { setDraftQuote } from './composer-draft'
import { toQuoteBlock } from './composer-suggest'

/**
 * #121 阶段 2 长按一条消息的菜单（电脑端是右键选区菜单里的「复制」「引用」，见 `Conversation.tsx` 的 `ContextMenu`）。
 * 手机上没有选区右键，长按整条消息给出它的纯文本：可「复制」或「引用」——引用放进输入框顶部的引用条
 * （一次一条，再引用就替换；已输入的文字不动，同电脑端 `onPrefill(quote, true)`）。
 *
 * 状态放模块级小 store：长按回调由 `plus-bridge` 的 `buildChatExt` 给出（普通函数，不能调 hook），
 * 菜单本身是常驻在对话页底部插槽里的组件，订阅 store 才重渲染。
 */
interface MenuState {
  sid: string
  press: MessagePress
}

let current: MenuState | null = null
const subs = new Set<() => void>()

function emit(): void {
  for (const cb of [...subs]) cb()
}

export function openMessageMenu(sid: string, press: MessagePress): void {
  current = { sid, press }
  emit()
}

export function closeMessageMenu(): void {
  if (!current) return
  current = null
  emit()
}

function subscribe(cb: () => void): () => void {
  subs.add(cb)
  return () => {
    subs.delete(cb)
  }
}

/** 当前打开的消息菜单（没有返回 null）。 */
export function useMessageMenu(): MenuState | null {
  return useSyncExternalStore(subscribe, () => current)
}

export function MessageMenu({ sid, onNotice }: { sid: string; onNotice(text: string, ok?: boolean): void }): React.JSX.Element | null {
  const menu = useMessageMenu()
  if (!menu || menu.sid !== sid) return null
  const text = menu.press.text
  const close = (): void => closeMessageMenu()
  const copy = (): void => {
    close()
    const done = (): void => onNotice(t('chatActCopied'), true)
    const p = navigator.clipboard?.writeText(text)
    if (p) void p.then(done, () => onNotice(t('chatActFailed'), false))
    else onNotice(t('chatActFailed'), false)
  }
  const quote = (): void => {
    close()
    // 引用条一次一条：再引用就替换，已输入的文字不动（同电脑端）。
    setDraftQuote(sid, toQuoteBlock(text))
  }
  return (
    <Sheet title={t('composerMsgActions')} onClose={close}>
      <button type="button" className="mrow mx-acts__row" onClick={copy}>
        <Copy size={18} aria-hidden />
        <span className="mrow__name">{t('chatActCopy')}</span>
      </button>
      <button type="button" className="mrow mx-acts__row" onClick={quote}>
        <TextQuote size={18} aria-hidden />
        <span className="mrow__name">{t('composerQuote')}</span>
      </button>
    </Sheet>
  )
}
