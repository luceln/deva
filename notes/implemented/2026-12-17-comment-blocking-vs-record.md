# 评论分「待处理」与「记录型」：澄清门只数待处理

> 状态：已落地
> 落地证据：`shared/board-protocol.ts` 的 `BoardComment.blocking` + `isBlockingComment()`、`shared/board-gates.ts`、`main/services/board-comment.ts` 的 `setCommentBlocking`、`board-comments-queue.ts`、`preload/index.ts` 的 `setCommentBlocking`、`renderer/redesign/BoardCommentThread.tsx` / `BoardCommentItems.tsx` / `BoardPane.tsx`、`.deva/qa/check-board-comment-blocking.cjs`

## 取代检查

按 `notes/AGENTS.md` 在 `implemented/`、`proposed/`、`rejected/`、`archived/` 搜「评论 / resolved / 门禁 / blocking」。

- **没有旧 note 讲过「评论的 resolved 该不该挡门」**——这是新决策，不构成取代。
- 相邻材料：`implemented/2026-12-05-closeout-inline-card.md` 与 `archived/2026-12-04-closeout-ai-candidates.md` 都提到卡上评论（结项素材、出处标签），但讲的是「评论怎么喂给模型」，不改其中任何结论。判定：**无关（相邻）**。
- `proposed/2026-12-17-items-dedup-industry.md` 提到评论线程，属最近事项去重，无关。

## 背景：一条 AI 进度播报把卡锁死

`resolved` 原本同时承担两件事：**讨论闭环**（这条话题谈完了）和**待办完成**（该处理的事做完了）。而「待澄清 → 澄清确认」的证据门要求**所有**非系统一级评论都 `resolved`，于是：

- AI 写一条进度播报，没人回复就关不掉（`aiMayResolveComment` 要求自己写的评论下面有人回复），卡被锁在待澄清列（#76 实测被锁）；
- `note` / `report` / `event` 三种 kind 门禁根本不读，分类白做；
- 人想推进只能在界面上挨条点「已解决」，点掉的却是「我已经读过了」这个语义。

对标（详见 #79 卡描述）：未解决评论当门禁**只出现在代码评审**（GitHub / GitLab / Gerrit / CodeRabbit / Bugbot），且都是可选开关；Jira / Linear 的卡评论没有 resolved 门禁语义；Google eng-practices 明确允许「带未解决评论的通过」，并把评论分成 Nit / Optional / FYI。微信文章（`.deva/art/article.md`，不纳入版本管理）里，确认门是对**产出物**（requirements / plan）的确认，不是评论清零；评论是结项素材与协作通道，节点回刷走里程碑。

## 决定一 · 门禁只数「待处理」的一级评论

### 为什么这样做
- 「要不要处理」和「谈没谈完」是两个判断，压在一个布尔上必然二义。独立成 `blocking?: boolean`（只对一级评论有效，回复不承载）之后：`resolved` 回归讨论闭环，`blocking` 表示这条事还等着人做。
- 单一判据函数 `isBlockingComment()` 放在 `shared/board-protocol.ts`，门禁、入队、`board_get` 标记、界面徽标**共用一个**（`AGENTS.md` 的「能力 → 唯一实现」）。它同时兜住两种异常数据：`systemNote` 的评论恒非待处理（系统留痕不该挡人），老数据缺字段时按 `authorId === 'user'` 推断（人写的算待处理，AI 写的算记录）。

### 考虑过、否掉的替代方案
- **只放宽 AI 关自己评论的权限，保留「评论全解决才过门」** —— 否。能解 #76 那一次锁卡，但评论仍被当待办，任何一条记录型评论都会继续挡流程，病灶没除。
- **门禁改读一条显式「澄清结论」确认，评论彻底不进门禁** —— 否（本轮）。语义最干净，但要新增确认字段、界面与判据，改动面明显大于本轮要做的事；先走评论分级，如果还出问题再往这个方向走。

### 后果
- 换来了：评论可以放心写记录型（进度、复盘、旁证），不再挡推进；人只在自己真要办事时才把一条评论升级成待处理。
- 牺牲了：「记录型」与「待处理」的区分要人自己维护，AI 无法替人升级（这是有意的，见决定二）。
- 留下的债：**分类门禁（`note` / `report` / `event`）仍未被门禁使用**，`kind` 目前只是标签。真正的用法（按 kind 决定是否进门禁）没做。

### 怎么验证
- 一条待处理未解决 + N 条记录型未解决 → 推进被拦，弹层同时给「还有 1 条待处理的一级评论未解决」与「另有 N 条记录型评论未解决，不挡门」；把那条转成记录后同一动作放行。
- 判据 `check-board-comment-blocking.cjs` 的 `gate` 场景（含 `--break=no-fail-record-note` 反向注入：把附注删掉必须变红）。

## 决定二 · AI 写的评论恒为记录型，但 AI 可以关自己的评论

### 为什么这样做
- Bot 评论默认不阻塞是 CodeRabbit / Bugbot / Copilot 的一致性做法：工具自己播报的进度不该向人要一个动作。所以 AI 写一级评论时 `blocking` 恒 `false`，**传 `blocking` 直接判 `invalid`**（不是静默忽略——`board_comment` 的 `inputSchema` 里也声明了这点，模型拿到的是明确拒绝）。
- 反过来，`aiMayResolveComment` 里「自己写的评论必须有人回复才能关」这条限制去掉：它正是 #76 锁死的直接原因，而 resolve 只是「这条话题谈完了」，作者自己判断得了。他人评论的 resolve 规则不变。

### 考虑过、否掉的替代方案
- **AI 可以把自己写的评论标成待处理** —— 否。等于让 bot 自己给自己加门禁，噪音会直接把人挡在列外。
- **保留「必须有人回复才能关」** —— 否。这条规则假设「没人回 = 还没谈完」，但实际没人回的多数是播报，规则把沉默解释成了待办。

### 后果
- 换来了：AI 播报可以自己收尾，卡不再被自己写的评论锁住。
- 牺牲了：AI 也无法用评论向人**要**一个动作——要人办事得用别的通道（列推进、决策候选、验收），这符合「进度回刷走里程碑，不写一级评论」的既有约定。
- 留下的债：无。

### 怎么验证
- 判据 `tool-blocking` 场景：AI 调 `board_comment` 传 `blocking: true` → 回执是「待处理只能由人升级」类 `invalid`，且不落盘。
- 判据 `resolve` 场景：AI 关自己刚写的一级评论成功。

## 决定三 · 唤醒队列只收待处理一级评论，人回复时入队那条一级

### 为什么这样做
- 入队是为了让 AI **接着办事**，记录型评论没有事要办，入队只会白跑一轮模型。所以 `enqueueBoardComment` 只看 `isBlockingComment`（按 caller 先挡一道 AI 写的，避免「AI 回复 → 唤醒 → 再回复」的循环）。
- 但人回复一条待处理评论，是在**补充要求**，必须能唤醒；而队列与摘要都按一级评论计数，所以入队的是**被回复的那条一级评论**（`queuedAt` 重设，以前投递过的能再投一次），不是二级回复本身。

### 考虑过、否掉的替代方案
- **二级回复也入队** —— 否。队列项会翻倍，摘要会把同一条待办数两遍。
- **人回复一律不唤醒**（「只让 blocking 一级入队」的字面执行） —— 否。真机验证时确认了这条：人补一句说明，AI 却完全不知道，等于让人对着墙说话。

### 后果
- 换来了：唤醒只发生在「真有事要办」时，且人补的说明一定被读到。
- 牺牲了：记录型一级评论下的人回复不唤醒——那本来也不需要 AI 动手。
- 留下的债：`queuedAt` 只在内存里写（`addComment` 的 persist 早于入队），重启后靠认领补发兜住。判据因此断言内存值；如果将来要「重启后精确重投」，需要在入队后再落一次盘。

### 怎么验证
- 判据 `queue` 场景 Q9–Q11：人回复待处理一级 → 队列 1 条且是那条一级、回复自己无 `queuedAt`；人回复记录型一级 → 不入队；AI 回复待处理一级 → 不入队。
- 反向注入 `reply-queues-reply-itself`（让回复自己入队）必须变红。

## 决定四 · 界面上的切换只出现在「未解决且非系统留痕」的一级评论

### 为什么这样做
- 「转为记录 / 标为待处理」是一个承诺：点了它，门禁行为就变。在已解决评论上点它，评论已经不在门禁计数里，行为不变；在系统留痕上点它，`setCommentBlocking` 会拒绝（决定一里 `systemNote` 恒非待处理）。所以按钮的渲染条件必须与门禁的计数条件逐条对齐：一级、非系统留痕、`isBlockingComment` 且未解决——四种情况一个判据函数说了算，不在界面重写一遍。

### 考虑过、否掉的替代方案
- **按钮永远渲染、点了若无效就给提示** —— 否。界面先给承诺再报错，比不显示按钮更糟。

### 后果
- 换来了：看得见的按钮都真的能用，门禁与计数口径对齐（详情页评论计数也改成同一口径）。
- 牺牲了：已解决评论要再改分类，得先「重新打开」再切换，多一步。
- 留下的债：无。

### 怎么验证
- 真机（dev 实例 9500）：人写评论复选默认勾选、勾选出徽标、取消无徽标；AI 评论可来回切换；已解决评论与系统留痕评论上**没有**切换按钮；老数据（无字段）人写按待处理、AI 写不按。
- 判据 `set-blocking` 场景：已结项卡与系统留痕都返回 `invalid`；重复切换幂等。

## 怎么验证（整体）

`typecheck:node`、`typecheck:web` 绿；`check-board-comment-blocking.cjs` 105 条断言 / 0 FAIL，18 个 `--break=` 反向注入全部变红；既有判据 `check-board-queue`（37）、`check-board-action-notice`（173）、`check-board-multi-advance`（76）、`check-board-attribution`（8 场景）、`check-board-get-gaps`（18）、`check-board-migrate`（55）、`check-board-test-gate`（11）、`check-board-comment-desc`（6）、`check-board-conversation-sync`（52）、`check-board-comment-noformat`（14）全过。真机验收表见 #79 的验收记录。
