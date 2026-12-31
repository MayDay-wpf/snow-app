/**
 * Telegram Bot API 封装。
 *
 * 说明：
 * - JSON 接口走宿主 `ctx.net.fetch`（经应用代理，后台模块的它把响应体按 UTF-8 解码），
 *   因此这里只处理 JSON；二进制附件由 `downloadBinary` 处理。
 * - 长轮询把 getUpdates 的 `timeout` 控制在 20 秒（宿主网络层超时上限 120 秒）。
 * - Telegram 的限流是「每聊天约 1 条/秒」，编辑同一条消息也算发送，所以所有
 *   发送 / 编辑 / 草稿都过一道按 chat 的闸门，并把 429 的 `retry_after` 记进闸门。
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";

export const DEFAULT_BASE_URL = "https://api.telegram.org";
/** 普通文本消息上限 4096 字符（按 UTF-16 计），留一点余量。 */
export const MAX_TEXT_CHARS = 4000;
/** 富消息（sendRichMessage）上限 32768 字符，分片留足余量。 */
export const MAX_RICH_CHARS = 12000;
/** 流式预览只回推尾部窗口（草稿与编辑消息的单条上限都是 4096）。 */
export const STREAM_TAIL_CHARS = 3500;
/** 同一聊天两次发送之间的最小间隔。 */
const MIN_CHAT_INTERVAL_MS = 1100;
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const describe = (error) => (error instanceof Error ? error.message : String(error));

export const normalizeBaseUrl = (value) => {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return DEFAULT_BASE_URL;
  }
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  return withScheme.replace(/\/+$/, "");
};

/* ---------------------------------------------------------------- 渲染 */

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

export const escapeHtml = (text) =>
  String(text ?? "").replace(/[&<>"]/g, (char) => HTML_ESCAPES[char]);

/** 行内 Markdown → Telegram HTML（先转义，再还原受支持的标签）。 */
const inlineHtml = (text) => {
  const segments = String(text ?? "").split("`");
  const html = segments.map((segment, index) => {
    if (index % 2 === 1) {
      return `<code>${escapeHtml(segment)}</code>`;
    }
    let out = escapeHtml(segment);
    out = out.replace(
      /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_match, label, url) => `<a href="${url}">${label}</a>`,
    );
    out = out.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
    out = out.replace(/__([^_\n]+)__/g, "<b>$1</b>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>");
    out = out.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
    return out;
  });
  return html.join("");
};

/**
 * 把 Markdown 正文转成 Telegram 支持的 HTML 子集。
 * 只覆盖 Snow 回复里常见的语法：代码围栏 / 行内代码 / 粗斜体 / 删除线 /
 * 链接 / 标题 / 引用 / 列表 / 表格（表格转等宽块，保持列对齐）。
 */
export const markdownToHtml = (input) => {
  const text = String(input ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) {
    return "";
  }
  const lines = text.split("\n");
  const out = [];
  let fence = null;
  let quote = [];
  let table = [];

  const flushQuote = () => {
    if (quote.length === 0) {
      return;
    }
    out.push(`<blockquote>${quote.join("\n")}</blockquote>`);
    quote = [];
  };
  const flushTable = () => {
    if (table.length === 0) {
      return;
    }
    out.push(`<pre>${escapeHtml(table.join("\n"))}</pre>`);
    table = [];
  };
  const flushSoft = () => {
    flushQuote();
    flushTable();
  };
  const closeFence = () => {
    if (!fence) {
      return;
    }
    const body = escapeHtml(fence.lines.join("\n"));
    out.push(
      fence.lang
        ? `<pre><code class="language-${fence.lang}">${body}</code></pre>`
        : `<pre>${body}</pre>`,
    );
    fence = null;
  };

  for (const raw of lines) {
    const line = raw.replace(/\s+$/, "");
    if (fence) {
      if (/^\s*```/.test(line)) {
        closeFence();
      } else {
        fence.lines.push(raw);
      }
      continue;
    }
    const open = line.match(/^\s*```([\w+#.-]{1,20})?\s*$/);
    if (open) {
      flushSoft();
      fence = { lang: (open[1] ?? "").toLowerCase(), lines: [] };
      continue;
    }
    if (!line.trim()) {
      flushSoft();
      out.push("");
      continue;
    }
    if (line.trim().startsWith("|")) {
      flushQuote();
      table.push(line);
      continue;
    }
    flushTable();
    if (/^\s*>/.test(line)) {
      quote.push(inlineHtml(line.replace(/^\s*>\s?/, "")));
      continue;
    }
    flushQuote();
    const heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      out.push(`<b>${inlineHtml(heading[1])}</b>`);
      continue;
    }
    if (/^\s*([-*_])\s*\1\s*\1[\s\-*_]*$/.test(line)) {
      out.push("──────");
      continue;
    }
    const bullet = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (bullet) {
      out.push(`${bullet[1]}• ${inlineHtml(bullet[2])}`);
      continue;
    }
    out.push(inlineHtml(line));
  }
  closeFence();
  flushSoft();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
};

/** 纯文本模式：剥掉 Markdown 标记，避免用户看到一堆星号。 */
export const markdownToPlain = (input) =>
  String(input ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/^\s*```.*$/gm, "")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/\[([^\]\n]+)\]\(([^\s)]+)\)/g, "$1 ($2)")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "• ");

/** 这些行自带块级语义（列表 / 表格 / 引用 / 标题 / 分隔线），不需要手动补换行。 */
const BLOCK_LINE = /^\s*([-*+]\s|\d+[.)]\s|\||>|#{1,6}\s|---+\s*$|```)/;

/**
 * 富消息（Rich Markdown）按 GFM 解析：段落里的**单个换行是软换行**，会被折成空格，
 * 于是多行帮助 / 状态会被挤成一段。这里把「确实要换行、又不在块级结构里」的行尾补上
 * `<br>`（官方示例里 blockquote 就是这么换行的），代码围栏、列表、表格、引用与
 * 空行分隔的段落保持原样。
 */
export const toRichMarkdown = (input) => {
  const text = String(input ?? "").replace(/\r\n?/g, "\n").trim();
  if (!text) {
    return "";
  }
  const lines = text.split("\n");
  const out = [];
  let inFence = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    out.push(line);
    const next = lines[index + 1];
    if (!line.trim() || next === undefined || !next.trim()) {
      continue;
    }
    if (/<br\s*\/?>$/i.test(line) || /\s{2,}$/.test(line)) {
      continue;
    }
    if (BLOCK_LINE.test(line) || BLOCK_LINE.test(next)) {
      continue;
    }
    out[out.length - 1] = `${line}<br>`;
  }
  return out.join("\n");
};

const TABLE_SEPARATOR = /^\|?[\s:|-]*-[\s|:-]*\|?\s*$/;

/** 正文结尾仍处于 Markdown 表格内时返回该表格的表头两行。 */
const openTableHeader = (text) => {
  const lines = text.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) {
    last -= 1;
  }
  if (last < 0 || !lines[last].trim().startsWith("|")) {
    return "";
  }
  let start = last;
  while (start > 0 && lines[start - 1].trim().startsWith("|")) {
    start -= 1;
  }
  const block = lines.slice(start, last + 1);
  if (block.length < 2 || !TABLE_SEPARATOR.test(block[1])) {
    return "";
  }
  return `${block[0]}\n${block[1]}`;
};

/**
 * 按分片长度切分长文本：优先在换行处断开；断点在代码围栏内会补上闭合并在
 * 下一片重新打开，断点在 Markdown 表格内会在下一片重复表头。
 */
export const splitText = (input, limit = MAX_TEXT_CHARS) => {
  const text = String(input ?? "");
  if (text.length <= limit) {
    return [text];
  }
  const chunks = [];
  let rest = text;
  let carry = "";
  while (rest.length + carry.length > limit) {
    const budget = Math.max(1, limit - carry.length);
    let cut = rest.lastIndexOf("\n", budget);
    if (cut < Math.floor(budget / 2)) {
      cut = budget;
    }
    const body = carry + rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, "");
    const fenceCount = (body.match(/^```/gm) ?? []).length;
    let suffix = "";
    let nextCarry = "";
    if (fenceCount % 2 === 1) {
      suffix = "\n```";
      nextCarry = "```\n";
    } else {
      const tableHeader = openTableHeader(body);
      if (tableHeader) {
        nextCarry = `${tableHeader}\n`;
      }
    }
    chunks.push(body + suffix);
    carry = nextCarry;
  }
  chunks.push(carry + rest);
  return chunks;
};

/** 流式预览只保留尾部窗口（草稿与编辑接口的单条上限都是 4096）。 */
export const tailWindow = (text, limit = STREAM_TAIL_CHARS) => {
  const value = String(text ?? "");
  if (value.length <= limit) {
    return value;
  }
  return `…（已截断前文，完成后补齐）\n${value.slice(value.length - limit)}`;
};

/* ---------------------------------------------------------------- 下载 */

const headerValue = (headers, name) => {
  if (!headers) {
    return "";
  }
  if (typeof headers.get === "function") {
    return String(headers.get(name) ?? "");
  }
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name);
  return key ? String(headers[key] ?? "") : "";
};

/**
 * 代理探测：应用「代理」设置 → 环境变量 → 系统代理，缓存 60 秒。
 *
 * 背景：后台模块的 `ctx.net.fetch` 只按 UTF-8 返回文本（不支持 arraybuffer），
 * 二进制附件只能走 Node。Node 的原生 http/https 不读系统代理，直连 Telegram
 * 文件服务器会一直挂到超时，所以这里自己探测并建立 CONNECT 隧道。
 */
const PROXY_CACHE_MS = 60000;
const proxyCache = { at: 0, value: null };

const parseProxy = (raw) => {
  const value = String(raw ?? "").trim();
  if (!value) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  if (!parsed.hostname || !port) {
    return null;
  }
  return {
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port,
    protocol: parsed.protocol,
    auth: parsed.username
      ? `${decodeURIComponent(parsed.username)}:${decodeURIComponent(parsed.password)}`
      : "",
    source: "",
  };
};

/** `no_proxy` 命中的主机不走环境 / 系统代理。 */
const shouldBypassProxy = (hostname) => {
  const list = String(process.env.no_proxy ?? process.env.NO_PROXY ?? "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  if (list.length === 0) {
    return false;
  }
  const host = String(hostname ?? "").toLowerCase();
  return list.some((entry) => {
    if (entry === "*") {
      return true;
    }
    const suffix = entry.replace(/^\*?\.?/, "");
    return Boolean(suffix) && (host === suffix || host.endsWith(`.${suffix}`));
  });
};

/** 应用设置里的代理（~/.snow/proxy-config.json，启用时优先）。 */
const readAppProxy = async () => {
  try {
    const raw = await readFile(join(homedir(), ".snow", "proxy-config.json"), "utf8");
    const config = JSON.parse(raw);
    if (!config?.enabled) {
      return null;
    }
    const proxy = parseProxy(`${config.host || "127.0.0.1"}:${config.port || 7890}`);
    if (proxy) {
      proxy.source = "应用代理";
    }
    return proxy;
  } catch {
    return null;
  }
};

const readMacProxy = () =>
  new Promise((resolve) => {
    if (process.platform !== "darwin") {
      resolve(null);
      return;
    }
    execFile("scutil", ["--proxy"], { timeout: 3000 }, (error, stdout) => {
      if (error || !stdout) {
        resolve(null);
        return;
      }
      const pick = (prefix, enabled) => {
        if (!new RegExp(`${prefix}Enable\\s*:\\s*1`).test(stdout)) {
          return null;
        }
        const host = (stdout.match(new RegExp(`${prefix}Proxy\\s*:\\s*(\\S+)`)) ?? [])[1] ?? "";
        const port = (stdout.match(new RegExp(`${prefix}Port\\s*:\\s*(\\d+)`)) ?? [])[1] ?? "";
        return host && port ? parseProxy(`${host}:${port}`) : null;
      };
      const proxy = pick("HTTPS", true) ?? pick("HTTP", true);
      if (proxy) {
        proxy.source = "系统代理";
      }
      resolve(proxy);
    });
  });

/** Windows 的 Internet 选项代理（ProxyServer 可能写成 `http=host:port;https=host:port`）。 */
const readWindowsProxy = () =>
  new Promise((resolve) => {
    if (process.platform !== "win32") {
      resolve(null);
      return;
    }
    execFile(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { timeout: 3000 },
      (error, stdout) => {
        if (error || !stdout || !/ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout)) {
          resolve(null);
          return;
        }
        const server = (stdout.match(/ProxyServer\s+REG_SZ\s+(\S+)/i) ?? [])[1] ?? "";
        const https = (server.match(/https=([^;]+)/i) ?? [])[1] ?? server;
        const proxy = parseProxy(https);
        if (proxy) {
          proxy.source = "系统代理";
        }
        resolve(proxy);
      },
    );
  });

const resolveProxy = async (target) => {
  if (Date.now() - proxyCache.at < PROXY_CACHE_MS) {
    return proxyCache.value;
  }
  let value = await readAppProxy();
  if (!value && !shouldBypassProxy(target?.hostname)) {
    value = parseProxy(
      process.env.https_proxy ||
        process.env.HTTPS_PROXY ||
        process.env.all_proxy ||
        process.env.ALL_PROXY ||
        process.env.http_proxy ||
        process.env.HTTP_PROXY,
    );
    if (value) {
      value.source = "环境变量代理";
    }
  }
  if (!value && !shouldBypassProxy(target?.hostname)) {
    value = (await readMacProxy()) ?? (await readWindowsProxy());
  }
  proxyCache.at = Date.now();
  proxyCache.value = value;
  return value;
};

const proxyAuthHeader = (proxy) =>
  proxy?.auth
    ? { "Proxy-Authorization": `Basic ${Buffer.from(proxy.auth).toString("base64")}` }
    : {};

/** 经 HTTP 代理建 CONNECT 隧道；HTTPS 目标再完成 TLS 握手，返回可直接写 HTTP 的 socket。 */
const openTunnel = (proxy, target, timeoutMs) =>
  new Promise((resolve, reject) => {
    const port = target.port || (target.protocol === "http:" ? 80 : 443);
    const authority = `${target.hostname}:${port}`;
    const request = (proxy.protocol === "https:" ? httpsRequest : httpRequest)({
      hostname: proxy.host,
      port: proxy.port,
      method: "CONNECT",
      path: authority,
      headers: { host: authority, ...proxyAuthHeader(proxy) },
    });
    let settled = false;
    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      request.destroy();
      reject(error);
    };
    request.setTimeout(timeoutMs, () => fail(new Error("代理连接超时")));
    request.once("error", fail);
    request.once("connect", (response, socket) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (response.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`代理拒绝 CONNECT（HTTP ${response.statusCode}）`));
        return;
      }
      if (target.protocol === "http:") {
        settled = true;
        resolve(socket);
        return;
      }
      const secure = tlsConnect({ socket, servername: target.hostname }, () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(secure);
      });
      secure.once("error", fail);
    });
    request.end();
  });

/** 按目标主机挑传输方式：无代理直连 / HTTP 目标用绝对 URI / HTTPS 目标走隧道。 */
const createDownloadRequest = async (target, { timeoutMs, proxy }) => {
  const headers = { host: target.host, "user-agent": "snow-im-telegram/0.1" };
  if (!proxy) {
    return (target.protocol === "http:" ? httpRequest : httpsRequest)({
      hostname: target.hostname,
      port: target.port || (target.protocol === "http:" ? 80 : 443),
      path: `${target.pathname}${target.search}`,
      method: "GET",
      headers,
    });
  }
  if (target.protocol === "http:") {
    return httpRequest({
      hostname: proxy.host,
      port: proxy.port,
      path: target.href,
      method: "GET",
      headers: { ...headers, ...proxyAuthHeader(proxy) },
    });
  }
  const socket = await openTunnel(proxy, target, timeoutMs);
  // 已握手的 TLS socket 交给自定义 Agent，避免 http 再按明文去连 443。
  const agent = new HttpAgent({ keepAlive: false, maxSockets: 1 });
  agent.createConnection = () => socket;
  const request = httpRequest({
    hostname: target.hostname,
    port: Number(target.port || 443),
    path: `${target.pathname}${target.search}`,
    method: "GET",
    headers,
    agent,
  });
  request.once("error", () => socket.destroy());
  return request;
};

/** 单跳下载：返回重定向地址，或 200 的原始字节。 */
const fetchBinaryOnce = async (target, { maxBytes, timeoutMs, proxy }) => {
  const request = await createDownloadRequest(target, { timeoutMs, proxy });
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      request.destroy();
      reject(error);
    };
    request.setTimeout(timeoutMs, () => fail(new Error("附件下载超时")));
    request.once("error", fail);
    request.once("response", (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        settled = true;
        response.resume();
        resolve({ redirect: new URL(location, target).href });
        return;
      }
      if (status !== 200) {
        const chunks = [];
        let size = 0;
        const finish = () => {
          if (settled) {
            return;
          }
          settled = true;
          const body = Buffer.concat(chunks).toString("utf8").replace(/\s+/g, " ").trim();
          reject(new Error(`附件下载失败（HTTP ${status}${body ? `：${body.slice(0, 200)}` : ""}）`));
        };
        response.on("data", (chunk) => {
          if (size < 2048) {
            chunks.push(chunk);
            size += chunk.length;
          }
        });
        response.on("end", finish);
        response.on("error", finish);
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        if (settled) {
          return;
        }
        size += chunk.length;
        if (size > maxBytes) {
          settled = true;
          response.destroy();
          reject(new Error("附件超过大小上限"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        if (settled) {
          return;
        }
        settled = true;
        resolve({
          buffer: Buffer.concat(chunks),
          contentType: String(response.headers["content-type"] ?? ""),
        });
      });
      response.on("error", (error) => {
        if (settled) {
          return;
        }
        settled = true;
        reject(error);
      });
    });
    request.end();
  });
};

/** Node 下载（可经代理）：用于宿主网络栈拿不到二进制的情况，自动跟随重定向。 */
const downloadViaNode = async (
  url,
  { maxBytes = DEFAULT_MAX_BYTES, timeoutMs = 60000, redirects = 3, proxy = null } = {},
) => {
  let current;
  try {
    current = new URL(url);
  } catch {
    throw new Error("附件下载地址无法解析");
  }
  for (let left = redirects; left >= 0; left -= 1) {
    const result = await fetchBinaryOnce(current, { maxBytes, timeoutMs, proxy });
    if (!result.redirect) {
      return result;
    }
    if (left === 0) {
      throw new Error("附件重定向次数过多");
    }
    current = new URL(result.redirect, current);
  }
  throw new Error("附件重定向次数过多");
};

/**
 * 下载附件：先试宿主网络栈（新版宿主支持 `responseType: "arraybuffer"`，返回
 * base64 且遵循应用代理）；宿主只给文本、超过 5 MB，或版本过旧时回退 Node 下载。
 * Node 回退会自行探测应用代理 / 环境变量 / 系统代理，避免被墙时一直直连超时。
 */
export const downloadBinary = async (fetch, url, { maxBytes = DEFAULT_MAX_BYTES, log } = {}) => {
  const problems = [];
  if (typeof fetch === "function") {
    try {
      const response = await fetch(url, {
        method: "GET",
        responseType: "arraybuffer",
        timeoutMs: 60000,
      });
      if (
        response &&
        !response.error &&
        response.ok &&
        typeof response.bodyBase64 === "string" &&
        response.bodyBase64
      ) {
        const buffer = Buffer.from(response.bodyBase64, "base64");
        if (buffer.length > maxBytes) {
          throw new Error("附件超过大小上限");
        }
        return { buffer, contentType: headerValue(response.headers, "content-type") };
      }
      if (response?.error) {
        problems.push(String(response.error));
      } else if (response?.ok) {
        problems.push("宿主只返回了文本（该版本后台网络栈不支持 arraybuffer）");
      } else {
        problems.push(`HTTP ${response?.status ?? 0}`);
      }
    } catch (error) {
      problems.push(describe(error));
    }
  } else {
    problems.push("未提供宿主网络栈");
  }

  let proxy = null;
  const target = (() => {
    try {
      return new URL(url);
    } catch {
      return null;
    }
  })();
  if (target) {
    proxy = await resolveProxy(target).catch(() => null);
  }
  const route = proxy ? `${proxy.source} ${proxy.host}:${proxy.port}` : "无可用代理，直连";
  if (log) {
    log(`宿主网络栈下载失败（${problems.join("；")}），改用 Node 下载（${route}）`);
  }
  try {
    return await downloadViaNode(url, { maxBytes, proxy });
  } catch (error) {
    // 探测到的代理不可用（端口没开 / 拒绝）时再直连一次，应用代理是显式配置，不绕。
    const refused = /ECONNREFUSED|代理连接超时|代理拒绝/.test(describe(error));
    if (proxy && proxy.source !== "应用代理" && refused) {
      if (log) {
        log(`代理不可用（${describe(error)}），改为直连重试`);
      }
      try {
        return await downloadViaNode(url, { maxBytes, timeoutMs: 15000, proxy: null });
      } catch (directError) {
        error = directError;
      }
    }
    const host = problems.length > 0 ? `（宿主下载：${problems.join("；")}）` : "";
    const via = proxy ? `（已尝试 ${proxy.source} ${proxy.host}:${proxy.port}）` : "";
    throw new Error(`附件下载失败：${describe(error)}${via}${host}`);
  }
};

/* ---------------------------------------------------------------- 接口 */

const buildError = (method, parsed) => {
  const description = String(parsed?.description ?? "未知原因");
  const error = new Error(
    `Telegram ${method} 失败（${parsed?.error_code ?? 0}）：${description}`,
  );
  error.telegram = {
    code: Number(parsed?.error_code ?? 0),
    description,
    retryAfter: Number(parsed?.parameters?.retry_after ?? 0),
  };
  return error;
};

export const createTelegramApi = ({ fetch, log, baseUrl = DEFAULT_BASE_URL }) => {
  let domain = normalizeBaseUrl(baseUrl);
  const gates = new Map();
  let richSupported = true;

  const setBaseUrl = (value) => {
    domain = normalizeBaseUrl(value);
    gates.clear();
  };

  const getBaseUrl = () => domain;

  /** 按聊天节流：Telegram 每聊天约 1 条/秒，编辑同一条消息同样算发送。 */
  const gate = async (chatId) => {
    if (chatId === undefined || chatId === null || chatId === "") {
      return;
    }
    const key = String(chatId);
    const now = Date.now();
    const next = gates.get(key) ?? 0;
    if (next > now) {
      await sleep(next - now);
    }
    gates.set(key, Date.now() + MIN_CHAT_INTERVAL_MS);
  };

  const call = async (token, method, payload = {}, { timeoutMs = 30000, chatId } = {}) => {
    if (!token) {
      throw new Error("尚未配置 Bot Token");
    }
    if (chatId !== undefined) {
      await gate(chatId);
    }
    const response = await fetch(`${domain}/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
      timeoutMs,
    });
    if (!response || response.error) {
      throw new Error(`Telegram 接口请求失败：${describe(response?.error ?? "未知网络错误")}`);
    }
    let parsed = null;
    try {
      parsed = JSON.parse(response.body || "null");
    } catch {
      parsed = null;
    }
    if (!parsed) {
      throw new Error(
        `Telegram 接口返回异常（HTTP ${response.status ?? 0}）：${String(response.body ?? "").slice(0, 200)}`,
      );
    }
    if (parsed.ok !== true) {
      const error = buildError(method, parsed);
      if (error.telegram.code === 429 && error.telegram.retryAfter > 0 && chatId !== undefined) {
        gates.set(String(chatId), Date.now() + error.telegram.retryAfter * 1000);
      }
      throw error;
    }
    return parsed.result;
  };

  const getMe = (token) => call(token, "getMe", {}, { timeoutMs: 20000 });

  const deleteWebhook = (token) =>
    call(token, "deleteWebhook", { drop_pending_updates: false }, { timeoutMs: 20000 });

  /** 长轮询：宿主网络层超时上限 120 秒，这里取 20 秒轮询 + 40 秒请求超时。 */
  const getUpdates = (token, { offset = 0, limit = 100, timeout = 20, allowedUpdates } = {}) =>
    call(
      token,
      "getUpdates",
      {
        offset,
        limit,
        timeout,
        ...(allowedUpdates ? { allowed_updates: allowedUpdates } : {}),
      },
      { timeoutMs: (timeout + 20) * 1000 },
    );

  const sendMessage = (
    token,
    { chatId, threadId, text, parseMode, replyToMessageId, disablePreview = true },
  ) =>
    call(
      token,
      "sendMessage",
      {
        chat_id: chatId,
        text,
        ...(threadId ? { message_thread_id: threadId } : {}),
        ...(parseMode ? { parse_mode: parseMode } : {}),
        ...(disablePreview ? { link_preview_options: { is_disabled: true } } : {}),
        ...(replyToMessageId
          ? {
              reply_parameters: {
                message_id: replyToMessageId,
                allow_sending_without_reply: true,
              },
            }
          : {}),
      },
      { chatId },
    );

  /** 富消息：Markdown 直出（标题、列表、表格、公式都由 Telegram 渲染）。 */
  const sendRichMessage = async (
    token,
    { chatId, threadId, markdown, replyToMessageId },
  ) => {
    if (!richSupported) {
      throw new Error("富消息不可用");
    }
    try {
      return await call(
        token,
        "sendRichMessage",
        {
          chat_id: chatId,
          rich_message: { markdown },
          ...(threadId ? { message_thread_id: threadId } : {}),
          ...(replyToMessageId
            ? {
                reply_parameters: {
                  message_id: replyToMessageId,
                  allow_sending_without_reply: true,
                },
              }
            : {}),
        },
        { chatId },
      );
    } catch (error) {
      const code = error.telegram?.code ?? 0;
      // 404 / 400 说明当前 Bot API 服务器没有这个方法，之后一律退回 HTML。
      if (code === 404 || /not found|unknown method|not supported/i.test(describe(error))) {
        richSupported = false;
        log?.(`当前 Bot API 不支持富消息，后续改用 HTML：${describe(error)}`);
      }
      throw error;
    }
  };

  const editMessageText = (token, { chatId, messageId, text, parseMode }) =>
    call(
      token,
      "editMessageText",
      {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(parseMode ? { parse_mode: parseMode } : {}),
        link_preview_options: { is_disabled: true },
      },
      { chatId },
    );

  const editMessageRich = (token, { chatId, messageId, markdown }) =>
    call(
      token,
      "editMessageText",
      {
        chat_id: chatId,
        message_id: messageId,
        rich_message: { markdown },
      },
      { chatId },
    );

  /** `can_stop` 是 Bot API 10.3 才有的参数，老服务器会报 400，去掉后重试一次。 */
  const callDraft = async (token, method, payload) => {
    try {
      return await call(token, method, payload, { chatId: payload.chat_id });
    } catch (error) {
      if (error?.telegram?.code === 400 && /can_stop/i.test(describe(error))) {
        const next = { ...payload };
        delete next.can_stop;
        return call(token, method, next, { chatId: payload.chat_id });
      }
      throw error;
    }
  };

  /** 草稿：仅私聊可用，30 秒内有效，回合结束必须再发一条正式消息。 */
  const sendMessageDraft = (token, { chatId, threadId, draftId, text, canStop = true }) =>
    callDraft(token, "sendMessageDraft", {
      chat_id: chatId,
      draft_id: draftId,
      text,
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(canStop ? { can_stop: true } : {}),
    });

  const sendRichMessageDraft = (token, { chatId, threadId, draftId, markdown, canStop = true }) =>
    callDraft(token, "sendRichMessageDraft", {
      chat_id: chatId,
      draft_id: draftId,
      rich_message: { markdown },
      ...(threadId ? { message_thread_id: threadId } : {}),
      ...(canStop ? { can_stop: true } : {}),
    });

  const sendChatAction = (token, { chatId, threadId, action = "typing" }) =>
    call(
      token,
      "sendChatAction",
      {
        chat_id: chatId,
        action,
        ...(threadId ? { message_thread_id: threadId } : {}),
      },
      { timeoutMs: 20000 },
    );

  const getFile = (token, fileId) => call(token, "getFile", { file_id: fileId }, { timeoutMs: 20000 });

  const fileUrl = (token, filePath) =>
    `${domain}/file/bot${token}/${String(filePath)
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/")}`;

  const setMyCommands = (token, commands, languageCode) =>
    call(
      token,
      "setMyCommands",
      { commands, ...(languageCode ? { language_code: languageCode } : {}) },
      { timeoutMs: 20000 },
    );

  return {
    setBaseUrl,
    getBaseUrl,
    getMe,
    deleteWebhook,
    getUpdates,
    sendMessage,
    sendRichMessage,
    editMessageText,
    editMessageRich,
    sendMessageDraft,
    sendRichMessageDraft,
    sendChatAction,
    getFile,
    fileUrl,
    setMyCommands,
    isRichSupported: () => richSupported,
  };
};
