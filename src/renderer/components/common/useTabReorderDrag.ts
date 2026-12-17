import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";

const TAB_ATTRIBUTE = "data-reorder-tab-id";

/** 拖拽时距离标签栏左右边缘多近开始滚动（像素）。 */
const AUTO_SCROLL_EDGE = 44;

/** 自动滚动每帧的最大位移（像素）。 */
const AUTO_SCROLL_MAX_STEP = 10;

/** 指针移动超过该距离才算拖拽，避免普通点击被误判。 */
const DRAG_THRESHOLD = 4;

type TabAutoScrollState = {
  container: HTMLElement;
  pointerX: number;
  pointerY: number;
  velocity: number;
  frame: number | null;
};

type TabDragState = {
  tabId: string;
  pointerId: number | null;
  element: HTMLElement;
  /** 按下时指针相对标签左边缘的距离。 */
  grabX: number;
  pointerX: number;
  startX: number;
  startY: number;
  /** 当前已应用到标签上的横向位移。 */
  offsetX: number;
  /** 是否已越过阈值，真正进入拖拽。 */
  active: boolean;
};

type TabDragHandleProps = {
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
};

type TabDragController = {
  beginNativeDrag: (
    event: React.DragEvent<HTMLDivElement>,
    tabId: string,
    container: HTMLDivElement,
  ) => void;
  /** 绑定到标签栏滚动容器。 */
  scrollRef: RefObject<HTMLDivElement | null>;
  /** 正在拖动的标签 id；没有拖动时为 null。 */
  draggingTabId: string | null;
  getTabDragProps: (tabId: string) => TabDragHandleProps;
};

/**
 * 指针在布局上落在哪个非源标签的区间里。
 * 用 offsetLeft 而非命中测试，避免被滑移动画途中的位置干扰。
 */
const findTargetTabId = (
  container: HTMLElement,
  clientX: number,
  sourceTabId: string,
): string | null => {
  const elements = Array.from(
    container.querySelectorAll<HTMLElement>(`[${TAB_ATTRIBUTE}]`),
  );
  const sourceIndex = elements.findIndex(
    (element) => element.getAttribute(TAB_ATTRIBUTE) === sourceTabId,
  );
  if (sourceIndex < 0) {
    return null;
  }
  const rect = container.getBoundingClientRect();
  const layoutX =
    clientX - rect.left - container.clientLeft + container.scrollLeft;
  for (let index = 0; index < elements.length; index++) {
    const element = elements[index];
    const tabId = element.getAttribute(TAB_ATTRIBUTE);
    if (!tabId || tabId === sourceTabId) {
      continue;
    }
    if (
      layoutX < element.offsetLeft ||
      layoutX >= element.offsetLeft + element.offsetWidth
    ) {
      continue;
    }
    const center = element.offsetLeft + element.offsetWidth / 2;
    // 向右拖需越过目标中点，向左同理，避免宽标签换位后指针仍在其区间内。
    if (index > sourceIndex ? layoutX > center : layoutX < center) {
      return tabId;
    }
  }
  return null;
};

/**
 * 标签拖拽排序：原标签本身跟着指针在标签栏内水平移动，经过相邻标签即换位；
 * 靠近左右边缘时逐帧自动横向滚动。
 * `orderKey` 为标签顺序的标识，换位后据此播放滑移动画。
 */
export const useTabReorderDrag = (
  orderKey: string,
  moveTab: (source: string, target: string) => boolean | void,
): TabDragController => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const dragStateRef = useRef<TabDragState | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const autoScrollRef = useRef<TabAutoScrollState | null>(null);
  const snapshotRef = useRef<Map<string, DOMRect> | null>(null);

  const stopAutoScroll = useCallback((): void => {
    const state = autoScrollRef.current;
    autoScrollRef.current = null;
    if (state?.frame != null) {
      cancelAnimationFrame(state.frame);
    }
  }, []);

  /** 记下换位前各标签的位置，供换位后的滑移动画反推位移。 */
  const capturePositions = useCallback((): void => {
    const container = scrollRef.current;
    if (!container) {
      return;
    }
    const snapshot = new Map<string, DOMRect>();
    for (const element of container.querySelectorAll<HTMLElement>(
      `[${TAB_ATTRIBUTE}]`,
    )) {
      const tabId = element.getAttribute(TAB_ATTRIBUTE);
      if (tabId) {
        snapshot.set(tabId, element.getBoundingClientRect());
      }
    }
    snapshotRef.current = snapshot;
  }, []);

  /** 让被拖的标签跟着指针水平走，且不越出标签栏。 */
  const applyFollow = useCallback((clientX: number): void => {
    const state = dragStateRef.current;
    const container = scrollRef.current;
    if (!state?.active || !container) {
      return;
    }
    const rect = state.element.getBoundingClientRect();
    const layoutLeft = rect.left - state.offsetX;
    const bounds = container.getBoundingClientRect();
    const min = bounds.left - layoutLeft;
    const max = bounds.right - layoutLeft - rect.width;
    const desired = clientX - state.grabX - layoutLeft;
    const offsetX = max < min ? min : Math.min(Math.max(desired, min), max);
    state.offsetX = offsetX;
    state.pointerX = clientX;
    state.element.style.transform = `translateX(${offsetX}px)`;
  }, []);

  /** 换位后补偿被拖标签的布局位移，并让被挤动的标签滑到新位置。 */
  useLayoutEffect(() => {
    const dragState = dragStateRef.current;
    if (dragState?.active) {
      applyFollow(dragState.pointerX);
    }
    const snapshot = snapshotRef.current;
    snapshotRef.current = null;
    const container = scrollRef.current;
    if (!snapshot || !container) {
      return;
    }
    const draggedTabId = dragStateRef.current?.tabId ?? null;
    const shifting: HTMLElement[] = [];
    for (const element of container.querySelectorAll<HTMLElement>(
      `[${TAB_ATTRIBUTE}]`,
    )) {
      const tabId = element.getAttribute(TAB_ATTRIBUTE);
      const before = tabId ? snapshot.get(tabId) : undefined;
      if (!tabId || !before || tabId === draggedTabId) {
        continue;
      }
      const offset = before.left - element.getBoundingClientRect().left;
      if (Math.abs(offset) < 0.5) {
        continue;
      }
      element.style.transition = "none";
      element.style.transform = `translateX(${offset}px)`;
      shifting.push(element);
    }
    if (shifting.length === 0) {
      return;
    }
    // 先让位移落定，再恢复过渡把标签送回新位置。
    void container.offsetWidth;
    for (const element of shifting) {
      element.style.transition = "";
      element.style.transform = "";
    }
  }, [applyFollow, orderKey]);

  /** 指针落在另一个标签的布局区间时，立即换位。 */
  const reorderAt = useCallback(
    (clientX: number): void => {
      const state = dragStateRef.current;
      const container = scrollRef.current;
      if (!state?.active || !container) {
        return;
      }
      const targetId = findTargetTabId(container, clientX, state.tabId);
      if (!targetId) {
        return;
      }
      capturePositions();
      if (moveTab(state.tabId, targetId) === false) {
        snapshotRef.current = null;
      }
    },
    [capturePositions, moveTab],
  );

  /** 越靠近左右边缘滚得越快；离开边缘或标签栏不可滚动时停下。 */
  const updateAutoScroll = useCallback(
    (pointerX: number, pointerY: number): void => {
      const container = scrollRef.current;
      if (!container || container.scrollWidth <= container.clientWidth) {
        return;
      }
      const rect = container.getBoundingClientRect();
      const insideRow =
        pointerY >= rect.top - 12 && pointerY <= rect.bottom + 12;
      const leftEdge = rect.left + AUTO_SCROLL_EDGE;
      const rightEdge = rect.right - AUTO_SCROLL_EDGE;
      let velocity = 0;
      if (insideRow) {
        if (pointerX < leftEdge) {
          const intensity = Math.min(
            1,
            (leftEdge - pointerX) / AUTO_SCROLL_EDGE,
          );
          velocity = -Math.max(1, Math.ceil(intensity * AUTO_SCROLL_MAX_STEP));
        } else if (pointerX > rightEdge) {
          const intensity = Math.min(
            1,
            (pointerX - rightEdge) / AUTO_SCROLL_EDGE,
          );
          velocity = Math.max(1, Math.ceil(intensity * AUTO_SCROLL_MAX_STEP));
        }
      }

      const active = autoScrollRef.current;
      if (velocity === 0) {
        if (active?.frame != null) {
          cancelAnimationFrame(active.frame);
        }
        autoScrollRef.current = null;
        return;
      }
      if (active) {
        active.pointerX = pointerX;
        active.pointerY = pointerY;
        active.velocity = velocity;
        return;
      }

      const state: TabAutoScrollState = {
        container,
        pointerX,
        pointerY,
        velocity,
        frame: null,
      };
      autoScrollRef.current = state;

      const step = (): void => {
        if (autoScrollRef.current !== state) {
          return;
        }
        state.frame = null;
        const underPointer = document.elementFromPoint(
          state.pointerX,
          state.pointerY,
        );
        if (!underPointer || !state.container.contains(underPointer)) {
          autoScrollRef.current = null;
          return;
        }
        const before = state.container.scrollLeft;
        state.container.scrollLeft = before + state.velocity;
        if (state.container.scrollLeft !== before) {
          applyFollow(state.pointerX);
          reorderAt(state.pointerX);
        }
        state.frame = requestAnimationFrame(step);
      };
      state.frame = requestAnimationFrame(step);
    },
    [applyFollow, reorderAt],
  );

  const finishDrag = useCallback((): void => {
    const cleanup = dragCleanupRef.current;
    dragCleanupRef.current = null;
    cleanup?.();
    stopAutoScroll();
    const state = dragStateRef.current;
    dragStateRef.current = null;
    if (!state) {
      return;
    }
    const container = scrollRef.current;
    snapshotRef.current = null;
    if (
      state.pointerId !== null &&
      container?.hasPointerCapture(state.pointerId)
    ) {
      container.releasePointerCapture(state.pointerId);
    }
    state.element.style.transform = "";
    state.element.style.transition = "";
    if (!state.active) {
      return;
    }
    if (state.pointerId !== null) document.body.style.userSelect = "";
    setDraggingTabId(null);
  }, [stopAutoScroll]);

  useEffect(() => () => finishDrag(), [finishDrag]);

  const getTabDragProps = useCallback(
    (tabId: string): TabDragHandleProps => ({
      onPointerDown: (event) => {
        if (event.button !== 0 || dragStateRef.current) {
          return;
        }
        if (event.target instanceof Element && event.target.closest("button")) {
          return;
        }
        const element = event.currentTarget;
        const rect = element.getBoundingClientRect();
        dragStateRef.current = {
          tabId,
          pointerId: event.pointerId,
          element,
          grabX: event.clientX - rect.left,
          pointerX: event.clientX,
          startX: event.clientX,
          startY: event.clientY,
          offsetX: 0,
          active: false,
        };

        const move = (moveEvent: PointerEvent): void => {
          const state = dragStateRef.current;
          if (!state || moveEvent.pointerId !== state.pointerId) {
            return;
          }
          if (!state.active) {
            if (
              Math.abs(moveEvent.clientX - state.startX) < DRAG_THRESHOLD &&
              Math.abs(moveEvent.clientY - state.startY) < DRAG_THRESHOLD
            ) {
              return;
            }
            state.active = true;
            // 越过阈值才算拖拽：此时才捕获指针，普通点击仍能落在标签上。
            scrollRef.current?.setPointerCapture(moveEvent.pointerId);
            state.element.style.transition = "none";
            document.body.style.userSelect = "none";
            setDraggingTabId(state.tabId);
          }
          applyFollow(moveEvent.clientX);
          updateAutoScroll(moveEvent.clientX, moveEvent.clientY);
          reorderAt(moveEvent.clientX);
        };
        const up = (upEvent: PointerEvent): void => {
          const state = dragStateRef.current;
          if (!state || upEvent.pointerId !== state.pointerId) {
            return;
          }
          finishDrag();
        };
        const cancel = (): void => {
          finishDrag();
        };
        dragCleanupRef.current = () => {
          window.removeEventListener("pointermove", move, true);
          window.removeEventListener("pointerup", up, true);
          window.removeEventListener("pointercancel", up, true);
          window.removeEventListener("blur", cancel);
        };
        window.addEventListener("pointermove", move, true);
        window.addEventListener("pointerup", up, true);
        window.addEventListener("pointercancel", up, true);
        window.addEventListener("blur", cancel);
      },
    }),
    [applyFollow, finishDrag, reorderAt, updateAutoScroll],
  );

  // 原生拖放保留 DataTransfer，只有源标签栏参与实时换位。
  const beginNativeDrag = (
    event: React.DragEvent<HTMLDivElement>,
    tabId: string,
    container: HTMLDivElement,
  ): void => {
    finishDrag();
    const element = event.currentTarget;
    scrollRef.current = container;
    const ghost = document.createElement("div");
    ghost.setAttribute("aria-hidden", "true");
    ghost.style.cssText =
      "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;background:transparent;pointer-events:none;";
    document.body.appendChild(ghost);
    event.dataTransfer.setDragImage(ghost, 0, 0);
    window.setTimeout(() => ghost.remove(), 0);
    dragStateRef.current = {
      tabId,
      element,
      pointerId: null,
      grabX: event.clientX - element.getBoundingClientRect().left,
      pointerX: event.clientX,
      startX: event.clientX,
      startY: event.clientY,
      active: true,
      offsetX: 0,
    };
    element.style.transition = "none";
    setDraggingTabId(tabId);
    const over = (e: DragEvent): void => {
      if (!(e.target instanceof Node && container.contains(e.target))) {
        stopAutoScroll();
        element.style.transform = "";
        const state = dragStateRef.current;
        if (state) state.offsetX = 0;
        return;
      }
      applyFollow(e.clientX);
      updateAutoScroll(e.clientX, e.clientY);
      reorderAt(e.clientX);
    };
    window.addEventListener("dragover", over, true);
    window.addEventListener("drop", finishDrag, true);
    window.addEventListener("dragend", finishDrag, true);
    window.addEventListener("pointermove", finishDrag, true);
    dragCleanupRef.current = () => {
      window.removeEventListener("dragover", over, true);
      window.removeEventListener("drop", finishDrag, true);
      window.removeEventListener("dragend", finishDrag, true);
      window.removeEventListener("pointermove", finishDrag, true);
      scrollRef.current = null;
    };
  };

  return { scrollRef, draggingTabId, getTabDragProps, beginNativeDrag };
};
