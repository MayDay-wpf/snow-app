import { existsSync } from "node:fs";
import type { NativeBridge } from "../native/types";
import { SNOW_CLI_PROXY_CONFIG_FILE } from "../snowCli/paths";
import { readJsonFile } from "../utils/jsonFile";
import { isRecord, toBoolean, toText } from "../utils/value";
import type {
  ProxyBrowserSettings,
  ProxyProfile,
  ProxyProtocol,
} from "../../preload/types/settings";

export type { ProxyBrowserSettings, ProxyProfile, ProxyProtocol };

const PROXY_BROWSER_SETTING_NAME = "Proxy and browser settings";
const PROXY_BROWSER_SETTING_CODE = "proxy_browser_settings";
export const DEFAULT_PROXY_HOST = "127.0.0.1";
export const DEFAULT_PROXY_PORT = 7890;
const DEFAULT_BROWSER_DEBUG_PORT = 9222;
/** 默认搜索引擎：设置里一个都没配时使用。 */
const DEFAULT_SEARCH_ENGINES = ["duckduckgo"];

const DEFAULT_PROXY_BROWSER_SETTINGS: ProxyBrowserSettings = {
  enabled: false,
  protocol: "http",
  host: DEFAULT_PROXY_HOST,
  port: DEFAULT_PROXY_PORT,
  username: "",
  password: "",
  proxies: [],
  activeProxyId: "",
  browserPath: "",
  browserDebugPort: DEFAULT_BROWSER_DEBUG_PORT,
  searchEngines: DEFAULT_SEARCH_ENGINES,
  blockedPatterns: [],
};

export const sanitizeProxyHost = (host: string | undefined): string => {
  if (!host) {
    return DEFAULT_PROXY_HOST;
  }
  const stripped = host
    .trim()
    .replace(/^(https?|socks5):\/\//i, "")
    .replace(/^.*@/, "");
  const authority = stripped.split("/")[0]?.trim() ?? "";
  return authority || DEFAULT_PROXY_HOST;
};

const toPort = (value: unknown, defaultValue: number): number => {
  const port = typeof value === "number" ? value : Number(value);

  return Number.isInteger(port) && port >= 1 && port <= 65535
    ? port
    : defaultValue;
};

const normalizeProtocol = (value: unknown): ProxyProtocol => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text === "https" || text === "socks5" ? text : "http";
};

const toProxyProfile = (value: unknown, index: number): ProxyProfile | null => {
  if (!isRecord(value)) {
    return null;
  }
  const username = toText(value.username).trim();
  const requiresAuth = toBoolean(value.requiresAuth, username.length > 0);
  return {
    id: toText(value.id).trim() || `proxy-${index + 1}`,
    name: toText(value.name).trim() || `Proxy ${index + 1}`,
    protocol: normalizeProtocol(value.protocol),
    host: sanitizeProxyHost(toText(value.host)),
    port: toPort(value.port, DEFAULT_PROXY_PORT),
    requiresAuth,
    username: requiresAuth ? username : "",
    password: requiresAuth ? toText(value.password) : "",
    enabled: toBoolean(value.enabled, false),
  };
};

/** 同一 id 重复时追加序号，避免启用态互相覆盖。 */
const dedupeProfileIds = (proxies: ProxyProfile[]): ProxyProfile[] => {
  const seen = new Set<string>();
  return proxies.map((profile, index) => {
    let id = profile.id || `proxy-${index + 1}`;
    let suffix = 1;
    while (seen.has(id)) {
      suffix += 1;
      id = `${profile.id || `proxy-${index + 1}`}-${suffix}`;
    }
    seen.add(id);
    return { ...profile, id };
  });
};

/** 启用互斥：只保留第一条启用项。 */
const enforceSingleEnabled = (proxies: ProxyProfile[]): ProxyProfile[] => {
  const enabledIndex = proxies.findIndex((profile) => profile.enabled);
  return proxies.map((profile, index) => ({
    ...profile,
    enabled: index === enabledIndex,
  }));
};

/** 旧版单代理数据迁移：保存过的地址 / 启用态转成第一条代理。 */
const migrateLegacyProxy = (
  source: Record<string, unknown>,
): ProxyProfile[] => {
  const rawHost = toText(source.host).trim();
  const port = toPort(source.port, DEFAULT_PROXY_PORT);
  const enabled = toBoolean(source.enabled, false);
  const host = sanitizeProxyHost(rawHost);
  if (
    !enabled &&
    (rawHost === "" || host === DEFAULT_PROXY_HOST) &&
    port === DEFAULT_PROXY_PORT
  ) {
    return [];
  }
  const username = toText(source.username).trim();
  const requiresAuth = username.length > 0;
  return [
    {
      id: "proxy-default",
      name: "默认代理",
      protocol: normalizeProtocol(source.protocol),
      host,
      port,
      requiresAuth,
      username: requiresAuth ? username : "",
      password: requiresAuth ? toText(source.password) : "",
      enabled,
    },
  ];
};

const projectActiveProxy = (
  proxies: ProxyProfile[],
): Pick<
  ProxyBrowserSettings,
  "enabled" | "protocol" | "host" | "port" | "username" | "password"
> => {
  const active = proxies.find((profile) => profile.enabled);
  return {
    enabled: active !== undefined,
    protocol: active?.protocol ?? "http",
    host: active?.host ?? DEFAULT_PROXY_HOST,
    port: active?.port ?? DEFAULT_PROXY_PORT,
    username: active?.requiresAuth ? active.username : "",
    password: active?.requiresAuth ? active.password : "",
  };
};

/**
 * 解析搜索引擎列表：优先新字段，回退旧版单选字段
 * （`~/.snow/proxy-config.json` 同步过来的仍是 `searchEngine` 单值）。
 */
const toSearchEngines = (source: Record<string, unknown>): string[] => {
  const list = Array.isArray(source.searchEngines)
    ? source.searchEngines
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0)
    : [];

  if (list.length > 0) {
    return [...new Set(list)];
  }

  const legacy = toText(source.searchEngine).trim().toLowerCase();
  return legacy ? [legacy] : [...DEFAULT_SEARCH_ENGINES];
};

const normalizeProxyBrowserSettings = (
  value: unknown,
): ProxyBrowserSettings => {
  const source = isRecord(value) ? value : {};
  const rawProxies = Array.isArray(source.proxies)
    ? source.proxies
        .map((item, index) => toProxyProfile(item, index))
        .filter((item): item is ProxyProfile => item !== null)
    : [];
  const proxies = enforceSingleEnabled(
    dedupeProfileIds(
      rawProxies.length > 0 ? rawProxies : migrateLegacyProxy(source),
    ),
  );
  const active = proxies.find((profile) => profile.enabled);

  return {
    ...projectActiveProxy(proxies),
    proxies,
    activeProxyId: active?.id ?? "",
    browserPath: toText(source.browserPath).trim(),
    browserDebugPort: toPort(
      source.browserDebugPort,
      DEFAULT_BROWSER_DEBUG_PORT,
    ),
    searchEngines: toSearchEngines(source),
    blockedPatterns: Array.isArray(source.blockedPatterns)
      ? source.blockedPatterns
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item.length > 0)
      : [],
  };
};

const persistProxyBrowserSettings = async (
  native: NativeBridge,
  settings: ProxyBrowserSettings,
): Promise<ProxyBrowserSettings> => {
  await native.setSystemSetting(
    PROXY_BROWSER_SETTING_NAME,
    PROXY_BROWSER_SETTING_CODE,
    JSON.stringify(settings),
  );

  return settings;
};

/** 读取持久化设置；解析失败时回退默认值。 */
const readPersistedSettings = (raw: string | null): ProxyBrowserSettings => {
  if (!raw) {
    return DEFAULT_PROXY_BROWSER_SETTINGS;
  }
  try {
    return normalizeProxyBrowserSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_PROXY_BROWSER_SETTINGS;
  }
};

/**
 * 同步 Snow CLI 代理配置。
 *
 * Snow CLI 仍是单代理结构：这里只把它合并成一条代理（同名 / 同地址则更新），
 * 不删除其它代理，也不清空浏览器 / 搜索设置，避免覆盖用户已有配置。
 * CLI 配置启用时切换到该代理；未启用时保留当前启用状态。
 */
export const readSnowCliProxyConfig = async (
  native: NativeBridge,
): Promise<ProxyBrowserSettings> => {
  const current = readPersistedSettings(
    await native.getSystemSettingValue(PROXY_BROWSER_SETTING_CODE),
  );

  if (!existsSync(SNOW_CLI_PROXY_CONFIG_FILE)) {
    return current;
  }

  const incomingSettings = normalizeProxyBrowserSettings(
    readJsonFile(SNOW_CLI_PROXY_CONFIG_FILE),
  );
  const incoming = incomingSettings.proxies[0];
  if (!incoming) {
    return current;
  }

  const existingIndex = current.proxies.findIndex(
    (profile) =>
      profile.id === incoming.id ||
      (profile.protocol === incoming.protocol &&
        profile.host === incoming.host &&
        profile.port === incoming.port),
  );
  const existing = existingIndex >= 0 ? current.proxies[existingIndex] : null;

  const merged: ProxyProfile = {
    id: existing?.id ?? "proxy-snow-cli",
    name: existing?.name ?? "Snow CLI",
    protocol: incoming.protocol,
    host: incoming.host,
    port: incoming.port,
    requiresAuth: incoming.requiresAuth,
    username: incoming.username,
    password: incoming.password,
    enabled: incomingSettings.enabled ? true : (existing?.enabled ?? false),
  };

  let proxies =
    existingIndex >= 0
      ? current.proxies.map((profile, index) =>
          index === existingIndex ? merged : profile,
        )
      : [...current.proxies, merged];

  if (merged.enabled) {
    proxies = proxies.map((profile) => ({
      ...profile,
      enabled: profile.id === merged.id,
    }));
  }

  const active = proxies.find((profile) => profile.enabled);
  const next: ProxyBrowserSettings = {
    ...current,
    ...projectActiveProxy(proxies),
    proxies,
    activeProxyId: active?.id ?? "",
  };

  return persistProxyBrowserSettings(native, next);
};
