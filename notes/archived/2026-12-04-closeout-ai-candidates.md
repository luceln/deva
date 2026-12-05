# 结项候选 · AI 生成方案（把 1.5 秒假定时器换成真模型）

> **本文进 `archived/`（2026-12-05）**：已被 [结项改走会话内嵌卡 reqcloseout](../implemented/2026-12-05-closeout-inline-card.md) **完全取代**，仅作历史。
> 旧方案「全屏结项屏 + 主进程自拼 streamChat」已整体作废并删除，正文一字未改。

> 状态：**proposed（未落地）**。本文只出方案，不改任何 `main/` / `shared/` / `renderer/` 源码。
> 取代检查：已在 `notes/proposed`、`notes/implemented`、`notes/rejected` 搜「结项 / closeout / 候选 / 蒸馏」，
> **无讲解同一件事的旧 note**。最接近的是 [会话内任务平台后端方案](2026-12-04-session-task-platform-backend.md)，
> 但那份讲的是**会话内五种确认卡到看板的写入链路**，只在 §7 的 N2 顺带论证「结项不表达为 `closed` 字段」，
> 与本方案的「候选文本怎么生成」不是一件事。**结论：无取代关系，不触发取代/部分取代处理。**
> 相邻的另一半：[结项产物流回成项目记忆](../implemented/2026-12-05-closeout-knowledge-reflow.md)
> —— 本方案到「人确认入库」为止，那份从「入库之后」开始，**两条各留各的，不是取代关系**。
> 基线：`merge/upstream-main-into-dev` 工作区，看板后端 14 模块 / 40 条 `taskboard:*` 通道。
> 上游依据：`.deva/art/article.md:169-179`（3.8 结项沉淀）、`.loop/spec/board-vs-article-gap.md` §4.3/§4.4。

---

## 0. 一句话结论

**要做的事只有一件：把 `BoardCloseout.tsx:74` 那个 `setTimeout(1500)` 换成一次真的模型调用，
调用方仍是主进程，产物仍是四组候选，落库仍是人点「确认入库」。**

其余全是这件事的边界：

- 新增**两条只读通道**：`taskboard:closeout-candidates`（出候选）与 `taskboard:closeout-cancel`（中止，M1 必需）。
  现存 40 条 `taskboard:*` 里没有这两条（实测见 §11）。主进程里新建 `board-closeout-ai.ts`，
  用 `providers/index.ts` 的 `streamChat` 走**不带工具的一次性调用**
  （照 `compaction.ts:536` / `memory-consolidate.ts:199` / `git.ts:998` 的既有写法，不新造 HTTP）。
- **候选是"建议"而不是"写入"**：模型输出经主进程解析、校验、裁剪后才交给界面；
  **模型失败时由渲染层降级到它本来就在用的那个纯函数**（§2.7），
  界面看到的最差情况与今天完全一致——不会空白、不会半截，也**不会多出一份复制实现**。
- **主进程不承担降级**：它只回答"成了 / 没成、为什么"，不产出任何兜底候选。
- **`closeoutCard` 一个字不改**：仍然只有人能结项，仍然只在 `building` 能结，仍然不动 `column`。
- **不需要恢复 `closed?: boolean`**（§4.8 的第 8 题专门回答）。

代价是：结项页从「1.5 秒必出」变成「几秒到几十秒，可能失败」，而失败那条路的观感必须与今天一样好。

---

## 1. 为什么这样做

### 1.1 现在的「AI 生成」是演的

`BoardCloseout.tsx:2` 的文件头自己写着「**只做 UI+mock，不动 main/preload，协议不改**」。
`BoardCloseout.tsx:70-82` 的过渡逻辑是：

```
setInterval 500ms 推进步骤文案 → setTimeout 1500ms → setCandidates(buildCloseoutCandidates(card))
```

`buildCloseoutCandidates`（`board-shared.ts:353`）**全程零 IO、零模型**，它按字段机械映射：

| 四组 | 现在从哪抽 | 代码 |
| --- | --- | --- |
| `stable1`（这次定下来的事实） | 每条未被取代的决策的 `conclusion` **原样搬** | `:361-364` |
| `stable2`（值得沉淀的做法） | 每条提交的 `message` **原样搬** | `:367-369` |
| `improve1`（下次该照做的） | 验收 `result === 'pass'` 的用例 `title` **原样搬** | `:372-374` |
| `improve2`（下次该避免的） | 验收 `fail` 的 `title` + 被取代决策的 `reason` **原样搬** | `:376-384` |

**这不是"蒸馏"，是"搬运"。** 四组的引导文案承诺的是判断（`fork.ts:958`「以后可以当前提用的结论」、
`:960`「以后遇到同类，照这样做的步骤」、`:962`「下次该照做的（有效经验）」），实现给的却是字段副本——
一条 `conclusion` 写的是「用软删不物理删」，搬进「稳定知识」并没有告诉下一个需求该知道什么。

### 1.2 文章要的比"搬运"宽得多

`.deva/art/article.md:171-177` 让结项回看整个需求过程，回答三个问题：

- `:173` **哪些知识是稳定的**：业务规则、系统边界、验收规范、排障经验——**下一个类似需求不需要重新学的东西**
- `:175` **哪些流程可以改进**：Agent 在哪个环节犯了错、走了弯路、**被人工反复纠正**——skill 与提示词的迭代候选
- `:177` **哪些材料只需要归档**：一次性实现细节、临时调试记录、中间状态

`:179` 写死了做法：「**Agent 会先生成**一份 closeout raw log，按分类列出所有过程材料和蒸馏判断。」

对照第 1.1 节那张表：「被人工反复纠正」这个信息**只存在于评论里**，`buildCloseoutCandidates`
**根本不读 `comments`**。所以今天这套抽取从原理上就答不出第二个问题——
不是写得不够好，是输入里没有那份材料。

`.loop/spec/board-vs-article-gap.md` §4.3 的结论与我这里一致：
「结项候选由前端纯函数 `buildCandidates` 机械抽取，**没有『判断哪些值得沉淀』**」。

### 1.3 这条需求是用户点的，不是我推的

用户原话：「做啊，我之前不是说了吗？前端 ui 也做了，就是 **ai 生成结项候选**」。
本文只负责把「假的换成真的」，**不新增任何界面元素**（§7 会单列所有需要用户点头的事项）。

---

## 2. 考虑过哪些替代方案（及否掉原因）

### 2.1 否掉：让 `buildCloseoutCandidates` 继续做"结构"，只在它上面套一层模型润色

即：纯函数先抽出候选，再把候选列表丢给模型改写措辞。

- **否掉原因**：这恰好把最需要模型的那部分丢了。纯函数抽出来的集合**已经把 `comments` 排除在外**，
  润色只能改善「同一批字段的说法」，改不出「哪条评论是被人工反复纠正的」。
  投入一次模型调用却拿不到新信息，是花钱买措辞。
- 保留它的**正确位置**是降级兜底，不是主路径（§4 第 3 题）。

### 2.2 否掉：让 AI 调一个 `board_closeout_propose` 工具，像 D 卡那样走 `tool_use` 提议

看板已有的「AI 提议 → 人确认」走的是工具调用 + 内联确认卡（`board_propose_decision`）。

- **否掉原因**：**触发时机不对**。工具由 AI 在自己某一轮里调用，而结项是**人打开结项页那一刻**发起的
  （`BoardPane.tsx:1050` 的 `isLastColumn(col) ? (id) => setScreen({kind:'closeout', cardId: id})`）。
  用人手点的动作去等 AI 某一轮里主动想到要提议，是把「我点了按钮」变成「我祈祷它想起来」。
- 次因：这条路要把候选塞进 `DisplayBlock` 一套新形状（`chat-protocol.ts` 改四方共享类型），
  而候选是**一次性、依附于某个屏**的数据，进对话协议等于把临时态写进长期历史。

### 2.3 否掉：渲染层直接调模型（拿 `window.deva.git.generateCommitMessage` 的做法照搬）

提交信息生成那套是「渲染层拿 `activeModel` 传给主进程 → 主进程调 `streamChat` → delta 推回渲染层」
（`GitWidget.tsx:690-715`、`git.ts:946-1041`）。形式上最省事，**但结项不能照抄**：

- **否掉原因**：`git.ts:946-949` 那条通道的入参是「仓库路径 + 模型配置」，主进程自己 `assertInside` 并读 diff，
  **只把模型配置交给主进程**。而结项的输入是**卡的全部留痕**——如果由渲染层把卡内容拼好再送主进程，
  等于把「喂什么给模型」这条裁剪规则放在渲染层。那条规则里含**敏感内容过滤**（§4 第 7 题），
  过滤放在渲染层 = 过滤可被绕过（dev-mock、脚本、旧客户端都能不当真）。
  放在主进程，和「密钥永不出主进程」同一条边界。

结论：**渲染层只传 `cardId`**，主进程自己 `getCard`、自己裁剪、自己调模型。这与
`board-ipc.ts:306-308` 的 `taskboard:commit-files`（渲染层传 sha、主进程自己找仓库）同口径。

### 2.4 否掉：候选随卡持久化在 `board.json` 上（如 `closeoutDraft` 字段）

- **否掉原因**：`board.json` 是卡的**事实真源**，不是草稿区。往协议里加一个「AI 上次生成的候选」字段，
  会让「这张卡上有哪些数据是事实、哪些是某次生成的中间产物」变得需要解释；
  而且它带 `closedAt` 互斥、`normalizeCard` 白名单、四方兼容一堆牵扯，换来的只是省一次模型调用。
- 缓存走**进程内**（§4 第 6 题），重启即失效，不落盘。

### 2.5 否掉：主进程里复制一份抽取实现作兜底

最初的想法是「主进程加 `board-closeout-fallback.ts`，跟 `board-shared.ts:353` 同口径，判据断言两份输出相同」。

- **否掉原因**：两份同口径实现在仓库里，**第一份改动时第二份没人记得**，而判据只能事后发现漂移、不能阻止。
  它把"一份正确的实现"变成"两份必须永远猜拳一致"。
- 更关键：**主进程根本不需要这份兜底**。降级结果只有渲染层用，而渲染层**本来就 import 着
  `buildCloseoutCandidates`**（`BoardCloseout.tsx:32-37`）。让主进程去算一遍，是把渲染层已有的东西
  搬到另一个进程再搬回来。

### 2.6 否掉：把纯函数拆到 `shared/board-closeout.ts` 让两边共用

看起来更"正统"（根 `AGENTS.md`「共用的逻辑只写一份」），但**否掉**：

- **否掉原因一：它要动一个"本来不用动"的渲染层文件**。本轮允许碰的渲染层文件只有
  `BoardCloseout.tsx`（改它的 effect）。`board-shared.ts` 是详情、结项、设置三屏共用的，
  改它的导出方式会波及 `BoardCloseoutPanel.tsx` 等已验收的屏，**那不在「把假的换成真的」范围内**。
- **否掉原因二：它不解决真正的问题**。拆完之后 `shared/board-closeout.ts` 的**唯一消费者仍是渲染层**
  （见 §2.5 的第二条），那这次拆分的净产出是"文件位置变了"，不是"多了一方共用"。
- **根 `AGENTS.md` 那条规则是「共用就只写一份」，不是「不共用也要搬进 shared」**——这里恰恰没有第二方。

### 2.7 采用：**降级在渲染层做**，主进程只负责"问模型 + 校验"

一句话：主进程**不认识**"机械抽取"这件事。它只有两种返回：`ok:true`（给四组，某组可能是空数组）
或 `ok:false`（给失败原因，不给任何候选）。
渲染层拿到失败原因后，自己调它本来就有、本来就在用的那个纯函数。

```
渲染层                                  主进程
openCloseoutPage
  └─ boardApi().closeoutCandidates(cardId)
        ──────────────────────────────▶ 取卡 → 校验能不能结
                                          → 拼输入 → streamChat → 解析 → 逐条校验
        ◀────────────────────────────── { ok: true, groups }        ← 直接用
        ◀────────────────────────────── { ok: false, reason }       ← 渲染层自己
                                                                       setCandidates(
                                                                         buildCloseoutCandidates(card))
                                                                     + 顶部一行说明
```

**这一版的好处，逐条对上前面几版否掉的理由**：

| 前面那些方案的毛病 | 这一版 |
| --- | --- |
| 两份实现会漂（2.5） | **只有一份**，就是 `board-shared.ts` 里那一个，谁也没复制 |
| 要动 `renderer/`（2.6） | 只改 `BoardCloseout.tsx` 的 effect（本来就要改），**不加、不搬任何渲染层文件** |
| 主进程承担降级逻辑 | 主进程**没有任何降级逻辑**：失败就如实报失败，不假装产出了候选 |
| 失败时用户对着空白 | 不空白：渲染层用纯函数立刻补齐，观感与今天一致 |

**这条也顺带解决了另一件事**：「模型没给出某组」（P3）的补齐也落在渲染层——
`buildCloseoutCandidates(card)[field]` 取那一组即可，主进程不用管。

**唯一的代价**，必须写明：**主进程的新模块没有"降级自测"能力**。
`board-closeout-ai.ts` 的失败路径只能在真机上验（§9 验证 2）。**这个代价我接受**：
真要给主进程加 probe 可测的失败路径，就得让它在失败时造一份假候选——那既没用（渲染层不会用），
也会让"主进程不产候选"这条边界变得含糊。

### 2.8 否掉：流式吐候选（边生成边出现条目）

- **否掉原因**：候选是**分组结构**，模型在 JSON 里写到一半时，解析出的前几条属于哪一组并不确定；
  边流边渲染会让「某条从 A 组跳到 B 组」这种闪烁出现。用户要的是「勾选确认」，不是「看它写字」。
- 但**等待体验要救**：靠过渡屏（已有）+ 可取消（§4 第 5 题）。

---

## 3. 数据流设计

### 3.1 全链路总图

```
[人] 点卡面「结项」（BoardPane.tsx:1050 的 isLastColumn 分支）
   ↓ setScreen({kind:'closeout', cardId})
[渲染层] BoardCloseout 挂载 → useEffect 发起分析
   ↓ window.deva.board.closeoutCandidates(cardId, { lang, reqId })     ← 只传 cardId 与语言，不传卡内容
[preload] ipcRenderer.invoke('taskboard:closeout-candidates', …)
   ↓
[主进程] board-ipc.ts 注册 → board-closeout-ai.ts 的 suggestCloseoutCandidates(cardId, opts)
   ├─ getCard(cardId)            取卡（自己取，不信渲染层传的内容）
   ├─ 校验：卡不存在/已结项/在回收站/不在 building → 直接返回失败（reason 明确，**不给候选**）
   ├─ resolveModel()             会话模型 → 全局默认 → 都没有 → 失败('no-model')
   ├─ buildCloseoutInput(card)   裁剪留痕成一份有预算的文本（§3.2）
   ├─ streamChat(一次性、不带 tools、signal 可取消、超时)
   ├─ parseCloseoutJson(text)    JSON 解析 + 逐条校验 + 分组归位（§3.3）
   └─ return { ok: true, groups, meta } | { ok: false, reason }   ← **主进程不产出任何兜底**
   ↓
[渲染层] ok → 用 groups 渲染候选；!ok → **自己调 buildCloseoutCandidates(card)** + 顶部一行说明
         （现有 JSX 一行不动）
   ↓ 人勾选/改文案/加/删
[人] 点「确认入库」
   ↓ boardApi().closeout(cardId, values)   ← 与今天完全同一条路
[主进程] closeoutCard（board-card.ts:688）  ← 一个字不改
```

**关键：AI 只在这条链的第一步出现，且只产出"建议文本"。**
管线后半段（人确认 → `closeoutCard`）与今天逐字节相同。

### 3.2 输入：喂什么、不喂什么

#### 3.2.1 逐字段取舍

| 卡上材料 | 给不给 | 为什么 |
| --- | --- | --- |
| `title` | **给** | 一句话就能定"这是什么事"，比任何摘要都省 token |
| `description` | **给**（截断） | 需求正文，含业务规则。截断到 3000 字符（§3.2.2） |
| `decisions[].conclusion / rejected / reason / scope / status` | **给**（全给） | 「被否掉的方案 + 否决理由」正是文章 `:175`「走了弯路」的一等材料，**不能只给结论**。`rejected` 与 `supersedes` 都可选（`board-protocol.ts:535`、`:554`），缺失是常态 |
| `commits[].message` | **给** | 怎么落地的 |
| `commits[].sha` | **只给前 7 位** | 出处标签要显示（`fork.ts:977`「来自提交 {name}」），全 sha 是浪费 |
| `commits[].additions / deletions` | **不给** | `+209 -1` 对「哪些知识稳定」零信息 |
| `commits[].package` | **不给** | 同上，分组用 |
| `commits[].comments`（提交下的评论） | **给**（截断） | 提交下的讨论常含"这里为什么这么改"，是排障经验。**注意它是另一套类型** `BoardCommitComment`（`board-protocol.ts:202-232`）：作者字段叫 **`author`**（不是 `authorName`，`:205`），且**也有 `parentId`**（两级 CR 评审回复，`:218`）。所以提交评论里的回复同样要标 `reply: true`——见下方"作者字段名两套" |
| `verifications[].title / result / command / evidence` | **给**（`evidence` 截断） | 「验了什么、结论如何」是 `improve1/improve2` 的原料。`command` / `evidence` 都可选（`board-protocol.ts:816`、`:818`），**要给它们补缺省分支** |
| `verifications[].history` | **不给** | 历史运行只是"这条用例重跑过几次"，最新一次已由 `result` 表达；给了只会让模型把同一条写成多条 |
| `milestones[]` | **不给** | **既有硬规则**：`board-shared.ts:333-338` 明写"里程碑一概不进候选"，理由是它是流程事件时间线，且 AI 开始回刷后会"自己给自己喂素材"。`probe-board-split.cjs` 的 `closeoutCandidates` 用例正在断这条。**本次不推翻它**（§3.2.3 说明这条怎么防） |
| `comments[].body`（一级） | **给**（主力材料） | 「被人工反复纠正」只在这里 |
| `comments[]` 里 `kind === 'event'` 的 | **不给** | 系统代笔（`systemNote: 'rollback'` 等），不是人说的话，喂进去会让模型把"事件"当"经验"。字段在 `board-protocol.ts:485-501` |
| `comments[].resolved` | **给**（作为标记，不给语义承诺） | `resolved: false` 往往是"还没解决"的线索。**注意它可选**（`board-protocol.ts:453`），缺省按 `false` 读——`shared/AGENTS.md` 点过这个坑：可选字段消费方会当必有 |
| `comments[].authorName` | **给** | 至少能让模型分清"谁说的"，尤其多人协作时 |
| `comments[].parentId` | **给**（**只给层级，不给 id**） | 模型要知道"哪条是回复"，但**用不着原始 uuid**。输入构造把它渲染成层级标记（`[一级]` / `[回复 @某人]`，见 §3.2.4），模型输出时用 `src.reply` 表达"这条来自回复"。**把 uuid 给模型只会诱导它往 `ref` 里抄 uuid**，那正好是 §3.3.4 要丢掉的东西 |
| `rootCause` / `priority` / `tags` / `owner` / `claims` / `projectId` | **不给** | 与"学什么"无关 |

#### 3.2.2 预算与裁剪（照 `compaction.ts` 的既有手法）

`compaction.ts` 给了一次性调用的现成裁剪模具，直接照搬它的三条做法：

1. **总预算**：`transcriptBudget(window) = max(MIN_TRANSCRIPT_CHARS, window × TRANSCRIPT_WINDOW_RATIO × CHARS_PER_TOKEN)`
   （`compaction.ts:374-376`，三个常量在 `:183` `3.5` / `:370` `48_000` / `:371` `0.25`）。
   结项比压缩简单（没有工具调用块），预算取同一档即可。**这里说的是"照抄这套算式与常量"**，
   不是"共用那个函数"——`compaction.ts` 本轮不改（§6），常量在结项模块里**自己声明一份**，
   并在注释里指向 `compaction.ts:370-371` 说明同源。
2. **单条裁剪**：`clip(s, max)`（`compaction.ts:389` 定义，`buildTranscript` 内部）——超长加 `…`。
   逐字段上限：`description` 3000 字符、单条评论 2000 字符、`evidence` 1000 字符、`command` 300 字符。
3. **超总预算时丢最旧**：不是"从后往前留"（那是压缩的语义——越近越重要），而是**列表按时间倒序后取到预算为止**。
   理由：结项看的是"这件事做完了学到什么"，和"最近发生了什么"无关；但**丢掉的必须让模型知道**
   （外面加一句「更早的评论已省略 N 条」），否则它会以为这就是全部话题。

**评论条数无上限这件事要在文档里点名**：`board-protocol.ts` 里 `comments` 是无限数组
（只有 `MAX_MILESTONES = 200`、`board-verify.ts:74` 的 `MAX_HISTORY = 20` 有上限），
一张长卡攒几百条评论是完全可能的。所以**预算是必需的，不是优化**。

#### 3.2.3 里程碑零参与——这条为什么必须单独交代

`milestones` 不进输入（上表），也**不进输出**。看似一句话就完了，但这里有三层容易做错：

1. **`closeoutCard` 在结项那一刻会自己回刷一条 `stage: 'close'` 里程碑**（`board-card.ts:752-776`）。
   这条是**结项时**才写的，而结项页在**那之前**打开，所以候选生成时它还不存在
   ——**不存在"AI 读到自己的结项事件"这个问题**。这条要写明，否则将来有人看到
   "卡上确实有 close 里程碑"就会以为输入里漏了它。
2. **真正需要防的是 AI 回刷的其余五类**（`clarify/plan/build/cr/verify`，`board-protocol.ts:870` 的 `stage` 六值）。
   它们今天已在 AI 手里（`board_milestone` 工具，`tool-catalog.ts:135`），一旦进输入就会出现
   「AI 写的『澄清完成』→ 被当成『流程事实』→ 用户确认入库」的闭环。**本文的立场与
   `board-shared.ts:333` 一致：不进输入。**
3. **所以这条不能只靠"我写代码时记得"**。§9 验证 5 给了一条断言：
   给输入构造函数喂一张塞满里程碑的卡，断言输出字符串里不含任何一条里程碑的 `title`。
   **断言写在"输入构造函数的输出"上，不写在"输入构造函数的源码里有没有 `milestone` 这个词"上**
   ——后者会被注释、被变量名骗过（`.deva/qa/AGENTS.md` 的剥注释要求同一条理由）。

#### 3.2.3b 作者字段名有两套，落地时最容易取错

| 来源 | 类型 | 作者字段 | 出处词条 |
| --- | --- | --- | --- |
| 卡上的评论（`card.comments[]`） | `BoardComment`（`board-protocol.ts:421-506`） | **`authorName`**（必有，`:425`） | `closeoutSrcComment` / `…Reply` |
| 提交上的评论（`commits[].comments[]`） | `BoardCommitComment`（`:202-232`） | **`author`**（必有，`:205`） | 同上 |

**取错字段名的后果不是报错，是 `srcVar` 变成 `undefined`** → 渲染层 `c.srcVar ? fill(...) : t(...)`
（`BoardCloseout.tsx:291-295`）走 `else` 分支 → 标签静默丢掉 `{name}`，显示成「来自评论」。
**TypeScript 拦不住**——两边都是 `string`，只会读到 `undefined` 而不报类型错。

所以 `buildCloseoutInput` 里这两处要**各自按自己的字段名取**，§9 验证 8c 的"不出现 `{name}` 字面量"
实际防不了这个（那验的是漏填变量，这里是有变量但值是 `undefined`）。
**真正的判据是验证 5 那类行为断言**：喂一条作者的提交评论，断言输出里含该作者名。

#### 3.2.4 评论在输入里长什么样（一级 / 二级必须能分开读）

模型要能回答"哪条是回复"，所以输入里**每条评论都带层级标记**。三条约束：

1. **一级评论**：`[一级] {authorName}：{body}`；**二级回复**：`[回复 @{父评论作者}] {authorName}：{body}`。
   `parentId` **不出现**——它是个 uuid（`board-comment.ts:152` 的 `randomUUID()`），
   给模型既无信息量，又会诱使它把 uuid 抄进 `src.ref`。
2. **父评论被预算裁掉时**，回复仍然要标 `[回复]`（不带 `@某人`）——**不能因此降级成 `[一级]`**，
   否则模型会以为它是对整张卡说的，输出 `reply: false`，界面就用错词条。
   这条与 `addComment` 的"父找不到时挂到 target 自身、不降级为一级"（`board-comment.ts:124-140`）同一个取向。
3. **`kind === 'event'` 的评论整条不出现**（§3.2 已列），所以输入里不会出现"系统代笔"。

**为什么这不是"教模型怎么输出"**：输入里出现 `[回复 @用户]` 只是**陈述数据形状**；
模型该输出的 `src.reply` 由 §3.3.2 的 system prompt 规定。两者要分开写，否则模型会
把输入里的方括号直接抄进 `text`——那会让候选文案里出现「[一级] …」这种标记。

### 3.3 输出：怎么约束成四组

#### 3.3.1 形式：JSON，不用分隔符

三条现成范例里，凡是需要结构化结果的都用 JSON（`memory-consolidate.ts:167-169` 的
`{"entries":[{...}]}`），自由文本只在"只要一段话"时用（`compaction.ts` 的摘要、`git.ts` 的提交信息）。
结项要四组 × 多条 × 每带出处 → **JSON**。

协议形状：

```json
{
  "stable1": [{ "text": "…", "src": { "kind": "decision", "ref": "board-archive.ts" } }],
  "stable2": [{ "text": "…", "src": { "kind": "commit", "ref": "a1b2c3d" } }],
  "improve1": [{ "text": "…", "src": { "kind": "verify" } }],
  "improve2": [
    { "text": "…", "src": { "kind": "comment", "ref": "用户" } },
    { "text": "…", "src": { "kind": "comment", "ref": "用户", "reply": true } }
  ]
}
```

`ref` 对评论是**作者名**（不是 id，理由见 §10 M0.2）；`reply: true` 表示这条候选来自
**二级回复**而不是一级评论——它决定界面用 `closeoutSrcComment` 还是 `closeoutSrcCommentReply`
（§3.3.6 的映射表）。

**`reply` 有两个不同的约束，别混**：

| 层面 | 约束 | 为什么 |
| --- | --- | --- |
| **模型输出**（这段 JSON） | `reply` **可选**，缺省按 `false` | 让模型在 90% 的情况下少写一个字段；它本来就容易漏字段 |
| **主进程 → 渲染层的协议**（`shared/board-protocol.ts`） | `reply` **必有 `boolean`** | `shared/AGENTS.md`：可选字段会让消费方假设它必有；主进程解析时把缺省补齐成 `false` 再传出 |

**注意别被"四个词条"骗了**：现有出处词条是四个（`fork.ts:976-979`：
`closeoutSrcDecision` / `closeoutSrcCommit` / `closeoutSrcVerify` / `closeoutSrcManual`），
但**模型能用的只有前三个**——`closeoutSrcManual`（「手动添加」）是给**用户自己加的那条**用的
（`BoardCloseout.tsx:150` 的 `addManual` 里写死），模型永远不该产出它，否则会出现"模型生成的条目
自称手动添加"。**校验要把 `manual` 从允许集合里排除**（§3.3.4）。

**评论的来源标签已定：新增两条词条（用户已拍板）。**

| `src.kind` | 用哪个词条 | `src.ref` 填什么 |
| --- | --- | --- |
| `decision` | `closeoutSrcDecision` | 决策的 `scope` |
| `commit` | `closeoutSrcCommit` | sha 前 7 位 |
| `verify` | `closeoutSrcVerify` | 无 |
| `comment`（一级评论） | **`closeoutSrcComment`** | **评论作者的 `authorName`** |
| `comment` + `reply: true`（二级回复） | **`closeoutSrcCommentReply`** | **回复作者的 `authorName`** |
| ~~`manual`~~ | `closeoutSrcManual` | **模型禁用**，只有用户手动加的那条用它 |

键名、中英文案、`srcVar` 的完整取值与理由见 **§10 M0.1 / M0.2**。

**当初为什么这件事必须问**：现有词条只有四种，而方案要从**评论**取材料，三条路里
A（冒充 `decision`）会让界面撒谎、C（留空 `srcKey`）会因界面无条件渲染标签而渲染出空白 span，
只有 B（加两条词条）是对的。用户已确认 B。

#### 3.3.2 输出侧的硬约束（写进 system prompt）

1. **四组都必须有内容**，每组 1–5 条；一条一句，不换行（入库按 `\n` 拼，单条含换行会被 `closeoutItems`
   拆成两条——见 `board-shared.ts:499`）。
2. **每条必须给 `src`**，`ref` 必须是输入里出现过的字符串（决策的 `scope` / 提交的 sha 前 7 位 /
   **评论作者的 `authorName`**）。**编造的 `ref` 会被丢掉**（§3.3.4）。
3. **来源是二级回复时，`src` 里加 `"reply": true`**；来自一级评论时**不写 `reply`**（或写 `false`）。
   「回复」指输入里标了 `[回复 …]` 的那些（§3.2.4）；**不要把它当一级评论输出**，否则界面会用错出处词条。
4. **`text` 里不要带输入里的层级标记**（不要出现 `[一级]` / `[回复 @…]`）——那是我方给数据加的记号，
   不是该写入库的话。
5. **不写"这次做了什么"，只写"下次该知道什么"**。
   反例：「完成了看板拆分」；正例：「看板按职责拆成 14 个模块，新功能放独立模块不往大文件里加」。
6. **不重复**：同一句话不要同时出现在 `stable1` 与 `improve1`。
7. **绝不要用 `"kind": "manual"`**，那是我方专用的标记，出现即判该条不合格（§3.3.4）。
8. **只输出 JSON**，不要 ```json 围栏、不要解释。

#### 3.3.3 解析：容错优先级从宽到严

照 `memory-consolidate.ts:224-234` 的 `parseJsonEntries` 手法：

```
text.indexOf('{') … text.lastIndexOf('}') → JSON.parse
```

**先取首尾大括号再 parse**，这样模型即使在 JSON 前后带了「好的，以下是结果：」也能取到。
不做更复杂的修复（不补引号、不修逗号）——**修一个坏 JSON 的成功率低，且修错了会静默产出错内容**。

#### 3.3.4 校验：不合格就丢，不"尽力保留"

逐条过一遍，任何一条不合格只影响它自己：

| 检查 | 不合格怎么办 |
| --- | --- |
| 四组键齐、值是数组 | 整个结果判失败 → `ok:false`（渲染层降级，§4 第 3 题） |
| `text` 非空、trim 后长度 ≤ 200 字符 | 丢这一条。**200 不是拍的**：现有卡片输入框一行约放得下 40 个汉字，结项面板的候选行按 4 行算 ≈ 160 字；超过 200 的多半是一段话而不是"一条该知道的事"。真实的极端长句（如一条完整验收命令解释）会因此被丢——**这是有意的取舍**，用户可手动补 |
| `text` 内无 `\n` | 把换行换成空格（**不丢**：内容有用，只是形式不合） |
| `src.kind` ∈ 允许集合 | 丢这一条（出处错了等于失去追溯价值）。允许集合 = `decision` / `commit` / `verify` / `comment`。**显式排除 `manual`**：那是用户手动加的标记，模型产出它等于自己给自己盖章（`BoardCloseout.tsx:150` 已写死它只给 `addManual` 用） |
| `src.kind === 'comment'` 时 `src.ref` 非空 | 丢这一条。评论的出处就是作者名，空 `ref` 会让标签渲染成「来自评论」而说不出是谁（`fill` 遇到缺变量会留 `{name}` 字面量，见 `shell-common.tsx:59-61`） |
| `src.kind === 'comment'` 时 `src.ref` ∈ 输入里出现过的作者名 | 丢这一条（编造的作者名同样是假出处）。**校验集合 = 卡评论的 `authorName` ∪ 提交评论的 `author`**，两套字段名合并成一个集合再比对——见 §3.2.3b |
| `src.kind === 'decision'` 时 `src.ref` ∈ 输入里出现过的 `scope` | 丢这一条。`scope` 类型上必有 `string`（`board-protocol.ts:548`），但**值可能是空串**（打卡留痕的人不填），空串同样算"没出处" |
| `src.kind === 'commit'` 时 `src.ref` 是 7 位十六进制 | 丢这一条。模型可能回全 40 位或抄成 message 片段 |
| `src.reply` 只允许出现在 `kind === 'comment'` 上 | 打掉这个字段（当 `false`）。`reply` 在 decision/commit/verify 上没有语义，留着会让映射表多一个分支 |
| 组内重复（trim 后完全相同） | 保留第一条 |
| 某组一条都没剩 | 主进程在 `groups[field]` 里给**空数组**，**不自己补任何东西**（补不补由渲染层定，见下）。**不能因为某组空就把整次结果判失败**——三组有货、一组空，仍是可用的结果 |

**"某组一条不剩"这个边界必须说清**，两种做法看起来都对：

- **做法甲（推荐）**：渲染层看到该组是空数组 → `buildCloseoutCandidates(card)[field]` 取那一组补上，
  并在该组下方单独标一句"这一组是按留痕机械抽取的"。用户看到四组都有内容，只多一句说明。
- **做法乙**：不补，让那一组空着。用户进到确认页会看到第四组空着，得自己手动加
  （`closeoutAddManual` 已有）——**这是可用的**，但用户容易误以为"这张卡这条真的没什么可沉淀"，
  于是不复核地凑一条。

两种做法**都拦得住**（`missingCloseoutFields`，`board-shared.ts:389`，提交时拦空组并提示），
差别只在观感与"用户会不会被误导"。选甲要多一句**新增界面文案**（`.cf-setrow__note`），列进 §7（P3）。

**注意与全量降级的区别**：全量降级是"主进程 `ok:false`，四组全是机械抽取"；
这里的甲是"主进程 `ok:true`，只有某一组是机械抽取"。**两者在界面上的提示位置不同**
（顶部 vs 组内），不能共用一句话（§4.5 已列）。

#### 3.3.5 为什么不用 JSON Schema / tool-use 强制结构

`streamChat` 支持 `tools`，可以用一个假工具强制模型按 schema 输出（OpenAI 的 `tool_choice` 是这条路）。
**否掉，理由是既有约定**：`main/providers/AGENTS.md` 明写「不带工具的一次性调用（压缩摘要、提交信息）
原样透传」，而 `dsml.ts` 的 DSML 恢复逻辑**只在带工具时生效**——带工具会进入那条补丁分支，
把"一次简单结构化输出"变成"可能被 DSML 恢复改写"的路径。
另外三家适配器对 `tool_choice` 的支持不一，三家都要验一遍，收益不抵成本。

#### 3.3.6 主进程返回什么形状、渲染层怎么把它变成界面要的 `Candidate`

**这条不说清，落地第一次编译就会打架**：主进程不该返回 `srcKey`（i18n 键在渲染层），
渲染层要的却是 `{id, text, checked, srcKey, srcVar?}`（`board-shared.ts:340-349`）。

**分工**：

| 谁 | 产出什么 |
| --- | --- |
| 主进程 | `{ text, src: { kind: 'decision' \| 'commit' \| 'verify' \| 'comment', ref?: string } }[]`。**不含 `id`、不含 `checked`、不含任何 i18n 键** |
| 渲染层 | `id = \`${field}_${seq++}\``、`checked = true`（默认勾选，与今天一致）、`srcKey` 由 `kind` 映射、`srcVar = src.ref` |

**映射表放在 `BoardCloseout.tsx` 内部**（`kind` + `reply` → i18n 键，约 8 行），
理由：i18n 键只有渲染层有；而且**不放进 `board-shared.ts`**——那个文件本轮一个字都不动（§6）。

**关键：界面 JSX 真的一个字都不用改。** 出处标签那两行（`BoardCloseout.tsx:291-295`）读的是
`c.srcKey` 与 `c.srcVar`——**它不认识 `kind`、也不认识 `reply`**：

```tsx
<span className="bd__co-src">
  {c.srcVar ? fill(t(c.srcKey), { name: c.srcVar }) : t(c.srcKey)}
</span>
```

所以 `reply → 用哪条词条` 这件事**必须在"主进程结果 → `CloseoutCandidate`"那一步就落定**
（映射表在 `BoardCloseout.tsx` 内部、但作用于 setState 的数据，不作用于 JSX）。
`CloseoutCandidate` 类型（`board-shared.ts:340-349`）**不需要加 `reply` / `kind` 字段**——
`srcKey` 已经把语义编码进去了。**别顺手往那个类型里加字段**，那会让"改 `board-shared.ts`"
变成真的、破坏 §6 那行「代码一行不改」。

映射的完整口径（与 §3.3.1 那张表、§10 M0.1 必须一致）：

```
decision            → cf.board.closeoutSrcDecision      srcVar = ref
commit              → cf.board.closeoutSrcCommit        srcVar = ref
verify              → cf.board.closeoutSrcVerify        srcVar = 无
comment, !reply     → cf.board.closeoutSrcComment       srcVar = ref（作者名）
comment, reply      → cf.board.closeoutSrcCommentReply  srcVar = ref（回复者名）
```

**`reply` 缺省必须按 `false` 处理**（`shared/AGENTS.md`：可选字段的消费方会当必有）。
主进程返回时**总是显式给 `reply`**（`boolean`，不是 `reply?`），这是该文件那条「宁可必有 + 显式默认」
的执行——见 §6 的类型约束。

**默认 `checked = true` 不能在主进程定**：`buildCloseoutCandidates` 里 `checked: true` 是
「机械抽取都是原件、默认全要」的语义。模型蒸馏过的候选可能是**改写过的**，默认勾选意味着
用户不逐条读就会把模型的措辞入库。**但改默认值 = 改界面行为**，不在本轮边界内，
所以**照旧默认全勾**（与今天观感一致），这条只记在这里，作为将来可评估的点。

---

## 4. 八个设计问题的答案

### 4.1 第 1 题：输入是什么

见 §3.2 全表。摘要版：

**给**：`title` / `description`（截断）/ 全部决策（含 `rejected` 与 `reason`）/ 全部提交 `message` /
验收的 `title`·`result`·`command`·`evidence`（截断）/ 一级评论正文（截断）/ 提交下的评论（截断）。
**不给**：`milestones` / `verifications.history` / `additions`·`deletions` / `package` /
`kind === 'event'` 的评论 / `claims` / `owner` / `priority` / `tags` / `projectId`。
**预算**：`max(48_000, window × 0.25 × 4)` 字符，单条按字段上限截断，超总预算丢最旧并**明说丢了多少条**。
**为什么这个取舍**：结项要回答"下次该知道什么"，所以**只喂判断性材料**（结论、理由、被否方案、纠正记录），
不喂过程性材料（时间线、行数、跑过几次）。

### 4.2 第 2 题：输出怎么约束

**JSON，四组，每条 `{text, src}`**；结构见 §3.3.1。取首个 `{` 到末个 `}` 再 `JSON.parse`（照
`memory-consolidate.ts:224`）；逐条校验（§3.3.4），不合格丢那一条。
**解析失败 ≠ 静默吞掉**：整体判失败后返回 `{ok:false, reason:'parse-failed'}`，
渲染层据此**降级**并显示一句提示（§4.3、§4 第 5 题），用户看到的是
**完整可用的机械候选 + 一句"模型这次没给出结果"**，既不是空白、也不是半截。

### 4.3 第 3 题：失败与降级

**降级是方案的核心，不是补丁。** 但 `ok: false` **不能一律降级**——这是本节最容易做错的一条。

`reason` 必须分成**两类**，渲染层对它们的行为完全不同：

| reason 类别 | 具体 reason | 渲染层该做什么 |
| --- | --- | --- |
| **可降级**（模型的问题） | `no-model` / `auth` / `timeout` / `stream-error` / `parse-failed` / `bad-shape` | **降级**：`setCandidates(buildCloseoutCandidates(card))` + 顶部一行说明，允许用户继续 |
| **不可降级**（卡的问题） | `not-found` / `closed` / `discarded` / `not-building` | **不降级、不给候选**：走 `BoardPane` 现有的 `applyWrite` 口径退回 + toast。**给了候选反而误导**——用户会填完四组、点确认、然后被 `closeoutCard` 拒掉 |

**这四类 reason 必须与 `closeoutCard` 的拒绝口径一一对应**（`board-card.ts:691-738`，逐条核过）：
`not-found`（`:691`）、`closed`（`:692-698`，`isClosed`）、`not-building`（`:722-729`，`c.column !== 'building'`）、
`discarded`（`:730-737`，`isDiscarded`）。
**顺序也要照抄**：先 `closed` 再 `not-building` 再 `discarded`——`closeoutCard` 的注释写明了为什么
（一张已结项的卡该说"已经结项过"，不该说"只能在实现中结项"）。
**新通道按同一顺序判、说同一句话**，这样"点开结项页被拒"与"确认入库被拒"不会给出两种解释。

**为什么必须分这两类**：如果只按"失败了就兜底"处理，用户在一张**已经不能结项**的卡上
填完四组偏确认被拒，那是白干一遍。**"降级"只用来救"模型不给力"，不救"事情本身做不了"。**

三档完整表：

| 档 | 触发 | 给用户什么 | 卡片还能不能确认入库 |
| --- | --- | --- | --- |
| **正常** | 模型给了合格 JSON | 模型候选（可编辑可删） | 能 |
| **降级** | 上表第一类 | **现在这套纯函数候选**（逐字节等同今天的观感）+ 一行提示 | **能** |
| **硬失败** | 上表第二类 | 退回看板 + toast | 不能（因为确实不能） |

**降级这件事由谁做**：**渲染层**（§2.7）。主进程只如实返回 `ok:false + reason`，
**它不产任何候选**。这样主进程里没有第二份抽取实现，降级路径用的就是今天那套已被测过的代码。

**为什么"无模型"也降级而不是报错**：`board-comments-queue.ts:318-325` 的做法是"没有默认模型时
保留队列、warn 日志、不起轮"，因为那条路**丢一次触发就永久丢**。结项不是——人就在屏幕前，
他要的是"能填出东西来"。**同一件事两种处理**的分界是「有没有人看着」：有人看着的路径，降级到可用；
没人看着的路径，宁可停下不丢。

**超时**：`SUMMARY_TIMEOUT_MS = 300_000`（`compaction.ts:441`）对一个"人在屏幕前盯着"的操作太长了。
结项取 **90 秒**——与 `memory-consolidate.ts:44` 的 `TIMEOUT_MS = 90_000` 同值（那是同样"人等着结果"的场景）。
超时后用降级，同时保留"重试"能力（§4 第 5 题的取消/重试一体）。

**重试**：`compaction.ts` 有 `SUMMARY_MAX_RETRY = 3` 的指数退避。结项**不自动重试**——
用户就在屏前，超时了直接把降级结果给他，并在提示里给「重新分析」。理由：结项页停留时间短，
自动重试会让'等 90 秒 → 再等 90 秒'变成折磨；而压缩是后台流程，没人等着。

**重试的时候不要覆盖用户已改的内容**：如果用户在降级候选上已经改了几条，点「重新分析」
必须**先确认再覆盖**，不能静默丢弃。这条是 §7（P4）——它涉及一句新的确认文案。

### 4.4 第 4 题：谁的身份

**不变，而且这条不能松。**

- 「AI 生成候选」走的是**只读通道** `taskboard:closeout-candidates`，**不改任何数据**。
  它和 `taskboard:commit-files`（`board-ipc.ts:307`）、`taskboard:resolve-commit`（`:303`）同类：
  渲染层发起、主进程做只读计算、结果不落盘。
- 「确认入库」仍是 `boardApi().closeout()` → `taskboard:closeout`（`board-ipc.ts:273`）→
  `closeoutCard`（`board-card.ts:688`），身份恒为 `BOARD_HUMAN_CALLER`（`board-ipc.ts:79`）。
- **AI 侧零结项入口这条不变**：`tool-catalog.ts` 的 15 个 `board_*` 工具里没有结项工具，
  `tools.ts` 不 import `closeoutCard`。本次**不加任何 AI 工具**。

**为什么这条必须明说**：新通道是"渲染层 → 主进程调模型"。通道本身是只读的，
但**能调模型就意味着有输出**——如果哪天有人把它的输出接到写路径上（"AI 生成完直接入库"），
`closeoutCard` 的 `requireHuman` 那套（`board-ipc.ts:77-82` 的注释）就形同虚设。
所以新通道的注释里要写死："**本函数不写任何数据；它的输出只能进入渲染层的候选编辑态。**"

### 4.5 第 5 题：交互

**界面形态一个字不改**（`BoardCloseout.tsx` 的 JSX 保持现状），改的只有"过渡态怎么结束"。

| 现状 | 改后 | 依据 |
| --- | --- | --- |
| 1.5s 定时器 | 模型请求，最长 90s | 需求本身 |
| 步骤文案每 500ms 走一格，1.5s 走满 3 格 | **走满后停在第三格**（"拟候选"），不再假装有进展 | 走满后循环会让用户以为在反复做什么 |
| 「跳过分析」= 立刻用纯函数出候选 | **语义不变**：立刻中止请求、用纯函数出候选 | 现有词条 `closeoutSkipAnalysis` 的含义正好是它 |
| 无失败提示 | 降级时在候选区顶部一行 `.cf-setrow__note--warn`：「模型这次没给出结果，下面是按留痕抽取的」 | 复用 `redesign/AGENTS.md` 指定的行内风险提示类，**不是新控件** |
| 无重试 | 降级提示右侧给「重新分析」文字按钮（`.btn btn--sm btn--ghost`） | 复用既有按钮体系 |

**"跳过分析"顺便变成"取消"**：这两件事在改真模型后是同一个动作（中止 + 兜底），
不需要新增一个"取消"按钮。用户按 ESC / 返回（`onBack`）也要中止请求——
**卸载时必须 `abort`**，否则用户已经离开结项页、主进程还在烧 token。

**为什么不流式**：见 §2.8。**但不流式就必须让等待有解释**，所以过渡屏的三格文案要保留，
且第 1 屏的「读评论」在真模型下才是名副其实的（今天它连评论都不读）。

**两种提示要分清，别混成一个**：

- **全量降级**（模型根本没给出合格结果）→ 候选区**顶部**一行说明。这时四组内容全部来自机械抽取。
- **某组为空**（模型给了，但那一组没条目）→ 该组**下方**一行说明（§3.3.4 的做法甲、§7 P3）。
  这时其余三组是真模型结果，混用顶部的文案会让人以为整屏都是兜底。

#### 4.5.1 `BoardCloseout.tsx:82` 的 `[analyzing, card, t]` 依赖是个陷阱

现在的 `useEffect` 依赖数组里带 `t`。`i18n.tsx:74-77` 的 `value` 是 `useMemo` 到 `[locale]` 的，
**`t` 在同一个 locale 下是同一函数**，所以不会每次 render 重置定时器——**这条现状是对的**。
但改成真模型后，这个 effect 会**发请求**，同样依赖 `t` 就会在切语言时**重发一次请求**。
所以新实现的 effect 依赖必须是 `[card.id]`（或 `[card.id, retryNonce]`），**不要把 `t` 放进去**。

### 4.6 第 6 题：缓存在哪

**进程内缓存，键是 `cardId` + 卡的"留痕指纹"。**

```
指纹 = `${updatedAt}|${comments.length}|${decisions.length}|${commits.length}|${verifications.length}`
```

- 同一张卡、留痕没变、**同一次应用运行内**再次打开结项页 → 直接给上次结果，不再调模型。
- 留痕变了（有人写了新评论/新决策）→ 指纹变 → 重新调。
- **重启即失效**，不落盘（§2.4）。
- **会误命中的情况**：卡上有其他写（改标题、挂标签、改 `priority`）也会刷 `updatedAt`，
  指纹随之变 → 白重算一次。**这是有意的**：宁可多算一次，也不要拿旧候选配上新留痕
  ——反向的漏（留痕变了却不重算）才是真问题，而每个写入口都刷 `updatedAt`，
  所以"留痕变了而指纹没变"不存在。
- **上限**：只留最近 8 张卡（`Map` + 超限删最旧）。思路同 `BOARD_CLAIMS_MAX = 5`
  （`board-protocol.ts:317`）：真不会有人同时开 20 张卡的结项页；留一堆是内存泄漏不是缓存。

**为什么不落盘**：候选是"这次生成的建议"，落盘会让它变成"卡的数据"。而一旦落盘，
"AI 什么时候生成的"就成了必须回答的问题（要不要过期、过期怎么办），
**这些都只是为了省一次几毛钱的调用**。

**为什么可以缓存**：结项页的正常流程是"打开 → 看 → 改 → 确认"，
用户在两个候选之间来回看时不该反复付钱。**但"重新分析"按钮必须绕过缓存**（否则用户点了没反应）。

### 4.7 第 7 题：token / 费用与隐私

**费用**：一张典型卡（10 条决策 + 5 条提交 + 5 条验收 + 20 条评论）的输入约 8k–15k 字符 ≈ 3k–5k token，
输出约 1k token。**一次结项调用的量级与一次压缩摘要相当**，不是长对话量级。
加上 §4.6 的缓存，一张卡在一次运行内最多生成一两次。

**隐私：默认照传，不新增过滤层（这条列进 §7 P5，用户若坚持要脱敏再单独立项）。**

- **事实**：卡的评论、提交信息、`description` 都可能含内部业务名、客户名、路径。
  这些内容今天**已经在走模型**了——`board-comments-queue.ts:356` 会把评论正文塞进会话消息起一轮
  （`buildCommentDigest`），`board-claim.ts:172-176` 会把卡标题塞进通知。
  也就是说，**"卡内容会发给模型"这件事今天已经在发生**，不是本方案新开的隐私面。
- **所以本方案不新增过滤**，只做两件成本为零的事：
  1. **不喂**已经列在不给清单里的东西（`claims` 的会话 id、`owner`、`projectId`）；
  2. 输入里**不带绝对路径**（`description` / 评论里如果人自己写了绝对路径，那是人写的，照传）。
- **真要过滤**（比如"不含客户名"），那是**用户自己要在卡上做的**，系统替他判断"哪句敏感"
  只能靠关键词表，而关键词表必然误伤（`evidence` 里的命令、日志里的路径）。
  **这个我不主张做**：加了会让"AI 读到的东西"与"人看到的卡"不一致，出一堆"为什么它没总结这一条"。

### 4.8 第 8 题：和 E 卡 `closed` 字段的关系 —— **仍然不需要**

**结论：不需要恢复 `closed?: boolean`。** 理由三条，逐条对着"AI 参与结项"这个新前提审一遍：

1. **AI 参与的是"候选文本"，不是"结项动作"。** 本方案的新通道是只读的（§4.4），
   AI 产出的是四组字符串，落库仍由人点。`closed` 字段当初的服务对象是
   「**AI 提议结项、人确认后代发**」这一整条动作链路（`ToolResult.reqmoved` → `StreamEvent.reqmove`
   → `store` 构造 → `DisplayBlock`），那条链路要表达的是"**卡要换状态了**"。
   候选文本不改变卡的任何状态——**连 `column` 都不动**（`board-card.ts:778` 的注释明确禁止）。
2. **触发方向相反。** `closed` 那条链路是"AI 主动 → 通知人"，而本方案是"人点开 → 主进程代算"。
   后者的结果只在一个屏上活一次，屏关了就该消失——这恰好是 `chat-protocol.ts:1054-1055` 说的
   「E 卡只讲换列、结项不进 E 卡」。**给一条"人不点开就不会产生"的数据配一个协议字段，是纯负债。**
3. **`reqmove` 的类型不该被弄脏。** 现在的 `reqmove.from/to` 是四个真列
   （`chat-protocol.ts:1063` 的 `from` / `:1064` 的 `to`，四值里没有 `closed`），如果为了"结项"往里加一个 `closed?: boolean`，
   就要在渲染层判"这条是不是结项事件"，那是把一个**不属于换列的事件**塞进换列协议。

**如果将来真要做"AI 提议结项"**（注意：这是**新需求**，不是本方案的一部分）：
那时候需要的不是 `closed?: boolean`，而是**一个新的事件种类**（如 `reqclose`），
因为它要表达"这张卡可以结了"的判断与理由——`boolean` 装不下理由，而没理由的"可以结了"人没法判断。
**这条记在这里，是为了避免半年后有人拿"AI 都参与结项了"当理由把字段加回来。**

---

## 5. 与既有硬规则/判据的冲突排查

动手前按 `.deva/vibe-coding-flow.md` 的要求查"这个功能已有的硬规则"，逐条核过：

| 既有硬规则 | 出处 | 本方案怎么处理 |
| --- | --- | --- |
| 里程碑一概不进结项候选 | `board-shared.ts:333-338` + `probe-board-split.cjs` 用例 | **遵守**：喂一张塞满里程碑的卡给输入构造函数，输出不含任何里程碑 `title`（§9 验证 5） |
| 结项只能在 `building` 结 | `board-card.ts:722` | **不动**。新通道在设计上先判这条，不在 `building` 直接降级并说明 |
| 结项不改 `column` | `board-card.ts:778` | **不动**，一个字不改 `closeoutCard` |
| 只有人能结项 | `board-ipc.ts:77-82` + `BOARD_HUMAN_CALLER` | **不动**，新通道只读，AI 零入口 |
| 一次性调用不带工具、不自己加超时 | `main/providers/AGENTS.md` | **遵守**：不传 `tools`，超时用本模块自己的 `AbortController`（与 `compaction`/`memory-consolidate` 同手法）；**响应头等待上限在 `request.ts`，不在适配器里另设** |
| 不带工具的请求原样透传（DSML 补丁不生效） | `providers/index.ts:82`（`req.tools?.length ? recoverDsmlCalls(events) : events`） | **正是想要的**：结项输出是 JSON，不需要 DSML 恢复 |
| 渲染层不允许声明自己是人还是 AI | `preload/index.ts:1242-1244` 的注释 | **遵守**：新通道入参只有 `cardId` + 语言 + `reqId`，没有 caller |
| 界面呈现与操作逻辑不改 | 用户硬约束（本轮派单） | 只改 `BoardCloseout.tsx` 的内部 effect 与候选来源；JSX 不动。**P2 已拍板加两条词条**（§10 M0），那属新增文案、不是新增界面元素；P3 仍待定 |
| 新增工具要登记两处 | 根 `AGENTS.md`「能力 → 唯一实现」 | 本方案**不新增 AI 工具**，只是新增一条 IPC 通道 |

---

## 6. 改动文件清单（落地时照这张表做）

> 全部是**新增**或**内部实现改动**，没有一处改协议、改 `closeoutCard`。

| 文件 | 动作 | 说明 |
| --- | --- | --- |
| `main/services/board-closeout-ai.ts` | **新增** | `suggestCloseoutCandidates()`：取卡 → 校验 → 解析模型 → 裁剪输入 → `streamChat` → 解析 → 返回。进程内缓存、请求表（`reqId → AbortController`）。**估计 350–450 行**（含文件头与边界注释） |
| `main/services/board-closeout-input.ts` | **新增** | `buildCloseoutInput(card, locale)`：§3.2 的裁剪规则。**单独一个文件**是因为它是**输入白名单**，将来加/减字段只改这里；同时它是 §9 验证 5 的断言目标 |
| `main/services/board-closeout-parse.ts` | **新增** | `parseCloseoutCandidates(text, ctx)`：JSON 提取 + 逐条校验（§3.3.4）。纯函数、无 IO，能被 `probe` 直接单测 |
| `renderer/src/redesign/board-shared.ts` | **不改** | 结项候选纯函数（`buildCloseoutCandidates`）留在这里，继续是**唯一一份**。它的角色从"唯一实现"变为"降级兜底"（§2.7），注释要改（见 §8 债务 1），**代码一行不改** |
| `main/services/board-ipc.ts` | 改 | 注册两条通道：`taskboard:closeout-candidates`（生成）、`taskboard:closeout-cancel`（中止，入参 `reqId`）。**只做转发**（`board-ipc.ts:62-63` 的硬约定） |
| `shared/board-protocol.ts` | 改 | 新增**只读返回类型** `BoardCloseoutCandidate` / `BoardCloseoutCandidateGroups` / `BoardCloseoutSuggestResult`。**`src.reply` 声明为必有 `boolean`**（不是 `reply?`），主进程总显式给值——`shared/AGENTS.md` 明写「协议字段加可选就是放宽了契约，消费方会假设它必有」。其余字段同理：`kind` / `text` 必有，`ref` **确实可以没有**（`verify` 就没有），所以 `ref?: string` 是真实语义而非偷懒，但**消费方必须补缺省分支** |
| `preload/index.ts` | 改 | `board.closeoutCandidates(cardId, opts?)` + `board.cancelCloseoutCandidates(reqId)` 两个方法 |
| `renderer/src/redesign/BoardCloseout.tsx` | 改 | `useEffect` 从 `setTimeout` 改为发请求（依赖 `[card.id]`，见 §4.5.1）；`skipAnalysis` 改为「中止 + 兜底」；新增**降级提示行**与「重新分析」 |
| `renderer/src/redesign/board-api.ts` | 改 | 若两个新方法要出现在 `boardApi()` 的类型里（`DevaApi` 已覆盖，可能只需转类型） |
| `renderer/src/dev-mock/bridge.ts` | 改 | 预览态要能跑：加假实现（**这点很重要**，`.deva` 里 `vite dev:renderer` 预览是主要验证手段，见 `devaplus-renderer-preview` 技能） |
| `renderer/src/i18n/fork.ts` | 改 | 降级提示、重新分析、**P2 已定的两条评论出处词条**（中英各二，文案见 §10 M0.1）；中英同键（根 `AGENTS.md` 硬要求）。**加完要手工往 `.deva/qa/i18n-keys.baseline.json` 补 4 行，不要跑 `--write-baseline`**（会替别人签收半成品，§10 M0.5） |
| `.deva/qa/probe-board-split.cjs` | 改 | 加 §9 验证 4b（`out.downgrade` 四组各 1）、验证 5（`out.milestoneLeaked` 在主进程输入上）、验证 5b（两个哨兵作者名都出现在输入里）、验证 8d（含 `manual` 的输出被丢）四条断言。`shared` 别名**不动**，因为纯函数位置没变 |

**不改的文件（明确写出来，防落地时手滑）**：`board-card.ts`（`closeoutCard`）、
`main/services/compaction.ts`、`main/providers/*`、`shared/chat-protocol.ts`。

---

## 7. 要在用户那里拍板的项

> 下面每项都给了**推荐**与**理由**。**没有一项我替用户定了。**

### P1 · 要不要做这件事本身

**推荐：做。** 依据是用户自己的话（"做啊…就是 ai 生成结项候选"）+ 文章 `:179`「Agent 会先生成」。
本方案就是把它做完。

### P2 · 评论来源的候选，出处标签要不要新增词条 —— **已拍板：加**

**用户已定：喂评论，并新增两条出处词条。** 键名、中英文案与 `srcVar` 见 §10 M0.1 / M0.2。
下面保留当初的判断依据，供半年后回看"为什么当初要问"。

原文案（现已被 M0.1 的准确措辞取代）：新增两条 i18n，`closeoutSrcComment` / `closeoutSrcCommentReply`。

- **理由**：文章 `:175` 要的"被人工反复纠正"**只存在于评论**。不标出处，用户点开一条候选
  看到一个"来自决策 · xxx"的标签而内容其实来自评论，是**界面在撒谎**。
- **代价**：改了用户能看到的东西（两条标签），属于"界面呈现"范畴，所以要用户点头。
- ~~**替代**：不接评论 → 方案退化为"决策/提交/验收的蒸馏"~~ —— **该分支已作废**，用户选了接评论。
- **补一条事实**：`kind === 'event'` 的系统留痕（rollback 依据、认领记录）**不进输入**
  （§3.2 已列），所以"评论"在这里指的是**人写的**与**AI 回复**的评论。这条决定了
  第二个问题的质量：被人工反复纠正的痕迹，主要在人写的那几条里。

### P3 · 模型没给出某组时，要不要在那一组下方说明

**推荐：要。** 复用现有的 `.cf-setrow__note`（非 warn 变体）。

- **理由**：用户在确认页看到空组，若不知道"是模型没给"就会以为"这张卡这条真的没什么可沉淀"，
  于是不复核地补充一条凑数。
- **代价**：一句新文案（`.cf-setrow__note`，不是 `.cf-badge`——`redesign/AGENTS.md` 明写两者别混用）。
- **若不做的后果**：用户仍能自己手动加（`closeoutAddManual` 已有），只是少了那句解释。
- **和全量降级的提示是两回事**：位置不同（组内 vs 顶部）、含义不同（一组空 vs 全屏兜底），
  文案也不能是同一句。

### P4 · 用户改过候选后点「重新分析」，要不要先确认再覆盖

**推荐：要确认。** 用现有 `useDialog`（`BoardPane` 已在用）。

- **理由**：改过的文案是用户的劳动，静默覆盖等于丢数据——这和 `closeoutCard` 里
  「不覆盖原 `closeout`，因为第一次填的内容会无声消失」（`board-card.ts:676-679` 的注释）是同一条原则。
- **代价**：一次确认弹窗。
- **替代**：只要是用户改过就不让重新分析（更省事但用户会觉得按钮坏了）。

### P5 · 隐私过滤（关键词表脱敏）

**推荐：不做。**

- **理由**：卡内容发给模型**今天已经在发生**（`board-comments-queue.ts:356` 会把评论正文起一轮）。
  关键词表必然误伤 `evidence` 里的命令与日志，加了之后"AI 看到的"与"人看到的"不一致，
  会引出"它为什么漏了这条"的持续困惑。
- **如果用户坚持要**：那要单独立项，它牵扯一份敏感词维护表，不属于"把假的换真的"。

### P6 · 超时取多少、要不要自动重试

**推荐：90 秒、不自动重试、给「重新分析」按钮。**

- **理由**：`memory-consolidate.ts:44` 的 90s 是同样"人等着"的场景；
  `compaction.ts` 的 300s + 3 次重试是"后台流程"，不适用。
- **90 秒不是拍的**：它要容得下"慢模型 + 长输入"。真机若观察到频繁超时，
  **先看是不是输入预算太大**（§3.2 的 48k 字符），再考虑调这个值。

### P7 · 模型用哪个（会话模型 / 全局默认）

**推荐：`resolveModelRefOrNull(会话的 model) ?? resolveDefaultModel()`，都没有就 `no-model` 降级。**

- **理由**：`board-claim.ts:156-157` 与 `chat-task-handoff.ts:296` 已有这个两段式口径，
  `model-resolve.ts` 是唯一实现的模块。用会话模型是因为结项是"这件事的收尾"，
  用同一家模型最不容易出格式差异。
- **注意**：`card.sessionId` **可能为空**（脚本建的卡、导入卡）。空就直接用全局默认，
  **不要**为它先查会话（查不到还得处理"会话已删"）。
- **要按会话 id 去查会话的 model 字段**，这个查询本身在主进程（`chat-store`），
  **渲染层不参与**（§2.3 的 `cardId` 单参数原则）。

### P8 · 缓存命中条件（"留痕指纹"这个定义）

**推荐：`updatedAt + 四个数组的长度`。**

- **理由**：够用且零成本。**不推荐**做内容的哈希——`board.json` 每次 `persist` 都会刷新 `updatedAt`，
  内容哈希没有额外收益。
- **已知局限一（多算，无害）**：删一条评论后一条新评论，长度不变但 `updatedAt` 变了 → 指纹变 → 重算。
  多调一次模型，不是错误。
- **已知局限二（漏算）**：`updatedAt` 与四个长度都没变、但内容真的变了。
  **已逐个核实，当前实现下不存在**：`board-comment.ts` 三个、`board-decision.ts` 四个、
  `board-commits.ts` 三个、`board-verify.ts` 两个、`board-card.ts` 各写入口（含 `applySetColumn:429`、
  `closeoutCard:749`）每次写都刷 `updatedAt`；`saveDetail` 转发 `updateCard`、
  `confirm*AndClaim` 转发 `createCard`/`claimCardByHuman`，间接也刷。
  **将来若有新写入口漏刷，那是那个入口的 bug**（`updatedAt` 的语义就是"最近活动"），
  不该由这里的指纹兜——否则等于用缓存掩盖写入口的缺陷。

---

## 8. 后果

### 换来什么

1. **结项页第 1 屏的文案变成真的**：「读评论 / 汇决策 / 拟候选」三格里第一格今天完全没发生过，
   改完后它真的在读评论。
2. **答得出文章的第二个问题**（"哪个环节被人工反复纠正"），这是纯函数原理上做不到的。
3. **候选质量从"字段副本"变成"蒸馏"**：重复的会被合并、同义的会被取舍、表述会被改写成"下次该知道什么"。
4. **降级路径是新的安全网**：模型挂了、没配、超时，用户拿到的**恰好是今天的产物**——
   也就是说这个功能**最坏情况不比现在差**。这是本方案敢上的主要理由。

### 牺牲什么

1. **首屏从 1.5 秒必出变成几秒到 90 秒**（最坏）。多了一个"等待"的体验问题，
   靠过渡屏 + 跳过 + 降级提示来兜，但**它就是比现在慢**。
2. **主进程的新模块没有"自带兜底"**，它的失败路径只能在真机验（§9 验证 2）。
   想用一句 `probe` 断到"模型失败时也有四组候选"是做不到的——因为那件事已经由渲染层负责，
   而渲染层的那个函数本来就被测着（验证 4b）。
3. **一次模型费用的支出**（每张卡每次运行 1–2 次）。
4. **一次新的失败面**：多了一条会超时/会报鉴权错的路径。

### 留下的债

1. **`buildCloseoutCandidates` 的定位从"唯一实现"降为"降级兜底"**（位置与代码都不动，
   只有定位变了）。它在 `board-shared.ts:321-339` 的注释现在写的是
   「这套规则要能被单独测…它是三个问题的唯一实现」，**改完就不再是"唯一"**
   ——落地时必须改那段注释，改后的口径应是：「模型不可用时的降级兜底；正常路径见
   `main/services/board-closeout-ai.ts`」。**不改注释的后果**是半年后有人对着它说
   「这就是唯一实现」，然后把新模块当成冗余删掉。
2. **出处词条从四个变六个**。`BoardCloseout.tsx:292-296` 的渲染逻辑不变，但
   `kind + reply → srcKey` 的映射表要多两行。**存量债一并记下**：`closeoutSrcDecision` 用中点 `·`
   分隔，违反 `.deva/design-system.md` 第 12 条；两条新词条**不用中点**（§10 M0.4），
   于是同族六条里会出现两种分隔风格——这是有意接受的割裂，比"顺手改已验收文案"范围更小。
3. **里程碑那条硬规则要断两次，但因为两处实现不同，不能合并**：
   `probe-board-split.cjs` 现有用例断的是「渲染层纯函数的输出里零里程碑贡献」（函数没动，用例不用改）；
   §9 验证 5 新增的断的是「主进程输入构造的输出里零里程碑标题」。后者测的是**新出现的风险面**
   （模型可能读到里程碑），前者测的是老的风险面（纯函数把里程碑搬进候选）。
4. **`board-closeout-ai.ts` 会成为看板域第一个调模型的模块**。`main/services/AGENTS.md` 没给
   "看板域能不能调模型"的规则，这次是开先例——如果后续还有（比如 AI 生成本周摘要），
   该把它们收拢到一处，而不是各自 `new AbortController()`。

---

## 9. 怎么验证

> 每条都写清"跑什么 / 看什么 / 通过是什么样"。**没有能跑的就不写在这里。**

### 验证 1 · 类型与判据

根 `package.json` 的 scripts（已核）：
```
pnpm typecheck        # → pnpm --filter devaplus typecheck（node + web 两套 tsc）
pnpm check:proto      # → node .deva/qa/run-proto-checks.mjs
pnpm check:dup        # 新文件不要造出重复块（jscpd baseline 只在新增时才拦）
```
**通过**：三条命令退出码 0。**注意** 首次跑之前要先 `pnpm install`（`node_modules` 不在仓库里）。

**为什么 `check:dup` 要跑**：本方案**不该产生任何新克隆**（§2.7 没有复制任何抽取逻辑）。
所以它应当**本来就绿**。如果红了，说明落地时又造了一份重复实现——
**那是方案被走歪了，不是要往 baseline 里加豁免**。这条在这里的作用是"防止回退到复制版"。

### 验证 2 · 主进程零模型可达时的降级（真机）

```
pnpm dev -- --remote-debugging-port=9500
```
在设置里把模型改成「无 / 密钥清空」，打开一张 `building` 列的卡 → 结项。

**通过**：
- 过渡屏出现，**立刻**（无模型是同步判定，不该等 90 秒）切到候选区；
- 候选区四组都有条目（与纯函数输出一致）；
- 顶部有一行 `.cf-setrow__note--warn` 说明模型没给出结果；
- 「确认入库」可用，提交后卡从看板消失。

**不通过的样子（要盯的）**：候选区空白 / 四组全空 / 「确认入库」点了报 `closeoutFailed`。

### 验证 3 · 模型正常路径（真机）

配好模型，打开一张**有评论**的 `building` 卡 → 结项。

**通过**：
- 候选里存在**至少一条**其内容在 `buildCloseoutCandidates` 的输出里**找不到**（说明真调了模型）；
- 每条候选的出处标签指向输入里真实存在的决策 `scope` / 提交 sha / 评论序号；
- 手动把某条文案改掉 → 确认入库 → **归档详情页（`BoardCloseoutPanel`）里看到的是改后的文案**；
- **（M2 加上缓存后才验这条）** 再打开同一张卡、留痕未变 → 不重新请求（看主进程日志无第二次请求）。
  **M1 阶段这条不成立也不该报错**——M1 没有缓存，每次都会重调。

### 验证 4 · 降级路径在渲染层真的有东西可出（判据 + 行为）

分两条，因为"一份实现"和"降级有内容"是两件事：

**4a · 一份实现**（纯 grep，防回退到复制版）：
```
grep -rn "function buildCloseoutCandidates" apps/desktop/src/
通过 = 恰好 1 行，路径是 renderer/src/redesign/board-shared.ts
主进程侧：grep -rn "buildCloseoutCandidates" apps/desktop/src/main/ → 零命中
```
**4b · 降级真的出四组**（行为级，这条才是判据本体）。

**先说清既有用例断了什么、没断什么**（我实读过 `probe-board-split.cjs:955-1005`、`:1292-1310`）：
它用一张**有决策/提交/验收**的构造卡断 `texts`（四组内容），另外**用一张空卡断"四组全空"**
（`:1305`，`eq([0,0,0,0], '空卡四组全空')`）。**"空卡四组全空"不是"降级能出东西"**——
它断的是"不崩、不报错"。**别把这条当降级判据用，那是假绿。**

真正的 4b 断言要新增一条，**用同一张构造卡**（`probe-closeout`，有 1 决策 / 1 提交 / 2 验收）：

```
在 closeoutCandidates 用例里加：
  out.downgrade = card → shared.buildCloseoutCandidates(构造卡) 的四组长度
  eq(out.downgrade, [1, 1, 1, 1], '降级兜底四组都有条目')
```
（构造卡的实际产出：`stable1` 1 条决策结论、`stable2` 1 条提交 message、
`improve1` 1 条 pass 验收、`improve2` 1 条 fail 验收 —— 所以四组各 1。）

**为什么这条能代表"降级不空白"**：模型失败时渲染层调的就是这个函数、传的就是这张卡的**真实数据**。
构造卡的字段与真实卡同形（`probe` 用它已经跑了四组内容断言），所以它绿 = 渲染层拿到四组非空。

### 验证 5 · 输入里零里程碑（判据，也是"自己喂自己"的防火墙）

**主断言（行为级，这条是判据本体）**：给 `buildCloseoutInput` 喂一张塞满 `milestones` 的卡
（三个 `stage` 全覆盖，`title` 用可唯一识别的串），断言**输出的字符串里一个标题都不出现**。

```
probe-board-split.cjs 的 closeoutInput 段：
  out.milestoneLeaked = card.milestones.filter(m => input.includes(m.title)).map(m => m.title)
通过 = 空数组
```

**辅助断言（不是判据，只是提醒）**：`grep -n "milestone" board-closeout-input.ts` 零命中
——但这条**不能当验收**：它会被注释骗过（`.deva/qa/AGENTS.md` 的剥注释要求就是为这个），
也会因为变量名换个写法就漏（`for (const m of card.milestones)` 里的 `milestones` 只是属性名）。
**所以只认行为级那条。**

### 验证 5b · 作者名两套字段都真的进到输入里（这条防 §3.2.3b 的静默 undefined）

**为什么单列一条**：`BoardComment.authorName` 与 `BoardCommitComment.author` 字段名不同，
取错不会报类型错、不会让判据变红，只会让模型拿到 `undefined` ——
于是输出里没有作者名，`src.ref` 校验把该条判成"编造出处"丢掉，**用户看到的是"评论材料一条都没用上"**。
症状与"模型不给力"完全一样，**没有这条断言就查不出真因**。

```
probe-board-split.cjs 的 closeoutInput 段（在 closeout 构造卡上补两条评论）：
  卡评论：    card.comments.push({ ..., authorName: '__AUTH_CARD__' })
  提交评论：  card.commits[0].comments = [{ ..., author: '__AUTH_COMMIT__' }]
  断言：
    input.includes('__AUTH_CARD__')   === true
    input.includes('__AUTH_COMMIT__') === true
```

**通过 = 两条都为 true。** 用一个不会出现在别处的哨兵串（而不是 `用户` 这种常见名），
否则"输入里恰好有这个词"会让断言假绿——`.deva/qa/AGENTS.md` 的「禁兜底判据」同理。

### 验证 6 · 中止与卸载

在过渡屏上点「跳过分析」、点「返回」、关闭窗口，各试一次。

**通过**：
- 主进程不再有该请求的响应处理（日志里能看到 `aborted`）；
- 无 "Cannot update a component while rendering" 警告；
- 无内存中的 `AbortController` 残留（缓存的请求表被清空）。

**为什么这条必须人工验**：中止是**唯一无法用 probe 断到的事**——它要"请求正在飞"这个真实状态。
所以它留在真机清单里，不当自动化判据。

### 验证 7 · 交付前必须做的一次真机走查

用 `dev-real-ui-verify` 技能起带 CDP 的实例，逐项点一遍：
- 分析的三个步骤格真的走到了第三格；
- **配好模型跑一次正常路径**（模型真被调到，而非只跑降级）；
- 降级提示与「重新分析」都能点；
- 四组各自的「全选 / 取消全选」、单条勾选、编辑、删除、手动加，**各做两遍**（重复操作）；
- 窗口拉窄到 ~1100px 看一次（候选行的出处标签会不会压掉输入框）。

### 验证 8 · 两条新词条真的走 i18n、且中英都对（判据 + 真机）

**8a · 结构判据**（先看现状，因为这条判据今天已经是红的）

```
node .deva/qa/check-i18n-keys.cjs
```

**基线现状（实测，别误判成自己的锅）**：今天工作区跑出来是 **exit=1**，报的是
`cf.board.settingsWriteFailed`（中英各一条，别人未提交的改动，`fork.ts:1005` / `:2014`）。
**与本方案无关。**

所以 8a 的判据不是"退出码 0"，而是：

```
跑之前：报错里只有 settingsWriteFailed（2 项）
加完 4 条词条 + 基线补 4 行之后：      报错里仍有 settingsWriteFailed（2 项），
                                    且**不含任何 `closeoutSrcComment*`**
```

**不许为了让它变绿而把 `settingsWriteFailed` 一起写进基线**——那是别人的改动，
替它登记等于掩盖一个未完成的活。**手工加自己那 4 行**——`--write-baseline` 是**全量重写**，
实测会一次性把工作区里所有未登记的键（188 → 190 行）写进去，详见 §10 M0.5。

**8b · 词条内容对**（不是"键存在"，是"文案对"）

```
grep -n "closeoutSrcComment" apps/desktop/src/renderer/src/i18n/fork.ts
通过 = 4 行（中 2 + 英 2），且中英文案与 §10 M0.1 的表逐字一致
```

**为什么要 grep 而不是只信判据**：`check-i18n-keys.cjs` 只查**键在不在**，
不查中文里有没有漏 `{name}`、不查英文是不是抄了中文。**键在但文案错，判据全绿。**

**8c · 真机切英文看一次**

打开一张**有二级回复**的卡 → 结项 → 切到 English：
- 一级评论来源的候选显示 `From comment 用户`（或对应的英文作者名）；
- 二级回复来源的候选显示 `From reply …`；
- **两条都不出现 `{name}` 字面量**（漏填 `srcVar` 时 `fill` 会留占位符，`shell-common.tsx:59-61`）；
- 切回中文，四组内容与勾选状态**不丢**（`t` 变、`candidates` 是 state，不该重置）。

**8d · `manual` 被挡住**（这条验的是 §3.3.4 的排除真的生效）

在 `.deva/qa/probe-board-split.cjs` 的解析用例里喂一段含 `"kind":"manual"` 的模型输出，
断言该条被丢掉、其余条目保留。**不喂这条就断言不到**——真机上模型几乎不会自己产出 `manual`，
这正是"靠真机永远发现不了"的那类 bug。

---

## 10. 分期

### M0 · 已拍板：喂评论 + 加两条出处词条（唯一走法）

**P2 已由用户拍板：喂评论，并新增两条出处词条。** 本文档不再保留"否决则退化"的分支——
那条分支只剩历史价值（说明为什么当初要问），不影响落地。

M0 是 M1 的**第一步**，因为它必须先于"输入构造"存在：输入里喂了评论，
模型就必须能表达"这条来自评论"；表达不了的话，界面会把评论来源的候选标成"来自决策"，
**那是界面撒谎，比不做更坏**。

#### M0.1 两条词条（键名、中英文案、`srcVar`）

| 键名 | 中文（`forkZhCN`） | 英文（`forkEn`） | `srcVar` |
| --- | --- | --- | --- |
| `cf.board.closeoutSrcComment` | `来自评论 {name}` | `From comment {name}` | **评论作者的 `authorName`** |
| `cf.board.closeoutSrcCommentReply` | `来自回复 {name}` | `From reply {name}` | **回复作者的 `authorName`** |

放在 `fork.ts` 现有四条之后（中文 `:979` 后、英文 `:1991` 后），紧挨同族。
**中英同一键**是根 `AGENTS.md` 的硬要求；`check-i18n-keys.cjs` 会按二开子树查两边是否都登记。

#### M0.2 `srcVar` 为什么是作者名，不是别的

现有四条里 `{name}` 的语义是「**这条候选的出处是什么，简短到能放进一行**」：

- `closeoutSrcDecision` → `d.scope`（模块名 / 文件路径）
- `closeoutSrcCommit` → sha 前 7 位
- `closeoutSrcVerify` → 无（验收用例本身就是有标题的实体，标签不必再指）
- `closeoutSrcManual` → 无（不是"从哪来"，是"谁加的"）

评论的候选选项有三个，逐个否掉两个：

| 候选值 | 判断 |
| --- | --- |
| 评论 `id`（`randomUUID()`，`board-comment.ts:152`） | **否**。界面从不显示评论 id，用户看到 `来自评论 9f3a…` 无从对照，且 36 字符撑坏 10.5px 的标签行 |
| 时间戳 | **否**。`来自评论 03-15 14:22` 比作者名长一倍，却仍不告诉你"谁在纠正你" |
| **作者名 `authorName`** | **采用。** 它的信息量正好是文章 `:175` 关心的另一半：**"被人工反复纠正"里，纠正的人是用户本人还是 AI 自己** |

**两个词条都用 `{name}`，且分两条键而不是一条**：层级（一级 / 回复）是**性质差异**
（回复是在回应某句话，一级是对整张卡陈述），不是"可选参数缺失"。
用一条 `closeoutSrcComment` 加条件判断会让渲染层出现 `c.srcVar ? t(k) : t(k2)` 这种分叉，
而现有四条**全部是"一条键对一个语义"**——照这个体例走。

**中文为什么是「来自回复」而不是「来自评论回复」**：后者两个词叠在一起（评论的回复），
读起来拗口，也超出了同族文案的短度（`来自提交 {name}` 是五个字）。「回复」本身已经含层级，
与「来自评论」并列时读者自然理解成"这条是对评论的回复"。**键名仍是 `closeoutSrcCommentReply`**
——键名需要自解释，文案不需要。

**英文 `From reply {name}` 同理**：`From commit {name}` / `From verification` 都是
`From + 名词`，不写冠词、不写全称。

#### M0.3 已知局限（写下来，不要假装没有）

**同一作者的多条评论候选，标签会长得一样**（一张卡上 20 条评论大多来自「用户」，
于是十几条候选都显示「来自评论 用户」）。这**可接受**：

- 结项页要看的是**候选内容本身**，出处标签只回答"这是谁说的 / 哪个模块的"，不负责定位。
- 真需要定位时，用户回详情页翻评论，那里有完整上下文（`BoardCommentThread.tsx`）。
- 若将来要"点标签跳到那条评论"，那是**改界面**，不在本轮（用户只要求把假的换成真的）。

**但顺手记一条**：`authorName` 若是很长的角色名 + 成员名，10.5px 的 `.bd__co-src` 一行放不下。
现有 `closeoutSrcDecision` 的 `scope` 也是长文件路径，**同样的溢出风险今天已存在**，
不是这两条新词条引入的；真出现时统一处理（`redesign/AGENTS.md` 的横向属性行最小宽度那条）。

#### M0.4 文案不用中点 `·`

`closeoutSrcDecision` 现在写的是「来自决策 **·** {name}」——**那正是 `.deva/design-system.md`
第 12 条点名的存量债**（"文案不用中点 `·` 做分隔（这是存量债，新代码别再制造）"）。
两条新词条用**空格**分隔，不复制那个中点。

**不改 `closeoutSrcDecision`**：那是已验收界面上的一条存量文案，改它属于"顺手修存量"，
与本方案的边界（只把假的换成真的）不一致；要修另开一次。

#### M0.5 落地动作（M1 开工的第一步）

1. `fork.ts` 加四条（中英各两条），紧挨现有四条（中 `:979` 后、英 `:1991` 后）。
2. **手工往 `.deva/qa/i18n-keys.baseline.json` 加 4 行**（`en` / `zh-CN` 两个数组各加
   `cf.board.closeoutSrcComment` 与 `cf.board.closeoutSrcCommentReply`，按字母序插到
   `closeoutSrcCommit` 之后）。**不要跑 `--write-baseline`**——理由见下一条。
3. 复核 `node .deva/qa/check-i18n-keys.cjs`，按 §9 验证 8a 的判据看（**不是**看退出码 0）。

**为什么不跑 `--write-baseline`（这条是实测出来的，不是猜的）**

它是**全量重写**（`check-i18n-keys.cjs:211-217`：`keySets(current)` → 整个文件覆盖），
`current` 是**当前工作区全部键**。实测在工作区现状下跑一次：

```
跑之前：git diff --stat .deva/qa/i18n-keys.baseline.json → 188 insertions
跑之后：                                                 → 190 insertions（多了 settingsWriteFailed 中英各一条）
```

也就是说它会**顺带把别人未提交的键永久登记进基线**。而基线的语义是"这些键我们已经认了"
——替别人的半成品签收，等于把那个未完成的活永久掩盖：等对方真去改 `settingsWriteFailed` 时，
判据已经不红了，**那几条词条漏登记也不会被发现**。

手工加 4 行的成本是 2 分钟，代价为零；跑 `--write-baseline` 的成本是替别人背书。

> 若将来基线确实是干净的（`git diff` 空），跑 `--write-baseline` 就没有这个副作用，
> 那时用它更省事。**判据是「跑之前 `git diff` 是否为空」，不是「哪个命令更好」。**

**注意基线现状**：本条判据在今天的工作区**已经是红的**，红的是 `cf.board.settingsWriteFailed`
（别人未提交的改动，`fork.ts:1005` / `:2014`），**与本方案无关**。
所以 §9 验证 8 的判据是「加完 4 行之后，报错项里**仍然只有** `settingsWriteFailed` 那 2 项，
而**没有** `closeoutSrcComment*`」——不是"整体退出码 0"。**这条不注意会把别人的红算到自己头上。**

---

### M1 · 必须（做完才算这件事成立）

**这条分期的判据是「缺了它，功能会不会伤到用户已有的东西」**，不是「实现起来容不容易」。

**M0 先做**（见本节前的 M0）：`fork.ts` 两条新词条 + 手工补基线 4 行。

- `board-closeout-input.ts` + `board-closeout-parse.ts` + `board-closeout-ai.ts`
  （正常路径 + 降级 + **`reqId → AbortController` 表**）
- `board-ipc.ts` 两条通道：`taskboard:closeout-candidates` + `taskboard:closeout-cancel`
- `preload` 两个方法
- `BoardCloseout.tsx` 换掉定时器、接降级提示、把「跳过」接到 cancel、
  **加 `kind + reply → srcKey` 的映射**（§3.3.6）
- `dev-mock/bridge.ts` 的假实现（否则预览态结项页直接白屏，**不能省**）

**为什么中止属于 M1 而不是 M2**：不带 `reqId` 时用户点「跳过」或按返回，请求仍在主进程里跑
到 90 秒超时才停——这期间他还可能再打开另一张卡，又起一次。**那不是"体验不好"，是持续烧钱。**
`AbortController` 表本身只有十几行，与 `git.ts:551` 的 `genControllers` 同一个形状。

**M1 完成的可观察标准**：§9 的验证 1、2、3、4b、5、5b、6、8a、8b、8d 全通过（验证 4a 同时应绿）。
验证 7 与 8c 是**真机 / 交付前**那一遍，不属于 M1 的机器判据。

### M2 · 可以紧接（不阻塞 M1 上线）

- 「重新分析」按钮 + P4 的覆盖确认
- 进程内缓存（`cardId` + `updatedAt` 指纹，§4.6）
- P3 的"模型没给出这一组"提示

**为什么缓存不算 M1**：没有缓存时最坏是多调一次模型，功能正确、数据不丢。
**P3 不算 M1**：某组空着时用户仍能手动加（`closeoutAddManual` 已在），只是少一句解释。

### M3 · 独立需求，不在本方案范围（需要用户单独点头）

- 文章 `:177` 的第三类「一次性材料 → raw log」落点：**本方案只覆盖前两组（稳定知识 / 流程改进）**，
  不假装覆盖全部。`.loop/spec/board-vs-article-gap.md` §4.4 单列过，那是另一次改动。

## 11. 已核实的出处

| 结论 | 出处（都已读过原文） |
| --- | --- |
| 现在是 1.5 秒假定时器 | `BoardCloseout.tsx:70-82`，`:2` 文件头自述"只做 UI+mock" |
| 纯函数按字段机械映射 | `board-shared.ts:353-387`（逐段核过四个 `push`） |
| 里程碑不进候选是既有硬规则 | `board-shared.ts:333-338`（注释段）+ 判据 `probe-board-split.cjs:955-1005` 里 `out.milestoneLeaked` 那条 |
| 结项只能人做、只在 building、不动 column | `board-card.ts:688`、`:722`、`:778`；IPC `board-ipc.ts:273`；preload `:1371` |
| 现有 `taskboard:*` 通道 40 条 | 实跑 `grep -rho "'taskboard:[a-z-]*'" --include=*.ts . \| sort -u \| wc -l` = **40**，其中无 `closeout-candidates` |
| 看板域目前零模型调用 | 实跑 `grep -ln streamChat main/services/board*.ts` **零输出** |
| 一次性调用的现成写法（不带工具） | `compaction.ts:536`、`memory-consolidate.ts:199`、`git.ts:998` |
| 超时/重试的既有取值 | `compaction.ts:441`（300s）、`:448`（重试 3 次）；`memory-consolidate.ts:44`（90s） |
| JSON 提取手法 | `memory-consolidate.ts:224-234` |
| 缺口分析已把这条列为"要补" | `.loop/spec/board-vs-article-gap.md` §4.3、§4.4、§六 |
| 文章原意三问 + 「Agent 会先生成」 | `.deva/art/article.md:171-179` |
| 出处词条只有四种 | `fork.ts:976-979`（中）/ `:1988-1991`（英） |
| `t` 在同 locale 下稳定 | `i18n.tsx:74-77`（`useMemo` 依赖 `[locale]`） |
| 评论数组无上限 | `board-protocol.ts:421-506`（`comments` 是无限数组；相邻的 `MAX_MILESTONES = 200` 是里程碑专属） |

### 也已核实（这三条本来最容易被漏掉）

| 结论 | 怎么核的 |
| --- | --- |
| **`mobile/` 不碰看板**：`grep -rn "BoardCloseout" apps/desktop/src/mobile/` 零命中，`board-protocol` 也零命中 | 所以新类型放 `shared/` **不会**引出 mobile 的编译问题；但 `shared/AGENTS.md` 的「字段宁可必有」要求照守 |
| **`dev-mock` 是 `as unknown as DevaApi` 的 cast**（`dev-mock/install.ts:36-38`），新增方法**不实现也不会编译错**，只会在预览态运行时报错 | 所以「`dev-mock/bridge.ts` 加假实现」**没有任何工具会提醒你漏了**，只能靠这条人工记着——把它写进 M1 清单是有理由的 |
| **`t` 在同一 locale 下是同一函数**（`i18n.tsx:74-77` 的 `useMemo([locale])`） | §4.5.1 那条"不要把 `t` 放进 effect 依赖"成立的前提 |

### 仍未核实（落地前必须查）

1. **三家适配器对 `maxTokens` 的实际表现**：`compaction` 用 4096、`memory-consolidate` 用 8192。
   结项输出约 1k，取 4096 应足够，但**推理模型会把思维链算进这份预算**（`compaction.ts:441-442`
   的注释点了这件事：`SUMMARY_MAX_TOKENS = 4096`，上面一行写着"推理模型的思维链同样吃这份预算"）。落地时按 4096 起，观察"正文为空"的比例再调。
2. **`readSecret` 的三态在结项这里怎么落**：`streamChat` 内部已处理（`providers/index.ts:56-65`），
   但 `unreadable` 那种会 yield 一条 `auth` 错误。结项的降级要把它归到「模型不可用」那一档，
   **不能显示成"密钥填错了"**（那是 `main/providers/AGENTS.md` 明令不许的误导）。
   落地时要确认 `board-closeout-ai.ts` 对 `error.kind === 'auth'` 的处理文案。
3. **`board.json` 的手改场景**：`normalizeCard` 读盘时会丢弃白名单外的字段（见
   `board-protocol.ts:606-612` 的 `projectId` 事故注释）。新增的**返回类型**不落盘，所以不受影响；
   但落地时要确认没有顺手把它写进 `BOARD_CARD_KNOWN_KEYS`。

---

## 12. 一页速览

```
做什么：BoardCloseout.tsx:74 的 setTimeout(1500) → 一次真模型调用
怎么做：新增只读通道 taskboard:closeout-candidates
        主进程新模块 board-closeout-ai.ts，走 streamChat 不带工具（照 compaction 写法）
        输入：title/description/决策(含rejected+reason)/提交message/验收/一级评论（截断+预算）
        不喂：milestones、verification.history、行数、event 类评论
        输出：四组 JSON，每条 {text, src}，逐条校验，编造 src 的丢掉
        失败：主进程如实报失败，渲染层用已有纯函数补齐 + 顶部一句说明；90 秒超时；可中止
不变：closeoutCard 一个字不改；只有人能结项；不动 column；不恢复 closed 字段
新增文件 3 个（全在 main）：board-closeout-ai / -input / -parse
降级在哪：渲染层自己调已有的 buildCloseoutCandidates（一份实现，不复制）
要用户拍板 8 项：做不做 / 评论出处词条(已定:喂+加两条词条) / 空组说明 / 覆盖确认 / 隐私过滤 / 超时与重试 / 模型选择 / 缓存指纹
两条新词条：closeoutSrcComment「来自评论 {name}」/ closeoutSrcCommentReply「来自回复 {name}」
            —— 中文 fork.ts:979 后、英文 :1991 后；srcVar = 作者名（不是 uuid、不是时间）
词条落地的坑：手改 .deva/qa/i18n-keys.baseline.json 补 4 行，别跑 --write-baseline
             —— 它全量重写，实测把别人未提交的键一并签收（188→190 行，含 settingsWriteFailed）
作者名的坑：卡评论读 authorName(:425)，提交评论读 author(:205)——取错不报错，只是静默丢标签
最坏情况：与今天完全一样（降级后就是现在这套候选）
```