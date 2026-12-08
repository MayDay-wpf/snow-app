import { Plus, X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useI18n } from "../../i18n";
import { resolveProjectTabLabel } from "../../workspace/projectTabLabel";
import { useProjectWorkspaceStore } from "../../workspace/projectWorkspaceStore";
import { openQuickSwitch } from "../../workspace/quickSwitchStore";
import { workspaceCommands } from "../../workspace/workspaceCommands";
import {
  findCollectionForProject,
  useWorkspaceCatalog,
} from "../../workspace/workspaceCatalog";
import { Tooltip } from "../common/Tooltip";
import { useChatConversationContext } from "../mainContent/chatMessages";
import { useCrossProjectNotifications } from "../sidebar/mainSidebar/useCrossProjectNotifications";

import { useProjectTabDrag } from "./useProjectTabDrag";

import "./projectTabs.css";

type TabStatusKind = "attention" | "running" | "completed" | "idle";

type TabStatus = {
  kind: TabStatusKind;
  label: string;
};

export function ProjectTabsBar(): React.JSX.Element {
  const { t } = useI18n();
  const { tabs, activeTabId } = useProjectWorkspaceStore();
  const tabOrderKey = useMemo(
    () => tabs.map((tab) => tab.tabId).join("|"),
    [tabs],
  );
  const { scrollRef, draggingTabId, getTabDragProps } =
    useProjectTabDrag(tabOrderKey);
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
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    const preventScrollChaining = (event: WheelEvent): void => {
      if (node.scrollWidth <= node.clientWidth) {
        return;
      }
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
        return;
      }
      event.preventDefault();
    };
    node.addEventListener("wheel", preventScrollChaining, { passive: false });
    return () => {
      node.removeEventListener("wheel", preventScrollChaining);
    };
  }, []);

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    const node = scrollRef.current;
    if (!node) {
      return;
    }
    if (node.scrollWidth <= node.clientWidth) {
      return;
    }
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
      return;
    }
    const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    node.scrollLeft += delta;
  };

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
  const shortcutHint = t("projectTabs.shortcutHint", {
    defaultValue: "Ctrl+1-9 jump · Ctrl+Tab switch · Ctrl+W close",
  });

  return (
    <div
      className="project-tabs-bar"
      role="tablist"
      aria-label={tabsLabel}
      title={shortcutHint}
    >
      <div className="project-tabs-scroll" ref={scrollRef} onWheel={handleWheel}>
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
              title={fullTitle}
              data-project-tab-id={tab.tabId}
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
              onKeyDown={(event) => handleTabKeyDown(event, index)}
            >
              <Tooltip content={status.label} placement="bottom">
                <span
                  className={`project-tabs-dot project-tabs-dot-${status.kind}`}
                  style={dotStyle}
                  aria-hidden="true"
                />
              </Tooltip>
              <span className="project-tabs-label">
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
              <Tooltip content={closeLabel} placement="bottom">
                <button
                  className="project-tabs-close"
                  type="button"
                  aria-label={closeLabel}
                  title={closeLabel}
                  onClick={(event) => {
                    event.stopPropagation();
                    workspaceCommands.closeTab(tab.tabId);
                  }}
                >
                  <X size={12} strokeWidth={2.2} />
                </button>
              </Tooltip>
            </div>
          );
        })}
        <Tooltip content={newTabLabel} placement="bottom">
          <button
            className="project-tabs-icon-btn project-tabs-new-btn"
            type="button"
            aria-label={newTabLabel}
            title={newTabLabel}
            onClick={() => openQuickSwitch({ preferNewTab: true })}
          >
            <Plus size={16} strokeWidth={2} />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
