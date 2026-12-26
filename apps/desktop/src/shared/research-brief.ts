/**
 * 上下文简报（context brief）的结构化输出类型（#106 生成 / #100 校验共用）。
 *
 * 为什么放在 `shared/`：主进程的 `knowledge_brief` 工具生成它，`#100` 的写前拦截与
 * 引用溯源核验（provenance check）读同一份。两处各写一套字段名迟早漂移——校验器会去查一个
 * 生成器从不产出的字段，或者放过生成器新加却没校验的字段。
 *
 * 字段表以 #100 方案第 1 节为准（`notes/proposed/2026-12-20-anti-handroll-gates.md`），
 * #106 实施落点（`notes/proposed/2026-12-20-knowledge-module-impl.md` §5）定了一期哪些能填：
 *
 * | 字段 | 谁来填 |
 * | --- | --- |
 * | `reuse` / `compare` / `gaps` / `citations` / `pendingReview` | 生成器（路 1 / 路 2 / 路 3） |
 * | `rejected` / `selfBuild` / `outOfScope` / `acceptance` / `terms` / `restatement` / `externalAcceptance` / `clarifications` | 模型回填（生成器只检查非空，缺了记 `gaps`） |
 *
 * 纯类型文件：不 import 任何环境相关模块，四方可读。
 */

/** 简报分档：0 = 不检索直接做；1 = 只跑本地两路；2 = 需要联网调研（先出确认卡）。 */
export type BriefTier = 0 | 1 | 2

/**
 * 界面基线目录（改界面任务判定用，路径段匹配）：默认 `renderer` / `mobile`。
 * 唯一一份默认表：生成器（`research-brief.ts` 的 `pathsTouchUi`）与写前拦截
 * （`quality-guard.ts` 的 `isBaselinePath`）都从这里取，避免两处各写一份漂移；
 * 主进程侧可用 `config.json` 的 `antiHandroll.baselineDirs` 覆盖。
 */
export const DEFAULT_UI_BASELINE_DIRS: readonly string[] = ['renderer', 'mobile']

/** 一条可引用的来源（本地 `path:line` / 看板卡号 `#N` / 知识条目 id / 网址）。 */
export interface BriefReuseItem {
  /** 复用对象：仓内已有实现 / 基线做法 / 标准规范 / 成熟库，一句话。 */
  text: string
  /** 引用指针：`path:line` / `#N` / `k_xxx` / URL；没有引用时缺省，并由生成器记进 `gaps`。 */
  ref?: string
  /** 五级来源里的哪一级（仓内已有 / 基线 / 标准规范 / 成熟库）。 */
  kind?: 'repo' | 'baseline' | 'standard' | 'library'
}

/**
 * 基线对照里「要加什么」的一条（#100 校验用）。
 *
 * 为什么不只是字符串：改界面任务要求「基线没有的新增项须用户确认」——`inBaseline: false` 就是
 * 「基线（`baseline` 里的引用文件）里没有这一项」的显式标记，没被用户确认（`confirmed` 不是 true）
 * 时校验器与写前拦截都会拦下它。`inBaseline: true` = 基线里已有同类做法，无需确认。
 */
export interface BriefCompareAdd {
  text: string
  /** 基线里有没有同类做法（false = 新增项，须用户确认）。 */
  inBaseline: boolean
  /** 用户已确认要加（`inBaseline: false` 的项必须有它才能通过校验）。 */
  confirmed?: boolean
}

/** 基线对照（改界面时必填）：基线有什么 / 现状有什么 / 要加什么。 */
export interface BriefCompare {
  /** 基线有什么：每条带 `path:line` 引用。 */
  baseline: BriefReuseItem[]
  /** 现状有什么（模型回填）。 */
  current: string[]
  /** 要加什么（模型回填）；「基线没有」的项 `inBaseline: false`，须用户确认。 */
  add: BriefCompareAdd[]
  /**
   * 本机确实没有可对照的基线（本地检索零命中）时的显式声明。
   * 为真时校验器不再硬卡 `baseline` 非空（否则「改界面 + 无基线」是死路）；有基线时仍要求真实可核引用。
   */
  noBaseline?: boolean
}

/** 关键概念的业界叫法与出处（防自造词；reframe：给术语 + 用术语重写需求）。 */
export interface BriefTerm {
  /** 业界已有叫法（中文为主，英文原词括注）。 */
  term: string
  /**
   * 出处的文字说明（标准 / 文档 / 仓内既有命名）。不参与引用核验（要核验请用 `sourceRef`），
   * 但以「自造」开头视同 `coined`（按自造词处理：须本轮 `ask_user` 拍板，免 `sourceRef`）。
   */
  source?: string
  /** 是不是自造词（业界查不到通行叫法才允许造；`true` 时本轮须经 `ask_user` 让用户确认）。 */
  coined?: boolean
  /** 用一句话说清这个词是什么意思（reframe 四要素之一，full 档必填）。 */
  plain?: string
  /** 用户需求原话里被这个词命名的片段（reframe 四要素之一，full 档必填）。 */
  quote?: string
  /**
   * 业界出处引用（标准 / 文档 / 论文 / 仓内命名，须可核；full 档必填且过引用溯源核验）。
   * **自造词免**：`coined` 为真（或 `source` 以「自造」开头）时跳过必填与核验，改由全局 `askedThisTurn` 把住。
   */
  sourceRef?: string
  /** 用它之后能让 agent 去要什么（reframe 四要素之一，full 档必填）。 */
  askFor?: string
}

/** 澄清过的一处歧义（sharpen：需求有多种解法时先列 2–3 个再问，问过才准回填）。 */
export interface BriefClarification {
  /** 问用户的歧义点（如「这是改卡面还是详情页？」）。 */
  question: string
  /** 用户选定 / 采纳的做法。 */
  chosen: string
}

/**
 * 网络调研引用（引用白名单）：**只来自 `extract` 读过正文的 URL**。
 * 只 search 没 extract 的不进这里——搜索摘要不是证据。
 */
export interface BriefCitation {
  url: string
  /** 抓取时刻（毫秒时间戳）。 */
  fetchedAt: number
  /** 页面发布日期（原文有才带）。 */
  publishedDate?: string
  /** 页面标题（原文有才带）。 */
  title?: string
}

/**
 * 上下文简报（结构化输出）。
 *
 * 所有数组字段都**必有**（缺省给空数组，不写 `undefined`）：消费方（#100 校验器与模型）
 * 按必有写死长度，可选字段是放宽契约，会让「没有」和「没填」分不清。
 */
export interface ResearchBrief {
  tier: BriefTier
  /** 这次简报为哪个需求 / 问题出的（原样回带查询词）。 */
  query: string
  /** 生成时刻（毫秒时间戳）。 */
  generatedAt: number
  /** 仓内已有实现 / 基线做法 / 标准规范 / 成熟库，按五级顺序逐条填。 */
  reuse: BriefReuseItem[]
  /** 考虑过什么、为什么不选（≥1 条，模型回填）。 */
  rejected: string[]
  /** 基线对照（改界面时必填，即 `needsCompare` 判据命中时）。 */
  compare?: BriefCompare
  /** 自研理由：前四类为何都不行（有自研时必填，模型回填）。 */
  selfBuild: string
  /** 不做什么（非空，模型回填）。 */
  outOfScope: string[]
  /** 验收标准：正常 / 空 / 长 / 错 / 重复 / 并发 / 审美与操作便利（模型 + 卡上验收标准）。 */
  acceptance: string[]
  /** 用术语重写后的需求（reframe 收尾：把需求原话用上文术语改写；light / full 必填，模型回填；空串 = 还没填）。 */
  restatement: string
  /** 外部可验证的验收（sharpen：除你我之外什么能证明结果正确，如测试 / 命令 / 观察；light / full 必填；空数组 = 还没填）。 */
  externalAcceptance: string[]
  /** 澄清过的歧义（sharpen：有多解先列 2–3 个再 ask_user；非空时本轮须真问过用户；空数组 = 没歧义 / 还没填）。 */
  clarifications: BriefClarification[]
  /** 没查到、没解决的（三路缺口汇总 + 生成器发现缺字段时补记）。 */
  gaps: string[]
  /** 关键概念的业界叫法 + 出处（非空，模型回填）。 */
  terms: BriefTerm[]
  /** 网络调研引用（只来自 extract 读过的 URL，带 fetchedAt）。 */
  citations: BriefCitation[]
  /** 知识库里已过复审日（`reviewAt < now`）的条目标题，标「待复审」。 */
  pendingReview: string[]
}
