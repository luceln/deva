# 2026-12-17 · 最近事项「一句话」化（阶段 A 界面 + mock，模型配置设计）

> 状态：**待用户拍板**。阶段 A 先出渲染层原型 + mock，不接真主进程；模型配置按本文第 3 节落代码。
> **阶段 A/B 共用的模型调用：复用原版 `compaction.ts` 的 `summarize`，不另造 `model-oneshot`**（见第 7 节，按用户 2026-12-17 更正）。
> `items-summarize` 不自己调 `streamChat`。
>
> 本 note 是 [2026-12-13-session-items-overview.md](../implemented/2026-12-13-session-items-overview.md) 的**部分取代**：
> 取代它的「`wait/active/done` 三组」那一半结论（三组退场为事项状态位、每条事项一句话由 AI 归纳）；
> 「只读聚合、不落盘」「窗口 7 天单一常量」「入口行带徽标」「点击开卡详情 / 切会话」这些仍然有效，不重抄。
> 被部分取代的旧 note 留在原地，两边互链。

## 1. 为什么这样做

#59 的第一版在用户眼里「像摆设」：它只是把看板卡与会话按 `clarify / running / todos / closed` 摊成三组，
用户读到的还是**一串卡号和会话名**，回答不了「我现在在推哪几件事」。要的是**一句话就能看懂的事项**：

- 一条事项 = 一句人话（「最近在做的」），不是卡名 + 会话名；
- 一条事项可以**挂多张看板卡、串多个会话**（同一件事常跨会话接力、跨卡留痕，见 [2026-12-13](2026-12-13-session-items-overview.md)）；
- 「等你处理 / 进行中 / 已完成」不再当分组标题，而是事项**状态位**（三组退场为状态位）；
- 归类卡是容器，**不单独成行**（已经在 #59 做过一半，见 `items-overview.ts:258` 把归到归类下的工作项并进同一行的逻辑）；
- 待决请求（ask / plan / mount / dispatch）降级为「等你处理」状态位的**原因**，不单列。

AI「一句话」**复用原版压缩摘要的现成能力**（`compaction.ts` 的 `summarize` 以一处小改动对外可用，见第 7 节），
不经会话 `runTurn`——`runTurn` 必往会话历史 push user/assistant 消息，会污染对话。

> ⚠️ 方向已按用户 2026-12-17 更正：**不要**另造一个「二开公共一次性模型调用模块」把 5 处 `streamChat` 循环收口
> （那是又一套自造抽象）。用户原话：「我说的复用，是指复用原版的会话中的模型调用、会话压缩等能力，不是二开手写哪些」。见第 7 节。
> 另有一条硬约束：**抽象要保证合并上游原版时能轻松解冲突，不要重耦合进上游原版文件**（第 7.1 / 7.2 节）。

## 2. 阶段 A：范围（只出界面 + mock，不接真主进程）

按仓库纪律「界面未验收前不动后端」（`m_6f9baddb`、`m_9fa3a8af`），阶段 A **只做渲染层 + dev-mock**，
主进程 `items:overview` 不改、不新增 IPC。阶段 B 才把 `items:overview` 扩成新协议、阶段 C 才落 `items-summarize.ts`。

### 2.1 先骨架后样式

按 `frontend-process`：先无样式骨架（结构对了再上样式），参照产品现有样式（`redesign/ItemsOverviewPane.tsx`、
`redesign/redesign.css` 的 `.cf-items*` 与 `.cf-set*`），**不手抄 token**、不新造视觉。

- 骨架阶段：一条 `<ul>` 式列表，每行三块：一句话 + 状态位 + 展开箭头；展开后露出关联卡与关联会话。
- 样式阶段：复用 `.cf-items`、`.cf-items__entry`、`.cf-items__row`、`.cf-items__meta`、`.cf-items__chip` 等既有类，
  新加 `.cf-items__item` / `.cf-items__state` / `.cf-items__refs` / `.cf-items__refcard` / `.cf-items__refsession` 只在没有对应既有类时才加。
- 图标对齐用 flex（`redesign/AGENTS.md` 的「图标对齐」条），徽标用 `.cf-badge`，警告文案不用 badge。

### 2.2 骨架内容（一条事项的结构）

```
[● 等你处理]  一句话说明……                                  ▾  2 张卡 · 1 个会话
  展开后：
    ┌ 关联卡（小行，可点开卡详情）：#92 导入面板的失败原因分三列显示  [实现中] 2 天前 ×2
    └ 关联会话（可切过去）：把这几个会话串起来 · 最近活动 3 小时前
```

- **状态位**（唯一可变的视觉档）：`等你处理`（accent） / `进行中`（普通） / `已完成`（折叠组）。
  已完成**不单独分组**，而是列表末尾可折叠的一档（`done` 状态的事项收进折叠区）。
- **归类卡不单独成行**：归类卡（`cardType === 'category'` 或 `hasChildren`）只作为容器被并入事项的「关联卡」，
  不单独占一行；这张逻辑已在 `items-overview.ts:258`，mock 数据也要按这个形态造。
- **关联卡可点开卡详情**：走既有 `onOpenBoardCard(cardId)`（`ChatFirstShell.tsx:914/975` →
  `setBoardScreen({kind:'detail', cardId})`）。
- **关联会话可切过去**：走既有 `onOpenThread(sessionId)`（`Rail.tsx:803` → `setOverviewView(false)`）。
- **空态**：无事项时一句「最近没有在推进的事」+ 复用 `.cf-empty`。数据未到是 `data === null`（`ItemsOverviewPane.tsx:57` 的「读不到 / 重试」），
  与「真的空」(`data` 有但列表空) 是两回事：**不要**把 `null` 画成空态（见 `use-items-overview.ts:18-21` 的注释）。
- **入口徽标**：沿用 `badge`（等你处理 + 进行中）。

### 2.3 mock 需要哪些可切换状态

mock 数据放在 `renderer/src/dev-mock/`（`data.ts` / `bridge.ts`），不碰主进程。要在 mock 里能切到下列状态
（建议在预览页顶部或浏览器控制台切，用 localStorage 持久化，键 `dev-mock:items-scenario`）：

| 状态 | 看到什么 |
| --- | --- |
| `normal`（默认） | 正常一条事项（等你处理 / 进行中 / 已完成三档都有，关联卡 + 关联会话都有） |
| `empty` | 一件事都没有 → `.cf-empty` |
| `noCache` / 首次无缓存 | 第一次打开、还没生成过一句话 → 「正在生成」占位或空态说明（不是「出错」） |
| `summarizing` / 摘要暂不可用 | 有事项结构但 AI 一句话还没回来 / 失败 → 出规则文案，不空白不报错 |
| `modelUnavailable` / 模型不可用 | 一句话生成用的模型指向已删 provider / 被停用 → 出「模型不可用，已用默认文案」+ 文案里可带一句「模型不可用」 |
| `error` | `items:overview` 抛错 → `failed` 态（复用 `cf.items.loadFailed` + 重试） |
| `long` | 一句话很长 / 一张事项挂很多卡与很多会话（看折行与 +N） |
| `dup` | 同一会话同时挂两条事项、或同卡在两处出现（看是否会重复出现 / 是否需要去重） |

开发用 `pnpm dev:renderer`（`http://127.0.0.1:5173`），`dev-mock/install.ts` 是 `main.tsx` 第一 import，不能挪。

## 3. 模型配置设计（用户已确认方向：设置里加配置，未选 = 用默认激活模型）

### 3.1 配置放哪 + 字段名

**放 `config.json` 新顶层字段 `items.modelRef`**（与 `models` 同级，必新建；但**不做新进 `store/`**，不做设置页里每个模型都写）。
理由：

- 「最近事项用哪个模型」是最近事项自己的偏好，不属于 `models`（`models` 是服务商/模型清单 + 最近使用，整段回写的合并语义在
  `config.ts:mergeModelsPatch` 里，混进 `models` 会被 `store/models.tsx:353` 的整段回写覆盖掉，见下「坑」）。
- `items.modelRef` 是**可选字符串**，语义：`"providerId:modelId"`；**缺省 / 空串 / `null` = 跟随默认激活模型**
  （即 `config.models.activeModelId`，用户最近一次在对话输入框选的那个，见 `model-resolve.ts:148 resolveDefaultModel()`）。

```jsonc
// ~/.deva-plus/config.json
{
  "items": {
    "modelRef": "preview:deepseek-v4"   // 缺省或 "" 或 null → 用 models.activeModelId
  }
}
```

**写入路径**：走既有 `config:set`（`config.ts:733` → `setConfig(mergeModelsPatch(patch))`）。
`items` 不属于 `mergeModelsPatch` 特判范围，走**顶层浅合并**即可，且 `items` 未被 `store/models.tsx` 回写触碰，不会被覆盖。

**一个外部改动的坑**：`config.ts` 有文件热重载（`notes/implemented/2026-12-12-config-hot-reload.md`），
外面手改 `config.json` 的 `items.modelRef` 会被 `publishConfigChanged` 带出来（`source: 'external'`）。渲染层目前只有
`store/models.tsx` 订阅 `config:changed`，`items.modelRef` 没人订阅，所以设置页的值会停在旧快照直到重开设置页。
两个选择（**推荐 A**）：

- A. 设置页打开时 `config.get()` 现读一次 `items.modelRef`（不依赖广播）。零新订阅，稳。
- B. 在设置页挂一个 `config.onChanged` 局部订阅，`keys.includes('items')` 时重读 —— 多一条订阅，但设置页开着时也能变。

**实现细节：`set` 的删除语义**：`preload` 注释写「值为 `undefined` 删除该键」；「跟随默认」可以写 `''`（更省事，读方当空处理），
也可以 `config.set({ items: { modelRef: undefined } })`。**两种都得在读取处按「空 = 跟随默认」判**，别只靠删键。


### 3.2 设置页放哪 + 控件复用

**落点**：`renderer/src/redesign/SettingsPane.tsx`，`section === 'models'` 里 `ModelSettings` 的**列表上方加一块**（不要另起分区，
也不要再建独立页）。按 `GeneralPane` / `BoardSettingsPanel` 写法：

```tsx
<h2 className="cf-pane__title">{t('cf.items.modelTitle')}</h2>
<div className="cf-set">
  <div className="cf-set__row">
    <span className="cf-set__label">
      {t('cf.items.modelLabel')}
      <span className="cf-set__hint">{t('cf.items.modelHint')}</span>
    </span>
    {/* 触发按钮：复用 .chip cf-mp__model / .model-pick 弹层模式，不新造下拉 */}
    <button className="chip cf-mp__model" ...>…</button>
  </div>
</div>
```

**控件复用**：不要新造下拉。复用两块现成件：

- 菜单内容 `redesign/ModelMenu.tsx`（`groups: ModelGroup[]` + `activePid/activeMid/blocked` + `onPick(pid, mid)`）。
- 浮层定位与收起 `redesign/use-anchored-popover.ts` 的 `useAnchoredPopover(anchor, onClose, closeOnMenuResize)`，样式沿用
  `.model-pick__menu.cf-mp__menu` + `.cf-mp__list` + `.cf-mp__group` + `.cf-mp__ghead` + `model-pick__item`（`model-panel.css:249-292`、`app.css:3440`）。
  **不要**用 `features/settings/Switch.tsx` / `.switch`；不要再造第二套模型选择控件。
  （`Switch.tsx` 是上游文件；设置页的开关是 `shell-common.tsx` 的 `Toggle` / `.cf-switch`，带 `margin-left: auto`，见 `BoardSettings.tsx:18-23` 的说明。）

**一个额外的「跟随默认」选项**：在菜单最上面加一行「跟随默认（当前：<activeModelName>）」，
选中即 `items.modelRef = ""`（或删键 → 回落到默认）。`ModelMenu` 的 `onPick` 需要能表达「选空」；最简单是包一层选择器组件，
把「跟随默认」作为 groups 之外的第一项按钮，选中后直接写空。

### 3.3 主进程读配置入口 + 失败回落

**唯一读入口**：新 `main/services/items-summarize.ts` 里（阶段 C 才建）读 `getConfig().items.modelRef`，再：

```ts
// 伪代码，不落笔实现
const raw = (getConfig().items as { modelRef?: unknown } | undefined)?.modelRef
const ref = typeof raw === 'string' ? raw : ''
const model = resolveModelRefOrNull(ref) ?? resolveDefaultModel()   // model-resolve.ts:96 / :148
```

- 有 `items.modelRef` 且可解析（`resolveModelRefOrNull` → `resolveRefStrict`: 服务商未停用、模型存在且未停用） → 用它；
- **已删 provider / 已停用模型 / 非法引用** → `resolveModelRefOrNull` 返回 `null` → `?? resolveDefaultModel()` 回落到默认激活模型；
- 默认激活模型也解析不了（`resolveDefaultModel()` → `null`） → **不出 AI 一句话**，界面出规则文案，不报错不空白；
- 配置读坏（`getConfigLoadKind() === 'corrupt'`）→ `ensureLoaded` 已吞成 `{}`，这里按「读不到 → 回落默认」处理，不抛错。

**界面显示什么**（这一点要显式，不然用户看不出「为什么这句是默认文案」）：

- 正常：一句话由模型生成，无特别标识；
- 模型不可用 →「模型不可用，用默认文案」：界面上这条事项仍显示规则文案（不是空），并在提示层给一句
  `cf.items.summarizeModelUnavailable`（`aria` 描述 / 次级小字，不用警告 badge 挤；如要放在行内，用 `.cf-setrow__note--warn` 那类橙字风格）。
- 摘要暂不可用（AI 请求失败 / 超时） → 规则文案；不弹窗、不让整列空白。

**为什么不用 UI 里的 `activeModel`（渲染层）**：主进程读配置是真值来源；渲染层 store 的 `activeModelId` 只是最近使用，
且 `store/models.tsx:353` 整段回写会把 `models` 段覆盖掉，**绝不要**把 `items.modelRef` 塞进 `models` 回写里；
`items.modelRef` 只由设置页的 `config.set({ items: { modelRef } })` 这一条路径写。

### 3.4 i18n 键名（中英，同一键）

放在 `renderer/src/i18n/fork.ts` 的 `cf.items` 下（已有 `cf.items.*` 那一棵，530 行附近；英文在 2326 行附近）：

| 键 | 中文 | 英文 |
| --- | --- | --- |
| `cf.items.modelTitle` | 一句话事项 | Item summaries |
| `cf.items.modelLabel` | 生成模型 | Summary model |
| `cf.items.modelHint` | 不选就用你当前默认激活的模型 | Leave empty to use your currently active model |
| `cf.items.modelFollowDefault` | 跟随默认（当前：{name}） | Follow default (currently: {name}) |
| `cf.items.summarizeUnavailable` | 摘要暂不可用，先显示规则文案 | Summary is unavailable; showing the rule-based text for now |
| `cf.items.summarizeModelUnavailable` | 模型不可用，已用默认文案 | Model unavailable; using the fallback text |
| `cf.items.summarizing` | 正在整理这几件事… | Summarizing these items… |

新增硬规则：`Messages` 树是索引签名，漏 key 编译器不报；文案完整性靠 `.deva/qa/check-i18n-keys.cjs` 把关（中英同一键、值逐 key 比）。

## 4. 考虑过哪些替代方案

- **放 `models.itemsModelRef` 而不是顶层 `items.modelRef`**：否。`models` 段是 `store/models.tsx:353` 的整段回写对象，
  会被整段回写覆盖；且 `mergeModelsPatch` 对该段的合并语义复杂（删要靠 `removedProviders` 等簿记）。
  反过来，顶层 `items` 只由设置页这一条路径写，`config:set` 顶层浅合并天然能存，不碰合并逻辑。
- **在模型选择里新增一个「显式默认模型」入口**：否。用户已明确「未选 = 用默认激活模型」，不改变 `activeModelId` 的语义；
  设置页里只加一项 `items.modelRef`，不另起默认模型概念（也不改 `m_2d26b94d` 那条根因结论）。
- **用渲染层 store 读 `items.modelRef`**：否。渲染层只是「显示哪一项在选」，真值由主进程读；渲染层读者会被整段回写影响。
- **阶段 A 就接真主进程**：否。用户要「先做界面 + mock 看效果」，且界面未验收前不动后端（`m_6f9baddb`、`m_9fa3a8af`）。

## 5. 后果是什么

- 换来了：阶段 A 能零主进程改动地把「一句话事项」的形态看全（含各边界态）；模型配置只需新增一个字段 + 一条设置行 +
  读配置时的回落，不触碰 `models` 的合并回写链路。
- 牺牲了：`items.modelRef` 这一新字段要等阶段 C 才真正生效（阶段 A 仅 mock 假字段，设置页的这次写入可先落地但不参与生成）；
  设置页的模型菜单要小改 `ModelMenu` 或包一层，让其能表达「跟随默认」。
- 留下的债：`getConfigLoadKind() === 'corrupt'` 时按「回落默认」处理，配置坏时用户看到的不是原因而是默认文案；
  这是与 `resolveAvailability` 早先做的「配置坏就放行（不拦）」一致的口径，不新增诊断入口。
- 需要注意：最近事项的一句话**复用原版 `compaction.ts` 的摘要能力**（第 7 节）——`summarize` 是原版文件里的一处 `export` 加一个可选参数，
  不是二开手写 `streamChat`；存量违约 `board-closeout-memory.ts:272`（二开文件）与 `memory-consolidate.ts:39`（上游文件，但二开已重写大半）本次不改。
- 未定：上一版 4 个待拍板点（最近事项归纳走 `runTurn` 还是复用原版 `compaction.summarize`（第 7 节） / 粒度是否一会话一条 /
  三组退场为状态位 + 已完成折叠的最终形态 / 内存缓存不落盘）用户尚未逐条答复；本 note 的做法按推荐默认写，用户回复后要回来更新。

## 6. 怎么验证

- 阶段 A（界面 + mock）：`pnpm dev:renderer` 开 `http://127.0.0.1:5173`，在预览里切 mock 场景，断言：
  - `normal` 显示一条事项一句人话 + 状态位 + 可展开的关联卡/关联会话；点集卡走 `boardScreen = detail`，点会话切会话；
  - `empty` / `noCache` / `summarizing` / `modelUnavailable` / `error` / `long` / `dup` 各切一次都能看到对应态，无 console.error；
  - 每条事项只有一行，归类卡不单独成行（数据里 `cardType:'category'` 的卡不占一行）；
  - 窗口拉窄 / 矮窗口（`max-height: 620px`）一次，看折行与折叠（复用既有 `@media (max-height:620px)` 档）。
- 阶段 B/C（主进程）：新增判据静态扫描 `items-summarize.ts` 读 `getConfig().items.modelRef` 且用 `resolveModelRefOrNull ... ?? resolveDefaultModel()`；
  设置页写 `config.set({items:{modelRef}})` 后 `config.json` 出现 `items.modelRef`，删掉该键后回落到 `models.activeModelId`；
  `i18n` 判据（`.deva/qa/check-i18n-keys.cjs`）中英键集一致；`items-overview` 既有静态判据（不出现 `listCards(`、不出现第二个硬编码 7）仍绿；
  静态判据再加一条：`items-summarize.ts` 里**不出现 `streamChat`**，只 import `compaction.ts` 的 `summarize`。

## 7. 模型调用：复用原版 `compaction.summarize`，不另造抽象（用户 2026-12-17 更正 + 上游合并约束）

用户先问「能不能抽象出来、我需要复用这个模型调用」，随后更正本意：「**我说的复用，是指复用原版的会话中的模型调用、会话压缩等能力，不是二开手写哪些**」，
并追加硬约束「**抽象要保证合并上游原版的时候能够轻松解决冲突，不要重耦合**」。

### 7.1 结论：最小可复用点 = 上游原版 `compaction.ts` 的 `summarize` 加一行 `export`

`compaction.ts` 的 `summarize`（`:494`，**上游原版、当前与 `upstream/main` 逐字节一致**）就是「带超时 + 可重试/致命分类 + 退避 + 非正常收尾判定 + 空正文判定」的一条现成实现——
它已经具备第 1 轮方案里想自己写的那套全部能力，**没有理由再抄一遍**。

- **不改的地方**：`summarize` 的函数体一行不动（超时 `SUMMARY_TIMEOUT_MS`=300s、重试 `SUMMARY_MAX_RETRY`=3、退避 `min(1000·2^n, 8000)`、`fatal`/`retryable`/`interrupted` 判定、`SummaryAborted` 语义）；
  `compactSession`、`pickBoundary`、`buildTranscript`、`summaryHeader`、`SUMMARY_SYSTEM_ZH/EN` 全部不动。**`providers/` 层不动。**
- **只改一行**：`async function summarize(` → `export async function summarize(`（`compaction.ts:494`）。外加它的异常类 `class SummaryAborted`（`:486`）如需被调用方 `instanceof`，也加 `export`（不加也能用：调用方按 message 判「已中止」）。
- **参数直接复用现成六个** `(model, transcript, locale, signal, midTurn=false, sessionId='')`——`transcript` 就是「给模型的物料」本身，`midTurn` 决定是否拼「任务仍在进行中」的提示，`sessionId` 供网关固定会话路由（`providers/opencode.ts`）。
  原来留给压缩的专属措辞（`SUMMARY_SYSTEM_ZH` 那句「你是一个对话压缩器…」）在最近事项这里恰好就是「把这几条活动压成一句人话」，口径一致，**不再造第二套 system**。

**一行 export 的上游冲突面**：`compaction.ts` 在 `upstream/main` 上最后一次改动是 `7f7dffd`（上下文卡片分项）；上游自我们分叉后**没有**新提交碰它。
「给 private 函数加 `export`」是最不容易冲突的改动形态（同一行内容变化、行数不变）；即便上游改了同一行，也只是同一行上的两方改动，解冲突时保留 `export` 即可。
对比：要是按原方向新建 `model-oneshot.ts` 并把 5 处 `streamChat` 循环全迁进去，改的是 `git.ts`（上游原版）与 `compaction.ts`（上游原版）两处函数体，冲突面是「两处整段函数级别的重写」。

### 7.2 各方案在上游合并上的冲突面对比（先 `git cat-file -e upstream/main:<path>` 核实过）

| 方案 | 碰哪些文件 | 上游原版？ | 冲突面 | 结论 |
| --- | --- | --- | --- | --- |
| **A（推荐）复用 `compaction.summarize`** | `compaction.ts:494` 加 `export`（+ `:486` `SummaryAborted` 可选） | ✅ 上游原版（与 `upstream/main` 逐字节一致） | **1 行**，函数体不动；上游改同一行的概率极低 | ✅ 采纳 |
| B 走 `runTurn` 产一句话 | `chat-turns.ts`（上游原版，二开已改约 273 行）+ 一个空壳会话 | ✅ 上游原版 | `runTurn` 必往 `session.messages` push user/assistant（`chat-turns.ts:1050`），要么污染真实会话，要么造「假会话」并处理其 `notices`/`updatedAt`/左侧列表排序——**把简单的事做复杂** | ❌ 否 |
| C 新建 `model-oneshot.ts` 收口 5 处 `streamChat` | 新文件 + `compaction.ts`/`memory-consolidate.ts`/`git.ts` 三处函数体重写 | 其中 3 个上游原版 | 大：`git.ts` 的 `git:generate-commit-message` 整段（delta 推送、取消、部分保留）都要改 | ❌ 否（用户已否「另起一套」） |
| D 把 `compactSession` 整套搬来产一句话 | `compaction.ts` 至少加导出 `pickBoundary`/`summaryHeader`/`modelView` 多处 | ✅ 原版 | 多处导出 + 语义不符（`compactSession` 要 `StoredSession`，会把摘要写进会话记录） | ❌ 否 |

### 7.3 最近事项归纳的调用路径（二开手写成分压到最低）

```
主进程（items-summarize.ts，二开新文件，阶段 C 才建）
  1. 选模型：resolveModelRefOrNull(getConfig().items?.modelRef) ?? resolveDefaultModel()   // 原版 model-resolve.ts:96 / :148
     └─ 都 null → 不出 AI 一句话，界面出规则文案（不报错不空白）
  2. 组装物料：把「事项（标题 + 关联卡 + 最近会话摘录）」拼成一串纯文本（相当于一次极短的 transcript）
  3. 调原版能力：await summarize(model, materialText, locale, signal, /*midTurn*/ false, /*sessionId*/ '')
     └─ 超时 / 重试 / 错误分类 / 非正常收尾 / 空正文 全部由 summarize 内部承担（不复制）
  4. 拿一句话：summarize 返回已 trim 的纯文本；调用方只管「像不像一句人话」（长度上限、单行、去 markdown）
  5. 解析校验：首行截断、超长丢弃、失败回落规则文案（不进缓存、不写会话历史）
  6. 缓存：内存 `Map` 键 = 事项指纹（id + updatedAt 集合），本轮内有效、不落盘
```

取物料 → 走 `summarize` → 等结果 → 拿到一句 → 校验 → 用：

1. **取物料**：从 `items-overview.ts` 的三组（等你处理 / 进行中 / 已完成）里，把每条事项的 `title + 关联卡标题/状态 + 最近几条会话摘录`
   拼成一段纯文本，它就是 `summarize` 的 `transcript` 参数。
2. **走原版能力**：`await summarize(model, materialText, locale, signal, false, '')`（`compaction.ts:494`）。
   超时（300s）、重试（3 次、退避）、错误分类（fatal / retryable）、流异常收尾（`stopReason` 非正常）、空正文判定，**全部照旧由它承担**，调用方不复制一行。
3. **拿一句话**：`summarize` 返回的已是 trim 过的摘要正文（`summaryHeader` 不取，那是写进对话消息的前缀，用户看到会不通顺）。
   调用方只做「像不像一句人话」的收窄：取首行 / 截到第一个换行、长度上限（如 40 字）、去掉 Markdown 包装。
4. **校验**：空串 / 超长 / 解析不到 → 视为失败 → 界面回落**规则文案**（不弹窗、不写会话历史、不进缓存）。
5. **缓存**：内存 `Map` 键 = 该事项的指纹（关联卡 id + 会话 id + 各自 `updatedAt` 的集合）；同一指纹只调一次，不落盘、重启即失效。

模型选择走原版同一条解析链：`resolveModelRefOrNull(getConfig().items?.modelRef) ?? resolveDefaultModel()`（`model-resolve.ts:96` / `:148`）；
两者都 `null` → 不调模型，界面出规则文案（第 3.3 节已定）。

**边界**：
- `agent-loop.ts:633` 的 `streamChat` 是真会话循环（`runTurn` 本体），**不纳入、不动**；
- `providers/` 层（`streamChat` / 适配器 / `sse.ts` 空闲看门狗 / 密钥三态）**保持不动**；
- `compaction.ts` 除那一行 `export` 外一行不改（`summaryHeader`、`compactSession`、`pickBoundary`、`buildTranscript`、`SUMMARY_SYSTEM_*` 原样）。

### 7.4 与 `r_3156e0e5`（要模型出内容一律走会话 `runTurn`）的关系

原规则 `r_3156e0e5` 是「**要模型出内容一律走会话 `runTurn`，禁自拼 `streamChat`**」。
`runTurn` 必往 `session.messages` push user/assistant（`chat-turns.ts:1050`），所以「最近事项一句话」这种**不入对话**的产物只能走旁路。
本方案不扩大例外，反而把它**收紧**：

- 「模型出内容」的**正规路径仍是 `runTurn`**——会话内的一切生成（回复、工具调用、结项候选、成员交差）继续走 `runTurn`，这条规则不松动。
- 「**旁路一次性调用**」是原规则唯一的例外；本方案把这个例外的**实现收敛到一处**：原版 `compaction.summarize`（一处 `export`），
  不再有新文件再写第五个 `for await (const ev of streamChat(...))`。
- 于是 **「例外」从一个「五个地方各写各的」变成「一个被原版函数承载的单点」**——`items-summarize.ts` 不自己拼请求、不自己判错误、不自己重试，
  只是 `import { summarize } from './compaction'`。规则的可审计性反而更强：`grep -n "streamChat(" main/services` 未来新增的命中数应为 **0**。

### 7.5 存量两处（`board-closeout-memory.ts:272` / `memory-consolidate.ts:39`）要不要顺手收口

`git cat-file -e upstream/main:<path>` 核实：`board-closeout-memory.ts` 是**二开新文件**（上游无）；`memory-consolidate.ts` 是**上游原版**，
但二开已重写（295 → 91 行，`askMemoryModel` 留在原地且与上游版本同字）；`memory-tidy.ts` 是上游原版（它 `import { askMemoryModel }`，二开未动）。
- 两处**本轮不动**：它们不是「手写烂」——`askMemoryModel` 本身上游原版就有，有自己的超时/错误语义；动 `memory-consolidate.ts` 要碰上游原版文件（加冲突面）、
  还要连带上游原版的 `memory-tidy.ts`，超出「最近事项一句话」的范围。
- **建议顺序**：先落 `items-summarize` 用它（第 7.3 节），**确认这条路真跑通**（不写会话历史、超时重试正确、模型不可用回落规则文案），再另起一卡分别评估：
  - `board-closeout-memory` A 路（二开文件，无冲突面问题）可改为 `summarize(model, material, locale, signal, false, '')` + 后置 JSON 解析，随时能迁；
  - `memory-consolidate.ts`（上游原版，二开已重写）迁移会碰原版文件，**要单独评估**是否值得（`memory-tidy.ts` 是上游原版 import 它，迁移要连 `memory-tidy` 一起动，冲突面不小）。
- 风险：`summarize` 与 `askMemoryModel` 的失败语义不同（前者有 3 次重试与更严格的 `stopReason` 收尾判定，后者无重试、超时文案是 `请求超时`），
  若迁过去，失败行为会变（多一次重试、错误文案换成摘要口径），要单独决定并补测试，不能当「等价替换」。

### 7.6 为什么这样做 / 替代方案 / 后果 / 怎么验证
- **为什么这样做**：`summarize` 是原版现成的、已过上线考验的「一次性问模型」实现（超时+重试+错误分类+非法收尾判定全都在），复用它 = 零新抽象、零新措辞、上游冲突面 = 1 行 `export`。
- **替代方案**：C 新建 `model-oneshot.ts` 收口 5 处（用户明确否掉：又一套自造，且要重写 `git.ts` / `memory-consolidate.ts` 两处上游原版的函数体）；B 走 `runTurn`（污染会话历史 / 要造壳会话）；D 搬 `compactSession`（要 `StoredSession`、会把摘要写进会话记录）。
- **后果**：换来了上游冲突面极小、不新增文案与错误分类逻辑；牺牲了 `items-summarize` 不能自定义 system prompt（就是压缩用的那套 system，对「一句话事项」而言够用且口径一致）；留下的债：`summaryHeader('between')` 的「以下是此前对话的摘要…」是给对话用的开场白，若直接显示用户会看不懂——**因此只取 `summarize` 返回的摘要正文，不取 `summaryHeader`**（summaryHeader 是写进对话消息的前缀，我们不用）。
- **怎么验证**：静态：`git diff upstream/main -- apps/desktop/src/main/services/compaction.ts` 应只有 `export` 一行；`grep -n "streamChat(" apps/desktop/src/main/services/items-summarize.ts` 应为空；
  运行：失败分支（断流/超时/空正文）复用 `summarize` 既有错误文案（`摘要请求超过 300s 仍未完成`、`模型没有返回摘要正文（可能只输出了思维链，或被内容策略拦截）` 等）；
  回归：`pnpm typecheck`。

