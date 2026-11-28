import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ChevronDown,
  ChevronUp,
  CornerDownLeft,
  MessageSquare,
  Search,
  X,
} from "lucide-react";
import { useI18n } from "../../../../i18n";
import type { UserMessageSummary } from "../../../../../preload";
import { ContentChips } from "../../chatInput/ContentChips";
import {
  parseContentSegments,
  summarizeContentAsPlainText,
  type ContentSegment,
} from "../../chatInput/fileTagUtils";
import {
  formatTimeLabel,
  parseDbTimestamp,
} from "../../../sidebar/mainSidebar/chatTimeGroup";
import { ChatHistorySkeleton } from "./ChatHistorySkeleton";
import { shortcutEvents } from "../../../shortcutEvents";
import {
  buildHighlightSnippet,
  matchSearchTerms,
  normalizeForSearch,
  parseSearchTerms,
  type HighlightSnippet,
  type MatchRange,
} from "./userMessageSearch";

type RefValue<T> = { current: T };

type UserMessageRailProps = {
  conversationId: string | undefined;
  scrollContainerRef: React.RefObject<HTMLDivElement | null>;
  /** 滚动容器身份 key（.chat-area 的 React key）：容器整体重建后必须重绑监听。 */
  containerKey: string;
  /** Triggers paginated loading of older messages. Called repeatedly until the
   *  target message enters the DOM. The loader preserves the viewport anchor
   *  (content must not shift while pages are prepended) and resolves only after
   *  that restore has converged, so the next round never races the correction. */
  loadOlderMessages: (pageSize?: number) => Promise<void>;
  /** Whether older messages are currently being fetched. */
  isLoadingOlderMessages: boolean;
  /** Whether more historical messages remain unloaded. */
  hasMoreMessages: boolean;
  /** Monotonically increasing version counter that bumps on every message
   *  operation (send, receive, rollback, compaction, page-load). Used as the
   *  sole dependency for re-fetching the user-message list so the rail always
   *  reflects the true DB state. */
  conversationVersion: number;
  /** Ref to the chat-area's shouldStickToBottom flag. The rail sets this to
   *  false before loading older messages so the ResizeObserver / scroll-pin
   *  logic does not yank the viewport back to the bottom while we are trying
   *  to navigate to an earlier message. */
  shouldStickToBottomRef: RefValue<boolean>;
  /** Ref mirroring ChatContent's isInitialBottomPositioningRef. The rail
   *  resets this to false so deriveFollowStateFromScroll stops forcing
   *  shouldStickToBottom=true during the initial-bottom-positioning phase. */
  isInitialBottomPositioningRef: RefValue<boolean>;
  /** Ref mirroring ChatContent's isUserScrollIntentRef. The rail sets this to
   *  true to mark a user-initiated navigation, so the scroll-follow logic
   *  respects our programmatic scroll instead of pinning to the bottom. */
  isUserScrollIntentRef: RefValue<boolean>;
};

/** Find the DOM element for a given message id. The VirtualizedMessage
 *  wrapper carries data-message-id on a permanently-mounted node, so this
 *  works even when the message is virtualized out to a placeholder. */
const findMessageElement = (
  container: HTMLElement,
  messageId: string,
): HTMLElement | null => {
  return container.querySelector<HTMLElement>(
    `[data-message-id="${CSS.escape(messageId)}"]`,
  );
};

/** Wait for the next animation frame. */
const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()));

/** 可视高亮计算的最小间隔：滚动期间每帧构建 DOM 索引并读取几何没有必要，
 *  尾部定时器保证滚动停止后的最后一次计算仍会执行。 */
const VISIBILITY_COMPUTE_INTERVAL_MS = 120;

/** 快滚判定（px/ms）：超过它就不做可见高亮计算——每次计算都要读一整列消息
 *  的几何，快滚时布局每帧都是脏的，强制同步布局会直接把滚动打成掉帧。 */
const VISIBILITY_FAST_SCROLL_PX_PER_MS = 1.2;

/** 同会话内版本号成串变化时合并重拉（长会话单次拉取可达上百毫秒）。 */
const USER_MESSAGES_REFETCH_DELAY_MS = 200;

/** 排序方案的持久化键：各会话通用，重启后沿用上次选择。 */
const RAIL_ORDER_STORAGE_KEY = "snow:chat:user-message-rail-order";

/** newest = 最新在上（默认，从当前位置往上翻历史顺手）；oldest = 最早在上。 */
type RailOrder = "newest" | "oldest";

const readRailOrder = (): RailOrder =>
  window.localStorage.getItem(RAIL_ORDER_STORAGE_KEY) === "oldest"
    ? "oldest"
    : "newest";

/** 定位翻页页长：逐轮翻倍，目标越远轮次越少；上限防一次挂载过多消息。 */
const LOCATE_PAGE_SIZE_MIN = 20;
const LOCATE_PAGE_SIZE_MAX = 160;
const LOCATE_MAX_LOAD_ROUNDS = 400;
/** 落位判定：连续若干帧位置与 scrollHeight 不变即视为稳定。 */
const LOCATE_STABLE_FRAMES = 5;
const LOCATE_SETTLE_MAX_FRAMES = 90;

const CHIP_TAG_MARKERS = [
  "@@selection:",
  "@@file-selection:",
  "@@file:",
  "@@dir:",
  "@@image:",
  "@@commit:",
  "@@change:",
  "@@text-snippet:",
  "@@review:",
  "@@element:",
  "@@web:",
  "@@conversation:",
  "@@command:",
  "@@annotation:",
  "@@skill:",
  "@@plugin:",
  "@@workflow:",
];

type RailItemData = {
  id: string;
  isContextCompaction: boolean;
  summary: string;
  /** 含 chip 标签时的解析结果，否则为 null（走纯文本摘要）。 */
  segments: ContentSegment[] | null;
  /** 搜索归一化文本：摘要在前（命中区间可直接映射回摘要）+ chip 标签的可读字段。 */
  searchText: string;
  createdAt: Date;
};

/** 把 chip 分段里的可读字符串拼进搜索文本（文件路径、网页标题、引用摘要等）。 */
const segmentSearchText = (segment: ContentSegment): string => {
  if (segment.type === "text") {
    return segment.content;
  }
  return Object.values(segment.tag as Record<string, unknown>)
    .filter((value): value is string => typeof value === "string")
    .join(" ");
};

type RailItemCacheEntry = {
  content: string;
  isContextCompaction: boolean;
  data: RailItemData;
};

const deriveRailItem = (msg: UserMessageSummary): RailItemData => {
  const isContextCompaction = Boolean(msg.isContextCompaction);
  const hasChips =
    !isContextCompaction &&
    CHIP_TAG_MARKERS.some((marker) => msg.content.includes(marker));
  const summary = summarizeContentAsPlainText(msg.content);
  const segments = hasChips ? parseContentSegments(msg.content) : null;
  const searchText = normalizeForSearch(
    [summary, ...(segments?.map(segmentSearchText) ?? [])].join(" "),
  );
  return {
    id: msg.id,
    isContextCompaction,
    summary,
    segments,
    searchText,
    createdAt: parseDbTimestamp(msg.createdAt),
  };
};

/** 列表项摘要的展示上限：两行截断由 CSS 完成，超长原文不必整段进 DOM。 */
const ITEM_LABEL_MAX_LENGTH = 160;

/** 把片段按命中区间切成普通文本与 <mark> 交替的节点。 */
const renderHighlighted = (snippet: HighlightSnippet): React.ReactNode[] => {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of snippet.ranges) {
    if (start > cursor) {
      nodes.push(snippet.text.slice(cursor, start));
    }
    nodes.push(
      <mark key={start} className="user-message-rail-match">
        {snippet.text.slice(start, end)}
      </mark>,
    );
    cursor = end;
  }
  if (cursor < snippet.text.length) {
    nodes.push(snippet.text.slice(cursor));
  }
  return nodes;
};

/** 视口内（目标附近）是否还有虚拟化占位符：从目标向两侧扫，越出视口即停，
 *  只读取少量节点的几何。 */
const hasPlaceholderInViewport = (
  container: HTMLElement,
  target: HTMLElement,
  viewportTop: number,
  viewportBottom: number,
): boolean => {
  const nodes = Array.from(
    container.querySelectorAll<HTMLElement>("[data-message-id]"),
  );
  const start = nodes.indexOf(target);
  if (start < 0) {
    return false;
  }
  for (let i = start + 1; i < nodes.length; i++) {
    const rect = nodes[i].getBoundingClientRect();
    if (rect.top >= viewportBottom) break;
    if (
      rect.bottom > viewportTop &&
      nodes[i].classList.contains("is-placeholder")
    ) {
      return true;
    }
  }
  for (let i = start - 1; i >= 0; i--) {
    const rect = nodes[i].getBoundingClientRect();
    if (rect.bottom <= viewportTop) break;
    if (
      rect.top < viewportBottom &&
      nodes[i].classList.contains("is-placeholder")
    ) {
      return true;
    }
  }
  return false;
};

type RailItemProps = {
  item: RailItemData;
  index: number;
  isVisible: boolean;
  /** 键盘搜索当前高亮项（与「滚动可见」高亮是两套语义）。 */
  isActive: boolean;
  /** 搜索命中区间（基于 searchText，摘要部分可直接高亮）；非搜索态为 null。 */
  highlight: MatchRange[] | null;
  timeLabel: string;
  compactionLabel: string;
  onSelect: (messageId: string) => Promise<void>;
};

const RailItem = memo(
  ({
    item,
    index,
    isVisible,
    isActive,
    highlight,
    timeLabel,
    compactionLabel,
    onSelect,
  }: RailItemProps): React.JSX.Element => {
    const { summary } = item;
    const itemLabel = item.isContextCompaction
      ? compactionLabel
      : summary.length > 0
        ? summary.slice(0, ITEM_LABEL_MAX_LENGTH)
        : `#${index + 1}`;
    // 命中落在摘要里时改用「命中处片段 + 高亮」，否则命中位置可能被两行截断藏掉；
    // 只命中 chip 隐藏字段（如完整路径）时保留 chip 展示。
    const snippet =
      highlight &&
      !item.isContextCompaction &&
      highlight.some(([start]) => start < summary.length)
        ? buildHighlightSnippet(summary, highlight)
        : null;
    return (
      <button
        type="button"
        id={`user-message-rail-option-${item.id}`}
        role="option"
        aria-selected={isActive}
        data-rail-index={index}
        className={`user-message-rail-popover-item${
          isVisible ? " is-visible" : ""
        }${isActive ? " is-active" : ""}`}
        onClick={() => void onSelect(item.id)}
        title={item.isContextCompaction ? itemLabel : summary}
      >
        <span className="user-message-rail-popover-item-index">
          {index + 1}
        </span>
        <span className="user-message-rail-popover-item-text">
          {snippet ? (
            renderHighlighted(snippet)
          ) : item.segments ? (
            <ContentChips segments={item.segments} />
          ) : (
            itemLabel
          )}
        </span>
        {timeLabel ? (
          <span className="user-message-rail-popover-item-time">
            {timeLabel}
          </span>
        ) : null}
      </button>
    );
  },
);

RailItem.displayName = "RailItem";

export const UserMessageRail = memo(
  ({
    conversationId,
    scrollContainerRef,
    containerKey,
    loadOlderMessages,
    isLoadingOlderMessages,
    hasMoreMessages,
    conversationVersion,
    shouldStickToBottomRef,
    isInitialBottomPositioningRef,
    isUserScrollIntentRef,
  }: UserMessageRailProps): React.JSX.Element | null => {
    const { t } = useI18n();
    const [userMessages, setUserMessages] = useState<UserMessageSummary[]>([]);
    const [railOrder, setRailOrder] = useState<RailOrder>(readRailOrder);
    const [hovered, setHovered] = useState(false);
    /** 快捷键回调里读最新打开状态（回调注册一次，state 会过期）。 */
    const hoveredRef = useRef(hovered);
    hoveredRef.current = hovered;
    const [loading, setLoading] = useState(false);
    // 本地搜索：列表数据本身就是全量用户消息摘要（listUserMessages），
    // 过滤在渲染层完成，不额外请求后端；点击结果复用现有翻页定位。
    const [query, setQuery] = useState("");
    const [activeIndex, setActiveIndex] = useState(0);
    /** 方向键浏览过：无搜索词时也显示键盘高亮（关闭面板后复位）。 */
    const [keyboardNav, setKeyboardNav] = useState(false);
    const queryRef = useRef(query);
    queryRef.current = query;
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    /** 点击图标打开面板时置位：等面板提交后再聚焦，避免 hover 打开也抢焦点。 */
    const focusSearchOnOpenRef = useRef(false);
    const [popoverPos, setPopoverPos] = useState<{
      top: number;
      left: number;
    } | null>(null);
    const [popoverHeight, setPopoverHeight] = useState<number>(0);
    /** 搜索框是否持有焦点：为 true 时鼠标移出（含移到 IME 候选窗）不关闭面板。 */
    const searchLockedRef = useRef(false);
    /** IME 组合输入中（拼音尚未上屏）：期间任何鼠标离开都不关闭面板。 */
    const composingRef = useRef(false);
    const [visibleUserIndices, setVisibleUserIndices] = useState<Set<number>>(
      new Set(),
    );
    // 定位遮罩：目标消息还在未加载的分页里时置位。翻页过程中消息区被隐藏、
    // 由骨架屏接管视觉，避免「翻页期间轻微抖动 + 最后一帧瞬间跳走」的观感。
    const [locating, setLocating] = useState(false);
    const [locateRect, setLocateRect] = useState<{
      top: number;
      left: number;
      width: number;
      height: number;
    } | null>(null);
    // 定位在途标志：期间忽略新的点击，防止两轮定位互相踩踏、遮罩被先结束
    // 的一轮提前撤下（回调闭包里读 state 会拿到快照，必须走 ref）。
    const locatingRef = useRef(false);
    // 遮罩类挂在滚动容器的真实 DOM 上（与 is-wheelscrolling 等同类做法），
    // 卸载清理时 ref 可能已被 React 置空，因此单独存一份元素引用。
    const locateContainerRef = useRef<HTMLElement | null>(null);
    const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const railRef = useRef<HTMLDivElement | null>(null);
    const popoverRef = useRef<HTMLDivElement | null>(null);
    const userMessagesRef = useRef<UserMessageSummary[]>([]);
    // 定位循环要连续翻多页：props 在回调闭包里是快照，翻页期间
    // hasMoreMessages 变为 false 后必须立刻停止续页，否则会白等兜底超时。
    const hasMoreMessagesRef = useRef(hasMoreMessages);
    const isLoadingOlderMessagesRef = useRef(isLoadingOlderMessages);
    hasMoreMessagesRef.current = hasMoreMessages;
    isLoadingOlderMessagesRef.current = isLoadingOlderMessages;

    // Fetch all user messages from the Rust backend on version bumps and
    // conversation switches. 会话切换立即拉取；同会话的版本号成串变化合并
    // 为一次；定位翻页期间每页都会 bump，暂停拉取，结束后补一次。
    const fetchedConversationIdRef = useRef<string | undefined>(undefined);
    const fetchedVersionRef = useRef<number>(-1);
    useEffect(() => {
      if (!conversationId) {
        fetchedConversationIdRef.current = undefined;
        fetchedVersionRef.current = -1;
        setUserMessages([]);
        userMessagesRef.current = [];
        return;
      }
      if (locating) {
        return;
      }
      const isSameConversation =
        fetchedConversationIdRef.current === conversationId;
      if (
        isSameConversation &&
        fetchedVersionRef.current === conversationVersion
      ) {
        return;
      }

      let cancelled = false;
      const fetchList = (): void => {
        setLoading(true);
        window.snow
          .listUserMessages(conversationId)
          .then((fetchedMessages) => {
            if (cancelled) return;
            fetchedConversationIdRef.current = conversationId;
            fetchedVersionRef.current = conversationVersion;
            setUserMessages(fetchedMessages);
            userMessagesRef.current = fetchedMessages;
          })
          .catch(() => {
            if (cancelled) return;
            setUserMessages([]);
            userMessagesRef.current = [];
          })
          .finally(() => {
            if (!cancelled) setLoading(false);
          });
      };

      if (!isSameConversation) {
        fetchList();
        return () => {
          cancelled = true;
        };
      }
      const timer = window.setTimeout(
        fetchList,
        USER_MESSAGES_REFETCH_DELAY_MS,
      );
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }, [conversationId, conversationVersion, locating]);

    // 定位结束后补一次可见高亮计算（定位期间计算被跳过）。
    const scheduleVisibleComputeRef = useRef<(() => void) | null>(null);

    // Track which user messages are currently visible in the scroll viewport.
    // On every scroll/resize, iterate the DB user messages, find their DOM
    // elements by id, and check whether they intersect the viewport. The
    // resulting Set of indices (into userMessages) is used to
    // highlight the corresponding rail popover items so the user knows where
    // they are in the conversation.
    useEffect(() => {
      const container = scrollContainerRef.current;
      if (!container) return;

      // 速度采样：快滚时跳过可见高亮计算，滚动停下后的尾部定时器会补上。
      let sampleTop = container.scrollTop;
      let sampleAt = performance.now();
      const measureScrollVelocity = (): number => {
        const now = performance.now();
        const elapsed = now - sampleAt;
        const moved = Math.abs(container.scrollTop - sampleTop);
        sampleTop = container.scrollTop;
        sampleAt = now;
        return elapsed > 0 ? moved / elapsed : 0;
      };

      // 快滚被跳过的计算：滚动停下后补算一次（单定时器 + 截止时间，滚动期间
      // 只把截止时间往后推），保证高亮不会停在快滚前的位置。
      let fastSkipAt = 0;
      let fastSkipTimer = 0;
      const scheduleAfterFastScroll = (): void => {
        fastSkipAt = performance.now() + VISIBILITY_COMPUTE_INTERVAL_MS;
        if (fastSkipTimer !== 0) {
          return;
        }
        const tick = (): void => {
          fastSkipTimer = 0;
          if (performance.now() < fastSkipAt) {
            fastSkipTimer = window.setTimeout(
              tick,
              VISIBILITY_COMPUTE_INTERVAL_MS,
            );
            return;
          }
          lastComputeAt = performance.now();
          computeVisible();
        };
        fastSkipTimer = window.setTimeout(tick, VISIBILITY_COMPUTE_INTERVAL_MS);
      };

      const computeVisible = (): void => {
        // 定位遮罩期间消息区不可见，高亮无意义，且会与定位循环争抢布局。
        if (locatingRef.current) {
          return;
        }
        if (measureScrollVelocity() > VISIBILITY_FAST_SCROLL_PX_PER_MS) {
          scheduleAfterFastScroll();
          return;
        }
        const dbUserMsgs = userMessagesRef.current;
        if (dbUserMsgs.length === 0) {
          setVisibleUserIndices(new Set());
          return;
        }

        // 单次遍历建立 id → 矩形索引：此前逐条 querySelector 会让每条用户
        // 消息都重扫一遍容器子树（O(消息数²)），长会话滚动时开销显著。
        // 只对用户消息读几何：助手消息与占位符占多数，它们的 rect 与此处无关。
        const wantedIds = new Set<string>();
        for (const message of dbUserMsgs) {
          wantedIds.add(message.id);
        }
        const rectById = new Map<string, DOMRect>();
        const elements =
          container.querySelectorAll<HTMLElement>("[data-message-id]");
        for (const element of elements) {
          const messageId = element.dataset.messageId;
          if (messageId && wantedIds.has(messageId)) {
            rectById.set(messageId, element.getBoundingClientRect());
          }
        }

        const containerRect = container.getBoundingClientRect();
        const visible = new Set<number>();

        for (let i = 0; i < dbUserMsgs.length; i++) {
          // The frontend replaces temporary ids with DB ids after persistence,
          // so data-message-id always matches the DB snowflake id.
          const rect = rectById.get(dbUserMsgs[i].id);
          if (!rect) continue;

          // Consider the message visible if it overlaps the viewport band
          // of the scroll container (with a small threshold so partially
          // visible messages count).
          const THRESHOLD = 40;
          const isVisible =
            rect.bottom > containerRect.top + THRESHOLD &&
            rect.top < containerRect.bottom - THRESHOLD;

          if (isVisible) {
            visible.add(i);
          }
        }

        setVisibleUserIndices((prev) => {
          if (prev.size === visible.size) {
            let same = true;
            for (const idx of visible) {
              if (!prev.has(idx)) {
                same = false;
                break;
              }
            }
            if (same) return prev;
          }
          return visible;
        });
      };

      // Initial compute after a frame so layout is ready.
      const raf = requestAnimationFrame(computeVisible);
      // 流式滚动时 scroll 事件高频触发（每秒几十次），每次都要建 DOM 索引
      // 并读取几何；rAF 合并到每帧最多一次后再加最小间隔，滚动停止后的最后
      // 一次计算由尾部定时器补上，避免高亮停在中间状态。
      let pendingRaf = 0;
      let trailingTimer = 0;
      let lastComputeAt = 0;
      const scheduleCompute = (): void => {
        if (pendingRaf !== 0 || trailingTimer !== 0) return;
        pendingRaf = requestAnimationFrame(() => {
          pendingRaf = 0;
          const elapsed = performance.now() - lastComputeAt;
          if (elapsed >= VISIBILITY_COMPUTE_INTERVAL_MS) {
            lastComputeAt = performance.now();
            computeVisible();
            return;
          }
          trailingTimer = window.setTimeout(() => {
            trailingTimer = 0;
            lastComputeAt = performance.now();
            computeVisible();
          }, VISIBILITY_COMPUTE_INTERVAL_MS - elapsed);
        });
      };
      container.addEventListener("scroll", scheduleCompute, { passive: true });
      window.addEventListener("resize", scheduleCompute);
      scheduleVisibleComputeRef.current = scheduleCompute;

      return () => {
        if (scheduleVisibleComputeRef.current === scheduleCompute) {
          scheduleVisibleComputeRef.current = null;
        }
        cancelAnimationFrame(raf);
        if (pendingRaf !== 0) {
          cancelAnimationFrame(pendingRaf);
        }
        if (trailingTimer !== 0) {
          window.clearTimeout(trailingTimer);
        }
        if (fastSkipTimer !== 0) {
          window.clearTimeout(fastSkipTimer);
        }
        container.removeEventListener("scroll", scheduleCompute);
        window.removeEventListener("resize", scheduleCompute);
      };
    }, [scrollContainerRef, containerKey, conversationId, conversationVersion]);

    // Compute popover position relative to the rail element so it opens to
    // the left, hugging the rail's left edge. The popover top is clamped to
    // keep the entire popover within the viewport so it never overflows or
    // grows infinitely off-screen when there are many messages.
    const computePopoverPosition = useCallback((): {
      top: number;
      left: number;
    } | null => {
      const rail = railRef.current;
      if (!rail) return null;
      const railRect = rail.getBoundingClientRect();
      const POPOVER_WIDTH = 260;
      const POPOVER_GAP = 8;
      const VIEWPORT_MARGIN = 8;

      // Prefer to center the popover vertically on the rail, but clamp it
      // so the popover never extends beyond the viewport. We need the
      // popover's actual height for this; if not yet measured, fall back
      // to a reasonable estimate.
      const measuredH = popoverRef.current?.offsetHeight ?? 0;
      const approxH = measuredH > 0 ? measuredH : popoverHeight;
      const effectiveH = approxH > 0 ? approxH : 400;

      const desiredTop = railRect.top + railRect.height / 2 - effectiveH / 2;
      const minTop = VIEWPORT_MARGIN;
      const maxTop = window.innerHeight - effectiveH - VIEWPORT_MARGIN;
      const top = Math.max(minTop, Math.min(desiredTop, maxTop));

      const left = railRect.left - POPOVER_WIDTH - POPOVER_GAP;
      return { top, left };
    }, [popoverHeight]);

    const handleMouseEnter = useCallback((): void => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
      setPopoverPos(computePopoverPosition());
      setHovered(true);
    }, [computePopoverPosition]);

    // 「输入态锁定」：搜索框获得焦点后，面板不再由鼠标移出关闭。
    //
    // 原因：Windows 输入法候选窗是独立的系统窗口，鼠标指向它时 Electron 会判定
    // 指针离开了面板 → 触发 mouseleave → 200ms 后关闭。用户打拼音（如 wo）时
    // 鼠标正好在候选窗上，于是按空格确认候选词的瞬间面板消失，输入内容却还留着。
    // 锁定后用 Esc 或点击面板外部来关闭，输入过程不再被鼠标位置打断。
    const closePopover = useCallback((): void => {
      // 关闭前先判断焦点是否在「面板 / 触发按钮」这一组里。若在，面板卸载后焦点会
      // 掉到 body，键盘用户等于丢失当前位置 —— 所以这里把焦点还给触发按钮。
      // 若是点击别处关闭，activeElement 已经是外部元素，就不该抢回来。
      const panelHadFocus =
        !!popoverRef.current?.contains(document.activeElement) ||
        !!railRef.current?.contains(document.activeElement);
      // 关闭时统一清掉输入/组合标记，避免下次 hover 打开带着残留锁定。
      searchLockedRef.current = false;
      composingRef.current = false;
      setHovered(false);
      setKeyboardNav(false);
      setPopoverPos(null);
      setPopoverHeight(0);
      if (panelHadFocus) {
        railRef.current?.focus({ preventScroll: true });
      }
    }, []);

    const handleMouseLeave = useCallback((): void => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
      }
      hideTimerRef.current = setTimeout(() => {
        // 输入中（含 IME 组合）保持打开。
        if (searchLockedRef.current || composingRef.current) {
          return;
        }
        // 焦点仍在面板内（输入框或内部按钮）同样不关闭。
        const active = document.activeElement as HTMLElement | null;
        if (active && popoverRef.current?.contains(active)) {
          return;
        }
        closePopover();
      }, 200);
    }, [closePopover]);

    // 输入态锁定后，关闭只走两条路：Esc 或点击面板外部。
    // 用捕获阶段监听，确保比列表项的 click 更早执行，避免"点了外面却先触发别的动作"。
    useEffect(() => {
      if (!hovered) return;
      const onPointerDown = (event: PointerEvent): void => {
        const target = event.target as Node | null;
        if (!target) return;
        if (popoverRef.current?.contains(target)) return;
        if (railRef.current?.contains(target)) return;
        searchLockedRef.current = false;
        composingRef.current = false;
        closePopover();
      };
      document.addEventListener("pointerdown", onPointerDown, true);
      return () =>
        document.removeEventListener("pointerdown", onPointerDown, true);
    }, [hovered, closePopover]);

    // 点击图标 = 明确要搜索：打开面板并把焦点交给搜索框。
    // hover 打开不走这里，避免鼠标扫过图标就抢走别处的输入焦点。
    const handleRailClick = useCallback((): void => {
      if (hovered) {
        searchInputRef.current?.focus();
        return;
      }
      focusSearchOnOpenRef.current = true;
      handleMouseEnter();
    }, [handleMouseEnter, hovered]);

    // 快捷键打开/关闭面板：面板平时只由 hover 打开，键盘用户需要一条独立入口。
    // 打开后焦点落到搜索框；再按一次关闭，焦点由 closePopover 还给 rail。
    useEffect(() => {
      return shortcutEvents.on("toggle-user-message-rail", () => {
        // rail 未渲染（没有用户消息）时没有可打开的面板。
        if (!railRef.current) {
          return;
        }
        if (hoveredRef.current) {
          closePopover();
          return;
        }
        focusSearchOnOpenRef.current = true;
        handleMouseEnter();
      });
    }, [closePopover, handleMouseEnter]);

    useEffect(() => {
      if (!hovered || !focusSearchOnOpenRef.current) {
        return;
      }
      focusSearchOnOpenRef.current = false;
      // 再次打开时全选上次的搜索词：直接输入即替换，想沿用也只需按方向键。
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    }, [hovered]);

    useEffect(() => {
      return () => {
        if (hideTimerRef.current) {
          clearTimeout(hideTimerRef.current);
        }
      };
    }, []);

    // 撤下定位遮罩：恢复消息列表绘制并卸掉骨架屏。翻页失败（目标迟迟没
    // 出现，循环退出）时同样走这里，不会把消息区永久留在隐藏状态。
    const finishLocating = useCallback((): void => {
      locatingRef.current = false;
      locateContainerRef.current?.classList.remove("is-locating-message");
      locateContainerRef.current = null;
      setLocating(false);
      setLocateRect(null);
      scheduleVisibleComputeRef.current?.();
    }, []);

    // 骨架屏遮罩跟随滚动容器的位置与尺寸（窗口缩放、面板开合都会改变它）。
    // layout effect：与点击同一次提交内量好坐标，遮罩首帧就带着骨架屏，
    // 不会先闪一帧只剩隐藏消息区的空屏。
    useLayoutEffect(() => {
      if (!locating) {
        return;
      }
      const syncRect = (): void => {
        const container = scrollContainerRef.current;
        if (!container) {
          return;
        }
        const rect = container.getBoundingClientRect();
        setLocateRect({
          top: rect.top,
          left: rect.left,
          width: rect.width,
          height: rect.height,
        });
      };
      syncRect();
      window.addEventListener("resize", syncRect);
      return () => {
        window.removeEventListener("resize", syncRect);
      };
    }, [locating, scrollContainerRef]);

    // 定位途中卸载（会话切换、消息清空）：遮罩类必须摘干净，否则重建后的
    // 消息区会一直停在隐藏状态。此处刻意不走 setState，卸载后不再需要。
    useEffect(() => {
      return () => {
        locatingRef.current = false;
        locateContainerRef.current?.classList.remove("is-locating-message");
        locateContainerRef.current = null;
      };
    }, []);

    // After the popover mounts (hovered becomes true), measure its real
    // height and compute the final clamped position. 布局阶段同步测量：首帧
    // 渲染时只有估算高度（兜底 400px，可能与真实高度差上百像素），若留到
    // 下一帧再校正，浏览器会先把估算位置画出来、再瞬移到真实位置，肉眼即
    // 「先显示在偏上位置、随后跳一下」。在 layout effect 里测量并在同一帧
    // 内重渲染，估算位置永远不会被绘制。
    useLayoutEffect(() => {
      if (!hovered) return;
      const rail = railRef.current;
      const el = popoverRef.current;
      if (!rail || !el) return;

      const height = el.offsetHeight;
      if (height <= 0) return;

      const railRect = rail.getBoundingClientRect();
      const POPOVER_WIDTH = 260;
      const POPOVER_GAP = 8;
      const VIEWPORT_MARGIN = 8;

      const desiredTop = railRect.top + railRect.height / 2 - height / 2;
      const minTop = VIEWPORT_MARGIN;
      const maxTop = window.innerHeight - height - VIEWPORT_MARGIN;
      const top = Math.max(minTop, Math.min(desiredTop, maxTop));
      const left = railRect.left - POPOVER_WIDTH - POPOVER_GAP;

      setPopoverPos((prev) =>
        prev && prev.top === top && prev.left === left ? prev : { top, left },
      );
      setPopoverHeight((prev) => (prev === height ? prev : height));
    }, [hovered, userMessages]);

    // Recompute on viewport resize so the clamp stays correct.
    useEffect(() => {
      if (!hovered) return;
      const onResize = (): void => {
        const rail = railRef.current;
        if (!rail) return;
        const railRect = rail.getBoundingClientRect();
        const POPOVER_WIDTH = 260;
        const POPOVER_GAP = 8;
        const VIEWPORT_MARGIN = 8;
        const effectiveH =
          popoverRef.current?.offsetHeight &&
          popoverRef.current.offsetHeight > 0
            ? popoverRef.current.offsetHeight
            : popoverHeight > 0
              ? popoverHeight
              : 400;
        const desiredTop = railRect.top + railRect.height / 2 - effectiveH / 2;
        const minTop = VIEWPORT_MARGIN;
        const maxTop = window.innerHeight - effectiveH - VIEWPORT_MARGIN;
        const top = Math.max(minTop, Math.min(desiredTop, maxTop));
        const left = railRect.left - POPOVER_WIDTH - POPOVER_GAP;
        setPopoverPos({ top, left });
      };
      window.addEventListener("resize", onResize);
      return () => window.removeEventListener("resize", onResize);
    }, [hovered, popoverHeight]);

    // Scroll to a target user message. The frontend replaces temporary ids
    // with real DB ids after persistence, so the DOM's data-message-id always
    // matches the DB snowflake id from listUserMessages. If the message is not
    // yet in the DOM (paginated loading hasn't reached it), repeatedly call
    // loadOlderMessages until it appears or there are no more pages. The loader
    // is the chat area's anchor-preserving paging entry: every prepended page is
    // corrected back to the current viewport anchor before it resolves, so the
    // visible content never jumps while we page up to the target. Then use
    // scrollIntoView and iterate: virtualized placeholders above the target
    // expand to real content (height changes), pushing the target down. We
    // keep re-scrolling until the position stabilizes.
    //
    // 目标还压在未加载的分页里时（needsPaging），消息列表在定位全程只隐藏
    // 绘制、保留布局：翻页锚点校正与 scrollIntoView 读的都是真实 rect，照常
    // 工作，视觉则交给盖在滚动容器位置上的骨架屏——翻页期间的轻微抖动与最后
    // 那一下瞬间跳走都不会被看到，落地后再揭开遮罩。
    const handleItemClick = useCallback(
      async (messageId: string): Promise<void> => {
        const container = scrollContainerRef.current;
        if (!container) {
          return;
        }
        // 上一轮定位还没结束：忽略这次点击。两轮定位的翻页会互相等待
        // （loader 有 in-flight 守卫），而遮罩会被先结束的一轮提前撤下。
        if (locatingRef.current) {
          return;
        }

        // Mark this as a user-initiated scroll, exactly like
        // markUserScrollIntent does. This resets isInitialBottomPositioning
        // (so deriveFollowStateFromScroll stops forcing shouldStickToBottom=true)
        // and sets isUserScrollIntent (so the follow state is derived from
        // the live geometry instead of pinning to the bottom). Without this,
        // the ResizeObserver's keepAtBottomSync yanks the viewport back to
        // the bottom the instant loadOlderMessages finishes prepending pages.
        isUserScrollIntentRef.current = true;
        isInitialBottomPositioningRef.current = false;
        shouldStickToBottomRef.current = false;

        let el = findMessageElement(container, messageId);

        const needsPaging = !el;
        if (needsPaging) {
          locatingRef.current = true;
          locateContainerRef.current = container;
          container.classList.add("is-locating-message");
          // 选中即离场：定位期间浮层让位给遮罩（骨架屏才是进度反馈）。
          setHovered(false);
          setPopoverPos(null);
          setLocating(true);
        }

        try {
          // If not found, load older messages in a loop until it appears. Guard on
          // the refs, not the captured props: after the last page lands
          // hasMoreMessages flips to false and the loop must stop instead of
          // burning rounds (each of which would wait out the loader's fallback).
          let pageSize = LOCATE_PAGE_SIZE_MIN;
          let round = 0;
          // container.isConnected：定位途中切换会话会整体重建 .chat-area，旧
          // 容器脱离文档后目标永远不会出现，继续翻页只会把新会话的历史白拉
          // 进内存（遮罩类挂在旧容器上，不影响新容器）。
          while (
            !el &&
            hasMoreMessagesRef.current &&
            container.isConnected &&
            round < LOCATE_MAX_LOAD_ROUNDS
          ) {
            round++;
            if (isLoadingOlderMessagesRef.current) {
              await new Promise((resolve) => setTimeout(resolve, 50));
              continue;
            }
            await loadOlderMessages(pageSize);
            pageSize = Math.min(pageSize * 2, LOCATE_PAGE_SIZE_MAX);
            await nextFrame();
            el = findMessageElement(container, messageId);
          }

          if (!el) {
            return;
          }

          // 落位：每帧先集中读几何、再单次写 scrollTop（不再 scrollIntoView +
          // 反复测量）。目标上方占位符反虚拟化会把目标往下推，逐帧补偿，直到
          // 目标与视口内都无占位符、位置与 scrollHeight 连续若干帧不变。
          let prevOffsetTop = Number.NaN;
          let prevScrollHeight = -1;
          let stableFrames = 0;
          for (let frame = 0; frame < LOCATE_SETTLE_MAX_FRAMES; frame++) {
            if (
              scrollContainerRef.current !== container ||
              !container.isConnected
            ) {
              break;
            }
            const target = findMessageElement(container, messageId);
            if (!target) break;

            const containerRect = container.getBoundingClientRect();
            const viewportTop = containerRect.top + container.clientTop;
            const viewportBottom = viewportTop + container.clientHeight;
            const targetTop = target.getBoundingClientRect().top;
            const scrollTop = container.scrollTop;
            const scrollHeight = container.scrollHeight;
            const offsetTop = targetTop - viewportTop + scrollTop;
            const maxScrollTop = Math.max(
              0,
              scrollHeight - container.clientHeight,
            );
            const desiredScrollTop = Math.min(
              Math.max(scrollTop + (targetTop - viewportTop), 0),
              maxScrollTop,
            );
            const aligned = Math.abs(desiredScrollTop - scrollTop) <= 1;
            const isStable =
              aligned &&
              Math.abs(offsetTop - prevOffsetTop) <= 0.5 &&
              scrollHeight === prevScrollHeight &&
              !target.classList.contains("is-placeholder") &&
              !hasPlaceholderInViewport(
                container,
                target,
                viewportTop,
                viewportBottom,
              );
            stableFrames = isStable ? stableFrames + 1 : 0;
            if (stableFrames >= LOCATE_STABLE_FRAMES) {
              break;
            }
            prevOffsetTop = offsetTop;
            prevScrollHeight = scrollHeight;
            if (!aligned) {
              container.scrollTop = desiredScrollTop;
            }
            await nextFrame();
          }
        } finally {
          if (needsPaging) {
            finishLocating();
          }
          setHovered(false);
          setKeyboardNav(false);
          setPopoverPos(null);
        }
      },
      [
        scrollContainerRef,
        loadOlderMessages,
        shouldStickToBottomRef,
        isInitialBottomPositioningRef,
        isUserScrollIntentRef,
        finishLocating,
      ],
    );

    // 浮层列表项派生数据：仅浮层打开时计算，按 id + 内容缓存，避免高亮
    // 变化或重拉列表时对全部消息重复做摘要与 chip 解析。
    const railItemCacheRef = useRef<Map<string, RailItemCacheEntry>>(new Map());
    const railItems = useMemo((): RailItemData[] => {
      if (!hovered) {
        return [];
      }
      const prevCache = railItemCacheRef.current;
      const nextCache = new Map<string, RailItemCacheEntry>();
      const items = userMessages.map((msg) => {
        const isContextCompaction = Boolean(msg.isContextCompaction);
        const cached = prevCache.get(msg.id);
        if (
          cached &&
          cached.content === msg.content &&
          cached.isContextCompaction === isContextCompaction
        ) {
          nextCache.set(msg.id, cached);
          return cached.data;
        }
        const data = deriveRailItem(msg);
        nextCache.set(msg.id, {
          content: msg.content,
          isContextCompaction,
          data,
        });
        return data;
      });
      railItemCacheRef.current = nextCache;
      return items;
    }, [hovered, userMessages]);

    // 搜索词按空白切分做 AND 匹配：多个词分别命中即可，适合「路径 + 关键词」这种组合。
    // 过滤走延迟值：长会话逐字输入时输入框先响应，列表随后跟上。
    const deferredQuery = useDeferredValue(query);
    const searchTerms = useMemo(
      () => parseSearchTerms(deferredQuery),
      [deferredQuery],
    );

    /**
     * 展示顺序由 railOrder 决定（默认最新在上）。搜索态先按「全部精确命中
     * → 含模糊命中」分层，层内保持所选顺序。保留原始索引：编号、滚动可见
     * 高亮、定位都以它为准。
     */
    const filteredRailItems = useMemo(() => {
      type Entry = {
        item: RailItemData;
        index: number;
        highlight: MatchRange[] | null;
        fuzzyTerms: number;
      };
      const entries: Entry[] = [];
      const total = railItems.length;
      for (let offset = 0; offset < total; offset++) {
        const index = railOrder === "newest" ? total - 1 - offset : offset;
        const item = railItems[index];
        if (searchTerms.length === 0) {
          entries.push({ item, index, highlight: null, fuzzyTerms: 0 });
          continue;
        }
        const match = matchSearchTerms(item.searchText, searchTerms);
        if (match) {
          entries.push({
            item,
            index,
            highlight: match.ranges,
            fuzzyTerms: match.fuzzyTerms,
          });
        }
      }
      // 稳定排序：同层保持上面构造出的顺序。
      return searchTerms.length === 0
        ? entries
        : entries.sort((a, b) => a.fuzzyTerms - b.fuzzyTerms);
    }, [railItems, searchTerms, railOrder]);

    /** 是否显示键盘高亮：有搜索词，或用户已用方向键浏览。 */
    const showActive = searchTerms.length > 0 || keyboardNav;

    /** 「#12」或纯数字直接定位到第 N 条用户消息；长会话不用逐词猜。 */
    const numericTarget = useMemo(() => {
      const match = query.trim().match(/^#?(\d{1,6})$/);
      if (!match) return null;
      const ordinal = Number(match[1]);
      if (!Number.isFinite(ordinal) || ordinal < 1) return null;
      const item = railItems[ordinal - 1];
      return item ? { item, ordinal } : null;
    }, [query, railItems]);

    /** 顺序切换后让键盘高亮跟随原来那一条，而不是停在相同的屏幕位置。 */
    const pendingActiveIdRef = useRef<string | null>(null);

    const handleToggleOrder = useCallback((): void => {
      pendingActiveIdRef.current =
        filteredRailItems[activeIndex]?.item.id ?? null;
      setRailOrder((prev) => {
        const next: RailOrder = prev === "newest" ? "oldest" : "newest";
        // 立刻落盘：重启、切会话都沿用这次的选择。
        window.localStorage.setItem(RAIL_ORDER_STORAGE_KEY, next);
        return next;
      });
      // 焦点交还搜索框，切换后还能接着用方向键浏览。
      searchInputRef.current?.focus();
    }, [activeIndex, filteredRailItems]);

    useEffect(() => {
      const pendingId = pendingActiveIdRef.current;
      if (!pendingId) return;
      pendingActiveIdRef.current = null;
      const position = filteredRailItems.findIndex(
        (entry) => entry.item.id === pendingId,
      );
      if (position >= 0) setActiveIndex(position);
    }, [filteredRailItems]);

    /** 键盘循环步进：到头再按一次回绕，长列表不必反向走一遍。 */
    const stepActive = useCallback(
      (delta: number): void => {
        const total = filteredRailItems.length;
        if (total === 0) return;
        setActiveIndex((prev) => {
          const next = prev + delta;
          if (next < 0) return total - 1;
          if (next >= total) return 0;
          return next;
        });
      },
      [filteredRailItems.length],
    );

    const jumpToActive = useCallback((): void => {
      const target = filteredRailItems[activeIndex];
      if (target) {
        void handleItemClick(target.item.id);
      }
    }, [activeIndex, filteredRailItems, handleItemClick]);

    const goToEdge = useCallback(
      (edge: "first" | "last"): void => {
        const total = filteredRailItems.length;
        if (total === 0) return;
        const nextIndex = edge === "first" ? 0 : total - 1;
        setActiveIndex(nextIndex);
        const target = filteredRailItems[nextIndex];
        if (target) {
          void handleItemClick(target.item.id);
        }
      },
      [filteredRailItems, handleItemClick],
    );

    // 搜索词变化时回到第一条结果。
    useEffect(() => {
      setActiveIndex(0);
    }, [query]);

    // 结果集缩短后把高亮索引夹回有效范围。
    useEffect(() => {
      setActiveIndex((prev) =>
        prev < filteredRailItems.length
          ? prev
          : Math.max(0, filteredRailItems.length - 1),
      );
    }, [filteredRailItems.length]);

    // 键盘移动高亮时把该项滚进可视区（不做整列滚动，保持贴近当前结果）。
    useEffect(() => {
      if (!hovered || !showActive) return;
      const target = filteredRailItems[activeIndex];
      if (!target) return;
      popoverRef.current
        ?.querySelector<HTMLElement>(`[data-rail-index="${target.index}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }, [activeIndex, filteredRailItems, hovered, showActive]);

    // 打开面板（无搜索词）时、以及切换排序重排之后，把「当前视口所在的消息」
    // 滚到列表中部：长会话里不必再从顶部找自己的位置。只在打开那一下与排序
    // 变更时执行，滚动过程中不跟随。
    const scrollVisibleItemIntoCenter = useCallback((): void => {
      const list = popoverRef.current?.querySelector<HTMLElement>(
        ".user-message-rail-popover-list",
      );
      const target = list?.querySelector<HTMLElement>(
        ".user-message-rail-popover-item.is-visible",
      );
      if (!list || !target) return;
      const listRect = list.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      list.scrollTop +=
        targetRect.top -
        listRect.top -
        (list.clientHeight - targetRect.height) / 2;
    }, []);

    const popoverMounted = hovered && popoverPos !== null;
    useLayoutEffect(() => {
      if (!popoverMounted) return;
      // 搜索态没有「视口项」这层语义，重排后回到结果顶部即可。
      if (queryRef.current.trim()) {
        const list = popoverRef.current?.querySelector<HTMLElement>(
          ".user-message-rail-popover-list",
        );
        if (list) list.scrollTop = 0;
        return;
      }
      scrollVisibleItemIntoCenter();
    }, [popoverMounted, railOrder, scrollVisibleItemIntoCenter]);

    const handleSearchKeyDown = (
      event: React.KeyboardEvent<HTMLInputElement>,
    ): void => {
      // 中文/日文输入法确认候选词的 Enter 不应被当成「跳转」。
      if (event.nativeEvent.isComposing) {
        return;
      }
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const total = filteredRailItems.length;
        if (total === 0) return;
        if (!showActive) {
          // 首次按方向键只亮出高亮，不跳过首项：↓ 从列表首项开始，↑ 回绕到末项
          // （首/末对应哪个时间方向由排序方案决定）。
          setKeyboardNav(true);
          setActiveIndex(event.key === "ArrowDown" ? 0 : total - 1);
          return;
        }
        stepActive(event.key === "ArrowDown" ? 1 : -1);
        return;
      }
      // Ctrl / Cmd + Home / End：直接落到结果集两端并定位。
      if (
        (event.ctrlKey || event.metaKey) &&
        (event.key === "Home" || event.key === "End")
      ) {
        event.preventDefault();
        goToEdge(event.key === "Home" ? "first" : "last");
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        if (numericTarget) {
          void handleItemClick(numericTarget.item.id);
          return;
        }
        jumpToActive();
        return;
      }
      if (event.key === "Escape") {
        event.stopPropagation();
        if (query.length > 0) {
          setQuery("");
          return;
        }
        // 关闭面板并解除输入锁定（否则下次 hover 打开可能仍带锁定标记）。
        searchLockedRef.current = false;
        composingRef.current = false;
        closePopover();
      }
    };

    if (userMessages.length === 0 && !loading) {
      return null;
    }

    const compactionLabel = t("chat.compactionSummary", {
      defaultValue: "Context summary",
    });

    // 顺序切换按钮：可见文本是当前排序方向，title / aria 说明点击后切到哪个方向。
    const orderToggleLabel =
      railOrder === "newest"
        ? t("chat.userMessageRail.orderToggleToOldest", {
            defaultValue: "Switch to oldest first",
          })
        : t("chat.userMessageRail.orderToggleToNewest", {
            defaultValue: "Switch to newest first",
          });

    // 列表项时间：当天「HH:mm」、昨天、一周内星期、更早「M/D」（与侧边栏一致）。
    const now = new Date();
    const formatItemTime = (date: Date): string => {
      const time = date.getTime();
      if (!Number.isFinite(time) || time <= 0) return "";
      const label = formatTimeLabel(date, now, t);
      return label === "yesterday"
        ? t("sidebar.chatTimeYesterday", { defaultValue: "Yesterday" })
        : label;
    };

    // 单一真值：aria-expanded / 面板渲染必须同时成立，否则读屏器会以为已展开。
    const popoverOpen = Boolean(
      hovered && userMessages.length > 0 && popoverPos,
    );

    // popoverPos 在这里再判一次是为了让 TS 收窄：Boolean() 会丢掉「非空」这条信息。
    const popover =
      popoverOpen && popoverPos
        ? createPortal(
            <div
              ref={popoverRef}
              className="user-message-rail-popover"
              role="dialog"
              data-local-shortcuts=""
              aria-label={t("chat.userMessageRail.title", {
                defaultValue: "User messages",
              })}
              style={{
                top: `${popoverPos.top}px`,
                left: `${popoverPos.left}px`,
              }}
              onMouseEnter={handleMouseEnter}
              onMouseLeave={handleMouseLeave}
            >
              <div className="user-message-rail-popover-header">
                <Search size={12} strokeWidth={2} aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={handleSearchKeyDown}
                  // 锁定面板：聚焦后鼠标移到 IME 候选窗不再触发关闭。
                  onFocus={() => {
                    searchLockedRef.current = true;
                  }}
                  onBlur={() => {
                    searchLockedRef.current = false;
                  }}
                  // 组合输入期间（拼音未上屏）双保险：任何 mouseleave 都不关闭。
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  placeholder={t("chat.userMessageRail.searchPlaceholder", {
                    defaultValue: "Search user messages",
                  })}
                  aria-label={t("chat.userMessageRail.searchPlaceholder", {
                    defaultValue: "Search user messages",
                  })}
                  aria-controls="user-message-rail-results"
                  aria-activedescendant={
                    showActive && filteredRailItems[activeIndex]
                      ? `user-message-rail-option-${filteredRailItems[activeIndex].item.id}`
                      : undefined
                  }
                  spellCheck={false}
                  autoComplete="off"
                />
                {query.length > 0 ? (
                  <button
                    type="button"
                    className="user-message-rail-popover-search-clear"
                    onClick={() => {
                      setQuery("");
                      searchInputRef.current?.focus();
                    }}
                    aria-label={t("chat.userMessageRail.searchClear", {
                      defaultValue: "Clear search",
                    })}
                  >
                    <X size={12} strokeWidth={2} aria-hidden="true" />
                  </button>
                ) : null}
                <span
                  className="user-message-rail-popover-count"
                  aria-live="polite"
                >
                  {searchTerms.length > 0
                    ? `${filteredRailItems.length}/${userMessages.length}`
                    : userMessages.length}
                </span>
              </div>
              {numericTarget ? (
                <button
                  type="button"
                  className="user-message-rail-numeric-hint"
                  onClick={() => void handleItemClick(numericTarget.item.id)}
                >
                  <CornerDownLeft
                    size={12}
                    strokeWidth={2}
                    aria-hidden="true"
                  />
                  {t("chat.userMessageRail.goToMessageNumber", {
                    defaultValue: "Jump to message #{{number}}",
                    values: { number: numericTarget.ordinal },
                  })}
                </button>
              ) : null}
              <div
                id="user-message-rail-results"
                className="user-message-rail-popover-list"
                role="listbox"
                aria-label={t("chat.userMessageRail.title", {
                  defaultValue: "User messages",
                })}
              >
                {filteredRailItems.length === 0 ? (
                  <div className="user-message-rail-popover-empty">
                    <span>
                      {t("chat.userMessageRail.searchEmpty", {
                        defaultValue: "No matching user messages",
                      })}
                    </span>
                    {query.length > 0 ? (
                      <button
                        type="button"
                        className="user-message-rail-empty-reset"
                        onClick={() => {
                          setQuery("");
                          searchInputRef.current?.focus();
                        }}
                      >
                        {t("chat.userMessageRail.searchClear", {
                          defaultValue: "Clear search",
                        })}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  filteredRailItems.map(
                    ({ item, index, highlight }, position) => (
                      <RailItem
                        key={item.id}
                        item={item}
                        index={index}
                        isVisible={visibleUserIndices.has(index)}
                        isActive={showActive && position === activeIndex}
                        highlight={highlight}
                        timeLabel={formatItemTime(item.createdAt)}
                        compactionLabel={compactionLabel}
                        onSelect={handleItemClick}
                      />
                    ),
                  )
                )}
              </div>
              {filteredRailItems.length > 0 ? (
                <div className="user-message-rail-popover-footer">
                  <span className="user-message-rail-key-hint">
                    <ChevronUp size={11} strokeWidth={2} aria-hidden="true" />
                    <ChevronDown size={11} strokeWidth={2} aria-hidden="true" />
                    {t("chat.userMessageRail.navigateHint", {
                      defaultValue: "navigate",
                    })}
                  </span>
                  <span className="user-message-rail-key-hint">
                    <CornerDownLeft
                      size={11}
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                    {t("chat.userMessageRail.jumpHint", {
                      defaultValue: "jump",
                    })}
                  </span>
                  <button
                    type="button"
                    className="user-message-rail-order-toggle"
                    onClick={handleToggleOrder}
                    title={orderToggleLabel}
                    aria-label={orderToggleLabel}
                  >
                    {railOrder === "newest" ? (
                      <ArrowDownWideNarrow
                        size={11}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    ) : (
                      <ArrowUpNarrowWide
                        size={11}
                        strokeWidth={2}
                        aria-hidden="true"
                      />
                    )}
                    {railOrder === "newest"
                      ? t("chat.userMessageRail.orderNewest", {
                          defaultValue: "Newest",
                        })
                      : t("chat.userMessageRail.orderOldest", {
                          defaultValue: "Oldest",
                        })}
                  </button>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null;

    // 定位遮罩：坐标取自滚动容器的视口矩形（与浮层同一套 portal + 定坐标
    // 做法），骨架屏在其中垂直居中。消息列表此时被 .is-locating-message
    // 隐藏绘制，这一层就是定位期间唯一的视觉反馈。
    const locateOverlay =
      locating && locateRect
        ? createPortal(
            <div
              className="user-message-locate-overlay"
              style={{
                top: `${locateRect.top}px`,
                left: `${locateRect.left}px`,
                width: `${locateRect.width}px`,
                height: `${locateRect.height}px`,
              }}
            >
              <ChatHistorySkeleton />
            </div>,
            document.body,
          )
        : null;

    return (
      <>
        {/* 触发按钮：可聚焦、可键盘操作，展开状态经 aria-expanded 暴露给读屏器。 */}
        <div
          ref={railRef}
          className="user-message-rail"
          role="button"
          tabIndex={0}
          aria-haspopup="dialog"
          aria-expanded={popoverOpen}
          aria-controls={popoverOpen ? "user-message-rail-results" : undefined}
          onMouseEnter={handleMouseEnter}
          onMouseLeave={handleMouseLeave}
          onClick={handleRailClick}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              if (popoverOpen) {
                // 已展开：再按一次收起，焦点由 closePopover 交还本按钮。
                closePopover();
                return;
              }
              focusSearchOnOpenRef.current = true;
              handleMouseEnter();
              return;
            }
            if (event.key === "Escape" && popoverOpen) {
              event.preventDefault();
              closePopover();
            }
          }}
          aria-label={t("chat.userMessageRail.title", {
            defaultValue: "User messages",
          })}
          title={t("chat.userMessageRail.title", {
            defaultValue: "User messages",
          })}
        >
          <MessageSquare size={14} strokeWidth={2} aria-hidden="true" />
          {userMessages.length > 0 ? (
            <span className="user-message-rail-count">
              {userMessages.length}
            </span>
          ) : null}
        </div>
        {locateOverlay}
        {popover}
      </>
    );
  },
);

UserMessageRail.displayName = "UserMessageRail";
