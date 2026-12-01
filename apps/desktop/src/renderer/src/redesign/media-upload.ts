/**
 * 正文配图的上传层。**唯一一个「以后要换成真后端」的地方。**
 *
 * ## 当前是前端 mock
 *
 * 把 `File` 转成本地 **blob URL**（`URL.createObjectURL`）直接塞进正文，
 * 不经过任何网络请求。目的只是让界面这一侧完整跑通：
 * 「粘贴 → 看到图 → 存进 Markdown → 阅读态还能显示」。
 *
 * **接真后端时只改 `uploadImage` 的函数体**：把 blob URL 换成 `POST` 到上传接口、
 * 拿回一段短链（`https://…/media/xxx.png`）。调用方（`RichTextToolbar` / `RichText` /
 * `ImageNode`）一行都不用动——这是把上传抽成本文件的原因。
 *
 * ## blob URL 的已知限制（不是 bug，是 mock 的固有代价）
 *
 * `URL.createObjectURL` 返回的 `blob:http://localhost:5173/xxxx` **只在这一份文档的
 * 生命周期内有效**，而且**不跨进程、不跨刷新**。所以：
 *
 * - **编辑态当场插入、当场看到图** —— 没问题，同一个文档里 blob URL 一直活着；
 * - **存进 `card.description` 再重新打开（或刷新窗口）** —— 那个 url 已经失效，
 *   图片会裂开。**这是 mock 阶段已知且可接受的**，真正的持久化必须靠后端短链。
 *
 * 因此阅读态 `MarkdownWithImages` 的放行规则**必须包含 `blob:`**，否则 mock 阶段
 * 「当场插完切到阅读态」也会看不见图（那是不该有的失败）。
 * 上传接真后端之后，正文里不再出现 `blob:`，这条放行自然失效、不用回改。
 *
 * ## 为什么错误返回「码」而不是文案
 *
 * 本文件是纯模块，拿不到 `useI18n`（那是 React context）。返回 `UploadError` 码，
 * 由调用方在自己那层映射成中英文案——文案只有一处来源，测试也好断言。
 */
/** 单张图片上限。超过就拒（mock 阶段没有压缩，真后端也应保持同一口径）。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** 上传失败的三种原因，对应 `cf.board.imageErr*` 三个 i18n 键。 */
export type UploadError = 'type' | 'size' | 'upload'

export type UploadResult = { url: string } | { error: UploadError }

/**
 * 把一张图片文件变成正文里可用的 url。
 *
 * 成功 `{ url }`（mock 阶段是 blob URL）；失败 `{ error }`，码由调用方翻成文案。
 */
export async function uploadImage(file: File): Promise<UploadResult> {
  /* 类型：`image/*` 之外的一律不收。浏览器给的 MIME 可能是空串（部分系统对少见格式），
     那种情况也当不合法处理——正文配图只接受浏览器认得出来的图片类型。 */
  if (!file.type.startsWith('image/')) {
    return { error: 'type' }
  }
  if (file.size > MAX_IMAGE_BYTES) {
    return { error: 'size' }
  }
  try {
    /* ── mock 实现：本地 blob URL，不发请求 ──
       接真后端时把这一段换成：const r = await fetch(ENDPOINT, { method: 'POST', body: file })，
       再从响应里取短链。下面 return 的形状保持不变。 */
    const url = URL.createObjectURL(file)
    return { url }
  } catch {
    return { error: 'upload' }
  }
}

/** 把上传失败码翻成 i18n 键。调用方拿到后自己 `t()` 一下即可。 */
export function uploadErrorKey(error: UploadError): string {
  return `cf.board.imageErr${error === 'type' ? 'Type' : error === 'size' ? 'Size' : 'Upload'}`
}

/**
 * 释放一个 blob URL。**只对 mock 阶段产生的 `blob:` 有用**，真后端 url 调用它是空操作
 * （浏览器对非 blob 协议会抛错，所以先判断协议）。
 *
 * 目前没有调用方：编辑器里的图在文档存续期内一直要用，提前 revoke 会让图当场裂开。
 * 留这一个出口是给「删除图片节点时顺手回收」这类后续优化用的。
 */
export function releaseImageUrl(url: string): void {
  if (!url.startsWith('blob:')) return
  try {
    URL.revokeObjectURL(url)
  } catch {
    /* 已经回收过 / 不是本进程创建的：忽略。 */
  }
}