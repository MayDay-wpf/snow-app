import * as ReactNamespace from "react";

import type { Locale } from "../../shared/locale";
import {
  collectMetadata,
  describeMetadataDomains,
  subscribeMetadata,
  type MetadataCollectOptions,
  type MetadataDomainSummary,
  type MetadataSubscription,
} from "./metadata";
import { createPluginAiApi, type PluginAiApi } from "./pluginAi";
import { pluginStore } from "./pluginStore";
import type { MetadataResponse, PluginView } from "./types";
import { describeWriteDomains, executeWrite, WRITE_ACTION_IDS } from "./writes";
import type {
  PluginWriteDomainSummary,
  PluginWriteResponse,
} from "./writes/types";

export type {
  PluginChatInputAction,
  PluginChatInputActionContext,
  PluginChatInputActionResult,
} from "./pluginChatInputAction";

type TranslationValues = Record<string, string | number>;

type TranslateOptions = {
  defaultValue?: string;
  values?: TranslationValues;
};

export type PluginMetadataApi = {
  get: (
    domain: string | string[],
    options?: MetadataCollectOptions,
  ) => Promise<MetadataResponse>;
  subscribe: (
    domain: string,
    listener: (response: MetadataResponse) => void,
    options?: MetadataCollectOptions & { intervalMs?: number },
  ) => Promise<MetadataSubscription>;
  domains: () => MetadataDomainSummary[];
};

export type PluginStorageApi = {
  get: (key: string) => Promise<string | null>;
  set: (key: string, value: string) => Promise<void>;
  remove: (key: string) => Promise<void>;
  all: () => Promise<Record<string, string>>;
  getJson: <T>(key: string, fallback: T) => Promise<T>;
  setJson: (key: string, value: unknown) => Promise<void>;
  reload: () => Promise<void>;
};

export type PluginNetRequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  /** text（默认）在宿主侧按 UTF-8 解码；arraybuffer 只回传原始字节的 base64 */
  responseType?: "text" | "arraybuffer";
};

export type PluginNetResponse = {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  body: string;
  /** responseType 为 arraybuffer 时返回，body 为空串 */
  bodyBase64?: string;
  url: string;
  error: string | null;
};

export type PluginNetApi = {
  fetch: (
    url: string,
    options?: PluginNetRequestOptions,
  ) => Promise<PluginNetResponse>;
};

export type PluginWriteApi = {
  run: (
    actionId: string,
    params?: Record<string, unknown>,
  ) => Promise<PluginWriteResponse>;
  domains: () => PluginWriteDomainSummary[];
} & Record<string, unknown>;

/** OAuth 登录会话上下文（仅自定义登录面板注入）。 */
export type PluginOAuthSession = {
  sessionId: string;
  providerId: string;
  flow: string;
  authUrl: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  codeVerifier: string;
  userCode: string;
  instructions: string;
  manualMode: boolean;
  pluginSession?: unknown;
};

export type PluginOAuthStatus = {
  provider: string;
  /** pending | success | error | cancelled */
  status: string;
  error?: string;
  profileName?: string;
  displayName?: string;
  email?: string;
  planType?: string;
  availableModels?: string[];
  authUrl?: string;
  manualMode?: boolean;
  flow?: string;
  userCode?: string;
  instructions?: string;
};

/** OAuth 自定义登录面板 API：宿主会话操作与自行提交令牌。 */
export type PluginOAuthLoginApi = {
  session: PluginOAuthSession;
  status: () => Promise<PluginOAuthStatus | null>;
  submitCallback: (callbackUrl: string) => Promise<PluginOAuthStatus>;
  submitTokens: (tokens: Record<string, unknown>) => Promise<PluginOAuthStatus>;
  openBrowser: (url?: string) => void;
  cancel: () => Promise<boolean>;
  onStatus: (listener: (status: PluginOAuthStatus) => void) => () => void;
};

export type PluginRuntimeApi = {
  id: string;
  version: string;
  name: string;
  installPath: string;
  locale: Locale;
  t: (key: string, options?: TranslateOptions) => string;
  metadata: PluginMetadataApi;
  write: PluginWriteApi;
  storage: PluginStorageApi;
  ai: PluginAiApi;
  net: PluginNetApi;
  /** 自定义 OAuth 登录面板上下文；普通面板为 undefined。 */
  oauth?: PluginOAuthLoginApi;
  assets: { resolve: (relativePath: string) => Promise<string | null> };
  ui: {
    messageFooterVersion: 1;
    rendererHookVersion?: 1;
    React: typeof ReactNamespace;
    icon: (name: string) => unknown;
  };
  log: (...args: unknown[]) => void;
};

const interpolate = (template: string, values?: TranslationValues): string => {
  if (!values) {
    return template;
  }
  return template.replace(/{{\s*(\w+)\s*}}/g, (match, key: string) => {
    const value = values[key];
    return value === undefined ? match : String(value);
  });
};

const createWriteApi = (plugin: PluginView, locale: Locale): PluginWriteApi => {
  const run = (
    actionId: string,
    params?: Record<string, unknown>,
  ): Promise<PluginWriteResponse> =>
    executeWrite({ plugin, locale, actionId, params: params ?? {} });
  const api: Record<string, unknown> = {
    run,
    domains: () => describeWriteDomains(plugin, locale),
  };
  for (const actionId of WRITE_ACTION_IDS) {
    const separator = actionId.indexOf(".");
    const domain = actionId.slice(0, separator);
    const action = actionId.slice(separator + 1);
    if (!domain || !action) {
      continue;
    }
    const domainApi = (api[domain] ?? {}) as Record<string, unknown>;
    domainApi[action] = (params?: Record<string, unknown>) =>
      run(actionId, params);
    api[domain] = domainApi;
  }
  return api as PluginWriteApi;
};

export const createPluginApi = async (params: {
  plugin: PluginView;
  locale: Locale;
  messages: Record<string, string>;
  icons: Record<string, unknown>;
  /** Actions must not silently run with defaults when current preferences cannot load. */
  requireFreshStorage?: boolean;
  /** OAuth 登录面板会话上下文（仅登录弹窗注入）。 */
  oauth?: PluginOAuthLoginApi;
}): Promise<PluginRuntimeApi> => {
  const { plugin, locale, messages, icons } = params;
  const storageCache = new Map<string, string>();

  const storage: PluginStorageApi = {
    get: async (key) => storageCache.get(key) ?? null,
    set: async (key, value) => {
      await window.snow.setPluginValue(plugin.pluginId, key, value);
      storageCache.set(key, value);
      pluginStore.notifyStorageChanged();
    },
    remove: async (key) => {
      await window.snow.deletePluginValue(plugin.pluginId, key);
      storageCache.delete(key);
      pluginStore.notifyStorageChanged();
    },
    all: async () => Object.fromEntries(storageCache),
    getJson: async <T>(key: string, fallback: T): Promise<T> => {
      const raw = storageCache.get(key);
      if (!raw) {
        return fallback;
      }
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    },
    setJson: async (key, value) => {
      await storage.set(key, JSON.stringify(value ?? null));
    },
    reload: async () => {
      const values = await window.snow.getPluginValues(plugin.pluginId);
      storageCache.clear();
      for (const entry of values) {
        storageCache.set(entry.key, entry.value);
      }
    },
  };

  try {
    const values = await window.snow.getPluginValues(plugin.pluginId);
    for (const entry of values) {
      storageCache.set(entry.key, entry.value);
    }
  } catch (error) {
    if (params.requireFreshStorage) {
      throw new Error("Cannot load current plugin preferences");
    }
    console.warn(`Failed to load plugin storage for ${plugin.pluginId}`, error);
  }

  return {
    id: plugin.pluginId,
    version: plugin.version,
    name: plugin.name[locale] ?? plugin.name.default ?? plugin.pluginId,
    installPath: plugin.installPath,
    locale,
    t: (key, options) => {
      const template =
        messages[key] ?? options?.defaultValue ?? plugin.name[key] ?? key;
      return interpolate(template, options?.values);
    },
    metadata: {
      get: (domain, options) =>
        collectMetadata(
          plugin,
          locale,
          Array.isArray(domain) ? domain : [domain],
          options ?? {},
        ),
      subscribe: (domain, listener, options) =>
        subscribeMetadata(plugin, locale, domain, listener, options ?? {}),
      domains: () => describeMetadataDomains(plugin),
    },
    ai: await createPluginAiApi(plugin),
    write: createWriteApi(plugin, locale),
    storage,
    assets: {
      resolve: (relativePath) =>
        window.snow.readPluginAsset(plugin.pluginId, relativePath),
    },
    net: {
      fetch: (url, options) =>
        window.snow.requestPluginHttp({ ...(options ?? {}), url }),
    },
    ...(params.oauth ? { oauth: params.oauth } : {}),
    ui: {
      messageFooterVersion: 1,
      rendererHookVersion: 1,
      React: ReactNamespace,
      icon: (name) => icons[name] ?? null,
    },
    log: (...args) => {
      console.log(`[plugin:${plugin.pluginId}]`, ...args);
    },
  };
};
