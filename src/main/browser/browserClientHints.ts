import {
  app,
  BrowserWindow,
  ipcMain,
  session,
  type Session,
  type WebContents,
} from "electron";
import { release, totalmem } from "node:os";
import {
  BROWSER_UA_CLIENT_HINT_META_CHANNEL,
  buildChromeBrandVersionList,
  parseChromeMajorVersion,
  serializeBrandVersionList,
  type BrowserUaClientHintMeta,
} from "../../shared/browserClientHints";
import { isBrowserChromeCompatEnabled } from "./browserUserAgent";

/**
 * 内置浏览器 UA Client Hints 请求头补齐（主进程）。
 *
 * Electron 的低熵 Client Hints 只在服务端返回 Accept-CH 后才发送，且品牌
 * 段只有 Chromium、没有 Google Chrome；高熵 hint 也缺失。请求头与页面 JS
 * 的 navigator.userAgentData 不一致会被风控（DataDome / Cloudflare 等）
 * 判为非 Chrome 环境，GitHub 注册直接拦截。
 *
 * 这里在会话层改写请求头：
 * - 所有浏览器请求都携带与 UA 主版本一致的低熵 Sec-CH-UA / -Mobile / -Platform；
 * - 服务端通过 Accept-CH 请求高熵 hint 后，再按请求补齐对应高熵头；
 * - 高熵元数据由 webview 预加载从 navigator.userAgentData 原值上报，保证与
 *   页面 JS 看到的平台版本 / 架构 / 位数一致。
 */

/** 与渲染端 BROWSER_AGENT_ISOLATED_PARTITION 一致的内存级隔离分区。 */
const ISOLATED_PARTITION = "snow-agent-isolated";

const HIGH_ENTROPY_HINTS = new Set([
  "sec-ch-ua-full-version-list",
  "sec-ch-ua-platform-version",
  "sec-ch-ua-arch",
  "sec-ch-ua-bitness",
  "sec-ch-ua-model",
  "sec-ch-ua-wow64",
  "sec-ch-ua-form-factors",
  "sec-ch-device-memory",
]);

const MAX_ACCEPT_CH_ORIGINS = 200;
const MAX_HINT_VALUE_LENGTH = 32;

let initialized = false;
let reportedMeta: BrowserUaClientHintMeta | null = null;
const acceptChHintsByOrigin = new Map<string, Set<string>>();

const isHttpUrl = (url: string): boolean => /^https?:\/\//i.test(url);

const getHeaderValue = (
  headers: Record<string, string>,
  name: string,
): string => {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) {
      return value;
    }
  }
  return "";
};

const resolvePlatformName = (): string => {
  if (process.platform === "win32") {
    return "Windows";
  }
  if (process.platform === "darwin") {
    return "macOS";
  }
  if (process.platform === "linux") {
    return "Linux";
  }
  return "Unknown";
};

const resolveArchitecture = (): string =>
  process.arch === "arm" || process.arch === "arm64" ? "arm" : "x86";

const resolveBitness = (): string => (process.arch === "ia32" ? "32" : "64");

/** 兜底的设备内存档位（与 Chromium navigator.deviceMemory 一样按 2 的幂次封顶 8）。 */
const resolveFallbackDeviceMemory = (): number => {
  const totalGb = totalmem() / 1024 / 1024 / 1024;
  if (totalGb >= 8) {
    return 8;
  }
  if (totalGb >= 4) {
    return 4;
  }
  if (totalGb >= 2) {
    return 2;
  }
  if (totalGb >= 1) {
    return 1;
  }
  return totalGb >= 0.5 ? 0.5 : 0.25;
};

/** 预加载尚未上报时的 Windows 平台版本兜底（对应 UniversalApiContract 版本）。 */
const resolveFallbackPlatformVersion = (): string => {
  if (process.platform !== "win32") {
    return "";
  }
  const build = Number.parseInt(release().split(".")[2] ?? "", 10);
  if (!Number.isFinite(build)) {
    return "19.0.0";
  }
  if (build >= 26100) {
    return "19.0.0";
  }
  if (build >= 22631) {
    return "15.0.0";
  }
  if (build >= 22621) {
    return "14.0.0";
  }
  if (build >= 22000) {
    return "13.0.0";
  }
  if (build >= 19041) {
    return "10.0.0";
  }
  if (build >= 17763) {
    return "7.0.0";
  }
  return "";
};

const parseAcceptCh = (value: string): string[] =>
  value
    .split(",")
    .map((token) => token.split(";")[0].trim().toLowerCase())
    .filter((hint) => HIGH_ENTROPY_HINTS.has(hint));

const recordAcceptCh = (
  origin: string,
  responseHeaders: Record<string, string[]>,
): void => {
  const accepted: string[] = [];
  for (const [key, values] of Object.entries(responseHeaders)) {
    const lowerKey = key.toLowerCase();
    if (lowerKey !== "accept-ch" && lowerKey !== "critical-ch") {
      continue;
    }
    for (const value of values) {
      accepted.push(...parseAcceptCh(value));
    }
  }
  if (accepted.length === 0) {
    return;
  }
  const existing = acceptChHintsByOrigin.get(origin);
  if (existing) {
    for (const hint of accepted) {
      existing.add(hint);
    }
    return;
  }
  if (acceptChHintsByOrigin.size >= MAX_ACCEPT_CH_ORIGINS) {
    const oldest = acceptChHintsByOrigin.keys().next().value;
    if (oldest !== undefined) {
      acceptChHintsByOrigin.delete(oldest);
    }
  }
  acceptChHintsByOrigin.set(origin, new Set(accepted));
};

const sanitizeHintText = (value: unknown): string =>
  typeof value === "string"
    ? value.replace(/[\r\n"]/g, "").slice(0, MAX_HINT_VALUE_LENGTH)
    : "";

const sanitizeMeta = (value: unknown): BrowserUaClientHintMeta | null => {
  if (!value || typeof value !== "object") {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const platformVersion = sanitizeHintText(raw.platformVersion);
  const architecture = sanitizeHintText(raw.architecture);
  if (!platformVersion && !architecture) {
    return null;
  }
  return {
    platformVersion,
    architecture: architecture || resolveArchitecture(),
    bitness: sanitizeHintText(raw.bitness) || resolveBitness(),
    model: sanitizeHintText(raw.model),
    wow64: raw.wow64 === true,
    deviceMemory:
      typeof raw.deviceMemory === "number" &&
      Number.isFinite(raw.deviceMemory) &&
      raw.deviceMemory > 0
        ? raw.deviceMemory
        : resolveFallbackDeviceMemory(),
  };
};

/**
 * 改写浏览器请求头（仅限内置浏览器 webview 发出的请求，由调用方先做归属校验）。
 * 兼容模式关闭或 UA 仍带 Electron token 时跳过，不做任何伪装。
 */
export const applyBrowserClientHintHeaders = (
  url: string,
  requestHeaders: Record<string, string>,
): void => {
  if (!isBrowserChromeCompatEnabled() || !isHttpUrl(url)) {
    return;
  }
  const userAgent = getHeaderValue(requestHeaders, "user-agent");
  if (!userAgent || /Electron\//i.test(userAgent)) {
    return;
  }
  const major = parseChromeMajorVersion(userAgent);
  if (!major) {
    return;
  }

  // 清掉 Electron 自行生成（品牌与版本不完整）的 Sec-CH-UA* 头，统一由这里写。
  for (const key of Object.keys(requestHeaders)) {
    if (key.toLowerCase().startsWith("sec-ch-ua")) {
      delete requestHeaders[key];
    }
  }

  requestHeaders["Sec-CH-UA"] = serializeBrandVersionList(
    buildChromeBrandVersionList(major, String(major), false),
  );
  requestHeaders["Sec-CH-UA-Mobile"] = "?0";
  requestHeaders["Sec-CH-UA-Platform"] = `"${resolvePlatformName()}"`;

  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return;
  }
  const hints = acceptChHintsByOrigin.get(origin);
  if (!hints) {
    return;
  }

  const processMajor = Number.parseInt(
    process.versions.chrome.split(".")[0] ?? "",
    10,
  );
  const fullVersion =
    processMajor === major ? process.versions.chrome : `${major}.0.0.0`;
  if (hints.has("sec-ch-ua-full-version-list")) {
    requestHeaders["Sec-CH-UA-Full-Version-List"] = serializeBrandVersionList(
      buildChromeBrandVersionList(major, fullVersion, true),
    );
  }
  if (hints.has("sec-ch-ua-platform-version")) {
    requestHeaders["Sec-CH-UA-Platform-Version"] = `"${
      reportedMeta?.platformVersion || resolveFallbackPlatformVersion()
    }"`;
  }
  if (hints.has("sec-ch-ua-arch")) {
    requestHeaders["Sec-CH-UA-Arch"] = `"${
      reportedMeta?.architecture || resolveArchitecture()
    }"`;
  }
  if (hints.has("sec-ch-ua-bitness")) {
    requestHeaders["Sec-CH-UA-Bitness"] = `"${
      reportedMeta?.bitness || resolveBitness()
    }"`;
  }
  if (hints.has("sec-ch-ua-model")) {
    requestHeaders["Sec-CH-UA-Model"] = `"${reportedMeta?.model ?? ""}"`;
  }
  if (hints.has("sec-ch-ua-wow64")) {
    requestHeaders["Sec-CH-UA-WoW64"] = reportedMeta?.wow64 ? "?1" : "?0";
  }
  if (hints.has("sec-ch-ua-form-factors")) {
    requestHeaders["Sec-CH-UA-Form-Factors"] = '"Desktop"';
  }
  if (hints.has("sec-ch-device-memory")) {
    requestHeaders["Sec-CH-Device-Memory"] = String(
      reportedMeta?.deviceMemory ?? resolveFallbackDeviceMemory(),
    );
  }
};

const registerSession = (target: Session, handleBeforeSend: boolean): void => {
  target.webRequest.onHeadersReceived((details, callback) => {
    if (isHttpUrl(details.url)) {
      try {
        recordAcceptCh(
          new URL(details.url).origin,
          details.responseHeaders ?? {},
        );
      } catch {
        // 非法 URL / 头结构直接忽略，不影响响应放行。
      }
    }
    callback({ responseHeaders: details.responseHeaders });
  });

  if (handleBeforeSend) {
    // defaultSession 的 onBeforeSendHeaders 由 browserNetworkRecorder 统一持有，
    // 并在其中调用 applyBrowserClientHintHeaders，避免互相覆盖监听器。
    target.webRequest.onBeforeSendHeaders((details, callback) => {
      applyBrowserClientHintHeaders(details.url, details.requestHeaders);
      callback({ requestHeaders: details.requestHeaders });
    });
  }
};

export const initBrowserClientHints = (): void => {
  if (initialized) {
    return;
  }
  initialized = true;

  ipcMain.on(BROWSER_UA_CLIENT_HINT_META_CHANNEL, (event, payload) => {
    if (event.sender.getType() !== "webview") {
      return;
    }
    const meta = sanitizeMeta(payload);
    if (meta) {
      reportedMeta = meta;
    }
  });

  // <webview> 的 webpreferences 字符串不会透传 nodeIntegrationInSubFrames，
  // 需在宿主 webContents 的 will-attach-webview 中强制开启：验证码 iframe
  // （含跨域 OOPIF）同样要运行预加载补齐 window.chrome 与 UA-CH 特征。
  const enableSubFramePreload = (contents: WebContents): void => {
    contents.on("will-attach-webview", (_event, webPreferences) => {
      webPreferences.nodeIntegrationInSubFrames = true;
    });
  };
  app.on("web-contents-created", (_event, contents) => {
    enableSubFramePreload(contents);
  });
  for (const window of BrowserWindow.getAllWindows()) {
    enableSubFramePreload(window.webContents);
  }

  registerSession(session.defaultSession, false);
  registerSession(session.fromPartition(ISOLATED_PARTITION), true);
};
