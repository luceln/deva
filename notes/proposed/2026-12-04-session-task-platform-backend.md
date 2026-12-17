# 会话内任务平台 · 后端方案（按前端实际实现）

> 状态：**proposed（未落地）**。本文只出方案，不改任何 `main/` / `shared/` / `renderer/` 源码。
> **决策状态：§7 的 N1–N8 八项已由用户于 2026-12-04 全部拍板**，逐条结论见 §7；§4 三处枚举不一致均有定案。
> 取代检查：已在 `notes/proposed`、`notes/implemented`、`notes/rejected` 搜「会话内/需求卡/reqcard/RequirementCards」，
> **无相关旧 note**，无需取代。
> 基线：`merge/upstream-main-into-dev` 工作区，看板后端 14 模块 / 40 条 `taskboard:*` 通道。
> 前端依据：`features/chat/RequirementCards.tsx`（五张内联卡）、`redesign/RequirementBar.tsx`（需求徽标）、
> `store/chat.tsx` 的 `reqcard` / `reqdraft` / `reqdecision` / `reqmove` / `reqadvance` 五个 prototype 分支。

---

## 0. 一句话结论

前端已经把「AI 提议 → 人确认」这套交互表达得很完整，**后端缺的不是新功能，而是三条链路**：

1. **让提议真正下发到会话**（现在主进程永远不产出这五种块，只在 dev-mock 里存在）；
2. **让确认真正落到看板**（现在卡上的按钮只改本地 state + toast）；
3. **让人确认过的写入走「人工身份」而不是 AI 身份**（这条最关键，见 §3.2）。

另有三处前端与协议枚举对不上，必须在接后端时一并定掉（§4）。

---

## 1. 为什么这样做

### 1.1 后端必须服从前端语义，而不是让界面迁就后端

用户把已验收的前端当作 **UI 原型 + 需求规格**：他只看界面，只要「我点下去，结果与界面说的对得上」。
因此本方案的原则是 **界面呈现与操作逻辑零改动**，允许改的只有前端内部实现
（`board-api.ts` 的类型/垫片、把 mock 调用切成真通道）。这与记忆里那条硬线一致
（`m_4908aadb`：界面与操作逻辑保持不变；为接后端可改前端内部实现）。

### 1.2 复用「方法」，不硬塞「字段」

用户原话纠正是「已有功能是功能，不是字段」。所以本方案复用下面这些**设施**，而不是把五种卡的数据
塞进 `comments` / `decisions` / `closeout`：

| 要复用 | 具体 | 为什么它能直接拿来用 |
| --- | --- | --- |
| 提议生命周期 | `chat:resolve-proposal` / `chat:resolve-autotask` 的「提议 + 终态边车」范式 | 五张卡与它们**同族**：AI 提议、人等拍板、终态可重建 |
| 终态持久化 | `StoredSession` 边车（`proposals` `:121`、`autotasks` `:186`、`plans` `:178`） | 按 `toolUseId` 记，压缩重排 messages 时无需调整 |
| 看板写入 | `createCard` / `claimCardByHuman` / `confirmDraft` / `addDecision` / `setColumn` | 已有全部写入口，且都带完整校验 |
| 守卫 | `writableCard()`（`board-store.ts:464`）、`isClosed`、`requireHuman()`（`:508`） | 回收站/已结项/权限三类拦截统一在一处 |
| 落盘 | `persist()`（`board-store.ts:291`）→ `writeFileAtomic()` | 已是既定实现，**不新增第四处手写 tmp+rename** |
| 广播 | `emitChanged()` | 界面刷新走它，别另开一条 |
| 会话通知 | `pendingNotices`（`background-tasks.ts:53`）+ 取走逻辑（`agent-loop.ts:167`） | 卡被指派/状态变了要唤醒会话时走这条，**不另起队列** |

### 1.3 现有后端已经支持的部分（查过才敢说）

不是「通道没接」，很多语义后端**已经存在**：

- `board_create` 工具存在（`tool-catalog.ts:128`），可写 `kind` / `description` / `sessionId` / `sessionTitle`
  —— **但它没有 `draft` 参数，且 `runBoardCreate` 里 `draft: true` 是写死的**（`tools.ts:2696-2698`，
  注释：「恒为草稿：AI 只能建草稿，要用户点确认才成真卡（五条黑名单之一）」）。
  这意味着 **B 卡不能靠 AI 调 `board_create` 实现** —— AI 那一侧根本建不出正式卡。
  （因此 N8 已定：另加一个 `board_propose_create` 工具，不写盘、只出 B 卡，见 §7-N8）
- `board_propose_decision` 工具存在，参数含 `conclusion` / `reason` / `scope` / `stage`
- `board_move` 工具存在；`setColumn` 有「AI 往前只能推一格、不能用 cancel」的硬校验（`board-card.ts:391-424`）
- `confirmDraft`（`board-card.ts:334`）**五条黑名单之一：只有人能确认草稿卡**
- `claimCardByHuman`（`board-claim.ts:56`）**身份恒为人类，不存在 AI 自己指派自己的路径**
- 通道 `taskboard:create` / `claim` / `confirm-draft` / `add-decision` / `set-column` 均传 `BOARD_HUMAN_CALLER`

---

## 2. 考虑过哪些替代方案（及否掉原因）

### 2.1 否掉：让 AI 直接调 `taskboard:*` IPC 完成建卡+认领

**否掉原因**：`claimCardByHuman` 走 IPC 时身份恒为 `BOARD_HUMAN_CALLER`，`requireHuman()` 会放行；
但它的设计意图明写在注释里——「**不存在 AI 自己指派自己**的路径」，人工指派是给「空看板死锁」开的人用入口。
如果提议流程绕到 IPC 上，等于把 AI 伪装成人，`requireHuman` 这道闸形同虚设，之后任何人都能
顺着这个先例把 AI 写入接到别的「仅人类」入口（取消列、草稿转正都是仅人类）。
**替代做法**：AI 提议时**不写板**，人确认后由主进程以**明确的人类动作发起**（见 §3.2）。

### 2.1b 否掉：B 卡直接让 AI 调 `board_create` 建卡

**否掉原因**：`runBoardCreate` 里 **`draft: true` 是写死的**（`tools.ts:2696-2698`），
注释明确「AI 只能建草稿」。所以 AI 侧**建不出正式卡**，B 卡「确认后直接成为正式卡」这条路
在工具层就被堵死了。若要实现，只能：
(a) 放开工具的 `draft` 参数 —— 破黑名单，否；
(b) 由人确认后以 `confirmed` 身份走 `createCard({draft:false})` —— **本方案采用**。

顺带说明这条黑名单的**真正后果**，它直接决定了提议流程的形态：
AI 建的草稿要成真卡，**必须有人在界面上点一次**。所以「B 卡确认」不是可选体验，而是这条路唯一出口。

### 2.2 否掉：把五种卡的数据塞进 `comments` / `decisions`

**否掉原因**：生命周期与可信度完全不同。评论是「人说的话」、决策是「人拍过的结论」；
提议是「AI 的建议、可能被驳回」。混进去以后要靠猜来源区分哪些是提议哪些是事实，
这是用户明令禁止的屎山（记忆 `r_1b5c5618`）。

### 2.3 否掉：五种卡继续只活在渲染层，用 localStorage 记终态

**否掉原因**：`ChatBlock` 现在标注 prototype、「都不落盘」，`store/chat.tsx:262-285` 写明
「接后端时**要么**搬进 shared + 主进程重建逻辑，**要么**整块删掉」。选「保留在渲染层」意味着：
换设备/重装后提议全部消失、与 `proposals` 边车两套事实并存、以及**主进程无法知道用户批了哪一条**
（AI 拿不到答复，这轮对话就断在那里）。这与 `dispatch_request` 的教训直接冲突——
那张卡也必须 `resolve` 回主进程，否则模型一直挂着。

### 2.4 否掉：新增一套专门的「会话需求卡 IPC 通道族」

**否掉原因**：五张卡最终都归结为对看板的**已有写操作**（建卡、认领、转正、加决策、换列）。
另开一族通道等于把 `writableCard` / `isClosed` / `touchClaim` / `emitChanged` 的校验复制第二份，
两份校验迟早漂——`board-card.ts:352-357` 已经因为同样的理由把「改内存」抽成共用函数，
这里沿用同一判断。

---

## 3. 数据流设计

### 3.1 全链路总图

```
AI 一轮里调用工具
   │
   ├─ board_create(…, 无 draft)  ──► 不落板，改为「登记一张待确认提议」
   ├─ board_propose_decision(…) ──► 不落板，登记待确认提议
   └─ board_move(…, 目标=质量门) ──► 不落板，登记待确认提议
              │                    （质量门由 board-settings.json 的 qualityGates 逐列开关；
              │                     关掉的列 → 直接 setColumn 落盘、不出 F 卡）
              ▼
      StoredSession 边车：reqproposals?: Record<toolUseId, {...}>
              │
              ▼  下一轮重建 / 本轮流式
      DisplayBlock 新增 5 个 kind  ──► 渲染层五张卡（按钮已是现成的）
              │
              ▼  用户点确认
      chat:resolve-req(i) ──► 主进程：以「人确认过的动作」执行真实看板写入
              │                    ├─ createCard + claimCardByHuman
              │                    ├─ confirmDraft
              │                    ├─ addDecision
              │                    └─ setColumn
              ▼
      persist() + emitChanged() + 边车记终态
              + 把结果写回该提议的 tool_result（回灌，见 §5-F 末尾）
```

> **`board_move` 到质量门「不落盘」是本方案的既定语义，早期代码却「先 `setColumn` 再挂 F 卡」**
> ——那会让卡已被挪走、用户点「确认推进」必 `stale`，F 卡永远确认不了。已按本节改正：目标列是
> **开启中的质量门**时，`board_move` 只登记提议、**一次 `setColumn` 都不调**，列真的不变。

### 3.2 核心取舍：确认后的写入用「哪个身份」

这是全篇最关键的一处，也是我必须先讲清的假设。

**事实**：`requireHuman` 挡的是「AI 冒充人」。而用户点「创建并认领」这个动作，
**语义上确实是人做的决定** —— AI 只是提议。所以这里**不该**用 `BOARD_HUMAN_CALLER` 恒返，
而应传一个**新的、可审计的 caller**：

```
BoardCaller = { kind: 'human' } | { kind: 'ai', sessionId?, personaId? }
```

新增第三种：`{ kind: 'confirmed', sessionId, toolUseId }`，
它 `isHuman()` 返回 **true**（用户的点击是人的决定），但额外带 `toolUseId`，
使这条写入在日志/回执里能追溯到「哪一条提议被批准」。

**理由**：`confirmDraft` 的注释说「只有人能确认草稿卡」。用户点 C 卡的「确认成立」**就是人确认**，
不是 AI 自己确认。若为此把 `requireHuman` 放宽成「AI 也能」，就真把黑名单破了；
若拒绝 C 卡，则前端已表达的语义无法实现。第三种 caller 是唯一同时满足两者的做法。

> **已定（N1，用户 2026-12-04 拍板）**：采用 `confirmed` 第三态，`isHuman()` 为真、带 `toolUseId`。

### 3.3 写入幂等与「提议 → 落板」的原子性

**问题**：B 卡「创建并认领」实际是两步（`createCard` 再 `claimCardByHuman`），中间会落盘+广播两次。
若第二步失败，板上留下一张**无主正式卡**，而用户以为「创建并认领」整体成功了。

**方案**：新增一个组合入口（**不出 IPC**，只给 resolve 用）：

```
confirmCreateAndClaim(input) -> BoardWriteResult<BoardCard>
  1. createCard(input)               // 内部只改内存，不 persist
  2. claimCardByHuman(cardId, …)     // 同样只改内存
  3. persist() 一次；失败则回滚内存到调用前的快照
```

这与 `setColumnWithNote` 已经采用的「**一次落盘、一次广播**」同构（`board-ipc.ts:193-196` 注释明写），
是既有惯例，不是新发明。

### 3.4 提议的数据形状（走 `toolUseId`，不新增消息）

沿用 `proposals` / `autotasks` 的做法：**提议本身不存正文**，正文从 `tool_use` 入参重解析；
边车**只记终态**：

```ts
// StoredSession 新增（与 proposals / autotasks / plans 同级）
reqproposals?: Record<string, {
  status: 'accepted' | 'rejected' | 'done' | 'held'
  /** accepted 后指向真实落板对象，供「查看卡片」跳转 */
  cardId?: string
  /** 写盘失败等，界面据此显示「未保存」而非「已成功」 */
  error?: string
}>
```

四个终态对应五张卡：
- B / C / D：`accepted` | `rejected`
- E：无终态（纯通知，不进边车）
- F：`done`（已推进）| `held`（先不动）

### 3.5 E 卡（状态回刷通知）不需要边车

E 是「AI 已经做完，事后告知」，**没有待用户处置的东西**。它的终态就是「当时发生了什么」，
而这已经写在看板自身（`column` + `enteredColumnAt`）。所以 E 直接由主进程在换列成功后
发一个一次性的 `StreamEvent`，刷新页面后不必重建——**卡片消失是对的**，因为事已发生，
看板会显示新列。若强行落边车，等于把「历史事件」和「待确认事项」混成一张表。

---

## 4. 前端与后端的三处枚举不一致

以下三处是**前端已写、后端协议不认**。不先定掉，接后端会直接报错或被静默拒绝。
三处**均已有定案**（用户 2026-12-04 拍板，见 §7），本节记录结论与落地责任。

| # | 前端写法 | 后端真值 | 后果 | 定案 |
| --- | --- | --- | --- | --- |
| E1 | `reqdecision.stage: 'semantic' \| 'scope' \| 'acceptance'`（`store/chat.tsx:317`），文案键 `stage_acceptance`=「验收口径」（`fork.ts:1067`） | `BoardDecision.stage = 'semantic' \| 'scope' \| 'detail'`（`board-protocol.ts`），工具 enum 同值（`tools.ts:661`） | 发 `'acceptance'` 会被 enum 拒绝 | **已定：改前端**为 `'detail'`，i18n 加 `stage_detail`「实现细节」；界面文字与操作不变（第三档只是换 id）。随 N1–N8 同批拍板（前端内部实现，界面不变） |
| E2 | `reqmove.from/to` 含 `'done'`（`chat.tsx:333-334`） | `BoardColumn` 无 `'done'`，五值是 `clarify/clarified/planned/building/cancel`；结项用 `closedAt` 表达 | `'done'` 无法映射到任何列 | **定案：去掉 `'done'`，`to` 只留四个真列，不加任何结项标记**（原定「改用 `closed?: true`」在 M3 已推翻，见 §7-N2）。**用户已单独批准修前端**，由界面侧改 `store/chat.tsx:333-334` |
| E3 | 前端列序注释写 `clarify → clarified → planned → building →(cancel)` | `BOARD_COLUMN_ORDER` 同；但 `cancel` **不在**链上（`board-protocol.ts:39-44` 明写不能拼进链） | 若后端把 cancel 当链尾，`nextColumnOf('building')` 会返回 cancel | **后端保持现状**（已正确）；只需确认前端没有依赖「cancel 是末列」的逻辑 |

> E1/E2 都属「改前端内部实现」范畴（用户不看枚举值，界面文字与操作不变）。
> **E2 的前端修正在本轮独立进行，不由本方案负责**；后端侧最终形态是「E 卡只讲换列」（§7-N2）。

---

## 5. 五个前端交互 → 后端写入路径的映射表

约定：`resolve-req` = 新增的 `chat:resolve-req` 通道（见 §6.2）。

### B · 建卡确认卡（`reqcard`）

| 项 | 内容 |
| --- | --- |
| **触发点** | AI 调 `board_create`（**它只能建草稿**，`tools.ts:2696-2698` 写死 `draft:true`）。若 AI 想「建一张用户没提过的新需求」，同样只能发提议，不能真建 |
| **出卡时机** | 提议登记后，本轮流式立刻发 `StreamEvent`；AI 那一侧确实建了一张草稿卡，**但 B 卡的确认不等于 C 卡**（见下方「与 C 的关系」） |
| **用户动作** | 「创建并认领」/「不建」 |
| **走哪条通道** | `chat:resolve-req(sessionId, toolUseId, 'accept' \| 'reject')` |
| **落盘到哪** | accept：`confirmCreateAndClaim()` → `board.json`（一张正式卡，`draft:false`，`claims=[本会话]`）；边车 `reqproposals[id].status='accepted'` + `cardId` |
| **失败怎么回滚** | ① 建卡成功、认领失败 → 内存回滚到调用前快照、**不 persist**，返回 `write-failed`，边车记 `error`，卡显示「未保存」；② `persist()` 失败 → 内存已改、返回 `write-failed` 带 `card`（沿用 `createCard` 既有语义），界面提示未保存 |

**与 C 的关系（必须讲清，否则两条路会打架）**

这里有一处**前端语义与后端事实的正面冲突**，已由用户拍板定案（N8）：

- B 卡文案：「不建」→「**这张卡没有建，板上不留**」（`fork.ts:1032`）；「创建并认领」→ 建**正式**卡。
- 但 AI 调 `board_create` 时，`draft:true` 写死（`tools.ts:2696-2698`），卡**已经在板上了**（半透明草稿）。
- 而 `DraftConfirmDialog.tsx:14` 的注释亲口说：「AI 在本会话里用 `board_create` 建出来的卡是**草稿**，
  要人点确认才转正式卡」——那正是 **C 卡**的职责。

**推论**：B 与 C 描述的是**同一条链路的两端**，不是两条独立路径。
若照前端字面实现，会产生两种互相矛盾的行为：

| 做法 | 后果 |
| --- | --- |
| 按 B 字面：AI 提议时不建卡，确认后才建正式卡 | AI 全程没有草稿卡，与「AI 只能建草稿」的黑名单冲突；且 C 卡在没有草稿时无从出现 |
| 按 C 字面：AI 建草稿，用户确认转正 | 那 B 卡的「创建并认领」就是**多余的第二步**；「不建」说「板上不留」但草稿已经留了 |

**本方案已定（N8，用户 2026-12-04 拍板）：把 B 与 C 合成一条链路，判据是「工具调用事实」**

- AI 调 `board_create` → 已有一张 `draft:true` 草稿 → 主进程发 **C 卡**（草稿转正）
  → 用户确认 → `confirmDraftAndClaim`
- AI 提议「**用户从没提过**的新需求」→ 调新工具 `board_propose_create`（**不写盘**）→ 发 **B 卡**
  → 用户点「创建并认领」→ 以 `confirmed` 身份 `confirmCreateAndClaim({draft:false})`；
  点「不建」→ **板上确实什么都不留**（因为那个工具本来就没写盘）

关键在 N8 的判别**不靠 AI 的自然语言**：两条路各有自己的工具调用事实。
详见 §7-N8。

**防重复**：前端文案 `createDupHint`（`fork.ts:1033`）写的是「板上若已有同主题的草稿卡，
应先提示『已有 #N 相似草稿，合并还是新建』」。这是**设计要求**，不是我可选加的功能。但

- 原型是「固定展示」这句提示；
- 真实现需要**相似度判断**，而相似度用什么算法是产品决定 → **已定（§7-N3）**：只做精确判重，不做模糊匹配。
- 本方案默认：**先在后端做一次「同项目 + 同 kind + 标题规范化后相同」的精确判重**（不做模糊匹配），
  命中就在卡上带一个 `dupCard?: {seq, title}` 字段让前端展示现成那句文案；未命中不显示。

### C · 草稿转正卡（`reqdraft`）

| 项 | 内容 |
| --- | --- |
| **触发点** | 本会话里 AI 建过草稿卡（`draft:true`, `sessionId`=本会话），需要人确认转正 |
| **用户动作** | 「确认成立」/「取消」 |
| **走哪条通道** | `chat:resolve-req(…, 'accept' \| 'reject')` |
| **落盘到哪** | accept：`confirmDraft(cardId, confirmedCaller)`（清 `draft`/`dragged` + **前进一列**）**再加** `claimCardByHuman(cardId, 本会话)` —— 因为 C 卡文案明写「确认后这张卡转为正式卡，**并关联到本会话**」（`fork.ts:1048`）。两步须**一次 persist**（同 §3.3 的 `confirmCreateAndClaim` 做法，抽成 `confirmDraftAndClaim`）；边车记终态 |
| **失败怎么回滚** | 两步合一次写盘，失败回滚内存快照并返 `write-failed`，边车记 `error`；不会出现「转正了但没关联」的半成品 |

> ⚠️ **必须让用户知道的一件事**：`confirmDraft` 不只是「清草稿标记」，它**还会把卡往前推一列**
> （`board-card.ts:344-350`，末列不动，且**不刷新 `enteredColumnAt`**）。
> 前端 C 卡文案只说「确认成立 / 草稿→正式卡」，**没有提到会换列**。
> 这是「界面语义与后端行为不一致」的真问题 → **已定（§7-N4，2026-12-04 拍板）**：保留顺带前进一列
> （后端既有行为，且防止草稿卡长期卡在 clarify）。

### D · 决策候选卡（`reqdecision`）

| 项 | 内容 |
| --- | --- |
| **触发点** | AI 调 `board_propose_decision`（已有工具，参数 `cardId/conclusion/reason/scope/stage`） |
| **用户动作** | 「确认入库」/「驳回」，结论文本可编辑 |
| **走哪条通道** | `chat:resolve-req(…, 'accept' \| 'reject')` |
| **落盘到哪** | accept：`addDecision(cardId, input, confirmedCaller)` → `board.json` 的 `card.decisions[]`；边车终态 |
| **失败怎么回滚** | 单步写，失败即 `write-failed`，无部分写入 |

**注意**：工具参数里有 `reason`（必填）和 `scope`（必填），**前端 D 卡只编辑 `conclusion` 与 `stage`**。
所以 `reason` / `scope` 由 AI 在提议时给全，用户不可改。这符合前端已表达的语义（卡上没有这两个输入框），
但意味着**是否允许用户改 reason/scope 是前端没表达的** → 不需要加（不加就不算新增功能）。

### E · 状态回刷通知卡（`reqmove`）

| 项 | 内容 |
| --- | --- |
| **触发点** | AI 成功换列/结项之后 |
| **用户动作** | 无处置动作，仅「查看卡片」跳转 |
| **走哪条通道** | 不新增通道：换列成功后主进程直接发 `StreamEvent{type:'reqmove', …}` |
| **落盘到哪** | **不落边车**（事已写进 `board.json` 的 `column` / `closedAt`） |
| **失败怎么回滚** | 换列本身失败 → 不发 E；成功 → 必须发，否则用户不知道 AI 动了卡 |

### F · 列推进确认卡（`reqadvance`）

| 项 | 内容 |
| --- | --- |
| **触发点** | AI 调 `board_move`，目标列是**开启中的**质量门（`clarified` / `planned` / `building`；逐列开关见下）。**此时不落盘** |
| **质量门开关** | `board-settings.json` 的 `qualityGates: { clarified, planned, building }`，三列各自独立、默认全开。关掉的列 → `board_move` 直接 `setColumn` 落盘、**不出 F 卡** |
| **用户动作** | 「确认推进」/「先不动」 |
| **走哪条通道** | `chat:resolve-req(…, 'advance' \| 'hold')` |
| **落盘到哪** | advance：`setColumn(cardId, seed.to, false, confirmedCaller)`；边车终态 `done`/`held` |
| **失败怎么回滚** | 单步写；另外必须处理 **stale**（见 §6.4） |
| **决议回灌** | advance/hold/stale 三种结局都**就地改写**该 `board_move` 的 `tool_result`，让 AI 下一轮读到结果（见下方「决议回灌」） |

> ⚠️ **一个必须讲清的逻辑洞**：F 卡的出卡规则说「其余小步 AI 自己走、事后用 E 通知」，
> 但 `BOARD_COLUMN_ORDER` 只有四列，AI 往前只能推一格（`board-card.ts:411-419` 硬拒 `to-from>1`），
> 唯一合法的「往前一格」正好是 `clarify→clarified`、`clarified→planned`、`planned→building`
> ——**三格的目标全是质量门**。所以按现有规则，**AI 几乎不存在「不需要确认的往前小步」**。
> 真正的「小步」只有**往回**（回退，不限格）和 `building→cancel`（后者本来就禁止 AI）。
> 结论：F 的规则在当前四列下等价于「AI 每一次往前都要人确认」，E 的适用范围实际是**回退**。
> 这不是 bug，而是规则表述与实现的偏差 → 已按 §7-N5 把 E/F 的注释改成「往前必确认、回退才事后通知」
> （只改注释，不改行为）。**质量门开关（`qualityGates`）就是把「往前必确认」做成可配置**：
> 关掉某一列，那一列的前进就退回「直接落盘」的老行为，用户按项目节奏取舍。

#### F 卡的「决议回灌」（AI 下一轮要能看到结果）

用户点按钮时 AI 早已结束那一轮（不在循环里）。若不把结果写回对话历史，AI 下一轮**看不到**自己那条
申请被确认 / 驳回 / 先不动。做法（`req-resolve.ts` 的 `finish`/`fail` 统一处理）：

- 把结果**就地改写**进那条 `board_move` 的 `tool_result`（`content` 换成一句「用户做了什么」，
  `isError: false`）。**不能新追加一条**：同 `toolUseId` 出现两条 result 会让 OpenAI/Anthropic 400。
- 文案只**陈述用户做了什么**，不写「用户希望 / 认为 / 按用户意见」（用户点「先不动」没给意见，
  替它表态会让 AI 凭空猜该改什么）。六种结局的定稿文案见 `req-resolve.ts` 里各 `finish`/`fail` 调用点。
- **不拦截重复申请**：同卡同目标列已有 pending 也不查，AI 想再推就再出 F 卡。抑制重复只靠 `board_move`
  回执文案（「列还没有变……不要重复调用」）。最坏只是多一张可无视的卡，代码拦截反而会静默吞掉 AI 的申请。

---

## 6. 内联卡事件怎么下发

### 6.1 现状：五张卡只在渲染层

`store/chat.tsx:262-285` 的注释说得很清楚：这五种 `ChatBlock` **只由 `dev-mock/data.ts` 造出来**，
主进程**永远不会**产出它们；当时故意不进 `shared/chat-protocol.ts`，理由是
「加进协议会让『协议里有的块，实现里没有』这种假承诺长期留在代码里」。

### 6.2 接后端时必须进 `shared/chat-protocol.ts`（**这次和三张既有卡一样**）

理由（为什么这次必须进 shared，不能继续留在渲染层）：

1. **主进程要产出它们** —— 提议发生在主进程的 agent loop 里，`DisplayBlock` 是主进程 → 渲染层
   → mobile 四方共用的唯一通道。不进 shared，主进程产出的块会在 `displayToMessages()` 里
   掉进 `return { kind:'tool', id:b.id, name:b.name, … }` 兜底（`chat.tsx:861-885` 注释亲口说了
   这个坑），读不存在的字段 → 卡片渲染成空工具块。
2. **重开要重建** —— B/C/D/F 有四张是「待确认 / 已确认」，重开对话必须还原终态，
   否则用户不知道上次批了什么。只有进协议、走边车，重建才有依据（与 `agentcard`/`autotaskcard` 同构）。
3. **mobile 要对齐** —— `DisplayBlock` 同时喂 `mobile/`。若不进协议，手机端遇到未知 kind 会走
   各自的兜底分支，行为就此分叉。

**代价与配套**：进协议意味着要同时补三处，缺一就是半成品：

| 要补 | 位置 | 内容 |
| --- | --- | --- |
| 类型 | `shared/chat-protocol.ts` 的 `DisplayBlock` | 5 个 kind（`reqcard`/`reqdraft`/`reqdecision`/`reqmove`/`reqadvance`） |
| 事件 | 同文件 `StreamEvent` | 与 `dispatch_request`（`:771`）同级加 `reqproposal` 等事件；或复用 `display` 增量 |
| 重建 | `main/services/chat-display.ts`（`:230` 起已有 `agentcard` 先例） | 从 `tool_use` 入参 + `reqproposals` 边车重建 |

### 6.3 下发走哪条通道

**不在 `main/services/agent-loop.ts` 里写 if/else**（仓库硬规矩）。两条路，默认选 (a)：

- **(a) 复用 `DisplayBlock` 增量事件**：提议工具返回一个 `displayHint`，由现有的「工具结果 → 显示块」
  管线落到 messages。好处是重建与流式共用一份逻辑，与 `agentcard` / `autotaskcard` 完全同构。
- (b) 新开 `StreamEvent` 类型专发。仅在 (a) 表达不了（如 E 的「事后通知」没有对应 tool_use）时才用。

E 卡**必须**走 (b)：它没有 `tool_use` 承载，是换列成功后附带的一条事件。

### 6.4 并发与失效

#### 同一会话同时来两张确认卡

**允许并存，但队列化处理**：`pendingAsk` / `pendingPlan` 是「一次一个待决键」的模型
（`chat-state.ts`），五张卡若也照抄会互相顶掉。正确做法：

- B/C/D/F 的提议**不进 `pendingAsk`**，它们是「可选确认」，不阻塞本轮继续跑；
- 真正需要阻塞的只有一种情况：AI 这轮**必须**知道结果才能往下走（例如推进没被批准就不能继续写代码）。
  那时由 AI 自己用 `exit_plan` / `ask_user` 表达，而不是靠卡片隐式阻塞；
- 主进程维护 `activeCards: Map<toolUseId, …>`，**按 toolUseId 区分**，天然支持同会话多张并存。

#### 确认前看板状态被别人改了（stale）

**必须有 stale 检测**，否则会出现「AI 说要推进到 planned，但人已经把卡拖到 building，
用户点确认后卡被降回 planned」这种**倒退**。方案：

1. 卡上带 `expectedColumn`（出卡时快照）；
2. `resolve-req` 执行前比对 `card.column !== expectedColumn` → 返 `stale`，
   **不写入**，界面把卡转成「已过期（卡已变为 X 列）」；
3. `setColumn` 自身也已在 `columnIndex` 上做了相邻校验，是第二道防线。

#### `historyLocked()` 该在哪几个入口检查

**结论：`chat:resolve-req` 这个入口必须查，其余不查。**

- 它**会写会话边车**（`reqproposals`），而边车落在 `StoredSession` 里 → 属于「改写会话数据」；
- `board.json` 是**另一份存储**，`board-card.ts:660-676` 已经论证过「结项不碰 messages，查锁只会造成
  『会话正忙时不让结项』这种莫名的拒绝」，同一论证适用于五张卡的看板写入；
- 因此：**锁只加在 `chat:resolve-req` 的 IPC 入口**（`compacting` / `rewinding` 期间拒绝，
  提示「正在压缩/回滚，稍后再确认」），**不要**下沉进 `board-card.ts` 里。

---

## 7. 决策记录（8 项，已定）

以下每一条都**超出前端已表达的语义**，或前端没表达却被后端现状逼出来的。
**用户已于 2026-12-04 全部拍板**，逐条按下表执行；本方案不再把它们当待定项。

### N1 · 确认写入用第三种身份 `confirmed` —— **已定：采用**

- `BoardCaller` 增第三态：`{ kind: 'confirmed', sessionId, toolUseId }`。
- `isHuman()` 对 `confirmed` 返回 **true**（用户的点击是人的决定），但写入记录带 `toolUseId`，可追溯到「批的是哪一条提议」。
- **不沿用 `BOARD_HUMAN_CALLER`**：那等于主进程冒充人，`requireHuman` 形同虚设。
- 依据：用户 2026-12-04 拍板。
- 不做会怎样：C 卡（草稿转正）无法实现，只能放弃或破黑名单。

### N2 · 结项不表达为 `closed?: true` —— **已定：不采用，字段已删除**

> 本节结论在 M3 收尾时翻转过一次，改动原因写在下面「为什么翻」一段。2026-12-04 原定「采用」，
> 现改为**不采用**：`DisplayBlock.reqmove` 的 `closed?: boolean` 已删。

- **事件形状**：E 卡（`reqmove`）的 `to` **只允许四个真列** `clarify|clarified|planned|building`。
- **`cancel` 不在其中**：`cancel` 是旁路终点，只由人在界面拖出（AI 传 `cancel` 被 `setColumn` 硬拒），
  **不经 E 卡**。原文本写「`to` 只允许真列（`clarify|clarified|planned|building|cancel`）」，
  多写了 `cancel`，与代码三处（`DisplayBlock.reqmove` / `StreamEvent.reqmove` / `ToolResult.reqmoved`）不一致
  ——**代码是对的**，此处已改准。
- **不在协议里加 `done` 列**（`BOARD_COLUMN_ORDER` 永远保持四列，`cancel` 也不拼进链）。这条不变。

**为什么翻（结项到底谁做）**：M3 查实，结项的唯一入口是 `board-card.ts:688` 的 `closeoutCard`，
调用链只有 `board-ipc.ts:273` 的 `taskboard:closeout` → `preload/index.ts:1370` → `BoardPane.tsx:761`
（人的界面操作）。**AI 侧零入口**：`tool-catalog.ts` 无 close 类工具、`tools.ts` 从不 import
`closeoutCard`、`board_move` 的列 enum 里没有可结项的值、`board-ipc.ts` 也不发任何流事件。
E 卡只在 `classifyMove` 返回 `reqmove`（**回退**）时产生，结项根本不在这条链上。
于是 `closed` 永远没有产出方：要接通得改四处（`ToolResult.reqmoved` → `StreamEvent.reqmove` →
`store/chat.tsx` 构造 → `DisplayBlock`），而接通后唯一用处是「AI 提议结项、人确认后代发」——
**这个需求不存在，结项是人做的事**。按「没有实现路径的协议字段不留『待接入』」，删。

- 依据：用户 2026-12-04 拍板「加 `closed`」；M3 查证后用户改判「删字段」。
  两次都记在此，以**后者**为准。
- 不做会怎样：不删则协议里长期挂着「有字段、没人填」的假承诺；保留 `closed` 的界面分支
  （`RequirementCards.tsx` 的三目）一并由界面侧清掉。`cf.board.col_done` 词条**不删**
  ——`RequirementBar.tsx` 的 `done: 'cf.board.col_done'` 仍在用。

### N3 · 防重复只做精确判重 —— **已定：采用，且已核实无可复用函数**

- 规则：**同项目 + 同 kind + 标题规范化后完全相同** 才判重；**不做模糊匹配**，宁少勿多。
- **核实结果（原「仍未核实」项，现已查实）**：
  - `main/services/board-normalize.ts:166` 的 `normalizeCard` **不是标题相似度函数**。
    它是**白名单式字段重建**（`board-normalize.ts:41-56` 注释：「`normalizeCard` 是白名单式重建，
    不在这个集合里的键读进来就没了」），职责是把 `board.json` 脏数据按白名单重建成合法 `BoardCard`。
    **不能复用于判重**。
  - 全仓另搜 `normalizeTitle` / `titleKey` / `sameTopic` / `similar`，在 `board-*` 与 `board-protocol.ts` 上**零命中**。
  - `createCard` 对 title 只做 `.trim()`（`board-card.ts:73`），**全仓无任何重复检测**。
  - 结论：判重函数需**新写**，落点建议 `board-normalize.ts` 旁或 `board-card.ts` 内的私有帮助函数；
    「标题规范化」的最小口径 = `trim()` + 连续空白压成一个 + 全角/半角统一 + 大小写不敏感（仅此，不再加语义相似）。
- 依据：用户 2026-12-04 拍板。
- 不做会怎样：重复建卡。

### N4 · C 卡保留「顺带前进一列」 —— **已定：保留**

- `confirmDraft` 既有行为不动：清 `draft`/`dragged` + 前进一列（末列原地不动、**不刷新 `enteredColumnAt`**）。
- 依据：用户 2026-12-04 拍板。
- 不做会怎样：防草稿卡长期滞留在 `clarify`。

### N5 · 修正 E/F 注释 —— **已定：只改注释，不改行为**

- 把「其余小步 AI 自己走」改准为「**往前必确认、回退才事后通知**」。
- **理由（写注释时必须带上，否则几个月后又会被改回去）**：
  `BOARD_COLUMN_ORDER` 只有四列（`clarify→clarified→planned→building`），
  而 `setColumn` 对 AI 硬拒跨格（`board-card.ts:411-419` 判 `to - from > 1`），
  所以 AI 合法的「往前」只有一格，而**每一格的目标（`clarified`/`planned`/`building`）都是质量门**。
  也就是说：往前推进 **100% 要人确认**，不存在「免确认的往前小步」；E 通知的适用范围实际只有**回退**。
- 依据：用户 2026-12-04 拍板。
- 不做会怎样：后续维护者会以为存在「不用确认的往前小步」。

### N6 · D 卡不加 `reason`/`scope` 输入 —— **已定：不加**

- D 卡保持只有 `conclusion` + `stage` 两项可编辑；`reason`/`scope` 由 AI 在提议时给全，用户不可改。
- 依据：用户 2026-12-04 拍板（新增界面须先报批）。
- 不做会怎样：若要加就是新增界面，用户已明令要先报批。

### N7 · 认领沿用「替换」语义 —— **已定：沿用替换**

- 认领权转到本会话：`claims` 为单元素（`claimCardByHuman` 既有行为，`board-claim.ts:85`）。
- 依据：用户 2026-12-04 拍板。
- 不做会怎样：若改成追加，会复现「两个会话各回一次」的已知问题（`board-claim.ts:76-84`）。

### N8 · B/C 分工规则 —— **已定：采用，并由工具调用本身判别（不靠 AI 声明意图）**

**规则（写死如下，实现时不需要 AI 额外声明）**

| 情形 | 判别依据（主进程可机械判断） | 出哪张卡 | 板上是否已有卡 |
| --- | --- | --- | --- |
| AI 调用了 `board_create` | **工具调用事实**（`runBoardCreate` 被执行，且返回 `ok`） | **C 卡**（草稿转正） | 有：一张 `draft:true` 草稿 |
| AI 没调工具、只是「提议建个新需求」 | **主张由 AI 显式声明**，见下方 `intent` | **B 卡**（建卡确认） | 无 |

**关键歧义点：怎么区分这两个情形 —— 答案是「大部分靠工具调用，小部分必须加一个显式声明」**

1. **`board_create` 这条不需要声明**。它是一次真实的工具调用，主进程在执行处就知道
   （`runBoardCreate` 返回 `summary:'已建草稿卡'`，`tools.ts:2733`）。
   **判别依据 = 工具调用事实，不读 AI 的任何自然语言。**
   这样不会出现「AI 说了要建但没说走哪条路」的漂移。

2. **「AI 提议一个用户从没提过的新需求」必须靠显式声明**，因为它在后端没有任何可观测痕迹
   ——没有工具调用、没有数据写入，纯属 AI 的判断。三个选项对比过：

   | 方案 | 怎么判 | 为什么否/取 |
   | --- | --- | --- |
   | (a) 新增一个工具 `board_propose_create` | AI 调它 → 出 B 卡 | **采用**：判别依据仍是「工具调用事实」，与 `board_create` 完全同构；主进程不需要解析自然语言；工具目录里多一条，category 记 `edit` |
   | (b) 给 `board_create` 加 `proposeOnly: true` 参数 | 参数值判别 | **否**：同一个工具两种截然不同的副作用（一个建卡、一个不建卡），收据总结与错误提示都要分叉，容易误用；且「不建卡」的调用却叫 `create`，语义拧着 |
   | (c) 让 AI 在正文里说「我建议建卡」 | 解析自然语言 | **否**：不可靠，且仓库明令不要在循环里做这类启发式特判 |

   **采用 (a)**：`board_propose_create({title, kind, description, project?})`，
   **不产生任何写盘、只登记一条待确认提议并出 B 卡**。
   AI 判据写进工具描述：「只有当你提议的是**用户从没提过**的新需求时才用它；
   若用户已经提出、你要把它落成卡，用 `board_create`（会建草稿，走 C 卡确认）。」

**这样两条前端文案都不需要改**：B「不建」→ 板上确实什么都没有（因为工具没写盘）；
C「确认成立」→ 一张已存在的草稿转正。界面零改动，出哪张卡由主进程按上表决定。
- 依据：用户 2026-12-04 拍板。
- 不做会怎样：会出现「草稿已建但 B 卡说『板上不留』」或「B/C 重复确认同一次建卡」。

---

## 8. 后果

### 换来什么

- 五张卡从「预览专用」变成真链路：**AI 的提议能被人看见、人的决定能被 AI 拿到**；
- 复用既有 40 条通道与全部守卫，新增的只有**一个 resolve 通道 + 一个组合写入口 + 五个协议类型**；
- 「人确认」在数据上可追溯（`toolUseId` + 边车终态），事后能答「这条卡是谁批的、批的哪条提议」。

### 牺牲什么

- **`DisplayBlock` 扩大**（四方共用协议的固有代价，`shared/AGENTS.md` 要求改字段前 grep 全部消费方）。
  **但实测 `mobile/` 不消费 `DisplayBlock`**（`grep -rn "DisplayBlock" mobile/` 零命中，
  它走独立的 `shared/remote-views.ts:49` 的 `PromptView`），所以这一项的实际代价**只在
  `main/` + `renderer/` 两侧**，手机端无需同步适配。见 §11-①；
- **`chat.tsx` 的 prototype 分支要重构**：从「只在渲染层」变成「渲染层 + 主进程重建」，
  那段 262-285 行的注释与理由全部作废，必须改写；
- **E 卡不落盘**选择了「刷新即消失」，用户重开对话看不到「AI 刚才动过卡」的提示——只能去板上看。

### 留下的债

1. `'done'` 已随本轮前端类型修正（`store/chat.tsx:333-334` 去掉自造 `'done'`，**`to` 只留四个真列、
   不加任何结项标记**）**清理**；
   **dev-mock 数据待归一**（`dev-mock/board-data.ts` 与 `data.ts` 里遗留的 `'done'` 字样需一次性替换，
   否则预览页会遇到已不存在的列值）。
2. N3 只做精确判重，模糊相似（「登录页改版」vs「登录界面改造」）依然会重复建卡；
3. `confirmed` caller 是第三种身份，`requireHuman` 的语义变成「requires human decision」而非
   「requires human caller」，需要把相关注释一起改准，否则下一个人会误读。
4. **`runBoardCreate` 的 `draft: true` 是结构性写死**（`tools.ts:2700`，不是可配置项）。
   将来若要支持「AI 建正式卡」，**必须走 `confirmed` 身份、由人确认后再建**，
   **不能**把这个写死值放开成参数——放开就等于给 AI 开了一条绕过「AI 只能建草稿」黑名单的路径，
   而且 `board_create` 这个工具名本身也会变成「有时建草稿、有时建正式卡」的双义入口，
   与 N8 已定的「一个工具一种副作用」原则冲突。见 §7-N8 的 (a)/(b)/(c) 方案对比。
5. **`board.json` 的 `lastSeq` 存在内存与磁盘不同步的边界，暂不修**（2026-12-04 记录）。
   现象：`board-store.ts` 的 `nextSeq()` 在内存里递增 `lastSeq` 再随 `persist()` 落盘，
   但把 `board.json` **手工 cp 回滚成旧文件却不重启进程**时，内存里的 `lastSeq` 仍是较大的值，
   于是下一次建卡拿到的 `seq` 会比磁盘记录的 `lastSeq` 大——出现「卡号空洞」的观感。
   为什么现在不改：`ensureLoaded()` 有 `loaded` 保护、只从盘加载一次；备份/导入都不替换
   `board.json`（导入只碰 chats / personas）；真实用户路径碰不到「换盘不重启」。
   只在开发时手工 cp 回滚 + 不重启才复现。真要做可加「persist 前用磁盘 lastSeq 兜底取 max」，
   但会引入一次额外读盘，收益极低。

---

## 9. 怎么验证

| 要证明的事 | 验证方式 | 判定 |
| --- | --- | --- |
| 五张卡进协议后四方都编译得过 | `cd apps/desktop && pnpm typecheck` | 退出码 0；`mobile/` 无 TS 报错 |
| 提议不会被静默丢弃 | 真机启动（`pnpm dev -- --remote-debugging-port=9500`），让 AI 调 `board_propose_create` | 会话里出现 **B 卡**，`board.json` 里**确实没有**新卡（该工具不写盘） |
| N8 分工规则能机械判别 | 分别让 AI 调 `board_create` 与 `board_propose_create` | 前者出 **C 卡**（板上已有张 `draft:true` 草稿），后者出 **B 卡**（板上无卡）；**不需要读 AI 的任何自然语言** |
| 确认后确实落板且认领给本会话 | 点「创建并认领」→ 打开看板 | 板上出现正式卡（非半透明），`claims` 含本会话 id |
| C 卡不会绕过人类黑名单 | 直接对 `taskboard:confirm-draft` 传 AI 身份 | 返回 `forbidden`；只有 `confirmed` caller 能过 |
| stale 不会造成倒退 | 出 F 卡后手动把卡拖到别的列，再点「确认推进」 | 卡转「已过期」，**列不变** |
| 锁检查真的在入口 | `grep -n "historyLocked()" main/services/chat.ts` | 在 `chat:resolve-req` 处理函数内命中 |
| 没有新增第四处手写写盘 | `grep -rn "tmp + renameSync\|renameSync(" main/services/board-*.ts` | 零命中（只有 `writeFileAtomic`） |
| 复用的通道确实是人类身份 | `grep -n "BOARD_HUMAN_CALLER" main/services/board-ipc.ts` | `create`/`claim`/`confirm-draft`/`add-decision`/`set-column` 五处命中 |

---

## 10. 分期

前端已验收，建议按「能否被用户看见」分期：

- **M1（让提议可见）**：协议 5 类型 + 边车 + 主进程提议登记与重建。
  **不新增任何看板写入**（关于 `board_create` 既有副作用的裁定见下方「M1 的副作用边界」）。
  验收标准：五张卡在真机上出现、重开能还原、点按钮只转终态（此时仍未落板）。
- **M2（让确认生效）**：`confirmed` caller + `chat:resolve-req` + `confirmCreateAndClaim` /
  `confirmDraftAndClaim` + stale 检测 + 锁检查 + **修正 `tools.ts` 的 `draft:true` 注释（见下）**。
  验收标准：§9 前五行全绿。
- **M3（打磨）**：N3 判重函数、E 卡只讲换列（`closed` 字段不采用，见 §7-N2）、N5 注释修正、dev-mock 的 `'done'` 归一。

### M1 的副作用边界：`board_create` 现在就会真建草稿，算不算 M1 副作用？

**答案：(b) —— 接受「草稿落板属于既有 AI 行为，不属于本方案新增副作用」，M1 不动它。**

理由（先摆事实，再说判断）：

**事实一：`board_create` 今天就落盘，与 M1 无关。**
`runBoardCreate` 里 `draft: true` 写死（`tools.ts:2700`）→ `createCard()` → `persist()`
（`board-card.ts` 内 `if (!persist())` 分支，写 `board.json`）。这条链**在 M1 之前就已经存在并生效**，
不是 M1 引入的。

**事实二：那张草稿的归属状态正好是「等 C 卡确认」。**
`createCard` **不调用 `touchClaim`**（9 个写入口里只有换列/改工作项状态/写评论/挂提交/写决策/
回刷里程碑/写验收会调它，见 `grep touchClaim(` 结果），所以草稿建出来后
`claims` 为空、只有 `sessionId`（来源标记，`board-protocol.ts:666-667` 明写「这张卡是从哪个对话里提出来的」）。
也就是说：**草稿已经存在、但还没人认领**，这恰好就是 C 卡要提醒用户处置的状态。
M1 只是**让这个既有状态第一次被人看见**，没有新增任何写入。

**事实三：若 M1 去拦 `board_create`（方案 a），会直接推翻 N8。**
N8 已定「`board_create` → 出 C 卡」，C 卡的前提是**草稿已经存在**。
若 M1 再加一道「只登记提议、连草稿也不建」，则：
- C 卡指向的卡不存在 → C 卡永远出不来；
- `board_create` 的收据（`summary:'已建草稿卡'`，`tools.ts:2733`）变成**撒谎**，
  AI 会以为卡已建、后续调 `board_move` / `board_comment` 会全部 `not-found`；
- 等于把 N8 的判别规则（靠工具调用事实）又一次改成「靠参数/拦截」，回到已否掉的 (b) 方案精神。

**结论**：M1 阶段 `board_create` 照常建草稿、照常落盘。**M1 的「不写板」应精确表述为
「不新增任何看板写入路径」**，而不是「M1 期间板上不会有任何变化」。
后者做不到，且若强行做到就会毁掉 N8。

**顺带一条判据（M1 验收时用来证明自己没越界）**：
M1 前后对比 `board.json`，**唯一允许的变化是 `board_create` 产生的草稿卡**
（`draft: true`、`claims` 为空、带 `sessionId`）。若出现以下任一，就是 M1 越界了：
- 板上出现**非草稿**卡（说明确认写入被提前接了）；
- 草稿的 `claims` **非空**（说明提前调了 `claimCardByHuman`）；
- 出现新的 `decisions[]` / `verdicts[]` 条目（说明 D/F 提前接真写入）。

### M2 必须同时修正 `tools.ts` 的两处措辞（同一件事，两个位置）

**为什么是两处**：黑名单理由「AI 只能建草稿」在这个文件里出现了**两次**，
一处在代码注释、一处在**给 AI 看的工具描述**里。后者更危险——它会直接影响 AI 选哪个工具。

---

**第 1 处：`tools.ts:2699` 的代码注释**

现文：`// **恒为草稿**：AI 只能建草稿，要用户点确认才成真卡（五条黑名单之一）。`

问题：「AI 只能建草稿」的理由默认「AI 唯一的建卡入口只能产草稿」，加了 `board_propose_create`
后这句话失效，留着会被误读为「多了一条绕过黑名单的路」。

**改后准确措辞（照此落地）**：

```
    /*
     * **本工具恒为草稿**：`board_create` 是「AI 要把讨论落成卡」的入口，产出的必然是
     * `draft: true`，要用户点确认才成真卡（五条黑名单之一）。
     *
     * 这里**不是**「AI 只有这一个建卡入口」的意思了——自 `board_propose_create` 起有两个：
     *   · `board_create`：要落卡 → 建草稿（本工具，走 C 卡确认）；
     *   · `board_propose_create`：只想提议、不想在板上留下任何东西 → **不写盘**，只登记提议（走 B 卡确认）。
     * 两者**都不产出正式卡**，黑名单的实质是该值写死、没有任何参数能放开它，
     * 而不是「入口只有一个」。要建正式卡，只能由用户在卡上点确认后走 `confirmed` 身份。
     */
    draft: true,
```

---

**第 2 处：`tools.ts:769` 的工具描述（**必须同时改，否则 AI 会选错工具**）**

现文：
```
'AI 只能建草稿：**不能确认草稿卡、不能删卡**。建卡前最好先用 board_search 确认没有重复的。\n\n'
```

问题：这是写给**模型**读的。新工具加入后若此处仍只提「AI 只能建草稿」，模型会：
① 不知道 `board_propose_create` 的存在（除非新工具自己的描述够醒目）；
② 在「用户没提过、我想提议」的场景仍然去调 `board_create` → **板上多出一张用户没要的草稿**，
而 B 卡本该是「不建卡只提议」。

**改后准确措辞（照此落地）**：

```
      'AI 建卡有两条路，按「要不要在板上留下东西」选：\n' +
      '· 要落卡（讨论已成型）→ 用**本工具** `board_create`：建 `draft: true` 草稿，走「草稿转正」确认；\n' +
      '· 只想提议（用户还没认可这件事）→ 用 `board_propose_create`：**不写盘**，走「建卡确认」。\n' +
      '**两条路都产不出正式卡**：不能确认草稿卡、不能删卡，正式卡只能由人在卡上点确认。\n' +
      '建卡前最好先用 board_search 确认没有重复的。\n\n'
```

**为什么这条也放 M2 而不是 M1**：M2 才让 B/C 两条路都跑起来（M1 只有提议可见）。
但**两条路的语义在 M1 就已经同时存在**，所以两处措辞**最迟 M2 落地前必须改完**，
不能拖到 M3——否则中间会有一段时间代码里写着「入口只有一个」而实际有两个。

**验证**：
```bash
cd apps/desktop/src
grep -n "AI 只能建草稿" main/services/tools.ts    # 期望：零命中（两处旧措辞都已消失）
grep -n "board_propose_create" main/services/tools.ts | head
```
两条都满足，才说明新工具与其分工说明同时落地了。

### M1 开始前必须做的确认动作（各一条命令 / 一个观察）

**① `mobile/` 兼容性 —— 已查实为「无风险」，只需一次复核即可关闭**

```bash
cd apps/desktop/src && grep -rn "DisplayBlock" mobile/ ; echo "退出码 $?"
```
- **判定**：输出为空（零命中）→ 手机端不消费 `DisplayBlock`，加 5 个 kind **对手机端零影响**，
  本项可关闭，M1 不需要为它做额外工作。
- **若输出非空**（说明手机端确实在读 `DisplayBlock`）→ **立刻停下**，先读那个消费点
  是否对未知 kind 有兜底；无兜底则 M1 必须同时补手机端兜底分支，否则手机端会渲染崩溃。

**② 重建时序 —— 已查实为「同文件同一次原子写」，只需一次复核即可关闭**

```bash
cd apps/desktop/src && grep -n "writeFileAtomic(fileForId" -A 1 main/services/chat-store.ts
```
- **判定**：命中且实参是 `JSON.stringify({ ...s, messages: live }, …)`
  → 整个 `StoredSession`（含边车）一次写出，**提议写入与 messages 不存在跨文件时序问题**，本项关闭。
- **若该行不再是整体对象展开**（将来有人改成分别写两份）→ 提议边车与 messages 就会有时序窗口，
  M1 必须重新设计写入顺序。

**③ 真正要盯的 M1 风险（不是上面两条）：`toDisplayMessages` 的位置参数错位**

```bash
cd apps/desktop/src && sed -n '131,161p' main/services/chat-display.ts && sed -n '475,488p' main/services/chat-display.ts
```
- **观察**：这两个片段必须**同一次都改到**（形参表 + `displayOf` 的实参串）。
  例：`autotasks` 与 `asks` 都是 `Record<string, …>` 类型，位置插错 TS 不报错，
  运行时表现是「问答卡的答案显示到了定时任务卡上」这类**静默错位**。
- **验收判据**：改完必须构造至少两条不同类型边车（如一条 `asks` + 一条 `reqproposals`），
  重开对话确认两者都还原到各自卡片上，而不是互相串。

---

## 11. 已核实 / 仍未核实

### 已核实（本文档每条结论的出处）

- 五张卡的字段定义：`renderer/src/store/chat.tsx:286-365`
- 「都不落盘、只有 dev-mock 造」：`store/chat.tsx:262-285`
- 协议五列与 cancel 不在链上：`shared/board-protocol.ts:39-67`
- AI 往前只能推一格、不能用 cancel：`main/services/board-card.ts:391-424`
- 草稿转正仅人类 + 顺带前进一列：`board-card.ts:323-355`
- 人工指派仅人类、替换语义：`main/services/board-claim.ts:56-95`
- 决策三档真值：`main/services/tools.ts:659-663`；前端三档：`store/chat.tsx:317`、`i18n/fork.ts:1065-1067`
- 五个写操作均以 `BOARD_HUMAN_CALLER` 走 IPC：`main/services/board-ipc.ts:129-192,233-236`
- 结项不查 `historyLocked` 的论证：`board-card.ts:660-676`
- `pendingNotices` 队列：`background-tasks.ts:53`，取走点 `agent-loop.ts:167`
- `persist()` → `writeFileAtomic()`：`board-store.ts:291` 及其文件头 55-57 行
- `board_create` **无 `draft` 参数**（只有描述里提到）：`tools.ts:775-796`

### 仍未核实（落地前必须查）

> 原本在这里的三条已在 2026-12-04 逐条查实，结论如下；**M1 开始前无剩余阻塞项**。

- ~~`mobile/` 对未知 `DisplayBlock` kind 的兜底行为~~ → **已查实，无风险，不需要动作**：
  `mobile/` **不消费 `DisplayBlock`**，它走独立的 `shared/remote-views.ts:49` 的 `PromptView`
  （判定依据：`grep -rn "DisplayBlock" mobile/` **零命中**；`mobile/cards.tsx:113` 的
  `switch (view.kind)` 分支是 `ask|plan|mount|dispatch|autotask|agent`，与 `DisplayBlock` 的 kind 集合无交集）。
  所以五张卡进 `DisplayBlock` **不会**给手机端增加任何处理负担或崩溃风险。
  （附带发现，与本方案无关、不在范围内：`mobile/cards.tsx` 的 `switch` 缺 `default` 分支，
  若将来新增 `PromptView` 变体会返回 `undefined`。**本方案不涉及，不修。**）

- ~~`taskboard:*` 读写与 `chat-display.ts` 重建的时序依赖~~ → **已查实，无跨文件时序问题，但有参数错位风险**：
  - 边车与 messages **在同一个对话文件里、同一次原子写**完成：
    `chat-store.ts:640` 是 `writeFileAtomic(fileForId(id), JSON.stringify({ ...s, messages: live }, …))`
    —— 整个 `StoredSession`（含全部边车）一次写出，**不存在「messages 写了、边车没写」的中间态**。
  - 重建在回合外只发生在 `loadDisplay`（`chat-display.ts:466`），且在 `!busySessions.has(sessionId)` 时才自愈，
    **不会与进行中的回合竞争**。
  - **真正的风险在这里**：`toDisplayMessages` 是 **13 个位置参数**的函数（`chat-display.ts:131-160`），
    新增 `reqproposals` 必须插在调用链正确位置（`displayOf` 里 `:475-487` 那一串实参），
    插错一个位参数会**静默错位**（TS 只在类型不同的位置报错，同为 `Record<string,…>` 的两处不会报）。
    这是 M1 里最需要盯的一处，落地时必须一口气改两处签名+实参。

- ~~`normalizeCard` 能否直接复用~~ → **已查实：不能复用**，见 §7-N3 的核实结果。
  判重函数需新写，全仓无现成实现。

---

## 12. 一页速览

```
缺的三样：提议能下发 / 确认能落板 / 确认走可审计身份
新增：一个通道 chat:resolve-req + 两个组合写入口 confirmCreateAndClaim / confirmDraftAndClaim
      + 一个新工具 board_propose_create（不写盘，只出 B 卡）
五张卡：B 建卡+认领  C 转正  D 决策入库  E 通知(F 的反面)  F 过质量门
出哪张卡的判据：靠工具调用事实（board_create→C，board_propose_create→B），不读 AI 自然语言
三处不一致：stage 'acceptance'→'detail'（改前端）· reqmove 'done'→四个真列、无结项标记（M3 已定，前端另改）· cancel 不在列链
四条铁律：不塞旧字段 / 不新增写盘例外 / 锁加在 resolve 入口 / 不在 loop 里 if-else
八项已定（2026-12-04 拍板）：N1 confirmed 身份 · N2 结项不进 E 卡（M3 改判，原定 closed 标记）· N3 精确判重(需新写函数)
                        · N4 保留进列 · N5 改注释 · N6 不加 reason/scope · N7 替换语义 · N8 按工具判别
M1 前无阻塞项：mobile 不消费 DisplayBlock；边车与 messages 同一次原子写
M1 唯一要盯：toDisplayMessages 是 13 个位置参数，改签名与实参必须同一次完成
M1 副作用边界：board_create 照常建草稿（既有行为，非 M1 新增）；拦住它会毁掉 N8 的 C 卡
  验收判据：M1 前后 board.json 唯一允许的变化 = 一张 draft:true / claims 空 / 带 sessionId 的草稿
M2 必须改两处措辞（都要改，否则 AI 会选错工具）：
  tools.ts:2699 注释「AI 只能建草稿」→「本工具恒为草稿；想只提议用 board_propose_create」
  tools.ts:769 工具描述「AI 只能建草稿」→ 两条路分工（要落卡→board_create；只想提议→board_propose_create）
  理由：第二个入口出现后，旧措辞会被读成「多了一条绕过黑名单的路」，实际 draft:true 仍写死
```