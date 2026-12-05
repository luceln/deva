/**
 * 成员回传卡（W4）：子会话干完活交差时，在主对话里画出「做了什么 / 遇到什么 / 怎么解决」，要拍板的另有
 * 根会话的判断与拍板按钮。
 *
 * 两种形态（原型 .loop/artifacts/W4/page-handoff.html 的屏 A / 屏 B）：
 *  · 纯汇报（needsVerdict=false）：一张收弱的卡，只有「做了什么」——没波折的活缺掉的那两行本身就是信号。
 *  · 要拍板（needsVerdict=true）：一行摘要 + 三步骤（撞上 / 解决成对）+ 判断块（结论 + 依据 + 读过哪些改动）
 *    + 合并 / 先不合 + 跳去工作区会话；拍板后的回执落在卡外下方（`.cf-hf__receipt`）。
 *
 * 视觉规格照原型，类名去掉 `proto-` 前缀（`.cf-hf*`，与 `.cf-handoff` 同族但不复用它：那是「一行胶囊 +
 * 点开全文」，装不下步骤列与拍板）。颜色只用 token：--success 能合、--warning 撞上问题与先不合。
 */
import { useState } from 'react'
import { AlertTriangle, Check, ChevronDown, ChevronRight } from 'lucide-react'
import { useI18n } from '../../i18n/i18n'
import type { MemberReport } from '../../../../shared/chat-protocol'
import './member-report-card.css'

/** 步骤标签：固定顺序与文案，缺的那一步不画（原型屏 A 只有「做了什么」一行）。 */
const STEP_LABEL = {
  did: 'cf.hf.did',
  hit: 'cf.hf.hit',
  fix: 'cf.hf.fix'
} as const

export function MemberReportCard({
  report,
  onDecide,
  onOpenMember
}: {
  report: MemberReport
  /** 拍板（合并 / 先不合）。缺省 → 卡只读（成员会话里看回放时用）。 */
  onDecide?: (id: string, kind: 'merge' | 'hold') => void
  /** 跳去该成员的工作区会话聊。缺省 → 不显跳转。 */
  onOpenMember?: (member: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [openDiff, setOpenDiff] = useState(false)
  const deciding = report.needsVerdict
  const decided = report.decision?.kind
  const verdict = report.verdict

  return (
    <>
      {/* 屏 A 收弱修饰在 .is-quiet，屏 B 在 .is-action（卡头图标跟状态走，见 css）。 */}
      <div className={`cf-hf ${deciding ? 'is-action' : 'is-quiet'}`}>
        <div className="card">
          <div className="card__head">
            <span className="card__head-icon" aria-hidden="true">
              {deciding ? <AlertTriangle size={13} /> : <Check size={13} />}
            </span>
            {/* 卡头只留标题：成员名由外层 .cf-msg__head 显示（竖排两行就在卡头上方一行），
                卡头再写一遍就重复了。标题已说清是什么事。 */}
            <span className="card__title" title={report.title}>
              {report.title || report.member}
            </span>
            <span className={`card__badge ${deciding && !decided ? 'badge--pending' : 'badge--ok'}`}>
              {decided
                ? t(decided === 'merge' ? 'cf.hf.merged' : 'cf.hf.held')
                : deciding
                  ? t('cf.hf.pending')
                  : t('cf.hf.done')}
            </span>
          </div>
          <div className="card__body">
            {/* 一行摘要：只在要拍板时给——纯汇报的摘要与「做了什么」重复。 */}
            {deciding && report.summary && <p className="cf-hf__sum">{report.summary}</p>}

            <ul className="cf-hf__steps">
              {report.steps.map((s, i) => (
                <li
                  key={`${s.label}-${i}`}
                  className={`cf-hf__step ${s.label === 'hit' ? 'is-hit' : s.label === 'fix' ? 'is-fix' : ''}`}
                >
                  {/* 用 span 而不是 dt/dd：原型写成 li>dt>dd，但 dt/dd 的合法父元素只有 dl，
                      用 dl 又装不下逐条的 is-hit / is-fix 修饰。视觉由 css 的 grid 保证（列宽 52px）。 */}
                  <span className="cf-hf__label">{t(STEP_LABEL[s.label])}</span>
                  <span className="cf-hf__text">{s.text}</span>
                </li>
              ))}
            </ul>

            {/* 判断块：AC8 的落点。还没有判断时说明「等它读过」——不假装已有结论。 */}
            {deciding && (
              <div className="cf-hf__judge">
                <div className="cf-hf__verdict">
                  <span className={`cf-hf__dot ${verdict?.conclusion === 'hold' ? 'is-no' : ''}`} aria-hidden="true" />
                  {verdict
                    ? t(verdict.conclusion === 'merge' ? 'cf.hf.mergeable' : 'cf.hf.notMergeable')
                    : t('cf.hf.noVerdict')}
                </div>
                {verdict && <p className="cf-hf__why">{verdict.why}</p>}
                {!!report.files.length && (
                  <>
                    <button
                      type="button"
                      className="cf-hf__more"
                      aria-expanded={openDiff}
                      onClick={() => setOpenDiff((v) => !v)}
                    >
                      {t('cf.hf.diffToggle')}
                      <ChevronDown size={11} />
                    </button>
                    {openDiff && (
                      <div>
                        <ul className="cf-hf__diffs">
                          {report.files.map((f) => {
                            // verdict 里对每个文件的一句话，按路径对上；对不上就只显示路径（不编造原因）。
                            const note = verdict?.files.find((x) => x.path === f)?.note
                            return (
                              <li key={f} className="cf-hf__diff">
                                <span className="cf-hf__file">{f}</span>
                                {note && <span className="cf-hf__note">{note}</span>}
                              </li>
                            )
                          })}
                        </ul>
                        {/* 改动没读全 / 判断里点出的风险：橙字，一行一条（原型把两条放在同一处）。 */}
                        {report.diffNote && <p className="cf-hf__risk">{report.diffNote}</p>}
                        {verdict?.risk && <p className="cf-hf__risk">{verdict.risk}</p>}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* 拍板按钮行：只在「要拍板且还没拍」时出现。已拍板的位置留给卡外那行回执。 */}
            {deciding && !decided && (
              <div className="cf-hf__acts">
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  onClick={() => onDecide?.(report.id, 'merge')}
                  disabled={!onDecide}
                >
                  {t('cf.hf.merge')}
                </button>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => onDecide?.(report.id, 'hold')}
                  disabled={!onDecide}
                >
                  {t('cf.hf.hold')}
                </button>
                {onOpenMember && (
                  <button type="button" className="cf-hf__jump" onClick={() => onOpenMember(report.member)}>
                    {t('cf.hf.jump')}
                    <ChevronRight size={11} />
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 回执在卡外（原型如此）：拍板是不可撤销的结论，得留着让人回看，但不该再占用卡内按钮的位置。 */}
      {deciding && decided && (
        <div className="cf-hf__receipt">
          {t(decided === 'merge' ? 'cf.hf.receiptMerge' : 'cf.hf.receiptHold')}
        </div>
      )}
    </>
  )
}

/**
 * 回传卡在消息流里的那一行：头像列 + 名字 + 卡（原型 page-handoff.html 屏 A/B 的结构）。
 *
 * 单独抽出来是为了能被判据**直接渲染**——`.deva/qa/shoot-w4-report.cjs` 的 noowner 屏要验
 * 「owner 为空时不出现空头像圈」，手拼一个 `<div class="cf-msg">` 壳子是恒真断言（审查 HIGH-3）：
 * 壳子里压根没有 Avatar，`!d.faceBox.present` 永远成立。让判据渲染这个组件、`owner` 传 undefined，
 * 它才真的走到产品那条分支上。
 *
 * 结构照原型：头像列 + `.cf-msg__body`，名字一行，卡在下面。不能用 `.cf-msg` 裸放卡——
 * 默认两列 grid（32px 头像 + 正文）会把卡拉成整行宽（实测 736px，卡体只该 560px）。
 *
 * 头像由调用方给（`avatar` 这个 render prop）：`Avatar` 在外壳层 `redesign/shell-common.tsx`，
 * 而 `features/` **不能反向 import `redesign/`**（features/AGENTS.md 依赖方向单向）。
 */
export function MemberReportMessage({
  report,
  owner,
  avatar,
  onDecide,
  onOpenMember,
  turn
}: {
  report: MemberReport
  /**
   * 主角色的身份（这条消息是主角色转述成员的交差，画它的头像与名字）。
   * 为空时不画头像与名字——Avatar 在 !persona 时返回空占位圈（shell-common.tsx:299），
   * 配上退回的 report.member（**成员名**）就成了「圈是空的、名字是别人」这种自相矛盾的一行。
   * 实际会为空：personas 初始态是空数组（store/extensions.tsx:227），消息可能先到。
   */
  owner?: { name: string }
  /**
   * 头像节点（外壳层给，见 Conversation.tsx）。**只在 owner 有值时才用得上**：没给就只画名字不画头像——
   * 让两者独立传会出现「有名字、左边空一格」的半截行，比两种都不画更难看。owner 为空时整段不画。
   */
  avatar?: React.ReactNode
  onDecide?: (id: string, kind: 'merge' | 'hold') => void
  onOpenMember?: (member: string) => void
  /** 轮次下标（跳转定位 / 右键删轮用）。 */
  turn?: number
}): React.JSX.Element {
  const card = <MemberReportCard report={report} onDecide={onDecide} onOpenMember={onOpenMember} />
  /*
   * 头像与名字要么一起画、要么都不画。`avatar` 独立缺省时如果只省掉头像、留着名字，
   * `.cf-msg` 仍是两列 grid，名字会被挤到第二列、左边空一格——半截行比两种都不画更难看。
   * 所以由两者共同决定：任一缺失就整段不画，`.cf-msg--no-face` 把两列收成一列
   * （否则卡片被拉成整行宽，实测 736px，卡体只该 560px）。
   */
  const withFace = !!owner && !!avatar
  return (
    <div className={`cf-msg${withFace ? '' : ' cf-msg--no-face'}`} data-turn={turn}>
      {withFace ? (
        <>
          {avatar}
          <div className="cf-msg__body">
            <div className="cf-msg__head">
              <span className="cf-msg__name">{owner.name}</span>
            </div>
            {card}
          </div>
        </>
      ) : (
        card
      )}
    </div>
  )
}