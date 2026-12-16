/**
 * 「测试命令」只读展示区（#58 测试门）。
 *
 * ## 为什么只读
 *
 * 用户澄清：**命令只由 AI 设置（`board_set_test_command`），检查结果只由服务层在挂提交 / 结项前
 * 自动写入**。界面这里只展示「配了什么命令、最近一次跑得怎么样、当前门为什么没过」——
 * 不放输入框、不放「运行测试」、不放「手动记通过」。
 * 理由：卡上的测试门是给 AI 与完成门用的硬证据，人能改就等于能绕过它；
 * 要改命令就去找会话里的 AI，要真跑一次就挂提交或结项，服务层会按当前 HEAD 跑。
 *
 * ## 数据从哪来
 *
 * 卡上的 `testCommand` 决定要不要出现这一块（未配 = 整块不渲染，旧卡缺省即未配）。
 * 首次渲染用卡上已有的 `testCheck` 直接出内容，随后调只读 IPC `testGateState(cardId)`
 * 拿「当前判定」（`gate.ok` / `gate.reason`）——HEAD 变了、命令改了这些过期判定只有主进程
 * 重算得出来（渲染层没有 git）。IPC 不返回或失败时退回用卡上记录展示，不报错、不空白。
 */
import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight, SquareTerminal } from 'lucide-react'
import type { BoardCardCheck, BoardTestGateReason, BoardTestGateState } from '../../../shared/board-protocol'
import { useI18n } from '../i18n/i18n'
import { boardApi } from './board-api'
import { fill } from './shell-common'
import { relativeTime } from './board-shared'

/** 门不通过的原因 → 文案键。`passed` / `not-configured` 不走这里（那时整块不显示失败态）。 */
const REASON_KEY: Record<BoardTestGateReason, string> = {
  'not-configured': 'cf.board.testReasonMissing',
  passed: 'cf.board.testGateOk',
  missing: 'cf.board.testReasonMissing',
  'stale-command': 'cf.board.testReasonStaleCommand',
  'stale-head': 'cf.board.testReasonStaleHead',
  failed: 'cf.board.testReasonFailed',
  timeout: 'cf.board.testReasonTimeout',
  'spawn-error': 'cf.board.testReasonSpawnError',
  'no-root': 'cf.board.testReasonNoRoot'
}

/** 一次检查的结果标签：超时 / 未能执行 / 通过 / 失败（顺序按严重度，先判更具体的）。 */
function resultKeyOf(check: BoardCardCheck): { key: string; ok: boolean } {
  if (check.timedOut) return { key: 'cf.board.testResultTimeout', ok: false }
  if (check.error) return { key: 'cf.board.testResultError', ok: false }
  return check.ok ? { key: 'cf.board.testResultPass', ok: true } : { key: 'cf.board.testResultFail', ok: false }
}

/** 输出尾部：只在有内容时出现；默认折叠，展开后等宽滚动看末尾。 */
function OutputBlock({
  label,
  text
}: {
  label: string
  text: string
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  if (!text.trim()) return null
  const lines = text.split('\n')
  return (
    <div className="bd__testoutput">
      <button
        type="button"
        className="bd__testoutputtoggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
        {label}
      </button>
      {open && (
        <pre className="bd__testoutputtext" aria-label={label}>
          {lines.join('\n')}
        </pre>
      )}
    </div>
  )
}

export function BoardTestCommand({
  cardId,
  testCommand,
  testCheck
}: {
  cardId: string
  testCommand?: string
  /** 卡上最近一次检查记录（无命令时整块不显示，这里仅在已配命令时用到）。 */
  testCheck?: BoardCardCheck
}): React.JSX.Element | null {
  const { t } = useI18n()
  const configured = typeof testCommand === 'string' && testCommand.trim().length > 0
  const [state, setState] = useState<BoardTestGateState | null>(null)

  /* 只读预检：换卡 / 换命令时重取当前判定。失败静默退回卡上记录（不打断详情页）。 */
  useEffect(() => {
    if (!configured) {
      setState(null)
      return
    }
    let alive = true
    void boardApi()
      .testGateState(cardId)
      .then((s) => {
        if (alive) setState(s)
      })
      .catch(() => {
        if (alive) setState(null)
      })
    return () => {
      alive = false
    }
  }, [configured, cardId, testCommand])

  if (!configured) return null

  const command = state?.command || (testCommand as string).trim()
  const check = state?.lastCheck ?? testCheck ?? null
  const gate = state?.gate ?? null
  const timeoutMs = state?.timeoutMs
  const timeoutText =
    typeof timeoutMs === 'number' && timeoutMs > 0
      ? fill(t('cf.board.testTimeoutValue'), { n: String(Math.round(timeoutMs / 1000)) })
      : ''

  const gateReason = gate && !gate.ok ? REASON_KEY[gate.reason] ?? '' : ''

  return (
    <section className="bd__testzone" aria-label={t('cf.board.testZoneTitle')}>
      <h2 className="bd__zonehd bd__testtitle">
        <span className="bd__testtitleicon" aria-hidden="true">
          <SquareTerminal size={13} />
        </span>
        {t('cf.board.testZoneTitle')}
      </h2>
      <p className="bd__testhint">{t('cf.board.testZoneReadonly')}</p>
      <div className="bd__testrow">
        <span className="bd__testk">{t('cf.board.testZoneTitle')}</span>
        <code className="bd__testcmd" title={command}>
          {command}
        </code>
        {timeoutText && (
          <span className="bd__testtimeout">
            {t('cf.board.testTimeoutLabel')} {timeoutText}
          </span>
        )}
      </div>
      {gate && !gate.ok && gateReason && (
        <p className="cf-setrow__note cf-setrow__note--warn bd__testgate" role="status">
          {fill(t('cf.board.testGateBlocked'), { reason: t(gateReason) })}
        </p>
      )}
      <div className="bd__testlast">
        <div className="bd__testlasthd">
          <span className="bd__testk">{t('cf.board.testLastLabel')}</span>
          {check ? (
            <TestCheckSummary check={check} />
          ) : (
            <span className="bd__testnever">{t('cf.board.testNeverRun')}</span>
          )}
        </div>
        {check && (
          <>
            {(check.stdoutTail || check.stderrTail || check.error) && (
              <div className="bd__testoutputs">
                {check.stdoutTail && <OutputBlock label={t('cf.board.testStdoutLabel')} text={check.stdoutTail} />}
                {check.stderrTail && <OutputBlock label={t('cf.board.testStderrLabel')} text={check.stderrTail} />}
                {check.error && (
                  <OutputBlock label={t('cf.board.testResultError')} text={check.error} />
                )}
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}

function TestCheckSummary({ check }: { check: BoardCardCheck }): React.JSX.Element {
  const { t } = useI18n()
  const res = resultKeyOf(check)
  const time = relativeTime(check.at, t)
  const exitText = check.exitCode === null ? t('cf.board.testExitCodeNone') : fill(t('cf.board.testExitCode'), { code: String(check.exitCode) })
  return (
    <span className="bd__testsummary">
      <span className={`cf-badge bd__testbadge ${res.ok ? 'is-accent' : 'bd__testbadge--fail'}`}>{t(res.key)}</span>
      <span className="bd__testmeta">{exitText}</span>
      <span className="bd__testmeta">{fill(t('cf.board.testDuration'), { ms: String(check.durationMs) })}</span>
      <span className="bd__testmeta">{fill(t('cf.board.testRanAt'), { time })}</span>
    </span>
  )
}
