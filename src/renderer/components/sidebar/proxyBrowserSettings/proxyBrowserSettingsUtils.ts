import type {
  ProxyBrowserSettings,
  ProxyProfile,
  ProxyProtocol,
} from "../../../../preload";
import {
  DEFAULT_BROWSER_DEBUG_PORT,
  DEFAULT_PROXY_BROWSER_SETTINGS,
  DEFAULT_PROXY_HOST,
  DEFAULT_PROXY_PORT,
} from "./proxyBrowserSettingsConstants";
import type { ProxyBrowserSettingsForm, ProxyProfileForm } from "./types";

/** 清理主机输入：去掉协议前缀、路径与认证片段，空值回退本机。 */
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

export const parsePort = (value: string, fallback: number): number => {
  const port = Number.parseInt(value, 10);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
};

export const normalizeProxyProtocol = (value: unknown): ProxyProtocol => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text === "https" || text === "socks5" ? text : "http";
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const toText = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

const toBoolean = (value: unknown, fallback: boolean): boolean =>
  typeof value === "boolean" ? value : fallback;

const toTextArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    : [];

const createProfileId = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `proxy-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/** 解析单条代理：缺省字段回退默认值，密码仅在启用认证时保留。 */
const toProxyProfile = (value: unknown, index: number): ProxyProfile | null => {
  if (!isRecord(value)) {
    return null;
  }
  const username = toText(value.username).trim();
  const requiresAuth = toBoolean(value.requiresAuth, username.length > 0);
  return {
    id: toText(value.id).trim() || `proxy-${index + 1}`,
    name: toText(value.name).trim() || `代理 ${index + 1}`,
    protocol: normalizeProxyProtocol(value.protocol),
    host: sanitizeProxyHost(toText(value.host)),
    port: parsePort(String(value.port ?? ""), DEFAULT_PROXY_PORT),
    requiresAuth,
    username: requiresAuth ? username : "",
    password: requiresAuth ? toText(value.password) : "",
    enabled: toBoolean(value.enabled, false),
  };
};

/** 兜底：同一 id 出现多次时追加序号，避免启用态互相覆盖。 */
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

/** 启用互斥：只保留第一条启用项，其余强制关闭。 */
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
  const port = parsePort(String(source.port ?? ""), DEFAULT_PROXY_PORT);
  const enabled = toBoolean(source.enabled, false);
  const host = sanitizeProxyHost(rawHost);
  const isDefaultEndpoint =
    (rawHost === "" || host === DEFAULT_PROXY_HOST) &&
    port === DEFAULT_PROXY_PORT;
  if (!enabled && isDefaultEndpoint) {
    return [];
  }
  const username = toText(source.username).trim();
  const requiresAuth = username.length > 0;
  return [
    {
      id: "proxy-default",
      name: "默认代理",
      protocol: normalizeProxyProtocol(source.protocol),
      host,
      port,
      requiresAuth,
      username: requiresAuth ? username : "",
      password: requiresAuth ? toText(source.password) : "",
      enabled,
    },
  ];
};

/** 取当前启用代理的投影（Rust / Electron 读取的顶层字段）。 */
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

export const normalizeProxyBrowserSettings = (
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
    browserDebugPort: parsePort(
      String(source.browserDebugPort ?? ""),
      DEFAULT_BROWSER_DEBUG_PORT,
    ),
    searchEngines: toSearchEngines(source),
    blockedPatterns: toTextArray(source.blockedPatterns),
  };
};

/**
 * 解析搜索引擎列表：优先新字段，回退旧版单选字段
 * （旧版本地设置与 `~/.snow/proxy-config.json` 都是 `searchEngine` 单值）。
 */
const toSearchEngines = (source: Record<string, unknown>): string[] => {
  const list = toTextArray(source.searchEngines).map((item) =>
    item.toLowerCase(),
  );
  if (list.length > 0) {
    return [...new Set(list)];
  }

  const legacy = toText(source.searchEngine).trim().toLowerCase();
  return legacy ? [legacy] : [...DEFAULT_PROXY_BROWSER_SETTINGS.searchEngines];
};

export const readProxyBrowserSettingsJson = (
  value: string | null,
): ProxyBrowserSettings => {
  if (!value) {
    return DEFAULT_PROXY_BROWSER_SETTINGS;
  }

  try {
    return normalizeProxyBrowserSettings(JSON.parse(value) as unknown);
  } catch {
    return DEFAULT_PROXY_BROWSER_SETTINGS;
  }
};

export const toProxyBrowserForm = (
  settings: ProxyBrowserSettings,
): ProxyBrowserSettingsForm => ({
  proxies: settings.proxies.map((profile) => ({
    ...profile,
    port: String(profile.port),
  })),
  browserPath: settings.browserPath,
  browserDebugPort: String(settings.browserDebugPort),
  searchEngines: [...settings.searchEngines],
  blockedPatternsText: settings.blockedPatterns.join("\n"),
});

/** 表单 → 设置：校验端口、统一启用互斥并生成顶层投影。 */
export const toProxyBrowserSettings = (
  form: ProxyBrowserSettingsForm,
): ProxyBrowserSettings => {
  const proxies = enforceSingleEnabled(
    dedupeProfileIds(
      form.proxies.map((profile, index) => ({
        id: profile.id.trim() || `proxy-${index + 1}`,
        name: profile.name.trim() || `代理 ${index + 1}`,
        protocol: normalizeProxyProtocol(profile.protocol),
        host: sanitizeProxyHost(profile.host),
        port: parsePort(profile.port, DEFAULT_PROXY_PORT),
        requiresAuth: profile.requiresAuth,
        username: profile.requiresAuth ? profile.username.trim() : "",
        password: profile.requiresAuth ? profile.password : "",
        enabled: profile.enabled,
      })),
    ),
  );
  const active = proxies.find((profile) => profile.enabled);

  return {
    ...projectActiveProxy(proxies),
    proxies,
    activeProxyId: active?.id ?? "",
    browserPath: form.browserPath.trim(),
    browserDebugPort: parsePort(
      form.browserDebugPort,
      DEFAULT_BROWSER_DEBUG_PORT,
    ),
    searchEngines:
      form.searchEngines.length > 0
        ? [...form.searchEngines]
        : [...DEFAULT_PROXY_BROWSER_SETTINGS.searchEngines],
    blockedPatterns: form.blockedPatternsText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0),
  };
};

/** 新建代理条目：名称由调用方按语言传入；无启用代理时默认勾选启用。 */
export const createProxyProfileForm = (
  existing: ProxyProfileForm[],
  name: string,
): ProxyProfileForm => ({
  id: createProfileId(),
  name,
  protocol: "http",
  host: DEFAULT_PROXY_HOST,
  port: String(DEFAULT_PROXY_PORT),
  requiresAuth: false,
  username: "",
  password: "",
  enabled: !existing.some((profile) => profile.enabled),
});

/** 切换某条代理的启用态；开启时自动关闭其他代理（互斥）。 */
export const setFormProfileEnabled = (
  form: ProxyBrowserSettingsForm,
  id: string,
  enabled: boolean,
): ProxyBrowserSettingsForm => ({
  ...form,
  proxies: form.proxies.map((profile) => ({
    ...profile,
    enabled: profile.id === id ? enabled : enabled ? false : profile.enabled,
  })),
});

/** 代理展示地址：协议://主机:端口（IPv6 自动补方括号）。 */
export const formatProxyEndpoint = (
  profile: Pick<ProxyProfile, "protocol" | "host"> & { port: number | string },
): string => {
  const host =
    profile.host.includes(":") && !profile.host.startsWith("[")
      ? `[${profile.host}]`
      : profile.host;
  return `${profile.protocol}://${host}:${profile.port}`;
};
