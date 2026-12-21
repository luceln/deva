/**
 * 判据脚本共用的 Chrome 启动入口：**默认无头（`headless: 'new'`）**。
 *
 * 为什么默认无头：夜间连续跑判据时，headful 窗口哪怕挪到屏幕外也仍是真窗口（占 GPU / 显示器会话），
 * 会干扰「夜间息屏」；无头不建任何窗口。断言 DOM 的判据在两种模式下结论一致。
 *
 * 需要 headed 的显式 opt-in：`opts.headed === true` 或环境变量 `QA_HEADED=1`。
 * headed 时窗口离屏（`--window-position=-32000,-32000`）：只挪窗口坐标、不动布局度量，
 * 不遮挡、不置顶闪屏。**默认不该用**：headed 窗口会出现在任务栏、可能抢走用户焦点。
 *
 * 无头与 headed 的差异已消掉：puppeteer 无头默认带 `--hide-scrollbars`，原生滚动条占宽恒为 0
 * （实测），去掉它后无头下原生滚动条照样占宽（`offsetWidth - clientWidth` = 15px，本仓全局
 * `::-webkit-scrollbar` 定 8px，与真机 Electron 一致）——所以**默认无头也能量滚动条占宽**。
 */
const OFFSCREEN = ['--window-position=-32000,-32000']

/** 是否显式要求 headed（`QA_HEADED=1`）。默认 false = 无头。 */
function isHeaded() {
  return process.env.QA_HEADED === '1'
}

/** headed 时的启动参数：前置离屏坐标与（可选）窗口尺寸，其余保持脚本原样。 */
function buildArgs(args = [], viewport) {
  const keep = args.filter((a) => !String(a).startsWith('--window-position') && !String(a).startsWith('--window-size'))
  const extra = [...OFFSCREEN]
  if (viewport && viewport.width && viewport.height) {
    /* 窗口外框与脚本 viewport 取同一尺寸：内容区最终由 page.setViewport 决定，这里只让真窗口
       不至于小到把内容挤变形（真窗口比内容大不影响布局度量）。 */
    extra.push(`--window-size=${Math.round(viewport.width)},${Math.round(viewport.height)}`)
  }
  return [...extra, ...keep]
}

/**
 * @param {any} puppeteer 脚本自己 require 进来的 puppeteer（各脚本解析路径不同）
 * @param {object} opts
 * @param {string} opts.label 脚本名，只用于日志（排查「谁的窗口弹出来了」）
 * @param {boolean} [opts.headed] 显式要求 headed（离屏）。只在需要看真窗口时传
 * @param {string[]} [opts.args] 脚本原参数
 * @param {{width:number,height:number}} [opts.viewport] 与该脚本 page.setViewport 一致时传入
 * @param {false|'new'} [opts.headless] 已废弃：模式只由 `headed` / `QA_HEADED` 决定，传了也不生效
 */
async function launchQaBrowser(puppeteer, opts = {}) {
  const { label = 'qa', headed = false, args = [], viewport, headless: _ignored, ignoreDefaultArgs, ...rest } = opts
  const finalHeadless = headed || isHeaded() ? false : 'new'
  const mode = finalHeadless === 'new' ? 'headless' : 'headful-offscreen'
  const finalArgs = finalHeadless === 'new' ? [...args] : buildArgs(args, viewport)
  /* 无头时去掉 puppeteer 默认的 `--hide-scrollbars`：不去掉的话原生滚动条占宽恒为 0，
     「滚动条不挤压卡片」这类判据会假绿（`--break` 也量不出变化）。 */
  const finalIgnore = finalHeadless === 'new' ? [...new Set([...(ignoreDefaultArgs || []), '--hide-scrollbars'])] : ignoreDefaultArgs
  console.log(`[qa] launch ${label} | mode=${mode} | args=${finalArgs.join(' ')}`)
  const browser = await puppeteer.launch({
    ...rest,
    headless: finalHeadless,
    args: finalArgs,
    ...(finalIgnore ? { ignoreDefaultArgs: finalIgnore } : {})
  })
  const closeRaw = browser.close.bind(browser)
  browser.close = async (...a) => {
    console.log(`[qa] close ${label} | mode=${mode}`)
    return closeRaw(...a)
  }
  return browser
}

module.exports = { launchQaBrowser, buildArgs, isHeaded }
