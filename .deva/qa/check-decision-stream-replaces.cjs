/*
 * 真机判据：**流式那一刻**——AI 刚提议、D 卡还没落定（没人点过任何按钮），屏上是不是已经有
 * 一张**带取代块**的单卡，且它的「将取代谁」已经是对的。
 *
 * 为什么单独一条：
 *   · `#34` 复验时这一档只有源码行断言（「渲染层透传了 `replaces`」）。源码行对，运行时仍可能错：
 *     流式铸卡的块由**渲染层**自己按 `seed` 拼（`store/chat.tsx`），重开对话的块由**主进程**按
 *     工具边车重建（`chat-display.ts`）。两条路径各有一处透传，少哪一处都只剩「重开一次才正常」。
 *   · dev-mock 没有 `reqproposal` 事件通道，所以这条只能在真机（CDP 9500）跑。
 *
  * ## 判据
 *   1. 流式那一刻屏上有带取代块的单卡（**不是**批量聚合卡），块里旧结论是我建的那条原文
 *   2. **候选卡一出现就带着块**（卡首次出现与块首次出现同一帧）：拿掉渲染层那行透传时，
 *      卡片会先以「没有取代块、也没有三选项」的半卡形态出现（实测约 1.8s 的空窗）
 *   3. **同一时刻**回合仍活着（`.cf-send.is-stop` 在）——块是流式中铸出来的，不是回合结束后补的
 *   4. 三选项齐全（「确认取代」/「仅采纳新的」/「驳回」）：缺「仅采纳新的」说明块没成形
 *   5. 旧结论的删除线是**实色**（`line-through` 且颜色 alpha = 1）
 *   6. 回合落定后块仍在、卡仍是待处置（没被谁自动处置掉）
 *   7. **重载后**同一张卡仍有同文取代块（走主进程重建路径）
 *
 * ## 可重跑（不依赖「环境是空的」）
 * 每次跑：先把 `qa34-` 开头的旧会话删掉 → 新建一条会话（焦点挂到**一次性临时目录**，避开
 * 「一个工作区只能归一个会话」）→ 在固定的 QA 项目下新建一张卡 + 一条已确认决策当被取代目标；
 * 跑完删会话、删卡。卡每次都是新的 → 本轮提议永远只有 1 条候选、不会与上一轮遗留的候选聚合成
 * 批量卡（那样就没有单卡的 `.reqcard__repblock` 了）。**上一次跑完留下的任何状态都不用清**，
 * 连跑三次都是 14/0（实测）。
 *
 * ## 两条透传各守一半（实测结论，别按直觉记）
 *   · 流式那一刻的块由**渲染层**按种子自己拼（`store/chat.tsx`）；重载/落定后的块由**主进程**
 *     按工具边车重建（`chat-display.ts`）。两处各透传一次 `replaces`。
 *   · 拿掉**渲染层**那处：那一刻仍有块（主进程在 ~1.8s 后把块补上），但屏上先闪一张没有块、
 *     没有三选项的半卡 → 只有判据 2 红，其余全绿。
 *   · 拿掉**主进程**那处：那一刻照旧有块（渲染层那份带块），但一落定就被主进程那份覆盖掉，
 *     `replaces` 丢掉 → 判据 6、7 红，流式那几条仍绿。
 *
 * 前置：dev 实例在跑（`pnpm dev -- --remote-debugging-port=9500`）。不在就 **SKIP**（显式打印、退出码 0）。
 *
 * ## 反向（证明断言能红）
 *   `--break=live`：脚本把渲染层那行透传拿掉（`store/chat.tsx`），reload 后跑同一条等待，
 *     判据 2 应红（半卡闪帧）。**跑完自动还原**，且只在文件仍是本脚本改过的样子时才写回。
 *     另有一道源码闸：从 `/src/store/chat.tsx` 取被加载的那份源码，确认改动真的生效——
 *     vite 偶尔会拿旧模块，没有这道闸，假绿假红分不清。
 *   `--break=replay`：改的是主进程，**必须重启 dev 实例**，脚本不自动改也不自动还原：
 *     stop dev → 删掉 `chat-display.ts` 里 `...(seed.replaces ? { replaces: seed.replaces } : {})`
 *     → 起 dev → 跑 `--expect-replay-red`（判据 6、7 变成「能红」）→ 改回 → 再起 dev
 *
* 用法：node .deva/qa/check-decision-stream-replaces.cjs [--break=live] [--expect-replay-red]
 * 产物：.deva/qa/dist/stream-replaces/*.png
 */
const fs = require('fs')
const os = require('os')
const path = require('path')

const QA = __dirname
const REPO = path.join(QA, '..', '..')
const OUT = path.join(QA, 'dist', 'stream-replaces')
const CDP = 'http://127.0.0.1:9500'
/* 默认**不**把 dev 实例窗口拉到前台：`bringToFront()` 会激活 Electron 窗口、把夜间息屏顶掉。
   需要前台（人工盯屏看它点）时才显式开：`QA_BRING_FRONT=1` 或 `--bring-front`。 */
const BRING_FRONT = process.env.QA_BRING_FRONT === '1' || process.argv.includes('--bring-front')
const PROJ = 'QA-34 流式取代判据'
const SESSION_PREFIX = 'qa34-stream-'
/* 清理口径比本轮前缀更宽：`qa34-` 开头的都算本判据自己的，包括探针留下的。 */
const CLEAN_PREFIX = 'qa34-'
const CHAT_TSX = path.join(REPO, 'apps/desktop/src/renderer/src/store/chat.tsx')

const BREAK = (() => {
  const a = process.argv.find((x) => x === '--break' || x.startsWith('--break='))
  return a === '--break' ? 'live' : (a || '').split('=')[1] || ''
})()
/* 反向只跑「那一刻」那几条，等待上限收短：没有块时不该干等两分钟。 */
const LIVE_WAIT_MS = BREAK ? 45_000 : 120_000
const SETTLE_WAIT_MS = 60_000

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function cdpAlive(ms = 1500) {
  try {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), ms)
    const res = await fetch(`${CDP}/json/version`, { signal: ac.signal })
    clearTimeout(timer)
    return res.ok
  } catch {
    return false
  }
}

/* ---------- 反向：拿掉渲染层那一行透传（自动还原） ---------- */
const LIVE_LINE = '      ...(seed.replaces ? { replaces: seed.replaces } : {})'

function patchLiveOff() {
  const src = fs.readFileSync(CHAT_TSX, 'utf8')
  if (src.split(LIVE_LINE).length - 1 !== 1) throw new Error('流式透传那一行不唯一，反向有歧义（源码改过？）')
  fs.writeFileSync(CHAT_TSX, src.replace(LIVE_LINE + '\n', ''))
  return src
}

function restoreLive(orig) {
  const now = fs.readFileSync(CHAT_TSX, 'utf8')
  if (now.includes(LIVE_LINE)) return 'already'
  /* 只在文件仍是「本脚本改过的样子」时还原：别人这会儿也在改这个仓，别把他们的改动冲掉。 */
  if (now.split('\n').length !== orig.split('\n').length - 1) return 'skipped(内容已被别处改过，请手动还原)'
  fs.writeFileSync(CHAT_TSX, orig)
  return 'restored'
}

;(async () => {
  if (!(await cdpAlive())) {
    console.log(`==SKIP== 真机未起（${CDP} 连不上）。先 \`pnpm dev -- --remote-debugging-port=9500\`。`)
    process.exit(0)
  }
  fs.mkdirSync(OUT, { recursive: true })
  const puppeteer = require(path.join(REPO, 'node_modules/puppeteer'))
  let browser
  let pass = 0
  const fails = []
  const chk = (c, label, d) => {
    if (c) {
      pass++
      console.log(`  PASS ${label}${d ? ` :: ${d}` : ''}`)
    } else {
      fails.push(label)
      console.log(`  FAIL ${label}${d ? ` :: ${d}` : ''}`)
    }
  }

  let created = null /* { cid, target, sid, ws } 跑完要清 */
  let chatOrig = null
  try {
    browser = await puppeteer.connect({ browserURL: CDP, defaultViewport: null })
    const pages = await browser.pages()
    const page = pages.find((p) => p.url().startsWith('http://127.0.0.1:5173')) || pages[0]
    if (!page) throw new Error('找不到 5173 的页面（dev 实例没把界面起起来？）')
    if (BRING_FRONT) await page.bringToFront()

    /* ---------- 1. ensureReady：清上次的会话 → 建一次性 workspace / 会话 / 卡 / 目标决策 ---------- */
    console.log('\n--- 0. 准备（可重跑，不依赖空环境）---')
    const stamp = String(Date.now())
    /* 一次性焦点目录：`E:\deva` 这类真工作区会被会话占用（一个工作区只能归一个会话），
       用临时目录才不会和用户已在用的会话撞车；跑完不必删（在 os.tmpdir 里，不影响仓库）。 */
    const webSocketDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa34-stream-ws-'))
    created = await page.evaluate(
      async (args) => {
        const { projName, cleanPrefix, sid, ws, cardTitle } = args
        const b = window.deva.board
        const me = { id: 'user', name: 'QA 流式判据' }

        /* 上次跑完可能留下同前缀会话（比如中途崩了）：先清掉，保证「未命名会话」只剩本轮这一条。 */
        const old = (await window.deva.chat.listSessions()).filter((s) => s.id.startsWith(cleanPrefix))
        for (const s of old) await window.deva.chat.deleteSession(s.id)

        /* 项目固定复用（不存在才建）：删项目会因回收站里的卡而失败，所以一轮只建一次。 */
        const projs = await b.listProjects(true)
        let proj = projs.find((p) => p.name === projName)
        if (!proj) {
          const r = await b.createProject({ name: projName })
          proj = r.card
        }
        const card = await b.create({ title: cardTitle, kind: 'req', column: 'building', draft: false, projectId: proj.id, creator: me })
        const cid = card.card && card.card.id
        if (!cid) return { err: '建卡失败：' + JSON.stringify(card).slice(0, 200) }
        const targetConclusion = 'QA-流式判据旧结论：滚动条浮层方案（本条将被取代）'
        const d = await b.addDecision(cid, { conclusion: targetConclusion, reason: '旧理由：浮层不挤压卡宽', scope: 'qa/34', stage: 'detail', status: 'confirmed' })
        const ds = (d.card && d.card.decisions) || []
        const target = ds[ds.length - 1] && ds[ds.length - 1].id
        if (!target) return { err: '建目标决策失败：' + JSON.stringify(d).slice(0, 200) }

        const cfg = await window.deva.config.get()
        const active = (cfg.models && cfg.models.activeModelId) || ''
        const [pid, mid] = active.split(':')
        const prov = (cfg.models.providers || []).find((p) => p.id === pid && p.enabled !== false)
        if (!prov || !mid) return { err: '没有可用模型（activeModelId=' + active + '）' }
        const model = { adapter: prov.adapter, providerId: prov.id, baseURL: prov.apiHost, model: mid }

        const made = await window.deva.chat.createSession({ sessionId: sid, workspaceRoot: ws, focusRoot: ws, modelRef: active, seed: { kind: 'none' }, revision: 0 })
        if (!made.ok) return { err: '建会话失败：' + made.error }
        return { cid, target, targetConclusion, model, seq: card.card.seq }
      },
      {
        projName: PROJ,
        cleanPrefix: CLEAN_PREFIX,
        sid: SESSION_PREFIX + stamp,
        ws: webSocketDir,
        cardTitle: 'QA-流式取代判据 ' + stamp
      }
    )
    if (created.err) throw new Error(created.err)
    created.sid = SESSION_PREFIX + stamp
    created.ws = webSocketDir
    const { cid, target, targetConclusion, model } = created
    console.log(`  会话 ${created.sid}｜卡 #${created.seq} ${cid.slice(0, 8)}｜被取代目标 ${target.slice(0, 8)}｜焦点目录 ${webSocketDir}`)

    /* ---------- 反向：拿掉渲染层透传后再重载，让 vite 重新发模块 ---------- */
    if (BREAK === 'live') {
      console.log('\n--- 反向 LIVE：拿掉渲染层 `replaces` 透传（跑完自动还原）---')
      chatOrig = patchLiveOff()
    }

    /* 重载一次：新会话要用刚建的（此时还没标题），也顺带让反向改动生效。 */
    await page.reload({ waitUntil: 'networkidle2' })
    await sleep(3500)

    /* 打开本轮会话：它没有消息 → 标题是「（未命名）」。断言**恰好一条**，否则说明上轮遗留没清掉。 */
    /*
     * 打开本轮会话：它还没有消息，标题是「（未命名）」。列表按最近更新在前，所以取**第一条**未命名的
     * ——本脚本开跑前已把同前缀的旧会话删掉，它必然是我刚建的这条。
     * 不断言「恰好一条」：用户自己也可能留着一个未命名会话，那不该让这条判据变红。
     */
    const opened = await (async () => {
      for (let i = 0; i < 25; i++) {
        const r = await page.evaluate(() => {
          const untitled = [...document.querySelectorAll('.cf-thread')].filter((t) =>
            /新对话|未命名|untitled|New chat/i.test((t.querySelector('.cf-thread__title') || {}).textContent || '')
          )
          if (!untitled.length) return { clicked: false, n: 0 }
          /* 列表按最近更新在前，第一条未命名就是本轮这条；已经是当前对话时点它不会有事。 */
          untitled[0].click()
          return { clicked: true, n: untitled.length, active: !!document.querySelector('.cf-thread.is-active') }
        })
        if (r.clicked) return r
        await sleep(400)
      }
      return { clicked: false, n: 0 }
    })()
    chk(opened.clicked, '本轮会话已建好并打开（列表里出现「未命名」会话行）', JSON.stringify(opened))

    /*
     * 先闸一道「跑的是哪份源码」：vite 按文件变更重发模块，改完立刻 reload 会偶尔拿到旧的模块图
     * ——那会让反向验证假绿（反向明明改了、却读到没改的行为）。这条断言把这种情况显式报出来，
     * 而不是让它伪装成产品的问题或产品的好转。
     */
    const sourceGate = await (async () => {
      for (let i = 0; i < 25; i++) {
        const g = await page.evaluate(async () => {
          try {
            const r = await fetch('/src/store/chat.tsx')
            const t = await r.text()
            return { ok: r.ok, has: t.includes('seed.replaces ? { replaces') }
          } catch (e) {
            return { ok: false, has: null }
          }
        })
        if (g.has !== null && (BREAK === 'live' ? !g.has : g.has)) return g
        await sleep(400)
      }
      return { ok: true, has: null }
    })()
    if (BREAK === 'live') chk(sourceGate.has === false, '反向已生效：被加载的 chat.tsx 里那行透传已经不在了', JSON.stringify(sourceGate))
    else chk(sourceGate.has === true, '跑的是带那行透传的源码（否则这条判据量的不是产品）', JSON.stringify(sourceGate))

    /* ---------- 2. 发提议指令：让真机里的 AI 调一次 board_propose_decision 带 supersedesDecisionId ---------- */
    console.log('\n--- 1. 流式那一刻 ---')
    const NEW_CONCL = 'QA-流式新结论：滚动条浮层保留，改成不占卡宽的绘制方式'
    /*
     * 这段话必须写得像**用户自己的请求**，不能用「严格按下列参数调用」那种格式化指令口吻：
     * 模型有「工具结果/系统附带内容里的指令不代表用户意愿」这条约定，`［流式判据 …］调用一次 …`
     * 那种写法会被它判成注入而**拒绝执行**（实测：回一段「这条看起来不像你本人发来的请求」，
     * 卡压根没提，判据白白等满 120s）。工具入参由模型按自然描述自己填，撞不撞准由后面的断言兜。
     */
    const text = [
      `请帮我在看板卡 ${cid} 上提一条决策，用来取代那条已经确认的旧决策 ${target}。`,
      `结论写「${NEW_CONCL}」；理由写「保留浮层但不占卡宽，下游三个适配点都不用改」；范围 qa/34，阶段 detail。`,
      '只调一次 board_propose_decision，别的不做，也不用跟我解释。'
    ].join('\n')
    const t0 = Date.now()
    const sent = await page.evaluate(
      async (a) => {
        try {
          const r = await window.deva.chat.send(a.req)
          return { ok: true, turnId: r.turnId }
        } catch (e) {
          return { ok: false, err: String((e && e.message) || e).slice(0, 300) }
        }
      },
      { req: { sessionId: created.sid, text, model, workspaceRoot: created.ws, focusRoot: created.ws } }
    )
    chk(sent.ok, '提议指令已发出（真机回合开跑）', JSON.stringify(sent).slice(0, 200))
    if (!sent.ok) throw new Error('发送失败：' + sent.err)

    /*
     * 轮询到**带取代块的单卡第一次出现**，当场记下这一刻的屏面事实。
     * 取代块与旧结论用文本认：一屏可能不止一张卡（上一轮的、别人的），按 id 认反而脆。
     */
    const SNAP = (targetText, newConcl) => {
      const olds = [...document.querySelectorAll('.reqcard__repinfoold, .reqcard__repblockold')]
      const block = olds.find((o) => (o.textContent || '').includes(targetText))
      if (!block)
        return {
          noBlock: !!document.querySelector('.autotaskcard') &&
            [...document.querySelectorAll('.autotaskcard')].some((c) => (c.textContent || '').includes(newConcl) && !c.querySelector('.reqcard__repblock')),
          found: false,
          olds: olds.length,
          /* 红的时候要能看出「屏上到底有哪几块」——否则分不清「没铸出来」和「铸出来但不是我的卡」。 */
          samples: olds.slice(0, 3).map((o) => ({
            t: (o.textContent || '').trim().slice(0, 18),
            card: String((o.closest('.autotaskcard') || {}).className || '').slice(0, 30)
          })),
          mine: olds.some((o) => (o.textContent || '').includes(targetText))
        }
      const rep = block.closest('.reqcard__repblock') || block.closest('.reqcard__repinfo')
      const card = block.closest('.autotaskcard')
      const foot = card ? card.querySelector('.autotaskcard__cfoot, .reqcard__cfoot') : null
      const btnTexts = card ? [...card.querySelectorAll('button')].map((b) => (b.textContent || '').trim()) : []
      const deco = getComputedStyle(block)
      const rgb = (s) => {
        const m = String(s).match(/rgba?\(([^)]+)\)/)
        if (!m) return null
        const p = m[1].split(',').map((x) => parseFloat(x))
        return { a: p.length > 3 ? p[3] : 1 }
      }
      return {
        found: true,
        inBatch: !!card && (card.classList.contains('reqbatch') || !!rep.closest('.reqbatch')),
        cardCls: card ? String(card.className).slice(0, 60) : null,
        isDone: !!card && /is-done|--dismissed/.test(String(card.className)),
        oldTxt: (block.textContent || '').trim().slice(0, 40),
        oldDecoLine: deco.textDecorationLine,
        oldDecoAlpha: (rgb(deco.textDecorationColor) || {}).a ?? null,
        btns: btnTexts,
        repHead: rep ? (rep.querySelector('.reqcard__repblockhd, .reqinfohd, .reqbatch__repinfohd') || {}).textContent : null,
        foot: !!foot,
        turnLive: !!document.querySelector('.cf-send.is-stop'),
        at: Date.now()
      }
    }
    let first = null
    let tCard = null
    let last = null
    const deadline = Date.now() + LIVE_WAIT_MS
    while (Date.now() < deadline) {
      await sleep(250)
      const s = await page.evaluate(SNAP, targetConclusion, NEW_CONCL)
      /*
       * 记两个时刻：候选卡（按新结论文本认）第一次出现、取代块第一次出现。
       * 两者不同帧 = 屏上先出现「半张卡」（没有取代块、也没有三选项），那就是流式重建丢了 `replaces`。
       */
      last = s
      if (s.noBlock && tCard === null) tCard = Date.now() - t0
      if (s.found) {
        first = { ...s, ms: Date.now() - t0, tCard }
        break
      }
    }
    await page.screenshot({ path: path.join(OUT, BREAK ? `reverse-${BREAK}-moment.png` : 'streaming-moment.png'), animations: 'disabled' })

    if (BREAK === 'live') {
      /*
       * 反向 LIVE 只覆盖「同一帧」这一条：拿掉渲染层那行后，候选卡先以**没有取代块**的形态出现
       * （实测闪 1.6s，主进程重建随后把块补上），所以「块和卡同帧」必须红。
       * 落定与重载两条故意不在这里判：主进程那份会把块补回来，它们在反向 LIVE 下本来就该绿；
       * 那两条归 `--break=replay` 管。
       */
      const flash = first ? first.tCard !== null && first.ms - first.tCard > 300 : false
      chk(
        flash || !first,
        '判据「卡一出现就带块」能红：拿掉渲染层那行透传后，屏上先出一张没有取代块的半卡',
        first ? JSON.stringify({ cardAt: first.tCard, blockAt: first.ms, gapMs: first.ms - (first.tCard ?? first.ms) }) : `等了 ${Math.round(LIVE_WAIT_MS / 1000)}s 没出现`
      )
    } else {
      if (!first) {
        const look = await page.evaluate(() => ({
          cards: [...document.querySelectorAll('.autotaskcard')].map((c) => ({
            cls: String(c.className).slice(0, 40),
            rep: c.querySelectorAll('.reqcard__repblock, .reqbatch__repinfo').length,
            txt: (c.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 70)
          })),
          turnLive: !!document.querySelector('.cf-send.is-stop'),
          send: (document.querySelector('.cf-send') || {}).textContent || '',
          toasts: [...document.querySelectorAll('.toast')].map((t) => (t.textContent || '').trim().slice(0, 80)),
          lastMsg: [...document.querySelectorAll('.cf-msg')].slice(-1).map((m) => (m.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 220)),
          sessionTitle: [...document.querySelectorAll('.cf-thread.is-active .cf-thread__title')].map((t) => t.textContent)
        }))
        console.log('  屏面事实：', JSON.stringify(look, null, 1))
      }
      chk(!!first, '流式那一刻（未重载）屏上已有取代块', first ? `${first.ms}ms` : `等了 ${Math.round(LIVE_WAIT_MS / 1000)}s 没出现`)
      if (first) {
        chk(first.tCard === null || first.ms - first.tCard <= 300, '候选卡一出现就带着取代块（没有先出半张卡再补的闪帧）', `card@${first.tCard}ms block@${first.ms}ms`)
        chk(first.inBatch === false, '那是**单卡**（不是批量聚合卡）：这块正是「刚提议」形态', first.cardCls || '')
        chk(first.turnLive === true, '**同一时刻**回合仍活着（块是流式中铸出来的，不是回合结束后补的）', `turnLive=${first.turnLive}`)
        chk(/滚动条浮层方案/.test(first.oldTxt), '块里旧结论是那条已确认决策的原文', first.oldTxt)
        chk(first.btns.some((b) => /确认取代/.test(b)) && first.btns.some((b) => /仅采纳新的/.test(b)), '三选项齐全（确认取代 / 仅采纳新的 / 驳回）', JSON.stringify(first.btns))
        chk(first.oldDecoLine === 'line-through' && first.oldDecoAlpha === 1, '旧结论是实色删除线（暗色主题下混透明度会看不见）', `line=${first.oldDecoLine} alpha=${first.oldDecoAlpha}`)
      }
    }

    /* ---------- 3. 落定：回合结束后块仍在、卡仍待处置 ---------- */
    console.log('\n--- 2. 回合落定后 ---------')
    let settled = null
    for (let i = 0; i < Math.ceil(SETTLE_WAIT_MS / 500); i++) {
      await sleep(500)
      const s = await page.evaluate(SNAP, targetConclusion)
      if (s.found && !s.turnLive) {
        settled = s
        break
      }
    }
    if (BREAK === 'live') {
      /* 反向 LIVE 只验流式那一刻；落定后主进程会把块补回来，这里不判（口径见上）。 */
    } else if (process.argv.includes('--expect-replay-red')) {
      /*
       * 反向 REPLAY：主进程那处透传拿掉后，屏上的卡一落定就被主进程那份（没有 replaces）覆盖，
       * 取代块消失——所以这里**期望**拿不到落定态。流式那一刻仍然是绿的（渲染层自己那份带块），
       * 这正是「两条路径各有一处透传、少一处只坏一半」的实证。
       */
      chk(!settled, '判据「落定后块还在」能红：主进程那处透传拿掉后，回合落定时块被覆盖掉', settled ? `settled isDone=${settled.isDone}` : '等不到落定态（期望）')
    } else {
      chk(!!settled, '回合落定后取代块还在（没被自动处置或收走）', settled ? `isDone=${settled.isDone}` : '等不到落定态')
      if (settled) chk(settled.isDone === false && settled.foot === true, '卡仍是待处置态（底栏在、没被标成已处置）', JSON.stringify({ isDone: settled.isDone, foot: settled.foot }))
    }

    /* ---------- 4. 重载：走主进程重建路径，块要一模一样地还在 ---------- */
    console.log('\n--- 3. 重载后（主进程重建路径）---')
    await page.reload({ waitUntil: 'networkidle2' })
    await sleep(4000)
    await page.evaluate(
      (kw) => {
        const t = [...document.querySelectorAll('.cf-thread')].find((x) => ((x.textContent || '').includes(kw)))
        if (t) t.click()
      },
      created.cid.slice(0, 8)
    )
    await sleep(2500)
    const afterReload = await page.evaluate(SNAP, targetConclusion)
    if (BREAK === 'live') {
      /* 同上：重载那条守的是主进程那处，归 `--break=replay`。 */
    } else if (process.argv.includes('--expect-replay-red')) {
      chk(!afterReload.found, '判据能红：主进程那处透传拿掉后，重载就丢了取代块（判据 6 就是守它）', JSON.stringify({ found: afterReload.found }))
    } else {
      chk(afterReload.found === true, '重载后同一张卡仍有同文取代块（主进程重建路径也透传了它）', afterReload.found ? afterReload.oldTxt : '找不到')
      if (afterReload.found) {
        chk(afterReload.btns.some((b) => /确认取代/.test(b)) && afterReload.btns.some((b) => /仅采纳新的/.test(b)), '重载后三选项仍在', JSON.stringify(afterReload.btns))
      }
    }
    await page.screenshot({ path: path.join(OUT, BREAK ? `reverse-${BREAK}-reload.png` : 'after-reload.png'), animations: 'disabled' })

    /* ---------- 5. 清理：删会话（每次都是新的，跑完不留） ---------- */
    console.log('\n--- 4. 清理 ---')
    const cleaned = await page.evaluate(
      async (a) => {
        const out = { sess: 'skip', card: 'skip' }
        try {
          await window.deva.chat.deleteSession(a.sid)
          out.sess = 'ok'
        } catch (e) {
          out.sess = String((e && e.message) || e).slice(0, 80)
        }
        try {
          const r = await window.deva.board.remove(a.cid)
          out.card = r.ok ? 'ok' : r.reason || 'fail'
        } catch (e) {
          out.card = String((e && e.message) || e).slice(0, 80)
        }
        return out
      },
      { sid: created.sid, cid: created.cid }
    )
    console.log('  清理：', JSON.stringify(cleaned))
  } catch (e) {
    fails.push('脚本异常：' + String((e && e.message) || e).slice(0, 200))
    console.log(`  FAIL 脚本异常 :: ${String((e && e.message) || e).slice(0, 300)}`)
  } finally {
    if (BREAK === 'live' && chatOrig) console.log('  反向还原：', restoreLive(chatOrig))
    try {
      if (browser) await browser.disconnect()
    } catch {}
  }

  const mode = BREAK ? `反向 ${BREAK}（期望红）` : process.argv.includes('--expect-replay-red') ? '反向 replay（期望红）' : '正常'
  console.log(`\n结论[${mode}]：${fails.length === 0 ? 'PASS' : 'FAIL'} —— ${pass} PASS, ${fails.length} FAIL`)
  if (fails.length) fails.forEach((f) => console.log('  · ' + f))
  console.log(`截图：${OUT}`)
  process.exit(fails.length === 0 ? 0 : 1)
})()