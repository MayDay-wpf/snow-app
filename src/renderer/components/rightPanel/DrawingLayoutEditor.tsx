/**
 * MOSS 布局板编辑器（大弹窗）。
 *
 * 为什么要弹窗而不是塞进右侧参数栏：面板只有约 400px 宽，在这么小的画布上
 * 精确框 1536×1024 的分区不现实。参数栏只放缩略预览 + 「编辑布局」按钮。
 *
 * 为什么画布和 JSON 双视图：`box` 是 `[x1, y1, x2, y2]（左上、右下）`，不是
 * `[x, y, w, h]` —— 这个反直觉的格式连模型都会写错，人手写 JSON 只会错得
 * 更离谱。拖框让人**完全不接触坐标格式**；JSON 视图给需要批量改的人，
 * 两个视图共用同一份状态，切换不丢改动。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Plus, Trash2 } from "lucide-react";
import { useI18n } from "../../i18n";
import {
  layoutErrorI18nKey,
  MOSS_MAX_ITEMS,
  MOSS_MIN_BOX as MIN_BOX,
  scaleLayout,
  validateLayout,
  type ComfyLayout,
  type ComfyLayoutError,
  type ComfyLayoutItem,
} from "./comfyContract";
import {
  layoutShortcut,
  resolveLayoutDraft,
  translateLayoutBox,
} from "./drawingLayoutDraft";
import { drawingLabels } from "./drawingLabels";
import { drawingJson } from "./drawingJson";
import "./drawingLayout.css";

type CanvasSize = { width: number; height: number };

type DrawingLayoutEditorProps = {
  open: boolean;
  /** 进入编辑时的初始布局（空 items = 全新开始）。 */
  layout: ComfyLayout;
  /** 画布逻辑尺寸：与将提交的 size 一致，改尺寸时会按比例缩放框。 */
  size: CanvasSize;
  onApply: (layout: ComfyLayout, size: CanvasSize) => void;
  onClose: () => void;
};

type DragState =
  | { mode: "create"; startX: number; startY: number; index: number }
  | {
      mode: "move";
      index: number;
      offsetX: number;
      offsetY: number;
      startBox: [number, number, number, number];
    }
  | {
      mode: "resize";
      index: number;
      /** 正在拖的角：0=x1/y1, 1=x2/y1, 2=x1/y2, 3=x2/y2。 */
      corner: 0 | 1 | 2 | 3;
      startBox: [number, number, number, number];
    };

const LABEL_OPTIONS = ["object", "text", "character"] as const;

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Math.round(value)));

export const DrawingLayoutEditor = ({
  open,
  layout,
  size,
  onApply,
  onClose,
}: DrawingLayoutEditorProps): React.JSX.Element | null => {
  const { t, locale } = useI18n();
  const [draft, setDraft] = useState<ComfyLayout>(layout);
  const [tab, setTab] = useState<"canvas" | "json">("canvas");
  const [selected, setSelected] = useState(layout.items.length ? 0 : -1);
  const [jsonText, setJsonText] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragState | null>(null);
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  /**
   * 画布在屏幕上的实际尺寸（等比适配容器）。
   *
   * 不用 CSS `aspect-ratio` + `max-height`：那样在方图/超宽比例下会被压扁，
   * 框在屏幕上的比例就与真实画布不一致（用户看到的「方形」实际不是方形）。
   */
  const [fit, setFit] = useState<{ width: number; height: number } | null>(
    null,
  );
  /** 上一次看到的画布尺寸（用于等比缩放；副作用只发生一次）。 */
  const prevSizeRef = useRef(size);
  // 画布尺寸直接用 prop：不另设 state，避免「prop 变了但本地没跟上」的双源。
  const canvasSize = size;

  // 打开时同步初始值（关闭状态下不覆盖用户的编辑）。
  useEffect(() => {
    if (!open) {
      return;
    }
    const initial = layout;
    setDraft(initial);
    setTab("canvas");
    const issue = validateLayout(initial, size);
    setSelected(
      issue && "index" in issue ? issue.index : initial.items.length ? 0 : -1,
    );
    setJsonText(null);
    setDrag(null);
    prevSizeRef.current = size;
    const previousFocus = document.activeElement;
    dialogRef.current?.focus({ preventScroll: true });
    return () => {
      if (previousFocus instanceof HTMLElement)
        previousFocus.focus({ preventScroll: true });
    };
    // 只在打开瞬间同步：编辑过程中外部 size 变化由下面的等比缩放处理。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  /**
   * 画布尺寸变了（用户改了提交尺寸）：等比缩放所有框。
   *
   * 不在 setState 的 updater 里嵌套 setState（StrictMode 会跑两次 updater，
   * 重复缩放会把框压成一条线）；用 ref 记录上一次尺寸，副作用只发生一次。
   */
  useEffect(() => {
    const previous = prevSizeRef.current;
    prevSizeRef.current = size;
    if (!open) {
      return;
    }
    if (previous.width === size.width && previous.height === size.height) {
      return;
    }
    setDraft((current) => scaleLayout(current, previous, size));
  }, [open, size]);

  /** 等比适配：画布在容器内取最大可用尺寸，始终保持逻辑宽高比。 */
  useLayoutEffect(() => {
    const wrapper = wrapRef.current;
    if (!open || !wrapper) {
      return;
    }
    const compute = (): void => {
      const rect = wrapper.getBoundingClientRect();
      const ratio = canvasSize.width / canvasSize.height;
      let width = rect.width;
      let height = ratio > 0 ? width / ratio : rect.height;
      if (height > rect.height) {
        height = rect.height;
        width = height * ratio;
      }
      setFit({
        width: Math.max(1, Math.floor(width)),
        height: Math.max(1, Math.floor(height)),
      });
    };
    compute();
    const observer = new ResizeObserver(compute);
    observer.observe(wrapper);
    return () => observer.disconnect();
  }, [open, tab, canvasSize.height, canvasSize.width]);

  const sizeLabel = `${canvasSize.width}×${canvasSize.height}`;

  /** 屏幕坐标 → 画布逻辑坐标。 */
  const toLogical = useCallback(
    (clientX: number, clientY: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect || rect.width <= 0 || rect.height <= 0) {
        return { x: 0, y: 0 };
      }
      return {
        x: clamp(
          ((clientX - rect.left) / rect.width) * canvasSize.width,
          0,
          canvasSize.width,
        ),
        y: clamp(
          ((clientY - rect.top) / rect.height) * canvasSize.height,
          0,
          canvasSize.height,
        ),
      };
    },
    [canvasSize.height, canvasSize.width],
  );

  const updateItem = useCallback(
    (index: number, patch: Partial<ComfyLayoutItem>) => {
      setDraft((current) => ({
        ...current,
        items: current.items.map((item, i) =>
          i === index ? { ...item, ...patch } : item,
        ),
      }));
    },
    [],
  );

  const atLimit = draft.items.length >= MOSS_MAX_ITEMS;
  const addItem = useCallback((): void => {
    if (atLimit) return;
    const index = draft.items.length;
    const width = Math.max(MIN_BOX, Math.round(canvasSize.width / 2));
    const height = Math.max(MIN_BOX, Math.round(canvasSize.height / 3));
    const offset = Math.min(index, 4) * 24;
    const box: [number, number, number, number] = [
      Math.min(offset, canvasSize.width - width),
      Math.min(offset, canvasSize.height - height),
      Math.min(offset + width, canvasSize.width),
      Math.min(offset + height, canvasSize.height),
    ];
    setDraft((current) => ({
      ...current,
      items: [...current.items, { label: "object", caption: "", box }],
    }));
    setSelected(index);
  }, [atLimit, canvasSize.height, canvasSize.width, draft.items.length]);

  const removeItem = useCallback(
    (index: number): void => {
      const nextLength = draft.items.length - 1;
      setDraft((current) => ({
        ...current,
        items: current.items.filter((_, i) => i !== index),
      }));
      // 删掉的是最后一个：选中项前移一位，别悬空指向不存在的下标。
      setSelected((prev) => (prev >= nextLength ? nextLength - 1 : prev));
    },
    [draft.items.length],
  );

  const handleCanvasPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    if (event.button !== 0 || atLimit) {
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest("[data-layout-box]")) {
      return; // 框体自己处理移动/缩放
    }
    const point = toLogical(event.clientX, event.clientY);
    event.currentTarget.setPointerCapture(event.pointerId);
    const index = draft.items.length;
    const box: [number, number, number, number] = [
      point.x,
      point.y,
      Math.min(point.x + 1, canvasSize.width),
      Math.min(point.y + 1, canvasSize.height),
    ];
    setDraft((current) => ({
      ...current,
      items: [...current.items, { label: "object", caption: "", box }],
    }));
    setSelected(index);
    setDrag({ mode: "create", startX: point.x, startY: point.y, index });
  };

  const handleBoxPointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    index: number,
  ): void => {
    if (event.button !== 0) {
      return;
    }
    event.stopPropagation();
    const item = draft.items[index];
    if (!item) {
      return;
    }
    const point = toLogical(event.clientX, event.clientY);
    event.currentTarget.setPointerCapture(event.pointerId);
    setSelected(index);
    setDrag({
      mode: "move",
      index,
      offsetX: point.x - item.box[0],
      offsetY: point.y - item.box[1],
      startBox: item.box,
    });
  };

  const handleHandlePointerDown = (
    event: React.PointerEvent<HTMLSpanElement>,
    index: number,
    corner: 0 | 1 | 2 | 3,
  ): void => {
    if (event.button !== 0) {
      return;
    }
    event.stopPropagation();
    const item = draft.items[index];
    if (!item) {
      return;
    }
    (event.target as HTMLElement).setPointerCapture(event.pointerId);
    setSelected(index);
    setDrag({ mode: "resize", index, corner, startBox: item.box });
  };

  const handlePointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    if (!drag) {
      return;
    }
    const point = toLogical(event.clientX, event.clientY);
    if (drag.mode === "create") {
      const x1 = Math.min(drag.startX, point.x);
      const y1 = Math.min(drag.startY, point.y);
      const x2 = Math.max(drag.startX, point.x);
      const y2 = Math.max(drag.startY, point.y);
      updateItem(drag.index, {
        box: [x1, y1, Math.max(x1 + 1, x2), Math.max(y1 + 1, y2)],
      });
      return;
    }
    if (drag.mode === "move") {
      const [x1, y1, x2, y2] = drag.startBox;
      const width = x2 - x1;
      const height = y2 - y1;
      const nx1 = clamp(point.x - drag.offsetX, 0, canvasSize.width - width);
      const ny1 = clamp(point.y - drag.offsetY, 0, canvasSize.height - height);
      updateItem(drag.index, { box: [nx1, ny1, nx1 + width, ny1 + height] });
      return;
    }
    const [x1, y1, x2, y2] = drag.startBox;
    let next: [number, number, number, number] = [x1, y1, x2, y2];
    if (drag.corner === 0) {
      next = [
        clamp(point.x, 0, x2 - MIN_BOX),
        clamp(point.y, 0, y2 - MIN_BOX),
        x2,
        y2,
      ];
    } else if (drag.corner === 1) {
      next = [
        x1,
        clamp(point.y, 0, y2 - MIN_BOX),
        clamp(point.x, x1 + MIN_BOX, canvasSize.width),
        y2,
      ];
    } else if (drag.corner === 2) {
      next = [
        clamp(point.x, 0, x2 - MIN_BOX),
        y1,
        x2,
        clamp(point.y, y1 + MIN_BOX, canvasSize.height),
      ];
    } else {
      next = [
        x1,
        y1,
        clamp(point.x, x1 + MIN_BOX, canvasSize.width),
        clamp(point.y, y1 + MIN_BOX, canvasSize.height),
      ];
    }
    updateItem(drag.index, { box: next });
  };

  const handlePointerUp = (): void => {
    if (!drag) {
      return;
    }
    if (drag.mode === "create") {
      // 只是点了一下（没拖出面积）：删掉这个空框，避免留下 1px 的废条目。
      const item = draft.items[drag.index];
      if (item) {
        const [x1, y1, x2, y2] = item.box;
        if (x2 - x1 < MIN_BOX || y2 - y1 < MIN_BOX) {
          setDraft((current) => ({
            ...current,
            items: current.items.filter((_, i) => i !== drag.index),
          }));
          setSelected(draft.items.length - 2);
        }
      }
    }
    setDrag(null);
  };

  const { layout: candidate, error: validation } = useMemo(
    () => resolveLayoutDraft(draft, jsonText, canvasSize),
    [draft, jsonText, canvasSize],
  );

  const errorText = (error: ComfyLayoutError): string =>
    t(layoutErrorI18nKey(error), {
      defaultValue: t("rightPanel.aiDrawing.layout.err.unknown"),
      values: { index: "index" in error ? error.index + 1 : 0 },
    });
  const invalidIndex =
    validation && "index" in validation ? validation.index : -1;

  if (!open) {
    return null;
  }

  const selectedItem = selected >= 0 ? draft.items[selected] : undefined;

  const showCanvas = (): void => {
    // 未动过 JSON 时允许回到尚未填完的画布（包括空布局）。
    if (jsonText !== null) {
      if (!candidate) return;
      setDraft(candidate);
      setSelected(clamp(selected, 0, candidate.items.length - 1));
      setJsonText(null);
    }
    setTab("canvas");
    dialogRef.current?.focus({ preventScroll: true });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const target = event.target as HTMLElement;
    if (event.key === "Tab") {
      if (
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey
      )
        return;
      // 切换视图或校验失败时首尾控件会变；中间的 Tab 顺序交给浏览器。
      const dialog = event.currentTarget;
      const stops = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          "button, input, textarea, select, [tabindex]",
        ),
      ).filter(
        (el) =>
          el.tabIndex >= 0 &&
          !el.matches(":disabled") &&
          el.getClientRects().length > 0,
      );
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (
        !first ||
        target === dialog ||
        target === (event.shiftKey ? first : last)
      ) {
        event.preventDefault();
        event.stopPropagation();
        ((event.shiftKey ? last : first) ?? dialog).focus();
      }
      return;
    }
    const action = layoutShortcut(
      event.nativeEvent,
      target.isContentEditable ||
        !!target.closest('input, textarea, select, [role="textbox"]'),
      tab === "canvas" && !drag && !!selectedItem,
    );
    if (!action) return;
    event.preventDefault();
    event.stopPropagation();
    if (action === "close") {
      onClose();
    } else if (action === "delete") {
      removeItem(selected);
      dialogRef.current?.focus({ preventScroll: true });
    } else if (selectedItem) {
      const box = translateLayoutBox(
        selectedItem.box,
        canvasSize,
        action.dx,
        action.dy,
      );
      if (box !== selectedItem.box) updateItem(selected, { box });
    }
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="ai-drawing-layout-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t("rightPanel.aiDrawing.layout.title", {
        defaultValue: "布局编辑",
      })}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          // 避免鼠标默认聚焦覆盖关闭时恢复的焦点。
          event.preventDefault();
          onClose();
        }
      }}
    >
      <div className="ai-drawing-layout-modal">
        <div className="ai-drawing-layout-header">
          <strong>
            {t("rightPanel.aiDrawing.layout.title", {
              defaultValue: "布局编辑",
            })}
          </strong>
          <span className="ai-drawing-layout-size">{sizeLabel}</span>
          <div className="ai-drawing-layout-tabs">
            <button
              type="button"
              className={tab === "canvas" ? "is-active" : ""}
              onClick={showCanvas}
              disabled={jsonText !== null && !candidate}
            >
              {t("rightPanel.aiDrawing.layout.canvasTab", {
                defaultValue: "画布",
              })}
            </button>
            <button
              type="button"
              className={tab === "json" ? "is-active" : ""}
              onClick={() => setTab("json")}
            >
              JSON
            </button>
          </div>
        </div>

        <div className="ai-drawing-layout-body">
          {tab === "canvas" ? (
            <div className="ai-drawing-layout-canvas-wrap" ref={wrapRef}>
              <div
                ref={canvasRef}
                tabIndex={0}
                aria-label={drawingLabels[locale].shortcuts}
                className="ai-drawing-layout-canvas"
                style={
                  fit
                    ? { width: fit.width, height: fit.height }
                    : { visibility: "hidden" }
                }
                onPointerDown={handleCanvasPointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
              >
                {draft.items.map((item, index) => {
                  if (item.enabled === false || !item.box.every(Number.isFinite))
                    return null;
                  const [x1, y1, x2, y2] = item.box;
                  const left = (x1 / canvasSize.width) * 100;
                  const top = (y1 / canvasSize.height) * 100;
                  const width = ((x2 - x1) / canvasSize.width) * 100;
                  const height = ((y2 - y1) / canvasSize.height) * 100;
                  const isSelected = index === selected;
                  return (
                    <div
                      key={`${index}-${item.label}`}
                      data-layout-box
                      className={`ai-drawing-layout-box${isSelected ? " is-selected" : ""} label-${item.label}`}
                      style={{
                        left: `${left}%`,
                        top: `${top}%`,
                        width: `${width}%`,
                        height: `${height}%`,
                      }}
                      onPointerDown={(event) =>
                        handleBoxPointerDown(event, index)
                      }
                    >
                      <span className="ai-drawing-layout-box-index">
                        {index + 1}
                      </span>
                      {isSelected
                        ? ([0, 1, 2, 3] as const).map((corner) => (
                            <span
                              key={corner}
                              className={`ai-drawing-layout-handle corner-${corner}`}
                              onPointerDown={(event) =>
                                handleHandlePointerDown(event, index, corner)
                              }
                            />
                          ))
                        : null}
                    </div>
                  );
                })}
                {draft.items.length === 0 ? (
                  <div className="ai-drawing-layout-canvas-hint">
                    {t("rightPanel.aiDrawing.layout.canvasHint", {
                      defaultValue:
                        "在空白处拖拽新建框；拖框体移动，拖角柄缩放",
                    })}
                  </div>
                ) : null}
              </div>
            </div>
          ) : (
            <div className="ai-drawing-layout-json">
              <textarea
                value={jsonText ?? drawingJson(draft, 2)}
                spellCheck={false}
                onChange={(event) => setJsonText(event.target.value)}
                aria-invalid={!!validation}
                aria-label="layout json"
              />
              <div className="ai-drawing-layout-json-actions">
                <button
                  type="button"
                  disabled={!candidate}
                  onClick={showCanvas}
                >
                  {t("rightPanel.aiDrawing.layout.jsonApply", {
                    defaultValue: "应用 JSON",
                  })}
                </button>
              </div>
            </div>
          )}

          <div className="ai-drawing-layout-side" hidden={tab === "json"}>
            <div className="ai-drawing-layout-list">
              {draft.items.map((item, index) => (
                <button
                  type="button"
                  key={index}
                  className={index === selected ? "is-active" : ""}
                  aria-invalid={index === invalidIndex}
                  onClick={() => setSelected(index)}
                >
                  <span className="ai-drawing-layout-list-index">
                    {index + 1}
                  </span>
                  <span className="ai-drawing-layout-list-label">
                    {t(`rightPanel.aiDrawing.layout.label.${item.label}`, {
                      defaultValue: item.label,
                    })}
                  </span>
                  <span className="ai-drawing-layout-list-caption">
                    {item.enabled === false
                      ? `${t("rightPanel.aiDrawing.layout.excluded")} · `
                      : null}
                    {item.caption?.trim() ||
                      item.text?.trim().replace(/\n/g, " ") ||
                      "—"}
                  </span>
                </button>
              ))}
            </div>
            <div className="ai-drawing-layout-list-actions">
              <button
                type="button"
                disabled={atLimit}
                title={
                  atLimit
                    ? t("rightPanel.aiDrawing.layout.itemLimit")
                    : undefined
                }
                onClick={addItem}
              >
                <Plus size={12} strokeWidth={1.8} />
                <span>
                  {t("rightPanel.aiDrawing.layout.addItem", {
                    defaultValue: "添加条目",
                  })}
                </span>
              </button>
              <button
                type="button"
                disabled={selected < 0}
                onClick={() => removeItem(selected)}
              >
                <Trash2 size={12} strokeWidth={1.8} />
                <span>
                  {t("rightPanel.aiDrawing.layout.removeItem", {
                    defaultValue: "删除条目",
                  })}
                </span>
              </button>
            </div>

            {selectedItem ? (
              <div className="ai-drawing-layout-fields">
                <label>
                  <span>{t("rightPanel.aiDrawing.layout.participation")}</span>
                  <select
                    value={selectedItem.enabled === false ? "off" : "on"}
                    onChange={(event) =>
                      updateItem(selected, {
                        enabled: event.target.value === "on",
                      })
                    }
                  >
                    <option value="on">
                      {t("rightPanel.aiDrawing.layout.included")}
                    </option>
                    <option value="off">
                      {t("rightPanel.aiDrawing.layout.excluded")}
                    </option>
                  </select>
                </label>
                <label>
                  <span>
                    {t("rightPanel.aiDrawing.layout.fieldLabel", {
                      defaultValue: "类型",
                    })}
                  </span>
                  <select
                    value={selectedItem.label}
                    onChange={(event) =>
                      updateItem(selected, {
                        label: event.target.value as ComfyLayoutItem["label"],
                      })
                    }
                  >
                    {LABEL_OPTIONS.map((label) => (
                      <option key={label} value={label}>
                        {t(`rightPanel.aiDrawing.layout.label.${label}`, {
                          defaultValue: label,
                        })}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>
                    {t("rightPanel.aiDrawing.layout.fieldCaption", {
                      defaultValue: "描述",
                    })}
                  </span>
                  <textarea
                    name="caption"
                    aria-required="true"
                    aria-invalid={
                      invalidIndex === selected &&
                      validation?.code === "captionRequired"
                    }
                    value={selectedItem.caption ?? ""}
                    onChange={(event) =>
                      updateItem(selected, { caption: event.target.value })
                    }
                  />
                </label>
                {selectedItem.label === "text" ? (
                  <label>
                    <span>
                      {t("rightPanel.aiDrawing.layout.fieldText", {
                        defaultValue: "文字内容",
                      })}
                      <button
                        type="button"
                        className="ai-drawing-layout-vertical"
                        onClick={() =>
                          updateItem(selected, {
                            text: (selectedItem.text ?? "")
                              .replace(/\n/g, "")
                              .split("")
                              .join("\n"),
                          })
                        }
                      >
                        {t("rightPanel.aiDrawing.layout.vertical", {
                          defaultValue: "竖排",
                        })}
                      </button>
                    </span>
                    <textarea
                      name="text"
                      aria-required="true"
                      aria-invalid={
                        invalidIndex === selected &&
                        validation?.code === "textRequired"
                      }
                      value={selectedItem.text ?? ""}
                      onChange={(event) =>
                        updateItem(selected, { text: event.target.value })
                      }
                    />
                  </label>
                ) : null}
                <label>
                  <span>
                    {t("rightPanel.aiDrawing.layout.fieldBox", {
                      defaultValue: "坐标 [x1, y1, x2, y2]",
                    })}
                  </span>
                  <div className="ai-drawing-layout-box-inputs">
                    {[0, 1, 2, 3].map((axis) => (
                      <input
                        key={axis}
                        type="number"
                        aria-label={["x1", "y1", "x2", "y2"][axis]}
                        aria-invalid={
                          !Number.isSafeInteger(selectedItem.box[axis])
                        }
                        value={
                          Number.isFinite(selectedItem.box[axis])
                            ? selectedItem.box[axis]
                            : ""
                        }
                        onChange={(event) => {
                          // 空值和小数交给校验提示，不能悄悄替换成 0 或取整。
                          const box: ComfyLayoutItem["box"] = [
                            ...selectedItem.box,
                          ];
                          box[axis] = event.target.valueAsNumber;
                          updateItem(selected, { box });
                        }}
                      />
                    ))}
                  </div>
                </label>
              </div>
            ) : null}
          </div>
        </div>

        {tab === "canvas" && (
          <span className="ai-drawing-layout-shortcuts">
            {drawingLabels[locale].shortcuts}
          </span>
        )}
        <div className="ai-drawing-layout-footer">
          {validation ? (
            <span className="ai-drawing-layout-error" role="status">
              {validation.code === "json"
                ? `${t("rightPanel.aiDrawing.layout.jsonInvalid", { defaultValue: "JSON 无效" })}: ${validation.detail ?? ""}`
                : errorText(validation)}
            </span>
          ) : (
            <span className="ai-drawing-layout-ok">
              {t("rightPanel.aiDrawing.layout.valid", {
                defaultValue: "布局有效",
              })}
            </span>
          )}
          <span className="ai-drawing-layout-footer-actions">
            <button type="button" onClick={onClose}>
              {t("rightPanel.aiDrawing.layout.cancel", {
                defaultValue: "取消",
              })}
            </button>
            <button
              type="button"
              className="is-primary"
              disabled={!candidate}
              onClick={() => {
                if (candidate) onApply(candidate, canvasSize);
              }}
            >
              {t("rightPanel.aiDrawing.layout.apply", {
                defaultValue: "应用",
              })}
            </button>
          </span>
        </div>
      </div>
    </div>
  );
};
