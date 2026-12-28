import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { GitHeadInfo, GitStatusResult } from "../../../../preload";
import { notifyGitRepoUpdated } from "./gitRepoEvents";
import { acquireGitWatch, releaseGitWatch } from "./gitWatchRegistry";

// Fallbacks used until the persisted settings load (a few ms).
const DEFAULT_REMOTE_POLL_INTERVAL_MS = 10_000;
const DEFAULT_CHANGE_DEBOUNCE_MS = 400;

type GitScanSettings = {
  maxDepth: number;
  ignoredFolders: string[];
  changeDebounceMs: number;
  remotePollIntervalMs: number;
  statusLimit: number;
  autoRefresh: boolean;
  confirmPullPush: boolean;
  commitConventionCheck: boolean;
};

type GitRepoQuery<T> = {
  data: T | null;
  isLoading: boolean;
  error: string | null;
  /** error 所属的仓库路径：切换仓库后首帧仍可能带着上一个仓库的错误。 */
  errorPath: string | null;
  /** data 属于上一个仓库（仓库切换后尚未取回新数据）。 */
  isStale: boolean;
  refresh: () => Promise<void>;
};

type UseGitStatusResult = {
  status: GitStatusResult | null;
  isLoading: boolean;
  error: string | null;
  /** error 所属的仓库路径（见 GitRepoQuery.errorPath）。 */
  errorPath: string | null;
  isStale: boolean;
  refresh: () => Promise<void>;
};

// 最近一次完整状态的变更数：只由完整状态查询写入，顶栏等轻量入口只读取
// 缓存；需要最新值时显式调用 refreshGitChangeCount。
const changeCounts = new Map<string, number>();
const changeCountListeners = new Set<() => void>();

const publishChangeCount = (repoPath: string, count: number): void => {
  if (changeCounts.get(repoPath) === count) {
    return;
  }
  changeCounts.set(repoPath, count);
  for (const listener of changeCountListeners) {
    listener();
  }
};

const subscribeChangeCounts = (listener: () => void): (() => void) => {
  changeCountListeners.add(listener);
  return () => {
    changeCountListeners.delete(listener);
  };
};

export const useGitChangeCount = (
  repoPath: string | undefined | null,
): number =>
  useSyncExternalStore(subscribeChangeCounts, () =>
    repoPath ? (changeCounts.get(repoPath) ?? 0) : 0,
  );

// 轻量入口（顶栏分支下拉）打开时主动取一次变更数：只查询状态，不建立监视。
const CHANGE_COUNT_MIN_INTERVAL_MS = 800;
const changeCountRefreshes = new Map<string, Promise<void>>();
const changeCountRefreshedAt = new Map<string, number>();

export const refreshGitChangeCount = (
  repoPath: string | null | undefined,
): Promise<void> => {
  if (!repoPath) {
    return Promise.resolve();
  }
  const pending = changeCountRefreshes.get(repoPath);
  if (pending) {
    return pending;
  }
  const now = Date.now();
  if (
    now - (changeCountRefreshedAt.get(repoPath) ?? 0) <
    CHANGE_COUNT_MIN_INTERVAL_MS
  ) {
    return Promise.resolve();
  }
  changeCountRefreshedAt.set(repoPath, now);
  const request = window.snow
    .gitStatus(repoPath)
    .then((status) => {
      publishChangeCount(repoPath, status.isRepo ? status.files.length : 0);
    })
    .catch(() => {
      // 失败时保留上次数量，不打扰用户。
    })
    .finally(() => {
      changeCountRefreshes.delete(repoPath);
    });
  changeCountRefreshes.set(repoPath, request);
  return request;
};

const isSshPath = (path: string): boolean => path.startsWith("ssh://");

// status 取回成功即广播"仓库已更新"：提交图与状态共用同一刷新触发点。
const loadGitStatus = async (path: string): Promise<GitStatusResult> => {
  const status = await window.snow.gitStatus(path);
  notifyGitRepoUpdated(path);
  return status;
};

const loadGitHead = (path: string): Promise<GitHeadInfo> =>
  window.snow.gitHead(path);

/**
 * 按仓库拉取数据并随文件变化自动刷新。enabled 为 false 时完全暂停：不拉取、
 * 不监视、不轮询，重新启用时补拉一次。结果与发起时的仓库绑定，切换仓库后
 * 迟到的旧仓库结果不会显示到新仓库上。
 */
const useGitRepoQuery = <T>(
  repoPath: string | undefined | null,
  enabled: boolean,
  load: (path: string) => Promise<T>,
  options: { retainStaleData?: boolean } = {},
): GitRepoQuery<T> => {
  const [snapshot, setSnapshot] = useState<{ path: string; data: T } | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // error 的归属仓库：切换仓库后首帧仍可能残留上一个仓库的错误。
  const [errorPath, setErrorPath] = useState<string | null>(null);
  const cancelledRef = useRef(false);
  const repoPathRef = useRef<string | null>(null);
  const enabledRef = useRef(enabled);
  const requestIdRef = useRef(0);
  const watcherDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Timestamp of the last explicit refresh(). Watcher events arriving
  // shortly after an explicit refresh are suppressed because they are
  // almost always caused by our own git operations (stage/unstage/commit)
  // and the explicit refresh already fetched the correct status.
  const lastExplicitRefreshRef = useRef(0);
  // Git scan settings, loaded once from the backend.
  const settingsRef = useRef<GitScanSettings | null>(null);

  const fetchData = useCallback(async () => {
    const path = repoPathRef.current;
    // Increment request ID so stale responses can be discarded
    const myId = ++requestIdRef.current;
    if (!path) {
      setSnapshot(null);
      setError(null);
      setErrorPath(null);
      setIsLoading(false);
      return;
    }

    const isCurrent = (): boolean =>
      !cancelledRef.current &&
      myId === requestIdRef.current &&
      path === repoPathRef.current;
    setIsLoading(true);
    setError(null);
    setErrorPath(null);

    try {
      const result = await load(path);
      if (isCurrent()) {
        setSnapshot({ path, data: result });
      }
    } catch (err) {
      if (isCurrent()) {
        setError(err instanceof Error ? err.message : "git.getStatusError");
        // 记录错误归属：上层据此排除切换仓库首帧残留的旧仓库 error。
        setErrorPath(path);
      }
    } finally {
      if (isCurrent()) {
        setIsLoading(false);
      }
    }
  }, [load]);

  useEffect(() => {
    cancelledRef.current = false;
    repoPathRef.current = repoPath ?? null;
    enabledRef.current = enabled;
    if (!enabled) {
      return;
    }

    void fetchData();

    // Load git scan settings (debounce / poll interval / auto-refresh).
    void window.snow
      .getGitScanSettings()
      .then((settings) => {
        settingsRef.current = settings;
      })
      .catch(() => {
        settingsRef.current = null;
      });

    const isRemote = !!repoPath && isSshPath(repoPath);

    // Remote repos have no local file watcher — poll instead.
    const pollTimer = isRemote
      ? setInterval(() => {
          if (!document.hidden) {
            void fetchData();
          }
        }, settingsRef.current?.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS)
      : null;

    const autoRefresh = settingsRef.current?.autoRefresh ?? true;
    const debounceMs =
      settingsRef.current?.changeDebounceMs ?? DEFAULT_CHANGE_DEBOUNCE_MS;

    const watchedPath = repoPath && !isRemote && autoRefresh ? repoPath : null;
    if (watchedPath) {
      acquireGitWatch(watchedPath);
    }

    const unsubscribe = window.snow.onGitStatusChanged((changedRepoPath) => {
      if (
        !cancelledRef.current &&
        repoPath &&
        changedRepoPath === repoPath &&
        (settingsRef.current?.autoRefresh ?? true)
      ) {
        // If an explicit refresh happened recently, skip watcher events
        // during a short cooldown window. The explicit refresh (triggered
        // after our own stage/unstage/commit) already fetched the correct
        // status. Watcher events from the same operation arriving after
        // the refresh would cause a stale fetch that can overwrite the
        // correct state with a transient/in-progress one.
        const sinceLastRefresh = Date.now() - lastExplicitRefreshRef.current;
        if (sinceLastRefresh < 2000) {
          return;
        }

        // Debounce watcher-triggered refreshes. During operations like branch
        // checkout, many files change at once and the watcher fires mid-operation,
        // producing transient git status. Debouncing collapses these events so
        // we only fetch once the flurry settles.
        if (watcherDebounceRef.current) {
          clearTimeout(watcherDebounceRef.current);
        }
        watcherDebounceRef.current = setTimeout(() => {
          watcherDebounceRef.current = null;
          void fetchData();
        }, debounceMs);
      }
    });

    return () => {
      cancelledRef.current = true;
      unsubscribe();

      if (pollTimer) {
        clearInterval(pollTimer);
      }
      if (watcherDebounceRef.current) {
        clearTimeout(watcherDebounceRef.current);
        watcherDebounceRef.current = null;
      }
      if (watchedPath) {
        releaseGitWatch(watchedPath);
      }
    };
  }, [repoPath, enabled, fetchData]);

  const refresh = useCallback((): Promise<void> => {
    // 暂停期间的刷新请求直接忽略：重新启用时会补拉一次。
    if (!enabledRef.current) {
      return Promise.resolve();
    }
    // Cancel any pending watcher-debounced refresh so the explicit
    // refresh (e.g. after stage/unstage/commit completes) takes precedence.
    if (watcherDebounceRef.current) {
      clearTimeout(watcherDebounceRef.current);
      watcherDebounceRef.current = null;
    }
    // Record this explicit refresh so watcher events arriving within
    // the cooldown window are suppressed (they are caused by our own
    // git operations and would produce stale/intermediate status).
    lastExplicitRefreshRef.current = Date.now();
    return fetchData();
  }, [fetchData]);

  useEffect(() => {
    const changed = (event: Event): void => {
      if ((event as CustomEvent<string>).detail === repoPath) void refresh();
    };
    window.addEventListener("snow:branches-changed", changed);
    return () => window.removeEventListener("snow:branches-changed", changed);
  }, [repoPath, refresh]);

  const matchesCurrentRepo =
    snapshot !== null && snapshot.path === (repoPath ?? null);
  const isStale = snapshot !== null && !matchesCurrentRepo;
  // 仓库切换后默认丢弃旧仓库数据；retainStaleData 时保留到新数据返回，
  // 供上层在切换遮罩下继续展示旧内容。
  const data =
    snapshot &&
    repoPath != null &&
    (matchesCurrentRepo || options.retainStaleData)
      ? snapshot.data
      : null;
  return { data, isLoading, error, errorPath, isStale, refresh };
};

/** 完整变更明细（含未跟踪文件扫描）。仅在 Git 面板可见时启用。 */
export const useGitStatus = (
  repoPath: string | undefined | null,
  enabled = true,
): UseGitStatusResult => {
  const { data, isLoading, error, errorPath, isStale, refresh } =
    useGitRepoQuery(repoPath, enabled, loadGitStatus, {
      retainStaleData: true,
    });

  useEffect(() => {
    if (repoPath && data && !isStale) {
      publishChangeCount(repoPath, data.isRepo ? data.files.length : 0);
    }
  }, [repoPath, data, isStale]);

  return { status: data, isLoading, error, errorPath, isStale, refresh };
};

/** 只读取分支名等 HEAD 信息，不扫描工作区；工作区切换时使用。 */
export const useGitHead = (
  repoPath: string | undefined | null,
): { head: GitHeadInfo | null; refresh: () => Promise<void> } => {
  const { data, refresh } = useGitRepoQuery(repoPath, true, loadGitHead);
  return { head: data, refresh };
};
