import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FolderInput,
  Pin,
  PinOff,
  Plus,
  Server,
  Settings2,
} from "lucide-react";

import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryRecord,
} from "../../../../../preload";
import { useI18n } from "../../../../i18n";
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
import { CustomSelect } from "../../../common/CustomSelect";
import { Tooltip } from "../../../common/Tooltip";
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
  onManageProjects?: () => void;
  onEditSshConnection?: (directory: WorkspaceDirectoryRecord) => void;
  onMoveToCollection: (
    directoryId: string,
    collectionId: string | null,
  ) => void | Promise<void>;
  onArchiveProject: (directoryId: string) => void | Promise<void>;
  onRestoreProject: (directoryId: string) => void | Promise<void>;
  isLibraryView?: boolean;
};

type MenuState = {
  directoryId: string;
  x: number;
  y: number;
};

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
  onManageProjects,
  onEditSshConnection,
  onMoveToCollection,
  onArchiveProject,
  onRestoreProject,
  isLibraryView,
}: WorkingSetSectionProps): React.JSX.Element {
  const { t } = useI18n();
  const { archivedProjectIds, pinnedProjectIds, spaceFilter } =
    useProjectWorkspaceStore();
  const [menu, setMenu] = useState<MenuState | null>(null);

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
          <span
            aria-hidden="true"
            className="ws-color-dot"
            style={{ background: collection.color }}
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

    push(activeDirectory ?? undefined);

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

  const menuItems: ContextMenuItem[] = [];
  if (menu) {
    const { directoryId } = menu;
    const directory = directoryById.get(directoryId);
    if (directory) {
      const pinned = isProjectPinned(directoryId);
      const archived = isProjectArchived(directoryId);
      const currentCollection =
        collectionByDirectoryId.get(directoryId) ?? null;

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

      if (directory.kind === "ssh" && onEditSshConnection) {
        menuItems.push({
          id: "edit-connection",
          label: t("sidebar.directoryActionEditConnection", {
            defaultValue: "Edit connection",
          }),
          icon: <Server size={13} />,
          onClick: () => {
            onEditSshConnection(directory);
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
            renderOption={renderSpaceOption}
          />
        </div>
        <Tooltip content={t("sidebar.addProject")} placement="top">
          <button
            type="button"
            className="ws-icon-btn"
            onClick={onAddProject}
            title={t("sidebar.addProject")}
            aria-label={t("sidebar.addProject")}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </Tooltip>
        {onManageProjects ? (
          <Tooltip
            content={t("sidebar.openProjectGrid", {
              defaultValue: "Project grid",
            })}
            placement="top"
          >
            <button
              type="button"
              className="ws-icon-btn"
              onClick={onManageProjects}
              title={t("sidebar.openProjectGrid", {
                defaultValue: "Project grid",
              })}
              aria-label={t("sidebar.openProjectGrid", {
                defaultValue: "Project grid",
              })}
            >
              <Settings2 size={14} aria-hidden="true" />
            </button>
          </Tooltip>
        ) : null}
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
            const isActive =
              !isLibraryView && activeDirectory?.directoryId === directoryId;

            return (
              <div
                key={directoryId}
                role="button"
                tabIndex={0}
                className={`ws-project-row${isActive ? " is-active" : ""}`}
                onClick={() => openCurrent(directoryId)}
                onKeyDown={(event) => {
                  if (event.target !== event.currentTarget) {
                    return;
                  }
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    openCurrent(directoryId);
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({
                    directoryId,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
              >
                <span
                  aria-hidden="true"
                  className="ws-project-dot"
                  style={
                    collection ? { background: collection.color } : undefined
                  }
                />
                <span className="ws-project-name" title={directory.name}>
                  {directory.name}
                </span>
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
                      title={t("sidebar.projectMenuOpenNewTab")}
                      aria-label={t("sidebar.projectMenuOpenNewTab")}
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                    </button>
                  </Tooltip>
                </span>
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
    </div>
  );
}
