# 验收：结项重新分析 + 模型 B/C 真机复验

日期：2026-12-05
环境：dev 真机 `127.0.0.1:5173` / CDP `:9500`，数据目录 `~/.deva-plus-dev`
验证人：验收（独立复现，不采信实现说明与 mock）

## 结论速览

| 项 | 结果 |
| --- | --- |
| A 重新分析 | **通过**（含「不写板」「同一张卡回填」「无第二张卡」） |
| B no-model 提示 | **通过**（文案正确 + 诊断日志精确） |
| C 兜底扫第一个可用 | **失败**（扫描器判据用错字段，两次复现） |
| D 删激活 provider 自动重选 | **通过** |

**另有一处我造成的副作用，需你处理**：测 D 时在界面「删除服务商」把 `custom-1796470649537` 删掉，`removeProvider` 会连带删除它的密钥（`secrets.delete`）。`secrets.json` 里 `custom-1796470649537` 那条已消失（剩 5 条 `remote:*`）。config 已恢复成原样，但**密钥无法恢复，需要重新填写**。

## 重建证据

- `apps/desktop/out/main/index.js`（构建产物，未入库）：**21:16:04**（`pnpm build` 后）
- `grep -c reanalyze out/main/index.js` = **4**
- `grep -c launchCloseoutConversation out/main/index.js` = **2**
- `grep -c firstAvailableModel out/main/index.js` = **2**
- 启动日志新增崩溃取证路径（本次改动在产物里）：
  `[crash] 崩溃日志：C:\Users\lucel\AppData\Roaming\devaplus\dev\logs\main-crash.log`
  `[crash] minidump 目录：…\Crashpad`

## A. 重新分析 —— 通过

### 准备
项目「实跑-看板多项目」的 `#1 迁卡后会话不知道该换号`（building，无 sessionId，无留痕）。
为便于判断候选是否基于真实留痕，先加一条评论（验收素材）。board.json 基线：`mtime 21:18:50.070 / size 24170 / closedAt null / comments 1`。

### 出 pending 卡
点「结项」→ 0.6 s 跳会话（新建「结项 #1 …」）→ AI 跑 **237 s** 出结项卡：四组齐全共 **12 条**，内容紧扣我刚加的评论。

### 点「重新分析」
- 弹确认框，文案正确：`重新分析会覆盖当前的候选 / 你已经改过的候选会被新分析结果替换，改过的内容不保留。要继续吗？`，按钮「取消 / 重新分析」。
- 点确认后 **0.6 s 内**：卡内候选输入框 12 → **0**、确认框关闭。截图为证：卡上显示「Deva 正在分析这张卡的留痕…（读评论 / 汇决策 / 拟候选）」转圈 + 会话新增「重新分析结项：#1 …」通知，AI 已起新一轮。
- **board.json 完全未变**：`mtime 21:18:50.070`、`size 24170`、`closedAt null`、`closeout null` —— 从点开结项到重新分析结束都没变过一次。

### 回填
- **140 s** 后新四组回填：**9 条**（3/2/2/2）。
- **只有一块「结项提议」**（DOM 计数 = 1），`reqcard__co-body` 容器 1 个，**没有第二块、没有「已被取代」文案**。
- 内容**确实变了**（不只是复述）：旧 12 条 → 新 9 条，精简了重复，新增可执行验收建议（如「迁卡验收应覆盖已有指派会话，并设置目标项目旧号被另一张卡占用的场景」）。
- 会话里 AI 自述：「已重新分析并回填到原结项卡，四组共 9 条，未新建第二张卡。」

> 耗时汇总：首次出卡 237 s、重新分析回填 140 s（gpt-6.1-sol，思考型，偏慢但可用）。

## B. no-model 提示 —— 通过

做法：停用唯一 provider + `activeModelId=null`，重启 dev（主进程缓存 config，运行中改文件不生效）。

点 building 卡「结项」：
- Toast（出现 4 次/toast 容器）：**「还没有可用的模型，请先到设置里选择模型后再结项」**
- **没有**出现「暂时打不开结项对话，请稍后重试」
- 未跳会话
- dev.log 诊断原文：
  `[board-closeout] 无可用模型：会话模型=卡无来源会话，全局默认=未选（activeModelId 为空），扫描=12 个服务商全部已停用`

## C. 兜底扫第一个可用 —— **失败（缺陷）**

做法：`activeModelId=null`，保留 1 个 `enabled` provider（`custom-1796470649537`，`purpose=llm`，模型 `gpt-6.1-sol` enabled），重启 dev。**两次独立复现**结果一致。

点 building 卡「结项」：
- 结果：**仍弹「还没有可用的模型」**（`no-model`），没有跳会话、没有扫到可用模型。
- dev.log 原文：
  `[board-closeout] 无可用模型：会话模型=卡无来源会话，全局默认=未选（activeModelId 为空），扫描=有 1 个可用服务商（异常）`

### 根因（已定位到行）

`board-closeout-launch.ts:146` 的 `firstAvailableModel()` 用 **`kind`** 判「是不是对话模型」：

```ts
if (typeof p.kind === 'string' && p.kind !== 'llm' && p.kind !== 'chat') continue
```

但产品里 provider 的 `kind` 实际取值是 `custom`（`store/models.tsx:430` 新建自定义服务商）/ `official`（预置），**没有一处是 `llm` / `chat`**；真正表示「对话用途」的字段是 **`purpose`**，产品既有判据是：

```ts
// store/models.tsx:99 pickFirstUsableModel
if (!p.enabled || (p.purpose ?? 'llm') !== 'llm') continue
```

结果：**扫描把每一个真实 provider 都跳过了**，C 场景必然落回 `no-model`。注释里写的「判据与 `model-resolve.ts` 的 `resolveRefStrict` 逐字一致」并不成立——`resolveRefStrict` 不看 `kind`。

同一文件 `describeScan()` 用的是**宽判据**（只看 enabled + 有模型，不看 kind/purpose），所以才会打出「有 1 个可用服务商（异常）」这种和结果自相矛盾的日志。

修法（供参考，我没改）：把 `kind` 判断换成 `(p.purpose ?? 'llm') !== 'llm'` 跳过，与 `pickFirstUsableModel` / `resolveRefStrict` 对齐；`describeScan` 与扫描器共用同一判据。

## D. 删激活 provider 自动重选 —— 通过

做法：造两个可用 provider（`custom-1796470649537` 激活 + `custom-1796500000000` 备用，均 `purpose=llm`/`enabled=true`/有 enabled 模型），重启后在**真机设置页**点开激活的「自定义服务商」→「删除服务商」→ 确认框点「删除」。

结果：
- config 立即从 `custom-1796470649537:gpt-6.1-sol` 变为 **`custom-1796500000000:gpt-6.1-sol`**；provider 列表只剩备用那一个。
- 界面**没有**出现「选择模型 / 尚未选择模型」；输入框旁显示「缺少密钥 1」（备用 provider 本来就没配密钥，属真实状态，不是退回未选）。
- 会话列表出现「1 个会话的模型不可用，点这里一起换掉」——旧会话引用悬空提示，符合预期。

> 注意：D 的成功走的是 `store/models.tsx` 的 `removeProvider` → `pickFirstUsableModel`（用 `purpose`，正确）。它和 C 是两条不同代码路径，所以 D 通过、C 失败并不矛盾。

## 与预期不符之处

1. **C 失败**（上面已详述，根因 `firstAvailableModel` 用 `kind` 而非 `purpose`）。
2. `describeScan()` 与 `firstAvailableModel()` 判据不一致，日志会自相矛盾（「有可用服务商（异常）」却报无可用模型）。
3. 结项出卡偏慢（237 s / 140 s），且「处理中」计数与「已处理 N 分」在重跑时显示旧值（截图可见「已处理 3 分 55 秒」出现在重新分析刚开始时）——不影响功能，仅观感。
4. **我的副作用**：D 测试删 provider 连带删掉了 `custom-1796470649537` 的密钥，需重填。

## 环境恢复情况

- `~/.deva-plus-dev/config.json` 已用测试前备份还原（`activeModelId=custom-1796470649537:gpt-6.1-sol`，12 个 provider，仅该 provider 启用）。
- **密钥未能还原**：`secrets.json` 里 `custom-1796470649537` 已不存在（剩 5 条 `remote:*`）。
- `board.json` 未被任何测试改动（全程 `mtime 21:18:50.070`）。
- 备份文件留在 `.loop/ac7/bak/`：`config.orig.json` / `config.b1.json` / `config.beforeD.json` / `board.orig.json`。
- dev 已重启，`activeModelId` 生效。

## 复验方式（你可自行重跑）

C 的最小复现：
1. `~/.deva-plus-dev/config.json`：`models.activeModelId = null`，确保至少一个 `enabled:true` 且 `purpose:"llm"`、有 `enabled:true` 模型的 provider。
2. 重启 dev。
3. 看板点任一 building 卡「结项」→ 现报「还没有可用的模型」；dev.log 出现「扫描=有 N 个可用服务商（异常）」。