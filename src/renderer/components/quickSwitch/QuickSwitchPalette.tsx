import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Archive,
  CircleAlert,
  CornerDownLeft,
  Folder,
  LayoutGrid,
  Loader2,
  Pin,
  Plus,
  Search,
  Settings,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";

import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryRecord,
} from "../../../preload";
import { useI18n } from "../../i18n";
import { isMacOS, keyToDisplay } from "../../utils/shortcutUtils";
import {
  closeQuickSwitch,
  useQuickSwitchOpen,
  useQuickSwitchPreferNewTab,
} from "../../workspace/quickSwitchStore";
import { useWorkspaceCatalog } from "../../workspace/workspaceCatalog";
import {
  scoreProjectMatch,
  sortProjectsByFrecency,
} from "../../workspace/projectMatch";
import { useProjectWorkspaceStore } from "../../workspace/projectWorkspaceStore";
import { workspaceCommands } from "../../workspace/workspaceCommands";
import { useCrossProjectNotifications } from "../sidebar/mainSidebar/useCrossProjectNotifications";
import type { MainContentView } from "../mainContent/types";
import "./quickSwitch.css";

const COLLECTION_FILTER_PREFIX = "collection:";

type QuickSwitchPaletteProps = {
  activeDirectory: WorkspaceDirectoryRecord | null;
  onSelectView: (view: MainContentView) => void;
};

type QuickSwitchStatus = "attention" | "streaming" | "completed" | "idle";

type QuickSwitchProject = {
  directory: WorkspaceDirectoryRecord;
  projectId: string;
  name: string;
  path: string;
  tags: string[];
  updatedAtMs: number;
  archived: boolean;
  pinned: boolean;
  collection: ProjectCollectionRecord | null;
  status: QuickSwitchStatus;
  frecencyCount: number;
};

type QuickSwitchCommand = {
  id: string;
  label: string;
  icon: LucideIcon;
  run: () => void;
};

type QuickSwitchEntry =
  | { kind: "project"; project: QuickSwitchProject }
  | { kind: "command"; command: QuickSwitchCommand };

type QuickSwitchFilterOption = {
  id: string;
  label: string;
  color?: string;
};

export function QuickSwitchPalette({
  activeDirectory,
  onSelectView,
}: QuickSwitchPaletteProps): React.JSX.Element | null {
  const open = useQuickSwitchOpen();

  if (!open) {
    return null;
  }

  return (
    <QuickSwitchPalettePanel
      activeDirectory={activeDirectory}
      onSelectView={onSelectView}
    />
  );
}

function QuickSwitchPalettePanel({
  activeDirectory,
  onSelectView,
}: QuickSwitchPaletteProps): React.JSX.Element {
  const { t } = useI18n();
  const defaultNewTab = useQuickSwitchPreferNewTab();
  const catalog = useWorkspaceCatalog();
  const workspace = useProjectWorkspaceStore();
  const notifications = useCrossProjectNotifications(
    activeDirectory?.directoryId ?? "",
    { includeActiveDirectory: true },
  );

  const [query, setQuery] = useState("");
  const [filterId, setFilterId] = useState("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listboxId = useId();

  useEffect(() => {
    setQuery("");
    setSelectedIndex(0);
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => {
      cancelAnimationFrame(frame);
    };
  }, []);

  const statusByProject = useMemo(() => {
    const statusRank: Record<QuickSwitchStatus, number> = {
      idle: 0,
      completed: 1,
      streaming: 2,
      attention: 3,
    };
    const map = new Map<string, QuickSwitchStatus>();
    for (const group of notifications.allGroups) {
      for (const notification of group.notifications) {
        const status: QuickSwitchStatus = notification.isAttentionRequired
          ? "attention"
          : notification.isStreaming
            ? "streaming"
            : notification.isCompleted
              ? "completed"
              : "idle";
        const current = map.get(group.directoryId) ?? "idle";
        if (statusRank[status] > statusRank[current]) {
          map.set(group.directoryId, status);
        }
      }
    }
    return map;
  }, [notifications.allGroups]);

  const runningProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of notifications.allGroups) {
      if (
        group.notifications.some(
          (notification) =>
            notification.isStreaming || notification.isAttentionRequired,
        )
      ) {
        ids.add(group.directoryId);
      }
    }
    return ids;
  }, [notifications.allGroups]);

  const openProjectIds = useMemo(() => {
    return new Set(workspace.tabs.map((tab) => tab.projectId));
  }, [workspace.tabs]);

  const collectionByProject = useMemo(() => {
    const map = new Map<string, ProjectCollectionRecord>();
    for (const collection of catalog.collections) {
      for (const directoryId of collection.memberDirectoryIds) {
        if (!map.has(directoryId)) {
          map.set(directoryId, collection);
        }
      }
    }
    return map;
  }, [catalog.collections]);

  const filterOptions = useMemo<QuickSwitchFilterOption[]>(() => {
    const options: QuickSwitchFilterOption[] = [
      { id: "all", label: t("quickSwitch.all") },
      { id: "active", label: t("quickSwitch.active") },
    ];
    for (const collection of catalog.collections) {
      options.push({
        id: `${COLLECTION_FILTER_PREFIX}${collection.collectionId}`,
        label: collection.name,
        color: collection.color,
      });
    }
    options.push({ id: "archived", label: t("quickSwitch.archived") });
    return options;
  }, [catalog.collections, t]);

  useEffect(() => {
    if (!filterId.startsWith(COLLECTION_FILTER_PREFIX)) {
      return;
    }
    const collectionId = filterId.slice(COLLECTION_FILTER_PREFIX.length);
    if (
      !catalog.collections.some(
        (collection) => collection.collectionId === collectionId,
      )
    ) {
      setFilterId("all");
    }
  }, [catalog.collections, filterId]);

  const trimmedQuery = query.trim();
  const tagMode = trimmedQuery.startsWith("#");
  const tagText = tagMode ? trimmedQuery.slice(1).trim() : "";
  const effectiveQuery = tagMode ? tagText : trimmedQuery;

  const projects = useMemo<QuickSwitchProject[]>(() => {
    return catalog.directories.map((directory) => {
      const projectId = directory.directoryId;
      const parsedUpdatedAt = Date.parse(directory.updatedAt);
      const lastAt = workspace.frecency[projectId]?.lastAt ?? 0;
      return {
        directory,
        projectId,
        name: directory.name || directory.path || projectId,
        path: directory.path || directory.lastKnownPath || "",
        tags: workspace.tagsByProject[projectId] ?? [],
        updatedAtMs: Number.isFinite(parsedUpdatedAt)
          ? parsedUpdatedAt
          : lastAt,
        archived: workspace.archivedProjectIds.includes(projectId),
        pinned: workspace.pinnedProjectIds.includes(projectId),
        collection: collectionByProject.get(projectId) ?? null,
        status: statusByProject.get(projectId) ?? "idle",
        frecencyCount: workspace.frecency[projectId]?.count ?? 0,
      };
    });
  }, [
    catalog.directories,
    workspace.frecency,
    workspace.tagsByProject,
    workspace.archivedProjectIds,
    workspace.pinnedProjectIds,
    collectionByProject,
    statusByProject,
  ]);

  const activeCollection = useMemo(() => {
    if (!filterId.startsWith(COLLECTION_FILTER_PREFIX)) {
      return null;
    }
    const collectionId = filterId.slice(COLLECTION_FILTER_PREFIX.length);
    return (
      catalog.collections.find(
        (collection) => collection.collectionId === collectionId,
      ) ?? null
    );
  }, [catalog.collections, filterId]);

  const visibleProjects = useMemo<QuickSwitchProject[]>(() => {
    const normalizedTag = tagText.toLowerCase();
    const filtered = projects.filter((project) => {
      if (filterId === "active") {
        if (
          project.archived ||
          (!project.directory.isActive &&
            !runningProjectIds.has(project.projectId))
        ) {
          return false;
        }
      } else if (filterId === "archived") {
        if (!project.archived) {
          return false;
        }
      } else if (filterId.startsWith(COLLECTION_FILTER_PREFIX)) {
        if (
          !activeCollection ||
          !activeCollection.memberDirectoryIds.includes(project.projectId)
        ) {
          return false;
        }
      }
      if (tagMode && normalizedTag) {
        const matchesTag = project.tags.some((tag) =>
          tag.toLowerCase().includes(normalizedTag),
        );
        if (!matchesTag) {
          return false;
        }
      }
      if (effectiveQuery && scoreProjectMatch(project, effectiveQuery) <= 0) {
        return false;
      }
      return true;
    });
    return sortProjectsByFrecency(filtered, {
      query: effectiveQuery,
      frecency: workspace.frecency,
      now: Date.now(),
    });
  }, [
    projects,
    filterId,
    activeCollection,
    runningProjectIds,
    tagMode,
    tagText,
    effectiveQuery,
    workspace.frecency,
  ]);

  const commands = useMemo<QuickSwitchCommand[]>(() => {
    return [
      {
        id: "open-project-library",
        label: t("quickSwitch.commandLibrary"),
        icon: LayoutGrid,
        run: () => {
          onSelectView("project-library");
          closeQuickSwitch();
        },
      },
      {
        id: "new-chat",
        label: t("quickSwitch.commandNewChat"),
        icon: Plus,
        run: () => {
          if (activeDirectory) {
            workspaceCommands.newTab();
          } else {
            onSelectView("project-library");
          }
          closeQuickSwitch();
        },
      },
      {
        id: "open-settings",
        label: t("quickSwitch.commandSettings"),
        icon: Settings,
        run: () => {
          onSelectView("general-settings");
          closeQuickSwitch();
        },
      },
    ];
  }, [activeDirectory, onSelectView, t]);

  const entries = useMemo<QuickSwitchEntry[]>(() => {
    return [
      ...visibleProjects.map((project) => ({
        kind: "project" as const,
        project,
      })),
      ...commands.map((command) => ({
        kind: "command" as const,
        command,
      })),
    ];
  }, [visibleProjects, commands]);

  const selectedEntry = entries[selectedIndex] ?? null;
  const selectedOptionId = selectedEntry
    ? `${listboxId}-option-${selectedIndex}`
    : undefined;

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, filterId]);

  useEffect(() => {
    if (selectedIndex <= entries.length - 1) {
      return;
    }
    setSelectedIndex(Math.max(0, entries.length - 1));
  }, [entries.length, selectedIndex]);

  useEffect(() => {
    const list = listRef.current;
    if (!list) {
      return;
    }
    const selected = list.querySelector<HTMLElement>(
      `[data-quick-switch-index="${selectedIndex}"]`,
    );
    selected?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex, entries.length]);

  const activateEntry = (entry: QuickSwitchEntry, newTab: boolean): void => {
    if (entry.kind === "project") {
      workspaceCommands.openProject({
        directoryId: entry.project.projectId,
        mode: newTab ? "new-tab" : "current",
      });
      closeQuickSwitch();
      return;
    }
    entry.command.run();
  };

  const moveSelection = (delta: number): void => {
    if (entries.length === 0) {
      return;
    }
    setSelectedIndex((current) => {
      return (current + delta + entries.length) % entries.length;
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      closeQuickSwitch();
      return;
    }
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelection(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelection(-1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!selectedEntry) {
        return;
      }
      const newTab =
        defaultNewTab || (isMacOS() ? event.metaKey : event.ctrlKey);
      activateEntry(selectedEntry, newTab);
    }
  };

  const handleEntryClick = (
    entry: QuickSwitchEntry,
    event: React.MouseEvent<HTMLButtonElement>,
  ): void => {
    const newTab = defaultNewTab || (isMacOS() ? event.metaKey : event.ctrlKey);
    activateEntry(entry, newTab);
  };

  const handleOverlayClick = (
    event: React.MouseEvent<HTMLDivElement>,
  ): void => {
    if (event.target !== event.currentTarget) {
      return;
    }
    closeQuickSwitch();
  };

  const handleFilterClick = (nextFilterId: string): void => {
    setFilterId(nextFilterId);
    setSelectedIndex(0);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
  };

  const showLoading = catalog.isLoading && catalog.directories.length === 0;
  const showError =
    !showLoading && Boolean(catalog.error) && catalog.directories.length === 0;

  const panel = (
    <div className="quick-switch-overlay" onClick={handleOverlayClick}>
      <div
        className="quick-switch-panel"
        role="dialog"
        aria-modal="true"
        aria-label={t("quickSwitch.title")}
        data-esc-panel
        data-local-shortcuts
        onKeyDown={handleKeyDown}
      >
        <div className="quick-switch-search">
          <Search
            size={16}
            strokeWidth={1.8}
            className="quick-switch-search-icon"
            aria-hidden="true"
          />
          <input
            ref={inputRef}
            className="quick-switch-input"
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
            }}
            placeholder={t("quickSwitch.placeholder")}
            aria-label={t("quickSwitch.placeholder")}
            role="combobox"
            aria-haspopup="listbox"
            aria-expanded
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={selectedOptionId}
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="icon-btn ghost quick-switch-close"
            aria-label={t("quickSwitch.hintClose")}
            title={t("quickSwitch.hintClose")}
            onClick={closeQuickSwitch}
          >
            <X size={16} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
        <div className="quick-switch-filters">
          <div
            className="segmented-tabs"
            role="tablist"
            aria-label={t("quickSwitch.title")}
          >
            {filterOptions.map((option) => {
              const selected = option.id === filterId;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`segmented-tab${selected ? " active" : ""}`}
                  onClick={() => {
                    handleFilterClick(option.id);
                  }}
                >
                  {option.id.startsWith(COLLECTION_FILTER_PREFIX) ? (
                    <span
                      className="quick-switch-filter-dot"
                      style={{
                        background: option.color || "var(--text-muted)",
                      }}
                      aria-hidden="true"
                    />
                  ) : null}
                  <span className="quick-switch-filter-label">
                    {option.label}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        <div
          className="quick-switch-list"
          ref={listRef}
          id={listboxId}
          role="listbox"
          aria-label={t("quickSwitch.title")}
        >
          <div className="quick-switch-group-title" role="presentation">
            <Folder size={12} strokeWidth={2} aria-hidden="true" />
            <span>{t("quickSwitch.groupProjects")}</span>
          </div>
          {showLoading ? (
            <div className="quick-switch-status">
              <Loader2
                size={16}
                strokeWidth={1.8}
                className="quick-switch-spinner"
                aria-hidden="true"
              />
            </div>
          ) : showError ? (
            <div className="quick-switch-status quick-switch-status-error">
              <CircleAlert size={16} strokeWidth={1.8} aria-hidden="true" />
              <span>{catalog.error}</span>
            </div>
          ) : visibleProjects.length === 0 ? (
            <div className="quick-switch-empty">
              <Search size={18} strokeWidth={1.6} aria-hidden="true" />
              <span>{t("quickSwitch.empty")}</span>
            </div>
          ) : (
            visibleProjects.map((project, index) => {
              const selected = index === selectedIndex;
              const dotStyle =
                project.status === "idle"
                  ? {
                      background:
                        project.collection?.color || "var(--text-muted)",
                    }
                  : undefined;
              return (
                <button
                  key={project.projectId}
                  id={`${listboxId}-option-${index}`}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-quick-switch-index={index}
                  className={`quick-switch-row${
                    selected ? " quick-switch-row-selected" : ""
                  }${project.archived ? " quick-switch-row-archived" : ""}`}
                  onMouseEnter={() => {
                    setSelectedIndex(index);
                  }}
                  onClick={(event) => {
                    handleEntryClick({ kind: "project", project }, event);
                  }}
                >
                  <span
                    className={`quick-switch-dot quick-switch-dot-${project.status}`}
                    style={dotStyle}
                    aria-hidden="true"
                  />
                  <span className="quick-switch-row-main">
                    <span className="quick-switch-row-title">
                      <span
                        className="quick-switch-row-name"
                        title={project.name}
                      >
                        {project.name}
                      </span>
                      {project.pinned ? (
                        <span
                          className="quick-switch-row-icon"
                          title="Pin"
                          aria-label="Pin"
                        >
                          <Pin size={12} strokeWidth={1.9} aria-hidden="true" />
                        </span>
                      ) : null}
                      {project.archived ? (
                        <span
                          className="quick-switch-row-icon"
                          title={t("quickSwitch.archived")}
                          aria-label={t("quickSwitch.archived")}
                        >
                          <Archive
                            size={12}
                            strokeWidth={1.9}
                            aria-hidden="true"
                          />
                        </span>
                      ) : null}
                    </span>
                    <span className="quick-switch-row-sub">
                      {project.path ? (
                        <span
                          className="quick-switch-row-path"
                          title={project.path}
                        >
                          {project.path}
                        </span>
                      ) : null}
                      {project.collection ? (
                        <span
                          className="quick-switch-row-collection"
                          title={project.collection.name}
                        >
                          <span
                            className="quick-switch-collection-dot"
                            style={{
                              background:
                                project.collection.color || "var(--text-muted)",
                            }}
                            aria-hidden="true"
                          />
                          <span className="quick-switch-row-collection-name">
                            {project.collection.name}
                          </span>
                        </span>
                      ) : null}
                      {project.tags.slice(0, 2).map((tag) => (
                        <span
                          key={tag}
                          className="quick-switch-tag"
                          title={tag}
                        >
                          {tag}
                        </span>
                      ))}
                    </span>
                  </span>
                  {openProjectIds.has(project.projectId) ? (
                    <span className="quick-switch-open-badge">
                      {t("quickSwitch.opened", { defaultValue: "Open" })}
                    </span>
                  ) : null}
                  {project.frecencyCount > 0 ? (
                    <span
                      className="quick-switch-row-meta"
                      title={t("quickSwitch.recent")}
                    >
                      {project.frecencyCount}×
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
          <div className="quick-switch-group-title" role="presentation">
            <span>{t("quickSwitch.groupCommands")}</span>
          </div>
          {commands.map((command, commandIndex) => {
            const index = visibleProjects.length + commandIndex;
            const selected = index === selectedIndex;
            const CommandIcon = command.icon;
            return (
              <button
                key={command.id}
                id={`${listboxId}-option-${index}`}
                type="button"
                role="option"
                aria-selected={selected}
                data-quick-switch-index={index}
                className={`quick-switch-row quick-switch-row-command${
                  selected ? " quick-switch-row-selected" : ""
                }`}
                onMouseEnter={() => {
                  setSelectedIndex(index);
                }}
                onClick={(event) => {
                  handleEntryClick({ kind: "command", command }, event);
                }}
              >
                <span className="quick-switch-command-icon" aria-hidden="true">
                  <CommandIcon size={15} strokeWidth={1.8} />
                </span>
                <span className="quick-switch-row-main">
                  <span className="quick-switch-row-name">{command.label}</span>
                </span>
                {selected ? (
                  <CornerDownLeft
                    size={13}
                    strokeWidth={1.8}
                    className="quick-switch-row-hint"
                    aria-hidden="true"
                  />
                ) : null}
              </button>
            );
          })}
        </div>
        <div className="quick-switch-footer">
          <div className="quick-switch-hints">
            <span className="quick-switch-hint">
              <kbd className="quick-switch-keycap">{keyToDisplay("up")}</kbd>
              <kbd className="quick-switch-keycap">{keyToDisplay("down")}</kbd>
              {t("quickSwitch.hintNavigate")}
            </span>
            <span className="quick-switch-hint">
              <kbd className="quick-switch-keycap">{keyToDisplay("enter")}</kbd>
              {t("quickSwitch.hintOpen")}
            </span>
            <span className="quick-switch-hint quick-switch-hint-newtab">
              <kbd className="quick-switch-keycap">
                {isMacOS() ? "Cmd" : "Ctrl"}+{keyToDisplay("enter")}
              </kbd>
              {t("quickSwitch.hintOpenNewTab")}
            </span>
          </div>
          <div className="quick-switch-frecency-hint">
            {t("quickSwitch.frecencyHint")}
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") {
    return panel;
  }

  return createPortal(panel, document.body);
}
