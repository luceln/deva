import { useEffect, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Lightbulb, SquareTerminal } from 'lucide-react'
import type { WebPart } from '../../../shared/remote-web'
import { Markdown } from '../../../mobile/cards'
import { prefGet, prefSet } from '../../../mobile/vault'
import { t } from '../../strings'

/**
 * #137 消息显示档位（第一轮：纯前端 + dev-mock 原型）。
 *
 * 四档：精简（默认）/ 不显示工具调用 / 不展示思考 / 全部消息，是**整个应用一份的全局偏好**（同字号 textSize）。
 * 入口在设置页「提醒与显示」分组里的一行「显示档位」（`DisplayLevelRow`），点开底部弹层选四档；
 * 会话里不再放切换条。
 * 四档差别只在「哪一类过程块不发」：思考块、工具调用块各自折叠成一行，点开看全文（触屏不靠省略号）。
 * 折叠行照 PC 时间轴（renderer/src/features/chat/blocks.tsx 的 TimelineThinking / TimelineTool）：
 * 图标节点 + 一行「已思考」/「已运行 <命令>」+ 右侧箭头，展开显示全文 / 命令输出。
 *
 * 思考 / 工具明细帧见 #121，原型阶段由 mock 直接塞进 `WebMessage.parts`，渲染时按 `k` 识别，
 * 不改 shared 的 WebPart 协议。档位本机持久化走 `prefGet/prefSet`（同字号 textSize）。
 */

export type MsgLevel = 'brief' | 'noTools' | 'noThink' | 'all'

const LEVELS: readonly MsgLevel[] = ['brief', 'noTools', 'noThink', 'all']
const LEVEL_LABEL: Record<MsgLevel, 'levelBrief' | 'levelNoTools' | 'levelNoThink' | 'levelAll'> = {
  brief: 'levelBrief',
  noTools: 'levelNoTools',
  noThink: 'levelNoThink',
  all: 'levelAll'
}

/** 档位在本机偏好里的键（`deva.pref.displayLevel`）。 */
const LEVEL_PREF = 'displayLevel'

/** 读回上次选的档位；没存过 / 值不认识时回落默认「精简」。 */
export function loadLevel(): MsgLevel {
  const v = prefGet(LEVEL_PREF)
  return LEVELS.includes(v as MsgLevel) ? (v as MsgLevel) : 'brief'
}

/** 写回本机偏好（切档时调）。 */
export function saveLevel(level: MsgLevel): void {
  prefSet(LEVEL_PREF, level)
}

/** 「展开全部 / 收起全部」信号：v 每次点击 +1，折叠块据此跟随 open。 */
export interface ExpandSignal {
  v: number
  open: boolean
}

/** 原型阶段 mock 塞进 parts 的过程块（正式帧见 #121）。 */
type ThinkingPart = { k: 'thinking'; text: string }
type ToolPart = { k: 'tool'; name?: string; command?: string; output?: string; text?: string }

function kindOf(p: WebPart): string {
  return (p as { k?: string }).k ?? ''
}

/** 四档下过程块的可见性：精简全藏；不显示工具调用只留思考；不展示思考只留工具；全部消息都留。 */
function visible(level: MsgLevel, kind: 'thinking' | 'tool'): boolean {
  if (kind === 'thinking') return level === 'noTools' || level === 'all'
  return level === 'noThink' || level === 'all'
}

/**
 * 设置页「提醒与显示」分组里的「显示档位」一行（同 textSize 的设置行：标签 + 当前值 + 右箭头）：
 * 点开底部弹层列出四档，点选即切（`onLevel` 写回状态与本机偏好）并收起。
 *
 * 设置页不在 `.mx` 作用域里（聊天页才有 `mx` 类），所以这里照原版手机端的做法直接用
 * `.dim` + `.sheet` + `.mrow`（同 chat-menu 的模型选择器），不套 mobile-plus 的 `Sheet` 外壳
 * （它的定位与菜单样式全挂在 `.mx` 下，脱离作用域会露出浏览器默认样式）。
 */
export function DisplayLevelRow({
  level,
  onLevel
}: {
  level: MsgLevel
  onLevel(level: MsgLevel): void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className="cell" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span className="cell__k">
          <b>{t('levelRowLabel')}</b>
        </span>
        <span className="cell__v">{t(LEVEL_LABEL[level])}</span>
        <ChevronRight size={17} className="cell__v" />
      </button>
      {open && (
        <div className="dim" onClick={() => setOpen(false)}>
          <div
            className="sheet"
            role="dialog"
            aria-modal="true"
            aria-label={t('levelRowLabel')}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sheet__t">
              <b>{t('levelRowLabel')}</b>
            </div>
            <div className="sheet__list">
              {LEVELS.map((k) => (
                <button
                  key={k}
                  type="button"
                  className="mrow"
                  aria-current={k === level ? 'true' : undefined}
                  onClick={() => {
                    onLevel(k)
                    setOpen(false)
                  }}
                >
                  <span className="mrow__name">{t(LEVEL_LABEL[k])}</span>
                  {k === level && <Check size={19} aria-hidden className="mrow__on" />}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  )
}

/**
 * PC 时间轴上的一行（照 `TimelineThinking` / `TimelineTool`）：图标节点 + 一行「动词 + 对象」+ 右侧箭头，
 * 展开才看内容。expand 只在「全部消息」档传入；点它（展开全部 / 收起全部）时跟随，点单行不受影响。
 */
function TimelineRow({
  icon,
  line,
  body,
  expand
}: {
  icon: ReactNode
  line: ReactNode
  body: ReactNode
  expand?: ExpandSignal
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (expand) setOpen(expand.open)
    // 只在「展开全部 / 收起全部」信号变化时跟随
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expand?.v])
  return (
    <div className={`mx-dl__item${open ? ' is-open' : ''}`}>
      <span className="mx-dl__node">{icon}</span>
      <div className="mx-dl__main">
        <button type="button" className="mx-dl__line" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
          {line}
          <ChevronRight size={12} className="mx-dl__caret" />
        </button>
        {open && <div className="mx-dl__body">{body}</div>}
      </div>
    </div>
  )
}

/**
 * chatExt.renderPart 的实现：认识思考 / 工具块就按档位渲染或隐藏（null），
 * 其余（正文 / 交付文件 / 提示 / 回执）返回 undefined 交回原版渲染。
 */
export function renderDisplayPart(p: WebPart, opts: { level: MsgLevel; expand: ExpandSignal }): ReactNode | null | undefined {
  const k = kindOf(p)
  if (k === 'thinking') {
    if (!visible(opts.level, 'thinking')) return null
    const text = (p as unknown as ThinkingPart).text ?? ''
    return (
      <TimelineRow
        icon={<Lightbulb size={14} />}
        line={<span className="mx-dl__text">{t('levelThought')}</span>}
        expand={opts.level === 'all' ? opts.expand : undefined}
        body={
          <div className="mx-dl__think">
            <Markdown text={text} />
          </div>
        }
      />
    )
  }
  if (k === 'tool') {
    if (!visible(opts.level, 'tool')) return null
    const d = p as unknown as ToolPart
    const command = d.command ?? ''
    const out = d.output ?? d.text ?? ''
    const obj = command || d.name || ''
    return (
      <TimelineRow
        icon={<SquareTerminal size={14} />}
        line={
          <span className="mx-dl__text mx-dl__text--tool">
            <span className="mx-dl__verb">{t('levelRan')}</span>
            {obj && <code className="mx-dl__obj">{obj}</code>}
          </span>
        }
        expand={opts.level === 'all' ? opts.expand : undefined}
        body={
          <div className="mx-dl__cmd">
            <div className="mx-dl__cmd-head">shell</div>
            <pre className="mx-dl__cmd-body">{command ? `$ ${command}${out ? `\n${out}` : ''}` : out}</pre>
          </div>
        }
      />
    )
  }
  return undefined
}
