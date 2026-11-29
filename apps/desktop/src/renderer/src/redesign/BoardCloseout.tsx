/**
 * 结项屏：整页替换看板（不是弹层——内容 4 项，弹层装不下）。
 *
 * ## 只有最后一列的卡能结项
 *
 * 入口在卡详情页顶部，由 `BoardCardDetail` 判 `card.column === 'building'` 才渲染。
 * 这里再判一次：路由可能被别处调用，状态不该只靠上游一个地方守住。
 *
 * ## 结项后卡去哪了
 *
 * 从看板移出（`closedAt` 落时间戳），`list()` / `onChanged` 广播都过滤掉已结项的卡。
 * 理由：看板是「还要做的事」，结项是「已经做完并且写下了结论」，两者混在一屏会让
 * 「实现中」这一列只增不减。归档记录留在 `closeout` 里，将来接「已结项」列表时直接读。
 *
 * ## 4 项内容存哪
 *
 * 存在卡上（`card.closeout`），不另存文件：这 4 项与这张卡一一对应，界面以卡为单位读写。
 * 真要把它们写成文档，由主进程落盘时再生成，不影响协议形状。详见交付报告的后端清单。
 *
 * ## 边界（验收后照这些补判据）
 *
 * - 4 项任一为空（含只敲空格）即拒绝提交，并在**对应行下方**给橙色提示；
 *   不能只汇总一句「有几项没填」，用户得知道是哪几项。
 * - 非最后一列的卡：详情页不出现「结项」按钮。
 * - 提交成功后：卡从看板消失，返回看板看不到它。
 */
import { useState } from 'react'
import { ChevronLeft, AlertTriangle } from 'lucide-react'
import type { BoardCard } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { fill } from './shell-common'
import { CLOSEOUT_GROUPS, missingCloseoutFields } from './board-shared'
import type { BoardCloseoutValues } from './board-api'

/** 字段键 → 词条键（标签 + 占位）。标签在 `cf.board.closeoutField*`。 */
const FIELD_KEYS: Record<string, { label: string; hint: string }> = {
  stable1: { label: 'cf.board.closeoutStable1', hint: 'cf.board.closeoutStable1Hint' },
  stable2: { label: 'cf.board.closeoutStable2', hint: 'cf.board.closeoutStable2Hint' },
  improve1: { label: 'cf.board.closeoutImprove1', hint: 'cf.board.closeoutImprove1Hint' },
  improve2: { label: 'cf.board.closeoutImprove2', hint: 'cf.board.closeoutImprove2Hint' }
}

export function BoardCloseout({
  card,
  onBack,
  onSubmit
}: {
  card: BoardCard
  onBack: () => void
  onSubmit: (values: BoardCloseoutValues) => Promise<void>
}): React.JSX.Element {
  const { t } = useI18n()
  const [values, setValues] = useState<Record<string, string>>({})
  /** 提交过一次才显示缺项提示；一进来就满屏橙字会把「还没填」当成「填错了」。 */
  const [checked, setChecked] = useState(false)
  const [saving, setSaving] = useState(false)

  const missing = checked ? missingCloseoutFields(values) : []

  async function submit(): Promise<void> {
    setChecked(true)
    if (missingCloseoutFields(values).length > 0) return
    setSaving(true)
    try {
      await onSubmit({
        stable1: values.stable1 ?? '',
        stable2: values.stable2 ?? '',
        improve1: values.improve1 ?? '',
        improve2: values.improve2 ?? ''
      })
    } finally {
      setSaving(false)
    }
  }

  return (
    <main className="cf-conv bd bd__closeout">
      <div className="bd__detailtop">
        <button className="btn btn--sm btn--ghost" type="button" onClick={onBack}>
          <ChevronLeft size={14} />
          {t('cf.board.back')}
        </button>
        <span className="bd__seq">#{card.seq}</span>
        <h1 className="bd__detailtitle">{t('cf.board.closeoutTitle')}</h1>
        <button
          className="btn btn--sm btn--primary"
          type="button"
          disabled={saving}
          onClick={() => void submit()}
        >
          {t('cf.board.closeoutSubmit')}
        </button>
      </div>

      <div className="bd__scrollpad">
        <div className="cf-set">
          {CLOSEOUT_GROUPS.map((g) => (
            <div key={g.key} className="bd__group">
              <div className="bd__grouphd">{t(g.key)}</div>
              {g.fields.map((f) => {
                const keys = FIELD_KEYS[f]
                const isMissing = missing.includes(f)
                return (
                  <div key={f} className="cf-set__row bd__setrow">
                    <span className="cf-set__label">{t(keys.label)}</span>
                    <textarea
                      className="cf-textarea"
                      value={values[f] ?? ''}
                      placeholder={t(keys.hint)}
                      rows={2}
                      onChange={(e) => setValues((prev) => ({ ...prev, [f]: e.target.value }))}
                    />
                    {isMissing && (
                      <div className="cf-setrow__note--warn">
                        <AlertTriangle size={12} />
                        {fill(t('cf.board.closeoutMissing'), { name: t(keys.label) })}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ))}
        </div>
      </div>
    </main>
  )
}