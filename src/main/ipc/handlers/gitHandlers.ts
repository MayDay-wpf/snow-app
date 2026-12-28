import { ipcMain } from "electron";
import { manageGitBranch } from "./gitBranchManagement";
import type {
  GitPushPullResult,
  GitStatusResult,
  NativeBridge,
  ResponsesApiStreamChunk,
} from "../../native/types";
import {
  remoteCheckoutBranch,
  remoteCommitChanges,
  remoteCreateBranch,
  remoteDiscardChanges,
  remoteDiscoverGitRepos,
  remoteFetchRemote,
  remoteGetCommitFiles,
  remoteGetCommitStat,
  remoteGetCommitDiff,
  remoteGetCommitFileDiff,
  remoteGetFileDiff,
  remoteGetGitBranches,
  remoteGetGitHead,
  remoteGetGitIdentity,
  remoteGetGitLog,
  remoteGetGitStatus,
  remoteGetGitWorktrees,
  remoteGetRemotes,
  remoteGetStagedDiff,
  remoteGitAddToGitignore,
  remoteGitAmend,
  remoteGitApplyPatch,
  remoteGitBlame,
  remoteGitBranchDivergence,
  remoteGitCherryPick,
  remoteGitCommitSignature,
  remoteGitCompareFileDiff,
  remoteGitCompareRefs,
  remoteGitCreateTag,
  remoteGitDeleteRemoteBranch,
  remoteGitDeleteRemoteTag,
  remoteGitDeleteTag,
  remoteGitDiffStats,
  remoteGitFetchSummary,
  remoteGitFileHistory,
  remoteGitForcePush,
  remoteGitLogFiltered,
  remoteGitMerge,
  remoteGitOperationAbort,
  remoteGitOperationContinue,
  remoteGitOperationSkip,
  remoteGitOperationState,
  remoteGitPullWithStrategy,
  remoteGitPushTag,
  remoteGitRebase,
  remoteGitRebaseSequence,
  remoteGitReflog,
  remoteGitRemoteAdd,
  remoteGitRemoteRemove,
  remoteGitRemoteRename,
  remoteGitRemoteSetUrl,
  remoteGitReset,
  remoteGitResolveConflict,
  remoteGitRevert,
  remoteGitSetUpstream,
  remoteGitStashApply,
  remoteGitStashDiff,
  remoteGitStashDrop,
  remoteGitStashList,
  remoteGitStashPop,
  remoteGitStashPush,
  remoteGitTags,
  remoteGitUnsetUpstream,
  remotePullChanges,
  remotePushChanges,
  remoteStageAll,
  remoteStageFiles,
  remoteUnstageAll,
  remoteUnstageFiles,
} from "../../ssh/remoteGit";
import { safeSend } from "../../utils/safeSend";
import { isStorageReady } from "../../app/storageReady";
import { resolveGitAuthorAvatars } from "../../git/authorAvatars";
import { registerPlatformGitHandlers } from "../../github/platformHandlers";

const GIT_COMMIT_MSG_CHUNK_CHANNEL = "git:commit-msg:chunk";
const GIT_AI_ASSIST_CHUNK_CHANNEL = "git:ai-assist:chunk";

// ===== Git repo scan settings (stored in the app database via system settings) =====
// Mirrors VSCode's `git.repositoryScanMaxDepth` / `git.repositoryScanIgnoredFolders`:
// the default scan depth is 1 (only direct children of the workspace root),
// a negative value means unlimited. `ignoredFolders` are directory names
// (case-insensitive) that are never traversed during discovery.
const GIT_SETTINGS_NAME = "Git settings";
const GIT_SETTINGS_CODE = "git_settings";

type GitScanSettings = {
  maxDepth: number;
  ignoredFolders: string[];
  /** 文件变更监测防抖（毫秒），默认 400 */
  changeDebounceMs: number;
  /** 远程（ssh://）仓库状态轮询间隔（毫秒），默认 10000 */
  remotePollIntervalMs: number;
  /** 变更列表数量上限（0 = 不限制），默认 10000 */
  statusLimit: number;
  /** 文件变化时自动刷新 git status，默认 true */
  autoRefresh: boolean;
  /** 拉取/推送前弹出二次确认气泡，默认 true */
  confirmPullPush: boolean;
  /** 提交信息不符合 Conventional Commits 时给出提示（不阻止提交），默认 false */
  commitConventionCheck: boolean;
};

const DEFAULT_GIT_SCAN_SETTINGS: GitScanSettings = {
  maxDepth: 1,
  ignoredFolders: [],
  changeDebounceMs: 400,
  remotePollIntervalMs: 10000,
  statusLimit: 10000,
  autoRefresh: true,
  confirmPullPush: true,
  commitConventionCheck: false,
};

const toPositiveInteger = (
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(Math.round(value), min), max);
};

const readGitScanSettings = async (
  native: NativeBridge,
): Promise<GitScanSettings> => {
  try {
    const raw = await native.getSystemSettingValue(GIT_SETTINGS_CODE);
    if (!raw) {
      return DEFAULT_GIT_SCAN_SETTINGS;
    }
    const parsed = JSON.parse(raw) as Partial<GitScanSettings>;
    const maxDepth =
      typeof parsed.maxDepth === "number" && Number.isInteger(parsed.maxDepth)
        ? parsed.maxDepth
        : DEFAULT_GIT_SCAN_SETTINGS.maxDepth;
    const ignoredFolders = Array.isArray(parsed.ignoredFolders)
      ? parsed.ignoredFolders.filter(
          (folder): folder is string =>
            typeof folder === "string" && folder.trim().length > 0,
        )
      : [];
    return {
      maxDepth,
      ignoredFolders,
      changeDebounceMs: toPositiveInteger(
        parsed.changeDebounceMs,
        DEFAULT_GIT_SCAN_SETTINGS.changeDebounceMs,
        50,
        60000,
      ),
      remotePollIntervalMs: toPositiveInteger(
        parsed.remotePollIntervalMs,
        DEFAULT_GIT_SCAN_SETTINGS.remotePollIntervalMs,
        1000,
        600000,
      ),
      statusLimit: toPositiveInteger(
        parsed.statusLimit,
        DEFAULT_GIT_SCAN_SETTINGS.statusLimit,
        0,
        1000000,
      ),
      autoRefresh:
        typeof parsed.autoRefresh === "boolean"
          ? parsed.autoRefresh
          : DEFAULT_GIT_SCAN_SETTINGS.autoRefresh,
      confirmPullPush:
        typeof parsed.confirmPullPush === "boolean"
          ? parsed.confirmPullPush
          : DEFAULT_GIT_SCAN_SETTINGS.confirmPullPush,
      commitConventionCheck:
        typeof parsed.commitConventionCheck === "boolean"
          ? parsed.commitConventionCheck
          : DEFAULT_GIT_SCAN_SETTINGS.commitConventionCheck,
    };
  } catch {
    return DEFAULT_GIT_SCAN_SETTINGS;
  }
};

// `ssh://` workspace paths cannot be handled by the local Rust backend;
// they are dispatched to the SSH-backed implementation instead, which
// runs git on the remote host.
const isSshPath = (path: string): boolean => path.startsWith("ssh://");

const requireRepoPath = (value: unknown): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("Repository path is required");
  }
  return value.trim();
};

const requireText = (value: unknown, message: string): string => {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(message);
  }
  return value.trim();
};

// 保留原文格式（如多行提交信息），仅判断非空
const optionalInputString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value : null;

const optionalTrimmedString = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

const parseSkipLimit = (skip: unknown, limit: unknown): [number, number] => {
  const skipCount =
    typeof skip === "number" && Number.isFinite(skip) && skip > 0
      ? Math.floor(skip)
      : 0;
  const maxCount =
    typeof limit === "number" && Number.isFinite(limit) && limit > 0
      ? Math.floor(limit)
      : 50;
  return [skipCount, maxCount];
};

const requireStashIndex = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error("Invalid stash index");
  }
  return value;
};

// 写操作成功后广播状态变化（照 git:manage-branch）
const notifyWriteSuccess = <T extends { success: boolean }>(
  sender: Parameters<typeof safeSend>[0],
  repoPath: string,
  result: T,
): T => {
  if (result.success) safeSend(sender, "git:status-changed", repoPath);
  return result;
};

// 同一仓库的 git status 合并：扫描进行中到达的请求共享一次排在其后的扫描，
// 既保证同一时刻每个仓库最多一个扫描进程，也保证调用方拿到的结果晚于其发起时刻。
const runningStatus = new Map<string, Promise<GitStatusResult>>();
const queuedStatus = new Map<string, Promise<GitStatusResult>>();

const loadStatusCoalesced = (
  key: string,
  load: () => Promise<GitStatusResult>,
): Promise<GitStatusResult> => {
  const queued = queuedStatus.get(key);
  if (queued) {
    return queued;
  }
  const running = runningStatus.get(key);
  if (running) {
    const next = running
      .catch(() => undefined)
      .then(() => {
        queuedStatus.delete(key);
        return loadStatusCoalesced(key, load);
      });
    queuedStatus.set(key, next);
    return next;
  }
  const started = load().finally(() => {
    if (runningStatus.get(key) === started) {
      runningStatus.delete(key);
    }
  });
  runningStatus.set(key, started);
  return started;
};

export const registerGitHandlers = (native: NativeBridge): void => {
  ipcMain.handle(
    "git:manage-branch",
    async (
      event,
      repoPath: unknown,
      action: unknown,
      branch: unknown,
      name: unknown,
      remote: unknown,
      force: unknown,
    ) => {
      if (
        typeof repoPath !== "string" ||
        !repoPath.trim() ||
        typeof branch !== "string" ||
        (action !== "create" && action !== "rename" && action !== "delete") ||
        (name !== undefined && typeof name !== "string") ||
        typeof remote !== "boolean" ||
        (force !== undefined && typeof force !== "boolean")
      ) {
        throw new Error("Invalid branch management arguments");
      }
      const path = repoPath.trim();
      const result = await manageGitBranch(
        path,
        action,
        branch,
        name,
        remote,
        force === true,
      );
      if (result.success) safeSend(event.sender, "git:status-changed", path);
      return result;
    },
  );
  // ===== Git file watcher handlers =====
  ipcMain.handle("git:start-watch", async (event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    if (isSshPath(trimmed)) {
      // Remote repos have no local file watcher; the renderer polls
      // `git:status` instead (see useGitStatus).
      return;
    }
    const settings = await readGitScanSettings(native);
    native.startGitWatch(
      trimmed,
      settings.changeDebounceMs,
      (changedRepoPath: string) => {
        if (!event.sender.isDestroyed()) {
          event.sender.send("git:status-changed", changedRepoPath);
        }
      },
    );
  });

  ipcMain.handle("git:stop-watch", (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    if (isSshPath(trimmed)) {
      return;
    }
    native.stopGitWatch(trimmed);
  });

  // ===== Git handlers =====
  ipcMain.handle("git:status", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return loadStatusCoalesced(trimmed, async () => {
      if (isSshPath(trimmed)) {
        return remoteGetGitStatus(trimmed);
      }
      // 存储初始化期间不等待数据库：先用默认扫描参数返回状态，让 git 面板
      // 与项目 / 会话列表各自加载；后续刷新（watcher / 轮询 / 手动）会读到
      // 持久化设置。
      const settings = isStorageReady()
        ? await readGitScanSettings(native)
        : DEFAULT_GIT_SCAN_SETTINGS;
      return native.getGitStatus(trimmed, settings.statusLimit);
    });
  });

  ipcMain.handle("git:head", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return isSshPath(trimmed)
      ? remoteGetGitHead(trimmed)
      : native.getGitHead(trimmed);
  });

  ipcMain.handle("git:branches", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return isSshPath(trimmed)
      ? remoteGetGitBranches(trimmed)
      : native.getGitBranches(trimmed);
  });

  ipcMain.handle("git:identity", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return isSshPath(trimmed)
      ? remoteGetGitIdentity(trimmed)
      : native.getGitIdentity(trimmed);
  });

  ipcMain.handle("git:worktrees", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return isSshPath(trimmed)
      ? remoteGetGitWorktrees(trimmed)
      : native.getGitWorktrees
        ? native.getGitWorktrees(trimmed)
        : [];
  });

  ipcMain.handle(
    "git:stage",
    async (_event, repoPath: unknown, filePaths: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      const paths = Array.isArray(filePaths)
        ? filePaths.filter((f): f is string => typeof f === "string")
        : [];
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteStageFiles(trimmed, paths)
        : native.gitStageFiles(trimmed, paths);
    },
  );

  ipcMain.handle(
    "git:unstage",
    async (_event, repoPath: unknown, filePaths: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      const paths = Array.isArray(filePaths)
        ? filePaths.filter((f): f is string => typeof f === "string")
        : [];
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteUnstageFiles(trimmed, paths)
        : native.gitUnstageFiles(trimmed, paths);
    },
  );

  ipcMain.handle("git:stage-all", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return isSshPath(trimmed)
      ? remoteStageAll(trimmed)
      : native.gitStageAll(trimmed);
  });

  ipcMain.handle("git:unstage-all", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return isSshPath(trimmed)
      ? remoteUnstageAll(trimmed)
      : native.gitUnstageAll(trimmed);
  });

  ipcMain.handle(
    "git:commit",
    async (_event, repoPath: unknown, message: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof message !== "string" || !message.trim()) {
        throw new Error("Commit message is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteCommitChanges(trimmed, message)
        : native.gitCommit(trimmed, message);
    },
  );

  ipcMain.handle("git:remotes", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    return isSshPath(trimmed)
      ? remoteGetRemotes(trimmed)
      : native.gitRemotes(trimmed);
  });

  ipcMain.handle(
    "git:push",
    async (
      _event,
      repoPath: unknown,
      remote?: unknown,
      branch?: unknown,
      setUpstream?: unknown,
    ) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      const trimmed = repoPath.trim();
      const r =
        typeof remote === "string" && remote.trim() ? remote.trim() : undefined;
      const b =
        typeof branch === "string" && branch.trim() ? branch.trim() : undefined;
      const u = typeof setUpstream === "boolean" ? setUpstream : undefined;
      return isSshPath(trimmed)
        ? remotePushChanges(trimmed, r, b, u)
        : native.gitPush(trimmed, r, b, u);
    },
  );

  ipcMain.handle(
    "git:pull",
    async (_event, repoPath: unknown, remote?: unknown, branch?: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      const trimmed = repoPath.trim();
      const r =
        typeof remote === "string" && remote.trim() ? remote.trim() : undefined;
      const b =
        typeof branch === "string" && branch.trim() ? branch.trim() : undefined;
      return isSshPath(trimmed)
        ? remotePullChanges(trimmed, r, b)
        : native.gitPull(trimmed, r, b);
    },
  );

  // 同一仓库可能被多个组件同时轮询（右面板 GitControl 与顶栏分支下拉的
  // 「变更」Tab 各自调用 useRemotePolling）。共享在途请求，保证一个慢远端
  // 不会被并行 fetch 多次——每次 `git fetch` 都会派生 git.exe +
  // git-remote-https + 凭据助手，叠加起来会耗尽进程与 socket 句柄。
  const inFlightFetches = new Map<string, Promise<GitPushPullResult>>();

  ipcMain.handle("git:fetch", async (_event, repoPath: unknown) => {
    if (typeof repoPath !== "string" || !repoPath.trim()) {
      throw new Error("Repository path is required");
    }
    const trimmed = repoPath.trim();
    const pending = inFlightFetches.get(trimmed);
    if (pending) {
      return pending;
    }
    const request = (
      isSshPath(trimmed) ? remoteFetchRemote(trimmed) : native.gitFetch(trimmed)
    ).finally(() => {
      inFlightFetches.delete(trimmed);
    });
    inFlightFetches.set(trimmed, request);
    return request;
  });

  ipcMain.handle(
    "git:checkout",
    async (_event, repoPath: unknown, branchName: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof branchName !== "string" || !branchName.trim()) {
        throw new Error("Branch name is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteCheckoutBranch(trimmed, branchName.trim())
        : native.gitCheckout(trimmed, branchName.trim());
    },
  );

  ipcMain.handle(
    "git:create-branch",
    async (_event, repoPath: unknown, branchName: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof branchName !== "string" || !branchName.trim()) {
        throw new Error("Branch name is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteCreateBranch(trimmed, branchName.trim())
        : native.gitCreateBranch(trimmed, branchName.trim());
    },
  );

  ipcMain.handle(
    "git:file-diff",
    async (_event, repoPath: unknown, filePath: unknown, staged: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof filePath !== "string" || !filePath.trim()) {
        throw new Error("File path is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteGetFileDiff(trimmed, filePath.trim(), staged === true)
        : native.gitFileDiff(trimmed, filePath.trim(), staged === true);
    },
  );

  ipcMain.handle(
    "git:file-content",
    async (_event, repoPath: unknown, filePath: unknown, revision: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof filePath !== "string" || !filePath.trim()) {
        throw new Error("File path is required");
      }
      const trimmed = repoPath.trim();
      const rev = typeof revision === "string" ? revision.trim() || null : null;
      if (isSshPath(trimmed)) {
        // Remote (SSH) repos cannot read file bytes locally — the caller
        // falls back to the binary-file placeholder.
        throw new Error(
          "File content preview is not supported for remote repositories",
        );
      }
      return native.gitFileContent(trimmed, filePath.trim(), rev);
    },
  );

  ipcMain.handle(
    "git:discard",
    async (_event, repoPath: unknown, filePaths: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      const paths = Array.isArray(filePaths)
        ? filePaths.filter((f): f is string => typeof f === "string")
        : [];
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteDiscardChanges(trimmed, paths)
        : native.gitDiscardChanges(trimmed, paths);
    },
  );

  ipcMain.handle(
    "git:log",
    async (_event, repoPath: unknown, skip: unknown, limit: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      const skipCount =
        typeof skip === "number" && skip > 0 ? Math.floor(skip) : 0;
      const maxCount = typeof limit === "number" && limit > 0 ? limit : 50;
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteGetGitLog(trimmed, skipCount, maxCount)
        : native.getGitLog(trimmed, skipCount, maxCount);
    },
  );

  // 单个提交的改动统计：渲染端悬停提交卡片时按需查询，首屏 git log 不再
  // 为每条提交计算 --shortstat。
  ipcMain.handle(
    "git:commit-stat",
    async (_event, repoPath: unknown, hash: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof hash !== "string" || !hash.trim()) {
        throw new Error("Commit hash is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteGetCommitStat(trimmed, hash.trim())
        : native.getGitCommitStat(trimmed, hash.trim());
    },
  );

  ipcMain.handle(
    "git:commit-files",
    async (_event, repoPath: unknown, hash: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof hash !== "string" || !hash.trim()) {
        throw new Error("Commit hash is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteGetCommitFiles(trimmed, hash.trim())
        : native.getGitCommitFiles(trimmed, hash.trim());
    },
  );

  ipcMain.handle(
    "git:commit-diff",
    async (_event, repoPath: unknown, hash: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof hash !== "string" || !hash.trim()) {
        throw new Error("Commit hash is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteGetCommitDiff(trimmed, hash.trim())
        : native.getCommitDiff(trimmed, hash.trim());
    },
  );

  ipcMain.handle(
    "git:commit-file-diff",
    async (_event, repoPath: unknown, hash: unknown, filePath: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof hash !== "string" || !hash.trim()) {
        throw new Error("Commit hash is required");
      }
      if (typeof filePath !== "string" || !filePath.trim()) {
        throw new Error("File path is required");
      }
      const trimmed = repoPath.trim();
      return isSshPath(trimmed)
        ? remoteGetCommitFileDiff(trimmed, hash.trim(), filePath.trim())
        : native.gitCommitFileDiff(trimmed, hash.trim(), filePath.trim());
    },
  );
  // ===== Git repo discovery =====
  ipcMain.handle("git:discover-repos", async (_event, rootPath: unknown) => {
    if (typeof rootPath !== "string" || !rootPath.trim()) {
      throw new Error("Root path is required");
    }
    const trimmed = rootPath.trim();
    if (isSshPath(trimmed)) {
      return remoteDiscoverGitRepos(trimmed);
    }
    const settings = await readGitScanSettings(native);
    return native.discoverGitRepos(
      trimmed,
      settings.maxDepth,
      settings.ignoredFolders,
    );
  });

  // ===== Git repo scan settings =====
  ipcMain.handle("git-settings:get", async () => readGitScanSettings(native));

  ipcMain.handle("git-settings:set", async (_event, value: unknown) => {
    const source = (value ?? {}) as Partial<GitScanSettings>;
    const maxDepth =
      typeof source.maxDepth === "number" && Number.isInteger(source.maxDepth)
        ? source.maxDepth
        : DEFAULT_GIT_SCAN_SETTINGS.maxDepth;
    const ignoredFolders = Array.isArray(source.ignoredFolders)
      ? source.ignoredFolders.filter(
          (folder): folder is string =>
            typeof folder === "string" && folder.trim().length > 0,
        )
      : [];
    const normalized: GitScanSettings = {
      maxDepth,
      ignoredFolders,
      changeDebounceMs: toPositiveInteger(
        source.changeDebounceMs,
        DEFAULT_GIT_SCAN_SETTINGS.changeDebounceMs,
        50,
        60000,
      ),
      remotePollIntervalMs: toPositiveInteger(
        source.remotePollIntervalMs,
        DEFAULT_GIT_SCAN_SETTINGS.remotePollIntervalMs,
        1000,
        600000,
      ),
      statusLimit: toPositiveInteger(
        source.statusLimit,
        DEFAULT_GIT_SCAN_SETTINGS.statusLimit,
        0,
        1000000,
      ),
      autoRefresh:
        typeof source.autoRefresh === "boolean"
          ? source.autoRefresh
          : DEFAULT_GIT_SCAN_SETTINGS.autoRefresh,
      confirmPullPush:
        typeof source.confirmPullPush === "boolean"
          ? source.confirmPullPush
          : DEFAULT_GIT_SCAN_SETTINGS.confirmPullPush,
      commitConventionCheck:
        typeof source.commitConventionCheck === "boolean"
          ? source.commitConventionCheck
          : DEFAULT_GIT_SCAN_SETTINGS.commitConventionCheck,
    };
    await native.setSystemSetting(
      GIT_SETTINGS_NAME,
      GIT_SETTINGS_CODE,
      JSON.stringify(normalized),
    );
    return normalized;
  });

  // Worktree APIs are local-repository operations; SSH projects are rejected
  // rather than silently routed through a different contract.
  ipcMain.handle("git:worktrees:list", async (_event, directoryId: unknown) => {
    if (typeof directoryId !== "string" || !directoryId.trim()) {
      throw new Error("Directory ID is required");
    }
    return native.gitListWorktrees(directoryId.trim());
  });

  ipcMain.handle(
    "git:worktrees:create",
    async (
      _event,
      directoryId: unknown,
      branchName: unknown,
      baseRef: unknown,
    ) => {
      if (
        typeof directoryId !== "string" ||
        !directoryId.trim() ||
        typeof branchName !== "string" ||
        !branchName.trim() ||
        typeof baseRef !== "string" ||
        !baseRef.trim()
      ) {
        throw new Error("Directory ID, branch name, and base ref are required");
      }
      return native.gitCreateWorktree(
        directoryId.trim(),
        branchName.trim(),
        baseRef.trim(),
      );
    },
  );

  ipcMain.handle(
    "git:worktrees:remove",
    async (_event, directoryId: unknown, worktreeId: unknown) => {
      if (typeof directoryId !== "string" || !directoryId.trim()) {
        throw new Error("Directory ID is required");
      }
      if (typeof worktreeId !== "string" || !worktreeId.trim()) {
        throw new Error("Worktree ID is required");
      }
      await native.gitRemoveWorktree(directoryId.trim(), worktreeId.trim());
    },
  );

  ipcMain.handle(
    "git:worktrees:get-conversation",
    async (_event, conversationId: unknown) => {
      if (typeof conversationId !== "string" || !conversationId.trim()) {
        throw new Error("Conversation ID is required");
      }
      return native.getConversationWorktree(conversationId.trim());
    },
  );

  ipcMain.handle(
    "git:worktrees:list-conversation-bindings",
    async (_event, conversationIds: unknown) => {
      if (
        !Array.isArray(conversationIds) ||
        conversationIds.some(
          (conversationId) =>
            typeof conversationId !== "string" || !conversationId.trim(),
        )
      ) {
        throw new Error("Conversation IDs must be a non-empty string array");
      }
      return native.getConversationWorktrees(
        conversationIds.map((conversationId) => conversationId.trim()),
      );
    },
  );

  ipcMain.handle(
    "git:worktrees:set-conversation",
    async (_event, conversationId: unknown, worktreeId: unknown) => {
      if (typeof conversationId !== "string" || !conversationId.trim()) {
        throw new Error("Conversation ID is required");
      }
      if (worktreeId !== null && typeof worktreeId !== "string") {
        throw new Error("Worktree ID must be a string or null");
      }
      await native.setConversationWorktree(
        conversationId.trim(),
        typeof worktreeId === "string" ? worktreeId : null,
      );
    },
  );

  // ===== Git history & conflict operations =====
  ipcMain.handle(
    "git:cherry-pick",
    async (event, repoPath: unknown, hash: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const commitHash = requireText(hash, "Commit hash is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitCherryPick(trimmed, commitHash)
        : native.gitCherryPick(trimmed, commitHash));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:revert",
    async (event, repoPath: unknown, hash: unknown, mainline?: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const commitHash = requireText(hash, "Commit hash is required");
      let mainlineNumber: number | null = null;
      if (mainline !== undefined && mainline !== null) {
        if (
          typeof mainline !== "number" ||
          !Number.isInteger(mainline) ||
          mainline <= 0
        ) {
          throw new Error("Invalid mainline");
        }
        mainlineNumber = mainline;
      }
      const result = await (isSshPath(trimmed)
        ? remoteGitRevert(trimmed, commitHash, mainlineNumber ?? undefined)
        : native.gitRevert(trimmed, commitHash, mainlineNumber));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:reset",
    async (event, repoPath: unknown, hash: unknown, mode: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const commitHash = requireText(hash, "Commit hash is required");
      if (mode !== "soft" && mode !== "mixed" && mode !== "hard") {
        throw new Error("Invalid reset mode");
      }
      const result = await (isSshPath(trimmed)
        ? remoteGitReset(trimmed, commitHash, mode)
        : native.gitReset(trimmed, commitHash, mode));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:amend",
    async (event, repoPath: unknown, message?: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const messageText = optionalInputString(message);
      const result = await (isSshPath(trimmed)
        ? remoteGitAmend(trimmed, messageText ?? undefined)
        : native.gitAmend(trimmed, messageText));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:merge",
    async (event, repoPath: unknown, refName: unknown, noFf: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const ref = requireText(refName, "Ref name is required");
      if (typeof noFf !== "boolean") {
        throw new Error("Invalid merge options");
      }
      const result = await (isSshPath(trimmed)
        ? remoteGitMerge(trimmed, ref, noFf)
        : native.gitMerge(trimmed, ref, noFf));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:rebase",
    async (event, repoPath: unknown, onto: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const ontoRef = requireText(onto, "Rebase target is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitRebase(trimmed, ontoRef)
        : native.gitRebase(trimmed, ontoRef));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:rebase-sequence",
    async (event, repoPath: unknown, base: unknown, actions: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const baseRef = requireText(base, "Base commit is required");
      if (!Array.isArray(actions)) {
        throw new Error("Rebase actions are required");
      }
      const steps = actions.map((step) => {
        const record = (step ?? {}) as Record<string, unknown>;
        if (
          typeof record.hash !== "string" ||
          !record.hash.trim() ||
          typeof record.action !== "string" ||
          !record.action.trim()
        ) {
          throw new Error("Invalid rebase step");
        }
        return {
          hash: record.hash.trim(),
          action: record.action.trim(),
          message:
            typeof record.message === "string" && record.message
              ? record.message
              : null,
        };
      });
      const result = await (isSshPath(trimmed)
        ? remoteGitRebaseSequence(trimmed, baseRef, steps)
        : native.gitRebaseSequence(trimmed, baseRef, steps));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle("git:operation-state", async (_event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    return isSshPath(trimmed)
      ? remoteGitOperationState(trimmed)
      : native.gitGetOperationState(trimmed);
  });

  ipcMain.handle("git:operation-continue", async (event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    const result = await (isSshPath(trimmed)
      ? remoteGitOperationContinue(trimmed)
      : native.gitOperationContinue(trimmed));
    return notifyWriteSuccess(event.sender, trimmed, result);
  });

  ipcMain.handle("git:operation-abort", async (event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    const result = await (isSshPath(trimmed)
      ? remoteGitOperationAbort(trimmed)
      : native.gitOperationAbort(trimmed));
    return notifyWriteSuccess(event.sender, trimmed, result);
  });

  ipcMain.handle("git:operation-skip", async (event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    const result = await (isSshPath(trimmed)
      ? remoteGitOperationSkip(trimmed)
      : native.gitOperationSkip(trimmed));
    return notifyWriteSuccess(event.sender, trimmed, result);
  });

  ipcMain.handle(
    "git:resolve-conflict",
    async (event, repoPath: unknown, filePath: unknown, strategy: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const path = requireText(filePath, "File path is required");
      if (strategy !== "ours" && strategy !== "theirs" && strategy !== "both") {
        throw new Error("Invalid conflict resolution strategy");
      }
      const result = await (isSshPath(trimmed)
        ? remoteGitResolveConflict(trimmed, path, strategy)
        : native.gitResolveConflict(trimmed, path, strategy));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  // ===== Git stash & tags =====
  ipcMain.handle("git:stash-list", async (_event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    return isSshPath(trimmed)
      ? remoteGitStashList(trimmed)
      : native.gitStashList(trimmed);
  });

  ipcMain.handle(
    "git:stash-push",
    async (
      event,
      repoPath: unknown,
      message?: unknown,
      includeUntracked?: unknown,
    ) => {
      const trimmed = requireRepoPath(repoPath);
      const messageText = optionalInputString(message);
      const withUntracked = includeUntracked === true;
      const result = await (isSshPath(trimmed)
        ? remoteGitStashPush(trimmed, messageText ?? undefined, withUntracked)
        : native.gitStashPush(trimmed, messageText, withUntracked));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:stash-apply",
    async (event, repoPath: unknown, index: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const stashIndex = requireStashIndex(index);
      const result = await (isSshPath(trimmed)
        ? remoteGitStashApply(trimmed, stashIndex)
        : native.gitStashApply(trimmed, stashIndex));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:stash-pop",
    async (event, repoPath: unknown, index: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const stashIndex = requireStashIndex(index);
      const result = await (isSshPath(trimmed)
        ? remoteGitStashPop(trimmed, stashIndex)
        : native.gitStashPop(trimmed, stashIndex));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:stash-drop",
    async (event, repoPath: unknown, index: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const stashIndex = requireStashIndex(index);
      const result = await (isSshPath(trimmed)
        ? remoteGitStashDrop(trimmed, stashIndex)
        : native.gitStashDrop(trimmed, stashIndex));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:stash-diff",
    async (_event, repoPath: unknown, index: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const stashIndex = requireStashIndex(index);
      return isSshPath(trimmed)
        ? remoteGitStashDiff(trimmed, stashIndex)
        : native.gitStashDiff(trimmed, stashIndex);
    },
  );

  ipcMain.handle("git:tags", async (_event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    return isSshPath(trimmed)
      ? remoteGitTags(trimmed)
      : native.gitGetTags(trimmed);
  });

  ipcMain.handle(
    "git:create-tag",
    async (
      event,
      repoPath: unknown,
      name: unknown,
      target?: unknown,
      message?: unknown,
    ) => {
      const trimmed = requireRepoPath(repoPath);
      const tagName = requireText(name, "Tag name is required");
      const targetRef = optionalTrimmedString(target);
      const tagMessage = optionalInputString(message);
      const result = await (isSshPath(trimmed)
        ? remoteGitCreateTag(
            trimmed,
            tagName,
            targetRef ?? undefined,
            tagMessage ?? undefined,
          )
        : native.gitCreateTag(trimmed, tagName, targetRef, tagMessage));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:delete-tag",
    async (event, repoPath: unknown, name: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const tagName = requireText(name, "Tag name is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitDeleteTag(trimmed, tagName)
        : native.gitDeleteTag(trimmed, tagName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:push-tag",
    async (event, repoPath: unknown, remote: unknown, name: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const remoteName = requireText(remote, "Remote name is required");
      const tagName = requireText(name, "Tag name is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitPushTag(trimmed, remoteName, tagName)
        : native.gitPushTag(trimmed, remoteName, tagName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:delete-remote-tag",
    async (event, repoPath: unknown, remote: unknown, name: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const remoteName = requireText(remote, "Remote name is required");
      const tagName = requireText(name, "Tag name is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitDeleteRemoteTag(trimmed, remoteName, tagName)
        : native.gitDeleteRemoteTag(trimmed, remoteName, tagName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  // ===== Git staging / sync / branches / remotes extras =====
  ipcMain.handle(
    "git:apply-patch",
    async (event, repoPath: unknown, patch: unknown, mode: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      if (typeof patch !== "string" || !patch.trim()) {
        throw new Error("Patch content is required");
      }
      if (
        mode !== "stage" &&
        mode !== "unstage" &&
        mode !== "discard-unstaged"
      ) {
        throw new Error("Invalid patch mode");
      }
      const result = await (isSshPath(trimmed)
        ? remoteGitApplyPatch(trimmed, patch, mode)
        : native.gitApplyPatch(trimmed, patch, mode));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle("git:diff-stats", async (_event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    return isSshPath(trimmed)
      ? remoteGitDiffStats(trimmed)
      : native.gitDiffStats(trimmed);
  });

  ipcMain.handle(
    "git:add-to-gitignore",
    async (event, repoPath: unknown, paths: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const list = Array.isArray(paths)
        ? paths.filter(
            (p): p is string => typeof p === "string" && p.trim() !== "",
          )
        : [];
      const result = await (isSshPath(trimmed)
        ? remoteGitAddToGitignore(trimmed, list)
        : native.gitAddToGitignore(trimmed, list));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:force-push",
    async (event, repoPath: unknown, remote?: unknown, branch?: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const remoteName = optionalTrimmedString(remote);
      const branchName = optionalTrimmedString(branch);
      const result = await (isSshPath(trimmed)
        ? remoteGitForcePush(
            trimmed,
            remoteName ?? undefined,
            branchName ?? undefined,
          )
        : native.gitForcePush(trimmed, remoteName, branchName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:pull-with-strategy",
    async (
      event,
      repoPath: unknown,
      remote?: unknown,
      branch?: unknown,
      strategy?: unknown,
    ) => {
      const trimmed = requireRepoPath(repoPath);
      if (
        strategy !== "merge" &&
        strategy !== "rebase" &&
        strategy !== "ff-only"
      ) {
        throw new Error("Invalid pull strategy");
      }
      const remoteName = optionalTrimmedString(remote);
      const branchName = optionalTrimmedString(branch);
      const result = await (isSshPath(trimmed)
        ? remoteGitPullWithStrategy(
            trimmed,
            remoteName ?? undefined,
            branchName ?? undefined,
            strategy,
          )
        : native.gitPullWithStrategy(
            trimmed,
            remoteName,
            branchName,
            strategy,
          ));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle("git:fetch-summary", async (event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    const result = await (isSshPath(trimmed)
      ? remoteGitFetchSummary(trimmed)
      : native.gitFetchSummary(trimmed));
    return notifyWriteSuccess(event.sender, trimmed, result);
  });

  ipcMain.handle("git:branch-divergence", async (_event, repoPath: unknown) => {
    const trimmed = requireRepoPath(repoPath);
    return isSshPath(trimmed)
      ? remoteGitBranchDivergence(trimmed)
      : native.gitBranchDivergence(trimmed);
  });

  ipcMain.handle(
    "git:set-upstream",
    async (event, repoPath: unknown, branch: unknown, upstream: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const branchName = requireText(branch, "Branch name is required");
      const upstreamRef = requireText(upstream, "Upstream is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitSetUpstream(trimmed, branchName, upstreamRef)
        : native.gitSetUpstream(trimmed, branchName, upstreamRef));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:unset-upstream",
    async (event, repoPath: unknown, branch: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const branchName = requireText(branch, "Branch name is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitUnsetUpstream(trimmed, branchName)
        : native.gitUnsetUpstream(trimmed, branchName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:delete-remote-branch",
    async (event, repoPath: unknown, remote: unknown, branch: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const remoteName = requireText(remote, "Remote name is required");
      const branchName = requireText(branch, "Branch name is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitDeleteRemoteBranch(trimmed, remoteName, branchName)
        : native.gitDeleteRemoteBranch(trimmed, remoteName, branchName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:remote-add",
    async (event, repoPath: unknown, name: unknown, url: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const remoteName = requireText(name, "Remote name is required");
      const remoteUrl = requireText(url, "Remote URL is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitRemoteAdd(trimmed, remoteName, remoteUrl)
        : native.gitRemoteAdd(trimmed, remoteName, remoteUrl));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:remote-remove",
    async (event, repoPath: unknown, name: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const remoteName = requireText(name, "Remote name is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitRemoteRemove(trimmed, remoteName)
        : native.gitRemoteRemove(trimmed, remoteName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:remote-set-url",
    async (event, repoPath: unknown, name: unknown, url: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const remoteName = requireText(name, "Remote name is required");
      const remoteUrl = requireText(url, "Remote URL is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitRemoteSetUrl(trimmed, remoteName, remoteUrl)
        : native.gitRemoteSetUrl(trimmed, remoteName, remoteUrl));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  ipcMain.handle(
    "git:remote-rename",
    async (event, repoPath: unknown, oldName: unknown, newName: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const previousName = requireText(oldName, "Remote name is required");
      const nextName = requireText(newName, "Remote name is required");
      const result = await (isSshPath(trimmed)
        ? remoteGitRemoteRename(trimmed, previousName, nextName)
        : native.gitRemoteRename(trimmed, previousName, nextName));
      return notifyWriteSuccess(event.sender, trimmed, result);
    },
  );

  // ===== Git search / compare / reflog / signature =====
  ipcMain.handle(
    "git:log-filtered",
    async (
      _event,
      repoPath: unknown,
      skip: unknown,
      limit: unknown,
      filter: unknown,
    ) => {
      const trimmed = requireRepoPath(repoPath);
      const [skipCount, maxCount] = parseSkipLimit(skip, limit);
      const source =
        filter !== null && typeof filter === "object"
          ? (filter as Record<string, unknown>)
          : {};
      const normalizedFilter = {
        path: optionalTrimmedString(source.path),
        author: optionalTrimmedString(source.author),
        grep: optionalTrimmedString(source.grep),
        since: optionalTrimmedString(source.since),
        until: optionalTrimmedString(source.until),
      };
      if (isSshPath(trimmed)) {
        return remoteGitLogFiltered(
          trimmed,
          skipCount,
          maxCount,
          normalizedFilter,
        );
      }
      return native.gitLogFiltered(
        trimmed,
        skipCount,
        maxCount,
        normalizedFilter.path,
        normalizedFilter.author,
        normalizedFilter.grep,
        normalizedFilter.since,
        normalizedFilter.until,
      );
    },
  );

  ipcMain.handle(
    "git:file-history",
    async (
      _event,
      repoPath: unknown,
      path: unknown,
      skip: unknown,
      limit: unknown,
    ) => {
      const trimmed = requireRepoPath(repoPath);
      const filePath = requireText(path, "File path is required");
      const [skipCount, maxCount] = parseSkipLimit(skip, limit);
      return isSshPath(trimmed)
        ? remoteGitFileHistory(trimmed, filePath, skipCount, maxCount)
        : native.gitFileHistory(trimmed, filePath, skipCount, maxCount);
    },
  );

  ipcMain.handle(
    "git:blame",
    async (_event, repoPath: unknown, path: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const filePath = requireText(path, "File path is required");
      return isSshPath(trimmed)
        ? remoteGitBlame(trimmed, filePath)
        : native.gitBlame(trimmed, filePath);
    },
  );

  ipcMain.handle(
    "git:compare-refs",
    async (_event, repoPath: unknown, base: unknown, head: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const baseRef = requireText(base, "Base ref is required");
      const headRef = requireText(head, "Head ref is required");
      return isSshPath(trimmed)
        ? remoteGitCompareRefs(trimmed, baseRef, headRef)
        : native.gitCompareRefs(trimmed, baseRef, headRef);
    },
  );

  ipcMain.handle(
    "git:compare-file-diff",
    async (
      _event,
      repoPath: unknown,
      base: unknown,
      head: unknown,
      path: unknown,
    ) => {
      const trimmed = requireRepoPath(repoPath);
      const baseRef = requireText(base, "Base ref is required");
      const headRef = requireText(head, "Head ref is required");
      const filePath = requireText(path, "File path is required");
      return isSshPath(trimmed)
        ? remoteGitCompareFileDiff(trimmed, baseRef, headRef, filePath)
        : native.gitCompareFileDiff(trimmed, baseRef, headRef, filePath);
    },
  );

  ipcMain.handle(
    "git:reflog",
    async (_event, repoPath: unknown, limit?: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const maxCount =
        typeof limit === "number" && Number.isFinite(limit) && limit > 0
          ? Math.floor(limit)
          : 50;
      return isSshPath(trimmed)
        ? remoteGitReflog(trimmed, maxCount)
        : native.gitReflog(trimmed, maxCount);
    },
  );

  ipcMain.handle(
    "git:commit-signature",
    async (_event, repoPath: unknown, hash: unknown) => {
      const trimmed = requireRepoPath(repoPath);
      const commitHash = requireText(hash, "Commit hash is required");
      return isSshPath(trimmed)
        ? remoteGitCommitSignature(trimmed, commitHash)
        : native.gitCommitSignature(trimmed, commitHash);
    },
  );

  // ===== AI commit message generation =====
  ipcMain.handle(
    "git:generate-commit-message",
    async (event, repoPath: unknown, streamId: unknown, hint: unknown) => {
      if (typeof repoPath !== "string" || !repoPath.trim()) {
        throw new Error("Repository path is required");
      }
      if (typeof streamId !== "string" || !streamId.trim()) {
        throw new Error("Stream ID is required");
      }

      const normalizedStreamId = streamId.trim();
      const trimmed = repoPath.trim();
      // 提交信息框里的内容作为生成偏好（如语种）或草稿传给模型。
      const commitHint = typeof hint === "string" ? hint.trim() : "";

      const onChunk = (chunk: ResponsesApiStreamChunk): void => {
        safeSend(event.sender, GIT_COMMIT_MSG_CHUNK_CHANNEL, {
          streamId: normalizedStreamId,
          chunk,
        });
      };

      if (isSshPath(trimmed)) {
        // The diff must be produced on the remote host; the AI generation
        // itself still runs through the Rust backend.
        const stagedDiff = await remoteGetStagedDiff(trimmed);
        return await native.generateCommitMessageFromDiff(
          stagedDiff,
          onChunk,
          normalizedStreamId,
          commitHint,
        );
      }

      return await native.generateCommitMessage(
        trimmed,
        onChunk,
        normalizedStreamId,
        commitHint,
      );
    },
  );

  // ===== AI git assist =====
  ipcMain.handle(
    "git:ai-assist",
    async (
      event,
      repoPath: unknown,
      task: unknown,
      payload: unknown,
      streamId: unknown,
    ) => {
      const trimmed = requireRepoPath(repoPath);
      const taskName = requireText(task, "Task is required");
      if (typeof streamId !== "string" || !streamId.trim()) {
        throw new Error("Stream ID is required");
      }
      const normalizedStreamId = streamId.trim();
      const payloadText = typeof payload === "string" ? payload : "";

      const onChunk = (chunk: ResponsesApiStreamChunk): void => {
        safeSend(event.sender, GIT_AI_ASSIST_CHUNK_CHANNEL, {
          streamId: normalizedStreamId,
          chunk,
        });
      };

      if (isSshPath(trimmed)) {
        // SSH 仅支持从文本提供内容的两个任务，其余任务要求本地仓库。
        if (taskName === "review_staged") {
          const stagedDiff = await remoteGetStagedDiff(trimmed);
          return await native.gitAiAssistFromContent(
            stagedDiff,
            taskName,
            payloadText,
            onChunk,
            normalizedStreamId,
          );
        }
        if (taskName === "branch_name") {
          return await native.gitAiAssistFromContent(
            "",
            taskName,
            payloadText,
            onChunk,
            normalizedStreamId,
          );
        }
        throw new Error("Only available for local repositories");
      }

      return await native.gitAiAssist(
        trimmed,
        taskName,
        payloadText,
        onChunk,
        normalizedStreamId,
      );
    },
  );

  // 按作者邮箱反查 GitHub 头像（供提交悬停卡片使用）。非 GitHub 远端或网络异常
  // 时返回空对象，渲染进程继续按静态规则回退，不影响任何交互。
  ipcMain.handle(
    "git:author-avatars",
    async (_event, remoteUrl: unknown, emails: unknown) => {
      const remote = typeof remoteUrl === "string" ? remoteUrl : null;
      const list = Array.isArray(emails)
        ? emails.filter((email): email is string => typeof email === "string")
        : [];
      return resolveGitAuthorAvatars(remote, list);
    },
  );

  registerPlatformGitHandlers(native);
};
