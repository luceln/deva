import { useState } from 'react'
import { Bot, ListTodo, LoaderCircle } from 'lucide-react'
import type { TodoState } from '../../../shared/chat-protocol'
import { Sheet } from '../../primitives/Sheet'
import type { PlusChatActApi, PlusChatBgTask } from '../../plus-types'
import { t } from '../../strings'
import { BgCapsule, BgList, runningBg } from './BgCapsule'
import { TodoCapsule, TodoList, openTodo } from './TodoCapsule'

/**
 * 输入框上方两条胶囊（后台任务 `plus_chat_bg` / 待办清单 `plus_chat_todos`）的唯一出口，位置不变：
 * - 两条都没有内容（没有在跑的后台任务、清单没有未完成项）→ 都不渲染，不再常驻占住消息区；
 * - 只有一条 → 原样渲染各自的胶囊（弹层与操作不变）；
 * - 两条都有 → 合并成一行摘要（「2 个在跑」+「待办 8/12」），点开弹层分两段展示（后台任务段 + 待办段），
 *   各带自己的标题与列表。
 */
export function InputCapsules({
  sid,
  tasks,
  todo,
  act,
  onNotice
}: {
  sid: string
  tasks?: PlusChatBgTask[]
  todo?: TodoState
  act?: PlusChatActApi
  onNotice(text: string, ok?: boolean): void
}): React.JSX.Element | null {
  const running = runningBg(tasks)
  const active = openTodo(todo)
  if (!tasks || running.length === 0) return active ? <TodoCapsule state={todo} /> : null
  if (!active) return <BgCapsule sid={sid} tasks={tasks} act={act} onNotice={onNotice} />
  return <MergedCapsule sid={sid} tasks={tasks} running={running.length} todo={active} act={act} onNotice={onNotice} />
}

/** 两条同时可见时的合并胶囊：一行摘要 + 分两段的弹层。 */
function MergedCapsule({
  sid,
  tasks,
  running,
  todo,
  act,
  onNotice
}: {
  sid: string
  tasks: PlusChatBgTask[]
  running: number
  todo: NonNullable<ReturnType<typeof openTodo>>
  act?: PlusChatActApi
  onNotice(text: string, ok?: boolean): void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const total = todo.items.length
  const done = todo.items.filter((x) => x.status === 'completed').length
  return (
    <>
      <button
        type="button"
        className="mx-caps"
        aria-label={t('capsuleOpen')}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span className="mx-caps__ico" aria-hidden>
          <LoaderCircle size={14} className="mx-bg__spin" />
        </span>
        <span className="mx-caps__sum">
          <span className="mx-caps__part">{t('bgRunningCount', { n: running })}</span>
          <span className="mx-caps__part mx-caps__part--sub">{t('capsuleTodoSum', { done, total })}</span>
        </span>
      </button>
      {open && (
        <Sheet title={t('capsuleBothTitle')} onClose={() => setOpen(false)}>
          <div className="mx-caps__sheet">
            <section className="mx-caps__sec">
              <div className="mx-caps__head">
                <Bot size={14} aria-hidden className="mx-caps__hicon" />
                <span className="mx-caps__htitle">{t('bgTitle')}</span>
                <span className="mx-caps__hcount">{t('bgRunningCount', { n: running })}</span>
              </div>
              <BgList sid={sid} tasks={tasks} act={act} onNotice={onNotice} />
            </section>
            <section className="mx-caps__sec">
              <div className="mx-caps__head">
                <ListTodo size={14} aria-hidden className="mx-caps__hicon" />
                <span className="mx-caps__htitle">{todo.title || t('todoUntitled')}</span>
                <span className="mx-caps__hcount">{t('todoDoneOf', { done, total })}</span>
              </div>
              <TodoList items={todo.items} />
            </section>
          </div>
        </Sheet>
      )}
    </>
  )
}
