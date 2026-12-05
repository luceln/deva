# 真机验收：C 修复（扫描器 purpose 判据）+ 结项卡浮底

- 验收人：验收（独立复验，只跑真机 + 真实数据）
- 时间：2026-12-05 21:57 ~ 22:40
- 环境：dev 实例 `http://127.0.0.1:5173` + CDP `127.0.0.1:9500`，数据目录 `C:\Users\lucel\.deva-plus-dev`
- 被测改动：`apps/desktop/src/main/services/board-closeout-launch.ts`、`apps/desktop/src/main/services/chat-display.ts`

## 结论

| 项 | 结果 |
| --- | --- |
| C：`activeModelId=null` + 1 个可用 provider → 点结项成功出卡 | **通过**（不再报「还没有可用的模型」，1/2） |
| C：扫描判据真的换成 `purpose`（不是 `kind`） | **通过**（反证实验见下） |
| 浮底：pending 结项卡重开后落在最底部 | **通过**（块级数据 + DOM 双重取证） |
| 浮底：确认入库后卡变 done、不再浮底、留原位 | **通过**（块级数据：done 卡停在原锚点 idx=8，末块是 text） |
| 其它卡型（reqcard/reqdraft/reqdecision/reqadvance）顺序未受影响 | **通过**（全库 60 会话扫描，块 `mi` 均单调） |
| 未删任何 provider、密钥未被触碰 | 通过（`secrets.json` 本地密钥 1 条，测试前后一致） |

无阻断问题，两项改动均可交付。

## 一、重建证据

- 源码 mtime：`board-closeout-launch.ts` 21:47:56、`chat-display.ts` 21:55:07
- `cd apps/desktop && pnpm build` → `✓ built in 6.82s`，产物 `out/main/index.js` **21:57:48**（1467531 bytes）
- 产物 grep：`firstEnabledModelId`=3、`isUsableLlmProvider`=3、`floatPendingCloseouts`=2（均 > 0）

## 二、C 复验（上次失败点）

### 场景构造（未删 provider、未动密钥）

```json
activeModelId: null
enabled providers: 1 → custom-1796470649537  purpose=llm  kind=custom  models=[gpt-6.1-sol(enabled)]
provider 总数 12（原样保留）
```

### 结果：成功出卡

点 `#1「迁卡后会话不知道该换号」` 的「结项」：

```
结果: {"chat":true,"ms":463}
会话首行: 结项 #1 迁卡后会话不知道该换号
```

- **463ms 跳进会话**，无「还没有可用的模型」、无「暂时打不开结项对话」。
- AI 正常跑完并出卡：**235s**，四组共 10 条候选（`{"ms":234925,"n":10}`）。
- 会话落盘 `model = "custom-1796470649537:gpt-6.1-sol"`（`sess_mxahbpep_1.json`）。`activeModelId` 是 null，
  卡也没有来源会话，**这个 model 只可能来自第三层 `firstAvailableModel()` 扫描**——扫描确实取到了 provider。

### 判据反证：`purpose` 而非 `kind`

为证明扫描判据真的换成了 `purpose`（而不是仍看 `kind`，只是碰巧能过），构造反例：
`activeModelId=null` + 唯一启用 provider 的 `purpose` 改成 `image`（`kind` 仍是 `custom`），点 `#4` 结项：

```
launch: {"ok":false,"reason":"no-model","message":"没有可用模型，无法发起结项对话"}
日志 73 行: [board-closeout] 无可用模型：会话模型=卡无来源会话，全局默认=未选（activeModelId 为空），
            扫描=1 个已启用服务商都不是对话用途（purpose≠llm）
```

- 日志走的是「都不是对话用途（purpose≠llm）」分支，**不再是旧的「有 1 个可用服务商（异常）」**。
- 说明 `firstAvailableModel` 与 `describeScan` 已共用 `isUsableLlmProvider`、判据为 `purpose`。

> 说明：成功路径不打日志（源码 `launchCloseoutConversation` 成功分支无 `console.*`），
> 所以「日志显示扫到该 provider」在成功时看不到。上面的反证实验是等价的、可观察的证据。

## 三、浮底复验

### 关键场景：卡锚在最早一轮，其后还有两轮

用 `#2「board_create 没读 project 参数」`：点结项出 pending 卡（117s，5 条候选）后，
在**同一会话**发一句普通消息（「请用一句话说明你刚才做了什么」），AI 又跑一轮，产生了卡之后的块。

**块级证据**（`window.deva.chat.loadSession('sess_mxahsq37_4')`，走的是主进程 `displayOf` → `floatPendingCloseouts` 的同一条路径）：

```
确认前（pending）:  msgs=4, totalBlocks=13, reqcloseout idx=8
确认后（done）:     msgs=4, totalBlocks=13, reqcloseout idx=8, lastBlocks=[todolist, text(mi=3), text(mi=3)]
```

- pending 时卡 idx=8（靠后），确认后 done 卡**仍在 idx=8**、末尾是 text——即 done 后**不再被搬动**。
- 对照 `sess_mxafvh5r_1`（另一张 pending 卡，其后有 2 轮）：`reqcloseout pending idx=12 / 共 13`，`isLast=true`，末尾三块 `[todolist, text, reqcloseout:pending]`。

**DOM 证据**（切走再切回、重启后各看一次）：会话 `.cf-msgs__inner` 四块，卡始终在 `i=3`（最后一块）。

**坑里的一条**：`floatPendingCloseouts` 是**渲染期**逻辑（`displayOf` 里调用），所以「重开会话」与「刷新」都能触发，
但**不落盘**。这符合实现注释里写的语义，不是缺陷。

### 确认入库后回原位

点「确认入库」→ `已结项`，卡由 pending 变 done；块总数不变（13），卡仍在 idx=8（它原本的锚点位置），
没有被浮到底之后的残留位移。`board.json` 对应卡 `closedAt=1796480217322`、`closeout` 四组落盘、`milestones 0→1`。

### 其它卡型未受影响

全库 60 个会话扫描（`chat.loadSession` 逐个取块）：

```
qa-reqprop-*      → reqadvance     块 mi 单调 true
qa-bdup-*         → reqcard       块 mi 单调 true
qa-m2-*           → reqcard       块 mi 单调 true
qa-rp-*/qa-tr-*   → reqdraft       块 mi 单调 true
sess_uiverify_*   → reqdraft+reqdecision  块 mi 单调 true
```

除 `reqcloseout` 外，其它块的消息序 `mi` 一律单调不减 —— 浮底没有搬动任何其它卡型。

## 四、环境与数据

- 测试前备份：`.loop/ac8/bak/config.orig.json`、`board.orig.json`；复测第二场景另存 `config.c-restore.json`。
- **config 已恢复**：`activeModelId=custom-1796470649537:gpt-6.1-sol`，provider 12 个、仅该 provider 启用、`purpose=llm`；
  恢复后重启 dev 复核 `active` 已生效。
- **密钥未动**：全程未点「删除服务商」，`secrets.json` 本地密钥始终是 `custom-1796470649537` 1 条（上次 D 测试被删的那把，用户已重填）。
- `board.json` 的改动只有两次我按任务要求做的「确认入库」（`#1`、`#2`），无其它变化。
- 一次性脚本 `.loop/ac8/*.cjs` 与截图目录已清理（备份目录 `bak/` 保留）。

## 五、遗留 / 需知会

1. **验收过程本身新增了两张已结项卡**（`#1` 迁卡后会话不知道该换号、`#2` board_create 没读 project 参数），
   都是我用真机点「确认入库」结的，`:closeout` 与 `milestones` 已落盘。如需保留原状请自行回滚（我不做 git 写操作）。
2. **`sess_mxafvh5r_1` 里还留着一张 pending 结项卡**（`#1`，21:19 那次重新分析留下的），我没点确认入库。
   它是有意留下的浮底样本；若不需要可自行在卡上取消。
3. `describeScan` 的「异常」文案仍保留（扫描成功时不会打印，属不可达分支之外的措辞）。
   现在两处共用 `isUsableLlmProvider`，这句「异常」在真实调用里已不可能出现，属**无害但残**的文案。未改（不改产品代码）。
4. `board-closeout-memory.ts:272` 的 A 路（会话不存在回退）仍自拼 `streamChat`，本轮未验（与本次改动无关）。