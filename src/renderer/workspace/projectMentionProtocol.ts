import type { WorkspaceDirectoryRecord } from "../../preload";

export const PROJECT_MENTION_PREFIX = "@@project:";
export const PROJECT_MENTION_SUFFIX = "@@";

export type ProjectMentionPayload = {
  directoryId: string;
  name: string;
  path: string;
  kind: "local" | "ssh";
};

export type ProjectMentionContextRequest = {
  directoryId: string;
  memoryLimit: number;
  conversationLimit: number;
};

export type ProjectMentionContext = {
  directoryId: string;
  name: string;
  path: string;
  memorySummary: string;
  recentConversationTitles: string[];
};

export const toProjectMentionPayload = (
  directory: WorkspaceDirectoryRecord,
): ProjectMentionPayload => ({
  directoryId: directory.directoryId,
  name: directory.name,
  path: directory.path,
  kind: directory.kind,
});

export const encodeProjectMention = (payload: ProjectMentionPayload): string =>
  `${PROJECT_MENTION_PREFIX}${JSON.stringify({
    directoryId: payload.directoryId,
    name: payload.name,
    path: payload.path,
    kind: payload.kind,
  })}${PROJECT_MENTION_SUFFIX}`;

export const decodeProjectMention = (
  raw: string,
): ProjectMentionPayload | null => {
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith(PROJECT_MENTION_PREFIX) ||
    !trimmed.endsWith(PROJECT_MENTION_SUFFIX)
  ) {
    return null;
  }
  const body = trimmed.slice(
    PROJECT_MENTION_PREFIX.length,
    trimmed.length - PROJECT_MENTION_SUFFIX.length,
  );
  try {
    const parsed = JSON.parse(body) as Partial<ProjectMentionPayload>;
    const directoryId =
      typeof parsed.directoryId === "string" ? parsed.directoryId.trim() : "";
    const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
    const path = typeof parsed.path === "string" ? parsed.path.trim() : "";
    const kind = parsed.kind === "ssh" ? "ssh" : "local";
    if (!directoryId || !name) {
      return null;
    }
    return { directoryId, name, path, kind };
  } catch {
    return null;
  }
};

export const buildProjectMentionContextRequest = (
  directoryId: string,
): ProjectMentionContextRequest => ({
  directoryId,
  memoryLimit: 12,
  conversationLimit: 8,
});

const MAX_CONTEXT_CHARS = 4000;

export const buildProjectMentionContextBlock = (
  context: ProjectMentionContext,
): string => {
  const lines = [
    `<project-context directory="${context.directoryId}" name="${context.name}" path="${context.path}">`,
    context.memorySummary.trim()
      ? `memory: ${context.memorySummary.trim()}`
      : "memory: (empty)",
    context.recentConversationTitles.length > 0
      ? `recent: ${context.recentConversationTitles.join(" | ")}`
      : "recent: (empty)",
    "</project-context>",
  ];
  return lines.join("\n").slice(0, MAX_CONTEXT_CHARS);
};
