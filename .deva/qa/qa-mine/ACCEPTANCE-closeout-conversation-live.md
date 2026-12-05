# 验收：结项走会话内嵌卡（真机点验）

日期：2026-12-05
环境：dev 真机 `http://127.0.0.1:5173`，CDP `:9500`，数据目录 `~/.deva-plus-dev`
验证人：验收（独立复现，不采信实现说明）

## 结论

**通过。** 结项主链在真机上完整跑通两轮（#2、#9），全走会话 `runTurn`，无 400/401。

## 1. 重建证据

- `apps/desktop/out/main/index.js`（构建产物，未入库）时间 **19:44:11**（重建于改代码之后）
- `grep -c board_propose_closeout` → **5**
- `grep -c launchCloseoutConversation` → **2**
- 旧自拼实现已删净：`src/main/services/board-closeout-ai.ts` 不存在；`board-closeout-parse.ts` 亦删（git status 显示 `D`）

## 2. 环境阻塞与排除（重要）

首轮验证时 dev 全部模型调用返回 401，**普通聊天也 401**，与结项链路无关：
- `secrets.has('custom-1795955215736')=true`、`encryptionAvailable=true`，且返回的是笼统「鉴权失败（401）」而非「密文解不开/密钥库读不出」→ 密钥已成功解密成明文，是上游网关拒了这把 key。假 key 访问 `/v1/models` 返回明确 `INVALID_API_KEY`、裸访问返回 `API_KEY_REQUIRED`，网关本身健在；provider 配置与备份逐字节一致、`secrets.json` 自 13:11 未动。上一轮 16:57 同 key 聊天 2.1 秒秒回，19:24 全 401 → 上游在期间开始拒 key。
- 用户更换提供商后恢复：新 provider `custom-1796470649537`（adapter `responses`，`api.xingchiapi.com`，模型 `gpt-6.1-sol`），`/models` 返回 ok。

**另修了一处环境配置**（非产品代码）：换 provider 后 `activeModelId` 为 `null`，导致 `launchCloseout` 返回 `no-model`（「没有可用模型，无法发起结项对话」）。已把 `~/.deva-plus-dev/config.json` 的 `activeModelId` 设为 `custom-1796470649537:gpt-6.1-sol`（备份 `config.json.bak-ac7active-*`），重启 dev 后生效。

## 3. 每轮尝试记录

### 轮 1 — #2「CDP 认领测试卡」（building，无 sessionId）
- 点「结项」→ **609ms~0.9s 跳到会话**，新建「结项 #2 CDP 认领测试卡」（走新建分支，符合设计）
- 通知正文作为消息进会话，`runTurn` 启动
- AI：**已思考 → tool_search 查用法 → board_get 读 #2 留痕 → board_propose_closeout**
- 出卡：**已处理 4 分 10 秒 · 2 步**，`reqcard__co-*` 结项卡渲染成功，四组齐全
  - 这次定下来的事实 3 条 / 值得沉淀的做法 2 条 / 下次该照做的 2 条 / 下次该避免的 2 条（共 9 条）
- **编辑验证**：手改第一条为「【验收手改】…」，`textarea.value` 立即变化
- **确认入库**：点击后提示「已结项，这张卡已从看板移出」

落盘核对（`~/.deva-plus-dev/board.json`，卡 id `6e465edf-…`）：
- `closedAt = 1796471537687`（2026/12/5 19:52:17）✅
- `closeout.stable1` 首条 **正是手改后内容「【验收手改】两条测试评论…」**（多条以 `\n` 合并为单字段，与协议 `stable1: string` 一致）✅
- `stable2 / improve1 / improve2` 均已写入 ✅
- `milestones` 新增 `stage:"close"` 一条 ✅
- `column` 仍为 `building` —— **设计如此**（`board-card.ts:777` 注释：绝不能改 column，`reopenCard` 靠它回原列）✅
- `board_list` 已不含该卡（`isClosed` 按 `closedAt>0` 判定）✅

回流：`general.json` 未变，dev.log 有
`[board] 结项回流跳过（卡 #2）：项目未绑定目录，没有项目记忆`
—— 项目 root=null（`默认项目` root 为 null），属**已知现象**，按预期跳过并打日志 ✅

### 轮 2 — #9「dev 验证脚本必须真机跑」（纯界面点击，全程不调 IPC）
- 点「结项」→ **609ms 跳到会话**，新建「结项 #9 …」
- AI：**5 步**，**130 秒（2 分 10 秒）出结项卡**，四组齐全（2/1/1/1 条）
- 该卡无评论/决策/里程碑，AI 从标题与项目上下文产出切题候选，无硬凑、无空组
- 确认入库 **858ms**，提示已结项
- board.json（卡 id `ad3cd1c4-…`）：`closedAt=1796471930041`（19:58:50）、四组齐全、close 里程碑 +1 ✅
- dev.log：`[board] 结项回流跳过（卡 #9）：项目未绑定目录，没有项目记忆`（同上，预期）

## 4. 对照

同一实例另一会话发短句 → **2.1 秒正常回**（新 provider）。证明网关活着，无 401。

## 5. 观察到的现象（非缺陷，供参考）

- `board.json` 中 `seq` 不唯一（历史数据多张 seq=2、seq=1 等），`board_list` 按 id 区分，无实际影响。
- 结项卡四组每条候选是自由文本 textarea，可编辑可删可加，符合「用户改/确认」的设计。
- `activeModelId` 为空时结项会静默失败（界面无可见 Toast，仅 IPC 返回 `no-model`）。**建议**（非本次要求）：`launchCloseout` 的 `no-model` 分支最好给用户一个可见提示，否则点了没反应会让人以为按钮坏了。

## 6. 遗留

- 项目未绑定目录 → 记忆回流为跳过（已知现象，非本功能缺陷）。要验回流真实写入需给项目绑定 root。
- 未验「重新分析」按钮（本次未点）。