import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ProjectCollectionRecord } from "../../../../../preload";
import { useI18n } from "../../../../i18n";

type UseProjectCollectionsOptions = {
  activeDirectoryId?: string;
  setDirectoryError: (message: string | null) => void;
  setIsSavingDirectory: (saving: boolean) => void;
};

export function useProjectCollections({
  activeDirectoryId,
  setDirectoryError,
  setIsSavingDirectory,
}: UseProjectCollectionsOptions) {
  const { t } = useI18n();
  const [collections, setCollections] = useState<ProjectCollectionRecord[]>([]);
  const [expandedCollectionIds, setExpandedCollectionIds] = useState<
    Set<string>
  >(() => new Set());
  const [deleteCollectionTarget, setDeleteCollectionTarget] =
    useState<ProjectCollectionRecord | null>(null);

  const loadProjectCollections = useCallback(async (): Promise<void> => {
    try {
      const items = await window.snow.listProjectCollections();
      setCollections(items);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.loadCollectionsError", {
              defaultValue: "Failed to load project collections",
            }),
      );
    }
  }, [setDirectoryError, t]);

  useEffect(() => {
    void loadProjectCollections();
  }, [loadProjectCollections]);

  useEffect(() => {
    const unsubscribe = window.snow.onWorkspaceDirectoryListChanged(() => {
      void loadProjectCollections();
    });
    return unsubscribe;
  }, [loadProjectCollections]);

  // 已收纳进合集的项目：顶层列表不再展示，仅显示在合集中
  const collectionMemberIds = useMemo(() => {
    const ids = new Set<string>();
    for (const collection of collections) {
      for (const id of collection.memberDirectoryIds) {
        ids.add(id);
      }
    }
    return ids;
  }, [collections]);

  const lastAutoExpandKeyRef = useRef<string | null>(null);

  // 只在「激活的项目」或其合集归属变化时自动展开：会话切换（如切换项目时会话被重选）
  // 不再参与判断，否则用户手动收起的合集会被重新展开。
  useEffect(() => {
    if (!activeDirectoryId) {
      return;
    }
    const containingCollectionIds = collections
      .filter((collection) =>
        collection.memberDirectoryIds.includes(activeDirectoryId),
      )
      .map((collection) => collection.collectionId);
    if (containingCollectionIds.length === 0) {
      return;
    }
    const key = `${activeDirectoryId}:${containingCollectionIds.join(",")}`;
    if (lastAutoExpandKeyRef.current === key) {
      return;
    }
    lastAutoExpandKeyRef.current = key;
    setExpandedCollectionIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const collectionId of containingCollectionIds) {
        if (!next.has(collectionId)) {
          next.add(collectionId);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [activeDirectoryId, collections]);

  const handleToggleCollectionExpanded = (collectionId: string): void => {
    setExpandedCollectionIds((prev) => {
      const next = new Set(prev);
      if (next.has(collectionId)) {
        next.delete(collectionId);
      } else {
        next.add(collectionId);
      }
      return next;
    });
  };

  const createCollection = async (
    name: string,
    memberDirectoryIds: string[] = [],
  ): Promise<boolean> => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      return false;
    }

    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const nextCollections = await window.snow.createProjectCollection(
        trimmedName,
        memberDirectoryIds,
      );
      setCollections(nextCollections);
      return true;
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.createCollectionError", {
              defaultValue: "Failed to create collection",
            }),
      );
      return false;
    } finally {
      setIsSavingDirectory(false);
    }
  };

  /** 修改项目组统一颜色（关联项目组的圆点标识色）。 */
  const updateCollectionColor = async (
    collectionId: string,
    color: string,
  ): Promise<boolean> => {
    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const nextCollections = await window.snow.updateProjectCollectionColor(
        collectionId,
        color,
      );
      setCollections(nextCollections);
      return true;
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.updateCollectionColorError", {
              defaultValue: "Failed to update the collection color",
            }),
      );
      return false;
    } finally {
      setIsSavingDirectory(false);
    }
  };

  /** 把目录加入指定合集（右键合集「添加项目」流程的收尾，追加到成员末尾）。 */
  const addProjectToCollection = useCallback(
    async (collectionId: string, directoryId: string): Promise<boolean> => {
      setIsSavingDirectory(true);
      setDirectoryError(null);

      const maxAttempts = 3;
      try {
        // 写入前重新读取最新合集：后台克隆 / SSH / 菜单等来源可能并行收尾，
        // 不能用渲染层过期的 collections 快照拼全量成员；并发冲突时重读重试。
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          const latestCollections = await window.snow.listProjectCollections();
          const collection = latestCollections.find(
            (item) => item.collectionId === collectionId,
          );
          if (!collection) {
            setDirectoryError(
              t("sidebar.addToCollectionMissing", {
                defaultValue: "The target collection no longer exists.",
              }),
            );
            return false;
          }
          if (collection.memberDirectoryIds.includes(directoryId)) {
            return false;
          }

          try {
            const nextCollections = await window.snow.moveProjectToCollection(
              collectionId,
              directoryId,
              [...collection.memberDirectoryIds, directoryId],
            );
            setCollections(nextCollections);
            return true;
          } catch (error) {
            if (attempt === maxAttempts) {
              throw error;
            }
          }
        }
        return false;
      } catch (error) {
        setDirectoryError(
          error instanceof Error
            ? error.message
            : t("sidebar.addToCollectionError", {
                defaultValue: "Failed to add project to collection",
              }),
        );
        return false;
      } finally {
        setIsSavingDirectory(false);
      }
    },
    [setDirectoryError, setIsSavingDirectory, t],
  );

  /** 切换成员的「参与关联」：断连后该目录仍留在合集里，只是不参与关联。 */
  const setMemberLinked = async (
    collectionId: string,
    directoryId: string,
    linked: boolean,
  ): Promise<void> => {
    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const nextCollections =
        await window.snow.setProjectCollectionMemberLinked(
          collectionId,
          directoryId,
          linked,
        );
      setCollections(nextCollections);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.setMemberLinkedError", {
              defaultValue: "Failed to update the linked member",
            }),
      );
    } finally {
      setIsSavingDirectory(false);
    }
  };

  const renameCollection = async (
    collectionId: string,
    name: string,
  ): Promise<boolean> => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      return false;
    }

    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const nextCollections = await window.snow.renameProjectCollection(
        collectionId,
        trimmedName,
      );
      setCollections(nextCollections);
      return true;
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.renameCollectionError", {
              defaultValue: "Failed to rename collection",
            }),
      );
      return false;
    } finally {
      setIsSavingDirectory(false);
    }
  };

  const confirmDeleteCollection = async (): Promise<void> => {
    if (!deleteCollectionTarget) {
      return;
    }

    const target = deleteCollectionTarget;
    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const nextCollections = await window.snow.deleteProjectCollection(
        target.collectionId,
      );
      setCollections(nextCollections);
      setDeleteCollectionTarget(null);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.deleteCollectionError", {
              defaultValue: "Failed to delete collection",
            }),
      );
    } finally {
      setIsSavingDirectory(false);
    }
  };

  const removeProjectFromCollection = async (
    collectionId: string,
    directoryId: string,
  ): Promise<void> => {
    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const nextCollections = await window.snow.removeProjectFromCollection(
        collectionId,
        directoryId,
      );
      setCollections(nextCollections);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.removeFromCollectionError", {
              defaultValue: "Failed to remove project from collection",
            }),
      );
    } finally {
      setIsSavingDirectory(false);
    }
  };

  const removeProjectFromAllCollections = async (
    directoryId: string,
  ): Promise<void> => {
    setIsSavingDirectory(true);
    setDirectoryError(null);

    try {
      const nextCollections =
        await window.snow.removeProjectFromAllCollections(directoryId);
      setCollections(nextCollections);
    } catch (error) {
      setDirectoryError(
        error instanceof Error
          ? error.message
          : t("sidebar.removeFromCollectionError", {
              defaultValue: "Failed to remove project from collection",
            }),
      );
    } finally {
      setIsSavingDirectory(false);
    }
  };

  return {
    collections,
    setCollections,
    collectionMemberIds,
    expandedCollectionIds,
    handleToggleCollectionExpanded,
    deleteCollectionTarget,
    setDeleteCollectionTarget,
    loadProjectCollections,
    createCollection,
    updateCollectionColor,
    addProjectToCollection,
    setMemberLinked,
    renameCollection,
    confirmDeleteCollection,
    removeProjectFromCollection,
    removeProjectFromAllCollections,
  };
}
