import type { WebServerFrame } from '../../../../shared/remote-web'

/**
 * 手机端 plus 扩展只读下发的状态机基类：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖。
 *
 * 看板 / 成员 / 待确认请求三个 Feed 的状态机逐字相同，只有「取哪份状态、整份快照发什么帧、
 * 怎么比出增量」不同：抽到这里一份，子类只实现四个钩子，`snapshotTo` / `schedule` / `stop` 共用。
 *
 * `broadcast()` 由 adapter 给：返回「把一帧发给所有已认证连接」的函数；一条连接都没有时返回 null
 * （这时不发、也不动基线——等下次连接来时 hello 会推整份快照）。
 *
 * `models.ts` 的 ModelsFeed 不继承这里：它的状态要异步读（密钥有无），flush 另有 pending / running
 * 重排与 rev 竞态判定，状态机不同形。
 */
export abstract class DeltaFeed<TState, TBaseline> {
  /** 去抖时长（毫秒）：各 Feed 按自己的变化频率给常量（当前三个都是 300）。 */
  protected abstract readonly debounceMs: number

  private rev = 0
  private base: TBaseline | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private stopped = false

  constructor(private readonly broadcast: () => ((f: WebServerFrame) => void) | null) {}

  /** 当前状态（只读）。 */
  protected abstract readState(): TState

  /** 整份快照要发的帧：看板按批分多帧，其余一帧。`rev` 由基类递增后传入。 */
  protected abstract snapshotFramesFor(st: TState, rev: number, rid?: string): WebServerFrame[]

  /** 把状态压成基线摘要，供下一次算增量。 */
  protected abstract baselineFor(st: TState): TBaseline

  /**
   * 与基线比：没有变化返回 null；有变化返回增量帧。`nextRev()` 只在真有变化时调一次，
   * 保证 rev 只在发帧时递增。
   */
  protected abstract deltaFrame(base: TBaseline, st: TState, nextRev: () => number): WebServerFrame | null

  /** 给一条连接发整份快照（hello / refresh / 客户端显式请求），并把基线挪到这一份。 */
  snapshotTo(send: (f: WebServerFrame) => void, rid?: string): void {
    const st = this.readState()
    const rev = ++this.rev
    for (const f of this.snapshotFramesFor(st, rev, rid)) send(f)
    this.base = this.baselineFor(st)
  }

  /** 状态变了：去抖后只推变化的部分。 */
  schedule(): void {
    if (this.stopped || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      this.flush()
    }, this.debounceMs)
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private flush(): void {
    if (this.stopped) return
    const send = this.broadcast()
    // 没连接不发；没基线说明还没有任何连接收到过快照（hello 里已发过，正常走不到）——两种情况都等下次连接再说。
    if (!send || !this.base) return
    const st = this.readState()
    const frame = this.deltaFrame(this.base, st, () => ++this.rev)
    if (!frame) return
    send(frame)
    this.base = this.baselineFor(st)
  }
}
