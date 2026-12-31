import { useLayoutEffect, useState, type RefObject } from "react";

type AnchoredPortalOptions = {
  open: boolean;
  align: "left" | "right";
  placement: "up" | "down";
  gap: number;
  offsetX?: number;
  /** 面板内部高度/宽度可能变化的信号（如切换子视图） */
  recomputeKey?: string | number;
};

/** 挂到 body 的浮层固定定位：以触发器矩形为锚点，自动避让视口边缘，滚动/缩放同步跟随。 */
export function useAnchoredPortalPosition(
  anchorRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  {
    open,
    align,
    placement,
    gap,
    offsetX = 0,
    recomputeKey,
  }: AnchoredPortalOptions,
): { left: number; top: number } | null {
  const [position, setPosition] = useState<{
    left: number;
    top: number;
  } | null>(null);

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null);
      return;
    }

    const update = (): void => {
      const anchor = anchorRef.current;
      if (!anchor) {
        return;
      }
      const rect = anchor.getBoundingClientRect();
      const panel = panelRef.current;
      const width = panel?.offsetWidth || 240;
      const height = panel?.offsetHeight || 200;
      const maxLeft = Math.max(8, window.innerWidth - 8 - width);
      const maxTop = Math.max(8, window.innerHeight - 8 - height);

      let left = (align === "right" ? rect.right - width : rect.left) + offsetX;
      left = Math.min(Math.max(8, left), maxLeft);

      let top =
        placement === "up" ? rect.top - height - gap : rect.bottom + gap;
      if (top < 8 || top + height > window.innerHeight - 8) {
        const flipped =
          placement === "up" ? rect.bottom + gap : rect.top - height - gap;
        top =
          flipped >= 8 && flipped + height <= window.innerHeight - 8
            ? flipped
            : Math.min(Math.max(8, top), maxTop);
      }

      setPosition((prev) =>
        prev &&
        Math.abs(prev.left - left) < 0.5 &&
        Math.abs(prev.top - top) < 0.5
          ? prev
          : { left, top },
      );
    };

    update();
    const raf = window.requestAnimationFrame(update);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
    // recomputeKey 由调用方传入用于面板尺寸变化后重新测量
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [anchorRef, panelRef, open, align, placement, gap, offsetX, recomputeKey]);

  return position;
}
