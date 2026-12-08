import { useMemo } from "react";

import { useI18n } from "../../../../i18n";
import {
  formatTimeLabel,
  getTimeGroup,
  parseDbTimestamp,
} from "../chatTimeGroup";
import type {
  CrossProjectNotification,
  CrossProjectNotificationGroup,
} from "../useCrossProjectNotifications";
import "./workspaceSidebar.css";

type GlobalRunningSectionProps = {
  groups: CrossProjectNotificationGroup[];
  activeConversationId?: string;
  onOpenNotification: (
    group: CrossProjectNotificationGroup,
    notification: CrossProjectNotification,
  ) => void;
};

type RunningEntry = {
  group: CrossProjectNotificationGroup;
  notification: CrossProjectNotification;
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

export function GlobalRunningSection({
  groups,
  activeConversationId,
  onOpenNotification,
}: GlobalRunningSectionProps): React.JSX.Element | null {
  const { t } = useI18n();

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

          return (
            <button
              key={`${group.directoryId}:${conversation.conversationId}`}
              type="button"
              className={`ws-running-row${
                conversation.conversationId === activeConversationId
                  ? " is-active"
                  : ""
              }`}
              onClick={() => onOpenNotification(group, notification)}
              title={openTitle}
              aria-label={openTitle}
            >
              <span
                aria-hidden="true"
                className={`ws-running-dot ${statusClassOf(notification)}`}
              />
              <span className="ws-running-title">{displayName}</span>
              {timeLabel ? (
                <span className="ws-running-time">{timeLabel}</span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
