import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { ChatInputSendOptions } from "../../chatInput/types";
import { useChatConversationContext } from "../components/ChatConversationContext";
import { TASK_FOOTER_PENDING_ATTRIBUTE } from "../components/PluginMessageFooters";
import {
  createStreamGrowthSmoother,
  type StreamGrowthSmoother,
} from "../components/streamGrowthSmoother";
import {
  computeFillPageSize,
  computeScrollPageSize,
  isMinimalTranscriptMode,
  loadedWindowSignature,
  measureChatViewportContentHeight,
  rememberChatViewportMetrics,
} from "../utils/adaptivePaging";
import { registerMessageWindowViewGate } from "../utils/messageWindow";
import {
  readScrollPosition,
  saveScrollPosition,
  clearScrollPosition,
  consumeScrollToBottomOnOpen,
} from "../utils/scrollMemory";
import { useToolCardStyle } from "../../../../utils/toolCardStyle";

type PendingScrollRestore = {
  conversationId: string;
  requestId: number;
  /** 发起翻页时的更早页版本：版本前进即说明新页已写入。 */
  pageVersion: number;

  firstMessageId: string | undefined;
  /** 恢复收敛轮次计数（防御性上限）。 */
  rounds: number;
};

type ScrollAnchorCandidate = {
  element: Element;
  contentOffset: number;
};

type ScrollAnchorLock = {
  container: HTMLDivElement;
  /** 视口内自上而下的若干锚点：首个被移除（极简模式集合改挂）时顺延下一个。 */
  anchors: ScrollAnchorCandidate[];
  /** 上次同步时的 scrollTop：与之的差值即浏览器原生锚定已做的补偿。 */
  expectedScrollTop: number;
};

const LOAD_OLDER_SCROLL_THRESHOLD = 96;
// 提前翻页距离（视口高度倍数）：新页在视口上方落地，由原生滚动锚定无感补偿，
// 不必等滚到顶再硬停翻页（极简模式一页常常只有几像素可见高度）。
const LOAD_OLDER_PREFETCH_SCREENS = 2;
const MAX_SCROLL_ANCHOR_CANDIDATES = 4;
const SHOW_SCROLL_TO_BOTTOM_THRESHOLD = 160;
const STICK_TO_BOTTOM_THRESHOLD = 16;

const USER_SCROLL_INTENT_WINDOW_MS = 750;
// 显式跟随动作（发送 / 手动滚到底 / 首屏定位）后的跟随宽限：内容异步落定
// 期间继续钉底。run 结束不续期也不追底——结束在哪就停在哪。
const FOLLOW_GRACE_MS = 1200;
// 首屏定位收敛：高度连续这么多帧静止、且没有在途布局才结束逐帧钉底，
// 避免异步布局在「滚到底」之后把底部推离视口（表现为又往上退一段）。
const INITIAL_SETTLE_QUIET_FRAMES = 24;
// 首屏逐帧钉底的时长上限：兜住持续变化的布局，不让它长期抢占视口。
const INITIAL_SETTLE_MAX_MS = 6000;
const INITIAL_FOOTER_WAIT_MS = 400;

const SCROLL_RESTORE_WATCHDOG_STABLE_FRAMES = 12;
const SCROLL_RESTORE_WATCHDOG_MAX_FRAMES = 90;

// 顶部续页看门狗：翻页在途超过该时长仍未收尾即视为卡死（收尾信号丢失 / IPC 挂死）。
const OLDER_LOAD_STALL_TIMEOUT_MS = 8000;
// 两次续页发起的最小间隔：连续滚动事件没必要每帧都重走一遍翻页准备。
const OLDER_LOAD_RETRY_MIN_INTERVAL_MS = 200;
// 快滚判定（px/ms）：超过它就把翻页推迟到滚动停下。翻页落地要跑多轮锚点校正
// 并逐帧写 scrollTop，与惯性滚动较劲，快滚时表现为明显顿挫。
const SCROLL_FAST_VELOCITY_PX_PER_MS = 1.2;
// 速度采样的有效期：超过这个时长没有新滚动事件，视为已经停下。
const SCROLL_VELOCITY_STALE_MS = 130;
// 滚动停下后补查的延迟：略大于上面的有效期，第一次到点就能判定为已停下。
const SCROLL_SETTLE_RECHECK_MS = 150;
// 极简模式视口填充续页：单轮尝试上限与无视觉进展轮次上限。
const AUTO_FILL_MAX_ROUNDS = 12;
const AUTO_FILL_STALL_LIMIT = 2;

const measureAnchorContentOffset = (
  container: HTMLDivElement,
  anchor: Element,
): number =>
  anchor.getBoundingClientRect().top -
  container.getBoundingClientRect().top +
  container.scrollTop;

/** 取视口内自上而下的若干消息节点作为锚点（节点文档顺序即纵向顺序，二分定位）。 */
const collectScrollAnchors = (
  container: HTMLDivElement,
): ScrollAnchorCandidate[] => {
  const nodes = container.querySelectorAll<HTMLElement>("[data-message-id]");
  const viewTop = container.getBoundingClientRect().top;
  const viewBottom = viewTop + container.clientHeight;
  let low = 0;
  let high = nodes.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (nodes[mid].getBoundingClientRect().bottom <= viewTop) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  const anchors: ScrollAnchorCandidate[] = [];
  for (
    let index = low;
    index < nodes.length && anchors.length < MAX_SCROLL_ANCHOR_CANDIDATES;
    index++
  ) {
    const rect = nodes[index].getBoundingClientRect();
    if (rect.top >= viewBottom) {
      break;
    }
    anchors.push({
      element: nodes[index],
      contentOffset: rect.top - viewTop + container.scrollTop,
    });
  }
  return anchors;
};

/** 重新取样锚点基线（不做校正）：滚动事件里调用，吸收用户位移。 */
const resyncScrollAnchorLock = (lock: ScrollAnchorLock): void => {
  const { container } = lock;
  const first = lock.anchors.find((anchor) =>
    container.contains(anchor.element),
  );
  const firstRect = first?.element.getBoundingClientRect();
  const viewTop = container.getBoundingClientRect().top;
  // 锚点已离开视口（用户滚远）：换成当前视口内的节点。
  if (
    !firstRect ||
    firstRect.bottom <= viewTop ||
    firstRect.top >= viewTop + container.clientHeight
  ) {
    lock.anchors = collectScrollAnchors(container);
  } else {
    lock.anchors = lock.anchors.filter((anchor) =>
      container.contains(anchor.element),
    );
    for (const anchor of lock.anchors) {
      anchor.contentOffset = measureAnchorContentOffset(
        container,
        anchor.element,
      );
    }
  }
  lock.expectedScrollTop = container.scrollTop;
};

const willNestedScrollerConsumeWheel = (
  container: HTMLElement,
  target: EventTarget | null,
  deltaY: number,
): boolean => {
  let node = target instanceof HTMLElement ? target : null;
  while (node && node !== container) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const overflowY = window.getComputedStyle(node).overflowY;
      if (overflowY === "auto" || overflowY === "scroll") {
        const maxScrollTop = node.scrollHeight - node.clientHeight;
        if (
          (deltaY < 0 && node.scrollTop > 0) ||
          (deltaY > 0 && node.scrollTop < maxScrollTop - 1)
        ) {
          return true;
        }
      }
    }
    node = node.parentElement;
  }
  return false;
};

export type ChatScrollFollowOptions = {
  /** 视图重建 key（.chat-area 的 React key 派生值）：容器整体重建时滚动状态复位。 */
  chatRenderKey: string;
  /** 项目（目录）身份：项目切换后打开的会话不恢复旧滚动位置，直接定位到底部。 */
  chatProjectKey: string;
  /** chat-area 是否实际挂载：灵动岛态下不渲染，展开时 DOM 节点整体重建。 */
  isChatAreaRendered: boolean;
  /** 当前会话是否正在压缩（压缩是显式操作，预览与边界强制保持可见）。 */
  isCompactingActive: boolean;
  /**
   * 是否注册消息窗口裁剪门控（模块级单例）。主聊天表面为 true（缺省）；
   * 会话面板传 false，避免把裁剪依据切到面板的会话上。
   */
  registerViewGate?: boolean;
};

export type ChatScrollFollowResult = {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  /** 消息区平滑增长视口的回调 ref（交给 ChatMessageList 挂到视口元素上）。 */
  streamViewportRef: (node: HTMLDivElement | null) => void;
  showScrollToBottom: boolean;
  markUserScrollIntent: (direction: number) => void;
  handleChatWheel: (event: React.WheelEvent<HTMLDivElement>) => void;
  handleChatPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleChatPointerMove: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleChatPointerLeave: (event: React.PointerEvent<HTMLDivElement>) => void;
  handleChatKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  handleChatScroll: () => void;
  handleScrollToBottom: (options?: { animate?: boolean }) => void;
  handleLoadOlderWithScroll: (pageSize?: number) => Promise<void>;
  handleSendWithScroll: (
    message: string,
    options: ChatInputSendOptions,
  ) => void;
  shouldStickToBottomRef: React.RefObject<boolean>;
  isInitialBottomPositioningRef: React.RefObject<boolean>;
  isUserScrollIntentRef: React.RefObject<boolean>;
};

/**
 * 聊天区滚动跟随控制器：滚动状态机（钉底资格推导、几何位移辨识）、即时钉底
 * （内容增长同帧内贴底，不留滞后）、消息区平滑增长（streamGrowthSmoother：
 * 内容增长先在裁剪视口内平滑过渡，再由同帧钉底带动视口平滑上移）、
 * 翻页滚动恢复（多轮收敛）、
 * ResizeObserver 钉底、事件 handlers 与滚动到底部按钮补间。从 ChatContent
 * 抽出，依赖的会话状态直接取自 ChatConversationContext；外部仅传入视图层
 * 状态（渲染 key、挂载态、压缩态）。
 */
export const useChatScrollFollow = ({
  chatRenderKey,
  chatProjectKey,
  isChatAreaRendered,
  isCompactingActive,
  registerViewGate = true,
}: ChatScrollFollowOptions): ChatScrollFollowResult => {
  const {
    messages,
    activeConversationId,
    isStreaming,
    hasMoreMessages,
    isLoadingOlderMessages,
    isInitialHistoryLoaded,
    isLoadingInitialHistory,
    olderPageVersion,
    loadOlderMessages,
    pendingToolAuthorizations,
    handleSendMessage,
  } = useChatConversationContext();
  const toolCardStyle = useToolCardStyle();

  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const hasMessages = messages.length > 0;

  const scrollRef = useRef<HTMLDivElement>(null);
  // 最近一次真实滚动的会话与位置：chat-area 以 chatRenderKey 为 key，切换会话
  // 时 DOM 已整体替换，切换 effect 里读到的是新容器的 0，只能靠滚动过程中的
  // 快照保存旧会话的位置。
  const scrollSnapshotRef = useRef<{
    conversationId: string;
    scrollTop: number;
  }>({
    conversationId: "",
    scrollTop: 0,
  });
  const activeConversationIdRef = useRef(activeConversationId);
  const olderPageVersionRef = useRef(olderPageVersion);
  const previousActiveConversationIdRef = useRef(activeConversationId);
  const previousChatRenderKeyRef = useRef(chatRenderKey);
  const previousChatProjectKeyRef = useRef(chatProjectKey);
  // 项目切换标记：跨项目重建后，目标会话首次定位直接到底部
  // （不恢复旧滚动记忆，否则会停在上次阅读位置，看起来「差一点到底」）。
  const pendingProjectSwitchResetRef = useRef(false);
  const positionedConversationIdsRef = useRef(new Set<string>());
  const pendingScrollRestoreRef = useRef<PendingScrollRestore | null>(null);
  const scrollAnchorLockRef = useRef<ScrollAnchorLock | null>(null);
  const scrollRestoreRequestIdRef = useRef(0);
  const isLoadingOlderWithScrollRef = useRef(false);
  // 一轮翻页滚动恢复的在途信号：等不到新页/被新一轮接管时也必须唤醒等待方。
  const scrollRestoreInflightRef = useRef<Promise<void> | null>(null);
  const scrollRestoreSettleRef = useRef<(() => void) | null>(null);
  const scrollRestoreWatchdogRafRef = useRef(0);
  const scrollRestoreWatchdogFramesRef = useRef(0);
  const scrollRestoreStableFramesRef = useRef(0);
  const scrolledAuthorizationSignatureRef = useRef("");
  const shouldStickToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  // 上次 scroll 事件时的几何快照：用于区分「用户滚动」与「滚动锚定/clamp 位移」。
  const lastScrollHeightRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  const isInitialBottomPositioningRef = useRef(false);
  const isUserScrollIntentRef = useRef(false);
  // 最近一次真实滚动输入（wheel/滚动条/按键/触摸）的时间戳：stick=false
  // 只允许在该输入的延续窗口内生效，见 USER_SCROLL_INTENT_WINDOW_MS。
  const lastUserScrollInputAtRef = useRef(-Infinity);
  // 最近一次真实输入的方向：-1 上行 / 1 下行 / 0 未知（触摸、滚动条拖拽）。
  const lastUserScrollInputDirectionRef = useRef(0);

  const isSmoothScrollingToBottomRef = useRef(false);

  const scrollToBottomAnimRef = useRef(0);
  const previousIsCompactingRef = useRef(isCompactingActive);
  const scrollRafIdRef = useRef(0);
  const wheelScrollbarTimerRef = useRef(0);
  // 自动续页：上一轮基线高度 + 连续未长高轮次。
  const autoFillStartHeightRef = useRef(0);
  const autoFillStallRef = useRef(0);
  // 极简模式视口填充状态（不复用旧自动续页 refs）。
  const minimalAutoFillSignatureRef = useRef("");
  const minimalAutoFillVersionRef = useRef(0);
  const minimalAutoFillRoundRef = useRef(0);
  const minimalAutoFillStallRef = useRef(0);
  const minimalAutoFillViewportRef = useRef(0);
  const minimalAutoFillTokenRef = useRef(0);
  const minimalAutoFillRafRef = useRef(0);
  const attemptAutoFillRef = useRef<() => void>(() => {});
  const previousToolCardStyleRef = useRef(toolCardStyle);
  const hasMessagesRef = useRef(hasMessages);
  const hasMoreMessagesRef = useRef(hasMoreMessages);
  // 会话层的「更早一页正在取」标志：看门狗据此区分「真在途」与「守卫卡死」。
  const isLoadingOlderMessagesRef = useRef(isLoadingOlderMessages);
  // 本轮翻页开始时间戳（0 = 无在途）：超时未收尾时由看门狗就地解锁。
  const olderLoadStartedAtRef = useRef(0);
  const topPagingRetryAtRef = useRef(0);
  // 滚动速度采样（滚动期间由 handleChatScroll 更新）：快滚时翻页让位给滚动。
  const scrollSampleRef = useRef({ top: 0, at: 0, velocity: 0 });
  const scrollSettleAtRef = useRef(0);
  const scrollSettleTimerRef = useRef(0);
  const messagesRef = useRef(messages);
  const isStreamingRef = useRef(isStreaming);
  // 显式跟随宽限窗口（时间戳）：期间 RO 钉底视同流式输出。
  const followGraceUntilRef = useRef(0);
  const previousIsStreamingRef = useRef(isStreaming);
  const isInitialHistoryLoadedRef = useRef(isInitialHistoryLoaded);
  isInitialHistoryLoadedRef.current = isInitialHistoryLoaded;
  const isLoadingInitialHistoryRef = useRef(isLoadingInitialHistory);
  isLoadingInitialHistoryRef.current = isLoadingInitialHistory;
  activeConversationIdRef.current = activeConversationId;
  olderPageVersionRef.current = olderPageVersion;
  hasMessagesRef.current = hasMessages;
  hasMoreMessagesRef.current = hasMoreMessages;
  isLoadingOlderMessagesRef.current = isLoadingOlderMessages;
  messagesRef.current = messages;
  isStreamingRef.current = isStreaming;
  const isChatAreaRenderedRef = useRef(isChatAreaRendered);
  isChatAreaRenderedRef.current = isChatAreaRendered;

  // 消息窗口裁剪门控：仅在跟随钉底时允许卸载当前会话的头部历史，
  // 用户上翻阅读、翻页恢复或首屏定位期间一律暂停。
  useEffect(() => {
    // 消息窗口裁剪门控是模块级单例：只有主聊天表面注册它。会话面板（同一窗口
    // 内的第二个聊天表面）不注册，避免把裁剪依据切到面板的会话上。
    if (!registerViewGate) {
      return;
    }
    return registerMessageWindowViewGate({
      sessionKey: () =>
        isChatAreaRenderedRef.current
          ? activeConversationIdRef.current
          : undefined,
      isFollowingBottom: () =>
        shouldStickToBottomRef.current &&
        !isLoadingOlderWithScrollRef.current &&
        pendingScrollRestoreRef.current === null &&
        !isInitialBottomPositioningRef.current,
    });
  }, [registerViewGate]);

  // 跟随路径统一入口：即时把滚动位置贴到容器底部。写入发生在内容生长的
  // 同一帧内（ResizeObserver 回调在 paint 前触发），视口不会滞后于内容。
  const pinToBottom = useCallback((): void => {
    if (isSmoothScrollingToBottomRef.current) {
      return;
    }
    if (
      isLoadingOlderWithScrollRef.current ||
      pendingScrollRestoreRef.current !== null
    ) {
      return;
    }
    const container = scrollRef.current;
    if (!container) {
      return;
    }
    const distanceFromBottom =
      container.scrollHeight - container.clientHeight - container.scrollTop;
    if (Math.abs(distanceFromBottom) > 1) {
      container.scrollTop = container.scrollHeight;
    }
    lastScrollTopRef.current = container.scrollTop;
    lastScrollHeightRef.current = container.scrollHeight;
    lastClientHeightRef.current = container.clientHeight;
  }, []);

  // 消息区平滑增长的放行条件：只在「正在跟随最新输出」时平滑——用户已
  // 离开底部、翻页恢复 / 底部补间 / 首屏定位进行中，都要求内容高度即时
  // 生效（这些路径按真实几何计算 scrollTop）。
  const canSmoothGrowth = useCallback(
    (): boolean =>
      shouldStickToBottomRef.current &&
      !isSmoothScrollingToBottomRef.current &&
      !isInitialBottomPositioningRef.current &&
      !isLoadingOlderWithScrollRef.current &&
      pendingScrollRestoreRef.current === null &&
      (isStreamingRef.current ||
        performance.now() < followGraceUntilRef.current),
    [],
  );

  const [streamViewport, setStreamViewport] = useState<HTMLDivElement | null>(
    null,
  );
  const streamViewportRef = useCallback((node: HTMLDivElement | null): void => {
    setStreamViewport(node);
  }, []);
  const growthSmootherRef = useRef<StreamGrowthSmoother | null>(null);

  useLayoutEffect(() => {
    const track = streamViewport?.firstElementChild;
    if (!streamViewport || !(track instanceof HTMLElement)) {
      return;
    }
    const smoother = createStreamGrowthSmoother(
      streamViewport,
      track,
      canSmoothGrowth,
      pinToBottom,
    );
    growthSmootherRef.current = smoother;
    return (): void => {
      smoother.dispose();
      if (growthSmootherRef.current === smoother) {
        growthSmootherRef.current = null;
      }
    };
  }, [streamViewport, canSmoothGrowth, pinToBottom]);

  // 消息窗口头部被卸载：平滑视口仍持有旧的显式高度，内容整体上移后才
  // 逐帧收缩，表现为跳一下。绘制前释放显式高度并同帧钉底。
  const previousWindowRef = useRef({
    conversationId: activeConversationId,
    messages,
  });
  useLayoutEffect(() => {
    const previous = previousWindowRef.current;
    previousWindowRef.current = {
      conversationId: activeConversationId,
      messages,
    };
    if (
      previous.conversationId !== activeConversationId ||
      previous.messages.length === 0 ||
      messages.length === 0 ||
      previous.messages[0].id === messages[0].id
    ) {
      return;
    }
    const headId = messages[0].id;
    // 新首条落在旧列表中部才是头部裁剪（翻页前插、id 迁移都不满足）。
    if (previous.messages.findIndex((message) => message.id === headId) <= 0) {
      return;
    }
    if (!shouldStickToBottomRef.current) {
      return;
    }
    growthSmootherRef.current?.release();
    pinToBottom();
  }, [activeConversationId, messages, pinToBottom]);

  // 翻页收敛后的补查：新页高度不足以把视口推离顶部阈值时（例如极简模式
  // 折叠后的轮次很矮），不会再有 scroll 事件触发下一页，需主动复查一次。
  const recheckLoadOlderRef = useRef<() => void>(() => {});

  // 结束一轮翻页滚动恢复：释放在途标记并唤醒等待该轮收敛的调用方（用户消息
  // 定位需要按页推进），避免等待一个永不抵达的信号。
  const finishScrollRestore = useCallback((): void => {
    isLoadingOlderWithScrollRef.current = false;
    olderLoadStartedAtRef.current = 0;
    const settle = scrollRestoreSettleRef.current;
    scrollRestoreSettleRef.current = null;
    scrollRestoreInflightRef.current = null;
    if (settle) {
      settle();
    }
    requestAnimationFrame(() => recheckLoadOlderRef.current());
  }, []);

  // 只补「原生滚动锚定没补上的残差」：原生锚定在平滑滚轮动画中也能无缝补偿，
  // 程序写 scrollTop 却会打断滚动动画（阻力感的来源），所以只有残差才写。
  // 原生锚定在 scrollTop 为 0 或其锚点节点被移除时不生效，残差即在这些时刻出现。
  // 调用时机（提交后的 layout effect / rAF）与上次基线（滚动事件或上轮校正）
  // 之间没有用户位移，scrollTop 的变化只可能来自原生锚定。
  const applyAnchorCorrection = useCallback((): boolean => {
    const lock = scrollAnchorLockRef.current;
    if (!lock) {
      return false;
    }
    const { container } = lock;
    if (scrollRef.current !== container) {
      scrollAnchorLockRef.current = null;
      return false;
    }

    const anchor = lock.anchors.find((candidate) =>
      container.contains(candidate.element),
    );
    if (!anchor) {
      resyncScrollAnchorLock(lock);
      return false;
    }

    const push =
      measureAnchorContentOffset(container, anchor.element) -
      anchor.contentOffset;
    if (Math.abs(push) < 0.5) {
      lock.expectedScrollTop = container.scrollTop;
      return false;
    }
    const residual = push - (container.scrollTop - lock.expectedScrollTop);
    if (Math.abs(residual) > 1) {
      // 用户正在快速滚动：不写 scrollTop。程序写入会打断惯性滚动，边界附近
      // 看起来就是「会话记录往回跳」；这段位移交给原生滚动锚定，等滚动停下后
      // 由后续轮次用新基线补残差。
      const sample = scrollSampleRef.current;
      const fastScrolling =
        sample.at !== 0 &&
        performance.now() - sample.at <= SCROLL_VELOCITY_STALE_MS &&
        sample.velocity > SCROLL_FAST_VELOCITY_PX_PER_MS;
      if (fastScrolling) {
        lock.expectedScrollTop = container.scrollTop;
        return false;
      }
      container.scrollTop += residual;
    }
    lock.anchors = lock.anchors.filter((candidate) =>
      container.contains(candidate.element),
    );
    for (const candidate of lock.anchors) {
      candidate.contentOffset = measureAnchorContentOffset(
        container,
        candidate.element,
      );
    }
    lock.expectedScrollTop = container.scrollTop;
    return true;
  }, []);

  const stopScrollRestoreWatchdog = useCallback((): void => {
    if (scrollRestoreWatchdogRafRef.current !== 0) {
      cancelAnimationFrame(scrollRestoreWatchdogRafRef.current);
      scrollRestoreWatchdogRafRef.current = 0;
    }
    scrollRestoreWatchdogFramesRef.current = 0;
    scrollRestoreStableFramesRef.current = 0;
    scrollAnchorLockRef.current = null;
  }, []);

  const startScrollRestoreWatchdog = useCallback((): void => {
    const container =
      scrollAnchorLockRef.current?.container ?? scrollRef.current;
    if (!container) {
      return;
    }
    scrollRestoreWatchdogFramesRef.current = 0;
    scrollRestoreStableFramesRef.current = 0;
    if (scrollRestoreWatchdogRafRef.current !== 0) {
      return;
    }

    const tick = (): void => {
      scrollRestoreWatchdogRafRef.current = 0;
      scrollRestoreWatchdogFramesRef.current += 1;
      const didCorrect = applyAnchorCorrection();
      if (scrollAnchorLockRef.current === null) {
        stopScrollRestoreWatchdog();
        return;
      }

      const isRestoreInflight =
        pendingScrollRestoreRef.current !== null ||
        isLoadingOlderWithScrollRef.current;
      scrollRestoreStableFramesRef.current =
        didCorrect || isRestoreInflight
          ? 0
          : scrollRestoreStableFramesRef.current + 1;

      const isSettled =
        !isRestoreInflight &&
        scrollRestoreStableFramesRef.current >=
          SCROLL_RESTORE_WATCHDOG_STABLE_FRAMES;
      if (
        isSettled ||
        scrollRestoreWatchdogFramesRef.current >=
          SCROLL_RESTORE_WATCHDOG_MAX_FRAMES
      ) {
        stopScrollRestoreWatchdog();
        return;
      }

      scrollRestoreWatchdogRafRef.current = requestAnimationFrame(tick);
    };

    scrollRestoreWatchdogRafRef.current = requestAnimationFrame(tick);
  }, [applyAnchorCorrection, stopScrollRestoreWatchdog]);

  const syncScrollButtonVisibility = useCallback(
    (container: HTMLDivElement): void => {
      if (isSmoothScrollingToBottomRef.current) {
        setShowScrollToBottom(false);
        return;
      }
      const distanceFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      setShowScrollToBottom(
        hasMessagesRef.current &&
          distanceFromBottom > SHOW_SCROLL_TO_BOTTOM_THRESHOLD,
      );
    },
    [],
  );

  const deriveFollowStateFromScroll = useCallback(
    (container: HTMLDivElement): void => {
      if (isSmoothScrollingToBottomRef.current) {
        // 程序化滚动（底部补间）产生的 scroll 事件不是用户位移：只刷新几何
        // 快照，不改 stick——补间每帧自查它，外部改写（如消息定位跳转置
        // false）能立即生效，不会被打回 true。
        lastScrollTopRef.current = container.scrollTop;
        lastScrollHeightRef.current = container.scrollHeight;
        lastClientHeightRef.current = container.clientHeight;
        setShowScrollToBottom(false);
        return;
      }

      const distanceFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;

      if (
        isInitialBottomPositioningRef.current &&
        !isUserScrollIntentRef.current
      ) {
        shouldStickToBottomRef.current = true;
        lastScrollTopRef.current = container.scrollTop;
        lastScrollHeightRef.current = container.scrollHeight;
        lastClientHeightRef.current = container.clientHeight;
        setShowScrollToBottom(false);
        return;
      }

      const deltaScrollTop = container.scrollTop - lastScrollTopRef.current;
      const deltaScrollHeight =
        container.scrollHeight - lastScrollHeightRef.current;
      const deltaClientHeight =
        container.clientHeight - lastClientHeightRef.current;
      lastScrollTopRef.current = container.scrollTop;
      lastScrollHeightRef.current = container.scrollHeight;
      lastClientHeightRef.current = container.clientHeight;

      // 视口上方的占位/折叠/图片加载会触发浏览器滚动锚定：scrollTop 随
      // scrollHeight 同向等量回移；窗口缩放引发 clamp 时 clientHeight 变化。
      // 这些位移没有用户输入，若按「向上滚」处理会静默停掉流式自动吸底。
      const isGeometryShift =
        deltaClientHeight !== 0 ||
        (deltaScrollTop !== 0 &&
          Math.sign(deltaScrollTop) === Math.sign(deltaScrollHeight) &&
          Math.abs(deltaScrollTop - deltaScrollHeight) <= 1);

      if (!isGeometryShift) {
        if (deltaScrollTop > 0) {
          // 正位移只允许找回跟随、禁止关闭：流式期间的正 delta 几乎全部
          // 来自钉底写入，钉底与滚动事件之间的增量增长令 distance 短暂超
          // 阈值，据此重导出 false 会静默杀死跟随（总结尾部停滚的偶发
          // 根因）。用户下滚未触底时 stick 本就为 false，不受影响。
          if (distanceFromBottom < STICK_TO_BOTTOM_THRESHOLD) {
            shouldStickToBottomRef.current = true;
          }
        } else if (deltaScrollTop < 0) {
          // 负位移脱离跟随需双重背书：真实输入的延续窗口内，且最近输入
          // 为上行或方向未知（触摸/滚动条拖拽）。下行输入后的负净位移只能
          // 来自上方塌缩与下方增长的同帧交错（躲过 isGeometryShift 判定），
          // 不得误判为用户上滚而关掉跟随。
          if (
            performance.now() - lastUserScrollInputAtRef.current <=
              USER_SCROLL_INTENT_WINDOW_MS &&
            lastUserScrollInputDirectionRef.current <= 0
          ) {
            shouldStickToBottomRef.current = false;
          }
        }
      }
      setShowScrollToBottom(
        hasMessagesRef.current &&
          distanceFromBottom > SHOW_SCROLL_TO_BOTTOM_THRESHOLD,
      );
    },
    [],
  );

  useLayoutEffect(() => {
    // 会话切换与容器重建（切换项目）都算视图更换：后者 activeConversationId
    // 不变，但 chat-area 的 DOM 被整体替换，滚动状态必须一并复位。
    const isProjectSwitch =
      previousChatProjectKeyRef.current !== chatProjectKey;
    if (isProjectSwitch) {
      previousChatProjectKeyRef.current = chatProjectKey;
      pendingProjectSwitchResetRef.current = true;
    }
    const isConversationChange =
      previousActiveConversationIdRef.current !== activeConversationId;
    const isContainerRebuild =
      previousChatRenderKeyRef.current !== chatRenderKey;
    if (!isConversationChange && !isContainerRebuild) {
      return;
    }

    const previousConversationId = previousActiveConversationIdRef.current;
    const snapshot = scrollSnapshotRef.current;
    if (
      previousConversationId &&
      snapshot.conversationId === previousConversationId
    ) {
      saveScrollPosition(previousConversationId, snapshot.scrollTop);
    }

    // 项目切换后打开的会话丢弃旧滚动记忆：跨项目重建的容器必须直接定位到
    // 最新消息，恢复上次阅读位置会停在「差一点到底」的半途。
    if (
      activeConversationId &&
      (isProjectSwitch ||
        (isConversationChange && pendingProjectSwitchResetRef.current))
    ) {
      clearScrollPosition(activeConversationId);
    }
    if (isConversationChange) {
      pendingProjectSwitchResetRef.current = false;
    }

    previousActiveConversationIdRef.current = activeConversationId;
    previousChatRenderKeyRef.current = chatRenderKey;
    scrollRestoreRequestIdRef.current += 1;
    pendingScrollRestoreRef.current = null;
    finishScrollRestore();
    stopScrollRestoreWatchdog();
    scrolledAuthorizationSignatureRef.current = "";
    shouldStickToBottomRef.current = true;
    isInitialBottomPositioningRef.current = false;
    isUserScrollIntentRef.current = false;
    lastUserScrollInputAtRef.current = -Infinity;
    lastUserScrollInputDirectionRef.current = 0;
    if (scrollToBottomAnimRef.current !== 0) {
      cancelAnimationFrame(scrollToBottomAnimRef.current);
      scrollToBottomAnimRef.current = 0;
    }
    isSmoothScrollingToBottomRef.current = false;
    growthSmootherRef.current?.release();
    setShowScrollToBottom(false);
    if (activeConversationId) {
      positionedConversationIdsRef.current.delete(activeConversationId);
    }

    autoFillStartHeightRef.current = 0;
    autoFillStallRef.current = 0;
    minimalAutoFillSignatureRef.current = "";
    minimalAutoFillVersionRef.current = 0;
    minimalAutoFillRoundRef.current = 0;
    minimalAutoFillStallRef.current = 0;
    minimalAutoFillViewportRef.current = 0;
    minimalAutoFillTokenRef.current += 1;
    if (minimalAutoFillRafRef.current !== 0) {
      cancelAnimationFrame(minimalAutoFillRafRef.current);
      minimalAutoFillRafRef.current = 0;
    }
    topPagingRetryAtRef.current = 0;
    scrollSampleRef.current = { top: 0, at: 0, velocity: 0 };
    scrollSettleAtRef.current = 0;
    if (scrollSettleTimerRef.current !== 0) {
      window.clearTimeout(scrollSettleTimerRef.current);
      scrollSettleTimerRef.current = 0;
    }

    const container = scrollRef.current;
    if (container) {
      // 清零几何快照：切换会话的 scrollTop 归零不得算作跨会话的滚动位移。
      lastScrollTopRef.current = 0;
      lastScrollHeightRef.current = 0;
      lastClientHeightRef.current = 0;
      container.scrollTop = 0;
    }
  }, [
    activeConversationId,
    chatRenderKey,
    chatProjectKey,
    finishScrollRestore,
    stopScrollRestoreWatchdog,
  ]);

  // chat-area 重挂载（灵动岛重开/紧凑展开）时容器 DOM 被整体替换：
  // 清除已定位标记，让初始定位 effect 在同轮 commit 重新滚到底部。
  useLayoutEffect(() => {
    if (!isChatAreaRendered) {
      return;
    }
    const conversationId = activeConversationIdRef.current;
    if (conversationId) {
      positionedConversationIdsRef.current.delete(conversationId);
    }
  }, [isChatAreaRendered]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (
      !container ||
      !activeConversationId ||
      !isInitialHistoryLoaded ||
      isLoadingInitialHistory ||
      !hasMessages ||
      positionedConversationIdsRef.current.has(activeConversationId)
    ) {
      return;
    }

    let rafId1 = 0;
    let rafId2 = 0;

    // 工作台 Tab 切换等显式请求：本次打开忽略保存位置，直接定位到底部。
    const forceBottomOnOpen = consumeScrollToBottomOnOpen(activeConversationId);
    const savedScrollTop = forceBottomOnOpen
      ? null
      : readScrollPosition(activeConversationId);
    // 0 只是「没真正滚动过」的默认值，恢复它会让会话停在顶部；当作无记录处理，
    // 照常走首屏滚到底。
    if (savedScrollTop !== null && savedScrollTop > 0) {
      isInitialBottomPositioningRef.current = false;
      isUserScrollIntentRef.current = true;
      shouldStickToBottomRef.current = false;
      positionedConversationIdsRef.current.add(activeConversationId);

      const restoreSavedScroll = (): void => {
        if (scrollRef.current !== container) {
          return;
        }
        const maxTop = Math.max(
          0,
          container.scrollHeight - container.clientHeight,
        );
        container.scrollTop = Math.min(savedScrollTop, maxTop);
        lastScrollTopRef.current = container.scrollTop;
        lastScrollHeightRef.current = container.scrollHeight;
        lastClientHeightRef.current = container.clientHeight;
        setShowScrollToBottom(
          maxTop - container.scrollTop > SHOW_SCROLL_TO_BOTTOM_THRESHOLD,
        );
      };

      restoreSavedScroll();
      rafId1 = requestAnimationFrame(() => {
        restoreSavedScroll();
        rafId2 = requestAnimationFrame(restoreSavedScroll);
      });

      return (): void => {
        cancelAnimationFrame(rafId1);
        cancelAnimationFrame(rafId2);
      };
    }

    const scrollToBottom = (): void => {
      // 首屏的延后校正仅用于内容初次落地；用户开始阅读后不能再抢视口。
      if (
        scrollRef.current !== container ||
        !isInitialBottomPositioningRef.current ||
        isUserScrollIntentRef.current
      ) {
        return;
      }
      container.scrollTop = container.scrollHeight;
    };

    isInitialBottomPositioningRef.current = true;
    isUserScrollIntentRef.current = false;
    shouldStickToBottomRef.current = true;
    setShowScrollToBottom(false);
    scrollToBottom();

    let footerObserver: MutationObserver | undefined;
    let footerTimer: number | undefined;
    let revealFrame = 0;
    const stopWaitingForFooters = (): void => {
      footerObserver?.disconnect();
      window.clearTimeout(footerTimer);
      cancelAnimationFrame(revealFrame);
      container.removeAttribute("data-initial-footers-loading");
    };
    const hasPendingFooter = (): boolean =>
      container.querySelector(`[${TASK_FOOTER_PENDING_ATTRIBUTE}]`) !== null;
    const hasPendingLayout = (): boolean => {
      if (hasPendingFooter()) {
        return true;
      }
      if (
        container.querySelector(
          ".mermaid-block[data-mermaid]:not([data-mermaid-rendered]):not([data-mermaid-error])",
        ) !== null
      ) {
        return true;
      }
      const viewBottom =
        container.getBoundingClientRect().top + container.clientHeight;
      for (const image of container.querySelectorAll("img")) {
        if (image.complete) {
          continue;
        }
        if (
          image.loading === "lazy" &&
          image.getBoundingClientRect().top > viewBottom
        ) {
          continue;
        }
        return true;
      }
      return false;
    };

    // 首屏定位不是「滚一次到底」就收工：markdown worker 回包、图片、mermaid、
    // 任务卡 footer 都在滚到底之后才改变高度。这里逐帧钉底，直到高度连续静止
    // 且没有在途布局才结束；用户一旦接管视口（isInitial 被清）立即停手。
    const reveal = (): void => {
      stopWaitingForFooters();
      scrollToBottom();
      let quietFrames = 0;
      let lastHeight = -1;
      const startedAt = performance.now();
      const settle = (): void => {
        rafId1 = 0;
        if (scrollRef.current !== container) {
          return;
        }
        if (
          !isInitialBottomPositioningRef.current ||
          isUserScrollIntentRef.current
        ) {
          return;
        }
        scrollToBottom();
        const height = container.scrollHeight;
        if (height === lastHeight && !hasPendingLayout()) {
          quietFrames += 1;
        } else {
          quietFrames = 0;
          lastHeight = height;
        }
        if (
          quietFrames >= INITIAL_SETTLE_QUIET_FRAMES ||
          performance.now() - startedAt >= INITIAL_SETTLE_MAX_MS
        ) {
          isInitialBottomPositioningRef.current = false;
          return;
        }
        rafId1 = requestAnimationFrame(settle);
      };
      settle();
    };

    if (hasPendingFooter()) {
      // Lay out real cards behind the skeleton. No estimated height is needed
      // for empty cards, different file counts, or narrow chat columns.
      container.setAttribute("data-initial-footers-loading", "");
      footerObserver = new MutationObserver(() => {
        if (revealFrame || hasPendingFooter()) return;
        revealFrame = requestAnimationFrame(() => {
          revealFrame = 0;
          if (!hasPendingFooter()) reveal();
        });
      });
      footerObserver.observe(container, {
        subtree: true,
        childList: true,
        attributeFilter: [TASK_FOOTER_PENDING_ATTRIBUTE],
      });
      footerTimer = window.setTimeout(reveal, INITIAL_FOOTER_WAIT_MS);
    } else {
      reveal();
    }

    positionedConversationIdsRef.current.add(activeConversationId);

    return (): void => {
      stopWaitingForFooters();
      cancelAnimationFrame(rafId1);
      cancelAnimationFrame(rafId2);
      if (scrollRef.current === container) {
        isInitialBottomPositioningRef.current = false;
      }
    };
  }, [
    activeConversationId,
    chatRenderKey,
    isChatAreaRendered,
    isInitialHistoryLoaded,
    isLoadingInitialHistory,
    hasMessages,
  ]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container || !activeConversationId) {
      return;
    }

    let resizeRafId = 0;
    let lastScrollHeight = container.scrollHeight;
    let lastContentHeight = isMinimalTranscriptMode()
      ? measureChatViewportContentHeight(container)
      : container.scrollHeight;
    let lastClientHeight = container.clientHeight;
    let lastClientWidth = container.clientWidth;
    // 宽度重排帧标记：展开/收起侧边面板、窗口缩放让消息重新折行，同一帧内
    // 可能分多轮观察投递（平滑视口对齐自然高度后会再投递一次），标记持续到
    // 下一帧开始，保证这些轮次都按重排处理。
    let isWidthReflowing = false;
    let widthReflowRafId = 0;
    const observedChildren = new Set<Element>();

    const keepAtBottomSync = (): void => {
      if (
        scrollRef.current !== container ||
        activeConversationIdRef.current !== activeConversationId
      ) {
        return;
      }

      const nextClientWidth = container.clientWidth;
      if (nextClientWidth !== lastClientWidth) {
        lastClientWidth = nextClientWidth;
        isWidthReflowing = true;
        if (widthReflowRafId === 0) {
          widthReflowRafId = requestAnimationFrame(() => {
            widthReflowRafId = 0;
            isWidthReflowing = false;
          });
        }
      }

      const nextScrollHeight = container.scrollHeight;
      const nextClientHeight = container.clientHeight;
      const minimalTranscript = isMinimalTranscriptMode();
      // 极简模式内容不足一屏/行高收敛时 scrollHeight 被钳成 clientHeight，需测量真实内容高度。
      const nextContentHeight = minimalTranscript
        ? measureChatViewportContentHeight(container)
        : nextScrollHeight;
      const didGeometryChange =
        nextScrollHeight !== lastScrollHeight ||
        nextClientHeight !== lastClientHeight ||
        nextContentHeight !== lastContentHeight;
      lastScrollHeight = nextScrollHeight;
      lastClientHeight = nextClientHeight;
      lastContentHeight = nextContentHeight;

      if (!didGeometryChange) {
        return;
      }

      // 极简模式：几何变化后复检补页；流式期间跳过（逐 chunk 量行代价高），
      // 流式结束由极简 layout effect 复检。
      if (!isStreamingRef.current && minimalTranscript) {
        rememberChatViewportMetrics(container, messagesRef.current);
        if (minimalAutoFillRafRef.current === 0) {
          minimalAutoFillRafRef.current = requestAnimationFrame(() => {
            minimalAutoFillRafRef.current = 0;
            attemptAutoFillRef.current();
          });
        }
      }

      if (
        isLoadingOlderWithScrollRef.current ||
        pendingScrollRestoreRef.current !== null ||
        isSmoothScrollingToBottomRef.current
      ) {
        return;
      }

      const distanceFromBottom =
        nextScrollHeight - container.scrollTop - nextClientHeight;
      const isFollowActive =
        isStreamingRef.current ||
        performance.now() < followGraceUntilRef.current;
      // 流式或显式跟随宽限内贴底（≤ 阈值）时自动找回跟随：兜住任何漏判掉出
      // stick 的路径，避免「距底部一点却永不跟随、须手动触底」的死锁。
      if (
        !shouldStickToBottomRef.current &&
        !isUserScrollIntentRef.current &&
        distanceFromBottom <= STICK_TO_BOTTOM_THRESHOLD &&
        isFollowActive
      ) {
        shouldStickToBottomRef.current = true;
      }

      // Follow first, then derive visibility from the final geometry: otherwise
      // each streamed height change briefly mounts the button before pinToBottom
      // hides it again, restarting its entrance animation every frame.
      // 宽度重排时只要仍在跟随底部（用户未上翻）就同帧贴底，空闲会话也不例外：
      // 否则折行变化把底部内容逐帧推出/拉回视口，表现为整片弹跳。
      if (
        shouldStickToBottomRef.current &&
        (isInitialBottomPositioningRef.current ||
          isFollowActive ||
          isWidthReflowing)
      ) {
        pinToBottom();
      }
      syncScrollButtonVisibility(container);
    };

    const scheduleResizeCheck = (): void => {
      if (resizeRafId === 0) {
        resizeRafId = requestAnimationFrame(() => {
          resizeRafId = 0;
          keepAtBottomSync();
        });
      }
    };

    const resizeObserver = new ResizeObserver(keepAtBottomSync);

    resizeObserver.observe(container);
    // 只处理本批 DOM 变动涉及的节点：旧实现每次变动都遍历容器的全部子元素
    // （会话切换/翻页时可达数百个），在切换帧与流式帧上都是纯粹的额外开销。
    const observeChildNodes = (nodes: NodeList): void => {
      for (const node of Array.from(nodes)) {
        if (!(node instanceof Element) || observedChildren.has(node)) {
          continue;
        }
        if (!container.contains(node)) {
          continue;
        }
        observedChildren.add(node);
        resizeObserver.observe(node);
      }
    };
    const unobserveChildNodes = (nodes: NodeList): void => {
      for (const node of Array.from(nodes)) {
        if (!(node instanceof Element) || !observedChildren.has(node)) {
          continue;
        }
        observedChildren.delete(node);
        resizeObserver.unobserve(node);
      }
    };

    observeChildNodes(container.childNodes);

    const mutationObserver = new MutationObserver((records) => {
      for (const record of records) {
        if (record.removedNodes.length > 0) {
          unobserveChildNodes(record.removedNodes);
        }
        if (record.addedNodes.length > 0) {
          observeChildNodes(record.addedNodes);
        }
      }
      scheduleResizeCheck();
    });
    mutationObserver.observe(container, { childList: true });
    container.addEventListener("load", scheduleResizeCheck, true);

    return (): void => {
      if (resizeRafId !== 0) {
        cancelAnimationFrame(resizeRafId);
      }
      if (widthReflowRafId !== 0) {
        cancelAnimationFrame(widthReflowRafId);
      }
      if (minimalAutoFillRafRef.current !== 0) {
        cancelAnimationFrame(minimalAutoFillRafRef.current);
        minimalAutoFillRafRef.current = 0;
      }
      container.removeEventListener("load", scheduleResizeCheck, true);
      mutationObserver.disconnect();
      resizeObserver.disconnect();
    };
  }, [
    activeConversationId,
    chatRenderKey,
    isChatAreaRendered,
    pinToBottom,
    syncScrollButtonVisibility,
    toolCardStyle,
  ]);

  useLayoutEffect(() => {
    const container = scrollRef.current;
    if (!container || !activeConversationId) {
      return;
    }

    const visibleAuthorizations = pendingToolAuthorizations.filter(
      (toolCall) =>
        toolCall.authorizationConversationId === activeConversationId,
    );
    if (visibleAuthorizations.length === 0) {
      scrolledAuthorizationSignatureRef.current = "";
      return;
    }

    const signature = visibleAuthorizations
      .map(
        (toolCall) =>
          toolCall.authorizationId ??
          `${toolCall.name}-${toolCall.callId ?? toolCall.arguments}`,
      )
      .join("|");
    if (signature === scrolledAuthorizationSignatureRef.current) {
      return;
    }

    scrolledAuthorizationSignatureRef.current = signature;
    requestAnimationFrame(() => {
      pinToBottom();
    });
  }, [activeConversationId, pendingToolAuthorizations, pinToBottom]);

  // 流式输出期间保持贴底，除非用户已上翻离开底部。
  useLayoutEffect(() => {
    if (!isStreaming || !shouldStickToBottomRef.current || !scrollRef.current) {
      return;
    }

    pinToBottom();
  }, [isStreaming, messages, chatRenderKey, pinToBottom]);

  // Run 结束瞬间（isStreaming true→false）：清掉残余跟随宽限并释放平滑视口，
  // 停止追底。操作栏出现 / 指示槽收起 / 定稿重排都走自然高度，视口保持原位。
  useLayoutEffect(() => {
    const wasStreaming = previousIsStreamingRef.current;
    previousIsStreamingRef.current = isStreaming;
    if (isStreaming || !wasStreaming) {
      return;
    }
    followGraceUntilRef.current = 0;
    growthSmootherRef.current?.release();
  }, [isStreaming]);

  // 失焦/被遮挡时渲染帧停摆（rAF 与 ResizeObserver 挂起），恢复可见/聚焦时
  // 仅在仍处于跟随期（流式中，或以显式跟随动作开启的宽限内）补钉一次；
  // run 结束后不再追底。
  useEffect(() => {
    let rafId1 = 0;
    let rafId2 = 0;
    const runFollowCatchUp = (): void => {
      if (!shouldStickToBottomRef.current) {
        return;
      }
      if (
        !isStreamingRef.current &&
        performance.now() >= followGraceUntilRef.current
      ) {
        return;
      }
      if (rafId1 !== 0) {
        cancelAnimationFrame(rafId1);
        rafId1 = 0;
      }
      if (rafId2 !== 0) {
        cancelAnimationFrame(rafId2);
        rafId2 = 0;
      }
      pinToBottom();
      rafId1 = requestAnimationFrame(() => {
        pinToBottom();
        rafId2 = requestAnimationFrame(pinToBottom);
      });
    };
    const handleVisibilityChange = (): void => {
      if (document.visibilityState === "visible") {
        runFollowCatchUp();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    // capture：点击输入框等元素激活窗口时 focus 不冒泡到 window。
    window.addEventListener("focus", runFollowCatchUp, true);
    return (): void => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("focus", runFollowCatchUp, true);
      if (rafId1 !== 0) {
        cancelAnimationFrame(rafId1);
      }
      if (rafId2 !== 0) {
        cancelAnimationFrame(rafId2);
      }
    };
  }, [pinToBottom]);

  // Compaction is an explicit operation, so its preview and persisted boundary
  // must remain visible regardless of the user's normal auto-scroll preference.
  useLayoutEffect(() => {
    const wasCompacting = previousIsCompactingRef.current;
    previousIsCompactingRef.current = isCompactingActive;
    if (wasCompacting === isCompactingActive) {
      return;
    }

    shouldStickToBottomRef.current = true;
    stopScrollRestoreWatchdog();
    const scrollToBottom = (): void => {
      const container = scrollRef.current;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    };

    scrollToBottom();
    requestAnimationFrame(scrollToBottom);
  }, [isCompactingActive, stopScrollRestoreWatchdog]);

  const handleLoadOlderWithScroll = useCallback(
    async (pageSize?: number): Promise<void> => {
      const container = scrollRef.current;
      const conversationId = activeConversationIdRef.current;
      if (!container || !conversationId) {
        return;
      }

      // 已有翻页在途：等待它收敛后返回。定位用户消息需要按页推进，直接返回
      // 会让调用方误以为这一页已经到位。
      const inflightRestore = scrollRestoreInflightRef.current;
      if (inflightRestore) {
        await inflightRestore;
        return;
      }

      // 没有更早的记录时 loadOlderMessages 直接返回，建立恢复等待只会让调用
      // 方白等一轮兜底超时。
      if (!hasMoreMessagesRef.current) {
        return;
      }

      const requestId = ++scrollRestoreRequestIdRef.current;
      isLoadingOlderWithScrollRef.current = true;
      olderLoadStartedAtRef.current = performance.now();
      // 翻页恢复按真实几何校正 scrollTop：平滑视口的显式高度会让新页插入
      // 后的 scrollHeight 偏小、校正被钳制，必须先即时释放。
      growthSmootherRef.current?.release();

      let resolveRestore: () => void = () => {};
      const restoreFinished = new Promise<void>((resolve) => {
        resolveRestore = resolve;
      });
      scrollRestoreSettleRef.current = resolveRestore;
      scrollRestoreInflightRef.current = restoreFinished;

      scrollAnchorLockRef.current = {
        container,
        anchors: collectScrollAnchors(container),
        expectedScrollTop: container.scrollTop,
      };

      pendingScrollRestoreRef.current = {
        conversationId,
        requestId,
        pageVersion: olderPageVersionRef.current,
        firstMessageId: messagesRef.current[0]?.id,
        rounds: 0,
      };

      startScrollRestoreWatchdog();

      try {
        // 极简模式按当前一屏内容估算页长（显式传 pageSize 的定位调用不受影响）。
        const effectivePageSize =
          typeof pageSize === "number"
            ? pageSize
            : isMinimalTranscriptMode()
              ? computeScrollPageSize({
                  container,
                  messages: messagesRef.current,
                })
              : undefined;
        await loadOlderMessages(effectivePageSize);
      } finally {
        // 正常路径由下方的恢复 layout effect 在「新页 commit」的渲染周期内
        // 消费 pending（paint 前校正，视觉零扰动）。此超时仅作兜底：新页为
        // 空/加载异常导致版本与首条 id 均未变化时，清理状态防止
        // isLoadingOlderWithScrollRef 卡死翻页。requestId 不匹配说明期间
        // 发起了新一轮翻页，交由新轮回收，本轮只唤醒等待方。
        window.setTimeout(() => {
          if (scrollRestoreRequestIdRef.current === requestId) {
            pendingScrollRestoreRef.current = null;
            finishScrollRestore();
            return;
          }
          resolveRestore();
        }, 2000);
      }

      // 收敛后才返回：等待方（用户消息定位）据此保证「视口内容零跳动地翻完
      // 这一页」再决定下一步。
      await restoreFinished;
    },
    [finishScrollRestore, loadOlderMessages, startScrollRestoreWatchdog],
  );

  // 极简模式按视口填充续页：按剩余空间取页长，进度签名判定视觉停滞。
  const attemptAutoFill = useCallback((): void => {
    if (!isMinimalTranscriptMode()) {
      return;
    }
    const container = scrollRef.current;
    if (
      !container ||
      !activeConversationIdRef.current ||
      !isChatAreaRenderedRef.current ||
      !isInitialHistoryLoadedRef.current ||
      isLoadingInitialHistoryRef.current ||
      isLoadingOlderMessagesRef.current ||
      isStreamingRef.current ||
      !hasMoreMessagesRef.current ||
      !hasMessagesRef.current ||
      pendingScrollRestoreRef.current !== null ||
      isLoadingOlderWithScrollRef.current
    ) {
      return;
    }

    rememberChatViewportMetrics(container, messagesRef.current);
    const pageVersion = olderPageVersionRef.current;

    // 视口高度变化（全屏/窗口放大）带来新的待填空间，重置轮次计数。
    if (container.clientHeight !== minimalAutoFillViewportRef.current) {
      minimalAutoFillViewportRef.current = container.clientHeight;
      minimalAutoFillRoundRef.current = 0;
      minimalAutoFillStallRef.current = 0;
      minimalAutoFillSignatureRef.current = "";
      minimalAutoFillVersionRef.current = 0;
    }

    const limit = computeFillPageSize({
      container,
      messages: messagesRef.current,
    });
    if (limit <= 0) {
      minimalAutoFillRoundRef.current = 0;
      minimalAutoFillStallRef.current = 0;
      minimalAutoFillSignatureRef.current = loadedWindowSignature(
        container,
        messagesRef.current,
      );
      minimalAutoFillVersionRef.current = pageVersion;
      return;
    }

    const signature = loadedWindowSignature(container, messagesRef.current);
    // 签名与页版本都未前进才算停滞；纯 tool 页版本前进仍续页。
    if (
      signature === minimalAutoFillSignatureRef.current &&
      pageVersion === minimalAutoFillVersionRef.current
    ) {
      minimalAutoFillStallRef.current += 1;
      if (minimalAutoFillStallRef.current >= AUTO_FILL_STALL_LIMIT) {
        return;
      }
    } else {
      minimalAutoFillStallRef.current = 0;
    }

    if (minimalAutoFillRoundRef.current >= AUTO_FILL_MAX_ROUNDS) {
      return;
    }

    minimalAutoFillSignatureRef.current = signature;
    minimalAutoFillVersionRef.current = pageVersion;
    minimalAutoFillRoundRef.current += 1;
    const token = ++minimalAutoFillTokenRef.current;

    void handleLoadOlderWithScroll(limit)
      .catch(() => undefined)
      .finally(() => {
        if (minimalAutoFillTokenRef.current !== token) {
          return;
        }
        // 纯 tool/被折叠页可能不触发 React effect，显式复检续上。
        if (minimalAutoFillRafRef.current !== 0) {
          cancelAnimationFrame(minimalAutoFillRafRef.current);
        }
        minimalAutoFillRafRef.current = requestAnimationFrame(() => {
          minimalAutoFillRafRef.current = 0;
          attemptAutoFillRef.current();
        });
      });
  }, [handleLoadOlderWithScroll]);
  attemptAutoFillRef.current = attemptAutoFill;

  /** 当前是否处于快速滚动中（速度采样超过有效期即视为已停下）。 */
  const isScrollingFast = useCallback((): boolean => {
    const sample = scrollSampleRef.current;
    if (sample.at === 0) {
      return false;
    }
    if (performance.now() - sample.at > SCROLL_VELOCITY_STALE_MS) {
      return false;
    }
    return sample.velocity > SCROLL_FAST_VELOCITY_PX_PER_MS;
  }, []);

  /**
   * 滚动停下后补一次顶部检查。单一定时器 + 截止时间：滚动期间不断把截止时间
   * 往后推，所以只在真正停下来之后触发一次，不会形成后台重试链。
   */
  const armScrollSettleRecheck = useCallback((): void => {
    scrollSettleAtRef.current = performance.now() + SCROLL_SETTLE_RECHECK_MS;
    if (scrollSettleTimerRef.current !== 0) {
      return;
    }
    const tick = (): void => {
      scrollSettleTimerRef.current = 0;
      if (performance.now() < scrollSettleAtRef.current) {
        scrollSettleTimerRef.current = window.setTimeout(
          tick,
          SCROLL_SETTLE_RECHECK_MS,
        );
        return;
      }
      recheckLoadOlderRef.current();
    };
    scrollSettleTimerRef.current = window.setTimeout(
      tick,
      SCROLL_SETTLE_RECHECK_MS,
    );
  }, []);

  /**
   * 续页看门狗：滚动驱动的预取入口，外加「在途守卫卡死」的自愈。
   *
   * 只由真实滚动手势路径调用（滚动事件 / 滚轮 / 按键），绝不做定时后台重试：
   * 定时重试会让分页变成常驻任务——每一页都要释放平滑视口、跑多轮锚点校正并
   * 反复写 scrollTop，滚动时持续与手势较劲，观感就是「卡涩、要缓一会才能继续
   * 上滚」。
   *
   * 自愈只在「真正到顶 + 用户仍在滚动手势窗口内 + 在途守卫超时」时动手：预取区
   * 里误判会把正常的一页当成卡死，反而打断滚动。
   */
  const ensureTopPagingAlive = useCallback(
    (container: HTMLDivElement): void => {
      if (!hasMoreMessagesRef.current) {
        return;
      }
      // 提前预取只在用户离开底部阅读历史时启用：跟随最新输出时视口上方
      // 的头部还会被消息窗口裁剪，预取只会与裁剪来回拉扯。
      const loadOlderThreshold = shouldStickToBottomRef.current
        ? LOAD_OLDER_SCROLL_THRESHOLD
        : Math.max(
            LOAD_OLDER_SCROLL_THRESHOLD,
            container.clientHeight * LOAD_OLDER_PREFETCH_SCREENS,
          );
      if (container.scrollTop > loadOlderThreshold) {
        return;
      }

      // 快滚让位只在「上面还有可滚余量」时生效：极简模式一页常常只有几像素
      // 高度，已经到顶还要推迟翻页，观感就变成「滚一下停一下」。
      if (
        container.scrollTop > LOAD_OLDER_SCROLL_THRESHOLD &&
        isScrollingFast()
      ) {
        armScrollSettleRecheck();
        return;
      }

      const now = performance.now();
      const inGesture =
        now - lastUserScrollInputAtRef.current <= USER_SCROLL_INTENT_WINDOW_MS;
      const startedAt = olderLoadStartedAtRef.current;
      if (startedAt !== 0) {
        const atTop = container.scrollTop <= LOAD_OLDER_SCROLL_THRESHOLD;
        if (
          !atTop ||
          !inGesture ||
          now - startedAt < OLDER_LOAD_STALL_TIMEOUT_MS
        ) {
          return;
        }
        // 在途守卫超时：本轮翻页的收尾信号丢了，就地解锁并唤醒等待方，
        // 否则后面每一次续页都会撞上这个永远不消的守卫。
        olderLoadStartedAtRef.current = 0;
        isLoadingOlderWithScrollRef.current = false;
        pendingScrollRestoreRef.current = null;
        stopScrollRestoreWatchdog();
        const settle = scrollRestoreSettleRef.current;
        scrollRestoreSettleRef.current = null;
        scrollRestoreInflightRef.current = null;
        settle?.();
      }

      if (
        isLoadingOlderMessagesRef.current ||
        isLoadingOlderWithScrollRef.current
      ) {
        return;
      }
      // 没有滚动手势就不主动拉页：停在顶部静止时的后台翻页没有任何收益。
      if (!inGesture) {
        return;
      }
      if (now < topPagingRetryAtRef.current) {
        return;
      }
      topPagingRetryAtRef.current = now + OLDER_LOAD_RETRY_MIN_INTERVAL_MS;
      void handleLoadOlderWithScroll();
    },
    [
      handleLoadOlderWithScroll,
      isScrollingFast,
      armScrollSettleRecheck,
      stopScrollRestoreWatchdog,
    ],
  );

  // 翻页滚动恢复（多轮收敛）：新页 commit 后、paint 前按 anchor 的内容
  // 坐标差分校正推挤。新页消息由虚拟化 hook 的 forceVisible 机制挂载即
  // 真实渲染，但 flush 发生在新页 commit 之后的同步渲染轮次里——占位符
  // 阶段的几何令校正偏小，必须逐轮重测。每轮校正后更新基准（anchor 的
  // 内容坐标），下一轮只补「新发生的推挤」，累计精确；新页全部以真实
  // 内容渲染后几何定型，本轮校正即最终值。所有轮次都由 layout 阶段的
  // setState 同步 flush，发生在 paint 前——视口不出现任何中间帧。
  const [restoreTick, setRestoreTick] = useState(0);
  useLayoutEffect(() => {
    const pendingRestore = pendingScrollRestoreRef.current;
    const container = scrollRef.current;
    if (
      !pendingRestore ||
      !container ||
      !activeConversationId ||
      pendingRestore.conversationId !== activeConversationId ||
      (olderPageVersion === pendingRestore.pageVersion &&
        messages[0]?.id === pendingRestore.firstMessageId)
    ) {
      return;
    }

    applyAnchorCorrection();

    // 收敛检查：新页里只要还有占位符形态的消息，说明 forceVisible 的
    // 反虚拟化渲染尚未落地，几何还会变化——bump restoreTick 排队下一轮
    // 校正；全部真实渲染后清理收尾。轮次上限防御异常时的无限循环。
    let newPageFullyRendered = true;
    for (const message of messages) {
      if (message.id === pendingRestore.firstMessageId) break;
      if (message.role === "tool") continue;
      const node = container.querySelector<HTMLElement>(
        `[data-message-id="${CSS.escape(message.id)}"]`,
      );
      if (node && node.classList.contains("is-placeholder")) {
        newPageFullyRendered = false;
        break;
      }
    }
    if (!newPageFullyRendered && pendingRestore.rounds < 8) {
      pendingRestore.rounds += 1;
      setRestoreTick((tick) => tick + 1);
      return;
    }

    pendingScrollRestoreRef.current = null;
    finishScrollRestore();
  }, [
    messages,
    activeConversationId,
    olderPageVersion,
    restoreTick,
    finishScrollRestore,
    applyAnchorCorrection,
  ]);

  // 切换会话记录样式后重置分页状态：旧模式的轮次与停滞计数不能抑制新模式。
  useLayoutEffect(() => {
    if (previousToolCardStyleRef.current === toolCardStyle) {
      return;
    }
    previousToolCardStyleRef.current = toolCardStyle;
    autoFillStartHeightRef.current = 0;
    autoFillStallRef.current = 0;
    minimalAutoFillSignatureRef.current = "";
    minimalAutoFillRoundRef.current = 0;
    minimalAutoFillStallRef.current = 0;
    minimalAutoFillViewportRef.current = 0;
    minimalAutoFillVersionRef.current = 0;
    minimalAutoFillTokenRef.current += 1;
  }, [toolCardStyle]);

  // 极简模式视口填充复检：消息落定、页版本前进或视图变化后按剩余高度续页。
  useLayoutEffect(() => {
    if (!isMinimalTranscriptMode()) {
      return;
    }
    const container = scrollRef.current;
    if (
      !container ||
      !activeConversationId ||
      !isChatAreaRendered ||
      !isInitialHistoryLoaded ||
      isLoadingInitialHistory ||
      isLoadingOlderMessages ||
      isStreaming ||
      !hasMoreMessages ||
      messages.length === 0 ||
      pendingScrollRestoreRef.current !== null ||
      isLoadingOlderWithScrollRef.current
    ) {
      return;
    }
    attemptAutoFillRef.current();
  }, [
    activeConversationId,
    chatRenderKey,
    hasMoreMessages,
    isChatAreaRendered,
    isInitialHistoryLoaded,
    isLoadingInitialHistory,
    isLoadingOlderMessages,
    isStreaming,
    messages,
    olderPageVersion,
    restoreTick,
    toolCardStyle,
  ]);

  // 非极简模式的自动续页（极简模式由上面的视口填充逻辑接管）。
  // 内容不足一屏时容器不可滚动，scroll 事件永不触发，唯一的分页入口
  // （handleChatScroll 的顶部阈值）就此死锁：首屏只取 CHAT_MESSAGE_PAGE_SIZE
  // 条 DB 记录，其中 role=tool 记录会被折叠进上一条 assistant，渲染高度可能
  // 远不满一屏。这里在每页落地后复检，仍不足一屏且还有更早记录就继续续页，
  // 直到出现滚动条或没有更多；连续两轮没让内容长高则停止，避免把整段历史
  // 全部拉进内存。
  useLayoutEffect(() => {
    if (isMinimalTranscriptMode()) {
      return;
    }
    const container = scrollRef.current;
    if (
      !container ||
      !activeConversationId ||
      !isChatAreaRendered ||
      !isInitialHistoryLoaded ||
      isLoadingInitialHistory ||
      isLoadingOlderMessages ||
      isStreaming ||
      !hasMoreMessages ||
      messages.length === 0 ||
      pendingScrollRestoreRef.current !== null ||
      isLoadingOlderWithScrollRef.current
    ) {
      return;
    }
    if (container.scrollHeight > container.clientHeight + 1) {
      return;
    }

    const baselineHeight = autoFillStartHeightRef.current;
    autoFillStartHeightRef.current = container.scrollHeight;
    if (baselineHeight > 0 && container.scrollHeight <= baselineHeight + 1) {
      autoFillStallRef.current += 1;
      if (autoFillStallRef.current > 1) {
        return;
      }
    } else {
      autoFillStallRef.current = 0;
    }

    void handleLoadOlderWithScroll();
  }, [
    activeConversationId,
    chatRenderKey,
    hasMoreMessages,
    isChatAreaRendered,
    isInitialHistoryLoaded,
    isLoadingInitialHistory,
    isLoadingOlderMessages,
    isStreaming,
    messages.length,
    restoreTick,
    handleLoadOlderWithScroll,
    toolCardStyle,
  ]);

  const markUserScrollIntent = useCallback((direction: number): void => {
    isUserScrollIntentRef.current = true;
    isInitialBottomPositioningRef.current = false;
    lastUserScrollInputAtRef.current = performance.now();
    lastUserScrollInputDirectionRef.current = direction;
    // A touch drag or scroll-to-top shortcut has no wheel delta. Relinquish
    // follow immediately instead of letting the next streamed resize reclaim it.
    if (direction <= 0 && (scrollRef.current?.scrollTop ?? 0) > 0) {
      shouldStickToBottomRef.current = false;
      // 脱离跟随：平滑视口立即交还自然高度，滞后段在视口下方展开。
      growthSmootherRef.current?.release();
    }

    // 用户真实输入立即接管视口：停止在途的底部补间，
    // 避免下一帧写入把视口从用户正在查看的位置拽走。
    if (scrollToBottomAnimRef.current !== 0) {
      cancelAnimationFrame(scrollToBottomAnimRef.current);
      scrollToBottomAnimRef.current = 0;
    }
    isSmoothScrollingToBottomRef.current = false;
  }, []);

  const handleChatPointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      const container = event.currentTarget;
      if (container.scrollHeight <= container.clientHeight) {
        container.classList.remove("is-hovering-scrollbar");
        return;
      }
      const scrollbarStartX =
        container.getBoundingClientRect().left + container.clientWidth;
      container.classList.toggle(
        "is-hovering-scrollbar",
        event.clientX >= scrollbarStartX,
      );
    },
    [],
  );

  const handleChatPointerLeave = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      event.currentTarget.classList.remove("is-hovering-scrollbar");
    },
    [],
  );

  const flashChatScrollbar = useCallback((): void => {
    const container = scrollRef.current;
    if (!container) {
      return;
    }
    container.classList.add("is-wheelscrolling");
    if (wheelScrollbarTimerRef.current !== 0) {
      window.clearTimeout(wheelScrollbarTimerRef.current);
    }
    wheelScrollbarTimerRef.current = window.setTimeout(() => {
      wheelScrollbarTimerRef.current = 0;
      container.classList.remove("is-wheelscrolling");
    }, 1000);
  }, []);

  const handleChatWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>): void => {
      const container = event.currentTarget;
      const deltaY = event.deltaY;
      if (deltaY === 0) {
        return;
      }
      // 嵌套滚动容器（Thinking 块等）消费的手势不改变对话跟随状态。
      if (willNestedScrollerConsumeWheel(container, event.target, deltaY)) {
        return;
      }

      markUserScrollIntent(deltaY < 0 ? -1 : 1);
      flashChatScrollbar();

      if (deltaY < 0) {
        // 向上滚 = 阅读历史：立即脱离跟随。容器已在顶部时手势不产生滚动，
        // 不应停掉自动滚动。
        if (container.scrollTop > 0) {
          shouldStickToBottomRef.current = false;
          syncScrollButtonVisibility(container);
        } else {
          // 已在顶部且滚不动：手势窗口内让看门狗补页 / 自愈卡死的翻页。
          // 不再要求「内容不足一屏」——否则滚到顶的滚轮会毫无反应。
          ensureTopPagingAlive(container);
        }
        return;
      }

      const distanceFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      if (distanceFromBottom <= 0) {
        shouldStickToBottomRef.current = true;
        setShowScrollToBottom(false);
      }
    },
    [
      ensureTopPagingAlive,
      flashChatScrollbar,
      markUserScrollIntent,
      syncScrollButtonVisibility,
    ],
  );

  const handleChatPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>): void => {
      if (event.button !== 0) {
        return;
      }
      const container = event.currentTarget;
      // 内容未溢出时滚动条区域只是一条空 gutter，点击不产生滚动，不算意图。
      if (container.scrollHeight <= container.clientHeight) {
        return;
      }

      const scrollbarStartX =
        container.getBoundingClientRect().left + container.clientWidth;
      if (event.clientX < scrollbarStartX) {
        return;
      }
      markUserScrollIntent(0);
      shouldStickToBottomRef.current = false;
    },
    [markUserScrollIntent],
  );

  const handleChatKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>): void => {
      if (event.target !== event.currentTarget) {
        return;
      }
      const scrollsUp =
        event.key === "ArrowUp" ||
        event.key === "PageUp" ||
        event.key === "Home" ||
        (event.key === " " && event.shiftKey);
      const scrollsDown =
        event.key === "ArrowDown" ||
        event.key === "PageDown" ||
        event.key === "End" ||
        (event.key === " " && !event.shiftKey);
      if (!scrollsUp && !scrollsDown) {
        return;
      }
      markUserScrollIntent(scrollsUp ? -1 : 1);
      if (!scrollsUp) {
        return;
      }
      if (event.currentTarget.scrollTop > 0) {
        shouldStickToBottomRef.current = false;
        return;
      }
      // 已在顶部：PageUp / Home 不产生 scroll 事件，手势窗口内显式补页。
      ensureTopPagingAlive(event.currentTarget);
    },
    [ensureTopPagingAlive, markUserScrollIntent],
  );

  const handleChatScroll = useCallback((): void => {
    const container = scrollRef.current;
    if (!container) {
      return;
    }

    // 速度采样：快滚期间翻页让位给滚动（见 ensureTopPagingAlive）。
    const sample = scrollSampleRef.current;
    const sampledAt = performance.now();
    const elapsed = sampledAt - sample.at;
    if (elapsed > 0) {
      sample.velocity = Math.abs(container.scrollTop - sample.top) / elapsed;
    }
    sample.top = container.scrollTop;
    sample.at = sampledAt;

    scrollSnapshotRef.current = {
      conversationId: activeConversationIdRef.current ?? "",
      scrollTop: container.scrollTop,
    };
    // 实时落盘滚动位置：切换会话时容器已重建，快照可能被切换帧污染；
    // 每次滚动直接更新位置记录，恢复阅读位置才总是真实的最后位置。
    if (activeConversationIdRef.current) {
      saveScrollPosition(activeConversationIdRef.current, container.scrollTop);
    }

    deriveFollowStateFromScroll(container);

    // 翻页恢复期间每次滚动都刷新锚点基线：用户位移不能被当成需要校正的推挤。
    const anchorLock = scrollAnchorLockRef.current;
    if (anchorLock && anchorLock.container === container) {
      resyncScrollAnchorLock(anchorLock);
    }

    // 只有“加载更早消息”检查走 rAF 节流，避免快速滚动时频繁触发分页逻辑。
    if (scrollRafIdRef.current !== 0) {
      return;
    }

    scrollRafIdRef.current = requestAnimationFrame(() => {
      scrollRafIdRef.current = 0;
      const throttledContainer = scrollRef.current;
      if (!throttledContainer) {
        return;
      }

      const isFollowingInitialContent =
        isInitialBottomPositioningRef.current && !isUserScrollIntentRef.current;
      if (isFollowingInitialContent) {
        return;
      }

      // 阈值判定、在途守卫与卡死自愈统一在 ensureTopPagingAlive 里：它保证
      // 「在顶部且还有更早记录」时一定有人再去要一页，而不是静默停在这里。
      ensureTopPagingAlive(throttledContainer);
    });
  }, [deriveFollowStateFromScroll, ensureTopPagingAlive]);

  // 翻页收尾后主动复查一次顶部阈值（滚动事件不会在翻页后自行重放）。
  useEffect(() => {
    recheckLoadOlderRef.current = handleChatScroll;
  }, [handleChatScroll]);

  const handleScrollToBottom = useCallback(
    (options?: { animate?: boolean }): void => {
      const container = scrollRef.current;
      if (!container) {
        return;
      }

      // Cancel any tween already in flight before starting a new one.
      if (scrollToBottomAnimRef.current !== 0) {
        cancelAnimationFrame(scrollToBottomAnimRef.current);
        scrollToBottomAnimRef.current = 0;
      }

      shouldStickToBottomRef.current = true;
      isInitialBottomPositioningRef.current = false;
      isUserScrollIntentRef.current = false;
      lastUserScrollInputAtRef.current = -Infinity;
      lastUserScrollInputDirectionRef.current = 0;
      setShowScrollToBottom(false);
      // 手动吸底后的虚拟节点仍可能在下一帧展开；短暂保留跟随资格。
      followGraceUntilRef.current = performance.now() + FOLLOW_GRACE_MS;

      // 补间按真实几何追赶底部：先交还平滑视口的自然高度。
      growthSmootherRef.current?.release();

      const initialMaxScrollTop =
        container.scrollHeight - container.clientHeight;
      const initialDistance = initialMaxScrollTop - container.scrollTop;
      const tweenMaxDistance = Math.min(container.clientHeight * 0.75, 480);
      // Reduced motion always jumps. Non-click callers keep the rule that only
      // a short, settled distance tweens, so long/virtualized timelines never
      // animate through placeholder expansion.
      if (
        window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
        (!options?.animate && initialDistance > tweenMaxDistance)
      ) {
        container.scrollTop = container.scrollHeight;
        deriveFollowStateFromScroll(container);
        return;
      }

      isSmoothScrollingToBottomRef.current = true;
      // Click on a long timeline: jump to the last tween window first, so the
      // animated part only covers rendered content near the bottom.
      if (initialDistance > tweenMaxDistance) {
        container.scrollTop = initialMaxScrollTop - tweenMaxDistance;
      }
      const startTop = container.scrollTop;
      const startTimeMs = performance.now();
      const durationMs = 200;
      let lastTop = startTop;

      const finishTween = (): void => {
        scrollToBottomAnimRef.current = 0;
        isSmoothScrollingToBottomRef.current = false;
        pinToBottom();
        deriveFollowStateFromScroll(container);
      };

      // 目标是「实时底部」：流式输出期间内容仍在增长，每帧按最新的
      // maxScrollTop 计算插值终点，补间结束时恰好贴底，随后交给常规跟随。
      const tick = (nowMs: number): void => {
        if (scrollRef.current !== container) {
          scrollToBottomAnimRef.current = 0;
          isSmoothScrollingToBottomRef.current = false;
          return;
        }

        if (
          isUserScrollIntentRef.current &&
          Math.abs(container.scrollTop - lastTop) > 2
        ) {
          scrollToBottomAnimRef.current = 0;
          isSmoothScrollingToBottomRef.current = false;
          deriveFollowStateFromScroll(container);
          return;
        }

        const maxScrollTop = container.scrollHeight - container.clientHeight;
        const progress = Math.min(1, (nowMs - startTimeMs) / durationMs);
        const eased = 1 - Math.pow(1 - progress, 3);
        const nextTop = Math.min(
          Math.max(lastTop, startTop + (maxScrollTop - startTop) * eased),
          maxScrollTop,
        );
        container.scrollTop = nextTop;
        lastTop = container.scrollTop;

        if (progress >= 1) {
          finishTween();
          return;
        }

        scrollToBottomAnimRef.current = requestAnimationFrame(tick);
      };

      scrollToBottomAnimRef.current = requestAnimationFrame(tick);
    },
    [deriveFollowStateFromScroll, pinToBottom],
  );

  const handleSendWithScroll = useCallback(
    (message: string, options: ChatInputSendOptions) => {
      handleSendMessage(message, options);
      shouldStickToBottomRef.current = true;
      isInitialBottomPositioningRef.current = false;
      isUserScrollIntentRef.current = false;
      lastUserScrollInputAtRef.current = -Infinity;
      lastUserScrollInputDirectionRef.current = 0;
      setShowScrollToBottom(false);
      // 发送即进入跟随：提前开启跟随窗口并武装平滑视口，新消息的出现
      // 本身就走平滑增长，而不是先瞬移一截再开始平滑。
      followGraceUntilRef.current = performance.now() + FOLLOW_GRACE_MS;
      growthSmootherRef.current?.arm();
      requestAnimationFrame(() => {
        pinToBottom();
      });
    },
    [handleSendMessage, pinToBottom],
  );

  // Cancel any pending scroll-throttle and scroll-to-bottom animation frames
  // on unmount.
  useEffect(() => {
    return () => {
      if (scrollRafIdRef.current !== 0) {
        cancelAnimationFrame(scrollRafIdRef.current);
        scrollRafIdRef.current = 0;
      }
      if (scrollToBottomAnimRef.current !== 0) {
        cancelAnimationFrame(scrollToBottomAnimRef.current);
        scrollToBottomAnimRef.current = 0;
      }
      if (wheelScrollbarTimerRef.current !== 0) {
        window.clearTimeout(wheelScrollbarTimerRef.current);
        wheelScrollbarTimerRef.current = 0;
      }
      if (scrollSettleTimerRef.current !== 0) {
        window.clearTimeout(scrollSettleTimerRef.current);
        scrollSettleTimerRef.current = 0;
      }
      if (minimalAutoFillRafRef.current !== 0) {
        cancelAnimationFrame(minimalAutoFillRafRef.current);
        minimalAutoFillRafRef.current = 0;
      }
      minimalAutoFillTokenRef.current += 1;
      stopScrollRestoreWatchdog();
    };
  }, [stopScrollRestoreWatchdog]);

  return {
    scrollRef,
    streamViewportRef,
    showScrollToBottom,
    markUserScrollIntent,
    handleChatWheel,
    handleChatPointerDown,
    handleChatPointerMove,
    handleChatPointerLeave,
    handleChatKeyDown,
    handleChatScroll,
    handleScrollToBottom,
    handleLoadOlderWithScroll,
    handleSendWithScroll,
    shouldStickToBottomRef,
    isInitialBottomPositioningRef,
    isUserScrollIntentRef,
  };
};
