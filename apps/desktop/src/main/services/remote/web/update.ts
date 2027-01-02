import type { PlusUpdateActResult, PlusUpdateOp } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import type { UpdateMode, UpdateState } from '../../../../shared/update'
import { canCheckUpdate, canDownloadUpdate, cancelUpdate, checkUpdate, downloadUpdate, installUpdate, setAcceptPreview, updateSnapshot } from '../../updater'
import { DeltaFeed } from './delta-feed'

/**
 * 手机端远程更新（#140 / #155）：把主进程 updater 的状态同步给手机，并把手机的 check / download / install /
 * set-accept-preview 操作交给同一套 updater 函数（不绕过它的 phase 守卫）。
 *
 * ## 帧
 *  - 快照与增量同型：`plus_update`（rev + version + installMode + state）。hello / refresh 后发快照，
 *    之后 updater 状态变化经 onUpdateState → schedule 去抖后发增量；增量只跟 state（version/installMode
 *    进程内恒定），state 没变（重复 set 同一 phase）不发帧。`state` 里的 `acceptPreview`（#155）也参与
 *    增量比较，开关一变就会推。
 *  - 回执 `plus_update_act_result` 只回发起连接。
 *
 * ## 不做
 * 不在服务端拦截 installMode !== 'auto' 的 install（phase 守卫仍由 updater 管）；不后台定时检查更新。
 */

/** 更新状态去抖：下载进度最多约 3 帧/秒。 */
const UPDATE_DEBOUNCE_MS = 300

/** `config:changed` 的 keys 里哪些与更新设置有关（#155：「接收预览版更新」在 config.json 的 `update` 段）。 */
export function updateChangedByKeys(keys: readonly string[]): boolean {
  return keys.includes('update')
}

/** 更新下发状态（快照 / 增量共用）。 */
export interface UpdateFeedState {
  version: string
  installMode: UpdateMode
  state: UpdateState
}

/** 基线 = state 的 JSON 串（只比 state，version / installMode 进程内不变）。 */
export type UpdateBaseline = string

/**
 * 更新状态下发的状态机：管 rev（单调递增，客户端只认更大的）、基线（算增量）与去抖（见 `DeltaFeed`）。
 * `broadcast()` 由 adapter 给：一条已认证连接都没有时返回 null（不发、也不动基线，等下次 hello 推快照）。
 */
export class UpdateFeed extends DeltaFeed<UpdateFeedState, UpdateBaseline> {
  protected readonly debounceMs = UPDATE_DEBOUNCE_MS

  protected readState(): UpdateFeedState {
    return updateSnapshot()
  }

  protected snapshotFramesFor(st: UpdateFeedState, rev: number, rid?: string): WebServerFrame[] {
    return [
      {
        t: 'plus_update',
        ...(rid ? { rid } : {}),
        rev,
        version: st.version,
        installMode: st.installMode,
        state: st.state
      }
    ]
  }

  protected baselineFor(st: UpdateFeedState): UpdateBaseline {
    return JSON.stringify(st.state)
  }

  protected deltaFrame(base: UpdateBaseline, st: UpdateFeedState, nextRev: () => number): WebServerFrame | null {
    if (base === JSON.stringify(st.state)) return null
    return {
      t: 'plus_update',
      rev: nextRev(),
      version: st.version,
      installMode: st.installMode,
      state: st.state
    }
  }
}

/* ───────────── 写操作（plus_update_act） ───────────── */

/**
 * `plus_update_act` 的通道处理：按 op 调 updater 导出的函数，回 `plus_update_act_result`（只回发起连接）。
 *  - rid 缺 → 现有 `err` 帧（没法关联回执）；
 *  - op 不在白名单 → bad-op；
 *  - download 且 installMode !== 'auto' → unsupported（不触发 shell.openExternal，浏览器下载由用户在电脑上做）；
 *  - install 先按 updateSnapshot() 的 phase 判断（与 updater 的守卫同源）：不是 downloaded → busy；
 *    通过则先发 ok 回执，再等 300ms 触发 installUpdate()（quitAndInstall 会拉起安装程序，回执要先发出去）；
 *  - set-accept-preview 必须带布尔 `acceptPreview`，缺 / 非布尔 → invalid（不写 config）；写设置失败 → error；
 *    成功后 updater 会推新的 `plus_update` 增量，手机界面以快照里的 `acceptPreview` 为准；
 *  - cancel（#285）：取消在途下载；当前没在下载 → busy；成功回 ok，状态回 idle 由 plus_update 推回。
 *  - check / download（#190）：先按 updater 的同步守卫（canCheckUpdate / canDownloadUpdate，与函数内守卫同源）
 *    判能否受理：不能 → busy；能 → **先回 ok 回执再后台执行** checkUpdate / downloadUpdate（下载整包约 5 分钟，
 *    手机端等回执只有 20 秒）；进度与结果由 updater 的 plus_update 推送。
 */
export function handlePlusUpdateAct(
  send: (f: WebServerFrame) => void,
  rid: unknown,
  op: unknown,
  acceptPreview?: unknown
): void {
  if (typeof rid !== 'string' || !rid) {
    send({ t: 'err', code: 'bad_request', message: 'plus_update_act 缺少 rid，无法回执' })
    return
  }
  const reply = (result: PlusUpdateActResult): void => send({ t: 'plus_update_act_result', rid, result })
  if (op !== 'check' && op !== 'download' && op !== 'install' && op !== 'cancel' && op !== 'set-accept-preview') {
    reply({ ok: false, error: 'bad-op', message: `不认识的操作：${String(op)}` })
    return
  }
  const act: PlusUpdateOp = op
  void (async () => {
    try {
      if (act === 'set-accept-preview') {
        if (typeof acceptPreview !== 'boolean') {
          reply({ ok: false, error: 'invalid', message: 'acceptPreview 必须是 true 或 false' })
          return
        }
        if (setAcceptPreview(acceptPreview)) reply({ ok: true })
        else reply({ ok: false, error: 'error', message: '保存设置失败，开关未改动' })
        return
      }
      if (act === 'cancel') {
        // #285：取消在途下载（状态回 idle、不报错）。没在下载 / 已取消 → busy（手机端按无操作处理）。
        if (cancelUpdate()) reply({ ok: true })
        else reply({ ok: false, error: 'busy', message: '当前没有正在进行的更新下载' })
        return
      }
      const snap = updateSnapshot()
      if (act === 'download' && snap.installMode !== 'auto') {
        reply({ ok: false, error: 'unsupported', message: '当前安装方式不支持应用内下载更新，请在电脑上操作' })
        return
      }
      if (act === 'install') {
        if (snap.state.phase !== 'downloaded') {
          reply({ ok: false, error: 'busy', message: '更新还没下载完成，暂时不能安装' })
          return
        }
        reply({ ok: true })
        setTimeout(() => {
          void installUpdate()
        }, 300)
        return
      }
      if (act === 'check' || act === 'download') {
        if (!(act === 'check' ? canCheckUpdate() : canDownloadUpdate())) {
          reply({ ok: false, error: 'busy', message: '当前更新状态不能执行这个操作' })
          return
        }
        // 先回执、再后台执行（#190）：动作本身可能跑几分钟，回执不能等它结束；结果与进度由 plus_update 推送。
        reply({ ok: true })
        const run = act === 'check' ? checkUpdate() : downloadUpdate()
        void run.catch((e) => {
          const message = (e as Error)?.message ?? String(e)
          console.warn(`[remote-web] plus_update_act ${act} 后台执行异常（rid ${rid}）：${message}`)
        })
        return
      }
    } catch (e) {
      const message = (e as Error)?.message ?? String(e)
      console.warn(`[remote-web] plus_update_act 执行异常（rid ${rid}）：${message}`)
      reply({ ok: false, error: 'error', message })
    }
  })()
}
