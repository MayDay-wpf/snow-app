import { app, session } from "electron";
import type { NativeBridge } from "../native/types";
import { snowLog } from "../../utils/snowLogger";
import {
  sanitizeProxyHost,
  type ProxyProtocol,
} from "../settings/proxyBrowserSettings";

const PROXY_BROWSER_SETTING_CODE = "proxy_browser_settings";

// electron-updater 内部使用独立的 "electron-updater" 分区会话发起请求
// （见 electron-updater 的 electronHttpExecutor.ts），defaultSession 的
// 代理设置对它不生效，因此需要把代理同步到这个分区会话。
const UPDATER_SESSION_PARTITION = "electron-updater";

type ProxySettingsJson = {
  enabled?: boolean;
  protocol?: string;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
};

type ActiveProxy = {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username: string;
  password: string;
};

/** 当前生效代理的凭据；Chromium 通过 login 事件询问代理认证。 */
let proxyAuth: { username: string; password: string } | null = null;
let loginHandlerRegistered = false;

const normalizeProtocol = (value: unknown): ProxyProtocol => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text === "https" || text === "socks5" ? text : "http";
};

/** 代理规则只携带协议与地址，凭据交给 login 事件回调。 */
const buildProxyRules = (proxy: ActiveProxy): string => {
  const host =
    proxy.host.includes(":") && !proxy.host.startsWith("[")
      ? `[${proxy.host}]`
      : proxy.host;
  return `${proxy.protocol}://${host}:${proxy.port}`;
};

/**
 * 注册 Chromium 的代理认证回调（全局一次）。
 * 非代理类的登录请求不拦截，避免影响正常站点登录。
 */
const registerProxyLoginHandler = (): void => {
  if (loginHandlerRegistered) {
    return;
  }
  loginHandlerRegistered = true;
  app.on("login", (event, _webContents, _details, authInfo, callback) => {
    if (!authInfo.isProxy || !proxyAuth) {
      return;
    }
    event.preventDefault();
    callback(proxyAuth.username, proxyAuth.password);
  });
};

const applyProxyToSession = async (
  target: Electron.Session,
  proxy: ActiveProxy | null,
): Promise<void> => {
  if (proxy) {
    const proxyRules = buildProxyRules(proxy);
    await target.setProxy({ proxyRules });
    snowLog.info({
      module: "app/sessionProxy",
      func: "applyProxyToSession",
      message: `Session proxy applied: ${proxyRules}`,
    });
    return;
  }

  // 未启用内置代理时跟随操作系统代理设置
  await target.setProxy({ mode: "system" });
  snowLog.info({
    module: "app/sessionProxy",
    func: "applyProxyToSession",
    message: "Session proxy set to system mode",
  });
};

/**
 * 从数据库读取代理配置并应用到 Electron 会话。
 *
 * 同时覆盖 defaultSession（net.fetch / webview / macUpdater 下载）与
 * electron-updater 使用的独立分区会话，确保更新检查与更新文件下载
 * 都跟随配置的代理，与 Rust 后端的 reqwest 代理行为保持一致。
 */
export const applySessionProxy = async (
  native: NativeBridge,
): Promise<void> => {
  try {
    const raw = await native.getSystemSettingValue(PROXY_BROWSER_SETTING_CODE);

    let proxy: ActiveProxy | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as ProxySettingsJson;
        if (parsed.enabled === true) {
          proxy = {
            protocol: normalizeProtocol(parsed.protocol),
            host: sanitizeProxyHost(parsed.host),
            port:
              typeof parsed.port === "number" &&
              parsed.port >= 1 &&
              parsed.port <= 65535
                ? parsed.port
                : 7890,
            username:
              typeof parsed.username === "string" ? parsed.username.trim() : "",
            password:
              typeof parsed.password === "string" ? parsed.password : "",
          };
        }
      } catch {
        // JSON 解析失败，使用默认值（直连）
      }
    }

    proxyAuth =
      proxy && proxy.username !== ""
        ? { username: proxy.username, password: proxy.password }
        : null;
    registerProxyLoginHandler();

    await applyProxyToSession(session.defaultSession, proxy);
    await applyProxyToSession(
      session.fromPartition(UPDATER_SESSION_PARTITION, { cache: false }),
      proxy,
    );
  } catch (error) {
    snowLog.error({
      module: "app/sessionProxy",
      func: "applySessionProxy",
      message: "Failed to apply session proxy",
      error: error instanceof Error ? error.message : String(error),
    });
  }
};
