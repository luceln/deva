/**
 * mock：关联提交的演示数据与解析。
 *
 * ## 为什么单独一个文件
 *
 * `dev-mock/bridge.ts` 已经很长（同类逻辑混在里面找不着）。提交这块的数据量又不小：
 * 要覆盖三种 `source`、要覆盖「有 package / 无 package」、还要给提交详情页造 diff 与评论。
 *
 * ## 造数据的原则（与 `board-data.ts` 一致）
 *
 * **每一条都对应一个界面状态**，不留纯装饰字段：
 * - `source`：`agent`（有增删行数）、`gitlog`（无增删行数）、`manual`（作者名长）各一条
 * - `package`：`renderer` / `main` 两包分组 + 一条**无 package**（验平铺）
 * - diff：**四条提交各有一份**，合计覆盖 add / del / ctx / 多 hunk 与「纯删除的文件」。
 *   不能只给其中一条：详情页每个可点进去的提交都必须有内容，否则会出现「文件 (0)」空壳
 * - 统计自洽：提交自带 `additions`/`deletions` 时，必须等于 `COMMIT_FILES` 的求和
 *   （真实 git 的 numstat 之和就是这样）。`gitlog` 那条**故意不给**，验的就是「缺统计时从文件明细求和」
 * - 同一个文件有多个 hunk 时**必须合成一个文件项**：详情页靠 `path` 判选中，两个同 path 会同时高亮
 * - 评论：一条有的 + 一条空的（两个提交各一种）
 *
 * ## 真实实现要换掉什么
 *
 * 这里的 `COMMIT_DEMO` 是手写常量。真实实现由主进程从 `git log` / `git show` 读，
 * 界面侧只用 `BoardCommitRef` / `BoardCommitFile` 这两个类型，换数据源不用改界面。
 */
import type { BoardCommitRef, BoardCommitFile } from '../redesign/board-api'

const H = 3600_000
const D = 24 * H
/** 固定一个「现在」：每次刷新相对时间都在变，用固定基准让截图可对比。 */
const NOW = Date.now()

/** 演示用的提交。sha 用可读的假值，看起来像真的、又不会与真仓库冲突。 */
export const COMMIT_DEMO: BoardCommitRef[] = [
  {
    sha: '515b845d2f1a7c3e9b4d6a8f0c2e5b7d9a1f3c5e',
    message: '修复详情页标题层级与左侧对齐',
    author: 'Deva',
    at: NOW - D * 3,
    package: 'renderer',
    source: 'agent',
    /* 与 `COMMIT_FILES` 求和一致（120+34+8 = 162 增，3+1+0 = 4 删）。
       真实 git 的 numstat 之和必然等于提交统计；两套数字不一致时，
       详情页顶部（取提交自带值）与左侧文件列表会显示两套加减数。 */
    additions: 162,
    deletions: 4
  },
  {
    sha: '9f2c1a03b8e4d6f2a0c8e6b4d2f0a8c6e4b2d0f8',
    message: '补 RichText 工具栏的任务列表按钮',
    author: 'Deva',
    at: NOW - D * 2,
    package: 'renderer',
    source: 'gitlog',
    /* **提交评论的两级结构 demo**（首条提交，点进提交就能看到）：
       - 一级两条：人写的（`authorId: 'user'`）+ AI 写的（`authorId: 'deva'`，验 AI 徽标与绿头像）；
       - 二级两条挂第一条下：**两条才触发 `@一级作者`**（单条时界面故意不加 @）；
         第二条再验「回复二级会被挂回一级父」——真写一条 parentId 指向二级的记录，
         `threadsOf` 会把它当孤儿一级显示，这里不造这种数据，只造规范形态；
       - 一级之间才有贯穿分割线（`.bd__thread + .bd__thread`），二级之间没有任何线。 */
    comments: [
      {
        id: 'cc_1',
        authorId: 'user',
        author: '本机用户',
        body: '任务列表的勾选框比文字高了 1px，`Ctrl+Shift+9` 那条提示也写在了 title 里，够用。',
        createdAt: NOW - D * 2 + H * 4
      },
      {
        id: 'cc_2',
        authorId: 'deva',
        author: 'Deva',
        body: '收到，勾选框的基线按 `line-height: 1` 单独校了一次；快捷键那条保留在 title，不给它单开一行说明。',
        createdAt: NOW - D * 2 + H * 6,
        resolved: true
      },
      /* 二级回复：挂在一级 `cc_1` 下。`authorId` 与卡评论同口径（`'user'` = 本人）。 */
      {
        id: 'cc_1_r1',
        authorId: 'deva',
        author: 'Deva',
        body: '顺便把 `- [ ]` 与 `- [x]` 两种勾选态的基线都量了一遍，两者一致，不用分开处理。',
        createdAt: NOW - D * 2 + H * 5,
        parentId: 'cc_1'
      },
      {
        id: 'cc_1_r2',
        authorId: 'user',
        author: '本机用户',
        body: '那就这样。另外工具栏文字按钮在窄窗会挤到第二行，下一版把图标模式打开。',
        createdAt: NOW - D * 2 + H * 7,
        parentId: 'cc_1'
      }
    ]
  },
  {
    sha: '33733098c5a7e9b1d3f5a7c9e1b3d5f7a9c1e3b5',
    message: 'board 补 commits 字段与幂等写入',
    author: 'Deva',
    at: NOW - D * 1,
    package: 'main',
    source: 'agent',
    additions: 89,
    deletions: 0
  },
  {
    /* 无 package：验平铺（不造空组名）。作者名长一些，验不挤掉别的列。 */
    sha: 'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d',
    message: '统一失败文案的谓语用词',
    author: 'lucel',
    at: NOW - H * 5,
    source: 'manual',
    /* 与 `COMMIT_FILES` 求和一致（6 增 / 76 删：fork.ts 6/12 + 删掉的 BoardSteps.tsx 0/64）。
       提交自带的统计优先于文件明细，两者对不上时详情页顶部与文件列表会显示两套数字。 */
    additions: 6,
    deletions: 76
  }
]

/** 演示用的文件改动。只给 `9f2c1a03…` 这条，用来验提交详情页。 */
export const COMMIT_FILES: Record<string, BoardCommitFile[]> = {
  '9f2c1a03b8e4d6f2a0c8e6b4d2f0a8c6e4b2d0f8': [
    {
      path: 'apps/desktop/src/renderer/src/redesign/RichText.tsx',
      additions: 46,
      deletions: 2,
      lines: [
        { type: 'hunk', text: '@@ -88,7 +88,9 @@' },
        { type: 'ctx', text: 'export const RICH_NODES = [', oldNo: 88, newNo: 88 },
        { type: 'ctx', text: '  HeadingNode,', oldNo: 89, newNo: 89 },
        { type: 'del', text: '  ListItemNode,', oldNo: 90 },
        { type: 'add', text: '  ListItemNode,', newNo: 90 },
        { type: 'add', text: '  LinkNode', newNo: 91 },
        { type: 'ctx', text: ']', oldNo: 91, newNo: 92 },
        { type: 'hunk', text: '@@ -196,6 +198,10 @@' },
        { type: 'ctx', text: '      // 有序列表按钮', oldNo: 196, newNo: 198 },
        { type: 'add', text: '      // 任务列表按钮（- [ ]）', newNo: 199 },
        { type: 'add', text: "      onBlock('check')", newNo: 200 },
        { type: 'ctx', text: '      // 贴图按钮', oldNo: 197, newNo: 201 }
      ]
    },
    {
      path: 'apps/desktop/src/renderer/src/redesign/board.css',
      additions: 34,
      deletions: 0,
      lines: [
        { type: 'hunk', text: '@@ -1150,3 +1150,37 @@' },
        { type: 'ctx', text: '/* 空态里的两个按钮并排 */', oldNo: 1150, newNo: 1150 },
        { type: 'add', text: '/* 富文本里的任务列表：勾选框与文字对齐 */', newNo: 1151 },
        { type: 'add', text: '.cf-rich__li {', newNo: 1152 },
        { type: 'add', text: '  display: flex;', newNo: 1153 },
        { type: 'add', text: '  align-items: flex-start;', newNo: 1154 },
        { type: 'add', text: '}', newNo: 1155 }
      ]
    },
    {
      path: 'apps/desktop/src/renderer/src/i18n/fork.ts',
      additions: 2,
      deletions: 2,
      lines: [
        { type: 'hunk', text: '@@ -520,4 +520,4 @@' },
        { type: 'ctx', text: '      fieldDescription: \'描述\',', oldNo: 520, newNo: 520 },
        { type: 'del', text: "      fieldSteps: '步骤',", oldNo: 521 },
        { type: 'add', text: "      fieldStepsRemoved: '',", newNo: 521 },
        { type: 'ctx', text: '      noComments: \'还没有评论\',', oldNo: 522, newNo: 522 }
      ]
    }
  ],
  '515b845d2f1a7c3e9b4d6a8f0c2e5b7d9a1f3c5e': [
    {
      path: 'apps/desktop/src/renderer/src/redesign/BoardCardDetail.tsx',
      additions: 120,
      deletions: 3,
      lines: [
        { type: 'hunk', text: '@@ -270,6 +270,9 @@ export function BoardCardDetail(' },
        { type: 'ctx', text: '  return (', oldNo: 270, newNo: 270 },
        { type: 'ctx', text: '    <>', oldNo: 271, newNo: 271 },
        { type: 'add', text: '      {/* 顶栏只放返回与动作按钮；标题搬到滚动区第一行 */}', newNo: 272 },
        { type: 'del', text: '      <div className="bd__detailtitle">{card.title}</div>', oldNo: 272 },
        { type: 'add', text: '      <div className="bd__detailtop">', newNo: 273 },
        { type: 'add', text: '        <button className="btn btn--sm btn--ghost">…</button>', newNo: 274 },
        { type: 'ctx', text: '      </div>', oldNo: 273, newNo: 275 },
        { type: 'hunk', text: '@@ -312,4 +315,7 @@' },
        { type: 'ctx', text: '      <div className="bd__detailwrap">', oldNo: 312, newNo: 315 },
        { type: 'del', text: '        <div className="bd__dcol">', oldNo: 313 },
        { type: 'add', text: '        <div className="bd__dcol bd__dcol--narrow">', newNo: 316 },
        { type: 'ctx', text: '        </div>', oldNo: 314, newNo: 317 }
      ]
    },
    {
      path: 'apps/desktop/src/renderer/src/redesign/board.css',
      additions: 34,
      deletions: 1,
      lines: [
        { type: 'hunk', text: '@@ -592,4 +592,8 @@' },
        { type: 'ctx', text: '/* 内容列：宽度封顶 900px 居中 */', oldNo: 592, newNo: 592 },
        { type: 'del', text: '.bd__dcol { max-width: 820px; }', oldNo: 593 },
        { type: 'add', text: '.bd__dcol {', newNo: 593 },
        { type: 'add', text: '  max-width: 900px;', newNo: 594 },
        { type: 'add', text: '  margin: 0 auto;', newNo: 595 },
        { type: 'add', text: '}', newNo: 596 }
      ]
    },
    {
      path: 'apps/desktop/src/renderer/src/i18n/fork.ts',
      additions: 8,
      deletions: 0,
      lines: [
        { type: 'hunk', text: '@@ -600,3 +600,11 @@' },
        { type: 'ctx', text: "      commentPlaceholder: '写下你的评论…',", oldNo: 600, newNo: 600 },
        /* 这段 diff 讲的是「补评论输入框提示」那个改动。产物删掉后不能还留着加
           `artifactExpand` / `artifactAdd` 的词条——那些键在仓库里已不存在，点进提交会自相矛盾。
           2026-12-08 起三段校验整段删了，`commentMissingSection` 也不再存在，这里换成现存的那个键，
           免得 diff 里出现一个当前源码里查不到的键。 */
        { type: 'add', text: "      commentEvidenceHint: '没带提交 sha 或验证结果；如果这条只是补充说明，可以直接发。',", newNo: 601 },
        { type: 'add', text: "      commentSubmit: '提交评论',", newNo: 602 },
        { type: 'add', text: "      commentEmpty: '先写点内容再提交',", newNo: 603 }
      ]
    }
  ],
  '33733098c5a7e9b1d3f5a7c9e1b3d5f7a9c1e3b5': [
    {
      path: 'apps/desktop/src/renderer/src/redesign/board-api.ts',
      additions: 64,
      deletions: 0,
      lines: [
        { type: 'hunk', text: '@@ -100,6 +100,18 @@' },
        { type: 'ctx', text: '  /** 关联的提交。只读展示 + 手动补入口。 */', oldNo: 100, newNo: 100 },
        { type: 'add', text: '  commits?: BoardCommitRef[]', newNo: 101 },
        { type: 'ctx', text: '  sessionId?: string', oldNo: 101, newNo: 102 },
        { type: 'hunk', text: '@@ -185,6 +197,24 @@ export interface BoardPendingApi' },
        { type: 'ctx', text: '  saveDetail: (cardId, patch) => Promise<BoardPendingWriteResult>', oldNo: 185, newNo: 197 },
        { type: 'add', text: '  /** 同一 sha 幂等（两条机制会各报一次）。 */', newNo: 198 },
        { type: 'add', text: '  addCommit: (cardId: string, commit: BoardCommitRef) => Promise<…>', newNo: 199 },
        { type: 'add', text: '  removeCommit: (cardId: string, sha: string) => Promise<…>', newNo: 200 },
        { type: 'add', text: '  resolveCommit: (shaPrefix: string) => Promise<BoardCommitRef | null>', newNo: 201 },
        { type: 'add', text: '  getCommitFiles: (sha: string) => Promise<BoardCommitFile[]>', newNo: 202 }
      ]
    },
    {
      path: 'apps/desktop/src/renderer/src/dev-mock/bridge.ts',
      additions: 25,
      deletions: 0,
      lines: [
        { type: 'hunk', text: '@@ -448,6 +448,31 @@' },
        { type: 'ctx', text: '      saveDetail: (cardId, patch) => { … },', oldNo: 448, newNo: 448 },
        { type: 'add', text: '      addCommit: (cardId, commit) => {', newNo: 449 },
        { type: 'add', text: '        const sha = String(commit?.sha ?? \'\')', newNo: 450 },
        { type: 'add', text: '        // 同一 sha 幂等：先过滤再追加', newNo: 451 },
        { type: 'add', text: '        const list = (cur.commits ?? []).filter((c) => String(c.sha) !== sha)', newNo: 452 },
        { type: 'add', text: '        return okCard({ ...cur, commits: [...list, { ...commit, sha }] })', newNo: 453 },
        { type: 'add', text: '      },', newNo: 454 }
      ]
    }
  ],
  'a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4d': [
    /* 一个文件两个 hunk：`BoardCommitDetail` 靠 `path` 判选中，同一 path 出现两次会两个都高亮，
       所以这条提交的改动**必须合成一个文件项**。 */
    {
      path: 'apps/desktop/src/renderer/src/i18n/fork.ts',
      additions: 6,
      deletions: 12,
      lines: [
        { type: 'hunk', text: '@@ -540,8 +540,2 @@' },
        { type: 'ctx', text: "      commentSubmit: '提交评论',", oldNo: 540, newNo: 540 },
        { type: 'del', text: "      detailSave: '保存',", oldNo: 541 },
        { type: 'del', text: "      detailSaved: '已保存',", oldNo: 542 },
        { type: 'del', text: "      detailSaveFailed: '保存失败',", oldNo: 543 },
        { type: 'del', text: "      stepAdd: '添加一步',", oldNo: 544 },
        { type: 'del', text: "      stepRemove: '删掉这一步',", oldNo: 545 },
        { type: 'del', text: "      stepDone: '已完成',", oldNo: 546 },
        { type: 'hunk', text: '@@ -555,4 +555,4 @@' },
        { type: 'ctx', text: "      commentEmpty: '先写点内容再提交',", oldNo: 555, newNo: 555 },
        { type: 'del', text: "      failedToSave: '保存不起来',", oldNo: 556 },
        { type: 'add', text: "      cannotSave: '无法保存',", newNo: 556 },
        { type: 'ctx', text: "      noComments: '还没有评论',", oldNo: 557, newNo: 557 }
      ]
    },
    /* 纯删除的文件：验「只减不增」时左侧增删数与前缀不打架。 */
    {
      path: 'apps/desktop/src/renderer/src/redesign/BoardSteps.tsx',
      additions: 0,
      deletions: 64,
      lines: [
        { type: 'hunk', text: '@@ -1,8 +0,0 @@' },
        { type: 'del', text: '/** 步骤区块：已并入描述正文的任务列表。 */', oldNo: 1 },
        { type: 'del', text: "import { useI18n } from '../i18n/i18n'", oldNo: 2 },
        { type: 'del', text: '', oldNo: 3 },
        { type: 'del', text: 'export function BoardSteps({ steps }: { steps: string[] }) {', oldNo: 4 },
        { type: 'del', text: '  const { t } = useI18n()', oldNo: 5 },
        { type: 'del', text: '  return <ol className="bd__steps">{steps.map(…)}</ol>', oldNo: 6 },
        { type: 'del', text: '}', oldNo: 7 },
        { type: 'del', text: '', oldNo: 8 }
      ]
    }
  ]
}

/** 按 sha 前缀找一条演示提交（大小写不敏感，前后空白忽略）。 */
export function findDemoCommit(prefix: string): BoardCommitRef | null {
  const q = prefix.trim().toLowerCase()
  if (q.length < 4) return null
  return COMMIT_DEMO.find((c) => c.sha.toLowerCase().startsWith(q)) ?? null
}