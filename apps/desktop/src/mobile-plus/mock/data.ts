import type { BoardCard, BoardComment, BoardDecision, BoardProject } from '../../shared/board-protocol'
import type { RewindFile, TodoState } from '../../shared/chat-protocol'
import type { WebMessage, WebPart, WebPersona, WebPrompt, WebSession } from '../../shared/remote-web'
import type { PlusBoardData, PlusChatBgTask, PlusMember, PlusRequest, PlusRuntime } from '../plus-types'
import { isEn, t } from '../strings'
import { criterionTextHash } from '../../shared/board-gates'

/**
 * mock 演示数据（只在 `?mock=1` 的开发预览里用）。
 *
 * 覆盖看板首页需要的全部形态：普通卡 / 草稿卡 / 归类 + 工作项 / 已结项 / 回收站 / 已取消，
 * 以及停靠区的 B/C/D×2/F/G（两条决策触发批量卡）。数据只读，写操作见 `board-act.ts`。
 */

const NOW = Date.now()
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const ag = (ms: number): number => NOW - ms
const iso = (ms: number): string => new Date(ag(ms)).toISOString()

const me = isEn ? 'You' : '我'
const user = { id: 'user', name: me }
const deva = { id: 'general', name: 'Deva' }

function mkComment(
  id: string,
  author: { id: string; name: string },
  body: string,
  ms: number,
  opts: { resolved?: boolean; blocking?: boolean; parentId?: string } = {}
): BoardComment {
  return {
    id,
    authorId: author.id,
    authorName: author.name,
    createdAt: ag(ms),
    body,
    resolved: opts.resolved ?? false,
    blocking: opts.blocking ?? false,
    ...(opts.parentId ? { parentId: opts.parentId } : {})
  }
}

function decision(
  id: string,
  conclusion: string,
  reason: string,
  scope: string,
  stage: BoardDecision['stage'],
  status: BoardDecision['status'],
  ms: number
): BoardDecision {
  return { id, conclusion, reason, scope, stage, status, decidedBy: status === 'proposed' ? deva.id : user.id, createdAt: ag(ms) }
}

export const PROJECTS: BoardProject[] = [
  { id: 'proj_deva', name: 'Deva', root: '/workspace/deva', createdAt: ag(30 * DAY), updatedAt: ag(HOUR) },
  { id: 'proj_plus', name: 'Deva Plus', root: null, createdAt: ag(90 * DAY), updatedAt: ag(2 * DAY) },
  { id: 'proj_empty', name: isEn ? 'Empty project' : '空项目', root: null, createdAt: ag(5 * DAY), updatedAt: ag(5 * DAY) },
  // #142 超长边界样例：项目名 ≥60 字 + 根目录是无空格长路径（≥40 字符），验证项目选择器 / 项目名在窄屏下的省略与换行。
  {
    id: 'proj_extreme',
    name: isEn
      ? 'Very long project name sample to verify truncation and wrapping of the project picker on narrow screens while exceeding sixty characters'
      : '超长项目名称样例用于验证项目选择器在窄屏下的省略与换行这是刻意写得很长的项目名称确保超过六十字的边界阈值继续延长文字凑够长度',
    root: 'E:/very/long/project/root/path/without/any/spaces/that/exceeds/forty/characters/extreme-project-root',
    createdAt: ag(7 * DAY),
    updatedAt: ag(3 * DAY)
  }
]

/** 建卡时补齐必填字段，免得每张卡都抄一遍。 */
function card(input: Partial<BoardCard> & Pick<BoardCard, 'id' | 'seq' | 'title' | 'column'>): BoardCard {
  return {
    kind: 'req',
    cardType: 'item',
    draft: false,
    dragged: false,
    createdAt: ag(10 * DAY),
    updatedAt: ag(DAY),
    enteredColumnAt: ag(DAY),
    projectId: 'proj_deva',
    creator: deva,
    comments: [],
    decisions: [],
    ...input
  }
}

const CARD_99 = card({
  id: 'card_99',
  seq: 99,
  title: '二开手机端界面全面重做',
  column: 'building',
  sessionId: 'mock-main',
  sessionTitle: isEn ? 'Main chat' : '主对话',
  priority: 'P0',
  tags: ['手机端', '界面'],
  owner: { id: 'm_mobile', name: isEn ? 'Mobile' : '手机端' },
  createdAt: ag(6 * DAY),
  updatedAt: ag(20 * MIN),
  enteredColumnAt: ag(2 * DAY),
  description: '从原版手机端干净起步，二开界面全部落在 plus/ 下；原版文件只做最小挂载点改动，mobile.css 不动。',
  descriptionUpdatedAt: iso(2 * DAY),
  descriptionUpdatedBy: me,
  decisions: [
    decision('d1', '停靠区一期只做点按切换，不做拖拽', '触屏上拖拽与列表滚动冲突，且必须有按钮替代路径', 'plus/features/cards/Dock.tsx', 'scope', 'confirmed', 3 * DAY),
    {
      ...decision('d2', '二开样式全部挂在 .mx 根类下', '原版 mobile.css 不动，避免两边选择器互相污染', 'plus/plus.css', 'detail', 'proposed', HOUR),
      replaces: 'd1'
    },
    decision('d5', '归类详情只保留工作项 / 概览 / 决策 / 动态 / 评论', '电脑端归类详情没有提交与验收页签，手机照抄结构', 'plus/features/board/CardPage.tsx', 'scope', 'proposed', HOUR)
  ],
  commits: [
    {
      sha: 'c423ff7744a697b8e614883741ff79af419438af',
      message: 'fix(mobile): 折叠改 chevron 图标并区分停靠区卡片',
      package: 'mobile',
      additions: 921,
      deletions: 268,
      source: 'agent',
      at: ag(2 * DAY)
    }
  ],
  verifications: [
    { id: 'v1', title: '360 宽下卡头不换行、无横向溢出', category: 'positive', result: 'pass', command: 'npm run typecheck:web', evidence: '量测 headrow 44 / kindrow 24', createdAt: ag(DAY) },
    { id: 'v2', title: '停靠区收起再展开后勾选保留', category: 'regression', result: 'pending', createdAt: ag(3 * HOUR) }
  ],
  milestones: [
    { id: 'ms1', at: ag(4 * DAY), stage: 'clarify', title: '方案获批', detail: '忠实还原原版交互，二开样式独立' },
    { id: 'ms2', at: ag(20 * MIN), stage: 'build', title: '视觉层与真实 App 接入', detail: 'plus/ 视觉层与 mock 后端' }
  ],
  features: [
    { id: 'f1', text: '看板首页：需求 / 归类两视图', status: 'done' },
    { id: 'f2', text: '卡详情六个页签', status: 'todo' },
    { id: 'f3', text: '停靠区两档高度 + 收起保留状态', status: 'todo' }
  ],
  testCommand: 'npm run typecheck:web',
  testCheck: {
    command: 'npm run typecheck:web',
    exitCode: 0,
    ok: true,
    at: ag(30 * MIN),
    durationMs: 12400,
    timeoutMs: 120_000,
    headSha: 'c423ff7744a697b8e614883741ff79af419438af',
    stdoutTail: '> tsc -p tsconfig.web.json --noEmit\n\n(no errors)',
    stderrTail: ''
  },
  claims: [{ sessionId: 'mock-main', name: isEn ? 'Main chat' : '主对话', lastActiveAt: ag(20 * MIN) }],
  comments: [
    mkComment('c1', deva, '真实 App 路径已接好，`?mock=1` 可看。', 5 * HOUR, { blocking: false }),
    mkComment('c1a', user, '先给我看结构，确认了再上视觉。', 4 * HOUR, { parentId: 'c1' }),
    mkComment('c2', user, '卡面还没有功能点进度，补上。', 2 * HOUR, { blocking: true }),
    mkComment('c3', deva, '已补功能点进度，PASS。', 1 * HOUR, { blocking: true, resolved: true }),
    mkComment('c4', user, '补充说明：窄屏不做拖卡。', 30 * MIN, { blocking: false }),
    mkComment('c6', deva, '方案结构已确认，可以按此推进。', 3 * HOUR, { blocking: true, resolved: true }),
    mkComment('c6a', user, '等我看完再定。', 2 * HOUR, { parentId: 'c6' })
  ]
})

const CARD_98 = card({
  id: 'card_98',
  seq: 98,
  title: '停靠区滚动与展开状态重构',
  column: 'building',
  sessionId: 'mock-chat-board',
  sessionTitle: isEn ? 'Board review' : '看板走查',
  priority: 'P0',
  tags: ['手机端', '停靠区'],
  owner: { id: 'm_mobile', name: isEn ? 'Mobile' : '手机端' },
  updatedAt: ag(2 * HOUR),
  enteredColumnAt: ag(9 * DAY),
  description: '头行固定、body 唯一滚动容器、批量条不盖住最后一张卡。',
  acceptance: [
    /* 已复核样例（#235）：`reviewedTextHash` 就是当前文字的哈希 → 不标「待复核」。 */
    {
      id: 'AC-1',
      text: '停靠区两档高度切换后勾选状态保留',
      verify: [{ kind: 'command', command: 'npm run test:mobile -- dock' }],
      reviewedTextHash: criterionTextHash('停靠区两档高度切换后勾选状态保留')
    },
    /* 待复核样例：`reviewedTextHash` 是改文字前那一版的哈希，与当前文字对不上 → 标「待复核」；
       同时带超长无空格 URL，验 390 宽下徽标 + 长串折行不横向溢出。 */
    {
      id: 'AC-2',
      text: '超长验收标准在 390 宽下自动换行、不产生横向滚动：https://example.com/' + 'acceptance-criteria-'.repeat(8),
      verify: [{ kind: 'manual', note: isEn ? 'Open at 390 width and check no horizontal scroll' : '把手机宽调到 390 看一眼没有横向滚动' }],
      reviewedTextHash: criterionTextHash('超长验收标准在 390 宽下自动换行')
    },
    { id: 'AC-3', text: '两档高度切换时勾选数徽标跟着变', retired: true }
  ],
  decisions: [
    decision('d3', 'body 唯一滚动，卡内不再套滚动', '内外两层滚动都写 contain 会让手指落进卡里就再也翻不到下一张', 'plus/plus.css', 'detail', 'confirmed', 2 * DAY),
    decision('d4', '批量条固定在停靠区底部', '滚动到一半也能看到已勾了几张', 'plus/features/cards/Dock.tsx', 'scope', 'rejected', DAY),
    decision('d6', '验收只看自动测试通过', '当时以为自动测试能覆盖交互，不再要求真机走查', 'plus/features/board/CardPage.tsx', 'semantic', 'superseded', 2 * DAY)
  ],
  features: [
    { id: 'f4', text: '单滚动容器', status: 'done' },
    { id: 'f4b', text: '两档高度切换', status: 'todo' },
    { id: 'f4c', text: '批量条不盖住最后一张卡', status: 'dropped', dropReason: '改成底部留白，不做独立批量条' }
  ],
  testCommand: 'npm run build:mobile',
  testCheck: {
    command: 'npm run build:mobile',
    exitCode: 1,
    ok: false,
    at: ag(3 * HOUR),
    durationMs: 28700,
    timeoutMs: 120_000,
    headSha: 'c423ff7744a697b8e614883741ff79af419438af',
    stdoutTail: 'vite v6.0.0 building for production...',
    stderrTail: 'src/plus/features/cards/Dock.tsx(88,5): error TS2322: Type ...'
  },
  claims: [{ sessionId: 'm_backend', name: isEn ? 'Backend' : '后端', lastActiveAt: ag(2 * HOUR) }],
  comments: [mkComment('c5', deva, 'body 已改成唯一滚动容器，PASS。', 6 * HOUR, { blocking: true, resolved: true })]
})

const CARD_100 = card({
  id: 'card_100',
  seq: 100,
  title: '内置反手搓与质量护栏工作流',
  column: 'clarified',
  sessionId: 'mock-main',
  sessionTitle: isEn ? 'Main chat' : '主对话',
  priority: 'P1',
  tags: ['流程'],
  description: '方案审查、验收用例前置与提交门。',
  acceptance: [
    { id: 'AC-1', text: ' 推进前有 confirmed 决策 ' },
    { id: 'AC-2', text: '' },
    { id: 'AC-3', text: '   ' },
    { id: 'AC-4', text: '验收用例前置并写进卡' }
  ],
  testCommand: 'npm run lint',
  features: [{ id: 'f5', text: 'review_loop 独立审查', status: 'todo' }],
  decisions: [decision('d7', '审查结论按轮记在看板卡上', '独立审查每一轮都要留下可追溯的结论', 'plus/features/board/CardDecisions.tsx', 'scope', 'proposed', 2 * HOUR)]
})

const CARD_101 = card({
  id: 'card_101',
  seq: 101,
  title: '调研来源优先级与知识库接入',
  column: 'clarified',
  draft: true,
  priority: 'P2',
  tags: ['调研'],
  description: '可配置来源编排与企业知识库。'
})

const CARD_102 = card({
  id: 'card_102',
  seq: 102,
  title: '成员按角色多实例与任务分流',
  column: 'clarify',
  priority: 'P1',
  tags: ['成员'],
  description: '角色定义与成员实例拆开，默认并发 2–3。',
  acceptance: [
    { id: 'AC-1', text: '' },
    { id: 'AC-2', text: '   ' }
  ],
  testCommand: 'npm run test:mobile',
  testCheck: {
    command: 'npm run test:mobile:old',
    exitCode: 0,
    ok: true,
    at: ag(6 * HOUR),
    durationMs: 4100,
    timeoutMs: 120_000,
    headSha: 'c423ff7744a697b8e614883741ff79af419438af',
    stdoutTail: '',
    stderrTail: ''
  }
})

const CARD_103 = card({
  id: 'card_103',
  seq: 103,
  title: '交付卡重复路径导致反复重试',
  kind: 'bug',
  column: 'clarify',
  priority: 'P0',
  tags: ['交付'],
  comments: [mkComment('c3', user, '同一个路径连发两次，模型会一直重试。', 6 * HOUR)],
  testCommand: 'npm run test:mobile',
  testCheck: {
    command: 'npm run test:mobile',
    exitCode: null,
    ok: false,
    at: ag(7 * HOUR),
    durationMs: 120_000,
    timeoutMs: 120_000,
    headSha: 'c423ff7744a697b8e614883741ff79af419438af',
    timedOut: true,
    stdoutTail: '> vitest run …',
    stderrTail: ''
  }
})

const CARD_104 = card({
  id: 'card_104',
  seq: 104,
  title: '长表格内部滚动与滚到底追加',
  kind: 'bug',
  column: 'building',
  priority: 'P2',
  enteredColumnAt: ag(15 * DAY),
  updatedAt: ag(15 * DAY),
  description: '判据是页面总高不变。',
  // 动态分页用：55 条里程碑，超过 TIMELINE_PAGE（50）才出「展开其余 N 条」
  milestones: Array.from({ length: 55 }, (_, i) => ({
    id: `ms_p${i}`,
    at: ag((60 - i) * HOUR),
    stage: 'build' as const,
    title: `实现推进第 ${i + 1} 轮`,
    detail: ''
  })),
  testCommand: 'npm run test:mobile',
  testCheck: {
    command: 'npm run test:mobile',
    exitCode: null,
    ok: false,
    at: ag(8 * HOUR),
    durationMs: 120,
    timeoutMs: 120_000,
    headSha: 'c423ff7744a697b8e614883741ff79af419438af',
    error: 'spawn ENOENT',
    stdoutTail: '',
    stderrTail: ''
  }
})

/**
 * 方案确认（planned）列的卡：验证「方案确认组可见 / 详情显示方案确认 / planned→building 按 building 门判定」。
 * 只挂一条 proposed 决策——building 门要 confirmed，所以一开始推进会被拦下给缺口；把它确认后即可进「实现中」。
 */
const CARD_105 = card({
  id: 'card_105',
  seq: 105,
  title: '看板卡内联筛选与排序',
  column: 'planned',
  sessionId: 'mock-main',
  sessionTitle: isEn ? 'Main chat' : '主对话',
  priority: 'P1',
  tags: ['看板'],
  description: '方案待确认，确认后进入实现：卡内联筛选与排序。',
  acceptance: [
    { id: 'AC-1', text: '筛选只保留标签与负责人' },
    {
      id: 'AC-2',
      text: '窄屏下筛选行可横向滚动不溢出',
      verify: [{ kind: 'command', command: 'npm run test:mobile -- board-filter' }]
    }
  ],
  decisions: [
    decision('d105', '卡内联筛选只保留标签与负责人两个维度', '手机窄屏空间有限，只留最有用的两类，其余靠搜索', 'plus/features/board/BoardPage.tsx', 'scope', 'proposed', 3 * HOUR)
  ],
  features: [
    { id: 'f105a', text: '标签筛选', status: 'todo' },
    { id: 'f105b', text: '负责人排序', status: 'todo' }
  ]
})

/**
 * 门控档位样例（#165 尾巴）：方案已确认、**没写验收标准**的老卡。
 * 电脑端 `antiHandroll.level=off`（缺省档）时 building 门不要求 `acceptance`，点「推进到实现中」直接过；
 * `standard` / `strict` 档会被「验收标准为空」拦下并给缺口框。用来验手机端的推进门判定跟着电脑端档位走
 * （不是手机端自己按「缺省 true」拦）。推进后 mock 里它会挪进「实现中」，刷新即回到方案确认。
 */
const CARD_107 = card({
  id: 'card_107',
  seq: 107,
  title: '老卡：方案已确认但没写验收标准',
  column: 'planned',
  sessionId: 'mock-main',
  sessionTitle: isEn ? 'Main chat' : '主对话',
  priority: 'P2',
  tags: ['门控'],
  description: '护栏档位样例：关闭档能直接进「实现中」，标准 / 严格档会被验收标准缺口拦下。',
  decisions: [
    decision('d107', '推进门按电脑端下发的档位判', '手机端和电脑端读同一份档位，不各判一套', 'plus/features/board/BoardPage.tsx', 'scope', 'confirmed', 5 * HOUR)
  ],
  features: [{ id: 'f107', text: '推进门跟着档位走', status: 'todo' }]
})

/**
 * #142 超长边界样例卡：把一个卡面上各文本域的超长样例集中在一张卡上，`?mock=1` 直接就能看到长文本排版。
 * - 中文域（标题 / 描述 / 验收 / 决策结论与理由 / 里程碑标题与详情 / 功能点 / 提交信息 / 评论 / 负责人）均 ≥60 字；
 * - 无空格长串单独成条：`tags` 里一条长标签、`acceptance` 一条纯 URL、`comments` 一条纯 URL、`decisions.scope` 一条长路径、`commits.sha` 40 位。
 * 只用于边界观察，不代表真实需求；布局被撑破要另开 bug 卡，不要改数据凑合。
 */
const CARD_106 = card({
  id: 'card_106',
  seq: 106,
  title: isEn
    ? 'Extremely long card title sample to verify wrapping and ellipsis of a card title on narrow screens while intentionally exceeding sixty characters in total'
    : '超长卡片标题用来验证窄屏下标题的自动换行与末尾省略是否正常这是一个刻意写得很长的标题确保它超过六十个字的边界并继续延长一些内容',
  column: 'clarify',
  projectId: 'proj_deva',
  priority: 'P1',
  owner: {
    id: 'm_extreme',
    name: isEn
      ? 'Very long member name sample for truncation and wrapping of the member pill and card owner on narrow screens exceeding sixty characters'
      : '超长成员名称样例用于验证成员胶囊与看板负责人显示在窄屏下是否会自动省略或换行这是刻意写得很长的成员名字确保超过六十字阈值'
  },
  tags: ['手机端', '超长标签', 'very-long-tag-without-spaces-0123456789abcdefghij'],
  description: isEn
    ? 'This is an extremely long card description sample used to verify that body text wraps correctly at a narrow width without pushing the card status off screen, and it keeps going to stay comfortably above the sixty character boundary for testing.'
    : '这是一段超长的卡片描述文本用来验证正文在三百二十像素宽度下能否按字符正确折行并且不会把卡片右侧的进度与状态挤出屏幕这里继续补充一些文字让它稳稳超过六十字的阈值',
  acceptance: [
    /* 待复核样例：`reviewedTextHash` 是改文字前那一版的哈希（超长中文 / 英文各一份），与当前文字对不上。 */
    {
      id: 'AC-1',
      text: isEn
        ? 'This is an extremely long acceptance criterion sample used to verify wrapping in the acceptance list on narrow screens without producing any horizontal scrolling and it deliberately exceeds the sixty character boundary.'
        : '这是一条超长的验收标准用来验证验收列表在窄屏下的换行表现它应当完整折行并且不会出现横向滚动这里继续延长文字确保超过六十字的阈值',
      reviewedTextHash: criterionTextHash(isEn ? 'Previous wording of the acceptance criterion' : '改文字之前的旧验收标准')
    },
    {
      id: 'AC-2',
      text: 'https://example.com/downloads/2026/12/very-long-file-name-without-any-spaces-abcdef1234567890.tar.gz'
    },
    { id: 'AC-3', text: '' }
  ],
  decisions: [
    decision(
      'd106',
      isEn
        ? 'An extremely long decision conclusion sample used to verify wrapping and ellipsis of the decision card on narrow screens without breaking the container horizontally.'
        : '这是一条超长的决策结论用来验证决策卡片在窄屏下的折行与省略表现它应当完整显示并且不会横向撑破容器这是一个刻意超过六十字的样例',
      isEn
        ? 'A long decision reason sample that also needs wrapping verification, written with a long run of plain text so it exceeds the sixty character boundary without relying on spaces.'
        : '超长的决策理由同样需要验证折行这里写很长一段中文没有任何英文单词只有连续的中文字符用来测试纯中文文本的换行表现是否可靠并超过六十个字',
      '/workspace/project/src/features/board/CardDetailDecisionItemComponent.tsx',
      'scope',
      'proposed',
      2 * HOUR
    )
  ],
  milestones: [
    {
      id: 'ms106',
      at: ag(DAY),
      stage: 'build',
      title: isEn
        ? 'An extremely long milestone title sample used to verify timeline wrapping on narrow screens while intentionally exceeding sixty characters in total length'
        : '里程碑标题超长样例用于验证时间线在窄屏下的换行这是一个刻意写得很长的里程碑标题超过六十字的边界样例继续延长文字凑够长度了',
      detail: isEn
        ? 'An extremely long milestone detail sample used to verify wrapping of description text on narrow screens without overflowing the container horizontally.'
        : '里程碑详情的超长样例用来验证说明文字在窄屏下的折行表现这里写很长一段中文确保超过六十字并且不会横向溢出容器边界继续延长文字'
    }
  ],
  features: [
    {
      id: 'f106',
      text: isEn
        ? 'An extremely long feature point text sample used to verify wrapping and ellipsis in the feature list on narrow screens while exceeding sixty characters.'
        : '功能点超长样例用来验证功能列表在窄屏下的换行与省略表现这是一条刻意写得很长的功能点文字确保超过六十个字的边界阈值继续延长',
      status: 'todo'
    }
  ],
  commits: [
    {
      sha: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
      message: isEn
        ? 'fix(mobile): a very long commit message sample used to verify wrapping and ellipsis in the commit list on narrow screens while exceeding sixty characters'
        : 'fix(mobile): 修复超长提交信息在窄屏提交列表里的换行与省略这是一个刻意写得很长的提交信息用来验证排版是否超过六十字的边界阈值继续延长文字',
      package: 'mobile',
      additions: 12,
      deletions: 3,
      source: 'agent',
      at: ag(DAY)
    }
  ],
  comments: [
    mkComment(
      'c106a',
      deva,
      isEn
        ? 'This is an extremely long comment body sample used to verify auto wrapping and bubble width of comments on narrow screens without breaking the container and it exceeds sixty characters.'
        : '这是一条超长的评论正文用来验证评论在窄屏下的自动折行与气泡宽度是否正常它应该完整换行显示不会撑破容器这里继续延长确保超过六十个字',
      3 * HOUR
    ),
    mkComment(
      'c106b',
      user,
      'https://example.com/downloads/2026/12/very-long-file-name-without-any-spaces-abcdef1234567890.tar.gz',
      2 * HOUR
    )
  ]
})

const CARD_60 = card({
  id: 'card_60',
  seq: 60,
  title: '手机端',
  cardType: 'category',
  column: 'clarify',
  projectId: 'proj_plus',
  priority: 'P1',
  tags: ['手机端', '界面', '停靠区', '看板'],
  description: '手机网页端的功能归类。'
})

const CARD_61 = card({
  id: 'card_61',
  seq: 61,
  title: '停靠区',
  parentId: 'card_60',
  childOrder: 1,
  childState: 'doing',
  column: 'building',
  projectId: 'proj_plus',
  priority: 'P0',
  tags: ['停靠区'],
  dragged: true,
  testCommand: 'npm run typecheck:web',
  testCheck: {
    command: 'npm run typecheck:web',
    exitCode: 0,
    ok: true,
    at: ag(4 * HOUR),
    durationMs: 9800,
    timeoutMs: 120_000,
    headSha: 'aaaa111122223333444455556666777788889999',
    stdoutTail: '',
    stderrTail: ''
  }
})

const CARD_62 = card({
  id: 'card_62',
  seq: 62,
  title: '看板首页',
  parentId: 'card_60',
  childOrder: 2,
  childState: 'pending',
  column: 'clarified',
  projectId: 'proj_plus',
  testCommand: 'npm run typecheck:web',
  testCheck: {
    command: 'npm run typecheck:web',
    exitCode: 0,
    ok: true,
    at: ag(5 * HOUR),
    durationMs: 9900,
    timeoutMs: 120_000,
    headSha: 'c423ff7744a697b8e614883741ff79af419438af',
    stdoutTail: '',
    stderrTail: ''
  }
})

/** 第二张归类（#65）+ 它的工作项（#66）：给「添加工作项」里「已在别的归类」提示用。 */
const CARD_65 = card({
  id: 'card_65',
  seq: 65,
  title: '桌面端',
  cardType: 'category',
  column: 'clarify',
  projectId: 'proj_plus',
  priority: 'P2',
  description: '桌面端相关需求归类。'
})

const CARD_66 = card({
  id: 'card_66',
  seq: 66,
  title: '桌面端侧栏折叠',
  parentId: 'card_65',
  childOrder: 1,
  childState: 'pending',
  column: 'clarify',
  projectId: 'proj_plus'
})

const CARD_64 = card({
  id: 'card_64',
  seq: 64,
  title: '手机端底部导航改版',
  parentId: 'card_60',
  childOrder: 4,
  childState: 'dropped',
  column: 'clarify',
  projectId: 'proj_plus'
})

const CARD_70 = card({
  id: 'card_70',
  seq: 70,
  title: '手机端适配第一轮',
  column: 'building',
  closedAt: ag(6 * DAY),
  updatedAt: ag(6 * DAY),
  closeout: {
    stable1: '手机网页端是独立 Vite 构建',
    stable2: '原版类名优先复用',
    improve1: '改前先量几何',
    improve2: '不要内外两层滚动',
    closedAt: ag(6 * DAY)
  }
})

const CARD_71 = card({
  id: 'card_71',
  seq: 71,
  title: '误建的重复卡',
  column: 'clarify',
  discardedAt: ag(3 * DAY),
  updatedAt: ag(3 * DAY)
})

const CARD_72 = card({
  id: 'card_72',
  seq: 72,
  title: '手机端横屏四列并排',
  column: 'cancel',
  updatedAt: ag(4 * DAY),
  parentId: 'card_60'
})

const CARD_63 = card({
  id: 'card_63',
  seq: 63,
  title: '看板筛选与搜索',
  parentId: 'card_60',
  childOrder: 3,
  childState: 'done',
  column: 'building',
  projectId: 'proj_plus',
  priority: 'P1',
  tags: ['看板']
})

const CARD_73 = card({
  id: 'card_73',
  seq: 73,
  title: '过期未处理的实验卡',
  column: 'clarify',
  discardedAt: ag(28 * DAY),
  updatedAt: ag(28 * DAY)
})

export const CARDS: BoardCard[] = [
  CARD_99,
  CARD_98,
  CARD_100,
  CARD_101,
  CARD_102,
  CARD_103,
  CARD_104,
  CARD_105,
  CARD_107,
  CARD_106,
  CARD_60,
  CARD_61,
  CARD_62,
  CARD_70,
  CARD_71,
  CARD_72,
  CARD_63,
  CARD_64,
  CARD_65,
  CARD_66,
  CARD_73
]

/** 测试门只读上下文：card_61 的 HEAD 与测试时不同（stale-head），card_62 的项目根找不到（no-root）。 */
const TEST_GATE: PlusBoardData['testGate'] = {
  card_61: { headSha: 'bbbb222233334444555566667777888899990000', rootFound: true },
  card_62: { headSha: 'c423ff7744a697b8e614883741ff79af419438af', rootFound: false }
}

export const BOARD: PlusBoardData = { projects: PROJECTS, cards: CARDS, testGate: TEST_GATE }

export const MAIN_SID = 'mock-main'

/** #121 阶段 3 演示会话：三种新块、交付物 path·size 与后台任务胶囊都在这一条里（其它会话没有后台任务）。 */
export const MOCK_BLOCKS_SID = 'mock-chat-blocks'

/** mock 里的电脑与连接状态（抽屉顶部状态块用）。 */
export const MOCK_COMPUTER = {
  name: isEn ? 'Deva computer' : 'Deva 的电脑',
  // mock 取「不在线」：原版电脑块只在不人线时显示同步时间，这样「连接状态 + 同步时间」两种文案都能验到
  connected: false,
  syncedAt: ag(2 * MIN)
}

/** mock 主对话对话记录里最近一条用户消息（`MESSAGES[MAIN_SID]` 的 id 15）。 */
const MAIN_LAST_USER = '最后再把真机走查清单过一遍。'

/** mock 的对话列表（结构按 `shared/remote-web.ts` 的 `WebSession`，与电脑端下发同形）。 */
export const SESSIONS: WebSession[] = [
  {
    id: MAIN_SID,
    title: isEn ? 'Main chat' : '主对话',
    personaId: 'general',
    createdAt: ag(2 * DAY),
    updatedAt: ag(20 * MIN),
    preview: isEn ? 'Wiring the real App to mock data' : '正在接真实 App 与 mock 数据',
    previewRole: 'assistant',
    busy: true,
    waiting: false,
    // #287 `status` 按电脑端 `adapter.ts` 的真实口径给短句（`正在处理…` / `正在运行命令…`），
    // 不是用户正文；状态行原样显示它，不再显示写死的旧样例。
    status: t('statusWorking'),
    since: ag(95_000),
    kind: 'chat',
    members: [
      { id: 'm_backend', name: isEn ? 'Backend' : '后端' },
      { id: 'm_review', name: isEn ? 'Reviewer' : '审查' },
      { id: 'm_verify', name: isEn ? 'QA' : '验收' }
    ]
  },
  {
    id: 'mock-chat-board',
    title: isEn ? 'Board review' : '看板走查',
    personaId: 'general',
    createdAt: ag(DAY),
    updatedAt: ag(3 * HOUR),
    preview: isEn ? 'The filter sheet matches the desktop now' : '筛选面板已经和电脑端对齐了',
    previewRole: 'assistant',
    busy: false,
    waiting: false,
    kind: 'chat'
  },
  {
    id: 'mock-chat-release',
    title: isEn ? 'Release checklist' : '发版检查',
    personaId: 'general',
    createdAt: ag(3 * DAY),
    updatedAt: ag(6 * HOUR),
    preview: isEn ? 'dev CI is green' : 'dev 的 CI 绿了',
    previewRole: 'user',
    busy: false,
    waiting: true,
    kind: 'chat'
  },
  {
    id: 'mock-task-nightly',
    title: isEn ? 'Nightly summary' : '每日小结',
    createdAt: ag(5 * DAY),
    updatedAt: ag(DAY),
    preview: isEn ? 'Summarized 12 chats' : '已汇总 12 条对话',
    previewRole: 'assistant',
    busy: false,
    waiting: false,
    kind: 'task',
    tasks: [isEn ? 'Nightly summary' : '每日小结']
  },
  // #142 超长边界样例会话：标题 ≥60 字、预览带无空格长链接，验证会话列表在窄屏下的省略与换行。
  {
    id: 'mock-chat-extreme',
    title: isEn
      ? 'Extremely long chat title sample to verify ellipsis and wrapping of the session list on narrow screens while intentionally exceeding sixty characters'
      : '超长会话标题用来验证首页会话列表在窄屏下的省略与换行这是一个刻意写得很长的会话标题名称超过六十字的边界样例继续延长文字凑够',
    personaId: 'general',
    createdAt: ag(4 * DAY),
    updatedAt: ag(4 * HOUR),
    preview: isEn
      ? 'A very long chat preview sample used to verify the second line ellipsis, followed by a long no-space link https://example.com/a/very/long/url/without/spaces/0123456789abcdefghij'
      : '这是一条超长的会话预览文本用来验证列表里第二行的省略表现后面还带一个很长的不含空格的链接用于测试省略与换行是否正常并且超过六十字',
    previewRole: 'assistant',
    busy: false,
    waiting: false,
    kind: 'chat'
  },
  // #121 阶段 3：三种新块（compaction / error / notice）、交付物 path·size 与后台任务胶囊的演示会话。
  {
    id: MOCK_BLOCKS_SID,
    title: isEn ? 'Blocks and background tasks' : '消息块与后台任务',
    personaId: 'general',
    createdAt: ag(2 * DAY),
    updatedAt: ag(30 * MIN),
    preview: isEn ? 'Summary, error and deliverables are all in this chat' : '压缩摘要、报错与交付物都在这条对话里',
    previewRole: 'assistant',
    busy: false,
    waiting: false,
    kind: 'chat'
  },
  // 成员会话：不进首页列表（hidden），从成员胶囊或抽屉成员区进入。
  ...[
    ['m_backend', isEn ? 'Backend' : '后端', isEn ? 'Board IPC is wired on the desktop' : '看板 IPC 已在电脑端接好', 'done'],
    ['m_review', isEn ? 'Reviewer' : '审查', isEn ? 'Reviewed the first UI pass' : '已审查第一版界面', 'failed'],
    ['m_verify', isEn ? 'QA' : '验收', isEn ? 'Re-testing the dock at 360px' : '正在复测 360 宽下的停靠区', 'done'],
    [
      'm_extreme',
      isEn
        ? 'Very long member name sample for truncation and wrapping of the member pill on narrow screens exceeding sixty characters'
        : '超长成员名称样例用于验证成员胶囊与看板负责人显示在窄屏下是否会自动省略或换行这是刻意写得很长的成员名字确保超过六十字阈值',
      isEn ? 'A long member preview sample that exceeds sixty characters for wrapping verification on narrow screens' : '超长成员预览样例用于验证成员会话列表在窄屏下的省略与换行这是刻意写得很长的一段文字确保超过六十字',
      'done'
    ]
  ].map(([id, title, preview]) => ({
    id,
    title,
    personaId: 'general',
    createdAt: ag(DAY),
    updatedAt: ag(2 * HOUR),
    preview,
    previewRole: 'assistant' as const,
    busy: false,
    waiting: false,
    kind: 'chat' as const,
    hidden: true
  }))
]

/** mock 的角色列表（真实 App 的头像与角色名从这里取）。 */
export const PERSONAS: WebPersona[] = [
  { id: 'general', name: 'Deva', description: '主角色', model: '', avatar: '', avatarImage: '', enabled: true }
]

/** 真实 App 的对话页历史：主对话、列表里的对话与成员会话各一份，消息结构同电脑端下发。 */
/**
 * #203 占位块按需拉取的 mock 数据源（键 `${sid}|${src}|${id}`）：占位块（带 `id`）点开时由 mock 的
 * `chatThinking` 从这里取全文（对应电脑端的 `plus_thinking`）。工具块的值是展开正文（`$ 完整命令` + 摘要）。
 */
export const MOCK_THINKING: Record<string, string> = {
  'mock-chat-board|step|th_demo_1': isEn
    ? 'Check how the filter is applied: the query returns all cards first, then the client filters by tag and owner. It looks like the filter runs before the card list is merged, so cards from the later page are not filtered. (This is a longer thinking block so you can expand it and read the whole thing after it is folded.) If the merge happens after filtering, the result should be stable; comparing the two orders tells us where the fix goes.'
    : '先看筛选是在哪一步生效的：查询先返回全部卡片，再由前端按标签与负责人过滤。看起来筛选发生在卡片列表合并之前，所以后一页拉回来的卡没有被过滤掉。如果是合并之后才筛选，结果应该稳定；把两种顺序对比一下就能判断问题出在哪一步。（这里是一段较长的思考文字，用来演示折叠后点开看全文。）',
  'mock-chat-board|tool|tc_demo_1': isEn
    ? '$ board_list --project deva --tag mobile\n{"cards":[{"seq":99,"tags":["mobile","ui"],"file":"/workspace/project/src/features/board/filter/CardFilterPipeline.ts"},{"seq":98,"tags":["mobile","dock"]}],"total":2}\nfilter: tag=mobile -> 2 matched, 1 stale row left unfiltered'
    : '$ board_list --project deva --tag mobile\n{"cards":[{"seq":99,"tags":["手机端","界面"],"file":"/workspace/project/src/features/board/filter/CardFilterPipeline.ts"},{"seq":98,"tags":["手机端","停靠区"]}],"total":2}\nfilter: tag=手机端 -> 命中 2 条，另有 1 条旧数据没被过滤'
}

export const MESSAGES: Record<string, WebMessage[]> = {
  [MAIN_SID]: [
    { id: '1', role: 'user', text: '把手机端二开界面接到真实 App 上，用 mock 数据跑起来。' },
    {
      id: '2',
      role: 'assistant',
      parts: [{ k: 'text', text: '已接好：`?mock=1` 现在直接渲染真实手机端 App，会话、历史、停靠区与模型设置都走 mock 后端。' }]
    },
    { id: '3', role: 'user', text: '视觉层也一起补完，别留线框样式。' },
    {
      id: '4',
      role: 'assistant',
      parts: [{ k: 'text', text: '视觉层已按原版 `mobile.css` 的 token 补齐，浅色与深色主题都适配了。看板、卡详情和停靠区的确认卡可以在抽屉和底部继续看。' }]
    },
    { id: '5', role: 'user', text: '停靠区收起后，下面那张建卡确认卡还看得全吗？长会话里往上翻呢？' },
    {
      id: '6',
      role: 'assistant',
      parts: [{ k: 'text', text: '看得全。这条主对话特意加长了几屏，往下翻能看到全部的来回；停靠区收起后消息区变高，继续往上翻就能看到那张建卡确认卡的全文和「驳回 / 创建并认领」按钮。' }]
    },
    { id: '7', role: 'user', text: '成员会话能直接发消息了吗？' },
    {
      id: '8',
      role: 'assistant',
      parts: [{ k: 'text', text: '能，主对话里的成员会话和这里用同一个输入框，点了成员入口就能进去说话。' }]
    },
    { id: '9', role: 'user', text: '那在等你处理的成员呢？' },
    {
      id: '10',
      role: 'assistant',
      parts: [
        { k: 'text', text: '在等你处理的成员会话，输入框还在，但上方会提示一行「成员正在等你处理，请回主对话的卡片答复。」，发送键也是灰的。' },
        { k: 'text', text: '已移除的成员只能看历史，没有输入框。' }
      ]
    },
    {
      id: '11',
      role: 'user',
      attachments: [{ kind: 'file', name: isEn ? 'ruler-360.txt' : '对比度量测表.txt', ref: 'mock-doc-1' }],
      text: '对比度量测表也发你了，照这个标准来。'
    },
    {
      id: '12',
      role: 'assistant',
      parts: [
        {
          k: 'text',
          text: '收到，量测表按亮暗两套主题各对了一遍：正文、次要文字、边框、按钮填色都记了实测值，不达标的几处已经列在下面。\n\n1. 深色主题的 `--border` 对比度差一档，卡片和输入框边界偏淡。\n2. 提示文字 `--fg-subtle` 在浅色下只有 4.1:1，建议换深一档的 token。\n3. 主按钮填色和文字的对比度两套主题都达标。'
        }
      ]
    },
    { id: '13', role: 'user', text: '好，那就按这个改。' },
    {
      id: '14',
      role: 'assistant',
      parts: [{ k: 'text', text: '改完了，三处都对齐了标准，深色与浅色都重新量过一遍。' }]
    },
    { id: '15', role: 'user', text: MAIN_LAST_USER },
    {
      id: '16',
      role: 'assistant',
      parts: [
        {
          k: 'text',
          text: '走查清单过完了，结果如下：\n\n- 首页：列表、搜索、下拉刷新正常。\n- 主对话：消息滚动、成员入口、停在最后一条正常。\n- 停靠区：展开 / 收起 / 拖到全屏都正常，收起后确认卡完整可见，能滚到全文。\n- 看板：四列切换、卡详情、归档与回收站正常。\n- 设置：模型列表、服务商详情、密钥保存正常。\n\n还有一个建议留到下一轮：主对话长到几屏后，回到底部的按钮可以做得更显眼一些，方便从上面的确认卡一把跳回最后一条。'
        }
      ]
    }
  ],
  // #137 消息显示档位演示（原型）：一条消息里同时有思考块、工具调用块、结论与回执，四档差异都能看到。
  // #203：这里的思考块与工具块是**占位**（带 `id`，正文在 `MOCK_THINKING` 里），点开折叠行才经 mock 的
  // `chatThinking` 取全文——与电脑端 `plus_thinking` 的按需拉取走同一条路。
  'mock-chat-board': [
    { id: '1', role: 'user', text: isEn ? 'Why is the board filter not taking effect? Also summarize the query result.' : '看板筛选为什么没生效？顺便把查询结果整理出来。' },
    {
      id: '2',
      role: 'assistant',
      parts: [
        {
          k: 'thinking',
          text: '',
          chars: MOCK_THINKING['mock-chat-board|step|th_demo_1'].length,
          src: 'step',
          id: 'th_demo_1'
        },
        {
          k: 'tool',
          name: 'run_command',
          command: 'board_list --project deva --tag mobile',
          chars: MOCK_THINKING['mock-chat-board|tool|tc_demo_1'].length,
          id: 'tc_demo_1'
        },
        {
          k: 'text',
          text: isEn
            ? '**Conclusion**: the filter runs before the card list is merged, so cards from the later page slip through; the stale row is a leftover from the old cache.'
            : '**结论**：筛选发生在卡片列表合并之前，后一页拉回来的卡会漏过去；那条旧数据是旧缓存留下的。'
        }
      ] as unknown as WebPart[]
    },
    { id: '3', role: 'user', text: isEn ? 'Go ahead with plan A.' : '按方案 A 改吧。' },
    {
      id: '4',
      role: 'assistant',
      parts: [
        { k: 'receipt', tone: 'ok', text: isEn ? 'Plan approved' : '已批准计划', strong: isEn ? 'Plan A' : '按方案 A 推进' },
        {
          k: 'text',
          text: isEn
            ? 'Done: the filter now runs after the merge, and the stale cached row is cleared.'
            : '改完了：筛选改到合并之后，旧缓存里那条也清掉了。'
        }
      ] as unknown as WebPart[]
    }
  ],
  'mock-chat-release': [
    { id: '1', role: 'user', text: 'dev 的 CI 绿了吗？' },
    { id: '2', role: 'assistant', parts: [{ k: 'text', text: '绿了，可以进发版检查。' }] }
  ],
  'mock-task-nightly': [
    { id: '1', role: 'assistant', parts: [{ k: 'text', text: '昨晚汇总了 12 条对话：2 条待跟进、1 条卡在验收门。' }] }
  ],
  // #142 超长边界样例会话的历史：正文里有一条纯 URL 长串与一条超长中文。
  'mock-chat-extreme': [
    {
      id: '1',
      role: 'assistant',
      parts: [
        {
          k: 'text',
          text: '这是一条超长的消息正文用于验证消息气泡在窄屏下的自动折行与宽度表现它应当完整换行显示并且不会横向撑破聊天区域这里继续延长文字确保超过六十字的边界阈值'
        }
      ]
    },
    {
      id: '2',
      role: 'user',
      text: 'https://example.com/downloads/2026/12/very-long-file-name-without-any-spaces-abcdef1234567890.tar.gz'
    }
  ],
  // #121 阶段 3：三种新块（compaction / error / notice）与带 path / size 的交付物卡，各带一条超长样例；
  // 三种新块都带 `text`（旧手机不认新块时按 `note` 原样显示）。
  [MOCK_BLOCKS_SID]: [
    {
      id: '1',
      role: 'user',
      text: isEn ? 'Compact the history and hand me the report file.' : '把历史压缩一下，顺便把报告文件发我。'
    },
    {
      id: '2',
      role: 'assistant',
      parts: [
        {
          k: 'compaction',
          text: isEn ? 'Previous 3 steps compacted into a summary' : '此前 3 步已压缩为摘要',
          summary: isEn
            ? '## Summary\n\n- The previous turn wired the three new mobile blocks into the message flow, reusing the desktop capsule, red error line and gray notice line.\n- The deliverable card now shows the path and size, and tapping "Show on computer" opens its folder on the desktop.\n- This summary is a deliberately long sample used to verify wrapping and scrolling on narrow screens after expanding, exceeding sixty characters on purpose without horizontal overflow.'
            : '## 摘要\n\n- 上一轮把手机端的三种新块接进了消息流，样式沿用电脑端的胶囊、红字报错与灰字提示。\n- 交付物卡补上了路径与大小，点一下「在电脑上显示」就让电脑打开所在文件夹。\n- 这条摘要是超长样例，用来验证展开后在窄屏下的折行与滚动，确保超过六十个中文字的阈值而不横向溢出。',
          steps: 3
        },
        { k: 'text', text: isEn ? 'Compacted.' : '压缩好了。' },
        { k: 'error', text: isEn ? 'request failed: upstream timeout after 60000ms; this is the raw message from the desktop shown as is (deliberately long to verify the error block wraps on narrow screens and keeps line breaks without horizontal overflow)\nsecond line: line breaks are preserved' : '请求失败：上游在 60000ms 后超时，这是电脑端给的原始报错文案原样显示不做改写（这里故意写得很长用来验证报错块在窄屏下会自动折行并且保留换行不会横向溢出容器）\n第二行：保留换行' },
        { k: 'notice', code: 'truncated', text: isEn ? 'This reply was truncated because it was too long; this sentence is computed by the desktop and shown as is on the phone (deliberately long to verify the notice line wraps on narrow screens without horizontal overflow).' : '这一轮回复太长被截断了，只显示前面这一段；这是电脑端算好的整句文案手机端原样显示，这里故意写得很长用来验证提示行在窄屏下的折行不会横向溢出容器' }
      ] as unknown as WebPart[]
    },
    { id: '3', role: 'user', text: isEn ? 'Show me the file.' : '把文件给我。' },
    {
      id: '4',
      role: 'assistant',
      parts: [
        {
          k: 'compaction',
          text: isEn ? 'Earlier conversation compacted into a summary' : '较早的对话已压缩为摘要',
          summary: isEn ? 'Earlier conversation compacted into a summary (first).' : '较早的对话已压缩成摘要（first 样例）。',
          first: true
        },
        {
          k: 'compaction',
          text: isEn ? 'Conversation above compacted into a summary' : '以上对话已压缩为摘要',
          summary: isEn ? 'Conversation above compacted into a summary.' : '以上对话已压缩成摘要。'
        },
        {
          k: 'notice',
          code: 'restored',
          text: isEn ? 'Earlier steps were restored from the history.' : '已从历史里恢复上一步。'
        },
        {
          k: 'file',
          file: {
            tool: 'present_files',
            index: 0,
            name: isEn ? 'mobile-blocks-report.md' : '手机端消息块走查报告.md',
            path: '/Users/deva/workspace/deva/docs/reports/2026/12/mobile-blocks/very-long-directory-name-for-deliverable-card-wrap-check/手机端消息块走查报告.md',
            size: 20480
          }
        },
        { k: 'file', file: { tool: 'present_files', index: 1, name: 'notes.txt' } }
      ] as unknown as WebPart[]
    }
  ],
  m_backend: [
    { id: '1', role: 'assistant', parts: [{ k: 'text', text: '看板查询接口已经整理完，手机端需要的字段都齐了。' }] }
  ],
  m_review: [
    { id: '1', role: 'user', text: '审一下第一版界面。' },
    { id: '2', role: 'assistant', parts: [{ k: 'text', text: '第一版看完了：深色下的边框对比度需要再提一档，其余沿用原版 token 没问题。' }] }
  ],
  m_verify: [
    { id: '1', role: 'assistant', parts: [{ k: 'text', text: '正在复测 360 宽下的停靠区，目前滚动和展开都正常。' }] }
  ],
  m_extreme: [
    {
      id: '1',
      role: 'assistant',
      parts: [
        {
          k: 'text',
          text: '这是超长成员会话里的一条消息用于验证成员会话在窄屏下的消息折行表现这里继续延长文字确保超过六十字的边界阈值并且不会横向溢出容器'
        }
      ]
    }
  ]
}

/** 停靠区预置：H / I / C / D / F / G；B 建卡卡在消息流里。 */
export const REQUESTS: PlusRequest[] = [
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqknowledge',
      id: 'rh_preview',
      title: isEn ? 'Save the confirmation-card review checklist' : '将确认卡走查清单存入知识库',
      body: isEn
        ? 'Keep proposals pending after asking a question. Verify blank and nonblank questions, original confirm and cancel actions, and narrow-screen wrapping before accepting the change.'
        : '确认卡有疑问时先保留待确认状态，把问题交回讨论，验证空输入和非空输入都能发送，讨论后原确认与取消仍然可用，并检查窄屏下长文本自动折行且不会横向溢出。',
      tags: [isEn ? 'Confirmation-card-interaction-regression-checklist' : '确认卡交互回归清单'],
      source: { kind: 'manual', pointer: 'preview-confirmation-card-interaction-review-checklist' },
      status: 'pending'
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqresearch',
      id: 'ri_preview',
      query: isEn ? 'Research mobile confirmation-card interaction patterns' : '调研手机端确认卡的讨论交互',
      found: isEn
        ? 'The existing cards already share a discussion form. This preview keeps all original confirmation actions and only adds a question flow without accepting or rejecting the proposal.'
        : '现有确认卡已经共用讨论输入与发送动作，本地核对可以复用同一套交互，不需要新增页面，仍需比较手机窄屏下多个按钮的排列方式以及软键盘弹起后的输入体验。',
      gaps: [isEn ? 'Compare narrow-screen actions and keyboard behaviour.' : '尚未对比窄屏按钮排列与软键盘弹起后的输入体验。'],
      queries: [isEn ? 'Mobile confirmation dialog question flow' : '手机确认卡如何在保留待确认状态的前提下发起讨论'],
      maxRounds: 2,
      status: 'pending'
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqdraft',
      id: 'rc1',
      seq: 101,
      title: '调研来源优先级与知识库接入',
      columnLabel: isEn ? 'Clarify' : '待澄清',
      sessionTitle: isEn ? 'Main chat' : '主对话'
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqdecision',
      id: 'd5',
      conclusion: '归类详情只保留工作项 / 概览 / 决策 / 动态 / 评论',
      reason: '电脑端归类详情没有提交与验收页签，手机照抄结构',
      stage: 'scope',
      seq: 99,
      cardTitle: '二开手机端界面全面重做'
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqdecision',
      id: 'd2',
      conclusion: '二开样式全部挂在 .mx 根类下',
      reason: '原版 mobile.css 不动，避免两边选择器互相污染',
      stage: 'detail',
      seq: 99,
      cardTitle: '二开手机端界面全面重做',
      replaces: {
        id: 'd1',
        status: 'confirmed',
        conclusion: '停靠区一期只做点按切换，不做拖拽',
        reason: '触屏上拖拽与列表滚动冲突，且必须有按钮替代路径'
      }
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqadvance',
      id: 'rf1',
      cardId: 'card_99',
      seq: 99,
      title: '二开手机端界面全面重做',
      from: 'planned',
      to: 'building',
      basis: '方案结构已完成，可以进入实现',
      gates: [{ column: 'building', ok: true, evidence: ['界面结构已确认', '方案决策已确认'], missing: [] }],
      targets: []
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqadvance',
      id: 'rf2',
      cardId: 'card_100',
      seq: 100,
      title: '内置反手搓与质量护栏工作流',
      from: 'clarified',
      to: 'planned',
      basis: '流程文档已定稿，可以进入实现',
      gates: [
        {
          column: 'planned',
          ok: false,
          evidence: ['只有 1 条待确认决策'],
          missing: ['方案确认只有 1 条 proposed，还没有 confirmed 决策']
        }
      ],
      targets: []
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqcloseout',
      id: 'rg1',
      cardId: 'card_98',
      seq: 98,
      title: '停靠区滚动与展开状态重构',
      groups: {
        stable1: ['停靠区 body 是唯一滚动容器'],
        stable2: ['两档高度用按钮切换，收起只隐藏'],
        improve1: ['先量几何再改样式'],
        improve2: ['内外两层都写 overscroll-behavior: contain']
      }
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqcloseout',
      id: 'rg2',
      cardId: 'card_104',
      seq: 104,
      title: '长表格内部滚动与滚到底追加',
      groups: { stable1: [], stable2: [], improve1: [], improve2: [] }
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqcorrection',
      id: 'rx1',
      proposalId: 'prop_x1',
      source: { id: 'card_98', seq: 98, title: '停靠区滚动与展开状态重构' },
      target: { id: 'card_99', seq: 99, title: '二开手机端界面全面重做' },
      records: [{ kind: 'comment', text: 'body 已改成唯一滚动容器，PASS。', refId: 'c5' }],
      counts: [{ kind: 'comment', count: 1 }],
      total: 1,
      reason: '这条评论属于 #99，被误挂到了 #98'
    }
  },
  // #142 超长边界样例：请求卡的标题 / 描述（reqcard）与决策结论（reqdecision），
  // 验证确认卡在窄屏下的折行与省略；正常样例仍留在上面不动。
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqcard',
      id: 'rb_extreme',
      title: '超长请求标题样例用来验证确认卡的标题在窄屏下的自动换行与末尾省略是否正常这是一个刻意写得很长的标题确保它超过六十个字的边界并继续延长',
      desc: '这是一段超长的请求描述文本用来验证确认卡正文在窄屏下能否按字符正确折行并且不会把右侧按钮挤出屏幕这里继续补充一些文字让它稳稳超过六十字的阈值',
      cardKind: 'req',
      sessionTitle: isEn ? 'Main chat' : '主对话'
    }
  },
  {
    sid: MAIN_SID,
    block: {
      kind: 'reqdecision',
      id: 'd_extreme',
      conclusion: '超长决策结论样例用来验证决策确认卡在窄屏下的折行与省略表现它应当完整显示并且不会横向撑破容器这是一个刻意超过六十字的样例继续延长文字',
      reason: '超长决策理由样例同样需要验证折行这里写很长一段中文没有任何英文单词只有连续的中文字符用来测试纯中文文本的换行表现是否可靠并超过六十个字',
      stage: 'scope',
      seq: 106,
      cardTitle: '超长卡片标题用来验证窄屏下标题的自动换行与末尾省略是否正常这是一个刻意写得很长的标题确保它超过六十个字的边界并继续延长一些内容'
    }
  }
]

/** B 建卡卡（不在停靠区，按电脑端口径留在消息流里）。 */
export const INLINE_REQUEST: PlusRequest = {
  sid: MAIN_SID,
  block: {
    kind: 'reqcard',
    id: 'rb1',
    title: '手机端深色模式对比度校验',
    desc: '对二开看板与停靠区的文字 / 边框做亮暗两套对比度校验。',
    cardKind: 'req',
    sessionTitle: isEn ? 'Main chat' : '主对话'
  }
}

/**
 * #143 plan 卡样例：随 `ok` 帧的 `prompts` 交给原版 prompts store，批准 / 继续完善 / 忽略仍走
 * 现有 plan 动作（`{k:'plan',key,d}`，回执见 `shared/remote-receipts.ts` 的 `planReceipt`）。两张：
 * - `plan_member_review`：归属审查成员的 plan，`member.sid` = 主对话、`view.sessionId` = 成员会话
 *   `m_review`（与真实下发一致：成员卡挂在主对话 → 主对话走 `MemberAsks` 胶囊；手机进成员会话
 *   要能就地看到并操作，靠 `mobile/chat.tsx` 的 memberId 过滤层）。
 * - `plan_main_regression`：主对话自己的一张 plan，用来回归「主对话自身的卡照常内联显示」（`LivePromptSlot`）。
 */
export const PROMPT_SAMPLES: WebPrompt[] = [
  {
    at: ag(8 * MIN),
    view: {
      kind: 'plan',
      key: 'plan_main_regression',
      sessionId: MAIN_SID,
      sessionTitle: isEn ? 'Main chat' : '主对话',
      plan: isEn
        ? '# Main-chat plan (regression sample)\n\nA plan produced by the main chat itself, used to check the main chat still renders its own prompt inline.\n\n- Step 1: verify the board IPC protocol (plan-main-143)\n- Step 2: add the mobile rendering criteria\n- Step 3: run typecheck and i18n checks'
        : '# 主对话方案（回归样例）\n\n这是主对话自身产生的一张计划卡，用来回归「主对话的交互卡照常内联显示」。\n\n- 第一步：核对看板 IPC 协议（plan-main-143）\n- 第二步：补齐手机端渲染判据\n- 第三步：跑 typecheck 与 i18n 校验',
      state: 'open'
    }
  },
  {
    at: ag(5 * MIN),
    view: {
      kind: 'plan',
      key: 'plan_member_review',
      sessionId: 'm_review',
      sessionTitle: isEn ? 'Reviewer' : '审查',
      plan: isEn
        ? '# Reviewer plan awaiting approval (#143 sample)\n\nThe reviewer submitted this review plan; approve it to run.\n\n- Step 1: review the board IPC changes (plan-member-143)\n- Step 2: run typecheck:web and the criteria\n- Step 3: summarize the issue list'
        : '# 审查成员待批准方案（#143 样例）\n\n审查成员提交的提交前审查计划，等你批准后执行。\n\n- 第一步：审查看板 IPC 改动（plan-member-143）\n- 第二步：跑 typecheck:web 与判据\n- 第三步：汇总问题清单',
      state: 'open'
    },
    member: { sid: MAIN_SID, name: isEn ? 'Reviewer' : '审查', id: 'm_review' }
  }
]

export const MEMBERS: PlusMember[] = [
  {
    id: 'm_backend',
    name: isEn ? 'Backend' : '后端',
    duty: '接口与主进程',
    task: '给手机端补看板 IPC',
    parentSid: MAIN_SID,
    parentName: 'Deva',
    last: { task: '整理看板查询接口', status: 'done', at: ag(3 * HOUR) }
  },
  {
    id: 'm_review',
    name: isEn ? 'Reviewer' : '审查',
    duty: '独立审查',
    task: '审查界面结构',
    parentSid: MAIN_SID,
    parentName: 'Deva',
    last: { task: '审第 1 版方案', status: 'done', at: ag(DAY) }
  },
  {
    id: 'm_verify',
    name: isEn ? 'QA' : '验收',
    duty: '真机验收',
    task: '复测停靠区滚动',
    parentSid: MAIN_SID,
    parentName: 'Deva',
    last: { task: '复测 360 宽', status: 'failed', at: ag(5 * HOUR) }
  },
  // #142 超长边界样例成员：名字 / 职责 / 任务 / 最近任务均超长，验证成员胶囊、抽屉成员区与卡负责人在窄屏下的省略与换行。
  {
    id: 'm_extreme',
    name: isEn
      ? 'Very long member name sample for truncation and wrapping of the member pill on narrow screens exceeding sixty characters'
      : '超长成员名称样例用于验证成员胶囊与看板负责人显示在窄屏下是否会自动省略或换行这是刻意写得很长的成员名字确保超过六十字阈值',
    duty: isEn
      ? 'An extremely long duty description sample to verify wrapping of the member card on narrow screens exceeding sixty characters in total'
      : '超长职责说明样例用于验证成员卡片在窄屏下的换行与省略表现这里刻意写得很长确保超过六十个字的边界阈值继续延长文字凑够长度了',
    task: isEn
      ? 'An extremely long in-progress task sample to verify ellipsis and wrapping of member tasks on narrow screens exceeding sixty characters'
      : '超长任务说明样例用于验证成员正在进行中的任务在窄屏下是否会自动省略并换行显示这里继续延长文字确保超过六十个字的边界阈值凑够',
    parentSid: MAIN_SID,
    parentName: 'Deva',
    last: {
      task: isEn
        ? 'A very long latest task sample used to verify ellipsis and wrapping on narrow screens while exceeding sixty characters in total length'
        : '超长最近任务样例用于验证成员最近任务在窄屏下的省略与换行这里刻意写得很长确保超过六十个字的边界阈值继续延长文字凑够长度',
      status: 'done',
      at: ag(2 * HOUR)
    }
  }
]

export function initialRuntime(): Map<string, PlusRuntime> {
  return new Map<string, PlusRuntime>([
    // #287 主对话的运行态（同 `SESSIONS` 的 status 口径，不带杜撰的任务正文）；`busy` 供发件箱对账用。
    [MAIN_SID, { busy: true, since: ag(95_000) }],
    ['m_backend', { busy: true, since: ag(140_000), task: '给手机端补看板 IPC' }],
    ['m_review', { busy: false, waiting: true, task: '等你确认审查范围' }],
    ['m_verify', { busy: false }]
  ])
}

/* ───────── #121 流式草稿 / 待办清单 / 回滚面板样例 ───────── */

/** mock 流式回复的正文、思考分片与工具步（`mock/chat.ts` 按它逐帧推进；每类各带一条超长样例）。 */
export const MOCK_STREAM = {
  think: [
    isEn
      ? 'Let me check the conversation history first: list what the user asked for in recent turns, which files were changed, and which questions are still waiting for confirmation, '
      : '先看一下当前对话的历史，把最近几轮里用户提过的要求、改过的文件和还在等确认的问题逐条列出来，再决定这一轮应该怎么回答才不遗漏任何一处细节，',
    isEn ? 'then decide how to answer.' : '再决定怎么回答。'
  ],
  text: isEn
    ? 'Got it, noted in this chat. This is a mock streamed reply used to walk through incremental text appends, thinking and tool blocks showing or hiding per display level, and the live frame replacing the draft at the end of each step. The text is deliberately long enough to wrap across several lines on a narrow screen so the scroll follow can be checked too.'
    : '收到，已经记在当前对话里了。这是一段 mock 流式回复，用来走查正文逐字追加、思考与工具块按显示档位显隐、每步落盘时整轮 live 帧替换草稿之后继续追加，以及窄屏下多行折行时的跟底滚动。这段话刻意写得长一些，确保在手机宽度下会折成好几行，方便检查贴底滚动和气泡宽度。',
  tool: {
    name: 'Bash',
    command: 'npm run typecheck && npx vite build --config vite.mobile-plus.config.production.extended.ts',
    summary: isEn ? 'type check passed' : '类型检查通过'
  }
}

/** 流式回合进行中的待办清单（最后一项带超长内容，验证待办弹层里的折行）。 */
export const MOCK_TODO: TodoState = {
  active: {
    id: 'mock_todo_121',
    title: isEn ? 'Mock turn' : 'Mock 流式回合',
    items: [
      { content: isEn ? 'Read the conversation history' : '读取当前对话的历史', status: 'in_progress' },
      { content: isEn ? 'Run the type check' : '跑一次类型检查', status: 'pending' },
      {
        content: isEn
          ? 'Summarize the changes in a reply long enough to wrap across several lines on a narrow screen so the to-do sheet wrapping can be verified'
          : '把这一轮的改动整理成回复，并在窄屏下逐行检查待办清单弹层里的长条目能否正常折行不被截断，这里刻意写得很长以确保超过六十个中文字的阈值',
        status: 'pending'
      }
    ],
    createdAt: ag(4000),
    updatedAt: ag(4000)
  }
}

/**
 * 回滚面板的 mock 预览（按轮号取模）：第 0 组含「写回 + 冲突」两个文件，第 1 组含「重建 + 链接跳过」，
 * 第 2 组含「删除」；命令条数用于验证「命令无法撤销」的提示。文件路径里带一条超长样例（窄屏省略）。
 */
export const MOCK_REWIND: { files: RewindFile[][]; commands: string[][] } = {
  files: [
    [
      {
        path: '/mock/workspace/src/mobile/chat.tsx',
        rel: 'src/mobile/chat.tsx',
        action: 'restore',
        status: 'ok',
        added: 12,
        removed: 3
      },
      {
        path: '/mock/workspace/src/mobile-plus/features/very-long-directory-name-for-rewind-preview-check/plus.css',
        rel: 'src/mobile-plus/features/very-long-directory-name-for-rewind-preview-check/plus.css',
        action: 'restore',
        status: 'conflict',
        added: 8,
        removed: 0
      }
    ],
    [
      {
        path: '/mock/workspace/src/mobile-plus/features/chat/DraftReply.tsx',
        rel: 'src/mobile-plus/features/chat/DraftReply.tsx',
        action: 'create',
        status: 'ok',
        added: 40,
        removed: 0,
        approx: true
      },
      {
        path: '/mock/workspace/src/mobile-plus/linked-assets',
        rel: 'src/mobile-plus/linked-assets',
        action: 'none',
        status: 'link'
      }
    ],
    [
      {
        path: '/mock/workspace/src/mobile-plus/old-draft.tsx',
        rel: 'src/mobile-plus/old-draft.tsx',
        action: 'delete',
        status: 'ok',
        added: 0,
        removed: 26
      }
    ]
  ],
  commands: [
    [],
    ['npm run typecheck && npx vite build --config vite.mobile-plus.config.production.extended.ts'],
    []
  ]
}

/**
 * #121 阶段 3 后台任务（`plus_chat_bg` 整份快照的 mock）：两条在跑 + 一条已结束；标题 / agent / step 各带一条超长样例
 * （验证胶囊的省略号与弹层里的折行）。`mock/chat.ts` 只把它挂给 `MOCK_BLOCKS_SID`，其它会话没有后台任务。
 */
export const MOCK_BG: PlusChatBgTask[] = [
  {
    id: 'bg_1',
    agent: isEn ? 'Backend' : '后端',
    title: isEn ? 'Wire the background task capsule' : '接手机端后台任务胶囊',
    running: true,
    step: isEn ? 'Running the type check and waiting for the result' : '正在跑类型检查，等结果回来'
  },
  {
    id: 'bg_2',
    agent: isEn
      ? 'Extremely long agent name sample used to verify that the member name inside the background task sheet wraps on narrow screens without pushing the status and the stop button off screen'
      : '负责后台任务调度的超长成员名称样例用来验证胶囊弹层里的成员名在窄屏下能正常折行而不把状态和停止按钮挤出屏幕再补一些文字确保超过六十字',
    title: isEn
      ? 'Extremely long background task title sample used to verify that the title is truncated with an ellipsis on the capsule and wraps completely inside the sheet on narrow screens without horizontal overflow'
      : '超长后台任务标题样例用来验证胶囊里的标题在窄屏下被省略号截断而点开弹层后能完整折行显示不横向溢出容器再延长一些文字确保超过六十字阈值',
    running: true,
    step: isEn
      ? 'Extremely long step description sample used to verify that the step line is truncated on the capsule and wraps completely inside the sheet on narrow screens without being cut off'
      : '超长步骤说明样例用来验证胶囊副标题在窄屏下的省略以及弹层里步骤行的完整折行显示不被截断再延长一些文字确保超过六十字阈值方便走查'
  },
  {
    id: 'bg_3',
    agent: isEn ? 'Reviewer' : '审查',
    title: isEn ? 'Review the deliverable card' : '审查交付物卡',
    running: false
  }
]
