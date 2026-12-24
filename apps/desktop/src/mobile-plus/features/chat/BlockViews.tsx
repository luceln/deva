import { useState } from 'react'
import { AlertTriangle, Archive, ChevronRight, Info } from 'lucide-react'
import { Markdown } from '../../../mobile/cards'
import type { PlusCompactionPart, PlusErrorPart, PlusExtraPart, PlusNoticePart } from '../../plus-types'
import { t } from '../../strings'

/**
 * #121 阶段 3 三种新消息块（`compaction` / `error` / `notice`），经 `chatExt.renderPart` 接进原版消息流。
 *
 * 版式照电脑端 `renderer/src/features/chat/blocks.tsx` 的 `CompactionNotice` / `.msg__error` / `.msg__notice`，
 * 落到手机端的 `.mx-*` 类（样式见 `plus.css`）：
 * - `compaction`：分隔线中间一枚胶囊（「以上对话已压缩为摘要 · 查看摘要」），摘要默认折叠、点开看；
 *   一轮进行中压缩（`steps` 有值）写「此前 N 步已压缩为摘要」，`first` 写「较早的对话已压缩为摘要」且不画线。
 *   新路径用 `summary` / `steps` / `first` 自己拼，不拿 `text` 当摘要（`text` 只给旧手机走 `note` 兜底）。
 * - `error`：红色图标 + 报错原文（`text` 原样，保留换行，可选中复制）。
 * - `notice`：灰字一行 + 黄色图标；正文用电脑端算好的整句 `text`，`code` 只定样式与图标（不另造文案）。
 */
export function BlockView({ p }: { p: PlusExtraPart }): React.JSX.Element | null {
  if (p.k === 'compaction') return <CompactionBlock p={p} />
  if (p.k === 'error') return <ErrorBlock p={p} />
  if (p.k === 'notice') return <NoticeBlock p={p} />
  return null
}

/** 压缩提示：两轮之间是分隔线 + 居中胶囊；`first` 不画线；`steps` 有值是进行中压缩的一句提示。 */
function CompactionBlock({ p }: { p: PlusCompactionPart }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const steps = typeof p.steps === 'number' ? p.steps : undefined
  const label =
    steps !== undefined
      ? steps > 0
        ? t('noticeCompactedSteps', { n: steps })
        : t('noticeCompactedStepsNone')
      : p.first
        ? t('noticeCompactedFirst')
        : t('noticeCompacted')
  const cls = `mx-cmp${open ? ' is-open' : ''}${p.first ? ' is-first' : ''}${steps !== undefined ? ' is-steps' : ''}`
  return (
    <div className={cls}>
      <div className="mx-cmp__line">
        <button type="button" className="mx-cmp__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          <Archive size={13} aria-hidden className="mx-cmp__ico" />
          <span className="mx-cmp__label">{label}</span>
          {p.summary ? <span className="mx-cmp__toggle">{open ? t('noticeHide') : t('noticeShow')}</span> : null}
          {p.summary ? <ChevronRight size={13} aria-hidden className="mx-cmp__caret" /> : null}
        </button>
      </div>
      {open && p.summary ? (
        <div className="mx-cmp__body">
          <Markdown text={p.summary} />
        </div>
      ) : null}
    </div>
  )
}

/** 请求失败：红色图标 + 原始报错文案（`text`）。 */
function ErrorBlock({ p }: { p: PlusErrorPart }): React.JSX.Element {
  return (
    <div className="mx-err" role="alert">
      <AlertTriangle size={14} aria-hidden className="mx-err__ico" />
      <span className="mx-err__text">{p.text || t('noticeError')}</span>
    </div>
  )
}

/** 回合终止说明：灰字 + 黄色图标；`code` 定样式（`mx-notice--<code>`）与图标，正文用 `text`。 */
function NoticeBlock({ p }: { p: PlusNoticePart }): React.JSX.Element {
  return (
    <div className={`mx-notice mx-notice--${p.code}`}>
      <Info size={14} aria-hidden className="mx-notice__ico" />
      <span className="mx-notice__text">{p.text || p.code}</span>
    </div>
  )
}
