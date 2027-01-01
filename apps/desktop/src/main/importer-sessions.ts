import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'fs'
import { join } from 'path'
import { getDevaHome } from './services/config'
import { adoptSessionFile, getSession, saveOutcome, type StoredSession } from './services/chat-store'
import { historyLocked } from './services/chat-locks'
import { attachColdFields, COLD_FIELDS, coldDegradedReason, coldFileName, coldFieldShapeOk, isColdFileName } from './services/session-cold'
import { backupBroken, inspectTarget } from './importer-target'
import { decideExisting, sourceTail, type ExistingDecision } from './importer-session-merge'
import { writeFileAtomic } from './services/atomic-write'
import { readImportSession, tryReadImportSession, readImportHistory, prepareImportHistory } from './importer-session-history'
import { readSourceDir, SOURCE_DIR_UNREADABLE, SOURCE_FILE_UNREADABLE, SOURCE_SESSION_BROKEN, TARGET_WRITE_FAILED, inspectSourceFile, sourceFileFailureReason, writeFailureReason } from './importer-source-dir'
import { SESSION_HISTORY_LOCKED, SESSION_MEDIA_MISSING, type Failure, type StepStat } from '../shared/import-protocol'
import { missingSourceMedia } from './services/media-store'
import type { Message } from './providers/types'

/**
 * 导入第 ⑥ 步：会话（`data/chats/`）。
 *
 * ## 这是一次「可重复同步」，不是一次性拷贝
 *
 * 目标已有同名会话时**不再一律跳过**：用户第一次导入之后继续在原版聊的内容，必须能再同步过来
 * （否则「跳过 28」里那些会话永远停在第一次导入时的样子）。判定见 `importer-session-merge.ts`：
 *
 *  - 目标不存在 → 复制，进 `copied`；
 *  - 源是目标内容的**严格超集**（目标的每条消息都能在源开头按序找到，且源更长）→ 覆盖，进 `updated`；
 *  - 其余（内容相同 / 本地聊过 / 两边分叉）→ 保留目标那份，进 `skipped`。
 *
 * **判据不看时间**（mtime 会被 `utimesSync` 改写；`updatedAt` 两边都会更新，分叉时拿它必丢一边），
 * 而是看「目标的内容是不是源的前缀」——只有那样覆盖才不丢任何东西。详见那个文件的文件头。
 *
 * ⚠️ **只增不减**：源里没有、目标里有的会话**绝不删除**。原版删了不传播——用户在本应用里留下的
 * 东西不因为他清理了原版就消失。
 *
 * ⚠️ **成对搬**：主对话的 `members[].sessionId` 与成员会话的 `parentId` 是双向引用。只搬一边，成员卡片点开空白。
 * 所以扫描时把「parentId 非空」的成员会话与其父一起纳入本批；反过来父文件里的 members 也已随父文件整体复制过去。
 * id 原样保留——引用天然有效，不需要任何映射。
 *
 * ⚠️ **compacted 依赖先行**：主 JSON 的 `compacted.file` 存拆分文件名。写主 JSON 前先验证完整 JSONL；若目标缺失，
 * 仅在源指针与历史内容能证明同一依赖时原子补齐；已有但不一致的 JSONL 绝不按尺寸覆盖。
 *
 * **不搬 `_index.json`**：它是派生数据，由 ensureIndex() 自愈重建；搬过去反而可能带着指向不存在文件的条目。
 * `model` 与 `focusRoot` 也无需重写：前者是 providerId:modelId（provider id 原样保留，引用天然有效），
 * 后者是绝对路径（同机同盘，两边读到同一个目录）。这两条是旧方案「重写」逻辑在这里整块作废的原因。
 *
 * ⚠️ **失败必须上报**：目标 `data/chats` 若被一个同名**文件**占着，`mkdirSync` 会失败——以前这里直接 `return stat`，
 * 报告就是「0 新增 0 跳过 0 失败 + ok=true」，而用户一个会话都没导进来。这属于最坏的一类静默失效：
 * 界面显示「导入完成」，用户以为历史都在。所以建目录失败、单个文件复制失败都进 `failed`。
 */

/** 会话文件名 → id（去掉 .json；只认最外层主文件，compacted 与冷字段旁文件由单独规则处理）。 */
function sessionIdOf(name: string): string | null {
  // 冷字段旁文件（`<id>.cold.json`，见 services/session-cold.ts）同样以 .json 结尾，但它不是一份会话
  //（内容是五个边车字段、没有 id / messages）。当成会话去解析会把它判成「坏源」并原样复制成一个同名会话。
  if (isColdFileName(name)) return null
  if (!name.endsWith('.json') || name === '_index.json') return null
  return name.slice(0, -5)
}

/** 与 chat-store 的 safeId 同一白名单：id 来自磁盘但仍要防路径穿越。 */
function safeId(id: string): string {
  return id.replace(/[^A-Za-z0-9_-]/g, '')
}

/** 把原版会话搬进 DevaPlus，返回复制的会话 id、拆分文件与失败清单。 */
export function importSessions(
  srcHome: string
): StepStat & { updated: string[]; compacted: string[]; failed: Failure[] } {
  const stat: StepStat & { updated: string[]; compacted: string[]; failed: Failure[] } = {
    copied: [],
    skipped: [],
    updated: [],
    failed: [],
    compacted: []
  }
  const srcDir = join(srcHome, 'data', 'chats')
  const dstDir = join(getDevaHome(), 'data', 'chats')
  /*
   * 源目录三态。⚠️ 这里是「源侧静默」7 处复制品里的第 1 处，注释原文是「// 原版没有会话」。
   *
   * `readdirSync` 抛错不止 ENOENT：ENOTDIR（`data/chats` 被同名文件占住）、EACCES / EPERM（ACL 改坏）、
   * EBUSY（被杀毒 / 索引服务锁住）——这些情况下源里**有**会话，只是读不出来。当成「没有」的后果是
   * 报告显示「会话 0 个、ok:true、failures:[]」，用户以为导入完成，而历史一条都没进来。一次性导入，
   * 他不会再来第二次。
   */
  const srcList = readSourceDir(srcDir)
  if (srcList.kind === 'unreadable') {
    stat.failed.push({ step: 'sessions', id: '<data/chats>', reason: SOURCE_DIR_UNREADABLE })
    return stat
  }
  if (srcList.kind === 'absent') return stat // 真的没有会话：ENOENT
  const names = srcList.names
  try {
    mkdirSync(dstDir, { recursive: true })
  } catch (e) {
    // 整步作废：必须让报告亮红，否则「会话 0 个 + ok」会被当成「本来就没有会话」
    stat.failed.push({ step: 'sessions', id: '<dir>', reason: writeFailureReason(e) })
    return stat
  }

  // ① 先算出「哪些会话要搬」：全部主文件 + 它们的 compacted。成对关系的保证来自「主对话与成员会话都是独立主文件」，
  //    两边都在同一批里；父文件里的 members 引用随文件内容整体过来，成员文件的 parentId 也原样保留。
  const wanted = new Map<string, string>() // id -> 原文件名
  for (const name of names) {
    const id = sessionIdOf(name)
    if (!id) continue
    wanted.set(id, name)
  }

  for (const [id, name] of wanted) {
    const safe = safeId(id)
    if (!safe) continue
    const from = join(srcDir, name)
    const to = join(dstDir, `${safe}.json`)
    // Active turns hold the history array across awaits. Defer the entire session, not just cache adoption.
    if (historyLocked(safe)) {
      stat.failed.push({ step: 'sessions', id, reason: SESSION_HISTORY_LOCKED })
      continue
    }
    try {
      /*
       * 「目标已存在」要分清到底是什么占了位置。以前只判 `existsSync(to)`，于是**目标被同名目录占住**时也走
       * 「已存在 → 跳过」：界面显示「跳过 1」，用户以为是本来就有，而那个会话根本没在列表里（32/33）。
       * 跳过必须意味着「目标已是一份有效会话文件」；被目录/损坏文件占位是**真失败**。
       */
      const state = targetState(to)
      /*
       * 读不出来（EACCES / EBUSY / EPERM / EMFILE）**在判定行当场**记失败，不能只靠后面某个分支。
       *
       * 原分支在 50 行的 `else if` 里（语义正确），但代价是：任何人在中间插入「读到就继续」的逻辑，
       * unreadable 就会被当成 ok 一路走到覆盖 / 跳过；静态扫描也看不到——它只看调用点后 34 行，
       * 于是这条守卫在检查里**等于不存在**，报出来是「unreadable 被丢弃」。
       *
       * 判定紧贴调用点，方向才是无歧义的：读不出 → 不覆盖、不改任何一个字节、如实记失败。
       */
      if (state === 'unreadable') {
        stat.failed.push({ step: 'sessions', id, reason: 'target-unreadable' })
        continue
      }
      if (state === 'session') {
        /*
         * 目标已是一份有效会话。**不再无条件跳过**：原版那次导入之后继续聊的内容，就再也不会过来了
         * （用户看到的「跳过 28」里，有一部分正是这种）。
         *
         * 但也不能「源比目标新就覆盖」——那会在用户于本应用里聊过之后，把他这边的对话删掉。
         * 判据见 importer-session-merge.ts：只有「目标的每条消息都能在源开头按序找到、且源更长」时
         * 才覆盖，此时目标里的内容一条都不会丢。其余一律保留本应用这份。
         */
        const readSrc = tryReadImportSession(from)
        /*
         * 目标是一份有效会话、而**源**坏了：目标那份是好的，绝不能拿坏源去顶它。
         * 原样复制也不行——目标位置已有更好的一份。只如实上报「源那条坏了，没覆盖本地」。
         */
        if (readSrc.kind === 'corrupt') {
          stat.failed.push({ step: 'sessions', id, reason: SOURCE_SESSION_BROKEN })
          continue
        }
        const source = readSrc.session, target = readImportSession(to)
        if (missingMedia(srcHome, from, source)) {
          stat.failed.push({ step: 'sessions', id, reason: SESSION_MEDIA_MISSING })
          continue
        }
        const repaired = prepareImportHistory(from, to, source, target)
        /*
         * 依赖读不出来 → 整条会话阻断。**不能**当成「没有需要补的」继续往下：接着会走
         * decideExistingByFile / appendSourceTail，而那两步同样读不出依赖，最终结论都是猜的。
         */
        if ('failed' in repaired) {
          stat.failed.push(repaired.failed)
          continue
        }
        if (repaired.repaired && target.compacted) stat.compacted.push(target.compacted.file)
        const decision = decideExistingByFile(from, to)
        if (decision === 'source-newer') {
          /*
           * ⚠️ **只追加源里多出来的尾部消息，其余字段一律保留目标值**（P1-②）。
           *
           * 以前这里是整档 `copyFileSync(from, to)`：`source-newer` 只证明「目标的消息是源的前缀」，
           * 并不证明源的 title / model / compacted 指针更该留下。于是用户在本应用里改过的标题、
           * 切过的模型、压缩边界，全被源那份顶掉；消息虽然没丢，元数据却悄悄回退。
           *
           * 合并后还要 `adoptSessionFile(safe)`（P1-①）：写入是绕过 `sessionCache` 的，已载入的缓存
           * 不同步就会在下一轮 save 时把旧消息集写回磁盘。
           *
           * 追加失败（源多出来的不是对象、写盘抛错）进 failed，不静默跳成 skipped。
           */
          const appended = appendSourceTail(from, to)
          if (!appended) {
            stat.failed.push({ step: 'sessions', id, reason: SOURCE_FILE_UNREADABLE })
            continue
          }
          /*
           * 冷字段不能整块丢：源新增的那些轮次带着新的 thinking / summaries / checkpoints（键是 toolUseId），
           * 目标没有就得补进来——否则新轮次的这些边车永久缺，而且再导一次会被判 same（只比 messages）
           * 补不回来。口径与主文件一致：**只增不改，重叠键保留目标值**。
           *
           * 顺序：先 adopt 把刚追加的尾部同步进已载入的缓存，再合并冷字段走 saveOutcome——反过来
           * 缓存里还是追加前的 messages，saveOutcome 会把刚写进去的尾部整段覆盖回去。
           * adopt 失败（`outcome === 'failed'`）时**不能**接着合并：缓存还是旧 messages，saveOutcome
           * 会把刚追加的尾部盖回去（第二轮审查第 5 条）。`not-cached` 不是失败——那次 getSession 会从
           * 刚写好的磁盘文件重新载入。
           */
          const adopt = adoptSessionFile(safe)
          if (adopt.outcome === 'failed') {
            stat.failed.push({ step: 'sessions', id, reason: 'target-unreadable' })
          } else {
            const merged = mergeColdAdditive(safe, from, srcDir, names)
            if (merged === 'failed') stat.failed.push({ step: 'sessions', id, reason: TARGET_WRITE_FAILED })
            else if (merged === 'source-unreadable') {
              stat.failed.push({ step: 'sessions', id, reason: SOURCE_FILE_UNREADABLE })
            }
          }
          stat.updated.push(id)
        } else if (decision === 'read-failed') {
          // 源或目标此刻读不出来：不知道内容关系，**绝不覆盖**（读失败不代表源更新）
          stat.failed.push({ step: 'sessions', id, reason: SOURCE_FILE_UNREADABLE })
          continue
        } else {
          // same / target-diverged / both-diverged：都保留目标那份
          if (repaired) {
            // 修好的拆分历史要让缓存也看到；adopt 失败必须报出来，不能静默丢掉（第二轮审查第 5 条）
            const adopt = adoptSessionFile(safe)
            if (adopt.outcome === 'failed') {
              stat.failed.push({ step: 'sessions', id, reason: 'target-unreadable' })
              continue
            }
          }
          stat.skipped.push(id)
        }
      } else if (state === 'blocked') {
        stat.failed.push({ step: 'sessions', id, reason: 'target-blocked' })
        continue
      } else {
        /**
         * 目标不存在，或是个**解析不出会话的坏文件**（半截 JSON / 没有 id）。
         *
         * 坏文件也要覆盖（否则这个会话永远进不来），但按规则「覆盖前若旧内容解析失败，先备份到旁边」：
         * 挪成 `<name>.bad-<时间戳>` 再写。不删的理由是坏的也有价值——用户可能想看一眼自己丢的是哪半截；
         * 而 `copyFileSync` 非原子（先截断），备份是唯一能保住它的时机。
         *
         * 备份名不以 `.json` 结尾（见 backupBroken）：否则 `data/chats` 的索引重建会把它当成一个会话读进来。
         */
        const read = tryReadImportSession(from)
        /*
         * 源解析不了：**原样复制过去**，并把原因如实标成源侧问题。
         *
         * 数据不能因为解析不了就被丢掉（父提交 `d45468b` 就是 `copyFileSync`，行为是对的）；
         * 但也不能像 `f787c72` 之后那样落进外层兜底记成 `target-write-failed`——那是源坏了，
         * 用户该去看源文件，不是去查磁盘写权限。
         *
         * 计进 `copied`（文件确实到了目标，会话列表里能看到它）**同时**进 `failed`（原因说清：
         * 内容是坏的、已原样保留）。两处都写是刻意的：只进 copied 等于静默，只进 failed 会让人
         * 以为没导进来、去重导一遍；分开写才是「东西在，但它是坏的，你别以为能用」。
         */
        if (read.kind === 'corrupt') {
          copyFileSync(from, to)
          const note: Failure = { step: 'sessions', id, reason: SOURCE_SESSION_BROKEN }
          stat.failed.push(note)
          stat.copied.push(id)
          continue
        }
        const source = read.session
        /*
         * ⚠️ 顺序：**先**判拆分历史，**再**判附件。
         *
         * `missingMedia` 内部也要读完整历史（`readImportHistory`），依赖读不出来时它同样返回 true
         * ——于是这条会话会被记成 `session-media-missing`（「附件还没备好，等附件步骤跑完再说」），
         * 而真相是源侧那份 JSONL 不在了 / 打不开，等多久都不会自己好。方向错了，用户会一直等。
         */
        const prepared = prepareImportHistory(from, to, source, source)
        // 依赖读不出来 → 不发布主档（与上面 session 分支同一判据：写不下去就别写一半）
        if ('failed' in prepared) {
          stat.failed.push(prepared.failed)
          continue
        }
        if (missingMedia(srcHome, from, source)) {
          stat.failed.push({ step: 'sessions', id, reason: SESSION_MEDIA_MISSING })
          continue
        }
        if (prepared.repaired && source.compacted)
          stat.compacted.push(source.compacted.file)
        if (state === 'broken') {
          const bak = backupBroken(to)
          console.warn(`[import] 会话 ${id} 的目标位置是个坏文件，已备份为 ${bak} 并重新写入`)
        }
        writeFileAtomic(to, JSON.stringify(source, null, 2))
        stat.copied.push(id)
      }
    } catch (e) {
      // 复制失败 ≠ 已存在：进 failed，界面才会把「这个会话没导进来」显示出来
      stat.failed.push({ step: 'sessions', id, reason: writeFailureReason(e) })
      continue
    }
    /*
     * ⚠️ 只有主文件**这次真的写了**（copied / updated）才连带搬它的拆分历史（P1-③）。
     *
     * 以前这行在循环里无条件执行：主 JSON 因分叉判定 skipped 保留本地版本时，源里同名但尺寸不同的
     * compacted 仍会被备份并覆盖——主文件还指向本地 count，拆分文件却成了源那份，行数与 pointer.count
     * 对不上，加载缺段；报告里还是「compacted 成功、零失败」。
     * 主文件没更新时，它引用的历史必须原样不动；要不要替换历史由主文件的决策统一决定。
     *
     * 但「不覆盖」不等于「不搬」：源里有 `sess_ok.compacted-123.jsonl` 这种**没被 compacted 指针引用**的
     * 拆分文件时（历史遗留 / 指针已被合并掉），目标完全没有它，搬过去不会顶掉任何东西。
     * `f787c72` 把整个函数删掉后，这类文件一条都过不来了——`prepareImportHistory` 只补**被引用**的那一份。
     */
    if (stat.copied.includes(id) || stat.updated.includes(id)) copyCompacted(srcDir, dstDir, safe, stat, names)
    if (stat.copied.includes(id)) afterCopied(srcDir, dstDir, safe, stat, names)
  }
  return stat
}

/**
 * 主文件被源整份覆盖（`copied`）之后的配套搬运：冷字段旁文件（或清掉目标残留的旧旁文件）+ 同步已载入的缓存。
 *
 * 只在 copied 时不跟 `updated` 一起搬旁文件：`updated` 只追加源多出来的尾部消息、其余字段保留目标值
 * （P1-②），冷字段另走 `mergeColdAdditive` 的「只增不改」合并。
 *
 * 两种情形分开处理：
 *  - 源有旁文件 → `copyCold` 搬过来（内容不同才重写）；
 *  - 源没有旁文件（上游内嵌旧格式 / 旧版 deva）→ **清掉目标位置残留的旧旁文件**：新会话是从源整份来的，
 *    旧旁文件里的键属于另一条时间线，留着会按字段判定混进新会话（主文件内嵌缺的字段会从那里补）。
 *
 * `adoptSessionFile` 放在**搬完之后**：它是「用磁盘上的主文件 + 旁文件替换已载入的对象」，旁文件没
 * 就位就调它，会把缓存里的五个字段删掉——下一轮 save 就把空的冷字段写出去，导入的思考 / 摘要整块丢。
 */
function afterCopied(
  srcDir: string,
  dstDir: string,
  safe: string,
  stat: { failed: Failure[] },
  srcNames: string[]
): void {
  const cold = coldFileName(safe)
  let coldReady: boolean
  if (srcNames.includes(cold)) coldReady = copyCold(srcDir, dstDir, safe, stat, srcNames)
  else {
    try {
      rmSync(join(dstDir, cold), { force: true })
      coldReady = true
    } catch (e) {
      coldReady = false
      coldFailure(stat, safe, cold, writeFailureReason(e))
    }
  }
  if (!coldReady) {
    /*
     * 旁文件没就位（复制失败 / 旧旁文件没清掉）：**不 adopt**。adopt 会按「主文件（已换成源的新格式、无
     * 内嵌冷字段）+ 缺失或残留的旁文件」重算缓存——缓存里的冷字段要么被清空、要么混进残留旧值，
     * 下一轮 save 再写出去就把数据改坏了（第二轮审查第 6 条）。保持缓存不动，磁盘没动过旁文件这件事
     * 已经记进 failed，用户重试即可。
     */
    console.warn(`[import] 会话 ${safe} 的冷字段旁文件未就位，跳过缓存替换（等重试）`)
    return
  }
  // 旁文件被这次导入换了 / 清了，强制重读，不能沿用缓存里旧的那份
  const adopt = adoptSessionFile(safe, { reloadCold: true })
  if (adopt.outcome === 'failed') {
    stat.failed.push({ step: 'sessions', id: safe, reason: 'target-unreadable' })
  }
}

/**
 * `updated` 分支的冷字段合并：把源里「目标没有的键」补进来，**只增不改**，重叠键保留目标值。
 *
 * 源两种格式都认：主文件内嵌（上游 / 旧版 deva）打底，旁边有旁文件就用 `attachColdFields` 补齐缺的字段
 * ——复用读端的同一套判定，不另写一份「源格式怎么读」。
 *
 * 落盘走 `saveOutcome`（唯一实现）：它会按新格式把合并结果写进旁文件并更新主文件的 `coldRev`，
 * 也顺带把缓存与索引理顺；这里不自己拼文件。
 *
 * ## 三条不能省的守卫（第二轮审查第 7 条）
 *
 *  - **降级中的目标不合并**：`coldDegradedReason(live)` 非空说明目标冷字段此刻不可信（坏旁文件 / 指纹不符），
 *    而 `writeColdFile` 对降级会话拒写 → 合并进内存却落不了盘，返回 `'merged'` 是假的。直接返回 `'nothing'`。
 *  - **目标某字段形状不合格 → 按空表逐键写入，不整块替换**：整块替换会把目标那批键全丢掉，违反「只增不改」。
 *  - **`added === 0` 不报 `'merged'`**：没有可补的键就什么都不做（也免得白写一次盘）。
 *
 * @returns `'merged'` 合并并落盘成功；`'nothing'` 没有可补的键 / 目标降级 / 源里没有冷字段；
 *   `'source-unreadable'` 源那份读不出来或解析不了（要记进失败清单，不能当作「没有可补」）；
 *   `'failed'` 落盘失败。
 */
function mergeColdAdditive(
  safe: string,
  from: string,
  srcDir: string,
  srcNames: string[]
): 'merged' | 'nothing' | 'failed' | 'source-unreadable' {
  let srcDoc: Record<string, unknown>
  try {
    srcDoc = JSON.parse(readFileSync(from, 'utf8')) as Record<string, unknown>
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'nothing'
    // 源那份此刻读不出来 / 解析不了 → 如实上报（appendSourceTail 刚读过它，正常走不到这里）；不能当作「没有可补」
    return 'source-unreadable'
  }
  const side = coldFileName(safe)
  attachColdFields(srcDoc as unknown as StoredSession, join(srcDir, side))
  if (!srcNames.includes(side) && COLD_FIELDS.every((k) => !coldFieldShapeOk(k, srcDoc[k]))) return 'nothing'
  const live = getSession(safe)
  if (!live) return 'nothing'
  if (coldDegradedReason(live)) return 'nothing'
  const liveDoc = live as unknown as Record<string, unknown>
  let added = 0
  for (const k of COLD_FIELDS) {
    const src = srcDoc[k]
    if (!coldFieldShapeOk(k, src)) continue
    const srcRec = src as Record<string, unknown>
    const dst = liveDoc[k]
    const dstRec = dst && typeof dst === 'object' && !Array.isArray(dst) ? (dst as Record<string, unknown>) : null
    if (!dstRec) {
      // 目标没有这个字段 / 不是表（字符串、null、数组）：按空表处理，逐键写入源的新键
      const next: Record<string, unknown> = {}
      let local = 0
      for (const [key, val] of Object.entries(srcRec)) {
        next[key] = val
        local++
      }
      if (local > 0) {
        liveDoc[k] = next
        added += local
      }
      continue
    }
    // 目标是张表（哪怕个别值类型不对）：保留它已有的键，只补源里多出来的键（只增不改）
    for (const [key, val] of Object.entries(srcRec)) {
      if (key in dstRec) continue // 重叠键保留目标值
      dstRec[key] = val
      added++
    }
  }
  if (added === 0) return 'nothing'
  const outcome = saveOutcome(safe)
  return outcome === 'not-saved' ? 'failed' : 'merged'
}

/** copyCold 的失败条目：`id` 用会话 id（与会话级失败一致），文件名放 `reason` 末尾便于定位。 */
function coldFailure(stat: { failed: Failure[] }, safe: string, name: string, code: string): void {
  stat.failed.push({ step: 'sessions', id: safe, reason: `${code}: ${name}` })
}

/**
 * 复制某个会话的拆分文件（`<id>.compacted-<ts>.jsonl`），**仅当目标没有同名文件时**。
 * 文件名里含 id，所以用 `${safe}.compacted-` 前缀匹配即可，不必解析主 JSON 的 compacted 字段。
 *
 * 源侧静默第 2 处（历史）：以前是 `try { names = readdirSync(srcDir) } catch { return }`——读不出源目录
 * 就直接返回，主会话文件照样复制过去，但它引用的那段早期历史一个都没搬。现在复用主文件那次
 * readdir 的结果（`srcNames`）：同一个目录读两次没有意义，而且每个会话都调一次本函数，
 * 重复报同一条失败只会把失败清单刷成噪声（目录读失败已在 `importSessions` 开头统一报过）。
 */
function copyCompacted(
  srcDir: string,
  dstDir: string,
  safe: string,
  stat: { compacted: string[]; failed: Failure[] },
  srcNames: string[]
): void {
  const prefix = `${safe}.compacted-`
  for (const name of srcNames) {
    if (!name.startsWith(prefix) || !name.endsWith('.jsonl')) continue
    const to = join(dstDir, name)
    const probe = inspectTarget(to)
    if (probe.kind === 'blocked') {
      stat.failed.push({ step: 'sessions', id: name, reason: 'target-blocked' })
      continue
    }
    if (probe.kind === 'unreadable') {
      stat.failed.push({ step: 'sessions', id: name, reason: 'target-unreadable' })
      continue
    }
    if (probe.kind === 'usable') {
      /*
       * 目标已有同名 JSONL。**默认原样保留**：主文件没被源覆盖时，它引用的历史也不该被换掉。
       *
       * 例外是「上次写到一半」：尺寸与源不一致说明那份是残骸（写这段历史时被中断）。
       * 挪开再重写——以前裸 existsSync 会把它当成「已存在」，那段历史此后永远读不全，
       * 而当初的失败只在第一次导入时出现过一次。
       */
      const srcSize = inspectSourceFile(join(srcDir, name))
      if (srcSize.kind !== 'ok') {
        // 源那份此刻读不出来：不知道尺寸，就不动目标已有字节（读失败不代表源更新）
        stat.failed.push({ step: 'sessions', id: name, reason: sourceFileFailureReason(srcSize) ?? SOURCE_FILE_UNREADABLE })
        continue
      }
      if (probe.size === srcSize.size) continue
      const bak = backupBroken(to)
      console.warn(`[import] compacted/${name} 是半截文件（${probe.size}≠${srcSize.size}），已备份为 ${bak} 并重新复制`)
    }
    try {
      copyFileSync(join(srcDir, name), to)
      stat.compacted.push(name)
    } catch (e) {
      // 主文件已在，那段早期历史仍读不出来——属于真失败，别静默吞掉
      stat.failed.push({ step: 'sessions', id: name, reason: writeFailureReason(e) })
    }
  }
}

/**
 * 复制某会话的冷字段旁文件（`<safe>.cold.json`，命名与读写见 services/session-cold.ts）。
 *
 * 与 copyCompacted 的差别只在「目标已有同名文件时怎么办」：
 *  - 拆分历史是只追加的日志（同名即同一段内容），所以只比尺寸、一致就跳过；
 *  - 冷字段是会变的整张表，同名不同内容是常态（源那边又推进了几轮）。所以比**内容**：一样就跳过
 *    （重复导入目标零变化，连 mtime 都不动），不一样才重写——用 `writeFileAtomic` 而不是 `copyFileSync`：
 *    后者先截断再写，写到一半崩溃会把旁文件留成半截，那五个字段就整块降级没了；原子写最坏只是旧值还在。
 *
 * 调用前提与 copyCompacted 不同：只在**源整份覆盖了目标主文件**（copied）时搬，见调用点注释。
 */
function copyCold(srcDir: string, dstDir: string, safe: string, stat: { failed: Failure[] }, srcNames: string[]): boolean {
  const name = coldFileName(safe)
  if (!srcNames.includes(name)) return false
  const to = join(dstDir, name)
  const probe = inspectTarget(to)
  if (probe.kind === 'blocked') {
    coldFailure(stat, safe, name, 'target-blocked')
    return false
  }
  if (probe.kind === 'unreadable') {
    coldFailure(stat, safe, name, 'target-unreadable')
    return false
  }
  const src = inspectSourceFile(join(srcDir, name))
  if (src.kind !== 'ok') {
    // 源那份此刻读不出来 / 不是普通文件：如实上报，不拿它覆盖目标已有的字节
    coldFailure(stat, safe, name, sourceFileFailureReason(src) ?? SOURCE_FILE_UNREADABLE)
    return false
  }
  try {
    const bytes = readFileSync(join(srcDir, name), 'utf8')
    if (probe.kind === 'usable') {
      // 读目标失败按「不知道一样不一样」处理 → 走覆盖（原子写），不必把一次读失败升级成「不写」
      let same = false
      try {
        // silent-ok: 目标读失败时 same 保持 false → 走下面的 writeFileAtomic 用源字节重写（方向是「照源覆盖」，不是「当成一样」跳过）
        same = readFileSync(to, 'utf8') === bytes
      } catch {
        same = false
      }
      if (same) return true
    }
    writeFileAtomic(to, bytes)
    return true
  } catch (e) {
    coldFailure(stat, safe, name, writeFailureReason(e))
    return false
  }
}

/**
 * 读两个会话文件，判目标那份要不要被源覆盖。
 *
 * 读失败单独返回 `read-failed` 而不是塞进某个「不覆盖」的结论：读不出来**不说明源更新**，
 * 也不说明目标有本地内容——只是「不知道」。当作「跳过」会让报告看起来一切正常，
 * 而这个会话实际没同步；记进失败清单，用户才知道有一条没过。
 *
 * 两个文件各自 try：任一读不出就返回 `read-failed`，**不把「读不出」当成「内容不同」**。
 * 这一点很要紧：`JSON.parse` 对半截文件抛错时，若被 catch 成「内容不一样 → 不覆盖」，
 * 用户看到的是「跳过」，而真相是「这条根本没比对过」。
 */
/**
 * 源侧这条会话引用的附件里，有没有「源里有、目标没有」的。
 *
 * 有就说明附件步骤还没备好（或失败），此时**不能**先写主档、更不能 hydrate：否则图片会被降级成
 * 「数据已丢失」的说明文字，而它其实在源里好好躺着。源里本来就没有的 blob 不算——正常载入同样降级。
 */
function missingMedia(srcHome: string, file: string, session: ReturnType<typeof readImportSession>): boolean {
  try { return missingSourceMedia(readImportHistory(file, session) as Message[], srcHome) }
  catch { return true }
}

function decideExistingByFile(from: string, to: string): ExistingDecision | 'read-failed' {
  try {
    const t = readImportSession(to), s = readImportSession(from)
    return decideExisting({ messages: readImportHistory(to, t) }, { messages: readImportHistory(from, s) })
  } catch { return 'read-failed' }
}

/**
 * 把源里多出来的尾部消息追加进目标文件，**其余字段保持目标原值**（P1-②）。
 *
 * 规则（顺序不能换）：
 *  1. 读两份 JSON；任一读不出 / 解析不了 → false（调用方记失败，不静默）；
 *  2. 用 `sourceTail` 算共前缀之后的增量（判据与 `decideExisting` 同一套，不另写比对）；
 *     `null` = 没有可追加的尾部 → false（调用方不得报 updated）；
 *  3. 只改目标对象自己的 `messages`（追加），title / model / compacted / updatedAt 等**一个都不动**；
 *  4. `writeFileAtomic` 落盘（先写 `.tmp` 再 rename，崩溃不会把旧文件截成半截）。
 *
 * ⚠️ **不碰 compacted 指针**：目标若有压缩边界，它的 `messages` 已经是「compacted 之后的那段」，
 * 追加新尾部正好接在那段之后，指针 count 仍然有效（压缩边界之前的消息没变）。若把源的 compacted
 * 指针写进来，count 会指向目标那份被压缩过的历史，加载时就缺段——这正是 ac58de1 在 skipped 分支
 * 避免的事，这里同样不能回退。
 */
function appendSourceTail(from: string, to: string): boolean {
  const t = readImportSession(to), s = readImportSession(from)
  const tail = sourceTail({ messages: readImportHistory(to, t) }, { messages: readImportHistory(from, s) })
  if (!tail || !tail.length) return false
  // Keep the target's compacted bytes and pointer. Only append beyond its complete history.
  const merged = [...t.messages, ...tail]
  writeFileAtomic(to, JSON.stringify({ ...t, messages: merged }, null, 2))
  return true
}

/**
 * 目标位置的状态：
 *  - `absent`：什么都没有，可以写；
 *  - `session`：已有一份**可读且可解析的会话文件**（有 string 类型的 id）——这是唯一能算「已存在、跳过」的状态；
 *  - `blocked`：被目录（或其它非文件）占位，写不进去。硬要写只会抛异常，而「跳过」会把它伪装成「本来就有」；
 *  - `broken`：读到了、但内容不是一份会话（没有 id / 半截 JSON / 别的东西）。覆盖才是正确做法
 *    （旧内容本来也读不出来，留着只会让这个会话永远进不来）——但覆盖前要先备份，见调用方；
 *  - `unreadable`：**读失败**（EACCES / EBUSY / EPERM / EMFILE）。文件很可能完全正常，只是此刻打不开
 *    （Windows 上杀毒 / 索引服务扫盘是常见原因）。**绝不能覆盖**——覆盖会毁掉一份能用的会话，而且
 *    `copyFileSync` 非原子（先截断），写到一半失败连旧内容也没了。
 *
 * 「存在但异常」的前置判断统一走 `inspectTarget`（与 mergeDir / copyAssoc / copyCompacted 同一份逻辑）：
 * 那里已经判过「没有 / 被占位 / 打不开」，这里只补会话特有的一步——内容能不能解析成会话。
 *
 * ⚠️ 以前 `readFileSync` 与 `JSON.parse` 共用一个 catch，于是「读失败」和「内容坏」被合成 `broken`，
 * 短暂被占用的正常会话会被源文件顶掉，报告还记成 `copied`（用户看到「新增 1」，零异常信号）。
 */
function targetState(to: string): 'absent' | 'session' | 'blocked' | 'broken' | 'unreadable' {
  const probe = inspectTarget(to)
  if (probe.kind !== 'usable') return probe.kind
  let raw: string
  try {
    raw = readFileSync(to, 'utf8')
  } catch {
    // 探测能打开、读却失败（探测与读之间被别的进程抢走）：同样是「不知道」，不覆盖
    return 'unreadable'
  }
  try {
    const parsed = JSON.parse(raw) as { id?: unknown }
    return typeof parsed?.id === 'string' && parsed.id ? 'session' : 'broken'
  } catch {
    return 'broken' // 真的读到了、但解析不了：半截文件之类，覆盖合理（但要先备份）
  }
}