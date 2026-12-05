# 项目成员协作协议 · 唤醒时机 / 中途求助 / 静默结束

> 状态：**proposed（未落地）**。只出方案，不改任何源码。用户明确「这块晚点再做」。
> 调研时间：2026-12-04。基线：`merge/upstream-main-into-dev` 工作区。
> 取代检查：已在 `notes/proposed`、`notes/implemented`、`notes/rejected` 搜
> 「成员/协作/wake/report_to_me」，**无同主题旧 note**，无需取代。

---

## 0. 一句话结论

**最值得抄的是 Devin 的「coordinator 会被子代理唤醒 — 即使它在睡」+「需要输入」状态位，以及 LangGraph 的 `interrupt()` 挂起/续跑语义。**
而**不该**抄 A2A 的 `input-required` 全协议（我们不需要跨厂商门槛），也不必抄 AutoGen 的 `human_input_mode`（它是「人类何时可插话」的接收侧策略，不是「agent 何时求助」的发起侧动作）。

落到三个问题：

| | 结论 | 一句话理由 |
| --- | --- | --- |
| **Q1 唤醒时机** | 布尔拆成三态 `now` / `group` / `never` | 各家产品都把「谁先完成谁先报」与「等齐再汇总」当**两种可选策略**，不是一种 |
| **Q2 中途求助** | 新增 `ask_main`，但**必须先判定它是不是重复造轮子**——成员已有 `ask_user` 能暂停 | 见 §6，这是本方案最反直觉的一条 |
| **Q3 静默结束** | **做**，但不是「静默」，是「**延迟到下一轮一并说**」 | 各家都没有「静默发言」，但都有「只记录不打扰」的状态位 |

---

## 1. 为什么这样做

### 1.1 现状：三个工具都是「单向 + 终局」

| 工具 | 位置 | 能力 | 硬限制 |
| --- | --- | --- | --- |
| `read_main` | `members.ts:669` | 只读主对话 | **不能说话** |
| `report_to_main` | `members.ts:691` | 交回结论 | 注释明写「本轮结束时生效」→ **交回即结束，不能继续干活** |
| `reply_task` | `members.ts:718` | 先交回其中一项 | 只在「同时接多项、且该任务与其余无关」时用 |

唤醒结局按 `report_to_me` 分三路（`chat-members.ts:1147-1196`）：

| 设置 | 成员交付 | 唤醒主智能体 |
| --- | --- | --- |
| `true`，同组还有在做 | 成员以自己身份回复用户 | **推迟到同组最后一个**（`:1156` 的 `deferred`） |
| `true`，同组齐了 | 转通知交主智能体 | 醒 |
| `false` | 成员以自己身份回复用户 | **永不醒**（`:1170` 的 `kind:'report'`） |
| 任意 + **出错** | 不显示 | **一定醒**（`:1230` 附近的 `wake: status === 'failed'`） |

三个痛点都是这两个布尔/延迟语义的直接后果：`false` 不是「不阻塞」而是「永不唤醒」；`true` 在「几项互不相关」时被 `deferred` 压住，用户看到的就是「我无故安静」。

### 1.2 一条被忽略的既有事实（后面 §6 全靠它）

**成员会话现在就已经能暂停等用户。** `ask_user`（`tool-catalog.ts:51`）与 `exit_plan`（`:53`）**都没有
`member: false`**，成员会话的 `turnTools` 基础表里就有它们（`chat-turns.ts:675-690`）。
`member_send` 的工具描述也明写：「**成员工作中需要用户回答或批准时，会直接向用户提问、提交计划，不经过你**」（`members.ts:581`）。

**这意味着：「成员中途求人」这条通道，在「求用户」方向上已经存在且能用。**
缺的只有「求主智能体」这一个方向——而它为什么缺、该不该补，是本方案最需要小心的一处（§6）。

### 1.3 复用的是「机制」，不是「字段」

沿用仓库既有设施，**不新增第四种暂停表**：

| 复用 | 具体 | 为什么能用 |
| --- | --- | --- |
| 暂停原语 | `pendingAsk`（`chat-state.ts:27`）的 `Map<key, {resolve, turnId, sessionId}>` | 它已经是「发事件 → 存 resolve → 等答复 → 解 Promise」的标准形态 |
| 计时口径 | `timedWait()`（`chat-state.ts:90`） | 等用户的时间要从回合耗时里扣掉；新增的「等主智能体」同样该扣 |
| 中止清理 | `releasePending()`（`chat-state.ts:136`） | **必须把新表加进去**，否则中止的回合会永远挂在等主智能体上（这条最容易漏） |
| 唤醒主智能体 | `background-tasks.ts` 的 `pendingNotices` + `wakeForNotices` | 已有「把一段文本投递给会话并起一轮」的能力，不必另造唤起路径 |
| 通知去重 | `memberGroupsWaiting`（`chat-members.ts:147`） | 已是「哪些组还欠一次唤醒」的容器，三态改造应继续用它而非新开 |

---

## 2. 调研：各家怎么做（按用户三个问题逐家答）

> **可信度分级**：以下每条都标了出处。「查不到」的明确写查不到，**不用框架论文替代产品事实**。

### 2.1 Anthropic Claude Code（内置 subagent / Task 工具）

**① 谁能唤醒谁**：主 → 子派发为主，**子 → 主有一条窄通道**（`SendMessage`），但**不能抢占式打断**——
「a busy teammate or lead reads a message when its turn ends」。子代理启动时会收到 *Sibling roster*，
`main` 是合法收件人。所以严格说是「主→子：派发 + SendMessage 续跑；子→主：SendMessage 报告」，**双向但非抢占**。

**② 中途求助**：**不能边干边问**。子代理**拿不到 `AskUserQuestion`**（明确列在「The first filter removes these
tools」清单里）。现有替代是「交回 partial 结论 → 主代理用 SendMessage 续跑」。

**③ 并行汇报节奏**：background 子代理是「**谁先完成谁先发一条完成通知**」，不是一个等齐；
但 foreground subagent「**blocks the main conversation until complete**」，嵌套层默认也等齐（`parallel()` waits for all）。

出处：
- 子代理工具剔除清单 / 前后台 / 续跑： https://code.claude.com/docs/en/sub-agents
- `Agent` 工具行为（autonomously then returns final result）： https://code.claude.com/docs/en/tools-reference
- SDK 侧「subagents 无 AskUserQuestion」： https://code.claude.com/docs/en/agent-sdk/user-input
- `canUseTool` **会暂停执行**、`SubagentStop` 可 block 留住子代理： https://code.claude.com/docs/en/agent-sdk/hooks

**对我们的意义**：它把「子代理求用户」这条路**主动关掉了**，只留「交回 + 被续跑」。
我们的成员比 Claude Code 的子代理**更强**（有 `ask_user`），这点不要退化。

### 2.2 OpenAI Swarm / Agents SDK

**① 谁能唤醒谁**：`handoff` 是**单向一次性移交**，方向由源 agent 的 `handoffs` 配置决定；
**交回需要显式配一条反向 handoff**（官方 airline 示例里子 agent 都声明了 `transfer_to_triage`）。没有「返回上一层」原语。

**② 中途求助**：handoff **做不到**边干边问。能做到的是另一条原语 `Agent.as_tool()`——
把对方包成可调用工具，**调用方保留控制权、拿到返回值、继续自己这一轮**。
官方原文：`Agents as tools: expose an agent as a callable tool without a full handoff`。

**③ 并行**：靠语言原语（`asyncio.gather` / `Promise.all`），**SDK 无聚合器**；
单轮内多 tool call 默认并发（`max_function_tool_concurrency`）。

出处：
- Handoffs： https://openai.github.io/openai-agents-python/handoffs/
- Agents as tools（`as_tool` 保留控制权）： https://openai.github.io/openai-agents-python/tools/
- 编排与 asyncio.gather 并行： https://openai.github.io/openai-agents-python/multi_agent/
- Human-in-the-loop（`needs_approval` → `interruptions` → `RunState` 续跑）： https://openai.github.io/openai-agents-python/human_in_the_loop/

**对我们的意义**：`as_tool` 与我们「成员在后台跑、主智能体不等它」不是一回事；
但它的 **`needs_approval` + `RunState` 序列化续跑**是「暂停点必须可持久化」的第二个独立佐证（第一个是 LangGraph）。

### 2.3 微软 AutoGen

**① 谁能唤醒谁**：v0.2 由 `GroupChatManager` **独占选人权**，可用
`allowed_or_disallowed_speaker_transitions` 限定「只能被谁唤醒」。v0.4 拆成不同团队类：
`SelectorGroupChat` 用模型选（`selector_func` / `candidate_func` 可收窄候选），
`MagenticOneGroupChat` **只能由 orchestrator 派**（参与者之间不能互相拉人）。

**② 中途求助**：**团队层不能**——「Each participant agent only makes one step on each turn」，
它说话的那一刻就是它的 turn 结束。只能「在公开发言里夹带请求，由选人机制决定谁来接」。
**但 Core API 层能**：`BaseAgent.send_message()` 是原生 request/response
（「You can think of this as a function call between agents」）；`Broadcast` 则明确**不能**回传。

**③ 防刷屏**：结构上不可能抢话——**每轮恰一个发言者**（`select_speaker` 源码注释
「This method always returns a single speaker name.」）+ `allow_repeated_speaker=False`。

**关于 `human_input_mode` 三态（用户点名要对照的）**：**它不是我们要的三态**。
它是**接收侧策略**（「人什么时候被允许插话」），不是**发起侧动作**（「agent 何时求助」）：
- `ALWAYS` 每收一条消息都问人；`TERMINATE` 终止消息或连续自动回复超限时问；`NEVER` 不问。
- 官方定位原话：human-in-the-loop 「sits in front of the auto-reply components. It can **intercept the incoming messages**」。
- 它**不产生**「agent 主动请示上级」的语义，且 v0.4 已经把这个参数删掉了。

出处：
- Teams / 选人 / ExternalTermination： https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/teams.html
- Selector Group Chat（candidate_func 白名单）： https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/selector-group-chat.html
- Core 直接消息 request/response： https://microsoft.github.io/autogen/stable/user-guide/core-user-guide/framework/message-and-communication.html
- v0.2 Human-in-the-loop 三态原文： https://microsoft.github.io/autogen/0.2/docs/tutorial/human-in-the-loop/

### 2.4 CrewAI

**① 谁能唤醒谁**：hierarchical 是 **manager → worker 单向**。manager 通过
`DelegateWorkTool` / `AskQuestionTool` 派活与提问；**worker 手上没有这两个工具**（源码 `_update_manager_tools`
只给 manager 注入），所以**不能反向请求**，只能返回字符串结果。

**② 中途求助**：**没有**。`Ask question to coworker` 是「manager 问 worker」，方向是反的。

**③ 并行**：`async_execution=True` 是**窗口式**并行——一撞到下一个同步 task 就 barrier 收口；无运行时动态 fan-out。

出处：
- Collaboration（allow_delegation 与两个工具）： https://docs.crewai.com/en/concepts/collaboration
- Processes（hierarchical 必须给 manager_llm/manager_agent）： https://docs.crewai.com/en/concepts/processes
- 源码 `crew.py`（manager 工具注入方向）： https://github.com/crewAIInc/crewAI/blob/main/lib/crewai/src/crewai/crew.py

**对我们的意义**：CrewAI 是「层级单向」的**最保守参照**——它连「worker 问 manager」都没有。
我们如果做到 `ask_main`，就比 CrewAI 更进一步。

### 2.5 LangGraph（**Q2 最重要的参照**）

**① 谁能唤醒谁**：`langgraph-supervisor` 是 **supervisor → worker 单向**，worker 跑完沿**静态边自动回流**
（`add_edge(agent.name, supervisor_agent.name)`），不是 worker 主动请求。真双向要用 handoffs 模式
（每个 agent 各挂 `transfer_to_xxx` 返回 `Command(goto=..., graph=Command.PARENT)`）。

**② 中途求助 —— `interrupt()` 的确切语义（这是全篇最该抄的东西）**：

- 能暂停、能交权、能无限等：
  > "When an interrupt is triggered, LangGraph saves the graph state using its persistence layer and **waits indefinitely** until you resume execution."
- 恢复时 `Command(resume=...)` 的值**就是 `interrupt()` 的返回值**：
  > "you resume execution by re-invoking the graph using `Command`, which then **becomes the return value of the `interrupt()` call** from inside the node."
- **但节点体会从头重跑**（关键限制，抄的时候必须带上）：
  > "The node **restarts from the beginning of the node** where the `interrupt` was called when resumed, so any code before the `interrupt` runs again."
  > "Resume starts at that node. **Earlier nodes do not re-run**"（图状态是真恢复，只有当前节点重入）
- 必须同一 `thread_id`；且 **checkpointer 是前置条件**：
  > "To use `interrupt`, you need: 1. A **checkpointer** to persist the graph state 2. A **thread ID** in your config"

**③ 并行**：`Send` 做运行时 map-reduce（orchestrator-worker），靠 **reducer** 汇总；
`defer=True` **不是**「不回复只记录」，它是**调度时机**（推迟到图里无 pending task 才跑）——别被名字误导。

出处：
- Interrupts（三句原话都在此页）： https://docs.langchain.com/oss/python/langgraph/interrupts
- graph-api（resume 语义 / Send / Command / defer）： https://docs.langchain.com/oss/python/langgraph/graph-api
- supervisor 库源码（静态回流边）： https://github.com/langchain-ai/langgraph-supervisor-py

**对我们的意义（全篇最重要的一条）**：
`interrupt()` 与「结束任务再重派」的本质区别是——**它省掉了「上层重新决策派给谁」这一步**，
代价是**节点体重入**（`interrupt` 之前的代码会再跑一次，副作用必须幂等）。
我们如果要给成员做「暂停等主智能体 → 拿答复继续」，就必须回答同一个问题：
**恢复时成员的这一轮要不要重跑？** 见 §6.4。

### 2.6 A2A 协议（Agent2Agent）

**② 中途求助 —— 有，且是状态机的一等公民**：

> `TASK_STATE_INPUT_REQUIRED` — "Indicates that the agent requires additional user input to proceed. **This is an interrupted state.**"

规范正文：「Agents can request additional input **mid-processing** by transitioning a task to the `input-required` state.
The client continues the interaction by sending a new message with the same `taskId` and `contextId`」。
即**同一 taskId 原地续跑，不必新建任务**（terminal 之后才必须新建）。
流式在 interrupted 态即关流；push notification 的典型触发点正是 `input-required` / `auth-required`
——**「只在需要时响」是协议层的防刷屏依据**。

**① 谁能唤醒谁**：**不是对称双向**。核心模型是 client 发起 task；server 主动出站只在授权的 push webhook。

**③ 并行**：协议**不负责编排**，只给原语（`contextId` 下可开多个并行 Task，逐任务逐事件推送）；**没有聚合器**。

出处：
- 规范（Input Required State / TaskState）： https://a2a-protocol.org/latest/specification/
- Life of a Task（"asks for input as needed"）： https://a2a-protocol.org/latest/topics/life-of-a-task/
- Streaming & Async（interrupted 关流、push 触发点）： https://a2a-protocol.org/latest/topics/streaming-and-async/

**对我们的意义**：`interrupted` 与 `terminal` **分开**是这套设计的关键——
「等输入」不是「结束」。我们现在的 `report_to_main` 是 terminal（交回即结束），
所以每次求助都得重新派一次。这正是要改的地方。

### 2.7 产品侧：Cursor / Devin / Manus / Copilot / Codex

**Devin（最值得抄的一家）**

- **谁唤醒谁**：manager Devin 派子 Devin（每个独立 VM），**coordinator 被唤醒**：
  > "**Get notified when a child finishes or needs input** — the coordinator is **woken automatically, even if it is asleep**, so it doesn't poll and you don't have to prompt it to check"
- coordinator 还能 **Message child sessions**（给运行中的子会话发补充指令）。
- **子 agent 被禁止直接问用户**：`ask_user_question` "**always withheld from subagents**"。
- **防刷屏靠状态位不靠消息流**：All Bots 页面三态 **Needs you / Working / Done**，可按状态排序、只筛「需要你」；
  API 有 `blocked` 状态；桌面端「**一个会话一条** OS 通知」（"one notification per session rather than one per surface"）。
- 官方对多 agent 的口径很克制（值得引在方案里）：
  > "multi-agent systems work best today when **writes stay single-threaded**"
  > "The practical shape is **map-reduce-and-manage**"

出处：
- Advanced capabilities（coordinator 被自动唤醒）： https://docs.devin.ai/work-with-devin/advanced-capabilities
- CLI subagents（ask_user 被扣留、background 完成自动通知父）： https://docs.devin.ai/cli/subagents
- All Bots（Needs you/Working/Done）： https://docs.devin.ai/work-with-devin/bots/all-bots
- 多 agent 博客（单线程写、map-reduce-and-manage）： https://cognition.ai/blog/multi-agents-working

**Cursor（现 Grok Build）**

- **边干边答**：*"While waiting for your response, the agent continues reading files, making edits..."*；
  steering 消息「delivered at the agent's next tool call **instead of cutting off work mid-action**」。
- **agent 间可中途上报**：*"a subagent can report something early and keep going"*；消息分 `steer`/`queue`。
- **防刷屏有硬数字**（公开资料里少见）：单条 32k 字符、**agent → 主 agent 最多 16 条**、会话内合计 **64 条**。
- 官方博客把 *"Planners should wake up when their tasks complete"* 列在 **"What's next"**（即**尚未实现**）。

出处：
- Subagents（前台阻塞/后台立即返回、父只拿摘要）： https://docs.grok.com/build/agents-window/subagents
- Agent messaging（早报继续干、16/64 条预算）： https://docs.grok.com/build/features/agent-messaging
- Scaling agents（planner/worker 分层的踩坑记录）： https://cursor.com/blog/scaling-agents

**Manus**

- **Wide Research**（一个任务内、结果为合并产物）：*"a system-level mechanism for parallel processing, and a **protocol for agent-to-agent collaboration**"*；
  每个子 agent 是**完整 Manus 实例**，不是预设角色。
- **Parallel Tasks**（多个独立任务）：*"Each task has its own chat and its own result"*，主任务**按需点名查询**
  （官方提示词就是 *"tell me which ones are finished"*）——这是「**拉取而非推送**」的防刷屏做法。
- 明确：*"The main task cannot approve actions for another task"*。
- **注意**：网上流传的「Manus = planner/executor/verifier」**查不到官方出处**，不要引用。

出处：
- Wide Research 博客： https://manus.im/blog/introducing-wide-research
- Parallel Tasks 文档： https://manus.im/docs/features/parallel-tasks

**GitHub Copilot / OpenAI Codex**

- Copilot `/fleet`：主 agent 当 orchestrator、尽量并行；**steering 在「当前 tool call 结束后」才生效**；
  CLI 用 `/tasks` 列表**拉取式**看进度（已完成给一句 summary）。
- Codex：**明写「等齐才汇报」是默认行为**——*"**When many agents are running, Codex waits until all requested results are available**, then returns a consolidated response."*；
  但审批请求可以从**非活跃**子线程冒出并带来源标签。

出处：
- Copilot 委派与并行： https://docs.github.com/en/copilot/concepts/agent-capabilities/choosing-and-delegating-agent-work/delegating-and-parallelizing-work-with-agents
- Copilot agents 管理（steering 生效时机）： https://docs.github.com/en/copilot/concepts/agent-capabilities/choosing-and-delegating-agent-work/agent-management
- Codex subagents（等齐、非活跃线程审批）： https://learn.chatgpt.com/codex/subagents

### 2.8 跨产品共性（只列有出处支撑的）

1. **求助只允许出现在最靠近人的那一层**：Devin 扣留子 agent 的 `ask_user_question`；Manus 主任务不能替别的任务审批；
   Claude Code 子代理拿不到 `AskUserQuestion`。→ **我们反过来：成员能直接问用户（已实现），这比它们都强。**
2. **「边干边问」的标准实现是把答复挂在下一个安全边界，而不是打断**：Cursor「next tool call」、Copilot「after current tool call」、
   Codex「非活跃线程冒审批」。→ **我们的安全边界是「下一条消息/下一次工具调用」。**
3. **用状态位而非消息流表达「需要人/已完成」**：Devin 三态、Codex Active/Done、A2A push 只在 interrupted/terminal。
4. **「谁先完成谁先报」不是普遍做法**：Codex 明写等齐；Devin 有自动通知；Cursor 把它列在未实现。
   → **所以 Q1 的三态不是异想天开，而是把两种都做成可选项。**
5. **多家口径一致：多 agent 别并行乱写**（Cognition「writes stay single-threaded」）。

---

## 3. 考虑过哪些替代方案（汇总，及否掉原因）

> 分散在各节的「否掉」在这里集中，便于一次看全。每条都指回原节。

| # | 候选 | 否掉原因 | 详见 |
| --- | --- | --- | --- |
| 1 | **只加 `now`，保留布尔**（`report_to_me` + `wake_now` 两个字段） | 四种组合里有语义空洞（`report_to_me:false` + `wake_now:true` 自相矛盾），读代码要看两个字段才知道结果 | §4.3-A |
| 2 | **布尔 + 字符串混用**（`true\|false\|'now'`） | `if (v)` 对 `true` 与 `'now'` 都成立、对 `false` 与 `'never'` 都不成立，产生最难查的静默 bug | §4.3-B |
| 3 | **照抄 AutoGen 的 `human_input_mode` 三态** | 它是**接收侧**策略（人何时可插话），不是**发起侧**动作（agent 何时求助）。抄过来会得到「成员每步都问」的反效果 | §4.3-C / §2.3 |
| 4 | **复用 `pendingAsk` 表存「等主智能体」** | 三处语义不同：键（`genId('ask')`）、resolve 签名（`string[]` vs 一段自然语言指令）、IPC 入口（`chat.ts:465` 按 `pendingAsk.get` 处理）。混用会让界面无法区分该弹哪种卡 | §6.6 / §6.3-① |
| 5 | **`ask_main` 走 `report_to_main` 的通道** | 那是 **terminal**（交回即结束），正是要解决的问题；用它等于没做 | §6.6 |
| 6 | **成员直接 `member_send` 给兄弟成员（候选 C）** | 无终止条件，A→B→A 调用环；AutoGen 专门提供 transitions 限制、CrewAI 把「Delegation Loops」列为坑。**注意：工具层其实已经放开了**（`create_member`/`member_send` 缺 `member:false`），见 §6.5 | §6.5 / §6.6 |
| 7 | **照搬 LangGraph 的 `interrupt()`（恢复时重跑节点）** | 我们的暂停发生在**单个工具调用内部**，不是「节点中间」，恢复时只需重入那一个工具。付重入副作用的代价没有必要 | §6.4 |
| 8 | **「唤醒后无事就 `return` 空回复」实现静默** | 会留下空 assistant 消息（压缩/回滚/索引都要处理），界面上「头像闪一下什么都没有」。正确做法是记进 notices 边车 | §5.4 |
| 9 | **保持现状（候选 B：停下交回、重新派）** | 痛点 1 完全没解决，每次求助都丢上下文并重付一轮调度成本 | §6.2 |
| 10 | **抄 A2A 全套协议** | 它是跨厂商互操作协议（Agent Card / JSON-RPC / webhook），我们只需要在自己的进程内表达「等输入」。**但它的 `interrupted vs terminal` 区分值得抄**，这一条保留了 | §2.6 |

---

## 4. Q1：唤醒时机从布尔拆成三态

### 4.1 结论

`member_send` 的 `report_to_me: boolean` → **`wake: 'now' | 'group' | 'never'`**：

| 取值 | 语义 | 对应旧值 |
| --- | --- | --- |
| `now` | **这项一交差就唤醒我**（不等同组其余项） | **无**（旧 true 只有在「同组只剩它」时才醒） |
| `group` | 等同组齐了再唤醒一次（合并汇总） | 旧 `true` |
| `never` | 不唤醒我；成员以自己身份回复用户 | 旧 `false` |

**保留 `report_to_me` 作为兼容入参**：`true → 'group'`、`false → 'never'`，缺省 `'never'`（与现默认一致）。
这样旧会话、旧提示词、已派出的在途任务全部不用改。

### 4.2 为什么是这三个值，而不是两个或四个

- **必须有 `now`**：这是用户痛点 2 的直接解法。旧 `true` 在「几项互不相关」时被 `deferred` 压住（`chat-members.ts:1156`），
  用户看到的是「界面做完了、主进程还在做，你就没动静」。
- **必须保留 `group`**：Codex 明写等齐是合法默认（合并型任务需要全量才能汇总）。
  删掉它会把「合起来说」的场景变成 N 次播报。
- **必须保留 `never`**：成员以自己的身份回复用户是现有产品语义（Deva 的头像名字直接出镜），不是失败态。
- **不加第四个 `'silent'`**：Q3 的静默是**一次唤醒之后的行为**，不是派发时的模式。混在同一个枚举里，
  等于让「派发时」决定「事后要不要说话」，那时根本还不知道会不会有话说。→ 见 §4。

### 4.3 否掉的方案

**否掉 A：只加 `now` 而保留布尔（`report_to_me` + `wake_now`）**。
两个布尔 → 四种组合里有语义空洞（`report_to_me:false` + `wake_now:true` 自相矛盾），
且读代码的人必须同时看两个字段才能知道会发生什么。三态枚举一个字段说清。

**否掉 B：`report_to_me: true|false|'now'`（布尔 + 一个字符串）**。
类型上 `true === 'now'` 但 `false !== 'never'`，JS 里 `if (v)` 会把两者都当真——这是最难查的那类 bug。

**否掉 C（重要）：照抄 AutoGen 的 `human_input_mode` 三态**。
理由见 §2.3：它是**接收侧**策略（人何时可插话），不是**发起侧**动作（agent 何时求助）。
抄过来会得到「成员每步都问主智能体」这种**反效果**——那正是用户抱怨的「频繁插话」。

---

## 5. Q3：静默结束

### 5.1 结论：做，但**改名叫「延迟汇报」而不是「静默结束」**

机制：
1. 主智能体被 `now` 唤醒后，先读同一轮的成员状态；
2. 若**同组仍有在做**、且这次唤醒没有「必须由我裁决」的内容（无求助、无失败），
   则这一轮**不回复用户**，只把结论记进 notices，并**缩短**成「这些成员已交差」的一条待处理项；
3. 下一轮（无论是用户开口、还是同组另一个成员交差触发）再一并说。

**为什么必须叫「延迟」而非「静默」**：静默 = 永久不说，那和 `never` 没区别；
延迟 = 「现在不说，等有话说时一起说」，用户最终一定看得到。

### 5.2 各家有没有类似机制

- **没有一家做「静默发言」**。共同做法是**用状态位而不是发言**表达中间进展：
  Devin 的 `Needs you / Working / Done`、Codex 的 `Active / Done` 只读列表、Manus 的「每任务各自结果、主任务按需拉取」。
- **最接近「延迟」的是 Manus 的拉取式**：「主任务按需点名查询」= 不主动播报，等用户/主任务来问。
- **Cursor 给了硬预算**（agent→主 agent 最多 16 条、会话内 64 条）——用**数量上限**而非静默来防刷屏。
- A2A 用「**只在 interrupted / terminal 才 push**」——即「只在真的有事时才响」。

出处同 §2.7。

### 5.3 不静默的代价（用户明确要求写清）

若 Q1 选 `now` 却不做延迟汇报：
- 3 个成员 → 3 次唤醒 → 主智能体 3 次发言。而它每次其实都只有一句话可说（「XX 做完了」），
  这在界面上就是**我连续插三段话**，比现在的「一次不说」更糟。
- 更糟的是**语义稀释**：真正需要裁决的那一轮（有成员求助）会被夹在两条「XX 完成」之间，用户分不出轻重。

**所以 Q1 与 Q3 必须同时做**：`now` 不加延迟汇报 = 从「太安静」直接跳到「太吵」。

### 5.4 否掉的方案

**否掉：「唤醒后若无事就 `return` 空回复」**。
空回复会在 `chat-store` 留下一条空 assistant 消息，压缩/回滚/索引都要处理它；
且界面会出现「一个头像闪了一下什么都没有」。正确做法是**回复内容记进 notices 边车**（已有机制），
本轮不产出 assistant 消息。

---

## 6. Q2：成员中途求助（全篇最难的一处）

### 6.1 先回答一个可能推翻整个需求的问题

**成员现在就能「求人」，只是求的是用户。** 依据：
- `ask_user`（`tool-catalog.ts:51`）、`exit_plan`（`:53`）**都没有 `member: false`**，成员工具表里有；
- `member_send` 的描述已明写「成员工作中需要用户回答或批准时，**会直接向用户提问、提交计划，不经过你**」（`members.ts:581`）；
- 成员停下等用户时，主对话**能看到**：`member_status` 会报「在等用户回答问题 / 在等用户批准计划」
  （`chat-members.ts:809-818`），且 `notifyPending` 会把通知**路由到主对话**（`chat-state.ts:273` 的 `parentId ?? sessionId`）。

**所以用户痛点 1「成员中间遇到问题想找主会话分配其他成员都不行」的准确含义不是「不能求助」，
而是「求助的对象不对」**：成员能问用户，但**不能问主智能体**。而它真正需要的往往不是用户的决定，
是「让主智能体再去派别人 / 改一下范围 / 告诉我某个事实」——这属于**主智能体的职责**，问用户是**升级错了人**。

**这一条必须先让用户确认**（§8-N1），因为若他其实想要的是「成员别来烦我、自己找主智能体」，
那方案就是加 `ask_main`；若他想要的是「成员有问题直接问我」，那**已经有了，不用做**。

### 6.2 三个候选

| | 做法 | 可行性 | 主要代价 |
| --- | --- | --- | --- |
| **A** | 新增 `ask_main`：成员调 → 主智能体被唤醒 → 回复后成员**继续干活** | 需新建一条「等主智能体」的暂停表 + 主智能体侧的回复通道 | 暂停状态机冲突（§6.3）、恢复语义（§6.4） |
| **B** | 保持现状（停下交回、重新派） | 零成本 | 痛点 1 完全没解决；每次求助都丢上下文 |
| **C** | 成员直接 `member_send` 给兄弟成员（跳过主智能体） | **工具层几乎免费**（见 §6.5 的意外发现） | 绕过主智能体的调度权，可能死锁/互相等 |

### 6.3 暂停状态机的冲突（用户点名要查清的技术难点）

**先给结论：不会冲突，但不能简单塞进 `pendingAsk`。** 三条理由：

**① 键空间天然隔离。** `pendingAsk` 的键是 `genId('ask')`、`pendingPlan` 是 `genId('plan')`；
新增的应是 `genId('askmain')`，形成独立的 `pendingAskMain` 表。**不能复用 `pendingAsk`**，因为：
- `pendingAsk` 的 resolve 签名是 `(answers: string[] | null)`，语义是「回答一组问题」；
- 「等主智能体」要传的是**一段自然语言指令**（可能含「别做这个了，改派给 X」），不是表单答案；
- 且 `chat.ts:465` 的 IPC 入口按 `pendingAsk.get(payload.key)` 处理，混用会让界面无法区分该弹哪种卡。

**② 真正的冲突在「同一成员同时等两个人」。** 若成员先 `ask_user` 等用户，同时又要 `ask_main`，就有两个
未决表同时含同一 `sessionId`。现有 `releasePending()` 按 `turnId` 清理，**能正确解开两者**（只要新表也加进那个循环，
见 §6.6）。但**业务上不该允许**：一个成员同一时刻**只能挂起在一处**。
→ 判据：`ask_main` 入口先查「本会话是否已有未决的 ask/plan/mount/dispatch」，有则**直接返回失败**，
让模型看到「你已经在等用户了，先等那个」。这与 `board-claim` 的做法同构（先查再拒，不猜）。

**③ 与新机制 `req-proposal` 不冲突。** `main/services/req-proposal.ts:14` 已明写
「**不进 `pendingAsk` / `pendingPlan`**……这几张卡是『可选确认』，不阻塞本轮继续跑」。
`ask_main` 是**阻塞**语义，与它们天然分开。

### 6.4 恢复语义：成员的这一轮要不要重跑？（抄 LangGraph 时必须回答的）

LangGraph 的 `interrupt()` 明写「**重启整个节点，`interrupt` 之前的代码会再跑一次**」，
所以它的副作用必须幂等。**我们不要这个代价。**

**我们的做法：把「等主智能体」做成一次普通工具调用，而不是一次中断。**

```
成员调 ask_main(question)
  → 记进 pendingAskMain，emit 事件给主对话
  → 主智能体（可能在本轮或下一轮）用 ask_main_reply(key, answer) 回复
  → resolve 把 answer 作为 ask_main 这个工具的返回值返回
  → 成员的 agent-loop 从「工具结果回灌」处继续 —— 与任何一次普通工具调用完全相同
```

**为什么这样就不需要重跑**：现有 agent-loop 的工具调用模型本来就是「调用 → 等结果 → 把结果当 tool_result 拼进
messages → 继续下一步」。`pendingAsk` 的 `ask_user` 走的正是这条路（`agent-loop.ts:328` 把 Promise 挂进 Map，
下一步拿到 `answers` 继续循环）。**暂停发生在工具调用内部，而不在「节点中间」**，所以恢复时天然只重入那一个工具，
不会重跑之前的步骤。→ **我们比 LangGraph 更省，因为我们没有「节点」这个概念，只有「步」。**

代价（必须写清）：
- 这意味着 `ask_main` **不能**帮助成员「边干边问」到打断的程度——主智能体的答复只能在下一次工具边界被读到
  （与 Cursor「delivered at the agent's next tool call」同构）。**这是可接受的**，且与各家一致。
- 回合耗时统计：等主智能体的时间要按 `timedWait()` 扣掉（`chat-state.ts:90`）。

### 6.5 一个意外发现：候选 C 在工具层几乎已存在（但是个坑）

`create_member`（`tool-catalog.ts:139`）与 `member_send`（`:140`）只标了 `subagent: false`，
**没有标 `member: false`**。而成员过滤是 `!MEMBER_EXCLUDED.has(name)` 且 `MEMBER_EXCLUDED = namesWhere(t => t.member === false)`
（`:173`）——所以**成员会话现在就能拿到 `create_member` 和 `member_send`**，只是
`chat-turns.ts:691` 的 `isMember` 分支把 `mainTurnMemberTools()` 排除在显式列表之外，看起来像「没给」。

**这是既有行为，且与本方案无关，但它决定了候选 C 的成本评估**：
- 候选 C 在工具层「免费」，但**语义上危险**——真放开会允许成员互相派活，形成调用环（A 派 B、B 派 A），
  没有终止条件。AutoGen 明确为此提供 `allowed_or_disallowed_speaker_transitions`，
  CrewAI 专门列了「Delegation Loops」这个坑并建议给 specialist 设 `allow_delegation=False`。
- **本方案不建议放开**。若将来要放开，必须先回答「环怎么断、谁有权终止」。
- **但这条本身值得单独立项核实**：到底是「有意允许」还是「漏标 `member:false`」？
  若是后者，是一个**待修的真 bug**（成员能建成员），但不属于本方案范围 → §8-N5。

### 6.6 否掉的方案

**否掉：复用 `pendingAsk` 表**（键、resolve 签名、IPC 入口三处语义都不同，混用会互相顶）。
**否掉：让 `ask_main` 走 `report_to_main` 的通道**（那是 terminal：交回即结束，正是要解决的问题）。
**否掉：给成员开 `member_send`（候选 C）**（无终止条件，环风险；见 §6.5）。
**否掉：照搬 LangGraph 的 interrupt（重跑节点）**（我们只需重入单个工具，没必要付重入副作用的代价）。

### 6.7 `ask_main` 必须有的硬限制

1. **一轮只许问一次**：同一成员回合内第二次调用 `ask_main` **直接返回失败**并说明理由，
   防止「一直问、把主智能体当聊天对象」。（对应 Cursor 的 16 条预算、A2A 的「只在需要时才响」。）
2. **必须带「为什么非问不可」**：入参含 `why`（一句话），因为主智能体每次被唤醒都要**决定要不要打断用户**。
3. **主智能体的回复不是授权**：`ask_main_reply` 只能给「话」，**不能**代替用户批准黑名单内的事
   （取消列、草稿转正、删卡）。这些的授权时刻仍只在界面上（沿用既有 `requireHuman`）。

---

## 7. 改动清单（精确到函数，不含代码）

| # | 文件 | 函数 / 位置 | 作用 |
| --- | --- | --- | --- |
| 1 | `main/services/chat-state.ts` | 新增 `pendingAskMain: Map<key,{resolve,turnId,sessionId,askedAt}>` | 「等主智能体」的暂停表，独立于 `pendingAsk` |
| 2 | `main/services/chat-state.ts` | `releasePending()` | **必须加进清理循环**，否则中止的回合永远挂着 |
| 3 | `main/services/members.ts` | 新增 `askMainTool()` / `buildAskMainReplyTool()` | 成员侧求助工具 + 主智能体侧回复工具 |
| 4 | `main/services/members.ts` | `memberSendTool()` 的 `report_to_me` → `wake` 三态 | Q1；保留旧布尔作兼容映射 |
| 5 | `main/services/tool-catalog.ts` | `member_send` 参数改 `wake`；`ask_main` 登记（`member:true` 侧，主智能体侧 `member:false`） | 工具登记唯一入口 |
| 6 | `main/services/chat-turns.ts` | `:691` 的 `isMember` 分支加 `askMainTool()` | 成员工具表装配 |
| 7 | `main/services/chat-turns.ts` | 主对话分支加 `buildAskMainReplyTool()` | 主智能体才能回复 |
| 8 | `main/services/chat-members.ts` | `conclusionPlan()`（`:1147` 附近）的 `groups`/`deferred` 逻辑 | 按 `wake: 'now'` 跳过 `deferred` 压制 |
| 9 | `main/services/chat-members.ts` | 同函数 `!wake && !deferred` 分支 | Q3：延迟汇报时**产 notice 而非空回复** |
| 10 | `main/services/chat-members.ts` | `memberGroupsWaiting`（`:147`） | 三态下改为按 `wake` 分类计数 |
| 11 | `main/services/agent-loop.ts` | 新增 `askMain()`（对照 `:328` 的 `askUser`） | 发事件 + 挂 Promise，走 `timedWait` |
| 12 | `main/services/chat.ts` | 新增 IPC `chat:resolve-ask-main` | 主智能体侧的回复入口（对照 `:465` 的 `chat:answer-ask`） |
| 13 | `main/services/chat-members.ts` | `memberStatus()`（`:809`） | 加「在等主智能体」状态行 |
| 14 | `shared/chat-protocol.ts` | `ChatStreamEvent` 加 `ask_main` 事件 | 四方共用；**手机端需同步**（见 §10 风险 4） |
| 15 | `main/services/req-proposal.ts` | 无需改（`ask_main` 是阻塞语义，与它分离） | 已明确不复用，保持 |

---

## 8. 需要用户拍板

| # | 事项 | 为什么必须先问 | 默认倾向 |
| --- | --- | --- | --- |
| **N1** | 痛点 1 的准确含义：要「成员问主智能体」还是「成员问用户」？ | 后者**已经实现了**（§6.1）。若理解错，整个 Q2 白做 | 前者（加 `ask_main`） |
| **N2** | `wake` 三态的默认值 | 影响所有新派任务的行为 | 缺省 `'never'`（与现默认一致，不改变现状） |
| **N3** | Q3 延迟汇报：主智能体被唤醒后**不说话**，只在下一轮一并说——能否接受 | 这是「我有时会安静一下」的**主动设计**，与用户「讨厌无故安静」的偏好**直接冲突**。必须他点头 | 做，但每次延迟都记进 notices，用户随时能看到 |
| **N4** | `ask_main` 一轮只许一次 | 防「把主智能体当聊天对象」 | 一次 |
| **N5** | `create_member`/`member_send` 没标 `member:false` 是**有意还是漏标** | 若是漏标，是真 bug（成员能建成员）；但修它超出本方案 | 当作 bug 单独处理，不在本方案内放开候选 C |

---

## 9. 后果

### 换来什么
- `now` 三态直接解掉「成员做完你没动静」；且 `group` 保留，合并场景不变差。
- `ask_main` 让成员不必「停下交回、重新派一次」就能拿到主智能体的调度决定，**省掉一整轮重派与上下文重建**。
- 延迟汇报把「3 个成员 3 次播报」压成「最多一次实质发言」。

### 牺牲什么
- **多一个暂停表 + 一套 IPC**：`pendingAskMain` 与 `chat:resolve-ask-main`，是纯粹的复杂度增加。
- **延迟汇报会让用户在时间上感觉「我又安静了」**——这是主动选择，靠 notices 可查来弥补（N3）。
- `ask_main` 的答复只能在下一次工具边界读到，**做不到真正打断**（与 Cursor/Copilot 一致，但用户需知道这个上限）。

### 留下的债
1. `report_to_me` 与 `wake` 长期并存（兼容映射），提示词里两种说法都会出现，容易漂；
2. 成员同一时刻只能挂起一处（§6.3-②）是**运行时拒绝**而非编译期约束，靠约定；
3. 候选 C 的工具层隐患（§6.5）仍未闭合，只是本方案决定「先不放开」。

---

## 10. 风险

1. **`releasePending()` 漏加新表** → 中止/退出时成员永远挂在等主智能体上，回合收尾不到、磁盘不落盘。
   → 验证见 §11 第 3 条。
2. **`deferred` 与 `now` 的相互作用**：现有 `deferred` 只看 `d.reportToMe` 与 `d.group`。
   改成三态后若只改一半（例如 `now` 仍被 `memberGroupsWaiting` 计入），`now` 会表现得像 `group`。
   → 必须**同一次**改 `conclusionPlan()` 与 `memberGroupsWaiting`。
3. **主智能体被 `now` 唤醒时正在跑另一轮 —— 已查实，不会冲突**。
   `wakeForNotices()`（`background-tasks.ts:127`）的注释明写：
   「**会话忙时什么都不做**：回合会在下一步带上通知、结束时再调本函数；手动压缩 / 回滚结束时同样会再调一次。」
   所以「`now` 被唤醒」的实现方式就是**往 `pendingNotices` 里塞一条 `wake:true`**：
   空闲 → 立刻起一轮；忙 → 并入正在跑的那一轮（下一步带上），不另起轮、不丢。
   这正好复用既有设施，**不需要新造轮次调度**。
   （仍有细节要落地时确认：`notice.wake` 的判定在 `:146`，且与 `flushBoardComments` 有「合并成一轮」的约定 `:133-143`，
   改 `wake` 三态时别破坏这条——它是用户 2026-11-29 拍过的板。）
4. **`chat-protocol.ts` 加事件 = 四方改动 —— 影响面已缩小**。
   `shared/AGENTS.md` 要求先 grep 全部消费方。实测 **`mobile/` 不消费 `ask_user` / `plan_review` 这类事件**
   （`grep -rn "ask_user\|plan_review" mobile/` 零命中），所以加 `ask_main` 事件的改动面是
   `main/` + `renderer/` + `shared/` 三处，**手机端无需同步**。
5. **`ask_main` 被滥用成「每一步都问」**：靠「一轮一次」+ `why` 必填缓解，但模型仍可能反复触发。

---

## 11. 怎么验证

| 要证明的事 | 验证方式 | 判定 |
| --- | --- | --- |
| Q1 `now` 不被同组压住 | 同一轮派 2 个成员，1 个 `now`、1 个 `group`；让 `now` 那个先完成 | 主智能体**立刻**被唤醒一次；另一个完成后再唤一次 |
| Q1 `group` 行为不变 | 同一轮派 2 个都 `group`，一先一后完成 | **只在第二个完成时**唤醒一次（与现在一致） |
| Q1 `never` 不变 | 派 1 个 `never`，正常完成 | 成员以自己身份回复，主智能体**零唤醒** |
| `releasePending` 覆盖新表 | 成员调 `ask_main` 后，用户点「停止」/退出应用 | `pendingAskMain` 被清空，成员回合正常收尾并落盘 |
| Q2 不重跑前序步骤 | 成员先读文件（产生 tool_use）→ 调 `ask_main` → 主智能体答复 | 恢复后**不重复**读文件（看 messages 里没有第二次同 id 的 tool_use） |
| Q2 不越过人类授权 | 成员 `ask_main` 问「能不能取消这张卡」，主智能体答「可以」 | 卡**仍然不能**被 AI 取消（`requireHuman` 仍拦） |
| Q3 延迟汇报不产生空消息 | 触发一次「无事可说」的唤醒 | `messages` 里**没有**空 assistant 条目；notices 边车里多一条 |
| 兼容映射 | 旧会话仍传 `report_to_me: true` | 行为等同 `wake:'group'`，不报错 |
| 提示词不漂 | `grep -n "report_to_me" main/services/members.ts` | 只剩「兼容」说明，不再作为主推参数 |

---

## 12. 分期

- **P1（最小止痛）**：`wake` 三态 + `now` 绕过 `deferred`。**不加任何新暂停表**。
  验收：§11 前三行。这一步就能解掉用户痛点 2，且风险最低。
- **P2（求助）**：`ask_main` + `pendingAskMain` + `chat:resolve-ask-main` + 「一轮一次」限制。
  验收：§11 第 4-6 行。
- **P3（延迟汇报）**：Q3。**依赖 N3 拍板**，因为它主动选择「有时安静」。
- **P4（另行处理）**：§6.5 的 `member:false` 漏标核实（不属于本方案）。

---

## 13. 一页速览

```
最值得抄：Devin「coordinator 被子代理唤醒，即使它在睡」+ 状态位（Needs you/Working/Done）
次值得抄：LangGraph interrupt()「挂起不等于结束」——但不要它的重跑代价，我们只重入单个工具
别抄：A2A 全套（我们不需要跨厂商）、AutoGen human_input_mode（那是接收侧策略，不是求助）

Q1 唤醒：boolean → 'now'|'group'|'never'，保留 report_to_me 兼容映射
Q2 求助：加 ask_main；但先问用户——成员已经能 ask_user 求用户了，缺的是求主智能体
Q3 静默：不叫静默，叫「延迟汇报」；不回复 + 记 notice，下一轮一并说

四条铁律：
  · 不塞进 pendingAsk（键/签名/IPC 三处语义不同）
  · 新表必须加进 releasePending()
  · conclusionPlan 与 memberGroupsWaiting 必须同一次改
  · 主智能体的答复不是授权，黑名单仍由界面把关

最大的风险：ask_main 的「不重跑」结论成立，前提是它被实现成【一次普通工具调用】而不是中断
```

---

## 14. 已核实 / 仍未核实

### 已核实（每条都有行号或 URL）
- 三工具位置与限制：`members.ts:669 / :691 / :718`
- 唤醒三路与 `deferred`：`chat-members.ts:1147-1196`；`memberGroupsWaiting: :147`
- 成员**有** `ask_user`/`exit_plan`：`tool-catalog.ts:51,53` 无 `member:false`；装配在 `chat-turns.ts:675-690`
- `member_send` 描述已写「成员直接向用户提问」：`members.ts:581`
- 成员等待状态可见：`chat-members.ts:809-818`；`notifyPending` 路由到主对话：`chat-state.ts:273`
- `pendingAsk` 结构与 `timedWait`：`chat-state.ts:27 / :90 / :136`
- `ask_user` 工具循环挂 Promise：`agent-loop.ts:328`
- `req-proposal` 明确不进暂停表：`req-proposal.ts:14`
- `create_member`/`member_send` 缺 `member:false`：`tool-catalog.ts:139,140` + `:173`

### 仍未核实
- ~~`report_to_me` 在提示词里的全部出现处~~ → **已查实，比预估多**：`grep -rn "report_to_me\|reportToMe" main/ renderer/src/ shared/`
  共 **34 处，分布在 5 个文件**：`main/services/chat-members.ts`、`main/services/chat-prompts.ts`、
  `main/services/chat-task-handoff.ts`、`main/services/members.ts`、**`shared/chat-protocol.ts`**。
  → **`shared/chat-protocol.ts` 里也有，但只是注释**（`:122` 描述 `MemberProgress` 的语义：
  「同一主轮派出、report_to_me 的进度」），**不是字段**。所以改动面是：
  4 个 `main/` 文件（真的读/写这个参数）+ 1 处协议注释（改措辞，不改类型）。
  仍必须同一次改完，否则会出现「新参数传了、旧字段还在读」的半崩溃状态。
  这是 P1 的**最大工作量项**，不是一行改动。
- `chat-members.ts` 里 `!wake && !deferred` 分支（`:1170`）与 Q3「延迟汇报」的**确切接缝**：
  现在它返回 `kind:'report'`（成员身份直接回复用户），Q3 要的是「主智能体有话时延迟说」，
  这两件事在不同分支上，落地时需确认不会互相吃掉。

**已核实并关闭的（原列在此处，现给出结论）**：
- ~~`mobile/` 是否消费 `ask_user` 类事件~~ → **不消费**（`grep -rn "ask_user\|plan_review" mobile/` 零命中），
  加 `ask_main` 事件只影响 `main/` + `renderer/` + `shared/`。
- ~~主智能体忙时被 `now` 唤醒的调度~~ → **不冲突**：`wakeForNotices`（`background-tasks.ts:127`）
  明写「会话忙时什么都不做，回合会在下一步带上通知」；`now` 只需塞 `pendingNotices` 带 `wake:true`，复用既有队列。