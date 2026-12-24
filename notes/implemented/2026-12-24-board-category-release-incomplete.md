# 归类状态派生与发版完整性：未完成归类列清单、搁置不阻塞、已结项归类不进清单且拒改子卡

**结论**（#150，2026-12-24 定稿）：

1. **归类状态不落盘**：`categoryStatus(kids, opts?)`（`shared/board-shared-logic.ts`）从工作项实时派生，分 `empty` / `backlog` / `in-progress` / `done` / `closed` 五个阶段（`closed` 由归类自己的 `closedAt` 给，不由子卡推）。
2. **搁置不算结算、但不阻塞发版**：`isChildSettled` 只认 `done` / `dropped`（搁置的工作项在结项门里仍算没做完）；发版完整性另用 `isOpenChild`（未结算且未搁置），搁置单独计 `shelved` 不算 `open`。
3. **发版完整性只列清单、不硬阻止**：`ReleaseSummary.incomplete[]` 只列「本次涉及」的归类（有提交 / 本次新建 / 有 `doing` 工作项）；已结项、回收站里的归类不进；`incomplete` 非空时在变更汇总顶部警示、并要求用户确认 / 豁免后才继续发版。
4. **父子互锁**：归类已结项后，其下工作项的状态 / 搁置 / 归属改动一律拒绝，文案「所属归类 #N「…」已结项，不能再改这张工作项（M）；要改先重开归类」。
5. 判定与文案只留一份：`isOpenChild` 是 open 的唯一谓词（`openChildren = liveChildren(...).filter(isOpenChild)`，`categoryStatus` 的 open 计数与 `release-summary` 共用）；`closedParentMessage` 是互锁文案与谓词（`isClosedCard`）的唯一来源，主进程 `board-child.ts` 与 `dev-mock/bridge.ts` 都调它。

> 部分取代 [`2026-12-11-board-category-separation.md`](2026-12-11-board-category-separation.md)：改掉其中「归类不能结项」那一条——归类可以结项（结项门对归类豁免结项条件），本 note 补记结项之后的规则（已结项归类不进清单、其下工作项不得改写）。
> 那份 note 的其余结论**仍有效**（显式 `cardType`、归类是容器、进度由子卡派生、只显示不自动结项）。旧 note 留在原地，两边互相链接。

## 为什么这样做

发版 `v0.1.18-plus.6` 时暴露的缺口：归类 #120「手机端远程操作」下的工作项 #121 / #124 / #126 / #127 仍未完成，但**发版汇总没有任何提示**。归类是纯容器、不进列（见 [2026-12-11](2026-12-11-board-category-separation.md)），与子卡唯一的联动原本只在归类结项时；而 `computeReleaseSummary` 只收「本次有提交 / 新建」的卡，一个没有任何提交、还没开工的归类根本进不了清单——发版一路绿灯，把一个没做完的模块带了出去。

用户拍板的口径里，「不硬阻止」是关键边界：AI 发的版本人还没看过，清单的作用是**把人该知道的摆到眼前**，而不是替人做决定；真正发不发由人确认 / 豁免。相应地，「搁置」这个语义要分两处说话：搁置的工作项没做完，所以**结项门仍不放行**（归类带着搁置工作项不许结项）；但用户已经表达过「这个先不做」，所以**发版完整性不把它算阻塞**，只单独计数。

「不落盘」是另一条硬约束。归类的状态若写进字段，就要在子卡每次改状态 / 挂入 / 摘出 / 建卡 / 删卡时同步维护，漏一处就出现「归类显示已完成、里面还有两张 doing」。从子卡实时派生没有这份同步面，也就没有漂移。

## 考虑过的替代方案

- **归类状态落盘（`stage` 字段），子卡变化时回刷** —— 否掉。要同步的点至少有六个写入口，任何一个漏刷都让状态与事实对不上；而派生只是每次读时算一遍，纯函数、无状态可漂移。
- **发版完整性检查硬阻止发版（不列清单、直接拒绝出包）** —— 否掉。发版前本来就有人工确认这一道；硬阻止会把「归类里有一张已决定不做的旧工作项没标 dropped」变成发不了版，且没有豁免出口。用户明确要求「列出清单并停下让用户确认 / 豁免，不硬阻止」。
- **发版完整性只看本次有提交的归类** —— 否掉。这正是暴露出来的缺口：没提交、没开工的归类恰恰最该提醒（#120 就是这样漏掉的）。改成「本次有提交 / 本次新建 / 有 doing 工作项」三种触发。
- **搁置也当阻塞（与结项门同口径）** —— 否掉。用户把工作项搁置就是「这个版本不做」，再让它阻塞发版等于让搁置没有意义；只记 `shelved` 计数供人看。
- **归类表另建一份汇总数据供发版检查** —— 否掉。一份数据两处来源又会漂移；直接在 `release-summary.ts` 读同一份 `allCards()` 现算。

## 后果

**换来了**：

- 发版前能看到「哪些归类还没做完、里面哪几张没结算」，用户确认或豁免后才继续（`docs/development-branches.md` 发版步骤第 0 步）。
- 归类状态随时反映子卡事实，没有需要维护的冗余字段。
- 已结项归类下的工作项写不动，已结项的归类不会和它名下的事实对不上。

**牺牲了**：

- 每次读归类状态 / 发版汇总都要现算子卡，不能直接读一个字段（这类计算都是纯函数，代价可接受）。
- 归类状态的判定分散在两个函数里（`isChildSettled` 与 `isOpenChild`），读代码时要记清：结项门用前者、发版完整性与展示用后者。

**留下的债**：

- `notes/implemented/2026-12-11-board-category-separation.md` 里「归类不能结项」一句已过时（本次只补链接、不改旧文）。
- 「本次涉及」的触发条件仍是三个启发式（提交 / 新建 / doing），没有按归类维度手动勾选 inclusions。

## 怎么验证

```bash
cd /e/deva

# ① 数据层：categoryStatus 规则矩阵 + incomplete 聚合（只查涉及归类、搁置不阻塞、已结项/回收站不进、parentSeq）
node .deva/qa/check-113-release-summary.cjs
# 期望：70 PASS / 0 FAIL

# 反向注入：必须真红
node .deva/qa/check-113-release-summary.cjs --break=shelved-blocks         # 搁置不再被排除 → 阻塞类断言红（63/7）
node .deva/qa/check-113-release-summary.cjs --break=discarded-incomplete  # 回收站归类不再排除 → I18 红（68/2）
node .deva/qa/check-113-release-summary.cjs --break=no-incomplete         # incomplete 恒空 → incomplete 断言红
node .deva/qa/check-113-release-summary.cjs --break=all-categories         # 所有归类都当涉及 → 「未涉及 backlog 不误报」红

# ② 父子互锁 + 端到端（真 git 区间 + 真 board.json）：归类已结项 → setChildState / setChildShelved / assignChild 拒绝
node .deva/qa/check-150-board-link.cjs
# 期望：25 PASS / 0 FAIL
node .deva/qa/check-150-board-link.cjs --break=no-closed-lock
# 期望：L1 / L2 / L3 变红（互锁失效）

# ③ 界面：变更汇总顶部警示 + 未完成归类段 + 所属归类副文 + 侧栏归类状态副文
node .deva/qa/check-150-release-ui.cjs
```

**怎么确认单一判定不会分叉**：`shared/board-gates.ts` 的 `openChildren` 只有一行 `liveChildren(parentId, cards).filter(isOpenChild)`；`categoryStatus` 的 `open` 计数同样走 `isOpenChild`。`closedParentMessage` 同理由 `board-child.ts` 与 `dev-mock/bridge.ts` 共用，谓词 `isClosedCard` 也是 `board-store.ts` 的 `isClosed` 的本体。

## 已检查

已检查 `proposed/` 与 `implemented/` 中的同主题 note：

- **部分取代** `implemented/2026-12-11-board-category-separation.md` 的「归类不能结项」一条（见开头链接，其余仍有效）
- `implemented/2026-12-10-board-hierarchy-redo.md` **不受影响**——它是 [归类与需求分家](2026-12-11-board-category-separation.md) 的前身，已被后者部分取代
- `proposed/2026-12-06-board-conversation-sync.md` **不受影响**——讲会话与看板的双向同步
- `implemented/2026-12-05-closeout-inline-card.md` **不受影响**——结项链路不变；归类结项豁免结项条件（`closeoutGate`）是本次互锁的前提
