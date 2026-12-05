# 真机终验：Bug1 / Bug4 / Bug6 / Bug3（+ 顺带 Bug2）

- 验收人：验收（独立真机复验，只跑界面 + 真实数据）
- 时间：2026-12-05 22:42 ~ 23:10
- 环境：dev 实例 `http://127.0.0.1:5173` + CDP `127.0.0.1:9500`，数据目录 `C:\Users\lucel\.deva-plus-dev`
- 被测改动：`board-closeout-launch.ts`、`req-proposal.ts`、`req-resolve.ts`、`chat-display.ts`（+ 界面 `RequirementCards.tsx`）

## 结论

| 项 | 结果 |
| --- | --- |
| **Bug1** 会话模型失效 → 兜底写回并真起轮出卡 | **通过** |
| **Bug4** 四组全空 → 确认入库被拒、board 零变化 | **通过** |
| **Bug6** 候选态逐条删空 → 不进「分析中」、底栏仍在 | **通过** |
| **Bug3** 无可用模型 → 重新分析明确拒绝、不卡分析中 | **通过** |
| （顺带）**Bug2** 同会话有 reqdraft 时回填归属 | **通过** |

四项全过，无阻断问题。

## 重建证据

- 源码 mtime：`board-closeout-launch.ts` 22:35:52、`req-proposal.ts` 22:33:19、`req-resolve.ts` 22:34:22（`chat-display.ts` 21:55:07 未再变）
- `cd apps/desktop && pnpm build` → `✓ built in 5.14s`，产物 `out/main/index.js` **22:42:32**（1468175 bytes），晚于全部源码 mtime
- 重启后主进程读到新 config：`activeModelId=custom-1796470649537:gpt-6.1-sol`

## 一、Bug1 —— 会话模型失效，兜底写回后真能起轮（通过）

### 构造（未删任何 provider / 密钥）

现有 5 张 building 卡都没有来源会话，因此借一张**本来就有来源会话**的卡：

1. 备份 `board.json` 后，把 `#14「QA-TR 用例」`（`projectId=default`）的 `column: clarify → building`、`draft: true → false`（都是真实字段，走 board.json 直改；主进程需重启才读到，已重启）。
2. 该卡来源会话 `qa-tr-1796381486875` 的 `model` **天然失效** —— 指向 provider `custom-1795955215736`（配置里已不存在）：

```
结项前会话 model: "custom-1795955215736:gpt-6-luna"
该 provider 存在? false
全局 activeModelId: custom-1796470649537:gpt-6.1-sol   ← 可用
```

### 结果

```
目标卡: {"head":"#14 QA-TR 用例","hasClose":true}
点结项后: {"chat":true,"ms":453}          ← 453ms 跳进会话，无「模型不可用」、无「没有可用模型」
结项后会话 model: "custom-1796470649537:gpt-6.1-sol"   ← 主进程写回成功
出卡: {"ms":123465,"n":4}                 ← AI 真跑 123s，四组共 4 条候选
```

- 起轮前 `session.model` 已被写回扫描/兜底到的可用模型（`board-propose-launch` 那段「会话存的模型若已失效，起轮前必须写回」确实生效）。
- **无**「模型不可用」报错，AI 正常跑完出卡 —— 这正是 Bug1 要验的核心路径。

## 二、Bug4 —— 四组全空的结项被拦（通过）

同一张 `#14` 的 pending 结项卡上，逐条点「删除」把四组清空：

```
删了 4 次 → {"edits":0,"nonEmpty":0,"analyzing":false,"btns":[...,"重新分析","确认入库"]}
确认入库按钮: {"x":1128,"y":603}
```

点「确认入库」后：

```
hasEmptyTip: true
toast: ["至少填写一组结项内容再入库"]      ← 人话提示
edits: 0, 按钮仍在: ["取消","重新分析","确认入库"]   ← 块仍是 pending、可继续操作
测试前 board: {"seq":14,"column":"building","closedAt":null,"closeout":null,"milestones":0}
测试后 board: {"seq":14,"column":"building","closedAt":null,"closeout":null,"milestones":0}
board mtime/size: 1796481862964.8325 27171 | 未变: true
```

`board.json` 的 **mtime 与 size 完全相同**（零变化）、卡没移出看板、块仍 pending。

## 三、Bug6 —— 候选态删空不误入「分析中」（通过）

同一张结项卡有 4 条候选（`stable1:1 stable2:1 improve1:1 improve2:1`），逐条删、**每删一条都抓一次状态**：

```
删前: {"edits":4,"nonEmpty":4,"analyzing":false, btns:[添加一条×4, 重新分析, 取消, 确认入库]}
删了 4 条。逐步状态:
  误入分析中的步数: 0 (无)
  最后状态: {"step":4,"edits":0,"nonEmpty":0,"analyzing":false,"hasConfirm":true,"hasReanalyze":true}
点「添加一条」后: {"edits":1,"analyzing":false}
最终: {"analyzing":false,"btns":[添加一条×4, 重新分析, 取消, 确认入库]}
```

- **全程 0 步**误入「正在分析这张卡的留痕…」转圈。
- 删空后底栏「确认入库 / 重新分析 / 取消」仍在，点「添加一条」能立刻加回空行（`edits 0 → 1`）—— 没有「无出路」。
- `touched` 标记（`RequirementCards.tsx:797/819`）的作用在真机上成立。

## 四、Bug3 —— 重新分析无可用模型时明确拒绝（通过）

### 构造

`config.json`：`activeModelId=null`，且唯一 provider 置 `enabled:false`（**不删 provider、不动密钥**）。
此时该会话 model（Bug1 写回的 `custom-1796470649537:gpt-6.1-sol`）指向的 provider 也已停用 → `resolveModelRefOrNull` 返回 null，全局默认也是 null。重启 dev 生效（`config: {"active":null,"en":0}`）。

### 结果

```
点前: {"analyzing":false,"btns":["取消","重新分析","取消","确认入库"],"edits":4}
确认框: {"x":791,"y":457}                      ← 先弹「会覆盖当前候选」确认，正确
点后界面:
  toast: ["没有可用模型，无法重新分析——请先在设置里选一个模型"]     ← 人话，带下一步
  analyzing: false,  noModel: true,  upstream: false                ← 无笼统上游错
  btns: ["取消","重新分析","取消","确认入库"], edits: 4              ← 卡没进分析中、仍可再点
边车 before: [{"st":"pending","refresh":null},{"st":"pending","refresh":null}]
边车 after : [{"st":"pending","refresh":null},{"st":"pending","refresh":null}] | 未变: true
```

- 提示是「请先在设置里选一个模型」，**不是**「暂时打不开 / 稍后重试」这类笼统 upstream 文案。
- 边车**完全未改**（四组原样留着、没有 `refresh` 指针），卡没卡在「分析中」。

## 五、顺带验到的 Bug2（回填归属）

该会话同时有 `reqdraft`（`call_450ce…`，`#14` 的建卡草稿）与 `reqcloseout` 两条提议，正好是 Bug2 的危险场景。点「重新分析」：

```
点后边车（分析中）:
  call_450ce… reqdraft    st=pending refresh=null  counts={}              ← 完全未动
  call_78fe3… reqcloseout st=pending refresh=yes   counts 四组=0           ← 只有它被打回
回填（102s，5 条）后边车:
  call_450ce… reqdraft    st=pending refresh=null  counts={}              ← 仍未动
  call_78fe3… reqcloseout st=pending refresh=null  counts={stable1:2,stable2:1,improve1:1,improve2:1}
会话里结项卡块数: {"blocks":6,"coCount":1}                                  ← 没有第二张卡
```

回填**只落到 `reqcloseout` 那条**，`reqdraft` 未被吸走、未被覆盖；`refresh` 用完即清；会话里只有 1 块结项卡。
（`registerReqProposal` 的 `props[id]?.seed.kind === seed.kind` 判断在真机上起作用。）

## 六、数据恢复

| 项 | 状态 |
| --- | --- |
| `config.json` | **与备份逐字节一致**（`activeModelId=custom-1796470649537:gpt-6.1-sol`），重启后复核生效 |
| `board.json` | **与备份逐字节一致**（`#14` 回到 `draft:true / column:clarify`），重启后主进程读到恢复值 |
| 会话 `qa-tr-1796381486875` | 已从备份还原（`model` 回到 `custom-1795955215736:gpt-6-luna`，`messages` 8 条，`reqproposals` 1 条） |
| 其它 44 个会话 | 与备份比对，仅 `_index.json`（索引）有变，属正常 |
| `secrets.json` | **未触碰**，本地密钥仍是 `custom-1796470649537` 1 条 |
| 全程 | 未点「删除服务商」，未删任何 provider |

备份：`.loop/ac9/bak/{config.orig.json, board.orig.json, chats/}`（45 个会话）。临时脚本与截图已清理。

## 七、需知会

1. Bug1 的构造**借用了已有会话的卡**（`#14`）：改的是 `board.json` 的 `column`/`draft` 两个真实字段，不是伪造假数据；改前备份、测后已还原，`board.json` 现与备份逐字节一致。
2. 四项行为与代码注释描述的预期完全一致，未发现与预期不符之处。唯一可提的措辞残项（上一轮已记）：`describeScan` 里「（异常：既然可用却没选中）」在 `purpose` 判据下已不可达，无害但残，未改（不改产品代码）。