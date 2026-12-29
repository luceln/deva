import { useMemo, useRef, useState } from 'react'
import { Pencil, Trash2, UserMinus } from 'lucide-react'
import { Modal } from '../components/Modal'
import { useI18n } from '../i18n/i18n'
import type { Persona } from '../mock/extensions'
import type { MemberMeta } from '../../../preload'
import type { SessionMeta } from '../store/chat'
import { Avatar, fill } from './shell-common'
import { memberPersona } from './MemberBar'
import { teamsOf } from './GroupThread'
import { MAX_TEAM_MEMBERS, teamLimitOf } from './group-state'
import { RolePicker } from './GroupDialogs'
import { DialogHead } from './DialogHead'
import { useWorktreeLabelOf } from './worktree-label'
import './group-dialog.css'

/** 群设置里一次保存的改动（只带变了的字段）。 */
export interface GroupSettingsPatch {
  title?: string
  baseRepo?: string
  personaId?: string
  /** #223 团队数上限（1..MAX_TEAM_MEMBERS）。 */
  teamLimit?: number
}

/** 群设置表单的草稿值（数字项在输入框里是字符串，提交前转整数）。 */
export interface GroupSettingsDraft {
  title: string
  repo: string
  personaId: string
  limit: string
}

/**
 * 只挑出变了的字段（保存按钮提交的就是它）。抽成纯函数：一是给 `changed()` 复用，
 * 二是让 `GroupSettingsDialog` 本体不超函数大小（≥150 行要拆）。
 */
export function diffGroupSettings(group: SessionMeta, draft: GroupSettingsDraft): GroupSettingsPatch {
  const patch: GroupSettingsPatch = {}
  const nextTitle = draft.title.replace(/\s+/g, ' ').trim()
  if (nextTitle && nextTitle !== (group.title ?? '')) patch.title = nextTitle
  const nextRepo = draft.repo.trim()
  if (nextRepo && nextRepo !== (group.baseRepo ?? '')) patch.baseRepo = nextRepo
  if (draft.personaId && draft.personaId !== (group.personaId ?? '')) patch.personaId = draft.personaId
  const nextLimit = Number(draft.limit.trim())
  if (Number.isInteger(nextLimit) && nextLimit >= 1 && nextLimit <= MAX_TEAM_MEMBERS && nextLimit !== teamLimitOf(group))
    patch.teamLimit = nextLimit
  return patch
}

/** 团队清单（含移除）——从群设置弹层抽出来，避免单个函数超 150 行。 */
function GroupTeamList({
  teams,
  personas,
  owner,
  busy,
  onRemove
}: {
  teams: MemberMeta[]
  personas: Persona[]
  /** 群管理角色：团队引用的角色不在花名册里时用它兜底（同 memberPersona 的 fallback）。 */
  owner?: Persona
  busy: boolean
  onRemove: (m: MemberMeta) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const labelOf = useWorktreeLabelOf()
  return (
    <div className="cf-grpdlg__teams">
      <div className="cf-grpdlg__roleslabel">{t('cf.group.teamsLabel')}</div>
      {teams.length === 0 ? (
        <p className="cf-grpdlg__note">{t('cf.group.noTeam')}</p>
      ) : (
        <div className="cf-grpdlg__teamlist">
          {teams.map((m) => {
            // 头像走 `memberPersona`：与侧栏团队行 / 群头像同一份显示身份（同一个团队两处不能是两个头像）。
            const persona = memberPersona(m, personas, owner)
            const label = m.root ? labelOf(m.root) : ''
            return (
              <div className="cf-grpdlg__teamrow" key={m.sessionId}>
                <Avatar persona={persona} size={24} plain />
                <span className="cf-grpdlg__main">
                  <span className="cf-grpdlg__name">{m.name}</span>
                  <span className="cf-grpdlg__path" title={m.root ?? undefined}>
                    {label || m.duty || t('cf.group.idle')}
                  </span>
                </span>
                <button
                  type="button"
                  className="cf-grpdlg__rowbtn"
                  aria-label={fill(t('cf.group.removeTeamOf'), { name: m.name })}
                  title={t('cf.group.removeTeam')}
                  disabled={busy}
                  onClick={() => onRemove(m)}
                >
                  <UserMinus size={14} />
                </button>
              </div>
            )
          })}
        </div>
      )}
      <p className="cf-grpdlg__note">{t('cf.group.removeTeamHint')}</p>
    </div>
  )
}

/** 群设置的基础三项（群名 / 仓库 / 团队数上限）：受控输入，改动顺手清掉上一次的错误。 */
function GroupSettingsFields({
  title,
  repo,
  limit,
  busy,
  onTitle,
  onRepo,
  onLimit
}: {
  title: string
  repo: string
  limit: string
  busy: boolean
  onTitle: (v: string) => void
  onRepo: (v: string) => void
  onLimit: (v: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="cf-grpdlg__form">
      <label className="cf-field">
        <span className="cf-field__label">{t('cf.group.groupNameLabel')}</span>
        <input
          className="cf-input"
          value={title}
          placeholder={t('cf.group.groupNamePlaceholder')}
          disabled={busy}
          onChange={(e) => onTitle(e.target.value)}
        />
      </label>
      <label className="cf-field">
        <span className="cf-field__label">{t('cf.group.repoLabel')}</span>
        <input
          className="cf-input"
          value={repo}
          placeholder={t('cf.group.repoPlaceholder')}
          disabled={busy}
          onChange={(e) => onRepo(e.target.value)}
        />
      </label>
      {/* #223 团队数上限：默认 3，可改；界面判满用它（满时拖入直接 toast），主进程成员总上限仍兜底。 */}
      <label className="cf-field">
        <span className="cf-field__label">{t('cf.group.teamLimitLabel')}</span>
        <input
          className="cf-input cf-grpdlg__limit"
          type="number"
          min={1}
          max={MAX_TEAM_MEMBERS}
          step={1}
          value={limit}
          disabled={busy}
          onChange={(e) => onLimit(e.target.value)}
        />
        <span className="cf-setrow__note">{fill(t('cf.group.teamLimitHint'), { max: String(MAX_TEAM_MEMBERS) })}</span>
      </label>
    </div>
  )
}

/**
 * #154 群设置（P1-1）：群名 / 群管理角色 / 仓库 / 团队清单（含移除）/ 解散。
 *
 * 群行右键只留一个「群设置」入口，解散从右键菜单收进来（P0-3 的确认流程仍由外壳跑）。
 * 团队移除沿用《移除团队》的确认流程（外壳 onRemoveTeam 里走 removeMemberFrom）。
 *
 * 保存按钮只提交**变了的字段**；某项失败把原因留在弹层里（不关），成功的项已经生效。
 */
export function GroupSettingsDialog({
  group,
  personas,
  onClose,
  onSave,
  onRemoveTeam,
  onDissolve
}: {
  group: SessionMeta
  personas: Persona[]
  onClose: () => void
  /** 保存改动；返回错误文案（非空 = 失败，留在弹层里），成功回 null。 */
  onSave: (patch: GroupSettingsPatch) => Promise<string | null>
  onRemoveTeam: (m: MemberMeta) => void
  onDissolve: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [title, setTitle] = useState(group.title ?? '')
  const [repo, setRepo] = useState(group.baseRepo ?? '')
  const [personaId, setPersonaId] = useState(group.personaId ?? '')
  const [limit, setLimit] = useState(String(teamLimitOf(group)))
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const aliveRef = useRef(true)
  const teams = useMemo(() => teamsOf(group), [group])
  const mergedPersonas = useMemo(() => {
    // 当前群管理角色不在花名册里（角色被删）时也把它列出来，免得一打开就「没有选中项」。
    if (!personaId || personas.some((p) => p.id === personaId)) return personas
    return personas
  }, [personas, personaId])
  const personaName = personas.find((p) => p.id === (group.personaId ?? ''))?.name

  const save = async (): Promise<void> => {
    if (busy) return
    const rawLimit = limit.trim()
    const limitNum = Number(rawLimit)
    if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > MAX_TEAM_MEMBERS) {
      setErr(fill(t('cf.group.teamLimitInvalid'), { max: String(MAX_TEAM_MEMBERS) }))
      return
    }
    const patch = diffGroupSettings(group, { title, repo, personaId, limit })
    if (!Object.keys(patch).length) {
      onClose()
      return
    }
    setBusy(true)
    setErr('')
    const message = await onSave(patch)
    if (!aliveRef.current) return
    setBusy(false)
    if (message) setErr(message)
    else onClose()
  }

  const titleId = 'cf-grp-settings-title'

  return (
    <Modal open onClose={onClose} width={520} labelledBy={titleId} className="bd-dialog cf-grpdlg">
      {/* 头部照原版弹窗（设置 / 任务 / 模型总览）：`.cf-modal__head` + 标题 + 右上角 ✕ 关闭。
          之前只有一行 `.modal__title`，没有 ✕——用户点名「群设置的弹窗没参考其他原版弹窗吗？连右上角的 x 都没有」。
          ✕ 与「取消」同一个动作（onClose），保存中禁用（同取消按钮）。 */}
      <DialogHead titleId={titleId} title={t('cf.group.settingsTitle')} busy={busy} onClose={onClose} />

      <GroupSettingsFields
        title={title}
        repo={repo}
        limit={limit}
        busy={busy}
        onTitle={(v) => {
          setTitle(v)
          setErr('')
        }}
        onRepo={(v) => {
          setRepo(v)
          setErr('')
        }}
        onLimit={(v) => {
          setLimit(v)
          setErr('')
        }}
      />

      {/* 群管理角色：当前角色名在说明里给一眼；点一行换角色。 */}
      <RolePicker
        personas={mergedPersonas}
        personaId={personaId}
        busy={busy}
        hint={personaName ? fill(t('cf.group.managerNow'), { name: personaName }) : undefined}
        onPick={(id) => {
          setPersonaId(id)
          setErr('')
        }}
      />

      {/* 团队清单：含移除（与团队胶囊行尾的移除同一套确认流程）。 */}
      <GroupTeamList
        teams={teams}
        personas={personas}
        owner={personas.find((p) => p.id === (group.personaId ?? ''))}
        busy={busy}
        onRemove={onRemoveTeam}
      />

      {!!err && <p className="cf-setrow__note--warn">{err}</p>}

      <div className="modal__actions cf-grpdlg__actions">
        <button
          type="button"
          className="btn btn--ghost cf-grpdlg__danger"
          disabled={busy}
          onClick={() => {
            aliveRef.current = false
            onDissolve()
          }}
        >
          <Trash2 size={14} />
          {t('cf.group.dissolve')}
        </button>
        <span className="cf-grpdlg__spacer" />
        <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
          {t('cf.group.cancel')}
        </button>
        <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={busy}>
          <Pencil size={14} />
          {busy ? t('cf.group.settingsSaving') : t('cf.group.settingsSave')}
        </button>
      </div>
    </Modal>
  )
}
