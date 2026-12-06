/**
 * Boot splash — lightweight, CSP-compliant.
 *
 * Runs before the main React bundle:
 *   1. Writes the Han Feizi tagline in the user's locale. Locale detection
 *      mirrors I18nProvider: localStorage("snow.locale") -> navigator.language
 *      -> fallback "en".
 *   2. The splash layer lives outside #root. Once React commits its first
 *      content and that frame is painted, the splash fades out and is removed,
 *      instead of being hard-replaced by the app.
 *
 * This module intentionally avoids importing the full i18n resources
 * to keep the boot chunk minimal.
 */

type BootLocale = "en" | "zh-CN" | "zh-TW";

const SLOGANS: Record<BootLocale, string> = {
  en: "Times alter, circumstances shift",
  "zh-CN": "\u4E16\u5F02\u5219\u4E8B\u5F02\uFF0C\u4E8B\u5F02\u5219\u5907\u53D8",
  "zh-TW": "\u4E16\u7570\u5247\u4E8B\u7570\uFF0C\u4E8B\u7570\u5247\u5099\u8B8A",
};

const STORAGE_KEY = "snow.locale";

/** 启动 splash 窗口加载的是同一个 index.html，但不加载主应用。 */
const searchParams = new URLSearchParams(window.location.search);
const isStartupSplashWindow = searchParams.has("startup-splash");
/** 启动 splash 过渡后的主窗口：开屏入场动画已在 splash 窗口播放过。 */
const isBootHandoffWindow = searchParams.has("boot-handoff");

/** Must match the opacity transition duration of #boot-loader in index.html. */
const LEAVE_DURATION_MS = 560;

const normalizeLocale = (
  value: string | null | undefined,
): BootLocale | null => {
  if (!value) {
    return null;
  }

  if (value in SLOGANS) {
    return value as BootLocale;
  }

  const v = value.toLowerCase();

  if (v.startsWith("zh-tw") || v.startsWith("zh-hant")) {
    return "zh-TW";
  }

  if (v.startsWith("zh-cn") || v.startsWith("zh-hans") || v === "zh") {
    return "zh-CN";
  }

  if (v.startsWith("en")) {
    return "en";
  }

  return null;
};

const detectLocale = (): BootLocale => {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    const normalized = normalizeLocale(stored);

    if (normalized) {
      return normalized;
    }
  } catch {
    // localStorage may be unavailable (private mode, etc.) — fall through.
  }

  return normalizeLocale(navigator.language) ?? "en";
};

const bootLoader = document.getElementById("boot-loader");
const root = document.getElementById("root");

// 主窗口承接启动 splash 窗口时移除开屏层：开屏画面与入场动画只属于 splash
// 窗口，留在主窗口里会在窗口切换后再出现一次。
if (isBootHandoffWindow) {
  bootLoader?.remove();
}

const splash = bootLoader?.isConnected ? bootLoader : null;

const slogan = splash?.querySelector<HTMLElement>(".boot-slogan");

if (slogan) {
  const locale = detectLocale();
  slogan.textContent = SLOGANS[locale] ?? SLOGANS.en;
  slogan.lang = locale;
}

const dismiss = (): void => {
  if (!splash) {
    return;
  }
  splash.classList.add("is-leaving");
  window.setTimeout(() => splash.remove(), LEAVE_DURATION_MS + 80);
};

// 通知主进程：首屏已挂载，可以关闭启动 splash 窗口并显示主窗口。
// 必须走 MutationObserver 而不是 rAF——主窗口在显示前是隐藏的，
// 隐藏窗口里 Chromium 可能不调度渲染帧，rAF 会一直不回调。
let rendererReadySent = false;
const notifyRendererReady = (): void => {
  if (rendererReadySent) {
    return;
  }
  rendererReadySent = true;
  window.snow?.notifyRendererReady();
};

// Double rAF: start fading only after the app's first frame has been painted,
// so the splash dissolves into real content rather than an empty background.
const scheduleDismiss = (): void => {
  if (!splash) {
    return;
  }
  requestAnimationFrame(() => {
    requestAnimationFrame(dismiss);
  });
};

// 首屏挂载后通知主进程：主窗口据此显示，splash 窗口据此淡出。
if (root) {
  if (root.childElementCount > 0) {
    notifyRendererReady();
    scheduleDismiss();
  } else {
    const observer = new MutationObserver(() => {
      if (root.childElementCount === 0) {
        return;
      }
      observer.disconnect();
      notifyRendererReady();
      scheduleDismiss();
    });
    observer.observe(root, { childList: true });
  }
}

// ─── 主应用延迟加载 ──────────────────────────────────────────────────────
// 静态引入 main.tsx 会把整棵 CSS/JS 依赖塞进入口，阻塞启动画面首帧；
// 这里在启动画面之后异步加载。不能用 rAF 排队：主窗口在显示前是隐藏的，
// 隐藏窗口里 Chromium 可能不调度渲染帧，rAF 会一直不回调。
const loadMainApplication = (): void => {
  window.setTimeout(() => {
    void import("./main").catch((error) => {
      console.error("Failed to load the main application bundle:", error);
    });
  }, 0);
};

if (!isStartupSplashWindow) {
  loadMainApplication();
}
