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
 * 标题 + `<div className="cf-set">` 行结构（`div.cf-set__label` + 行尾控件），**行里不写解释文字**——
 * 原版的行没有任何 hint，说明写在这里：
 * - 「显示草稿卡」：关掉后草稿卡不从列里出现，看板只看已成立的卡；
 * - 「自动确认」：拖到最后一列时直接确认，不再留「手工改列，未确认」；
 * - 「列宽」三档（200 / 240 / 280）：数字后面挂单位，否则「240」看不出是宽度；
 * - 「默认打开哪块板」：全部（需求与 Bug 一起看）/ 需求 / Bug。
 * 外层是设置弹窗的 `.cf-pane`（滚动与内边距由它给），关闭用弹窗自己的 ✕。
 *
 * ## 控件
 *
 * 开关用**产品设置页里的那个** `Toggle`（`shell-common.tsx` 的 `.cf-switch`），分段选择用 `Segmented`
 * （`.cf-seg`）。两者都自带 `margin-left: auto`——那正是设置行里「控件靠右」的机制。
 * 不要用 `features/settings/Switch.tsx` 的 `.switch`：它没有 `margin-left: auto`，控件会紧贴在标签右边。
 */
import { useI18n } from '../i18n/i18n'
import { useToast } from '../components/ToastProvider'
import { Segmented, Toggle } from './shell-common'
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
        {/* 行里不写解释文字：每行的说明挂在行自身的 `title`（原生悬浮提示）上。 */}
        <div className="cf-set__row" title={t('cf.board.setShowDraftsHint')}>
          <div className="cf-set__label">{t('cf.board.setShowDrafts')}</div>
          <Toggle on={settings.showDrafts} onChange={() => update({ showDrafts: !settings.showDrafts })} />
        </div>

        <div className="cf-set__row" title={t('cf.board.setAutoConfirmHint')}>
          <div className="cf-set__label">{t('cf.board.setAutoConfirm')}</div>
          <Toggle on={settings.autoConfirm} onChange={() => update({ autoConfirm: !settings.autoConfirm })} />
        </div>

        {/* 列宽：三档，用产品现成的分段控件。数字后面挂单位，否则「240」看不出是宽度。 */}
        <div className="cf-set__row" title={t('cf.board.setColumnWidthHint')}>
          <div className="cf-set__label">{t('cf.board.setColumnWidth')}</div>
          <Segmented
            value={settings.columnWidth}
            onChange={(v) => update({ columnWidth: v })}
            ariaLabel={t('cf.board.setColumnWidth')}
            options={[
              { v: '200', label: '200' },
              { v: '240', label: '240' },
              { v: '280', label: '280' }
            ]}
          />
        </div>

        {/* 默认打开哪块板：全部（需求与 Bug 一起看）/ 需求 / Bug。 */}
        <div className="cf-set__row" title={t('cf.board.setDefaultKindHint')}>
          <div className="cf-set__label">{t('cf.board.setDefaultKind')}</div>
          <Segmented
            value={settings.defaultKind}
            onChange={(v) => update({ defaultKind: v as 'all' | 'req' | 'bug' })}
            ariaLabel={t('cf.board.setDefaultKind')}
            options={[
              { v: 'all', label: t('cf.board.subAll') },
              { v: 'req', label: t('cf.board.subReq') },
              { v: 'bug', label: t('cf.board.subBug') }
            ]}
          />
        </div>
      </div>
    </>
  )
}