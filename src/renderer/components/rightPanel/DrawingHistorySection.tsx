import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileDown,
  FileText,
  GalleryHorizontal,
  Image as ImageIcon,
  Images,
  LayoutGrid,
  PanelsTopLeft,
  Pencil,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
} from "lucide-react";
import { drawingText } from "./drawingWorkbenchText";
import { useI18n } from "../../i18n";
import { useImageEditCapability } from "../../utils/imageEditCapability";
import { ModelBrandIcon } from "../common/ModelBrandIcon";
import { rightPanelEvents } from "./rightPanelEvents";
import {
  formatImageAspectRatio,
  type DrawingGalleryItem,
  type DrawingLibraryRecord,
} from "./drawingTypes";

/** 历史区使用的图库记录（与工作台图库列表同构）。 */
export type DrawingHistoryRecord = DrawingLibraryRecord;

// LibraryImage 会把非图库路径当成本地上传文件，历史区只接受图库中的图片。
function isHistoryImage(record: DrawingHistoryRecord): boolean {
  const { relativePath, mimeType } = record;
  return (
    (!("mediaKind" in record) || (record.mediaKind ?? "image") === "image") &&
    /^image\/[a-z0-9.+-]+$/i.test(mimeType) &&
    typeof relativePath === "string" &&
    relativePath.startsWith("image/") &&
    !/[\\:?#%\s]/.test(relativePath) &&
    !relativePath
      .split("/")
      .some((part) => !part || part === "." || part === "..")
  );
}

const HISTORY_VIEW_KEY = "snow:drawing-history-view:v1";
const HISTORY_VIEWS = [
  ["carousel", GalleryHorizontal],
  ["grid", LayoutGrid],
  ["combined", PanelsTopLeft],
] as const;
type HistoryView = (typeof HISTORY_VIEWS)[number][0];

function readHistoryView(): HistoryView {
  try {
    const saved = localStorage.getItem(HISTORY_VIEW_KEY);
    return HISTORY_VIEWS.find(([mode]) => mode === saved)?.[0] ?? "combined";
  } catch {
    return "combined";
  }
}

export type DrawingHistorySectionProps = {
  readRun: (
    imageId: string,
    action: "view" | "restore" | "export",
  ) => Promise<void>;
  historyCollapsed: boolean;
  setHistoryCollapsed: (fn: (prev: boolean) => boolean) => void;
  library: DrawingLibraryRecord[];
  filteredLibrary: DrawingLibraryRecord[];
  /** 当前工作台的参考图权限，与查看器的全局 AI 编辑能力无关。 */
  canUseAsReference: boolean;
  historyQuery: string;
  setHistoryQuery: (query: string) => void;
  loadLibrary: () => Promise<void>;
  /** 以该图作为参考图重生成：只需路径 / MIME / 提示词。 */
  handleUseAsReference: (
    record: Pick<DrawingLibraryRecord, "relativePath" | "mimeType" | "prompt">,
  ) => void;
  /** 请求删除：调用方仅需要 id 与路径（弹窗据此渲染缩略图）。 */
  handleDelete: (
    record: Pick<DrawingLibraryRecord, "id" | "relativePath">,
  ) => void;
  /** 复制该图到系统剪贴板；返回是否成功（用于按钮「已复制」反馈）。 */
  onCopyImage: (
    record: Pick<DrawingLibraryRecord, "relativePath">,
  ) => Promise<boolean>;
  deleteTarget: Pick<DrawingLibraryRecord, "id" | "relativePath"> | null;
  setDeleteTarget: (
    target: Pick<DrawingLibraryRecord, "id" | "relativePath"> | null,
  ) => void;
  confirmDelete: (
    record: Pick<DrawingLibraryRecord, "id" | "relativePath">,
  ) => Promise<void>;
  openLightbox: (items: DrawingGalleryItem[], index: number) => void;
  proxyForLibraryPath: (relativePath: string) => string;
  formatTime: (iso: string) => string;
  renderLibraryImage: (props: {
    path?: string;
    src?: string;
    alt: string;
    title?: string;
    className?: string;
    loading?: "lazy" | "eager";
    onClick?: () => void;
  }) => ReactNode;
};

export const DrawingHistorySection = memo(function DrawingHistorySection({
  readRun,
  historyCollapsed,
  setHistoryCollapsed,
  library: sourceLibrary,
  filteredLibrary: searchResults,
  canUseAsReference,
  historyQuery,
  setHistoryQuery,
  loadLibrary,
  handleUseAsReference,
  handleDelete,
  onCopyImage,
  deleteTarget,
  setDeleteTarget,
  confirmDelete,
  openLightbox,
  proxyForLibraryPath,
  formatTime,
  renderLibraryImage,
}: DrawingHistorySectionProps): React.JSX.Element {
  const { t, locale } = useI18n();
  const capability = useImageEditCapability();
  const library = useMemo(
    () => sourceLibrary.filter(isHistoryImage),
    [sourceLibrary],
  );
  const filteredLibrary = useMemo(
    () =>
      searchResults === sourceLibrary
        ? library
        : searchResults.filter(isHistoryImage),
    [searchResults, sourceLibrary, library],
  );
  const deleteRecord =
    deleteTarget &&
    library.find(
      (item) =>
        item.id === deleteTarget.id &&
        item.relativePath === deleteTarget.relativePath,
    );
  const PAGE_SIZE = 12;
  const [view, setView] = useState(readHistoryView);
  const selectView = (mode: HistoryView) => {
    setView(mode);
    try {
      localStorage.setItem(HISTORY_VIEW_KEY, mode);
    } catch {
      // 存储不可用时，本次切换仍然有效。
    }
  };
  const [stageIndex, setStageIndex] = useState(0);

  const totalPages = Math.max(1, Math.ceil(filteredLibrary.length / PAGE_SIZE));
  const safeStageIndex =
    filteredLibrary.length > 0
      ? ((stageIndex % filteredLibrary.length) + filteredLibrary.length) %
        filteredLibrary.length
      : 0;

  // 轮播、翻页和网格预览共用图片下标，切换视图时不重置浏览位置。
  const safePage = Math.floor(safeStageIndex / PAGE_SIZE) + 1;

  useEffect(() => {
    setStageIndex(0);
  }, [historyQuery]);

  const stepStage = (delta: number) => {
    if (filteredLibrary.length <= 1) return;
    setStageIndex(
      (prev) =>
        (((prev + delta) % filteredLibrary.length) + filteredLibrary.length) %
        filteredLibrary.length,
    );
  };

  const pagedLibrary = useMemo(() => {
    const start = (safePage - 1) * PAGE_SIZE;
    return filteredLibrary.slice(start, start + PAGE_SIZE);
  }, [filteredLibrary, safePage]);

  const allLightboxItems = useMemo(
    () =>
      filteredLibrary.map((item) => ({
        key: item.id,
        src: proxyForLibraryPath(item.relativePath),
        record: item,
      })),
    [filteredLibrary, proxyForLibraryPath],
  );

  const openGridImage = (index: number) => {
    setStageIndex(index);
    openLightbox(allLightboxItems, index);
  };

  /** 最近一次复制成功的图片 id（1.5s 后还原图标）。 */
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopyImage = (record: DrawingHistoryRecord): void => {
    void (async () => {
      const ok = await onCopyImage(record);
      if (!ok) {
        return;
      }
      setCopiedId(record.id);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
    })();
  };

  const handleCardPointerMove = (
    event: React.MouseEvent<HTMLDivElement>,
  ): void => {
    const el = event.currentTarget;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const px = (event.clientX - rect.left) / rect.width;
    const py = (event.clientY - rect.top) / rect.height;
    const rx = (0.5 - py) * 9;
    const ry = (px - 0.5) * 9;
    el.style.setProperty("--mx", `${(px * 100).toFixed(1)}%`);
    el.style.setProperty("--my", `${(py * 100).toFixed(1)}%`);
    el.style.setProperty("--rx", `${rx.toFixed(2)}deg`);
    el.style.setProperty("--ry", `${ry.toFixed(2)}deg`);
  };

  const handleCardPointerLeave = (
    event: React.MouseEvent<HTMLDivElement>,
  ): void => {
    const el = event.currentTarget;
    el.style.setProperty("--mx", "50%");
    el.style.setProperty("--my", "50%");
    el.style.setProperty("--rx", "0deg");
    el.style.setProperty("--ry", "0deg");
  };

  const viewerLabel = capability.canAiEdit
    ? t("rightPanel.imageViewer.editAction", { defaultValue: "编辑" })
    : t("rightPanel.imageViewer.previewAction", { defaultValue: "查看" });
  const referenceLabel = canUseAsReference
    ? t("toolCall.imagegen.refEditTitle", {
        defaultValue: "Regenerate using this image",
      })
    : t("rightPanel.aiDrawing.modelUnsupportedRef");

  const renderImageActions = (record: DrawingHistoryRecord, stage: boolean) => {
    const className = stage
      ? "ai-drawing-stage-pill-btn"
      : "ai-drawing-img-action";
    const size = stage ? 12 : 13;
    return (
      <>
        <button
          type="button"
          className={className}
          title={viewerLabel}
          aria-label={viewerLabel}
          onClick={() => {
            rightPanelEvents.emit("open-image-viewer", {
              imageKey: record.relativePath,
              src: proxyForLibraryPath(record.relativePath),
              title: t("rightPanel.imageViewer.title", {
                defaultValue: "图像",
              }),
              path: record.relativePath,
              mimeType: record.mimeType,
              prompt: record.prompt,
            });
          }}
        >
          <Pencil size={size} strokeWidth={1.8} />
          {stage && <span>{viewerLabel}</span>}
        </button>
        <button
          type="button"
          className={className}
          title={referenceLabel}
          aria-label={referenceLabel}
          disabled={!canUseAsReference}
          onClick={() => handleUseAsReference(record)}
        >
          <Sparkles size={size} strokeWidth={1.8} />
          {stage && (
            <span>
              {t("toolCall.imagegen.refEdit", { defaultValue: "参考图" })}
            </span>
          )}
        </button>
      </>
    );
  };

  // 恢复只写回可编辑草稿；由用户核对后从工作台重跑，不绕过版本与输入检查。
  const renderWorkflow = (record: DrawingHistoryRecord, stage: boolean) => {
    const { profileLabel, profileRevision, hasWorkflowSnapshot } = record;
    if (
      !hasWorkflowSnapshot &&
      profileRevision == null &&
      !record.snapshotId &&
      record.provider?.toLowerCase() !== "comfyui"
    )
      return null;

    const version =
      profileLabel && profileRevision != null
        ? `${profileLabel} v${profileRevision}`
        : undefined;
    const restore = drawingText(locale, "restoreDraft");
    const view = drawingText(locale, "originalRun");
    const exportLabel = drawingText(locale, "exportWorkflow");
    return (
      <div
        className="drawing-run-actions"
        title={version}
        style={{ position: "static", width: "100%", overflowWrap: "anywhere" }}
        onClick={(event) => event.stopPropagation()}
      >
        {version && (
          <span
            style={{
              display: "flex",
              maxWidth: "100%",
              boxSizing: "border-box",
              gap: 4,
              padding: "2px 5px",
              borderRadius: 4,
              background: "rgba(0, 0, 0, 0.75)",
              color: "white",
              fontSize: 11,
              whiteSpace: "nowrap",
            }}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
              {profileLabel}
            </span>
            <span>v{profileRevision}</span>
          </span>
        )}
        {hasWorkflowSnapshot === false ? (
          <small title={drawingText(locale, "noSnapshot")}>
            {drawingText(locale, "imageOnly")}
          </small>
        ) : (
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: 2,
              justifyContent: "center",
            }}
          >
            <button
              type="button"
              title={restore}
              aria-label={restore}
              onClick={() => void readRun(record.id, "restore")}
            >
              {stage ? <RotateCcw size={14} aria-hidden="true" /> : restore}
            </button>
            <button
              type="button"
              title={view}
              aria-label={view}
              onClick={() => void readRun(record.id, "view")}
            >
              {stage ? <FileText size={14} aria-hidden="true" /> : view}
            </button>
            <button
              type="button"
              title={exportLabel}
              aria-label={exportLabel}
              onClick={() => void readRun(record.id, "export")}
            >
              <FileDown size={14} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {/* 图库历史（存储） */}
      <div
        className={`ai-drawing-section ai-drawing-history${
          historyCollapsed ? " collapsed" : ""
        }`}
        title={
          canUseAsReference
            ? t("rightPanel.aiDrawing.libraryDragHint")
            : undefined
        }
      >
        <div className="ai-drawing-result-header">
          <span className="ai-drawing-result-title">
            <button
              type="button"
              className="ai-drawing-history-collapse"
              title={
                historyCollapsed
                  ? t("rightPanel.aiDrawing.expand")
                  : t("rightPanel.aiDrawing.collapse")
              }
              aria-expanded={!historyCollapsed}
              onClick={() => setHistoryCollapsed((collapsed) => !collapsed)}
            >
              <ChevronDown size={13} strokeWidth={1.8} />
            </button>
            <Images size={13} strokeWidth={1.8} />
            <span>{t("rightPanel.aiDrawing.history")}</span>
            {library.length > 0 && (
              <span className="ai-drawing-history-count">
                {historyQuery.trim()
                  ? `${filteredLibrary.length} / ${library.length}`
                  : library.length}
              </span>
            )}
          </span>
          <div className="ai-drawing-history-tools">
            {!historyCollapsed && library.length > 0 && (
              <>
                <input
                  type="text"
                  className="ai-drawing-history-search"
                  value={historyQuery}
                  placeholder={t("rightPanel.aiDrawing.searchHistory")}
                  onChange={(event) => setHistoryQuery(event.target.value)}
                />
                <div
                  className="ai-drawing-history-views"
                  role="group"
                  aria-label={drawingText(locale, "historyView")}
                >
                  {HISTORY_VIEWS.map(([mode, Icon]) => {
                    const label = drawingText(locale, mode);
                    return (
                      <button
                        key={mode}
                        type="button"
                        title={label}
                        aria-label={label}
                        aria-pressed={view === mode}
                        onClick={() => selectView(mode)}
                      >
                        <Icon size={14} aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </>
            )}
            <button
              type="button"
              className="ai-drawing-refresh-btn"
              title={t("rightPanel.aiDrawing.refresh")}
              onClick={() => void loadLibrary()}
            >
              <RefreshCw size={13} strokeWidth={1.8} />
            </button>
          </div>
        </div>

        {historyCollapsed ? null : library.length === 0 ? (
          <div className="ai-drawing-status ai-drawing-status-empty">
            <Images size={18} strokeWidth={1.8} />
            <span>{t("rightPanel.aiDrawing.historyEmpty")}</span>
          </div>
        ) : filteredLibrary.length === 0 ? (
          <div className="ai-drawing-status ai-drawing-status-empty">
            <Images size={18} strokeWidth={1.8} />
            <span>{t("rightPanel.aiDrawing.historyNoMatch")}</span>
          </div>
        ) : (
          <>
            <div className="ai-drawing-ambient-fx" aria-hidden="true">
              <span className="ai-drawing-aurora-blob ai-drawing-aurora-blob--a" />
              <span className="ai-drawing-aurora-blob ai-drawing-aurora-blob--b" />
              {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].map(
                (i) => (
                  <span
                    key={i}
                    className={`ai-drawing-particle ai-drawing-particle--${i}`}
                  />
                ),
              )}
            </div>

            {/* 3D 聚光灯轮播舞台 */}
            {view !== "grid" ? (
              <div className="ai-drawing-stage-carousel">
                <div className="ai-drawing-stage-beam" aria-hidden="true" />
                <div className="ai-drawing-stage-floor" aria-hidden="true" />
                {filteredLibrary.length > 1 ? (
                  <>
                    <button
                      type="button"
                      className="ai-drawing-stage-nav ai-drawing-stage-nav--prev"
                      onClick={() => stepStage(-1)}
                      aria-label={t("toolCall.imagegen.prev", {
                        defaultValue: "Previous",
                      })}
                    >
                      <ChevronLeft size={18} strokeWidth={1.9} />
                    </button>
                    <button
                      type="button"
                      className="ai-drawing-stage-nav ai-drawing-stage-nav--next"
                      onClick={() => stepStage(1)}
                      aria-label={t("toolCall.imagegen.next", {
                        defaultValue: "Next",
                      })}
                    >
                      <ChevronRight size={18} strokeWidth={1.9} />
                    </button>
                  </>
                ) : null}

                <div
                  className="ai-drawing-stage-track"
                  onDragStart={(event) => event.preventDefault()}
                >
                  {filteredLibrary.map((record, idx) => {
                    const total = filteredLibrary.length;
                    let offset = idx - safeStageIndex;
                    if (total > 2) {
                      if (offset > total / 2) offset -= total;
                      if (offset < -total / 2) offset += total;
                    }
                    if (Math.abs(offset) > 2) return null;
                    const isCenter = offset === 0;
                    const ratio = formatImageAspectRatio(
                      record.width,
                      record.height,
                    );
                    const size =
                      record.width && record.height
                        ? `${record.width}×${record.height}`
                        : null;
                    return (
                      <div
                        key={record.id}
                        className={`ai-drawing-stage-card${isCenter ? " is-center" : ""}`}
                        data-offset={offset}
                        onMouseMove={
                          isCenter ? handleCardPointerMove : undefined
                        }
                        onMouseLeave={
                          isCenter ? handleCardPointerLeave : undefined
                        }
                        onClick={() => {
                          if (isCenter) {
                            openLightbox(allLightboxItems, idx);
                          } else {
                            setStageIndex(idx);
                          }
                        }}
                      >
                        <div className="ai-drawing-stage-card-inner">
                          {renderLibraryImage({
                            path: record.relativePath,
                            alt: record.prompt || record.relativePath,
                            loading: "eager",
                          })}
                          {isCenter ? (
                            <div
                              className="ai-drawing-stage-overlay"
                              style={{ overflowY: "auto" }}
                            >
                              <div className="ai-drawing-stage-overlay-top">
                                {record.model ? (
                                  <span className="tool-call-imagegen-model-chip">
                                    <ModelBrandIcon
                                      model={record.model}
                                      size={12}
                                    />
                                    <span className="tool-call-imagegen-model-name">
                                      {record.model}
                                    </span>
                                  </span>
                                ) : null}
                                {size ? (
                                  <span className="tool-call-imagegen-param-chip">
                                    {size}
                                  </span>
                                ) : null}
                                {ratio ? (
                                  <span className="tool-call-imagegen-param-chip">
                                    {ratio}
                                  </span>
                                ) : null}
                              </div>
                              <div
                                className="ai-drawing-stage-overlay-bottom"
                                onClick={(event) => event.stopPropagation()}
                              >
                                {renderWorkflow(record, true)}
                                {renderImageActions(record, true)}
                              </div>
                            </div>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {view !== "carousel" ? (
              <div className="ai-drawing-library-grid">
                {pagedLibrary.map((record, pageIdx) => {
                  const globalIndex = (safePage - 1) * PAGE_SIZE + pageIdx;
                  const aspectRatio = formatImageAspectRatio(
                    record.width,
                    record.height,
                  );
                  const sizeText =
                    record.width && record.height
                      ? `${record.width}×${record.height}`
                      : null;
                  return (
                    <div
                      className="ai-drawing-library-item"
                      key={record.id}
                      style={{
                        animationDelay: `${Math.min(pageIdx, 11) * 28}ms`,
                      }}
                      onMouseMove={handleCardPointerMove}
                      onMouseLeave={handleCardPointerLeave}
                      draggable={canUseAsReference}
                      onDragStart={(event) => {
                        if (
                          !canUseAsReference ||
                          (event.target as Element).closest("button")
                        ) {
                          event.preventDefault();
                          return;
                        }
                        event.dataTransfer.setData(
                          "application/json",
                          JSON.stringify({
                            type: "library-image",
                            path: record.relativePath,
                            mimeType: record.mimeType,
                            name:
                              record.relativePath.split("/").pop() ??
                              record.relativePath,
                          }),
                        );
                        event.dataTransfer.effectAllowed = "copy";
                      }}
                    >
                      <div className="ai-drawing-library-thumb-wrap">
                        {renderLibraryImage({
                          path: record.relativePath,
                          alt: record.prompt || record.relativePath,
                          title: `${record.prompt || record.relativePath}\n${formatTime(
                            record.createdAt,
                          )}`,
                          loading: "lazy",
                          onClick: () => openGridImage(globalIndex),
                        })}
                        <div
                          className="ai-drawing-library-actions"
                          style={{ pointerEvents: "none" }}
                        >
                          <div
                            style={{
                              display: "grid",
                              gridTemplateColumns:
                                "repeat(auto-fit, minmax(22px, 1fr))",
                              width: "100%",
                              maxWidth: 128,
                              justifyItems: "center",
                              gap: 2,
                              pointerEvents: "auto",
                            }}
                            onClick={(event) => event.stopPropagation()}
                          >
                            {renderImageActions(record, false)}
                            <button
                              type="button"
                              className="ai-drawing-img-action"
                              title={t("toolCall.imagegen.zoom", {
                                defaultValue: "Zoom image",
                              })}
                              onClick={() => openGridImage(globalIndex)}
                            >
                              <ImageIcon size={13} strokeWidth={1.8} />
                            </button>
                            <button
                              type="button"
                              className="ai-drawing-img-action"
                              title={t("toolCall.imagegen.copyImageHint")}
                              aria-label={t("toolCall.imagegen.copyImage")}
                              onClick={() => handleCopyImage(record)}
                            >
                              {copiedId === record.id ? (
                                <Check size={13} strokeWidth={1.8} />
                              ) : (
                                <Copy size={13} strokeWidth={1.8} />
                              )}
                            </button>
                            <button
                              type="button"
                              className="ai-drawing-img-action ai-drawing-delete-btn"
                              title={t("rightPanel.aiDrawing.delete")}
                              onClick={() => handleDelete(record)}
                            >
                              <Trash2 size={13} strokeWidth={1.8} />
                            </button>
                          </div>
                        </div>
                      </div>
                      <div className="ai-drawing-library-meta">
                        {record.model ? (
                          <span
                            className="ai-drawing-library-model"
                            title={record.model}
                          >
                            <ModelBrandIcon model={record.model} size={12} />
                            <span className="ai-drawing-library-model-name">
                              {record.model}
                            </span>
                          </span>
                        ) : (
                          <span className="ai-drawing-library-model">
                            <ImageIcon size={11} aria-hidden="true" />
                            <span className="ai-drawing-library-model-name">
                              {formatTime(record.createdAt)}
                            </span>
                          </span>
                        )}
                        {sizeText || aspectRatio ? (
                          <div className="ai-drawing-library-specs">
                            {sizeText ? (
                              <span className="ai-drawing-library-spec-pill">
                                {sizeText}
                              </span>
                            ) : null}
                            {aspectRatio ? (
                              <span className="ai-drawing-library-spec-pill">
                                {aspectRatio}
                              </span>
                            ) : null}
                          </div>
                        ) : null}
                        {renderWorkflow(record, false)}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
            {view !== "carousel" && totalPages > 1 ? (
              <div className="ai-drawing-pagination">
                <button
                  type="button"
                  className="ai-drawing-page-btn"
                  disabled={safePage <= 1}
                  onClick={() => setStageIndex((safePage - 2) * PAGE_SIZE)}
                  aria-label={t("toolCall.imagegen.prev", {
                    defaultValue: "Previous",
                  })}
                >
                  <ChevronLeft size={13} strokeWidth={1.8} />
                </button>
                <span className="ai-drawing-page-info">
                  {safePage} / {totalPages}
                </span>
                <button
                  type="button"
                  className="ai-drawing-page-btn"
                  disabled={safePage >= totalPages}
                  onClick={() => setStageIndex(safePage * PAGE_SIZE)}
                  aria-label={t("toolCall.imagegen.next", {
                    defaultValue: "Next",
                  })}
                >
                  <ChevronRight size={13} strokeWidth={1.8} />
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>

      {/* 删除确认弹窗：portal 到 body，避免被面板层级/containment 捕获 */}
      {deleteRecord &&
        createPortal(
          <div
            className="ai-drawing-delete-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t("rightPanel.aiDrawing.deleteDialogTitle")}
            onClick={() => setDeleteTarget(null)}
          >
            <div
              className="ai-drawing-delete-dialog-body"
              onClick={(event) => event.stopPropagation()}
            >
              {renderLibraryImage({
                path: deleteRecord.relativePath,
                alt: t("rightPanel.aiDrawing.deleteDialogTitle"),
                className: "ai-drawing-delete-thumb",
              })}
              <p className="ai-drawing-delete-text">
                {t("rightPanel.aiDrawing.deleteDialogBody")}
              </p>
              <div className="ai-drawing-delete-actions">
                <button
                  type="button"
                  className="ai-drawing-delete-cancel"
                  onClick={() => setDeleteTarget(null)}
                >
                  {t("rightPanel.aiDrawing.deleteDialogCancel")}
                </button>
                <button
                  type="button"
                  className="ai-drawing-delete-ok"
                  onClick={() => void confirmDelete(deleteRecord)}
                >
                  {t("rightPanel.aiDrawing.deleteDialogConfirm")}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
});
