import { contextBridge, ipcRenderer } from "electron";
import {
  BROWSER_UA_CLIENT_HINT_META_CHANNEL,
  buildChromeBrandVersionList,
  parseChromeMajorVersion,
  type BrowserBrandVersion,
} from "../shared/browserClientHints";

/**
 * 补齐主世界的 Chrome 专属特征：
 * - window.chrome.loadTimes / csi / app（Electron 的 window.chrome 是空对象）；
 * - navigator.userAgentData 的品牌列表补上 "Google Chrome"，与 UA 字符串及
 *   请求头 Sec-CH-UA 保持一致（Electron 默认只暴露 Chromium 品牌，风控会判定
 *   为非 Chrome 环境）。
 *
 * 只补 Chromium 内核本就具备、但未暴露的成员，不改变页面能力。必须在文档
 * 脚本执行前调用。
 */

type NavigatorUADataLike = {
  getHighEntropyValues?: (hints: string[]) => Promise<Record<string, unknown>>;
};

type UserAgentDataPrototype = {
  getHighEntropyValues?: (
    this: unknown,
    hints?: string[],
  ) => Promise<Record<string, unknown>>;
  toJSON?: (this: unknown) => Record<string, unknown>;
};

const installChromeShim = (
  chromeBrands: BrowserBrandVersion[],
  chromeFullVersionList: BrowserBrandVersion[],
): void => {
  const cloneBrands = (list: BrowserBrandVersion[]): BrowserBrandVersion[] =>
    list.map((item) => ({ brand: item.brand, version: item.version }));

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
    getDetails: () => null,
    getIsInstalled: () => false,
    installState: () => "not_installed",
    runningState: () => "cannot_run",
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
  };

  const uaData = (
    navigator as Navigator & { userAgentData?: NavigatorUADataLike }
  ).userAgentData;
  if (!uaData) {
    return;
  }
  let proto: UserAgentDataPrototype | null = null;
  try {
    proto = Object.getPrototypeOf(uaData) as UserAgentDataPrototype | null;
  } catch {
    proto = null;
  }
  if (!proto) {
    return;
  }

  try {
    Object.defineProperty(proto, "brands", {
      configurable: true,
      enumerable: true,
      get: function brands() {
        return Object.freeze(cloneBrands(chromeBrands));
      },
    });
  } catch {
    // 原型冻结等异常情况下保持原品牌列表。
  }

  const originalGetHighEntropyValues = proto.getHighEntropyValues;
  if (typeof originalGetHighEntropyValues === "function") {
    const patchedGetHighEntropyValues = function getHighEntropyValues(
      this: unknown,
      hints?: string[],
    ): Promise<Record<string, unknown>> {
      return originalGetHighEntropyValues.call(this, hints).then((result) => {
        if (result && typeof result === "object") {
          result.brands = cloneBrands(chromeBrands);
          if ("fullVersionList" in result) {
            result.fullVersionList = cloneBrands(chromeFullVersionList);
          }
        }
        return result;
      });
    };
    try {
      Object.defineProperty(proto, "getHighEntropyValues", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: patchedGetHighEntropyValues,
      });
    } catch {
      // 保持原方法。
    }
  }

  const originalToJSON = proto.toJSON;
  if (typeof originalToJSON === "function") {
    try {
      Object.defineProperty(proto, "toJSON", {
        configurable: true,
        enumerable: true,
        writable: true,
        value: function toJSON(this: unknown): Record<string, unknown> {
          const json = originalToJSON.call(this);
          if (json && typeof json === "object") {
            json.brands = cloneBrands(chromeBrands);
          }
          return json;
        },
      });
    } catch {
      // 保持原方法。
    }
  }
};

/** 把本机真实的高熵 Client Hints 报给主进程，用于对齐请求头与页面 JS 的值。 */
const reportUaClientHintMeta = (): void => {
  const uaData = (
    navigator as Navigator & { userAgentData?: NavigatorUADataLike }
  ).userAgentData;
  if (!uaData || typeof uaData.getHighEntropyValues !== "function") {
    return;
  }
  void uaData
    .getHighEntropyValues([
      "architecture",
      "bitness",
      "model",
      "platformVersion",
      "wow64",
    ])
    .then((meta) => {
      ipcRenderer.send(BROWSER_UA_CLIENT_HINT_META_CHANNEL, {
        platformVersion:
          typeof meta.platformVersion === "string" ? meta.platformVersion : "",
        architecture:
          typeof meta.architecture === "string" ? meta.architecture : "",
        bitness: typeof meta.bitness === "string" ? meta.bitness : "",
        model: typeof meta.model === "string" ? meta.model : "",
        wow64: meta.wow64 === true,
        deviceMemory:
          typeof (navigator as Navigator & { deviceMemory?: unknown })
            .deviceMemory === "number"
            ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
            : 8,
      });
    })
    .catch(() => undefined);
};

export const installBrowserChromeCompat = (): void => {
  const major = parseChromeMajorVersion(navigator.userAgent);
  if (!major) {
    return;
  }
  const processChrome =
    typeof process !== "undefined" ? process.versions?.chrome : undefined;
  const fullVersion =
    processChrome && parseChromeMajorVersion(`Chrome/${processChrome}`) === major
      ? processChrome
      : `${major}.0.0.0`;
  const chromeBrands = buildChromeBrandVersionList(major, String(major), false);
  const chromeFullVersionList = buildChromeBrandVersionList(
    major,
    fullVersion,
    true,
  );
  try {
    contextBridge.executeInMainWorld({
      func: installChromeShim,
      args: [chromeBrands, chromeFullVersionList],
    });
  } catch {
    // 主世界不可用（内置查看器等）时忽略。
  }
  reportUaClientHintMeta();
};
