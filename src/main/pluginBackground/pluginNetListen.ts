import { createHash } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";

import { snowLog } from "../../utils/snowLogger";

/**
 * 插件后台本地监听（HTTP / WebSocket）。
 * 仅允许回环地址；请求体、响应体、并发连接与超时均由宿主统一限制。
 */

const MODULE_NAME = "pluginBackground";
const MAX_LISTENERS_PER_PLUGIN = 4;
const MAX_CONCURRENT_CONNECTIONS = 32;
const MAX_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_RESPONSE_BODY_BYTES = 5 * 1024 * 1024;
const MAX_WS_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_WS_SEND_BYTES = 1024 * 1024;
const MAX_WS_SEND_BASE64_BYTES = Math.ceil(MAX_WS_SEND_BYTES / 3) * 4 + 4;
const MAX_RESPONSE_BODY_BASE64_BYTES =
  Math.ceil(MAX_RESPONSE_BODY_BYTES / 3) * 4 + 4;
const MAX_HEADER_BYTES = 16 * 1024;
const HEADERS_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;
const HANDLER_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const WS_IDLE_TIMEOUT_MS = 300_000;
const WS_CLOSE_REASON_MAX_BYTES = 123;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const LAN_HOSTS = new Set(["0.0.0.0", "::"]);

const STATUS_TEXT: Record<number, string> = {
  101: "Switching Protocols",
  200: "OK",
  204: "No Content",
  400: "Bad Request",
  404: "Not Found",
  413: "Payload Too Large",
  426: "Upgrade Required",
  500: "Internal Server Error",
  504: "Gateway Timeout",
};

export type PluginListenRequest = {
  method: string;
  url: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string;
  remoteAddress: string;
};

export type PluginListenSocket = {
  id: number;
  remoteAddress: string;
  send: (text: unknown) => boolean;
  sendBinary: (base64: unknown) => boolean;
  close: (code?: unknown, reason?: unknown) => boolean;
};

export type PluginWebSocketHandlers = {
  onOpen?: (socket: PluginListenSocket) => void;
  onMessage?: (
    socket: PluginListenSocket,
    data: string,
    binary: boolean,
  ) => void;
  onError?: (socket: PluginListenSocket, message: string) => void;
  onClose?: (socket: PluginListenSocket, code: number, reason: string) => void;
};

export type PluginListenResponse = {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  websocket?: PluginWebSocketHandlers;
};

export type PluginListenHandler = (
  request: PluginListenRequest,
) => PluginListenResponse | string | undefined | null | Promise<unknown>;

export type PluginListenServer = {
  id: number;
  host: string;
  port: number;
  url: string;
  close: () => void;
};

export type PluginListenStatus = {
  pluginId: string;
  id: number;
  host: string;
  port: number;
  url: string;
  connections: number;
  startedAt: number;
};

type WsConnection = {
  close: (code?: unknown, reason?: unknown) => boolean;
  start: () => void;
};

type ListenerRecord = {
  id: number;
  pluginId: string;
  host: string;
  port: number;
  url: string;
  startedAt: number;
  server: Server | null;
  sockets: Set<Duplex>;
  wsConnections: Set<WsConnection>;
  abortCleanup: (() => void) | null;
  closed: boolean;
};

const listeners = new Map<number, ListenerRecord>();
const pendingListeners = new Map<string, number>();
let nextListenerId = 1;
let nextSocketId = 1;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const logHandlerError = (
  pluginId: string,
  message: string,
  error: unknown,
): void => {
  snowLog.error({
    module: MODULE_NAME,
    func: pluginId,
    message,
    error: describeError(error),
  });
};

class HandlerTimeoutError extends Error {}

class RequestBodyTooLargeError extends Error {}

/** 当前所有插件监听的状态快照（插件详情页展示用）。 */
export const getPluginListenStatus = (): PluginListenStatus[] =>
  Array.from(listeners.values()).map((record) => ({
    pluginId: record.pluginId,
    id: record.id,
    host: record.host,
    port: record.port,
    url: record.url,
    connections: record.sockets.size,
    startedAt: record.startedAt,
  }));

/** 启动一个本地监听；默认仅回环地址，allowLan 为 true 时允许 0.0.0.0 / ::。 */
export const startPluginListener = (
  pluginId: string,
  rawOptions: unknown,
  signal: AbortSignal,
  portOverride: number | null = null,
  allowLan = false,
): Promise<PluginListenServer> => {
  if (!isPlainObject(rawOptions)) {
    return Promise.reject(new Error("listen() requires an options object"));
  }
  const rawHost = rawOptions.host;
  const host =
    rawHost === undefined
      ? "127.0.0.1"
      : typeof rawHost === "string"
        ? rawHost.trim()
        : "";
  if (!LOOPBACK_HOSTS.has(host)) {
    if (LAN_HOSTS.has(host)) {
      if (!allowLan) {
        return Promise.reject(
          new Error(
            "LAN access is disabled for this plugin; enable it in the plugin detail page",
          ),
        );
      }
    } else {
      return Promise.reject(
        new Error(
          "Only loopback hosts 127.0.0.1 / ::1 (or 0.0.0.0 / :: with LAN access enabled) are allowed",
        ),
      );
    }
  }
  const rawPort = rawOptions.port;
  const requestedPort = rawPort === undefined ? 0 : rawPort;
  if (
    typeof requestedPort !== "number" ||
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65535
  ) {
    return Promise.reject(
      new Error("Parameter 'port' must be an integer between 0 and 65535"),
    );
  }
  if (
    portOverride !== null &&
    (typeof portOverride !== "number" ||
      !Number.isInteger(portOverride) ||
      portOverride < 0 ||
      portOverride > 65535)
  ) {
    return Promise.reject(
      new Error(
        "Configured listen port must be an integer between 0 and 65535",
      ),
    );
  }
  const port = portOverride ?? requestedPort;
  const handler = rawOptions.handler;
  if (typeof handler !== "function") {
    return Promise.reject(new Error("Parameter 'handler' must be a function"));
  }
  if (signal.aborted) {
    return Promise.reject(new Error("Plugin background is stopped"));
  }
  let count = pendingListeners.get(pluginId) ?? 0;
  for (const record of listeners.values()) {
    if (record.pluginId === pluginId) count += 1;
  }
  if (count >= MAX_LISTENERS_PER_PLUGIN) {
    return Promise.reject(
      new Error(`At most ${MAX_LISTENERS_PER_PLUGIN} listeners per plugin`),
    );
  }
  pendingListeners.set(pluginId, (pendingListeners.get(pluginId) ?? 0) + 1);
  let slotReleased = false;
  const releaseSlot = (): void => {
    if (slotReleased) return;
    slotReleased = true;
    const current = pendingListeners.get(pluginId) ?? 0;
    if (current <= 1) pendingListeners.delete(pluginId);
    else pendingListeners.set(pluginId, current - 1);
  };

  const id = nextListenerId++;
  const record: ListenerRecord = {
    id,
    pluginId,
    host,
    port,
    url: "",
    startedAt: Date.now(),
    server: null,
    sockets: new Set(),
    wsConnections: new Set(),
    abortCleanup: null,
    closed: false,
  };
  const listenHandler = handler as PluginListenHandler;
  const server = createServer(
    {
      maxHeaderSize: MAX_HEADER_BYTES,
      headersTimeout: HEADERS_TIMEOUT_MS,
      requestTimeout: REQUEST_TIMEOUT_MS,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
    },
    (req, res) => {
      void handleHttpRequest(record, req, res, listenHandler);
    },
  );
  record.server = server;

  server.on("connection", (socket) => {
    if (record.closed || record.sockets.size >= MAX_CONCURRENT_CONNECTIONS) {
      socket.destroy();
      return;
    }
    record.sockets.add(socket);
    socket.once("close", () => {
      record.sockets.delete(socket);
    });
  });
  server.on("upgrade", (req, socket, head) => {
    void handleUpgrade(record, req, socket, head, listenHandler);
  });
  server.on("clientError", (_error, socket) => {
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    } else {
      socket.destroy();
    }
  });

  return new Promise<PluginListenServer>((resolve, reject) => {
    let settled = false;
    const cleanup = (): void => {
      server.removeListener("error", onError);
      server.removeListener("listening", onListening);
      signal.removeEventListener("abort", onAbort);
    };
    const onError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseSlot();
      reject(error);
    };
    const onListening = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseSlot();
      if (signal.aborted) {
        closeListener(record);
        reject(new Error("Plugin background is stopped"));
        return;
      }
      const address = server.address();
      const actualPort =
        address && typeof address === "object" ? address.port : port;
      const url =
        host === "::1" || host === "::"
          ? `http://[${host}]:${actualPort}`
          : `http://${host}:${actualPort}`;
      record.port = actualPort;
      record.url = url;
      listeners.set(id, record);
      server.on("error", (error) => {
        logHandlerError(pluginId, "Listener error", error);
      });
      const onAbortAfterListen = (): void => closeListener(record);
      signal.addEventListener("abort", onAbortAfterListen, { once: true });
      record.abortCleanup = () =>
        signal.removeEventListener("abort", onAbortAfterListen);
      resolve({
        id,
        host,
        port: actualPort,
        url,
        close: () => closeListener(record),
      });
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      releaseSlot();
      try {
        server.close();
      } catch {
        // 监听尚未完成时，等 listening 后再关闭
        server.once("error", () => {});
        server.once("listening", () => {
          try {
            server.close();
          } catch {
            // 忽略关闭异常
          }
        });
      }
      reject(new Error("Plugin background is stopped"));
    };
    server.once("error", onError);
    server.once("listening", onListening);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    try {
      server.listen({ host, port, exclusive: true });
    } catch (error) {
      settled = true;
      cleanup();
      releaseSlot();
      reject(error);
    }
  });
};

const closeListener = (record: ListenerRecord): void => {
  if (record.closed) return;
  record.closed = true;
  listeners.delete(record.id);
  record.abortCleanup?.();
  record.abortCleanup = null;
  for (const connection of record.wsConnections) {
    connection.close(1001, "Listener closed");
  }
  record.wsConnections.clear();
  for (const socket of record.sockets) {
    if (!socket.destroyed) socket.end();
  }
  try {
    record.server?.close();
  } catch {
    // 忽略关闭异常
  }
  // 给关闭帧与响应留出发送时间，随后强制清理残留连接。
  const timer = setTimeout(() => {
    for (const socket of record.sockets) {
      if (!socket.destroyed) socket.destroy();
    }
    record.sockets.clear();
    try {
      record.server?.closeAllConnections?.();
    } catch {
      // 忽略关闭异常
    }
  }, 200);
  timer.unref?.();
};

const handleHttpRequest = async (
  record: ListenerRecord,
  req: IncomingMessage,
  res: ServerResponse,
  handler: PluginListenHandler,
): Promise<void> => {
  if (record.closed) {
    res.destroy();
    return;
  }
  res.on("error", () => {
    // 客户端中断时忽略响应流错误
  });
  try {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (Number.isFinite(declared) && declared > MAX_REQUEST_BODY_BYTES) {
      sendJsonError(res, 413, "Request body exceeds 1 MiB");
      req.resume();
      return;
    }
    let body: Buffer;
    try {
      body = await readRequestBody(req);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        sendJsonError(res, 413, describeError(error));
        req.resume();
      } else {
        sendJsonError(res, 400, describeError(error));
      }
      return;
    }
    const request = buildRequest(req, body);
    const result = await invokeHandler(handler, request);
    if (isPlainObject(result) && result.websocket !== undefined) {
      sendJsonError(res, 400, "WebSocket upgrade required");
      return;
    }
    writeHttpResponse(res, req.method === "HEAD", result);
  } catch (error) {
    if (error instanceof HandlerTimeoutError) {
      sendJsonError(res, 504, describeError(error));
    } else {
      logHandlerError(record.pluginId, "HTTP handler failed", error);
      sendJsonError(res, 500, describeError(error));
    }
  }
};

const handleUpgrade = async (
  record: ListenerRecord,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handler: PluginListenHandler,
): Promise<void> => {
  if (record.closed || socket.destroyed) {
    socket.destroy();
    return;
  }
  socket.on("error", () => {
    if (!socket.destroyed) socket.destroy();
  });
  const upgrade = String(req.headers.upgrade ?? "").toLowerCase();
  const key = req.headers["sec-websocket-key"];
  if (upgrade !== "websocket" || typeof key !== "string" || !key.trim()) {
    writeRawResponse(
      socket,
      400,
      "Bad Request",
      { "content-type": "text/plain; charset=utf-8" },
      "WebSocket upgrade required",
    );
    return;
  }
  try {
    const request = buildRequest(req, Buffer.alloc(0));
    const result = await invokeHandler(handler, request);
    if (record.closed || socket.destroyed) return;
    if (isPlainObject(result) && result.websocket !== undefined) {
      if (!isPlainObject(result.websocket)) {
        writeRawResponse(
          socket,
          400,
          "Bad Request",
          { "content-type": "text/plain; charset=utf-8" },
          "Invalid WebSocket handlers",
        );
        return;
      }
      const handlers = normalizeWsHandlers(result.websocket);
      const accept = createHash("sha1")
        .update(`${key.trim()}${WS_GUID}`)
        .digest("base64");
      if (socket.destroyed) return;
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      const connection = createWsConnection(record, socket, head, handlers);
      record.wsConnections.add(connection);
      connection.start();
      return;
    }
    const normalized = normalizeResponse(result);
    writeRawResponse(
      socket,
      normalized.status,
      STATUS_TEXT[normalized.status] ?? "OK",
      normalized.headers,
      normalized.body,
    );
  } catch (error) {
    const status = error instanceof HandlerTimeoutError ? 504 : 500;
    if (!(error instanceof HandlerTimeoutError)) {
      logHandlerError(
        record.pluginId,
        "WebSocket upgrade handler failed",
        error,
      );
    }
    writeRawResponse(
      socket,
      status,
      STATUS_TEXT[status] ?? "Error",
      { "content-type": "text/plain; charset=utf-8" },
      describeError(error),
    );
  }
};

const readRequestBody = (req: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve(Buffer.concat(chunks));
    };
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        finish(new RequestBodyTooLargeError("Request body exceeds 1 MiB"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish(null));
    req.on("error", (error) => finish(error));
    req.on("aborted", () => finish(new Error("Request aborted")));
  });

const buildRequest = (
  req: IncomingMessage,
  body: Buffer,
): PluginListenRequest => {
  const rawUrl = req.url ?? "/";
  let path = rawUrl;
  const query: Record<string, string> = {};
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    path = parsed.pathname;
    for (const [key, value] of parsed.searchParams) {
      if (!(key in query)) query[key] = value;
    }
  } catch {
    // 保留原始 url 作为 path
  }
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    headers[key.toLowerCase()] = Array.isArray(value)
      ? value.join(", ")
      : value;
  }
  return {
    method: (req.method ?? "GET").toUpperCase(),
    url: rawUrl,
    path,
    query,
    headers,
    body: body.toString("utf8"),
    remoteAddress: req.socket.remoteAddress ?? "",
  };
};

const invokeHandler = async (
  handler: PluginListenHandler,
  request: PluginListenRequest,
): Promise<unknown> => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new HandlerTimeoutError("Handler timed out after 30 seconds"));
    }, HANDLER_TIMEOUT_MS);
  });
  try {
    return await Promise.race([
      Promise.resolve().then(() => handler(request)),
      timeout,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

type NormalizedResponse = {
  status: number;
  headers: Record<string, string>;
  body: Buffer | null;
};

const normalizeResponse = (result: unknown): NormalizedResponse => {
  if (result === undefined || result === null) {
    return { status: 204, headers: {}, body: null };
  }
  if (typeof result === "string") {
    if (Buffer.byteLength(result, "utf8") > MAX_RESPONSE_BODY_BYTES) {
      throw new Error("Response body exceeds 5 MiB");
    }
    return { status: 200, headers: {}, body: Buffer.from(result, "utf8") };
  }
  if (!isPlainObject(result)) {
    throw new Error("Handler must return an object or string");
  }
  const status =
    typeof result.status === "number" &&
    Number.isInteger(result.status) &&
    result.status >= 100 &&
    result.status <= 599
      ? result.status
      : 200;
  const headers: Record<string, string> = {};
  if (isPlainObject(result.headers)) {
    for (const [key, value] of Object.entries(result.headers)) {
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        headers[key] = String(value);
      }
    }
  }
  let body: Buffer | null = null;
  if (typeof result.bodyBase64 === "string") {
    if (result.bodyBase64.length > MAX_RESPONSE_BODY_BASE64_BYTES) {
      throw new Error("Response body exceeds 5 MiB");
    }
    body = Buffer.from(result.bodyBase64, "base64");
  } else if (typeof result.body === "string") {
    if (Buffer.byteLength(result.body, "utf8") > MAX_RESPONSE_BODY_BYTES) {
      throw new Error("Response body exceeds 5 MiB");
    }
    body = Buffer.from(result.body, "utf8");
  }
  if (body && body.byteLength > MAX_RESPONSE_BODY_BYTES) {
    throw new Error("Response body exceeds 5 MiB");
  }
  return { status, headers, body };
};

const writeHttpResponse = (
  res: ServerResponse,
  headOnly: boolean,
  result: unknown,
): void => {
  if (res.destroyed || res.headersSent || res.writableEnded) return;
  const normalized = normalizeResponse(result);
  res.statusCode = normalized.status;
  for (const [key, value] of Object.entries(normalized.headers)) {
    try {
      res.setHeader(key, value);
    } catch {
      // 忽略非法响应头
    }
  }
  if (normalized.body) {
    if (!res.hasHeader("content-type")) {
      res.setHeader("content-type", "text/plain; charset=utf-8");
    }
    res.setHeader("content-length", String(normalized.body.byteLength));
    if (headOnly) res.end();
    else res.end(normalized.body);
  } else {
    res.end();
  }
};

const sendJsonError = (
  res: ServerResponse,
  status: number,
  message: string,
): void => {
  if (res.destroyed || res.headersSent || res.writableEnded) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ error: message });
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(body)));
  res.end(body);
};

const writeRawResponse = (
  socket: Duplex,
  status: number,
  statusText: string,
  headers: Record<string, string>,
  body: Buffer | string | null,
): void => {
  if (socket.destroyed) return;
  const payload =
    body === null
      ? Buffer.alloc(0)
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(body, "utf8");
  const lines = [`HTTP/1.1 ${status} ${statusText}`];
  const merged: Record<string, string> = {
    ...headers,
    "content-length": String(payload.byteLength),
    connection: "close",
  };
  for (const [key, value] of Object.entries(merged)) {
    lines.push(`${key}: ${value}`);
  }
  socket.write(`${lines.join("\r\n")}\r\n\r\n`);
  if (payload.byteLength > 0) socket.write(payload);
  socket.end();
};

const normalizeWsHandlers = (
  value: Record<string, unknown>,
): PluginWebSocketHandlers => {
  const handlers: PluginWebSocketHandlers = {};
  if (typeof value.onOpen === "function") {
    handlers.onOpen = value.onOpen as PluginWebSocketHandlers["onOpen"];
  }
  if (typeof value.onMessage === "function") {
    handlers.onMessage =
      value.onMessage as PluginWebSocketHandlers["onMessage"];
  }
  if (typeof value.onError === "function") {
    handlers.onError = value.onError as PluginWebSocketHandlers["onError"];
  }
  if (typeof value.onClose === "function") {
    handlers.onClose = value.onClose as PluginWebSocketHandlers["onClose"];
  }
  return handlers;
};

const createWsConnection = (
  record: ListenerRecord,
  socket: Duplex,
  head: Buffer,
  handlers: PluginWebSocketHandlers,
): WsConnection => {
  const id = nextSocketId++;
  const remoteAddress = (socket as Socket).remoteAddress ?? "";
  let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragments: Buffer[] = [];
  let fragmentOpcode = 0;
  let fragmentBytes = 0;
  let started = false;
  let closed = false;
  let closeSent = false;
  let closeCode = 1006;
  let closeReason = "";
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let connection: WsConnection | null = null;

  const guard = (callback: () => void): void => {
    try {
      callback();
    } catch (error) {
      logHandlerError(record.pluginId, "WebSocket handler failed", error);
    }
  };

  const clearIdleTimer = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const scheduleDestroy = (): void => {
    const timer = setTimeout(() => {
      if (!socket.destroyed) socket.destroy();
    }, 1000);
    timer.unref?.();
  };

  const writeFrame = (opcode: number, payload: Buffer): boolean => {
    if (socket.destroyed || !socket.writable) return false;
    const header = encodeFrameHeader(opcode, payload.length);
    socket.write(Buffer.concat([header, payload]));
    return true;
  };

  const sendFrame = (opcode: number, payload: Buffer): boolean => {
    if (closed || closeSent) return false;
    if (socket.writableLength > MAX_WS_MESSAGE_BYTES) return false;
    return writeFrame(opcode, payload);
  };

  const closeConnection = (code: number, reason: string): boolean => {
    if (closed || closeSent) return false;
    closeSent = true;
    const normalizedCode = isValidCloseCode(code) ? code : 1000;
    const reasonBytes = truncateUtf8(reason, WS_CLOSE_REASON_MAX_BYTES);
    const payload = Buffer.alloc(2 + reasonBytes.length);
    payload.writeUInt16BE(normalizedCode, 0);
    reasonBytes.copy(payload, 2);
    writeFrame(0x8, payload);
    closeCode = normalizedCode;
    closeReason = reason;
    try {
      socket.end();
    } catch {
      // 忽略关闭时的写入错误
    }
    scheduleDestroy();
    return true;
  };

  const resetIdleTimer = (): void => {
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      closeConnection(1001, "Idle timeout");
      scheduleDestroy();
    }, WS_IDLE_TIMEOUT_MS);
    idleTimer.unref?.();
  };

  const socketApi: PluginListenSocket = {
    id,
    remoteAddress,
    send: (text) => {
      if (typeof text !== "string") return false;
      if (Buffer.byteLength(text, "utf8") > MAX_WS_SEND_BYTES) return false;
      return sendFrame(0x1, Buffer.from(text, "utf8"));
    },
    sendBinary: (base64) => {
      if (typeof base64 !== "string") return false;
      if (base64.length > MAX_WS_SEND_BASE64_BYTES) return false;
      const payload = Buffer.from(base64, "base64");
      if (payload.length === 0 || payload.length > MAX_WS_SEND_BYTES) {
        return false;
      }
      return sendFrame(0x2, payload);
    },
    close: (code, reason) =>
      closeConnection(
        typeof code === "number" ? code : 1000,
        typeof reason === "string" ? reason : "",
      ),
  };

  const deliverMessage = (opcode: number, payload: Buffer): void => {
    if (opcode === 0x1) {
      guard(() =>
        handlers.onMessage?.(socketApi, payload.toString("utf8"), false),
      );
    } else {
      guard(() =>
        handlers.onMessage?.(socketApi, payload.toString("base64"), true),
      );
    }
  };

  const failProtocol = (code: number, message: string): void => {
    guard(() => handlers.onError?.(socketApi, message));
    closeConnection(code, message);
    scheduleDestroy();
  };

  const handleFrame = (fin: boolean, opcode: number, payload: Buffer): void => {
    if (opcode >= 0x8) {
      if (!fin || payload.length > 125) {
        failProtocol(1002, "Invalid control frame");
        return;
      }
      if (opcode === 0x8) {
        if (payload.length === 1) {
          failProtocol(1002, "Invalid close frame");
          return;
        }
        if (payload.length >= 2) {
          const code = payload.readUInt16BE(0);
          if (!isValidCloseCode(code)) {
            failProtocol(1002, "Invalid close code");
            return;
          }
          closeCode = code;
          closeReason = payload.subarray(2).toString("utf8");
          if (!closeSent) {
            closeSent = true;
            const echo = Buffer.alloc(2);
            echo.writeUInt16BE(code, 0);
            writeFrame(0x8, echo);
          }
        } else {
          closeCode = 1005;
          closeReason = "";
          if (!closeSent) {
            closeSent = true;
            writeFrame(0x8, Buffer.alloc(0));
          }
        }
        try {
          socket.end();
        } catch {
          // 忽略关闭时的写入错误
        }
        scheduleDestroy();
        return;
      }
      if (opcode === 0x9) {
        writeFrame(0xa, payload);
        return;
      }
      if (opcode === 0xa) return;
      failProtocol(1002, "Unknown control opcode");
      return;
    }
    if (opcode === 0x0) {
      if (fragmentOpcode === 0) {
        failProtocol(1002, "Unexpected continuation frame");
        return;
      }
      fragmentBytes += payload.length;
      if (fragmentBytes > MAX_WS_MESSAGE_BYTES) {
        failProtocol(1009, "Message too large");
        return;
      }
      fragments.push(payload);
      if (fin) {
        const message = Buffer.concat(fragments);
        const messageOpcode = fragmentOpcode;
        fragments = [];
        fragmentOpcode = 0;
        fragmentBytes = 0;
        deliverMessage(messageOpcode, message);
      }
      return;
    }
    if (opcode !== 0x1 && opcode !== 0x2) {
      failProtocol(1002, "Unknown opcode");
      return;
    }
    if (fragmentOpcode !== 0) {
      failProtocol(1002, "Expected continuation frame");
      return;
    }
    if (fin) {
      deliverMessage(opcode, payload);
    } else {
      fragmentOpcode = opcode;
      fragmentBytes = payload.length;
      fragments = [payload];
    }
  };

  const processBuffer = (): void => {
    while (!closed && !closeSent) {
      if (buffer.length < 2) return;
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (rsv !== 0) {
        failProtocol(1002, "Reserved bits must be zero");
        return;
      }
      if (!masked) {
        failProtocol(1002, "Client frames must be masked");
        return;
      }
      if (length === 126) {
        if (buffer.length < offset + 2) return;
        length = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (length === 127) {
        if (buffer.length < offset + 8) return;
        const big = buffer.readBigUInt64BE(offset);
        offset += 8;
        if (big > BigInt(MAX_WS_MESSAGE_BYTES)) {
          failProtocol(1009, "Message too large");
          return;
        }
        length = Number(big);
      }
      if (length > MAX_WS_MESSAGE_BYTES) {
        failProtocol(1009, "Message too large");
        return;
      }
      if (buffer.length < offset + 4 + length) return;
      const maskKey = buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      for (let index = 0; index < payload.length; index += 1) {
        payload[index] ^= maskKey[index & 3];
      }
      buffer = buffer.subarray(offset + length);
      resetIdleTimer();
      handleFrame(fin, opcode, payload);
    }
  };

  const onData = (chunk: Buffer): void => {
    if (closed || closeSent) return;
    buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
    processBuffer();
  };

  const onSocketError = (error: Error): void => {
    if (closed) return;
    guard(() => handlers.onError?.(socketApi, describeError(error)));
    if (!socket.destroyed) socket.destroy();
  };

  const onSocketEnd = (): void => {
    if (!socket.destroyed) socket.end();
  };

  const onSocketClose = (): void => {
    if (closed) return;
    closed = true;
    clearIdleTimer();
    if (connection) record.wsConnections.delete(connection);
    guard(() => handlers.onClose?.(socketApi, closeCode, closeReason));
  };

  connection = {
    close: (code, reason) =>
      closeConnection(
        typeof code === "number" ? code : 1000,
        typeof reason === "string" ? reason : "",
      ),
    start: () => {
      if (started) return;
      started = true;
      socket.on("data", onData);
      socket.on("error", onSocketError);
      socket.on("end", onSocketEnd);
      socket.on("close", onSocketClose);
      resetIdleTimer();
      guard(() => handlers.onOpen?.(socketApi));
      if (buffer.length > 0) processBuffer();
    },
  };

  return connection;
};

const encodeFrameHeader = (opcode: number, length: number): Buffer => {
  const first = 0x80 | (opcode & 0x0f);
  if (length <= 125) {
    return Buffer.from([first, length]);
  }
  if (length <= 0xffff) {
    const header = Buffer.alloc(4);
    header[0] = first;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
    return header;
  }
  const header = Buffer.alloc(10);
  header[0] = first;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(length), 2);
  return header;
};

const truncateUtf8 = (text: string, maxBytes: number): Buffer => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return bytes;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.subarray(0, end);
};

const isValidCloseCode = (code: number): boolean =>
  (code >= 1000 && code <= 1003) ||
  (code >= 1007 && code <= 1011) ||
  (code >= 3000 && code <= 4999);
