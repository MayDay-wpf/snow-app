import { useSyncExternalStore } from "react";

export const WORKING_SET_FILTER = "working-set";

const TABS_STORAGE_KEY = "snow.workspace.tabs.v1";
const PROJECTS_STORAGE_KEY = "snow.workspace.projects.v1";
const FRECENCY_STORAGE_KEY = "snow.workspace.frecency.v1";

const MAX_TABS = 20;
const MAX_FRECENCY_ENTRIES = 300;
const MAX_TAGS_PER_PROJECT = 12;
const MAX_TAG_LENGTH = 24;
const MAX_FRECENCY_COUNT = 999;

export type ProjectTab = {
  tabId: string;
  projectId: string;
  projectName: string;
  sessionId: string | null;
  sessionTitle: string;
};

export type ProjectFrecencyEntry = {
  count: number;
  lastAt: number;
};

export type ProjectWorkspaceState = {
  tabs: ProjectTab[];
  activeTabId: string | null;
  mruTabIds: string[];
  pinnedProjectIds: string[];
  archivedProjectIds: string[];
  tagsByProject: Record<string, string[]>;
  frecency: Record<string, ProjectFrecencyEntry>;
  spaceFilter: string;
};

export type OpenTabInput = {
  projectId: string;
  projectName?: string;
  sessionId?: string | null;
  sessionTitle?: string;
};

type OpenTabOptions = {
  forceNew?: boolean;
};

const emptyState: ProjectWorkspaceState = {
  tabs: [],
  activeTabId: null,
  mruTabIds: [],
  pinnedProjectIds: [],
  archivedProjectIds: [],
  tagsByProject: {},
  frecency: {},
  spaceFilter: WORKING_SET_FILTER,
};

const readJson = (key: string): unknown => {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
};

const writeJson = (key: string, value: unknown): void => {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {}
};

/** 判断是否已有持久化的 Tab 快照，用于区分“关闭全部 Tab”与首次启动。 */
export const hasPersistedTabsState = (): boolean => {
  try {
    return window.localStorage.getItem(TABS_STORAGE_KEY) !== null;
  } catch {
    return false;
  }
};

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asString = (value: unknown): string =>
  typeof value === "string" ? value : "";

const asFiniteNumber = (value: unknown, fallback: number): number =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;

const uniqueStrings = (value: unknown): string[] => {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    const text = asString(item).trim();
    if (!text || seen.has(text)) {
      continue;
    }
    seen.add(text);
    result.push(text);
  }
  return result;
};

const normalizeTab = (value: unknown): ProjectTab | null => {
  const record = asRecord(value);
  const tabId = asString(record.tabId).trim();
  const projectId = asString(record.projectId).trim();
  if (!tabId || !projectId) {
    return null;
  }
  const rawSessionId = asString(record.sessionId).trim();
  return {
    tabId,
    projectId,
    projectName: asString(record.projectName).trim(),
    sessionId: rawSessionId || null,
    sessionTitle: asString(record.sessionTitle).trim(),
  };
};

const normalizeTags = (value: unknown): Record<string, string[]> => {
  const record = asRecord(value);
  const result: Record<string, string[]> = {};
  for (const [projectId, tags] of Object.entries(record)) {
    const key = projectId.trim();
    if (!key || !Array.isArray(tags)) {
      continue;
    }
    const normalized: string[] = [];
    const seen = new Set<string>();
    for (const tag of tags) {
      const text = asString(tag).trim().slice(0, MAX_TAG_LENGTH);
      if (!text || seen.has(text)) {
        continue;
      }
      seen.add(text);
      normalized.push(text);
      if (normalized.length >= MAX_TAGS_PER_PROJECT) {
        break;
      }
    }
    if (normalized.length > 0) {
      result[key] = normalized;
    }
  }
  return result;
};

const normalizeFrecency = (
  value: unknown,
): Record<string, ProjectFrecencyEntry> => {
  const record = asRecord(value);
  const entries: Array<[string, ProjectFrecencyEntry]> = [];
  for (const [projectId, entry] of Object.entries(record)) {
    const key = projectId.trim();
    if (!key) {
      continue;
    }
    const item = asRecord(entry);
    const count = Math.max(0, asFiniteNumber(item.count, 0));
    const lastAt = Math.max(0, asFiniteNumber(item.lastAt, 0));
    if (count <= 0 && lastAt <= 0) {
      continue;
    }
    entries.push([key, { count: Math.min(MAX_FRECENCY_COUNT, count), lastAt }]);
  }
  entries.sort((left, right) => right[1].lastAt - left[1].lastAt);
  return Object.fromEntries(entries.slice(0, MAX_FRECENCY_ENTRIES));
};

const loadState = (): ProjectWorkspaceState => {
  const tabsRecord = asRecord(readJson(TABS_STORAGE_KEY));
  const projectsRecord = asRecord(readJson(PROJECTS_STORAGE_KEY));
  const frecencyRecord = readJson(FRECENCY_STORAGE_KEY);

  const rawTabs = Array.isArray(tabsRecord.tabs) ? tabsRecord.tabs : [];
  const tabs: ProjectTab[] = [];
  const seenTabIds = new Set<string>();
  for (const item of rawTabs) {
    const tab = normalizeTab(item);
    if (!tab || seenTabIds.has(tab.tabId)) {
      continue;
    }
    seenTabIds.add(tab.tabId);
    tabs.push(tab);
    if (tabs.length >= MAX_TABS) {
      break;
    }
  }

  const rawActiveTabId = asString(tabsRecord.activeTabId).trim();
  const activeTabId = tabs.some((tab) => tab.tabId === rawActiveTabId)
    ? rawActiveTabId
    : (tabs[0]?.tabId ?? null);

  const rawMru = uniqueStrings(tabsRecord.mruTabIds);
  const mruTabIds = rawMru.filter((tabId) =>
    tabs.some((tab) => tab.tabId === tabId),
  );
  for (const tab of tabs) {
    if (!mruTabIds.includes(tab.tabId)) {
      mruTabIds.push(tab.tabId);
    }
  }

  const pinnedProjectIds = uniqueStrings(projectsRecord.pinnedProjectIds);
  const archivedProjectIds = uniqueStrings(projectsRecord.archivedProjectIds);
  const archived = new Set(archivedProjectIds);
  const spaceFilter =
    asString(projectsRecord.spaceFilter).trim() || WORKING_SET_FILTER;

  return {
    tabs,
    activeTabId,
    mruTabIds,
    pinnedProjectIds: pinnedProjectIds.filter((id) => !archived.has(id)),
    archivedProjectIds,
    tagsByProject: normalizeTags(projectsRecord.tagsByProject),
    frecency: normalizeFrecency(frecencyRecord),
    spaceFilter,
  };
};

let state: ProjectWorkspaceState = loadState();
const listeners = new Set<() => void>();

const persist = (): void => {
  writeJson(TABS_STORAGE_KEY, {
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    mruTabIds: state.mruTabIds,
  });
  writeJson(PROJECTS_STORAGE_KEY, {
    pinnedProjectIds: state.pinnedProjectIds,
    archivedProjectIds: state.archivedProjectIds,
    tagsByProject: state.tagsByProject,
    spaceFilter: state.spaceFilter,
  });
  writeJson(FRECENCY_STORAGE_KEY, state.frecency);
};

const emit = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

const commit = (next: ProjectWorkspaceState): void => {
  if (next === state) {
    return;
  }
  state = next;
  persist();
  emit();
};

const subscribeProjectWorkspace = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const getProjectWorkspaceState = (): ProjectWorkspaceState => state;

export const useProjectWorkspaceStore = (): ProjectWorkspaceState =>
  useSyncExternalStore(
    subscribeProjectWorkspace,
    getProjectWorkspaceState,
    getProjectWorkspaceState,
  );

const createTabId = (): string => {
  const cryptoObject = globalThis.crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === "function") {
    return cryptoObject.randomUUID();
  }
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
};

const withMruFront = (mruTabIds: string[], tabId: string): string[] => [
  tabId,
  ...mruTabIds.filter((id) => id !== tabId),
];

const resolveProjectName = (input: OpenTabInput): string => {
  const explicit = input.projectName?.trim();
  if (explicit) {
    return explicit;
  }
  const trimmed = input.projectId.trim();
  const separator = trimmed.indexOf(":");
  const raw = separator >= 0 ? trimmed.slice(separator + 1) : trimmed;
  const segments = raw.split(/[\\/]/).filter(Boolean);
  return segments.pop() || trimmed;
};

const applyTabNames = (tab: ProjectTab, input: OpenTabInput): ProjectTab => {
  const projectName = input.projectName?.trim();
  const sessionTitle = input.sessionTitle?.trim();
  const nextProjectName = projectName || tab.projectName;
  const nextSessionTitle =
    sessionTitle === undefined ? tab.sessionTitle : sessionTitle;
  if (
    nextProjectName === tab.projectName &&
    nextSessionTitle === tab.sessionTitle
  ) {
    return tab;
  }
  return {
    ...tab,
    projectName: nextProjectName,
    sessionTitle: nextSessionTitle,
  };
};

export const openProjectTab = (
  input: OpenTabInput,
  options: OpenTabOptions = {},
): ProjectTab | null => {
  const projectId = input.projectId.trim();
  if (!projectId) {
    return null;
  }
  const sessionId = input.sessionId?.trim() || null;
  const existing = options.forceNew
    ? undefined
    : state.tabs.find(
        (tab) => tab.projectId === projectId && tab.sessionId === sessionId,
      );

  if (existing) {
    const updated = applyTabNames(existing, input);
    const tabs =
      updated === existing
        ? state.tabs
        : state.tabs.map((tab) =>
            tab.tabId === existing.tabId ? updated : tab,
          );
    commit({
      ...state,
      tabs,
      activeTabId: updated.tabId,
      mruTabIds: withMruFront(state.mruTabIds, updated.tabId),
    });
    return updated;
  }

  const tab: ProjectTab = {
    tabId: createTabId(),
    projectId,
    projectName: resolveProjectName(input),
    sessionId,
    sessionTitle: input.sessionTitle?.trim() ?? "",
  };

  let tabs = [...state.tabs, tab];
  let mruTabIds = withMruFront(state.mruTabIds, tab.tabId);
  if (tabs.length > MAX_TABS) {
    const victim =
      [...mruTabIds]
        .reverse()
        .find((tabId) => tabId !== tab.tabId && tabId !== state.activeTabId) ??
      tabs.find((item) => item.tabId !== tab.tabId)?.tabId;
    if (victim) {
      tabs = tabs.filter((item) => item.tabId !== victim);
      mruTabIds = mruTabIds.filter((id) => id !== victim);
    }
  }

  commit({
    ...state,
    tabs,
    activeTabId: tab.tabId,
    mruTabIds,
  });
  return tab;
};

export const activateProjectTab = (tabId: string): ProjectTab | null => {
  const tab = state.tabs.find((item) => item.tabId === tabId);
  if (!tab) {
    return null;
  }
  if (state.activeTabId === tabId) {
    return tab;
  }
  commit({
    ...state,
    activeTabId: tabId,
    mruTabIds: withMruFront(state.mruTabIds, tabId),
  });
  return tab;
};

export const closeProjectTab = (tabId: string): ProjectTab | null => {
  const index = state.tabs.findIndex((tab) => tab.tabId === tabId);
  if (index < 0) {
    return state.tabs.find((tab) => tab.tabId === state.activeTabId) ?? null;
  }
  const tabs = state.tabs.filter((tab) => tab.tabId !== tabId);
  const mruTabIds = state.mruTabIds.filter((id) => id !== tabId);
  const wasActive = state.activeTabId === tabId;
  const nextTab = wasActive
    ? (tabs[index] ?? tabs[index - 1] ?? null)
    : (tabs.find((tab) => tab.tabId === state.activeTabId) ?? null);
  commit({
    ...state,
    tabs,
    mruTabIds,
    activeTabId: nextTab?.tabId ?? null,
  });
  return nextTab;
};

/**
 * 批量关闭工作 Tab 的统一入口：过滤目标集合后一次性提交，避免逐个关闭
 * 造成多次持久化与激活项抖动。优先保留仍存活的当前激活 Tab，其次使用
 * preferredActiveTabId，都没有时回退到关闭后剩余的第一个 Tab。
 */
const closeTabsWhere = (
  shouldClose: (tab: ProjectTab, index: number) => boolean,
  preferredActiveTabId: string | null,
): number => {
  const tabs = state.tabs.filter((tab, index) => !shouldClose(tab, index));
  const closedCount = state.tabs.length - tabs.length;
  if (closedCount === 0) {
    return 0;
  }
  const remainingIds = new Set(tabs.map((tab) => tab.tabId));
  const preferred = preferredActiveTabId
    ? tabs.find((tab) => tab.tabId === preferredActiveTabId)
    : null;
  const current = state.activeTabId
    ? tabs.find((tab) => tab.tabId === state.activeTabId)
    : null;
  const nextActive = current ?? preferred ?? tabs[0] ?? null;
  commit({
    ...state,
    tabs,
    mruTabIds: state.mruTabIds.filter((id) => remainingIds.has(id)),
    activeTabId: nextActive?.tabId ?? null,
  });
  return closedCount;
};

/** 关闭目标 Tab 之外的所有工作 Tab，并激活目标 Tab。 */
export const closeOtherProjectTabs = (tabId: string): number => {
  const index = state.tabs.findIndex((tab) => tab.tabId === tabId);
  if (index < 0) {
    return 0;
  }
  return closeTabsWhere((tab) => tab.tabId !== tabId, tabId);
};

/** 关闭目标 Tab 右侧的所有工作 Tab。 */
export const closeProjectTabsToRight = (tabId: string): number => {
  const index = state.tabs.findIndex((tab) => tab.tabId === tabId);
  if (index < 0) {
    return 0;
  }
  return closeTabsWhere((_tab, tabIndex) => tabIndex > index, tabId);
};

/** 关闭目标 Tab 左侧的所有工作 Tab。 */
export const closeProjectTabsToLeft = (tabId: string): number => {
  const index = state.tabs.findIndex((tab) => tab.tabId === tabId);
  if (index < 0) {
    return 0;
  }
  return closeTabsWhere((_tab, tabIndex) => tabIndex < index, tabId);
};

/** 关闭全部工作 Tab；关闭后清空激活项。 */
export const closeAllProjectTabs = (): number =>
  closeTabsWhere(() => true, null);

/**
 * 把标签移动到目标标签的另一侧：源在目标左侧则落到目标之后，反之落到目标之前。
 * 拖拽经过目标时即调用，等价于就地换位；返回顺序是否真的发生了变化。
 */
export const moveProjectTab = (tabId: string, targetTabId: string): boolean => {
  const sourceIndex = state.tabs.findIndex((tab) => tab.tabId === tabId);
  const targetIndex = state.tabs.findIndex((tab) => tab.tabId === targetTabId);
  if (
    tabId === targetTabId ||
    sourceIndex < 0 ||
    targetIndex < 0 ||
    sourceIndex === targetIndex
  ) {
    return false;
  }
  const source = state.tabs[sourceIndex];
  const remaining = state.tabs.filter((tab) => tab.tabId !== tabId);
  const anchorIndex = remaining.findIndex((tab) => tab.tabId === targetTabId);
  const insertIndex = sourceIndex < targetIndex ? anchorIndex + 1 : anchorIndex;
  const tabs = [
    ...remaining.slice(0, insertIndex),
    source,
    ...remaining.slice(insertIndex),
  ];
  if (tabs.every((tab, index) => tab === state.tabs[index])) {
    return false;
  }
  commit({ ...state, tabs });
  return true;
};

export const updateProjectTab = (
  tabId: string,
  patch: Partial<Omit<ProjectTab, "tabId" | "projectId">>,
): void => {
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.tabId !== tabId) {
      return tab;
    }
    const next: ProjectTab = {
      ...tab,
      projectName:
        patch.projectName !== undefined
          ? patch.projectName.trim() || tab.projectName
          : tab.projectName,
      sessionId:
        patch.sessionId !== undefined
          ? patch.sessionId?.trim() || null
          : tab.sessionId,
      sessionTitle:
        patch.sessionTitle !== undefined
          ? patch.sessionTitle.trim()
          : tab.sessionTitle,
    };
    changed =
      next.projectName !== tab.projectName ||
      next.sessionId !== tab.sessionId ||
      next.sessionTitle !== tab.sessionTitle;
    return changed ? next : tab;
  });
  if (!changed) {
    return;
  }
  commit({ ...state, tabs });
};

export const syncProjectTabSession = (
  projectId: string,
  projectName: string,
  sessionId: string | null,
  sessionTitle: string,
): ProjectTab | null => {
  const active = state.tabs.find(
    (tab) => tab.tabId === state.activeTabId && tab.projectId === projectId,
  );
  const target =
    active ?? state.tabs.find((tab) => tab.projectId === projectId) ?? null;
  if (!target) {
    return openProjectTab({
      projectId,
      projectName,
      sessionId,
      sessionTitle,
    });
  }
  const nextSessionId = sessionId?.trim() || null;
  const nextTitle = sessionTitle.trim();
  if (
    target.sessionId === nextSessionId &&
    target.sessionTitle === nextTitle &&
    target.projectName === projectName
  ) {
    return target;
  }
  const tabs = state.tabs.map((tab) =>
    tab.tabId === target.tabId
      ? {
          ...tab,
          projectName: projectName || tab.projectName,
          sessionId: nextSessionId,
          sessionTitle: nextTitle,
        }
      : tab,
  );
  commit({
    ...state,
    tabs,
    activeTabId: target.tabId,
    mruTabIds: withMruFront(state.mruTabIds, target.tabId),
  });
  return tabs.find((tab) => tab.tabId === target.tabId) ?? null;
};

export const findMruTabForProject = (projectId: string): ProjectTab | null => {
  for (const tabId of state.mruTabIds) {
    const tab = state.tabs.find(
      (item) => item.tabId === tabId && item.projectId === projectId,
    );
    if (tab) {
      return tab;
    }
  }
  return state.tabs.find((tab) => tab.projectId === projectId) ?? null;
};

export const renameProjectInTabs = (
  projectId: string,
  projectName: string,
): void => {
  const name = projectName.trim();
  if (!name) {
    return;
  }
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (tab.projectId !== projectId || tab.projectName === name) {
      return tab;
    }
    changed = true;
    return { ...tab, projectName: name };
  });
  if (changed) {
    commit({ ...state, tabs });
  }
};

export const dropProjectFromTabs = (projectId: string): void => {
  const tabs = state.tabs.filter((tab) => tab.projectId !== projectId);
  if (tabs.length === state.tabs.length) {
    return;
  }
  const removedIds = new Set(
    state.tabs
      .filter((tab) => tab.projectId === projectId)
      .map((tab) => tab.tabId),
  );
  const activeRemoved =
    state.activeTabId !== null && removedIds.has(state.activeTabId);
  const activeIndex = state.tabs.findIndex(
    (tab) => tab.tabId === state.activeTabId,
  );
  const nextActive = activeRemoved
    ? (tabs[Math.min(activeIndex, tabs.length - 1)] ?? null)
    : (tabs.find((tab) => tab.tabId === state.activeTabId) ?? null);
  commit({
    ...state,
    tabs,
    activeTabId: nextActive?.tabId ?? null,
    mruTabIds: state.mruTabIds.filter((id) => !removedIds.has(id)),
  });
};

export const pruneUnknownProjects = (validProjectIds: Set<string>): void => {
  if (validProjectIds.size === 0) {
    return;
  }
  const keep = (id: string): boolean => validProjectIds.has(id);
  const pinnedProjectIds = state.pinnedProjectIds.filter(keep);
  const archivedProjectIds = state.archivedProjectIds.filter(keep);
  const tagsByProject = Object.fromEntries(
    Object.entries(state.tagsByProject).filter(([id]) => keep(id)),
  );
  const frecency = Object.fromEntries(
    Object.entries(state.frecency).filter(([id]) => keep(id)),
  );
  const removedTabIds = new Set(
    state.tabs.filter((tab) => !keep(tab.projectId)).map((tab) => tab.tabId),
  );
  const tabs = state.tabs.filter((tab) => keep(tab.projectId));
  const activeRemoved =
    state.activeTabId !== null && removedTabIds.has(state.activeTabId);
  const activeIndex = state.tabs.findIndex(
    (tab) => tab.tabId === state.activeTabId,
  );
  const activeTabId = activeRemoved
    ? (tabs[Math.min(activeIndex, tabs.length - 1)]?.tabId ?? null)
    : state.activeTabId;
  const mruTabIds = state.mruTabIds.filter((id) => !removedTabIds.has(id));

  if (
    pinnedProjectIds.length === state.pinnedProjectIds.length &&
    archivedProjectIds.length === state.archivedProjectIds.length &&
    Object.keys(tagsByProject).length ===
      Object.keys(state.tagsByProject).length &&
    Object.keys(frecency).length === Object.keys(state.frecency).length &&
    tabs.length === state.tabs.length &&
    activeTabId === state.activeTabId
  ) {
    return;
  }
  commit({
    ...state,
    tabs,
    activeTabId,
    mruTabIds,
    pinnedProjectIds,
    archivedProjectIds,
    tagsByProject,
    frecency,
  });
};

export const pinProject = (projectId: string): void => {
  const id = projectId.trim();
  if (!id || state.pinnedProjectIds.includes(id)) {
    return;
  }
  commit({
    ...state,
    pinnedProjectIds: [...state.pinnedProjectIds, id],
    archivedProjectIds: state.archivedProjectIds.filter((item) => item !== id),
  });
};

export const unpinProject = (projectId: string): void => {
  const id = projectId.trim();
  if (!id || !state.pinnedProjectIds.includes(id)) {
    return;
  }
  commit({
    ...state,
    pinnedProjectIds: state.pinnedProjectIds.filter((item) => item !== id),
  });
};

export const archiveProject = (projectId: string): void => {
  const id = projectId.trim();
  if (!id || state.archivedProjectIds.includes(id)) {
    return;
  }
  commit({
    ...state,
    archivedProjectIds: [...state.archivedProjectIds, id],
    pinnedProjectIds: state.pinnedProjectIds.filter((item) => item !== id),
  });
};

export const restoreProject = (projectId: string): void => {
  const id = projectId.trim();
  if (!id || !state.archivedProjectIds.includes(id)) {
    return;
  }
  commit({
    ...state,
    archivedProjectIds: state.archivedProjectIds.filter((item) => item !== id),
  });
};

export const setProjectTags = (projectId: string, tags: string[]): void => {
  const id = projectId.trim();
  if (!id) {
    return;
  }
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const tag of tags) {
    const text = tag.trim().slice(0, MAX_TAG_LENGTH);
    if (!text || seen.has(text)) {
      continue;
    }
    seen.add(text);
    normalized.push(text);
    if (normalized.length >= MAX_TAGS_PER_PROJECT) {
      break;
    }
  }
  const tagsByProject = { ...state.tagsByProject };
  if (normalized.length === 0) {
    delete tagsByProject[id];
  } else {
    tagsByProject[id] = normalized;
  }
  commit({ ...state, tagsByProject });
};

export const setSpaceFilter = (spaceFilter: string): void => {
  const next = spaceFilter.trim() || WORKING_SET_FILTER;
  if (next === state.spaceFilter) {
    return;
  }
  commit({ ...state, spaceFilter: next });
};

export const touchProject = (projectId: string, at = Date.now()): void => {
  const id = projectId.trim();
  if (!id) {
    return;
  }
  const previous = state.frecency[id];
  const nextEntry: ProjectFrecencyEntry = {
    count: Math.min(MAX_FRECENCY_COUNT, (previous?.count ?? 0) + 1),
    lastAt: at,
  };
  const frecency = { ...state.frecency, [id]: nextEntry };
  const entries = Object.entries(frecency).sort(
    (left, right) => right[1].lastAt - left[1].lastAt,
  );
  commit({
    ...state,
    frecency: Object.fromEntries(entries.slice(0, MAX_FRECENCY_ENTRIES)),
  });
};

export const frecencyScore = (
  entry: ProjectFrecencyEntry | undefined,
  now = Date.now(),
): number => {
  if (!entry || entry.count <= 0) {
    return 0;
  }
  const ageDays = Math.max(0, now - entry.lastAt) / 86400000;
  return entry.count * Math.pow(0.5, ageDays / 7);
};

export const isProjectPinned = (projectId: string): boolean =>
  state.pinnedProjectIds.includes(projectId);

export const isProjectArchived = (projectId: string): boolean =>
  state.archivedProjectIds.includes(projectId);

export const getProjectTags = (projectId: string): string[] =>
  state.tagsByProject[projectId] ?? [];

export const getAllProjectTags = (): string[] => {
  const tags = new Set<string>();
  for (const list of Object.values(state.tagsByProject)) {
    for (const tag of list) {
      tags.add(tag);
    }
  }
  return [...tags].sort((left, right) => left.localeCompare(right));
};
