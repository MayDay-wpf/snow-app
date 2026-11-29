import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type RefObject,
} from "react";

/** 变更列表行高（px），与样式表中 .git-file-item 的固定高度保持一致。 */
export const GIT_FILE_ROW_HEIGHT = 26;
const OVERSCAN_ROWS = 12;
const INITIAL_ROWS = 60;

export type GitFileRowRange = { start: number; end: number };

/**
 * 计算某个列表在共享滚动容器中的可见行区间。暂存区与变更区同在一个滚动
 * 容器里，列表自身的位置会随上方分区的高度变化，因此按两者的实际矩形求交，
 * 而不是只看 scrollTop。
 */
export const useGitFileListViewport = (
  listRef: RefObject<HTMLElement | null>,
  scrollRef: RefObject<HTMLElement | null>,
  rowCount: number,
): GitFileRowRange => {
  const [range, setRange] = useState<GitFileRowRange>(() => ({
    start: 0,
    end: Math.min(rowCount, INITIAL_ROWS),
  }));

  const measure = useCallback(() => {
    const list = listRef.current;
    const scroller = scrollRef.current;
    if (!list || !scroller) {
      return;
    }
    const listTop = list.getBoundingClientRect().top;
    const viewport = scroller.getBoundingClientRect();
    const end = Math.min(
      rowCount,
      Math.max(
        0,
        Math.ceil((viewport.bottom - listTop) / GIT_FILE_ROW_HEIGHT) +
          OVERSCAN_ROWS,
      ),
    );
    const start = Math.min(
      end,
      Math.max(
        0,
        Math.floor((viewport.top - listTop) / GIT_FILE_ROW_HEIGHT) -
          OVERSCAN_ROWS,
      ),
    );
    setRange((prev) =>
      prev.start === start && prev.end === end ? prev : { start, end },
    );
  }, [listRef, scrollRef, rowCount]);

  // 每次渲染后校正：上方分区增删条目会挪动本列表的位置，却不触发滚动事件。
  useLayoutEffect(() => {
    measure();
  });

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) {
      return;
    }
    let frame = 0;
    const schedule = (): void => {
      if (frame !== 0) {
        return;
      }
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        measure();
      });
    };
    // 观察滚动容器及其各分区：分区折叠动画等尺寸变化同样会改变可见区间。
    const observer = new ResizeObserver(schedule);
    observer.observe(scroller);
    for (const child of Array.from(scroller.children)) {
      observer.observe(child);
    }
    scroller.addEventListener("scroll", schedule, { passive: true });
    return () => {
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
      }
      observer.disconnect();
      scroller.removeEventListener("scroll", schedule);
    };
  }, [measure, scrollRef]);

  return range;
};
