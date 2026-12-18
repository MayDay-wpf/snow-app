import { ChevronRight } from "lucide-react";
import { useMemo, useRef } from "react";

import type { ChatConversationRecord } from "../../../../../preload";
import { useI18n } from "../../../../i18n";
import { useChatConversationContext } from "../../../mainContent/chatMessages";
import {
  formatTimeLabel,
  getTimeGroup,
  parseDbTimestamp,
} from "../chatTimeGroup";
import { useConversationTree } from "../chats/useConversationTree";
import { LazyCollapse } from "../LazyCollapse";
import { SubAgentListPanel } from "../SubAgentListPanel";
import {
  type CrossProjectNotification,
  type CrossProjectNotificationGroup,
} from "../useCrossProjectNotifications";
import { WorkflowNodeListPanel } from "../WorkflowNodeListPanel";
import "./workspaceSidebar.css";

type GlobalRunningSectionProps = {
  groups: CrossProjectNotificationGroup[];
  activeConversationId?: string;
  onOpenNotification: (
    group: CrossProjectNotificationGroup,
    notification: CrossProjectNotification,
  ) => void;
  /** 打开运行中会话的子代理 / Workflow 节点（跨项目会先切换项目）。 */
  onOpenConversation: (directoryId: string, conversationId: string) => void;
};

type RunningEntry = {
  group: CrossProjectNotificationGroup;
  notification: CrossProjectNotification;
};

/** 空列表常量：避免无子层时每次渲染新建数组。 */
const EMPTY_CONVERSATIONS: ChatConversationRecord[] = [];

const priorityOf = (notification: CrossProjectNotification): number => {
  if (notification.isAttentionRequired) {
    return 0;
  }
  if (notification.isStreaming) {
    return 1;
  }
  if (notification.isCompleted) {
    return 2;
  }
  return 3;
};

const statusClassOf = (notification: CrossProjectNotification): string => {
  if (notification.isAttentionRequired) {
    return "is-attention";
  }
  if (notification.isStreaming) {
    return "is-streaming";
  }
  if (notification.isCompleted) {
    return "is-completed";
  }
  return "is-idle";
};

/** 行渲染 key：新会话迁移为真实 id 后继续沿用 pending 槽位 key，条目原地
 *  更新内容而不是重挂（重挂会重置标题流光，看起来像刷了一次）。 */
const stableRowKeyOf = (
  pendingToReal: Map<string, string>,
  conversationId: string,
): string => {
  for (const [pendingKey, realId] of pendingToReal) {
    if (realId === conversationId) {
      return pendingKey;
    }
  }
  return conversationId;
};

export function GlobalRunningSection({
  groups,
  activeConversationId,
  onOpenNotification,
  onOpenConversation,
}: GlobalRunningSectionProps): React.JSX.Element | null {
  const { t } = useI18n();
  const {
    attentionRequiredConversationIds,
    streamingConversationIds,
    conversationListVersion,
    conversationTreeVersion,
    subAgentSessionEvents,
    upsertedConversation,
    pendingToRealConversationIdRef,
  } = useChatConversationContext();

  const entries = useMemo(() => {
    const list: RunningEntry[] = [];
    for (const group of groups) {
      for (const notification of group.notifications) {
        list.push({ group, notification });
      }
    }
    list.sort((left, right) => {
      const priorityDelta =
        priorityOf(left.notification) - priorityOf(right.notification);
      if (priorityDelta !== 0) {
        return priorityDelta;
      }
      const leftTime = parseDbTimestamp(
        left.notification.conversation.updatedAt,
      ).getTime();
      const rightTime = parseDbTimestamp(
        right.notification.conversation.updatedAt,
      ).getTime();
      return rightTime - leftTime;
    });
    return list;
  }, [groups]);

  // 运行中区块内的会话同样要能展开子代理 / Workflow 节点：查询本身与项目
  // 无关（按父会话 id 直接取），复用侧栏会话树的数据加载与自动展开逻辑。
  const runningConversations = useMemo(() => {
    const byId = new Map<string, ChatConversationRecord>();
    for (const entry of entries) {
      const { conversation } = entry.notification;
      byId.set(conversation.conversationId, conversation);
    }
    return [...byId.values()];
  }, [entries]);
  const conversationsRef =
    useRef<ChatConversationRecord[]>(runningConversations);
  conversationsRef.current = runningConversations;
  const conversationsKey = useMemo(
    () =>
      runningConversations
        .map((item) => item.conversationId)
        .sort()
        .join("\u0000"),
    [runningConversations],
  );
  const runningConversationIds = useMemo(
    () =>
      new Set([
        ...streamingConversationIds,
        ...attentionRequiredConversationIds,
      ]),
    [streamingConversationIds, attentionRequiredConversationIds],
  );
  const tree = useConversationTree({
    conversationsRef,
    conversationIdsKey: conversationsKey,
    conversationListVersion,
    conversationTreeVersion,
    upsertedConversationTimestamp: upsertedConversation?.timestamp,
    subAgentSessionEvents,
    activeConversationId,
    attentionRequiredConversationIds,
    runningConversationIds,
  });

  if (entries.length === 0) {
    return null;
  }

  const now = new Date();

  return (
    <div className="ws-running">
      <div className="ws-running-header">
        <span className="ws-running-heading">{t("sidebar.globalRunning")}</span>
        <span className="ws-running-count">
          {entries.length > 99 ? "99+" : entries.length}
        </span>
      </div>
      <div className="ws-running-list">
        {entries.map(({ group, notification }) => {
          const conversation = notification.conversation;
          const conversationId = conversation.conversationId;
          const workflowNodes =
            tree.workflowNodeMap[conversationId] ?? EMPTY_CONVERSATIONS;
          const subAgents =
            tree.subAgentMap[conversationId] ?? EMPTY_CONVERSATIONS;
          const hasTreeChildren =
            workflowNodes.length > 0 || subAgents.length > 0;
          const isTreeExpanded =
            tree.isConversationTreeExpanded(conversationId);
          const childDirectoryId =
            conversation.directoryId || group.directoryId;
          const displayName =
            conversation.summary ||
            conversation.title ||
            t("sidebar.untitledChat", { defaultValue: "Untitled" });
          const parsedDate = parseDbTimestamp(conversation.updatedAt);
          const hasValidTime =
            !Number.isNaN(parsedDate.getTime()) && parsedDate.getTime() > 0;
          const timeLabel = hasValidTime
            ? getTimeGroup(parsedDate, now) === "yesterday"
              ? t("sidebar.chatTimeYesterday", {
                  defaultValue: "Yesterday",
                })
              : formatTimeLabel(parsedDate, now, t)
            : "";
          const openTitle = `${group.directoryName} · ${displayName}`;
          const treeToggleLabel =
            subAgents.length > 0
              ? t("sidebar.toggleConversationTreeWithCount", {
                  defaultValue:
                    "Toggle sub-agents and workflow nodes ({{count}} sub-agents)",
                  values: { count: subAgents.length },
                })
              : t("sidebar.toggleConversationTree", {
                  defaultValue: "Toggle sub-agents and workflow nodes",
                });

          return (
            <div
              key={`${group.directoryId}:${stableRowKeyOf(
                pendingToRealConversationIdRef.current,
                conversationId,
              )}`}
              className="ws-running-item"
            >
              <button
                type="button"
                className={`ws-running-row${
                  conversationId === activeConversationId ? " is-active" : ""
                }`}
                onClick={() => onOpenNotification(group, notification)}
                title={openTitle}
                aria-label={openTitle}
              >
                {hasTreeChildren ? (
                  <span
                    className="ws-running-expand"
                    role="button"
                    tabIndex={-1}
                    aria-expanded={isTreeExpanded}
                    aria-label={treeToggleLabel}
                    title={treeToggleLabel}
                    onClick={(event) => {
                      event.stopPropagation();
                      tree.handleToggleConversationTree(conversationId);
                    }}
                  >
                    <ChevronRight
                      size={11}
                      className={isTreeExpanded ? "expanded" : ""}
                    />
                  </span>
                ) : null}
                <span
                  aria-hidden="true"
                  className={`ws-running-dot ${statusClassOf(notification)}`}
                />
                {/* 运行中标题走流光：复用经典会话行的合成器实现（纯 transform，
                    切换会话时不会像 background-position 那样停转） */}
                <span
                  className={`ws-running-title${
                    notification.isStreaming
                      ? " chat-item-title-text--shimmer"
                      : ""
                  }`}
                >
                  {displayName}
                  {notification.isStreaming ? (
                    <span
                      className="chat-item-title-shimmer-window"
                      aria-hidden="true"
                    >
                      <span className="chat-item-title-shimmer-text">
                        {displayName}
                      </span>
                    </span>
                  ) : null}
                </span>
                {timeLabel ? (
                  <span className="ws-running-time">{timeLabel}</span>
                ) : null}
              </button>
              <LazyCollapse
                open={hasTreeChildren && isTreeExpanded}
                renderContent={() => (
                  <>
                    {workflowNodes.length > 0 ? (
                      <WorkflowNodeListPanel
                        conversations={workflowNodes}
                        attentionRequiredConversationIds={
                          attentionRequiredConversationIds
                        }
                        streamingConversationIds={streamingConversationIds}
                        subAgentMap={tree.subAgentMap}
                        expandedNodeIds={
                          tree.expandedWorkflowNodeConversationIds
                        }
                        onToggleNode={tree.handleToggleWorkflowNode}
                        onSelect={(childId) =>
                          onOpenConversation(childDirectoryId, childId)
                        }
                      />
                    ) : null}
                    {subAgents.length > 0 ? (
                      <SubAgentListPanel
                        conversations={subAgents}
                        attentionRequiredConversationIds={
                          attentionRequiredConversationIds
                        }
                        onSelect={(childId) =>
                          onOpenConversation(childDirectoryId, childId)
                        }
                      />
                    ) : null}
                  </>
                )}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
