import { useEffect, useRef } from "react";

import type { WorkspaceDirectoryRecord } from "../../preload";
import { useChatConversationContext } from "../components/mainContent/chatMessages";
import { isPendingSessionKey } from "../components/mainContent/chatMessages/utils/conversationTypes";
import { requestScrollToBottomOnOpen } from "../components/mainContent/chatMessages/utils/scrollMemory";
import { requestChatScrollToBottom } from "../components/mainContent/chatMessages/utils/scrollToBottomRequest";
import type { MainContentView } from "../components/mainContent/types";
import { isMacOS } from "../utils/shortcutUtils";
import { isImeComposing } from "../../shared/imeKeyboard";
import { getQuickSwitchOpen, openQuickSwitch } from "./quickSwitchStore";
import {
  getWorkspaceLayoutMode,
  useWorkspaceLayoutMode,
} from "./workspaceLayoutStore";
import {
  activateProjectTab,
  closeAllProjectTabs,
  closeOtherProjectTabs,
  closeProjectTab,
  closeProjectTabsToLeft,
  closeProjectTabsToRight,
  findMruTabForProject,
  getProjectWorkspaceState,
  hasPersistedTabsState,
  openProjectTab,
  syncProjectTabSession,
  touchProject,
  updateProjectTab,
} from "./projectWorkspaceStore";
import { beginExplicitSessionOpen } from "./explicitSessionNavigation";
import type { CloseTabsScope, OpenProjectRequest } from "./workspaceCommands";
import { workspaceCommands } from "./workspaceCommands";
import {
  ensureWorkspaceCatalog,
  findDirectoryRecord,
} from "./workspaceCatalog";

type ProjectWorkspaceBridgeProps = {
  activeDirectory: WorkspaceDirectoryRecord | null;
  activeMainView: MainContentView;
  onActiveDirectoryChange: (directory: WorkspaceDirectoryRecord | null) => void;
  onSelectMainView: (view: MainContentView) => void;
};

const useProjectTabShortcuts = (): void => {
  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event)) {
        return;
      }
      if (getQuickSwitchOpen()) {
        return;
      }
      const layoutMode = getWorkspaceLayoutMode();
      if (layoutMode === "classic") {
        return;
      }
      const isMac = isMacOS();
      const primary = event.ctrlKey || (isMac && event.metaKey);
      if (!primary || event.altKey) {
        return;
      }
      const key = event.key.toLowerCase();
      if (event.repeat && (key === "w" || key === "tab")) {
        return;
      }
      const isModalOpen =
        document.querySelector(
          ".app-modal-overlay, .confirm-dialog-overlay",
        ) !== null;
      if (key === "k" && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        openQuickSwitch();
        return;
      }
      if (event.ctrlKey && key === "tab") {
        event.preventDefault();
        event.stopPropagation();
        workspaceCommands.cycleTab(event.shiftKey);
        return;
      }
      if (key === "w" && !event.shiftKey) {
        if (isModalOpen) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        workspaceCommands.closeActiveTab();
        return;
      }
      if (/^[1-9]$/.test(key) && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        workspaceCommands.activateTabIndex(Number(key) - 1);
      }
    };
    document.addEventListener("keydown", handler, true);
    return () => {
      document.removeEventListener("keydown", handler, true);
    };
  }, []);
};

export const ProjectWorkspaceBridge = ({
  activeDirectory,
  activeMainView,
  onActiveDirectoryChange,
  onSelectMainView,
}: ProjectWorkspaceBridgeProps): null => {
  const {
    activeConversationId,
    conversationDirectoryId,
    summary,
    handleSelectConversation,
    handleNewChat,
    newChatRequested,
    upsertedConversation,
    sessionsForList,
  } = useChatConversationContext();
  const layoutMode = useWorkspaceLayoutMode();

  const navigationRef = useRef(0);
  const navigationDirectoryRef = useRef<string | null>(null);
  const activeDirectoryRef = useRef(activeDirectory);
  const onActiveDirectoryChangeRef = useRef(onActiveDirectoryChange);
  const onSelectMainViewRef = useRef(onSelectMainView);
  const handleSelectConversationRef = useRef(handleSelectConversation);
  const handleNewChatRef = useRef(handleNewChat);
  const activeConversationIdRef = useRef(activeConversationId);
  const newChatRequestedRef = useRef(newChatRequested);
  const sessionsForListRef = useRef(sessionsForList);

  activeDirectoryRef.current = activeDirectory;
  onActiveDirectoryChangeRef.current = onActiveDirectoryChange;
  onSelectMainViewRef.current = onSelectMainView;
  handleSelectConversationRef.current = handleSelectConversation;
  handleNewChatRef.current = handleNewChat;
  activeConversationIdRef.current = activeConversationId;
  newChatRequestedRef.current = newChatRequested;
  sessionsForListRef.current = sessionsForList;

  useEffect(() => {
    ensureWorkspaceCatalog();
  }, []);

  const activateDirectory = async (
    directoryId: string,
    isCurrent?: () => boolean,
  ): Promise<boolean> => {
    if (isCurrent && !isCurrent()) {
      return false;
    }
    if (activeDirectoryRef.current?.directoryId === directoryId) {
      return true;
    }
    try {
      const directories =
        await window.snow.activateWorkspaceDirectory(directoryId);
      if (isCurrent && !isCurrent()) {
        // 过期请求不覆盖新目标；仅在渲染层目标已确定（没有更新的在途导航）
        // 时把主进程活动目录拉回，并显式记录回滚失败。
        const desiredDirectoryId =
          navigationDirectoryRef.current ??
          activeDirectoryRef.current?.directoryId ??
          null;
        if (
          desiredDirectoryId &&
          desiredDirectoryId !== directoryId &&
          desiredDirectoryId === activeDirectoryRef.current?.directoryId
        ) {
          try {
            await window.snow.activateWorkspaceDirectory(desiredDirectoryId);
          } catch (error) {
            console.warn(
              "Failed to restore workspace directory after stale activation",
              error,
            );
          }
        }
        return false;
      }
      const next =
        directories.find(
          (directory) =>
            directory.directoryId === directoryId && directory.isActive,
        ) ??
        directories.find(
          (directory) => directory.directoryId === directoryId,
        ) ??
        findDirectoryRecord(directoryId);
      if (!next) {
        return false;
      }
      activeDirectoryRef.current = next;
      onActiveDirectoryChangeRef.current(next);
      return true;
    } catch (error) {
      console.warn("Failed to activate project for workspace tab", error);
      return false;
    }
  };

  const navigateToTab = async (
    tab: ReturnType<typeof getProjectWorkspaceState>["tabs"][number],
    requestId: number,
  ): Promise<void> => {
    const isCurrent = (): boolean => navigationRef.current === requestId;
    navigationDirectoryRef.current = tab.projectId;
    // 打开指定会话属于显式导航：期间登记目标项目，让项目切换自动选中跳过，
    // 避免它并发执行并把刚打开的会话覆盖成新建会话或其它运行中会话。
    const releaseExplicitOpen = tab.sessionId
      ? beginExplicitSessionOpen(tab.projectId)
      : null;
    try {
      const activated = await activateDirectory(tab.projectId, isCurrent);
      if (!activated || !isCurrent()) {
        return;
      }
      touchProject(tab.projectId);
      if (tab.sessionId) {
        if (isPendingSessionKey(tab.sessionId)) {
          const pendingSession = sessionsForListRef.current[tab.sessionId];
          onSelectMainViewRef.current("chat");
          if (!pendingSession) {
            handleNewChatRef.current();
            return;
          }
          try {
            // Tab 切换＝打开最新内容：忽略该会话的滚动记忆并请求沉底。
            requestScrollToBottomOnOpen(tab.sessionId);
            await handleSelectConversationRef.current(
              tab.sessionId,
              tab.sessionTitle || pendingSession.summary,
              undefined,
              tab.projectId,
            );
            if (!isCurrent()) {
              return;
            }
            requestChatScrollToBottom(tab.sessionId);
          } catch (error) {
            console.warn(
              "Failed to open pending workspace tab conversation",
              error,
            );
          }
          return;
        }
        let record = null;
        try {
          record = await window.snow.getChatConversation(tab.sessionId);
        } catch (error) {
          console.warn("Failed to resolve workspace tab conversation", error);
        }
        if (!isCurrent()) {
          return;
        }
        if (!record || record.directoryId !== tab.projectId) {
          onSelectMainViewRef.current("chat");
          handleNewChatRef.current();
          return;
        }
        onSelectMainViewRef.current("chat");
        try {
          // Tab 切换＝打开最新内容：忽略该会话的滚动记忆并请求沉底。
          requestScrollToBottomOnOpen(record.conversationId);
          await handleSelectConversationRef.current(
            record.conversationId,
            record.summary || record.title || tab.sessionTitle,
            {
              inputTokens: record.inputTokens,
              outputTokens: record.outputTokens,
              cacheCreationInputTokens: record.cacheCreationInputTokens,
              cacheReadInputTokens: record.cacheReadInputTokens,
            },
            tab.projectId,
          );
          if (!isCurrent()) {
            return;
          }
          requestChatScrollToBottom(record.conversationId);
        } catch (error) {
          console.warn("Failed to open workspace tab conversation", error);
        }
        return;
      }
      onSelectMainViewRef.current("chat");
      if (
        activeConversationIdRef.current !== undefined ||
        newChatRequestedRef.current
      ) {
        handleNewChatRef.current();
      }
    } finally {
      releaseExplicitOpen?.();
    }
  };

  const didRestoreRef = useRef(false);

  useEffect(() => {
    if (layoutMode === "classic") {
      return;
    }
    if (didRestoreRef.current) {
      return;
    }
    const directory = activeDirectory;
    if (!directory) {
      return;
    }
    didRestoreRef.current = true;
    if (activeConversationIdRef.current !== undefined) {
      return;
    }
    const current = getProjectWorkspaceState();
    const activeTab = current.tabs.find(
      (tab) => tab.tabId === current.activeTabId,
    );
    if (
      !activeTab ||
      activeTab.projectId !== directory.directoryId ||
      !activeTab.sessionId
    ) {
      return;
    }
    const requestId = ++navigationRef.current;
    void navigateToTab(activeTab, requestId);
  }, [activeDirectory, layoutMode]);

  const openProject = async (request: OpenProjectRequest): Promise<void> => {
    const directoryId = request.directoryId.trim();
    if (!directoryId) {
      return;
    }
    const directory = findDirectoryRecord(directoryId);
    const projectName =
      request.projectName?.trim() || directory?.name || directoryId;
    const mode = request.mode ?? "current";
    const sessionId = request.sessionId?.trim() || null;
    const sessionTitle = request.sessionTitle?.trim() ?? "";
    if (getWorkspaceLayoutMode() === "classic") {
      if (!directory) {
        return;
      }
      const activated = await activateDirectory(directoryId);
      if (!activated) {
        return;
      }
      onSelectMainViewRef.current("chat");
      if (sessionId) {
        try {
          await handleSelectConversationRef.current(
            sessionId,
            sessionTitle,
            undefined,
            directoryId,
          );
        } catch (error) {
          console.warn("Failed to open project in classic layout", error);
        }
      } else {
        handleNewChatRef.current();
      }
      return;
    }
    const requestId = ++navigationRef.current;

    if (mode === "current") {
      const exact = sessionId
        ? (getProjectWorkspaceState().tabs.find(
            (tab) =>
              tab.projectId === directoryId && tab.sessionId === sessionId,
          ) ?? null)
        : null;
      if (exact) {
        activateProjectTab(exact.tabId);
        await navigateToTab(
          {
            ...exact,
            projectName,
            sessionTitle: sessionTitle || exact.sessionTitle,
          },
          requestId,
        );
        return;
      }
      const existing = findMruTabForProject(directoryId);
      if (existing) {
        if (sessionId) {
          updateProjectTab(existing.tabId, { sessionId, sessionTitle });
        }
        activateProjectTab(existing.tabId);
        const nextTab = {
          ...existing,
          sessionId: sessionId ?? existing.sessionId,
          sessionTitle: sessionId
            ? sessionTitle || existing.sessionTitle
            : existing.sessionTitle,
          projectName,
        };
        await navigateToTab(nextTab, requestId);
        return;
      }
    }

    const tab = openProjectTab(
      { projectId: directoryId, projectName, sessionId, sessionTitle },
      { forceNew: mode === "new-tab" },
    );
    if (!tab) {
      return;
    }
    await navigateToTab(tab, requestId);
  };

  const activateTab = async (tabId: string): Promise<void> => {
    if (getWorkspaceLayoutMode() === "classic") {
      return;
    }
    const tab = activateProjectTab(tabId);
    if (!tab) {
      return;
    }
    const requestId = ++navigationRef.current;
    await navigateToTab(tab, requestId);
  };

  const closeTabById = async (tabId: string): Promise<void> => {
    if (getWorkspaceLayoutMode() === "classic") {
      return;
    }
    const activeBefore = getProjectWorkspaceState().activeTabId === tabId;
    const nextTab = closeProjectTab(tabId);
    if (!activeBefore) {
      return;
    }
    if (!nextTab) {
      navigationDirectoryRef.current =
        activeDirectoryRef.current?.directoryId ?? null;
      navigationRef.current += 1;
      onSelectMainViewRef.current("project-library");
      return;
    }
    const requestId = ++navigationRef.current;
    await navigateToTab(nextTab, requestId);
  };

  const closeActiveTab = async (): Promise<void> => {
    if (getWorkspaceLayoutMode() === "classic") {
      return;
    }
    const activeTabId = getProjectWorkspaceState().activeTabId;
    if (!activeTabId) {
      return;
    }
    await closeTabById(activeTabId);
  };

  /**
   * 批量关闭工作 Tab：先在 store 内一次性提交关闭结果，
   * 再按新的激活 Tab 决定导航；全部关闭时回落到项目库。
   */
  const closeTabsById = async (
    tabId: string,
    scope: CloseTabsScope,
  ): Promise<void> => {
    if (getWorkspaceLayoutMode() === "classic") {
      return;
    }
    const activeBefore = getProjectWorkspaceState().activeTabId;
    switch (scope) {
      case "others":
        closeOtherProjectTabs(tabId);
        break;
      case "right":
        closeProjectTabsToRight(tabId);
        break;
      case "left":
        closeProjectTabsToLeft(tabId);
        break;
      case "all":
        closeAllProjectTabs();
        break;
    }
    const stateAfter = getProjectWorkspaceState();
    const activeAfter = stateAfter.activeTabId;
    if (!activeAfter) {
      navigationDirectoryRef.current =
        activeDirectoryRef.current?.directoryId ?? null;
      navigationRef.current += 1;
      onSelectMainViewRef.current("project-library");
      return;
    }
    if (activeAfter === activeBefore) {
      return;
    }
    const nextTab = stateAfter.tabs.find((tab) => tab.tabId === activeAfter);
    if (!nextTab) {
      return;
    }
    const requestId = ++navigationRef.current;
    await navigateToTab(nextTab, requestId);
  };

  const openNewTab = async (): Promise<void> => {
    if (getWorkspaceLayoutMode() === "classic") {
      return;
    }
    const directory = activeDirectoryRef.current;
    if (!directory) {
      onSelectMainViewRef.current("project-library");
      return;
    }
    const tab = openProjectTab(
      {
        projectId: directory.directoryId,
        projectName: directory.name,
        sessionId: null,
      },
      { forceNew: true },
    );
    if (!tab) {
      return;
    }
    const requestId = ++navigationRef.current;
    await navigateToTab(tab, requestId);
  };

  const cycleTab = async (reverse: boolean): Promise<void> => {
    if (getWorkspaceLayoutMode() === "classic") {
      return;
    }
    const current = getProjectWorkspaceState();
    if (current.tabs.length < 2) {
      return;
    }
    const activeId = current.activeTabId;
    const mru = current.mruTabIds.filter((tabId) =>
      current.tabs.some((tab) => tab.tabId === tabId),
    );
    const others = mru.filter((tabId) => tabId !== activeId);
    let targetId: string | undefined;
    if (reverse) {
      targetId = others[others.length - 1];
    } else {
      targetId = others[0];
    }
    if (!targetId) {
      const index = current.tabs.findIndex((tab) => tab.tabId === activeId);
      const nextIndex = reverse
        ? (index - 1 + current.tabs.length) % current.tabs.length
        : (index + 1) % current.tabs.length;
      targetId = current.tabs[nextIndex]?.tabId;
    }
    if (targetId) {
      await activateTab(targetId);
    }
  };

  const activateTabIndex = async (index: number): Promise<void> => {
    if (getWorkspaceLayoutMode() === "classic") {
      return;
    }
    const tab = getProjectWorkspaceState().tabs[index];
    if (tab) {
      await activateTab(tab.tabId);
    }
  };

  useEffect(() => {
    const unsubOpen = workspaceCommands.on("openProject", (request) => {
      void openProject(request);
    });
    const unsubClose = workspaceCommands.on("closeActiveTab", () => {
      void closeActiveTab();
    });
    const unsubCloseTab = workspaceCommands.on("closeTab", ({ tabId }) => {
      void closeTabById(tabId);
    });
    const unsubCloseTabs = workspaceCommands.on(
      "closeTabs",
      ({ tabId, scope }) => {
        void closeTabsById(tabId, scope);
      },
    );
    const unsubActivateTab = workspaceCommands.on(
      "activateTab",
      ({ tabId }) => {
        void activateTab(tabId);
      },
    );
    const unsubIndex = workspaceCommands.on("activateTabIndex", ({ index }) => {
      void activateTabIndex(index);
    });
    const unsubCycle = workspaceCommands.on("cycleTab", ({ reverse }) => {
      void cycleTab(reverse);
    });
    const unsubNewTab = workspaceCommands.on("newTab", () => {
      void openNewTab();
    });
    return () => {
      unsubOpen();
      unsubClose();
      unsubCloseTab();
      unsubCloseTabs();
      unsubActivateTab();
      unsubIndex();
      unsubCycle();
      unsubNewTab();
    };
  }, []);

  const didHydrateTabsRef = useRef(false);

  useEffect(() => {
    if (layoutMode === "classic") {
      return;
    }
    const directory = activeDirectory;
    if (!directory) {
      return;
    }
    const current = getProjectWorkspaceState();
    const isInitialHydration = !didHydrateTabsRef.current;
    didHydrateTabsRef.current = true;
    if (current.tabs.length === 0) {
      // 空 Tab 列表只在用户真正进入聊天视图时补开，避免切到备忘录、设置等
      // 视图时在后台重建；重启时保留持久化的空列表（首次启动除外）。
      if (activeMainView !== "chat") {
        return;
      }
      if (isInitialHydration && hasPersistedTabsState()) {
        return;
      }
    }
    const activeTab = current.tabs.find(
      (tab) => tab.tabId === current.activeTabId,
    );
    if (activeTab?.projectId === directory.directoryId) {
      if (activeTab.projectName !== directory.name) {
        updateProjectTab(activeTab.tabId, { projectName: directory.name });
      }
      return;
    }
    const existing = findMruTabForProject(directory.directoryId);
    if (existing) {
      activateProjectTab(existing.tabId);
      if (existing.projectName !== directory.name) {
        updateProjectTab(existing.tabId, { projectName: directory.name });
      }
      return;
    }
    const sessionId =
      conversationDirectoryId === directory.directoryId
        ? (activeConversationId ?? null)
        : null;
    openProjectTab({
      projectId: directory.directoryId,
      projectName: directory.name,
      sessionId,
      sessionTitle: sessionId ? summary : "",
    });
  }, [
    activeDirectory,
    activeConversationId,
    activeMainView,
    conversationDirectoryId,
    layoutMode,
    summary,
  ]);

  useEffect(() => {
    if (layoutMode === "classic") {
      return;
    }
    const directory = activeDirectory;
    if (!directory) {
      return;
    }
    const current = getProjectWorkspaceState();
    const activeTab = current.tabs.find(
      (tab) => tab.tabId === current.activeTabId,
    );
    if (!activeTab || activeTab.projectId !== directory.directoryId) {
      return;
    }

    if (
      conversationDirectoryId &&
      conversationDirectoryId !== directory.directoryId
    ) {
      return;
    }
    const sessionId = activeConversationId ?? null;
    syncProjectTabSession(
      directory.directoryId,
      directory.name,
      sessionId,
      sessionId ? summary : "",
    );
  }, [
    activeDirectory,
    activeConversationId,
    conversationDirectoryId,
    layoutMode,
    summary,
  ]);

  useEffect(() => {
    if (layoutMode === "classic") {
      return;
    }
    if (!upsertedConversation) {
      return;
    }
    const { record } = upsertedConversation;
    const title = record.summary || record.title;
    if (!title) {
      return;
    }
    const tab = getProjectWorkspaceState().tabs.find(
      (item) => item.sessionId === record.conversationId,
    );
    if (tab && tab.sessionTitle !== title) {
      updateProjectTab(tab.tabId, { sessionTitle: title });
    }
  }, [layoutMode, upsertedConversation]);

  useProjectTabShortcuts();

  return null;
};
