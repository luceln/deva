# 2026-12-17 · 二开重复实现盘点：能复用原版的复用 / 旧模型调用收口

> 状态：**proposed（只读盘点，未落代码）**。用户原话：
> ①「还有哪些二开的代码，原版本来就有的，自己又写一份代替，能不能同样复用原版」；
> ②「旧的二开哪些调用模型代码给我使用这个复用原版，垃圾屎山代码给我删掉」。
>
> 范围：`apps/desktop/src/main/`、`shared/`、`renderer/src/redesign/`、`renderer/src/dev-mock/`（含 `main/` 下非 services 文件）。
> 归属判定一律用 `git refs/remotes/upstream/main:<path>`（`git cat-file -e` 能取到 = 原版文件；取不到 = 二开新文件）。
> 对比基线 `refs/remotes/upstream/main` = `cae2d88`；HEAD `d8178c0`。
>
> **与本轮先前 note 的关系**：[2026-12-17-items-sentence-overview-phase-a.md](2026-12-17-items-sentence-overview-phase-a.md) **第 7 节**已就「新调用点怎么复用原版 `compaction.summarize`」定案（A 采纳 `summarize`，B/C/D 否）。
> 本 note 是第 7 节的**补充盘点**（不取代它）——第 7 节管「新代码怎么写」，本 note 管「**存量哪里重复了、能不能一并迁、删什么**」。第 7 节的 7.5「存量两处本轮不动」结论，本 note 在 B 表里按「可以直接迁 / 要另起卡」重新分了级，**未推翻**，只细化了。
>
> **已检查，无完全取代的旧 note**：`notes/proposed` 与 `notes/implemented` 里没有讲「二开重复实现原版能力」这一主题的旧 note；`2026-11-23-duplication-gate.md` 讲的是查重判据（jscpd），与本文互补，不取代。

## 0. 口径（读之前先对齐）

- **「复用原版」= 复用原版已有的函数/能力**（`compaction.summarize`、`memory-consolidate.askMemoryModel`、`atomic-write.writeFileAtomic`、`model-resolve.*` 等），**不是二开再自造抽象**（`r_3156e0e5` / `p_9ea1fcd9` 的用户更正已记）。
- **硬约束**：抽象要让合并 `upstream/main` 时冲突易解——**不把二开逻辑重耦合进上游原版文件**。改上游原版文件要站得住脚（`m_656110b6`），没有理由不动。
- 本篇每条给：**值不值得改**（高 / 中 / 低）、**冲突面**（上游原版文件 vs 二开新文件）、**改动代价**。
- 判法：只把「二开已经自己写了一份、原版有现成的」列为 A 类；原版功能本身或二开新能力（原版根本没有）**明确列「不算重复」**，免得误删。

---

## A. 二开重复实现 / 重写了原版已有能力

### A1（模型调用：单列 B 表，详见 §B；此处只记结论）

`streamChat` 直调共 5 处：`agent-loop.ts:633`（原版会话循环，不动）、`compaction.ts:536`（原版自身）、`git.ts:1037`（原版提信息）、`board-closeout-memory.ts:272`（二开）、`memory-consolidate.ts:39`（原版 `askMemoryModel`）。全部 B 表详述，此处不重复。**A 表其余项如下。**

### A2. 模型解析：「会话模型 ?? 默认模型」各写各的（中）

| 项 | 位置 | 原版已有 | 差异 |
|---|---|---|---|
| 三处二开自写 | `board-closeout-memory.ts:208`、`board-notice.ts:150`、`req-resolve.ts:830`（注释口径）、`board-closeout-launch.ts:123` 的 `resolveModel`（三层：会话→默认→扫描） | `model-resolve.ts:96` `resolveModelRefOrNull` + `:148` `resolveDefaultModel`；上游 `chat-turns.ts` / `chat-task-handoff.ts` 同一行写法 | 逻辑几乎同字，只是「哪一层」略有不同（launch 多了第 3 层扫描 `firstAvailableModel`） |
| 空模型兜底对象 | 5 处：`board-closeout-memory.ts:382`、`board-notice.ts:151`、`chat-members.ts:432`、`chat-members.ts:1375`、`tools.ts:3046`（`{ adapter:'openai', providerId:'', baseURL:'', model:'' }`） | 上游 **没有**这个兜底（`resolveDefaultModel()` 为 null 时上游让调用方接 null）；这是二开新增的写法 | 同一个空壳写 5 遍；注意 `board-closeout-launch.ts:119` 的注释说「绝不返回构造出来的空壳」，属**两处口径相反**，值得记一笔 |

**复用建议**：`resolveModelRefOrNull(...) ?? resolveDefaultModel()` 这行本身很短，**抽不抽收益有限**——但 5 处「空模型壳」可以收成 `model-resolve.ts` 一个 `emptyModel()`（给上游文件加一行 export）或放二开一个 `shared` 里。
**值不值得改：中**。冲突面：改 `model-resolve.ts`（上游原版）需加一行 export，可接受；改 4 个二开文件无冲突。省不到太多行，**优先级低于 §B**。

### A3. `networkError` / `fetchWithTimeout` 一份写两遍（原版内部重复，非二开）

- `decision.ts:84/94` 与 `provider.ts:35/45` 两段**逐字相同**（`networkError`、`fetchWithTimeout`）。
- 归属：**两个都是上游原版文件**（`git cat-file -e` 均能取到），上游 `provider.ts` 本身就有这两段 → **不是二开造的重复**，不该计入「二开重复盘点」，**不建议为它去动原版文件**（动它反而制造冲突面）。
- 结论：**不改**，仅登记。

### A4. 列中文名两套 i18n 键（中）

- 同一列名有两套 key 且在 `i18n/fork.ts` 各存一份：`cf.board.colClarify`（fork.ts:628 中 / :2399 英）与 `cf.board.col_clarify`（:1372 / :2936）。
- 两套映射：`board-shared.ts:62` 的 `COLUMN_LABEL_KEY`、`RequirementBar.tsx:46` 的 `COL_KEY`——同一件事写两份映射表 + 两份英文词条。
- **复用建议**：统一成一套（保留用得多的 `COLUMN_LABEL_KEY`），删掉另一套映射与 2 条英文词条。
- **值不值得改：中**；冲突面：全二开文件（`board-shared.ts` 上游原版，但只删映射不改语义；`RequirementBar.tsx` 上游原版文件）。**只动映射、不动词条语义**，需 `grep` 两套 key 的全部消费方（35 处 COLUMN_LABEL 使用 + `RequirementBar` 的 `COL_KEY`）。

### A5. `formatSize` / `clipName` / `fill` 等小工具（低，基本不算重复）

- 渲染层有 `DeliverablesCard.tsx:30` 的 `formatSize`（上游原版内联）与 `redesign/attachments.tsx:109` 的 `formatSize` 两份；`clipName`/`fill` 只在 `shell-common.tsx` 一处。
- 归属：`attachments.tsx` 是上游原版文件；`DeliverablesCard.tsx` 上游原版内联的 `formatSize` 属**上游历史遗留**，不是二开重复。**不改**。

### A6. 路径比较：渲染层 `path-compare.ts` vs 主进程 `worktree/paths.ts`（不算重复，但要说清）

- 渲染层 `redesign/path-compare.ts:23` `samePath` 是二开新文件（FORK），主进程 `worktree/paths.ts` 有一套更重的归一化（`compareKeyOf` R1-R6）。**两边环境不同、职责不同**（渲染层只有 `window.deva.platform`，没有 `fs/realpath`），不是重复实现，**不改**。
- 但注意 `path-compare.ts` 的 `samePath` 是被 `shell-common.tsx:19` 转发出去的（上游 `shell-common.tsx` 原本自己定义，二开为了可单测挪出来）——这是「**从原版文件挪出去**」，属二开动上游文件的一例，已在 498971f 那轮做过；**保持现状**。

### A7. 原子写：`memory.ts` / `tasks.ts` / `media-store.ts` 三处手写 `tmp+rename`（原版既有例外）

- `memory.ts:261-271`、`tasks.ts`、`media-store.ts:59-61` 各手写 `tmp + renameSync`，与 `atomic-write.ts` 的 `writeFileAtomic()` 并存。
- 归属：`memory.ts` 的 `writeMemoryFile` 是**上游原版**写法、`tasks.ts`/`media-store.ts` 也是上游原版；`main/services/AGENTS.md` 已明确「`writeFileAtomic()` 是既定实现，目前有三处例外……新代码不许再加第四处」。
- **不是二开新增的重复**，且 AGENTS 已豁免；**不改**。二开新增的 `board-store.ts:488`、`memory-archive.ts`、`board-*` 都已正确用 `writeFileAtomic`。

### A8. `parseJsonEntries` / `parseDraftItems`：两处「取首尾 `{}` 再 JSON.parse」（中）

- `memory-consolidate.ts:64` 的 `parseJsonEntries`（上游原版）与 `board-closeout-memory.ts:225` 的 `parseDraftItems`（FORK）都做「`indexOf('{')` + `lastIndexOf('}')` 再 `JSON.parse`」。
- 差异：`parseDraftItems` 多了逐条字段校验（`title`/`body` 非空、`id` 可选），`parseJsonEntries` 只返 `entries` 数组。**不是同义重复**（校验口径不同：记忆条目 vs 结项草稿），可共享底层「提取首个 `{...}`」的 2 行，但收益极小。
- **值不值得改：低**。若要 `parseDraftItems` 迁移到 `askMemoryModel` 后可顺手把提取逻辑换成调原版；先不动。

### A9. 看板推进门：`dev-mock/bridge.ts` 复制主进程 `board-gates.ts`（中，但「有意」）

- `dev-mock/bridge.ts:792-865`（closeoutGate）与 `:870-950`（推进门 `evaluateGate` / `gatesBetween` / `evaluateAdvanceTargets` / `evaluateAdvance`）**逐条照抄** `main/services/board-gates.ts` 的同名函数，整段标了 `jscpd:ignore`。
- 注释理由：dev-mock 只能 import renderer 侧的东西，不能 import `board-gates.ts`（它在 `main/`，会拉进主进程依赖）；且要求拒绝文案**原文一致**（`check-board-conversation-sync.cjs` 的口径）。
- **能不能复用**：`board-gates.ts` 头注释说它是「纯函数门禁、不 import store 不读盘」，它 import 的 `../../shared/board-protocol` 与 `./board-record-gaps`（`board-record-gaps.ts:1` 也只 import `shared/board-protocol`，同样是纯函数）**两端都无 fs/electron/store 依赖**——理论上**整段可搬到 `shared/`**，主进程与 mock 共用，删约 140 行 mock 副本。
- **代价**：`board-gates.ts`、`board-record-gaps.ts` 都是**二开新文件**（`git cat-file -e` 取不到），搬到 shared **不碰上游原版文件**，冲突面 ≈ 0；只是 3 处 import 路径要改（主进程 `board-gates` 调用方 + `bridge.ts` 删副本改 import）。`check-board-conversation-sync.cjs` 的断言文本仍成立（搬完主进程与 mock 同一份更稳）。不动则保持现状，**成本是两边漂移风险**。
- **结论：值不值得改 → 中偏高**，但属「mock 专用副本」的去重，**优先级低于 §B**；做与不做都可，建议单卡单做。### A10. 其它扫过但不构成二开重复的点（记录以免再查）

- `main/locale.ts:7` 的 `isEn` 被 `reply-notify.ts:27` 重复定义一份——但 `reply-notify.ts` 是**上游原版**、上游就有自己的 `isEn`，**不是二开重复**，不改。
- `items-overview.ts` 的 `todosOf`/`cardActivityAt`/`sessionActivityAt`/`window` 逻辑：**二开新能力**（原版无），且已复用原版 `peekTodos`/`activeTodoList`/`formatMemoryLine`/`memoryUsage`；**不算重复**。
- `board-closeout-launch.ts` 的 `isUsableLlmProvider` / `firstEnabledModelId`：二开新增、对齐原版 `model-resolve.ts` 的 `enabled === false` 口径，并从 `model-resolve` 拿 `resolveModelRefOrNull` / `resolveDefaultModel`；**不算重复**（是原版的补充扫描层，原版 `resolveDefaultModel` 只认 `activeModelId` 一个字段）。
- `model-availability.ts`（FORK）的 `resolveAvailability`/`isUsableRef`/`keylessHost`：原版没有（原版只有同步的 `resolveRefStrict` 私有在 `model-resolve.ts:62`，只看 `enabled` 不看密钥）；二开做的是「三态密钥 + 本机免钥」的扩充判定，**不算重复**，且文件头已说明与 `resolveRefStrict` 对齐口径。
- `memory-condense.ts:232` 的 `buildCondensePrompt` 重新写了一套 **system prompt**：那是功能文案不是函数重复；但**如果要迁 `summarize`，会被「system 锁死为压缩提示词」卡住**（见 §B）。
- `deep` 读 `shared/board-protocol.ts` 的 `BOARD_COLUMN_ORDER` 已被 `board-shared.ts:10` 与 `dev-mock/bridge.ts:58` 正确 import（没重抄），`shared/items-overview.ts:24` import 了 `chat-protocol.ts` 的 `TodoItem`，无重复定义。
- `decision.ts` 走独立 HTTP（非 `streamChat`）、`provider.ts` 的探针都是原版能力，**不算重复**。
- `path-compare.ts` / `use-ime-composing.ts` / `use-anchored-popover.ts`（FORK）：原版没有对应实现（`git grep` 无），是二开为看板/输入新写的工具；**不算重复**。
- `i18n/fork.ts` 里的 `settings`/`cf` 子树与 `messages.ts` 是**深合并**关系（fork.ts:8 注释），不是重复。

---

## B. 旧二开「调用模型」的代码：逐处清单 + 换原版后删什么

先给全仓盘点（`grep "streamChat\|askMemoryModel"` + `grep "maxTokens:"`，去掉 `providers/` 自身）：

| # | 位置 | 归属 | 在干什么 | 走的通道 | 超时 | 重试 | 收尾判定 |
|---|---|---|---|---|---|---|---|
| 0 | `agent-loop.ts:633` | 上游原版 | 真会话循环（`runTurn` 本体） | `streamChat` | 由 `request.ts` 统一 | 会话层自己的 `loop-support` | 不适用（**不在收口范围**） |
| 1 | `compaction.ts:536` | 上游原版 | 压缩摘要 `summarize`（本表其余项的**目标**） | `streamChat` | 300s | 3 次，退避 `min(1000·2^n,8000)` | 干净收尾 + 有正文；`stopReason=error/aborted` → interrupted 重试；空正文特别文案 |
| 2 | `git.ts:1037` | 上游原版 | `git:generate-commit-message` 提交信息生成 | `streamChat` | 60s（`GEN_TIMEOUT_MS`） | 0 | 无 `stopReason` 严判，只 `cleanCommitMessage` 去围栏/引号 |
| 3 | `memory-consolidate.ts:39` | 上游原版（二开重写过该文件，但 `askMemoryModel` 函数体与上游同字） | 一次性问模型取全文（`askMemoryModel`） | `streamChat` | 90s | 0 | `stopReason` 非 `end_turn`/`stop` → broken；空则返回空串 |
| 4 | `board-closeout-memory.ts:272` | **二开新文件** | 结项回流 A 路：让模型出记忆条目 JSON | `streamChat` | 60s | 0（失败即 warn 放弃） | 只收 `text_delta`；`error` 记录后放弃；不信 `stopReason` |
| — | `memory-tidy.ts:66` | 上游原版（与上游逐字节一致） | 旧记忆补类型/标题 | 间接调 `askMemoryModel` | 90s | 0（外层 `MAX_TRIES`） | 同上 |
| — | `memory-condense.ts:169` | 二开新文件 | 一键整理记忆 | 间接调 `askMemoryModel`（外层 `ATTEMPTS=2` 自重试） | 90s | 外层 2 次 | 同上 |
| — | `decision.ts` | 上游原版 | 决策模型（非 LLM，独立 HTTP） | 不走 `streamChat` | 15s | 0 | 不适用（**不算模型调用收口对象**） |
| — | `providers/index.ts` 的 `streamChat` 自身 | 上游原版 | 统一入口 | — | — | — | 不动 |

> 说明：上表 #3 的 `askMemoryModel` 虽然文件被二开重写（295→91 行，删了 `writeMemoryWithConsolidation`），但该函数**是上游原版就有的**（上游 `memory-consolidate.ts:174`），不是二开自造，故 B 表把「它本身」当**可复用目标之一**，而不是「要删的重复」。

### B1. 目标能力对比：`compaction.summarize` vs `askMemoryModel` vs `git` 段

| | `summarize`（`compaction.ts:494`） | `askMemoryModel`（`memory-consolidate.ts:25`） | `git.ts:1037` 段 |
|---|---|---|---|
| 输入 | transcript 字串 + locale；**system 固定** `SUMMARY_SYSTEM_ZH/EN`（不可自定义） | **system 可自定义** + user | 固定提交信息 system + patch |
| 输出 | 摘要正文（纯文本） | 模型全文 | 提交信息（去围栏/引号后） |
| 超时 | 300s | 90s | 60s |
| 重试 | **3 次**（指数退避，可重试类） | **0 次** | 0 次 |
| 错误分类 | fatal（立即抛）/ retryable（重试）/ interrupted（重试） | 简单：error 即抛、超时 `请求超时`、broken `输出不完整` | 归 `genReason` 成 `auth/network/error` |
| 是否入会话历史 | 否 | 否 | 否 |
| 被谁可用 | `compaction.ts` 内部 private（`summarize` 未 export）；`summaryHeader` 也未 export | 已 export（`askMemoryModel`/`parseJsonEntries`/`backupMemories`） | 未 export（封在 `git:generate-commit-message` handler 里） |
| 冲突面（要 export 时） | 上游原版文件 `compaction.ts` 加一行 `export`（现逐字节与上游一致） | 若想改语义要动上游原版文件（二开已重写） | 改它 = 动上游原版 handler 体，**冲突面最大** |

### B2. 逐处处置

#### B2-1 `board-closeout-memory.ts:272`（二开新文件，A 路）——**可迁，但要先过两道卡**

- 改动：`reflowInProcess`（:257-310）里的 `for await (const ev of streamChat(...))`（:268-288 的 cfg+循环）整体删掉，改成调 `summarize(model, transcript, locale, signal)`，再由现有 `parseDraftItems(text)` 解析 —— **但要解决三件事**：
  1. **system prompt 冲突**：A 路现在用自定义 `buildTaskBrief(card) + 输出格式 JSON 指令 + 现有索引`（:275-281）做 system。`summarize` 的 system 是固定压缩提示词，不接受自定义。→ 要么把「输出格式 + 索引」塞进 user（`transcript` 入参），system 让 `summarize` 用它自己的——**但压缩提示词不会要求输出 JSON**，模型输出 JSON 的可靠性会掉（正是原版拿来做摘要、不保证 JSON）；要么改 `summarize` 签名加 system 参数——**那就不再是「只加一行 export」**，会动原版函数体，冲突面变大。**建议：A 路迁 `summarize` 需要先评估「JSON 输出可靠性」；不值得为低频回退路径冒这个险。**
  2. **语义差异**：`summarize` 有 3 次重试 + 300s；A 路现在是 60s、0 重试、失败就放弃。迁后失败行为会变（最长 4×300s 才放弃、网络瞬断会多等几次）——回退路径「不阻塞结项」，但会延长后台占用。要接受这个变化。
  3. **`locale` 入参**：`summarize(model, transcript, locale, signal, midTurn, sessionId)` 要 `locale`（内部 `const zh = locale !== 'en'`），A 路有 `lang` 参数缺省 `'zh'`（`reflowCloseoutToMemory(card, lang = 'zh')`，两处调用 `board-ipc.ts:708` / `req-resolve.ts:762` 都没传 → 恒 `'zh'`）；传 `lang` 过去即可对齐，不是阻塞点。
- **删什么（若迁）**：`reflowInProcess` 里 `:268` 的 `cfg` 行、`:269-289` 的 `streamChat` 循环与 `fatal` 标记（约 22 行）；`import { streamChat }`（:5）与 `StreamChatConfig` 类型引用；`MAX_TOKENS`（:86）、`TIMEOUT_MS`（:84）。**保留**：`parseDraftItems`（:225-249）、`resolveModel`（:206）、`readExistingIndex`（:311）、`writeOne`。**共省 ≈ 25-30 行**（该文件 408 行 → ~380）。
- **风险**：如上 1-3 条；**建议：本轮不迁**（第 7 节 7.5 已定「本轮不动」，此处细化为「可迁但收益小、风险大，**单独一卡**再评估」）。若用户坚持要「删掉旧二开自写模型调用」，这是**唯一一处二开新文件里的自写循环**，是 §B 的头号候选，评估后可选。
- **要补的验证**：`node .deva/qa/check-closeout-reflow.cjs`（看它 :203 已知「走 in-process 要调模型，本次没配可用模型 → null」，迁移后仍应 null）；配一个本地模型桩跑一次 A 路（卡无 sessionId）确认 JSON 仍能解析出条目；`pnpm typecheck`。

#### B2-2 `memory-consolidate.ts:39`（上游原版文件）——**不建议本轮迁**

- 它是 `askMemoryModel`，**上游原版就有**（上游 :174），不是「二开重写的重复」。二开动它（删 `writeMemoryWithConsolidation`）已有明确理由（写满不再调模型归纳，改 `memory.ts` 归档，见 `15f4413`）。**这里没有需要删的「二开屎山」**。
- 若强行改成 `compaction.summarize`：`askMemoryModel` 的 **system 是可自定义的**（`memory-condense.ts:232`、`memory-tidy.ts:57` 都传自己的 system + JSON 输出格式），`summarize` 的 system 固定——**直接换会让两份调用都坏**（压缩提示词 + 记忆整理提示词完全不同语义）。→ **不能直接换**。
- 结论：**保留 `askMemoryModel` 原样**，它是上游原版、配套上游原版的 `memory-tidy.ts`（逐字节一致）。**冲突面：动它 = 动上游原版文件 + 牵连上游原版 `memory-tidy.ts`，收益为负**。
- 要补验证（若哪天要动）：`.deva/qa/accept-merge-check.cjs` 里有对 `memory-consolidate` 的断言（:71 提到 `writeMemoryWithConsolidation` 已删的说明）——**注意该判据依赖旧注释文案，改文件要一并看**。

#### B2-3 `git.ts:1037`（上游原版 handler 体）——**不动**

- `git:generate-commit-message` 是上游原版（上游 `git.ts:977` 同一段），二开只在同文件加了 `captureCommit` / `runGitRaw` 导出 / `classifyRemoteError` 等，**没重写这段**。
- 它有自己的 `GEN_TIMEOUT_MS=60s`、`cleanCommitMessage`（去围栏/引号，只适用于提交信息）、`genReason` 错误分类（`auth/network/error` 供渲染层既有提示文案用）。迁 `summarize` 会：改 60s→300s、改 0 重试→3 次、丢 `cleanCommitMessage` 语义、丢 `genReason`、改冲突面（动上游 handler 体）。**全是负收益。**
- 结论：**不动**；它与 `summarize` 同属「上游原版既有的一次性调用」，**保留原样就是「复用原版」**。不动它 = 不新增重复。

#### B2-4 新调用点（`items-summarize.ts`，阶段 C 才建）——**按第 7 节走**

- 新文件（没有旧债可删）；只 `import { summarize } from './compaction'`；给 `compaction.ts:494` 的 `summarize` 加一行 `export`（`SummaryAborted` 可选 export）。详见 phase-a note §7.3 / §7.6。**这部分无需 B 表再改**，只登记顺序（先它、后存量）。

### B3. 顺序建议（先改哪个、后改哪个）

1. **先落 `items-summarize.ts` 复用 `summarize`（阶段 C）**，验证这条路真跑通（不写会话历史 / 超时重试正确 / 模型不可用回落规则文案）。**这是 §B 里唯一无争议的新增复用**，也是「复用原版 `summarize`」的样例，其它项要靠它的结论。
2. **A 表里低风险的二开内部清理**（各自独立小卡）：
   - A4 列名 i18n 双套（`colClarify` vs `col_clarify`）统一 → 只动二开映射与词条，冲突面小；
   - A9 `dev-mock/bridge.ts` 的 gate 副本搬 shared（若用户愿意搬 `board-gates` + `board-record-gaps`）→ 删 ~140 行 mock 副本、**不碰原版文件**；
   - A2 的 5 处「空模型壳」收成一处（低优先）。
3. **B2-1 `board-closeout-memory.ts` A 路（二开新文件，自写 `streamChat` 循环）**：**单独一卡**评估是否迁 `summarize`（要先解它那 3 个冲突点）；**若用户要「把旧二开调模型的屎山删掉」，这是唯一该动的一处**，改完删 ~25-30 行。
4. **B2-2 `memory-consolidate.ts` / B2-3 `git.ts`：明确不动**——都是上游原版（前者函数体与上游同字，后者是上游 handler）；它们「就是原版」，谈不上重复，动它们只有冲突面。**登记为「已评估、不迁」**，防以后再被当重复提。

> **一句话交代给用户**：二开**自己写模型调用**的只有 `board-closeout-memory.ts:272` 一处（结项回流回退路）；其余 4 个 `streamChat` 点里 3 个是原版（会话循环、压缩、git 提交信息）、1 个是原版 `askMemoryModel`——**它们本来就是「原版的能力」，不是二开重复，不该删**。所以 §B 的「删掉旧二开自写模型调用」实际只剩 1 处候选（可迁但收益小），**不建议为了省 30 行去动低频回退路**。

---

## 为什么这样做 / 替代方案 / 后果 / 怎么验证

- **为什么这样做**：用户要「复用原版」+「删旧二开调模型屎山」。盘点后事实是：**绝大多数「调用模型」的点本来就是原版**（`summarize` / `askMemoryModel` / `git` 提交信息 / `agent-loop`），真正的二开自写只有 `board-closeout-memory.ts` 一处；A 表真正可省的重复集中在 i18n 双套、mock gate 副本、空模型壳这种**不涉及模型**的地方。**先看清哪些是原版、哪些才是二开，才不会误删原版能力**。
- **替代方案（否掉）**：
  - ① 抽出统一 `model-oneshot` 收口 5 处——第 7 节已否（用户明确不要二开再自造抽象；且要改 `git.ts`/`memory-consolidate.ts` 两处原版函数体，冲突面最大）。
  - ② 把 `memory-consolidate.askMemoryModel` 换成 `summarize`——**否**：`askMemoryModel` 的 system 可定制，`summarize` 的系统提示词固定是压缩口吻，换过去会让 `memory-condense` / `memory-tidy` 的 JSON 整理提示词失效。
  - ③ 把 `git.ts` 提交信息生成也迁 `summarize`——**否**：会丢 `cleanCommitMessage` / `genReason` / 60s 语义，且动上游 handler。
  - ④ 把 `board-closeout-memory` A 路迁 `summarize`——**中性/可做但优先级最低**：见 B2-1 三个冲突点。
- **后果**：换来「误删原版能力」的风险被排除、可执行清单按性价比排序；牺牲的是「一口气删掉所有调用模型代码」的爽感——因为**多数不是二开写的**，硬删会伤原版。留下的债：`board-closeout-memory` 的 `streamChat` 直调仍留着（低频），A4/A9 的重复仍留着（不涉及模型）。
- **怎么验证（盘点本身）**：
  - `git cat-file -e refs/remotes/upstream/main:<path>` 逐文件核对归属（本文每条已用）；`git diff refs/remotes/upstream/main -- <原版文件>` 确认改动范围；
  - `grep -n "streamChat(" apps/desktop/src/main/services/*.ts` 应命中 `agent-loop.ts` / `compaction.ts` / `git.ts` / `memory-consolidate.ts` / `board-closeout-memory.ts` 五处（与本文 §B 表一致）；
  - `node .deva/qa/check-duplication.cjs` 当前 **PASS（37 克隆 / 721 行）**，未因本盘点变动；
  - 改代码时按 B3 各步补对应判据（B2-1 用 `check-closeout-reflow.cjs` + 本地模型桩；新 `items-summarize` 按 phase-a §7.6）；回归 `pnpm typecheck`。

## 与 2026-12-17-items-sentence-overview-phase-a.md 第 7 节的关系

- **无取代关系，是补充**：第 7 节定「**新**调用点怎么复用原版 `compaction.summarize`」，本文定「**存量**哪里重复了、旧调模型的能不能删、怎么排」。
- 第 7 节 §7.5 说「存量两处本轮不动」；本文把它细化为：`git.ts` / `memory-consolidate.ts` **明确不迁（原版能力，不动）**；`board-closeout-memory` A 路**可迁但收益小、单卡评估**。**未推翻第 7 节结论**。
- 两篇共同约束：不新建 `model-oneshot` 之类抽象；改 `compaction.ts` 只加 `export` 一行；新调用点不自己写 `streamChat` 循环。
