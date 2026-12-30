/**
 * 决策候选**批量处置**卡（#28）：把**同一张看板卡**的 `pending` D 卡（`reqdecision`）收拢成一张，
 * 一次勾选、一次确认或一次否决。
 *
 * ## 为什么是界面聚合，而不是后端批量接口
 *
 * 一次回合可能提 7 条决策候选（7 个独立 `tool_use`），逐条点 7 次是用户最先提的痛点。
 * 但 `chat:resolve-req` **只收一条**（`toolUseId: string`），而且 `resolveReq` 整段同步
 * （`req-resolve.ts` 进窄锁 → 出锁），所以这里逐条 `await` 串行调用就是安全的——
 * 不需要事务，也不需要动主进程或工具契约。
 *
 * ## 分组口径：一张看板卡一张聚合卡
 *
 * 用户原话：「感觉是一张卡比较好，不然针对不同看板聚合会让用户感觉决策有些混乱，
 * 不知道这是哪个看板的决策」。所以聚合单位是**归属看板卡**，不是整个会话：
 * 卡头写 `#卡号 卡标题`，用户一眼知道这批属于哪张卡。
 * 组内只有 1 条时不聚合——那条由**停靠区的单条决策卡**（`ReqDecisionCard`）显示，
 * 与聚合卡同处停靠区（见 `singleDecisionBlocks` 与 `redesign/PendingDock.tsx`）。
 * 为什么不塞进聚合卡：聚合卡的意义是「勾选 + 一次确认多条」，一条时只剩多一次点击，
 * 还会把批量勾选 / 全部否决那套逻辑带到单条场景上。
 *
 * ## 复用关系
 *
 * 做法照 `main/services/chat-display.ts` 的 `floatPendingCloseouts`：**把待确认的卡从原位置搬出来、
 * 收拢到最末**，其余块与顺序一概不动。那边搬的是 `reqcloseout`（结项卡，在主进程重建气泡时搬），
 * 这边搬的是 `reqdecision`（决策卡，主进程没有对应逻辑、也不该为此加）。搬到渲染层是因为
 * 它只是**展示顺序**：卡片内容与处置链路都没变，原卡仍按 `block.id` 走同一个 `resolveReq`。
 *
 * 原位置隐藏靠 `DecisionBatchGate`（context 给一组 id），`BlockView` 渲染 D 卡时查这张表。
 *
 * 同一张表还承载**待确认的 F 卡（`reqadvance` 列推进确认）**：它不聚合（一张就是一张），
 * 但要同样浮到末尾——留在原位置时用户得往上翻一百多条才找得到。两种块粒度不同
 * （D 按 `cardId` 归组、F 单张），「隐藏」却都只按 `block.id` 查表，所以共用一份集合：
 * 见 `floatingCardIds` 与 `pendingAdvanceBlocks`。新增要浮起来的卡种时并入这里，别另建 context。
 *
 * ## 边界
 *
 * - **默认展开/收起按条数分档**：`decisions.length <= BATCH_OPEN_MAX`（5 条）默认展开，超过才收起
 *   ——这是**用户确认决策的入口**，收起时卡头只有「N 条」，一条结论都看不到，必须先点一下才知道
 *   要确认什么；而按卡分组后每组通常只有几条，短卡铺开的占屏有限。长卡（>5 条）仍会压掉大半屏，
 *   保留折叠能力。分档只在**挂载时**算一次，之后不再跟随行数变化——用户确认几条让行数掉到 5 以下时，
 *   不该突然自己弹开（他刚看过收起的样子）。
 * - **不记忆展开状态**（会话切走再回来重新按条数分档）：上次展开是「当时要看」，下次进来未必；
 * - **默认全选**，可逐条取消；未勾选的保持 pending，不会被动到；
 * - **确认作用于勾选项**，**否决作用于全部**（见 `rejectAll` 注释里的理由）；
 * - **逐条串行**处置，不并发（并发下错误归属更难看清）；
 * - **逐条报结果**：成功的从列表移除，失败的留在卡里并显示该条的原因（stale / 已确认 / 卡被删）；
 * - 连点两次：`busy` 挡住，已处置的那条后端走幂等拒绝，不重复写；
 * - 通知（`board-notice`）按 session 合并，这里 toast 也**只发一行摘要**，不按条数刷屏。
 */
import { createContext, useContext, useState } from 'react'
import { Check, ChevronDown, Gavel, Replace, X } from 'lucide-react'
import type { ChatMessage, ChatBlock } from '../../store/chat'
import { useI18n } from '../../i18n/i18n'
import { useToast } from '../../components/ToastProvider'
import { useDialog } from '../../components/DialogProvider'
import { useChatActions } from '../../store/chat'
import { reqErrorKey } from './RequirementCards'
import { useDoubt, DoubtNote, DoubtFoot, DoubtButton } from './req-cards-shared'

type ReqDecisionBlock = Extract<ChatBlock, { kind: 'reqdecision' }>
type ReqAdvanceBlock = Extract<ChatBlock, { kind: 'reqadvance' }>
type ReqDraftBlock = Extract<ChatBlock, { kind: 'reqdraft' }>
type ReqCloseoutBlock = Extract<ChatBlock, { kind: 'reqcloseout' }>

/** 本会话里所有**待确认**的决策候选，按消息流出现顺序（同一 `block.id` 只算一次）。 */
export function pendingDecisionBlocks(messages: ChatMessage[]): ReqDecisionBlock[] {
  const seen = new Set<string>()
  const out: ReqDecisionBlock[] = []
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind !== 'reqdecision') continue
      /* 缺省 = 待确认（终态由边车写 `status`，见 `chat-protocol.ts` 的 DisplayBlock）。 */
      if ((b.status ?? 'pending') !== 'pending') continue
      if (seen.has(b.id)) continue
      seen.add(b.id)
      out.push(b)
    }
  }
  return out
}

/**
 * 本会话里所有**待确认**的 F 卡（列推进确认），按消息流出现顺序（同一 `block.id` 只算一次）。
 *
 * 口径与 `pendingDecisionBlocks` 一致：缺省 = 待确认（老边车没有 `status` 的按待确认处理，
 * 不能当成已完成藏起来——反了会把真正等用户点的那张卡藏掉）。`done` / `held` 不算。
 *
 * 为什么要浮起来：F 卡留在它当初那条工具调用旁边，而那条消息可能在一百多条之前——用户得
 * 一路往上翻才找得到，找到之前甚至以为卡没生成（2026-12-08 用户实测报的）。
 */
export function pendingAdvanceBlocks(messages: ChatMessage[]): ReqAdvanceBlock[] {
  const seen = new Set<string>()
  const out: ReqAdvanceBlock[] = []
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind !== 'reqadvance') continue
      if ((b.status ?? 'pending') !== 'pending') continue
      if (seen.has(b.id)) continue
      seen.add(b.id)
      out.push(b)
    }
  }
  return out
}

/**
 * 要搬进停靠区、**原位置不再画**的块 id：D 决策候选（聚合卡 + 单条卡）+ 待确认 F 推进卡 + C / G 卡。
 *
 * 各种粒度不同（D 按 `cardId` 归组、F/C/G 是单张），但「原位置藏起来」只按 `block.id` 查表，
 * 所以共用同一份集合、共用 `DecisionBatchGate`。`BlockView` 里四种块都查这张表。
 *
 * **单条决策（`singles`）必须一起进来**：它和聚合卡的那几条一样被搬到了停靠区，漏掉就会
 * 「停靠区一张 + 原位一张」出现两份，点了一张另一张还留着。
 */
export function floatingCardIds(
  groups: { decisions: { id: string }[] }[],
  advances: { id: string }[],
  drafts: { id: string }[] = [],
  closeouts: { id: string }[] = [],
  singles: { id: string }[] = []
): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const g of groups) for (const d of g.decisions) ids.add(d.id)
  for (const a of advances) ids.add(a.id)
  for (const d of drafts) ids.add(d.id)
  for (const c of closeouts) ids.add(c.id)
  for (const s of singles) ids.add(s.id)
  return ids
}

/**
 * 停靠区里的**单条**决策候选：属于「同一张卡只提了一条」的那些。
 *
 * 口径与 `batchDecisionsOf` 互补：那边只收 ≥2 条的组，这里只收 =1 条的组，两者合起来正好是
 * `pendingDecisionBlocks()` 的全集，不重不漏。
 *
 * 为什么不把 1 条也塞进 `batchDecisionsOf`：聚合卡自带「默认全选 / 逐条取消 / 全部否决」那套
 * 批量逻辑，一条时全是多余的控件；用户要的只是「别一会儿在消息流里、一会儿在停靠区里」，
 * 所以单条仍用现成的 `ReqDecisionCard`，只是换了位置。
 */
export function singleDecisionBlocks(messages: ChatMessage[]): ReqDecisionBlock[] {
  const all = pendingDecisionBlocks(messages)
  const size = new Map<string, number>()
  for (const b of all) {
    const key = groupKeyOf(b)
    size.set(key, (size.get(key) ?? 0) + 1)
  }
  return all.filter((b) => size.get(groupKeyOf(b)) === 1)
}

/**
 * 本会话里所有**待确认**的草稿转正卡（C 卡），按消息流出现顺序（同一 `block.id` 只算一次）。
 *
 * 口径与 D / F 一致：缺省 = 待确认；`accepted`（已转正）/ `rejected`（已取消）不算。
 * C 与 D、F 同属「看板相关、等你拍板才能往下走」的一族（`shared/chat-protocol.ts` 的 `ReqProposalSeed`），
 * 所以和它们一起停在输入框上方，而不是留在消息流里被后面的输出顶走。
 */
export function pendingDraftBlocks(messages: ChatMessage[]): ReqDraftBlock[] {
  const seen = new Set<string>()
  const out: ReqDraftBlock[] = []
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind !== 'reqdraft') continue
      if (b.status === 'accepted' || b.status === 'rejected') continue
      if (seen.has(b.id)) continue
      seen.add(b.id)
      out.push(b)
    }
  }
  return out
}

/**
 * 本会话里所有**待确认**的结项卡（G 卡，`reqcloseout`），按消息流出现顺序（同一 `block.id` 只算一次）。
 *
 * ## 为什么渲染层自己挑，不等主进程下发
 *
 * G 卡本来由主进程 `chat-display.ts` 的 `floatPendingCloseouts` 搬进最后一轮气泡——那是「搬位置」，
 * 块本身一直留在 `messages` 里。既然块在，渲染层就能和 D / C / F 用**同一个口径**自己挑
 * （`status === 'pending'`），不必为它加一条协议字段：多一个字段就多一处「两边各写各的」的机会。
 *
 * 主进程那边因此只需要**不再搬**（把 `floatPendingCloseouts` 摘掉），不需要新增任何东西；
 * 搬与不搬对界面都没有副作用——搬到停靠区后原位置由 `useDecisionHidden` 隐藏，不会出现两张。
 *
 * `done` / `held` / `stale` 不算：那是历史记录，留在原位置（已结项 / 已取消的回看语义不变）。
 */
export function pendingCloseoutBlocks(messages: ChatMessage[]): ReqCloseoutBlock[] {
  const seen = new Set<string>()
  const out: ReqCloseoutBlock[] = []
  for (const m of messages) {
    for (const b of m.blocks) {
      if (b.kind !== 'reqcloseout') continue
      if ((b.status ?? 'pending') !== 'pending') continue
      if (seen.has(b.id)) continue
      seen.add(b.id)
      out.push(b)
    }
  }
  return out
}

/**
 * 聚合口径：**按归属卡分组，组内 2 条及以上才聚合**。
 *
 * 用户原话：「感觉是一张卡比较好，不然针对不同看板聚合会让用户感觉决策有些混乱，
 * 不知道这是哪个看板的决策」——所以聚合单位从「整个会话」收到「一张看板卡」：
 * 每张卡一张聚合卡，卡头写明 `#卡号 卡标题`，用户一眼知道这批决策属于哪张卡。
 *
 * 组内沿用旧口径：**只有 2 条及以上才聚合**。1 条时聚合卡没有意义（还多一次点击），
 * 那条由 `singleDecisionBlocks` 挑出来、在停靠区渲染成一张普通的 `ReqDecisionCard`；
 * 0 条的组不出现。两处口径都改（聚合 / 单条）会让同一条候选同时出现两张卡，见 `floatingCardIds`。
 *
 * ## 分组键：优先 `cardId`，缺了才退 `seq + cardTitle`
 *
 * `cardId` 是卡的**稳定身份**；`seq` 与 `cardTitle` 都只是提议那一刻的快照
 * （`req-proposal.ts` 的 `seedForDecision` 写 `cardTitle: c.title`，`chat-display.ts` 重开时原样还原）。
 *
 * 为什么不能只用 `seq`：`seq` 是看板卡号，**只在项目内唯一**——两个项目各有一张 #18 时，
 * 只按 `seq` 分会把两张卡的决策并进同一张聚合卡。
 *
 * 为什么不能只用 `seq + cardTitle`：**卡改名是常事**（标题从「待定」改成具体描述）。
 * 改名之前提的决策带旧标题、之后提的带新标题，同一条 `seq` 就分裂成两张聚合卡
 * ——同一张卡的决策被拆到两处，用户得在两个地方各确认一次。
 *
 * `cardId` 在 **pending 阶段就有值**（不是 `status=accepted` 之后才有；`chat-protocol.ts` 那句
 * 「落板后的真实卡 id」是过时注释）。只有 M1/M2 早期写下的老边车缺这个字段，那时退回
 * `seq + cardTitle`——与改之前的行为一致，不会更差。
 *
 * **组间顺序 = 各组第一条在消息流里出现的先后**（`Map` 的插入顺序），不按 `seq` 升序：
 * 聚合卡排在消息末尾，用户刚往下读完这些卡，按出现顺序摆与刚才读到的次序一致；
 * 按 `seq` 排则会出现「后提的 #18 排在先提的 #21 上面」，往上翻反而对不上号。
 */
export type DecisionGroup = {
  /** 归属卡的稳定 id（`reqdecision.cardId`）；老边车没有时为 `undefined`。 */
  cardId?: string
  /** 归属卡号（`reqdecision.seq`）。 */
  seq: number
  /** 归属卡标题（`reqdecision.cardTitle`，提议时刻的快照）。 */
  cardTitle: string
  /** 这一组要聚合的条目，恒 ≥2 条。 */
  decisions: ReqDecisionBlock[]
}

/** 认卡：有 `cardId` 用它（改名不影响），老边车缺这个字段时退 `seq + cardTitle`。 */
function groupKeyOf(b: ReqDecisionBlock): string {
  return b.cardId ? `id:${b.cardId}` : `${b.seq}\u0000${b.cardTitle}`
}

export function batchDecisionsOf(messages: ChatMessage[]): DecisionGroup[] {
  const groups = new Map<string, ReqDecisionBlock[]>()
  for (const b of pendingDecisionBlocks(messages)) {
    const key = groupKeyOf(b)
    const g = groups.get(key)
    if (g) g.push(b)
    else groups.set(key, [b])
  }
  const out: DecisionGroup[] = []
  for (const ds of groups.values()) {
    if (ds.length > 1) {
      /* 卡头标题取**组内最后一条**的快照：同一张卡的决策按消息流顺序排，最后那条的 `cardTitle`
         最接近现在的卡名。取第一条的话，用户改过名之后卡头会一直显示旧标题（「待定」这种），
         而他刚才明明已经把卡改成具体描述了。 */
      const last = ds[ds.length - 1]
      out.push({
        ...(last.cardId ? { cardId: last.cardId } : {}),
        seq: last.seq,
        cardTitle: last.cardTitle,
        decisions: ds
      })
    }
  }
  return out
}

/* ── 原位置隐藏 ── */

const NO_IDS: ReadonlySet<string> = new Set()

const HiddenContext = createContext<ReadonlySet<string>>(NO_IDS)

/** 把一批 id 交给子树：这些卡不再原地渲染（它们被搬进输入框上方的停靠区）。 */
export function DecisionBatchGate({
  ids,
  children
}: {
  ids: ReadonlySet<string>
  children: React.ReactNode
}): React.JSX.Element {
  return <HiddenContext.Provider value={ids}>{children}</HiddenContext.Provider>
}

/** 这张卡是否已被搬进停靠区。没套 `DecisionBatchGate` 时恒为 false（照常单卡渲染）。 */
export function useDecisionHidden(id: string): boolean {
  return useContext(HiddenContext).has(id)
}

/* ── 聚合卡 ── */

/** `{n}` 模板填空：本仓 i18n 的 `fill` 在 `redesign/`，features 不能反向 import，这里本地替换。 */
function n(template: string, n: number): string {
  return template.replace('{n}', String(n))
}

/**
 * 条目数不超过这个值就**默认展开**（见 `open` 的注释）。
 *
 * 5 的依据：按卡分组后每组通常只有几条（实测 5 条），5 条铺开约 5 行结论 + 理由，占屏与
 * 一张普通消息卡相当，而**这是用户确认决策的入口**——收起来他连一条结论都看不到。
 * 超过 5 条才有「压掉大半屏」的问题，那种卡保留折叠。
 */
const BATCH_OPEN_MAX = 5

export function DecisionBatchCard({ group }: { group: DecisionGroup }): React.JSX.Element | null {
  const { t } = useI18n()
  const toast = useToast()
  const dialog = useDialog()
  const { resolveReq } = useChatActions()
  const decisions = group.decisions
  /** 勾选表：**缺省 = 勾上**（默认全选），取消过的才写 `false`，所以新增候选自动是勾上的。 */
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [succeeded, setSucceeded] = useState<ReadonlySet<string>>(NO_IDS)
  const [failed, setFailed] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  /**
   * 展开状态：**按挂载时的条数分档**——`<= BATCH_OPEN_MAX`（5 条）默认展开，更多才收起。
   *
   * 为什么不一律收起：这是**用户确认决策的入口**，收起时卡头只有「N 条」，一条结论都看不到，
   * 用户必须先点一下才知道要确认什么；而「一卡一组」之后每组通常只有几条，短卡铺开的占屏
   * 与一张普通消息卡相当。长卡（>5 条）才真的会压掉大半屏。
   *
   * 初值只在**挂载时**算一次，之后不跟随行数变化（没有 effect 去改它）：用户确认掉几条、
   * 行数从 6 掉到 3 时，卡不该自己弹开——他没点过，那是状态在背后变。
   *
   * 不记忆展开状态（会话切走再回来重新分档）：上次展开是「当时要看」，下次未必。
   */
  const [open, setOpen] = useState(decisions.length <= BATCH_OPEN_MAX)
  /**
   * 「仅采纳新的」逐条开关：**只对带 `replaces` 的候选**有意义，缺省 `false`（= 确认即取代）。
   *
   * 为什么逐条、而不是卡底栏一个整卡开关：这条选择本身是**逐条**的——每条取代的是各自不同的
   * 旧决策，一份批量里可能一条要取代、另一条要保留；而整卡开关在一份只有一条带 `replaces`
   * 的批量里，很容易被读成「整批都受影响」。逐条放在**带 `replaces` 的那一行**里，没有这种歧义，
   * 且**不给没有 `replaces` 的行添任何控件**——批量卡「一次处理多条、少点几次」的价值不受影响：
   * 底栏仍只有 全选 / 否决 / 确认 三件，勾选框只在极少数带取代的候选旁出现。
   */
  const [keepNew, setKeepNew] = useState<Record<string, boolean>>({})

  const rows = decisions.filter((d) => !succeeded.has(d.id))
  const checked = (id: string): boolean => picked[id] ?? true
  const targets = rows.filter((d) => checked(d.id))
  const allChecked = rows.length > 0 && targets.length === rows.length
  /** 「有疑问」(#240)：对**勾选项**逐条 `discuss`（与「确认」同一批），不结案、卡仍在停等后端回执。 */
  const doubt = useDoubt(targets.map((d) => d.id))

  /**
   * 逐条串行处置（`resolveReq` 整段同步，串行即可，不用事务）。
   *
   * `accept` / `reject` 共用这一条：两者的失败处理完全一样（逐条报、失败的留在列表里），
   * 只有成功时删哪些行、弹哪句 toast 不同。写两遍必然漂移。
   */
  const run = async (decision: 'accept' | 'reject', list: ReqDecisionBlock[]): Promise<void> => {
    if (busy || list.length === 0) return
    setBusy(true)
    const ok: string[] = []
    const errs: Record<string, string> = {}
    for (const d of list) {
      /* 带 `replaces` 且这条被勾成「仅采纳新的」→ 确认时带 `replace: false`，旧结论不标失效；
         其余（含所有不带 `replaces` 的候选）**不带载荷**，行为与聚合卡出现之前一字不差。 */
      const payload = decision === 'accept' && keepNew[d.id] ? { replace: false } : undefined
      const res = await resolveReq(d.id, decision, payload)
      if (res.ok) ok.push(d.id)
      /* 失败的留在列表里：`stale`（那条候选已不在）/ `no-proposal` / `write-failed` 等，
         优先用后端写好人话的 message，没有才查表。 */
      else errs[d.id] = res.message || t(reqErrorKey(res.error))
    }
    if (ok.length) setSucceeded((prev) => new Set([...prev, ...ok]))
    setFailed((prev) => ({ ...prev, ...errs }))
    setBusy(false)
    /* **一行摘要**：处置 7 条也只弹一次（对应 N 次 enqueue 由 `board-notice` 按 session 合并）。 */
    const key =
      decision === 'accept'
        ? Object.keys(errs).length
          ? 'cf.board.decisionBatchFailed'
          : 'cf.board.decisionBatchConfirmed'
        : Object.keys(errs).length
          ? 'cf.board.decisionBatchRejectFailed'
          : 'cf.board.decisionBatchRejected'
    toast.show({
      variant: Object.keys(errs).length ? 'error' : 'success',
      message: n(t(key), Object.keys(errs).length ? Object.keys(errs).length : ok.length)
    })
  }

  /**
   * 全部否决：**作用于所有条目，不看勾选**。
   *
   * 为什么不跟勾选走：想全否的用户如果被迫「先全选、再点否决」，那两步里任何一步出错
   * （比如忘了先取消/重选）都会变成部分否决，而他表达的是「这些我一个都不要」。
   * 勾选是为「挑几条确认」准备的；否决整批是另一种意图，单独一个按钮更直白。
   * 破坏性操作，先二次确认（条数写进标题，避免误点）。
   *
   * **批量场合不弹理由框**：7 条弹 7 次没法用。所以这里**不带** `rejectReason`，
   * 逐条驳回全部记为「用户未说明理由」，要补理由去卡详情页的决策区补（那边有「补充/修改理由」）。
   */
  const rejectAll = async (): Promise<void> => {
    if (busy || rows.length === 0) return
    const ok = await dialog.confirm({
      title: n(t('cf.board.decisionBatchRejectTitle'), rows.length),
      message: t('cf.board.decisionBatchRejectBody'),
      confirmText: n(t('cf.board.decisionBatchReject'), rows.length),
      variant: 'danger'
    })
    if (!ok) return
    await run('reject', rows)
  }

  /* 行全清掉（全部成功、或父级把它们都置成终态）后卡片消失。 */
  if (rows.length === 0) return null

  return (
    <div className={`autotaskcard autotaskcard--card reqbatch${open ? ' is-open' : ''}`}>
      <div className="autotaskcard__chead">
        <Gavel size={15} />
        {/* 卡头第一句写「属于哪张卡」：不同看板卡的决策不再混在一张聚合卡里，
            用户要一眼看出这批是 #18 那张卡的，而不是只看到「N 条待确认」。 */}
        <span className="reqbatch__owner">
          #{group.seq} <span className="reqbatch__ownertitle">{group.cardTitle}</span>
        </span>
        <span className="autotaskcard__kind reqbatch__count">{n(t('cf.board.decisionBatchTitle'), rows.length)}</span>
        <span className="autotaskcard__headacts">
          {/* 收起时只留这一个按钮：卡头就要能看出「几张卡、几条」，不展开也知道要不要管。 */}
          <button
            className="btn btn--ghost btn--sm autotaskcard__headact reqbatch__toggle"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            <ChevronDown size={13} className={`reqbatch__chev${open ? ' is-open' : ''}`} />
            {open ? t('cf.board.decisionBatchCollapse') : n(t('cf.board.decisionBatchExpand'), rows.length)}
          </button>
        </span>
      </div>
      {/* 收起时整块不渲染（不是 `display:none`）：列表、底栏、失败提示一起消失，
          而 `succeeded` / `failed` 存在组件 state 里，收起再展开不丢。 */}
      {open && (
        <>
          <ul className="reqbatch__list">
            {rows.map((d) => (
              <li key={d.id} className={`reqbatch__row${failed[d.id] ? ' is-failed' : ''}`}>
                <label className="reqbatch__pick">
                  <input
                    type="checkbox"
                    className="reqbatch__box"
                    checked={checked(d.id)}
                    disabled={busy}
                    onChange={() => setPicked((prev) => ({ ...prev, [d.id]: !checked(d.id) }))}
                  />
                  {/* 行首**不再重复卡号与卡标题**：一张卡一组后，组内每行都是同一张卡，
                      重复 5 遍只会把结论挤到第二行。卡号与标题在卡头，这里直接给结论。 */}
                  <span className="reqbatch__concl">{d.conclusion}</span>
                </label>
                <span className="reqbatch__stage">{t(`cf.board.stage_${d.stage}`)}</span>
                {/* 带 `replaces` 的行：「将取代谁」做成一块，不是一行小字。
                    原来的形态是 11.5px muted 的一句话 + 一个反向勾选框，和下面的「理由」行
                    同级，用户读不出这是「推翻一条已确认决策」的重动作（原话：混杂了取代、
                    用小字、一点区分看不出）。现在：头行给动作名、旧结论加删除线、两选 radio。
                    不用单边色轨——那是装饰，且与仓里「整边 + tint」的警告块语汇不一致。
                    头行按 `replaces.status` 分支：待确认的目标不是「推翻已定的事」，不能写「已确认」。 */}
                {d.replaces && (
                  <div className="reqbatch__repinfo">
                    <p className="reqbatch__repinfohd">
                      <Replace size={13} aria-hidden />
                      {t(
                        d.replaces.status === 'confirmed'
                          ? 'cf.board.decisionReplacesHead'
                          : 'cf.board.decisionReplacesHeadProposed'
                      )}
                    </p>
                    <p className="reqbatch__repinfoold">{d.replaces.conclusion}</p>
                    {d.replaces.reason && (
                      <p className="reqbatch__repinfowhy">
                        <span className="reqbatch__repinfowhyk">
                          {t('cf.board.decisionReplacesOldReason')}：
                        </span>
                        {d.replaces.reason}
                      </p>
                    )}
                    <div className="reqbatch__repinfopick">
                      <label className="reqbatch__choice">
                        <input
                          type="radio"
                          name={`reqbatch_keep_${d.id}`}
                          checked={!keepNew[d.id]}
                          disabled={busy}
                          onChange={() => setKeepNew((prev) => ({ ...prev, [d.id]: false }))}
                        />
                        {t('cf.board.decisionReplacesTakeOver')}
                      </label>
                      <label className="reqbatch__choice">
                        <input
                          type="radio"
                          name={`reqbatch_keep_${d.id}`}
                          checked={!!keepNew[d.id]}
                          disabled={busy}
                          onChange={() => setKeepNew((prev) => ({ ...prev, [d.id]: true }))}
                        />
                        {t('cf.board.decisionReplacesKeepNew')}
                      </label>
                    </div>
                  </div>
                )}
                {/* 理由：**空串不画这一行**（不要「理由：」后面空着）。reason 在协议里必有、缺省空串，
                    老边车由主进程补空串，所以这里只需要判空。 */}
                {d.reason && (
                  <p className="reqbatch__reason">
                    <span className="reqbatch__reasonk">{t('cf.board.decisionReasonLabel')}：</span>
                    {d.reason}
                  </p>
                )}
                {failed[d.id] && <p className="reqbatch__err">{failed[d.id]}</p>}
              </li>
            ))}
          </ul>
          {doubt.opening && <DoubtNote note={doubt.note} onChange={doubt.setNote} />}
          <div className="autotaskcard__cfoot">
            {doubt.opening ? (
              <DoubtFoot busy={doubt.busy} onCancel={doubt.cancel} onSend={doubt.send} />
            ) : (
              <>
                {/* 全选 / 取消全选放**底栏最左**，靠 `margin-right: auto` 把右侧按钮推开——
                    照结项卡 `.reqcard__co-reanalyze` 的写法。原来它单独占一行（`.reqbatch__bar`），
                    32px 高、只装一个 66px 的按钮，把卡头和候选列表之间切出一道空白。 */}
                <button
                  className="btn btn--ghost btn--sm reqbatch__selectall"
                  disabled={busy}
                  onClick={() => {
                    const next: Record<string, boolean> = { ...picked }
                    for (const d of rows) next[d.id] = !allChecked
                    setPicked(next)
                  }}
                >
                  {allChecked ? t('cf.board.decisionBatchUnselectAll') : t('cf.board.decisionBatchSelectAll')}
                </button>
                {Object.keys(failed).length > 0 && (
                  <span className="reqbatch__failhint">
                    <X size={12} /> {n(t('cf.board.decisionBatchKeepTip'), Object.keys(failed).length)}
                  </span>
                )}
                {/* 否决在左、确认在右：破坏性操作靠里，主操作在末尾（与单卡 `RequirementCards` 的排布一致）。
                    「有疑问」插在否决与确认之间：同样只作用于勾选项、同样不结案。 */}
                <button className="btn btn--sm" disabled={busy} onClick={() => void rejectAll()}>
                  <X size={13} /> {n(t('cf.board.decisionBatchReject'), rows.length)}
                </button>
                <DoubtButton busy={busy || targets.length === 0} onClick={doubt.open} />
                <button
                  className="btn btn--primary btn--sm"
                  disabled={busy || targets.length === 0}
                  onClick={() => void run('accept', targets)}
                >
                  <Check size={13} /> {n(t('cf.board.decisionBatchConfirm'), targets.length)}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  )
}