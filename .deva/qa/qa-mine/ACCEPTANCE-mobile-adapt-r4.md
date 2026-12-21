# 手机端二开界面视觉重做 · 第四轮复验（a255e4b）

- 验收人：验收（独立复验，只依据判据 + 实测，不采信开发者自述）
- 被测提交：`a255e4b`（`fix(mobile): 修复第三轮验收与设计复核问题 Deva-99`），范围 `apps/desktop/src/mobile/`
- 环境：`http://127.0.0.1:5174/?mock=1`，Chrome headless，390×844 主测 / 360×640 抽验，`touchscreen.tap` 触屏模拟；脚本与原始输出在 `.loop/ac13/`（`s1..s10.cjs`、`out-*.txt`、`scan2-*.json`、`shots/`）
- 走查页：`.loop/mobile-adapt-r4/index.html`（50 张，manifest 一致）
- **重要前提**：验收期间工作区里有一批**未提交**改动（mtime 10:40–10:45，晚于 `a255e4b` 10:18 与走查页 10:15–10:17），正在改停靠区当前卡/批量行/文案等。本报告的结论是针对**磁盘当前代码**（由 dev 预览直接提供）实测的；未提交改动无法用提交号引用，开发者交付前需自行确认已提交且与实测一致。

## 结论：**不通过**

上一轮 7 项全部通过；设计复核 P0 / P1 的吸底条与字号通过，但 **P1 次要文字对比度 4.5:1 未达标**（浅色与暗色两档都有二开层失效，暗色档更多）；另有一个 P2 项（长决策时状态徽标顶对齐）只做了一半。

---

## 一、上一轮不通过 7 项

| # | 项 | 结论 | 证据 |
|---|---|---|---|
| 1 | 功能点勾选框 | 通过 | `.bdm__fcheck.is-on` 热区 `44×44`（`[18,599,44,44]`），自身 bg 透明、border `0 none`、radius `0`；`::before` 22×22、radius 6px、`rgb(91,91,214)` + 1px 边；svg 14px；`elementFromPoint` 四角与中心均命中自身；点中心 / 点角落都切换，勾选态不变形 |
| 2 | 看板卡标题 2 行 | 通过 | 正常标题 h=22.7（1 行）；超长标题 390：`w=358 h=45.4 sh=68 ch=45 clamp=2 sw=390 vw=390`，360：`h=45.4 sh=91 ch=45 sw=360`，都恰好 2 行、无横向溢出；360/390 极限注入（`xl.cjs` 第 2 项）`bad:[]` |
| 3 | 批量决策勾选行整行可点 | 通过 | 整行 label 390：`[25,538,340,50]`、360：`292×50`（均 ≥44）；依次点 `结论文字 / 阶段标签(建议阶段) / 理由文字 / 行右空白` 四个落点，`elementFromPoint` 为 `reqbatch__concl / reqbatch__stage / reqbatch__reason / reqbatch__pick`，checkbox 每次都切换（`[t,t]→[f,t]→[t,t]→[f,t]→[t,t]`），360 同 |
| 4 | 归档行间距 + 整行可点 | 通过 | 主行 `[16,262,65]`、「重新打开」`[270,366,44×44]`，`gap=8`；点主行右缘 2px 不触发重开；点「重新打开」`reopened:true`；回收站行按钮同为整行可点（`恢复` 44 高） |
| 5 | 归类看板搜索框 38px | 通过 | `.bdm__search` 390 / 360 均 `h=38px`，内 input `38px / 16px`，radius 10px，与需求看板 search 同组件（需求看板在待澄清 tab 下无搜索框属原设计） |
| 6 | 成员弹层高度随内容 | 通过 | `.members__dd` `r=[590,844,254]`，h=253.75，3 行，最后一行底 834，余 10px = padding 10px；长成员名 `ellipsis+nowrap`；360 同（h=274） |
| 7 | 次要项 | 通过 | 决策结论 `.bdm__decconclusion` h=44、含 14px 箭头，`aria-expanded` false→true 可展/收，`bodyH` 同步变；提交 sha 按钮 `44` 高（`[87,…]…h=44` 见 s6）；停靠区「收起」：`.cf-pending__head` flex，gap 8px，标题 49–101 → 计数徽标 109–128（间距 8），徽标到右侧收起按钮之间 199px（`.cf-pending__toggle` 42×44 热区内图标 339–357）；**注**：标题与本行现在藏在 `aria-label="收起待你确认"`（工作区改动），按钮文本为空，读屏可用，视觉仅图标 |

## 二、设计复核 P0 / P1

### P0 停靠区默认首屏 — 通过
- 390：`.cf-pending` `[431,776]`、`.cmp` `[776,844]`，底缝 `0`；操作栏 `取消全选 [25,722,76,44]` / `全部否决 (2) [128,722,114,44]` / `确认选中 (2) [251,722,114,44]` 全在视口内，间距 ≥8；360 同样可见。
- 吸底条定性：**不是 `position:fixed` 吸底**，是卡内 `sticky`（`.autotaskcard__cfoot` 当前 `position:sticky; bottom:0`，父卡 `overflow:hidden` 自身滚动）或随文档流。默认首屏 foot `[713,776]`；`scrollTop 120/260/344` 时 foot 变为 `[621,684] / [537,600]`，即随内容滚动；滚到底 `lastCard [600,776]`、`coveredByFoot:false`、`lastVisible:true`。
- 中部行是否被挡：首屏 row1 底 787 超出 body 底 776（over 11~125px），但 body 可滚动（`scrollH 688 / clientH 300`），可行、可滚到完整。
- 360：同（`body [329,572] clientH 243 scrollH 740`）。

### P1 负号/小字号 — 通过
- 静态：`mobile-extra.css` 中 `font-size < 12px` = **0**；`--fg-subtle` 仅剩 1 处非文字圆点（`.reqcard__co-stepdot` 4px）。
- 动态：`s9.cjs` 17 屏 × 390/360 扫描，小字 `<12` = **0**（含弹层、成员、新建卡、归档页）。

### P1 次要文字对比度 ≥4.5:1 — **不通过（浅色）**，暗色档另有 **P1 不通过**（见下）
浅色 390/360 扫描结果（二开层）：
| 选择器 | 文字 | 颜色 on 背景 | 对比度 |
|---|---|---|---|
| `.bdm__gapswarn` | 这张卡缺：还没有验收记录 | `rgb(217,134,11)` on `rgb(251,243,231)` | **2.59** |
| `.bdm__blocknote.is-stale` | 本区最近 2026/12… | `rgb(217,134,11)` on `rgb(250,239,223)` | **2.51** |
| `.bchip.bchip--dec.is-confirmed` | 已确认 | `rgb(47,158,68)` on `rgb(224,240,227)` | **2.92** |
| `.bchip.bchip--ok` | 已解决 | `rgb(47,158,68)` on `rgb(230,243,233)` | **3.02** |
| `.bdm__commitstat` | +126 -18 | `rgb(47,158,68)` on 白 | **3.45** |
- 根因：二开层把 `var(--success)` / `var(--warning)` 直接当**文字色**用。token 定义（`mobile.css`: `--success:#2f9e44`, `--warning:#d9860b`, `--danger:#e5484d`）在白底上就只有 3.45 / 2.85 / 3.91；再叠 `color-mix(in srgb, var(--warning) 13%, transparent)` 的 tint 底更降到 2.5 左右。原版同样把 `--success/--warning` 当文字用（`mobile.css` 的 `.rsi--ok/.tst--completed/.ttile.is-completed` 等），所以这批是「照抄原版 token」而来，不是新造色，但仍违反「次要文字对比度 ≥4.5」这一条判据。
- 影响面（同族 grep，`mobile-extra.css` 中以 `color: var(--warning)` 12 处、`color: var(--success)` 20 处、`color: var(--danger)` 23 处，共 **55 处** 把状态色当文字色；多半是 tint 底上的 chip/文字，其余是图标、勾选、进度条非文字）。本轮 17 屏扫描实际露出的 5 处如上；未露出的同族规则修的时候要一并改（同族要 grep 一并改齐）。
- 最小修法：二开层新增**文字专用** token（只改二开层，不动 `mobile.css`）：`--ok-fg: color-mix(in srgb, var(--success) 78%, #000)`（白底约 5.6）、`--warn-fg: color-mix(in srgb, var(--warning) 70%, #000)`（约 5.3）、`--danger-fg: color-mix(in srgb, var(--danger) 76%, #000)`（约 6.3）；暗色主题下用 `color-mix(in srgb, var(--success) 85%, #fff)` 等，使亮/暗两档都 ≥4.5。或只把这些文字类改用 `--fg`（不要动 tint 底）；只改 `color:`，不改 `backgroundColor`。
  - 或更省：`.bdm__gapswarn` / `.bdm__blocknote.is-stale` / `.bdm__commitstat` 文字改为 `var(--fg)`，用左侧 3px 色条传达状态；`.bchip--ok/.bchip--dec.is-confirmed` 等把文字色加深。

### P1 `.btn--ghost` — 通过
`getComputedStyle(btn, '::after').backgroundColor` = `rgba(0,0,0,0)`（5 个实例全透明）；样式表规则存在：
`.btn--ghost::after { background: transparent; }` 与 `.btn--ghost:active:not(:disabled)::after { background: var(--bg-hover); opacity: 1; }`。按下态由 `--bg-hover` 提供，无灰药丸。

### P1 输入控件 16px + `resize:none` — 通过
- 新建卡 input：16px h43；标签添加 input 16px h40；评论 textarea 16px h94；描述编辑 textarea 16px h190；提交页关联 input 16px h40；决策新增表单 INPUT/TEXTAREA 全 16px；会话输入 `.cmp__input` 16px（样式规则 `font-size:16px; resize:none` 已覆盖，扫描未见 <16 的 input/textarea）。

### P1 归类详情工作项行左对齐 — 通过
`.bdm__kidmain` 全 `l=16 w=358`；`.bdm__kidseq l=16`、`.bdm__kidtitle l=53`、`.bdm__kidmore l=338 (44×44)`、`.bdm__kidacts l=16`，不漂移。

## 三、设计复核 P2

| 项 | 结论 | 证据 |
|---|---|---|
| 长决策时状态徽标顶对齐 | **不通过** | 短结论时一致：`.bdm__dechead` `align-items:flex-start`，结论 `padding:10px 0`、首行字框 `[248,268]`（顶 248），徽标 `margin-top:8px` 顶 246（差 2px 可接受）。**长结论（换 3 行，h 44→83）时首行字框顶 248，徽标顶 246 不变，但结论 `.bdm__decconclusion` `display:flex; align-items:center` 使文字块在 83px 高的按钮内垂直居中** → 首行字落到按钮中部（约 265–285），徽标在顶 246，视觉上徽标高悬在文字之上约 18–20px。最小修法：`.bdm__dechead .bchip { margin-top: 8px }` 保留；`.bdm__decconclusion` 改 `align-items:flex-start`、箭头 `align-self:center` 或 `margin-top:2px`（保证单行 44 高不变）；或给徽标 `align-self:flex-start` 并在 `@media` 无解时用 `.bdm__decconclusion:has(> svg)` 同高。改完用 3 行结论复测首行字框顶 == 徽标顶 ±2px。 |
| 「标记为已失效」左对齐 | 通过 | `.bdm__decacts` `justify-content:flex-start; gap:8`；「标记为已失效」`left=16`（与结论 `left=16` 一致），102×44 |
| 归类看板 eyebrow / 口号已删 | 通过 | 当前归类看板首屏无 eyebrow/口号；仅有「归类 2」`bdm__catctxtitle` |
| tint 用 `color-mix` 且暗色正常 | 通过（静态） | `mobile-extra.css` 中 `color-mix` 共 37 处；无 hex 字面量；仅 3 处阴影 `rgba(0,0,0,.16/.08/.14)`（既有阴影）。暗色实测：`bchip--ok` `rgb(81,207,102)` on `color(srgb …/0.12)`、`bdm__gapswarn` `rgb(252,196,25)` on tint 0.1、`bdm__blocknote.is-stale` tint 0.13，均随主题变化（不是写死的浅色）；`body bg rgb(30,30,32)`、`docSW=390` 无横溢 |
| 阶段弹层去右上 X 改底部取消 | 通过（含观察项） | `.bdm__stage-sheet` `r [420,844]`，`headBtns: 0`（无 X），`.bdm__menucancel` `取消 [0,782,390,52]`；5 个选项 52 高；选「方案确认」后文本变「阶段 方案确认 2」 |
| 决策筛选 `bchip` 热区 ≥44 | 通过 | 默认 mock 只有 2 条决策不渲染 chips；新增 2 条到 4 条后出现：390 / 360 全部 `height 44`（「全部 50×44」「待确认 63×44」「已确认 63×44」「已失效 63×44」「已驳回 63×44」），`::after` 背景 `rgba(91,91,214,.1)` / `#fff`，radius 999px，点「已确认」后只剩 1 条决策 |

### 观察项（非阻断）：弹层关闭键不统一
- 阶段选择、详情状态/优先级 `ChoiceSheet`（`.bdm__menu`）、成员、`标记失效/驳回` 等已改为底部「取消」行（52 高）。
- **筛选弹层 `.bdm__filter-sheet` 仍保留头部 X（`aria-label=关闭`）** 且底部「清掉筛选 / 完成」；**新建卡弹层 `.bdm__sheet` 头部按钮为「取消」**（无 X，但为顶栏按钮而非底部取消行）。开发者「其余弹层保留 X」的说法不准确：目前只剩筛选弹层有 X。建议后续统一，但不算本轮阻断。

## 四、不回归抽查

全部通过（关键路径）：
- 阶段弹层开关不改列：选「实现中」后阶段徽标只变为「实现中」，卡片仍在原列集合；无跳列。
- 详情属性整行弹层：`.bdm__prowbtn` 状态 `[30,280,330,48]`、优先级 `[30,328,330,49]`、负责会话 `[30,377,330,49]`（≥44）；点开 `.bdm__menu`（390 `[0,521,390,323]`、360 `[0,317,360,323]`，5 项 52 高，底部取消 `390×52`）；选「实现中」后行文本回显「状态 实现中」；点取消后菜单残留 `false`。
- 评论 `…` 菜单 / 卡片 `…` 菜单：均为 `.bdm__menu`，项 52 高、全宽，打开不推内容（菜单为 fixed 覆盖层，不回流）；关闭后无残留。
- 停靠区卡片操作在文档流：见 P0 证据（foot 随滚动移动）。
- 消息区最后一张卡不被遮挡：滚到底 `lastCard [600,776]`、`coveredByFoot:false`。
- 极限文案 390 / 360：首页长会话名 ellipsis（`sw 1056 cw 258` 等）无横溢；看板长标题 2 行 clamp；归类长名 ellipsis；详情长标题 / 长描述 `ow:anywhere`、`sw=cw`；决策长结论 `sw=cw`；提交 sha 44 高、长 commit 2 行 clamp、stat 右缘 `357≤390`；评论长文不横溢；成员弹层长名 ellipsis；长按钮 44 高 `right≤vw`；所有屏幕 `docSW==docCW`（`bad:[]`）。
- 暗色关键页：会话停靠区 / 需求看板 / 详情 / 弹层 / 卡片都正常渲染（`dark.cjs`），`errors: []`。**但**暗色下二开层对比度另有一批不达标（见下）。
- 页签横滚不撑破、成员弹层进会话、归档恢复/重开、提交关联：均实测正常。

## 五、走查页（r4）

- manifest 50 条，磁盘 50 张，缺 0，字节不符 0，多余 0；
- 页面 `<img>` 50，全部加载成功（首轮 48 张「broken」是懒加载未触发，滚动后 `broken: []`），无空 caption；`docSW 1280 == docCW 1280`；
- 抽查了 `02-dock-default-390`、`10-category-board-390/360`、`07-board-longtitle`、`15-decisions`、`18/19-features`、`20-archive`、`21-members`、`08-stage-sheet` 等与当前预览一致（尺寸 / 文案 / 布局吻合）；走查页截图是 **10:01–10:15** 拍的，**早于**工作区 10:40–10:45 的未提交改动，其中停靠区形态（截图里是单条浅底列表，当前代码已变为独立卡 + 卡内滚动）已不一致，交付前需重拍。

## 六、原版未被乱动 + 颜色字面量

- `git show --stat a255e4b`：仅 `board-card-logs.tsx` (+2)、`board-card.tsx` (+1/-1)、`board.tsx` (+4/-1)、`mobile-extra.css`、`req-cards.tsx` (+16)；**未改 `mobile.css`**，无其他原版文件。
- 二开层颜色：hex 字面量 0；`rgba` 仅 3 处（`.bdm__seg button.is-on` 阴影 `rgba(0,0,0,.08)`、1 处阴影 `.14`、以及 `.16` 阴影），属既有阴影例外；其余 tint 全走 `color-mix` 与 token。

## 七、开发者「仍存项」三条的确认

1. **原版遗留对比度**（浅色原版 `--fg-subtle #8a8a94` 3.42、`swipe__act` 归档 3.24 / 删除 3.91、`row__time` 3.42、`row__pv` 3.42、`card__from` 3.42 等 16–18 处）：**可接受**，判据写的「原版遗留不算本轮」，且原版 `mobile.css` 未被本提交触碰；但二开层自己新加的 5 处（见上表）不能归到这一类，必须修。
2. **吸底条遮挡**：**可接受**，实测已是卡内 `sticky`（非固定吸底），首屏 3 个按钮可见、底缝 0，滚到底最后一行完整可见，不遮挡；中部行可滚到完整。
3. **其余弹层保留 X**：**部分可接受**：只剩筛选弹层有头部 X（新建卡弹层是顶部「取消」文字按钮，不是 X）；不阻断，记为观察项。

## 八、需要开发者改的最小清单（不改判据）

1. **P1（阻断）**：浅色档二开层 5 处文字对比度不达标（`bdm__gapswarn` 2.59、`bdm__blocknote.is-stale` 2.51、`bchip--dec.is-confirmed` 2.92、`bchip--ok` 3.02、`bdm__commitstat` 3.45）；同族的 `color: var(--warning|success|danger)` 文字规则一并 grep 改齐（见上「根因/影响面」）。不动 `mobile.css`。
2. **暗色档（本轮新发现，阻断）**：暗色下二开层 `--accent` 作文字 on `--accent-tint` 面普遍 **3.83**（`bdm__n`、`bchip--kind`、`bdm__filterbnt.is-on`/`bchip.is-on`、`bdm__tabs button.is-on`、`bdm__kidstate`、`bdm__kind`、`bdm__cavatar`、`bdm__cbadge`、`bdm__formcard` 选中项等），主按钮 `.btn--primary` 用 `--accent-tint` 底 + `--accent` 字时 3.83（「确认入库」等二级主按钮 3.3）、`members__wait` 4.0。暗色 token `--accent:#7c7cf0` 在 `#1e1e20` 上本身 4.75、加 16% tint 底后 3.89。最小修法：暗色主题下给二开层加 `--accent-fg-strong` 或把 `--accent-tint` 下文字改用 `color-mix(in srgb, var(--accent) 80%, #fff)`（暗色）/ `color-mix(in srgb, var(--accent) 80%, #000)`（亮色）作文字专用色；或 tint 底去掉（`background: transparent`）配 `--accent` 字。此项为对照度 criterion 的系统暴露，与上一条同一个根因（直接用 token 作文字）——两条一起改。
   - 附：暗色下 `warning`/`success` 的文字是达标的（`#fcc419` on `#1e1e20` ≈ 9.5、`#51cf66` ≈ 8.3），只有 `accent` 这一族 + tint 不达标（输出见 `.loop/ac13/out-s10.txt`、`scan2-dark-*.json`）。
3. **P2**：长决策时状态徽标顶对齐只做了一半，多行结论因 `.bdm__decconclusion { align-items:center }` 文字块垂直居中、徽标 `margin-top:8px` 顶在按钮顶附近；修 `.bdm__decconclusion` 改顶对齐（或徽标跟随），复测 3 行结论首行字顶 ≈ 徽标顶。
4. 观察（不阻断）：筛选弹层仍留头部 X；走查页 r4 截图为改动前拍，交付前重拍并同步 manifest。

## 九、假设与口径

- 对比度按 WCAG 相对亮度计算；半透明底/文字按逐层 alpha 合成到最终背景；`::after` 承载的 tint 计入背景；二开/原版按选择器类名（`bdm__/bchip/bcard/reqbatch/reqcard/members/autotaskcard/cf-pending/btn--*` 为二开，`swipe__/row__/card__from/cf-badge is-accent` 为原版遗留）区分。
- 暗色档对比度不属于原判据显式点名，按同一条「次要文字对比度 ≥4.5」判据套用到暗色主题得出；若判定口径认为暗色档不在本轮，则降到观察项，但浅色 5 处仍是阻断项。
