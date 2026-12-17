# 2026-12-17 · 「最近事项」去重与合并：业界做法调研

> 状态：**proposed（只读调研，未改任何产品代码）**。
> 服务对象：[最近事项一句话化（阶段 A）](2026-12-17-items-sentence-overview-phase-a.md) 的 `dup` 情景：
> 同一张卡或同一个会话被两条事项同时引用（阶段 A mock 的 `dup-a` / `dup-b` 共享 `card_req_7` 与 `sess_preview_1`，一条 `wait` 一条 `active`）。
>
> 本文是**调研 + 建议**，不是定案。去重规则等用户拍板后，由主进程在阶段 B 实现。
> 已检查旧 note：与 [会话侧最近事项总览](../implemented/2026-12-13-session-items-overview.md) 的「一个会话只进一组」同向，
> 不取代任何旧 note；是 phase-a 的补充。

## 0. 结论先行（推荐）

**推荐「按对象身份合并」（entity-based dedupe），在主进程做，合并的是行、不是事实；不做语义合并。**

一句话：**同一个对象（同 `card:<id>` 或同 `session:<id>`）只出现在一条事项里；多条事项共享对象时合成一条，状态取最紧急，关联引用并集去重，全部原因保留，摘要按合并后的事实生成。**

具体规则（8 条）：

| # | 规则 | 依据 |
| --- | --- | --- |
| R1 | **身份键只有对象 id**：`card:<id>` / `session:<id>`（与现有 `OverviewWait.key` 同构）。标题、内容相近不算同一对象；归类与其下工作项不同 id 不算；认领关系（`claims`）不算身份键，不自动合并 | GitHub「通知按 thread 返回」、Android「同实体优先更新已有通知」；推断：认领是弱关联，按它合会过度合并 |
| R2 | **共享身份键的事项用并查集合成一条**（传递闭包）。不是「只删重复引用、留两行」，避免两行说同一件事、状态互相矛盾 | GitHub 一个 thread 一条通知；Quire「同一 task 的一串活动折叠成一行」；Asana 论坛把同一任务重复出现当缺陷 |
| R3 | **状态取最紧急，按固定优先级**：`wait > active > done`；`wait` 内部沿用 `pendingKind` 的 `ask > plan > mount > dispatch`，再 `clarify` / `pending`。不按「最近活动」决定状态 | GitHub「多 reason 只显示一个 label，按固定优先级，不按最近活动」；本仓 `shared/items-overview.ts` 已有 `pendingKind` 优先级、`items-overview.ts:297` 已有「会话在前、clarify 卡在后」 |
| R4 | **原因全部保留**：合并后保留去重后的全部原因（`reasons: string[]`，必有字段 + 显式空数组，不用可选字段）；界面显示最紧急的一个，展开可见其余 | GitHub 多 reason 仍可按 reason 过滤；GitLab grouped view 保留子项与计数；`shared/AGENTS.md`「可选字段就是放宽契约」 |
| R5 | **关联引用并集去重**：`cards` / `sessions` 按 id 去重；顺序 = 胜出事项的引用在前，其余按最近活动倒序追加。`daysAgo` 取成员最小值（最近动过的那条） | 参考 Android/GitLab/incident.io/GetStream 都是「组 + 成员可展开」而非删成员 |
| R6 | **合并放主进程**（阶段 B 的 `items-overview` 出口），渲染层不再去重；`badge` 用合并后的 `wait + active` 条数算 | 本仓协议注释已定「窗口与分组只在主进程算」；GetStream 建议 server-side 聚合 |
| R7 | **摘要基于合并后的事实**：先合并，再拿合并后的物料调 `summarize`；缓存指纹 = 合并后成员的 `(id, updatedAt)` 排序集合 | GetStream「先过滤再聚合，否则聚合结果会被筛坏」；避免同一事实说两遍、两句状态互相矛盾 |
| R8 | **不做语义合并**：不同 id 的卡/会话即使标题相近也不合并。语义相似只能做「提示」，不进 `items:overview` 自动合并 | GitHub duplicate detection、Linear Similar Issues 都是创建时建议、不阻塞不自动合并；incident.io 的 AI 分组有窗口上限、失败单独处理、可 Ungroup |

**否掉的方案**（详见第 4 节）：不合并；只删重复引用留两行；按标题/语义合并；保留两行、UI 折叠成组；放前端合并；给协议加可选字段。

## 1. 业界同类产品怎么处理「同一对象多处出现」

| 产品 | 同一对象多处的处理 | 合并/分组单位 | 出处类型 |
| --- | --- | --- | --- |
| **GitHub Notifications** | 通知按 thread 返回（一个 issue/PR/commit 一条 thread）；多个 reason 只显示一个 label，按固定优先级选；收件箱可按仓库或日期分组、按 reason 过滤 | 对象身份（thread） | 官方文档 |
| **Linear Inbox** | API 说明：收件箱可把若干相关通知归并为一个 item；通知按类别分组；My Issues 分 4 个 tab（assigned / created / subscribed / activity） | 相关通知归并为一个 item；tab 是不同视角 | 官方文档 + API schema |
| **Notion Inbox** | 更新按 page 与 comment thread 组织，可按 page 折叠 | 页面 / 评论线程 | 官方文档 |
| **Slack** | Threads 视图按 thread 聚合回复；Activity 是平铺 feed + 过滤器（Threads 是其中一个 filter） | thread 聚合；视图之间不合并 | 官方文档 |
| **GitLab To-Do List** | 同一对象、同一 action type 只保留一条（如 assign / review request）；@提及每次都新建一条；另有 Grouped 视图按对象分组并显示数量 | (对象, action type) 去重；分组可展开 | 官方文档 |
| **Jira「For you」** | Recommended 按原因分 section（due soon / mentions / comments / approvals / PR review），另有 Assigned to me / Worked on / Viewed；同一 work item 可在多个 section / tab 出现 | 按原因分 section，不跨 section 合并 | 官方文档 |
| **Quire Notifications** | 可按 date / project / org / user 两级分组；博客明确说「同一 task 的一串活动折叠成一行」 | 按 task 折叠 | 官方博客 |
| **Asana** | multi-homing：同一 task 可在多个项目，但共享同一状态与到期日；论坛里「同一 task 在 Recently Assigned 重复出现」被当 bug 排查 | 对象身份（task 单一状态） | 官方论坛（产品人员答复） |
| **ClickUp** | Tasks in Multiple Lists：同一 task 可加入多个 List，改动与评论同步到每个 List，有 home List 概念 | 对象身份 | 官方帮助 |
| **incident.io** | Alert grouping：按时间窗 / 匹配属性 / AI 相似把相关告警分成一组，组保留成员、可 Ungroup、标题取首条、每组上限 1000 | 属性 + 时间窗（不是纯 id） | 官方文档 |
| **Android 通知** | 分组摘要 + 可展开子通知；官方明确：若子通知没有单独价值，应「更新已有通知」而不是堆多条 | 分组可展开；同实体优先更新 | 官方文档 |
| **GetStream 聚合 feed** | 聚合键示例 `{{type}}_{{custom.activity_id}}` / `reacted:${object.type}:${object.id}`；响应保留 `activities` 数组与 `activity_count`，`minCount` 不足降级为单条 | 对象身份 + 时间窗 | 官方文档 + 博客 |

逐条要点（只摘与本题相关的）：

- **GitHub**：REST API 文档写「Notifications are returned as "threads". A thread contains information about the current discussion of an issue, pull request, or commit.」即**一条通知对应一个对象（thread）**，同一 thread 的后续活动不会变成第二条通知。About notifications 写「When multiple reasons apply, the label is selected using a consistent priority order, not the most recent activity.」这是 R3 的直接出处。收件箱还有「Group notifications in your inbox by repository or date」与按 reason 过滤，说明**分组是视图能力、不是把对象拆成多条**。
- **Linear**：Notifications 文档写「Notifications are grouped. For example, the status-changes category includes issue completions and cancelations…」；API 的 Notification 接口说明写「The inbox can group several related notifications into one item.」My Issues 是 4 个 tab 的「精选视图」（assigned / created / subscribed / activity），并按 urgent / SLA / blocker 等固定优先级排序，**同一 issue 可同时出现在多个 tab**，因为 tab 是不同视角。
- **Notion**：「These updates are organized by page and by comment thread, so you can see all of the updates related to a specific page in one place.」并支持「Collapse notifications by page」。
- **Slack**：Threads 视图按 thread 聚合回复；Activity 是「a feed of all your recent messages and notifications」，靠 filter（Unreads / DMs / Mentions / Threads / …）切换，**不把同一消息在 Activity 里按对象合并**，因为它是事件流。
- **GitLab**：To-Do List 文档写「For other actions that create to-do items like assignments or review requests, you receive only one notification per action type, even if that action occurs multiple times in the same issue or merge request.」同时 17.8 起 @提及每次都建一条；并提供 Grouped 视图「group to-do items by the issue, merge request, or other item they relate to. Each group lists its to-do items and shows how many there are.」**既有按身份去重，也有保留多条 + 按对象分组**，是「混合」的典型。
- **Jira**：「For you」页 Recommended 按原因分 section，另有 Assigned to me / Worked on / Viewed 标签页；**同一 work item 可以出现在多个 section**，因为 section 是不同原因。
- **Quire**：通知可按 date / project / org / user 两级分组；博客写「Grouping also collapses a burst of activity on one task into a single line」。
- **Asana**：multi-homing 下同一 task 的状态、到期日全局唯一（论坛答复：「If it's the same task, it cannot both be complete and incomplete.」「each task can only have a single due date, regardless of how many projects it's multi-homed into」）；「Same task showing up multiple times」帖里，重复出现被当 bug 排查（最后查出是 recurring 生成了不同 id 的不同任务）。
- **ClickUp**：Tasks in Multiple Lists「Tasks in multiple Lists will sync across all Lists」「Task edits and comments are displayed in every List」。
- **incident.io**：分组可配置为时间窗 / 匹配属性 / AI 相似；组保留全部成员并可 Ungroup；属性分组的标题取第一条；每组上限 1000 条。
- **Android**：分组是「摘要 + 可展开的子通知」；官方特别写「If your notifications don't meet the preceding criteria, instead consider updating an existing notification with new information or creating a message-style notification to show multiple updates in the same conversation.」即**同一实体有新动态时优先更新已有通知**。
- **GetStream**：聚合 feed 的聚合格式按对象 id（`{{type}}_{{custom.activity_id}}`）分组；读回 `aggregated_activities` 里带 `activities`（最新若干条成员活动）、`activity_count`、`user_count`、`group`；博客示例 `groupBy: (a) => 'reacted:${a.object.type}:${a.object.id}'`，并强调「Filter first, then aggregate」「At scale, you don't do this in the browser. You do it server-side」。

## 2. 成熟术语与模式

| 术语 | 含义 | 业界谁在用 | 我们的对应 |
| --- | --- | --- | --- |
| **entity-based dedupe / identity-keyed dedupe**（按对象身份去重） | 用对象唯一标识（id / thread id）判断「是不是同一个东西」，同一个只留一条 | GitHub（thread）、Android（同实体优先更新已有通知）、Asana / ClickUp（同一 task 单一状态） | 同 `card:<id>` / 同 `session:<id>` 合成一条 |
| **deduplication vs grouping** | All Quiet 博客区分：「deduplication handles the "same alert, many times" problem. Grouping handles the "many alerts, same problem" problem.」去重是同一信号多次，分组是多个相关信号 | incident.io（alert group）、All Quiet | 我们是前者（同一对象重复引用），不是后者（多张相似卡） |
| **grouping vs merging**（分组 vs 合并） | 分组的成员还在（可展开、可撤销）；硬合并会改数据、丢成员 | Android（子通知可展开）、GitLab（Grouped 视图列成员并显示数量）、incident.io（可 Ungroup）、GetStream（保留 `activities` 数组） | **合并行、保留成员**（refs 全保留可展开），不做不可逆删除 |
| **entity resolution / record linkage** | Wikipedia：找出数据集中指向同一实体的记录；用于**没有唯一 id** 时的模糊匹配（名字、标题、字段相似） | 数据集成、CRM 去重 | 我们**不需要**它：卡与会话都有稳定 id；语义相似只做提示、不做自动合并 |
| **activity aggregation / aggregated feeds** | 把同一对象/同一类型的多条活动聚合成一条，带计数与成员列表 | GetStream（聚合键 + `activity_count` + `activities`） | 同一卡/会话的多条事项引用 → 一条事项 |
| **thread collapsing**（按线程折叠） | 同一 thread 的回复折叠成一条入口 | GitHub 通知按 thread、Slack Threads、Notion comment thread | 同一会话被多条事项引用 → 折叠成一条 |

**反例：故意让同一对象出现在多个视图里的**（有出处）：

- **Linear My Issues 的 4 个 tab**（assigned / created / subscribed / activity）：同一 issue 可同时出现在多个 tab，因为每个 tab 是不同视角，各自有入口与筛选。
- **Jira「For you」**：同一 work item 可同时出现在 Recommended 的多个 section（Reply to mentions / Reply to comments / Assigned to me）与 Worked on 标签页。
- **Slack**：同一消息可同时出现在 Activity 与 Threads 视图；Threads 是 Activity 的一个 filter。
- **GitHub**：同一 thread 同时存在于站内收件箱与邮件通道，且收件箱可按仓库/日期分组。

推断：这些反例成立的前提是**每个视图各自有独立入口、独立口径**（按原因、按通道、按时间）。我们的「最近事项」是**单一列表 + 三个状态位**，没有多 tab、没有按原因分的视图，所以不适用「按原因重复出现」，而是合并后把原因保留下来（R4）。

## 3. 我们的场景：业界做法提示的边界

### 3.1 同一对象在不同状态冲突时取哪个

- 有出处：GitHub「多 reason 只显示一个 label，按固定优先级，不按最近活动」；Asana / ClickUp 同一 task 只有一个权威状态（跨项目共享）；incident.io 可按「紧急度升高」才升级提醒，而不是每条都提醒。
- 本仓已有同向实现：`shared/items-overview.ts` 的 `pendingKind`「多个同时存在时取最要紧的一个：ask > plan > mount > dispatch」；`items-overview.ts:352-375` 的 `taken` 集合「一个会话只进一组」——`wait` / `active` 已收走的会话不再进 `done`，注释里明确写了以前「同一件事两行、一处说在做一处说做完了」的教训。
- 建议：沿用固定优先级 `wait > active > done`（R3），**不要**按最近活动选状态。合并后状态只有一个，原因全部保留。

### 3.2 原因 / 标签怎么保留

- 有出处：GitHub 多 reason 只显示一个 label，但仍可按 reason 过滤；GitLab Grouped 视图保留组内每条 to-do 并显示数量；Android 组摘要保留每个子通知的片段；incident.io 组保留成员列表。
- 建议：协议里保留 `reasons: string[]`（必有 + 显式空数组）；界面行上显示最紧急的一个，展开看全部。**不要**只留一个 reason 字段就丢掉其余（合并后用户看不出「它同时也在等你定口径」）。

### 3.3 摘要基于合并前还是合并后

- 有出处：GetStream「Filter first, then aggregate. If you aggregate first and filter after, you can end up with broken aggregates」；Quire「把同一 task 的一串活动折叠成一行」；incident.io 组标题来自组（属性分组取首条，AI 分组重写）。
- 建议：**基于合并后的事实**生成。先合并（状态 + 引用并集 + 原因并集），再把合并后的物料交给 `summarize`（phase-a 第 7 节）。缓存指纹用合并后成员的 `(id, updatedAt)` 排序集合；成员变化则指纹变化、重新生成。不要合并前两条各生成一句再拼：同一事实会说两遍，两句话的状态还可能互相矛盾。

### 3.4 去重放后端还是前端

- 有出处：GetStream 博客「At scale, you don't do this in the browser. You do it server-side」；本仓 `shared/items-overview.ts` 顶部注释「窗口与分组只在主进程算……渲染层拿到的是现成三组与算好的 `daysAgo`，别再自己按时间戳算一遍——两套口径迟早会给出两个数」。
- 建议：**主进程**（阶段 B 的 `items-overview` 出口）一次性合并完，渲染层只渲染；`badge` 也用合并后的条数，避免徽标与列表条数不一致。

### 3.5 有没有「可展开的重复项」而不是硬合并

- 有出处：Android 通知组（摘要 + 可展开子项）、GitLab Grouped 视图（组内列出成员并显示数量）、Notion 收件箱按 page 折叠、incident.io alert group（保留成员、可 Ungroup）、GetStream 聚合 feed（保留 `activities` 数组与 `activity_count`）。
- 建议：**合并的是行，不是事实**。合并后保留全部 `cards` / `sessions`（阶段 A 已有展开箭头显示关联卡/会话），并可加「由 N 条合并」的计数。若未来想更保守，也可以先做「同一对象的两条折叠成一组、组标题取最紧急、展开看两条」，但那需要给 `items` 加一层组结构；当前「合并行 + 成员可展开」已能达到同样效果且不改结构。

### 3.6 一个容易被忽略的边界：传递合并

- 推断：dup 情景里 `dup-a` 与 `dup-b` 共享 2 个对象（`card_req_7` 与 `sess_preview_1`），直接合并。若 A 与 B 共享一张卡、B 与 C 共享一个会话，按并查集会合成 A+B+C 一条。业界做法里，GetStream 的聚合键 + 时间窗、incident.io 的窗口 + 上限就是在防止这种链式过度合并。我们的对象数少（窗口 7 天、一张卡最多几个认领会话），建议直接取连通分量，但**只认 `card:<id>` / `session:<id>` 这两个强身份键**，不把 `claims`、标题、项目等弱关联算进去；如果将来发现分量过大（如 >3 条），再加展示上的「由 N 条合并」提示即可，不做拆分。

### 3.7 另一个边界：认领关系不算身份

- 卡上有 `claims[].sessionId`（认领这张卡的会话）。若把认领当身份键，一张卡和一个认领会话就会自动合并，可能把「同一会话顺带认领了多张卡」全拉成一条。**建议只按事项自身携带的 `cards[].id` / `sessions[].id` 合并**；认领关系是「关联」，不是「同一对象」。

## 4. 为什么这样做 / 考虑过哪些替代方案

### 4.1 为什么这样做

- **同一件事两行，用户看到矛盾**：阶段 A 的 `dup` mock 就是一条 `wait`（等你定口径）一条 `active`（已经在改），共享同一张卡和同一个会话。两行同时出现，用户不知道该看哪条，状态位也互相冲突。
- **对象身份是确定性的**：卡与会话都有稳定 id，`card:<id>` / `session:<id>` 的合并是纯函数、可重算、不依赖模型判断，符合本仓「只读聚合、不落盘」的口径。
- **本仓已有同向不变量**：`items-overview.ts` 的 `taken` 已保证「一个会话只进一组」；本文只是把它从「组间」推广到「事项间」。
- **合并行、保留成员**与业界主流一致（GitHub thread、Android 组、GitLab Grouped、incident.io、GetStream），既不丢信息，也不新增结构层。
- **摘要基于合并后**可以避免同一事实说两遍，也与 phase-a「复用 `compaction.summarize`、不另造抽象」兼容。

### 4.2 考虑过哪些替代方案

| 方案 | 否掉的原因 | 出处/依据 |
| --- | --- | --- |
| **不合并**（每条原样显示） | 同一对象两行、状态矛盾；Asana 论坛把同一任务重复出现当缺陷；GitHub 一条 thread 一条通知 | Asana 论坛、GitHub REST 文档 |
| **只删重复引用、保留两行** | 删完可能留下没有引用的空壳行；两行仍说同一件事、状态仍冲突 | 推断 |
| **按标题/语义相似合并** | 误合并风险高；业界都是「建议、人工确认」而非自动合并；incident.io 的 AI 分组也有窗口、上限、失败单独处理、可 Ungroup | Linear Similar Issues、GitHub Duplicate detection、incident.io |
| **保留两行、UI 折叠成组**（GitLab Grouped 式） | 效果等价，但我们的 `SentenceItem` 没有「组」这一层，加组要改协议结构；组内状态位仍冲突，仍需规则取最紧急 | GitLab To-Do List、推断 |
| **放前端合并** | 与「分组只在主进程算」冲突；两处口径迟早不一致；`badge` 也会算错 | `shared/items-overview.ts` 注释、GetStream 博客 |
| **给协议加可选字段**（如 `mergedFrom?`） | `shared/AGENTS.md`：协议字段加可选（`?`）就是放宽契约；新字段设为必有 + 显式默认值 | `shared/AGENTS.md` |

补充：**没有采用「按 action type 去重」**（GitLab 的做法：同一对象同一 action type 只留一条，@提及每次都建）。我们的 `reason` 只有状态位里的一个值，不是独立事件流；若按 action type 去重，`dup-a`（ask）与 `dup-b`（building）仍是两条，解决不了 dup 情景。所以按对象身份合并更直接。

### 4.3 与 phase-a 的关系

- phase-a 已定：一条事项可挂多张卡、串多个会话；三组退场为状态位；摘要复用 `compaction.summarize`。
- 本文补的是 phase-a 未定的那一半：**不同事项共享同一对象时怎么合**，以及合并后状态、原因、引用、摘要、徽标的口径。
- 阶段 B 扩 `shared/items-overview.ts` 时，新协议按本文 R1-R7 落；阶段 A 的 mock `dup` 情景保留，用来验收合并后只剩一条（`wait`、`ask`、引用并集含 `card_req_7` / `card_req_scope` / `sess_preview_1` / `sess_preview_5`）。

## 5. 后果是什么

- **换来了**：同一对象只出现一条事项，状态不再自相矛盾；合并规则是纯函数、可重算、可测；保留全部引用与原因，信息不丢；与业界主流（身份合并 + 成员可展开 + 不做语义合并）一致。
- **牺牲了**：合并后行数变少，用户可能觉得「怎么少了一条」；因此展开区要能看到全部关联卡/会话，必要时显示「由 N 条合并」。状态位只显示最紧急的一个，其余原因要在展开区或次级文案里可见。
- **留下的债**：并查集的传递合并可能把链式关联的事项并成一条（如 A-B 共享卡、B-C 共享会话）；先接受，等实际数据出现大分量再评估是否加拆分。语义合并明确不做，未来若做只能是建议卡，不进 `items:overview`。
- **需要注意**：合并后 `key` 要稳定可复现。建议用成员键排序后的确定性拼接（如 `merge:` + 排序后的成员 key 拼接），不要随机 id；成员变化时 key 变化、缓存与展开状态随之重置，这是可接受的（内容本来就变了）。

## 6. 怎么验证

阶段 B 落主进程后，按下面几条验（静态 + 单测 + 真机各一部分）：

1. **不变量**：输出里不存在同一个 `card:<id>` 或 `session:<id>` 出现在两条事项中（遍历 `items` 的 `cards[].id` / `sessions[].id` 去重计数）。
2. **`dup` 情景**：两条共享 `card_req_7` 与 `sess_preview_1` 的事项合并为一条：`state === 'wait'`、最紧急 reason 为 `ask`、`reasons` 含两条原因、`cards` 含 `card_req_7` 与 `card_req_scope`、`sessions` 含 `sess_preview_1` 与 `sess_preview_5`、`daysAgo` 取最小。
3. **幂等**：`mergeItems(items)` 连调两次结果逐字段一致（`AGENTS.md`「重复」边界：纯函数连调两次返回同一值）。
4. **徽标**：`badge === 合并后 state !== 'done' 的条数`，与列表条数一致。
5. **摘要**：传给 `summarize` 的物料是合并后的事实（同一事实只出现一次）；成员 `(id, updatedAt)` 变化时缓存指纹变化、重新生成。
6. **不做语义合并**：两张不同 id、标题相近的卡不合并；两条不同 id、同名会话不合并。
7. **静态**：合并逻辑只在主进程（`main/services/`）；渲染层 `items-sentence.ts` / `ItemsOverviewPane.tsx` 不出现按 id 去重的代码；新协议字段无 `?`（按 `shared/AGENTS.md`）。
8. **真机**：`dup` 场景下界面只出一行（展开可见全部引用）；`normal` / `long` 等既有场景不回归。

## 7. 来源与「有出处 / 推断」划分

### 7.1 有出处（官方文档 / 官方博客 / 官方论坛）

- GitHub：REST API notifications（「Notifications are returned as "threads"」）https://docs.github.com/en/rest/activity/notifications
- GitHub：About notifications（多 reason 按固定优先级、不按最近活动）https://docs.github.com/en/subscriptions-and-notifications/concepts/about-notifications
- GitHub：Configuring notifications（收件箱可按仓库或日期分组）https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications
- GitHub：Duplicate detection public preview（创建时非阻塞建议）https://github.com/orgs/community/discussions/199395
- Linear：Notifications 文档（通知按类别分组）https://linear.app/docs/notifications
- Linear：Inbox 文档（Priority 标签、显示分组）https://linear.app/docs/inbox
- Linear：My Issues 文档（4 个 tab、固定优先级排序）https://linear.app/docs/my-issues
- Linear：API Notification 接口（「The inbox can group several related notifications into one item」）https://studio.apollographql.com/public/Linear-API/variant/current/schema/reference/interfaces/Notification
- Linear：Similar Issues 博客（创建时建议相似 issue，不自动合并）https://linear.app/now/using-ai-to-detect-similar-issues
- Notion：Inbox & notifications（按 page 与 comment thread 组织、按 page 折叠）https://www.notion.com/help/updates-and-notifications
- Slack：Threads（Threads 视图聚合回复）https://slack.com/help/articles/115000769927-Use-threads-to-organize-discussions
- Slack：Activity 视图（平铺 feed + 过滤器）https://slack.com/help/articles/19693583638803-Get-your-work-done-from-the-Activity-view
- GitLab：To-Do List（同一 action type 去重、@提及每次新建、Grouped 视图按对象分组显示数量）https://docs.gitlab.com/user/todos/
- Jira：What is the "For you" page（Recommended 按原因分 section、Assigned to me / Worked on / Viewed 标签页）https://support.atlassian.com/jira-software-cloud/docs/what-is-the-for-you-page/
- Quire：Revamped Notifications（两级分组、同一 task 活动折叠成一行）https://quire.io/blog/p/quire-revamped-notifications.html
- Asana 论坛：multi-home 任务完成状态全局共享（「it cannot both be complete and incomplete」、单一 due date）https://forum.asana.com/t/can-you-have-a-task-in-multiple-projects-that-wont-complete-the-task-in-all-projects/798996
- Asana 论坛：同一 task 重复出现被当 bug 排查 https://forum.asana.com/t/same-task-showing-up-multiple-times/183746
- ClickUp：Tasks in Multiple Lists（跨 List 同步、home List）https://help.clickup.com/hc/en-us/articles/6309958824727-Tasks-in-Multiple-Lists
- incident.io：Alert grouping（时间窗 / 属性 / AI 相似分组、可 Ungroup、标题取首条、上限 1000）https://docs.incident.io/alerts/grouping-alerts
- Android：Create a group of notifications（摘要 + 可展开子通知；无单独价值时优先更新已有通知）https://developer.android.com/develop/ui/views/notifications/group
- GetStream：Aggregation 文档（聚合键、`activities` 数组、`activity_count`）https://getstream.io/activity-feeds/docs/php/aggregation/
- GetStream：Building an Activity Feed（`groupBy` 按对象 id、filter-then-aggregate、server-side）https://getstream.io/blog/build-activity-feed/
- All Quiet：Alert deduplication vs grouping（去重与分组之别、去重键太宽/太窄的取舍）https://allquiet.app/blog/automated-alert-deduplication-and-grouping-strategies
- Wikipedia：Record linkage / entity resolution（同一实体记录的匹配）https://en.wikipedia.org/wiki/Record_linkage

### 7.2 推断（我的判断，没有单一出处）

- 「我们只有一个列表、没有多 tab，所以不适用按原因重复出现」：由 Linear / Jira 反例推出。
- 「认领关系（`claims`）不算身份键」：基于避免过度合并的判断，业界没有直接对应。
- 「传递合并（并查集）在 7 天窗口、小数据量下可接受」：推断；业界用时间窗 + 上限防过度合并（incident.io 1000、GetStream group_size 默认 15/100）是间接支持。
- 「合并后 key 用成员键排序拼接」：本仓实现建议，无外部出处。
- 「`daysAgo` 取成员最小值」：本仓口径建议，无外部出处。
