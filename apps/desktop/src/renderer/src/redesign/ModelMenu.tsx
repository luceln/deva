/**
 * 模型贴片点开的菜单：全部「已启用服务商 × 已启用模型」按服务商分组平铺，点一下即切换。
 *
 * 每行只写模型名（悬停提示写完整 ID）。服务商名是灰色小字、滚动时吸顶；组间不画线、不放色点。
 * 列表自己滚动；打开时把当前模型滚到可见范围中间。
 */
import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { Check, Boxes } from 'lucide-react'
import type { ModelDef, Provider } from '../mock/models'
import { useI18n } from '../i18n/i18n'

export interface ModelGroup {
  p: Provider
  models: ModelDef[]
}

export function ModelMenu({
  groups,
  activePid,
  activeMid,
  blocked,
  onPick,
  onOpenRoster,
  follow,
  popover
}: {
  groups: ModelGroup[]
  activePid: string | null
  activeMid: string | null
  /**
   * 「密钥用不了」的服务商 id（无密钥 / 解不开）：名下模型列出来但标成不可选，并写明原因。
   * 不直接不列：删掉用户只会觉得「我的服务商怎么不见了」，不知道该先去填密钥。
   */
  blocked: Set<string>
  onPick: (pid: string, mid: string) => void
  /** 菜单底部的「模型总览」入口：一次看全主对话与成员的模型并按对象换。 */
  onOpenRoster?: () => void
  /**
   * 菜单顶部那一行「跟随默认（当前：{name}）」：只在「给某件事指定模型、可不指定」的场合给
   * （设置页的最近事项模型）。给了它就固定在列表上方、与模型行用一条下边框分开。
   */
  follow?: { label: string; on: boolean; onPick: () => void }
  /**
   * 由调用方给定位（portal 到 body、fixed 坐标）时用：设置页的 `.cf-pane` 会滚动，菜单放里面会被裁。
   * 不给就沿用 `.model-pick__menu` 自己的绝对定位（输入框工具条那套）。
   */
  popover?: { ref: RefObject<HTMLDivElement>; top: number; left: number }
}): React.JSX.Element {
  const { t } = useI18n()
  const listRef = useRef<HTMLDivElement>(null)
  const activeRef = useRef<HTMLButtonElement>(null)

  // 只在打开时定位一次：直接改列表的 scrollTop（scrollIntoView 可能连带滚动外层）。
  useLayoutEffect(() => {
    const list = listRef.current
    const item = activeRef.current
    if (!list || !item) return
    list.scrollTop = item.offsetTop - (list.clientHeight - item.offsetHeight) / 2
  }, [])

  return (
    <div
      ref={popover?.ref}
      className="model-pick__menu cf-mp__menu"
      style={
        popover
          ? { position: 'fixed', top: popover.top, left: popover.left, bottom: 'auto', right: 'auto' }
          : undefined
      }
      role="menu"
      aria-label={t('chat.selectModel')}
    >
      {follow && (
        <button
          type="button"
          role="menuitemradio"
          aria-checked={follow.on}
          className={`model-pick__item cf-mp__follow${follow.on ? ' is-active' : ''}`}
          onClick={follow.onPick}
        >
          <span className="model-pick__name">{follow.label}</span>
          <span className="cf-mp__check">{follow.on && <Check size={14} className="model-pick__check" />}</span>
        </button>
      )}
      {groups.length === 0 ? (
        <div className="model-pick__empty">{t('chat.noModel')}</div>
      ) : (
        <div ref={listRef} className="cf-mp__list">
          {groups.map(({ p, models }) => {
            /*
             * 该服务商的密钥用不了（无密钥 / 解不开）：名下模型照常列出但标成不可选，并在组头上写明原因。
             * **不直接不列**：删掉用户只会觉得「我的服务商怎么不见了」，不知道该先去填密钥。
             * 判据由主进程给（blocked 来自 loadBlockedProviders，与 resolveAvailability 同源）。
             */
            const keyBlocked = blocked.has(p.id)
            return (
            <div key={p.id} className="cf-mp__group">
              <div className="cf-mp__ghead">{p.name}</div>
              {keyBlocked && <div className="cf-mp__blockednote">{t('cf.modelSwap.providerNoKey')}</div>}
              {models.map((m) => {
                const on = p.id === activePid && m.id === activeMid
                return (
                  <button
                    key={m.id}
                    ref={on ? activeRef : undefined}
                    type="button"
                    role="menuitemradio"
                    aria-checked={on}
                    aria-disabled={keyBlocked || undefined}
                    disabled={keyBlocked}
                    className={`model-pick__item${on ? ' is-active' : ''}${keyBlocked ? ' is-unusable' : ''}`}
                    title={m.name === m.id ? m.id : `${m.name} · ${m.id}`}
                    onClick={() => onPick(p.id, m.id)}
                  >
                    <span className="model-pick__name">{m.name}</span>
                    <span className="cf-mp__check">{on && <Check size={14} className="model-pick__check" />}</span>
                  </button>
                )
              })}
            </div>
            )
          })}
        </div>
      )}
      {/*
        「模型总览」入口收在菜单底部：用户点贴片本来就是要换模型，一次只换当前对话够用；
        要给成员各指定不同模型时才需要那张全览表 —— 它就在同一个菜单的末尾，不用另找入口。
        这也是「单一入口」：别处不再放第二个「模型总览」按钮。
      */}
      {onOpenRoster && (
        <button type="button" className="cf-mp__roster" onClick={onOpenRoster}>
          <Boxes size={13} aria-hidden />
          <span>{t('cf.modelRoster.entry')}</span>
        </button>
      )}
    </div>
  )
}
