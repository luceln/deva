import { useCallback, useEffect, useRef, useState } from 'react'
import { boardApi } from './board-api'
import { useI18n } from '../i18n/i18n'
import type { BoardProjectLite } from './BoardProjectPicker'

/** 自己刚 reload 过之后，多近的广播视为「同一次操作的回声」而跳过（毫秒）。 */
const SELF_OP_WINDOW_MS = 300

/** 当前项目存在哪。**localStorage 而不是组件 state**：切到别的 tab 时 `BoardPane` 会卸载，
 *  放 state 里会丢；用户切回来发现项目被重置成默认，最容易让人以为「卡丢了」。 */
const LS_KEY = 'board.currentProject'

function readStored(): string | null {
  try {
    return localStorage.getItem(LS_KEY)
  } catch {
    /* 隐私模式 / 存储被禁：当作没存过，回落到第一个项目。**不要抛**——
       一个读不到偏好不该让整个看板白屏。 */
    return null
  }
}

function writeStored(id: string): void {
  try {
    localStorage.setItem(LS_KEY, id)
  } catch {
    /* 同上：存不进去只是「下次不记得」，不影响这次使用。 */
  }
}

/** 零项目时给选择器用的虚拟占位 id。它不是真实项目，不能作为 projectId 传给写接口。 */
const VIRTUAL_DEFAULT_ID = 'default'

/** 项目条目 + 界面私有的占位标记；`isVirtual` 不会来自主进程。 */
type BoardProjectEntry = BoardProjectLite & { isVirtual?: true }

/**
 * 多项目：列表 + 当前项目 + 切换。
 *
 * 抽成 hook 是为了让 `BoardPane.tsx` 少长几行 —— 那个文件 790 行，AGENTS.md 硬线 800。
 * 这里只管「哪个项目是当前的」，**不碰卡、不碰详情页**：切换时要清的那些东西
 * （选中卡 / 打开的详情页）由 `BoardPane` 在 `onPick` 里做，因为只有它知道
 * 那些状态叫什么。
 *
 * ## 当前项目为什么会「回落」
 *
 * 存着的 id 可能指向一个已被归档或删除的项目（另一个窗口删的、或自己刚删的）。
 * 这时**必须回落到第一个未归档项目**，不能停在空板上 —— 空板会让人以为卡全没了。
 *
 * ## 零项目时的虚拟占位
 *
 * 主进程按设计不会凭空建默认项目，空 DEVA_HOME 的 `listProjects()` 正常返回 `[]`。
 * 选择器仍需要一个可展示的当前项，所以界面放一个带 `isVirtual` 标记的占位。
 * 调用方通过 `isVirtualDefault` 得知当前项是否这个占位，建卡时必须省略 `projectId`。
 */
export function useBoardProjects(): {
  projects: BoardProjectLite[]
  currentId: string
  /** 当前项目是零项目时的虚拟占位，不是主进程里的真实项目。 */
  isVirtualDefault: boolean
  reload: () => Promise<void>
  pick: (id: string) => void
} {
  const [projects, setProjects] = useState<BoardProjectEntry[]>([])
  const [currentId, setCurrentId] = useState<string>(() => readStored() ?? VIRTUAL_DEFAULT_ID)
  const { t } = useI18n()
  /** 上一次 reload 的**发起**时刻 + 那次的结果 Promise，供短窗口内复用（见下方去重注释）。 */
  const lastReloadAt = useRef(0)
  const lastReloadPromise = useRef<Promise<void> | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    /* ── 短窗口复用：同一次用户操作只拉一遍 ──
     *
     * 一次界面写操作会产生**两次** reload 请求：
     *   1. 主进程在 IPC 返回**之前**就 `emitChanged()` 广播了 → 订阅 effect 先到，发一次；
     *   2. IPC 返回后界面自己 `onChanged()` → 再发一次。
     * 实测间隔 **4ms**，内容完全相同（两边都是 `listProjects(false)`）。
     *
     * **关键：广播先到、`onChanged` 后到。** 所以判据不能写在广播回调里
     * （那一刻还没人拉过，「刚拉过吗」必为否）；只能放在 `reload` 入口 ——
     * 窗口内已有结果就直接复用它，不再发第二次 IPC。
     *
     * 复用而非「跳过」也同样安全：后到的那次本来就只想确认「列表是最新的」，
     * 而复用的正是几毫秒前刚拉到的最新快照。
     */
    const now = Date.now()
    if (lastReloadPromise.current && now - lastReloadAt.current < SELF_OP_WINDOW_MS) {
      return lastReloadPromise.current
    }
    lastReloadAt.current = now
    const p = (async (): Promise<void> => {
      let list: BoardProjectEntry[] = []
      try {
        /* **只取未归档的**：归档项目的语义是「退出默认视图」，仍能恢复但不该出现在选择器里。
           归档管理留给设置/管理弹层（`listProjects(true)` 在那用）。 */
        list = (await boardApi().listProjects(false)) as BoardProjectEntry[]
      } catch {
        /* 通道未注册 / 主进程异常：保持上一次的列表，不要清空 ——
           清空会让界面突然变成「零项目」的空态，比「列表没刷新」更吓人。 */
        return
      }
      /* 主进程零项目（空 DEVA_HOME 的正常返回）时，给选择器一个带 `isVirtual`
         标记的虚拟占位。它只供界面展示，**不是真实项目**：建卡时传它的 id
         会被主进程按「项目不存在」拒绝，调用方必须省略 `projectId`。 */
      if (list.length === 0) {
        list = [
          {
            id: VIRTUAL_DEFAULT_ID,
            name: t('cf.board.projectDefaultName'),
            root: null,
            createdAt: 0,
            isVirtual: true
          }
        ]
      }
      setProjects(list)
      /* 当前项目不在列表里（被归档 / 被删）：回落到第一个。
         `setCurrentId` 里做判断而不是依赖 effect，避免多渲染一轮空板。 */
      setCurrentId((cur) => {
        if (list.some((p) => p.id === cur)) return cur
        const next = list[0]?.id ?? VIRTUAL_DEFAULT_ID
        writeStored(next)
        return next
      })
    })()
    lastReloadPromise.current = p
    return p
    /* `t` 进依赖：项目名的占位文案跟着语言变。`t` 本身在 i18n 里是稳定引用，
       不会因此每次重渲染都重建 `reload`。 */
  }, [t])

  useEffect(() => {
    void reload()
  }, [reload])

  /* ── 项目广播：外部改动（别的窗口 / AI 建项目 / 后台任务）也能让选择器更新 ──
   *
   * ## 为什么收到广播后**重新拉一次**，而不是直接用推来的数组
   *
   * 广播里的 `projects` 是主进程 `listProjects(true)` —— **含已归档**，这是给管理弹层
   * 那种「要显示已归档分区」的消费方准备的。而本 hook 的列表要喂给**看板选择器**，
   * 那里只该有未归档项目。直接 `setProjects(pushed)` 会把已归档项目塞进选择器
   * （用户会看到一个「已经收起来」的项目又出现在下拉里）。
   *
   * 所以这里只把广播当成**变更信号**，过滤规则仍由 `reload()` 里那一处定义 ——
   * 「哪些项目该出现在选择器里」只有一个地方说了算。
   *
   * 代价是多一次 IPC 往返；相对于「两个地方各判一次、某次改漏」的风险，这个代价值得。
   *
   * ## 去重：自己操作会双载，判据放在 `reload` 入口
   *
   * 一次界面写操作产生两次 reload（广播先到、`onChanged` 后到，实测间隔 4ms），
   * 具体处理见 `reload` 开头的「短窗口复用」注释。
   *
   * **为什么不反过来**（「保留广播、去掉界面的 onChanged」）：`onChanged` 是写操作
   * **成功后的同步确认**，界面要在它之后做后续动作（关弹层、重置编辑态）；
   * 而广播是异步的、主进程写盘失败也照发（它描述内存态）。把后续动作挂在广播上，
   * 一旦哪天广播被节流或丢失，界面流程就断了。**广播只负责「别人改了」这件事。**
   *
   * 副作用：外部变更若恰好落在自己操作后的 300ms 内，会复用那次结果而漏掉。
   * 300ms 远小于人手动做第二个操作的时间；真漏了也在下次变更时补上。
   */
  useEffect(() => {
    /* **能力探测，不是 try/catch**：旧 preload / 隔离环境里可能没有 `onProjectsChanged`。
       缺失时直接调会抛 TypeError，把整个 effect 打断 —— 实测症状是
       `destroy is not a function` + `BoardPane` 整块白屏崩溃。这里判掉「有没有这个函数」：
       没有就不订阅，选择器仍能靠 `reload` 拉到真实项目或虚拟占位。 */
    const api = boardApi() as ReturnType<typeof boardApi> & {
      onProjectsChanged?: (cb: () => void) => unknown
    }
    if (typeof api.onProjectsChanged !== 'function') return undefined
    /* **还要判返回值**：旧 preload（改了没重启 dev，见记忆 p_2f476d4e）里这个方法
       存在但返回的是 Promise/object 而不是取消函数。直接 `return off` 会让 React 在
       卸载时调 `destroy()` —— 实测报 `destroy is not a function`，整个 `BoardPane` 白屏。
       判返回值类型，不是函数就不把它的结果交给 React。 */
    const off: unknown = api.onProjectsChanged(() => {
      /* 去重不在这里做：判据在 `reload` 入口（广播可能比 `onChanged` 先到，见那里的注释）。 */
      void reload()
    })
    if (typeof off !== 'function') return undefined
    /* **必须返回取消订阅**：`BoardPane` 切 tab 就卸载，不取消会让 ipcRenderer 上的
       listener 一直累加（同一个 channel 每切一次多一个），最后一次操作触发 N 次 reload。 */
    return off as () => void
  }, [reload])

  const pick = useCallback((id: string) => {
    setCurrentId(id)
    writeStored(id)
  }, [])

  /* 首次 listProjects 返回前，存着的 id 或初始回落值若正好是 `default`，也按虚拟占位
     处理：真项目 id 由主进程用 randomUUID 生成，不会撞上这个保留值。真正列出项目后，
     只有仍带 `isVirtual` 标记的条目才算占位，真实项目即使 id 恰好叫 default 也照常传 id。 */
  const hasRealDefault = projects.some((p) => p.id === VIRTUAL_DEFAULT_ID && !p.isVirtual)
  const isVirtualDefault = currentId === VIRTUAL_DEFAULT_ID && !hasRealDefault

  return { projects, currentId, isVirtualDefault, reload, pick }
}

/**
 * 建卡时把当前项目塞进去。
 *
 * **为什么要有这层**：`boardApi().create()` 不带 `projectId` 时主进程不写该字段，
 * 读取侧按 `DEFAULT_PROJECT_ID` 解释；传了错误 id 则会被拒绝。所以在 B 项目下建卡
 * 必须带上真实 projectId，否则卡只会在默认项目下冒出来。这个字段必须在**每一处**
 * 建卡调用上带对，散着写迟早漏一处。包一层之后，「当前项目」只有这一个来源。
 *
 * **虚拟占位例外**：`isVirtualDefault = true` 时当前项目只是界面占位，传 `'default'`
 * 会被主进程按「项目不存在」拒绝；这时必须显式省略 `projectId`，让读取侧按默认口径解释。
 *
 * 放这里而不是 `BoardPane`：那个文件已经贴着 800 行硬线，多一行都是负债。
 */
export async function createCardInProject(
  projectId: string,
  input: Parameters<ReturnType<typeof boardApi>['create']>[0],
  isVirtualDefault: boolean
): ReturnType<ReturnType<typeof boardApi>['create']> {
  if (isVirtualDefault) {
    const payload = { ...input }
    delete payload.projectId
    return boardApi().create(payload)
  }
  return boardApi().create({ ...input, projectId })
}
