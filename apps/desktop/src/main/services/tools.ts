import { app } from 'electron'
import { describeNetError, httpFetch } from '../http'
import { existsSync, promises as fs, type Dirent } from 'fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'path'
import ignore, { type Ignore } from 'ignore'
import { EXEC_CAPTURE_BYTES, execCapture } from './proc-exec'
import { spillLongOutput } from './tool-results'
import { skillsDir, upsertSkill } from './skills'
import type { MemoryAccess } from './memory'
import { MEMORY_TOOL_SPECS, memoryDeleteTool, memoryReadTool, memoryWriteTool } from './memory-tools'
import { APP_UA_PREFIX } from '../../shared/brand'
import { upsertServer, type McpValue } from './mcp-config'
import {
  MAX_IMAGE_SOURCE_BYTES,
  formatBytes,
  prepareImage,
  sniffImageMime,
  type ImageMime
} from './image-read'
import type { ImagePart, ListingRecord, ToolSpec } from '../providers/types'
import { BROWSER_BRIEF, BROWSER_GUIDE, browserToolSpec, runBrowserTool, type MemberHandoff } from './browser'
import { builtinCategory, EDIT_TOOLS } from './tool-catalog'
import {
  addComment,
  addCommit,
  addDecision,
  addMilestone,
  allCards,
  cache,
  canResolveCommit,
  milestoneReminders,
  BOARD_GUIDE,
  aggregateParentAction,
  assignChild,
  childrenSignature,
  closeoutGate,
  createCard,
  createProject,
  DEFAULT_PROJECT_ID,
  draftMoveBlocked,
  draftMoveMessage,
  getCard,
  getProject,
  isClosed,
  isDiscarded,
  listCards,
  listDecisionsByScope,
  listProjects,
  moveCardToProject,
  projectOfFocusRoot,
  readBoardSettings,
  runVerification,
  runVerifications,
  type BoardVerificationInput,
  setChildShelved,
  setChildState,
  setCardType,
  setColumn,
  setColumnWithNote,
  columnMilestoneStage,
  setCommentResolved,
  shouldPromptParent,
  updateCard,
  recordGaps,
  blockStates,
  STALE_DAYS,
  type BlockState,
  type BoardClaimSource,
  type RecordGap
} from './board'
import { resolveCommitChecked } from './board-commits'
import { matchVerification } from './board-verify'
import { advanceCard } from './board-advance'
/* ACCEPTANCE_RULE（验收口径：三自检 + 指认验证方式）的措辞唯一定义在 shared/board-gates.ts，
   推进门的拒绝文案也用它，所以放 shared；这里只引用，别再另抄一份。 */
import {
  acceptanceItems,
  closeoutGateExempt,
  closeoutItemGaps,
  criterionNeedsReview,
  evaluateAdvance,
  formatAdvanceBlockReport,
  ACCEPTANCE_RULE
} from './board-gates'
import {
  cardDigestForGate,
  closeoutTestGap,
  ensureTestCheck,
  formatTestCheckLine,
  normalizeTestTimeoutMs,
  setTestCommand
} from './board-checks'
import { assertBoardTarget, effectiveProjectId, targetRetryHint } from './board-target'
import { noCardContent as boardNoCardContent, noCardSeqContent } from './board-nocard'
import { createCorrectionProposal, type CorrectionRecordRef } from './board-correction'
import { captureCommit } from './board-commit-capture' // [二开] run_command 里的 git commit 自动留痕
import { featureProgress, addFeature, setFeatureStatus, setFeatureText, removeFeature } from './board-features'
import { ensurePreview, previewKindLabel, previewKindOfSource } from './previews'
import { computeReleaseSummary } from './release-summary'
import {
  classifyMove,
  fillAdvanceSeed,
  seedForCloseout,
  seedForCreate,
  seedForDecision,
  seedForDraft,
  seedForKnowledge,
  seedForResearch,
  sessionTitleOf
} from './req-proposal'
import {
  KNOWLEDGE_TOP_K,
  findKnowledgeByPointer,
  findKnowledgeDup,
  getKnowledge,
  knowledgeEnabled,
  readKnowledge,
  recordKnowledgeHits,
  searchKnowledge,
  validateKnowledgeInput,
  type KnowledgeItem
} from './knowledge'
import { searchLocal, searchProjectDocs } from './knowledge-local'
import { getStockByPointer, searchStock } from './knowledge-stock'
import {
  DEFAULT_RESEARCH_ROUNDS,
  blankBrief,
  buildBrief,
  loadLatestBrief,
  pathsTouchUi,
  resolveBriefRoot,
  runNetworkResearch,
  saveBrief
} from './research-brief'
import { countSessionRework, parseRepeatCount, resolveRepeatCount } from './rework-signal'
import { REWORK_RESEARCH_AT } from '../../shared/limits'
import { normalizeNetworkQuery } from './network-research-gate'
import type {
  BriefCitation,
  BriefClarification,
  BriefCompareAdd,
  BriefReuseItem,
  BriefTerm,
  ResearchBrief
} from '../../shared/research-brief'
import { formatBriefIssues, validateBrief } from './brief-validate'
import { getProvenance, noteBriefRefs } from './brief-provenance'
import {
  GIT_COMMIT_RE,
  gateOpts,
  guardReworkCount,
  noteBriefValidated,
  readModelTrust,
  scoreTrust,
  setGuardParentResolver,
  setGuardReworkResolver,
  setGuardTaskIdResolver,
  wasAsked
} from './quality-guard'
import { claimedCardIdForSession } from './board-store'
import { findDuplicateCard } from './board-dup'
import { getSession } from './chat-store'
import { GROUP_DISPATCH_TOOL, planGroupDispatch, type GroupRoute } from './team-worktree'
import { GROUP_MERGE_TOOL, planGroupMerge } from './group-merge'
import { enqueueNotice } from './background-tasks'
import { resolveDefaultModel, resolveModelRefOrNull } from './model-resolve'
import {
  BOARD_COLUMN_LABEL,
  BOARD_COLUMN_ORDER,
  closeoutItems,
  effectiveCardType,
  isBlockingComment
} from '../../shared/board-protocol'
import type {
  BoardAcceptanceInput,
  BoardCaller,
  BoardCard,
  BoardCloseout,
  BoardDecision,
  BoardFeaturePoint,
  BoardWriteResult,
  BoardTargetSnapshot
} from '../../shared/board-protocol'
import { CHAT_GROUP_ROUTES } from '../../shared/chat-protocol'
import type { ChatModelConfig, KnowledgeSourceRef, ReqProposalSeed } from '../../shared/chat-protocol'
import { baseDir } from './role-home'
import { deferTool, registerResidentUsage } from './tool-search'
import { OFFICE_EXT, officeText } from './office-text'

/*
 * #131 缺陷 B（桶键一致）：`quality-guard` 的状态按任务批次（`taskId` = 会话认领的看板卡 id）分桶，
 * 写门（`agent-loop.ts`）与这里的 `knowledge_brief`（`noteBriefValidated` / `wasAsked`）必须落同一个桶。
 * 来源只注入一次（本模块是 `knowledge_brief` 与写门共同依赖的那一层），`quality-guard` 自己不 import 板库（成环）。
 */
setGuardTaskIdResolver(claimedCardIdForSession)

/**
 * #130 C（返工信号）：把「本会话当前任务（认领卡）近期的返工次数」注入给 quality-guard 的信任分。
 *
 * **只算近 7 天内、且未被后续重验通过覆盖的返工**（#130 修正：原来按认领卡终身累计，卡一旧就永远扣分）：
 *  - 验收失败：`verifications` 里最近一次结果（`v.result === 'fail'`）或 `history` 里每条 fail，时间取
 *    `createdAt` / `at`；同一用例（同一个 `v`）在 `history` 里有**晚于该次 fail 的通过**（`result === 'pass'`）
 *    → 已被重验覆盖，不再计；`v.result === 'pass'` 且 `history` 无更晚的 fail → 不计。
 *  - 系统回滚：`comments` 里 `systemNote === 'rollback'` 且时间在窗口内；同一张卡在回滚**之后**又有通过记录
 *    （任一 verification 的 `result === 'pass'` 且时间晚于该 rollback）→ 视为已处理，不计。
 * 封顶 3（每项 -10，即最多 -30）。取不到（无认领卡 / 无卡 / 抛错）一律按 0。
 */
const REWORK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/** 一条记录的时间戳：数字原样，ISO 字符串转毫秒，取不到按 0（老记录当最旧）。 */
function timeOf(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v)
    if (Number.isFinite(t)) return t
  }
  return 0
}

function guardReworkForSession(sessionId: string): number {
  try {
    const cardId = claimedCardIdForSession(sessionId)
    if (!cardId) return 0
    const card = getCard(cardId)
    if (!card) return 0
    const now = Date.now()
    const since = now - REWORK_WINDOW_MS
    const inWindow = (t: number): boolean => t > 0 && t >= since && t <= now
    let n = 0
    let lastPassAt = 0
    for (const v of card.verifications ?? []) {
      const runs = (v.history ?? []).map((h) => ({ result: h.result, at: timeOf(h.at) }))
      /* 当前结果也看成一条运行记录（时间为 createdAt），与 history 合并后按时间排序。 */
      const all = [...runs, { result: v.result, at: timeOf(v.createdAt) }].sort((a, b) => a.at - b.at)
      for (let i = 0; i < all.length; i++) {
        const r = all[i]
        if (r.result === 'pass' && r.at > lastPassAt) lastPassAt = r.at
        if (r.result !== 'fail') continue
        if (!inWindow(r.at)) continue
        /* 后续（时间更晚）有通过 → 这次 fail 已被重验通过覆盖，不再扣分。 */
        const covered = all.slice(i + 1).some((x) => x.result === 'pass' && x.at >= r.at)
        if (!covered) n++
      }
    }
    for (const c of card.comments ?? []) {
      if (c.systemNote !== 'rollback') continue
      const at = timeOf((c as { createdAt?: unknown }).createdAt)
      if (!inWindow(at)) continue
      /* 回滚之后已有通过记录 → 视为已处理，不计。 */
      if (lastPassAt > at) continue
      n++
    }
    return Math.min(3, n)
  } catch {
    return 0
  }
}

setGuardReworkResolver(guardReworkForSession)

/*
 * #133：把「成员会话的父会话 id」注入给 quality-guard 的成员继承令牌判定。
 * 与 taskId / 返工解析器同样用注入（`quality-guard` 直接 import `chat-store` 会成环）。
 */
setGuardParentResolver((sessionId: string) => getSession(sessionId)?.parentId)

/**
 * Agent 工具集。工具名遵循 ^[a-zA-Z0-9_-]{1,64}$（各家 API 均不允许点号），
 * 故用 read_file / list_dir / glob / grep / write_file / edit_file / web_fetch。
 * 文件类路径经 fs-guard 校验，严禁越出受信根；搜索类遍历默认跳过 node_modules/.git 等噪音目录。
 * web_fetch 是唯一的网络工具：仅 http/https、带超时与大小上限、HTML 自动转纯文本。
 */

/**
 * #57 目标卡快照参数（写工具共用的 schema 片段，校验见 `board-target.ts` 的 `assertBoardTarget`）。
 *
 * 把 `board_get` 读到的身份字段原样带回来，服务层逐项比对后才写入——这是「拿 A 卡的结论写到 B 卡」
 * 与「拿旧快照覆盖别人刚改的卡」的硬门。**必填的硬门，没有宽松路径**：`tools.ts` 的
 * `guardBoardTarget` 对缺项 / 半快照一律按 invalid-target 拒绝（顶层卡 `parentId` 传 null，
 * 但键必须在）；服务层 `assertBoardTarget` 再逐项比对（写错卡 → invalid-target；卡被改过 → stale）。
 */
const BOARD_TARGET_PROP = {
  type: 'object',
  description:
    '目标卡快照（防误挂，**必填且五项齐全**）：把 board_get 里的 cardId / projectId / cardType / parentId / revision 原样带回来。' +
    '顶层卡的 parentId 传 null。服务层逐项比对，不符就拒绝（写错卡 → invalid-target；卡已被改动 → stale，' +
    '回执会直接给出最新 target，可直接用它重试；要据最新内容判断再 board_get）。' +
    '**不许只给 cardId**：缺任何一项都按 invalid-target 拒绝，因为「只给 id」挡不住把内容挂到错的卡上。',
  properties: {
    cardId: { type: 'string', description: '目标卡 id（与工具入参 cardId 一致）。' },
    projectId: { type: 'string', description: '读卡时看到的所属项目 id。' },
    cardType: { type: 'string', enum: ['category', 'item'], description: '读卡时看到的有效类型。' },
    parentId: { type: ['string', 'null'], description: '读卡时看到的归类 id；顶层卡传 null。' },
    revision: { type: 'number', description: '读卡时看到的 revision；卡被别人改过就对不上（stale）。' }
  },
  required: ['cardId', 'projectId', 'cardType', 'parentId', 'revision']
}

/**
 * 写卡描述的固定小标题口径（#208 功能点 3）：`board_create` 与 `board_update` 共用同一份，措辞只有这一处。
 * 三个小标题固定：事实源 / 不做什么 / 约束与禁止项——各一句说清它管什么，别在描述里另起一套模板。
 */
const CARD_DESC_HEADINGS_RULE =
  '**写卡描述用三个固定小标题**：\n' +
  '· **事实源**：只写「以哪个文件 / 哪条命令为准」，阈值、文案、枚举不要抄进正文（抄了必然过期）；\n' +
  '· **不做什么**：写清这次不做的边界（缺了它，后面容易自作主张加功能）；\n' +
  '· **约束与禁止项**：写清硬约束与禁止做法；查不到就列进待确认，不许猜默认值。'

/** 完整定义。工具表用的是下面的 toolSpecs：按需加载的几个换成一句话描述 + 参数骨架。 */
const fullToolSpecs: ToolSpec[] = [
  {
    name: 'read_file',
    description:
      '读取工作区内一个文本文件，返回带行号的内容（便于定位与后续精确编辑）。默认从第 1 行起最多读 2000 行，超过 2000 字符的行会被截断；可用 offset（起始行，1 起）/ limit（行数）分段读取大文件，已知目标位置时建议只读相关片段。单次返回内容过大会报错，届时请缩小范围或先用 grep 定位。path 可相对当前工作目录或绝对。注意：用 edit_file 时 old_string 应为「去掉行号前缀」的原文。也可读取图片（png / jpg / gif / webp）：图片会随结果直接附给你查看（过大时自动缩放），offset / limit 对图片无效。Word / Excel / PowerPoint 文件（.docx / .xlsx / .pptx）返回从中提取的纯文字（不含格式与图片），同样带行号、可分段读取，但不能用 edit_file 修改。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对当前工作目录或绝对路径' },
        offset: { type: 'integer', description: '起始行号（1 起，含）。默认从第 1 行。' },
        limit: { type: 'integer', description: '读取行数。默认 2000 行。' }
      },
      required: ['path']
    }
  },
  {
    name: 'list_dir',
    description: '列出工作区内某个目录的直接子项（目录在前）。用于探索项目结构。不传 path 时默认列当前工作目录。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目录路径，相对当前工作目录或绝对路径。省略则默认当前工作目录。' }
      }
    }
  },
  {
    name: 'glob',
    description:
      '按 glob 模式匹配工作区内的文件路径（支持 ** 任意层级、* 单层任意、? 单字符、{a,b} 分支，如 **/*.ts、src/**/*.{ts,tsx}），按最近修改时间倒序返回。默认忽略 node_modules/.git/dist 等目录。用于按名字/类型快速定位文件。',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'glob 模式，如 **/*.ts、src/**/*.{ts,tsx}' },
        path: { type: 'string', description: '搜索根目录，相对当前工作目录或绝对路径。默认当前工作目录。' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'grep',
    description:
      '在工作区内按正则搜索文件内容，返回匹配行（格式 路径:行号: 内容）。可选 glob 限定文件范围（如 *.ts）、ignore_case 忽略大小写。默认忽略 node_modules/.git/dist 等目录及 .gitignore 忽略的文件（path 直接指向被忽略的目录时照常搜索），跳过二进制与超大文件。用于快速定位代码。',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: {
          type: 'string',
          description: '正则表达式（JavaScript 语法，支持 \\p{…}）。搜字面量时转义元字符，如 foo\\(；非法正则会退化为纯文本搜索。'
        },
        path: { type: 'string', description: '搜索根目录，相对当前工作目录或绝对路径。默认当前工作目录。' },
        glob: {
          type: 'string',
          description: '仅搜索匹配该 glob 的文件。不含 / 时只匹配文件名（*.ts 匹配任意层级的 .ts）；含 / 时匹配相对路径（如 src/**/*.tsx）。可选。'
        },
        ignore_case: { type: 'boolean', description: '忽略大小写。默认 false。' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'web_fetch',
    description:
      '获取一个网页 / HTTP(S) 资源并转为可读文本：HTML 自动去标签、解码实体、保留正文；JSON / 纯文本原样返回。用于查在线文档、读网页、取 API 响应。仅支持 http/https，有超时与大小上限；正文超过 100000 字符时完整内容存到文件，只返回开头、结尾与文件路径。内容靠 JS 渲染、要登录或要交互的网页用 browser。',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '要获取的完整 URL（以 http:// 或 https:// 开头）' }
      },
      required: ['url']
    }
  },
  browserToolSpec,
  {
    name: 'write_file',
    description:
      '把内容写入文件（覆盖式，不存在则创建；父目录不存在会自动创建）。多用于新建文件；改动既有文件请优先用 edit_file。单次写入内容较多（约 300 行以上）时请分段：先写入开头一部分，再用 append: true 分次追加其余部分——单次回复有输出长度上限，一次写太多会被截断、整次调用作废。任意位置均可直接写入、无需授权。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对当前工作目录或绝对路径' },
        content: { type: 'string', description: '要写入的文本内容（覆盖时为完整内容，追加时为本段内容）' },
        append: {
          type: 'boolean',
          description: '为 true 时把 content 追加到文件末尾（不存在则创建），用于分段写入大文件。默认 false（覆盖）。'
        }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'edit_file',
    description:
      '对工作区内「已存在」的文件做精确替换：把 old_string 匹配到的片段替换为 new_string。默认要求 old_string 在文件中唯一出现（否则报错——请多带上下文使其唯一）；replace_all=true 时替换所有匹配。这是修改代码的首选（优于覆盖式 write_file）。无需授权，直接调用即可。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件路径，相对当前工作目录或绝对路径' },
        old_string: {
          type: 'string',
          description: '要被替换的原文（需与文件内容逐字符一致，含缩进/换行；去掉 read_file 的行号前缀）'
        },
        new_string: { type: 'string', description: '替换后的新内容' },
        replace_all: {
          type: 'boolean',
          description: '替换所有匹配（默认 false，仅当 old_string 唯一时替换）'
        }
      },
      required: ['path', 'old_string', 'new_string']
    }
  },
  {
    name: 'present_files',
    description:
      '把本次任务产出的成品文件交付给用户：用户会看到一张交付卡，可直接查看缩略图、用默认应用打开或在文件夹中定位。交付卡在本轮回复结束后才显示，位于回复末尾（你最后一段文字之后），与调用时机无关。适用：生成的网页、文档、表格、演示稿、图片、音视频、数据导出等需要用户查看或使用的成品。不适用：中间产物、临时脚本，以及只是修改项目源码的编程任务。在文件全部写好后调用一次（调用时会核对文件是否存在），列出全部成品（最多 20 个）；网站等多文件产物只交付入口文件（如 index.html）。交付路径以 out/mobile-preview/index.html 或 out/pc-preview/index.html 结尾时会自动登记为原型预览（手机视口 / PC 视口），详见 prototype-preview 技能。调用后照常用文字简要说明交付了什么，无需逐个列出文件路径。',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: '成品文件路径列表：绝对路径，或相对当前工作目录的路径。'
        }
      },
      required: ['paths']
    }
  },
  {
    name: 'run_command',
    description:
      '执行一条 shell 命令并返回标准输出/错误与退出码（非交互、一次性）。用于构建、测试、git、脚本等。' +
      '查找文件、搜索内容、阅读文件请用专用工具 glob / grep / read_file / list_dir，不要用 find、grep、cat、ls、head 之类的 shell 命令代替。' +
      '修改文件请用 edit_file，写文件请用 write_file，不要用 sed、awk、echo 重定向代替；除非用户明确要求，或已确认专用工具做不到。专用工具的改动用户能直接看到，也能用检查点回滚。' +
      (process.platform === 'win32'
        ? '命令在 bash 中运行（优先使用 Git Bash，请写 POSIX/bash 命令；若本机未装 Git Bash 则回落到 cmd.exe，此时请改用 Windows 命令）。'
        : '命令在 bash/sh 中运行，请写 POSIX/bash 命令。') +
      '工作目录：已挂载工作区时为项目根，未挂载时为当前角色的默认工作区（需要别处执行请在命令里用绝对路径或自行 cd）。非交互运行（已禁用分页器/凭据提示/颜色，避免卡住）；默认超时 600000ms（可用 timeout 调整，最长 1800000ms）；输出超过 30000 字符时完整内容存到文件，只返回开头、结尾与文件路径。命令不受任何限制、直接执行，破坏性操作（删除、覆盖、强推等）请先确认目标无误。请勿运行交互式或长驻命令（如 dev server、vim、npm init——需交互请让用户改用终端面板），否则会阻塞到超时后被强制结束。',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的完整命令（可含参数）。' },
        description: {
          type: 'string',
          description: '对该命令用途的简短说明（可选，用于界面展示）。'
        },
        timeout: {
          type: 'integer',
          description: '超时毫秒数（可选，默认 600000，最长 1800000）。'
        }
      },
      required: ['command']
    }
  },
  {
    name: 'ask_user',
    description:
      '向用户提出一个或多个问题并等待其作答——仅在卡住时使用：需求有歧义、存在多个各有取舍的可行方案需用户抉择、或缺少无法合理默认的关键信息，且用户的回答会改变你接下来的做法。' +
      '能自己查证的事实（读文件、跑只读命令即可确认的）不要问；有合理默认的选择也不要问——选最合理的一项直接做，并在回复里说明你的选择。' +
      '可一次问多个相关问题，用户会在同一张卡片里一次性回答全部（避免来回多轮打断）。' +
      '卡片只显示问题和选项，看不到你没写出来的内容：问题若针对草案、方案、改动清单等，先在回复正文里把内容完整写出来，再调用本工具。' +
      '每个问题可给候选项（单选或多选，由 multiSelect 决定）；界面每题都已内置「自己输入」入口（用户点选后才出现输入框），因此不要在 options 里再加「自己输入 / 自定义 / 其他 / 手动输入 / Other」之类的兜底项——那会与内置入口重复。options 只列具体、有意义的选择。' +
      '尽量给具体候选项而非留空让用户干打字：候选项应覆盖常见取舍。若你有倾向，把推荐项放在 options 第一个并在其 label 末尾标注「（推荐）」，界面会高亮它，用户一键即可采纳。' +
      '对「缺了也能用合理默认继续」的澄清题，把该题的 required 设为 false——用户可留空跳过，工具会回灌「未作答」，你据此用合理默认继续、勿再追问同一件事。默认 required 为 true（必答）。' +
      '工具会返回用户对每个问题的最终选择/输入，你据此继续。' +
      '注意：这是「征求决策/澄清」——写入与执行本就无需授权，切勿用本工具去问「是否允许写入/执行」。',
    inputSchema: {
      type: 'object',
      properties: {
        questions: {
          type: 'array',
          description:
            '要问用户的问题列表（按序竖排展示）。通常一个；仅当多个问题彼此相关、适合一次性作答时才给多个，别硬凑。',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: '问题文本（简洁、单一）。' },
              multiSelect: {
                type: 'boolean',
                description: '该问题是否允许多选（默认 false=单选）。选「可勾选的多个特性/项」时设为 true。'
              },
              required: {
                type: 'boolean',
                description:
                  '该问题是否必答（默认 true）。设为 false 表示「缺了也能合理默认」——用户可留空跳过，你据回灌的「未作答」自行默认、勿再追问。'
              },
              options: {
                type: 'array',
                description:
                  '候选项（按序展示）。每项一个简短标签，可选补充说明。只列具体、有意义的选择。可省略/留空表示该问题纯自由作答；界面每题都已内置「自己输入」入口，禁止把「自己输入 / 自定义 / 其他 / 手动输入 / Other」等兜底项写进 options（会与内置入口重复）。若有推荐项，放第一个并在 label 末尾标注「（推荐）」。',
                items: {
                  type: 'object',
                  properties: {
                    label: { type: 'string', description: '选项标签（简短）。' },
                    description: { type: 'string', description: '该选项的补充说明（可选）。' }
                  },
                  required: ['label']
                }
              }
            },
            required: ['question']
          }
        }
      },
      required: ['questions']
    }
  },
  {
    name: 'create_skill',
    description:
      '创建并启用一个新的**单文件技能（Skill）**，写入用户的全局技能目录（绝对路径见系统提示词）。' +
      '仅在用户明确想创建技能时调用；需求不清时先澄清，需求清楚则无需先向用户复述草案、等待确认。' +
      '本工具只写一份 SKILL.md 正文；**多文件技能**（入口文档 + 参考文档/脚本）请改为直接在技能目录下建文件夹，' +
      '用 write_file 写入 SKILL.md（frontmatter 须含 name 与 description）与各子文件，或用 run_command 下载解压到该处。' +
      '创建后技能自动启用，用户可用 /技能名 触发。',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: '技能名，建议英文小写加短横线（如 code-review）；/技能名 据此触发。'
        },
        description: {
          type: 'string',
          description: '一句话说明「何时该用这个技能」，会进入模型看到的技能清单，务必精准。'
        },
        trigger: { type: 'string', description: '触发方式的自由文本说明（可选）。' },
        allowedTools: {
          type: 'array',
          description: '建议用到的工具名清单（仅提示，不授予任何权限；可选）。',
          items: { type: 'string' }
        },
        instructions: {
          type: 'string',
          description: '技能正文：完整操作步骤，用 Markdown 编写。这是技能的核心内容。'
        }
      },
      required: ['name', 'instructions']
    }
  },
  // 记忆：memory_read / memory_write / memory_delete（规格与执行见 memory-tools.ts）
  ...MEMORY_TOOL_SPECS,
  {
    name: 'propose_agent',
    description:
      '当用户想「用对话创建一个角色（Agent/性格身份）」时，据已厘清的需求生成一张**角色名片**供用户确认。' +
      '这只是**提议**：本工具不写入任何东西、不创建角色，只把你生成的参数以名片形式呈现给用户；' +
      '用户点名片、在编辑器里点「接受」后才真正建角色。' +
      '名片本身就是给用户确认的草案：调用前不要先复述草案或用 ask_user 征求确认。' +
      '因此调用后**切勿声称角色已创建**，应告诉用户「名片已生成，请查收并确认」。' +
      '不要设置 model（你无法可靠得知 providerId:modelId），留给用户在编辑器里选。' +
      '不要设置头像：头像由系统按角色名自动生成，用户接受名片后可在编辑器里挑选部件与配色。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '角色名（显示名，如「代码审查员」「产品经理小美」）。' },
        description: {
          type: 'string',
          description: '一句话专长/定位说明，会显示在名片与角色资料上。'
        },
        prompt: {
          type: 'string',
          description: '角色的系统提示词：性格、语气、专长、行为准则等，用 Markdown 编写。这是角色的核心。'
        }
      },
      required: ['name', 'prompt']
    }
  },
  {
    name: 'create_task',
    description:
      '当用户想「创建一个自动执行的定时任务」时（周期定时或一次性，如「每天10点发我今天的热点新闻」「下午5点提醒我开会」），' +
      '据已厘清的需求生成一张**定时任务确认名片**供用户确认。' +
      '这只是**提议**：本工具不写入任何东西、不创建任务，只把你生成的参数以名片形式呈现给用户；' +
      '用户在名片里核对日程与授权、点「创建」后才真正建任务。' +
      '因此调用后**切勿声称任务已创建**，应告诉用户「确认名片已生成，请核对后点创建」。' +
      '**关键**：任务触发时会自动执行、期间不会再向用户确认。触发时所有工具默认可用，' +
      '无需你或用户挑选工具；名片里只需核对日程，并可选运行身份（人格）与模型。' +
      '你只负责把日程和意图表达清楚。不要设置 model（你无法可靠得知 providerId:modelId）。' +
      'schedule.tz 若不确定可省略，由系统按用户本地时区填充。' +
      '任务创建后独立运行：结果记在任务自己的对话里，完成后系统通知用户。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '任务的简短标题（如「每日热点新闻」「开会提醒」），显示在名片与定时任务列表里。'
        },
        prompt: {
          type: 'string',
          description:
            '触发时发给模型执行的指令正文。写成一条清晰、自足的指令（触发时无上下文、无用户在场），如「汇总今天的科技热点新闻，列出5条并附一句点评」。'
        },
        schedule: {
          type: 'object',
          description: '触发日程：一次性（once）或周期（recurring）。',
          properties: {
            kind: {
              type: 'string',
              enum: ['once', 'recurring'],
              description: 'once=一次性触发；recurring=周期触发。'
            },
            at: {
              type: 'string',
              description:
                "once：本地墙钟时间 ISO（无时区偏移），如 \"2026-09-21T17:00\"。必须是未来时刻。"
            },
            cron: {
              type: 'string',
              description:
                'recurring：5 段 cron 表达式（分 时 日 月 周），如 "0 10 * * *"=每天10:00、"*/30 * * * *"=每30分钟、"0 9 * * 1"=每周一09:00。'
            },
            tz: {
              type: 'string',
              description: 'IANA 时区名（如 "Asia/Shanghai"）；不确定则省略，由系统按用户本地时区填充。'
            }
          },
          required: ['kind']
        }
      },
      required: ['title', 'prompt', 'schedule']
    }
  },
  {
    name: 'create_mcp',
    description:
      '创建并启用一个新的 **MCP 服务**（Model Context Protocol server），写入用户的全局 MCP 配置（~/.deva-plus/mcp.json）。' +
      '仅在用户明确想接入某个 MCP 服务、且你已收集好要素并向用户复述确认后调用。' +
      '请始终用本工具写入——**不要**用 write_file / run_command 直接改 mcp.json（会绕过配置校验与密钥占位处理）。' +
      '**密钥零明文**：绝不把 API Key / Token 等真实密钥值写进本工具参数或对话；只在 secretEnv / secretHeaders 里列出这些字段的**名字**，' +
      '工具会写入占位符，真实值由用户稍后在「扩展」页加密填入。创建后服务自动启用并在后台连接（缺密钥则待用户填入后自动连接），' +
      '连上后其工具从用户下一条消息起可用。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'MCP 服务显示名（如「GitHub」「文件系统」）。' },
        description: { type: 'string', description: '一句话说明该服务提供什么能力（可选）。' },
        transport: {
          type: 'string',
          enum: ['stdio', 'sse', 'http'],
          description:
            '传输方式：stdio=本地子进程（需 command/args）；sse / http=远程服务（需 url）。默认 stdio。'
        },
        command: { type: 'string', description: 'stdio：启动命令（如 npx、uvx、node）。' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description:
            'stdio：命令参数清单（如 ["-y", "@modelcontextprotocol/server-filesystem", "/path"]）。'
        },
        env: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'stdio：非敏感环境变量，键值均为明文字符串（如 {"NODE_ENV": "production"}）。密钥请勿放这里。'
        },
        secretEnv: {
          type: 'array',
          items: { type: 'string' },
          description:
            'stdio：**密钥类**环境变量的名字清单（如 ["GITHUB_TOKEN"]）。工具只写占位符，真实值由用户后填；切勿在此放真实值。'
        },
        url: { type: 'string', description: 'sse / http：服务地址（如 https://example.com/mcp）。' },
        headers: {
          type: 'object',
          additionalProperties: { type: 'string' },
          description: 'sse / http：非敏感请求头，键值均为明文字符串。密钥请勿放这里。'
        },
        secretHeaders: {
          type: 'array',
          items: { type: 'string' },
          description:
            'sse / http：**密钥类**请求头的名字清单（如 ["Authorization"]）。工具只写占位符，真实值由用户后填。'
        }
      },
      required: ['name', 'transport']
    }
  },

  /* ══════════════════════ 看板（AI 的需求中台） ══════════════════════
   *
   * 这组工具是「AI 干活前查现状、干完活写回去」的通道（方案 R-ai-read / R-ai-write）。
   * 八个工具分两类：前四个只读（可并发），后四个写。
   *
   * **身份不在参数里**：这八个工具的 inputSchema 都**没有**任何身份字段。
   * 调用方身份由 tools.ts 的 handler 从 `ToolContext` 构造（`{kind:'ai'}`），
   * 模型写什么 actorId 都不会让它变成人类。五条黑名单见 `board.ts` 文件头。
   */
  {
    name: 'board_list',
    description:
      '列看板上的卡（需求 / Bug）。返回每张卡的序号、标题、所属板、当前列、优先级、停滞天数、决策数与提交数。' +
      '这是「现在都有什么事」的总览；要看某张卡的全部内容用 board_get。**不含已结项的卡**。\n\n' +
      '**多项目**：省略 `project` 时，若当前挂载目录能对上某个项目就只列那个项目的卡；' +
      '对不上则列**全部项目**的卡，每条前面标明项目。序号是**全局**唯一的（跨项目、跨两张板同一套），' +
      '但按 seq 查卡时仍要同时给 project 以定位项目上下文，`#7` 在界面上只在它的项目里显示。',
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: '项目 id（board_projects 返回的 id）。省略则按当前挂载目录推导；推导不出就列全部项目。'
        },
        kind: { type: 'string', enum: ['req', 'bug'], description: '只看某张板；省略则两张板都列。' },
        column: {
          type: 'string',
          enum: ['clarify', 'clarified', 'planned', 'building'],
          description: '只看某一列；省略则四列都列。'
        },
        includeDrafts: { type: 'boolean', description: '是否包含草稿卡。默认 false（草稿还没被用户确认）。' }
      }
    }
  },
  {
    name: 'board_projects',
    description:
      '列看板上的项目。**多项目下几乎所有 board_* 工具都要先知道项目 id**，所以不确定时先调它。' +
      '返回每个项目的 id、显示名、绑定目录、卡数。默认不含已归档的项目（`includeArchived: true` 才列）。',
    inputSchema: {
      type: 'object',
      properties: {
        includeArchived: { type: 'boolean', description: '是否包含已归档的项目。默认 false。' }
      }
    }
  },
  {
    name: 'board_get',
    description:
      '取一张卡的全部内容：标题、描述、列、优先级、标签、决策（含结论 / 被否方案 / 理由）、评论、关联提交。' +
      '开工前先调它把现状看清楚——尤其要看 decisions，里面写着以前定过什么、否掉了什么。\n\n' +
      '**用 `seq` 查时必须同时给 `project`**：序号全局唯一，但索引时要指定项目上下文来定位这张卡' +
      '（同一个 `#7` 只属于一个项目）。用 `cardId` 查不受影响（id 全局唯一）。\n\n' +
      '**卡很长时用 `fields` 只取要看的段**（如只 `["decisions","desc"]`）：省 token，也不容易把关键段落读丢。' +
      '省略 `fields` 就是全部段，与以往一致。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id（board_list / board_search 返回的 id）。' },
        seq: { type: 'integer', description: '用序号查（如 7 表示 7 号卡）。**必须同时给 project**。' },
        project: { type: 'string', description: '项目 id。用 seq 查时必填；用 cardId 查时可省略。' },
        fields: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['desc', 'features', 'acceptance', 'closeout', 'decisions', 'commits', 'comments', 'gaps', 'blocks']
          },
          description:
            '只输出这些段（省 token）：desc 描述、features 功能点、acceptance 验收标准、closeout 结项结论、decisions 决策、' +
            'commits 关联提交、comments 评论、gaps 留痕缺口、blocks 各区块状态。省略则输出全部段。'
        }
      }
    }
  },
  {
    name: 'board_search',
    description:
      '按关键词搜看板：标题、**描述正文、功能点、评论正文、决策（结论 / 理由 / 被否方案 / 范围）、里程碑（标题 / 细节）、提交（信息 / sha）**、结项结论都参与匹配（不区分大小写）。' +
      '用于「这件事以前是不是提过」「这个结论写在哪张卡上」。\n\n' +
      '**读的是卡的当前内容，不是某份索引**：描述刚被 `board_update` 改过，这里立刻就能搜到新内容。' +
      '所以搜不到时不要断言「没有」，先看是不是只写在留痕里（决策 / 里程碑 / 评论也会被搜）。\n\n' +
      '**也支持按编号搜**：传 `#14` 或 `14` 会额外匹配 14 号卡，命中里标「编号」。' +
      '纯数字同时当编号与关键词用（多命中比漏掉好，命中里能分辨）。\n\n' +
      '**默认搜全部项目**——这个工具的用途就是「这事以前在哪个项目里提过」，限死在一个项目里会漏。' +
      '结果每条标明项目。要只搜某个项目就传 `project`。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '关键词（会 trim；空串直接返回空结果）。也可给 `#14` / `14` 按编号搜。'
        },
        project: { type: 'string', description: '只搜某个项目；省略则搜全部项目。' },
        kind: { type: 'string', enum: ['req', 'bug'], description: '只搜某张板；省略则两张板都搜。' }
      },
      required: ['query']
    }
  },
  {
    name: 'board_decisions',
    description:
      '**按模块 / 文件路径查历史决策**。改代码之前必须调它：确认这次改动会不会推翻以前定过的东西。' +
      'scope 支持双向包含匹配，传 `BoardCardDetail.tsx` 或完整路径都能查到。' +
      '返回每条决策的结论、被否方案、理由、状态（待确认 / 已确认 / 已失效）、谁定的、属于哪张卡。\n\n' +
      '**`project` 必填**：决策是项目内的约束（「这个项目不用 redux」），跨项目返回会让 A 项目的' +
      '结论去限 B 项目。不确定项目 id 就先调 board_projects。',
    inputSchema: {
      type: 'object',
      properties: {
        scope: {
          type: 'string',
          description: '模块名或文件路径（如 `BoardCardDetail.tsx`、`main/services/board.ts`、`renderer`）。'
        },
        project: { type: 'string', description: '项目 id（board_projects 返回的）。**必填**。' }
      },
      required: ['scope', 'project']
    }
  },
  {
    name: 'board_comment',
    description:
      '给一张卡写一条评论（Markdown）。评论会署你的角色名。**不能改别人写的评论**，只能新增。\n\n' +
      '## 什么该写、什么不该写\n' +
      '**该写**——提交信息、里程碑、决策区都承载不了的东西：取舍过程（试过什么、为什么放弃）、阻塞、关键发现、对用户提问的回复、阶段性交付说明。\n' +
      '**不该写**——① **纯进度**播报（「开始做了」「继续」「接下来做 X」）：卡上的列和里程碑已经回答了「到哪一步」；' +
      '② 复述提交内容（提交已经挂在卡上）：这两类写进去就是同一条事实的第二份拷贝，而两份迟早会漂。\n' +
      '**建议带上证据**：写进对应的提交 sha、跑过的命令与它的输出结论（如 `PASS 12 / FAIL 0` 这种），方便后续回溯。这是**建议不是硬要求**——' +
      '补充说明型的评论不必带，别为了凑证据编一段。\n\n' +
      '**正文不要求固定段落标题**：按内容需要写标题，没必要时一段话说完；不套模板、不为了「看起来完整」补小节。\n\n' +
      '**你写的评论是「记录型」，不挡澄清门**（协议上 `blocking: false`）：它留痕用，不会把卡锁在「待澄清」。' +
      '「待处理」只有人能在界面上标——需要人处理的事，把结论说清楚，由人去升级。' +
      '`blocking` 参数保留只为把「AI 不能自封待处理」这句话说给调用方：**传任何值都会被服务层拒**（`invalid`），省略即可。' +
      '**进度回刷用 `board_milestone`**，不要把进度播报写成一级评论（列与里程碑已经回答了「到哪一步」）。\n\n' +
      '**回复并关闭某条评论（最常用）**：传 `parentId` = 那条评论的 id，同时用 `commits` 带上这次改动对应的提交。' +
      '一次调用做完三件事：写回复 → 挂提交 → 把被回复那条标为已解决。' +
      '这就是「读取待处理（blocking）评论 → 按内容修改 → 提交 commit → 回复并 resolve」的完整闭环。\n' +
      ' - 若 `parentId` 指向的本身是回复，会自动挂到它的一级评论上（最多两层）；\n' +
      ' - **提交挂失败不会让回复失败**：找不到的 sha 会被跳过并在回执里点名，回复与被回复那条的解决状态照常；\n' +
      ' - 只改代码、没什么可说时，用 `board_resolve` 单独标记即可。\n\n' +
      '传了不认识的参数不会被静默忽略——回执会点出「未识别的参数」。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        body: { type: 'string', description: '评论正文（Markdown）。' },
        parentId: {
          type: 'string',
          description:
            '回复哪条评论（那条评论的 id，从 `board_get` 的「- id：」取）。省略 = 对整张卡的一级评论；' +
            '给出 = 回复它并自动把它标为已解决。'
        },
        blocking: {
          type: 'boolean',
          description:
            '**不要传**。AI 写的评论恒为记录型（`false`），待处理只能由人在界面上升级；' +
            '传任何值都会得到服务层的 `invalid`（「待处理只能由人升级」）。'
        },
        commits: {
          type: 'array',
          description:
            '这次改动对应的提交（**只在带 parentId 的回复里生效**）。可直接给 sha 字符串数组，' +
            '也可给 `[{ "sha": "...", "message": "..." }]`。同 sha 重复挂不会产生重复条目。',
          items: {
            type: 'object',
            properties: {
              sha: { type: 'string', description: '提交 sha（完整 40 位或至少 4 位前缀）。' },
              message: { type: 'string', description: '提交信息首行（可选，校验通过时以 git 里的为准）。' }
            },
            required: ['sha']
          }
        }
      },
      required: ['cardId', 'body', 'target']
    }
  },
  {
    name: 'board_resolve',
    description:
      '把某条**一级评论**标为已解决（不写回复时用）。用于「我改完了，没什么可说」的场景。' +
      '**只能标一级评论**：回复（二级）不承载解决状态。' +
      '**AI 既能关自己写的、也能关别人写的**（#79 起：评论不再是待办，只有 blocking 才挡澄清门，' +
      '作者关自己的记录不越权）。标错要撤回，请让用户在界面上点，AI 没有「取消已解决」的工具。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        commentId: { type: 'string', description: '要标记为已解决的那条评论 id（必须是一级评论）。' },
        note: { type: 'string', description: '你怎么处理的（可选，只进本次回执，不写进评论正文）。' }
      },
      required: ['cardId', 'commentId', 'target']
    }
  },
  {
    name: 'board_link_commit',
    description:
      '把一次 git 提交关联到卡上（卡的产出物就是提交）。**同一 sha 重复调用是幂等的**，不会产生重复条目。' +
      '写完代码提交后调它，把代码与需求串起来。\n\n' +
      '**参数按下面列出的名字传**：提交信息首行用 `message`（不是 `subject` / `title` / `desc`）。' +
      '传了不认识的参数不会被静默忽略——回执里会点出「未识别的参数：xxx」，你据此改名重发即可。\n\n' +
      '**sha 会先经 git 校验**：仓库里找不到这个提交时直接拒绝（不会存一条点进去是空的死链）。' +
      '校验通过后落盘的是**完整 40 位 sha**，`message` / `author` / `at` 也以 git 里的真实值为准。' +
      '没有挂载工作区（无受信根）时无法校验，此时**放行但会明确告诉你「未校验」**。\n\n' +
      '**测试门（#58）**：若卡上用 `board_set_test_command` 配了测试命令，挂提交前服务层会在当前 HEAD ' +
      '自动运行一次（已有未过期的通过结果则复用）；只认退出码 0，失败 / 超时 / 未执行 / 命令或 HEAD ' +
      '变了旧结果过期都会拒绝这次挂提交，并把 stdout/stderr 尾部回灌给你——先修到测试通过再重试。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        sha: { type: 'string', description: '提交 sha（完整 40 位或至少 4 位的前缀；落盘时统一成完整 sha）。' },
        message: { type: 'string', description: '提交信息首行。若 git 里查得到，以 git 的为准。' },
        author: { type: 'string', description: '作者名（可选，同上以 git 为准）。' },
        package: { type: 'string', description: '所属包 / 模块（如 main / renderer / shared，可选）。' },
        additions: { type: 'integer', description: '增行数汇总（可选）。' },
        deletions: { type: 'integer', description: '删行数汇总（可选）。' }
      },
      required: ['cardId', 'sha', 'target']
    }
  },
  {
    name: 'board_move',
    description:
      '把一张卡换到另一列（AI 自己往前推进 / 决策失效后退回）。' +
      '**往前推进要逐列过证据门**：clarified 看有没有未解决的待处理评论，planned / building 看有没有 confirmed 决策，' +
      'building 还要求验收标准（acceptance）非空、且每条未退役条目至少有 1 条 `verify` 绑定。证据齐时**可以一次推多格**（跨列不再受限，经过的每一列各补一条里程碑）；' +
      '任何一列证据不齐就**整体拒绝**目标列（回执带每道门 ✓/✗ 与 maxReachable），按缺口补齐再推。' +
      '经过的列里只要有一列质量门开着，就只出一张「确认推进」卡，用户点了才真正换列；门全关则直接落盘。' +
      '**往回不限**，可以跨格；退回时在评论里写明依据（方案 R-rollback）。' +
      '\n\n**推列的时机和列本身一样要紧：每一格都在它真正发生的那一刻推，不要攒到最后。**' +
      '**动手写代码之前**就先把卡推到 `building`（实现中）——先推再动手，不是做完再补；' +
      '澄清对齐完就推 `clarified`，方案定了就推 `planned`，该推哪格推哪格。' +
      '攒着补推的后果：那些确认都发生在事情**已经做完之后**——确认门是动手之前拦一下，这时候它已经没意义了。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        column: {
          type: 'string',
          enum: ['clarify', 'clarified', 'planned', 'building'],
          description:
            '目标列：clarify=待澄清 / clarified=澄清确认 / planned=方案确认 / building=实现中。'
        },
        reason: { type: 'string', description: '为什么换列（可选，写进本次回执，便于你回头解释）。' }
      },
      required: ['cardId', 'column', 'target']
    }
  },
  {
    name: 'board_propose_decision',
    description:
      '提一条**决策候选**（状态恒为「待确认」，要用户点了才生效）。用于记录「这件事定成什么、否掉了什么、为什么」。' +
      '**reason 必填且不能是空话**——「用方案 B」这种条目一周后没有价值，「用方案 B，因为方案 A 会改公共接口、影响三个下游」才有价值。' +
      'scope 填生效的模块名或文件路径，将来 AI 改那个文件前能查到这条。' +
      '\n\n**要推翻一条已确认的决策**：走「提新候选 + `supersedesDecisionId` 指明取代谁」，' +
      '别去改旧条目的状态——标失效是人的动作，AI 动不了人定的决策。' +
      '**`supersedesDecisionId` 只能指向「待确认」或「已确认」的决策**：已驳回 / 已失效的不能被取代。' +
      '\n\n**决策一旦改变做法，同一轮把概览与功能点跟上**：决策只装「定了什么、为什么」，' +
      '`board_update` 重写描述让概览说清现在的结论，`board_feature` 把「接下来真正要做的事」落成条目' +
      '（定了却没落成条目 = 没人做，`board_get` 会报「决策没落成功能点」缺口）。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        conclusion: { type: 'string', description: '结论：定了什么。一句话。' },
        reason: { type: 'string', description: '采纳理由 / 否决理由。**必填**，不能是「我觉得更好」这类空话。' },
        scope: { type: 'string', description: '生效范围：模块名或文件路径（如 main/services/board.ts）。' },
        rejected: { type: 'string', description: '被否掉的方案（可选）。' },
        stage: {
          type: 'string',
          enum: ['semantic', 'scope', 'detail'],
          description:
            '这条决策属于哪一层：semantic=需求语义（被推翻建议退回澄清）、scope=范围（退回方案）、detail=实现细节（不回退）。默认 detail。'
        },
        supersedesDecisionId: {
          type: 'string',
          description:
            '要取代的那条旧决策的 id（可选，必须在同一张卡上）。用 `board_get` 看决策段的「决策 id」。' +
            '**只能指向「待确认」或「已确认」的决策**——已驳回 / 已失效的不能被取代（会返回 `invalid-target`）。' +
            '这里只记**意图**：旧决策不会立刻失效（那是人的动作），用户确认这条之后才落地。' +
            '**别去调改状态的东西试图自己标失效**——AI 动不了人定的决策。'
        }
      },
      required: ['cardId', 'conclusion', 'reason', 'scope', 'target']
    }
  },
  {
    name: 'board_verify',
    description:
      '把一次验收运行记到卡上（留痕面「验收」页签的数据源）。**验收结论只能由你写，界面只读**——' +
      '用户发现问题会在评论里说，不会去勾「通过」。\n\n' +
      '**按用例维度记，不是按运行堆**：同 `title` 视为同一条用例的**重跑**——旧的结论自动进 `history`，' +
      '新的接替「最新结果」。所以同一个用例跑三次只会有一条条目，顶部汇总不会把 pass 数成 3。' +
      '新用例换个 `title` 即可，写成「验的是什么」，如「重复提交同一 sha 只留一条」。\n\n' +
      '**带 `criterionId` = 按验收项记证据**（`AC-n`，见 `board_get` 的「验收标准」一节）：证据挂到那条验收项上，' +
      '同一 `(criterionId, command)` 再记算重跑、旧的进 `history`；条目绑定了命令时**必须带 `command`**（与绑定不一致会判 `stale-command`；只有 manual 绑定的条目可以只给 `criterionId`）。' +
      '源码指纹由服务端自动记（项目根 git 状态 + 本条命令），源码变了没重跑会被判 stale-source，不用你传。' +
      '不带 `criterionId` 就是老语义（按 `title` 认用例）。\n\n' +
      '**一次可传 `items` 数组写多条**（条目字段同单条：`title` / `category` / `result`，可选 `command` / `evidence` / `criterionId`）：' +
      '整批只做一次 `target` 快照校验、只落一次盘（`revision` 只 +1），任一条非法则整批不写、报错指明是第几条。' +
      '一条也是数组也可以（`items: [一条]`）。只写一条时用顶层字段即可。\n\n' +
      '**如实写**：跑过就是 pass，没跑就 pending，跑失败了写 fail（`evidence` 里放真实输出）。' +
      '这条记录是给用户看的账，谎报不会让代码变对，只会让人以为验过了。\n\n' +
      '**测试前置（#209）：先记 fail，再记 pass**。先按验收标准写判据、跑一次把失败输出留成 `result: "fail"`' +
      '（`evidence` 放红的那次输出；先把实现改坏、跑出一次红得到的那次也算），' +
      '实现后**同一个 `title`** 再记 `result: "pass"`——重跑同 title 时旧的 fail 自动进 `history`。' +
      '结项门要求**至少一条**用例满足「history 里出现过 fail、当前是 pass」，没有就先红一次再补，别一次就写 pass。\n\n' +
      '**验收带来新事实就更新概览**：某个猜想被证伪、实现比原计划少一块，用 `board_update` 把结论并进描述；' +
      '新冒出来要做的事落成 `board_feature` 条目——别只留在验收结论里。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        title: {
          type: 'string',
          description: '这条用例在验什么（一句话）。**同名 = 同一条用例的重跑**，旧的进 history。'
        },
        category: {
          type: 'string',
          enum: ['positive', 'negative', 'regression'],
          description: '用例类别：positive=正例 / negative=反例 / regression=回归。界面按此固定分组。'
        },
        result: {
          type: 'string',
          enum: ['pass', 'fail', 'pending'],
          description: '这次运行的结果：pass / fail / pending。**没跑就别写 pass**。'
        },
        command: { type: 'string', description: '跑的什么命令（可选，界面等宽展示）。' },
        criterionId: {
          type: 'string',
          description:
            '这条证据挂在哪个验收项上（`AC-n`，看 board_get 的「验收标准」一节）：带了它 = 按验收项记证据，' +
            '同一 (criterionId, command) 再记 = 重跑；编号必须在卡上且未退役（不存在的、已退役的都拒收）。' +
            '条目绑定了命令时必须同时带那条 `command`。'
        },
        evidence: {
          type: 'string',
          description: '证据：一段输出文本或用例链接（可选）。文本原样显示，URL 自动成链。'
        },
        items: {
          type: 'array',
          description:
            '一次写多条：数组每项的字段同单条（title / category / result，可选 command / evidence / criterionId）。' +
            '整批一次落盘、`revision` 只 +1；任一条非法则整批不写、报错指明第几条。与顶层单条字段二选一。',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '这条用例在验什么（一句话）。同名 = 重跑。' },
              category: { type: 'string', enum: ['positive', 'negative', 'regression'] },
              result: { type: 'string', enum: ['pass', 'fail', 'pending'] },
              command: { type: 'string' },
              criterionId: { type: 'string', description: '挂在哪个验收项上（`AC-n`）；带它按 (criterionId, command) 认证据位。' },
              evidence: { type: 'string' }
            },
            required: ['title', 'category', 'result']
          }
        }
      },
      /*
       * 顶层 title / category / result 不再是 required：`items` 数组路径不带它们。
       * （`required` 只是下发给模型的 schema 提示，不是程序校验；单条路径缺了由工具层报「参数无效」。）
       */
      required: ['cardId', 'target']
    }
  },
  {
    name: 'board_child_state',
    description:
      '改一张**工作项**的状态或搁置标记。工作项是归类下拆出来的卡（`parentId` 非空），同样进列、' +
      '`column` 是它在看板上的阶段，进度由 `childState` 表达（pending / doing / done / dropped）。\n\n' +
      '`shelved` 是「这个先不做」：**搁置不动状态**，解冻后回到原来的状态（界面显示「已搁置（原：已完成）」）。' +
      '所以「先不做」用 `shelved: true`，「不做了」用 `state: "dropped"`——两件事。\n\n' +
      '**已搁置时改状态会被拒**，要先 `shelved: false`。拿归类卡调用会被拒（容器没有工作状态）。\n\n' +
      '**草稿卡会被拒**：草稿还没被人确认成立，就没有「做到哪一步」可言——先让用户点卡上的「确认成立」，确认后再改状态。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '工作项的 id。' },
        target: BOARD_TARGET_PROP,
        state: {
          type: 'string',
          enum: ['pending', 'doing', 'done', 'dropped'],
          description: '工作项状态。与 `shelved` 二选一（或都不传则什么都不改）。'
        },
        shelved: { type: 'boolean', description: 'true=搁置，false=解冻。与 `state` 二选一。' }
      },
      required: ['cardId', 'target']
    }
  },
  {
    name: 'board_milestone',
    description:
      '把需求推进到某个阶段的**事件**回刷到卡的时间线上（留痕面「动态」页签，界面只读）。' +
      '需求推进的重大节点就记在这里：澄清完成、方案确认、进入实现、代码完成、CR 反馈处理、验收通过。\n\n' +
      '**记「发生了什么事」，不记「学到了什么」**。所以 title 写「澄清完成：边界口径已对齐」，' +
      '不写「这个需求的关键是……」——后者是决策（`board_propose_decision`）该装的东西。' +
      '结项时候选只从决策 / 提交 / 验收里抽，**不从里程碑抽**，原因就在这。\n\n' +
      '**同一个 stage 可以写多条，别去重**：验收被退回后又通过一次是两件事，合并成一条会让时间线撒谎。' +
      '（1 分钟内同 stage 重复写，回执会提醒你确认是「又发生了一次」还是「重复调了」。）\n\n' +
      '**link 可带 commit 或 CR**：`{ kind: "commit", ref: "<sha>" }` 挂这次改动对应的提交，' +
      '`{ kind: "cr", ref: "<编号或链接>" }` 挂这次 CR（如 `#123`、一条链接、`CR-7`）。' +
      '没走独立 CR 就不要带 link，把原因写进 detail（结项门认「CR 引用」或「写明为什么没走 CR」其一）。\n' +
      '**结项不由你直接写**：你判断可以结了，就调 `board_propose_closeout` 在会话里推结项卡，用户点「确认入库」才真正结项；不要叫用户去板子上找卡手动点结项。\n' +
      '**推进到新阶段后看一眼概览**：描述还写着上一阶段的样子，就用 `board_update` 重写' +
      '（`board_get` 回执里出现「描述落后」缺口就是这个信号）。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        stage: {
          type: 'string',
          enum: ['clarify', 'plan', 'build', 'cr', 'verify', 'close'],
          description:
            '阶段：clarify=澄清完成 / plan=方案确认 / build=进入实现或代码完成 / cr=CR 反馈处理 / verify=验收通过 / close=判断可结项。'
        },
        title: { type: 'string', description: '一句话说清发生了什么（如「澄清完成：三处边界口径已与用户对齐」）。' },
        detail: { type: 'string', description: '细节（可选）：为什么、卡在哪、下一步。CR 链接也写这里。' },
        link: {
          type: 'object',
          description:
            '关联提交或 CR（可选）：{ kind: "commit", ref: "<sha>" } 或 { kind: "cr", ref: "<编号或链接>" }。',
          properties: {
            kind: { type: 'string', enum: ['commit', 'cr'], description: 'commit=提交 sha，cr=CR 的编号 / 链接 / 标识。' },
            ref: { type: 'string', description: '提交 sha（完整或前缀），或 CR 的编号 / 链接 / 标识（非空即可）。' }
          },
          required: ['kind', 'ref']
        }
      },
      required: ['cardId', 'stage', 'title', 'target']
    }
  },
  {
    name: 'board_propose_correction',
    description:
      '提议把**挂错卡的记录**迁到正确的卡上（#57）。**本工具只登记提议、不写盘**：' +
      '用户看到提议并确认后，服务层会再复核两张卡的 revision，一致才原子迁移。\n\n' +
      '什么时候用：你发现某条评论 / 决策 / 验收 / 里程碑 / 提交**本来属于另一张卡**' +
      '（比如两条需求走错了卡、照着上一张卡写错了 id）。先用 `board_get` 读两张卡拿到 id，' +
      '再把要找的记录 `recordId` 填进来。\n\n' +
      '**不能迁的结构会明确拒绝**：二级回复要改成指定它的一级父评论；有取代链的决策（`replaces` / `supersedes`）' +
      '先把链处理完；已结项或回收站里的卡不许迁移。一级评论会**连带整条回复线程**、提交会**连带它的评论**一起迁。\n\n' +
      '提议给用户确认后，目标卡上会追加一条审计评论写明「从哪张卡迁了什么」，不会静默搬。',
    inputSchema: {
      type: 'object',
      properties: {
        sourceCardId: { type: 'string', description: '记录现在挂在哪张卡上（源卡 id）。' },
        targetCardId: { type: 'string', description: '应该挂到哪张卡上（目标卡 id）。' },
        source: BOARD_TARGET_PROP,
        target: BOARD_TARGET_PROP,
        records: {
          type: 'array',
          description: '要迁移的记录：{ kind, recordId }。kind 是 comment / decision / verification / milestone / commit。',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['comment', 'decision', 'verification', 'milestone', 'commit'] },
              recordId: { type: 'string', description: '记录 id（提交用 sha）。' }
            },
            required: ['kind', 'recordId']
          }
        },
        reason: { type: 'string', description: '为什么判断它挂错了（给用户看的依据）。' }
      },
      required: ['sourceCardId', 'targetCardId', 'records']
    }
  },
  {
    name: 'board_create',
    description:
      '建一张**草稿卡**（`draft: true`，界面上半透明，要用户点确认才成真卡）。用于把群里聊出来的需求 / bug 落地。' +
      'AI 建卡有两条路，按「要不要在板上留下东西」选：\n' +
      '· 要落卡（讨论已成型）→ 用**本工具** `board_create`：建 `draft: true` 草稿，走「草稿转正」确认；\n' +
      '· 只想提议（用户还没认可这件事）→ 用 `board_propose_create`：**不写盘**，走「建卡确认」。\n' +
      '**两条路都产不出正式卡**：不能确认草稿卡、不能删卡，正式卡只能由人在卡上点确认。\n' +
      '建卡前最好先用 board_search 确认没有重复的。\n\n' +
      CARD_DESC_HEADINGS_RULE + '\n\n' +
      '**`project` 省略时按当前挂载目录推导；推导不出来会报错要求你显式指定**，不会静默落到默认项目' +
      '（静默落错项目比报错麻烦得多：卡会出现在用户没想到的地方）。\n\n' +
      '**建工作项（拆解一张卡）**：传 `parentId` = 归类 id。工作项会**继承归类的项目与列**，初始状态 pending，' +
      '追加在归类现有工作项的末尾。只有一层——归类自己不能是工作项。工作项建完用 `board_child_state` 推进状态。\n' +
      '**工作项（item）一律是草稿**，顶层卡和归类下的卡一样：归类是容器，它的「正式」只表示这个容器存在，' +
      '不代表「这件事要做」，所以建出来的卡都要用户确认才成立。草稿状态不能靠传参指定、AI 也不能自己确认。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题（一句话说清要做什么）。' },
        kind: { type: 'string', enum: ['req', 'bug'], description: '需求还是 Bug。默认 req。' },
        cardType: {
          type: 'string',
          enum: ['category', 'item'],
          description:
            '**必填**：这张卡是归类容器（category，用来收纳具体工作项）还是具体工作项（item，要做的一件事）。' +
            '别再用「有没有工作项」倒推——工作项数会变，身份不该跟着变。建工作项时忽略（工作项恒为 item）。'
        },
        project: {
          type: 'string',
          description: '项目 id（board_projects 返回的）。省略则按当前挂载目录推导；推导不出会报错。建工作项时忽略（继承归类）。'
        },
        parentId: {
          type: 'string',
          description:
            '建**工作项**时给归类 id。省略 = 建一张普通卡。工作项继承归类的项目与列、初始 childState=pending、' +
            '排在现有工作项末尾。归类不存在 / 归类自己是工作项 / 归类已结项或在回收站里 → 被拒。'
        },
        description: { type: 'string', description: '描述正文（Markdown，可选）。' },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2'], description: '优先级（可选）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签（可选）。' },
        sessionId: { type: 'string', description: '来源会话 id（可选）。' },
        sessionTitle: { type: 'string', description: '来源会话标题（可选，跳转前显示用）。' }
      },
      required: ['title', 'cardType']
    }
  },
  {
    name: 'board_propose_create',
    description:
      '**只在看板上提议**建一张新卡，等你确认后由用户决定建不建。**这个工具不写盘**：' +
      '调用之后 `board.json` 里不会有任何新卡，用户也不会被问「要不要转正草稿」。\n\n' +
      '## 什么时候用它，什么时候用 `board_create`\n' +
      '按「要不要在板上留下东西」选：\n' +
      '· 用户已经从没提过这件事、**你只是觉得应该做** → 用本工具（板上零变化，会话里出一张「建卡确认」卡）；\n' +
      '· 用户已经提出 / 讨论成型了这件事，**要落成卡** → 用 `board_create`（建一张 `draft: true` 草稿）。\n' +
      '两条路都产不出正式卡：正式卡只能由用户在卡上点确认。\n\n' +
      '## 判重\n' +
      '调用前**后端会自动判一次重**（同项目 + 同需求/Bug + 标题规范化后完全相同）。' +
      '命中时不会静默建第二张：回执里会给出「已有 #N 相似」，卡上也带这句提示。' +
      '但这只做**精确**比对——标题写法差得远就不会命中，所以你自己**仍应先 `board_search` 看一眼**。\n\n' +
      '## 边界\n' +
      '· `project` 与 `board_create` 同口径：省略按当前挂载目录推导，推导不出会报错要求显式指定；\n' +
      '· 传了 `description` 会随提议定格进种子，用户点「创建并认领」时写进新卡描述（用户在卡上改过则以改过的为准）；\n' +
      '· 用户点「不建」→ 板上**确实什么都没留**（本工具本来就没写盘）；\n' +
      '· 用户点「创建并认领」→ 建一张**正式卡**（`draft: false`）并认领给当前会话。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '提议的标题（一句话说清要做什么）。' },
        kind: { type: 'string', enum: ['req', 'bug'], description: '需求还是 Bug。默认 req。' },
        description: { type: 'string', description: '描述正文（Markdown，可选）。用户可在卡上编辑。' },
        project: {
          type: 'string',
          description: '项目 id（board_projects 返回的）。省略则按当前挂载目录推导；推导不出会报错。'
        }
      },
      required: ['title']
    }
  },
  {
    name: 'board_propose_confirm_draft',
    description:
      '**对一张已存在的草稿卡，在会话里提议「转正」**（出一张 C 卡等用户确认）。**这个工具不写盘**：' +
      '调用后 `board.json` 一个字都不变，用户点「转正」才由 `chat:resolve-req` 真的把草稿变成正式卡。\n\n' +
      '## 与 `board_create` 的区别\n' +
      '· `board_create`：**新建**一张 `draft:true` 草稿，并顺带出一张「转正并认领」的 C 卡；\n' +
      '· 本工具：卡**已经存在**（往往是别的会话 / 用户手工建 / 被驳回残留的草稿，用 `board_list` 的 ' +
      '`includeDrafts:true` 能看到），你只是**帮用户把这张已有草稿转正**。\n' +
      '转正**只代表这张需求成立**，**不认领**给本会话（认领是「本会话接下它来做」，是另一件事）。\n\n' +
      '## 边界\n' +
      '· 只接受**真草稿**（`draft === true`）：非草稿 / 卡不存在 / 已结项 → 直接拒绝并说明原因；\n' +
      '· `project` 与 `board_create` / `board_propose_create` 同口径：省略按当前挂载目录推导；' +
      '推导不出会报错要求显式指定。**这张草稿必须属于该项目**，否则拒绝（不会跨项目转正）；\n' +
      '· **不写盘**：板上零变化，用户点「转正」才真转正，点「取消」什么都不留；\n' +
      '· 转正后卡**停在原列**（不换列、不刷新 `enteredColumnAt`）——推进进度走「确认推进」卡或手动拖动。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '要转正的**已有草稿卡** id（board_list / board_get 返回）。' },
        project: {
          type: 'string',
          description:
            '这张草稿所属项目的 id（board_projects 返回）。省略则按当前挂载目录推导；' +
            '推导不出会报错，且这张草稿必须属于该项目，否则拒绝。'
        }
      },
      required: ['cardId']
    }
  },
  {
    name: 'board_propose_closeout',
    description:
      '**提议结项**：从一张「实现中」的卡的完整留痕里，拟出四组结项候选，在会话里出一张结项卡等用户确认。' +
      '**这个工具不写盘**：调用后 `board.json` 不会有任何变化，用户点「确认入库」才会真的结项。\n\n' +
      '## 什么时候用\n' +
      '用户要结项一张还在「实现中」的卡时，或者**你判断这张卡已经可以结了**（留痕齐、功能点全部了结）——直接调本工具推结项卡；**不要把用户支去板子上找卡手动点结项**。\n' +
      '**先 `board_get` 读全卡**（标题 / 描述 / 决策 / 提交 / 验收 / 评论），\n' +
      '再据此拟四组。四组口径：\n' +
      '· `stable1` 这次定下来的**稳定事实**（业务规则、边界、验收规范、排障经验）；\n' +
      '· `stable2` 值得沉淀的**做法**（怎么落地的、可复用的步骤）；\n' +
      '· `improve1` 下次该**照做**的有效经验；\n' +
      '· `improve2` 下次该**避免**的弯路（走过弯路、被人工反复纠正的点）。\n' +
      '每组 1–5 条，一条一句、不长篇。\n\n' +
      '## 边界\n' +
      '· 只能对「实现中」（building）的卡提议结项，其它列会拒绝；\n' +
      '· **功能点必须全部了结**：还有 `todo` 的条目时结项被拦（做完标 done、决定不做标 dropped 并写理由）；\n' +
      '· **先失败后通过**（#209）：结项还要求至少一条验收留下过「先失败后通过」的运行记录——同一 `title` 先记一条 fail、实现后再记 pass；没有的话结项门会拦，按缺口提示补齐（`board_get` 能看到缺哪条）。\n' +
      '· 本工具**不结项**、不写盘；用户点「取消」→ 板上零变化。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '要结项的卡 id（board_get / board_list 返回）。' },
        groups: {
          type: 'object',
          description: '四组候选，键固定。每组是字符串数组，1–5 条，一条一句。',
          properties: {
            stable1: { type: 'array', items: { type: 'string' } },
            stable2: { type: 'array', items: { type: 'string' } },
            improve1: { type: 'array', items: { type: 'string' } },
            improve2: { type: 'array', items: { type: 'string' } }
          },
          required: ['stable1', 'stable2', 'improve1', 'improve2']
        }
      },
      required: ['cardId', 'groups']
    }
  },
  {
    name: 'board_update',
    description:
      '**重写一张卡的描述正文**（可选改标题）。描述是这张卡的**概览**——它必须回答「现在这件事是什么状态、为什么」，\n' +
      '所以它的用途是**把这段时间的结论并进去**，不是「在末尾追加一句进度」。\n\n' +
      '**什么时候必须调它**（用户拍板：概览不能落后于留痕）：\n' +
      '· 写了决策之后结论变了、或方案被否掉换了另一条路；\n' +
      '· 验收 / 提交带来了新事实（某个猜想被证伪、实现比原计划少了哪块）；\n' +
      '· 里程碑推进到新阶段，描述里描述的还是上一阶段的样子；\n' +
      '· `board_get` 回执里出现「描述落后」缺口（说明描述比最新留痕旧）。\n\n' +
      CARD_DESC_HEADINGS_RULE + '\n\n' +
      '· **只改你传的字段**：传 `description` 改描述正文（整体替换，不是追加）；传 `title` 改标题；传 `acceptance` 改验收标准（数组就是新的完整清单：带 `id` 的按编号改、不带 `id` 的是新增、没列出的旧编号即删掉；传 `null` 或空数组 = 清空）；其余字段一概不动。\n' +
      '· **验收标准（`acceptance`）**：这张卡做完要满足什么，逐条列出（正常 / 空 / 长 / 错 / 重复 / 并发），每条带稳定编号 `AC-n`（只增不复用，删掉的号留空）与验证绑定 `verify`。' +
      '推进到「实现中（building）」前必须非空、且每条未退役条目至少有 1 条 `verify` 绑定（`standard` / `strict` 档，`off` 档不拦）；验收证据走 `board_verify`（带 `criterionId` 挂到编号上）。' +
      ACCEPTANCE_RULE +
      '\n' +
      '· 技术上有兜底：旧正文自动进「描述历史」（最多留 5 版，可回滚），并记 `descriptionUpdatedAt` / `descriptionUpdatedBy`。\n' +
      '  但**别把它当草稿纸**——概览写的是当前真相，不是改动流水。\n' +
      '· **已结项 / 在回收站里的卡会被拒**（结项、丢弃是终态，改不了）。\n' +
      '· 分工：事实性留痕仍走各自的工具——决策用 `board_propose_decision`、进展用 `board_milestone`、\n' +
      '  验收用 `board_verify`、可勾的条目用 `board_feature`。`board_update` 只负责「把结论收进概览」。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '要更新的卡 id（board_get / board_list / board_search 返回）。' },
        target: BOARD_TARGET_PROP,
        description: { type: 'string', description: '新的描述正文（Markdown）。整体替换，不是追加。' },
        title: { type: 'string', description: '新标题（可选）。不改就别传；不能传空串。' },
        acceptance: {
          type: 'array',
          description:
            '验收标准（可选）：这张卡做完要满足什么，逐条列出（正常 / 空 / 长 / 错 / 重复 / 并发）。数组就是新的完整清单；' +
            '带 `id` 的按编号改（只改传了的字段）、不带 `id` 的自动分配 `AC-<高水位+1>`（不复用空号）、没列出的旧编号即删掉；' +
            '传空数组或 null 清空（旧号不回收）；不传 = 不改。老写法（纯字符串数组）也接受。' +
            ACCEPTANCE_RULE,
          items: {
            oneOf: [
              { type: 'string', description: '老写法：一条纯文字验收标准（新增一条，编号从高水位 + 1 起分配）。' },
              {
                type: 'object',
                properties: {
                  id: {
                    type: 'string',
                    description: '已有验收项编号（AC-n）：改这一条、只改传了的字段；不传 = 新增一条（编号从高水位 + 1 起分配、不复用空号）。'
                  },
                  text: { type: 'string', description: '人读文字：只写行为，不写命令 / 文件名。新增时必填；改已有条目时省略 = 不改。改了文字而没复核，该条证据会被判 suspect。' },
                  verify: {
                    type: 'array',
                    description:
                      '验证绑定（这条怎么验）：`{ kind: "command", command }` 跑命令，或 `{ kind: "manual", note }` 人工看一眼；' +
                      '`null` 清除绑定，不传 = 不改。',
                    items: {
                      type: 'object',
                      properties: {
                        kind: { type: 'string', enum: ['command', 'manual'] },
                        command: { type: 'string', description: 'kind=command 时必填：跑的什么命令。' },
                        note: { type: 'string', description: 'kind=manual 时必填（手动手法）；kind=command 时可选的备注。' }
                      },
                      required: ['kind']
                    }
                  },
                  reviewed: {
                    type: 'boolean',
                    description:
                      '`true` = 确认这条当前文字已复核：服务端把复核哈希记成当前文字哈希（哈希由服务端算，不用传）。' +
                      '改了文字后不传它就是「待复核」，证据被判 suspect。'
                  },
                  retired: { type: 'boolean', description: '已退役：改行为后保留旧文字留痕，不再算数、不再接受新证据（照样占编号）。' }
                }
              }
            ]
          }
        }
      },
      required: ['cardId', 'target']
    }
  },
  {
    name: 'board_feature',
    description:
      '**改一张卡的「功能点」清单**（`BoardCard.features`，结构化字段，不是描述正文）。功能点是「这张卡具体要做到什么」的真值，' +
      '一条一行，按状态打勾推进。\n\n' +
      '**六个动作**（`action`）：\n' +
      '· `add`：新增一条（必给 `text`）；\n' +
      '· `done`：标为完成（给 `featureId`）；\n' +
      '· `dropped`：标为「不做」（给 `featureId`，建议同时给 `reason` 写清为什么不做）；\n' +
      '· `todo`：把一条从 done / dropped 恢复为待办（给 `featureId`）；\n' +
      '· `set_text`：改一条的内容（给 `featureId` 与新的 `text`）；\n' +
      '· `remove`：删一条（给 `featureId`）。\n\n' +
      '**`featureId` 从哪来**：`board_get` 的「功能点」一节会带每条的 id。**按 id 改，不按下标**。\n\n' +
      '**别用它改描述**：描述是叙述（`board_update`），功能点是可勾的条目（本工具）。' +
      '「先不做」用 `action: dropped`；只是暂时搁置可先留着 `action: todo`。\n' +
      '结项进度按「已完成 + 已废弃」算——把不再做的条目标成 `dropped` 而不是删掉，能保留「为什么不做」的记录。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id（board_get / board_list / board_search 返回）。' },
        target: BOARD_TARGET_PROP,
        action: {
          type: 'string',
          enum: ['add', 'done', 'dropped', 'todo', 'set_text', 'remove'],
          description:
            '要做的动作：add=新增 / done=标完成 / dropped=标「不做」（建议给 reason）/ todo=恢复为待办 / set_text=改内容 / remove=删除。'
        },
        featureId: { type: 'string', description: '功能点 id（非 add 动作必填；add 时忽略）。从 board_get 的「功能点」一节取。' },
        text: { type: 'string', description: '功能点内容（add 与 set_text 必填，一行；不要写换行）。' },
        reason: { type: 'string', description: '标为不做（dropped）的理由（可选，建议写清为什么不做，日后回看有据）。' }
      },
      required: ['cardId', 'target', 'action']
    }
  },
  {
    name: 'board_set_card_type',
    description:
      '改一张卡的**类型**：归类（`category`，装工作项的容器）还是工作项（`item`，具体工作）。' +
      '用于整理已有看板：把老看板里「没有 `cardType` 字段、因有工作项被读成归类」的老卡显式改成归类，' +
      '或把标反了的卡改回来。\n\n' +
      '**什么时候用**：要给老卡补写 `cardType: "category"`、或把一张卡在工作项与归类之间切换。' +
      '**别用它**改列（`board_move`）、改标题/描述（`board_update`）或改归属（`board_assign_child`）。\n\n' +
      '**会被拒的情况（按提示补救后再调）**：\n' +
      '· `category` → `item` 但名下还有工作项：工作项只能挂在归类下，先把它们逐张移出' +
      '（`board_assign_child` 传 `parentId: null`）或换到另一张归类（`parentId` 传目标归类 id），再改类型。\n' +
      '· `item` → `category` 但这张卡自己是某张归类的工作项：工作项不能再当归类、且只准一层，' +
      '先用 `board_assign_child` 传 `parentId: null` 把它移出，再改类型。\n' +
      '· 已结项 / 在回收站里的卡不能改（先恢复）。\n' +
      '· `target` 快照与卡当前状态不符会被拒（`invalid-target` 核对卡号；`stale` 时回执会直接给出最新 target，' +
      '直接用它重试即可，要据最新内容判断再 `board_get`）。\n\n' +
      '**幂等**：已是目标类型（且字段已显式写入）时原样返回、不写盘；老卡没有字段时设成对应类型会显式写盘。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '要改类型的卡 id（board_get / board_list / board_search 返回）。' },
        target: BOARD_TARGET_PROP,
        cardType: {
          type: 'string',
          enum: ['category', 'item'],
          description: '目标类型：category=归类（容器，可挂工作项）/ item=工作项。'
        }
      },
      required: ['cardId', 'cardType', 'target']
    }
  },
  {
    name: 'board_assign_child',
    description:
      '改一张卡的**归属**：把工作项挂进某张归类（`parentId` = 归类卡 id）、从归类里移出（`parentId: null`）、' +
      '或换到另一张归类。用于整理已有看板（散卡挂回该属于的归类）或调整拆卡归属。\n\n' +
      '**什么时候用**：给已有卡设 / 清 / 换归属。**建工作项**不用它——`board_create` 传 `parentId` 一步建好。\n\n' +
      '**参数**：`parentId` 必传——`null` 明确表示移出归类；省略或空串会被拒（不猜你是要移出还是忘了填）。' +
      '`target` 是**这张卡当前的**快照（`board_get` 给的五项）；参数 `parentId` 是它要挂过去的目标归类，别把两者看混。\n\n' +
      '**会被拒的情况（按提示补救后再调）**：\n' +
      '· 目标不是有效归类（工作项、老数据里推断不成归类的卡都不能当归类）、目标是自己或自己的工作项 → 拒绝；\n' +
      '· 这张卡自己是归类（名下已有工作项）→ 不能再挂到别的归类下；\n' +
      '· 目标归类还是草稿 → 先让用户确认那张归类再挂；已结项 / 回收站 → 先恢复；\n' +
      '· 跨项目 → 不能挂。\n\n' +
      '**效果**：挂入时排在目标归类现有工作项末尾，工作项状态缺省 `pending`（从别的归类换过来则保留原状态）、' +
      '`draft` 不动（挂入只表示「归这个归类管」，不代表卡成立：草稿卡挂进去仍是草稿，正式卡仍正式）、' +
      '`column` 不变；移出会清掉 `parentId` / `childOrder` / `childState` / `shelvedAt`，' +
      '**不删卡、不改 `draft` 与 `column`**。已在目标归类下时幂等返回、不重排。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '要改归属的卡 id（board_get / board_list / board_search 返回）。' },
        target: BOARD_TARGET_PROP,
        parentId: {
          type: ['string', 'null'],
          description: '目标归类卡 id；传 null 表示从当前归类移出（变成独立卡）。必传，不能省略或传空串。'
        }
      },
      required: ['cardId', 'parentId', 'target']
    }
  },
  {
    name: 'board_set_test_command',
    description:
      '给卡设置 / 清空测试命令（#58 测试门）。卡上配了测试命令后，`board_link_commit` 挂提交与结项前，' +
      '服务层会在当前 HEAD 自动运行一次（已有未过期的通过结果则复用）：只认退出码 0，' +
      '失败 / 超时 / 未执行 / 命令或 HEAD 变了旧结果过期都会拒绝并把 stdout/stderr 尾部回灌给你。\n\n' +
      '- **设置**：传 `command`（如 `npm test`、`npm run test:unit`），可带 `timeoutMs`（缺省 120000，范围 100–600000）。\n' +
      '- **清空**：`command` 传 `null` 或空串（清空后不跑测试、门直接放行；旧卡缺省即未配，不迁移）。\n' +
      '- **执行方式**：命令不经 shell，只拆成「可执行文件 + 参数」；不支持管道 / 重定向 / `&&` / `;` / `$()`，' +
      '复合逻辑请写进 npm 脚本。工作目录取这张卡所属看板项目的根目录（项目没绑定目录时会被拒绝）。\n' +
      '- **什么时候配（#209）**：**有行为类验收标准的卡就配**——`command` 指向本次判据' +
      '（如 `npm test`、`npm run test:unit`）或 npm 脚本，由测试门在当前 HEAD 真跑一遍。' +
      '它与「先失败后通过」的证据链互补：门查历史证据（有没有先红过），`testCommand` 查此刻跑不跑得通。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '卡的 id。' },
        target: BOARD_TARGET_PROP,
        command: {
          type: ['string', 'null'],
          description: '测试命令；传 null 或空串表示清空。必传。'
        },
        timeoutMs: {
          type: ['number', 'null'],
          description: '超时毫秒（可选；缺省 120000，范围 100–600000；null 表示恢复默认）。'
        }
      },
      required: ['cardId', 'target', 'command']
    }
  },
  {
    name: 'board_create_project',
    description:
      '新建一个看板项目（名称 + 可选工作目录）。看板按项目维度组织，AI 要建卡 / 迁卡前若还没有合适的项目，' +
      '用本工具建一个再往里操作（board_create 传 project，或 board_move_card 迁卡到它）。\n\n' +
      '**校验与 createProject 同口径**：名字 trim 后不能为空；同一工作目录下不能重名（撞了会点名是哪个项目）。' +
      '空名 / 重名会如实返回 createProject 的报错原文。\n\n' +
      '**什么时候用**：某个仓库 / 一组独立的活需要单独的看板项目时（例：某仓库的改动要独立成一个看板项目，' +
      '建项目 → 再用 board_move_card 把已有卡迁过去）。\n\n' +
      '**工作目录（root）只记录不探活**：可以稍后再绑。绑了目录后，把该目录挂载为当前工作区，' +
      'board_create 省略 project 就能自动推导到它，board_link_commit 也才能校验提交 sha（未挂载该目录时挂提交会注明「未校验」）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '项目名（必填，trim 后不能为空）。' },
        root: { type: 'string', description: '工作目录（可选）。不传 = 先建名字、之后再绑目录。' }
      },
      required: ['name']
    }
  },
  {
    name: 'board_move_card',
    description:
      '把一张卡的归属迁到另一个项目（单卡 / 归类整体的跨项目迁移）。\n\n' +
      '**工作项（item）**：只迁这一张，改它的 projectId；它原来挂的归类留在旧项目里，所以跨项目后' +
      'parentId / childOrder / childState / 搁置标记一并清空（回执会说明「已从原归类移出」）。\n' +
      '**归类（category）**：连同它名下所有工作项一起迁（工作项仍挂在它名下，parentId 关系不变）。\n\n' +
      '**不动的**：seq / 列（column）/ 草稿状态 / 全部留痕（决策、提交、验收、里程碑、评论）都不变，' +
      '卡还是同一张、号还是那个号。\n' +
      '**会被拒的**：目标项目不存在 / 已归档（卡迁进归档项目会看不见）；卡已结项或进了回收站（不能迁）。\n' +
      '**幂等**：卡本来就在目标项目里 → 明确回「无需迁移」、不写盘。\n\n' +
      '`target` 是**这张卡当前**的快照（board_get 给的五项）；`toProjectId` 是要迁去的项目 id（board_projects 查）。',
    inputSchema: {
      type: 'object',
      properties: {
        cardId: { type: 'string', description: '要迁移的卡 id（board_get / board_list / board_search 返回）。' },
        target: BOARD_TARGET_PROP,
        toProjectId: { type: 'string', description: '要迁往的项目 id（board_projects 返回的）。目标须存在且未归档。' }
      },
      required: ['cardId', 'toProjectId', 'target']
    }
  },
  {
    name: 'knowledge_search',
    description:
      '知识检索（#106）：路 1 本地代码与 AGENTS.md（`path:line` 命中，top-k=5；项目里若有 `notes/` 目录也一并检索），路 2 存量知识' +
      '（结项稳定知识、项目 `notes/implemented` 小节、长期记忆、知识库 items.json）。每次现扫现算，不建索引、不写盘。\n\n' +
      '- 默认 `route: "local"` 不触网；`route: "network"` 时才联网（用当前已连接的 anysearch MCP；' +
      '未连接会在缺口里写明，不会崩）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询词（子串匹配，忽略大小写）。' },
        route: {
          type: 'string',
          enum: ['local', 'network'],
          description: '检索路线：local（默认，本地 + 存量）/ network（含网络调研；引用只来自 extract 读过的页面）。'
        },
        topK: { type: 'number', description: '返回条数上限（可选，默认 5）。' }
      },
      required: ['query']
    }
  },
  {
    name: 'knowledge_get',
    description:
      '按条目 id 或指针读一条知识（#106）。`id` 查 `~/.deva-plus/knowledge/items.json`；`pointer` 支持 ' +
      '`#N`（结项稳定知识）、`memory:<id>`（长期记忆）、`<项目内路径>:<line>`（本地文件片段）、' +
      '`notes/implemented/<file>:<line>`（项目若有 `notes/` 目录，读该文件的所在小节）。只读。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '知识条目 id（`k_` 开头）。' },
        pointer: {
          type: 'string',
          description: '指针（`#N` / `memory:<id>` / `notes/implemented/<file>:<line>` / `path:line`）。id 与 pointer 给一个即可。'
        }
      }
    }
  },
  {
    name: 'knowledge_write',
    description:
      '提议把一条知识入库（#106）：只做预检（标题 ≤60 字 / 正文 ≤1500 字 / 来源规范 / 判重），**不写盘**；' +
      '返回一张 `reqknowledge` 确认卡，用户点「确认入库」才会写 `~/.deva-plus/knowledge/items.json`，点「取消」什么都不留。\n\n' +
      '- 更新已有条目：传 `id`（提议时记下当前 `version` 做乐观锁；确认时版本变了回「已过期」，不覆盖）。\n' +
      '- 取代旧条目：传 `supersedes`（新条目生效、旧条目标 `superseded`，双向链接同一次写）。\n' +
      '- `source`：`{ kind: "closeout-stable" | "notes-implemented" | "memory" | "network" | "manual", cardId?, seq?, pointer?, memoryId? }`，缺省 `manual`。',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '标题（≤60 字）。' },
        body: { type: 'string', description: '正文（≤1500 字）。' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签（可选）。' },
        source: {
          type: 'object',
          description: '来源引用 `{ kind, cardId?, seq?, pointer?, memoryId? }`（可选，缺省 manual）。'
        },
        id: { type: 'string', description: '更新已有条目时的目标 id（可选；不传 = 新增）。' },
        supersedes: { type: 'string', description: '要取代的旧条目 id（可选；新增时用）。' }
      },
      required: ['title', 'body']
    }
  },
  {
    name: 'knowledge_brief',
    description:
      '生成一份上下文简报（#106）：跑本地两路（代码与 AGENTS.md（项目若有 `notes/` 目录也一并扫）+ 存量知识 / items.json）→ 分档 0/1/2 → ' +
      '返回简报 JSON（字段见 `shared/research-brief.ts`）。\n\n' +
      '- 档 0：`trivial: true`（纯问答 / 单行改动），不跑检索，返回空壳。\n' +
      '- 档 1：默认，只跑本地两路，不出确认卡。\n' +
      '- 档 2：本地无命中 / 命中动协议或主进程（`shared/` `main/` `providers/`）/ 新依赖或新算法（`flags.newDepOrAlgo`）/ ' +
      `返工次数 ≥ ${REWORK_RESEARCH_AT}（入参 \`repeatCount\` 显式传，或**不传时服务端按本会话自动数**：上一轮 AI 调过工具之后用户又说「还是没消除 / 又出现了」这类否定式反馈，每条计 1 次；两者取较大者）。` +
      '档 2 **默认自动联网调研**（受每回合预算、24 小时缓存、全局速率约束；' +
      '`config.json` 的 `knowledge.network.enabled=false` 可关）；未做 / 预算用尽 / 失败原因写在 `gaps`，不编引用。' +
      '仅保留的付费、登录、内部数据外发、超预算深度调研会出 `reqresearch` 确认卡。\n' +
      '- 简报另落一份 `data/knowledge/briefs/<sessionId>/<ts>.json`；`reuse` 每条带引用，`gaps` 汇总三路缺口与待模型回填项。\n\n' +
      '**两步走（#100 校验）**：\n' +
      '1. 第一次 `knowledge_brief({ query, flags? })` 生成简报（`rejected` / `selfBuild` / `outOfScope` / `acceptance` / `terms` / `restatement` / `externalAcceptance` / `clarifications` 为空，`gaps` 会列缺哪几项）。\n' +
      '2. 按简报与 `gaps` 回填后**再调一次**（query 相同）：带 `rejected` / `selfBuild` / `outOfScope` / `acceptance` / `terms` / `restatement` / `externalAcceptance`（有歧义再带 `clarifications`），' +
      '改界面任务再带 `compare: { current, add }`（`baseline` 由生成器给）。工具会把回填字段合进简报 → 跑校验 → ' +
      '不通过回 `isError` 并逐条列问题（不落盘）；**通过才落盘并标「本轮已通过」**，本轮随后的 `write_file` / `edit_file` 才能放行。\n' +
      '回填要点：`restatement` 用上面 `terms` 的词重写需求（reframe）；`externalAcceptance` 写除你我之外能证明结果的测试 / 命令 / 观察（sharpen）；' +
      '`terms` 每条给四要素 `plain`（一句话意思）+ `quote`（需求原话片段）+ `sourceRef`（可核的业界出处）+ `askFor`（用它能让 agent 去要什么）；' +
      '需求有多种解法时先列 2–3 个候选再 `ask_user`，问过才把 `clarifications: [{ question, chosen }]` 填上；属于偏好、实验定不了的选择留给用户；' +
      '每条引用都要是本会话真读过 / 抓过的（`path:line` 的行号要在已读区间内、网址要 `web_fetch` 过）；' +
      '`selfBuild` 非空、`terms` 里 `coined: true` 的自造词，都要本轮先用 `ask_user` 让用户拍板；' +
      '`compare.add` 每条 `{ text, inBaseline, confirmed? }`，`inBaseline: false`（基线里没有）的须用户确认后写 `confirmed: true`。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '这次简报为哪个需求 / 问题出（查询词）。' },
        trivial: { type: 'boolean', description: '调用方显式标 trivial（纯问答 / 单行改动）→ 档 0，不跑检索。' },
        networkApproved: { type: 'boolean', description: '档 2 默认自动联网；仅显式传 false 才关闭（通常不用传）。' },
        repeatCount: {
          type: 'number',
          description: `返工次数。**不传时由服务端按本会话自动统计**（上一轮 AI 调过工具之后用户又说「还是没消除 / 又出现了」这类否定式反馈，每条 1 次）；显式传入与自动值取较大者。≥ ${REWORK_RESEARCH_AT} 升档 2。`
        },
        flags: {
          type: 'object',
          description: '模型回填的 flags：`{ newDepOrAlgo?: boolean, needsCompare?: boolean }`。',
          properties: {
            newDepOrAlgo: { type: 'boolean', description: '含新依赖 / 新算法 / 选型 → 档 2。' },
            needsCompare: { type: 'boolean', description: '改界面（要基线对照）→ 简报填 compare。' }
          }
        },
        rejected: { type: 'array', items: { type: 'string' }, description: '回填：考虑过什么、为什么不选（至少 1 条）。' },
        selfBuild: { type: 'string', description: '回填：自研理由（前四类为何都不行）；没有自研给空串。非空时本轮须先经 ask_user 让用户拍板。' },
        outOfScope: { type: 'array', items: { type: 'string' }, description: '回填：不做什么（至少 1 条）。' },
        acceptance: {
          type: 'array',
          items: { type: 'string' },
          description:
            '回填：验收标准（正常 / 空 / 长 / 错 / 重复 / 并发 / 审美与操作便利，至少 1 条）。' + ACCEPTANCE_RULE
        },
        restatement: {
          type: 'string',
          description: '回填：用上面 terms 的术语重写后的需求（light / full 必填，非空）。'
        },
        externalAcceptance: {
          type: 'array',
          items: { type: 'string' },
          description: '回填：外部可验证的验收（除你我之外什么能证明结果正确，如测试 / 命令 / 观察；light / full 必填，至少 1 条）。'
        },
        clarifications: {
          type: 'array',
          description: '回填：澄清过的歧义（有多解先列 2–3 个候选再 ask_user，本轮真问过才准填；[{ question, chosen }]）。',
          items: {
            type: 'object',
            properties: {
              question: { type: 'string', description: '问用户的歧义点。' },
              chosen: { type: 'string', description: '用户选定 / 采纳的做法。' }
            },
            required: ['question', 'chosen']
          }
        },
        terms: {
          type: 'array',
          description:
            '回填：关键概念的业界叫法与出处（至少 1 条）。full 档每条须给 plain / quote / sourceRef / askFor 四要素（自造词免 sourceRef，但要本轮先 ask_user 让用户确认）。',
          items: {
            type: 'object',
            properties: {
              term: { type: 'string', description: '业界已有叫法（中文为主，英文原词括注）。' },
              source: {
                type: 'string',
                description: '出处的文字说明（标准 / 文档 / 仓内既有命名）。不参与引用核验（要核验请填 sourceRef），但以「自造」开头视同 coined（按自造词处理）。'
              },
              coined: { type: 'boolean', description: '是不是自造词；true 时本轮须先经 ask_user 让用户确认。' },
              plain: { type: 'string', description: '用一句话说清这个词是什么意思。' },
              quote: { type: 'string', description: '需求原话里被这个词命名的片段。' },
              sourceRef: {
                type: 'string',
                description: '业界出处的可核引用（path:line / #N / k_xxx / 本会话抓过的网址）；只有它被核验。自造词免填。'
              },
              askFor: { type: 'string', description: '用它之后能让 agent 去要什么。' }
            },
            required: ['term']
          }
        },
        compare: {
          type: 'object',
          description: '回填：基线对照（改界面任务必填）。`baseline` 由生成器给，这里只填 `current` 与 `add`。',
          properties: {
            current: { type: 'array', items: { type: 'string' }, description: '现状有什么。' },
            add: {
              type: 'array',
              description: '要加什么；每条 `{ text, inBaseline, confirmed? }`。',
              items: {
                type: 'object',
                properties: {
                  text: { type: 'string', description: '要加的做法，一句话。' },
                  inBaseline: { type: 'boolean', description: '基线（baseline 的引用文件）里有没有同类做法。' },
                  confirmed: { type: 'boolean', description: '基线里没有（inBaseline: false）且用户已确认要加时写 true。' }
                },
                required: ['text', 'inBaseline']
              }
            },
            noBaseline: {
              type: 'boolean',
              description: '本机确实没有可对照的基线（本地检索零命中）时置 true，校验器不再硬卡 baseline 非空；有基线时不要填。'
            }
          }
        },
        extraReuse: {
          type: 'array',
          description: '回填：模型自己查到的仓内实现（每条也要过引用溯源核验）。',
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: '复用对象，一句话。' },
              ref: { type: 'string', description: '引用指针：`path:line` / `#N` / `k_xxx` / URL。' },
              kind: { type: 'string', enum: ['repo', 'baseline', 'standard', 'library'], description: '五级来源里的哪一级。' }
            },
            required: ['text', 'ref']
          }
        }
      },
      required: ['query']
    }
  },
  {
    name: 'release_summary',
    description:
      '变更汇总（只读聚合）：列出「上次发版以来做了什么」。按看板项目的仓库目录认仓库，基线按版本序取最新 ' +
      '`v*` tag（无 tag / tag 不是 HEAD 祖先时退回 main 并说明），区间 `基线..HEAD`。返回：功能线（按卡聚合 + ' +
      '无卡号按 `type(scope)` 归并）、半成品（卡未结项 / 列实现中待澄清 / 验收 pending 或 fail / 测试门未过或过期 / ' +
      '缺留痕 / 有无关联提交）、新建卡（`createdAt >= 基线提交时间`，含需求与 Bug、归类单列）、未完成归类' +
      '（`incomplete`：本次发版涉及、仍有未完成工作项的归类及工作项清单）、未提交改动统计。' +
      '`incomplete` 非空表示本次涉及的归类还有未完成的工作项：**发版前必须停下等用户确认或豁免**，不能直接发版；' +
      '把清单原样告诉用户，等用户明确说可以发（或豁免哪些）再继续。' +
      '与界面「变更记录」面板走同一个函数，同 HEAD 下回执与面板数据逐字段相等。',
    inputSchema: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: '仓库目录（看板项目绑定的根目录）。省略则按当前挂载目录推导；推导不出再用第一个绑定目录的项目。'
        }
      }
    }
  }
]

/**
 * 按需加载的工具（见 tool-search.ts）：不常用、说明又长。工具表里只有这句描述（写清做什么、什么时候用）与参数骨架，
 * 完整定义由 tool_search 给出；没查就调用会被拦下并附上用法，故执行前模型必定看过完整定义。
 */
const DEFERRED: Record<string, { brief: string; guide?: string }> = {
  browser: { brief: BROWSER_BRIEF, guide: BROWSER_GUIDE },
  create_skill: { brief: '创建并启用一个单文件技能（Skill）。仅在用户明确想创建技能时使用。' },
  propose_agent: { brief: '用户想通过对话创建一个角色（Agent）时，生成一张角色名片供用户确认。' },
  create_task: {
    brief:
      '为用户创建定时任务（周期执行或一次性，如「每天 10 点发我热点新闻」「下午 5 点提醒我开会」）：生成一张确认名片，用户确认后才真正创建。'
  },
  create_mcp: { brief: '把一个 MCP 服务接入 Deva：写入配置并启用。仅在用户明确想接入某个 MCP 服务时使用。' },

  /*
   * **看板工具不在这里**（#91）：20 个 board_* 一律常驻，工具表里给完整定义。
   *
   * 为什么不再按需加载：全量展开约 2.6 万字符（约 7k tokens），比 Anthropic 给出的按需加载门槛
   * （定义总量 >10K tokens 才划算）低一档；而每次新会话第一次调看板工具都要先 tool_search，
   * 白亏一次往返——模型因此宁愿用 `node -e readFileSync('board.json')` 绕过工具（#91 的起因）。
   * 跨工具的 `BOARD_GUIDE` 改由 `registerResidentUsage` 登记、随消息下发一次（见 `tool-search.ts`
   * 的 `residentGuidePart`），既不丢、也不在 20 个工具里各占一份。
   *
   * `board_update` 一直在常驻表里，不受影响。
   */
}

export const toolSpecs: ToolSpec[] = fullToolSpecs.map((t) => {
  const d = DEFERRED[t.name]
  return d ? deferTool(t, d.brief, d.guide) : t
})

/*
 * #91：看板工具常驻，但它们共享的那段跨工具约定（`BOARD_GUIDE`）不能塞进 20 个工具描述里各一份。
 * 登记成「常驻工具的补充说明」：工具表只带各工具自己的定义，`BOARD_GUIDE` 由 `residentGuidePart`
 * 随消息下发一次（压缩 / 删轮抹掉后自动补发，机制同技能清单，见 `listing.ts`）。
 * 同时 `toolUsage` 对常驻工具也返回完整用法——`tool_search` 与判据读的是同一份文本。
 */
for (const t of fullToolSpecs) {
  if (t.name.startsWith('board_')) registerResidentUsage(t, BOARD_GUIDE, 'board-guide')
}

/**
 * exit_plan 工具规格。常驻主轮工具集：模型对非平凡任务先只读调研，再调用它提交计划待用户批准。
 * 该工具在 runAgentLoop 内「闸门前特判」，不走 executeTool、不授予任何能力——批准仅让循环继续执行。
 */
export function buildPlanTool(): ToolSpec {
  return {
    name: 'exit_plan',
    description:
      '完成只读调研后调用此工具提交你的实施计划，等待用户批准。把面向用户的完整计划（Markdown 正文）放进 plan 参数。\n' +
      '**计划必须含四个小标题段**（缺段会被直接拒、不弹计划卡；`strict` 档每段正文还要求不少于 20 字）：' +
      '`## 复用调研`（查过哪些仓内已有实现 / 基线 / 标准 / 成熟库可复用，各自在哪）、' +
      '`## 否决的替代方案`（至少一条考虑过但没选的方案及否掉的原因）、' +
      '`## 验收标准`（正常 / 空 / 长 / 错 / 重复 / 并发，可执行可测）、' +
      '`## 不做什么`（明确不做的边界）。\n' +
      '`## 验收标准` 那一段按验收口径写：' + ACCEPTANCE_RULE + '\n' +
      '提交前须先用 ask_user 澄清所有影响方案的未决问题，得到答复后再提交（不要与 ask_user 在同一次回复中调用）；计划中不得留有待用户回答的问题，确需假设的写成「默认采用 X」。不要用 ask_user 询问「计划是否可行」，征求批准正是本工具的职责。调用即暂停：用户批准后你直接按此计划执行，无需再次征求授权；用户若选择继续完善，结果里会附上用户的回复（修改意见或提问），请据此回应、需要时调整后重新提交；未附回复时等待用户的下一条消息，在收到反馈前不要重复调用。用户若忽略计划，不要执行，也不要重新提交。',
    inputSchema: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: '面向用户批准的完整实施计划，Markdown 格式。' }
      },
      required: ['plan']
    }
  }
}

/**
 * todo_write 工具规格。常驻主轮工具集：模型在多步任务里列出并逐项勾选待办清单（或取消不再进行的清单），
 * 界面以进度胶囊显示。
 * 在 runAgentLoop 内「闸门前特判」，只写会话边车（StoredSession.todos），不走 executeTool、无任何副作用。
 */
export function buildTodoTool(): ToolSpec {
  return {
    name: 'todo_write',
    description:
      '创建并维护当前任务的待办清单，界面会在输入框上方以进度胶囊实时显示给用户。' +
      '适用：需要 3 步及以上的多步骤任务、计划获批后开始执行、用户一次交代了多件事。不适用：单步或琐碎的任务、纯答疑。' +
      '每次调用都传**完整**清单（整表覆盖，不是增量）；同一时刻只保留一项 in_progress；开始某项前先把它标为 in_progress，' +
      '做完立即标为 completed（别攒到最后一起勾），最后一项也在写最终回复之前勾掉，不要写完回复再补勾；' +
      '执行中发现新步骤随时补进清单，不再需要的项直接删掉。' +
      '某项受阻或失败时保持 in_progress，并新增一项写明要解决的问题，切勿谎报完成。' +
      '清单全部完成后界面会把它收成一张「已完成清单」卡；之后开始另一件事直接写新清单即可。' +
      '任务被暂停、用户转向别的事而不再进行当前清单时，传 cancel: true 取消它（无需 todos）。',
    inputSchema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: '完整的待办清单，按执行顺序排列。',
          items: {
            type: 'object',
            properties: {
              content: {
                type: 'string',
                description: '这一项要做的事：简短的祈使句（如「实现登录接口」）。'
              },
              status: {
                type: 'string',
                enum: ['pending', 'in_progress', 'completed'],
                description: 'pending=待办 / in_progress=进行中（同一时刻只一项）/ completed=已完成。'
              }
            },
            required: ['content', 'status']
          }
        },
        title: {
          type: 'string',
          description: '清单标题，概括这件事（如「实现登录功能」）。新开清单时给出，更新时可省略。'
        },
        new_list: {
          type: 'boolean',
          description: '当前清单尚未完成、却要放下它另起一件新事时传 true；平常更新省略。'
        },
        cancel: {
          type: 'boolean',
          description: '取消当前清单（不再进行这项任务）时传 true，此时省略 todos；平常更新省略。'
        }
      }
    }
  }
}

/**
 * 工具敏感度分类，供权限闸门判定：read 恒放行，edit=项目内写入，exec=执行类（命令执行），
 * mcp=外部 MCP 服务暴露的工具（默认 ask，可按会话记住；结果恒作数据）。
 */
export type ToolCategory = 'read' | 'edit' | 'exec' | 'mcp'

// 内置工具的分类（read / edit / exec）登记在 tool-catalog.ts。

/** 已连接 MCP 服务注册的命名空间化工具名（serverId__toolName）。连接时注册、断开时反注册。 */
const mcpToolNames = new Set<string>()
export function registerMcpToolNames(names: string[]): void {
  for (const n of names) mcpToolNames.add(n)
}
export function unregisterMcpToolNames(names: string[]): void {
  for (const n of names) mcpToolNames.delete(n)
}
export function isMcpTool(name: string): boolean {
  return mcpToolNames.has(name)
}

export function toolCategory(name: string): ToolCategory {
  // 内置工具按目录表分类；已连接的 MCP 工具、未知 / 幻觉工具名一律按 mcp 走闸，绝不默认成 read 自动放行——关后门。
  // 目录表里没填分类的内置工具（create_skill、写 / 删记忆等）同样落此分支：交互对话照常执行（不弹授权框），
  // 密封执行由 sealed.ts 的禁用清单拒绝。
  return builtinCategory(name) ?? 'mcp'
}

export interface ToolContext {
  /** 挂载的工作区（项目）：项目说明、项目私有记忆只认它；null = 没挂载。 */
  workspaceRoot: string | null
  /**
   * **项目记忆根**（spec §1.4 的 M1，与 workspaceRoot 不同）：worktree 会话里它是主仓库根（与主仓库共享同一份
   * 项目记忆），其余情况恒等于 workspaceRoot。为什么必填而不是可选：可选的话每个构造点都能悄悄漏掉，而漏掉的
   * 表现是**静默**的——「在 worktree 里读不到主仓库记忆」，没人会报错。必填逼编译器把漏改的地方全指出来。
   * 解析只用 `worktree/scope.ts` 的 `projectMemoryRootOf`。
   */
  memoryScopeRoot: string | null
  /**
   * 当前角色的默认工作区（见 role-home.ts）：没挂载工作区时的相对路径基准与 run_command 工作目录，用到时才创建。
   * 它不是项目，不参与项目说明与项目私有记忆。
   */
  homeDir?: string | null
  /** run_command 与 browser 使用：随 chat:abort 中止正在跑的子进程（杀树）/ 正在等待的浏览器操作。 */
  signal?: AbortSignal
  /** 当前对话：browser 按对话管理标签。 */
  sessionId?: string
  /**
   * 本轮（一条用户发言起的一次 `runTurn`）的 id（#100）：写前拦截 / 上下文简报校验按它切轮。
   * 缺省 = 不知道是第几轮（判据与子调用不传时，按轮状态会每次落到同一个桶里）。
   */
  turnId?: string
  /** 用户在电脑前、可以弹窗请他操作（browser 的 request_login）；定时任务与手机端发起的对话不传。 */
  canPromptUser?: boolean
  /** 当前对话的角色：browser 在浏览器窗口的标签上显示其头像。 */
  personaId?: string
  /**
   * 当前角色**显示名**（给看板评论署名等需要人读的地方用）；缺省回落到 `personaId`。
   *
   * 为什么与 `personaId` 分开：`personaId` 是身份标识（`general`），改名 / 归组 / 权限判断
   * 都靠它，不能拿名字替代——但把它当**显示名**用，用户在看板上看到的是「general」而不是
   * 「Deva」。两者用途不同，所以分两个字段，`id` 永远用前者。
   */
  personaName?: string
  /**
   * 项目成员的会话：browser 请用户在网页上操作（handoff）时不弹浏览器窗口，由主对话输入框上方的通知行提醒，
   * 提示条署成员名；开始等待时调 notify（用户没在看 Deva 时弹系统通知）。
   */
  memberHandoff?: MemberHandoff
  /**
   * 本轮各层记忆（全局 / 本角色 / 项目）的读写方式，见 memory.ts MemoryAccess：主对话全可写，项目成员全局与角色只读、
   * 项目可写，定时任务全只读。缺省 = 不能用记忆（子智能体）。
   */
  memoryAccess?: MemoryAccess
}

export interface ToolResult {
  content: string
  summary: string
  isError?: boolean
  /** 随结果附带的图片（原样进 ToolResultPart.images）；content 仍须有一句文字说明。 */
  images?: ImagePart[]
  /**
   * present_files 成功时交付的文件（绝对路径、已去重）：循环把它记入会话边车 delivered，交付卡据此绘制。
   * 不进模型上下文。
   */
  delivered?: string[]
  /** 结果已告知模型的清单变化（memory_write / memory_delete）：循环原样挂到 tool_result 上，见 listing.ts。 */
  listing?: ListingRecord
  /**
   * 会话内需求卡的**待确认提议种子**（M1，见 req-proposal.ts）：`board_move` 推进过质量门时带出，
   * 由 agent-loop 连同 toolUseId 记进 `StoredSession.reqproposals`（那里才有调用 id）。
   * 与 `delivered` 同一套投递方式：工具层不需要知道自己的 toolUseId。
   */
  reqproposal?: ReqProposalSeed
  /**
   * 「这张卡刚被换列」的**事实**（M1）：`board_move` 回退时带出，agent-loop 据此发 E 卡（`reqmove`）通知。
   * E 卡**不落边车**（方案 §3.5：事已写进 board.json 的 column，刷新后消失是对的），故不带终态。
   */
  reqmoved?: {
    cardId: string
    seq: number
    title: string
    from: 'clarify' | 'clarified' | 'planned' | 'building'
    to: 'clarify' | 'clarified' | 'planned' | 'building'
  }
}

const MAX_READ_BYTES = 2 * 1024 * 1024
/** read_file 读 Office 文件（.docx / .xlsx / .pptx）的体积上限：文件里多是图片，文字只占一小部分。 */
const MAX_OFFICE_BYTES = 50 * 1024 * 1024
/**
 * read_file 文本护栏（对齐 Claude Code Read）：未给 limit 时默认最多读 2000 行；单行超 2000 字符截断；
 * 单次返回超字符上限（≈25k token）直接报错要求缩小范围——宁可让模型多调一次，也不让一次读取吞掉半个上下文窗口。
 */
const READ_DEFAULT_LINES = 2000
const READ_LINE_CHARS_MAX = 2000
const READ_OUTPUT_MAX = 100_000
/** read_file 按扩展名预判为图片的文件放宽体积门槛（读入后会缩放），最终以魔数为准。 */
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp'])
/** 搜索类护栏：目录遍历文件数上限 / glob 返回上限 / grep 匹配行上限。 */
const WALK_MAX = 20_000
const GLOB_RESULT_MAX = 500
const GREP_MATCH_MAX = 200
/** grep 同时读取的文件数。 */
const GREP_CONCURRENCY = 16
/** web_fetch 护栏：请求超时 / 下载字节上限 / 返回文本字符上限。 */
const WEB_FETCH_TIMEOUT_MS = 30_000
const WEB_FETCH_MAX_BYTES = 5 * 1024 * 1024
const WEB_TEXT_MAX = 100_000
/**
 * run_command 护栏：直接交给模型的输出字符上限（同 CC，超过即全文存文件、只给头尾预览，见 tool-results.ts）/
 * 默认与最长超时 / 捕获字节上限（防暴产出：超过即停止命令）。
 */
const EXEC_OUTPUT_MAX = 30_000
const EXEC_TIMEOUT_DEFAULT = 600_000
const EXEC_TIMEOUT_MAX = 1_800_000
/** 遍历时直接跳过、不进入的噪音目录（`knowledge-local.ts` 的本地检索共用同一张表）。 */
export const IGNORE_DIRS = new Set([
  'node_modules', '.git', 'dist', 'out', 'build', '.next', 'coverage',
  '.cache', '.turbo', '.output', 'target', '.venv', '__pycache__', '.idea', '.vscode'
])

export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

/** \r\n、孤立 \r（老式 Mac）统一为 \n。 */
function normEol(s: string): string {
  return s.replace(/\r\n|\r/g, '\n')
}

/** 文件的主导换行风格：CRLF 行数不少于纯 LF 行数即视为 CRLF；无换行按 LF。 */
function dominantEol(text: string): '\r\n' | '\n' {
  const crlf = (text.match(/\r\n/g) || []).length
  const lfOnly = (text.match(/\n/g) || []).length - crlf
  return crlf > 0 && crlf >= lfOnly ? '\r\n' : '\n'
}

/** 文件是否以 UTF-8 BOM 开头（只读前 3 字节）；不存在或读不了按否。 */
async function hasUtf8Bom(abs: string): Promise<boolean> {
  const fh = await fs.open(abs, 'r').catch(() => null)
  if (!fh) return false
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(3), 0, 3, 0)
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
  } finally {
    await fh.close()
  }
}

/**
 * 展开开头的 `~`（`~`、`~/x`、Windows 下 `~` 加反斜杠）为用户主目录。
 * 模型极常写 `~/notes.txt`，而 Node 的 isAbsolute('~/x') 在所有平台都是 false——不展开就会被
 * 当成相对路径：未挂载时拦成挂载卡，挂载后 join 出 `<root>/~/notes.txt` 这种字面量 `~` 目录
 * （ENOENT）。展开必须发生在 isAbsolute 判定之前。
 * 只认不带用户名的形式；`~other/x` 无法可靠解析他人主目录，保持原样按相对路径处理。
 */
function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

/**
 * 「模型给的 path → 绝对路径」的唯一规则：先展开 `~`，绝对路径用之，否则基于项目根。
 * 检查点（writeTargetPath）与执行（resolvePath）必须共用它，否则「备份的落点」与「实际落点」会分叉。
 */
function toAbsPath(root: string | null, p: string): string {
  const raw = expandHome(p)
  return isAbsolute(raw) ? resolve(raw) : root ? join(root, raw) : resolve(raw)
}

/**
 * 文件工具的路径解析（读写共用）：把 path 解析为绝对路径。
 * 不设任何路径限制（2026-10-09 起）：不校验受信根，凭据目录、~/.deva-plus、.git 一律可读写。
 */
function resolvePath(root: string | null, p: unknown): string {
  if (typeof p !== 'string' || !p.trim()) throw new Error('缺少有效的 path 参数')
  // 没有基准 + 相对路径：不该发生（没挂载时有角色的默认工作区，见 role-home.ts）。旧行为是悄悄落到应用自身的
  // process.cwd()——读多半 ENOENT、写则**静默成功**在谁也找不到的地方。一律明确报错，让模型改用绝对路径。
  if (!root && !isAbsolute(expandHome(p)))
    throw new Error('当前没有工作目录，相对路径没有基准：请改用绝对路径（~/ 开头的主目录路径亦可）。')
  return toAbsPath(root, p)
}

/**
 * 写入类工具（write_file / edit_file）的目标：目标文件绝对路径 abs 与其父目录 dir。
 * 供文件检查点在写入前备份原文件；路径解析规则与 resolvePath 完全一致（相对路径基于项目根）。
 * 非写入类或缺 path → null。
 */
export function writeTargetPath(
  name: string,
  args: unknown,
  root: string | null
): { abs: string; dir: string } | null {
  if (!EDIT_TOOLS.has(name)) return null
  const a = (args ?? {}) as Record<string, unknown>
  const p = a.path
  if (typeof p !== 'string' || !p.trim()) return null
  const abs = toAbsPath(root, p)
  return { abs, dir: dirname(abs) }
}

/** present_files 一次最多交付的文件数。 */
const PRESENT_MAX = 20

/** 解析「搜索根目录」（读取语义）：给了 path 用之，否则回落项目根；两者皆缺则报错。 */
/**
 * grep / glob 结果里展示的路径：在项目根内给相对项目根的 posix 路径，否则给绝对路径。
 * 与 read_file 的解析基准一致，模型可原样拿去读；若相对搜索目录给出，传了 path 时就对不上了。
 */
function displayPath(root: string | null, abs: string): string {
  if (root) {
    const rel = relative(resolve(root), abs)
    if (rel && !/^\.\.([\\/]|$)/.test(rel) && !isAbsolute(rel)) return rel.replace(/\\/g, '/')
  }
  return abs
}

function resolveReadDir(root: string | null, p: unknown): string {
  if (typeof p === 'string' && p.trim()) return resolvePath(root, p)
  if (!root) throw new Error('未打开项目，且未提供 path')
  return resolve(root)
}

function toInt(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? Math.floor(n) : null
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 宽容地编译 grep 的 pattern，避免模型常见写法直接报「正则错误」浪费一轮：
 * - 前缀 `(?i)`（ripgrep / Python 风格）转为 i 标志；
 * - 先带 u 标志编译，让 `\p{Han}` 等生效（不带 u 时会被当成字面 `p{Han}`、静默无匹配），失败再去掉 u；
 * - 仍不是合法正则（如 `foo(`、`[0-9`、`*.ts`）则按纯文本搜索，并在结果里注明。
 */
function compileGrepPattern(pattern: string, ignoreCase: boolean): { re: RegExp; note?: string } {
  let src = pattern
  let flags = ignoreCase ? 'i' : ''
  if (src.startsWith('(?i)') && src.length > 4) {
    src = src.slice(4)
    if (!flags.includes('i')) flags += 'i'
  }
  try {
    return { re: new RegExp(src, flags + 'u') }
  } catch {
    // 落到不带 u 的编译
  }
  try {
    return { re: new RegExp(src, flags) }
  } catch (e) {
    return {
      re: new RegExp(escapeRe(src), flags),
      note: `（pattern 不是合法的 JS 正则：${(e as Error).message}；已按纯文本搜索）`
    }
  }
}

/**
 * 把 glob 模式编译为正则（匹配 posix 相对路径）。支持子集：
 * `**`（跨目录任意层级）、`*`（单层任意）、`?`（单字符）、`{a,b,c}`（字面量分支）。
 * 足够覆盖 **\/*.ts、src/**\/*.{ts,tsx} 这类日常用法；不支持字符类/否定等高级语法。
 */
function globToRegExp(glob: string): RegExp {
  const g = glob.replace(/\\/g, '/')
  let re = ''
  let i = 0
  while (i < g.length) {
    const c = g[i]
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:[^/]*/)*' // **/ → 零或多段目录
          i += 3
        } else {
          re += '.*' // ** → 任意（含 /）
          i += 2
        }
      } else {
        re += '[^/]*' // * → 单层任意
        i += 1
      }
    } else if (c === '?') {
      re += '[^/]'
      i += 1
    } else if (c === '{') {
      const end = g.indexOf('}', i)
      if (end === -1) {
        re += '\\{'
        i += 1
      } else {
        const parts = g.slice(i + 1, end).split(',').map((s) => escapeRe(s))
        re += '(?:' + parts.join('|') + ')'
        i = end + 1
      }
    } else {
      re += escapeRe(c)
      i += 1
    }
  }
  return new RegExp('^' + re + '$')
}

/** 一层 .gitignore：规则相对其所在目录 base 匹配。 */
interface IgnoreLayer {
  base: string
  ig: Ignore
}

async function loadIgnoreLayer(dir: string): Promise<IgnoreLayer | null> {
  try {
    return { base: dir, ig: ignore().add(await fs.readFile(join(dir, '.gitignore'), 'utf8')) }
  } catch {
    return null
  }
}

/** 按 git 的叠加语义判定：由浅到深逐层套用，深层的命中（含 ! 反选）覆盖浅层。 */
function isIgnoredBy(layers: IgnoreLayer[], abs: string, isDir: boolean): boolean {
  let ignored = false
  for (const l of layers) {
    const rel = relative(l.base, abs).split(sep).join('/') + (isDir ? '/' : '')
    const r = l.ig.test(rel)
    if (r.ignored) ignored = true
    else if (r.unignored) ignored = false
  }
  return ignored
}

/**
 * dir 的祖先目录（仓库根 → dir 的父目录）上的 .gitignore 层：从子目录开始搜也要遵守上层规则。
 * dir 不在 git 仓库内则为空：上溯不越过仓库根，免得套用无关上层目录（如用户主目录）里的 .gitignore。
 */
async function ancestorIgnoreLayers(dir: string): Promise<IgnoreLayer[]> {
  const exists = (p: string): Promise<boolean> =>
    fs.stat(p).then(
      () => true,
      () => false
    )
  const chain: string[] = []
  let cur = resolve(dir)
  let inRepo = await exists(join(cur, '.git'))
  while (!inRepo) {
    const parent = dirname(cur)
    if (parent === cur) return []
    cur = parent
    chain.unshift(cur)
    inRepo = await exists(join(cur, '.git'))
  }
  const layers = await Promise.all(chain.map(loadIgnoreLayer))
  return layers.filter((l): l is IgnoreLayer => l !== null)
}

/**
 * 逐个产出受信根内的文件（相对 posix 路径），跳过噪音目录；至多 WALK_MAX 个。
 * 边走边产出：调用方够数即可停下，不必先走完整棵树。
 * gitignore=true 时遵守搜索根及其下各层的 .gitignore，在 git 仓库内还套用上层目录（至仓库根）的；
 * 与 ripgrep 不同，不在仓库内也读（如下载解压的源码包）。显式指定的搜索根本身被上层忽略时（如直接搜
 * build/）不套上层规则，照常搜索——那是用户 / 模型明确要看的地方。
 */
async function* walkFiles(
  root: string,
  gitignore = false
): AsyncGenerator<{ abs: string; rel: string }> {
  let count = 0
  let base: IgnoreLayer[] = []
  if (gitignore) {
    base = await ancestorIgnoreLayers(root)
    if (isIgnoredBy(base, root, true)) base = []
  }
  async function* walk(
    dir: string,
    rel: string,
    layers: IgnoreLayer[]
  ): AsyncGenerator<{ abs: string; rel: string }> {
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    if (gitignore) {
      const own = await loadIgnoreLayer(dir)
      if (own) layers = [...layers, own]
    }
    for (const e of entries) {
      if (count >= WALK_MAX) return
      const childAbs = join(dir, e.name)
      const childRel = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue
        if (layers.length && isIgnoredBy(layers, childAbs, true)) continue
        yield* walk(childAbs, childRel, layers)
      } else if (e.isFile()) {
        if (layers.length && isIgnoredBy(layers, childAbs, false)) continue
        count++
        yield { abs: childAbs, rel: childRel }
      }
    }
  }
  yield* walk(root, '', base)
}

/** 一次收齐 walkFiles 的结果（glob 要按修改时间排序，须先拿到全部）。 */
async function collectFiles(root: string): Promise<{ abs: string; rel: string }[]> {
  const out: { abs: string; rel: string }[] = []
  for await (const f of walkFiles(root)) out.push(f)
  return out
}

/** 从响应体读取至多 cap 字节（超出即取消流），避免超大页面撑爆内存。 */
async function readCapped(res: Response, cap: number): Promise<Buffer> {
  const reader = res.body?.getReader()
  if (!reader) {
    const ab = await res.arrayBuffer()
    return Buffer.from(ab).subarray(0, cap)
  }
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    if (value) {
      chunks.push(value)
      total += value.length
      if (total >= cap) {
        try {
          await reader.cancel()
        } catch {
          /* 忽略取消异常 */
        }
        break
      }
    }
  }
  return Buffer.concat(chunks).subarray(0, cap)
}

function safeFromCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return ''
  try {
    return String.fromCodePoint(cp)
  } catch {
    return ''
  }
}

/** 解码常见 HTML 实体（含十进制/十六进制数字实体）。&amp; 放最后解，避免二次解码。 */
function decodeEntities(s: string): string {
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/gi, '&')
}

/**
 * 手写 HTML → 纯文本（零依赖）：抽取 <title>，剥离 script/style/注释/head，
 * 块级标签转换行，去尽剩余标签，解码实体，折叠空白。够用于读文档/正文，不求排版还原。
 */
function htmlToText(html: string): { title: string | null; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : null
  let s = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
  // 块级/换行类标签（开合皆算）→ 换行
  s = s.replace(
    /<\/?(?:br|p|div|li|tr|h[1-6]|section|article|header|footer|ul|ol|table|blockquote|pre)[^>]*>/gi,
    '\n'
  )
  s = s.replace(/<[^>]+>/g, ' ') // 去尽剩余标签
  s = decodeEntities(s)
  s = s
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text: s }
}

/* `execCapture` / 杀树 / MSYS tag 找回 / 执行 env 已抽到 `./proc-exec.ts`（纯 Node，QA 可复用）：
   原 `run_command` 仍 `await execCapture(...)`，行为不变；`EXEC_CAPTURE_BYTES` 从那里 import 供状态提示。 */

/**
 * [二开] `run_command` 里跑了 `git commit` 且成功后，按提交信息里的 `#N` 自动挂到看板卡
 * （#23 步骤 7）。
 *
 * **只在提交成功之后做**：失败的 `git commit` 没有新提交，`rev-parse HEAD` 会拿到旧 HEAD、
 * 把卡挂错提交。非 commit 命令零开销（正则不命中直接返回，不 spawn 任何进程）。
 *
 * 与 `git.ts` 的 `git:commit` 那条路互补：那边是人从 Git 面板提交（无会话上下文），
 * 这边是 AI 用 `run_command` 提交（带 `ctx.sessionId`，能顺带认领）。
 */
/* git commit 的判定正则挪到 `quality-guard.ts`（#100 的提交门与这里共用同一份，避免两份漂移）。 */

async function autoCaptureCommitFromCommand(
  command: string,
  cwd: string,
  ctx: ToolContext,
  signal?: AbortSignal
): Promise<void> {
  if (!GIT_COMMIT_RE.test(command)) return
  try {
    const shaR = await execCapture('git rev-parse HEAD', cwd, 5000, signal)
    const sha = (shaR.out ?? '').trim()
    if (shaR.code !== 0 || shaR.spawnError || shaR.aborted || !sha) return
    const msgR = await execCapture('git log -1 --format=%B', cwd, 5000, signal)
    if (msgR.code !== 0 || msgR.spawnError || msgR.aborted) return
    captureCommit({
      dir: cwd,
      message: msgR.out,
      sha,
      sessionId: ctx.sessionId,
      personaId: ctx.personaId
    })
  } catch (err) {
    /* 留痕失败绝不影响命令本身的结论（提交已经成功）。 */
    console.warn(`[board] run_command 自动留痕失败：${(err as Error)?.message ?? err}`)
  }
}

/**
 * read_file 的文本结果：按 offset / limit 取一段，带行号返回（超长行截断、超出单次上限报错）。
 * extraNote：附在结尾说明里的一句（如 Office 文件「这是提取的纯文字」）。
 */
function numberedText(text: string, a: Record<string, unknown>, extraNote?: string): ToolResult {
  // 行终止符统一：\r\n、孤立 \r（老式 Mac）、\n 一律视为换行，行内容不含 \r——
  // 与 GUI 显示、grep 行号、edit_file 匹配保持一致（此前 split('\n') 会把 \r 留在行内，
  // 显示层不可见却参与匹配，导致「所见非所匹配」）。
  const lines = text.split(/\r\n|\r|\n/)
  // 文件以换行结尾会在 split 后多出一个空尾元素（幽灵空行）——去掉这个由末尾终止符产生的空行。
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  const total = lines.length
  const start = Math.min(Math.max(1, toInt(a.offset) ?? 1), total)
  const lim = toInt(a.limit)
  const end = Math.min(start - 1 + (lim && lim > 0 ? lim : READ_DEFAULT_LINES), total)
  let clipped = 0
  const numbered = lines
    .slice(start - 1, end)
    .map((ln, i) => {
      if (ln.length > READ_LINE_CHARS_MAX) {
        clipped++
        ln = `${ln.slice(0, READ_LINE_CHARS_MAX)}…（本行共 ${ln.length} 字符，已截断）`
      }
      return `${String(start + i).padStart(6, ' ')}\t${ln}`
    })
    .join('\n')
  if (numbered.length > READ_OUTPUT_MAX)
    return {
      content: `（第 ${start}–${end} 行共约 ${numbered.length} 字符，超过单次读取上限 ${READ_OUTPUT_MAX} 字符，未返回；请用 offset/limit 缩小范围，或用 grep 定位所需内容）`,
      summary: '读取范围过大',
      isError: true
    }
  const notes: string[] = []
  if (end < total)
    notes.push(`仅显示第 ${start}–${end} 行（共 ${total} 行）；如需后续内容，用 offset=${end + 1} 继续读取。`)
  if (clipped) notes.push(`有 ${clipped} 行超过 ${READ_LINE_CHARS_MAX} 字符，已截断显示。`)
  if (extraNote) notes.push(extraNote)
  const ranged = start > 1 || end < total
  return {
    content: (numbered || '（空文件）') + (notes.length ? `\n\n（${notes.join('')}）` : ''),
    summary: ranged ? `第 ${start}–${end}/${total} 行` : `${total} 行`
  }
}

/** read_file 的图片分支：整形（必要时缩放）后作为图片块返回，content 只留一句文字说明。 */
function readImageResult(buf: Buffer, mime: ImageMime, abs: string): ToolResult {
  const img = prepareImage(buf, mime, basename(abs))
  if (!img.ok) return { content: `（${img.reason}）`, summary: '图片无法发送', isError: true }
  const dims = img.width && img.height ? `${img.width}×${img.height}` : ''
  const sent = img.resized
    ? `，已缩放为 ${img.sentWidth}×${img.sentHeight}（${formatBytes(img.sentBytes)}）发送`
    : ''
  return {
    content: `[图片] ${abs}（${mime}${dims ? `，${dims}` : ''}，${formatBytes(buf.length)}${sent}）。图片内容已随本结果附上。`,
    summary: dims ? `图片 ${dims}` : '图片',
    images: [img.part]
  }
}

/** 系统 / 网络错误码 → 一句话原因（工具失败时界面上红字显示的就是它）。 */
const ERROR_REASONS: Record<string, string> = {
  ENOENT: '路径不存在',
  EACCES: '没有权限',
  EPERM: '没有权限',
  EISDIR: '这是目录，不是文件',
  ENOTDIR: '路径中有一段不是目录',
  EBUSY: '文件被占用',
  EEXIST: '已存在',
  ENOTFOUND: '域名解析失败',
  ECONNREFUSED: '连接被拒绝',
  ECONNRESET: '连接被中断',
  ETIMEDOUT: '连接超时'
}

/**
 * 工具抛错时给界面的简短原因（摘要）：常见错误码译成一句话；其余取报错首行、截到 40 字。
 * 界面直接把它当原因显示（不再加「失败：」前缀），所以不能只写「失败」。fetch 的网络错误码在 cause 上。
 */
function errorSummary(e: unknown): string {
  const err = e as (Error & { code?: string; cause?: { code?: string } }) | undefined
  const reason = ERROR_REASONS[err?.code ?? ''] ?? ERROR_REASONS[err?.cause?.code ?? '']
  if (reason) return reason
  const line = String(err?.message ?? e).split('\n')[0].trim()
  return line.length > 40 ? `${line.slice(0, 40)}…` : line || '失败'
}

/**
 * 内置工具的执行入口：名字 → 处理函数。抛出的异常由 executeTool 统一兜成失败结果。
 * 新增内置工具：在这里加一项，并在 tool-catalog.ts 写清它的权限分类与适用范围。
 */
/* ══════════════════════ 看板工具的实现 ══════════════════════
 *
 * 八个函数对应 `tool-catalog.ts` 里登记的八个工具。共同约定：
 *  - **身份只从 `ctx` 构造**（`aiCaller`），绝不从工具参数读；
 *  - 拒绝时返回 `isError: true` 且把服务层给的 `message` 原样带出来
 *    ——模型要能看到「为什么被拒」，否则它会换个说法重试；
 *  - 输出给人看也给人之外的模型看，用 Markdown 表格 / 列表，别塞 JSON。
 */

/**
 * 工具调用的身份：`{kind:'ai'}`。
 *
 * `ctx.personaId` 是**当前对话绑定的角色**（由主进程在 `chat-turns.ts` 里解析后写进 ToolContext），
 * 不是模型传的。取不到时用 `'agent'` 兜底——它仍不是 `user`，五条黑名单照样生效。
 *
 * ## `id` 与 `name` 用两个字段（别合并）
 *
 * `id` 恒为 `personaId`：它是身份标识，评论的 `authorId`、认领归属、按作者归组都按它比。
 * 拿名字当 id 会让这些判定在改名后全部失配。
 *
 * `name` 优先取 `ctx.personaName`（角色显示名，如「Deva」）；没有才回落到 `personaId`。
 * 早先这里直接用了 `personaId`，于是 AI 写的评论在界面上署名成 `general`——
 * 用户看到的是一个内部 id。M2 起 AI 评论（退回依据）会常态化出现在卡上，必须改正。
 */
function aiCaller(ctx: ToolContext): BoardCaller {
  const id = ctx.personaId ?? 'agent'
  return { kind: 'ai', id, name: ctx.personaName ?? ctx.personaId ?? 'AI' }
}

/**
 * 认领来源（方案第二步）：**从 `ctx` 取会话 id**，不从工具参数取。
 *
 * 为什么必须用 `ctx.sessionId`：认领是「哪个会话在管这张卡」，而工具参数里可能被模型
 * 随意填写——那样任何一次调用都能把卡认领到任意会话上，评论就会跑到别处去唤醒。
 *
 * `sessionId` 缺失时（子智能体那类上下文）**照样传空**，由服务层 `touchClaim` 打 warn：
 * 跳过认领是对的，静默跳过不对。
 */
function claimOf(ctx: ToolContext): BoardClaimSource {
  return { sessionId: ctx.sessionId, personaId: ctx.personaId }
}

/** 把服务层的失败结果转成工具结果（把 message 原样带出来，模型才知道为什么被拒）。 */
function boardFailure<T>(r: BoardWriteResult<T>): ToolResult {
  const reason = r.ok ? '' : r.reason
  const msg = r.ok ? '' : (r.message ?? '')
  return {
    content: `看板操作被拒绝（${reason}）：${msg}`,
    summary: reason === 'forbidden' ? '被权限黑名单拒绝' : '看板操作失败',
    isError: true
  }
}

/**
 * 停滞天数：按「进列时刻」算，缺省回落 `updatedAt`（老数据没有那个字段）。
 *
 * 为什么只认 `enteredColumnAt`：旧名 `columnEnteredAt` 的迁移已在 `board.ts` 的
 * `normalizeCard` 里做完（读进来就搬成新名），到这里卡对象上不会再有旧名。
 * 不在这里再兜一次旧名——那就是兼容层，两处兜底迟早有一处先烂。
 */
function stallDays(c: BoardCard): number {
  const since = c.enteredColumnAt ?? c.updatedAt
  return Math.max(0, Math.floor((Date.now() - since) / 86_400_000))
}

/** 列的中文名：**唯一来源是协议里的 `BOARD_COLUMN_LABEL`**（主进程 / 工具侧共用一份）。 */
const COLUMN_LABEL = BOARD_COLUMN_LABEL

/**
 * 板属的中文名：需求板 / Bug 板。**`board_get` 的「板 / 列」、`board_list` / `board_search` 的行、
 * 建卡提议共用这一处**——#87 之前列表行里根本没有板属，省略 `kind` 混列时模型把 Bug 当需求看。
 */
function kindLabel(kind: BoardCard['kind']): string {
  return kind === 'req' ? '需求' : 'Bug'
}

/** 一张卡的一行摘要（board_list / board_search 共用）。 */
function cardLine(c: BoardCard, projectLabel?: string): string {
  /*
   * **工作项要标明「是哪张卡的第几个工作项」**。`listCards()` 里父子平铺（那是对的：广播与
   * 界面都拿全量），但列表上直接平铺会让模型把它当成独立需求、或者把归类和它的工作项当成
   * 两件不同的事。工作项行用「↳ 工作项（父 #N）+ 工作项状态」代替 `[列]` 与「停滞 N 天」——
   * 进度看 `childState`（用 `board_child_state` 推进）。
   */
  const child = c.parentId ? (cache.get(c.parentId) as BoardCard | undefined) : undefined
  /* #57：有效 cardType 与工作项数一起进列表——模型据此分清「归类容器」与「具体工作项」，别再靠猜。
     老卡（无 cardType）有工作项时按「归类（旧数据推断）」显示，与 board_get / closeoutGate 同口径
     （判法在 `shared/board-protocol.ts` 的 `effectiveCardType`）。 */
  const childCount = c.parentId ? 0 : [...cache.values()].filter((x) => x.parentId === c.id).length
  const effectiveType = effectiveCardType(c, childCount > 0)
  const typeInferred = !c.cardType && effectiveType === 'category'
  const bits = [
    projectLabel ? `[${projectLabel}]` : '',
    `#${c.seq}`,
    c.title,
    /* #87：每行标板属（与 `board_get` 的「板 / 列」同口径，排在列前 = 先板后列）。 */
    kindLabel(c.kind),
    c.parentId
      ? `↳ 工作项${child ? `（父 #${child.seq}）` : ''}${c.childState ? ` ${childStateLabel(c.childState)}` : ''}`
      : `[${COLUMN_LABEL[c.column]}]`,
    effectiveType === 'category' ? (typeInferred ? '归类（旧数据推断）' : '归类') : '工作项',
    c.priority ? c.priority : '',
    c.draft ? '（草稿）' : '',
    ...(c.parentId ? [] : [`停滞 ${stallDays(c)} 天`]),
    ...(effectiveType === 'category' || childCount > 0 ? [`工作项 ${childCount}`] : []),
    `修订 ${c.revision ?? 0}`,
    `决策 ${(c.decisions ?? []).length}`,
    `提交 ${(c.commits ?? []).length}`,
    /* #100 / #235：验收标准条数（有才显示，与 board_get 的「验收标准」一节同一口径）。 */
    ...(acceptanceItems(c).length ? [`验收标准 ${acceptanceItems(c).length} 条`] : [])
  ]
  return `- ${bits.filter(Boolean).join(' · ')}  \`${c.id}\``
}

/** 工作项四态的中文名（`board_list` / 工作项回执共用；只有一处，别在别处再写一份）。 */
function childStateLabel(s: NonNullable<BoardCard['childState']>): string {
  return { pending: '未开始', doing: '进行中', done: '已完成', dropped: '已废弃' }[s]
}

/**
 * AI 写工具的**目标卡快照硬门**（#57）：写入前统一校验，返回非空即应原样返回给模型。
 *
 * **必须带五项齐全的 `target`**（schema 层也把它列进 required）。只有 `cardId` 挡不住误挂：
 * 拿 A 卡的结论写 B 卡的 id 一样能过存在性检查，所以缺项 / 半快照一律拒，不留「宽松路径」。
 * 顶层卡的 `parentId` 传 `null`（键必须在，值可为 null）。
 *
 * `target.cardId` 与工具入参 `cardId` 不一致时**直接拒**：否则会去校验另一张卡，等于门没关。
 */
function guardBoardTarget(a: Record<string, unknown>, cardId: string): ToolResult | null {
  const raw = a.target
  if (!raw || typeof raw !== 'object') {
    return {
      content:
        '必须带 `target` 目标卡快照：把 board_get 读到的 cardId / projectId / cardType / parentId / revision 五项原样带回来（顶层卡 parentId 传 null）。' +
        '只给 cardId 无法确认写的是哪张卡，已拒绝。',
      summary: '缺目标卡快照',
      isError: true
    }
  }
  const t = raw as Record<string, unknown>
  const TARGET_KEYS = ['cardId', 'projectId', 'cardType', 'parentId', 'revision'] as const
  const missing = TARGET_KEYS.filter((k) => !(k in t) || t[k] === undefined)
  if (missing.length) {
    return {
      content: `target 快照不完整，缺少 ${missing.join(' / ')}。必须把 board_get 读到的五项全部带上（顶层卡 parentId 传 null），否则无法确认目标卡。`,
      summary: '目标卡快照不完整',
      isError: true
    }
  }
  const rawId = typeof t.cardId === 'string' ? t.cardId.trim() : ''
  if (rawId && cardId && rawId !== cardId) {
    return {
      content: `target.cardId（${rawId}）与 cardId（${cardId}）不一致——为免把内容挂到错的卡上，已拒绝。请核对后重发。`,
      summary: '目标卡不符',
      isError: true
    }
  }
  const snap: BoardTargetSnapshot = { ...(t as unknown as BoardTargetSnapshot), cardId: cardId || rawId }
  const r = assertBoardTarget(snap)
  if (!r.ok) {
    return {
      content: r.message,
      summary: r.reason === 'stale' ? '目标卡已变化，重新读取' : '目标卡不符',
      isError: true
    }
  }
  return null
}

/**
 * 写工具成功回执里的 target 提示（#92）。
 *
 * 写成功时把这张卡**完整五项快照**（经 `board-target.ts` 的 `targetRetryHint`，与 stale 文案同构）带回去：
 * 模型要接着给同一张卡补留痕（验收 → 里程碑 → 评论）时，直接把这段 `target: {...}` 原样贴回下一次调用
 * 即可，不必再 `board_get` 取一次——否则从第二条起必撞 `stale`（每次写 revision 都 +1）。
 *
 * **为什么不只给 revision 数字**：`guardBoardTarget` 要求 target 五项齐全，只填 revision 会被拒
 * 「目标卡快照不完整」，与 stale 分支给完整 JSON 自相矛盾。所以这里必须复用 `targetRetryHint`
 * （底层是 `snapshotOf`），输出可直接粘贴的完整 target，而不是手搓一份只有 revision 的字符串。
 */
function revisionHint(card: BoardCard): string {
  return `（这张卡现在 revision 是 ${card.revision ?? 0}；接着写它直接用 ${targetRetryHint(card)}）`
}

/**
 * `runBoard*` 的统一入口守卫：取 `cardId` 并跑目标卡快照硬门。
 *
 * 返回 `{ cardId }` 表示通过、继续干活；返回 `{ fail }` 表示把这份 `ToolResult` 原样交回模型。
 * 为什么收成一处：12 个看板工具的开头都是这两步（卡号必填 + `guardBoardTarget`），
 * 逐份抄写既让 jscpd 报重复，也意味着哪天校验顺序变了要改 12 遍。
 */
function boardEntryGuard(a: Record<string, unknown>): { cardId: string; fail?: undefined } | { fail: ToolResult; cardId?: undefined } {
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  if (!cardId) return { fail: { content: '请给 cardId。', summary: '参数无效', isError: true } }
  const tg = guardBoardTarget(a, cardId)
  if (tg) return { fail: tg }
  return { cardId }
}

/**
 * 解析工具入参里的 `project`：显式给了就用它（校验存在），没给就按挂载目录推导。
 *
 * `required: true` 用于 `board_decisions` 这类「必须明确项目」的工具：推导不出来就报错，
 * 不退回「全部项目」（跨项目返回会让 A 项目的结论去限 B 项目）。
 *
 * 返回 `{ projectId }` 表示成功；`{ error }` 是要原样交给模型的拒绝理由。
 */
function resolveProjectArg(
  raw: unknown,
  ctx: ToolContext,
  opts?: { required?: boolean }
): { projectId: string } | { error: ToolResult } {
  const explicit = typeof raw === 'string' ? raw.trim() : ''
  if (explicit) {
    const p = getProject(explicit)
    if (!p) {
      const all = listProjects()
      const hint = all.length ? `现有项目：${all.map((x) => `${x.id}（${x.name}）`).join('、')}` : '还没有任何项目'
      return {
        error: {
          content: `没有这个项目：${explicit}。${hint}。用 board_projects 看完整清单。`,
          summary: '项目不存在',
          isError: true
        }
      }
    }
    return { projectId: p.id }
  }

  const derived = projectOfFocusRoot(ctx.workspaceRoot)
  if (derived) return { projectId: derived.id }

  if (opts?.required) {
    const all = listProjects()
    const hint = all.length
      ? `现有项目：${all.map((x) => `${x.id}（${x.name}）`).join('、')}`
      : '还没有任何项目（先在界面上建一个）'
    return {
      error: {
        content:
          `必须指定 project：当前挂载目录${ctx.workspaceRoot ? `（${ctx.workspaceRoot}）` : '（未挂载）'}` +
          `对不上任何已绑目录的项目。${hint}。`,
        summary: '缺少 project 参数',
        isError: true
      }
    }
  }
  // 调用方要「推导不出就列全部」，由它自己处理这个信号。
  return { projectId: '' }
}

/**
 * AI 工具 `release_summary`：把 `computeReleaseSummary` 的同一份结果回给模型（不另写计算）。
 * `root` 显式给了就用，否则按当前挂载目录（`ctx.workspaceRoot`）。与面板同 HEAD 下逐字段相等。
 */
async function runReleaseSummaryTool(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const explicit = typeof a.root === 'string' && a.root.trim() ? a.root.trim() : ''
  const root = explicit || ctx.workspaceRoot || undefined
  const summary = await computeReleaseSummary(root)
  const where =
    summary.cardSource === 'board'
      ? summary.note
        ? `（${summary.note}）`
        : ''
      : '（没接入看板，只能按提交归并）'
  const head = summary.head.sha ? `${summary.head.branch}@${summary.head.sha.slice(0, 7)}` : '（无提交）'
  /*
   * #150：`incomplete` 非空 = 本次发版涉及的归类还有未完成工作项。回执必须把「停下」说死，
   * 否则模型看完摘要会直接推进发版（`note` 只说数据来源，不会拦人）。
   * 措辞与界面 i18n 同口径（「未完成归类」「未完成 N 张」），不叫「未结算」。
   */
  const incText = summary.incomplete.length
    ? `；⚠ 本次涉及 ${summary.incomplete.length} 张未完成归类：` +
      summary.incomplete
        .map((it) => {
          const cat = `归类 #${it.category.seq} ${it.category.title || '（已删除）'}`
          const opens = it.open.map((k) => `#${k.seq} ${k.title || '（已删除）'}`).join('、')
          return `${cat} 还有 ${it.open.length} 张工作项未完成：${opens}`
        })
        .join('；') +
      `，发版前必须停下等用户确认或豁免`
    : ''
  const summaryLine =
    summary.base.kind === 'none'
      ? `没有发版基线${incText}`
      : `领先 ${summary.ahead} 个提交（基线 ${summary.base.name || summary.base.kind}，当前 ${head}）` +
        `：功能线 ${summary.groups.length} 组、新建卡 ${summary.newCards.length} 张、半成品 ${summary.halfDone.length} 张${where}${incText}`
  return { content: JSON.stringify(summary, null, 2), summary: summaryLine }
}

async function runBoardList(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const kind = a.kind === 'req' || a.kind === 'bug' ? a.kind : undefined
  const column =
    a.column === 'clarify' || a.column === 'clarified' || a.column === 'planned' || a.column === 'building'
      ? a.column
      : undefined
  const includeDrafts = a.includeDrafts === true

  const resolved = resolveProjectArg(a.project, ctx)
  if ('error' in resolved) return resolved.error
  const projectId = resolved.projectId

  /*
   * 推导不出项目（没挂载 / 挂载目录对不上任何项目）→ **列全部项目**，每条前面标项目名。
   *
   * 为什么不报错：`board_list` 的用途是「现在都有什么事」，报错会让模型连总览都拿不到。
   * 但每条必须标项目——序号是项目内唯一的，不标项目名时 `#7` 无法定位到具体哪张卡。
   */
  const scoped = projectId ? listProjects(true).find((p) => p.id === projectId) ?? null : null
  let cards = projectId ? listCards().filter((c) => c.projectId === projectId) : listCards()
  if (kind) cards = cards.filter((c) => c.kind === kind)
  if (column) cards = cards.filter((c) => c.column === column)
  if (!includeDrafts) cards = cards.filter((c) => !c.draft)

  const labelOf = (c: BoardCard): string | undefined => {
    if (projectId) return undefined // 已经限定了项目，不用每条重复
    const p = listProjects(true).find((x) => x.id === c.projectId)
    return p ? p.name : c.projectId
  }

  if (!cards.length) {
    const where = scoped ? `项目「${scoped.name}」里` : projectId ? `项目「${projectId}」里` : '看板上'
    return {
      content: `${where}没有符合条件的卡（已结项的不列出；草稿需 includeDrafts: true）。`,
      summary: '0 张卡'
    }
  }
  /*
   * #87：省略 `kind` 混列时，头部把两张板的构成写出来（「共 N 张卡（需求 X / Bug Y）」）——
   * 用户定的口径是「查询就应该都查到，不该等用户提醒」：不读行也要在头部一眼看见混着 Bug。
   * 计数按**筛后**的 `cards` 算（列 / 草稿筛选都生效），两数之和恒等于总数。
   */
  const kindBreakdown = kind
    ? `（${kindLabel(kind)}）`
    : `（需求 ${cards.filter((c) => c.kind === 'req').length} / Bug ${cards.filter((c) => c.kind === 'bug').length}）`
  const head =
    `${scoped ? `项目「${scoped.name}」` : projectId ? `项目「${projectId}」` : '全部项目'}共 ${cards.length} 张卡` +
    `${kindBreakdown}${column ? `，列：${COLUMN_LABEL[column]}` : ''}` +
    `${!projectId && !scoped ? '（当前挂载目录对不上任何项目，所以列全部；序号是项目内唯一的，注意看项目名）' : ''}：`
  /*
   * 「全部项目」视图里可能混着**已归档项目**的卡（归档是软状态：退出默认视图，不是删除，
   * 可恢复）。不说明的话，模型看到 `[某归档项目]` 的卡会有两种误判：以为那是正常项目里的卡、
   * 或反过来以为归档的就不该碰。一句话把语义讲清，成本极低。
   *
   * 只在**确实列到了归档项目的卡**时才追加，避免每份列表尾部都拖一句无关的话。
   */
  const archivedIds = new Set(listProjects(true).filter((p) => p.archivedAt !== undefined).map((p) => p.id))
  const hasArchived =
    !projectId && cards.some((c) => c.projectId !== undefined && archivedIds.has(c.projectId))
  const tail = hasArchived ? '\n（含已归档项目的卡；归档只是退出默认视图，不是删除）' : ''
  return {
    content: `${head}\n${cards.map((c) => cardLine(c, labelOf(c))).join('\n')}${tail}`,
    summary: `${cards.length} 张卡`
  }
}

/** `board_projects`：列项目。 */
async function runBoardProjects(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const includeArchived = a.includeArchived === true
  const all = listProjects(includeArchived)
  if (!all.length) {
    return { content: '还没有任何项目。', summary: '0 个项目' }
  }
  const counts = new Map<string, number>()
  for (const c of listCards()) {
    const pid = c.projectId ?? DEFAULT_PROJECT_ID
    counts.set(pid, (counts.get(pid) ?? 0) + 1)
  }
  const derived = projectOfFocusRoot(ctx.workspaceRoot)
  const lines = all.map((p) => {
    const bits = [
      `- \`${p.id}\` · ${p.name}`,
      `卡 ${counts.get(p.id) ?? 0}`,
      p.root ? `目录 ${p.root}` : '未绑目录',
      p.archivedAt !== undefined ? '（已归档）' : '',
      derived?.id === p.id ? '← 当前挂载目录对得上' : ''
    ]
    return bits.filter(Boolean).join(' · ')
  })
  return { content: `共 ${all.length} 个项目：\n${lines.join('\n')}`, summary: `${all.length} 个项目` }
}

/**
 * 一条决策的「状态标题 + 否掉方案 / 理由（含驳回理由）」几行，供 `board_get` 与 `board_decisions` 共用。
 * （两处曾各写一份 4 态标签 + rejected 两行，触发重复门禁；抽出来后只此一份。）
 *
 * `bold`：`board_decisions`（历史查询）里 **已驳回 / 已失效** 加粗强调，`board_get`（单卡详情）不加。
 */
function decisionStatusLines(d: BoardDecision, bold = false): string[] {
  const statusLabel =
    d.status === 'confirmed'
      ? '已确认'
      : d.status === 'rejected'
        ? bold
          ? '**已驳回**'
          : '已驳回'
        : d.status === 'superseded'
          ? bold
            ? '**已失效**'
            : '已失效'
          : '待确认'
  const out = [
    `### [${statusLabel}] ${d.conclusion}`,
    /*
     * 决策 id **必须给**：`supersedes` / `replaces` 都只能填决策 id，AI 看不到 id 就只能靠结论文本
     * 猜「取代谁」——同一张卡上两条结论相近时必猜错，而填错的链是静默的（写入侧只校验 id 存在）。
     * 反引号与卡 id 同一写法，方便直接复制进工具入参。
     */
    `- 决策 id：\`${d.id}\``
  ]
  if (d.rejected) out.push(`- 否掉了：${d.rejected}`)
  /*
   * 取代链的**两个方向各说各话**，别混：
   *  - `supersedes` 在**被取代者**身上，指向取代它的那条 → 说「已被 X 取代」；
   *  - `replaces` 在**取代者**身上，指向它要取代的那条 → 说「要取代 X」。
   * 这两行以前是「取代了决策：<id>」，方向正好反了：一条 `superseded` 的条目被读成「它取代了别人」，
   * 于是 AI 顺着链往上游找，找到的其实是下游——链的反查意义全没了。
   */
  if (d.supersedes) out.push(`- 已被决策 \`${d.supersedes}\` 取代`)
  if (d.replaces) out.push(`- 要取代决策 \`${d.replaces}\`（人确认后才落地：届时那条旧决策会被标为已失效）`)
  if (d.status === 'rejected') {
    out.push(`- 提议理由：${d.reason}`)
    out.push(`- 驳回理由：${d.rejectReason ?? '（用户未说明）'}`)
  } else {
    out.push(`- 理由：${d.reason}`)
  }
  return out
}

/** 裁决动作的说法：与界面 `i18n/fork.ts` 的 `decisionDecided*`（确认于 / 驳回于 / 失效于）同一套用词。 */
const WHEN_VERB: Record<BoardDecision['status'], string> = {
  proposed: '提议于',
  confirmed: '确认于',
  rejected: '驳回于',
  superseded: '失效于'
}

/**
 * 一条决策的**时间**说法——`board_get` 与 `board_decisions` 共用（两处必须说同一件事，
 * 否则 AI 从不同工具读到的时间会互相打架）。
 *
 * **优先裁决时刻 `decidedAt`**：AI 判断「这条现在还作不作数、是不是已经被人定过」，要看的是
 * 「什么时候定的」，不是「AI 什么时候提的」。候选搁三天才被确认时，两者差三天。
 *
 * **老数据没有 `decidedAt`**（字段是后加的），回落 `createdAt`，但**必须换说法**——
 * 说「提议于」而不是「确认于」。不换的话读的人会以为那条已确认的决策是某个时刻裁决的，
 * 正是这个字段要消灭的那类错序；而 `proposed` 本来就没有裁决时刻，也走「提议于」。
 *
 * `dateOnly`：`board_decisions` 是清单（一行一条），只给日期；`board_get` 是单卡详读，给到时分。
 */
function decisionWhenText(d: BoardDecision, dateOnly = false): string {
  const stamp = new Date(d.decidedAt ?? d.createdAt)
  const when = dateOnly ? stamp.toLocaleDateString() : stamp.toLocaleString()
  return `${d.decidedAt === undefined ? WHEN_VERB.proposed : WHEN_VERB[d.status]} ${when}`
}

/** `board_get` 的 `fields` 可取段（键 → 输出里那一段的中文名，两处必须一起改）。 */
const GET_FIELDS = ['desc', 'features', 'acceptance', 'closeout', 'decisions', 'commits', 'comments', 'gaps', 'blocks'] as const
type GetField = (typeof GET_FIELDS)[number]
const GET_FIELD_LABEL: Record<GetField, string> = {
  desc: '描述',
  features: '功能点',
  acceptance: '验收标准',
  closeout: '结项结论',
  decisions: '决策',
  commits: '关联提交',
  comments: '评论',
  gaps: '留痕缺口',
  blocks: '各区块状态'
}

/**
 * 卡 id 找不到时的统一回执：**必须带下一步**。
 *
 * 文案的唯一实现在 `board-nocard.ts`（#93：写盘类工具也接同一份，不只这里）；本文件留这层
 * 同名转发，现有判据的注入锚点（`function noCardContent` 行）与各调用点不用跟着改名。
 */
function noCardContent(cardId: string): string {
  return boardNoCardContent(cardId)
}

async function runBoardGet(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  rememberTouchedCard(ctx, a)
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  const seq = typeof a.seq === 'number' ? a.seq : undefined
  let c: BoardCard | null = null
  if (cardId) c = getCard(cardId)
  else if (seq !== undefined) {
    /*
     * **按 seq 查必须同时给 project**：序号是项目内唯一的，`#7` 在 A 项目与 B 项目里
     * 是不同的卡。不要求 project 的话这里只能任选一张返回——那是最坏的一种「看起来能用」。
     */
    const resolved = resolveProjectArg(a.project, ctx, { required: true })
    if ('error' in resolved) {
      /*
       * `summary` **透传** `resolved.error.summary`，不要一律写成「缺少 project 参数」。
       *
       * 两种失败要能分开：① 根本没给 project 且推导不出 → 「缺少 project 参数」；
       * ② 给了但项目不存在 → 「没有这个项目」。以前统一写前者，是指错方向：
       * 使用者会去补 project，而它明明已经填了。`summary` 是界面直接显示的那一句，
       * 也是日志里最先被看到的一句——「内容对、标题错」的最坏后果是排查时按 summary
       * 去查，查半天发现方向根本不对。
       */
      return {
        content:
          (resolved.error.summary === '缺少 project 参数'
            ? `用 seq 查卡必须同时给 project（序号全局唯一，但要按项目定位这张卡；用 cardId 查可省略 project）。\n`
            : '') + String(resolved.error.content ?? ''),
        summary: resolved.error.summary ?? '项目参数无效',
        isError: true
      }
    }
    const pid = resolved.projectId
    // 序号查要连已结项的卡一起看：结项回执 / 历史查证都要能取到。
    c = [...listCards(), ...allClosedCards()].find((x) => x.seq === seq && x.projectId === pid) ?? null
    if (!c) {
      const p = listProjects(true).find((x) => x.id === pid)
      return {
        content:
          `项目「${p?.name ?? pid}」里没有序号为 ${seq} 的卡。下一步：用 \`board_list\`（带 project）看这个项目有哪些卡，` +
          '或 `board_search` 按标题 / 关键词找他处；序号只在本项目内唯一，别拿别的项目的 #号 来猜。',
        summary: '找不到卡',
        isError: true
      }
    }
  }
  if (!c) {
    return {
      content: cardId
        ? noCardContent(cardId)
        : seq !== undefined
          ? noCardSeqContent(seq)
          : '请给 cardId 或 seq：cardId 来自 board_list / board_search 回执里的 id；或给 seq + project 按序号查。',
      summary: '找不到卡',
      isError: true
    }
  }

  const parentCard = c.parentId ? (cache.get(c.parentId) as BoardCard | undefined) : undefined
  const childCount = [...cache.values()].filter((x) => x.parentId === c!.id).length
  /*
   * 与 `closeoutGate`（board-child.ts）**同一口径**：老卡（没有 cardType）若有工作项，按「归类」判。
   * 不这样的话，board_get 对同一张卡说「工作项」、结项却按「归类」豁免留痕，两处打架会让模型误判。
   * 显式标了 cardType 的卡不受影响；推断出来的归类会标注「旧数据推断」，不冒充用户的选择。
   */
  const effType = effectiveCardType(c, childCount > 0)
  const typeInferred = !c.cardType && effType === 'category'
  const parentIsCategory = parentCard
    ? effectiveCardType(parentCard, [...cache.values()].some((x) => x.parentId === parentCard.id)) === 'category'
    : false
  const closed = typeof c.closedAt === 'number' && c.closedAt > 0
  const discarded = typeof c.discardedAt === 'number' && c.discardedAt > 0
  /* #91：`fields` 只输出请求的段；不传 = 全部段（与以往完全一致）。 */
  const rawFields = Array.isArray(a.fields) ? (a.fields as unknown[]).filter((x): x is string => typeof x === 'string') : []
  const unknownFields = rawFields.filter((f) => !(GET_FIELDS as readonly string[]).includes(f))
  if (unknownFields.length) {
    return {
      content:
        `fields 里有不认识的段：${unknownFields.join('、')}。可用：` +
        GET_FIELDS.map((k) => `\`${k}\`（${GET_FIELD_LABEL[k]}）`).join('、') +
        '；省略 fields 就输出全部段。',
      summary: '参数无效',
      isError: true
    }
  }
  const fields = rawFields.length ? new Set<GetField>(rawFields as GetField[]) : null
  const want = (k: GetField): boolean => !fields || fields.has(k)
  const lines: string[] = [
    `# #${c.seq} ${c.title}`,
    '',
    `- id：\`${c.id}\``,
    `- 项目：${listProjects(true).find((p) => p.id === c!.projectId)?.name ?? c.projectId}（\`${c.projectId}\`）`,
    /* #57 身份行：模型写回时把这些原样放进 `target`（board-target.ts 逐项比对，挡住误挂与旧快照覆盖）。 */
    `- 类型：${effType === 'category' ? (typeInferred ? '归类（旧数据推断：有工作项）' : '归类（容器，装工作项）') : '工作项'}` +
      (c.parentId
        ? `；归类：${parentCard ? `#${parentCard.seq} ${parentCard.title}（${parentIsCategory ? '归类' : '工作项'} · \`${parentCard.id}\`）` : `\`${c.parentId}\`（归类已不在板上）`}`
        : `；工作项 ${childCount} 张`),
    `- 修订：${c.revision ?? 0}（写回的 \`target.revision\` 用这个数；卡被别人改过后它会变）`,
    `- 可写：${closed ? '否（已结项）' : discarded ? '否（在回收站）' : '是'}`,
    `- 板 / 列：${kindLabel(c.kind)} / ${COLUMN_LABEL[c.column]}${c.draft ? '（草稿，未确认）' : ''}${c.dragged ? '（手工改列，未确认）' : ''}`,
    `- 优先级：${c.priority ?? '（未设）'}`,
    `- 标签：${c.tags?.length ? c.tags.join('、') : '（无）'}`,
    ...(c.testCommand || c.testCheck
      ? [
          `- 测试命令：${
            c.testCommand
              ? `\`${c.testCommand}\`（超时 ${normalizeTestTimeoutMs(c.testTimeoutMs)}ms）`
              : '（未配置，测试门放行）'
          }`
        ]
      : []),
    ...(c.testCheck ? [`- 最近一次测试：${formatTestCheckLine(c.testCheck)}`] : []),
    `- 停滞：${stallDays(c)} 天没换列；最近活动：${new Date(c.updatedAt).toLocaleString()}`,
    `- 创建者：${c.creator.name}${c.owner ? `；负责人：${c.owner.name}` : ''}`,
    ...(c.closedAt ? [`- **已结项**：${new Date(c.closedAt).toLocaleString()}`] : []),
    /*
     * 工作项要自己报出身份：`board_get` 拿到的是一张普通形状的卡，`parentId` 不在上面那几行里。
     * 不报的话模型会把它当独立需求，或者去查「这张卡的工作项在哪」——而它自己就是工作项。
     */
    ...(c.parentId
      ? [
          `- **工作项**：归类 \`${c.parentId}\`${c.childState ? `；状态 ${childStateLabel(c.childState)}` : ''}` +
            `${c.shelvedAt ? `；已搁置（${new Date(c.shelvedAt).toLocaleString()}）` : ''}（进度用 board_child_state 推进；它自己也在列里，列看上面的「板 / 列」）`
        ]
      : [])
  ]
  if (c.sessionTitle) lines.push(`- 来源会话：${c.sessionTitle}`)

  if (want('desc') && c.description?.trim()) lines.push('', '## 描述', '', c.description.trim())

  /*
   * **描述时效**（#84）：人和 AI 都要能判断「这段描述是不是旧了、上一版是什么」。
   *
   * 时间戳用 `descriptionUpdatedAt`（只在描述真被改写时动），**不是** `updatedAt`——后者
   * 挂提交、改标签都会动，拿它判断描述新旧会得出「刚更新过」的假结论。
   * 老卡没有这个字段 → 明确写「未知」，不拿 `updatedAt` 冒充。
   * 历史只打「时间 / 谁 / 摘要」，正文留给界面（详情页按 `descriptionHistory` 做 diff 与回滚）。
   */
  if (want('desc') && c.description) {
    const when = c.descriptionUpdatedAt
      ? new Date(c.descriptionUpdatedAt).toLocaleString()
      : '未知（老卡没有记录）'
    const by = c.descriptionUpdatedBy ? `，最近由 ${c.descriptionUpdatedBy} 改` : ''
    lines.push('', `- 描述最后更新：${when}${by}`)
    const hist = c.descriptionHistory ?? []
    if (hist.length) {
      lines.push(`- 描述历史：${hist.length} 版（新的在后）`)
      for (const h of hist) {
        lines.push(`  - ${new Date(h.at).toLocaleString()} ${h.byName}：${h.summary || '（无摘要）'}`)
      }
    }
  }

  /*
   * **功能点**（#29 独立字段）：按条打状态，让 AI 一眼看出「哪些做了、哪些决定不做、为什么」。
   *
   * 不打出来的后果：功能点是这次「这张卡要做到什么」的真值，AI 读不到就只能去描述正文里猜，
   * 而正文里已经不写功能点了（#29 拍板）——等于这张卡对 AI 隐形一半。
   * 0 条不显示这一节（不刷「功能点（0/0）」）。
   */
  const features = c.features ?? []
  const featProg = featureProgress(features)
  if (want('features') && featProg) {
    lines.push('', `## 功能点（${featProg.done}/${featProg.total}）`)
    for (const f of features) {
      const box = f.status === 'done' ? 'x' : f.status === 'dropped' ? '~' : ' '
      const why = f.status === 'dropped' && f.dropReason ? `（已废弃：${f.dropReason}）` : ''
      lines.push(`- [${box}] ${f.text}${why}  \`${f.id}\``)
    }
  }

  /*
   * **验收标准**（#100 / #235）：这张卡做完要满足什么，逐条带稳定编号 `[AC-n]` 列出。
   * 有才显示（老卡没有这个键就不刷一节）；与「验收」页签的验收证据（`verifications` / `board_verify`）不是一回事。
   * 每条下面缩进一行写绑定的验证方式（`verify`）——模型据此知道该跑哪条命令、用哪个 criterionId 记证据。
   */
  const acceptance = acceptanceItems(c)
  if (want('acceptance') && acceptance.length) {
    lines.push('', `## 验收标准（${acceptance.length}）`)
    for (const item of acceptance) {
      /* 先判 retired 再判复核（与界面 `BoardCardAcceptance.tsx`、门 `evidenceStateOf` 同序）：
       * 已退役的条目不再是任何证据的依据，标「待复核」只会让模型去复核一条已经不用的条目。 */
      const review = !item.retired && criterionNeedsReview(item) ? '（文字改过，待复核：board_update 传 { id, reviewed: true }）' : ''
      lines.push(`- [${item.id}] ${item.text}${item.retired ? '（已退役）' : ''}${review}`)
      for (const v of item.verify ?? []) {
        lines.push(
          v.kind === 'command'
            ? `  验证：命令 \`${v.command}\`${v.note ? `（${v.note}）` : ''}`
            : `  验证：手动 — ${v.note}`
        )
      }
    }
  }

  /*
   * **结项结论**：已结项的卡必须把四组内容打出来。
   *
   * 不打的后果（本补齐修的就是它）：`board_get` 按 `seq` 能取到结项卡，输出里却只有一行
   * 「已结项：<时间>」——卡上明明写着结论，AI 一个字也读不到，于是「这件事以前怎么做的、
   * 踩过什么坑」永远只能靠人复述。结项四组就是为「下次不用重新学」存的，不打出来等于没存。
   *
   * 拆条走 `closeoutItems`（`shared/board-protocol.ts`）——**不要在这里另写 split**：
   * 结项表单用 `\n` 存「一组多条」，拆分口径只有那一处实现。
   * 空组不打印（`closeoutItems` 返回空数组就是这组没填），避免刷出四个「（空）」。
   */
  const closeout = c.closeout
  if (want('closeout') && closeout) {
    const groups: Array<[string, string]> = [
      ['稳定知识 1 · 定下来的事实', closeout.stable1],
      ['稳定知识 2 · 沉淀的做法', closeout.stable2],
      ['流程改进 1 · 下次该照做的', closeout.improve1],
      ['流程改进 2 · 下次该避免的', closeout.improve2]
    ]
    const rendered = groups
      .map(([label, raw]) => ({ label, items: closeoutItems(raw) }))
      .filter((g) => g.items.length > 0)
    if (rendered.length) {
      lines.push('', '## 结项结论')
      for (const g of rendered) {
        lines.push('', `### ${g.label}`)
        for (const item of g.items) lines.push(`- ${item}`)
      }
    }
  }

  const decisions = c.decisions ?? []
  if (want('decisions')) {
    lines.push('', `## 决策（${decisions.length}）`)
    if (!decisions.length) lines.push('（还没有决策）')
    for (const d of decisions) {
      lines.push('', ...decisionStatusLines(d))
      lines.push(`- 范围：\`${d.scope}\`（${d.stage === 'semantic' ? '语义级' : d.stage === 'scope' ? '范围级' : '实现细节'}）`)
      lines.push(`- 谁定的：${d.decidedBy}；${decisionWhenText(d)}`)
    }
  }

  /* 不要这一段时推进一个丢弃的数组：段与段之间只差「写不写进 lines」，不值得把整段包进 if 再缩进一遍。 */
  const commitLines = want('commits') ? lines : []
  const commits = c.commits ?? []
  commitLines.push('', `## 关联提交（${commits.length}）`)
  if (!commits.length) commitLines.push('（还没有关联提交）')
  for (const m of commits) {
    const stat = m.additions !== undefined || m.deletions !== undefined ? ` (+${m.additions ?? 0} -${m.deletions ?? 0})` : ''
    commitLines.push(
      `- \`${m.sha.slice(0, 8)}\` ${m.message}${stat}${m.package ? ` · ${m.package}` : ''}${m.source ? ` · 来源 ${m.source}` : ''}${m.comments?.length ? ` · 评论 ${m.comments.length}` : ''}`
    )
  }

  const commentLines = want('comments') ? lines : []
  const comments = c.comments
  commentLines.push('', `## 评论（${comments.length}）`)
  if (!comments.length) commentLines.push('（还没有评论）')
  /*
   * 每条评论都带上 **id**（反引号包住，与卡 id 同一写法，方便直接复制当 `parentId`）。
   *
   * 为什么必须有：没有 id 时 AI 无法调用 `board_comment` 带 `parentId` 回复特定评论——
   * 评论两级、以及「回复已解决的一级评论 → 自动重开」这两条能力全部用不上；
   * `board_resolve` 的提示「先用 board_get 找到 parentId 指向的那条」也成了死路。
   *
   * 层级怎么标：一级不标；二级标 `↳ 回复 \`父id前8\`` —— 让 AI 一眼看出
   * 「这条是回复别人说的」，而不是把它当成又一条独立意见去处理。
   *
   * #79：一级评论还要标出**待处理**（`blocking` 且未解决）——门禁只数这一种，
   * AI 要据此判断「哪几条在等我处理」，不能靠猜；记录型（留痕）不标，避免它逐条回复。
   */
  for (const cm of comments) {
    const level = cm.parentId ? `↳ 回复 \`${cm.parentId.slice(0, 8)}\`` : ''
    const blocking = !cm.parentId && !cm.systemNote && isBlockingComment(cm) && cm.resolved !== true
    commentLines.push(
      '',
      `### ${cm.authorName} · ${new Date(cm.createdAt).toLocaleString()}` +
        `${cm.systemNote ? '（系统留痕）' : ''}${cm.resolved === true ? '（已解决）' : ''}${blocking ? '（待处理）' : ''}`,
      `- id：\`${cm.id}\`${level ? `　${level}` : ''}`
    )
    commentLines.push(cm.body || '（空）')
  }
  /*
   * 末尾两段（留痕缺口 / 各区块状态）同样按 `fields` 取舍：它们是对整卡的汇总判断，
   * 只读某个具体段（如只取 decisions）时反而是噪音。
   */
  const gapPart = want('gaps') ? gapTail(c!) : ''
  const blockPart = want('blocks') ? blockTail(c!) : ''
  /*
   * 只输出部分段时在末尾说明**省了哪些**：否则模型会把「没输出」读成「这张卡没有这段」，
   * 于是漏掉评论 / 决策，比多花几个 token 糟得多。
   */
  const fieldsNote = fields
    ? '\n\n（按 fields 只输出了：' +
      GET_FIELDS.filter((k) => fields.has(k)).map((k) => GET_FIELD_LABEL[k]).join('、') +
      '；其余段已省略，需要时再调 board_get 带上对应字段。）'
    : ''
  return {
    content: lines.join('\n') + gapPart + blockPart + fieldsNote,
    summary: `#${c.seq} ${c.title}`
  }
}

/**
 * 回执末尾的「留痕缺口」段：**只在有缺口时输出，齐备时一个字不加**。
 *
 * 每一行 = 一句事实（`recordGaps` 的 `detail`）+ 一句「怎么补」。读者是模型，它要的是下一步
 * 该调哪个工具，不是被劝一遍；所以这里只拼指路，不写「应该重视留痕」这类说教。
 *
 * 挂在 `board_get` 与 `board_propose_decision` 两处，因为这两个是模型「正对着一张卡干活」的
 * 时刻——回执本来就在它眼前，不需要额外一轮。（`board_claim` 不是工具，认领走
 * `board-claim.ts` 的人侧 IPC，模型没有这条路径。）
 */
function gapTail(card: BoardCard): string {
  const gaps = gapsForTool(card)
  /*
   * #51：结项条件缺口与结项确认卡共用 `board-gates.ts`（同一判定，不写两套）：
   * `closeoutItemGaps` 判缺什么，`closeoutGateExempt` 判这张卡是否免检（按 `effectiveCardType`：
   * 显式 category 即使没有工作项也免；dropped / 回收站卡也免）。已结项的卡本段不报；
   * 已被 `recordGaps` 覆盖的同类核心缺口（决策 / 验收）不重复列，只补它没覆盖到的结项条件。
   */
  const skipCloseout =
    (typeof card.closedAt === 'number' && card.closedAt > 0) ||
    closeoutGateExempt(card, allCards())
  const covered = new Set<string>(gaps.map((g) => g.kind))
  const testGap = skipCloseout ? null : closeoutTestGap(card)
  const closeoutGaps = skipCloseout
    ? []
    : [...closeoutItemGaps(card, { ...gateOpts(), digest: cardDigestForGate(card) }), ...(testGap ? [testGap] : [])].filter((g) => {
        if (g.key === 'decision' && covered.has('no-decision')) return false
        if (g.key === 'verification' && covered.has('no-verification')) return false
        return true
      })
  if (!gaps.length && !closeoutGaps.length) return ''
  const lines = gaps.map((g) => `- ${g.detail}${GAP_FIX[g.kind] ?? ''}`)
  for (const g of closeoutGaps) {
    lines.push(`- 结项还缺「${g.label}」：${g.detail}——${g.fix}`)
  }
  return '\n\n## 留痕缺口\n' + lines.join('\n')
}

/**
 * 回执里的「各区块状态」段：**逐块一行、五块全列**（用户口径：每个 tab 空没空、多久没动，一眼看全）。
 *
 * 用户要的是这个：**「不然 ai 怎么知道每个 tab 到底空没空，多久没动」**。`recordGaps` 只判整卡
 * （「这张卡 7 天没动」），答不了「决策区两个月没进东西、评论区天天在写」这种局面——
 * AI 于是永远以为卡很活跃。
 *
 * 为什么只报天数不给日期：读的人要拿来决定「这件事还推不推」，天数直接可用；
 * 绝对日期还得自己减一遍，等于让模型替我们做算术。
 *
 * 为什么不做成「只列有问题的块」：只列问题时，读者分不清「这块正常」和「这块没被检查」——
 * 而「决策区很旧、评论区很新」正是靠这个对比才读得出来。首行已经把「有几块要留意」说了。
 *
 * 归类与 `gapTail` 同口径剔除：归类的账在工作项上，逐块报状态同样是噪音。
 */
function blockTail(card: BoardCard, now: number = Date.now()): string {
  if (allCards().some((c) => c.parentId === card.id)) return ''
  const states = blockStates(card, now)
  if (!states.length) return ''
  /* 「需要留意」的两种：空的（`count === 0`）；有内容但落后整卡 ≥ 阈值（与界面同一个数）。 */
  const needs = states.filter(
    (s) => s.count === 0 || (s.behindDays !== null && s.behindDays >= STALE_DAYS)
  ).length
  const head =
    needs === 0
      ? `五块都不缺，也没有落后超过 ${STALE_DAYS} 天的块`
      : `有 ${needs} 块要留意（空的，或落后整卡 ≥ ${STALE_DAYS} 天）`
  return (
    '\n\n## 各区块状态\n' +
    head +
    '\n' +
    states.map((s) => `- ${blockLineOf(s)}${blockFixOf(s)}`).join('\n')
  )
}

/** 空区块或明显落后的块，附一句「下一步调哪个工具」——只报现状不给下一步，模型会自己挑一个。 */
function blockFixOf(s: BlockState): string {
  const empty = s.count === 0
  const lagging = s.behindDays !== null && s.behindDays >= STALE_DAYS
  if (!empty && !lagging) return ''
  return `——${empty ? '还没有内容，' : '很久没进东西，'}用 ${BLOCK_FIX[s.block]} 补`
}

const BLOCK_LABEL: Record<BlockState['block'], string> = {
  decisions: '决策',
  commits: '提交',
  verify: '验收',
  milestones: '里程碑',
  comments: '评论'
}

const BLOCK_FIX: Record<BlockState['block'], string> = {
  decisions: '`board_propose_decision`',
  commits: '`board_link_commit`',
  verify: '`board_verify`',
  milestones: '`board_milestone`',
  comments: '`board_comment`'
}

/** 一行：`决策：5 条，最近 12 天前（落后整卡 10 天）` / `验收：0 条（空）`。 */
function blockLineOf(s: BlockState): string {
  const name = BLOCK_LABEL[s.block]
  if (s.count === 0 || s.lastAt === null) {
    /* `count > 0` 但一条都没时刻（老提交缺 `at`）：别说成「空」，那会诱使模型重复写一遍。 */
    return s.count === 0 ? `${name}：0 条（空）` : `${name}：${s.count} 条（都没有记录时间）`
  }
  const ago = s.daysAgo === 0 ? '今天' : `${s.daysAgo} 天前`
  const behind = s.behindDays !== null ? `（落后整卡 ${s.behindDays} 天）` : ''
  return `${name}：${s.count} 条，最近 ${ago}${behind}`
}

/**
 * 缺口种类 → 「怎么补」。
 *
 * 措辞只在这里写一份：`recordGaps` 只写事实（「还没有决策」），补法是指令、属于投放点。
 * 界面那边要的是短名（`fork.ts` 的 `gap_no_decision`），两边说的是同一件事、各用自己的语气——
 * 把它们合并成一份反而会让 AI 的指令语气漏到界面上。
 */
const GAP_FIX: Record<RecordGap['kind'], string> = {
  'no-decision': '——`board_propose_decision` 记一条取舍（reason 写清为什么选它）',
  'no-milestone': '——往前换列会自动回刷，需要细节时再调 `board_milestone` 补',
  'no-verification': '——`board_verify` 记一条：跑过写 pass、没跑写 pending，evidence 放真实输出',
  'no-commit': '——`board_link_commit` 把这次改动对应的提交挂上',
  'column-mismatch': '——`board_move` 把卡推到它实际在的那一列（先确认该列的质量门）',
  'description-stale': '——`board_update` 重写描述，把这段时间的结论与新进展并进去（旧正文自动进历史）',
  'features-empty': '——把决策落到条目上：`board_feature` 加功能点（做了什么 / 决定不做的写理由）',
  stale: '——补一条进展（`board_comment` 或 `board_milestone`），或者说明这件事被搁置了'
}

/**
 * 一张卡的缺口，**归类一律当齐备**。
 *
 * `recordGaps` 只看单张卡，看不出「谁有工作项」；归类自己的账在工作项上（结项准入对此有豁免）。
 * 不剔的话，每张归类都会固定报一串假缺口——而模型照着补，会往容器卡上塞一堆没意义的留痕。
 */
function gapsForTool(card: BoardCard, now: number = Date.now()): RecordGap[] {
  if (allCards().some((c) => c.parentId === card.id)) return []
  return recordGaps(card, now)
}

/* ══════════════ 回合留痕跟踪（S4：哪张卡被动过、提醒到哪一步） ══════════════ */

/**
 * 本轮碰过哪些卡、上次提醒时的缺口指纹。**进程内存，不落盘**——重启后从头算一次并无损失，
 * 而落盘会让「上次提醒过什么」变成一份需要迁移格式的新状态。
 *
 * `touched` 每轮结束清空；`prints` 保留（它就是跨轮去重的那份记忆）。
 */
const touchedCards = new Map<string, Set<string>>()
const gapPrints = new Map<string, Map<string, string>>()
/** 同一会话里每张卡已经提醒过几次（上限 `GAP_NOTICE_MAX_PER_CARD`）。 */
const gapNoticeCount = new Map<string, Map<string, number>>()

/** 每轮最多点名几张卡，其余合并成一行。 */
const GAP_NOTICE_MAX_PER_TURN = 3
/** 同一张卡在同一会话里最多提醒几次；超了就静默（补不补是模型的事，不是刷屏能解决的）。 */
const GAP_NOTICE_MAX_PER_CARD = 3

function sessionKeyOf(ctx: ToolContext): string {
  return ctx.sessionId ?? ''
}

/**
 * 登记「这张卡被碰过」。
 *
 * 只认会话不管卡上的 `claims`：`board_get` 是**只读**的（不写 `claims`），靠 `claims` 会漏掉
 * 「模型读了这张卡」这一大半情形——那正是留痕最容易漏的地方。所以这里只记 `touched`。
 */
function rememberTouchedCards(ctx: ToolContext, card: BoardCard): void {
  const sid = sessionKeyOf(ctx)
  if (!sid || !card?.id) return
  const set = touchedCards.get(sid)
  if (set) set.add(card.id)
  else touchedCards.set(sid, new Set([card.id]))
}

/** 所有 `board_*` 工具调用都从这里过：按参数里的 `cardId`（没有就按 `seq`）认出卡。 */
function rememberTouchedCard(ctx: ToolContext, args: Record<string, unknown>): void {
  const id = typeof args.cardId === 'string' ? args.cardId.trim() : ''
  if (id) {
    const c = getCard(id)
    if (c) rememberTouchedCards(ctx, c)
    return
  }
  const seq = typeof args.seq === 'number' ? args.seq : undefined
  if (seq === undefined) return
  const c = [...listCards(), ...allClosedCards()].find((x) => x.seq === seq)
  if (c) rememberTouchedCards(ctx, c)
}

/** 缺口指纹：同卡同缺口集只提醒一次；补了一项或新缺一项才会变。 */
function gapPrintOf(gaps: RecordGap[], lags: BlockState[] = []): string {
  return (
    gaps.map((g) => g.kind).sort().join(',') +
    '|blk:' +
    lags.map((s) => s.block).sort().join(',')
  )
}

/**
 * 落后整卡 ≥ `STALE_DAYS` 的区块（页签）：回答「这一块多久没动了」。
 *
 * 与 `recordGaps` 的 `stale` 互补、不重叠：`stale` 判**整卡**停没停（只在 `updatedAt` 老到
 * 阈值时才报），这里判**单块**跟不上整卡。一张卡天天有人写评论、决策区两个月没进东西时，
 * `stale` 不会响，而模型正是需要知道「决策这块该补了」。
 *
 * 空块**不算落后**（`behindDays` 为 `null`）：空是另一件事，已经有 `no-decision` 这类缺口在报，
 * 两边都报就成了同一件事说两遍。
 */
function laggingBlocks(card: BoardCard, now: number = Date.now()): BlockState[] {
  /* 已结项的卡不再催留痕：账已收口，再提醒只会让模型往历史卡上写。 */
  if (card.closedAt) return []
  /* 归类的账记在工作项上（同 `gapTail` / `gapsForTool`）：逐块催它补，等于催模型往容器卡塞留痕。 */
  if (allCards().some((c) => c.parentId === card.id)) return []
  return blockStates(card, now).filter((s) => s.behindDays !== null && s.behindDays >= STALE_DAYS)
}

/**
 * 区块落后的**一句话**：一块时点名它，多块时只报最严重的那个 + 一句概括。
 *
 * 粒度是刻意压的：一张卡三块都落后就报三行，三轮下来通知比正文还长，模型会开始忽略它。
 */
function blockLagLine(lags: BlockState[]): string {
  const sorted = [...lags].sort((a, b) => (b.behindDays ?? 0) - (a.behindDays ?? 0))
  const worst = sorted[0]
  const fix = BLOCK_FIX[worst.block]
  const ago = worst.daysAgo === 0 ? '今天' : `${worst.daysAgo} 天前`
  if (sorted.length === 1) {
    return `${BLOCK_LABEL[worst.block]}：已落后整卡 ${worst.behindDays} 天（该块最后记录 ${ago}）——${fix} 补一条`
  }
  const others = sorted.slice(1).map((s) => BLOCK_LABEL[s.block]).join('、')
  return (
    `有 ${sorted.length} 个区块落后整卡，最久的是${BLOCK_LABEL[worst.block]}` +
    `（落后 ${worst.behindDays} 天，最后记录 ${ago}）——先 ${fix} 补；另外还有：${others}`
  )
}

/**
 * 回合结束时算一次差集，把需要提醒的缺口攒成一条通知。
 *
 * 由 `chat-turns.ts` 在回合收尾调用；`enqueueNotice(wake: false)` 投递——**下一个用户输入时
 * 带入**，不打断、不额外起一轮。**用户看不到这条**（`wake:false` 不成消息，`takeNotices`
 * 只把它拼进下一轮请求的系统文本块），所以措辞是给模型看的：可以出现工具名。
 *
 * 报两类：整卡缺口（`recordGaps`）与**区块落后**（`laggingBlocks`，某块跟不上整卡 ≥ 阈值）。
 *
 * `now` 可传（判据要固定时间验 `stale`）；不传就用当前时刻。
 */
export function flushTurnGapNotices(sessionId: string, now: number = Date.now()): void {
  const touched = touchedCards.get(sessionId)
  touchedCards.delete(sessionId)
  if (!touched?.size) return

  const prints = gapPrints.get(sessionId) ?? new Map<string, string>()
  gapPrints.set(sessionId, prints)
  const counts = gapNoticeCount.get(sessionId) ?? new Map<string, number>()
  gapNoticeCount.set(sessionId, counts)

  const fresh: Array<{ card: BoardCard; gaps: RecordGap[]; lags: BlockState[] }> = []
  for (const id of touched) {
    const card = getCard(id) ?? allClosedCards().find((c) => c.id === id)
    if (!card) continue
    const gaps = gapsForTool(card, now)
    const lags = laggingBlocks(card, now)
    const print = gapPrintOf(gaps, lags)
    /* 指纹里**同时**含缺口种类与落后区块：缺口没变但「验收区也开始落后了」必须再提一次，
       只按缺口去重会把新出现的落后当成旧消息吞掉。 */
    if (print === (prints.get(id) ?? '')) continue
    prints.set(id, print)
    /* 齐备的卡在这里也把指纹落下了：以后再碰它指纹不变，一样不会提醒。 */
    if (!gaps.length && !lags.length) continue
    /* 同卡计数到顶就静默——但**指纹照常更新**（上面那句），所以「补了几项又缺了新的」
       不会被当成同一条旧缺口反复催。 */
    if ((counts.get(id) ?? 0) >= GAP_NOTICE_MAX_PER_CARD) continue
    counts.set(id, (counts.get(id) ?? 0) + 1)
    fresh.push({ card, gaps, lags })
  }
  if (!fresh.length) return

  const shown = fresh.slice(0, GAP_NOTICE_MAX_PER_TURN)
  const lines = shown.map(({ card, gaps, lags }) => {
    /* 卡头一行、细项缩进：缺口与区块落后共用同一张卡的标题，不各起一段。 */
    const items = [
      ...gaps.map((g) => `${g.detail}${GAP_FIX[g.kind] ?? ''}`),
      ...(lags.length ? [blockLagLine(lags)] : [])
    ]
    return `- #${card.seq} ${card.title}：\n` + items.map((t) => `  - ${t}`).join('\n')
  })
  const rest = fresh.length - shown.length
  if (rest > 0) lines.push(`- 另有 ${rest} 张卡也缺留痕（同样用 board_get 看缺什么）`)

  /* 标题按实际报了哪一类写：只落后没缺口时说成「有留痕缺口」，模型会对着一份没缺口的清单找缺口。 */
  const anyGaps = shown.some((f) => f.gaps.length)
  const anyLags = shown.some((f) => f.lags.length)
  const headline =
    anyLags && !anyGaps
      ? `本轮碰过的 ${fresh.length} 张卡有区块落后`
      : anyLags
        ? `本轮碰过的 ${fresh.length} 张卡留痕待补（缺口 + 区块落后）`
        : `本轮碰过的 ${fresh.length} 张卡有留痕缺口`

  enqueueNotice(sessionId, {
    toolUseId: `board-gaps-${now}-${shown.map((s) => s.card.id).join('-')}`,
    headline,
    body: `你这一轮动过的卡里，留痕还没补完：\n${lines.join('\n')}\n\n补不补由你判断；要补就现在补，别等用户来问。`,
    wake: false,
    model: gapNoticeModel(sessionId)
  })
}

/** 通知里的 `model` 只是 `enqueueNotice` 的形状要求（`wake:false` 时不会被用到），取会话模型兜底。 */
function gapNoticeModel(sessionId: string): ChatModelConfig {
  const m = resolveModelRefOrNull(getSession(sessionId)?.model) ?? resolveDefaultModel()
  return m ?? { adapter: 'openai', providerId: '', baseURL: '', model: '' }
}

/** 已结项的卡（`listCards` 会过滤掉，这里要能取到）。 */
function allClosedCards(): BoardCard[] {
  // 不另开查询接口：结项的卡数量少，且只在「按序号查」「搜索」两处需要。
  return allCards().filter((c) => typeof c.closedAt === 'number' && c.closedAt > 0)
}

/**
 * 结项四组里有没有命中关键词（`q` 已小写化）。
 *
 * 拆条走 `closeoutItems`，与 `board_get` 的输出口径一致——表单用 `\n` 存多条，
 * 搜「描述」那种直接 `toLowerCase().includes` 就够，不必精确到条。
 */
function closeoutHitsKeyword(c: BoardCloseout, q: string): boolean {
  return [c.stable1, c.stable2, c.improve1, c.improve2].some((raw) =>
    closeoutItems(raw).some((item) => item.toLowerCase().includes(q))
  )
}

/**
 * 搜索结果里给结项卡附一行摘要，形如 `（已结项 · 4 条结论）`。
 *
 * ## 为什么带摘要但不带全文（我的判断）
 *
 * **带全文会把输出撑爆**：一张卡四组最多各 5 条、单条可达 200 字符，全文就是 4KB 起，
 * 搜出 10 张结项卡就 40KB——搜索是「一次拿一批候选」的工具，不是「读一张卡」的工具，
 * 那种体量会挤掉同一批里的其它命中，反而更难挑。
 *
 * **但完全不提也不对**：只给标题时，AI 没法区分「这是一张在做的卡」和「这是以前做过、
 * 有 4 条结论的卡」，会照着在读的卡去重新做一遍。题目里说的「搜到了还得再 board_get 一次」
 * 那个代价是**有意的**：`board_get` 一次只读一张，读者已经决定了要看哪张。
 *
 * 所以折中：**告诉它有结论、几条、以及怎么取**。一句话的成本，换掉「不知道有经验可查」。
 */
function closeoutSummary(c: BoardCard): string {
  if (!c.closeout) return ''
  const n = [c.closeout.stable1, c.closeout.stable2, c.closeout.improve1, c.closeout.improve2]
    .reduce((acc, raw) => acc + closeoutItems(raw).length, 0)
  if (!n) return ''
  return `（已结项 · ${n} 条结论，用 board_get 看全文）`
}

async function runBoardSearch(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const q = typeof a.query === 'string' ? a.query.trim().toLowerCase() : ''
  if (!q) return { content: '请给一个非空的 query。', summary: '参数无效', isError: true }
  const kind = a.kind === 'req' || a.kind === 'bug' ? a.kind : undefined
  /*
   * **默认搜全部项目**（与 `board_list` 相反）。
   *
   * 理由：这个工具的用途就是「这事以前在哪个项目里提过」，限死在一个项目里会漏掉
   * 恰恰最该找到的那些（跨项目的重复需求）。要只搜一个项目就显式传 `project`。
   */
  const explicit = typeof a.project === 'string' ? a.project.trim() : ''
  let projectId = ''
  if (explicit) {
    const resolved = resolveProjectArg(a.project, ctx)
    if ('error' in resolved) return resolved.error
    projectId = resolved.projectId
  }
  /*
   * 候选集**包含已结项的卡**（方案 §4.2 第二步）。
   *
   * 以前只有 `listCards()`，于是「这件事以前做过吗」永远搜不到做过的那张——恰恰是最该搜到的那张。
   * 结项卡的结论（`closeout` 四组）就存在这张卡上，搜不到等于那份经验彻底断在这里。
   *
   * **与 `board_list` 的分工没有改变**：`board_list` 仍是「现在都有什么事」（结项卡不出现，
   * `board-store.ts` 那层过滤一个字没动，别改）；`board_search` 是「历史上有没有过」，
   * 结项卡必须在内。两个工具的语义本来就不同，不是同一份候选集。
   */
  let cards = [...listCards(), ...allClosedCards()]
  if (projectId) cards = cards.filter((c) => c.projectId === projectId)
  if (kind) cards = cards.filter((c) => c.kind === kind)

  const labelOf = (c: BoardCard): string | undefined => {
    if (projectId) return undefined
    return listProjects(true).find((x) => x.id === c.projectId)?.name ?? c.projectId
  }

  /*
   * **按编号（seq）搜**（决策 #1：「看板搜索支持按 #编号(seq) 匹配」）。
   *
   * 两种写法都认：`#14` 与 `14`。用户说「#14 那张卡」时带井号，直接复制界面上的编号时也带；
   * 但搜「14」时不该漏掉 14 号卡——**多命中比漏掉好**（命中里会标明是「编号」命中，
   * 用户自己能分辨「这是编号 14」还是「标题里有个 14」）。
   *
   * 只在「去掉开头 `#` 后是纯数字」时当编号用：
   *  - `#abc` / `#` / `#14a` → 不当编号，走原来的文本匹配（`#` 会留在 `q` 里，自然匹配不到东西，
   *    也不会崩）；
   *  - 前导 0（`#014`）按十进制解析成 14——`Number('014') === 14`，与界面上 `#14` 是同一张。
   *
   * **不是**「数字就当编号」：先剥 `#` 再判纯数字，`/^\d+$/` 上不匹配的（空串、带字母）一律不认。
   */
  const seqQuery = (() => {
    const bare = q.startsWith('#') ? q.slice(1) : q
    return /^\d+$/.test(bare) ? Number(bare) : null
  })()

  const hits: string[] = []
  /* #87：命中集的板属构成（头部计数用）。按**实际命中**的卡数，不是候选集。 */
  let hitReq = 0
  let hitBug = 0
  for (const c of cards) {
    const where: string[] = []
    /* 编号命中排最前：用户搜数字时多半就是冲着编号来的。 */
    if (seqQuery !== null && c.seq === seqQuery) where.push('编号')
    if (c.title.toLowerCase().includes(q)) where.push('标题')
    if ((c.description ?? '').toLowerCase().includes(q)) where.push('描述')
    if ((c.features ?? []).some((f) => f.text.toLowerCase().includes(q))) where.push('功能点')
    if (c.comments.some((cm) => cm.body.toLowerCase().includes(q))) where.push('评论')
    if ((c.decisions ?? []).some((d) => [d.conclusion, d.reason, d.rejected ?? '', d.scope].join(' ').toLowerCase().includes(q)))
      where.push('决策')
    /*
     * **里程碑与提交也参与匹配**（#84）：进度事件（「澄清对齐完」「判据全绿」）常常只写在
     * 里程碑里，结论关键词常常只在提交信息里——只搜描述会得出「没有这张卡」的错误答案。
     * 提交按 **message + sha** 一起搜：用户贴着短 sha 问「这是哪张卡」是常见场景。
     */
    if ((c.milestones ?? []).some((m) => [m.title, m.detail ?? ''].join(' ').toLowerCase().includes(q)))
      where.push('里程碑')
    if ((c.commits ?? []).some((k) => [k.message ?? '', k.sha].join(' ').toLowerCase().includes(q)))
      where.push('提交')
    /*
     * **结项结论也参与匹配**：这是「这件事以前做过吗」的主要落点。之前不搜它，
     * 等于搜「软删」时找不到那张结项卡上写着「用软删不物理删」的经验。
     */
    if (c.closeout && closeoutHitsKeyword(c.closeout, q)) where.push('结项结论')
    if (where.length) {
      if (c.kind === 'req') hitReq++
      else hitBug++
      hits.push(`${cardLine(c, labelOf(c))}${closeoutSummary(c)}\n  命中：${where.join(' / ')}`)
    }
  }
  if (!hits.length) {
    return {
      content: `没有卡命中「${a.query}」${projectId ? '（只搜了指定项目）' : '（已搜全部项目）'}。`,
      summary: '0 条命中'
    }
  }
  /*
   * #87：与 `board_list` 同口径——省略 `kind` 时头部写两张板的命中构成（「命中 N 张卡（需求 X / Bug Y）」），
   * 两数之和等于命中数；传了 `kind` 时保持原写法不带计数（已限定单板，再写一遍是废话）。
   */
  const kindBreakdown = kind ? '' : `（需求 ${hitReq} / Bug ${hitBug}）`
  const scopeNote = projectId ? '（只搜了指定项目）' : '（跨全部项目；序号是项目内唯一的，注意看项目名）'
  return {
    content: `命中 ${hits.length} 张卡${kindBreakdown}${scopeNote}：\n${hits.join('\n')}`,
    summary: `${hits.length} 张卡命中`
  }
}

async function runBoardDecisions(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const scope = typeof a.scope === 'string' ? a.scope.trim() : ''
  if (!scope) return { content: '请给 scope（模块名或文件路径）。', summary: '参数无效', isError: true }
  /*
   * **项目必填**：决策是项目内的约束（「这个项目不用 redux」）。跨项目返回会让
   * A 项目的结论去限 B 项目——那是最难发现的一类错误：模型照着一个不相干的约束改代码。
   */
  const resolved = resolveProjectArg(a.project, ctx, { required: true })
  if ('error' in resolved) return resolved.error
  const projectId = resolved.projectId

  const hits = listDecisionsByScope(scope).filter((h) => {
    const c = getCard(h.cardId)
    return c?.projectId === projectId
  })
  if (!hits.length) {
    const p = listProjects(true).find((x) => x.id === projectId)
    return {
      content:
        `项目「${p?.name ?? projectId}」里，「${scope}」上没有查到历史决策。\n` +
        `（这不等于没定过——scope 由写决策的人填，可能填的是别的写法；也可能结论在另一个项目里，` +
        `那样的话本工具**故意**不返回。）`,
      summary: '0 条决策'
    }
  }
  const p = listProjects(true).find((x) => x.id === projectId)
  const lines = [`项目「${p?.name ?? projectId}」里，「${scope}」上查到 ${hits.length} 条历史决策（按时间升序）：`]
  for (const h of hits) {
    const d = h.decision
    lines.push('', ...decisionStatusLines(d, true))
    lines.push(
      `- 范围：\`${d.scope}\`（${d.stage === 'semantic' ? '语义级' : d.stage === 'scope' ? '范围级' : '实现细节'}）· ${d.decidedBy} · ${decisionWhenText(d, true)}`
    )
    lines.push(`- 属于卡 #${h.cardSeq} ${h.cardTitle}（${COLUMN_LABEL[h.column]}）\`${h.cardId}\``)
  }
  const superseded = hits.filter((h) => h.decision.status === 'superseded').length
  if (superseded) lines.push('', `⚠️ 其中 ${superseded} 条**已失效**：它们的结论现在不作数，别照着做。`)
  const rejectedCount = hits.filter((h) => h.decision.status === 'rejected').length
  if (rejectedCount)
    lines.push('', `⚠️ 其中 ${rejectedCount} 条**已被否**：不要按它们的结论做（看「驳回理由」了解当初为什么否）。`)
  return { content: lines.join('\n'), summary: `${hits.length} 条决策` }
}

/**
 * `board_comment` 的已声明参数名（与 `inputSchema` 一致）。
 *
 * 为什么要有这份名单：模型传错名字时旧实现静默丢弃（实测传过 `subject` 给 `board_link_commit`）。
 * **加参数时必须同步这里**，否则新参数会被当成「未识别」在回执里被点名——
 * 而模型看到「未识别的参数：parentId」会以为这个功能不存在。
 */
const COMMENT_PARAMS = ['cardId', 'body', 'parentId', 'commits', 'target', 'blocking'] as const

/** `board_resolve` 的已声明参数名（同上，加参数时必须同步）。 */
const RESOLVE_PARAMS = ['cardId', 'commentId', 'note', 'target'] as const

/** 回复时一起登记的提交：`sha` 必填，`message` 可省（校验通过时以 git 里的为准）。 */
type ReplyCommitArg = { sha: string; message?: string }

/**
 * 从工具参数里读 `commits`。
 *
 * 接受两种写法：`['abc123']` 与 `[{ sha: 'abc123', message: '...' }]`。
 * 为什么都收：模型两种都会写，而为了「只允许一种」拒掉它没有任何好处——
 * 它能表达的语义完全相同。**不是字符串也不是带 sha 的对象 → 直接丢弃**（由回执点名）。
 */
function readReplyCommits(v: unknown): { commits: ReplyCommitArg[]; bad: number } {
  if (!Array.isArray(v)) return { commits: [], bad: 0 }
  const commits: ReplyCommitArg[] = []
  let bad = 0
  for (const item of v) {
    if (typeof item === 'string' && item.trim()) commits.push({ sha: item.trim() })
    else if (item && typeof item === 'object' && typeof (item as ReplyCommitArg).sha === 'string' && (item as ReplyCommitArg).sha.trim()) {
      const o = item as ReplyCommitArg
      commits.push({ sha: o.sha.trim(), ...(typeof o.message === 'string' && o.message ? { message: o.message } : {}) })
    } else bad++
  }
  return { commits, bad }
}

/**
 * `board_comment`：写评论；带 `parentId` 时是回复，并可同时登记提交。
 *
 * ## 三件事是一个动作（文章 128 行）
 *
 * 原文：「Agent 会主动读取 CR 上的 unresolved 评论，按评论内容修改对应文档或代码、
 * **提交新 commit**、回复并 resolve」。**「做了什么改动」和「这条评论处理完了」是同一个动作的两半**：
 * 分两次调工具，AI 容易漏掉后者；分开之后「这条评论是被哪个提交解决的」这个关系也丢了。
 *
 * 所以带 `parentId` 的回复可以同时带 `commits`，三件事由一次调用完成：
 * 写回复 → 挂提交 → 把被回复那条标已解决。
 *
 * ## 部分失败：回复优先，不回滚
 *
 * 提交挂失败**不让回复失败**：回复本身是主要目的（用户的话得到了回应）。
 *  - 某个 sha 找不到 → 跳过它，回执点名，其余照挂；
 *  - 那条评论**照常 resolve**（回复成功了）。
 * 既不回滚整个操作，也不静默跳过——**部分成功要说出来**，否则 AI 会以为都成了。
 *
 * ## 边界
 *
 *  - `commits` 只在一级回复里生效：一级评论不带提交（还没处理什么，挂了也没有对应的评论）。
 *    传了也不报错，回执说明被忽略。
 *  - `parentId` 指向不存在 / 别的卡的评论 → 服务层拒（`invalid`），原话带出来。
 *  - 回复的对象若本身是二级，服务层会自动挂到一级父上；自动 resolve 的目标就是那条一级父。
 *  - AI resolve 自己写的评论：服务层现在放行（#79 起与关别人的同一规则），这里不预判。
 *  - **AI 写的评论是记录型**（`blocking: false`），不挡「待澄清 → 澄清确认」的门；
 *    入参不接受 `blocking`（待处理只能由人在界面上升级）。
 *
 * ## 回执为什么是两句
 *
 * 模型读回执是为了决定下一步。所以第一句给**结果**，需要补救的东西单独列在第二句——
 * 三句平铺（回复已写 / 挂了两个提交 / 已标解决）读起来像流水账，「哪个没挂上」夹在中间会漏看。
 */
async function runBoardComment(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  const body = typeof a.body === 'string' ? a.body : ''
  if (!cardId) return { content: '请给 cardId。', summary: '参数无效', isError: true }
  if (!body.trim()) return { content: '评论正文不能为空。', summary: '参数无效', isError: true }
  const tg = guardBoardTarget(a, cardId)
  if (tg) return tg

  const extras = unknownParams(a, COMMENT_PARAMS)
  const caller = aiCaller(ctx)
  const parentId = typeof a.parentId === 'string' ? a.parentId.trim() : ''
  const { commits: wantCommits, bad: badCommits } = readReplyCommits(a.commits)

  /* — 第一步：写回复（主目的，先做；它成功后续才有意义） — */
  const r = addComment(cardId, {
    authorId: caller.id,
    authorName: caller.name,
    body,
    /*
     * #79：`blocking` 原样转给服务层，让它用自己的原话拒掉（「待处理只能由人升级」）。
     * 不在这里静默丢弃：丢掉的话模型会看到「未识别的参数已忽略」，以为只是没生效，
     * 而真正的原因是它没有被允许这么做。
     */
    ...(a.blocking !== undefined ? { blocking: a.blocking === true } : {}),
    ...(parentId ? { parentId } : {})
  }, caller, claimOf(ctx))
  if (!r.ok) return boardFailure(r)

  /* 找出新写的那条，以及它实际挂的父（parentId 可能被上挂过）。 */
  const mine = r.card.comments[r.card.comments.length - 1]
  const parent = mine?.parentId ? r.card.comments.find((x) => x.id === mine.parentId) : undefined
  const isReply = !!parent

  /** 需要 AI 知道的问题，集中放这里，最后并成第二句。 */
  const problems: string[] = []

  /* — 第二步：挂提交（只在回复里；逐个挂，局部失败不影响其它） — */
  const linked: string[] = []
  if (wantCommits.length && !isReply) {
    problems.push('`commits` 只在回复（带 parentId）里生效，一级评论没有要处理的改动，这几个提交没挂')
  } else if (wantCommits.length) {
    for (const want of wantCommits) {
      const resolved = await resolveCommitChecked(want.sha)
      if (resolved.kind === 'bad-format') {
        problems.push(`\`${want.sha}\` 不是合法的提交 sha（需 4-40 位十六进制），未挂`)
        continue
      }
      if (resolved.kind === 'not-found') {
        problems.push(`仓库里找不到提交 \`${want.sha}\`，未挂（确认 sha 与当前工作区）`)
        continue
      }
      const verified = resolved.kind === 'ok' ? resolved.ref : null
      const ar = addCommit(cardId, {
        sha: verified?.sha ?? want.sha,
        message: verified?.message ?? want.message ?? '',
        ...(verified?.author ? { author: verified.author } : {}),
        ...(verified?.at !== undefined ? { at: verified.at } : {}),
        source: 'agent'
      }, claimOf(ctx))
      if (!ar.ok) {
        problems.push(`把提交 \`${want.sha}\` 挂到卡上失败：${ar.message ?? ar.reason}`)
        continue
      }
      linked.push((verified?.sha ?? want.sha).slice(0, 8))
      if (!verified) problems.push(`\`${want.sha}\` 未校验（当前没有挂载工作区），已按原值挂上`)
    }
  }
  if (badCommits) problems.push(`commits 里有 ${badCommits} 项无法识别（既不是 sha 字符串，也没有 sha 字段），已跳过`)

  /* — 第三步：把被回复的那条标已解决（回复成功就算处理完） — */
  let resolved = false
  if (parent && !parent.parentId && parent.resolved !== true) {
    const rr = setCommentResolved(cardId, parent.id, true, caller)
    if (rr.ok) resolved = true
    else problems.push(`那条评论没能标为已解决：${rr.message ?? rr.reason}`)
  }

  if (extras.length) {
    problems.push(`未识别的参数已忽略：${extras.join('、')}（本工具接受 ${COMMENT_PARAMS.join(' / ')}）`)
  }

  /* — 回执：第一句给结果，第二句列需要补救的 — */
  const head = isReply
    ? `已回复 ${parent!.authorName} 的评论${resolved ? '，并标为已解决' : ''}`
    : `已给 #${r.card.seq} ${r.card.title} 写了一条评论`
  const tail = linked.length ? `；顺带挂了 ${linked.length} 个提交（${linked.join('、')}）` : ''
  return {
    content: `${head}${tail}。${revisionHint(r.card)}` + (problems.length ? `\n\n⚠️ 需要你留意：${problems.join('；')}。` : ''),
    // summary 也要让「有要补救的」看得出来——列表里只显示这一行。
    summary: problems.length
      ? `已写${isReply ? '回复' : '评论'}（${problems.length} 处需留意）`
      : isReply && resolved
        ? '已回复并标记已解决'
        : '已写评论'
  }
}

/**
 * `board_resolve`：只标记、不回复。
 *
 * 权限判定只有服务层 `setCommentResolved` 一处（#79 起人与 AI 都能关任意评论，
 * 包括自己写的记录评论），这里不重复判，只把服务层的拒绝翻成模型能照做的话。
 */
async function runBoardResolve(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  const commentId = typeof a.commentId === 'string' ? a.commentId.trim() : ''
  if (!cardId) return { content: '请给 cardId。', summary: '参数无效', isError: true }
  if (!commentId) return { content: '请给 commentId。', summary: '参数无效', isError: true }
  const tg = guardBoardTarget(a, cardId)
  if (tg) return tg

  const extraNote = extraParamNote(a, RESOLVE_PARAMS)

  const caller = aiCaller(ctx)
  const r = setCommentResolved(cardId, commentId, true, caller)
  if (!r.ok) {
    if (r.reason === 'invalid') {
      return {
        content: `${r.message ?? ''}\n\n要标记的是它所属的一级评论：先用 board_get 找到 parentId 指向的那条。${extraNote}`,
        summary: '不能标记这条评论',
        isError: true
      }
    }
    return boardFailure(r)
  }
  const note = typeof a.note === 'string' && a.note.trim() ? a.note.trim() : ''
  const target = r.card.comments.find((x) => x.id === commentId)
  return {
    content:
      `已把 #${r.card.seq} 上 ${target?.authorName ?? '某人'} 写的那条评论标为已解决。${revisionHint(r.card)}` +
      (note ? `\n\n处理说明（本次回执，未写进评论）：${note}` : '') +
      extraNote,
    summary: '已标记已解决'
  }
}

/**
 * `board_link_commit` 的**已声明参数名**（与 `inputSchema` 一致，也与 `BoardCommitRef` 的字段一致）。
 *
 * 为什么要把这份名单写成常量：模型传错名字（实测传过 `subject`）时，旧实现把它当不存在、
 * 静默存成空串——用户以为关联成功了，实际丢了一段信息。有了这份名单就能在回执里点名。
 * **加字段时这里与 `inputSchema` 要一起改**（下面 `runBoardLinkCommit` 的开头会核对）。
 */
const LINK_COMMIT_PARAMS = ['cardId', 'sha', 'message', 'author', 'package', 'additions', 'deletions', 'target'] as const

/**
 * 挑出调用方传了、但本工具**不认识**的参数名。
 *
 * 为什么要做这件事、不只靠 schema：schema 是给模型看的说明，**不是运行时过滤**——
 * 主进程收到的 `args` 是模型原样发来的对象，多出来的键不会有任何人报错。
 * 于是「字段名猜错」的后果是静默的：值丢了、调用还返回成功。
 * 这类错误用户看不出来（只知道「我明明填了标题」），所以必须在回执里说出来。
 */
function unknownParams(a: Record<string, unknown>, known: readonly string[]): string[] {
  const set = new Set(known)
  return Object.keys(a).filter((k) => !set.has(k))
}

/**
 * 工具层统一的「未识别参数」提示句。
 *
 * 为什么抽出来：12 个看板工具都有同一段「挑未知参数 + 拼回执句」，重复写一遍只是样板
 * （jscpd 会把它们逐对报成新增重复），口径也本该一处定义——将来改措辞不会漏改一处。
 */
function extraParamNote(a: Record<string, unknown>, known: readonly string[]): string {
  const extras = unknownParams(a, known)
  return extras.length
    ? `\n\n⚠️ 未识别的参数已被忽略：${extras.join('、')}。本工具接受的参数是 ${known.join(' / ')}。`
    : ''
}

async function runBoardLinkCommit(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  const shaInput = typeof a.sha === 'string' ? a.sha.trim() : ''
  if (!cardId || !shaInput) return { content: '请给 cardId 与 sha。', summary: '参数无效', isError: true }
  const tg = guardBoardTarget(a, cardId)
  if (tg) return tg

  // 传了不认识的参数：不拒绝（可能只是多带了一个无害的键），但必须在回执里点名。
  const extras = unknownParams(a, LINK_COMMIT_PARAMS)
  const extraNote = extras.length
    ? `\n\n⚠️ 未识别的参数已被忽略：${extras.join('、')}。本工具接受的参数是 ${LINK_COMMIT_PARAMS.join(' / ')}` +
      (extras.includes('subject') ? '（提交信息首行用 `message`，不是 `subject`）' : '') +
      '。如果其中本意是要传的字段，请改名后重新调用。'
    : ''

  /*
   * 先经 git 校验 sha。
   *
   * 旧实现直接接受任何字符串，后果是界面上留一条点进去 diff 为空的死链——
   * 用户以为关联成功，实际什么都没关联上（实测 `deadbeef1234` 被原样接受）。
   *
   * 三种「解析不到」要分开处理，压成一种会给出误导性的错误：
   *  - `no-workspace`：没打开过项目，**无从校验**。放行，但回执明说「未校验」——
   *    假装校验了比不校验更糟。
   *  - `bad-format` / `not-found`：有工作区、但这不是一个真实提交。**拒绝**。
   */
  const resolved = await resolveCommitChecked(shaInput)
  if (resolved.kind === 'bad-format') {
    return {
      content: `\`${shaInput}\` 不是合法的提交 sha（需要 4-40 位十六进制字符）。${extraNote}`,
      summary: 'sha 格式不对',
      isError: true
    }
  }
  if (resolved.kind === 'not-found') {
    return {
      content:
        `仓库里找不到这个提交：\`${shaInput}\`。请确认 sha 是否正确、以及当前工作区是否就是那个仓库。` +
        `（可以传短 sha，但至少 4 位；完整 40 位最稳妥。）${extraNote}`,
      summary: '仓库里找不到该提交',
      isError: true
    }
  }

  const verified = resolved.kind === 'ok' ? resolved.ref : null
  const unverifiedNote =
    resolved.kind === 'no-workspace'
      ? `\n\n⚠️ 当前没有挂载工作区，**无法校验这个 sha**（未做存在性检查）。落盘的是你给的 \`${shaInput}\`。`
      : ''

  /*
   * #58 测试门：挂提交前由服务层自动跑一次卡上的测试命令（未过期的通过结果直接复用）。
   * 未配命令 / 已结项 / 回收站 / 卡不存在会跳过这里——那些情形交给下面的 `addCommit` 给出原本的拒绝原因。
   */
  const beforeCard = getCard(cardId)
  if (beforeCard && !isClosed(beforeCard) && !isDiscarded(beforeCard)) {
    const gate = await ensureTestCheck(cardId)
    if (!gate.ok) {
      const shownSha = (verified?.sha ?? shaInput).slice(0, 8)
      return {
        content:
          `测试门没有通过，提交 \`${shownSha}\` 没有挂到 #${beforeCard.seq}「${beforeCard.title}」上：\n` +
          `${gate.message ?? '测试未通过'}\n\n` +
          '请先修到测试命令退出码 0 再重试（下次调用 board_link_commit 时服务层会自动按当前 HEAD 重跑；' +
          '未通过 / 超时 / 未执行 / 命令或 HEAD 变化后的旧结果都不算通过）。' +
          extraNote,
        summary: '测试未通过，未挂提交',
        isError: true
      }
    }
  }

  /*
   * #92 并发竞态：上面 `resolveCommitChecked` / `ensureTestCheck` 都带 await，期间别的会话可能已经写过
   * 这张卡（revision 变了）。开头那次 `guardBoardTarget` 的快照此刻可能已过期——**在真正落盘前再跑一次
   * 同一份 target**，后到者被 stale 拒写，而不是拿旧快照覆盖别人的改动。这里到 `addCommit` 之间没有
   * await，所以「复检 → 落盘」在同一段同步代码里完成，中间不会插进另一次写。
   *
   * 这次复检**不会误拒合法的单次写**，依赖 `board-store.ts` 的两条不变量：`testCheck` 不进内容指纹
   * （`contentHashOf`），且 `recordTestCheck` 不刷 `updatedAt`。所以 `ensureTestCheck` 真跑测试、
   * 落 `testCheck`、`persist()` 时 `bumpRevisions()` 不会把 revision 顶一格——同一张卡的 target 仍然对得上。
   * 若哪天有人把 `testCheck` / `updatedAt` 算进指纹，这里就会把「刚跑完测试的合法挂提交」误判成 stale。
   */
  const staleGuard = guardBoardTarget(a, cardId)
  if (staleGuard) return staleGuard

  /*
   * 校验通过时**以 git 里的真实值为准**：sha 存完整 40 位（短前缀会让以后 `deadbeef` 这类
   * 前缀产生歧义），message / author / at 也用 git 的——调用方传错或漏传都不影响落盘内容。
   * 没校验时（无工作区）只能用调用方给的值，message 缺了就是空串（回执会提一句）。
   */
  const r = addCommit(cardId, {
    sha: verified?.sha ?? shaInput,
    message: verified?.message ?? (typeof a.message === 'string' ? a.message : ''),
    ...(verified?.author
      ? { author: verified.author }
      : typeof a.author === 'string' && a.author
        ? { author: a.author }
        : {}),
    ...(verified?.at !== undefined ? { at: verified.at } : {}),
    ...(typeof a.package === 'string' && a.package.trim() ? { package: a.package.trim() } : {}),
    source: 'agent',
    ...(typeof a.additions === 'number' ? { additions: a.additions } : {}),
    ...(typeof a.deletions === 'number' ? { deletions: a.deletions } : {})
  }, claimOf(ctx))
  if (!r.ok) return boardFailure(r)

  const shown = (verified?.sha ?? shaInput).slice(0, 8)
  const total = (r.card.commits ?? []).length
  const msgNote = !verified && !(typeof a.message === 'string' && a.message.trim())
    ? '\n\n⚠️ 这次没有提交信息（没校验、也没传 `message`），列表里只能看到 sha。'
    : ''
  return {
    content:
      `已把提交 \`${shown}\` 关联到 #${r.card.seq} ${r.card.title}（这张卡现在共 ${total} 个提交）。${revisionHint(r.card)}` +
      unverifiedNote +
      extraNote +
      msgNote,
    summary: '已关联提交'
  }
}

/**
 * `board_move`：AI 自己换列（方案 D8 给的动作；#51 起 AI 也可以一次跨多列）。
 *
 * 服务层已经有全部规则，这里**只是转交 + 把拒绝翻成人话**：
 *  - 向前推进 → `advanceCard`（#51 唯一的向前写入口：逐列硬证据 + 经过列里程碑；证据不齐在
 *    下面先由 `evaluateAdvance` 给出逐门回执，服务层还会再强制一次）；跨多列不再按身份拒绝，
 *    每一道门照常校验；
 *  - 往回跨格 → 允许（D13）：带 `reason` 走 `setColumnWithNote`，否则 `setColumn`；
 *  - 同列 → `setColumn`；已结项的卡 → `invalid`。
 *
 * 为什么不在工具层再判一次列序：那会有两份规则，迟早有一份先改。
 */
async function runBoardMove(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  const column = a.column
  if (!cardId) return { content: '请给 cardId。', summary: '参数无效', isError: true }
  const tg = guardBoardTarget(a, cardId)
  if (tg) return tg
  if (
    column !== 'clarify' &&
    column !== 'clarified' &&
    column !== 'planned' &&
    column !== 'building'
  ) {
    return {
      content: `column 必须是 clarify / clarified / planned / building 之一，收到的是「${String(column)}」。`,
      summary: '参数无效',
      isError: true
    }
  }

  const before = getCard(cardId)
  const from = before?.column
  const reason = typeof a.reason === 'string' && a.reason.trim() ? a.reason.trim() : ''
  /*
   * 三个分支，只有「退回且带 reason」走合成函数：
   *
   *  1. **退回 + 有 reason** → `setColumnWithNote`：换列与依据合成一次落盘、一次广播，
   *     依据写成卡评论里的 `systemNote: 'rollback'`（协议里本来就有这个值域）。
   *  2. 推进 → `advanceCard`（#51 唯一向前写入口：逐门证据与里程碑在服务层强制；推进不需要依据）；
   *     同列 → `setColumn`（同列时 reason 没处落）
   *  3. 退回但没 reason → `setColumn`（无依据可写，不该凭空塞一条空评论）
   *
   * **为什么只有退回才落依据**：退回是「把事交回给人」，模型必须说清哪里不对；
   * 推进是模型自己完成了一步，理由可有可无。而且若推进也落，AI 每推一格就多一条评论，
   * 卡的评论流会被它自己刷满。
   *
   * 「退回」的判据用 `BOARD_COLUMN_ORDER` 的列序（协议里唯一的列序来源），
   * 与下面回执文案的 `forward` 判断共用同一个口径——两处必须一致，否则会出现
   * 「回执说退回、却没落依据」这种自相矛盾。
   */
  const targetIdx = BOARD_COLUMN_ORDER.indexOf(column)
  const fromIdx = from ? BOARD_COLUMN_ORDER.indexOf(from) : -1
  const isRollback = fromIdx >= 0 && targetIdx >= 0 && targetIdx < fromIdx
  const isForward = !!before && fromIdx >= 0 && targetIdx > fromIdx

  /*
   * 草稿卡不许推进列（2026-12-17）。服务层 `setColumn` / `advanceCard` 都会拦
   * （`draftMoveBlocked`），这里提前说清：
   *  - 若让它先撞「推进门证据不齐」，模型会去补证据，而正确动作是请人先确认；
   *  - 归类不受限（`draftMoveBlocked` 内部排除），它的专门文案在下面那个分支里。
   */
  if (before && draftMoveBlocked(before, allCards().some((c) => c.parentId === before.id))) {
    return { content: draftMoveMessage(before), summary: '草稿卡不能推进列', isError: true }
  }

  /*
   * #51 推进门：向前推进前先逐门校验证据（服务层 `advanceCard` 还会强制一次，这里提前把
   * 每道门 ✓/✗、缺口事实与 `maxReachable` 放进回执，方便模型判断该补什么）。
   * 证据不齐 → **整体拒绝目标列**，不自动降级、不出 F 卡、不写盘。
   * 归类卡（`effectiveCardType === 'category'`）不占列，不接受列推进。
   */
  if (isForward && before) {
    if (effectiveCardType(before, allCards().some((c) => c.parentId === before.id)) === 'category') {
      return {
        content: `#${before.seq}「${before.title}」是归类卡（不占列），不按列推进；进度由工作项汇总，不需要 board_move。`,
        summary: '归类卡不能按列推进',
        isError: true
      }
    }
    const check = evaluateAdvance(before, column, gateOpts())
    if (!check.ok) {
      return {
        content: formatAdvanceBlockReport(column, check),
        summary: '推进门证据不齐',
        isError: true
      }
    }
  }

  /*
   * 需求卡提议（M2-F）：**向前推进经过的质量门里只要有一列开着，就不写列、只登记 F 提议**。
   *
   * 判据是「调用前后的列」，所以必须在任何写之前算：换完再算拿到的是新列，判不出方向。
   *
   *  · 经过区间（`from` 之后到 `to` 含）任一列质量门开着 → F 卡 `reqadvance`，
   *    **本函数直接返回**（不落盘、不出 E）。列真的不变，等用户在会话里点「确认推进」，
   *    确认时由 `chat:resolve-req` 经 `advanceCard` 逐门重评并落盘。
   *  · 区间内质量门全关 → `classifyMove` 返回 null，落到下面 `advanceCard` 落盘、不出卡。
   *  · 回退 → E 卡 `reqmove`，纯通知、**不进边车**（事已写进 board.json 的 column）。
   *
   * ## 为什么这里必须真的不落盘（原来那版是错的）
   *
   * 原实现「先 setColumn 再挂 F 卡」——卡已经挪过去了，用户点「确认推进」时
   * `card.column !== seed.from`，`resolveAdvance` 必判 stale，**F 卡永远确认不了**，
   * 且实际效果是「AI 自己推进、用户确认没用」，违背方案原意（§3.1/§5-F：往前必确认）。
   * 现在把「登记提议」与「真正换列」拆开：本函数只登记，`chat:resolve-req` 才经 `advanceCard` 换列。
   */
  const gates = readBoardSettings().qualityGates
  const proposal = from ? classifyMove(from, column, reason, gates) : null
  if (proposal && proposal.kind === 'reqadvance') {
    /*
     * **不查有没有同目标列的 pending 提议**：用户明确要求撤掉这条判重。
     * 理由（用户原话）：「申请不通过，我让 ai 改，然后他在申请，有什么问题吗？」
     * 正常流程就是反复申请；重复申请最坏只是会话里多一张 F 卡，用户无视即可，两张都点第二张走 stale。
     * 代码里拦反而会在 AI 真想再推一次时**静默吞掉**，让用户看不到那张卡——比多一张卡更糟。
     * 抑制重复**只靠回执文案**（见下面 content「不要重复调用」）。
     */
    const filled = fillAdvanceSeed(proposal, cardId)
    const seq = filled.kind === 'reqadvance' ? filled.seq : undefined
    const title = filled.kind === 'reqadvance' ? filled.title : undefined
    return {
      content:
        `已为 #${seq ?? '?'}「${title ?? ''}」提交推进申请：${COLUMN_LABEL[from as keyof typeof COLUMN_LABEL] ?? from} → ${COLUMN_LABEL[column as keyof typeof COLUMN_LABEL] ?? column}。` +
        `**列还没有变**，需要用户在会话里点「确认推进」才会真正移动。**不要重复调用**，用户能看到这张确认卡。`,
      summary: '已提交推进申请，待用户确认',
      reqproposal: filled
    }
  }

  const caller = aiCaller(ctx)
  const r =
    isRollback && reason
      ? setColumnWithNote(
          cardId,
          column,
          { authorId: caller.id, authorName: caller.name, body: `**退回依据**：${reason}` },
          caller,
          claimOf(ctx)
        )
      : isForward
        ? /* #51 所有向前推进走唯一写入口 `advanceCard`（质量门全关时直接落盘；证据已在上方预检，
             服务层还会再强制一次）。 */
          advanceCard(cardId, column, caller, { reason, claimFrom: claimOf(ctx) })
        : setColumn(cardId, column, false, caller, claimOf(ctx))
  if (!r.ok) return boardFailure(r)

  const to = r.card.column
  const moved = !!from && from !== to
  /*
   * 方向要分开说：「推到」只用于往前走；往回是「退回」，同列是「保持」。
   * 一律说「推到」会让「方案确认 → 待澄清」读起来像一次推进，恰好反了。
   * 列序直接取协议常量 `BOARD_COLUMN_ORDER`（唯一的列序来源），不在这里另写一份数组。
   */
  const forward = moved && BOARD_COLUMN_ORDER.indexOf(to) > BOARD_COLUMN_ORDER.indexOf(from)
  const moveWord = !moved
    ? `保持不动（已在 ${COLUMN_LABEL[to]}）`
    : forward
      ? `推到 ${COLUMN_LABEL[to]}`
      : `退回 ${COLUMN_LABEL[to]}`
  /*
   * 回执里关于 `reason` 的说法必须与**实际发生了什么**一致：
   * 落盘了就说落盘了（并指出在哪能读到），没落盘就别提「已记」。
   * 早先这里写的是「本次回执，未落盘」——那种描述会让模型以为理由没进系统，
   * 于是下次又复述一遍。
   */
  const reasonNote = !reason
    ? ''
    : isRollback
      ? `\n\n退回依据已记在该卡的评论里（系统留痕），用户打开看板就能看到。`
      : `\n\n这条理由只作本次回执，没有落盘（只有「退回」才记依据）。`
  /*
   * 往前推进会在 `advanceCard` 里**自动回刷经过列的里程碑**（换列是事实，不需要判断）。回执必须
   * 点出这一条：不说，模型会再调一次 `board_milestone` 写重复条目；说成「已经够了」又会
   * 让它连该补的细节都不补。所以两头都说：事实有了，细节仍要它自己补。
   */
  const autoStages = forward
    ? BOARD_COLUMN_ORDER.slice(BOARD_COLUMN_ORDER.indexOf(from ?? to) + 1, BOARD_COLUMN_ORDER.indexOf(to) + 1)
        .map((col) => columnMilestoneStage(col))
        .filter((s): s is NonNullable<ReturnType<typeof columnMilestoneStage>> => !!s)
    : []
  const milestoneNote =
    autoStages.length === 1
      ? `\n\n已自动回刷一条 \`${autoStages[0]}\` 里程碑（「推进到『${COLUMN_LABEL[to]}』」，detail 用的是这次换列给的说明）。` +
        `**不要为了「记一条推进」再调 board_milestone**；但如果这次推进有值得回溯的细节（为什么推、卡在哪、验证了什么），仍然该调一次把它写进 detail。`
      : autoStages.length > 1
        ? `\n\n已逐列自动回刷 ${autoStages.length} 条里程碑（${autoStages.join(' / ')}，标题「推进到『…』」，detail 用的是这次换列给的说明）。` +
          `**不要为了「记一条推进」再调 board_milestone**；但如果这次推进有值得回溯的细节（为什么推、卡在哪、验证了什么），仍然该调一次把它写进 detail。`
        : ''
  /*
   * 走到这里说明**已经真的落盘换列**（质量门开启的推进已在上面提前 return，不会到这）。
   *  · 回退 → E 卡 `reqmove`，纯通知，不进边车；
   *  · 质量门**关着**的推进 → `classifyMove` 返回 null，不带任何卡（已按老行为落盘）。
   */
  return {
    content:
      `已把 #${r.card.seq} ${r.card.title} 从 ${COLUMN_LABEL[from ?? to]} ${moveWord}。` + reasonNote + milestoneNote + revisionHint(r.card),
    summary: !moved ? '列未变' : forward ? `已推到 ${COLUMN_LABEL[to]}` : `已退回 ${COLUMN_LABEL[to]}`,
    ...(proposal && proposal.kind === 'reqmove'
      ? {
          reqmoved: {
            cardId: r.card.id,
            seq: r.card.seq,
            title: r.card.title,
            // 走到这里 `from` 必有值（上面的 proposal 由 `from ? classifyMove(...)` 得来）。
            from: (from ?? to) as 'clarify' | 'clarified' | 'planned' | 'building',
            to: to as 'clarify' | 'clarified' | 'planned' | 'building'
          }
        }
      : {})
  }
}

async function runBoardProposeDecision(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g
  rememberTouchedCards(ctx, { id: cardId } as BoardCard)
  /* 结论 / 理由 / stage 提取一次，两处用（写决策 + 填种子）：两处各算一次会因取值规则改动而漂移。 */
  const conclusion = typeof a.conclusion === 'string' ? a.conclusion : ''
  const reason = typeof a.reason === 'string' ? a.reason : ''
  const stage = a.stage === 'semantic' || a.stage === 'scope' ? a.stage : 'detail'
  /* 要取代的旧决策 id：只记意图，落盘到 `replaces`（方向与 `supersedes` 相反，见协议注释）。 */
  const replacesDecisionId = typeof a.supersedesDecisionId === 'string' ? a.supersedesDecisionId.trim() : ''
  const r = addDecision(
    cardId,
    {
      conclusion,
      reason,
      scope: typeof a.scope === 'string' ? a.scope : '',
      ...(typeof a.rejected === 'string' && a.rejected.trim() ? { rejected: a.rejected } : {}),
      ...(replacesDecisionId ? { replaces: replacesDecisionId } : {}),
      stage,
      // **恒为 proposed**：写死在这里，不接受参数覆盖。人点确认才升 confirmed。
      status: 'proposed',
      decidedBy: aiCaller(ctx).id
    },
    aiCaller(ctx),
    claimOf(ctx)
  )
  if (!r.ok) return boardFailure(r)
  return {
    content:
      `已提一条决策候选到 #${r.card.seq} ${r.card.title}，状态「待确认」——要用户点了才生效。` +
      (replacesDecisionId
        ? `\n这条候选打算取代 \`${replacesDecisionId}\`：那条**现在还没失效**（标失效是人的动作），用户确认这条之后才会被标为已失效。`
        : '') +
      /* 刚补完决策，其余缺口在这里一并报出来（齐备时一个字不加）。 */
      revisionHint(r.card) +
      gapTail(r.card),
    summary: '已提决策候选',
    /*
     * D 卡（决策候选）的登记种子（M1）。`addDecision` 本身已经落盘（`status: 'proposed'`），
     * 这不算 M1 新增写入——它与 `board_create` 建草稿同属「工具既有行为」。这里只让用户在会话里看见这张卡。
     *
     * `conclusion` / `stage` 一并进种子（M2）：流式铸卡与重开重建共用这一份，见
     * `ReqProposalSeed` 的 `reqdecision` 分支说明。
     */
    ...(() => {
      /* 取刚追加的那条决策的 id：`addDecision` 追加在 `decisions` 末尾（`createdAt` 单调），
       * 供 D 卡确认 / 驳回按 id 精确定位，避免按结论文本匹配的歧义。 */
      const last = r.card.decisions?.[r.card.decisions.length - 1]
      const seed = seedForDecision(r.card.id, {
        conclusion,
        reason,
        stage,
        ...(last ? { decisionId: last.id } : {}),
        /* 取代意图一并进种子（快照在 `seedForDecision` 里按 id 从卡上取）。 */
        ...(replacesDecisionId ? { replacesDecisionId } : {})
      })
      return seed ? { reqproposal: seed } : {}
    })()
  }
}

/**
 * `board_create` 成功后要挂的 C 卡（草稿转正）提议种子（M1）。
 *
 * **只有真草稿时才出 C 卡**，不看层级（用户 2026-12-17 拍板「工作项恒草稿、人确认才成立」）：
 *  - 顶层卡恒草稿，出；
 *  - 子草稿也出——`confirmDraft` 已允许人确认工作项，且 AI 建完卡通常正在对话中，
 *    这张卡就是用户当下最方便的确认入口；
 *  - 正式卡（`draft !== true`）不出：「确认转正」点了会被后端判 stale。
 *
 * 会话标题给「关联到本会话」那一行用；取不到会话就传空串。
 * 返回 `{}`（不是 `{ reqproposal: undefined }`）：不出卡时事件里**不能留这个键**，
 * 渲染层按 `'reqproposal' in ev` 判断要不要铸卡（见 `toolResultEvent` 的注释）。
 */
function draftProposal(ctx: ToolContext, cardId: string): { reqproposal?: ReqProposalSeed } {
  if (!ctx.sessionId) return {}
  const card = getCard(cardId)
  if (!card || card.draft !== true) return {}
  const s = getSession(ctx.sessionId)
  const seed = seedForDraft(cardId, s ? sessionTitleOf(s) : '')
  return seed ? { reqproposal: seed } : {}
}

async function runBoardProposeCorrection(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const sourceCardId = typeof a.sourceCardId === 'string' ? a.sourceCardId.trim() : ''
  const targetCardId = typeof a.targetCardId === 'string' ? a.targetCardId.trim() : ''
  if (!sourceCardId || !targetCardId) {
    return { content: '请给 sourceCardId 与 targetCardId。', summary: '参数无效', isError: true }
  }
  const KINDS = ['comment', 'decision', 'verification', 'milestone', 'commit']
  const records: CorrectionRecordRef[] = []
  for (const raw of Array.isArray(a.records) ? a.records : []) {
    const o = raw as Record<string, unknown>
    const kind = typeof o?.kind === 'string' ? o.kind : ''
    const recordId = typeof o?.recordId === 'string' ? o.recordId.trim() : ''
    if (!KINDS.includes(kind) || !recordId) {
      return { content: `records 里有一项不合法：需要 { kind, recordId }，kind 只能是 ${KINDS.join(' / ')}。`, summary: '参数无效', isError: true }
    }
    records.push({ kind: kind as CorrectionRecordRef['kind'], recordId })
  }
  const snap = (v: unknown): BoardTargetSnapshot | undefined =>
    v && typeof v === 'object' ? (v as BoardTargetSnapshot) : undefined
  const r = createCorrectionProposal({
    sessionId: ctx.sessionId ?? '',
    sourceId: sourceCardId,
    targetId: targetCardId,
    source: snap(a.source),
    target: snap(a.target),
    records,
    reason: typeof a.reason === 'string' ? a.reason : undefined
  })
  if (!r.ok) return { content: `纠正提议未登记：${r.message}`, summary: '纠正被拒', isError: true }
  return {
    content:
      `已登记纠正提议（${r.proposal.proposalId}），**还没有动看板**。\n` +
      `待用户确认后，服务层会复核两张卡的 revision 再把记录从 #源卡 迁到 #目标卡，并追加审计评论。\n` +
      `要迁 ${records.length} 项：${records.map((x) => `${x.kind}:${x.recordId}`).join('、')}。\n` +
      `请把这条提议交给用户确认（界面上确认后即执行）。`,
    summary: '已提议纠正'
  }
}

async function runBoardCreate(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const title = typeof a.title === 'string' ? a.title.trim() : ''
  if (!title) return { content: '请给 title。', summary: '参数无效', isError: true }
  /*
   * **建工作项时不解析项目**：工作项继承归类的项目（协议 `parentId` 那条）。此时若还按
   * `project` / 挂载目录推导，会得到一个与归类无关的项目 id，然后被 `createCard` 忽略——
   * 但推导**失败**时它会先报错，于是「拆一张挂在 A 项目下的卡」会因为「当前目录对不上任何项目」
   * 而被拦下，报的还是个项目问题，与真实原因无关。所以工作项这条路整段跳过。
   */
  const parentId = typeof a.parentId === 'string' ? a.parentId.trim() : ''

  /*
   * **建卡必须落到一个具体项目**（`required: true`）。
   *
   * 为什么不跟 `board_list` 一样「推导不出就列全部」：写操作没有「全部项目」这个落点。
   * `board_list` 拿不到项目时列全部是合理出口（用户要的是总览），建卡拿不到项目时
   * 只剩两个选择——报错，或者**猜一个**。猜的后果是卡出现在用户没想到的地方，
   * 而且 AI 自己不会发现（`createCard` 返回 ok，界面在另一个项目下看不见它）。
   *
   * 这段以前**完全没接**：schema 里声明了 `project` 并承诺「推导不出会报错，
   * 不会静默落到默认项目」，而实现压根没读 `a.project`，`createCard` 收到
   * `projectId: undefined` → 服务层兜底 `'default'`。承诺与行为相反比没承诺更糟：
   * 模型会信描述、放心省略 project，于是卡全进 `default`。
   *
   * 报错信息里**必须带可选项目 id**：模型手里只有项目**名**（对话里提到的是名字），
   * 只有 `board_projects` 才能拿到 id。只说「必须指定 project」等于让它再猜一次。
   * `resolveProjectArg` 的 required 分支已经拼上了 `现有项目：<id>（<name>）…`。
   */
  let projectId: string | undefined
  if (!parentId) {
    const resolved = resolveProjectArg(a.project, ctx, { required: true })
    if ('error' in resolved) return resolved.error
    projectId = resolved.projectId
  }

  const caller = aiCaller(ctx)
  /*
   * **工作项（item）恒草稿**（用户 2026-12-17 拍板）：顶层或挂在已正式归类下的工作项都一样，
   * 要用户点确认才成真卡（五条黑名单之一）。理由写在 `createCard` 里：归类现在是**归类**，
   * 它的「正式」只表示容器存在，不构成对「这件事要做」的确认。
   *
   * 归类（category）仍按原规则：缺省草稿、可建正式（`createCard` 里判 `input.draft !== false`）。
   *
   * 这里**不是**「AI 只有这一个建卡入口」的意思：自 `board_propose_create` 起有两个——
   *   · `board_create`：要落卡 → 建草稿（本工具，走 C 卡确认）；
   *   · `board_propose_create`：只想提议、不想在板上留下任何东西 → **不写盘**，只登记提议（走 B 卡确认）。
   */
  /* #57：新建卡必须分清「归类容器」与「工作项」。工具 schema 把 cardType 列进 required；
     内部 / 旧脚本没传时按「工作项」兜底（不因此拒绝建卡）。工作项恒为工作项。 */
  const cardType: 'category' | 'item' = parentId ? 'item' : a.cardType === 'category' ? 'category' : 'item'
  const draft = true
  const r = createCard({
    title,
    kind: a.kind === 'bug' ? 'bug' : 'req',
    cardType,
    draft,
    creator: { id: caller.id, name: caller.name },
    ...(projectId ? { projectId } : {}),
    ...(parentId ? { parentId } : {}),
    ...(typeof a.description === 'string' ? { description: a.description } : {}),
    ...(a.priority === 'P0' || a.priority === 'P1' || a.priority === 'P2' ? { priority: a.priority } : {}),
    ...(Array.isArray(a.tags) ? { tags: a.tags.filter((t): t is string => typeof t === 'string') } : {}),
    /*
     * 来源会话：**优先用当前上下文**，其次才是模型给的值。
     *
     * 为什么反过来：`sessionId` 的语义是「这张卡是从哪个对话提出来的」，而当前对话本来就是知道的
     * （`ctx.sessionId`，`claimOf` 用的同一个来源）。schema 里它是**可选**，模型十次有九次不传，
     * 结果草稿卡没有 `sessionId`，而「草稿卡确认」弹窗的判定正是 `card.sessionId === 本会话`
     * （见 `renderer/.../DraftConfirmDialog.tsx`）—— 卡就永远点不到确认。
     * 模型传时仍以它的值为准（模型可能在建「别的对话里聊出来的卡」）。
     */
    ...(typeof a.sessionId === 'string' && a.sessionId
      ? { sessionId: a.sessionId }
      : ctx.sessionId
        ? { sessionId: ctx.sessionId }
        : {}),
    ...(typeof a.sessionTitle === 'string' && a.sessionTitle ? { sessionTitle: a.sessionTitle } : {})
  })
  if (!r.ok) return boardFailure(r)
  /*
   * 返回里**带上项目名**：模型此刻最需要确认的就是「卡落到哪个项目了」。
   * 不带的话它只能从 `#1` 反推，而 `#1` 在每个项目里都存在——正是这次缺陷的形态。
   */
  const pname = listProjects(true).find((p) => p.id === r.card.projectId)?.name ?? r.card.projectId
  /*
   * #106「需求入口」：新建需求 / 新建 Bug 后，回执里只加**一句提示**，**不自动触发** `knowledge_brief`。
   * 为什么不自动调：`tool_result` 按调用顺序回灌，在回执里再调确认卡会让提问排在建卡结果前面，
   * 并行建多张卡还会同时挂多张确认卡（note §6.3）。由模型下一轮自己调。
   */
  const briefHint =
    cardType === 'item'
      ? `\n提示：可调用 \`knowledge_brief\` 出这张卡的上下文简报（本地检索 + 存量知识；档 2 会先出联网确认卡，不自动触发）。`
      : ''
  if (parentId) {
    /*
     * 工作项的回执要给出三件它自己看不到的事：**归类是谁**（它只认 parentId）、
     * **排在第几**（`childOrder` 决定展开列表里的位置）、**初始状态是什么**（后面推进要基于它）。
     */
    return {
      content:
        `已建工作项 #${r.card.seq} ${r.card.title}（id \`${r.card.id}\`），挂在归类 \`${parentId}\` 下第 ${r.card.childOrder} 位，` +
        `初始状态 pending。项目与列继承自归类（「${pname}」/ ${r.card.column}）。` +
        `**它是草稿**：归类是容器、它的「正式」不等于这件事要做，要用户确认才成立（界面上点它的「确认成立」，` +
        `或在会话里点「草稿转正」卡；确认父归类时也会一并转正）。` +
        `推进进度用 board_child_state。${revisionHint(r.card)}${briefHint}`,
      summary: '已建工作项',
      /*
       * 子草稿**也出** C 卡：确认工作项已放开（`confirmDraft` 允许），而 AI 建完卡通常正在对话中，
       * 这张卡就是用户当下最方便的确认入口。出不出只看「是不是真草稿」，不看层级——
       * 让「出不出 C 卡」只有这一处判断。
       */
      ...draftProposal(ctx, r.card.id)
    }
  }
  return {
    content:
      `已建草稿卡 #${r.card.seq} ${r.card.title}（id \`${r.card.id}\`，项目「${pname}」\`${r.card.projectId}\`）。` +
      `它是草稿：界面上半透明，等用户点确认才成真卡。${revisionHint(r.card)}${briefHint}`,
    summary: '已建草稿卡',
    /* C 卡（草稿转正）的提议种子（M1）：草稿是工具本身建的，这里只额外挂一条「等用户转正」。 */
    ...draftProposal(ctx, r.card.id)
  }
}

/**
 * `board_propose_create`：**只在板上提议**建一张新卡，不写盘（M2，方案 §7-N8 的 (a)）。
 *
 * ## 为什么需要一个新工具，而不是给 `board_create` 加参数
 *
 * 方案 §7-N8 对比过三个做法，否掉了「加 `proposeOnly: true`」与「解析 AI 的自然语言」：
 *
 *  - 同一个工具两种截然不同的副作用（一个建卡、一个不建卡），收据总结与错误提示都要分叉，
 *    而且「不建卡」的调用却叫 `create`，语义拧着，模型极易误用；
 *  - 解析自然语言不可靠，且仓库明令不在循环里做这类启发式特判。
 *
 * 采用「一个工具一种副作用」：判别依据是**工具调用事实**，主进程不需要读懂 AI 说了什么。
 *
 * ## 它真的不写盘
 *
 * 全程只调两个**只读**函数：`resolveProjectArg`（解析项目 id）与 `findDuplicateCard`
 * （判重）。返回的 `reqproposal` 由 agent-loop 记进会话边车（`reqproposals`），
 * 那是 `chat.json` 不是 `board.json`。所以「板上零变化」是结构性成立的，不是靠约定。
 *
 * ## 判重（N3：只做精确判重）
 *
 * 命中时**仍然返回 ok**（让 AI 知道提议已登记、用户看到了），但回执里明确说「已有 #N」，
 * 并把命中项写进种子（`seed.dup`）——卡上也显示同一句。**不因为命中就拒绝登记**：
 * 用户可能就是要「合并到那张」，而拒绝会让 AI 反复换措辞重试同一个提议。
 */
async function runBoardProposeCreate(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const title = typeof a.title === 'string' ? a.title.trim() : ''
  if (!title) return { content: '请给 title。', summary: '参数无效', isError: true }

  /*
   * 项目：与 `board_create` **同口径**（`required: true`）。
   *
   * 必须在这里解析成 id 并**定格进种子**——用户确认时挂载目录可能已经变了，那时再解析一次
   * 就会落到另一个项目，于是「用户看到的卡」与「落下的卡」不是同一件事。
   */
  const resolved = resolveProjectArg(a.project, ctx, { required: true })
  if ('error' in resolved) return resolved.error
  const projectId = resolved.projectId
  const kind = a.kind === 'bug' ? 'bug' : 'req'

  const dup = findDuplicateCard({ title, kind, projectId })
  const pname = listProjects(true).find((p) => p.id === projectId)?.name ?? projectId
  const only = ctx.sessionId ? getSession(ctx.sessionId) : undefined
  const sessionTitle = only ? sessionTitleOf(only) : ''

  const seed = seedForCreate({
    projectId,
    sessionTitle,
    ...(typeof a.description === 'string' ? { description: a.description } : {}),
    ...(dup ? { dup: { seq: dup.seq, title: dup.title, draft: dup.draft, closed: dup.closed } } : {})
  })

  const dupNote = dup
    ? `\n\n⚠️ 板上已有 #${dup.seq}「${dup.title}」看起来是同一件事（同项目、同类型、标题规范化后一致）` +
      `${dup.closed ? '，而且那张已结项' : dup.draft ? '，是草稿' : ''}。` +
      `**不要再调 board_create 建第二张**：用户看到的那张卡上就有这句提示，让他决定合并还是新建。`
    : ''

  return {
    content:
      `已在会话里提议建卡「${title}」（项目「${pname}」\`${projectId}\`，${kindLabel(kind)}）。` +
      `**板上没有任何变化**：你只提了议，用户点「创建并认领」才会真的建一张正式卡，点「不建」就什么都不留。` +
      dupNote,
    summary: dup ? '已提议（撞上同主题）' : '已提议建卡',
    reqproposal: seed
  }
}

/**
 * `board_propose_confirm_draft`（#239）：对**已存在**的草稿卡发起「只转正」提议（C 卡，`claim=false`）。
 *
 * 不写盘：只 `getCard` + 项目校验 + 返回 `seedForDraft(..., claim=false)`，由 `agent-loop` 记进会话边车。
 * 用户点「转正」才由 `chat:resolve-req` 走 plain `confirmDraft`（不认领）。
 *
 * 只认真草稿：非草稿 / 不存在 / 已结项 / 在回收站 → 拒绝并说明原因（与 `board_create` 只出草稿 C 卡同口径）。
 * 会话标题给「关联到本会话」那一行用；取不到会话就传空串。
 *
 * ## 项目校验（F2）：必须落在草稿自己那个项目下
 *
 * 与 `board_create` / `board_propose_create` 同口径用 `resolveProjectArg(project, ctx, { required: true })`
 * 定位项目：显式 `project` 优先，否则按当前挂载目录推导。**推导不出就明确拒绝**——绝不回落成「全项目里随便找」，
 * 那会让 AI 在别的项目里把这张卡转正（用户看到的项目与真正落下的项目不是一回事）。定位到项目后，
 * 还要这张草稿**确实属于它**（`effectiveProjectId(c) === projectId`，缺省 projectId 的卡按 `DEFAULT_PROJECT_ID`），
 * 否则跨项目转正同样拒绝。规则只此一处，不另造一套解析。
 */
async function runBoardProposeConfirmDraft(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  if (!cardId) return { content: '请给 cardId。', summary: '参数无效', isError: true }

  /* 项目先定位：无法确定就拒绝，不进入后续（避免「挂载推导不出 → 拿全项目兜底」）。 */
  const resolved = resolveProjectArg(a.project, ctx, { required: true })
  if ('error' in resolved) return resolved.error
  const projectId = resolved.projectId

  const c = getCard(cardId)
  if (!c) return { content: noCardContent(cardId), summary: '未找到卡', isError: true }
  if (isClosed(c)) return { content: `#${c.seq}「${c.title}」已经结项过了，不能再转正。`, summary: '已结项', isError: true }
  if (isDiscarded(c)) return { content: `#${c.seq}「${c.title}」在回收站里，不能转正。`, summary: '已丢弃', isError: true }
  if (c.draft !== true) {
    return {
      content: `#${c.seq}「${c.title}」已经是正式卡了，不用再转正。只有草稿卡才能用这个工具。`,
      summary: '不是草稿',
      isError: true
    }
  }
  const cardPid = effectiveProjectId(c)
  if (cardPid !== projectId) {
    const pname = listProjects(true).find((p) => p.id === projectId)?.name ?? projectId
    return {
      content:
        `草稿卡 #${c.seq}「${c.title}」属于项目 \`${cardPid}\`，不属于本次指定的项目「${pname}」\`${projectId}\`，` +
        `不能在这个项目下转正。要转正别的项目的草稿，请显式传它所属的 project。`,
      summary: '项目不符',
      isError: true
    }
  }

  const s = ctx.sessionId ? getSession(ctx.sessionId) : undefined
  const seed = seedForDraft(c.id, s ? sessionTitleOf(s) : '', false)
  if (!seed) return { content: noCardContent(cardId), summary: '未找到卡', isError: true }
  return {
    content:
      `已在会话里提议把草稿卡 #${c.seq}「${c.title}」转正（**只转正、不认领给本会话**）。` +
      `**板上没有任何变化**：用户点「转正」才会把这张草稿变成正式卡，点「取消」就什么都不留。转正后卡停在原列、不换列。`,
    summary: '已提议转正草稿',
    reqproposal: seed
  }
}

/**
 * `board_propose_closeout`：**只在会话里提议结项**，不写盘（G 卡）。用户点「确认入库」才由
 * `chat:resolve-req` 调 `closeoutCard` 落盘。
 *
 * ## 不写盘是结构性的
 *
 * 全程只调只读函数：`getCard`（取卡）+ `isClosed` / `isDiscarded`（能不能结的判据）。返回的
 * `reqproposal` 由 agent-loop 记进会话边车（`reqproposals`，属 `chat.json`），**不碰 `board.json`**。
 * 真正的写盘在 `req-resolve.ts` 的确认分支——只有人点了才发生。
 *
 * ## 校验与 `closeoutCard` 同口径，但**只做前置判断**
 *
 * 结项只允许在「实现中」（`building`），**归类卡例外**（#51：归类卡不占列，结项不依赖
 * `building`，只要工作项全部结算即可）。这里提前判一次，好让 AI 立刻得到「这卡现在不能结」的回执，
 * 而不是等用户点了确认才在 `closeoutCard` 里报 `invalid`。真正的把关仍在 `closeoutCard`（那里必须自己守）。
 */
async function runBoardProposeCloseout(a: Record<string, unknown>): Promise<ToolResult> {
  const cardId = typeof a.cardId === 'string' ? a.cardId.trim() : ''
  if (!cardId) return { content: '请给 cardId。', summary: '参数无效', isError: true }
  const c = getCard(cardId)
  if (!c) return { content: noCardContent(cardId), summary: '未找到卡', isError: true }
  if (isClosed(c)) return { content: `#${c.seq} 已经结项过了，不覆盖原结论。`, summary: '已结项', isError: true }
  if (isDiscarded(c)) return { content: `#${c.seq} 在回收站里，不能结项。`, summary: '已丢弃', isError: true }
  const cards = [...cache.values()]
  const isCategory =
    effectiveCardType(c, cards.some((x) => x.parentId === c.id)) === 'category'
  if (!isCategory && c.column !== 'building')
    return {
      content: `只能在「实现中」结项，#${c.seq}「${c.title}」当前不在实现中。`,
      summary: '不在实现中',
      isError: true
    }

  /*
   * **结项准入**：与 `board-card.ts` 的 `closeoutCard` 共用 `closeoutGate`（工作项结算完 + #51 结项条件：
   * 决策 / 验收 / 提交、pass 验收、build / cr / verify 阶段里程碑）。#58 起还多一道测试门：
   * 卡上配了测试命令时，这里**先自动跑一次**（未过期的通过结果复用），再交给 `closeoutGate` 复判。
   *
   * 测试可能跑很久（默认超时 120 秒），跑完后卡可能已被别人结项 / 回收 / 换列，所以 `await` 之后
   * 重读卡并重新做前置检查，不能拿 await 之前的快照往下写。
   *
   * 两条路必须都查：这里拦的是「AI 提议一张别结的卡」（用户点了确认才在 `closeoutCard` 撞同一个墙，
   * 那时他已经点了按钮，体验更差）；`closeoutCard` 拦的是「人 / 脚本直接拖过去」。
   */
  await ensureTestCheck(cardId)
  const fresh = getCard(cardId)
  if (!fresh) return { content: noCardContent(cardId), summary: '未找到卡', isError: true }
  if (isClosed(fresh)) return { content: `#${fresh.seq} 已经结项过了，不覆盖原结论。`, summary: '已结项', isError: true }
  if (isDiscarded(fresh)) return { content: `#${fresh.seq} 在回收站里，不能结项。`, summary: '已丢弃', isError: true }
  const cardsNow = [...cache.values()]
  const freshIsCategory =
    effectiveCardType(fresh, cardsNow.some((x) => x.parentId === fresh.id)) === 'category'
  if (!freshIsCategory && fresh.column !== 'building')
    return {
      content: `只能在「实现中」结项，#${fresh.seq}「${fresh.title}」当前不在实现中。`,
      summary: '不在实现中',
      isError: true
    }
  const gate = closeoutGate(fresh, cardsNow, closeoutTestGap, { ...gateOpts(), digest: cardDigestForGate(fresh) })
  if (!gate.ok) return { content: gate.message, summary: '结项条件不满足', isError: true }

  /* 四组：字符串数组 → 去空白、丢空条、每组截 5（与结项屏 §3.3.2 的每组 1–5 同口径）。 */
  const norm = (v: unknown): string[] =>
    Array.isArray(v)
      ? v.filter((x): x is string => typeof x === 'string').map((s) => s.trim()).filter(Boolean).slice(0, 5)
      : []
  const raw = (a.groups ?? {}) as Record<string, unknown>
  const groups = {
    stable1: norm(raw.stable1),
    stable2: norm(raw.stable2),
    improve1: norm(raw.improve1),
    improve2: norm(raw.improve2)
  }
  if (groups.stable1.length + groups.stable2.length + groups.improve1.length + groups.improve2.length === 0)
    return { content: '四组都空，结项至少要有一条内容。请先 board_get 读全卡再拟。', summary: '四组为空', isError: true }

  const seed = seedForCloseout(cardId, groups)
  if (!seed) return { content: noCardContent(cardId), summary: '未找到卡', isError: true }
  return {
    content:
      `已在会话里提议结项 #${fresh.seq}「${fresh.title}」（四组共 ` +
      `${groups.stable1.length + groups.stable2.length + groups.improve1.length + groups.improve2.length} 条）。` +
      `**板上没有任何变化**：用户点「确认入库」才会真的结项，点「取消」就什么都不留。` +
      `**不要重复调用**，用户能看到这张结项卡。`,
    summary: '已提议结项',
    reqproposal: seed
  }
}

/**
 * `board_verify`：记一次验收运行。
 *
 * 参数校验的**唯一来源是服务层的 `runVerification`**（`title` / `category` / `result`
 * 的枚举与空值判断都在那里）。工具层只做两件它做不了的事：
 *  ① 把 `category` / `result` 的**类型收窄**（服务层接的是字面量联合类型）；
 *  ② 把拒绝原因转成人能执行的下一步（模型看到「被拒」才知道该改什么）。
 *
 * 为什么不在工具层再判一遍枚举：两份规则迟早有一份先改，改漏的那份就是漏洞。
 */
const VERIFY_PARAMS = ['cardId', 'title', 'category', 'result', 'command', 'evidence', 'criterionId', 'target', 'items'] as const

/** `board_verify` 的 `items` 数组里一项（字段同单条：title / category / result / command? / evidence? / criterionId?）。 */
type VerifyItem = Record<string, unknown>

/**
 * 把一条 `board_verify` 入参收窄成服务层要的枚举联合类型。**枚举的选项只写在这两处**：
 * 工具层收窄（它必须给模型一句带选项的话），服务层 `runVerification` 自己再守一遍。
 */
function narrowVerifyItem(
  raw: VerifyItem,
  where: string,
  extraNote: string
): { item: BoardVerificationInput; fail?: undefined } | { fail: ToolResult; item?: undefined } {
  const category = raw.category
  if (category !== 'positive' && category !== 'negative' && category !== 'regression') {
    return {
      fail: {
        content: `${where}category 只能是 positive / negative / regression 之一，收到：${String(category)}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
  }
  const result = raw.result
  if (result !== 'pass' && result !== 'fail' && result !== 'pending') {
    return {
      fail: {
        content: `${where}result 只能是 pass / fail / pending 之一，收到：${String(result)}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
  }
  return {
    item: {
      title: typeof raw.title === 'string' ? raw.title : '',
      category,
      result,
      ...(typeof raw.command === 'string' ? { command: raw.command } : {}),
      ...(typeof raw.evidence === 'string' ? { evidence: raw.evidence } : {}),
      /* #235：证据挂到验收项编号上（可选，校验在服务层）。源码指纹由服务端算，不收调用方传的。 */
      ...(typeof raw.criterionId === 'string' ? { criterionId: raw.criterionId } : {})
    }
  }
}

async function runBoardVerify(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, VERIFY_PARAMS)

  /* ── `items` 数组：一次写多条（#119） ───────────────────────────────────── */
  if (Array.isArray(a.items)) {
    const raw = a.items
    if (raw.length === 0) {
      /* 空数组：不写盘、不广播，如实回一句「什么都没写」。 */
      return {
        content: `items 是空数组，没有可写入的验收条目；未改板。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    const items: BoardVerificationInput[] = []
    for (let i = 0; i < raw.length; i++) {
      const n = i + 1
      const it = raw[i]
      if (!it || typeof it !== 'object') {
        return {
          content: `第 ${n} 条：必须是对象（字段同单条：title / category / result / command? / evidence? / criterionId?）。${extraNote}`,
          summary: '参数无效',
          isError: true
        }
      }
      const narrowed = narrowVerifyItem(it as VerifyItem, `第 ${n} 条：`, extraNote)
      if (narrowed.fail) return narrowed.fail
      items.push(narrowed.item)
    }
    const r = runVerifications(cardId, items, claimOf(ctx))
    if (!r.ok) return boardFailure(r)
    const all = r.card.verifications ?? []
    const lines = r.written.map(
      (w, i) => `${i + 1}. 「${w.title}」（${w.result}）${w.runs > 1 ? `第 ${w.runs} 次运行（上一次的结论已移入历史）` : '新用例'}`
    )
    return {
      content:
        `已记 ${lines.length} 条验收到 #${r.card.seq}（整批一次落盘，这张卡现在共 ${all.length} 条用例）：\n` +
        lines.join('\n') +
        `\n。${revisionHint(r.card)}${extraNote}`,
      summary: `已记 ${lines.length} 条验收`
    }
  }

  /*
   * 枚举值传错时**在工具层先给一句带选项的话**：服务层也会拒（它必须自己守，不能依赖调用方），
   * 但它的报错是「收到 xxx」这种开发者口吻，模型据此改名重试时容易再猜错一次。
   */
  if (a.items !== undefined && !Array.isArray(a.items)) {
    return {
      content: `items 必须是数组（每个元素是一条验收，字段同单条：title / category / result，可选 command / evidence / criterionId）。未改板。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }
  if (!Array.isArray(a.items) && (a.title === undefined || a.category === undefined || a.result === undefined)) {
    return {
      content:
        '单条写法要给 `title` / `category` / `result`（或改用 `items` 数组一次写多条，条目字段相同）。' +
        `未改板。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }
  const narrowed = narrowVerifyItem(a, '', extraNote)
  if (narrowed.fail) return narrowed.fail
  const result = narrowed.item.result
  const category = narrowed.item.category

  const r = runVerification(cardId, narrowed.item, claimOf(ctx))
  if (!r.ok) return boardFailure(r)

  /*
   * 回执要说清「这是新用例还是重跑」：两者的后果不同（重跑会动 `history` 与顶部汇总），
   * 模型若没意识到自己覆盖了上一轮结论，会以为「又多记了一条」。
   */
  const all = r.card.verifications ?? []
  const mine = matchVerification(all, narrowed.item)
  const runs = mine ? (mine.history?.length ?? 0) + 1 : 1
  const cid = narrowed.item.criterionId ? narrowed.item.criterionId.trim() : ''
  const cidNote = cid ? `（挂在验收项 ${cid} 上）` : ''
  return {
    content:
      `已记验收「${typeof a.title === 'string' ? a.title.trim() : ''}」${cidNote}（${result}，${category}）到 #${r.card.seq}。` +
      `这张卡现在共 ${all.length} 条用例；这一条是第 ${runs} 次运行` +
      `${runs > 1 ? '（上一次的结论已移入历史，界面默认折叠）' : ''}。${revisionHint(r.card)}${extraNote}`,
    summary: '已记验收'
  }
}

/**
 * `board_child_state`：改工作项状态 / 搁置。
 *
 * `state` 与 `shelved` **同时给 → 拒绝**，不猜优先级：两个字段表达的是两件事
 * （一个是「做到哪」，一个是「先不做」），同时给意味着模型没想清要哪个。
 * 静默挑一个更危险——它会让模型以为两个都改了。
 */
const CHILD_PARAMS = ['cardId', 'state', 'shelved', 'target'] as const

async function runBoardChildState(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, CHILD_PARAMS)

  const hasState = a.state !== undefined
  const hasShelved = a.shelved !== undefined
  if (!hasState && !hasShelved) {
    return {
      content: `要给 state（pending / doing / done / dropped）或 shelved（true / false）之一。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }
  if (hasState && hasShelved) {
    return {
      content:
        'state 与 shelved 只能给一个：state 是「做到哪」（做完了 / 不做了），shelved 是「先不做」。' +
        `两者是不同的判断，请分开调。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }

  if (hasShelved) {
    if (typeof a.shelved !== 'boolean') {
      return { content: `shelved 必须是 true 或 false，收到：${String(a.shelved)}。${extraNote}`, summary: '参数无效', isError: true }
    }
    const r = setChildShelved(cardId, a.shelved, claimOf(ctx))
    if (!r.ok) return boardFailure(r)
    return {
      content:
        `工作项 #${r.card.seq} 已${a.shelved ? '搁置' : '解冻'}` +
        `${a.shelved ? '（状态保持不变，解冻后回到原状态）' : ''}。${revisionHint(r.card)}${extraNote}`,
      summary: a.shelved ? '已搁置工作项' : '已解冻工作项'
    }
  }

  const state = a.state
  if (state !== 'pending' && state !== 'doing' && state !== 'done' && state !== 'dropped') {
    return {
      content: `state 只能是 pending / doing / done / dropped 之一，收到：${String(state)}。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }
  const r = setChildState(cardId, state, claimOf(ctx))
  if (!r.ok) {
    if (r.reason === 'invalid') {
      return {
        content:
          `${r.message ?? ''}\n\n如果这张工作项是「先不做」，用 shelved: true；` +
          `要改状态得先 shelved: false 解冻。${extraNote}`,
        summary: '不能改这张工作项的状态',
        isError: true
      }
    }
    return boardFailure(r)
  }
  /*
   * 归类跟上（决策 A/C）：**工作项状态是唯一写入口**，进度变化必然发生在某一轮 AI 回合里，
   * 所以在这里当场判归类该不该推进 / 结项，把种子塞进本次工具回执——复用既有会话内提议卡
   * 与会话边车（`agent-loop` 的 `registerReqProposal`），零新通道。
   *
   * 放在 `setChildState` **成功之后**：改状态失败时归类没理由动，也不该弹卡。
   */
  const note = parentFollowUp(r.card)
  return {
    content: `工作项 #${r.card.seq} 的状态已改为 ${state}。${revisionHint(r.card)}${note.content}${extraNote}`,
    summary: note.summary,
    ...(note.reqproposal ? { reqproposal: note.reqproposal } : {})
  }
}

/** `board_child_state` 的收尾回执：归类要不要跟上（不跟就是空回执）。 */
interface ParentFollowUp {
  content: string
  summary: string
  reqproposal?: ReqProposalSeed
}

/**
 * 工作项状态变了之后，归类该不该跟上（决策 A / C / B / D）。
 *
 * ## 为什么在工具回执里出种子，而不是起个事件 / 新 IPC
 *
 * 会话内提议卡要绑一个 `tool_use` 才显示得出来（`chat-display.ts` 遍历 `tool_use` + 边车
 * `reqproposals` 重建）。工作项状态变化必然发生在本轮某个 `tool_use` 里，所以「当场弹卡」最省的做法
 * 就是让这个工具**自己**返回 `reqproposal` 种子——卡型 / 渲染 / 写入全复用，零新机制。
 *
 * ## 三种出口
 *
 * | 聚合结果 | 出口 |
 * | --- | --- |
 * | 推进（`clarify` → `building`） | F 卡种子（一次跳档，决策 B） |
 * | 结项 | **不造种子**，回执让 AI 调 `board_propose_closeout`（决策 D：四组候选只能由 AI 拟） |
 * | 无需动作 / 已提示过 | 空回执 |
 *
 * 质量门「实现中」关着时不出卡（`classifyMove` 返回 null，与 `board_move` 同口径），
 * 也不在这里替用户写盘——回执让它直接用 `board_move` 推（逐门证据由服务层强制）。
 */
function parentFollowUp(child: BoardCard): ParentFollowUp {
  const none: ParentFollowUp = { content: '', summary: '已改工作项状态' }
  if (!child.parentId) return none
  const parent = getCard(child.parentId)
  if (!parent) return none
  const cards = listCards()
  const action = aggregateParentAction(parent, cards)
  if (!action) return none
  /* 去重（决策 C）：「同目标档只弹一次；用户点『先不动』后不再自动弹，除非工作项状态再变」——
     指纹由工作项状态算，用户真推了工作项就变，所以不必去读会话边的 `held`。 */
  if (!shouldPromptParent(parent.id, action.kind, childrenSignature(parent.id, cards))) return none

  if (action.kind === 'closeout') {
    return {
      content:
        `\n\n归类 #${parent.seq}「${parent.title}」的工作项已经全部结算。` +
        `**现在请调 board_propose_closeout**（cardId \`${parent.id}\`，四组候选）提议结项：` +
        `结项卡上的内容要你自己拟，不调就没有卡，用户也不会凭空看到一个结项按钮。`,
      summary: '工作项全部完成，请提议结项'
    }
  }

  const gates = readBoardSettings().qualityGates
  const seed = classifyMove(parent.column, 'building', action.basis, gates)
  if (!seed || seed.kind !== 'reqadvance') {
    return {
      content:
        `\n\n归类 #${parent.seq}「${parent.title}」可以推进到「实现中」（${action.basis}）。` +
        `质量门「实现中」是关的，不会弹确认卡；直接 board_move 归类到 building 即可（逐门证据服务层会校验）。`,
      summary: '归类可推进'
    }
  }
  return {
    content:
      `\n\n归类 #${parent.seq}「${parent.title}」也跟着往前走了一步（${action.basis}）：` +
      `会话里已为它弹出一张「确认推进」卡（${parent.column} → building）。` +
      `**不要再去 board_move 推归类**——用户点「确认推进」就到位，点「先不动」就是现在不推。`,
    summary: '已提请推进归类',
    reqproposal: fillAdvanceSeed(seed, parent.id)
  }
}

/**
 * `board_milestone`：回刷一条进展事件。
 *
 * 服务层 `addMilestone` 负责全部枚举与空值校验；工具层只做三件它做不了的事：
 *  ① 类型收窄（`stage` / `link.kind` 的字面量联合）；
 *  ② 把 `link` 的形状说清怎么改（不静默丢掉）；
 *  ③ 把「同 stage 刚写过」「link 里的提交还没挂到卡上」这两条提醒拼进回执。
 */
const MILESTONE_PARAMS = ['cardId', 'stage', 'title', 'detail', 'link', 'target'] as const

const MILESTONE_STAGES = ['clarify', 'plan', 'build', 'cr', 'verify', 'close'] as const

async function runBoardMilestone(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, MILESTONE_PARAMS)

  const stage = a.stage
  if (!MILESTONE_STAGES.includes(stage as (typeof MILESTONE_STAGES)[number])) {
    return {
      content: `stage 只能是 ${MILESTONE_STAGES.join(' / ')} 之一，收到：${String(stage)}。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }

  /* `link` 的三态：没传 / 传了但形状不对 / 传对了。形状不对要说清怎么改，不静默丢掉。 */
  const rawLink = a.link
  let link: { kind: 'commit' | 'cr'; ref: string } | undefined
  if (rawLink !== undefined && rawLink !== null && rawLink !== '') {
    if (typeof rawLink !== 'object' || Array.isArray(rawLink)) {
      return {
        content: `link 必须是对象 { kind: 'commit', ref: '<sha>' } 或 { kind: 'cr', ref: '<编号或链接>' }，收到：${JSON.stringify(rawLink)}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    const l = rawLink as Record<string, unknown>
    const kind = l.kind
    if (kind !== 'commit' && kind !== 'cr') {
      return {
        content: `link.kind 只能是 commit 或 cr，收到：${String(kind)}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    // 先判类型：非字符串（如 ref: 123）是类型错误，不能兜成空串说成「不能为空」（#217）。
    const rawRef: unknown = l.ref
    if (rawRef !== undefined && typeof rawRef !== 'string') {
      return {
        content: `link.ref 必须是字符串，收到：${typeof rawRef}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    const ref = typeof rawRef === 'string' ? rawRef.trim() : ''
    if (!ref) {
      return {
        content: `link.ref（${kind === 'cr' ? 'CR 编号 / 链接 / 标识' : '提交 sha'}）不能为空。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    link = { kind, ref }
  }

  const r = addMilestone(
    cardId,
    {
      stage: stage as (typeof MILESTONE_STAGES)[number],
      title: typeof a.title === 'string' ? a.title : '',
      ...(typeof a.detail === 'string' ? { detail: a.detail } : {}),
      ...(link ? { link } : {})
    },
    claimOf(ctx)
  )
  if (!r.ok) return boardFailure(r)

  /*
   * 提交 link 的**软校验**：能认出就说「已校验」，认不出就说「未校验」，两者都**不拒绝**
   * ——提交可能刚提交还没被 `board_link_commit` 挂上，甚至在另一个仓库里。
   * 关键是不假装校验过（同 `board_link_commit` 的 `no-workspace` 分支）。
   * **只对 `kind === 'commit'` 做**：`canResolveCommit` 认的是 sha 形状（`/^[0-9a-f]{4,40}$/i`），
   * CR 的 `#123` / 链接一律认不出，对 cr 调它只会得到一句「未能在当前工作区里解析到」的假话。
   */
  let verifyNote = ''
  if (link && link.kind === 'commit') {
    const ok = await canResolveCommit(link.ref)
    verifyNote = ok ? '' : `（提交 \`${link.ref}\` 未能在当前工作区里解析到，链接照存，但点开可能是空的。）`
  }

  /* `linkRef` 同样只传 commit：`milestoneReminders` 拿它比卡的 `commits[].sha`，cr 的 ref 永远比不上。 */
  const reminders = milestoneReminders(r.card, stage as (typeof MILESTONE_STAGES)[number], link?.kind === 'commit' ? link.ref : undefined)
  const count = (r.card.milestones ?? []).length
  return {
    content:
      `已把「${typeof a.title === 'string' ? a.title.trim() : ''}」（${stage}）回刷到 #${r.card.seq} 的时间线，` +
      `这张卡现在共 ${count} 条里程碑。${revisionHint(r.card)}${verifyNote}` +
      (reminders.length ? `\n\n${reminders.join('\n')}` : '') +
      extraNote,
    summary: '已回刷里程碑'
  }
}

/**
 * `board_update`：改一张卡的描述正文（可选标题）。
 *
 * 复用服务层 `updateCard`（`board-card.ts`）：它已做了 `writableCard` 守卫（结项 / 回收站 →
 * `invalid`）、`persist()` 落盘与广播、「只改传了的字段」。工具层只补三件它不做的：
 *  ① 参数收窄——只放 `cardId` / `description` / `title`，不让模型借这个口子改列 / 优先级 / draft；
 *  ② 「至少给一个可改字段」校验，否则就是一次空调用；
 *  ③ 拒绝空标题——`updateCard` 会把空串回落成「（未命名）」，那等于让模型把标题改没了。
 */
const UPDATE_PARAMS = ['cardId', 'description', 'title', 'target', 'acceptance'] as const

async function runBoardUpdate(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, UPDATE_PARAMS)

  const hasDesc = typeof a.description === 'string'
  const hasTitle = a.title !== undefined
  const hasAcc = a.acceptance !== undefined
  if (!hasDesc && !hasTitle && !hasAcc) {
    return {
      content: `要给 description / title / acceptance 之一（只改你传的字段）。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }
  if (hasTitle) {
    if (typeof a.title !== 'string') {
      return { content: `title 必须是字符串，收到：${String(a.title)}。${extraNote}`, summary: '参数无效', isError: true }
    }
    if (!a.title.trim()) {
      return { content: `title 不能为空（不能把标题改没）。${extraNote}`, summary: '参数无效', isError: true }
    }
  }
  if (hasAcc && a.acceptance !== null) {
    if (!Array.isArray(a.acceptance)) {
      return {
        content: `acceptance 必须是数组（验收项对象 { id?, text, verify?, reviewed?, retired? } 的数组，或老写法的字符串数组；null 清空），收到：${String(a.acceptance)}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    const badIdx = a.acceptance.findIndex((x) => typeof x !== 'string' && (!x || typeof x !== 'object' || Array.isArray(x)))
    if (badIdx >= 0) {
      return {
        content: `acceptance 第 ${badIdx + 1} 条必须是验收项对象或字符串，收到：${String(a.acceptance[badIdx])}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
  }

  const patch: { id: string; description?: string; title?: string; acceptance?: BoardAcceptanceInput[] | null } = {
    id: cardId
  }
  if (hasDesc) patch.description = a.description as string
  if (hasTitle) patch.title = (a.title as string).trim()
  if (hasAcc) patch.acceptance = a.acceptance === null ? null : (a.acceptance as BoardAcceptanceInput[])

  const r = updateCard(patch, aiCaller(ctx))
  if (!r.ok) return boardFailure(r)

  const parts: string[] = []
  if (hasDesc) parts.push('描述')
  if (hasTitle) parts.push('标题')
  if (hasAcc) parts.push('验收标准')
  const what = parts.join('、')
  const stamp = r.card.descriptionUpdatedAt
  const accCount = acceptanceItems(r.card).length
  return {
    content:
      `已更新 #${r.card.seq} ${r.card.title} 的${what}。${revisionHint(r.card)}` +
      (hasDesc && stamp ? `描述时间戳已记为新值（${stamp}），旧正文进了历史（最多留 5 版，可回滚）。` : '') +
      (hasAcc ? (accCount ? `验收标准现有 ${accCount} 条。` : '验收标准已清空。') : '') +
      extraNote,
    summary: '已更新卡片'
  }
}

/**
 * `board_feature`：改一张卡的功能点清单（#116）。
 *
 * 六个动作全部复用服务层 `board-features.ts` 的局部写入口（按 id 改数组），工具层只做三件事：
 *  ① 参数收窄与「每个动作必填什么」的提示（不给就报参数无效，不猜）；
 *  ② 动作 → 服务层函数的映射（`dropped`/`todo`/`done` 都走 `setFeatureStatus`，不误用 `toggleFeature`——
 *     它拒绝 `dropped`，而「把不做恢复成待办」正是要处理的场景）；
 *  ③ 回执带更新后的功能点清单与进度，让模型一步看到全貌。
 * 校验与报错口径（内容不能为空、找不到条目、草稿/结项拒绝）全部由服务层给，这里不改写 message。
 */
const FEATURE_PARAMS = ['cardId', 'target', 'action', 'featureId', 'text', 'reason'] as const
const FEATURE_ACTIONS = ['add', 'done', 'dropped', 'todo', 'set_text', 'remove'] as const

/** 把功能点数组渲染成 `board_get` 同款列表（`[x]` 完成 / `[~]` 不做 / `[ ]` 待办）。 */
function featureListLines(features: readonly BoardFeaturePoint[]): string {
  if (!features.length) return '（这张卡现在没有功能点）'
  return features
    .map((f) => {
      const box = f.status === 'done' ? 'x' : f.status === 'dropped' ? '~' : ' '
      const why = f.status === 'dropped' && f.dropReason ? `（已废弃：${f.dropReason}）` : ''
      return `- [${box}] ${f.text}${why}  \`${f.id}\``
    })
    .join('\n')
}

async function runBoardFeature(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, FEATURE_PARAMS)

  const action = a.action
  if (typeof action !== 'string' || !FEATURE_ACTIONS.includes(action as (typeof FEATURE_ACTIONS)[number])) {
    return {
      content: `action 只能是 ${FEATURE_ACTIONS.join(' / ')} 之一，收到：${String(action)}。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }

  const featureId = typeof a.featureId === 'string' ? a.featureId.trim() : ''
  const hasText = typeof a.text === 'string'
  const text = hasText ? (a.text as string) : ''
  const reason = typeof a.reason === 'string' ? a.reason : undefined

  if (action === 'add') {
    if (!hasText) {
      return { content: `add 必须给 text（功能点的内容）。${extraNote}`, summary: '参数无效', isError: true }
    }
  } else {
    if (!featureId) {
      return {
        content: `${action} 必须给 featureId（从 board_get 的「功能点」一节里取；按 id 改，不按顺序）。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    if (action === 'set_text' && !hasText) {
      return { content: `set_text 必须给 text（新的功能点内容）。${extraNote}`, summary: '参数无效', isError: true }
    }
  }

  /*
   * 已标「不做」的条目不能直接标完成：那会把「决定不做」改写成「做完了」，进度与结项结论都跟着撒谎。
   * 与界面勾选框同一条规则（`toggleFeature` 拒 dropped，要复活先改状态）；工具层的 done 走的是
   * `setFeatureStatus`（它允许 dropped→done 用于「恢复」），所以这条拦截只能放在这里。
   */
  if (action === 'done') {
    const cur = getCard(cardId)?.features?.find((f) => f.id === featureId)
    if (cur?.status === 'dropped') {
      return {
        content: `这条功能点已标记为「不做」，要恢复请先改状态（action: todo），再标 done。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
  }

  const claim = claimOf(ctx)
  let r: BoardWriteResult<BoardCard>
  let verb: string
  if (action === 'add') {
    r = addFeature(cardId, text, claim)
    verb = '已新增功能点'
  } else if (action === 'done') {
    r = setFeatureStatus(cardId, featureId, 'done', undefined, claim)
    verb = '已把功能点标记为完成'
  } else if (action === 'dropped') {
    r = setFeatureStatus(cardId, featureId, 'dropped', reason, claim)
    verb = '已把功能点标记为「不做」'
  } else if (action === 'todo') {
    r = setFeatureStatus(cardId, featureId, 'todo', undefined, claim)
    verb = '已把功能点恢复为待办'
  } else if (action === 'set_text') {
    r = setFeatureText(cardId, featureId, text, claim)
    verb = '已更新功能点内容'
  } else {
    r = removeFeature(cardId, featureId, claim)
    verb = '已删除功能点'
  }
  if (!r.ok) return boardFailure(r)

  const feats = r.card.features ?? []
  const prog = featureProgress(feats)
  const progLine = prog ? `功能点进度：${prog.done}/${prog.total}（已完成 + 已废弃都算「了结」）。` : ''
  const reasonHint = action === 'dropped' && !reason ? '没写理由，建议以后补一句为什么不做，方便回看。' : ''
  return {
    content:
      `${verb}。#${r.card.seq}「${r.card.title}」${progLine}${reasonHint}${revisionHint(r.card)}\n\n当前功能点：\n${featureListLines(feats)}` +
      extraNote,
    summary: verb
  }
}

/**
 * `board_set_card_type`：改一张卡的 `cardType`（#40 已有看板迁移）。
 *
 * 守卫全在服务层 `setCardType`（结项/回收站拒、有工作项不许降级、工作项不许升归类、幂等），
 * 这里只做参数收窄与「之前是什么、之后是什么」的回执。
 */
const SET_CARD_TYPE_PARAMS = ['cardId', 'cardType', 'target'] as const

async function runBoardSetCardType(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, SET_CARD_TYPE_PARAMS)

  const cardType = a.cardType
  if (cardType !== 'category' && cardType !== 'item') {
    return {
      content: `cardType 只能是 category（归类）或 item（工作项），收到：${String(cardType)}。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }

  const before = getCard(cardId)
  if (!before) return { content: noCardContent(cardId), summary: '参数无效', isError: true }
  /* 先取快照值：服务层是原地改 cache 里的同一个对象，调完再读 before 就已经是新值了。 */
  const beforeExplicit = before.cardType
  const beforeKids = [...cache.values()].filter((x) => x.parentId === before.id)
  const beforeEff = effectiveCardType(before, beforeKids.length > 0)
  const kidsBefore = beforeKids.length

  const r = setCardType(cardId, cardType, claimOf(ctx))
  if (!r.ok) return boardFailure(r)

  const toLabel = cardType === 'category' ? '归类' : '工作项'
  if (beforeExplicit === cardType) {
    return {
      content: `#${r.card.seq}「${r.card.title}」的 cardType 已经是 ${cardType}（${toLabel}），未改动。${revisionHint(r.card)}${extraNote}`,
      summary: '类型未变'
    }
  }
  const hint =
    cardType === 'category'
      ? `接下来可以用 board_assign_child 把散卡挂到这张归类下（parentId 传 \`${r.card.id}\`）。`
      : '它现在是工作项；要挂进归类用 board_assign_child。'
  if (!beforeExplicit) {
    const prevDesc =
      beforeEff === 'category'
        ? `之前没有 cardType 字段，因有 ${kidsBefore} 张工作项被读成归类`
        : '之前没有 cardType 字段，按工作项显示'
    return {
      content: `已给 #${r.card.seq}「${r.card.title}」显式写入 cardType: ${cardType}（${toLabel}）：${prevDesc}。${hint}${revisionHint(r.card)}${extraNote}`,
      summary: '已写入卡片类型'
    }
  }
  const fromLabel = beforeExplicit === 'category' ? '归类' : '工作项'
  return {
    content: `已把 #${r.card.seq}「${r.card.title}」从${fromLabel}改为${toLabel}（cardType: ${cardType}）。${hint}${revisionHint(r.card)}${extraNote}`,
    summary: '已改卡片类型'
  }
}

/**
 * `board_assign_child`：设 / 清 / 换一张卡的归类归属（#40 已有看板迁移）。
 *
 * 校验与写入全复用服务层 `assignChild`（上一层须是有效归类、不能挂自己或工作项、只准一层、
 * 草稿归类 forbidden、跨项目拒、幂等、移出清 parentId/childOrder/childState/shelvedAt），
 * 这里只做 `parentId` 的显式语义校验与回执。`parentId` 缺省不当作 null：不猜是移出还是漏填。
 */
const ASSIGN_CHILD_PARAMS = ['cardId', 'parentId', 'target'] as const

async function runBoardAssignChild(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, ASSIGN_CHILD_PARAMS)

  if (!('parentId' in a) || a.parentId === undefined) {
    return {
      content:
        'parentId 必传：要移出归类传 null，要挂入 / 换归类传归类卡 id（不能省略——不猜你是要移出还是忘了填）。' +
        extraNote,
      summary: '参数无效',
      isError: true
    }
  }
  if (a.parentId !== null && typeof a.parentId !== 'string') {
    return {
      content: `parentId 必须是归类卡 id（字符串）或 null，收到：${String(a.parentId)}。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }
  const targetPid = a.parentId === null ? null : (a.parentId as string).trim()
  if (targetPid === '') {
    return {
      content: `parentId 不能是空串：要移出归类请传 null，要挂入 / 换归类请传归类卡 id。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }

  const before = getCard(cardId)
  if (!before) return { content: noCardContent(cardId), summary: '参数无效', isError: true }
  const beforePid = before.parentId && before.parentId.trim() ? before.parentId.trim() : null
  /* 同上：服务层原地改同一个对象，移出时会删掉 shelvedAt，必须在调之前记下。 */
  const beforeShelved = typeof before.shelvedAt === 'number'

  const r = assignChild(cardId, targetPid, claimOf(ctx))
  if (!r.ok) return boardFailure(r)

  const cardLabel = (id: string | null): string => {
    if (!id) return '（独立卡）'
    const p = getCard(id)
    return p ? `#${p.seq}「${p.title}」` : `\`${id}\``
  }
  const after = r.card

  if (beforePid === targetPid) {
    return {
      content: targetPid
        ? `#${after.seq}「${after.title}」已经在归类 ${cardLabel(targetPid)} 下，未改动。${revisionHint(after)}${extraNote}`
        : `#${after.seq}「${after.title}」本来就是独立卡（不属于任何归类），未改动。${revisionHint(after)}${extraNote}`,
      summary: '归属未变'
    }
  }
  if (targetPid === null) {
    return {
      content:
        `已把 #${after.seq}「${after.title}」从归类 ${cardLabel(beforePid)} 移出：` +
        `已清 parentId / childOrder / childState / shelvedAt，卡本身保留（${after.draft ? '草稿' : '正式'}，列不变）` +
        `${beforeShelved ? '，原搁置标记一并清除' : ''}。` +
        `它现在是独立卡，可再用 board_set_card_type 改成归类，或用 board_assign_child 挂到别的归类。${revisionHint(after)}${extraNote}`,
      summary: '已移出归类'
    }
  }
  if (beforePid === null) {
    return {
      content:
        `已把 #${after.seq}「${after.title}」挂到归类 ${cardLabel(targetPid)} 下：` +
        `第 ${after.childOrder} 位，工作项状态 ${childStateLabel(after.childState ?? 'pending')}，` +
        `draft 没动（挂入不代表卡成立：仍是${after.draft ? '草稿，等人确认' : '正式卡'}）。${revisionHint(after)}${extraNote}`,
      summary: '已挂入归类'
    }
  }
  return {
    content:
      `已把 #${after.seq}「${after.title}」从归类 ${cardLabel(beforePid)} 换到 ${cardLabel(targetPid)}：` +
      `第 ${after.childOrder} 位，状态 ${childStateLabel(after.childState ?? 'pending')} 保留` +
      `${after.shelvedAt ? '，仍处于搁置' : ''}。${revisionHint(after)}${extraNote}`,
    summary: '已换归类'
  }
}

const SET_TEST_COMMAND_PARAMS = ['cardId', 'command', 'timeoutMs', 'target'] as const

/**
 * `board_set_test_command`：设置 / 清空卡上的测试命令（#58 测试门）。
 *
 * 只给 AI 用：界面只读展示，没有人工编辑入口。校验全在服务层 `setTestCommand`（命令解析、
 * 超时范围、卡可写），这里只做参数形状检查与回执。
 */
async function runBoardSetTestCommand(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, SET_TEST_COMMAND_PARAMS)

  if (!('command' in a) || a.command === undefined) {
    return {
      content: `必须传 command（字符串 = 设置，null 或空串 = 清空）。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }
  if (a.command !== null && typeof a.command !== 'string') {
    return { content: `command 必须是字符串或 null，收到：${String(a.command)}。${extraNote}`, summary: '参数无效', isError: true }
  }
  let timeoutArg: number | null | undefined
  if ('timeoutMs' in a && a.timeoutMs !== undefined) {
    if (
      a.timeoutMs !== null &&
      (typeof a.timeoutMs !== 'number' || !Number.isFinite(a.timeoutMs) || a.timeoutMs <= 0)
    ) {
      return {
        content: `timeoutMs 必须是正数（毫秒）或 null，收到：${String(a.timeoutMs)}。${extraNote}`,
        summary: '参数无效',
        isError: true
      }
    }
    timeoutArg = a.timeoutMs as number | null
  }

  const before = getCard(cardId)
  if (!before) return { content: noCardContent(cardId), summary: '未找到卡', isError: true }
  const wasCommand = typeof before.testCommand === 'string' ? before.testCommand.trim() : ''
  const clearing = a.command === null || (typeof a.command === 'string' && !a.command.trim())

  const r = setTestCommand(
    cardId,
    { command: a.command, ...(timeoutArg !== undefined ? { timeoutMs: timeoutArg } : {}) },
    claimOf(ctx)
  )
  if (!r.ok) return boardFailure(r)

  const after = r.card
  if (clearing) {
    return {
      content: wasCommand
        ? `已清空 #${after.seq}「${after.title}」的测试命令：之后挂提交与结项不再跑测试（测试门直接放行）。${revisionHint(after)}${extraNote}`
        : `#${after.seq}「${after.title}」本来就没有配置测试命令，未改动。${revisionHint(after)}${extraNote}`,
      summary: wasCommand ? '已清空测试命令' : '未配置测试命令'
    }
  }
  const nowCmd = after.testCommand ?? ''
  const timeoutMs = normalizeTestTimeoutMs(after.testTimeoutMs)
  const staleNote =
    before.testCheck && before.testCheck.command.trim() !== nowCmd
      ? `\n之前那次检查（\`${before.testCheck.command}\`）已视为过期，下次挂提交 / 结项时会自动按新命令重跑。`
      : ''
  return {
    content:
      `已给 #${after.seq}「${after.title}」设置测试命令：\`${nowCmd}\`（超时 ${timeoutMs}ms）。\n` +
      '之后 board_link_commit 挂提交与结项前，服务层会自动在当前 HEAD 运行一次；只认退出码 0，' +
      '失败 / 超时 / 命令或 HEAD 变化后的过期结果都会拒绝并回灌 stdout/stderr 尾部。' +
      staleNote +
      revisionHint(after) +
      extraNote,
    summary: '已设置测试命令'
  }
}

/**
 * `board_create_project`：AI 建看板项目（#4）。
 *
 * 校验与写入全复用服务层 `createProject`（名字规范化 / 同 root 重名判定 / root 归一都是那一份），
 * 这里只做参数形状检查与回执。`name` 只判「是不是字符串」——空名 / 全空白交给 `createProject`
 * 报「项目名不能为空」，避免两份文案分叉（任务要求「空名 / 重名原样透传它的 message」）。
 */
const CREATE_PROJECT_PARAMS = ['name', 'root'] as const

async function runBoardCreateProject(a: Record<string, unknown>): Promise<ToolResult> {
  const extraNote = extraParamNote(a, CREATE_PROJECT_PARAMS)
  if (typeof a.name !== 'string') {
    return { content: `必须传 name（项目名，字符串）。${extraNote}`, summary: '参数无效', isError: true }
  }
  const root = typeof a.root === 'string' ? a.root : undefined
  const r = createProject({ name: a.name, root })
  if (!r.ok) return boardFailure(r)
  const p = r.card
  const rootNote = p.root ? `工作目录：${p.root}` : '未指定工作目录（之后可在界面上给它绑定目录）'
  return {
    content:
      `已创建项目「${p.name}」（id \`${p.id}\`；${rootNote}）。\n` +
      `之后用 board_create 往这个项目建卡时传 project: \`${p.id}\`（或把它的目录挂载为当前工作区，board_create 会自动推导）。` +
      `board_link_commit 校验提交 sha 需要当前工作区处于该项目的目录下——挂载该目录后才会校验，否则回执会注明「未校验」。` +
      extraNote,
    summary: '已创建项目'
  }
}

/**
 * `board_move_card`：AI 把一张卡迁到另一个项目（#94）。
 *
 * 快照硬门走 `boardEntryGuard`（挡住把卡迁错 / 拿旧快照覆盖），迁移本身走服务层 `moveCardToProject`
 * （分类看有效类型、归档拒绝、同项目幂等、工作项清 parentId、归类连子卡整体迁）。这里只拼回执：
 * 把「从哪到哪、是否移出归类、随迁几张」说清楚——这些是迁移完成后卡上看不到、模型必须知道的事。
 */
const MOVE_CARD_PARAMS = ['cardId', 'toProjectId', 'target'] as const

async function runBoardMoveCard(a: Record<string, unknown>): Promise<ToolResult> {
  const g = boardEntryGuard(a)
  if (g.fail) return g.fail
  const { cardId } = g

  const extraNote = extraParamNote(a, MOVE_CARD_PARAMS)
  const toProjectId = typeof a.toProjectId === 'string' ? a.toProjectId.trim() : ''
  if (!toProjectId) {
    return {
      content: `必须传 toProjectId（要迁往哪个项目，用 board_projects 查项目 id）。${extraNote}`,
      summary: '参数无效',
      isError: true
    }
  }

  const r = moveCardToProject(cardId, toProjectId)
  if (!r.ok) return boardFailure(r)
  const o = r.outcome
  if (!o) {
    /* 理论上成功必有 outcome；缺了就按成功给一句，不让回执崩掉。 */
    return { content: `已迁移 #${r.card.seq}「${r.card.title}」。${revisionHint(r.card)}${extraNote}`, summary: '已跨项目迁移' }
  }
  const nameOf = (id: string): string => listProjects(true).find((p) => p.id === id)?.name ?? id
  const toName = nameOf(o.toProjectId)
  const c = r.card

  if (o.sameProject) {
    return {
      content: `#${c.seq}「${c.title}」本来就在项目「${toName}」里，无需迁移（未改动）。${revisionHint(c)}${extraNote}`,
      summary: '已在目标项目'
    }
  }
  const fromName = nameOf(o.fromProjectId)
  if (o.cardType === 'category' && o.childCount > 0) {
    return {
      content:
        `已把归类 #${c.seq}「${c.title}」连同名下 ${o.childCount} 张工作项一起从项目「${fromName}」迁到「${toName}」；` +
        `工作项仍挂在它名下（归类 id 不变，parentId 关系保持）。seq / 列 / 草稿 / 留痕均未改动。${revisionHint(c)}${extraNote}`,
      summary: '已跨项目迁移（归类）'
    }
  }
  if (o.parentClearedFrom) {
    const pc = o.parentClearedFrom
    return {
      content:
        `已把工作项 #${c.seq}「${c.title}」从项目「${fromName}」迁到「${toName}」；` +
        `它原来挂在归类 #${pc.seq}「${pc.title}」下（该归类属于旧项目），跨项目后已从该归类移出，` +
        `parentId / childOrder / childState / 搁置标记一并清除。seq / 列 / 草稿 / 留痕（决策、提交、验收、里程碑、评论）均未改动。${revisionHint(c)}${extraNote}`,
      summary: '已跨项目迁移（工作项）'
    }
  }
  return {
    content: `已把 #${c.seq}「${c.title}」从项目「${fromName}」迁到「${toName}」。seq / 列 / 草稿 / 留痕均未改动。${revisionHint(c)}${extraNote}`,
    summary: '已跨项目迁移'
  }
}

/* ══════════════════════ 知识模块工具（#106） ══════════════════════
 *
 * 四个工具都走 `toolHandlers`、**不进 `loopTools`**、**不调 `askUser`**。
 * `knowledge_write` 与 `knowledge_brief` 返回的 `reqproposal` 由 agent-loop 既有逻辑
 * （`registerReqProposal`）记进会话边车——同 `board_propose_decision`，这里**不写盘**。
 */

function knowledgeDisabledResult(tool: string): ToolResult {
  return {
    content: `知识模块已关闭（config.json 的 knowledge.enabled=false），${tool} 没有执行任何检索 / 写入。`,
    summary: '知识模块已关闭'
  }
}

function knowledgeExcerpt(s: string): string {
  const one = (s ?? '').replace(/\s+/g, ' ').trim()
  return one.length > 160 ? one.slice(0, 160) + '…' : one
}

function parseSourceArg(v: unknown): KnowledgeSourceRef | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.kind !== 'string' || !o.kind) return null
  const out: KnowledgeSourceRef = { kind: o.kind as KnowledgeSourceRef['kind'] }
  if (typeof o.cardId === 'string' && o.cardId) out.cardId = o.cardId
  if (typeof o.seq === 'number' && Number.isFinite(o.seq)) out.seq = o.seq
  if (typeof o.pointer === 'string') out.pointer = o.pointer
  if (typeof o.memoryId === 'string' && o.memoryId) out.memoryId = o.memoryId
  return out
}

function formatKnowledgeItem(item: KnowledgeItem): string {
  const src = item.source
  const srcText =
    `${src.kind}` +
    (src.cardId ? ` cardId=${src.cardId}` : '') +
    (src.seq !== undefined ? ` #${src.seq}` : '') +
    (src.pointer ? ` ${src.pointer}` : '') +
    (src.memoryId ? ` ${src.memoryId}` : '')
  return [
    `${item.id}「${item.title}」`,
    `来源：${srcText}`,
    `状态：${item.verified}${item.supersededBy ? `（被 ${item.supersededBy} 取代）` : ''}` +
      `${item.supersedes ? `（取代 ${item.supersedes}）` : ''}，版本 ${item.version}，复审日 ${new Date(item.reviewAt).toISOString()}`,
    `标签：${item.tags.length ? item.tags.join('、') : '（无）'}`,
    `命中 ${item.usage.hits} 次` +
      (item.usage.lastHitAt ? `，最近 ${new Date(item.usage.lastHitAt).toISOString()}` : ''),
    '',
    item.body
  ].join('\n')
}

/** `path:line` 指针 → 读项目内文件那一段（只读、必须落在项目根内）。 */
async function readLocalPointer(root: string | null, pointer: string): Promise<string | null> {
  const m = /^(.+):(\d+)$/.exec(pointer)
  if (!m || !root) return null
  const rel = m[1].replace(/\\/g, '/')
  const lineNo = Number(m[2])
  if (!Number.isFinite(lineNo) || lineNo < 1) return null
  const rootAbs = resolve(root)
  const abs = resolve(rootAbs, rel)
  if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) return null
  let buf: Buffer
  try {
    buf = await fs.readFile(abs)
  } catch {
    return null
  }
  if (looksBinary(buf)) return null
  const lines = buf.toString('utf8').split(/\r\n|\r|\n/)
  if (lineNo > lines.length) return null
  const from = Math.max(1, lineNo - 5)
  const to = Math.min(lines.length, lineNo + 5)
  const out: string[] = [`${rel}:${lineNo} 附近：`]
  for (let i = from; i <= to; i++) out.push(`${i}${i === lineNo ? '>' : ' '} ${lines[i - 1]}`)
  return out.join('\n')
}

async function runKnowledgeSearch(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (!knowledgeEnabled()) return knowledgeDisabledResult('knowledge_search')
  const query = typeof a.query === 'string' ? a.query.trim() : ''
  if (!query) return { content: '请给 query。', summary: '参数无效', isError: true }
  const topK =
    typeof a.topK === 'number' && Number.isFinite(a.topK) && a.topK > 0
      ? Math.min(20, Math.floor(a.topK))
      : KNOWLEDGE_TOP_K
  const route = a.route === 'network' ? 'network' : 'local'
  const root = resolveBriefRoot(ctx.workspaceRoot)
  const lines: string[] = []
  const gaps: string[] = []

  /* 路 1：本地（AGENTS.md + notes/ 定点 + 全项目扫描），按 `path:line` 去重 */
  const docs = await searchProjectDocs(root, query, topK)
  const local = await searchLocal(root, query, { topK })
  gaps.push(...docs.gaps, ...local.gaps)
  const seen = new Set<string>()
  for (const h of [...docs.hits, ...local.hits]) {
    const key = `${h.path}:${h.line}`
    if (seen.has(key)) continue
    seen.add(key)
    lines.push(`- ${h.path}:${h.line} — ${h.excerpt}`)
  }

  /* 路 2：存量（结项 stable / notes/implemented / 记忆）+ items.json */
  const stock = searchStock(query, { root, personaId: ctx.personaId, topK })
  gaps.push(...stock.gaps)
  for (const h of stock.hits) lines.push(`- ${h.pointer} [${h.kind}] ${h.title} — ${h.excerpt}`)
  const items = searchKnowledge(query, topK)
  if (items.unreadable) gaps.push(`知识库文件读不出来（${items.unreadable}），未检索 items.json`)
  for (const h of items.hits) {
    lines.push(
      `- ${h.item.id}「${h.item.title}」${h.pendingReview ? '（待复审）' : ''} — ${knowledgeExcerpt(h.item.body)}`
    )
  }

  /* 路 3：只有显式 `route: 'network'` 才触网 */
  if (route === 'network') {
    const net = await runNetworkResearch({
      query,
      queries: [query],
      maxRounds: DEFAULT_RESEARCH_ROUNDS,
      signal: ctx.signal,
      sessionId: ctx.sessionId,
      turnId: ctx.turnId,
      networkDeclined: hasDeclinedResearch(ctx.sessionId, query)
    })
    gaps.push(...net.gaps)
    for (const c of net.citations) {
      lines.push(
        `- ${c.url}（抓取 ${new Date(c.fetchedAt).toISOString()}）${c.title ? ' ' + c.title : ''}`
      )
    }
  }

  const uniqGaps = [...new Set(gaps)]
  const gapTail = uniqGaps.length ? `\n\n缺口：\n${uniqGaps.map((g) => `- ${g}`).join('\n')}` : ''
  if (!lines.length) {
    return { content: `没有命中。${gapTail}`, summary: '无命中' }
  }
  return {
    content: `命中 ${lines.length} 条：\n${lines.join('\n')}${gapTail}`,
    summary: `命中 ${lines.length} 条`
  }
}

async function runKnowledgeGet(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (!knowledgeEnabled()) return knowledgeDisabledResult('knowledge_get')
  const id = typeof a.id === 'string' ? a.id.trim() : ''
  const pointer = typeof a.pointer === 'string' ? a.pointer.trim() : ''
  if (!id && !pointer) {
    return { content: '请给 id 或 pointer。', summary: '参数无效', isError: true }
  }
  if (id) {
    const item = getKnowledge(id)
    if (!item) return { content: `知识库里没有条目 ${id}。`, summary: '未找到', isError: true }
    return { content: formatKnowledgeItem(item), summary: `知识条目 ${item.id}` }
  }
  /* pointer：items.json 的来源指针 → 存量（#N / memory:<id> / notes/implemented/...:line）→ 本地 path:line */
  const item = findKnowledgeByPointer(pointer)
  if (item) return { content: formatKnowledgeItem(item), summary: `知识条目 ${item.id}` }
  const root = resolveBriefRoot(ctx.workspaceRoot)
  const stock = getStockByPointer(pointer, { root, personaId: ctx.personaId })
  if (stock) {
    return { content: `${stock.title}（${stock.pointer}，${stock.kind}）\n\n${stock.body}`, summary: '存量知识' }
  }
  const local = await readLocalPointer(root, pointer)
  if (local) return { content: local, summary: '本地文件片段' }
  return {
    content:
      `按指针 ${pointer} 没找到知识（支持 k_ 条目 id、#N 卡号、memory:<id>、` +
      `notes/implemented/<file>:<line>、项目内 path:line）。`,
    summary: '未找到',
    isError: true
  }
}

async function runKnowledgeWrite(a: Record<string, unknown>): Promise<ToolResult> {
  if (!knowledgeEnabled()) return { ...knowledgeDisabledResult('knowledge_write'), isError: true }
  const title = typeof a.title === 'string' ? a.title.trim() : ''
  const body = typeof a.body === 'string' ? a.body.trim() : ''
  const tags = Array.isArray(a.tags) ? a.tags.filter((t): t is string => typeof t === 'string') : []
  const parsedSource = a.source === undefined ? { kind: 'manual' as const } : parseSourceArg(a.source)
  if (!parsedSource) {
    return {
      content: 'source 不合法：应为 `{ kind, cardId?, seq?, pointer?, memoryId? }`（kind ∈ closeout-stable / notes-implemented / memory / network / manual）。',
      summary: '参数无效',
      isError: true
    }
  }
  const source: KnowledgeSourceRef = parsedSource
  const errs = validateKnowledgeInput({ title, body, tags, source })
  if (errs.length) {
    return { content: `知识入库预检未通过：${errs.join('；')}`, summary: '参数无效', isError: true }
  }
  const state = readKnowledge()
  if (state.kind === 'unreadable') {
    return {
      content: `知识库文件读不出来（${state.error}），为免覆盖已拒绝写入；请先修复 ~/.deva-plus/knowledge/items.json。`,
      summary: '知识库不可读',
      isError: true
    }
  }
  const items = state.items
  const id = typeof a.id === 'string' ? a.id.trim() : ''
  const supersedes = typeof a.supersedes === 'string' ? a.supersedes.trim() : ''
  let itemId: string | undefined
  let baseVersion: number | undefined
  let dupOf: { id: string; title: string } | undefined
  if (id) {
    const cur = items.find((i) => i.id === id)
    if (!cur) {
      return { content: `知识条目 ${id} 不存在，不能更新（要新增请不传 id）。`, summary: '未找到条目', isError: true }
    }
    itemId = cur.id
    baseVersion = cur.version
  } else {
    const dup = findKnowledgeDup(title, items)
    if (dup) dupOf = dup
  }
  if (supersedes) {
    if (itemId) {
      return {
        content: '更新已有条目时不能同时用 supersedes 取代另一条（一次只做一件事）。',
        summary: '参数无效',
        isError: true
      }
    }
    const old = items.find((i) => i.id === supersedes)
    if (!old) {
      return { content: `要取代的知识条目 ${supersedes} 不存在。`, summary: '未找到条目', isError: true }
    }
    if (old.supersededBy) {
      return {
        content: `「${old.title}」已被 ${old.supersededBy} 取代，不能再取代一次。`,
        summary: '条目已被取代',
        isError: true
      }
    }
  }
  const seed = seedForKnowledge({
    title,
    body,
    tags,
    source,
    ...(dupOf ? { dupOf } : {}),
    ...(baseVersion !== undefined ? { baseVersion } : {}),
    ...(itemId ? { itemId } : {}),
    ...(supersedes ? { supersedes } : {})
  })
  const dupNote = dupOf
    ? `\n\n⚠️ 知识库里已有「${dupOf.title}」（${dupOf.id}）看起来是同一件事；确认入库时还会再判一次重，撞上会回「已过期」。`
    : ''
  return {
    content:
      `已在会话里提议${itemId ? '更新' : '入库'}知识「${title}」。**知识库没有任何变化**：你只提了议，` +
      `用户点「确认入库」才会写 \`~/.deva-plus/knowledge/items.json\`，点「取消」就什么都不留。${dupNote}`,
    summary: itemId ? '已提议更新知识' : '已提议知识入库',
    reqproposal: seed
  }
}

/**
 * 这个会话对同一个 query 的联网调研是否被用户取消过：只看**最近一次**同 query 的 `reqresearch`
 * （先后有过取消卡与同意卡时以后者为准；归一化同 `network-research-gate` 的缓存键）。
 */
function hasDeclinedResearch(sessionId: string | undefined, query: string): boolean {
  if (!sessionId) return false
  const props = getSession(sessionId)?.reqproposals
  if (!props) return false
  const key = normalizeNetworkQuery(query)
  const list = Object.values(props).filter(
    (e) => e.seed.kind === 'reqresearch' && normalizeNetworkQuery(e.seed.query) === key
  )
  const last = list[list.length - 1]
  return last?.status === 'rejected'
}

async function runKnowledgeBrief(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  if (!knowledgeEnabled()) {
    const brief = blankBrief(
      typeof a.query === 'string' ? a.query : '',
      '知识模块已关闭（config.json 的 knowledge.enabled=false），未跑任何检索'
    )
    return { content: JSON.stringify(brief, null, 2), summary: '知识模块已关闭' }
  }
  const query = typeof a.query === 'string' ? a.query.trim() : ''
  if (!query) {
    return { content: '请给 query（这次简报为哪个需求 / 问题出）。', summary: '参数无效', isError: true }
  }
  const trivial = a.trivial === true
  const flagsRaw = a.flags && typeof a.flags === 'object' ? (a.flags as Record<string, unknown>) : null
  const flags: { newDepOrAlgo?: boolean; needsCompare?: boolean } = {
    ...(flagsRaw?.newDepOrAlgo === true ? { newDepOrAlgo: true } : {}),
    ...(flagsRaw?.needsCompare === true || a.needsCompare === true ? { needsCompare: true } : {})
  }
  const sessionId = ctx.sessionId ?? ''
  /*
   * 返工次数（2026-12-31 补的缺口）：模型不填 `repeatCount` 时按**本会话自动数**——上一轮 AI 调过工具之后
   * 用户又说「还是没消除 / 又出现了」这类否定式反馈，每条计 1 次（规则见 `rework-signal.ts` 文件头）。
   * 显式传入与自动值取较大者；≥ `REWORK_RESEARCH_AT` 时 `classifyBriefTier` 升档 2（自动联网调研）。
   */
  const autoRepeat = sessionId ? countSessionRework(getSession(sessionId)?.messages ?? []) : 0
  const explicitRepeat = parseRepeatCount(a.repeatCount)
  const repeatCount = resolveRepeatCount(a.repeatCount, autoRepeat)
  const root = resolveBriefRoot(ctx.workspaceRoot)
  /* `fillback`（这次算回填：给了回填字段，或 trivial 复调）决定要不要走复用/校验；`fillbackFields`
     （这次真带了回填字段）区分「首次生成返回简报」与「带着字段来校验」——trivial 首次调用没有字段可填，
     仍要先生成简报再让模型照提示调第二次（#131 缺陷 A）。 */
  const fillback = hasBriefFillback(a)
  const fillbackFields = hasFillbackFields(a)

  /*
   * 回填复用（方案 §6.1）：这是「回填那次」，先按 sessionId + query 读本会话最近一份落盘简报——
   * 命中就直接合并回填、**不重跑 buildBrief**（省掉每次重试重扫整个项目）。query 变了读不到 →
   * 落到下面重新检索。
   */
  if (fillback && sessionId) {
    const reused = loadLatestBrief(sessionId, query)
    if (reused) {
      /* 复用的简报是上一次生成器的产出，把它的引用先登记进溯源表再校验（与重新检索那条路径的登记口径一致）：
         进程重启后溯源表为空时，不登记会把生成器自己的引用全判成「编造」。 */
      noteBriefRefs(sessionId, [...briefRefsOf(reused)], root)
      const out = finalizeBriefFillback(reused, a, ctx, sessionId, root)
      out.content = `（复用本会话最近一份「${query}」简报，未重跑检索）\n${out.content}`
      return out
    }
  }

  /*
   * #144 默认自动联网（双条件）：配置开启 + 同 query 最近一次没有被取消 → 自动同意；
   * 模型显式 `networkApproved: false` 才关闭（`networkAuto=false`，不触网、不出卡）。
   */
  const modelDenied = a.networkApproved === false
  const networkDeclined = hasDeclinedResearch(ctx.sessionId, query)
  const networkApproved = a.networkApproved === true && !modelDenied && !networkDeclined
  const networkAuto = !modelDenied && !networkDeclined
  const res = await buildBrief({
    query,
    root,
    personaId: ctx.personaId,
    trivial,
    ...(Object.keys(flags).length ? { flags } : {}),
    ...(repeatCount !== undefined ? { repeatCount } : {}),
    networkApproved,
    networkAuto,
    networkDeclined,
    signal: ctx.signal,
    sessionId: ctx.sessionId,
    turnId: ctx.turnId
  })
  /* `usage.hits` 在简报结束时合并写一次（不每条命中写一次盘）；档 0 没检索 → hitIds 为空 */
  if (res.hitIds.length) recordKnowledgeHits(res.hitIds)
  /*
   * 生成器自己搜到的引用（`reuse[].ref` / `citations[].url` / `compare.baseline[].ref`）也登记进溯源表：
   * 它们不是模型调 read_file 读的，但不登记的话校验器会把生成器自己的产出全判成「编造引用」。
   */
  noteBriefRefs(sessionId, [...briefRefsOf(res.brief)], root)

  /*
   * 第一次（没带回填字段）才原样返回生成结果；带字段来的第二次调用一律进校验落盘（#144 修掉
   * `res.researchSeed` 也在时提前短路的 bug）。生产默认自动联网后已不产生种子，种子只留给保留的确认卡场景。
   */
  if (!fillbackFields) {
    const saved = saveBrief(sessionId, res.brief)
    const seed = res.researchSeed ? seedForResearch(res.researchSeed) : null
    /* 升档依据（返工自动统计）：算出值 ≥ REWORK_RESEARCH_AT 且档 2 时，在简报前一行写明「本会话返工 N 次」。 */
    const reworkNote =
      res.tier === 2 && repeatCount !== undefined && repeatCount >= REWORK_RESEARCH_AT
        ? `档 2 升档依据：返工 ${repeatCount} 次 ≥ ${REWORK_RESEARCH_AT}（本会话自动统计 ${autoRepeat} 次` +
          `${explicitRepeat !== undefined ? `；调用方传入 repeatCount=${explicitRepeat}，取较大者` : ''}）→ 触发联网调研。\n`
        : ''
    const head =
      (res.researchSeed
        ? `档 ${res.tier}：本地已查完，**已出联网调研确认卡**（仅保留场景）：用户确认后再带 ` +
          `networkApproved: true 重调 knowledge_brief（query 相同）跑网络检索；取消则按本简报 gaps 走。\n`
        : `档 ${res.tier} 简报${saved ? `（已落盘：${saved}）` : ''}：` +
          (res.tier === 2
            ? '档 2 已按设置自动执行联网调研（受每回合预算与 24 小时缓存约束，未做 / 预算用尽 / 失败原因见 gaps）。\n'
            : '\n')) + reworkNote
    /* 档 0（trivial）走 none 档校验：不催模型回填各项，否则等于没修好 trivial 死路（#131）。 */
    const hint =
      res.tier === 0
        ? `\n\n下一步：本档（trivial）只校验 query。带上同样 query 再调一次 knowledge_brief 即通过。`
        : `\n\n下一步：按上面简报与 gaps 回填 rejected / selfBuild / outOfScope / acceptance / restatement / externalAcceptance / terms（每条给 plain / quote / sourceRef / askFor 四要素；自造词免 sourceRef，须本轮 ask_user 拍板）` +
          `（有歧义先列 2–3 个候选再 ask_user，问过填 clarifications）` +
          (res.brief.compare ? ' 与 compare: { current, add }' : '') +
          ` 后再调一次 knowledge_brief（query 相同），校验通过后本轮才能写文件。`
    return {
      content: `${head}${JSON.stringify(res.brief, null, 2)}${hint}`,
      summary: res.researchSeed
        ? `档 ${res.tier} 简报（待确认联网）`
        : res.tier === 2
          ? `档 2 简报（已自动联网调研${reworkNote ? `；返工 ${repeatCount} 次升档` : ''}）`
          : `档 ${res.tier} 简报`,
      ...(seed ? { reqproposal: seed } : {})
    }
  }

  /* 第二次（回填，且没命中可复用简报）：合进简报 → 校验 → 不通过不落盘、不标通过；通过才落盘并标任务内通过。 */
  return finalizeBriefFillback(res.brief, a, ctx, sessionId, root)
}

/**
 * 把回填字段合进一份简报基底 → 校验 → 通过才落盘、标通过。回填复用路径与「重新检索后回填」共用这一份，
 * 保证两条入口的校验/落盘/回执行为完全一致。
 */
/** 从简报引用（`path:line` / URL / `#N` / `k_xxx`）抽出路径部分；非路径引用 -> null。 */
function refPathOf(ref: string): string | null {
  const r = typeof ref === 'string' ? ref.trim() : ''
  if (!r) return null
  if (/^https?:\/\//i.test(r)) return null
  if (r.startsWith('#') || r.startsWith('k_') || r.startsWith('knowledge:')) return null
  const m = /^(.+):(\d+)$/.exec(r)
  return m ? m[1] : r
}

/** 本会话模型的强度档（#130 模型信号）：从 `session.model` 的 `providerId:modelId` 查 `antiHandroll.modelTrust`。 */
function sessionModelTrust(sessionId: string): 'high' | 'mid' | 'low' {
  const ref = getSession(sessionId)?.model
  if (typeof ref === 'string' && ref) {
    const i = ref.indexOf(':')
    if (i > 0) return readModelTrust(ref.slice(0, i), ref.slice(i + 1))
  }
  return readModelTrust('', '')
}

function finalizeBriefFillback(
  briefBase: ResearchBrief,
  a: Record<string, unknown>,
  ctx: ToolContext,
  sessionId: string,
  root: string | null
): ToolResult {
  const brief = mergeBriefFillback(briefBase, a)
  const uiTask = brief.compare !== undefined || pathsTouchUi(brief.reuse.map((r) => r.ref ?? '').filter(Boolean))
  const askedThisTurn = ctx.turnId ? wasAsked(sessionId, ctx.turnId) : false
  /*
   * 调研强度（#130）：由信任分映射（取代原 `briefIntensityOf(brief.tier, uiTask)`）。回填时还不知道最终写哪些
   * 文件，用简报引用（reuse / compare.baseline）近似触碰的目录算「问题大小」，模型强度查会话 modelRef 的信任档，
   * 返工次数现取本任务认领卡。**改界面路径（uiTask）保底 full**，保住 #131「写 renderer 必补 compare」。
   */
  const refPaths = [...brief.reuse.map((r) => r.ref), ...(brief.compare?.baseline?.map((b) => b.ref) ?? [])]
    .map((r) => (typeof r === 'string' ? refPathOf(r) : null))
    .filter((p): p is string => !!p)
  const trust = scoreTrust({
    relPaths: refPaths,
    touchesDependency: false,
    bigChange: false,
    modelTrust: sessionModelTrust(sessionId),
    reworkCount: guardReworkCount(sessionId)
  })
  const intensity = uiTask ? 'full' : trust.intensity
  const check = validateBrief(brief, getProvenance(sessionId), { uiTask, askedThisTurn, root, intensity })
  if (!check.ok) {
    return {
      content:
        `上下文简报校验未通过（未落盘、本轮不算通过）：\n${formatBriefIssues(check.issues)}\n\n` +
        `补齐后带上同样字段再调一次 knowledge_brief（query 相同）。`,
      summary: '简报校验未通过',
      isError: true
    }
  }
  noteBriefRefs(sessionId, [...briefRefsOf(brief)], root)
  const saved = saveBrief(sessionId, brief)
  if (ctx.turnId) noteBriefValidated(sessionId, ctx.turnId, brief)
  return {
    content:
      `上下文简报已通过校验${saved ? `（已落盘：${saved}）` : ''}：本轮随后的 write_file / edit_file 已放行` +
      (ctx.turnId ? '' : '（当前上下文没有 turnId，写前拦截不会认这次通过）') +
      `。\n${JSON.stringify(brief, null, 2)}`,
    summary: '简报已通过校验'
  }
}

/**
 * 简报里的引用（reuse / citations / compare.baseline）→ 溯源登记的形状。
 * **`terms[].sourceRef` 刻意不登记**：登记等于把它变成白名单（没读过也能过），只在 `brief-validate.ts`
 * 的 `checkRef` 里按已读记录核验。
 */
function briefRefsOf(brief: ResearchBrief): Array<{ ref?: string; fetchedAt?: number }> {
  return [
    ...(Array.isArray(brief.reuse) ? brief.reuse.map((r) => ({ ref: r?.ref })) : []),
    ...(Array.isArray(brief.citations) ? brief.citations.map((c: BriefCitation) => ({ ref: c?.url, fetchedAt: c?.fetchedAt })) : []),
    ...(brief.compare && Array.isArray(brief.compare.baseline)
      ? brief.compare.baseline.map((r) => ({ ref: r?.ref }))
      : [])
  ]
}

/** 回填字段是否给了（任一存在即算「这次是带着回填来校验的」）。 */
function hasFillbackFields(a: Record<string, unknown>): boolean {
  return [
    'rejected',
    'selfBuild',
    'outOfScope',
    'acceptance',
    'restatement',
    'externalAcceptance',
    'clarifications',
    'terms',
    'compare',
    'extraReuse'
  ].some((k) => a[k] !== undefined)
}

/**
 * 这次调用是否走「回填 + 校验」（#131）：给了回填字段，或 `trivial:true` 复调——
 * 档 0（none）只校验 query、没有可填的字段，不算它的话「带同 query 再调一次即通过」的提示就是死路（缺陷 A）。
 */
function hasBriefFillback(a: Record<string, unknown>): boolean {
  return a.trivial === true || hasFillbackFields(a)
}

function strListOf(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter((x) => x.length > 0)
}

function normalizeTerms(v: unknown): BriefTerm[] {
  if (!Array.isArray(v)) return []
  const out: BriefTerm[] = []
  for (const raw of v) {
    if (typeof raw === 'string') {
      const term = raw.trim()
      if (term) out.push({ term })
      continue
    }
    if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>
      const term = typeof o.term === 'string' ? o.term.trim() : ''
      if (!term) continue
      const source = typeof o.source === 'string' ? o.source.trim() : ''
      /* #151：reframe 四要素 + sourceRef 透传（校验在 brief-validate；这里只做形状归一，缺的留给校验报）。 */
      const plain = typeof o.plain === 'string' ? o.plain.trim() : ''
      const quote = typeof o.quote === 'string' ? o.quote.trim() : ''
      const sourceRef = typeof o.sourceRef === 'string' ? o.sourceRef.trim() : ''
      const askFor = typeof o.askFor === 'string' ? o.askFor.trim() : ''
      out.push({
        term,
        ...(source ? { source } : {}),
        ...(o.coined === true ? { coined: true } : {}),
        ...(plain ? { plain } : {}),
        ...(quote ? { quote } : {}),
        ...(sourceRef ? { sourceRef } : {}),
        ...(askFor ? { askFor } : {})
      })
    }
  }
  return out
}

/** #151：clarifications 回填空数组 / 非数组一律归为 []（校验只看「非空时是否问过」）。 */
function normalizeClarifications(v: unknown): BriefClarification[] {
  if (!Array.isArray(v)) return []
  const out: BriefClarification[] = []
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const question = typeof o.question === 'string' ? o.question.trim() : ''
    const chosen = typeof o.chosen === 'string' ? o.chosen.trim() : ''
    if (!question && !chosen) continue
    out.push({ question, chosen })
  }
  return out
}

function normalizeCompareAdd(v: unknown): BriefCompareAdd[] {
  if (!Array.isArray(v)) return []
  const out: BriefCompareAdd[] = []
  for (const raw of v) {
    if (typeof raw === 'string') {
      /* 纯字符串没标 inBaseline：保守按「基线里没有」算（须用户确认），别让模型靠省略字段绕过确认。 */
      const text = raw.trim()
      if (text) out.push({ text, inBaseline: false })
      continue
    }
    if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>
      const text = typeof o.text === 'string' ? o.text.trim() : ''
      if (!text) continue
      out.push({
        text,
        inBaseline: o.inBaseline === true,
        ...(o.confirmed === true ? { confirmed: true } : {})
      })
    }
  }
  return out
}

function normalizeExtraReuse(v: unknown): BriefReuseItem[] {
  if (!Array.isArray(v)) return []
  const out: BriefReuseItem[] = []
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue
    const o = raw as Record<string, unknown>
    const text = typeof o.text === 'string' ? o.text.trim() : ''
    const ref = typeof o.ref === 'string' ? o.ref.trim() : ''
    if (!text || !ref) continue
    const kind = o.kind === 'repo' || o.kind === 'baseline' || o.kind === 'standard' || o.kind === 'library' ? o.kind : undefined
    out.push({ text, ref, ...(kind ? { kind } : {}) })
  }
  return out
}

/** 把模型的回填字段并进生成器简报（`reuse` 只追加 `extraReuse`，生成器给的不让模型改）。 */
function mergeBriefFillback(brief: ResearchBrief, a: Record<string, unknown>): ResearchBrief {
  const out: ResearchBrief = { ...brief }
  if (a.rejected !== undefined) out.rejected = strListOf(a.rejected)
  if (a.selfBuild !== undefined) out.selfBuild = typeof a.selfBuild === 'string' ? a.selfBuild.trim() : ''
  if (a.outOfScope !== undefined) out.outOfScope = strListOf(a.outOfScope)
  if (a.acceptance !== undefined) out.acceptance = strListOf(a.acceptance)
  if (a.restatement !== undefined) out.restatement = typeof a.restatement === 'string' ? a.restatement.trim() : ''
  if (a.externalAcceptance !== undefined) out.externalAcceptance = strListOf(a.externalAcceptance)
  if (a.clarifications !== undefined) out.clarifications = normalizeClarifications(a.clarifications)
  if (a.terms !== undefined) out.terms = normalizeTerms(a.terms)
  if (a.extraReuse !== undefined) {
    const extra = normalizeExtraReuse(a.extraReuse).filter((x) => !out.reuse.some((r) => r.ref === x.ref))
    out.reuse = [...out.reuse, ...extra]
  }
  if (a.compare !== undefined) {
    const c = (a.compare && typeof a.compare === 'object' ? a.compare : {}) as Record<string, unknown>
    const noBaseline = c.noBaseline === true || out.compare?.noBaseline === true
    out.compare = {
      baseline: out.compare?.baseline ?? [],
      current: strListOf(c.current),
      add: normalizeCompareAdd(c.add),
      ...(noBaseline ? { noBaseline: true } : {})
    }
  }
  return out
}

/**
 * `group_dispatch`（#154）：群管理对用户这句话的处置判定（五选一 + 该不该建卡）。
 *
 * **判定全在 `planGroupDispatch`**（`team-worktree.ts`），这里只做入参解析与结果排版——同一套判定
 * 既要给模型调、也被判据直接调，两处各写一份迟早会一边漏「会动代码必建卡」。
 * 工具只在团队群会话提供（见 `chat-turns.ts` 按 `session.group === true` 加进工具表）。
 */
async function runGroupDispatch(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const sessionId = ctx.sessionId
  if (!sessionId) return { content: '缺少会话上下文，无法记录群分发判定。', summary: '群分发失败', isError: true }
  const route = typeof a.route === 'string' ? a.route.trim() : ''
  if (!(CHAT_GROUP_ROUTES as readonly string[]).includes(route))
    return { content: `route 只能是 ${CHAT_GROUP_ROUTES.join(' / ')} 之一。`, summary: '参数无效', isError: true }
  const r = planGroupDispatch({
    sessionId,
    route: route as GroupRoute,
    ...(typeof a.team === 'string' ? { team: a.team } : {}),
    ...(typeof a.task === 'string' ? { text: a.task } : {})
  })
  return {
    content: r.note || '（已记录判定，不建卡。）',
    summary: r.ok ? (r.card ? `#${r.card.seq}` : '不建卡') : '群分发失败',
    ...(r.ok ? {} : { isError: true })
  }
}

/**
 * `group_merge`（#154）：群管理统一发起合并 / 回灌（逐团队一次）。
 *
 * 判定与执行全在 `planGroupMerge`（`group-merge.ts`）：`request` 复用 W4 合并判断卡那套（门控 → 预取改动 →
 * 回传块 → 通知），`backfill` 复用 `worktree:backfill`；这里只做入参解析与结果排版。
 * 工具只在团队群会话提供（见 `chat-turns.ts` 按 `session.group === true` 加进工具表）。
 */
async function runGroupMerge(a: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
  const sessionId = ctx.sessionId
  if (!sessionId) return { content: '缺少会话上下文，无法发起合并 / 回灌。', summary: '群合并失败', isError: true }
  const r = await planGroupMerge({
    sessionId,
    action: typeof a.action === 'string' ? a.action : '',
    team: typeof a.team === 'string' ? a.team : ''
  })
  const summary = r.ok
    ? r.action === 'request'
      ? `合并确认 ${r.reportId ?? ''}`.trim()
      : '已回灌'
    : r.action === 'request'
      ? '合并确认失败'
      : '回灌失败'
  return { content: r.note, summary, ...(r.ok ? {} : { isError: true }) }
}

const toolHandlers: Record<string, (a: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>> = {
  [GROUP_DISPATCH_TOOL]: runGroupDispatch,
  [GROUP_MERGE_TOOL]: runGroupMerge,
  browser: (a, ctx) => runBrowserTool(a, ctx),
  read_file: async (a, ctx) => {
    const abs = resolvePath(baseDir(ctx), a.path)
    const stat = await fs.stat(abs)
    const ext = extname(abs).toLowerCase()
    // Word / Excel / PowerPoint：解压取文字，同文本一样带行号返回（附件按路径交给模型时靠它读）。
    if (OFFICE_EXT.has(ext)) {
      if (stat.size > MAX_OFFICE_BYTES)
        return {
          content: `（文件超过 ${formatBytes(MAX_OFFICE_BYTES)}，未加载）`,
          summary: '文件过大',
          isError: true
        }
      const text = officeText(await fs.readFile(abs), ext)
      if (text === null)
        return {
          content: '（无法解析这个文件：可能已加密、已损坏，或其实是旧版格式）',
          summary: '无法解析',
          isError: true
        }
      return numberedText(
        text,
        a,
        `以上是从 ${ext.slice(1).toUpperCase()} 文件中提取的纯文字（不含格式与图片），不能用 edit_file 修改原文件。`
      )
    }
    const imageExt = IMAGE_EXT.has(ext)
    if (imageExt && stat.size > MAX_IMAGE_SOURCE_BYTES)
      return {
        content: `（图片超过 ${formatBytes(MAX_IMAGE_SOURCE_BYTES)}，未加载）`,
        summary: '图片过大',
        isError: true
      }
    if (!imageExt && stat.size > MAX_READ_BYTES)
      return {
        content: '（文件超过 2MB，未加载；请用 grep 定位所需内容）',
        summary: '文件过大',
        isError: true
      }
    const buf = await fs.readFile(abs)
    // 图片按魔数认（扩展名只用来放宽上面的体积门槛）：以图片块随结果返回，模型直接用视觉看。
    const mime = sniffImageMime(buf)
    if (mime) return readImageResult(buf, mime, abs)
    if (stat.size > MAX_READ_BYTES)
      return { content: '（文件超过 2MB，未加载）', summary: '文件过大', isError: true }
    if (looksBinary(buf))
      return { content: '（疑似二进制文件，未加载）', summary: '二进制', isError: true }
    if (buf.length === 0) return { content: '（空文件）', summary: '0 行' }
    return numberedText(buf.toString('utf8'), a)
  },
  present_files: async (a, ctx) => {
    // 只核对、不读内容：解析后的路径经 delivered 交给循环记入边车，交付卡据此绘制。有一个路径不对就
    // 整次报错，让模型修正后重新交付——交付卡只出现在成功的调用上，卡上每个文件交付时都确实存在。
    const list = Array.isArray(a.paths) ? a.paths : []
    if (list.length === 0)
      return { content: '缺少 paths 参数：请列出要交付的文件路径。', summary: '参数无效', isError: true }
    if (list.length > PRESENT_MAX)
      return {
        content: `一次最多交付 ${PRESENT_MAX} 个文件，请只列出最主要的成品。`,
        summary: '文件过多',
        isError: true
      }
    const files: string[] = []
    const bad: string[] = []
    const seen = new Set<string>()
    for (const p of list) {
      let abs: string
      try {
        abs = resolvePath(baseDir(ctx), p)
      } catch (e) {
        bad.push(`${String(p)}：${(e as Error).message}`)
        continue
      }
      if (seen.has(abs)) continue
      seen.add(abs)
      const stat = await fs.stat(abs).catch(() => null)
      if (!stat) bad.push(`${abs}：文件不存在`)
      else if (!stat.isFile())
        bad.push(`${abs}：不是文件（目录请改为交付其中的入口文件，如 index.html）`)
      else files.push(abs)
    }
    if (bad.length)
      return {
        content: `以下路径无法交付，请修正后重新调用（本次未向用户展示任何文件）：\n${bad.map((l) => `- ${l}`).join('\n')}`,
        summary: `${bad.length} 个路径无效`,
        isError: true
      }
    // 成功时只回一句：路径已在调用参数里，再列一遍只是白占上下文（失败时逐条列原因，模型要据此修正）。
    // 合并过重复路径就说一声，免得模型对着「传了 2 个、展示 1 个」以为自己没传对。
    const merged = list.length > files.length ? '（重复的路径已合并为一个。）' : ''
    // 交付原型入口（out/{mobile,pc}-preview/index.html）时自动登记预览：source 直接用这里交付的绝对路径，
    // 与 delivered 边车同源，交付卡 / 手机投影才能配上。判定只用 previews.ts 的 previewKindOfSource（#163：一处判定）。
    // 后台跑不阻塞交付；登记失败只体现为没有预览。
    if (ctx.sessionId) {
      for (const abs of files) {
        const kind = previewKindOfSource(abs)
        if (kind) void ensurePreview(ctx.sessionId, { kind, source: abs, title: previewKindLabel(kind) })
      }
    }
    return {
      content: `已交付 ${files.length} 个文件，交付卡将在本轮回复结束后显示在回复末尾。${merged}`,
      summary: `${files.length} 个文件`,
      delivered: files
    }
  },
  list_dir: async (a, ctx) => {
    // path 省略时回落当前工作目录（与工具描述「默认当前工作目录」一致）。
    const abs = resolveReadDir(baseDir(ctx), a.path)
    const dirents = await fs.readdir(abs, { withFileTypes: true })
    const rows = dirents
      .filter((d) => d.isDirectory() || d.isFile())
      .map((d) => ({ name: d.name, dir: d.isDirectory() }))
      .sort((x, y) => (x.dir !== y.dir ? (x.dir ? -1 : 1) : x.name.localeCompare(y.name)))
    const listing = rows.map((r) => (r.dir ? `${r.name}/` : r.name)).join('\n')
    return { content: listing || '（空目录）', summary: `${rows.length} 项` }
  },
  glob: async (a, ctx) => {
    const pattern = typeof a.pattern === 'string' ? a.pattern.trim() : ''
    if (!pattern) return { content: '缺少 pattern 参数', summary: '参数无效', isError: true }
    const root = baseDir(ctx)
    const dir = resolveReadDir(root, a.path)
    const re = globToRegExp(pattern)
    const files = await collectFiles(dir)
    const matched = files.filter((f) => re.test(f.rel))
    const stated = await Promise.all(
      matched.map(async (f) => {
        let mtime = 0
        try {
          mtime = (await fs.stat(f.abs)).mtimeMs
        } catch {
          /* 忽略无法 stat 的条目 */
        }
        return { rel: displayPath(root, f.abs), mtime }
      })
    )
    stated.sort((x, y) => y.mtime - x.mtime)
    const shown = stated.slice(0, GLOB_RESULT_MAX)
    const more = stated.length > shown.length
    const listing = shown.map((f) => f.rel).join('\n')
    return {
      content:
        (listing || '（无匹配文件）') +
        (more ? `\n…（共 ${stated.length} 个，仅列前 ${GLOB_RESULT_MAX}）` : ''),
      summary: `${stated.length} 个文件`
    }
  },
  grep: async (a, ctx) => {
    const pattern = typeof a.pattern === 'string' ? a.pattern : ''
    if (!pattern) return { content: '缺少 pattern 参数', summary: '参数无效', isError: true }
    const { re, note } = compileGrepPattern(pattern, a.ignore_case === true)
    const root = baseDir(ctx)
    const target = resolveReadDir(root, a.path)
    let globRe: RegExp | null = null
    // 不含 / 的 glob（如 *.ts）只匹配文件名，与 ripgrep 一致——否则只命中根目录文件、静默返回无匹配。
    let globBase = false
    if (typeof a.glob === 'string' && a.glob.trim()) {
      const g = a.glob.trim().replace(/\\/g, '/')
      globRe = globToRegExp(g)
      globBase = !g.includes('/')
    }
    // path 可为目录（递归遍历）或单个文件（直接搜该文件）——修复「path 指向文件时静默返回无匹配」。
    // 路径不存在则明确报错，而非误导性的空结果。
    let st: import('fs').Stats
    try {
      st = await fs.stat(target)
    } catch {
      return { content: `路径不存在：${String(a.path ?? '.')}`, summary: '路径不存在', isError: true }
    }
    // 遍历遵守 .gitignore（同 ripgrep / Claude Code 的 Grep）：大项目里被忽略的构建产物、缓存目录动辄上万个
    // 文件，不跳过的话既慢，还会占满 WALK_MAX 名额，让后面的源码目录根本扫不到。
    const files = st.isFile()
      ? [{ abs: target, rel: basename(target) }]
      : walkFiles(target, true)
    // 单个文件的匹配行（至多 GREP_MATCH_MAX 条，总数由下面汇总时截断）。
    const searchFile = async (f: { abs: string }): Promise<string[]> => {
      let buf: Buffer
      try {
        buf = await fs.readFile(f.abs)
      } catch {
        return []
      }
      if (buf.length > MAX_READ_BYTES || looksBinary(buf)) return []
      // 与 read_file 一致的行拆分：\r 不残留在行内，正则锚点 ^/$ 与显示都基于同一「干净行」。
      const lines = buf.toString('utf8').split(/\r\n|\r|\n/)
      const hits: string[] = []
      for (let i = 0; i < lines.length && hits.length < GREP_MATCH_MAX; i++) {
        if (re.test(lines[i]))
          hits.push(`${displayPath(root, f.abs)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
      }
      return hits
    }
    // 按遍历顺序分批并发读取，结果仍按遍历顺序汇总（输出稳定）；凑满上限即停止遍历。
    const rows: string[] = []
    let truncated = false
    let batch: { abs: string }[] = []
    const flush = async (): Promise<void> => {
      const results = await Promise.all(batch.map(searchFile))
      batch = []
      for (const hits of results)
        for (const row of hits) {
          rows.push(row)
          if (rows.length >= GREP_MATCH_MAX) {
            truncated = true
            return
          }
        }
    }
    for await (const f of files) {
      if (globRe && !globRe.test(globBase ? basename(f.rel) : f.rel)) continue
      batch.push(f)
      if (batch.length >= GREP_CONCURRENCY) {
        await flush()
        if (truncated) break
      }
    }
    if (!truncated && batch.length) await flush()
    return {
      content:
        (note ? `${note}\n` : '') +
        (rows.length
          ? rows.join('\n') + (truncated ? `\n…（匹配过多，仅列前 ${GREP_MATCH_MAX} 处）` : '')
          : '（无匹配）'),
      summary: rows.length ? (truncated ? `${rows.length}+ 处` : `${rows.length} 处`) : '无匹配'
    }
  },
  web_fetch: async (a, ctx) => {
    const url = typeof a.url === 'string' ? a.url.trim() : ''
    if (!url) return { content: '缺少 url 参数', summary: '参数无效', isError: true }
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return { content: `URL 无效：${url}`, summary: 'URL 无效', isError: true }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      return {
        content: `仅支持 http/https（收到 ${parsed.protocol}）`,
        summary: '协议不支持',
        isError: true
      }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), WEB_FETCH_TIMEOUT_MS)
    try {
      const res = await httpFetch(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: {
          'user-agent': `${APP_UA_PREFIX}/${app.getVersion()} (+https://github.com/luceln/deva)`,
          accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.8'
        }
      })
      const ct = (res.headers.get('content-type') || '').toLowerCase()
      const buf = await readCapped(res, WEB_FETCH_MAX_BYTES)
      if (!res.ok)
        return {
          content: `HTTP ${res.status} ${res.statusText}`.trim(),
          summary: `HTTP ${res.status}`,
          isError: true
        }
      const textual =
        ct.includes('html') ||
        ct.includes('json') ||
        ct.includes('xml') ||
        ct.includes('text') ||
        ct.includes('javascript') ||
        ct === ''
      if (!textual && looksBinary(buf))
        return {
          content: `（非文本内容：${ct || '未知类型'}，未加载）`,
          summary: '非文本',
          isError: true
        }
      const raw = buf.toString('utf8')
      const isHtml = ct.includes('html') || /^\s*(?:<!doctype html|<html)/i.test(raw)
      let title: string | null = null
      let text: string
      if (isHtml) {
        const r = htmlToText(raw)
        title = r.title
        text = r.text
      } else {
        text = raw
      }
      const header = [
        `URL: ${res.url || url}`,
        title ? `标题: ${title}` : null,
        `类型: ${ct || '未知'}`
      ]
        .filter(Boolean)
        .join('\n')
      const body = text.trim() || '（无可读文本内容）'
      // 正文过长：全文存文件，模型拿开头结尾预览与路径（同 run_command）；页面头信息恒在前。
      return {
        content: `${header}\n\n${spillLongOutput(body, WEB_TEXT_MAX, ctx.sessionId, 'web')}`,
        summary: title ? title.slice(0, 40) : `${body.length} 字符`
      }
    } catch (e) {
      const err = e as Error
      if (err?.name === 'AbortError')
        return {
          content: `请求超时（>${WEB_FETCH_TIMEOUT_MS / 1000}s）`,
          summary: '超时',
          isError: true
        }
      return { content: `获取失败：${describeNetError(e)}`, summary: errorSummary(e), isError: true }
    } finally {
      clearTimeout(timer)
    }
  },
  write_file: async (a, ctx) => {
    const abs = resolvePath(baseDir(ctx), a.path)
    const content = typeof a.content === 'string' ? a.content : ''
    // 父目录不存在时先自动创建，免得模型还得先 run_command mkdir。
    await fs.mkdir(dirname(abs), { recursive: true })
    if (a.append === true) {
      // 追加段按已有文件的主导换行写入，免得 CRLF 文件尾部混进 LF 行。
      const prev = await fs.readFile(abs, 'utf8').catch(() => '')
      const body = dominantEol(prev) === '\r\n' ? normEol(content).replace(/\n/g, '\r\n') : content
      await fs.appendFile(abs, body, 'utf8')
      return { content: `已追加 ${Buffer.byteLength(body, 'utf8')} 字节`, summary: '已追加' }
    }
    // 原文件带 UTF-8 BOM 而新内容没有时补回（对标 CC Write）：丢了 BOM，Windows PowerShell 5.1
    // 等会按 ANSI 读文件，中文变乱码。
    const out =
      content !== '' && !content.startsWith('\uFEFF') && (await hasUtf8Bom(abs)) ? '\uFEFF' + content : content
    await fs.writeFile(abs, out, 'utf8')
    return { content: `已写入 ${Buffer.byteLength(out, 'utf8')} 字节`, summary: '已写入' }
  },
  edit_file: async (a, ctx) => {
    const abs = resolvePath(baseDir(ctx), a.path)
    const oldStr = typeof a.old_string === 'string' ? a.old_string : ''
    const newStr = typeof a.new_string === 'string' ? a.new_string : ''
    if (!oldStr)
      return { content: 'old_string 不能为空；新建文件请用 write_file', summary: '参数无效', isError: true }
    if (oldStr === newStr)
      return { content: 'old_string 与 new_string 相同，无需编辑', summary: '无变化', isError: true }
    let buf: Buffer
    try {
      buf = await fs.readFile(abs)
    } catch {
      return { content: `文件不存在或无法读取：${String(a.path)}`, summary: '不存在', isError: true }
    }
    if (looksBinary(buf))
      return { content: '（疑似二进制文件，拒绝编辑）', summary: '二进制', isError: true }
    const text = buf.toString('utf8')
    // 非重叠出现次数统计：唯一性是精确编辑的安全前提。
    const countOcc = (hay: string, needle: string): number => {
      let c = 0
      for (let idx = hay.indexOf(needle); idx !== -1; idx = hay.indexOf(needle, idx + needle.length))
        c++
      return c
    }
    // 两级匹配：
    // ① 精确匹配（逐字节）——命中即原样 split/join 替换，文件其余字节（含 CRLF）分毫不动。
    // ② 精确落空时，退回「换行规范化」匹配：把文件与 old/new 的 \r\n、孤立 \r 统一为 \n 再比对。
    //    这修复了「用户/模型从 read_file 的干净显示复制 old_string，在 CRLF 文件上必然匹配失败」的问题
    //    （read_file 现返回不含 \r 的行内容，old_string 天然无 \r，而磁盘文件是 \r\n）。
    // new_string 一律按文件主导换行写入：单行 old_string 在 CRLF 文件上也能精确命中，
    // 不转换的话模型写的多行 new_string 会以 LF 插入，与其余 CRLF 行混在一起。
    const eol = dominantEol(text)
    let count = countOcc(text, oldStr)
    let workText = text
    let workOld = oldStr
    let workNew = normEol(newStr).replace(/\n/g, eol)
    let normalized = false
    if (count === 0) {
      const tN = normEol(text)
      const oN = normEol(oldStr)
      const cN = countOcc(tN, oN)
      if (cN > 0) {
        normalized = true
        count = cN
        workText = tN
        workOld = oN
        workNew = normEol(newStr)
      }
    }
    if (count === 0)
      return {
        content: '未找到 old_string（需与文件内容逐字符一致，含缩进/换行）',
        summary: '未找到',
        isError: true
      }
    const replaceAll = a.replace_all === true
    if (count > 1 && !replaceAll)
      return {
        content: `old_string 匹配到 ${count} 处，不唯一。请多带上下文使其唯一，或传 replace_all。`,
        summary: '不唯一',
        isError: true
      }
    // split/join 逐字面量替换：绕开 String.replace 对 $ 的特殊解释。
    let result = workText.split(workOld).join(workNew)
    // 规范化匹配后需还原文件的主导换行风格：CRLF 主导则把 \n 复原为 \r\n（保「CRLF 文件换行保留」）。
    // 纯 LF / 纯 CRLF 文件均可无损往返；仅极少见的混合换行文件会被统一（此路径本就是精确匹配失败的兜底）。
    if (normalized && eol === '\r\n') result = result.replace(/\n/g, '\r\n')
    // old/new 只差换行符时，按文件风格写入后与原文相同——如实报无变化，不谎称已替换。
    if (result === text)
      return {
        content: 'old_string 与 new_string 仅换行符不同；换行符跟随文件原有风格，文件无变化',
        summary: '无变化',
        isError: true
      }
    await fs.writeFile(abs, result, 'utf8')
    const n = replaceAll ? count : 1
    const note = normalized ? '（已按换行规范匹配）' : ''
    return { content: `已替换 ${n} 处${note}`, summary: replaceAll ? `已替换 ${n} 处` : '已编辑' }
  },
  run_command: async (a, ctx) => {
    const command = typeof a.command === 'string' ? a.command.trim() : ''
    if (!command)
      return { content: '缺少有效的 command 参数', summary: '参数无效', isError: true }
    // cwd：挂载了工作区 → 项目根；未挂载 → 角色的默认工作区（与文件工具的相对路径基准一致，见 role-home.ts）。
    // cwd 只是相对路径基准，不是安全边界——命令执行不设任何限制。
    let cwd = baseDir(ctx)
    // 目录不存在（项目被移走/改名）回落用户主目录，避免 spawn 直接失败。
    if (!cwd || !existsSync(cwd)) cwd = homedir()
    const timeoutMs = Math.min(
      Math.max(toInt(a.timeout) ?? EXEC_TIMEOUT_DEFAULT, 1000),
      EXEC_TIMEOUT_MAX
    )
    const r = await execCapture(command, cwd, timeoutMs, ctx.signal)
    /* [二开] 命令成功且是 `git commit` → 自动把这次提交挂到看板卡（#23 步骤 7）。
     * 必须放在成功之后：失败的 commit 没有新提交，rev-parse 会拿到旧 HEAD。非 commit 命令直接返回。 */
    if (r.code === 0 && !r.spawnError && !r.timedOut && !r.aborted && !r.capped) {
      await autoCaptureCommitFromCommand(command, cwd, ctx, ctx.signal)
    }
    // 输出过长：全文存文件，模型只拿开头和结尾（报错与汇总多在结尾）。恒显状态行追加在后，不会被省略。
    const body = spillLongOutput(r.out, EXEC_OUTPUT_MAX, ctx.sessionId, 'command')
    let status: string
    let summary: string
    if (r.spawnError) {
      status = `（无法执行：${r.spawnError}）`
      summary = '无法执行'
    } else if (r.capped) {
      status = `（输出超过 ${EXEC_CAPTURE_BYTES / 1024 / 1024}MB，已停止命令）`
      summary = '输出过多'
    } else if (r.aborted) {
      status = '（已中止）'
      summary = '已中止'
    } else if (r.timedOut) {
      status = `（超时 >${timeoutMs}ms，已强制结束）`
      summary = '超时'
    } else {
      status = `（退出码：${r.code}）`
      summary = `退出码 ${r.code}`
    }
    if (r.lingering) status += '（有子进程未能确认结束，可能仍在后台运行）'
    const isError = Boolean(r.spawnError) || r.capped || r.aborted || r.timedOut || r.code !== 0
    // 未挂载工作区时命令在角色的默认工作区里执行，失败多半只是「不在项目里」（典型：git 报 not a git
    // repository）。回灌一行可操作提示，免得模型误判成项目本身有问题。
    const cwdHint =
      isError && !ctx.workspaceRoot
        ? `\n（提示：当前未挂载工作区，命令在默认工作区 ${cwd} 下执行。如需在某个项目下运行，请在命令里用绝对路径或先 cd，或调用 mount_workspace 请用户挂载该项目。）`
        : ''
    const content = (body ? body + '\n' : '') + status + cwdHint
    return { content, summary, isError }
  },
  create_skill: async (a, _ctx) => {
    const skillName = typeof a.name === 'string' ? a.name.trim() : ''
    const instructions = typeof a.instructions === 'string' ? a.instructions.trim() : ''
    if (!skillName)
      return { content: '缺少技能 name（技能显示名，/技能名 据此触发）', summary: '参数无效', isError: true }
    if (!instructions)
      return { content: '缺少 instructions（技能正文，即完整操作步骤）', summary: '参数无效', isError: true }
    const allowedTools = Array.isArray(a.allowedTools)
      ? a.allowedTools.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : []
    // 直调主进程 upsertSkill（渲染层写不进 ~/.deva-plus；本工具已过权限闸）——自动启用。
    const rec = upsertSkill({
      name: skillName,
      description: typeof a.description === 'string' ? a.description : '',
      trigger: typeof a.trigger === 'string' ? a.trigger : '',
      allowedTools,
      instructions,
      enabled: true
    })
    return {
      content: `已创建并启用技能「${rec.name}」(id: ${rec.id})，用户可用 /${rec.name} 触发。技能文件夹：${join(skillsDir(), rec.id)}（之后要补充脚本、参考文档等资源，直接写进这里）。`,
      summary: '已创建技能'
    }
  },
  memory_read: memoryReadTool,
  memory_write: memoryWriteTool,
  memory_delete: memoryDeleteTool,
  propose_agent: async (a, _ctx) => {
    // 惰性工具：**不写任何东西**。草稿参数经 tool_call 事件的 args 到渲染层铸成名片，
    // 用户点「接受」后才走渲染层 personas:upsert 真正建角色（零提权）。
    const proposedName = typeof a.name === 'string' ? a.name.trim() : ''
    if (!proposedName)
      return { content: '缺少角色 name（角色显示名）', summary: '参数无效', isError: true }
    return {
      content: '已生成角色名片，等待用户在名片中查看并确认；请勿重复调用，也不要声称角色已创建。',
      summary: '已生成角色名片'
    }
  },
  create_task: async (a, _ctx) => {
    // 惰性工具：**不写任何东西**。草稿参数经 tool_call 事件的 args 到渲染层铸成确认名片，
    // 用户核对日程与授权、点「创建」后才走渲染层 chat:resolve-autotask 真正建任务（创建=授权时刻）。
    const title = typeof a.title === 'string' ? a.title.trim() : ''
    if (!title)
      return { content: '缺少任务 title（任务标题）', summary: '参数无效', isError: true }
    return {
      content:
        '已生成定时任务确认名片，等待用户核对日程与授权后点「创建」；请勿重复调用，也不要声称任务已创建。' +
        '提醒用户：任务触发时会自动执行、期间不再确认，一切授权须在此名片里议定。',
      summary: '已生成定时任务名片'
    }
  },
  create_mcp: async (a, _ctx) => {
    const serverName = typeof a.name === 'string' ? a.name.trim() : ''
    if (!serverName)
      return { content: '缺少 MCP 服务 name（显示名）', summary: '参数无效', isError: true }
    const transport: 'stdio' | 'sse' | 'http' =
      a.transport === 'sse' || a.transport === 'http' ? a.transport : 'stdio'

    // 明文 map（env / headers）：仅保留字符串键值，密钥不走这里。
    const plainMap = (v: unknown): Record<string, string> => {
      const out: Record<string, string> = {}
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
          const key = k.trim()
          if (key && typeof val === 'string') out[key] = val
        }
      }
      return out
    }
    // 密钥字段名清单：模型只给「名字」，真实值由用户后填。
    const secretNames = (v: unknown): string[] =>
      Array.isArray(v)
        ? Array.from(
            new Set(
              v
                .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
                .map((s) => s.trim())
            )
          )
        : []
    // 合成 env / headers：明文键值 + 密钥字段名 → { secretRef } 占位（占位本身非敏感）。
    const buildMap = (plainKey: string, secretKey: string): Record<string, McpValue> => {
      const map: Record<string, McpValue> = { ...plainMap(a[plainKey]) }
      for (const nm of secretNames(a[secretKey])) map[nm] = { secretRef: nm }
      return map
    }

    const input: Parameters<typeof upsertServer>[0] = {
      name: serverName,
      description: typeof a.description === 'string' ? a.description : '',
      transport,
      enabled: true
    }
    let secretFields: string[] = []
    if (transport === 'stdio') {
      const command = typeof a.command === 'string' ? a.command.trim() : ''
      if (!command)
        return { content: 'stdio 传输缺少 command（启动命令，如 npx）', summary: '参数无效', isError: true }
      input.command = command
      input.args = Array.isArray(a.args)
        ? a.args.filter((x): x is string => typeof x === 'string')
        : []
      input.env = buildMap('env', 'secretEnv')
      secretFields = secretNames(a.secretEnv)
    } else {
      const url = typeof a.url === 'string' ? a.url.trim() : ''
      if (!url)
        return { content: `${transport} 传输缺少 url（服务地址）`, summary: '参数无效', isError: true }
      input.url = url
      input.headers = buildMap('headers', 'secretHeaders')
      secretFields = secretNames(a.secretHeaders)
    }

    // 直调主进程 upsertServer（渲染层写不进 ~/.deva-plus；本工具已过权限闸）——自动启用；
    // 写入层的变更通知随即触发 mcp.ts 对账，后台连接（缺密钥则停在「待填密钥」）。
    const rec = upsertServer(input)
    const tail = secretFields.length
      ? `\n⚠️ 以下字段为密钥占位、尚无真实值：${secretFields.join('、')}。请提示用户前往「扩展」页为该服务填写这些密钥（加密存储），填好后会自动连接。`
      : '正在后台连接；连上后其工具从用户下一条消息起可用（本轮内不可用），连接结果可在「扩展」页查看。'
    return {
      content:
        `已创建并启用 MCP 服务「${rec.name}」(id: ${rec.id}，传输 ${rec.transport})。${tail}`,
      summary: '已创建 MCP 服务'
    }
  },

  /* ══════════════════════ 看板工具 ══════════════════════
   *
   * 身份一律从这里构造：`{ kind: 'ai', id: ctx.personaId }`。
   * **不从 `a` 里读任何身份字段**——模型的参数不可信，见 `board.ts` 文件头的「身份」一节。
   */
  board_list: async (a, ctx) => runBoardList(a, ctx),
  board_get: async (a, ctx) => runBoardGet(a, ctx),
  board_search: async (a, ctx) => runBoardSearch(a, ctx),
  board_decisions: async (a, ctx) => runBoardDecisions(a, ctx),
  board_projects: async (a, ctx) => runBoardProjects(a, ctx),
  board_comment: async (a, ctx) => runBoardComment(a, ctx),
  board_resolve: async (a, ctx) => runBoardResolve(a, ctx),
  board_link_commit: async (a, ctx) => runBoardLinkCommit(a, ctx),
  board_move: async (a, ctx) => runBoardMove(a, ctx),
  board_propose_decision: async (a, ctx) => runBoardProposeDecision(a, ctx),
  board_propose_create: async (a, ctx) => runBoardProposeCreate(a, ctx),
  board_propose_confirm_draft: async (a, ctx) => runBoardProposeConfirmDraft(a, ctx),
  board_propose_closeout: async (a) => runBoardProposeCloseout(a),
  board_verify: async (a, ctx) => runBoardVerify(a, ctx),
  board_child_state: async (a, ctx) => runBoardChildState(a, ctx),
  board_milestone: async (a, ctx) => runBoardMilestone(a, ctx),
  board_propose_correction: async (a, ctx) => runBoardProposeCorrection(a, ctx),
  board_create: async (a, ctx) => runBoardCreate(a, ctx),
  board_update: async (a, ctx) => runBoardUpdate(a, ctx),
  board_feature: async (a, ctx) => runBoardFeature(a, ctx),
  board_set_card_type: async (a, ctx) => runBoardSetCardType(a, ctx),
  board_assign_child: async (a, ctx) => runBoardAssignChild(a, ctx),
  board_set_test_command: async (a, ctx) => runBoardSetTestCommand(a, ctx),
  board_create_project: async (a) => runBoardCreateProject(a),
  board_move_card: async (a) => runBoardMoveCard(a),

  /* ══════════════════════ 知识模块工具（#106） ══════════════════════ */
  knowledge_search: async (a, ctx) => runKnowledgeSearch(a, ctx),
  knowledge_get: async (a, ctx) => runKnowledgeGet(a, ctx),
  knowledge_write: async (a) => runKnowledgeWrite(a),
  knowledge_brief: async (a, ctx) => runKnowledgeBrief(a, ctx),
  release_summary: async (a, ctx) => runReleaseSummaryTool(a, ctx)
}

export async function executeTool(
  name: string,
  args: unknown,
  ctx: ToolContext
): Promise<ToolResult> {
  const a = (args ?? {}) as Record<string, unknown>
  // 只认自有属性：模型若调用 toString / constructor 之类的名字，不能落到原型链上的方法。
  const run = Object.prototype.hasOwnProperty.call(toolHandlers, name) ? toolHandlers[name] : undefined
  if (!run) return { content: `未知工具：${name}`, summary: '未知工具', isError: true }
  /*
   * 所有 `board_*` 调用都从这里登记「本轮碰过哪张卡」——**一处登记，不在 17 个 handler 里逐个
   * 加一行**。回合收尾要靠这份清单算差集提醒（`flushTurnGapNotices`）：漏登记一张卡，
   * 它就永远不会被提醒，而且漏是静默的。所以登在唯一的公共路径上，而不是靠后来人记得加。
   */
  if (name.startsWith('board_')) rememberTouchedCard(ctx, a)
  try {
    return await run(a, ctx)
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e)
    return { content: `工具执行失败：${msg}`, summary: errorSummary(e), isError: true }
  }
}
