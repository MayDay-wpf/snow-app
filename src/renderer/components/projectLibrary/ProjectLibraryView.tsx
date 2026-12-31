import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  ChevronDown,
  CircleAlert,
  ExternalLink,
  Folder,
  FolderInput,
  HardDrive,
  Layers,
  LayoutGrid,
  List,
  ListChecks,
  Loader2,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Server,
  Tag,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent, ReactNode } from "react";

import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryRecord,
} from "../../../preload";
import { useI18n } from "../../i18n";
import {
  scoreProjectMatch,
  sortProjectsByFrecency,
} from "../../workspace/projectMatch";
import {
  archiveProject,
  dropProjectFromTabs,
  getAllProjectTags,
  isProjectArchived,
  pinProject,
  restoreProject,
  setProjectTags,
  unpinProject,
  useProjectWorkspaceStore,
} from "../../workspace/projectWorkspaceStore";
import {
  reloadWorkspaceCatalog,
  useWorkspaceCatalog,
} from "../../workspace/workspaceCatalog";
import { workspaceCommands } from "../../workspace/workspaceCommands";
import { explorerRevealStore } from "../common/explorerRevealStore";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import { CustomSelect } from "../common/CustomSelect";
import { Modal } from "../common/Modal";
import { Tooltip } from "../common/Tooltip";
import type { MainContentView } from "../mainContent/types";
import { useCrossProjectNotifications } from "../sidebar/mainSidebar/useCrossProjectNotifications";
import { ProjectTagDialog } from "./ProjectTagDialog";
import {
  buildCollectionByProject,
  buildNotificationStats,
  formatProjectRelativeTime,
  formatProjectTimestamp,
  resolveProjectEnvironmentKind,
  resolveProjectUpdatedAtMs,
  type ProjectEnvironmentKind,
  type ProjectLibraryItem,
} from "./projectLibraryUtils";
import "./projectLibrary.css";

type ProjectLibraryViewMode = "grid" | "list" | "grouped";

type ProjectStatusFilter = "active" | "archived" | "all";

type MoveTarget =
  | { kind: "single"; directoryId: string; name: string }
  | { kind: "batch"; directoryIds: string[] };

type ProjectActionMenu = {
  projectId: string;
  x: number;
  y: number;
  returnFocusTo: HTMLElement | null;
};

type ProjectGroupSection = {
  key: string;
  name: string;
  color: string;
  items: ProjectLibraryItem[];
};

const UNGROUPED_GROUP_KEY = "__ungrouped__";

// 单击延迟判定：等待双击窗口结束，避免首次点击就切走视图导致双击丢失。
const DOUBLE_CLICK_OPEN_DELAY_MS = 300;

const summarizeTags = (tags: string[]): string =>
  tags.length > 3
    ? `${tags.slice(0, 3).join(" · ")} +${tags.length - 3}`
    : tags.join(" · ");

export function ProjectLibraryView({
  activeDirectory,
  onSelectView,
}: {
  activeDirectory: WorkspaceDirectoryRecord | null;
  onSelectView: (view: MainContentView) => void;
}): React.JSX.Element {
  const { t, locale } = useI18n();
  const catalog = useWorkspaceCatalog();
  const workspace = useProjectWorkspaceStore();
  const notifications = useCrossProjectNotifications(
    activeDirectory?.directoryId ?? "",
    { includeActiveDirectory: true },
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [collectionFilter, setCollectionFilter] = useState("all");
  const [tagFilter, setTagFilter] = useState("all");
  const [statusFilter, setStatusFilter] =
    useState<ProjectStatusFilter>("active");
  const [viewMode, setViewMode] = useState<ProjectLibraryViewMode>("grid");
  const [batchMode, setBatchMode] = useState(false);
  const [hoveredItemId, setHoveredItemId] = useState<string | null>(null);
  const [isAddingProject, setIsAddingProject] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(
    () => new Set<string>(),
  );
  const [actionMenu, setActionMenu] = useState<ProjectActionMenu | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set<string>(),
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] =
    useState<WorkspaceDirectoryRecord | null>(null);
  const [tagTarget, setTagTarget] = useState<WorkspaceDirectoryRecord | null>(
    null,
  );
  const [moveTarget, setMoveTarget] = useState<MoveTarget | null>(null);
  const [moveCollectionId, setMoveCollectionId] = useState("");
  const [isMutating, setIsMutating] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const pendingOpenTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(
    () => () => {
      if (pendingOpenTimerRef.current !== null) {
        window.clearTimeout(pendingOpenTimerRef.current);
        pendingOpenTimerRef.current = null;
      }
    },
    [],
  );

  const cancelPendingOpen = (): void => {
    if (pendingOpenTimerRef.current !== null) {
      window.clearTimeout(pendingOpenTimerRef.current);
      pendingOpenTimerRef.current = null;
    }
  };

  const notificationStats = useMemo(
    () => buildNotificationStats(notifications.allGroups),
    [notifications.allGroups],
  );

  const collectionByProject = useMemo(
    () => buildCollectionByProject(catalog.collections),
    [catalog.collections],
  );

  const collectionMemberIds = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const collection of catalog.collections) {
      map.set(collection.collectionId, new Set(collection.memberDirectoryIds));
    }
    return map;
  }, [catalog.collections]);

  const orderedCollections = useMemo(
    () =>
      [...catalog.collections].sort(
        (left, right) => left.sortOrder - right.sortOrder,
      ),
    [catalog.collections],
  );

  const allTags = useMemo(() => getAllProjectTags(), [workspace.tagsByProject]);

  const dateFormatter = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: "medium",
        timeStyle: "short",
      }),
    [locale],
  );

  const collectionOptions = useMemo(
    () => [
      { value: "all", label: t("projectLibrary.allCollections") },
      ...orderedCollections.map((collection) => ({
        value: collection.collectionId,
        label: collection.name,
      })),
    ],
    [orderedCollections, t],
  );

  const tagOptions = useMemo(
    () => [
      { value: "all", label: t("projectLibrary.allTags") },
      ...allTags.map((tag) => ({ value: tag, label: tag })),
    ],
    [allTags, t],
  );

  const statusOptions = useMemo(
    () => [
      { value: "active", label: t("projectLibrary.statusActive") },
      { value: "archived", label: t("projectLibrary.statusArchived") },
      { value: "all", label: t("projectLibrary.statusAll") },
    ],
    [t],
  );

  const items = useMemo<ProjectLibraryItem[]>(() => {
    const query = searchQuery.trim();
    const collected: ProjectLibraryItem[] = [];

    for (const directory of catalog.directories) {
      const directoryId = directory.directoryId;
      const collection = collectionByProject.get(directoryId) ?? null;
      const tags = workspace.tagsByProject[directoryId] ?? [];
      const pinned = workspace.pinnedProjectIds.includes(directoryId);
      const archived = isProjectArchived(directoryId);
      const stat = notificationStats.get(directoryId);
      const runningCount = stat?.runningCount ?? 0;
      const hasAttention = stat?.hasAttention ?? false;

      if (
        collectionFilter !== "all" &&
        !collectionMemberIds.get(collectionFilter)?.has(directoryId)
      ) {
        continue;
      }
      if (tagFilter !== "all" && !tags.includes(tagFilter)) {
        continue;
      }
      if (statusFilter === "archived" && !archived) {
        continue;
      }
      if (statusFilter === "active" && archived) {
        continue;
      }
      if (
        query &&
        scoreProjectMatch(
          { name: directory.name, path: directory.path, tags },
          query,
        ) <= 0
      ) {
        continue;
      }

      collected.push({
        directory,
        projectId: directoryId,
        name: directory.name || directory.path || directoryId,
        path: directory.path,
        tags,
        updatedAtMs: resolveProjectUpdatedAtMs(
          directory.updatedAt,
          workspace.frecency[directoryId]?.lastAt,
        ),
        archived,
        pinned,
        runningCount,
        hasAttention,
        collection,
      });
    }

    return sortProjectsByFrecency(collected, {
      query,
      frecency: workspace.frecency,
    });
  }, [
    catalog.directories,
    collectionByProject,
    collectionMemberIds,
    workspace.tagsByProject,
    workspace.pinnedProjectIds,
    workspace.archivedProjectIds,
    workspace.frecency,
    notificationStats,
    searchQuery,
    collectionFilter,
    tagFilter,
    statusFilter,
  ]);

  const groupedSections = useMemo<ProjectGroupSection[]>(() => {
    const grouped = new Map<string, ProjectLibraryItem[]>();
    for (const item of items) {
      const key = item.collection?.collectionId ?? UNGROUPED_GROUP_KEY;
      const bucket = grouped.get(key);
      if (bucket) {
        bucket.push(item);
      } else {
        grouped.set(key, [item]);
      }
    }
    const sections: ProjectGroupSection[] = [];
    for (const collection of orderedCollections) {
      const bucket = grouped.get(collection.collectionId);
      if (!bucket || bucket.length === 0) {
        continue;
      }
      sections.push({
        key: collection.collectionId,
        name: collection.name,
        color: collection.color,
        items: bucket,
      });
    }
    const ungrouped = grouped.get(UNGROUPED_GROUP_KEY);
    if (ungrouped && ungrouped.length > 0) {
      sections.push({
        key: UNGROUPED_GROUP_KEY,
        name: t("projectLibrary.noCollection"),
        color: "",
        items: ungrouped,
      });
    }
    return sections;
  }, [items, orderedCollections, t]);

  const selectedDirectories = useMemo(
    () =>
      catalog.directories.filter((directory) =>
        selectedIds.has(directory.directoryId),
      ),
    [catalog.directories, selectedIds],
  );

  const selectedCount = selectedDirectories.length;

  const hasActiveFilters =
    searchQuery.trim().length > 0 ||
    collectionFilter !== "all" ||
    tagFilter !== "all" ||
    statusFilter !== "active";

  useEffect(() => {
    if (batchMode) {
      return;
    }
    setSelectedIds((previous) =>
      previous.size === 0 ? previous : new Set<string>(),
    );
  }, [batchMode]);

  useEffect(() => {
    setSelectedIds((previous) => {
      if (previous.size === 0) {
        return previous;
      }
      const valid = new Set(
        catalog.directories.map((directory) => directory.directoryId),
      );
      let changed = false;
      const next = new Set<string>();
      for (const directoryId of previous) {
        if (valid.has(directoryId)) {
          next.add(directoryId);
        } else {
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [catalog.directories]);

  useEffect(() => {
    if (collectionFilter === "all") {
      return;
    }
    if (
      !catalog.collections.some(
        (collection) => collection.collectionId === collectionFilter,
      )
    ) {
      setCollectionFilter("all");
    }
  }, [catalog.collections, collectionFilter]);

  useEffect(() => {
    if (tagFilter === "all") {
      return;
    }
    if (!allTags.includes(tagFilter)) {
      setTagFilter("all");
    }
  }, [allTags, tagFilter]);

  const openDirectory = (
    directory: WorkspaceDirectoryRecord,
    mode: "current" | "new-tab",
  ): void => {
    workspaceCommands.openProject({
      directoryId: directory.directoryId,
      projectName: directory.name,
      mode,
    });
  };

  // 打开该项目的资源管理器（按显示位置偏好落侧栏或右侧面板）
  const requestProjectExplorer = (
    directory: WorkspaceDirectoryRecord,
  ): void => {
    explorerRevealStore.request({
      directoryId: directory.directoryId,
      rootPath: directory.path,
      path: directory.path,
    });
  };

  const toggleSelection = (directoryId: string): void => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(directoryId)) {
        next.delete(directoryId);
      } else {
        next.add(directoryId);
      }
      return next;
    });
  };

  const handleSelect = (directoryId: string): void => {
    if (!batchMode) {
      setBatchMode(true);
    }
    toggleSelection(directoryId);
  };

  const togglePin = (item: ProjectLibraryItem): void => {
    if (item.pinned) {
      unpinProject(item.projectId);
    } else {
      pinProject(item.projectId);
    }
  };

  const toggleArchive = (item: ProjectLibraryItem): void => {
    if (item.archived) {
      restoreProject(item.projectId);
    } else {
      archiveProject(item.projectId);
    }
  };

  const openMoveDialog = (item: ProjectLibraryItem): void => {
    setMoveCollectionId(item.collection?.collectionId ?? "");
    setMoveTarget({
      kind: "single",
      directoryId: item.projectId,
      name: item.name,
    });
  };

  const openBatchMoveDialog = (): void => {
    if (selectedDirectories.length === 0) {
      return;
    }
    setMoveCollectionId("");
    setMoveTarget({
      kind: "batch",
      directoryIds: selectedDirectories.map(
        (directory) => directory.directoryId,
      ),
    });
  };

  const applyCollectionMove = async (
    directoryIds: string[],
    targetCollectionId: string,
  ): Promise<void> => {
    setIsMutating(true);
    setErrorMessage(null);
    const membersByCollection = new Map<string, string[]>();
    for (const collection of catalog.collections) {
      membersByCollection.set(collection.collectionId, [
        ...collection.memberDirectoryIds,
      ]);
    }
    try {
      for (const directoryId of directoryIds) {
        await window.snow.removeProjectFromAllCollections(directoryId);
        for (const members of membersByCollection.values()) {
          const index = members.indexOf(directoryId);
          if (index >= 0) {
            members.splice(index, 1);
          }
        }
      }
      if (targetCollectionId) {
        for (const directoryId of directoryIds) {
          const targetMembers =
            membersByCollection.get(targetCollectionId) ?? [];
          if (!targetMembers.includes(directoryId)) {
            targetMembers.push(directoryId);
          }
          membersByCollection.set(targetCollectionId, targetMembers);
          await window.snow.moveProjectToCollection(
            targetCollectionId,
            directoryId,
            [...targetMembers],
          );
        }
      }
      await reloadWorkspaceCatalog();
      setSelectedIds(new Set<string>());
    } catch {
      setErrorMessage(t("projectLibrary.actionFailed"));
      void reloadWorkspaceCatalog();
    } finally {
      setIsMutating(false);
      setMoveTarget(null);
    }
  };

  const confirmMove = (): void => {
    if (!moveTarget) {
      return;
    }
    const directoryIds =
      moveTarget.kind === "single"
        ? [moveTarget.directoryId]
        : moveTarget.directoryIds;
    if (moveTarget.kind === "batch" && !moveCollectionId) {
      return;
    }
    void applyCollectionMove(directoryIds, moveCollectionId);
  };

  const confirmDelete = async (): Promise<void> => {
    if (!pendingDelete) {
      return;
    }
    const directory = pendingDelete;
    setIsMutating(true);
    setErrorMessage(null);
    try {
      await window.snow.deleteWorkspaceDirectory(directory.directoryId);
      dropProjectFromTabs(directory.directoryId);
      setSelectedIds((previous) => {
        const next = new Set(previous);
        next.delete(directory.directoryId);
        return next;
      });
      await reloadWorkspaceCatalog();
    } catch {
      setErrorMessage(t("projectLibrary.deleteFailed"));
    } finally {
      setIsMutating(false);
      setPendingDelete(null);
    }
  };

  const handleAddProject = async (): Promise<void> => {
    if (isAddingProject) {
      return;
    }
    setIsAddingProject(true);
    setErrorMessage(null);
    try {
      const selectedPath = await window.snow.selectWorkspaceDirectory(
        t("sidebar.selectLocalDirectoryTitle", {
          defaultValue: "Select local workspace directory",
        }),
      );
      const trimmedPath = selectedPath?.trim() ?? "";
      if (trimmedPath) {
        const directoryId = `local:${trimmedPath}`;
        const name =
          trimmedPath.split(/[\\/]/).filter(Boolean).pop() || trimmedPath;
        await window.snow.upsertWorkspaceDirectory({
          directoryId,
          name,
          path: trimmedPath,
          kind: "local",
          isActive: true,
          sortOrder: 0,
          source: "manual",
        });
        // 按当前选中的合集归组，避免新项目落到未分类
        const targetCollection =
          collectionFilter === "all"
            ? null
            : (catalog.collections.find(
                (collection) => collection.collectionId === collectionFilter,
              ) ?? null);
        if (targetCollection) {
          await window.snow.moveProjectToCollection(
            targetCollection.collectionId,
            directoryId,
            [...targetCollection.memberDirectoryIds, directoryId],
          );
        }
        await reloadWorkspaceCatalog();
      }
    } catch {
      setErrorMessage(t("projectLibrary.actionFailed"));
    } finally {
      setIsAddingProject(false);
    }
  };

  const saveTags = (tags: string[]): void => {
    if (tagTarget) {
      setProjectTags(tagTarget.directoryId, tags);
    }
    setTagTarget(null);
  };

  const runBatchPin = (): void => {
    for (const directory of selectedDirectories) {
      pinProject(directory.directoryId);
    }
  };

  const runBatchArchive = (): void => {
    for (const directory of selectedDirectories) {
      archiveProject(directory.directoryId);
    }
  };

  const runBatchRestore = (): void => {
    for (const directory of selectedDirectories) {
      restoreProject(directory.directoryId);
    }
  };

  const handleCardClick = (
    event: MouseEvent<HTMLElement>,
    item: ProjectLibraryItem,
  ): void => {
    if (event.defaultPrevented) {
      return;
    }
    // 双击的第二击交给 onDoubleClick，避免首次点击就切走视图
    if (event.detail > 1) {
      return;
    }
    if (batchMode) {
      toggleSelection(item.projectId);
      return;
    }
    cancelPendingOpen();
    const mode: "current" | "new-tab" =
      event.metaKey || event.ctrlKey ? "new-tab" : "current";
    pendingOpenTimerRef.current = window.setTimeout(() => {
      pendingOpenTimerRef.current = null;
      openDirectory(item.directory, mode);
    }, DOUBLE_CLICK_OPEN_DELAY_MS);
  };

  const handleCardDoubleClick = (
    event: MouseEvent<HTMLElement>,
    item: ProjectLibraryItem,
  ): void => {
    if (event.defaultPrevented || batchMode) {
      return;
    }
    cancelPendingOpen();
    openDirectory(item.directory, "current");
    requestProjectExplorer(item.directory);
  };

  const handleCardKeyDown = (
    event: KeyboardEvent<HTMLElement>,
    item: ProjectLibraryItem,
  ): void => {
    if (event.key !== "Enter" && event.key !== " ") {
      return;
    }
    if (event.target !== event.currentTarget) {
      return;
    }
    event.preventDefault();
    if (batchMode) {
      toggleSelection(item.projectId);
      return;
    }
    openDirectory(
      item.directory,
      event.metaKey || event.ctrlKey ? "new-tab" : "current",
    );
  };

  const handleCardContextMenu = (
    event: MouseEvent<HTMLElement>,
    item: ProjectLibraryItem,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    setActionMenu({
      projectId: item.projectId,
      x: event.clientX,
      y: event.clientY,
      returnFocusTo: null,
    });
  };

  const renderAction = (
    label: string,
    icon: ReactNode,
    onActivate: () => void,
    options?: { danger?: boolean; disabled?: boolean },
  ): React.JSX.Element => (
    <Tooltip content={label}>
      <button
        type="button"
        className={`project-library-action-btn${
          options?.danger ? " project-library-action-btn-danger" : ""
        }`}
        aria-label={label}
        disabled={options?.disabled}
        onClick={(event) => {
          event.stopPropagation();
          if (!options?.disabled) {
            onActivate();
          }
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        {icon}
      </button>
    </Tooltip>
  );

  const renderQuickActions = (item: ProjectLibraryItem): React.JSX.Element => (
    <div
      className="project-library-quick-actions"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {renderAction(
        item.pinned ? t("projectLibrary.unpin") : t("projectLibrary.pin"),
        item.pinned ? <PinOff size={14} /> : <Pin size={14} />,
        () => togglePin(item),
      )}
      {renderAction(
        t("projectLibrary.openNewTab"),
        <ExternalLink size={14} />,
        () => openDirectory(item.directory, "new-tab"),
      )}
      <Tooltip content={t("projectLibrary.moreActions")}>
        <button
          type="button"
          className="project-library-action-btn"
          aria-label={t("projectLibrary.moreActions")}
          aria-haspopup="menu"
          onClick={(event) => {
            event.stopPropagation();
            const rect = event.currentTarget.getBoundingClientRect();
            setActionMenu({
              projectId: item.projectId,
              x: rect.left,
              y: rect.bottom + 4,
              returnFocusTo: event.currentTarget,
            });
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <MoreHorizontal size={14} />
        </button>
      </Tooltip>
    </div>
  );

  const buildActionMenuItems = (
    item: ProjectLibraryItem,
  ): ContextMenuItem[] => {
    const menuItems: ContextMenuItem[] = [
      {
        id: "edit-tags",
        label: t("projectLibrary.editTags"),
        icon: <Tag size={13} />,
        onClick: () => {
          setTagTarget(item.directory);
          setActionMenu(null);
        },
      },
      {
        id: "move",
        label: t("projectLibrary.moveToCollection"),
        icon: <FolderInput size={13} />,
        onClick: () => {
          openMoveDialog(item);
          setActionMenu(null);
        },
      },
      {
        id: "archive",
        label: item.archived
          ? t("projectLibrary.restore")
          : t("projectLibrary.archive"),
        icon: item.archived ? (
          <ArchiveRestore size={13} />
        ) : (
          <Archive size={13} />
        ),
        separator: true,
        onClick: () => {
          toggleArchive(item);
          setActionMenu(null);
        },
      },
      {
        id: "delete",
        label: t("projectLibrary.delete"),
        icon: <Trash2 size={13} />,
        danger: true,
        separator: true,
        onClick: () => {
          setPendingDelete(item.directory);
          setActionMenu(null);
        },
      },
    ];
    if (item.tags.length > 0) {
      menuItems.push({
        id: "tag-values",
        label: summarizeTags(item.tags),
        title: item.tags.join(", "),
        separator: true,
        disabled: true,
      });
    }
    return menuItems;
  };

  const renderStatusDot = (
    item: ProjectLibraryItem,
  ): React.JSX.Element | null => {
    if (item.hasAttention) {
      return (
        <span
          className="project-library-status-dot is-attention"
          title={t("projectLibrary.activeSessions")}
          aria-label={t("projectLibrary.activeSessions")}
        />
      );
    }
    if (item.runningCount > 0) {
      return (
        <span
          className="project-library-status-dot is-running"
          title={t("projectLibrary.activeSessions")}
          aria-label={t("projectLibrary.activeSessions")}
        />
      );
    }
    return null;
  };

  const renderSessions = (
    item: ProjectLibraryItem,
  ): React.JSX.Element | null => {
    if (item.runningCount <= 0) {
      return null;
    }
    return (
      <span className="project-library-session-pill">
        {t("projectLibrary.activeSessionsShort", {
          values: { count: item.runningCount },
        })}
      </span>
    );
  };

  const renderKind = (
    directory: WorkspaceDirectoryRecord,
  ): React.JSX.Element => {
    const kind: ProjectEnvironmentKind =
      resolveProjectEnvironmentKind(directory);
    const label =
      kind === "ssh"
        ? t("projectLibrary.ssh")
        : kind === "wsl"
          ? "WSL"
          : t("projectLibrary.local");
    const icon =
      kind === "ssh" ? (
        <Server size={10} />
      ) : kind === "wsl" ? (
        <Terminal size={10} />
      ) : (
        <HardDrive size={10} />
      );
    return (
      <span
        className={`project-library-kind is-${kind}`}
        title={label}
        aria-label={label}
      >
        {icon}
        <span className="project-library-kind-label">{label}</span>
      </span>
    );
  };

  const renderCollection = (
    collection: ProjectCollectionRecord | null,
  ): React.JSX.Element => {
    if (!collection) {
      return (
        <span className="project-library-collection is-empty">
          <span className="project-library-color-dot is-empty" />
          <span className="project-library-collection-name">
            {t("projectLibrary.noCollection")}
          </span>
        </span>
      );
    }
    return (
      <span className="project-library-collection">
        <span
          className="project-library-color-dot"
          style={{ background: collection.color || "var(--text-tertiary)" }}
        />
        <span
          className="project-library-collection-name"
          title={collection.name}
        >
          {collection.name}
        </span>
      </span>
    );
  };

  const renderRelativeTime = (item: ProjectLibraryItem): React.JSX.Element => (
    <span
      className="project-library-time"
      title={formatProjectTimestamp(item.updatedAtMs, dateFormatter)}
    >
      {formatProjectRelativeTime(item.updatedAtMs, nowMs, t)}
    </span>
  );

  const renderCheckbox = (item: ProjectLibraryItem): React.JSX.Element => (
    <input
      className="project-library-checkbox"
      type="checkbox"
      checked={selectedIds.has(item.projectId)}
      aria-label={t("projectLibrary.select")}
      onChange={() => handleSelect(item.projectId)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    />
  );

  const renderCard = (item: ProjectLibraryItem): React.JSX.Element => {
    const selected = selectedIds.has(item.projectId);
    const isMenuOpen = actionMenu?.projectId === item.projectId;
    const className = [
      "project-library-card",
      selected ? "is-selected" : "",
      item.archived ? "is-archived" : "",
      item.directory.isActive ? "is-current" : "",
      isMenuOpen ? "is-menu-open" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <article
        key={item.projectId}
        className={className}
        role="button"
        tabIndex={0}
        aria-label={item.name}
        onClick={(event) => handleCardClick(event, item)}
        onDoubleClick={(event) => handleCardDoubleClick(event, item)}
        onKeyDown={(event) => handleCardKeyDown(event, item)}
        onContextMenu={(event) => handleCardContextMenu(event, item)}
        onMouseEnter={() => setHoveredItemId(item.projectId)}
        onMouseLeave={() =>
          setHoveredItemId((previous) =>
            previous === item.projectId ? null : previous,
          )
        }
        onFocus={() => setHoveredItemId(item.projectId)}
        onBlur={(event) => {
          const nextTarget = event.relatedTarget;
          if (
            nextTarget instanceof Node &&
            event.currentTarget.contains(nextTarget)
          ) {
            return;
          }
          setHoveredItemId((previous) =>
            previous === item.projectId ? null : previous,
          );
        }}
      >
        <div className="project-library-card-head">
          {batchMode ? renderCheckbox(item) : null}
          <span className="project-library-card-name" title={item.name}>
            {item.name}
          </span>
          {renderStatusDot(item)}
          <div className="project-library-card-slot">
            {renderKind(item.directory)}
            {renderQuickActions(item)}
          </div>
        </div>
        {batchMode ? null : hoveredItemId === item.projectId || isMenuOpen ? (
          <div className="project-library-checkbox-overlay">
            {renderCheckbox(item)}
          </div>
        ) : null}
        <div
          className="project-library-card-path"
          title={item.path || undefined}
        >
          <Folder size={12} />
          <span>{item.path || "-"}</span>
        </div>
        <div className="project-library-card-foot">
          {renderCollection(item.collection)}
          <span className="project-library-card-foot-meta">
            {renderRelativeTime(item)}
            {renderSessions(item)}
          </span>
        </div>
      </article>
    );
  };

  const renderListRow = (item: ProjectLibraryItem): React.JSX.Element => {
    const selected = selectedIds.has(item.projectId);
    const className = [
      "project-library-row",
      selected ? "is-selected" : "",
      item.archived ? "is-archived" : "",
      item.directory.isActive ? "is-current" : "",
      actionMenu?.projectId === item.projectId ? "is-menu-open" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return (
      <div
        key={item.projectId}
        className={className}
        role="button"
        tabIndex={0}
        aria-label={item.name}
        onClick={(event) => handleCardClick(event, item)}
        onDoubleClick={(event) => handleCardDoubleClick(event, item)}
        onKeyDown={(event) => handleCardKeyDown(event, item)}
        onContextMenu={(event) => handleCardContextMenu(event, item)}
      >
        {renderCheckbox(item)}
        <div className="project-library-row-name">
          <span className="project-library-row-title" title={item.name}>
            {item.name}
          </span>
          {renderStatusDot(item)}
          {renderKind(item.directory)}
        </div>
        <div
          className="project-library-row-path"
          title={item.path || undefined}
        >
          {item.path || "-"}
        </div>
        <div className="project-library-row-collection">
          {renderCollection(item.collection)}
        </div>
        <div className="project-library-row-time">
          {renderRelativeTime(item)}
        </div>
        <div className="project-library-row-sessions">
          {renderSessions(item)}
        </div>
        <div className="project-library-row-actions">
          {renderQuickActions(item)}
        </div>
      </div>
    );
  };

  const renderCollectionOption = (option: {
    value: string;
    label: string;
  }): ReactNode => {
    const color = orderedCollections.find(
      (collection) => collection.collectionId === option.value,
    )?.color;
    return (
      <span className="project-library-select-option">
        {option.value === "all" ? null : (
          <span
            className="project-library-color-dot"
            style={{ background: color || "var(--text-tertiary)" }}
          />
        )}
        <span className="project-library-select-option-label">
          {option.label}
        </span>
      </span>
    );
  };

  const renderTagOption = (option: {
    value: string;
    label: string;
  }): ReactNode => (
    <span className="project-library-select-option">
      {option.value === "all" ? null : (
        <Tag size={12} className="project-library-select-option-icon" />
      )}
      <span className="project-library-select-option-label">
        {option.label}
      </span>
    </span>
  );

  const toggleGroup = (key: string): void => {
    setCollapsedGroups((previous) => {
      const next = new Set(previous);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  };

  const clearFilters = (): void => {
    setSearchQuery("");
    setCollectionFilter("all");
    setTagFilter("all");
    setStatusFilter("active");
  };

  const isMoveBatch = moveTarget?.kind === "batch";
  const moveConfirmDisabled =
    isMutating || (isMoveBatch && moveCollectionId === "");
  const clearLabel = t("common.clear", { defaultValue: "Clear" });
  const menuItem = actionMenu
    ? items.find((item) => item.projectId === actionMenu.projectId)
    : undefined;

  return (
    <div className={`project-library-page${batchMode ? " is-batch" : ""}`}>
      <header className="project-library-header">
        <div className="project-library-header-bar">
          <div className="project-library-header-left">
            <button
              type="button"
              className="project-library-back"
              onClick={() => onSelectView("chat")}
              title={t("projectLibrary.backToChat")}
              aria-label={t("projectLibrary.backToChat")}
            >
              <ArrowLeft size={15} />
              <span>{t("projectLibrary.backToChat")}</span>
            </button>
            <span className="project-library-count">
              {t("projectLibrary.count", { values: { count: items.length } })}
            </span>
          </div>
          <div className="project-library-header-right">
            <div
              className="project-library-view-switch"
              role="group"
              aria-label={t("projectLibrary.viewGrid")}
            >
              <Tooltip content={t("projectLibrary.viewGrid")}>
                <button
                  type="button"
                  className={`project-library-view-btn${
                    viewMode === "grid" ? " is-active" : ""
                  }`}
                  aria-label={t("projectLibrary.viewGrid")}
                  aria-pressed={viewMode === "grid"}
                  onClick={() => setViewMode("grid")}
                >
                  <LayoutGrid size={14} />
                </button>
              </Tooltip>
              <Tooltip content={t("projectLibrary.viewList")}>
                <button
                  type="button"
                  className={`project-library-view-btn${
                    viewMode === "list" ? " is-active" : ""
                  }`}
                  aria-label={t("projectLibrary.viewList")}
                  aria-pressed={viewMode === "list"}
                  onClick={() => setViewMode("list")}
                >
                  <List size={14} />
                </button>
              </Tooltip>
              <Tooltip content={t("projectLibrary.viewGrouped")}>
                <button
                  type="button"
                  className={`project-library-view-btn${
                    viewMode === "grouped" ? " is-active" : ""
                  }`}
                  aria-label={t("projectLibrary.viewGrouped")}
                  aria-pressed={viewMode === "grouped"}
                  onClick={() => setViewMode("grouped")}
                >
                  <Layers size={14} />
                </button>
              </Tooltip>
            </div>
            <button
              type="button"
              className={`project-library-batch-toggle${
                batchMode ? " is-active" : ""
              }`}
              aria-pressed={batchMode}
              onClick={() => setBatchMode((previous) => !previous)}
              title={t("projectLibrary.batchMode")}
              aria-label={t("projectLibrary.batchMode")}
            >
              <ListChecks size={14} />
              <span>{t("projectLibrary.batchMode")}</span>
            </button>
            <button
              type="button"
              className="project-library-batch-toggle project-library-add-project"
              onClick={() => {
                void handleAddProject();
              }}
              disabled={isAddingProject}
              title={t("projectLibrary.addProject")}
              aria-label={t("projectLibrary.addProject")}
            >
              {isAddingProject ? (
                <Loader2 className="spin" size={14} />
              ) : (
                <Plus size={14} />
              )}
              <span>{t("projectLibrary.addProject")}</span>
            </button>
          </div>
        </div>

        <div className="project-library-toolbar">
          <div className="project-library-search">
            <Search size={14} aria-hidden="true" />
            <input
              value={searchQuery}
              placeholder={t("projectLibrary.searchPlaceholder")}
              aria-label={t("projectLibrary.searchPlaceholder")}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            {searchQuery ? (
              <button
                type="button"
                className="project-library-search-clear"
                onClick={() => setSearchQuery("")}
                title={clearLabel}
                aria-label={clearLabel}
              >
                <X size={13} />
              </button>
            ) : null}
          </div>
          <div className="project-library-filters">
            <div className="project-library-filter">
              <CustomSelect
                ariaLabel={t("projectLibrary.filterCollection")}
                options={collectionOptions}
                value={collectionFilter}
                onChange={setCollectionFilter}
                renderOption={renderCollectionOption}
                renderLabel={renderCollectionOption}
                dropdownMinWidth={190}
              />
            </div>
            <div className="project-library-filter">
              <CustomSelect
                ariaLabel={t("projectLibrary.filterTag")}
                options={tagOptions}
                value={tagFilter}
                onChange={setTagFilter}
                renderOption={renderTagOption}
                renderLabel={renderTagOption}
                filterable={allTags.length > 8}
                filterPlaceholder={t("projectLibrary.filterTag")}
                noMatchText={t("projectLibrary.empty")}
                dropdownMinWidth={180}
              />
            </div>
            <div className="project-library-filter">
              <CustomSelect
                ariaLabel={t("projectLibrary.filterStatus")}
                options={statusOptions}
                value={statusFilter}
                onChange={(value) =>
                  setStatusFilter(value as ProjectStatusFilter)
                }
                dropdownMinWidth={160}
              />
            </div>
            {hasActiveFilters ? (
              <button
                type="button"
                className="project-library-filter-clear"
                onClick={clearFilters}
                title={clearLabel}
                aria-label={clearLabel}
              >
                <X size={12} />
                <span>{clearLabel}</span>
              </button>
            ) : null}
          </div>
        </div>
      </header>

      {catalog.error || errorMessage ? (
        <div className="project-library-error" role="alert">
          <CircleAlert size={14} />
          <span className="project-library-error-text">
            {errorMessage ?? catalog.error}
          </span>
          <div className="project-library-error-actions">
            {catalog.error ? (
              <button
                type="button"
                className="project-library-btn"
                onClick={() => {
                  void reloadWorkspaceCatalog();
                }}
                title={t("common.retry", { defaultValue: "Retry" })}
                aria-label={t("common.retry", { defaultValue: "Retry" })}
              >
                <RefreshCw size={13} />
                <span>{t("common.retry", { defaultValue: "Retry" })}</span>
              </button>
            ) : null}
            {errorMessage ? (
              <button
                type="button"
                className="project-library-icon-btn"
                onClick={() => setErrorMessage(null)}
                title={t("common.close", { defaultValue: "Close" })}
                aria-label={t("common.close", { defaultValue: "Close" })}
              >
                <X size={13} />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="project-library-body" aria-busy={catalog.isLoading}>
        {catalog.isLoading ? (
          <div className="project-library-status">
            <Loader2 className="spin" size={22} />
            <span>{t("common.loading")}</span>
          </div>
        ) : items.length === 0 ? (
          <div className="project-library-status is-empty">
            <Search size={26} aria-hidden="true" />
            <strong>{t("projectLibrary.empty")}</strong>
            <span>{t("projectLibrary.emptyHint")}</span>
          </div>
        ) : viewMode === "grid" ? (
          <div className="project-library-grid">
            {items.map((item) => renderCard(item))}
          </div>
        ) : viewMode === "list" ? (
          <div className="project-library-list">
            <div className="project-library-list-header" aria-hidden="true">
              <span className="project-library-col-check" />
              <span className="project-library-col-name">
                {t("sidebar.projects")}
              </span>
              <span className="project-library-col-path">
                {t("projectLibrary.path")}
              </span>
              <span className="project-library-col-collection">
                {t("projectLibrary.collection")}
              </span>
              <span className="project-library-col-time">
                {t("projectLibrary.lastActive")}
              </span>
              <span className="project-library-col-sessions">
                {t("projectLibrary.activeSessions")}
              </span>
              <span className="project-library-col-actions" />
            </div>
            <div className="project-library-list-rows">
              {items.map((item) => renderListRow(item))}
            </div>
          </div>
        ) : (
          <div className="project-library-groups">
            {groupedSections.map((section) => {
              const collapsed = collapsedGroups.has(section.key);
              return (
                <section key={section.key} className="project-library-group">
                  <button
                    type="button"
                    className="project-library-group-header"
                    aria-expanded={!collapsed}
                    onClick={() => toggleGroup(section.key)}
                  >
                    <ChevronDown
                      size={14}
                      className={`project-library-group-chevron${
                        collapsed ? " is-collapsed" : ""
                      }`}
                    />
                    {section.color ? (
                      <span
                        className="project-library-color-dot"
                        style={{ background: section.color }}
                      />
                    ) : (
                      <span className="project-library-color-dot is-empty" />
                    )}
                    <span
                      className="project-library-group-name"
                      title={section.name}
                    >
                      {section.name}
                    </span>
                    <span className="project-library-group-count">
                      {t("projectLibrary.groupCount", {
                        values: { count: section.items.length },
                      })}
                    </span>
                  </button>
                  {collapsed ? null : (
                    <div className="project-library-grid">
                      {section.items.map((item) => renderCard(item))}
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>

      {selectedCount > 0 ? (
        <div
          className="project-library-batch"
          role="region"
          aria-live="polite"
          aria-label={t("projectLibrary.batchSelected", {
            values: { count: selectedCount },
          })}
        >
          <span className="project-library-batch-count">
            {t("projectLibrary.batchSelected", {
              values: { count: selectedCount },
            })}
          </span>
          <div className="project-library-batch-actions">
            <button
              type="button"
              className="project-library-btn"
              onClick={runBatchPin}
              disabled={isMutating}
              title={t("projectLibrary.batchPin")}
              aria-label={t("projectLibrary.batchPin")}
            >
              <Pin size={13} />
              <span>{t("projectLibrary.batchPin")}</span>
            </button>
            <button
              type="button"
              className="project-library-btn"
              onClick={runBatchArchive}
              disabled={isMutating}
              title={t("projectLibrary.batchArchive")}
              aria-label={t("projectLibrary.batchArchive")}
            >
              <Archive size={13} />
              <span>{t("projectLibrary.batchArchive")}</span>
            </button>
            <button
              type="button"
              className="project-library-btn"
              onClick={runBatchRestore}
              disabled={isMutating}
              title={t("projectLibrary.batchRestore")}
              aria-label={t("projectLibrary.batchRestore")}
            >
              <ArchiveRestore size={13} />
              <span>{t("projectLibrary.batchRestore")}</span>
            </button>
            <button
              type="button"
              className="project-library-btn"
              onClick={openBatchMoveDialog}
              disabled={isMutating}
              title={t("projectLibrary.batchMove")}
              aria-label={t("projectLibrary.batchMove")}
            >
              <FolderInput size={13} />
              <span>{t("projectLibrary.batchMove")}</span>
            </button>
            <button
              type="button"
              className="project-library-btn"
              onClick={() => setSelectedIds(new Set<string>())}
              disabled={isMutating}
              title={t("projectLibrary.clearSelection")}
              aria-label={t("projectLibrary.clearSelection")}
            >
              <X size={13} />
              <span>{t("projectLibrary.clearSelection")}</span>
            </button>
          </div>
        </div>
      ) : null}

      {actionMenu && menuItem ? (
        <ContextMenu
          x={actionMenu.x}
          y={actionMenu.y}
          items={buildActionMenuItems(menuItem)}
          onClose={() => setActionMenu(null)}
          keyboardNavigation
          returnFocusTo={actionMenu.returnFocusTo}
          ariaLabel={t("projectLibrary.moreActions")}
        />
      ) : null}

      <ProjectTagDialog
        open={tagTarget !== null}
        projectName={tagTarget?.name ?? ""}
        tags={
          tagTarget
            ? (workspace.tagsByProject[tagTarget.directoryId] ?? [])
            : []
        }
        onClose={() => setTagTarget(null)}
        onSave={saveTags}
      />

      <Modal
        open={pendingDelete !== null}
        title={t("projectLibrary.deleteTitle")}
        closeLabel={t("common.close", { defaultValue: "Close" })}
        onClose={() => {
          if (!isMutating) {
            setPendingDelete(null);
          }
        }}
        className="project-library-modal"
        footer={
          <>
            <button
              type="button"
              className="project-library-btn"
              onClick={() => setPendingDelete(null)}
              disabled={isMutating}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="project-library-btn project-library-btn-danger"
              onClick={() => {
                void confirmDelete();
              }}
              disabled={isMutating}
            >
              {t("projectLibrary.deleteConfirm")}
            </button>
          </>
        }
      >
        {pendingDelete ? (
          <p className="project-library-dialog-message">
            {t("projectLibrary.deleteMessage", {
              values: { name: pendingDelete.name },
            })}
          </p>
        ) : null}
      </Modal>

      <Modal
        open={moveTarget !== null}
        title={
          isMoveBatch
            ? t("projectLibrary.batchMove")
            : t("projectLibrary.moveToCollection")
        }
        closeLabel={t("common.close", { defaultValue: "Close" })}
        onClose={() => {
          if (!isMutating) {
            setMoveTarget(null);
          }
        }}
        className="project-library-modal"
        footer={
          <>
            <button
              type="button"
              className="api-settings-form-btn secondary"
              onClick={() => setMoveTarget(null)}
              disabled={isMutating}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="api-settings-form-btn primary"
              onClick={confirmMove}
              disabled={moveConfirmDisabled}
            >
              {isMutating ? <Loader2 className="spin" size={15} /> : null}
              <span>
                {isMoveBatch
                  ? t("projectLibrary.batchMove")
                  : t("projectLibrary.moveToCollection")}
              </span>
            </button>
          </>
        }
      >
        <div className="project-library-dialog-hint">
          {t("projectLibrary.selectedCollection")}
        </div>
        {moveTarget?.kind === "single" ? (
          <div
            className="project-library-dialog-subject"
            title={moveTarget.name}
          >
            {moveTarget.name}
          </div>
        ) : null}
        <div
          className="project-library-collection-list"
          role="listbox"
          aria-label={t("projectLibrary.selectedCollection")}
        >
          <button
            type="button"
            role="option"
            aria-selected={moveCollectionId === ""}
            className={`project-library-collection-option${
              moveCollectionId === "" ? " is-selected" : ""
            }`}
            onClick={() => setMoveCollectionId("")}
          >
            <span className="project-library-color-dot is-empty" />
            <span className="project-library-collection-option-name">
              {t("projectLibrary.noCollection")}
            </span>
            {moveCollectionId === "" ? <Check size={14} /> : null}
          </button>
          {orderedCollections.map((collection) => {
            const selected = moveCollectionId === collection.collectionId;
            return (
              <button
                key={collection.collectionId}
                type="button"
                role="option"
                aria-selected={selected}
                className={`project-library-collection-option${
                  selected ? " is-selected" : ""
                }`}
                onClick={() => setMoveCollectionId(collection.collectionId)}
              >
                <span
                  className="project-library-color-dot"
                  style={{
                    background: collection.color || "var(--text-tertiary)",
                  }}
                />
                <span
                  className="project-library-collection-option-name"
                  title={collection.name}
                >
                  {collection.name}
                </span>
                {selected ? <Check size={14} /> : null}
              </button>
            );
          })}
        </div>
      </Modal>
    </div>
  );
}
