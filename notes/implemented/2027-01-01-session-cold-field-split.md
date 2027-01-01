# 会话文件冷热分离：五个冷字段移到旁文件 `<id>.cold.json`

- 日期：2027-01-01
- 状态：已落地（分支 `fix/session-cold-split`，工作区未提交）。涉及 `apps/desktop/src/main/services/session-cold.ts`（新，约 460 行）、`chat-store.ts` 的 `saveOutcome` / `loadSessionFile` / `adoptSessionFile` / `removeColdFile`、`importer-sessions.ts` 的 `copyCold` / `mergeColdAdditive` / `afterCopied`、`importer-gate.ts`、`.deva/qa/check-session-cold-split.cjs`。卡 #267 / #272。
- 取代检查：在 `proposed/`、`implemented/`、`rejected/`、`archived/` 搜 `cold` / 冷热 / `checkpoints` / `thinkingTail` / `chat-store` / 会话文件 / MB。**没有讲同一件事的旧 note，分类：无关。** 相邻一条：[会话任务平台后端方案](../proposed/2026-12-04-session-task-platform-backend.md) `:789` 曾以「附带的记录与 messages 在同一个对话文件里、同一次原子写」为前提——本决定只把五个冷字段拆去旁文件，那句话对热字段（messages / todos / reqproposals / briefs）仍成立，不构成取代，旧 note 未动。

## 为什么这样做

本机一个 22.7MB 的会话文件 `sess_mwh4e9ts_e6.json`，其中 `messages` 只占 0.27MB；`checkpoints` 7.38MB、`thinking` 7.73MB、`summaries` 2.12MB、`thinkingTail` 0.33MB、`durations` 0.14MB，五个冷字段合计约占 78%（按字段值序列化），按落盘文件算主文件只占 14.5%（拆后 3.29MB 主文件 + 19.45MB 旁文件）。这五个字段只有「载入整条会话」才用得到，而启动期的索引重建、列表预览、总览回填、导入比对都只读主文件——以前每读一次都要把整份 22MB 解析一遍。

保存同样是整份 `JSON.stringify` + 原子写（`chat-store.ts` 的 `saveOutcome`），卡上实测一次约 495ms、一个工具步骤落盘两次；去掉五个冷字段后 stringify 从 204ms 降到 29ms（本机只测 stringify，不含落盘）。

所以把五个冷字段原样搬到同目录的旁文件 `<id>.cold.json`，主文件只留热字段（messages / todos / reqproposals / 索引相关等），内存里的 `StoredSession` 结构不变，载入时再合并回来。

## 怎么拆、按哪些判据

- **字段清单固定**（`session-cold.ts` 的 `COLD_FIELDS`）：`checkpoints` / `summaries` / `thinking` / `thinkingTail` / `durations`。不按「哪个大拆哪个」，否则读写两端的判据会漂。
- **读：逐字段「主文件内嵌优先，缺的从旁文件补」**，判据不看版本号。主文件里某个字段形状合格且非空就用它（上游原版只内嵌 `checkpoints` 也算），缺的那些逐个从旁文件取；五个都内嵌齐了才完全不读旁文件。不是「整体二选一」——旧版 deva 只内嵌其中三个时，缺的两个仍从旁文件补。
- **配对靠指纹（`coldRev`）**：主文件与旁文件各写一份同值指纹（旁文件冷字段序列化的字节数 + 16 位短哈希，同内容同指纹）。只有「两边都是字符串且相等」或「两边都没有指纹（旧格式 / 手写夹具）」才合并；其余一律 warn 并降级。
- **降级不抛错，且分两态**：
  - **拒写**（`read` / `parse` / `shape` / `field-shape:<k>` / `backup-failed`）：旁文件读不出、解析失败、字段形状不对（`thinking` 成了字符串、`durations` 值不是数字等）——这份字节读不懂、可能还能抢救，`writeColdFile` 永远不覆盖它。字段形状不对时只不收那一块，其余字段照常合并，`messages` 与 `todos` 不丢。
  - **仅本次不合并**（`rev`）：旁文件能解析、只是 `coldRev` 与主文件对不上（先写旁文件、主文件没写成或崩溃留下的「主旧旁新」中途态）。读的当次不合并（不把两个时刻的字段拼成假快照），但下一次保存允许把主文件 + 旁文件整对重写成同一个新指纹，自愈回正常更新。
- **写入顺序**：先写旁文件（`writeFileAtomic`），再写主文件（去掉五字段与旧指纹，带上本次旁文件的 `coldRev`）。反过来会造出「主文件是新的、冷字段整块没了」的状态。**旁文件不总是写**：
  - 本次冷字段全空且磁盘上没有旁文件 → 跳过（`empty-no-file`），不给空会话造 `{}` 旁文件；
  - 本次冷字段全空但磁盘上已有旁文件 → 不覆盖（`empty`），空表不盖实表；
  - 目标已有旁文件而内存里没有它的指纹（来路不明：旧格式遗留、别的进程写的）→ 先按 `backupBroken` 改名备份再覆盖，备份失败就不写（`backup-failed`）；
  - 以上没写成旁文件的情形，主文件一律不写 `coldRev`（变成「无指纹态」），下一次读按「旁文件有指纹、主文件没有」降级为 `rev`，下一次保存再自愈。
- **自愈怎么取数**（`rev` 降级的下一次保存）：以磁盘那份旁文件为底，内存里**有**的字段整块用内存的（此刻的真值），内存里**没有**的字段沿用旁文件内容——避免崩溃重启后首次保存在内存一个旧冷字段都没有时，把整条会话的冷字段抹掉。旁文件里某字段形状不合格、内存里又没有它时这次仍不写（保留读不懂的字节）。写成功后才清掉降级标记，并把没载入的字段按刚写出的快照补回内存。
- **导入兼容**（用户明确的范围）：不要求上游原版能读二开的新格式；要求二开自己的导入读上游旧格式、二开新格式、旧版 deva 会话都完整可用。`copied`（源整份覆盖目标）之后搬旁文件：源有旁文件就复制，源没有（上游内嵌旧格式）就清掉目标残留的旧旁文件；旁文件没就位就不替换缓存。`updated`（源多出尾部，只追加消息）时冷字段走「只增不改」合并（`mergeColdAdditive`）：源里目标没有的 `toolUseId` 键补进来，重叠键保留目标值；目标处于降级态就不合并。
- **生命周期**：`deleteSession` 连旁文件一起删；`ensureIndex`、`importer-gate` 的会话计数、导入器的会话枚举都跳过 `.cold.json`；备份扫描（`scanHome`）把旁文件收进清单、还原时跟着回来；旁文件同样用 `mediaReplacer` 序列化。

## 考虑过的替代方案

- **给 `checkpoints` / `thinking` / `summaries` 设上限或截断** —— 否。用户明确要求：不删历史、不截断。
- **只做 gzip 压缩、仍内嵌** —— 否。18MB 压到约 5MB，但每次保存都要解压重压，主文件仍是整份 stringify；省了体积没省写入。
- **改 append-only JSONL** —— 否。改动面最大，且要动上游 `chat-store.ts` 的整条读写路径，上游冲突面大（二开原则是最小 diff）。
- **把解析挪到 worker / utilityProcess** —— 留作后续，本卡不做（解决的是主线程阻塞，不解决文件体积与整份读写）。

## 后果

- 换来了：只读主文件的路径（索引重建、列表预览、总览回填、导入比对）不再解析十几 MB；保存的 stringify 从整份降到热字段（实测 204ms → 29ms，卡上 495ms 的整次保存也相应下降）。
- 牺牲 / 债：
  - 一个会话从 1 个文件变成 2 个。**凡是按 `.json` 扫 `data/chats` 的新代码都必须排掉旁文件**（已有：`ensureIndex`、`importer-gate` 的 `summarize`、`importer-sessions.ts` 的 `sessionIdOf`）；漏一处会把十几 MB 旁文件当会话解析。
  - 冷字段与主文件不再同一次原子写。靠「先旁后主」+「`coldRev` 指纹配对」+「`rev` 降级下次保存自愈」三段兜底：主文件写失败 / 崩溃留下「主旧旁新」时，当次读不合并（降级 `rev`），下一次保存把主 + 旁整对重写成同一个新 `coldRev`，自愈回正常更新；只有拒写态的几种情况（`read` / `parse` / `shape` / `field-shape:<k>` / `backup-failed`）永远不覆盖旁文件。
  - 回退到旧版本时，旧版读主文件看不到这五个字段（不崩，但思考 / 摘要 / 耗时等历史缺）；回到二开新版本又能看到（旁文件还在）。
  - 不改 `StoredSession` 结构，所以渲染层、IPC、工具都不需要动。

## 已知边界 / 延后

- `mergeColdAdditive` 返回 `'nothing'` 时没有区分「没有可补的键」与「目标已降级」（两者都直接返回 `'nothing'`），调用方看不出是哪一种（审查 C-2，延后）。
- `adoptSessionFile` 的 `'not-cached'` 把 `historyLocked(id)` 与「缓存里没有」混成同一个返回值（`historyLocked` 时也返回 `not-cached`，`degraded: null`）。当前被 `importer-sessions.ts` 的上游 `historyLocked(safe)` 兜住（被锁的会话在导入循环里整条跳过，不会走到 `adoptSessionFile`），目前不出问题（审查 C-3，延后）。
- `empty` 分支（冷字段全空但磁盘上有旁文件 → 不覆盖）按现行代码实际不可达：清空 / 删轮把冷字段置成 `{}` 而不是 `undefined`（如 `chat.ts` 的 `clearAllTurns`），`coldPayloadOf` 判为有值，正常会写出带空表的旁文件。这条分支保留作兜底，没有删。

## 怎么验证

```bash
cd /e/deva
node .deva/qa/check-session-cold-split.cjs                     # 43 个场景，106 PASS / 0 FAIL / 6 OBS（2027-01-01 实跑）
node .deva/qa/check-session-cold-split.cjs --break=inline-kept  # BREAK OK：B1 / B2 变红
```

- 场景覆盖（43 个）：大文件存盘（主文件不含五字段、旁文件逐字段一致）、冷读一致、旁文件缺失 / 截断 / 类型错降级、重复保存、逐字段内嵌优先、三种来源导入、已存在时的合并判定（只增不改）、删除、索引重建（旁文件不被当会话、也不被读）、导入闸门计数、备份扫描 / 导出 / 还原、缓存预热与 adopt 顺序、`rev` 降级自愈（`self-heal` Z1–Z7）、备份失败 / 字段形状降级 / updated 合并等第二轮与第三轮审查补的断言。
- 反向注入共 30 条 `--break`（名字取自 `.deva/qa/check-session-cold-split.cjs` 的 `BREAKS` 表）：`inline-kept`、`sidecar-empty`、`read-drops-messages`、`no-merge-read`、`missing-throws`、`missing-drops-messages`、`corrupt-throws`、`repeat-loses-cold`、`inline-not-priority`、`resave-drops-cold`、`import-no-sidecar`、`append-wipes-cold`、`delete-keeps-cold`、`scan-excludes-cold`、`index-no-skip`、`gate-counts-cold`、`sid-no-skip`、`adopt-before-cold`、`merge-no-cold`、`reimport-rewrites`、`adopt-drops-degraded`、`rev-reused-on-skip`、`backup-fail-overwrites`、`shape-field-skipped`、`updated-adopt-fail-merges`、`copycold-still-adopts`、`rev-heal-refused`、`heal-rev-desync`、`degraded-no-heal`、`parse-degrade-overwrites`；每条注入应打红对应断言。本次实跑 `inline-kept` 确认 B1 / B2 变红。
- 数字核对（只读真实会话文件）：`sess_mwh4e9ts_e6.json` 22,739,009 字节；按字段值计 `thinking` 7.73MB / `checkpoints` 7.38MB / `summaries` 2.12MB / `messages` 0.27MB；同缩进序列化后拆成主文件 3.29MB + 旁文件 19.45MB（主文件占 14.5%）。
