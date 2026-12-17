# Product

<!-- impeccable:product-schema 1 -->

## Platform

web（桌面 Electron 渲染层；本项目的使用场景是桌面窗口，不据此扩展移动端布局）

## Users

主要用户是每天在桌面端开发 Deva 的个人开发者。用户在处理需求、Bug、归类和会话留痕时打开看板，快速判断当前工作、推进质量阶段、查看完整记录，并在需要时回到对应会话。

## Product Purpose

Deva 看板把需求与 Bug 的质量阶段、归类关系和决策、提交、验收、动态、评论留痕放在同一条可追溯工作流里。成功标准是用户能从看板识别下一步、从卡片进入完整记录，并保留质量门和会话留痕语义。

## Positioning

看板把 AI 会话产生的工作项与人工确认、质量门、结项留痕连在一起；需求状态、归类关系和会话记录各自保持清晰边界。

## Operating Context

这是长期反复使用的桌面工作台。主路径包含查看四个质量阶段、搜索和筛选需求或 Bug、进入归类集合、查看需求详情、处理决策与质量留痕、查看归档，以及从归类添加已有或新建工作项。主窗口存在原生标题栏按钮避让区，渲染层不能覆盖它。

## Capabilities and Constraints

- 工作项四阶段顺序来自 `BOARD_COLUMN_ORDER`：`clarify`、`clarified`、`planned`、`building`。
- `cancel` 是旁路终点，不是工作阶段，不是回收站；取消入口独立呈现并保留重新打开语义。
- `cardType: 'category' | 'item'` 在创建时确定。归类不是需求，不占工作列，不拥有工作项状态、优先级、负责人、停滞、功能点、验收或结项语义。
- 归类进度只读 `categoryProgress()` 派生，整体进度不随工作项搜索或筛选结果改变，不自动写入 `closedAt`，不得称为归类结项。无工作项显示「未拆解」。
- 功能点是工作项内部清单，真值仍为 `card.features`。保留稳定 `id` 和逐条 `todo`、`done`、`dropped` 状态，`dropped` 必须先恢复后才能完成；本轮只改变前端组合，不迁移存储格式。
- 决策、提交、验收、动态、评论和结项质量门继续保留。结项仍由既有会话与质量门语义负责，界面不伪造通过结果。
- 第一阶段只改 `apps/desktop/src/renderer/` 内前端与 `dev-mock`，不改 `main`、`preload`、`shared`、协议、真实数据或存储格式，不新增依赖。
- 原生窗口按钮避让是物理约束：主头和详情容器必须保留现有右侧避让空间；窗口覆盖高度由主进程既有 `titleBarOverlay.height` 约束。
- 设计工作沿用现有主题、字体、语义 token、`.btn`、输入控件、分段控件、锚定浮层和 `Modal`，不建立第二套品牌或组件库。

## Evidence on Hand

产品事实依据：`notes/implemented/2026-12-10-board-hierarchy-redo.md`、`notes/implemented/2026-12-11-board-category-separation.md`。本文件只补充面向设计与界面实现的稳定产品事实；视觉与布局决定记录在对应 surface brief，不在 notes 中重复。

## Product Principles

- 工作项状态和归类关系必须能被分别理解。
- 质量门与留痕是工作流的一部分，视觉重排不能削弱它们。
- 先让用户看见和处理当前工作，再把完整记录放在可进入的阅读层。
- 前端 mock 先复刻真实行为边界，后端与协议在界面定稿前保持冻结。
