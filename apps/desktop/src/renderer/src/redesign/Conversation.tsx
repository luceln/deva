/**
 * 对话流：分段渲染、滚动跟随、轮次目录。
 */
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArchiveRestore,
  Check,
  Copy,
  Eraser,
  Layers,
  ListChecks,
  RotateCcw,
  TextQuote,
  UsersRound
} from 'lucide-react'
import type { Persona } from '../mock/extensions'
import type { MemberMeta, TaskRecord } from '../../../preload'
import { SubagentProgressNotice } from '../features/chat/BackgroundTasks'
import {
  DecisionBatchGate,
  batchDecisionsOf,
  floatingCardIds,
  pendingAdvanceBlocks,
  pendingCloseoutBlocks,
  pendingDraftBlocks,
  singleDecisionBlocks
} from '../features/chat/DecisionBatchCard'
import { PendingDock } from './PendingDock'
import { MainWidthHandles } from './main-width'
import { usePendingDockNarrow } from './use-pending-dock-narrow'
import { useBrowserState } from '../features/browser/shared'
import { ModelSetupCard } from '../features/chat/ModelSetupCard'
import { MemberReportMessage } from '../features/chat/MemberReportCard'
import {
  type ChatBlock,
  type ChatMessage,
  type PendingCard,
  type SendAttachment,
  type SessionLiveState,
  type StreamStatus,
  useChatStream,
  useChatState
} from '../store/chat'
import { hasUsableModel, useModels } from '../store/models'
import { NEW_MEMBER_TOKENS } from '../../../shared/mention'
import { useI18n } from '../i18n/i18n'
import {
  avatarDataUri,
  parseAvatarSpec
} from '../components/humation'
import {
  StatusIndicator,
  deriveActivity,
  hasProcess,
  MemberFaceContext,
  TaskNamesContext
} from '../features/chat/blocks'
import { RewindModal } from './RewindModal'
import { fill, useStableCallback, Avatar } from './shell-common'
import { ContextMenu } from './ContextMenu'
import { canStartNewContext } from './ClearNotice'
import { type MemberEntry, MemberBar, type MemberWait, MemberAsks } from './MemberBar'
import { GroupTeamBar, isTeamMember, teamStateIn } from './GroupThread'
import type { DispatchReqHandler, MemberCardHandlers } from './member-card-handlers'
import { TaskBar, TaskLogHead, MemberLogHead } from './TaskBar'
import { RequirementBar } from './RequirementBar'
import {
  type MentionLookup,
  MentionContext,
  quoteOf,
  type MemberReportHead,
  withoutHeadline,
  MemberInlineFace,
  ConvMessage
} from './ConvMessage'
import { splitQuotes } from '../../../shared/quote'
import { type SlashCommand, type ComposerPrefill, MemberProgressNotice, Composer } from './Composer'

/**
 * 「回到底部」按钮的显隐阈值：距底 ≤ 此像素即隐藏按钮（= 视为已在底部）。
 *
 * 与 {@link AT_BOTTOM_EPS} 分开是刻意的——以前一个 64 兼两种职责，结果是按钮出现得太晚
 * （要滚到离底 64px 才出现，而那时用户其实早就不在底部了）。
 * 200px 的依据：三家实现交叉验证的取值，约等于「一行消息 + 呼吸间距」的视觉距离，
 * 用户在这个范围内仍算「在看最新内容」，不必打扰；一旦超过，按钮就该出现给他退路。
 *
 * 本阈值只管「按钮显不显示」（提示语义，宽松），**不参与**「要不要恢复自动跟随」的判定。
 */
const BOTTOM_THRESHOLD = 200

/**
 * 「真的贴底」的容差（px）——位置判据（**与方向判据一起用**，见 {@link onScroll}）。
 *
 * 取值依据：只吸收**浏览器取整误差**，不吸收任何「用户意图」。贴底之后三者之差实测是
 * **0.14px**（`scrollHeight`/`clientHeight` 取整，`scrollTop` 带小数；dpr 1 / 1.25 / 1.5 / 2 全一样，
 * 见 `.deva/qa/check-conv-stream-follow.cjs` 的 B4 说明）。
 *
 * **为什么是 0.5 而不是 1**：浏览器把滚动位移做成分帧平滑动画，首帧位移是亚像素级的——
 * 真机实测一格 100px 首帧 1.71px。1px 的容差罩不住「中间那些」亚像素步；0.5 能挡住 100px 档的
 * 1.71px，同时 0.14 的取整误差仍能通过（**不能取 0**：取整误差下永不成立）。
 *
 * **但容差挡不住最细的一档**：一格 33px（1 行）时首帧距底差实测只有 **0.43px**，落在 0.5 之内。
 * 所以位置判据永远不能单独用 —— 恢复跟随还必须带方向条件（见 {@link onScroll}），
 * 方向那一条才是主判据，这个容差只是收紧次级边界。
 *
 * **曾经是 8px，那是个 bug**：上滚 4px（触摸板/惯性尾段的常见单步位移）会被判成「已回到底」，
 * 于是脱离跟随被当场撤回，下一个流式 chunk 又把视口拽回底部——表现为「输出时一滚动页面就跳」。
 */
const AT_BOTTOM_EPS = 0.5

/** 是否真的贴在底部（含 {@link AT_BOTTOM_EPS} 容差）。内容不足一屏时三者为等值、差 0，同样算贴底。 */
function atBottomOf(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= AT_BOTTOM_EPS
}

/**
 * **恢复跟随**用的位置容差，只给 `onScroll` 用（{@link resumeNearBottom}）。
 *
 * 与 {@link AT_BOTTOM_EPS}（0.5，判「是否真的贴底」）分开：那个还被程序性贴底判定用着，
 * 要的就是严格；这个判的是「人滚到这儿算不算想看最新」。
 *
 * **为什么必须比 0.5 宽**（实测，Deva-25）：滚轮追到底时浏览器会把 `scrollTop` 夹到 max，
 * dist 能到 0；但真机用户停在「最后一行刚好看得见」时 dist 常见 3~8px，`0.5` 一律判不中。
 * 于是脱开跟随后**手动滚到底永远恢复不了**，只剩「点箭头」那条精确路径
 * （用户原话：「我哪怕手动滚动到底部，还是无法自动跟随，现在只能先向上滚动到出现那个向下图标」）。
 * 实测序列：dist 1200 → 4，`movingUp:false`、`stick` 仍是 false。
 *
 * **放宽为什么不会退回「上滚 4px 被撤回」**：那条判据现在由**方向**把着（`movingUp`），
 * 上滚 4px 时 `scrollTop` 变小、`scrollHeight` 不变 → `movingUp` 为真 → `atBot` 直接 false，
 * 容差多宽都够不着。容差只管「往下滚、离底多近算到了」。
 * 取 12：一格滚轮 ~100px、惯性尾段 ~4px、贴底观感偏差实测 3~8px，12 能罩住且不到半行正文。
 */
const RESUME_EPS = 12

/** 距已渲染内容的顶部不足此像素时补一段更早的历史（见 WINDOW_TURNS）。 */
const LOAD_MORE_PX = 120

/** 「人滚到这儿算回到底了」——用 {@link RESUME_EPS}，**不要**拿它判断程序性贴底。 */
function resumeNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= RESUME_EPS
}

/**
 * 长对话分段渲染：打开对话时只渲染最后 WINDOW_TURNS 轮，滚到离已渲染内容的顶边（或跳转后的底边）
 * 不足 LOAD_MORE_PX 时再补一段同样多的轮。整条历史一次挂载的话，Markdown 解析、代码高亮与整页布局都随
 * 长度线性增长：几百轮的对话每次切换都要卡十几秒，上千轮能把渲染进程撑崩。
 */
const WINDOW_TURNS = 10

/**
 * 写滚动位置，并把「已知的上一位置」基线一起更新。
 *
 * 为什么必须成对：`scroll` 事件分不出是用户滚的还是程序滚的（浏览器不给来源）。
 * 我们靠「这次 scrollTop 比上次记的小 → 用户在往上滚」来判断脱离跟随（见 onScroll 的兜底分支）；
 * 如果程序自己写完位置不改基线，下一个 scroll 事件就会被读成「用户上滚」，
 * 于是补段的落位、贴底跟随这些自己的动作会把跟随状态打断——表现是「输出时莫名停止跟随」。
 *
 * 所有 `el.scrollTop = …` 都必须走这里（`scrollTo` 的平滑那个除外，它走 scrollend 收尾，见 jumpToLatest）。
 */
function writeScrollTop(el: HTMLDivElement, top: number): void {
  el.scrollTop = top
  // 记的是**浏览器实际采纳的值**，不是传进来的：越界值会被夹到 [0, scrollHeight - clientHeight]，
  // 记原值会让基线偏大，下一个 scroll 事件就误判成「用户往下滚了」。
  lastTopOf(el, el.scrollTop)
}

/**
 * 每个滚动容器「上一次 scroll 事件时看到的内容高度」。
 *
 * 用来区分「`scrollTop` 变小」的两种来源：用户往上滚（高度不变），还是内容变矮后浏览器把
 * `scrollTop` 夹小（高度也小了）。后者不是用户意图，却被 {@link onScroll} 的方向判断误当成上滚，
 * 于是 `stickRef` 被置 false —— 用户「明明没滚动」却被甩在后面。
 * 实测（Deva-25）：展开/收起工作过程块时 `scrollTop` 14361 → 13606，而 `scrollHeight` 只从
 * 15102 降到 15068，`movingUp` 判成 true、`stickRef` 直接变 false。
 */
const lastHeightMap = new WeakMap<HTMLElement, number>()
function lastHeightOf(el: HTMLElement, next?: number): number {
  if (next !== undefined) {
    lastHeightMap.set(el, next)
    return next
  }
  return lastHeightMap.get(el) ?? el.scrollHeight
}

/**
 * 每个滚动容器「已知的上一位置」。用 WeakMap 而不是 ref 传参：
 * writeScrollTop 是模块级函数，被 useLayoutEffect / 事件回调多处调用，走 ref 会让每处都得带一个参数。
 */
const lastTopMap = new WeakMap<HTMLElement, number>()
function lastTopOf(el: HTMLElement, next?: number): number {
  if (next !== undefined) {
    lastTopMap.set(el, next)
    return next
  }
  return lastTopMap.get(el) ?? el.scrollTop
}

/**
 * 视野锚点：内容高度变化（收起工作过程、卡片收敛成一行、流式正文变长）前后，把读者正在看的那一行钉住。
 *
 * 为什么需要：`.cf-msgs` 关掉了浏览器的滚动锚定（`overflow-anchor: none`，见 redesign.css——补段那套手写
 * 落位与它各算一遍会打架），于是内容高度一变、`scrollTop` 不动，画面就整体滑一截：收缩发生在视野上方时，
 * 读者正在读的内容被整段推走。这里按锚点相对视口顶的偏移把 `scrollTop` 补回来。
 *
 * 锚点取**视野上沿那个元素**（`elementsFromPoint`，细到段落里的一行），不取消息根节点：收缩常常就发生在
 * 读者正在读的这条消息内部（末条里那张卡收进时间轴），消息根节点一动不动，量不出位移。
 * 元素被换掉（卡片收敛、块重建）时退回消息根节点，两者各记各的偏移。
 *
 * 与补段的 `anchorRef` / `restoreAnchor` 是两套：那套只在补一段更早历史时用，抓取与落位之间隔着一次渲染、
 * 由 `loadingRef` 管闸门；这套每次布局都重记，覆盖流式正文与卡片收敛这些随时发生的高度变化。
 * 贴底时一律不记也不补——由落底副作用直接落到新的底部。
 */
const visAnchorMap = new WeakMap<
  HTMLElement,
  { node: HTMLElement | null; nodeDoc: number; id: string; rootDoc: number; scrollTop: number } | null
>()

/** 元素在「内容坐标系」里的位置：不随 `scrollTop` 变，只随内容自身移动（收缩、插入）变。 */
function docPosOf(el: HTMLDivElement, n: HTMLElement): number {
  return n.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop
}

/** 视野上沿那个元素（`.cf-msgs` 内最深、且不吸顶的一个），取不到时给 null。 */
function topElementOf(el: HTMLDivElement): HTMLElement | null {
  const box = el.getBoundingClientRect()
  // 取中间那一列：消息正文居中对齐，上沿正中基本都落在正文里，而不是头像列或左侧留白上。
  for (const n of document.elementsFromPoint(box.left + el.clientWidth / 2, box.top + 2)) {
    if (n === el || !el.contains(n)) continue
    // 吸顶 / 固定的元素不跟内容走（工作过程折叠条吸在可视区上沿）：拿它当锚点量不出任何位移。
    const pos = getComputedStyle(n).position
    if (pos === 'sticky' || pos === 'fixed') continue
    return n as HTMLElement
  }
  return null
}

/**
 * 记下视野上沿的位置（脱离跟随时才记）。
 *
 * **锚点必须落在一条消息根 `[data-msg-id]` 上**（#221）：视野上沿可能是 `StatusIndicator`、
 * 流式思考预览这类**回合结束就卸载 / 重建的临时节点**，它们没有稳定身份；直接拿节点当锚点，
 * 下一次渲染节点没了（或 React 复用到了别处），补出来的位移就是错的，甚至把视口一路拽到顶。
 * 所以这里记「消息根 id + 根内偏移」：节点还在同一个根里就按节点精确补；节点没了但根还在，
 * 退到根的位置补（精度降一档，但不会跳顶）；根也没了就不补。
 * 不在任何消息根里的临时节点**不留空锚点**（清掉旧锚点，宁可不补也不补错）。
 */
function captureVisual(el: HTMLDivElement, following: boolean): void {
  if (following) {
    visAnchorMap.delete(el)
    return
  }
  const node = topElementOf(el)
  const root = node?.closest<HTMLElement>('[data-msg-id]') ?? null
  if (!root) {
    visAnchorMap.delete(el)
    return
  }
  const rootDoc = docPosOf(el, root)
  visAnchorMap.set(el, {
    node,
    nodeDoc: node ? docPosOf(el, node) : 0,
    id: root.dataset.msgId ?? '',
    rootDoc,
    scrollTop: el.scrollTop
  })
}

/**
 * 把锚点摆回原来相对视口顶的位置（统一入口，补段 / 收缩 / 尺寸变化都走它）。
 *
 * **量的是锚点在内容坐标系里挪了多少**（{@link docPosOf}），不是它相对视口挪了多少：
 * 后者混着浏览器夹位量——内容变矮到「滚动余量不够」时，浏览器会在布局那一刻把 `scrollTop` 夹到新上限，
 * 等于画面已经自己往下滑了一截。夹位量与收缩量在「相对视口」的位移里加在一起，分不开；
 * 而在内容坐标系里，夹位根本不影响锚点的位置，量到的就是纯粹的内容位移。
 *
 * 落点加 `clamp` 到 `[0, scrollHeight - clientHeight]`：没有夹取时，锚点节点被 React 复用 / 挪位后
 * `target` 可能是任意负数，浏览器把它夹到 0，画面直接跳到对话最顶（#221 的根因）。
 * 落底路径（贴底时的 `writeScrollTop(el, el.scrollHeight)`）不经过这里，别把落底改掉。
 *
 * 写完后把基线的 `scrollTop` 同步成实际采纳值，保证幂等：同一次收缩 RO 与 scroll 两条路径都会调到这里，
 * 不幂等就会把自己刚写的位移当成内容位移再补一遍。
 */
function reconcileScroll(el: HTMLDivElement, preferCurrent = false): void {
  const a = visAnchorMap.get(el)
  if (!a) return
  let thenDoc: number
  let nowDoc: number
  const rootNow = a.id ? el.querySelector<HTMLElement>(`[data-msg-id="${CSS.escape(a.id)}"]`) : null
  // 节点还在、且仍属于同一条消息根：按节点精确补偿。
  if (a.node && a.node.isConnected && (!rootNow || rootNow.contains(a.node))) {
    thenDoc = a.nodeDoc
    nowDoc = docPosOf(el, a.node)
  } else if (rootNow) {
    // 节点被换掉（回合结束卸载临时节点）但消息根还在：退到根的位置补，精度降一档。
    thenDoc = a.rootDoc
    nowDoc = docPosOf(el, rootNow)
  } else {
    // 根也没了（消息被删）：不补，避免按失效锚点乱跳。
    visAnchorMap.delete(el)
    return
  }
  const max = el.scrollHeight - el.clientHeight
  // 补段路径（preferCurrent）用**落位这一刻**的 scrollTop：抓取到落位之间用户可能又滚了，
  // 那一段必须保留（`a.scrollTop` 是抓取那一刻的值，会把它抹掉）。收缩 / 尺寸变化路径仍用
  // `a.scrollTop`：浏览器夹位会改小 `el.scrollTop`，拿实时值会把夹位量当成用户位移吞掉。
  const base = preferCurrent ? el.scrollTop : a.scrollTop
  const target = Math.max(0, Math.min(base - (thenDoc - nowDoc), max))
  if (Math.abs(target - el.scrollTop) >= 1) {
    writeScrollTop(el, target)
    a.scrollTop = el.scrollTop
  }
}

/**
 * 右侧「对话轮次索引」面板参数。纯渲染层视觉常量：不持久化、不给设置项。
 * 面板只索引用户消息（对话的锚点），轮次少时不出现，避免短对话占位。
 */
/** 触发阈值：用户消息条数 ≥ 此值才渲染面板。 */
const TOC_MIN_TURNS = 4

/**
 * 当前轮判定线：距滚动容器顶边的偏移（px），最后一条越过它的用户消息即当前轮。
 *
 * **随视口高度自适应**（`min(96, clientHeight × 0.2)`，取 dsh 网页版口径）：
 * 写死 48px 时，窗口高到 1200 这份偏移只占 4%，判定线几乎贴着顶边——滚到一段内容的中部，
 * 高亮仍停在上一轮，用户看到的就是「缩略条位置偏上」。视口矮时又反过来占得太多。
 * 比例值让判定线始终落在「视野上部约五分之一」的位置；上限 96 防止超高窗口下判定线跑到下一屏。
 *
 * 仍须与 {@link TOC_JUMP_PAD} 保持接近——二者之差若超过相邻两条用户消息的最小间距，
 * 跳转落位后下一轮会立刻越线把高亮抢走，表现为「点了 A 却亮 B」。
 */
const TOC_ACTIVE_OFFSET_MAX = 96
const TOC_ACTIVE_OFFSET_RATIO = 0.2

/** 跳转后目标消息距容器顶边的留白（px）。 */
const TOC_JUMP_PAD = 16

/** 索引项保留的文本长度上限（DOM 体积护栏）；列表里的视觉截断交给 CSS line-clamp。 */
const TOC_TEXT_MAX = 200

/**
 * 当前轮判定线离滚动容器顶边多远（px）。按**量到的那一刻**的视口高度算，不做成常量：
 * 窗口拉窄拉宽后视口高度变了，判定线得跟着变，否则高亮位置又偏（见 {@link TOC_ACTIVE_OFFSET_MAX}）。
 */
function tocActiveOffset(el: HTMLElement): number {
  return Math.min(TOC_ACTIVE_OFFSET_MAX, el.clientHeight * TOC_ACTIVE_OFFSET_RATIO)
}

/**
 * 索引里有的轮起点（同 tocItems）：用户消息与后台通知行、成员对话里派来的任务。成员交差 / 唤醒主角色那种
 * 不显示的起点（.is-quiet）不算——它们不进索引，算进来就会出现「当前轮在索引里没有、一项都不亮」。
 */
const TOC_ANCHOR = '.cf-msg.is-user[data-turn]:not(.is-quiet), .cf-msg.is-task[data-turn]'

/**
 * 面板一屏最多显示的索引条数，多出的在列表内部滚动（条数本身不设上限）。
 * 不做成「条数 × 固定行高」的估算：索引项 1~2 行不定高，收起态只剩刻度更矮，
 * 必须实测第 N 条的底边才不会多显或少显一条。
 */
const TOC_VISIBLE_MAX = 10

/**
 * 「当前轮在可视区内」判定的上下留白（px）。等于展开态列表的 `padding`（`--space-2`）：
 * 贴着边线才算「在里面」的话，条目正好压在边框上时会被判成不可见，于是每滚一格都去微调一次。
 */
const TOC_SCROLL_PAD = 8

/**
 * 把某个索引项摆到列表**正中**所需的 `scrollTop`（越界夹紧）。
 *
 * 用实测 `getBoundingClientRect()` 算，不用「条数 × 固定节距」：索引项是文字，1~2 行不定高，
 * 收起态只剩刻度更矮，任何固定节距在换宽度 / 展开态都会算偏（dsh 用虚拟列表才敢用节距）。
 *
 * 幂等：同一布局下连调两次返回同值，所以「首帧量到一半、下一帧再算」可以反复调用而不会漂移。
 */
function tocCenterTarget(list: HTMLElement, item: HTMLElement): number {
  const lr = list.getBoundingClientRect()
  const ir = item.getBoundingClientRect()
  /* 条目在**内容坐标**里的顶边：现在离列表顶的视觉距离 + 已滚过的量。 */
  const itemTop = ir.top - lr.top + list.scrollTop
  const max = Math.max(0, list.scrollHeight - list.clientHeight)
  return Math.min(max, Math.max(0, itemTop + ir.height / 2 - list.clientHeight / 2))
}

/**
 * 某个索引项是否已在列表可视区内（含上下 {@link TOC_SCROLL_PAD} 留白）。
 * 用来实现「已可见就不动」——每次把画面抢回中间会让正在读索引的用户没法看。
 */
function tocItemVisible(list: HTMLElement, item: HTMLElement): boolean {
  const lr = list.getBoundingClientRect()
  const ir = item.getBoundingClientRect()
  return ir.top >= lr.top + TOC_SCROLL_PAD && ir.bottom <= lr.bottom - TOC_SCROLL_PAD
}

/**
 * 把展示消息按「轮」分组为连续区间（to 独占）。turn>=0 为可删的对话轮（0 基，每遇一条 user 消息 +1）；
 * turn=-1 为首条 user 之前的前言（压缩摘要 / 历史提示气泡等，不可删）。turn 值与主进程 turnRanges 同源
 * （都以「数用户气泡」为轮界），故渲染层选中的轮下标可直接交给主进程按轮删除，逐一对齐。
 */
function groupTurns(messages: ChatMessage[]): { turn: number; from: number; to: number }[] {
  const groups: { turn: number; from: number; to: number }[] = []
  let turn = -1
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'user') turn++
    const last = groups[groups.length - 1]
    if (last && last.turn === turn) last.to = i + 1
    else groups.push({ turn, from: i, to: i + 1 })
  }
  return groups
}

export function Conversation({
  owner,
  currentSessionId,
  messages,
  streaming,
  streamStatus,
  focusRoot,
  onOpenProfile,
  onSend,
  onStop,
  onMount,
  onAsk,
  onPlan,
  onMountReq,
  onDispatchReq,
  onOpenProposal,
  onOpenAutotask,
  onResolveReport,
  onUndoClear,
  onBranchFromClear,
  onArchiveClear,
  onDeleteClear,
  onDeleteTurns,
  onClearContext,
  archived,
  onUnarchive,
  isGroup,
  onAddTeam,
  onOpenBoardCard,
  attention,
  prefill,
  onPrefill,
  onPrefillConsumed,
  onDispatch,
  dispatchOverlay,
  members,
  formerMembers,
  sessionStates,
  mentionables,
  onOpenMember,
  onOpenWaiting,
  onRemoveMember,
  onRenameMember,
  onStopTeam,
  onRetryTeam,
  pendingCards,
  boundTasks,
  taskPersonaOf,
  onOpenTask,
  onRunTask,
  onToggleTask,
  onDeleteTask,
  onEditTask,
  taskView,
  memberView,
  teamInfo
}: {
  owner?: Persona
  currentSessionId: string
  messages: ChatMessage[]
  streaming: boolean
  streamStatus: StreamStatus
  focusRoot: string | null
  onOpenProfile: (id: string) => void
  onSend: (text: string, attachments?: SendAttachment[]) => Promise<boolean>
  onStop: () => void
  onMount: (path: string | null) => void
  /** sessionId 缺省为当前对话；在主对话里答成员的卡时传成员会话 id（三个回应同）。 */
  onAsk: MemberCardHandlers['onAsk']
  onPlan: MemberCardHandlers['onPlan']
  /** 回应「请求挂载工作区」（path=用户选定目录 / null=暂不挂载）。 */
  onMountReq: MemberCardHandlers['onMountReq']
  /**
   * 回应派发确认卡（模型提议时必须回，否则模型永久挂住，`timedWait` 无超时）。
   * 三态语义与完整说明见 `features/chat/DispatchRequestCard.tsx` 的 `DispatchReqHandler`：
   * `newSessionId` 有值 = 建成；`null` 无 `reason` = 用户点了「先不用」；
   * `null` 有 `reason` = 建会话失败（第三态）。
   */
  onDispatchReq: DispatchReqHandler
  onOpenProposal: (block: Extract<ChatBlock, { kind: 'agentcard' }>) => void
  /** created 态定时任务名片「打开任务会话」。 */
  onOpenAutotask: (taskId: string) => void
  /** 成员回传卡拍板（W4）：merge / hold。主进程记下决定后重载会话，回执显示在卡上。 */
  onResolveReport: (reportId: string, kind: 'merge' | 'hold') => void
  /** 撤销最后一次清空（清空分隔线上的「撤销」）。省略则不画操作。 */
  onUndoClear?: () => void
  /** 从最后一次清空处分出新会话并切换过去。 */
  onBranchFromClear?: () => void
  /** 归档清空前的记录（另存为一条已归档的新对话并从当前对话移除）。 */
  onArchiveClear?: () => void
  /** 删除清空前的记录（永久删除，含二次确认）；count = 清空前的消息条数。 */
  onDeleteClear?: (count: number) => void
  /** 按「轮」删除选中轮次（含破坏性确认）；返回是否已删（true=退出选择态并清空选择）。 */
  onDeleteTurns: (turnIndices: number[]) => Promise<boolean>
  /** 全部清除：清空这段对话的全部上下文（含破坏性确认）。 */
  onClearContext: () => void
  /**
   * #154 团队：当前会话是某个群名下的一条团队（`team: true`）。头部在角色名后挂一枚「团队」身份标——
   * 团队会话照自己的完整会话视图渲染（自己的历史、自己的成员条），不是成员会话视图。
   */
  teamInfo?: { name: string; groupTitle: string }
  /** 当前对话已归档：标题栏显示「已归档」与「移回对话列表」。 */
  archived: boolean
  onUnarchive: () => void
  /** #154 群聊骨架：这一条是团队群（头部出「＋ 加入团队」入口、空消息态给「先加入团队」提示）。 */
  isGroup?: boolean
  /** #154 群聊骨架：「＋ 加入团队」占位回调（等主进程的加入团队 IPC）。 */
  onAddTeam?: () => void
  /**
   * 会话头部「看板认领胶囊」被点了：跳到看板并打开这张卡。
   *
   * 传 `cardId` 而不是 `BoardCard` 对象：目标是「导航到那张卡」，
   * 外壳层的 `boardScreen` 只记 id（它与卡片快照解耦，卡被改过也不会带着旧快照跳过去）。
   */
  onOpenBoardCard: (cardId: string) => void
  /** 当前会话有待用户处理的卡片（问答 / 计划 / 挂载请求）：此时不开回滚面板。 */
  attention: boolean
  /** 输入框预填（一次性、不发送）；null 表示无待预填。 */
  prefill: ComposerPrefill | null
  /** 请求预填输入框（回滚恢复对话后把该轮原问题放回去）；quote=true 是放进引用条（右键「引用」）。 */
  onPrefill: (text: string, quote?: boolean) => void
  /** Composer 消费预填后回调，父层据此置空，避免重挂载时复活旧预填。 */
  onPrefillConsumed: () => void
  /** 「＋ 新工作区」：点了浮出起点选择器、真建 worktree（见 NewWorktreePicker）。缺省不显示这颗按钮。 */
  onDispatch?: () => void
  /** 输入盒上方那层浮层（起点选择器），原样转交给 Composer 挂到定位锚上。 */
  dispatchOverlay?: React.ReactNode
  /** 当前主对话的成员（未移除的）：标题栏角色名后的一排头像，点开是成员卡片。 */
  members: MemberEntry[]
  /** 当前主对话里已移除的成员：只用来给对话里旧的派任务步骤、交差回复配头像。 */
  formerMembers: MemberEntry[]
  /** 各会话的活动态：成员头像的忙碌扫光取成员会话的。 */
  sessionStates: Record<string, SessionLiveState>
  /** 输入框开头敲 @ 的联想候选（本对话成员与可加入的角色）。 */
  mentionables: SlashCommand[]
  /** 打开某个成员的对话（在当前对话区切换到它的成员会话）。 */
  onOpenMember: (memberSessionId: string) => void
  /** #154 群聊：点开在等你处理的团队，直达它的待确认卡（缺省同 onOpenMember）。 */
  onOpenWaiting?: (memberSessionId: string) => void
  onRemoveMember: (m: MemberMeta) => void
  /** #154 群聊：停掉 / 重试群里的一个团队（团队条下拉里按状态给）。 */
  onStopTeam?: (m: MemberMeta) => void
  onRetryTeam?: (m: MemberMeta) => void
  /** #154 群聊：重命名群里的一个团队（团队条胶囊上的铅笔入口）。 */
  onRenameMember?: (m: MemberMeta) => void
  /** 各会话正等用户处理的交互卡：成员的在主对话末尾显示为胶囊 + 卡片（见 MemberAsks）。 */
  pendingCards: Record<string, PendingCard[]>
  /** 绑定在本对话上的定时任务：标题栏成员入口旁的闹钟入口（见 TaskBar）。 */
  boundTasks: TaskRecord[]
  /** 定时任务以自己的身份发言时，按任务名找它所用的角色（头像用，见 TaskSpeakerFace）。 */
  taskPersonaOf: (title: string) => Persona | undefined
  /** 打开某个任务的任务对话（整页切换，同成员对话）。 */
  onOpenTask: (task: TaskRecord) => void
  onRunTask: (task: TaskRecord) => void
  /** 暂停 / 继续。 */
  onToggleTask: (task: TaskRecord) => void
  /** 删除定时任务（先弹确认框）。 */
  onDeleteTask: (task: TaskRecord) => void
  onEditTask: (task: TaskRecord) => void
  /** 正在看的任务对话：标题栏换成「← 主角色 | 闹钟 任务名 · 日程 · 下次」+ 立即运行 / 暂停 / 编辑。owner 是主对话的角色。 */
  taskView?: {
    task: TaskRecord
    owner?: Persona
    onBack: () => void
    /** 主对话有新回复或待处理：返回按钮上亮提示点。 */
    backAlert: boolean
  }
  /**
   * 正在看的成员对话：标题栏换成「← 主角色 | 成员」，可以直接跟成员说话（会同步告知主角色）；主智能体派来的
   * 任务画成「X 派来的任务」。owner 是主对话的角色（本组件的 owner 此时是成员的身份）。
   */
  memberView?: {
    entry: MemberEntry
    owner?: Persona
    mainRoot: string | null
    onBack: () => void
    /** 主对话有新回复或待处理：返回按钮上亮提示点。 */
    backAlert: boolean
  }
}): React.JSX.Element {
  const { t, locale } = useI18n()
  /* #144：主会话里成员会话仍待确认的需求卡，并入对话末尾的等待区（MemberAsks）。 */
  const { pendingMemberReqs } = useChatState()
  /* 决策候选批量确认（#28）：**按归属看板卡分组**，每组 2 条以上才收拢成一张聚合卡，排在最末。
     用户原话：「感觉是一张卡比较好，不然针对不同看板聚合会让用户感觉决策有些混乱，
     不知道这是哪个看板的决策」——所以聚合单位是一张看板卡，不是整个会话。
     组内只有 1 条时不聚合（那条由停靠区渲染成一张 `ReqDecisionCard`，见下）。做法照 `chat-display.ts` 的
     `floatPendingCloseouts`，只是搬的是 `reqdecision`、搬在渲染层（见 `features/chat/DecisionBatchCard.tsx`）。 */
  const batchGroups = useMemo(() => batchDecisionsOf(messages), [messages])
  /* 同一张卡只提了 1 条的决策候选：不进聚合卡，但**同样搬进停靠区**（用户要求「放一起，
     不然一会儿出现在外面，一会儿出现在里面」）。两种形态互补，合起来正好是待确认决策的全集。 */
  const pendingSingles = useMemo(() => singleDecisionBlocks(messages), [messages])
  /* 待确认 F 卡（列推进确认）：同样浮到滚动内容末尾，但不聚合——它一张就是一张。
     留在原位置时用户得往上翻一百多条才找得到（2026-12-08 实测），见 `pendingAdvanceBlocks`。 */
  const pendingAdvances = useMemo(() => pendingAdvanceBlocks(messages), [messages])
  /* 待确认 C 卡（草稿转正）：与 D / F 同族，一起停在输入框上方（见 `pendingDraftBlocks`）。 */
  const pendingDrafts = useMemo(() => pendingDraftBlocks(messages), [messages])
  /* 待确认 G 卡（结项确认）：块本身一直在 messages 里（主进程此前只是把它搬到末尾气泡），
     渲染层按同一口径自己挑，不额外加协议字段（见 `pendingCloseoutBlocks`）。 */
  const pendingCloseouts = useMemo(() => pendingCloseoutBlocks(messages), [messages])
  /* 原位置隐藏要收**所有组**的 id（外加待确认 D 单条 / F / C / G 卡）成一个 Set：D 按 `cardId` 归组、
     其余单张，但隐藏只按 `block.id` 查表，所以共用这一份集合（见 `floatingCardIds`）。
     漏了 `pendingSingles` 就会「停靠区一张 + 原位一张」，点掉一张另一张还留着。 */
  const floatingIds = useMemo(
    () => floatingCardIds(batchGroups, pendingAdvances, pendingDrafts, pendingCloseouts, pendingSingles),
    [batchGroups, pendingAdvances, pendingDrafts, pendingCloseouts, pendingSingles]
  )
  /* 会话列是否矮到停靠区该自动收成一行（实测 800×600 只剩 90px 正文，见 `usePendingDockNarrow`）。 */
  const { convRef, narrow: narrowDock } = usePendingDockNarrow()
  const scrollRef = useRef<HTMLDivElement>(null)
  // 成员在内置浏览器里等你操作（登录、验证等）：同提问 / 计划，在对话末尾放一枚胶囊提醒（见 MemberAsks）。
  const browserState = useBrowserState()
  // 在本对话中运行的定时任务名（小写）：主角色的 member_send / member_status 也能点到它们（见 blocks.tsx TaskNamesContext）。
  // 与成员同名的让给成员（主进程同样先找成员）。
  const taskNames = useMemo(() => {
    const memberNames = new Set([...members, ...formerMembers].map((m) => m.meta.name.toLowerCase()))
    return new Set(boundTasks.map((x) => x.title.trim().toLowerCase()).filter((n) => n && !memberNames.has(n)))
  }, [boundTasks, members, formerMembers])
  const taskNameCtx = useMemo(
    () => ({ has: (name: string) => taskNames.has(name.trim().toLowerCase()), only: taskNames.size > 0 && !members.length }),
    [taskNames, members]
  )
  // 执行步骤里成员名前的小头像（派任务、建成员等，见 blocks.tsx MemberFaceContext）：按名字在主对话名单里找，含已移除的。
  // 定时任务名前不放图标。
  const memberFace = useCallback(
    (name: string): React.ReactNode => {
      const key = name.trim().toLowerCase()
      const hit = [...members, ...formerMembers].find((m) => m.meta.name.toLowerCase() === key)
      return hit?.persona ? <MemberInlineFace persona={hit.persona} /> : null
    },
    [members, formerMembers]
  )
  // 成员会话 id → 显示身份（进度提示里的头像，含已移除的）。
  const memberPersonaOf = useCallback(
    (sid: string): Persona | undefined => [...members, ...formerMembers].find((m) => m.meta.sessionId === sid)?.persona,
    [members, formerMembers]
  )
  // 用户消息里的 @ 成员标签（见 MentionText）：现在可 @ 的成员与角色，加上已移除的成员（旧消息照样显示它当时的
  // 头像与名字），以及「新建成员」标记。成员对话里不做。
  const mentionLookup = useMemo<MentionLookup | null>(() => {
    if (memberView) return null
    const faces = new Map<string, Persona | undefined>()
    for (const c of mentionables) if (c.kind === 'mention') faces.set(c.name, c.persona)
    for (const m of formerMembers) if (!faces.has(m.meta.name)) faces.set(m.meta.name, m.persona)
    return {
      names: [...faces.keys(), ...NEW_MEMBER_TOKENS],
      face: (name) => {
        const p = faces.get(name)
        return p ? avatarDataUri(p.id, parseAvatarSpec(p.avatar), p.avatarImage) || null : null
      }
    }
  }, [memberView, mentionables, formerMembers])
  // 一个可用模型都没有（首次安装的常态）→ 对话区显示「接入模型」引导卡；须等配置载入，否则启动瞬间误判。
  const { providers: modelProviders, ready: modelsReady } = useModels()
  const needModelSetup = modelsReady && !hasUsableModel(modelProviders)

  // 是否「贴住底部」：决定流式新内容是否自动跟随。用户上滚离开底部即脱离跟随，回到底部（或点「回到最新」）
  // 恢复跟随。ref 供滚动副作用同步读取（避免闭包过期、其变化不触发副作用重跑），state 仅驱动浮标显隐。
  const stickRef = useRef(true)
  const [atBottom, setAtBottom] = useState(true)
  /**
   * 改跟随状态（{@link stickRef}），并顺带把视野锚点基线重置。
   *
   * 基线必须跟着跟随态重置（见 `captureVisual`）：贴底时内容变化由落底副作用接管、不记锚点；若留着
   * 脱离前的旧锚点，恢复跟随后再断开时会拿旧位置去补，画面被拽回很远的地方。
   */
  const setStick = useCallback((v: boolean): void => {
    if (stickRef.current === v) return
    stickRef.current = v
    const el = scrollRef.current
    if (el) captureVisual(el, v)
  }, [])
  /** 补段闸门：一次只跑一个，渲染落位完成前不再触发（惯性滚动会在一个手势里刷出几十个 scroll 事件）。 */
  const loadingRef = useRef(false)

  // 选择态（按轮删除）：selecting=是否在选择模式；selected=选中的轮下标集合（0 基，与 groupTurns 一致）。
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<number>>(() => new Set())
  // 右键菜单：记录光标位置、命中的轮下标（turn=null 表示未落在某一轮上），以及右键那一刻的选中文字与是否可删。
  // selection 有值 → 提供「复制」「引用」（quote 是右键那一刻按选区算好的引用文本）；canDelete（非流式且有内容）→
  // 提供「选择删除」。二者各自独立成项。
  const [ctxMenu, setCtxMenu] = useState<{
    x: number
    y: number
    turn: number | null
    selection: string
    quote: string
    canDelete: boolean
    canClear: boolean
  } | null>(null)
  // 每条消息所属轮下标：与 groupTurns 同源（每遇 user +1），前言为 -1；供常态渲染在根节点标注 data-turn。
  const turnOf = useMemo(() => {
    const arr: number[] = []
    let turn = -1
    for (let i = 0; i < messages.length; i++) {
      if (messages[i].role === 'user') turn++
      arr[i] = turn
    }
    return arr
  }, [messages])
  // 各轮首条消息（用户消息）的下标：分段渲染按整轮取边界。
  const turnStart = useMemo(() => {
    const arr: number[] = []
    messages.forEach((m, i) => {
      if (m.role === 'user') arr.push(i)
    })
    return arr
  }, [messages])
  const lastTurn = turnStart.length - 1
  /** 第 turn 轮的首条消息下标；第 0 轮及更早从 0 起，带上首轮之前的前言（压缩摘要等）。 */
  const startOfTurn = (turn: number): number => (turn <= 0 ? 0 : turnStart[turn])
  /** 第 turn 轮的末条消息下标。 */
  const endOfTurn = (turn: number): number =>
    turn + 1 < turnStart.length ? turnStart[turn + 1] - 1 : messages.length - 1

  // 分段渲染的范围（见 WINDOW_TURNS）：首末两轮的轮下标，to 为 null 即一直到最新（含此后新到的轮）。
  // 换了对话（sid 不符）回到默认的最后几轮；同一对话的消息整份重建（删轮 / 回滚 / 压缩后重载）时沿用原范围，
  // 停在原来那片内容附近，超出现有轮数的部分收拢到末尾。不合规时在渲染中就地改正（React 允许组件在渲染中
  // 更新自身状态），不先按旧范围画一遍——换对话时那一遍就是整条历史。
  const [win, setWin] = useState<{ sid: string; from: number; to: number | null } | null>(null)
  let range = messages.length > 0 && win && win.sid === currentSessionId ? win : null
  if (messages.length > 0) {
    const fromTurn = range ? Math.min(range.from, lastTurn) : lastTurn - WINDOW_TURNS + 1
    const toTurn = range && range.to !== null && range.to < lastTurn ? Math.max(range.to, fromTurn) : null
    if (!range || range.from !== fromTurn || range.to !== toTurn) {
      range = { sid: currentSessionId, from: fromTurn, to: toTurn }
      setWin(range)
    }
  }
  const from = range ? startOfTurn(range.from) : 0
  const to = range && range.to !== null ? endOfTurn(range.to) : messages.length - 1
  /** 已渲染到最新一条：不在时（跳转到较早的轮后）不跟随新内容、不显示底部状态行，「回到最新」常显。 */
  const isTail = to === messages.length - 1
  // 跳转目标轮还没渲染：先换范围，渲染后再落位。
  const pendingJumpRef = useRef<number | null>(null)
  // 从中间一段回到最新：换回最后几轮后直接落到底。
  const pendingBottomRef = useRef(false)

  /**
   * 补段前记下视野锚点。**统一走 `captureVisual`**（消息根 + 根内偏移，#221）：
   * 旧公式按「锚点元素 id + 相对视口偏移 + scrollTop」各记一套，与视觉锚点两套并存、`scrollTop` 算两遍，
   * 是补段后视野被多推一段的来源。现在只有一套。
   */
  const captureAnchor = (el: HTMLDivElement): void => captureVisual(el, false)

  /**
   * 补段渲染后摆回原位。**统一走 `reconcileScroll`**（#221）：旧的 `now + delta + drift` 公式
   * 与视觉锚点各算一遍 `scrollTop`，已删除；沿用 `a.scrollTop = el.scrollTop` 的幂等基线。
   */
  const restoreAnchor = (el: HTMLDivElement): void => reconcileScroll(el, true)

  const loadEarlier = (): void => {
    // 闸门：一次只补一段，补完（useLayoutEffect 落位）之前不再触发。
    // 惯性滚动一次手势能刷出几十个 scroll 事件，没有闸门时 setWin 会被连调，锚点被后一次覆盖、前面的补偿全丢。
    if (!range || from <= 0 || loadingRef.current) return
    const el = scrollRef.current
    if (el) {
      captureAnchor(el)
      loadingRef.current = true
    }
    setWin({ ...range, from: range.from - WINDOW_TURNS })
  }
  const loadLater = (): void => {
    if (!range || range.to === null) return
    const next = range.to + WINDOW_TURNS
    setWin({ ...range, to: next >= lastTurn ? null : next })
  }
  /** 回到最后几轮（下一次渲染落到底）。 */
  const resetToTail = (): void => {
    pendingBottomRef.current = true
    setWin(null)
  }
  // 右侧轮次索引的数据源：只取用户消息，turn 与上面的 turnOf 同源（每遇 user +1，0 基）。
  // 正文为空（纯附件）时回落到附件名，再空则用占位文案，保证每轮都有可点的锚点。
  const tocItems = useMemo<TocItem[]>(() => {
    const out: TocItem[] = []
    let turn = -1
    for (const m of messages) {
      if (m.role !== 'user') continue
      turn++
      // 成员交差的轮（不显示起点）不进索引：索引的是用户说的话。
      if (m.quiet) continue
      // 带引用（右键「引用」带进来的）时取正文，不带「>」；只有引用就用引用。
      const raw = m.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('')
      const segs = splitQuotes(raw)
      let full = (segs ? (segs.find((s) => !s.quote) ?? segs[0]).text : raw).replace(/\s+/g, ' ').trim()
      if (!full && m.attachments?.length) full = m.attachments.map((a) => a.name).join(' ')
      if (!full) full = t('cf.toc.untitled')
      out.push({
        turn,
        text: full.length > TOC_TEXT_MAX ? full.slice(0, TOC_TEXT_MAX) + '…' : full
      })
    }
    return out
  }, [messages, t])

  // 检查点回滚面板：null=关闭；turn=null 从列表开始，否则直达该轮详情（右键「回到此处」）。
  // 三个入口（/rewind、双击 Esc、右键）共用 canRewind：流式中或有待处理卡片时一律不开。
  const [rewind, setRewind] = useState<{ turn: number | null } | null>(null)
  const canRewind = !streaming && !attention
  const openRewind = (turn: number | null = null): boolean => {
    if (!canRewind) return false
    setRewind({ turn })
    return true
  }
  // 某轮提问原文（不含附件）：面板在回滚前调用，回滚后该轮消息就不在了。
  const promptOf = (turn: number): string => {
    let k = -1
    for (const m of messages) {
      if (m.role !== 'user') continue
      if (++k === turn) return m.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('')
    }
    return ''
  }

  // 当前所在轮（高亮）。-1 表示无（无消息时）。滚动中经 rAF 去抖重算，避免每个滚动事件都量 DOM。
  // 只按索引里有的轮起点算（见 TOC_ANCHOR）：成员交差那种不显示的起点算进来的话，滚到成员回复 / 汇总时
  // 当前轮落在索引里没有的轮上，索引一项都不亮。
  const [activeTurn, setActiveTurn] = useState(-1)
  const tocRafRef = useRef(0)
  // 刚从索引跳过去的轮：末尾几轮很短时跳过去就到了底，底部规则会把高亮抢给最后一轮（「点了 A 却亮 B」）；
  // 它还在视野里就仍亮它。离开底部即作废。
  const jumpedRef = useRef<number | null>(null)
  const recomputeActive = useCallback((): void => {
    const el = scrollRef.current
    if (!el) return
    const nodes = el.querySelectorAll<HTMLElement>(TOC_ANCHOR)
    if (nodes.length === 0) {
      setActiveTurn((p) => (p === -1 ? p : -1))
      return
    }
    let hit = -1
    /*
     * 「当前是哪一轮」只由**贴底态**判定，不再借 `BOTTOM_THRESHOLD`（200px）这条旁路。
     *
     * 200px 是「回到最新」按钮显隐的阈值，属于提示口径，可以宽松；把它当成「在第几轮」的
     * 身份判据就是错的——距底 200px 完全可能还在倒数第三轮，此时高亮直接跳到最后一轮，
     * 缩略条上的高亮位置就偏在下面（用户报的「位置偏上」是同一处判据在另一侧的偏差）。
     *   · 贴底：就是最新轮（末轮下方常没有足够内容把它顶过判定线，必须特判）；
     *   · 不贴底：走几何判定线，看到哪一轮亮哪一轮。
     */
    if (stickRef.current) {
      // 刚跳过去的轮仍在视野里时例外：末尾几轮很短，跳过去就到了底，贴底规则会「点了 A 却亮 B」。
      const j = jumpedRef.current
      const jumped = j === null ? undefined : [...nodes].find((n) => Number(n.dataset.turn) === j)
      hit =
        jumped && jumped.getBoundingClientRect().top >= el.getBoundingClientRect().top - 1
          ? (j as number)
          : Number(nodes[nodes.length - 1].dataset.turn)
    } else {
      jumpedRef.current = null
      const line = el.getBoundingClientRect().top + tocActiveOffset(el)
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].getBoundingClientRect().top > line) break
        hit = Number(nodes[i].dataset.turn)
      }
      // 全部都在判定线之下（滚到最顶）：取第一条，保证总有高亮。
      if (hit < 0) hit = Number(nodes[0].dataset.turn)
    }
    if (!Number.isInteger(hit)) hit = -1
    setActiveTurn((p) => (p === hit ? p : hit))
  }, [])
  const scheduleActive = useCallback((): void => {
    if (tocRafRef.current) return
    tocRafRef.current = requestAnimationFrame(() => {
      tocRafRef.current = 0
      recomputeActive()
    })
  }, [recomputeActive])
  useEffect(
    () => () => {
      // 清零不可省：tocRafRef 兼作「已排队」闸门，只 cancel 不复位会让闸门永久关闭，
      // 之后所有 scheduleActive() 都直接 return（StrictMode 挂载即 setup→cleanup→setup，必踩）。
      if (tocRafRef.current) {
        cancelAnimationFrame(tocRafRef.current)
        tocRafRef.current = 0
      }
    },
    []
  )


  // 滚到某一轮的起点（须已渲染）：复用右键删除已标注的 data-turn 作锚点（成员对话里派来的任务也是轮起点）。
  const scrollToTurn = (turn: number): void => {
    const el = scrollRef.current
    if (!el) return
    const target = el.querySelector<HTMLElement>(
      `.cf-msg.is-user[data-turn="${turn}"], .cf-msg.is-task[data-turn="${turn}"]`
    )
    if (!target) return
    const top = Math.max(
      0,
      target.getBoundingClientRect().top -
        el.getBoundingClientRect().top +
        el.scrollTop -
        TOC_JUMP_PAD
    )
    // 贴底态按目标位置同步算，不能等 onScroll 回填：目标与当前位置相同时一次 scroll 都不会触发，
    // 贴底态会卡在错值（§4.8 流式跟随据此决策）。这里用**严格**的 `AT_BOTTOM_EPS`：落点是程序算的、
    // 精确到底，不像人手滚那样停在 3~8px 外（那个尺度归 onScroll 的 `resumeNearBottom` 管）。
    const atBot = isTail && el.scrollHeight - top - el.clientHeight <= AT_BOTTOM_EPS
    setStick(atBot)
    setAtBottom(atBot)
    jumpedRef.current = turn
    // 直接落位，不用 behavior:"smooth"：长对话里一路滚过去既慢又晃眼。
    writeScrollTop(el, top)
    // 落位改了位置，锚点基线跟着重记（脱离跟随时也要，否则下一次内容变化会按旧位置补）。
    captureVisual(el, stickRef.current)
    setActiveTurn(turn)
  }
  // 跳到某一轮：已渲染就直接滚过去；还没渲染则改为从该轮起渲染一段（不把中间的轮全渲染出来），渲染后再落位，
  // 它上方的内容随即按滚到顶部补上。
  const jumpToTurn = (turn: number): void => {
    const i = turnStart[turn]
    if (i === undefined) return
    if (i >= from && i <= to) {
      scrollToTurn(turn)
      return
    }
    const end = turn + WINDOW_TURNS - 1
    pendingJumpRef.current = turn
    setWin({ sid: currentSessionId, from: turn, to: end >= lastTurn ? null : end })
  }
  // 换了渲染范围之后、绘制之前落位：补上更早一段时按**元素锚点**摆回原位，跳转则滚到目标轮，回到最新则落到底。
  // 用 layout effect 而不是 effect：新内容已在 DOM 里，必须在绘制前落位，否则会闪一帧错位置。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    // 补段落位：把补段前视野顶部那条消息摆回同一位置（锚点在 loadEarlier 里记下）。
    restoreAnchor(el)
    // 闸门放开：这一段渲染 + 落位已完成，下次滚动可以再补。
    loadingRef.current = false
    if (pendingJumpRef.current !== null) {
      const turn = pendingJumpRef.current
      pendingJumpRef.current = null
      scrollToTurn(turn)
    }
    if (pendingBottomRef.current) {
      pendingBottomRef.current = false
      writeScrollTop(el, el.scrollHeight)
    }
    // 上面几处都改过滚动位置：锚点基线一律重记，否则脱离跟随时下一次内容变化会拿旧位置去补（见 captureVisual）。
    captureVisual(el, stickRef.current)
    // 换范围后已渲染的轮变了（补段插在上方、跳转换了整段），当前轮得重算一次。
    // 不加这一步时，补段落位后高亮要靠随后的 scroll 事件才更新，而落位若恰好没产生位移就没有事件。
    scheduleActive()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [win])

  const exitSelect = (): void => {
    setSelecting(false)
    setSelected(new Set())
  }
  const toggleTurn = (turn: number): void => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(turn)) next.delete(turn)
      else next.add(turn)
      return next
    })
  }
  const doDeleteSelected = (): void => {
    const indices = [...selected]
    if (indices.length === 0) return
    void (async () => {
      const done = await onDeleteTurns(indices)
      if (done) exitSelect()
    })()
  }
  // 聊天区右键：按当下情形组装菜单。
  // - 选中文字 → 提供「复制」（不论是否流式，复制只读无副作用）；
  // - 非流式且有内容 → 提供「选择删除」（流式/改写中删除会撞上正在变的 messages，故此时不给）。
  // 选择态下让位给选择态自身交互；既无选中又不可删则不接管右键（放行系统默认菜单）。
  const onMsgsContextMenu = (e: React.MouseEvent): void => {
    // 只认真正点在对话区里的右键：挂到 body 的浮层（卡片里下拉框的选项列表等）在 React 树里仍是对话区的子孙，
    // 右键会冒泡上来误弹对话菜单。
    if (!e.currentTarget.contains(e.target as Node)) return
    if (selecting) return
    const sel = window.getSelection()
    const selection = (sel?.toString() ?? '').trim()
    const canDelete = !streaming && messages.length > 0
    // 「开启新对话」只在可用时列出：非流式，且上次清空后已产生新消息（空对话 / 刚清空还没发消息时不可用）。
    const canClear = !streaming && canStartNewContext(messages)
    if (!selection && !canDelete && !canClear) return
    e.preventDefault()
    const hit = (e.target as HTMLElement).closest('[data-turn]') as HTMLElement | null
    const n = hit ? Number(hit.dataset.turn) : NaN
    const turn = Number.isInteger(n) && n >= 0 ? n : null
    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      turn,
      selection,
      quote: selection ? quoteOf(sel) : '',
      canDelete,
      canClear
    })
  }
  // 复制选中文字到系统剪贴板：优先走原生 clipboard 桥（sandbox 下最稳），失败回退 navigator.clipboard。
  const copySelection = (text: string): void => {
    if (!text) return
    void window.deva?.clipboard?.writeText(text).catch(() => {
      void navigator.clipboard?.writeText(text).catch(() => {})
    })
  }
  // 会话内消息被删空（选中全部轮）后自动退出选择态，避免停留在空白选择界面。
  useEffect(() => {
    if (selecting && messages.length === 0) exitSelect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, selecting])

  // 新内容到达：仅当仍贴底才自动滚到底；用户上滚查看历史时保持不动。
  // 用 layout effect：新 chunk 已在 DOM 里，必须在**绘制前**落底，否则会闪一帧「最新几行还压在折痕下面」。
  // 脱离跟随时反过来：把读者正在看的那一行钉在原位（内容在它上方变高变矮都不该带走视野，见 restoreVisual）。
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (stickRef.current) {
      writeScrollTop(el, el.scrollHeight)
      return
    }
    reconcileScroll(el)
    captureVisual(el, false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, streaming])

  // 轮次索引高亮另算：它是纯视觉的，晚一帧没关系，也不必占绘制的同步时间。
  useEffect(() => {
    scheduleActive()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages])

  // 切换会话（Conversation 不按会话重挂载）：复位贴底并直接滚到底；同时退出选择态（选择只属当前对话）。
  useEffect(() => {
    setStick(true)
    setAtBottom(true)
    setSelecting(false)
    setSelected(new Set())
    setCtxMenu(null)
    setRewind(null)
    setActiveTurn(-1)
    loadingRef.current = false
    pendingJumpRef.current = null
    pendingBottomRef.current = false
    const el = scrollRef.current
    if (el) {
      writeScrollTop(el, el.scrollHeight)
      captureVisual(el, true)
    }
  }, [currentSessionId])

  // 换了渲染范围后（刚打开 / 刚补过一段 / 刚跳转 / 删轮后）离边缘仍不远（内容填不满一屏等）：
  // 接着补，直到够滚动或到头。排在上面两个滚到底的副作用之后，量的是落位后的位置。
  //
  // **只由 `win` 触发，不看 `messages`**：补段是「滚动位置」驱动的事，跟来了几条新消息无关。
  // 之前把 `messages` 写进依赖，等于流式输出的每个 chunk 都跑一遍「贴边就补一段」——用户正是在
  // 往上翻历史时被这个副作用（连同上一条的锚点补偿）拽走的。消息变多时若真的还贴着顶边，
  // 下面 onScroll 会照常补，不靠这里。
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (from > 0 && el.scrollTop < LOAD_MORE_PX) loadEarlier()
    else if (!isTail && el.scrollHeight - el.scrollTop - el.clientHeight < LOAD_MORE_PX) loadLater()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [win])

  /**
   * 脱离跟随（由**输入方向**驱动，不看位置）。
   *
   * 为什么是方向不是距离：LibreChat 的源码注释把这件事讲透了——「Heading up lets go at once and stays
   * let go, however close to the end the reader still is; anything position-based drags them back before
   * they have cleared the band, which reads as the thread refusing to be scrolled.」
   *
   * 位置判断只在「真的到不了顶部」时才有意义（比如内容刚好撑满一屏、上滚不产生位移），
   * 那种情况由 onScroll 的兜底分支处理。这里只管「用户明确表达了要往上看」。
   */
  const detach = useCallback((): void => {
    if (!stickRef.current) return
    setStick(false)
    setAtBottom(false)
  }, [setStick])

  /**
   * 监听输入事件来判脱离跟随。
   *
   * 三类输入都要覆盖（LobeChat / assistant-ui / LibreChat 都是这么做的）：
   *  - `wheel`      ：鼠标滚轮，deltaY < 0 即向上滚；
   *  - `touchmove`  ：触屏拖动，手指往下移（clientY 增大）= 内容往上走；
   *  - `keydown`    ：键盘翻页/上移（ArrowUp / PageUp / Home / Shift+Space）。
   * 另外 `scroll` 的方向判断作兜底（拖滚动条不走上面任何事件）。
   *
   * 输入框里的按键不算：用户可能在编辑一条很长的消息，按 ArrowUp 是在移动光标，不是想滚对话。
   */
  useEffect(() => {
    /*
     * 只认滚在对话区（`.cf-msgs`）里的。
     *
     * 原来挂在 `window` 上、不分区域：侧栏、成员面板、设置页上滚一格也 detach——读者只是在别处翻动，
     * 就被判成「不想跟了」，而脱离跟随会让内容变矮时不再落底（#200 那块空白更不容易收回）。
     * 判据取「事件目标在滚动容器内」，不用坐标算区域：滚动条、内嵌浮层都自然算在内或排除。
     */
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY >= 0) return
      const el = scrollRef.current
      // `e.target` 未必是节点：合成事件（判据脚本、扩展）常常派在 window 上，`contains` 会抛 TypeError。
      if (!el || !(e.target instanceof Node) || !el.contains(e.target)) return
      detach()
    }
    let touchY: number | null = null
    const onTouchStart = (e: TouchEvent): void => {
      touchY = e.touches[0]?.clientY ?? null
    }
    const onTouchMove = (e: TouchEvent): void => {
      const y = e.touches[0]?.clientY
      if (y === undefined || touchY === null) return
      // 手指往下拖 = 看更早的内容
      if (y > touchY + 2) detach()
      touchY = y
    }
    const onKey = (e: KeyboardEvent): void => {
      // 正在输入的地方（输入框、可编辑区）不判：那是编辑文字，不是滚对话。
      const t = e.target as HTMLElement | null
      if (t?.closest?.('textarea, input, [contenteditable="true"]')) return
      if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home' || (e.key === ' ' && e.shiftKey)) detach()
    }
    window.addEventListener('wheel', onWheel, { passive: true })
    window.addEventListener('touchstart', onTouchStart, { passive: true })
    window.addEventListener('touchmove', onTouchMove, { passive: true })
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('wheel', onWheel)
      window.removeEventListener('touchstart', onTouchStart)
      window.removeEventListener('touchmove', onTouchMove)
      window.removeEventListener('keydown', onKey)
    }
  }, [detach])

  // 监听滚动：更新「按钮显不显示」、在真的回到最底时恢复跟随、离边缘不远时补一段。
  const onScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight
    const prevTop = lastTopOf(el)
    const top = el.scrollTop
    // 基线跟上当前位置（这条既是「程序滚动的收尾」，也是兜底方向判断的比较基准）。
    lastTopOf(el, top)
    /*
     * 内容是否**变矮**了：这一条决定「scrollTop 变小」还算不算「用户往上滚」。
     *
     * 内容变矮时（收起思考 / 工作过程块、流式结束时定稿替换、窗口变高），浏览器会把 `scrollTop`
     * 夹到新的 maxScroll，凭空产生一次「变小」的 scroll 事件 —— 用户手都没动。把它算作上滚，
     * 就会出现「明明没滚动，跟随却断了，之后只能点箭头回来」（Deva-25 实测见 lastHeightMap 注释）。
     * 高度没变小才认方向：那是真位移。
     */
    const shrunk = el.scrollHeight < lastHeightOf(el) - 0.5
    lastHeightOf(el, el.scrollHeight)
    /*
     * 内容变矮会同时把 `scrollTop` 夹小，这一拍的 scroll 事件既不是「用户往上滚」也不是「用户回到底部」。
     * 脱离跟随时先按位移把视野补回去（见 restoreVisual），并且这一拍不许恢复跟随——恢复了就直接落到底，
     * 读者正在读的那一段再也回不来。真该恢复贴底的情形（内容矮到不足一屏）由尺寸观察那条兜
     * （见下面 RO 的 `atBottomOf` 分支）。
     */
    if (shrunk && !stickRef.current) reconcileScroll(el)
    const movingUp = top < prevTop - 0.01 && !shrunk
    const atBot = isTail && !movingUp && resumeNearBottom(el)
    /*
     * 恢复跟随 = **位置贴底 且 本帧不是向上**，两个条件都要。
     *
     * 只看位置不行：浏览器把滚轮/触摸板的位移做成分帧平滑动画，头两帧只有 0.5~2px（真机实测
     * 一格 100px 首帧 1.71px、一格 33px 首帧 0.57px）。用户其实已经往上看了，而那一帧的距底差
     * 落在容差里 → 跟随被当场撤回、下一个 chunk 又把视口拽回底部，逐档重复就是「输出时页面跳」。
     * 加上方向条件后，任何一次上滚位移都不再重新武装跟随。
     *
     * 方向取自前后 `scrollTop` 之差：拖滚动条不走 wheel / touch / key，但一定产生 `scroll` 事件，
     * 方向照样算得出来——所以拖到最底仍能恢复跟随（`.deva/qa/check-conv-stream-follow.cjs` 的 B12）。
     * 方向容差用 0.01 而不是 1：0.57px 这种首帧必须算「向上」，1px 的宽限会把它漏掉。
     */
    // 内容变矮那一拍即使落到「够近」也不恢复跟随：读者还在上面读，一回底就再也回不去（见上面的 restoreVisual）。
    if (atBot && !shrunk) setStick(true)
    // 脱离的兜底：拖滚动条不走 wheel / touch / key，只能看方向。
    // 只在「本次 scroll 是往上走的」时判，且不覆盖刚被输入事件 / 贴底恢复设过的状态。
    else if (movingUp && stickRef.current) setStick(false)
    // 按钮显隐用宽松阈值：它只是给用户一个退路，不该等到快贴底才出现。
    const showJump = !(isTail && dist <= BOTTOM_THRESHOLD)
    setAtBottom(!showJump)
    scheduleActive()
    /*
     * 锚点基线的重记时机：**只在不收缩的那一拍**。
     *
     * 收缩时不能重记：浏览器在布局那一刻就把 `scrollTop` 夹到新的上限，随后的 scroll 事件里读到的已是
     * 「夹过之后」的状态，拿它当基线就把夹位量吞掉了——`restoreVisual` 于是多减一次，真机实测
     * 200px 的收缩被减成 290px、一路夹到顶。
     * 保留变化前的基线才对：`delta` 里既有「上方收缩了多少」也含「被夹回多少」，
     * `现在的 scrollTop + delta` 正好落回原位（`restoreVisual` 里已写清这个抵消关系）。
     *
     * 非收缩拍必须重记：那是「用户自己滚了」，基线不跟上，下一次内容变化会按旧位置多补一段。
     */
    if (!shrunk) captureVisual(el, stickRef.current)
    if (from > 0 && el.scrollTop < LOAD_MORE_PX) loadEarlier()
    else if (!isTail && dist < LOAD_MORE_PX) loadLater()
  }

  // 内容变矮或可视区变高后已到底（如上滚后收起展开的工作过程 / 思考，页面缩短、下方再无内容）：滚动位置常常
  // 没变，不触发 onScroll，贴底态停在「未贴底」，「回到最新」一直挂着。故在尺寸变化时补判一次。只补回到底部
  // 这一向：内容变高时不动贴底态，否则流式新内容撑高的那一刻（滚到底的副作用还没跑）会被误判为离底、断掉跟随。
  useEffect(() => {
    const el = scrollRef.current
    const inner = el?.querySelector<HTMLElement>('.cf-msgs__inner')
    if (!el || !inner || !isTail) return
    /** 上一次观察到内容高度。用来判断这次尺寸变化是「变矮」还是「变高」。 */
    let prevH: number | null = el.scrollHeight
    const ro = new ResizeObserver(() => {
      /*
       * 先重算高亮，再处理贴底：下面三条分支都会提前 `return`，写在末尾的话
       * 「贴底 / 内容变矮」这两条最常见的路径反而漏掉重算。
       * 为什么 RO 也要算：高亮位置由**高度**决定（判定线 = 视口顶 + 自适应偏移），
       * 窗口拉窄拉宽、异步 markdown 排版、折叠块改高度都会让同一轮的位置整体移位，
       * 而这些变化不产生 `scroll` 事件——只靠 onScroll 的话高亮会停在旧轮上。
       * 这里不需要 MutationObserver：那是「盒子不变、内容变」的场景（#21 自绘滑块），
       * 轮到判定线的距离完全由高度决定，ResizeObserver 收得到。
       */
      scheduleActive()
      // 贴底时可视区变矮（如输入框上方多出一排胶囊：浏览器 / 待办 / 后台任务，消息区底部随之加出留白，内容区变矮）：立刻贴回底部。否则最新的步骤、思考
      // 被挤到可视区下面，要等下一次内容更新才滚回来——Deva 正在执行耗时的步骤时，那一行会一直被挡着
      if (stickRef.current) {
        if (!atBottomOf(el)) writeScrollTop(el, el.scrollHeight)
        return
      }
      /*
       * 脱离跟随：内容高度一变（收起工作过程、卡片收敛成一行、流式正文变长）就先把读者正在看的那一行
       * 钉住，再重记锚点。这条接手了末条消息原来「把峰值高度写成 min-height 撑住」的活（#200）：
       * 不留白，按内容位移补 `scrollTop` 把画面摆回原处。
       */
      reconcileScroll(el)
      captureVisual(el, false)
      /*
       * 只有「内容真的变矮」（折叠块收起、步骤折叠）才在这里恢复跟随。
       *
       * 不能只看「现在距底 ≤ 阈值」：用户按 PageUp / 滚轮往上时，如果本来就贴在底部，
       * 那一次按键**没有任何位移**（已经在最底了），dist 仍是 0——只看位置就会当场把
       * 刚脱开的跟随状态改回去，用户按了 PageUp 却什么也没发生（实测 S7）。
       * 「位置碰巧在底部」与「用户想回到底部」是两件事。
       */
      if (prevH !== null && el.scrollHeight >= prevH) return
      prevH = el.scrollHeight
      if (!atBottomOf(el)) return
      setStick(true)
      setAtBottom(true)
    })
    ro.observe(el)
    ro.observe(inner)
    return () => ro.disconnect()
    // scheduleActive 是稳定引用（`recomputeActive` 的依赖为空），列进依赖不会导致重挂 RO。
  }, [isTail, scheduleActive])

  // 回到最新：平滑滚到底并恢复自动跟随。正看着跳转过去的一段时，换回最后几轮直接落到底，不滚过中间。
  const jumpToLatest = (): void => {
    const el = scrollRef.current
    if (!el) return
    setStick(true)
    setAtBottom(true)
    if (!isTail) {
      resetToTail()
      return
    }
    // 这里是唯一保留 `behavior: 'smooth'` 的地方：点按钮是明确的「带我去底部」，动画让用户看得见去向。
    // （`.cf-msgs` 上已显式 `scroll-behavior: auto`，不会污染别处对 scrollTop 的直接赋值。）
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    // 平滑滚动期间不会被 writeScrollTop 记基线，落定后补记一次，免得下一次用户滚动被算成「从旧位置出发」。
    const done = (): void => {
      lastTopOf(el, el.scrollTop)
      el.removeEventListener('scrollend', done)
    }
    el.addEventListener('scrollend', done, { once: true })
  }

  // 发送后必看到自己的消息与回复：无论此刻是否上滚，都恢复贴底跟随。
  const handleSend = (text: string, attachments?: SendAttachment[]): Promise<boolean> => {
    setStick(true)
    setAtBottom(true)
    if (!isTail) resetToTail()
    return onSend(text, attachments)
  }
  // 传给 memo 的输入框：引用恒定，调用时仍是最新的实现。
  const stableSend = useStableCallback(handleSend)
  const stableJump = useStableCallback(jumpToLatest)
  const stableRewind = useStableCallback((): boolean => openRewind())

  // 底部工作状态行。本轮已有「工作过程」折叠条时，常规的「正在做什么 + 计时」已在折叠条里，只剩等待作答 /
  // 重连 / 压缩这些特殊状态；它们放进这条消息的末尾，紧跟步骤与卡片——放在消息列表下面的话，会和上面的
  // 步骤隔开一段（列表底部还有输入区上方的留白）。还没有折叠条时照常放在列表下方。
  // 回复还什么都没出（请求中）时也放进这条消息，就在角色名下面、正文将出现的位置，显示为三个跳动的点；
  // 正文或思考一到即被替换。
  const lastMsg = messages[messages.length - 1]
  const folded = streaming && lastMsg?.role === 'assistant' && hasProcess(lastMsg.blocks)
  const blank =
    streaming &&
    lastMsg?.role === 'assistant' &&
    lastMsg.blocks.every((b) => b.kind === 'step' || (b.kind === 'text' && !b.text.trim()))
  const statusInMsg = folded || blank
  const statusLine = streaming ? (
    <StatusIndicator
      activity={deriveActivity(messages)}
      status={streamStatus}
      folded={folded}
      pending={blank}
      onStop={onStop}
    />
  ) : null

  // 单条消息渲染（选择态与常态复用；选择态下 active 恒 false，因选择只在非流式时可用）。
  // turn：常态渲染传入，标注到根 data-turn 供右键定位；选择态用卡片自身处理点击，无需传。
  // 主对话里等你处理的「为成员选择文件夹」卡在对话末尾的胶囊下处理（见 MemberAsks），消息流里先不画；处理完照常是一步。
  const hidePendingPick = (m: ChatMessage): ChatMessage =>
    !memberView && m.role === 'assistant' && m.blocks.some((b) => b.kind === 'mount' && b.member && !b.decided)
      ? { ...m, blocks: m.blocks.filter((b) => !(b.kind === 'mount' && b.member && !b.decided)) }
      : m
  /**
   * 成员交差的回复（记录里是「前端已完成：任务」+ 结论原文）：前一条是不显示的成员通知、本条正文以通知的标题开头。
   * 画成该成员说的话（它的头像和名字，不显示标题行，见 renderMsg）；成员按标题开头的名字认（名单里最长的那个前缀，
   * 含已移除的）。要唤醒主角色处理的那种通知后面是主角色自己写的回复，开头对不上标题，照常显示。
   */
  const reportOf = (i: number): MemberReportHead | undefined => {
    const m = messages[i]
    const prev = messages[i - 1]
    if (memberView || m?.role !== 'assistant' || !prev?.quiet) return undefined
    const headline = prev.blocks.map((b) => (b.kind === 'text' ? b.text : '')).join('').trim()
    const first = m.blocks[0]
    if (!headline || first?.kind !== 'text' || !first.text.startsWith(headline)) return undefined
    // 绑定的定时任务只是告知的那条：以任务的身份画（闹钟头像 + 任务名）。
    if (prev.handoff && !prev.handoff.needsAction) return { headline, task: prev.handoff.title }
    const lower = headline.toLowerCase()
    const who = [...members, ...formerMembers]
      .filter((x) => lower.startsWith(x.meta.name.toLowerCase()))
      .sort((a, b) => b.meta.name.length - a.meta.name.length)[0]
    return { headline, persona: who?.persona }
  }
  /** 「最后一条清空标记」的下标：只有它显示操作（清空过多次时，旧的边界已失效）。 */
  const lastClearIdx = ((): number => {
    for (let k = messages.length - 1; k >= 0; k--) {
      const b = messages[k].blocks
      if (messages[k].role === 'assistant' && b.length === 1 && b[0]?.kind === 'cleared') return k
    }
    return -1
  })()

  const renderMsg = (m: ChatMessage, i: number, turn?: number): React.JSX.Element => {
    /*
     * W4 成员回传卡：主进程把交差的结构化块编码进轮起点消息，显示成一张卡（纯汇报 / 要拍板两种形态）。
     * 它自己就是「这一轮的起点」，故吃掉前面那条 quiet 通知（不画那行系统通知）。
     * 头像与名字挂主角色的（这条消息是主角色转述成员的交差），卡片本身只写标题与状态，
     * 与原型 .loop/artifacts/W4/page-handoff.html 屏 A/B 一致。
     * 成员会话里（memberView）不画卡：那是回放，主对话才是它的位置。
     */
    if (m.report && !memberView)
      return (
        /*
         * 结构在 MemberReportMessage 里（features/chat/MemberReportCard.tsx）：头像列 + 名字 + 卡。
         * 头像节点由这里给——Avatar 在外壳层，features/ 不能反向 import redesign/。
         */
        <MemberReportMessage
          key={m.id}
          report={m.report}
          owner={owner}
          avatar={owner ? <Avatar persona={owner} size={32} /> : null}
          onDecide={onResolveReport}
          // 跳去该成员的工作区会话：名单里按名字找（含已移除的，它们的历史还留着）。
          onOpenMember={(name) => {
            const who = [...members, ...formerMembers].find((x) => x.meta.name === name)
            if (who) onOpenMember(who.meta.sessionId)
          }}
          turn={turn}
        />
      )
    const report = reportOf(i)
    // 成员交差：以该成员的身份画（头像 + 名字 + 结论原文）；认不出是哪位成员时退回带标题行的写法。
    // 定时任务告知的：以任务的身份画（任务所用角色的头像 + 定时任务角标 + 任务名）。
    const speaker = report?.persona
    /*
     * #154 群聊三类发言：
     *  · 用户 —— 右侧气泡（不变）；
     *  · 团队 —— 交差回复（reportOf 认出了是哪位团队）→ 它的头像 + 名字 +「团队」小标；
     *  · 群管理 —— 群会话的主智能体自己：`summary` = 交差之后收口的那条（前一条是不显示的成员通知，
     *    本条不以标题开头，故不是 report），`manager` = 其余直接发言（分派 / 回答）。两者的发言身份
     *    名都写「群管理」，头像仍是它那个角色（角色选谁就长谁的脸）。
     *  · 绑定的任务告知（`report.task`）：前一条也是 quiet 通知，但它以任务身份发言（见 taskSpeaker），
     *    既不是群管理汇总也不是团队，故不归入这三类、不挂 groupRole。
     */
    const groupRole: 'team' | 'summary' | 'manager' | undefined = isGroup
      ? report?.task
        ? undefined
        : report?.persona
          ? 'team'
          : m.role === 'assistant' && !!messages[i - 1]?.quiet
            ? 'summary'
            : m.role === 'assistant'
              ? 'manager'
              : undefined
      : undefined
    return (
      <ConvMessage
        key={m.id}
        msg={report ? withoutHeadline(m, report.headline) : hidePendingPick(m)}
        report={report && !speaker && !report.task ? report : undefined}
        groupRole={groupRole}
        owner={speaker ?? owner}
        taskSpeaker={report?.task}
        taskPersona={report?.task ? taskPersonaOf(report.task) : undefined}
        taskOwner={memberView?.owner}
        active={!selecting && streaming && i === messages.length - 1}
        elapsedSec={i === messages.length - 1 ? streamStatus.elapsedSec : 0}
        footer={statusInMsg && !selecting && i === messages.length - 1 ? statusLine : undefined}
        dataTurn={turn}
        sessionId={currentSessionId}
        onAsk={onAsk}
        onPlan={onPlan}
        onMountReq={onMountReq}
        onDispatchReq={onDispatchReq}
        onOpenProposal={onOpenProposal}
        onOpenAutotask={onOpenAutotask}
        /* 【prototype】需求卡 E 的「查看卡片」：复用已有的「跳到看板并打开这张卡」通道
           （与认领胶囊同一个回调），不新增 prop —— 语义完全一致。 */
        onOpenReqCard={onOpenBoardCard}
        isLastClear={i === lastClearIdx}
        onUndoClear={onUndoClear}
        onBranchFromClear={onBranchFromClear}
        onArchiveClear={onArchiveClear}
        onDeleteClear={onDeleteClear}
        clearDisabled={streaming}
      />
    )
  }

  // 成员正等你处理的卡（只在主对话里显示；成员对话里卡片就在它自己的对话流中）。
  // 主对话里另有主角色建成员时「为成员选择文件夹」的卡（create_member 的 pick_folder）：同样放在对话末尾，不进消息流。
  const waits: MemberWait[] = memberView
    ? []
    : [
        ...(pendingCards[currentSessionId] ?? [])
          .filter((c) => c.kind === 'mount' && c.member)
          .map((card) => ({ sid: currentSessionId, name: (card.kind === 'mount' && card.member) || '', card, isNew: true })),
        ...members.flatMap((m): MemberWait[] => {
          const handoff = browserState?.handoff[m.meta.sessionId]
          return [
            ...(pendingCards[m.meta.sessionId] ?? []).map((card) => ({
              sid: m.meta.sessionId,
              name: m.meta.name,
              persona: m.persona,
              card
            })),
            ...(handoff ? [{ sid: m.meta.sessionId, name: m.meta.name, persona: m.persona, handoff }] : [])
          ]
        }),
        /* #144：成员会话里的需求卡（联网调研等）——主进程按主会话 id 投影出来，并以成员名 / 头像展示。 */
        ...pendingMemberReqs.map((r): MemberWait => {
          const m = members.find((x) => x.meta.sessionId === r.sid)
          return { sid: r.sid, name: r.memberName, persona: m?.persona, req: r }
        })
      ]

  const view = (
    <main className="cf-conv" ref={convRef}>
      <div className="cf-conv__head">
        {memberView ? (
          <MemberLogHead view={memberView} streaming={streaming} />
        ) : taskView ? (
          <TaskLogHead
            view={taskView}
            streaming={streaming}
            onRun={() => onRunTask(taskView.task)}
            onToggle={() => onToggleTask(taskView.task)}
            onEdit={() => onEditTask(taskView.task)}
          />
        ) : (
          <>
            {isGroup ? (
              /* #154 群聊：群会话的主智能体就叫「群管理」（不是新实体，就是这条群会话的主智能体），
                 头部写它 + 一枚群图标，不写角色名——角色仍决定它的设定、头像与模型，悬停 title 里给出，
                 点一下照旧展开那个角色的资料卡。 */
              <button
                className="cf-idbtn cf-idbtn--group"
                onClick={() => owner && onOpenProfile(owner.id)}
                title={owner ? fill(t('cf.group.managerTitle'), { name: owner.name }) : t('cf.group.manager')}
              >
                <UsersRound size={15} className="cf-idbtn__groupicon" aria-hidden />
                <div className="cf-idbtn__name">{t('cf.group.manager')}</div>
              </button>
            ) : (
              <button
                className="cf-idbtn"
                onClick={() => owner && onOpenProfile(owner.id)}
                title={t('cf.viewProfile')}
              >
                {/* 顶部只显示角色名称（去掉头像与描述行）；仍可点击打开资料卡。 */}
                <div className="cf-idbtn__name">{owner?.name ?? ''}</div>
              </button>
            )}
            {/* #154 团队会话（被拉进群的已有会话）：身份标写「团队」，与成员会话的「← 主角色」返回条区分开。 */}
            {teamInfo && !isGroup && (
              <span
                className="cf-conv__tag cf-teamtag"
                title={fill(t('cf.group.teamTagTitle'), {
                  name: teamInfo.name,
                  group: teamInfo.groupTitle || t('cf.group.teamGroup')
                })}
              >
                <Layers size={11} />
                {t('cf.group.teamTag')}
              </span>
            )}
            {/* #154 群聊：群头部是团队入口（层叠图标 + 叠放头像 + 计数，点开下拉列出全部团队：头像 + 名字 +
                分支 + 状态，点进单聊）；普通对话仍是原来的成员入口（👥 N 下拉）。 */}
            {isGroup ? (
              <GroupTeamBar
                members={members}
                sessionStates={sessionStates}
                onOpen={onOpenMember}
                onOpenWaiting={onOpenWaiting}
                onRename={onRenameMember}
                onRemove={onRemoveMember}
                onStop={onStopTeam}
                onRetry={onRetryTeam}
              />
            ) : (
              <MemberBar
                members={members}
                sessionStates={sessionStates}
                waiting={(id) =>
                  !!pendingCards[id]?.length ||
                  !!browserState?.handoff[id] ||
                  pendingMemberReqs.some((r) => r.sid === id)
                }
                onOpen={onOpenMember}
                onRemove={onRemoveMember}
              />
            )}
            {/* #154 群聊：「＋ 加入团队」已挪到输入框左下角（占原「＋ 新工作区」那个位置，见 Composer.tsx）。
                头部不再放它 —— 用户原话：「怎么不放回输入框左下角，我不是说代替这个新工作区按钮吗？」 */}
            <TaskBar
              tasks={boundTasks}
              sessionStates={sessionStates}
              onOpen={onOpenTask}
              onRun={onRunTask}
              onToggle={onToggleTask}
              onDelete={onDeleteTask}
            />
            {/* 【prototype】需求徽标：本会话关联的需求有几张、当前在做哪张，每张有没有待处理评论 / 卡住。
                它是会话头部的**唯一**需求入口——顶部那排并排的卡胶囊（`BoardClaimBar`）已取消，
                其状态信息（待处理评论数 / 卡住）并入本下拉的每一行。数据自己读 `boardApi()`
                （与 `BoardClaimBar` 同一份），不另造 mock 数据。 */}
            {/* 只传一个布尔：本会话是不是正在流式输出（含后台回合）——流式期间弹层不做卡住判定。 */}
            <RequirementBar
              sessionId={currentSessionId}
              streaming={sessionStates?.[currentSessionId]?.streaming === true}
              onOpenCard={onOpenBoardCard}
            />
          </>
        )}
        {!memberView && archived && (
          <>
            <span className="cf-conv__tag">
              <Archive size={11} />
              {t('cf.archivedTag')}
            </span>
            <button className="cf-conv__headbtn" onClick={onUnarchive}>
              <ArchiveRestore size={13} />
              {t('cf.unarchive')}
            </button>
          </>
        )}
      </div>

      {/* 删除入口在聊天区右键唤起（见 onMsgsContextMenu）；选择态由右键菜单的「选择删除」开启。 */}
      {/* .cf-convmid 只为给右侧轮次索引面板提供定位上下文（.cf-msgs 自身会滚动，面板不能放里面）。 */}
      <div className="cf-convmid">
        <div
          className="cf-msgs"
          ref={scrollRef}
          onScroll={onScroll}
          onContextMenu={onMsgsContextMenu}
        >
          {/* #247 内容列宽度拖柄：零高 sticky 宿主挂在滚动容器里（不是滚动内容），滚轮落在柄上由 .cf-msgs 原生滚动。
              空会话不启用宽度偏好（空态保持 CSS 默认宽）；选择删除态不画柄（让位给轮次勾选）。 */}
          <MainWidthHandles
            enabled={messages.length > 0}
            show={!selecting && messages.length > 0}
            title={t('cf.board.resizeMain')}
          />
          <div className={`cf-msgs__inner${selecting ? ' is-selecting' : ''}`}>
            <DecisionBatchGate ids={selecting ? NO_DECISION_IDS : floatingIds}>
            {messages.length === 0 ? (
              <>
                <div className="cf-empty">
                  {memberView
                    ? fill(t('cf.member.empty'), { name: memberView.entry.meta.name })
                    : taskView
                      ? fill(t('cf.task.empty'), { name: taskView.task.title })
                      /* #154 群聊骨架：空群（还没有团队）先提示「先加入团队」，别去显示角色名。 */
                      : isGroup && members.length === 0
                        ? t('cf.group.emptyHint')
                        : owner
                          ? owner.desc
                            ? `${owner.name} · ${owner.desc}`
                            : owner.name
                          : ''}
                </div>
                {needModelSetup && <ModelSetupCard />}
              </>
            ) : selecting ? (
              // 选择态：按「轮」分组，每轮一张可勾选卡片；前言（turn<0）原样呈现、不可选。只画已渲染范围内的轮
              // （范围按整轮取，各轮要么整轮在内、要么整轮在外）。
              groupTurns(messages)
                .filter((g) => g.from >= from && g.to - 1 <= to)
                .map((g) => {
                  const items = messages.slice(g.from, g.to)
                  if (g.turn < 0)
                    return (
                      <Fragment key={`pre-${g.from}`}>
                        {items.map((m, k) => renderMsg(m, g.from + k))}
                      </Fragment>
                    )
                  const isSel = selected.has(g.turn)
                  return (
                    <div
                      key={`turn-${g.turn}`}
                      className={`cf-turn is-selectable${isSel ? ' is-selected' : ''}`}
                      role="button"
                      aria-pressed={isSel}
                      onClick={() => toggleTurn(g.turn)}
                    >
                      <span className="cf-turn__check" aria-hidden>
                        {isSel && <Check size={13} />}
                      </span>
                      <div className="cf-turn__body">
                        {items.map((m, k) => renderMsg(m, g.from + k))}
                      </div>
                    </div>
                  )
                })
            ) : (
              <>
                {/* #154 群聊：群里的「团队讨论期发言」（`wake: never`，第三类发言）等主进程的
                    发言来源字段落地后再在这里按来源分画（团队以自己身份直接贴 vs 群管理汇总）。
                    本轮不猜字段，所以这一层现在跟普通会话一样按消息本身渲染。 */}
                {messages.slice(from, to + 1).map((m, k) => renderMsg(m, from + k, turnOf[from + k]))}
                {isTail && !statusInMsg && statusLine}
                {/* 等主角色汇总的成员进度（不进对话记录，全部交差时消失）。 */}
                {isTail && !memberView && (
                  <MemberProgressNotice
                    ownerName={isGroup ? t('cf.group.manager') : (owner?.name ?? 'Deva')}
                    faceOf={memberPersonaOf}
                  />
                )}
                {/* 等主智能体汇总的后台子智能体（同上，不进对话记录，全部结束时消失）。 */}
                {isTail && !memberView && (
                  <SubagentProgressNotice ownerName={isGroup ? t('cf.group.manager') : (owner?.name ?? 'Deva')} />
                )}
                {/* 成员在等你处理（不进对话记录，处理完消失）。按会话重挂载，展开与回执不串到别的对话。 */}
                {isTail && !memberView && (
                  <MemberAsks
                    key={currentSessionId}
                    waits={waits}
                    onAsk={onAsk}
                    onPlan={onPlan}
                    onMountReq={onMountReq}
                    onOpenMember={onOpenMember}
                  />
                )}
                {/* 已有对话但模型被删光：引导卡接在末尾（不进对话记录）。 */}
                {isTail && needModelSetup && !streaming && <ModelSetupCard />}
              </>
            )}
            </DecisionBatchGate>
            {/* 待确认卡（决策聚合卡 / 单条决策卡 + F 卡）已搬到输入框上方的停靠区（见 `PendingDock`）：
                留在消息流末尾会与流式输出争同一个「活边」，把正在写的正文顶到视口上方。
                原位置隐藏仍由上面的 `DecisionBatchGate` 负责——`floatingIds` 不变，
                所以这些卡不会在两处同时出现。 */}
          </div>
        </div>
        {/* 轮次索引：只在轮次够多且非选择态时出现（选择态要让位给勾选交互）。 */}
        {!selecting && tocItems.length >= TOC_MIN_TURNS && (
          <TurnIndex items={tocItems} active={activeTurn} onJump={jumpToTurn} />
        )}
      </div>

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
          items={[
            ...(ctxMenu.selection
              ? [
                  {
                    label: t('common.copy'),
                    icon: <Copy size={14} />,
                    onClick: () => copySelection(ctxMenu.selection)
                  },
                  // 引用：放进输入框顶部的引用条（同 TG 的回复，一次一条，再引用就替换），已输入的文字不动。
                  ...(ctxMenu.quote
                    ? [
                        {
                          label: t('cf.quote'),
                          icon: <TextQuote size={14} />,
                          onClick: () => onPrefill(ctxMenu.quote, true)
                        }
                      ]
                    : [])
                ]
              : []),
            // 落在某一轮上才给：回到的是「这一轮开始之前」，前言区（压缩摘要等）不算轮。
            ...(ctxMenu.canDelete && ctxMenu.turn !== null && canRewind
              ? [
                  {
                    label: t('cf.rewind.here'),
                    icon: <RotateCcw size={14} />,
                    onClick: () => openRewind(ctxMenu.turn)
                  }
                ]
              : []),
            ...(ctxMenu.canDelete
              ? [
                  {
                    label: t('cf.selectToDelete'),
                    icon: <ListChecks size={14} />,
                    onClick: () => setSelecting(true)
                  }
                ]
              : []),
            ...(ctxMenu.canClear
              ? [
                  // 开启新对话：插边界标记、不删消息（可撤销 / 从此处分支）。放在同一处右键菜单里，与「选择删除」相邻。
                  {
                    label: t('chat.panel.clearContext'),
                    icon: <Eraser size={14} />,
                    onClick: onClearContext
                  }
                ]
              : [])
          ]}
        />
      )}

      {selecting ? (
        <div className="cf-selbar">
          <span className="cf-selbar__count">
            {locale === 'en'
              ? `${selected.size} selected`
              : `已选 ${selected.size} 轮`}
          </span>
          <div className="cf-selbar__actions">
            <button className="cf-selbar__btn" onClick={exitSelect}>
              {t('cf.selCancel')}
            </button>
            <button
              className="cf-selbar__btn cf-selbar__btn--danger"
              disabled={selected.size === 0}
              onClick={doDeleteSelected}
            >
              {t('cf.delete')}
            </button>
          </div>
        </div>
      ) : (
        <Composer
          sessionId={currentSessionId}
          owner={owner}
          /* #154 群聊：输入框的发言对象写「群管理」（选哪个角色都一样，角色名只在头部悬停提示里给）。 */
          groupManager={isGroup}
          mentionables={mentionables}
          // 成员对话：技能按成员的设定来源角色过滤。
          roleId={memberView?.entry.meta.personaId}
          streaming={streaming}
          focusRoot={focusRoot}
          onMount={onMount}
          onSend={stableSend}
          onStop={onStop}
          showJump={!atBottom && messages.length > 0}
          onJump={stableJump}
          onRewind={stableRewind}
          prefill={prefill}
          onPrefillConsumed={onPrefillConsumed}
          onDispatch={onDispatch}
          /* #154 群聊：只有团队群才传「加入团队」——普通会话输入框左下角留空（「新工作区」也不出现）。 */
          onAddTeam={isGroup ? onAddTeam : undefined}
          /* #154 群聊：发送前「谁会响应」提示（谁被直接点名 / 由群管理分发 / 谁没有工作副本）。 */
          groupTeams={
            isGroup
              ? members
                  .filter((m) => isTeamMember(m.meta))
                  .map((m) => ({
                    name: m.meta.name,
                    state: teamStateIn(sessionStates, m.meta),
                    available: !!m.meta.root
                  }))
              : undefined
          }
          groupManagerName={t('cf.group.manager')}
          dispatchOverlay={dispatchOverlay}
          pendingDock={
            /* 多选态不出现停靠区：那时输入框本身已换成底栏，停靠区没有可操作对象。 */
            selecting ? null : (
              <PendingDock
                sessionId={currentSessionId}
                groups={batchGroups}
                singles={pendingSingles}
                advances={pendingAdvances}
                drafts={pendingDrafts}
                closeouts={pendingCloseouts}
                narrow={narrowDock}
              />
            )
          }
        />
      )}

      {rewind && (
        <RewindModal
          sessionId={currentSessionId}
          turns={tocItems}
          initialTurn={rewind.turn}
          promptOf={promptOf}
          onClose={() => setRewind(null)}
          onPrefill={onPrefill}
        />
      )}
    </main>
  )
  // 执行步骤里成员名前的小头像（见 blocks.tsx MemberFaceContext）；成员对话里没有成员工具，不提供。
  return (
    <MemberFaceContext.Provider value={memberView ? null : memberFace}>
      <TaskNamesContext.Provider value={memberView ? null : taskNameCtx}>
        <MentionContext.Provider value={mentionLookup}>{view}</MentionContext.Provider>
      </TaskNamesContext.Provider>
    </MemberFaceContext.Provider>
  )
}

/**
 * 当前对话的对话流：自己订阅流式数据（消息 / 流式状态），外壳因此不必随流式输出每帧重渲染。
 */
export function LiveConversation(
  props: Omit<Parameters<typeof Conversation>[0], 'messages' | 'streaming' | 'streamStatus'>
): React.JSX.Element {
  const { messages, streaming, streamStatus } = useChatStream()
  return <Conversation {...props} messages={messages} streaming={streaming} streamStatus={streamStatus} />
}

/** 选择态不聚合时用的空隐藏表（常量，避免每次渲染新建 Set）。 */
const NO_DECISION_IDS: ReadonlySet<string> = new Set()

/** 一条轮次索引项：turn 与 turnOf/groupTurns 同源的 0 基轮下标；text 已归一空白并限长。 */
interface TocItem {
  turn: number
  text: string
}

/**
 * 右侧对话轮次索引面板（对标 DeepSeek 网页版）：只索引用户消息，点击跳转、悬停看完整摘要、
 * 当前轮高亮。默认只显刻度短横线，悬停整条面板才展开为浮层文字列表，不压住正文；
 * 不随窗口宽度切换，任何宽度下行为一致。
 */
function TurnIndex({
  items,
  active,
  onJump
}: {
  items: TocItem[]
  /** 当前所在轮下标；-1 表示无。 */
  active: number
  onJump: (turn: number) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement>(null)
  // 悬停即展开浮层。展开与否决定索引项高度（收起时无文字），故须在高度实测之前就定下来。
  const [open, setOpen] = useState(false)
  /** 本次展开是否已经「把当前轮摆到正中」。收起时复位，下次展开重新摆。 */
  const placedRef = useRef(false)
  /** 指针是否停在面板上：在条上时自动跟随一律不动（见下方 `[active, open]` 副作用）。 */
  const pointerInsideRef = useRef(false)

  // 一屏只放 TOC_VISIBLE_MAX 条：实测第 N 条底边定上限，其余靠列表自身滚动。
  // 用 layout 副作用（而非 effect）避免先铺满再收窄的一帧抖动。
  const [maxH, setMaxH] = useState<number | null>(null)
  useLayoutEffect(() => {
    const list = listRef.current
    if (!list) return
    const nodes = list.querySelectorAll<HTMLElement>('.cf-toc__item')
    if (nodes.length <= TOC_VISIBLE_MAX) {
      setMaxH((p) => (p === null ? p : null))
      return
    }
    const measure = (): void => {
      // 取 rect 之差而非 offsetTop：列表已滚动时两者一起位移，差值仍是布局距离。
      const cs = getComputedStyle(list)
      const pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom)
      const top = nodes[0].getBoundingClientRect().top
      const bottom = nodes[TOC_VISIBLE_MAX - 1].getBoundingClientRect().bottom
      const h = Math.round(bottom - top + pad)
      setMaxH((p) => (p === h ? p : h))
    }
    measure()
    // 盯住首条而非列表自身：收起↔展开时列表宽度有 0.14s 过渡，只测一次会量到过渡中途
    // 的行高（窄宽度下文字多折一行），面板就会稳定地多显几条。观察条目宽度不会因为
    // 上限生效而变化，故不存在测量回环（观察列表则可能自激）。
    const ro = new ResizeObserver(measure)
    ro.observe(nodes[0])
    return () => ro.disconnect()
  }, [items, open])

  // 轮次多到列表内部要滚动时，让当前轮待在列表**中间**，而不是「只要在视野里就不动」。
  //
  // 为什么不能只靠 `scrollIntoView({ block: 'nearest' })`：它的语义是「已经可见就不动」。
  // 面板一屏 10 条、初始 scrollTop=0，而当前轮往往就在这 10 条里——于是首次展开看到的是
  // **最早的 10 条**，用户那句话是「一打开是不知道多久以前的会话了」。最新内容在底部（顺序没错），
  // 错的是展开时视野停在哪。
  //
  // 做法（对齐 dsh `TurnNavigator`）：
  //   ① 首次展开：把当前轮摆到正中，**直接赋 scrollTop**（瞬时，别用 smooth——面板刚展开就自己滑一段很晃）；
  //   ② 之后：当前轮已可见就不动，不可见才滚到最近边缘（`block:'nearest'` 正好是这个语义）；
  //   ③ 指针停在面板上时一律不动（用户正要点，列表自己跑开最烦）。
  //
  // 展开态宽度有 0.14s 过渡，条目在这些帧里会换行、变高，**首帧算出的位置会偏**。所以首次摆放
  // 走一个 rAF 循环：每帧重算并写到同一个目标，直到连续两帧算出的目标与内容高度都不再变化，
  // 才算「摆好」。`tocCenterTarget` 是幂等的，所以这个循环自然收敛，也不需要猜过渡时长。
  useEffect(() => {
    if (!open) {
      placedRef.current = false
      return
    }
    let lastTarget = Number.NaN
    let lastH = -1
    let raf = 0
    let frames = 0
    const step = (): void => {
      raf = 0
      const list = listRef.current
      const item = list?.querySelector<HTMLElement>('.cf-toc__item.is-active')
      if (!list || !item) return
      const target = tocCenterTarget(list, item)
      if (list.scrollTop !== target) list.scrollTop = target
      const settled = target === lastTarget && list.scrollHeight === lastH
      lastTarget = target
      lastH = list.scrollHeight
      // 30 帧（约半秒）封顶：过渡异常时也得停下来，不能无限占 rAF。
      if (settled || ++frames > 30) {
        placedRef.current = true
        return
      }
      raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => {
      if (raf) cancelAnimationFrame(raf)
    }
  }, [open])

  // 之后跟随：当前轮变了（主视图在滚），只在它**不可见**时把它带回视野。
  // 不每次都居中——那会在用户读索引时不停把画面抢回中间。
  useEffect(() => {
    if (!open || !placedRef.current) return
    if (pointerInsideRef.current) return
    const list = listRef.current
    const item = list?.querySelector<HTMLElement>('.cf-toc__item.is-active')
    if (!list || !item) return
    if (tocItemVisible(list, item)) return
    item.scrollIntoView({ block: 'nearest' })
  }, [active, open])

  // 滚轮刻意不转发给对话：面板不在 .cf-msgs 内、列表又有 overscroll-behavior:contain，滚到头即停——
  // 浮层盖在正文之上，看索引时正文在底下跟着乱跑既晃眼、又会把高亮一路带走。
  return (
    <nav
      className={`cf-toc${open ? ' is-open' : ''}`}
      aria-label={t('cf.toc.title')}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      /* 指针守卫单记一份：鼠标进入 / 离开与触摸都覆盖，但不在 `open` 里判断——
         「指针在条上」是「不要自动滚」的条件，不是「要不要展开」的条件。 */
      onPointerEnter={() => {
        pointerInsideRef.current = true
      }}
      onPointerLeave={() => {
        pointerInsideRef.current = false
      }}
    >
      <div
        className="cf-toc__list"
        ref={listRef}
        // 与 CSS 的 max-height:100% 取较小值：窗口矮于 10 条时以消息区高度为准。
        style={maxH === null ? undefined : { maxHeight: `min(${maxH}px, 100%)` }}
      >
        {items.map((it) => (
          <button
            key={it.turn}
            className={`cf-toc__item${it.turn === active ? ' is-active' : ''}`}
            aria-current={it.turn === active ? 'true' : undefined}
            title={it.text}
            onClick={() => onJump(it.turn)}
          >
            <span className="cf-toc__dash" aria-hidden />
            <span className="cf-toc__label">{it.text}</span>
          </button>
        ))}
      </div>
    </nav>
  )
}
