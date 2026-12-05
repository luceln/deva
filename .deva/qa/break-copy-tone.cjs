#!/usr/bin/env node
/**
 * 反向验证 `check-copy-tone.cjs`：把文案改坏，判据必须变红。
 *
 * ## 为什么要单独留着
 *
 * `.deva/qa/AGENTS.md`：**没做过反向验证的判据不算判据。** 只跑通过一次，证明不了它检查到了东西。
 *
 * 这里无法用「改产品源码再改回来」的做法——`check-copy-tone.cjs` 读的是真实的 `fork.ts`，
 * 中途失败（Ctrl-C、断言异常）会把坏文案留在仓库里。所以做法是：
 * **复制 `fork.ts` 到临时目录，把 `check-copy-tone.cjs` 的输入路径指向副本，再逐条注入缺陷。**
 *
 * 这也顺带证明了一件事：判据的输入是**文件路径**而不是写死的源码文本。
 * 若哪天有人把判据改成「正则匹配自己文件里的字符串」，这里会立刻失效（注入改的是副本）。
 *
 * 用法：node .deva/qa/break-copy-tone.cjs      （必须 0 退出才算反向验证通过）
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.resolve(__dirname, '..', '..')
const FORK = path.join(ROOT, 'apps/desktop/src/renderer/src/i18n/fork.ts')
const CHECK = path.join(__dirname, 'check-copy-tone.cjs')

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass += 1
  console.log(`  PASS ${n}${d ? ` :: ${d}` : ''}`)
}
const bad = (n, d) => {
  fail += 1
  console.log(`  FAIL ${n}${d ? ` :: ${d}` : ''}`)
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'deva-copy-tone-'))
const copies = []

/** 在临时目录建一份 fork.ts 副本（把某条改成缺陷写法），返回副本路径。 */
function makeBroken(label, key, badLine) {
  const dir = path.join(tmpDir, label)
  fs.mkdirSync(dir, { recursive: true })
  const out = path.join(dir, 'fork.ts')
  const src = fs.readFileSync(FORK, 'utf8')
  /* 定位到该键的那一行（首个 `key:` 出现处），整行换掉。找不到就报出来，不静默跳过。 */
  const lines = src.split('\n')
  const at = lines.findIndex((l) => new RegExp(`(^|\\s)(['"]?)${key}\\2\\s*:`).test(l) && /'/.test(l))
  if (at === -1) {
    console.log(`  !! 注入失败：找不到键 ${key}`)
    return null
  }
  lines[at] = badLine
  fs.writeFileSync(out, lines.join('\n'))
  copies.push(dir)
  return out
}

/** 让 check 脚本跑在副本上：用环境变量覆盖输入路径，比改脚本字符串更可靠。 */
function runCheck(forkPath) {
  try {
    execFileSync(process.execPath, [CHECK], {
      env: { ...process.env, DEVA_COPY_TONE_FORK: forkPath },
      stdio: 'pipe',
      encoding: 'utf8'
    })
    return { code: 0, out: '' }
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` }
  }
}

/* 前置：判据必须认环境变量，否则下面所有注入都测不到东西。 */
const real = runCheck(FORK)
if (real.code !== 0) {
  bad('真实 fork.ts 本身不干净', '先让 check-copy-tone.cjs 转绿，再做反向验证')
  console.log(real.out.split('\n').filter((l) => l.includes('FAIL')).join('\n'))
} else {
  ok('真实 fork.ts 通过', '基线是绿的，注入后变红才有意义')
}

const CASES = [
  ['不了', 'rekeyed', "        rekeyed: '其中 {n} 条之前用不了，这次修好了'", '口语谓语「用不了」'],
  ['读不出来', 'truncatedUnreadable', "      truncatedUnreadable: '导出时这些目录读不出来（多半是权限问题）',", '口语「读不出来」'],
  ['解析', 'sourceSecretsCorrupt', "        sourceSecretsCorrupt: '密钥文件无法解析，一个都没导入。去「设置 › 模型」把密钥重填一遍',", '实现词「解析」'],
  ['拒写', 'full', "        full: '记忆条数已达上限，拒写',", '程序视角「拒写」'],
  ['破折号', 'failureHint', "      failureHint: '这些条目没有被写入。记忆类失败通常是总量或条数已达上限——删掉几条不再需要的记忆后重新导入即可补齐。',", '破折号连接'],
  ['请稍后重试', 'sourceSecretsUnreadable', "        sourceSecretsUnreadable: '密钥文件读不出来，密钥一个都没导入，请稍后重试',", '无条件「请稍后重试」']
]

/** 每类注入后，`check-copy-tone.cjs` 里**该报出来的**那一条判据标题。 */
const EXPECTED_FAIL = {
  不了: '无「…不了 / 不出来」',
  读不出来: '无「…不了 / 不出来」',
  解析: '无实现词「解析」',
  拒写: '无程序视角「拒写」',
  破折号: '无破折号（中文侧）',
  请稍后重试: '无条件「请稍后重试」已清零'
}

for (const [label, key, badLine, why] of CASES) {
  const p = makeBroken(label, key, badLine)
  if (!p) {
    bad(`注入 ${label} 失败`, `键 ${key} 没找到`)
    continue
  }
  const r = runCheck(p)
  /*
   * 只判「变红」不够：注入一条口语会连带让中英字数判据也说不定变红，
   * 那样就证明不了该条句式判据本身在起作用。所以要求**具体哪一行 FAIL** 对得上。
   */
  const expectedFail = EXPECTED_FAIL[label]
  const hitOwn = r.code !== 0 && r.out.includes(expectedFail)
  if (hitOwn) ok(`注入「${why}」→ 判红（命中的是对应判据）`, `exit=${r.code}，报出「${expectedFail}」`)
  else if (r.code !== 0) bad(`注入「${why}」→ 变红但不是这条判据`, `期望报出「${expectedFail}」，实际：\n${r.out.split('\n').filter((l) => l.includes('FAIL')).join('\n')}`)
  else bad(`注入「${why}」→ 仍然全绿`, '判据没检查到这一类')
}

try {
  fs.rmSync(tmpDir, { recursive: true, force: true })
} catch {}

console.log(fail === 0 ? `\n==RESULT== ${pass} PASS / 0 FAIL` : `\n==RESULT== ${pass} PASS / ${fail} FAIL`)
process.exit(fail === 0 ? 0 : 1)