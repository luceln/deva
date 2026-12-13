import { watch, type FSWatcher } from 'fs'
import { basename } from 'path'
import { configPath, configWriteDiagnostics, getDevaHome, publishConfigChanged, reloadConfigFromDisk } from './config'

/** 一串文件事件（原子写的 tmp + rename 会连发数个）合并成一次重读的防抖时长。 */
const WATCH_DEBOUNCE_MS = 300

/**
 * 监听 `config.json`，外部改动后重载内存态并通知渲染层。
 *
 * ## 为什么需要它
 *
 * `config.ts` 的 `ensureLoaded()` 在进程内**只读一次盘**。magpie 之类的插件把模型写进 `config.json` 后，
 * 主进程内存里还是旧那份：模型列表刷不出来，而且主进程的可用性判定（`model-availability` /
 * `model-resolve` 都走 `getConfig()`）也认为那些模型不存在，连发送都会被拦下。用户只能重启。
 *
 * magpie 对每个 Agent 的约定是「Agent 启动时读配置，下一个会话就生效」。这里把「读」的时机
 * 从进程启动扩展到配置变化，那个约定才真正成立。
 *
 * ## 三个必须这样写的地方
 *
 * **监听目录，不监听文件。** `writeFileAtomic` 是 tmp + rename，rename 之后原来那个文件句柄指向的
 * 已经是旧 inode，继续盯着它再也收不到事件。magpie 自己也踩过同一个坑。代价是目录里其它文件
 * （`.tmp`、对话索引）的事件也会进来，故按文件名过滤。
 *
 * **比内容，不比事件。** 本进程写盘同样会触发事件。`reloadConfigFromDisk()` 回报哪些顶层键的值
 * 真的变了，没变就到此为止、不广播——否则「广播 → 渲染层重载 → 回写 → 写盘 → 再触发」会转成
 * 自激循环（`config.ts` 的注释里对此有告警）。
 *
 * **读不出来时不清空内存。** 文件不存在或正在被替换时读到 ENOENT 属于瞬态，默认语义会清空内存，
 * 那会让全库会话被判 missing、体检拒绝所有发送。故这里传 `keepOnMissing`，由它保留上一份可用配置。
 *
 * - 监听出错即整体停止并退回「重启才生效」，不在这里反复重试。
 * - `persistent: false` 与 `skills.ts` 的监听保持一致，不额外拖住进程退出。
 */
export function startConfigWatcher(): void {
  const dir = getDevaHome()
  const target = basename(configPath())

  let timer: NodeJS.Timeout | null = null
  let watcher: FSWatcher | null = null

  const stop = (err: unknown): void => {
    console.warn('[config] 配置文件监听已停止，外部改动需重启才能生效：', err)
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    watcher?.close()
    watcher = null
  }

  const sync = (): void => {
    const result = reloadConfigFromDisk({ keepOnMissing: true })
    if (!result.ok) {
      // 内容在但解析不了，或文件瞬时读不到：保留上一份可用配置，只记一条。下次事件会再来。
      console.warn('[config] 外部改动未接管，保留当前配置：', result.reason)
      return
    }
    if (result.changedKeys.length === 0) {
      /*
       * 读到了、但顶层内容与内存一模一样 —— 不广播。
       *
       * 这条分支是外部改动「静默消失」的主要位置，必须留痕：任何一次 `config:set` 都会先走
       * `config.ts` 的 `rereadForWrite()`，把磁盘内容接管进内存，等这里的文件事件到达时 diff 已经为空。
       * 那种情况下补发广播的责任在 `setConfigDetailed`（写盘后补一次 `config:changed`），这里只记录、
       * 不再发，否则同一次改动会被广播两遍。
       *
       * 记的是「重读到哪些顶层键」与「其中哪些命中 `lastWritten` 基线」：全都命中 = 这确实是自己写的，
       * 有没命中的键 = 有内容是被别处接管进来的，值得追。
       */
      const diag = configWriteDiagnostics()
      const noBaseline = diag.keys.filter((k) => !diag.baselined.includes(k))
      console.info(
        `[config] config.json 有事件，但顶层内容与内存一致（不广播）：键 ${diag.keys.length} 个，` +
          `命中 lastWritten 基线 ${diag.baselined.length} 个，无基线 [${noBaseline.join(', ')}]`
      )
      return
    }
    // 窗口是否还在由 registerConfigIpc 里的订阅者判断，这里不重复检查。
    publishConfigChanged({ keys: result.changedKeys, source: 'external' })
  }

  const schedule = (): void => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      try {
        sync()
      } catch (e) {
        // 单次同步失败不该停掉监听：下一次写盘还会再来一次事件。
        console.warn('[config] 重载配置失败：', (e as Error)?.message ?? e)
      }
    }, WATCH_DEBOUNCE_MS)
  }

  try {
    // 目录不存在时 getDevaHome 已尝试创建；真的建不出来就不监听，退回启动读一次的行为。
    watcher = watch(dir, { persistent: false }, (_event, filename) => {
      // filename 为空 = 事件缓冲溢出、细节丢失，只能当作有变化处理。
      if (filename && filename !== target) return
      schedule()
    })
    watcher.on('error', stop)
  } catch (e) {
    stop(e)
  }
}
