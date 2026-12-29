/* ════════════════════════════ 看板（board） ════════════════════════════ */

/**
 * 只引**类型**（`import type` 会被整段擦掉，不进 bundle）：`decision()` 的签名与返回值都挂在这上面。
 *
 * 这一段是 mock 里唯一允许「跟着协议自动变」的地方——手抄一份 `status` 联合类型的话，
 * 协议加了新值（比如这轮的 `'rejected'`）既不报错也不跟着变，mock 里就永远造不出那种数据。
 */
import type { BoardDecision } from '../../../shared/board-protocol'
import { BOARD_GROUP_CARDS } from './board-groups'

/**
 * 看板卡。字段按 `shared/board-protocol.ts` 的 `BoardCard`：
 * id / seq / title / kind / column / draft / dragged / createdAt / updatedAt /
 * comments / owner? / creator。
 *
 * **没有 `artifacts`**：这张板现在是 AI 的需求中台，卡的产出物就是提交（`commits`），
 * 「产物文件」这个对象在 2026-11 的 W1 里被删掉了（连同界面上的产物区块、四段校验与产物计数）。
 * 协议字段还留着可选形态，但这里一律不写——新数据不该再出现这个字段。
 *
 * 评论 `body` 是 Markdown，按真实评论写（长评论带小标题、短评论一两句）——**没有段落模板**：
 * 三段校验（事实源读取 / 关键发现 / 待确认口径）是二开自造的，2026-12-08 按
 * `.deva/art/article.md` 3.4 的口径删掉了（那里要的是「带 commit link 与验证证据」，不是段数）。
 * 夹具里长/短两种并存，是为了看真实会话里两种评论混排的样子，不是为了过校验。
 *
 * 数据要覆盖这些边界（W1 验收 AC2）：
 * - 空：只有标题，没有描述 / 提交 / 评论
 * - 长：标题特别长、理由（描述）特别长、几十条评论
 * - 多：一张卡挂 20 个提交
 * - 矛盾：决策「已失效」但卡还在「实现中」——**决策字段是 W2 的事，这轮先不做**，
 *   此文件里没有这条；等 W2 把决策对象做出来再补
 * - 草稿：草稿卡、拖过列未确认的卡
 */

/** 看板里出现的人。id 用真实角色 id 口径。 */
const BOARD_USER = { id: 'user', name: '本机用户' }
const BOARD_DEVA = { id: 'general', name: 'Deva' }
const BOARD_FRONT = { id: 'persona-front', name: '界面' }
const BOARD_BACK = { id: 'persona-back', name: '后端' }

/** 一条较长的 AI 评论（带小标题的叙述）。派生函数让时间戳有先后，避免全部相同。 */
function fullReport(who: string, at: number, extra?: { risk?: string }) {
  return {
    id: `cm_${at}`,
    authorId: 'general',
    authorName: 'Deva',
    createdAt: at,
    body: [
      `## 事实源读取`,
      ``,
      `读了 ${who}。判据脚本已跑过一遍，脚本与产品文案分开统计。`,
      ``,
      `## 关键发现`,
      ``,
      `- 违规是成片出现的，不是单句偶发：48 条里有 4 条「……不了」、2 条破折号当连接词。`,
      `- 这 3 条在 \`upstream/main\` 里 0 命中，属于二开新增，**没有「原版存量」的豁免理由**。`,
      ``,
      `## 待确认口径`,
      ``,
      `- 原因列要不要自带主语（对象列已显示文件名的，不再复述）。`,
      extra?.risk ? `\n## 风险\n\n${extra.risk}` : ''
    ].join('\n'),
    resolved: extra?.risk ? false : true
  }
}

/** 一条短的 AI 评论（一两句话、没有小标题）——「补充说明」型评论的常态。 */
function shortNote(at: number) {
  return {
    id: `cm_${at}`,
    authorId: 'persona-front',
    authorName: '界面',
    createdAt: at,
    body: '读了 `i18n/fork.ts` 与 `redesign/ImportPane.tsx`：导入面板的 32 个键都能取到，没有悬空引用。',
    resolved: false
  }
}

const H = 3600000
const D = 86400000

/** 一条提交（`BoardCommitRef`）。样板卡里只用它造「提交区块最后活动于何时」，
    所以只填界面会读到的四个字段，不编造 additions/deletions 这类展示细节。 */
function seedCommit(sha: string, message: string, at: number) {
  return { sha, message, author: '界面', at }
}

/** 时间基准与 data.ts 的 T0 同一口径（它是模块内私有常量，这里各自定义一份，不改 data.ts）。 */
const T0 = 1794000000000

/**
 * **停滞天数的基准必须用真实当前时间，不能用 `T0`。**
 *
 * `T0` 是固定的绝对时刻（2026-11 某日），而 `daysInColumn` 拿 `Date.now()` 去减。
 * 用 `T0 - D*n` 造出来的卡，实际天数是 `n + (now - T0)/天`——实测全部多出 21 天，
 * 「5 天、不到 7 天不出记号」的对照卡直接变成 26 天，与注释写的天数对不上。
 *
 * 所以 `enteredColumnAt` 一律从 `Date.now()` 倒推：注释写几天，界面上就是几天。
 */
const NOW = Date.now()

/* ─────────────── 决策（W2） ───────────────
 *
 * 造数据的边界（W2 验收 + 方案里点名的）：
 * - **很多**（5 条以上）：验长列表的观感
 * - **只有一条**：验「最少也是一条」的区块形态
 * - **`superseded`**：能显示「已失效」（退回建议是 W3）
 * - **`proposed`**：未确认，界面要能一眼区分，且要能点确认
 * - **`rejected` 两种都要有**：带 `rejectReason` 的（验「提议理由 / 驳回理由」两行）与
 *   不带的（验「用户未说明理由」这条 i18n 兜底真的显示）。放在**同一张卡**上，
 *   这样四种状态徽标能同屏对照——「已驳回」是「从没定过」，「已失效」是「定过被推翻」，不该长得一样
 * - **理由特别长**：验换行与截断
 * - **`stage` 三档都有**：W3 按它分流退回，先存着
 * - **矛盾场景**：决策已失效但卡还在「实现中」
 *
 * 内容照真实议题写。`decidedBy` 用真实 id 口径（`user` 或角色 id）。
 */

/**
 * 一条决策。`at` 用相对 NOW 的小时数倒推，保证列表按时间有先后。
 *
 * 类型**必须从协议引**（`import type` 上面的 `BoardDecision`），不要手抄：
 * 这里原来手抄了一份 `status: 'proposed' | 'confirmed' | 'superseded'`，
 * 协议后来加了 `'rejected'`，手抄那份不报错也不跟着变，mock 里就一条驳回决策都造不出来。
 */
function decision(
  id: string,
  /** 距 `NOW` 多少**小时**（内部按 `createdAt: NOW - H * at` 算）。
   *
   * ⚠️ **绝对时刻不许塞这里。** 传一个时间戳（如 `T0 - D * 3`）会算出
   * `NOW - H * (T0 - D*3)`；`H * T0` ≈ 3.6e6 × 1.79e12 ≈ **6.4e18**，远超
   * `Number.MAX_SAFE_INTEGER`，结果是个荒谬的负时间戳 —— 界面上的表现是
   * 「本区最近 NaN/NaN/NaN 有更新」和决策行 `Invalid Date`，
   * 而且它只在「有决策的卡」上出现，很容易被当成渲染层 bug 去查。
   * 2026-12-10 一次排查出 10 处这么写的调用。要绝对时刻，用下面 `d.createdAt`。
   */
  at: number,
  d: {
    conclusion: string
    rejected?: string
    reason: string
    scope: string
    stage: BoardDecision['stage']
    status?: BoardDecision['status']
    supersedes?: string
    /** 提议取代：本条**候选**打算取代同卡哪条（协议 `replaces`，方向与 `supersedes` 相反）。
     *  只在 `proposed` 上有意义——人确认时后端会把旧条标失效、并把这里的意图清掉。 */
    replaces?: string
    rejectReason?: string
    decidedBy?: string
    /** 裁决时刻（协议的 `BoardDecision.decidedAt`）。**`proposed` 不要给**——它还没裁决过。 */
    decidedAt?: number
    /** 提议时刻的**绝对**值。不给就按 `at` 从 NOW 倒推。
     *  要拿它造「早提议 / 晚提议」的排序对照：`createdAt` 跟着 NOW 走，隔一天顺序就变了，
     *  对照也就失效了；写死绝对时刻，排序演示才永远成立。给了它 `at` 就不起作用。 */
    createdAt?: number
  }
): BoardDecision {
  return {
    id,
    conclusion: d.conclusion,
    ...(d.rejected ? { rejected: d.rejected } : {}),
    reason: d.reason,
    scope: d.scope,
    stage: d.stage,
    status: d.status ?? 'confirmed',
    ...(d.supersedes ? { supersedes: d.supersedes } : {}),
    ...(d.replaces ? { replaces: d.replaces } : {}),
    /* 驳回理由**只在用户真写了才带**（缺失 = 未说明）；不带空串，与主进程口径一致。 */
    ...(d.rejectReason ? { rejectReason: d.rejectReason } : {}),
    decidedBy: d.decidedBy ?? 'user',
    /* 同样只在真有才带：缺失时界面必须整块不渲染（老数据就是这种），不能回落到 `createdAt`。 */
    ...(d.decidedAt !== undefined ? { decidedAt: d.decidedAt } : {}),
    createdAt: d.createdAt ?? NOW - H * at
  }
}

/* ─────────────── 详情字段（用户八条决定新增） ───────────────
 *
 * 这些字段的形状定义在协议 `shared/board-protocol.ts`（`BoardCard`），本文件只负责造数据。
 * 造数据的原则：**每一条都对应一个界面状态**，不留纯装饰字段。
 * - `priority`：P0/P1/P2 三档都要有，卡面上才看得出三档颜色差
 * - `tags`：要有一张 3 个标签的（验「最多 2 个 + N」）、一张没标签的
 * - 任务进度：要有全勾完的、勾了一半的（在 `description` 里写 `- [x]` / `- [ ]`）
 * - `enteredColumnAt`：要跨越 7/14/30 三个阈值，停滞筛选才验得动
 * - `sessionId`：要与 `dev-mock/data.ts` 的真实会话 id 对得上，跳转才有意义
 */

/** 需求板卡。四列分布不均，`building` 留空以测空列收窄。 */
export const BOARD_REQ_CARDS = [
  {
    /* **长**：描述最长的一张（理由铺开写、带任务列表、带内联示意图），
       同时是「停滞 21 天」与「P0」的样板。 */
    id: 'card_req_7',
    seq: 7,
    title: '失败文案统一改写为规范用语',
    kind: 'req' as const,
    cardType: 'category' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    /* mock 演示：这张卡由 `sess_preview_1`（『把导入失败文案统一口径』）认领，两者正是同一件事。
       没有 `claims` 的卡不会让会话头部的「看板认领胶囊」出现（`BoardClaimBar.tsx:174`：
       `mine.length === 0` 就 return null），所以预览里必须有一条认领关系才看得见那条胶囊。
       字段形状见 `shared/board-protocol.ts:289` 的 `BoardClaim`。 */
    claims: [{ sessionId: 'sess_preview_1', name: '把导入失败文案统一口径', lastActiveAt: NOW - H * 2 }],
    createdAt: T0 - D * 5,
    updatedAt: T0 - H * 2,
    comments: [
      /* 一级评论（长评论、已解决）。id = `cm_${T0 - H*4}`（fullReport 内部按 at 生成）。 */
      fullReport('i18n/fork.ts 的 48 条 reason 与 design-system.md §五之三', T0 - H * 4),
      /* 二级回复：挂在上一条一级评论下（`parentId` = 它的 id）。验「一级 / 二级回复」渲染。 */
      {
        id: 'cm_7_reply_1',
        authorId: 'user',
        authorName: '本机用户',
        createdAt: T0 - H * 3,
        body: '第一条判据「原因列脱离对象列也能读」我认同。但第 11 条把文件名写了两遍的那处，改成破折号后读起来更绕了，麻烦再看一眼。',
        parentId: `cm_${T0 - H * 4}`,
        resolved: false
      },
      /* 第二条二级回复：**同一条线两条回复才验得到「@被回复的人」**——
         单条时上下文明摆着是回给谁的，界面故意不加 @（见 `BoardCommentThread` 的 `showAt`）。 */
      {
        id: 'cm_7_reply_2',
        authorId: 'user',
        authorName: '本机用户',
        createdAt: T0 - H * 2,
        body: '另外「……不了」那 4 条的改法我先按「无法 + 动词」试了一版，你看下语气会不会太硬。',
        parentId: `cm_${T0 - H * 4}`,
        resolved: false
      },
      /* 另一条一级评论（短评论、未解决）——验「未解决」计数与短评论的排版。 */
      shortNote(T0 - H * 2)
    ],
    /* #58 测试门样例（归类卡也配测试命令）：一条通过的检查 → gate passed。用来验归类详情的测试命令区。 */
    testCommand: 'npm run test:copy',
    testCheck: {
      command: 'npm run test:copy',
      exitCode: 0,
      ok: true,
      at: NOW - H * 6,
      durationMs: 690,
      timeoutMs: 120000,
      headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d',
      stdoutTail: 'PASS 失败文案 48 条与规范用词一致\n',
      stderrTail: ''
    },
    /* 5 条决策，**四态各至少一条**（决策页签的筛选 chips 与四种观感要一次看全）：
       待确认 1 / 已确认 2 / 已驳回 1 / 已失效 1。
       - `dc_7_1` 待确认：带 `rejected`（折叠区里演示「未采用此方案」）**与 `replaces`**（演示「将取代『旧结论』」+「确认取代」），配右侧两颗动作按钮
       - `dc_7_2` 已驳回：主体正文是人的驳回理由（多行），AI 的提议理由进折叠区
       - `dc_7_3` 已确认 + **理由 ≥240 字符**：验「折 3 行 + 展开全文」
       - `dc_7_4` 已失效：`supersedes` 指向同卡的 `dc_7_5`，验「被『XX』取代」
       - `dc_7_5` 已确认：`dc_7_4` 的取代者，短理由（对照长理由的排版）

       **排序对照（决策页签默认「最新在上」，键是 `decidedAt ?? createdAt`）**：
       `dc_7_3` 是「早提议、晚确认」——`createdAt` 12-01（全卡最早），`decidedAt` 12-08 13:30；
       `dc_7_1` 是「晚提议、还在待确认」——`createdAt` 12-08 12:20（比上面那条的裁决时刻早）。
       于是「最新在上」时 `dc_7_3` 必须排在 `dc_7_1` **之前**：这一对就是「排序键用的是
       `decidedAt` 而不是 `createdAt`」的活证据——只按 `createdAt` 排，`dc_7_3` 会掉到倒数第二。
       两条的 `createdAt` 都写成**绝对时刻**（不用 `NOW - H*at`）：否则隔一天 NOW 前移，
       这个先后关系自己就反了，对照失效而没人发现。 */
    decisions: [
      decision('dc_7_1', 0, {
        conclusion: '详情页用单列滚动，不做右侧属性栏',
        rejected: '三列布局（左文件、右内容、右评论）',
        reason: '主栏会被永久压掉三分之一宽度，而这页是阅读型的',
        scope: 'BoardCardDetail.tsx',
        stage: 'semantic',
        status: 'proposed',
        /* **提议取代**（协议 `replaces`）：这条候选声明要取代已确认的 `dc_7_3`。
           用来验「将取代『旧结论』」那一行 + 确认按钮变成「确认取代」；
           真机确认时主进程会在同一事务里把 `dc_7_3` 标失效、并把这里的意图清掉。 */
        replaces: 'dc_7_3',
        /* 晚提议：比 `dc_7_3` 的裁决时刻（13:30）早 70 分钟。`at` 被 `createdAt` 覆盖，传 0。 */
        createdAt: new Date(2026, 11, 8, 12, 20).getTime()
      }),
      decision('dc_7_2', 72, {
        conclusion: '失败原因统一用「无法 + 动词」句式，不用「……不了」',
        rejected: '保留口语化表达（「解析不了」「存不进去」）',
        reason: '原版 48 条 reason 里「无法」出现 26 次、「没能」4 次，而「……不了」全文只 1 处——口语句式是二开混进来的，不是既有写法',
        scope: 'i18n/fork.ts',
        stage: 'scope',
        status: 'rejected',
        rejectReason:
          '这批 reason 是给用户看的报错，不是给判据看的规范文本。用户读「解析不了」比读「无法解析该文件」少一层翻译，出错时人的第一反应也是「怎么不了」。\n统一改写会让 48 条报错一起变长，手机端两行变三行。等真的有人反馈看不懂再说。',
        decidedBy: 'user',
        /* 裁决时刻用**本地时间**构造（`formatDate` 按本地时区出 `YYYY-MM-DD`）：
           2026-12-06 16:05。四条裁决时刻分别是 12-06 16:05 / 12-08 09:00 / 12-08 13:30 / 12-08 14:20，
           错开是因为「什么时候发生的」正是这一轮要给人看的东西（也是排序的键）。 */
        decidedAt: new Date(2026, 11, 6, 16, 5).getTime()
      }),
      decision('dc_7_3', 0, {
        conclusion: '对象列显示具体文件名时，原因列不再复述该名字',
        rejected: '原因列一律自带主语（写全「密钥文件 secrets.json 无法保存」）',
        reason:
          '实测 32 条 import reason 里有 11 条把文件名写了两遍：左边对象列已经是 `secrets.json`，右边再说「secrets.json 无法读取」等于同一句话读两遍，而这一列本来就窄，重复的名字会把真正的原因（为什么读不出来）挤到第二行。反过来，对象列显示 `—`（没有具体对象）的那几条，原因列必须自带主语，否则单独读这一句根本不知道在说什么。这两条是同一个判据的两面：原因列要能脱离对象列独立读懂，但不得把对象列字符串抄一遍。所以最终口径不是「一律带主语」也不是「一律不带」，而是看对象列有没有具体值——列里有名字就不重复，列里是破折号就补上去。这个判定写进了团队设计规范的 §五之三 第 3 条，并且配了可 grep 的判据：对象列为 `—` 的条目必须匹配 `/无法|没能/` 且含类类别主语（「密钥文件」「会话文件」这类），不匹配的当场报红。',
        scope: 'board.css',
        stage: 'detail',
        decidedBy: 'persona-front',
        /* 早提议、晚确认：12-01 就提了，12-08 13:30 才被人确认。
           `createdAt` 是全卡最早的，「最新在上」却要排到 `dc_7_1`（12:20 才提、还没确认）之前
           ——这一对专门用来验排序键是 `decidedAt ?? createdAt`。 */
        createdAt: new Date(2026, 11, 1, 10, 0).getTime(),
        decidedAt: new Date(2026, 11, 8, 13, 30).getTime()
      }),
      decision('dc_7_4', 24, {
        conclusion: '决策条目里「否掉了」排在被否理由前面，方便对照',
        rejected: '先给理由、再给否掉的替代方案',
        reason: '当时的想法是「先说否了什么，再说为什么」，读起来像一则裁断。',
        scope: 'BoardDecisionBlock.tsx',
        stage: 'detail',
        status: 'superseded',
        supersedes: 'dc_7_5',
        /* 失效时刻：被 dc_7_5 取代的那天（2026-12-08 09:00）。 */
        decidedAt: new Date(2026, 11, 8, 9, 0).getTime()
      }),
      decision('dc_7_5', 12, {
        /* 这条结论**故意写长**：它是候选块（取代者选择）里唯一一条超过两行容量的，
           验「结论折两行 + 超长才截断 + 悬停看全文」；同时它还是 `dc_7_4` 的取代者，
           顺带验「被『XX』取代」那句在长结论下只截前 18 字。 */
        conclusion:
          '未采用的替代方案下沉进折叠区、排在结论之后，同时把「否掉了」这类会与正文混淆的字段名从折叠头里去掉；结论、正文、元信息三行各自成线，扫读时先抓「定了什么」，再决定要不要展开看理由',
        rejected: '继续把「未采用此方案」摆在理由上方',
        reason: '摆在理由上方会被读成「这条决策为什么被否」，与它真正说的「还否掉了哪些替代方案」不符。',
        scope: 'BoardDecisionBlock.tsx',
        stage: 'semantic',
        decidedAt: new Date(2026, 11, 8, 14, 20).getTime()
      })
    ],
    /* 验收留痕（3 条：pass / fail / pending 各一，验三种徽标与命令、证据的排布）。
       纯只读展示，AI 写入。`createdAt` 用 T0/D/H 常量，与卡上其它时间同一基准。 */
    verifications: [
      {
        id: 'vf_7_1',
        title: 'i18n 词条键集合与基线一致',
        category: 'positive' as const,
        command: 'npm run test:i18n',
        result: 'pass' as const,
        evidence: 'PASS i18n key 集合与基线一致 :: en=2109, zh-CN=2110',
        createdAt: T0 - H * 6
      },
      {
        id: 'vf_7_4',
        title: 'tsc web 无类型错误',
        category: 'positive' as const,
        command: 'npx tsc --noEmit -p tsconfig.web.json',
        result: 'pass' as const,
        evidence: 'exit 0，无输出',
        createdAt: T0 - H * 4
      },
      {
        id: 'vf_7_2',
        title: '失败文案规范自查（48 条 reason）',
        category: 'negative' as const,
        command: 'npm run test:copy',
        /* 最新结果：通过（修过之后）。旧的 fail 在 history 里——证明确实修过。 */
        result: 'pass' as const,
        evidence: 'PASS 48 条 reason 均符合「无法 + 动词」口径；0 处口语化残留',
        createdAt: T0 - H * 2,
        history: [
          {
            result: 'fail' as const,
            command: 'npm run test:copy',
            evidence: '4 条仍用「……不了」句式，需改成「无法 + 动词」；详见 test-results/fail-copy.txt',
            at: T0 - D * 2
          }
        ]
      },
      {
        id: 'vf_7_3',
        title: '设计系统 §五之三 条款回溯核对',
        category: 'regression' as const,
        command: 'npm run test:design',
        result: 'pending' as const,
        evidence: '等待 §五之三 第 3 条改写落地后再跑一次',
        createdAt: T0 - H * 1
      }
    ],
    /* 动态留痕（5 条，覆盖 澄清→方案→实现→CR→验收→结项 各节点，其中 1 条带 commit 链接）。 */
    milestones: [
      {
        id: 'ms_7_1',
        at: T0 - D * 5,
        stage: 'clarify' as const,
        title: '需求提出：统一失败文案的口径',
        detail: '现状 48 条 reason 里有 12 条超 40 字、4 条用了口语句式，先收敛到一条可判定的口径。'
      },
      {
        id: 'ms_7_2',
        at: T0 - D * 4,
        stage: 'plan' as const,
        title: '方案确认：以 design-system §五之三 为准',
        detail: '否掉「保留口语化表达」，理由写进决策 dc_7_2。'
      },
      {
        id: 'ms_7_3',
        at: T0 - D * 3,
        stage: 'build' as const,
        title: '实现：fork.ts 改写 + 判据脚本',
        detail: '48 条 reason 按「无法 + 动词」改写，新增 check-fail-copy 自查脚本。',
        link: { kind: 'commit' as const, ref: 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d' }
      },
      {
        id: 'ms_7_4',
        at: T0 - D * 2,
        stage: 'cr' as const,
        title: 'Code Review：规范自查发现 4 条残留',
        detail: '「……不了」句式仍有 4 条，退回实现阶段修订。'
      },
      {
        id: 'ms_7_5',
        at: T0 - H * 3,
        stage: 'verify' as const,
        title: '验收：判据脚本与词条基线均通过',
        detail: 'i18n 键集合 PASS；失败文案自查在修完 4 条后通过。'
      },
      {
        id: 'ms_7_6',
        at: T0 - H * 1,
        stage: 'close' as const,
        title: '结项：规范口径已落到 §五之三'
      }
    ],
    owner: BOARD_FRONT,
    creator: BOARD_USER,
    /* ── 详情字段 ── */
    priority: 'P0' as const,
    /* 3 个标签：验「卡面最多显示 2 个 + N」。 */
    tags: ['文案', 'i18n', '规范'],
    description: [
      '48 条失败原因现在有 12 条超过 40 字，还有 4 条用了「……不了」这种口语句式。',
      '口径以 `design-system.md` §五之三 为准：一句只讲一件事，说清哪里不对、下一步做什么。',
      '',
      /* 图片只放正文里：用 Markdown 图片语法内联（dataUrl），不存独立附件数组。
         `alt` 写清这是什么图——图裂或读不出时，浏览器显示的就是这句，而不是一块空白。
         示意图本身用浅底 + 边框画成「一眼看得出是示意图」的样子：早先用深灰底，
         在深色界面里像一张加载失败的黑块，看的人以为图片坏了。 */
      '![示意图：失败原因三列对照的版式](' +
        'data:image/svg+xml;utf8,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="180">' +
            '<rect width="420" height="180" rx="10" fill="#f4f4f5"/>' +
            '<rect x="0.5" y="0.5" width="419" height="179" rx="10" fill="none" stroke="#c8c8cc"/>' +
            '<text x="20" y="34" font-family="sans-serif" font-size="15" fill="#52525b">示意图：失败原因三列对照</text>' +
            '<rect x="20" y="50" width="115" height="108" rx="6" fill="#e4e4e7" stroke="#c8c8cc"/>' +
            '<rect x="152" y="50" width="115" height="108" rx="6" fill="#e4e4e7" stroke="#c8c8cc"/>' +
            '<rect x="284" y="50" width="115" height="108" rx="6" fill="#e4e4e7" stroke="#c8c8cc"/>' +
            '<text x="34" y="76" font-family="sans-serif" font-size="12" fill="#71717a">对象</text>' +
            '<text x="166" y="76" font-family="sans-serif" font-size="12" fill="#71717a">原因</text>' +
            '<text x="298" y="76" font-family="sans-serif" font-size="12" fill="#71717a">下一步</text>' +
            '<rect x="34" y="90" width="80" height="8" rx="4" fill="#a1a1aa"/>' +
            '<rect x="34" y="106" width="62" height="8" rx="4" fill="#a1a1aa"/>' +
            '<rect x="166" y="90" width="88" height="8" rx="4" fill="#a1a1aa"/>' +
            '<rect x="166" y="106" width="70" height="8" rx="4" fill="#a1a1aa"/>' +
            '<rect x="298" y="90" width="80" height="8" rx="4" fill="#a1a1aa"/>' +
            '<rect x="298" y="106" width="56" height="8" rx="4" fill="#a1a1aa"/>' +
            '</svg>'
        ) +
        ')',
      '',
      '规范化后的对照示例（改前 → 改后）：',
      '',
      '```ts',
      "// 改前（口语化，主语在被操作对象里）",
      "t('cf.import.readFailed', { name: 'secrets.json' }) // → 'secrets.json 读不了'",
      '// 改后（无法 + 动词，一句说清哪里不对）',
      "t('cf.import.readFailed', { name: 'secrets.json' }) // → '无法读取密钥文件 secrets.json'",
      '```',
    ].join('\n'),
    /* 来源会话：与 dev-mock/data.ts 的 sess_preview_1 对上，跳转才读得懂。 */
    sessionId: 'sess_preview_1',
    sessionTitle: '把导入失败文案统一口径',
    /* #222 调研指针：简报按 sessionId 自动列出（`sess_preview_1` 有两份），文档用显式指针；
       一份存在、一份不存在（验「文件已不在了」只影响单条）。正文不进 board.json，现读现渲染。 */
    research: [
      { kind: 'doc', path: 'E:\\deva\\docs\\research\\2026-12-28-board-research-tab-notes.md' },
      { kind: 'doc', path: 'E:\\deva\\docs\\research\\2026-12-10-removed-brief-notes.md' }
    ],
    /* 进「方案确认」已经 21 天：跨过 7/14 两个阈值，没到 30。 */
    enteredColumnAt: NOW - D * 21
  },
  {
    /* 多条评论（长 + 短 + 带风险）的样板；拖过列未确认。 */
    id: 'card_req_8',
    seq: 8,
    title: '导入时密钥库损坏要能重试，而不是整批放弃',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: true,
    createdAt: T0 - D * 4,
    updatedAt: T0 - H * 5,
    comments: [
      fullReport('services/secrets.ts 与 importer-ipc.ts', T0 - H * 7, {
        risk: '重试会覆盖原文件：要先改名保留，否则用户丢掉原本还能抢救的密钥。'
      }),
      shortNote(T0 - H * 8)
    ],
    owner: BOARD_BACK,
    creator: BOARD_DEVA,
    /* ── 详情字段 ── */
    priority: 'P1' as const,
    tags: ['密钥', '容错'],
    description: [
      '`secrets.json` 损坏时导入整批失败，用户只能重装。希望两条退路：改名保留原文件后重试、或跳过密钥只导会话。',
      '',
      '- [x] 定位到读密钥那一层',
      '- [ ] 重试入口',
      '- [ ] 跳过密钥的降级路径'
    ].join('\n'),
    sessionId: 'sess_preview_2',
    sessionTitle: '导入面板的失败原因分三列',
    enteredColumnAt: NOW - D * 10
  },
  {
    /* 无评论、无描述、无优先级无标签：验「脏数据一穷二白」的卡面。
       **挂 20 个提交**（W1 边界「多」）：提交区在详情页，用来验长列表的滚动与分组。 */
    id: 'card_req_9',
    seq: 9,
    title: '新工作区要能选起点分支，别默认从主目录分叉',
    kind: 'req' as const,
    cardType: 'category' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 4,
    updatedAt: T0 - H * 12,
    comments: [
      fullReport('`redesign/NewWorktreePicker.tsx` 与 worktree 协议', T0 - H * 30),
      fullReport('`main/services/worktree.ts` 现有建树流程', T0 - H * 12, {
        risk: '远端分支拉取失败时当前直接抛错，没给「改用本地」的退路。'
      }),
      shortNote(T0 - H * 4)
    ],
    creator: BOARD_DEVA,
    description: [
      '新建 worktree 时默认从主目录当前分支分叉，但多数时候要基于另一个分支。希望能选起点，并把候选按「最近用过 / 远端 / 本地」分组。'
    ].join('\n'),
    /* ── 结项 AI 候选演示素材：这张卡要有真实留痕，结项候选才能抽出像样的四组内容。
       覆盖四类来源：决策(结论+模块) / 提交(信息+包) / 验收(pass·fail) / 动态(里程碑) / 评论。 ── */
    decisions: [
      decision('dc_9_1', 0, {
        createdAt: T0 - D * 3,
        conclusion: '起点分支从「最近用过 / 远端 / 本地」三组里选，默认最近用过',
        rejected: '让用户手打分支名',
        reason: '手打分支名易错且慢；三组候选覆盖绝大多数场景，默认最近用过最省事',
        scope: 'redesign/NewWorktreePicker.tsx',
        stage: 'scope'
      }),
      decision('dc_9_2', 0, {
        createdAt: T0 - D * 2,
        conclusion: '远端分支列表走主进程统一拉取，渲染层不直连 git',
        reason: '渲染层无 git 权限；统一走主进程便于加超时、缓存与错误态',
        scope: 'main/services/worktree.ts',
        stage: 'detail'
      }),
      decision('dc_9_3', 0, {
        createdAt: T0 - D * 2,
        conclusion: '先只支持本地分支，远端以后再说',
        rejected: '一次把本地/远端都做',
        reason: '想先缩小范围——但实测用户多数要基于远端新分支，本地优先反而挡住了主场景',
        scope: 'redesign/NewWorktreePicker.tsx',
        stage: 'scope',
        status: 'superseded'
      })
    ],
    commits: [
      {
        sha: '9f3a1c7e5b2d4860a1c3e5f7092b4d6a8c0e2f4b',
        message: '新增起点分支选择器（最近/远端/本地分组）',
        author: '界面',
        at: T0 - D * 2,
        package: 'renderer',
        source: 'agent',
        additions: 168,
        deletions: 12
      },
      {
        sha: '4c8e0b2a6d1f3957e2a4c6d8f0b1e3a5c7d9f1b3',
        message: '主进程支持从指定起点建 worktree，附超时与错误态',
        author: '后端',
        at: T0 - D * 2,
        package: 'main',
        source: 'agent',
        additions: 96,
        deletions: 5
      },
      {
        sha: '7d2b4f6a8c0e13579bdf2468ace013579bdf2468',
        message: '候选分组按「最近用过 / 远端 / 本地」，默认最近',
        author: '界面',
        at: T0 - D * 1,
        package: 'renderer',
        source: 'agent',
        additions: 54,
        deletions: 9
      }
    ],
    verifications: [
      {
        id: 'vf_9_1',
        title: '选定起点分支后能正常建出 worktree',
        category: 'positive' as const,
        result: 'pass' as const,
        command: 'pnpm test worktree:create',
        evidence: '三组候选各选一条均成功建出，HEAD 指向所选分支',
        createdAt: T0 - H * 8
      },
      {
        id: 'vf_9_2',
        title: '远端分支列表拉取失败时给出可重试提示',
        category: 'negative' as const,
        result: 'fail' as const,
        command: 'pnpm test worktree:remote-fail',
        evidence: '网络断开时当前直接抛错，没给「改用本地」的退路（见评论风险）',
        createdAt: T0 - H * 3
      },
      {
        id: 'vf_9_3',
        title: '候选按最近用过 / 远端 / 本地分组且顺序正确',
        category: 'positive' as const,
        result: 'pass' as const,
        command: 'pnpm test worktree:candidates',
        evidence: '最近用过的分支排在最前，远端次之，本地在后',
        createdAt: T0 - H * 6
      }
    ],
    milestones: [
      { id: 'ms_9_1', at: T0 - D * 4, stage: 'clarify' as const, title: '澄清：新建 worktree 要能选起点分支' },
      { id: 'ms_9_2', at: T0 - D * 3, stage: 'plan' as const, title: '方案：起点选择器 + 最近/远端/本地候选分组' },
      { id: 'ms_9_3', at: T0 - D * 2, stage: 'build' as const, title: '实现：起点选择器接通主进程建树' },
      { id: 'ms_9_4', at: T0 - H * 8, stage: 'verify' as const, title: '验收：四类分支起点都验证过' },
      { id: 'ms_9_5', at: T0 - H * 1, stage: 'close' as const, title: '结项：起点分支可自选，默认最近用过' }
    ],
    enteredColumnAt: NOW - D * 4
  },
  {
    /* 全勾完的任务列表（验「进度满」的样子）。 */
    id: 'card_req_10',
    seq: 10,
    title: '看板四列的语义与拖拽标记',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 3,
    updatedAt: T0 - H * 18,
    comments: [],
    /* **少量决策（2 条）**：验「很少几条」时的区块形态——不是空态，也不该显得孤零零。 */
    decisions: [
      decision('dc_10_1', 40, {
        conclusion: '四列是生命周期，不是优先级',
        rejected: '按优先级分列（P0 / P1 / P2 各一列）',
        reason: '按优先级分列会让一张卡做完一档就不知道该往哪走；生命周期天然有终点，做完就结项',
        scope: 'BoardColumnView.tsx',
        stage: 'semantic'
      }),
      /* **主验收卡（AC5）**：卡在「实现中」，有一条 `semantic` 级的失效决策 →
       提示「建议退回澄清确认」，点了要**跨两格**退（实现中 → 澄清确认，跳过方案确认）。
       方案 D13 明确「往回可以跨格，往前只能一格」，这一条就是跨格的样板。 */
      decision('dc_10_2', 20, {
        conclusion: '空列收成 44px 窄竖条，竖排显示列名',
        rejected: '空列完全隐藏（不占位）',
        reason: '空列隐藏后四列变成三列，下次拖卡时找不到落点，得先猜这张要往哪个位置放',
        scope: 'board.css',
        stage: 'semantic',
        status: 'superseded',
        supersedes: 'dc_10_1'
      })
    ],
    owner: BOARD_DEVA,
    creator: BOARD_USER,
    priority: 'P1' as const,
    tags: ['看板', '布局'],
    description: [
      '四列是卡的生命周期，不是优先级：待澄清 → 澄清确认 → 方案确认 → 实现中。拖拽只改列与「未确认」标记，不改草稿位。',
      '',
      '- [x] 四列宽度固定 240px',
      '- [x] 空列收成窄竖条，留可落点',
      '- [x] 拖拽只改列，不动草稿位',
      '- [x] 空列收窄而不是消失'
    ].join('\n'),
    sessionId: 'sess_preview_3',
    sessionTitle: '定时任务的运行历史',
    /* 进「实现中」9 天：超过 7 天，会出停滞记号。 */
    enteredColumnAt: NOW - D * 9
  },
  {
    /* **几十条评论**（W1 边界「长」的另一半）：评论数多到要滚动。
       用 `fullReport` 派生，保证长评论的正文不是占位文字。 */
    id: 'card_req_comments',
    seq: 91,
    title: '决策留痕：定了什么、为什么、否掉了什么都要能查回来',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 6,
    updatedAt: T0 - H * 1,
    comments: [
      ...Array.from({ length: 28 }, (_, i) =>
        fullReport(
          i % 3 === 0
            ? '需求访谈记录里的第 ' + (i + 1) + ' 条决策'
            : i % 3 === 1
              ? '设计文档里同主题的旧决策'
              : '`redesign/BoardCardDetail.tsx` 的现有区块划分',
          T0 - H * (40 + i)
        )
      ),
      /* 评论两态（#79）：上面 28 条都是 AI 写的已解决报告。
         这里补两条**人写、未解决**的对照样例：
         · `cm_91_blocking`：显式 `blocking: true` → 作者旁挂「待处理」徽标，操作行可「转为记录」；
         · `cm_91_record`：显式 `blocking: false` → 记录型，不挂徽标，操作行可「标为待处理」。 */
      {
        id: 'cm_91_blocking',
        authorId: 'user',
        authorName: '本机用户',
        createdAt: T0 - H * 2,
        body: '澄清确认前先把这条的验收命令补上：现在还看不出怎么算跑通。',
        resolved: false,
        blocking: true
      },
      {
        id: 'cm_91_record',
        authorId: 'user',
        authorName: '本机用户',
        createdAt: T0 - H * 1.5,
        body: '只是留个记录：这条的口径与闸门一致，不用再处理。',
        resolved: false,
        blocking: false
      }
    ],
    /* **8 条决策**（W1/W2 边界「很多」）：一条 superseded（验「已失效」）、
       一条 proposed（验未确认的区分与「确认」入口）、**两条 rejected**（一条带驳回理由、
       一条不带，见末尾两条），其余 confirmed。
       第 6 条是 mock 里最长的一条理由（验换行与截断）。 */
    decisions: [
      decision('dc_91_1', 140, {
        conclusion: '决策记在卡上，不独立成表',
        rejected: '决策独立成一张表，卡只存引用',
        reason: '独立成表查询更灵活，但打开一张卡要跨表拼装，而且删卡后那些决策还得单独管生命周期',
        scope: 'shared/board-protocol.ts',
        stage: 'semantic'
      }),
      decision('dc_91_2', 120, {
        conclusion: '每条决策带一个模块标签，用单一字符串而不是数组',
        rejected: '模块标签做成数组（一条决策挂多个模块）',
        reason: '标签是反查的索引键；一条挂多个键会让「这个模块有哪些决策」里混进只沾一点边的条目，反而查不准',
        scope: 'board-shared.ts',
        stage: 'scope'
      }),
      decision('dc_91_3', 96, {
        conclusion: 'AI 只能写「待确认」，确认是人的动作',
        rejected: 'AI 直接写入，人事后否掉',
        reason: 'AI 提炼的理由经常是错的而且错得很自信；一条错理由被记下来比没记更糟——没记时你会重新想一遍，记错了你就不想了',
        scope: 'board-api.ts',
        stage: 'semantic'
      }),
      decision('dc_91_4', 60, {
        conclusion: '决策状态分三种：待确认 / 已确认 / 已失效',
        rejected: '只分「生效 / 作废」两种',
        reason: '「还没人看过」和「看过但不认」是两件事：前者要人处理，后者是结论，混在一起会让人以为所有未生效的都是被否掉的',
        scope: 'shared/board-protocol.ts',
        stage: 'detail',
        status: 'proposed',
        decidedBy: 'persona-front'
      }),
      /* **已失效**：验「已失效」状态。原来定的是「决策和产物分开两个区块」，
         后来产物整个砍掉了，这条自然失效。 */
      decision('dc_91_5', 30, {
        conclusion: '卡详情里决策与产物分两个区块显示',
        rejected: '决策塞进产物区块下面',
        reason: '两者生命周期不同：产物跟代码走、决策跟讨论走，混在一块会让「这条决策是哪次改的」说不清',
        scope: 'BoardCardDetail.tsx',
        stage: 'scope',
        status: 'superseded',
        supersedes: 'dc_91_1'
      }),
      decision('dc_91_6', 8, {
        conclusion: '决策列表按创建时间升序排，最新的在最下面',
        rejected: '倒序（最新的在最上面）',
        reason:
          '这里要选一个方向说清楚，并且要能禁得住「为什么不反过来」这一问。按时间升序读下来，是一条「这件事怎么一步步定成现在这样」的线：最上面是最早的结论，往下是后来怎么修正的，最底下是现在生效的那条。如果倒序，第一次打开的人会先看到最新的一条，而这条往往是在纠正前面某条——读者不知道它在纠正什么，得先往下翻才知道上下文，等于每次都要倒着读一遍。倒序唯一的优势是「最近发生了什么」上手快，但那件事评论区已经按时间倒序在做了，决策区不必再重复一遍同样的排序逻辑。另一个考虑是新增决策时的观感：升序下新条目追加在末尾，滚到底就能看到，位置稳定；倒序下新条目插在顶部，整个列表会往下推一格，正在读中间某条的人会突然发现眼前的内容变了。这个位移在评论很多的卡上尤其明显（这张卡就有 28 条评论要滚很久）。所以最终定升序，并且写入口负责维持顺序，不让界面每次渲染时再排一次。',
        scope: 'BoardCardDetail.tsx',
        stage: 'detail'
      }),
      /* **已驳回（带理由）**：AI 提了、用户否了并写了原因。
         两行读下来要能看出区别：`reason` 是 AI 当初为什么这么提，`rejectReason` 是人为什么不要。 */
      decision('dc_91_7', 20, {
        conclusion: '决策区默认折叠成一行「8 条决策」，点开才展开',
        rejected: '始终展开全部决策',
        reason: '卡详情本来就长，决策区夹在描述与提交之间，默认全展会把评论推到很下面。折叠能让人先看到卡的状态。',
        scope: 'BoardCardDetail.tsx',
        stage: 'scope',
        status: 'rejected',
        rejectReason:
          '折叠起来就没人看了。这个区块存在的理由恰恰是「半年后打开能一眼看到定了什么」——要的多点一次，等于把它变成需要主动想起来才去看的东西。评论区已经有折叠后无人展开的前例。'
      }),
      /* **已驳回（未说明理由）**：只填结论与提议理由，**不填** `rejectReason` ——
         验界面那句「用户未说明理由」的兜底真的显示出来，而不是留空行或伪造一句。 */
      decision('dc_91_8', 12, {
        conclusion: '决策区按模块标签分组，同一模块的决策折在一起',
        rejected: '平铺成一条时间线',
        reason: '按模块看更接近「我要改这个文件时想查什么」，也能顺便看出哪个模块的决策特别多。',
        scope: 'redesign/BoardDecisionBlock.tsx',
        stage: 'detail',
        status: 'rejected'
      })
    ],
    owner: BOARD_DEVA,
    creator: BOARD_USER,
    priority: 'P0' as const,
    tags: ['决策', '留痕'],
    description: [
      '现在定了什么只留在对话里，压缩一次就没了；半年后没人敢改旧决定。',
      '每条决策至少要能回答三件事：结论、被否掉的方案、为什么。还要带模块标签，能反查。',
      '',
      '- [x] 决策记在卡上',
      '- [x] 每条带模块标签',
      '- [ ] 状态可切换待确认 / 已确认 / 已失效',
      '- [ ] 失效时给退回建议'
    ].join('\n'),
    enteredColumnAt: NOW - D * 2
  },
  {
    id: 'card_req_11',
    seq: 11,
    title: '评论要能标已解决，计数随之减一',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarified' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 3,
    updatedAt: T0 - H * 22,
    comments: [fullReport('shared/board-protocol.ts 的 BoardComment.resolved', T0 - H * 23)],
    owner: BOARD_FRONT,
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['评论'],
    /* 描述/步骤/附件都没有：验「详情区只有优先级和标签时」的形态。 */
    enteredColumnAt: NOW - D * 2,
    /* #58 测试门样例（通过）：命令 + 一次通过的检查，`headSha` 与 mock 的 MOCK_HEAD 相同 → gate passed。 */
    testCommand: 'node qa-pass.cjs',
    testTimeoutMs: 120000,
    testCheck: {
      command: 'node qa-pass.cjs',
      exitCode: 0,
      ok: true,
      at: NOW - H * 3,
      durationMs: 1240,
      timeoutMs: 120000,
      headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d',
      stdoutTail: 'PASS 评论标记已解决后计数随之减一\nOK 12 tests passed\n',
      stderrTail: ''
    }
  },
  {
    id: 'card_req_13',
    seq: 13,
    title: '定时任务的运行历史只留最近 50 条',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarified' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 2,
    updatedAt: T0 - H * 30,
    comments: [shortNote(T0 - H * 32)],
    owner: BOARD_BACK,
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['定时任务'],
    sessionId: 'sess_preview_3',
    sessionTitle: '定时任务的运行历史',
    enteredColumnAt: NOW - D * 8,
    /* #58 测试门样例（失败带输出尾部）：`headSha` 与 MOCK_HEAD 相同、命令相同，但退出码 2 → gate failed。 */
    testCommand: 'npx vitest run src/history-keep.test.ts',
    testTimeoutMs: 90000,
    testCheck: {
      command: 'npx vitest run src/history-keep.test.ts',
      exitCode: 2,
      ok: false,
      at: NOW - H * 5,
      durationMs: 3800,
      timeoutMs: 90000,
      headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d',
      stdoutTail: [
        ' RUN  v2.1.0 /workspace/apps/desktop',
        '',
        ' ❯ src/history-keep.test.ts (3 tests | 2 failed) 2104ms',
        '   × 只保留最近 50 条：第 51 条写入后 oldest 仍是第 1 条',
        '     → expected 50 to be 51',
        '   × 旧条目被清理后不再参与计数',
        '     → expected 1 to be 0',
        '',
        ' Test Files  1 failed (1)',
        '      Tests  2 failed (3)'
      ].join('\n'),
      stderrTail: 'Error: expected 50 to be 51\n  at src/history-keep.ts:42:11\n'
    }
  },
  {
    /* **草稿**（W1 边界「草稿」）：还没被确认为真卡。
       原来的标题讲产物模板，产物已删，改成一个真实的草稿议题。 */
    id: 'card_req_14',
    seq: 14,
    title: '草稿：看板列表要能按需加载，几千张卡不一次拉完',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: true,
    dragged: false,
    createdAt: T0 - H * 20,
    updatedAt: T0 - H * 20,
    comments: [],
    owner: BOARD_FRONT,
    creator: BOARD_USER,
    priority: 'P1' as const,
    tags: ['看板', '分页'],
    description: [
      '开源项目说不准有人建几千张卡，一次全渲染会卡死。先按需加载，滚动到底再拉下一批。',
      '',
      '- [x] 定了按需加载的方向',
      '- [ ] 分页口径（按列分还是整板分）'
    ].join('\n'),
    /* 进「待澄清」只 3 小时：不到 7 天，不出停滞记号。 */
    enteredColumnAt: NOW - H * 3
  },
  {
    id: 'card_req_15',
    seq: 15,
    title: '记忆归纳期间被改动时不要覆盖用户的手改',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 2,
    updatedAt: T0 - H * 34,
    comments: [],
    creator: BOARD_DEVA,
    priority: 'P0' as const,
    tags: ['记忆', '并发'],
    enteredColumnAt: NOW - D * 16
  },
  {
    /* **会话内「AI 建草稿 → 点胶囊确认转正」的演示卡**。
       `draft: true` + `sessionId` 指向预览会话 `sess_preview_1`：
       它不是「认领」（claims 为空），而是「这个会话里 AI 建出来的草稿」——
       `BoardClaimBar` 靠 `draft && sessionId === 当前会话` 把它纳入胶囊，
       点开弹确认窗，确认后转正式卡并入 claims（用户原话「确认后关联」）。
       **人工在看板建的草稿不走这条**：那条没有 `sessionId`，胶囊不认，路径不动。 */
    id: 'card_req_26',
    seq: 26,
    title: 'AI 提案：会话内确认后把草稿转正',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: true,
    dragged: false,
    sessionId: 'sess_preview_1',
    sessionTitle: '把导入失败文案统一口径',
    createdAt: T0 - H * 1,
    updatedAt: T0 - H * 1,
    comments: [],
    creator: BOARD_DEVA,
    priority: 'P1' as const,
    tags: ['看板', '会话'],
    description: [
      '这条是 AI 在本会话里用 board_create 建出的草稿卡（还没经人确认）。',
      '',
      '- 未确认时是一张草稿，占着第 1 列但不进流程',
      '- 会话头部的认领胶囊里能点到它 → 弹出确认窗',
      '- 点「确认」即转为正式卡，并把它关联到本会话'
    ].join('\n'),
    enteredColumnAt: NOW - H * 1
  },
  {
    id: 'card_req_17',
    seq: 17,
    title: '备份页的竖排卡片改成设置行结构',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 1,
    updatedAt: T0 - H * 40,
    comments: [],
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['备份'],
    enteredColumnAt: NOW - D * 31,
    /* #58 测试门样例（已过期 stale-head）：检查在旧 HEAD 上通过，之后 HEAD 变了 → gate stale-head。 */
    testCommand: 'npm run test:backup',
    testCheck: {
      command: 'npm run test:backup',
      exitCode: 0,
      ok: true,
      at: NOW - D * 3,
      durationMs: 860,
      timeoutMs: 120000,
      headSha: 'd4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3',
      stdoutTail: 'PASS 备份页 6 项设置字段齐全\n',
      stderrTail: ''
    }
  },
  {
    /* **AC5 第二档：`scope` 级失效** → 提示「建议退回方案确认」。
       卡在「实现中」，退到「方案确认」是**跨一格**（设计上允许跨格）。 */
    id: 'card_req_scope',
    seq: 92,
    title: '导入面板的失败原因分三列显示',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    /* 第二张由 `sess_preview_1` 认领的卡 —— 专供「认领胶囊的红点（卡住）态」这一界面状态。
       它与 #7 同属「导入失败文案」这条线，认领关系本身说得通（不是为演示硬造的）。
       没有它，`BoardClaimBar` 的四态里只有「待处理（橙）」看得见：
       判红要 `queueState()` 里有一条**已过 `dueAt + STUCK_GRACE_MS`** 的队列项，
       而队列项按 `(sessionId, cardId)` 取，同一张卡只能占一项（`mineQueue` 用 Map set），
       所以必须挂在**与 #7 不同的第二张卡**上，否则会把 #7 自己也弄红。
       字段形状见 `shared/board-protocol.ts:289` 的 `BoardClaim`。 */
    /* 2026-12-18 起「当前卡」按本会话 claim 的 `lastActiveAt` 最大选（`RequirementBar.tsx` 的
       `currentId`）。这张是全抽屉唯一带「卡住」信号的演示卡，必须当默认当前卡，
       所以时间给本会话最新的 1 小时前（其余认领都是 `NOW - H*2`）——否则默认展开的组
       与截图里的当前行都会换成别的卡。 */
    claims: [{ sessionId: 'sess_preview_1', name: '把导入失败文案统一口径', lastActiveAt: NOW - H * 1 }],
    /* 挂到造数用的归类 `card_cat_101`（`board-groups.ts`）下：会话头部「关联需求」弹层按归类分组后，
       这张「实现中 + 卡住」的卡正好是**默认展开组里的当前卡**，一打开就能同时看到
       「组头进度」「分节小标题」「行内信号」三样。不挂的话它会落进「不属于任何归类」那组，
       默认展开的就不是有 12 张的那个大组了。 */
    parentId: 'card_cat_101',
    childOrder: 0,
    createdAt: T0 - D * 4,
    updatedAt: T0 - H * 3,
    comments: [],
    owner: BOARD_FRONT,
    creator: BOARD_DEVA,
    priority: 'P1' as const,
    tags: ['导入', '布局'],
    /* 描述里带一段 Markdown 任务列表（勾了一半）：验「有进度」的样子。
       原先放在 `card_req_7`（归类）的描述里 —— 归类已经把功能点页签砍掉了，描述里再出现
       四个勾选框，读起来就像「归类怎么还有功能点」。任务列表本身是好样板，挪到这张需求卡上：
       它与 #7 同属导入失败文案这条线，而且没有 `features` 字段，不会与功能点页签撞。 */
    description: [
      '原来只打算改导入面板，后来又定了设置页一起改。',
      '',
      '- [x] 把 48 条 reason 抄进一张对照表',
      '- [x] 逐条按判据跑一遍，标出偏离项',
      '- [ ] 改写偏离项，保留原版存量',
      '- [ ] 再跑一次 check-copy-tone 确认全绿'
    ].join('\n'),
    decisions: [
      decision('dc_scope_1', 30, {
        conclusion: '这次只改导入面板，设置页下一轮再说',
        rejected: '导入面板与设置页一起改',
        reason: '两处一起动会把提交拆成两摊，回滚时说不清哪一处引起的回归',
        scope: 'ImportPane.tsx',
        stage: 'scope',
        status: 'superseded'
      }),
      /* 第二条 `scope` 级失效：**为了让#92 的点击链路可重复测**——只有一条失效决策时，
         点一次退回就把状态消耗光了（提示消失），补测第二次得重启 mock。
         两条同时失效时目标列相同（都是方案确认），点完仍有一条留在卡上，
         正好还能顺带验「退回后已失效的决策仍然留着」。 */
      decision('dc_scope_2', 18, {
        conclusion: '设置页这一轮不动，只留一个入口占位',
        rejected: '设置页与导入面板同批改完',
        reason: '设置页的失败原因文案还没定稿，先改它会把不成熟的文案推进主分支',
        scope: 'SettingsPane.tsx',
        stage: 'scope',
        status: 'superseded'
      })
    ],
    enteredColumnAt: NOW - D * 5,
    /* #58 测试门样例（已过期 stale-command）：卡上命令与最近一次检查跑的命令不一致 → gate stale-command。 */
    testCommand: 'npm run test:import -- --strict',
    testCheck: {
      command: 'npm run test:import',
      exitCode: 0,
      ok: true,
      at: NOW - H * 8,
      durationMs: 1450,
      timeoutMs: 120000,
      headSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d',
      stdoutTail: 'PASS 导入失败文案 32 条口径一致\n',
      stderrTail: ''
    }
  },
  {
    /* **AC5 第三档：全是 `detail` 级失效** → **不提示**（原地改）。
       这张卡用来验「不该出现提示的时候确实没出现」，否则「一直显示提示」也会被当成通过。 */
    id: 'card_req_detail',
    seq: 93,
    title: '看板卡面标签最多显示两个，其余折成 +N',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 3,
    updatedAt: T0 - H * 6,
    comments: [],
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['看板', '卡面'],
    decisions: [
      decision('dc_detail_1', 26, {
        conclusion: '折成「+N」时用加号，不用「等 N 个」',
        rejected: '写成「等 3 个」',
        reason: '卡面只有 222px 宽，多两个字会把标签行挤到第二行',
        scope: 'BoardCardProps.tsx',
        stage: 'detail',
        status: 'superseded'
      })
    ],
    enteredColumnAt: NOW - D * 3
  },
  {
    /* ★ **W4 核心验收卡（AC6）**：AI 天天有评论、但 23 天没换列。
     *
     * 两个数刻意拉开：
     * - `enteredColumnAt` = 23 天前 → **停滞 23 天**（跨过 7/14 两档，没到 30）
     * - `updatedAt` = 4 分钟前 → **最近活动「4 分钟前」**
     *
     * 这张卡是「停滞与最近活动必须分开」的唯一反例证明：如果实现退回成用
     * `updatedAt` 算停滞，它算出来是 0 天、永远筛不出来——而它恰恰是最该被看见的那种卡
     * （AI 一直在动，但从没推进）。
     *
     * 评论造 7 条（合规报告），让「天天在写」这件事在界面上看得见。 */
    id: 'card_req_ai_busy',
    seq: 94,
    title: '定时任务的运行历史要能按失败原因筛选',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 26,
    /* 4 分钟前刚写过评论 —— 这是「最近活动」。 */
    updatedAt: NOW - 4 * 60000,
    comments: Array.from({ length: 7 }, (_, i) =>
      fullReport(`第 ${i + 1} 轮运行日志（\`main/services/tasks.ts\`）`, NOW - 4 * 60000 - H * (i * 3))
    ),
    owner: BOARD_DEVA,
    creator: BOARD_USER,
    priority: 'P1' as const,
    tags: ['定时任务', '筛选'],
    description: [
      '运行历史现在只有时间与状态，失败的那几条要一条条点开才知道为什么失败。希望能按失败原因筛选。',
      '',
      '- [x] 定了按失败原因分组',
      '- [ ] 筛选栏入口',
      '- [ ] 失败原因的归类口径'
    ].join('\n'),
    /* 23 天没换列 —— 这是「停滞」。合成一个数就看不到这个矛盾了。 */
    enteredColumnAt: NOW - D * 23
  },
  /* ═══════════════ 以下为本轮补量：让每一列都有足够的卡可以滚 ═══════════════
   *
   * 目的不是"堆数量"，而是让**列内等高 + 动作条贴底**这个改动有东西可看，
   * 同时避免用户看到空列以为功能没做。每一列按「空态 / 正常 / 边界」三档铺：
   * - 空态：`card_req_9` 那种一穷二白的卡，各列都放一张
   * - 边界：超长标题、超多标签、超多评论、超长描述
   */
  {
    /* 边界：无标签、无描述、无优先级 —— 卡面最矮的形态，用来对照"有标签的卡"高多少。 */
    id: 'card_req_18',
    seq: 18,
    title: '看板设置里的列宽改了之后，刷新会回到默认值',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 6,
    updatedAt: T0 - D * 6,
    comments: [],
    creator: BOARD_USER,
    enteredColumnAt: NOW - D * 6
  },
  {
    id: 'card_req_19',
    seq: 19,
    title: '卡详情里改完优先级，卡面要立刻跟着变',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 9,
    updatedAt: T0 - H * 20,
    comments: [shortNote(T0 - H * 20)],
    owner: BOARD_FRONT,
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    /* 边界：标签多到卡面要折成 +N（卡面只显示 2 个）。 */
    tags: ['实时', '状态', '列表', '同步'],
    description: '详情页改完优先级，关掉详情回到列表，卡面上还是旧的 P 值，要刷新才变。',
    decisions: [
      decision('dc_19_1', 0, {
        createdAt: T0 - H * 22,
        conclusion: '详情页改完不重拉列表，只就地替换那一条',
        rejected: '整列重拉',
        reason: '重拉会丢滚动位置，而且「刚改完卡就跳走」比「值没更新」更让人困惑',
        scope: 'redesign/BoardPane.tsx',
        stage: 'detail'
      })
    ],
    enteredColumnAt: NOW - D * 9
  },
  {
    id: 'card_req_20',
    seq: 20,
    title: '搜索框输入中文时能不能不打断输入法',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarified' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 12,
    updatedAt: T0 - D * 2,
    comments: [],
    owner: BOARD_FRONT,
    creator: BOARD_USER,
    priority: 'P1' as const,
    tags: ['搜索'],
    description: '拼音输到一半列表就开始过滤，候选词还没选完结果已经变了，等于没法搜中文。',
    enteredColumnAt: NOW - D * 2
  },
  {
    id: 'card_req_21',
    seq: 21,
    title: '列头那个计数，筛完之后是显示筛后数还是全部',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarified' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 14,
    updatedAt: T0 - H * 30,
    comments: [fullReport('redesign/BoardPane.tsx 的 counts 与列头 badge 两处', T0 - H * 30)],
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['计数', '筛选'],
    description: [
      '列头写「待澄清 5」，但筛了「我的」之后列里只剩 2 张，列头还是 5。',
      '两个数都可能对，但你得先定一个：**筛后数**（跟列表一致）还是**全部数**（列头是稳定参照）。'
    ].join('\n'),
    decisions: [
      decision('dc_21_1', 0, {
        createdAt: T0 - H * 30,
        conclusion: '列头计数跟随筛选，还是始终显示全部',
        reason: '选「跟随筛选」更直观，但列头会跟着筛选变，失去参照作用。这条还没定，留成待确认',
        scope: 'redesign/BoardPane.tsx',
        stage: 'semantic',
        status: 'proposed'
      })
    ],
    enteredColumnAt: NOW - D * 14
  },
  {
    id: 'card_req_22',
    seq: 22,
    title: '拖卡换列时能不能不弹那个"确认留在这一列"',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 18,
    updatedAt: T0 - H * 8,
    comments: [],
    owner: BOARD_DEVA,
    creator: BOARD_USER,
    priority: 'P1' as const,
    tags: ['拖拽', '交互'],
    description: '拖过去之后卡上多一个「确认留在这一列」按钮，不点就一直挂着。拖拽本身不就是确认了吗。',
    decisions: [
      decision('dc_22_1', 0, {
        createdAt: T0 - H * 9,
        conclusion: '拖了就自动确认，不要二次点击',
        rejected: '拖过去之后卡上挂一个「确认留在这一列」按钮',
        reason: '否掉了上面这条：拖拽是移动，不是承诺；在墙上拖着玩一下不该改变需求状态',
        scope: 'redesign/BoardColumnView.tsx',
        stage: 'semantic',
        status: 'superseded'
      })
    ],
    enteredColumnAt: NOW - D * 18
  },
  {
    id: 'card_req_24',
    seq: 24,
    title: '结项之后那张卡去哪了',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 30,
    updatedAt: T0 - D * 1,
    comments: [],
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['结项'],
    description: '结项之后卡就从列表里消失了，想看历史结项都得去翻文件。要不要一个"已完成"视图。',
    decisions: [
      decision('dc_24_1', 0, {
        createdAt: T0 - D * 2,
        conclusion: '本期不做已完成视图，结项即离开看板',
        rejected: '加一个「已完成」列，让结项的卡留在板上',
        reason: '看板是「在做的事」，做完的不该占位置；要看历史走会话与提交',
        scope: 'redesign/BoardPane.tsx',
        stage: 'scope'
      })
    ],
    enteredColumnAt: NOW - D * 1
  },
  {
    id: 'card_req_25',
    seq: 25,
    title: '卡面「24 天没动」这个数和停滞天数经常一样，是不是重复了',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 25,
    updatedAt: T0 - H * 3,
    comments: [shortNote(T0 - H * 3), shortNote(T0 - H * 40)],
    creator: BOARD_USER,
    priority: 'P1' as const,
    tags: ['卡面', '信息密度'],
    description: [
      '两个数大多数时候一样（都是 24 天），只有"一直在写评论但没换列"时才会分叉。',
      '那种分叉正是最该看到的，但不分叉的时候两个一样的数并排放着就是噪音。'
    ].join('\n'),
    enteredColumnAt: NOW - D * 25
  },
  {
    /* **超长标题**（W1/AC2 边界「长」）：标题 100+ 字，用来验卡面在 160px 最窄列下的截断
       与卡详情页标题的换行（不溢出、不撑破头部）。此前注释声称「子卡里有一条 >40 字」，
       实际那批 30 块已被清理、只剩 27 字的 2 块，等于这一类在数据里不存在——补在这里。
       故意不带描述/提交/评论：把「超长标题」这一个变量单独拎出来，不被别的形态干扰。 */
    id: 'card_req_longtitle',
    seq: 27,
    title:
      '窗口在 1280 宽以下时，把每一列单独收起之后再点列头的折叠按钮恢复，整块看板会横向抖动一下，而且刚才收起的那一列宽度不会回到收起之前的数值，得手动再拖一次才行',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 2,
    updatedAt: T0 - H * 5,
    comments: [],
    owner: BOARD_FRONT,
    creator: BOARD_USER,
    priority: 'P2' as const,
    tags: ['卡面', '响应式'],
    enteredColumnAt: NOW - D * 2
  },

  /* ══════════════ 区块「最近操作时间」三态样板（96/97/98） ══════════════
   *
   * 卡详情页每个页签标题右边有一个「本区最近 X 有更新」小标签（`BoardCardDetail.blockNoteFor`），
   * 措辞分三档（`blockNoteTier`）：没落后只报日期；落后 1–6 天补「已落后 N 天」；
   * 落后 ≥ 7 天**换句式**「已 7 天以上没动」并转橙（精确天数在 `title` 悬停里）。
   * 三张卡把这几档一次摆齐，用同一个整卡 `updatedAt` 基准对比，才知道「哪块该橙、为什么」。
   * **天数一律留出余量**（如 1 天 1 小时、20 天），正好压在整天数上会因向下取整掉到下一档。
   *
   * **时间基准是 `Date.now()`（`NOW`），不是 `T0`**：`T0` 是固定的 2026-11 某日，
   * 用它倒推出来的「20 天前」其实已经是四十多天前，过几天还会更久——同 `enteredColumnAt` 的理由。
   * 三张卡的 `updatedAt` 都是 `NOW - H`（1 小时前）：
   * 于是「区块落后」只由区块自己的时刻决定，与「整卡多久没动」不混在一起。
   *
   * 数据全部走上面的 `decision()` / `fullReport()` / `shortNote()`，不手抄字段
   * （手抄一份就会在协议加字段时静默过期）。`scope` 必填：`DecisionItem` 里会 `scope.split`。
   */
  {
    /* 卡 A —— **五个留痕区块全部落后**：期望五个页签的内容区全橙。 */
    id: 'card_req_96',
    seq: 96,
    title: '三种留痕状态样板：全部落后（橙）',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: NOW - D * 60,
    updatedAt: NOW - H * 1,
    enteredColumnAt: NOW - D * 40,
    comments: [fullReport('区块新旧判定的口径，25 天没动', NOW - D * 25)],
    decisions: [
      decision('dc_96_1', 0, {
        conclusion: '区块落后整卡 7 天以上时，标题右边的时间转橙',
        reason: '绝对日期读不出「多久没动」，橙色是这一块唯一的「不对劲」信号',
        scope: 'redesign/BoardCardDetail.tsx',
        stage: 'scope',
        createdAt: NOW - D * 20
      })
    ],
    /* 提交这块卡面的提交数据由 `bridge.ts` 的种子逻辑挂给 `BOARD_ALL_CARDS[0]`，
       所以这里直接写 `commits`（种子只对第一张卡 / 多提交那张卡覆盖 `commits`）。 */
    commits: [seedCommit('c96a1b2c3d4e5f60718293a4b5c6d7e8f9012345', '给区块标题加时间标签', NOW - D * 15)],
    verifications: [
      {
        id: 'vf_96_1',
        title: '落后区块的时间标签转橙',
        category: 'positive' as const,
        command: 'npm run test:board-ui',
        result: 'pass' as const,
        evidence: 'E1 · warn=true，色值 rgb(217,134,11)',
        createdAt: NOW - D * 30
      }
    ],
    milestones: [
      { id: 'ms_96_1', at: NOW - D * 45, stage: 'clarify' as const, title: '需求提出：区块时间标签' },
      { id: 'ms_96_2', at: NOW - D * 40, stage: 'build' as const, title: '实现：标题行内标签' }
    ],
    creator: BOARD_DEVA,
    priority: 'P1' as const,
    tags: ['留痕', '样板']
  },
  {
    /* 卡 B —— **五个留痕区块全部新鲜**（都在 1 天内）：期望全灰、完全不显眼。
       与卡 A 是同一张脸的对照组：同屏切换只差颜色。 */
    id: 'card_req_97',
    seq: 97,
    title: '三种留痕状态样板：全部新鲜（灰）',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: NOW - D * 10,
    updatedAt: NOW - H * 1,
    enteredColumnAt: NOW - H * 20,
    comments: [shortNote(NOW - H * 3)],
    decisions: [
      decision('dc_97_1', 0, {
        conclusion: '正常态的时间标签退到 11px 灰字，不与 12px 的区块标签抢层级',
        reason: '时间贴着标题走，它不该比标题更响',
        scope: 'redesign/board.css',
        stage: 'detail',
        createdAt: NOW - H * 4
      })
    ],
    commits: [seedCommit('c97f0e1d2c3b4a5968778695a4b3c2d1e0f99887', '区块时间标签退回灰字', NOW - H * 6)],
    verifications: [
      {
        id: 'vf_97_1',
        title: '正常态不挂 warn 类',
        category: 'positive' as const,
        command: 'npm run test:board-ui',
        result: 'pass' as const,
        evidence: 'E2 · warn=false，色值 rgb(138,138,148)',
        createdAt: NOW - H * 5
      }
    ],
    milestones: [
      { id: 'ms_97_1', at: NOW - H * 9, stage: 'build' as const, title: '实现：三态口径收进 blockNoteState' },
      { id: 'ms_97_2', at: NOW - H * 2, stage: 'verify' as const, title: '验收：两态同句式、只差颜色' }
    ],
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['留痕', '样板']
  },
  {
    /* 卡 C —— **同一张卡里四档并排**：决策 stale（换句式 + 橙）/ 提交 behind 1 天 /
       动态 behind 5 天 / 验收与评论空态。切页签就能直接对比「1 天、5 天、19 天」三种说法，
       这是 `blockNoteTier` 三档唯一能同屏对照的地方。 */
    id: 'card_req_98',
    seq: 98,
    title: '三种留痕状态样板：混合 + 空态',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: NOW - D * 30,
    updatedAt: NOW - H * 1,
    enteredColumnAt: NOW - D * 12,
    comments: [],
    decisions: [
      decision('dc_98_1', 0, {
        conclusion: '空态说「本区还没有记录」，不显示时间戳',
        reason: '没有记录就没有「最近」可言，编一个时刻只会误导',
        scope: 'redesign/BoardCardDetail.tsx',
        stage: 'semantic',
        createdAt: NOW - D * 20
      })
    ],
    /* 提交：整卡（1 小时前）比它新 1 天多 → tier=behind、n=1（「已落后 1 天」）。
       用 1 天 1 小时而不是整 1 天：整 1 天向下取整会退成 0 天、落到 fresh，验不到这一档。 */
    commits: [seedCommit('c98abcdef0123456789abcdef0123456789abcdef', '补三态样板卡', NOW - D * 1 - H * 1)],
    verifications: [],
    /* 动态取的是五类留痕的最晚一条：这里 5 天 1 小时前 → tier=behind、n=5（「已落后 5 天」）。
       用 5 天而不是 3 天：和「提交」的 1 天拉开，两档数字不同才看得出句子里的 N 是现算的。 */
    milestones: [{ id: 'ms_98_1', at: NOW - D * 5 - H * 1, stage: 'plan' as const, title: '方案：三张样板卡覆盖三态' }],
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['留痕', '样板']
  },

  /* ══════════════ 极限长文本样例（#142） ══════════════
   *
   * 新增的**集中卡** `card_req_longtext`：把「会显示到界面」的各类长文本集中放好，平时开预览点开它
   * 就能看到长文本状态下各区块的折行 / 截断 / 滚动，不必走查时再临时注入。标题的**极限样例仍用
   * `card_req_longtitle`**（`--break=truncate-title` 针对它），本卡不再重复标题的极限值；其余正常卡
   * 仍保持短文案，正常与极限两种状态并存、互不干扰（散进正常卡会让既有走查的断言与截图全部漂移，
   * 所以集中单独一条）。
   *
   * 阈值：中文 ≥60 字，或一个无空格长串（URL / 路径 / 文件名，非中文非空白）≥40 字符。
   * 判据 `.deva/qa/check-mock-extremes.cjs` 按字段域量最长样例，这张卡供它吃：
   * 里程碑标题 / 里程碑详情 / 提交信息 / 验收标题 / 验收命令 / 验收证据 / 决策否掉方案。
   */
  {
    id: 'card_req_longtext',
    seq: 99,
    title: '极限长文本样例：各类文本域的超长与不换行串都集中在这张卡上',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: NOW - D * 2,
    updatedAt: NOW - H * 4,
    enteredColumnAt: NOW - D * 2,
    creator: BOARD_DEVA,
    priority: 'P2' as const,
    tags: ['边界', '长文本'],
    /* #222 调研边界样例：无 sessionId → 全靠显式指针。
       - `sess_preview_2` 的简报（tier 1）
       - 一条指向已不存在的会话简报（单条显示「文件已不在了」）
       - 一份超长文件名文档 + 一份不存在的文档 */
    research: [
      { kind: 'brief', sessionId: 'sess_preview_2', ts: '2026-12-27T16-20-00Z' },
      { kind: 'brief', sessionId: 'sess_preview_gone', ts: '2026-12-01T08-00-00Z' },
      { kind: 'doc', path: 'E:\\deva\\docs\\research\\board-research-tab-boundary-states-walkthrough-report-2026-12-28-abcdef0123456789.md' },
      { kind: 'doc', path: 'E:\\deva\\docs\\research\\2026-12-10-removed-brief-notes.md' }
    ],
    description: [
      '这一张卡把所有会显示到界面的长文本集中放好：描述、里程碑、提交、验收、决策各来一条极限值，',
      '平时开预览点开它就能看到长文本的折行与截断，不必再走查时临时注入。',
      '',
      '一个故意不换行的长串（验 `overflow-wrap` / 横向滚动，不撑破容器）：',
      '',
      'https://deva.example.com/knowledge/briefs/session-2026-12-23T13-41-07Z/2026-12-23-approval-gate-commit-integration-and-extremes-fixture-report-abcdef0123456789',
      '',
      '一段中文长描述（≥60 字）用来验正文列在窄窗口下拉到 320px 时中文按字折行、行高不被撑开、',
      '段落之间不出现横向溢出条，也不把右侧的滚动条挤到看不见的位置，长 URL 与长 sha 都留在各自容器内。'
    ].join('\n'),
    comments: [shortNote(NOW - H * 5)],
    decisions: [
      decision('dc_longtext_1', 6, {
        conclusion: '极限长文本样例集中成一张卡，不散进其它卡',
        rejected:
          '把超长里程碑、超长提交说明、超长验收标题分散塞进已有的十几张正常卡里，让每张卡都顺带长一点，看起来数据更「自然」也不必再造一张卡，结果正常样例不再是正常样例、既有走查与截图也全部要重来',
        reason: '集中成一张卡，走查长文本时只要点开它，正常卡仍保持短文案，两种状态互不干扰；散进正常卡会让既有走查的断言与截图全部漂移',
        scope: 'src/board/board-data.ts',
        stage: 'scope',
        decidedAt: NOW - H * 5
      })
    ],
    /* 提交：一条超长标题（≥60 字）+ 一个 40 位 sha。界面上提交行按两列折行，sha 定长不换行。 */
    commits: [
      seedCommit(
        'c99abcdef0123456789abcdef0123456789abcde',
        'fix(board): 列宽拖到最窄时卡片标题与下拉箭头连排并溢出容器边缘，改成标题单行省略、箭头固定右侧且不参与收缩，同时保证鼠标悬停仍能看到完整标题',
        NOW - H * 8
      )
    ],
    verifications: [
      {
        id: 'vf_longtext_1',
        title: '极限长文本在窄窗口下按字折行、不出现横向溢出条、也不把右侧滚动条挤出可视区，长地址与长 sha 都留在自己的容器内不撑破布局，更不与相邻区块的边框重叠、不把整个页面撑出横向滚动',
        category: 'positive' as const,
        command:
          'node scripts/checks/board-comment-blocking/ui-guard-with-an-extremely-long-script-file-name-0123456789.cjs',
        result: 'pass' as const,
        evidence:
          'E1，320px 列宽下该卡七个区块的 scrollWidth 全部等于 clientWidth，页面 documentElement 也没有横向滚动；长 URL 与 40 位 sha 都在自身容器内换行或保持定长，右侧滚动条位置与正常宽度时一致、没有被内容挤走',
        createdAt: NOW - H * 7
      }
    ],
    milestones: [
      {
        id: 'ms_longtext_1',
        at: NOW - D * 2,
        stage: 'clarify' as const,
        title: '需求提出：把「会显示到界面」的各类长文本集中成一张卡，默认数据里就带超长样例，平时打开预览就能看到长文本状态，不必每次走查再临时注入、也不让正常卡跟着变长',
        detail:
          '起因是走查长文本时要临时注入数据；补成常驻样例后，正常卡与极限卡同时存在，改样式时两种状态可以同屏对照，既不必每次重建数据，也不用担心注入脚本与产品组件互相干扰'
      }
    ]
  }
]
export const BOARD_BUG_CARDS = [
  {
    id: 'card_bug_21',
    seq: 21,
    title: '窗口拉窄后空列收窄就不再自愈',
    kind: 'bug' as const,
    cardType: 'item' as const,
    column: 'clarified' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 2,
    updatedAt: T0 - H * 6,
    comments: [fullReport('redesign/resizable.tsx 的 clampSidebar', T0 - H * 7)],
    owner: BOARD_FRONT,
    creator: BOARD_USER,
    priority: 'P0' as const,
    tags: ['布局', '窗口'],
    description: '窗口拉窄后空列收窄，拉回来不会自愈。',
    enteredColumnAt: NOW - D * 4
  },
  {
    id: 'card_bug_22',
    seq: 22,
    title: '看板草稿卡会串到另一张板上',
    kind: 'bug' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - H * 30,
    updatedAt: T0 - H * 29,
    comments: [shortNote(T0 - H * 31)],
    creator: BOARD_DEVA,
    priority: 'P1' as const,
    tags: ['草稿', '串板'],
    enteredColumnAt: NOW - D * 11
  },
  {
    /* 草稿卡的第二种形态：**拖过列未确认**。两个标记都亮，验卡面同时出现两种角标。 */
    id: 'card_bug_23',
    seq: 23,
    title: '评论提交后计数没有刷新',
    kind: 'bug' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: true,
    dragged: true,
    createdAt: T0 - H * 12,
    updatedAt: T0 - H * 12,
    comments: [],
    creator: BOARD_USER,
    /* 草稿卡：优先级和标签都没有，验草稿态的卡面。 */
    enteredColumnAt: NOW - H * 12
  },
  {
    id: 'card_bug_24',
    seq: 24,
    title: '主目录有未提交文件时，新工作区提示没有说明改动会留在哪',
    kind: 'bug' as const,
    cardType: 'category' as const,
    column: 'planned' as const,
    draft: false,
    dragged: true,
    createdAt: T0 - D * 1,
    updatedAt: T0 - H * 3,
    comments: [],
    owner: BOARD_BACK,
    creator: BOARD_USER,
    priority: 'P2' as const,
    tags: ['工作区'],
    enteredColumnAt: NOW - D * 6
  },
  {
    /* #51 兼容样本：旧数据没有 `cardType`、名下只剩一张已结项子卡。
       主进程按全量卡（含结项 / 回收站）判 `effectiveCardType` → 归类；
       渲染层必须把 listClosed()/listTrash() 并进判定底集才不会把它误画进 clarify 列。 */
    id: 'card_req_legacy_cat',
    seq: 89,
    title: '旧归类：名下只剩已结项子卡',
    kind: 'req' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 20,
    updatedAt: T0 - D * 2,
    comments: [],
    creator: BOARD_USER,
    tags: ['兼容'],
    enteredColumnAt: NOW - D * 20
  },
  {
    /* 归类**一张子卡都没有**的形态（Deva-36 第十四批）：身份由 `cardType` 决定，
       不再由「有没有子卡」派生。这张卡验两件事：
       ① 它出现在左栏归类组；② 它在任何列里都不出现（`column` 是历史残留字段，
       不该把归类带回列）。点进去是空态：「下有 0 张子卡」+ 子卡页签的空态。 */
    id: 'card_req_95',
    seq: 95,
    title: '多端同步：手机与桌面共享同一份看板',
    kind: 'req' as const,
    cardType: 'category' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 9,
    updatedAt: T0 - D * 3,
    comments: [],
    creator: BOARD_USER,
    tags: ['同步'],
    enteredColumnAt: NOW - D * 9
  }
]

/**
 * 子卡（`parentId` 链）。父子关系扁平存在同一个 `cards[]` 里，不嵌套（F2）。
 *
 * **覆盖面**（mock 唯一的价值就是把极端情况摆出来，别等真实内容才发现装不下）：
 * - `card_req_7` 下 5 块：四态各一条 —— 进行中 / 已完成但已搁置 / 未开始 / 不做，
 *   另加一块「七个页签全有内容」的样板卡（验详情页所有页签的版式，`card_req_7_c5`）
 * - `card_req_9` 下 1 块：只有一块，验「1/1 做完」与「可结项」的边界
 * - `card_bug_24` 下 30 块：验「子卡过多，列表自己滚」，不把整列撑爆
 * - 其中一条标题特别长（>40 字），验 160px 最窄列下的截断（B7）
 *
 * `shelvedAt` 非空的那条**故意保留 `state: 'done'`** —— 界面要显示
 * 「已搁置（原：已完成）」，那个「原」是读 `state` 得来的，不是另存快照。
 */
export const BOARD_CHILD_CARDS = [
  /* ── card_req_7 的四块子卡：四态齐全 ── */
  {
    id: 'card_req_7_c1',
    seq: 71,
    title: '把 fork.ts 里 48 条 reason 逐条改成「无法 + 动词」',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 4,
    updatedAt: T0 - H * 3,
    comments: [],
    creator: BOARD_USER,
    priority: 'P0' as const,
    parentId: 'card_req_7',
    childOrder: 1,
    childState: 'doing' as const,
    /* 子卡的详情也要有内容：只在卡面看到一行标题，点进去全是空态的话
       等于没验过子卡的详情页。这四块故意做成四种详实度 ——
       ① 全有（描述 + 决策 + 评论 + 提交）② 只有描述 ③ 全空 ④ 超长描述+超多评论（边界）。 */
    tags: ['文案'],
    /* 功能点（#29）：真值在这个字段，不在描述正文里。原来这里写的是 `- [x] 抄进对照表`
       那种正文清单，已随迁移口径改成字段——描述只留叙述。三条故意做成 todo / done / dropped
       三种状态，让「勾选 / 已删除线 / 不做 + 原因」三种行样式在预览里一次看全。 */
    features: [
      { id: 'fp_mock_c1_1', text: '抄进对照表', status: 'done' },
      { id: 'fp_mock_c1_2', text: '标出 4 条偏离项', status: 'done' },
      { id: 'fp_mock_c1_3', text: '改写，保留 upstream 存量', status: 'todo' },
      { id: 'fp_mock_c1_4', text: '把「存不进去」也纳入判据', status: 'dropped', dropReason: '已由 check-copy-tone 的边界覆盖' }
    ],
    description: [
      '判据 `check-copy-tone.cjs` 现在把 48 条 reason 全过一遍，本轮要改的是其中 4 条。',
      '',
      '改写口径只有一条：**「不了 / 不出来」这类归到「无法 + 动词」**，其余不动。'
    ].join('\n'),
    decisions: [
      decision('dc_c1_1', 0, {
        createdAt: T0 - H * 6,
        conclusion: '「无法 + 动词」按正式度分档，不做一刀切',
        rejected: '全部统一扩写成「无法读取该文件内容」这种长句式',
        reason: '口语化的「不了」一律改；但「读不出来」已在半正式区间，扩写反而啰嗦',
        scope: 'i18n/fork.ts',
        stage: 'semantic'
      }),
      decision('dc_c1_2', 0, {
        createdAt: T0 - H * 2,
        conclusion: '对照表放 design-system.md §五之三 下面',
        reason: '跟着判据走：判据改到哪，对照表就在同一页，不用两处跳',
        scope: 'design-system.md',
        stage: 'detail',
        status: 'proposed'
      })
    ],
    enteredColumnAt: NOW - D * 4
  },
  {
    id: 'card_req_7_c2',
    seq: 72,
    title: 'design-system.md 补「……不了」的禁用条款与可 grep 的判据',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 4,
    updatedAt: T0 - H * 1,
    comments: [],
    creator: BOARD_USER,
    parentId: 'card_req_7',
    childOrder: 2,
    childState: 'done' as const,
    /* 已完成，但父卡退回方案确认时被搁置 —— 状态不覆盖，只加时间戳。 */
    shelvedAt: T0 - H * 1,
    /* ② 只有描述 + 两条功能点、其余全空：验「部分有内容」时页签计数只亮两个的样子。
       两条都 done → 进度 `2/2`，用来验「全做完」的显示。 */
    features: [
      { id: 'fp_mock_c2_1', text: '§五之三 补禁用条款', status: 'done' },
      { id: 'fp_mock_c2_2', text: '附可 grep 的判据', status: 'done' }
    ],
    description: '在 §五之三 下面补一条禁用条款，附上可以 grep 的判据：`/不了|不出来/`。已完成。',
    enteredColumnAt: NOW - D * 3
  },
  {
    id: 'card_req_7_c3',
    seq: 73,
    title: '检查上游是否也有同类句式',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 4,
    updatedAt: T0 - D * 2,
    comments: [],
    creator: BOARD_USER,
    priority: 'P1' as const,
    parentId: 'card_req_7',
    childOrder: 3,
    childState: 'pending' as const,
    /* ③ **全空**：描述、决策、提交、评论一个都没有。
       用途：验详情页四个页签全是空态时，页签栏不显示任何计数、每个页签点进去都有一句
       「还没有 X」。这是最容易做漏的一屏 —— 只测有数据的卡永远发现不了它。 */
    enteredColumnAt: NOW - D * 2
  },
  {
    id: 'card_req_7_c4',
    /* **长**：这条标题故意超过 40 字，验最窄列（160px）下的单行截断。 */
    seq: 74,
    title:
      '把「解析不了 / 存不进去 / 读不出来」这一类口语化表达整体替换成「无法 + 动词」并补一份对照表',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 3,
    updatedAt: T0 - D * 3,
    creator: BOARD_USER,
    parentId: 'card_req_7',
    childOrder: 4,
    childState: 'dropped' as const,
    /* ④ **边界**：超长描述（含代码块、表格、很长的不换行串）+ 12 条评论。
       用途：验长正文的滚动、窄窗口下代码块横向滚动、评论分页/滚动的表现。
       不换行串专门探「会不会把 900px 正文列撑破」。 */
    description: [
      '## 背景',
      '',
      '这一类口语化表达在二开里出现过 4 次，改一次漏一次，因为判据只查「不了的」三个字，',
      '漏掉了「存不进去」「读不出来」这类变体。这次要一次性收口。',
      '',
      '## 对照表',
      '',
      '| 原写法 | 改成 | 为什么 |',
      '| --- | --- | --- |',
      '| 解析不了 | 无法解析 | 「不了」是口语，正式度不够 |',
      '| 存不进去 | 无法保存 | 同上，且「进去」带方向，界面不需要 |',
      '| 读不出来 | 无法读取 | 已在半正式区间，不扩写 |',
      '',
      '## 判据',
      '',
      '```bash',
      'npm run test:copy',
      '# 期望：无「…不了 / 不出来」  PASS',
      '```',
      '',
      '## 一条故意很长的行（验横向滚动，不换行）',
      '',
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_abcdefghijklmnopqrstuvwxyz_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_abcdefghijklmnopqrstuvwxyz',
      '',
      '## 任务',
      '',
      '- [x] 抄表',
      '- [x] 跑判据',
      '- [x] 改写',
      '- [ ] 复查',
      '- [ ] 合并'
    ].join('\n'),
    comments: Array.from({ length: 12 }, (_, i) =>
      i % 3 === 0
        ? fullReport('i18n/fork.ts', T0 - H * (i + 2))
        : shortNote(T0 - H * (i + 12))
    ),
    enteredColumnAt: NOW - D * 3
  },
  /* ── card_req_7 的第五块：**七个页签全有内容**的样板卡 ──
     为什么单独造一张：用户想验「所有页签的样式」时找不到载体 —— `features` 只有 c1/c2 有，
     `commits` / `verifications` / `milestones` 只有 96/97/98 有，而那三张没有 `features`。
     这一张把七类留痕一次填满：描述 / 功能点 / 决策 / 提交 / 验收 / 动态 / 评论，
     打开详情每个页签的计数徽标都非零。
     时间**一律从 `NOW` 倒推**（`T0` 是固定的 2026-11 某日，拿它倒推「几天前」其实已四十多天前）。
     `decision()` 的第二个参数是「多少小时前」，要绝对时刻只能走 `createdAt` 字段。 */
  {
    id: 'card_req_7_c5',
    seq: 76,
    title: '七个页签全有内容的样板卡（验页签样式用）',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: NOW - D * 6,
    updatedAt: NOW - H * 2,
    parentId: 'card_req_7',
    childOrder: 5,
    childState: 'doing' as const,
    creator: BOARD_USER,
    priority: 'P1' as const,
    tags: ['样板', '页签'],
    enteredColumnAt: NOW - D * 6,
    /* 描述：两段 + 一处加粗 + 一处行内 code（验 Markdown 渲染）。 */
    description: [
      '这张卡不描述任何功能，它的用途是**把一个详情页的七个页签同时填满**，好让人一次看完所有页签的版式。',
      '',
      '以前想在预览里验页签样式，只能翻到 `card_req_7_c1`（有功能点没提交）或 `card_req_96`（有提交没功能点），',
      '两边来回切，永远凑不齐一屏。现在打开这一张就够了：`features` / `decisions` / `commits` /',
      '`verifications` / `milestones` / `comments` 六类留痕全有，加上描述一共七个页签。',
      '',
      '时间取的都是最近几天，所以「最近活动」读起来是新鲜的，不会出现「40 天前」那种假数据。'
    ].join('\n'),
    features: [
      { id: 'fp_mock_c5_1', text: '把七类留痕的字段形状对齐协议', status: 'done' },
      { id: 'fp_mock_c5_2', text: '描述区验加粗与行内 code 的渲染', status: 'done' },
      { id: 'fp_mock_c5_3', text: '验收页签补齐正例 / 反例 / 回归三组', status: 'todo' },
      {
        id: 'fp_mock_c5_4',
        text: '动态页签按阶段再分一次组',
        status: 'dropped',
        dropReason: '协议里 stage 只有六档，时间线按时间排已经能读，再分组是重复信息'
      }
    ],
    decisions: [
      /* confirmed（带被否掉的替代方案） */
      decision('dc_c5_1', 0, {
        createdAt: NOW - D * 5,
        conclusion: '样板卡挂在 #7 归类下，用子卡而不是独立卡',
        rejected: '造一张独立的顶层卡，标题写「页签样板」',
        reason: '用户当前就在看 #7 这个归类，挂上去一进左栏就能找到；独立卡会混进正常列，还要额外解释',
        scope: 'src/board/board-data.ts',
        stage: 'scope',
        decidedAt: NOW - D * 4
      }),
      /* proposed：还没裁决，界面要能一眼区分并点确认 */
      decision('dc_c5_2', 40, {
        conclusion: '「动态」页签默认只展开最近三条，其余折叠',
        reason: '里程碑一多时间线会把页签撑得很长，默认展开三条能让「最近发生了什么」先被读到',
        scope: 'redesign/BoardCardDetail.tsx',
        stage: 'detail',
        status: 'proposed'
      }),
      /* superseded：曾被 dc_c5_1 取代（`supersedes` 指向取代它的那条） */
      decision('dc_c5_3', 0, {
        createdAt: NOW - D * 8,
        conclusion: '样板卡做成独立的顶层卡，不挂任何归类',
        reason: '当时想让样板卡与业务卡彻底分开，避免污染归类计数',
        scope: 'src/board/board-data.ts',
        stage: 'semantic',
        status: 'superseded',
        supersedes: 'dc_c5_1',
        decidedAt: NOW - D * 4
      })
    ],
    /* 提交：两条，`seedCommit()` 造（只填界面会读的四个字段）。 */
    commits: [
      seedCommit('c5a1b2c3d4e5f60718293a4b5c6d7e8f90123456', 'mock: 补七个页签全有的样板卡', NOW - D * 2),
      seedCommit('c5b2c3d4e5f60718293a4b5c6d7e8f901234567', 'mock: 样板卡的验收补 fail 一档', NOW - H * 20)
    ],
    /* 验收：三条，覆盖 pass / fail，category 三组各来一种。 */
    verifications: [
      {
        id: 'vf_c5_1',
        title: '七个页签的计数徽标都非零',
        category: 'positive' as const,
        command: 'npm run test:board-tabs',
        result: 'pass' as const,
        evidence: 'E1 · 描述/功能点/决策/提交/验收/动态/评论 = 7/7 页签有计数',
        createdAt: NOW - H * 30
      },
      {
        id: 'vf_c5_2',
        title: '描述区把 `**加粗**` 渲染成粗体而不是字面星号',
        category: 'negative' as const,
        command: 'npm run test:markdown',
        result: 'fail' as const,
        evidence: 'E2 · 第二段行尾的 `**` 被原样显示，怀疑嵌套在代码块后没闭合',
        createdAt: NOW - H * 14
      },
      {
        id: 'vf_c5_3',
        title: '改动只碰样板卡，96/97/98 三张对照组不受影响',
        category: 'regression' as const,
        command: 'npm run test:board-ui',
        result: 'pass' as const,
        evidence: 'E3 · 三张卡的四组留痕时间戳与颜色判定全部沿用旧值',
        createdAt: NOW - H * 8
      }
    ],
    /* 动态：三条不同阶段，时间线能看出「澄清 → 实现 → 验收」的推进。 */
    milestones: [
      { id: 'ms_c5_1', at: NOW - D * 6, stage: 'clarify' as const, title: '需求提出：要一张七个页签全有内容的样板卡' },
      { id: 'ms_c5_2', at: NOW - D * 4, stage: 'build' as const, title: '实现：补 features / commits / verifications / milestones' },
      { id: 'ms_c5_3', at: NOW - H * 26, stage: 'verify' as const, title: '验收：七页签计数非零、96/97/98 不受影响' }
    ],
    /* 评论：一条长报告（已解决）、一条补充说明（未解决）、一条带风险的报告（未解决）。 */
    comments: [
      fullReport('board-data.ts 的三段样板卡与 96/97/98 的对照用途', NOW - D * 3),
      shortNote(NOW - H * 30),
      fullReport('redesign/BoardCardDetail.tsx 的页签计数口径', NOW - H * 10, {
        risk: '计数口径若改成「有内容才算」，`verifications` 里 `pending` 状态的用例会被漏算，需要与后端确认。'
      })
    ]
  },
  /* ── card_req_9 一块：验「1/1 做完，可结项」 ── */
  {
    id: 'card_req_9_c1',
    seq: 91,
    title: '把四列列名从代码里取，不在界面重抄一遍',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 2,
    updatedAt: T0 - H * 6,
    comments: [],
    creator: BOARD_USER,
    parentId: 'card_req_9',
    childOrder: 1,
    childState: 'done' as const,
    description: [
      '四列的列名原来在 `BoardPane` 里手抄了一份，`fork.ts` 改了一处这里没跟上，',
      '界面出现过一次「实现中 / 实现」两种叫法。改成从 `COLUMN_LABEL_KEY` 取。'
    ].join('\n'),
    decisions: [
      decision('dc_9c1_1', 0, {
        createdAt: T0 - H * 8,
        conclusion: '列名只认 i18n 一处，代码里不许再出现字面量',
        rejected: '在 BoardPane 里手抄一份，改的时候两处一起改',
        reason: '已经漏过一次：fork.ts 改了，BoardPane 没跟，界面出现「实现中 / 实现」两种叫法',
        scope: 'redesign/BoardPane.tsx',
        stage: 'scope'
      })
    ],
    enteredColumnAt: NOW - D * 2
  },
  /* ── card_bug_24 的两块子卡 ──
     原来批量造了 30 块（验「列表自己滚」），属测试数据已清理，只留前 2 块当真实子卡样例。
     第 2 块保留搁置标记（done + shelvedAt），折叠条上仍能看到「2/2 做完 · 1 已搁置」。 */
  ...Array.from({ length: 2 }, (_, i) => ({
    id: `card_bug_24_c${i + 1}`,
    seq: 2400 + i,
    title: `第 ${i + 1} 块：工作区目录里的某个边界情况要单独写一条提示`,
    kind: 'bug' as const,
    cardType: 'item' as const,
    column: 'planned' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 1,
    updatedAt: T0 - H * (i + 1),
    comments: [],
    creator: BOARD_USER,
    parentId: 'card_bug_24',
    childOrder: i + 1,
    childState: 'done' as const,
    ...(i === 1 ? { shelvedAt: T0 - H * 2 } : {}),
    enteredColumnAt: NOW - D * 1
  }))
]

/** 两张板的全部卡（mock 的「数据库」）。 */
export const BOARD_CARDS = [...BOARD_REQ_CARDS, ...BOARD_BUG_CARDS, ...BOARD_CHILD_CARDS]

/**
 * 预览态「已取消 / 回收站 / 已结项」的演示卡（本次新增三块功能的可视样本）。
 *
 * 为什么不并进 `BOARD_REQ_CARDS`：那三张卡不参与正常看板列渲染——
 *  - `card_req_cancelled` 落在渲染层本地列 `cancel`（已取消），给「重新打开」按钮做样板；
 *  - `card_req_trashed` 带 `discardedAt`（软删），只在「回收站」tab 出现；
 *  - `card_req_closed` 带 `closedAt`（结项），只在「已结项」tab 出现。
 * 单独一段便于一眼看清「这三张是给新功能看的」，也避免污染原列数据。
 * 字段形状照 `BoardCard`：时间用相对 `T0` 的常量，和上面几张卡同一套（见文件顶部的 D/H/T0）。
 */
export const BOARD_ARCHIVE_DEMO_CARDS = [
  {
    /* #51 兼容样本的已结项子卡：只在 listClosed() 里，不在 list()。 */
    id: 'card_req_legacy_cat_c1',
    seq: 8901,
    title: '旧归类名下已结项的子卡',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    parentId: 'card_req_legacy_cat',
    childState: 'done' as const,
    createdAt: T0 - D * 19,
    updatedAt: T0 - D * 2,
    enteredColumnAt: T0 - D * 5,
    comments: [],
    creator: BOARD_USER,
    closedAt: T0 - D * 2,
    closeout: {
      stable1: '旧归类下最后一张子卡已结项',
      stable2: '归类身份不靠活子卡数推导',
      improve1: '判定底集要含已结项子卡',
      improve2: '别只数 list()',
      closedAt: T0 - D * 2
    }
  },
  {
    id: 'card_req_cancelled',
    seq: 60,
    title: '旧版导出 PDF 的功能（决定不做）',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'cancel' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 30,
    updatedAt: T0 - D * 9,
    enteredColumnAt: T0 - D * 9,
    comments: [],
    creator: BOARD_USER
  },
  {
    id: 'card_req_trashed',
    seq: 61,
    title: '重复的需求：和 #7 是同一件事（已丢弃）',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'clarify' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 12,
    updatedAt: T0 - D * 3,
    enteredColumnAt: T0 - D * 12,
    comments: [],
    creator: BOARD_USER,
    /* 软删标记：30 天到期清除（剩余天数由界面按 30 天窗口算）。 */
    discardedAt: T0 - D * 3
  },
  {
    id: 'card_req_closed',
    seq: 62,
    title: '会话列表按需加载（已结项）',
    kind: 'req' as const,
    cardType: 'item' as const,
    column: 'building' as const,
    draft: false,
    dragged: false,
    createdAt: T0 - D * 40,
    updatedAt: T0 - D * 2,
    enteredColumnAt: T0 - D * 20,
    /* 一条评论：**归档只读态要有评论可看**才有验的意义——只读时评论照常显示，
       但整块没有回复框、操作行只剩时间（不给标解决/回复/删除）。 */
    comments: [
      {
        id: 'cm_62_1',
        authorId: 'user',
        authorName: '本机用户',
        createdAt: T0 - D * 3,
        body: '按要求加载只做首屏，滚动补；列表滚到底还会卡一下，但已经不是一次拉几千张的问题了。',
        resolved: true
      },
      {
        id: 'cm_62_reply_1',
        authorId: 'deva',
        authorName: 'Deva',
        createdAt: T0 - D * 2,
        body: '收到，滚到底那一下是渲染批次太大，下轮把每帧的条数压一压。',
        parentId: 'cm_62_1',
        resolved: false
      }
    ],
    creator: BOARD_USER,
    /* 结项标记：从看板移出，只出现在「已结项」tab。 */
    closedAt: T0 - D * 2,
    closeout: {
      stable1: '几千张卡一次拉完会卡顿',
      stable2: '只拉首屏，滚动再补',
      improve1: '列表滚动更顺',
      improve2: '补个加载态',
      closedAt: T0 - D * 2
    }
  }
]

/** 看板「数据库」全集：正常卡 + 三张归档类演示卡（含已取消 / 回收站 / 已结项）。 */
export const BOARD_ALL_CARDS = [
  ...BOARD_CARDS,
  ...BOARD_ARCHIVE_DEMO_CARDS,
  /* 关联需求弹层的分组演示数据（10 个归类 + 59 张工作项 + 1 张无归类），见 `board-groups.ts`。 */
  ...BOARD_GROUP_CARDS
]

/**
 * 看板设置（结项等）——预览态先给形状，界面上对应的入口本期不做全。
 * 不编造协议里没有的字段：只保留 `BoardFile` 里真实存在的 `lastSeq`。
 */
export const BOARD_META = {
  lastSeq: 99 /* 演示草稿卡 card_req_26 手动给 seq 26，不占自增号；card_req_95 是空归类样板；card_req_longtext（#142）占 99 */
}