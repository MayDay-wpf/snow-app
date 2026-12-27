/** SSH 连接级代理选择（随连接凭据保存）。 */
export type SshProxyMode = "system" | "direct" | "proxy";

export type SshProxySelection = {
  mode: SshProxyMode;
  proxyId?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** 解析连接级代理选择；缺失或非法时返回 undefined（跟随系统）。 */
export const normalizeSshProxySelection = (
  value: unknown,
): SshProxySelection | undefined => {
  if (!isRecord(value)) {
    return undefined;
  }
  const mode =
    value.mode === "direct" || value.mode === "proxy" ? value.mode : "system";
  const proxyId =
    typeof value.proxyId === "string" ? value.proxyId.trim() : "";
  if (mode === "proxy" && proxyId) {
    return { mode: "proxy", proxyId };
  }
  if (mode === "direct") {
    return { mode: "direct" };
  }
  return undefined;
};
