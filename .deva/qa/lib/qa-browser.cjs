/**
 * 判据脚本共用的 Chrome 启动入口：默认 **headful 但窗口离屏**，`QA_HEADLESS=1` 时改用无头。
 *
 * 为什么默认 headful：这一批判据要量原生滚动条占宽、真实字体度量、`:hover` / `forced-colors`
 * 的真机行为，headless 下这些与真机不同（各脚本内注释有具体原因），换成无头会量出假通过。
 * 离屏只挪窗口坐标（`--window-position=-32000,-32000`），不动布局度量，headful 判据照旧成立，
 * 但窗口不再出现在桌面可见区域、不遮挡、不置顶闪屏。
 *
 * 确需无头时置 `QA_HEADLESS=1`，但先确认该判据在无头下不假绿（结论不一致要在脚本注释里写清原因）。
 */
const OFFSCREEN = ['--window-position=-32000,-32000']

function isHeadless() {
  return process.env.QA_HEADLESS === '1'
}

/** 启动参数：headful 时前置离屏坐标与（可选）窗口尺寸，其余保持脚本原样。 */
function buildArgs(args = [], viewport) {
  if (isHeadless()) return [...args]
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
 * @param {false|'new'} [opts.headless] 脚本原本要求的模式；'new' 表示本来就无头，保持不动
 * @param {string[]} [opts.args] 脚本原参数
 * @param {{width:number,height:number}} [opts.viewport] 与该脚本 page.setViewport 一致时传入
 */
async function launchQaBrowser(puppeteer, opts = {}) {
  const { label = 'qa', headless = false, args = [], viewport, ...rest } = opts
  const finalHeadless = isHeadless() || headless === 'new' ? 'new' : false
  const mode = finalHeadless === 'new' ? 'headless' : 'headful-offscreen'
  const finalArgs = finalHeadless === 'new' ? [...args] : buildArgs(args, viewport)
  console.log(`[qa] launch ${label} | mode=${mode} | args=${finalArgs.join(' ')}`)
  const browser = await puppeteer.launch({ ...rest, headless: finalHeadless, args: finalArgs })
  const closeRaw = browser.close.bind(browser)
  browser.close = async (...a) => {
    console.log(`[qa] close ${label} | mode=${mode}`)
    return closeRaw(...a)
  }
  return browser
}

module.exports = { launchQaBrowser, buildArgs, isHeadless }
