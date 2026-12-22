import type { ChatConversationMessage } from "./conversationTypes";
import { CHAT_MESSAGE_PAGE_SIZE } from "./conversationTypes";
import { getToolCardStyle } from "../../../../utils/toolCardStyle";

export const MIN_DYNAMIC_PAGE_SIZE = 8;
export const MAX_DYNAMIC_PAGE_SIZE = 160;

const FALLBACK_RECORD_HEIGHT_PX = 56;
const MIN_RECORD_HEIGHT_PX = 16;
const MAX_RECORD_HEIGHT_PX = 320;
const FILL_TOLERANCE_PX = 2;
const MINIMAL_ROW_SELECTOR = ".minimal-rows > .minimal-row";

export type AdaptivePagingInput = {
  container: HTMLElement;
  messages: readonly ChatConversationMessage[];
};

// 首屏/缺省页长估算依赖最近一次真实视口与记录密度
let lastViewportHeight = 0;
let lastPxPerRecord = 0;

const clampRecordHeight = (px: number): number =>
  Math.min(MAX_RECORD_HEIGHT_PX, Math.max(MIN_RECORD_HEIGHT_PX, px));

const clampPageSize = (records: number): number => {
  if (!Number.isFinite(records)) {
    return MIN_DYNAMIC_PAGE_SIZE;
  }
  return Math.min(
    MAX_DYNAMIC_PAGE_SIZE,
    Math.max(MIN_DYNAMIC_PAGE_SIZE, Math.ceil(records)),
  );
};

// tool 结果在库中独立成记录，估算页长时一并计入
const estimateLoadedRecords = (
  messages: readonly ChatConversationMessage[],
): number => messages.reduce((n, m) => n + 1 + (m.toolCalls?.length ?? 0), 0);

// 返回 px 及是否来自真实 DOM 测量
const measurePxPerRecord = (
  container: HTMLElement,
  messages: readonly ChatConversationMessage[],
): { px: number; measured: boolean } => {
  const rows = container.querySelectorAll<HTMLElement>(MINIMAL_ROW_SELECTOR);
  let totalHeight = 0;
  rows.forEach((row) => {
    if (row.offsetHeight > 0) {
      totalHeight += row.offsetHeight;
    }
  });
  const records = estimateLoadedRecords(messages);
  if (totalHeight > 0 && records > 0) {
    return { px: clampRecordHeight(totalHeight / records), measured: true };
  }
  if (lastPxPerRecord > 0) {
    return { px: clampRecordHeight(lastPxPerRecord), measured: false };
  }
  return { px: FALLBACK_RECORD_HEIGHT_PX, measured: false };
};

// 真实内容高度：.chat-area 被 flex 拉伸时 scrollHeight 会被钳到 clientHeight
export const measureChatViewportContentHeight = (
  container: HTMLElement,
): number => {
  if (container.scrollHeight > container.clientHeight + FILL_TOLERANCE_PX) {
    return container.scrollHeight;
  }
  const containerRect = container.getBoundingClientRect();
  if (containerRect.height <= 0) {
    return container.scrollHeight;
  }
  let deepestBottom = 0;
  Array.from(container.children).forEach((child) => {
    const rect = child.getBoundingClientRect();
    if (rect.height <= 0) {
      return;
    }
    const bottom = rect.bottom - containerRect.top + container.scrollTop;
    if (bottom > deepestBottom) {
      deepestBottom = bottom;
    }
  });
  if (deepestBottom <= 0) {
    return container.scrollHeight;
  }
  const paddingBottom =
    parseFloat(window.getComputedStyle(container).paddingBottom) || 0;
  return deepestBottom + paddingBottom;
};

export const isMinimalTranscriptMode = (): boolean =>
  getToolCardStyle() === "minimal";

export const rememberChatViewportMetrics = (
  container: HTMLElement,
  messages: readonly ChatConversationMessage[],
): void => {
  if (container.clientHeight > 0) {
    lastViewportHeight = container.clientHeight;
  }
  const { px, measured } = measurePxPerRecord(container, messages);
  // 未测到真实行高时不覆盖已有密度缓存
  if (measured) {
    lastPxPerRecord = px;
  }
};

// 内容不足一屏时返回补满所需记录数，已填满返回 0
export const computeFillPageSize = ({
  container,
  messages,
}: AdaptivePagingInput): number => {
  const viewport = container.clientHeight;
  if (viewport <= 0) {
    return 0;
  }
  const contentHeight = measureChatViewportContentHeight(container);
  const missing = viewport - contentHeight;
  if (missing <= FILL_TOLERANCE_PX) {
    return 0;
  }
  lastViewportHeight = viewport;
  const { px } = measurePxPerRecord(container, messages);
  return clampPageSize(Math.ceil(missing / px));
};

// 滚到顶部翻页：按约一屏内容高度换算记录数
export const computeScrollPageSize = ({
  container,
  messages,
}: AdaptivePagingInput): number => {
  const viewport = container.clientHeight;
  if (viewport <= 0) {
    return MIN_DYNAMIC_PAGE_SIZE;
  }
  const { px } = measurePxPerRecord(container, messages);
  return clampPageSize(Math.ceil(viewport / px));
};

// 首屏与缺省页长估算；非极简模式维持固定页长
export const resolveAdaptivePageSize = (): number => {
  if (!isMinimalTranscriptMode()) {
    return CHAT_MESSAGE_PAGE_SIZE;
  }
  const viewport =
    lastViewportHeight > 0
      ? lastViewportHeight
      : typeof window !== "undefined"
        ? Math.round(window.innerHeight * 0.72)
        : 800;
  const px =
    lastPxPerRecord > 0
      ? clampRecordHeight(lastPxPerRecord)
      : FALLBACK_RECORD_HEIGHT_PX;
  return clampPageSize(Math.ceil(viewport / px));
};

// 视觉进度签名：内容未增长时用于判定自动填充停滞
export const loadedWindowSignature = (
  container: HTMLElement,
  messages: readonly ChatConversationMessage[],
): string => {
  const rows = container.querySelectorAll<HTMLElement>(MINIMAL_ROW_SELECTOR);
  const firstRowKey = rows[0]?.getAttribute("data-minimal-row-key") ?? "";
  const toolCallCount = messages.reduce(
    (n, m) => n + (m.toolCalls?.length ?? 0),
    0,
  );
  return [
    String(messages.length),
    messages[0]?.id ?? "",
    String(toolCallCount),
    String(rows.length),
    firstRowKey,
  ].join(":");
};
