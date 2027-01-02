import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type TransitionEvent,
} from "react";

const OPEN_DELAY = 160;
const CLOSE_DELAY = 160;

type PreviewPhase = "closed" | "entering" | "open" | "leaving";

export type PanelHoverHandlers = {
  "data-preview-phase": Exclude<PreviewPhase, "closed">;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onTransitionEnd: (event: TransitionEvent<HTMLElement>) => void;
};

export const usePanelHoverPreview = (enabled: boolean) => {
  const [phase, setPhase] = useState<PreviewPhase>("closed");
  const timer = useRef<number | undefined>(undefined);
  const cancel = useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);

  useLayoutEffect(() => {
    if (!enabled) {
      setPhase("closed");
      return;
    }
    const dismiss = () => {
      if (document.hasFocus()) return;
      cancel();
      setPhase("closed");
    };
    window.addEventListener("blur", dismiss);
    return () => {
      cancel();
      window.removeEventListener("blur", dismiss);
    };
  }, [enabled, cancel]);

  useLayoutEffect(() => {
    if (!enabled || phase === "closed" || phase === "open") return;
    const entering = phase === "entering";
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setPhase(entering ? "open" : "closed");
      return;
    }
    if (entering) {
      // 先让浮层在屏外完成布局，再触发滑入。
      let frame = requestAnimationFrame(() => {
        frame = requestAnimationFrame(() => setPhase("open"));
      });
      return () => cancelAnimationFrame(frame);
    }
    // 窗口隐藏或主题禁用过渡时可能没有 transitionend。
    const fallback = window.setTimeout(() => setPhase("closed"), 250);
    return () => window.clearTimeout(fallback);
  }, [enabled, phase]);

  const onTransitionEnd = (event: TransitionEvent<HTMLElement>) => {
    if (
      phase === "leaving" &&
      event.target === event.currentTarget &&
      event.propertyName === "translate"
    ) {
      setPhase("closed");
    }
  };

  const onPointerEnter = () => {
    cancel();
    if (phase === "leaving") setPhase("open");
  };

  // 只响应真实移动，避免点击收起后按钮换位，在静止指针下重新弹出。
  const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (
      phase !== "closed" ||
      timer.current !== undefined ||
      event.pointerType === "touch" ||
      event.buttons !== 0
    ) {
      return;
    }
    timer.current = window.setTimeout(() => {
      timer.current = undefined;
      setPhase("entering");
    }, OPEN_DELAY);
  };

  const onPointerLeave = () => {
    cancel();
    if (phase === "open" || phase === "entering") {
      timer.current = window.setTimeout(() => {
        timer.current = undefined;
        setPhase("leaving");
      }, CLOSE_DELAY);
    }
  };

  const hover = { onPointerEnter, onPointerLeave };
  const panel: PanelHoverHandlers | undefined =
    enabled && phase !== "closed"
      ? { ...hover, "data-preview-phase": phase, onTransitionEnd }
      : undefined;
  return {
    trigger: enabled ? { ...hover, onPointerMove } : undefined,
    panel,
  };
};
