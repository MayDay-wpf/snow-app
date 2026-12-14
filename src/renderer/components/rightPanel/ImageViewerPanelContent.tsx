import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  Check,
  Copy,
  Download,
  Eraser,
  Image as ImageIcon,
  ImagePlus,
  Layers,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Minus,
  PenLine,
  Plus,
  RotateCcw,
  Scaling,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "../../i18n";
import { PLUGIN_SEND_INPUT_MESSAGE_EVENT } from "../../plugins/pluginEvents";
import { dispatchChatInputImages } from "../../utils/chatInputInsertBus";
import { dispatchDrawingReference } from "../../utils/drawingReferenceBus";
import { copyImageToClipboard } from "../../utils/imageClipboard";
import { downloadImageSrc } from "../../utils/imageDownload";
import { useImageEditCapability } from "../../utils/imageEditCapability";
import {
  buildImageEditActionLabel,
  buildImageEditPrompt,
  buildImageEditVisibleText,
  setActiveImageEditSession,
  type ImageViewerCommentPin,
} from "../../utils/imageEditSession";
import { encodeCommandTag } from "../mainContent/chatInput/fileTagUtils";
import type { ImageViewerTabData } from "./types";

type ImageViewerTool = "none" | "annotate" | "comment" | "erase";

type Stroke = {
  tool: "annotate" | "erase";
  color: string;
  width: number;
  points: Array<{ x: number; y: number }>;
};

const ANNOTATE_COLORS = ["#ef4444", "#f59e0b", "#3b82f6", "#10b981", "#ffffff"];
const BRUSH_SIZES = [4, 8, 16, 28];
const RESIZE_RATIOS = ["1:1", "3:4", "4:3", "16:9", "9:16", "21:9"] as const;
const ZOOM_PRESETS = ["fit", "0.5", "1", "1.5", "2"] as const;

type ImageViewerPanelContentProps = {
  tabId: string;
  data: ImageViewerTabData;
  isActive: boolean;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onClose?: () => void;
};

export const ImageViewerPanelContent = memo(function ImageViewerPanelContent({
  tabId,
  data,
  isActive,
  isFullscreen = false,
  onToggleFullscreen,
  onClose,
}: ImageViewerPanelContentProps): React.JSX.Element {
  const { t } = useI18n();
  const capability = useImageEditCapability();

  const [zoomMode, setZoomMode] = useState<string>("fit");
  const [activeTool, setActiveTool] = useState<ImageViewerTool>("none");
  const [brushColor, setBrushColor] = useState<string>(ANNOTATE_COLORS[0]);
  const [brushSize, setBrushSize] = useState<number>(8);
  const [strokes, setStrokes] = useState<Stroke[]>([]);
  const [comments, setComments] = useState<ImageViewerCommentPin[]>([]);
  const [editingPinId, setEditingPinId] = useState<string | null>(null);
  const [resizeMenuOpen, setResizeMenuOpen] = useState(false);
  const [resizeTier, setResizeTier] = useState<string>("");
  const [copied, setCopied] = useState(false);
  const [applied, setApplied] = useState(false);
  const [refSet, setRefSet] = useState(false);
  const [inlinePrompt, setInlinePrompt] = useState("");
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number }>({
    w: 1024,
    h: 1024,
  });

  const imgRef = useRef<HTMLImageElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingStrokeRef = useRef<Stroke | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const appliedTimerRef = useRef<number | null>(null);
  const refTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current !== null) window.clearTimeout(copiedTimerRef.current);
      if (appliedTimerRef.current !== null) window.clearTimeout(appliedTimerRef.current);
      if (refTimerRef.current !== null) window.clearTimeout(refTimerRef.current);
    };
  }, []);

  // 切换图片时重置编辑状态
  useEffect(() => {
    setStrokes([]);
    setComments([]);
    setEditingPinId(null);
    setActiveTool("none");
    setResizeMenuOpen(false);
    setZoomMode("fit");
  }, [data.imageKey]);

  // 模型失去编辑能力时自动退出绘制/评论工具
  useEffect(() => {
    if (!capability.canAiEdit && activeTool !== "none") {
      setActiveTool("none");
      setResizeMenuOpen(false);
    }
  }, [capability.canAiEdit, activeTool]);

  // 同步当前激活的图像编辑会话，驱动 ChatInput 占位符切换为「描述修改内容」
  useEffect(() => {
    if (isActive) {
      setActiveImageEditSession({
        tabId,
        imageKey: data.imageKey,
        alt: data.alt,
        canAiEdit: capability.canAiEdit,
      });
    }
    return () => {
      setActiveImageEditSession(null);
    };
  }, [isActive, tabId, data.imageKey, data.alt, capability.canAiEdit]);

  const drawAllStrokes = useCallback(
    (
      ctx: CanvasRenderingContext2D,
      width: number,
      height: number,
      allStrokes: readonly Stroke[],
      clearBeforeDraw = true,
    ) => {
      if (clearBeforeDraw) {
        ctx.clearRect(0, 0, width, height);
      }
      for (const stroke of allStrokes) {
        if (stroke.points.length === 0) continue;
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.lineWidth = stroke.width;
        if (stroke.tool === "erase") {
          ctx.strokeStyle = "rgba(168, 85, 247, 0.55)";
          ctx.fillStyle = "rgba(168, 85, 247, 0.55)";
        } else {
          ctx.strokeStyle = stroke.color;
          ctx.fillStyle = stroke.color;
        }
        if (stroke.points.length === 1) {
          const p = stroke.points[0];
          ctx.beginPath();
          ctx.arc(p.x * width, p.y * height, stroke.width / 2, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.beginPath();
          ctx.moveTo(stroke.points[0].x * width, stroke.points[0].y * height);
          for (let i = 1; i < stroke.points.length; i += 1) {
            ctx.lineTo(stroke.points[i].x * width, stroke.points[i].y * height);
          }
          ctx.stroke();
        }
        ctx.restore();
      }
    },
    [],
  );

  useEffect(() => {
    const canvas = overlayCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    drawAllStrokes(ctx, canvas.width, canvas.height, strokes);
  }, [strokes, naturalSize, drawAllStrokes]);

  const getNormalizedPoint = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ): { x: number; y: number } => {
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (event.clientX - rect.left) / (rect.width || 1)));
    const y = Math.min(1, Math.max(0, (event.clientY - rect.top) / (rect.height || 1)));
    return { x, y };
  };

  const handleCanvasPointerDown = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ) => {
    if (!capability.canAiEdit) return;
    if (activeTool === "comment") {
      const pt = getNormalizedPoint(event);
      const nextIndex = comments.length + 1;
      const newPin: ImageViewerCommentPin = {
        id: `pin-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        index: nextIndex,
        x: pt.x,
        y: pt.y,
        text: "",
      };
      setComments((prev) => [...prev, newPin]);
      setEditingPinId(newPin.id);
      return;
    }
    if (activeTool !== "annotate" && activeTool !== "erase") return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const pt = getNormalizedPoint(event);
    const stroke: Stroke = {
      tool: activeTool,
      color: brushColor,
      width: activeTool === "erase" ? Math.max(14, brushSize * 2) : brushSize,
      points: [pt],
    };
    drawingStrokeRef.current = stroke;
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) {
      drawAllStrokes(ctx, canvas.width, canvas.height, [...strokes, stroke]);
    }
  };

  const handleCanvasPointerMove = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ) => {
    const stroke = drawingStrokeRef.current;
    if (!stroke) return;
    const pt = getNormalizedPoint(event);
    stroke.points.push(pt);
    const canvas = overlayCanvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas && ctx) {
      drawAllStrokes(ctx, canvas.width, canvas.height, [...strokes, stroke]);
    }
  };

  const handleCanvasPointerUp = (
    event: ReactPointerEvent<HTMLCanvasElement>,
  ) => {
    const stroke = drawingStrokeRef.current;
    if (!stroke) return;
    drawingStrokeRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setStrokes((prev) => [...prev, stroke]);
  };

  const resolveBaseImageDataUrl = useCallback(async (): Promise<string | null> => {
    if (data.src.startsWith("data:")) {
      return data.src;
    }
    if (data.path && window.snow?.resolveLibraryImage) {
      const resolved = await window.snow.resolveLibraryImage(data.path);
      if (resolved && resolved.startsWith("data:")) return resolved;
    }
    if (window.snow?.readImageSource) {
      const read = await window.snow.readImageSource(data.src);
      if (read && read.startsWith("data:")) return read;
    }
    // 兜底：若当前 DOM <img> 已完成解码且同源，尝试直接从 DOM img 读取
    const domImg = imgRef.current;
    if (domImg && domImg.complete && domImg.naturalWidth > 0) {
      try {
        const tmp = document.createElement("canvas");
        tmp.width = domImg.naturalWidth;
        tmp.height = domImg.naturalHeight;
        const tctx = tmp.getContext("2d");
        if (tctx) {
          tctx.drawImage(domImg, 0, 0);
          return tmp.toDataURL("image/png");
        }
      } catch {
        // tainted canvas ignored
      }
    }
    return null;
  }, [data.path, data.src]);

  const exportEditedDataUrl = useCallback(async (): Promise<string | null> => {
    const baseDataUrl = await resolveBaseImageDataUrl();
    const hasEdits = strokes.length > 0 || comments.length > 0;
    if (!hasEdits) {
      return baseDataUrl;
    }
    if (!baseDataUrl) {
      return null;
    }

    const loadImage = (src: string): Promise<HTMLImageElement> =>
      new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = src;
      });

    try {
      const sourceImg = await loadImage(baseDataUrl);
      if (typeof sourceImg.decode === "function") {
        await sourceImg.decode().catch(() => {});
      }
      const w = sourceImg.naturalWidth || naturalSize.w;
      const h = sourceImg.naturalHeight || naturalSize.h;
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return baseDataUrl;
      ctx.drawImage(sourceImg, 0, 0, w, h);
      drawAllStrokes(ctx, w, h, strokes, false);

      // 绘制评论编号点标记，方便模型对应位置
      for (const pin of comments) {
        const px = pin.x * w;
        const py = pin.y * h;
        const radius = Math.max(14, Math.round(Math.min(w, h) * 0.02));
        ctx.save();
        ctx.beginPath();
        ctx.arc(px, py, radius, 0, Math.PI * 2);
        ctx.fillStyle = "#2563eb";
        ctx.fill();
        ctx.lineWidth = Math.max(2, radius * 0.18);
        ctx.strokeStyle = "#ffffff";
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.font = `bold ${Math.round(radius * 1.05)}px sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(String(pin.index), px, py + 1);
        ctx.restore();
      }

      return canvas.toDataURL("image/png");
    } catch {
      return baseDataUrl;
    }
  }, [
    resolveBaseImageDataUrl,
    strokes,
    comments,
    naturalSize.w,
    naturalSize.h,
    drawAllStrokes,
  ]);

  const exportMaskDataUrl = useCallback((): string | null => {
    const eraseStrokes = strokes.filter((s) => s.tool === "erase");
    if (eraseStrokes.length === 0) return null;
    const w = naturalSize.w || 1024;
    const h = naturalSize.h || 1024;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    // OpenAI /images/edits mask 语义：不透明像素保留，透明像素（alpha=0）为待重绘擦除区域
    ctx.fillStyle = "#000000";
    ctx.fillRect(0, 0, w, h);
    ctx.globalCompositeOperation = "destination-out";
    for (const stroke of eraseStrokes) {
      if (stroke.points.length === 0) continue;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = stroke.width;
      ctx.strokeStyle = "rgba(0, 0, 0, 1)";
      ctx.fillStyle = "rgba(0, 0, 0, 1)";
      if (stroke.points.length === 1) {
        const p = stroke.points[0];
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, stroke.width / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(stroke.points[0].x * w, stroke.points[0].y * h);
        for (let i = 1; i < stroke.points.length; i += 1) {
          ctx.lineTo(stroke.points[i].x * w, stroke.points[i].y * h);
        }
        ctx.stroke();
      }
      ctx.restore();
    }
    return canvas.toDataURL("image/png");
  }, [strokes, naturalSize.w, naturalSize.h]);

  const sendEditToChat = useCallback(
    async (options: {
      removeBackground?: boolean;
      resizeRatio?: string;
      instruction?: string;
      attachForEdit?: boolean;
      autoSend?: boolean;
    }) => {
      if (!capability.canAiEdit) return;
      const dataUrl = await exportEditedDataUrl();
      if (!dataUrl) return;
      const hasAnnotations = strokes.some((s) => s.tool === "annotate");
      const hasEraseMask = strokes.some((s) => s.tool === "erase");
      const maskDataUrl = hasEraseMask ? exportMaskDataUrl() : null;
      const userInstruction = options.instruction?.trim() || "";
      const directivePrompt = buildImageEditPrompt({
        comments,
        hasAnnotations,
        hasEraseMask,
        hasMaskAttachment: Boolean(maskDataUrl),
        removeBackground: options.removeBackground,
        resizeRatio: options.resizeRatio,
        attachForEdit: options.attachForEdit || Boolean(userInstruction),
      });
      const actionLabel = buildImageEditActionLabel({
        comments,
        hasAnnotations,
        hasEraseMask,
        removeBackground: options.removeBackground,
        resizeRatio: options.resizeRatio,
        attachForEdit: options.attachForEdit,
      });
      const encodedDirective = directivePrompt
        ? encodeCommandTag({
            name: actionLabel,
            prompt: directivePrompt,
            charCount: directivePrompt.length,
            kind: "image-edit",
          })
        : "";
      const visibleText = buildImageEditVisibleText({
        comments,
        instruction: options.instruction,
      });
      const prefixText = [encodedDirective, visibleText]
        .filter(Boolean)
        .join(" ");
      const imagesToAttach = [
        {
          name: data.alt || "edited-image.png",
          dataUrl,
        },
        ...(maskDataUrl
          ? [
              {
                name: "mask.png",
                dataUrl: maskDataUrl,
              },
            ]
          : []),
      ];
      dispatchChatInputImages(
        imagesToAttach,
        prefixText ? { prefixText } : undefined,
      );
      const shouldAutoSend = (options.autoSend ?? true) && Boolean(prefixText.trim());
      if (shouldAutoSend) {
        window.setTimeout(() => {
          window.dispatchEvent(new CustomEvent(PLUGIN_SEND_INPUT_MESSAGE_EVENT));
        }, 60);
        setInlinePrompt("");
      }
      setApplied(true);
      if (appliedTimerRef.current !== null) {
        window.clearTimeout(appliedTimerRef.current);
      }
      appliedTimerRef.current = window.setTimeout(() => setApplied(false), 1800);
    },
    [
      capability.canAiEdit,
      exportEditedDataUrl,
      exportMaskDataUrl,
      strokes,
      comments,
      data.alt,
    ],
  );

  const handleCopy = async () => {
    const ok = await copyImageToClipboard({ src: data.src });
    if (!ok) return;
    setCopied(true);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => setCopied(false), 1500);
  };

  const handleUseAsReference = () => {
    if (!data.path || !capability.canEditWithDrawingModel) return;
    dispatchDrawingReference({
      path: data.path,
      mimeType: data.mimeType || "image/png",
      openPanel: true,
    });
    setRefSet(true);
    if (refTimerRef.current !== null) {
      window.clearTimeout(refTimerRef.current);
    }
    refTimerRef.current = window.setTimeout(() => setRefSet(false), 1500);
  };

  const stepZoom = (delta: number) => {
    const numeric = zoomMode === "fit" ? 1 : Number(zoomMode);
    const next = Math.min(2, Math.max(0.5, Math.round((numeric + delta) * 4) / 4));
    setZoomMode(String(next));
  };

  const hasEdits = strokes.length > 0 || comments.length > 0;
  const disabledReason = capability.reasonKey
    ? t(capability.reasonKey, {
        defaultValue:
          "当前模型不支持图像编辑，请在模型设置中开启图像生成能力或配置支持参考图的绘图模型",
      })
    : undefined;

  const zoomPercentLabel =
    zoomMode === "fit"
      ? t("rightPanel.imageViewer.fitWindow", { defaultValue: "适应窗口" })
      : `${Math.round(Number(zoomMode) * 100)}%`;

  const stageStyle = useMemo(() => {
    if (zoomMode === "fit") {
      return undefined;
    }
    const scale = Number(zoomMode);
    if (!Number.isFinite(scale) || scale <= 0) return undefined;
    return {
      width: `${Math.round(naturalSize.w * scale)}px`,
      height: `${Math.round(naturalSize.h * scale)}px`,
    };
  }, [zoomMode, naturalSize.w, naturalSize.h]);

  const toggleTool = (tool: ImageViewerTool) => {
    if (!capability.canAiEdit) return;
    setResizeMenuOpen(false);
    setActiveTool((prev) => (prev === tool ? "none" : tool));
  };

  const handleUndo = () => {
    if (strokes.length > 0) {
      setStrokes((prev) => prev.slice(0, -1));
    } else if (comments.length > 0) {
      setComments((prev) => prev.slice(0, -1));
    }
  };

  const handleClearEdits = () => {
    setStrokes([]);
    setComments([]);
    setEditingPinId(null);
  };

  return (
    <div
      className="snow-image-viewer"
      data-ai-edit-capable={capability.canAiEdit ? "true" : "false"}
    >
      {/* 顶部栏：复用 GPT Web 风格，匹配 Snow 面板栏 */}
      <header className="snow-image-viewer-header">
        <div className="snow-image-viewer-header-left">
          <span className="snow-image-viewer-title-chip">
            <ImageIcon size={14} aria-hidden="true" />
            <span>
              {t("rightPanel.imageViewer.title", { defaultValue: "图像" })}
            </span>
          </span>
          {!capability.canAiEdit ? (
            <span
              className="snow-image-viewer-capability-badge"
              title={disabledReason}
            >
              {t("rightPanel.imageViewer.previewOnlyBadge", {
                defaultValue: "仅预览 · 当前模型不支持图像编辑",
              })}
            </span>
          ) : null}
        </div>

        <div className="snow-image-viewer-header-actions">
          <div className="snow-image-viewer-zoom-group">
            <button
              type="button"
              className="snow-image-viewer-icon-btn"
              onClick={() => stepZoom(-0.25)}
              title={t("rightPanel.imageViewer.zoomOut", { defaultValue: "缩小" })}
              aria-label={t("rightPanel.imageViewer.zoomOut", {
                defaultValue: "缩小",
              })}
            >
              <Minus size={14} aria-hidden="true" />
            </button>
            <select
              className="snow-image-viewer-zoom-select"
              value={
                ZOOM_PRESETS.includes(zoomMode as (typeof ZOOM_PRESETS)[number])
                  ? zoomMode
                  : "custom"
              }
              onChange={(e) => {
                if (e.target.value !== "custom") {
                  setZoomMode(e.target.value);
                }
              }}
              aria-label={t("rightPanel.imageViewer.zoomLevel", {
                defaultValue: "缩放比例",
              })}
            >
              <option value="fit">
                {t("rightPanel.imageViewer.fitWindow", {
                  defaultValue: "适应窗口",
                })}
              </option>
              <option value="0.5">50%</option>
              <option value="1">100%</option>
              <option value="1.5">150%</option>
              <option value="2">200%</option>
              {!ZOOM_PRESETS.includes(
                zoomMode as (typeof ZOOM_PRESETS)[number],
              ) ? (
                <option value="custom">{zoomPercentLabel}</option>
              ) : null}
            </select>
            <button
              type="button"
              className="snow-image-viewer-icon-btn"
              onClick={() => stepZoom(0.25)}
              title={t("rightPanel.imageViewer.zoomIn", { defaultValue: "放大" })}
              aria-label={t("rightPanel.imageViewer.zoomIn", {
                defaultValue: "放大",
              })}
            >
              <Plus size={14} aria-hidden="true" />
            </button>
            {zoomMode !== "fit" ? (
              <button
                type="button"
                className="snow-image-viewer-icon-btn"
                onClick={() => setZoomMode("fit")}
                title={t("rightPanel.imageViewer.fitWindow", {
                  defaultValue: "适应窗口",
                })}
              >
                <Maximize2 size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>

          {data.path && capability.canEditWithDrawingModel ? (
            <button
              type="button"
              className="snow-image-viewer-action-btn"
              onClick={handleUseAsReference}
              title={t("nativeTools.imageGen.useAsReference", {
                defaultValue: "Use as ref",
              })}
            >
              {refSet ? (
                <Check size={14} aria-hidden="true" />
              ) : (
                <ImagePlus size={14} aria-hidden="true" />
              )}
              <span>
                {refSet
                  ? t("nativeTools.imageGen.refSet", { defaultValue: "Ref set" })
                  : t("nativeTools.imageGen.useAsReference", {
                      defaultValue: "Use as ref",
                    })}
              </span>
            </button>
          ) : null}

          <button
            type="button"
            className="snow-image-viewer-icon-btn"
            onClick={() => {
              downloadImageSrc(data.src).catch(() => {});
            }}
            title={t("toolCall.imagegen.download", { defaultValue: "下载" })}
            aria-label={t("toolCall.imagegen.download", { defaultValue: "下载" })}
          >
            <Download size={14} aria-hidden="true" />
          </button>

          <button
            type="button"
            className="snow-image-viewer-action-btn"
            onClick={() => void handleCopy()}
            title={t("toolCall.imagegen.copyImage", { defaultValue: "复制" })}
          >
            {copied ? (
              <Check size={14} aria-hidden="true" />
            ) : (
              <Copy size={14} aria-hidden="true" />
            )}
            <span>
              {copied
                ? t("toolCall.imagegen.imageCopied", { defaultValue: "已复制" })
                : t("rightPanel.imageViewer.copyOrShare", {
                    defaultValue: "复制",
                  })}
            </span>
          </button>

          {onToggleFullscreen ? (
            <button
              type="button"
              className={`snow-image-viewer-action-btn${isFullscreen ? " is-active" : ""}`}
              onClick={onToggleFullscreen}
              title={
                isFullscreen
                  ? t("rightPanel.imageViewer.exitFullscreen", {
                      defaultValue: "退出全屏视图",
                    })
                  : t("rightPanel.imageViewer.enterFullscreen", {
                      defaultValue: "进入完整视图",
                    })
              }
            >
              {isFullscreen ? (
                <Minimize2 size={14} aria-hidden="true" />
              ) : (
                <Maximize2 size={14} aria-hidden="true" />
              )}
              {isFullscreen ? (
                <span>
                  {t("rightPanel.imageViewer.exitFullscreen", {
                    defaultValue: "退出全屏视图",
                  })}
                </span>
              ) : null}
            </button>
          ) : null}

          {onClose ? (
            <button
              type="button"
              className="snow-image-viewer-icon-btn"
              onClick={onClose}
              title={t("rightPanel.imageViewer.closeViewer", {
                defaultValue: "关闭查看器",
              })}
              aria-label={t("rightPanel.imageViewer.closeViewer", {
                defaultValue: "关闭查看器",
              })}
            >
              <X size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>

      {/* 主画布区域 */}
      <div className="snow-image-viewer-stage">
        <div className="snow-image-viewer-scroll">
          <div
            className={`snow-image-viewer-canvas-wrap${zoomMode === "fit" ? " is-fit" : " is-zoomed"}`}
            style={stageStyle}
          >
          <img
            ref={imgRef}
            src={data.src}
            alt={data.alt || "Image"}
            className="snow-image-viewer-img"
            draggable={false}
            onLoad={(e) => {
              const el = e.currentTarget;
              if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
              }
            }}
          />
          <canvas
            ref={overlayCanvasRef}
            width={naturalSize.w}
            height={naturalSize.h}
            className={`snow-image-viewer-overlay-canvas${activeTool !== "none" ? ` is-tool-${activeTool}` : ""}`}
            onPointerDown={handleCanvasPointerDown}
            onPointerMove={handleCanvasPointerMove}
            onPointerUp={handleCanvasPointerUp}
          />

          {/* 区域评论锚点 */}
          {comments.map((pin) => {
            const isEditing = editingPinId === pin.id;
            return (
              <div
                key={pin.id}
                className="snow-image-viewer-pin-anchor"
                style={{
                  left: `${pin.x * 100}%`,
                  top: `${pin.y * 100}%`,
                }}
              >
                <button
                  type="button"
                  className={`snow-image-viewer-pin${isEditing ? " is-active" : ""}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setEditingPinId((prev) => (prev === pin.id ? null : pin.id));
                  }}
                  title={pin.text || `#${pin.index}`}
                >
                  {pin.index}
                </button>
                {isEditing ? (
                  <div
                    className="snow-image-viewer-pin-popover"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <input
                      type="text"
                      className="snow-image-viewer-pin-input"
                      value={pin.text}
                      placeholder={t("rightPanel.imageViewer.commentPlaceholder", {
                        defaultValue: "输入该区域的修改意见...",
                      })}
                      autoFocus
                      onChange={(e) => {
                        const val = e.target.value;
                        setComments((prev) =>
                          prev.map((item) =>
                            item.id === pin.id ? { ...item, text: val } : item,
                          ),
                        );
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          setEditingPinId(null);
                        } else if (e.key === "Escape") {
                          setEditingPinId(null);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="snow-image-viewer-pin-delete"
                      onClick={() => {
                        setComments((prev) =>
                          prev
                            .filter((item) => item.id !== pin.id)
                            .map((item, idx) => ({ ...item, index: idx + 1 })),
                        );
                        setEditingPinId(null);
                      }}
                      title={t("common.delete", { defaultValue: "删除" })}
                      aria-label={t("common.delete", { defaultValue: "删除" })}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="snow-image-viewer-pin-close"
                      onClick={() => setEditingPinId(null)}
                      aria-label={t("common.close", { defaultValue: "关闭" })}
                    >
                      <X size={12} aria-hidden="true" />
                    </button>
                  </div>
                ) : null}
              </div>
            );
          })}
          </div>
        </div>

        {/* 底部浮动工具栏（对应 GPT Web 「图像编辑工具」浮岛） */}
        <div className="snow-image-viewer-floating-dock">
          {/* 画笔 / 擦除二级参数条 */}
          {capability.canAiEdit &&
          (activeTool === "annotate" || activeTool === "erase") ? (
            <div className="snow-image-viewer-subbar">
              {activeTool === "annotate" ? (
                <div className="snow-image-viewer-color-row">
                  {ANNOTATE_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      className={`snow-image-viewer-color-dot${brushColor === color ? " is-selected" : ""}`}
                      style={{ backgroundColor: color }}
                      onClick={() => setBrushColor(color)}
                      aria-label={color}
                    />
                  ))}
                </div>
              ) : null}
              <div className="snow-image-viewer-size-row">
                {BRUSH_SIZES.map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    className={`snow-image-viewer-size-btn${brushSize === sz ? " is-selected" : ""}`}
                    onClick={() => setBrushSize(sz)}
                  >
                    {sz}px
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* 调整比例与分辨率弹出菜单 */}
          {capability.canAiEdit && resizeMenuOpen ? (
            <div className="snow-image-viewer-resize-menu">
              <div className="snow-image-viewer-resize-title">
                {t("rightPanel.imageViewer.chooseRatio", {
                  defaultValue: "选择目标比例并生成修改指令",
                })}
              </div>
              <div className="snow-image-viewer-size-row">
                {(
                  [
                    "",
                    "1K",
                    "2K",
                    "4K",
                    ...(capability.supports8K ? (["8K"] as const) : []),
                  ] as const
                ).map((tier) => (
                  <button
                    key={tier || "default"}
                    type="button"
                    className={`snow-image-viewer-size-btn${resizeTier === tier ? " is-selected" : ""}`}
                    onClick={() => setResizeTier(tier)}
                  >
                    {tier || "默认"}
                  </button>
                ))}
              </div>
              <div className="snow-image-viewer-resize-grid">
                {RESIZE_RATIOS.map((ratio) => {
                  const targetSize = resizeTier ? `${ratio}@${resizeTier}` : ratio;
                  return (
                    <button
                      key={ratio}
                      type="button"
                      className="snow-image-viewer-resize-item"
                      onClick={() => {
                        setResizeMenuOpen(false);
                        void sendEditToChat({
                          resizeRatio: targetSize,
                          autoSend: true,
                        });
                      }}
                    >
                      {targetSize}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          <div
            className="snow-image-viewer-toolbar"
            role="toolbar"
            aria-label={t("rightPanel.imageViewer.toolbarLabel", {
              defaultValue: "图像编辑工具",
            })}
          >
            <button
              type="button"
              className={`snow-image-viewer-tool-btn${activeTool === "annotate" ? " is-active" : ""}`}
              disabled={!capability.canAiEdit}
              title={
                disabledReason ??
                t("rightPanel.imageViewer.annotate", { defaultValue: "标注" })
              }
              onClick={() => toggleTool("annotate")}
            >
              <PenLine size={14} aria-hidden="true" />
              <span>
                {t("rightPanel.imageViewer.annotate", { defaultValue: "标注" })}
              </span>
            </button>

            <button
              type="button"
              className={`snow-image-viewer-tool-btn${activeTool === "comment" ? " is-active" : ""}`}
              disabled={!capability.canAiEdit}
              title={
                disabledReason ??
                t("rightPanel.imageViewer.addComment", {
                  defaultValue: "添加评论",
                })
              }
              onClick={() => toggleTool("comment")}
            >
              <MessageSquarePlus size={14} aria-hidden="true" />
              <span>
                {t("rightPanel.imageViewer.addComment", {
                  defaultValue: "添加评论",
                })}
              </span>
            </button>

            <button
              type="button"
              className="snow-image-viewer-tool-btn"
              disabled={!capability.supportsRemoveBackground}
              title={
                !capability.supportsRemoveBackground
                  ? disabledReason ??
                    t("rightPanel.imageViewer.noRemoveBgHint", {
                      defaultValue: "当前模型不支持移除背景",
                    })
                  : t("rightPanel.imageViewer.removeBackground", {
                      defaultValue: "移除背景",
                    })
              }
              onClick={() =>
                void sendEditToChat({
                  removeBackground: true,
                  autoSend: true,
                })
              }
            >
              <Layers size={14} aria-hidden="true" />
              <span>
                {t("rightPanel.imageViewer.removeBackground", {
                  defaultValue: "移除背景",
                })}
              </span>
            </button>

            <button
              type="button"
              className={`snow-image-viewer-tool-btn${activeTool === "erase" ? " is-active" : ""}`}
              disabled={!capability.canAiEdit}
              title={
                disabledReason ??
                t("rightPanel.imageViewer.erase", { defaultValue: "擦除" })
              }
              onClick={() => toggleTool("erase")}
            >
              <Eraser size={14} aria-hidden="true" />
              <span>
                {t("rightPanel.imageViewer.erase", { defaultValue: "擦除" })}
              </span>
            </button>

            <button
              type="button"
              className={`snow-image-viewer-tool-btn${resizeMenuOpen ? " is-active" : ""}`}
              disabled={!capability.canAiEdit}
              title={
                disabledReason ??
                t("rightPanel.imageViewer.resize", { defaultValue: "调整大小" })
              }
              onClick={() => {
                if (!capability.canAiEdit) return;
                setActiveTool("none");
                setResizeMenuOpen((prev) => !prev);
              }}
            >
              <Scaling size={14} aria-hidden="true" />
              <span>
                {t("rightPanel.imageViewer.resize", {
                  defaultValue: "调整大小",
                })}
              </span>
            </button>

            {hasEdits ? (
              <>
                <span className="snow-image-viewer-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="snow-image-viewer-tool-btn"
                  onClick={handleUndo}
                  title={t("rightPanel.imageViewer.undo", {
                    defaultValue: "撤销",
                  })}
                >
                  <RotateCcw size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="snow-image-viewer-tool-btn"
                  onClick={handleClearEdits}
                  title={t("rightPanel.imageViewer.clearEdits", {
                    defaultValue: "清除",
                  })}
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="snow-image-viewer-apply-btn"
                  disabled={!capability.canAiEdit}
                  onClick={() =>
                    void sendEditToChat({
                      autoSend: true,
                    })
                  }
                >
                  {applied ? (
                    <Check size={14} aria-hidden="true" />
                  ) : (
                    <Send size={14} aria-hidden="true" />
                  )}
                  <span>
                    {applied
                      ? t("rightPanel.imageViewer.appliedToChat", {
                          defaultValue: "已填入对话",
                        })
                      : t("rightPanel.imageViewer.applyToChat", {
                          defaultValue: "应用修改",
                        })}
                  </span>
                </button>
              </>
            ) : capability.canAiEdit ? (
              <>
                <span className="snow-image-viewer-divider" aria-hidden="true" />
                <button
                  type="button"
                  className="snow-image-viewer-apply-btn snow-image-viewer-apply-btn--ghost"
                  onClick={() =>
                    void sendEditToChat({
                      attachForEdit: true,
                      autoSend: false,
                    })
                  }
                  title={t("rightPanel.imageViewer.attachToChatHint", {
                    defaultValue: "将图片带入对话输入框并描述修改",
                  })}
                >
                  <Sparkles size={14} aria-hidden="true" />
                  <span>
                    {applied
                      ? t("rightPanel.imageViewer.appliedToChat", {
                          defaultValue: "已填入对话",
                        })
                      : t("rightPanel.imageViewer.describeEdit", {
                          defaultValue: "带入对话修改",
                        })}
                  </span>
                </button>
              </>
            ) : null}
          </div>

          {isFullscreen && capability.canAiEdit ? (
            <form
              className="snow-image-viewer-inline-composer"
              onSubmit={(e) => {
                e.preventDefault();
                if (!inlinePrompt.trim() && !hasEdits) return;
                void sendEditToChat({
                  instruction: inlinePrompt,
                  autoSend: true,
                });
              }}
            >
              <button
                type="button"
                className="snow-image-viewer-inline-attach"
                onClick={() =>
                  void sendEditToChat({
                    attachForEdit: true,
                    autoSend: false,
                  })
                }
                title={t("rightPanel.imageViewer.attachToChatHint", {
                  defaultValue: "将图片带入对话输入框并描述修改",
                })}
              >
                <Plus size={15} aria-hidden="true" />
              </button>
              <input
                type="text"
                className="snow-image-viewer-inline-input"
                value={inlinePrompt}
                onChange={(e) => setInlinePrompt(e.target.value)}
                placeholder={t("rightPanel.imageViewer.chatPlaceholder", {
                  defaultValue: "描述修改内容",
                })}
              />
              <button
                type="submit"
                className="snow-image-viewer-inline-send"
                disabled={!inlinePrompt.trim() && !hasEdits}
                title={t("rightPanel.imageViewer.sendEdit", {
                  defaultValue: "发送修改",
                })}
                aria-label={t("rightPanel.imageViewer.sendEdit", {
                  defaultValue: "发送修改",
                })}
              >
                <Send size={14} aria-hidden="true" />
              </button>
            </form>
          ) : null}
        </div>
      </div>
    </div>
  );
});
