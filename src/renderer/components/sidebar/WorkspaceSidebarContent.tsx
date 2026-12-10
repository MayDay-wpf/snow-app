import {
  BookOpen,
  CircleHelp,
  Download,
  Keyboard,
  LoaderCircle,
  Search,
  ScrollText,
  Settings,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useI18n } from "../../i18n";
import { pluginStore, usePluginStore } from "../../plugins/pluginStore";
import { hasMarketUpdate, isMarketEntryTooNew } from "../../plugins/market";
import {
  findMarketEntry,
  marketStore,
  useMarketStore,
} from "../../plugins/marketStore";
import { runtimeSnapshot } from "../../plugins/runtimeSnapshot";
import {
  clientScriptStore,
  useClientScriptStore,
} from "../../userscripts/clientScriptStore";
import { useChatConversationContext } from "../mainContent/chatMessages";
import { HelpSkillDisabledDialog } from "../common/HelpSkillDisabledDialog";
import { Tooltip } from "../common/Tooltip";
import { AnimatedNewChatIcon } from "../icons/AnimatedNewChatIcon";
import {
  isHelpSkillDisabled,
  markHelpGuideUsed,
} from "../../constants/helpGuide";
import { shortcutEvents } from "../shortcutEvents";
import { APP_CONTROL_MEMO_CREATED_EVENT } from "../../hooks/useAppControl";
import { useShortcutLabel } from "../../hooks/useShortcutLabel";
import { useKeyboardShortcutsSettings } from "../KeyboardShortcutsProvider";
import { ShortcutHint } from "../ShortcutHint";
import { useScheduledTasks } from "../../hooks/useScheduledTasks";
import { useSshWorkspaceGate } from "../../ssh/sshConnectionStore";
import { getSshConnectionStatusLabel } from "../../ssh/sshConnectionStatus";
import { isFeaturePageView, type FeaturePageView } from "../featurePages";
import { emitNewChatRequested } from "../newChatEvents";
import { SETTINGS_VIEW_IDS } from "./settingsItems";
import { WorkspaceChatsSection } from "./mainSidebar/WorkspaceChatsSection";
import { WorkspaceProjectsSection } from "./mainSidebar/WorkspaceProjectsSection";
import { TeamEntry } from "./mainSidebar/TeamEntry";
import {
  TEAM_ENABLED_CHANGED_EVENT,
  useTeamSummary,
} from "../mainContent/team/useTeamData";
import {
  useCrossProjectNotifications,
  type CrossProjectNotification,
  type CrossProjectNotificationGroup,
} from "./mainSidebar/useCrossProjectNotifications";
import { GlobalSearchModal } from "./GlobalSearchModal";
import { requestGeneralSettingsTab } from "./generalSettingsNavigation";
import { MEMOS_CHANGED_EVENT } from "./memoEvents";
import { OPEN_PROJECT_MEMORY_PANEL_EVENT } from "./projectMemoryNavigation";
import { UpdateDialog, OPEN_UPDATE_DIALOG_EVENT } from "./UpdateDialog";
import { BackupTaskHost } from "./BackupTaskHost";
import { GlobalRunningSection } from "./mainSidebar/workspace/GlobalRunningSection";
import { SidebarToolDock } from "./mainSidebar/workspace/SidebarToolDock";
import { openQuickSwitch } from "../../workspace/quickSwitchStore";
import { workspaceCommands } from "../../workspace/workspaceCommands";
import { isMacOS } from "../../utils/shortcutUtils";
import "./mainSidebar/workspace/sidebarTop.css";
import type { SidebarContentProps } from "./types";
import type {
  ConversationSearchResult,
  UpdateStatus,
  WorkspaceDirectoryRecord,
} from "../../../preload";

const INITIAL_UPDATE_STATUS: UpdateStatus = {
  available: false,
  version: null,
  downloading: false,
  progress: 0,
  downloaded: false,
  error: null,
  releaseNotes: null,
  releaseNotesZh: null,
  releaseNotesZhTw: null,
};

export function WorkspaceSidebarContent({
  activeMainView,
  activeDirectory,
  onActiveDirectoryChange,
  onSelectMainView,
  onSwitchContent,
  onSwitchToExplorer,
  onOpenSshWizard,
  onEditSshConnection,
}: SidebarContentProps): React.JSX.Element {
  const { t } = useI18n();
  const { handleNewChat, prefillComposer, activeConversationId } =
    useChatConversationContext();
  const shortcutLabel = useShortcutLabel("newChat");
  const [isSwitchingDirectory, setIsSwitchingDirectory] = useState(false);
  const [isSearchOpen, setIsSearchOpen] = useState(false);
  const [isUpdateDialogOpen, setIsUpdateDialogOpen] = useState(false);
  const [pendingMemoCount, setPendingMemoCount] = useState(0);
  const [memoryCount, setMemoryCount] = useState(0);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>(
    INITIAL_UPDATE_STATUS,
  );

  const activeDirectoryId = activeDirectory?.directoryId ?? "";
  const sshGate = useSshWorkspaceGate(activeDirectory);
  const sshGateLabel = sshGate.status
    ? getSshConnectionStatusLabel(t, sshGate.status)
    : "";

  const pluginState = usePluginStore();
  const clientScriptState = useClientScriptStore();
  const enabledPluginCount =
    pluginState.plugins.filter((item) => item.enabled).length +
    clientScriptState.scripts.filter((item) => item.enabled).length;

  const marketState = useMarketStore();
  const pluginUpdateCount = useMemo(() => {
    let count = 0;
    const check = (id: string, version: string, kind: "plugin" | "script") => {
      const entry = findMarketEntry(marketState.entries, id, kind);
      if (
        entry &&
        hasMarketUpdate(version, entry.version) &&
        !isMarketEntryTooNew(entry, marketState.appVersion)
      ) {
        count += 1;
      }
    };
    pluginState.plugins.forEach((item) =>
      check(item.pluginId, item.version, "plugin"),
    );
    clientScriptState.scripts.forEach((item) =>
      check(item.scriptId, item.version, "script"),
    );
    return count;
  }, [
    pluginState.plugins,
    clientScriptState.scripts,
    marketState.entries,
    marketState.appVersion,
  ]);

  useEffect(() => {
    void pluginStore.ensureLoaded();
    void clientScriptStore.ensureLoaded();
    void marketStore.ensureLoaded();
  }, []);

  const [teamRefreshKey, setTeamRefreshKey] = useState(0);
  const {
    team: teamInfo,
    enabled: teamEnabled,
    totalCount: teamTotalCount,
  } = useTeamSummary(
    activeDirectory?.directoryId ?? "",
    activeDirectory?.path ?? "",
    teamRefreshKey,
  );

  useEffect(() => {
    const handler = () => setTeamRefreshKey((key) => key + 1);
    window.addEventListener(TEAM_ENABLED_CHANGED_EVENT, handler);
    return () => {
      window.removeEventListener(TEAM_ENABLED_CHANGED_EVENT, handler);
    };
  }, []);

  const { allGroups, activeSessionDirectoryIds } = useCrossProjectNotifications(
    activeDirectoryId,
    {
      includeActiveDirectory: true,
    },
  );

  useEffect(() => {
    runtimeSnapshot.patch({
      activeSessionDirectoryIds: Array.from(activeSessionDirectoryIds),
    });
  }, [activeSessionDirectoryIds]);

  const { tasks: scheduledTasks } = useScheduledTasks(
    activeDirectoryId,
    activeDirectory?.path ?? "",
  );
  const activeScheduledTaskCount = useMemo(
    () => scheduledTasks.filter((task) => task.status !== "completed").length,
    [scheduledTasks],
  );

  const refreshPendingMemoCount = useCallback(() => {
    if (!activeDirectoryId) {
      setPendingMemoCount(0);
      return;
    }
    window.snow
      .getMemoCountSummary(activeDirectoryId)
      .then((summary) => setPendingMemoCount(summary.pending))
      .catch(() => undefined);
  }, [activeDirectoryId]);

  useEffect(() => {
    refreshPendingMemoCount();
  }, [refreshPendingMemoCount]);

  useEffect(() => {
    const handler = () => {
      refreshPendingMemoCount();
    };
    window.addEventListener(APP_CONTROL_MEMO_CREATED_EVENT, handler);
    window.addEventListener(MEMOS_CHANGED_EVENT, handler);
    return () => {
      window.removeEventListener(APP_CONTROL_MEMO_CREATED_EVENT, handler);
      window.removeEventListener(MEMOS_CHANGED_EVENT, handler);
    };
  }, [refreshPendingMemoCount]);

  // 项目 ID 就绪前不查询（空目录只返回跨项目记忆数）；序号丢弃过期响应
  const memoryStatsRequestRef = useRef(0);
  const refreshMemoryCount = useCallback(() => {
    const requestId = ++memoryStatsRequestRef.current;
    if (!activeDirectoryId) {
      setMemoryCount(0);
      return;
    }
    window.snow
      .getProjectMemoryStats(activeDirectoryId)
      .then((stats) => {
        if (requestId === memoryStatsRequestRef.current) {
          setMemoryCount(stats.total);
        }
      })
      .catch(() => undefined);
  }, [activeDirectoryId]);

  useEffect(() => {
    refreshMemoryCount();
  }, [refreshMemoryCount]);

  useEffect(() => {
    const handler = () => {
      onSelectMainView("memory");
    };
    window.addEventListener(OPEN_PROJECT_MEMORY_PANEL_EVENT, handler);
    return () => {
      window.removeEventListener(OPEN_PROJECT_MEMORY_PANEL_EVENT, handler);
    };
  }, [onSelectMainView]);

  useEffect(() => {
    const unsubscribe = window.snow.onMemoriesChanged((directoryId) => {
      if (!directoryId || directoryId === activeDirectoryId) {
        refreshMemoryCount();
      }
    });
    return () => {
      unsubscribe();
    };
  }, [activeDirectoryId, refreshMemoryCount]);

  useEffect(() => {
    window.snow
      .getUpdateStatus()
      .then(setUpdateStatus)
      .catch(() => undefined);
    const unsubscribe = window.snow.onUpdateStatusChanged((status) => {
      setUpdateStatus(status);
    });
    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const handler = () => {
      setIsUpdateDialogOpen(true);
    };
    window.addEventListener(OPEN_UPDATE_DIALOG_EVENT, handler);
    return () => {
      window.removeEventListener(OPEN_UPDATE_DIALOG_EVENT, handler);
    };
  }, []);

  const toggleFeaturePage = useCallback(
    (view: FeaturePageView): void => {
      onSelectMainView(activeMainView === view ? "chat" : view);
    },
    [activeMainView, onSelectMainView],
  );

  const handleNewChatFromSidebar = useCallback((): void => {
    if (sshGate.blocked) {
      sshGate.requestConnection();
      return;
    }
    if (
      activeMainView === "project-library" ||
      isFeaturePageView(activeMainView) ||
      SETTINGS_VIEW_IDS.has(activeMainView)
    ) {
      onSelectMainView("chat");
    }
    emitNewChatRequested();
    handleNewChat();
  }, [
    activeMainView,
    handleNewChat,
    onSelectMainView,
    sshGate.blocked,
    sshGate.requestConnection,
  ]);

  const [isHelpSkillDialogOpen, setIsHelpSkillDialogOpen] = useState(false);

  const handleOpenUserGuide = useCallback((): void => {
    void isHelpSkillDisabled(activeDirectoryId || undefined).then(
      (disabled) => {
        if (disabled) {
          setIsHelpSkillDialogOpen(true);
          return;
        }
        if (activeMainView !== "chat") {
          onSelectMainView("chat");
        }
        markHelpGuideUsed();
        prefillComposer(t("chatCommand.helpPromptGeneral"), { newChat: true });
      },
    );
  }, [activeDirectoryId, activeMainView, onSelectMainView, prefillComposer, t]);

  const [isHelpMenuOpen, setIsHelpMenuOpen] = useState(false);
  const helpMenuRef = useRef<HTMLDivElement>(null);
  const helpButtonRef = useRef<HTMLButtonElement>(null);
  const { registerScopedHandler } = useKeyboardShortcutsSettings();

  useEffect(() => {
    if (!isHelpMenuOpen) {
      return undefined;
    }
    const handlePointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (
        helpMenuRef.current?.contains(target) ||
        helpButtonRef.current?.contains(target)
      ) {
        return;
      }
      setIsHelpMenuOpen(false);
    };
    window.addEventListener("pointerdown", handlePointerDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [isHelpMenuOpen]);

  useEffect(() => {
    if (!isHelpMenuOpen) {
      return undefined;
    }
    return registerScopedHandler(
      "cancelSession",
      () => setIsHelpMenuOpen(false),
      () => true,
    );
  }, [isHelpMenuOpen, registerScopedHandler]);

  const handleOpenUserGuideFromMenu = useCallback((): void => {
    setIsHelpMenuOpen(false);
    handleOpenUserGuide();
  }, [handleOpenUserGuide]);

  const handleOpenShortcutHelp = useCallback((): void => {
    setIsHelpMenuOpen(false);
    shortcutEvents.emit("show-shortcut-help");
  }, []);

  const handleOpenChangelog = useCallback((): void => {
    setIsHelpMenuOpen(false);
    requestGeneralSettingsTab("changelog");
    onSelectMainView("general-settings");
    onSwitchContent("settings");
  }, [onSelectMainView, onSwitchContent]);

  useEffect(() => {
    const unsubSearch = shortcutEvents.on("toggle-search", () => {
      setIsSearchOpen((prev) => !prev);
    });
    const unsubMemo = shortcutEvents.on("toggle-memo", () => {
      if (!activeDirectoryId) return;
      toggleFeaturePage("memo");
    });
    const unsubNewChat = shortcutEvents.on("new-chat", () => {
      handleNewChatFromSidebar();
    });
    const unsubMemory = shortcutEvents.on("toggle-project-memory", () => {
      toggleFeaturePage("memory");
    });
    const unsubScheduledTasks = shortcutEvents.on(
      "toggle-scheduled-tasks",
      () => {
        toggleFeaturePage("scheduled-tasks");
      },
    );
    const unsubPlugins = shortcutEvents.on("toggle-plugins", () => {
      toggleFeaturePage("plugins");
    });
    return () => {
      unsubSearch();
      unsubMemo();
      unsubNewChat();
      unsubMemory();
      unsubScheduledTasks();
      unsubPlugins();
    };
  }, [activeDirectoryId, toggleFeaturePage, handleNewChatFromSidebar]);

  const handleSearchSelectConversation = (
    conversation: ConversationSearchResult,
  ): void => {
    workspaceCommands.openProject({
      directoryId: conversation.directoryId,
      sessionId: conversation.conversationId,
      sessionTitle: conversation.summary || conversation.title,
      mode: "current",
    });
  };

  const handleSearchSelectDirectory = useCallback(
    (directory: WorkspaceDirectoryRecord): void => {
      workspaceCommands.openProject({
        directoryId: directory.directoryId,
        projectName: directory.name,
        mode: "current",
      });
      onSwitchContent?.("main");
    },
    [onSwitchContent],
  );

  const handleOpenNotification = useCallback(
    (
      group: CrossProjectNotificationGroup,
      notification: CrossProjectNotification,
    ): void => {
      workspaceCommands.openProject({
        directoryId: group.directoryId,
        sessionId: notification.conversation.conversationId,
        sessionTitle:
          notification.conversation.summary || notification.conversation.title,
        projectName: group.directoryName,
        mode: "current",
      });
    },
    [],
  );

  // 运行中区块里展开的子代理 / Workflow 节点：与通知一致走 openProject，
  // 归属其他项目的子会话会先切换项目再打开。
  const handleOpenRunningConversation = useCallback(
    (directoryId: string, conversationId: string): void => {
      if (!directoryId || !conversationId) {
        return;
      }
      workspaceCommands.openProject({
        directoryId,
        sessionId: conversationId,
        mode: "current",
      });
    },
    [],
  );

  const isMac = isMacOS();

  return (
    <>
      {teamEnabled && activeDirectory ? (
        <div className="sidebar-team-entry">
          <TeamEntry
            team={teamInfo}
            badgeCount={teamTotalCount}
            onClick={() => {
              onSwitchContent?.("main");
              onSelectMainView?.("team");
            }}
          />
        </div>
      ) : null}
      <div className="sidebar-top-actions" data-snow-anchor="sidebar.nav">
        <button
          className="sidebar-command-trigger"
          onClick={() => openQuickSwitch()}
          title={t("sidebar.workspaceSearchHint", {
            defaultValue:
              "Search by project name, path, tag or pinyin initials",
          })}
          type="button"
        >
          <Search size={14} strokeWidth={1.8} aria-hidden="true" />
          <span className="sidebar-command-label">
            {t("sidebar.workspaceSearch", {
              defaultValue: "Search / switch project",
            })}
          </span>
          <kbd className="sidebar-command-kbd">{isMac ? "⌘ K" : "Ctrl K"}</kbd>
        </button>
        <Tooltip
          content={`${t("sidebar.newChatShort", {
            defaultValue: "New chat",
          })} (${shortcutLabel})`}
          placement="bottom"
        >
          <button
            className="sidebar-new-chat-square"
            aria-disabled={sshGate.blocked}
            aria-label={t("sidebar.newChatShort", {
              defaultValue: "New chat",
            })}
            onClick={handleNewChatFromSidebar}
            type="button"
          >
            <AnimatedNewChatIcon
              size={16}
              strokeWidth={1.8}
              hoverScope=".sidebar-new-chat-square"
            />
          </button>
        </Tooltip>
        <div
          className="snow-client-slot"
          data-snow-slot="sidebar.nav.actions"
        />
      </div>

      <WorkspaceProjectsSection
        activeDirectory={activeDirectory}
        activeSessionDirectoryIds={activeSessionDirectoryIds}
        notificationGroups={allGroups}
        onActiveDirectoryChange={onActiveDirectoryChange}
        onSwitchingDirectoryChange={setIsSwitchingDirectory}
        onOpenSshWizard={onOpenSshWizard}
        onEditSshConnection={onEditSshConnection}
        onSwitchToExplorer={onSwitchToExplorer}
        onOpenAllProjects={() => onSelectMainView("project-library")}
        isLibraryView={activeMainView === "project-library"}
      />

      <GlobalRunningSection
        groups={allGroups}
        activeConversationId={activeConversationId}
        onOpenNotification={handleOpenNotification}
        onOpenConversation={handleOpenRunningConversation}
      />

      <WorkspaceChatsSection
        activeDirectory={activeDirectory}
        isSwitchingDirectory={isSwitchingDirectory}
      />

      <div className="sidebar-tool-dock-shell">
        <SidebarToolDock
          activeMainView={activeMainView}
          pendingMemoCount={pendingMemoCount}
          memoryCount={memoryCount}
          activeScheduledTaskCount={activeScheduledTaskCount}
          enabledPluginCount={enabledPluginCount}
          pluginUpdateCount={pluginUpdateCount}
          onSelectView={toggleFeaturePage}
        />
      </div>

      <div className="sidebar-footer" data-snow-anchor="sidebar.footer">
        <div
          className="snow-client-slot"
          data-snow-slot="sidebar.footer.actions"
        />
        <div className="sidebar-footer-row">
          <button
            className="nav-item"
            onClick={() => onSwitchContent("settings")}
            type="button"
          >
            <Settings size={18} strokeWidth={1.8} />
            <span>{t("sidebar.settings", { defaultValue: "Settings" })}</span>
          </button>

          {updateStatus.available &&
            !updateStatus.downloading &&
            !updateStatus.downloaded && (
              <button
                className="nav-item update-ready-btn"
                onClick={() => setIsUpdateDialogOpen(true)}
                type="button"
                title={t("settings.newVersionAvailable", {
                  values: { version: updateStatus.version ?? "" },
                  defaultValue: `Update to ${updateStatus.version ?? ""}`,
                })}
              >
                <Download size={16} strokeWidth={1.8} />
                <span>
                  {t("settings.update", {
                    defaultValue: "Update",
                  })}
                </span>
              </button>
            )}

          {updateStatus.available && updateStatus.downloading && (
            <button
              className="nav-item update-downloading"
              type="button"
              onClick={() => setIsUpdateDialogOpen(true)}
              title={t("settings.updateDownloading", {
                values: { percent: updateStatus.progress },
                defaultValue: `Downloading ${updateStatus.progress}%`,
              })}
            >
              <LoaderCircle size={16} strokeWidth={1.8} />
              <span>{updateStatus.progress}%</span>
            </button>
          )}

          {updateStatus.downloaded && (
            <button
              className="nav-item update-ready-btn"
              onClick={() => void window.snow.installUpdate()}
              type="button"
              title={t("settings.updateReady", {
                defaultValue: "Restart to update",
              })}
            >
              <Download size={16} strokeWidth={1.8} />
              <span>
                {t("settings.updateReady", {
                  defaultValue: "Restart to update",
                })}
              </span>
            </button>
          )}

          <Tooltip
            content={t("sidebar.userGuide", { defaultValue: "User guide" })}
            placement="top"
          >
            <button
              ref={helpButtonRef}
              aria-label={t("sidebar.userGuide", {
                defaultValue: "User guide",
              })}
              aria-expanded={isHelpMenuOpen}
              aria-haspopup="menu"
              className="nav-item sidebar-user-guide-btn"
              onClick={() => setIsHelpMenuOpen((prev) => !prev)}
              type="button"
            >
              <CircleHelp size={18} strokeWidth={1.8} />
            </button>
          </Tooltip>
        </div>
        {isHelpMenuOpen && (
          <div
            ref={helpMenuRef}
            className="sidebar-help-menu"
            role="menu"
            aria-label={t("sidebar.userGuide", { defaultValue: "User guide" })}
          >
            <button
              className="sidebar-help-menu-item"
              role="menuitem"
              onClick={handleOpenUserGuideFromMenu}
              type="button"
            >
              <BookOpen size={14} strokeWidth={1.8} aria-hidden="true" />
              <span className="sidebar-help-menu-label">
                {t("sidebar.userGuide", { defaultValue: "User guide" })}
              </span>
            </button>
            <button
              className="sidebar-help-menu-item"
              role="menuitem"
              onClick={handleOpenShortcutHelp}
              type="button"
            >
              <Keyboard size={14} strokeWidth={1.8} aria-hidden="true" />
              <span className="sidebar-help-menu-label">
                {t("sidebar.shortcutGuide", {
                  defaultValue: "Keyboard shortcuts",
                })}
              </span>
              <ShortcutHint action="showShortcutHelp" />
            </button>
            <button
              className="sidebar-help-menu-item"
              role="menuitem"
              onClick={handleOpenChangelog}
              type="button"
            >
              <ScrollText size={14} strokeWidth={1.8} aria-hidden="true" />
              <span className="sidebar-help-menu-label">
                {t("settings.changelogTab", { defaultValue: "Changelog" })}
              </span>
            </button>
          </div>
        )}
      </div>
      <GlobalSearchModal
        open={isSearchOpen}
        onClose={() => setIsSearchOpen(false)}
        onSelectConversation={handleSearchSelectConversation}
        onSelectDirectory={handleSearchSelectDirectory}
      />
      <UpdateDialog
        open={isUpdateDialogOpen}
        onClose={() => setIsUpdateDialogOpen(false)}
      />
      <HelpSkillDisabledDialog
        open={isHelpSkillDialogOpen}
        onClose={() => setIsHelpSkillDialogOpen(false)}
      />
      <BackupTaskHost />
    </>
  );
}
