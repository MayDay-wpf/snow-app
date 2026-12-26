import type { SubAgentSessionEvent } from "./conversationTypes";

/**
 * 仍有子代理在运行的父会话 id 集合。
 * 主会话回合结束后异步子代理可能仍在工作，这些父会话要继续留在「运行中」分组。
 */
export const collectSubAgentActiveParentIds = (
  events: Record<string, SubAgentSessionEvent>,
): Set<string> => {
  const ids = new Set<string>();
  for (const event of Object.values(events)) {
    if (event.status === "running" && event.parentConversationId) {
      ids.add(event.parentConversationId);
    }
  }
  return ids;
};
