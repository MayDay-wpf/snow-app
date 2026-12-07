import { contextBridge } from "electron";

/**
 * 补齐主世界的 Chrome 专属特征（window.chrome.loadTimes / csi / app）。
 *
 * Electron 的 window.chrome 是空对象，Cloudflare Turnstile 等风控据此判定
 * 非 Chrome 环境（600010 通用挑战失败）。这里只补 Chromium 内核本就具备、
 * 但未暴露的成员，不改变页面能力。必须在文档脚本执行前调用。
 */

const installChromeShim = (): void => {
  const target = window as unknown as { chrome?: Record<string, unknown> };
  const chrome = target.chrome ?? {};
  const now = Date.now();
  const seconds = now / 1000;
  chrome.loadTimes = () => ({
    requestTime: seconds,
    startLoadTime: seconds,
    commitLoadTime: seconds,
    finishDocumentLoadTime: seconds,
    finishLoadTime: seconds,
    firstPaintTime: seconds,
    firstPaintAfterLoadTime: 0,
    navigationType: "Other",
    wasFetchedViaSpdy: true,
    wasNpnNegotiated: true,
    npnNegotiatedProtocol: "h2",
    wasAlternateProtocolAvailable: false,
    connectionInfo: "h2",
  });
  chrome.csi = () => ({ startE: now, onloadT: Date.now(), pageT: 1, tran: 15 });
  chrome.app = {
    isInstalled: false,
    InstallState: {
      DISABLED: "disabled",
      INSTALLED: "installed",
      NOT_INSTALLED: "not_installed",
    },
    RunningState: {
      CANNOT_RUN: "cannot_run",
      READY_TO_RUN: "ready_to_run",
      RUNNING: "running",
    },
    getDetails: () => null,
    getIsInstalled: () => false,
    runningState: () => "cannot_run",
  };
};

export const installBrowserChromeCompat = (): void => {
  try {
    contextBridge.executeInMainWorld({ func: installChromeShim });
  } catch {
    // 主世界不可用（内置查看器等）时忽略。
  }
};
