/**
 * 内置浏览器「Chrome 环境兼容」开关（主进程 / 渲染端共用）。
 *
 * 开启（默认）：UA 使用内核版本的标准 Chrome 标识（含 app.userAgentFallback），
 * 并在 webview 主世界补齐 window.chrome 特征——Cloudflare Turnstile 等风控依赖
 * 这两点，否则报 600010。
 */

export const BROWSER_CHROME_COMPAT_SETTING_NAME =
  "Browser Chrome environment compatibility";

export const BROWSER_CHROME_COMPAT_SETTING_CODE = "browser_chrome_compat";

/** 自定义 User-Agent（留空 = 内核默认 Chrome UA），仅在兼容开启时生效。 */
export const BROWSER_CHROME_COMPAT_UA_SETTING_NAME =
  "Browser Chrome environment compatibility user agent";

export const BROWSER_CHROME_COMPAT_UA_SETTING_CODE = "browser_chrome_compat_ua";

/** 未写入设置按开启处理，只有显式 "false" 才关闭。 */
export const resolveBrowserChromeCompatSetting = (
  raw: string | null | undefined,
): boolean => raw !== "false";
