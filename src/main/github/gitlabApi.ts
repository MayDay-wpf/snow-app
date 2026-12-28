import { net } from "electron";
import { extractApiMessage, type PlatformFetchResult } from "./githubApi";

/** GitLab v4 API 基址（自建主机在 resolveBase 中替换）。 */
const GITLAB_API = "https://gitlab.com/api/v4";
const REQUEST_TIMEOUT_MS = 8000;
const MAX_RATE_LIMIT_PAUSE_MS = 60 * 60 * 1000;

export type GitlabFetchInit = {
  method?: string;
  body?: unknown;
  token: string | null;
  /** 自建 GitLab 主机名；缺省使用 gitlab.com。 */
  host?: string;
};

/** 基址 → 限流暂停截止时间（毫秒）。 */
const pausedHosts = new Map<string, number>();

/** 读取 GitLab token（GITLAB_TOKEN）。 */
export const readGitlabToken = (): string | null => {
  const value = process.env.GITLAB_TOKEN?.trim();
  return value ? value : null;
};

const resolveBase = (host?: string): string => {
  const normalized = host
    ?.trim()
    .toLowerCase()
    .replace(/^www\./, "");
  if (!normalized || normalized === "gitlab.com") return GITLAB_API;
  // 仅接受合法主机名，避免拼接出意外 URL
  if (!/^[a-z0-9.-]+$/.test(normalized)) return GITLAB_API;
  return `https://${normalized}/api/v4`;
};

/** GitLab v4 调用封装：不 throw，错误通过 message 返回。 */
export const gitlabFetch = async <T>(
  path: string,
  init?: GitlabFetchInit,
): Promise<PlatformFetchResult<T>> => {
  const base = resolveBase(init?.host);
  const pausedUntil = pausedHosts.get(base) ?? 0;
  if (Date.now() < pausedUntil) {
    return {
      status: 429,
      data: null,
      message: `GitLab API rate limit exceeded; retry after ${new Date(pausedUntil).toISOString()}`,
    };
  }

  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (init?.token) {
    headers["PRIVATE-TOKEN"] = init.token;
  }
  const hasBody = init?.body !== undefined;
  if (hasBody) {
    headers["Content-Type"] = "application/json";
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${base}${normalizedPath}`;

  let response: Response;
  try {
    response = await net.fetch(url, {
      method: init?.method ?? "GET",
      headers,
      body: hasBody ? JSON.stringify(init?.body) : undefined,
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
        ? `GitLab API request timed out after ${REQUEST_TIMEOUT_MS}ms`
        : `GitLab API request failed: ${reason}`,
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
    `GitLab API request failed (HTTP ${response.status})`,
  );

  if (response.status === 429) {
    const retryAfter = Number(response.headers.get("retry-after") ?? 0);
    const until =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? Date.now() + retryAfter * 1000
        : Date.now() + 60_000;
    pausedHosts.set(
      base,
      Math.min(until, Date.now() + MAX_RATE_LIMIT_PAUSE_MS),
    );
    return {
      status: response.status,
      data: null,
      message: `GitLab API rate limit exceeded (HTTP 429): ${apiMessage}`,
    };
  }

  return { status: response.status, data: null, message: apiMessage };
};
