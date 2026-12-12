import type { EditorView } from "@codemirror/view";
import { useCallback, useEffect, useRef } from "react";

import { scrollToPos, setCodeFocusLine } from "./codeMirrorSupport";

const FOCUS_HIGHLIGHT_MS = 2400;
/** 定位窗口：面板展开、tab 激活与内容加载都可能晚于首次渲染。 */
const FOCUS_WAIT_MS = 5000;
/** 首次定位后的补偿时间点（幂等滚动，覆盖布局稳定前的无效滚动）。 */
const FOCUS_RETRY_DELAYS = [0, 80, 220, 500, 1000];

type Params = {
  hostRef: React.RefObject<HTMLDivElement | null>;
  viewRef: React.RefObject<EditorView | null>;
  focusLine: number | null;
  /** 定位请求序号：同一行重复点击时 focusLine 不变，用它触发重新滚动。 */
  focusRequest?: number | null;
  /** 文档内容；整体替换后重新尝试定位。 */
  text: string;
};

/**
 * 行号定位：滚动到目标行并短暂高亮。容器还没有布局时滚动会白算，
 * 因此按固定时间点重复滚动（幂等），并在尺寸变化 / 内容到达时补一次。
 */
export const useCodeFocusLine = ({
  hostRef,
  viewRef,
  focusLine,
  focusRequest = null,
  text,
}: Params): void => {
  const timerRef = useRef(0);
  const lastLineRef = useRef<number | null>(null);
  const deadlineRef = useRef(0);

  const apply = useCallback(
    (line: number): boolean => {
      const view = viewRef.current;
      if (!view || line > view.state.doc.lines) return false;
      const target = Math.min(Math.max(line, 1), view.state.doc.lines);
      scrollToPos(view, view.state.doc.line(target).from);
      view.dispatch({ effects: setCodeFocusLine.of(target) });
      window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => {
        viewRef.current?.dispatch({ effects: setCodeFocusLine.of(null) });
      }, FOCUS_HIGHLIGHT_MS);
      return true;
    },
    [viewRef],
  );

  useEffect(() => {
    if (focusLine == null || focusLine < 1) {
      lastLineRef.current = null;
      return;
    }
    const line = Math.round(focusLine);
    lastLineRef.current = line;
    deadlineRef.current = performance.now() + FOCUS_WAIT_MS;
    const timers = FOCUS_RETRY_DELAYS.map((delay) =>
      window.setTimeout(() => apply(line), delay),
    );
    return () => {
      for (const timer of timers) {
        window.clearTimeout(timer);
      }
    };
  }, [focusLine, focusRequest, apply]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const observer = new ResizeObserver(() => {
      const line = lastLineRef.current;
      if (line == null || performance.now() > deadlineRef.current) return;
      apply(line);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, [apply, hostRef]);

  useEffect(() => {
    const line = lastLineRef.current;
    if (line == null || performance.now() > deadlineRef.current) return;
    apply(line);
  }, [text, apply]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);
};
