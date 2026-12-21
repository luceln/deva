# 应用内嵌知识模块实施落点（#106）

> 状态：**提议（已按用户拍板与架构评审修订，待实施）**
> 日期：2026-12-20
> 唯一真值：本文是 #106 的实施落点。与 [知识平台细目](2026-12-20-knowledge-platform.md)、[反手搓质量护栏](2026-12-20-anti-handroll-gates.md) 冲突时**以本文为准**（工具名、确认卡形态、分档、字段约束）。两份细目保留「查什么」与字段定义，不再各自定义这三项。
> 取代检查：已搜 `proposed/`、`implemented/`、`rejected/`，无讲同一件事的旧 note。
> 只读调研，不写产品代码。

**术语约定**：沿用统一方案的中文业界概念；英文专业词首次出现时括注。工具名、字段名是标识符。

---

## 0 结论摘要（一页）

| 问题 | 落在哪 | 一期做不做到 |
| --- | --- | --- |
| 知识存储 | `main/services/knowledge.ts` + `~/.deva-plus/knowledge/items.json`（原子写 `writeFileAtomic`，读分三态，写带版本校验） | 做 |
| 本地检索（路 1） | 新建 `main/services/knowledge-local.ts`：复用 `walkFiles` 异步并发 + 同一张 `IGNORE_DIRS`，行级 `includes`，top-k=5，不建索引 | 做 |
| 存量知识（路 2） | 结项 `closeout` 的 `stable1` / `stable2`（只读 `card.closeout`）；`notes/implemented`；高频记忆只读 `readMemories` | 做 |
| 网络检索（路 3） | 复用已连接的 anysearch MCP 工具，名字从 `mcp.ts` 路由表动态找；**主进程没有现成客户端** | 做，需确认卡 |
| 确认卡 | **新增两种提议卡**：`reqknowledge`（知识入库）、`reqresearch`（联网调研确认）；复用 `reqproposals` 边车与 `chat:resolve-req` | 做 |
| 上下文简报 | `shared/research-brief.ts` 类型 + `main/services/research-brief.ts` 生成器（工具 `knowledge_brief`）；同时落一份会话文件 | 生成器做；校验器留给 #100 |
| 工具面 | 新增 4 个工具 `knowledge_search` / `knowledge_get` / `knowledge_write` / `knowledge_brief` | 做 |
| 分档 | 纯函数 `classifyBriefTier()`，**0 / 1 / 2 三档都做** | 做 |
| 面板 | 无 | 二期 |

**最关键的一条边界**：主进程**不**新增每轮自动跑检索的钩子（细目已否决「每轮自动注入」）；「需求入口」靠三件事：(a) `board_create` 的**回执里加一句提示**（「建卡成功；可调用 `knowledge_brief` 出上下文简报」），**不自动触发**，由模型发起；(b) 模型显式调 `knowledge_brief` / `knowledge_search`；(c) 用户说「查一下业界方案」由模型调。详见 §6。

---

## 1 模块边界与存储

### 1.1 落点

新建：

| 文件 | 职责 |
| --- | --- |
| `main/services/knowledge.ts` | 存储层 + 领域函数：条目增删改查 / 检索 / 判重 / 复审 / 取代链 / 版本校验 |
| `main/services/knowledge-local.ts` | 路 1 本地检索（代码 + `AGENTS.md` + `notes/`） |
| `main/services/knowledge-stock.ts` | 路 2 存量知识（结项 stable、`notes/implemented`、高频记忆） |
| `main/services/research-brief.ts` | 上下文简报生成器 + 分档函数 + 网络调研循环 |
| `shared/research-brief.ts` | 简报类型（四方共用，主进程与 #100 校验器各读一份） |
| `renderer/src/features/chat/ReqKnowledgeCard.tsx` | 知识入库提议卡（确认入库 / 取消） |
| `renderer/src/features/chat/ReqResearchCard.tsx` | 联网调研确认卡（同意联网 / 取消） |

改动（按既有模式，不新造机制）：

| 文件 | 改什么 |
| --- | --- |
| `shared/chat-protocol.ts` | `ReqProposalSeed` 加 `reqknowledge` / `reqresearch` 两种；`DisplayBlock` 加对应两种；`ReqDecision` 复用 `accept` / `cancel` |
| `main/services/req-proposal.ts` | 新增 `seedForKnowledge()` / `seedForResearch()`（与 `seedForDraft` 同款） |
| `main/services/req-resolve.ts` | 新增 `resolveKnowledge()` / `resolveResearch()`；`AFFIRMATIVE` 加 `accept` |
| `main/services/chat-display.ts` | 重建两种新卡（`reqCardBlock` 的分支） |
| `main/services/tools.ts` | 4 个工具 handler；`board_create` 回执加提示；`knowledge_write` / `knowledge_brief` 返回 `reqproposal` 种子 |
| `main/services/tool-catalog.ts` | 4 个工具登记 |
| `main/services/mcp.ts` | 导出「按服务名 / 工具名片段找已连接工具」的查询（现在 `routes` 是私有 Map） |
| `main/services/chat-store.ts` | 会话边车加 `briefs`（按 `sessionId` 的简报落盘，见 §5.1） |
| `renderer/src/features/chat/blocks.tsx` | 两种新卡的渲染注册；`TOOL_META` 加 4 个工具 |
| `renderer/src/i18n/messages.ts` / `fork.ts` | 两种新卡文案 + 4 个工具的 `chat.tool.<key>` / `chat.flow.*` 词条（中英同一键） |

不碰这些既有文件：

- `main/services/memory.ts`、`memory-read.ts`、`memory-archive.ts`、`listing.ts`：**一个字节都不改**。记忆只作只读来源，读 `readMemories({ kind: 'project', root })`（`memory-read.ts:91`）与 `listMemories()`（`memory.ts:275`）。**不要**写 `writeMemory`。
- `shared/board-protocol.ts`：不动（知识库不是看板卡，不塞 `board.json`）。
- `agent-loop.ts`：**不改**。`knowledge_brief` / `knowledge_write` 不调 `askUser`，不进 `loopTools`；提议卡种子由 `toolHandlers` 返回，`agent-loop.ts:1534` 既有逻辑会登记（同 `board_propose_decision`）。
- `chat-turns.ts` 的 `runTurn`：不改。

### 1.2 存储文件格式

`~/.deva-plus/knowledge/items.json`（整文件读写，一期条目数在几百级）：

```json
{
  "version": 1,
  "items": [
    {
      "id": "k_1a2b3c4d",
      "title": "一句话标题（≤60 字）",
      "body": "正文（≤1500 字）",
      "source": { "kind": "closeout-stable", "cardId": "…", "seq": 12, "pointer": null },
      "verified": "stable",
      "tags": ["board", "门禁"],
      "createdAt": 1790000000000,
      "updatedAt": 1790000000000,
      "reviewAt": 1792592000000,
      "supersedes": null,
      "supersededBy": null,
      "version": 1,
      "usage": { "hits": 0, "adopted": 0, "lastHitAt": null }
    }
  ]
}
```

- **原子写**：`writeFileAtomic(knowledgeFile(), text)`（`main/services/atomic-write.ts`）。`main/services/AGENTS.md`「新代码不许再加第四处手写 tmp+rename」。
- **路径**：`join(getDevaHome(), 'knowledge', 'items.json')`（`config.ts:28`）。
- **读分三态**（照 `memory-read.ts:39-45`）：`absent`（文件不存在 = 空库，可写）/ `ok` / `unreadable`（解析失败 / 半截 JSON）。**`unreadable` 时拒绝写**，不能拿空库覆盖整份文件。
- **写带版本校验**（仿 Basic Memory 的 `expected_checksum` 乐观锁）：`knowledge_write` 提议时记下目标条目（若有）的 `version`；确认入库时比对，变了就回 `stale`，不覆盖。
- **`source`**：`{ kind, cardId?, seq?, pointer?, memoryId? }`，`kind` ∈ `closeout-stable` / `notes-implemented` / `memory` / `network` / `manual`。`pointer` 是 `path:line` 或 URL。
- **取代链**（照 `notes/AGENTS.md` 的完全取代 / 部分取代）：`supersedes` 与 `supersededBy` 双向一致，同一次写里同时落；完全取代时旧条目 `verified = 'superseded'`。

### 1.3 与 `memory.ts` 的边界（不碰）

- 读记忆用 `readMemories({ kind: 'project', root })`（三态）和 `listMemories()`；`unreadable` 不等于空。
- 不调用 `writeMemory`。

---

## 2 本地检索（路 1）

### 2.1 复用与新建

`board_search`（`tools.ts:3289`）是进程内对内存对象的子串匹配，**不能直接复用**；本地检索沿用同款匹配语义（`query.trim().toLowerCase()` → `includes()`），但读的是磁盘文件。

**遍历复用 `walkFiles`（`tools.ts:1717`）的异步并发模式**，不另写同步 `readdirSync` 递归——同步扫描会卡住主进程事件循环，影响同进程其他会话与界面。

### 2.2 项目根怎么取

- 优先 `ToolContext.workspaceRoot`（`tools.ts:1368`）；回落 `listProjects()` 的 `project.root`。
- 都为空 → 跳过路 1，简报 `gaps` 写「未挂载工作区，未跑本地检索」。
- `AGENTS.md` 与 `notes/` 的读取范围**与 `loadProjectDocChain`（`project-doc.ts`）一致**，不另起一套范围。

### 2.3 文件数 / 体积控制

| 边界 | 阈值（默认） | 怎么做 |
| --- | --- | --- |
| 跳目录 | **直接用 `tools.ts:1474` 的 `IGNORE_DIRS`（17 项）** | 同一张表，不另列 |
| 跳文件 | 二进制扩展名 + `.d.ts`、`.map`、压缩 `.js`（`*.min.js`） | 扩展名排除，不打开 |
| 单文件上限 | 512 KB | `statSync(file).size > 512*1024` 跳过 |
| 总扫描上限 | 8000 个文件 | 到数即停，`gaps` 注明「只扫了前 8000 个」 |
| 符号链接 | `lstatSync().isSymbolicLink()` 跳过 | 同 `checkpoints.ts:25` |
| 二进制探测 | **对齐 `looksBinary`（`tools.ts:1479`，读 8000 字节）** | 不另写 1KB 口径 |
| 匹配 | 文件名 + 行内容，top-k = 5 | 每行 `includes(q)`，记首处 `path:line` |

- **不建索引**（硬边界）。每次检索现扫、现算。
- **只读**，不写任何文件。
- 阈值（8000 / 512KB / top-k=5 / 轮数）在第一步验收里**实测一次本仓的实际扫描文件数、耗时、命中数**再定（top-k=5 有 CodeRAG-Bench 数据支撑，其余是经验值）。

### 2.4 输出

每条命中 `{ path, line, excerpt }`，`excerpt` 截前 160 字符，与 #100 的引用溯源核验一致（`path:line` 要文件存在、行号不越界）。

---

## 3 存量知识（路 2 + 写端）

### 3.1 来源一：结项 stable（**已查清**）

- 数据在**卡上 `card.closeout`**（`shared/board-protocol.ts:294-305` 的 `BoardCloseout`：`stable1` / `stable2` / `improve1` / `improve2` / `closedAt`）。
- 取全部已结项卡用 `allCards()`（`board-store.ts:857`，含已结项；**`listCards()` 会过滤掉，不能用**）→ 过滤 `c.closeout` → 拆条用 `closeoutItems()`。
- **不需要 #108 先定**：一期检索时现读 `card.closeout`，带 `source: { kind: 'closeout-stable', cardId, seq }`；不抄进 `items.json`。要进知识库（带使用反馈、复审日）由**用户显式点「入库」**（走 `reqknowledge` 卡）；结项时自动写库属 #108。

### 3.2 来源二：`notes/implemented`

- 读 `workspaceRoot/notes/implemented/*.md`，**按 `##` 小节切**（一篇 note 常讲多件事，整篇匹配会把不相关章节带进来），指针精确到小节标题行 `path:line`。

### 3.3 来源三：高频记忆

- 只读 `readMemories` / `listMemories`；命中 / 采纳记在知识条目 `usage { hits, adopted }`（不动记忆字段）。
- `hits` 在 `knowledge_brief` **结束时合并写一次**（不每条命中写一次盘）。

### 3.4 存量知识检索

`knowledge_search` 对 `items.json` 的 `title` / `body` / `tags` 做 `includes(q)`；过期条目（`reviewAt < now`）在简报里标「待复审」。

### 3.5 写端（`knowledge_write`）与确认门

- 细目 §5「入库要人确认，复用现有确认卡，AI 不自行写库」。
- **形态（用户已拍板）**：新增提议卡 `reqknowledge`。`knowledge_write` 的 handler 只做预检（标题 / 正文长度、判重、来源规范）并**返回 `reqproposal` 种子**（同 `board_propose_decision`），**不写盘**；用户在卡上点「入库」→ `chat:resolve-req` → `resolveKnowledge()` 写 `items.json`。
- 无人值守 / 成员场景（`unattended: false`）→ 拒收（`isError: true`，说明「需用户确认」）。
- 判重命中时种子里带 `dupOf`（同 `reqcard` 的 `dup` 形状：`{ id, title }`），界面给提示；确认时重新判一次。

---

## 4 网络检索（路 3）

### 4.1 anysearch 怎么被调用（**已查代码**）

- **现状**：主进程**没有** anysearch 客户端。它是 MCP 工具（`~/.deva-plus/mcp.json` 的 `magpie` 服务下，工具名运行时为 `serverId__toolName`）。
- 调用路径：`isMcpTool`（`tools.ts:1355`）→ `dispatchMcpTool`（`mcp.ts:632`）→ `flattenResult`。
- **本卡新增**：`mcp.ts` 导出「找已连接工具」的查询（按服务名或工具名片段，**不写死** `magpie__anysearch__search` 全名）；没有 → 回「未连接 anysearch MCP」，记 `gaps`，**不自己去连 magpie**。
- `web_fetch` 不作为搜索；它不登记抓取记录。

### 4.2 确认卡形态（用户已拍板：提议卡）

- **新增提议卡 `reqresearch`**（不阻塞、可并存，复用 `reqproposals` 边车与 `chat:resolve-req`）。
- 卡面内容：本地查到了什么（一句话）、缺口、准备查什么（查询词）、轮数上限。
- 流程：`knowledge_brief` 判为档 2 → 返回 `reqresearch` 种子 → 本轮结束；用户点「同意联网」→ 边车 `accepted` → 现有回灌机制（`chat-result-inject.ts`）把结果写回那条 `tool_result` → 下一轮 AI 调 `knowledge_brief` 带 `networkApproved: true`（或 `knowledge_search` 的 `route: 'network'`）跑网络路。
- 用户取消 → 简报 `gaps` 写「未做网络调研（用户未同意）」。
- **不调 `askUser`**，所以 `knowledge_brief` 不需要 `turnId`，不进 `loopTools`。

### 4.3 调研循环与引用

- **轮数**：`for (let round = 0; round < MAX_ROUNDS; round++)`，局部状态，**不持久化**；默认 2、上限 3。
- **停止条件**：轮数到顶 / 证据够（能直接回答 + 有出处 + 够新 + 权威）/ `gaps` 为空。
- **引用白名单**（借 OpenAI `sources` / Anthropic `cited_text` 的做法）：循环里**显式记录每次 `search` 与 `extract` 的 URL**；引用**只允许来自 `extract` 读过正文的 URL**，带 URL + 抓取日期（`fetchedAt`），有 `publishedDate` 就带上。只 search 没 extract 的不进引用。

---

## 5 上下文简报

字段表以 #100 note 第 1 节为准（`2026-12-20-anti-handroll-gates.md:42-51`），本文只定**唯一真值**：

| 字段 | 内容 | 由哪一路填 | 一期 |
| --- | --- | --- | --- |
| `reuse` | 仓内已有实现 / 基线做法 / 标准规范 / 成熟库，按五级顺序逐条填，每条带引用 | 路 1 + 路 2 | 能 |
| `rejected` | 考虑过什么、为什么不选（≥1 条） | 模型 | 能 |
| `compare` | 基线有什么 / 现状有什么 / 要加什么（改界面时必填） | 路 1 | 能（`needsCompare` 判） |
| `selfBuild` | 自研理由（前四类为何都不行） | 模型 | 能 |
| `outOfScope` | 不做什么 | 模型 | 能 |
| `acceptance` | 验收标准（正常 / 空 / 长 / 错 / 重复 / 并发 / 审美与操作便利） | 模型 + 卡上验收标准（#107 落字段） | 能 |
| `gaps` | 没查到、没解决的 | 三路缺口汇总 | 能 |
| `terms` | 关键概念的业界叫法 + 出处 | 模型 | 能 |

- **#106 生成 / #100 校验**同一份 `shared/research-brief.ts` 类型；本卡不写校验器。
- `reuse` 每条带引用（`path:line` / 卡号 / URL）；`rejected`、`outOfScope`、`terms` 非空由生成器检查，缺了写进 `gaps`。

### 5.1 简报存哪

- 除 `tool_result` 外，**另落一份会话文件**：`data/knowledge/briefs/<sessionId>/<turnId>.json`。理由：`tool_result` 会被压缩改写、被 `clearStaleToolResults` 清掉，而 #100 的写前拦截要读通过校验的简报。
- 不新增 `StoredSession` 边车字段（改 `chat-store.ts` 大文件，一期避免）。

---

## 6 工具面与「需求入口」

### 6.1 新增工具（`tools.ts` 的 `toolHandlers` + `tool-catalog.ts` 登记）

| 工具 | 分类 | 作用 | 备注 |
| --- | --- | --- | --- |
| `knowledge_search` | `read`（`parallel: true`） | 跑路 1 + 路 2（`route: 'network'` 时含路 3）；`{ query, route?, topK? }` → 命中列表 | 不触网除非显式 `route: 'network'` |
| `knowledge_get` | `read`（`parallel: true`） | 按条目 id / 指针读一条知识 | 同 `board_get` |
| `knowledge_write` | `edit`（`member: false`, `unattended: false`） | 预检 + 返回 `reqknowledge` 提议种子，**不直接写** | 见 §3.5 |
| `knowledge_brief` | `read`（`subagent: false`, `unattended: false`） | 跑三路 → 分档 → 档 2 返回 `reqresearch` 种子 → 返回简报 JSON | 生成器入口 |

- 四个工具都走 `toolHandlers`，**不进 `loopTools`**。
- **工具元数据（必做）**：`features/chat/blocks.tsx` 的 `TOOL_META` + i18n 的 `chat.tool.<key>`、`chat.flow.{base|done|doing}.<key>`（中英同一键），否则 `check-tool-meta.cjs` 红、界面露裸名。

### 6.2 「需求入口」具体指哪几个动作

1. **新建需求 / 新建 Bug**：`board_create` 建成 `req` / `bug` 后，**回执里加一句提示**（「建卡成功；可调用 `knowledge_brief` 出上下文简报」），**不自动触发**；由模型下一轮调 `knowledge_brief`。
2. **用户显式说「查一下业界方案」**：模型调 `knowledge_brief` / `knowledge_search`。
3. **显式入口**：同上。

### 6.3 为什么不自动触发

`tool_result` 按调用顺序回灌（`agent-loop.ts:1158-1182`）；在 `board_create` 回执里 `void maybeBrief(...)` 再调确认卡，会让提问结果排在建卡结果前面；`askUser` 的等待挂在循环的 `turnId` 上，从回执里调，用户点停止唤醒不了；一次并行建多张卡还会同时挂多张卡，而现有约定是同一时刻只挂一处等用户。所以回执只加提示。

---

## 7 分档（0 / 1 / 2）

### 7.1 机器可判信号（四项）

| 信号 | 取值 | 来源 |
| --- | --- | --- |
| 本地有没有命中 | 路 1/2 命中数 | 检索结果 |
| 是否动协议或主进程 | 命中路径含 `shared/` / `main/` / `providers/` | 路 1 命中集 |
| 是否新依赖或新算法 | 描述 / 方案含「新依赖 / 新算法 / 选型」，或 `reuse` 为空 | 模型回填的 `flags` |
| 返工次数 | `repeatCount`（≥ `REPEAT_WARN=3`，`shared/limits.ts:17`） | #109 传入 |

**删掉「当前模型档位」信号**（`resolveModelRef` 不返回档位，没有可实现来源）。

### 7.2 判定（纯函数 `classifyBriefTier()`）

- **档 0**：调用方显式标 `trivial: true`（纯问答 / 单行改动）→ 不跑检索，直接做。
- **档 1**（默认）：跑本地两路出简报，**不出**网络确认卡。
- **档 2**：本地无命中 **或** 动协议 / 主进程 **或** 新依赖 / 新算法 **或** `repeatCount ≥ 3` → 出 `reqresearch` 确认卡。
- 用户可在卡上改档（取消 = 停在档 1）。
- 返工升级的流程编排属 #109；本卡只留 `repeatCount` 入参。

---

## 8 不做（边界，逐条落到文件）

| 不做 | 落点 |
| --- | --- |
| 不动记忆系统 | 不 import `writeMemory`；只 `readMemories` / `listMemories` |
| 不建代码符号索引 | `knowledge-local.ts` 只做词面子串，不建任何索引文件 |
| 不改主循环每轮注入 | `chat-turns.ts` 的 `runTurn` 不改；`agent-loop.ts` 不改 |
| 不引外部依赖 | `package.json` 不加依赖（中文召回增强 FlexSearch 留二期） |
| 不用 `web_fetch` 抓搜索页 | 网络路走 anysearch MCP 的 `search` / `extract` / `batch_search` |
| 面板 UI | 二期 |

---

## 9 依赖顺序（实施步骤）

1. `shared/research-brief.ts`（类型 + 字段表）——纯类型，无依赖。
2. `shared/chat-protocol.ts` 加 `reqknowledge` / `reqresearch` 两种 seed 与 block。
3. `knowledge.ts`（存储：三态读、原子写、版本校验、检索、复审、取代链）+ `knowledge-stock.ts`。
4. `knowledge-local.ts`（复用 `walkFiles` 与 `IGNORE_DIRS`）。
5. `research-brief.ts`（简报生成 + `classifyBriefTier` + 网络循环）。
6. `tools.ts` 四个工具 + `tool-catalog.ts` + `board_create` 回执提示；`mcp.ts` 查询导出。
7. `req-proposal.ts` / `req-resolve.ts` / `chat-display.ts` 两种新卡的后端。
8. 渲染层两种卡 + `blocks.tsx` 注册 + i18n 词条。
9. 判据 `.deva/qa/check-knowledge-*.cjs`（建项目式临时 DEVA_HOME + 直调领域函数）。

---

## 10 验收标准（可执行）

1. `knowledge_search` 对 `AGENTS.md` / `notes/` / 代码能返回 `path:line` 命中（top-k=5），不建索引文件、不触网；跳过 `IGNORE_DIRS` 与二进制 / 超大 / 符号链接。
2. `knowledge_brief` 档 1 时不出确认卡；档 2 时返回 `reqresearch` 种子；用户取消 → 简报 `gaps` 含「未做网络调研」。
3. 档 2 确认后调 anysearch（MCP 未连接时不崩，回「未连接 anysearch」）；引用只来自 `extract` 读过正文的页面，带 URL + `fetchedAt`。
4. `knowledge_write` 不写盘，只返回 `reqknowledge` 种子；用户点「入库」才写 `items.json`（原子写、版本校验）；并发改同一条 → `stale`。
5. `items.json` 损坏（`unreadable`）时写操作被拒，不覆盖原文件。
6. 结项 `closeout.stable1/stable2` 能被 `knowledge_search` 的路 2 命中并带 `source.kind = 'closeout-stable'`；**不抄进 `items.json`**。
7. 过期条目（`reviewAt < now`）在简报里标「待复审」。
8. `knowledge_brief` 的 JSON 字段与 `shared/research-brief.ts` 一致。
9. 关掉开关 → 不跑任何检索、不弹卡，原行为不变。
10. 渲染层：两种新卡能显示、按钮走 `resolveReq`、重开对话能重建终态；4 个工具在 `TOOL_META` 有词条。

---

## 11 已拍板（原待确认项）

1. **确认卡形态**：新造提议卡（`reqknowledge` / `reqresearch`），不调 `askUser`。
2. **需求入口触发**：`board_create` 回执只加提示，模型调 `knowledge_brief`；不自动触发。
3. **分档**：一期做 0 / 1 / 2 三档。
4. **anysearch**：只认当前已连接的，不自己去连 magpie；未连接记 `gaps`。
5. **`notes/implemented` 切分**：按 `##` 小节切，一篇多条。
6. **命中次数**：记在知识条目 `usage.hits`，记忆只读。
7. **`compare`**：命中路径在 `renderer/` / `mobile/` 时必填，其它不要求。
8. **条目 id 前缀**：`k_`。
9. **模型档位信号**：一期删掉。

---

## 12 怎么验证（判据）

- `.deva/qa/check-knowledge-store.cjs`：临时 DEVA_HOME 直调领域函数——增删改查 / 复审 / 取代链 / 三态读 / 版本校验 / 原子写。
- `.deva/qa/check-knowledge-local.cjs`：临时文件树（含 `node_modules` / 二进制 / 超大文件 / 符号链接 / `.d.ts`）断言跳过与 `path:line` 命中。
- `.deva/qa/check-knowledge-tier.cjs`：`classifyBriefTier` 的 0 / 1 / 2 与 `repeatCount` 升档。
- `.deva/qa/check-knowledge-brief.cjs`：字段齐全、`gaps` 标记、档 2 取消分支。
- `.deva/qa/check-knowledge-card.cjs`：`resolveReq` 的两种新卡——确认 / 取消 / 幂等 / `stale`。
- 回归：`check-tool-meta.cjs`（新工具元数据门）、`check-i18n-keys.cjs`。
- 至少 2 路反向注入（改坏一条规则，判据必须红）。

---

## 13 后果

- **换来**：三路检索有统一入口、简报是结构化 JSON 且带指针；网络调研有提议卡控成本；存量知识有出处、有效期、使用反馈；确认走既有 `reqproposals` 边车，重开对话能还原。
- **牺牲**：新造两种提议卡要动协议 + 渲染层 + 手机端；`classifyBriefTier` 阈值要维护。
- **留下的债**：本地词面匹配召回弱（中文 / 同义词）；`notes/implemented` 按小节切粒度仍粗；记忆侧不做 hits 统计。
