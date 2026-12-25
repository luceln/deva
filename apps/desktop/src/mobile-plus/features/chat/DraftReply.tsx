import { partVisible } from '../../../shared/remote-web-plus'
import type { WebPart, WebPersona } from '../../../shared/remote-web'
import { Avatar } from '../../../mobile/avatar'
import { Markdown } from '../../../mobile/cards'
import { t } from '../../strings'
import { renderDisplayPart, type ExpandSignal, type MsgLevel } from './display-level'
import { draftMessage, type StreamDraft } from './stream-draft'

/** 草稿此刻画不画得出内容（有内容才渲染草稿、原版那三个点随之让位，见 plus-bridge 的 `ext.dotsHidden`）。 */
export function draftShown(draft: StreamDraft, level: MsgLevel): boolean {
  return draftMessage(draft, level, partVisible) !== null
}

/**
 * #121 流式草稿的那条「正在写的回复」：交给原版对话页同一个消息流（`afterOutgoing` 插槽）画在末尾。
 *
 * 版式照原版 `Reply`（`.ga` 头像 + `.ga__col` 气泡列）：思考 / 工具块交 `renderDisplayPart` 按显示档位折叠，
 * 正文用原版 `Markdown` 气泡；档位把过程块都藏掉时只剩正文；什么都没有（还没内容 / 刚被 live 帧替换成空）返回 null，
 * 让原版那三个跳动的点接着显示。
 *
 * 草稿是「按当前档位渲染」的：显示档位在会话里改掉后，`level` 变化会让这里按新档位重画（过程块显隐立即跟随）。
 */
export function DraftReply({
  draft,
  level,
  expand,
  persona,
  seed,
  speaker
}: {
  draft: StreamDraft
  level: MsgLevel
  expand: ExpandSignal
  persona?: WebPersona
  seed?: string
  /** 成员会话里说话的是谁：气泡上方显示成员名（同原版 Reply 的 speaker）。 */
  speaker?: string
}): React.JSX.Element | null {
  const m = draftMessage(draft, level, partVisible)
  if (!m || m.role !== 'assistant') return null
  return (
    <div className="ga mx-draft" aria-busy="true" aria-label={t('chatStreamWriting')}>
      <Avatar persona={persona} seed={seed} size={34} />
      <div className="ga__col">
        {speaker ? <div className="ga__who">{speaker}</div> : null}
        {m.parts.map((p, i) => (
          <DraftPart key={i} p={p} level={level} expand={expand} />
        ))}
      </div>
    </div>
  )
}

/** 草稿里的一段：过程块走 `renderDisplayPart`（与已落盘消息同一套折叠行）；正文走原版气泡。 */
function DraftPart({ p, level, expand }: { p: WebPart; level: MsgLevel; expand: ExpandSignal }): React.JSX.Element | null {
  const custom = renderDisplayPart(p, { level, expand })
  if (custom !== undefined) return <>{custom}</>
  if (p.k === 'text')
    return (
      <div className="bb">
        <Markdown text={p.text} />
      </div>
    )
  return null
}
