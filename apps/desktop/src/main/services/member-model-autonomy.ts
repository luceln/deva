/**
 * 「允许 AI 按任务自主切换本对话成员模型」的会话级授权开关（#44 的后端判定入口）。
 *
 * 为什么单独一个模块、只有 get / set 两个函数：这个布尔是**唯一的授权真相**，主进程有两处要读它——
 * 成员工具执行前的服务层守卫（`chat-members.ts` switchMemberModel）与界面查询（`chat:` IPC）。
 * 判定只在这里产出一处，别处不再拿提示词或界面态代替。
 *
 * 存在会话属性 `StoredSession.memberModelAutonomy` 上，不新造配置体系：它就是「这个对话允不允许 AI 自己换
 * 成员模型」的一格记忆。缺省关闭。关闭只阻止新的自主切换，不回滚已经换过的模型（那些换由成员会话自己记着）。
 */
import { getSession, save as saveProject } from './chat-store'
import { publishSessionsChanged } from './chat-bus'

/** 本对话是否已授权 AI 自主切换成员模型。会话不存在 / 没设过 → false（默认关闭）。 */
export function getMemberModelAutonomy(mainId: string): boolean {
  if (typeof mainId !== 'string' || !mainId) return false
  return getSession(mainId)?.memberModelAutonomy === true
}

/**
 * 设置本对话的授权开关并落盘。
 *
 * 只改这一格布尔，**不触发任何换模动作**（开启不代表立刻批量改，见 #44 语义）。关闭同理，只停新的自主切换、
 * 不回滚已换的模型。
 *
 * 返回值就是 `saveProject` 的结果：写不进磁盘时把内存值也回滚，避免「界面显示已开、重启又变回关」。
 * 会话不存在（尚未建档）时无处可存，返回 false。
 */
export function setMemberModelAutonomy(mainId: string, enabled: boolean): boolean {
  if (typeof mainId !== 'string' || !mainId) return false
  const session = getSession(mainId)
  if (!session) return false
  const prev = session.memberModelAutonomy
  session.memberModelAutonomy = enabled
  const wrote = saveProject(mainId)
  if (!wrote) {
    // 落盘失败：回滚内存，别让界面与磁盘不一致（与 setSessionModel 那类写盘失败同口径）。
    if (prev === undefined) delete session.memberModelAutonomy
    else session.memberModelAutonomy = prev
    return false
  }
  publishSessionsChanged()
  return true
}
