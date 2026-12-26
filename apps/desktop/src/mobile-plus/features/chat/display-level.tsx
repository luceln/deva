import { useEffect, useState, type ReactNode } from 'react'
import { Check, ChevronRight, Lightbulb, SquareTerminal } from 'lucide-react'
import type { WebPart, WebPartSrc } from '../../../shared/remote-web'
import { partVisible, toolBodyText } from '../../../shared/remote-web-plus'
import { Markdown } from '../../../mobile/cards'
import { prefGet, prefSet } from '../../../mobile/vault'
import { t } from '../../strings'
import { peekThinking, pullThinking, type ThinkingFetcher, type ThinkingOutcome } from './thinking-cache'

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

/** 思考 / 工具块：`WebPart` 的对应变体（#121 起由电脑端投影下发；#203 起长思考只发占位，带 `id` 时点开再拉）。 */
type ThinkingPart = { k: 'thinking'; text?: string; chars?: number; src?: WebPartSrc; id?: string }
type ToolPart = { k: 'tool'; name?: string; command?: string; output?: string; text?: string; chars?: number; id?: string }

/** #203 占位思考块的拉取入口：`sid` = 当前会话（主会话或成员会话），`fetch` = 当前连接的 `plus_thinking`。 */
export interface ThinkingLoad {
  sid: string
  fetch: ThinkingFetcher
}

function kindOf(p: WebPart): string {
  return (p as { k?: string }).k ?? ''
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
 * #203 占位块展开后的正文：点开才拉（本组件只在 `TimelineRow` 展开时挂载）。
 * 四态：加载中（转圈）/ 已到（交 `render` 画）/ 不在了（not-found，提示可能被删轮或回滚）/ 失败（可重试）。
 * 拉取经 `thinking-cache`（同 key 去重、LRU 缓存、并发 2）；切走会话时组件卸载，结果回来不写进别处。
 * 思考块与工具块共用这一份（`src` 区分），只有「已到」怎么画不同。
 */
function LazyBody({
  sid,
  src,
  id,
  fetcher,
  render
}: {
  sid: string
  src: WebPartSrc
  id: string
  fetcher: ThinkingFetcher
  render(text: string): ReactNode
}): React.JSX.Element {
  const [outcome, setOutcome] = useState<ThinkingOutcome | null>(() => {
    const hit = peekThinking(sid, src, id)
    return hit === null ? null : { ok: true, text: hit }
  })
  const [tries, setTries] = useState(0)
  useEffect(() => {
    if (outcome) return
    let alive = true
    void pullThinking(fetcher, sid, src, id).then((r) => {
      if (alive) setOutcome(r)
    })
    return () => {
      alive = false
    }
  }, [outcome, tries, sid, src, id, fetcher])

  if (!outcome)
    return (
      <div className="mx-dl__think mx-dl__think--state" role="status">
        <span className="spin" aria-hidden />
        <span>{t('thinkLoading')}</span>
      </div>
    )
  if (outcome.ok) return <>{render(outcome.text)}</>
  if (outcome.error === 'not-found')
    return (
      <div className="mx-dl__think mx-dl__think--state" role="status">
        <span>{t(src === 'tool' ? 'toolGone' : 'thinkGone')}</span>
      </div>
    )
  if (outcome.error === 'too-large')
    return (
      <div className="mx-dl__think mx-dl__think--state" role="status">
        <span>{t('thinkTooLarge')}</span>
      </div>
    )
  return (
    <div className="mx-dl__think mx-dl__think--state" role="alert">
      <span>{t('thinkFailed')}</span>
      <button
        type="button"
        className="btn mx-btn--sm"
        onClick={() => {
          setOutcome(null)
          setTries((n) => n + 1)
        }}
      >
        {t('chatRetry')}
      </button>
    </div>
  )
}

/** 没有拉取入口（旧连接 / 草稿流式帧）时占位块展开一律显示失败可重试。 */
const NO_FETCH: ThinkingFetcher = () => Promise.resolve({ ok: false, error: 'failed' })

/** 工具块展开后的版式（#137）：`shell` 表头 + `$ 命令` 与摘要（或占位块拉回来的整段展开正文）。 */
function ToolCmd({ text }: { text: string }): React.JSX.Element {
  return (
    <div className="mx-dl__cmd">
      <div className="mx-dl__cmd-head">shell</div>
      <pre className="mx-dl__cmd-body">{text}</pre>
    </div>
  )
}

/**
 * chatExt.renderPart 的实现：认识思考 / 工具块就按档位渲染或隐藏（null），
 * 其余（正文 / 交付文件 / 提示 / 回执）返回 undefined 交回原版渲染。
 *
 * #203 两种块都有「内联」与「占位」两种形态：不带 `id` = 内联（短思考 / 老电脑端 / 没命令没摘要的工具块），
 * 照旧直接画；带 `id` = 占位——折叠行照旧（「已思考」/「已运行 <命令前 60 字>」），点开才由 `opts.thinking`
 * 拉全文（`src` 区分 thinking 边车与工具调用）。没给 `opts.thinking` 时占位块展开显示加载失败可重试。
 */
export function renderDisplayPart(
  p: WebPart,
  opts: { level: MsgLevel; expand: ExpandSignal; thinking?: ThinkingLoad }
): ReactNode | null | undefined {
  const k = kindOf(p)
  const loader = opts.thinking
  if (k === 'thinking') {
    if (!partVisible(opts.level, 'thinking')) return null
    const d = p as unknown as ThinkingPart
    const id = d.id ?? ''
    return (
      <TimelineRow
        icon={<Lightbulb size={14} />}
        line={<span className="mx-dl__text">{t('levelThought')}</span>}
        expand={opts.level === 'all' ? opts.expand : undefined}
        body={
          id ? (
            <LazyBody
              sid={loader?.sid ?? ''}
              src={d.src ?? 'step'}
              id={id}
              fetcher={loader?.fetch ?? NO_FETCH}
              render={(text) => (
                <div className="mx-dl__think">
                  <Markdown text={text} />
                </div>
              )}
            />
          ) : (
            <div className="mx-dl__think">
              <Markdown text={d.text ?? ''} />
            </div>
          )
        }
      />
    )
  }
  if (k === 'tool') {
    if (!partVisible(opts.level, 'tool')) return null
    const d = p as unknown as ToolPart
    const command = d.command ?? ''
    const out = d.output ?? d.text ?? ''
    const obj = command || d.name || ''
    const id = d.id ?? ''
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
          id ? (
            <LazyBody
              sid={loader?.sid ?? ''}
              src="tool"
              id={id}
              fetcher={loader?.fetch ?? NO_FETCH}
              render={(text) => <ToolCmd text={text} />}
            />
          ) : (
            <ToolCmd text={toolBodyText(command || undefined, out || undefined)} />
          )
        }
      />
    )
  }
  return undefined
}
