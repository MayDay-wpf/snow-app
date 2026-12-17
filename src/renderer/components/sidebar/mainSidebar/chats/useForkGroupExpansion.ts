import { useSyncExternalStore } from "react";

/** fork 分支组展开状态：默认折叠（与子代理/Workflow 树一致），localStorage 持久化并跨实例共享。 */
const STORAGE_KEY = "chats-fork-groups-expanded";

const readStoredIds = (): Set<string> => {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) {
      return new Set();
    }
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? new Set(parsed.filter((id): id is string => typeof id === "string"))
      : new Set();
  } catch {
    return new Set();
  }
};

let expandedIds: Set<string> = readStoredIds();
const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getSnapshot = (): Set<string> => expandedIds;

const commit = (next: Set<string>): void => {
  expandedIds = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...next]));
  } catch {
    // ignore storage errors
  }
  for (const listener of listeners) {
    listener();
  }
};

export const setForkGroupExpanded = (
  conversationId: string,
  expanded: boolean,
): void => {
  if (expandedIds.has(conversationId) === expanded) {
    return;
  }
  const next = new Set(expandedIds);
  if (expanded) {
    next.add(conversationId);
  } else {
    next.delete(conversationId);
  }
  commit(next);
};

export const expandForkGroups = (conversationIds: string[]): void => {
  let next: Set<string> | null = null;
  for (const id of conversationIds) {
    if (expandedIds.has(id)) {
      continue;
    }
    next ??= new Set(expandedIds);
    next.add(id);
  }
  if (!next) {
    return;
  }
  commit(next);
};

export function useForkGroupExpansion(): {
  expandedIds: Set<string>;
  setForkGroupExpanded: typeof setForkGroupExpanded;
  expandForkGroups: typeof expandForkGroups;
} {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  return {
    expandedIds: snapshot,
    setForkGroupExpanded,
    expandForkGroups,
  };
}
