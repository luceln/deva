/**
 * 测试命令质量门（#58）：执行卡上的 `testCommand`，判定是否通过 / 过期。
 *
 * ## 边界（已澄清，不可改）
 *  - 命令只由 AI 设置（`board_set_test_command`）；界面只读展示，没有人工编辑 / 人工写结果的入口。
 *  - 拦截点只有两处：`board_link_commit` 挂提交前、结项前（`closeoutGate` / `closeoutCard`）。
 *  - 未配命令直接放行；旧卡缺省即未配，不迁移、不自动配。
 *  - 测试门失败不能强推：没有 force 豁免，人类也只能修到测试通过。
 *  - 只认退出码 0 为通过；未执行 / 超时 / 跳过都不算通过；stdout/stderr 截尾部回灌。
 *
 * ## 自动执行
 *  挂提交 / 结项前由本模块 `ensureTestCheck` 自动跑一次；若卡上已有「命令相同 + HEAD 相同 +
 *  退出码 0」的未过期结果则直接复用，不重复跑。执行用异步 `spawn`，不阻塞主进程事件循环。
 *
 * ## 工作目录与安全性
 *  工作目录取卡片所属看板项目（`BoardProject.root`）；没有绑定目录 / 目录不存在时给出明确拒绝原因，
 *  不猜、不退回随便某个目录。命令字符串只做「可执行文件 + 参数」拆分，不经过 shell；不支持管道 /
 *  重定向 / `&&` / `;`。Windows 上 `.cmd` / `.bat`（如 `npm`）必须经 `cmd.exe /d /s /c` 启动，
 *  这条路径对参数做严格拒绝（含 `" % & | < > ^ !` 的 token 一律拒绝），其余（`node` 等 `.exe`）
 *  直接 spawn。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { delimiter, extname, isAbsolute, join, resolve as resolvePath } from 'node:path'
import type {
  BoardCard,
  BoardCardCheck,
  BoardTestGateState,
  BoardWriteResult
} from '../../shared/board-protocol'
import {
  evaluateTestGate,
  type CloseoutItemGap,
  type TestGateVerdict
} from './board-gates'
import { noCardContent } from './board-nocard'
import {
  DEFAULT_PROJECT_ID,
  ensureLoaded,
  getCard,
  isClosed,
  isDiscarded,
  persist,
  projectCache,
  touchClaim,
  writableCard,
  writeFailedText,
  type BoardClaimSource
} from './board-store'
import { transaction } from './board-tx'
import { runGitRaw, runGitRawSync } from './git'
import { treeDigest } from './tree-digest'

/** 默认超时（毫秒）。 */
export const TEST_DEFAULT_TIMEOUT_MS = 120_000
export const TEST_MIN_TIMEOUT_MS = 100
export const TEST_MAX_TIMEOUT_MS = 600_000
/** stdout / stderr 各自保留的尾部字符数（8 KB）。 */
export const TEST_OUTPUT_TAIL_CHARS = 8192
/** 读取尾部时在内存里保留的字节上限（比 8KB 宽裕，避免截断多字节字符）。 */
const CAPTURE_BYTES = 64 * 1024
/** 超时杀进程树后等待 close 的兜底时长。 */
const KILL_FALLBACK_MS = 5000

/** 超时归一：非法值用默认值，合法值夹到 [100, 600000]。 */
export function normalizeTestTimeoutMs(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return TEST_DEFAULT_TIMEOUT_MS
  return Math.min(TEST_MAX_TIMEOUT_MS, Math.max(TEST_MIN_TIMEOUT_MS, Math.round(v)))
}

export interface ParsedTestCommand {
  /** 规范化后的完整命令文本（token 以单空格连接前先去掉首尾空白）。 */
  command: string
  file: string
  args: string[]
}

/**
 * 解析测试命令：只支持「可执行文件 + 参数」，按引号拆分，不接受 shell 语法。
 *
 * 为什么要自己拆而不是 `{ shell: true }`：shell 会把 `&&` / `|` / `;` / `$()` 当指令执行，
 * 等于把 AI 写进卡里的字符串变成任意命令；而测试命令不需要这些（复合逻辑写进 npm 脚本）。
 */
export function validateTestCommand(
  raw: string
): { ok: true; value: ParsedTestCommand } | { ok: false; message: string } {
  if (typeof raw !== 'string') return { ok: false, message: '测试命令必须是字符串' }
  if (/\0/.test(raw)) return { ok: false, message: '测试命令不能包含 NUL 字符' }
  const tokens: string[] = []
  let cur = ''
  let has = false
  let quote: '"' | "'" | null = null
  const shellMeta = new Set(['|', '&', ';', '<', '>', '`', '$', '(', ')'])
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (quote) {
      if (ch === quote) {
        quote = null
        continue
      }
      if (quote === '"' && ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
        cur += raw[++i]
        continue
      }
      if (ch === '\n' || ch === '\r') return { ok: false, message: '测试命令不能包含换行' }
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      has = true
      continue
    }
    if (ch === ' ' || ch === '\t') {
      if (has) {
        tokens.push(cur)
        cur = ''
        has = false
      }
      continue
    }
    if (ch === '\n' || ch === '\r' || shellMeta.has(ch)) {
      return {
        ok: false,
        message:
          `测试命令不支持 shell 语法（发现 \`${ch === '\n' || ch === '\r' ? '换行' : ch}\`）：` +
          '只写可执行文件与参数（如 `npm test`、`pytest tests/test_order.py`）；需要管道 / `&&` / 重定向时写进 npm 脚本。'
      }
    }
    cur += ch
    has = true
  }
  if (quote) return { ok: false, message: '测试命令里的引号没有闭合' }
  if (has) tokens.push(cur)
  if (!tokens.length) return { ok: false, message: '测试命令为空' }
  const command = raw.trim()
  return { ok: true, value: { command, file: tokens[0], args: tokens.slice(1) } }
}

/** 解析出卡的测试命令（未配 / 非法返回 null）。 */
export function cardTestCommand(card: BoardCard): string | null {
  const cmd = typeof card.testCommand === 'string' ? card.testCommand.trim() : ''
  return cmd || null
}

/**
 * 解析卡片所属看板项目的根目录。
 *
 * 返回 `{ ok:false, message }` 时调用方必须拒绝执行并说明原因——**不能退回进程 cwd 或仓库根**
 * （在错误目录里跑测试命令比不跑更危险，结果也不可信）。
 */
export function resolveTestRoot(card: BoardCard): { ok: true; root: string } | { ok: false; message: string } {
  ensureLoaded()
  const pid = card.projectId || DEFAULT_PROJECT_ID
  const project = projectCache.get(pid)
  if (!project) {
    return { ok: false, message: `卡所属项目 \`${pid}\` 不在项目清单里，无法确定测试命令的运行目录` }
  }
  const root = typeof project.root === 'string' ? project.root.trim() : ''
  if (!root) {
    return {
      ok: false,
      message: `卡所属项目「${project.name || pid}」（${pid}）没有绑定项目根目录，无法确定测试命令的运行目录；请先在项目设置里绑定项目目录`
    }
  }
  try {
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      return { ok: false, message: `卡所属项目的根目录不存在或不是目录：${root}` }
    }
  } catch {
    return { ok: false, message: `无法访问卡所属项目的根目录：${root}` }
  }
  return { ok: true, root }
}

function parseHeadSha(out: string): string | null {
  const sha = out.trim()
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null
}

/**
 * 卡的源码指纹（#235）：`board_verify` 记证据时用，混进 `BoardVerification.fingerprint`。
 * 项目根取法与测试门同一处（`resolveTestRoot`）；根不可用 / 非 git 目录 / git 失败 → null
 * （调用方据此不写指纹，不把「算不出」当成「源码变了」）。
 */
export function cardDigest(card: BoardCard): string | null {
  const r = resolveTestRoot(card)
  if (!r.ok) return null
  return treeDigest(r.root)
}

/**
 * 结项 / 挂提交门用的 digest（塞进 `GateOpts.digest`）：只有卡上存在带 `fingerprint` 的证据时才去算——
 * 没有指纹就没有 `stale-source` 可判，`board_get` 的缺口提示每回都起 git 是白花时间。
 */
export function cardDigestForGate(card: BoardCard): string | undefined {
  if (!(card.verifications ?? []).some((v) => v.fingerprint)) return undefined
  return cardDigest(card) ?? undefined
}

/** 读取项目根当前的 HEAD sha；非 git 仓库 / 读取失败返回 null（不抛）。 */
export function currentHeadShaSync(root: string): string | null {
  const r = runGitRawSync(root, ['rev-parse', 'HEAD'], 5000)
  if (r.code !== 0) return null
  return parseHeadSha(r.stdout)
}

async function currentHeadSha(root: string): Promise<string | null> {
  const r = await runGitRaw(root, ['rev-parse', 'HEAD'], 5000)
  if (r.code !== 0) return null
  return parseHeadSha(r.stdout)
}

/**
 * 测试门的同步判定（唯一入口，供结项门 / `board_get` 缺口 / 只读 IPC 共用）。
 *
 * 只读：不运行测试、不写盘。HEAD 用同步 git 读取（仅当卡上配了命令时才读）。
 */
export function testGateVerdict(card: BoardCard): TestGateVerdict {
  const command = cardTestCommand(card)
  if (!command) return { ok: true, reason: 'not-configured' }
  const parsed = validateTestCommand(command)
  if (!parsed.ok) {
    return { ok: false, reason: 'spawn-error', command, headSha: null, message: `测试命令无效：${parsed.message}` }
  }
  const root = resolveTestRoot(card)
  if (!root.ok) return evaluateTestGate(card, { headSha: null, rootError: root.message })
  const headSha = currentHeadShaSync(root.root)
  return evaluateTestGate(card, { headSha, rootError: null })
}

/**
 * 结项缺口中的「测试通过」项（#58）。未配命令 / 判定通过返回 null。
 * `closeoutGate` 与 `board_get` 的 `gapTail` 都用这一份，保证完成门与缺口提示同口径。
 */
export function closeoutTestGap(card: BoardCard): CloseoutItemGap | null {
  const v = testGateVerdict(card)
  if (v.ok) return null
  return {
    key: 'test',
    label: '测试通过',
    detail: v.message ?? `测试命令未通过：${v.command ?? card.testCommand ?? ''}`,
    fix: '修到测试命令退出码 0；挂提交或结项时服务层会自动按当前 HEAD 重跑一次'
  }
}

/** 只读视图（IPC `taskboard:test-gate-state` 用）：命令、最近结果与当前判定。 */
export function getTestGateState(cardId: string): BoardTestGateState | null {
  ensureLoaded()
  const card = getCard(cardId)
  if (!card) return null
  const command = cardTestCommand(card)
  const v = testGateVerdict(card)
  return {
    configured: !!command,
    command: command ?? '',
    timeoutMs: normalizeTestTimeoutMs(card.testTimeoutMs),
    lastCheck: card.testCheck ?? null,
    gate: { ok: v.ok, reason: v.reason, message: v.message ?? '' }
  }
}

/** `board_get` / 详情展示的一行摘要（不含长输出尾部）。 */
export function formatTestCheckLine(check: BoardCardCheck): string {
  const outcome = check.ok
    ? '通过（退出码 0）'
    : check.timedOut
      ? `超时被终止（退出码 ${check.exitCode === null ? '无' : check.exitCode}）`
      : check.error
        ? `未执行（${check.error}）`
        : `未通过（退出码 ${check.exitCode === null ? '无' : check.exitCode}）`
  const head = check.headSha ? check.headSha.slice(0, 8) : '（无提交）'
  return `\`${check.command}\` ${outcome}，${new Date(check.at).toLocaleString()}，耗时 ${check.durationMs}ms，HEAD ${head}`
}

/**
 * 设置 / 清空测试命令（#58）。只给 AI 工具 `board_set_test_command` 用。
 *
 * - `command` 为 null / 空串：清空命令与超时（旧检查记录保留，供追溯；未配命令后门直接放行）。
 * - 非空：解析校验（不支持 shell 语法），非法直接拒绝，不写盘。
 * - `timeoutMs`：number 合法则规范到 [100, 600000]；null 清掉超时；不传保持原值。
 */
export function setTestCommand(
  cardId: string,
  input: { command?: unknown; timeoutMs?: unknown },
  claimFrom?: BoardClaimSource
): BoardWriteResult<BoardCard> {
  ensureLoaded()
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  if (!input || typeof input !== 'object') {
    return { ok: false, reason: 'invalid', message: '入参必须是对象', card: c }
  }
  const rawCmd = input.command
  if (rawCmd !== null && rawCmd !== undefined && typeof rawCmd !== 'string') {
    return { ok: false, reason: 'invalid', message: 'command 必须是字符串或 null', card: c }
  }
  if (!('command' in input) || rawCmd === undefined) {
    return { ok: false, reason: 'invalid', message: '必须传 command（字符串 = 设置，null 或空串 = 清空）', card: c }
  }
  const clearing = rawCmd === null || (typeof rawCmd === 'string' && !rawCmd.trim())
  let command = ''
  if (!clearing) {
    const parsed = validateTestCommand(rawCmd as string)
    if (!parsed.ok) return { ok: false, reason: 'invalid', message: parsed.message, card: c }
    command = parsed.value.command
  }
  let timeoutMs: number | undefined
  const rawT = input.timeoutMs
  if (rawT !== undefined && rawT !== null) {
    if (typeof rawT !== 'number' || !Number.isFinite(rawT) || rawT <= 0) {
      return {
        ok: false,
        reason: 'invalid',
        message: `timeoutMs 必须是正数（毫秒），收到：${String(rawT)}`,
        card: c
      }
    }
    timeoutMs = normalizeTestTimeoutMs(rawT)
  }
  return transaction(() => {
    if (clearing) {
      delete c.testCommand
      delete c.testTimeoutMs
    } else {
      c.testCommand = command
      if (rawT === null) delete c.testTimeoutMs
      else if (timeoutMs !== undefined) c.testTimeoutMs = timeoutMs
    }
    c.updatedAt = Date.now()
    touchClaim(
      c,
      claimFrom?.sessionId,
      claimFrom?.personaId,
      clearing ? '清除测试命令' : '设置测试命令'
    )
    if (!persist()) {
      return { ok: false, reason: 'write-failed', message: writeFailedText('内存已更新，但写入 board.json 失败'), card: c }
    }
    return { ok: true, card: c }
  })
}

/**
 * 记录一次测试检查结果到卡上（服务层内部用；失败返回 write-failed）。
 *
 * **只写 `testCheck`，不碰 `updatedAt`。** 两个后果都是要的：
 *  - `revision` 不动：`contentHashOf()` 本来就不把 `testCheck` 算进指纹，`updatedAt` 也不再被这里改，
 *    所以自动跑测试后整卡指纹不变 → `persist()` 不递增 `revision`；AI 挂提交前手里那份 target 快照
 *    仍然有效（测试失败 → 修代码 → 拿同一份快照重试挂提交，不会先被「目标卡已变化」拦住）。
 *  - 最近事项不浮卡（#59）：`updatedAt` 是「有人在管」的时间，自动跑测试是机器行为、不是人或 AI 对卡的编辑；
 *    它若刷 `updatedAt`，一张没人管的卡每跑一次测试就会被算成「刚活动」。`testCheck.at` 自带本次检查时刻，
 *    界面显示的那一行读它，不依赖 `updatedAt`。
 *
 * 代价（已知、可接受）：自动跑测试后，卡的 `lastActivityAt`（`cardActivityAt` 取 updatedAt / 进列时刻 /
 * milestone / commit 四者最大）不会前进——这是要的：「机器自动跑不算人做的事」，卡不该因为跑测试浮到最近事项。
 * 如果哪天要给「测试结果」单列一种活动信号，加在 `cardActivityAt` 里用 `testCheck.at`，而不是回这里写 `updatedAt`。
 *
 * 协议里 `updatedAt` 的定义是「任何写入都刷新它（评论、挂提交、改描述、换列、改决策）」——那些都是
 * 人或 AI 改卡；测试结果是服务层副产物（与 `testCheck` 同一个理由，见 `board-store.ts` 的 `contentHashOf`）。
 */
function recordTestCheck(cardId: string, check: BoardCardCheck): BoardWriteResult<BoardCard> {
  const g = writableCard(cardId)
  if (!g.card) return g.reject
  const c = g.card
  c.testCheck = check
  if (!persist()) {
    return { ok: false, reason: 'write-failed', message: writeFailedText('测试结果已算出，但写入 board.json 失败'), card: c }
  }
  return { ok: true, card: c }
}

// ── 进程执行 ─────────────────────────────────────────────────────────────────

function appendTailBuf(prev: Buffer, chunk: Buffer): Buffer {
  const next = prev.length ? Buffer.concat([prev, chunk]) : chunk
  return next.length > CAPTURE_BYTES ? next.subarray(next.length - CAPTURE_BYTES) : next
}

function tailText(raw: string): string {
  if (raw.length <= TEST_OUTPUT_TAIL_CHARS) return raw
  return '…（前面已截断）\n' + raw.slice(raw.length - TEST_OUTPUT_TAIL_CHARS)
}

interface SpawnTarget {
  file: string
  args: string[]
  /** true 表示 file 是 Windows 的 .cmd/.bat，需要经 cmd.exe 启动。 */
  viaCmd: boolean
}

function findWindowsOnPath(file: string): string | null {
  const pathEnv = process.env.PATH || process.env.Path || ''
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((x) => x.trim())
    .filter(Boolean)
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  const hasExt = extname(file) !== ''
  for (const dir of dirs) {
    if (hasExt) {
      const candidate = join(dir, file)
      if (existsSync(candidate)) return candidate
    } else {
      for (const ext of exts) {
        const candidate = join(dir, file + ext)
        if (existsSync(candidate)) return candidate
      }
    }
  }
  return null
}

function resolveSpawnTarget(
  parsed: ParsedTestCommand,
  cwd: string
): { ok: true; target: SpawnTarget } | { ok: false; error: string } {
  if (process.platform !== 'win32') {
    return { ok: true, target: { file: parsed.file, args: parsed.args, viaCmd: false } }
  }
  const ext = extname(parsed.file).toLowerCase()
  const hasPathSep = parsed.file.includes('/') || parsed.file.includes('\\')
  const absFromCwd = (): string => (isAbsolute(parsed.file) ? parsed.file : resolvePath(cwd, parsed.file))

  if (ext === '.cmd' || ext === '.bat') {
    let file = parsed.file
    if (hasPathSep) {
      file = absFromCwd()
      if (!existsSync(file)) return { ok: false, error: `测试命令的可执行文件不存在：${file}` }
    } else {
      const found = findWindowsOnPath(parsed.file)
      if (!found) return { ok: false, error: `找不到可执行文件「${parsed.file}」（PATH 上没找到）` }
      file = found
    }
    return { ok: true, target: { file, args: parsed.args, viaCmd: true } }
  }
  if (ext !== '') {
    // .exe / .com 及其它自带扩展名的可执行文件：直接 spawn（不经过 shell）。
    return { ok: true, target: { file: hasPathSep ? absFromCwd() : parsed.file, args: parsed.args, viaCmd: false } }
  }
  // 无扩展名（如 `node`）：在 PATH 上按 PATHEXT 查一遍，命中 .cmd/.bat 也要走 cmd.exe。
  const found = findWindowsOnPath(parsed.file)
  if (found) {
    const foundExt = extname(found).toLowerCase()
    return {
      ok: true,
      target: { file: found, args: parsed.args, viaCmd: foundExt === '.cmd' || foundExt === '.bat' }
    }
  }
  if (hasPathSep) {
    const file = absFromCwd()
    if (existsSync(file)) return { ok: true, target: { file, args: parsed.args, viaCmd: false } }
    return { ok: false, error: `测试命令的可执行文件不存在：${file}` }
  }
  return { ok: false, error: `找不到可执行文件「${parsed.file}」（PATH 上没找到）` }
}

/**
 * 拼 `cmd.exe /d /s /c` 的命令行（Windows 的 .cmd/.bat 无法直接 spawn）。
 *
 * 安全性：调用前已禁止命令里的 shell 元字符；这里再拒绝对参数 / 路径里出现的 `" % & | < > ^ !`
 * 和换行（`%` 会在 cmd 内展开变量，其他会被 cmd 当分隔 / 转义符）。每个 token 都加双引号，
 * 整条再套一层引号交给 `/s` 剥掉（实测 Node 的 `windowsVerbatimArguments: true` 走法）。
 */
function buildCmdExeInvocation(
  file: string,
  args: string[]
): { ok: true; exe: string; args: string[] } | { ok: false; error: string } {
  const unsafe = /["%&|<>^!\r\n]/
  const all = [file, ...args]
  for (const t of all) {
    if (unsafe.test(t)) {
      return {
        ok: false,
        error:
          `Windows 的 .cmd/.bat 经 cmd.exe 启动，参数不能包含 " % & | < > ^ ! 等 shell 字符：${t}。` +
          '请改写命令（比如放进 npm 脚本）或改用 .exe'
      }
    }
  }
  const quoted = all.map((t) => `"${t}"`).join(' ')
  const line = `"${quoted}"`
  return { ok: true, exe: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', line] }
}

function killProcessTree(pid: number | undefined): Promise<void> {
  if (!pid) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      try {
        const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore'
        })
        k.on('error', finish)
        k.on('exit', finish)
        setTimeout(finish, KILL_FALLBACK_MS).unref?.()
      } catch {
        finish()
      }
    })
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* 已退出 */
    }
  }
  return Promise.resolve()
}

export interface RunTestInput {
  command: string
  cwd: string
  timeoutMs: number
  headSha: string | null
}

/**
 * 执行一次测试命令（异步，不经 shell，不阻塞事件循环）。
 * 只返回结果记录，不写卡；调用方用 `recordTestCheck` 写入。
 */
export function runTestCommand(input: RunTestInput): Promise<BoardCardCheck> {
  const startedAt = Date.now()
  const base = {
    command: input.command,
    timeoutMs: input.timeoutMs,
    headSha: input.headSha
  }
  const invalidResult = (error: string): BoardCardCheck => ({
    ...base,
    exitCode: null,
    ok: false,
    at: Date.now(),
    durationMs: 0,
    error,
    stdoutTail: '',
    stderrTail: ''
  })
  const parsed = validateTestCommand(input.command)
  if (!parsed.ok) return Promise.resolve(invalidResult(parsed.message))
  const resolved = resolveSpawnTarget(parsed.value, input.cwd)
  if (!resolved.ok) return Promise.resolve(invalidResult(resolved.error))

  let exe = resolved.target.file
  let args = resolved.target.args
  let verbatim = false
  if (resolved.target.viaCmd) {
    const inv = buildCmdExeInvocation(resolved.target.file, resolved.target.args)
    if (!inv.ok) return Promise.resolve(invalidResult(inv.error))
    exe = inv.exe
    args = inv.args
    verbatim = true
  }

  return new Promise<BoardCardCheck>((resolve) => {
    let stdout: Buffer = Buffer.alloc(0)
    let stderr: Buffer = Buffer.alloc(0)
    let timedOut = false
    let spawnError: string | undefined
    let settled = false
    let timer: NodeJS.Timeout | undefined
    let fallback: NodeJS.Timeout | undefined

    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (fallback) clearTimeout(fallback)
      const durationMs = Math.max(0, Date.now() - startedAt)
      resolve({
        ...base,
        exitCode: code,
        ok: !timedOut && !spawnError && code === 0,
        at: Date.now(),
        durationMs,
        ...(timedOut ? { timedOut: true } : {}),
        ...(spawnError ? { error: spawnError } : {}),
        stdoutTail: tailText(stdout.toString('utf8')),
        stderrTail: tailText(stderr.toString('utf8'))
      })
    }

    let child: ChildProcess
    try {
      child = verbatim
        ? spawn(exe, args, {
            cwd: input.cwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            windowsVerbatimArguments: true
          })
        : spawn(exe, args, {
            cwd: input.cwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            detached: process.platform !== 'win32'
          })
    } catch (e) {
      spawnError = (e as Error)?.message ?? String(e)
      finish(null)
      return
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendTailBuf(stdout, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendTailBuf(stderr, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
    })
    child.on('error', (err) => {
      spawnError = err.message
      finish(null)
    })
    child.on('close', (code) => {
      finish(typeof code === 'number' ? code : null)
    })
    timer = setTimeout(() => {
      if (settled || timedOut) return
      timedOut = true
      void killProcessTree(child.pid)
      fallback = setTimeout(() => finish(null), KILL_FALLBACK_MS)
      fallback.unref?.()
    }, input.timeoutMs)
  })
}

export interface EnsureTestCheckResult {
  skipped: boolean
  ran: boolean
  ok: boolean
  message?: string
  check?: BoardCardCheck
  verdict?: TestGateVerdict
}

/**
 * 服务层自动执行入口（挂提交 / 结项前调用）。
 *
 *  - 未配命令 → `{ skipped:true, ok:true }`，什么都不做。
 *  - 项目根不可用 / 命令非法 → `ok:false` 并说明原因（不跑、不写卡）。
 *  - 已有未过期且通过的结果（命令相同 + HEAD 相同 + 退出码 0）→ 直接复用，`ran:false`。
 *  - 否则异步跑一次并记录到卡上，再用同一份 `testGateVerdict` 判定（若跑期间 HEAD 又变了，
 *    记下的结果会被判过期 → 本次按不通过处理）。
 */
export async function ensureTestCheck(cardId: string): Promise<EnsureTestCheckResult> {
  ensureLoaded()
  const card = getCard(cardId)
  if (!card) return { skipped: false, ran: false, ok: false, message: noCardContent(cardId) }
  const command = cardTestCommand(card)
  if (!command) return { skipped: true, ran: false, ok: true }
  const parsed = validateTestCommand(command)
  if (!parsed.ok) {
    return {
      skipped: false,
      ran: false,
      ok: false,
      message: `配置了测试命令，但命令无效：${parsed.message}`
    }
  }
  if (isClosed(card) || isDiscarded(card)) {
    return {
      skipped: false,
      ran: false,
      ok: false,
      message: `#${card.seq} 已经结项或在回收站里，不能运行测试命令`
    }
  }
  const root = resolveTestRoot(card)
  if (!root.ok) {
    return {
      skipped: false,
      ran: false,
      ok: false,
      message: `配置了测试命令 \`${command}\`，但${root.message}`
    }
  }
  const headSha = await currentHeadSha(root.root)
  const prev = card.testCheck
  if (prev && prev.command.trim() === command && (prev.headSha ?? null) === (headSha ?? null)) {
    const v = evaluateTestGate(card, { headSha, rootError: null })
    if (v.ok) return { skipped: false, ran: false, ok: true, check: prev, verdict: v }
  }
  const timeoutMs = normalizeTestTimeoutMs(card.testTimeoutMs)
  const check = await runTestCommand({ command, cwd: root.root, timeoutMs, headSha })
  // 等测试跑完后再读一次卡：长耗时期间卡可能被结项 / 删掉 / 改命令 / 改项目根。
  const latest = getCard(cardId)
  if (!latest) {
    return {
      skipped: false,
      ran: true,
      ok: false,
      check,
      message: `测试命令跑完了，但结果未记录：${noCardContent(cardId)}`
    }
  }
  if (isClosed(latest) || isDiscarded(latest)) {
    return {
      skipped: false,
      ran: true,
      ok: false,
      check,
      message: `测试命令跑完了，但 #${latest.seq} 已结项或在回收站里，结果未记录`
    }
  }
  const latestCommand = cardTestCommand(latest)
  if (latestCommand !== command) {
    return {
      skipped: false,
      ran: true,
      ok: false,
      check,
      message:
        `测试命令在执行期间被改（跑的是 \`${command}\`，现在是 \`${latestCommand ?? '（已清空）'}\`），` +
        '结果未记录；请重试'
    }
  }
  const rec = recordTestCheck(cardId, check)
  const fresh = rec.card ?? getCard(cardId)
  if (!rec.ok && rec.reason !== 'write-failed') {
    return {
      skipped: false,
      ran: true,
      ok: false,
      check,
      message: `测试结果没有记录到卡上：${rec.message ?? rec.reason}`
    }
  }
  if (!fresh) {
    return { skipped: false, ran: true, ok: false, check, message: `测试结果记录后读不到卡 ${cardId}` }
  }
  const verdict = testGateVerdict(fresh)
  if (!verdict.ok) {
    return { skipped: false, ran: true, ok: false, check, verdict, message: verdict.message }
  }
  if (!rec.ok) {
    return {
      skipped: false,
      ran: true,
      ok: false,
      check,
      verdict,
      message: `测试通过，但把检查结果写入 board.json 失败：${rec.message ?? rec.reason}`
    }
  }
  return { skipped: false, ran: true, ok: true, check, verdict }
}
