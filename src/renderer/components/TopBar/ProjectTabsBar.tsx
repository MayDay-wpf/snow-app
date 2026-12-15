import {
  ChevronsLeft,
  ChevronsRight,
  CopyX,
  Plus,
  X,
  XCircle,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useI18n } from "../../i18n";
import { resolveProjectTabLabel } from "../../workspace/projectTabLabel";
import {
  moveProjectTab,
  useProjectWorkspaceStore,
} from "../../workspace/projectWorkspaceStore";
import { openQuickSwitch } from "../../workspace/quickSwitchStore";
import { workspaceCommands } from "../../workspace/workspaceCommands";
import {
  findCollectionForProject,
  useWorkspaceCatalog,
} from "../../workspace/workspaceCatalog";
import { ContextMenu, type ContextMenuItem } from "../common/ContextMenu";
import { Tooltip } from "../common/Tooltip";
import { OverlayScrollbar } from "../common/OverlayScrollbar";
import { useChatConversationContext } from "../mainContent/chatMessages";
import { useCrossProjectNotifications } from "../sidebar/mainSidebar/useCrossProjectNotifications";

import { useTabReorderDrag } from "../common/useTabReorderDrag";

import "./projectTabs.css";

type TabStatusKind = "attention" | "running" | "completed" | "idle";

type TabStatus = {
  kind: TabStatusKind;
  label: string;
};

type TabContextMenuState = {
  tabId: string;
  x: number;
  y: number;
};

export function ProjectTabsBar(): React.JSX.Element {
  const { t } = useI18n();
  const { tabs, activeTabId } = useProjectWorkspaceStore();
  const [tabContextMenu, setTabContextMenu] =
    useState<TabContextMenuState | null>(null);
  const tabOrderKey = useMemo(
    () => tabs.map((tab) => tab.tabId).join("|"),
    [tabs],
  );
  const { scrollRef, draggingTabId, getTabDragProps } = useTabReorderDrag(
    tabOrderKey,
    moveProjectTab,
  );
  const { collections } = useWorkspaceCatalog();
  const {
    streamingConversationIds,
    attentionRequiredConversationIds,
    completedConversationIds,
  } = useChatConversationContext();
  const notifications = useCrossProjectNotifications("", {
    includeActiveDirectory: true,
  });

  const projectStatusByProject = useMemo(() => {
    const rank: Record<TabStatusKind, number> = {
      idle: 0,
      completed: 1,
      running: 2,
      attention: 3,
    };
    const map = new Map<string, TabStatusKind>();
    for (const group of notifications.allGroups) {
      for (const notification of group.notifications) {
        const kind: TabStatusKind = notification.isAttentionRequired
          ? "attention"
          : notification.isStreaming
            ? "running"
            : notification.isCompleted
              ? "completed"
              : "idle";
        const current = map.get(group.directoryId) ?? "idle";
        if (rank[kind] > rank[current]) {
          map.set(group.directoryId, kind);
        }
      }
    }
    return map;
  }, [notifications.allGroups]);

  const projectTabCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const tab of tabs) {
      counts.set(tab.projectId, (counts.get(tab.projectId) ?? 0) + 1);
    }
    return counts;
  }, [tabs]);

  const tabRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!activeTabId) {
      return;
    }
    const node = tabRefs.current.get(activeTabId);
    node?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTabId]);

  const statusForKind = useCallback(
    (kind: TabStatusKind): TabStatus => {
      switch (kind) {
        case "attention":
          return {
            kind,
            label: t("projectTabs.statusAttention", {
              defaultValue: "Waiting for approval",
            }),
          };
        case "running":
          return {
            kind,
            label: t("projectTabs.statusRunning", {
              defaultValue: "Running in background",
            }),
          };
        case "completed":
          return {
            kind,
            label: t("projectTabs.statusCompleted", {
              defaultValue: "Just finished",
            }),
          };
        default:
          return {
            kind: "idle",
            label: t("projectTabs.statusIdle", { defaultValue: "Idle" }),
          };
      }
    },
    [t],
  );

  const resolveStatus = useCallback(
    (tab: { sessionId: string | null; projectId: string }): TabStatus => {
      const projectKind = projectStatusByProject.get(tab.projectId);
      if (projectKind === "attention") {
        return statusForKind("attention");
      }
      const sessionId = tab.sessionId;
      if (sessionId) {
        if (attentionRequiredConversationIds.has(sessionId)) {
          return statusForKind("attention");
        }
        if (streamingConversationIds.has(sessionId)) {
          return statusForKind("running");
        }
        if (completedConversationIds.has(sessionId)) {
          return statusForKind("completed");
        }
      }
      if (projectKind === "running") {
        return statusForKind("running");
      }
      if (projectKind === "completed") {
        return statusForKind("completed");
      }
      return statusForKind("idle");
    },
    [
      attentionRequiredConversationIds,
      completedConversationIds,
      projectStatusByProject,
      statusForKind,
      streamingConversationIds,
    ],
  );

  const setTabRef = useCallback(
    (tabId: string, node: HTMLDivElement | null): void => {
      if (node) {
        tabRefs.current.set(tabId, node);
        return;
      }
      tabRefs.current.delete(tabId);
    },
    [],
  );

  const handleTabKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    index: number,
  ): void => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      const tab = tabs[index];
      if (tab) {
        workspaceCommands.activateTab(tab.tabId);
      }
      return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") {
      return;
    }
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : -1;
    const nextIndex = (index + step + tabs.length) % tabs.length;
    const nextTab = tabs[nextIndex];
    if (!nextTab) {
      return;
    }
    workspaceCommands.activateTab(nextTab.tabId);
    window.requestAnimationFrame(() => {
      tabRefs.current.get(nextTab.tabId)?.focus();
    });
  };

  const newChatLabel = t("projectTabs.newChat", { defaultValue: "New chat" });
  const closeLabel = t("projectTabs.close", { defaultValue: "Close tab" });
  const newTabLabel = t("projectTabs.newTab", {
    defaultValue: "Open project in new tab",
  });
  const tabsLabel = t("projectTabs.label", { defaultValue: "Project tabs" });

  // 右键目标 Tab 的实时索引：Tab 被其它入口关闭后菜单自动收起。
  const contextTabIndex = tabContextMenu
    ? tabs.findIndex((tab) => tab.tabId === tabContextMenu.tabId)
    : -1;
  const contextTabId =
    contextTabIndex >= 0 ? (tabContextMenu?.tabId ?? null) : null;
  const closeContextMenu = useCallback(() => setTabContextMenu(null), []);

  const tabMenuItems: ContextMenuItem[] = [];
  if (contextTabId) {
    const runAndClose = (action: () => void): void => {
      closeContextMenu();
      action();
    };
    tabMenuItems.push({
      id: "project-tab-close",
      label: closeLabel,
      icon: <X size={13} strokeWidth={1.8} />,
      onClick: () =>
        runAndClose(() => workspaceCommands.closeTab(contextTabId)),
    });
    if (tabs.length > 1) {
      tabMenuItems.push({
        id: "project-tab-close-others",
        label: t("projectTabs.closeOthers", {
          defaultValue: "Close other tabs",
        }),
        icon: <CopyX size={13} strokeWidth={1.8} />,
        onClick: () =>
          runAndClose(() =>
            workspaceCommands.closeTabs(contextTabId, "others"),
          ),
      });
    }
    if (contextTabIndex < tabs.length - 1) {
      tabMenuItems.push({
        id: "project-tab-close-right",
        label: t("projectTabs.closeToRight", {
          defaultValue: "Close tabs to the right",
        }),
        icon: <ChevronsRight size={13} strokeWidth={1.8} />,
        onClick: () =>
          runAndClose(() => workspaceCommands.closeTabs(contextTabId, "right")),
      });
    }
    if (contextTabIndex > 0) {
      tabMenuItems.push({
        id: "project-tab-close-left",
        label: t("projectTabs.closeToLeft", {
          defaultValue: "Close tabs to the left",
        }),
        icon: <ChevronsLeft size={13} strokeWidth={1.8} />,
        onClick: () =>
          runAndClose(() => workspaceCommands.closeTabs(contextTabId, "left")),
      });
    }
    if (tabs.length > 1) {
      tabMenuItems.push({
        id: "project-tab-close-all",
        label: t("projectTabs.closeAll", { defaultValue: "Close all tabs" }),
        icon: <XCircle size={13} strokeWidth={1.8} />,
        onClick: () =>
          runAndClose(() => workspaceCommands.closeTabs(contextTabId, "all")),
      });
    }
  }

  return (
    <div className="project-tabs-bar" role="tablist" aria-label={tabsLabel}>
      <OverlayScrollbar
        className="project-tabs-scroll"
        orientation="horizontal"
        ref={scrollRef}
      >
        {tabs.map((tab, index) => {
          const status = resolveStatus(tab);
          const collection = findCollectionForProject(
            collections,
            tab.projectId,
          );
          const idleColor = collection?.color?.trim() || "var(--text-muted)";
          const { projectLabel, sessionLabel, showSession, fullTitle } =
            resolveProjectTabLabel(
              {
                projectName: tab.projectName.trim() || tab.projectId,
                sessionTitle: tab.sessionTitle,
                projectTabCount: projectTabCounts.get(tab.projectId) ?? 1,
              },
              newChatLabel,
            );
          const isActive = tab.tabId === activeTabId;
          const tabClassNames = ["project-tabs-tab"];
          if (isActive) {
            tabClassNames.push("project-tabs-tab-active");
          }
          if (draggingTabId === tab.tabId) {
            tabClassNames.push("project-tabs-tab-dragging");
          }
          const dotStyle =
            status.kind === "idle"
              ? ({
                  "--project-tabs-dot-color": idleColor,
                } as CSSProperties)
              : undefined;
          return (
            <div
              key={tab.tabId}
              ref={(node) => setTabRef(tab.tabId, node)}
              className={tabClassNames.join(" ")}
              role="tab"
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              data-project-tab-id={tab.tabId}
              data-reorder-tab-id={tab.tabId}
              {...getTabDragProps(tab.tabId)}
              onClick={() => workspaceCommands.activateTab(tab.tabId)}
              onMouseDown={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                }
              }}
              onAuxClick={(event) => {
                if (event.button !== 1) {
                  return;
                }
                event.preventDefault();
                workspaceCommands.closeTab(tab.tabId);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setTabContextMenu({
                  tabId: tab.tabId,
                  x: event.clientX,
                  y: event.clientY,
                });
              }}
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              <Tooltip content={status.label} placement="bottom">
                <span
                  className={`project-tabs-dot project-tabs-dot-${status.kind}`}
                  style={dotStyle}
                  aria-hidden="true"
                />
              </Tooltip>
              <span className="project-tabs-label" title={fullTitle}>
                <span className="project-tabs-project">{projectLabel}</span>
                {showSession ? (
                  <>
                    <span className="project-tabs-separator" aria-hidden="true">
                      ·
                    </span>
                    <span className="project-tabs-session">{sessionLabel}</span>
                  </>
                ) : null}
              </span>
              <button
                className="project-tabs-close"
                type="button"
                aria-label={closeLabel}
                onClick={(event) => {
                  event.stopPropagation();
                  workspaceCommands.closeTab(tab.tabId);
                }}
              >
                <X size={12} strokeWidth={2.2} />
              </button>
            </div>
          );
        })}
      </OverlayScrollbar>
      <Tooltip content={newTabLabel} placement="bottom">
        <button
          className="project-tabs-icon-btn project-tabs-new-btn"
          type="button"
          aria-label={newTabLabel}
          onClick={() => openQuickSwitch({ preferNewTab: true })}
        >
          <Plus size={16} strokeWidth={2} />
        </button>
      </Tooltip>
      {contextTabId ? (
        <ContextMenu
          x={tabContextMenu?.x ?? 0}
          y={tabContextMenu?.y ?? 0}
          items={tabMenuItems}
          onClose={closeContextMenu}
          ariaLabel={t("projectTabs.contextMenu", {
            defaultValue: "Project tab actions",
          })}
        />
      ) : null}
    </div>
  );
}
