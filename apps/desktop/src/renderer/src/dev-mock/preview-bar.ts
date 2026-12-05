/**
 * 「预览态」调试浮层 —— **只在纯浏览器预览（dev-mock 假桥）里挂载，真机 Electron 不存在**。
 *
 * ## 为什么要放在 dev-mock 而不是产品组件里
 *
 * 调试设施若混进产品组件（`BoardCloseout.tsx` 里 conditional render 一条切换条），预览看到的
 * 界面就与真机不一致了——用户的原话是「现在会导致预览的前端ui+mock跟实际真机不一致」。
 * 大厂做法一致：**状态注入点放在数据层/网络层，组件代码一行不改**。所以这里用原生 DOM
 * 挂一个浮层，产品侧不知道它的存在。
 *
 * ## 只在结项屏出现
 *
 * 这块浮层只对结项候选的三态有意义，挂在看板 / 对话 / 设置上纯属噪音（用户就是这么反馈的）。
 * 但 dev-mock 里拿不到路由状态，也不该依赖路由实现（这个仓的视图切换方式不统一）。
 * 所以**只看 DOM 事实**：等结项屏的根节点 `.bd__closeout` 存在就显示，不存在就隐藏。
 *
 * 用 `MutationObserver` 而不是轮询：视图切换必然伴随 DOM 增删，observer 是被动通知，
 * 不需要定时器、不会在后台空转、也不存在「间隔多密才够」的取舍。
 * 回调里用 `requestAnimationFrame` 合并同一帧内的多次变更（切页时常一次改很多节点）。
 *
 * 它做的只有两件事：
 *   1. 设置 `window.__closeoutMode`（`dev-mock/bridge.ts` 的 `closeoutCandidates` 假实现读它）
 *   2. 点一下产品自己的「重新分析」按钮——**用文案匹配找按钮再 `.click()`**，
 *      这是 E2E 测试的常规手法，零耦合。
 *
 * ⚠️ 这里硬编码中文按钮文案：本文件是预览工具，不进产品、不走 i18n。产品文案若改名要同步这里。
 */

/** 三态。`bridge.ts` 的 closeoutCandidates 假实现按 `ok` / `fail` / `partial` 分支。 */
type PreviewMode = 'ok' | 'fail' | 'partial'

const MODES: Array<{ mode: PreviewMode; label: string }> = [
  { mode: 'ok', label: '正常' },
  { mode: 'fail', label: '失败' },
  { mode: 'partial', label: '空组' }
]

/**
 * 结项屏的根节点选择器（`BoardCloseout.tsx` 的 `<main className="cf-conv bd bd__closeout">`）。
 *
 * 为什么用这个而不是「确认入库」按钮文案：`.bd__closeout` 是**结构上的屏标记**，
 * 结项屏的分析过渡态和候选态都用它（`BoardCloseout.tsx:340` 与 `:375`），
 * 意味着「正在结项」这件事一发生浮层就该在——不用等候选渲染完。
 * 按钮文案会随 i18n / 文案调整变化，结构类名不会。
 */
const CLOSEOUT_ROOT_SELECTOR = '.bd__closeout'

/**
 * 产品侧「重新分析」按钮的文案（`cf.board.closeoutReanalyze` 的中文值）。
 * 换成英文界面时这里要跟着改；失败态里也是这个文案（降级行内与 allbar 共用一个词条）。
 */
const REANALYZE_LABEL = '重新分析'
/** 覆盖确认弹窗的确认按钮文案（`DialogProvider` 的默认 confirmText）。 */
const CONFIRM_LABELS = ['确定', '确认']

const current = (): PreviewMode => {
  const v = (globalThis as { __closeoutMode?: string }).__closeoutMode
  return v === 'fail' || v === 'partial' ? v : 'ok'
}

/** 找页面上某个文案的可点按钮（按可见性 + 未禁用筛）。 */
function findButtonByText(labels: string[]): HTMLButtonElement | null {
  const candidates = Array.from(document.querySelectorAll('button'))
  for (const b of candidates) {
    const text = (b.textContent ?? '').trim()
    if (!labels.includes(text)) continue
    if (b.disabled) continue
    const r = b.getBoundingClientRect()
    /* 只在屏幕上有实际尺寸的才算（避免点到 display:none 的隐藏按钮）。 */
    if (r.width === 0 || r.height === 0) continue
    return b
  }
  return null
}

/**
 * 点产品自己的「重新分析」，把三态变化喂进真实链路。
 *
 * 分两步等：
 *  1. 点「重新分析」
 *  2. 若出现覆盖确认弹窗（用户改过候选时才有），点它的确认按钮
 *
 * 用轮询而不是固定 sleep：确认框是异步渲染的，固定时长在不同机器上会时不时点空。
 */
async function triggerReanalyze(): Promise<void> {
  const retry = async (fn: () => boolean, tries: number, gap: number): Promise<boolean> => {
    for (let i = 0; i < tries; i++) {
      if (fn()) return true
      await new Promise((r) => setTimeout(r, gap))
    }
    return fn()
  }

  /* 1) 找到并点「重新分析」。结项页没开（还在看板）时找不到——静默返回，
        用户回到结项页自然会用新模式发请求。 */
  const clicked = await retry(() => {
    const b = findButtonByText([REANALYZE_LABEL])
    if (!b) return false
    b.click()
    return true
  }, 8, 120)
  if (!clicked) return

  /* 2) 改过候选时 product 会先弹覆盖确认：给一点时间让它出现，出现就点确认。 */
  await new Promise((r) => setTimeout(r, 260))
  await retry(() => {
    const b = findButtonByText(CONFIRM_LABELS)
    if (!b) return false
    b.click()
    return true
  }, 6, 120)
}

/** 挂载浮层。重复调用（HMR）时先清旧的，避免叠两层。 */
export function mountPreviewBar(): void {
  if (typeof document === 'undefined') return
  const existing = document.getElementById('deva-preview-bar')
  if (existing) existing.remove()

  const bar = document.createElement('div')
  bar.id = 'deva-preview-bar'
  /* 默认隐藏：只有结项屏出现时才显示（见文件头「只在结项屏出现」）。 */
  bar.style.display = 'none'
  /**
   * 内联样式，不依赖任何产品 CSS 类（产品 CSS 一改就会漂移）。
   *
   * ## 位置：左下，`left:88px / bottom:8px`
   *
   * 实测过 7 个页面（看板 / 卡详情 / 结项屏 / 设置 / 对话 / 任务 / 成员）× 4 种视口宽度
   * （1696 / 1440 / 1280 / 1100），用「密集采样 + 命中的祖先是否可交互」扫过整块矩形：
   * **0 处遮挡**。
   *
   * 为什么不能用右下角（最初的实现就是右下）：结项屏底部操作条（「取消」「确认入库」）
   * 正好在右下 `x 1578-1680, y 1063-1089`，浮层压住「确认入库」——用户点不动按钮，
   * CDP 也直接报「元素被其他内容挡住（挡在上面的是 button "空组"）」。
   * 为什么不能底部居中：对话 / 任务 / 成员页的输入区按钮在底部中间，会压住 27 个采样点。
   * 为什么不能左上：面包屑那一行（「返回看板」`x 68-156, y 7-33`）就在那儿。
   *
   * 为什么左下这块是空的：左侧导航栏固定 56px 宽，导航项最高到 y≈1089 但只占 `x 8-48`；
   * 从 x=88 起就出了导航栏，而页面内容的底部左侧在该高度是留白（内容都有 padding）。
   *
   * ## `pointer-events` 只落在按钮上
   *
   * 容器本身 `pointer-events:none`，只有按钮 `auto`：即使将来位置真的与某个控件重叠，
   * 浮层也只有那 3 个按钮大小的热区会拦截点击，其余区域照常穿透给下面的产品控件。
   */
  bar.setAttribute(
    'style',
    [
      'position:fixed',
      'left:88px',
      'bottom:8px',
      'z-index:2147483000',
      /* display 由 observer 控制，这里写初值 hidden；其余属性一次性设好。 */
      'display:none',
      'align-items:center',
      'gap:8px',
      'padding:6px 10px',
      'border-radius:10px',
      'background:rgba(20,20,24,.86)',
      'color:#e8e8ea',
      'font:12px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif',
      'box-shadow:0 6px 20px rgba(0,0,0,.3)',
      'backdrop-filter:blur(8px)',
      'user-select:none',
      /* 容器不拦点击（只有按钮 auto，见下面按钮的 style）。 */
      'pointer-events:none',
      'opacity:.9',
      /* fixed + 大 left 值时，浏览器会把元素压到视口剩余宽度内 → 内容换行、尺寸突变。
         锁成内容宽并不换行，拖动时的宽高才稳定（否则夹回视口的计算也会跟着漂）。 */
      'width:max-content',
      'white-space:nowrap',
      'box-sizing:border-box'
    ].join(';')
  )
  /* hover 时完全实心，方便看清（默认 .9 已足够可读，不必做成实心大块）。
     ⚠️ 容器是 `pointer-events:none`，容器的 mouseenter 永远不会触发——必须靠冒泡的
     mouseover/mouseout，并用 relatedTarget 判断指针是否真的离开了整块浮层。 */
  bar.addEventListener('mouseover', () => (bar.style.opacity = '1'))
  bar.addEventListener('mouseout', (e) => {
    const to = (e as MouseEvent).relatedTarget as Node | null
    if (!to || !bar.contains(to)) bar.style.opacity = '.9'
  })
  bar.setAttribute('data-purpose', 'dev-mock preview state switcher (never mounted in Electron)')

  const label = document.createElement('span')
  label.textContent = '预览态'
  /* 这块是**拖动把手**：容器是 pointer-events:none（保证只有按钮拦截点击），
     所以必须单独给把手恢复 auto，否则抓不住。cursor:grab 提示可拖。 */
  label.setAttribute(
    'style',
    [
      'opacity:.65',
      'margin-right:2px',
      'padding:2px 8px',
      'border-radius:4px',
      'pointer-events:auto',
      'cursor:grab',
      'touch-action:none'
    ].join(';')
  )
  bar.appendChild(label)

  const buttons: HTMLButtonElement[] = []
  const paint = (): void => {
    const cur = current()
    buttons.forEach((b, i) => {
      const on = MODES[i].mode === cur
      b.style.background = on ? 'rgba(255,255,255,.92)' : 'transparent'
      b.style.color = on ? '#1a1a1e' : '#d8d8dc'
      b.setAttribute('aria-checked', on ? 'true' : 'false')
    })
  }

  MODES.forEach((m) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.textContent = m.label
    b.setAttribute('role', 'radio')
    b.setAttribute(
      'style',
      [
        'appearance:none',
        'border:1px solid rgba(255,255,255,.22)',
        'border-radius:6px',
        'padding:2px 9px',
        'font:inherit',
        'cursor:pointer',
        'transition:background .12s,color .12s',
        /* 容器 pointer-events:none，按钮单独恢复，保证只有这 3 个热区拦截点击。 */
        'pointer-events:auto'
      ].join(';')
    )
    b.addEventListener('click', async () => {
      if (b.disabled) return
      ;(globalThis as { __closeoutMode?: string }).__closeoutMode = m.mode
      paint()
      buttons.forEach((x) => (x.disabled = true))
      try {
        await triggerReanalyze()
      } finally {
        buttons.forEach((x) => (x.disabled = false))
      }
    })
    buttons.push(b)
    bar.appendChild(b)
  })

  paint()
  ;(document.body ?? document.documentElement).appendChild(bar)

  /*
   * ── 拖动（用户：「能拖动吗？不然影响我查看」）──
   *
   * 为什么不用 HTML5 `draggable` 属性：那套是拖文件/拖 metadata 的语义，会与内部按钮的点击、
   * 以及浏览器默认拖拽预览图冲突。这里用 pointer 事件自己算位移。
   *
   * 为什么用 setPointerCapture：指针移出浮层（甚至移出窗口边缘）时仍能收到 pointermove，
   * 不会出现「鼠标一快就掉」。配合 pointerup 自然结束，不需要往 window 挂全局监听。
   *
   * 为什么拖动把手是「预览态」这块标签而不是整条容器：容器 `pointer-events:none`
   * 是上一轮为了「绝不挡住产品按钮」加的保险；整条可拖就得把整条变 auto，保险就没了。
   * 标签本来就 `pointer-events:none`（不拦截任何东西），单独给它 auto 当把手最省。
   */
  const POS_KEY = 'deva:preview-bar-pos'

  /**
   * 位置的**唯一真相**：这两个变量，不是 DOM 布局。
   *
   * ## 为什么必须这样（真 bug 的根因）
   *
   * 浮层在非结项屏是 `display:none`，此时 `getBoundingClientRect()` **全返回 0**。
   * 原来 `resize` / `endDrag` 都写成「读 rect 再夹回再存」，于是页面加载时那次 resize
   * 读到 (0,0)，把真实位置覆盖成 `{left:0,top:0}` 存进 sessionStorage——刷新后位置就丢了。
   *
   * 所以：夹取、保存、拖动起点**一律用这两个变量**；只有需要宽高时才碰 rect，且隐藏态有兜底。
   */
  const DEFAULT_W = 230
  const DEFAULT_H = 37
  let posLeft = 88
  /** `NaN` = 还没定过位置（没存过存档、也没拖过），首次显示/拖动时按实际位置固化。 */
  let posTop = Number.NaN
  /** 上一次已知的尺寸。隐藏态 rect 宽高为 0 时用它，别让 0 参与夹取。 */
  let lastW = DEFAULT_W
  let lastH = DEFAULT_H

  /** 读宽高：可见时顺便更新缓存；隐藏（rect 为 0）时用缓存 / 默认值。 */
  const measure = (): { w: number; h: number } => {
    const r = bar.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) {
      lastW = r.width
      lastH = r.height
    }
    return { w: lastW, h: lastH }
  }

  /** 夹进视口：允许贴边但不许出界。宽高显式传入，不在这里反推 DOM。 */
  const clampToViewport = (left: number, top: number, w: number, h: number): { left: number; top: number } => {
    const maxLeft = Math.max(0, window.innerWidth - w)
    const maxTop = Math.max(0, window.innerHeight - h)
    return {
      left: Math.min(Math.max(0, left), maxLeft),
      top: Math.min(Math.max(0, top), maxTop)
    }
  }

  /** 用 left/top 定位（一旦拖过就切到这套坐标，不再用 left:88px/bottom:8px），并同步逻辑值。 */
  const applyPos = (left: number, top: number): void => {
    posLeft = left
    posTop = top
    bar.style.left = `${left}px`
    bar.style.top = `${top}px`
    bar.style.bottom = 'auto'
  }

  const savePos = (): void => {
    try {
      sessionStorage.setItem(POS_KEY, JSON.stringify({ left: posLeft, top: posTop }))
    } catch {
      /* sessionStorage 不可用（隐私模式 / 配额）就算了，位置不持久不影响使用。 */
    }
  }

  /** 用逻辑值夹一次并落盘。调用方不需要（也不该）自己读 rect。 */
  const clampAndApply = (): void => {
    const { w, h } = measure()
    const c = clampToViewport(posLeft, posTop, w, h)
    applyPos(c.left, c.top)
    savePos()
  }

  /**
   * 恢复上次拖到的位置。sessionStorage：刷新还在，关标签页就清（调试工具不该长期留垃圾）。
   * 注意这里**不动 sessionStorage**（restore 只是读），所以即使夹取结果与存的不同，
   * 也要等真正显示/拖动/缩放时才写回——避免「一恢复就改写存档」。
   */
  const restorePos = (): boolean => {
    try {
      const raw = sessionStorage.getItem(POS_KEY)
      if (!raw) return false
      const p = JSON.parse(raw) as { left?: number; top?: number }
      if (typeof p.left !== 'number' || typeof p.top !== 'number') return false
      if (!Number.isFinite(p.left) || !Number.isFinite(p.top)) return false
      /* 直接用存档值做逻辑值；夹取等首次显示时再做（那时才知道真实宽高）。 */
      posLeft = p.left
      posTop = p.top
      applyPos(posLeft, posTop)
      return true
    } catch {
      /* 解析失败就保持默认位置。 */
      return false
    }
  }
  if (!restorePos()) {
    /* 没存过位置：保持 CSS 里的 left:88px/bottom:8px 默认定位，
       posTop 停在 NaN 哨兵值，首次显示 / 拖动时再按实际 rect 固化。 */
  }

  let dragging = false
  let startX = 0
  let startY = 0
  let startLeft = 0
  let startTop = 0

  label.addEventListener('pointerdown', (e: PointerEvent) => {
    /* 按钮上按下不拖（判据就是这一行）。 */
    if ((e.target as HTMLElement | null)?.closest('button')) return
    if (e.button !== 0) return
    dragging = true
    startX = e.clientX
    startY = e.clientY
    /* 没定过位置（哨兵）时，用当前实际 rect 作为起点，并固化成 left/top 定位。 */
    if (!Number.isFinite(posTop)) {
      const r = bar.getBoundingClientRect()
      posLeft = r.left
      posTop = r.top
    }
    startLeft = posLeft
    startTop = posTop
    applyPos(posLeft, posTop)
    label.style.cursor = 'grabbing'
    /* 拖动中别选中页面文字。注意：产品 `styles/app.css:29` 本来就在 `body` 上设了
       `user-select:none`（只有输入框等处单独用 `text` 覆盖），所以这里不需要再动 body——
       之前去设 body 再 removeProperty 反而会留一个「看起来是泄漏」的假象。 */
    label.setPointerCapture(e.pointerId)
    e.preventDefault()
  })

  label.addEventListener('pointermove', (e: PointerEvent) => {
    if (!dragging) return
    /* 从逻辑值算，不从 rect 算（rect 在拖动中虽然有效，但统一来源更不容易再踩隐藏态的坑）。 */
    applyPos(startLeft + (e.clientX - startX), startTop + (e.clientY - startY))
  })

  const endDrag = (e: PointerEvent): void => {
    if (!dragging) return
    dragging = false
    label.style.cursor = 'grab'
    try {
      label.releasePointerCapture(e.pointerId)
    } catch {
      /* 已释放 / 无效 pointerId：忽略。 */
    }
    /* 松手时夹回视口——别让用户拖丢了找不回来。用逻辑值，不读 rect。 */
    clampAndApply()
  }
  label.addEventListener('pointerup', endDrag)
  label.addEventListener('pointercancel', endDrag)

  /* 窗口变化时把浮层夹回视口（否则缩小窗口后它可能跑到外面）。
     ⚠️ 必须用逻辑值：浮层在非结项屏是 display:none，rect 全 0——
     直接读 rect 会把位置覆盖成 (0,0)（这就是刷新后位置丢失的原 bug）。 */
  const onResize = (): void => {
    if (!Number.isFinite(posTop)) return /* 还没定过位置，没什么可夹的。 */
    clampAndApply()
  }
  window.addEventListener('resize', onResize)

  /*
   * ── 只在结项屏显示 ──
   *
   * 用 MutationObserver 而不是 setInterval：视图切换一定伴随 DOM 变化，observer 是被动通知，
   * 没有定时器空转、没有「间隔多密才够」的取舍、也不会忘了 clear 而泄漏。
   *
   * 回调里用 rAF 合并同一帧内的多次变更（切页时常一口气改掉很多节点），
   * 只会对「结项屏在不在」做一次判断。
   */
  const sync = (): void => {
    const inCloseout = !!document.querySelector(CLOSEOUT_ROOT_SELECTOR)
    bar.style.display = inCloseout ? 'flex' : 'none'
    if (inCloseout) {
      /* 首次显示时才做两件「需要真实布局」的事（隐藏态做这些会读到 0 宽高）：
         ① 没存过位置（哨兵 NaN）→ 固化成当前的默认位置（left:88px/bottom:8px 换算出来的 left/top）
         ② 夹一次并落盘：视口可能变小过，保证在界内。
         注意这会把「当前实际位置」写回 sessionStorage——但读的是 posLeft/posTop 逻辑值，
         不是从 rect 反推 0，所以不会像原来那样把存档覆盖成 (0,0)。 */
      if (!Number.isFinite(posTop)) {
        const r = bar.getBoundingClientRect()
        posLeft = r.left
        posTop = r.top
        applyPos(posLeft, posTop)
      }
      clampAndApply()
    }
  }

  let pending = 0
  const scheduleSync = (): void => {
    if (pending) return
    pending = requestAnimationFrame(() => {
      pending = 0
      sync()
    })
  }

  sync() /* 首次：attach 时可能已经在结项屏（例如 HMR 后）。 */
  const observer = new MutationObserver(scheduleSync)
  observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true })

  /* HMR 时 mountPreviewBar 会再跑一次：把上一次的 observer 与 resize 监听断掉，
     避免叠加多个、也避免泄漏。 */
  const holder = globalThis as {
    __devaPreviewObserver?: MutationObserver
    __devaPreviewResize?: () => void
  }
  holder.__devaPreviewObserver?.disconnect()
  if (holder.__devaPreviewResize) window.removeEventListener('resize', holder.__devaPreviewResize)
  holder.__devaPreviewObserver = observer
  holder.__devaPreviewResize = onResize
}
