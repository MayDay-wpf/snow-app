import type {
  ProjectCollectionRecord,
  WorkspaceDirectoryRecord,
} from "../../../preload";
import type { TranslateOptions } from "../../i18n/translate";
import { parseDbTimestamp } from "../sidebar/mainSidebar/chatTimeGroup";

export const MAX_PROJECT_TAGS = 12;
export const MAX_PROJECT_TAG_LENGTH = 24;

export type ProjectEnvironmentKind = "local" | "ssh" | "wsl";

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

export const resolveProjectEnvironmentKind = (
  directory: Pick<WorkspaceDirectoryRecord, "kind" | "path">,
): ProjectEnvironmentKind => {
  if (directory.kind === "ssh") {
    return "ssh";
  }
  const path = (directory.path ?? "").trim().toLowerCase();
  if (
    path.startsWith("\\\\wsl$") ||
    path.startsWith("\\\\wsl.localhost") ||
    path.startsWith("//wsl$") ||
    path.startsWith("//wsl.localhost")
  ) {
    return "wsl";
  }
  return "local";
};

export const formatProjectRelativeTime = (
  value: number,
  now: number,
  t: (key: string, options?: TranslateOptions) => string,
): string => {
  if (!Number.isFinite(value) || value <= 0) {
    return "-";
  }
  const reference = Number.isFinite(now) ? now : Date.now();
  const diff = Math.max(0, reference - value);
  if (diff < 60_000) {
    return t("projectLibrary.relativeJustNow");
  }
  if (diff < 3_600_000) {
    return t("projectLibrary.relativeMinutes", {
      values: { count: Math.max(1, Math.floor(diff / 60_000)) },
    });
  }
  if (diff < 86_400_000) {
    return t("projectLibrary.relativeHours", {
      values: { count: Math.floor(diff / 3_600_000) },
    });
  }
  return t("projectLibrary.relativeDays", {
    values: { count: Math.floor(diff / 86_400_000) },
  });
};
