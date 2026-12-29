import {
  executeSshCommand,
  listSshDirectory,
  parseSshUrl,
  SshOperationError,
  type SshDirectoryEntry,
} from "./sshManager";
import {
  buildRemoteWorkspaceUri,
  normalizeRemotePath,
  withSshSession,
} from "./remoteWorkspaceCommand";
import { quoteRemoteShellPath, shellQuote } from "./remoteShellPath";
import type {
  GitBlameLine,
  GitBranch,
  GitBranchDivergence,
  GitCheckoutResult,
  GitCommitFile,
  GitCommitSignature,
  GitCommitStat,
  GitCommitResult,
  GitDiffResult,
  GitFetchSummary,
  GitFileDiffStat,
  GitFileStatus,
  GitHeadInfo,
  GitIdentity,
  GitLogEntry,
  GitLogFilter,
  GitOperationState,
  GitPushPullResult,
  GitReflogEntry,
  GitRemoteInfo,
  GitRepoInfo,
  GitStashEntry,
  GitStageResult,
  GitStatusResult,
  GitTagInfo,
  GitWorktree,
  RebaseStep,
} from "../../preload";

// Timeout for network operations (push/pull/fetch). These may hang on a
// flaky connection; without a bound the UI action spinner would spin forever.
const NETWORK_OP_TIMEOUT_MS = 120_000;

// Maximum recursion depth when discovering git repositories over SFTP.
// Each directory level costs one SFTP round-trip, so keep it bounded.
const MAX_DISCOVERY_DEPTH = 10;

// Directories that should never be traversed during repo discovery —
// mirrors `is_skip_dir` in native/src/storage/services/git.rs.
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".cache",
  ".gradle",
  "__pycache__",
  ".venv",
  "venv",
  ".idea",
  ".vscode",
  "Pods",
  ".swiftpm",
  ".build",
]);

// 目录扫描的错误分类：`git status` 在非仓库目录下的固定回答，只有这种结果
// 才允许降级为「不是仓库」；其余错误必须向上抛出，避免把可用仓库误判为空。
const NOT_A_GIT_REPO_PATTERN = /not a git repository|not a git work tree/i;

// 远程子树读取失败里「无权限 / 不存在」属于可以跳过的目录（/root、/proc、
// 扫描期间被删除等）；会话失效、传输中断等必须让整次扫描失败。
const SKIPPABLE_DIRECTORY_ERROR_PATTERN =
  /permission denied|no such file|not found|not a directory/i;

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// ===== Command execution =====

// 远程 git 命令前缀：与 Rust build_git_command 保持一致
const buildRemoteGitCommand = (args: string[]): string =>
  [
    "git",
    "-c",
    "core.quotepath=false",
    "-c",
    "safe.directory=*",
    "-c",
    "color.ui=false",
    ...args.map(shellQuote),
  ].join(" ");

/**
 * Runs a git command on the remote host via SSH. Rejects with the remote
 * stderr when git exits non-zero — same semantics as `run_git` in the
 * Rust backend. `safe.directory=*` is passed so repos owned by another
 * user (e.g. root-owned repos) are not rejected by git's dubious-ownership
 * check, keeping behaviour consistent with the local backend.
 */
export const runRemoteGit = (
  workspacePath: string,
  args: string[],
): Promise<string> =>
  withSshSession(workspacePath, async (sessionId, remotePath) => {
    return executeSshCommand(
      sessionId,
      `cd -- ${quoteRemoteShellPath(remotePath)} && ${buildRemoteGitCommand(args)}`,
    );
  });

/**
 * Like `runRemoteGit` but returns stdout regardless of exit code (the
 * shell wrapper swallows failures) — mirrors `run_git_raw` in the Rust
 * backend. Used where git exits non-zero in normal operation, e.g.
 * `git log` on an empty repo or `git diff --no-index` for new files.
 */
const runRemoteGitRaw = (
  workspacePath: string,
  args: string[],
): Promise<string> =>
  withSshSession(workspacePath, async (sessionId, remotePath) => {
    return executeSshCommand(
      sessionId,
      `cd -- ${quoteRemoteShellPath(remotePath)} && (${buildRemoteGitCommand(args)}) || true`,
    );
  });

// 带 stdin 的远程 git 执行（git apply - 等需要管道输入的场景）
const runRemoteGitWithStdin = (
  workspacePath: string,
  args: string[],
  stdin: string,
): Promise<string> =>
  withSshSession(workspacePath, async (sessionId, remotePath) => {
    return executeSshCommand(
      sessionId,
      `cd -- ${quoteRemoteShellPath(remotePath)} && ${buildRemoteGitCommand(args)}`,
      { stdin },
    );
  });

// 远程 sh 脚本：脚本经 shellQuote 传入，args 作为位置参数 $1 起；stdin 可选
const runRemoteShellScript = (
  workspacePath: string,
  script: string,
  args: string[] = [],
  stdin?: string,
): Promise<string> =>
  withSshSession(workspacePath, async (sessionId, remotePath) => {
    const command = [
      "cd --",
      quoteRemoteShellPath(remotePath),
      "&& sh -c",
      shellQuote(script),
      "snow-remote-git",
      ...args.map(shellQuote),
    ].join(" ");
    return executeSshCommand(
      sessionId,
      command,
      stdin !== undefined ? { stdin } : undefined,
    );
  });

const withNetworkTimeout = <T>(promise: Promise<T>): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(
        () =>
          reject(
            new Error(
              `Remote git operation timed out after ${NETWORK_OP_TIMEOUT_MS}ms`,
            ),
          ),
        NETWORK_OP_TIMEOUT_MS,
      );
    }),
  ]);

// ===== Parsing helpers (mirror native/src/storage/services/git.rs) =====

const parseStatusChar = (c: string): string => (c === " " ? "" : c);

const deriveDisplayStatus = (
  indexStatus: string,
  workdirStatus: string,
): string => {
  if (indexStatus === "R") {
    return "R";
  }
  if (indexStatus === "C") {
    return "C";
  }
  if (workdirStatus === "?") {
    return "U";
  }
  if (workdirStatus === "!") {
    return "I";
  }
  if (indexStatus === "A") {
    return "A";
  }
  if (indexStatus === "M") {
    return "M";
  }
  if (indexStatus === "D") {
    return "D";
  }
  if (workdirStatus === "M") {
    return "M";
  }
  if (workdirStatus === "D") {
    return "D";
  }
  if (indexStatus && workdirStatus) {
    return "MM";
  }
  if (indexStatus) {
    return indexStatus;
  }
  if (workdirStatus) {
    return workdirStatus;
  }
  return "?";
};

type PorcelainEntry = {
  index: string;
  workdir: string;
  path: string;
  oldPath: string | null;
};

// 解析 `git status --porcelain=v1 -z`（与 Rust parse_porcelain_z 一致）：R/C 条目的原路径是紧随其后的一段。
const parsePorcelainZ = (
  output: string,
): { header: string | null; entries: PorcelainEntry[] } => {
  let header: string | null = null;
  const entries: PorcelainEntry[] = [];
  const parts = output.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.startsWith("## ")) {
      header = part.slice(3);
      continue;
    }
    if (part.length < 4 || part[2] !== " ") {
      continue;
    }
    const index = part[0];
    const workdir = part[1];
    const isRenameOrCopy = /[RC]/.test(index) || /[RC]/.test(workdir);
    const oldPath = isRenameOrCopy ? (parts[++i] ?? null) : null;
    entries.push({ index, workdir, path: part.slice(3), oldPath });
  }
  return { header, entries };
};

// ===== Public API (signatures mirror native git exports) =====

export const remoteGetGitStatus = async (
  workspacePath: string,
): Promise<GitStatusResult> => {
  const emptyResult = (): GitStatusResult => ({
    isRepo: false,
    currentBranch: "",
    upstream: null,
    ahead: 0,
    behind: 0,
    files: [],
    stagedCount: 0,
    unstagedCount: 0,
    untrackedCount: 0,
    statusLimitHit: false,
  });

  let statusOut: string;
  try {
    statusOut = await runRemoteGit(workspacePath, [
      "status",
      "--porcelain=v1",
      "-z",
      "-b",
      "--find-renames",
      "-uall",
    ]);
  } catch (error) {
    // 非仓库目录 git 会明确回答 "not a git repository"；连接中断、命令超时、
    // 远端缺少 git 等错误必须向上抛出，不能伪装成「不是 Git 仓库」。
    if (NOT_A_GIT_REPO_PATTERN.test(errorText(error))) {
      return emptyResult();
    }
    throw error;
  }

  const { header, entries } = parsePorcelainZ(statusOut);

  let currentBranch = "";
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFileStatus[] = [];

  if (header !== null) {
    const branchPart = header;

    // Parse upstream: "## main...origin/main [ahead 1, behind 2]"
    const ellipsisIdx = branchPart.indexOf("...");
    if (ellipsisIdx >= 0) {
      const after = branchPart.slice(ellipsisIdx + 3);
      const upstreamName = after.split(/\s+/)[0] ?? "";
      if (upstreamName) {
        upstream = upstreamName;
      }
    }

    // Parse ahead/behind counts
    const lower = branchPart.toLowerCase();
    const aheadIdx = lower.indexOf("ahead ");
    if (aheadIdx >= 0) {
      const rest = branchPart.slice(aheadIdx + 6);
      const match = rest.match(/^\d+/);
      if (match) {
        ahead = Number(match[0]);
      }
    }
    const behindIdx = lower.indexOf("behind ");
    if (behindIdx >= 0) {
      const rest = branchPart.slice(behindIdx + 7);
      const match = rest.match(/^\d+/);
      if (match) {
        behind = Number(match[0]);
      }
    }

    // Parse branch name
    const branchNameRaw =
      ellipsisIdx >= 0
        ? branchPart.slice(0, ellipsisIdx)
        : (branchPart.split(" ")[0] ?? "");
    currentBranch = branchNameRaw.startsWith("HEAD") ? "HEAD" : branchNameRaw;
  }

  for (const entry of entries) {
    files.push({
      path: entry.path,
      oldPath: entry.oldPath,
      indexStatus: entry.index,
      workdirStatus: entry.workdir,
      status: deriveDisplayStatus(
        parseStatusChar(entry.index),
        parseStatusChar(entry.workdir),
      ),
    });
  }

  let stagedCount = 0;
  let unstagedCount = 0;
  let untrackedCount = 0;

  for (const f of files) {
    if (f.workdirStatus === "?" || f.workdirStatus === "!") {
      untrackedCount += 1;
    } else {
      if (f.indexStatus && f.indexStatus !== " " && f.indexStatus !== "?") {
        stagedCount += 1;
      }
      if (
        f.workdirStatus &&
        f.workdirStatus !== " " &&
        f.workdirStatus !== "?"
      ) {
        unstagedCount += 1;
      }
    }
  }

  return {
    isRepo: true,
    currentBranch,
    upstream,
    ahead,
    behind,
    files,
    stagedCount,
    unstagedCount,
    untrackedCount,
    statusLimitHit: false,
  };
};

/** 轻量 HEAD 查询（与 Rust get_git_head 一致）：一次 SSH 往返，不扫描工作区。 */
export const remoteGetGitHead = (workspacePath: string): Promise<GitHeadInfo> =>
  withSshSession(workspacePath, async (sessionId, remotePath) => {
    const git = "git -c core.quotepath=false -c safe.directory=*";
    try {
      const output = await executeSshCommand(
        sessionId,
        `cd -- ${quoteRemoteShellPath(remotePath)} && ${git} rev-parse --git-dir >/dev/null && (${git} symbolic-ref --short -q HEAD || echo HEAD)`,
      );
      return { isRepo: true, currentBranch: output.trim() || "HEAD" };
    } catch (error) {
      if (NOT_A_GIT_REPO_PATTERN.test(errorText(error))) {
        return { isRepo: false, currentBranch: "" };
      }
      throw error;
    }
  });

const parseTrackInfo = (
  track: string,
): { ahead: number; behind: number; isGone: boolean } => {
  let ahead = 0;
  let behind = 0;
  let isGone = false;

  for (const part of track.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "gone") {
      isGone = true;
    } else if (trimmed.startsWith("ahead ")) {
      const num = parseInt(trimmed.slice("ahead ".length).trim(), 10);
      if (!Number.isNaN(num)) ahead = num;
    } else if (trimmed.startsWith("behind ")) {
      const num = parseInt(trimmed.slice("behind ".length).trim(), 10);
      if (!Number.isNaN(num)) behind = num;
    }
  }

  return { ahead, behind, isGone };
};

export const remoteGetGitWorktrees = async (
  workspacePath: string,
): Promise<GitWorktree[]> => {
  let output: string;
  try {
    output = await runRemoteGit(workspacePath, [
      "worktree",
      "list",
      "--porcelain",
    ]);
  } catch {
    return [];
  }

  const worktrees: GitWorktree[] = [];
  let currentPath: string | null = null;
  let currentHead: string | null = null;
  let currentBranch: string | null = null;
  let isLocked = false;
  let lockReason: string | null = null;
  let isPrunable = false;

  const normalizedWorkspace = workspacePath
    .replace(/\\/g, "/")
    .replace(/\/+$/, "")
    .toLowerCase();

  for (const rawLine of output.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (currentPath && currentHead) {
        const normPath = currentPath
          .replace(/\\/g, "/")
          .replace(/\/+$/, "")
          .toLowerCase();
        worktrees.push({
          path: currentPath,
          head: currentHead,
          branch: currentBranch,
          isCurrent: normPath === normalizedWorkspace,
          isLocked,
          lockReason,
          isPrunable,
        });
        currentPath = null;
        currentHead = null;
        currentBranch = null;
        isLocked = false;
        lockReason = null;
        isPrunable = false;
      }
      continue;
    }

    if (trimmed.startsWith("worktree ")) {
      currentPath = trimmed.slice("worktree ".length).trim();
    } else if (trimmed.startsWith("HEAD ")) {
      currentHead = trimmed.slice("HEAD ".length).trim();
    } else if (trimmed.startsWith("branch ")) {
      const branchRef = trimmed.slice("branch ".length).trim();
      currentBranch = branchRef.startsWith("refs/heads/")
        ? branchRef.slice("refs/heads/".length)
        : branchRef;
    } else if (trimmed.startsWith("locked")) {
      isLocked = true;
      if (trimmed.startsWith("locked ")) {
        lockReason = trimmed.slice("locked ".length).trim();
      }
    } else if (trimmed.startsWith("prunable")) {
      isPrunable = true;
    }
  }

  if (currentPath && currentHead) {
    const normPath = currentPath
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
    worktrees.push({
      path: currentPath,
      head: currentHead,
      branch: currentBranch,
      isCurrent: normPath === normalizedWorkspace,
      isLocked,
      lockReason,
      isPrunable,
    });
  }

  return worktrees;
};

export const remoteGetGitBranches = async (
  workspacePath: string,
): Promise<GitBranch[]> => {
  const worktreesPromise = remoteGetGitWorktrees(workspacePath).catch(() => []);
  let output: string;
  try {
    output = await runRemoteGit(workspacePath, [
      "branch",
      "--list",
      "--all",
      "--format=%(HEAD)\t%(refname)\t%(refname:short)\t%(upstream:short)\t%(upstream:track,nobracket)",
    ]);
  } catch {
    return [];
  }

  const worktrees = await worktreesPromise;
  const branchToWorktree = new Map<string, string>();
  for (const wt of worktrees) {
    if (wt.branch) {
      branchToWorktree.set(wt.branch, wt.path);
    }
  }

  const branches: GitBranch[] = [];

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/[\r\n]+$/, "");
    if (!line.trim()) {
      continue;
    }

    const parts = line.split("\t");
    if (parts.length < 2) {
      continue;
    }

    const isCurrent = parts[0].includes("*");
    const refname = parts[1].trim();
    const upstreamRaw = parts[3]?.trim() ?? "";
    const trackRaw = parts[4]?.trim() ?? "";

    // 排除空引用、本地 HEAD 符号引用以及远程 HEAD 符号引用（如 refs/remotes/origin/HEAD）
    if (!refname || refname === "HEAD" || refname.endsWith("/HEAD")) {
      continue;
    }

    if (refname.startsWith("refs/heads/")) {
      const name = refname.slice("refs/heads/".length);
      if (!name) {
        continue;
      }
      const { ahead, behind, isGone } = parseTrackInfo(trackRaw);
      branches.push({
        name,
        isCurrent,
        isRemote: false,
        remoteName: null,
        upstream: upstreamRaw || null,
        ahead,
        behind,
        isGone,
        worktreePath: branchToWorktree.get(name) ?? null,
      });
    } else if (refname.startsWith("refs/remotes/")) {
      const remotesPart = refname.slice("refs/remotes/".length);
      if (!remotesPart) {
        continue;
      }
      const slashIdx = remotesPart.indexOf("/");
      if (slashIdx <= 0) {
        continue;
      }
      const remoteName = remotesPart.slice(0, slashIdx);
      const branchName = remotesPart.slice(slashIdx + 1);
      if (branchName === "HEAD") {
        continue;
      }
      branches.push({
        name: remotesPart,
        isCurrent,
        isRemote: true,
        remoteName,
        upstream: null,
        ahead: 0,
        behind: 0,
        isGone: false,
        worktreePath: null,
      });
    }
  }

  return branches;
};

export const remoteGetGitIdentity = async (
  workspacePath: string,
): Promise<GitIdentity> => {
  const emptyResult = (error: string): GitIdentity => ({
    isRepo: false,
    repoPath: "",
    name: "",
    email: "",
    remoteUrl: "",
    hasIdentity: false,
    error,
  });

  let topLevel: string;
  try {
    topLevel = (
      await runRemoteGit(workspacePath, ["rev-parse", "--show-toplevel"])
    ).trim();
  } catch {
    return emptyResult("not a git repository");
  }
  if (!topLevel) {
    return emptyResult("not a git repository");
  }

  const name = (
    await runRemoteGitRaw(workspacePath, ["config", "user.name"])
  ).trim();
  const email = (
    await runRemoteGitRaw(workspacePath, ["config", "user.email"])
  ).trim();
  const remoteUrl = (
    await runRemoteGitRaw(workspacePath, ["remote", "get-url", "origin"])
  ).trim();

  const remoteRootPath = normalizeRemotePath(
    parseSshUrl(workspacePath).remotePath,
  );

  return {
    isRepo: true,
    repoPath: buildRemoteWorkspaceUri(workspacePath, topLevel, remoteRootPath),
    name,
    email,
    remoteUrl,
    hasIdentity: Boolean(name && email),
    error: null,
  };
};

export const remoteStageFiles = async (
  workspacePath: string,
  filePaths: string[],
): Promise<GitStageResult> => {
  if (filePaths.length === 0) {
    return { success: true, message: "No files to stage" };
  }
  try {
    await runRemoteGit(workspacePath, ["add", "--", ...filePaths]);
    return { success: true, message: "Files staged successfully" };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remoteUnstageFiles = async (
  workspacePath: string,
  filePaths: string[],
): Promise<GitStageResult> => {
  if (filePaths.length === 0) {
    return { success: true, message: "No files to unstage" };
  }
  try {
    await runRemoteGit(workspacePath, ["reset", "HEAD", "--", ...filePaths]);
    return { success: true, message: "Files unstaged successfully" };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remoteStageAll = async (
  workspacePath: string,
): Promise<GitStageResult> => {
  try {
    await runRemoteGit(workspacePath, ["add", "--all"]);
    return { success: true, message: "All changes staged" };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remoteUnstageAll = async (
  workspacePath: string,
): Promise<GitStageResult> => {
  try {
    await runRemoteGit(workspacePath, ["reset", "HEAD"]);
    return { success: true, message: "All changes unstaged" };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remoteCommitChanges = async (
  workspacePath: string,
  message: string,
): Promise<GitCommitResult> => {
  if (!message.trim()) {
    return {
      success: false,
      message: "Commit message is required",
      hash: null,
    };
  }

  try {
    await runRemoteGit(workspacePath, ["commit", "-m", message]);
    let hash: string | null = null;
    try {
      const head = (
        await runRemoteGit(workspacePath, ["rev-parse", "HEAD"])
      ).trim();
      hash = head.length >= 8 ? head.slice(0, 8) : head;
    } catch {
      // hash lookup is best-effort
    }
    return { success: true, message: "Commit successful", hash };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
      hash: null,
    };
  }
};

export const remoteGetRemotes = async (
  workspacePath: string,
): Promise<GitRemoteInfo[]> => {
  try {
    const stdout = await runRemoteGit(workspacePath, ["remote", "-v"]);
    const lines = stdout.split("\n");
    const remotesMap = new Map<
      string,
      { fetchUrl?: string; pushUrl?: string }
    >();
    const order: string[] = [];
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 2) continue;
      const name = parts[0];
      const url = parts[1];
      const kind = parts[2] || "";
      if (!remotesMap.has(name)) {
        order.push(name);
        remotesMap.set(name, {});
      }
      const entry = remotesMap.get(name)!;
      if (kind.includes("fetch")) {
        entry.fetchUrl = url;
      } else if (kind.includes("push")) {
        entry.pushUrl = url;
      } else {
        if (!entry.fetchUrl) entry.fetchUrl = url;
        if (!entry.pushUrl) entry.pushUrl = url;
      }
    }
    return order.map((name) => {
      const entry = remotesMap.get(name)!;
      return {
        name,
        fetchUrl: entry.fetchUrl ?? entry.pushUrl ?? null,
        pushUrl: entry.pushUrl ?? entry.fetchUrl ?? null,
      };
    });
  } catch {
    return [];
  }
};

export const remotePushChanges = async (
  workspacePath: string,
  remote?: string,
  branch?: string,
  setUpstream?: boolean,
): Promise<GitPushPullResult> => {
  try {
    const args = ["push"];
    if (setUpstream) {
      args.push("-u");
    }
    if (remote && remote.trim()) {
      args.push(remote.trim());
      if (branch && branch.trim()) {
        args.push(branch.trim());
      }
    }
    const stdout = await withNetworkTimeout(runRemoteGit(workspacePath, args));
    const message = stdout.trim() ? stdout.trim() : "Push successful";
    return { success: true, message };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remotePullChanges = async (
  workspacePath: string,
  remote?: string,
  branch?: string,
): Promise<GitPushPullResult> => {
  try {
    const args = ["pull"];
    if (remote && remote.trim()) {
      args.push(remote.trim());
      if (branch && branch.trim()) {
        args.push(branch.trim());
      }
    }
    const stdout = await withNetworkTimeout(runRemoteGit(workspacePath, args));
    const message = stdout.trim() ? stdout.trim() : "Pull successful";
    return { success: true, message };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remoteFetchRemote = async (
  workspacePath: string,
): Promise<GitPushPullResult> => {
  try {
    const hasRemote = (await runRemoteGit(workspacePath, ["remote"])).trim();
    if (!hasRemote) {
      return { success: true, message: "No remote configured" };
    }
    await withNetworkTimeout(
      runRemoteGit(workspacePath, ["fetch", "--quiet", "--prune"]),
    );
    return { success: true, message: "Fetch successful" };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remoteCheckoutBranch = async (
  workspacePath: string,
  branchName: string,
): Promise<GitCheckoutResult> => {
  const trimmed = branchName.trim();
  if (!trimmed) {
    return { success: false, message: "Branch name cannot be empty" };
  }

  const tryCheckout = async (name: string): Promise<GitCheckoutResult> => {
    try {
      await runRemoteGit(workspacePath, ["checkout", name]);
      return { success: true, message: `Switched to ${name}` };
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  const refExists = async (ref: string): Promise<boolean> => {
    try {
      await runRemoteGit(workspacePath, [
        "show-ref",
        "--verify",
        "--quiet",
        ref,
      ]);
      return true;
    } catch {
      return false;
    }
  };

  // 1. 本地分支优先：支持带 '/' 的本地分支名（如 fix/xxx）
  if (await refExists(`refs/heads/${trimmed}`)) {
    return tryCheckout(trimmed);
  }

  // 2. 远程分支：创建或切换对应本地跟踪分支
  if (await refExists(`refs/remotes/${trimmed}`)) {
    const slashIdx = trimmed.indexOf("/");
    const localName = slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed;
    if (localName) {
      if (await refExists(`refs/heads/${localName}`)) {
        const localResult = await tryCheckout(localName);
        if (localResult.success) {
          return localResult;
        }
      }
      try {
        await runRemoteGit(workspacePath, [
          "checkout",
          "-b",
          localName,
          trimmed,
        ]);
        return {
          success: true,
          message: `Switched to ${localName} (tracking ${trimmed})`,
        };
      } catch (err) {
        return {
          success: false,
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  // 3. 兜底直接 checkout
  return tryCheckout(trimmed);
};

export const remoteCreateBranch = async (
  workspacePath: string,
  branchName: string,
): Promise<GitCheckoutResult> => {
  try {
    await runRemoteGit(workspacePath, ["checkout", "-b", branchName]);
    return { success: true, message: `Created and switched to ${branchName}` };
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
};

/** 已知图片扩展名。对这些文件不做 `--text` 强制文本 diff：二进制内容
 *  按文本输出会产生巨大乱码 patch，渲染端解析会卡死。 */
const IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "bmp",
  "webp",
  "ico",
  "svg",
  "tif",
  "tiff",
  "avif",
]);

const isImagePath = (filePath: string): boolean => {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTENSIONS.has(ext);
};

export const remoteGetFileDiff = async (
  workspacePath: string,
  filePath: string,
  staged: boolean,
): Promise<GitDiffResult> => {
  // `--no-ext-diff` 保证输出是标准 patch：远端 gitconfig 配置了
  // `diff.external` / `GIT_EXTERNAL_DIFF` 时，外部程序会产出无法解析的内容。
  const diffArgs = staged
    ? ["diff", "--cached", "--no-ext-diff", "--", filePath]
    : ["diff", "--no-ext-diff", "--", filePath];

  try {
    let stdout = await runRemoteGit(workspacePath, diffArgs);

    if (stdout.includes("Binary files")) {
      // 图片扩展名：直接判定为二进制，绝不 `--text` 重试
      // （会 dump 出巨大乱码 patch，渲染端解析卡死）。
      if (isImagePath(filePath)) {
        return {
          content: "Binary file - diff not available",
          isBinary: true,
          error: "",
        };
      }
      // Git's heuristic may falsely flag text files as binary (e.g. files
      // containing NUL bytes). Retry with --text to force a text-mode diff.
      const textArgs = staged
        ? ["diff", "--cached", "--text", "--no-ext-diff", "--", filePath]
        : ["diff", "--text", "--no-ext-diff", "--", filePath];
      let textDiff = "";
      try {
        textDiff = await runRemoteGit(workspacePath, textArgs);
      } catch {
        // keep empty
      }
      if (textDiff) {
        return { content: textDiff, isBinary: false, error: "" };
      }
      return {
        content: "Binary file - diff not available",
        isBinary: true,
        error: "",
      };
    }

    // No diff and not staged: the file may be untracked (new). Generate a
    // full-file diff via `git diff --no-index /dev/null <file>`, which
    // exits with code 1 when files differ — handled by runRemoteGitRaw.
    if (!staged && !stdout) {
      if (isImagePath(filePath)) {
        return {
          content: "Binary file - diff not available",
          isBinary: true,
          error: "",
        };
      }
      const fullDiff = await runRemoteGitRaw(workspacePath, [
        "diff",
        "--no-index",
        "--text",
        "/dev/null",
        filePath,
      ]);
      if (fullDiff) {
        return { content: fullDiff, isBinary: false, error: "" };
      }
    }

    return { content: stdout, isBinary: false, error: "" };
  } catch (err) {
    // 请求失败时返回结构化错误（content 为空），前端据此显示「加载失败」
    // 提示，而不是把错误消息当成 diff 内容渲染成空白。
    return {
      content: "",
      isBinary: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

export const remoteDiscardChanges = async (
  workspacePath: string,
  filePaths: string[],
): Promise<GitStageResult> => {
  if (filePaths.length === 0) {
    return { success: true, message: "No files to discard" };
  }

  // Partition into untracked ("?" workdir status) and tracked files, then
  // `git clean` the former and `git checkout --` the latter — mirrors the
  // Rust backend implementation.
  let statusOutput: string;
  try {
    statusOutput = await runRemoteGit(workspacePath, [
      "status",
      "--porcelain",
      "-z",
      "-uall",
    ]);
  } catch (err) {
    return {
      success: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }

  const pathSet = new Set(filePaths);
  const untracked: string[] = [];
  const tracked: string[] = [];

  for (const entry of parsePorcelainZ(statusOutput).entries) {
    if (!pathSet.has(entry.path)) {
      continue;
    }
    if (entry.index === "?") {
      untracked.push(entry.path);
    } else {
      tracked.push(entry.path);
    }
  }

  // A requested path missing from status output is treated as tracked
  // (checkout -- will handle it or produce an error).
  for (const p of pathSet) {
    if (!untracked.includes(p) && !tracked.includes(p)) {
      tracked.push(p);
    }
  }

  if (tracked.length > 0) {
    try {
      await runRemoteGit(workspacePath, ["checkout", "--", ...tracked]);
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (untracked.length > 0) {
    try {
      await runRemoteGit(workspacePath, ["clean", "-f", "--", ...untracked]);
    } catch (err) {
      return {
        success: false,
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return { success: true, message: "Changes discarded successfully" };
};

/**
 * 远端仓库中「只提交到本地、尚未推送」的提交哈希集合（不被任何远端
 * 跟踪分支包含）。无远端跟踪分支时返回空集合，全部提交视为已推送 ——
 * 与 Rust 后端的 mark_pushed 行为一致。两条 git 命令拼进同一条 shell
 * 语句执行，避免多一次 SSH 往返。
 */
const remoteUnpushedHashes = (workspacePath: string): Promise<Set<string>> =>
  withSshSession(workspacePath, async (sessionId, remotePath) => {
    const gitPrefix =
      "git -c core.quotepath=false -c 'safe.directory=*' -c color.ui=false";
    const remoteRefsProbe = `${gitPrefix} for-each-ref --count=1 --format='%(refname)' refs/remotes | grep -q .`;
    const listUnpushed = `${gitPrefix} rev-list --all --not --remotes`;
    try {
      const output = await executeSshCommand(
        sessionId,
        `cd -- ${quoteRemoteShellPath(remotePath)} && (${remoteRefsProbe}) && ${listUnpushed} || true`,
      );
      return new Set(
        output
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
      );
    } catch {
      return new Set();
    }
  });

/**
 * 只遍历当前分支（HEAD）可达的提交（与 Rust 的 get_git_log 一致）：不用
 * `--all`，避免其他分支（如其他 fork 远端的 main）独有的提交混进提交图。
 * 行序同样与 Rust 端一致，取 `--topo-order`（git log --graph / VSCode 同款）。
 */
export const remoteGetGitLog = async (
  workspacePath: string,
  skip: number,
  limit: number,
): Promise<GitLogEntry[]> => {
  const skipCount = skip > 0 ? Math.floor(skip) : 0;
  const maxCount = limit <= 0 ? 50 : Math.floor(limit);

  // 额外遍历 upstream，让落后（未拉取）的远端提交也进入提交图。
  const upstream = (
    await runRemoteGitRaw(workspacePath, [
      "rev-parse",
      "--verify",
      "--quiet",
      "@{upstream}",
    ]).catch(() => "")
  ).trim();

  let output: string;
  try {
    output = await runRemoteGitRaw(workspacePath, [
      "log",
      "HEAD",
      ...(upstream ? [upstream] : []),
      "--topo-order",
      "--decorate=full",
      "--pretty=format:%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%D%x1f%P%x1f%b%x1f",
      "--date=iso",
      "--skip",
      String(skipCount),
      "--max-count",
      String(maxCount),
    ]);
  } catch {
    return [];
  }

  const unpushed = await remoteUnpushedHashes(workspacePath);
  const behind = new Set(
    upstream
      ? (
          await runRemoteGitRaw(workspacePath, [
            "rev-list",
            `HEAD..${upstream}`,
          ]).catch(() => "")
        )
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean)
      : [],
  );
  const entries: GitLogEntry[] = [];

  // 首屏刻意不带 `--shortstat`：它会让远端为每条提交各算一次 diff，拖慢
  // 首屏查询。改动统计改由 remoteGetCommitStat 在悬停某条提交时按需查询。
  for (const chunk of output.split("\x1e")) {
    const trimmed = chunk.replace(/^[\r\n]+|[\r\n]+$/g, "");
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split("\x1f");
    if (parts.length >= 9) {
      const bodyRaw = parts[8].trim();
      const statText = parts[9] ?? "";
      entries.push({
        hash: parts[0],
        shortHash: parts[1],
        author: parts[2],
        email: parts[3],
        date: parts[4],
        message: parts[5],
        body: bodyRaw || null,
        refs: parts[6],
        parents: parts[7].split(/\s+/).filter(Boolean),
        additions: parseShortstatCount(statText, "insertion"),
        deletions: parseShortstatCount(statText, "deletion"),
        filesChanged: parseShortstatCount(statText, "file"),
        pushed: !unpushed.has(parts[0]),
        behind: behind.has(parts[0]),
      });
    }
  }

  return entries;
};

/** 单个提交的改动统计：悬停提交卡片时按需查询。 */
export const remoteGetCommitStat = async (
  workspacePath: string,
  hash: string,
): Promise<GitCommitStat> => {
  // 不能用 runRemoteGitRaw（`|| true` 会吞掉退出码）：hash 失效、索引被锁、
  // SSH 连接抖动时它只返回空 stdout，前端会把「未知」当成真实的 0 并永久
  // 缓存。只有 git 成功返回的空 stat 才代表 merge / 空提交。
  const text = await runRemoteGit(workspacePath, [
    "log",
    "-1",
    "--shortstat",
    "--format=",
    hash,
  ]);
  return {
    filesChanged: parseShortstatCount(text, "file"),
    additions: parseShortstatCount(text, "insertion"),
    deletions: parseShortstatCount(text, "deletion"),
  };
};

/** 解析 git `--shortstat` 行中 `keyword` 前的数字（"5 insertions(+)" → 5）。 */
const parseShortstatCount = (line: string, keyword: string): number => {
  let result = 0;
  let rest = line;
  let idx = rest.indexOf(keyword);
  while (idx !== -1) {
    const match = rest.slice(0, idx).match(/(\d+)\s*$/);
    if (match) {
      result = parseInt(match[1], 10);
    }
    rest = rest.slice(idx + keyword.length);
    idx = rest.indexOf(keyword);
  }
  return result;
};

export const remoteGetCommitFiles = async (
  workspacePath: string,
  hash: string,
): Promise<GitCommitFile[]> => {
  let output: string;
  try {
    output = await runRemoteGitRaw(workspacePath, [
      "diff-tree",
      "--no-commit-id",
      "--name-status",
      "-r",
      hash,
    ]);
  } catch {
    return [];
  }

  const files: GitCommitFile[] = [];

  for (const line of output.split("\n")) {
    if (!line) {
      continue;
    }
    const tabIdx = line.indexOf("\t");
    if (tabIdx < 0) {
      continue;
    }
    files.push({
      status: line.slice(0, tabIdx),
      path: line.slice(tabIdx + 1),
    });
  }

  return files;
};

export const remoteGetStagedDiff = async (
  workspacePath: string,
): Promise<string> => runRemoteGit(workspacePath, ["diff", "--cached"]);

export const remoteGetCommitDiff = async (
  workspacePath: string,
  hash: string,
): Promise<GitDiffResult> => {
  const diffArgs = [
    "show",
    "--format=",
    "--find-renames",
    "--no-ext-diff",
    hash,
  ];

  try {
    let stdout = await runRemoteGit(workspacePath, diffArgs);

    if (stdout.includes("Binary files")) {
      // Git's heuristic may falsely flag text files as binary (e.g. files
      // containing NUL bytes). Retry with --text to force a text-mode diff,
      // bounded to 256 KB — a larger dump means a genuinely binary file.
      let textDiff = "";
      try {
        textDiff = await runRemoteGit(workspacePath, [
          "show",
          "--format=",
          "--text",
          "--no-ext-diff",
          hash,
        ]);
      } catch {
        // keep empty
      }
      if (textDiff && textDiff.length <= 256 * 1024) {
        return { content: textDiff, isBinary: false, error: "" };
      }
      return {
        content: "Binary file - diff not available",
        isBinary: true,
        error: "",
      };
    }

    return { content: stdout, isBinary: false, error: "" };
  } catch (err) {
    return {
      content: "",
      isBinary: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

/** Diff of a single file within a single commit (`git show <hash> -- <path>`). */
export const remoteGetCommitFileDiff = async (
  workspacePath: string,
  hash: string,
  filePath: string,
): Promise<GitDiffResult> => {
  const diffArgs = [
    "show",
    "--format=",
    "--find-renames",
    "--no-ext-diff",
    hash,
    "--",
    filePath,
  ];

  try {
    let stdout = await runRemoteGit(workspacePath, diffArgs);

    if (stdout.includes("Binary files")) {
      // 图片扩展名：直接判定为二进制，绝不 `--text` 重试
      // （会 dump 出巨大乱码 patch，渲染端解析卡死）。
      if (isImagePath(filePath)) {
        return {
          content: "Binary file - diff not available",
          isBinary: true,
          error: "",
        };
      }
      // Git's heuristic may falsely flag text files as binary (e.g. files
      // containing NUL bytes). Retry with --text to force a text-mode diff,
      // bounded to 256 KB — a larger dump means a genuinely binary file.
      let textDiff = "";
      try {
        textDiff = await runRemoteGit(workspacePath, [
          "show",
          "--format=",
          "--text",
          "--no-ext-diff",
          hash,
          "--",
          filePath,
        ]);
      } catch {
        // keep empty
      }
      if (textDiff && textDiff.length <= 256 * 1024) {
        return { content: textDiff, isBinary: false, error: "" };
      }
      return {
        content: "Binary file - diff not available",
        isBinary: true,
        error: "",
      };
    }

    return { content: stdout, isBinary: false, error: "" };
  } catch (err) {
    return {
      content: "",
      isBinary: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
};

/**
 * Discovers git repositories under the remote workspace root by walking
 * the directory tree over SFTP (mirrors `discover_git_repos` in the Rust
 * backend). Found repos are reported with `ssh://` workspace URIs so the
 * UI can pass them straight back to the other remote git operations.
 */
export const remoteDiscoverGitRepos = async (
  workspacePath: string,
): Promise<GitRepoInfo[]> => {
  const parsed = parseSshUrl(workspacePath);
  const remoteRootPath = normalizeRemotePath(parsed.remotePath);

  return withSshSession(workspacePath, async (sessionId) => {
    const repos: GitRepoInfo[] = [];

    const getCurrentBranch = async (remotePath: string): Promise<string> => {
      try {
        const branch = (
          await executeSshCommand(
            sessionId,
            `cd -- ${quoteRemoteShellPath(remotePath)} && (git -c core.quotepath=false -c safe.directory=* rev-parse --abbrev-ref HEAD) || true`,
          )
        ).trim();
        return !branch || branch === "HEAD" ? "" : branch;
      } catch {
        return "";
      }
    };

    const addRepo = async (remotePath: string): Promise<void> => {
      const uri = buildRemoteWorkspaceUri(
        workspacePath,
        remotePath,
        remoteRootPath,
      );
      const name = remotePath.split("/").filter(Boolean).pop() ?? remotePath;
      repos.push({
        path: uri,
        name,
        currentBranch: await getCurrentBranch(remotePath),
      });
    };

    // 一次 readdir 同时判断「本层是不是仓库」与「是否继续下钻」，避免每个
    // 目录读两遍。子目录错误按可跳过（无权限 / 已删除）与致命错误区分处理。
    const walk = async (
      remotePath: string,
      entries: SshDirectoryEntry[],
      depth: number,
    ): Promise<void> => {
      if (entries.some((entry) => entry.name === ".git")) {
        await addRepo(remotePath);
        return;
      }
      if (depth >= MAX_DISCOVERY_DEPTH) {
        return;
      }

      for (const entry of entries) {
        if (!entry.isDirectory || SKIP_DIRS.has(entry.name)) {
          continue;
        }
        let childEntries: SshDirectoryEntry[];
        try {
          childEntries = await listSshDirectory(sessionId, entry.path);
        } catch (error) {
          if (SKIPPABLE_DIRECTORY_ERROR_PATTERN.test(errorText(error))) {
            continue;
          }
          throw error;
        }
        await walk(entry.path, childEntries, depth + 1);
      }
    };

    // 根目录读不出来通常是会话或传输问题：必须报错，不能返回空列表让界面
    // 误判「这个工作区没有仓库」。
    let rootEntries: SshDirectoryEntry[];
    try {
      rootEntries = await listSshDirectory(sessionId, remoteRootPath);
    } catch (error) {
      throw new SshOperationError({
        code: "SSH_GIT_DISCOVERY_FAILED",
        operation: "git_discover",
        message: `Failed to read remote workspace directory: ${errorText(error)}`,
      });
    }

    await walk(remoteRootPath, rootEntries, 0);

    repos.sort((a, b) => a.path.localeCompare(b.path));
    return repos;
  });
};

// ===== Extended git operations (mirror services/git/* in Rust) =====

const NOT_SUPPORTED_OVER_SSH = "Not supported over SSH";

const remoteOk = (message: string): GitStageResult => ({
  success: true,
  message,
});

const remoteFail = (message: string): GitStageResult => ({
  success: false,
  message,
});

// 拒绝空值与前导 '-'，防止被 git 当作选项
const validRefArg = (value: string | null | undefined): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    return null;
  }
  return trimmed;
};

const nonEmpty = (value: string | null | undefined): string | null => {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

const parseCount = (value: string): number => {
  const parsed = parseInt(value, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
};

// ----- History: cherry-pick / revert / reset / amend / merge / rebase -----

export const remoteGitCherryPick = async (
  workspacePath: string,
  hash: string,
): Promise<GitStageResult> => {
  const rev = validRefArg(hash);
  if (!rev) {
    return remoteFail("Commit hash cannot be empty or start with a dash");
  }
  try {
    await runRemoteGit(workspacePath, ["cherry-pick", "--no-edit", rev]);
    return remoteOk(`Cherry-picked ${rev}`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitRevert = async (
  workspacePath: string,
  hash: string,
  mainline?: number,
): Promise<GitStageResult> => {
  const rev = validRefArg(hash);
  if (!rev) {
    return remoteFail("Commit hash cannot be empty or start with a dash");
  }
  const args = ["revert", "--no-edit"];
  if (mainline !== undefined && mainline !== null) {
    if (!Number.isInteger(mainline) || mainline < 0) {
      return remoteFail("Invalid mainline parent number");
    }
    args.push("-m", String(mainline));
  }
  args.push(rev);
  try {
    await runRemoteGit(workspacePath, args);
    return remoteOk(`Reverted ${rev}`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitReset = async (
  workspacePath: string,
  hash: string,
  mode: string,
): Promise<GitStageResult> => {
  const rev = validRefArg(hash);
  if (!rev) {
    return remoteFail("Commit hash cannot be empty or start with a dash");
  }
  const normalized = typeof mode === "string" ? mode.trim().toLowerCase() : "";
  if (
    normalized !== "soft" &&
    normalized !== "mixed" &&
    normalized !== "hard"
  ) {
    return remoteFail(`Unsupported reset mode: ${normalized}`);
  }
  try {
    await runRemoteGit(workspacePath, ["reset", `--${normalized}`, rev]);
    return remoteOk(`Reset (${normalized}) to ${rev}`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitAmend = async (
  workspacePath: string,
  message?: string,
): Promise<GitCommitResult> => {
  let args: string[];
  if (typeof message === "string") {
    const trimmed = message.trim();
    if (!trimmed) {
      return {
        success: false,
        message: "Commit message is required",
        hash: null,
      };
    }
    args = ["commit", "--amend", "-m", trimmed];
  } else {
    args = ["commit", "--amend", "--no-edit"];
  }

  try {
    await runRemoteGit(workspacePath, args);
    let hash: string | null = null;
    try {
      const head = (
        await runRemoteGit(workspacePath, ["rev-parse", "HEAD"])
      ).trim();
      hash = head.length >= 8 ? head.slice(0, 8) : head;
    } catch {
      // hash 查询失败不影响提交成功结果
    }
    return { success: true, message: "Commit amended", hash };
  } catch (err) {
    return { success: false, message: errorText(err), hash: null };
  }
};

export const remoteGitMerge = async (
  workspacePath: string,
  refName: string,
  noFf: boolean,
): Promise<GitStageResult> => {
  const ref = validRefArg(refName);
  if (!ref) {
    return remoteFail("Ref name cannot be empty or start with a dash");
  }
  const args = ["merge", "--no-edit"];
  if (noFf) {
    args.push("--no-ff");
  }
  args.push(ref);
  try {
    await runRemoteGit(workspacePath, args);
    return remoteOk(`Merged ${ref}`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitRebase = async (
  workspacePath: string,
  onto: string,
): Promise<GitStageResult> => {
  const ref = validRefArg(onto);
  if (!ref) {
    return remoteFail("Onto ref cannot be empty or start with a dash");
  }
  try {
    await runRemoteGit(workspacePath, ["rebase", ref]);
    return remoteOk(`Rebased onto ${ref}`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

// SSH 侧没有本地临时 todo/GIT_SEQUENCE_EDITOR 通道，序列整理不支持
export const remoteGitRebaseSequence = async (
  _workspacePath: string,
  _base: string,
  _actions: RebaseStep[],
): Promise<GitStageResult> => remoteFail(NOT_SUPPORTED_OVER_SSH);

// ----- In-progress operation & conflicts -----

const ABSOLUTE_GIT_DIR_PATTERN = /^(\/|[A-Za-z]:[\\/])/;

// worktree 下 .git 是文件：必须用 rev-parse 解析 gitdir，相对路径按仓库路径拼接
const resolveRemoteGitDir = (workspacePath: string): Promise<string> =>
  withSshSession(workspacePath, async (sessionId, remotePath) => {
    const raw = (
      await executeSshCommand(
        sessionId,
        `cd -- ${quoteRemoteShellPath(remotePath)} && ${buildRemoteGitCommand(["rev-parse", "--git-dir"])}`,
      )
    ).trim();
    if (!raw) {
      return "";
    }
    if (ABSOLUTE_GIT_DIR_PATTERN.test(raw)) {
      return raw;
    }
    return `${remotePath.replace(/[\\/]+$/, "")}/${raw.replace(/^\.\//, "")}`;
  });

const OPERATION_PROBE_SCRIPT = [
  'D="$1"',
  'if [ -d "$D/rebase-merge" ]; then',
  "  echo rebase",
  "  echo rebase-merge",
  '  cat "$D/rebase-merge/head-name" 2>/dev/null || true',
  'elif [ -d "$D/rebase-apply" ]; then',
  "  echo rebase",
  "  echo rebase-apply",
  '  cat "$D/rebase-apply/head-name" 2>/dev/null || true',
  'elif [ -f "$D/MERGE_HEAD" ]; then',
  "  echo merge",
  'elif [ -f "$D/CHERRY_PICK_HEAD" ]; then',
  "  echo cherry-pick",
  'elif [ -f "$D/REVERT_HEAD" ]; then',
  "  echo revert",
  'elif [ -f "$D/BISECT_LOG" ]; then',
  "  echo bisect",
  "else",
  "  echo none",
  "fi",
].join("\n");

// UU/AU/UA/DU/UD 等含 U，或 AA/DD 均为冲突条目
const isConflictEntry = (index: string, workdir: string): boolean =>
  index === "U" ||
  workdir === "U" ||
  (index === "A" && workdir === "A") ||
  (index === "D" && workdir === "D");

export const remoteGitOperationState = async (
  workspacePath: string,
): Promise<GitOperationState> => {
  const idle: GitOperationState = {
    operation: "none",
    detail: null,
    conflictedCount: 0,
  };

  let gitDir: string;
  try {
    gitDir = await resolveRemoteGitDir(workspacePath);
  } catch (err) {
    if (NOT_A_GIT_REPO_PATTERN.test(errorText(err))) {
      return idle;
    }
    throw err;
  }
  if (!gitDir) {
    return idle;
  }

  let probeOut: string;
  try {
    probeOut = await runRemoteShellScript(
      workspacePath,
      OPERATION_PROBE_SCRIPT,
      [gitDir],
    );
  } catch (err) {
    if (NOT_A_GIT_REPO_PATTERN.test(errorText(err))) {
      return idle;
    }
    throw err;
  }

  const lines = probeOut
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const operation = lines[0] || "none";
  let detail: string | null = null;
  if (operation === "rebase") {
    const stateName = lines[1] || "rebase";
    const headName = (lines[2] ?? "").replace(/^refs\/heads\//, "");
    detail = headName || stateName;
  }

  let conflictedCount = 0;
  try {
    const statusOut = await runRemoteGit(workspacePath, [
      "status",
      "--porcelain=v1",
      "-z",
    ]);
    conflictedCount = parsePorcelainZ(statusOut).entries.filter((entry) =>
      isConflictEntry(entry.index, entry.workdir),
    ).length;
  } catch (err) {
    if (NOT_A_GIT_REPO_PATTERN.test(errorText(err))) {
      return idle;
    }
    throw err;
  }

  return { operation, detail, conflictedCount };
};

export const remoteGitOperationContinue = async (
  workspacePath: string,
): Promise<GitStageResult> => {
  let state: GitOperationState;
  try {
    state = await remoteGitOperationState(workspacePath);
  } catch (err) {
    return remoteFail(errorText(err));
  }
  const operation = state.operation;
  if (operation === "none") {
    return remoteFail("No operation in progress");
  }
  if (operation === "bisect") {
    return remoteFail("Bisect does not support continue");
  }
  if (
    operation !== "rebase" &&
    operation !== "merge" &&
    operation !== "cherry-pick" &&
    operation !== "revert"
  ) {
    return remoteFail(`Unsupported operation: ${operation}`);
  }
  try {
    // 复用 git 准备好的提交消息，避免拉起编辑器
    await runRemoteGit(workspacePath, [
      "-c",
      "core.editor=:",
      operation,
      "--continue",
    ]);
    return remoteOk(`${operation} continued`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitOperationAbort = async (
  workspacePath: string,
): Promise<GitStageResult> => {
  let state: GitOperationState;
  try {
    state = await remoteGitOperationState(workspacePath);
  } catch (err) {
    return remoteFail(errorText(err));
  }
  const operation = state.operation;
  if (operation === "none") {
    return remoteFail("No operation in progress");
  }
  let args: string[];
  if (operation === "bisect") {
    args = ["bisect", "reset"];
  } else if (
    operation === "rebase" ||
    operation === "merge" ||
    operation === "cherry-pick" ||
    operation === "revert"
  ) {
    args = [operation, "--abort"];
  } else {
    return remoteFail(`Unsupported operation: ${operation}`);
  }
  try {
    await runRemoteGit(workspacePath, args);
    return remoteOk(`${operation} aborted`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitOperationSkip = async (
  workspacePath: string,
): Promise<GitStageResult> => {
  let state: GitOperationState;
  try {
    state = await remoteGitOperationState(workspacePath);
  } catch (err) {
    return remoteFail(errorText(err));
  }
  const operation = state.operation;
  if (operation === "none") {
    return remoteFail("No operation in progress");
  }
  if (operation === "merge") {
    return remoteFail("Merge does not support skip");
  }
  let args: string[];
  if (operation === "bisect") {
    args = ["bisect", "skip"];
  } else if (
    operation === "rebase" ||
    operation === "cherry-pick" ||
    operation === "revert"
  ) {
    args = [operation, "--skip"];
  } else {
    return remoteFail(`Unsupported operation: ${operation}`);
  }
  try {
    await runRemoteGit(workspacePath, args);
    return remoteOk(`${operation} skipped`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitResolveConflict = async (
  workspacePath: string,
  filePath: string,
  strategy: string,
): Promise<GitStageResult> => {
  const targetPath = typeof filePath === "string" ? filePath.trim() : "";
  if (!targetPath) {
    return remoteFail("File path is required");
  }
  const normalized =
    typeof strategy === "string" ? strategy.trim().toLowerCase() : "";
  if (normalized === "both") {
    // both 需要读取并重写工作区文件，SSH 侧不提供
    return remoteFail(NOT_SUPPORTED_OVER_SSH);
  }
  if (normalized !== "ours" && normalized !== "theirs") {
    return remoteFail(`Unsupported conflict strategy: ${normalized}`);
  }
  try {
    await runRemoteGit(workspacePath, [
      "checkout",
      `--${normalized}`,
      "--",
      targetPath,
    ]);
    await runRemoteGit(workspacePath, ["add", "--", targetPath]);
    return remoteOk(`Conflict resolved (${normalized})`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

// ----- Stash -----

// 解析 %gs：`WIP on <branch>: <desc>` 或 `On <branch>: <msg>`
const parseStashSubject = (
  subject: string,
): { branch: string | null; message: string } => {
  let rest: string | null = null;
  if (subject.startsWith("WIP on ")) {
    rest = subject.slice("WIP on ".length);
  } else if (subject.startsWith("On ")) {
    rest = subject.slice("On ".length);
  }
  if (rest === null) {
    return { branch: null, message: subject.trim() };
  }
  const idx = rest.indexOf(": ");
  if (idx < 0) {
    return { branch: null, message: rest.trim() };
  }
  const rawBranch = rest.slice(0, idx).trim();
  const branch = rawBranch && rawBranch !== "(no branch)" ? rawBranch : null;
  return { branch, message: rest.slice(idx + 2).trim() };
};

const validStashIndex = (index: number): number | null =>
  typeof index === "number" && Number.isInteger(index) && index >= 0
    ? index
    : null;

export const remoteGitStashList = async (
  workspacePath: string,
): Promise<GitStashEntry[]> => {
  let output: string;
  try {
    output = await runRemoteGit(workspacePath, [
      "stash",
      "list",
      "--format=%gd%x1f%cI%x1f%gs",
    ]);
  } catch {
    return [];
  }

  const entries: GitStashEntry[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) {
      continue;
    }
    const parts = line.split("\x1f");
    if (parts.length < 3) {
      continue;
    }
    const refName = parts[0].trim();
    const match = /^stash@\{(\d+)\}$/.exec(refName);
    if (!match) {
      continue;
    }
    const { branch, message } = parseStashSubject(parts[2]);
    entries.push({
      index: parseInt(match[1], 10),
      refName,
      message,
      branch,
      date: nonEmpty(parts[1]),
    });
  }
  return entries;
};

export const remoteGitStashPush = async (
  workspacePath: string,
  message?: string,
  includeUntracked?: boolean,
): Promise<GitStageResult> => {
  const args = ["stash", "push"];
  if (includeUntracked === true) {
    args.push("-u");
  }
  const msg = nonEmpty(message);
  if (msg) {
    args.push("-m", msg);
  }
  try {
    const out = (await runRemoteGit(workspacePath, args)).trim();
    // 无改动时 git 退出码为 0 但不产生 stash
    if (out.includes("No local changes to save")) {
      return remoteFail(out);
    }
    return remoteOk("Changes stashed successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitStashApply = async (
  workspacePath: string,
  index: number,
): Promise<GitStageResult> => {
  const n = validStashIndex(index);
  if (n === null) {
    return remoteFail("Invalid stash index");
  }
  try {
    await runRemoteGit(workspacePath, ["stash", "apply", `stash@{${n}}`]);
    return remoteOk("Stash applied successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitStashPop = async (
  workspacePath: string,
  index: number,
): Promise<GitStageResult> => {
  const n = validStashIndex(index);
  if (n === null) {
    return remoteFail("Invalid stash index");
  }
  try {
    await runRemoteGit(workspacePath, ["stash", "pop", `stash@{${n}}`]);
    return remoteOk("Stash popped successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitStashDrop = async (
  workspacePath: string,
  index: number,
): Promise<GitStageResult> => {
  const n = validStashIndex(index);
  if (n === null) {
    return remoteFail("Invalid stash index");
  }
  try {
    await runRemoteGit(workspacePath, ["stash", "drop", `stash@{${n}}`]);
    return remoteOk("Stash dropped successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitStashDiff = async (
  workspacePath: string,
  index: number,
): Promise<GitDiffResult> => {
  const n = validStashIndex(index);
  if (n === null) {
    return { content: "", isBinary: false, error: "Invalid stash index" };
  }
  try {
    const stdout = await runRemoteGit(workspacePath, [
      "stash",
      "show",
      "-p",
      "--no-ext-diff",
      `stash@{${n}}`,
    ]);
    return {
      content: stdout,
      isBinary: stdout.includes("Binary files"),
      error: "",
    };
  } catch (err) {
    return { content: "", isBinary: false, error: errorText(err) };
  }
};

// ----- Tags -----

export const remoteGitTags = async (
  workspacePath: string,
): Promise<GitTagInfo[]> => {
  let output: string;
  try {
    output = await runRemoteGit(workspacePath, [
      "for-each-ref",
      "--format=%(refname:short)%1f%(objecttype)%1f%(objectname)%1f%(*objectname)%1f%(contents:subject)%1f%(creatordate:iso-strict)%1f%(taggername)%1f%(authorname)",
      "refs/tags",
    ]);
  } catch {
    return [];
  }

  const tags: GitTagInfo[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) {
      continue;
    }
    const parts = line.split("\x1f");
    if (parts.length < 8) {
      continue;
    }
    const name = parts[0].trim();
    if (!name) {
      continue;
    }
    const isAnnotated = parts[1].trim() === "tag";
    const objectName = parts[2].trim();
    const derefName = parts[3].trim();
    tags.push({
      name,
      // 附注标签取指向的 commit（*objectname），轻量标签取 objectname
      hash: isAnnotated && derefName ? derefName : objectName,
      isAnnotated,
      message: nonEmpty(parts[4]),
      date: nonEmpty(parts[5]),
      author: nonEmpty(parts[6]) ?? nonEmpty(parts[7]),
    });
  }
  return tags;
};

export const remoteGitCreateTag = async (
  workspacePath: string,
  name: string,
  target?: string,
  message?: string,
): Promise<GitStageResult> => {
  const tagName = validRefArg(name);
  if (!tagName) {
    return remoteFail("Tag name cannot be empty or start with a dash");
  }
  const targetRaw = typeof target === "string" ? target.trim() : "";
  if (targetRaw.startsWith("-")) {
    return remoteFail("Tag target cannot start with a dash");
  }
  // 空消息按轻量标签处理
  const msg = nonEmpty(message);
  const args = ["tag"];
  if (msg) {
    args.push("-a", tagName, "-m", msg);
  } else {
    args.push(tagName);
  }
  if (targetRaw) {
    args.push(targetRaw);
  }
  try {
    await runRemoteGit(workspacePath, args);
    return remoteOk("Tag created successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitDeleteTag = async (
  workspacePath: string,
  name: string,
): Promise<GitStageResult> => {
  const tagName = validRefArg(name);
  if (!tagName) {
    return remoteFail("Tag name cannot be empty or start with a dash");
  }
  try {
    await runRemoteGit(workspacePath, ["tag", "-d", tagName]);
    return remoteOk("Tag deleted successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitPushTag = async (
  workspacePath: string,
  remote: string,
  name: string,
): Promise<GitStageResult> => {
  const remoteName = validRefArg(remote);
  if (!remoteName) {
    return remoteFail("Remote name cannot be empty or start with a dash");
  }
  const tagName = validRefArg(name);
  if (!tagName) {
    return remoteFail("Tag name cannot be empty or start with a dash");
  }
  try {
    const stdout = await withNetworkTimeout(
      runRemoteGit(workspacePath, ["push", remoteName, `refs/tags/${tagName}`]),
    );
    return remoteOk(stdout.trim() || "Tag pushed successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitDeleteRemoteTag = async (
  workspacePath: string,
  remote: string,
  name: string,
): Promise<GitStageResult> => {
  const remoteName = validRefArg(remote);
  if (!remoteName) {
    return remoteFail("Remote name cannot be empty or start with a dash");
  }
  const tagName = validRefArg(name);
  if (!tagName) {
    return remoteFail("Tag name cannot be empty or start with a dash");
  }
  try {
    const stdout = await withNetworkTimeout(
      runRemoteGit(workspacePath, [
        "push",
        remoteName,
        "--delete",
        `refs/tags/${tagName}`,
      ]),
    );
    return remoteOk(stdout.trim() || "Remote tag deleted successfully");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

// ----- Patch apply / diff stats / gitignore -----

export const remoteGitApplyPatch = async (
  workspacePath: string,
  patch: string,
  mode: string,
): Promise<GitStageResult> => {
  let args: string[];
  let successMessage: string;
  switch (mode) {
    case "stage":
      args = ["apply", "--cached", "--recount", "-"];
      successMessage = "Patch staged";
      break;
    case "unstage":
      args = ["apply", "--cached", "--recount", "--reverse", "-"];
      successMessage = "Patch unstaged";
      break;
    case "discard-unstaged":
      args = ["apply", "--recount", "--reverse", "-"];
      successMessage = "Patch discarded";
      break;
    default:
      return remoteFail(`Unsupported patch mode: ${mode}`);
  }
  if (typeof patch !== "string" || !patch.trim()) {
    return remoteFail("Patch is empty");
  }
  try {
    // patch 内容走 SSH stdin 管道，避免命令行长度与转义问题
    await runRemoteGitWithStdin(workspacePath, args, patch);
    return remoteOk(successMessage);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

// 解析 `--numstat -z`：普通记录 `add\tdel\tpath\0`；重命名 `add\tdel\t\0old\0new\0`（取新路径）
const parseNumstatZ = (
  output: string,
  staged: boolean,
  out: GitFileDiffStat[],
): void => {
  const tokens = output.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i += 1;
    if (!token) {
      continue;
    }
    const firstTab = token.indexOf("\t");
    const secondTab = firstTab >= 0 ? token.indexOf("\t", firstTab + 1) : -1;
    if (firstTab < 0 || secondTab < 0) {
      continue;
    }
    const additions = parseCount(token.slice(0, firstTab));
    const deletions = parseCount(token.slice(firstTab + 1, secondTab));
    const pathPart = token.slice(secondTab + 1);
    let path = pathPart;
    if (!path) {
      i += 1; // 跳过旧路径
      path = tokens[i] ?? "";
      i += 1;
    }
    if (!path) {
      continue;
    }
    out.push({ path, additions, deletions, staged });
  }
};

// 未跟踪文件不在 `git diff` 输出里：逐个用 --no-index 生成 numstat（与 Rust 侧一致）。
const REMOTE_UNTRACKED_STAT_SCRIPT =
  "git -c core.quotepath=false -c 'safe.directory=*' -c color.ui=false ls-files --others --exclude-standard -z | xargs -0 -I{} git -c core.quotepath=false -c 'safe.directory=*' -c color.ui=false diff --no-index --numstat -z -- /dev/null \"{}\" || true";

export const remoteGitDiffStats = async (
  workspacePath: string,
): Promise<GitFileDiffStat[]> => {
  const stats: GitFileDiffStat[] = [];
  try {
    const working = await runRemoteGit(workspacePath, [
      "diff",
      "--numstat",
      "-z",
    ]);
    parseNumstatZ(working, false, stats);
    const cached = await runRemoteGit(workspacePath, [
      "diff",
      "--cached",
      "--numstat",
      "-z",
    ]);
    parseNumstatZ(cached, true, stats);
    const untracked = await runRemoteShellScript(
      workspacePath,
      REMOTE_UNTRACKED_STAT_SCRIPT,
    );
    parseNumstatZ(untracked, false, stats);
  } catch {
    return [];
  }
  return stats;
};

// 转义 gitignore 通配特殊字符（与 Rust escape_gitignore 一致）
const escapeGitignore = (value: string): string => {
  const chars = Array.from(value);
  let out = "";
  chars.forEach((ch, idx) => {
    const isFirst = idx === 0;
    const isLast = idx + 1 === chars.length;
    if (ch === "\\" || ch === "*" || ch === "?" || ch === "[" || ch === "]") {
      out += `\\${ch}`;
    } else if ((ch === "#" || ch === "!") && isFirst) {
      out += `\\${ch}`;
    } else if (ch === " " && isLast) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  });
  return out;
};

// 把传入路径（绝对或相对）规整为相对仓库根的 / 分隔路径
const toRepoRelativePath = (raw: string, toplevel: string): string => {
  const normalized = raw.replace(/\\/g, "/");
  const root = toplevel.replace(/\\/g, "/").replace(/\/+$/, "");
  let stripped = normalized;
  if (normalized.startsWith(root)) {
    const rest = normalized.slice(root.length);
    stripped = rest.startsWith("/") ? rest.slice(1) : rest;
  }
  return stripped
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
};

const GITIGNORE_READ_SCRIPT =
  'if [ -f "$1/.gitignore" ]; then cat "$1/.gitignore"; fi';
const GITIGNORE_WRITE_SCRIPT = 'cat > "$1/.gitignore"';

export const remoteGitAddToGitignore = async (
  workspacePath: string,
  paths: string[],
): Promise<GitStageResult> => {
  if (!Array.isArray(paths) || paths.length === 0) {
    return remoteOk("No paths to add");
  }

  let toplevel: string;
  try {
    toplevel = (
      await runRemoteGit(workspacePath, ["rev-parse", "--show-toplevel"])
    ).trim();
  } catch (err) {
    return remoteFail(errorText(err));
  }
  if (!toplevel) {
    return remoteFail("Cannot resolve repository root");
  }

  let existing: string;
  try {
    existing = await runRemoteShellScript(
      workspacePath,
      GITIGNORE_READ_SCRIPT,
      [toplevel],
    );
  } catch (err) {
    return remoteFail(`Failed to read .gitignore: ${errorText(err)}`);
  }

  const existingSet = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  const additions: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== "string") {
      continue;
    }
    const rel = toRepoRelativePath(raw, toplevel);
    if (!rel || rel === ".") {
      continue;
    }
    const escaped = escapeGitignore(rel);
    const pattern = `/${escaped}`;
    if (
      existingSet.has(pattern) ||
      existingSet.has(escaped) ||
      seen.has(pattern)
    ) {
      continue;
    }
    seen.add(pattern);
    additions.push(pattern);
  }
  if (additions.length === 0) {
    return remoteOk("All paths already in .gitignore");
  }

  let content = existing;
  if (content && !content.endsWith("\n")) {
    content += "\n";
  }
  content += additions.map((pattern) => `${pattern}\n`).join("");

  try {
    await runRemoteShellScript(
      workspacePath,
      GITIGNORE_WRITE_SCRIPT,
      [toplevel],
      content,
    );
  } catch (err) {
    return remoteFail(`Failed to write .gitignore: ${errorText(err)}`);
  }

  return remoteOk(`Added ${additions.length} path(s) to .gitignore`);
};

// ----- Sync / branches / remotes -----

const buildRemoteTargetArgs = (
  remote: string | undefined,
  branch: string | undefined,
): { args: string[] } | { error: string } => {
  const trimmedRemote = typeof remote === "string" ? remote.trim() : "";
  const trimmedBranch = typeof branch === "string" ? branch.trim() : "";
  if (trimmedRemote.startsWith("-")) {
    return { error: "Invalid remote name" };
  }
  if (trimmedBranch.startsWith("-")) {
    return { error: "Invalid branch name" };
  }
  const args: string[] = [];
  if (trimmedRemote) {
    args.push(trimmedRemote);
    if (trimmedBranch) {
      args.push(trimmedBranch);
    }
  }
  return { args };
};

export const remoteGitForcePush = async (
  workspacePath: string,
  remote?: string,
  branch?: string,
): Promise<GitStageResult> => {
  const targets = buildRemoteTargetArgs(remote, branch);
  if ("error" in targets) {
    return remoteFail(targets.error);
  }
  try {
    const stdout = await withNetworkTimeout(
      runRemoteGit(workspacePath, [
        "push",
        "--force-with-lease",
        ...targets.args,
      ]),
    );
    return remoteOk(stdout.trim() || "Force push successful");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitPullWithStrategy = async (
  workspacePath: string,
  remote: string | undefined,
  branch: string | undefined,
  strategy: string,
): Promise<GitStageResult> => {
  const normalized = typeof strategy === "string" ? strategy.trim() : "";
  let flag: string;
  if (normalized === "merge") {
    flag = "--no-rebase";
  } else if (normalized === "rebase") {
    flag = "--rebase";
  } else if (normalized === "ff-only") {
    flag = "--ff-only";
  } else {
    return remoteFail(`Unsupported pull strategy: ${normalized}`);
  }
  const targets = buildRemoteTargetArgs(remote, branch);
  if ("error" in targets) {
    return remoteFail(targets.error);
  }
  try {
    const stdout = await withNetworkTimeout(
      runRemoteGit(workspacePath, ["pull", flag, ...targets.args]),
    );
    return remoteOk(stdout.trim() || "Pull successful");
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

const readRemoteTrackingRefs = async (
  workspacePath: string,
): Promise<Map<string, string>> => {
  const refs = new Map<string, string>();
  try {
    const output = await runRemoteGitRaw(workspacePath, [
      "for-each-ref",
      "--format=%(refname)%1f%(objectname)",
      "refs/remotes",
    ]);
    for (const rawLine of output.split("\n")) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      const sep = line.indexOf("\x1f");
      if (sep < 0) {
        continue;
      }
      refs.set(line.slice(0, sep), line.slice(sep + 1));
    }
  } catch {
    // 读取失败按空集合处理
  }
  return refs;
};

export const remoteGitFetchSummary = async (
  workspacePath: string,
): Promise<GitFetchSummary> => {
  let hasRemote: boolean;
  try {
    hasRemote = Boolean((await runRemoteGit(workspacePath, ["remote"])).trim());
  } catch (err) {
    if (NOT_A_GIT_REPO_PATTERN.test(errorText(err))) {
      return {
        success: false,
        message: "Not a git repository",
        updatedRefs: [],
      };
    }
    return { success: false, message: errorText(err), updatedRefs: [] };
  }
  if (!hasRemote) {
    return { success: false, message: "no remote", updatedRefs: [] };
  }

  const before = await readRemoteTrackingRefs(workspacePath);
  try {
    await withNetworkTimeout(
      runRemoteGit(workspacePath, ["fetch", "--quiet", "--prune"]),
    );
  } catch (err) {
    const message = errorText(err).trim();
    return {
      success: false,
      message: message || "Fetch failed",
      updatedRefs: [],
    };
  }
  const after = await readRemoteTrackingRefs(workspacePath);
  const names = new Set<string>([...before.keys(), ...after.keys()]);
  const updatedRefs = [...names]
    .filter((name) => before.get(name) !== after.get(name))
    .sort();
  return { success: true, message: "", updatedRefs };
};

// 逐本地分支与 HEAD 比较（一次 SSH 往返）：输出 `name<TAB>ahead<TAB>behind`
const BRANCH_DIVERGENCE_SCRIPT = [
  `git -c core.quotepath=false -c 'safe.directory=*' -c color.ui=false for-each-ref --format="%(refname:short)" refs/heads | while IFS= read -r b; do`,
  `  [ -n "$b" ] || continue`,
  `  c=$(git -c core.quotepath=false -c 'safe.directory=*' -c color.ui=false rev-list --left-right --count "HEAD...$b" 2>/dev/null) || c=$(printf '0\\t0')`,
  `  printf '%s\\t%s\\n' "$b" "$c"`,
  `done`,
].join("\n");

export const remoteGitBranchDivergence = async (
  workspacePath: string,
): Promise<GitBranchDivergence[]> => {
  let output: string;
  try {
    output = await runRemoteShellScript(
      workspacePath,
      BRANCH_DIVERGENCE_SCRIPT,
    );
  } catch {
    return [];
  }

  const result: GitBranchDivergence[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim()) {
      continue;
    }
    const parts = line.split("\t");
    const name = (parts[0] ?? "").trim();
    if (!name) {
      continue;
    }
    result.push({
      name,
      ahead: parseCount((parts[1] ?? "").trim()),
      behind: parseCount((parts[2] ?? "").trim()),
    });
  }
  return result;
};

export const remoteGitSetUpstream = async (
  workspacePath: string,
  branch: string,
  upstream: string,
): Promise<GitStageResult> => {
  const branchName = validRefArg(branch);
  const upstreamName = validRefArg(upstream);
  if (!branchName || !upstreamName) {
    return remoteFail("Invalid branch or upstream name");
  }
  try {
    await runRemoteGit(workspacePath, [
      "branch",
      `--set-upstream-to=${upstreamName}`,
      branchName,
    ]);
    return remoteOk(`Upstream of ${branchName} set to ${upstreamName}`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitUnsetUpstream = async (
  workspacePath: string,
  branch: string,
): Promise<GitStageResult> => {
  const branchName = validRefArg(branch);
  if (!branchName) {
    return remoteFail("Invalid branch name");
  }
  try {
    await runRemoteGit(workspacePath, [
      "branch",
      "--unset-upstream",
      branchName,
    ]);
    return remoteOk(`Upstream of ${branchName} unset`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitDeleteRemoteBranch = async (
  workspacePath: string,
  remote: string,
  branch: string,
): Promise<GitStageResult> => {
  const remoteName = validRefArg(remote);
  const branchName = validRefArg(branch);
  if (!remoteName || !branchName) {
    return remoteFail("Invalid remote or branch name");
  }
  try {
    const stdout = await withNetworkTimeout(
      runRemoteGit(workspacePath, ["push", remoteName, "--delete", branchName]),
    );
    return remoteOk(stdout.trim() || `Deleted remote branch ${branchName}`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitRemoteAdd = async (
  workspacePath: string,
  name: string,
  url: string,
): Promise<GitStageResult> => {
  const remoteName = validRefArg(name);
  if (!remoteName) {
    return remoteFail("Invalid remote name");
  }
  const urlValue = typeof url === "string" ? url.trim() : "";
  if (!urlValue) {
    return remoteFail("Remote URL is required");
  }
  try {
    await runRemoteGit(workspacePath, ["remote", "add", remoteName, urlValue]);
    return remoteOk(`Remote '${remoteName}' added`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitRemoteRemove = async (
  workspacePath: string,
  name: string,
): Promise<GitStageResult> => {
  const remoteName = validRefArg(name);
  if (!remoteName) {
    return remoteFail("Invalid remote name");
  }
  try {
    await runRemoteGit(workspacePath, ["remote", "remove", remoteName]);
    return remoteOk(`Remote '${remoteName}' removed`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitRemoteSetUrl = async (
  workspacePath: string,
  name: string,
  url: string,
): Promise<GitStageResult> => {
  const remoteName = validRefArg(name);
  if (!remoteName) {
    return remoteFail("Invalid remote name");
  }
  const urlValue = typeof url === "string" ? url.trim() : "";
  if (!urlValue) {
    return remoteFail("Remote URL is required");
  }
  try {
    await runRemoteGit(workspacePath, [
      "remote",
      "set-url",
      remoteName,
      urlValue,
    ]);
    return remoteOk(`Remote '${remoteName}' URL updated`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

export const remoteGitRemoteRename = async (
  workspacePath: string,
  oldName: string,
  newName: string,
): Promise<GitStageResult> => {
  const previousName = validRefArg(oldName);
  if (!previousName) {
    return remoteFail("Invalid remote name");
  }
  const nextName = validRefArg(newName);
  if (!nextName) {
    return remoteFail("Invalid remote name");
  }
  try {
    await runRemoteGit(workspacePath, [
      "remote",
      "rename",
      previousName,
      nextName,
    ]);
    return remoteOk(`Remote '${previousName}' renamed to '${nextName}'`);
  } catch (err) {
    return remoteFail(errorText(err));
  }
};

// ----- Log filtering / file history / blame / compare / reflog / signature -----

const REMOTE_LOG_FORMAT =
  "--pretty=format:%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%ad%x1f%s%x1f%D%x1f%P%x1f%b%x1f";

const remoteUpstreamHash = async (workspacePath: string): Promise<string> =>
  (
    await runRemoteGitRaw(workspacePath, [
      "rev-parse",
      "--verify",
      "--quiet",
      "@{upstream}",
    ]).catch(() => "")
  ).trim();

const remoteBehindHashes = async (
  workspacePath: string,
  upstream: string,
): Promise<Set<string>> => {
  if (!upstream) {
    return new Set();
  }
  const output = await runRemoteGitRaw(workspacePath, [
    "rev-list",
    `HEAD..${upstream}`,
  ]).catch(() => "");
  return new Set(
    output
      .split(/\s+/)
      .map((value) => value.trim())
      .filter(Boolean),
  );
};

const parseRemoteLogOutput = (
  output: string,
  unpushed: Set<string>,
  behind: Set<string>,
): GitLogEntry[] => {
  const entries: GitLogEntry[] = [];
  for (const chunk of output.split("\x1e")) {
    const trimmed = chunk.replace(/^[\r\n]+|[\r\n]+$/g, "");
    if (!trimmed) {
      continue;
    }
    const parts = trimmed.split("\x1f");
    if (parts.length < 9) {
      continue;
    }
    const body = parts[8].trim();
    entries.push({
      hash: parts[0],
      shortHash: parts[1],
      author: parts[2],
      email: parts[3],
      date: parts[4],
      message: parts[5],
      body: body || null,
      refs: parts[6],
      parents: parts[7].split(/\s+/).filter(Boolean),
      additions: 0,
      deletions: 0,
      filesChanged: 0,
      pushed: !unpushed.has(parts[0]),
      behind: behind.has(parts[0]),
    });
  }
  return entries;
};

export const remoteGitLogFiltered = async (
  workspacePath: string,
  skip: number,
  limit: number,
  filter: GitLogFilter,
): Promise<GitLogEntry[]> => {
  const skipCount = skip > 0 ? Math.floor(skip) : 0;
  const maxCount = limit <= 0 ? 50 : Math.floor(limit);
  const source: GitLogFilter = filter ?? {};
  const pathFilter = nonEmpty(source.path);
  const author = nonEmpty(source.author);
  const grep = nonEmpty(source.grep);
  const since = nonEmpty(source.since);
  const until = nonEmpty(source.until);

  const upstream = await remoteUpstreamHash(workspacePath);

  const args = [
    "log",
    "HEAD",
    ...(upstream ? [upstream] : []),
    "--topo-order",
    "--decorate=full",
    "--decorate-refs-exclude=refs/remotes/*/HEAD",
    REMOTE_LOG_FORMAT,
    "--date=iso",
    "--skip",
    String(skipCount),
    "-n",
    String(maxCount),
  ];
  if (author) {
    args.push(`--author=${author}`);
  }
  if (grep) {
    args.push(`--grep=${grep}`);
  }
  if (since) {
    args.push(`--since=${since}`);
  }
  if (until) {
    args.push(`--until=${until}`);
  }
  if (pathFilter) {
    args.push("--", pathFilter);
  }

  let output: string;
  try {
    output = await runRemoteGitRaw(workspacePath, args);
  } catch {
    return [];
  }

  const unpushed = await remoteUnpushedHashes(workspacePath);
  const behind = await remoteBehindHashes(workspacePath, upstream);
  return parseRemoteLogOutput(output, unpushed, behind);
};

export const remoteGitFileHistory = async (
  workspacePath: string,
  path: string,
  skip: number,
  limit: number,
): Promise<GitLogEntry[]> => {
  const filePath = typeof path === "string" ? path.trim() : "";
  if (!filePath) {
    return [];
  }
  const skipCount = skip > 0 ? Math.floor(skip) : 0;
  const maxCount = limit <= 0 ? 50 : Math.floor(limit);

  let output: string;
  try {
    output = await runRemoteGitRaw(workspacePath, [
      "log",
      "HEAD",
      "--follow",
      "--topo-order",
      "--decorate=full",
      "--decorate-refs-exclude=refs/remotes/*/HEAD",
      REMOTE_LOG_FORMAT,
      "--date=iso",
      "--skip",
      String(skipCount),
      "-n",
      String(maxCount),
      "--",
      filePath,
    ]);
  } catch {
    return [];
  }

  const upstream = await remoteUpstreamHash(workspacePath);
  const unpushed = await remoteUnpushedHashes(workspacePath);
  const behind = await remoteBehindHashes(workspacePath, upstream);
  return parseRemoteLogOutput(output, unpushed, behind);
};

type BlameMeta = {
  author: string;
  time: number | null;
  tz: string | null;
  summary: string | null;
};

const getOrCreateBlameMeta = (
  cache: Map<string, BlameMeta>,
  hash: string,
): BlameMeta => {
  let meta = cache.get(hash);
  if (!meta) {
    meta = { author: "", time: null, tz: null, summary: null };
    cache.set(hash, meta);
  }
  return meta;
};

const isHexOid = (token: string): boolean =>
  token.length >= 40 && token.length <= 64 && /^[0-9a-fA-F]+$/.test(token);

const parseBlameDate = (
  time: number | null,
  tz: string | null,
): string | null => {
  if (time === null) {
    return null;
  }
  let offsetSecs = 0;
  if (tz && tz.length === 5) {
    const sign = tz[0] === "+" ? 1 : tz[0] === "-" ? -1 : 0;
    const hours = parseInt(tz.slice(1, 3), 10);
    const minutes = parseInt(tz.slice(3, 5), 10);
    if (sign !== 0 && !Number.isNaN(hours) && !Number.isNaN(minutes)) {
      offsetSecs = sign * (hours * 3600 + minutes * 60);
    }
  }
  const date = new Date((time + offsetSecs) * 1000);
  const pad = (n: number): string => String(n).padStart(2, "0");
  const sign = offsetSecs < 0 ? "-" : "+";
  const abs = Math.abs(offsetSecs);
  const offset = `${sign}${pad(Math.floor(abs / 3600))}${pad(Math.floor((abs % 3600) / 60))}`;
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} ${offset}`;
};

const parseBlameOutput = (output: string): GitBlameLine[] => {
  const lines: GitBlameLine[] = [];
  const cache = new Map<string, BlameMeta>();
  let currentHash: string | null = null;
  let currentLine = 0;

  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    // 内容行以 TAB 开头，归属当前块
    if (line.startsWith("\t")) {
      if (currentHash !== null) {
        const meta = cache.get(currentHash);
        lines.push({
          lineNumber: currentLine,
          commitHash: currentHash,
          shortHash: currentHash.slice(0, 7),
          author: meta?.author ?? "",
          date: parseBlameDate(meta?.time ?? null, meta?.tz ?? null),
          summary: meta?.summary ?? null,
          content: line.slice(1),
        });
      }
      continue;
    }
    if (line.startsWith("author ")) {
      if (currentHash !== null) {
        getOrCreateBlameMeta(cache, currentHash).author = line.slice(
          "author ".length,
        );
      }
      continue;
    }
    if (line.startsWith("author-time ")) {
      const parsed = parseInt(line.slice("author-time ".length).trim(), 10);
      if (currentHash !== null) {
        getOrCreateBlameMeta(cache, currentHash).time = Number.isNaN(parsed)
          ? null
          : parsed;
      }
      continue;
    }
    if (line.startsWith("author-tz ")) {
      if (currentHash !== null) {
        getOrCreateBlameMeta(cache, currentHash).tz = line
          .slice("author-tz ".length)
          .trim();
      }
      continue;
    }
    if (line.startsWith("summary ")) {
      const summary = line.slice("summary ".length).trim();
      if (currentHash !== null && summary) {
        getOrCreateBlameMeta(cache, currentHash).summary = summary;
      }
      continue;
    }
    // 块头：<sha> <orig> <final> [<count>]
    const parts = line.split(" ");
    if (parts.length >= 3) {
      const oid = parts[0];
      const finalNo = parts[2];
      if (isHexOid(oid)) {
        const lineNo = parseInt(finalNo, 10);
        if (!Number.isNaN(lineNo)) {
          currentHash = oid;
          currentLine = lineNo;
          getOrCreateBlameMeta(cache, oid);
        }
      }
    }
  }
  return lines;
};

export const remoteGitBlame = async (
  workspacePath: string,
  path: string,
): Promise<GitBlameLine[]> => {
  const filePath = typeof path === "string" ? path.trim() : "";
  if (!filePath) {
    return [];
  }
  let output: string;
  try {
    output = await runRemoteGit(workspacePath, [
      "blame",
      "--porcelain",
      "--",
      filePath,
    ]);
  } catch {
    return [];
  }
  return parseBlameOutput(output);
};

// 解析 `git diff --name-status -z`：status\0path\0 或 R/C: status\0old\0new\0
const parseNameStatusZ = (output: string): GitCommitFile[] => {
  const tokens = output.split("\0");
  const files: GitCommitFile[] = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    if (!status) {
      i += 1;
      continue;
    }
    if (status.startsWith("R") || status.startsWith("C")) {
      if (i + 2 >= tokens.length) {
        break;
      }
      files.push({ status, path: tokens[i + 2] });
      i += 3;
    } else {
      if (i + 1 >= tokens.length) {
        break;
      }
      files.push({ status, path: tokens[i + 1] });
      i += 2;
    }
  }
  return files;
};

export const remoteGitCompareRefs = async (
  workspacePath: string,
  base: string,
  head: string,
): Promise<GitCommitFile[]> => {
  const baseRef = validRefArg(base);
  const headRef = validRefArg(head);
  if (!baseRef || !headRef) {
    return [];
  }
  let output: string;
  try {
    output = await runRemoteGit(workspacePath, [
      "diff",
      "--name-status",
      "-z",
      "--find-renames",
      `${baseRef}..${headRef}`,
    ]);
  } catch {
    return [];
  }
  return parseNameStatusZ(output);
};

export const remoteGitCompareFileDiff = async (
  workspacePath: string,
  base: string,
  head: string,
  path: string,
): Promise<GitDiffResult> => {
  const baseRef = validRefArg(base);
  const headRef = validRefArg(head);
  if (!baseRef || !headRef) {
    return { content: "", isBinary: false, error: "Invalid git reference" };
  }
  const filePath = typeof path === "string" ? path.trim() : "";
  if (!filePath) {
    return { content: "", isBinary: false, error: "File path is required" };
  }
  const range = `${baseRef}..${headRef}`;
  try {
    const stdout = await runRemoteGit(workspacePath, [
      "diff",
      "--no-ext-diff",
      "--find-renames",
      range,
      "--",
      filePath,
    ]);
    if (stdout.includes("Binary files")) {
      // 图片扩展名直接判二进制，不做 --text 重试
      if (isImagePath(filePath)) {
        return {
          content: "Binary file - diff not available",
          isBinary: true,
          error: "",
        };
      }
      let textDiff = "";
      try {
        textDiff = await runRemoteGit(workspacePath, [
          "diff",
          "--no-ext-diff",
          "--text",
          "--find-renames",
          range,
          "--",
          filePath,
        ]);
      } catch {
        // 保留空
      }
      if (textDiff && textDiff.length <= 256 * 1024) {
        return { content: textDiff, isBinary: false, error: "" };
      }
      return {
        content: "Binary file - diff not available",
        isBinary: true,
        error: "",
      };
    }
    return { content: stdout, isBinary: false, error: "" };
  } catch (err) {
    return { content: "", isBinary: false, error: errorText(err) };
  }
};

// 从 `HEAD@{2024-01-01 00:00:00 +0800}` 拆出 (HEAD, 日期)
const splitReflogSelector = (gd: string): { prefix: string; date: string } => {
  const start = gd.indexOf("@{");
  if (start >= 0 && gd.endsWith("}")) {
    const prefix = gd.slice(0, start);
    const inner = gd.slice(start + 2, -1);
    const isIndex = inner.length > 0 && /^\d+$/.test(inner);
    if (!isIndex) {
      return { prefix, date: inner };
    }
  }
  return { prefix: gd, date: "" };
};

// %gs 形如 "commit: msg"，首词作 action，其余作 message
const splitReflogSubject = (
  subject: string,
): { action: string; message: string } => {
  const trimmed = subject.trim();
  if (!trimmed) {
    return { action: "", message: "" };
  }
  const spaceIdx = trimmed.search(/\s/);
  const head = spaceIdx < 0 ? trimmed : trimmed.slice(0, spaceIdx);
  const rest = spaceIdx < 0 ? "" : trimmed.slice(spaceIdx + 1).trim();
  const action = head.replace(/:$/, "");
  const message = rest.replace(/^:+/, "").trim();
  if (!message) {
    return { action, message: trimmed };
  }
  return { action, message };
};

export const remoteGitReflog = async (
  workspacePath: string,
  limit?: number,
): Promise<GitReflogEntry[]> => {
  const maxCount =
    typeof limit === "number" && limit > 0 ? Math.floor(limit) : 50;
  let output: string;
  try {
    output = await runRemoteGitRaw(workspacePath, [
      "reflog",
      "--date=iso",
      "-n",
      String(maxCount),
      "--format=%gd%x1f%H%x1f%h%x1f%gs",
    ]);
  } catch {
    return [];
  }

  const entries: GitReflogEntry[] = [];
  let index = 0;
  for (const rawLine of output.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (!line) {
      continue;
    }
    // 与 Rust splitn(4, '\x1f') 一致：只按前 3 个分隔符切分
    const segments: string[] = [];
    let start = 0;
    let sepCount = 0;
    while (sepCount < 3) {
      const sep = line.indexOf("\x1f", start);
      if (sep < 0) {
        break;
      }
      segments.push(line.slice(start, sep));
      start = sep + 1;
      sepCount += 1;
    }
    if (sepCount < 3) {
      continue;
    }
    segments.push(line.slice(start));

    const { prefix, date } = splitReflogSelector(segments[0].trim());
    const selector = date ? `${prefix}@{${index}}` : prefix;
    const { action, message } = splitReflogSubject(segments[3].trim());
    entries.push({
      index,
      hash: segments[1].trim(),
      shortHash: segments[2].trim(),
      selector,
      action,
      date,
      message,
    });
    index += 1;
  }
  return entries;
};

export const remoteGitCommitSignature = async (
  workspacePath: string,
  hash: string,
): Promise<GitCommitSignature> => {
  const empty: GitCommitSignature = {
    signed: false,
    status: "",
    signer: null,
    keyId: null,
  };
  const rev = validRefArg(hash);
  if (!rev) {
    return empty;
  }
  let output: string;
  try {
    output = await runRemoteGit(workspacePath, [
      "log",
      "-1",
      "--format=%G?%x1f%GS%x1f%GK",
      rev,
    ]);
  } catch {
    return empty;
  }
  const line = output.split("\n")[0] ?? "";
  const parts = line.split("\x1f");
  const status = (parts[0] ?? "").trim();
  const signer = nonEmpty(parts[1]);
  const keyId = nonEmpty(parts[2]);
  const signed = status.length > 0 && status !== "N";
  return { signed, status, signer, keyId };
};
