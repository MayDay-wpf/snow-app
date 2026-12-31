import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef } from "react";

import type {
  ChatConversationRecord,
  WorkspaceDirectoryRecord,
} from "../../../../preload";
import { useI18n } from "../../../i18n";
import { AutoDismissNotice } from "../../AutoDismissNotice";
import { useChatConversationContext } from "../../mainContent/chatMessages";
import { collectSubAgentActiveParentIds } from "../../mainContent/chatMessages/utils/subAgentActiveParents";
import { isLastTimeGroupCollapsed, type TimeGroup } from "./chatTimeGroup";
import { ArchivedChatHeader } from "./chats/ArchivedChatHeader";
import { ArchivedChatList } from "./chats/ArchivedChatList";
import {
  ChatConversationRow,
  EMPTY_CONVERSATION_LIST,
} from "./chats/ChatConversationRow";
import { ChatListFooter } from "./chats/ChatListFooter";
import {
  ChatMultiSelectBar,
  type ChatMultiSelectAction,
} from "./chats/ChatMultiSelectBar";
import { ChatTimeGroupList } from "./chats/ChatTimeGroupList";
import { ChatImportProgress } from "./chats/ChatImportProgress";
import { ChatsSectionDialogs } from "./chats/ChatsSectionDialogs";
import { ChatsSectionHeader } from "./chats/ChatsSectionHeader";
import {
  EMPTY_FORK_ROW,
  forkRowViewOf,
  type ForkRowView,
} from "./chats/forkRowView";
import {
  buildForkForest,
  collectForkExpandedAncestorIds,
  flattenForkConversations,
  groupForkForestByTime,
  type ForkForest,
  type ForkNode,
} from "./chats/forkTree";
import { useArchivedConversations } from "./chats/useArchivedConversations";
import { useChatConversationList } from "./chats/useChatConversationList";
import { useChatImport } from "./chats/useChatImport";
import { useChatSelection } from "./chats/useChatSelection";
import {
  useChatsCollapse,
  useChatsSectionLayout,
} from "./chats/useChatsSectionLayout";
import { useConversationCycleShortcut } from "./chats/useConversationCycleShortcut";
import { useConversationActions } from "./chats/useConversationActions";
import { useConversationTree } from "./chats/useConversationTree";
import { useConversationWorktreeBindings } from "./chats/useConversationWorktreeBindings";
import { usePausedConversationIds } from "./chats/usePausedConversationIds";
import { usePinnedConversations } from "./chats/usePinnedConversations";
import { useChatsSectionInteractions } from "./chats/useChatsSectionInteractions";

type ChatsSectionProps = {
  isSwitchingDirectory: boolean;
  activeDirectory?: WorkspaceDirectoryRecord | null;
  onCollapsedChange?: (collapsed: boolean) => void;
};

export function WorkspaceChatsSection({
  isSwitchingDirectory,
  activeDirectory,
  onCollapsedChange,
}: ChatsSectionProps): React.JSX.Element {
  const { t } = useI18n();
  const {
    conversationListVersion,
    conversationTreeVersion,
    upsertedConversation,
    pendingToRealConversationIdRef,
    subAgentSessionEvents,
    refreshConversations,
    updateConversationSummary,
    handleSelectConversation,
    handleForkConversation,
    handleNewChat,
    activeConversationId,
    activeSessionKeyRef,
    abortConversation,
    streamingConversationIds,
    attentionRequiredConversationIds,
    completedConversationIds,
    clearInputDraft,
    // 会话内存态投影：内容指纹不变时引用稳定，列表不随后台会话逐帧重渲染。
    sessionsForList: sessions,
  } = useChatConversationContext();

  const runningConversationIds = useMemo(
    () =>
      new Set([
        ...streamingConversationIds,
        ...attentionRequiredConversationIds,
      ]),
    [streamingConversationIds, attentionRequiredConversationIds],
  );
  // 被用户暂停的流式会话（agent loop 阻塞等待恢复），图标切换为暂停态。
  const pausedConversationIds = usePausedConversationIds(sessions);
  // 主会话回合结束但异步子代理仍在运行的父会话，同样由顶部「运行中」区块展示。
  const subAgentActiveParentIds = useMemo(
    () => collectSubAgentActiveParentIds(subAgentSessionEvents),
    [subAgentSessionEvents],
  );

  const directoryId = activeDirectory?.directoryId ?? "";
  const sectionListRef = useRef<HTMLDivElement | null>(null);
  const collapse = useChatsCollapse({ onCollapsedChange });

  const pinned = usePinnedConversations({
    directoryId,
    conversationListVersion,
    upsertedConversation,
  });

  const list = useChatConversationList({
    directoryId,
    conversationListVersion,
    upsertedConversation,
    pendingToRealConversationIdRef,
    runningConversationIds,
    sessions,
    isCollapsed: collapse.isCollapsed,
    sectionListRef,
  });

  const tree = useConversationTree({
    conversationsRef: list.conversationsRef,
    conversationIdsKey: list.conversationIdsKey,
    directoryId,
    conversationListVersion,
    conversationTreeVersion,
    upsertedConversationTimestamp: upsertedConversation?.timestamp,
    subAgentSessionEvents,
    activeConversationId,
    attentionRequiredConversationIds,
    runningConversationIds,
  });

  const selection = useChatSelection({
    directoryId,
    conversations: list.conversations,
    getOrderedConversationIds: () =>
      orderedGroups
        .filter((group) => layout.collapsedGroupKeys[group.key] !== true)
        .flatMap((group) =>
          (group.memberConversations ?? group.conversations).map(
            (conversation) => conversation.conversationId,
          ),
        ),
    runningConversationIds,
    surfacedConversationIds: tree.surfacedConversationIds,
  });

  const actions = useConversationActions({
    activeConversationId,
    selectedIds: selection.selectedIds,
    resetMultiSelect: selection.resetMultiSelect,
    collectConversationTreeIds: tree.collectConversationTreeIds,
    refreshConversations,
    updateConversationSummary,
    abortConversation,
    clearInputDraft,
    handleNewChat,
    handleForkConversation,
    setConversations: list.setConversations,
  });

  const exitMultiSelect = useCallback((): void => {
    if (actions.isActionLocked) {
      return;
    }
    selection.exitMultiSelect();
    actions.setShowBatchConfirm(false);
  }, [actions, selection]);

  const layout = useChatsSectionLayout({
    isMultiSelectMode: selection.isMultiSelectMode,
  });

  const archived = useArchivedConversations({
    directoryId,
    isCollapsed: collapse.isCollapsed,
    sectionListRef,
    refreshConversations,
    onExitChatMultiSelect: exitMultiSelect,
  });

  const chatImport = useChatImport({
    directoryId,
    refreshConversations,
  });

  /** 收起/展开会话区域；收起时退出多选模式 */
  const toggleCollapsed = (): void => {
    collapse.setCollapsedPersisted(!collapse.isCollapsed);
    if (selection.isMultiSelectMode) {
      exitMultiSelect();
    }
    if (archived.isArchivedMultiSelect) {
      archived.handleExitArchivedMultiSelect();
    }
  };

  const interactions = useChatsSectionInteractions({
    isArchiveMode: archived.isArchiveMode,
    setIsChatDragOver: layout.setIsChatDragOver,
    refreshConversations,
    handleSelectConversation,
  });
  const {
    handleDragOver,
    handleDragLeave,
    handleDrop,
    handlePinnedDragOver,
    handlePinnedDragLeave,
    handlePinnedDrop,
    isPinnedDragOver,
    handleSelectConversationFromList,
    handleSelectChildConversation,
  } = interactions;

  const knownConversationIds = useMemo(
    () =>
      new Set([
        ...pinned.pinnedConversations.map((c) => c.conversationId),
        ...list.conversations.map((c) => c.conversationId),
      ]),
    [pinned.pinnedConversations, list.conversations],
  );
  const contentForest = useMemo(
    () =>
      buildForkForest(list.conversations, {
        runningIds: runningConversationIds,
        knownIds: knownConversationIds,
        isComplete: !list.hasMore,
      }),
    [
      list.conversations,
      runningConversationIds,
      knownConversationIds,
      list.hasMore,
    ],
  );
  const pinnedForest = useMemo(
    () =>
      buildForkForest(pinned.pinnedConversations, {
        knownIds: knownConversationIds,
        isComplete: true,
      }),
    [pinned.pinnedConversations, knownConversationIds],
  );
  // 与子代理树一致：激活/运行中的分支自动展开其 origin
  const forkAutoExpandIds = useMemo(
    () =>
      collectForkExpandedAncestorIds(
        [contentForest, pinnedForest],
        activeConversationId,
      ),
    [contentForest, pinnedForest, activeConversationId],
  );
  useEffect(() => {
    if (forkAutoExpandIds.length > 0) {
      tree.expandConversationTree(forkAutoExpandIds);
    }
  }, [forkAutoExpandIds, tree.expandConversationTree]);

  // 运行中与后台刚完成的会话由顶部「运行中」区块（GlobalRunningSection）
  // 承载，这里同样从时间分组排除，避免同一会话在侧栏出现两遍。仅有异步子代理
  // 在跑的父会话也由该区块展示（主会话回合结束但子代理仍在工作），一并排除。
  const sidebarHiddenIds = useMemo(
    () =>
      new Set([
        ...runningConversationIds,
        ...completedConversationIds,
        ...subAgentActiveParentIds,
      ]),
    [runningConversationIds, completedConversationIds, subAgentActiveParentIds],
  );
  const timeGroups = groupForkForestByTime(contentForest, new Date(), {
    rootRunningIds: sidebarHiddenIds,
  });
  const rawContentGroups = timeGroups.filter(
    (group) => group.key !== "running",
  );
  const todayGroups = rawContentGroups.filter((group) => group.key === "today");
  const earlierGroups = rawContentGroups.filter(
    (group) => group.key !== "today",
  );
  const todayConversations = todayGroups.flatMap(
    (group) => group.conversations,
  );
  const earlierConversations = earlierGroups.flatMap(
    (group) => group.conversations,
  );
  const contentGroups: TimeGroup[] = [];
  if (todayConversations.length > 0) {
    contentGroups.push({
      key: "today",
      conversations: todayConversations,
      memberConversations: todayGroups.flatMap(
        (group) => group.memberConversations ?? group.conversations,
      ),
    });
  }
  if (earlierConversations.length > 0) {
    contentGroups.push({
      key: "earlier",
      conversations: earlierConversations,
      memberConversations: earlierGroups.flatMap(
        (group) => group.memberConversations ?? group.conversations,
      ),
    });
  }
  const orderedGroups: TimeGroup[] = contentGroups;
  // 尾部时间分组收起后不再续页：新分页全部落进隐藏分组，末尾哨兵始终可见。
  const isTailGroupCollapsed = isLastTimeGroupCollapsed(
    contentGroups,
    layout.collapsedGroupKeys,
  );
  // 置顶会话在会话列表内单独成组（随列表滚动），行内以 Pin 图标标注
  const pinnedGroups: TimeGroup[] =
    pinned.pinnedConversations.length > 0
      ? [
          {
            key: "pinned",
            conversations: pinnedForest.roots.map((node) => node.conversation),
            memberConversations: flattenForkConversations(pinnedForest.roots),
          },
        ]
      : [];

  const worktreeConversationIds = useMemo(
    () => [
      ...pinned.pinnedConversations.map(
        (conversation) => conversation.conversationId,
      ),
      ...list.conversations.map((conversation) => conversation.conversationId),
    ],
    [pinned.pinnedConversations, list.conversations],
  );
  const worktreeBindings = useConversationWorktreeBindings(
    worktreeConversationIds,
  );

  // 快捷键切换上一个/下一个会话：列表顺序 = 置顶 + 时间分组（排除运行中组）。
  const cycleOrderIds = useMemo(
    () => [
      ...flattenForkConversations(pinnedForest.roots).map(
        (c) => c.conversationId,
      ),
      ...contentGroups.flatMap((group) =>
        (group.memberConversations ?? group.conversations).map(
          (c) => c.conversationId,
        ),
      ),
    ],
    [pinnedForest, contentGroups],
  );
  useConversationCycleShortcut({
    orderedConversationIds: cycleOrderIds,
    activeConversationId,
    onSelect: (conversationId) => void handleSelectConversation(conversationId),
  });

  const showLoading =
    isSwitchingDirectory || (list.isLoading && directoryId !== "");

  // 项目切换期间保留上一份列表，只有首次进入（无旧内容）才显示加载占位；
  // 旧列表期间禁用交互，新数据到达后直接替换。
  const keepsSwitchingList = showLoading && list.conversations.length > 0;
  const showInitialLoading = showLoading && !keepsSwitchingList;

  // 多选模式下会话列表按选择集合渲染，置顶分组临时隐藏避免不可选条目干扰
  const showPinnedGroup =
    !archived.isArchiveMode &&
    !collapse.isCollapsed &&
    !showInitialLoading &&
    directoryId !== "" &&
    !list.error &&
    !selection.isMultiSelectMode;

  const allSelected =
    selection.selectedIds.size === selection.multiSelectableCount;

  const multiSelectActions: ChatMultiSelectAction[] = [
    {
      key: "archive",
      label:
        actions.archivingIds.size > 0
          ? t("sidebar.chatMultiSelectArchivingProgress", {
              defaultValue: "Archiving {{percent}}%",
              values: {
                percent: Math.round(actions.batchArchiveProgress?.percent ?? 0),
              },
            })
          : t("sidebar.chatMultiSelectArchive", {
              defaultValue: "Archive selected",
            }),
      icon: actions.archivingIds.size > 0 ? "spinner" : "archive",
      disabled:
        actions.archivingIds.size > 0 ||
        actions.isBatchDeleting ||
        selection.selectedIds.size === 0,
      onClick: () => void actions.handleBatchArchive(),
    },
    {
      key: "delete",
      label: actions.isBatchDeleting
        ? t("sidebar.chatMultiSelectDeletingProgress", {
            defaultValue: "Deleting {{percent}}%",
            values: {
              percent: Math.round(actions.batchDeleteProgress?.percent ?? 0),
            },
          })
        : t("sidebar.chatMultiSelectDelete", {
            defaultValue: "Delete selected",
          }),
      icon: actions.isBatchDeleting ? "spinner" : "trash",
      disabled:
        actions.isBatchDeleting ||
        actions.archivingIds.size > 0 ||
        selection.selectedIds.size === 0,
      danger: true,
      onClick: actions.handleOpenBatchConfirm,
    },
  ];

  const renderConversationRowRef = useRef<
    (conversation: ChatConversationRecord, fork: ForkRowView) => React.ReactNode
  >(() => null);
  // 稳定引用：分支行在父行展开面板内递归渲染，避免击穿 ChatConversationRow 的 memo
  const renderForkChild = useCallback(
    (node: ForkNode): React.ReactNode =>
      renderConversationRowRef.current(node.conversation, forkRowViewOf(node)),
    [],
  );
  const renderConversationRow = (
    conversation: ChatConversationRecord,
    fork: ForkRowView,
  ): React.JSX.Element => {
    const conversationId = conversation.conversationId;
    const conversationKey = list.getConversationKey(conversation);
    const isActive =
      conversationId === activeConversationId ||
      conversationKey === activeSessionKeyRef.current ||
      (activeConversationId !== undefined &&
        pendingToRealConversationIdRef.current.get(conversationKey) ===
          activeConversationId);
    return (
      <ChatConversationRow
        attentionRequiredConversationIds={attentionRequiredConversationIds}
        completedConversationIds={completedConversationIds}
        conversation={conversation}
        worktree={worktreeBindings.get(conversationId)}
        expandedWorkflowNodeConversationIds={
          tree.expandedWorkflowNodeConversationIds
        }
        isActive={isActive}
        isArchiving={actions.archivingIds.has(conversationId)}
        isDeleting={actions.deletingIds.has(conversationId)}
        isMultiSelectMode={selection.isMultiSelectMode}
        isSelected={selection.selectedIds.has(conversationId)}
        isTreeExpanded={tree.isConversationTreeExpanded(conversationId)}
        forkChildren={fork.children}
        forkParentMissing={fork.parentMissing}
        renderForkChild={renderForkChild}
        onArchive={actions.handleArchive}
        onDelete={actions.handleDelete}
        onEnterMultiSelect={selection.enterMultiSelect}
        onExport={actions.handleExport}
        onFork={actions.handleFork}
        onPin={actions.handlePin}
        onRename={actions.handleRename}
        onSelectChildConversation={handleSelectChildConversation}
        onSelectConversation={handleSelectConversationFromList}
        onSelectionBlockedChange={selection.handleSelectionBlockedChange}
        onToggleSelect={selection.handleToggleSelect}
        onToggleTree={tree.handleToggleConversationTree}
        onToggleWorkflowNode={tree.handleToggleWorkflowNode}
        onUnpin={actions.handleUnpin}
        pausedConversationIds={pausedConversationIds}
        runningConversationIds={runningConversationIds}
        streamingConversationIds={streamingConversationIds}
        subAgentConversations={
          tree.subAgentMap[conversationId] ?? EMPTY_CONVERSATION_LIST
        }
        subAgentMap={tree.subAgentMap}
        surfacedConversationIds={tree.surfacedConversationIds}
        workflowNodeConversations={
          tree.workflowNodeMap[conversationId] ?? EMPTY_CONVERSATION_LIST
        }
      />
    );
  };

  renderConversationRowRef.current = renderConversationRow;

  const renderForkRootRow = (
    forest: ForkForest,
    conversation: ChatConversationRecord,
  ): React.JSX.Element => {
    const node = forest.nodeById.get(conversation.conversationId);
    return renderConversationRow(
      conversation,
      node ? forkRowViewOf(node) : EMPTY_FORK_ROW,
    );
  };

  return (
    <div
      className={`sidebar-section chats-section ws-chats-section${
        collapse.isCollapsed ? " collapsed" : ""
      }`}
      ref={layout.sectionRef}
    >
      {selection.isMultiSelectMode ? (
        <>
          <ChatMultiSelectBar
            actions={multiSelectActions}
            allSelected={allSelected}
            headerRef={layout.headerRef}
            isExitDisabled={actions.isActionLocked}
            onExit={exitMultiSelect}
            onToggleSelectAll={
              allSelected
                ? selection.handleDeselectAll
                : selection.handleSelectAll
            }
            selectAllDisabled={actions.isActionLocked}
            selectedCount={selection.selectedIds.size}
          />
          {/* 批量删除的真实进度：弹窗之外也能持续看到，数据全部来自后端计数。 */}
          {actions.batchDeleteProgress ? (
            <div
              className="chat-import-progress chat-delete-progress-inline"
              role="status"
              aria-live="polite"
            >
              <div className="chat-import-progress-text">
                <Loader2 className="spin" size={12} aria-hidden="true" />
                <span>
                  {t("sidebar.chatMultiSelectDeletingProgress", {
                    defaultValue: "Deleting {{percent}}%",
                    values: {
                      percent: Math.round(actions.batchDeleteProgress.percent),
                    },
                  })}
                </span>
              </div>
              <div className="chat-import-progress-track" aria-hidden="true">
                <div
                  className="chat-import-progress-bar chat-delete-progress-bar"
                  style={{
                    width: `${Math.max(
                      2,
                      Math.min(100, actions.batchDeleteProgress.percent),
                    )}%`,
                  }}
                />
              </div>
            </div>
          ) : null}
          {/* 批量归档的真实进度：与批量删除共用同一套展示。 */}
          {actions.batchArchiveProgress ? (
            <div
              className="chat-import-progress chat-delete-progress-inline"
              role="status"
              aria-live="polite"
            >
              <div className="chat-import-progress-text">
                <Loader2 className="spin" size={12} aria-hidden="true" />
                <span>
                  {t("sidebar.chatMultiSelectArchivingProgress", {
                    defaultValue: "Archiving {{percent}}%",
                    values: {
                      percent: Math.round(actions.batchArchiveProgress.percent),
                    },
                  })}
                </span>
              </div>
              <div className="chat-import-progress-track" aria-hidden="true">
                <div
                  className="chat-import-progress-bar chat-delete-progress-bar"
                  style={{
                    width: `${Math.max(
                      2,
                      Math.min(100, actions.batchArchiveProgress.percent),
                    )}%`,
                  }}
                />
              </div>
            </div>
          ) : null}
        </>
      ) : (
        <ChatsSectionHeader
          archivedTotal={archived.archivedTotal}
          headerRef={layout.headerRef}
          isArchiveMode={archived.isArchiveMode}
          isCollapsed={collapse.isCollapsed}
          isImportingConversations={chatImport.isImporting}
          projectName={activeDirectory?.name ?? ""}
          onImportConversations={() =>
            void chatImport.handleImportConversations()
          }
          onToggleArchiveMode={archived.toggleArchiveMode}
          onToggleCollapsed={toggleCollapsed}
        />
      )}
      <ChatImportProgress progress={chatImport.progress} />
      <AutoDismissNotice
        durationMs={3000}
        message={chatImport.notice?.message ?? ""}
        onDismiss={chatImport.dismissNotice}
        tone={chatImport.notice?.tone ?? "success"}
      />
      {archived.isArchiveMode ? (
        <ArchivedChatHeader
          allSelected={
            archived.archivedSelectedIds.size ===
              archived.archivedConversations.length &&
            archived.archivedConversations.length > 0
          }
          archivedCount={archived.archivedConversations.length}
          hasKeyword={archived.archivedSearchInput.trim().length > 0}
          isDeleting={archived.deletingArchivedIds.size > 0}
          isMultiSelect={archived.isArchivedMultiSelect}
          isRestoring={archived.restoringIds.size > 0}
          onBatchDelete={archived.handleBatchDeleteArchived}
          onBatchRestore={() => void archived.handleBatchRestore()}
          onChangeSearch={archived.setArchivedSearchInput}
          onDeleteAll={archived.handleDeleteAllArchived}
          onDeselectAll={archived.handleArchivedDeselectAll}
          onEnterMultiSelect={archived.enterArchivedMultiSelect}
          onExitMultiSelect={archived.handleExitArchivedMultiSelect}
          onSelectAll={archived.handleArchivedSelectAll}
          searchInput={archived.archivedSearchInput}
          selectedCount={archived.archivedSelectedIds.size}
        />
      ) : null}
      <div
        className={`section-list${
          layout.isChatDragOver ? " chat-drag-over" : ""
        }${keepsSwitchingList ? " is-switching" : ""}`}
        ref={sectionListRef}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {archived.isArchiveMode ? (
          <ArchivedChatList
            archivedConversations={archived.archivedConversations}
            archivedError={archived.archivedError}
            archivedSearchInput={archived.archivedSearchInput}
            archivedSelectedIds={archived.archivedSelectedIds}
            deletingArchivedIds={archived.deletingArchivedIds}
            directoryId={directoryId}
            hasMoreArchived={archived.hasMoreArchived}
            isArchivedLoading={archived.isArchivedLoading}
            isArchivedLoadingMore={archived.isArchivedLoadingMore}
            isArchivedMultiSelect={archived.isArchivedMultiSelect}
            isSwitchingDirectory={isSwitchingDirectory}
            loadMoreRef={archived.archivedLoadMoreRef}
            onDelete={archived.handleDeleteArchived}
            onRestore={(conversation) =>
              void archived.handleRestore(conversation)
            }
            onToggleSelect={archived.handleArchivedToggleSelect}
            restoringIds={archived.restoringIds}
          />
        ) : showInitialLoading ? (
          <span className="empty-text loading">
            <span className="spin-layer">
              <Loader2 size={13} />
            </span>
            {t("sidebar.loadingWorkspaceContent", {
              defaultValue: "Loading workspace content...",
            })}
          </span>
        ) : !directoryId ? (
          <span className="empty-text">
            {t("sidebar.noActiveDirectory", {
              defaultValue: "No active directory",
            })}
          </span>
        ) : list.error ? (
          <span className="empty-text error">{list.error}</span>
        ) : contentGroups.length === 0 && pinnedGroups.length === 0 ? (
          <span className="empty-text">
            {t("sidebar.noChats", { defaultValue: "No chats" })}
          </span>
        ) : (
          <>
            {showPinnedGroup && (
              <div
                className={`chat-pinned-group${
                  isPinnedDragOver ? " chat-drag-over" : ""
                }`}
                onDragOver={handlePinnedDragOver}
                onDragLeave={handlePinnedDragLeave}
                onDrop={handlePinnedDrop}
              >
                <ChatTimeGroupList
                  collapsedGroupKeys={layout.collapsedGroupKeys}
                  getGroupLabel={layout.getGroupLabel}
                  getConversationKey={list.getConversationKey}
                  groups={pinnedGroups}
                  isMultiSelectable={selection.isMultiSelectable}
                  isMultiSelectMode={selection.isMultiSelectMode}
                  onToggleGroupCollapsed={layout.toggleGroupCollapsed}
                  onToggleGroupSelect={selection.handleToggleGroupSelect}
                  renderRow={(conversation) =>
                    renderForkRootRow(pinnedForest, conversation)
                  }
                  selectedIds={selection.selectedIds}
                />
              </div>
            )}
            <ChatTimeGroupList
              collapsedGroupKeys={layout.collapsedGroupKeys}
              getGroupLabel={layout.getGroupLabel}
              getConversationKey={list.getConversationKey}
              groups={contentGroups}
              isMultiSelectable={selection.isMultiSelectable}
              isMultiSelectMode={selection.isMultiSelectMode}
              onToggleGroupCollapsed={layout.toggleGroupCollapsed}
              onToggleGroupSelect={selection.handleToggleGroupSelect}
              renderRow={(conversation) =>
                renderForkRootRow(contentForest, conversation)
              }
              selectedIds={selection.selectedIds}
            />
            {isTailGroupCollapsed ? null : (
              <ChatListFooter
                hasMore={list.hasMore}
                isLoadingMore={list.isLoadingMore}
                sentinelRef={list.loadMoreRef}
              />
            )}
          </>
        )}
      </div>
      <ChatsSectionDialogs
        archivedDeleteProgress={archived.archivedDeleteProgress}
        archivedDeleteTarget={archived.archivedDeleteTarget}
        batchDeleteImages={actions.batchDeleteImages}
        batchDeleteMemories={actions.batchDeleteMemories}
        batchImagesCount={actions.batchImagesCount}
        batchMemoriesCount={actions.batchMemoriesCount}
        batchDeleteProgress={actions.batchDeleteProgress}
        isBatchDeleting={actions.isBatchDeleting}
        isDeletingArchived={archived.deletingArchivedIds.size > 0}
        onArchivedDeleteCancel={() => archived.setArchivedDeleteTarget(null)}
        onArchivedDeleteConfirm={() =>
          void archived.handleArchivedDeleteConfirm()
        }
        onBatchCancel={() => actions.setShowBatchConfirm(false)}
        onBatchConfirm={() => void actions.handleBatchDelete()}
        onBatchImagesChange={actions.setBatchDeleteImages}
        onBatchMemoriesChange={actions.setBatchDeleteMemories}
        selectedCount={selection.selectedIds.size}
        showBatchConfirm={actions.showBatchConfirm}
      />
    </div>
  );
}
