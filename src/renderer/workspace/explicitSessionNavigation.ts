/**
 * 显式会话导航登记（工作台打开指定会话 / 切换标签等）。
 *
 * navigateToTab 在切换项目并打开指定会话期间登记目标项目；项目切换自动选中
 * （useProjectSwitchAutoSelect）看到同一目录存在显式导航时整体跳过，避免它与
 * 显式打开会话并发，在会话打开之后又把视图覆盖成新建会话或其它运行中会话。
 */

type ExplicitSessionNavigationEntry = {
  directoryId: string;
  startedAt: number;
};

/** 兜底过期时间：导航异常中断时避免残留登记长期压制自动选中。 */
const STALE_MS = 30_000;

const activeEntries = new Map<number, ExplicitSessionNavigationEntry>();
let nextEntryId = 0;

/** 登记一次显式会话导航，返回释放函数（重复调用安全）。 */
export const beginExplicitSessionOpen = (directoryId: string): (() => void) => {
  const id = ++nextEntryId;
  activeEntries.set(id, { directoryId, startedAt: Date.now() });
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    activeEntries.delete(id);
  };
};

/** 目标项目当前是否有显式会话导航在途。 */
export const isExplicitSessionOpen = (directoryId: string): boolean => {
  if (!directoryId) {
    return false;
  }
  const now = Date.now();
  for (const [id, entry] of activeEntries) {
    if (now - entry.startedAt > STALE_MS) {
      activeEntries.delete(id);
      continue;
    }
    if (entry.directoryId === directoryId) {
      return true;
    }
  }
  return false;
};
