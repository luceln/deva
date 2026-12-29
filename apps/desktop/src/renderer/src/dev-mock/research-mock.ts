/**
 * #222 调研页签的 mock 数据：上下文简报（按会话）与调研文档（按路径）。
 *
 * 真实数据由 #180 的 `knowledge:briefs(sessionId)` / `knowledge:brief(sessionId, ts)` 现读现给；
 * 原型阶段这些假数据只在 `dev-mock/bridge.ts` 的 `knowledge` 命名空间里被读到，不落盘、不进 `board.json`。
 *
 * 自带边界样例（走查时不用临时注入）：
 *  - 超长 query / restatement / 各项要点（中文 ≥60 字）
 *  - 来源 12 条（>10 → 限高内部滚动）、超长标题、无空格长 URL、非法协议与本地路径各一条
 *  - 旧简报的来源没有 `readDepth`（缺字段不标不猜）
 *  - 一份指针指向已不存在的简报（`sess_preview_gone`），一份文档 `exists: false`
 */
import type { BriefCitation, BriefTerm, ResearchBrief } from '../../../shared/research-brief'

export interface MockBriefCitation extends BriefCitation {
  /** #180 才会给 `BriefCitation` 加的可选字段；旧简报没有它。 */
  readDepth?: 'full' | 'snippet'
}

export interface MockBrief extends Omit<ResearchBrief, 'citations'> {
  citations: MockBriefCitation[]
}

export interface MockBriefRecord {
  sessionId: string
  ts: string
  query: string
  tier: 0 | 1 | 2
  generatedAt: number
  brief: MockBrief
}

export interface MockResearchDoc {
  path: string
  name: string
  updatedAt: number
  exists: boolean
  content: string
}

const H = 3600000
const D = 86400000
const NOW = Date.now()

/** 长标题（中文 100 字左右）：来源行按标题截断，悬停给全 URL。 */
const LONG_CITE_TITLE =
  '看板卡详情「调研」页签边界状态走查记录：来源超过十条时限高内部滚动、长链接用标题截断并悬停给出全地址、无效协议不渲染成链接、文档文件丢失时只让单条显示「文件已不在了」而不让整页报错。'

/** 无空格长 URL（120 字符）：整行是外链，长串在标题里截断。 */
const LONG_URL =
  'https://example.com/qa/research-tab/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/tabs-boundary-states'

const T1: MockBrief = {
  tier: 2,
  query:
    '看板卡详情要不要新增「调研」页签：上下文简报与调研文档按什么顺序展示，旧简报缺 readDepth 字段怎么标，来源超过十条怎么限高滚动，文档文件丢失时怎么只让单条提示而不整页报错',
  generatedAt: NOW - H * 2,
  reuse: [
    { text: '页签外壳复用 BoardCardTabs 的固定页签与 .bd__dtabs 滚动容器', ref: 'redesign/BoardCardTabs.tsx:1', kind: 'repo' }
  ],
  rejected: [
    '不新建 board_research 工具：写入通道只扩 board_update 的可选 research 参数，少一个工具就少一套校验与文档，调研指针和决策、提交一样是卡上的字段，跟着同一次 board_update 写最自然。',
    '不复用旧的 artifacts 字段：那个字段装的是产物文件，和调研简报不是一回事，硬塞会让两套语义互相污染，旧字段继续留给产物。'
  ],
  selfBuild: '',
  outOfScope: [
    '不在渲染层放调研指针的编辑入口：写入通道只扩 board_update 的可选参数（主进程侧另派），这一页只看不写，免得同一份数据出现两条写入路径、校验与权限各管一半。',
    '不改 shared/board-protocol.ts 的字段定义，原型阶段卡上的 research 由 mock 提供。'
  ],
  acceptance: [
    '调研页签在「概览」与「决策」之间，归类卡与需求卡同位置',
    '来源超过 10 条时限高约 320px 内部滚动，底部给「共 N 条」',
    '文件不在了的单条显示「文件已不在了」，不整页报错'
  ],
  restatement:
    '把上下文简报与调研文档收进看板卡详情的「调研」页签：默认展示需求重述、否掉的方案、不做什么与没查到的缺口，来源列表限高内部滚动，文档可应用内只读预览，计数为 0 时不显示数字，旧简报缺字段不标不猜。',
  externalAcceptance: [
    '运行 check-board-research.cjs，全部断言 PASS：页签位置在概览与决策之间、计数为 0 不显数字、来源超过十条时列表限高内部滚动且页面总高不变、文件丢失只让单条显示「文件已不在了」',
    '预览里点开 #7 与 #99 两张卡，逐条核对边界状态'
  ],
  clarifications: [{ question: '页签计数算简报份数还是含文档？', chosen: '算这个页签里能点开的东西：简报份数 + 文档份数，0 不显示数字' }],
  gaps: [
    '#180 的 knowledge:briefs / knowledge:brief 通道当前 preload 里还没有，原型阶段只有 mock 假桥顶着，真机要等那条只读通道落地之后才读得到简报正文与文档内容，这条缺口不补的话这一页就一直是空态。',
    'BriefCitation 的 readDepth 字段还没加，旧简报缺这个字段时不标注、也不猜它读到哪一层。'
  ],
  terms: [
    {
      term: '上下文简报（context brief）',
      plain: '按需检索本地与网络资料后生成的结构化调研结果，包含需求重述、否掉的方案、不做什么、没查到的缺口与来源列表，默认只展示四项要点、其余折叠进详情。',
      source: '仓内既有命名 shared/research-brief.ts',
      sourceRef: 'apps/desktop/src/shared/research-brief.ts:201'
    },
    {
      term: '来源列表（citations）',
      plain: '只收录真正抓过正文的 URL，搜索摘要不算证据。',
      source: '仓内既有命名',
      sourceRef: 'apps/desktop/src/shared/research-brief.ts:185'
    }
  ] satisfies BriefTerm[],
  citations: [
    {
      url: 'https://www.w3.org/WAI/ARIA/apg/patterns/tabs/',
      title: 'Tabs Pattern — WAI-ARIA Authoring Practices Guide',
      publishedDate: '2024-11-19',
      fetchedAt: NOW - H * 3,
      readDepth: 'full'
    },
    { url: 'https://www.w3.org/TR/html-aria/', title: 'ARIA in HTML', publishedDate: '2025-01-23', fetchedAt: NOW - H * 3, readDepth: 'full' },
    { url: 'https://m3.material.io/components/tabs/overview', title: 'Tabs — Material Design 3', publishedDate: '2024-06-12', fetchedAt: NOW - H * 4, readDepth: 'snippet' },
    { url: 'https://ant.design/components/tabs', title: 'Tabs 标签页 — Ant Design', fetchedAt: NOW - H * 4, readDepth: 'full' },
    { url: 'https://carbondesignsystem.com/components/tabs/usage/', title: 'Tabs — Carbon Design System', publishedDate: '2024-03-08', fetchedAt: NOW - H * 4, readDepth: 'snippet' },
    { url: 'https://atlassian.design/components/tabs/usage', title: 'Tabs — Atlassian Design System', fetchedAt: NOW - H * 5, readDepth: 'full' },
    {
      url: 'https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Roles/tabpanel_role',
      title: 'ARIA: tabpanel role — MDN',
      publishedDate: '2025-03-06',
      fetchedAt: NOW - H * 5,
      readDepth: 'full'
    },
    { url: LONG_URL, title: LONG_CITE_TITLE, publishedDate: '2025-02-14', fetchedAt: NOW - H * 6, readDepth: 'snippet' },
    { url: 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/a', title: '<a>: The Anchor element — MDN', publishedDate: '2025-04-02', fetchedAt: NOW - H * 6, readDepth: 'full' },
    { url: 'https://developer.mozilla.org/en-US/docs/Web/CSS/scrollbar-gutter', title: 'scrollbar-gutter — MDN', fetchedAt: NOW - H * 6, readDepth: 'snippet' },
    /* 非法协议与本地路径各一条：界面只当纯文本，不渲染成外链。 */
    { url: 'file:///C:/Users/preview-user/notes/research-notes.md', title: '本地路径（file 协议，不渲染成外链）', fetchedAt: NOW - H * 7, readDepth: 'full' },
    { url: 'E:\\deva\\notes\\research\\2026-12-28-tabs.md', title: '本地路径（反斜杠，不渲染成外链）', fetchedAt: NOW - H * 7 }
  ],
  pendingReview: []
}

const T0: MockBrief = {
  tier: 1,
  query: '页签计数为 0 时显不显示数字',
  generatedAt: NOW - D * 8,
  reuse: [],
  rejected: ['给 0 也显示数字：页签宽度会随数据跳动，用户每次开卡都要重新找「评论」在哪。'],
  selfBuild: '',
  outOfScope: ['不按数据显隐页签。'],
  acceptance: ['计数为 0 不显示数字，页签仍在'],
  restatement: '页签计数只在大于 0 时显示，页签本身始终保留，点进去给空态。',
  externalAcceptance: [],
  clarifications: [],
  gaps: [],
  terms: [],
  /* 旧简报：来源没有 readDepth，界面不标注、不猜。 */
  citations: [
    { url: 'https://www.w3.org/TR/wai-aria-1.2/', title: 'WAI-ARIA 1.2 — tablist role', fetchedAt: NOW - D * 8 },
    { url: 'https://design-system.service.gov.uk/components/tabs/', title: 'Tabs — GOV.UK Design System', fetchedAt: NOW - D * 8 }
  ],
  pendingReview: []
}

const T2: MockBrief = {
  tier: 1,
  query: '导入面板失败原因分三列时，要不要保留整批重试',
  generatedAt: NOW - D,
  reuse: [{ text: '复用导入面板现有失败列表', ref: 'src/renderer/importer.tsx:120', kind: 'repo' }],
  rejected: ['失败原因合并成一列：三列能一眼看出是密钥、磁盘还是格式问题，合并后又要逐条读。'],
  selfBuild: '',
  outOfScope: ['不改导入流程本身。'],
  acceptance: ['三列各自可折叠，空列保留标题'],
  restatement: '导入失败按密钥、磁盘、格式三类分三列展示，每列各自折叠。',
  externalAcceptance: [],
  clarifications: [],
  gaps: ['没有拿到旧版导入面板的截图，只能按代码里的字段推列名。'],
  terms: [],
  citations: [
    { url: 'https://developer.mozilla.org/en-US/docs/Web/HTML/Element/details', title: '<details>: The Details disclosure element — MDN', publishedDate: '2025-01-09', fetchedAt: NOW - D, readDepth: 'full' }
  ],
  pendingReview: []
}

/** 简报记录：key 是 sessionId（`briefs(sessionId)` 按它查）。 */
export const RESEARCH_BRIEFS: Record<string, MockBriefRecord[]> = {
  sess_preview_1: [
    { sessionId: 'sess_preview_1', ts: '2026-12-28T09-30-00Z', query: T1.query, tier: T1.tier, generatedAt: T1.generatedAt, brief: T1 },
    { sessionId: 'sess_preview_1', ts: '2026-12-20T14-05-00Z', query: T0.query, tier: T0.tier, generatedAt: T0.generatedAt, brief: T0 }
  ],
  sess_preview_2: [{ sessionId: 'sess_preview_2', ts: '2026-12-27T16-20-00Z', query: T2.query, tier: T2.tier, generatedAt: T2.generatedAt, brief: T2 }]
}

const DOC_LONG_NAME = 'board-research-tab-boundary-states-walkthrough-report-2026-12-28-abcdef0123456789.md'

/** 调研文档：key 是路径（卡上的 `{kind:'doc', path}` 按它查）。 */
export const RESEARCH_DOCS: Record<string, MockResearchDoc> = {
  'E:\\deva\\docs\\research\\2026-12-28-board-research-tab-notes.md': {
    path: 'E:\\deva\\docs\\research\\2026-12-28-board-research-tab-notes.md',
    name: '2026-12-28-board-research-tab-notes.md',
    updatedAt: NOW - D,
    exists: true,
    content: [
      '# 调研页签走查记录',
      '',
      '默认展示四项：需求重述、否掉的方案、不做什么、没查到的缺口；术语、验收标准、外部验收与澄清过的歧义折叠进「展开详情」。',
      '',
      '来源列表超过十条时限高约 320px 内部滚动，底部写「共 N 条」；长链接按标题截断，悬停显示完整地址；无效协议与本地路径只当纯文本。'
    ].join('\n')
  },
  'E:\\deva\\docs\\research\\2026-12-10-removed-brief-notes.md': {
    path: 'E:\\deva\\docs\\research\\2026-12-10-removed-brief-notes.md',
    name: '2026-12-10-removed-brief-notes.md',
    updatedAt: NOW - D * 19,
    exists: false,
    content: ''
  },
  [`E:\\deva\\docs\\research\\${DOC_LONG_NAME}`]: {
    path: `E:\\deva\\docs\\research\\${DOC_LONG_NAME}`,
    name: DOC_LONG_NAME,
    updatedAt: NOW - H * 6,
    exists: true,
    content: '长文件名文档：文件名本身超过 40 个字符，用来验文档行的文件名截断与悬停给全路径。'
  }
}

/** 按会话取简报摘要（`knowledge.briefs(sessionId)`）。 */
export function mockBriefSummaries(sessionId: string): Array<Omit<MockBriefRecord, 'brief'>> {
  return (RESEARCH_BRIEFS[sessionId] ?? []).map(({ brief: _b, ...rest }) => rest)
}

/** 按会话 + ts 取简报正文（`knowledge.brief(sessionId, ts)`）。 */
export function mockBrief(sessionId: string, ts: string): MockBrief | null {
  const hit = (RESEARCH_BRIEFS[sessionId] ?? []).find((r) => r.ts === ts)
  return hit ? hit.brief : null
}

/** 按路径取文档（`knowledge.doc(path)`）；不存在的路径返回 null（由界面按「文件已不在了」处理）。 */
export function mockDoc(path: string): MockResearchDoc | null {
  return RESEARCH_DOCS[path] ?? null
}
