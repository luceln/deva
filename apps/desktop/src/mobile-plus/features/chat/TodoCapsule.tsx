import { useState } from 'react'
import { Check, Circle, CircleDot, ListTodo } from 'lucide-react'
import type { TodoItem, TodoState } from '../../../shared/chat-protocol'
import { Sheet } from '../../primitives/Sheet'
import { isEn, t } from '../../strings'

/**
 * #121 待办清单胶囊（`plus_chat_todos`）：输入框上方一行，显示当前清单的进行中一项与完成数，
 * 点开底部弹层看全部条目（同电脑端 `TodoCapsule` 的胶囊 + 面板两段，只是手机上展开改走 `Sheet` 弹层）。
 * 没有进行中的清单（从未建 / 已全部完成 / 取消）时不渲染（`state.active == null`）。
 * 状态整份来自 `plus_chat_todos`（按 sid 存），这里只展示、不提供写操作。
 */
export function TodoCapsule({ state }: { state?: TodoState }): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const active = state?.active
  if (!active) return null
  const total = active.items.length
  const done = active.items.filter((x) => x.status === 'completed').length
  const title = active.title || t('todoUntitled')
  const doing = active.items.find((x) => x.status === 'in_progress')
  const next = active.items.find((x) => x.status === 'pending')
  const now = doing ? doing.content : next ? `${t('todoWaiting')}${isEn ? ': ' : '：'}${next.content}` : title
  return (
    <>
      <button
        type="button"
        className="mx-todo"
        aria-label={t('todoExpand')}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <ListTodo size={14} aria-hidden className="mx-todo__ico" />
        <span className="mx-todo__now">{now}</span>
        <span className="mx-todo__n">{t('todoDoneOf', { done, total })}</span>
      </button>
      {open && (
        <Sheet title={title} onClose={() => setOpen(false)}>
          <div className="mx-todo__sheet">
            <div className="mx-todo__head">
              <ListTodo size={14} aria-hidden className="mx-todo__ico" />
              <span className="mx-todo__count">{t('todoDoneOf', { done, total })}</span>
            </div>
            <ul className="mx-todo__items">
              {active.items.map((x, i) => (
                <TodoLine key={i} item={x} />
              ))}
            </ul>
          </div>
        </Sheet>
      )}
    </>
  )
}

/** 一条待办：已完成打勾划线、进行中高亮、待办空心圈（同电脑端 `TodoItemList`）。 */
function TodoLine({ item }: { item: TodoItem }): React.JSX.Element {
  const label = item.status === 'completed' ? t('todoDone') : item.status === 'in_progress' ? t('todoDoing') : t('todoPending')
  return (
    <li className={`mx-todo__item is-${item.status}`}>
      <span className="mx-todo__mark" role="img" aria-label={label}>
        {item.status === 'completed' ? (
          <Check size={12} strokeWidth={3.2} />
        ) : item.status === 'in_progress' ? (
          <CircleDot size={15} />
        ) : (
          <Circle size={15} />
        )}
      </span>
      <span className="mx-todo__text">{item.content}</span>
    </li>
  )
}
