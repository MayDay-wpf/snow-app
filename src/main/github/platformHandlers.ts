import { ipcMain } from "electron";
import type { NativeBridge } from "../native/types";
import type {
  GitCiStatus,
  GitPrCreateInput,
  GitPrCreateResult,
  GitPrForBranchResult,
  GitPrListResult,
  GitPullRequestInfo,
  GitRemoteInfo,
  GitStageResult,
} from "../../preload/types/git";
import { remoteGetRemotes } from "../ssh/remoteGit";
import {
  githubFetch,
  parseRemote,
  resolveGithubToken,
  type ParsedRemote,
  type PlatformFetchResult,
} from "./githubApi";
import { gitlabFetch, readGitlabToken } from "./gitlabApi";

const PR_LIST_PER_PAGE = 50;
const PR_FOR_BRANCH_PER_PAGE = 10;
const CI_CONCURRENCY = 4;
const CI_FAILURE_CONCLUSIONS = new Set([
  "failure",
  "cancelled",
  "timed_out",
  "action_required",
]);
const CI_SUCCESS_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

const GITLAB_STATE_BY_STATE: Record<"open" | "closed" | "all", string> = {
  open: "opened",
  closed: "closed",
  all: "all",
};

type UnknownRecord = Record<string, unknown>;

const asRecord = (value: unknown): UnknownRecord | null =>
  value !== null && typeof value === "object" ? (value as UnknownRecord) : null;

const asString = (value: unknown): string =>
  typeof value === "string" ? value : "";

const asOptionalString = (value: unknown): string | null =>
  typeof value === "string" && value ? value : null;

const asNumber = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

const requireRepoPath = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Repository path is required");
  }
  return value.trim();
};

/** 取 origin 优先，依次解析 fetchUrl / pushUrl 得到受支持的远端。 */
const resolveRepoRemote = async (
  native: NativeBridge,
  repoPath: string,
): Promise<ParsedRemote | null> => {
  let remotes: GitRemoteInfo[];
  try {
    remotes = repoPath.startsWith("ssh://")
      ? await remoteGetRemotes(repoPath)
      : await native.gitRemotes(repoPath);
  } catch {
    return null;
  }
  if (!Array.isArray(remotes) || remotes.length === 0) return null;

  const ordered = [
    ...remotes.filter((remote) => remote.name === "origin"),
    ...remotes.filter((remote) => remote.name !== "origin"),
  ];
  for (const remote of ordered) {
    for (const url of [remote.fetchUrl, remote.pushUrl]) {
      if (!url) continue;
      const parsed = parseRemote(url);
      if (parsed) return parsed;
    }
  }
  return null;
};

/** 按 provider 读取对应 token 并调用平台 API。 */
const platformRequest = async <T>(
  remote: ParsedRemote,
  path: string,
  init?: { method?: string; body?: unknown },
): Promise<PlatformFetchResult<T>> => {
  if (remote.provider === "github") {
    return githubFetch<T>(path, {
      method: init?.method,
      body: init?.body,
      token: await resolveGithubToken(),
    });
  }
  return gitlabFetch<T>(path, {
    method: init?.method,
    body: init?.body,
    token: readGitlabToken(),
    host: remote.host,
  });
};

/**
 * 把平台 API 的失败响应转成可读消息。
 * 404 对私有仓库意味着「无令牌或令牌无权访问」，直接透出 "Not Found" 无法定位问题。
 */
const describePlatformFailure = (
  remote: ParsedRemote,
  result: PlatformFetchResult<unknown>,
  fallback: string,
): string => {
  const repoLabel = `${remote.owner}/${remote.repo}`;
  if (result.status === 404) {
    return remote.provider === "github"
      ? `GitHub 仓库 ${repoLabel} 不存在或无权访问（HTTP 404）。私有仓库请先执行 gh auth login，或设置 GITHUB_TOKEN / GH_TOKEN 环境变量。`
      : `GitLab 项目 ${repoLabel} 不存在或无权访问（HTTP 404）。私有项目请设置 GITLAB_TOKEN 环境变量。`;
  }
  if (result.status === 401) {
    return remote.provider === "github"
      ? "GitHub 认证失败（HTTP 401）：令牌无效或已过期，请重新执行 gh auth login 或更新 GITHUB_TOKEN / GH_TOKEN。"
      : "GitLab 认证失败（HTTP 401）：令牌无效或已过期，请更新 GITLAB_TOKEN。";
  }
  return result.message || fallback;
};

const mapGithubPull = (item: unknown): GitPullRequestInfo | null => {
  const record = asRecord(item);
  if (!record) return null;
  const head = asRecord(record.head);
  const base = asRecord(record.base);
  const user = asRecord(record.user);
  return {
    number: asNumber(record.number),
    title: asString(record.title),
    state: asString(record.state),
    url: asString(record.html_url),
    headRef: asString(head?.ref),
    baseRef: asString(base?.ref),
    author: asString(user?.login),
    updatedAt: asString(record.updated_at),
    isDraft: record.draft === true,
    provider: "github",
  };
};

const mapGitlabMergeRequest = (item: unknown): GitPullRequestInfo | null => {
  const record = asRecord(item);
  if (!record) return null;
  const author = asRecord(record.author);
  return {
    number: asNumber(record.iid),
    title: asString(record.title),
    state: asString(record.state),
    url: asString(record.web_url),
    headRef: asString(record.source_branch),
    baseRef: asString(record.target_branch),
    author: asString(author?.username),
    updatedAt: asString(record.updated_at),
    isDraft: record.work_in_progress === true || record.draft === true,
    provider: "gitlab",
  };
};

const fetchPullRequests = async (
  remote: ParsedRemote,
  state: "open" | "closed" | "all",
): Promise<GitPrListResult> => {
  const path =
    remote.provider === "github"
      ? `/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}/pulls?state=${state}&per_page=${PR_LIST_PER_PAGE}`
      : `/projects/${remote.path}/merge_requests?state=${GITLAB_STATE_BY_STATE[state]}&per_page=${PR_LIST_PER_PAGE}`;
  const result = await platformRequest<unknown>(remote, path);
  if (result.status < 200 || result.status >= 300) {
    return {
      items: [],
      error: describePlatformFailure(
        remote,
        result,
        `Failed to load pull requests (HTTP ${result.status})`,
      ),
    };
  }
  const items = Array.isArray(result.data) ? result.data : [];
  const mapper =
    remote.provider === "github" ? mapGithubPull : mapGitlabMergeRequest;
  return {
    items: items
      .map(mapper)
      .filter((item): item is GitPullRequestInfo => item !== null),
    error: null,
  };
};

const fetchPullRequestForBranch = async (
  remote: ParsedRemote,
  branch: string,
): Promise<GitPrForBranchResult> => {
  const path =
    remote.provider === "github"
      ? `/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}/pulls?head=${encodeURIComponent(`${remote.owner}:${branch}`)}&state=all&per_page=${PR_FOR_BRANCH_PER_PAGE}`
      : `/projects/${remote.path}/merge_requests?source_branch=${encodeURIComponent(branch)}&state=opened&per_page=${PR_FOR_BRANCH_PER_PAGE}`;
  const result = await platformRequest<unknown>(remote, path);
  if (result.status < 200 || result.status >= 300) {
    return {
      pr: null,
      error: describePlatformFailure(
        remote,
        result,
        `Failed to load pull request (HTTP ${result.status})`,
      ),
    };
  }
  const items = Array.isArray(result.data) ? result.data : [];
  const mapper =
    remote.provider === "github" ? mapGithubPull : mapGitlabMergeRequest;
  const list = items
    .map(mapper)
    .filter((item): item is GitPullRequestInfo => item !== null);
  if (list.length === 0) return { pr: null, error: null };
  if (remote.provider === "github") {
    return {
      pr: list.find((item) => item.state === "open") ?? list[0],
      error: null,
    };
  }
  return { pr: list[0], error: null };
};

const parsePrCreateInput = (input: unknown): GitPrCreateInput => {
  const record = asRecord(input);
  if (!record) {
    throw new Error("Pull request input is required");
  }
  const { title, body, head, base, draft } = record;
  if (typeof title !== "string" || !title.trim()) {
    throw new Error("Pull request title is required");
  }
  if (typeof head !== "string" || !head.trim()) {
    throw new Error("Pull request head branch is required");
  }
  if (typeof base !== "string" || !base.trim()) {
    throw new Error("Pull request base branch is required");
  }
  if (body !== undefined && body !== null && typeof body !== "string") {
    throw new Error("Pull request body must be a string");
  }
  if (draft !== undefined && draft !== null && typeof draft !== "boolean") {
    throw new Error("Pull request draft must be a boolean");
  }
  return {
    title: title.trim(),
    body: typeof body === "string" ? body : "",
    head: head.trim(),
    base: base.trim(),
    draft: draft === true,
  };
};

const createPullRequest = async (
  remote: ParsedRemote,
  input: GitPrCreateInput,
): Promise<GitPrCreateResult> => {
  const draft = input.draft === true;

  if (remote.provider === "github") {
    const result = await platformRequest<unknown>(
      remote,
      `/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}/pulls`,
      {
        method: "POST",
        body: {
          title: input.title,
          body: input.body,
          head: input.head,
          base: input.base,
          draft,
        },
      },
    );
    if (result.status >= 200 && result.status < 300) {
      const data = asRecord(result.data);
      const url = asOptionalString(data?.html_url);
      const number = typeof data?.number === "number" ? data.number : null;
      if (url) {
        return { success: true, message: "", url, number };
      }
      return {
        success: false,
        message: "Unexpected response from GitHub API",
        url: null,
        number: null,
      };
    }
    return {
      success: false,
      message: describePlatformFailure(
        remote,
        result,
        `Failed to create pull request (HTTP ${result.status})`,
      ),
      url: null,
      number: null,
    };
  }

  // GitLab 通过标题前缀标记 Draft，同时保留 draft 字段
  const title =
    draft && !/^draft:\s*/i.test(input.title)
      ? `Draft: ${input.title}`
      : input.title;
  const result = await platformRequest<unknown>(
    remote,
    `/projects/${remote.path}/merge_requests`,
    {
      method: "POST",
      body: {
        title,
        description: input.body,
        source_branch: input.head,
        target_branch: input.base,
        draft,
      },
    },
  );
  if (result.status >= 200 && result.status < 300) {
    const data = asRecord(result.data);
    const url = asOptionalString(data?.web_url);
    const number = typeof data?.iid === "number" ? data.iid : null;
    if (url) {
      return { success: true, message: "", url, number };
    }
    return {
      success: false,
      message: "Unexpected response from GitLab API",
      url: null,
      number: null,
    };
  }
  return {
    success: false,
    message: describePlatformFailure(
      remote,
      result,
      `Failed to create merge request (HTTP ${result.status})`,
    ),
    url: null,
    number: null,
  };
};

const mergePullRequest = async (
  remote: ParsedRemote,
  number: number,
  method: "merge" | "squash" | "rebase",
): Promise<GitStageResult> => {
  if (remote.provider === "github") {
    const result = await platformRequest<unknown>(
      remote,
      `/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}/pulls/${number}/merge`,
      { method: "PUT", body: { merge_method: method } },
    );
    if (result.status >= 200 && result.status < 300) {
      const data = asRecord(result.data);
      if (data?.merged === false) {
        return {
          success: false,
          message: asString(data?.message) || "Pull request was not merged",
        };
      }
      return { success: true, message: asString(data?.message) };
    }
    return {
      success: false,
      message: describePlatformFailure(
        remote,
        result,
        `Failed to merge pull request (HTTP ${result.status})`,
      ),
    };
  }

  const body: Record<string, unknown> = {};
  if (method === "squash") {
    body.squash = true;
  }
  const result = await platformRequest<unknown>(
    remote,
    `/projects/${remote.path}/merge_requests/${number}/merge`,
    { method: "PUT", body },
  );
  if (result.status >= 200 && result.status < 300) {
    const data = asRecord(result.data);
    return {
      success: true,
      message:
        asString(data?.state) === "merged" ? "Merged" : asString(data?.message),
    };
  }
  return {
    success: false,
    message: describePlatformFailure(
      remote,
      result,
      `Failed to merge merge request (HTTP ${result.status})`,
    ),
  };
};

type CheckRunInfo = {
  name: string;
  status: string;
  conclusion: string;
  url: string | null;
};

const parseCheckRuns = (data: unknown): CheckRunInfo[] => {
  const record = asRecord(data);
  const raw = record?.check_runs;
  if (!Array.isArray(raw)) return [];
  const runs: CheckRunInfo[] = [];
  for (const item of raw) {
    const entry = asRecord(item);
    if (!entry) continue;
    runs.push({
      name: asString(entry.name),
      status: asString(entry.status),
      conclusion: asString(entry.conclusion),
      url: asOptionalString(entry.html_url),
    });
  }
  return runs;
};

const noneCiStatus = (): GitCiStatus => ({
  state: "none",
  description: null,
  url: null,
});

const summarizeCheckRuns = (runs: CheckRunInfo[]): GitCiStatus => {
  if (runs.length === 0) return noneCiStatus();

  const failed = runs.find((run) => CI_FAILURE_CONCLUSIONS.has(run.conclusion));
  if (failed) {
    return {
      state: "failure",
      description: failed.name || null,
      url: failed.url,
    };
  }

  const allPassed = runs.every(
    (run) =>
      run.status === "completed" && CI_SUCCESS_CONCLUSIONS.has(run.conclusion),
  );
  if (allPassed) {
    const only = runs.length === 1 ? runs[0] : null;
    return {
      state: "success",
      description: only?.name || null,
      url: only?.url ?? null,
    };
  }

  const pending =
    runs.find(
      (run) =>
        run.status !== "completed" ||
        !CI_SUCCESS_CONCLUSIONS.has(run.conclusion),
    ) ?? runs[0];
  return {
    state: "pending",
    description: pending.name || null,
    url: pending.url,
  };
};

const fetchCommitCiStatus = async (
  remote: ParsedRemote,
  sha: string,
): Promise<GitCiStatus> => {
  const path = `/repos/${encodeURIComponent(remote.owner)}/${encodeURIComponent(remote.repo)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`;
  const result = await platformRequest<unknown>(remote, path);
  if (result.status < 200 || result.status >= 300) {
    // 422 "No commit found for SHA"：提交刚推送时 GitHub 可能尚未索引，按无 CI 处理。
    if (result.status === 422 && /no commit found for sha/i.test(result.message)) {
      return noneCiStatus();
    }
    return {
      state: "error",
      description: describePlatformFailure(
        remote,
        result,
        `Failed to load CI status (HTTP ${result.status})`,
      ),
      url: null,
    };
  }
  return summarizeCheckRuns(parseCheckRuns(result.data));
};

const mapWithConcurrency = async <T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const run = async (): Promise<void> => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]);
    }
  };
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => run(),
  );
  await Promise.all(runners);
  return results;
};

const buildCiStatuses = async (
  native: NativeBridge,
  repoPath: string,
  refs: unknown,
): Promise<Record<string, GitCiStatus>> => {
  if (!Array.isArray(refs) || refs.some((ref) => typeof ref !== "string")) {
    throw new Error("refs must be an array of strings");
  }

  const entries: { key: string; sha: string }[] = [];
  const seen = new Set<string>();
  for (const raw of refs as string[]) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    entries.push({ key: raw, sha: raw.trim() });
  }

  const outcome: Record<string, GitCiStatus> = {};
  if (entries.length === 0) return outcome;

  const remote = await resolveRepoRemote(native, repoPath);
  // v1 不做 GitLab CI；非 GitHub 远端一律返回 none
  if (!remote || remote.provider !== "github") {
    for (const entry of entries) {
      outcome[entry.key] = noneCiStatus();
    }
    return outcome;
  }

  const githubRemote = remote;
  const statuses = await mapWithConcurrency(
    entries,
    CI_CONCURRENCY,
    async (entry): Promise<GitCiStatus> => {
      if (!entry.sha) return noneCiStatus();
      try {
        return await fetchCommitCiStatus(githubRemote, entry.sha);
      } catch (error) {
        return {
          state: "error",
          description: error instanceof Error ? error.message : String(error),
          url: null,
        };
      }
    },
  );
  entries.forEach((entry, index) => {
    outcome[entry.key] = statuses[index];
  });
  return outcome;
};

/** 注册 GitHub/GitLab 平台相关 IPC（PR/MR 与 CI 状态）。 */
export function registerPlatformGitHandlers(native: NativeBridge): void {
  ipcMain.handle(
    "git:pr-list",
    async (
      _event,
      repoPath: unknown,
      state?: unknown,
    ): Promise<GitPrListResult> => {
      const path = requireRepoPath(repoPath);
      let normalizedState: "open" | "closed" | "all" = "open";
      if (state !== undefined && state !== null) {
        if (state !== "open" && state !== "closed" && state !== "all") {
          throw new Error("Invalid pull request state");
        }
        normalizedState = state;
      }
      const remote = await resolveRepoRemote(native, path);
      if (!remote) return { items: [], error: null };
      return fetchPullRequests(remote, normalizedState);
    },
  );

  ipcMain.handle(
    "git:pr-for-branch",
    async (
      _event,
      repoPath: unknown,
      branch: unknown,
    ): Promise<GitPrForBranchResult> => {
      const path = requireRepoPath(repoPath);
      if (typeof branch !== "string" || !branch.trim()) {
        throw new Error("Branch name is required");
      }
      const remote = await resolveRepoRemote(native, path);
      if (!remote) return { pr: null, error: null };
      return fetchPullRequestForBranch(remote, branch.trim());
    },
  );

  ipcMain.handle(
    "git:pr-create",
    async (_event, repoPath: unknown, input: unknown) => {
      const path = requireRepoPath(repoPath);
      const normalizedInput = parsePrCreateInput(input);
      const remote = await resolveRepoRemote(native, path);
      if (!remote) {
        return {
          success: false,
          message: "No GitHub or GitLab remote found",
          url: null,
          number: null,
        };
      }
      return createPullRequest(remote, normalizedInput);
    },
  );

  ipcMain.handle(
    "git:pr-merge",
    async (_event, repoPath: unknown, number: unknown, method?: unknown) => {
      const path = requireRepoPath(repoPath);
      if (
        typeof number !== "number" ||
        !Number.isInteger(number) ||
        number <= 0
      ) {
        throw new Error("Invalid pull request number");
      }
      let normalizedMethod: "merge" | "squash" | "rebase" = "merge";
      if (method !== undefined && method !== null) {
        if (method !== "merge" && method !== "squash" && method !== "rebase") {
          throw new Error("Invalid merge method");
        }
        normalizedMethod = method;
      }
      const remote = await resolveRepoRemote(native, path);
      if (!remote) {
        return { success: false, message: "No GitHub or GitLab remote found" };
      }
      return mergePullRequest(remote, number, normalizedMethod);
    },
  );

  ipcMain.handle(
    "git:ci-status",
    async (_event, repoPath: unknown, refs: unknown) => {
      const path = requireRepoPath(repoPath);
      return buildCiStatuses(native, path, refs);
    },
  );
}
