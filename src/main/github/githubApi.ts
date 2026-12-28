import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { net } from "electron";

/** GitHub REST API 基址。 */
const GITHUB_API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 8000;
const MAX_RATE_LIMIT_PAUSE_MS = 60 * 60 * 1000;
/** gh CLI 令牌缓存时长：登录态变化不频繁，避免每次请求都起子进程。 */
const GH_TOKEN_CACHE_TTL_MS = 5 * 60 * 1000;
/** gh CLI 不可用 / 未登录时的负缓存时长，避免反复 spawn。 */
const GH_TOKEN_MISS_TTL_MS = 60 * 1000;
/** `gh auth token` 超时：读取系统钥匙串可能略慢，但不应阻塞界面。 */
const GH_TOKEN_COMMAND_TIMEOUT_MS = 3000;

const execFileAsync = promisify(execFile);

export type RemoteProvider = "github" | "gitlab";

/** 解析后的 Git 远端。 */
export type ParsedRemote = {
  provider: RemoteProvider;
  host: string;
  owner: string;
  repo: string;
  /** URL 编码后的完整 namespace/repo 路径。 */
  path: string;
};

export type PlatformFetchResult<T> = {
  status: number;
  data: T | null;
  message: string;
};

export type PlatformFetchInit = {
  method?: string;
  body?: unknown;
  token: string | null;
};

/** 限流暂停截止时间（毫秒）。 */
let rateLimitedUntil = 0;

/** 读取 GitHub token：GITHUB_TOKEN 优先，其次 GH_TOKEN。 */
export const readGithubToken = (): string | null => {
  for (const key of ["GITHUB_TOKEN", "GH_TOKEN"]) {
    const value = process.env[key]?.trim();
    if (value) {
      return value;
    }
  }
  return null;
};

/** gh CLI 令牌缓存：value 为 null 表示未登录或 gh 不可用（负缓存）。 */
let ghCliTokenCache: { value: string | null; expiresAt: number } | null = null;
let ghCliTokenInFlight: Promise<string | null> | null = null;

/** 调用 `gh auth token` 读取本机 gh CLI 登录态（令牌可能存放在系统钥匙串）。 */
const readGhCliToken = async (): Promise<string | null> => {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token"], {
      timeout: GH_TOKEN_COMMAND_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    const token = stdout.trim();
    return token || null;
  } catch {
    return null;
  }
};

/**
 * 解析 GitHub token：环境变量优先，其次回退到 gh CLI 登录态。
 * 私有仓库匿名访问会得到 404，因此 gh 已登录时必须带上令牌。
 */
export const resolveGithubToken = async (): Promise<string | null> => {
  const envToken = readGithubToken();
  if (envToken) return envToken;

  const now = Date.now();
  if (ghCliTokenCache && now < ghCliTokenCache.expiresAt) {
    return ghCliTokenCache.value;
  }
  if (!ghCliTokenInFlight) {
    ghCliTokenInFlight = readGhCliToken()
      .then((value) => {
        ghCliTokenCache = {
          value,
          expiresAt:
            Date.now() + (value ? GH_TOKEN_CACHE_TTL_MS : GH_TOKEN_MISS_TTL_MS),
        };
        return value;
      })
      .finally(() => {
        ghCliTokenInFlight = null;
      });
  }
  return ghCliTokenInFlight;
};

/**
 * 解析远端地址，支持 https / ssh / scp 三种写法。
 * GitHub 仅支持 github.com；GitLab 支持 gitlab.com 及自建 gitlab 主机（可含子组）。
 */
export const parseRemote = (remoteUrl: string): ParsedRemote | null => {
  const trimmed = remoteUrl?.trim() ?? "";
  if (!trimmed) return null;

  let host: string;
  let rawPath: string;
  if (trimmed.includes("://")) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname.toLowerCase();
      rawPath = parsed.pathname;
    } catch {
      return null;
    }
  } else {
    // scp 形式：git@github.com:owner/repo.git
    const match = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(trimmed);
    if (!match) return null;
    host = match[1].toLowerCase();
    rawPath = match[2];
  }

  host = host.replace(/^www\./, "");
  if (!/^[a-z0-9.-]+$/.test(host)) return null;

  const segments = rawPath
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) return null;

  let provider: RemoteProvider;
  if (host === "github.com") {
    provider = "github";
  } else if (host === "gitlab.com" || host.includes("gitlab")) {
    provider = "gitlab";
  } else {
    return null;
  }

  if (provider === "github") {
    const owner = segments[0];
    const repo = segments[1];
    return {
      provider,
      host,
      owner,
      repo,
      path: encodeURIComponent(`${owner}/${repo}`),
    };
  }

  const repo = segments[segments.length - 1];
  const owner = segments.slice(0, -1).join("/");
  if (!owner || !repo) return null;
  return {
    provider,
    host,
    owner,
    repo,
    path: encodeURIComponent(segments.join("/")),
  };
};

const parseResetTime = (value: string | null): number | null => {
  const seconds = Number(value ?? 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return seconds * 1000;
};

/** 从 API 错误响应体提取可读消息。 */
export const extractApiMessage = (data: unknown, fallback: string): string => {
  if (data === null || data === undefined) return fallback;
  if (typeof data === "string") {
    return data.trim() || fallback;
  }
  if (typeof data !== "object") return fallback;

  const record = data as Record<string, unknown>;
  const parts: string[] = [];
  const raw = record.message ?? record.error ?? record.error_description;
  if (typeof raw === "string" && raw.trim()) {
    parts.push(raw.trim());
  } else if (Array.isArray(raw)) {
    const text = raw
      .filter((item): item is string => typeof item === "string")
      .join(", ");
    if (text) parts.push(text);
  } else if (raw && typeof raw === "object") {
    // GitLab 校验错误：{ message: { field: ["err"] } }
    for (const [field, value] of Object.entries(
      raw as Record<string, unknown>,
    )) {
      if (Array.isArray(value)) {
        const text = value
          .filter((item): item is string => typeof item === "string")
          .join(", ");
        if (text) parts.push(`${field} ${text}`);
      } else if (typeof value === "string" && value.trim()) {
        parts.push(`${field} ${value.trim()}`);
      }
    }
  }

  if (Array.isArray(record.errors)) {
    const errors = record.errors
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          const entry = item as Record<string, unknown>;
          const text =
            typeof entry.message === "string"
              ? entry.message
              : typeof entry.code === "string"
                ? entry.code
                : "";
          const field =
            typeof entry.field === "string" ? `${entry.field}: ` : "";
          return text ? `${field}${text}` : "";
        }
        return "";
      })
      .filter(Boolean);
    if (errors.length > 0) parts.push(errors.join("; "));
  }

  return parts.length > 0 ? parts.join(" - ") : fallback;
};

/** GitHub REST 调用封装：不 throw，错误通过 message 返回。 */
export const githubFetch = async <T>(
  urlPath: string,
  init?: PlatformFetchInit,
): Promise<PlatformFetchResult<T>> => {
  if (Date.now() < rateLimitedUntil) {
    return {
      status: 429,
      data: null,
      message: `GitHub API rate limit exceeded; retry after ${new Date(rateLimitedUntil).toISOString()}`,
    };
  }

  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (init?.token) {
    headers.Authorization = `Bearer ${init.token}`;
  }
  const hasBody = init?.body !== undefined;
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }

  const normalizedPath = urlPath.startsWith("/") ? urlPath : `/${urlPath}`;
  const url = `${GITHUB_API}${normalizedPath}`;

  let response: Response;
  try {
    response = await net.fetch(url, {
      method: init?.method ?? "GET",
      headers,
      body: hasBody ? JSON.stringify(init?.body) : undefined,
      // 不带 Cookie，避免把本地登录态泄露给 API
      credentials: "omit",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      status: 0,
      data: null,
      message: timedOut
        ? `GitHub API request timed out after ${REQUEST_TIMEOUT_MS}ms`
        : `GitHub API request failed: ${reason}`,
    };
  }

  let rawData: unknown = null;
  try {
    const text = await response.text();
    if (text.trim()) {
      try {
        rawData = JSON.parse(text);
      } catch {
        rawData = null;
      }
    }
  } catch {
    rawData = null;
  }

  if (response.ok) {
    return { status: response.status, data: rawData as T | null, message: "" };
  }

  const apiMessage = extractApiMessage(
    rawData,
    `GitHub API request failed (HTTP ${response.status})`,
  );

  if (response.status === 403 || response.status === 429) {
    const remaining = response.headers.get("x-ratelimit-remaining");
    const resetAt = parseResetTime(response.headers.get("x-ratelimit-reset"));
    const isRateLimit =
      response.status === 429 ||
      remaining === "0" ||
      /rate limit/i.test(apiMessage);
    if (isRateLimit) {
      const until = resetAt ?? Date.now() + 60_000;
      rateLimitedUntil = Math.max(
        rateLimitedUntil,
        Math.min(until, Date.now() + MAX_RATE_LIMIT_PAUSE_MS),
      );
    }
    const resetText = resetAt
      ? `; rate limit resets at ${new Date(resetAt).toISOString()}`
      : "";
    const message = isRateLimit
      ? `GitHub API rate limit exceeded (HTTP ${response.status})${resetText}: ${apiMessage}. Configure GITHUB_TOKEN or GH_TOKEN to raise the limit.`
      : `GitHub API access forbidden (HTTP ${response.status}): ${apiMessage}. If the rate limit is exhausted, configure GITHUB_TOKEN or GH_TOKEN.`;
    return { status: response.status, data: null, message };
  }

  return { status: response.status, data: null, message: apiMessage };
};
