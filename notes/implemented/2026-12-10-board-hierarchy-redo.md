# 看板层级模型重构：子卡占列、父卡降为归类

> 术语说明：本文写于术语统一前，文中的「子卡」按现行术语是「工作项」，「父卡」是「归类」；正文保留当时原话，未逐词替换。

**结论**：看板的两层卡角色对调——**子卡（需求）占列、有状态流转、能结项；父卡降为「归类」，不占列、不结项、完成态由子卡派生**。功能点不是卡，是需求内部的清单项。

> 部分取代 [`proposed/2026-12-06-board-conversation-sync.md`](../proposed/2026-12-06-board-conversation-sync.md)
> 中「父卡 = 分类容器、子卡 = 归类到该类的需求」的方向——方向相同，**但对调了谁占列**：
> 那份 note 设想父卡仍在列里、子卡作为归属标签；本决定让子卡占列、父卡退出列。
> 旧 note 留在 `proposed/` 原地不动，两边互相链接。

> **后续修订（2026-12-11）**：本 note 的三条结论已被
> [`2026-12-11-board-category-separation.md`](2026-12-11-board-category-separation.md) **部分取代**——
> ①「有子卡的卡 = 归类」的派生判定（改成显式 `kind` 字段）；
> ②「新建归类不做入口，造假入口没意义」（改成创建时选类型）；
> ③ 归类带整套工作项字段这件事本身（状态 / 优先级 / 负责会话 / 停滞天数 / 功能点 / 验收 / 结项全部去掉）。
> **其余结论仍然有效**：子卡占列、归类不结项、进度由 `categoryProgress()` 派生、
> 左栏「归类在上、类型在下」、三层人工操作的唯一实现。本 note 正文保持原样，不随新决定改写。

## 为什么这样做

原设计是「父卡 = 需求，子卡 = 功能点」，用下来的问题是**看板上挤满非常小的需求**，很多需求实际做的是同一个页面的不同部分，各自占一张卡、各自走四列确认门，噪声大于信息。

用户原话：

> 「如果父卡是需求会导致看板出现一大堆非常小的需求，而且很多需求实际做的是同一个页面上的功能。」

对调之后，「归类」承担分组，真正的需求才占列、才有状态流转。这与业界主流一致：Jira 的 Epic 有独立 status 但不占看板列、Story 才占列；Azure DevOps 各层独立状态；GitHub 已停用 tasklist 改推 sub-issue。

**旧实现恰好是反的**，而且子卡在界面上只读（没有 `taskboard:child-state` 通道），导致「子卡当需求」根本跑不起来。

## 考虑过的替代方案

- **加第三层卡（功能点也做成卡）** —— 否掉。会掉进同一个「满屏小需求」的坑，只是下沉一层；且「结项必须有决策 + 提交 + 验收」套到「加个按钮」上无法执行。
- **自动写 `closedAt`（子卡全结算则归类自动关）** —— 否掉。子卡漏建会让归类假完成，且写盘会带来迁移格式与状态漂移两笔债。改用纯函数派生，与仓库既有风格一致（`blockNoteState`、`isBlockIdle`、`daysInColumn`、`featureProgress` 全是派生，没有一处往 `board.json` 写「算出来的状态」）。
- **功能点纯轻量、不强制升级为卡** —— 否掉。会让功能点变成绕过 `closeoutGate` 三项准入的后门——AI 把一切塞进清单勾一下就算完，结项门形同虚设。判据是：**条目需要独立提交 / 独立验收 / 独立决策任意一项，就必须建成需求卡**。

## 后果

**换来了**：看板上只剩真需求，归类承担分组；子卡有完整的四列流转与结项；功能点有了独立字段（`card.features`），不再寄生在描述正文的 `- [ ]` 里。

**牺牲了**：一次数据迁移（12 张子卡的 `column` 现在是从父卡继承的假值，要按 `childState` 反推重写，先行备份）；`childState` 与 `column` 两套状态短暂并存——`column` 是位置、`childState` 降级为派生（留给下一版删除）。

**留下的债**：
- `childState` 字段保留但不再写入，下一版删；`normalizeCard` 的白名单本次不动。
- 旧的「读描述正文 `- [ ]`」那套（`taskItems` / `toggleTaskItem` / `taskProgress`）在界面退场，但主进程的迁移工具（`taskItemsInDescription` / `migrateFeaturesIntoFields`）**保留**，等全库迁移完成后才能整段删。

**几个已定的边界**：
- 归类卡**不可拖、无推进/结项按钮**，`board_move` 对它返回 `invalid`。
- 子卡结项后从列里消失（`listCards` 过滤 `closedAt`），但 `categoryProgress` 用 `allCards()` 统计，保证归类完成态不会「突然完成」。
- 卡里还有未完成功能点时**软提醒不拦**——回执里点名「这 N 条功能点没结算」，因为功能点可以是「本轮不做的边角」，硬拦会与 `dropped` 语义冲突。
- 迁移时从没开始过的子卡（`pending`）**全落「待澄清」**，不跟父卡的列——直接落 `building` 会伪装成「已开工」，停滞天数也失真。

## 怎么验证

```bash
cd /e/deva

# ① 层级模型本身（纯 Node，不开浏览器）
node .deva/qa/check-board-hierarchy.cjs
# 期望：categoryProgress 四态（empty/active/done）、归类卡结项被拒、
#       子卡建卡缺省 clarify（不再继承父卡）、迁移幂等

# ② 界面渲染（esbuild + jsdom 离线渲染，不用 puppeteer）
node .deva/qa/check-board-category-view.cjs
# 期望：归类卡不出现在任何列里、左栏显示 N/M、
#       只有归类卡时显示归类视图而不是整板空态

# ③ 迁移确实生效
node -e "const b=require(process.env.HOME+'/.deva-plus/board.json');
  const kids=b.cards.filter(c=>c.parentId);
  console.log('子卡列分布:', kids.map(c=>c.column));"
# 期望：不再全部等于父卡的列
```

**反向验证**：把 `isCategory` 改成恒 `false`，`check-board-category-view` 必须变红（归类卡会重新出现在列里）。

## 补充：预览（dev-mock）必须复刻主进程的校验（2026-12-10 同卡补做）

「只做前端 + 假数据」的预览里，**mock 曾经比真后端宽松得多**——推列不校验 AI 一格、结项不跑准入、子卡没有写通道。后果不是「假数据不好看」，而是**界面上的按钮点下去没反应或直接报错**：`BoardPane` 调 `/taskboard:setColumn`、`/closeout` 时 mock 根本没实现，`childState` / 改 `parentId` 更是连 IPC 都没有。

现在 `dev-mock/bridge.ts` 里把这些写口补齐，并且**逐条照抄主进程的校验顺序与文案原文**（出处写在代码注释里）：

| mock 方法 | 对齐的真源 |
| --- | --- |
| `setColumn` / `setColumnWithNote` | `board-card.ts` 的 `applySetColumn`（非法列 / 已结项 / 回收站 / AI 一格 / AI 禁 cancel / 草稿跨列 / `enteredColumnAt` 只在列真变时刷新） |
| `closeout` | `board-card.ts` 的 `closeoutCard` + `board-child.ts` 的 `closeoutGate`（归类不结项 / 子卡未结算点名 / 留痕三项缺口） |
| `childState` | `board-child.ts` 的 `setChildState` + `setChildShelved`（非子卡 / 非法态 / 已搁置先解冻 / 幂等；搁置不动 `childState`） |
| `assignChild` | 改 `parentId` + `childOrder`（拒「自己名下有子卡」、拒挂到自己） |
| `runVerification` | `board-verify.ts` 的 `runVerification`（同 title = 重跑，旧的进 history） |

**为什么必须逐字对齐文案**：拒绝理由要能直接显示给用户（`BoardWriteResult.message`），mock 自造句子会让「预览里读到的提示」与「真机读到的提示」分叉，等于预览验了个假东西。同理 `reason` 只能用协议里的六个字面量，不能自造。

**`runVerification` 是预览专用的写口**：真机上验收只由 AI 在会话里调 `board_verify` 写，界面全程只读。mock 实现它不是因为界面要能写，而是**结项的留痕门要读它**——没有这条通道，预览里任何卡都结不了项，结项这条路根本演不出来。

**怎么验证**：`puppeteer` 连 `127.0.0.1:5173`，清 `localStorage['deva:board-mock:v12']` 后跑 48 + 11 + 6 条断言（本轮临时脚本用完即删，不入仓库）。本轮实测：推列逐步改列头计数、末列结项后 `list()` 里消失、归类 `N/M` 加一、子卡状态菜单四态、真实 `DragEvent` 拖进左栏归类项改 `parentId`、搁置不动 `childState`、每条操作后刷新状态仍在、所有拒绝路径显示真实 `message`。

**接真后端时要改的两处**（预览专用，非最终形态）：`childState` / `assignChild` 换成真 IPC；`runVerification` 收回只读（由会话工具覆盖同一个字段）。这两点在 `board-api.ts` 的 `boardWindowApi()` 上写了接法。

## 补充二：归类视图 = 过滤后的正常看板（2026-12-10 同日修订）

**上一版错了**：归类视图是「归类卡 + 一条 240px 竖列」，把 4 张需求塞进一列，主区右边 2/3 全空。用户原话：「归类后就没了列概念了吗？空白一片。」

**改成的形态**：归类视图 = **正常看板，只是把「不属于这个归类的卡」过滤掉**。落地方式是**复用而非另造**：

- 列容器直接用 `.bd__cols`，列直接渲染 `BoardColumnView`，只换数据源（`kids` 按 `column` 分桶）。
  列头、计数、空态、列内滚动、拖放高亮全部复用，删掉了自造的 `.bd__catcol` / `.bd__catcolhd`。
- 归类卡与四列**上下两行**，不是左右并排。并排试过：卡吃掉 240px + 列距后，
  1400 窗口下连 160px 的列宽下限都装不下，被迫横向滚动（实测内容 848 装进 768）。
- 实测四列宽度与正常看板**逐宽度一致**（900/1100 → 160 + 横向滚动；1400 → 194；1600 → 234）。

**顺手修掉的一个真缺陷**：`BoardCategoryView` 把 `onCloseout` 收进 `...actions`，
而 `BoardPane` 只给四列视图传了它 → **归类视图里末列的子卡没有「结项」入口**。
现在归类视图也传，列级判据（`isLastColumn`）放在组件里做，避免「待澄清的卡也长出结项」。

**拖放的连带改动**：归类视图里拖到某一列上，除了改 `parentId` 还要把列改过去
（`assignToCategory(cardId, parentId, column)`）——只改归属会让卡留在原列，
在当前列里看不到它，像没成功。

**左栏归类项的画法**（同轮用户反馈「样式不好看」）：照同一栏已验收过的分段选项
（`.cf-seg__opt`：24px 高、选中 `--bg-elevated` + `--shadow`、字号 12px）重写，
序号与标题之间 4px、标题与 `N/M` 之间 8px，标题单行省略。行高从 26/折行改成 24px 单行。

## 补充三：头卡改通栏标题条、左栏归类组直接复用分段控件（2026-12-10 同日修订）

**用户的两次原话**：「这里有点奇怪，优化视觉设计」（圈了两处）、「左侧归类的样式风格可以抄上面筛选的」。
两条都是**照既有实现走，不另造一套**，与前两轮同一个失败模式（每次都是我自造了一套平行样式）。

### 头卡 → 通栏标题条

第二版把归类本身画成一张真卡（240px）放在左上角，右边一大片空白、四列还被挤到下方。
现在换成一行标题条：`#N` + 标题（单行省略、`title` 兜全文）+ `N/M`，底边一条 `--border` 分隔线，
四列紧贴其下。左右内距取 `--space-3`，与 `.bd__cols` 的 padding 同值，标题 `#N` 正好落在第一列左缘上方。

- 组件里 `isCategoryCard` / `categoryKidsCount` 两个 prop 随之删除——它们只服务那张头卡，
  连带 `bd__catkids`（「下有 N 张子卡」标记）与 `action` 里那条 `isCategoryCard ? null` 分支一起清掉。
- 标题条可点 = 回全部列（`BoardCategoryView` 新增 `onExit`，`BoardPane` 传 `setCategoryId(null)`）。

### 左栏归类组 → 复用 `.cf-seg` / `.cf-seg__opt`

删掉自造的 `.bd__catitem` 一整套（行高、内距、底色、选中态都是自己定的），改成：
组骨架 `.bd__filtergroup`、控件外壳 `.cf-seg.bd__segfull`、选项 `.cf-seg__opt`——
**三样都是上面「停滞 / 缺失 / 草稿」正在用的类**。只加一个修饰类 `.bd__catseg`
把选项排布从「横排等宽」改成「竖向整行」，颜色/圆角/字号/悬停/选中态**一个都不重写**。

实测各项与筛选组逐项相同：外壳 `--bg-inset` + 1px `--border` + 8px 圆角 + 2px 内距；
选项 24px 高 / 12px 字 / 6px 圆角；未选中 `transparent` + `--fg-muted` + 400；
选中 `--bg-elevated` + `--fg` + 600 + `--shadow`；左右边缘 68–343 逐像素对齐。

**一个必须收回的继承**：`.cf-seg.bd__segfull > .cf-seg__opt` 给了 `flex: 1`（横排等比等分），
竖排时它会让每项按容器剩余高度伸缩、条目一多就被压扁，`bd__catsegopt` 里必须写回 `flex: none`。

**图标槽位固定**：不随选中换图标。上一版选中时换成 `ChevronLeft`，两条并排看着像两个不同的东西，
而且语义还从「归类」变成了「返回」。

**省略号偏早的真因**：上一版把 `#9 ` 塞在标题 span 里，标题可用宽度被序号吃掉约 20px。
现在序号自己占一格（`flex: none`），标题拿全部剩余宽度。实测 269px 行内：
图标 12 + 序号 13.6 + 进度 24.2 + 间距，标题得 179–185px；超长标题 `scrollWidth 408 > clientWidth 179` 确实截断。

### 遗留（未改，等用户拍板）

**面包屑与标题条重复**：`bd__crumb` 本来就画了 `#95 标题 0/4`（点击进详情），标题条又画了一遍同样的三样。
两者信息完全重合，只差一个「可点进详情」。要留哪个、还是把面包屑的标题部分去掉只留返回，属结构决定，没擅自改。

## 补充四：进度收编到唯一实现、面包屑只留返回（2026-12-10 同日修订）

### 一个真 bug：同一个 `N/M` 两套算法

标题条自己写了一套 `kids.filter(k => k.closedAt).length`。但**归类完成态是纯函数派生的**
（`categoryProgress()` 看子卡的 `childState`，`board-shared.ts:135`），`closedAt` 永远是空的，
于是标题条必然算出 `0/4`，而左栏同一个数字是 `1/4`。

**教训**：一个数在两处显示，就必须只有一份算法。写新 UI 时看到「这里要显示个计数」，
先 grep 一遍有没有现成函数，别顺手现算——`grep -n "closedAt).length"` / `grep -n "categoryProgress"`
是这次实际用的判据。

现在标题条 `const progress = categoryProgress(kids)` 后直接读 `settled/total`；
全仓 `categoryProgress` 只剩左栏（`BoardPane:1187`）与标题条两处调用，**没有第二份算法**。
（`BoardCardChildren` / `BoardCardFeatures` 里的 `settled` 是子卡行与功能点的进度，不是归类进度，未动。）

### 面包屑只留返回（用户拍板）

> 「面包屑只留返回，标题交给标题条」

面包屑去掉 `#N`、标题、`N/M`，只留「‹ 全部列」。`.bd__crumbtitle` / `.bd__crumbprog` 两条样式随之删除。
面包屑**只在归类视图渲染**（全仓仅 `BoardPane:1212` 一处），所以不需要留兼容分支；
全部列视图本来就没有面包屑，实测未受影响。

**进度是活的**：`kids` 变了 `categoryProgress` 就重算，实测改子卡状态后标题条 `1/4 → 2/4` 与左栏同步变化，
不需要刷新页面、也不需要在 `setKidState` 里手工更新计数。

## 补充五：左栏顺序「归类在上、类型在下」，归一化的三层人工操作（mock）

### 排序依据：归类是导航，类型是筛选

左栏原来是 项目 → 需求/Bug → 停滞 → 缺失 → 草稿 → 归类，等于把「看什么类型」放在主位。
用户问「业界推荐哪种，我们现在是以需求、bug 为主」，查过之后确认**应该反过来**：

- Linear：Project / Cycle 是左侧导航，`type:bug` 是叠加的 filter
- GitHub Projects：group by 是主体，`is:bug` 是 filter
- Jira：Epic 是归属容器，Issue Type 是筛选

所以改成 项目 → **归类** → 需求/Bug → 停滞 → 缺失 → 草稿。需求/Bug 从「和项目同一行」
搬到自己一行、铺满宽度（`cf-seg bd__segfull`，与停滞/缺失/草稿同一套），`.bd__seg` 那条
紧凑版样式只留给「最早/最新」排序用。

**为什么不是把归类挪到滚动区外面**：归类会越来越多，它必须和筛选一起滚；
项目与归档入口一上一下固定，中间整块掏给滚动的导航 + 筛选。

### 「谁是归类」的判定底集换成「只按项目过滤」

`categories` 原来从 `mine` 算（已按 kind / 草稿开关过滤），有两个真 bug：

1. **搜索时归类降级成需求卡**：搜一张归类的标题，它的子卡不命中筛选 → `isCategory` 判 false →
   那张归类当场变成普通需求卡出现在列里。
2. **切到 Bug 时归类消失**：名下只有需求的归类从 `mine` 里被 kind 滤掉 → 左栏整项不见。

「有子卡」是**结构事实**，不该随「看什么类型 / 搜什么词 / 草稿开关」变。所以判定底集是
`projectCards`（只按项目过滤）。仍然不能直接用 `cards`（全项目）：一张卡只要有别的项目下的
子卡就会被误判成归类。左栏 `N/M` 也从同一份底集算，切类型时数字不跳。

**由此带出的状态**：当前类型下一张子卡都没有的归类仍是**可点**的，只把整条压到 `opacity: .45`。
不做成禁用——分面搜索「别让用户进空结果」是针对**筛选项**的规矩，归类是**导航项**，
导航项点不动比空态更让人困惑。点进去的空态文案分两句：
`categoryKindEmpty`（这个类型下没有）vs `categoryEmpty`（筛掉了）。

### 三层人工操作的唯一实现

新建归类**不做**入口（归类是「有子卡」派生出来的，空归类不显示，造假入口没意义）。其余三个：

| 动作 | 入口 | 实现 |
| --- | --- | --- |
| 移出归类 | 卡面 ⋯ 菜单「移出归类」（仅子卡有）、详情页归属行 `×` | `assignChild({ cardId, parentId: null })`，清 `parentId/childOrder/childState/shelvedAt`，**`draft` 不动** |
| 解散归类 | 左栏归类项 hover `⋯` → 菜单 | 循环 `assignChild(parentId:null)`，归类卡本身留成普通需求 |
| 删除保护 | mock `remove` | 有子卡即拒（`invalid` + 「先移走这些项，或解散归类」） |

删除保护不是洁癖：删掉归类会让子卡的 `parentId` 指向回收站里的卡，那些卡**既不在左栏归类组、
也不在列里**（它是子卡、而归类不渲染）= 界面上根本不存在的孤儿，只能导出 JSON 才看得见。

`assignChild` 还加了一条：**目标归类是草稿时拒绝**（「先确认它再往里挂」）。子卡的 `draft`
跟随父卡（`board-card.ts:188`），挂进草稿归类会跟着变草稿、从列里消失；而草稿转正是人的动作
（`confirmDraft`），不能借挂一张卡绕过。

**换列侧不需要新代码**：mock 的 `applyColumnMove` 早就有 `hasChildren` 拒绝（`bridge.ts:502`），
归类本来就进不了列，只是之前没人验证过这条。

## 已检查

已检查 `proposed/` 与 `implemented/` 中的同主题 note：

- **部分取代** `proposed/2026-12-06-board-conversation-sync.md`（见开头链接，方向同、占列者反）
- `implemented/2026-12-05-closeout-inline-card.md` / `implemented/2026-12-05-closeout-knowledge-reflow.md` **不受影响**——结项链路本身不变，只是准入条件里「父卡豁免」改成「归类卡不结项」
- `implemented/2026-11-23-worktree-root-custom.md` 等 worktree 系列与本决定无关