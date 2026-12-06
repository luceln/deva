/**
 * 成员交差时的改动预取：按成员负责的文件夹跑 `git diff`，整理成「改了什么」的摘要，供根会话判断能不能合
 * （W4：AC8「根会话读过改动再说能不能合」）。
 *
 * 为什么在这里预取、而不是让根会话自己跑（见 .loop/artifacts/W4/survey.md §6 取舍 A）：
 * `needsAction=false` 的纯汇报不唤醒根会话（AC9），它根本没有「起一轮去看 diff」的机会；而 `needsAction=true`
 * 那一支虽然会唤醒，但等它醒来再跑 git 就多了一整轮模型调用。所以差异在交差那一刻由主进程取好，跟结论一起交过去。
 *
 * 三条硬约束（manifest 的坑）：
 *  1. 只读 `git diff` 的差异部分，绝不读整份文件——读整份会把根会话的上下文撑爆。
 *  2. 截断必须是**确定的**（只取决于仓库当时状态），否则同一条交差每次算出的字节不同，破坏提示缓存。
 *  3. 取不到（不是 git 仓库 / 没装 git / 没有文件夹）不是错误：返回 null，交差照常进行，只是不带改动摘要。
 *
 * 这里**不做合并**（不跑 `git merge`）：是否合并由用户在卡片上拍板（见 chat-members.ts 的 resolveVerdict 说明）。
 */
import { runGitRaw } from './git'

/** 一次交差的改动摘要（交给根会话看的东西；塞进提示词之前先 formatDiffForModel 压一遍）。 */
export interface MemberDiff {
  /** 仓库根（相对路径以它为基准显示）。 */
  root: string
  /** `git diff --stat` 的原文（没有改动时为空串）。 */
  stat: string
  /** 差异正文（已按 PATCH_MAX 截断）。 */
  patch: string
  /** 差异正文超过 PATCH_MAX，被截断了。 */
  truncated: boolean
  /** 未跟踪的新文件（`git diff` 看不到它们，单独列名字；内容不读，撑上下文）。 */
  untracked: string[]
}

/**
 * 差异正文的长度预算（JS 字符数，一个字符按 UTF-16 码元计；对英文 diff 约等于字节数）。
 * 8K ≈ 两百行 diff，够看清一个文件的改动走向，又不到把小半个仓库塞进上下文的程度（调研定的，survey.md §8）。
 */
const PATCH_MAX = 8 * 1024

/** `--stat` 的预算：它是目录级汇总，正常几十行；异常大说明改了几百个文件，同样要截。 */
const STAT_MAX = 2 * 1024

/** 单次 git 调用的超时：交差在用户的等待路径上，宁可放弃改动摘要也不能卡住。 */
const GIT_TIMEOUT = 8000

/** 列出的未跟踪文件上限（再多也只是「改了哪一片」的信息，不必全给）。 */
const UNTRACKED_MAX = 20

/**
 * git 前导参数：只要「不要分页器、中文路径原样输出」这两条。
 *
 * `--no-color` / `--no-ext-diff` **不能放在这里**：它们是子命令选项，git 顶层见到就报
 * `unknown option: --no-color` 并以 129 退出——`rev-parse` 会因此永远失败，整个预取静默返回 null
 * （实测踩到过一次）。既有写法（git.ts:698 / :947）也是把它们追在子命令后面。
 */
const GIT_BASE = ['-c', 'core.quotepath=false', '--no-pager']

/** 子命令后的公共参数：不要着色、不调外部 diff 工具。 */
const GIT_SUB = ['--no-color', '--no-ext-diff']

/**
 * 取某个文件夹的改动（未跟踪文件只列名字、不读内容）。
 * @param dir 成员的 `focusRoot`（绝对路径）；null / 空 → 直接 null（成员没有文件夹，无从谈起）。
 * @param against 对比基准。缺省 = `HEAD`（只取**未提交**改动，既有行为不变）；传分支名（如合回目标
 *   `dev`）时用 `git diff <against>`，取「工作树相对该分支的全部差异」——含该分支上已提交的改动
 *   + 未提交改动，正是「合并会带来的差异」，供合并判断卡用。
 * @returns 取不到时 null（不是 git 仓库、git 不可用、命令失败、无差异）；这些都不是错误。
 */
export async function readMemberDiff(
  dir: string | null | undefined,
  against?: string | null
): Promise<MemberDiff | null> {
  if (!dir || !dir.trim()) return null
  const start = dir.trim()
  const base = typeof against === 'string' && against.trim() ? against.trim() : 'HEAD'

  const inside = await runGitRaw(start, [...GIT_BASE, 'rev-parse', '--show-toplevel'], GIT_TIMEOUT)
  if (inside.code !== 0) return null
  const root = inside.stdout.trim()
  if (!root) return null

  // 三个查询并行，总耗时 ≈ 最慢的一个（同一个 8 秒上限，不会叠加）。
  // `diff HEAD` 在没有提交的空仓库里会失败（HEAD 不存在）——那时 stat/patch 退化为空，
  // 新建的文件靠下面的 ls-files 列出来，信息不至于丢。
  const [statRes, patchRes, untrackedRes] = await Promise.all([
    runGitRaw(root, [...GIT_BASE, 'diff', base, ...GIT_SUB, '--stat=1000'], GIT_TIMEOUT),
    runGitRaw(root, [...GIT_BASE, 'diff', base, ...GIT_SUB, '--unified=3'], GIT_TIMEOUT),
    runGitRaw(root, [...GIT_BASE, 'ls-files', '--others', '--exclude-standard'], GIT_TIMEOUT)
  ])

  const untracked =
    untrackedRes.code === 0
      ? untrackedRes.stdout
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(0, UNTRACKED_MAX)
      : []

  const clippedStat = clip(statRes.code === 0 ? statRes.stdout : '', STAT_MAX)
  const clippedPatch = clip(patchRes.code === 0 ? patchRes.stdout : '', PATCH_MAX)
  // 工作区干净：没什么可看的，当作取不到——别让根会话对着一片空白做「能不能合」的判断。
  if (!clippedStat.text.trim() && !clippedPatch.text.trim() && !untracked.length) return null

  return {
    root,
    stat: clippedStat.text,
    patch: clippedPatch.text,
    truncated: clippedPatch.truncated || clippedStat.truncated,
    untracked
  }
}

/** 按长度截断，截断处补一句说明；说明本身不计入预算。切在行边界上，别把一行 diff 拦腰砍断。 */
function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  const cut = text.lastIndexOf('\n', max)
  const body = cut > max * 0.6 ? text.slice(0, cut) : text.slice(0, max)
  return {
    text: `${body}\n……（改动太长，只给了前 ${max} 字；要全文就在仓库里跑 git diff）`,
    truncated: true
  }
}

/**
 * 给根会话看的改动摘要（塞进交接通知正文）。比 MemberDiff 的原始数据更紧：`--stat` 保留（一行一个文件，
 * 信息密度最高），patch 只留前一部分——根会话要判断「改了什么」，不是逐行审阅。
 *
 * 格式固定（只取决于 diff 本身），同一条交差每次算出来字节一样，不破坏提示缓存。
 */
export function formatDiffForModel(d: MemberDiff): string {
  const lines = [`【改动】仓库根：${d.root}`]
  if (d.stat.trim()) lines.push('改动统计：', d.stat.trimEnd())
  else lines.push('改动统计：（无已跟踪文件的改动）')
  if (d.untracked.length)
    lines.push(`未跟踪的新文件（${d.untracked.length} 个，内容未读）：${d.untracked.join('、')}`)
  if (d.patch.trim()) lines.push('差异：', d.patch.trimEnd())
  else lines.push('差异：（只有未跟踪文件，或改动为空）')
  return lines.join('\n')
}

/**
 * 改动涉及哪些文件（界面屏 C 的清单、以及报告里「读了几个文件」的依据）。
 *
 * 只给路径——不给增删行数：`--stat` 的 +/- 符号数是按列宽缩放过的，不是真实行数，拿来显示会误导。
 * 每个文件「改了什么、为什么」由根会话读 diff 后写在 report_merge_verdict 的 files 里。
 */
export function diffPaths(d: MemberDiff): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (p: string): void => {
    const path = p.trim().replace(/^\.\//, '')
    if (!path || seen.has(path)) return
    seen.add(path)
    out.push(path)
  }
  for (const raw of d.stat.split('\n')) {
    const line = raw.trim()
    // 汇总行（`3 files changed, 20 insertions(+)`）不是文件。
    if (!line || /\bfiles? changed\b/.test(line)) continue
    // `--stat` 的行形如 ` src/a.ts | 12 +++---`，文件名在 `|` 之前。
    const at = line.lastIndexOf('|')
    if (at < 0) continue
    push(line.slice(0, at))
  }
  for (const u of d.untracked) push(u)
  return out
}