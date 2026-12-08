import { useSyncExternalStore } from "react";

export type WorkspaceLayoutMode = "workspace" | "classic";

export const WORKSPACE_LAYOUT_STORAGE_KEY = "snow.workspace.layoutMode.v1";
export const DEFAULT_WORKSPACE_LAYOUT_MODE: WorkspaceLayoutMode = "classic";

type LayoutStorage = Pick<Storage, "getItem" | "setItem">;

const listeners = new Set<() => void>();

export const normalizeWorkspaceLayoutMode = (
  value: unknown,
): WorkspaceLayoutMode =>
  value === "workspace" || value === "classic"
    ? value
    : DEFAULT_WORKSPACE_LAYOUT_MODE;

export const readWorkspaceLayoutMode = (
  storage?: LayoutStorage | null,
): WorkspaceLayoutMode => {
  if (!storage) {
    return DEFAULT_WORKSPACE_LAYOUT_MODE;
  }
  try {
    return normalizeWorkspaceLayoutMode(
      storage.getItem(WORKSPACE_LAYOUT_STORAGE_KEY),
    );
  } catch {
    return DEFAULT_WORKSPACE_LAYOUT_MODE;
  }
};

export const writeWorkspaceLayoutMode = (
  storage: LayoutStorage | null | undefined,
  mode: WorkspaceLayoutMode,
): void => {
  if (!storage) {
    return;
  }
  try {
    storage.setItem(WORKSPACE_LAYOUT_STORAGE_KEY, mode);
  } catch {}
};

const resolveStorage = (): LayoutStorage | null => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

let layoutMode: WorkspaceLayoutMode = readWorkspaceLayoutMode(resolveStorage());

const emit = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

export const getWorkspaceLayoutMode = (): WorkspaceLayoutMode => layoutMode;

export const setWorkspaceLayoutMode = (mode: WorkspaceLayoutMode): void => {
  const normalized = normalizeWorkspaceLayoutMode(mode);
  if (layoutMode === normalized) {
    return;
  }
  layoutMode = normalized;
  writeWorkspaceLayoutMode(resolveStorage(), normalized);
  emit();
};

const subscribeWorkspaceLayout = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useWorkspaceLayoutMode = (): WorkspaceLayoutMode =>
  useSyncExternalStore(
    subscribeWorkspaceLayout,
    getWorkspaceLayoutMode,
    getWorkspaceLayoutMode,
  );

export const isWorkspaceTabShortcutKey = (key: string): boolean =>
  key === "w" || key === "tab" || /^[1-9]$/.test(key);

export const shouldHandleWorkspaceTabShortcut = (
  mode: WorkspaceLayoutMode,
  key: string,
  options?: { altKey?: boolean },
): boolean =>
  mode === "workspace" && isWorkspaceTabShortcutKey(key) && !options?.altKey;
