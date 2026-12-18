import { Bot, ChevronDown, ChevronUp, CircleAlert } from "lucide-react";
import { useMemo, useState } from "react";

import { useI18n } from "../../../i18n";
import type { ChatConversationRecord } from "../../../../preload";
import { useChatConversationContext } from "../../mainContent/chatMessages";
import {
  ConversationLoadingIndicator,
  isRunningConversationStatus,
} from "./ConversationLoadingIndicator";

/** 未展开时默认可见条数；活跃 / 待确认 / 当前项优先占用，超出时全部显示。 */
const DEFAULT_VISIBLE_COUNT = 5;

/** 活跃子代理状态：排队、运行、等待输入、收尾、取消中。 */
const ACTIVE_SUB_AGENT_STATUSES = new Set([
  "queued",
  "running",
  "waiting_input",
  "finalizing",
  "cancelling",
]);

const createdAtTime = (record: ChatConversationRecord): number => {
  const time = Date.parse(record.createdAt);
  return Number.isNaN(time) ? 0 : time;
};

/** 按创建时间倒序（最新在前）；时间相同或无效时保持原顺序。 */
const sortNewestFirst = (
  records: ChatConversationRecord[],
): ChatConversationRecord[] =>
  records
    .map((record, index) => ({ record, index }))
    .sort((left, right) => {
      const delta = createdAtTime(right.record) - createdAtTime(left.record);
      return delta !== 0 ? delta : left.index - right.index;
    })
    .map(({ record }) => record);

type SubAgentListPanelProps = {
  conversations: ChatConversationRecord[];
  /** 待用户确认的子代理会话 id 集合（提问或工具授权） */
  attentionRequiredConversationIds?: Set<string>;
  onSelect?: (conversationId: string) => void;
};

/**
 * 子代理图标：固定使用 Bot 象形图标（与 Workflow 节点图标区分），
 * 只用颜色表达状态；运行中的 loading 统一由标题后的雪花指示器表达。
 * 右侧面板的会话 tab 下拉复用本函数（状态配色由各自的容器样式提供）。
 */
export function renderStatusIcon(
  status: string,
  isAttentionRequired: boolean,
): React.ReactNode {
  if (isAttentionRequired || status === "waiting_input") {
    return <CircleAlert size={11} className="sub-agent-attention" />;
  }
  const statusClass = isRunningConversationStatus(status)
    ? "sub-agent-status-running"
    : status === "completed"
      ? "sub-agent-status-completed"
      : status === "failed" || status === "interrupted"
        ? "sub-agent-status-failed"
        : status === "pending" || status === "queued"
          ? "sub-agent-status-pending"
          : "";
  return <Bot size={11} className={statusClass} />;
}

/**
 * 子代理列表面板：独立的自包含面板，拥有自己的表面背景，
 * 不依赖父级会话项的选中/悬停状态，避免嵌套背景互相冲突。
 *
 * 注意：子代理会话不允许单独删除（随父会话级联删除），
 * 因此不参与多选批量删除，列表项仅支持点击打开会话。
 *
 * 列表按创建时间倒序（最新在前）展示；默认最多显示 5 条，活跃 / 待确认的
 * 子代理与当前打开的会话强制可见（活跃超过 5 条时全部显示），其余折叠到
 * 底部「展开其余 N 个」按钮后。
 */
export function SubAgentListPanel({
  conversations,
  attentionRequiredConversationIds,
  onSelect,
}: SubAgentListPanelProps): React.JSX.Element {
  const { t } = useI18n();
  // 活动会话 id 直接从会话上下文读取（而不是由每个会话项透传）：它变化时只让
  // 这些正在渲染的面板重渲染，不会波及整张侧边栏列表的每一行。
  const { activeConversationId } = useChatConversationContext();
  const [showAll, setShowAll] = useState(false);

  const ordered = useMemo(
    () => sortNewestFirst(conversations),
    [conversations],
  );

  const visible = useMemo(() => {
    if (showAll || ordered.length <= DEFAULT_VISIBLE_COUNT) {
      return ordered;
    }
    // 必显集合：活跃 / 待确认 / 当前项，全部保留，不占 5 条上限的名额。
    const mustShowIds = new Set<string>();
    for (const subAgent of ordered) {
      const isAttentionRequired =
        subAgent.subAgentStatus === "waiting_input" ||
        (attentionRequiredConversationIds?.has(subAgent.conversationId) ??
          false);
      if (
        subAgent.conversationId === activeConversationId ||
        ACTIVE_SUB_AGENT_STATUSES.has(subAgent.subAgentStatus) ||
        isAttentionRequired
      ) {
        mustShowIds.add(subAgent.conversationId);
      }
    }
    // 必显不足 5 条时，用最新的非必显项补足到 5 条；必显已满 5 条时不再补充。
    const visibleIds = new Set(mustShowIds);
    let remainingSlots = DEFAULT_VISIBLE_COUNT - visibleIds.size;
    for (const subAgent of ordered) {
      if (remainingSlots <= 0) {
        break;
      }
      if (visibleIds.has(subAgent.conversationId)) {
        continue;
      }
      visibleIds.add(subAgent.conversationId);
      remainingSlots -= 1;
    }
    return ordered.filter((subAgent) =>
      visibleIds.has(subAgent.conversationId),
    );
  }, [
    ordered,
    showAll,
    activeConversationId,
    attentionRequiredConversationIds,
  ]);

  const hiddenCount = ordered.length - visible.length;
  const totalLabel = t("sidebar.subAgentList.total", {
    defaultValue: "{{count}} sub-agents in total",
    values: { count: ordered.length },
  });

  const handleItemClick = (
    event: React.MouseEvent,
    conversationId: string,
  ): void => {
    // 面板是独立交互区域，阻止点击事件继续冒泡
    event.stopPropagation();
    onSelect?.(conversationId);
  };

  const attentionDescription = t("sidebar.chatStatusWaitingForReviewOrInput", {
    defaultValue: "Waiting for review or input",
  });
  const runningDescription = t("sidebar.chatStatusRunning", {
    defaultValue: "Running",
  });

  return (
    <div className="sub-agent-list-panel">
      {visible.map((subAgent) => {
        const isAttentionRequired =
          subAgent.subAgentStatus === "waiting_input" ||
          (attentionRequiredConversationIds?.has(subAgent.conversationId) ??
            false);
        const summaryLabel = subAgent.summary || subAgent.title;
        const agentLabel = subAgent.subAgentName;
        return (
          <div
            key={subAgent.conversationId}
            className={`sub-agent-list-item${
              subAgent.conversationId === activeConversationId ? " active" : ""
            }`}
            onClick={(event) => handleItemClick(event, subAgent.conversationId)}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                event.stopPropagation();
                onSelect?.(subAgent.conversationId);
              }
            }}
          >
            <span className="sub-agent-list-icon">
              {renderStatusIcon(subAgent.subAgentStatus, isAttentionRequired)}
            </span>
            <span className="sub-agent-list-name-row">
              <span className="sub-agent-list-name" title={summaryLabel}>
                {summaryLabel ||
                  agentLabel ||
                  t("sidebar.subAgent", { defaultValue: "Sub-agent" })}
              </span>
              {isAttentionRequired && (
                <span
                  className="chat-item-status-label attention-required"
                  title={attentionDescription}
                  aria-label={attentionDescription}
                >
                  {t("sidebar.chatStatusNeedsAction", {
                    defaultValue: "Needs action",
                  })}
                </span>
              )}
            </span>
            {isRunningConversationStatus(subAgent.subAgentStatus) &&
            !isAttentionRequired ? (
              <ConversationLoadingIndicator label={runningDescription} />
            ) : null}
          </div>
        );
      })}
      {hiddenCount > 0 ? (
        <button
          type="button"
          className="sub-agent-list-more"
          title={totalLabel}
          onClick={() => setShowAll(true)}
        >
          <ChevronDown size={11} aria-hidden="true" />
          {t("sidebar.subAgentList.showMore", {
            defaultValue: "Show {{count}} more",
            values: { count: hiddenCount },
          })}
        </button>
      ) : showAll && ordered.length > DEFAULT_VISIBLE_COUNT ? (
        <button
          type="button"
          className="sub-agent-list-more"
          title={totalLabel}
          onClick={() => setShowAll(false)}
        >
          <ChevronUp size={11} aria-hidden="true" />
          {t("sidebar.subAgentList.showFewer", {
            defaultValue: "Show fewer",
          })}
        </button>
      ) : null}
    </div>
  );
}
