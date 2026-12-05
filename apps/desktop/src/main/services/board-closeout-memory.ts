import { enqueueNotice } from './background-tasks'
import { getSession } from './chat-store'
import { listProjects } from './board-project'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import { streamChat } from '../providers'
import type { StreamChatConfig } from '../providers'
import { buildCloseoutInput } from './board-closeout-input'
import { writeMemory } from './memory'
import { readMemories } from './memory-read'
import type { MemoryScope } from './memory'
import { closeoutItems } from '../../shared/board-protocol'
import type { BoardCard } from '../../shared/board-protocol'
import type { ChatModelConfig } from '../../shared/chat-protocol'

/**
 * 结项产物**回流**：结项落盘成功后，把 `improve1` / `improve2` 变成**项目记忆**（`feedback` 型）。
 *
 * ## 两条路，B 优先、A 回退（用户 2026-12-04 拍板）
 *
 * - **B（优先）交回原会话**：`card.sessionId` 的会话还在 → 往它投一条通知消息，让**会话里的 AI
 *   自己调 `memory_write`**。选它的主要理由是「用户能在对话里看见它写了什么」——
 *   这是审计面，用户不接受主进程悄悄写。
 * - **A（回退）主进程自己做**：会话不存在 / 没有 `sessionId`（脚本卡、导入卡）→ 取模型配置、
 *   发一次请求、主进程自己 `writeMemory` 写入，再以**会话通知**的形式把结果发到来源会话（若有）。
 *
 * **写记忆与会话无关**：`writeMemory(input, id?, scope)`（`memory.ts:306`）只要求类型/标题/正文 +
 * `scope`，项目 scope 是 `{ kind: 'project', root }`（`memory.ts:51`）。真正要选的只是
 * 「让模型写内容这一步放哪」，不是「需不需要回合」。
 *
 * ## 为什么 A 不带工具
 *
 * B 里模型是活在一个真实会话里，能自己调 `memory_write`；A 是主进程的一次性调用，
 * **没有工具循环**（要跑完整循环就得造一套 loop，而那正是 `agent-loop.ts` 的职责，
 * 不该为了写几条记忆复制一份）。所以 A 让模型**输出记忆条目 JSON**，主进程解析后自己调
 * `writeMemory` —— 两条路的**产物口径完全一致**：
 *
 * | | B | A |
 * | --- | --- | --- |
 * | 谁定内容 | 会话里的模型 | 一次性调用的模型 |
 * | 用哪份内容 | **落盘后的终稿**（`card.closeout`） | 同左（同一份 `buildUserText`） |
 * | 正文格式 | 提示词要求「原因 / 何时适用 / 来源」 | **同一份提示词要求** |
 * | 谁能先查重 | 模型自己 `memory_read` | 主进程替它查（`readMemories` 的索引） |
 * | 真正写入 | `memory_write` 工具 | 主进程 `writeMemory` |
 * | 去重 | `writeMemory` 的同标题去重 | **同一个** `writeMemory` 的同标题去重 |
 *
 * 关键：两条路的**提示词正文、条目切分口径、写入函数、去重规则都是同一份**（见
 * `buildTaskBrief` / `memoryItems` / `writeMemory`），所以产物格式不会分叉。
 *
 * ## 绝不用候选内容，必须用终稿
 *
 * 生成候选发生在**人确认之前**，那时内容还可能被改。用候选写记忆会把用户**否定掉**的内容存进去。
 * 本模块只接收 `closeoutCard` 落盘后的 `card`（其 `closeout` 就是人在结项页上最终确认的终稿），
 * 并且**不复用** `board-closeout-ai.ts` 的任何缓存或中间产物——两条路在数据上完全隔开。
 *
 * ## 重复写入防护（三层，任何一条都足以挡住常见路径）
 *
 * 1. **`closeoutCard` 的终态保护**（`board-card.ts` 的 `isClosed` → `invalid`）：已结项的卡
 *    再点确认会被拒，于是本模块**根本不会被调到第二次**。这是最硬的一道。
 * 2. **`writeMemory` 的同标题去重**（`memory.ts:333-343`）：同层同标题 → 拒写并回执
 *    「已有同标题的记忆（id=…）：请带这个 id 更新」。B 里模型看到会改成带 id 更新；
 *    A 里主进程看到 `duplicate` 就**带那个 id 更新**（见 `writeOne`）。
 * 3. **写入前先读索引**：B 靠模型 `memory_read`；A 靠主进程把现有索引塞进提示词，
 *    要求模型「已有相近的给 id」。
 *
 * 注意 `diffListing` **不在这条链上**：它只防「同一条记忆重复发送给模型」，与「重复写入文件」是
 * 两件事。这里的防护是上面三层，不是它。
 *
 * ## 失败处理：静默跳过（`console.warn` 留痕，不弹提示）
 *
 * 结项已经落盘成功了，记忆是**附加值**。失败（没模型 / 超时 / 模型没写）就不写，
 * 最坏后果 = 回到今天的状态（经验读不到），不破坏任何数据——用户已确认可接受。
 * **不弹提示**：卡已经从列表消失、结项已经完成，此时弹「记忆没写上」用户既无从修复
 * （没有入口重跑），又会被打断。B 路线的失败还多一层：投递出去后 AI 不写，主进程**不知道**
 * （那是另一个回合的事），所以也只能靠对话里用户自己看见。
 *
 * ## 只写 `improve`，不写 `stable`
 *
 * `improve1`/`improve2` = 做法类经验 → 记忆层（`feedback` 型，`listing.ts:208` 主动附正文）；
 * `stable1`/`stable2` = 事实性知识 → 走 `board_get`/`board_search` 按需可查（P1），**不进记忆**。
 * 那两组量大，塞进记忆会挤掉真正每轮都该生效的 `improve`（项目记忆只有 3000 字 / 60 条）。
 */

/** A 路线单次调用的总时长上限：60 秒。只是「读一眼、产出几条 JSON」，输出量小。 */
const TIMEOUT_MS = 60_000
/** A 路线输出预算。 */
const MAX_TOKENS = 2048
/** 单条经验正文上限，与结项 AI 候选「单条 ≤200 字符」同口径（方案 §4.1 对策 2）。 */
const MAX_ITEM = 200

/**
 * 把一组 `\n` 串拆成记忆条目：逐行 trim、丢空行、**超长截断到 200 字**。
 *
 * 拆分走 `closeoutItems`（唯一口径）；截断只在这里做——记忆是「短结论」，一条 500 字的正文
 * 会把项目记忆索引预算（3000 字）一次吃掉六分之一，而 `feedback` 类会**每轮随消息下发正文**。
 */
function memoryItems(raw?: string): string[] {
  return closeoutItems(raw).map((s) => (s.length > MAX_ITEM ? s.slice(0, MAX_ITEM) + '…' : s))
}

/**
 * 项目记忆的 root：**卡所属项目绑定的目录**。
 *
 * 为什么不用「当前挂载的工作区」：回流可能发生在用户切到别的项目之后；用卡所属项目的 root
 * 才符合「这条经验属于这个项目」的语义。项目没绑目录（`root` 为 null，只在看板上建过、
 * 没落代码）→ 没有项目记忆可写，**直接跳过**（不写到全局/角色：那是别人的地盘）。
 */
function projectRootOf(card: BoardCard): string | null {
  const p = listProjects(true).find((x) => x.id === card.projectId)
  return p?.root ?? null
}

/**
 * 给模型的任务说明（**B 与 A 共用同一份**，这是两条路产物口径一致的关键）。
 *
 * 要求「先 memory_read 查重」在 A 里由主进程代做（把现有索引塞进提示词），提示词措辞相应变化，
 * 但**正文格式要求逐字相同**：规则 + 「原因：」+「何时适用：」+「> 来自结项 #N」。
 */
function buildTaskBrief(card: BoardCard, opts: { canRead: boolean }): string {
  const improve1 = memoryItems(card.closeout?.improve1)
  const improve2 = memoryItems(card.closeout?.improve2)
  const lines: string[] = [
    `#${card.seq}「${card.title}」刚结项。把下面这两组**人最终确认**的经验写进**项目记忆**。`,
    ''
  ]
  if (improve2.length) {
    lines.push('## 流程改进 2 · 下次该避免的（优先级最高）')
    for (const it of improve2) lines.push(`- ${it}`)
    lines.push('')
  }
  if (improve1.length) {
    lines.push('## 流程改进 1 · 下次该照做的')
    for (const it of improve1) lines.push(`- ${it}`)
    lines.push('')
  }
  lines.push(
    '**不写 `stable1` / `stable2`**：那两组用 `board_get` 查这张卡就能看到，不进记忆。',
    '',
    '## 怎么写',
    '',
    `1. \`type: "feedback"\`（做事方式），\`scope: "project"\`。`,
    '2. **正文先写规则，再写「原因：」和「何时适用：」各一行**——原因从下面「卡的留痕」里找',
    '   （为什么当时这么做、谁纠正了它）；实在找不到就写「原因：结项时的经验总结」，**不要编造**。',
    `3. 正文末尾另起一行写来源：\`> 来自结项 #${card.seq}\`（不加任何新字段，就写在正文里）。`,
    '4. `title` 一句话概括（≤60 字），只看标题就能判断跟什么任务相关。',
    '5. **每条只写一句经验**，不要合并多条；一条一次写入。',
    ...(opts.canRead
      ? ['6. **先调 `memory_read`**（不带 ids，取完整索引）看一眼：已有相近的，带 `id` 更新它；没有才新增。']
      : ['6. 下面给了现有记忆的索引：**已有相近的，就在结果里带上那条的 `id`**（主进程会用它更新而不是新增）。'])
  )
  return lines.join('\n')
}

/** 卡留痕摘要（补「原因」「何时适用」用）。复用 `buildCloseoutInput`，不再写一份裁剪。 */
function buildTrail(card: BoardCard, lang: string): string {
  return ['## 卡的留痕（用来补「原因」「何时适用」，不要整体抄进记忆）', '', buildCloseoutInput(card, lang)].join('\n')
}

/* ══════════════════════ B：交回原会话 ══════════════════════ */

/**
 * 判断会话还能不能用：**不能只看 `sessionId` 非空**——会话可能已被删。
 * 唯一可靠的判断是 `getSession(id)` 能不能取到（它读的是会话索引 + 磁盘）。
 *
 * 另外：`archived` 的会话**仍然可用**（`emitTurnStart` 会把它移回列表），不算不存在。
 */
function liveSession(card: BoardCard): string | null {
  const sid = card.sessionId
  if (!sid) return null
  return getSession(sid) ? sid : null
}

/**
 * B：往原会话投一条通知消息，让会话里的 AI 自己写。
 *
 * ## 投的是什么（Q1）
 *
 * `enqueueNotice` → `wakeForNotices` 合成一条 **`NOTIFY_MARKER` 开头的 user 消息**
 * （`background-tasks.ts:172`）。选它而不是别的形态，三个要求都能满足：
 *
 * - **用户看得见**：`chat-display.ts:365` 把 `NOTIFY_MARKER` 消息渲染成**一行系统通知**
 *   （不是用户气泡），AI 写完后自己的回复与工具调用照常展示在对话里——这正是选 B 的主要理由。
 * - **不伪装成用户说的话**：它不是 `role:'user'` 的普通气泡，界面上明确是「系统通知」形态；
 *   正文也按 `m_6bce97f4` 只陈述**发生了什么**（「#N 刚结项」），
 *   **不写**「用户希望/用户认为」这类替用户表态的话。
 * - **能触发真实回合**：`wake: true` 时 `wakeForNotices` 会 `runTurn` 起一轮（`background-tasks.ts:196`）。
 */
function deliverToSession(sessionId: string, card: BoardCard, lang: string, model: ChatModelConfig): void {
  enqueueNotice(sessionId, {
    toolUseId: `board-closeout-${card.id}`,
    headline: `结项回流：#${card.seq} ${card.title}`,
    body: `${buildTaskBrief(card, { canRead: true })}\n\n${buildTrail(card, lang)}`,
    /*
     * `wake: true`：空闲时自动起一轮。**不发 wake 就只是躺在队列里等下一条用户消息带走**，
     * 而「结项后用户可能就关掉应用了」→ 又回到「经验没进记忆」的今天状态。
     */
    wake: true,
    model
  })
}

/* ══════════════════════ A：主进程自己做 ══════════════════════ */

type ResolvedModel = { adapter: 'anthropic' | 'openai' | 'responses'; providerId: string; baseURL: string; model: string }

/** 模型来源：**卡的来源会话 → 全局默认 → null**（与会话是否存在无关，只为拿一个「用哪个模型」的答案）。 */
function resolveModel(card: BoardCard): ResolvedModel | null {
  const sess = card.sessionId ? getSession(card.sessionId) : undefined
  const m = resolveModelRefOrNull(sess?.model) ?? resolveDefaultModel()
  if (!m || !m.providerId || !m.model) return null
  return m
}

/** A 路线模型要输出的形状。 */
interface DraftItem {
  /** 已有相近条目时带上它的 id，主进程走「更新」而不是「新增」。 */
  id?: string
  title: string
  body: string
}

/**
 * 解析 A 路线模型输出的 JSON：取首尾 `{}` 再 `JSON.parse`，**不做修复**。
 * 逐条校验（`title` 非空、`body` 非空），不合格只丢那一条。
 */
function parseDraftItems(text: string): DraftItem[] {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return []
  let raw: unknown
  try {
    raw = JSON.parse(text.slice(start, end + 1))
  } catch {
    return []
  }
  if (!raw || typeof raw !== 'object') return []
  const items = (raw as { items?: unknown }).items
  if (!Array.isArray(items)) return []
  const out: DraftItem[] = []
  for (const it of items) {
    if (!it || typeof it !== 'object') continue
    const o = it as Record<string, unknown>
    const title = typeof o.title === 'string' ? o.title.trim() : ''
    const body = typeof o.body === 'string' ? o.body.trim() : ''
    if (!title || !body) continue
    const id = typeof o.id === 'string' && o.id.trim() ? o.id.trim() : undefined
    out.push({ ...(id ? { id } : {}), title, body })
  }
  return out
}

/**
 * A 路线：一次性调用（**不带工具**）让模型产出记忆条目 JSON，主进程自己 `writeMemory`。
 *
 * 去重（见文件头第 2 层）：`writeMemory` 报 `duplicate` 时，带上它回执里的 id 再试一次「更新」——
 * 这正是 B 里模型会做的事（看到「请带这个 id 更新」就带 id），主进程代做一遍即可。
 */
async function reflowInProcess(card: BoardCard, model: ResolvedModel, root: string, lang: string): Promise<void> {
  const ctrl = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    ctrl.abort()
  }, TIMEOUT_MS)

  /* 现有索引塞进提示词：让模型知道「已有什么」，能给出 id 而不是硬新增（对应 B 里的 memory_read）。 */
  const existing = readExistingIndex(root)

  const cfg: StreamChatConfig = { adapter: model.adapter, providerId: model.providerId, baseURL: model.baseURL }
  let text = ''
  let fatal = ''
  try {
    for await (const ev of streamChat(cfg, {
      model: model.model,
      system:
        buildTaskBrief(card, { canRead: false }) +
        '\n\n## 输出格式\n只输出 JSON，不要围栏、不要解释：\n' +
        '{"items":[{"title":"一句话概括","body":"规则\\n原因：…\\n何时适用：…\\n> 来自结项 #N"}]}' +
        (existing ? `\n\n## 现有项目记忆索引（相近的就在 items 里带上它的 id）\n${existing}` : ''),
      messages: [{ role: 'user', content: buildTrail(card, lang) }],
      maxTokens: MAX_TOKENS,
      signal: ctrl.signal
    })) {
      if (ev.type === 'text_delta') text += ev.text
      else if (ev.type === 'error' && !fatal) fatal = `${ev.error.kind}: ${ev.error.message}`
    }
  } catch (e) {
    if (timedOut) console.warn(`[board] 结项回流(A)超时（卡 #${card.seq}），已放弃`)
    else console.warn(`[board] 结项回流(A)调用失败（卡 #${card.seq}）：${(e as Error)?.message ?? e}`)
    return
  } finally {
    clearTimeout(timer)
  }
  if (fatal) {
    console.warn(`[board] 结项回流(A)模型报错（卡 #${card.seq}）：${fatal}`)
    return
  }

  const items = parseDraftItems(text)
  if (!items.length) {
    console.warn(`[board] 结项回流(A)：模型输出解析不出条目（卡 #${card.seq}），回复：${text.slice(0, 200)}`)
    return
  }

  const scope: MemoryScope = { kind: 'project', root }
  for (const it of items) {
    writeOne(it, scope, card.seq)
  }
}

/** 现有项目记忆索引（一行一条），给 A 路线的模型做查重参考。取不到就返回空串。 */
function readExistingIndex(root: string): string {
  try {
    const r = readMemories({ kind: 'project', root })
    /* `unreadable` 时不知道盘上有什么，**不要**给模型一个空索引让它以为「什么都没有」。 */
    if (r.kind === 'unreadable') return ''
    if (!r.entries.length) return ''
    return r.entries.map((e) => `- ${e.id} [${e.type}] ${e.title}`).join('\n')
  } catch {
    return ''
  }
}

/**
 * 写一条，撞同标题时改走「更新」。
 *
 * `writeMemory` 的 `duplicate` 回执里带 `id=xxx`（`memory.ts:341`）。解析出来带 id 重试一次，
 * 就等价于 B 里模型「看到提示后带 id 更新」的行为。**只重试一次**：再撞就说明还有别的问题，
 * 记日志跳过，不递归。
 */
function writeOne(it: DraftItem, scope: MemoryScope, cardSeq: number): void {
  const body = it.body.includes('来自结项')
    ? it.body
    : `${it.body}\n\n> 来自结项 #${cardSeq}`
  const input = { type: 'feedback' as const, title: it.title, body }
  const r = writeMemory(input, it.id, scope)
  if (r.ok) return
  if (r.code === 'duplicate') {
    const m = /id=([a-z]_[0-9a-z]+)/i.exec(r.error)
    if (m) {
      const r2 = writeMemory(input, m[1], scope)
      if (r2.ok) return
      console.warn(`[board] 结项回流(A)：更新已有条目 ${m[1]} 失败：${r2.error}`)
      return
    }
  }
  console.warn(`[board] 结项回流(A)：写入失败（${it.title}）：${r.error}`)
}

/* ══════════════════════ 入口 ══════════════════════ */

/**
 * 结项落盘成功后调用（`board-ipc.ts` 的 `taskboard:closeout`）。
 *
 * 顺序：**B 优先**（会话还在就交回会话）→ **A 回退**（会话不在就主进程自己做）。
 *
 * 调用点是 IPC 层，**不在 `closeoutCard` 里**：`closeoutCard` 是纯领域写操作，不该知道
 * 「会话 / 模型 / 记忆」这些概念，方案也明确「不改 `closeoutCard`」。这与人指派成功后
 * `board-claim.ts` 调 `notifyBoardClaim` 是同一个形状。
 *
 * **不阻塞结项**：调用方 `void` 掉它、不 await——B 只是入队（同步、极快），A 是后台异步。
 *
 * @returns `'session'`（走了 B）| `'in-process'`（走了 A）| `null`（两条都不走），给判据断言用
 */
export function reflowCloseoutToMemory(card: BoardCard, lang = 'zh'): 'session' | 'in-process' | null {
  const closeout = card.closeout
  if (!closeout) return null

  const improve1 = memoryItems(closeout.improve1)
  const improve2 = memoryItems(closeout.improve2)
  /* 没经验可写 → 两条路都不走（省一次调用，也避免模型硬凑）。 */
  if (!improve1.length && !improve2.length) return null

  const root = projectRootOf(card)
  if (!root) {
    /* 项目没绑目录 → 没有项目记忆可写。不写到全局/角色（那是别人的地盘）。 */
    console.warn(`[board] 结项回流跳过（卡 #${card.seq}）：项目未绑定目录，没有项目记忆`)
    return null
  }

  const model: ChatModelConfig =
    resolveModelRefOrNull(getSession(card.sessionId ?? '')?.model) ??
    resolveDefaultModel() ?? { adapter: 'openai' as const, providerId: '', baseURL: '', model: '' }

  /* ── B：会话还在就交回会话 ── */
  const sid = liveSession(card)
  if (sid) {
    try {
      deliverToSession(sid, card, lang, model)
      return 'session'
    } catch (e) {
      /*
       * 投递失败（极少）**不直接放弃**：继续往下走 A，主进程自己写一遍。
       * 这比「静默丢掉这次回流」好——用户要的是经验进记忆，不是必须由会话写。
       */
      console.warn(`[board] 结项回流(B)投递失败（卡 #${card.seq}），改走主进程：${(e as Error)?.message ?? e}`)
    }
  }

  /* ── A：回退到主进程自己做 ── */
  const m = resolveModel(card)
  if (!m) {
    console.warn(`[board] 结项回流(A)跳过（卡 #${card.seq}）：没有可用模型`)
    return null
  }
  /* 不 await：结项已经成功，回流是后台附加值（内部各失败分支自会 warn）。 */
  void reflowInProcess(card, m, root, lang)
  return 'in-process'
}
