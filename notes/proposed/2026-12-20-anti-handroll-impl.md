# 反手搓质量护栏实施落点（#100）

> 状态：**已拍板（2026-12-20），待实施**
> 日期：2026-12-20
> 唯一真值：本文是 #100 的实施落点。与 [反手搓质量护栏（字段级定义）](2026-12-20-anti-handroll-gates.md)、[需求交付闭环（总纲）](2026-12-20-unified-delivery-loop.md) 冲突时**以本文为准**（拦截点、入参、状态放哪、字段与档位）。两份细目保留「查什么」与字段定义。
> 取代检查：已搜 `proposed/`、`implemented/`、`rejected/`，无讲同一件事的旧 note；本文是 [应用内嵌知识模块实施落点](2026-12-20-knowledge-module-impl.md) 的下一张，消费它已落地的 `shared/research-brief.ts` 与 `knowledge_brief`。
> **部分被取代**：第 15 条 `acceptance` 字段形状（`string[]`）已由 [验收项编号（AC-n）](../implemented/2027-01-02-ac-criteria.md) 改为对象数组，其余各条仍有效。
> 只读调研，不写产品代码。路径一律相对 `apps/desktop/src/`，行号以 2026-12-20 的 `dev` 工作区为准。

**术语约定**：全文用中文业界概念，英文专业词首次出现时括注原词（上下文简报 / 引用溯源核验 / 工具调用前拦截 / 前置条件检查 / 基线对照 / 结构化输出校验 / 就绪定义 / 生成—评审循环 / 人工审批门 / 遥测与审计日志）。工具名、字段名、配置键是标识符，照旧。

---

## 0 结论摘要（一页）

| 问题 | 落在哪 | 一期做不做到 |
| --- | --- | --- |
| 简报校验器 | 新文件 `main/services/brief-validate.ts`（纯函数 `validateBrief(brief, prov, opts)`）；`shared/research-brief.ts` 只补类型，不塞逻辑 | 做 |
| 引用溯源登记 | 新文件 `main/services/brief-provenance.ts`（进程内 `Map<sessionId, ProvEntry[]>`）；登记点 `main/services/agent-loop.ts:1519`（`runGatedTool` 拿到 `res` 之后）；`knowledge_brief` 自己搜到的 `reuse[].ref` 与 `citations[].url` 也登记（否则校验器会拒掉生成器自己的产出） | 做 |
| 简报「回填后提交」入口 | **关键缺口**：`buildBrief`（`main/services/research-brief.ts:326`）不接模型回填字段，落盘的简报 `rejected/selfBuild/outOfScope/acceptance/terms` 恒为空。给 `knowledge_brief` 加回填入参，校验通过才标「已通过」 | 做 |
| 前置条件检查拦截点 | `agent-loop.ts:1259` 的 `loopTools` 表加 `write_file` / `edit_file` 两项（放行时 `return null` 落回原工具）；状态放新文件 `main/services/quality-guard.ts`，按 `turnId` 切轮 | 做 |
| 拦截确认卡 | **复用 `ask_user`**（`agent-loop.ts:329`），阻塞等用户选「先做调研 / 本次豁免」；不新造提议卡种 | 做 |
| 基线对照 | 同一次 `loopTools` 检查里按路径判 `renderer/` `mobile/`；「基线没有」的新增项把 `BriefCompare.add` 改成结构化条目并标 `inBaseline`，未确认时 `ask_user` 逐项确认 | 做 |
| `exit_plan` 校验 | `agent-loop.ts:1267` 的 `exit_plan` 处理里、`reviewPlan()`（`:344`）**之前**调 `validatePlanSections(plan)`，缺段直接回 `isError` | 做 |
| 看板卡 `acceptance` | `shared/board-protocol.ts:812` 加字段；`main/services/board-normalize.ts:72` 白名单 + `normalizeCard` 输出；`shared/board-gates.ts:46` 的 `evaluateGate(card,'building')` 加一道「验收标准非空」 | 做（字段 + 门）；流程归 #107 |
| 生成—评审循环 | 复用 `run_subagent`：`subagents.ts:101` 加内置子智能体 `Review`；`chat-prompts.ts:269` 加可选 `model` 入参；轮次上限拦在 `subagent-run.ts:121` 的 `prepareNewSubagent` | 做 |
| 人工审批门 | `loopTools` 加 `run_command`（拦 `git commit` / `git push`）与 `board_link_commit` 两项，批准后记会话级放行 | 做 |
| 设置开关 | `config.json` 顶层 `antiHandroll: { level: 'off' \| 'standard' \| 'strict' }`，默认 `off`（2026-12-27 用户拍板，原为 `standard`）；主进程读在 `quality-guard.ts`，渲染层新组件挂 `renderer/src/redesign/SettingsPane.tsx:109` | 主进程做；设置页 UI 归界面 |
| 遥测 | 只在 `quality-guard.ts` 留 `recordGuardEvent()` 空函数与调用点 | 不实现（#110） |
| `run_command` 写文件绕过 | 不拦，记缺口 | 不做 |

---

## 1 上下文简报校验器（结构化输出校验 + 引用溯源核验）

### 1.1 #106 已落地的现状（读代码确认）

- 类型：`shared/research-brief.ts:70` `ResearchBrief`（`reuse` / `rejected` / `compare?` / `selfBuild` / `outOfScope` / `acceptance` / `gaps` / `terms` / `citations` / `pendingReview`，数组字段必有）；`BriefCompare`（`:33`，`baseline: BriefReuseItem[]`、`current: string[]`、`add: string[]`）；`BriefCitation`（`:54`，`url` / `fetchedAt`）。
- 生成：`main/services/research-brief.ts:326` `buildBrief()`，落盘 `:465` `saveBrief()` → `~/.deva-plus/data/knowledge/briefs/<sessionId>/<generatedAt>.json`（目录 `:452` `briefDir()`）。
- 工具：`tools.ts:5498` `runKnowledgeBrief`（规格 `tools.ts:1307`），入参只有 `query` / `flags` / `needsCompare` / `repeatCount` / `trivial` / `networkApproved`。

### 1.2 关键发现：现在没有「模型回填后的简报」

`buildBrief` 末尾（`research-brief.ts:431-445`）把模型字段写死成空：`rejected: []`、`selfBuild: ''`、`outOfScope: []`、`acceptance: []`、`terms: []`，并在 `gaps` 里写三条「需补」（`:386-388`）。`saveBrief` 落的就是这份空字段简报。

结论：**校验器要读的「通过校验的简报」现在不存在**，必须补一个回填入口。默认做法（不新增工具，贴合细目「`knowledge_brief` 读写一份结构化产物」）：

1. 第一次 `knowledge_brief({ query })`：同现在，返回生成器简报 + 一段说明「按 `rejected` / `selfBuild` / `outOfScope` / `acceptance` / `terms` / `compare.current` / `compare.add` 回填后再调一次」。
2. 第二次 `knowledge_brief({ query, rejected, selfBuild, outOfScope, acceptance, terms, compare: { current, add } })`：把回填字段合进简报 → 跑 `validateBrief` → 不通过就 `isError: true` 并逐条列问题（不落盘、不标通过）；通过才 `saveBrief` 并标「本轮已通过」。
3. `reuse` 不让模型写：它来自生成器（路 1 / 路 2 / 路 3），模型只补 `rejected` 等字段；要补一条模型自己查到的仓内实现，用新入参 `extraReuse: BriefReuseItem[]`（每条也过引用溯源核验）。

### 1.3 引用溯源登记表（`brief-provenance.ts`，新建）

**登记什么**（只认本会话真实工具调用成功返回）：

| 工具 | 登记内容 | 从哪取 |
| --- | --- | --- |
| `read_file` | 绝对路径 + 已读行区间 `[offset, offset+已返回行数]`（`offset` 缺省 1、`limit` 缺省 `READ_DEFAULT_LINES`，实际区间以返回正文最后一行行号为准） | `tc.args` + `res.content`（`numberedText` 格式 `tools.ts:2234`，每行前缀 `%6d\t`） |
| `grep` | 命中的每条 `路径 + 行号`（内容行格式 `path:line: 文本`，`tools.ts:5729`） | `res.content` 逐行解析 |
| `glob` | 列出的每个相对路径 + 文件总行数（惰性：校验时才 `fs` 读行数） | `res.content` 逐行 |
| `web_fetch` | `url` + `fetchedAt`（成功即当下 `Date.now()`；HTTP 非 2xx 是 `isError`，不登记） | `tc.args.url` + `res.isError` |
| `knowledge_brief`（生成器自身） | `brief.reuse[].ref`（`path:line` 与 stock pointer）+ `brief.citations[]`（`url` / `fetchedAt`） | `res` 内返回的简报 JSON |

- **为什么 `knowledge_brief` 自己搜到的也要登记**：`reuse` 的 `ref` 来自 `knowledge-local` / `knowledge-stock`（`research-brief.ts:364-370`），不是模型调 `read_file` 读的。不登记的话校验器会把生成器自己的产出全判成「编造引用」。它同样是本会话一次真实工具调用的产出，口径一致。
- **登记点只有一个**：`agent-loop.ts:1519`（`runGatedTool` 里 `res` 拿到之后、`emit` 之前），形如 `if (!res.isError) noteProvenance(sessionId, tc.name, tc.args, res, ctx)`。串行执行与并行只读预取（`agent-loop.ts:1063-1072` 预取、`:1496-1498` 取回）**都汇到这一处**，不会漏。子轮（`isSub`）同 `sessionId`，照常登记（子智能体读的文件也是本会话的工具调用）。
- **路径归一**：`read_file` / `grep` / `glob` 的路径按 `baseDir(ctx)` 解析成绝对路径再存；`knowledge-local` 给的相对路径按 `resolveBriefRoot(workspaceRoot)` 解析。比较前统一 `path.resolve` + 大小写不敏感（Windows）。
- **放哪、什么时候清**：模块内 `Map<string, ProvenanceEntry[]>`（键 `sessionId`），进程内内存态。清空点三处：(a) 删除会话时（在 `chat.ts` 删会话的入口调 `clearProvenance(sessionId)`，与 `removeToolResults`（`tool-results.ts:33`）同一处顺手调）；(b) 进程退出自然丢失；(c) 不随轮清——同一会话跨轮查过的文件仍算「本会话查过」。**不做落盘**：落盘要新边车字段或新文件，一期避免；重启后未通过的简报重跑一次 `knowledge_brief` 即可（后果写进 §14）。
- **不做的**：不从 `StoredSession.messages` 反推（`clearStaleToolResults`（`tool-results.ts:184`）会把旧 `tool_result` 正文换成一行占位，行区间就丢了）。

### 1.4 校验器（`brief-validate.ts`，新建）

**为什么不塞进 `research-brief.ts`**：那个文件是生成器（476 行，已近上限）；校验器要读 fs、要读溯源表，是另一件事，拆开便于判据直调（同 #106 判据直调领域函数的做法）。

**不引依赖**：`package.json` 不加 ajv 之类。所谓「JSON Schema 校验」按 `shared/research-brief.ts` 的类型逐字段写纯函数（字段在不在、类型对不对、数组非空），不是引一个 schema 库。

纯函数签名（同步 + 一个异步 fs 入口，便于判据用临时目录直调）：

```ts
validateBrief(brief: ResearchBrief, prov: ProvenanceEntry[], opts: {
  uiTask: boolean          // 改界面任务（compare 必填）
  askedThisTurn: boolean   // 本轮调过 ask_user 且用户已答（selfBuild 必填时的前提）
  root: string | null
}): { ok: boolean; issues: BriefIssue[] }   // BriefIssue = { field, message }
```

规则表：

| 字段 | 规则 | 不通过时怎么说 |
| --- | --- | --- |
| 顶层 | `tier` ∈ 0/1/2；`query` 非空；`generatedAt` 是有限数；八个数组字段都是数组 | 「字段 X 缺失或类型不对」 |
| `reuse` | 数组非空；每条 `text` 非空；每条 `ref` 必填 | 「reuse[i] 没有引用（ref）」 |
| `reuse[].ref` = `path:line` | 路径存在；行号 ≥ 1 且 ≤ 当前文件总行数；**且**溯源表里有该路径的已读区间覆盖该行号（`read_file` 区间 / `grep` 命中行 / `knowledge_brief` 自带 ref） | 「reuse[i] 引用的 `路径:行` 本会话没读过 / 行号越界（文件共 N 行）/ 文件不存在」 |
| `reuse[].ref` = `http(s)://…` | 溯源表里有同 URL 的 `web_fetch` 或 `knowledge_brief` 抓取记录 | 「该网址本会话没抓取过」 |
| `reuse[].ref` = `#N` / `k_xxx` / `knowledge:k_xxx` | 格式检查通过即可（卡号与知识条目由 `board_get` / `knowledge_*` 产出，不要求会话记录） | 「引用格式不认识」 |
| `rejected` | 非空数组，每条非空串 | 「rejected 为空（至少 1 条：考虑过什么、为什么不选）」 |
| `compare` | `uiTask` 为真时必须存在；`baseline` 非空且每条 `ref` 过溯源；`current` 非空；`add` 非空 | 「改界面任务的简报缺基线对照」 |
| `compare.add[]`（结构化后） | 每条 `{ text, inBaseline, confirmed? }`；`inBaseline === false` 且 `confirmed !== true` → 不通过 | 「`add[i]` 标了基线没有、还没有用户确认」 |
| `selfBuild` | 非空时必须 `askedThisTurn`；空串可以（没自研） | 「填了自研理由但本轮没经 `ask_user` 拍板」 |
| `outOfScope` | 非空数组 | 「outOfScope 为空」 |
| `acceptance` | 非空数组 | 「acceptance 为空（至少 1 条验收标准）」 |
| `restatement`（#151） | 去空白后非空（`light` / `full` 都查；`none` 免） | 「restatement 为空（用术语重写后的需求）」 |
| `externalAcceptance`（#151） | 非空数组且每条非空串（`light` / `full` 都查；`none` 免） | 「externalAcceptance 为空（至少 1 条：除你我之外什么能证明结果正确，如测试 / 命令 / 观察）」 |
| `clarifications`（#151，`full` 档） | 非空时须本轮 `askedThisTurn === true`，每条 `question` / `chosen` 非空；空数组不要求问过 | 「填了澄清记录但本轮没经 ask_user 问过用户」 |
| `terms` | 非空数组；每条 `term` 非空；出现自造词（`coined: true` 或 `source` 以「自造」开头）时必须本轮 `askedThisTurn`（与强度无关） | 「terms 为空」/「自造词 X 未经用户确认」 |
| `terms[]` 四要素（#151，`full` 档） | 每条 `plain` / `quote` / `askFor` 非空；非自造词还须 `sourceRef` 非空且过引用溯源核验（同 `reuse[].ref` 的三种形态）；**自造词免 `sourceRef`** | 「terms[i] 缺 plain / quote / askFor / sourceRef」/「sourceRef 不可核」 |
| `gaps` | 可以是空数组（允许「没缺口」） | 不校验 |

- `selfBuild` 的「已 `ask_user`」怎么判：`agent-loop.ts:1313` 的 `ask_user` 处理里调 `noteAsked(sessionId, turnId)`（同 `quality-guard.ts` 的按轮状态）；`askedThisTurn` 由调用方传入。
- `terms` 的自造词：`shared/research-brief.ts` 的 `BriefTerm` 加可选 `coined?: boolean`；校验时 `coined === true`（或 `source` 以「自造」开头）要求本轮 `askedThisTurn`（同 `selfBuild`）。**自造词只认全局 `askedThisTurn`，不设逐词标记**（不设 `coinedConfirmed` 这类字段：一个字段没人消费就是放宽契约，确认过没有是全局事实，按词记会漂移）；自造词按定义查不到通行叫法，故免 `sourceRef` 必填与核验。

### 1.5 落点表（第 1 部分）

新建：

| 文件 | 职责 |
| --- | --- |
| `main/services/brief-provenance.ts` | 溯源登记表：`noteProvenance()` / `getProvenance()` / `clearProvenance()` / `provenanceCovers(prov, absPath, line)` |
| `main/services/brief-validate.ts` | `validateBrief()` 纯函数 + fs 行数核验（`fs.readFile` 后按 `\r\n\|\r\|\n` 切，行数口径与 `numberedText`（`tools.ts:2238-2240`）一致：末尾换行不算一行） |

改动：

| 文件:行 | 改什么 |
| --- | --- |
| `shared/research-brief.ts:33` | `BriefCompare.add: string[]` → `BriefCompareAdd[]`（`{ text: string; inBaseline: boolean; confirmed?: boolean }`）；`BriefTerm` 加 `coined?: boolean` |
| `main/services/research-brief.ts:400` | `compare = { baseline, current: [], add: [] }` 类型跟着改（空数组，类型不变） |
| `main/services/tools.ts:5498` `runKnowledgeBrief` | 接回填入参（`rejected` / `selfBuild` / `outOfScope` / `acceptance` / `terms` / `compare` / `extraReuse`）→ 合并 → `validateBrief` → 通过才 `saveBrief` 并调 `markBriefValidated(sessionId, ctx.turnId)`；工具规格 `tools.ts:1307` 的 `inputSchema` 加这些参数与说明 |
| `main/services/tools.ts:1482` `ToolContext` | 加可选 `turnId?: string`；`chat-turns.ts:609` 构造 `ctx` 时带上 `turnId`（`runTurn` 的形参就有） |
| `main/services/agent-loop.ts:1519` | `runGatedTool` 里 `res` 到手后调 `noteProvenance`（只 `!res.isError`） |
| `main/services/agent-loop.ts:1313` | `ask_user` 处理里调 `noteAsked(sessionId, turnId)` |
| `main/services/chat.ts` 删会话入口 | 顺手调 `clearProvenance(sessionId)`（与 `removeToolResults` 同一处） |

---

## 2 工具调用前拦截 · 前置条件检查

### 2.1 拦截点：`loopTools` 表，不是 `toolHandlers`

- `agent-loop.ts:1259` 的 `loopTools` 是「闸门前就地处理」的表；`runStepTools` 在 `:1159-1164` 查它，**返回 `null` 就落回原工具**（`runGatedTool`）。这与「命中就处理，否则 `return null`」的细目口径一致，也不用在循环里写 if/else。
- 给 `loopTools` 加两项：`write_file`、`edit_file`（即 `tool-catalog.ts:44-45` 两个 `category: 'edit'` 的文件编辑工具；`board_*` 那些也是 `edit` 但不在本门范围，按工具名点选，不按 category 扫）。
- `run_command` 不拦（缺口，细目已定）。`memory_write` / `memory_delete` 不拦（不动记忆系统）。
- 子轮（`depth > 0`）与定时任务（`interactive === false`）不拦：没有用户在场出确认卡。子轮写入归父轮任务，父轮本身要过门。

### 2.2 状态放哪：新文件 `main/services/quality-guard.ts`，按 `turnId` 切轮

不放进 `chat-state.ts`（那是多模块共用的挂起态），也不新增 `StoredSession` 边车字段（改 `chat-store.ts` 1003 行的大文件，一期避免）：

```ts
interface GuardState {
  turnId: string
  briefValidated: boolean   // 本轮 knowledge_brief 通过校验
  exempt: boolean           // 本轮用户豁免
  asked: boolean            // 本轮调过 ask_user
  firstWriteDone: boolean   // 本轮已经放过一次写（后续写不再重复问）
  commitApproved: boolean   // 会话级：用户已确认提交（不随轮清）
  newItemsConfirmed: string[] // 本轮用户确认过的「基线没有」新增项
}
const states = new Map<string, GuardState>()  // sessionId → state
```

- 每次进 `checkWriteGate(run, tc)` 先比 `state.turnId !== run.args.turnId` → 清掉轮内字段（保留 `commitApproved`）。**「豁免只对当前这一轮有效」就靠这一行**，不需要往 `chat-turns.ts` 挂钩子。
- 清理：会话删除时 `clearGuard(sessionId)`（同 `clearProvenance` 一处）。
- 「一次新任务（一条用户需求起）」= 一个 `turnId`（`chat-turns.ts:1292` 每次 `runTurn` 生成一个），与 `turnUserTexts`（`chat-state.ts:129`）同一粒度。

### 2.3 判定顺序（`checkWriteGate`）

1. 读档位 `readGuardLevel()`（§8）：`off` → 放行（不记日志）。
2. 本轮已 `firstWriteDone` → 放行（同一轮第二次写不再问）。
3. `state.briefValidated` 或 `state.exempt` → 置 `firstWriteDone` 放行。
4. 否则出确认卡（§2.4）：
   - 用户选「本次豁免」→ `state.exempt = true`，记遥测，返回 `isError: true` 的 tool_result：「用户已豁免本轮的前置条件检查，请重新调用刚才的工具」——**不替模型执行原调用**（`loopTools` 返回的是结果，不是执行）。
   - 用户选「先做调研」→ 记遥测，返回 `isError: true`：「先调 `knowledge_brief` 出上下文简报并按提示回填字段，校验通过后再写」。
   - 用户取消（`answers === null`）→ 返回「用户取消了本次写入」，不放行。
5. 基线对照（§3）：命中界面目录且本轮简报没覆盖 → 并入同一张确认卡的第 2 问。

### 2.4 确认卡形态：复用 `ask_user`（默认），不新造提议卡种

- 理由：`askUser`（`agent-loop.ts:329`）已经具备「发事件 → 挂 Promise → 阻塞循环 → 答案回灌」全套，且 `loopTools` 里本来就有 `turnId`；`ask_user` 的卡片与答复边车（`StoredSession.asks`）现成。
- 走的是**直接调 `askUser(turnId, sessionId, questions)`**（同 `:1316` 的 `ask_user` 处理），不经过模型自己调 `ask_user`，所以不吃 `allowAskUser` 的「一轮一问」限制。
- 问题文案（一题两选，选项顺序让「先做调研」在前）：
  - 题：`本轮要写文件，但还没有通过校验的上下文简报。怎么处理？`
  - 选项：`先做调研（推荐）` / `本次豁免`。
- **备选（不默认）**：新造提议卡 `reqexempt`（非阻塞，走 `reqproposals` 边车 + `chat-result-inject.ts:48` 的 `writeBackResult` 回灌）。代价：要改 `shared/chat-protocol.ts:1006` 的 `ReqProposalSeed`、`req-proposal.ts`、`req-resolve.ts`、`chat-display.ts`、渲染层两种新卡 + i18n + 手机端，而收益只是「不阻塞」——写操作本来就卡在这儿等，非阻塞没意义。**不采用**。
- 拒绝的情况：`depth > 0` 或 `!interactive` 时门不生效（§2.1），不会走到确认卡。

### 2.5 落点表（第 2 部分）

| 文件:行 | 改什么 |
| --- | --- |
| `main/services/agent-loop.ts:1259` | `loopTools` 加 `write_file`、`edit_file` 两项：`async (tc) => checkWriteGate(run, tc)`（返回 `LoopToolOutcome \| null`） |
| `main/services/quality-guard.ts`（新建） | `readGuardLevel()`、`checkWriteGate()`、`noteBriefValidated()`、`noteAsked()`、`clearGuard()`、`recordGuardEvent()`（空实现，§9） |
| `main/services/brief-validate.ts` | 被 `checkWriteGate` 与 `runKnowledgeBrief` 共用 |

---

## 3 基线对照（改界面目录）

- **触发**：`checkWriteGate` 里对 `write_file` / `edit_file` 的 `args.path` 按 `baseDir(ctx)` 解析成绝对路径，再转相对 `workspaceRoot` 的 POSIX 路径；命中基线目录（默认 `renderer/`、`mobile/`，可配，§8）即算「改界面任务」。子路径如 `apps/desktop/src/renderer/src/...` 与 `apps/desktop/src/mobile/...` 都含 `renderer/` / `mobile/` 段，用**路径段匹配**（`/(^|\/)renderer\//`），不用子串 `includes('renderer')`。
- **要求**：本轮通过校验的简报必须带 `compare`（`baseline` 非空且引用可核，见 §1.4 规则表），否则拦截卡的第 2 问是「缺基线对照，先补简报」。
- **「基线没有」的新增项须用户确认**：
  - 类型：`BriefCompare.add` 从 `string[]` 改成 `BriefCompareAdd[] = { text: string; inBaseline: boolean; confirmed?: boolean }`（`shared/research-brief.ts:33`）。`inBaseline: false` 表示「基线（`baseline` 里的引用文件）里没有这一项」。
  - 确认：`checkWriteGate` 发现本轮简报有 `inBaseline === false && !confirmed` 的项 → 用 `askUser` 逐项问（每题一选：`确认要加` / `不加了`）；「确认要加」写回 `state.newItemsConfirmed`，并把这个列表随 tool_result 回给模型让它重提简报时带上 `confirmed: true`（简报是落盘的，`state` 只活在本进程，所以「确认结果」以简报文件为准，state 只做本轮放行）。
  - 校验器（§1.4）在 `validateBrief` 里也查这一条：`inBaseline === false` 且没 `confirmed` 就 `ok: false`——保证不靠门也能拦住「没确认就写」。
- 落点：规则在 `quality-guard.ts` 的 `isBaselinePath(relPath)`（读配置里的目录表）；判定复用 `research-brief.ts:93` `pathsTouchUi` 的思路，但那个写死了 `UI_PATH_RE`（`:52`），门这里用可配目录表另写一个，并让 `pathsTouchUi` 与它共用同一份默认表，避免两处漂移。

---

## 4 `exit_plan` 结构化输出校验

### 4.1 加在哪一步

- 现有处理：`agent-loop.ts:1267-1304` 的 `loopTools.exit_plan` 先判 `depth > 0 || !interactive`，取 `pa.plan`，然后直接 `await reviewPlan(turnId, sessionId, plan)`（`:1278`，定义在 `:344`）。
- **加在 `reviewPlan()` 之前**：`validatePlanSections(plan)` 返回缺段列表；非空就直接返回 `{ content: '计划缺少必需段落：…（逐段说明该段要写什么）。补齐后重新调用 exit_plan。', isError: true }`，**不弹计划卡、不写 `plans` 边车**（`onPlanDecided` 不调）。
- 档位：`off` 不校验；`standard` / `strict` 校验四段（`strict` 另外要求每段非空字符数 ≥ 20，见 §8）。

### 4.2 四段怎么识别（纯函数，放 `quality-guard.ts`）

`validatePlanSections(plan: string): { missing: string[]; detail: string[] }`

- 四段（细目口径，与 `exit_plan` 工具说明一致）：`复用调研` / `否决的替代方案` / `验收标准` / `不做什么`。
- 识别规则（宽容，不挑格式）：按行扫，`^#{1,6}\s*` 标题、`^\*\*…\*\*$` 整行加粗、`^\d+[.、)]\s*` 编号行、`^【…】` 都算小标题行；把标题行归一（去空白、去标点、转小写）后按同义词组匹配：
  - 复用调研：`复用调研` / `复用` / `已有实现` / `reuse`
  - 否决的替代方案：`否决的替代方案` / `否决的方案` / `替代方案` / `被否` / `rejected`
  - 验收标准：`验收标准` / `验收用例` / `验收` / `acceptance`
  - 不做什么：`不做什么` / `不做` / `不在范围` / `outofscope`
- 命中后要求该标题到下一个标题之间**有正文**（非空、不只是空白）；缺标题或只有标题没正文都算缺段。
- 回给模型的错误逐段给出「缺哪段 + 该段要写什么 + 期望标题」，例如：`缺「否决的替代方案」：至少写一条考虑过但没选的方案及否掉的原因（可用小标题「## 否决的替代方案」）。`
- 同时更新 `exit_plan` 的工具说明（`tools.ts:1388`）把四段写成明确要求（现在是「把完整计划放进 plan」，没说四段）。

### 4.3 落点

| 文件:行 | 改什么 |
| --- | --- |
| `main/services/quality-guard.ts`（新建） | `validatePlanSections(plan, opts)` 纯函数（判据直调） |
| `main/services/agent-loop.ts:1276-1278` | `exit_plan` 处理：`reviewPlan` 前调校验，缺段直接回 `isError` |
| `main/services/tools.ts:1388` | `exit_plan` 工具说明写清四段必填 |

---

## 5 看板卡 `acceptance` 字段与就绪定义

### 5.1 协议字段（`shared/board-protocol.ts`）

- `BoardCard`（`:812`）加 `acceptance?: string[]`（**可选、不补默认值**，同 `features`（`:950`）的口径：老卡没有就是没有，`normalizeCard` 不回填空数组；空数组不写回盘）。放在 `verifications`（`:967`）附近，注释写明「验收标准（就绪定义用）；验收证据在 `verifications` / `board_verify`，两者不是一回事」。
- `BoardCardUpdate`（`:1376`）加 `acceptance?: string[] | null`（`null` / 空数组 = 清空，不传 = 不改）。
- `normalizeCard` 白名单 `BOARD_CARD_KNOWN_KEYS`（`main/services/board-normalize.ts:72`）加 `'acceptance'`，`normalizeCard`（`:189`）return 里加输出（`:549-550` 是 `verifications` 的写法，照它写：空数组不输出该键）。

### 5.2 写入：`board_update` 加参数（不改 `board_create` 的一期行为）

- `tools.ts:1089` `board_update` 规格的 `inputSchema` 加 `acceptance: { type: 'array', items: { type: 'string' } }`；`UPDATE_PARAMS`（`tools.ts:4855`）加 `'acceptance'`；`runBoardUpdate`（`:4857`）把它并进 `patch`。
- `updateCard`（`main/services/board-card.ts:292`）接 `acceptance`：逐条 trim、去空、去重；空 → 删键；写 `acceptance` 时同 `description` 一样走 `persist()`。
- `board_create`（`tools.ts:974` 规格 / `runBoardCreate`）**不加** `acceptance` 参数（建卡时还没有验收标准，细目也没要求；需要的话下一轮 `board_update` 补）。`board_get` / `board_list` 回执加一段 `acceptance`（有才显示）。
- 卡片界面（只读展示）与手机端归界面成员，见 §5.4 的清单。

### 5.3 就绪定义门（`shared/board-gates.ts`）

- 在 `evaluateGate`（`:46`）的 `planned || building` 分支（`:83`）里：`building` 这一列**除现有的「至少 1 条 confirmed 决策」外**，再要求 `card.acceptance` 非空（trim 后有内容）。缺时 `missing` 加一条：`验收标准为空：推进到「实现中」前要先用 board_update 写 acceptance（正常 / 空 / 长 / 错 / 重复 / 并发）`。
- **开关**：`evaluateGate` / `gatesBetween` / `evaluateAdvance` / `evaluateAdvanceTargets` 各加一个可选尾参 `opts?: { requireAcceptance?: boolean }`（**缺省 `true`**）。`off` 档的主进程调用方传 `{ requireAcceptance: false }`。
  - 为什么加参数而不是在 shared 里读配置：`shared/` 不 import 主进程模块（`shared/AGENTS.md`），必须保持纯函数。
  - 调用方（全部要跟类型）：
    - `main/services/board-advance.ts:114`、`:132`、`:215`（服务层强校验，`advanceCard` 这一处是真正拦住的）
    - `main/services/req-proposal.ts:318-319`（F 卡种子里的逐门证据）
    - `main/services/tools.ts:3983`（`board_move` 预检）
    - `renderer/src/dev-mock/bridge.ts:64-67`、`:1025`、`:1114`、`:1129`、`:1612`（不传 opts → 默认 `true`，mock 与主进程一致）
    - `mobile/plus/features/board/BoardPage.tsx:26`、`:240`、`:252`、`:272`（同上，不传 opts）
  - 主进程侧读档位传 opts 的地方集中成一个 helper：`quality-guard.ts` 的 `gateOpts()` 返回 `{ requireAcceptance: level !== 'off' }`，只改 `board-advance.ts` 与 `req-proposal.ts` 两处调用（`tools.ts:3983` 用同一个）。
- 老卡后果：老卡没有 `acceptance`，`standard` 下会被拦在「方案确认 → 实现中」这道门前，用 `board_update` 补一句验收标准即可过；`off` 档恢复原行为。**这是就绪定义的本意**，写进后果（§14）。

### 5.4 消费方清单（加字段要同步的四方）

| 侧 | 文件 | 改什么 |
| --- | --- | --- |
| shared | `shared/board-protocol.ts:812`、`:1376` | 字段 + 更新入参 |
| main | `main/services/board-normalize.ts:72`、`:189`、`:549` | 白名单 + 归一输出 |
| main | `main/services/board-card.ts:292` | `updateCard` 写字段 |
| main | `main/services/tools.ts:1089`、`:4855`、`:4857`、`:3983` | `board_update` 参数；门 opts；`board_get` 回执 |
| main | `main/services/board-advance.ts:114/132/215`、`req-proposal.ts:318` | 传门 opts |
| renderer | `renderer/src/redesign/BoardCardDetail.tsx`、`BoardCardTabs.tsx`、`board-shared.ts` | 卡片详情只读展示验收标准（与「验收」页签分开） |
| renderer | `renderer/src/dev-mock/bridge.ts`、`renderer/src/dev-mock/board-groups.ts` | mock 数据与门调用 |
| renderer | `renderer/src/i18n/messages.ts`、`fork.ts` | 文案键（中英同键） |
| mobile | `mobile/plus/features/board/CardOverview.tsx`、`CardPage.tsx`、`BoardPage.tsx`、`mobile/plus/mock/board-act.ts` | 详情只读展示 + 门调用 |
| 判据 | `.deva/qa/check-feature-points-fields.cjs` 那类「连续重启两次字段仍在」的判据 | 加一条 `acceptance` 同款（新判据见 §12） |

---

## 6 生成—评审循环（generator–critic）

### 6.1 复用 `run_subagent`，加一个内置子智能体 `Review`

- **不是新工具**：`run_subagent`（规格 `main/services/chat-prompts.ts:252`）已经具备「非 fork = 全新上下文」（`subagent-run.ts:154-158`：`messages: [{ role: 'user', content: prompt }]`）、「只把结论交回」、「并行/前台/后台」三件事。
- 新增内置子智能体（`main/services/subagents.ts`）：
  - `REVIEW` 定义加到 `BUILTIN_SUBAGENTS`（`:101`）。
  - `tools: READONLY_TOOLS`（同 Explore / Plan，含 `run_command` 只读查询）。
  - `prompt` 写清：① 只报四类问题（重复造轮子 / 验收标准不可测 / 与已有实现重复 / 自造概念与术语不统一），细节层（状态管理、防抖、日期库等裸写项）作为检查清单列在里面；② 输出格式：逐条 `{ 类别, 位置, 问题, 建议 }`，末尾一行 `结论：通过` 或 `结论：未通过（N 项）`；③ 规则文件先读 `.deva/anti-handroll.md` 与 `AGENTS.md`（任务包里给的路径）；④ 你**不改代码**，只评审。
  - `description` 一句话写进 `run_subagent` 的专家清单（`chat-prompts.ts:268` 自动带出）。
- **任务包（无状态）**：每轮 `run_subagent({ agent: 'Review', prompt })` 的 `prompt` 由主智能体按固定骨架写，规则写进 `Review` 的 system prompt 与 `run_subagent` 描述：
  1. 评审对象：方案文本，或改动差异（`git diff` 输出 / 改动文件清单，由主智能体放进 prompt，或告诉评审者跑哪条 `git diff` 命令）；
  2. 上一轮未解决的问题清单（第一轮写「无」）；
  3. 规则文件路径（`.deva/anti-handroll.md`、`AGENTS.md`、`.deva/qa/`）。
  - 不带上一轮推理与作者辩解——**靠主智能体不写进去**（无状态子智能体天然不带）；`send_to_subagent` 续聊同一评审者会带上下文，**评审循环不用 `send_to_subagent`**（每轮新开 `run_subagent`）。
- **可换模型**：
  - `chat-prompts.ts:269` `run_subagent` 的 `inputSchema` 加可选 `model: { type: 'string', description: '评审模型引用 "providerId:modelId"；省略跟随父轮' }`。
  - `SubagentRecord`（`main/services/subagent-store.ts:20`）加 `model?: string`，`prepareNewSubagent`（`subagent-run.ts:141-161`）从 `tc.args.model` 写入。
  - `runSubagentLoop`（`subagent-run.ts:269` 现在是 `model,`）：改成 `const subModel = rec.model ? resolveModelRefOrNull(rec.model) ?? run.args.model : run.args.model`（`model-resolve.ts:96`），并在结论前缀说明：`rec.model` 解析不到 → `（指定的评审模型不可用，已回落父轮模型：同模型评审）`；`rec.model` 未给 → 不提示；给了且解析到、但与父轮同 `providerId:model` → 前缀 `（同模型评审：未指定其他模型）`。
  - 语义沿用 `model-resolve.ts:1-10` 的头注释（它本来就写了「子智能体可指定一个已配置模型运行」，是现成能力，不是新造）。

### 6.2 上限 3 轮怎么记、在哪拦

- **记在历史里，不加状态**：轮次 = 本轮（`turnId`）历史里已经发起过的 `run_subagent` 且 `args.agent === 'Review'` 的次数。数法：从 `run.args.history` 末尾往前，跳过 `role: 'user'` 且内容里带 `tool_result` 的消息（那是工具回灌，不是用户发言），直到遇到真正的用户消息（没有 `tool_result` 部分的 `user` 消息）为止；统计这段里的 `assistant.tool_use` 中 `name === 'run_subagent' && args.agent === 'Review'` 的条数。纯函数 `countReviewRounds(history)`，放 `quality-guard.ts`，判据直调。
- **拦在哪**：`subagent-run.ts:121` 的 `prepareNewSubagent`。**不能放 `loopTools`**：同一步里的 `run_subagent` 在 `runStepTools` 进循环前就并行启动了（`agent-loop.ts:1052-1058`），`loopTools`（`:1159`）跑时子智能体已经在跑。`prepareNewSubagent` 对前台与后台（`launchBackgroundSubagent`）都先走，拦在那里两条路都拦住：`countReviewRounds >= 3` → 返回 `{ label: 'Review', note: '', error: '评审已到 3 轮上限仍未收敛：把未解决的问题列给用户决定，不要继续派评审。' }`（`runSubagentCall:379-386` 会把它当 `isErr: true` 的结论交回）。
- 默认 2 轮、上限 3 轮：写进 `run_subagent` 工具说明里给模型的引导（「评审默认跑 2 轮；第 3 轮后必须交用户」）；硬上限在代码里。

### 6.3 落点

| 文件:行 | 改什么 |
| --- | --- |
| `main/services/subagents.ts:101` | `REVIEW` 定义 + 进 `BUILTIN_SUBAGENTS` |
| `main/services/chat-prompts.ts:252-292` | `run_subagent` 描述加评审用法一句；`inputSchema` 加 `model` |
| `main/services/subagent-store.ts:20` | `SubagentRecord.model?: string` |
| `main/services/subagent-run.ts:121`、`:269` | 轮次上限拦截；按 `rec.model` 解析模型 + 提示 |
| `main/services/quality-guard.ts` | `countReviewRounds(history)` 纯函数 |
| `renderer/src/features/chat/blocks.tsx:209` | `run_subagent` 的 `TOOL_META` 已有，无需新工具元数据（子智能体名字由 Task 卡显示） |

---

## 7 人工审批门（提交门）

### 7.1 拦什么、在哪拦

- **`git commit` / `git push`**：走 `run_command`（没有专门的 git 工具，`tool-catalog.ts` 里没有任何 `git_*`）。在 `loopTools` 加 `run_command` 一项：
  1. 取 `tc.args.command`，用正则判是否含 `git commit` / `git push`：现有 `GIT_COMMIT_RE = /\bgit\b[^\n]*?\bcommit\b/`（`tools.ts:2202`，私有常量，挪到 `quality-guard.ts` 导出复用），另加 `GIT_PUSH_RE = /\bgit\b[^\n]*?\bpush\b/`（同样避开 `git log --grep push` 这类误伤：要求 `git` 与 `commit`/`push` 之间没有 `|` `;` 之外的分隔……一期就按现有正则口径，误伤写进缺口）。
  2. 未放行 → 出确认卡（`askUser`，`turnId` 现成）：`即将执行 git commit / git push，确认提交吗？` 选项 `确认提交` / `暂不提交`。
  3. 确认 → `state.commitApproved = true`（会话级，不随轮清，对应细目「确认后本会话放行」），记遥测，`return null` → 落回 `runGatedTool` 正常执行（检查点、输出、`autoCaptureCommitFromCommand` 全走原路，不绕过）。
  4. 暂不提交 → 返回 `isError: true`：「用户没有确认这次 git commit / git push，未执行。改完等用户明确确认后再提交。」不执行。
- **`board_link_commit`**：`loopTools` 加 `board_link_commit` 一项：`state.commitApproved` 为真 → `return null`（落回原工具）；否则出同一张确认卡；确认后放行（`return null`），拒绝回 `isError`。
- **结项**：AI 没有结项入口（结项只能人经 IPC 调 `closeoutCard`；`board_propose_closeout` 只是提议、不写盘），不需要拦。
- 档位：`off` 不拦；`standard` / `strict` 拦。定时任务（`!interactive`）不弹卡：`standard` 下直接拒（`isError`，「无人值守不能提交，等用户确认」），因为无人值守时「用户明确确认」根本不存在。子轮（`depth > 0`）同样不弹卡，直接拒。
- 用户「明确确认」的表达 = 在确认卡上点 `确认提交`（`ask_user` 的答复）。不需要新协议字段。

### 7.2 已查的缺口

1. `run_command` 成功后 `autoCaptureCommitFromCommand`（`tools.ts:2204`）会自动把提交挂到看板卡——它不经 `board_link_commit` 工具。但 `git commit` 本身已被门拦，所以「挂卡」不是绕过路径；`board_link_commit` 单独拦是为「提交在别处（终端）做过、AI 只挂卡」那种情形。
2. 命令字符串判 `git commit` / `git push` 是字面匹配：藏在 npm 脚本（`pnpm run release` 里调 `git push`）或 shell 别名里的绕不过；与「`run_command` 写文件不拦」同一类缺口，记在 §10。
3. 放行是会话级（`commitApproved` 一置就一直放行到会话删除）。按细目口径「确认后本会话放行」；要更细（按命令 / 按 sha）留二期。

### 7.3 落点

| 文件:行 | 改什么 |
| --- | --- |
| `main/services/agent-loop.ts:1259` | `loopTools` 加 `run_command`、`board_link_commit` 两项：`async (tc) => checkApprovalGate(run, tc)`（放行 `return null`） |
| `main/services/quality-guard.ts` | `checkApprovalGate()`、`isCommitCommand(command)`、`GIT_COMMIT_RE`（从 `tools.ts:2202` 挪来）、`GIT_PUSH_RE` |
| `main/services/tools.ts:2202` | 改用 `quality-guard.ts` 导出的 `GIT_COMMIT_RE`（`autoCaptureCommitFromCommand` 里那处，避免两份正则漂移） |

---

## 8 设置开关（三档）

### 8.1 存哪、怎么读

- `config.json` 顶层键 `antiHandroll: { level: 'off' | 'standard' | 'strict' }`。理由：`config.json` 是主进程明文配置（`main/services/config.ts:8-15`），`getConfig()`（`:214`）直接读，渲染层用 `window.deva.config.set` 写（顶层浅合并，`preload/index.ts:768` → `ipcMain.handle('config:set')` `config.ts:733`）。不放进 `board-settings.json`（那是看板界面偏好，`board-settings.ts:8-17` 说明了它和配置是两回事）。
- 读取：`quality-guard.ts` 的 `readGuardLevel()`：`getConfig().antiHandroll?.level`，合法值取之；缺失 / 非法 / 读配置抛错一律回落 `'off'`。**2026-12-27 用户拍板改成默认 `off`**（原为 `standard`）：新用户没选过就不该被默认开着这套门，要开由设置页自己选；显式存了 `standard` / `strict` 的老配置照旧生效。
- 不写进 `shared/`：只有主进程读它（`shared/` 的类型不需要它）。

### 8.2 三档各管什么（默认值，见 §13）

| 档 | 前置条件检查（§2） | 基线对照（§3） | `exit_plan` 四段（§4） | `acceptance` 推进门（§5） | 提交门（§7） | 评审循环（§6） |
| --- | --- | --- | --- | --- | --- | --- |
| `off`（默认） | 关 | 关 | 关 | 关（`requireAcceptance: false`） | 关 | 可手动派 `Review`，不拦轮次 |
| `standard` | 开（`write_file` / `edit_file`） | 开（`renderer/` `mobile/`） | 开（四段有内容即可） | 开 | 开 | 开；默认建议 2 轮、上限 3 轮 |
| `strict` | 开 | 开 | 开 + 每段正文 ≥ 20 字 | 开 | 开 + `board_link_commit` 前要求本会话至少跑过 1 轮 `Review`（`countReviewRounds ≥ 1`） | 开；`strict` 下改代码后必须跑 ≥ 1 轮评审才能挂提交 |

### 8.3 渲染层要改的文件（归界面成员）

| 文件 | 改什么 |
| --- | --- |
| `renderer/src/redesign/SettingsPane.tsx:109` | 在设置页挂一个新区块（与 `section === 'board' && <BoardSettingsPanel />` 同款；可放 board 分区里，或新开 section） |
| 新建 `renderer/src/redesign/AntiHandrollSetting.tsx` | 三档选择行（复用 `.cf-set` / `.cf-set__row` 与 `.btn`；照 `WorktreeRootSetting.tsx` 的「自己拉值、自己保存、失败显示主进程原文」模式）；读 `window.deva.config.getSync()`，写 `window.deva.config.set({ antiHandroll: { level } })`（整对象写，浅合并不会丢兄弟键，但同对象里只这一个键） |
| `renderer/src/i18n/messages.ts`、`fork.ts` | 三档名称与说明、保存失败文案（中英同一键） |

- 读配置的现成通道：`window.deva.config.getSync()`（`preload/index.ts`，渲染层 `resizable.tsx:115` 用它写 `layout`，`store/models.tsx:365` 用它写 `models`）。无需新 IPC。

---

## 9 遥测与审计日志（属 #110，本卡只留接口点）

- 在 `quality-guard.ts` 放一个空实现：`recordGuardEvent(event: GuardEvent): void {}`，`GuardEvent = { at: number; sessionId: string; turnId?: string; kind: GuardEventKind; detail?: string }`，`GuardEventKind = 'gate-block' | 'gate-exempt' | 'gate-pass' | 'baseline-block' | 'baseline-confirm' | 'plan-reject' | 'review-round' | 'review-limit' | 'commit-ask' | 'commit-approve' | 'commit-deny'`。**函数体一期不写盘**（#110 再实现写本地 jsonl）；`kind` 与字段在本卡定死，#110 不再改调用点。
- 该记一条的调用点（每一处都只调这一个函数）：

| 位置 | kind |
| --- | --- |
| `checkWriteGate` 拦下（出确认卡前） | `gate-block` |
| 用户在确认卡上选「本次豁免」 | `gate-exempt` |
| `checkWriteGate` 因简报已通过 / 本轮已放行而 `return null` | `gate-pass`（一轮只记一次，`firstWriteDone` 由 false 变 true 时） |
| 基线对照缺 `compare` / 有未确认新增项 | `baseline-block` |
| 用户确认「基线没有」的新增项 | `baseline-confirm` |
| `exit_plan` 缺段被拒 | `plan-reject`（detail 写缺哪段） |
| `prepareNewSubagent` 每次派出 `Review` | `review-round`（detail 写轮次号与模型是否同父轮） |
| `prepareNewSubagent` 到 3 轮上限被拒 | `review-limit` |
| `checkApprovalGate` 出确认卡 | `commit-ask`（detail 写 `git commit` / `git push` / `board_link_commit`） |
| 用户点确认 / 暂不提交 | `commit-approve` / `commit-deny` |

- 「误报（用户标不该拦）」这一指标 #110 需要一个用户手势；一期不加手势，`GuardEvent` 里预留 `detail` 即可。

---

## 10 不做（边界，逐条落到文件）

| 不做 | 落点 |
| --- | --- |
| 不动记忆系统 | 不改 `memory.ts` / `memory-read.ts` / `memory-archive.ts`；`memory_write` 不在写类拦截名单里 |
| 不引依赖 | `package.json` 不加包（校验器手写，不用 ajv） |
| 不拦 `run_command` 写文件 | `loopTools` 的 `run_command` 项只判提交命令；重定向 / `node -e` 写文件不拦（缺口） |
| 不拦 `run_command` 里藏在脚本中的 git 提交 | 同上，字面正则（缺口） |
| 不新造提议卡种 | 拦截确认一律走 `askUser`；`shared/chat-protocol.ts` 不动 |
| 不改 `chat-store.ts` | 不加 `StoredSession` 边车字段（状态都在 `quality-guard.ts` / `brief-provenance.ts` 的进程内 `Map`） |
| 不改 `chat-turns.ts` 的 `runTurn` 流程 | 只在 `:609` 的 `ctx` 里多带一个 `turnId`；不在 `runTurn` 里挂钩子 |
| 不做 `exit_plan` 之外的方案校验 | 不改 `reviewPlan` 的裁决通道 |
| 不实现遥测写盘、不做流程条 UI | #110 / #109 |
| 不做独立验收派发与失败项判据草稿 | #107 |
| 不写测试文件 | 只写 `.deva/qa/` 判据脚本（§12），遵守「开发期不写测试，只写边界」 |

---

## 11 依赖顺序（实施步骤）

1. `shared/research-brief.ts` 类型小改（`BriefCompareAdd`、`BriefTerm.coined`）——纯类型，无依赖。注意同步 `research-brief.ts:400` 的 `compare` 构造。
2. `shared/board-protocol.ts` 加 `acceptance` 字段 + `BoardCardUpdate`；`main/services/board-normalize.ts` 白名单与输出；`board-card.ts:292` 写字段；`tools.ts` `board_update` 参数与回执。
3. `shared/board-gates.ts` 加 `acceptance` 门与 `opts` 参数；同步全部调用方（`board-advance.ts`、`req-proposal.ts`、`tools.ts:3983`、`dev-mock/bridge.ts`、`mobile/.../BoardPage.tsx`）。
4. `main/services/quality-guard.ts`（档位读取、状态表、`countReviewRounds`、`validatePlanSections`、`isCommitCommand`、`checkWriteGate` / `checkApprovalGate` 骨架、`recordGuardEvent` 空实现）——纯逻辑 + 读 `getConfig()`，可判据直调。
5. `main/services/brief-provenance.ts` + `agent-loop.ts:1519` 的登记调用 + `chat.ts` 删会话清理；`ToolContext.turnId`（`tools.ts:1482` + `chat-turns.ts:609`）。
6. `main/services/brief-validate.ts` + `tools.ts:5498` `runKnowledgeBrief` 回填入参与校验 + `knowledge_brief` 规格 `:1307`。
7. `agent-loop.ts` 的 `loopTools` 三处接入：`write_file` / `edit_file`（§2）、`exit_plan`（§4）、`run_command` / `board_link_commit`（§7）；`ask_user` 里 `noteAsked`（`:1313`）。
8. 评审循环：`subagents.ts` 的 `REVIEW`、`chat-prompts.ts` 的 `model` 入参、`subagent-store.ts` 的 `model`、`subagent-run.ts:121/269` 的轮次与模型。
9. 渲染层（界面成员）：设置页三档（§8.3）、卡片详情只读展示 `acceptance`、i18n。
10. 判据 `.deva/qa/check-guard-*.cjs`（§12）。

---

## 12 验收标准（可执行判据）

判据脚本照 #106 的做法：临时 `DEVA_HOME` + 直调领域函数（esbuild bundle 后 require），至少 2 路反向注入（改坏一条规则，判据必须红）。

1. `.deva/qa/check-guard-provenance.cjs`：`noteProvenance` 记 `read_file`（行区间）/ `grep`（命中行）/ `glob`（路径）/ `web_fetch`（url+fetchedAt）；`provenanceCovers` 对越界行、没读过的文件、没抓过的 URL 返回 false；`clearProvenance` 后全空；`isError` 结果不登记。
2. `.deva/qa/check-guard-validate.cjs`：空简报（`buildBrief` 原样）校验失败并逐条列出 `rejected` / `outOfScope` / `acceptance` / `terms` 缺；不存在的路径、越界行号、本会话没抓过的网址各报对应 issue；`selfBuild` 非空且 `askedThisTurn: false` 报错；`uiTask: true` 且无 `compare` 报错；`compare.add` 有 `inBaseline: false` 未确认报错；补齐后 `ok: true`。
3. `.deva/qa/check-guard-precondition.cjs`：构造 `LoopRun` 调 `checkWriteGate`——无简报首次 `write_file` 返回「出确认卡」分支（用桩替换 `askUser` 的 emit/等待）；选豁免 → 同 `turnId` 再写放行；换 `turnId` 后再写又拦；`off` 档不拦；`run_command` 不拦；`depth > 0` / `!interactive` 不拦。
4. `.deva/qa/check-guard-baseline.cjs`：`isBaselinePath('apps/desktop/src/renderer/src/x.tsx')` 为真、`docs/renderer.md`（占位路径，不纳入版本管理）为假（段匹配不是子串）；命中界面路径且简报无 `compare` → 拦。
5. `.deva/qa/check-guard-plan.cjs`：`validatePlanSections` 对缺段计划返回缺的段名（四种格式：`## 标题` / 加粗行 / 编号行 / `【标题】` 都认）；只有标题没正文算缺；四段齐全返回空。`agent-loop` 的 `exit_plan` 处理在缺段时不调用 `reviewPlan`（打桩计数）。
6. `.deva/qa/check-guard-acceptance-gate.cjs`：`evaluateGate(card,'building')` 在 `acceptance` 空 / 缺时 `ok: false` 且 `missing` 含「验收标准」；`opts.requireAcceptance: false` 时与现在一致；`planned` 门不受影响；`advanceCard` 在 `standard` 下拒绝推进并给出缺口文案。
7. `.deva/qa/check-guard-card-field.cjs`：`normalizeCard` 保留 `acceptance`（连续读盘两次仍在）、空数组不落盘、老卡没有该键不被补键；`board_update` 写 / 清 `acceptance`；`board_get` 回执带该段。
8. `.deva/qa/check-guard-review.cjs`：`countReviewRounds` 只数本轮真正用户消息之后的 `run_subagent(agent: 'Review')`；第 4 次 `prepareNewSubagent` 返回上限错误；`model` 未给时不改模型、给了非法引用回落父轮并在结论里带「同模型评审」提示；`rec.messages` 长度 1（全新上下文）。
9. `.deva/qa/check-guard-commit-gate.cjs`：`isCommitCommand` 对 `git commit -m x` / `git push origin dev` 为真，对 `git log --oneline` / `echo git commit`（无 `git` 词边界）为假；`checkApprovalGate` 未放行时 `board_link_commit` 出确认卡分支、确认后放行且 `commitApproved` 跨轮保留；`off` 档不拦。
10. `.deva/qa/check-guard-level.cjs`：`readGuardLevel` 缺配置 / 非法值 / 配置损坏 → `off`（2026-12-27 改）；`off` / `standard` / `strict` 原样；缺省 `off` 下写门 / 提交门 / 基线对照 / `acceptance` 推进门 / 结项「先失败后通过」都不拦（配 `standard` 对照）。
11. 回归：`check-tool-result-reqproposal.cjs`、`check-tool-meta.cjs`、`check-i18n-keys.cjs`、`check-board-conversation-sync.cjs`（`shared/board-gates.ts` 的文案与 mock 同源）、`check-feature-points-fields.cjs` 不红。
12. 真机（归 #107 验收）：`off` 档下旧卡能从 `planned` 推到 `building`；`standard` 下旧卡被拦、补 `acceptance` 后通过；无简报写文件出确认卡，选「本次豁免」后本轮放行、下一轮用户消息后再拦。

---

## 13 待拍板项与默认

> **2026-12-20 用户拍板**：#10 三档保留 `strict`；#16 老卡没有 `acceptance` 会被拦（补一句即可过）；#4 前置条件检查的确认卡复用 `ask_user`。其余按默认实施。

| # | 问题 | 默认（不答按此实施） | 代价 / 备注 |
| --- | --- | --- | --- |
| 1 | 简报「回填后提交」用哪个入口 | 给 `knowledge_brief` 加回填入参（不新增工具） | 工具入参变多，说明要写清「第一次生成、第二次回填」两步 |
| 2 | 引用溯源表存哪 | 进程内 `Map<sessionId, …>`，不落盘；删会话时清 | 重启后要重跑一次 `knowledge_brief`；要跨重启就加边车或文件（二期） |
| 3 | 生成器自己的 `reuse` 引用算不算「本会话工具调用记录」 | 算（`knowledge_brief` 调用时登记） | 不算的话校验器会拒掉生成器产出 |
| 4 | 前置条件检查的确认卡形态 | `ask_user`（阻塞），不新造 `reqexempt` 提议卡 | 选提议卡要多改协议 + 两种新卡 + 手机端 |
| 5 | 豁免粒度 | 按 `turnId`（一次用户发言到下一次），存 `quality-guard.ts` 进程内 | 重启丢豁免，可接受（重问一次） |
| 6 | 写类拦截名单 | `write_file` / `edit_file`；`run_command`、`memory_write` 不拦 | 缺口：`run_command` 写文件、npm 脚本里的 git 提交 |
| 7 | 基线目录 | `renderer/`、`mobile/` 路径段匹配；配置项 `antiHandroll.baselineDirs?: string[]` 覆盖 | 新增其它界面目录要加配置 |
| 8 | 「基线没有」怎么标、怎么确认 | `compare.add` 改结构化 `{ text, inBaseline, confirmed? }`；未确认时 `ask_user` 逐项问 | 改 `shared/research-brief.ts` 类型（#106 生成器只需跟着改类型，行为不变） |
| 9 | `exit_plan` 缺段怎么判 | 小标题同义词组 + 该段有正文；四段各给一个推荐标题写进错误文案 | 模型用别的叫法可能误拒；同义词组收宽一点 |
| 10 | 三档语义（尤其 `strict`） | `standard` = 五个拦截点全开；`strict` = 另加「四段正文 ≥ 20 字」「`board_link_commit` 前须有 ≥ 1 轮 `Review`」「改代码后须评审」 | `strict` 的判定细节（什么算「改代码」）可按文件工具调用判，一期只做「`board_link_commit` 前 ≥ 1 轮」 |
| 11 | 配置键名 | `config.json` 顶层 `antiHandroll: { level }` | 若嫌长可改 `qualityGuard`，但仓库里既有文件名是 `.deva/anti-handroll.md`，用同一个词 |
| 12 | 评审者是新工具还是 `run_subagent` 的 `agent` | 复用 `run_subagent`，加内置子智能体 `Review` + 可选 `model` 入参 | 不新增工具，`tool-catalog.ts` 不改 |
| 13 | 评审轮次怎么记 | 从本轮历史数 `run_subagent(agent:'Review')` 次数，上限拦在 `prepareNewSubagent` | 不能拦在 `loopTools`（子任务提前并行启动） |
| 14 | 提交门放行粒度 | 会话级（`commitApproved` 不随轮清） | 细目原话「确认后本会话放行」；按命令粒度留二期 |
| 15 | `acceptance` 字段形状与写入 | `string[]`；`board_update` 加参数写，`board_create` 不加 | #107 的验收流程基于它 |
| 16 | 老卡没有 `acceptance` 会不会被门拦 | 会（`standard` 下拦在 `building` 前，补一句即可过）；`off` 档不拦 | 这是就绪定义的本意，需用户知情 |
| 17 | 遥测接口 | `recordGuardEvent` 空实现 + 调用点；`kind` 清单本文 §9 定死 | 实现归 #110 |

---

## 14 后果

- **换来**：没有通过校验的上下文简报就写不了文件（除非用户豁免本轮）；简报里的每条引用都能对回本会话真实工具调用（路径存在、行号不越界、网址抓过）；改界面缺基线对照会被拦、「基线没有」的新增项必须用户点头；`exit_plan` 缺段当场拒；卡上没有验收标准推不到「实现中」；评审每轮全新上下文、可换模型、有硬上限；未获确认不提交。全部复用现有通道（`ask_user` / `run_subagent` / `board_update` / `config.json`），不加依赖、不加边车字段。
- **牺牲**：每次新任务多一次 `knowledge_brief` 回填 + 校验；首次写文件可能多一张确认卡；老卡要补 `acceptance` 才能推进；`strict` 档多一轮评审。
- **留下的债**：`run_command` 写文件与脚本内 git 提交绕得过；溯源表与档位状态在进程内，重启后要重跑简报、重问豁免；提交门按字面正则判命令；「误报」没有用户手势可标（#110 再定）；`compare.add` 类型改了，#106 生成器要跟着编译通过。
