# 看板 ↔ 会话融合方案 v2（2026-12-06）

> 状态：proposed（待用户对 A–G 拍板后落地）。上一版（谈性能/拆卡门槛）作废。
>
> **⚠ 方向已被部分取代（2026-12-10）**：本文设想「父卡 = 分类容器，子卡 = 归类到该类的需求」，
> 父卡仍在列里。后来的 [看板层级模型重构](../implemented/2026-12-10-board-hierarchy-redo.md)
> **对调了谁占列**——子卡占列、有状态流转、能结项；父卡降为不占列的归类。
> **术语映射**：文中「父卡」按现行术语是「归类」，「子卡」是「工作项」；正文保留当时的写法。
> 本文其余部分（对话与看板的同步机制、父子聚合复用会话内提议卡）仍有效，
> 但涉及「父卡推进到 building」「子卡跟随父卡 draft」的段落按新 note 为准。


## 背景与问题
用户反馈的「卡顿」= **流程不同步**：会话快一拍（AI 干活/写评论/挂提交很快），看板慢一拍（列不动、父卡不跟），用户只能自己跑去板里拖。**不是**渲染/写盘性能问题（Q6：先维持同步写盘，增量渲染低优先）。

卡片模型（用户定）：**父卡 = 分类容器，子卡 = 归类到该类的具体需求**，随时可加、不设拆卡门槛、不逐个确认（draft 沿用「子卡跟随父卡」）。上一版「拆卡门槛」作废。

## 核心机制（零新机制，复用会话内提议卡）
关键事实：会话内提议卡必须绑定一个 `tool_use` 才能显示（`chat-display.ts` 遍历 `tool_use` + 边车 `reqproposals` 重建）；而子卡状态只有 AI 能改（`board_child_state` 是唯一写入口，界面只读）。所以每次「子卡进度变化」必然发生在某一轮 AI 回合内。
→ 在 `runBoardChildState` 改状态成功后，顺手做「父卡聚合检测」，直接返回 `{ reqproposal: <reqadvance / reqcloseout 种子> }`；`agent-loop.ts` 登记边车，同一回合当场弹卡。卡型/渲染/写入全复用，不新造通道。

## 父子聚合规则
- 父卡由子卡触发，**只发生两种动作**：
  - ① 有子卡 `doing`/部分完成、父卡 < building → 弹「确认推进到实现中」（reqadvance）
  - ② 子卡全部 `done`/`dropped`（结算）→ 弹「确认结项」（reqcloseout，父卡须在 building；否则先推进）
- 父卡推进一次跳到目标档（clarify→building），`resolveAdvance` 用 confirmed 身份跨格允许（AI 才限一格）。
- 去重：`Map<parentId, 目标档>`，同目标档只弹一次；held 后不再自动弹，除非状态再变。

## 结项硬拦（Q3）
`closeoutCard` 与 `board_propose_closeout` 都加：有未结算子卡 → `invalid`「还有 N 张子卡未完成」。人拖结项 / 会话结项全拦。

## 锁 L1（确认即时成功）
`req-resolve` 拆两段：
- 段1（即时）：写 board（transaction）+ 只更新 `reqproposals[entry].status`，用窄锁 `proposalWriting`（不碰 busySessions）。
- 段2（延后）：改写 `messages.tool_result` + 落盘入 `pendingResultInject` 队列，空闲立即做、忙则下一轮 startTurn 前或本轮结束注入（用 historyLocked）。
- 效果：用户确认永远即时成功；代价：AI 当前轮暂看不到刚被确认。

## 待用户拍板（A–G）
| # | 取舍 | 推荐 |
|---|---|---|
| A | 弹卡实现路径 | ①工具 handler 内联出种子（零新机制） |
| B | 父卡推进步长 | ①一次跳目标档 |
| C | 父卡触发动作范围 | ①只「推进到实现中」+「确认结项」两件 |
| D | 结项卡需 AI 拟四组 | ①走 board_propose_closeout |
| E | 锁 | ①L1 拆两段 |
| F | 父卡出厂列 | ①保持待澄清、靠弹卡推进 |
| G | 写盘/渲染 | ①先维持同步（增量渲染后置） |

## 判据 / 改动文件
- 判据：父卡 clarify 时置一子卡 doing → 会话弹 1 张「确认推进到实现中」F 卡，确认后 `column==='building'`；全 done → 弹结项 G 卡；子卡未完成结项 → 拒；长回合期间点确认 → `ok:true`（不再 locked）；同目标档只弹 1 次。
- 改动：`main/services/tools.ts`（runBoardChildState 收尾 + runBoardProposeCloseout 校验）、`board-child.ts`（聚合纯函数）、`board-card.ts`（closeoutCard 硬拦）、`req-resolve.ts`+`chat-store.ts`+`chat-turns.ts`（锁 L1）、`renderer/.../BoardCardChildren.tsx`（聚合徽标，低优先）。全部二开自造，零上游冲突。

## 关联
- 已合入 dev：`171f1ed`（confirmDraft 原地转正/board_update/子卡随父卡）、`8f378a3`（通用当场弹卡/搜索显示 #/决策 tab）。
- 待做：本方案实施（待 A–G 拍板）、合并判断卡 W4 定位+UI 修复、存量回填 #3/#4/#10/#14（关 DevaPlus 后跑 backfill）。
