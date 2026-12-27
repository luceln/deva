import {
  BOARD_COLUMN_ORDER,
  BOARD_HUMAN_CALLER,
  type BoardCardCreate,
  type BoardCardDetailPatch,
  type BoardCardUpdate,
  type BoardCloseoutValues,
  type BoardColumn,
  type BoardCommentInput,
  type BoardDecision,
  type BoardDecisionInput,
  type BoardDecisionStatusInput,
  type BoardFeatureWriteAction,
  type BoardMilestone,
  type BoardProjectCreate,
  type BoardProjectDeleteMode,
  type BoardProjectUpdate,
  type BoardVerificationCategory,
  type BoardVerificationResult,
  type BoardWriteResult
} from '../../../../shared/board-protocol'
import type { PlusActResult } from '../../../../shared/remote-web-plus'
import type { WebServerFrame } from '../../../../shared/remote-web'
import { advanceCard } from '../../board-advance'
import { reopenCard, restoreDiscarded } from '../../board-archive'
import { confirmDraft, createCard, deleteCard, saveDetail, setColumn, updateCard } from '../../board-card'
import { claimCardByHuman, unclaimCard } from '../../board-claim'
import { closeoutWithTestGate } from '../../board-closeout-run'
import { addComment, removeComment, setCommentBlocking, setCommentResolved } from '../../board-comment'
import { addDecision, removeDecision, setDecisionRejectReason, setDecisionStage, setDecisionStatus } from '../../board-decision'
import {
  FIELD_LABELS,
  assignChildWrite,
  childStateNoop,
  childStateWrite,
  featureWrite,
  fieldLabels,
  noticeAfter,
  sessionTitle,
  testGateFieldError
} from '../../board-ipc'
import {
  queueBoardNotice,
  textAssignChild,
  textCardFields,
  textChildShelved,
  textChildState,
  textCommentAdded,
  textCommentBlocking,
  textCommentRemoved,
  textCommentResolved,
  textCommitAdded,
  textConfirmDraft,
  textDecision,
  textDecisionAdded,
  textDecisionRejectReason,
  textDecisionRemoved,
  textDecisionStage,
  textDiscarded,
  textMilestoneAdded,
  textMove,
  textMoveTo,
  textReopened,
  textRestored,
  textUnclaim,
  textVerificationAdded
} from '../../board-notice'
import { getCard, isClosed, isDiscarded } from '../../board-store'
import { addCommit, resolveCommitChecked } from '../../board-commits'
import { ensureTestCheck } from '../../board-checks'
import { addMilestone } from '../../board-milestone'
import { archiveProject, createProject, deleteProject, unarchiveProject, updateProject } from '../../board-project'
import { runVerification } from '../../board-verify'

/**
 * 手机端 `plus_act` 的服务端执行：把请求里的 `act` 分派到与 PC 看板 IPC（`board-ipc.ts`）相同的
 * 服务层函数，并沿用同一套「写成功才发看板动作通知」口径（文案 / wake 档取自 `board-notice.ts`，
 * 通知函数与字段标签直接复用 `board-ipc.ts` 导出的那份）。
 *
 * **门禁不在这里判**：`advanceCard` 自己逐门复判（证据不齐整列拒绝、返回 gates 与 maxReachable）、
 * 强推由它写 `advance-force` 系统留痕、`closeoutWithTestGate` 先跑测试门再结项、`testGateFieldError`
 * 拒掉经通道改测试门字段的请求。手机界面上的缺口预检只是提示，真正的判定一律以这里的服务层返回为准。
 *
 * 身份恒为 `BOARD_HUMAN_CALLER`：与 PC 的 `taskboard:*` 同口径，请求里不接收 caller。
 *
 * 返回一律是 `PlusActResult`（不抛异常）：不认识的 `act`、缺参数、参数类型不对都给 `invalid` 回执，
 * 由 adapter 原样装进 `plus_act_result` 帧；`adapter.ts` 只负责帧收发与 rid 关联。
 */

const invalid = (message: string): PlusActResult => ({ ok: false, reason: 'invalid', message })

/** 非空字符串参数（trim 后）；不是字符串或空串给 null，由调用方回 invalid。 */
function str(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim()
  return s ? s : null
}

/** 执行一条 `plus_act` 的 `act`（`PlusActRequest` 的形状）。 */
export async function applyBoardAct(raw: unknown): Promise<PlusActResult> {
  const a = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const act = typeof a.act === 'string' ? a.act : ''
  switch (act) {
    case 'create':
      return actCreate(a.input)
    case 'update':
      return actUpdate(a)
    case 'save-detail':
      return actSaveDetail(a)
    case 'confirm-draft':
      return actConfirmDraft(a)
    case 'set-column':
      return actSetColumn(a)
    case 'advance-force':
      return actAdvanceForce(a)
    case 'remove':
      return actRemove(a)
    case 'restore':
      return actRestore(a)
    case 'reopen':
      return actReopen(a)
    case 'feature-write':
      return actFeatureWrite(a)
    case 'child-state':
      return actChildState(a)
    case 'assign-child':
      return actAssignChild(a)
    case 'claim':
      return actClaim(a)
    case 'unclaim':
      return actUnclaim(a)
    case 'comment-add':
      return actCommentAdd(a)
    case 'comment-resolve':
      return actCommentResolve(a)
    case 'comment-blocking':
      return actCommentBlocking(a)
    case 'comment-remove':
      return actCommentRemove(a)
    case 'decision-status':
      return actDecisionStatus(a)
    case 'decision-stage':
      return actDecisionStage(a)
    case 'decision-reject-reason':
      return actDecisionRejectReason(a)
    case 'decision-remove':
      return actDecisionRemove(a)
    case 'closeout':
      return actCloseout(a)
    case 'decision-add':
      return actDecisionAdd(a)
    case 'verify':
      return actVerify(a)
    case 'milestone':
      return actMilestone(a)
    case 'commit-add':
      return actCommitAdd(a)
    case 'project-create':
      return actProjectCreate(a)
    case 'project-update':
      return actProjectUpdate(a)
    case 'project-archive':
      return actProjectArchive(a)
    case 'project-unarchive':
      return actProjectUnarchive(a)
    case 'project-delete':
      return actProjectDelete(a)
    default:
      /* 不静默回 ok：版本不一致（旧电脑端不认识新动作）时静默成功会让手机以为已经落盘。 */
      return invalid(`不认识的看板操作：${act || '（缺少 act）'}`)
  }
}

/** 新建卡（`taskboard:create`）：creator 由电脑端填「本机用户」，测试门字段在通道层拒绝。 */
function actCreate(raw: unknown): PlusActResult {
  if (!raw || typeof raw !== 'object') return invalid('create 缺少 input')
  const input = raw as Omit<BoardCardCreate, 'creator'>
  const denied = testGateFieldError(input)
  if (denied) return denied
  return createCard({ ...input, creator: { id: BOARD_HUMAN_CALLER.id, name: BOARD_HUMAN_CALLER.name } })
}

/** 改卡协议字段（`taskboard:update`）：测试门字段同样整次拒掉。 */
function actUpdate(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('update 缺少 id')
  if (!a.patch || typeof a.patch !== 'object') return invalid('update 缺少 patch')
  const patch = a.patch as Omit<BoardCardUpdate, 'id'>
  const denied = testGateFieldError(patch)
  if (denied) return denied
  return noticeAfter(updateCard({ ...patch, id }, BOARD_HUMAN_CALLER), (card) => ({
    text: textCardFields(card, fieldLabels(patch)),
    wake: false
  }))
}

/** 详情字段（`taskboard:save-detail`）：描述 / 优先级 / 标签。 */
function actSaveDetail(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('save-detail 缺少 id')
  if (!a.patch || typeof a.patch !== 'object') return invalid('save-detail 缺少 patch')
  const patch = a.patch as BoardCardDetailPatch
  return noticeAfter(saveDetail(id, patch), (card) => ({
    text: textCardFields(card, fieldLabels(patch)),
    wake: false
  }))
}

/** 草稿转正（`taskboard:confirm-draft`）：清 draft / dragged，列不动。 */
function actConfirmDraft(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('confirm-draft 缺少 id')
  return noticeAfter(confirmDraft(id, BOARD_HUMAN_CALLER), (card) => ({
    text: textConfirmDraft(card),
    wake: true
  }))
}

/**
 * 换列（`taskboard:set-column`）：所有向前推进统一走 `advanceCard`（逐门证据 + 一次落盘，
 * 证据不齐整体拒绝，返回的 message 已含每道门 ✓/✗、缺口事实与 `maxReachable`）；
 * 回退 / 取消 / 同列走 `setColumn`。`dragged` 按入参落（正常推进 false、手工换列 true）。
 */
function actSetColumn(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('set-column 缺少 id')
  const column = a.column as BoardColumn
  const dragged = a.dragged === true
  const from = getCard(id)?.column
  const fromIdx = from ? BOARD_COLUMN_ORDER.indexOf(from) : -1
  const toIdx = BOARD_COLUMN_ORDER.indexOf(column)
  const r =
    from && fromIdx >= 0 && toIdx > fromIdx
      ? advanceCard(id, column, BOARD_HUMAN_CALLER, { dragged })
      : setColumn(id, column, dragged, BOARD_HUMAN_CALLER)
  return noticeAfter(r, (card) => ({
    text: from ? textMove(card, from, column) : textMoveTo(card, column),
    wake: false
  }))
}

/** 带缺口强推（`taskboard:advance-force`）：缺口系统留痕由 `advanceCard(force:true)` 写。 */
function actAdvanceForce(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('advance-force 缺少 id')
  const column = a.column as BoardColumn
  const dragged = a.dragged === true
  const from = getCard(id)?.column
  const r = advanceCard(id, column, BOARD_HUMAN_CALLER, { dragged, force: true })
  return noticeAfter(r, (card) => ({
    text: from ? textMove(card, from, column) : textMoveTo(card, column),
    wake: false
  }))
}

/** 移进回收站（`taskboard:remove`）：回执 `card: null`，通知用删前的卡面拼。 */
function actRemove(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('remove 缺少 id')
  const before = getCard(id)
  const r = deleteCard(id, BOARD_HUMAN_CALLER)
  if (before && (r.ok || r.reason === 'write-failed')) {
    queueBoardNotice(before.sessionId, { text: textDiscarded(before), wake: true })
  }
  return r
}

/** 从回收站恢复（`taskboard:restore-discarded`）。 */
function actRestore(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('restore 缺少 id')
  return noticeAfter(restoreDiscarded(id), (card) => ({ text: textRestored(card), wake: true }))
}

/** 已结项的卡重新打开（`taskboard:reopen`）。 */
function actReopen(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('reopen 缺少 id')
  return noticeAfter(reopenCard(id), (card) => ({ text: textReopened(card), wake: true }))
}

/** 功能点局部写（`taskboard:feature-write`）：按 id 定位，不整段替换。 */
function actFeatureWrite(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('feature-write 缺少 id')
  if (!a.action || typeof a.action !== 'object') return invalid('feature-write 缺少 action')
  return noticeAfter(featureWrite(id, a.action as BoardFeatureWriteAction), (card) => ({
    text: textCardFields(card, [FIELD_LABELS.features]),
    wake: true
  }))
}

/** 工作项状态 / 搁置（`taskboard:child-state`）：空操作不发通知（卡上一个字没变）。 */
function actChildState(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('child-state 缺少 id')
  const arg = { cardId: id, state: a.state, shelved: a.shelved }
  const noop = childStateNoop(arg)
  const r = childStateWrite(arg)
  if (!r.ok || noop) return r
  const shelved = arg.shelved
  return noticeAfter(r, (card) =>
    typeof shelved === 'boolean'
      ? { text: textChildShelved(card, shelved), wake: false }
      : { text: textChildState(card, String(arg.state ?? '')), wake: true }
  )
}

/** 挂到归类 / 移出归类（`taskboard:assign-child`）：`parentId: null` = 移出；幂等空操作不发通知。 */
function actAssignChild(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('assign-child 缺少 id')
  const { r, parent, noop } = assignChildWrite({ cardId: id, parentId: a.parentId ?? null })
  if (!r.ok || noop) return r
  return noticeAfter(r, (card) => ({
    text: textAssignChild(card, parent ? { seq: parent.seq, title: parent.title } : null),
    wake: false
  }))
}

/** 指派认领会话（`taskboard:claim`）：认领本身不发看板动作通知（指派通知在 board-claim.ts 里）。 */
function actClaim(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('claim 缺少 id')
  const sessionId = str(a.sessionId)
  if (!sessionId) return invalid('claim 缺少 sessionId')
  const sessionName = typeof a.sessionName === 'string' ? a.sessionName : undefined
  return claimCardByHuman(id, sessionId, sessionName, BOARD_HUMAN_CALLER)
}

/** 撤回认领（`taskboard:unclaim`）。 */
function actUnclaim(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('unclaim 缺少 id')
  const sessionId = str(a.sessionId)
  if (!sessionId) return invalid('unclaim 缺少 sessionId')
  return noticeAfter(unclaimCard(id, sessionId, BOARD_HUMAN_CALLER), (card) => ({
    text: textUnclaim(card, sessionTitle(sessionId)),
    wake: false
  }))
}

/** 写评论 / 回复（`taskboard:add-comment`）：作者是「本机用户」（评论类型由 caller 推导为人的 note）。 */
function actCommentAdd(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('comment-add 缺少 id')
  const body = typeof a.body === 'string' ? a.body : ''
  const extra = (a.input && typeof a.input === 'object' ? a.input : {}) as Pick<BoardCommentInput, 'parentId' | 'blocking'>
  const parentId = str(extra.parentId)
  const input: BoardCommentInput = {
    authorId: BOARD_HUMAN_CALLER.id,
    authorName: BOARD_HUMAN_CALLER.name,
    body,
    ...(parentId ? { parentId } : {}),
    ...(typeof extra.blocking === 'boolean' ? { blocking: extra.blocking } : {})
  }
  return noticeAfter(addComment(id, input, BOARD_HUMAN_CALLER), (card) => ({
    text: textCommentAdded(card, input.body),
    wake: true
  }))
}

/** 标记 / 取消标记评论「已解决」（`taskboard:set-comment-resolved`）。 */
function actCommentResolve(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('comment-resolve 缺少 id')
  const commentId = str(a.commentId)
  if (!commentId) return invalid('comment-resolve 缺少 commentId')
  const resolved = a.resolved === true
  return noticeAfter(setCommentResolved(id, commentId, resolved, BOARD_HUMAN_CALLER), (card) => ({
    text: textCommentResolved(card, resolved),
    wake: false
  }))
}

/** 切换评论「待处理 / 记录」（`taskboard:set-comment-blocking`）：文案取写回后卡里那条的值。 */
function actCommentBlocking(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('comment-blocking 缺少 id')
  const commentId = str(a.commentId)
  if (!commentId) return invalid('comment-blocking 缺少 commentId')
  const blocking = a.blocking === true
  return noticeAfter(setCommentBlocking(id, commentId, blocking, BOARD_HUMAN_CALLER), (card) => {
    const actual = card.comments.find((x) => x.id === commentId)?.blocking === true
    return { text: textCommentBlocking(card, actual), wake: false }
  })
}

/** 删评论（`taskboard:remove-comment`）：回执带 `removed`（实际删掉的条数，含二级回复）。 */
function actCommentRemove(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('comment-remove 缺少 id')
  const commentId = str(a.commentId)
  if (!commentId) return invalid('comment-remove 缺少 commentId')
  return noticeAfter(removeComment(id, commentId, BOARD_HUMAN_CALLER), (card) => ({
    text: textCommentRemoved(card),
    wake: true
  }))
}

/** 改决策状态（`taskboard:set-decision-status`）：确认 / 驳回 / 重新考虑 / 取代。 */
function actDecisionStatus(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('decision-status 缺少 id')
  const decisionId = str(a.decisionId)
  if (!decisionId) return invalid('decision-status 缺少 decisionId')
  if (!a.input || typeof a.input !== 'object') return invalid('decision-status 缺少 input')
  const input = a.input as BoardDecisionStatusInput
  return noticeAfter(setDecisionStatus(id, decisionId, input, BOARD_HUMAN_CALLER), (card) => {
    const d = card.decisions?.find((x) => x.id === decisionId)
    return { text: textDecision(card, input.status === 'confirmed', d?.conclusion ?? ''), wake: true }
  })
}

/** 改决策层级（`taskboard:set-decision-stage`）。 */
function actDecisionStage(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('decision-stage 缺少 id')
  const decisionId = str(a.decisionId)
  if (!decisionId) return invalid('decision-stage 缺少 decisionId')
  const stage = a.stage as BoardDecision['stage']
  return noticeAfter(setDecisionStage(id, decisionId, stage), (card) => ({
    text: textDecisionStage(card, stage),
    wake: true
  }))
}

/** 补 / 改驳回理由（`taskboard:set-decision-reject-reason`）：只记进队列、不唤醒（wake:false）。 */
function actDecisionRejectReason(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('decision-reject-reason 缺少 id')
  const decisionId = str(a.decisionId)
  if (!decisionId) return invalid('decision-reject-reason 缺少 decisionId')
  const reason = typeof a.reason === 'string' ? a.reason : ''
  return noticeAfter(setDecisionRejectReason(id, decisionId, reason, BOARD_HUMAN_CALLER), (card) => {
    const d = card.decisions?.find((x) => x.id === decisionId)
    return { text: textDecisionRejectReason(card, d?.conclusion ?? ''), wake: false }
  })
}

/** 删决策（`taskboard:remove-decision`）。 */
function actDecisionRemove(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('decision-remove 缺少 id')
  const decisionId = str(a.decisionId)
  if (!decisionId) return invalid('decision-remove 缺少 decisionId')
  return noticeAfter(removeDecision(id, decisionId, BOARD_HUMAN_CALLER), (card) => ({
    text: textDecisionRemoved(card),
    wake: true
  }))
}

/** 结项（`taskboard:closeout`）：先跑测试门再结项，结项回流也在 `closeoutWithTestGate` 里。 */
async function actCloseout(a: Record<string, unknown>): Promise<PlusActResult> {
  const id = str(a.id)
  if (!id) return invalid('closeout 缺少 id')
  if (!a.values || typeof a.values !== 'object') return invalid('closeout 缺少 values')
  return closeoutWithTestGate(id, a.values as BoardCloseoutValues)
}

/** 新增决策（`addDecision`）：`decidedBy` 由电脑端按身份填（恒 user），请求里不接受（那是让手机自封身份）。 */
function actDecisionAdd(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('decision-add 缺少 id')
  if (!a.input || typeof a.input !== 'object') return invalid('decision-add 缺少 input')
  const input = a.input as Omit<BoardDecisionInput, 'decidedBy'>
  return noticeAfter(addDecision(id, { ...input, decidedBy: BOARD_HUMAN_CALLER.id }, BOARD_HUMAN_CALLER), (card) => ({
    text: textDecisionAdded(card, input.conclusion),
    wake: true
  }))
}

/** 记验收（`runVerification`）：title / category / result 的枚举与空值由服务层判，这里只做形状收窄。 */
function actVerify(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('verify 缺少 id')
  if (!a.input || typeof a.input !== 'object') return invalid('verify 缺少 input')
  const raw = a.input as Record<string, unknown>
  const input = {
    title: typeof raw.title === 'string' ? raw.title : '',
    category: raw.category as BoardVerificationCategory,
    result: raw.result as BoardVerificationResult,
    ...(typeof raw.command === 'string' ? { command: raw.command } : {}),
    ...(typeof raw.evidence === 'string' ? { evidence: raw.evidence } : {})
  }
  return noticeAfter(runVerification(id, input), (card) => ({
    text: textVerificationAdded(card, input.title),
    wake: true
  }))
}

/** 记里程碑（`addMilestone`）：stage 六值 / title 空值 / link.kind 与 ref 由服务层判（#214 起支持 `kind: 'cr'`）。 */
function actMilestone(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('milestone 缺少 id')
  if (!a.input || typeof a.input !== 'object') return invalid('milestone 缺少 input')
  const raw = a.input as Record<string, unknown>
  const input = {
    stage: raw.stage as BoardMilestone['stage'],
    title: typeof raw.title === 'string' ? raw.title : '',
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    ...(raw.link && typeof raw.link === 'object' ? { link: raw.link as BoardMilestone['link'] } : {})
  }
  return noticeAfter(addMilestone(id, input), (card) => ({
    text: textMilestoneAdded(card, input.title),
    wake: true
  }))
}

/**
 * 挂提交（与 `board_link_commit` 同源）：`resolveCommitChecked` 校验 sha（无工作区放行但视为未校验），
 * `ensureTestCheck` 跑 #58 测试门（未过 / 超时 / 过期都不挂），再 `addCommit` 落盘。
 * 与工具层唯一的差别：`source` 记 `manual`（手机人工挂的），不是 `agent`。
 */
async function actCommitAdd(a: Record<string, unknown>): Promise<PlusActResult> {
  const id = str(a.id)
  if (!id) return invalid('commit-add 缺少 id')
  const shaInput = str(a.sha)
  if (!shaInput) return invalid('commit-add 缺少 sha')
  const resolved = await resolveCommitChecked(shaInput)
  if (resolved.kind === 'bad-format') return invalid(`\`${shaInput}\` 不是合法的提交 sha（需 4-40 位十六进制）`)
  if (resolved.kind === 'not-found') return invalid(`仓库里找不到这个提交：\`${shaInput}\``)
  const verified = resolved.kind === 'ok' ? resolved.ref : null
  /* 只对「还活着」的卡跑测试门：结项 / 回收站 / 不存在的卡交给 `addCommit` 给出原本的拒绝原因。 */
  const before = getCard(id)
  if (before && !isClosed(before) && !isDiscarded(before)) {
    const gate = await ensureTestCheck(id)
    if (!gate.ok) return { ok: false, reason: 'invalid', message: gate.message ?? '测试门未通过，提交没有挂上' }
  }
  const sha = verified?.sha ?? shaInput
  return noticeAfter(
    addCommit(id, {
      sha,
      message: verified?.message ?? (typeof a.message === 'string' ? a.message : ''),
      ...(verified?.author
        ? { author: verified.author }
        : typeof a.author === 'string' && a.author
          ? { author: a.author }
          : {}),
      ...(verified?.at !== undefined ? { at: verified.at } : {}),
      ...(typeof a.package === 'string' && a.package.trim() ? { package: a.package.trim() } : {}),
      source: 'manual',
      ...(typeof a.additions === 'number' ? { additions: a.additions } : {}),
      ...(typeof a.deletions === 'number' ? { deletions: a.deletions } : {})
    }),
    (card) => ({ text: textCommitAdded(card, sha), wake: true })
  )
}

/** 项目写操作的回执映射：项目不是卡，成功回 `card:null`，失败只带原因（项目详情由 `plus_board_delta` 的 projects 整体刷新）。 */
function projectResult(r: BoardWriteResult<unknown>): PlusActResult {
  return r.ok ? { ok: true, card: null } : { ok: false, reason: r.reason, message: r.message }
}

/** 新建项目（`createProject`）。 */
function actProjectCreate(a: Record<string, unknown>): PlusActResult {
  if (!a.input || typeof a.input !== 'object') return invalid('project-create 缺少 input')
  return projectResult(createProject(a.input as BoardProjectCreate))
}

/** 改项目（`updateProject`）：改名 / 设根目录。 */
function actProjectUpdate(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('project-update 缺少 id')
  if (!a.patch || typeof a.patch !== 'object') return invalid('project-update 缺少 patch')
  return projectResult(updateProject(id, a.patch as BoardProjectUpdate))
}

/** 归档项目（`archiveProject`）：项目保留、卡不动。 */
function actProjectArchive(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('project-archive 缺少 id')
  return projectResult(archiveProject(id))
}

/** 恢复归档项目（`unarchiveProject`）。 */
function actProjectUnarchive(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('project-unarchive 缺少 id')
  return projectResult(unarchiveProject(id))
}

/** 删除项目（`deleteProject`）：`mode` 必填；人类专属，恒 BOARD_HUMAN_CALLER。 */
function actProjectDelete(a: Record<string, unknown>): PlusActResult {
  const id = str(a.id)
  if (!id) return invalid('project-delete 缺少 id')
  if (!a.mode || typeof a.mode !== 'object') return invalid('project-delete 缺少 mode')
  return projectResult(deleteProject(id, a.mode as BoardProjectDeleteMode, BOARD_HUMAN_CALLER))
}

/**
 * `plus_act` 帧的通道处理（`adapter.ts` 的 `onFrame` 调它）：执行 `act`，回一条 `plus_act_result`
 * （rid 原样带回）。放这里而不是 `adapter.ts`，是因为 adapter 已过 800 行硬线，而这段是协议层的事。
 *
 *  · 回执只回给发起这次操作的连接（`send` 就是那条连接的），不广播；写成功后的看板增量由
 *    `onBoardChanged → BoardFeed` 统一按 300ms 合并下发（`plus_board_delta`），这里不另推；
 *  · `applyBoardAct` 自己把「不认识的 act / 缺参数」这类判成 `invalid` 回执（不抛异常），
 *    真抛了异常（服务层 bug）时回 `reason:'error'`，不让手机端的 rid 永远悬着；
 *  · 缺 rid 回现有错误帧 `err`（`bad_request`）：没有 rid 就没法关联回执。
 */
export async function handlePlusAct(send: (f: WebServerFrame) => void, rid: unknown, act: unknown): Promise<void> {
  if (typeof rid !== 'string' || !rid) {
    send({ t: 'err', code: 'bad_request', message: 'plus_act 缺少 rid，无法回执' })
    return
  }
  try {
    send({ t: 'plus_act_result', rid, result: await applyBoardAct(act) })
  } catch (e) {
    const message = (e as Error)?.message ?? String(e)
    console.warn(`[remote-web] plus_act 执行异常（rid ${rid}）：${message}`)
    send({
      t: 'plus_act_result',
      rid,
      result: { ok: false, reason: 'error', message: `电脑端执行看板操作时出错：${message}` }
    })
  }
}
