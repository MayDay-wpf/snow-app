import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Check,
  CircleAlert,
  ExternalLink,
  Folder,
  FolderInput,
  FolderOpen,
  HardDrive,
  LayoutGrid,
  List,
  Loader2,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Server,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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
import { CustomSelect } from "../common/CustomSelect";
import { Modal } from "../common/Modal";
import { Tooltip } from "../common/Tooltip";
import type { MainContentView } from "../mainContent/types";
import { useCrossProjectNotifications } from "../sidebar/mainSidebar/useCrossProjectNotifications";
import { ProjectTagDialog } from "./ProjectTagDialog";
import {
  buildCollectionByProject,
  buildNotificationStats,
  formatProjectTimestamp,
  MAX_VISIBLE_PROJECT_TAGS,
  resolveProjectUpdatedAtMs,
  type ProjectLibraryItem,
} from "./projectLibraryUtils";
import "./projectLibrary.css";

type ProjectLibraryViewMode = "grid" | "list";

type ProjectStatusFilter = "all" | "active" | "working-set" | "archived";

type MoveTarget =
  | { kind: "single"; directoryId: string; name: string }
  | { kind: "batch"; directoryIds: string[] };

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
  const [statusFilter, setStatusFilter] = useState<ProjectStatusFilter>("all");
  const [viewMode, setViewMode] = useState<ProjectLibraryViewMode>("grid");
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
      { value: "all", label: t("projectLibrary.statusAll") },
      { value: "active", label: t("projectLibrary.statusActive") },
      { value: "working-set", label: t("projectLibrary.statusWorkingSet") },
      { value: "archived", label: t("projectLibrary.statusArchived") },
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
      const archived = workspace.archivedProjectIds.includes(directoryId);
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
      if (
        statusFilter === "active" &&
        (archived || !(directory.isActive || runningCount > 0))
      ) {
        continue;
      }
      if (
        statusFilter === "working-set" &&
        (archived || !(pinned || runningCount > 0 || directory.isActive))
      ) {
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

  const selectedDirectories = useMemo(
    () =>
      catalog.directories.filter((directory) =>
        selectedIds.has(directory.directoryId),
      ),
    [catalog.directories, selectedIds],
  );

  const selectedCount = selectedDirectories.length;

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
    directory: WorkspaceDirectoryRecord,
  ): void => {
    if (event.defaultPrevented) {
      return;
    }
    openDirectory(
      directory,
      event.metaKey || event.ctrlKey ? "new-tab" : "current",
    );
  };

  const handleCardKeyDown = (
    event: KeyboardEvent<HTMLElement>,
    directory: WorkspaceDirectoryRecord,
  ): void => {
    if (event.key !== "Enter" && event.key !== " ") {
      return;
    }
    if (event.target !== event.currentTarget) {
      return;
    }
    event.preventDefault();
    openDirectory(
      directory,
      event.metaKey || event.ctrlKey ? "new-tab" : "current",
    );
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
        className={`project-library-icon-btn${
          options?.danger ? " project-library-icon-btn-danger" : ""
        }`}
        title={label}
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

  const renderActions = (item: ProjectLibraryItem): React.JSX.Element => (
    <div
      className="project-library-actions"
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {renderAction(t("projectLibrary.open"), <FolderOpen size={14} />, () =>
        openDirectory(item.directory, "current"),
      )}
      {renderAction(
        t("projectLibrary.openNewTab"),
        <ExternalLink size={14} />,
        () => openDirectory(item.directory, "new-tab"),
      )}
      {renderAction(
        item.pinned ? t("projectLibrary.unpin") : t("projectLibrary.pin"),
        item.pinned ? <PinOff size={14} /> : <Pin size={14} />,
        () => togglePin(item),
      )}
      {renderAction(
        item.archived
          ? t("projectLibrary.restore")
          : t("projectLibrary.archive"),
        item.archived ? <ArchiveRestore size={14} /> : <Archive size={14} />,
        () => toggleArchive(item),
      )}
      {renderAction(t("projectLibrary.editTags"), <Tag size={14} />, () =>
        setTagTarget(item.directory),
      )}
      {renderAction(
        t("projectLibrary.moveToCollection"),
        <FolderInput size={14} />,
        () => openMoveDialog(item),
      )}
      {renderAction(
        t("projectLibrary.delete"),
        <Trash2 size={14} />,
        () => setPendingDelete(item.directory),
        { danger: true },
      )}
    </div>
  );

  const renderBadges = (item: ProjectLibraryItem): React.JSX.Element | null => {
    if (!item.pinned && !item.archived) {
      return null;
    }
    return (
      <span className="project-library-badges">
        {item.pinned ? (
          <span className="project-library-badge is-pinned">
            <Pin size={10} />
            <span>{t("projectLibrary.pinned")}</span>
          </span>
        ) : null}
        {item.archived ? (
          <span className="project-library-badge is-archived">
            <Archive size={10} />
            <span>{t("projectLibrary.archived")}</span>
          </span>
        ) : null}
      </span>
    );
  };

  const renderKind = (
    directory: WorkspaceDirectoryRecord,
  ): React.JSX.Element => {
    const remote = directory.kind === "ssh";
    const label = remote ? t("projectLibrary.ssh") : t("projectLibrary.local");
    return (
      <span
        className={`project-library-kind${remote ? " is-ssh" : ""}`}
        title={label}
      >
        {remote ? <Server size={11} /> : <HardDrive size={11} />}
        <span>{label}</span>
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

  const renderTags = (tags: string[], limit: number): React.JSX.Element => {
    if (tags.length === 0) {
      return <span className="project-library-tag-empty">-</span>;
    }
    const visible = tags.slice(0, limit);
    const hiddenCount = tags.length - visible.length;
    return (
      <span className="project-library-tags" title={tags.join(", ")}>
        {visible.map((tag) => (
          <span key={tag} className="project-library-tag" title={tag}>
            {tag}
          </span>
        ))}
        {hiddenCount > 0 ? (
          <span className="project-library-tag is-more">{`+${hiddenCount}`}</span>
        ) : null}
      </span>
    );
  };

  const renderMeta = (item: ProjectLibraryItem): React.JSX.Element => (
    <div className="project-library-card-meta">
      <span className="project-library-meta-item">
        <span className="project-library-meta-label">
          {t("projectLibrary.lastActive")}
        </span>
        <span>{formatProjectTimestamp(item.updatedAtMs, dateFormatter)}</span>
      </span>
      <span className="project-library-meta-item">
        <span className="project-library-meta-label">
          {t("projectLibrary.activeSessions")}
        </span>
        <span>{item.runningCount}</span>
        {item.hasAttention ? (
          <span
            className="project-library-attention"
            title={t("projectLibrary.activeSessions")}
            aria-label={t("projectLibrary.activeSessions")}
          >
            <CircleAlert size={13} />
          </span>
        ) : null}
      </span>
    </div>
  );

  const renderCheckbox = (item: ProjectLibraryItem): React.JSX.Element => (
    <input
      className="project-library-checkbox"
      type="checkbox"
      checked={selectedIds.has(item.projectId)}
      aria-label={t("projectLibrary.select")}
      onChange={() => toggleSelection(item.projectId)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    />
  );

  const renderCard = (item: ProjectLibraryItem): React.JSX.Element => {
    const selected = selectedIds.has(item.projectId);
    const className = [
      "project-library-card",
      selected ? "is-selected" : "",
      item.archived ? "is-archived" : "",
      item.directory.isActive ? "is-current" : "",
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
        onClick={(event) => handleCardClick(event, item.directory)}
        onKeyDown={(event) => handleCardKeyDown(event, item.directory)}
      >
        <div className="project-library-card-head">
          {renderCheckbox(item)}
          <div className="project-library-card-title">
            <span className="project-library-card-name" title={item.name}>
              {item.name}
            </span>
            {renderBadges(item)}
          </div>
          {renderKind(item.directory)}
        </div>
        <div
          className="project-library-card-path"
          title={item.path || undefined}
        >
          <Folder size={12} />
          <span>{item.path || "-"}</span>
        </div>
        <div className="project-library-card-info">
          {renderCollection(item.collection)}
          {renderTags(item.tags, MAX_VISIBLE_PROJECT_TAGS)}
        </div>
        {renderMeta(item)}
        {renderActions(item)}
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
        onClick={(event) => handleCardClick(event, item.directory)}
        onKeyDown={(event) => handleCardKeyDown(event, item.directory)}
      >
        {renderCheckbox(item)}
        <div className="project-library-row-name">
          <span className="project-library-row-title" title={item.name}>
            {item.name}
          </span>
          {renderBadges(item)}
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
        <div className="project-library-row-tags">
          {renderTags(item.tags, MAX_VISIBLE_PROJECT_TAGS)}
        </div>
        <div className="project-library-row-time">
          {formatProjectTimestamp(item.updatedAtMs, dateFormatter)}
        </div>
        <div className="project-library-row-sessions">
          <span>{item.runningCount}</span>
          {item.hasAttention ? (
            <span
              className="project-library-attention"
              title={t("projectLibrary.activeSessions")}
              aria-label={t("projectLibrary.activeSessions")}
            >
              <CircleAlert size={13} />
            </span>
          ) : null}
        </div>
        {renderActions(item)}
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

  const isMoveBatch = moveTarget?.kind === "batch";
  const moveConfirmDisabled =
    isMutating || (isMoveBatch && moveCollectionId === "");

  return (
    <div className="project-library-page">
      <header className="project-library-header">
        <div className="project-library-header-top">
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
          <div className="project-library-header-actions">
            <span className="project-library-count">
              {t("projectLibrary.count", { values: { count: items.length } })}
            </span>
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
                  title={t("projectLibrary.viewGrid")}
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
                  title={t("projectLibrary.viewList")}
                  aria-label={t("projectLibrary.viewList")}
                  aria-pressed={viewMode === "list"}
                  onClick={() => setViewMode("list")}
                >
                  <List size={14} />
                </button>
              </Tooltip>
            </div>
          </div>
        </div>
        <div className="project-library-heading">
          <h1>{t("projectLibrary.title")}</h1>
          <p>{t("projectLibrary.subtitle")}</p>
        </div>
      </header>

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
              title={t("common.clear", { defaultValue: "Clear" })}
              aria-label={t("common.clear", { defaultValue: "Clear" })}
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
        </div>
      </div>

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
        ) : (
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
              <span className="project-library-col-tags">
                {t("projectLibrary.filterTag")}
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
              className="project-library-btn"
              onClick={() => setMoveTarget(null)}
              disabled={isMutating}
            >
              {t("common.cancel")}
            </button>
            <button
              type="button"
              className="project-library-btn project-library-btn-primary"
              onClick={confirmMove}
              disabled={moveConfirmDisabled}
            >
              {isMutating ? <Loader2 className="spin" size={13} /> : null}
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
