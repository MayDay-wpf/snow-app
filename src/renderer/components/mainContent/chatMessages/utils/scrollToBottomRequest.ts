type ChatScrollToBottomListener = (conversationId: string) => void;

const listeners = new Set<ChatScrollToBottomListener>();

/**
 * 请求把指定会话的聊天区滚到底部。
 *
 * 工作台 Tab 切换使用：导航到目标会话完成后广播，主聊天表面立即沉底。
 * 与 scrollMemory 的「打开时直接到底」标记配合，覆盖两种时序：
 * 1. 会话确实发生切换 → 初始定位忽略保存位置，直接到底；
 * 2. 点击的就是当前已激活的 Tab（无会话切换）→ 由本事件立即沉底。
 */
export const requestChatScrollToBottom = (conversationId: string): void => {
  const trimmed = conversationId.trim();
  if (!trimmed) {
    return;
  }
  for (const listener of [...listeners]) {
    listener(trimmed);
  }
};

export const subscribeChatScrollToBottom = (
  listener: ChatScrollToBottomListener,
): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
