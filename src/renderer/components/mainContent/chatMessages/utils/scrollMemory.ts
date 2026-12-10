const MAX_ENTRIES = 80;

const positions = new Map<string, number>();

export const saveScrollPosition = (
  conversationId: string,
  scrollTop: number,
): void => {
  if (!conversationId || !Number.isFinite(scrollTop)) {
    return;
  }
  positions.delete(conversationId);
  positions.set(conversationId, Math.max(0, scrollTop));
  if (positions.size > MAX_ENTRIES) {
    const oldest = positions.keys().next().value;
    if (oldest) {
      positions.delete(oldest);
    }
  }
};

export const readScrollPosition = (conversationId: string): number | null => {
  if (!conversationId) {
    return null;
  }
  return positions.get(conversationId) ?? null;
};

export const clearScrollPosition = (conversationId: string): void => {
  positions.delete(conversationId);
};

/** 待处理标记：下次打开该会话时直接定位到底部（工作台 Tab 切换）。 */
const forceBottomOnOpen = new Set<string>();

/** 请求打开指定会话时忽略滚动记忆、直接到底。 */
export const requestScrollToBottomOnOpen = (conversationId: string): void => {
  if (!conversationId) {
    return;
  }
  forceBottomOnOpen.add(conversationId);
};

/** 消费「打开时直接到底」标记：返回 true 表示本次定位应忽略保存位置。 */
export const consumeScrollToBottomOnOpen = (
  conversationId: string,
): boolean => {
  if (!conversationId) {
    return false;
  }
  return forceBottomOnOpen.delete(conversationId);
};
