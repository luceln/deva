#!/usr/bin/env node
/**
 * #142 判据：桌面端 + 手机端 mock（含模型设置 models.ts、更新 update.ts）默认就带「超长文本」边界样例，防止以后又漏。
 *
 * 为什么用 esbuild 打包 + import 真数据（而不是静态正则读源码）：
 *   · 注释里也写着大段示例字符串（本文件自己的注释、mock 里解释性的注释）；
 *     静态正则会把这些**注释中的字符串**误当成样例，判据就假绿了。
 *   · 打包后 import 拿到的是**运行时真实对象**，键与值都对得上文本域，注释已被 TS 编译器整段擦掉。
 *   · `update.ts` 的版本号是模块内常量、要调 `createMockUpdate().data()` 才拿得到，也在 entry 里取好导出。
 *   · 唯一例外是 `bridge.ts` 的事项总览（文件巨大、还 import 真实产品模块），只按**已剥注释**的源码
 *     抽取 `sentence:` 字面量——与其它模块改法一致、不引额外依赖。
 *
 * 「超长样例」阈值（本卡口径）：
 *   中文 ≥ 60 字，或一个无空格长串（URL / 路径 / 文件名，非中文非空白）≥ 40 字符。
 *   判定 `qualifies(s) = cjkCount(s) >= 60 || maxNoSpaceToken(s) >= 40`。
 *
 * 每个「文本域」只要有一次最长样例达标即 PASS；没有则 FAIL 并点名文本域。
 *
 * 键归类（防止以后又漏）：
 *   逐个值走一遍所有 bundle，收集所有「值为字符串 / 字符串数组」的键名；每个键名必须落在
 *   「被某文本域消费」或 `EXEMPT`（短文本键）/ `NON_TEXT`（非文本键）两张表之一。漏一个就 FAIL。
 *
 *   同名键在不同 mock 来源口径可以不同（例：手机端 `summary` 是压缩摘要长文本域，桌面 mock 的 `summary`
 *   是工具 / 任务摘要短句；`path` 手机端是交付物路径文本域，桌面 mock 是工具入参路径）。所以反向校验
 *   **按来源**取要查的值：表里裸键名查所有来源，写成 `来源:键`（如 `data:summary`）只查那个来源，
 *   既不误伤同名长文本域，也不让桌面那侧的同名键失去反向校验。
 *
 *   `EXEMPT`：**短文本**字段（作者名、列名短标签、路径短值…）——它们仍会被折行约束，
 *     所以加**反向校验**：豁免键下若出现达到阈值的值就 FAIL（要么改域量它，要么别豁免）。
 *   `NON_TEXT`：**非文本**键（id / 哈希 / 枚举 / 数值 / 布尔 / JSON 结构）——阈值是「文本折行」口径，
 *     对它们不适用（40 位哈希、JSON 串天然会超 40 字符）；但加一条护栏：非文本键下不得出现
 *     中文 ≥60 字的长正文（防止把长文案塞进结构化键里逃避测量）。
 *
 * 用法：
 *   node .deva/qa/check-mock-extremes.cjs           逐文本域判定
 *   node .deva/qa/check-mock-extremes.cjs --list    打印每个文本域当前最长样例长度（补数据用）
 *   node .deva/qa/check-mock-extremes.cjs --break=<name>
 *     反向注入：把某个新/旧样例在运行时截短，断言对应文本域随之变红，证明它确实依赖该样例。
 *     可选：truncate-title / truncate-sentence / truncate-acceptance / truncate-writefailure / truncate-mirrorurl /
 *           truncate-releasenotes /
 *           truncate-longtext-card /
 *           truncate-mobile-card / truncate-mobile-member / truncate-prov-extreme / truncate-update-version /
 *           truncate-mobile-project / truncate-mobile-session / truncate-mobile-request /
 *           truncate-model-host / exempt-violation / desktop-exempt-violation / nontext-violation
 *           （后三条自检护栏断言本身有效：全局豁免、按来源豁免 data:summary、非文本键）
 * 退出码：0 全 PASS / 反向注入目标都变红；1 有缺口 / 反向注入没变红。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const { stripComments } = require('./lib/strip-comments.cjs')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src')
const OUT = path.join(QA, 'dist', 'mock-extremes')

const LIST = process.argv.includes('--list')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

/* navigator 桩：mobile-plus/mock/data.ts 加载时 `isEn` 读 navigator.language。 */
Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })

/* ── 长度口径 ─────────────────────────────────────────────────────────────── */

const HAN = /\p{Script=Han}/u
function cjkCount(s) {
  let n = 0
  for (const ch of s) if (HAN.test(ch)) n += 1
  return n
}
/* 连续「非空白、非中文/中文标点块」的字符数——URL / 路径 / 文件名这类不可断行的串。
 * 0x2E80–0x9FFF（CJK 部首/假名/统一表意）、0xF900–0xFAFF、0xFE30–0xFE4F、0xFF00–0xFFEF（全角）、
 * 0x3000–0x303F（CJK 标点）都算中文侧，遇之断开，避免把「中文+全角逗号」连成一个大 token。 */
function isCjkSide(cp) {
  return (
    (cp >= 0x2e80 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xffef) ||
    (cp >= 0x3000 && cp <= 0x303f)
  )
}
function maxNoSpaceToken(s) {
  let cur = 0
  let max = 0
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (/\s/.test(ch) || isCjkSide(cp)) {
      cur = 0
    } else {
      cur += 1
      if (cur > max) max = cur
    }
  }
  return max
}
const QUALIFY_CJK = 60
const QUALIFY_TOKEN = 40
const qualifies = (s) => typeof s === 'string' && (cjkCount(s) >= QUALIFY_CJK || maxNoSpaceToken(s) >= QUALIFY_TOKEN)

/* ── 构建 bundle（把五份 mock 与 update 的运行时数据打进来） ───────────────── */

let BUNDLE = ''
async function build() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  const updatePath = JSON.stringify(path.join(SRC, 'mobile-plus/mock/update.ts'))
  fs.writeFileSync(
    entry,
    [
      `export * as board from ${JSON.stringify(path.join(SRC, 'renderer/src/dev-mock/board-data.ts'))}`,
      `export * as data from ${JSON.stringify(path.join(SRC, 'renderer/src/dev-mock/data.ts'))}`,
      `export * as mobile from ${JSON.stringify(path.join(SRC, 'mobile-plus/mock/data.ts'))}`,
      `export * as previews from ${JSON.stringify(path.join(SRC, 'mobile-plus/mock/previews.ts'))}`,
      `export * as research from ${JSON.stringify(path.join(SRC, 'renderer/src/dev-mock/research-mock.ts'))}`,
      `export * as models from ${JSON.stringify(path.join(SRC, 'mobile-plus/mock/models.ts'))}`,
      `import { createMockUpdate } from ${updatePath}`,
      /* update 的版本号是模块内常量，构造一个不启动定时器的实例取初值即可（data() 只读状态）。 */
      `export const update = { data: createMockUpdate({ notify() {}, reconnect() {} }).data() }`
    ].join('\n')
  )
  BUNDLE = path.join(OUT, `bundle-${process.pid}.cjs`)
  const b = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    logLevel: 'error',
    nodePaths: [path.join(REPO, 'node_modules'), path.join(REPO, 'apps', 'desktop', 'node_modules')]
  })
  fs.writeFileSync(BUNDLE, b.outputFiles[0].text)
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
}

/* update.ts 的 NEXT_VERSION 是模块内常量（不导出），按已剥注释源码抽字面量，补进版本号文本域。 */
function updateVersions() {
  if (BREAK === 'truncate-update-version') return []
  const raw = fs.readFileSync(path.join(SRC, 'mobile-plus/mock/update.ts'), 'utf8')
  const code = stripComments(raw)
  const out = []
  const re = /\bNEXT_VERSION\s*=\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g
  let m
  while ((m = re.exec(code))) out.push(m[2])
  return out
}

/* ── 从 bridge.ts 静态抽写盘失败样例文案（#152，已剥注释） ─────────────────────
 * 只认 `writeFailureSample` 函数块里的 `message:` 字面量：bridge.ts 全文有几十处别的
 * `message:`（提交信息、测试结果），整文件扫会把它们混进这个域。 */
function writeFailureMessages() {
  const raw = fs.readFileSync(path.join(SRC, 'renderer/src/dev-mock/bridge.ts'), 'utf8')
  const code = stripComments(raw)
  const start = code.indexOf('const writeFailureSample = ')
  if (start < 0) return []
  /* 函数块到下一个「两空格缩进的 `}`」结束（块内都是四空格以上缩进）。 */
  const rest = code.slice(start)
  const end = rest.search(/\r?\n  \}\r?\n/)
  const block = end > 0 ? rest.slice(0, end) : rest
  const out = []
  const re = /\bmessage:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g
  let m
  while ((m = re.exec(block))) {
    out.push(m[2].replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\'))
  }
  return out
}

/* ── 从 bridge.ts 静态抽更新镜像地址样例（#158，已剥注释） ─────────────────────
 * 只认 `let updateMirror = '…'` 那一处初值：bridge.ts 全文还有别的 URL 字面量，整文件扫会混进来。 */
function updateMirrorSample() {
  const raw = fs.readFileSync(path.join(SRC, 'renderer/src/dev-mock/bridge.ts'), 'utf8')
  const code = stripComments(raw)
  const m = /\blet\s+updateMirror\s*=\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/.exec(code)
  return m ? [m[2].replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\')] : []
}

/* ── 从 bridge.ts 静态抽镜像版本说明正文样例（#158 收尾，已剥注释） ─────────────────
 * 只认 `const UPDATE_NOTES_MOCK = ` 那一处模板字符串（整段正文，含换行与那条超长行）。 */
function updateNotesSample() {
  const raw = fs.readFileSync(path.join(SRC, 'renderer/src/dev-mock/bridge.ts'), 'utf8')
  const code = stripComments(raw)
  const m = /\bconst\s+UPDATE_NOTES_MOCK\s*=\s*`([\s\S]*?)`/.exec(code)
  return m ? [m[1]] : []
}

/* ── 从 bridge.ts 静态抽事项总览的 `sentence:`（已剥注释） ──────────────────── */
function itemsSentences() {
  const raw = fs.readFileSync(path.join(SRC, 'renderer/src/dev-mock/bridge.ts'), 'utf8')
  const code = stripComments(raw)
  const out = []
  // 只认 `sentence:` 后跟的单/双引号字面量（事项总览 SentenceItem 的字段名，bridge 里唯一）
  const re = /\bsentence:\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g
  let m
  while ((m = re.exec(code))) {
    const s = m[2].replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, '\\')
    out.push(s)
  }
  return out
}

/* ── 文本域定义 ──────────────────────────────────────────────────────────────
 * 每个域：{ id, label, source, keys:[消费到的键名], pick(): string[] }
 * keys 用于「键归类」守护：这些键名被视为已归类（被本域测量）。
 */
function domains(ns) {
  const board = ns.board
  const data = ns.data
  const mobile = ns.mobile
  const previews = ns.previews
  const models = ns.models
  const research = ns.research
  const update = ns.update
  const cards = board.BOARD_ALL_CARDS || []
  const mcards = mobile.CARDS || []
  const flat = (arr, fn) =>
    arr
      .flatMap((x) => {
        const v = fn(x)
        return Array.isArray(v) ? v : [v]
      })
      .filter((s) => typeof s === 'string')
  const joinDesc = (d) => (Array.isArray(d) ? d.join('\n') : typeof d === 'string' ? d : '')

  const mreqs = [...(mobile.REQUESTS || []), ...(mobile.INLINE_REQUEST ? [mobile.INLINE_REQUEST] : [])]
  const mreqBlocks = mreqs.map((r) => r.block).filter(Boolean)
  const cfgProviders = (data.CONFIG && data.CONFIG.models && data.CONFIG.models.providers) || []
  const modelProviders = (models.MODEL_SETTINGS && models.MODEL_SETTINGS.providers) || []
  const allProviders = [...cfgProviders, ...modelProviders]
  /* #222：全部会话的简报记录（每条带 query / brief）。 */
  const rbriefs = Object.values(research.RESEARCH_BRIEFS || {}).flat()

  return [
    /* ── 看板（dev-mock/board-data.ts） ── */
    { id: 'board.card.title', label: '看板·卡片标题', source: 'board', keys: ['title'], pick: () => flat(cards, (c) => c.title) },
    { id: 'mobile.preview.title', label: '手机端·原型标题', source: 'previews', keys: ['title'], pick: () => flat(previews.PREVIEWS || [], (x) => x.title) },
    { id: 'mobile.preview.error', label: '手机端·原型构建错误', source: 'previews', keys: ['error'], pick: () => flat(previews.PREVIEWS || [], (x) => x.error) },
    { id: 'board.card.desc', label: '看板·卡片描述', source: 'board', keys: ['description'], pick: () => flat(cards, (c) => joinDesc(c.description)) },
    { id: 'board.comment.body', label: '看板·评论正文', source: 'board', keys: ['body'], pick: () => cards.flatMap((c) => flat(c.comments || [], (x) => x.body)) },
    { id: 'board.decision.conclusion', label: '看板·决策结论', source: 'board', keys: ['conclusion'], pick: () => cards.flatMap((c) => flat(c.decisions || [], (x) => x.conclusion)) },
    { id: 'board.decision.reason', label: '看板·决策理由', source: 'board', keys: ['reason'], pick: () => cards.flatMap((c) => flat(c.decisions || [], (x) => x.reason)) },
    { id: 'board.decision.rejected', label: '看板·决策否掉方案', source: 'board', keys: ['rejected'], pick: () => cards.flatMap((c) => flat(c.decisions || [], (x) => x.rejected)) },
    { id: 'board.decision.rejectReason', label: '看板·决策驳回理由', source: 'board', keys: ['rejectReason'], pick: () => cards.flatMap((c) => flat(c.decisions || [], (x) => x.rejectReason)) },
    {
      id: 'decision.scope',
      label: '决策·影响范围（看板+手机端）',
      source: 'board+mobile',
      keys: ['scope'],
      pick: () => [
        ...cards.flatMap((c) => flat(c.decisions || [], (x) => x.scope)),
        ...mcards.flatMap((c) => flat(c.decisions || [], (x) => x.scope))
      ]
    },
    { id: 'board.milestone.title', label: '看板·里程碑标题', source: 'board', keys: ['title'], pick: () => cards.flatMap((c) => flat(c.milestones || [], (x) => x.title)) },
    { id: 'board.milestone.detail', label: '看板·里程碑详情', source: 'board', keys: ['detail'], pick: () => cards.flatMap((c) => flat(c.milestones || [], (x) => x.detail)) },
    { id: 'board.commit.message', label: '看板·提交信息', source: 'board', keys: ['message'], pick: () => cards.flatMap((c) => flat(c.commits || [], (x) => x.message)) },
    { id: 'board.verify.title', label: '看板·验收标题', source: 'board', keys: ['title'], pick: () => cards.flatMap((c) => flat(c.verifications || [], (x) => x.title)) },
    {
      id: 'board.verify.command',
      label: '看板·验收命令',
      source: 'board',
      keys: ['command', 'testCommand'],
      pick: () => [
        ...cards.flatMap((c) => flat(c.verifications || [], (x) => x.command)),
        ...flat(cards, (c) => c.testCommand)
      ]
    },
    { id: 'board.verify.evidence', label: '看板·验收证据', source: 'board', keys: ['evidence'], pick: () => cards.flatMap((c) => flat(c.verifications || [], (x) => x.evidence)) },
    {
      id: 'card.tags',
      label: '卡片·标签（看板+手机端）',
      source: 'board+mobile',
      keys: ['tags'],
      pick: () => [...flat(cards, (c) => c.tags), ...flat(mcards, (c) => c.tags)]
    },

    /* ── 桌面会话/人格/任务/消息（dev-mock/data.ts） ── */
    {
      id: 'desktop.session.title',
      label: '桌面·会话标题',
      source: 'data',
      keys: ['title'],
      pick: () => [...flat(data.SESSIONS || [], (s) => s.title), ...flat(data.MEMBER_SESSIONS || [], (s) => s.title)]
    },
    { id: 'desktop.persona.desc', label: '桌面·人格描述', source: 'data', keys: ['description'], pick: () => flat(data.PERSONAS || [], (p) => p.description) },
    { id: 'desktop.persona.prompt', label: '桌面·人格提示词', source: 'data', keys: ['prompt'], pick: () => flat(data.PERSONAS || [], (p) => p.prompt) },
    { id: 'desktop.task.title', label: '桌面·任务标题', source: 'data', keys: ['title'], pick: () => flat(data.TASKS || [], (t) => t.title) },
    { id: 'desktop.task.prompt', label: '桌面·任务提示词', source: 'data', keys: ['prompt'], pick: () => flat(data.TASKS || [], (t) => t.prompt) },
    {
      id: 'desktop.message.text',
      label: '会话·消息文本（正文 + assistant blocks + 手机端 parts）',
      source: 'data+mobile',
      keys: ['text'],
      pick: () => {
        const out = []
        for (const arr of Object.values(data.MESSAGES || {})) {
          for (const m of arr || []) {
            if (!m || typeof m !== 'object') continue
            if (typeof m.text === 'string') out.push(m.text)
            for (const b of m.blocks || []) if (b && typeof b.text === 'string') out.push(b.text)
          }
        }
        for (const arr of Object.values(mobile.MESSAGES || {})) {
          for (const m of arr || []) {
            if (!m || typeof m !== 'object') continue
            if (typeof m.text === 'string') out.push(m.text)
            for (const p of m.parts || []) if (p && typeof p.text === 'string') out.push(p.text)
          }
        }
        return out
      }
    },
    {
      id: 'member.name',
      label: '成员·名称（桌面/手机端成员 + 卡负责人/创建者）',
      source: 'data+mobile+board',
      keys: ['name'],
      pick: () => [
        ...flat(data.MEMBERS || [], (m) => m.name),
        ...flat(mobile.MEMBERS || [], (m) => m.name),
        ...flat(cards, (c) => c.owner && c.owner.name),
        ...flat(cards, (c) => c.creator && c.creator.name),
        ...flat(mcards, (c) => c.owner && c.owner.name),
        ...flat(mreqs, (r) => r.member && r.member.name)
      ]
    },
    {
      id: 'member.duty',
      label: '成员·职责（桌面/手机端）',
      source: 'data+mobile',
      keys: ['duty'],
      pick: () => [...flat(data.MEMBERS || [], (m) => m.duty), ...flat(mobile.MEMBERS || [], (m) => m.duty)]
    },
    {
      id: 'member.task',
      label: '成员·当前/最近任务（手机端）',
      source: 'mobile',
      keys: ['task'],
      pick: () => [...flat(mobile.MEMBERS || [], (m) => m.task), ...flat(mobile.MEMBERS || [], (m) => m.last && m.last.task)]
    },
    {
      id: 'session.preview',
      label: '会话·列表预览片段',
      source: 'data+mobile',
      keys: ['preview'],
      pick: () => [
        ...flat(data.SESSIONS || [], (s) => s.preview),
        ...flat(data.MEMBER_SESSIONS || [], (s) => s.preview),
        ...flat(mobile.SESSIONS || [], (s) => s.preview)
      ]
    },
    {
      id: 'project.name',
      label: '项目·名称（手机端项目选择器）',
      source: 'mobile',
      keys: ['name'],
      pick: () => flat(mobile.PROJECTS || [], (p) => p.name)
    },
    {
      id: 'project.root',
      label: '项目·根目录路径',
      source: 'mobile+data',
      keys: ['root'],
      pick: () => [...flat(mobile.PROJECTS || [], (p) => p.root), ...flat(data.MEMBERS || [], (m) => m.root)]
    },

    /* ── 模型设置（dev-mock/data.ts 的 CONFIG + mobile-plus/mock/models.ts） ── */
    {
      id: 'model.name',
      label: '模型·名称（桌面 + 手机端）',
      source: 'data+models',
      keys: ['name'],
      pick: () => [
        ...flat((data.MODELS && data.MODELS.models) || [], (m) => m.name),
        ...cfgProviders.flatMap((p) => flat(p.models || [], (m) => m.name)),
        ...modelProviders.flatMap((p) => flat(p.models || [], (m) => m.name))
      ]
    },
    {
      id: 'model.identity',
      label: '模型·标识（模型 id）',
      source: 'data+models',
      keys: ['id'],
      pick: () => [
        ...flat(cfgProviders, (p) => p.id),
        ...cfgProviders.flatMap((p) => flat(p.models || [], (m) => m.id)),
        ...flat(modelProviders, (p) => p.id),
        ...modelProviders.flatMap((p) => flat(p.models || [], (m) => m.id)),
        ...flat((data.MODELS && data.MODELS.models) || [], (m) => m.id)
      ]
    },
    {
      id: 'model.provider.name',
      label: '模型·服务商名称',
      source: 'data+models',
      keys: ['name'],
      pick: () => [...flat(cfgProviders, (p) => p.name), ...flat(modelProviders, (p) => p.name)]
    },
    {
      id: 'model.provider.apiHost',
      label: '模型·服务商接口地址',
      source: 'data+models',
      keys: ['apiHost'],
      pick: () => [...flat(cfgProviders, (p) => p.apiHost), ...flat(modelProviders, (p) => p.apiHost)]
    },
    {
      id: 'model.provider.docUrl',
      label: '模型·服务商文档地址',
      source: 'data+models',
      keys: ['docUrl'],
      pick: () => [...flat(cfgProviders, (p) => p.docUrl), ...flat(modelProviders, (p) => p.docUrl)]
    },

    /* ── 更新（mobile-plus/mock/update.ts） ── */
    {
      id: 'update.version',
      label: '更新·当前/下一版本号',
      source: 'update',
      keys: ['version'],
      pick: () => [(update.data && update.data.version) || '', ...updateVersions()]
    },

    /* ── 事项总览（bridge.ts，静态抽 sentence） ── */
    { id: 'items.sentence', label: '事项总览·一句话', source: 'bridge', keys: [], pick: () => itemsSentences() },
    /* ── 看板写盘失败提示条（#152，bridge.ts，静态抽 writeFailureSample 的 message） ── */
    { id: 'board.writeFailure.message', label: '看板·写盘失败原因文案', source: 'bridge', keys: [], pick: () => writeFailureMessages() },
    /* ── 更新镜像地址（#158，bridge.ts，静态抽 updateMirror 的初值） ── */
    { id: 'update.mirrorUrl', label: '设置·更新镜像地址', source: 'bridge', keys: [], pick: () => updateMirrorSample() },
    /* ── 更新·版本说明正文（#158 收尾，bridge.ts，静态抽 UPDATE_NOTES_MOCK 模板字符串） ── */
    { id: 'update.releaseNotes', label: '更新·版本说明正文', source: 'bridge', keys: [], pick: () => updateNotesSample() },

    /* ── 手机端（mobile-plus/mock/data.ts） ── */
    { id: 'mobile.card.title', label: '手机端·卡片标题', source: 'mobile', keys: ['title'], pick: () => flat(mcards, (c) => c.title) },
    { id: 'mobile.card.desc', label: '手机端·卡片描述', source: 'mobile', keys: ['description'], pick: () => flat(mcards, (c) => joinDesc(c.description)) },
    { id: 'mobile.comment.body', label: '手机端·评论正文', source: 'mobile', keys: ['body'], pick: () => mcards.flatMap((c) => flat(c.comments || [], (x) => x.body)) },
    { id: 'mobile.decision.conclusion', label: '手机端·决策结论', source: 'mobile', keys: ['conclusion'], pick: () => mcards.flatMap((c) => flat(c.decisions || [], (x) => x.conclusion)) },
    { id: 'mobile.decision.reason', label: '手机端·决策理由', source: 'mobile', keys: ['reason'], pick: () => mcards.flatMap((c) => flat(c.decisions || [], (x) => x.reason)) },
    /* #235 验收项改成 `{ id, text, verify? }`：取 `text` 与验证方式里的 `command` / `note`（都直接显示在验收区）。 */
    {
      id: 'mobile.acceptance',
      label: '手机端·验收标准与验证方式',
      source: 'mobile',
      keys: ['acceptance', 'text', 'command', 'note'],
      pick: () =>
        mcards.flatMap((c) =>
          flat(c.acceptance || [], (x) =>
            typeof x === 'string' ? x : [x.text, ...((x.verify || []).map((v) => (v.kind === 'command' ? v.command : v.note)))]
          )
        )
    },
    { id: 'mobile.feature.text', label: '手机端·功能点文本', source: 'mobile', keys: ['text'], pick: () => mcards.flatMap((c) => flat(c.features || [], (x) => x.text)) },
    { id: 'mobile.milestone.title', label: '手机端·里程碑标题', source: 'mobile', keys: ['title'], pick: () => mcards.flatMap((c) => flat(c.milestones || [], (x) => x.title)) },
    { id: 'mobile.milestone.detail', label: '手机端·里程碑详情', source: 'mobile', keys: ['detail'], pick: () => mcards.flatMap((c) => flat(c.milestones || [], (x) => x.detail)) },
    { id: 'mobile.commit.message', label: '手机端·提交信息', source: 'mobile', keys: ['message'], pick: () => mcards.flatMap((c) => flat(c.commits || [], (x) => x.message)) },
    { id: 'mobile.request.title', label: '手机端·请求标题', source: 'mobile', keys: ['title'], pick: () => flat(mreqBlocks, (b) => b.title) },
    { id: 'mobile.request.desc', label: '手机端·请求描述', source: 'mobile', keys: ['desc'], pick: () => flat(mreqBlocks, (b) => b.desc) },
    { id: 'mobile.request.conclusion', label: '手机端·请求决策结论', source: 'mobile', keys: ['conclusion'], pick: () => flat(mreqBlocks, (b) => b.conclusion) },
    { id: 'mobile.request.cardTitle', label: '手机端·请求引用卡标题', source: 'mobile', keys: ['cardTitle'], pick: () => flat(mreqBlocks, (b) => b.cardTitle) },
    { id: 'mobile.session.title', label: '手机端·会话标题', source: 'mobile', keys: ['title'], pick: () => flat(mobile.SESSIONS || [], (s) => s.title) },
    { id: 'mobile.plan.text', label: '手机端·计划卡正文', source: 'mobile', keys: ['plan'], pick: () => flat([...(mobile.PROMPT_SAMPLES || []), ...(mobile.ASK_PROMPTS || [])], (p) => p.view && p.view.plan) },
    /* #121 流式草稿 / 待办清单 / 回滚面板（mobile-plus/mock/data.ts 的 MOCK_*） */
    { id: 'mobile.todo.content', label: '手机端·待办条目内容', source: 'mobile', keys: ['content'], pick: () => flat((mobile.MOCK_TODO && mobile.MOCK_TODO.active && mobile.MOCK_TODO.active.items) || [], (x) => x.content) },
    { id: 'mobile.rewind.rel', label: '手机端·回滚预览文件路径', source: 'mobile', keys: ['rel'], pick: () => flat(mobile.MOCK_REWIND && mobile.MOCK_REWIND.files ? mobile.MOCK_REWIND.files.flat() : [], (f) => f.rel) },
    { id: 'mobile.rewind.command', label: '手机端·回滚预览命令', source: 'mobile', keys: ['commands'], pick: () => flat(mobile.MOCK_REWIND && mobile.MOCK_REWIND.commands ? mobile.MOCK_REWIND.commands.flat() : [], (c) => c) },
    { id: 'mobile.stream.think', label: '手机端·流式思考分片', source: 'mobile', keys: ['think'], pick: () => flat(mobile.MOCK_STREAM ? mobile.MOCK_STREAM.think : [], (x) => x) },
    { id: 'mobile.stream.command', label: '手机端·流式工具命令', source: 'mobile', keys: ['command'], pick: () => flat([mobile.MOCK_STREAM && mobile.MOCK_STREAM.tool ? mobile.MOCK_STREAM.tool.command : ''], (x) => x) },
    /* #121 阶段 3：后台任务胶囊（`MOCK_BG`）、压缩摘要（`compaction.summary`）、交付物路径（`path`，含回滚文件路径） */
    { id: 'mobile.bg.title', label: '手机端·后台任务标题', source: 'mobile', keys: ['title'], pick: () => flat(mobile.MOCK_BG || [], (x) => x.title) },
    { id: 'mobile.bg.agent', label: '手机端·后台任务成员名', source: 'mobile', keys: ['agent'], pick: () => flat(mobile.MOCK_BG || [], (x) => x.agent) },
    { id: 'mobile.bg.step', label: '手机端·后台任务步骤说明', source: 'mobile', keys: ['step'], pick: () => flat(mobile.MOCK_BG || [], (x) => x.step) },
    {
      id: 'mobile.part.summary',
      label: '手机端·压缩摘要正文（compaction.summary）',
      source: 'mobile',
      keys: ['summary'],
      pick: () => [
        ...Object.values(mobile.MESSAGES || {}).flatMap((arr) =>
          flat(arr || [], (m) => (m && m.parts ? m.parts.filter((p) => p && p.k === 'compaction').map((p) => p.summary) : []))
        ),
        ...flat([mobile.MOCK_STREAM && mobile.MOCK_STREAM.tool ? mobile.MOCK_STREAM.tool.summary : ''], (x) => x)
      ]
    },
    {
      id: 'mobile.deliverable.path',
      label: '手机端·交付物 / 回滚文件路径',
      source: 'mobile',
      keys: ['path'],
      pick: () => [
        ...Object.values(mobile.MESSAGES || {}).flatMap((arr) =>
          flat(arr || [], (m) =>
            m && m.parts ? m.parts.filter((p) => p && p.k === 'file').map((p) => p.file && p.file.path) : []
          )
        ),
        ...flat(mobile.MOCK_REWIND && mobile.MOCK_REWIND.files ? mobile.MOCK_REWIND.files.flat() : [], (f) => f.path)
      ]
    },
    /* #203 占位块的按需拉取正文（`MOCK_THINKING`，键是 `${sid}|${src}|${id}`，一个键一个文本域）：
     * 折叠行点开后才经 `chatThinking` 取到并显示，思考块与工具块是两块不同的显示字段，各量各的。 */
    {
      id: 'mobile.thinking.body',
      label: '手机端·思考块按需拉取正文（MOCK_THINKING step）',
      source: 'mobile',
      keys: ['mock-chat-board|step|th_demo_1'],
      pick: () => flat([mobile.MOCK_THINKING ? mobile.MOCK_THINKING['mock-chat-board|step|th_demo_1'] : ''], (x) => x)
    },
    {
      id: 'mobile.tool.body',
      label: '手机端·工具块按需拉取展开正文（MOCK_THINKING tool）',
      source: 'mobile',
      keys: ['mock-chat-board|tool|tc_demo_1'],
      pick: () => flat([mobile.MOCK_THINKING ? mobile.MOCK_THINKING['mock-chat-board|tool|tc_demo_1'] : ''], (x) => x)
    },

    /* ── #222 调研页签（dev-mock/research-mock.ts）：上下文简报 + 调研文档 ──
     * 文本域按界面真正渲染的字段各量各的：调研问题、需求重述、不做什么、缺口、外部验收、
     * 术语释义、来源标题与地址、文档正文。`rejected` / `acceptance` / `title` / `content` 等
     * 同名键已被上面的文本域量着，这里只补它们量不到的新键。 */
    {
      id: 'research.query',
      label: '调研·调研问题（query）',
      source: 'research',
      keys: ['query'],
      pick: () => rbriefs.flatMap((r) => flat([r.query], (x) => x))
    },
    {
      id: 'research.restatement',
      label: '调研·需求重述（restatement）',
      source: 'research',
      keys: ['restatement'],
      pick: () => rbriefs.flatMap((r) => flat([r.brief && r.brief.restatement], (x) => x))
    },
    {
      id: 'research.outOfScope',
      label: '调研·不做什么（outOfScope）',
      source: 'research',
      keys: ['outOfScope'],
      pick: () => rbriefs.flatMap((r) => flat((r.brief && r.brief.outOfScope) || [], (x) => x))
    },
    {
      id: 'research.gaps',
      label: '调研·没查到的缺口（gaps）',
      source: 'research',
      keys: ['gaps'],
      pick: () => rbriefs.flatMap((r) => flat((r.brief && r.brief.gaps) || [], (x) => x))
    },
    {
      id: 'research.externalAcceptance',
      label: '调研·外部验收（externalAcceptance）',
      source: 'research',
      keys: ['externalAcceptance'],
      pick: () => rbriefs.flatMap((r) => flat((r.brief && r.brief.externalAcceptance) || [], (x) => x))
    },
    {
      id: 'research.term.plain',
      label: '调研·术语释义（terms[].plain）',
      source: 'research',
      keys: ['plain'],
      pick: () => rbriefs.flatMap((r) => flat((r.brief && r.brief.terms) || [], (x) => x.plain))
    },
    {
      id: 'research.citation.title',
      label: '调研·来源标题（citations[].title）',
      source: 'research',
      keys: ['title'],
      pick: () => rbriefs.flatMap((r) => flat((r.brief && r.brief.citations) || [], (x) => x.title))
    },
    {
      id: 'research.citation.url',
      label: '调研·来源地址（citations[].url）',
      source: 'research',
      keys: ['url'],
      pick: () => rbriefs.flatMap((r) => flat((r.brief && r.brief.citations) || [], (x) => x.url))
    },
    {
      id: 'research.doc.content',
      label: '调研·文档预览正文（doc.content）',
      source: 'research',
      keys: ['content'],
      pick: () => flat(Object.values(research.RESEARCH_DOCS || {}), (d) => d.content)
    }
  ]
}

/* 反向注入：运行时把某个样例截短，断言对应文本域随之变红。targets 为应当变红的域 id。 */
const BREAK_TARGETS = {
  'truncate-title': ['board.card.title'],
  'truncate-sentence': ['items.sentence'],
  'truncate-writefailure': ['board.writeFailure.message'],
  'truncate-mirrorurl': ['update.mirrorUrl'],
  'truncate-releasenotes': ['update.releaseNotes'],
  'truncate-acceptance': ['mobile.acceptance'],
  'truncate-longtext-card': ['board.decision.rejected', 'board.commit.message', 'board.verify.title', 'board.milestone.title', 'board.milestone.detail'],
  'truncate-mobile-card': ['mobile.card.title', 'mobile.card.desc', 'mobile.decision.conclusion', 'mobile.decision.reason', 'card.tags', 'decision.scope', 'mobile.feature.text', 'mobile.comment.body', 'mobile.milestone.title', 'mobile.milestone.detail', 'mobile.commit.message'],
  'truncate-mobile-member': ['member.name', 'member.duty', 'member.task'],
  'truncate-prov-extreme': ['model.provider.name', 'model.identity'],
  'truncate-model-host': ['model.provider.apiHost', 'model.provider.docUrl', 'model.name'],
  'truncate-update-version': ['update.version'],
  'truncate-mobile-project': ['project.name', 'project.root'],
  'truncate-mobile-session': ['session.preview', 'mobile.session.title'],
  'truncate-mobile-request': ['mobile.request.title', 'mobile.request.desc', 'mobile.request.conclusion', 'mobile.request.cardTitle'],
  'truncate-preview-title': ['mobile.preview.title'],
  'truncate-preview-error': ['mobile.preview.error'],
  'truncate-mobile-chat-mock': ['mobile.todo.content', 'mobile.rewind.rel', 'mobile.rewind.command', 'mobile.stream.think', 'mobile.stream.command', 'mobile.bg.title', 'mobile.bg.agent', 'mobile.bg.step', 'mobile.part.summary', 'mobile.deliverable.path', 'mobile.thinking.body', 'mobile.tool.body'],
  /* 自检两条护栏本身有效：往豁免键塞长值 / 往非文本键塞中文长正文，对应 meta 断言必须变红。 */
  'exempt-violation': ['meta.exempt.reverse'],
  'desktop-exempt-violation': ['meta.exempt.reverse'],
  'nontext-violation': ['meta.nontext.nolongtext']
}

/* 深层把等于 from 的字符串就地改成 to（用于把某个长样例在运行时截短，不改源码）。 */
function deepReplace(node, from, to) {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const v = node[i]
      if (typeof v === 'string' && v === from) node[i] = to
      else if (v && typeof v === 'object') deepReplace(v, from, to)
    }
  } else if (node && typeof node === 'object') {
    for (const k of Object.keys(node)) {
      const v = node[k]
      if (typeof v === 'string' && v === from) node[k] = to
      else if (v && typeof v === 'object') deepReplace(v, from, to)
    }
  }
}

/* 在 require 之后、取域之前就地截短目标样例。 */
function applyBreak(ns) {
  const short = (s) => (typeof s === 'string' ? s.slice(0, 8) : s)
  const boardCard = (id) => (ns.board.BOARD_ALL_CARDS || []).find((c) => c.id === id)
  if (BREAK === 'truncate-title') {
    const c = boardCard('card_req_longtitle')
    if (!c) throw new Error('break truncate-title：找不到 card_req_longtitle')
    c.title = '窗口拉窄后列宽抖动'
  } else if (BREAK === 'truncate-longtext-card') {
    const c = boardCard('card_req_longtext')
    if (!c) throw new Error('break truncate-longtext-card：找不到 card_req_longtext')
    c.title = short(c.title)
    c.description = short(c.description)
    for (const d of c.decisions || []) {
      d.rejected = short(d.rejected)
      d.reason = short(d.reason)
      d.conclusion = short(d.conclusion)
      d.scope = short(d.scope)
    }
    for (const x of c.commits || []) x.message = short(x.message)
    for (const v of c.verifications || []) {
      v.title = short(v.title)
      v.command = short(v.command)
      v.evidence = short(v.evidence)
    }
    for (const m of c.milestones || []) {
      m.title = short(m.title)
      m.detail = short(m.detail)
    }
  } else if (BREAK === 'truncate-mobile-card') {
    const c = (ns.mobile.CARDS || []).find((x) => x.id === 'card_106')
    if (!c) throw new Error('break truncate-mobile-card：找不到 card_106')
    c.title = short(c.title)
    c.description = short(c.description)
    c.tags = ['短']
    c.acceptance = (c.acceptance || []).map((x) => (typeof x === 'string' ? short(x) : { ...x, text: short(x.text) }))
    for (const d of c.decisions || []) {
      d.conclusion = short(d.conclusion)
      d.reason = short(d.reason)
      d.scope = short(d.scope)
    }
    for (const m of c.milestones || []) {
      m.title = short(m.title)
      m.detail = short(m.detail)
    }
    for (const f of c.features || []) f.text = short(f.text)
    for (const x of c.commits || []) x.message = short(x.message)
    for (const cm of c.comments || []) cm.body = short(cm.body)
  } else if (BREAK === 'truncate-mobile-chat-mock') {
    const todo = ns.mobile.MOCK_TODO && ns.mobile.MOCK_TODO.active
    const rewind = ns.mobile.MOCK_REWIND
    const stream = ns.mobile.MOCK_STREAM
    if (!todo || !rewind || !stream) throw new Error('break truncate-mobile-chat-mock：找不到 MOCK_TODO / MOCK_REWIND / MOCK_STREAM')
    for (const it of todo.items) it.content = short(it.content)
    for (const f of rewind.files.flat()) {
      f.rel = short(f.rel)
      f.path = short(f.path)
    }
    for (const arr of rewind.commands) for (let i = 0; i < arr.length; i += 1) arr[i] = short(arr[i])
    stream.think = stream.think.map(short)
    stream.tool.command = short(stream.tool.command)
    stream.tool.summary = short(stream.tool.summary)
    /* #121 阶段 3：后台任务（MOCK_BG）、压缩摘要（compaction.summary）、交付物路径（file.path） */
    for (const b of ns.mobile.MOCK_BG || []) {
      b.title = short(b.title)
      b.agent = short(b.agent)
      if (b.step) b.step = short(b.step)
    }
    for (const arr of Object.values(ns.mobile.MESSAGES || {})) {
      for (const m of arr || []) {
        for (const p of (m && m.parts) || []) {
          if (p && p.k === 'compaction' && typeof p.summary === 'string') p.summary = short(p.summary)
          if (p && p.k === 'file' && p.file && typeof p.file.path === 'string') p.file.path = short(p.file.path)
        }
      }
    }
    /* #203 占位块的按需拉取正文（`MOCK_THINKING`）。 */
    for (const k of Object.keys(ns.mobile.MOCK_THINKING || {})) {
      if (typeof ns.mobile.MOCK_THINKING[k] === 'string') ns.mobile.MOCK_THINKING[k] = short(ns.mobile.MOCK_THINKING[k])
    }
  } else if (BREAK === 'truncate-mobile-member') {
    const m = (ns.mobile.MEMBERS || []).find((x) => x.id === 'm_extreme')
    if (!m) throw new Error('break truncate-mobile-member：找不到 m_extreme')
    for (const v of [m.name, m.duty, m.task, m.last && m.last.task]) if (v) deepReplace(ns.mobile, v, short(v))
  } else if (BREAK === 'truncate-prov-extreme') {
    const p = ((ns.models.MODEL_SETTINGS && ns.models.MODEL_SETTINGS.providers) || []).find((x) => x.id === 'prov_extreme')
    if (!p) throw new Error('break truncate-prov-extreme：找不到 prov_extreme')
    const vals = [p.name, p.apiHost, p.docUrl, ...(p.models || []).flatMap((mm) => [mm.name, mm.id])]
    for (const v of vals) if (v) deepReplace(ns.models, v, short(v))
  } else if (BREAK === 'truncate-model-host') {
    const truncProvider = (p) => {
      p.apiHost = short(p.apiHost)
      p.docUrl = short(p.docUrl)
      for (const mm of p.models || []) mm.name = short(mm.name)
    }
    for (const p of (ns.data.CONFIG && ns.data.CONFIG.models && ns.data.CONFIG.models.providers) || []) truncProvider(p)
    for (const p of (ns.models.MODEL_SETTINGS && ns.models.MODEL_SETTINGS.providers) || []) truncProvider(p)
    for (const mm of (ns.data.MODELS && ns.data.MODELS.models) || []) mm.name = short(mm.name)
  } else if (BREAK === 'truncate-update-version') {
    if (ns.update && ns.update.data) ns.update.data.version = short(ns.update.data.version)
  } else if (BREAK === 'truncate-mobile-project') {
    const p = (ns.mobile.PROJECTS || []).find((x) => x.id === 'proj_extreme')
    if (!p) throw new Error('break truncate-mobile-project：找不到 proj_extreme')
    p.name = short(p.name)
    p.root = short(p.root)
  } else if (BREAK === 'truncate-mobile-session') {
    for (const s of ns.mobile.SESSIONS || []) {
      s.title = short(s.title)
      s.preview = short(s.preview)
    }
  } else if (BREAK === 'truncate-mobile-request') {
    for (const b of (ns.mobile.REQUESTS || []).map((r) => r.block).filter(Boolean)) {
      if (b.id === 'rb_extreme' || b.id === 'd_extreme') {
        b.title = short(b.title)
        b.desc = short(b.desc)
        b.conclusion = short(b.conclusion)
        b.cardTitle = short(b.cardTitle)
      }
    }
  } else if (BREAK === 'truncate-preview-title') {
    for (const p of ns.previews.PREVIEWS || []) p.title = short(p.title)
  } else if (BREAK === 'truncate-preview-error') {
    for (const p of ns.previews.PREVIEWS || []) if (p.error) p.error = short(p.error)
  }
}

/* ── 短文本豁免表（每条必须写理由）：这些是「会显示到界面但本就该短」的文本字段， ──
 * 不要求自带超长样例，但受**反向校验**：一旦某个键下出现达到阈值的值 → FAIL，逼你改成文本域去量它。 */
const EXEMPT = {
  author: '评论作者显示名（Deva / 用户等）：短标识',
  authorName: '评论作者显示名（Deva / 用户等）：短标识',
  sessionName: '会话显示名（认领胶囊用）：短标识',
  sessionTitle: '被引用会话标题：短引用，真身标题在 会话标题 文本域',
  columnLabel: '列名短标签（待澄清/实现中…）：固定短词',
  workspace: '本机工作目录路径：短（超过阈值的路径会触发反向校验，应改量路径域）',
  focusRoot: '本机焦点目录路径：短',
  descriptionUpdatedBy: '最后改描述的人显示名（我）：短标识',
  parentName: '上级成员显示名（Deva）：短标识',
  stdoutTail: '终端输出尾部片段：诊断附加信息（若变长应改域量折行）',
  stderrTail: '终端错误尾部片段：诊断附加信息',
  dropReason: '丢弃原因短句：附属于功能点状态',
  basis: '消息块内闸门判定的一句话依据：结构化诊断信息',
  improve1: '结项复盘改进要点：短要点',
  improve2: '结项复盘改进要点：短要点',
  stable1: '结项复盘稳定点：短要点',
  stable2: '结项复盘稳定点：短要点',
  strong: '消息分片里的强调文字：短句',
  /* #121 阶段 3：手机端压缩摘要 `summary` 走 mobile.part.summary 文本域；桌面 mock 的同名键仍是短句，按来源保留豁免与反向校验。 */
  'data:summary': '桌面 mock 的工具调用 / 任务运行摘要：短句（手机端压缩摘要另由 mobile.part.summary 计量）',
  tasks: '会话关联任务标签：短标签',
  label: '选项 / 按钮短标签：固定短词',
  question: '交互卡提问文案：当前样例为一句短问句',
  /* #222 调研页签：以下键在界面上是短文本 / 当前无样例，归豁免（反向校验兜着，出现长值就红）。 */
  term: '调研·术语名（terms[].term）：短名词，释义在 terms[].plain 文本域',
  chosen: '调研·澄清后选定的做法（clarifications[].chosen）：一句短选择',
  selfBuild: '调研·自研理由（selfBuild）：调研页签不展示，当前样例为空串',
  pendingReview: '调研·待复审条目标题（pendingReview）：调研页签不展示，当前样例为空数组'
}

/* ── 非文本键表（每条必须写理由）：id / 哈希 / 枚举 / 数值 / 布尔 / JSON 结构。 ──
 * 「中文≥60 / 无空格串≥40」是**文本折行**口径，对它们不适用（40 位哈希、JSON 串天然超 40 字符）。
 * 但受一条护栏：非文本键下不得出现中文 ≥60 字的长正文，防止把长文案塞进结构化键里逃避测量。 */
const NON_TEXT = {
  id: '标识（card_req_7 / prov_openai…）：唯一键，不作可读文本折行（模型 id 的长样例另走 模型·标识 文本域）',
  MAIN_SID: '内部常量（主会话 id = mock-main）',
  MOCK_BLOCKS_SID: '内部常量（#121 阶段 3 演示会话 id = mock-chat-blocks）',
  accent: '颜色值（#4d6bfe）',
  /* #154 群聊：群会话的分支起点仓库根（绝对路径），与 focusRoot 同性质的本机路径，短。 */
  baseRepo: '本机仓库根路径（群会话的分支起点）：短',
  /* #154 群聊：团队会话的工作副本分支名（team/ui 这类标识），非正文文本。 */
  branch: 'Git 分支名（团队会话的工作副本标识，如 team/ui）：短标识，非正文',
  adapter: '枚举（openai/anthropic）',
  activeEffort: '枚举（default/high/low）',
  activeModelId: '内部引用键（默认模型 id）',
  at: '时间戳数字',
  authorId: '内部引用键（作者 id）',
  avatar: '头像 JSON 串（含 selections/colors 键，结构化数据，非文本展示）',
  avatarImage: '头像图片 dataURL / 空串',
  cardId: '内部引用键（卡 id）',
  cardKind: '枚举（req/bug）',
  cardType: '枚举（category/item）',
  category: '枚举（positive/negative/regression）',
  childState: '枚举（doing/dropped）',
  code: '枚举 / 错误码（refused/degraded/truncated/restored…）',
  column: '枚举（planned/building/clarify）',
  cron: 'cron 表达式（定长语法串）',
  decidedBy: '内部引用键（裁决人 id）',
  descriptionUpdatedAt: '时间戳（ISO 串）',
  effort: '枚举（default/high/low）',
  error: '枚举 / 错误码（degraded）',
  from: '枚举（列名）',
  hasKey: '布尔（密钥是否已配置）',
  headSha: 'Git 提交哈希引用（定长 40 位十六进制）',
  installMode: '枚举（auto）',
  k: '消息分片类型枚举（text/tool/receipt…）',
  key: '交互卡内部键（ask_archive_main）',
  kind: '枚举（req/bug/category、text/reqdecision…）',
  locale: '枚举（zh-CN）',
  missing: '闸门缺失原因（JSON 数组串，结构化诊断）',
  model: '内部引用键（模型 id 引用，如 qwen:…），非界面正文',
  modelRef: '内部引用键（模型引用）',
  origin: '枚举（created/mention）',
  originSessionId: '内部引用键（来源会话 id）',
  output: '消息块内工具输出（JSON 串，结构化载荷）',
  ownerSessionId: '内部引用键（归属会话 id）',
  package: '枚举（renderer/main/mobile）',
  parentId: '内部引用键（父卡 / 父评论 id）',
  parentSid: '内部引用键（父会话 id）',
  pattern: '消息块内工具调用参数（正则）：结构化载荷',
  paths: 'present_files 入参里的交付路径数组（#170 交付卡演练场）：结构化载荷，各项作标识交给 inspect，不作可读文本折行',
  personaId: '内部引用键（人格 id）',
  /* #121 阶段 3：手机端交付物 / 回滚文件路径 `path` 走 mobile.deliverable.path 文本域；桌面 mock 的同名键按来源归非文本。 */
  'data:path': '消息块内工具调用参数（文件路径）：结构化载荷（手机端交付物路径另由 mobile.deliverable.path 计量）',
  phase: '枚举（idle/checking/available/downloading…）',
  previewRole: '枚举（user/assistant）',
  priority: '枚举（P0/P1/P2）',
  projectId: '内部引用键（项目 id）',
  proposalId: '内部引用键（提议 id）',
  providerId: '内部引用键（服务商 id）',
  purpose: '枚举（llm）',
  ref: '引用哈希 / id（提交 sha、卡 id）：定长标识',
  refId: '内部引用键（引用 id）',
  replaces: '内部引用键（被取代的决策 id）',
  /* #235 验收项复核：复核时记下的文字哈希（FNV-1a 8 位十六进制），非文本展示；界面只拿它和当前文字哈希比出「待复核」。 */
  reviewedTextHash: '验收项复核时的文字哈希（8 位十六进制）：定长标识，不作可读文本折行',
  result: '枚举（pass/fail/pending）',
  role: '枚举（user/assistant/system）',
  src: '枚举（step/tool）：占位块的来源标识（plus_thinking 按需拉取用），正文在 mobile.thinking.body / mobile.tool.body 两个文本域',
  seq: '序号（短数字）',
  sessionId: '内部引用键（会话 id）',
  sha: 'Git 提交哈希（定长 40 位十六进制）',
  sid: '内部引用键（会话 id）',
  source: '枚举（agent/human）',
  action: '枚举（restore/delete/create/none）：回滚对单个文件的动作',
  stage: '枚举（clarify/plan/build/scope/detail…）',
  state: '枚举（open/…）',
  status: '枚举（active/paused、confirmed/proposed、pass/fail…）',
  tool: '工具名固定标识（present_files 等）',
  index: '交付物序号（数值）',
  supersedes: '内部引用键（取代的目标决策 id）',
  theme: '枚举（dark/light）',
  to: '枚举（列名）',
  tone: '枚举（ok/warn…）',
  tz: '时区名（Asia/Shanghai）',
  // 时间戳 / 数值 / 布尔（原豁免表里散落的非文本项）
  since: '时间戳数字',
  createdAt: '时间戳数字',
  updatedAt: '时间戳数字',
  enteredColumnAt: '时间戳数字',
  decidedAt: '时间戳数字',
  lastActiveAt: '时间戳数字',
  lastRunAt: '时间戳数字',
  nextRunAt: '时间戳数字',
  firedAt: '时间戳数字',
  finishedAt: '时间戳数字',
  durationMs: '数值（毫秒）',
  timeoutMs: '数值（毫秒）',
  additions: '数值（新增行数）',
  deletions: '数值（删除行数）',
  enabled: '布尔',
  draft: '布尔',
  dragged: '布尔',
  archived: '布尔',
  busy: '布尔',
  waiting: '布尔',
  connected: '布尔',
  storeUnreadable: '布尔',
  blocking: '布尔',
  resolved: '布尔',
  ok: '布尔',
  exitCode: '数值（退出码）',
  /* #222 调研页签：时间标识 / 枚举 / 日期串 / 出处引用，都不是可读长文本。 */
  ts: '简报时间标识（2026-12-27T16-20-00Z）：定长标识，不作可读文本折行',
  readDepth: '枚举（full/snippet）：#180 的 BriefCitation 读取深度',
  publishedDate: '页面发布日期串（2024-11-19）：定长日期',
  sourceRef: '出处引用指针（path:line / URL）：定长标识'
}

/* ── 断言/输出 ────────────────────────────────────────────────────────────── */
let pass = 0
let fail = 0
const results = []
function check(id, label, good, detail) {
  results.push({ id, good: !!good })
  if (good) {
    pass += 1
    console.log(`  PASS ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  } else {
    fail += 1
    console.log(`  FAIL ${id} ${label}${detail !== undefined ? ` :: ${detail}` : ''}`)
  }
}

/* 走一遍 namespace，收集每个「字符串键」下的全部字符串值（用于键归类 + 反向校验）。 */
function collectStringValues(node, out) {
  if (Array.isArray(node)) {
    for (const x of node) collectStringValues(x, out)
    return out
  }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string') {
        if (!out.has(k)) out.set(k, [])
        out.get(k).push(v)
      } else if (Array.isArray(v) && v.some((e) => typeof e === 'string')) {
        if (!out.has(k)) out.set(k, [])
        for (const e of v) if (typeof e === 'string') out.get(k).push(e)
      } else {
        collectStringValues(v, out)
      }
    }
  }
  return out
}

/* ── 主流程 ──────────────────────────────────────────────────────────────── */
async function main() {
  await build()
  const ns = require(BUNDLE)
  /* 键归类 / 反向校验都基于**原始数据**（在反向注入改坏之前采集）。
   * 按 mock 来源分开存（`bySrc`）：同名键在不同来源口径可以不同，按（来源, 键）归类与做反向校验；
   * `vals` 是所有来源合并后的全部字符串值（裸键名的全局护栏与自检注入仍用它）。 */
  const bySrc = new Map()
  const vals = new Map()
  for (const [src, mod] of [
    ['board', ns.board],
    ['data', ns.data],
    ['mobile', ns.mobile],
    ['previews', ns.previews],
    ['research', ns.research],
    ['models', ns.models],
    ['update', ns.update]
  ]) {
    const m = new Map()
    collectStringValues(mod, m)
    bySrc.set(src, m)
    for (const [k, arr] of m) {
      if (!vals.has(k)) vals.set(k, [])
      vals.get(k).push(...arr)
    }
  }
  /* 表里一条要校验的值：裸键名看全部来源（`vals`），`来源:键` 只看那个来源。 */
  const tableValues = (entry) => {
    const i = entry.indexOf(':')
    if (i < 0) return vals.get(entry) || []
    const m = bySrc.get(entry.slice(0, i))
    return (m && m.get(entry.slice(i + 1))) || []
  }

  /* 自检注入：直接改采集到的值，验证护栏断言真会红（不动 mock 源码）。 */
  if (BREAK === 'exempt-violation') {
    const long = '这是一个刻意写得很长的豁免键值用来验证反向校验能不能真的抓到它继续延长文字确保中文字数稳稳超过六十个字的阈值再补一些内容让它一定达标不会被漏掉'
    vals.set('label', [...(vals.get('label') || []), long])
  } else if (BREAK === 'nontext-violation') {
    const long = '这是一段塞进非文本键里的中文长正文用来验证护栏能不能真的抓到它继续延长文字确保中文字数稳稳超过六十个字的阈值再补一些内容让它一定达标不会被漏掉'
    vals.set('output', [...(vals.get('output') || []), long])
  } else if (BREAK === 'desktop-exempt-violation') {
    /* 按来源豁免的 `data:summary`：往桌面来源的 summary 里塞一条超长正文，反向校验必须变红。 */
    const long = '这是一段刻意写进桌面 mock 摘要键里的中文长正文用来验证按来源豁免的 summary 反向校验还能不能真的抓到它继续延长文字确保中文字数稳稳超过六十个字的阈值再补一些内容让它一定达标不会被漏掉'
    const m = bySrc.get('data')
    m.set('summary', [...(m.get('summary') || []), long])
  }

  applyBreak(ns)
  const doms = domains(ns)
  /* 抽取阶段截短（items.sentence 走静态抽取、无法运行时改对象；acceptance 多源，统一在此截短）。 */
  const TRUNC = { 'truncate-sentence': 'items.sentence', 'truncate-acceptance': 'mobile.acceptance', 'truncate-writefailure': 'board.writeFailure.message', 'truncate-mirrorurl': 'update.mirrorUrl', 'truncate-releasenotes': 'update.releaseNotes' }

  /* 每个域取最长样例 */
  const rows = []
  for (const d of doms) {
    let samples = d.pick()
    if (TRUNC[BREAK] === d.id) samples = samples.map((s) => s.slice(0, 12))
    let best = ''
    let bestCjk = 0
    let bestTok = 0
    let hit = false
    for (const s of samples) {
      const c = cjkCount(s)
      const t = maxNoSpaceToken(s)
      if (c > bestCjk || (c === bestCjk && t > bestTok)) {
        best = s
        bestCjk = c
        bestTok = t
      }
      if (qualifies(s)) hit = true
    }
    rows.push({ d, count: samples.length, bestCjk, bestTok, hit, best })
  }

  if (LIST) {
    console.log('=== 各文本域当前最长样例（中文最多字数 / 无空格串最长字符） ===')
    for (const r of rows) {
      const mark = r.hit ? '达标' : '缺'
      console.log(
        `  ${mark}  ${r.d.label.padEnd(30)} 样例=${String(r.count).padStart(3)} 条  中文最长=${String(r.bestCjk).padStart(3)}  无空格串最长=${String(r.bestTok).padStart(3)}`
      )
    }
    console.log(
      `\n共 ${rows.length} 个文本域，其中 ${rows.filter((r) => r.hit).length} 个已有超长样例、${rows.filter((r) => !r.hit).length} 个缺。`
    )
    return
  }

  console.log('=== 每文本域至少一条超长样例（中文≥60 或 无空格串≥40） ===')
  for (const r of rows) {
    check(
      r.d.id,
      r.d.label,
      r.hit,
      `样例 ${r.count} 条；中文最长 ${r.bestCjk}、无空格串最长 ${r.bestTok}${r.best ? `；最长样例「${r.best.slice(0, 24).replace(/\n/g, ' ')}…」` : '；无样例'}`
    )
  }

  const consumed = new Set()
  for (const d of doms) for (const k of d.keys) consumed.add(k)

  console.log('\n=== 键归类守护（防止以后又漏字段） ===')
  const allKeys = [...vals.keys()]
  const unclassified = allKeys.filter((k) => !consumed.has(k) && !(k in EXEMPT) && !(k in NON_TEXT)).sort()
  check(
    'meta.keys',
    '所有「字符串 / 字符串数组」键都已归类（文本域 / 短文本豁免 / 非文本）',
    unclassified.length === 0,
    unclassified.length ? `未分类：${unclassified.join(', ')}` : `${allKeys.length} 个键全部已归类`
  )

  console.log('\n=== 短文本豁免表反向校验（豁免键下不得出现超长样例） ===')
  const exemptHit = []
  for (const k of Object.keys(EXEMPT)) {
    const list = tableValues(k) || []
    let mc = 0
    let mt = 0
    let sample = ''
    for (const s of list) {
      const c = cjkCount(s)
      const t = maxNoSpaceToken(s)
      if (c > mc || (c === mc && t > mt)) {
        mc = c
        mt = t
        sample = s
      }
    }
    if (list.some((s) => qualifies(s))) exemptHit.push(`${k}（中文 ${mc}/无空格串 ${mt}「${sample.slice(0, 16)}…」）`)
  }
  check(
    'meta.exempt.reverse',
    '豁免键下没有达到阈值的值（有则说明该键其实是长文本，应改文本域）',
    exemptHit.length === 0,
    exemptHit.length ? `这些豁免键有超长值，改文本域或取消豁免：${exemptHit.join('；')}` : `${Object.keys(EXEMPT).length} 个豁免键均无超长值`
  )

  console.log('\n=== 短文本豁免表完整性（每条豁免必须写理由） ===')
  const noReason = Object.entries(EXEMPT)
    .filter(([, v]) => !v || !String(v).trim())
    .map(([k]) => k)
  check('meta.exempt', '短文本豁免表每条都有非空理由', noReason.length === 0, noReason.length ? `缺理由：${noReason.join(', ')}` : `${Object.keys(EXEMPT).length} 条豁免均有理由`)

  console.log('\n=== 非文本键表护栏（结构/标识键里不得藏中文长正文） ===')
  const nonTextReason = Object.entries(NON_TEXT)
    .filter(([, v]) => !v || !String(v).trim())
    .map(([k]) => k)
  check('meta.nontext', '非文本键表每条都有非空理由', nonTextReason.length === 0, nonTextReason.length ? `缺理由：${nonTextReason.join(', ')}` : `${Object.keys(NON_TEXT).length} 条非文本键均有理由`)
  const nonTextLong = []
  for (const k of Object.keys(NON_TEXT)) {
    const list = tableValues(k) || []
    const worst = list.reduce((m, s) => Math.max(m, cjkCount(s)), 0)
    if (worst >= QUALIFY_CJK) nonTextLong.push(`${k}（中文 ${worst}）`)
  }
  check(
    'meta.nontext.nolongtext',
    '非文本键下没有中文≥60 的长正文（否则应改文本域）',
    nonTextLong.length === 0,
    nonTextLong.length ? `这些非文本键藏了长正文：${nonTextLong.join('；')}` : '非文本键下均无中文长正文'
  )

  console.log(`\n结果：PASS ${pass} / FAIL ${fail}`)

  if (!BREAK) {
    process.exit(fail > 0 ? 1 : 0)
  }
  const want = BREAK_TARGETS[BREAK]
  if (!want) {
    console.log(`\n  --break=${BREAK} 不认识（可选：${Object.keys(BREAK_TARGETS).join(' / ')}）`)
    process.exit(1)
  }
  const red = new Set(results.filter((r) => !r.good).map((r) => r.id))
  const missing = want.filter((id) => !red.has(id))
  console.log(`\n  反向注入 ${BREAK}：目标文本域按要求应变红`)
  for (const id of want) console.log(`    ${red.has(id) ? 'RED  ' : 'GREEN'} ${id}`)
  if (missing.length === 0) {
    console.log('\n  反向通过：该红的都变红了')
    process.exit(0)
  }
  console.log(`\n  反向失败：这些目标没变色：${missing.join(', ')}`)
  process.exit(1)
}

process.on('exit', () => {
  try {
    if (BUNDLE) fs.unlinkSync(BUNDLE)
  } catch {
    /* ignore */
  }
})

main().catch((e) => {
  console.error('判据崩了：', e && e.stack ? e.stack : e)
  process.exitCode = 1
})
