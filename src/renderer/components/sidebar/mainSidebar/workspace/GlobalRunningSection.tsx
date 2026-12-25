import { ChevronRight, MoveVertical } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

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

/** 拖动分隔条后运行中列表固定高度的持久化键；从未拖动过（或双击复位后）不存在。 */
const RUNNING_LIST_HEIGHT_STORAGE_KEY = "ws-sidebar-running-list-height";
/** 固定高度时列表的最小高度（px）：至少露出一条运行中会话。 */
const MIN_RUNNING_LIST_HEIGHT = 48;
/** 拖动时至少给下方会话区保留的高度（px）：分区标题加约三行会话。 */
const MIN_CHATS_SECTION_HEIGHT = 120;
/** 拖动位移小于该值（px）时视为单击：不改变列表高度，也不覆盖已保存的高度。 */
const DRAG_THRESHOLD = 4;

/** 解析计算样式中的长度；auto 等非像素值按 0 处理。 */
const parseCssLength = (value: string): number => {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

/** 读取上次拖动保存的列表高度；没有或非法时返回 null（保持内容自适应）。 */
const readStoredRunningListHeight = (): number | null => {
  try {
    const raw = window.localStorage.getItem(RUNNING_LIST_HEIGHT_STORAGE_KEY);
    const parsed = raw === null ? Number.NaN : Number.parseFloat(raw);
    return Number.isFinite(parsed) && parsed >= MIN_RUNNING_LIST_HEIGHT
      ? Math.round(parsed)
      : null;
  } catch {
    return null;
  }
};

/** 保存列表高度；传 null 表示恢复默认，移除持久化记录。存储不可用时忽略。 */
const writeStoredRunningListHeight = (height: number | null): void => {
  try {
    if (height === null) {
      window.localStorage.removeItem(RUNNING_LIST_HEIGHT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(
        RUNNING_LIST_HEIGHT_STORAGE_KEY,
        String(Math.round(height)),
      );
    }
  } catch {
    // 存储不可用时忽略：高度在当前会话内仍然生效
  }
};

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

  const sectionRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const resizerRef = useRef<HTMLDivElement | null>(null);
  // 进行中的拖拽的收尾函数：组件卸载时兜底清理全局监听
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  // 用户拖出来的列表高度；null 表示从未拖动，列表按内容自适应并沿用样式里的 max-height
  const [desiredListHeight, setDesiredListHeight] = useState<number | null>(
    readStoredRunningListHeight,
  );
  // 当前窗口下允许的最大列表高度：侧栏可用空间减去会话区最低保留高度
  const [maxListHeight, setMaxListHeight] = useState(Number.POSITIVE_INFINITY);

  /**
   * 列表高度上限：从列表顶边到父容器内容底边的空间，去掉分隔条占位与会话区
   * 及其后兄弟元素（工具坞、页脚）占用的空间，并给会话区保留最小高度。
   * 基准取父容器而不是会话区底边：空间不足时会话区被 min-height 压缩，底边
   * 随列表当前高度平移，以它为基准会让上限跟着当前高度走，列表每轮只收缩一点。
   */
  const measureMaxListHeight = useCallback((): number => {
    const list = listRef.current;
    const resizer = resizerRef.current;
    const container = sectionRef.current?.parentElement;
    const chatsSection = sectionRef.current?.nextElementSibling;
    if (
      !list ||
      !resizer ||
      !container ||
      !(chatsSection instanceof HTMLElement)
    ) {
      return MIN_RUNNING_LIST_HEIGHT;
    }
    const listRect = list.getBoundingClientRect();
    const resizerRect = resizer.getBoundingClientRect();
    // 列表底边到分隔条顶边是区块的 gap，分隔条整体占位 = gap + 自身高度
    const resizerSpace =
      resizerRect.height + Math.max(0, resizerRect.top - listRect.bottom);
    const containerStyle = getComputedStyle(container);
    const contentBottom =
      container.getBoundingClientRect().bottom -
      parseCssLength(containerStyle.paddingBottom) -
      parseCssLength(containerStyle.borderBottomWidth);
    // 会话区随剩余空间伸缩，只计它的上下外边距；它之后的兄弟元素不随列表伸缩，
    // 逐个累加外边距与外高。父容器是纵向 flex 容器，外边距互不折叠。
    const chatsStyle = getComputedStyle(chatsSection);
    let trailingSpace =
      parseCssLength(chatsStyle.marginTop) +
      parseCssLength(chatsStyle.marginBottom);
    for (
      let node = chatsSection.nextElementSibling;
      node;
      node = node.nextElementSibling
    ) {
      const nodeStyle = getComputedStyle(node);
      trailingSpace +=
        node.getBoundingClientRect().height +
        parseCssLength(nodeStyle.marginTop) +
        parseCssLength(nodeStyle.marginBottom);
    }
    const available =
      contentBottom -
      listRect.top -
      resizerSpace -
      trailingSpace -
      MIN_CHATS_SECTION_HEIGHT;
    return Math.max(MIN_RUNNING_LIST_HEIGHT, Math.round(available));
  }, []);

  const isListHeightFixed = desiredListHeight !== null;
  // 没有运行中任务时组件不渲染 DOM；任务出现后要重新测量上限并注册监听
  const hasRunningDom = entries.length > 0;

  // 侧栏可用空间变化（窗口缩放、上方区块折叠）后重新计算上限，固定高度只按当前
  // 空间收敛、不改写持久化值，空间恢复后仍回到用户拖出来的高度。
  useLayoutEffect(() => {
    if (!isListHeightFixed) {
      return undefined;
    }
    const container = sectionRef.current?.parentElement;
    const chatsSection = sectionRef.current?.nextElementSibling;
    if (!container || !(chatsSection instanceof HTMLElement)) {
      return undefined;
    }
    const syncMaxListHeight = (): void => {
      setMaxListHeight((prev) => {
        const next = measureMaxListHeight();
        return next === prev ? prev : next;
      });
    };
    syncMaxListHeight();
    const observer = new ResizeObserver(syncMaxListHeight);
    observer.observe(container);
    observer.observe(chatsSection);
    return () => observer.disconnect();
  }, [hasRunningDom, isListHeightFixed, measureMaxListHeight]);

  useEffect(
    () => () => {
      resizeCleanupRef.current?.();
    },
    [],
  );

  /** 实际生效的列表高度：null 表示不固定，沿用默认的内容自适应与 max-height。 */
  const listHeight =
    desiredListHeight === null
      ? null
      : Math.min(
          Math.max(desiredListHeight, MIN_RUNNING_LIST_HEIGHT),
          maxListHeight,
        );

  const resizeLabel = t("sidebar.resizeRunningSection", {
    defaultValue: "Drag to resize the running list; double-click to reset",
  });

  /** 按住分隔条拖动：分隔条跟随指针，列表高度按指针纵向位移变化，会话区随之伸缩。 */
  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      const list = listRef.current;
      if (event.button !== 0 || !list || resizeCleanupRef.current) {
        return;
      }
      event.preventDefault();

      const pointerId = event.pointerId;
      const startClientY = event.clientY;
      const startHeight = list.getBoundingClientRect().height;
      const upperBound = measureMaxListHeight();
      let latestHeight = startHeight;
      let moved = false;

      const handlePointerMove = (pointerEvent: PointerEvent): void => {
        if (pointerEvent.pointerId !== pointerId) {
          return;
        }
        const deltaY = pointerEvent.clientY - startClientY;
        // 未超过位移阈值时视为单击：不改高度，收尾时也不写入存储
        if (!moved && Math.abs(deltaY) < DRAG_THRESHOLD) {
          return;
        }
        moved = true;
        const next = startHeight + deltaY;
        latestHeight = Math.round(
          Math.min(Math.max(next, MIN_RUNNING_LIST_HEIGHT), upperBound),
        );
        setDesiredListHeight(latestHeight);
      };
      const handlePointerUp = (pointerEvent: PointerEvent): void => {
        if (pointerEvent.pointerId === pointerId) {
          cleanup();
        }
      };
      const handlePointerCancel = (pointerEvent: PointerEvent): void => {
        if (pointerEvent.pointerId === pointerId) {
          cleanup();
        }
      };
      const cleanup = (): void => {
        document.removeEventListener("pointermove", handlePointerMove);
        document.removeEventListener("pointerup", handlePointerUp);
        document.removeEventListener("pointercancel", handlePointerCancel);
        window.removeEventListener("blur", cleanup);
        document.body.classList.remove("is-ws-running-resizing");
        resizeCleanupRef.current = null;
        // 只有真正拖动过才持久化
        if (moved) {
          writeStoredRunningListHeight(latestHeight);
        }
      };

      resizeCleanupRef.current = cleanup;
      document.body.classList.add("is-ws-running-resizing");
      document.addEventListener("pointermove", handlePointerMove);
      document.addEventListener("pointerup", handlePointerUp);
      document.addEventListener("pointercancel", handlePointerCancel);
      window.addEventListener("blur", cleanup);
    },
    [measureMaxListHeight],
  );

  /** 双击分隔条：恢复默认（内容自适应、沿用样式里的 max-height），并清除持久化记录。 */
  const resetResize = useCallback((): void => {
    setDesiredListHeight(null);
    writeStoredRunningListHeight(null);
  }, []);

  if (entries.length === 0) {
    return null;
  }

  const now = new Date();

  return (
    <div className="ws-running" ref={sectionRef}>
      <div className="ws-running-header">
        <span className="ws-running-heading">{t("sidebar.globalRunning")}</span>
        <span className="ws-running-count">
          {entries.length > 99 ? "99+" : entries.length}
        </span>
      </div>
      <div
        className="ws-running-list"
        ref={listRef}
        style={
          listHeight === null
            ? undefined
            : {
                flexShrink: 0,
                height: `${listHeight}px`,
                maxHeight: "none",
              }
        }
      >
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
      {/* 运行中列表与会话区之间的分隔条：外观复用 Git 面板的 .h-resizer */}
      <div
        className="h-resizer ws-running-resizer"
        ref={resizerRef}
        role="separator"
        aria-orientation="horizontal"
        aria-label={resizeLabel}
        title={resizeLabel}
        onDoubleClick={resetResize}
        onPointerDown={startResize}
      >
        <MoveVertical className="h-resizer-icon" size={12} />
      </div>
    </div>
  );
}
