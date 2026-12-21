#!/usr/bin/env node
/**
 * 判据：#100 引用溯源登记表（`main/services/brief-provenance.ts`）。
 *
 * 锁这些事：
 *   1. `noteProvenance` 认四种工具的成功返回：`read_file`（行区间）/ `grep`（命中行）/ `glob`（整文件）/ `web_fetch`（URL）；
 *   2. `provenanceCovers` 对越界行、没读过的文件、没抓过的 URL 返回 false；
 *   3. `isError` 的结果不登记（失败的工具返回不能当引用出处）；
 *   4. `clearProvenance` 之后整表清空；
 *   5. `noteBriefRefs` 把简报里的 `path:line` / URL 也登记进去（生成器自己的引用）。
 *
 * 反向注入（`--break=`）：
 *   - `no-error-check`：`noteProvenance` 不判 `res.isError` → 判据 3 必红；
 *   - `no-range`：`provenanceCovers` 不比行区间（只要文件在就算覆盖）→ 判据 2 必红。
 *
 * 用法：`node .deva/qa/check-guard-provenance.cjs [--break=<name>]`
 */
'use strict'
const fs = require('fs')
const path = require('path')

const QA = __dirname
const REPO = path.resolve(QA, '..', '..')
const SRC = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services', 'brief-provenance.ts')
const OUT = path.join(QA, 'dist', 'guard-provenance')
const BREAK = (process.argv.find((a) => a.startsWith('--break')) || '').split('=')[1] || ''

let pass = 0
let fail = 0
const ok = (n, d) => {
  pass++
  console.log(`  PASS ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const bad = (n, d) => {
  fail++
  console.log(`  FAIL ${n}${d !== undefined ? ' :: ' + d : ''}`)
}
const yes = (n, cond, d) => (cond ? ok(n, d) : bad(n, d))

async function load() {
  const esbuild = require(path.join(REPO, 'node_modules', 'esbuild'))
  fs.mkdirSync(OUT, { recursive: true })
  const entry = path.join(OUT, `entry-${process.pid}.ts`)
  fs.writeFileSync(entry, `export * from ${JSON.stringify(SRC)}\n`)
  const plugins = []
  if (BREAK) {
    plugins.push({
      name: 'break',
      setup(b) {
        b.onLoad({ filter: /brief-provenance\.ts$/ }, (a) => {
          let src = fs.readFileSync(a.path, 'utf8').replace(/\r\n/g, '\n')
          const must = (from, to) => {
            if (!src.includes(from)) throw new Error(`QA_BREAK=${BREAK} 的锚点不在了：${from}`)
            src = src.replace(from, to)
          }
          if (BREAK === 'no-error-check') must("if (!sessionId || res.isError) return false", 'if (!sessionId) return false')
          else if (BREAK === 'no-range') must('if (line >= e.start && line <= e.end) return true', 'return true')
          else throw new Error('未知 QA_BREAK=' + BREAK)
          return { contents: src, loader: 'ts', resolveDir: path.dirname(a.path) }
        })
      }
    })
  }
  const r = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    logLevel: 'silent',
    plugins
  })
  try {
    fs.unlinkSync(entry)
  } catch {
    /* ignore */
  }
  const Module = require('module')
  const m = new Module()
  m._compile(r.outputFiles[0].text, path.join(OUT, 'bundle.cjs'))
  return m.exports
}

async function main() {
const P = await load()
const S = 'sess-prov'
const base = path.join(REPO, 'apps', 'desktop', 'src', 'main', 'services')

/* 1. read_file：行区间 */
P.noteProvenance(S, 'read_file', { path: 'quality-guard.ts' }, { content: '     1\ta\n     2\tb\n\n（仅显示第 1–2 行）' }, base)
const absQG = path.join(base, 'quality-guard.ts')
let prov = P.getProvenance(S)
yes('① read_file 记成一条 path 区间 [1,2]', prov.length === 1 && prov[0].kind === 'path' && prov[0].start === 1 && prov[0].end === 2, JSON.stringify(prov))
yes('② 区间内（第 1 行）算覆盖', P.provenanceCovers(prov, absQG, 1) === true)
yes('② 区间内（第 2 行）算覆盖', P.provenanceCovers(prov, absQG, 2) === true)
yes('② 区间外（第 3 行）不算覆盖', P.provenanceCovers(prov, absQG, 3) === false)
yes('② 没读过的文件不算覆盖', P.provenanceCovers(prov, path.join(base, 'tools.ts'), 1) === false)

/* 2. grep：命中行 */
P.noteProvenance(S, 'grep', { pattern: 'x' }, { content: 'src/a.ts:12: const x = 1\nsrc/b.ts:3: x()\n…（匹配过多）' }, base)
prov = P.getProvenance(S)
const absA = path.join(base, 'src', 'a.ts')
const absB = path.join(base, 'src', 'b.ts')
yes('① grep 命中行 12 算覆盖', P.provenanceCovers(prov, absA, 12) === true)
yes('② grep 命中行之外（13）不算覆盖', P.provenanceCovers(prov, absA, 13) === false)
yes('① grep 第二条命中行 3 算覆盖', P.provenanceCovers(prov, absB, 3) === true)

/* 3. glob：整文件 */
P.noteProvenance(S, 'glob', { pattern: '**/*.ts' }, { content: 'src/a.ts\nsrc/c.ts\n…（共 9 个，仅列前 8）' }, base)
prov = P.getProvenance(S)
yes('① glob 列出的文件算覆盖任意行（第 99 行也认）', P.provenanceCovers(prov, path.join(base, 'src', 'c.ts'), 99) === true)
yes('② glob 没列出的文件不算覆盖', P.provenanceCovers(prov, path.join(base, 'src', 'zzz.ts'), 1) === false)

/* 4. web_fetch：URL */
P.noteProvenance(S, 'web_fetch', { url: 'https://example.com/a/' }, { content: 'hello' }, base)
prov = P.getProvenance(S)
yes('① web_fetch 记 URL', P.provenanceHasUrl(prov, 'https://example.com/a') === true)
yes('② 没抓过的 URL 不算覆盖', P.provenanceHasUrl(prov, 'https://example.com/b') === false)

/* 5. isError 不登记 */
const before = P.getProvenance(S).length
const rec = P.noteProvenance(S, 'read_file', { path: 'nope.ts' }, { content: '     1\tx', isError: true }, base)
yes('③ isError 的结果不登记', rec === false && P.getProvenance(S).length === before, String(P.getProvenance(S).length - before))

/* 6. noteBriefRefs：简报自带引用 */
P.noteBriefRefs(S, [{ ref: 'notes/implemented/x.md:7' }, { ref: 'https://example.org/p' }], base)
prov = P.getProvenance(S)
yes('⑤ noteBriefRefs 记 path:line', P.provenanceCovers(prov, path.join(base, 'notes', 'implemented', 'x.md'), 7) === true)
yes('⑤ noteBriefRefs 记 URL', P.provenanceHasUrl(prov, 'https://example.org/p') === true)

/* 7. 不认识的工具不登记 */
const n7 = P.getProvenance(S).length
P.noteProvenance(S, 'write_file', { path: 'a.ts' }, { content: 'ok' }, base)
yes('① 写类工具不登记（不能当引用出处）', P.getProvenance(S).length === n7, String(P.getProvenance(S).length - n7))

/* 8. 清空 */
P.clearProvenance(S)
yes('④ clearProvenance 后全空', P.getProvenance(S).length === 0, String(P.getProvenance(S).length))

console.log(`\n结果：${fail ? 'FAIL' : 'PASS'}（PASS ${pass} / FAIL ${fail}）`)
process.exit(fail ? 1 : 0)
}
main()
