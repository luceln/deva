import { app, ipcMain, type BrowserWindow } from 'electron'
import { existsSync, mkdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { writeFileAtomic } from './atomic-write'
import type { ConfigChangedEvent, ConfigSetResult } from '../../shared/config-protocol'
import type { MessageLevel } from '../../shared/remote-web-plus'
import { DEVA_HOME_DIRNAME } from '../../shared/brand'

/** 审批方式四档（#130，`antiHandroll.approval`）。与 `antiHandroll.level`（哪些门存在）正交。 */
export type ApprovalMode = 'manual' | 'assisted' | 'auto' | 'off'

/** 模型强度信任档（#130，`antiHandroll.modelTrust` 的值）：越弱扣信任分越多。 */
export type ModelTrustLevel = 'high' | 'mid' | 'low'

/**
 * `config.json` 的 `antiHandroll` 段形状（#130 扩充）。**只作文档与字段对照的单一声明**：
 * 配置本身是自由 JSON，读取端各自 try/catch 回落（见 `quality-guard.ts` 的 readGuardLevel /
 * readApprovalMode / readModelTrust）。新增字段改这里一处即可对照。
 */
export interface AntiHandrollConfig {
  /** 哪些门存在：`off` 全关 / `standard` 全开 / `strict` 加严。缺省 `off`（不拦）。 */
  level?: 'off' | 'standard' | 'strict'
  /** 审批方式（与 level 正交）：`manual` / `assisted`（默认）/ `auto` / `off`。缺省不得回落成 `off`。 */
  approval?: ApprovalMode
  /** 模型强度信任档：键 `providerId:modelId`，缺省 `mid`。 */
  modelTrust?: Record<string, ModelTrustLevel>
  /** 灰区评审模型引用 `providerId:modelId`（可选，灰区兜底用）。 */
  gatekeeperModel?: string
  /** 界面基线目录覆盖（按路径段匹配）。未配置时按工作区探测（#166）。 */
  baselineDirs?: string[]
  /** 核心目录段覆盖（命中即视为「动核心」，按路径段匹配）。未配置时按工作区探测（#166）。 */
  coreSegments?: string[]
}

/** 消息显示档位缺省值（精简）：没配置 / 值不认识时用它。 */
export const DEFAULT_MESSAGE_LEVEL: MessageLevel = 'brief'

/** 外部输入（config.json / IPC）→ 是否合法档位。 */
export function isMessageLevel(v: unknown): v is MessageLevel {
  return v === 'brief' || v === 'noTools' || v === 'noThink' || v === 'all'
}

/**
 * `config.json` 顶层 `display` 段（#137）：消息显示档位，一个电脑一个值、所有连接手机共用。
 * 与 `antiHandroll` 一样只作文档与字段对照的单一声明——配置是自由 JSON，读取端各自 try/catch 回落
 * （见 `remote/web/display.ts` 的 readDisplayLevel）。
 */
export interface DisplayConfig {
  /** 档位：精简 / 不显示工具调用 / 不展示思考 / 全部消息；缺省 `brief`。 */
  messageLevel?: MessageLevel
}

/**
 * `config.json` 顶层 `update` 段（#155 / #158 / #277）：检查更新的预览通道开关、更新源前缀与预置公共代理开关。
 * 只作文档与字段对照的单一声明——读取端是 `updater.ts` 的 `readAcceptPreview`（严格 `=== true` 才算开，
 * 缺省 / 非布尔都按关闭）、`readMirrorUrl`（先生成 https:// 再按 http(s) 校验，其余按未配置）与
 * `readUsePresetProxies`（严格 `=== true` 才开，缺省关闭）；写入口分别是 `updater.ts` 的 `setAcceptPreview` /
 * `setMirrorUrl` / `setPresetProxies`。
 */
export interface UpdateConfig {
  /** 接收预览版更新：开时检查更新把非 draft 的预览 Release 也算进候选（缺省关）。 */
  acceptPreview?: boolean
  /**
   * 更新源前缀（#158/#277，如 `https://120.46.60.188` 或旧的 `https://120.46.60.188/update`）：用户自己填，
   * 没有默认值；空串 / 缺省 = 不启用，完全只走 GitHub。填了之后与预置自建 feed 并发探测，谁有更高版本用谁，
   * 同版本按测速选最快；feed 全部读不通才回落 GitHub。
   */
  mirrorUrl?: string
  /**
   * 预置公共 GitHub 代理开关（#277，缺省关）：开了之后，GitHub 候选版本也去 `wget.la` / `gh-proxy.org` /
   * `gh-proxy.com` 三个公共代理测速，选最快的下；都不通仍是 GitHub 直连。公共代理能改它转发的 yml 与安装包
   * （安装包没有代码签名），所以必须用户显式打开。
   */
  usePresetProxies?: boolean
}

/**
 * `config.json` 顶层 `memberWakeReport` 段（#201）：「成员交差回流主智能体」的**全局默认**——
 * 也就是设置页那一项「新建会话默认是否回流」，出厂 `true`。改它只改默认值，不去改写已有会话各自的设置。
 * 与其它段一样，这里只作文档与字段对照的单一声明；读取端是 `member-wake-report.ts` 的
 * `readMemberWakeReportDefault`（严格 `=== false` 才算关），写入口是 `setMemberWakeReportDefault`。
 */
export interface MemberWakeReportConfig {
  /** 新建会话默认的「成员交差回流主智能体」；缺省 / 非布尔都按出厂 `true`（要关掉必须显式关）。 */
  default?: boolean
}

/**
 * `config.json` 顶层 `knowledge` 段（#106 / #144）：知识模块总开关与联网调研门配置。
 * 只作文档与字段对照的单一声明——读取端（`knowledge.ts` 的 `knowledgeEnabled`、
 * `network-research-gate.ts` 的 `readNetworkConfig`）各自 try/catch 回落。
 */
export interface KnowledgeConfig {
  /** 知识模块总开关；`false` 关闭全部 knowledge_* 检索与写入（缺省开）。 */
  enabled?: boolean
  /** 联网调研门（#144：默认自动联网、按回合预算、24h 缓存、全局速率兜底）。 */
  network?: {
    /** `false` 关闭自动联网（缺省开）。 */
    enabled?: boolean
    /** 每个用户回合最多几个调研任务（默认 3，硬上限 5）。 */
    perTurnTasks?: number
    /** 全局每小时最多几次调研任务（默认 30）。 */
    hourlyCap?: number
    /** 相同 / 近似查询缓存有效期，毫秒（默认 24 小时；0 = 不读缓存）。 */
    cacheTtlMs?: number
  }
}

/**
 * `config.json` 顶层 `promptExtras` 段（#213）：两个默认可选规范开关——「拆方法」「可观测性」。
 *
 * 只作文档与字段对照的单一声明：读取端是 `prompt-extras.ts` 的 `readPromptExtras`（严格 `=== true`
 * 才算开，缺省 / 非布尔 / null 一律按关）；写入端是设置页发来的 `config:set` 补丁，由本文件的
 * `mergePromptExtrasPatch` 与本段深合并后再落盘（保住同段另一个开关）；关着时两段规范一个字都不拼进
 * 系统提示词，开了每轮自动带上（`chat-prompts.ts` 三处入口同口径）。
 */
export interface PromptExtrasConfig {
  /** 「拆方法」：函数粒度信号、按业务动作拆、拆完证明行为没变（缺省关）。 */
  methodGranularity?: boolean
  /** 「可观测性」：先看现有 trace / 日志基建，按 traceId 反查调用链或做最小埋点（缺省关）。 */
  observabilityTracing?: boolean
}

/**
 * 应用配置存储（主进程）。
 * 非敏感的用户配置（主题 / 语言 / 服务商与模型 / 默认模型等）以**明文 JSON** 存于
 * `~/.deva-plus/config.json`，开发者可手改 / 备份 / 版本化（对标 ~/.claude）。
 * 根目录可用环境变量 `DEVA_HOME` 覆盖（便携安装 / 测试 / CI）。
 * **敏感信息（API 密钥）绝不进此文件**——见 services/secrets.ts（safeStorage 加密的 secrets.json）。
 * 详见 docs/architecture/security.md。
 */

let home = ''

/**
 * DevaPlus 配置根目录：DEVA_HOME 覆盖，否则 ~/.deva-plus。首次调用即确保目录存在。
 *
 * 目录名与上游的 ~/.deva 分开（DevaPlus 与 Deva 要能同时运行）：共用同一个目录会让两个独立进程同时写
 * config.json / _index.json，彼此覆盖，且没有锁拦着——比"跑 dev 看了眼数据"严重得多。
 * 不跟随 productName / app name 走，是刻意的：DEVA_HOME 与这里都是用户可预期的固定路径（文档、脚本、备份都引用它）。
 * 也不从 ~/.deva 搬任何东西过来：新装的 DevaPlus 就是全新安装的样子（预置服务商连接信息、零模型、零密钥），
 * 用户自己配置；把上游的用户资产搬过来属于"与上游同步"，是独立的功能，不该藏在启动路径里。
 */
export function getDevaHome(): string {
  if (home) return home
  const override = process.env.DEVA_HOME?.trim()
  home = override && override.length > 0 ? override : join(app.getPath('home'), DEVA_HOME_DIRNAME)
  try {
    if (!existsSync(home)) mkdirSync(home, { recursive: true })
  } catch {
    /* 目录创建失败：后续读写各自兜底，不阻断启动 */
  }
  return home
}

export function configPath(): string {
  return join(getDevaHome(), 'config.json')
}

let config: Record<string, unknown> = {}
let loaded = false

/**
 * 首次载入的结果，**只在 `ensureLoaded` 里记一次**。
 *
 * 为什么需要它：`ensureLoaded` 把「文件不存在」与「内容解析不了」折成同一个 `{}`——对绝大多数调用方
 * 这是对的（读不到就当没配过，别把启动搞崩）。但可用性判定**必须分清**：配置读坏时若当成「一个服务商都
 * 没有」，就会把全库会话判成 `missing`、体检拒绝所有发送，界面还说「模型不可用」，用户根本找不到真正
 * 原因（该去修 config.json）。这两态的差别只在错误发生的那一刻能看到，事后内存里只剩 `{}`，故必须当时记下。
 *
 * 值：
 *  - `ok`：读到了并且解析成对象；
 *  - `absent`：文件不存在（ENOENT）——真的没配过；
 *  - `corrupt`：文件在但读不出/解析不了（半截写入、手改坏、权限）——**不知道里面有什么**。
 */
export type ConfigLoadKind = 'ok' | 'absent' | 'corrupt'
let loadKind: ConfigLoadKind = 'ok'

/**
 * 内存态是否曾经与磁盘对齐过（载入成功，或本进程写盘成功过）。
 *
 * 用来区分「首次初始化」与「用户把配置文件删了」：两者 `readFileSync` 都是 ENOENT，但前者该写第一份，
 * 后者**不能**把用户主动删掉的配置静默复活（那等于撤销用户的操作）。
 */
let baselineEstablished = false

/** 同步载入（配置很小；同步读简化了首帧同步 IPC）。 */
function ensureLoaded(): void {
  if (loaded) return
  try {
    const raw = readFileSync(configPath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') {
      config = parsed as Record<string, unknown>
      loadKind = 'ok'
      baselineEstablished = true
    } else {
      // 解析成非对象（字符串 / 数字 / null）：内容不合约定，等同坏文件
      loadKind = 'corrupt'
    }
  } catch (e) {
    /*
     * 分两种，别一起折成 `{}`：
     *  - ENOENT → 真没配过，`absent`；
     *  - 其它（JSON 语法错、EACCES、EBUSY）→ **不知道里面有什么**，`corrupt`。
     */
    config = {}
    loadKind = (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'absent' : 'corrupt'
  }
  loaded = true
}

/**
 * 配置的载入状态（**只读、不触发重读**）。
 *
 * 给「读坏就放行」这类旁路判定用：它需要知道自己是「真没配过」还是「读不出来」，而 `getConfig()`
 * 两种都给 `{}`。不要为了这个去改 `ensureLoaded` 抛异常——那会把一次文件损坏泄漏成全局崩溃。
 */
export function getConfigLoadKind(): ConfigLoadKind {
  ensureLoaded()
  return loadKind
}

/**
 * 写盘前**重读磁盘**，把「此刻磁盘上真实是什么」与内存态对齐。返回能否继续写。
 *
 * 为什么不能只信内存 `loaded`：`ensureLoaded` 只在首次调用时读一次。文件被用户改坏 / 被别的进程改成
 * 不一致的内容之后，内存里仍是陈旧快照，照着它写回去就是**用旧内容覆盖新内容**，而且没有任何一方报错。
 *
 * 三种结论：
 *  - `ok`：读到了对象。配置内容**换成磁盘这份**（后续 merge 与 patch 都以它为基准），内存同步更新；
 *  - `corrupt`：文件在但读不出 / 解析不了——不知道里面有什么，**绝不写**；
 *  - `missing`：ENOENT。首次初始化允许写；已有过合法基线则是用户主动删除，**拒绝**（不复活）；
 *  - `unreadable`：非 ENOENT 的读取失败（EACCES / EBUSY / EPERM…），**绝不写**。
 *
 * 注意这里**不改** `loadKind` 的既有语义（那是启动时那一次载入的历史事实，可用性判定依赖它）；
 * 本函数只是写入路径的即时体检，结论装在返回值里。
 *
 * `changedKeys` 是「这次接管把哪些顶层键换掉了」（内存旧值 vs 磁盘新值，空数组 = 内容一样）。
 * 它必须往外传：接管之后内存已等于磁盘，`config-watch` 随后的文件事件 diff 为空、不会再广播——
 * 那些键的变动只能由调用方补发（见 `setConfigDetailed` 的 `announceAbsorbed`）。
 */
type RereadKind = 'ok' | 'corrupt' | 'missing' | 'unreadable'

function rereadForWrite(): { kind: RereadKind; detail?: string; changedKeys: string[] } {
  let raw: string
  try {
    raw = readFileSync(configPath(), 'utf8')
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      // 从来没有过基线 = 真的首次初始化；有过基线 = 用户主动删了，不能替他重建。
      return baselineEstablished
        ? { kind: 'missing', changedKeys: [] }
        : { kind: 'ok', changedKeys: [] }
    }
    return { kind: 'unreadable', detail: (e as Error)?.message ?? String(e), changedKeys: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (e) {
    return { kind: 'corrupt', detail: (e as Error)?.message ?? String(e), changedKeys: [] }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return { kind: 'corrupt', detail: 'config.json 顶层不是对象', changedKeys: [] }
  // 写回以磁盘为基准：别的进程 / 用户加进来的键必须留住。
  const next = parsed as Record<string, unknown>
  const changedKeys = topLevelDiffKeys(config, next)
  config = next
  loadKind = 'ok'
  baselineEstablished = true
  // 注意：这里**不**对齐 `lastWritten`。它是「本进程上次写下去的这份值」的历史记录，冲突判定靠它分辨
  // 「磁盘上这个值是不是我写的」；对齐成磁盘值就等于把这段历史抹掉，`cfgwrite/conflict` 会静默失效。
  // 渲染层跟上外部改动后的回写有另一个出口（见 `setConfigDetailed` 的「要写的值就等于磁盘值」）。
  return { kind: 'ok', changedKeys }
}

/**
 * 落盘。**返回是否成功**（以前静默吞掉异常，导致「报告说服务商都导入了，磁盘上一个字都没有」这种最坏的失效）。
 * 调用方按需检查：导入器必须检查（否则报成功而数据没落盘），其它内存态场景可以忽略。
 */
function persist(): boolean {
  try {
    // 原子写：写到一半崩溃不会留下半截 JSON——那样下次启动解析失败即回落空配置，服务商与模型全丢。
    writeFileAtomic(configPath(), JSON.stringify(config, null, 2))
    return true
  } catch (e) {
    console.warn('[config] 配置落盘失败：', (e as Error)?.message ?? e)
    return false
  }
}

/* ───────────── 导入期间的写入暂存（P0-2 竞态） ───────────── */

/**
 * 为什么要有这个：渲染层 `store/models.tsx` 在 providers / activeModelId / activeEffort 任一变化时**整段回写**
 * `models`；而「打开一个对话」就会把最近使用模型写进 activeModelId。导入要搬上百 MB、跑几十秒，用户这期间点开
 * 任何一个对话，就会用**导入前的旧快照**把刚并入的服务商整段覆盖掉——报告说成功，磁盘上却一个都没有。
 *
 * 做法：导入开始时 `beginConfigHold()`，此时渲染层的 `config:set` 补丁**排队不落盘**（主进程自己的 setConfig 不受
 * 影响，它才是权威写入方）；收尾时先释放队列应用用户这一轮的改动，再补一次「只补缺」的服务商合并把成果补回来。
 * 这样既不会丢掉用户的改动，也不会有任何一个时刻让陈旧快照压掉导入结果。
 */
let holdDepth = 0
const heldPatches: Array<Record<string, unknown>> = []

/** 开始暂存渲染层写入（可嵌套；配对调用 endConfigHold）。 */
export function beginConfigHold(): void {
  holdDepth++
}

/** 现在是否在暂存中（渲染层写入被排队）。 */
export function isConfigHeld(): boolean {
  return holdDepth > 0
}

/** 结束暂存并返回排队的补丁（调用方决定怎么应用）；队列清空。 */
export function endConfigHold(): Array<Record<string, unknown>> {
  if (holdDepth > 0) holdDepth--
  if (holdDepth > 0) return [] // 还有外层持有者，继续攒着
  const out = heldPatches.splice(0, heldPatches.length)
  return out
}

/**
 * 主进程内读取整份配置（只读快照）。
 * 供其它服务在进程内复用（如 git.ts 读 `git.path` 覆盖），避免各自重复读文件。
 */
export function getConfig(): Record<string, unknown> {
  ensureLoaded()
  return config
}

/**
 * 备份还原专用：让内存态**重新从磁盘载入**。
 *
 * 为什么必须有：`ensureLoaded()` 只在本进程首次调用时读一次盘。还原流程是直接往磁盘写
 * `config.json`，写完之后本进程的 `config` 还是还原前那份 —— 于是「还原了，但当前窗口里
 * 服务商/模型/角色全是旧的，重启才好」。
 *
 * 与 `rereadForWrite()` 的区别：那个是写路径的即时体检（顺带更新内存），且对「文件缺失」有
 * 「用户主动删除则不复活」的语义。这里是**用户明确要求**把磁盘上的那份接管过来，缺失也允许
 * （交给下次 `ensureLoaded` 建基线）。
 */
export function reloadConfigFromDisk(options?: {
  /**
   * 文件不存在时**保持内存态不动**。
   *
   * 给文件监听用：原子写是 tmp + rename，中间可能读到瞬时的 ENOENT。默认语义（清空）是给备份还原的
   * （还原包里没有配置就该承认没有），用在监听上却会把全库会话判成「模型不存在」。
   */
  keepOnMissing?: boolean
}): ReloadResult {
  try {
    const raw = readFileSync(configPath(), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'config.json 顶层不是对象' }
    }
    /*
     * 只回报「哪些顶层键的值真的变了」，供调用方决定要不要广播。
     *
     * 为什么不能一律广播：渲染层 `store/models.tsx` 在 providers 变化时整段回写 `models`，
     * 每次写盘都会再触发一次文件事件。只有「内容确实不同」才值得惊动渲染层，
     * 否则一次纯读取也会被当成外部改动，进而写盘、再触发，转成自激循环。
     */
    const before = config
    const next = parsed as Record<string, unknown>
    const changedKeys = topLevelDiffKeys(before, next)
    config = next
    loadKind = 'ok'
    baselineEstablished = true
    loaded = true
    /*
     * 写入基线跟着磁盘一起走。
     *
     * `lastWritten` 记的是「本进程上次写成功后这些键的值」，`setConfigDetailed` 拿它判「磁盘是否被外部改过」。
     * 外部改动被接管后若不同步更新基线，下一次渲染层回写必然对不上旧基线，被判成
     * `config-changed-externally` 并整次取消——而渲染层只 console.warn，用户那次编辑就静默丢了。
     * 这里按新内容重置，等于承认「这份就是现在的共同基线」。
     */
    alignLastWritten(changedKeys)
    return { ok: true, changedKeys }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      if (options?.keepOnMissing) {
        // 瞬时的「文件不在了」：可能是原子写的 rename 还没落定，也可能磁盘被临时占用。
        // 不接管，下一轮事件再来；真被用户删掉了，重启后的首次载入会如实记 absent。
        return { ok: false, reason: 'config.json 暂时读不到' }
      }
      // 还原包里没有 config.json（不该发生，但真发生了也不能留着一份旧内存态）
      const changedKeys = Object.keys(config)
      config = {}
      loadKind = 'absent'
      loaded = true
      return { ok: true, changedKeys }
    }
    return { ok: false, reason: `重读配置失败：${(e as Error)?.message ?? e}` }
  }
}

/** `reloadConfigFromDisk` 的结论。`changedKeys` 为真的变了的顶层键（内容相同 = 空数组）。 */
export type ReloadResult = { ok: true; changedKeys: string[] } | { ok: false; reason: string }

/** 逐顶层键深比较，返回值不同的键。用 JSON 序列化比，因为配置内容本来就只允许 JSON 数据。 */
function topLevelDiffKeys(
  before: Record<string, unknown>,
  after: Record<string, unknown>
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed: string[] = []
  for (const key of keys) {
    const a = hasOwn(before, key) ? before[key] : undefined
    const b = hasOwn(after, key) ? after[key] : undefined
    if (JSON.stringify(a) !== JSON.stringify(b)) changed.push(key)
  }
  return changed
}

/**
 * 把渲染层的一条 `config:set` 补丁里的 `models` 段**合并**到当前内存态上（纯函数，不写盘）。
 *
 * ## 为什么需要它（2-B 的核心）
 *
 * 渲染层 `store/models.tsx` 每次 providers / activeModelId / activeEffort 变化都**整段回写** `models`。它手里
 * 是「自己加载那一刻」的快照，而主进程可能已经在这之后改过 models（导入并入服务商、别的窗口改了配置）。原先
 * `setConfig` 是**替换**语义，于是陈旧快照一回写就把那些改动整段抹掉。只靠「导入期间排队 + 收尾补回」只能缩窗口
 * ——收尾后到渲染层重载完成之间仍有几十毫秒，那段时间的陈旧回写照样抹得掉。
 *
 * 改为合并语义后，**不变量**变成：渲染层删不掉它没见过的 provider。不管快照多旧、回声多晚，主进程里那些
 * provider 都还在。这是根治，不是再缩一次窗口。
 *
 * ## 合并规则
 *
 *  - `patch.models` 为 `undefined` → 原样返回（尊重 `setConfig` 的「undefined 删键」协议）
 *  - `providers`：以**磁盘（当前内存态）**为基准，`removedProviders` 里点名的删掉；同 id 的用 incoming 那份覆盖
 *    （用户改过的 host / 模型列表要生效）；incoming 里有、磁盘没有的追加（用户新增的）。
 *    → 磁盘有而 incoming 没有的，**保留**（这正是「渲染层删不掉它没见过的」）。
 *  - 同 id provider 的 `models` 数组**逐条合并**（见 `mergeProviderModels`）：以 incoming 顺序为准，
 *    磁盘上有、incoming 里没有、且没在 `removedModels` 里声明的条目，**追加到末尾**。
 *    这是为了让 magpie 这类外部写入新增的模型不被陈旧快照抹掉；
 *    而用户自己删的模型由 `removedModels` 显式声明，所以删得掉。
 *  - 其余字段（`activeModelId` / `activeEffort` / 将来新增的兄弟字段）：**incoming 胜**。这些是单值选择，
 *    用户点了就是用户的意思，没有「合并」可言。
 *
 * ## 为什么删要靠 `removedProviders` / `removedModels` 显式声明
 *
 * 合并语义下「incoming 里没有」不再等于「用户删了」（也可能只是快照旧，或者外部刚写进来的）。
 * 渲染层必须显式列出本轮主动删掉的东西，删才生效——所以这两个键不是可选优化，是这个语义的必要条件。
 *
 * ## `removedModels` 的形状
 *
 * `Record<providerId, modelId[]>`，键值分开而不是拼 `pid:mid`：**模型 id 允许含冒号**
 * （magpie-agent 那批写入失败就是模型 id 带冒号引起的），拼成一个字符串就没法可靠拆回来。
 */
/**
 * 只读地拿一份「磁盘上现在是什么」用于**合并基准**，不改模块内存态。
 *
 * `mergeModelsPatch` 是纯函数（不写盘），但它的「磁盘基准」不能再用内存快照：渲染层整段回写来的补丁要跟
 * **磁盘当前**的 providers 合并，否则主进程刚并入的服务商会被陈旧快照抹掉，而内存态也已过时的话连判据都没有。
 * 读不出来 / 不存在时退回内存态（与既有行为一致：那种情况本来就该由 setConfigDetailed 拒绝写入）。
 */
function peekConfigForMerge(): Record<string, unknown> {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    /* 读不出 / 解析不了 → 退回内存态 */
  }
  ensureLoaded()
  return config
}

/**
 * 把补丁里的 `removedModels` 读成 `providerId → 已删 modelId 集合`。
 *
 * 形状不对的一律当「没声明」（宁可保守地保留，也不要因为一次脏补丁把模型删光）：
 * 不是对象、值不是数组、元素不是字符串，都跳过。
 */
function asRemovedModels(raw: unknown): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [pid, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(ids)) continue
    const set = new Set(ids.filter((x): x is string => typeof x === 'string'))
    if (set.size > 0) out.set(pid, set)
  }
  return out
}

/**
 * 合并同一个 provider 的 `models` 数组：incoming 顺序为准，磁盘独有的条目追加到末尾。
 *
 * - `removed` 里声明的（用户本轮主动删的）不追加——否则用户删不掉模型；
 * - 只追加**有字符串 id** 的磁盘条目。没有 id 的模型不可寻址（选不中、启用不了），
 *   而且按「磁盘有就追加」会在每次回写里重复累积一份，所以不在这里搬运这类脏数据；
 * - incoming 的 `models` / 磁盘的 `models` 任一方不是数组时不做合并，原样用 incoming
 *   （形状都不对，没有可靠的合并依据）。
 *
 * 追加位置统一在**末尾**：外部写入（magpie）新增的条目本来就在数组尾部，与渲染层 `addModels` 的追加语义一致。
 */
function mergeProviderModels(
  incomingProvider: { id?: unknown },
  diskProvider: { id?: unknown },
  removed: Set<string> | undefined
): Record<string, unknown> {
  const base = incomingProvider as Record<string, unknown>
  const inModels = base.models
  const diskModels = (diskProvider as { models?: unknown }).models
  if (!Array.isArray(inModels) || !Array.isArray(diskModels)) return base

  const have = new Set<string>()
  for (const m of inModels) {
    const id = (m as { id?: unknown } | null)?.id
    if (typeof id === 'string') have.add(id)
  }

  const extra: unknown[] = []
  for (const m of diskModels) {
    const id = (m as { id?: unknown } | null)?.id
    if (typeof id !== 'string') continue
    if (have.has(id)) continue
    if (removed?.has(id)) continue
    extra.push(m)
  }
  if (extra.length === 0) return base
  return { ...base, models: [...inModels, ...extra] }
}

export function mergeModelsPatch(patch: Record<string, unknown>): Record<string, unknown> {
  if (!patch || typeof patch !== 'object') return patch
  const incoming = patch.models as Record<string, unknown> | undefined
  if (incoming === undefined) return patch // undefined = 删键，原样交给 setConfig
  if (!incoming || typeof incoming !== 'object') return patch

  const diskCfg = peekConfigForMerge()
  const disk = (diskCfg.models && typeof diskCfg.models === 'object' ? diskCfg.models : {}) as { providers?: unknown }
  const diskProviders = Array.isArray(disk.providers) ? (disk.providers as Array<{ id?: unknown }>) : []
  const inProviders = Array.isArray((incoming as { providers?: unknown }).providers)
    ? ((incoming as { providers?: unknown }).providers as Array<{ id?: unknown }>)
    : []
  const removedRaw = patch.removedProviders
  const removed = new Set(
    Array.isArray(removedRaw) ? removedRaw.filter((x): x is string => typeof x === 'string') : []
  )
  const removedModels = asRemovedModels(patch.removedModels)

  const inById = new Map<string, { id?: unknown }>()
  for (const p of inProviders) if (typeof p?.id === 'string') inById.set(p.id, p)

  const merged: Array<{ id?: unknown }> = []
  const seen = new Set<string>()
  for (const p of diskProviders) {
    const id = typeof p?.id === 'string' ? p.id : ''
    if (!id) {
      // 没有 id 的脏数据：没有合并依据，按 incoming 原样带过（不在这里做数据清洗，那不是本函数的职责）
      merged.push(p)
      continue
    }
    if (removed.has(id)) continue // 用户本轮主动删的：不复活
    const fromIncoming = inById.get(id)
    // 同 id 用 incoming 覆盖，但 models 数组逐条合并（外部新增的模型要留住，用户删的靠 removedModels 声明）
    merged.push(fromIncoming ? mergeProviderModels(fromIncoming, p, removedModels.get(id)) : p)
    seen.add(id)
  }
  for (const p of inProviders) {
    const id = typeof p?.id === 'string' ? p.id : ''
    if (id && seen.has(id)) continue
    if (id && removed.has(id)) continue // 既说要删又传上来（快照回声）：以删为准
    merged.push(p) // 磁盘没有的新 provider
  }

  /*
   * ⚠️ `removedProviders` / `removedModels` 是**内部簿记键**，不能留在返回值里。
   *
   * `setConfig` 是逐键浅合并：留在里面就会被写进用户的 config.json，而且**永远不会自己消失**
   * ——删键的条件是「值为 undefined」，而渲染层清空后是「不再传这个键」，不是传 undefined。
   * 用户手改 config.json 时会看到一个无文档解释的数组 / 对象。
   */
  const { removedProviders: _dropProviders, removedModels: _dropModels, ...rest } = patch
  return { ...rest, models: { ...incoming, providers: merged } }
}

/**
 * 把补丁里的 `antiHandroll` 段**深合并**（一层：对象的键合并，值整体替换）到磁盘上的 `antiHandroll` 上。
 *
 * 为什么需要：`setConfig` 顶层是**替换**语义，设置页写 `{antiHandroll:{level}}` 会把这个对象整个换掉，
 * 把兄弟键（`approval` / `modelTrust` / `gatekeeperModel` / `baselineDirs`）一起抹掉——用户只改了一档，
 * 却静默清掉了其它设置（而且不可逆）。这里对 `antiHandroll` 这一个对象做键级合并，与 `models` 段的
 * 特殊处理同一套思路（见 `mergeModelsPatch`）。`modelTrust` 是「键 → 档」的映射表，整值替换由调用方负责
 * （设置页一次性提交完整表），这里不做二级合并。
 */
export function mergeAntiHandrollPatch(patch: Record<string, unknown>): Record<string, unknown> {
  if (!patch || typeof patch !== 'object') return patch
  if (!Object.prototype.hasOwnProperty.call(patch, 'antiHandroll')) return patch
  const inc = patch.antiHandroll
  if (inc === undefined) return patch // undefined = 删键，原样交给 setConfig
  if (!inc || typeof inc !== 'object' || Array.isArray(inc)) return patch
  const diskCfg = peekConfigForMerge()
  const diskRaw = diskCfg.antiHandroll
  const disk = diskRaw && typeof diskRaw === 'object' && !Array.isArray(diskRaw) ? (diskRaw as Record<string, unknown>) : {}
  return { ...patch, antiHandroll: { ...disk, ...(inc as Record<string, unknown>) } }
}

/**
 * 把补丁里的 `knowledge` 段**深合并**到磁盘上的 `knowledge` 上（`network` 再合并一层）。
 *
 * 与 `mergeAntiHandrollPatch` 同一个理由：`setConfig` 顶层是替换语义，设置页只写
 * `{knowledge:{network:{enabled:false}}}` 会把这个对象整个换掉，把 `knowledge.enabled` 等兄弟键一起抹掉。
 */
export function mergeKnowledgePatch(patch: Record<string, unknown>): Record<string, unknown> {
  if (!patch || typeof patch !== 'object') return patch
  if (!Object.prototype.hasOwnProperty.call(patch, 'knowledge')) return patch
  const inc = patch.knowledge
  if (inc === undefined) return patch
  if (!inc || typeof inc !== 'object' || Array.isArray(inc)) return patch
  const diskRaw = peekConfigForMerge().knowledge
  const disk = diskRaw && typeof diskRaw === 'object' && !Array.isArray(diskRaw) ? (diskRaw as Record<string, unknown>) : {}
  const incObj = inc as Record<string, unknown>
  const diskNet =
    disk.network && typeof disk.network === 'object' && !Array.isArray(disk.network)
      ? (disk.network as Record<string, unknown>)
      : {}
  const incNet =
    incObj.network && typeof incObj.network === 'object' && !Array.isArray(incObj.network)
      ? (incObj.network as Record<string, unknown>)
      : null
  const merged: Record<string, unknown> = { ...disk, ...incObj }
  if (incNet) merged.network = { ...diskNet, ...incNet }
  return { ...patch, knowledge: merged }
}

/**
 * 把补丁里的 `promptExtras` 段**深合并**（一层：键合并，值整体替换）到磁盘上的 `promptExtras` 上。
 *
 * 与 `mergeAntiHandrollPatch` / `mergeKnowledgePatch` 同一个理由：`setConfig` 顶层是替换语义，设置页
 * 只写 `{promptExtras:{methodGranularity:true}}` 会把这个对象整个换掉，把同段的 `observabilityTracing`
 * 一起抹掉——用户只开了「拆方法」一个开关，另一格却静默关掉了（而且看起来像随机回弹）。
 */
export function mergePromptExtrasPatch(patch: Record<string, unknown>): Record<string, unknown> {
  if (!patch || typeof patch !== 'object') return patch
  if (!Object.prototype.hasOwnProperty.call(patch, 'promptExtras')) return patch
  const inc = patch.promptExtras
  if (inc === undefined) return patch // undefined = 删键，原样交给 setConfig
  if (!inc || typeof inc !== 'object' || Array.isArray(inc)) return patch
  const diskRaw = peekConfigForMerge().promptExtras
  const disk = diskRaw && typeof diskRaw === 'object' && !Array.isArray(diskRaw) ? (diskRaw as Record<string, unknown>) : {}
  return { ...patch, promptExtras: { ...disk, ...(inc as Record<string, unknown>) } }
}

/** 一条排队补丁的应用结果（裸下标，由调用方包成自己的失败类型——config 层不 import 导入协议）。 */
export interface HeldPatchOutcome {
  /** 应用失败的补丁下标（落盘失败）。 */
  failures: Array<{ index: number }>
  /**
   * 这一批补丁里是否有任一条**自身带 `models` 键**。判据严格是「键存在」，不是「合并后内容变了」：
   * 导入器用它决定收尾要不要跑一次 `mergeProviders` 把 activeModelId 之类恢复回来——陈旧快照把它写成 null、
   * provider 列表零变化时，「有变化」会判 false → 不补回 → activeModelId 悄悄保持 null。判「键存在」才稳。
   */
  touchedModels: boolean
  /** 这批补丁里用户显式声明删除的 provider id（合并 + 免疫复活两处共用同一集合）。 */
  removedIds: Set<string>
}

/**
 * 把导入期间排队的渲染层补丁**合并**应用回内存态 + 磁盘。
 *
 * 与 `setConfig` 的分工：`setConfig` 是替换语义（主进程内部写入，如 `mergeProviders` 写完整合并结果——若在这里再
 * 被「保留未知 id」过滤一遍，用户删掉的服务商会在下次导入时复活）；本函数是**合并**语义（渲染层快照写回）。
 */
export function applyHeldPatches(held: Array<Record<string, unknown>>): HeldPatchOutcome {
  const failures: Array<{ index: number }> = []
  let touchedModels = false
  const removedIds = new Set<string>()
  for (const [index, patch] of held.entries()) {
    if (!patch || typeof patch !== 'object') continue
    if (Object.prototype.hasOwnProperty.call(patch, 'models')) touchedModels = true
    const r = patch.removedProviders
    if (Array.isArray(r)) for (const id of r) if (typeof id === 'string') removedIds.add(id)
    if (!setConfig(mergePromptExtrasPatch(mergeKnowledgePatch(mergeAntiHandrollPatch(mergeModelsPatch(patch)))))) failures.push({ index })
  }
  return { failures, touchedModels, removedIds }
}

/**
 * 写配置的详细结果。`ok:false` 时 `code` 说明是**哪一类**失败——调用方大多忽略返回值，但
 * 「磁盘读不出」「被外部改过」与「写盘失败」对用户要做的事完全不同，不能压成同一个 false。
 */
export interface ConfigWriteResult {
  ok: boolean
  /**
   * - `config-unreadable`：磁盘上的 config.json 此刻读不出来（半截 JSON / 被占用 / 权限）；
   * - `config-changed-externally`：本次 patch 要覆盖的键在磁盘上已被改过，或文件被外部删除；
   * - `config-write-failed`：读得到、也没冲突，但写盘失败（磁盘满、被占）。
   */
  code?: 'config-unreadable' | 'config-changed-externally' | 'config-write-failed'
  detail?: string
}

/**
 * 写配置的完整实现。`setConfig` 是它的布尔投影（保留既有调用方）。
 *
 * ## 为什么写前必须重读磁盘
 *
 * `ensureLoaded` 只在首次调用时读一次，`config` 是那一刻的快照。文件被用户手改坏、或被别的进程改成别的
 * 内容之后，照内存写回去就是**用旧内容覆盖新内容**。更糟的是载入态那一份：`ensureLoaded` 把「内容坏」
 * 折成 `{}`，于是同一轮里 MCP 启用 / 角色启用会写出「空配置 + 这次补丁」——用户其余所有键（主题、模型、
 * 服务商）一次性消失，而调用方（`mcp-config.ts` / `personas.ts` / `skills.ts` …）**都不检查返回值**。
 *
 * 所以这里的顺序是：**先重读** → 判能不能写 → 再合并与落盘。
 *
 * ## 为什么冲突要整次失败，而不是「磁盘优先、静默忽略本次」
 *
 * 调用方忽略返回值，失败必须整体、可观察。若只跳过冲突的那个键、把其余键写下去，上层状态与磁盘就再次
 * 不一致（它以为全写好了），而界面上没有任何提示。整次失败时内存态也保持不动，与磁盘维持同一份已知状态。
 *
 * 回滚只针对**本次 `patch` 覆盖到的键**：记下旧值（含「本来没有这个键」）再整体恢复，不影响并发的其它键写入。
 *
 * ⚠️ **这里是替换语义，不做 models 合并**（合并只在 `config:set` / `applyHeldPatches` 那条「渲染层快照写回」
 * 路径上）。`mergeProviders` 写的是自己算好的完整合并结果，若再被「保留未知 id」过滤一遍，用户删掉的服务商
 * 就会在下次导入时复活。见 `mergeModelsPatch` 的说明。
 *
 * ⚠️ **这里刻意不广播 config:changed**。渲染层 `store/models.tsx` 有「providers 一变就 config:set」的回写 effect，
 * 若每次写盘都广播，就会形成「广播 → 渲染层重载 → 回写 → 广播」的刷新循环（打字卡顿、磁盘狂写）。
 * 需要通知渲染层的场景只有「外部批量改动」（导入），由调用方在改完后显式调 `publishConfigChanged`。
 */
export function setConfigDetailed(patch: Record<string, unknown>): ConfigWriteResult {
  ensureLoaded()
  if (!patch || typeof patch !== 'object') return { ok: true }

  const fresh = rereadForWrite()
  if (fresh.kind === 'corrupt' || fresh.kind === 'unreadable') {
    // 不知道磁盘上有什么：一个字节都不写，内存也保持原样（下一个调用方看到的是同一份「未知」）。
    console.warn('[config] config.json 读不出来，拒绝写入：', fresh.detail ?? fresh.kind)
    return { ok: false, code: 'config-unreadable', detail: fresh.detail }
  }
  if (fresh.kind === 'missing') {
    // 曾经有过合法基线，现在没了：用户主动删的，不能替他重建。
    console.warn('[config] config.json 已被外部删除，拒绝重建')
    return { ok: false, code: 'config-changed-externally', detail: 'config.json 已被删除' }
  }

  /*
   * 这次重读可能已经**静默接管**了磁盘上的外部改动（见 `rereadForWrite` 里的 `config = next`）。
   * 接管之后内存已等于磁盘，`config-watch` 随后收到文件事件时 diff 为空、不会再广播——那些键的变动
   * 就只剩这里有机会报出去（否则用户在 magpie 里勾完模型，当前会话的模型列表一直不动）。
   *
   * 只报「不是本次 patch 要写的」键：patch 里的键由本次写入决定，渲染层发起方本来就知道。
   */
  const externalKeys = fresh.changedKeys.filter((k) => !Object.prototype.hasOwnProperty.call(patch, k))

  /**
   * 补发本次「被静默接管」的变动。
   *
   * **为什么放在写盘之后**：渲染层 `store/models.tsx` 收到 `models` 就重跑载入，`providers` 一变又整段
   * 回写 `config:set`。若在写盘之前广播，回写会叠在本次写入之上，形成「广播 → 回写 → 写盘 → 广播」的
   * 自激（见 `setConfig` 上方的告警）。放到写盘之后、且 `lastWritten` 已对齐新内容，回写那一次重读的
   * diff 必然为空、不会再广播，循环起不来。
   */
  const announceAbsorbed = (): void => {
    if (externalKeys.length > 0) publishConfigChanged({ keys: externalKeys, source: 'external' })
  }

  /*
   * 冲突判定：patch 要覆盖的键，若**磁盘上的值既不是我上次写下去的那份、又和这次要写的值不一样**，
   * 说明有第三方在我不知道的时候改过它，整次取消。
   *
   * 两个比较缺一不可：
   *  - 比 `lastWritten`：分辨「磁盘上这个值是不是我写的」。只有本进程写过的键才谈得上「被别人改过」；
   *    从没写过的键，内存态可能只是没跟上磁盘（`ensureLoaded` 只在首次读盘、`seed` 之后换目录的判据场景），
   *    拿内存与磁盘的差集当证据会把这种情况误判成冲突（实测把导入的 provider 写入整批取消掉了）。
   *  - 比「这次要写的值」：外部改完之后渲染层已经重载跟上，这次回写的内容与磁盘一致，覆盖不会丢任何东西，
   *    不该拦。这条与 `mergeModelsPatch` 的合并语义一起，构成「外部改动 + 回写」不互相打架的闭环。
   *
   * 撞上了就整次取消而不是局部跳过：调用方的 patch 是一组有内在一致性的值（例如 `mcp` 整段），
   * 只写其中一半会让磁盘停在不可能的中间状态。
   */
  for (const key of Object.keys(patch)) {
    const seen = lastWritten.get(key)
    if (!seen) continue // 本进程从没写过这个键：没有「被外部改过」可言，磁盘内容就是权威
    const diskValue = Object.prototype.hasOwnProperty.call(config, key) ? config[key] : undefined
    const diskJson = JSON.stringify(diskValue)
    if (diskJson === JSON.stringify(seen.value)) continue // 磁盘还是我上次写的那份
    if (diskJson === JSON.stringify(patch[key])) continue // 这次要写的正是磁盘上的值，覆盖是空操作
    console.warn(`[config] ${key} 在磁盘上已被外部改动，整次写入取消`)
    return { ok: false, code: 'config-changed-externally', detail: key }
  }

  /*
   * 记旧值，键不存在时用 `undefined` 表示「本来没有」。
   *
   * ⚠️ 必须**深拷贝**：调用方（`writeEnabled` / `writeRolesMap`）是先 `enabledMap()` 拿到内存里的
   * **同一个对象引用**、改完再交给这里，浅存引用等于存的就是改后的状态，回滚等于没回滚。
   * 实测踩过：IPC 已如实返回 false，而 `isEnabled` 仍读回 true。
   */
  const before = new Map<string, unknown>()
  for (const k of Object.keys(patch)) {
    before.set(k, Object.prototype.hasOwnProperty.call(config, k) ? structuredClone(config[k]) : undefined)
  }
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete config[k]
    else config[k] = v
  }
  if (persist()) {
    for (const k of Object.keys(patch)) {
      lastWritten.set(k, { value: structuredClone(hasOwn(config, k) ? config[k] : undefined) })
    }
    baselineEstablished = true
    announceAbsorbed()
    publishConfigWritten()
    return { ok: true }
  }
  // 写盘失败：把内存恢复成写之前的样貌，让「内存态」与「磁盘」一致（见上方说明）
  for (const [k, v] of before) {
    if (v === undefined) delete config[k]
    else config[k] = v
  }
  return { ok: false, code: 'config-write-failed' }
}

function hasOwn(o: Record<string, unknown>, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k)
}

/** 本进程上次成功写盘时，各键写下去的值（冲突判定的基线）。 */
const lastWritten = new Map<string, { value: unknown }>()

/**
 * 把 `lastWritten` 里这几个键的基线对齐到当前 `config`。
 *
 * 只给 `reloadConfigFromDisk` 用：监听把外部改动收下（内存已换成磁盘那份）之后，基线也必须承认
 * 「这份就是现在的共同基线」，否则渲染层随后的回写会拿磁盘新值去比旧基线，被判成「被外部改过」整次取消。
 *
 * `rereadForWrite` **不能**调它：那里是写盘前的即时体检，基线就是「我上次写的是这份」的历史证据，
 * 对齐掉冲突判定就失效了（见该函数里的说明）。
 */
function alignLastWritten(keys: string[]): void {
  for (const key of keys) {
    lastWritten.set(key, { value: structuredClone(hasOwn(config, key) ? config[key] : undefined) })
  }
}

/**
 * 诊断快照：当前配置的顶层键，以及其中哪些键的值与 `lastWritten` 基线一致。
 *
 * 只给 `config-watch` 的「有事件但不广播」分支用。那条分支正是外部改动静默消失的位置，
 * 没有这行痕迹，主进程侧完全看不出「读到了、为什么没发」。
 */
export function configWriteDiagnostics(): { keys: string[]; baselined: string[] } {
  const keys = Object.keys(config)
  const baselined = keys.filter((k) => {
    const seen = lastWritten.get(k)
    return seen ? JSON.stringify(seen.value) === JSON.stringify(config[k]) : false
  })
  return { keys, baselined }
}

/** 布尔投影：既有调用方只看成功与否。 */
export function setConfig(patch: Record<string, unknown>): boolean {
  return setConfigDetailed(patch).ok
}

/* ───────────── 配置变更广播 ───────────── */

type ConfigChangedListener = (p: ConfigChangedEvent) => void
const changedListeners = new Set<ConfigChangedListener>()

/**
 * 通知渲染层「配置被外部改动了」，由 registerConfigIpc 订阅后转发成 `config:changed`。
 * 订阅者回调里抛错不能打断发布方（导入正在收尾），故逐个 try/catch 隔离。
 */
export function publishConfigChanged(p: ConfigChangedEvent): void {
  for (const l of changedListeners) {
    try {
      l(p)
    } catch (e) {
      console.warn('[config] config:changed 订阅者异常：', (e as Error)?.message ?? e)
    }
  }
}

export function onConfigChanged(listener: ConfigChangedListener): () => void {
  changedListeners.add(listener)
  return () => changedListeners.delete(listener)
}

/* ───────────── 本进程写盘通知（只给主进程内部订阅者） ───────────── */

type ConfigWrittenListener = () => void
const writtenListeners = new Set<ConfigWrittenListener>()

/**
 * 本进程写盘成功后的回调（**不进 `config:changed`、不转发渲染层**）。
 *
 * 为什么不复用 `publishConfigChanged`：那条会发 `config:changed` 给渲染层，而渲染层 models store 收到
 * `models` 就重载并整段回写 `config:set`，每次写盘都广播会形成「广播 → 回写 → 写盘 → 广播」的自激
 * （见 setConfig 的说明）。这里只给主进程内部的只读订阅者（手机端 plus_models 增量下发），它只读不写。
 *
 * 覆盖的是「本进程 config:set 写盘」这条没有别的信号的路径：写盘时 `setConfigDetailed` 已经把内存与
 * `lastWritten` 对齐，`config-watch` 随后收到的文件事件 diff 为空、不广播，不接这个钩子手机端就看不到
 * 电脑端改的模型设置。
 */
export function onConfigWritten(listener: ConfigWrittenListener): () => void {
  writtenListeners.add(listener)
  return () => writtenListeners.delete(listener)
}

function publishConfigWritten(): void {
  for (const l of writtenListeners) {
    try {
      l()
    } catch (e) {
      console.warn('[config] 写盘订阅者异常：', (e as Error)?.message ?? e)
    }
  }
}

export function registerConfigIpc(getWindow: () => BrowserWindow | null): void {
  ensureLoaded()

  // 外部批量改动（导入）后转发给渲染层：渲染层据此重载模型/角色列表，不必重启或切页。
  // 只由显式 publishConfigChanged 触发；config:set 回写不广播，故不会自激（见 setConfig 的说明）。
  onConfigChanged((p) => {
    const win = getWindow()
    if (win && !win.isDestroyed()) win.webContents.send('config:changed', p)
  })

  // 同步读取整份配置：供渲染层首帧读取主题/语言，避免闪烁（FOUC）。
  ipcMain.on('config:get-sync', (evt) => {
    ensureLoaded()
    evt.returnValue = config
  })

  // 异步读取整份配置。
  ipcMain.handle('config:get', () => {
    ensureLoaded()
    return config
  })

  // 顶层浅合并补丁：值为 undefined 时删除该键。
  // `models` 段特殊处理——**合并**而非替换（见 mergeModelsPatch：渲染层整段回写的是它加载时的快照，
  // 替换语义下陈旧快照会抹掉主进程后来并入的服务商）。其它键保持原样的顶层浅合并。
  //
  // 导入期间（isConfigHeld）仍然只排队不落盘：排队的是**原始 patch**，合并在 drain（applyHeldPatches）时做——
  // 那时的磁盘状态才是对的，此刻合并会用到中途状态。
  ipcMain.handle('config:set', (_e, patch: Record<string, unknown>): ConfigSetResult => {
    if (isConfigHeld()) {
      if (patch && typeof patch === 'object') heldPatches.push(patch)
      return { ok: true, queued: true }
    }
    const ok = setConfig(mergePromptExtrasPatch(mergeKnowledgePatch(mergeAntiHandrollPatch(mergeModelsPatch(patch)))))
    return { ok, ...(ok ? {} : { error: 'config-write-failed' }) }
  })
}
