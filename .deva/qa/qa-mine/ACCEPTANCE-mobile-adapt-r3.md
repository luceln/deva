# 手机端二开界面视觉重做 · 第三轮独立验收（提交 1ed4de5）

结论：**不通过**（上一轮 4 项必改 + 底缝已修，但重做引入了 6 个回归/遗留问题，其中功能点勾选框 44px 绿块与看板标题丢掉 2 行省略是用户核心不满的直接回归）

- 范围：`apps/desktop/src/mobile/`（`mobile-extra.css` 1498 行、`board-card.tsx`、`board.tsx`、`board-card-logs.tsx`）
- 环境：`http://127.0.0.1:5174/?mock=1`，390×844 主测、360×640 抽验，puppeteer touch tap；截图/脚本在 `.loop/ac12/`
- 只验证未改代码

## 一、上一轮未通过项复验

| 项 | 结果 | 实测证据 |
| --- | --- | --- |
| 长标签 `+N` 不被挤出、可点 | 通过（390/360） | `bcard__tagmorebtn` 44×44 @[134,178]，`elementFromPoint` 命中自身；点后 `aria-expanded` 展开 `.bcard__tags`（358/358 无溢出），按钮变「收起」；注入 3 个 20 字标签后 flow 280/280（390）、250/250（360），docSW=vw |
| 同屏 ≤1 个可用填充主按钮 | 通过 | 18 屏×2 档逐屏统计 `.btn--primary` 可见且 after-bg 为实色：仅 03-会话1-停靠区底 `确认选中 (2)` 114×44、04-会话2-计划卡 `批准并执行` 93×44 各 1 个；其余 16 屏 0 个；问卡「提交」、停靠区「确认推进」、评论「提交评论」、关联「关联」均为 10% tint（after-bg rgba(91,91,214,.1)）或灰底 |
| 相邻按钮间距 ≥8px | **不通过** | 通过项：停靠区三按钮 `取消全选`[25..101] / `全部否决`[128..242] / `确认选中`[251..365] gap 27 / 9；详情标签 chip 间 8、`cards`[192..282] ↔ `+ 标签`[290..360] gap 8。**未过**：归档行 `bdm__archmain`[16..270] ↔ `重新打开`[270..366] **gap=0**（elementFromPoint：x=269 命中主行、x=272 命中重开按钮，2px 即无确认重新打开）；停靠区 `收起`[300..369] ↔ 批量条 `reqbatch__pick`[25..294] 横向 gap=6（390） |
| `.bdm__descbody` 热区 ≥44 且整块可点 | 通过 | #102 330×62 / #96 330×114 / 极限长文 330×222（360: 300 宽）；点块底部边缘（y=bottom-4）命中按钮自身并进入编辑态（取消/完成），非仅文字 |
| 停靠区底边与输入栏无缝 | 通过 | `.cf-pending` bottom 776 / `.cmp` top 776 → gap 0（mb 0、radius 16、border 1px） |

## 二、不通过项（本轮新增/回归）

### F1【回归·核心】功能点勾选框渲染成 44×44 大色块
- 位置：`mobile-extra.css` 1130 新 `.bdm__fcheck` 未重置旧层 535-536；第二轮曾有的 `background:transparent;border:0;border-radius:0` 在本次 diff 中被删
- 实测（#96 功能点，390/360）：`is-on` 按钮 44×44、computed `backgroundColor rgb(47,158,68)` + `border 1.5px` + `radius 6px`，再叠 `::before` 18×18 accent 紫；未勾选态是 44×44 圆角边框方框里套 18px 小框（双重框）
- 截图：`.loop/ac12/shots/i-feature-checkbox.png`、`i-feature-toggled.png`
- 修法：1130 的 `.bdm__fcheck` 补 `background: transparent; border: 0; border-radius: 0;` 并在 `.is-on` 补 `background: transparent; border-color: transparent;`（或直接删 535-536 旧规则）

### F2【回归】看板卡标题不再限 2 行
- 位置：`mobile-extra.css` 903 `.bcard__title { display: block; … }` 覆盖了 96/358 的 `-webkit-line-clamp: 2`
- 实测：长标题注入后 `.bcard__title` 390 h=64（3 行）、360 h=85（4 行），第二轮同测为 clamp=2 的 43px；开发者自己的 `19-x-board-390.png` 也是 4 行
- 修法：903 改回 `display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; overflow-wrap:anywhere`

### F3 批量决策勾选行热区仅 20px
- 位置：`.reqbatch__pick` 1446 只改 `flex-direction:row`，label 高度=内容 20px（390）；360 折行时 39.1px
- 实测（390）：pick 269×20，18×18 checkbox；点行右侧空白/理由文本不切换（元素为 `P reqbatch__reason`），只有 20px 高的 label 可点
- 截图：`p-batch-row.png`
- 修法：`.reqbatch__pick { min-height: 44px; align-items: center; }` 或让 label 覆盖整行

### F4 归档行相邻按钮 gap=0
- 位置：`mobile-extra.css` 1350 附近 `.bdm__archmain` 与 `.bdm__archbtn` 之间无间距
- 实测：main [16..270] ↔ `重新打开` [270..366]，gap 0；x=272 点击直接重开（无确认）
- 截屏：`i-archive.png`
- 修法：主行 `padding-right` 或按钮 `margin-left: 8px`

### F5 归类看板搜索框被压扁到 22px
- 位置：`mobile-extra.css` 853 `.bdm__search { flex: 1; height: 38px; … }`，在 `.bdm__catctx`（column flex）里 `flex-basis:0%` 让 `height:38px` 失效
- 实测：`.bdm__search` 358×**22** @[16,180]（输入框 311×22，可聚焦）；对照需求看板同组件 38px
- 截图：`p-cat-search3.png`
- 修法：`.bdm__catctx .bdm__search { flex: none; width: 100%; height: 38px; }`（或 min-height 44）

### F6 成员弹层 591px 高、下约 346px 空白（半屏空态）
- 位置：旧规则 23 的 `top: calc(54px + env(safe-area-inset-top))` 未清，1359 新规则只设 `bottom:0; max-height:70dvh`；两者叠加后高度被 max-height 顶到 591
- 实测（390）：`.members__dd` [54..645] h=591，3 行内容到 y=298 → blank 346.8；360：h=448
- 截图：`i-members.png`
- 修法：1359 补 `top: auto;`（或删 23 的 top）

### F7 决策结论仍是纯文字按钮（无形态、热区 20px）
- `.bdm__decconclusion` 305×19.6 @[16,208.5]（390/360 各 2 处），无底色/无描边/无 ::after，点击可展开；`dechead` 行高仅 22
- 截图：`i-decision.png`
- 修法：min-height 44 并给弱形态（或整行可点 + 展开指示）

### F8 提交 sha 按钮热区 23px
- `.bdm__commitsha` 77×23 有底色形态，但高度 23 < 44（390/360）
- 修法：min-height 44 或并入整行可点

### F9 停靠区 `收起` ↔ 最后一条勾选 label 横向 gap=6（390）
- `.autotaskcard__headact` 与 `.reqbatch__pick` 同排间距 6，修法同 F3/补 gap 8

## 三、通过项与观察

- 功能回归全通：看板阶段触发器→底部选择层（遮罩关闭不改列；选「方案确认」后标题与卡同步）；详情状态/优先级/负责会话行整行点击→弹层（关闭不改、选择生效）；标签 `+ 标签` 切内联输入（输入框 272×40 + 按钮 50×44 disabled 逻辑正确）；评论 `回复`/`…`/删除/回复提交全部生效；卡片 `…` 与评论 `…` 浮层打开前后卡片/评论 top 完全一致（[160,287]、[427,572]）；停靠区卡片操作在 `.cf-pending__body` 内滚动（st 0→328 按钮随动）；消息区滚到底最后一张 ask 卡 bottom 354 < 停靠区 top 431；计划卡 继续完善/忽略/批准并执行 三种结果均正确；停靠区 全选/取消全选/全部否决（确认框）/确认选中（toast 已确认 2 条）正确；归档 重新打开/恢复、成员行→成员会话、建卡/评论/回复、提交关联表单均点通；回复提交需先聚焦 textarea（正常）。
- 极限文案（390/360）：注入长标题、长英文、3 长标签、长会话/归类/项目/成员名、长理由、长评论、40 位 sha+长 commit、12345+ 大数字、长按钮后所有页 `scrollWidth === clientWidth`（390/360）；除 F2 外标题/文本按规则换行或省略；sha 132 宽省略、commit 消息 clamp 2、成员名/文本 ellipsis；重载后无残留。
- 走查页：`E:\deva\.loop\mobile-adapt-r3\index.html` 50 张全部加载（broken 0），逐张尺寸与 manifest 一致，磁盘 50 文件字节与 manifest 一致、无多余；与当前预览对比：`03-plan` 与 `15-commit-form` 像素级一致（diff 0%/0.01%），`04-board-req` 4.5%（仅时间文字），`02-dock` 为停靠区滚动位置差（内容一致），`09/11/13` 卡号是 #105 而实拍取了 #102（同组件不同卡，非旧图）。
- 主题与窄屏：暗色对话/看板/详情/弹层背景 rgb(30,30,32)、文字 rgb(228,228,231)、无溢出、console 无错误；360 详情 6 页签总宽 360 = cw（无横滚）；360×360 输入栏 [292..360]、textarea [311..347] 可见。
- 观察（不算失败）：`mobile-extra.css` 688-720 全局覆写了原版 `.btn`（透明底 + `.btn::after` inset 4px 画 36px 胶囊），波及所有手机端原版/二开 `.btn`；仍在原版类名与 token 内，无新造 `.cf-btn`/竖排卡片。首页左滑 `归档/删除` 紧贴为原版 `.swipe__act` 既有形态。
