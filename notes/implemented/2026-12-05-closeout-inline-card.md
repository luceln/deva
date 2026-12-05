# 结项改走会话内嵌卡 reqcloseout（取代旧的「全屏结项屏 + 主进程自拼请求」）

> 状态：已落地（`main/services/tools.ts` 的 `board_propose_closeout` + `req-resolve.ts` 的 `resolveCloseout` + `renderer/redesign/ReqCloseoutCard.tsx`）
> 日期：2026-12-05
> 取代检查：见文末「取代检查」一节 —— **完全取代** [结项候选 · AI 生成方案](../archived/2026-12-04-closeout-ai-candidates.md)（旧 note 已移入 `archived/`，正文一字未改，仅加了一行头部说明）。

---

## 为什么这样做

一句话：**旧方案（结项 = 全屏页 + 主进程自拼一次 `streamChat` 调模型）从头到尾就没在真机跑通过，且方向本身就是错的——它把「让模型产出一段内容」做成了会话之外的第二套模型调用。结项必须走会话 `runTurn`，与聊天同一条调用路径。**

### 旧方案错在哪（三条，都已实证）

1. **自拼请求报文对不上网关，必 400。** 旧 `board-closeout-ai.ts` 自己构造 messages/system、手搓 `streamChat`，缺 `sessionId` / `cache` / `effort` / tools / agent-loop 全套。同 provider（`deepseek-v4.1-flash`）下，**会话 2.1 秒秒回、自拼 400**，是铁证。
2. **调 `max_tokens` 是找错主因、白费工夫。** 一度以为是 4096 截断，改成 8192、改成不传，全都 400。核实 `autoOutputBudget`（`shared/context.ts:150`）：openai 协议**本就不传** max_tokens，而会话仍秒回——说明 400 的真因不在长度，在报文形状/缺失字段。
3. **之前那次「验收通过」是假通过。** `ACCEPTANCE-closeout-ai.md:17` 原文写的是「结项屏打开、**降级**、四组填写、确认入库」——**AI 候选一次都没成功，是人工手填的**。主链从未真机验通过。

### 方向为什么必须是会话

用户第三次发火的原话：「**我说多少遍使用会话，复用会话的模型调用？？？？？结果还给我自己构建请求。直接开新会话得了，没有就开新会话，已有会话发送到已有会话，让他们进行结项调用和记忆，之前的方案作废**」。

仓库里早就有正确机制，只是结项候选这一处绕开了它：`board-closeout-memory.ts:184` 的 `deliverToSession` → `enqueueNotice(sessionId, {headline, body, wake:true, model})` → `wakeForNotices` → `runTurn`（`chat-turns.ts:432`）起真实回合。**记忆回流本来就走会话，只有结项候选在自拼。**

### 为什么做成「会话内嵌卡」而不是别的

看板已有的五张「AI 提议 → 人确认」内嵌卡（`reqcard` / `reqdraft` / `reqdecision` / `reqmove` / `reqadvance`）已经跑通了「AI 在会话里调工具 → 产出提议种子 → 渲染成 `DisplayBlock` → 人确认 → `req-resolve.ts` 写板」这条链。**结项照第 6 张卡 `reqcloseout` 同构即可，不新增任何机制。** 这也直接满足了用户的另一条硬要求：

> 「结项不应该是单独页面操作……跟看板其他 tab 一样，是在会话里面聊，使用会话中内嵌的相关卡片或者提问，最后写入看板的结项页面。」

## 考虑过哪些替代方案（及否掉原因）

| 方案 | 否掉原因 |
| --- | --- |
| **保留旧「全屏结项屏 + 主进程自拼请求」，只修报文（补 sessionId/cache/effort）** | ❌ 方向错。补字段等于继续维护第二套模型调用，与「复用会话」直接冲突；且缺 tools/agent-loop，AI 读不到卡留痕的实时上下文。已在 2026-12-05 全部回滚删除。 |
| **抽一个公共 `model-call.ts`，让结项和别的一次性调用共用** | ❌ 试过（提交 `7b58af4`），用户判「同样是自拼」，一并回滚（`git reset --mixed`）。公共封装治标——它仍是会话之外的一条路。 |
| **结项仍用全屏页，但让全屏页自己去 `enqueueNotice` 唤会话，屏上只做只读确认** | ❌ 多此一举。既然最终是会话里的 AI 拟候选、人确认，那「入口」直接跳会话即可，不需要一个中转的全屏页。用户明确「点击结项后直接跳对话吧」。 |
| **给 `reqmove` 加 `closed?: boolean` 表达结项** | ❌ 已在旧 note 与记忆中论证过：`boolean` 装不下「为什么可以结」，且把一个不属于换列的事件塞进换列协议。正解是**新事件种类 `reqcloseout`**（本方案采用的）。 |
| **保留自拼的 `board-closeout-memory.ts` A 路（会话不存在时主进程一次性调用写记忆）** | ⚠️ **暂时保留**（非本次范围）。它仍有 `streamChat`（`board-closeout-memory.ts:272`），是「回流」的回退路径，与结项候选无关。列为遗留待评估（见「留下的债」）。 |

## 落地

### 全链路（新）

```
[人] 看板 building 卡 → 点「结项」按钮（位置同「推进」）
   ↓ BoardPane.openCloseoutConversation(cardId) → boardApi().launchCloseout(cardId)
[主进程] launchCloseoutConversation(cardId)  （main/services/board-closeout-launch.ts）
   ├─ 卡不存在/已结项/回收站/非 building → { ok:false, reason }
   ├─ 有会话：card.sessionId 且 getSession 取到 → enqueueNotice(sid,{wake:true,...}) → { ok:true, sessionId, created:false }
   └─ 无会话：genId('sess') → ensureSession(新 id, 与 chat:create-session 同一收口) → 标题「结项 #N 标题」
              → saveProject → enqueueNotice(wake:true) → { ok:true, sessionId, created:true }
   （模型取卡的来源会话模型，取不到回落 resolveDefaultModel；都没有 → { ok:false, reason:'no-model' }）
   ↓ 渲染层 onOpenSession(sessionId) 切到该会话
[会话] AI 在 runTurn 里：board_get 读卡留痕 → 拟四组 → 调工具 board_propose_closeout(cardId, groups)
   ↓ 工具校验（卡存在/未结项/非回收站/column==='building'；四组去空截 5），**不写盘**，返回 reqproposal 种子
   ↓ chat-display.ts:568 reqCardBlock 重建为 reqcloseout 内嵌卡（四组可改/删/加），status pending
[人] 改/确认 → 「确认入库」→ chat:resolve-req  decision='closeout'  payload={groups}
   ↓ req-resolve.ts:411 resolveCloseout
   ├─ 决策非 closeout/cancel → bad-action
   ├─ seed.column vs card.column 不一致（结项前卡被挪走）→ fail('stale')
   ├─ cancel → 块置 held，**板上零变化**，只陈述事实回灌
   └─ closeout → 用 payload.groups ?? seed.groups 拼 '\n' → closeoutCard(cardId, values)
                 → void reflowCloseoutToMemory(r.card)（不 await，同 board-ipc.ts:298 口径）
```

### 关键文件

| 文件 | 动作 |
| --- | --- |
| `shared/chat-protocol.ts` | `ReqDecision` 加 `'closeout'`；`ReqProposalSeed` 加 `reqcloseout` 变体；新增 `ChatResolveReqPayload`；`DisplayBlock.reqcloseout` 注释从「纯原型」改为「由 `board_propose_closeout` 产出」 |
| `shared/board-protocol.ts` | 删掉旧候选解包类型（`BoardCloseoutCandidate*` / `BoardCloseoutSuggest*`）；新增 `BoardCloseoutLaunchResult` |
| `main/services/tools.ts` | 加工具 `board_propose_closeout` + `runBoardProposeCloseout`（**不写盘**）+ 注册 `toolHandlers` |
| `main/services/tool-catalog.ts` | 登记 `board_propose_closeout: { category:'edit', member:false }` |
| `main/services/req-proposal.ts` | 加 `seedForCloseout(cardId, groups)`（`column` 定格 `'building'`） |
| `main/services/req-resolve.ts` | 加 `payload` 参数；`AFFIRMATIVE` 加 `closeout`；分派加 `reqcloseout` → 新增 `resolveCloseout`（三态：closeout/cancel/stale） |
| `main/services/chat-display.ts` | `reqCardBlock` 加 `reqcloseout` 重建（status 映射 pending/done/held/stale） |
| `main/services/board-ipc.ts` | 删 `taskboard:closeout-candidates` / `closeout-cancel`；新增 `taskboard:launch-closeout` |
| **`main/services/board-closeout-launch.ts`** | **新增**：`launchCloseoutConversation(cardId)`（见上全链路） |
| `preload/index.ts` | 加 `launchCloseout`；`resolveReq` 加第 4 参 `payload?`；删 `closeoutCandidates` / `cancelCloseoutCandidates` |
| `renderer/redesign/ReqCloseoutCard.tsx` + `BoardPane.tsx` + `store/chat.tsx` | 结项按钮跳对话、卡接真 IPC、`resolveReq(...,'closeout',{groups})` |
| `renderer/redesign/BoardCloseout.tsx` | **删除**（全屏结项屏） |
| `renderer/dev-mock/*` | `closeout` 预览设施删除；补 `board.launchCloseout` 与 `chat.resolveReq` 假实现 |
<!-- doclink:ignore-next-line -->
| `main/services/board-closeout-ai.ts` / `board-closeout-parse.ts` / `.deva/qa/check-closeout-ai.cjs`（均已删除） | **删除**（旧自拼候选链） |
| `main/services/board-closeout-input.ts` | **保留**（`buildCloseoutInput` 仍被 `board-closeout-memory.ts` 的 `buildTrail` 用），删掉仅供旧 parse 用的 `closeoutParseContext` |
| `main/services/board-closeout-memory.ts` | **保留**（记忆回流），只改一处过时注释 |

### 换列通知分两档（与本次一起定）

- **人工换列/拖拽** → `enqueueNotice(wake:false)`：通知**存进队列不唤醒**，等用户下次输入时由 `agent-loop.ts:1122` 的 `takeNotices` 在每步工具回灌前带上（用户原话「推进列可以存着，等用户下次输入再插入」）。
- **结项** → `enqueueNotice(wake:true)`：**实时**起回合（用户原话「结项就实时让会话」）。

## 后果

### 换来什么

- **结项全程零自拼请求**：真正的模型调用只发生在会话 `runTurn` 里，与聊天同一条路。
- **天然低耦合**：不碰 `providers/*`、不造第二套请求；上游合并时这块没有额外冲突面。
- **复用既有五张卡的机制**：`reqcloseout` 与它们同构，`req-resolve` / `chat-display` / 内嵌卡渲染都是既有路径。
- **入口更顺**：点结项直接进对话，符合用户「不要单独页面」的要求；只读查看（归档列表、卡详情「结项」tab）保留。

### 牺牲什么

- **结项不再是「一键出候选」**：变成「进会话 → 等 AI 拟 → 改 → 确认」，多了一步对话往返。这是用「复用会话正确性」换「全屏页的一次性爽感」，值得。
- **依赖会话可用**：没有模型 / 会话建不起来时 `launchCloseout` 返回 `reason`，前端 toast 兜底，不再有「屏上本地纯函数也能出候选」的降级路。降级纯函数 `buildCloseoutCandidates` 随全屏屏一起删除了。

### 留下的债

1. **`taskboard:closeout` 直写通道已无 UI 调用方**：`preload/index.ts:1380` 仍暴露 `board.closeout` → `taskboard:closeout` → `closeoutCard`，但 renderer 已无人调用（结项写板只走 `chat:resolve-req` → `resolveCloseout`）。属死通道，待评估删除或保留为新入口的底层（需产品侧确认，见下）。
2. **`board-closeout-memory.ts` 的 A 路仍自拼 `streamChat`**（`board-closeout-memory.ts:272`）：会话不存在的回退路径。它与「结项候选」无关（是「记忆回流」的回退），但仍是一条自拼请求。待评估是否也收敛（会话不存在时是否还有必要写记忆、能否只走 B 路留队列）。
3. **「重新分析」按钮禁用**（`REANALYZE_ENABLED=false`）：真正重跑需会话侧重触发，本单未做。
4. **判据脚本本单赶工未写**：`board_propose_closeout` 不写盘 / `resolveCloseout` 三态 / `chat-display` 重建 / `launch-closeout` 新建会话——已派独立验证补（见「怎么验证」）。

## 怎么验证

### 判据（可复现，`.deva/qa/`）

- `board_propose_closeout` **不写盘**：调 `runBoardProposeCloseout(cardId)` 前后 `board.json` 无任何变化，返回 `reqproposal` 种子。
- `resolveCloseout` **三态**：`closeout` 写入 `closedAt`+四组、从 `listCards` 消失但**仍在 building 列**（`closeoutCard` 明确不改 `column`，`reopenCard` 靠现值送回原列，协议故意无 `closedFromColumn`）；`cancel` 板零变化、块 held；`stale`（column 不一致）返回 `fail('stale')`。
- `chat-display` **重建**：`reqCardBlock` 从种子还原 `reqcloseout`，status 映射 pending/done/held/stale 正确。
- `launchCloseout`：有会话 `{ok:true,created:false}`；无会话新建 `{ok:true,created:true}`；卡不可结 `{ok:false,reason}`。

### 判据（静态，防回退到自拼）

```
grep -rn "streamChat" apps/desktop/src/main/services/*.ts | grep -v board-closeout-memory
通过 = 业务侧只剩注释提及；真正调用只有 agent-loop.ts
```
（`board-closeout-memory.ts` 的 A 路是已知遗留，见「留下的债 2」，需排除后再判。）

### 真机（核心，唯一能证明主链通的方式）

走会话 `runTurn`，用 `dev-real-ui-verify`：看板 building 卡 → 点「结项」→ 是否跳会话 → AI 是否**真调了** `board_propose_closeout`、是否渲染出 `reqcloseout` 卡 → 改几条 → 「确认入库」→ 卡从 `listCards` 消失（**列仍停在 building，只是有了 `closedAt`**）、`board.json` 里 `closedAt` 与四组写入、`improve` 回流进项目记忆。**必须看到 AI 真调工具出卡，不能是人工手填**（旧验收正是栽在把「降级手填」当成通过）。

## 取代检查

按 `notes/AGENTS.md`「新增即取代检查」，在 `notes/proposed` / `notes/implemented` / `notes/rejected` / `notes/archived` 搜「结项 / closeout / 候选 / 回流」。

| 旧 note | 讲了什么 | 分类 |
| --- | --- | --- |
| [结项候选 · AI 生成方案](../archived/2026-12-04-closeout-ai-candidates.md)（proposed） | 把 `BoardCloseout.tsx` 的假定时器换成真模型调用：**全屏页 + 主进程自拼 `streamChat`** 产出候选、输入取舍、JSON 校验、降级、出处词条 | **完全取代**。旧方案的核心（全屏页、主进程自拼请求、渲染层降级）已整体作废并删除；本方案改走会话内嵌卡。旧 note 已移入 `archived/`，正文未改，只加头部说明 |
| [结项产物流流成项目记忆](../implemented/2026-12-05-closeout-knowledge-reflow.md)（implemented） | 结项四组**入库之后**怎么回流成项目记忆（B 路交会话 / A 路回退） | **无关（相邻）**。它讲「入库之后」，本方案讲「候选怎么产生 + 怎么入库」；本方案确认入库后**复用**它的 `reflowCloseoutToMemory`。各留各的 |
| [会话内任务平台后端方案](../proposed/2026-12-04-session-task-platform-backend.md)（proposed） | 会话内五张确认卡到看板的写入链路 | **无关**。本方案只是给这套加第 6 张卡 `reqcloseout`，不改其机制 |

**结论：完全取代旧候选 note（已移入 `archived/`）；与回流 note、会话任务平台 note 是相邻/无关，保留互链。**

## 一页速览

```
做什么：结项从「全屏页 + 主进程自拼 streamChat」改为「会话内嵌卡 reqcloseout」。
为什么：旧自拼请求报文对不上网关必 400、且方向错（会话外第二套调用）；会话同 provider 2.1s 秒回是铁证；
       旧「验收通过」其实是人工手填降级候选——主链从没真跑通。
怎么做：点结项按钮 → launchCloseout 跳该卡会话（有则复用、无则新建）→ AI 在 runTurn 里 board_get 读卡 →
       调 board_propose_closeout（不写盘）出 reqcloseout 卡 → 人确认 → resolveCloseout 写板 + 回流记忆。
零自拼：模型调用只在会话 runTurn；删 board-closeout-ai / -parse / BoardCloseout.tsx / 两条旧通道。
换列分档：人工换列 enqueueNotice(wake:false) 存队列；结项 enqueueNotice(wake:true) 实时。
保留：只读查看（归档列表、卡详情结项 tab）、board-closeout-memory（回流）、board-closeout-input（buildTrail 用）。
遗留：taskboard:closeout 通道无 UI 调用方 / memory A 路仍自拼 / 重新分析禁用 / 判据本单待补。
验证：真机看 AI 真调工具出卡（不靠人工手填）+ 四条判据脚本。
```
