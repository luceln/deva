import { useState } from 'react'
import { Bot, Check, LoaderCircle } from 'lucide-react'
import { Sheet } from '../../primitives/Sheet'
import type { PlusChatActApi, PlusChatBgTask } from '../../plus-types'
import { t } from '../../strings'

/**
 * #121 阶段 3 后台任务胶囊（`plus_chat_bg`）：输入框上方一行，显示正在后台跑的子智能体
 * （首条运行中任务的标题、agent、step 与在跑数），点开底部弹层看全部任务，可对运行中的一条发
 * `plus_chat_act` 的 `stop-subagent`。
 *
 * 状态整份来自 `plus_chat_bg`（整份快照替换，按 sid 存，见 `plus-real.ts` 的 `onChatBg`）：
 * - 空列表 / 从没收到过 → 不渲染（`tasks` 为空）；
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
  const [busyId, setBusyId] = useState<string | null>(null)
  if (!tasks || tasks.length === 0) return null
  const running = tasks.filter((x) => x.running)
  const first = running[0] ?? tasks[0]
  const runningN = running.length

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
    <>
      <button
        type="button"
        className="mx-bg"
        aria-label={t('bgTitle')}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <span className="mx-bg__ico" aria-hidden>
          {first.running ? <LoaderCircle size={14} className="mx-bg__spin" /> : <Bot size={14} />}
        </span>
        <span className="mx-bg__main">
          <span className="mx-bg__title">{first.title || t('bgTitle')}</span>
          <span className="mx-bg__sub">
            {first.agent && <span className="mx-bg__agent">{first.agent}</span>}
            {first.step && <span className="mx-bg__step">{first.step}</span>}
          </span>
        </span>
        <span className="mx-bg__n">{t('bgRunningCount', { n: runningN })}</span>
      </button>
      {open && (
        <Sheet title={t('bgTitle')} onClose={() => setOpen(false)}>
          <div className="mx-bg__sheet">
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
          </div>
        </Sheet>
      )}
    </>
  )
}
