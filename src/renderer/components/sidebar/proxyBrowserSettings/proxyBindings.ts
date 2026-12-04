/** 配置级代理绑定：存于系统设置 proxy_bindings。
 *
 * 结构：{ "api": { "<profileName>": "<proxyId>" }, "imagegen": {...}, ... }
 * 空值表示跟随系统启用代理。
 */

export const PROXY_BINDINGS_SETTING_NAME = "Proxy bindings";
export const PROXY_BINDINGS_SETTING_CODE = "proxy_bindings";

export type ProxyBindingKind =
  "api" | "imagegen" | "embedding" | "reranking" | "decision";

export type ProxyBindings = Partial<
  Record<ProxyBindingKind, Record<string, string>>
>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const readProxyBindings = (raw: string | null): ProxyBindings => {
  if (!raw) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) {
      return {};
    }
    const result: ProxyBindings = {};
    for (const kind of [
      "api",
      "imagegen",
      "embedding",
      "reranking",
      "decision",
    ] as const) {
      const group = parsed[kind];
      if (!isRecord(group)) {
        continue;
      }
      const entries: Record<string, string> = {};
      for (const [key, value] of Object.entries(group)) {
        if (typeof value === "string" && value.trim()) {
          entries[key] = value.trim();
        }
      }
      if (Object.keys(entries).length > 0) {
        result[kind] = entries;
      }
    }
    return result;
  } catch {
    return {};
  }
};

export const getProxyBinding = (
  bindings: ProxyBindings,
  kind: ProxyBindingKind,
  id: string,
): string => bindings[kind]?.[id] ?? "";

/** 读取某个配置当前的代理绑定（空字符串 = 跟随系统）。 */
export const readProxyBindingValue = async (
  kind: ProxyBindingKind,
  id: string,
): Promise<string> => {
  if (!id.trim()) {
    return "";
  }
  const raw = await window.snow.getSystemSettingValue(
    PROXY_BINDINGS_SETTING_CODE,
  );
  return getProxyBinding(readProxyBindings(raw), kind, id);
};

/**
 * 写入 / 清除某个配置的代理绑定。
 *
 * previousId 用于配置重命名：旧键一并移除。
 */
export const writeProxyBinding = async (
  kind: ProxyBindingKind,
  id: string,
  proxyId: string,
  previousId?: string,
): Promise<void> => {
  const target = id.trim();
  if (!target) {
    return;
  }
  const raw = await window.snow.getSystemSettingValue(
    PROXY_BINDINGS_SETTING_CODE,
  );
  const bindings = readProxyBindings(raw);
  const group = { ...(bindings[kind] ?? {}) };
  const previous = previousId?.trim() ?? "";
  if (previous && previous !== target) {
    delete group[previous];
  }
  const nextProxyId = proxyId.trim();
  if (nextProxyId) {
    group[target] = nextProxyId;
  } else {
    delete group[target];
  }

  const next: ProxyBindings = { ...bindings };
  if (Object.keys(group).length > 0) {
    next[kind] = group;
  } else {
    delete next[kind];
  }

  await window.snow.setSystemSetting(
    PROXY_BINDINGS_SETTING_NAME,
    PROXY_BINDINGS_SETTING_CODE,
    JSON.stringify(next),
  );
};
