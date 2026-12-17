/**
 * 看板设置：**产品设置页里的一个分区**（图标栏齿轮 → 设置弹窗 → 看板）。
 *
 * ## 为什么并进设置页，不再有独立的看板设置整页
 *
 * 列宽、草稿显示、缺段提示与「语言 / 主题 / 文字大小」是同一类东西——都是偏好设置。
 * 产品已经有一个设置中枢（7 个分区），再在看板左栏底部开一个独立入口，
 * 等于**同一件事有两个地方设置**。并进去之后入口只有一个，也顺带解决了布局问题：
 * 设置弹窗的内容列约 510px，`.cf-set__row` 在这宽度下本来就是产品正常的手感
 * （独立的整页把同一套行放进 1358px 容器，就成了「标签最左、控件最右、中间空 1000px」）。
 *
 * ## 形状
 *
 * 照 `SettingsPane` 里 `GeneralPane` 的既有写法：`<h2 className="cf-pane__title">`
 * 标题 + `<div className="cf-set">` 行结构，**不自带滚动容器、不自带返回按钮**——
 * 外层是设置弹窗的 `.cf-pane`（滚动与内边距由它给），关闭用弹窗自己的 ✕。
 *
 * ## 6 行、3 个开关
 *
 * 开关用**产品设置页里的那个** `Toggle`（`shell-common.tsx` 的 `.cf-switch`），不是
 * `features/settings/Switch.tsx` 的 `.switch`。两者长得像，但只有 `.cf-switch` 带
 * `margin-left: auto`（redesign.css:3546）——那正是设置行里「控件靠右」的机制。
 * 用错那个：控件紧贴在标签右边，一行里标签与控件挤成一团，与产品其它设置分区手感不一致。
 */
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { Toggle } from './shell-common'
import { useBoardSettings } from './board-settings'

export function BoardSettingsPanel(): React.JSX.Element {
  const { t } = useI18n()
  const toast = useToast()
  /*
   * 写盘失败要**当场说清**并回滚（回滚在 hook 里做完，这里只管提示）。
   * 不提示的话，用户看到开关弹回去了会以为「点不动」，反而不知道磁盘写不进去。
   */
  const { settings, update } = useBoardSettings({
    onWriteFailed: (message) =>
      toast.show({
        variant: 'error',
        message: message ? `${t('cf.board.settingsWriteFailed')}：${message}` : t('cf.board.settingsWriteFailed')
      })
  })

  return (
    <>
      <h2 className="cf-pane__title">{t('cf.board.settingsNav')}</h2>

      <div className="cf-set">
        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('cf.board.setShowDrafts')}
            <span className="cf-set__hint">{t('cf.board.setShowDraftsHint')}</span>
          </span>
          <Toggle on={settings.showDrafts} onChange={() => update({ showDrafts: !settings.showDrafts })} />
        </div>

        <div className="cf-set__row">
          <span className="cf-set__label">
            {t('cf.board.setAutoConfirm')}
            <span className="cf-set__hint">{t('cf.board.setAutoConfirmHint')}</span>
          </span>
          <Toggle on={settings.autoConfirm} onChange={() => update({ autoConfirm: !settings.autoConfirm })} />
        </div>

        {/* 列宽：三档，用产品现成的分段控件。数字后面挂单位，否则「240」看不出是宽度。 */}
        <div className="cf-set__row">
          <span className="cf-set__label">{t('cf.board.setColumnWidth')}</span>
          <div className="cf-seg" role="radiogroup" aria-label={t('cf.board.setColumnWidth')}>
            {(['200', '240', '280'] as const).map((w) => (
              <button
                key={w}
                type="button"
                role="radio"
                aria-checked={settings.columnWidth === w}
                className={`cf-seg__opt${settings.columnWidth === w ? ' is-on' : ''}`}
                onClick={() => update({ columnWidth: w })}
              >
                {w}
              </button>
            ))}
          </div>
        </div>

        {/* 默认打开哪块板：全部（需求与 Bug 一起看）/ 需求 / Bug。 */}
        <div className="cf-set__row">
          <span className="cf-set__label">{t('cf.board.setDefaultKind')}</span>
          <div className="cf-seg" role="radiogroup" aria-label={t('cf.board.setDefaultKind')}>
            {(['all', 'req', 'bug'] as const).map((k) => (
              <button
                key={k}
                type="button"
                role="radio"
                aria-checked={settings.defaultKind === k}
                className={`cf-seg__opt${settings.defaultKind === k ? ' is-on' : ''}`}
                onClick={() => update({ defaultKind: k })}
              >
                {k === 'all' ? t('cf.board.subAll') : k === 'req' ? t('cf.board.subReq') : t('cf.board.subBug')}
              </button>
            ))}
          </div>
        </div>
      </div>
    </>
  )
}