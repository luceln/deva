import type { ChatStreamEvent } from '../../../../shared/chat-protocol'
import type { PlusChatStreamTool } from '../../../../shared/remote-web-plus'
import { toolCommandOf } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'

/**
 * 手机端 plus 扩展：对话流式增量（#121，`plus_chat_stream`）。
 *
 * 把主进程的会话流事件（text_delta / thinking_delta / tool_call / tool_result / stream_reset）合并成
 * 节流增量帧，**只发给正看着这个会话的连接**（`conn.viewing === sid`），且**不按显示档位过滤**——
 * 档位只决定历史消息里带不带过程块；正在发生的这一轮一律给（与 PC 实时流一致）。
 *
 * ## 约定（与手机端 / 判据对齐）
 *  - `mid` = 这一轮的 `turnId`（同一轮的所有增量共用一个 mid，手机按它归并成一条正在写的消息）。
 *  - `rev` 整数单调（整个适配器一个计数器，每次发帧递增）；客户端只接受更大的 rev。
 *  - `k` 恒为 `'delta'`（判别字段是 `k`，与 `plus_preview` 的 `k: 'list'`、`plus_chat_act` 的 `k` 同一命名）；
 *    `text` / `think` 是正文 / 思考增量（**是增量文本，不是全量**）；`tool` 是该步工具调用
 *    的整帧快照（running → ok/error 各发一次，带 args / summary / command）。
 *  - `stream_reset` → 发 `reset: true`（手机丢弃这条正在写的消息已画出的内容），并丢掉未发出的残缺增量。
 *  - **终态不新增 done 帧**：一轮结束（done / error）先 flush 剩余增量再清状态；收尾沿用既有 `history` /
 *    `plus_member_history` 的 live 帧。
 *  - **先后边界**（与 live 帧）：适配器在 `onStepSaved` 里**先** `flush(sid)` **再** `pushTurn(sid)` 推整轮 live 帧
 *    （中间不 await），保证同一 step 已含在 live 帧里的尾量不会在其后再补发一帧；但多步回合里每步落盘都推一次
 *    整轮 live 帧（`mid` 整轮固定为 `turnId`），live 帧之后仍会有下一步 / 工具结果的同 `mid` 增量帧——
 *    消费端按「live 整轮替换、其后的 delta 追加」处理。
 *  - 子智能体的嵌套事件（depth > 0）与后台子智能体事件（bg）不进主消息流，跳过。
 *
 * 节流合并对齐 PC 端（250ms）：一轮里高频的 text/think delta 在窗口内合并成一帧。
 */

/** 增量合并窗口（毫秒）：与 PC 端流式渲染节流同一档。 */
export const CHAT_STREAM_THROTTLE_MS = 250

type ChatStreamFrame = Extract<WebServerFrame, { t: 'plus_chat_stream' }>

/** 一帧可带的增量载荷（都缺省就是空帧，不发）。 */
interface StreamExtra {
  text?: string
  think?: string
  tool?: PlusChatStreamTool
  reset?: true
}

/** 一个会话正在进行的流式状态（一轮一份，按 sid 记）。 */
interface StreamState {
  mid: string
  /** 未发出的正文增量。 */
  text: string
  /** 未发出的思考增量。 */
  think: string
  /** 各工具调用的当前整帧快照（按 tool id）。 */
  tools: Map<string, PlusChatStreamTool>
  /** 自上次 flush 以来变过、还没发出去的工具 id。 */
  dirty: Set<string>
  /** 待发一个 reset 帧（清空手机端已画出的这条消息）。 */
  reset: boolean
  timer: ReturnType<typeof setTimeout> | null
}

/** 发给「正看着某会话」的连接的发送器（由 adapter 提供：只挑 conn.device && conn.viewing === sid）。 */
export type ChatStreamSend = (sid: string, frame: ChatStreamFrame) => void

export class ChatStreamHub {
  /** rev 单调递增（整个适配器一个计数器，跨会话共享也无妨——客户端只认更大的）。 */
  private rev = 0
  private readonly states = new Map<string, StreamState>()
  private stopped = false

  constructor(private readonly sendToViewers: ChatStreamSend) {}

  /** 会话流事件入口（adapter.onEvent 对每个事件调用；内部只认与流式增量有关的几类）。 */
  onEvent(turnId: string, sid: string, event: ChatStreamEvent): void {
    if (this.stopped) return
    switch (event.type) {
      case 'turn_start': {
        // 新一轮：先清掉上一轮（正常在 done 已清），再按本 turnId 起一份新状态。
        this.drop(sid)
        this.ensure(turnId, sid)
        return
      }
      case 'text_delta': {
        const st = this.ensure(turnId, sid)
        st.text += event.text
        this.schedule(sid, st)
        return
      }
      case 'thinking_delta': {
        const st = this.ensure(turnId, sid)
        st.think += event.text
        this.schedule(sid, st)
        return
      }
      case 'tool_call': {
        if (event.depth || event.bg) return
        const st = this.ensure(turnId, sid)
        const command = toolCommandOf(event.args)
        st.tools.set(event.id, {
          id: event.id,
          name: event.name,
          args: event.args,
          status: 'running',
          ...(command ? { command } : {})
        })
        st.dirty.add(event.id)
        this.schedule(sid, st)
        return
      }
      case 'tool_result': {
        if (event.depth || event.bg) return
        const st = this.ensure(turnId, sid)
        const prev = st.tools.get(event.id)
        st.tools.set(event.id, {
          id: event.id,
          name: prev?.name ?? event.name,
          args: prev?.args,
          status: event.isError ? 'error' : 'ok',
          summary: event.summary,
          ...(prev?.command ? { command: prev.command } : {})
        })
        st.dirty.add(event.id)
        this.schedule(sid, st)
        return
      }
      case 'stream_reset': {
        // 重连 / 自愈重发本步：丢掉未发出的残缺增量，立刻发一个 reset 让手机清空已画内容。
        const st = this.ensure(turnId, sid)
        st.text = ''
        st.think = ''
        st.tools.clear()
        st.dirty.clear()
        st.reset = true
        this.flush(sid)
        return
      }
      case 'done':
      case 'error': {
        // 一轮结束：把剩余增量发完再清状态（终态沿用 history live 帧，不新增 done 帧）。
        this.flush(sid)
        this.drop(sid)
        return
      }
      default:
        return
    }
  }

  /** 立刻发完某会话的未发增量（一轮结束 / 收尾处调）。 */
  flush(sid: string): void {
    const st = this.states.get(sid)
    if (!st) return
    if (st.timer) {
      clearTimeout(st.timer)
      st.timer = null
    }
    if (st.reset) {
      st.reset = false
      this.emit(sid, st, { reset: true })
    }
    if (st.text || st.think) {
      const extra: { text?: string; think?: string } = {}
      if (st.text) extra.text = st.text
      if (st.think) extra.think = st.think
      st.text = ''
      st.think = ''
      this.emit(sid, st, extra)
    }
    if (st.dirty.size) {
      const ids = [...st.dirty]
      st.dirty.clear()
      for (const id of ids) {
        const tool = st.tools.get(id)
        if (tool) this.emit(sid, st, { tool: { ...tool } })
      }
    }
  }

  stop(): void {
    this.stopped = true
    for (const st of this.states.values()) if (st.timer) clearTimeout(st.timer)
    this.states.clear()
  }

  /** 会话被删 / 重置：丢掉状态（不发帧）。 */
  forget(sid: string): void {
    const st = this.states.get(sid)
    if (st?.timer) clearTimeout(st.timer)
    this.states.delete(sid)
  }

  private drop(sid: string): void {
    this.forget(sid)
  }

  private ensure(turnId: string, sid: string): StreamState {
    let st = this.states.get(sid)
    if (!st) {
      st = { mid: turnId, text: '', think: '', tools: new Map(), dirty: new Set(), reset: false, timer: null }
      this.states.set(sid, st)
    } else if (turnId && st.mid !== turnId) {
      // 没收到 turn_start 就换了 turnId（罕见）：先把旧轮的尾巴发完再换 mid。
      this.flush(sid)
      st.mid = turnId
    }
    return st
  }

  private schedule(sid: string, st: StreamState): void {
    if (this.stopped || st.timer) return
    st.timer = setTimeout(() => {
      st.timer = null
      this.flush(sid)
    }, CHAT_STREAM_THROTTLE_MS)
  }

  private emit(sid: string, st: StreamState, extra: StreamExtra): void {
    const frame: ChatStreamFrame = {
      t: 'plus_chat_stream',
      sid,
      mid: st.mid,
      rev: ++this.rev,
      k: 'delta',
      ...extra
    }
    this.sendToViewers(sid, frame)
  }
}
