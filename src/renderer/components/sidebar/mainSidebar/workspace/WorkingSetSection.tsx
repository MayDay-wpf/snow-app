import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import {
  Archive,
  ArchiveRestore,
  BookOpen,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Code2,
  ExternalLink,
  FileSearch,
  FolderInput,
  FolderMinus,
  FolderSymlink,
  Library,
  Link2,
  Loader2,
  Pencil,
  Pin,
  PinOff,
  Plus,
  ServerCog,
  Terminal,
  Trash2,
  Unlink,
} from "lucide-react";

import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryDeleteOptions,
  WorkspaceDirectoryRecord,
} from "../../../../../preload";
import { useI18n } from "../../../../i18n";
import {
  getFileManagerLabelKey,
  useOpenWithApps,
} from "../../../../hooks/useOpenWithApps";
import { useSshConnectionStatus } from "../../../../ssh/sshConnectionStore";
import {
  WORKING_SET_FILTER,
  isProjectArchived,
  isProjectPinned,
  pinProject,
  setSpaceFilter,
  unpinProject,
  useProjectWorkspaceStore,
} from "../../../../workspace/projectWorkspaceStore";
import { workspaceCommands } from "../../../../workspace/workspaceCommands";
import { ContextMenu, type ContextMenuItem } from "../../../common/ContextMenu";
import {
  CustomSelect,
  type CustomSelectOption,
} from "../../../common/CustomSelect";
import { Tooltip } from "../../../common/Tooltip";
import { AllProjectsIcon } from "../../../icons/allProjectsIcon";
import { FileManagerIcon } from "../../../icons/fileManagerIcons";
import { IdeIcon } from "../../../icons/ideIcons";
import { requestOpenRepoWiki } from "../../../repoWiki/repoWikiNavigation";
import { rightPanelEvents } from "../../../rightPanel/rightPanelEvents";
import { DirectoryDeleteConfirmDialog } from "../DirectoryDeleteConfirmDialog";
import { getDirectoryIcon } from "../WorkspaceDirectoryRow";
import "./workspaceSidebar.css";

type WorkingSetSectionProps = {
  activeDirectory: WorkspaceDirectoryRecord | null;
  directories: WorkspaceDirectoryRecord[];
  collections: ProjectCollectionRecord[];
  activeSessionDirectoryIds: Set<string>;
  runningCountByProject: Record<string, number>;
  attentionCountByProject: Record<string, number>;
  completedCountByProject?: Record<string, number>;
  onOpenAllProjects: () => void;
  onAddProject: () => void;
  /** 已选中合集时，添加的项目自动加入该合集 */
  onAddProjectToCollection: (collection: ProjectCollectionRecord) => void;
  onEditSshConnection?: (directory: WorkspaceDirectoryRecord) => void;
  onMoveToCollection: (
    directoryId: string,
    collectionId: string | null,
  ) => void | Promise<void>;
  onArchiveProject: (directoryId: string) => void | Promise<void>;
  onRestoreProject: (directoryId: string) => void | Promise<void>;
  onRenameProject: (directoryId: string, newName: string) => Promise<void>;
  onDeleteProject: (
    directoryId: string,
    options?: WorkspaceDirectoryDeleteOptions,
  ) => void | Promise<void>;
  /** 在项目资源管理器中浏览文件 */
  onShowDetails?: (directoryId: string) => void;
  /** 查看项目的迁移记录（含撤销入口） */
  onShowRelinkHistory?: (directoryId: string) => void;
  /** 切换合集成员是否参与关联：断连后仍留在合集里 */
  onToggleMemberLinked?: (
    collectionId: string,
    directoryId: string,
    linked: boolean,
  ) => void;
  /** 从合集移出（非合集成员不展示） */
  onRemoveFromCollection?: (collectionId: string, directoryId: string) => void;
  /** 编辑合集：复用经典模式的合集编辑弹窗（名称 + 颜色） */
  onEditCollection: (collection: ProjectCollectionRecord) => void;
  isLibraryView?: boolean;
};

type MenuState = {
  directoryId: string;
  x: number;
  y: number;
};

type EditingState = {
  directoryId: string;
  value: string;
};

const getRepoWikiName = (directory: WorkspaceDirectoryRecord): string =>
  directory.name.trim() ||
  directory.path.split(/[\\/]/).filter(Boolean).pop() ||
  directory.path;

/** 项目行图标：与经典模式共用同一份目录图标（本地多层文件夹 / SSH 服务器图标） */
function ProjectRowIcon({
  directory,
  currentProject,
}: {
  directory: WorkspaceDirectoryRecord;
  currentProject: boolean;
}): React.JSX.Element {
  const sshStatus = useSshConnectionStatus(directory);
  return getDirectoryIcon(directory, { currentProject, sshStatus });
}

export function WorkingSetSection({
  activeDirectory,
  directories,
  collections,
  activeSessionDirectoryIds,
  runningCountByProject,
  attentionCountByProject,
  completedCountByProject = {},
  onOpenAllProjects,
  onAddProject,
  onAddProjectToCollection,
  onEditSshConnection,
  onMoveToCollection,
  onArchiveProject,
  onRestoreProject,
  onRenameProject,
  onDeleteProject,
  onShowDetails,
  onShowRelinkHistory,
  onToggleMemberLinked,
  onRemoveFromCollection,
  onEditCollection,
  isLibraryView,
}: WorkingSetSectionProps): React.JSX.Element {
  const { t } = useI18n();
  const { archivedProjectIds, pinnedProjectIds, spaceFilter } =
    useProjectWorkspaceStore();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [editing, setEditing] = useState<EditingState | null>(null);
  const [pendingDelete, setPendingDelete] =
    useState<WorkspaceDirectoryRecord | null>(null);
  // 打开方式（系统文件管理器 / IDE）的共用数据源与错误通道。
  const {
    ides,
    isLoadingIdes,
    error: openWithError,
    setError: setOpenWithError,
    ensureIdesLoaded,
  } = useOpenWithApps();

  const editInputRef = useRef<HTMLInputElement>(null);
  const isSubmittingRef = useRef(false);
  const cancelledRef = useRef(false);

  const directoryById = useMemo(() => {
    const map = new Map<string, WorkspaceDirectoryRecord>();
    for (const directory of directories) {
      map.set(directory.directoryId, directory);
    }
    return map;
  }, [directories]);

  const collectionById = useMemo(() => {
    const map = new Map<string, ProjectCollectionRecord>();
    for (const collection of collections) {
      map.set(collection.collectionId, collection);
    }
    return map;
  }, [collections]);

  const collectionByDirectoryId = useMemo(() => {
    const map = new Map<string, ProjectCollectionRecord>();
    for (const collection of collections) {
      for (const directoryId of collection.memberDirectoryIds) {
        if (!map.has(directoryId)) {
          map.set(directoryId, collection);
        }
      }
    }
    return map;
  }, [collections]);

  const archivedIdSet = useMemo(
    () => new Set(archivedProjectIds),
    [archivedProjectIds],
  );

  const activeCollection =
    spaceFilter === WORKING_SET_FILTER
      ? null
      : (collectionById.get(spaceFilter) ?? null);
  const selectedSpaceValue = activeCollection
    ? activeCollection.collectionId
    : WORKING_SET_FILTER;

  useEffect(() => {
    if (
      spaceFilter !== WORKING_SET_FILTER &&
      !collectionById.has(spaceFilter)
    ) {
      setSpaceFilter(WORKING_SET_FILTER);
    }
  }, [collectionById, spaceFilter]);

  // 行内重命名只在进入编辑态时聚焦并全选一次（输入过程中不重复选中）
  const editingDirectoryId = editing?.directoryId ?? null;
  useEffect(() => {
    if (editingDirectoryId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingDirectoryId]);

  const menuDirectory = menu
    ? (directoryById.get(menu.directoryId) ?? null)
    : null;
  const canOpenWith =
    menuDirectory !== null &&
    menuDirectory.kind !== "ssh" &&
    Boolean(menuDirectory.path);

  useEffect(() => {
    if (canOpenWith) {
      ensureIdesLoaded();
    }
  }, [canOpenWith, ensureIdesLoaded]);

  const spaceOptions = useMemo(
    () => [
      { value: WORKING_SET_FILTER, label: t("sidebar.workingSet") },
      ...collections.map((collection) => ({
        value: collection.collectionId,
        label: collection.name,
      })),
    ],
    [collections, t],
  );

  const renderSpaceOption = useCallback(
    (option: { value: string; label: string }): React.ReactNode => {
      const collection = collectionById.get(option.value);
      if (!collection) {
        return <span>{option.label}</span>;
      }
      return (
        <span className="ws-color-option">
          <Library
            aria-hidden="true"
            size={13}
            style={{ color: collection.color }}
          />
          <span>{option.label}</span>
        </span>
      );
    },
    [collectionById],
  );

  const spaceOptionAction = useMemo(
    () => ({
      render: (option: { value: string; label: string }): React.ReactNode =>
        collectionById.has(option.value) ? (
          <Pencil aria-hidden="true" size={12} />
        ) : null,
      label: (): string =>
        t("sidebar.renameCollection", { defaultValue: "Edit collection" }),
      onTrigger: (option: { value: string; label: string }): void => {
        const collection = collectionById.get(option.value);
        if (collection) {
          onEditCollection(collection);
        }
      },
    }),
    [collectionById, onEditCollection, t],
  );

  const renderSpaceLabel = useCallback(
    (option: { value: string; label: string }): React.ReactNode => {
      const collection = collectionById.get(option.value);
      if (!collection) {
        return <span>{option.label}</span>;
      }
      return (
        <span className="ws-color-option">
          <Library
            aria-hidden="true"
            size={12}
            style={{ color: collection.color }}
          />
          <span>{option.label}</span>
        </span>
      );
    },
    [collectionById],
  );

  const rows = useMemo(() => {
    const result: WorkspaceDirectoryRecord[] = [];
    const seen = new Set<string>();
    const push = (directory: WorkspaceDirectoryRecord | undefined): void => {
      if (!directory) {
        return;
      }
      const id = directory.directoryId;
      if (seen.has(id) || archivedIdSet.has(id)) {
        return;
      }
      seen.add(id);
      result.push(directory);
    };

    if (activeCollection) {
      for (const id of activeCollection.memberDirectoryIds) {
        push(directoryById.get(id));
      }
      return result;
    }

    for (const id of pinnedProjectIds) {
      push(directoryById.get(id));
    }

    // 工作集里跟着当前项目一起显示关联项目组的其他成员。当前项目若已是
    // 置顶项或关联成员，就随它原本的顺序出现，不再提前插入——切换项目时
    // 行不换位，只在原位切换图标形态。
    const linkedCollection = activeDirectory
      ? collectionByDirectoryId.get(activeDirectory.directoryId)
      : undefined;
    const linkedIds = linkedCollection?.linkedDirectoryIds ?? [];
    const activeId = activeDirectory?.directoryId;
    const activeInFixedOrder =
      activeId !== undefined &&
      (pinnedProjectIds.includes(activeId) || linkedIds.includes(activeId));
    if (!activeInFixedOrder) {
      push(activeDirectory ?? undefined);
    }
    for (const id of linkedIds) {
      push(directoryById.get(id));
    }

    let transientCount = 0;
    for (const directory of directories) {
      if (transientCount >= 3) {
        break;
      }
      const id = directory.directoryId;
      if (seen.has(id) || archivedIdSet.has(id)) {
        continue;
      }
      const isActiveSession = activeSessionDirectoryIds.has(id);
      const isRunning = (runningCountByProject[id] ?? 0) > 0;
      const needsAttention = (attentionCountByProject[id] ?? 0) > 0;
      const hasCompleted = (completedCountByProject[id] ?? 0) > 0;
      if (isActiveSession || isRunning || needsAttention || hasCompleted) {
        push(directory);
        transientCount += 1;
      }
    }

    return result;
  }, [
    activeCollection,
    activeDirectory,
    activeSessionDirectoryIds,
    archivedIdSet,
    attentionCountByProject,
    collectionByDirectoryId,
    completedCountByProject,
    directoryById,
    directories,
    pinnedProjectIds,
    runningCountByProject,
  ]);

  const unarchivedCount = useMemo(
    () =>
      directories.filter(
        (directory) => !archivedIdSet.has(directory.directoryId),
      ).length,
    [archivedIdSet, directories],
  );

  const openCurrent = useCallback((directoryId: string): void => {
    workspaceCommands.openProject({ directoryId, mode: "current" });
  }, []);

  const openNewTab = useCallback((directoryId: string): void => {
    workspaceCommands.openProject({ directoryId, mode: "new-tab" });
  }, []);

  // 合集选项悬停展示二级菜单：列出合集中的目录，点击直接打开项目。
  const spaceOptionSubmenu = useMemo(
    () => ({
      has: (option: CustomSelectOption): boolean =>
        collectionById.has(option.value),
      render: (
        option: CustomSelectOption,
        close: () => void,
      ): React.ReactNode => {
        const collection = collectionById.get(option.value);
        if (!collection) {
          return null;
        }
        const members: WorkspaceDirectoryRecord[] = [];
        for (const directoryId of collection.memberDirectoryIds) {
          const directory = directoryById.get(directoryId);
          if (directory && !archivedIdSet.has(directoryId)) {
            members.push(directory);
          }
        }
        if (members.length === 0) {
          return (
            <div className="custom-select-empty">
              {t("sidebar.collectionEmptyTree")}
            </div>
          );
        }
        return members.map((directory) => {
          const isCurrent =
            activeDirectory?.directoryId === directory.directoryId;
          return (
            <button
              key={directory.directoryId}
              type="button"
              className={`custom-select-item ws-space-submenu-item${
                isCurrent ? " is-active" : ""
              }`}
              title={directory.name}
              onClick={() => {
                openCurrent(directory.directoryId);
                close();
              }}
            >
              <ProjectRowIcon
                directory={directory}
                currentProject={isCurrent}
              />
              <span className="ws-space-submenu-name">{directory.name}</span>
            </button>
          );
        });
      },
    }),
    [
      activeDirectory?.directoryId,
      archivedIdSet,
      collectionById,
      directoryById,
      openCurrent,
      t,
    ],
  );

  const handleRowDragStart = (
    event: DragEvent<HTMLDivElement>,
    directoryId: string,
  ): void => {
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData("text/plain", directoryId);
  };

  const startRename = useCallback(
    (directory: WorkspaceDirectoryRecord): void => {
      isSubmittingRef.current = false;
      cancelledRef.current = false;
      setMenu(null);
      setEditing({
        directoryId: directory.directoryId,
        value: directory.name,
      });
    },
    [],
  );

  const submitRename = (): void => {
    if (!editing || isSubmittingRef.current || cancelledRef.current) {
      return;
    }
    const { directoryId } = editing;
    const trimmed = editing.value.trim();
    const current = directoryById.get(directoryId);
    if (!trimmed || (current && trimmed === current.name)) {
      setEditing(null);
      return;
    }

    isSubmittingRef.current = true;
    void (async (): Promise<void> => {
      try {
        await onRenameProject(directoryId, trimmed);
      } catch {
        void 0;
      } finally {
        isSubmittingRef.current = false;
        setEditing(null);
      }
    })();
  };

  const cancelRename = (): void => {
    cancelledRef.current = true;
    setEditing(null);
  };

  const handleOpenInFileManager = (path: string): void => {
    setOpenWithError(null);
    void window.snow
      .showItemInFolder(path)
      .then(() => setMenu(null))
      .catch((error: unknown) => {
        setOpenWithError(
          error instanceof Error
            ? error.message
            : t("sidebar.openInFileManagerError", {
                defaultValue: "Failed to open in file manager",
              }),
        );
      });
  };

  const handleOpenInIde = (ideId: string, path: string): void => {
    setOpenWithError(null);
    void window.snow
      .openInIde(ideId, path)
      .then(() => setMenu(null))
      .catch((error: unknown) => {
        setOpenWithError(
          error instanceof Error
            ? error.message
            : t("sidebar.openInIdeError", {
                defaultValue: "Failed to open project in IDE",
              }),
        );
      });
  };

  const handleOpenTerminal = (path: string): void => {
    // 空命令只新建终端 tab；SSH 目录的 ssh:// 路径由 ptyManager 解析
    rightPanelEvents.emit("open-terminal-command", { cwd: path, command: "" });
    setMenu(null);
  };

  const handleOpenWiki = (directory: WorkspaceDirectoryRecord): void => {
    requestOpenRepoWiki({
      directoryId: directory.directoryId,
      path: directory.path,
      name: getRepoWikiName(directory),
    });
    setMenu(null);
  };

  const fileManagerLabelKey = getFileManagerLabelKey();

  const buildOpenWithItems = (
    path: string,
    canUseOpenWith: boolean,
  ): ContextMenuItem[] => {
    if (!canUseOpenWith) {
      return [];
    }
    const items: ContextMenuItem[] = [
      {
        id: "file-manager",
        label: t(fileManagerLabelKey, { defaultValue: "Open in Explorer" }),
        icon: <FileManagerIcon size={13} />,
        onClick: () => handleOpenInFileManager(path),
      },
    ];
    if (isLoadingIdes) {
      items.push({
        id: "ides-loading",
        label: t("sidebar.openWithLoading", {
          defaultValue: "Detecting installed IDEs...",
        }),
        icon: <Loader2 className="spin" size={13} />,
        disabled: true,
      });
    } else if (ides.length === 0) {
      items.push({
        id: "ides-empty",
        label: t("sidebar.openWithEmpty", {
          defaultValue: "No installed IDEs detected",
        }),
        disabled: true,
      });
    } else {
      items.push(
        ...ides.map((ide): ContextMenuItem => ({
          id: `ide-${ide.id}`,
          label: ide.name,
          icon: <IdeIcon ideId={ide.id} size={13} />,
          onClick: () => handleOpenInIde(ide.id, path),
        })),
      );
    }
    if (openWithError) {
      items.push({
        id: "open-with-error",
        label: openWithError,
        icon: <CircleAlert size={13} />,
        disabled: true,
        danger: true,
      });
    }
    return items;
  };

  const menuItems: ContextMenuItem[] = [];
  if (menu) {
    const { directoryId } = menu;
    const directory = directoryById.get(directoryId);
    if (directory) {
      const pinned = isProjectPinned(directoryId);
      const archived = isProjectArchived(directoryId);
      const currentCollection =
        collectionByDirectoryId.get(directoryId) ?? null;
      const isLocal = directory.kind !== "ssh";
      const openWithItems = buildOpenWithItems(directory.path, isLocal);
      // 内置默认目录由 Rust 端拒绝删除；有会话在跑时不提供删除入口
      const canDelete =
        directory.source !== "builtin" &&
        !activeSessionDirectoryIds.has(directoryId);

      menuItems.push({
        id: "pin",
        label: pinned
          ? t("sidebar.projectMenuUnpin")
          : t("sidebar.projectMenuPin"),
        icon: pinned ? <PinOff size={13} /> : <Pin size={13} />,
        onClick: () => {
          if (pinned) {
            unpinProject(directoryId);
          } else {
            pinProject(directoryId);
          }
          setMenu(null);
        },
      });

      menuItems.push({
        id: "open-new-tab",
        label: t("sidebar.projectMenuOpenNewTab"),
        icon: <ExternalLink size={13} />,
        onClick: () => {
          openNewTab(directoryId);
          setMenu(null);
        },
      });

      if (openWithItems.length > 0) {
        menuItems.push({
          id: "open-with",
          label: t("sidebar.openWith", { defaultValue: "Open with" }),
          icon: <Code2 size={13} />,
          children: openWithItems,
          separator: true,
        });
      }

      if (onShowDetails) {
        menuItems.push({
          id: "show-details",
          label: t("sidebar.directoryDetails", {
            defaultValue: "Browse files",
          }),
          icon: <FileSearch size={13} />,
          separator: openWithItems.length === 0,
          onClick: () => {
            onShowDetails(directoryId);
            setMenu(null);
          },
        });
      }

      menuItems.push({
        id: "open-terminal",
        label: t("sidebar.explorerOpenInTerminal", {
          defaultValue: "Open in Terminal",
        }),
        icon: <Terminal size={13} />,
        onClick: () => handleOpenTerminal(directory.path),
      });

      if (isLocal) {
        menuItems.push({
          id: "repo-wiki",
          label: t("sidebar.repoWiki", { defaultValue: "Repo Wiki" }),
          icon: <BookOpen size={13} />,
          onClick: () => handleOpenWiki(directory),
        });
      }

      if (onShowRelinkHistory) {
        menuItems.push({
          id: "migrate",
          label: t("sidebar.directoryMigrate", { defaultValue: "Migrate" }),
          icon: <FolderSymlink size={13} />,
          onClick: () => {
            onShowRelinkHistory(directoryId);
            setMenu(null);
          },
        });
      }

      menuItems.push({
        id: "rename",
        label: t("sidebar.directoryActionRename", {
          defaultValue: "Rename",
        }),
        icon: <Pencil size={13} />,
        onClick: () => startRename(directory),
      });

      if (directory.kind === "ssh" && onEditSshConnection) {
        menuItems.push({
          id: "edit-connection",
          label: t("sidebar.directoryActionEditConnection", {
            defaultValue: "Edit connection",
          }),
          icon: <ServerCog size={13} />,
          onClick: () => {
            onEditSshConnection(directory);
            setMenu(null);
          },
        });
      }

      if (currentCollection && onToggleMemberLinked) {
        const linked =
          currentCollection.linkedDirectoryIds.includes(directoryId);
        menuItems.push({
          id: "member-link",
          label: linked
            ? t("sidebar.memberUnlink", {
                defaultValue: "Unlink (keep in collection)",
              })
            : t("sidebar.memberLink", {
                defaultValue: "Link to the project group",
              }),
          icon: linked ? <Unlink size={13} /> : <Link2 size={13} />,
          onClick: () => {
            onToggleMemberLinked(
              currentCollection.collectionId,
              directoryId,
              !linked,
            );
            setMenu(null);
          },
        });
      }

      const moveChildren: ContextMenuItem[] = collections.map((collection) => ({
        id: `move-${collection.collectionId}`,
        label: collection.name,
        onClick: () => {
          void onMoveToCollection(directoryId, collection.collectionId);
          setMenu(null);
        },
      }));
      if (currentCollection) {
        moveChildren.push({
          id: "move-none",
          label: t("projectLibrary.noCollection"),
          onClick: () => {
            void onMoveToCollection(directoryId, null);
            setMenu(null);
          },
        });
      }
      if (moveChildren.length > 0) {
        menuItems.push({
          id: "move",
          label: t("sidebar.projectMenuMoveToCollection"),
          icon: <FolderInput size={13} />,
          children: moveChildren,
        });
      }

      if (currentCollection && onRemoveFromCollection) {
        menuItems.push({
          id: "remove-from-collection",
          label: t("sidebar.removeFromCollection", {
            defaultValue: "Remove from collection",
          }),
          icon: <FolderMinus size={13} />,
          onClick: () => {
            onRemoveFromCollection(currentCollection.collectionId, directoryId);
            setMenu(null);
          },
        });
      }

      menuItems.push({
        id: "archive",
        label: archived
          ? t("sidebar.projectMenuRestore")
          : t("sidebar.projectMenuArchive"),
        icon: archived ? <ArchiveRestore size={13} /> : <Archive size={13} />,
        danger: !archived,
        separator: true,
        onClick: () => {
          if (archived) {
            void onRestoreProject(directoryId);
          } else {
            void onArchiveProject(directoryId);
          }
          setMenu(null);
        },
      });

      if (canDelete) {
        menuItems.push({
          id: "delete",
          label: t("sidebar.deleteDirectory", { defaultValue: "Delete" }),
          icon: <Trash2 size={13} />,
          danger: true,
          separator: true,
          onClick: () => {
            setPendingDelete(directory);
            setMenu(null);
          },
        });
      }
    }
  }

  return (
    <div className="ws-projects">
      <div className="ws-projects-header">
        <span className="ws-projects-title">{t("sidebar.projectsTitle")}</span>
        <div className="ws-space-filter">
          <CustomSelect
            options={spaceOptions}
            value={selectedSpaceValue}
            onChange={setSpaceFilter}
            dropdownMinWidth={190}
            optionAction={spaceOptionAction}
            optionSubmenu={spaceOptionSubmenu}
            renderLabel={renderSpaceLabel}
            renderOption={renderSpaceOption}
          />
        </div>
        <Tooltip content={t("sidebar.addProject")} placement="top">
          <button
            type="button"
            className="ws-icon-btn"
            onClick={() => {
              if (activeCollection) {
                onAddProjectToCollection(activeCollection);
                return;
              }
              onAddProject();
            }}
            aria-label={t("sidebar.addProject")}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </Tooltip>
      </div>

      {rows.length === 0 ? (
        <div className="ws-projects-empty">
          <span>{t("sidebar.noWorkingProjects")}</span>
          <span>{t("sidebar.noWorkingProjectsHint")}</span>
        </div>
      ) : (
        <div className="ws-projects-list">
          {rows.map((directory) => {
            const directoryId = directory.directoryId;
            const collection = collectionByDirectoryId.get(directoryId);
            const pinned = isProjectPinned(directoryId);
            const running = runningCountByProject[directoryId] ?? 0;
            const attention = attentionCountByProject[directoryId] ?? 0;
            const completed = completedCountByProject[directoryId] ?? 0;
            // 参与关联的合集成员在行内显示链路标识（与经典模式一致）
            const linked =
              collection?.linkedDirectoryIds.includes(directoryId) ?? false;
            const isActive =
              !isLibraryView && activeDirectory?.directoryId === directoryId;
            // 编辑值只在当前行处于重命名态时存在（用于类型收窄）
            const editValue =
              editing?.directoryId === directoryId ? editing.value : null;

            return (
              <div
                key={directoryId}
                role="button"
                tabIndex={0}
                draggable={editValue === null}
                onDragStart={(event) => handleRowDragStart(event, directoryId)}
                className={`ws-project-row${isActive ? " is-active" : ""}${
                  editValue !== null ? " editing" : ""
                }${menu?.directoryId === directoryId ? " menu-open" : ""}`}
                onClick={() => {
                  if (editValue === null) {
                    openCurrent(directoryId);
                  }
                }}
                onDoubleClick={() => {
                  if (editValue === null) {
                    onShowDetails?.(directoryId);
                  }
                }}
                onKeyDown={(event) => {
                  if (
                    editValue !== null ||
                    event.target !== event.currentTarget
                  ) {
                    return;
                  }
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openCurrent(directoryId);
                  }
                }}
                onContextMenu={(event) => {
                  if (editValue !== null) {
                    return;
                  }
                  event.preventDefault();
                  setMenu({
                    directoryId,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
              >
                {editValue !== null ? (
                  <input
                    ref={editInputRef}
                    className="workspace-directory-rename-input"
                    type="text"
                    value={editValue}
                    onChange={(event) =>
                      setEditing({ directoryId, value: event.target.value })
                    }
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      event.stopPropagation();
                      if (event.key === "Enter") {
                        event.preventDefault();
                        submitRename();
                      } else if (event.key === "Escape") {
                        event.preventDefault();
                        cancelRename();
                      }
                    }}
                    onBlur={submitRename}
                    placeholder={t("sidebar.directoryRenamePlaceholder", {
                      defaultValue: "Enter new name",
                    })}
                  />
                ) : (
                  <>
                    <ProjectRowIcon
                      directory={directory}
                      currentProject={isActive}
                    />
                    <span className="ws-project-name" title={directory.name}>
                      {directory.name}
                    </span>
                    {collection && linked ? (
                      <Tooltip
                        content={t("sidebar.collectionLinkTitle", {
                          values: { name: collection.name },
                          defaultValue: "Linked project group: {{name}}",
                        })}
                        placement="top"
                      >
                        <span
                          aria-hidden="true"
                          className="workspace-directory-collection-mark"
                          style={{ color: collection.color }}
                        >
                          <Link2 size={12} />
                        </span>
                      </Tooltip>
                    ) : null}
                    {pinned ? (
                      <Pin
                        size={10}
                        className="ws-project-pin"
                        aria-hidden="true"
                      />
                    ) : null}
                    <span className="ws-project-trailing">
                      {running > 0 ? (
                        <span
                          className="ws-project-running"
                          aria-label={`${t("sidebar.globalRunning")} ${running}`}
                        >
                          {running > 99 ? "99+" : running}
                        </span>
                      ) : null}
                      {attention > 0 ? (
                        <CircleAlert
                          size={12}
                          className="ws-project-attention"
                          aria-label={t("sidebar.globalRunningAttention")}
                        />
                      ) : null}
                      {completed > 0 && running === 0 && attention === 0 ? (
                        <Tooltip
                          content={t("sidebar.globalRunningCompleted")}
                          placement="top"
                        >
                          <CheckCircle2
                            size={12}
                            className="ws-project-completed"
                            aria-label={t("sidebar.globalRunningCompleted")}
                          />
                        </Tooltip>
                      ) : null}
                      <Tooltip
                        content={t("sidebar.projectMenuOpenNewTab")}
                        placement="top"
                      >
                        <button
                          type="button"
                          className="ws-project-open-tab"
                          onClick={(event) => {
                            event.stopPropagation();
                            openNewTab(directoryId);
                          }}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                          }}
                          aria-label={t("sidebar.projectMenuOpenNewTab")}
                        >
                          <ExternalLink size={12} aria-hidden="true" />
                        </button>
                      </Tooltip>
                    </span>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      <button
        type="button"
        className={`ws-all-projects${isLibraryView ? " is-active" : ""}`}
        onClick={onOpenAllProjects}
        title={t("sidebar.openAllProjects")}
        aria-label={t("sidebar.openAllProjects")}
        aria-current={isLibraryView ? "page" : undefined}
      >
        <AllProjectsIcon size={16} />
        <span className="ws-all-projects-label">
          {t("sidebar.allProjects")}
        </span>
        <span className="ws-all-projects-count" aria-hidden="true">
          {unarchivedCount}
        </span>
        <ChevronRight size={12} aria-hidden="true" />
      </button>

      {menu ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={menuItems}
          onClose={() => setMenu(null)}
        />
      ) : null}

      <DirectoryDeleteConfirmDialog
        canDeleteLocalFiles={
          pendingDelete !== null &&
          pendingDelete.kind !== "ssh" &&
          Boolean(pendingDelete.path)
        }
        directoryPath={pendingDelete?.path}
        onCancel={() => setPendingDelete(null)}
        onConfirm={(options) => {
          if (pendingDelete) {
            void onDeleteProject(pendingDelete.directoryId, options);
          }
          setPendingDelete(null);
        }}
        open={pendingDelete !== null}
      />
    </div>
  );
}
