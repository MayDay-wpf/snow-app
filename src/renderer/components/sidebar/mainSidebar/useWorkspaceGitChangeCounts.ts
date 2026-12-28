import { useEffect, useMemo, useState } from "react";

// 工作区多仓库未提交变更数：限制并发、60s 轮询，跳过 SSH 目录。
const MAX_CONCURRENT_REQUESTS = 3;
const REFRESH_INTERVAL_MS = 60_000;

const isLocalDirectoryPath = (path: string): boolean => {
  const trimmed = path.trim();
  return trimmed.length > 0 && !trimmed.startsWith("ssh://");
};

// gitStatus 只读且无副作用；失败或非仓库按 0 处理。
const fetchChangeCount = async (path: string): Promise<number> => {
  try {
    const status = await window.snow.gitStatus(path);
    return status.isRepo ? status.files.length : 0;
  } catch {
    return 0;
  }
};

const runWithConcurrency = async <T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> => {
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (nextIndex < items.length) {
        const item = items[nextIndex];
        nextIndex += 1;
        await worker(item);
      }
    },
  );
  await Promise.all(workers);
};

export function useWorkspaceGitChangeCounts(
  directories: Array<{ path: string; directoryId?: string | null }>,
): Record<string, number> {
  // join 键稳定依赖：目录数组引用变化但路径不变时不重复请求。
  const pathKey = useMemo(
    () => directories.map((directory) => directory.path).join("\n"),
    [directories],
  );
  const paths = useMemo(
    () =>
      Array.from(
        new Set(
          (pathKey ? pathKey.split("\n") : []).filter(isLocalDirectoryPath),
        ),
      ),
    [pathKey],
  );
  const [counts, setCounts] = useState<Record<string, number>>({});

  useEffect(() => {
    if (paths.length === 0) {
      setCounts({});
      return;
    }
    let cancelled = false;

    const refresh = async (): Promise<void> => {
      const next: Record<string, number> = {};
      await runWithConcurrency(paths, MAX_CONCURRENT_REQUESTS, async (path) => {
        next[path] = await fetchChangeCount(path);
      });
      if (cancelled) {
        return;
      }
      setCounts((previous) => {
        const keys = Object.keys(next);
        const previousKeys = Object.keys(previous);
        if (
          keys.length === previousKeys.length &&
          keys.every((key) => previous[key] === next[key])
        ) {
          return previous;
        }
        return next;
      });
    };

    void refresh();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        void refresh();
      }
    }, REFRESH_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [paths]);

  return counts;
}
