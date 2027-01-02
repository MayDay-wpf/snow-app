import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CornerDownLeft,
  History,
  Loader2,
  LocateFixed,
  Pin,
  Search,
  Undo2,
  X,
} from "lucide-react";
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
import type {
  CheckpointManifestEntriesResult,
  UserMessageSummary,
} from "../../../preload";
import { useI18n } from "../../i18n";
import { useShortcutLabel } from "../../hooks/useShortcutLabel";
import { shortcutEvents } from "../shortcutEvents";
import { useChatConversationContext } from "../mainContent/chatMessages";
import {
  ensureMessageLoaded,
  type MessageLoadBudget,
} from "../mainContent/chatMessages/utils/conversationHelpers";
import {
  MAIN_CHAT_VIEWPORT,
  useChatViewport,
} from "../mainContent/chatMessages/utils/chatViewportStore";
import {
  formatTimeLabel,
  parseDbTimestamp,
} from "../sidebar/mainSidebar/chatTimeGroup";
import { stripMarkdown } from "../../../shared/stripMarkdown";
import {
  getChipDisplayLabel,
  parseContentSegments,
  summarizeContentAsPlainText,
  type ContentSegment,
} from "../mainContent/chatInput/fileTagUtils";
import { ContentChips } from "../mainContent/chatInput/ContentChips";
import { ChatHistorySkeleton } from "../mainContent/chatMessages/components/ChatHistorySkeleton";
import {
  buildHighlightSnippet,
  matchSearchTerms,
  normalizeForSearch,
  parseSearchTerms,
  type HighlightSnippet,
  type MatchRange,
} from "../mainContent/chatMessages/components/userMessageSearch";
import { rightPanelEvents } from "../rightPanel/rightPanelEvents";

/** 排序方案的持久化键；旧 UserMessageRail 的键作为迁移回退读取一次。 */
const TIMELINE_ORDER_STORAGE_KEY = "snow:topbar:checkpoint-timeline-order";
const LEGACY_RAIL_ORDER_STORAGE_KEY = "snow:chat:user-message-rail-order";

/** newest = 最新在上（默认）；oldest = 最早在上。 */
type TimelineOrder = "newest" | "oldest";

const readTimelineOrder = (): TimelineOrder => {
  const stored = window.localStorage.getItem(TIMELINE_ORDER_STORAGE_KEY);
  if (stored !== null) {
    return stored === "oldest" ? "oldest" : "newest";
  }
  return window.localStorage.getItem(LEGACY_RAIL_ORDER_STORAGE_KEY) === "oldest"
    ? "oldest"
    : "newest";
};

/** 列表预览保留的最大字符数（与回滚目标选择器一致）。 */
const PREVIEW_MAX_LENGTH = 120;
/** 下拉面板的最大宽度（与 .top-bar-timeline-dropdown 的 width/max-width 一致）。 */
const DROPDOWN_MAX_WIDTH = 480;
/** 展开的文件清单最多展示的条数，超出部分折叠为计数。 */
const EXPANDED_FILE_LIMIT = 50;
/** 跨页加载历史消息的预算（与回滚目标选择器一致）。 */
const TARGET_LOAD_BUDGET: MessageLoadBudget = {
  maxPages: 150,
  timeoutMs: 30_000,
};

/** 搜索可见高亮计算的最小间隔：滚动期间每帧读几何没有必要。 */
const VISIBILITY_COMPUTE_INTERVAL_MS = 120;
/** 快滚判定（px/ms）：超过就不做可见高亮计算，停下后由尾部定时器补算。 */
const VISIBILITY_FAST_SCROLL_PX_PER_MS = 1.2;
/** 同会话内版本号成串变化时合并重拉。 */
const USER_MESSAGES_REFETCH_DELAY_MS = 200;

/** 定位翻页页长：逐轮翻倍，目标越远轮次越少。 */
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
  "@@media:",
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
  "@@video-keyframes:",
];

/** 预览里每个 chip 的固定开销（图标、内边距、间距）折算的字符数。 */
const CHIP_PREVIEW_OVERHEAD = 6;

/** 单行消息预览：先折叠 chip 标签为可读文本，再剥离 Markdown。 */
const buildPreview = (content: string): string => {
  const plain = stripMarkdown(summarizeContentAsPlainText(content))
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > PREVIEW_MAX_LENGTH
    ? `${plain.slice(0, PREVIEW_MAX_LENGTH)}…`
    : plain;
};

/** 预览片段：文本段落剥离 Markdown 并折叠空白；chip 段落保留结构。 */
const buildPreviewSegments = (content: string): ContentSegment[] => {
  const segments: ContentSegment[] = [];
  let used = 0;
  for (const segment of parseContentSegments(content)) {
    if (used >= PREVIEW_MAX_LENGTH) {
      break;
    }
    if (segment.type === "text") {
      const text = stripMarkdown(segment.content).replace(/\s+/g, " ").trim();
      if (!text) {
        continue;
      }
      const budget = PREVIEW_MAX_LENGTH - used;
      const clipped = text.length > budget ? `${text.slice(0, budget)}…` : text;
      used += clipped.length;
      segments.push({ type: "text", content: clipped });
    } else {
      used += getChipDisplayLabel(segment).length + CHIP_PREVIEW_OVERHEAD;
      segments.push(segment);
    }
  }
  return segments;
};

/** 把 chip 分段里的可读字符串拼进搜索文本（文件路径、网页标题等）。 */
const segmentSearchText = (segment: ContentSegment): string => {
  if (segment.type === "text") {
    return segment.content;
  }
  return Object.values(segment.tag as Record<string, unknown>)
    .filter((value): value is string => typeof value === "string")
    .join(" ");
};

type ItemPreviewData = {
  summary: string;
  segments: ContentSegment[];
  /** 搜索归一化文本：摘要在前（命中区间可映射回摘要）+ chip 可读字段。 */
  searchText: string;
};

const derivePreview = (
  content: string,
  isContextCompaction: boolean,
): ItemPreviewData => {
  const summary = buildPreview(content);
  const hasChips =
    !isContextCompaction &&
    CHIP_TAG_MARKERS.some((marker) => content.includes(marker));
  const segments = hasChips ? buildPreviewSegments(content) : [];
  const searchText = normalizeForSearch(
    [summary, ...segments.map(segmentSearchText)].join(" "),
  );
  return { summary, segments, searchText };
};

/** 格式化 checkpoint id（`cp-{secs}-{nanos}-{count}`）内嵌的创建时间。 */
const formatCheckpointTime = (checkpointId: string): string => {
  const seconds = Number.parseInt(
    checkpointId.slice(3).split("-")[0] ?? "",
    10,
  );
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "";
  }
  const date = new Date(seconds * 1000);
  const pad = (value: number): string => String(value).padStart(2, "0");
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay) {
    return time;
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${time}`;
};

/** 把片段按命中区间切成普通文本与高亮节点。 */
const renderHighlighted = (snippet: HighlightSnippet): React.ReactNode[] => {
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  for (const [start, end] of snippet.ranges) {
    if (start > cursor) {
      nodes.push(snippet.text.slice(cursor, start));
    }
    nodes.push(
      <mark key={start} className="top-bar-timeline-match">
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

const findMessageElement = (
  container: HTMLElement,
  messageId: string,
): HTMLElement | null =>
  container.querySelector<HTMLElement>(
    `[data-message-id="${CSS.escape(messageId)}"]`,
  );

const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()));

/** 视口内（目标附近）是否还有虚拟化占位符：从目标向两侧扫，越出视口即停。 */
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

type TimelineEntry = {
  messageId: string;
  checkpointId: string;
  createdAt: string;
  content: string;
  isContextCompaction: boolean;
};

type TimelineItem = TimelineEntry & ItemPreviewData & { createdAtDate: Date };

type ItemCacheEntry = {
  content: string;
  isContextCompaction: boolean;
  data: ItemPreviewData;
};

type TimelineFileStats = {
  additions: number;
  deletions: number;
  isBinary: boolean;
  tooLarge: boolean;
};

type TimelineFileRowProps = {
  checkpointId: string;
  entry: { path: string; changeType: string };
  /** 会话版本号：工具每次完成文件改动都会 +1，行内统计随之重取。 */
  conversationVersion: number;
  isInteractive: boolean;
  changeLabel: (changeType: string) => string;
  onOpenDiff: () => void;
};

/** 单个文件行：类型徽标 + 路径 + 增删行数；点击在右侧面板打开 diff。 */
const TimelineFileRow = ({
  checkpointId,
  entry,
  conversationVersion,
  isInteractive,
  changeLabel,
  onOpenDiff,
}: TimelineFileRowProps): React.JSX.Element => {
  const [stats, setStats] = useState<TimelineFileStats | null>(null);

  useEffect(() => {
    if (!isInteractive) {
      setStats(null);
      return;
    }
    let cancelled = false;
    window.snow
      .readCheckpointManifestEntryStats(checkpointId, entry.path)
      .then((summary) => {
        if (!cancelled) {
          setStats({
            additions: summary.additions,
            deletions: summary.deletions,
            isBinary: summary.isBinary,
            tooLarge: summary.tooLarge,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStats(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [checkpointId, entry.path, conversationVersion, isInteractive]);

  const canOpen =
    isInteractive && stats !== null && !stats.isBinary && !stats.tooLarge;
  const hasLines =
    stats !== null && (stats.additions > 0 || stats.deletions > 0);

  return (
    <div className="top-bar-timeline-file">
      <button
        type="button"
        className="top-bar-timeline-file-row"
        disabled={!canOpen}
        title={entry.path}
        onClick={() => {
          if (canOpen) {
            onOpenDiff();
          }
        }}
      >
        <span className={`top-bar-timeline-file-badge is-${entry.changeType}`}>
          {changeLabel(entry.changeType)}
        </span>
        <span className="top-bar-timeline-file-path">{entry.path}</span>
        {stats && !stats.isBinary && !stats.tooLarge && hasLines ? (
          <span className="top-bar-timeline-file-lines">
            {stats.additions > 0 ? (
              <span className="is-added">+{stats.additions}</span>
            ) : null}
            {stats.deletions > 0 ? (
              <span className="is-deleted">−{stats.deletions}</span>
            ) : null}
          </span>
        ) : null}
      </button>
    </div>
  );
};

type HistoryRowProps = {
  item: TimelineItem;
  /** 时间顺序里的位置（编号与定位都以它为准）。 */
  index: number;
  isVisible: boolean;
  /** 键盘搜索当前高亮项（与「滚动可见」高亮是两套语义）。 */
  isActive: boolean;
  highlight: MatchRange[] | null;
  timeLabel: string;
  manifest: CheckpointManifestEntriesResult | null;
  isExpanded: boolean;
  isPreparing: boolean;
  rollbackDisabled: boolean;
  conversationVersion: number;
  onToggle: (messageId: string) => void;
  onLocate: (messageId: string) => void;
  onRollback: (messageId: string) => void;
  onOpenDiff: (checkpointId: string, path: string, changeType: string) => void;
};

const HistoryRow = memo(
  ({
    item,
    index,
    isVisible,
    isActive,
    highlight,
    timeLabel,
    manifest,
    isExpanded,
    isPreparing,
    rollbackDisabled,
    conversationVersion,
    onToggle,
    onLocate,
    onRollback,
    onOpenDiff,
  }: HistoryRowProps): React.JSX.Element => {
    const { t } = useI18n();
    const isExpandable = Boolean(item.checkpointId);
    const locateLabel = t("chat.userMessageRail.goToMessageNumber", {
      defaultValue: "Jump to message #{{number}}",
      values: { number: index + 1 },
    });
    // 命中落在摘要里时改用“命中处片段 + 高亮”，避免命中位置被截断藏掉。
    const snippet =
      highlight &&
      !item.isContextCompaction &&
      highlight.some(([start]) => start < item.summary.length)
        ? buildHighlightSnippet(item.summary, highlight)
        : null;
    const fileCount = manifest
      ? manifest.addedCount +
        manifest.modifiedCount +
        manifest.deletedCount +
        manifest.pendingCount
      : 0;

    const changeLabel = (changeType: string): string => {
      switch (changeType) {
        case "added":
          return t("topBar.timeline.changeAdded");
        case "deleted":
          return t("topBar.timeline.changeDeleted");
        case "pending":
          return t("topBar.timeline.changePending");
        default:
          return t("topBar.timeline.changeModified");
      }
    };

    const previewNode =
      item.segments.length > 0 ? (
        <ContentChips segments={item.segments} />
      ) : item.summary ? (
        item.summary
      ) : (
        `#${index + 1}`
      );

    return (
      <li className="top-bar-timeline-item">
        <div
          className={`top-bar-timeline-row${isExpanded ? " expanded" : ""}${
            isVisible ? " is-visible" : ""
          }${isActive ? " is-active" : ""}`}
          role="option"
          aria-selected={isActive}
          id={`conversation-history-option-${item.messageId}`}
          data-history-index={index}
          title={isExpandable ? t("topBar.timeline.expand") : locateLabel}
          onClick={() => {
            if (isExpandable) {
              onToggle(item.messageId);
              return;
            }
            onLocate(item.messageId);
          }}
        >
          <span className="top-bar-timeline-dot" aria-hidden="true" />
          <span className="top-bar-timeline-index" aria-hidden="true">
            {index + 1}
          </span>
          {isExpandable ? (
            <ChevronRight
              size={13}
              strokeWidth={1.8}
              className={`top-bar-timeline-chevron${isExpanded ? " expanded" : ""}`}
              aria-hidden="true"
            />
          ) : (
            <span
              className="top-bar-timeline-chevron-spacer"
              aria-hidden="true"
            />
          )}
          <span className="top-bar-timeline-preview" title={item.summary}>
            {snippet ? renderHighlighted(snippet) : previewNode}
          </span>
          {item.isContextCompaction ? (
            <span className="top-bar-timeline-compaction">
              {t("rollbackPicker.compactionBadge")}
            </span>
          ) : null}
          {manifest && fileCount > 0 ? (
            <span className="top-bar-timeline-stats">
              {manifest.addedCount > 0 ? (
                <span className="top-bar-timeline-stat is-added">
                  {t("topBar.timeline.statAdded", {
                    values: { count: manifest.addedCount },
                  })}
                </span>
              ) : null}
              {manifest.modifiedCount > 0 ? (
                <span className="top-bar-timeline-stat is-modified">
                  {t("topBar.timeline.statModified", {
                    values: { count: manifest.modifiedCount },
                  })}
                </span>
              ) : null}
              {manifest.deletedCount > 0 ? (
                <span className="top-bar-timeline-stat is-deleted">
                  {t("topBar.timeline.statDeleted", {
                    values: { count: manifest.deletedCount },
                  })}
                </span>
              ) : null}
              {manifest.pendingCount > 0 ? (
                <span className="top-bar-timeline-stat is-pending">
                  {t("topBar.timeline.statPending", {
                    values: { count: manifest.pendingCount },
                  })}
                </span>
              ) : null}
            </span>
          ) : null}
          <span className="top-bar-timeline-time">{timeLabel}</span>
          {isPreparing ? (
            <Loader2
              size={13}
              strokeWidth={1.8}
              className="top-bar-timeline-spinner"
              aria-hidden="true"
            />
          ) : isExpandable && !rollbackDisabled ? (
            <button
              className="top-bar-timeline-rollback"
              type="button"
              aria-label={t("topBar.timeline.rollback")}
              title={t("topBar.timeline.rollback")}
              onClick={(event) => {
                event.stopPropagation();
                onRollback(item.messageId);
              }}
            >
              <Undo2 size={13} strokeWidth={1.8} />
            </button>
          ) : null}
          {/* 定位：始终可用，会话运行中也能跳转。 */}
          <button
            className="top-bar-timeline-locate"
            type="button"
            aria-label={locateLabel}
            title={locateLabel}
            onClick={(event) => {
              event.stopPropagation();
              onLocate(item.messageId);
            }}
          >
            <LocateFixed size={13} strokeWidth={1.8} aria-hidden="true" />
          </button>
        </div>
        {isExpanded ? (
          <div className="top-bar-timeline-files">
            {manifest === null ? (
              <span className="top-bar-timeline-files-empty">
                {t("common.loading")}
              </span>
            ) : manifest.entries.length === 0 ? (
              <span className="top-bar-timeline-files-empty">
                {t("topBar.timeline.emptyFiles")}
              </span>
            ) : (
              <>
                {manifest.entries.slice(0, EXPANDED_FILE_LIMIT).map((entry) => (
                  <TimelineFileRow
                    key={`${item.checkpointId}:${entry.path}`}
                    checkpointId={item.checkpointId}
                    entry={entry}
                    conversationVersion={conversationVersion}
                    isInteractive={entry.changeType !== "pending"}
                    changeLabel={changeLabel}
                    onOpenDiff={() =>
                      onOpenDiff(
                        item.checkpointId,
                        entry.path,
                        entry.changeType,
                      )
                    }
                  />
                ))}
                {manifest.entries.length > EXPANDED_FILE_LIMIT ? (
                  <span className="top-bar-timeline-files-more">
                    {t("topBar.timeline.moreFiles", {
                      values: {
                        count: manifest.entries.length - EXPANDED_FILE_LIMIT,
                      },
                    })}
                  </span>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </li>
    );
  },
);

HistoryRow.displayName = "HistoryRow";

/** 顶栏「会话时间轴」：用户消息搜索定位 + 检查点文件变更 + 回滚。
 *
 *  原 UserMessageRail（悬浮胶囊）与本组件合并：列表数据是同源的
 *  `listUserMessages`（含压缩边界），叠加 `listCheckpointManifestEntries`
 *  纯读 manifest 的条目统计；行点击展开该轮文件变更，行首编号点击定位到
 *  消息（复用聊天区的锚点保留翻页）。键盘、搜索、排序、固定等交互保留。
 */
type CheckpointTimelineButtonProps = {
  /** 子代理会话只读，不提供回滚入口。 */
  allowRollback?: boolean;
  /** 联动的聊天视口键：主聊天区用 MAIN_CHAT_VIEWPORT，会话面板传各自注册的键。 */
  viewportKey?: string;
  /**
   * popover：顶栏入口（订阅全局快捷键，缺省）；
   * inline：会话面板内嵌入口（不订阅全局快捷键，避免多面板同时响应）。
   */
  variant?: "popover" | "inline";
};

export const CheckpointTimelineButton = ({
  allowRollback = true,
  viewportKey = MAIN_CHAT_VIEWPORT,
  variant = "popover",
}: CheckpointTimelineButtonProps): React.JSX.Element | null => {
  const { t } = useI18n();
  const isInline = variant === "inline";
  const shortcutLabel = useShortcutLabel("openUserMessageRail");
  const {
    messages,
    activeConversationId,
    conversationVersion,
    hasMoreMessages,
    loadOlderMessages,
    handleRollback,
    rollbackPreparingMessageId,
    rollbackPreview,
    isStreaming,
    isAborting,
  } = useChatConversationContext();
  const viewport = useChatViewport(viewportKey);
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;

  const [isOpen, setIsOpen] = useState(false);
  const [isClosing, setIsClosing] = useState(false);
  const [prevOpen, setPrevOpen] = useState(isOpen);

  // 收起时保留一帧渲染，让 dropdown-pop-out 播完再卸载。
  if (isOpen !== prevOpen) {
    setPrevOpen(isOpen);
    setIsClosing(!isOpen);
  }

  const [isPinned, setIsPinned] = useState(false);
  const [order, setOrder] = useState<TimelineOrder>(readTimelineOrder);
  const [rows, setRows] = useState<{
    conversationId: string;
    items: UserMessageSummary[];
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [manifests, setManifests] = useState<{
    conversationId: string;
    byCheckpoint: Map<string, CheckpointManifestEntriesResult>;
  } | null>(null);
  const [expandedMessageIds, setExpandedMessageIds] = useState<Set<string>>(
    new Set(),
  );
  const [preparingMessageId, setPreparingMessageId] = useState<string | null>(
    null,
  );
  const [loadError, setLoadError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  /** 方向键浏览过：无搜索词时也显示键盘高亮（关闭面板后复位）。 */
  const [keyboardNav, setKeyboardNav] = useState(false);
  const [visibleIndices, setVisibleIndices] = useState<Set<number>>(new Set());
  // 定位遮罩：目标消息还在未加载的分页里时置位。
  const [locating, setLocating] = useState(false);
  const [locateRect, setLocateRect] = useState<{
    top: number;
    left: number;
    width: number;
    height: number;
  } | null>(null);
  /** 下拉面板的视口坐标：portal 到 body 后按触发按钮的矩形定位。 */
  const [panelAnchor, setPanelAnchor] = useState<{
    top: number;
    left?: number;
    right?: number;
    transformOrigin: string;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dropdownRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  /** 点击图标 / 快捷键打开时置位：面板提交后聚焦搜索框。 */
  const focusSearchOnOpenRef = useRef(false);
  const itemCacheRef = useRef<Map<string, ItemCacheEntry>>(new Map());
  const preparingRef = useRef(false);
  const messagesRef = useRef(messages);
  const hasMoreMessagesRef = useRef(hasMoreMessages);
  const queryRef = useRef(query);
  messagesRef.current = messages;
  hasMoreMessagesRef.current = hasMoreMessages;
  queryRef.current = query;
  // 定位在途标志：期间忽略新的定位，防止两轮互相踩踏。
  const locatingRef = useRef(false);
  const locateContainerRef = useRef<HTMLElement | null>(null);
  // 定位结束后补一次可见高亮计算（定位期间计算被跳过）。
  const scheduleVisibleComputeRef = useRef<(() => void) | null>(null);
  /** 排序切换后让键盘高亮跟随原来那一条。 */
  const pendingActiveIdRef = useRef<string | null>(null);
  const entriesRef = useRef<TimelineEntry[]>([]);

  const fetchedConversationIdRef = useRef<string | undefined>(undefined);
  const fetchedVersionRef = useRef<number>(-1);

  // 全量用户消息：会话切换立即拉取；同会话版本成串变化合并为一次；
  // 定位翻页期间每页都会 bump，暂停拉取，结束后补一次。
  useEffect(() => {
    if (!activeConversationId) {
      fetchedConversationIdRef.current = undefined;
      fetchedVersionRef.current = -1;
      setRows(null);
      return;
    }
    if (locating) {
      return;
    }
    const isSameConversation =
      fetchedConversationIdRef.current === activeConversationId;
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
        .listUserMessages(activeConversationId)
        .then((items) => {
          if (cancelled) return;
          fetchedConversationIdRef.current = activeConversationId;
          fetchedVersionRef.current = conversationVersion;
          setRows({ conversationId: activeConversationId, items });
        })
        .catch(() => {
          if (!cancelled) {
            setRows((current) =>
              current?.conversationId === activeConversationId ? current : null,
            );
          }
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
    const timer = window.setTimeout(fetchList, USER_MESSAGES_REFETCH_DELAY_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeConversationId, conversationVersion, locating]);

  // 用户消息签名：流式期间 messages 每来一个 token 都会变，而用户消息本身
  // 不变。预览要做 Markdown 剥离 + chip 解析，不能跟着 token 重算。
  const userMessageSignature = useMemo(() => {
    const parts: string[] = [];
    for (const message of messages) {
      if (message.role !== "user") {
        continue;
      }
      parts.push(
        `${message.id}:${message.checkpointId ?? ""}:${
          message.isContextCompaction ? 1 : 0
        }:${message.content.length}`,
      );
    }
    return parts.join("|");
  }, [messages]);

  // 时间顺序的用户消息：DB 全量 + 内存窗口中尚未落库的新消息。
  const entries = useMemo((): TimelineEntry[] => {
    const seen = new Set<string>();
    const list: TimelineEntry[] = [];
    const push = (
      messageId: string,
      checkpointId: string,
      createdAt: string,
      content: string,
      isContextCompaction: boolean,
    ): void => {
      if (!messageId || seen.has(messageId)) {
        return;
      }
      seen.add(messageId);
      list.push({
        messageId,
        checkpointId,
        createdAt,
        content,
        isContextCompaction,
      });
    };
    if (rows && rows.conversationId === activeConversationId) {
      for (const row of rows.items) {
        push(
          row.id,
          row.checkpointId ?? "",
          row.createdAt,
          row.content,
          row.isContextCompaction,
        );
      }
    }
    for (const message of messagesRef.current) {
      if (message.role === "user") {
        push(
          message.id,
          message.checkpointId ?? "",
          "",
          message.content,
          message.isContextCompaction === true,
        );
      }
    }
    return list;
    // messages 只作最新读取源：签名未变时复用上次结果。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConversationId, rows, userMessageSignature]);
  entriesRef.current = entries;

  const checkpointIds = useMemo(
    () => entries.map((entry) => entry.checkpointId).filter(Boolean),
    [entries],
  );
  const checkpointKey = checkpointIds.join("|");

  // 批量读取全部检查点的 manifest 条目：纯读本机 JSON，不扫描工作树。
  // 版本变化时静默重读；已有数据不清空，避免面板闪烁。
  useEffect(() => {
    if (!activeConversationId || !checkpointKey) {
      setManifests(null);
      return;
    }
    let cancelled = false;
    window.snow
      .listCheckpointManifestEntries(checkpointIds)
      .then((results) => {
        if (!cancelled) {
          setManifests({
            conversationId: activeConversationId,
            byCheckpoint: new Map(
              results.map((result) => [result.checkpointId, result]),
            ),
          });
        }
      })
      .catch(() => {
        // 读取失败保留现有快照：统计徽标退化为不显示。
      });
    return () => {
      cancelled = true;
    };
    // checkpointKey 变化即节点集合变化；checkpointIds 引用每次 render 都可能重建。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeConversationId, checkpointKey, conversationVersion]);

  const isPanelVisible = isOpen || isClosing;

  // 下拉面板 portal 到 body：顶栏主区会裁掉它，而开合时改主区 overflow
  // 会让同一块岛屿里的项目标签栏重新分层、闪一下，所以按视口坐标定位。
  useLayoutEffect(() => {
    if (!isPanelVisible) {
      return undefined;
    }
    const syncAnchor = (): void => {
      const anchor = containerRef.current;
      if (!anchor) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const top = rect.bottom + 6;
      // 优先左对齐按钮向右展开；右侧剩余宽度放不下时再右对齐按钮向左展开。
      const dropdownWidth = Math.min(
        DROPDOWN_MAX_WIDTH,
        window.innerWidth - 32,
      );
      if (rect.left + dropdownWidth <= window.innerWidth - 12) {
        setPanelAnchor({
          top,
          left: Math.max(12, rect.left),
          transformOrigin: "top left",
        });
        return;
      }
      setPanelAnchor({
        top,
        right: Math.max(12, window.innerWidth - rect.right),
        transformOrigin: "top right",
      });
    };
    syncAnchor();
    window.addEventListener("resize", syncAnchor);
    return () => window.removeEventListener("resize", syncAnchor);
  }, [isPanelVisible]);

  const manifestMap =
    manifests && manifests.conversationId === activeConversationId
      ? manifests.byCheckpoint
      : null;

  // 列表项派生数据：仅面板打开时计算，按 id + 内容缓存。
  const items = useMemo((): TimelineItem[] => {
    if (!isPanelVisible) {
      return [];
    }
    const prevCache = itemCacheRef.current;
    const nextCache = new Map<string, ItemCacheEntry>();
    const built = entries.map((entry) => {
      const cached = prevCache.get(entry.messageId);
      let data: ItemPreviewData;
      if (
        cached &&
        cached.content === entry.content &&
        cached.isContextCompaction === entry.isContextCompaction
      ) {
        data = cached.data;
        nextCache.set(entry.messageId, cached);
      } else {
        data = derivePreview(entry.content, entry.isContextCompaction);
        nextCache.set(entry.messageId, {
          content: entry.content,
          isContextCompaction: entry.isContextCompaction,
          data,
        });
      }
      return {
        ...entry,
        ...data,
        createdAtDate: parseDbTimestamp(entry.createdAt),
      };
    });
    itemCacheRef.current = nextCache;
    return built;
  }, [entries, isPanelVisible]);

  // 搜索词按空白切分做 AND 匹配；过滤走延迟值，长会话逐字输入时先响应输入。
  const deferredQuery = useDeferredValue(query);
  const searchTerms = useMemo(
    () => parseSearchTerms(deferredQuery),
    [deferredQuery],
  );

  /** 展示顺序由 order 决定（默认最新在上）。搜索态先按精确命中分层。 */
  const filteredItems = useMemo(() => {
    type Entry = {
      item: TimelineItem;
      index: number;
      highlight: MatchRange[] | null;
      fuzzyTerms: number;
    };
    const list: Entry[] = [];
    const total = items.length;
    for (let offset = 0; offset < total; offset++) {
      const index = order === "newest" ? total - 1 - offset : offset;
      const item = items[index];
      if (searchTerms.length === 0) {
        list.push({ item, index, highlight: null, fuzzyTerms: 0 });
        continue;
      }
      const match = matchSearchTerms(item.searchText, searchTerms);
      if (match) {
        list.push({
          item,
          index,
          highlight: match.ranges,
          fuzzyTerms: match.fuzzyTerms,
        });
      }
    }
    return searchTerms.length === 0
      ? list
      : list.sort((a, b) => a.fuzzyTerms - b.fuzzyTerms);
  }, [items, searchTerms, order]);

  /** 是否显示键盘高亮：有搜索词，或用户已用方向键浏览。 */
  const showActive = searchTerms.length > 0 || keyboardNav;

  /** 「#12」或纯数字直接定位到第 N 条用户消息。 */
  const numericTarget = useMemo(() => {
    const match = query.trim().match(/^#?(\d{1,6})$/);
    if (!match) return null;
    const ordinal = Number(match[1]);
    if (!Number.isFinite(ordinal) || ordinal < 1) return null;
    const item = items[ordinal - 1];
    return item ? { item, ordinal } : null;
  }, [query, items]);

  const handleToggleOrder = useCallback((): void => {
    pendingActiveIdRef.current =
      filteredItems[activeIndex]?.item.messageId ?? null;
    setOrder((prev) => {
      const next: TimelineOrder = prev === "newest" ? "oldest" : "newest";
      // 立刻落盘：重启、切会话都沿用这次的选择。
      window.localStorage.setItem(TIMELINE_ORDER_STORAGE_KEY, next);
      return next;
    });
    // 焦点交还搜索框，切换后还能接着用方向键浏览。
    searchInputRef.current?.focus();
  }, [activeIndex, filteredItems]);

  useEffect(() => {
    const pendingId = pendingActiveIdRef.current;
    if (!pendingId) return;
    pendingActiveIdRef.current = null;
    const position = filteredItems.findIndex(
      (entry) => entry.item.messageId === pendingId,
    );
    if (position >= 0) setActiveIndex(position);
  }, [filteredItems]);

  /** 键盘循环步进：到头再按一次回绕。 */
  const stepActive = useCallback(
    (delta: number): void => {
      const total = filteredItems.length;
      if (total === 0) return;
      setActiveIndex((prev) => {
        const next = prev + delta;
        if (next < 0) return total - 1;
        if (next >= total) return 0;
        return next;
      });
    },
    [filteredItems.length],
  );

  const toggleExpanded = useCallback((messageId: string): void => {
    setExpandedMessageIds((current) => {
      const next = new Set(current);
      if (next.has(messageId)) {
        next.delete(messageId);
      } else {
        next.add(messageId);
      }
      return next;
    });
  }, []);

  const openDiffInPanel = useCallback(
    (checkpointId: string, path: string, changeType: string): void => {
      rightPanelEvents.emit("open-checkpoint-diff", {
        checkpointId,
        filePath: path,
        changeType,
      });
    },
    [],
  );

  // 撤下定位遮罩：恢复消息列表绘制并卸掉骨架屏。
  const finishLocating = useCallback((): void => {
    locatingRef.current = false;
    locateContainerRef.current?.classList.remove("is-locating-message");
    locateContainerRef.current = null;
    setLocating(false);
    setLocateRect(null);
    scheduleVisibleComputeRef.current?.();
  }, []);

  // 骨架屏遮罩跟随滚动容器的位置与尺寸。
  useLayoutEffect(() => {
    if (!locating) {
      return;
    }
    const syncRect = (): void => {
      const container = viewportRef.current?.scrollContainerRef.current;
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
  }, [locating]);

  // 定位途中卸载：遮罩类必须摘干净，否则重建后的消息区会一直隐藏绘制。
  useEffect(() => {
    return () => {
      locatingRef.current = false;
      locateContainerRef.current?.classList.remove("is-locating-message");
      locateContainerRef.current = null;
    };
  }, []);

  // 定位到某条用户消息：不在 DOM 里就逐轮翻页直到出现；随后逐帧补偿
  // 反虚拟化造成的位移，直到位置与 scrollHeight 连续若干帧稳定。
  const locateMessage = useCallback(
    async (messageId: string): Promise<void> => {
      const currentViewport = viewportRef.current;
      const container = currentViewport?.scrollContainerRef.current ?? null;
      if (!currentViewport || !container) {
        return;
      }
      if (locatingRef.current) {
        return;
      }

      // 标记为用户主动滚动：避免 ResizeObserver 在翻页后把视口拽回底部。
      currentViewport.isUserScrollIntentRef.current = true;
      currentViewport.isInitialBottomPositioningRef.current = false;
      currentViewport.shouldStickToBottomRef.current = false;

      setIsOpen(false);
      setKeyboardNav(false);

      let el = findMessageElement(container, messageId);
      const needsPaging = !el;
      if (needsPaging) {
        locatingRef.current = true;
        locateContainerRef.current = container;
        container.classList.add("is-locating-message");
        setLocating(true);
      }

      try {
        let pageSize = LOCATE_PAGE_SIZE_MIN;
        let round = 0;
        // container.isConnected：定位途中切换会话会整体重建 .chat-area。
        while (!el && container.isConnected && round < LOCATE_MAX_LOAD_ROUNDS) {
          // 每轮读最新句柄：翻页会 bump 版本号并重新注册，hasMore 可能已翻 false。
          const latest = viewportRef.current;
          if (!latest || !latest.hasMoreMessages) {
            break;
          }
          round++;
          if (latest.isLoadingOlderMessages) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            continue;
          }
          await latest.loadOlderMessages(pageSize);
          pageSize = Math.min(pageSize * 2, LOCATE_PAGE_SIZE_MAX);
          await nextFrame();
          el = findMessageElement(container, messageId);
        }

        if (!el) {
          return;
        }

        let prevOffsetTop = Number.NaN;
        let stableFrames = 0;
        for (let frame = 0; frame < LOCATE_SETTLE_MAX_FRAMES; frame++) {
          if (
            currentViewport.scrollContainerRef.current !== container ||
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
          // 不以 scrollHeight 不变作为稳定条件：流式输出会在目标下方不断
          // 增长内容，目标位置其实早已稳定，等总高度不变会白等到帧上限。
          const isStable =
            aligned &&
            Math.abs(offsetTop - prevOffsetTop) <= 0.5 &&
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
          if (!aligned) {
            container.scrollTop = desiredScrollTop;
          }
          await nextFrame();
        }
      } finally {
        if (needsPaging) {
          finishLocating();
        }
      }
    },
    [finishLocating],
  );

  // 可视高亮：滚动/缩放时按消息 id 读几何，滚动停下后补算一次。
  useEffect(() => {
    const container = viewport?.scrollContainerRef.current ?? null;
    if (!container) {
      setVisibleIndices(new Set());
      return;
    }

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
      if (locatingRef.current) {
        return;
      }
      if (measureScrollVelocity() > VISIBILITY_FAST_SCROLL_PX_PER_MS) {
        scheduleAfterFastScroll();
        return;
      }
      const userMessages = entriesRef.current;
      if (userMessages.length === 0) {
        setVisibleIndices(new Set());
        return;
      }

      // 单次遍历建立 id → 矩形索引，避免逐条 querySelector 的 O(n²)。
      const wantedIds = new Set<string>();
      for (const message of userMessages) {
        wantedIds.add(message.messageId);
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
      const THRESHOLD = 40;
      for (let i = 0; i < userMessages.length; i++) {
        const rect = rectById.get(userMessages[i].messageId);
        if (!rect) continue;
        if (
          rect.bottom > containerRect.top + THRESHOLD &&
          rect.top < containerRect.bottom - THRESHOLD
        ) {
          visible.add(i);
        }
      }

      setVisibleIndices((prev) => {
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

    const raf = requestAnimationFrame(computeVisible);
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
  }, [viewport, activeConversationId, conversationVersion]);

  // 滚动容器/排序重排后把「当前视口所在的消息」滚到列表中部。
  const scrollVisibleItemIntoCenter = useCallback((): void => {
    const list = listRef.current;
    const target = list?.querySelector<HTMLElement>(
      ".top-bar-timeline-row.is-visible",
    );
    if (!list || !target) return;
    const listRect = list.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    list.scrollTop +=
      targetRect.top -
      listRect.top -
      (list.clientHeight - targetRect.height) / 2;
  }, []);

  // 面板挂载后（portal 定位就绪）再对齐当前视口所在的消息。
  useLayoutEffect(() => {
    if (!isOpen) return;
    // 搜索态没有「视口项」这层语义，打开时回到结果顶部即可。
    if (queryRef.current.trim()) {
      if (listRef.current) listRef.current.scrollTop = 0;
      return;
    }
    scrollVisibleItemIntoCenter();
  }, [isOpen, order, panelAnchor, scrollVisibleItemIntoCenter]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    if (rollbackPreview || rollbackPreparingMessageId) {
      setIsOpen(false);
    }
  }, [isOpen, rollbackPreview, rollbackPreparingMessageId]);

  // 会话切换时收起面板并清空展开/准备/搜索态。
  useEffect(() => {
    setIsOpen(false);
    setExpandedMessageIds(new Set());
    setPreparingMessageId(null);
    setLoadError(null);
    setQuery("");
    setKeyboardNav(false);
    setActiveIndex(0);
    preparingRef.current = false;
  }, [activeConversationId]);

  // 收起动画结束后再卸载面板。
  useEffect(() => {
    if (!isClosing) {
      return undefined;
    }
    const timer = window.setTimeout(() => setIsClosing(false), 160);
    return () => window.clearTimeout(timer);
  }, [isClosing]);

  // 点击面板外部关闭（固定时忽略）。
  useEffect(() => {
    if (!isOpen) {
      return undefined;
    }
    const handleClickOutside = (event: MouseEvent): void => {
      if (isPinned) {
        return;
      }
      const target = event.target as Node;
      // 面板在 body 层：命中面板内部不算「外部」。
      if (dropdownRef.current?.contains(target)) {
        return;
      }
      if (containerRef.current && !containerRef.current.contains(target)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("pointerdown", handleClickOutside, true);
    return () => {
      document.removeEventListener("pointerdown", handleClickOutside, true);
    };
  }, [isOpen, isPinned]);

  // 快捷键打开/关闭：打开后焦点落到搜索框。内嵌实例不订阅，快捷键统一由顶栏入口处理。
  useEffect(() => {
    if (isInline) {
      return undefined;
    }
    return shortcutEvents.on("toggle-user-message-rail", () => {
      setIsOpen((prev) => {
        if (prev) {
          focusSearchOnOpenRef.current = false;
          return false;
        }
        focusSearchOnOpenRef.current = true;
        return true;
      });
    });
  }, [isInline]);

  // 面板挂载（portal 定位就绪）后再把焦点交给搜索框。
  useEffect(() => {
    if (!isOpen || !focusSearchOnOpenRef.current) {
      return;
    }
    const input = searchInputRef.current;
    if (!input) {
      return;
    }
    focusSearchOnOpenRef.current = false;
    // 再次打开时全选上次的搜索词：直接输入即替换。
    input.focus();
    input.select();
  }, [isOpen, panelAnchor]);

  // 搜索词变化时回到第一条结果。
  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  // 结果集缩短后把高亮索引夹回有效范围。
  useEffect(() => {
    setActiveIndex((prev) =>
      prev < filteredItems.length
        ? prev
        : Math.max(0, filteredItems.length - 1),
    );
  }, [filteredItems.length]);

  // 键盘移动高亮时把该项滚进可视区。
  useEffect(() => {
    if (!isOpen || !showActive) return;
    const target = filteredItems[activeIndex];
    if (!target) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-history-index="${target.index}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, filteredItems, isOpen, showActive]);

  const jumpToActive = useCallback((): void => {
    const target = filteredItems[activeIndex];
    if (target) {
      void locateMessage(target.item.messageId);
    }
  }, [activeIndex, filteredItems, locateMessage]);

  const handleLocate = useCallback(
    (messageId: string): void => {
      void locateMessage(messageId);
    },
    [locateMessage],
  );

  const goToEdge = useCallback(
    (edge: "first" | "last"): void => {
      const total = filteredItems.length;
      if (total === 0) return;
      const nextIndex = edge === "first" ? 0 : total - 1;
      setActiveIndex(nextIndex);
      const target = filteredItems[nextIndex];
      if (target) {
        void locateMessage(target.item.messageId);
      }
    },
    [filteredItems, locateMessage],
  );

  const selectRollback = useCallback(
    (messageId: string): void => {
      if (preparingRef.current) {
        return;
      }
      preparingRef.current = true;
      setLoadError(null);
      setPreparingMessageId(messageId);

      void (async () => {
        try {
          // 目标可能仍在分页窗口之外：先加载进内存窗口，否则 handleRollback
          // 找不到它而静默失败（与回滚目标选择器同一处理）。
          const isReady = await ensureMessageLoaded(
            messageId,
            {
              isLoaded: (targetId) =>
                messagesRef.current.some((message) => message.id === targetId),
              hasMoreMessages: () => hasMoreMessagesRef.current,
              getLoadedCount: () => messagesRef.current.length,
              loadOlderMessages,
              isCancelled: () => false,
            },
            TARGET_LOAD_BUDGET,
          );
          if (!isReady) {
            setLoadError(t("rollbackPicker.loadFailed"));
            return;
          }
          setIsOpen(false);
          handleRollback(messageId);
        } finally {
          preparingRef.current = false;
          setPreparingMessageId((current) =>
            current === messageId ? null : current,
          );
        }
      })();
    },
    [handleRollback, loadOlderMessages, t],
  );

  const rollbackDisabled =
    !allowRollback ||
    isStreaming ||
    isAborting ||
    Boolean(rollbackPreview) ||
    Boolean(rollbackPreparingMessageId);

  const closePanel = useCallback((): void => {
    // 焦点在面板里时，关闭后还给触发按钮，避免掉到 body。
    const panelHadFocus = !!dropdownRef.current?.contains(
      document.activeElement,
    );
    setIsOpen(false);
    if (panelHadFocus) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, []);

  const handleSearchKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ): void => {
    // 中文/日文输入法确认候选词的 Enter 不应被当成「跳转」。
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const total = filteredItems.length;
      if (total === 0) return;
      if (!showActive) {
        // 首次按方向键只亮出高亮，不跳过首项。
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
        void locateMessage(numericTarget.item.messageId);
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
      closePanel();
    }
  };

  // 没有任何用户消息时不渲染入口（新会话 / 历史尚未加载）。
  if (entries.length === 0 && !loading) {
    return null;
  }

  const triggerTitle = t("topBar.timeline.title");

  const orderToggleLabel =
    order === "newest"
      ? t("chat.userMessageRail.orderToggleToOldest")
      : t("chat.userMessageRail.orderToggleToNewest");

  // 列表项时间：当天「HH:mm」、昨天、一周内星期、更早「M/D」（与侧边栏一致）。
  const now = new Date();
  const formatItemTime = (item: TimelineItem): string => {
    const time = item.createdAtDate.getTime();
    if (!Number.isFinite(time) || time <= 0) {
      return item.checkpointId ? formatCheckpointTime(item.checkpointId) : "";
    }
    const label = formatTimeLabel(item.createdAtDate, now, t);
    return label === "yesterday"
      ? t("sidebar.chatTimeYesterday", { defaultValue: "Yesterday" })
      : label;
  };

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
    <div
      className={`top-bar-timeline-menu${isInline ? " is-inline" : ""}`}
      ref={containerRef}
    >
      <button
        ref={triggerRef}
        className={`icon-btn ghost top-bar-timeline-btn${isOpen ? " active" : ""}`}
        type="button"
        aria-label={triggerTitle}
        title={
          !isInline && shortcutLabel
            ? `${triggerTitle} (${shortcutLabel})`
            : triggerTitle
        }
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? "conversation-history-results" : undefined}
        onClick={() => {
          if (isOpen) {
            closePanel();
            return;
          }
          focusSearchOnOpenRef.current = true;
          setIsOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape" && isOpen) {
            event.preventDefault();
            closePanel();
          }
        }}
      >
        <History size={16} strokeWidth={1.8} />
      </button>
      {isPanelVisible && panelAnchor
        ? createPortal(
            <div
              ref={dropdownRef}
              className={`top-bar-timeline-dropdown${isClosing ? " is-closing" : ""}`}
              style={{
                top: panelAnchor.top,
                left: panelAnchor.left,
                right: panelAnchor.right,
                transformOrigin: panelAnchor.transformOrigin,
              }}
              role="dialog"
              aria-label={triggerTitle}
            >
              <div className="top-bar-timeline-search">
                <Search size={12} strokeWidth={2} aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setKeyboardNav(false);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  placeholder={t("chat.userMessageRail.searchPlaceholder")}
                  aria-label={t("chat.userMessageRail.searchPlaceholder")}
                  aria-controls="conversation-history-results"
                  aria-activedescendant={
                    showActive && filteredItems[activeIndex]
                      ? `conversation-history-option-${filteredItems[activeIndex].item.messageId}`
                      : undefined
                  }
                  spellCheck={false}
                  autoComplete="off"
                />
                {query.length > 0 ? (
                  <button
                    type="button"
                    className="top-bar-timeline-search-clear"
                    onClick={() => {
                      setQuery("");
                      searchInputRef.current?.focus();
                    }}
                    aria-label={t("chat.userMessageRail.searchClear")}
                  >
                    <X size={12} strokeWidth={2} aria-hidden="true" />
                  </button>
                ) : null}
                <span
                  className="top-bar-timeline-dropdown-count"
                  aria-live="polite"
                >
                  {searchTerms.length > 0
                    ? `${filteredItems.length}/${items.length}`
                    : items.length}
                </span>
                <button
                  className={`top-bar-timeline-pin-btn${isPinned ? " active" : ""}`}
                  type="button"
                  aria-label={t("topBar.todo.pin")}
                  title={t("topBar.todo.pin")}
                  aria-pressed={isPinned}
                  onClick={() => setIsPinned((pinned) => !pinned)}
                >
                  <Pin size={13} strokeWidth={1.8} />
                </button>
              </div>
              {loadError ? (
                <div className="top-bar-timeline-error" role="alert">
                  {loadError}
                </div>
              ) : null}
              {numericTarget ? (
                <button
                  type="button"
                  className="top-bar-timeline-numeric-hint"
                  onClick={() =>
                    void locateMessage(numericTarget.item.messageId)
                  }
                >
                  <CornerDownLeft
                    size={12}
                    strokeWidth={2}
                    aria-hidden="true"
                  />
                  {t("chat.userMessageRail.goToMessageNumber", {
                    values: { number: numericTarget.ordinal },
                  })}
                </button>
              ) : null}
              <div
                id="conversation-history-results"
                ref={listRef}
                className="top-bar-timeline-list"
                role="listbox"
                aria-label={triggerTitle}
              >
                {filteredItems.length === 0 ? (
                  <div className="top-bar-timeline-empty">
                    <span>{t("chat.userMessageRail.searchEmpty")}</span>
                    {query.length > 0 ? (
                      <button
                        type="button"
                        className="top-bar-timeline-empty-reset"
                        onClick={() => {
                          setQuery("");
                          searchInputRef.current?.focus();
                        }}
                      >
                        {t("chat.userMessageRail.searchClear")}
                      </button>
                    ) : null}
                  </div>
                ) : (
                  filteredItems.map(({ item, index, highlight }, position) => (
                    <HistoryRow
                      key={item.messageId}
                      item={item}
                      index={index}
                      isVisible={visibleIndices.has(index)}
                      isActive={showActive && position === activeIndex}
                      highlight={highlight}
                      timeLabel={formatItemTime(item)}
                      manifest={
                        item.checkpointId
                          ? (manifestMap?.get(item.checkpointId) ?? null)
                          : null
                      }
                      isExpanded={expandedMessageIds.has(item.messageId)}
                      isPreparing={preparingMessageId === item.messageId}
                      rollbackDisabled={rollbackDisabled}
                      conversationVersion={conversationVersion}
                      onToggle={toggleExpanded}
                      onLocate={handleLocate}
                      onRollback={selectRollback}
                      onOpenDiff={openDiffInPanel}
                    />
                  ))
                )}
              </div>
              {filteredItems.length > 0 ? (
                <div className="top-bar-timeline-footer">
                  <span className="top-bar-timeline-key-hint">
                    <ChevronUp size={11} strokeWidth={2} aria-hidden="true" />
                    <ChevronDown size={11} strokeWidth={2} aria-hidden="true" />
                    {t("chat.userMessageRail.navigateHint")}
                  </span>
                  <span className="top-bar-timeline-key-hint">
                    <CornerDownLeft
                      size={11}
                      strokeWidth={2}
                      aria-hidden="true"
                    />
                    {t("chat.userMessageRail.jumpHint")}
                  </span>
                  <button
                    type="button"
                    className="top-bar-timeline-order-toggle"
                    onClick={handleToggleOrder}
                    title={orderToggleLabel}
                    aria-label={orderToggleLabel}
                  >
                    {order === "newest" ? (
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
                    {order === "newest"
                      ? t("chat.userMessageRail.orderNewest")
                      : t("chat.userMessageRail.orderOldest")}
                  </button>
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
      {locateOverlay}
    </div>
  );
};
