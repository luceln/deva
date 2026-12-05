# 结项产物流回成项目记忆

> 状态：已落地（`main/services/board-closeout-memory.ts`）
> 日期：2026-12-05
> 取代检查：见文末「取代检查」一节 —— 与 [结项候选 · AI 生成方案](../archived/2026-12-04-closeout-ai-candidates.md)（**该 note 已于 2026-12-05 被 [结项改走会话内嵌卡](../implemented/2026-12-05-closeout-inline-card.md) 完全取代、移入 `archived/`，仅作历史**）
> **不是同一件事，各留各的，互相链接**；其余搜到的均无关，**不触发取代/部分取代处理**。

---

## 问题

结项四组内容（`stable1` / `stable2` / `improve1` / `improve2`）入库之后，**没有任何读取方**。

这不是「价值薄」，是**回路断了**。实测三条：

1. `grep -n "closeout" main/services/tools.ts` 在 3831 行里命中 **0 次** —— AI 侧 15 个 `board_*` 工具全都读不到 `card.closeout`。
2. `board_list` / `board_search` 的候选集是 `listCards()`，它**把已结项的卡过滤掉了**
   （`board-store.ts:662`：「已结项的卡不在里面（见 `BoardCard.closedAt`）。要取单张（含已结项）用 `getCard`」）。
3. 全仓唯一读 `closeout` 的地方是 `board-archive.ts:151` 的 `delete c.closeout` —— 重新打开卡时**清空它**。

用户确认完，内容进了 `board.json`，然后再也出不来。这正是文章 `.deva/art/article.md:39` 警告的状态：

> 第四层：反馈学习层。……CR 评论、issue 对话、验收记录、自恢复日志和人工修正，如果只留在过程里，需求结束就蒸发了。
> **没有这一层，系统就是无状态的，每个需求都得从零开始。**

## 为什么这样做

### 文章的方向是明确的：结项产物不是给人看的存档，是给下一个需求当上下文的原料

`.deva/art/article.md:180` 原文：

> 这个过程完成后，3.1 里描述的闭环就真正合上了：**结项蒸馏出的稳定知识回到长期 wiki，成为下一个需求进入时的「长期业务知识」背景拉取来源**。每做一个需求，Agent 理解业务的基线就高一点，人需要解释的上下文就少一点。

配套定位：结项是反馈学习层的**唯一兑现时刻**（`:49`「反馈学习层贯穿始终，在结项时集中兑现」）。

**但文章自己就把三问答分了三条出路**（`:172-177`）：稳定知识 → 长期 wiki；流程改进 → skill/prompt；**一次性材料 → 归档，没人读**。所以「四组走同一条路」这个前提本身就是错的 —— 这也是本方案最后分成 P0/P1 两条路的直接来源。

### 走记忆层，是因为它是唯一「今天就能接上、且不碰已验收屏」的落点

现有三个可注入的位置，逐个对过：

| 落点 | 能不能承接 | 判断依据 |
| --- | --- | --- |
| **记忆层**（`memory.ts` + `listing.ts`） | ✅ 选它 | **不走 system prompt**，随消息附带索引块（`chat-turns.ts:723`「记忆在 system 里只有固定的规则段，条目随消息下发」）；`feedback` 类**会附正文**（`listing.ts:208`），不需要 AI 再去 `memory_read`；`diffListing` 增量发送，重发同一条免费 |
| 项目文档注入（`project-doc.ts`） | ❌ 不用 | 它读的是**磁盘上的 `AGENTS.md`**（`PROJECT_DOC_NAME = 'AGENTS.md'`），`closeout` 在 `board.json` 里 —— 要接就得**新造生成器**，不是复用 |
| 会话上下文 | ❌ 不用 | 从不跨会话；已结项的卡不再广播，连「直播」也接不上 |

记忆层那条更轻：**不改 system、不动提示缓存前缀**，所以是唯一零风险落点。

### 大厂的做法支持「自动注入」，而且我们比他们更有条件

调研（完整出处见文末「调研依据」）三个结论直接定了方向：

1. **AI 编码工具的共识是「默认自动注入」**，不是等人引用：CLAUDE.md 启动时全量拼接、Codex 的 AGENTS.md 每 run 建一次指令链（硬预算 32 KiB）、Cursor 的 `globs` 自动附加、Cline 的 `paths:` 命中即激活、Copilot 的 instructions "automatically added to requests"。
   **反例清楚**：Aider 的 `CONVENTIONS.md` 必须 `--read`、Cody 靠 `@`-mention —— 这类机制实际使用中经常不生效（Cursor 论坛有用户原话 "they NEVER apply, unless I manually mention them inline"）。
   → 否掉了「只做结项页面翻历史」那条路。
2. **ADR 的正确用法是「按我要改的文件反查」，从不常驻**，而且 `adr-tools` 跑了 14 年**没有任何 lint/verify 命令**能查「取代链断了」（命令全集只有 `new/link/list/init/config/help/generate/upgrade-repository`）。
   → `stable1`/`stable2` 这类事实性知识走「可检索，不常驻」（P1），不做常驻注入；也**不设计「新结项必须引用旧结项」这类强制链**。
3. **复盘领域唯一写死的硬机制是「action item → owner + tracking bug」**（SRE Workbook ch.10：「Without a formal tracking process, action items from postmortems are often forgotten」）。
   → **不学**。我们没有 tracker，而且结项是人做的终点、不是下一件事的起点 —— 把 `improve2` 变成待办就是**给用户派活**。
   能借的只有 SRE 那句 "An unreviewed postmortem might as well never have existed"，而**我们的读者是 AI，不需要「想起来读」，可以直接自动注入**。

## 用户的四个决定

下面四条是**用户亲自拍的**，不是推导出来的，落地不许改：

### 决定 1 · P0 走 B 优先，会话不存在才回退 A

用户原话：「**b吧，如果会话不存在那就备用呗**」。

- **B（主路）**：交回原会话。`enqueueNotice` 合成一条 `NOTIFY_MARKER` 开头的 user 消息
  （`background-tasks.ts:172`），渲染成**一行系统通知**（`chat-display.ts:365`，不是用户气泡），`wake:true` 触发回合，
  让会话里的 AI 自己调 `memory_write`。
- **A（回退）**：`getSession(sid)` 取不到才走 —— 主进程一次性调用（不带工具）输出 JSON，自己 `writeMemory`。
- 判定函数 `liveSession`（`board-closeout-memory.ts:166`）**只看 `getSession` 有没有这张会话**，与繁忙无关。
- 投递失败（极少）会**继续往下走 A**，不静默丢掉这次回流。

**为什么 B 优先**（三条硬理由，来源是我方既有实现而不是偏好）：
- 用户看得见：AI 写完后回复与工具调用照常展示在对话里；
- 不伪装成用户说的话：`NOTIFY_MARKER` 是系统通知形态，正文只陈述「#N 刚结项」，不写「用户希望/用户认为」；
- 复用既有实现：`board-claim.ts:140` 用 `enqueueNotice` 解决的是同一个问题「有事告诉某个会话，等它空闲时跑一轮」。

### 决定 2 · 会话忙不降级到 A

会话忙时靠 `historyLocked()` **留队列**：`background-tasks.ts:164` 的 `if (historyLocked(sessionId)) return`，
通知留在 `pendingNotices` 里等空闲。

**不降级 A 的理由**：会与「会话里 AI 之后的动作」**重复写**同一批记忆。会话还在（只是忙），
它迟早会写；主进程这时抢着写一遍，等于两份。

### 决定 3 · 只写 `improve1` / `improve2`

**不写 `stable1` / `stable2`**。

- `improve1`/`improve2` 是**行为约束**（下次该照做/该避免），每条都该对后续回合生效 → 进记忆。
- `stable1`/`stable2` 是**事实性知识**（「看板按职责拆成 14 个模块」），量大、只在做相关的事时才需要 → 走 P1「按需可查」。
- 代码上就是 `memoryItems(closeout.improve1)` / `memoryItems(closeout.improve2)` 两行（`board-closeout-memory.ts:96`）。

### 决定 4 · 接受「项目记忆预算会被吃满」

用户接受这个已知代价，靠**现有的归纳机制**管膨胀（`memory-condense.ts:116` 的 `condenseMemories`）。
详见下面「后果」。

## 考虑过哪些替代方案（及否掉原因）

| 方案 | 否掉原因 |
| --- | --- |
| **A. 结项产物写进 `AGENTS.md`** | ❌ **最诱人也最危险**。① `project-doc.ts:232` 明写「单份的首行必须与改动前**逐字节相同** —— 提示缓存以字符串前缀判断是否复用」，往文件里追加内容会改变内容本身，**所有已有会话的提示前缀全部失效、每轮全量重算**；② `AGENTS.md` 是团队共享的项目文件，根 `AGENTS.md` 明写「不要未经用户要求自行改写它」。 |
| **B. 变技能**（`skills.ts` 的 `upsertSkill`） | ❌ 超边界且无质量门。`improve1`/`improve2` 是**用户在这张卡上填的经验**，不是技能作者写的操作规程；自动变成技能等于「随手填的一句话进了全局能力层」。用户的确认是「这句话对不对」，**不是「它该不该成为规程」** —— 两件事。 |
| **C. `improve2` 变 ticket / 待办**（照 SRE 的 owner+tracking bug） | ❌ **给用户派活**。我方没有 tracker；且结项是终点不是起点。这正是反复被否掉的那类「自行添加新功能」。 |
| **D. 全量注入所有历史结项** | ❌ 预算爆炸 + 噪声。`stable1` 十次结项就几十条，全量注入会把真正该生效的 `improve` 挤掉（Codex 的 32 KiB 硬上限、Copilot Memory 的 90 天过期都为此存在）。 |
| **E. 只做「结项页面能翻到历史」** | ❌ 实测连 AI 都读不到（`tools.ts` 里 `closeout` 命中 0 次），人更没有入口 —— `listCards()` 过滤掉结项卡，界面上只有归档页能列，而那里只显示「重新打开」。这就是「存起来给人看」，用户初步判断里的最弱那条。 |
| **F. 新做「结项库」独立界面** | ❌ 越过「不设计新界面」。且在没想清「谁读」之前先做入口，是本末倒置。 |
| **G. 结项产物允许 AI 修改** | ❌ 破坏终态不变量。`board-card.ts:679` 明写「结项是终态，4 项是这张卡的结论，不覆盖原 `closeout`」。 |

## 落地

### P0 · 回流（本次主体）

新增 `main/services/board-closeout-memory.ts`（约 400 行），导出 `reflowCloseoutToMemory(card, lang)`。

**调用点在 IPC 层，不在 `closeoutCard` 里**（`board-ipc.ts:298`）：
`closeoutCard` 是纯领域写操作，不该知道「会话 / 模型 / 记忆」这些概念 —— 与人指派成功后
`board-claim.ts` 调 `notifyBoardClaim` 是同一个形状。

**不阻塞结项**：调用方 `void` 掉它、不 await；且**回流失败绝不能影响结项**（结项已是终态，回流只是附加值），
所以外面套了 `try/catch` 只报 warn。

```ts
// board-ipc.ts:292-302
if (r.ok || r.reason === 'write-failed') {
  const card = r.ok ? r.card : (r as { card?: BoardCard }).card
  if (card) {
    try { reflowCloseoutToMemory(card) }   // 不 await
    catch (err) { console.warn(...) }      // 回流失败不影响结项
  }
}
```

**项目 root 取「卡所属项目绑定的目录」**（`projectRootOf`，`:107`），不是「当前挂载的工作区」——
回流可能发生在用户切到别的项目之后，用卡所属项目才符合「这条经验属于这个项目」的语义。
项目没绑目录 → **直接跳过**，不写到全局/角色（那是别人的地盘）。

**标题与正文格式**：A 路（主进程）的 system prompt 规定只输出 JSON
`{"items":[{"title":…,"body":…}]}`，正文按记忆类型要求写「规则 / 原因 / 何时适用 / `> 来自结项 #N`」。
`title` ≤ 60 字、`body` ≤ 1500 字（`memory.ts:66-67` 的常量）。

### P1 · 让 `stable` 两组可检索（同批落地）

| 改动 | 位置 | 内容 |
| --- | --- | --- |
| `board_get` 输出结项结论 | `tools.ts:2142`、`:2164` | 已结项时追加 `## 结项结论` 四组；**未结项卡不出现该段**（反向验证） |
| `board_search` 纳入结项卡 | `tools.ts:2289` | `listCards()` → `[...listCards(), ...allClosedCards()]`（`allClosedCards` 在 `:2222` 已有）；结项结论**参与匹配**，但只附「已结项 · N 条结论」摘要、**不塞全文** |
| **`board_list` 不动** | `board-store.ts:662` | 结项卡不在里面是对的。过滤不能少：不过滤会「关掉了又闪回来」（广播把卡又画回列里）。**这是已定不变量的延伸，不是本轮新增** |

### 一处跨层搬迁：`closeoutItems`

从 `renderer/src/redesign/board-shared.ts` 搬到 `shared/board-protocol.ts:303`，渲染层在
`board-shared.ts:520` re-export 保持旧 import 路径可用。

**理由不是「规则说不行」，是技术限制**：`board-shared.ts:11` `import type { LucideIcon } from 'lucide-react'`、
`:12` `import { Inbox, … } from 'lucide-react'`（渲染层图标）。**主进程加载这个文件会直接崩** ——
不是 lint 报错、不是架构洁癖，是运行时炸。所以主进程要复用这个纯函数，就必须把它挪到一个
四方都能 import 的文件里（`shared/AGENTS.md` 的边界正好是「类型定义、协议常量、纯函数」）。

**别想着搬回去**：只要主进程还要用 `closeoutItems`（P0 的 `memoryItems` 就靠它），
它就不能住在 import 了 `lucide-react` 的文件里。

**为什么值得复用而不是各写一份**：`board-shared.ts:499` 的注释当初就写了
> 「结项表单用 `\n` 存「一组多条」，只读展示要按 bullet 逐条列 —— 这里统一口径，结项面板只读、
> 以及**将来别处要读 `card.closeout.*` 都走它**，别各写一份 split。」

出题时就给第二个读者预留了口径，现在那个读者真的来了。

## 后果

### 换来什么

- 结项产物从「AI 永远读不到」变成「`improve1`/`improve2` 后续每个回合都在上下文里」（P0），
  以及「`stable1`/`stable2` 按需可查」（P1）。
- 不新增通道、不改 `closeoutCard`、不加界面元素、不动 `board_list` 过滤。
- 失效模式温和：回流失败只 warn，结项照常成功；最坏情况 = 回到落地前的状态。

### 牺牲什么（已知代价，用户接受）

**项目记忆预算会被吃满**：项目层是 **60 条 / 3000 字**（`memory.ts:72-73` 的
`PROJECT_MEMORY_MAX_ENTRIES` / `PROJECT_MEMORY_INDEX_BUDGET`），本质是为「少量精炼结论」设计的，
不是为「长期累积大量经验」。

一条 `improve1` 若有 5 句、每句 30 字就是 150 字；十次结项会吃掉 3000 字预算的一半以上。
缓解靠**已有的归纳机制**（`memory-condense.ts:116` 的 `condenseMemories`）—— 让现成的归纳去管理膨胀，
而不是我们另做一套淘汰策略。

**这条要记住的判断**：如果哪天发现记忆预算真的长期吃满、归纳跟不上，正确的下一步是
「每个项目只保留最近 N 次结项的 improve」这类淘汰策略（成本明显上升），
**而不是**回头改这个决定的方向。

### 留下的债

1. **A 路（主进程一次性调用）是重复实现**：B 路让模型自己判断「该新增还是该更新哪条」，
   A 路要在主进程里复现同一套判断（`writeMemory` 报 `duplicate` 时拿回执里的 id 再试「更新」）。
   两份会漂，**但 A 路是回退路径、很少走**，接受这个成本比「为了统一而让 A 路依赖会话」要好。
2. **回流质量依赖被填的内容**：`improve1`/`improve2` 空着就是 `null`（两条路都不走，省一次调用）；
   填得含糊，写进去的记忆也含糊。**这是用户输入质量的问题，不是机制能解决的**。
3. **P1 没有「结项产物不被重复采纳」的机制**：同一张卡的回流在 B 路会由模型自己判重、
   A 路靠 `duplicate` 回执兜，但**两次结项之间没有跨卡去重**。多次结项写出相近记忆是可能的，
   靠归纳合并。

## 怎么验证

### 判据（可复现）

```bash
node .deva/qa/check-closeout-reflow.cjs
```

**实测结果：`===== 总计 PASS=30 FAIL=0 =====`**（四条断言组，各自独立子进程 + 独立 `DEVA_HOME`，
因为 `board-store` 懒加载不跨进程复用）：

| 组 | 断言内容 | 其中反向验证 |
| --- | --- | --- |
| `get` | 已结项卡：`board_get` 输出出现 `## 结项结论` 且四组各段齐全 | **未结项卡不出现该段** |
| `search` | 能搜到已结项卡（按结项结论里的词命中），附「已结项 · N 条结论」摘要 | **不塞全文**：正文原句不出现 |
| `list` | —— | **`board_list` 不出现结项卡**（确认过滤没被改动） |
| `reflow` | P0：会话存在 → 走 `session`；会话不存在 → 走 `in-process` | **两条都不该因失败影响结项** |

**这四条里有两组是反向验证**（`list` 整组、`get`/`search` 各一条）。原因：这个改动最容易犯的错
是「为了让它能被读到，把不该动的地方动了」—— 尤其是以为 `board_list` 该显示结项卡。
反向验证是唯一能挡住这种「好心改坏」的判据。

### 真机（非自动化）

- 结项一张卡后**看原会话**：出现一行系统通知（不是用户气泡），会话里的 AI 接着调 `memory_write`；
- **会话忙时结项**：通知不进队列立刻跑，等会话空闲才起；
- **会话已删除的卡结项**：走 A 路，记忆照样进（看 `console.warn` 里没有「跳过」）。

## 取代检查

按 `notes/AGENTS.md`「新增即取代检查」执行，在 `notes/proposed` / `notes/implemented` /
`notes/rejected` / `notes/archived` 搜「结项 / closeout / 回流 / reflow / 记忆 / 注入 / AGENTS.md」。

| 旧 note | 讲了什么 | 分类 |
| --- | --- | --- |
| [结项候选 · AI 生成方案](../archived/2026-12-04-closeout-ai-candidates.md)（archived，已被取代） | `BoardCloseout.tsx:74` 的假定时器换成真模型调用：候选文本**怎么生成**（输入取舍、JSON 校验、降级、出处词条） | **无关（相邻的两件事）**。它到「人确认入库」为止；本条从「入库之后」开始。**两条各留各的，互相链接，不做取代处理** |
| [项目说明沿目录链注入](../implemented/2026-11-23-project-doc-chain.md)（implemented） | 怎么把**磁盘上的 `AGENTS.md`** 沿目录链发现并注入（6 层、64KiB 预算、整份丢弃） | **无关**。同一片区域（注入）但不同对象：它管「读哪个文件」，本条管「结项产物进记忆」。本条明确**不用**这套（见「为什么这样做」的落点对比） |
| [不做动态补读目录说明](../rejected/2026-11-23-project-doc-dynamic-read.md)（rejected） | 不接 `touchedPaths` 做按需补读 AGENTS.md | **无关**。它否的是 `AGENTS.md` 的动态补读；本条走的是记忆层，不碰 `project-doc.ts` |
| [防静默失败机制](../proposed/2026-11-18-mechanism-against-silent-failure.md)（proposed） | 6 条机制防「不报错但没生效」 | **无关**（只在「回流失败只 warn」这一点上有精神关联，不构成取代） |
| `notes/archived/`、`notes/rejected/` 其余命中 | 均为其它主题的顺带提及 | **无关** |

**结论：无完全取代、无部分取代，不触发 `archived/` 搬迁。** 唯一需要做的是在本条与
[结项候选方案](../archived/2026-12-04-closeout-ai-candidates.md) 之间加互链（本文顶部已链入）。

## 调研依据

本决定背后的产品与业界依据来自一次完整调研，**原始研究稿为一次性文件、未入库**
（`.deva/` 是本地草稿区，`.gitignore:23` 的 `.deva/*` 整体忽略，只放开 `.deva/*.md` 顶层与 `.deva/qa/`）。
关键出处摘在这里，避免以后想复核却找不到：

**文章（本仓）**
- `.deva/art/article.md:39` 第四层反馈学习层「没有这一层，系统就是无状态的」
- `:49`「反馈学习层贯穿始终，在结项时集中兑现」
- `:172-177` 三问答的三条出路（稳定知识 / 流程改进 / 只需归档）
- `:179`「每一类都需要人工确认才真正写入」
- `:180`「结项蒸馏出的稳定知识回到长期 wiki，成为下一个需求进入时的『长期业务知识』背景拉取来源」
- `:198-199` 文章自认缺度量体系（所以不要承诺「用了就变好」）

**ADR**
- 原始提案（Nygard, 2011）：https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions
- `adr-tools` 命令全集（**无 lint/verify**）：https://github.com/npryce/adr-tools/blob/master/README.md
- AWS 官方 ADR 流程（code review 时拿 ADR 做依据）：https://docs.aws.amazon.com/prescriptive-guidance/latest/architectural-decision-records/adr-process.html
- `adrkit` MCP：按改动文件反查约束决策 + 显式报断链：https://github.com/mbeacom/adrkit/blob/main/packages/mcp/README.md

**GitHub / GitLab**
- 关闭原因枚举（completed / not_planned / duplicate，不是结论文本）：https://docs.github.com/en/issues/tracking-your-work-with-issues/administering-issues/closing-an-issue
- 「必填关闭原因」只对 public 仓库的表单生效：https://docs.github.com/en/communities/using-templates-to-encourage-useful-issues-and-pull-requests/syntax-for-githubs-form-schema
- GitLab Discussion Summary（一次性、会话内）：https://docs.gitlab.com/user/discussions/

**事故复盘**
- SRE Book ch.15「An unreviewed postmortem might as well never have existed」+ 复盘入库与重读仪式：https://sre.google/sre-book/postmortem-culture/
- SRE Workbook ch.10「owner + tracking number」：https://sre.google/workbook/postmortem-culture/
- SRE Book 附录 D 的 `Action Item｜Type｜Owner｜Bug` 表：https://sre.google/sre-book/example-postmortem/
- PagerDuty 复盘流程（复盘 owner 只建单、不追单）：https://response.pagerduty.com/after/post_mortem_process/

**AI 编码工具的规则注入（默认注入是共识）**
- Claude Code 的 CLAUDE.md 层级与 auto memory：https://docs.anthropic.com/en/docs/claude-code/memory
- AGENTS.md 格式与「closest wins」：https://agents.md/ ；Codex 侧：https://developers.openai.com/codex/guides/agents-md
- Cursor rules 四类（Always / globs 自动附加 / agent 判断 / Manual）：https://cursor.com/docs/context/rules
  （**注**：该页现渲染为同源产品 Grok Build 的文档，四类规则表与 Cursor 原文档一致；
  "Apply Intelligently 常不生效"的社区报告：https://forum.cursor.com/t/the-apply-intelligently-rule-application-mode/129672 ）
- Cline 的 `.clinerules` 与 Conditional Rules（`paths:`）：https://docs.cline.bot/customization/cline-rules
- GitHub Copilot custom instructions（"automatically added to requests"）：https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions
- **反例**：Aider 的 `CONVENTIONS.md` 必须 `--read`：https://aider.chat/docs/usage/conventions.html
- **反例**：Cody 靠 `@`-mention：https://sourcegraph.com/docs/cody/core-concepts/context

**记忆层产品的防噪声手段**
- GitHub Copilot Memory（默认 90 天过期、upvote/downvote、citation 对当前分支核验）：https://docs.github.com/en/copilot/concepts/agents/copilot-memory
- Letta memory blocks（常驻 + `limit` 字符上限 + `read_only`）：https://docs.letta.com/guides/agents/memory-blocks
- Mem0 的 `expiration_date`（隐藏不删除、坏日期 fail open）：https://docs.mem0.ai/platform/features/memory-expiration
- LangChain / LangGraph 的 hot path vs background 写入：https://docs.langchain.com/oss/python/concepts/memory

---

## 一页速览

```
问题：结项四组入库后没有读取方。tools.ts 全文 closeout 命中 0 次；board_list/search 过滤掉结项卡；
     唯一读是 board-archive.ts:151 的「清空它」。文章 :39 说这就是「无状态系统」。
做什么：P0 把 improve1/improve2 回流成项目记忆；P1 让 stable1/stable2 可检索（board_get + board_search）。
B 优先：交回原会话（enqueueNotice 合成 NOTIFY_MARKER user 消息 → 渲染成一行系统通知，wake:true），
       getSession 取不到才回退 A（主进程一次性调用输出 JSON 自己写）。
忙时：靠 historyLocked() 留队列（background-tasks.ts:164），不降级 A——会与会话里 AI 之后的动作重复写。
只写 improve：stable 是事实性知识，量大且只在相关时才需要，走 P1 按需查。
跨层搬 closeoutItems：是技术限制不是规则——board-shared.ts:11-12 import lucide-react，主进程加载会炸。
否掉：写进 AGENTS.md（破坏提示缓存前缀 + 篡改团队文件）/ 变技能（无质量门）/ improve2 变 ticket（给用户派活）/
     全量注入（预算爆炸）/ 只做翻历史（连 AI 都读不到）/ 新做结项库界面（越过不设计新界面）。
代价：项目记忆 60 条 / 3000 字会被吃满，靠已有的 condenseMemories 管膨胀。用户接受。
验证：node .deva/qa/check-closeout-reflow.cjs → 实测 PASS=30 FAIL=0；
     其中 list 整组是反向验证（board_list 不许出现结项卡）。
```
