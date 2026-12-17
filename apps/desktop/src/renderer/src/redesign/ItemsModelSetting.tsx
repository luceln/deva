/**
 * 设置 › 模型：「最近事项使用的模型」那一块（`SettingsPane` 的 models 分区，`ModelSettings` 上方）。
 *
 * ## 读写哪条配置
 *
 * `config.json` 顶层 `items.modelRef`（`"providerId:modelId"`；空串 / 缺省 = 跟随全局默认）。
 * 走既有 `window.deva.config.get()/set()` 的**顶层浅合并**——**不写进 `models` 段**：
 * `store/models.tsx` 会整段回写 `models`，写进去会被快照覆盖。
 *
 * 读：打开设置页时现读一次。`config:changed` 目前没人订阅 `items` 这条键（外部手改 config.json
 * 不会推到这里），现读一次比挂一条只有这里用的订阅省事，也不依赖广播。
 *
 * ## 控件不另造
 *
 * 触发按钮 `.chip cf-mp__model`（与输入框工具条的模型贴片同一颗），菜单内容 `ModelMenu`
 * （`.model-pick__menu.cf-mp__menu` / `.cf-mp__*`），浮层定位与收起 `useAnchoredPopover`。
 * 菜单 portal 到 body、用 fixed 坐标：设置弹窗的 `.cf-pane` 会滚动，菜单放里面会被裁掉。
 *
 * 「跟随默认」在菜单最上面一行（`ModelMenu` 的 `follow`）：选中即把 `modelRef` 写回空串。
 * 失效的引用（被删 / 停用 / 服务商没填密钥）**标出来**，不悄悄换成默认模型的名字：主进程那边会回落到
 * 默认（`resolveModelRefOrNull ?? resolveDefaultModel`），但用户得看得见自己配的那个已经不行了。
 * 判定口径与输入框的失效贴片同源：`brokenModels`（主进程 scan）+ `loadBlockedProviders`（密钥用不了），
 * 这里不自己按 providers 推一遍。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown } from 'lucide-react'
import { useI18n } from '../i18n/i18n'
import { useModels } from '../store/models'
import { useToast } from '../components/ToastProvider'
import { ModelMenu, type ModelGroup } from './ModelMenu'
import { useBlockedProviders } from './ModelPanel'
import { useChatState } from '../store/chat'
import { useAnchoredPopover } from './use-anchored-popover'
import { fill } from './shell-common'

/** 一项选中的模型（触发按钮上显示它、菜单里勾它）。 */
type Picked = { p: ModelGroup['p']; m: ModelGroup['models'][number] }

export function ItemsModelSetting(): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  const { providers, activeModel } = useModels()
  /* 失效结论来自主进程 scan（`brokenModels`：模型被删 / 服务商或模型停用 / 缺密钥 / 引用非法）。 */
  const { brokenModels } = useChatState()

  /** `items.modelRef`：空串 = 跟随默认。 */
  const [modelRef, setModelRef] = useState('')
  /** 菜单的锚点（触发按钮）；null = 收起。 */
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)

  useEffect(() => {
    let live = true
    void window.deva.config
      .get()
      .then((cfg) => {
        if (!live) return
        const items = (cfg as { items?: unknown }).items
        const raw = items && typeof items === 'object' ? (items as { modelRef?: unknown }).modelRef : ''
        setModelRef(typeof raw === 'string' ? raw : '')
      })
      .catch(() => {
        /* 读不到就按「跟随默认」显示，不打断设置页。 */
      })
    return () => {
      live = false
    }
  }, [])

  const write = useCallback(
    (next: string): void => {
      const prev = modelRef
      setModelRef(next)
      void window.deva.config
        .set({ items: { modelRef: next } })
        .then((res) => {
          if (res && res.ok === false) {
            setModelRef(prev)
            toast.show({ variant: 'error', message: t('cf.items.modelWriteFailed') })
          }
        })
        .catch(() => {
          setModelRef(prev)
          toast.show({ variant: 'error', message: t('cf.items.modelWriteFailed') })
        })
    },
    [modelRef, t, toast]
  )

  // 只列对话模型（purpose==='llm'）：决策模型不生成文本，不能拿来写一句话。
  const groups: ModelGroup[] = useMemo(
    () =>
      providers
        .filter((p) => p.enabled && (p.purpose ?? 'llm') === 'llm')
        .map((p) => ({ p, models: p.models.filter((m) => m.enabled) }))
        .filter((g) => g.models.length > 0),
    [providers]
  )

  const picked: Picked | null = useMemo(() => {
    if (!modelRef) return null
    for (const g of groups) {
      const m = g.models.find((x) => `${g.p.id}:${x.id}` === modelRef)
      if (m) return { p: g.p, m }
    }
    return null
  }, [groups, modelRef])

  /* 密钥用不了的服务商：菜单里标成不可选 + 触发按钮的失效分类，同一份结论。打开菜单那一刻重拉
     （用户可能刚在上面服务商详情里填完密钥）。 */
  const blocked = useBlockedProviders(anchor !== null)

  /**
   * 选中的引用是否失效。三条判据，逐条独立：
   *  - 引用本身在 providers 里解析不到（被删 / 服务商停用 / 模型停用）→ 真不可用（broken）；
   *  - 所在服务商密钥用不了（`blocked`，主进程 loadBlockedProviders 给的全量）→ 只是密钥的事（nokey）；
   *  - 主进程 scan 的 `brokenModels` 里记着这个引用 → 按它的 kind 分类（与输入框失效贴片同口径）。
   * 扫不到结论就不标——拿不到结论时宁可保持原样，不把一个好好的引用标红。
   */
  const brokenKind = useMemo((): 'broken' | 'nokey' | null => {
    if (!modelRef) return null
    if (!picked) return 'broken'
    const hit = Object.values(brokenModels)
      .flat()
      .find((b) => b.ref.trim() === modelRef.trim())
    if (hit) return hit.kind === 'nokey' || hit.kind === 'keyunreadable' ? 'nokey' : 'broken'
    return blocked.has(picked.p.id) ? 'nokey' : null
  }, [modelRef, picked, brokenModels, blocked])

  const defaultName = activeModel ? activeModel.model.name : ''
  const followLabel = fill(t('cf.items.modelFollowDefault'), { name: defaultName || t('chat.noModel') })
  const triggerText = modelRef ? (picked ? picked.m.name : modelRef) : defaultName || t('chat.noModel')
  const brokenHint =
    brokenKind === 'nokey'
      ? t('cf.modelSwap.noKey')
      : brokenKind === 'broken'
        ? t('cf.modelSwap.broken')
        : ''

  return (
    <section className="cf-items-model">
      <h2 className="cf-pane__title">{t('cf.items.modelTitle')}</h2>
      <div className="cf-set">
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('cf.items.modelLabel')}
            <span className="cf-set__hint">{t('cf.items.modelHint')}</span>
          </span>
          <button
            type="button"
            className={`chip cf-mp__model cf-items-model__btn${anchor ? ' is-open' : ''}${
              brokenKind === 'broken' ? ' is-broken' : brokenKind === 'nokey' ? ' is-broken is-nokey' : ''
            }`}
            aria-haspopup="menu"
            aria-expanded={anchor !== null}
            title={brokenHint ? `${brokenHint}：${triggerText}` : triggerText}
            onClick={(e) => setAnchor((cur) => (cur ? null : e.currentTarget))}
          >
            <span className="chip__label">{triggerText}</span>
            <ChevronDown size={13} className="chip__caret" />
          </button>
        </div>
        {/* 失效的引用：贴片标色只是第一眼，这里给一句说清「主进程会回落默认」。 */}
        {brokenKind && (
          <div className="cf-set__row cf-items-model__warn">
            <span className="cf-setrow__note--warn">{t('cf.items.modelBrokenHint')}</span>
          </div>
        )}
      </div>
      {anchor && (
        <ItemsModelMenu
          anchor={anchor}
          onClose={() => setAnchor(null)}
          groups={groups}
          blocked={blocked}
          picked={picked}
          followLabel={followLabel}
          followOn={modelRef === ''}
          onPickFollow={() => {
            setAnchor(null)
            write('')
          }}
          onPick={(pid, mid) => {
            setAnchor(null)
            write(`${pid}:${mid}`)
          }}
        />
      )}
    </section>
  )
}

/** 菜单浮层：portal 到 body，位置由 `useAnchoredPopover` 按触发按钮算。 */
function ItemsModelMenu({
  anchor,
  onClose,
  groups,
  blocked,
  picked,
  followLabel,
  followOn,
  onPickFollow,
  onPick
}: {
  anchor: HTMLElement
  onClose: () => void
  groups: ModelGroup[]
  blocked: Set<string>
  picked: Picked | null
  followLabel: string
  followOn: boolean
  onPickFollow: () => void
  onPick: (pid: string, mid: string) => void
}): React.JSX.Element {
  const { ref, pos } = useAnchoredPopover(anchor, onClose, true)
  return createPortal(
    <ModelMenu
      popover={{ ref, top: pos.top, left: pos.left }}
      groups={groups}
      activePid={picked?.p.id ?? null}
      activeMid={picked?.m.id ?? null}
      blocked={blocked}
      follow={{ label: followLabel, on: followOn, onPick: onPickFollow }}
      onPick={onPick}
    />,
    document.body
  )
}
