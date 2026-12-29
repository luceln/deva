/**
 * 对话优先外壳各部分共用的小件：路径与时间辅助、头像与头像组、折叠过渡、悬停菜单、分段选择器、
 * 开关、下拉收起规则与 `.cf-members` 入口胶囊。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AlarmClock } from 'lucide-react'
import type { TaskRecord } from '../../../preload'
import type { Persona } from '../mock/extensions'
import { useI18n } from '../i18n/i18n'
import {
  PersonaFace,
  USER_AVATAR_SEED,
  parseAvatarSpec,
  resolveShape,
  shapeMask
} from '../components/humation'
import { useProfile } from '../store/profile'

/* 路径类纯函数放在 `path-compare.ts`（无 i18n / humation / store 依赖，可单独喂输入验证）。
   这里只转发，调用方的 import 路径不用改。 */
export { basename, samePath, resolveWorktreeRepoRoot } from './path-compare'

/**
 * 嵌进纯文本标题（如删除确认框）的名字限长：超过 max 个字符截断补「…」。按码点切，不劈开 emoji 等代理对。
 * 确认框标题是拼好的整句，CSS 省略会连带吃掉句尾的「？」，故在文本层截断。
 */
export function clipName(s: string, max = 20): string {
  const chars = Array.from(s)
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : s
}

/**
 * 无对话头的中列界面（快速开启 / 角色空态 / 资料卡）共用的顶部拖拽把手：一条透明、与原生标题栏同高的
 * 窗口拖拽区，补上这些界面缺失的顶部拖拽（对话视图已由 .cf-conv__head 承担）。纯装饰、无交互。
 */
export function DragBar(): React.JSX.Element {
  return <div className="cf-dragbar" aria-hidden="true" />
}

export const IS_MAC = window.deva.platform === 'darwin'

/** 系统默认角色 id（首启种子「Deva」，id 恒为 general）：兼作兜底身份，且不允许删除。 */
export const DEFAULT_PERSONA_ID = 'general'

/** 相对时间（本地化，词与数字空格拼接，不用插值——t 只收 key）。 */
export function useRelativeTime(): (ts: number) => string {
  const { t } = useI18n()
  return (ts: number): string => {
    const diff = Date.now() - ts
    const min = Math.floor(diff / 60000)
    if (min < 1) return t('chat.time.now')
    if (min < 60) return `${min} ${t('chat.time.min')}`
    const hr = Math.floor(min / 60)
    if (hr < 24) return `${hr} ${t('chat.time.hr')}`
    const day = Math.floor(hr / 24)
    if (day === 1) return t('chat.time.yesterday')
    return `${day} ${t('chat.time.day')}`
  }
}

/** 文案占位替换：{name} → vars.name（同一占位可出现多次）。 */
export function fill(s: string, vars: Record<string, string>): string {
  return Object.entries(vars).reduce((acc, [k, v]) => acc.split(`{${k}}`).join(v), s)
}

/**
 * 高度可过渡的折叠块：收起 = 行高 0fr + 淡出（CSS .cf-fold），展开反之；新出现的从收起态展开。
 * instant：挂载时直接是展开态，不放进场过渡（切到这个对话时已经在的几件）。
 * 收起后内容 visibility: hidden（过渡放完才藏），不能再被 Tab 到。
 */
export function Fold({
  open,
  instant,
  className,
  children
}: {
  open: boolean
  instant?: boolean
  className: string
  children: React.ReactNode
}): React.JSX.Element {
  const [ready, setReady] = useState(!!instant)
  useEffect(() => {
    if (ready) return
    // 先以收起态画出一帧，下一帧再展开，过渡才有起点。
    let r2 = 0
    const r1 = requestAnimationFrame(() => {
      r2 = requestAnimationFrame(() => setReady(true))
    })
    return () => {
      cancelAnimationFrame(r1)
      cancelAnimationFrame(r2)
    }
  }, [ready])
  const closed = !open || !ready
  return (
    <div className={`cf-fold ${className}${closed ? ' is-closed' : ''}`} aria-hidden={closed || undefined}>
      <div className="cf-fold__in">{children}</div>
    </div>
  )
}

/** 时刻的短写法：今天只写时分，明天写「明天 时分」，更远写月日时分。 */
export function useShortTime(): (ms: number) => string {
  const { t, locale } = useI18n()
  const loc = locale === 'en' ? 'en-US' : 'zh-CN'
  return (ms: number): string => {
    const d = new Date(ms)
    const now = new Date()
    const hm = d.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' })
    const sameDay = (a: Date, b: Date): boolean =>
      a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
    if (sameDay(d, now)) return hm
    const tomorrow = new Date(now)
    tomorrow.setDate(now.getDate() + 1)
    if (sameDay(d, tomorrow)) return `${t('cf.task.tomorrow')} ${hm}`
    return d.toLocaleString(loc, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  }
}

/**
 * 搜索行 + 按钮浮层的开合逻辑（AddMenu / NewChatMenu 共用）：悬停或点击展开，
 * 离开略延迟收起以容忍按钮→浮层途中的空档（避免闪烁），choose 选中即收起并执行。
 */
export function useHoverMenu(): {
  open: boolean
  hoverProps: { onMouseEnter: () => void; onMouseLeave: () => void }
  show: () => void
  choose: (fn: () => void) => void
} {
  const [open, setOpen] = useState(false)
  const closeTimer = useRef<number | null>(null)

  const cancelClose = (): void => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }
  const scheduleClose = (): void => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => setOpen(false), 140)
  }
  useEffect(() => cancelClose, [])

  return {
    open,
    hoverProps: {
      onMouseEnter: () => {
        cancelClose()
        setOpen(true)
      },
      onMouseLeave: scheduleClose
    },
    show: () => setOpen(true),
    choose: (fn) => {
      cancelClose()
      setOpen(false)
      fn()
    }
  }
}

/**
 * 头像堆叠：最多 max 个；超出时末位照常放第 max 个头像、盖一层半透明深色再写 +N（N 含被盖住的这个）。
 * 悬停显示全部角色名。
 */
export function AvatarStack({
  personas,
  size = 20,
  max = 3,
  plain
}: {
  personas: Persona[]
  size?: number
  max?: number
  /** 不挂名字提示：外层另有悬停提示时用（如成员进度提示）。 */
  plain?: boolean
}): React.JSX.Element {
  const { locale } = useI18n()
  const shown = personas.length > max ? personas.slice(0, max - 1) : personas
  const more = personas.length - shown.length
  const veiled = more > 0 ? personas[shown.length] : null
  return (
    <span
      className="cf-avstack"
      style={{ '--sz': `${size}px` } as React.CSSProperties}
      title={plain ? undefined : personas.map((p) => p.name).join(locale === 'en' ? ', ' : '、')}
    >
      {shown.map((p) => (
        <span key={p.id} className="cf-avstack__ava">
          <PersonaFace seed={p.id} spec={parseAvatarSpec(p.avatar)} image={p.avatarImage} compact />
        </span>
      ))}
      {veiled && (
        <span className="cf-avstack__ava">
          <PersonaFace seed={veiled.id} spec={parseAvatarSpec(veiled.avatar)} image={veiled.avatarImage} compact />
          <span
            className={`cf-avstack__veil${more >= 10 ? ' is-wide' : ''}`}
            style={{ mask: shapeMask(resolveShape(veiled.id, parseAvatarSpec(veiled.avatar))) }}
          >
            +{more}
          </span>
        </span>
      )}
    </span>
  )
}

/**
 * 分段控件（`.cf-seg`）。
 *
 * `ariaLabel` **必填**：`role="radiogroup"` 没有可读名称时，读屏软件只会念「单选按钮组」，
 * 用户不知道在选什么（「语言」还是「主题」）。各调用点本来就有一行 `cf-set__label`
 * 在视觉上做说明，但那是另一个元素、不会成为这个组的名字，所以必须显式传进来。
 */
export function Segmented({
  value,
  onChange,
  options,
  ariaLabel,
  className
}: {
  value: string
  onChange: (v: string) => void
  options: Array<{ v: string; label: string }>
  ariaLabel: string
  /** 额外修饰类（如看板评论 / 提交的 `bd__seg`）。默认只用基础类 `cf-seg`。 */
  className?: string
}): React.JSX.Element {
  return (
    <div className={className ?? 'cf-seg'} role="radiogroup" aria-label={ariaLabel}>
      {options.map((o) => (
        <button
          key={o.v}
          type="button"
          /* 可读状态：`is-on` 只是视觉类，读屏读不到「当前选的是哪个」。
             照项目既有写法（`EffortPicker.tsx` / `ModelMenu.tsx`）给 `role="radio"` + `aria-checked`。 */
          role="radio"
          aria-checked={value === o.v}
          className={`cf-seg__opt${value === o.v ? ' is-on' : ''}`}
          onClick={() => onChange(o.v)}
        >
          {o.label}
        </button>
      ))}
    </div>
  )
}

export function Toggle({
  on,
  onChange,
  disabled
}: {
  on: boolean
  onChange: () => void
  disabled?: boolean
}): React.JSX.Element {
  return (
    <button
      className={`cf-switch${on ? ' is-on' : ''}`}
      aria-pressed={on}
      disabled={disabled}
      onClick={onChange}
    >
      <span className="cf-switch__dot" />
    </button>
  )
}

/* ============================ 通用小件 ============================ */
// 全应用头像（角色 / 人类用户）统一走 Humation：
//  - 角色：seed=persona.id，叠加其 avatar spec（若有）。
//  - 用户：个人资料里的头像（图片 / spec；未配置时主进程回默认头像），读到前回落固定 seed（USER_AVATAR_SEED）。
// 结构：外层 .cf-ava 作定位框，内层 .cf-ava__face 放头像本体（形状与探出由 PersonaFace 自己画，外层不裁剪）。
export function Avatar({
  persona,
  user,
  size,
  busy,
  attention,
  unread,
  plain,
  compact
}: {
  persona?: Persona
  user?: boolean
  size?: number
  /** 不挂悬停提示：名字已经写在旁边的地方用（标题栏成员条、对话里成员名前的小头像）。 */
  plain?: boolean
  /** 框内构图（不探出）：≤20px 自动启用；尺寸由 CSS 决定的小头像（成员名前）显式传。 */
  compact?: boolean
  /** 忙碌（对话生成中）：底板从原形状慢慢变成星芒并转动，结束后变回（见 humation.tsx useBusyMorph）。 */
  busy?: boolean
  /** 待你处理（问答 / 计划 / 挂载 / 待确认名片）：右上角红点。 */
  attention?: boolean
  /** 有新消息未读：右上角红点。 */
  unread?: boolean
}): React.JSX.Element | null {
  const profile = useProfile()
  const style = { ...(size ? { '--sz': `${size}px` } : {}) } as React.CSSProperties
  const cls = `cf-ava${user ? ' is-user' : ''}`
  const seed = user ? USER_AVATAR_SEED : (persona?.id ?? '')
  const spec = user ? profile.avatar : parseAvatarSpec(persona?.avatar)
  // 红点排在 .cf-ava__face 之后，靠文档顺序压在头像之上。
  const marks = unread || attention ? <span className="cf-ava__dot" aria-hidden="true" /> : null
  // 非用户、非角色（理论上罕见）：空占位圈。
  if (!user && !persona)
    return (
      <div className={cls} style={style}>
        {marks}
      </div>
    )
  const title =
    user || plain
      ? undefined
      : `${(persona as Persona).name} · ${(persona as Persona).desc}${(persona as Persona).model ? ` · ${(persona as Persona).model}` : ''}`
  return (
    <div className={cls} style={style} title={title}>
      <span className="cf-ava__face">
        <PersonaFace
          seed={seed}
          spec={spec}
          image={user ? profile.avatarImage : (persona as Persona).avatarImage}
          title={title}
          compact={compact ?? (size ?? 28) <= 20}
          busy={busy}
        />
      </span>
      {marks}
    </div>
  )
}

/**
 * 引用恒定、调用时转给最新一次渲染的那个函数：传给 memo 组件的回调用它包一层，
 * 父组件重渲染时不会因回调换了引用而带着子组件一起重渲染，也不会调到旧状态。
 */
export function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn)
  ref.current = fn
  return useCallback((...args: A) => ref.current(...args), [])
}

/**
 * 「最早 / 最新」排序分段（`.cf-seg bd__seg`）：看板提交列表与一级评论**共用同一份**。
 * 两处一旦各写一份，排序方向或选项顺序迟早反着来。`ariaLabel` 由调用方给（读屏要念出在排什么）。
 */
export function SortSeg({
  ariaLabel,
  newestFirst,
  onChange
}: {
  ariaLabel: string
  newestFirst: boolean
  onChange: (newestFirst: boolean) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <Segmented
      className="cf-seg bd__seg"
      ariaLabel={ariaLabel}
      value={newestFirst ? 'newest' : 'oldest'}
      onChange={(v) => onChange(v === 'newest')}
      options={[
        { v: 'oldest', label: t('cf.board.segOldest') },
        { v: 'newest', label: t('cf.board.segNewest') }
      ]}
    />
  )
}

/**
 * 下拉胶囊的收起规则：点外部、Esc、窗口失焦都收起。开着时给 body 打 `cf-pop-open`，
 * 把窗口拖动区（`-webkit-app-region: drag`）临时改成可点击（见 `redesign.css`），点标题栏也能收起。
 *
 * 成员条 / 定时任务条 / 需求徽标三处是**同一份规则**（原先各抄一遍，改一处容易漏另两处）。
 * 收起 = `setAt(null)`，故直接收状态设置器；`setState` 本身引用恒定，依赖实际只有 `open`。
 */
export function usePopClose(
  open: boolean,
  ref: React.RefObject<HTMLElement | null>,
  setAt: React.Dispatch<React.SetStateAction<number | null>>
): void {
  useEffect(() => {
    if (!open) return
    const close = (): void => setAt(null)
    const onDown = (e: MouseEvent): void => {
      if (!ref.current?.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('blur', close)
    document.body.classList.add('cf-pop-open')
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('blur', close)
      document.body.classList.remove('cf-pop-open')
    }
  }, [open, ref, setAt])
}

/**
 * `.cf-members` 的入口按钮（成员条 / 定时任务条 / 需求徽标**同一形状**）：
 * `aria-label` 是数量文案、`aria-expanded` 跟开合，点击把入口的 `offsetLeft` 回报给调用方
 * （下拉列表据此对齐入口左边）。图标与数量由调用方以 children 给——三处的图标不同。
 */
export function MembersPill({
  open,
  countText,
  onToggle,
  children
}: {
  open: boolean
  countText: string
  onToggle: (entryLeft: number) => void
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <button
      type="button"
      className={`cf-members__entry${open ? ' is-open' : ''}`}
      aria-label={countText}
      aria-expanded={open}
      onClick={(e) => onToggle(e.currentTarget.offsetLeft)}
    >
      {children}
    </button>
  )
}

/** 浮层 / 弹窗的 Esc 关闭：挂载期间监听 window 的 keydown，按 Esc 调 `onClose`。 */
export function useEscapeClose(onClose: () => void): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
}

/**
 * 对话行尾的「定时任务」角标（群行与普通行同一形状）：是任务会话或有挂着的定时任务时显示，
 * title 是任务名清单（没有具体任务时退回「定时任务」页签名）。
 */
export function ThreadTaskBadge({
  isTask,
  tasks
}: {
  isTask: boolean
  tasks: TaskRecord[]
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (!isTask && tasks.length === 0) return null
  return (
    <span
      className="cf-thread__badge"
      title={
        tasks.length
          ? fill(t('cf.task.threadBadge'), {
              n: String(tasks.length),
              names: tasks.map((x) => x.title).join(t('cf.member.nameSep'))
            })
          : t('cf.tabTasks')
      }
    >
      <AlarmClock size={13} />
    </span>
  )
}
