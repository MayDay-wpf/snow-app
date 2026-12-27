import net from "node:net";
import tls from "node:tls";
import { native } from "../native/nativeBridge";
import {
  normalizeSshProxySelection,
  type SshProxySelection,
} from "../../shared/sshProxySettings";

const PROXY_BROWSER_SETTING_CODE = "proxy_browser_settings";
const PROXY_CONNECT_TIMEOUT_MS = 15_000;
const PROXY_HEADER_MAX_BYTES = 16 * 1024;

export type SshProxyProtocol = "http" | "https" | "socks5";

export type SshProxyConfig = {
  protocol: SshProxyProtocol;
  host: string;
  port: number;
  username: string;
  password: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (raw: string | null): unknown => {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

const normalizeProtocol = (value: unknown): SshProxyProtocol => {
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  return text === "https" || text === "socks5" ? text : "http";
};

const sanitizeHost = (value: unknown): string => {
  if (typeof value !== "string") {
    return "";
  }
  return (
    value
      .trim()
      .replace(/^(https?|socks5):\/\//i, "")
      .replace(/^.*@/, "")
      .split("/")[0]
      ?.trim()
      .replace(/^\[|\]$/g, "") ?? ""
  );
};

const toPort = (value: unknown): number => {
  const port = typeof value === "number" ? value : Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 0;
};

const toProxyConfig = (value: unknown): SshProxyConfig | null => {
  if (!isRecord(value)) {
    return null;
  }
  const host = sanitizeHost(value.host);
  const port = toPort(value.port);
  if (!host || port === 0) {
    return null;
  }
  const username = typeof value.username === "string" ? value.username.trim() : "";
  const requiresAuth =
    value.requiresAuth === true ||
    (value.requiresAuth === undefined && username.length > 0);
  return {
    protocol: normalizeProtocol(value.protocol),
    host,
    port,
    username: requiresAuth ? username : "",
    password:
      requiresAuth && typeof value.password === "string" ? value.password : "",
  };
};

/** 解析连接级代理选择：指定代理优先，其次跟随系统启用代理。 */
export const resolveSshProxyConfig = async (
  selection?: SshProxySelection | null,
): Promise<SshProxyConfig | null> => {
  try {
    const normalized = normalizeSshProxySelection(selection);
    if (normalized?.mode === "direct") {
      return null;
    }
    const settingsRaw = await native.getSystemSettingValue(
      PROXY_BROWSER_SETTING_CODE,
    );
    const settings = parseJson(settingsRaw);
    if (!isRecord(settings)) {
      return null;
    }
    const profiles = Array.isArray(settings.proxies) ? settings.proxies : [];
    if (normalized?.mode === "proxy" && normalized.proxyId) {
      const bound = profiles.find(
        (profile) => isRecord(profile) && profile.id === normalized.proxyId,
      );
      const config = toProxyConfig(bound);
      if (config) {
        return config;
      }
      if (normalized.proxyId === "proxy-default") {
        const legacy = toProxyConfig(settings);
        if (legacy) {
          return legacy;
        }
      }
    }
    if (settings.enabled !== true) {
      return null;
    }
    const active =
      profiles.find((profile) => isRecord(profile) && profile.enabled === true) ??
      settings;
    return toProxyConfig(active);
  } catch {
    return null;
  }
};

const isPrivateHost = (host: string): boolean => {
  if (host === "localhost" || host.endsWith(".localhost")) {
    return true;
  }
  if (net.isIPv4(host)) {
    const [first, second] = host.split(".").map(Number);
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168) ||
      (first === 169 && second === 254) ||
      (first === 100 && second >= 64 && second <= 127)
    );
  }
  if (net.isIPv6(host)) {
    return (
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      /^fe[89ab]/.test(host)
    );
  }
  return false;
};

const matchesNoProxyEnv = (host: string): boolean => {
  const raw = process.env.NO_PROXY ?? process.env.no_proxy ?? "";
  return raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase().replace(/^\./, ""))
    .filter(Boolean)
    .some(
      (entry) =>
        entry === "*" || host === entry || host.endsWith(`.${entry}`),
    );
};

/** 回环与内网地址直连，与 Rust 侧代理的 no_proxy 默认规则保持一致。 */
export const shouldBypassSshProxy = (host: string): boolean => {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!normalized) {
    return true;
  }
  return isPrivateHost(normalized) || matchesNoProxyEnv(normalized);
};

const formatAuthority = (host: string, port: number): string => {
  const normalized = host.replace(/^\[|\]$/g, "");
  return `${normalized.includes(":") ? `[${normalized}]` : normalized}:${port}`;
};

const connectProxySocket = (
  host: string,
  port: number,
  useTls: boolean,
  signal?: AbortSignal,
): Promise<net.Socket> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Proxy connection cancelled"));
      return;
    }
    let settled = false;
    const socket = useTls
      ? tls.connect({
          host,
          port,
          servername: net.isIP(host) ? undefined : host,
        })
      : net.connect({ host, port });
    const cleanup = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.removeListener("connect", onConnect);
      socket.removeListener("secureConnect", onConnect);
      socket.removeListener("error", onError);
      socket.removeListener("close", onClose);
    };
    const finish = (error?: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error) {
        socket.destroy();
        reject(error);
        return;
      }
      resolve(socket);
    };
    const onConnect = (): void => finish();
    const onError = (error: Error): void => finish(error);
    const onClose = (): void => finish(new Error("Proxy connection closed"));
    const onAbort = (): void => finish(new Error("Proxy connection cancelled"));
    const timer = setTimeout(
      () => finish(new Error("Proxy connection timed out")),
      PROXY_CONNECT_TIMEOUT_MS,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    socket.once(useTls ? "secureConnect" : "connect", onConnect);
    socket.once("error", onError);
    socket.once("close", onClose);
  });

type PendingRead =
  | {
      size: number;
      resolve: (data: Buffer) => void;
      reject: (error: Error) => void;
    }
  | {
      delimiter: Buffer;
      maxBytes: number;
      resolve: (data: Buffer) => void;
      reject: (error: Error) => void;
    };

class SocketReader {
  private buffer: Buffer = Buffer.alloc(0);
  private pending: PendingRead | null = null;
  private failure: Error | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on("data", this.handleData);
    socket.once("error", this.handleError);
    socket.once("close", this.handleClose);
  }

  private handleData = (chunk: Buffer): void => {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.flush();
  };

  private handleError = (error: Error): void => {
    this.fail(error);
  };

  private handleClose = (): void => {
    this.fail(new Error("Proxy connection closed"));
  };

  private fail(error: Error): void {
    if (this.failure) {
      return;
    }
    this.failure = error;
    const pending = this.pending;
    this.pending = null;
    pending?.reject(error);
  }

  private flush(): void {
    const pending = this.pending;
    if (!pending) {
      return;
    }
    if ("size" in pending) {
      if (this.buffer.length < pending.size) {
        return;
      }
      const data = this.buffer.subarray(0, pending.size);
      this.buffer = this.buffer.subarray(pending.size);
      this.pending = null;
      pending.resolve(data);
      return;
    }
    const index = this.buffer.indexOf(pending.delimiter);
    if (index < 0) {
      if (this.buffer.length > pending.maxBytes) {
        this.pending = null;
        pending.reject(new Error("Proxy response header too large"));
      }
      return;
    }
    const end = index + pending.delimiter.length;
    const data = this.buffer.subarray(0, end);
    this.buffer = this.buffer.subarray(end);
    this.pending = null;
    pending.resolve(data);
  }

  read(size: number): Promise<Buffer> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    return new Promise((resolve, reject) => {
      this.pending = { size, resolve, reject };
      this.flush();
    });
  }

  readUntil(delimiter: Buffer, maxBytes: number): Promise<Buffer> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    return new Promise((resolve, reject) => {
      this.pending = { delimiter, maxBytes, resolve, reject };
      this.flush();
    });
  }

  detach(): Buffer {
    this.socket.removeListener("data", this.handleData);
    this.socket.removeListener("error", this.handleError);
    this.socket.removeListener("close", this.handleClose);
    const remaining = this.buffer;
    this.buffer = Buffer.alloc(0);
    return remaining;
  }
}

const finalizeTunnel = (socket: net.Socket, reader: SocketReader): net.Socket => {
  const remaining = reader.detach();
  socket.pause();
  if (remaining.length > 0) {
    try {
      socket.unshift(remaining);
    } catch {
      // The socket may have ended before the tunnel was handed over.
    }
  }
  return socket;
};

const withTunnelGuard = <T>(
  socket: net.Socket,
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> => {
  if (signal?.aborted) {
    socket.destroy();
    return Promise.reject(new Error("Proxy connection cancelled"));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: T): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (error) {
        socket.destroy();
        reject(error);
        return;
      }
      resolve(value as T);
    };
    const onAbort = (): void => finish(new Error("Proxy connection cancelled"));
    const timer = setTimeout(
      () => finish(new Error("Proxy handshake timed out")),
      PROXY_CONNECT_TIMEOUT_MS,
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    run().then(
      (value) => finish(null, value),
      (error) =>
        finish(error instanceof Error ? error : new Error(String(error))),
    );
  });
};

const openHttpTunnel = async (
  proxy: SshProxyConfig,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> => {
  const socket = await connectProxySocket(
    proxy.host,
    proxy.port,
    proxy.protocol === "https",
    signal,
  );
  const reader = new SocketReader(socket);
  try {
    return await withTunnelGuard(socket, signal, async () => {
      const authority = formatAuthority(targetHost, targetPort);
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        "Proxy-Connection: Keep-Alive",
      ];
      if (proxy.username) {
        const credentials = Buffer.from(
          `${proxy.username}:${proxy.password}`,
          "utf-8",
        ).toString("base64");
        lines.push(`Proxy-Authorization: Basic ${credentials}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      const header = await reader.readUntil(
        Buffer.from("\r\n\r\n"),
        PROXY_HEADER_MAX_BYTES,
      );
      const statusLine = header.toString("utf-8").split("\r\n", 1)[0] ?? "";
      const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(statusLine);
      const status = match ? Number(match[1]) : 0;
      if (status < 200 || status >= 300) {
        throw new Error(
          `Proxy CONNECT failed with status ${status || "unknown"}`,
        );
      }
      return finalizeTunnel(socket, reader);
    });
  } catch (error) {
    reader.detach();
    socket.destroy();
    throw error;
  }
};

const ipv6ToBytes = (address: string): Buffer => {
  const [head, tail] = address.split("::");
  const headParts = head ? head.split(":") : [];
  const tailParts = tail ? tail.split(":") : [];
  const missing = Math.max(0, 8 - headParts.length - tailParts.length);
  const parts = [
    ...headParts,
    ...Array.from({ length: missing }, () => "0"),
    ...tailParts,
  ];
  const bytes = Buffer.alloc(16);
  parts.slice(0, 8).forEach((part, index) => {
    bytes.writeUInt16BE(Number.parseInt(part || "0", 16), index * 2);
  });
  return bytes;
};

const encodeSocks5Address = (host: string): Buffer => {
  const normalized = host.replace(/^\[|\]$/g, "");
  if (net.isIPv4(normalized)) {
    return Buffer.from([
      0x01,
      ...normalized.split(".").map((part) => Number(part)),
    ]);
  }
  if (net.isIPv6(normalized)) {
    return Buffer.concat([Buffer.from([0x04]), ipv6ToBytes(normalized)]);
  }
  const name = Buffer.from(normalized, "utf-8");
  if (name.length > 255) {
    throw new Error("SOCKS5 target host is too long");
  }
  return Buffer.concat([Buffer.from([0x03, name.length]), name]);
};

const openSocks5Tunnel = async (
  proxy: SshProxyConfig,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> => {
  const socket = await connectProxySocket(
    proxy.host,
    proxy.port,
    false,
    signal,
  );
  const reader = new SocketReader(socket);
  try {
    return await withTunnelGuard(socket, signal, async () => {
      const hasAuth = proxy.username.length > 0;
      const methods = hasAuth ? [0x00, 0x02] : [0x00];
      socket.write(Buffer.from([0x05, methods.length, ...methods]));
      const greeting = await reader.read(2);
      if (greeting[0] !== 0x05) {
        throw new Error("Invalid SOCKS5 proxy response");
      }
      const method = greeting[1];
      if (method === 0x02) {
        const username = Buffer.from(proxy.username, "utf-8");
        const password = Buffer.from(proxy.password, "utf-8");
        if (username.length > 255 || password.length > 255) {
          throw new Error("SOCKS5 credentials are too long");
        }
        socket.write(
          Buffer.concat([
            Buffer.from([0x01, username.length]),
            username,
            Buffer.from([password.length]),
            password,
          ]),
        );
        const authReply = await reader.read(2);
        if (authReply[0] !== 0x01 || authReply[1] !== 0x00) {
          throw new Error("SOCKS5 proxy authentication failed");
        }
      } else if (method !== 0x00) {
        throw new Error("SOCKS5 proxy rejected the authentication methods");
      }

      const address = encodeSocks5Address(targetHost);
      const portBuffer = Buffer.alloc(2);
      portBuffer.writeUInt16BE(targetPort, 0);
      socket.write(
        Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, portBuffer]),
      );
      const replyHeader = await reader.read(4);
      if (replyHeader[0] !== 0x05) {
        throw new Error("Invalid SOCKS5 proxy response");
      }
      if (replyHeader[1] !== 0x00) {
        throw new Error(
          `SOCKS5 proxy CONNECT failed with code ${replyHeader[1]}`,
        );
      }
      const addressType = replyHeader[3];
      let addressLength: number;
      if (addressType === 0x01) {
        addressLength = 4;
      } else if (addressType === 0x04) {
        addressLength = 16;
      } else if (addressType === 0x03) {
        const lengthByte = await reader.read(1);
        addressLength = lengthByte[0];
      } else {
        throw new Error("SOCKS5 proxy returned an unsupported address type");
      }
      await reader.read(addressLength + 2);
      return finalizeTunnel(socket, reader);
    });
  } catch (error) {
    reader.detach();
    socket.destroy();
    throw error;
  }
};

/** 通过代理建立到目标主机的原始 TCP 隧道，返回的 socket 可直接交给 ssh2。 */
export const openSshProxyTunnel = (
  proxy: SshProxyConfig,
  targetHost: string,
  targetPort: number,
  options?: { signal?: AbortSignal },
): Promise<net.Socket> => {
  if (proxy.protocol === "socks5") {
    return openSocks5Tunnel(proxy, targetHost, targetPort, options?.signal);
  }
  return openHttpTunnel(proxy, targetHost, targetPort, options?.signal);
};
