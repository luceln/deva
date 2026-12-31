#!/usr/bin/env node
/**
 * #246 同源手机端回归：原型预览缓存键带版本。
 * 真实组件（PreviewFrame + preview-gz）打包进无头 Chrome 里跑：
 *   K1 previewKey 形状：`sid|id|updatedAt`，缺 updatedAt 落显式 `na` 段，不是原型返回 null。
 *   K2 同版本：peek/pull 命中缓存，不再调 link.file（同版连开两次不重拉）。
 *   K3 版本变化：peek 不命中旧版；PreviewFrame 自动重拉并换上新 HTML（不是继续显示旧版）。
 *   K4 同版本重新渲染：已 ready 的同一版不因父组件重渲染（link 新引用）重拉。
 */
'use strict'
const fs = require('fs')
const path = require('path')
const http = require('http')
const assert = require('node:assert/strict')
const root = path.resolve(__dirname, '../../../../..')
const esbuild = require(path.join(root, 'node_modules/esbuild'))
const puppeteer = require(path.join(root, 'node_modules/puppeteer'))
const { launchQaBrowser } = require(path.join(root, '.deva/qa/lib/qa-browser.cjs'))

async function main() {
  const entry = `
import React from 'react'
import { createRoot } from 'react-dom/client'
import { gzipSync, strToU8 } from 'fflate'
import { PreviewFrame } from './preview-frame'
import { previewKey, peekPreviewHtml, pullPreviewHtml, clearPreviewCache } from './preview-gz'

const calls = []
window.__calls = calls
const mkFile = (updatedAt) => ({ tool: 'present_files', index: 0, name: 'x', preview: updatedAt === undefined
  ? { id: 'mobile', kind: 'mobile', lanUrl: null, gzip: true }
  : { id: 'mobile', kind: 'mobile', lanUrl: null, gzip: true, updatedAt } })
const link = {
  file: async (sid, tool, index) => {
    calls.push('link.file')
    const v = window.__version
    const html = '<!doctype html><html><body data-v="' + v + '">' + v + '</body></html>'
    return { ok: true, blob: new Blob([gzipSync(strToU8(html))], { type: 'application/gzip' }) }
  }
}
function App() {
  const [, force] = React.useState(0)
  window.__force = () => force((n) => n + 1)
  window.__rerenderLink = () => ({ file: link.file })
  return <PreviewFrame sid="s1" file={mkFile(window.__updatedAt)} link={window.__link || link} />
}
window.__setUpdatedAt = (v) => { window.__updatedAt = v; window.__force() }
window.__updatedAt = 1000
window.__version = 1
createRoot(document.getElementById('root')).render(<App />)

window.__api = { previewKey, peekPreviewHtml, pullPreviewHtml, clearPreviewCache, mkFile }
window.__flags = { ready: false, done: false }
`
  const stubCss = {
    name: 'stub-css',
    setup(b) {
      b.onResolve({ filter: /\.css$/ }, (a) => ({ path: a.path, namespace: 'stub-css' }))
      b.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({ contents: '', loader: 'js' }))
    }
  }
  // --break=old-key：反向注入旧键（不带版本），K3 必红，证明判据真能发现这个缺陷。
  const BREAK = (process.argv.find((a) => a.startsWith('--break=')) || '').slice('--break='.length)
  const breakPlugin = {
    name: 'break-old-key',
    setup(b) {
      if (BREAK !== 'old-key') return
      b.onLoad({ filter: /preview-gz\.ts$/ }, (a) => {
        const src = fs.readFileSync(a.path, 'utf8')
        const anchor = 'return `${sid}|${pv.id}|${ver}`'
        if (!src.includes(anchor)) throw new Error('break old-key 锚点没命中')
        return { contents: src.replace(anchor, 'return `${sid}|${pv.id}`'), loader: 'ts' }
      })
    }
  }
  const out = path.join(root, 'out/qa-preview-version-bundle.js')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  await esbuild.build({
    stdin: { contents: entry, resolveDir: path.resolve(__dirname, '..'), loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'iife',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: [breakPlugin, stubCss],
    logLevel: 'error',
    outfile: out
  }).then((r) => fs.writeFileSync(out, r.outputFiles[0].text))

  const html = `<!doctype html><meta charset="utf-8"><div id="root"></div><script src="/bundle.js"></script>`
  const server = http.createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.setHeader('content-type', 'text/javascript')
      res.end(fs.readFileSync(out))
      return
    }
    res.setHeader('content-type', 'text/html')
    res.end(html)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  let browser
  try {
    browser = await launchQaBrowser(puppeteer, {
      label: 'preview-version',
      executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
      args: ['--no-sandbox'],
      viewport: { width: 390, height: 844 }
    })
    const page = await browser.newPage()
    const errs = []
    page.on('pageerror', (e) => errs.push(e.message))
    await page.goto(`http://127.0.0.1:${server.address().port}/`)
    const waitSrc = async (expect) => {
      try {
        await page.waitForFunction(
          (v) => {
            const f = document.querySelector('iframe.pv__frame')
            return !!f && (f.getAttribute('srcdoc') || '').includes(`data-v="${v}"`)
          },
          { timeout: 5000 },
          expect
        )
      } catch (e) {
        console.log('DBG', await page.evaluate(() => JSON.stringify({ html: document.body.innerHTML.slice(0, 500), calls: window.__calls, title: document.title })), 'errs:', errs)
        throw e
      }
    }
    await waitSrc('1')
    console.log('PASS K3a 首版渲染（v1）')

    // K1 键形状
    const k = await page.evaluate(() => {
      const a = window.__api
      return {
        full: a.previewKey('s1', a.mkFile(123)),
        missing: a.previewKey('s1', a.mkFile(undefined)),
        none: a.previewKey('s1', { tool: 't', index: 0, name: 'x' }),
        peekSame: a.peekPreviewHtml('s1', a.mkFile(1000)) !== null,
        peekNew: a.peekPreviewHtml('s1', a.mkFile(2000)),
        calls: window.__calls.length
      }
    })
    assert.equal(k.full, 's1|mobile|123')
    assert.equal(k.missing, 's1|mobile|na')
    assert.equal(k.none, null)
    assert.equal(k.peekSame, true)
    assert.equal(k.peekNew, null)
    assert.equal(k.calls, 1)
    console.log('PASS K1/K2 键形状与同版命中（1 次拉取）', JSON.stringify(k))

    // K2b 同版再 pull 不再拉
    const same = await page.evaluate(async () => {
      const a = window.__api
      const r = await a.pullPreviewHtml({ file: async () => { throw new Error('不应再拉') } }, 's1', a.mkFile(1000))
      return { ok: r.ok, calls: window.__calls.length }
    })
    assert.equal(same.ok, true)
    assert.equal(same.calls, 1)
    console.log('PASS K2b 同版 pull 命中缓存不重拉')

    // K4 同版重渲染（父组件 force，file 新对象、link 新对象）不重拉
    await page.evaluate(() => {
      window.__link = window.__rerenderLink()
      window.__force()
    })
    await new Promise((r) => setTimeout(r, 300))
    const afterRerender = await page.evaluate(() => window.__calls.length)
    assert.equal(afterRerender, 1)
    console.log('PASS K4 同版重渲染不重拉')

    // K3 版本变化 → 自动重拉、换成新 HTML
    await page.evaluate(() => {
      window.__version = 2
      window.__setUpdatedAt(2000)
    })
    await waitSrc('2')
    const afterVersion = await page.evaluate(() => ({ calls: window.__calls.length, html: document.querySelector('iframe.pv__frame').getAttribute('srcdoc') }))
    assert.equal(afterVersion.calls, 2)
    assert.ok(afterVersion.html.includes('data-v="2"') && !afterVersion.html.includes('data-v="1"'))
    console.log('PASS K3 版本变化后自动重拉并显示新版 HTML', JSON.stringify({ calls: afterVersion.calls }))

    // 回到旧版本：旧版 HTML 仍在 LRU 里，命中不重拉（同版仍不重复下载）
    await page.evaluate(() => {
      window.__version = 1
      window.__setUpdatedAt(1000)
    })
    await waitSrc('1')
    assert.equal(await page.evaluate(() => window.__calls.length), 2)
    console.log('PASS 切回旧版本命中缓存（仍 2 次拉取）')

    assert.deepEqual(errs, [])
    console.log('==RESULT== all pass')
  } finally {
    if (browser) await browser.close()
    await new Promise((r) => server.close(r))
  }
}
main().catch((e) => {
  console.error(e)
  process.exitCode = 1
})
