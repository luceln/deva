import type { PlusChatActError, PlusChatActKey } from '../../../../shared/remote-web-plus'
import type { RewindMode } from '../../../../shared/chat-protocol'
import type { WebServerFrame } from '../../../../shared/remote-web'
import { getChatRuntime } from '../../chat'
import { revealDelivered } from '../../deliverables'
import { retryPreview } from '../../previews'

/**
 * 手机端 plus 扩展：会话动作（#121，`plus_chat_act`）。
 *
 * 请求-响应式：手机发 `{ t: 'plus_chat_act', rid, sid, act }`，电脑端只回发起连接一条
 * `plus_chat_act_result`（rid 原样带回）：成功 `{ ok: true, k, data }`，失败 `{ ok: false, error, message }`。
 *
 * ## 走哪条路
 * 全部转给 `ChatRuntime` 的服务层入口（与桌面 IPC `chat:*` 同一个函数，见 chat.ts「对话框服务层入口」一节）：
 * 历史改写锁（historyLocked）、回滚期间锁、检查点、模型回落都在那一层，手机不绕过、也不另写一份。
 *
 * ## 各动作的 data（与桌面 IPC 的返回同形）
 *  - `withdraw`：`TakenInserts`（撤回的全部待送达插入消息：合并原文 + 附件）
 *  - `compact`：`{ turnId, status, message? }`（与 `chat:compact` 同形）
 *  - `rewind-list`：`{ turns: RewindTurnStat[], canUndo }`
 *  - `rewind-preview`：`{ files: RewindFile[], commands: string[] }`
 *  - `rewind-apply`：`RewindApplyResult`
 *  - `rewind-undo`：`RewindUndoResult`
 *  - `delete-turns`：`DisplayMessage[]`（删完后的展示气泡）
 *  - `stop-subagent`：`{ id }`（停掉的后台任务 id；同 `chat:stop-subagent`，找不到 / 已结束回 `not-found`）
 *  - `reveal`：`{ tool, index }`（在电脑上显示的那个交付物；同 `deliverables:reveal`：载荷缺字段 / 没有可用 path 的
 *    旧交付物回 `invalid`，目标对不上（无此调用 / 无此序号 / 文件不在磁盘上）回 `not-found`）
 *  - `preview-retry`（#170）：`{ ok, error?, message? }`——按 preview id（mobile / pc）重新登记那份原型预览
 *    （同 `previews.ts` 的 retryPreview：find source → autoHostDeliveredPreview）；id 不认回 `invalid`、
 *    会话不存在回 `not-found`；找不到产物 / 没交付记录时帧仍是成功，`data.ok === false` 且带 `error` + 可读 `message`。
 *    没有新开 plus 能力名：`chat` 已覆盖本动作（手机端拿不到 `chat` 能力就不发它）。
 *
 * ## 不做
 * 不校验会话是否成员会话（主对话与成员会话一视同仁）；不在服务端做二次确认（回滚的「覆盖冲突文件」由手机
 * 在预览里勾选后经 `force` 传来，主进程只认重算计划里确为冲突的那些）。
 */

/** 全部动作键（与 `PlusChatActKey` 一一对应）：认不出的 k 回 bad-action。 */
const ACT_KEYS: readonly PlusChatActKey[] = [
  'withdraw',
  'compact',
  'rewind-list',
  'rewind-preview',
  'rewind-apply',
  'rewind-undo',
  'delete-turns',
  'stop-subagent',
  'reveal',
  'preview-retry'
]

function isRewindMode(v: unknown): v is RewindMode {
  return v === 'both' || v === 'conversation' || v === 'code'
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0
}

/**
 * `plus_chat_act` 的通道处理：执行一次会话动作，回 `plus_chat_act_result`（只回发起连接，rid 原样带回）。
 * 缺 rid 回现有错误帧 `err`（没法关联回执）。
 */
export function handlePlusChatAct(
  send: (f: WebServerFrame) => void,
  rid: unknown,
  sid: unknown,
  act: unknown
): void {
  if (typeof rid !== 'string' || !rid) {
    send({ t: 'err', code: 'bad_request', message: 'plus_chat_act 缺少 rid，无法回执' })
    return
  }
  const ok = (key: PlusChatActKey, data: unknown): void => {
    send({ t: 'plus_chat_act_result', rid, ok: true, k: key, data })
  }
  const fail = (error: PlusChatActError, message?: string): void => {
    send({ t: 'plus_chat_act_result', rid, ok: false, error, ...(message ? { message } : {}) })
  }
  if (!act || typeof act !== 'object' || typeof (act as { k?: unknown }).k !== 'string') {
    fail('bad-action', 'act 形状不对')
    return
  }
  const k = (act as { k: string }).k
  if (!(ACT_KEYS as readonly string[]).includes(k)) {
    fail('bad-action', `不认识的动作：${k}`)
    return
  }
  const kind = k as PlusChatActKey
  if (typeof sid !== 'string' || !sid) {
    fail('invalid', '缺少会话编号 sid')
    return
  }
  const rt = getChatRuntime()
  if (!rt) {
    fail('error', 'Deva 还没准备好，请稍后再试。')
    return
  }
  const a = act as Record<string, unknown>
  void (async () => {
    try {
      switch (kind) {
        case 'withdraw':
          return ok(kind, rt.withdrawInserts(sid))
        case 'compact':
          return ok(kind, await rt.compact(sid))
        case 'rewind-list':
          return ok(kind, rt.rewindList(sid))
        case 'rewind-preview': {
          if (!isNonNegInt(a.turn)) return fail('invalid', 'turn 必须是非负整数轮号')
          const r = await rt.rewindPreview(sid, a.turn)
          if (!r) return fail('not-found', '这个对话或这一轮不存在。')
          return ok(kind, r)
        }
        case 'rewind-apply': {
          if (!isNonNegInt(a.turn)) return fail('invalid', 'turn 必须是非负整数轮号')
          if (!isRewindMode(a.mode)) return fail('invalid', 'mode 只能是 both / conversation / code')
          const force = Array.isArray(a.force)
            ? a.force.filter((p): p is string => typeof p === 'string')
            : undefined
          const r = await rt.rewindApply({
            sessionId: sid,
            turn: a.turn,
            mode: a.mode,
            ...(force ? { force } : {})
          })
          if (r.ok) return ok(kind, r)
          // no-session 与桌面 IPC 的语义一致：会话不存在；busy / bad-turn 原样带回。
          return fail(r.error === 'no-session' ? 'not-found' : r.error)
        }
        case 'rewind-undo': {
          const r = await rt.rewindUndo(sid)
          if (r.ok) return ok(kind, r)
          return fail(r.error, r.error === 'no-undo' ? '没有可撤销的回滚。' : '这个对话正在进行中，请等它结束后再撤销。')
        }
        case 'delete-turns': {
          if (!Array.isArray(a.turns) || !a.turns.every(isNonNegInt)) return fail('invalid', 'turns 必须是非负整数轮号数组')
          const r = rt.deleteTurns(sid, a.turns)
          if (!r) return fail('busy', '这个对话正在进行中，请等它结束后再删除。')
          return ok(kind, r)
        }
        case 'stop-subagent': {
          const id = typeof a.id === 'string' ? a.id.trim() : ''
          if (!id) return fail('invalid', 'id 必须是后台任务编号')
          if (!rt.stopSubagent(sid, id)) return fail('not-found', '这个后台任务不存在或已经结束。')
          return ok(kind, { id })
        }
        case 'reveal': {
          const tool = typeof a.tool === 'string' ? a.tool.trim() : ''
          if (!tool) return fail('invalid', 'tool 必须是交付调用的编号')
          if (!isNonNegInt(a.index)) return fail('invalid', 'index 必须是非负整数')
          const r = await revealDelivered(sid, tool, a.index)
          if (r === 'invalid') return fail('invalid', '这个交付物没有可用的电脑路径，无法在电脑上显示。')
          if (r === 'not-found') return fail('not-found', '这个对话里没有这个交付文件，或文件已不存在。')
          return ok(kind, { tool, index: a.index })
        }
        case 'preview-retry': {
          // #170：id 不认 / 会话不存在是帧级错误（rejected）；其余（找不到产物、登记失败）是 data.ok:false + 可读 message。
          const r = await retryPreview(sid, typeof a.id === 'string' ? a.id.trim() : a.id)
          if (r.status === 'rejected') return fail(r.error, r.message)
          return ok(kind, {
            ok: r.ok,
            ...(r.error ? { error: r.error } : {}),
            ...(r.message ? { message: r.message } : {})
          })
        }
      }
    } catch (e) {
      const message = (e as Error)?.message ?? String(e)
      console.warn(`[remote-web] plus_chat_act 执行异常（rid ${rid}, ${kind}）：${message}`)
      fail('error', message)
    }
  })()
}
