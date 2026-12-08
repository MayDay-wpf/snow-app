import { useEffect, useSyncExternalStore } from "react";

import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryRecord,
} from "../../preload";
import {
  applyLegacyArchiveCollections,
  pruneUnknownProjects,
} from "./projectWorkspaceStore";

export type WorkspaceCatalogState = {
  directories: WorkspaceDirectoryRecord[];
  collections: ProjectCollectionRecord[];
  isLoading: boolean;
  error: string | null;
  loadedAt: number;
};

const initialState: WorkspaceCatalogState = {
  directories: [],
  collections: [],
  isLoading: true,
  error: null,
  loadedAt: 0,
};

let state: WorkspaceCatalogState = initialState;
let started = false;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

const emit = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

const commit = (next: WorkspaceCatalogState): void => {
  state = next;
  emit();
};

export const subscribeWorkspaceCatalog = (
  listener: () => void,
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const getWorkspaceCatalog = (): WorkspaceCatalogState => state;

export const useWorkspaceCatalog = (): WorkspaceCatalogState => {
  useEffect(() => {
    ensureWorkspaceCatalog();
  }, []);
  return useSyncExternalStore(
    subscribeWorkspaceCatalog,
    getWorkspaceCatalog,
    getWorkspaceCatalog,
  );
};

export const reloadWorkspaceCatalog = (): Promise<void> => {
  if (inflight) {
    return inflight;
  }
  const task = (async () => {
    try {
      const [directories, loadedCollections] = await Promise.all([
        window.snow.listWorkspaceDirectories(),
        window.snow.listProjectCollections().catch(() => null),
      ]);
      const collections = loadedCollections ?? [];
      commit({
        directories,
        collections,
        isLoading: false,
        error: null,
        loadedAt: Date.now(),
      });
      if (loadedCollections) {
        applyLegacyArchiveCollections(loadedCollections);
      }
      pruneUnknownProjects(
        new Set(directories.map((directory) => directory.directoryId)),
      );
    } catch (error) {
      commit({
        ...state,
        isLoading: false,
        error:
          error instanceof Error
            ? error.message
            : "Failed to load workspace directories",
      });
    } finally {
      inflight = null;
    }
  })();
  inflight = task;
  return task;
};

export const ensureWorkspaceCatalog = (): void => {
  if (started) {
    return;
  }
  started = true;
  void reloadWorkspaceCatalog();
  window.snow.onWorkspaceDirectoryListChanged(() => {
    void reloadWorkspaceCatalog();
  });
};

export const findDirectoryRecord = (
  directoryId: string,
): WorkspaceDirectoryRecord | null =>
  state.directories.find(
    (directory) => directory.directoryId === directoryId,
  ) ?? null;

export const findCollectionForProject = (
  collections: ProjectCollectionRecord[],
  projectId: string,
): ProjectCollectionRecord | null =>
  collections.find((collection) =>
    collection.memberDirectoryIds.includes(projectId),
  ) ?? null;
