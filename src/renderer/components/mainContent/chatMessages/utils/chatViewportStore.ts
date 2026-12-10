import { useSyncExternalStore } from "react";
import type { RefObject } from "react";

/** 聊天视口的联动句柄：顶栏会话时间轴据此做可见高亮与跨页定位。
 *  由 ChatContent 注册（surface 为键），聊天区未挂载时对应键不存在。 */
export type ChatViewportHandle = {
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  /** 滚动容器身份 key（.chat-area 重建后必须重绑监听）。 */
  containerKey: string;
  /** 翻页加载更早消息（保留视口锚点），解析时内容位移已收敛。 */
  loadOlderMessages: (pageSize?: number) => Promise<void>;
  hasMoreMessages: boolean;
  isLoadingOlderMessages: boolean;
  shouldStickToBottomRef: RefObject<boolean>;
  isInitialBottomPositioningRef: RefObject<boolean>;
  isUserScrollIntentRef: RefObject<boolean>;
};

const handles = new Map<string, ChatViewportHandle>();
const listeners = new Set<() => void>();

const notify = (): void => {
  for (const listener of listeners) {
    listener();
  }
};

export const registerChatViewport = (
  key: string,
  handle: ChatViewportHandle,
): (() => void) => {
  handles.set(key, handle);
  notify();
  return () => {
    if (handles.get(key) !== handle) {
      return;
    }
    handles.delete(key);
    notify();
  };
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const readHandle = (key: string): ChatViewportHandle | null =>
  handles.get(key) ?? null;

/** 主聊天表面的固定键：顶栏入口始终联动主聊天区。 */
export const MAIN_CHAT_VIEWPORT = "main";

export const useChatViewport = (key: string): ChatViewportHandle | null =>
  useSyncExternalStore(
    subscribe,
    () => readHandle(key),
    () => readHandle(key),
  );
