import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryRecord,
} from "../../../preload";
import { parseDbTimestamp } from "../sidebar/mainSidebar/chatTimeGroup";

export const MAX_PROJECT_TAGS = 12;
export const MAX_PROJECT_TAG_LENGTH = 24;
export const MAX_VISIBLE_PROJECT_TAGS = 3;

export type ProjectNotificationStat = {
  runningCount: number;
  hasAttention: boolean;
};

export type ProjectNotificationGroupLike = {
  directoryId: string;
  notifications: Array<{
    isStreaming: boolean;
    isAttentionRequired: boolean;
  }>;
};

export type ProjectLibraryItem = {
  directory: WorkspaceDirectoryRecord;
  projectId: string;
  name: string;
  path: string;
  tags: string[];
  updatedAtMs: number;
  archived: boolean;
  pinned: boolean;
  runningCount: number;
  hasAttention: boolean;
  collection: ProjectCollectionRecord | null;
};

export const buildCollectionByProject = (
  collections: ProjectCollectionRecord[],
): Map<string, ProjectCollectionRecord> => {
  const result = new Map<string, ProjectCollectionRecord>();
  const ordered = [...collections].sort(
    (left, right) => left.sortOrder - right.sortOrder,
  );
  for (const collection of ordered) {
    for (const directoryId of collection.memberDirectoryIds) {
      if (!result.has(directoryId)) {
        result.set(directoryId, collection);
      }
    }
  }
  return result;
};

export const buildNotificationStats = (
  groups: ProjectNotificationGroupLike[],
): Map<string, ProjectNotificationStat> => {
  const result = new Map<string, ProjectNotificationStat>();
  for (const group of groups) {
    let runningCount = 0;
    let hasAttention = false;
    for (const notification of group.notifications) {
      if (notification.isStreaming || notification.isAttentionRequired) {
        runningCount += 1;
      }
      if (notification.isAttentionRequired) {
        hasAttention = true;
      }
    }
    if (runningCount > 0 || hasAttention) {
      result.set(group.directoryId, { runningCount, hasAttention });
    }
  }
  return result;
};

export const resolveProjectUpdatedAtMs = (
  updatedAt: string,
  frecencyLastAt: number | undefined,
): number => {
  const parsed = parseDbTimestamp(updatedAt).getTime();
  const lastAt =
    typeof frecencyLastAt === "number" && Number.isFinite(frecencyLastAt)
      ? frecencyLastAt
      : 0;
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return lastAt;
  }
  return Math.max(parsed, lastAt);
};

export const formatProjectTimestamp = (
  value: number,
  formatter: Intl.DateTimeFormat,
): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return "-";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "-";
  }
  try {
    return formatter.format(date);
  } catch {
    return "-";
  }
};
