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
  Image as ImageIcon,
  Images,
  Pencil,
  RefreshCw,
  Sparkles,
  Trash2,
} from "lucide-react";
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

export type DrawingHistorySectionProps = {
  historyCollapsed: boolean;
  setHistoryCollapsed: (fn: (prev: boolean) => boolean) => void;
  library: DrawingLibraryRecord[];
  filteredLibrary: DrawingLibraryRecord[];
  visibleLibrary: DrawingLibraryRecord[];
  historyQuery: string;
  setHistoryQuery: (query: string) => void;
  loadLibrary: () => Promise<void>;
  hasMoreLibrary: boolean;
  handleLoadMore: () => void;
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
  historyCollapsed,
  setHistoryCollapsed,
  library,
  filteredLibrary,
  visibleLibrary,
  historyQuery,
  setHistoryQuery,
  loadLibrary,
  hasMoreLibrary,
  handleLoadMore,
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
  const { t } = useI18n();
  const capability = useImageEditCapability();
  const PAGE_SIZE = 12;
  const [page, setPage] = useState(1);
  const [stageIndex, setStageIndex] = useState(0);

  const totalPages = Math.max(1, Math.ceil(filteredLibrary.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const safeStageIndex =
    filteredLibrary.length > 0
      ? ((stageIndex % filteredLibrary.length) + filteredLibrary.length) %
        filteredLibrary.length
      : 0;

  useEffect(() => {
    setPage(1);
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
  void visibleLibrary;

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

  return (
    <>
      {/* 图库历史（存储） */}
      <div
        className={`ai-drawing-section ai-drawing-history${
          historyCollapsed ? " collapsed" : ""
        }`}
        title={t("rightPanel.aiDrawing.libraryDragHint")}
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
              <input
                type="text"
                className="ai-drawing-history-search"
                value={historyQuery}
                placeholder={t("rightPanel.aiDrawing.searchHistory")}
                onChange={(event) => setHistoryQuery(event.target.value)}
              />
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
            {filteredLibrary.length > 0 ? (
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

                <div className="ai-drawing-stage-track">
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
                            <div className="ai-drawing-stage-overlay">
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
                              <div className="ai-drawing-stage-overlay-bottom">
                                <button
                                  type="button"
                                  className="ai-drawing-stage-pill-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    rightPanelEvents.emit("open-image-viewer", {
                                      imageKey: record.relativePath,
                                      src: proxyForLibraryPath(
                                        record.relativePath,
                                      ),
                                      title: t("rightPanel.imageViewer.title", {
                                        defaultValue: "图像",
                                      }),
                                      path: record.relativePath,
                                      mimeType: record.mimeType,
                                      prompt: record.prompt,
                                    });
                                  }}
                                >
                                  <Pencil size={12} strokeWidth={1.8} />
                                  <span>
                                    {capability.canAiEdit
                                      ? t("rightPanel.imageViewer.editAction", {
                                          defaultValue: "编辑",
                                        })
                                      : t(
                                          "rightPanel.imageViewer.previewAction",
                                          { defaultValue: "查看" },
                                        )}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="ai-drawing-stage-pill-btn"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleUseAsReference(record);
                                  }}
                                >
                                  <Sparkles size={12} strokeWidth={1.8} />
                                  <span>
                                    {t("toolCall.imagegen.refEdit", {
                                      defaultValue: "参考图",
                                    })}
                                  </span>
                                </button>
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
                    draggable
                    onDragStart={(event) => {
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
                        onClick: () =>
                          openLightbox(allLightboxItems, globalIndex),
                      })}
                      <div className="ai-drawing-library-actions">
                        <button
                          type="button"
                          className="ai-drawing-img-action"
                          title={
                            capability.canAiEdit
                              ? t("rightPanel.imageViewer.editAction", {
                                  defaultValue: "编辑",
                                })
                              : t("rightPanel.imageViewer.previewAction", {
                                  defaultValue: "在面板中查看",
                                })
                          }
                          onClick={(e) => {
                            e.stopPropagation();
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
                          <Pencil size={13} strokeWidth={1.8} />
                        </button>
                        <button
                          type="button"
                          className="ai-drawing-img-action"
                          title={t("toolCall.imagegen.refEditTitle", {
                            defaultValue: "Regenerate using this image",
                          })}
                          onClick={() => handleUseAsReference(record)}
                        >
                          <Sparkles size={13} strokeWidth={1.8} />
                        </button>
                        <button
                          type="button"
                          className="ai-drawing-img-action"
                          title={t("toolCall.imagegen.zoom", {
                            defaultValue: "Zoom image",
                          })}
                          onClick={() =>
                            openLightbox(allLightboxItems, globalIndex)
                          }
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
                    </div>
                  </div>
                );
              })}
            </div>
            {totalPages > 1 ? (
              <div className="ai-drawing-pagination">
                <button
                  type="button"
                  className="ai-drawing-page-btn"
                  disabled={safePage <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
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
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  aria-label={t("toolCall.imagegen.next", {
                    defaultValue: "Next",
                  })}
                >
                  <ChevronRight size={13} strokeWidth={1.8} />
                </button>
              </div>
            ) : null}
            {hasMoreLibrary && (
              <button
                type="button"
                className="ai-drawing-load-more"
                onClick={handleLoadMore}
              >
                {t("rightPanel.aiDrawing.loadMore")}
              </button>
            )}
          </>
        )}
      </div>

      {/* 删除确认弹窗：portal 到 body，避免被面板层级/containment 捕获 */}
      {deleteTarget &&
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
                path: deleteTarget.relativePath,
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
                  onClick={() => void confirmDelete(deleteTarget)}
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
