import { useState } from 'react'
import { Check, LoaderCircle } from 'lucide-react'
import { Sheet } from '../../primitives/Sheet'
import type { PlusChatActApi, PlusChatBgTask } from '../../plus-types'
import { t } from '../../strings'

/** 在跑的后台任务（胶囊只在非空时渲染）。 */
export function runningBg(tasks?: PlusChatBgTask[]): PlusChatBgTask[] {
  return tasks ? tasks.filter((x) => x.running) : []
}

/** 后台任务列表（单条胶囊的弹层与合并弹层的「后台任务」段共用）：运行中的条目可停。 */
export function BgList({
  sid,
  tasks,
  act,
  onNotice
}: {
  sid: string
  tasks: PlusChatBgTask[]
  act?: PlusChatActApi
  onNotice(text: string, ok?: boolean): void
}): React.JSX.Element {
  const [busyId, setBusyId] = useState<string | null>(null)

  const stop = (task: PlusChatBgTask): void => {
    if (!act || busyId) return
    setBusyId(task.id)
    void act.run(sid, { k: 'stop-subagent', id: task.id }).then(
      (out) => {
        setBusyId(null)
        if (!out.ok) {
          onNotice(out.message || t('chatActFailed'), false)
          return
        }
        onNotice(t('bgStopped', { title: task.title || task.agent || task.id }), true)
      },
      () => {
        setBusyId(null)
        onNotice(t('chatActFailed'), false)
      }
    )
  }

  return (
    <ul className="mx-bg__items">
      {tasks.map((task) => (
        <li key={task.id} className={`mx-bg__item${task.running ? ' is-running' : ''}`}>
          <span className="mx-bg__state" role="img" aria-label={task.running ? t('bgRunning') : t('bgDone')}>
            {task.running ? <LoaderCircle size={15} className="mx-bg__spin" /> : <Check size={15} />}
          </span>
          <span className="mx-bg__info">
            <b className="mx-bg__ititle">{task.title || t('bgTitle')}</b>
            <span className="mx-bg__imeta">
              {task.agent && <span className="mx-bg__agent">{task.agent}</span>}
              <span className={`mx-bg__state-txt${task.running ? ' is-running' : ''}`}>
                {task.running ? t('bgRunning') : t('bgDone')}
              </span>
            </span>
            {task.step && <span className="mx-bg__istep">{task.step}</span>}
          </span>
          {task.running && (
            <button
              type="button"
              className="mx-bg__stop"
              disabled={!act || busyId === task.id}
              onClick={() => stop(task)}
            >
              {busyId === task.id ? t('bgStopping') : t('bgStop')}
            </button>
          )}
        </li>
      ))}
    </ul>
  )
}

/**
 * #121 阶段 3 后台任务胶囊（`plus_chat_bg`）：输入框上方一行，显示正在后台跑的子智能体
 * （首条运行中任务的标题、agent、step 与在跑数），点开底部弹层看全部任务，可对运行中的一条发
 * `plus_chat_act` 的 `stop-subagent`。
 *
 * 状态整份来自 `plus_chat_bg`（整份快照替换，按 sid 存，见 `plus-real.ts` 的 `onChatBg`）：
 * - 没有在跑的任务（空列表 / 从没收到过 / 全部已结束）→ 不渲染（`runningBg` 为空），不再常驻占住消息区；
 *   胶囊可见时点开弹层仍列出该会话全部后台任务（含已结束）；
 * - 电脑端没声明 `chat-bg` 能力位 → `chatLive` 不带 `bg`，胶囊自然不出现（退回原样）。
 *
 * 停止成功后不本地删条目：等电脑端推新的 `plus_chat_bg` 快照（mock 里直接改列表再 notify）。
 * 失败按 `PlusChatActError` 给的 message 原样 toast，条目留在列表里可重试。
 */
export function BgCapsule({
  sid,
  tasks,
  act,
  onNotice
}: {
  sid: string
  tasks?: PlusChatBgTask[]
  act?: PlusChatActApi
  onNotice(text: string, ok?: boolean): void
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const running = runningBg(tasks)
  if (!tasks || running.length === 0) return null
  const first = running[0]

  return (
    <>
      <button
        type="button"
        className="mx-bg"
        aria-label={t('bgTitle')}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span className="mx-bg__ico" aria-hidden>
          <LoaderCircle size={14} className="mx-bg__spin" />
        </span>
        <span className="mx-bg__main">
          <span className="mx-bg__title">{first.title || t('bgTitle')}</span>
          <span className="mx-bg__sub">
            {first.agent && <span className="mx-bg__agent">{first.agent}</span>}
            {first.step && <span className="mx-bg__step">{first.step}</span>}
          </span>
        </span>
        <span className="mx-bg__n">{t('bgRunningCount', { n: running.length })}</span>
      </button>
      {open && (
        <Sheet title={t('bgTitle')} onClose={() => setOpen(false)}>
          <div className="mx-bg__sheet">
            <BgList sid={sid} tasks={tasks} act={act} onNotice={onNotice} />
          </div>
        </Sheet>
      )}
    </>
  )
}
