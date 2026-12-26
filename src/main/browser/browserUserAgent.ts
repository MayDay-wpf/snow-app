import { app, session, type Session } from "electron";
import type { NativeBridge } from "../native/types";
import {
  BROWSER_CHROME_COMPAT_SETTING_CODE,
  BROWSER_CHROME_COMPAT_UA_SETTING_CODE,
  resolveBrowserChromeCompatSetting,
} from "../../shared/browserChromeCompat";

/**
 * 内置浏览器 User-Agent。
 *
 * 兼容模式开启（默认）：标准 Chrome UA（默认取内核 Chromium 主版本，可被设置
 * 覆盖），并同步写入 app.userAgentFallback —— session UA 覆盖不到挑战 iframe
 * 内部的 XHR，任一路径带 Electron token 都会被 Cloudflare 判为 bot（600010）。
 *
 * 关闭：恢复 Electron 默认 UA（含 Electron token），不做任何伪装。
 */

const MAX_USER_AGENT_LENGTH = 512;

const trackedSessions = new Set<Session>();
let currentUserAgent = "";
let defaultUserAgent = "";
let customUserAgent = "";
let chromeCompatEnabled = true;
/** 首次读取后固定，避免自定义 UA 反向污染默认值的平台段。 */
let platformSegment = "";

const resolvePlatformSegment = (): string => {
  if (!platformSegment) {
    platformSegment =
      /\(([^)]+)\)/.exec(app.userAgentFallback)?.[1] ??
      "Windows NT 10.0; Win64; x64";
  }
  return platformSegment;
};

/** 平台段沿用 Electron 默认 UA（与 Chromium 一致的精简平台标识）。 */
const buildUserAgent = (major: string): string =>
  `Mozilla/5.0 (${resolvePlatformSegment()}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;

const buildChromeUserAgent = (): string =>
  buildUserAgent(process.versions.chrome.split(".")[0]);

const sanitizeUserAgent = (value: string): string =>
  value
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, MAX_USER_AGENT_LENGTH);

/** 只接受完整 UA（Mozilla/ 开头），空值或碎片回落到内核默认值。 */
const resolveChromeUserAgent = (): string => {
  const custom = sanitizeUserAgent(customUserAgent);
  return /^Mozilla\/\d/i.test(custom) ? custom : buildChromeUserAgent();
};

const applyUserAgent = (userAgent: string): void => {
  currentUserAgent = userAgent;
  for (const target of trackedSessions) {
    target.setUserAgent(userAgent);
  }
};

const applyCompatState = (enabled: boolean): void => {
  chromeCompatEnabled = enabled;
  const userAgent = enabled ? resolveChromeUserAgent() : defaultUserAgent;
  app.userAgentFallback = userAgent;
  applyUserAgent(userAgent);
};

/** 内核默认 Chrome UA（设置面板展示用）。 */
export const getBrowserDefaultChromeUserAgent = (): string =>
  buildChromeUserAgent();

/** 兼容模式是否开启（请求头补齐只在开启时生效）。 */
export const isBrowserChromeCompatEnabled = (): boolean => chromeCompatEnabled;

/** 初始化（app ready 后调用）：按默认开启应用，并接管后续创建的会话。 */
export const initBrowserUserAgent = (): void => {
  defaultUserAgent = app.userAgentFallback;
  trackedSessions.add(session.defaultSession);
  app.on("session-created", (created) => {
    trackedSessions.add(created);
    created.setUserAgent(currentUserAgent);
  });
  applyCompatState(true);
};

/** 运行时切换兼容模式（设置面板保存时调用）。 */
export const setBrowserChromeCompatEnabled = (enabled: boolean): void => {
  if (enabled === chromeCompatEnabled) {
    return;
  }
  applyCompatState(enabled);
};

/** 运行时更新自定义 UA；空值表示使用内核默认值。 */
export const setBrowserChromeCompatUserAgent = (value: string): void => {
  const next = sanitizeUserAgent(value);
  if (next === customUserAgent) {
    return;
  }
  customUserAgent = next;
  if (chromeCompatEnabled) {
    applyCompatState(true);
  }
};

/** 从系统设置库读取开关与自定义 UA 并应用（存储就绪后 / 设置变更时调用）。 */
export const applyBrowserChromeCompatSetting = async (
  native: NativeBridge,
): Promise<void> => {
  const [compatRaw, userAgentRaw] = await Promise.all([
    native.getSystemSettingValue(BROWSER_CHROME_COMPAT_SETTING_CODE),
    native.getSystemSettingValue(BROWSER_CHROME_COMPAT_UA_SETTING_CODE),
  ]);
  customUserAgent = sanitizeUserAgent(userAgentRaw ?? "");
  applyCompatState(resolveBrowserChromeCompatSetting(compatRaw));
};
