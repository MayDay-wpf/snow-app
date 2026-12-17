/**
 * 整页截图工具：临时隐藏滚动条并把 webview 放大到页面全尺寸，
 * capturePage 后再还原（样式 / 注入样式 / 滚动位置均在 finally 恢复）。
 * 捕获超时同样触发还原，避免页面停留在无滚动条 / 被放大的状态。
 */

const HIDE_SCROLLBAR_STYLE_ID = "__screenshot-hide-scrollbar";
const CAPTURE_TIMEOUT_MS = 8000;

/**
 * Injects a <style> element into the webview's page that hides every
 * scrollbar (WebKit + Firefox + IE/Edge) so they don't clip the content.
 */
const injectScrollbarHider = async (
  webview: Electron.WebviewTag,
): Promise<void> => {
  await webview.executeJavaScript(
    "(() => {" +
      "  const existing = document.getElementById('" +
      HIDE_SCROLLBAR_STYLE_ID +
      "');" +
      "  if (existing) return;" +
      "  const style = document.createElement('style');" +
      "  style.id = '" +
      HIDE_SCROLLBAR_STYLE_ID +
      "';" +
      "  style.textContent =" +
      "    '::-webkit-scrollbar{width:0!important;height:0!important;display:none!important}'" +
      "    + 'html{scrollbar-width:none!important;-ms-overflow-style:none!important}';" +
      "  document.head.appendChild(style);" +
      "})();",
  );
};

/**
 * Removes the scrollbar-hiding <style> element previously injected.
 */
const removeScrollbarHider = async (
  webview: Electron.WebviewTag,
): Promise<void> => {
  await webview.executeJavaScript(
    "document.getElementById('" + HIDE_SCROLLBAR_STYLE_ID + "')?.remove();",
  );
};

type PageState = {
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  scrollX: number;
  scrollY: number;
};

const readPageState = async (
  webview: Electron.WebviewTag,
): Promise<PageState> => {
  return webview.executeJavaScript(
    "(() => {" +
      "  const el = document.documentElement;" +
      "  return {" +
      "    scrollWidth: el.scrollWidth," +
      "    scrollHeight: el.scrollHeight," +
      "    clientWidth: el.clientWidth," +
      "    clientHeight: el.clientHeight," +
      "    scrollX: window.scrollX," +
      "    scrollY: window.scrollY," +
      "  };" +
      "})();",
  );
};

const waitForRerender = async (webview: Electron.WebviewTag): Promise<void> => {
  await webview.executeJavaScript(
    "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))",
  );
};

/** capturePage 加超时：挂起时也要让 finally 里的还原逻辑执行。 */
const captureWithTimeout = <T>(promise: Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error("Captured image timed out"));
    }, CAPTURE_TIMEOUT_MS);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });

export type WebviewPageCapture = {
  dataUrl: string;
  /** 捕获时的页面 CSS 宽度（webview 临时放大的宽度，用于裁剪坐标换算） */
  cssWidth: number;
};

/**
 * Captures the full page content of a webview as a PNG data URL.
 */
export const captureWebviewPageWithMetrics = async (
  webview: Electron.WebviewTag,
): Promise<WebviewPageCapture> => {
  const restoreTasks: Array<() => Promise<void> | void> = [];

  try {
    await injectScrollbarHider(webview);
    restoreTasks.push(() => removeScrollbarHider(webview));

    const state = await readPageState(webview);
    const {
      scrollWidth,
      scrollHeight,
      clientWidth,
      clientHeight,
      scrollX,
      scrollY,
    } = state;
    const needsResize =
      scrollHeight > clientHeight || scrollWidth > clientWidth;

    if (needsResize) {
      const originalCssText = webview.style.cssText;
      webview.style.width = scrollWidth + "px";
      webview.style.height = scrollHeight + "px";
      restoreTasks.unshift(async () => {
        webview.style.cssText = originalCssText;
        if (scrollX > 0 || scrollY > 0) {
          try {
            await waitForRerender(webview);
            await webview.executeJavaScript(
              `window.scrollTo(${scrollX}, ${scrollY});`,
            );
          } catch {
            // 页面已销毁 / 已导航，无需恢复滚动位置
          }
        }
      });
      await waitForRerender(webview);
    }

    const image = await captureWithTimeout(webview.capturePage());
    const dataUrl = image.toDataURL();
    if (!dataUrl) {
      throw new Error("Captured image is empty");
    }
    return { dataUrl, cssWidth: Math.max(1, scrollWidth) };
  } finally {
    for (const task of restoreTasks) {
      try {
        await task();
      } catch {
        // 忽略还原失败
      }
    }
  }
};

/**
 * Captures the full page content of a webview as a PNG data URL.
 */
export const captureWebviewPage = async (
  webview: Electron.WebviewTag,
): Promise<string> => {
  const { dataUrl } = await captureWebviewPageWithMetrics(webview);
  return dataUrl;
};
