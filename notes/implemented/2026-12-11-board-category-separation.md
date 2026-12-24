# 看板：归类与需求分家，改用显式 `cardType`

> 术语说明：本文写于术语统一前，文中的「子卡」按现行术语是「工作项」，「父卡」是「归类」；正文保留当时原话，未逐词替换。
>
> 部分被 [`2026-12-24-board-category-release-incomplete.md`](2026-12-24-board-category-release-incomplete.md) 取代：下文「归类不能结项」一条已过时（归类现在可以结项），结项后的规则见该 note；其余结论仍有效。

**结论**：归类和需求是**两种对象**，身份由显式字段 `cardType: 'category' | 'item'` 决定，创建时定、之后不随数据变。归类不再带工作项字段（状态列 / 优先级 / 负责会话 / 停滞天数 / 功能点 / 验收 / 结项），只保留描述、标签、里程碑、决策、动态、评论与子卡进度。**不做「需求 → 归类」转换。**

> 部分取代 [`2026-12-10-board-hierarchy-redo.md`](2026-12-10-board-hierarchy-redo.md)：改掉其中三条——
> ①「有子卡的卡 = 归类」的派生判定（改成显式字段）；②「新建归类不做入口，造假入口没意义」（改成创建时选类型）；
> ③ 归类带整套工作项字段这件事本身（去掉）。
> 那份 note 的其余结论**仍然有效**：子卡占列、归类不结项、进度由 `categoryProgress()` 派生、
> 左栏「归类在上、类型在下」、三层人工操作的唯一实现。旧 note 留在原地不动，两边互相链接。

## 为什么这样做

派生式身份会**漂移**：`isCategory` 是 `allCards.some(c => c.parentId === card.id)`，于是同一个对象
今天没子卡就进列当普通卡，明天挂了子卡就出列变左栏的归类。用户在 5173 上看出来的现象是
「普通卡跟归类混杂在一起了」。

代码里已经在为这个漂移打补丁——`board-shared.ts:96` 的注释写着「废弃的子卡也算『有子卡』，
判成叶子会让同一张卡一会儿是归类一会儿是需求」。**补丁本身承认了漂移存在**，只是让它少发生。

三个更硬的表现：

1. 归类的最后一张子卡被移走或删掉 → 它当场从左栏消失、跳回列里。用户正看着那个归类视图，界面自己跳走。
2. 它变归类之前的那个 `column` 一直留在数据里。变回普通卡时，它就回到那个旧列，像自己跑回来了。
3. 普通卡能「变成」归类，反过来只能靠删光子卡，而且没有任何界面提示在做这件事。

用户的原话把问题说到了底：

> 「归类我认为应该是独立的，比如说这些需求都属于这一类，因为需求卡片可能有多个，全部组合起来才形成完整的功能模块。」

### 业界调研（2026-12-11，8 个工具一手文档）

**8 个工具里 0 个用「有无子项」决定对象身份。** 要么是独立实体，要么带显式类型字段。

| 工具 | 容器 | 怎么区分 |
| --- | --- | --- |
| Linear | Project | 独立对象，编号 `P-TEAM-123`（Issue 是 `TEAM-123`） |
| Jira | Epic | **显式 `issuetype`（现称 work type）** |
| ClickUp | Space/Folder/List | 位置层级 + 任务类型 `custom_item_id` |
| Monday | Group / Subitem | 位置 + **显式 Convert 动作** |
| Asana | Project / Section | 三个独立资源类型 |
| GitHub | Project | 独立页面；Issue 另有 issue type |
| Notion | database | API 的 `object` 判别 + 显式 "Turn into" |
| Shortcut | Epic | `story_type` 字段 + Epic 是另一个资源 |

最硬的一句来自 Jira 官方文档（[What are work types?](https://support.atlassian.com/jira-cloud-administration/docs/what-are-issue-types/)）：

> the parent and child relationship isn't limited to specific work types. Rather, **any work type can be both a parent and a child work item**

即「有子卡」在主流模型里是**关系**，不是**类型**。我们把关系当类型用，就是混杂的根因。

另外两条一致：**容器一律不进工作项列表 / 看板列**；容器要么自有全套字段，要么压根没有字段，
没有一家让容器继承子项字段（monday 明写复制父列「does not create a sync」）。

一条值得记的警示：Jira 的 Epic 有**两个状态**——`Status`（工作流）与 `Epic Status`（面板上的 Done），
文档明说两者不是一回事。这是「同一对象承担两种语义」不得不做的分裂。我们的归类**不要**重演它：
归类没有工作流状态，完成只由子卡汇总得出。

## 考虑过的替代方案

- **拆成两张表（独立实体，Linear 路线）** —— 否掉。两类对象共享大半字段（标题、描述、标签、决策、
  动态、评论），拆开要维护两套详情页、两套 IPC、两套创建流程。Jira / ClickUp 走的也是
  「同实体 + 显式字段」，前提是**靠字段守住语义**，而这点恰好是我们缺的。
- **保持派生，只把 `N/M` 和列位置改成缓存的快照** —— 否掉。缓存只是把漂移从「即时」延后成
  「下次刷新」，身份照样随子卡数量变，而且多出一份要同步的数据。
- **给归类保留状态列，只是不进列** —— 否掉。那是 Jira 的 `Status` vs `Epic Status` 双状态困境，
  用户已经指出「一个功能模块不该有『方案确认』这种状态」。
- **做双向转换（需求 ↔ 归类）** —— 否掉。Linear / Asana / GitHub 都是单向甚至不给；
  我们也没有存量要搬。用户在 2026-12-11 明确选「不做，创建时定死」。
- **字段名用 `kind`** —— 否掉，撞车。`BoardCard.kind` 早就存在（`board-protocol.ts:728`，
  `BoardKind = 'req' | 'bug'`，表示属于**需求板还是 Bug 板**），`board-normalize.ts` 的白名单
  与 `normalizeCard` 都在用它。把板属字段改名成 `board` 腾出 `kind` 更贴语义，但要动
  `main` / `renderer` / `mobile` / `preload` 约 15 处，与本轮「只碰两个文件」冲突。
  这笔命名债留到接主进程、`isCategory` 收编时一起做，现在改会把两件事混在一起。
- **新字段的字面量用 `'req'`** —— 否掉。`kind: 'req'` 的意思是「需求板（不是 Bug 板）」，
  若新字段又用 `cardType: 'req'` 表示「工作项（不是归类）」，同一个字符串在两个字面量里
  指两件事：一张卡可以是 `kind: 'req'` + `cardType: 'item'`（需求板上的工作项），
  也可以是 `kind: 'bug'` + `cardType: 'item'`（Bug 板上的工作项，它照样是工作项）。
  编译器不会报，review 时会读错。所以工作项用 `'item'`。

## 后果

**换来了**：归类身份稳定——子卡清空不会让它掉回列里；归类不再顶着状态、优先级、负责会话、
停滞天数这些它不该有的东西；「普通卡变成归类」不再是数据副作用，而是创建时的一个选择。

**牺牲了**：归类的表达力被砍——它不能推进、不能结项、不能有功能点与验收。这些恰好都该由子卡承担。

**留下的债**：
- `cardType` 在前端阶段**是可选字段**（`cardType?: 'category' | 'item'`）。接主进程时改成必有，并补上
  `BoardCard` 的所有构造点。不设成必有是因为 `main/` 侧构造点还没动，而交互面定稿前不动后端
  （见项目记忆里的既定顺序）。
- mock 里已有的归类卡（`#7` 等）要补 `cardType: 'category'`，其余补 `'item'`。
- 「新建归类」的入口是全新的，`BoardPane` 的新建流程要能带类型；`preload` 的建卡方法没有
  `cardType` 参数位，前端阶段先建完再补字段，接主进程时一次带上。

**几个已定的边界**：
- 归类的完成 = 子卡全部结算（`categoryProgress`），**只显示、不自动结项**。照 Jira：
  epic 改 Done 时「none of the epic's work items will be affected」。
- 「有 N 张子卡」降级为展示信息（类比 GitHub 的 `Sub-issue progress` 字段：只显示、只用于筛选），
  **不参与身份判定**。
- 不做需求 ↔ 归类的转换。创建时定死。
- 归类保留的页签：描述、标签、里程碑、决策、动态、评论。去掉：功能点、提交、验收。
  （提交去掉的理由：子卡各自有提交，模块级再列一遍是重复。）

## 怎么验证

```bash
cd /e/deva

# ① 类型判定（纯 Node）
node .deva/qa/check-board-hierarchy.cjs
# 期望：cardType==='category' 的卡不出现在任何列里；
#       把一张归类卡的最后一张子卡移走，它仍在左栏归类组、不进列

# ② 界面渲染（esbuild + jsdom）
node .deva/qa/check-board-category-view.cjs
# 期望：归类详情页不出现状态/优先级/负责/停滞/功能点/验收/结项；
#       出现描述/标签/里程碑/决策/动态/评论
```

**反向验证**：把 `isCategory` 改回「有无子卡」，上面两条必须变红（移走最后一张子卡后归类掉回列里）。

## 已检查

已检查 `proposed/` 与 `implemented/` 中的同主题 note：

- **部分取代** `implemented/2026-12-10-board-hierarchy-redo.md`（见开头链接，改了三条，其余仍有效）
- `proposed/2026-12-06-board-conversation-sync.md` **不受影响**——那份讲的是会话与看板的双向同步
- `implemented/2026-12-05-closeout-inline-card.md` / `implemented/2026-12-05-closeout-knowledge-reflow.md`
  **不受影响**——结项链路不变，归类本来就不结项
